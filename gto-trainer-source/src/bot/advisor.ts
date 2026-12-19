import type { Action, Hand } from '../engine/game';
import { evaluate } from '../engine/evaluator';
import { classOf } from '../gto/handclass';
import { eqVsRange, STRENGTH_PCT, topRange } from '../gto/equity';
import { solvePushFold, type PushFoldSpot } from '../gto/pushfold';
import { canonField } from '../gto/fieldIcm';
import { solvePreflop, OF, OR, OS, RF, RC, RS } from '../gto/preflop';
import { cashAdvice, type CashCtx } from './cashAdvisor';
import type { Profile } from './profiles';
import { seatProfile, tourPreflop } from './tourProfiles';
import { expertPreflop } from './expert';
import type { ExpertView } from './profileBend';
import { multiwayAdvice } from './multiway';
import { tourDeepAdvice } from './tourDeepAdvisor';

export const PUSHFOLD_MAX_BB = 15;
export const PREFLOP_MAX_BB = 50;
export const PUSHFOLD_ITERS = 150;
export const PREFLOP_ITERS = 100;

export interface AdviceOption {
  key: 'fold' | 'check' | 'call' | 'allin' | 'raise' | 'bet';
  label: string;
  action: Action;
  freq: number;
  ev?: number; // $ prize-pool fraction (0..1) when solver-based
}

/** How a bot answers one of your actions: share of its range that folds / calls (or checks) / raises (or bets). */
export interface BotAnswer { fold: number; call: number; raise: number }

/** Best response vs the bots (cash, hero only). */
export interface ExploitAdvice {
  label: string;
  key: string;
  /** EV of the best exploit action minus EV of the GTO action, both vs the bot(s) */
  gain: number;
  note: string;
  evs: { label: string; ev: number }[];
  /** preflop: node-lock vs the whole table; postflop: best response vs the locked bot; rule: rule of thumb only */
  kind?: 'preflop' | 'postflop' | 'rule';
  /** profile of the bot (postflop heads-up) */
  profile?: string;
  /** EV vs the bot(s) aligned with the advice's options (when it can grade) */
  optEvs?: number[];
  /** postflop, per option: how the bot answers it as it plays (lock) and as GTO would */
  answers?: ({ lock: BotAnswer; gto: BotAnswer } | null)[];
  /** postflop, per option: chips the bet/raise adds, in bb (0 otherwise) */
  addBB?: number[];
  potBB?: number;
  toCallBB?: number;
  /** your showdown equity vs the bot's range at this spot as it really plays, and if it played GTO */
  eqLock?: number;
  eqGto?: number;
}

export interface GridLayer { label: string; color: string; freq: Float64Array }

export interface Advice {
  source: 'solver' | 'heuristic';
  kind: 'open' | 'call' | 'vsRaise' | 'vsReshove' | 'postflop' | 'other' | 'rfi' | 'vsOpen' | 'vs3bet' | 'vs4bet' | 'vs5bet';
  /** unit of `ev`: '$' = prize-pool fraction (tournament), 'bb' = big blinds (cash) */
  unit?: '$' | 'bb';
  game?: 'tour' | 'cash';
  /** best response against the bots' profiles (cash, hero only) */
  exploit?: ExploitAdvice;
  /** label for the remainder in the strategy grid (default Fold) */
  restLabel?: string;
  /** per-class presence in the acting player's range (cells with 0 are dimmed) */
  present?: Float64Array;
  options: AdviceOption[];
  note: string;
  /** Strategy over 169 classes for display (stacked layers, fold = remainder) */
  layers?: GridLayer[];
  handClass: number;
  /** true when the answer is an exact equilibrium of its (push/fold) model */
  exact?: boolean;
  /** hero's chance to win at showdown vs the opponent's tracked range (heads-up postflop, hero only) */
  equity?: number;
  /** where a postflop answer comes from, and how rough it is (conv = Nash gap as a share of the pot) */
  quality?: { kind: 'solve' | 'book'; iters?: number; conv?: number; potBB?: number };
}

