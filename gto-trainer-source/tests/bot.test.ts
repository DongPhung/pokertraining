import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/engine/cards';
import { Tournament, PAYOUTS } from '../src/engine/tournament';
import { advise, sampleAction } from '../src/bot/advisor';
import { gradeDecision } from '../src/trainer/trainer';

describe('bots', () => {
  it('play full tournaments without errors', () => {
    for (let seed = 1; seed <= 1; seed++) {
      const rng = makeRng(seed);
      const t = new Tournament({ names: ['H', 'A', 'B', 'C', 'D', 'E'], rng, handsPerLevel: 8 });
      let hands = 0, solverDecisions = 0;
      while (t.alive().length > 1 && hands < 400) {
        const h = t.startHand();
        while (!h.finished) {
          const seat = h.toAct;
          const adv = advise(h, seat, { payouts: PAYOUTS, rng });
          if (adv.source === 'solver') solverDecisions++;
          const o = sampleAction(adv, rng);
          const fb = gradeDecision(h, seat, o.action, adv, hands);
          expect(fb.title.length).toBeGreaterThan(0);
          h.act(o.action);
        }
        t.finishHand();
        hands++;
      }
      expect(t.players.filter(p => p.place === 1).length).toBe(1);
      expect(solverDecisions).toBeGreaterThan(5);
    }
  }, 120000);
});
