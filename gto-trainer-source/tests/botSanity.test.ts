import { describe, it, expect } from 'vitest';
import { bendFreqs, band, type BendKind, type BendProfile, type BendHand } from '../src/bot/profileBend';
import { profilePostflop } from '../src/bot/profiles';
import { comboStrengths } from '../src/bot/strength';
import { botHandQuick, completeOptions } from '../src/bot/botHand';
import { advise, type Advice, type AdvisorCtx } from '../src/bot/advisor';
import { PostflopSolver, type PFSpot } from '../src/gto/postflopSolver';
import { parseCard, parseCards, makeRng } from '../src/engine/cards';
import { classToCombos, comboIndex } from '../src/gto/combos';
import { topRange } from '../src/gto/equity';
import { Hand } from '../src/engine/game';
import type { Profile } from '../src/bot/profiles';

const PROFILES: BendProfile[] = ['gto', 'nit', 'station', 'maniac', 'expert'];
const BOTS: BendProfile[] = ['nit', 'station', 'maniac'];
const FACING: BendKind[] = ['fold', 'call', 'raise', 'allin'];
const FACING_SZ = [0, 0, 2500, 9000];
const FIRST: BendKind[] = ['check', 'bet', 'bet', 'bet', 'allin'];
const FIRST_SZ = [0, 330, 750, 1250, 9000];
const sum = (f: number[], ks: readonly BendKind[], pred: (k: BendKind) => boolean) => f.reduce((a, x, i) => a + (pred(ks[i]) ? x : 0), 0);
const aggr = (k: BendKind) => k === 'bet' || k === 'raise' || k === 'allin';
const NUTS: BendHand = { s: 1, street: 3 };

describe('bend: strength bands', () => {
  it('classifies hands', () => {
    expect(band({ s: 1, street: 3 })).toBe('nuts');
    expect(band({ s: 0.95, street: 3 })).toBe('top');
    expect(band({ s: 0.6, street: 3 })).toBe('medium');
    expect(band({ s: 0.35, street: 1 })).toBe('draw');
    expect(band({ s: 0.35, street: 3 })).toBe('air');
  });
});

describe('bend: river nuts (every profile)', () => {
  it('facing a bet: never folds, raises ≥ 90% (station ≥ 80%), whatever the solver mix', () => {
    for (const p of PROFILES) for (const solver of [[0, 0, 1, 0], [0, 1, 0, 0], [0, 0.5, 0.3, 0.2], [0.2, 0.8, 0, 0]]) {
      const f = bendFreqs(p, FACING, FACING_SZ, solver, NUTS);
      expect(f[0], `${p} ${solver}`).toBe(0);
      expect(sum(f, FACING, aggr), `${p} ${solver}`).toBeGreaterThanOrEqual(p === 'station' ? 0.8 : 0.9);
      expect(sum(f, FACING, () => true)).toBeCloseTo(1, 9);
    }
  });
  it('first to act / checked to: bets ≥ 85%', () => {
    for (const p of PROFILES) for (const solver of [[1, 0, 0, 0, 0], [0, 0, 1, 0, 0], [0.5, 0.5, 0, 0, 0]]) {
      const f = bendFreqs(p, FIRST, FIRST_SZ, solver, NUTS);
      expect(sum(f, FIRST, aggr), `${p} ${solver}`).toBeGreaterThanOrEqual(0.85);
    }
  });
  it('top of range (not the nuts) never folds on any street', () => {
    for (const p of PROFILES) for (const street of [1, 2, 3] as const) {
      const f = bendFreqs(p, FACING, FACING_SZ, [0.3, 0.5, 0.2, 0], { s: 0.95, street });
      expect(f[0], `${p} street ${street}`).toBe(0);
    }
  });
  it('before the fix: Nit folded the nuts half the time (regression)', () => {
    const f = bendFreqs('nit', FACING, FACING_SZ, [0, 0, 1, 0], NUTS);
    expect(f[2] + f[3]).toBeGreaterThanOrEqual(0.9);
  });
});

