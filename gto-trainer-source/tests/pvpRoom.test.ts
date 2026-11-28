import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/engine/cards';
import { Room, ROOM_CLOSE_MS, EMOJI_COOLDOWN_MS, type RoomIO } from '../src/pvp/room';
import { parseClientMsg, newRoomCode, normalizeRoomCode, CLOSE, type ServerMsg, type ClientMsg } from '../src/pvp/protocol';
import { RECONNECT_MS } from '../src/pvp/table';

const T0 = 5_000_000;

class FakeIO implements RoomIO {
  out = new Map<string, ServerMsg[]>();
  closed = new Map<string, number>();
  send(id: string, m: ServerMsg) { if (!this.out.has(id)) this.out.set(id, []); this.out.get(id)!.push(m); }
  close(id: string, code: number) { this.closed.set(id, code); }
  take(id: string): ServerMsg[] { const x = this.out.get(id) ?? []; this.out.set(id, []); return x; }
  last<T extends ServerMsg['t']>(id: string, t: T): Extract<ServerMsg, { t: T }> | undefined {
    return (this.out.get(id) ?? []).filter(m => m.t === t).pop() as Extract<ServerMsg, { t: T }> | undefined;
  }
}

function setup(n: number, seed = 3) {
  const io = new FakeIO();
  const rng = makeRng(seed);
  let tok = 0;
  const room = new Room('ABCDEF', io, { now: T0, randInt: n2 => Math.floor(rng() * n2), newToken: () => `tok${++tok}`.padEnd(16, 'x') });
  const send = (id: string, m: ClientMsg, now = T0) => room.message(id, JSON.stringify(m), now);
  for (let i = 0; i < n; i++) { room.open(`c${i}`, T0); send(`c${i}`, { t: 'hello', name: `P${i}` }); }
  return { io, room, send };
}

describe('protocol', () => {
  it('rejects malformed messages', () => {
    expect(parseClientMsg('nope')).toBeNull();
    expect(parseClientMsg('[]')).toBeNull();
    expect(parseClientMsg(JSON.stringify({ t: 'act', handId: 1, a: 'shove' }))).toBeNull();
    expect(parseClientMsg(JSON.stringify({ t: 'emoji', e: 99 }))).toBeNull();
    expect(parseClientMsg(JSON.stringify({ t: 'host', cmd: 'kick' }))).toBeNull();
    expect(parseClientMsg(JSON.stringify({ t: 'hello', name: 'x'.repeat(2000) }))).toBeNull();
    expect(parseClientMsg(JSON.stringify({ t: 'act', handId: 3, a: 'raise', to: 400 }))).toEqual({ t: 'act', handId: 3, a: 'raise', to: 400 });
  });

  it('room codes avoid look-alike characters', () => {
    const rng = makeRng(1);
    for (let i = 0; i < 200; i++) {
      const c = newRoomCode(n => Math.floor(rng() * n));
      expect(c).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
      expect(normalizeRoomCode(c.toLowerCase())).toBe(c);
    }
    expect(normalizeRoomCode('ABC0EF')).toBeNull();
  });
});

