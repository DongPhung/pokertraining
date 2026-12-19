// Speed of the push/fold and preflop solves with the tournament-wide ICM model (fieldIcm.ts) vs the final table:
//   npx tsx scripts/benchFieldIcm.ts
import { PushFoldSolver } from '../src/gto/pushfold';
import { PreflopSolver } from '../src/gto/preflop';
import { canonField } from '../src/gto/fieldIcm';
import { MTT_PAYOUTS } from '../src/engine/mtt';
import { PUSHFOLD_ITERS, PREFLOP_ITERS } from '../src/bot/advisor';

const FT = [0.4, 0.25, 0.15, 0.1, 0.06, 0.04];
const bb = 20000;
let seed = 3;
const r = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const fieldOf = (k: number) => canonField(Array.from({ length: k }, () => Math.round((0.3 + 1.7 * r()) * 1e6)));
const pfSt = [12, 9, 14, 7, 11, 13].map(x => x * bb), preSt = [30, 22, 41, 18, 27, 35].map(x => x * bb);
const base = { button: 0, sb: bb / 2, bb, ante: bb };
function time(f: () => void, reps = 3) {
  f();
  const t = performance.now();
  for (let i = 0; i < reps; i++) f();
  return (performance.now() - t) / reps;
}
for (const [name, field] of [['final table', null], ['20 alive', fieldOf(14)], ['40 alive', fieldOf(34)], ['80 alive', fieldOf(74)]] as const) {
  const pay = field ? MTT_PAYOUTS.slice(0, 6 + field.length) : FT;
  const extra = field ? { field: field as number[] } : {};
  const pf = time(() => new PushFoldSolver({ stacks: pfSt, ...base, payouts: pay, ...extra }).solve(PUSHFOLD_ITERS));
  const pfc = time(() => new PushFoldSolver({ stacks: pfSt, ...base, payouts: pay, ...extra }));
  const pre = time(() => new PreflopSolver({ stacks: preSt, ...base, payouts: pay, ...extra }).solve(PREFLOP_ITERS));
  const prec = time(() => new PreflopSolver({ stacks: preSt, ...base, payouts: pay, ...extra }));
  console.log(name.padEnd(12), `push/fold ${pf.toFixed(0)} ms (model ${pfc.toFixed(1)})   preflop ${pre.toFixed(0)} ms (model ${prec.toFixed(1)})`);
}
