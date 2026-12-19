import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/engine/cards';
import { Hand } from '../src/engine/game';
import { CashPreflopSolver } from '../src/gto/cashPreflop';
import { CASH_DATA } from '../src/gto/cashData';
import { cashSolver } from '../src/bot/cashAdvisor';
import { COMBOS, TOTAL_COMBOS, className } from '../src/gto/handclass';
import { tourDeepSolver, tourDeepDepth, packSolver, unpackSolver } from '../src/gto/tourDeep';
import { TOUR_DEEP_PACKED } from '../src/gto/tourDeepData';
import { advise, adviseClass, PREFLOP_MAX_BB, type AdvisorCtx } from '../src/bot/advisor';
import { deepSpot } from '../src/bot/tourDeepAdvisor';
import { gradeDecision } from '../src/trainer/trainer';

const pct = (a: Float64Array) => a.reduce((x, v, h) => x + v * COMBOS[h], 0) / TOTAL_COMBOS;
const idx = (n: string) => Array.from({ length: 169 }, (_, i) => i).find(i => className(i) === n)!;
const BB = 1000;

/** A tournament hand: `n` players of `bbs` big blinds each, BB ante = 1bb, button at seat 0. */
function hand(n: number, bbs: number, seed = 3, button = 0) {
  return new Hand({ stacks: new Array(n).fill(bbs * BB), button, sb: BB / 2, bb: BB, ante: BB, rng: makeRng(seed) });
}
const ctx = (): AdvisorCtx => ({ payouts: [0.4, 0.25, 0.15, 0.1, 0.06, 0.04], rng: makeRng(1) });
/** put a specific class in the hole cards of `seat` (cards are only used through classOf) */
function giveClass(h: Hand, seat: number, name: string) {
  const [r1, r2] = [name[0], name[1]];
  const R = '23456789TJQKA';
  const c1 = R.indexOf(r1) * 4, suited = name.endsWith('s');
  const c2 = R.indexOf(r2) * 4 + (suited || r1 === r2 ? (r1 === r2 ? 1 : 0) : 1);
  h.hole[seat] = [c1, c2];
}

describe('ante in the cash solver', () => {
  it('ante 0 (and the default) reproduces the shipped cash data exactly', () => {
    // regenerate the shipped 100bb tree (same 400 iterations) and compare byte for byte
    const a = new CashPreflopSolver({ n: 6, depth: 100 }).solve(400).exportData();
    expect(JSON.stringify(a)).toBe(JSON.stringify(CASH_DATA[100]));
    const x = new CashPreflopSolver({ n: 6, depth: 100 }).solve(30).exportData();
    const y = new CashPreflopSolver({ n: 6, depth: 100, ante: 0 }).solve(30).exportData();
    expect(JSON.stringify(y)).toBe(JSON.stringify(x));
  }, 120000);

  it('with a BB ante the opening ranges are wider and the BB defends wider', () => {
    const t = tourDeepSolver(6, 100), c = cashSolver(100);
    expect(t.ante).toBe(1);
    for (const k of [2, 3, 4]) expect(pct(t.open[k])).toBeGreaterThan(pct(c.open[k]));
    const def = (s: CashPreflopSolver, k: number) => pct(s.n1[k][5][1]) + pct(s.n1[k][5][2]);
    for (const k of [2, 3, 4]) expect(def(t, k)).toBeGreaterThan(def(c, k));
    expect(pct(t.open[3])).toBeGreaterThan(pct(t.open[2]));
  });

  it('packed data round-trips (5-bit quantization)', () => {
    const s = tourDeepSolver(6, 100);
    const again = unpackSolver(packSolver(s), 6, 100, false);
    for (let k = 0; k < 5; k++) expect(Math.abs(pct(again.open[k]) - pct(s.open[k]))).toBeLessThan(0.01);
    expect(Object.keys(TOUR_DEEP_PACKED).sort()).toEqual(['2_100', '2_200', '2_60', '6_100', '6_200', '6_60']);
  });
});

