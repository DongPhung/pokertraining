import { describe, it, expect } from 'vitest';
import { bendFreqs, boardScare, type BendKind, type ExpertView } from '../src/bot/profileBend';
import { profileOpen, profile3 } from '../src/bot/profiles';
import { cashSolver } from '../src/bot/cashAdvisor';
import { COMBOS, classOf } from '../src/gto/handclass';
import { STRENGTH_PCT } from '../src/gto/equity';
import { parseCard, parseCards, makeRng } from '../src/engine/cards';
import { Hand } from '../src/engine/game';
import { expertObserve, expertView, expertPreflop, newExpertState, reviveExpertState, NEUTRAL_VIEW, type ExpertState } from '../src/bot/expert';
import { simulateCash } from '../src/sim/cashSim';
import { TOUR_BOT_POOL, pickTourProfiles } from '../src/bot/tourProfiles';
import { botAction, BOT_PROFILES } from '../src/pvp/bots';
import { canonicalBets } from '../src/bot/botHand';
import type { Advice } from '../src/bot/advisor';

const W = (f: Float64Array) => { let t = 0; for (let h = 0; h < 169; h++) t += f[h] * COMBOS[h]; return t / 1326; };
const FIRST: BendKind[] = ['check', 'bet', 'bet', 'bet', 'allin'];
const FIRST_SZ = [0, 330, 750, 1250, 2200];
const FACING: BendKind[] = ['fold', 'call', 'raise', 'allin'];
const FACING_SZ = [0, 0, 2500, 6000];
const aggrOf = (f: number[], kinds: readonly BendKind[]) => f.reduce((a, x, i) => a + (kinds[i] === 'bet' || kinds[i] === 'raise' || kinds[i] === 'allin' ? x : 0), 0);
/** size distribution given a bet (shares of each aggressive option) */
const sizeDist = (f: number[], kinds: readonly BendKind[]) => { const a = aggrOf(f, kinds); return f.map((x, i) => (kinds[i] === 'check' || kinds[i] === 'fold' || kinds[i] === 'call' ? 0 : x / a)); };

describe('maniac (LAG): preflop', () => {
  const s = cashSolver(100);
  it('opens ~35–40% on average, wider in late position, keeps the GTO range', () => {
    const lag = s.open.slice(0, 5).map(o => W(profileOpen('maniac', o)));
    const avg = lag.reduce((a, b) => a + b, 0) / 5;
    expect(avg).toBeGreaterThan(0.33);
    expect(avg).toBeLessThan(0.45);
    expect(lag[3]).toBeGreaterThan(lag[0] * 1.8); // BTN vs UTG
    for (let k = 0; k < 5; k++) {
      const o = profileOpen('maniac', s.open[k]);
      for (let h = 0; h < 169; h++) if (s.open[k][h] >= 0.5) expect(o[h]).toBe(1);
    }
  });
  it('3bets ~12–16% polarized, 4bet bluffs with ace blockers', () => {
    const n1 = profile3('maniac', s.n1[3][5], 'n1', true);
    expect(W(n1[2])).toBeGreaterThan(0.115);
    expect(W(n1[2])).toBeLessThan(0.17);
    const a5s = classOf(parseCard('Ah'), parseCard('5h')), kjo = classOf(parseCard('Kh'), parseCard('Jd'));
    expect(n1[2][a5s]).toBeGreaterThan(0.5); // suited wheel ace: bluff 3bet
    expect(n1[2][kjo]).toBe(0); // offsuit middle hand: call or fold, no 3bet
    const n2 = profile3('maniac', s.n2[3][5], 'n2', true);
    expect(n2[2][a5s]).toBeGreaterThan(0.3);
    const aa = classOf(parseCard('Ah'), parseCard('Ad'));
    expect(n2[2][aa]).toBe(1);
  });
});