describe('room', () => {
  it('welcomes players and sends each their own view', () => {
    const { io, room } = setup(3);
    const w = io.last('c1', 'welcome')!;
    expect(w.seat).toBe(1);
    expect(w.resumed).toBe(false);
    const s = io.last('c1', 'state')!;
    expect(s.v.you).toBe(1);
    expect(s.v.hostSeat).toBe(0);
    expect(room.table.players.length).toBe(3);
  });

  it('turns the 9th player away with roomFull and closes the socket', () => {
    const { io, room, send } = setup(8);
    room.open('c8', T0);
    send('c8', { t: 'hello', name: 'Chín' });
    expect(io.last('c8', 'roomFull')).toBeDefined();
    expect(io.closed.get('c8')).toBe(CLOSE.roomFull);
    expect(room.table.players.length).toBe(8);
  });

  it('only the host can start; cards are private in every state message', () => {
    const { io, room, send } = setup(4);
    send('c1', { t: 'host', cmd: 'start' });
    expect(io.last('c1', 'error')!.code).toBe('notHost');
    send('c0', { t: 'host', cmd: 'start' });
    expect(room.table.phase).toBe('hand');
    for (let i = 0; i < 4; i++) {
      const v = io.last(`c${i}`, 'state')!.v;
      const withCards = v.seats.filter(s => s?.cards);
      expect(withCards.length).toBe(1);
      expect(withCards[0]!.seat).toBe(i);
    }
  });

  it('acting out of turn is refused; acting in turn updates everyone', () => {
    const { io, room, send } = setup(3);
    send('c0', { t: 'host', cmd: 'start' });
    const v = io.last('c0', 'state')!.v;
    const actor = v.toActSeat!;
    const other = [0, 1, 2].find(s => s !== actor)!;
    send(`c${other}`, { t: 'act', handId: v.handId, a: 'call' });
    expect(io.last(`c${other}`, 'error')!.code).toBe('notYourTurn');
    io.take(`c${other}`);
    send(`c${actor}`, { t: 'act', handId: v.handId, a: 'call' });
    expect(io.last(`c${other}`, 'state')!.v.toActSeat).not.toBe(actor);
    expect(room.table.hand!.log.some(a => a.type === 'call')).toBe(true);
  });

  it('resumes the same seat with the token after a dropped connection', () => {
    const { io, room, send } = setup(3);
    const token = io.last('c2', 'welcome')!.token;
    room.closeConn('c2', T0 + 1000);
    expect(room.table.player(room.table.seats[2]!.id)!.connected).toBe(false);
    room.open('c2b', T0 + 2000);
    send('c2b', { t: 'hello', name: 'P2', token }, T0 + 2000);
    const w = io.last('c2b', 'welcome')!;
    expect(w.resumed).toBe(true);
    expect(w.seat).toBe(2);
    expect(room.table.seats[2]!.connected).toBe(true);
  });

  it('a second tab with the same token replaces the first', () => {
    const { io, room, send } = setup(2);
    const token = io.last('c1', 'welcome')!.token;
    room.open('c1b', T0);
    send('c1b', { t: 'hello', name: 'P1', token });
    expect(io.last('c1', 'replaced')).toBeDefined();
    expect(io.closed.get('c1')).toBe(CLOSE.replaced);
    expect(room.table.seats[1]!.connected).toBe(true);
  });

  it('after the 120 s grace the token no longer works and the player joins fresh', () => {
    const { io, room, send } = setup(3);
    const token = io.last('c2', 'welcome')!.token;
    room.closeConn('c2', T0);
    room.tick(T0 + RECONNECT_MS);
    expect(room.table.seats[2]).toBeNull();
    room.open('c2b', T0 + RECONNECT_MS + 1);
    send('c2b', { t: 'hello', name: 'P2', token }, T0 + RECONNECT_MS + 1);
    expect(io.last('c2b', 'welcome')!.resumed).toBe(false);
  });

  it('leave and kick close the connection and invalidate the token', () => {
    const { io, room, send } = setup(3);
    const tok1 = io.last('c1', 'welcome')!.token;
    send('c1', { t: 'leave' });
    expect(io.last('c1', 'left')).toBeDefined();
    expect(room.table.seats[1]).toBeNull();
    room.open('c1b', T0);
    send('c1b', { t: 'hello', name: 'P1', token: tok1 });
    expect(io.last('c1b', 'welcome')!.resumed).toBe(false);
    send('c0', { t: 'host', cmd: 'kick', seat: 2 });
    expect(io.last('c2', 'kicked')).toBeDefined();
    expect(io.closed.get('c2')).toBe(CLOSE.kicked);
  });

  it('emoji is broadcast with a cooldown', () => {
    const { io, send } = setup(3);
    send('c1', { t: 'emoji', e: 5 }, T0);
    expect(io.last('c0', 'emoji')).toEqual({ t: 'emoji', seat: 1, e: 5 });
    send('c1', { t: 'emoji', e: 2 }, T0 + 100);
    expect(io.last('c1', 'error')!.code).toBe('slowDown');
    send('c1', { t: 'emoji', e: 2 }, T0 + EMOJI_COOLDOWN_MS);
    expect(io.last('c2', 'emoji')!.e).toBe(2);
  });

  it('drops a connection that floods messages', () => {
    const { io, room } = setup(2);
    for (let i = 0; i < 25; i++) room.message('c1', JSON.stringify({ t: 'ping', c: i }), T0 + i);
    expect(io.closed.get('c1')).toBe(CLOSE.tooFast);
    expect(room.table.seats[1]!.connected).toBe(false);
  });

  it('closes after 5 minutes with nobody connected', () => {
    const { room } = setup(2);
    room.closeConn('c0', T0);
    room.closeConn('c1', T0 + 10);
    expect(room.nextWake()).toBeLessThanOrEqual(T0 + 10 + ROOM_CLOSE_MS);
    room.tick(T0 + 10 + ROOM_CLOSE_MS - 1);
    expect(room.closed).toBe(false);
    room.tick(T0 + 10 + ROOM_CLOSE_MS);
    expect(room.closed).toBe(true);
  });

  it('hand summaries reach each player after a hand', () => {
    const { io, room, send } = setup(2);
    send('c0', { t: 'host', cmd: 'start' });
    const v = io.last('c0', 'state')!.v;
    send(`c${v.toActSeat}`, { t: 'act', handId: v.handId, a: 'fold' });
    for (const c of ['c0', 'c1']) {
      const h = io.last(c, 'hands')!;
      expect(h.list.length).toBe(1);
      expect(Object.keys(h.list[0].known)).toEqual([String(h.list[0].heroIndex)]); // folded hand: only your own cards
    }
    expect(room.table.phase).toBe('between');
  });

  it('a room restored from its snapshot continues the same hand', () => {
    const { io, room, send } = setup(3);
    send('c0', { t: 'host', cmd: 'start' });
    const v = io.last('c0', 'state')!.v;
    send(`c${v.toActSeat}`, { t: 'act', handId: v.handId, a: 'call' });
    const snap = JSON.parse(JSON.stringify(room.snapshot()));
    const io2 = new FakeIO();
    const r2 = Room.restore(snap, io2, { now: T0 + 10 });
    expect(r2.table.hand!.log.length).toBe(room.table.hand!.log.length);
    const next = room.table.viewFor(room.table.seats[0]!.id).toActSeat!;
    r2.message(`c${next}`, JSON.stringify({ t: 'act', handId: v.handId, a: 'call' }), T0 + 20);
    expect(io2.last(`c${next}`, 'error')).toBeUndefined();
    expect(io2.last('c0', 'state')).toBeDefined();
  });
});

