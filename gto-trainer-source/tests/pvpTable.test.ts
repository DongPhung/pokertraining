import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/engine/cards';
import {
  PvpTable, PVP_STACK, ACTION_MS, RECONNECT_MS, NEXT_HAND_MS, SHOWDOWN_HAND_MS, type TableView,
} from '../src/pvp/table';

const T0 = 1_000_000;
const seeded = (seed: number) => { const r = makeRng(seed); return (n: number) => Math.floor(r() * n); };

function table(players: number, seed = 1): PvpTable {
  const t = new PvpTable({ now: T0, randInt: seeded(seed) });
  for (let i = 0; i < players; i++) expect(t.join(`p${i}`, `Người ${i}`, undefined, T0).ok).toBe(true);
  return t;
}
const actorId = (t: PvpTable) => t.seats[t.handSeats[t.hand!.toAct]]!.id;

/** Each view may only show the viewer's own cards, plus cards shown at showdown after the hand. */
function assertNoLeak(t: PvpTable, v: TableView, viewer: string) {
  const me = t.player(viewer);
  expect(Object.keys(v)).not.toContain('deck');
  v.seats.forEach((s, seat) => {
    if (!s?.cards) return;
    if (me && seat === me.seat) return;
    expect(v.phase).toBe('between');
    expect(v.lastResult!.shown[seat]).toEqual(s.cards);
  });
}

describe('PvP seating', () => {
  it('accepts 8 players and rejects the 9th with roomFull', () => {
    const t = table(8);
    expect(t.join('p8', 'Chín', undefined, T0)).toEqual({ ok: false, error: 'roomFull' });
    expect(t.players.length).toBe(8);
  });

  it('rejects taken seats, bad names and double joins; first player is host', () => {
    const t = new PvpTable({ now: T0 });
    expect(t.join('a', 'An', 3, T0)).toEqual({ ok: true, seat: 3 });
    expect(t.join('b', 'Bình', 3, T0)).toEqual({ ok: false, error: 'seatTaken' });
    expect(t.join('b', '   ', undefined, T0)).toEqual({ ok: false, error: 'badName' });
    expect(t.join('b', 'x'.repeat(17), undefined, T0)).toEqual({ ok: false, error: 'badName' });
    expect(t.join('a', 'An', undefined, T0)).toEqual({ ok: false, error: 'alreadySeated' });
    expect(t.hostId).toBe('a');
    expect(t.player('a')!.stack).toBe(PVP_STACK);
  });

  it('only the host can start, and only with 2+ players', () => {
    const t = table(1);
    expect(t.start('p0', T0)).toBe(false);
    t.join('p1', 'B', undefined, T0);
    expect(t.start('p1', T0)).toBe(false);
    expect(t.start('p0', T0)).toBe(true);
    expect(t.phase).toBe('hand');
    expect(t.hand!.n).toBe(2);
  });

  it('host passes to the longest-seated player when the host leaves', () => {
    const t = new PvpTable({ now: T0 });
    t.join('a', 'A', undefined, T0);
    t.join('b', 'B', undefined, T0 + 10);
    t.join('c', 'C', undefined, T0 + 5);
    t.leave('a', T0 + 20);
    expect(t.hostId).toBe('c');
  });
});

describe('PvP hand flow', () => {
  it('only the player to act gets legal moves and may act', () => {
    const t = table(3);
    t.start('p0', T0);
    const actor = actorId(t);
    const other = t.players.find(p => p.id !== actor)!.id;
    expect(t.viewFor(actor).legal).toBeDefined();
    expect(t.viewFor(other).legal).toBeUndefined();
    expect(t.act(other, t.handId, { type: 'call' })).toEqual({ ok: false, error: 'notYourTurn' });
    expect(t.act(actor, t.handId - 1, { type: 'call' })).toEqual({ ok: false, error: 'staleHand' });
    expect(t.act(actor, t.handId, { type: 'call' })).toEqual({ ok: true });
  });

  it('shows your own two cards and nobody else\'s during a hand', () => {
    const t = table(5);
    t.start('p0', T0);
    for (const p of t.players) {
      const v = t.viewFor(p.id);
      expect(v.seats[p.seat]!.cards!.length).toBe(2);
      expect(v.seats.filter(s => s?.cards).length).toBe(1);
    }
    expect(t.viewFor(null).seats.some(s => s?.cards)).toBe(false);
  });

  it('a player who joins mid-hand waits for the next hand', () => {
    const t = table(2);
    t.start('p0', T0);
    t.join('late', 'Muộn', undefined, T0 + 1);
    expect(t.hand!.n).toBe(2);
    expect(t.viewFor('late').seats[t.player('late')!.seat]!.inHand).toBe(false);
    while (t.phase === 'hand') t.act(actorId(t), t.handId, { type: 'fold' }, T0 + 2);
    t.tick(T0 + 2 + NEXT_HAND_MS);
    expect(t.phase).toBe('hand');
    expect(t.hand!.n).toBe(3);
  });

  it('button moves clockwise and skips empty seats', () => {
    const t = new PvpTable({ now: T0, randInt: () => 0 });
    t.join('a', 'A', 1, T0); t.join('b', 'B', 4, T0); t.join('c', 'C', 6, T0);
    t.start('a', T0);
    const seen: number[] = [];
    let now = T0;
    for (let i = 0; i < 4; i++) {
      seen.push(t.buttonSeat);
      while (t.phase === 'hand') t.act(actorId(t), t.handId, { type: 'fold' }, now);
      now += NEXT_HAND_MS;
      t.tick(now);
    }
    expect(seen).toEqual([1, 4, 6, 1]);
  });
});