describe('bend: profiles deviate in the right part of the range', () => {
  const gtoFacing = [0.4, 0.5, 0.1, 0];
  const gtoFirst = [0.6, 0.1, 0.2, 0.1, 0];
  it('nit: folds weak/medium hands more, keeps strong value', () => {
    const med = bendFreqs('nit', FACING, FACING_SZ, gtoFacing, { s: 0.55, street: 2 });
    expect(med[0]).toBeGreaterThan(gtoFacing[0]);
    const air = bendFreqs('nit', FIRST, FIRST_SZ, gtoFirst, { s: 0.1, street: 3 });
    expect(sum(air, FIRST, aggr)).toBeLessThan(sum(gtoFirst, FIRST, aggr) * 0.4); // drops bluffs
    const strong = bendFreqs('nit', FIRST, FIRST_SZ, gtoFirst, { s: 0.85, street: 2 });
    expect(sum(strong, FIRST, aggr)).toBeCloseTo(sum(gtoFirst, FIRST, aggr), 9); // keeps value bets
  });
  it('station: calls more with weak/medium hands, still raises the river nuts', () => {
    for (const s of [0.2, 0.55]) {
      const f = bendFreqs('station', FACING, FACING_SZ, gtoFacing, { s, street: 2 });
      expect(f[0]).toBeLessThan(gtoFacing[0]);
      expect(f[1]).toBeGreaterThan(gtoFacing[1]);
    }
    const slow = bendFreqs('station', FACING, FACING_SZ, [0, 0, 1, 0], { s: 0.95, street: 1 });
    expect(slow[1]).toBeGreaterThan(0); // may slowplay on the flop
    const river = bendFreqs('station', FACING, FACING_SZ, [0, 0, 1, 0], NUTS);
    expect(river[1]).toBeLessThan(0.1);
  });
  it('maniac: bluffs from the bottom (draws first), checks medium showdown hands', () => {
    const check = [1, 0, 0, 0, 0];
    const bet = (s: number, street: 1 | 2 | 3) => sum(bendFreqs('maniac', FIRST, FIRST_SZ, check, { s, street }), FIRST, aggr);
    expect(bet(0.38, 2)).toBeGreaterThan(bet(0.1, 2)); // draws before air
    expect(bet(0.1, 2)).toBeGreaterThan(0.2);
    expect(bet(0.6, 2)).toBeLessThan(0.3); // medium hands mostly check
    expect(bet(0.05, 3)).toBeGreaterThan(0.3); // river air (no showdown value)
    expect(bet(0.05, 3)).toBeGreaterThan(bet(0.35, 3) + 0.15); // weak showdown hands check more
    // check-raise bluffs come from draws/air, not from medium hands
    const cr = (s: number) => sum(bendFreqs('maniac', FACING, FACING_SZ, [0.6, 0.4, 0, 0], { s, street: 1 }), FACING, aggr);
    expect(cr(0.35)).toBeGreaterThan(0.15);
    expect(cr(0.6)).toBe(0);
  });
  it('gto: unchanged off the river value guard', () => {
    expect(bendFreqs('gto', FACING, FACING_SZ, gtoFacing, { s: 0.5, street: 2 })).toEqual(gtoFacing);
    expect(bendFreqs('gto', FIRST, FIRST_SZ, gtoFirst, { s: 0.2, street: 3 })).toEqual(gtoFirst);
  });
});

describe('strength', () => {
  it('river: the nuts is 1, air near 0; flop draws above air', () => {
    const board = parseCards('As Ks Qs 7d 2c');
    const opp = classToCombos(topRange(0.4));
    const nut = comboIndex(parseCard('Js'), parseCard('Ts'));
    const air = comboIndex(parseCard('4h'), parseCard('3h'));
    const s = comboStrengths(board, [nut, air], opp);
    expect(s[0]).toBe(1);
    expect(s[1]).toBeLessThan(0.1);
    const flop = parseCards('Ah 8h 3c');
    const fd = comboIndex(parseCard('Kh'), parseCard('Th'));
    const junk = comboIndex(parseCard('6d'), parseCard('5s'));
    const f = comboStrengths(flop, [fd, junk], opp);
    expect(f[0]).toBeGreaterThan(f[1] + 0.1);
  });
});

