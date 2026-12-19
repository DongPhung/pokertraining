/**
 * Postflop policy for every pot the solver does not cover (3+ players, and the heads-up fallback),
 * with range tracking for every player still in the pot.
 *
 * - Ranges: preflop ranges of everyone who saw the flop (replayed against the preflop model), then a
 *   Bayesian update on every postflop action using this very policy (bent by the bot's profile in cash).
 * - Node evaluation: each combo of the player to act gets its all-in equity (sampled runouts) and its
 *   made-hand share on the current board ("now") against each opponent's tracked range.
 * - Policy: one bet size per spot for the whole range (board texture + SPR), value hands above an equity
 *   threshold, bluffs from the bottom (draws first on flop/turn, air on the river) in the ratio the size's
 *   pot odds allow, fewer bluffs with more opponents; very strong hands raise ~90% (all-in when shallow);
 *   tournaments add an ICM risk premium (bubble factor) to calls, raises and value thresholds.
 */
import { seatProfile } from './tourProfiles';
import { boardScare, type BendHand } from './profileBend';
import { Hand, type Action, type LoggedAction } from '../engine/game';
import { evaluate } from '../engine/evaluator';
import { NUM_COMBOS, COMBO_C1, COMBO_C2, COMBO_CLASS, comboIndex } from '../gto/combos';
import { classOf } from '../gto/handclass';
import { icm } from '../gto/icm';
import { canonField, fieldModel } from '../gto/fieldIcm';
import type { Advice, AdviceOption, AdvisorCtx } from './advisor';
import { flopRanges, toAction, FLOOR } from './rangeInfer';
import { profilePostflop, type Profile } from './profiles';

// ---------------- small utils ----------------
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
/** 0 below lo, 1 above hi, linear in between */
const ramp = (x: number, lo: number, hi: number) => clamp01((x - lo) / Math.max(1e-9, hi - lo));

/** Deterministic PRNG (mulberry32) so a node's evaluation depends only on the hand history. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashNums(xs: ArrayLike<number>, h = 2166136261): number {
  for (let i = 0; i < xs.length; i++) { h ^= (xs[i] * 2654435761) >>> 0; h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}

// ---------------- board texture ----------------
export interface Texture { wet: number; paired: boolean; flushy: number; straighty: number }
export function boardTexture(board: readonly number[]): Texture {
  const suits = [0, 0, 0, 0], ranks = new Array<number>(13).fill(0);
  for (const c of board) { suits[c & 3]++; ranks[c >> 2]++; }
  // cards: rank = c >> 2, suit = c & 3 (see engine/cards)
  const maxSuit = Math.max(...suits);
  const flushy = maxSuit >= 3 ? 1 : maxSuit === 2 ? (board.length >= 5 ? 0.15 : 0.5) : 0;
  const present = (r: number) => (r === -1 ? ranks[12] > 0 : ranks[r] > 0);
  let best = 0;
  for (let lo = -1; lo <= 8; lo++) {
    let k = 0;
    for (let r = lo; r < lo + 5; r++) if (present(r)) k++;
    best = Math.max(best, k);
  }
  const straighty = best >= 3 ? 1 : best === 2 ? 0.45 : 0;
  const paired = ranks.some(x => x >= 2);
  let wet = 0.55 * flushy + 0.45 * straighty;
  if (paired) wet *= 0.6;
  return { wet, paired, flushy, straighty };
}

// ---------------- node evaluation ----------------
export interface NodeEval {
  board: number[];
  /** actor combos evaluated (range combos, then extras) */
  combos: number[];
  /** actor weight of each combo (extras: their tracked weight, possibly 0) */
  w: Float64Array;
  /** opponent seats, aligned with eq / now */
  opps: number[];
  /** [opp][i]: all-in equity of combo i vs that opponent's range (sampled runouts) */
  eq: Float64Array[];
  /** [opp][i]: share of that opponent's range the combo beats on the current board */
  now: Float64Array[];
}

interface Live { idx: number[]; w: number[] }
function liveCombos(w: ArrayLike<number>, board: readonly number[], extra: readonly number[] = [], maxCombos = Infinity, seed = 0): Live {
  const dead = new Uint8Array(52);
  for (const c of board) dead[c] = 1;
  let mx = 0;
  for (let k = 0; k < NUM_COMBOS; k++) if (w[k] > mx && !dead[COMBO_C1[k]] && !dead[COMBO_C2[k]]) mx = w[k];
  const thr = mx * 1e-3;
  const idx: number[] = [], ws: number[] = [];
  const seen = new Set<number>();
  let count = 0;
  for (let k = 0; k < NUM_COMBOS; k++) if (w[k] > thr && !dead[COMBO_C1[k]] && !dead[COMBO_C2[k]]) count++;
  // too many: keep a deterministic random sample (weights unchanged, so the range keeps its shape)
  const keep = count > maxCombos ? maxCombos / count : 1;
  for (let k = 0; k < NUM_COMBOS; k++) {
    if (!(w[k] > thr) || dead[COMBO_C1[k]] || dead[COMBO_C2[k]]) continue;
    if (keep < 1 && hashNums([k], seed) / 4294967296 >= keep) continue;
    idx.push(k); ws.push(w[k]); seen.add(k);
  }
  for (const k of extra) {
    if (seen.has(k) || dead[COMBO_C1[k]] || dead[COMBO_C2[k]]) continue;
    idx.push(k); ws.push(0); seen.add(k);
  }
  return { idx, w: ws };
}

