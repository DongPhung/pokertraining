/**
 * One PvP room: connections, tokens and messages around a PvpTable.
 * Platform-neutral — the Node server and the Cloudflare Durable Object each supply a RoomIO
 * (how to send to / close a connection) and call open / message / closeConn / tick.
 */
import { PvpTable, type PvpTiming, type TableSnapshot } from './table';
import {
  type ServerMsg, type ClientMsg, type ErrorCode, CLOSE, parseClientMsg, randomToken,
} from './protocol';
import { cryptoRandomInt } from '../engine/cards';

/** Close the room after this long with nobody connected. */
export const ROOM_CLOSE_MS = 5 * 60_000;
export const EMOJI_COOLDOWN_MS = 2_000;
export const RATE_LIMIT_PER_SEC = 20;

export interface RoomIO {
  send(connId: string, msg: ServerMsg): void;
  close(connId: string, code: number, reason: string): void;
}

export interface RoomOptions {
  now: number;
  randInt?: (n: number) => number;
  timing?: Partial<PvpTiming>;
  newToken?: () => string;
  /** messages per second per connection before it is dropped (bot tests raise it) */
  rateLimitPerSec?: number;
}

export interface RoomSnapshot {
  v: 1;
  code: string;
  table: TableSnapshot;
  tokens: Record<string, string>; // token -> player id
  conns: Record<string, string | null>; // conn id -> player id
  emptySince: number | null;
  lastEmoji: Record<string, number>;
  closed: boolean;
}

interface Conn {
  playerId: string | null;
  sentVersion: number; // table.version last sent to this connection (-1 = never)
  recent: number[]; // message times in the last second (rate limit)
}

export class Room {
  readonly code: string;
  table: PvpTable;
  closed = false;
  emptySince: number | null;
  private conns = new Map<string, Conn>();
  private tokens = new Map<string, string>();
  private lastEmoji = new Map<string, number>();
  private newToken: () => string;
  private now: number;
  private rateLimit: number;

  constructor(code: string, private io: RoomIO, opts: RoomOptions) {
    this.code = code;
    this.now = opts.now;
    this.table = new PvpTable({ now: opts.now, randInt: opts.randInt ?? cryptoRandomInt, timing: opts.timing });
    this.newToken = opts.newToken ?? (() => randomToken());
    this.rateLimit = opts.rateLimitPerSec ?? RATE_LIMIT_PER_SEC;
    this.emptySince = opts.now;
  }

  static restore(snap: RoomSnapshot, io: RoomIO, opts: Omit<RoomOptions, 'now' | 'timing'> & { now: number }): Room {
    const r = new Room(snap.code, io, { ...opts, timing: snap.table.timing });
    r.table = PvpTable.fromJSON(snap.table, { randInt: opts.randInt ?? cryptoRandomInt });
    r.tokens = new Map(Object.entries(snap.tokens));
    r.conns = new Map(Object.entries(snap.conns).map(([id, pid]) => [id, { playerId: pid, sentVersion: -1, recent: [] }]));
    r.emptySince = snap.emptySince;
    r.lastEmoji = new Map(Object.entries(snap.lastEmoji));
    r.closed = snap.closed;
    return r;
  }

  snapshot(): RoomSnapshot {
    return {
      v: 1, code: this.code, table: this.table.toJSON(),
      tokens: Object.fromEntries(this.tokens),
      conns: Object.fromEntries([...this.conns].map(([id, c]) => [id, c.playerId])),
      emptySince: this.emptySince, lastEmoji: Object.fromEntries(this.lastEmoji), closed: this.closed,
    };
  }

  get connectionCount(): number { return this.conns.size; }

  /** Earliest time `tick` needs to run. */
  nextWake(): number | null {
    const ds: number[] = [];
    const t = this.table.nextDeadline();
    if (t !== null) ds.push(t);
    if (this.emptySince !== null && !this.closed) ds.push(this.emptySince + ROOM_CLOSE_MS);
    return ds.length ? Math.min(...ds) : null;
  }

  // ------------------------------------------------------------ connection events

  open(connId: string, now: number): void {
    this.now = now;
    if (this.closed) { this.io.send(connId, { t: 'closed' }); this.io.close(connId, CLOSE.closed, 'closed'); return; }
    this.conns.set(connId, { playerId: null, sentVersion: -1, recent: [] });
    this.emptySince = null;
    this.table.tick(now);
  }

