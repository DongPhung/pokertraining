/**
 * How each bot profile bends a postflop strategy. No imports, so the solver (and its Web Worker) can use
 * exactly the same rule as the bots at the table: node-locking a bot in the solver reproduces how it plays.
 *
 * The bend depends on the combo's strength (equity 0..1 vs the opponent's range at the node, see
 * src/bot/strength.ts): each profile deviates from the solver in the part of its range where that kind of
 * player really deviates (a nit over-folds medium hands, not the nuts; a maniac bluffs with draws and air,
 * not with its showdown hands). A guard shared by every profile (GTO included) keeps the top of the range
 * from folding or giving up value on the river.
 *
 * Adding a profile: add its name to BendProfile and a rule to RULES (a function that moves frequency
 * between action groups through `x.move`). The table (profilePostflop) and the solver lock pick it up.
 */
export type BendProfile = 'gto' | 'nit' | 'station' | 'maniac' | 'expert';
export type BendKind = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

/**
 * What an expert bot knows at a decision (computed outside from its per-seat state, see src/bot/expert.ts;
 * plain numbers so the rule stays pure). Deviations are already shrunk toward the population by sample size.
 */
export interface ExpertView {
  /** gear: 0 balanced, 1 tight-aggressive, 2 loose-aggressive, 3 trappy */
  gear: 0 | 1 | 2 | 3;
  /** opponents' fold-to-bet minus the population's (+ = over-folders, − = calling stations) */
  fold: number;
  /** opponents' postflop aggression minus the population's (+ = maniacs, − = passive / nits) */
  aggr: number;
  /** opponents' VPIP minus the population's (+ = loose, − = tight) */
  loose: number;
  /** stack-to-pot ratio at the decision */
  spr: number;
  /** in position on this street */
  ip: boolean;
  /** tournament ICM: + = it covers the opponents near a pay jump (pressure them), − = it is under pressure */
  icm: number;
}

/**
 * The combo being bent: strength 0..1 vs the opponent's range and the street (1 flop, 2 turn, 3 river).
 * scare: how much the last board card changes things (0 blank … 1 overcard + completes draws), see boardScare.
 * exp: the expert bot's view (only for profile 'expert').
 */
export interface BendHand { s: number; street: 1 | 2 | 3; scare?: number; exp?: ExpertView }

/**
 * How scary the newest board card is for the player who did not bet the previous street:
 * an overcard to the board, a third card of a suit (flush possible), a card making three to a straight, a pair.
 * Flop: a neutral 0.4 (more with an ace/king on board). Cards: rank = c >> 2 (0 = deuce … 12 = ace), suit = c & 3.
 */
export function boardScare(board: readonly number[]): number {
  if (board.length < 3) return 0;
  const rank = (c: number) => c >> 2, suit = (c: number) => c & 3;
  if (board.length === 3) return board.some(c => rank(c) >= 11) ? 0.5 : 0.4;
  const prev = board.slice(0, -1), c = board[board.length - 1];
  let x = 0;
  const maxPrev = Math.max(...prev.map(rank));
  if (rank(c) > maxPrev) x += rank(c) >= 11 ? 0.55 : 0.4;
  const sameSuit = board.filter(b => suit(b) === suit(c)).length;
  if (sameSuit === 3) x += 0.4; else if (sameSuit >= 4) x += 0.3;
  const ranks = new Set(board.map(rank));
  if (ranks.has(12)) ranks.add(-1); // wheel
  const window = (set: Set<number>, r: number) => { let best = 0; for (let lo = r - 4; lo <= r; lo++) { let k = 0; for (let q = lo; q <= lo + 4; q++) if (set.has(q)) k++; best = Math.max(best, k); } return best; };
  const prevRanks = new Set(prev.map(rank));
  if (prevRanks.has(12)) prevRanks.add(-1);
  const r = rank(c);
  if (window(ranks, r) >= 3 && window(prevRanks, r) < 3) x += 0.35;
  if (prev.some(b => rank(b) === r)) x += 0.1;
  return Math.min(1, x);
}