/** Runouts (cards to add) to reach the river: exact on the river, sampled otherwise. */
function runouts(board: readonly number[], rng: () => number, n: number): number[][] {
  const need = 5 - board.length;
  if (need <= 0) return [[]];
  const used = new Uint8Array(52);
  for (const c of board) used[c] = 1;
  const deck: number[] = [];
  for (let c = 0; c < 52; c++) if (!used[c]) deck.push(c);
  const out: number[][] = [];
  if (need === 1) {
    for (let i = deck.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [deck[i], deck[j]] = [deck[j], deck[i]]; }
    for (let i = 0; i < Math.min(n, deck.length); i++) out.push([deck[i]]);
    return out;
  }
  const seen = new Set<number>();
  for (let t = 0; out.length < n && t < n * 4; t++) {
    const a = deck[Math.floor(rng() * deck.length)], b = deck[Math.floor(rng() * deck.length)];
    if (a === b) continue;
    const key = a < b ? a * 52 + b : b * 52 + a;
    if (seen.has(key)) continue;
    seen.add(key); out.push([a, b]);
  }
  return out;
}

interface ShareTable { v: Float64Array; below: Float64Array; at: Float64Array; total: number }
function shareTable(vals: number[], ws: number[]): ShareTable {
  const ord = vals.map((_, i) => i).sort((a, b) => vals[a] - vals[b]);
  const v: number[] = [], below: number[] = [], at: number[] = [];
  let cum = 0;
  for (const i of ord) {
    if (v.length && v[v.length - 1] === vals[i]) at[at.length - 1] += ws[i];
    else { v.push(vals[i]); below.push(cum); at.push(ws[i]); }
    cum += ws[i];
  }
  return { v: Float64Array.from(v), below: Float64Array.from(below), at: Float64Array.from(at), total: cum };
}
/** Share of the table's weight a hand of value x beats (ties count half). */
function shareOf(t: ShareTable, x: number): number {
  if (t.total <= 0) return 0.5;
  let lo = 0, hi = t.v.length - 1, j = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (t.v[m] <= x) { j = m; lo = m + 1; } else hi = m - 1; }
  if (j < 0) return 0;
  return (t.v[j] === x ? t.below[j] + 0.5 * t.at[j] : t.below[j] + t.at[j]) / t.total;
}

export const RUNOUTS = { flop: 10, turn: 12 };
/** Lite evaluation (server-side bots): combos kept per range and runouts. */
export const LITE = { combos: 110, flop: 4, turn: 6 };

/**
 * Equity of each actor combo vs each opponent's range. Card removal between the actor's combo and the
 * opponent's combos is ignored (only the board / runout cards are removed); fast enough to run for a
 * whole range at every decision.
 */
