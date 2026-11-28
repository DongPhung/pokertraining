import { describe, it, expect } from 'vitest';
import { PostflopSolver, TREE_FULL, TREE_COMPACT, type PFSpot } from '../src/gto/postflopSolver';
import { parseCards, makeRng } from '../src/engine/cards';
import { classToCombos, NUM_COMBOS } from '../src/gto/combos';
import { topRange } from '../src/gto/equity';
import { Hand } from '../src/engine/game';
import { CASH_BB } from '../src/engine/cash';
import { HandModel, setTreeMode } from '../src/bot/handModel';
import { disableWorker } from '../src/gto/solverClient';
import { closestOption, gradeDecision } from '../src/trainer/trainer';
import type { Advice } from '../src/bot/advisor';

const spot = (board: string, pot: number, stack: number, extra: Partial<PFSpot> = {}): PFSpot => {
  const r0 = classToCombos(topRange(0.35)), r1 = classToCombos(topRange(0.25));
  return {
    board: parseCards(board), ranges: [r0, r1], pot, stacks: [stack, stack], tableStacks: [stack, stack], seats: [0, 1],
    payouts: [1, 0], chipEV: true, bb: 100, maxCombos: 100, ...extra,
  };
};
const labels = (s: PostflopSolver, path: { a: number }[]) => s.query(path)!.acts.map(a => a.label);

describe('bet tree (S3)', () => {
  it('full tree has 33/75/125% bets and a 2.5x raise at 100bb', () => {
    const s = new PostflopSolver(spot('Ks 7d 2c 9h 3s', 600, 9400, { tree: 'full' }));
    expect(labels(s, [])).toEqual(['Check', 'Bet 33%', 'Bet 75%', 'Bet 125%', 'All-in']);
    expect(labels(s, [{ a: 0 }])).toEqual(['Check', 'Bet 33%', 'Bet 75%', 'Bet 125%', 'All-in']);
    expect(labels(s, [{ a: 1 }])).toEqual(['Fold', 'Call', 'Raise 2.5x', 'All-in']);
    // after a raise only call / fold / all-in
    expect(labels(s, [{ a: 1 }, { a: 2 }])).toEqual(['Fold', 'Call', 'All-in']);
    const raise = s.query([{ a: 1 }])!.acts[2];
    expect(raise.kind).toBe('raise');
    expect(raise.chips).toBe(Math.round(2.5 * 198)); // raise to 2.5 × the 33% bet
  });

  it('turn: OOP leads 33/75%, IP after a check also has 125%; river subtrees use the small in-turn tree', () => {
    const s = new PostflopSolver(spot('Ks 7d 2c 9h', 600, 9400, { tree: TREE_FULL }));
    expect(labels(s, [])).toEqual(['Check', 'Bet 33%', 'Bet 75%', 'All-in']);
    expect(labels(s, [{ a: 0 }])).toEqual(['Check', 'Bet 33%', 'Bet 75%', 'Bet 125%', 'All-in']);
    const river = s.query([{ a: 0 }, { a: 0 }, { card: parseCards('Ah')[0] }])!;
    expect(river.acts.map(a => a.label)).toEqual(['Check', 'Bet 75%', 'All-in']);
  });

  it('drops sizes close to all-in at low SPR', () => {
    const s = new PostflopSolver(spot('Ks 7d 2c 9h 3s', 1000, 1000, { tree: 'full' }));
    expect(labels(s, [])).toEqual(['Check', 'Bet 33%', 'All-in']); // 75% = 750 ≥ 70% of the stack
    expect(labels(s, [{ a: 1 }])).toEqual(['Fold', 'Call', 'All-in']); // 2.5x would be 825
  });

  it('compact tree keeps the old turn tree', () => {
    const s = new PostflopSolver(spot('Ks 7d 2c 9h', 600, 9400, { tree: TREE_COMPACT }));
    expect(labels(s, [])).toEqual(['Check', 'Bet 66%', 'All-in']);
    expect(labels(s, [{ a: 1 }])).toEqual(['Fold', 'Call', 'All-in']);
  });

  it('river solve converges with the full tree', () => {
    const s = new PostflopSolver(spot('Ks 7d 2c 9h 3s', 1200, 8800, { tree: 'full', maxCombos: 180 })).solve({ maxIters: 300 });
    expect(s.exploitabilityPot()).toBeLessThan(0.01);
  }, 60000);

  it('turn solve with the full tree and river sampling converges at the turn decisions', () => {
    const s = new PostflopSolver(spot('Qh Td 4s 4c', 2200, 7800, { tree: 'full', maxCombos: 90, riverSample: 4 })).solve({ maxIters: 250 });
    const turnOnly = s.exploitabilityPot({ turnOnly: true });
    expect(turnOnly).toBeLessThan(0.03);
    // the cheap turn-only measure is a lower bound of the full exploitability
    expect(s.exploitabilityPot()).toBeGreaterThanOrEqual(turnOnly - 1e-9);
  }, 120000);

  it('reaches() follows the average strategy', () => {
    const s = new PostflopSolver(spot('Ks 7d 2c 9h 3s', 600, 9400, { tree: 'full' })).solve({ maxIters: 40 });
    const [r0, r1] = s.reaches([])!;
    const root = s.query([])!;
    let mass0 = 0;
    for (let k = 0; k < NUM_COMBOS; k++) mass0 += r0[k];
    expect(mass0).toBeGreaterThan(0);
    const [b0, b1] = s.reaches([{ a: 1 }])!; // OOP bets 33%
    for (let j = 0; j < root.combos.length; j++) {
      const k = root.combos[j];
      expect(b0[k]).toBeCloseTo(r0[k] * root.strategy[1][j], 12);
      expect(b1[k]).toBeCloseTo(r1[k], 12);
    }
  });
});