// ---------------- end to end ----------------

const kindKey = (k: string) => (k === 'allin' ? 'allin' : k) as Advice['options'][number]['key'];

function riverSpot(oopHolds: string | null, ipHolds: string | null): PFSpot {
  const keep: number[] = [];
  for (const h of [oopHolds, ipHolds]) if (h) { const [a, b] = parseCards(h); keep.push(comboIndex(a, b)); }
  return {
    board: parseCards('As Ks Qs 7d 2c'), ranges: [classToCombos(topRange(0.4)), classToCombos(topRange(0.3))],
    pot: 1200, stacks: [8800, 8800], tableStacks: [8800, 8800], seats: [0, 1], payouts: [1, 0], chipEV: true, bb: 100,
    maxCombos: 160, mustKeep: keep, tree: 'full',
  };
}

describe('end to end: heads-up river solve + bot profile', () => {
  const nut = comboIndex(parseCard('Js'), parseCard('Ts'));
  it('IP bot with the nuts facing a bet: raises, never folds (table bend and solver lock)', () => {
    const s = new PostflopSolver(riverSpot(null, 'Js Ts')).solve({ maxIters: 150 });
    const root = s.query([])!;
    const betIdx = root.acts.findIndex(a => a.kind === 'bet');
    const path = [{ a: betIdx }];
    const q = s.query(path)!;
    expect(q.player).toBe(1);
    const strat = q.strategyFor(nut)!;
    const opp = s.reaches(path)![0];
    const hand: BendHand = { s: comboStrengths(parseCards('As Ks Qs 7d 2c'), [nut], opp)[0], street: 3 };
    expect(hand.s).toBe(1);
    const adv = { source: 'solver', kind: 'postflop', handClass: 0, note: '', options: q.acts.map((a, i) => ({ key: kindKey(a.kind), label: a.label, action: { type: a.kind === 'fold' ? 'fold' : a.kind === 'call' ? 'call' : 'raise', to: a.chips }, freq: strat[i] })) } as unknown as Advice;
    for (const p of PROFILES) {
      const o = profilePostflop(adv, p as Profile, hand).options;
      const fold = o.filter(x => x.key === 'fold').reduce((a, x) => a + x.freq, 0);
      const raise = o.filter(x => x.key === 'raise' || x.key === 'allin').reduce((a, x) => a + x.freq, 0);
      expect(fold, p).toBe(0);
      expect(raise, p).toBeGreaterThanOrEqual(p === 'station' ? 0.8 : 0.9);
    }
    // the same rule through the solver lock (exploit trainer)
    const node = (s as any).root.ch[betIdx];
    const j = s.pl[1].byCombo[nut];
    for (const p of BOTS) {
      const pol: Float64Array[] = (s as any).withLock({ p: 1, profile: p }, () => (s as any).policy(node));
      const fold = q.acts.reduce((a, x, i) => a + (x.kind === 'fold' ? pol[i][j] : 0), 0);
      const raise = q.acts.reduce((a, x, i) => a + (x.kind === 'raise' || x.kind === 'allin' ? pol[i][j] : 0), 0);
      expect(fold, p).toBe(0);
      expect(raise, p).toBeGreaterThanOrEqual(p === 'station' ? 0.8 : 0.9);
    }
  }, 60000);

  it('OOP bot with the nuts first to act bets ≥ 85% (solver lock)', () => {
    const s = new PostflopSolver(riverSpot('Js Ts', null)).solve({ maxIters: 150 });
    const node = (s as any).root;
    const q = s.query([])!;
    const j = s.pl[0].byCombo[nut];
    for (const p of BOTS) {
      const pol: Float64Array[] = (s as any).withLock({ p: 0, profile: p }, () => (s as any).policy(node));
      const bet = q.acts.reduce((a, x, i) => a + (x.kind === 'bet' || x.kind === 'allin' ? pol[i][j] : 0), 0);
      expect(bet, p).toBeGreaterThanOrEqual(0.85);
    }
  }, 60000);
});