export function evalNode(board: readonly number[], mine: ArrayLike<number>, opps: { seat: number; w: ArrayLike<number> }[],
  seed: number, extra: readonly number[] = [], lite = false): NodeEval {
  const maxC = lite ? LITE.combos : Infinity;
  const me = liveCombos(mine, board, extra, maxC, seed ^ 0x9e3779b9);
  const oppLive = opps.map((o, i) => liveCombos(o.w, board, [], maxC, seed + 7919 * (i + 1)));
  const rng = prng(seed);
  const outs = runouts(board, rng, board.length === 3 ? (lite ? LITE.flop : RUNOUTS.flop) : (lite ? LITE.turn : RUNOUTS.turn));
  const n = me.idx.length;
  const eq = opps.map(() => new Float64Array(n)), cnt = opps.map(() => new Float64Array(n));
  const now = opps.map(() => new Float64Array(n));
  const cards = new Array<number>(7);
  const nb = board.length;
  for (let i = 0; i < nb; i++) cards[2 + i] = board[i];
  const valOf = (k: number, len: number) => { cards[0] = COMBO_C1[k]; cards[1] = COMBO_C2[k]; return evaluate(cards, len); };
  // made hand on the current board
  if (nb < 5) {
    const mv = me.idx.map(k => valOf(k, 2 + nb));
    oppLive.forEach((ol, o) => {
      const t = shareTable(ol.idx.map(k => valOf(k, 2 + nb)), ol.w);
      for (let i = 0; i < n; i++) now[o][i] = shareOf(t, mv[i]);
    });
  }
  const used = new Uint8Array(52);
  for (const out of outs) {
    for (let i = 0; i < out.length; i++) cards[2 + nb + i] = out[i];
    used.fill(0);
    for (const c of out) used[c] = 1;
    const mv = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const k = me.idx[i];
      mv[i] = used[COMBO_C1[k]] || used[COMBO_C2[k]] ? -1 : valOf(k, 7);
    }
    oppLive.forEach((ol, o) => {
      const vs: number[] = [], ws: number[] = [];
      for (let j = 0; j < ol.idx.length; j++) {
        const k = ol.idx[j];
        if (used[COMBO_C1[k]] || used[COMBO_C2[k]]) continue;
        vs.push(valOf(k, 7)); ws.push(ol.w[j]);
      }
      const t = shareTable(vs, ws);
      for (let i = 0; i < n; i++) { if (mv[i] < 0) continue; eq[o][i] += shareOf(t, mv[i]); cnt[o][i]++; }
    });
  }
  for (let o = 0; o < opps.length; o++) for (let i = 0; i < n; i++) {
    eq[o][i] = cnt[o][i] > 0 ? eq[o][i] / cnt[o][i] : 0.5;
    if (nb === 5) now[o][i] = eq[o][i];
  }
  return { board: board.slice(), combos: me.idx, w: Float64Array.from(me.w), opps: opps.map(o => o.seat), eq, now };
}

// ---------------- ICM ----------------
/** Chips a player owns at this point of the hand (behind + already put in). */
const ownedChips = (h: Hand, i: number) => h.stacks[i] + h.total[i];

/**
 * Bubble factor of `seat` vs `opp` for `risk` chips: $ lost when losing them / $ won when winning them
 * (1 = chip EV). Cash / winner-take-all: 1. Multi-table (`ctx.field`): the tournament-wide model of
 * fieldIcm.ts (≈ 1 far from the money).
 */
export function bubbleFactor(h: Hand, seat: number, opp: number, risk: number, ctx: AdvisorCtx): number {
  if (ctx.cash || ctx.payouts.length < 2) return 1;
  const base = h.startStacks.map((_, i) => ownedChips(h, i));
  const r = Math.max(0, Math.min(risk, base[seat], base[opp]));
  if (r <= 0) return 1;
  const field = ctx.field ? canonField(ctx.field) : [];
  let eqOf: (st: number[]) => number;
  if (field.length) {
    const fm = fieldModel(h.n, field, ctx.payouts.slice(0, h.n + field.length));
    eqOf = st => fm.equity(st)[seat];
  } else {
    const pay = ctx.payouts.slice(0, h.n);
    eqOf = st => icm(st, pay)[seat];
  }
  const now = eqOf(base);
  const win = base.slice(); win[seat] += r; win[opp] -= r;
  const lose = base.slice(); lose[seat] -= r; lose[opp] += r;
  const w = eqOf(win) - now, l = now - eqOf(lose);
  if (w <= 1e-12) return 3;
  return Math.max(1, Math.min(3, l / w));
}
/** Equity needed with pot odds `po` (chips) once a bubble factor is applied. */
export function icmNeed(po: number, bf: number): number {
  return (po * bf) / (1 + po * (bf - 1));
}

// ---------------- the policy ----------------
export interface ComboStats { eq: number; now: number }

interface PlanOpt { key: AdviceOption['key']; label: string; action: Action }
export interface Plan {
  facing: boolean;
  opts: PlanOpt[];
  /** frequencies (aligned with opts) for a combo with these stats and bluff score */
  freqs(s: ComboStats): number[];
  note: string;
  /** combined stats per evaluated combo (aligned with node.combos) */
  stats: ComboStats[];
  /** strength of each evaluated combo inside the actor's range (0 = bottom, 1 = top), by combined equity */
  pct: Float64Array;
  node: NodeEval;
}

const roundTo = (x: number, unit: number) => Math.max(unit, Math.round(x / unit) * unit);

/** Roles of the opponents at the current decision: bettor, those already in for the bet, those yet to act. */
function roles(h: Hand, seat: number, opps: number[]): ('bettor' | 'in' | 'yet' | 'open')[] {
  const L = h.legal();
  if (L.toCall === 0) return opps.map(() => 'open');
  const street = h.log.filter(e => e.street === h.street);
  let lastAgg = -1;
  street.forEach((e, i) => { if (e.type === 'bet' || e.type === 'raise') lastAgg = i; });
  const bettor = lastAgg >= 0 ? street[lastAgg].seat : h.aggressor;
  const after = new Set(street.slice(lastAgg + 1).map(e => e.seat));
  return opps.map(o => (o === bettor ? 'bettor' : after.has(o) || h.allIn[o] ? 'in' : 'yet'));
}

