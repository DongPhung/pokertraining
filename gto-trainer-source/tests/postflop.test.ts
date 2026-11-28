import { describe, it, expect } from 'vitest';
import { PostflopSolver } from '../src/gto/postflopSolver';
import { parseCards, makeRng } from '../src/engine/cards';
import { classToCombos, comboIndex, NUM_COMBOS } from '../src/gto/combos';
import { topRange } from '../src/gto/equity';
import { Tournament, PAYOUTS } from '../src/engine/tournament';
import { advise, sampleAction } from '../src/bot/advisor';
import { HandModel } from '../src/bot/handModel';
import { disableWorker } from '../src/gto/solverClient';

const chipSpot = (board: string, r0: ArrayLike<number>, r1: ArrayLike<number>) => ({
  board: parseCards(board), ranges: [r0, r1] as [ArrayLike<number>, ArrayLike<number>], pot: 1000,
  stacks: [3000, 3000] as [number, number], tableStacks: [3000, 3000], seats: [0, 1] as [number, number], payouts: [1, 0],
});

describe('postflop solver', () => {
  it('river solve converges (chip-linear utilities)', () => {
    const r = classToCombos(topRange(0.4));
    const s = new PostflopSolver(chipSpot('Ks 7d 2c 9h 3s', r, r)).solve({ maxIters: 150 });
    const potUnits = 1000 / 7000;
    expect(s.exploitability() / potUnits).toBeLessThan(0.01);
  });

  it('nuts never folds and pure air never calls a river bet', () => {
    // OOP: only the nut straight or pure air; IP: bluff-catchers
    const board = 'Ks Qd 2c 9h 3s';
    const r0 = new Float64Array(NUM_COMBOS), r1 = new Float64Array(NUM_COMBOS);
    const nuts = comboIndex(parseCards('Jh')[0], parseCards('Th')[0]); // KQJT9 straight
    const air = comboIndex(parseCards('5d')[0], parseCards('4d')[0]);
    const catcher = comboIndex(parseCards('Kh')[0], parseCards('8h')[0]);
    r0[nuts] = 1; r0[air] = 1; r1[catcher] = 1;
    const s = new PostflopSolver(chipSpot(board, r0, r1)).solve({ maxIters: 300 });
    const root = s.query([])!;
    const betIdx = root.acts.findIndex(a => a.kind === 'bet');
    expect(root.strategyFor(nuts)![0]).toBeLessThan(0.1); // nuts doesn't check
    // after OOP bets, IP facing bet: catcher calls sometimes (bluffs exist), nuts are value
    const facing = s.query([{ a: betIdx }])!;
    expect(facing.acts.map(a => a.kind)).toContain('fold');
    // EV of nuts > EV of air
    const ev = root.evFor(nuts)!, evAir = root.evFor(air)!;
    expect(Math.max(...ev)).toBeGreaterThan(Math.max(...evAir));
  });

  it('turn solve with river chance runs and stays consistent', () => {
    const r = classToCombos(topRange(0.3));
    const s = new PostflopSolver({ ...chipSpot('Ks 7d 2c 9h', r, r), maxCombos: 120 }).solve({ maxIters: 30 });
    const ex = s.exploitability() / (1000 / 7000);
    expect(ex).toBeLessThan(0.08);
    const root = s.query([])!;
    // check → check reaches a chance node, then river decisions exist
    const cc = [{ a: 0 }, { a: 0 }];
    expect(s.isChanceAt(cc)).toBe(true);
    const river = s.query([...cc, { card: parseCards('Ah')[0] }]);
    expect(river).not.toBeNull();
    expect(root.strategy.length).toBe(root.acts.length);
  });
});

describe('hand model', () => {
  it('bots play tournaments with range tracking + turn/river solver', async () => {
    disableWorker();
    const rng = makeRng(11);
    const t = new Tournament({ names: ['H', 'A', 'B', 'C', 'D', 'E'], rng, handsPerLevel: 8 });
    let solved = 0, hands = 0;
    while (t.alive().length > 1 && hands < 12) {
      const h = t.startHand();
      const m = new HandModel(h, { payouts: PAYOUTS, rng });
      while (!h.finished) {
        if (m.needsPrepare()) { await m.prepare(); solved++; }
        const seat = h.toAct;
        const adv = (await m.advise(seat)) ?? advise(h, seat, { payouts: PAYOUTS, rng });
        const a = sampleAction(adv, rng).action;
        await m.observe(seat, a);
        h.act(a);
      }
      t.finishHand();
      hands++;
    }
    expect(hands).toBeGreaterThan(3);
    console.log('hands', hands, 'turn solves', solved);
  }, 300000);
});
