import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/engine/cards';
import { CashTable, CASH_BB, allInAdjustedNet, hudLine } from '../src/engine/cash';
import { actionOrder, cashSpot, cashAdvice, cashSolver, lockedSolver } from '../src/bot/cashAdvisor';
import { CashPreflopSolver } from '../src/gto/cashPreflop';
import { COMBOS, TOTAL_COMBOS, className } from '../src/gto/handclass';
import { simulateCash } from '../src/sim/cashSim';
import { Hand } from '../src/engine/game';

const pct = (a: Float64Array) => a.reduce((x, v, h) => x + v * COMBOS[h], 0) / TOTAL_COMBOS;
const idx = (n: string) => Array.from({ length: 169 }, (_, i) => i).find(i => className(i) === n)!;

describe('cash preflop data', () => {
  it('RFI ranges widen by position and data round-trips', () => {
    const s = cashSolver(100);
    const rfi = s.open.slice(0, 5).map(pct);
    expect(rfi[0]).toBeGreaterThan(0.1); expect(rfi[0]).toBeLessThan(0.22);
    expect(rfi[3]).toBeGreaterThan(rfi[0]);
    expect(s.open[0][idx('AA')]).toBeGreaterThan(0.95);
    expect(s.open[0][idx('72o')]).toBeLessThan(0.05);
    const again = CashPreflopSolver.fromData(s.exportData());
    expect(pct(again.open[3])).toBeCloseTo(pct(s.open[3]), 2);
  });
});

describe('cash spots and advice', () => {
  it('detects the raise ladder and gives normalized options', () => {
    const h = new Hand({ stacks: new Array(6).fill(100 * CASH_BB), button: 0, sb: 50, bb: 100, ante: 0, rng: makeRng(2) });
    const ctx = { depth: 100, profiles: ['gto', 'gto', 'gto', 'gto', 'gto', 'gto'] as any, hero: h.toAct };
    expect(cashSpot(h)).toEqual({ node: 'open', k: 0 });
    const a = cashAdvice(h, h.toAct, idx('AKs'), ctx)!;
    expect(a.options.reduce((x, o) => x + o.freq, 0)).toBeCloseTo(1, 6);
    h.act({ type: 'raise', to: 250 });
    expect(cashSpot(h)).toEqual({ node: 'n1', k: 0, m: 1 });
    h.act({ type: 'raise', to: 750 });
    while (h.toAct !== h.log.find(x => x.type === 'raise')!.seat) h.act({ type: 'fold' });
    expect(cashSpot(h)?.node).toBe('n2');
    h.act({ type: 'call' }); // flat a 3bet: outside ladder later (postflop)
    expect(h.street).toBe(1);
  });

  it('node-locked lineup changes the hero best response vs a maniac', () => {
    const h = new Hand({ stacks: new Array(6).fill(100 * CASH_BB), button: 0, sb: 50, bb: 100, ante: 0, rng: makeRng(4) });
    const profiles = ['gto', 'maniac', 'maniac', 'maniac', 'maniac', 'maniac'] as any;
    const locked = lockedSolver(h, { depth: 100, profiles, hero: 0 });
    const gto = cashSolver(100);
    // LAG maniacs open much wider than GTO from every position
    const heroPos = actionOrder(h).indexOf(0);
    for (let k = 0; k < 5; k++) if (k !== heroPos) expect(pct(locked.open[k])).toBeGreaterThan(pct(gto.open[k]) * 1.3);
  });
});

describe('cash table', () => {
  it('tops up, tracks HUD, and all-in EV equals actual when nobody is all-in early', () => {
    const rng = makeRng(9);
    const t = new CashTable({ names: ['H', 'a', 'b', 'c', 'd', 'e'], profiles: ['gto', 'gto', 'gto', 'gto', 'gto', 'gto'], depthBB: 100, rng });
    for (let i = 0; i < 40; i++) {
      const h = t.startHand();
      expect(h.startStacks.every(s => s >= 100 * CASH_BB)).toBe(true);
      while (!h.finished) { const L = h.legal(); h.act(rng() < 0.3 && L.canFold ? { type: 'fold' } : { type: 'call' }); }
      expect(allInAdjustedNet(h, 0, rng)).toBe(h.result!.net[0]); // nobody all-in (limp/call only)
      t.finishHand();
    }
    const total = t.seats.reduce((a, s) => a + s.stack - s.buyIn, 0);
    expect(total).toBe(0);
    expect(hudLine(t.seats[0].hud).hands).toBe(40);
  });

  it('bot-vs-bot simulation runs and the profiles hit their style', () => {
    const r = simulateCash(['gto', 'nit', 'station', 'maniac', 'gto', 'gto'], 300, 100, makeRng(3));
    const by = (p: string) => r.seats.find(s => s.profile === p)!;
    expect(by('maniac').vpip).toBeGreaterThan(by('nit').vpip);
    expect(by('station').vpip).toBeGreaterThan(by('nit').vpip);
    expect(by('maniac').pfr).toBeGreaterThan(by('station').pfr);
    expect(Math.abs(r.seats.reduce((a, s) => a + s.bb100, 0))).toBeLessThan(1e-6);
  }, 120000);
});
