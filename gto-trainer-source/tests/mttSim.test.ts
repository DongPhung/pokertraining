import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/engine/cards';
import { Mtt } from '../src/engine/mtt';
import { MttRunner, SIM_DEFAULT_HAND_MS } from '../src/sim/mttSim';

/** every player placed once; place = 1 + number of players strictly better (ties share the best place) */
function checkFinished(m: Mtt) {
  expect(m.isOver()).toBe(true);
  expect(m.players.every(p => p.place !== null)).toBe(true);
  const places = m.players.map(p => p.place!);
  expect(places.filter(p => p === 1).length).toBe(1);
  for (const p of places) {
    expect(p).toBeGreaterThanOrEqual(1);
    expect(p).toBeLessThanOrEqual(100);
    expect(places.filter(x => x < p).length).toBe(p - 1);
  }
  expect(Math.max(...places)).toBe(100 - (places.filter(p => p === Math.max(...places)).length - 1));
  const w = m.players.find(p => p.place === 1)!;
  expect(w.stack).toBe(m.totalChips());
  expect(m.players.reduce((a, p) => a + p.stack, 0)).toBe(m.totalChips());
  expect(m.players.reduce((a, p) => a + p.prize, 0)).toBeCloseTo(m.prizePool, 6);
  for (const p of m.players) if (p.place! > 15) expect(p.prize).toBe(0);
}

function aliveChips(m: Mtt): number {
  return m.alive().reduce((a, p) => a + p.stack, 0);
}