/** Strength bands. TOP ≈ the top few % of a range (on the river: beats nearly everything the opponent has). */
export function band(hand: BendHand): 'nuts' | 'top' | 'strong' | 'medium' | 'draw' | 'air' {
  const { s, street } = hand;
  if (street === 3 && s >= 0.995) return 'nuts';
  if (s >= (street === 3 ? 0.93 : 0.85)) return 'top';
  if (s >= (street === 3 ? 0.78 : 0.68)) return 'strong';
  if (s >= (street === 3 ? 0.45 : 0.48)) return 'medium';
  // on the flop/turn the weak part of the range splits into draws (some equity) and air; river: all air
  if (street < 3 && s >= 0.28) return 'draw';
  return 'air';
}

/** Index groups of one decision and a frequency mover between them. */
export interface BendCtx {
  f: number[];
  kinds: readonly BendKind[];
  sizes: readonly number[];
  hand: BendHand;
  band: ReturnType<typeof band>;
  facing: boolean;
  fold: number[]; check: number[]; call: number[];
  /** bets, raises and all-ins */
  aggr: number[];
  /** the biggest aggressive action (by chips), as a one-element group (empty if none) */
  biggest: number[];
  /** a value size: the largest non-all-in bet/raise (else the all-in) */
  value: number[];
  /** move `share` of the frequency of `from` to `to` (split by `to`'s current frequencies, evenly if 0) */
  move(from: number[], to: number[], share: number): void;
}

type Rule = (x: BendCtx) => void;

const RULES: Record<Exclude<BendProfile, 'gto'>, Rule> = {
  nit: x => {
    const { band: b, facing, hand } = x;
    if (facing) {
      if (b === 'air' || b === 'draw') { x.move(x.call, x.fold, 0.6); x.move(x.aggr, x.fold, 0.85); }
      else if (b === 'medium') { x.move(x.call, x.fold, hand.street === 3 ? 0.45 : 0.35); x.move(x.aggr, x.call, 0.7); }
      else if (b === 'strong') x.move(x.aggr, x.call, 0.35);
    } else {
      if (b === 'air' || b === 'draw') x.move(x.aggr, x.check, 0.8); // few bluffs
      else if (b === 'medium') x.move(x.aggr, x.check, 0.5); // pot control
    }
  },
  station: x => {
    const { band: b, facing, hand } = x;
    if (facing) {
      if (b === 'air') { x.move(x.fold, x.call, hand.street === 3 ? 0.35 : 0.55); x.move(x.aggr, x.call, 0.9); }
      else if (b === 'draw') { x.move(x.fold, x.call, 0.8); x.move(x.aggr, x.call, 0.9); }
      else if (b === 'medium') { x.move(x.fold, x.call, 0.9); x.move(x.aggr, x.call, 0.85); }
      else if (b === 'strong') { x.move(x.fold, x.call, 1); x.move(x.aggr, x.call, 0.6); }
      else if (hand.street === 1) x.move(x.aggr, x.call, 0.35); // slowplays the top only on the flop
    } else {
      if (b === 'air' || b === 'draw') x.move(x.aggr, x.check, 0.7);
      else if (b === 'medium') x.move(x.aggr, x.check, 0.5);
      else if (b === 'strong') x.move(x.aggr, x.check, 0.3);
      else if (hand.street === 1) x.move(x.aggr, x.check, 0.25);
    }
  },
  maniac: x => maniacRule(x),
  expert: x => expertRule(x),
};


// ---------------- shared helpers for the balanced profiles (maniac, expert) ----------------
const sumOf = (x: BendCtx, g: number[]) => g.reduce((a, i) => a + x.f[i], 0);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Set the share of aggressive actions to `target` (first to act: taken from / given to check; facing a bet:
 * from / to fold and call, in proportion). Frequencies inside the aggressive group keep their proportions.
 */
function setAggr(x: BendCtx, target: number) {
  if (!x.aggr.length) return;
  const passive = x.facing ? [...x.fold, ...x.call] : x.check;
  const a = sumOf(x, x.aggr), p = sumOf(x, passive);
  const t = clamp(target, 0, 1);
  if (t > a + 1e-9 && p > 0) x.move(passive, a > 0 ? x.aggr : x.value, Math.min(1, (t - a) / p));
  else if (t < a - 1e-9 && a > 0) x.move(x.aggr, passive.length ? passive : x.aggr, (a - t) / a);
}

