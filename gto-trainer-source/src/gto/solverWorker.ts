import { PushFoldSolver } from './pushfold';
import { PreflopSolver } from './preflop';
import { PostflopSolver, runBench } from './postflopSolver';
import { serializeNode, solveAndMeasure } from './pfShared';

const solves = new Map<number, PostflopSolver>();

self.onmessage = (e: MessageEvent) => {
  const d = e.data;
  const post = (m: unknown) => (self as unknown as Worker).postMessage(m);
  if (d.type === 'pf-solve') {
    const s = new PostflopSolver(d.spot);
    const conv = solveAndMeasure(s, d.timeMs, d.maxIters);
    solves.set(d.sid, s);
    if (solves.size > 3) solves.delete(solves.keys().next().value!);
    post({ id: d.id, iterations: s.iterations, conv });
    return;
  }
  if (d.type === 'pf-reach') {
    const s = solves.get(d.sid);
    post({ id: d.id, reach: s ? s.reaches(d.path, d.lock) : null });
    return;
  }
  if (d.type === 'pf-bench') {
    runBench();
    post({ id: d.id, ms: runBench() });
    return;
  }
  if (d.type === 'pf-query') {
    const s = solves.get(d.sid);
    post({ id: d.id, node: s ? serializeNode(s, d.path, d.evCombos) : null });
    return;
  }
  if (d.type === 'pf-exploit') {
    const s = solves.get(d.sid);
    let info = null;
    try { info = s ? s.exploit(d.path, d.lockP, d.profile, d.combos) : null; } catch (err) { console.error(err); }
    post({ id: d.id, info });
    return;
  }
  if (d.type === 'pf-free') { solves.delete(d.sid); return; }
  const { id, spot, pushfold, preflop, pfIters, preIters } = d;
  const out: Record<string, unknown> = { id };
  if (pushfold) {
    const s = new PushFoldSolver(spot);
    s.solve(pfIters);
    out.pf = s.exportStrategies();
  }
  if (preflop) out.pre = new PreflopSolver(spot).solve(preIters).exportStrategies();
  post(out);
};
