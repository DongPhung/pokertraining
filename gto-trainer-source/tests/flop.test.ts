import { describe, it, expect } from 'vitest';
import { PostflopSolver, reduceRange, type PFSpot } from '../src/gto/postflopSolver';
import { parseCards, makeRng } from '../src/engine/cards';
import { evaluate } from '../src/engine/evaluator';
import { classToCombos, comboIndex, NUM_COMBOS, COMBO_CLASS, COMBO_C1, COMBO_C2 } from '../src/gto/combos';
import { topRange } from '../src/gto/equity';
import { flopBucket, nearestRepFlop, REP_FLOPS, BUCKET_NAMES, NUM_BUCKETS, BUCKET_FALLBACK } from '../src/gto/flopBuckets';
import { FLOP_SPOTS, classifyFlopSpot } from '../src/gto/flopSpots';
import { FLOP_BOOK } from '../src/gto/flopData';
import { getBookSpot, bookEntry, mapBookAction } from '../src/gto/flopBook';
import { Hand } from '../src/engine/game';
import { adviseClass, advise, sampleAction, type AdvisorCtx } from '../src/bot/advisor';
import { HandModel, setFlopMode, setTreeMode } from '../src/bot/handModel';
import { disableWorker } from '../src/gto/solverClient';
import { Tournament, PAYOUTS } from '../src/engine/tournament';

const c = (s: string) => parseCards(s);
const combo = (s: string) => { const [a, b] = c(s); return comboIndex(a, b); };

const flopSpot = (board: string, r0: ArrayLike<number>, r1: ArrayLike<number>, extra: Partial<PFSpot> = {}): PFSpot => ({
  board: c(board), ranges: [r0, r1], pot: 600, stacks: [3000, 3000], tableStacks: [3000, 3000], seats: [0, 1],
  payouts: [1, 0], chipEV: true, bb: 100, tree: 'compact', ...extra,
});

describe('flop buckets', () => {
  const flop = c('Ks 7d 2c');
  it('classifies made hands and draws', () => {
    const b = (h: string, f = flop) => BUCKET_NAMES[flopBucket(c(h)[0], c(h)[1], f)];
    expect(b('7h 7c')).toBe('Sám (set, trips)');
    expect(b('Kd 7s')).toBe('Hai đôi');
    expect(b('Ah Ad')).toBe('Overpair');
    expect(b('Ah Kd')).toBe('Top pair kicker tốt');
    expect(b('Kh 5h')).toBe('Top pair kicker yếu');
    expect(b('8h 7h')).toBe('Đôi giữa');
    expect(b('3h 3c')).toBe('Đôi yếu');
    expect(b('Ah Qd')).toBe('A-high');
    expect(b('Qh Jd')).toBe('Mậu thầu');
    expect(b('6h 5h', c('8s 7d 2c'))).toBe('Mậu thầu + draw mạnh'); // OESD
    expect(b('Ah 5h', c('Kh 7h 2c'))).toBe('A-high + draw mạnh'); // nut flush draw
    expect(b('Qh Jh', c('Kh Th 2c'))).toBe('Mậu thầu + combo draw'); // flush draw + OESD
    expect(b('Ah 4h', c('Kh 7h 2c')) === b('Ah 5h', c('Kh 7h 2c'))).toBe(true);
    expect(b('6h 5d', c('8s 4d 2c'))).toBe('Mậu thầu + draw mạnh'); // 6-5 on 8-4-2: 3 or 7 makes a straight
    expect(b('Ah Td', c('Ks Qd 2c'))).toBe('A-high + gutshot');
    expect(b('9h 8h', c('7h 6h 5h'))).toBe(BUCKET_NAMES[0]); // straight flush counts as made
  });
  it('fallbacks point at valid groups', () => {
    expect(BUCKET_FALLBACK.length).toBe(NUM_BUCKETS);
    for (const f of BUCKET_FALLBACK) for (const b of f) expect(b >= 0 && b < NUM_BUCKETS).toBe(true);
  });
  it('maps flops to the closest representative of the same texture', () => {
    REP_FLOPS.forEach((f, i) => expect(nearestRepFlop(c(f))).toEqual({ idx: i, dist: 0 }));
    const mono = nearestRepFlop(c('Qd 9d 3d'));
    expect(REP_FLOPS[mono.idx].split(' ').every(x => x[1] === REP_FLOPS[mono.idx][1])).toBe(true);
    const paired = REP_FLOPS[nearestRepFlop(c('Kh Kc 3d')).idx];
    const rk = paired.split(' ').map(x => x[0]);
    expect(new Set(rk).size).toBe(2);
    expect(REP_FLOPS[nearestRepFlop(c('Ah Qd 6c')).idx]).toBe('As Kd 7c');
  });
});