export interface AdvisorCtx {
  /**
   * remaining payouts as fraction of prize pool (index 0 = 1st). Final table: places of the players at
   * this table. Multi-table tournament (with `field`): the places still to be paid in the whole tournament.
   */
  payouts: number[];
  /**
   * multi-table tournament: stacks of every alive player NOT at this table, frozen at the start of the hand
   * (any order; rounded / sorted internally). Absent = final table / single-table ICM (icm()).
   */
  field?: number[];
  rng: () => number;
  cash?: CashCtx;
  /** tournament: each hand seat's bot type (hidden from the player); cash uses cash.profiles instead */
  profiles?: Profile[];
  /** tournament: the hero's hand seat (always plays GTO) */
  hero?: number;
  /** expert bots: what the bot in `seat` knows at its current decision (from its per-seat state; see expert.ts) */
  expert?: (h: Hand, seat: number) => ExpertView | null;
  /** cheaper postflop range tracking (fewer combos / runouts, one shared tracker): server-side bots */
  lite?: boolean;
}

export const COLORS = { raise: '#e6b450', allin: '#ef6461', call: '#4fd1a5' };

function preflopVoluntary(h: Hand) {
  return h.log.filter(a => a.street === 0 && (a.type === 'call' || a.type === 'bet' || a.type === 'raise'));
}

export function pushFoldSpot(h: Hand, payouts: number[], field?: readonly number[]): PushFoldSpot {
  const spot: PushFoldSpot = { stacks: h.startStacks.slice(), button: h.button, sb: h.sb, bb: h.bb, ante: h.ante, payouts: payouts.slice(0, h.n) };
  const f = field ? canonField(field) : [];
  if (f.length) { spot.payouts = payouts.slice(0, h.n + f.length); spot.field = f; }
  return spot;
}

/** Effective stack in BB for an opener at `seat` (vs players still to act behind). */
export function openerEffBB(h: Hand, seat: number): number {
  let eff = 0;
  for (let i = 0; i < h.n; i++) {
    if (i === seat || h.folded[i]) continue;
    eff = Math.max(eff, Math.min(h.startStacks[seat], h.startStacks[i]));
  }
  return eff / h.bb;
}

/** Which solver regime applies to an opener seat (given everyone before folded). */
export function regimeOf(h: Hand, seat: number): 'pushfold' | 'preflop' | 'none' {
  const eff = openerEffBB(h, seat);
  if (eff <= PUSHFOLD_MAX_BB) return 'pushfold';
  if (eff <= PREFLOP_MAX_BB) return 'preflop';
  return 'none';
}

/** Spots (as JSON-able inputs) that may be needed this hand — used to pre-solve in a worker. */
export function neededSolves(h: Hand, payouts: number[], field?: readonly number[]): { pushfold: boolean; preflop: boolean; spot: PushFoldSpot } {
  let pushfold = false, preflop = false;
  for (let s = 0; s < h.n; s++) {
    if (s === h.bbSeat) continue;
    const r = regimeOf(h, s);
    if (r === 'pushfold') pushfold = true;
    if (r === 'preflop') preflop = true;
  }
  return { pushfold, preflop, spot: pushFoldSpot(h, payouts, field) };
}

/**
 * Fictitious play leaves residual mixing; snap to the best action when its EV lead is clear (> $0.2 / $1000;
 * multi-table: $0.2 per $1000 of the table's own equity, `eps`).
 */
function snapMany(freqs: number[], evs: number[], eps = 0.0002): number[] {
  let b = 0;
  for (let i = 1; i < evs.length; i++) if (evs[i] > evs[b]) b = i;
  const second = Math.max(...evs.filter((_, i) => i !== b), -Infinity);
  if (evs[b] - second > eps) return evs.map((_, i) => (i === b ? 1 : 0));
  const s = freqs.reduce((a, x) => a + x, 0) || 1;
  return freqs.map(f => f / s);
}

