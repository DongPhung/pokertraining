import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/engine/cards';
import { PvpTable, type PvpTiming } from '../src/pvp/table';
import { Room, type RoomIO } from '../src/pvp/room';
import type { ServerMsg, ClientMsg } from '../src/pvp/protocol';
import { warmBots } from '../src/pvp/bots';

const T0 = 9_000_000;
const FAST: Partial<PvpTiming> = { nextHandMs: 10, showdownMs: 10, botMinMs: 0, botMaxMs: 0 };
const seeded = (seed: number) => { const r = makeRng(seed); return (n: number) => Math.floor(r() * n); };
const conserved = (t: PvpTable) => expect(t.chipsInPlay() + t.forfeited).toBe(t.totalBoughtIn);

/** Advance time until `until` holds; the human `play` ids check/call on their turn. */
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

describe('host kicks a bot', () => {
  warmBots();

  it('in the waiting room (no hand yet): the seat is freed at once', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(11), timing: FAST });
    t.join('h', 'Host', 0, T0);
    t.addBot('h', 3, T0);
    expect(t.seats[3]?.bot).toBeDefined();
    expect(t.kick('h', 3, T0)).toBe(true);
    expect(t.seats[3]).toBeNull();
    expect(t.players.length).toBe(1);
    conserved(t);
  });

  it('between hands: the bot is gone before the next deal', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(12), timing: { ...FAST, nextHandMs: 5_000, showdownMs: 5_000 } });
    t.join('h', 'Host', 0, T0);
    t.addBot('h', 1, T0);
    t.addBot('h', 2, T0);
    t.start('h', T0);
    let now = run(t, T0, x => x.phase === 'between', ['h']);
    expect(t.phase).toBe('between');
    expect(t.kick('h', 1, now)).toBe(true);
    expect(t.seats[1]).toBeNull();
    now = run(t, now, x => x.phase === 'hand', ['h']);
    expect(t.handSeats).not.toContain(1);
    conserved(t);
  });

  it('mid-hand while it is the one to act: it folds at once and the hand goes on', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(13), timing: { ...FAST, botMinMs: 1_000, botMaxMs: 1_000 } });
    t.join('h', 'Host', 0, T0);
    t.addBot('h', 1, T0);
    t.addBot('h', 2, T0);
    t.start('h', T0);
    // find a moment when a bot is next to act
    let now = T0;
    for (let i = 0; i < 50 && !(t.phase === 'hand' && t.seats[t.handSeats[t.hand!.toAct]]?.bot); i++) {
      const p = t.seats[t.handSeats[t.hand!.toAct]];
      if (p && !p.bot) t.act(p.id, t.handId, t.hand!.legal().canCheck ? { type: 'check' } : { type: 'call' }, now);
      else { now = t.nextDeadline() ?? now; t.tick(now); }
    }
    const seat = t.handSeats[t.hand!.toAct];
    expect(t.seats[seat]?.bot).toBeDefined();
    const id = t.seats[seat]!.id;
    const handId = t.handId;
    expect(t.kick('h', seat, now)).toBe(true);
    // it is no longer the one to act, whatever happens to the hand
    if (t.phase === 'hand' && t.handId === handId) expect(t.seats[t.handSeats[t.hand!.toAct]]?.id).not.toBe(id);
    now = run(t, now, x => x.phase === 'between' || x.phase === 'waiting', ['h']);
    expect(t.player(id)).toBeNull();
    expect(t.seats[seat]).toBeNull();
    conserved(t);
  });

  it('mid-hand while it is waiting for its turn: it auto-folds when the action reaches it and then leaves', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(14), timing: FAST });
    t.join('h', 'Host', 0, T0);
    for (let s = 1; s <= 5; s++) t.addBot('h', s, T0);
    t.start('h', T0);
    const target = t.players.find(p => p.bot && t.inHand(p) && t.seats[t.handSeats[t.hand!.toAct]]?.id !== p.id)!;
    expect(target).toBeDefined();
    expect(t.kick('h', target.seat, T0)).toBe(true);
    const id = target.id;
    const now = run(t, T0, x => x.phase === 'between', ['h']);
    expect(now).toBeGreaterThanOrEqual(T0);
    expect(t.player(id)).toBeNull();
    conserved(t);
  });

  it('kicking every bot leaves the host alone and the table waiting', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(15), timing: FAST });
    t.join('h', 'Host', 0, T0);
    t.addBot('h', 1, T0);
    t.addBot('h', 2, T0);
    t.start('h', T0);
    run(t, T0, x => x.phase === 'between', ['h']);
    t.kick('h', 1, T0 + 1);
    t.kick('h', 2, T0 + 1);
    expect(t.players.map(p => p.id)).toEqual(['h']);
    const now = run(t, T0 + 1, x => x.phase === 'waiting', ['h']);
    expect(t.phase).toBe('waiting');
    expect(now).toBeGreaterThan(0);
    conserved(t);
  });

  it('a non-host cannot kick a bot', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(16), timing: FAST });
    t.join('h', 'Host', 0, T0);
    t.join('g', 'Guest', 1, T0);
    t.addBot('h', 2, T0);
    expect(t.kick('g', 2, T0)).toBe(false);
    expect(t.seats[2]?.bot).toBeDefined();
  });

  it('a bot that is giving up its seat to a waiting player can still be kicked: the joiner gets the seat', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(17), timing: FAST });
    t.join('h', 'Host', 0, T0);
    for (let s = 1; s <= 7; s++) t.addBot('h', s, T0);
    t.start('h', T0);
    const r = t.join('g', 'Guest', undefined, T0);
    expect(r).toEqual({ ok: true, seat: null });
    const q = t.pending[0];
    expect(t.kick('h', q.seat, T0)).toBe(true);
    run(t, T0, x => x.player('g') !== null, ['h', 'g']);
    expect(t.player('g')).not.toBeNull();
    conserved(t);
  });
});

