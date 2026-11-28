import { describe, it, expect } from 'vitest';
import { parseCards, makeRng, parseCard } from '../src/engine/cards';
import { evaluate, categoryOf, STRAIGHT, FLUSH, FULL_HOUSE, TWO_PAIR, STRAIGHT_FLUSH, HIGH_CARD, PAIR, TRIPS, QUADS } from '../src/engine/evaluator';
import { Hand } from '../src/engine/game';
import { Tournament } from '../src/engine/tournament';

const ev = (s: string) => evaluate(parseCards(s));

describe('evaluator', () => {
  it('categories', () => {
    expect(categoryOf(ev('As Ks Qs Js Ts 2c 3d'))).toBe(STRAIGHT_FLUSH);
    expect(categoryOf(ev('Ah 2d 3c 4s 5h 9c Kd'))).toBe(STRAIGHT);
    expect(categoryOf(ev('Ah Kh 9h 4h 2h 2c 2d'))).toBe(FLUSH);
    expect(categoryOf(ev('Ah Ad Ac Kh Kd 2c 3d'))).toBe(FULL_HOUSE);
    expect(categoryOf(ev('Ah Ad Ac Kh Kd Kc 3d'))).toBe(FULL_HOUSE);
    expect(categoryOf(ev('Ah Ad Kc Kh 7d 7c 3d'))).toBe(TWO_PAIR);
    expect(categoryOf(ev('Ah Ad Ac As 7d 7c 3d'))).toBe(QUADS);
    expect(categoryOf(ev('Ah Ad Ac 9s 7d 4c 3d'))).toBe(TRIPS);
    expect(categoryOf(ev('Ah Ad 8c 9s 7d 4c 2d'))).toBe(PAIR);
    expect(categoryOf(ev('Ah Jd 8c 9s 7d 4c 2d'))).toBe(HIGH_CARD);
  });
  it('ordering and kickers', () => {
    expect(ev('As Ad Kc 9s 7d 4c 2d')).toBeGreaterThan(ev('As Ad Qc 9s 7d 4c 2d'));
    expect(ev('6h 2d 3c 4s 5h 9c Kd')).toBeGreaterThan(ev('Ah 2d 3c 4s 5h 9c Kd')); // 6-high > wheel
    expect(ev('Ah Ad Kc Kh Qd 7c 7d')).toBe(ev('Ah Ad Kc Kh Qd 2c 3d')); // third pair irrelevant
    expect(ev('Ts Js Qs Ks As 8s 2d')).toBeGreaterThan(ev('Ts Js Qs Ks 9s 2c 2d'));
    expect(ev('2c 2d 2h 3s 3d 4c 4d')).toBe(ev('2c 2d 2h 4s 4d 3c 9h'));
  });
});