const bbStr = (chips: number, bb: number) => (Math.round((chips / bb) * 10) / 10) + 'bb';

/** Preflop advice for an arbitrary hand class at the current decision (used to infer ranges). */
export function adviseClass(h: Hand, seat: number, hc: number, ctx: AdvisorCtx): Advice {
  const p = seatProfile(ctx, seat);
  const cash = ctx.cash;
  const gto = cash
    ? (c: number) => cashAdvice(h, seat, c, cash) ?? preflopHeuristic(h, seat, c, ctx)
    : (c: number) => tourDeepAdvice(h, c) ?? solverAdvice(h, seat, c, ctx) ?? preflopHeuristic(h, seat, c, ctx);
  // expert bots (cash and tournament): the GTO answer for a range widened / tightened by its read of the table
  if (p === 'expert') return expertPreflop(h, seat, hc, ctx.expert?.(h, seat) ?? null, gto);
  if (cash) return gto(hc);
  // tournament bots: the solver's answer bent toward the seat's (hidden) type
  return p === 'gto' ? gto(hc) : tourPreflop(h, seat, hc, p, gto);
}

export function advise(h: Hand, seat: number, ctx: AdvisorCtx): Advice {
  const hc = classOf(h.hole[seat][0], h.hole[seat][1]);
  return h.street === 0 ? adviseClass(h, seat, hc, ctx) : postflopHeuristic(h, seat, hc, ctx);
}

