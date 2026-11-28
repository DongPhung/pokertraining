/**
 * PvP room server on Cloudflare Workers + Durable Objects (one object per room).
 *
 *   npm run dev          # local, http://localhost:8787
 *   npm run dev:fast     # 30 ms between hands, for the bot script
 *   npm run deploy       # needs your Cloudflare account (wrangler login)
 *
 * Same HTTP/WebSocket routes as the Node server: POST /api/rooms, GET /api/rooms/:code,
 * GET /ws/:code, GET /health.
 *
 * The object may hibernate between messages; the room is saved to its own storage after every
 * event and wiped with deleteAll() when the room closes, so nothing outlives the room.
 */
import { DurableObject } from 'cloudflare:workers';
import { Room, type RoomIO, type RoomSnapshot } from '../../src/pvp/room';
import { newRoomCode, normalizeRoomCode, CLOSE, type ServerMsg } from '../../src/pvp/protocol';
import { cryptoRandomInt } from '../../src/engine/cards';
import { warmBots } from '../../src/pvp/bots';

// build the bots' preflop tables while the isolate starts, not inside a 10 ms request
warmBots();

export interface Env {
  ROOMS: DurableObjectNamespace<RoomDO>;
  FAST?: string;
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type' };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS } });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === '/health') return new Response('ok');

    if (url.pathname === '/api/rooms' && req.method === 'POST') {
      for (let i = 0; i < 5; i++) {
        const code = newRoomCode(cryptoRandomInt);
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        if (await stub.init(code)) return json({ code }, 201);
      }
      return json({ error: 'tryAgain' }, 503);
    }

    let m = url.pathname.match(/^\/api\/rooms\/([^/]+)$/);
    if (m && req.method === 'GET') {
      const code = normalizeRoomCode(decodeURIComponent(m[1]));
      if (!code) return json({ exists: false });
      return json(await env.ROOMS.get(env.ROOMS.idFromName(code)).info());
    }

    m = url.pathname.match(/^\/ws\/([^/]+)$/);
    if (m) {
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('expected websocket', { status: 426 });
      const code = normalizeRoomCode(decodeURIComponent(m[1])) ?? 'ZZZZZZ';
      return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
    }
    return new Response('not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;

interface Attachment { id: string }

export class RoomDO extends DurableObject<Env> {
  private room: Room | null = null;

  private io: RoomIO = {
    send: (id: string, msg: ServerMsg) => {
      for (const ws of this.ctx.getWebSockets(id)) { try { ws.send(JSON.stringify(msg)); } catch { /* gone */ } }
    },
    close: (id: string, code: number, reason: string) => {
      for (const ws of this.ctx.getWebSockets(id)) { try { ws.close(code, reason); } catch { /* gone */ } }
    },
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const snap = await ctx.storage.get<RoomSnapshot>('room');
      if (snap) this.room = Room.restore(snap, this.io, { now: Date.now(), ...this.options() });
    });
  }

  private options() {
    return this.env.FAST === '1'
      ? { timing: { nextHandMs: 30, showdownMs: 30, botMinMs: 20, botMaxMs: 40 }, rateLimitPerSec: 1000 }
      : {};
  }

  /** RPC from the Worker: create the room under this code. False if the code is taken. */
  async init(code: string): Promise<boolean> {
    if (this.room && !this.room.closed) return false;
    this.room = new Room(code, this.io, { now: Date.now(), ...this.options() });
    await this.persist();
    return true;
  }

  async info(): Promise<{ exists: boolean; players?: number; full?: boolean }> {
    if (!this.room || this.room.closed) return { exists: false };
    return { exists: true, players: this.room.table.players.length, full: this.room.table.isFull };
  }

  async fetch(_req: Request): Promise<Response> {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    if (!this.room || this.room.closed) {
      server.accept();
      server.send(JSON.stringify({ t: 'noRoom' } satisfies ServerMsg));
      server.close(CLOSE.noRoom, 'no room');
      return new Response(null, { status: 101, webSocket: client });
    }
    const id = crypto.randomUUID();
    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment({ id } satisfies Attachment);
    this.room.open(id, Date.now());
    await this.persist();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (!this.room || typeof message !== 'string') return;
    const { id } = ws.deserializeAttachment() as Attachment;
    this.room.message(id, message, Date.now());
    await this.persist();
  }

  async webSocketClose(ws: WebSocket): Promise<void> { await this.gone(ws); }
  async webSocketError(ws: WebSocket): Promise<void> { await this.gone(ws); }

  private async gone(ws: WebSocket) {
    if (!this.room) return;
    const { id } = ws.deserializeAttachment() as Attachment;
    this.room.closeConn(id, Date.now());
    await this.persist();
  }

  async alarm(): Promise<void> {
    if (!this.room) return;
    this.room.tick(Date.now());
    await this.persist();
  }

  /** Save after every event; schedule the next deadline; wipe everything when the room closes. */
  private async persist() {
    const room = this.room;
    if (!room) return;
    if (room.closed) {
      for (const ws of this.ctx.getWebSockets()) { try { ws.close(CLOSE.closed, 'closed'); } catch { /* ignore */ } }
      this.room = null;
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return;
    }
    await this.ctx.storage.put('room', room.snapshot());
    const wake = room.nextWake();
    if (wake === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(wake, Date.now() + 1));
  }
}
