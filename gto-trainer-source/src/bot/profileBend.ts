/**
 * How each bot profile bends a postflop strategy. No imports, so the solver (and its Web Worker) can use
 * exactly the same rule as the bots at the table: node-locking a bot in the solver reproduces how it plays.
 */
export type BendProfile = 'gto' | 'nit' | 'station' | 'maniac';
export type BendKind = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

/**
 * Bend one combo's action frequencies toward a profile.
 * kinds[i]: action kind; sizes[i]: chips the bet/raise puts in (to compare sizes; ignored otherwise).
 *  - station: facing a bet, moves 75% of folds and 80% of raises to call; first to act, checks 45% of its bets
 *  - nit: facing a bet, moves 45% of calls and 50% of raises to fold; first to act, checks 45% of its bets
 *  - maniac: facing a bet, calls 60% of its folds and raises the biggest size with 35% of its calls;
 *            first to act, bets the biggest size with 60% of its checks
 */
export function bendFreqs(p: BendProfile, kinds: readonly BendKind[], sizes: readonly number[], freqs: readonly number[]): number[] {
  const f = freqs.slice();
  if (p === 'gto') return f;
  const idx = (pred: (k: BendKind) => boolean) => kinds.map((k, i) => (pred(k) ? i : -1)).filter(i => i >= 0);
  const fold = idx(k => k === 'fold'), check = idx(k => k === 'check'), call = idx(k => k === 'call');
  const aggr = idx(k => k === 'bet' || k === 'raise' || k === 'allin');
  const facing = fold.length > 0;
  const biggest = aggr.length ? [aggr.reduce((a, b) => (sizes[b] > sizes[a] ? b : a))] : [];
  const move = (from: number[], to: number[], share: number) => {
    if (!from.length || !to.length) return;
    let moved = 0;
    for (const i of from) { const d = f[i] * share; f[i] -= d; moved += d; }
    let tot = 0;
    for (const i of to) tot += f[i];
    for (const i of to) f[i] += tot > 0 ? moved * (f[i] / tot) : moved / to.length;
  };
  if (p === 'station') {
    if (facing) { move(fold, call, 0.75); move(aggr, call, 0.8); }
    else move(aggr, check, 0.45);
  } else if (p === 'nit') {
    if (facing) { move(call, fold, 0.45); move(aggr, fold, 0.5); }
    else move(aggr, check, 0.45);
  } else {
    if (facing) { move(fold, call, 0.6); move(call, biggest, 0.35); }
    else move(check, biggest.length ? biggest : aggr, 0.6);
  }
  return f;
}
