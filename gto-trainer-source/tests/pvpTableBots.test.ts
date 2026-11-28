import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/engine/cards';
import { PvpTable, PVP_STACK, PVP_SEATS, BOT_MIN_MS, BOT_MAX_MS, type PvpTiming } from '../src/pvp/table';
import { Room, type RoomIO } from '../src/pvp/room';
import type { ServerMsg, ClientMsg } from '../src/pvp/protocol';
import { warmBots } from '../src/pvp/bots';

const T0 = 9_000_000;
const FAST: Partial<PvpTiming> = { nextHandMs: 10, showdownMs: 10, botMinMs: 0, botMaxMs: 0 };
const seeded = (seed: number) => { const r = makeRng(seed); return (n: number) => Math.floor(r() * n); };

/** Let time pass: humans in `play` check/call when it is their turn; bots act on their timers. */
function run(t: PvpTable, now: number, until: (t: PvpTable) => boolean, play: string[] = [], limit = 20000): number {
  for (let i = 0; i < limit && !until(t); i++) {
    const h = t.hand;
    if (t.phase === 'hand' && h) {
      const p = t.seats[t.handSeats[h.toAct]];
      if (p && play.includes(p.id)) {
        const L = h.legal();
        t.act(p.id, t.handId, L.canCheck ? { type: 'check' } : { type: 'call' }, now);
        continue;
      }
    }
    const d = t.nextDeadline();
    if (d === null) break;
    now = Math.max(now, d);
    t.tick(now);
  }
  return now;
}

const conserved = (t: PvpTable) => expect(t.chipsInPlay() + t.forfeited).toBe(t.totalBoughtIn);

