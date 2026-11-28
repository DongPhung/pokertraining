import { describe, it, expect } from 'vitest';
import { parseCards, makeRng, secureShuffledDeck, cryptoRandomInt } from '../src/engine/cards';
import { Hand, positionNames } from '../src/engine/game';

/** Deck giving holes[seat] when dealing starts at seat 0 (button = n - 1). */
function deckFor(holes: string[], board: string): number[] {
  const n = holes.length;
  const h = holes.map(parseCards);
  const deck: number[] = [];
  for (let r = 0; r < 2; r++) for (let s = 0; s < n; s++) deck.push(h[s][r]);
  const b = parseCards(board);
  const used = new Set([...deck, ...b]);
  const burn = () => { for (let c = 0; c < 52; c++) if (!used.has(c)) { used.add(c); return c; } return -1; };
  deck.push(burn(), b[0], b[1], b[2], burn(), b[3], burn(), b[4]);
  for (let c = 0; c < 52; c++) if (!used.has(c)) deck.push(c);
  return deck;
}

describe('8-handed engine', () => {
  it('position names for 7 and 8 players', () => {
    expect(positionNames(8, 7)).toEqual(['SB', 'BB', 'UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN']);
    expect(positionNames(7, 0)).toEqual(['BTN', 'SB', 'BB', 'UTG', 'LJ', 'HJ', 'CO']);
  });

  it('blinds and first to act with 8 players', () => {
    const h = new Hand({ stacks: new Array(8).fill(20000), button: 7, sb: 50, bb: 100, ante: 0, rng: makeRng(1) });
    expect(h.sbSeat).toBe(0);
    expect(h.bbSeat).toBe(1);
    expect(h.toAct).toBe(2);
    expect(h.hole.every(c => c.length === 2)).toBe(true);
  });

  it('seven side pots when all 8 players are all-in with different stacks', () => {
    const stacks = [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000];
    const holes = ['As Ah', 'Ks Kh', 'Qs Qh', 'Ts Th', '8s 8h', '6s 6h', '5s 5h', '4s 4h'];
    const h = new Hand({ stacks, button: 7, sb: 50, bb: 100, ante: 0, deck: deckFor(holes, '2c 7d 9h Js 3s') });
    while (!h.finished) {
      const L = h.legal();
      h.act(L.canRaise ? { type: 'raise', to: L.maxTo } : { type: 'call' });
    }
    // seat k wins the pot layer it is eligible for; the biggest stack gets its uncalled 1000 back
    expect(h.stacks).toEqual([8000, 7000, 6000, 5000, 4000, 3000, 2000, 1000]);
    expect(h.result!.pots.length).toBe(7);
    expect(h.result!.shown.every(Boolean)).toBe(true);
  });

  it('chips are conserved over random 8-handed hands', () => {
    const rng = makeRng(77);
    for (let t = 0; t < 2000; t++) {
      const n = 2 + Math.floor(rng() * 7);
      const stacks = Array.from({ length: n }, () => 100 + Math.floor(rng() * 40000));
      const h = new Hand({ stacks, button: Math.floor(rng() * n), sb: 50, bb: 100, ante: 0, rng });
      let guard = 0;
      while (!h.finished && guard++ < 500) {
        const L = h.legal();
        const r = rng();
        if (r < 0.2 && L.canFold) h.act({ type: 'fold' });
        else if (r < 0.4 && L.canRaise) h.act({ type: 'raise', to: L.minTo + Math.floor(rng() * (L.maxTo - L.minTo + 1)) });
        else h.act({ type: 'call' });
      }
      expect(h.finished).toBe(true);
      expect(h.stacks.reduce((a, b) => a + b, 0)).toBe(stacks.reduce((a, b) => a + b, 0));
    }
  });
});

describe('secure shuffle', () => {
  it('returns a permutation of 52 cards', () => {
    const d = secureShuffledDeck();
    expect(d.length).toBe(52);
    expect(new Set(d).size).toBe(52);
  });

  it('cryptoRandomInt stays in range', () => {
    for (let i = 0; i < 2000; i++) {
      const n = 1 + (i % 52);
      const x = cryptoRandomInt(n);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(n);
    }
  });

  it('every position is roughly equally likely for a given card', () => {
    const counts = new Array(52).fill(0);
    const N = 52 * 300;
    for (let i = 0; i < N; i++) counts[secureShuffledDeck().indexOf(0)]++;
    // chi-square with 51 degrees of freedom; 99.99th percentile is about 102
    const exp = N / 52;
    const chi = counts.reduce((a, c) => a + (c - exp) ** 2 / exp, 0);
    expect(chi).toBeLessThan(110);
  });
});