describe('PvP clock', () => {
  it('timeout folds (or checks), two in a row sits the player out', () => {
    const t = table(3);
    t.start('p0', T0);
    const slow = actorId(t);
    t.tick(T0 + ACTION_MS - 1);
    expect(actorId(t)).toBe(slow);
    t.tick(T0 + ACTION_MS);
    expect(t.player(slow)!.timeouts).toBe(1);
    expect(t.hand!.folded[t.handSeats.indexOf(t.player(slow)!.seat)]).toBe(true);
    // finish the hand, then let the same player time out again next hand
    let now = T0 + ACTION_MS;
    for (let k = 0; k < 40 && t.player(slow)!.timeouts < 2; k++) {
      if (t.phase === 'hand') {
        if (actorId(t) === slow) { now += ACTION_MS; t.tick(now); }
        else t.act(actorId(t), t.handId, { type: 'call' }, now);
      } else { now += SHOWDOWN_HAND_MS; t.tick(now); }
    }
    expect(t.player(slow)!.timeouts).toBe(2);
    expect(t.player(slow)!.sittingOut).toBe(true);
    while (t.phase === 'hand') t.act(actorId(t), t.handId, { type: 'call' }, now);
    t.tick(now + SHOWDOWN_HAND_MS);
    expect(t.inHand(t.player(slow)!)).toBe(false);
    t.sitIn(slow);
    expect(t.player(slow)!.timeouts).toBe(0);
  });

  it('a voluntary action resets the timeout counter', () => {
    const t = table(2);
    t.start('p0', T0);
    const a = actorId(t);
    t.player(a)!.timeouts = 1;
    t.act(a, t.handId, { type: 'call' }, T0 + 1);
    expect(t.player(a)!.timeouts).toBe(0);
  });
});

describe('PvP connections', () => {
  it('keeps the seat and stack for 120 s, then removes the player', () => {
    const t = table(3);
    t.disconnect('p2', T0);
    t.tick(T0 + RECONNECT_MS - 1);
    expect(t.player('p2')).not.toBeNull();
    expect(t.reconnect('p2', T0 + RECONNECT_MS - 1)).toBe(true);
    t.disconnect('p2', T0 + RECONNECT_MS);
    t.tick(T0 + 2 * RECONNECT_MS);
    expect(t.player('p2')).toBeNull();
    expect(t.forfeited).toBe(PVP_STACK);
  });

  it('disconnected players are not dealt in', () => {
    const t = table(3);
    t.disconnect('p2', T0);
    t.start('p0', T0);
    expect(t.hand!.n).toBe(2);
  });

  it('leaving mid-hand folds when the action reaches you; the seat frees after the hand', () => {
    const t = table(4);
    t.start('p0', T0);
    const actor = actorId(t);
    const leaver = t.players.find(p => p.id !== actor && t.inHand(p))!;
    t.leave(leaver.id, T0 + 1);
    expect(t.player(leaver.id)).not.toBeNull(); // still occupies the seat in this hand
    expect(t.viewFor(actor).seats[leaver.seat]!.leaving).toBe(true);
    while (t.phase === 'hand') t.act(actorId(t), t.handId, { type: 'call' }, T0 + 2);
    expect(t.player(leaver.id)).toBeNull();
    expect(t.takeSummaries(leaver.id)).toEqual([]);
    expect(t.totalBoughtIn).toBe(t.chipsInPlay() + t.forfeited);
  });

  it('kick is host-only', () => {
    const t = table(3);
    expect(t.kick('p1', t.player('p2')!.seat)).toBe(false);
    expect(t.kick('p0', t.player('p2')!.seat)).toBe(true);
    expect(t.player('p2')).toBeNull();
  });
});