function combineStats(node: NodeEval, i: number, role: string[]): ComboStats {
  let eq = 1, now = 1;
  node.opps.forEach((_, o) => {
    const e = node.eq[o][i], n = node.now[o][i];
    if (role[o] === 'yet') { eq *= 0.5 + 0.5 * e; now *= 0.5 + 0.5 * n; } else { eq *= e; now *= n; }
  });
  return { eq, now };
}

/** Bluff score: flop/turn prefer draws (equity from improving), river prefers the weakest hands. */
function bluffScore(s: ComboStats, street: number): number {
  if (street >= 3) return s.eq < 0.3 ? 1 - s.eq : -1;
  if (s.now >= 0.5) return -1; // showdown value: check / call instead
  return 2 * Math.max(0, s.eq - s.now) + 0.3 * (1 - s.now);
}

/** Fill `mass` of weight from the candidates (highest score first): cut score and share taken at the cut. */
function bluffCut(cands: { score: number; w: number }[], mass: number): { cut: number; part: number } {
  if (mass <= 0 || !cands.length) return { cut: Infinity, part: 0 };
  cands.sort((a, b) => b.score - a.score);
  let acc = 0;
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    // group equal scores
    let j = i, grp = 0;
    while (j < cands.length && cands[j].score === c.score) { grp += cands[j].w; j++; }
    if (acc + grp >= mass) return { cut: c.score, part: grp > 0 ? (mass - acc) / grp : 1 };
    acc += grp;
    i = j - 1;
  }
  return { cut: -Infinity, part: 1 };
}

export interface PlanInput {
  h: Hand;
  seat: number;
  ctx: AdvisorCtx;
  node: NodeEval;
}

