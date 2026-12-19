/**
 * Expert bot: a very experienced, hard-to-read player.
 *
 * - Plays the GTO answer (solver / policy) as its baseline.
 * - Changes gear over time: balanced, tight-aggressive, loose-aggressive or trappy, for 8–25 hands at a time,
 *   and on events (caught bluffing at showdown → tighter for a while; a tight table → looser).
 * - Keeps simple stats on every opponent (the user included) and exploits them once there is enough data:
 *   deviations from the population are shrunk toward 0 by sample size, so after a handful of hands it plays
 *   close to GTO and adapts as the sample grows.
 * - Adds the situation: stack-to-pot ratio, position, board (scare cards) and the tournament's ICM pressure.
 *
 * The state is a plain JSON object kept per bot seat by the caller (cash table, tournament, PvP room snapshot,
 * simulation). The postflop rule itself (profileBend.ts, 'expert') is pure and gets an ExpertView.
 */
import type { Hand } from '../engine/game';
import { STRENGTH_PCT } from '../gto/equity';
import { moneyProximity } from '../gto/fieldIcm';
import type { Advice, AdviceOption } from './advisor';
import type { ExpertView } from './profileBend';
import { classAtPct } from './tourProfiles';

export type Gear = 0 | 1 | 2 | 3;
export const GEAR_NAMES = ['cân bằng', 'chặt-hung hăng', 'rộng-hung hăng', 'bẫy'] as const;

/** Counters on one opponent. */
export interface OppStats {
  /** hands seen together */
  n: number;
  /** hands with voluntary money preflop */
  vpip: number;
  /** postflop decisions facing a bet, and folds among them */
  faced: number;
  folds: number;
  /** postflop bets / raises, and checks / calls */
  aggr: number;
  pass: number;
}

export interface ExpertState {
  v: 1;
  gear: Gear;
  /** hands left in the current gear */
  left: number;
  /** total hands observed (for diagnostics / tests) */
  hands: number;
  /** gear switches so far */
  switches: number;
  /** opponents by a stable key (player name / id) */
  opp: Record<string, OppStats>;
}

/** Population priors and their weight (pseudo-observations). */
export const PRIOR = { fold: 0.45, foldK: 20, aggr: 0.3, aggrK: 30, vpip: 0.27, vpipK: 25 };
const MAX_OPP = 40;

const GEAR_W: Record<Gear, number> = { 0: 0.4, 1: 0.2, 2: 0.25, 3: 0.15 };

function pickGear(rng: () => number, bias: Partial<Record<Gear, number>> = {}, not?: Gear): Gear {
  const w = ([0, 1, 2, 3] as Gear[]).map(g => (g === not ? 0 : GEAR_W[g] + (bias[g] ?? 0)));
  let x = rng() * w.reduce((a, b) => a + b, 0);
  for (let g = 0; g < 4; g++) { if ((x -= w[g]) <= 0) return g as Gear; }
  return 0;
}
const gearLength = (rng: () => number) => 8 + Math.floor(rng() * 18);

export function newExpertState(rng: () => number): ExpertState {
  return { v: 1, gear: pickGear(rng), left: gearLength(rng), hands: 0, switches: 0, opp: {} };
}

/** Accept a stored state (or anything else): a valid state, or a fresh one. */
export function reviveExpertState(x: unknown, rng: () => number): ExpertState {
  const s = x as ExpertState | null | undefined;
  if (s && s.v === 1 && typeof s.gear === 'number' && s.opp && typeof s.opp === 'object') return s;
  return newExpertState(rng);
}

const emptyOpp = (): OppStats => ({ n: 0, vpip: 0, faced: 0, folds: 0, aggr: 0, pass: 0 });

/** Shrunk estimates for one opponent (population priors when unknown). */
export function oppRates(o: OppStats | undefined): { fold: number; aggr: number; vpip: number } {
  const x = o ?? emptyOpp();
  return {
    fold: (x.folds + PRIOR.fold * PRIOR.foldK) / (x.faced + PRIOR.foldK),
    aggr: (x.aggr + PRIOR.aggr * PRIOR.aggrK) / (x.aggr + x.pass + PRIOR.aggrK),
    vpip: (x.vpip + PRIOR.vpip * PRIOR.vpipK) / (x.n + PRIOR.vpipK),
  };
}