function solverAdvice(h: Hand, seat: number, hc: number, ctx: AdvisorCtx): Advice | null {
  if (h.street !== 0) return null;
  const L = h.legal();
  const vol = preflopVoluntary(h);
  const spot = pushFoldSpot(h, ctx.payouts, ctx.field);
  const others = (except: number[]) => h.folded.every((f, i) => f || except.includes(i));
  // snap threshold relative to the $ the table holds (multi-table only; final table keeps $0.0002)
  const sum = (v: number[]) => v.reduce((a, x) => a + x, 0);
  const pfEps = (pf: ReturnType<typeof solvePushFold>) => (spot.field ? 0.0002 * sum(pf.evaluateCached().open[0]) : undefined);
  const psEps = (ps: ReturnType<typeof solvePreflop>) => (spot.field ? 0.0002 * sum(ps.evaluateCached().openV[0]) : undefined);

  // 1) folded to me: open
  if (vol.length === 0) {
    if (seat === h.bbSeat) return null;
    const regime = regimeOf(h, seat);
    const eff = openerEffBB(h, seat).toFixed(1);
    if (regime === 'pushfold') {
      const pf = solvePushFold(spot, PUSHFOLD_ITERS);
      const k = pf.order.indexOf(seat);
      const ev = pf.openerEV(pf.evaluateCached(), k, hc);
      const [fF, fS] = snapMany([1 - pf.push[k][hc], pf.push[k][hc]], [ev.fold, ev.push], pfEps(pf));
      return {
        source: 'solver', kind: 'open', handClass: hc, exact: true,
        note: `Push/fold Nash có ICM (${eff}bb hiệu dụng)`,
        options: [
          { key: 'allin', label: 'All-in', action: { type: 'raise', to: L.maxTo }, freq: fS, ev: ev.push },
          { key: 'fold', label: 'Fold', action: { type: 'fold' }, freq: fF, ev: ev.fold },
        ],
        layers: [{ label: 'All-in', color: COLORS.allin, freq: pf.push[k] }],
      };
    }
    if (regime === 'preflop') {
      const ps = solvePreflop(spot, PREFLOP_ITERS);
      const k = ps.order.indexOf(seat);
      const ev = ps.openerEV(ps.evaluateCached(), k, hc);
      const o = ps.open[k];
      const f = snapMany([o[OF][hc], o[OR][hc], o[OS][hc]], ev, psEps(ps));
      const R = Math.min(L.maxTo, Math.max(L.minTo, ps.raiseTo[k]));
      return {
        source: 'solver', kind: 'open', handClass: hc,
        note: `Preflop solver có ICM (${eff}bb hiệu dụng, mô hình đơn giản hoá)`,
        options: [
          { key: 'raise', label: `Raise ${bbStr(R, h.bb)}`, action: { type: 'raise', to: R }, freq: f[OR], ev: ev[OR] },
          { key: 'allin', label: 'All-in', action: { type: 'raise', to: L.maxTo }, freq: f[OS], ev: ev[OS] },
          { key: 'fold', label: 'Fold', action: { type: 'fold' }, freq: f[OF], ev: ev[OF] },
        ] as AdviceOption[],
        layers: [
          { label: 'Raise', color: COLORS.raise, freq: o[OR] },
          { label: 'All-in', color: COLORS.allin, freq: o[OS] },
        ],
      };
    }
    return null;
  }

  // 2) facing a single open
  if (vol.length === 1 && vol[0].type === 'raise') {
    const opener = vol[0].seat;
    const regime = regimeOf(h, opener);
    if (vol[0].allIn) {
      if (regime === 'pushfold' || regime === 'none') {
        const pf = solvePushFold(spot, PUSHFOLD_ITERS);
        const k = pf.order.indexOf(opener), m = pf.order.indexOf(seat);
        if (m <= k) return null;
        const ev = pf.callerEV(pf.evaluateCached(), k, m, hc);
        const [fF, fC] = snapMany([1 - pf.call[k][m][hc], pf.call[k][m][hc]], [ev.fold, ev.call], pfEps(pf));
        return {
          source: 'solver', kind: 'call', handClass: hc, exact: true, note: 'Gọi all-in theo Nash push/fold có ICM',
          options: [
            { key: 'call', label: 'Call', action: { type: 'call' }, freq: fC, ev: ev.call },
            { key: 'fold', label: 'Fold', action: { type: 'fold' }, freq: fF, ev: ev.fold },
          ],
          layers: [{ label: 'Call', color: COLORS.call, freq: pf.call[k][m] }],
        };
      }
      const ps = solvePreflop(spot, PREFLOP_ITERS);
      const k = ps.order.indexOf(opener), m = ps.order.indexOf(seat);
      if (m <= k) return null;
      const ev = ps.pushCallEV(ps.evaluateCached(), k, m, hc);
      const [fF, fC] = snapMany([1 - ps.vsPush[k][m][hc], ps.vsPush[k][m][hc]], ev, psEps(ps));
      return {
        source: 'solver', kind: 'call', handClass: hc, note: 'Gọi open-shove theo preflop solver có ICM',
        options: [
          { key: 'call', label: 'Call', action: { type: 'call' }, freq: fC, ev: ev[1] },
          { key: 'fold', label: 'Fold', action: { type: 'fold' }, freq: fF, ev: ev[0] },
        ],
        layers: [{ label: 'Call', color: COLORS.call, freq: ps.vsPush[k][m] }],
      };
    }
    if (regime !== 'preflop') return null;
    const ps = solvePreflop(spot, PREFLOP_ITERS);
    const k = ps.order.indexOf(opener), m = ps.order.indexOf(seat);
    if (m <= k) return null;
    const ev = ps.responderEV(ps.evaluateCached(), k, m, hc);
    const v = ps.vsRaise[k][m];
    const canShove = ps.canShove[k][m] && L.canRaise;
    const f = snapMany([v[RF][hc], v[RC][hc], canShove ? v[RS][hc] : 0], canShove ? ev : [ev[0], ev[1], -Infinity], psEps(ps));
    const opts: AdviceOption[] = [
      { key: 'call', label: 'Call', action: { type: 'call' }, freq: f[RC], ev: ev[RC] },
    ];
    if (canShove) opts.push({ key: 'allin', label: 'All-in', action: { type: 'raise', to: L.maxTo }, freq: f[RS], ev: ev[RS] });
    opts.push({ key: 'fold', label: 'Fold', action: { type: 'fold' }, freq: f[RF], ev: ev[RF] });
    return {
      source: 'solver', kind: 'vsRaise', handClass: hc,
      note: `Đối mặt open ${h.positionNames()[opener]} · preflop solver có ICM (mô hình đơn giản hoá)`,
      options: opts,
      layers: [{ label: 'Call', color: COLORS.call, freq: v[RC] }, { label: 'All-in', color: COLORS.allin, freq: v[RS] }],
    };
  }

  // 3) I opened, someone 3bet-shoved, everyone else folded
  if (vol.length === 2 && vol[0].type === 'raise' && !vol[0].allIn && vol[0].seat === seat && vol[1].type === 'raise' && vol[1].allIn && others([seat, vol[1].seat])) {
    if (regimeOf(h, seat) !== 'preflop') return null;
    const ps = solvePreflop(spot, PREFLOP_ITERS);
    const k = ps.order.indexOf(seat), m = ps.order.indexOf(vol[1].seat);
    if (m <= k) return null;
    const ev = ps.reshoveEV(ps.evaluateCached(), k, m, hc);
    const [fF, fC] = snapMany([1 - ps.vsResh[k][m][hc], ps.vsResh[k][m][hc]], ev, psEps(ps));
    return {
      source: 'solver', kind: 'vsReshove', handClass: hc, note: 'Đối mặt 3bet all-in · preflop solver có ICM',
      options: [
        { key: 'call', label: 'Call', action: { type: 'call' }, freq: fC, ev: ev[1] },
        { key: 'fold', label: 'Fold', action: { type: 'fold' }, freq: fF, ev: ev[0] },
      ],
      layers: [{ label: 'Call', color: COLORS.call, freq: ps.vsResh[k][m] }],
    };
  }
  return null;
}

