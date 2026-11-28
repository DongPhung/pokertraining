import { describe, it, expect } from 'vitest';
import { Hand } from '../src/engine/game';
import type { Card } from '../src/engine/cards';
import type { Profile } from '../src/bot/profiles';
import { botAction, redactedHand, sixMaxView, warmBots, BOT_PROFILES } from '../src/pvp/bots';

const lcg = (seed: number) => {
  let s = seed >>> 0;
  return (n: number) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return Math.floor((s / 0x100000000) * n); };
};
const rngOf = (randInt: (n: number) => number) => () => randInt(0x40000000) / 0x40000000;

const replay = (h: Hand, deck: Card[]) => {
  const r = new Hand({ stacks: h.startStacks.slice(), button: h.button, sb: h.sb, bb: h.bb, ante: h.ante, deck });
  for (const a of h.log) {
    if (a.type.startsWith('post')) continue;
    r.act(a.type === 'bet' || a.type === 'raise' ? { type: a.type, to: a.to } : { type: a.type as 'fold' });
  }
  return r;
};

/** Same hand from `seat`'s point of view, but everyone else's cards and the undealt deck reshuffled. */
const twin = (h: Hand, seat: number, randInt: (n: number) => number) => {
  const n = h.n;
  const fixed = new Set<number>();
  for (let r = 0; r < 2; r++) fixed.add(r * n + ((seat - h.button - 1 + n) % n));
  [2 * n + 1, 2 * n + 2, 2 * n + 3, 2 * n + 5, 2 * n + 7].slice(0, h.board.length).forEach(i => fixed.add(i));
  const deck = h.deckOrder.slice();
  const free = deck.map((_, i) => i).filter(i => !fixed.has(i));
  const vals = free.map(i => deck[i]);
  for (let i = vals.length - 1; i > 0; i--) { const j = randInt(i + 1); [vals[i], vals[j]] = [vals[j], vals[i]]; }
  free.forEach((pos, k) => { deck[pos] = vals[k]; });
  return replay(h, deck);
};