describe('room keeps moving without the platform timer', () => {
  it('a ping after the pause deals the next hand even if tick/alarm never ran', () => {
    const { io, room, send } = setup(2);
    send('c0', { t: 'host', cmd: 'start' });
    const v = io.last('c0', 'state')!.v;
    send(`c${v.toActSeat}`, { t: 'act', handId: v.handId, a: 'fold' });
    expect(room.table.phase).toBe('between');
    const at = io.last('c0', 'state')!.v.nextHandAt!;
    expect(at).toBeGreaterThan(T0);
    send('c1', { t: 'ping', c: 1 }, at + 1); // no room.tick() call
    expect(room.table.phase).toBe('hand');
    expect(io.last('c0', 'state')!.v.handId).toBe(v.handId + 1);
  });

  it('host can deal the next hand at once; others cannot', () => {
    const { io, room, send } = setup(2);
    send('c0', { t: 'host', cmd: 'start' });
    const v = io.last('c0', 'state')!.v;
    send(`c${v.toActSeat}`, { t: 'act', handId: v.handId, a: 'fold' });
    send('c1', { t: 'host', cmd: 'next' });
    expect(io.last('c1', 'error')!.code).toBe('notHost');
    expect(room.table.phase).toBe('between');
    send('c0', { t: 'host', cmd: 'next' });
    expect(room.table.phase).toBe('hand');
    expect(room.table.handId).toBe(v.handId + 1);
  });
});
