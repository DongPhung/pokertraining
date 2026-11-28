import { describe, it, expect } from 'vitest';
import { EQ, STRENGTH_ORDER } from '../src/gto/equity';
import { className, classOf, combosOf, COMBOS, TOTAL_COMBOS } from '../src/gto/handclass';
import { icm } from '../src/gto/icm';
import { PushFoldSolver } from '../src/gto/pushfold';
import { parseCards } from '../src/engine/cards';

const idx = (name: string) => Array.from({ length: 169 }, (_, i) => i).find(i => className(i) === name)!;
const eq = (a: string, b: string) => EQ[idx(a) * 169 + idx(b)];

describe('hand classes', () => {
  it('maps cards to classes', () => {
    const [a, b] = parseCards('As Kd');
    expect(className(classOf(a, b))).toBe('AKo');
    const [c, d] = parseCards('7h 8h');
    expect(className(classOf(c, d))).toBe('87s');
    expect(COMBOS.reduce((x, y) => x + y, 0)).toBe(TOTAL_COMBOS);
    for (let i = 0; i < 169; i++) expect(combosOf(i).length).toBe(COMBOS[i]);
  });
});

describe('equity table', () => {
  it('known matchups', () => {
    expect(eq('AA', 'KK')).toBeCloseTo(0.82, 1);
    expect(eq('AKs', 'QQ')).toBeGreaterThan(0.44);
    expect(eq('AKs', 'QQ')).toBeLessThan(0.48);
    expect(eq('22', 'AKo')).toBeGreaterThan(0.50);
    expect(eq('22', 'AKo')).toBeLessThan(0.55);
    expect(eq('KK', 'AA') + eq('AA', 'KK')).toBeCloseTo(1, 5);
    expect(className(STRENGTH_ORDER[0])).toBe('AA');
  });
});

describe('ICM', () => {
  it('sums to prize pool and is fair for equal stacks', () => {
    const p = [0.5, 0.3, 0.2];
    const e = icm([100, 100, 100], p);
    e.forEach(x => expect(x).toBeCloseTo(1 / 3, 6));
    const e2 = icm([500, 300, 200], p);
    expect(e2.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
    expect(e2[0]).toBeLessThan(0.5 * 1); // chip leader's $ share < chip share
    expect(e2[0]).toBeGreaterThan(e2[1]);
  });
  it('busted players get last places', () => {
    const e = icm([600, 400, 0], [0.5, 0.3, 0.2]);
    expect(e[2]).toBeCloseTo(0.2);
    expect(e[0] + e[1]).toBeCloseTo(0.8);
  });
});

describe('push/fold solver', () => {
  it('heads-up 10bb roughly matches known Nash (~58% push)', () => {
    const s = new PushFoldSolver({ stacks: [1000, 1000], button: 0, sb: 50, bb: 100, ante: 0, payouts: [1, 0] });
    const sol = s.solve(400);
    const pushPct = sol.push[0].reduce((a, v, h) => a + v * COMBOS[h], 0) / TOTAL_COMBOS;
    const callPct = sol.call[0][1].reduce((a, v, h) => a + v * COMBOS[h], 0) / TOTAL_COMBOS;
    expect(pushPct).toBeGreaterThan(0.52);
    expect(pushPct).toBeLessThan(0.66);
    expect(callPct).toBeGreaterThan(0.3);
    expect(callPct).toBeLessThan(0.45);
    expect(s.exploitability()).toBeLessThan(0.004);
  });

  it('6-max ICM final table solves fast and is tighter than chip-EV', () => {
    const spot = { stacks: [20000, 14000, 30000, 9000, 24000, 16000], button: 0, sb: 1000, bb: 2000, ante: 2000, payouts: [0.4, 0.25, 0.15, 0.1, 0.06, 0.04] };
    const t0 = performance.now();
    const s = new PushFoldSolver(spot);
    s.solve(300);
    const ms = performance.now() - t0;
    console.log('6-max solve ms', ms.toFixed(0), 'exploit', s.exploitability().toFixed(5));
    expect(ms).toBeLessThan(5000);
    const pct = (a: Float64Array) => a.reduce((x, v, h) => x + v * COMBOS[h], 0) / TOTAL_COMBOS;
    const chip = new PushFoldSolver({ ...spot, payouts: [1, 0, 0, 0, 0, 0] });
    chip.solve(300);
    // BB calling a UTG push: ICM should be tighter than chip EV
    const icmCall = pct(s.call[0][5]), chipCall = pct(chip.call[0][5]);
    console.log('UTG push', pct(s.push[0]).toFixed(3), 'BB call ICM', icmCall.toFixed(3), 'chip', chipCall.toFixed(3));
    expect(icmCall).toBeLessThan(chipCall);
    expect(s.push[0][idx('AA')]).toBeGreaterThan(0.95);
    expect(s.push[0][idx('72o')]).toBeLessThan(0.05);
  }, 15_000); // the solve itself must stay < 5 s (checked above); the test also runs a second solve
});