  closeConn(connId: string, now: number): void {
    this.now = now;
    const c = this.conns.get(connId);
    if (!c) return;
    this.conns.delete(connId);
    if (c.playerId && !this.connsOf(c.playerId).length) this.table.disconnect(c.playerId, now);
    if (this.conns.size === 0) this.emptySince = now;
    this.flush();
  }

  message(connId: string, raw: unknown, now: number): void {
    this.now = now;
    const c = this.conns.get(connId);
    if (!c) return;
    // any message (pings arrive every 10 s) also moves overdue deadlines along,
    // so the table never depends on the platform timer alone
    this.table.tick(now);
    c.recent = c.recent.filter(t => now - t < 1000);
    c.recent.push(now);
    if (c.recent.length > this.rateLimit) { this.drop(connId, CLOSE.tooFast, 'too many messages'); return; }
    const m = parseClientMsg(raw);
    if (!m) { this.err(connId, 'badMessage'); return; }
    if (m.t === 'ping') { this.io.send(connId, { t: 'pong', c: m.c, s: now }); this.flush(); return; }
    if (m.t === 'hello') this.hello(connId, c, m, now);
    else if (c.playerId && this.table.isPending(c.playerId) && m.t === 'leave') this.leaveRoom(c.playerId, now);
    else if (!c.playerId || !this.table.player(c.playerId)) this.err(connId, 'notJoined');
    else this.handle(connId, c.playerId, m, now);
    this.flush();
  }

  tick(now: number): void {
    this.now = now;
    this.table.tick(now);
    this.forgetGonePlayers();
    if (this.conns.size === 0 && this.emptySince !== null && now >= this.emptySince + ROOM_CLOSE_MS) this.closed = true;
    this.flush();
  }

  // ------------------------------------------------------------ handlers

  private hello(connId: string, c: Conn, m: Extract<ClientMsg, { t: 'hello' }>, now: number) {
    if (c.playerId && this.knows(c.playerId)) { this.err(connId, 'alreadyJoined'); return; }
    // resume with a token
    const pid = m.token ? this.tokens.get(m.token) : undefined;
    if (m.token && pid && this.table.isPending(pid)) {
      for (const other of this.connsOf(pid)) if (other !== connId) { this.io.send(other, { t: 'replaced' }); this.drop(other, CLOSE.replaced, 'replaced'); }
      c.playerId = pid;
      c.sentVersion = -1;
      this.io.send(connId, { t: 'welcome', code: this.code, token: m.token, seat: null, resumed: true });
      return;
    }
    if (m.token && pid && this.table.player(pid) && !this.table.player(pid)!.leaving) {
      for (const other of this.connsOf(pid)) if (other !== connId) {
        this.io.send(other, { t: 'replaced' });
        this.drop(other, CLOSE.replaced, 'replaced');
      }
      c.playerId = pid;
      c.sentVersion = -1;
      this.table.reconnect(pid, now);
      this.io.send(connId, { t: 'welcome', code: this.code, token: m.token, seat: this.table.player(pid)!.seat, resumed: true });
      return;
    }
    // join as a new player
    const newId = this.newToken().slice(0, 12);
    const r = this.table.join(newId, m.name, m.seat, now, m.buyIn);
    if (!r.ok) {
      if (r.error === 'roomFull') { this.io.send(connId, { t: 'roomFull' }); this.drop(connId, CLOSE.roomFull, 'room full'); return; }
      this.err(connId, r.error === 'alreadySeated' ? 'alreadyJoined' : r.error);
      return;
    }
    const token = this.newToken();
    this.tokens.set(token, newId);
    c.playerId = newId;
    c.sentVersion = -1;
    this.io.send(connId, { t: 'welcome', code: this.code, token, seat: r.seat, resumed: false });
  }