/** Build the range-wide plan at the current decision of `seat`. */
export function buildPlan({ h, seat, ctx, node }: PlanInput): Plan {
  const L = h.legal();
  const street = h.street;
  const pot = h.pot;
  const opps = node.opps;
  const nOpp = opps.length;
  const role = roles(h, seat, opps);
  const stats = node.combos.map((_, i) => combineStats(node, i, role));
  // strength percentile inside the actor's range
  const ord = stats.map((_, i) => i).sort((a, b) => stats[a].eq - stats[b].eq);
  const totW = node.w.reduce((a, b) => a + b, 0) || 1;
  const pct = new Float64Array(stats.length);
  let accW = 0;
  for (const i of ord) { pct[i] = (accW + node.w[i] / 2) / totW; accW += node.w[i]; }
  const tex = boardTexture(h.board);
  const unit = Math.max(1, h.bb / 10);
  const oppMaxBehind = Math.max(0, ...opps.map(o => h.stacks[o] + h.streetBet[o] - h.streetBet[seat]));
  const effBehind = Math.min(h.stacks[seat], Math.max(0, oppMaxBehind));
  const mkNote = (s: string) => `Policy ${nOpp > 1 ? `pot ${nOpp + 1} người` : 'HU'}: ${s}`;

  // -------- first to act / checked to --------
  if (L.canCheck) {
    const check: PlanOpt = { key: 'check', label: 'Check', action: { type: 'check' } };
    if (!L.canRaise || effBehind <= 0) {
      return { facing: false, opts: [check], freqs: () => [1], note: mkNote('check'), stats, pct, node };
    }
    // one size for the whole range
    let frac = street === 1 ? (tex.wet >= 0.5 ? 0.75 : 0.33) : 0.75;
    if (nOpp === 1 && street >= 2) {
      // polar advantage: a big share of hands far ahead of what calls a pot-sized bet → overbet
      let nut = 0;
      node.combos.forEach((_, i) => { if (clamp01((node.eq[0][i] - 0.5) / 0.5) >= 0.8) nut += node.w[i]; });
      if (nut / totW >= 0.15) frac = 1.25;
    }
    let jam = effBehind <= pot || frac * pot >= 0.6 * effBehind;
    let to = jam ? L.maxTo : Math.min(L.maxTo, Math.max(L.minTo, roundTo(h.streetBet[seat] + frac * pot, unit)));
    if (to >= L.maxTo) { jam = true; to = L.maxTo; }
    const add = to - h.streetBet[seat];
    const sizeFrac = add / Math.max(1, pot);
    const bet: PlanOpt = jam
      ? { key: 'allin', label: 'All-in', action: { type: 'bet', to } }
      : { key: 'bet', label: `Bet ${Math.round(frac * 100)}%`, action: { type: 'bet', to } };
    // ICM: the worst bubble factor vs anyone who can call
    let bf = 1;
    for (const o of opps) bf = Math.max(bf, bubbleFactor(h, seat, o, h.total[seat] + add, ctx));
    // value = ahead of the range that continues vs this size (each opponent defends ~1/(1+size),
    // less in multiway pots): equity vs that top part of each range, assuming the bottom is beaten first
    const mdf = (1 / (1 + sizeFrac)) / (nOpp === 1 ? 1 : Math.sqrt(nOpp));
    const callEq = node.combos.map((_, i) => {
      let e = 1;
      node.opps.forEach((__, o) => { e *= clamp01((node.eq[o][i] - (1 - mdf)) / mdf); });
      return e;
    });
    const eqIdx = new Map<ComboStats, number>();
    stats.forEach((st, i) => eqIdx.set(st, i));
    let vTh = nOpp === 1 ? 0.55 : nOpp === 2 ? 0.42 : 0.32;
    vTh += (1 - vTh) * Math.min(0.5, (bf - 1) * 0.25);
    const slowOK = street === 1 && tex.wet < 0.3;
    /** equity vs the continuing ranges for any combo's stats (range combos: exact; others: from eq) */
    const ceOf = (s: ComboStats) => {
      const i = eqIdx.get(s);
      if (i !== undefined) return callEq[i];
      const per = Math.pow(Math.max(0, s.eq), 1 / nOpp);
      return Math.pow(clamp01((per - (1 - mdf)) / mdf), nOpp);
    };
    const valueF = (s: ComboStats) => {
      const v = ramp(ceOf(s), vTh - 0.04, vTh + 0.04);
      return slowOK && s.eq >= 0.9 ? v * 0.65 : v;
    };
    let V = 0;
    stats.forEach((s, i) => { V += node.w[i] * valueF(s); });
    const r = sizeFrac / (1 + sizeFrac);
    const streetMult = street === 1 ? 1.5 : street === 2 ? 1.2 : 1;
    const oppFactor = nOpp === 1 ? 1 : nOpp === 2 ? 0.35 : 0.15;
    const B = V * r * streetMult * oppFactor / bf;
    const cands: { score: number; w: number }[] = [];
    stats.forEach((s, i) => {
      const sc = bluffScore(s, street);
      const free = node.w[i] * (1 - valueF(s));
      if (sc >= 0 && free > 0) cands.push({ score: sc, w: free });
    });
    const cut = bluffCut(cands, B);
    const freqs = (s: ComboStats) => {
      const v = valueF(s);
      const sc = bluffScore(s, street);
      const bl = sc < 0 ? 0 : sc > cut.cut ? 1 : sc === cut.cut ? cut.part : 0;
      const b = clamp01(v + (1 - v) * bl);
      return [1 - b, b];
    };
    const what = jam ? 'all-in' : `bet ${Math.round(frac * 100)}%`;
    return {
      facing: false, opts: [check, bet], freqs, stats, pct, node,
      note: mkNote(`${what} cho cả range (board ${tex.wet >= 0.5 ? 'ướt' : 'khô'}${jam ? ', stack ngắn' : ''}), value từ equity ~${Math.round(vTh * 100)}%${bf > 1.05 ? `, ICM ×${bf.toFixed(2)}` : ''}`),
    };
  }

  // -------- facing a bet --------
  const toCall = L.toCall;
  const po = toCall / (pot + toCall);
  const bettorIdx = role.indexOf('bettor');
  const bettor = bettorIdx >= 0 ? opps[bettorIdx] : (h.aggressor >= 0 ? h.aggressor : opps[0]);
  const yet = role.filter(r => r === 'yet').length;
  const committed = toCall >= 0.5 * h.stacks[seat] || h.stacks[seat] - toCall <= 0.25 * (pot + toCall);
  const bf = bubbleFactor(h, seat, bettor, h.total[seat] + toCall, ctx);
  const need = icmNeed(po, bf) + 0.03 * yet + (street < 3 && !committed ? 0.02 : 0);
  const fold: PlanOpt = { key: 'fold', label: 'Fold', action: { type: 'fold' } };
  const call: PlanOpt = { key: 'call', label: 'Call', action: { type: 'call' } };
  const opts: PlanOpt[] = [fold, call];
  let raiseOpt: PlanOpt | null = null;
  if (L.canRaise) {
    const mult = nOpp === 1 ? 2.5 : 3;
    let to = Math.min(L.maxTo, Math.max(L.minTo, roundTo(mult * h.currentBet, unit)));
    const behind = h.stacks[seat] + h.streetBet[seat];
    if (h.stacks[seat] <= 1.5 * (pot + toCall) || to >= 0.6 * behind) to = L.maxTo;
    raiseOpt = to >= L.maxTo
      ? { key: 'allin', label: 'All-in', action: { type: 'raise', to: L.maxTo } }
      : { key: 'raise', label: `Raise ${mult}x`, action: { type: 'raise', to } };
    opts.push(raiseOpt);
  }
  let rTh = nOpp === 1 ? 0.75 : 0.62;
  rTh += (1 - rTh) * Math.min(0.5, (bf - 1) * 0.25);
  const dryFlop = street === 1 && tex.wet < 0.3;
  const valueR = (s: ComboStats) => {
    if (!raiseOpt) return 0;
    const base = ramp(s.eq, rTh - 0.03, rTh + 0.03);
    if (base <= 0) return 0;
    const nut = street === 3 ? s.eq >= 0.95 : s.eq >= 0.9;
    return base * (nut ? (dryFlop ? 0.7 : 1) : 0.9);
  };
  let Vr = 0;
  stats.forEach((s, i) => { Vr += node.w[i] * valueR(s); });
  const bluffMass = !raiseOpt || nOpp > 1 || bf > 1.2 ? 0 : Vr * (street === 3 ? 0.2 : 0.5);
  const cands: { score: number; w: number }[] = [];
  stats.forEach((s, i) => {
    const sc = bluffScore(s, street);
    const free = node.w[i] * (1 - valueR(s));
    if (sc >= 0 && free > 0 && s.eq < need + 0.1) cands.push({ score: sc, w: free });
  });
  const cut = bluffCut(cands, bluffMass);
  const freqs = (s: ComboStats) => {
    const vr = valueR(s);
    const sc = bluffScore(s, street);
    const br = !raiseOpt || sc < 0 || s.eq >= need + 0.1 ? 0 : sc > cut.cut ? 1 : sc === cut.cut ? cut.part : 0;
    const r = clamp01(vr + (1 - vr) * br);
    const c = Math.min(1 - r, ramp(s.eq, need - 0.03, need + 0.03));
    const f = Math.max(0, 1 - r - c);
    return raiseOpt ? [f, c, r] : [f, c];
  };
  return {
    facing: true, opts, freqs, stats, pct, node,
    note: mkNote(`cần equity ~${Math.round(need * 100)}% (pot odds ${Math.round(po * 100)}%${bf > 1.05 ? `, ICM ×${bf.toFixed(2)}` : ''}${yet ? `, ${yet} người chưa nói` : ''})`),
  };
}