describe('maniac (LAG): postflop', () => {
  it('same size distribution for value and bluffs (no size tell)', () => {
    // solver-like baseline that sizes by strength: value big, bluffs small
    const value = bendFreqs('maniac', FIRST, FIRST_SZ, [0.1, 0, 0.2, 0.7, 0], { s: 0.92, street: 3, scare: 0.3 });
    const bluff = bendFreqs('maniac', FIRST, FIRST_SZ, [0.6, 0.4, 0, 0, 0], { s: 0.1, street: 3, scare: 0.3 });
    const dv = sizeDist(value, FIRST), db = sizeDist(bluff, FIRST);
    for (let i = 1; i < FIRST.length; i++) expect(Math.abs(dv[i] - db[i])).toBeLessThan(0.1);
    // a polarized mix: 75% the main size, 125% and all-in too, not always the biggest
    expect(dv[2]).toBeGreaterThan(dv[3]);
    expect(dv[3]).toBeGreaterThan(0.1);
    // facing a bet: raise sizes the same for a value raise and a bluff raise
    const rv = bendFreqs('maniac', FACING, [0, 0, 2500, 6000], [0, 0.3, 0.7, 0], { s: 0.9, street: 2 });
    const rb = bendFreqs('maniac', FACING, [0, 0, 2500, 6000], [1, 0, 0, 0], { s: 0.35, street: 2 });
    const sv = sizeDist(rv, FACING), sb = sizeDist(rb, FACING);
    expect(Math.abs(sv[2] - sb[2])).toBeLessThan(0.1);
  });
  it('river: about half of its bets are bluffs (GTO-like baseline ~1/3)', () => {
    for (const sc of [0.2, 0.5]) {
      let bl = 0, all = 0, blG = 0, allG = 0;
      for (let i = 0; i < 1000; i++) {
        const s = (i + 0.5) / 1000;
        const base = s >= 0.78 ? [0.15, 0, 0.35, 0.5, 0] : s >= 0.45 ? [0.85, 0.15, 0, 0, 0] : [0.7, 0, 0.1, 0.2, 0];
        const f = bendFreqs('maniac', FIRST, FIRST_SZ, base, { s, street: 3, scare: sc });
        // bets at the big sizes (75% and up)
        const a = f[2] + f[3] + f[4], ag = base[2] + base[3] + base[4];
        all += a; allG += ag;
        if (s < 0.45) { bl += a; blG += ag; }
      }
      expect(bl / all, `scare ${sc}`).toBeGreaterThanOrEqual(0.4);
      expect(bl / all, `scare ${sc}`).toBeLessThanOrEqual(0.6);
      expect(bl / all).toBeGreaterThan(blG / allG);
    }
  });
  it('barrels scare cards more than blanks; bluffs with no-showdown hands, not weak showdown hands', () => {
    const turn = (s: number, scare: number) => aggrOf(bendFreqs('maniac', FIRST, FIRST_SZ, [1, 0, 0, 0, 0], { s, street: 2, scare }), FIRST);
    expect(turn(0.1, 0.9)).toBeGreaterThan(turn(0.1, 0) + 0.2);
    expect(turn(0.38, 0.4)).toBeGreaterThan(turn(0.1, 0.4)); // draws before air
    const river = (s: number) => aggrOf(bendFreqs('maniac', FIRST, FIRST_SZ, [1, 0, 0, 0, 0], { s, street: 3, scare: 0.4 }), FIRST);
    expect(river(0.05)).toBeGreaterThan(river(0.35) + 0.15);
  });
  it('board scare: blank vs overcard / flush card', () => {
    expect(boardScare(parseCards('9c 7d 2h 3s'))).toBeLessThan(0.2);
    expect(boardScare(parseCards('9c 7d 2h As'))).toBeGreaterThan(0.5);
    expect(boardScare(parseCards('9c 7c 2h 4c'))).toBeGreaterThan(0.35);
  });
  it('the all-in is left out of the size mix when it is a huge overbet', () => {
    const f = bendFreqs('maniac', FIRST, [0, 330, 750, 1250, 9000], [0, 0, 1, 0, 0], { s: 0.9, street: 1 });
    expect(f[4]).toBe(0);
  });
  it('river nuts guard still holds for maniac and expert', () => {
    for (const p of ['maniac', 'expert'] as const) {
      const f = bendFreqs(p, FACING, FACING_SZ, [0, 1, 0, 0], { s: 1, street: 3, scare: 0.3, exp: { ...NEUTRAL_VIEW, gear: 3 } });
      expect(f[0]).toBe(0);
      expect(aggrOf(f, FACING)).toBeGreaterThanOrEqual(0.9);
      const g = bendFreqs(p, FIRST, FIRST_SZ, [1, 0, 0, 0, 0], { s: 1, street: 3, scare: 0.3, exp: { ...NEUTRAL_VIEW, gear: 3 } });
      expect(aggrOf(g, FIRST)).toBeGreaterThanOrEqual(0.85);
    }
  });
  it('canonical bets: the policy size is replaced by one fixed set (value and bluff alike)', () => {
    const h = new Hand({ stacks: [10000, 10000], button: 0, sb: 50, bb: 100, ante: 0, rng: makeRng(2) });
    h.act({ type: 'call' }); h.act({ type: 'check' });
    const mk = (to: number): Advice => ({ source: 'heuristic', kind: 'other', handClass: 0, note: '', options: [{ key: 'check', label: 'Check', action: { type: 'check' }, freq: 0.5 }, { key: 'bet', label: 'Bet', action: { type: 'bet', to }, freq: 0.5 }] });
    const a = canonicalBets(mk(100), h, h.toAct), b = canonicalBets(mk(140), h, h.toAct);
    expect(a.options.map(o => o.action.to)).toEqual(b.options.map(o => o.action.to));
  });
});