// ---------------- heuristics (estimates) ----------------

const roundTo = (x: number, unit: number) => Math.max(unit, Math.round(x / unit) * unit);

function opt(key: AdviceOption['key'], label: string, action: Action, freq: number): AdviceOption {
  return { key, label, action, freq };
}

function normalize(options: AdviceOption[]): AdviceOption[] {
  const s = options.reduce((a, o) => a + o.freq, 0) || 1;
  return options.filter(o => o.freq > 0).map(o => ({ ...o, freq: o.freq / s }));
}

function openThreshold(playersBehind: number): number {
  return [0.38, 0.38, 0.40, 0.26, 0.19, 0.15, 0.13][playersBehind] ?? 0.13;
}

function preflopHeuristic(h: Hand, seat: number, hc: number, ctx: AdvisorCtx): Advice {
  const L = h.legal();
  const pct = STRENGTH_PCT[hc];
  const vol = preflopVoluntary(h);
  const bb = h.bb;
  const myStackBB = (h.stacks[seat] + h.streetBet[seat]) / bb;
  const base = { source: 'heuristic' as const, kind: 'other' as const, handClass: hc };
  const raises = vol.filter(a => a.type === 'raise');
  const potNow = h.pot;

  if (raises.length === 0) {
    // unopened (or only limps)
    const limps = vol.length;
    if (seat === h.bbSeat && L.canCheck) {
      if (pct <= 0.12 && L.canRaise) {
        const to = Math.min(L.maxTo, roundTo(bb * (3.5 + limps), bb / 2));
        return { ...base, note: 'Ước lượng: BB nâng khi có người limp', options: normalize([opt('raise', 'Raise', { type: 'raise', to }, 0.8), opt('check', 'Check', { type: 'check' }, 0.2)]) };
      }
      return { ...base, note: 'Ước lượng: BB check', options: [opt('check', 'Check', { type: 'check' }, 1)] };
    }
    const order = orderOf(h);
    const behind = order.length - 1 - order.indexOf(seat);
    const th = openThreshold(behind) * 0.92 * (limps ? 0.7 : 1);
    if (pct <= th && L.canRaise) {
      const size = seat === h.sbSeat ? 3 : 2.2;
      const to = Math.min(L.maxTo, roundTo(bb * (size + limps), bb / 10));
      // shallow: open-shove instead
      const shove = myStackBB <= 18;
      const a: Action = shove ? { type: 'raise', to: L.maxTo } : { type: 'raise', to };
      return { ...base, note: `Ước lượng: mở top ${(th * 100).toFixed(0)}% theo vị trí`, options: [opt(shove ? 'allin' : 'raise', shove ? 'All-in' : 'Raise', a, 1)] };
    }
    if (L.canCheck) return { ...base, note: 'Ước lượng', options: [opt('check', 'Check', { type: 'check' }, 1)] };
    // SB completes rarely
    if (seat === h.sbSeat && pct <= 0.55) {
      return { ...base, note: 'Ước lượng: SB limp/fold', options: normalize([opt('call', 'Limp', { type: 'call' }, 0.3), opt('fold', 'Fold', { type: 'fold' }, 0.7)]) };
    }
    return { ...base, note: `Ước lượng: ngoài range mở (top ${(th * 100).toFixed(0)}%)`, options: [opt('fold', 'Fold', { type: 'fold' }, 1)] };
  }

  // facing a raise
  const last = raises[raises.length - 1];
  const raiserStackBB = h.startStacks[last.seat] / bb;
  let villainRange = raises.length === 1 ? 0.22 : raises.length === 2 ? 0.08 : 0.04;
  if (last.allIn) villainRange = Math.max(villainRange, raiserStackBB <= 12 ? 0.35 : raiserStackBB <= 20 ? 0.18 : villainRange);
  const myEq = eqVsRange(hc, topRange(villainRange));
  const toCall = L.toCall;
  const potOdds = toCall / (potNow + toCall);
  const icmPremium = 0.05 + 0.03 * Math.max(0, 6 - h.n) / 4;
  const need = potOdds + icmPremium;
  const committed = toCall >= 0.45 * h.stacks[seat];
  const opts: AdviceOption[] = [];
  const note = `Ước lượng: equity ${(myEq * 100).toFixed(0)}% vs top ${(villainRange * 100).toFixed(0)}%, cần ${(need * 100).toFixed(0)}%`;

  if (last.allIn || committed || !L.canRaise) {
    if (myEq >= need) opts.push(opt('call', 'Call', { type: 'call' }, 1));
    else if (myEq >= need - 0.04) opts.push(opt('call', 'Call', { type: 'call' }, 0.3), opt('fold', 'Fold', { type: 'fold' }, 0.7));
    else opts.push(opt('fold', 'Fold', { type: 'fold' }, 1));
    return { ...base, note, options: normalize(opts) };
  }
  // re-raise for value / some bluffs
  const valueTh = villainRange * 0.3;
  const reraiseTo = myStackBB <= 28 ? L.maxTo : Math.min(L.maxTo, roundTo(h.currentBet * 3, bb / 10));
  const rr: Action = { type: 'raise', to: reraiseTo };
  const rrKey = reraiseTo === L.maxTo ? 'allin' : 'raise';
  const rrLabel = reraiseTo === L.maxTo ? 'All-in' : 'Re-raise';
  if (pct <= valueTh) {
    opts.push(opt(rrKey, rrLabel, rr, 0.85), opt('call', 'Call', { type: 'call' }, 0.15));
  } else if (myEq >= need + 0.02) {
    opts.push(opt('call', 'Call', { type: 'call' }, 0.85), opt(rrKey, rrLabel, rr, 0.15));
  } else if (pct <= 0.45 && pct > 0.3 && hasAceOrSuited(hc)) {
    opts.push(opt(rrKey, rrLabel, rr, 0.12), opt('fold', 'Fold', { type: 'fold' }, 0.88));
  } else {
    opts.push(opt('fold', 'Fold', { type: 'fold' }, 1));
  }
  return { ...base, note, options: normalize(opts) };
}