/** Advice for one combo from a plan. */
export function planAdvice(h: Hand, plan: Plan, s: ComboStats, handClass: number, extraNote = '', bare = false): Advice {
  const f = plan.freqs(s);
  const tot = f.reduce((a, b) => a + b, 0) || 1;
  return {
    source: 'heuristic', kind: 'other', handClass,
    note: bare ? '' : `${plan.note} · equity ~${Math.round(s.eq * 100)}%${extraNote}`,
    options: plan.opts.map((o, i) => ({ key: o.key, label: o.label, action: o.action, freq: f[i] / tot })),
    restLabel: plan.facing ? 'Fold' : 'Check',
  };
}

/** Is a logged action aggressive (bet / raise / all-in)? */
const aggrKey = (k: string) => k === 'bet' || k === 'raise' || k === 'allin';
/** Probability of the action class `key` under an advice (all aggressive sizes count as one class). */
export function probClass(adv: Advice, key: string): number {
  let p = 0;
  for (const o of adv.options) {
    if (aggrKey(key) ? aggrKey(o.key) : o.key === key) p += o.freq;
  }
  // calling all-in is a call
  if (key === 'allin' && p === 0) for (const o of adv.options) if (o.key === 'call') p += o.freq;
  return p;
}

/** How a tracked player's policy is bent (bots' profiles in cash). */
/**
 * strength: the combo's percentile in its own range (0 = bottom, 1 = top);
 * hand: its equity vs the opponents' tracked ranges on this street, as profile bending expects (BendHand).
 */
export type BendHook = (seat: number, adv: Advice, combo: number, strength: number, hand: BendHand, h?: Hand) => Advice;

export function defaultBend(ctx: AdvisorCtx): BendHook | undefined {
  if (!ctx.cash && !ctx.profiles) return undefined;
  return (seat, adv, _combo, _strength, hand, h) => {
    const p = seatProfile(ctx, seat);
    const hero = ctx.cash ? ctx.cash.hero : ctx.hero;
    if (seat === hero) return adv;
    // GTO bots: only the river value guard
    if (p === 'gto' && hand.street !== 3) return adv;
    return profilePostflop(adv, p, hand, p === 'expert' && h ? ctx.expert?.(h, seat) ?? null : null);
  };
}

// ---------------- range tracker ----------------
function keyOf(h: Hand, e: LoggedAction): string {
  // option key of a logged action at the replay state before it
  const L = h.legal();
  if (e.type === 'fold') return 'fold';
  if (e.type === 'check') return 'check';
  if (e.type === 'call') return L.toCall === 0 ? 'check' : 'call';
  if (e.allIn) return 'allin';
  return L.isBet ? 'bet' : 'raise';
}

const sameEntry = (a: LoggedAction, b: LoggedAction) => a.seat === b.seat && a.type === b.type && a.street === b.street && a.to === b.to;