/**
 * Learn from a finished hand: every other player's tendencies (from the action log only — no hidden cards),
 * gear events and the gear clock. `keys[seat]`: a stable key for the player in each hand seat.
 */
export function expertObserve(st: ExpertState, h: Hand, me: number, keys: readonly string[], rng: () => number) {
  st.hands++;
  // per seat: chips in on the current street, to know who faced a bet
  let street = -1;
  let put = new Array<number>(h.n).fill(0);
  for (const a of h.log) {
    if (a.street !== street) { street = a.street; put = new Array<number>(h.n).fill(0); }
    const facing = Math.max(...put) > put[a.seat];
    put[a.seat] += a.amount;
    if (a.seat === me || a.street === 0 || a.type.startsWith('post')) continue;
    const key = keys[a.seat];
    if (key === undefined) continue;
    const o = (st.opp[key] ??= emptyOpp());
    if (facing) { o.faced++; if (a.type === 'fold') o.folds++; }
    if (a.type === 'bet' || a.type === 'raise') o.aggr++;
    else if (a.type === 'call' || a.type === 'check') o.pass++;
  }
  for (let s = 0; s < h.n; s++) {
    if (s === me || keys[s] === undefined) continue;
    const o = (st.opp[keys[s]] ??= emptyOpp());
    o.n++;
    if (h.log.some(a => a.street === 0 && a.seat === s && (a.type === 'call' || a.type === 'raise' || a.type === 'bet'))) o.vpip++;
  }
  // keep the map small (PvP rooms see players come and go)
  const ks = Object.keys(st.opp);
  if (ks.length > MAX_OPP) {
    ks.sort((a, b) => st.opp[a].n - st.opp[b].n);
    for (const k of ks.slice(0, ks.length - MAX_OPP)) delete st.opp[k];
  }
  // event: caught bluffing — bet or raised the river, showed down and lost → tighten up for a while
  const r = h.result;
  const riverAggr = h.log.some(a => a.street === 3 && a.seat === me && (a.type === 'bet' || a.type === 'raise'));
  if (r && r.shown[me] && riverAggr && r.net[me] < 0) {
    if (st.gear !== 1) st.switches++;
    st.gear = 1;
    st.left = 10 + Math.floor(rng() * 6);
    return;
  }
  if (--st.left > 0) return;
  // table texture: tight tables get a looser gear, loose tables a tighter / trappier one
  const others = keys.filter((k, s) => s !== me && k !== undefined && st.opp[k]);
  const avgVpip = others.length ? others.reduce((a, k) => a + oppRates(st.opp[k]).vpip, 0) / others.length : PRIOR.vpip;
  const bias: Partial<Record<Gear, number>> = avgVpip < 0.22 ? { 2: 0.25 } : avgVpip > 0.34 ? { 1: 0.15, 3: 0.1 } : {};
  const g = pickGear(rng, bias, st.gear);
  st.gear = g;
  st.switches++;
  st.left = gearLength(rng);
}

/**
 * What the expert sees at its current decision: opponents still in the pot (the last aggressor counts triple),
 * stack-to-pot ratio, position and ICM (`payouts` with more than one prize = tournament). Multi-table
 * tournament: `field` = stacks of the alive players at other tables and `payouts` the tournament's remaining
 * ones; the pressure then fades to 0 far from the money (moneyProximity).
 */