describe('deep tournament ladder structure', () => {
  it('AA never folds, 72o never opens UTG, 5bets are premium', () => {
    for (const depth of [60, 100, 200]) {
      const s = tourDeepSolver(6, depth);
      const AA = idx('AA'), AKs = idx('AKs'), o72 = idx('72o');
      expect(s.open[0][AA]).toBeGreaterThan(0.95);
      expect(s.open[0][o72]).toBeLessThan(0.05);
      for (let k = 0; k < 5; k++) for (let m = k + 1; m < 6; m++) {
        expect(s.n1[k][m][0][AA]).toBeLessThan(0.05); // AA vs an open
        expect(s.n2[k][m][0][AA]).toBeLessThan(0.05); // AA vs a 3bet
        expect(s.n3[k][m][0][AA]).toBeLessThan(0.05); // AA vs a 4bet
        expect(s.n4[k][m][AA]).toBeGreaterThan(0.95); // AA calls a 5bet shove
        expect(s.n1[k][m][2][AA] + s.n1[k][m][1][AA]).toBeGreaterThan(0.95);
        expect(s.n4[k][m][o72]).toBeLessThan(0.05);
      }
      // the 3bet range is sane: AKs 3bets a lot more than 72o
      expect(s.n1[2][5][2][AKs]).toBeGreaterThan(0.3);
      expect(s.n1[2][5][2][o72]).toBeLessThan(0.2);
    }
  });

  it('heads-up: the SB opens a very wide range and is in position', () => {
    const s = tourDeepSolver(2, 100);
    expect(s.headsUp).toBe(true);
    expect(pct(s.open[0])).toBeGreaterThan(0.6);
    expect(s.ipM[0][1]).toBe(false); // BB is the one out of position
  });

  it('picks the nearest depth in log scale', () => {
    expect(tourDeepDepth(51)).toBe(60);
    expect(tourDeepDepth(75)).toBe(60);
    expect(tourDeepDepth(80)).toBe(100);
    expect(tourDeepDepth(140)).toBe(100);
    expect(tourDeepDepth(145)).toBe(200);
    expect(tourDeepDepth(500)).toBe(200);
  });
});