/** 3-handed cash hand checked to the river on As Ks Qs 7d 2c; `nutSeat` holds Js Ts. */
function multiwayRiver(nutSeat: number) {
  const holes: Record<number, string> = { 0: '9h 8h', 1: '4d 3c', 2: '6c 6d' };
  holes[nutSeat] = 'Js Ts';
  const deck: number[] = new Array(14).fill(-1);
  // deal order: seats (button+1..button+n) % n, two rounds; button 0
  const order = [1, 2, 0];
  order.forEach((seat, k) => { const [a, b] = parseCards(holes[seat]); deck[k] = a; deck[3 + k] = b; });
  const board = parseCards('As Ks Qs 7d 2c');
  const used = new Set<number>([...deck.filter(c => c >= 0), ...board]);
  const spare = Array.from({ length: 52 }, (_, c) => c).filter(c => !used.has(c));
  deck[6] = spare.pop()!; deck[7] = board[0]; deck[8] = board[1]; deck[9] = board[2];
  deck[10] = spare.pop()!; deck[11] = board[3]; deck[12] = spare.pop()!; deck[13] = board[4];
  const full = deck.concat(spare);
  const h = new Hand({ stacks: [10000, 10000, 10000], button: 0, sb: 50, bb: 100, ante: 0, deck: full });
  h.act({ type: 'call' }); h.act({ type: 'call' }); h.act({ type: 'check' });
  while (h.street < 3) h.act({ type: 'check' });
  return h;
}

describe('end to end: multiway river (equity policy + bot profile)', () => {
  const ctx = (rng: () => number): AdvisorCtx => ({ payouts: [1], rng, cash: { depth: 100, profiles: ['gto', 'gto', 'gto'], hero: -1 } });
  it('nuts facing a bet in a 3-way pot: never folds, raises ≥ 90% (station ≥ 80%)', () => {
    const h = multiwayRiver(0);
    expect(h.street).toBe(3);
    h.act({ type: 'bet', to: 200 }); // SB bets
    h.act({ type: 'call' }); // BB calls
    expect(h.toAct).toBe(0);
    for (const p of PROFILES) {
      const rng = makeRng(3);
      const adv = completeOptions(advise(h, 0, ctx(rng)), h, 0);
      const o = profilePostflop(adv, p as Profile, botHandQuick(h, 0, rng)).options;
      const fold = o.filter(x => x.key === 'fold').reduce((a, x) => a + x.freq, 0);
      const raise = o.filter(x => x.key === 'raise' || x.key === 'allin').reduce((a, x) => a + x.freq, 0);
      expect(fold, p).toBe(0);
      expect(raise, p).toBeGreaterThanOrEqual(p === 'station' ? 0.8 : 0.9);
    }
  });
  it('nuts first to act in a 3-way pot bets ≥ 85%', () => {
    const h = multiwayRiver(1);
    expect(h.toAct).toBe(1);
    for (const p of PROFILES) {
      const rng = makeRng(4);
      const adv = completeOptions(advise(h, 1, ctx(rng)), h, 1);
      const o = profilePostflop(adv, p as Profile, botHandQuick(h, 1, rng)).options;
      const bet = o.filter(x => x.key === 'bet' || x.key === 'allin').reduce((a, x) => a + x.freq, 0);
      expect(bet, p).toBeGreaterThanOrEqual(0.85);
    }
  });
  // B3 rewrites the multiway policy (size tells, ranges narrowed by postflop action): its own assertions
  // (no size tell, trash rarely bets multiway) belong with that rewrite.
  it.todo('multiway: bet size does not reveal value vs bluff (B3)');
});
