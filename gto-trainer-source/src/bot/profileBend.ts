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
export type BendProfile = 'gto' | 'nit' | 'station' | 'maniac';
export type BendKind = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

/** The combo being bent: strength 0..1 vs the opponent's range and the street (1 flop, 2 turn, 3 river). */
export interface BendHand { s: number; street: 1 | 2 | 3 }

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
  maniac: x => {
    const { band: b, facing, hand } = x;
    const big = x.biggest.length ? x.biggest : x.aggr;
    if (facing) {
      if (b === 'draw') { x.move(x.fold, big, 0.4); x.move(x.fold, x.call, 0.5); } // check-raise draws
      else if (b === 'air') { x.move(x.fold, big, hand.street === 3 ? 0.18 : 0.15); x.move(x.fold, x.call, 0.35); }
      else if (b === 'medium') x.move(x.fold, x.call, 0.8); // showdown hands call, not raise
      else { x.move(x.fold, x.call, 1); x.move(x.call, big, 0.55); }
    } else {
      if (b === 'draw') x.move(x.check, big, 0.85);
      else if (b === 'air') x.move(x.check, big, hand.street === 3 ? 0.7 : 0.65);
      else if (b === 'medium') x.move(x.check, big, 0.2);
      else x.move(x.check, big, 0.8);
    }
  },
};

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
