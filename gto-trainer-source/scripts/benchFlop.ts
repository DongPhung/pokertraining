// Speed / convergence of flop solves:  npx tsx scripts/benchFlop.ts [ms] [combos] [sample] [tree]
import { PostflopSolver } from '../src/gto/postflopSolver';
import { solveAndMeasure } from '../src/gto/pfShared';
import { parseCards } from '../src/engine/cards';
import { classToCombos } from '../src/gto/combos';
import { topRange } from '../src/gto/equity';
const [ms, combos, sample, tree] = [Number(process.argv[2] ?? 3000), Number(process.argv[3] ?? 160), Number(process.argv[4] ?? 4), process.argv[5] ?? 'full'];
const spots = [
  { name: 'SRP 100bb', b: 'Ks 7d 2c', pot: 550, st: 9750, r: [0.4, 0.25] },
  { name: '3bet pot', b: 'Qh Td 4s', pot: 2050, st: 8900, r: [0.1, 0.12] },
  { name: 'SRP 2-tone', b: '8h 6h 3c', pot: 550, st: 9750, r: [0.4, 0.3] },
];
for (const sp of spots) {
  const spot: any = { board: parseCards(sp.b), ranges: [classToCombos(topRange(sp.r[0])), classToCombos(topRange(sp.r[1]))], pot: sp.pot,
    stacks: [sp.st, sp.st], tableStacks: [sp.st, sp.st], seats: [0, 1], payouts: [1, 0], chipEV: true, bb: 100, maxCombos: combos, tree, turnSample: sample };
  const t0 = Date.now(); const s = new PostflopSolver(spot); const tb = Date.now() - t0;
  const conv = solveAndMeasure(s, ms, 5000); const dt = Date.now() - t0;
  const mem = process.memoryUsage().heapUsed / 1e6;
  console.log(`${sp.name} ${tree}: build ${tb}ms, ${s.nodeCount} nodes, n=${s.pl[0].n}/${s.pl[1].n}, total ${dt}ms, eq ${s.eqMs}ms, ${s.iterations} it, flop deviation ${(conv * 100).toFixed(2)}% pot, heap ${mem.toFixed(0)}MB`);
  const root = s.query([])!;
  console.log('  root acts', root.acts.map(a => a.label).join(','));
}