  private handle(connId: string, pid: string, m: Exclude<ClientMsg, { t: 'hello' } | { t: 'ping' }>, now: number) {
    const t = this.table;
    switch (m.t) {
      case 'act': {
        const r = t.act(pid, m.handId, m.a === 'bet' || m.a === 'raise' ? { type: m.a, to: m.to } : { type: m.a }, now);
        if (!r.ok) this.err(connId, r.error);
        break;
      }
      case 'topup': if (!t.topup(pid, now, m.amount)) this.err(connId, 'cannotTopup'); break;
      case 'autoTopup': t.setAutoTopup(pid, m.on, now); break;
      case 'seat': if (!t.moveSeat(pid, m.seat)) this.err(connId, 'cannotMove'); break;
      case 'sitOut': t.sitOut(pid); break;
      case 'sitIn': t.sitIn(pid, now); break;
      case 'leave': this.leaveRoom(pid, now); break;
      case 'emoji': {
        const last = this.lastEmoji.get(pid) ?? -Infinity;
        if (now - last < EMOJI_COOLDOWN_MS) { this.err(connId, 'slowDown'); break; }
        this.lastEmoji.set(pid, now);
        const seat = t.player(pid)!.seat;
        for (const [id, x] of this.conns) if (x.playerId) this.io.send(id, { t: 'emoji', seat, e: m.e });
        break;
      }
      case 'host': {
        if (pid !== t.hostId) { this.err(connId, 'notHost'); break; }
        if (m.cmd === 'start') { if (!t.start(pid, now)) this.err(connId, 'cannotStart'); }
        else if (m.cmd === 'pause') t.setPaused(pid, true, now);
        else if (m.cmd === 'resume') t.setPaused(pid, false, now);
        else if (m.cmd === 'next') t.dealNow(pid, now);
        else if (m.cmd === 'addBot') { const r = t.addBot(pid, m.seat, now); if (!r.ok) this.err(connId, 'cannotAddBot'); }
        else if (m.cmd === 'kick') {
          const target = t.seats[m.seat!];
          if (target && t.kick(pid, m.seat!, now)) {
            this.removeTokensOf(target.id);
            for (const id of this.connsOf(target.id)) { this.io.send(id, { t: 'kicked' }); this.drop(id, CLOSE.kicked, 'kicked'); }
          }
        }
        break;
      }
    }
  }

  // ------------------------------------------------------------ helpers

  private leaveRoom(pid: string, now: number) {
    this.table.leave(pid, now);
    this.removeTokensOf(pid);
    for (const id of this.connsOf(pid)) { this.io.send(id, { t: 'left' }); this.drop(id, CLOSE.normal, 'left'); }
  }

  /** seated, or queued for a bot's seat */
  private knows(pid: string): boolean { return !!this.table.player(pid) || this.table.isPending(pid); }

  /** Send the new state (if it changed) and any finished-hand summaries to every joined connection. */
  private flush() {
    const v = this.table.version;
    for (const [id, c] of this.conns) {
      if (!c.playerId || !this.knows(c.playerId)) continue;
      if (c.sentVersion !== v) {
        this.io.send(id, { t: 'state', now: this.now, v: this.table.viewFor(c.playerId) });
        c.sentVersion = v;
      }
      const list = this.table.takeSummaries(c.playerId);
      if (list.length) this.io.send(id, { t: 'hands', list });
    }
  }

  /** Players removed by the table (reconnect expiry): drop their tokens; tell any stray connection. */
  private forgetGonePlayers() {
    for (const [tok, pid] of this.tokens) if (!this.knows(pid)) this.tokens.delete(tok);
    for (const [id, c] of this.conns) if (c.playerId && !this.knows(c.playerId)) c.playerId = null;
  }

  private connsOf(pid: string): string[] {
    return [...this.conns].filter(([, c]) => c.playerId === pid).map(([id]) => id);
  }

  private removeTokensOf(pid: string) {
    for (const [tok, p] of this.tokens) if (p === pid) this.tokens.delete(tok);
    this.lastEmoji.delete(pid);
  }

  private err(connId: string, code: ErrorCode) { this.io.send(connId, { t: 'error', code }); }

  /** Server-side close. A seated player left without any connection counts as disconnected. */
  private drop(connId: string, code: number, reason: string) {
    const c = this.conns.get(connId);
    this.conns.delete(connId);
    this.io.close(connId, code, reason);
    if (c?.playerId && this.knows(c.playerId) && !this.connsOf(c.playerId).length) this.table.disconnect(c.playerId, this.now);
    if (this.conns.size === 0) this.emptySince = this.now;
  }
}
