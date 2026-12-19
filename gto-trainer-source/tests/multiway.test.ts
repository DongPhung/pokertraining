import { describe, it, expect } from 'vitest';
import { Hand } from '../src/engine/game';
import { parseCards } from '../src/engine/cards';
import { comboIndex } from '../src/gto/combos';
import { advise, type AdvisorCtx, type Advice } from '../src/bot/advisor';
import { trackerFor, bubbleFactor, boardTexture } from '../src/bot/multiway';
import { HandModel, setFlopMode, setTreeMode } from '../src/bot/handModel';

/** Deck so that the given seats get these hole cards and the board comes out as given (no other cards set). */
function deckFor(n: number, button: number, holes: Record<number, string>, board: string): number[] {
  const used = new Set<number>();
  const deck = new Array<number>(n * 2 + 8).fill(-1);
  let pos = 0;
  for (let r = 0; r < 2; r++) for (let k = 1; k <= n; k++) {
    const s = (button + k) % n;
    if (holes[s]) { const c = parseCards(holes[s])[r]; deck[pos] = c; used.add(c); }
    pos++;
  }
  const b = parseCards(board);
  [pos + 1, pos + 2, pos + 3, pos + 5, pos + 7].forEach((p, i) => { deck[p] = b[i]; used.add(b[i]); });
  const rest: number[] = [];
  for (let c = 0; c < 52; c++) if (!used.has(c)) rest.push(c);
  for (let i = 0; i < deck.length; i++) if (deck[i] < 0) deck[i] = rest.pop()!;
  return [...deck, ...rest];
}

const cashCtx = (): AdvisorCtx => ({ payouts: [1], rng: () => 0.5, cash: { depth: 100, profiles: new Array(6).fill('gto'), hero: -1 } });
const freq = (a: Advice, ...keys: string[]) => a.options.filter(o => keys.includes(o.key)).reduce((s, o) => s + o.freq, 0);

/** 6-max cash, button 0: CO (5) opens, BTN (0) calls, SB folds, BB (2) calls → 3-way flop. */
function threeWay(holes: Record<number, string>, board = 'Ah Kh Qh 2c 7d'): Hand {
  const h = new Hand({ stacks: new Array(6).fill(10000), button: 0, sb: 50, bb: 100, ante: 0, deck: deckFor(6, 0, holes, board) });
  h.act({ type: 'fold' }); h.act({ type: 'fold' }); // UTG, HJ
  h.act({ type: 'raise', to: 250 }); // CO
  h.act({ type: 'call' }); // BTN
  h.act({ type: 'fold' }); // SB
  h.act({ type: 'call' }); // BB
  return h;
}
const checkAround = (h: Hand) => { const st = h.street; while (h.street === st && !h.finished) h.act({ type: 'check' }); };