/** Size weights of a style: share of each kind of aggressive action (normalized over the sizes on offer). */
export interface SizeMix { small: number; mid: number; big: number; allin: number }

/**
 * Spread the aggressive share over the sizes with fixed weights that do not depend on the hand: the same size
 * distribution for value and bluffs, so the size tells nothing. Sizes: all-in → allin; non-all-in sorted by
 * chips: one → mid, two → small / big, three or more → smallest small, largest big, the rest mid.
 */
function balanceSizes(x: BendCtx, mix: SizeMix) {
  if (x.aggr.length < 2) return;
  const tot = sumOf(x, x.aggr);
  if (!(tot > 0)) return;
  const non = x.aggr.filter(i => x.kinds[i] !== 'allin').sort((a, b) => x.sizes[a] - x.sizes[b]);
  const w = new Map<number, number>();
  // the all-in is one of the sizes only when it is not far bigger than the biggest regular size
  // (first to act: ≤ ~1.9× the biggest bet, i.e. ≲ 2.4 pot; facing a bet: ≤ ~2.6× the raise)
  const maxNon = non.length ? x.sizes[non[non.length - 1]] : 0;
  const cap = x.facing ? 2.6 : 1.9;
  for (const i of x.aggr) if (x.kinds[i] === 'allin') w.set(i, !non.length || x.sizes[i] <= cap * maxNon ? mix.allin : 0);
  if (non.length === 1) w.set(non[0], mix.mid);
  else if (non.length === 2) { w.set(non[0], mix.small); w.set(non[1], mix.big); }
  else non.forEach((i, k) => w.set(i, k === 0 ? mix.small : k === non.length - 1 ? mix.big : mix.mid / (non.length - 2)));
  let ws = 0;
  for (const v of w.values()) ws += v;
  if (!(ws > 0)) return;
  for (const i of x.aggr) x.f[i] = (tot * (w.get(i) ?? 0)) / ws;
}

/**
 * Maniac = an experienced loose-aggressive regular: bets and raises a lot, but picks its bluffs (draws first,
 * then hands with no showdown value), barrels scare cards and gives up on blanks, and sizes value and bluffs
 * with the same polarized mix (75% / 125% / all-in). It still over-bluffs the river a little (about half of
 * its big river bets are bluffs vs about a third for a balanced player): call it down a bit wider.
 * Targets are the final share of aggressive actions: a = gto + (1 − gto) · k.
 */
function maniacRule(x: BendCtx) {
  const { band: b, facing, hand } = x;
  const st = hand.street, sc = hand.scare ?? 0.4;
  const a0 = sumOf(x, x.aggr);
  const up = (k: number) => setAggr(x, a0 + (1 - a0) * clamp(k, 0, 1));
  if (!facing) {
    if (st === 1) up({ nuts: 0.6, top: 0.6, strong: 0.6, medium: 0.3, draw: 0.7, air: 0.3 }[b]);
    else if (st === 2) up({ nuts: 0.7, top: 0.7, strong: 0.55, medium: 0.18, draw: 0.45 + 0.35 * sc, air: 0.12 + 0.4 * sc }[b]);
    else {
      // river: bluff with the bottom (no showdown value), check the weak showdown hands
      const k = b === 'air' ? (hand.s < 0.22 ? 0.32 + 0.25 * sc : 0.08 + 0.08 * sc) : { nuts: 0.95, top: 0.9, strong: 0.7, medium: 0.05, draw: 0.2 }[b];
      up(k);
    }
    balanceSizes(x, { small: 0.25, mid: 0.5, big: 0.2, allin: 0.05 });
    return;
  }
  // facing a bet
  if (b === 'nuts' || b === 'top') { x.move(x.fold, x.call, 1); x.move(x.call, x.aggr, st === 3 ? 0.7 : 0.55); }
  else if (b === 'strong') { x.move(x.fold, x.call, 1); x.move(x.call, x.aggr, st === 3 ? 0.15 : 0.3); }
  else if (b === 'medium') { x.move(x.fold, x.call, st === 3 ? 0.45 : 0.6); x.move(x.aggr, x.call, 0.5); }
  else if (b === 'draw') { x.move(x.fold, x.aggr, 0.3); x.move(x.fold, x.call, 0.45); }
  else x.move(x.fold, x.aggr, st === 3 ? 0.08 : 0.12 * (0.5 + sc));
  balanceSizes(x, { small: 0.6, mid: 0.6, big: 0.6, allin: 0.3 });
}