describe('flop solver', () => {
  it('equity showdown matches a brute-force runout count', () => {
    // two single-combo ranges: equity terminal value must equal the exact equity over all turns and rivers
    const r0 = new Float64Array(NUM_COMBOS), r1 = new Float64Array(NUM_COMBOS);
    r0[combo('Ah Kh')] = 1; r1[combo('Qs Qd')] = 1;
    const s = new PostflopSolver(flopSpot('Kd 7h 2h', r0, r1, { stacks: [100, 100] })); // all-in on the flop is the only bet
    const root = s.query([])!;
    const allin = root.acts.findIndex(a => a.kind === 'allin');
    expect(allin).toBeGreaterThan(0);
    // IP calls the all-in: OOP's EV of shoving = equity share of the final pot
    s.solve({ maxIters: 60 });
    const callIdx = s.query([{ a: allin }])!.acts.findIndex(a => a.kind === 'call');
    expect(callIdx).toBeGreaterThan(0);
    let win = 0, n = 0;
    const dead = new Set(c('Kd 7h 2h Ah Kh Qs Qd'));
    const deck = Array.from({ length: 52 }, (_, i) => i).filter(x => !dead.has(x));
    for (let i = 0; i < deck.length; i++) for (let j = i + 1; j < deck.length; j++) {
      const b = [...c('Kd 7h 2h'), deck[i], deck[j]];
      const a = evaluate([...c('Ah Kh'), ...b]), o = evaluate([...c('Qs Qd'), ...b]);
      win += a > o ? 1 : a === o ? 0.5 : 0; n++;
    }
    const eq = win / n;
    // value after shove + call, in bb relative to the root: equity × final pot − chips put in
    const node = s.query([{ a: allin }])!; // IP to act
    const evIP = node.evFor(combo('Qs Qd'))!; // [fold, call]
    const potBB = (600 + 200) / 100;
    expect(evIP[callIdx]).toBeCloseTo((1 - eq) * potBB - 1, 2);
  });

  it('flop solve converges and keeps the tree consistent', () => {
    const r = classToCombos(topRange(0.25));
    const s = new PostflopSolver(flopSpot('Ks 7d 2c', r, r, { maxCombos: 60, turnSample: 3 }));
    s.solve({ maxIters: 40 });
    const e40 = s.exploitabilityPot({ flopOnly: true, turnCards: 12 });
    s.solve({ maxIters: 160 });
    const e200 = s.exploitabilityPot({ flopOnly: true, turnCards: 12 });
    expect(e200).toBeLessThan(e40);
    expect(e200).toBeLessThan(0.06);
    // check → check reaches the turn chance node with every unseen card
    expect(s.isChanceAt([{ a: 0 }, { a: 0 }])).toBe(true);
    const turn = s.query([{ a: 0 }, { a: 0 }, { card: c('Ah')[0] }]);
    expect(turn).not.toBeNull();
    expect(turn!.acts.map(a => a.kind)).toContain('bet');
    const reach = s.reaches([{ a: 0 }]);
    expect(reach).not.toBeNull();
    const st = s.query([])!.strategy;
    for (let i = 0; i < st[0].length; i++) expect(st.reduce((a, x) => a + x[i], 0)).toBeCloseTo(1, 4);
  }, 120000);

  it('no deep all-in on the flop at high SPR, all-in kept at low SPR', () => {
    const r = classToCombos(topRange(0.2));
    const deep = new PostflopSolver(flopSpot('Ks 7d 2c', r, r, { pot: 550, stacks: [9700, 9700], maxCombos: 30, tree: 'full' }));
    expect(deep.query([])!.acts.map(a => a.kind)).not.toContain('allin');
    const shallow = new PostflopSolver(flopSpot('Ks 7d 2c', r, r, { pot: 2000, stacks: [3000, 3000], maxCombos: 30, tree: 'full' }));
    expect(shallow.query([])!.acts.map(a => a.kind)).toContain('allin');
  });

  it('range reduction keeps each class weight and stays near the target size', () => {
    const r = classToCombos(topRange(0.5));
    const board = c('Ks 7d 2c');
    const list: { k: number; w: number }[] = [];
    for (let k = 0; k < NUM_COMBOS; k++) if (r[k] > 0 && !board.includes(COMBO_C1[k]) && !board.includes(COMBO_C2[k])) list.push({ k, w: r[k] });
    const out = reduceRange(list, board, 200, [combo('Ah Qd')]);
    expect(out.length).toBeLessThan(260);
    expect(out.some(x => x.k === combo('Ah Qd'))).toBe(true);
    const mass = (a: typeof list) => { const m = new Map<number, number>(); for (const x of a) m.set(COMBO_CLASS[x.k], (m.get(COMBO_CLASS[x.k]) ?? 0) + x.w); return m; };
    const a = mass(list), b = mass(out);
    for (const [cl, w] of a) expect(b.get(cl)!).toBeCloseTo(w, 6);
    // no bias toward low cards: as many spades as clubs among the kept offsuit combos
    const suitCount = (s: number) => out.filter(x => (COMBO_C1[x.k] & 3) === s || (COMBO_C2[x.k] & 3) === s).length;
    expect(Math.abs(suitCount(0) - suitCount(3))).toBeLessThan(out.length * 0.15);
  });
});