describe('PvP top-up', () => {
  it('top-up only at 0 chips and outside a hand', () => {
    const t = table(3);
    expect(t.topup('p1')).toBe(false);
    t.player('p1')!.stack = 0;
    t.totalBoughtIn -= PVP_STACK; // pretend those chips were lost to the others
    expect(t.topup('p1')).toBe(true);
    expect(t.player('p1')!.stack).toBe(PVP_STACK);
    expect(t.player('p1')!.buyIns).toBe(2);
  });

  it('busted players are not dealt in until they top up; auto top-up refills after the hand', () => {
    const t = table(3);
    t.player('p2')!.stack = 0;
    t.start('p0', T0);
    expect(t.hand!.n).toBe(2);
    expect(t.viewFor('p2').seats[t.player('p2')!.seat]!.needsTopup).toBe(true);
    t.setAutoTopup('p2', true, T0); // not in the hand -> immediate
    expect(t.player('p2')!.stack).toBe(PVP_STACK);
  });
});

describe('PvP privacy and conservation (simulation)', () => {
  it('10,000 hands with players joining, leaving, dropping and timing out', () => {
    const rng = makeRng(2026);
    const ri = (n: number) => Math.floor(rng() * n);
    const t = new PvpTable({ now: T0, randInt: ri });
    let now = T0;
    let nextId = 0;
    const join = () => { const id = `u${nextId++}`; t.join(id, `U${nextId}`, undefined, now); };
    for (let i = 0; i < 4; i++) join();
    t.start(t.hostId!, now);
    let hands = 0, steps = 0, showdowns = 0;
    const shownByHand = new Map<number, number[]>();
    const record = () => {
      const res = t.lastResult;
      if (t.phase !== 'between' || !res || shownByHand.has(res.handId)) return;
      shownByHand.set(res.handId, Object.keys(res.shown).map(Number));
      if (Object.keys(res.shown).length) showdowns++;
    };
    while (hands < 10_000) {
      steps++;
      now += 1 + ri(500);
      const r = rng();
      if (r < 0.004 && !t.isFull) join();
      else if (r < 0.008 && t.players.length > 2) t.leave(t.players[ri(t.players.length)].id, now);
      else if (r < 0.010) { const p = t.players[ri(t.players.length)]; if (p) t.disconnect(p.id, now); }
      else if (r < 0.014) { for (const p of t.players) if (!p.connected && !p.leaving) t.reconnect(p.id, now); }
      else if (r < 0.016) { const p = t.players[ri(t.players.length)]; if (p?.sittingOut) t.sitIn(p.id, now); }
      else if (r < 0.018) { now += ACTION_MS; } // let a clock run out
      for (const p of t.players) if (p.stack === 0) t.topup(p.id, now);
      for (const p of t.players) if (p.sittingOut && rng() < 0.3) t.sitIn(p.id, now);
      if (t.players.length < 2) join();
      if (!t.started && t.hostId) t.start(t.hostId, now);

      record();
      const before = t.handId;
      if (t.phase === 'hand' && t.hand) {
        const id = actorId(t);
        const L = t.viewFor(id).legal!;
        const x = rng();
        const a = x < 0.25 && L.canFold ? { type: 'fold' as const }
          : x < 0.45 && L.canRaise ? { type: 'raise' as const, to: L.minTo + ri(L.maxTo - L.minTo + 1) }
          : { type: 'call' as const };
        expect(t.act(id, t.handId, a, now).ok).toBe(true);
      }
      record();
      t.tick(now);
      record();
      if (t.phase === 'between') {
        now = t.betweenUntil!;
        t.tick(now);
      }
      if (t.handId !== before) hands++;

      expect(t.totalBoughtIn).toBe(t.chipsInPlay() + t.forfeited);
      if (steps % 7 === 0) for (const p of t.players) assertNoLeak(t, t.viewFor(p.id), p.id);
      record();
      for (const p of t.players) {
        for (const s of t.takeSummaries(p.id)) {
          const shownSeats = shownByHand.get(s.handId) ?? [];
          for (const k of Object.keys(s.known).map(Number)) {
            if (k === s.heroIndex) continue;
            expect(shownSeats).toContain(s.seats[k]);
          }
          expect(s.seats[s.heroIndex]).toBe(p.seat);
        }
      }
      expect(steps).toBeLessThan(2_000_000);
    }
    expect(showdowns).toBeGreaterThan(500);
  }, 120_000);
});