describe('PvP table with bots', () => {
  warmBots();

  it('only the host adds bots; bots are labelled but their style is hidden', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(1) });
    t.join('h', 'Host', 0, T0);
    t.join('g', 'Guest', 1, T0);
    expect(t.addBot('g', undefined, T0)).toEqual({ ok: false, error: 'notHost' });
    expect(t.addBot('h', 1, T0)).toEqual({ ok: false, error: 'seatTaken' });
    expect(t.addBot('h', 5, T0)).toEqual({ ok: true, seat: 5 });
    expect(t.addBot('h', undefined, T0)).toEqual({ ok: true, seat: 2 });
    const v = t.viewFor('g');
    expect(v.seats[5]!.bot).toBe(true);
    expect(v.seats[0]!.bot).toBe(false);
    expect(v.seats[5]!.name).toBe('Akira');
    expect(v.seats[2]!.name).toBe('Mei');
    const json = JSON.stringify(v);
    for (const word of ['profile', 'nit', 'station', 'maniac', '"gto"']) expect(json).not.toContain(word);
    expect(t.seats[5]!.stack).toBe(PVP_STACK);
    for (let i = 0; i < 5; i++) t.addBot('h', undefined, T0);
    expect(t.isFull).toBe(true);
    expect(t.addBot('h', undefined, T0)).toEqual({ ok: false, error: 'roomFull' });
  });

  it('host + one bot can play; the bot thinks 0.7–1.8 s, never times out, and keeps no history', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(2) });
    t.join('h', 'Host', 0, T0);
    t.addBot('h', 1, T0);
    expect(t.start('h', T0)).toBe(true);
    let now = T0;
    let botTurns = 0;
    for (let n = 0; n < 200 && botTurns < 20; n++) {
      const h = t.hand!;
      if (t.phase !== 'hand') { now = t.nextDeadline()!; t.tick(now); continue; }
      if (t.handSeats[h.toAct] === 0) { t.act('h', t.handId, h.legal().canCheck ? { type: 'check' } : { type: 'call' }, now); continue; }
      const at = t.botActAt!;
      expect(at - now).toBeGreaterThanOrEqual(BOT_MIN_MS);
      expect(at - now).toBeLessThanOrEqual(BOT_MAX_MS);
      expect(t.nextDeadline()).toBe(at);
      const v = t.version;
      t.tick(at - 1);
      expect(t.version).toBe(v); // not yet
      now = at;
      t.tick(now);
      botTurns++;
    }
    expect(botTurns).toBe(20);
    expect(t.seats[1]!.timeouts).toBe(0);
    expect(t.takeSummaries('bot:1')).toEqual([]);
    expect(t.takeSummaries('h').length).toBeGreaterThan(0);
    conserved(t);
  });

  it('bots never play on their own', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(3), timing: FAST });
    t.join('h', 'Host', 0, T0);
    t.addBot('h', 1, T0); t.addBot('h', 2, T0);
    expect(t.start('h', T0)).toBe(true);
    t.sitOut('h');
    const now = run(t, T0, x => x.phase === 'waiting', ['h']);
    expect(t.phase).toBe('waiting');
    expect(t.nextDeadline()).toBeNull();
    t.sitIn('h', now);
    expect(t.phase).toBe('hand');
  });

  it('a bot gives its seat to a joiner: at once between hands, after the hand otherwise', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(4), timing: FAST });
    t.join('h', 'Host', 0, T0);
    for (let i = 0; i < PVP_SEATS - 1; i++) t.addBot('h', undefined, T0);
    expect(t.isFull).toBe(true);
    // not started: the newest-free bot leaves immediately
    const r1 = t.join('a', 'An', undefined, T0);
    expect(r1.ok && r1.seat !== null).toBe(true);
    expect(t.players.filter(p => p.bot).length).toBe(PVP_SEATS - 2);
    expect(t.player('a')!.stack).toBe(PVP_STACK);
    t.start('h', T0);
    expect(t.phase).toBe('hand');
    // all bots are dealt in: the joiner waits for the hand to end
    const r2 = t.join('b', 'Bình', undefined, T0);
    expect(r2).toEqual({ ok: true, seat: null });
    expect(t.viewFor('b').waitingSeat).toBe(true);
    expect(t.viewFor('b').you).toBeNull();
    expect(t.players.filter(p => p.yielding).length).toBe(1);
    const yielder = t.players.find(p => p.yielding)!;
    // a second joiner takes the next bot; a third one can still queue while bots remain
    expect(t.join('c', 'Chi', undefined, T0)).toEqual({ ok: true, seat: null });
    t.leave('c', T0); // c gives up: that bot stays
    expect(t.players.filter(p => p.yielding).length).toBe(1);
    const handId = t.handId;
    run(t, T0, x => x.handId > handId || x.phase !== 'hand', ['h', 'a']);
    expect(t.player('b')).not.toBeNull();
    expect(t.player('b')!.seat).toBe(yielder.seat);
    expect(t.player(yielder.id)).toBeNull();
    expect(t.pending).toEqual([]);
    expect(t.viewFor('b').waitingSeat).toBe(false);
    expect(t.phase).toBe('between');
    const lr = t.viewFor('b').lastResult!; // the bot's result is not shown as b's
    expect(lr.net[yielder.seat]).toBeUndefined();
    expect(lr.names[yielder.seat]).toBe(yielder.name); // winners are still named correctly
    expect(t.viewFor('b').seats[yielder.seat]!.cards).toBeUndefined();
    conserved(t);
  });

  it('a table of people only still says roomFull', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(5) });
    for (let i = 0; i < PVP_SEATS; i++) t.join(`p${i}`, `P${i}`, undefined, T0);
    expect(t.join('x', 'X', undefined, T0)).toEqual({ ok: false, error: 'roomFull' });
  });

  it('when the last person leaves, the bots leave too', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(6), timing: FAST });
    t.join('h', 'Host', 0, T0);
    t.addBot('h', 1, T0); t.addBot('h', 2, T0); t.addBot('h', 3, T0);
    t.start('h', T0);
    t.leave('h', T0);
    run(t, T0, x => x.players.length === 0);
    expect(t.players.length).toBe(0);
    expect(t.started).toBe(false);
    conserved(t);
  });

  it('the host never passes to a bot', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(7) });
    t.join('h', 'Host', 0, T0);
    t.addBot('h', 1, T0);
    t.join('g', 'Guest', 2, T0 + 1);
    t.leave('h', T0);
    expect(t.hostId).toBe('g');
  });

  it('snapshots keep bots, the queue and the bot timer', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(8) });
    t.join('h', 'Host', 0, T0);
    for (let i = 0; i < PVP_SEATS - 1; i++) t.addBot('h', undefined, T0);
    t.start('h', T0);
    t.join('q', 'Queue', undefined, T0);
    let now = T0;
    while (t.botActAt === null) { const h = t.hand!; t.act('h', t.handId, h.legal().canCheck ? { type: 'check' } : { type: 'call' }, now); }
    const u = PvpTable.fromJSON(JSON.parse(JSON.stringify(t.toJSON())), { randInt: seeded(8) });
    expect(u.botActAt).toBe(t.botActAt);
    expect(u.pending.map(p => p.id)).toEqual(['q']);
    expect(u.players.filter(p => p.bot).length).toBe(PVP_SEATS - 1);
    expect(u.players.find(p => p.yielding)?.id).toBe(t.players.find(p => p.yielding)?.id);
    now = u.botActAt!;
    const before = u.hand!.log.length;
    u.tick(now);
    expect(u.hand!.log.length).toBeGreaterThan(before);
    expect(u.addBot('h', undefined, now)).toEqual({ ok: false, error: 'roomFull' });
  });

  it('long run: 2 people + 6 bots, chips conserved, every hand completes', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(9), timing: FAST });
    t.join('h', 'Host', 0, T0);
    t.join('g', 'Guest', 4, T0);
    t.setAutoTopup('h', true, T0); t.setAutoTopup('g', true, T0);
    for (let i = 0; i < 6; i++) t.addBot('h', undefined, T0);
    t.start('h', T0);
    const now = run(t, T0, x => x.handId >= 600, ['h', 'g'], 400000);
    expect(t.handId).toBeGreaterThanOrEqual(600);
    expect(t.players.length).toBe(8);
    expect(now).toBeGreaterThan(T0);
    conserved(t);
    t.takeSummaries('h');
  }, 120000);
});

