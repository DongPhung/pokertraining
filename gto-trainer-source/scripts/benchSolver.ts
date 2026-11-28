// Speed / convergence check of the turn & river solves with the in-game budgets:  npx tsx scripts/benchSolver.ts
import { PostflopSolver, runBench } from '../src/gto/postflopSolver';
import { solveAndMeasure } from '../src/gto/pfShared';
import { parseCards } from '../src/engine/cards';
import { classToCombos } from '../src/gto/combos';
import { topRange } from '../src/gto/equity';
runBench(); console.log('bench ms', runBench(), runBench());
// keep in sync with TURN_PARAMS / RIVER_* in src/bot/handModel.ts (not imported: it pulls in the Web Worker)
const P: any = { compact: { ms: 2200, iters: 160, combos: 220, sample: 0 }, full: { ms: 2600, iters: 800, combos: 200, sample: 4 } };
const spots = [
  { name: 'SRP 100bb', b: 'Ks 7d 2c 9h', pot: 600, st: 9400, r: [0.35, 0.25] },
  { name: '3bet pot', b: 'Qh Td 4s 4c', pot: 2200, st: 7800, r: [0.12, 0.1] },
  { name: 'SRP 2-tone', b: '8h 6h 3c Jd', pot: 550, st: 9450, r: [0.3, 0.3] },
];
for (const sp of spots) for (const tree of ['compact', 'full']) {
  const p = P[tree];
  const spot: any = { board: parseCards(sp.b), ranges: [classToCombos(topRange(sp.r[0])), classToCombos(topRange(sp.r[1]))], pot: sp.pot,
    stacks: [sp.st, sp.st], tableStacks: [sp.st, sp.st], seats: [0, 1], payouts: [1, 0], chipEV: true, bb: 100, maxCombos: p.combos, tree, riverSample: p.sample };
  const t0 = Date.now(); const s = new PostflopSolver(spot); const conv = solveAndMeasure(s, p.ms, p.iters); const dt = Date.now() - t0;
  console.log(`${sp.name} ${tree}: ${dt}ms total, ${s.iterations} it, turn deviation ${(conv * 100).toFixed(2)}% pot`);
}
// river re-solve
const rs: any = { board: parseCards('Ks 7d 2c 9h 3s'), ranges: [classToCombos(topRange(0.3)), classToCombos(topRange(0.25))], pot: 1200, stacks: [8800, 8800], tableStacks: [8800, 8800], seats: [0, 1], payouts: [1, 0], chipEV: true, bb: 100, maxCombos: 260, tree: 'full' };
const t0 = Date.now(); const s = new PostflopSolver(rs); const conv = solveAndMeasure(s, 900, 300);
console.log(`river re-solve: ${Date.now() - t0}ms, ${s.iterations} it, ${(conv * 100).toFixed(2)}% pot`);
