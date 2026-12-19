import { describe, it, expect, beforeEach } from 'vitest';
import { makeRng } from '../src/engine/cards';
import { MTT_PAYOUTS } from '../src/engine/mtt';
import { playSimHand } from '../src/sim/mttSim';
import { MttSession, MTT_BOT_NAMES, MTT_SAVE_KEY, mttNames, recordMttHand } from '../src/trainer/mttSession';
import { loadHistory, loadStats, loadMttRecent, type HandRecord } from '../src/trainer/records';

const store = new Map<string, string>();
const stub = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
  key: () => null,
  length: 0,
} as Storage;

beforeEach(() => {
  store.clear();
  (globalThis as unknown as { localStorage: Storage }).localStorage = stub;
});

/** Play the hero's hand with the fast bot (every seat GTO-ish) and finish it. */
function playHeroHand(s: MttSession, rng: () => number) {
  const cur = s.startHeroHand();
  playSimHand(cur.hand, () => 'gto', rng);
  return { cur, events: s.finishHeroHand(20000) };
}

/** Drive the session like the UI: hero hands when possible, otherwise tick the clock. */
function drive(s: MttSession, rng: () => number, onHand: (cur: ReturnType<MttSession['startHeroHand']>) => void, maxHands = 400) {
  let guard = 0;
  while (!s.heroDone() && !s.mtt.isOver() && s.heroHands < maxHands && guard++ < 20000) {
    if (s.canStartHeroHand()) {
      const { cur } = playHeroHand(s, rng);
      onHand(cur);
      s.tick(5000);
    } else s.tick(3000);
  }
}