function hasAceOrSuited(hc: number): boolean {
  const i = Math.floor(hc / 13), j = hc % 13;
  return i < j && (i === 0 || j - i <= 2);
}

function orderOf(h: Hand): number[] {
  const n = h.n, out: number[] = [];
  if (n === 2) return [h.sbSeat, h.bbSeat];
  for (let k = 0; k < n; k++) out.push((h.bbSeat + 1 + k) % n);
  return out;
}

/** Rough preflop range width for a player given their preflop actions. */
function preflopRangeOf(h: Hand, seat: number): number {
  const acts = h.log.filter(a => a.street === 0 && a.seat === seat && (a.type === 'call' || a.type === 'raise' || a.type === 'bet'));
  if (acts.some(a => a.type === 'raise')) {
    const nRaises = h.log.filter(a => a.street === 0 && a.type === 'raise').length;
    return nRaises >= 2 ? 0.1 : 0.22;
  }
  if (acts.some(a => a.type === 'call')) return seat === h.bbSeat ? 0.45 : 0.3;
  return 0.7; // BB check
}

/** Monte Carlo equity of `seat` vs active opponents with action-based ranges. */
export function postflopEquity(h: Hand, seat: number, rng: () => number, trials = 400): number {
  const opps = [];
  for (let i = 0; i < h.n; i++) if (i !== seat && !h.folded[i]) opps.push({ i, range: preflopRangeOf(h, i) });
  const known = new Set<number>([...h.hole[seat], ...h.board]);
  const mine = [...h.hole[seat]];
  const cards = new Array<number>(7);
  let won = 0;
  for (let t = 0; t < trials; t++) {
    const used = new Set(known);
    const draw = () => { let c: number; do { c = Math.floor(rng() * 52); } while (used.has(c)); used.add(c); return c; };
    const oppHands: number[][] = [];
    for (const o of opps) {
      let a = 0, b = 0;
      for (let tries = 0; tries < 30; tries++) {
        a = draw(); b = draw();
        if (STRENGTH_PCT[classOf(a, b)] <= o.range || tries === 29) break;
        used.delete(a); used.delete(b);
      }
      oppHands.push([a, b]);
    }
    const board = h.board.slice();
    while (board.length < 5) board.push(draw());
    cards[0] = mine[0]; cards[1] = mine[1];
    for (let k = 0; k < 5; k++) cards[2 + k] = board[k];
    const me = evaluate(cards);
    let best = 0, ties = 0, lose = false;
    for (const oh of oppHands) {
      cards[0] = oh[0]; cards[1] = oh[1];
      const s = evaluate(cards);
      if (s > me) { lose = true; break; }
      if (s === me) ties++;
      best = Math.max(best, s);
    }
    if (!lose) won += 1 / (1 + ties);
  }
  return won / trials;
}