// ---------------- pre-solved data ----------------
const BB = 100;
const ctx: AdvisorCtx = { payouts: [1], rng: makeRng(3), cash: { depth: 100, profiles: ['gto', 'gto', 'gto', 'gto', 'gto', 'gto'], hero: 0 } };
function lineHand(line: [string, string][], flop: number[], stacks = Array(6).fill(100 * BB)): Hand {
  const rest = Array.from({ length: 52 }, (_, i) => i).filter(x => !flop.includes(x));
  const h = new Hand({ stacks, button: 0, sb: BB / 2, bb: BB, ante: 0, deck: [...rest.slice(0, 13), ...flop, ...rest.slice(13)] });
  let k = 0;
  while (h.street === 0 && !h.finished) {
    const seat = h.toAct, pos = h.positionNames()[seat];
    if (line[k] && line[k][0] === pos) {
      const adv = adviseClass(h, seat, 0, ctx);
      h.act(adv.options.find(o => o.key === line[k][1] || (line[k][1] === 'raise' && o.key === 'allin'))!.action);
      k++;
    } else h.act({ type: 'fold' });
  }
  return h;
}

describe('pre-solved flop spots', () => {
  it('classifies the preflop lines', () => {
    for (const def of FLOP_SPOTS) expect(classifyFlopSpot(lineHand(def.line, c('Ks 7d 2c')))).toBe(def.id);
    expect(classifyFlopSpot(lineHand([['CO', 'raise'], ['BB', 'call']], c('Ks 7d 2c')))).toBe('srp-lp-bb');
    expect(classifyFlopSpot(lineHand([['UTG', 'raise'], ['BB', 'call']], c('Ks 7d 2c')))).toBe('srp-ep-bb');
    // too deep for the 100bb data
    expect(classifyFlopSpot(lineHand([['BTN', 'raise'], ['BB', 'call']], c('Ks 7d 2c'), Array(6).fill(200 * BB)))).toBeNull();
  });

  const spots = Object.keys(FLOP_BOOK.spots);
  it.skipIf(!spots.length)('decodes every spot and answers lookups', () => {
    for (const id of spots) {
      const sp = getBookSpot(id)!;
      expect(sp.nodes[0].path).toEqual([]);
      for (let f = 0; f < FLOP_BOOK.flops.length; f++) {
        for (let n = 0; n < sp.nodes.length; n++) {
          for (let b = 0; b < NUM_BUCKETS; b++) {
            const e = bookEntry(sp, f, n, b);
            if (!e) continue;
            expect(e.strat.reduce((a, x) => a + x, 0)).toBeCloseTo(1, 6);
            expect(Math.min(...e.loss)).toBe(0);
          }
        }
      }
      // the root's bet sizes map back to themselves
      const root = sp.nodes[0];
      root.acts.forEach((a, i) => expect(mapBookAction(root, a.kind === 'bet' ? 'bet' : a.kind, a.frac)).toBe(i));
    }
  });

  it.skipIf(!spots.length)('bots and trainer use the data in a cash hand, and the solve elsewhere', async () => {
    disableWorker();
    setTreeMode('compact');
    for (const mode of ['auto', 'solve'] as const) {
      setFlopMode(mode);
      const h = lineHand([['BTN', 'raise'], ['BB', 'call']], c('Kh 8d 3c'));
      const m = new HandModel(h, ctx);
      if (m.needsPrepare()) await m.prepare();
      expect(m.flopSource()).toBe(mode === 'auto' ? 'book' : 'solve');
      const seat = h.toAct; // BB
      const adv = (await m.advise(seat))!;
      expect(adv.source).toBe('solver');
      expect(adv.note).toContain(mode === 'auto' ? 'dữ liệu giải trước' : 'Solver flop');
      expect(adv.options.some(o => o.ev !== undefined)).toBe(true);
      const a = sampleAction(adv, makeRng(1)).action;
      await m.observe(seat, a);
      h.act(a);
      const adv2 = (await m.advise(h.toAct))!;
      expect(adv2.source).toBe('solver');
      m.dispose();
    }
    setFlopMode('auto');
  }, 120000);
});

describe('flop solve in a tournament (ICM)', () => {
  it('runs the flop solve for heads-up flops', async () => {
    disableWorker();
    setTreeMode('compact');
    const rng = makeRng(5);
    const t = new Tournament({ names: ['H', 'A', 'B', 'C', 'D', 'E'], rng, handsPerLevel: 8 });
    let flopSolves = 0, hands = 0;
    while (t.alive().length > 1 && hands < 30 && flopSolves < 2) {
      const h = t.startHand();
      const m = new HandModel(h, { payouts: PAYOUTS, rng });
      while (!h.finished) {
        if (m.needsPrepare()) { if (h.street === 1) flopSolves++; await m.prepare(); }
        const seat = h.toAct;
        const adv = (await m.advise(seat)) ?? advise(h, seat, { payouts: PAYOUTS, rng });
        if (h.street === 1 && m.flopSource() === 'solve') expect(adv.unit).toBe('$');
        const a = sampleAction(adv, rng).action;
        await m.observe(seat, a);
        h.act(a);
      }
      m.dispose();
      t.finishHand();
      hands++;
    }
    expect(flopSolves).toBeGreaterThan(0);
  }, 300000);
});