/**
 * Expert = a very experienced player: GTO by default, adjusted modestly by its current gear and by what it has
 * seen from the opponents in the pot (shrunk toward the population by sample size), plus stack depth, position
 * and ICM. Sizes follow a mix that depends on the opponents and the gear, never on the hand.
 */
function expertRule(x: BendCtx) {
  const { band: b, facing, hand } = x;
  const v: ExpertView = hand.exp ?? { gear: 0, fold: 0, aggr: 0, loose: 0, spr: 4, ip: true, icm: 0 };
  const st = hand.street, sc = hand.scare ?? 0.4;
  const a0 = sumOf(x, x.aggr);
  const lag = v.gear === 2, tag = v.gear === 1, trap = v.gear === 3;
  const weak = b === 'air' || b === 'draw';
  if (!facing) {
    if (weak) {
      // bluff more vs over-folders / in position / on scare cards / when it covers near a pay jump, less vs stations
      let mul = 1 + 2.2 * v.fold + (lag ? 0.2 : tag ? -0.2 : 0) + (v.ip ? 0.06 : -0.04) + (st > 1 ? 0.35 * (sc - 0.4) : 0) + 0.35 * Math.max(0, v.icm);
      if (b === 'air' && st === 3 && hand.s > 0.25) mul *= 0.6; // river: weak showdown hands check
      setAggr(x, a0 * clamp(mul, 0.25, 2.2) + (lag && b === 'draw' ? 0.08 : 0));
    } else if (b === 'medium') {
      // thin value vs stations, pot control vs folders / in the tight gear
      const k = -1.6 * v.fold - (tag ? 0.08 : 0) + (lag ? 0.05 : 0);
      setAggr(x, k >= 0 ? a0 + (1 - a0) * Math.min(0.4, k) : a0 * Math.max(0.5, 1 + k));
    } else if (st < 3 && (v.aggr > 0.04 || (trap && v.aggr > -0.02))) {
      // strong hands: let aggressive opponents bet into them (the trappy gear slowplays unless they are passive)
      setAggr(x, a0 * (1 - (trap ? 0.3 : 0) - Math.min(0.3, 2 * Math.max(0, v.aggr))));
    } else if (v.fold < -0.04) setAggr(x, a0 + (1 - a0) * Math.min(0.5, -2 * v.fold));
    // sizes: bigger vs stations, smaller vs folders; all-in when the stack is short
    const big = 0.25 + clamp(-2 * v.fold, -0.15, 0.35) + (lag ? 0.08 : 0);
    const small = 0.35 + clamp(2 * v.fold, -0.2, 0.3) + (tag ? 0.08 : 0);
    balanceSizes(x, { small: Math.max(0.05, small), mid: 0.4, big: Math.max(0.05, big), allin: v.spr <= 1.2 ? 0.8 : v.spr <= 2.5 ? 0.15 : 0.03 });
    return;
  }
  // facing a bet
  const fear = Math.max(0, -v.icm);
  if (b === 'medium' || weak) {
    // bluff-catch more vs aggressive players, fold more vs passive ones and under ICM pressure
    if (v.aggr > 0) x.move(x.fold, x.call, Math.min(0.5, 2.5 * v.aggr) * (b === 'air' ? 0.4 : 1));
    else x.move(x.call, x.fold, Math.min(0.45, -2.5 * v.aggr));
    if (fear > 0) x.move(x.call, x.fold, Math.min(0.5, 0.45 * fear));
    if (tag) x.move(x.call, x.fold, 0.1);
    if (b === 'draw') x.move(x.fold, x.aggr, clamp(1.2 * v.fold, 0, 0.25) + (lag ? 0.12 : 0));
    if (b === 'air' && lag && st < 3) x.move(x.fold, x.aggr, 0.04 + clamp(v.fold, 0, 0.1));
    if (v.spr < 1 && b === 'medium') x.move(x.fold, x.call, 0.5);
  } else {
    if (trap && st < 3) x.move(x.aggr, x.call, 0.35);
    else if (lag || v.fold < -0.04) x.move(x.call, x.aggr, 0.2 + clamp(-v.fold, 0, 0.2));
  }
  balanceSizes(x, { small: 0.6, mid: 0.6, big: 0.6, allin: v.spr <= 1.5 ? 1 : 0.25 });
}