describe('PvP snapshot', () => {
  it('a table rebuilt from JSON gives identical views, deadlines and chips', () => {
    const rng = makeRng(99);
    const ri = (n: number) => Math.floor(rng() * n);
    let t = new PvpTable({ now: T0, randInt: ri });
    let now = T0;
    for (let i = 0; i < 6; i++) t.join(`s${i}`, `S${i}`, undefined, now);
    t.start('s0', now);
    let roundTrips = 0;
    let guard = 0;
    while (t.handId < 1000) {
      if (guard++ > 200_000) throw new Error('simulation stuck');
      now += 1 + ri(300);
      if (rng() < 0.01) { const p = t.players[ri(t.players.length)]; t.disconnect(p.id, now); }
      if (rng() < 0.02) for (const p of t.players) if (!p.connected) t.reconnect(p.id, now);
      for (const p of t.players) if (p.stack === 0) t.topup(p.id, now);
      for (const p of t.players) if (p.sittingOut) t.sitIn(p.id, now);
      if (t.phase === 'hand' && t.hand) {
        const id = t.seats[t.handSeats[t.hand.toAct]]!.id;
        const L = t.viewFor(id).legal!;
        const x = rng();
        t.act(id, t.handId, x < 0.3 && L.canFold ? { type: 'fold' } : x < 0.5 && L.canRaise ? { type: 'raise', to: L.minTo } : { type: 'call' }, now);
      }
      t.tick(now);
      if (t.phase === 'between') { now = t.betweenUntil!; t.tick(now); }
      if (t.phase === 'waiting') {
        for (const p of t.players) t.reconnect(p.id, now);
        while (t.players.length < 2) t.join(`x${now}${t.players.length}`, 'X', undefined, now);
        if (!t.started) t.start(t.hostId!, now);
      }

      if (rng() < 0.9) for (const p of t.players) t.takeSummaries(p.id); // the room hands these out right away
      const copy = PvpTable.fromJSON(JSON.parse(JSON.stringify(t)), { randInt: ri });
      roundTrips++;
      for (const p of t.players) expect(JSON.stringify(copy.viewFor(p.id))).toBe(JSON.stringify(t.viewFor(p.id)));
      expect(copy.nextDeadline()).toBe(t.nextDeadline());
      expect(copy.chipsInPlay()).toBe(t.chipsInPlay());
      t = copy; // keep playing on the rebuilt table
    }
    expect(roundTrips).toBeGreaterThan(1000);
    expect(t.totalBoughtIn).toBe(t.chipsInPlay() + t.forfeited);
  }, 120_000);
});

describe('PvP summaries cap', () => {
  it('keeps at most 30 uncollected summaries per player', () => {
    const t = table(2);
    t.start('p0', T0);
    let now = T0;
    while (t.handId < 40) {
      if (t.phase === 'hand') t.act(actorId(t), t.handId, { type: 'fold' }, now);
      now += 10_000;
      t.tick(now);
    }
    const s = t.takeSummaries('p1');
    expect(s.length).toBe(30);
    expect(s[s.length - 1].handId).toBeGreaterThan(s[0].handId);
  });
});

describe('PvP seat moves and action labels', () => {
  it('moves to an empty seat only when not in the hand', () => {
    const t = table(3);
    expect(t.moveSeat('p1', 6)).toBe(true);
    expect(t.seats[6]!.id).toBe('p1');
    expect(t.seats[1]).toBeNull();
    expect(t.moveSeat('p1', 0)).toBe(false); // taken
    t.start('p0', T0);
    expect(t.moveSeat('p2', 5)).toBe(false); // dealt in
  });

  it('shows each seat\'s latest action on the street', () => {
    const t = table(3);
    t.start('p0', T0);
    const a = actorId(t);
    t.act(a, t.handId, { type: 'raise', to: 300 }, T0);
    const v = t.viewFor('p0');
    const seat = t.player(a)!.seat;
    expect(v.seats[seat]!.act).toEqual({ kind: 'raise', to: 300, latest: true });
    const b = actorId(t);
    t.act(b, t.handId, { type: 'fold' }, T0);
    const v2 = t.viewFor('p0');
    expect(v2.seats[seat]!.act!.latest).toBe(false);
    expect(v2.seats[t.player(b)!.seat]!.act!.kind).toBe('fold');
  });
});