/**
 * Ranges of every player who saw the flop, updated on every postflop action with this policy.
 * Works from the hand's log, so it can catch up lazily (call sync before each query).
 */
export class RangeTracker {
  ranges = new Map<number, Float64Array>();
  /** replay of the hand (state before the next unprocessed log entry) */
  private r: Hand;
  private done = 0;
  private log: LoggedAction[] = [];
  private board: number[] = [];
  private planCache = new Map<string, Plan>();
  readonly fp: string;
  readonly ok: boolean;

  constructor(h: Hand, readonly ctx: AdvisorCtx, readonly bend: BendHook | undefined = ctx.lite ? undefined : defaultBend(ctx)) {
    this.fp = fingerprint(h, ctx);
    this.r = new Hand({ stacks: h.startStacks, button: h.button, sb: h.sb, bb: h.bb, ante: h.ante, deck: h.deckOrder });
    const r = flopRanges(h, ctx);
    this.ok = !!r;
    if (r) this.ranges = r;
    // replay preflop
    while (this.done < h.log.length && h.log[this.done].street === 0) this.step(h, false);
  }

  /** Does this tracker follow the same hand history as `h` so far? */
  matches(h: Hand, ctx: AdvisorCtx = this.ctx): boolean {
    if (fingerprint(h, ctx) !== this.fp || h.log.length < this.done) return false;
    for (let i = 0; i < this.done; i++) if (!sameEntry(h.log[i], this.log[i])) return false;
    for (let i = 0; i < this.board.length; i++) if (h.board[i] !== this.board[i]) return false;
    return true;
  }

  private syncBoard(h: Hand) {
    for (let i = 0; i < this.r.board.length && i < h.board.length; i++) this.r.board[i] = h.board[i];
    this.board = h.board.slice(0, this.r.board.length);
  }

  private step(h: Hand, update: boolean) {
    const e = h.log[this.done];
    if (e.type === 'post-sb' || e.type === 'post-bb' || e.type === 'post-ante') { this.log.push(e); this.done++; return; }
    if (this.r.toAct !== e.seat || this.r.finished) throw new Error('replay out of sync');
    if (update && e.street >= 1 && this.ranges.has(e.seat)) {
      const key = keyOf(this.r, e);
      if (key === 'fold') this.ranges.delete(e.seat);
      else {
        const plan = this.planAt(this.r, e.seat);
        const w = this.ranges.get(e.seat)!;
        const idxOf = new Map<number, number>();
        plan.node.combos.forEach((k, i) => idxOf.set(k, i));
        const take = plan.opts.map(o => (aggrKey(key) ? aggrKey(o.key) : o.key === key || (key === 'allin' && o.key === 'call')));
        for (let k = 0; k < NUM_COMBOS; k++) {
          if (!(w[k] > 0)) continue;
          const i = idxOf.get(k);
          if (i === undefined) { w[k] = 0; continue; } // dropped (board-blocked / negligible)
          let p = 0;
          if (this.bend) {
            const adv = this.bend(e.seat, planAdvice(this.r, plan, plan.stats[i], COMBO_CLASS[k], '', true), k, plan.pct[i],
              { s: plan.stats[i].eq, street: this.r.street as 1 | 2 | 3, scare: boardScare(this.r.board) }, this.r);
            p = probClass(adv, key);
          } else {
            const f = plan.freqs(plan.stats[i]);
            let tot = 0;
            for (let a = 0; a < f.length; a++) { tot += f[a]; if (take[a]) p += f[a]; }
            p /= tot || 1;
          }
          w[k] *= Math.max(FLOOR, p);
        }
      }
    }
    this.r.act(toAction(e));
    this.syncBoard(h);
    this.log.push(e);
    this.done++;
  }

  /** Process the log entries of `h` not yet seen. */
  sync(h: Hand) {
    if (this.r.board.length) this.syncBoard(h);
    while (this.done < h.log.length) this.step(h, true);
    this.syncBoard(h);
  }

  /** The plan of `seat` at the replay's current decision (cached per decision). */
  private planAt(r: Hand, seat: number): Plan {
    const key = `${this.done}:${seat}`;
    let p = this.planCache.get(key);
    if (p) return p;
    const mine = this.ranges.get(seat) ?? new Float64Array(NUM_COMBOS);
    const seed = hashNums([seat, this.done, ...r.board, ...r.startStacks]);
    const node = evalNode(r.board, mine, this.oppsOf(r, seat), seed, [], !!this.ctx.lite);
    p = buildPlan({ h: r, seat, ctx: this.ctx, node });
    // keep the cache small: plans of the current decision only
    for (const k of this.planCache.keys()) if (!k.startsWith(`${this.done}:`)) this.planCache.delete(k);
    this.planCache.set(key, p);
    return p;
  }

