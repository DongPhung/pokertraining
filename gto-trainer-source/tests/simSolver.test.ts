import { describe, it, expect } from 'vitest';
import { appendFileSync } from 'node:fs';
import { makeRng } from '../src/engine/cards';
import { simulateCash, simulateCashSolver } from '../src/sim/cashSim';
import { disableWorker } from '../src/gto/solverClient';
import { setTreeMode, type TreeMode } from '../src/bot/handModel';

// Long bot-vs-bot checks; skipped unless SIM_HANDS is set, e.g.
//   SIM_HANDS=2500 SIM_SEED=1 SIM_TREE=full npx vitest run tests/simSolver.test.ts
const N = Number(process.env.SIM_HANDS ?? 0);
const OUT = process.env.SIM_OUT;
const log = (m: string) => { console.log(m); if (OUT) appendFileSync(OUT, m + '\n'); };
const lineup = ['gto', 'nit', 'station', 'maniac', 'gto', 'gto'] as const;

describe.skipIf(!N)('long bot-vs-bot simulation', () => {
  it('fast path (no postflop solver)', () => {
    const r = simulateCash([...lineup], N, 100, makeRng(Number(process.env.SIM_SEED ?? 1)));
    log('FAST ' + N + ' ' + JSON.stringify(r.seats.map(s => [s.profile, +s.bb100.toFixed(1), +s.ev100.toFixed(1)])));
    expect(r.hands).toBe(N);
  }, 3_600_000);

  it('with the turn/river solver', async () => {
    disableWorker();
    setTreeMode((process.env.SIM_TREE ?? 'full') as TreeMode);
    const t0 = Date.now();
    const r = await simulateCashSolver([...lineup], N, 100, makeRng(Number(process.env.SIM_SEED ?? 1)), (d, s) => {
      if (d % 250 === 0) log(`progress ${d} hands, ${s} solves, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    });
    log('SOLVER ' + N + ' solves=' + r.solves + ' ' + JSON.stringify(r.seats.map(s => [s.profile, +s.bb100.toFixed(1), +s.ev100.toFixed(1)])));
    expect(r.hands).toBe(N);
  }, 7_200_000);
});
