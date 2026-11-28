import { describe, it, expect } from 'vitest';
import { PreflopSolver, OF, OR, OS, RF, RC, RS } from '../src/gto/preflop';
import { COMBOS, TOTAL_COMBOS, className } from '../src/gto/handclass';
import { icm } from '../src/gto/icm';

const pct = (a: Float64Array) => a.reduce((x, v, h) => x + v * COMBOS[h], 0) / TOTAL_COMBOS;
const idx = (name: string) => Array.from({ length: 169 }, (_, i) => i).find(i => className(i) === name)!;
const pay6 = [0.4, 0.25, 0.15, 0.1, 0.06, 0.04];

describe('preflop solver', () => {
  const spot = { stacks: [50000, 50000, 50000, 50000, 50000, 50000], button: 0, sb: 1000, bb: 2000, ante: 2000, payouts: pay6 };
  const s = new PreflopSolver(spot).solve(100);

  it('strategies are valid distributions', () => {
    for (let k = 0; k < s.n - 1; k++) for (let h = 0; h < 169; h++) {
      const t = s.open[k][OF][h] + s.open[k][OR][h] + s.open[k][OS][h];
      expect(t).toBeCloseTo(1, 6);
      for (let m = k + 1; m < s.n; m++) {
        const v = s.vsRaise[k][m];
        expect(v[RF][h] + v[RC][h] + v[RS][h]).toBeCloseTo(1, 6);
      }
    }
  });

  it('opening ranges widen with position; premiums always enter', () => {
    const enter = (k: number) => pct(s.open[k][OR]) + pct(s.open[k][OS]);
    expect(enter(0)).toBeGreaterThan(0.12);
    expect(enter(0)).toBeLessThan(0.32);
    expect(enter(3)).toBeGreaterThan(enter(0)); // BTN wider than UTG
    for (const hand of ['AA', 'KK', 'AKs']) expect(s.open[0][OF][idx(hand)]).toBeLessThan(0.05);
    expect(s.open[0][OF][idx('72o')]).toBeGreaterThan(0.95);
  });

  it('cold-calling vs UTG is narrower than BB defence', () => {
    const coldCont = 1 - pct(s.vsRaise[0][1][RF]);
    const bbCont = 1 - pct(s.vsRaise[0][5][RF]);
    expect(coldCont).toBeLessThan(0.3);
    expect(bbCont).toBeGreaterThan(coldCont);
  });

  it('ICM outcome vectors conserve the prize pool', () => {
    const v = icm([10, 20, 0, 30], pay6.slice(0, 4));
    expect(v.reduce((a, b) => a + b, 0)).toBeCloseTo(0.9, 6);
  });

  it('export/import round trip', () => {
    const t = new PreflopSolver(spot);
    t.importStrategies(s.exportStrategies());
    const E1 = s.evaluate(), E2 = t.evaluate();
    expect(t.openerEV(E2, 2, idx('A5s'))).toEqual(s.openerEV(E1, 2, idx('A5s')));
  });

  it('converges reasonably', () => {
    expect(s.exploitability()).toBeLessThan(0.001);
  });
});