class FakeIO implements RoomIO {
  out = new Map<string, ServerMsg[]>();
  send(id: string, m: ServerMsg) { if (!this.out.has(id)) this.out.set(id, []); this.out.get(id)!.push(m); }
  close() { /* */ }
  last<T extends ServerMsg['t']>(id: string, t: T): Extract<ServerMsg, { t: T }> | undefined {
    return (this.out.get(id) ?? []).filter(m => m.t === t).pop() as Extract<ServerMsg, { t: T }> | undefined;
  }
}

describe('room with bots', () => {
  it('host adds bots by message; a joiner waits for a seat and is seated after the hand', () => {
    const io = new FakeIO();
    let tok = 0;
    const room = new Room('BOTSAA', io, { now: T0, randInt: seeded(10), timing: FAST, newToken: () => `tok${++tok}`.padEnd(16, 'x') });
    const send = (id: string, m: ClientMsg, now = T0) => room.message(id, JSON.stringify(m), now);
    room.open('c0', T0); send('c0', { t: 'hello', name: 'Host' });
    room.open('c1', T0); send('c1', { t: 'hello', name: 'Guest' });
    send('c1', { t: 'host', cmd: 'addBot' });
    expect(io.last('c1', 'error')?.code).toBe('notHost');
    for (let i = 0; i < 6; i++) send('c0', { t: 'host', cmd: 'addBot' });
    expect(io.last('c0', 'state')!.v.seats.filter(s => s?.bot).length).toBe(6);
    send('c0', { t: 'host', cmd: 'start' });
    room.open('c2', T0); send('c2', { t: 'hello', name: 'Late' });
    const w = io.last('c2', 'welcome')!;
    expect(w.seat).toBeNull();
    expect(io.last('c2', 'state')!.v.waitingSeat).toBe(true);
    send('c2', { t: 'sitOut' });
    expect(io.last('c2', 'error')?.code).toBe('notJoined');
    // play it out: people check/call, bots on their timers
    let now = T0;
    for (let i = 0; i < 5000 && io.last('c2', 'state')!.v.you === null; i++) {
      const v = io.last('c0', 'state')!.v;
      const who = v.phase === 'hand' ? v.toActSeat : null;
      const conn = who === 0 ? 'c0' : who === 1 ? 'c1' : null;
      if (conn) {
        const mine = io.last(conn, 'state')!.v;
        send(conn, { t: 'act', handId: mine.handId, a: mine.legal!.canCheck ? 'check' : 'call' }, now);
        continue;
      }
      now = Math.max(now, room.nextWake()!);
      room.tick(now);
    }
    const seated = io.last('c2', 'state')!.v;
    expect(seated.you).not.toBeNull();
    expect(seated.waitingSeat).toBe(false);
    expect(seated.seats.filter(s => s?.bot).length).toBe(5);
  }, 60000);
});