function deckFor(holes: string[], board: string, n: number): number[] {
  // Hand deals 2 rounds starting left of button; we construct deck to give holes[seat]
  // with button given separately — helper assumes button = n-1 so dealing starts at seat 0.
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

describe('hand engine', () => {
  it('posts blinds + BB ante, preflop order 3-handed', () => {
    const h = new Hand({ stacks: [10000, 10000, 10000], button: 0, sb: 50, bb: 100, ante: 100, rng: makeRng(1) });
    expect(h.sbSeat).toBe(1);
    expect(h.bbSeat).toBe(2);
    expect(h.pot).toBe(250);
    expect(h.toAct).toBe(0); // button acts first 3-handed
    expect(h.stacks[2]).toBe(9800);
  });

  it('heads-up: button is SB, acts first preflop, BB first postflop', () => {
    const h = new Hand({ stacks: [10000, 10000], button: 0, sb: 50, bb: 100, ante: 0, rng: makeRng(2) });
    expect(h.sbSeat).toBe(0);
    expect(h.toAct).toBe(0);
    h.act({ type: 'call' });
    expect(h.toAct).toBe(1); // BB option
    h.act({ type: 'check' });
    expect(h.street).toBe(1);
    expect(h.toAct).toBe(1);
  });

  it('fold to BB returns uncalled and awards pot', () => {
    const h = new Hand({ stacks: [10000, 10000, 10000], button: 0, sb: 50, bb: 100, ante: 100, rng: makeRng(3) });
    h.act({ type: 'raise', to: 250 });
    h.act({ type: 'fold' });
    h.act({ type: 'fold' });
    expect(h.finished).toBe(true);
    expect(h.result!.net).toEqual([250, -50, -200]);
  });

  it('min-raise rules', () => {
    const h = new Hand({ stacks: [10000, 10000, 10000], button: 0, sb: 50, bb: 100, ante: 0, rng: makeRng(4) });
    const L = h.legal();
    expect(L.minTo).toBe(200);
    h.act({ type: 'raise', to: 350 }); // raise by 250
    expect(h.legal().minTo).toBe(600);
  });

  it('incomplete all-in raise does not reopen betting', () => {
    // seat0 BTN 10000, seat1 SB 10000, seat2 BB 10000, seat3 UTG short 650
    const h = new Hand({ stacks: [10000, 10000, 10000, 650], button: 0, sb: 50, bb: 100, ante: 0, rng: makeRng(5) });
    // order: BTN? n=4: sb=1, bb=2, first = 3 (UTG)
    expect(h.toAct).toBe(3);
    h.act({ type: 'call' }); // UTG calls 100
    h.act({ type: 'raise', to: 500 }); // BTN raises to 500 (raise by 400)
    h.act({ type: 'fold' }); // SB
    h.act({ type: 'call' }); // BB calls 500
    expect(h.toAct).toBe(3);
    h.act({ type: 'raise', to: 650 }); // UTG all-in 650: incomplete raise (150 < 400)
    expect(h.toAct).toBe(0);
    expect(h.legal().canRaise).toBe(false); // BTN already acted → locked
    h.act({ type: 'call' });
    expect(h.legal().canRaise).toBe(false); // BB locked too
    h.act({ type: 'call' });
    expect(h.street).toBe(1);
  });

  it('side pots with three all-ins', () => {
    // button = 2 so dealing starts at seat 0. n=3: sb = 0, bb = 1, first to act = 2 (BTN)
    const deck = deckFor(['As Ad', 'Ks Kd', 'Qs Qd'], '2c 7h 9d Jc 3s', 3);
    const h = new Hand({ stacks: [1000, 3000, 5000], button: 2, sb: 50, bb: 100, ante: 0, deck });
    expect(h.toAct).toBe(2);
    h.act({ type: 'raise', to: 5000 });
    h.act({ type: 'call' }); // SB (AA) all-in 1000
    h.act({ type: 'call' }); // BB (KK) all-in 3000
    expect(h.finished).toBe(true);
    const r = h.result!;
    // main 3000 → AA, side 4000 → KK, 2000 returned to QQ
    expect(r.net).toEqual([2000, 1000, -3000]);
    expect(h.stacks.reduce((a, b) => a + b, 0)).toBe(9000);
  });

  it('split pot with odd chip', () => {
    const deck = deckFor(['As Kd', 'Ac Kh', '2s 3d'], 'Qc Jh Td 4c 5s', 3);
    const h = new Hand({ stacks: [1001, 1000, 1000], button: 2, sb: 50, bb: 100, ante: 1, deck });
    h.act({ type: 'fold' }); // BTN
    h.act({ type: 'raise', to: 1001 }); // SB all-in
    h.act({ type: 'call' }); // BB all-in for 999 (posted ante 1)
    const sum = h.stacks.reduce((a, b) => a + b, 0);
    expect(sum).toBe(3001);
    expect(h.stacks.slice(0, 2)).toEqual([1002, 999]); // 2 uncalled returned, odd chip to SB
  });

  it('random play conserves chips (fuzz)', () => {
    const rng = makeRng(99);
    for (let t = 0; t < 3000; t++) {
      const n = 2 + Math.floor(rng() * 5);
      const stacks = Array.from({ length: n }, () => 50 + Math.floor(rng() * 5000));
      const total = stacks.reduce((a, b) => a + b, 0);
      const h = new Hand({ stacks, button: Math.floor(rng() * n), sb: 25, bb: 50, ante: 50, rng });
      let guard = 0;
      while (!h.finished && guard++ < 500) {
        const L = h.legal();
        const x = rng();
        if (x < 0.15 && L.canFold) h.act({ type: 'fold' });
        else if (x < 0.6) h.act({ type: 'call' });
        else if (L.canRaise) h.act({ type: 'raise', to: L.minTo + Math.floor(rng() * (L.maxTo - L.minTo + 1)) });
        else h.act({ type: 'call' });
      }
      expect(h.finished).toBe(true);
      expect(h.stacks.reduce((a, b) => a + b, 0)).toBe(total);
      expect(h.result!.net.reduce((a, b) => a + b, 0)).toBe(0);
      expect(h.stacks.every(s => s >= 0)).toBe(true);
    }
  });
});

describe('tournament', () => {
  it('assigns places and ends', () => {
    const rng = makeRng(7);
    const t = new Tournament({ names: ['Hero', 'A', 'B', 'C', 'D', 'E'], rng });
    let guard = 0;
    while (t.alive().length > 1 && guard++ < 5000) {
      const h = t.startHand();
      while (!h.finished) {
        const L = h.legal();
        if (rng() < 0.5 && L.canRaise) h.act({ type: 'raise', to: L.maxTo }); else h.act({ type: 'call' });
      }
      t.finishHand();
    }
    const places = t.players.map(p => p.place).sort();
    expect(places).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

void parseCard;