export function expertView(st: ExpertState, h: Hand, me: number, keys: readonly string[], payouts?: readonly number[], field?: readonly number[]): ExpertView {
  const live: number[] = [];
  for (let s = 0; s < h.n; s++) if (s !== me && !h.folded[s]) live.push(s);
  const lastAggr = [...h.log].reverse().find(a => a.seat !== me && (a.type === 'bet' || a.type === 'raise'))?.seat;
  let wt = 0, fold = 0, aggr = 0, loose = 0;
  for (const s of live) {
    const w = s === lastAggr ? 3 : 1;
    const r = oppRates(keys[s] !== undefined ? st.opp[keys[s]] : undefined);
    wt += w; fold += w * (r.fold - PRIOR.fold); aggr += w * (r.aggr - PRIOR.aggr); loose += w * (r.vpip - PRIOR.vpip);
  }
  if (wt > 0) { fold /= wt; aggr /= wt; loose /= wt; }
  const dist = (s: number) => (s - h.button - 1 + h.n) % h.n;
  const ip = live.every(s => dist(s) < dist(me));
  const spr = h.stacks[me] / Math.max(1, h.pot);
  let icm = 0;
  if (payouts && payouts.length > 1 && live.length) {
    const paid = payouts.filter(p => p > 0);
    const steep = paid.length > 1 ? 1 - paid[paid.length - 1] / paid[0] : 0;
    const prox = field ? moneyProximity(h.n + field.filter(x => x > 0).length, payouts) : 1;
    const pressure = steep * (h.n >= 3 ? 0.8 : 0.4) * prox;
    const mine = h.stacks[me] + h.streetBet[me];
    const big = Math.max(...live.map(s => h.stacks[s] + h.streetBet[s]));
    const ratio = mine / Math.max(1, big);
    icm = pressure * Math.max(-1, Math.min(1, ratio >= 1 ? ratio - 1 : -(1 / ratio - 1) * 0.6));
  }
  return { gear: st.gear, fold, aggr, loose, spr, ip, icm };
}

/** A neutral view (no data yet). */
export const NEUTRAL_VIEW: ExpertView = { gear: 0, fold: 0, aggr: 0, loose: 0, spr: 4, ip: true, icm: 0 };

/**
 * Preflop: the GTO answer for a slightly stronger or weaker hand (range widened / tightened by gear,
 * table looseness, the raiser's tendencies and ICM), then small gear touches. Premiums never fold.
 * `gtoFor(c)`: the GTO advice for class c at this decision.
 */
export function expertPreflop(h: Hand, seat: number, hc: number, view: ExpertView | null, gtoFor: (c: number) => Advice): Advice {
  const v = view ?? NEUTRAL_VIEW;
  const facing = h.log.some(a => a.street === 0 && a.seat !== seat && (a.type === 'raise' || a.type === 'bet'));
  let scale = 1 + (v.gear === 1 ? 0.1 : v.gear === 2 ? -0.1 : 0);
  if (!facing) {
    scale *= 1 + 1.3 * v.loose; // tight blinds → steal wider
    scale *= 1 + 0.6 * v.fold - 0.3 * Math.max(0, v.icm);
  } else {
    scale *= 1 - 1.0 * v.loose - 0.8 * v.aggr; // defend wider vs loose / aggressive raisers
    scale *= 1 + 0.45 * Math.max(0, -v.icm);
  }
  scale = Math.min(1.35, Math.max(0.7, scale));
  const pct = STRENGTH_PCT[hc];
  const base = gtoFor(Math.abs(scale - 1) < 0.02 ? hc : classAtPct(pct * scale));
  const opts: AdviceOption[] = base.options.map(o => ({ ...o }));
  const idx = (pred: (k: AdviceOption['key']) => boolean) => opts.map((o, i) => (pred(o.key) ? i : -1)).filter(i => i >= 0);
  const fold = idx(k => k === 'fold'), call = idx(k => k === 'call' || k === 'check');
  const aggr = idx(k => k === 'raise' || k === 'allin' || k === 'bet');
  const move = (from: number[], to: number[], share: number) => {
    if (!from.length || !to.length) return;
    let moved = 0;
    for (const i of from) { const d = opts[i].freq * share; opts[i].freq -= d; moved += d; }
    let tot = 0;
    for (const i of to) tot += opts[i].freq;
    for (const i of to) opts[i].freq += tot > 0 ? moved * (opts[i].freq / tot) : moved / to.length;
  };
  // trappy gear: flat some premiums facing a raise (not all-ins)
  if (v.gear === 3 && facing && pct <= 0.03 && !h.log.some(a => a.street === 0 && a.type === 'raise' && h.allIn[a.seat])) move(aggr, call, 0.3);
  if (pct <= 0.02) move(fold, [...aggr, ...call], 1);
  const s = opts.reduce((a, o) => a + o.freq, 0) || 1;
  return {
    ...base, handClass: hc, layers: undefined, exploit: undefined,
    options: opts.filter(o => o.freq > 1e-9).map(o => ({ ...o, ev: undefined, freq: o.freq / s })),
  };
}