describe('kick bot through the room protocol', () => {
  warmBots();

  function mkRoom() {
    const sent: { id: string; msg: ServerMsg }[] = [];
    const io: RoomIO = { send: (id, msg) => { sent.push({ id, msg }); }, close: () => { /* noop */ } };
    let n = 0;
    const room = new Room('ABCDEF', io, { now: T0, randInt: seeded(21), timing: FAST, newToken: () => `tok${++n}`.padEnd(16, 'x'), rateLimitPerSec: 10_000 });
    const send = (id: string, m: ClientMsg, now = T0) => room.message(id, JSON.stringify(m), now);
    return { room, sent, send };
  }

  it('host sends kick for a bot seat: bot removed, everybody sees the seat empty', () => {
    const { room, sent, send } = mkRoom();
    room.open('c0', T0); send('c0', { t: 'hello', name: 'Host' });
    room.open('c1', T0); send('c1', { t: 'hello', name: 'Guest' });
    send('c0', { t: 'host', cmd: 'addBot', seat: 4 });
    expect(room.table.seats[4]?.bot).toBeDefined();
    send('c0', { t: 'host', cmd: 'kick', seat: 4 }, T0 + 5);
    expect(room.table.seats[4]).toBeNull();
    const last = [...sent].reverse().find(x => x.id === 'c1' && x.msg.t === 'state')!.msg as Extract<ServerMsg, { t: 'state' }>;
    expect(last.v.seats[4]).toBeNull();
    expect(sent.some(x => x.msg.t === 'error')).toBe(false);
  });

  it('a guest cannot kick a bot (notHost)', () => {
    const { room, sent, send } = mkRoom();
    room.open('c0', T0); send('c0', { t: 'hello', name: 'Host' });
    room.open('c1', T0); send('c1', { t: 'hello', name: 'Guest' });
    send('c0', { t: 'host', cmd: 'addBot', seat: 4 });
    send('c1', { t: 'host', cmd: 'kick', seat: 4 });
    expect(room.table.seats[4]?.bot).toBeDefined();
    expect(sent.some(x => x.id === 'c1' && x.msg.t === 'error' && x.msg.code === 'notHost')).toBe(true);
  });
});