  private oppsOf(r: Hand, seat: number) {
    return [...this.ranges.keys()].filter(s => s !== seat && !r.folded[s]).map(s => ({ seat: s, w: this.ranges.get(s)! }));
  }

  /** Plan at the current decision of `h` for `seat`. */
  plan(h: Hand, seat: number): Plan {
    this.sync(h);
    return this.planAt(this.r, seat);
  }

  /** Stats of `combo` at the current decision of `seat` (evaluated on its own if outside the tracked range). */
  stats(h: Hand, seat: number, combo: number): { plan: Plan; s: ComboStats; pct: number } {
    const plan = this.plan(h, seat);
    const i = plan.node.combos.indexOf(combo);
    if (i >= 0) return { plan, s: plan.stats[i], pct: plan.pct[i] };
    const one = new Float64Array(NUM_COMBOS); one[combo] = 1;
    const node = evalNode(this.r.board, one, this.oppsOf(this.r, seat), hashNums([seat, this.done, combo]), [], !!this.ctx.lite);
    const role = roles(this.r, seat, node.opps);
    const s = node.combos.length ? combineStats(node, 0, role) : { eq: 0.5, now: 0.5 };
    let below = 0, tot = 0;
    plan.stats.forEach((x, j) => { tot += plan.node.w[j]; if (x.eq < s.eq) below += plan.node.w[j]; });
    return { plan, s, pct: tot > 0 ? below / tot : 0.5 };
  }

  /** Advice for the real hand of `seat` at the current decision. */
  advice(h: Hand, seat: number): Advice {
    const combo = comboIndex(h.hole[seat][0], h.hole[seat][1]);
    const { plan, s } = this.stats(h, seat, combo);
    return planAdvice(h, plan, s, classOf(h.hole[seat][0], h.hole[seat][1]), ' (range theo dõi theo hành động)');
  }

  /** Strength of a combo of `seat` at the current decision: combined equity and percentile in its range. */
  strength(h: Hand, seat: number, combo: number): { eq: number; pct: number } {
    const { s, pct } = this.stats(h, seat, combo);
    return { eq: s.eq, pct };
  }
}

function fingerprint(h: Hand, ctx: AdvisorCtx): string {
  // lite trackers model everyone as GTO, so every bot at the table shares one
  const c = ctx.lite ? 'lite' : ctx.cash ? `c${ctx.cash.depth}:${ctx.cash.hero}:${ctx.cash.profiles.join(',')}`
    : `t${ctx.payouts.join(',')}${ctx.field?.length ? `|f${canonField(ctx.field).join(',')}` : ''}`;
  return `${h.n}|${h.button}|${h.sb}|${h.bb}|${h.ante}|${h.startStacks.join(',')}|${c}`;
}

// Stateless entry point: trackers cached by hand history (the same Hand object, or a copy with the
// same history — e.g. PvP bots get a redacted copy of the hand at every decision).
const cache: RangeTracker[] = [];
const MAX_CACHED = 16;
export function trackerFor(h: Hand, ctx: AdvisorCtx): RangeTracker | null {
  for (let i = 0; i < cache.length; i++) {
    const t = cache[i];
    if (t.matches(h, ctx)) {
      if (i > 0) { cache.splice(i, 1); cache.unshift(t); }
      return t.ok ? t : null;
    }
  }
  let t: RangeTracker;
  try { t = new RangeTracker(h, ctx); } catch { return null; }
  cache.unshift(t);
  if (cache.length > MAX_CACHED) cache.pop();
  return t.ok ? t : null;
}

/** Postflop advice for the player to act from the tracked-range policy (any number of players). */
export function multiwayAdvice(h: Hand, seat: number, ctx: AdvisorCtx): Advice | null {
  if (h.street === 0) return null;
  const t = trackerFor(h, ctx);
  if (!t || !t.ranges.has(seat)) return null;
  try { return t.advice(h, seat); } catch (e) { console.error(e); return null; }
}

/**
 * Per-combo policy of `seat` from explicit ranges (used by the heads-up model when it has no solve):
 * every combo of `mine` (plus `extra`) → advice.
 */
export function policyFromRanges(h: Hand, seat: number, mine: ArrayLike<number>, opps: { seat: number; w: ArrayLike<number> }[],
  ctx: AdvisorCtx, extra: readonly number[] = [], note = ''): { plan: Plan; map: Map<number, Advice> } {
  const seed = hashNums([seat, h.log.length, ...h.board, ...h.startStacks]);
  const node = evalNode(h.board, mine, opps, seed, extra);
  const plan = buildPlan({ h, seat, ctx, node });
  const map = new Map<number, Advice>();
  node.combos.forEach((k, i) => map.set(k, planAdvice(h, plan, plan.stats[i], COMBO_CLASS[k], note)));
  return { plan, map };
}