/**
 * Guard for every profile: the top of the range never folds and never turns a raise into a call/fold;
 * on the river the nuts raises when bet into (≥ 90%) and value-bets when checked to / first to act.
 */
function guard(x: BendCtx) {
  const { band: b, facing, hand } = x;
  if (b !== 'nuts' && b !== 'top') return;
  const raiseTo = x.aggr.length ? x.aggr : [];
  if (facing) {
    x.move(x.fold, raiseTo.length && b === 'nuts' ? raiseTo : x.call.length ? x.call : raiseTo, 1);
    if (hand.street === 3 && b === 'nuts' && raiseTo.length) {
      const tot = raiseTo.reduce((a, i) => a + x.f[i], 0);
      if (tot < 0.92) x.move(x.call, tot > 0 ? raiseTo : x.value, 1);
    }
  } else if (hand.street === 3 && x.aggr.length) {
    const tot = x.aggr.reduce((a, i) => a + x.f[i], 0);
    const target = b === 'nuts' ? 0.95 : 0.88;
    if (tot < target) {
      const chk = x.check.reduce((a, i) => a + x.f[i], 0);
      const need = chk > 0 ? Math.min(1, (target - tot) / chk) : 0;
      x.move(x.check, tot > 0 ? x.aggr : x.value, need);
    }
  }
}

/**
 * Bend one combo's action frequencies toward a profile.
 * kinds[i]: action kind; sizes[i]: chips the bet/raise puts in (to compare sizes; ignored otherwise);
 * hand: the combo's strength and street (without it the combo is treated as a medium hand on the turn).
 */
export function bendFreqs(p: BendProfile, kinds: readonly BendKind[], sizes: readonly number[], freqs: readonly number[], hand?: BendHand): number[] {
  const f = freqs.slice();
  const h: BendHand = hand ?? { s: 0.55, street: 2 };
  const idx = (pred: (k: BendKind) => boolean) => kinds.map((k, i) => (pred(k) ? i : -1)).filter(i => i >= 0);
  const aggr = idx(k => k === 'bet' || k === 'raise' || k === 'allin');
  const nonAllIn = aggr.filter(i => kinds[i] !== 'allin');
  const pickMax = (g: number[]) => (g.length ? [g.reduce((a, b) => (sizes[b] > sizes[a] ? b : a))] : []);
  const x: BendCtx = {
    f, kinds, sizes, hand: h, band: band(h),
    fold: idx(k => k === 'fold'), check: idx(k => k === 'check'), call: idx(k => k === 'call'),
    aggr, facing: kinds.includes('fold') || kinds.includes('call'),
    biggest: pickMax(aggr),
    value: nonAllIn.length ? pickMax(nonAllIn) : pickMax(aggr),
    move(from, to, share) {
      if (!from.length || !to.length || !(share > 0)) return;
      let moved = 0;
      for (const i of from) { const d = f[i] * share; f[i] -= d; moved += d; }
      if (!(moved > 0)) return;
      let tot = 0;
      for (const i of to) tot += f[i];
      for (const i of to) f[i] += tot > 0 ? moved * (f[i] / tot) : moved / to.length;
    },
  };
  if (p !== 'gto') RULES[p](x);
  guard(x);
  return f;
}