describe('PvP bots', () => {
  warmBots();

  it('the redacted hand keeps everything the seat can see and nothing else', () => {
    const ri = lcg(1);
    const h = new Hand({ stacks: [20000, 15000, 30000, 20000, 9000, 20000, 20000, 20000], button: 2, sb: 50, bb: 100, ante: 0, rng: rngOf(ri) });
    while (h.street < 2 && !h.finished) h.act(h.legal().canCheck ? { type: 'check' } : { type: 'call' });
    expect(h.finished).toBe(false);
    const seat = h.toAct;
    let same = 0;
    for (let t = 0; t < 20; t++) {
      const v = redactedHand(h, seat, lcg(100 + t));
      expect(v.hole[seat]).toEqual(h.hole[seat]);
      expect(v.board).toEqual(h.board);
      expect([v.street, v.toAct, v.pot, v.currentBet]).toEqual([h.street, h.toAct, h.pot, h.currentBet]);
      expect(v.stacks).toEqual(h.stacks);
      for (let s = 0; s < h.n; s++) if (s !== seat && v.hole[s].join() === h.hole[s].join()) same++;
      expect(new Set([...v.hole.flat(), ...v.board]).size).toBe(2 * h.n + v.board.length);
    }
    expect(same).toBeLessThan(3); // others' real cards essentially never leak through
  });

  it('decisions do not depend on other players\' cards or the undealt deck', () => {
    const ri = lcg(7);
    let checked = 0;
    for (let g = 0; g < 60; g++) {
      const n = 2 + (g % 7);
      const profiles = Array.from({ length: n }, (_, i) => BOT_PROFILES[(g + i) % 4]);
      const h = new Hand({ stacks: Array.from({ length: n }, (_, i) => 20000 + ((g * 7919 + i * 104729) % 15000)), button: g % n, sb: 50, bb: 100, ante: 0, rng: rngOf(ri) });
      while (!h.finished) {
        const seat = h.toAct;
        const tw = twin(h, seat, ri);
        const seed = ri(1e9);
        const a = botAction(h, seat, profiles[seat], lcg(seed));
        const b = botAction(tw, seat, profiles[seat], lcg(seed));
        expect(b).toEqual(a);
        checked++;
        h.act(a);
      }
    }
    expect(checked).toBeGreaterThan(300);
  });

  it('maps 7–8 handed preflop onto 6-max once the extra early seats fold, and short-handed too', () => {
    const h = new Hand({ stacks: new Array(8).fill(20000), button: 0, sb: 50, bb: 100, ante: 0, rng: rngOf(lcg(3)) });
    // 8-max order: UTG 3, UTG+1 4, LJ 5, HJ 6, CO 7, BTN 0, SB 1, BB 2
    expect(h.toAct).toBe(3);
    expect(sixMaxView(h, 3, lcg(1))).toBeNull(); // UTG itself has no 6-max equivalent
    h.act({ type: 'fold' });
    expect(sixMaxView(h, 4, lcg(1))).toBeNull();
    h.act({ type: 'fold' });
    const v = sixMaxView(h, 5, lcg(1))!;
    expect(v.seat6).toBe(0); // LJ opens like a 6-max UTG
    expect(v.h6.hole[0]).toEqual(h.hole[5]);
    expect(v.realOf).toEqual([5, 6, 7, 0, 1, 2]);
    h.act({ type: 'raise', to: 250 });
    const w = sixMaxView(h, 6, lcg(1))!;
    expect(w.seat6).toBe(1);
    expect(w.h6.currentBet).toBe(250);
    // an early-seat limp keeps the hand off the 6-max tree
    const h2 = new Hand({ stacks: new Array(7).fill(20000), button: 0, sb: 50, bb: 100, ante: 0, rng: rngOf(lcg(4)) });
    h2.act({ type: 'call' });
    expect(sixMaxView(h2, h2.toAct, lcg(1))).toBeNull();
    // heads-up: SB/BTN and BB sit in the 6-max SB/BB seats behind four folds
    const hu = new Hand({ stacks: [20000, 20000], button: 1, sb: 50, bb: 100, ante: 0, rng: rngOf(lcg(5)) });
    const u = sixMaxView(hu, hu.toAct, lcg(1))!;
    expect(hu.toAct).toBe(1);
    expect(u.seat6).toBe(4);
    expect(u.realOf).toEqual([-1, -1, -1, -1, 1, 0]);
  });

  it('8-handed bot table: legal play, chips conserved, styles visible, fast', () => {
    const ri = lcg(11);
    const prof: Profile[] = ['gto', 'nit', 'station', 'maniac', 'gto', 'nit', 'station', 'maniac'];
    const vpip = new Array(8).fill(0);
    const times: number[] = [];
    const HANDS = 800;
    let button = 0;
    for (let i = 0; i < HANDS; i++) {
      const h = new Hand({ stacks: new Array(8).fill(20000), button, sb: 50, bb: 100, ante: 0, rng: rngOf(ri) });
      const inPot = new Array(8).fill(false);
      while (!h.finished) {
        const seat = h.toAct;
        const t = performance.now();
        const a = botAction(h, seat, prof[seat], ri);
        times.push(performance.now() - t);
        if (h.street === 0 && (a.type === 'call' || a.type === 'raise' || a.type === 'bet')) inPot[seat] = true;
        h.act(a);
      }
      expect(h.result!.net.reduce((x, y) => x + y, 0)).toBe(0);
      inPot.forEach((v, k) => { if (v) vpip[k]++; });
      button = (button + 1) % 8;
    }
    const by = (p: Profile) => prof.reduce((a, q, k) => (q === p ? a + vpip[k] : a), 0);
    expect(by('maniac')).toBeGreaterThan(by('nit'));
    expect(by('station')).toBeGreaterThan(by('nit'));
    expect(by('gto')).toBeGreaterThan(by('nit'));
    times.sort((a, b) => a - b);
    expect(times[Math.floor(times.length * 0.95)]).toBeLessThan(8);
  }, 120000);
});