describe('trainer with several sizes', () => {
  it('grades a bet by the closest tree size', () => {
    const h = new Hand({ stacks: [10000, 10000], button: 0, sb: 50, bb: 100, ante: 0, rng: makeRng(1) });
    h.act({ type: 'raise', to: 1000 }); h.act({ type: 'call' }); // 20bb pot, flop, BB (seat 1) to act
    const seat = h.toAct;
    const pot = h.pot;
    const opt = (label: string, f: number, ev: number) => ({ key: 'bet' as const, label, action: { type: 'bet' as const, to: Math.round(f * pot) }, freq: 0, ev });
    const advice: Advice = {
      source: 'solver', kind: 'postflop', handClass: 0, unit: 'bb', note: 'test',
      options: [{ key: 'check', label: 'Check', action: { type: 'check' }, freq: 0.2, ev: 1 }, opt('Bet 33%', 0.33, 1.4), opt('Bet 75%', 0.75, 1.1), opt('Bet 125%', 1.25, 0.2)],
    };
    const a = { type: 'bet' as const, to: Math.round(0.62 * pot) };
    expect(closestOption(h, seat, a, 'bet', advice)!.label).toBe('Bet 75%');
    const fb = gradeDecision(h, seat, a, advice, 1);
    expect(fb.chosen).toBe('Bet 75%');
    expect(fb.evLoss).toBeCloseTo(0.3, 6);
    expect(fb.detail).toContain('size gần nhất');
    expect(closestOption(h, seat, { type: 'bet', to: Math.round(1.4 * pot) }, 'bet', advice)!.label).toBe('Bet 125%');
  });
});

describe('hand model: river re-solve', () => {
  it('re-solves the river with the full tree after a turn solve', async () => {
    disableWorker();
    setTreeMode('compact');
    const rng = makeRng(21);
    const h = new Hand({ stacks: new Array(6).fill(100 * CASH_BB), button: 0, sb: 50, bb: 100, ante: 0, rng });
    const m = new HandModel(h, { payouts: [1], rng, cash: { depth: 100, profiles: new Array(6).fill('gto'), hero: -1 } });
    // folds to the button, button opens, blinds: SB folds, BB calls; check down to the river
    while (h.toAct !== 0) h.act({ type: 'fold' });
    h.act({ type: 'raise', to: 250 });
    h.act({ type: 'fold' });
    h.act({ type: 'call' });
    let turnSolved = false, riverSolved = false, riverSizes = 0;
    while (!h.finished) {
      if (m.needsPrepare()) {
        await m.prepare();
        if (h.street === 2) turnSolved = m.solve?.street === 2;
        if (h.street === 3) riverSolved = m.solve?.street === 3;
      }
      const seat = h.toAct;
      if (h.street === 3) {
        const adv = await m.advise(seat);
        if (adv) riverSizes = Math.max(riverSizes, adv.options.filter(o => o.key === 'bet').length);
      }
      const a = h.legal().canCheck ? { type: 'check' as const } : { type: 'call' as const };
      await m.observe(seat, a);
      h.act(a);
    }
    expect(turnSolved).toBe(true);
    expect(riverSolved).toBe(true);
    expect(riverSizes).toBeGreaterThanOrEqual(2);
    m.dispose();
  }, 120000);
});