describe('MTT simulated tables', () => {
  it('an all-bot tournament runs to the end with every invariant', () => {
    const r = new MttRunner({ rng: makeRng(11), heroAuto: true });
    const m = r.mtt;
    let events = 0;
    while (!m.isOver()) {
      const res = r.fastForwardStep(60);
      events += res.events.length;
      // chips conserved at every step (busts waiting in a hand-for-hand round hold 0 chips)
      const chips = m.isOver() ? m.totalChips() : aliveChips(m);
      expect(chips).toBe(m.totalChips());
    }
    expect(events).toBeGreaterThan(100);
    checkFinished(m);
    expect(r.endAtMs).not.toBeNull();
    expect(r.itmAtMs!).toBeLessThan(r.endAtMs!);
  });

  it('paced play (tick) also finishes, hero table included when heroAuto', () => {
    const r = new MttRunner({ rng: makeRng(12), heroAuto: true });
    let guard = 0;
    while (!r.mtt.isOver() && guard++ < 5000) r.tick(5000);
    checkFinished(r.mtt);
  });

  it('speed: average ms per simulated hand', () => {
    const r = new MttRunner({ rng: makeRng(21), heroAuto: true });
    const t0 = performance.now();
    r.runToEnd();
    const ms = performance.now() - t0;
    const per = ms / r.simHands;
    console.log(`[mttSim] ${r.simHands} hands in ${ms.toFixed(0)} ms = ${per.toFixed(3)} ms/hand`);
    expect(r.simHands).toBeGreaterThan(500);
    expect(per).toBeLessThan(15);
  });

  it('bust order by type: maniac / station bust earlier than gto / expert', () => {
    const sum: Record<string, { n: number; place: number; itm: number }> = {};
    for (let s = 0; s < 30; s++) {
      const r = new MttRunner({ rng: makeRng(1000 + s), heroAuto: true });
      r.runToEnd();
      r.profiles.forEach((p, i) => {
        const a = (sum[p] ??= { n: 0, place: 0, itm: 0 });
        a.n++; a.place += r.mtt.players[i].place!; if (r.mtt.players[i].place! <= 15) a.itm++;
      });
    }
    const pool = (names: string[]) => {
      const n = names.reduce((a, k) => a + sum[k].n, 0);
      return { place: names.reduce((a, k) => a + sum[k].place, 0) / n, itm: names.reduce((a, k) => a + sum[k].itm, 0) / n };
    };
    const good = pool(['gto', 'expert']), bad = pool(['maniac', 'station']);
    const line = Object.entries(sum).map(([k, a]) => `${k}: place ${(a.place / a.n).toFixed(1)} ITM ${((100 * a.itm) / a.n).toFixed(1)}%`).join(' | ');
    console.log(`[mttSim] ${line}`);
    expect(bad.place).toBeGreaterThan(good.place + 4);
    expect(good.itm).toBeGreaterThan(bad.itm * 1.2);
    for (const k of ['maniac', 'station']) expect(sum[k].place / sum[k].n).toBeGreaterThan(Math.max(sum.gto.place / sum.gto.n, sum.expert.place / sum.expert.n));
  }, 120000);

  it('pace: ~4–6 hands per simulated table in 2 minutes, hero table untouched', () => {
    const r = new MttRunner({ rng: makeRng(31) });
    const m = r.mtt;
    expect(r.handMs).toBe(SIM_DEFAULT_HAND_MS);
    const heroT = m.hero.table!;
    const before = new Map(m.tables.map(t => [t.id, t.handNo]));
    const evs = [];
    for (let i = 0; i < 120; i++) evs.push(...r.tick(1000));
    expect(m.clockMs).toBe(120000);
    expect(m.table(heroT)!.handNo).toBe(0);
    expect(m.table(heroT)!.hand).toBeNull();
    const deltas = m.tables.filter(t => t.id !== heroT && before.has(t.id)).map(t => t.handNo - before.get(t.id)!);
    expect(deltas.length).toBeGreaterThan(10);
    const avg = deltas.reduce((a, b) => a + b, 0) / deltas.length;
    console.log(`[mttSim] hands per sim table in 2 min: avg ${avg.toFixed(2)} min ${Math.min(...deltas)} max ${Math.max(...deltas)}`);
    expect(avg).toBeGreaterThanOrEqual(4);
    expect(avg).toBeLessThanOrEqual(6);
    for (const d of deltas) { expect(d).toBeGreaterThanOrEqual(3); expect(d).toBeLessThanOrEqual(7); }
    expect(evs.some(e => e.type === 'level')).toBe(true); // level 2 started at 2:00
    expect(aliveChips(m)).toBe(m.totalChips());
    // tables are not in lockstep: hand counts are not all equal to the same value at the same instant is weak; check pace jitter exists
    expect(new Set(deltas).size).toBeGreaterThan(1);
  });

  it('pace follows the hero hand duration moving average, clamped to 15–60 s', () => {
    const r = new MttRunner({ rng: makeRng(32) });
    r.recordHeroHandDuration(5000);
    expect(r.handMs).toBe(15000);
    for (let i = 0; i < 12; i++) r.recordHeroHandDuration(200000);
    expect(r.handMs).toBe(60000);
    for (let i = 0; i < 10; i++) r.recordHeroHandDuration(30000);
    expect(r.handMs).toBe(30000);
  });

  it('hand-for-hand: one hand per table per round, sim tables wait for the hero table, then finish promptly', () => {
    let found = false;
    for (let seed = 1; seed < 80 && !found; seed++) {
      const a = new MttRunner({ rng: makeRng(5000 + seed), heroAuto: true });
      const m = a.mtt;
      while (!m.isOver() && !m.h4h) a.fastForwardStep(1);
      if (m.isOver() || m.hero.place !== null || m.hero.table === null) continue;
      found = true;
      // hand the live tournament (hero alive, bubble) to a real-time runner
      const r = new MttRunner({ mtt: m, profiles: a.profiles, rng: makeRng(9) });
      const heroT = m.hero.table;
      const simIds = m.tables.filter(t => t.id !== heroT).map(t => t.id);
      const hn = new Map(m.tables.map(t => [t.id, t.handNo]));
      const round0 = m.h4hRound;
      for (let i = 0; i < 20; i++) r.tick(30000); // 10 minutes; the hero table never plays
      expect(m.table(heroT)!.handNo).toBe(hn.get(heroT));
      if (m.h4hRound === round0 && m.h4h) {
        for (const id of simIds) { const t = m.table(id); if (t) expect(t.handNo - hn.get(id)!).toBeLessThanOrEqual(1); }
      }
      // the hero's table plays its hand (here by the same bots); the others follow quickly
      const sim0 = new Map(m.tables.map(t => [t.id, t.handNo]));
      if (m.table(heroT) && m.canStartHand(heroT)) {
        r.playTable(heroT);
        r.tick(10000);
        let moved = 0;
        for (const t of m.tables) if (t.id !== heroT && sim0.has(t.id) && t.handNo > sim0.get(t.id)!) moved++;
        const others = m.tables.filter(t => t.id !== heroT && sim0.has(t.id)).length;
        if (m.h4h || others > 0) expect(moved).toBeGreaterThanOrEqual(Math.min(others, 1));
      }
      expect(aliveChips(m) + m.players.filter(p => p.place === null && p.stack === 0).length).toBe(m.totalChips());
    }
    expect(found).toBe(true);
  }, 120000);

  it('hand-for-hand: once the hero table has played the round, the other tables finish it within ~3 s', () => {
    let checked = 0;
    for (let seed = 1; seed < 120 && checked < 3; seed++) {
      const a = new MttRunner({ rng: makeRng(7000 + seed), heroAuto: true });
      const m = a.mtt;
      while (!m.isOver() && !m.h4h) a.fastForwardStep(1);
      if (m.isOver() || m.hero.place !== null || m.hero.table === null) continue;
      const heroT = m.hero.table;
      if (!m.canStartHand(heroT)) continue;
      const r = new MttRunner({ mtt: m, profiles: a.profiles, rng: makeRng(11) });
      const round0 = m.h4hRound;
      r.playTable(heroT); // the hero's hand of this round, played first
      if (!m.h4h || m.h4hRound !== round0) continue; // round already over (e.g. the other tables had played)
      expect(m.isWaiting(heroT)).toBe(true);
      r.tick(3500);
      expect(m.h4hRound > round0 || !m.h4h).toBe(true);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  }, 120000);

  it('after the hero busts, every table (the hero\'s old one too) is simulated and the rest runs to the end', () => {
    const a = new MttRunner({ rng: makeRng(41), heroAuto: true });
    const m = a.mtt;
    while (!m.isOver() && m.hero.place === null) a.fastForwardStep(1);
    if (m.isOver()) return; // hero won: nothing to check
    const r = new MttRunner({ mtt: m, profiles: a.profiles, rng: makeRng(42) });
    expect(() => new MttRunner({ rng: makeRng(1) }).fastForwardStep(10)).toThrow();
    r.tick(60000);
    expect(r.simHands).toBeGreaterThan(0);
    r.runToEnd();
    checkFinished(m);
  });
});
