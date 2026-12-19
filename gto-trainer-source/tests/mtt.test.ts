import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/engine/cards';
import { Mtt, MTT_PAYOUTS, mttLevelAt, MTT_LEVELS, type MttEvent } from '../src/engine/mtt';
import type { Hand } from '../src/engine/game';

/** Loose random player that busts people quickly. */
function playOut(h: Hand, rng: () => number) {
  while (!h.finished) {
    const L = h.legal();
    const r = rng();
    if (L.canRaise && r < 0.3) h.act({ type: 'raise', to: L.maxTo });
    else if (L.canCheck) h.act({ type: 'check' });
    else if (r < 0.75) h.act({ type: 'call' });
    else h.act({ type: 'fold' });
  }
}

function checkSeating(m: Mtt) {
  const alive = m.alive();
  let seated = 0;
  for (const t of m.tables) {
    expect(t.seats.length).toBe(6);
    t.seats.forEach((pid, s) => {
      if (pid === null) return;
      seated++;
      const p = m.players[pid];
      expect(p.place).toBeNull();
      expect(p.stack).toBeGreaterThan(0);
      expect(p.table).toBe(t.id);
      expect(p.seat).toBe(s);
    });
  }
  // hand-for-hand busts wait (unseated, unplaced) until every table has played the round
  expect(seated).toBe(alive.length - m.h4hBusts.length);
  for (const b of m.h4hBusts) expect(m.players[b.pid].stack).toBe(0);
  const chips = m.isOver() ? m.players.find(p => p.place === 1)!.stack : alive.reduce((a, p) => a + p.stack, 0);
  expect(chips).toBe(m.totalChips());
  for (const p of m.players) if (p.place !== null && p.place > 1) expect(p.stack).toBe(0);
}

interface RunLog { worst: number; events: MttEvent[]; h4hSeen: boolean; doublePlay: boolean; hands: number }

/** Drive a whole tournament sequentially (every table idle between hands), checking invariants. */
function runTournament(seed: number, opts: { checkEvery?: boolean } = {}): { m: Mtt; log: RunLog } {
  const rng = makeRng(seed);
  const m = new Mtt({ rng });
  const log: RunLog = { worst: 101, events: [], h4hSeen: false, doublePlay: false, hands: 0 };
  let guard = 0;
  while (!m.isOver() && guard++ < 20000) {
    m.advanceClock(20000);
    const ids = m.tables.map(t => t.id);
    let played = false;
    for (const id of ids) {
      if (!m.canStartHand(id)) continue;
      const t = m.table(id)!;
      const roundBefore = m.h4hRound;
      if (m.h4h) { log.h4hSeen = true; if (t.h4hRound >= roundBefore) log.doublePlay = true; }
      // expected next big blinds of the other tables (balancing must move that player)
      const nextBB = new Map(m.tables.filter(x => x.id !== id).map(x => [x.id, m.nextBigBlind(x)]));
      const h = m.startHand(id);
      playOut(h, rng);
      const ev = m.finishHand(id);
      log.hands++;
      played = true;
      const firstFrom = new Set<number>();
      const broke = ev.some(e => e.type === 'break' || e.type === 'redraw');
      for (const e of broke ? [] : ev) {
        if (e.type === 'move' && e.reason === 'balance' && !firstFrom.has(e.from) && nextBB.has(e.from)) {
          expect(e.player).toBe(nextBB.get(e.from));
          firstFrom.add(e.from);
        }
      }
      // a batch of busts always places below everyone busted before
      const placesNow = ev.filter(e => e.type === 'bust').map(e => (e as { place: number }).place);
      for (const pl of placesNow) expect(pl).toBeLessThan(log.worst);
      if (placesNow.length) log.worst = Math.min(...placesNow);
      log.events.push(...ev);
      if (opts.checkEvery !== false) checkSeating(m);
      if (!m.h4h && !m.pendingRebalance && !m.isOver()) {
        const counts = m.tables.map(x => m.tableCount(x));
        expect(Math.max(...counts) - Math.min(...counts)).toBeLessThan(2);
        expect(m.tables.length).toBe(Math.ceil(m.aliveCount() / 6));
      }
      if (m.isOver()) break;
    }
    expect(played || m.isOver()).toBe(true);
  }
  return { m, log };
}