/** A finished hand where seat 1 (the opponent) faces a bet on the flop and folds or calls. */
function handWith(oppFolds: boolean, seed: number): Hand {
  const h = new Hand({ stacks: [10000, 10000], button: 0, sb: 50, bb: 100, ante: 0, rng: makeRng(seed) });
  // heads-up: button = SB acts first preflop
  h.act({ type: 'call' }); h.act({ type: 'check' });
  // flop: BB (seat 1) acts first postflop and checks, seat 0 bets, seat 1 folds / calls
  h.act({ type: 'check' }); h.act({ type: 'bet', to: 150 });
  if (oppFolds) h.act({ type: 'fold' });
  else { h.act({ type: 'call' }); while (!h.finished) h.act({ type: 'check' }); }
  return h;
}

function readOn(oppFolds: boolean, hands: number): ExpertState {
  const st = newExpertState(makeRng(1));
  for (let i = 0; i < hands; i++) expertObserve(st, handWith(oppFolds, i + 1), 0, ['me', 'opp'], makeRng(i));
  return st;
}

/** expert view in a fresh spot vs that opponent (flop, checked to the expert). */
function viewVs(st: ExpertState): ExpertView {
  const h = new Hand({ stacks: [10000, 10000], button: 0, sb: 50, bb: 100, ante: 0, rng: makeRng(5) });
  h.act({ type: 'call' }); h.act({ type: 'check' }); h.act({ type: 'check' });
  return { ...expertView(st, h, 0, ['me', 'opp']), gear: 0 };
}

