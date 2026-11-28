import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/engine/cards';
import { Hand } from '../src/engine/game';
import { replayRecord, holeIndex, storeFeedback, adviceFromStored, categoryOfFeedback, type HandRecord } from '../src/trainer/records';
import { advise } from '../src/bot/advisor';
import { gradeDecision } from '../src/trainer/trainer';
import { PAYOUTS } from '../src/engine/tournament';

describe('hand records', () => {
  it('replaying recorded actions reproduces the hand exactly', () => {
    const rng = makeRng(5);
    for (let t = 0; t < 200; t++) {
      const n = 2 + Math.floor(rng() * 5);
      const stacks = Array.from({ length: n }, () => 1000 + Math.floor(rng() * 40000));
      const h = new Hand({ stacks, button: Math.floor(rng() * n), sb: 500, bb: 1000, ante: 1000, rng });
      while (!h.finished) {
        const L = h.legal(); const x = rng();
        if (x < 0.2 && L.canFold) h.act({ type: 'fold' });
        else if (x < 0.7) h.act({ type: 'call' });
        else if (L.canRaise) h.act({ type: 'raise', to: L.minTo + Math.floor(rng() * (L.maxTo - L.minTo)) });
        else h.act({ type: 'call' });
      }
      const rec = {
        stacks: h.startStacks, button: h.button, sb: 500, bb: 1000, ante: 1000, deck: h.deckOrder,
        actions: h.log.filter(e => !e.type.startsWith('post')).map(e => ({ seat: e.seat, type: e.type, to: e.to })),
      } as unknown as HandRecord;
      const r = replayRecord(rec, 9999);
      expect(r.finished).toBe(true);
      expect(r.stacks).toEqual(h.stacks);
      for (let s = 0; s < n; s++) expect([h.deckOrder[holeIndex(rec, s, 0)], h.deckOrder[holeIndex(rec, s, 1)]]).toEqual(h.hole[s]);
    }
  });

  it('feedback survives JSON round trip with category', () => {
    const h = new Hand({ stacks: [20000, 20000, 20000, 20000], button: 0, sb: 1000, bb: 2000, ante: 2000, rng: makeRng(3) });
    const seat = h.toAct;
    const adv = advise(h, seat, { payouts: PAYOUTS, rng: makeRng(1) });
    const fb = gradeDecision(h, seat, { type: 'fold' }, adv, 1);
    const st = JSON.parse(JSON.stringify(storeFeedback(fb, 0)));
    expect(st.category).toBe(categoryOfFeedback(fb));
    const back = adviceFromStored(st.advice);
    expect(back.options.length).toBe(adv.options.length);
    expect(back.layers?.[0].freq.length).toBe(169);
  });
});