describe('MTT session (hero side of the 100-player tournament)', () => {
  it('has 99 distinct neutral bot names', () => {
    expect(MTT_BOT_NAMES.length).toBe(99);
    expect(new Set(MTT_BOT_NAMES).size).toBe(99);
    const n = mttNames(makeRng(3));
    expect(n.length).toBe(100);
    expect(n[0]).toBe('Bạn');
    expect(new Set(n).size).toBe(100);
    for (const bad of ['nit', 'fish', 'shark', 'station', 'maniac', 'gto', 'rock']) expect(MTT_BOT_NAMES.some(x => x.toLowerCase().includes(bad))).toBe(false);
  });

  it('maps hand seats to players / profiles across table moves; field excludes the hero table; context fields', () => {
    const rng = makeRng(7);
    const s = MttSession.create({ rng });
    const tables = new Set<number>();
    let checked = 0;
    let guard = 0;
    while (!s.heroDone() && !s.mtt.isOver() && guard++ < 20000 && s.heroHands < 400) {
      if (!s.canStartHeroHand()) { s.tick(3000); continue; }
      const m = s.mtt;
      const aliveBefore = m.aliveCount();
      const rankBefore = m.rankOf(0);
      const cur = s.startHeroHand();
      const t = m.table(cur.tableId)!;
      tables.add(t.id);
      // seat → player → profile / name / key
      expect(cur.seatMap).toEqual(t.seatMap);
      expect(cur.seatMap[cur.heroSeat]).toBe(0);
      cur.seatMap.forEach((pid, seat) => {
        expect(cur.names[seat]).toBe(m.players[pid].name);
        expect(cur.keys[seat]).toBe(String(pid));
        expect(cur.profiles[seat]).toBe(pid === 0 ? 'gto' : s.profiles[pid]);
        expect(s.seatProfile(seat)).toBe(cur.profiles[seat]);
        expect(m.players[pid].table).toBe(t.id);
      });
      // hero at the bottom, slots follow the physical seats, empty seats are the remaining slots
      expect(cur.slots[cur.heroSeat]).toBe(0);
      expect(new Set([...cur.slots, ...cur.emptySlots]).size).toBe(m.seats);
      expect(cur.slots.length + cur.emptySlots.length).toBe(m.seats);
      // field = every alive stack outside the hero's table; together with the table: all chips (minus pending h4h busts = 0)
      const outside = m.players.filter(p => p.place === null && p.table !== t.id && p.stack > 0);
      expect(cur.field.length).toBe(outside.length);
      const tableChips = cur.hand.startStacks.reduce((a, b) => a + b, 0);
      expect(cur.field.reduce((a, b) => a + b, 0) + tableChips).toBe(m.totalChips());
      // payouts: what is still to be paid in the whole tournament (not sliced to the table)
      expect(cur.payouts).toEqual(MTT_PAYOUTS.slice(0, aliveBefore));
      const ctx = s.advisorCtx(rng);
      expect(ctx.field).toBe(cur.field);
      expect(ctx.payouts).toBe(cur.payouts);
      expect(ctx.profiles).toBe(cur.profiles);
      expect(ctx.hero).toBe(cur.heroSeat);
      // recorded context
      expect(cur.ctx).toMatchObject({ level: m.level + 1, sb: cur.hand.sb, bb: cur.hand.bb, ante: cur.hand.ante, table: t.id, seat: m.hero.seat, alive: aliveBefore, rank: rankBefore, inMoney: m.itm, handForHand: m.h4h });
      expect(cur.ctx.avgStack).toBe(Math.round(m.totalChips() / aliveBefore));
      checked++;
      playSimHand(cur.hand, () => 'gto', rng);
      s.finishHeroHand(18000);
      s.tick(5000);
    }
    expect(checked).toBeGreaterThan(20);
    // with this seed the hero changes table at least once (break / balance / redraw)
    expect(tables.size).toBeGreaterThan(1);
  }, 60000);

  it('remaining payouts shrink with the field (small tournament)', () => {
    // the hero must survive below 15 left for the check to bite: try seeds until one does
    const seen = new Set<number>();
    for (let seed = 5; seed < 40 && ![...seen].some(n => n < 15); seed++) {
      const rng = makeRng(seed);
      const s = MttSession.create({ rng, config: { entries: 24 } });
      drive(s, rng, cur => {
        expect(cur.payouts).toEqual(MTT_PAYOUTS.slice(0, cur.ctx.alive));
        seen.add(cur.payouts.length);
      });
    }
    expect([...seen].some(n => n < 15)).toBe(true);
  }, 30000);

  it('counts the bots dealt in at the hero table (reveal list)', () => {
    const rng = makeRng(9);
    const s = MttSession.create({ rng });
    const count: Record<number, number> = {};
    drive(s, rng, cur => { for (const pid of cur.seatMap) if (pid) count[pid] = (count[pid] ?? 0) + 1; }, 60);
    const list = s.revealList();
    expect(list.length).toBe(Object.keys(count).length);
    for (const x of list) {
      expect(x.hands).toBe(count[x.pid]);
      expect(x.profile).toBe(s.profiles[x.pid]);
      expect(x.name).toBe(s.mtt.players[x.pid].name);
    }
    for (let i = 1; i < list.length; i++) expect(list[i - 1].hands).toBeGreaterThanOrEqual(list[i].hands);
  }, 30000);

  it('expert reads are kept by player id', () => {
    const rng = makeRng(13);
    const s = MttSession.create({ rng });
    drive(s, rng, () => { /* */ }, 40);
    const experts = s.profiles.map((p, pid) => (p === 'expert' ? pid : -1)).filter(x => x > 0);
    const met = experts.filter(pid => s.seen[pid]);
    for (const pid of Object.keys(s.experts).map(Number)) expect(s.profiles[pid]).toBe('expert');
    for (const pid of met) expect(s.experts[pid]?.hands).toBe(s.seen[pid]);
  }, 30000);

  it('saves between hands and restores the same tournament mid-way', () => {
    const rng = makeRng(21);
    const s = MttSession.create({ rng });
    drive(s, rng, () => { /* */ }, 25);
    s.stats = { graded: 7, good: 5, mistakes: 2, evLoss: 1.25 };
    // not while a hand runs
    if (s.canStartHeroHand()) {
      const cur = s.startHeroHand();
      expect(s.save()).toBe(false);
      playSimHand(cur.hand, () => 'gto', rng);
      s.finishHeroHand(20000);
    }
    expect(s.save()).toBe(true);
    const raw = store.get(MTT_SAVE_KEY)!;
    expect(raw).toBeTruthy();
    const r = MttSession.restore(makeRng(99))!;
    expect(r).not.toBeNull();
    expect(r.mtt.toJSON()).toEqual(s.mtt.toJSON());
    expect(r.profiles).toEqual(s.profiles);
    expect(r.seen).toEqual(s.seen);
    expect(r.experts).toEqual(s.experts);
    expect(r.heroHands).toBe(s.heroHands);
    expect(r.stats).toEqual(s.stats);
    expect(r.runner.handMs).toBe(s.runner.handMs);
    expect(r.runner.paceState()).toEqual(s.runner.paceState());
    expect(r.mtt.clockMs).toBe(s.mtt.clockMs);
    expect(r.mtt.level).toBe(s.mtt.level);
    // and the restored tournament goes on
    const before = r.heroHands;
    drive(r, makeRng(5), () => { /* */ }, before + 5);
    expect(r.heroHands > before || r.heroDone()).toBe(true);
  }, 30000);

  it('clears the save at the end of the tournament (fast-forward after the hero is out)', () => {
    const rng = makeRng(31);
    const s = MttSession.create({ rng });
    // the hero folds everything until blinded out
    let guard = 0;
    while (!s.heroDone() && guard++ < 50000) {
      if (s.canStartHeroHand()) {
        const cur = s.startHeroHand();
        const h = cur.hand;
        while (!h.finished) {
          if (h.toAct === cur.heroSeat) { const L = h.legal(); h.act(L.canCheck ? { type: 'check' } : { type: 'fold' }); }
          else playOne(h, rng);
        }
        s.finishHeroHand(20000);
        s.save();
      } else s.tick(4000);
    }
    expect(s.heroDone()).toBe(true);
    expect(s.save()).toBe(true); // busted but not over: still saved (the result screen comes back)
    expect(store.has(MTT_SAVE_KEY)).toBe(true);
    let done = false;
    for (let i = 0; i < 200 && !done; i++) done = s.fastForwardStep(150).done;
    expect(done).toBe(true);
    expect(s.mtt.isOver()).toBe(true);
    expect(store.has(MTT_SAVE_KEY)).toBe(false);
    expect(MttSession.load()).toBeNull();
    expect(s.save()).toBe(false);
    expect(s.standings(15).length).toBeGreaterThanOrEqual(15);
    expect(s.standings(1)[0].place).toBe(1);
  }, 60000);

  it('recorded MTT hands never go to the history or the stats', () => {
    const rec = {
      id: 1, game: 'tour', ts: 1, handNo: 1, level: 1, sb: 500, bb: 1000, ante: 1000, stacks: [200000, 200000], button: 0,
      deck: Array.from({ length: 52 }, (_, i) => i), actions: [{ seat: 1, type: 'fold' }], names: ['Bạn', 'Akira'], slots: [0, 3], ghosts: [],
      heroSeat: 0, heroNet: 1500, resultText: '', feedback: [],
    } as HandRecord;
    recordMttHand(rec, { level: 1, sb: 500, bb: 1000, ante: 1000, table: 3, seat: 2, alive: 100, rank: 50, avgStack: 200000, inMoney: false, handForHand: false, ts: 1 });
    expect(loadMttRecent().length).toBe(1);
    expect(loadMttRecent()[0].mtt.table).toBe(3);
    expect(loadHistory()).toEqual([]);
    expect(loadStats()).toEqual({});
  });
});

/** one fast-bot decision at the hand's current seat */
function playOne(h: import('../src/engine/game').Hand, rng: () => number) {
  const seat = h.toAct;
  // reuse the simulator's bot through a one-step hand clone is overkill: just call / check / fold by a coin
  const L = h.legal();
  const x = rng();
  if (L.canCheck) h.act({ type: 'check' });
  else if (x < 0.55) h.act({ type: 'fold' });
  else h.act({ type: 'call' });
  void seat;
}