describe('expert', () => {
  it('learns opponent tendencies (shrunk by sample size)', () => {
    const folder = viewVs(readOn(true, 60)), station = viewVs(readOn(false, 60));
    expect(folder.fold).toBeGreaterThan(0.2);
    expect(station.fold).toBeLessThan(-0.2);
    expect(Math.abs(viewVs(readOn(true, 3)).fold)).toBeLessThan(folder.fold / 2); // few hands: close to the population
  });
  it('bluffs more vs over-folders, less vs calling stations; value-bets thinner vs stations', () => {
    const folder = viewVs(readOn(true, 60)), station = viewVs(readOn(false, 60));
    const gto = [0.7, 0.1, 0.2, 0, 0];
    const bluff = (v: ExpertView) => aggrOf(bendFreqs('expert', FIRST, FIRST_SZ, gto, { s: 0.15, street: 2, scare: 0.4, exp: v }), FIRST);
    expect(bluff(folder)).toBeGreaterThan(bluff(NEUTRAL_VIEW) + 0.05);
    expect(bluff(station)).toBeLessThan(bluff(NEUTRAL_VIEW) - 0.05);
    const thin = (v: ExpertView) => aggrOf(bendFreqs('expert', FIRST, FIRST_SZ, [0.8, 0.2, 0, 0, 0], { s: 0.6, street: 3, scare: 0.2, exp: v }), FIRST);
    expect(thin(station)).toBeGreaterThan(thin(NEUTRAL_VIEW) + 0.1);
    // sizes follow the read, never the hand
    const dv = sizeDist(bendFreqs('expert', FIRST, FIRST_SZ, [0.1, 0, 0.3, 0.6, 0], { s: 0.9, street: 2, exp: station }), FIRST);
    const db = sizeDist(bendFreqs('expert', FIRST, FIRST_SZ, [0.5, 0.5, 0, 0, 0], { s: 0.1, street: 2, exp: station }), FIRST);
    for (let i = 1; i < 5; i++) expect(Math.abs(dv[i] - db[i])).toBeLessThan(0.1);
    // bigger sizes vs stations than vs folders
    const dfold = sizeDist(bendFreqs('expert', FIRST, FIRST_SZ, [0.1, 0, 0.3, 0.6, 0], { s: 0.9, street: 2, exp: folder }), FIRST);
    expect(dv[3]).toBeGreaterThan(dfold[3]);
  });
  it('bluff-catches more vs aggressive players, folds more under ICM pressure', () => {
    const facing = [0.5, 0.5, 0, 0];
    const call = (v: ExpertView) => bendFreqs('expert', FACING, FACING_SZ, facing, { s: 0.55, street: 3, exp: v })[1];
    expect(call({ ...NEUTRAL_VIEW, aggr: 0.15 })).toBeGreaterThan(call(NEUTRAL_VIEW) + 0.1);
    expect(call({ ...NEUTRAL_VIEW, icm: -0.6 })).toBeLessThan(call(NEUTRAL_VIEW) - 0.1);
  });
  it('switches gears over a seeded run and keeps reads across simulate calls', () => {
    const states: Record<number, ExpertState> = {};
    simulateCash(['gto', 'expert', 'nit', 'station', 'maniac', 'gto'], 150, 100, makeRng(7), undefined, states);
    const st = states[1];
    expect(st.hands).toBe(150);
    expect(st.switches).toBeGreaterThanOrEqual(4);
    expect(Object.keys(st.opp).length).toBe(5);
    simulateCash(['gto', 'expert', 'nit', 'station', 'maniac', 'gto'], 20, 100, makeRng(8), undefined, states);
    expect(states[1].hands).toBe(170);
  }, 120_000);
  it('preflop: steals wider vs a tight table, tighter in the tight gear', () => {
    const h = new Hand({ stacks: new Array(6).fill(10000), button: 0, sb: 50, bb: 100, ante: 0, rng: makeRng(3) });
    // folded to the cutoff-ish seat: compare the class the expert plays as
    let asked = -1;
    const gtoFor = (c: number): Advice => { asked = c; return { source: 'solver', kind: 'rfi', handClass: c, note: '', options: [{ key: 'fold', label: 'Fold', action: { type: 'fold' }, freq: 1 }] }; };
    const hc = classOf(parseCard('9h'), parseCard('6d'));
    expertPreflop(h, h.toAct, hc, { ...NEUTRAL_VIEW, loose: -0.12 }, gtoFor);
    const wide = asked;
    expertPreflop(h, h.toAct, hc, { ...NEUTRAL_VIEW, gear: 1 }, gtoFor);
    const tight = asked;
    // the class played: stronger (lower strength percentile) when stealing, weaker in the tight gear
    expect(STRENGTH_PCT[wide]).toBeLessThan(STRENGTH_PCT[hc]);
    expect(STRENGTH_PCT[tight]).toBeGreaterThan(STRENGTH_PCT[hc]);
  });
  it('state is plain JSON (PvP snapshots) and survives a round trip', () => {
    const st = readOn(true, 10);
    const back = reviveExpertState(JSON.parse(JSON.stringify(st)), makeRng(1));
    expect(back).toEqual(st);
    expect(reviveExpertState({ junk: 1 }, makeRng(1)).v).toBe(1);
  });
  it('PvP: expert is in the bot pool and acts with its state', () => {
    expect(BOT_PROFILES).toContain('expert');
    const h = new Hand({ stacks: new Array(4).fill(20000), button: 0, sb: 50, bb: 100, ante: 0, rng: makeRng(11) });
    const st = newExpertState(makeRng(2));
    let guard = 0;
    while (!h.finished && guard++ < 60) {
      const a = botAction(h, h.toAct, 'expert', (n: number) => Math.floor(makeRng(guard)() * n), { state: st, keys: ['a', 'b', 'c', 'd'] });
      h.act(a);
    }
    expect(h.finished).toBe(true);
    expertObserve(st, h, 1, ['a', 'b', 'c', 'd'], makeRng(1));
    expect(st.hands).toBe(1);
  });
  it('tournament: expert is in the hidden pool', () => {
    expect(TOUR_BOT_POOL).toContain('expert');
    const seen = new Set(Array.from({ length: 40 }, (_, i) => pickTourProfiles(6, 'random', makeRng(i + 1))).flat());
    expect(seen.has('expert')).toBe(true);
  });
});