describe('multiway policy', () => {
  it('nuts bet when checked to (last to act on the river) and raise when facing a bet', () => {
    const ctx = cashCtx();
    // BTN holds the royal flush, checked to on the river
    const h = threeWay({ 0: 'Jh Th', 2: '9c 9d', 5: 'As Kd' });
    checkAround(h); checkAround(h);
    h.act({ type: 'check' }); h.act({ type: 'check' }); // BB, CO
    expect(h.toAct).toBe(0);
    const a = advise(h, 0, ctx);
    expect(freq(a, 'bet', 'allin')).toBeGreaterThan(0.95);
    // BB holds the royal flush, CO bets the river, BTN calls
    const g = threeWay({ 2: 'Jh Th', 0: '9c 9d', 5: 'As Kd' });
    checkAround(g); checkAround(g);
    g.act({ type: 'check' }); // BB
    g.act({ type: 'bet', to: 600 }); // CO
    g.act({ type: 'call' }); // BTN
    expect(g.toAct).toBe(2);
    const b = advise(g, 2, ctx);
    expect(freq(b, 'raise', 'allin')).toBeGreaterThan(0.9);
    expect(freq(b, 'fold')).toBe(0);
  });

  it('flop set in a 3-way pot raises a bet most of the time', () => {
    const h = threeWay({ 0: '7c 7d', 5: 'Ah Kc', 2: 'Qs 9s' }, 'Ad 7s 2h 5c 9d');
    h.act({ type: 'check' }); // BB
    h.act({ type: 'bet', to: 300 }); // CO
    const a = advise(h, 0, cashCtx());
    expect(freq(a, 'raise', 'allin')).toBeGreaterThan(0.6);
    expect(freq(a, 'fold')).toBe(0);
  });

  it('no size tell: one bet size for the whole range in a spot', () => {
    const sizes = new Set<string>();
    for (const hole of ['Jh Th', '9c 9d', '4s 3s', 'Ac 2d', '8c 6c']) {
      const h = threeWay({ 0: hole, 2: 'Kc Kd', 5: 'Qc Qd' }, 'Ah Kh Qh 2c 7d');
      h.act({ type: 'check' }); h.act({ type: 'check' });
      const a = advise(h, 0, cashCtx());
      const bet = a.options.find(o => o.key === 'bet' || o.key === 'allin')!;
      sizes.add(`${bet.label}:${bet.action.to}`);
    }
    expect(sizes.size).toBe(1);
  });

  it('a range that bets big on the flop and turn is stronger (equity of a medium hand drops)', () => {
    const ctx: AdvisorCtx = { payouts: [1], rng: () => 0.5 };
    const play = (bets: boolean) => {
      // heads-up: BTN (0) opens, BB (1) calls; BB holds a middle pair
      const h = new Hand({ stacks: [10000, 10000], button: 0, sb: 50, bb: 100, ante: 0, deck: deckFor(2, 0, { 1: '8d 7c' }, 'Ks 8h 3c 2d Jc') });
      h.act({ type: 'raise', to: 250 }); h.act({ type: 'call' });
      for (let st = 1; st <= 2; st++) {
        h.act({ type: 'check' }); // BB
        if (bets) { h.act({ type: 'bet', to: Math.round(h.pot * 0.75) }); h.act({ type: 'call' }); } else h.act({ type: 'check' });
      }
      const t = trackerFor(h, ctx)!;
      return t.strength(h, 1, comboIndex(...(parseCards('8d 7c') as [number, number]))).eq;
    };
    const quiet = play(false), loud = play(true);
    expect(loud).toBeLessThan(quiet - 0.15);
  });

  it('ICM: on the bubble a medium hand folds to a big stack\'s river shove that chip EV calls', () => {
    const play = (payouts: number[]) => {
      const ctx: AdvisorCtx = { payouts, rng: () => 0.5 };
      // 4 left, 3 paid: BTN (0) big stack, BB (2) medium, two short stacks
      const h = new Hand({ stacks: [9000, 1500, 4000, 1500], button: 0, sb: 50, bb: 100, ante: 0,
        deck: deckFor(4, 0, { 0: 'Kc Qd', 2: 'Jc 4c' }, 'Jh 8c 3d 2s 6h') });
      h.act({ type: 'fold' }); h.act({ type: 'raise', to: 250 }); h.act({ type: 'fold' }); h.act({ type: 'call' });
      h.act({ type: 'check' }); h.act({ type: 'bet', to: 180 }); h.act({ type: 'call' });
      h.act({ type: 'check' }); h.act({ type: 'bet', to: 650 }); h.act({ type: 'call' });
      h.act({ type: 'check' }); h.act({ type: 'raise', to: h.legal().maxTo });
      return { a: advise(h, 2, ctx), bf: bubbleFactor(h, 2, 0, h.total[2] + h.legal().toCall, ctx) };
    };
    const chip = play([1]), bubble = play([0.5, 0.3, 0.2]);
    expect(chip.bf).toBe(1);
    expect(bubble.bf).toBeGreaterThan(1.3);
    expect(freq(chip.a, 'call')).toBeGreaterThan(0.9);
    expect(freq(bubble.a, 'fold')).toBeGreaterThan(0.9);
  }, 60000);

  it('board texture', () => {
    expect(boardTexture(parseCards('Ks 7d 2c')).wet).toBeLessThan(0.3);
    expect(boardTexture(parseCards('Jh Th 9c')).wet).toBeGreaterThan(0.5);
  });

  it('a 3-way pot that is heads-up on the turn is handed to the heads-up solver', () => {
    setFlopMode('off');
    const h = threeWay({ 0: '9c 9d', 2: 'Kc Kd', 5: 'Qc Qd' }, 'Ah 8h 3c 2d Jc');
    const m = new HandModel(h, cashCtx());
    expect(m.needsPrepare()).toBe(false); // multiway flop: no solve
    h.act({ type: 'check' }); h.act({ type: 'bet', to: 300 }); h.act({ type: 'call' }); h.act({ type: 'fold' });
    expect(h.street).toBe(2);
    expect(m.needsPrepare()).toBe(true);
    expect(m.hu).not.toBeNull();
    setFlopMode('auto');
  });
});

describe('heads-up model off the solver tree', () => {
  it('uses the policy on the tracked ranges, then re-solves the river from them', async () => {
    setTreeMode('compact');
    setFlopMode('off');
    const ctx = cashCtx();
    // BTN (0) opens, BB (2) calls
    const h = new Hand({ stacks: new Array(6).fill(10000), button: 0, sb: 50, bb: 100, ante: 0, deck: deckFor(6, 0, { 0: 'As Qd', 2: '9h 8h' }, 'Ks 9c 4d 2h 7s') });
    for (let i = 0; i < 3; i++) h.act({ type: 'fold' });
    h.act({ type: 'raise', to: 250 }); h.act({ type: 'fold' }); h.act({ type: 'call' });
    const m = new HandModel(h, ctx);
    const act = async (a: Parameters<Hand['act']>[0]) => { await m.observe(h.toAct, a); h.act(a); };
    // flop (policy)
    expect((await m.advise(h.toAct))?.source).toBe('heuristic');
    await act({ type: 'check' }); await act({ type: 'check' });
    // turn: solve
    expect(m.needsPrepare()).toBe(true);
    await m.prepare();
    expect((await m.advise(h.toAct))?.source).toBe('solver');
    // the solve goes off its tree: the rest of the turn is played by the policy on the tracked ranges
    m.solve!.valid = false;
    const pol = await m.advise(h.toAct);
    expect(pol?.source).toBe('heuristic');
    await act({ type: 'check' }); await act({ type: 'check' });
    expect(h.street).toBe(3);
    // river: re-solved from the tracked ranges with the real pot and stacks
    expect(m.needsPrepare()).toBe(true);
    await m.prepare();
    const adv = await m.advise(h.toAct);
    expect(adv?.source).toBe('solver');
    expect(adv?.note).toContain('river');
    m.dispose();
    setFlopMode('auto');
  }, 60000);
});