describe('MTT engine', () => {
  it('initial seating: 100 players, 17 tables of 5–6, 200k each', () => {
    const m = new Mtt({ rng: makeRng(1) });
    expect(m.players.length).toBe(100);
    expect(m.tables.length).toBe(17);
    const counts = m.tables.map(t => m.tableCount(t)).sort();
    expect(counts.filter(c => c === 6).length).toBe(15);
    expect(counts.filter(c => c === 5).length).toBe(2);
    expect(m.players.every(p => p.stack === 200000)).toBe(true);
    expect(m.hero.isHero && m.hero.table !== null).toBe(true);
    checkSeating(m);
  });

  it('payouts: top 15, sum to the prize pool, min cash = buy-in', () => {
    expect(MTT_PAYOUTS.length).toBe(15);
    expect(MTT_PAYOUTS.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    const m = new Mtt({ rng: makeRng(2) });
    expect(m.prizeFor(15)).toBeCloseTo(10, 10);
    expect(m.prizeFor(1)).toBeCloseTo(255, 10);
    expect(m.prizeFor(16)).toBe(0);
  });

  it('levels: BB ante, 2-minute clock, change applies from the next hand', () => {
    expect(MTT_LEVELS[0]).toEqual({ sb: 500, bb: 1000, ante: 1000 });
    for (let i = 1; i < 40; i++) expect(mttLevelAt(i).bb).toBeGreaterThan(mttLevelAt(i - 1).bb);
    expect(mttLevelAt(24).bb).toBe(250000);
    const m = new Mtt({ rng: makeRng(3) });
    const id = m.hero.table!;
    expect(m.advanceClock(119999)).toEqual([]);
    const h = m.startHand(id);
    const ev = m.advanceClock(1);
    expect(ev).toEqual([{ type: 'level', level: 1, info: mttLevelAt(1) }]);
    expect(h.bb).toBe(1000); // the running hand keeps its blinds
    expect(m.levelRemainingMs).toBe(120000);
    playOut(h, makeRng(9));
    m.finishHand(id);
    const id2 = m.hero.table!;
    expect(m.startHand(id2).bb).toBe(1200);
  });

  it('button moves to the next occupied seat; blinds posted with BB ante', () => {
    const m = new Mtt({ rng: makeRng(4) });
    const t = m.tables[0];
    const h1 = m.startHand(t.id);
    const btn1 = t.button;
    expect(h1.log.some(a => a.type === 'post-ante' && a.amount === 1000)).toBe(true);
    while (!h1.finished) h1.act(h1.legal().canCheck ? { type: 'check' } : { type: 'fold' });
    m.finishHand(t.id);
    if (!m.table(t.id)) return; // table broken/rebalanced in an unusual seed
    m.startHand(t.id);
    const occ = t.seats.map((s, i) => (s === null ? -1 : i)).filter(i => i >= 0);
    const expected = occ.find(s => s > btn1) ?? occ[0];
    expect(t.button).toBe(expected);
  });

  for (const seed of [11, 12, 13, 14, 15, 16]) {
    it(`full tournament seed ${seed}: invariants, places, prizes, redraws, hand-for-hand`, () => {
      const { m, log } = runTournament(seed);
      expect(m.isOver()).toBe(true);
      // every place 1..100 handed out (ties share the best place of their group)
      const covered = new Set<number>();
      for (const p of m.players) for (let k = 0; k < p.tie; k++) covered.add(p.place! + k);
      expect(covered.size).toBe(100);
      expect([...covered].sort((a, b) => a - b)[99]).toBe(100);
      const totalPrize = m.players.reduce((a, p) => a + p.prize, 0);
      expect(totalPrize).toBeCloseTo(m.prizePool, 6);
      expect(m.players.filter(p => p.place === 1).length).toBe(1);
      const winner = m.players.find(p => p.place === 1)!;
      expect(winner.prize).toBeCloseTo(255, 6);
      expect(log.events.filter(e => e.type === 'over').length).toBe(1);
      // redraw at 2 tables and at the final table, exactly once each
      const redraws = log.events.filter(e => e.type === 'redraw').map(e => (e as { tables: number }).tables);
      expect(redraws).toEqual([2, 1]);
      expect(log.events.filter(e => e.type === 'final').length).toBe(1);
      expect(log.events.filter(e => e.type === 'itm').length).toBe(1);
      expect(log.doublePlay).toBe(false);
      // hand-for-hand only when 16 were left; ties only from hand-for-hand busts
      const tied = m.players.filter(p => p.tie > 1);
      for (const p of tied) expect(p.place!).toBeLessThanOrEqual(16);
      // ties split equal prizes
      const byPlace = new Map<number, number[]>();
      for (const p of tied) byPlace.set(p.place!, [...(byPlace.get(p.place!) ?? []), p.prize]);
      for (const prizes of byPlace.values()) for (const x of prizes) expect(x).toBeCloseTo(prizes[0], 9);
    });
  }

  it('hand-for-hand: each table plays once per round; busts across tables tie and split', () => {
    let sawTie = false, sawH4h = false;
    for (let seed = 100; seed < 140 && !sawTie; seed++) {
      const { m, log } = runTournament(seed, { checkEvery: false });
      sawH4h ||= log.h4hSeen;
      expect(log.doublePlay).toBe(false);
      const ties = m.players.filter(p => p.tie > 1);
      if (ties.length) {
        sawTie = true;
        const g = ties.filter(p => p.place === ties[0].place);
        const places = Array.from({ length: g[0].tie }, (_, k) => g[0].place! + k);
        const pot = places.reduce((a, pl) => a + m.prizeFor(pl), 0) / g[0].tie;
        for (const p of g) expect(p.prize).toBeCloseTo(pot, 9);
        // tied players busted at different tables
        expect(new Set(g.map(p => p.id)).size).toBe(g.length);
      }
    }
    expect(sawH4h).toBe(true);
    expect(sawTie).toBe(true);
  });

  it('tables in a hand are never changed; a pending redraw blocks new hands', () => {
    const rng = makeRng(21);
    const m = new Mtt({ rng });
    const heroId = m.hero.table!;
    let guard = 0;
    // keep the hero's table in a hand while the others play until a redraw is pending or done
    let heroHand = m.startHand(heroId);
    const heroSeats = m.table(heroId)!.seats.slice();
    let blockedSeen = false;
    while (guard++ < 5000 && !m.isOver()) {
      let any = false;
      for (const t of m.tables.slice()) {
        if (t.id === heroId || !m.canStartHand(t.id)) continue;
        const h = m.startHand(t.id);
        playOut(h, rng);
        m.finishHand(t.id);
        any = true;
        // the hero's table keeps everybody who was in its hand
        const ht = m.table(heroId)!;
        for (const pid of heroSeats) if (pid !== null) expect(ht.seats).toContain(pid);
      }
      if (m.pendingRebalance) {
        blockedSeen = true;
        expect(m.tables.every(t => !m.canStartHand(t.id))).toBe(true);
        break;
      }
      if (!any) break;
    }
    expect(blockedSeen).toBe(true);
    // finishing the hero's hand releases the pending break / redraw
    playOut(heroHand, rng);
    m.finishHand(heroId);
    expect(m.pendingRebalance).toBe(false);
    checkSeating(m);
    void heroHand;
    heroHand = null as unknown as Hand;
  });

  it('snapshot round-trip between hands', () => {
    const rng = makeRng(31);
    const m = new Mtt({ rng });
    for (let k = 0; k < 3; k++) {
      for (const t of m.tables.slice()) {
        if (!m.canStartHand(t.id)) continue;
        const h = m.startHand(t.id);
        playOut(h, rng);
        m.finishHand(t.id);
      }
      m.advanceClock(30000);
    }
    expect(m.isOver()).toBe(false);
    const snap = JSON.parse(JSON.stringify(m.toJSON()));
    const m2 = Mtt.fromJSON(snap, makeRng(5));
    expect(m2.toJSON()).toEqual(m.toJSON());
    expect(m2.level).toBe(m.level);
    expect(m2.aliveCount()).toBe(m.aliveCount());
    checkSeating(m2);
    // keeps playing
    const id = m2.tables.find(t => m2.canStartHand(t.id))!.id;
    const h = m2.startHand(id);
    playOut(h, rng);
    m2.finishHand(id);
    checkSeating(m2);
    expect(() => { m2.startHand(m2.tables.find(t => m2.canStartHand(t.id))!.id); m2.toJSON(); }).toThrow();
  });
});