function postflopHeuristic(h: Hand, seat: number, hc: number, ctx: AdvisorCtx): Advice {
  // tracked-range policy (any number of players); the old equity rule only if it cannot run
  const mw = multiwayAdvice(h, seat, ctx);
  if (mw) return mw;
  const eq = postflopEquity(h, seat, ctx.rng);
  return postflopPolicy(h, seat, hc, eq, `Ước lượng: equity ~${(eq * 100).toFixed(0)}% (Monte Carlo vs range theo hành động preflop)`);
}

/** Legacy equity-driven postflop policy (fallback only; the bots use multiway.ts). */
export function postflopPolicy(h: Hand, seat: number, hc: number, eq: number, note: string): Advice {
  const L = h.legal();
  const pot = h.pot; // includes current street bets
  const base = { source: 'heuristic' as const, kind: 'other' as const, handClass: hc };
  const unit = Math.max(1, h.bb / 10);
  const betTo = (frac: number) => Math.min(L.maxTo, Math.max(L.minTo, roundTo(h.streetBet[seat] + frac * pot, unit)));
  const opts: AdviceOption[] = [];
  const amAggressor = h.preflopAggressor === seat;
  const nOpp = h.activeCount() - 1;

  if (L.canCheck) {
    if (!L.canRaise) return { ...base, note, options: [opt('check', 'Check', { type: 'check' }, 1)] };
    const vBet = (frac: number): AdviceOption => {
      const to = betTo(frac);
      return opt(to >= L.maxTo ? 'allin' : 'bet', to >= L.maxTo ? 'All-in' : `Bet ${Math.round(frac * 100)}%`, { type: 'bet', to }, 0);
    };
    if (eq >= 0.7) opts.push({ ...vBet(0.66), freq: 0.85 }, opt('check', 'Check', { type: 'check' }, 0.15));
    else if (eq >= 0.5) opts.push({ ...vBet(0.33), freq: nOpp > 1 ? 0.25 : 0.45 }, opt('check', 'Check', { type: 'check' }, nOpp > 1 ? 0.75 : 0.55));
    else if (eq < 0.35) {
      const bluff = amAggressor && h.street === 1 && nOpp === 1 ? 0.4 : nOpp === 1 ? 0.12 : 0.04;
      opts.push({ ...vBet(0.5), freq: bluff }, opt('check', 'Check', { type: 'check' }, 1 - bluff));
    } else {
      const probe = amAggressor && nOpp === 1 && h.street === 1 ? 0.5 : 0.15;
      opts.push({ ...vBet(0.33), freq: probe }, opt('check', 'Check', { type: 'check' }, 1 - probe));
    }
    return { ...base, note, options: normalize(opts) };
  }

  const toCall = L.toCall;
  const potOdds = toCall / (pot + toCall);
  const committed = toCall >= 0.5 * h.stacks[seat];
  const raiseTo = Math.min(L.maxTo, roundTo(h.currentBet * 3, unit));
  const shallow = h.stacks[seat] <= 2 * pot;
  const raiseAction: Action = { type: 'raise', to: shallow ? L.maxTo : raiseTo };
  const rKey = shallow || raiseTo >= L.maxTo ? 'allin' : 'raise';
  const rLabel = rKey === 'allin' ? 'All-in' : 'Raise';
  if (eq >= 0.8 && L.canRaise) opts.push(opt(rKey, rLabel, raiseAction, 0.6), opt('call', 'Call', { type: 'call' }, 0.4));
  else if (eq >= potOdds + 0.05 || (committed && eq >= potOdds)) opts.push(opt('call', 'Call', { type: 'call' }, 1));
  else if (eq >= potOdds - 0.08) opts.push(opt('call', 'Call', { type: 'call' }, 0.4), opt('fold', 'Fold', { type: 'fold' }, 0.6));
  else if (eq < 0.2 && L.canRaise && nOpp === 1) opts.push(opt(rKey, rLabel, raiseAction, 0.04), opt('fold', 'Fold', { type: 'fold' }, 0.96));
  else opts.push(opt('fold', 'Fold', { type: 'fold' }, 1));
  return { ...base, note: note + `, pot odds cần ${(potOdds * 100).toFixed(0)}%`, options: normalize(opts) };
}

/** Sample an action from advice. */
export function sampleAction(a: Advice, rng: () => number): AdviceOption {
  let x = rng();
  for (const o of a.options) { if ((x -= o.freq) <= 0) return o; }
  return a.options[a.options.length - 1];
}