describe('deep tournament advice', () => {
  it('a 120bb hand gets solver advice (chip EV, bb) instead of the heuristic', () => {
    const h = hand(6, 120);
    const seat = h.toAct;
    const a = advise(h, seat, ctx());
    expect(a.source).toBe('solver');
    expect(a.unit).toBe('bb');
    expect(a.game).toBe('tour');
    expect(a.options.reduce((x, o) => x + o.freq, 0)).toBeCloseTo(1, 6);
    const raise = a.options.find(o => o.key === 'raise')!;
    expect(raise.action.to).toBe(2.5 * BB); // real BB of the hand
    // facing the open: BB gets a ladder answer too
    giveClass(h, seat, 'AKs');
    expect(adviseClass(h, seat, idx('AKs'), ctx()).options.find(o => o.key === 'raise')!.freq).toBeGreaterThan(0.9);
    h.act({ type: 'raise', to: 2.5 * BB });
    while (h.toAct !== h.bbSeat) h.act({ type: 'fold' });
    const v = adviseClass(h, h.bbSeat, idx('AA'), ctx());
    expect(v.source).toBe('solver');
    expect(v.kind).toBe('vsOpen');
    expect(v.options.find(o => o.key === 'fold')?.freq ?? 0).toBeLessThan(0.05);
    const tb = v.options.find(o => o.key === 'raise')!;
    expect(tb.action.to).toBeGreaterThanOrEqual(10 * BB); // 4x an open, in real chips
  });

  it('depth boundary: 50bb still uses the ICM preflop solver, 51bb the deep data', () => {
    const lo = hand(6, 50), hi = hand(6, 51);
    const a = adviseClass(lo, lo.toAct, idx('AKs'), ctx()), b = adviseClass(hi, hi.toAct, idx('AKs'), ctx());
    expect(PREFLOP_MAX_BB).toBe(50);
    expect(a.note).toContain('ICM');
    expect(a.unit).toBeUndefined();
    expect(b.note).toContain('Giải đấu sâu');
    expect(b.unit).toBe('bb');
    // the effective stack is the opener's: a 200bb UTG facing only a 30bb field is not deep
    const mixed = new Hand({ stacks: [200, 30, 30, 30, 30, 30].map(x => x * BB), button: 0, sb: BB / 2, bb: BB, ante: BB, rng: makeRng(3) });
    const m = adviseClass(mixed, mixed.toAct, idx('AKs'), ctx());
    expect(m.note).not.toContain('Giải đấu sâu');
  });

  it('short-handed tables map to the last seats of the 6-max tree; heads-up has its own tree', () => {
    for (const n of [5, 4, 3]) {
      const h = hand(n, 100, 5 + n);
      const sp = deepSpot(h)!;
      expect(sp.tree).toBe(6);
      expect(sp.node).toEqual({ node: 'open', k: 6 - n });
      const a = advise(h, h.toAct, ctx());
      expect(a.source).toBe('solver');
      expect(a.note).toContain('Giải đấu sâu');
    }
    const hu = hand(2, 100, 8);
    const sp = deepSpot(hu)!;
    expect(sp.tree).toBe(2);
    expect(sp.node).toEqual({ node: 'open', k: 0 });
    const a = advise(hu, hu.toAct, ctx());
    expect(a.source).toBe('solver');
    // SB/BTN heads-up opens 7 5o or so most of the time; a 72o is weaker but the range is > 60%
    expect(a.options.find(o => o.key === 'raise')).toBeDefined();
    hu.act({ type: 'raise', to: 3 * BB });
    const bbA = advise(hu, hu.bbSeat, ctx());
    expect(bbA.kind).toBe('vsOpen');
    // 7+ players: out of the ladder, falls back to the old estimate
    const big = hand(8, 100, 2);
    expect(deepSpot(big)).toBeNull();
    expect(advise(big, big.toAct, ctx()).source).toBe('heuristic');
  });

  it('a hand without a BB ante uses the no-ante cash trees (heads-up: old estimate)', () => {
    const h = new Hand({ stacks: new Array(6).fill(100 * BB), button: 0, sb: BB / 2, bb: BB, ante: 0, rng: makeRng(3) });
    const a = advise(h, h.toAct, ctx());
    expect(a.source).toBe('solver');
    expect(a.note).toContain('không ante');
    const hu = new Hand({ stacks: [100 * BB, 100 * BB], button: 0, sb: BB / 2, bb: BB, ante: 0, rng: makeRng(3) });
    expect(advise(hu, hu.toAct, ctx()).source).toBe('heuristic');
  });

  it('non-GTO bots bend the deep answer (nit opens fewer hands than GTO)', () => {
    const h = hand(6, 150, 11);
    const seat = h.toAct;
    const c: AdvisorCtx = { ...ctx(), hero: 99, profiles: ['gto', 'gto', 'gto', 'gto', 'gto', 'gto'] };
    c.profiles![seat] = 'nit';
    const g = ctx();
    let nitOpen = 0, gtoOpen = 0;
    for (let k = 0; k < 169; k++) {
      nitOpen += (adviseClass(h, seat, k, c).options.find(o => o.key === 'raise')?.freq ?? 0) * COMBOS[k];
      gtoOpen += (adviseClass(h, seat, k, g).options.find(o => o.key === 'raise')?.freq ?? 0) * COMBOS[k];
    }
    expect(nitOpen).toBeLessThan(gtoOpen * 0.8);
    expect(adviseClass(h, seat, idx('AKs'), c).source).toBe('solver');
  });

  it('the trainer grades a deep spot by EV in bb', () => {
    const h = hand(6, 100, 4);
    const seat = h.toAct;
    giveClass(h, seat, 'AA');
    const adv = advise(h, seat, ctx());
    const fb = gradeDecision(h, seat, { type: 'fold' }, adv, 1);
    expect(fb.grade).toBe('big');
    expect(fb.evLoss).toBeGreaterThan(1); // folding AA preflop costs well over 1bb
    expect(fb.detail).toContain('bb');
    expect(fb.detail).not.toContain('$');
    const ok = gradeDecision(h, seat, { type: 'raise', to: 2.5 * BB }, adv, 1);
    expect(ok.grade).toBe('good');
    expect(ok.evLoss).toBe(0);
  });
});
