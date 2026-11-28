/**
 * PvP room server for Node (Render, Koyeb, your own machine + Cloudflare Quick Tunnel).
 *
 *   npx tsx server/node/server.ts            # PORT env, default 8787
 *   PVP_FAST=1 npx tsx server/node/server.ts # 30 ms between hands, for bot tests
 *
 * HTTP:
 *   POST /api/rooms          -> { code }            create a room
 *   GET  /api/rooms/:code    -> { exists, players } (for the lobby)
 *   GET  /health             -> ok
 *   GET  /ws/:code           -> WebSocket upgrade into the room
 *   anything else            -> static files from dist/ (if built), so one tunnel URL serves app + rooms
 *
 * All rooms live in this process's memory: a restart drops every room ("không save").
 */
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { Room, type RoomIO } from '../../src/pvp/room';
import { newRoomCode, normalizeRoomCode, CLOSE, type ServerMsg } from '../../src/pvp/protocol';
import { cryptoRandomInt } from '../../src/engine/cards';
import type { PvpTiming } from '../../src/pvp/table';
import { warmBots } from '../../src/pvp/bots';

export const MAX_ROOMS = 200;
const HEARTBEAT_MS = 25_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface ServerOptions {
  port?: number; // 0 = random free port
  host?: string;
  timing?: Partial<PvpTiming>;
  rateLimitPerSec?: number;
  staticDir?: string | null;
  log?: (msg: string) => void;
}

interface Entry {
  room: Room;
  sockets: Map<string, WebSocket>;
  timer: NodeJS.Timeout | null;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

export async function startPvpServer(opts: ServerOptions = {}) {
  const log = opts.log ?? (() => {});
  warmBots();
  const here = path.dirname(fileURLToPath(import.meta.url));
  const staticDir = opts.staticDir === undefined ? path.resolve(here, '../../dist') : opts.staticDir;
  const rooms = new Map<string, Entry>();
  let connSeq = 0;

  const destroy = (code: string) => {
    const e = rooms.get(code);
    if (!e) return;
    if (e.timer) clearTimeout(e.timer);
    for (const ws of e.sockets.values()) {
      try { ws.send(JSON.stringify({ t: 'closed' } satisfies ServerMsg)); ws.close(CLOSE.closed, 'closed'); } catch { /* ignore */ }
    }
    rooms.delete(code);
    log(`room ${code} closed (${rooms.size} open)`);
  };

  const schedule = (code: string) => {
    const e = rooms.get(code);
    if (!e) return;
    if (e.room.closed) { destroy(code); return; }
    if (e.timer) clearTimeout(e.timer);
    e.timer = null;
    const w = e.room.nextWake();
    if (w === null) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, w - Date.now()) + 2);
    e.timer = setTimeout(() => {
      e.timer = null;
      e.room.tick(Date.now());
      schedule(code);
    }, delay);
  };

  const createRoom = (): string | null => {
    if (rooms.size >= MAX_ROOMS) return null;
    let code = newRoomCode(cryptoRandomInt);
    while (rooms.has(code)) code = newRoomCode(cryptoRandomInt);
    const sockets = new Map<string, WebSocket>();
    const io: RoomIO = {
      send(id, msg) {
        const ws = sockets.get(id);
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
      },
      close(id, c, reason) {
        const ws = sockets.get(id);
        sockets.delete(id);
        if (ws) ws.close(c, reason);
      },
    };
    rooms.set(code, { room: new Room(code, io, { now: Date.now(), timing: opts.timing, rateLimitPerSec: opts.rateLimitPerSec }), sockets, timer: null });
    schedule(code);
    log(`room ${code} created (${rooms.size} open)`);
    return code;
  };

  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, {
      'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store',
    });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type' });
      res.end();
      return;
    }
    if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }
    if (url.pathname === '/api/rooms' && req.method === 'POST') {
      const code = createRoom();
      if (!code) json(res, 503, { error: 'tooManyRooms' });
      else json(res, 201, { code });
      return;
    }
    const m = url.pathname.match(/^\/api\/rooms\/([^/]+)$/);
    if (m && req.method === 'GET') {
      const code = normalizeRoomCode(decodeURIComponent(m[1]));
      const e = code ? rooms.get(code) : undefined;
      json(res, 200, e ? { exists: true, players: e.room.table.players.length, full: e.room.table.isFull } : { exists: false });
      return;
    }
    // static app files
    if (staticDir && req.method === 'GET') {
      const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
      const file = path.resolve(staticDir, '.' + rel);
      if (file.startsWith(path.resolve(staticDir) + path.sep)) {
        try {
          if ((await stat(file)).isFile()) {
            res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
            res.end(await readFile(file));
            return;
          }
        } catch { /* fall through */ }
      }
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const alive = new WeakMap<WebSocket, boolean>();

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const m = url.pathname.match(/^\/ws\/([^/]+)$/);
    if (!m) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      const code = normalizeRoomCode(decodeURIComponent(m[1]));
      const e = code ? rooms.get(code) : undefined;
      if (!code || !e || e.room.closed) {
        ws.send(JSON.stringify({ t: 'noRoom' } satisfies ServerMsg));
        ws.close(CLOSE.noRoom, 'no room');
        return;
      }
      const id = `n${++connSeq}`;
      e.sockets.set(id, ws);
      alive.set(ws, true);
      ws.on('pong', () => alive.set(ws, true));
      e.room.open(id, Date.now());
      schedule(code);
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        e.room.message(id, data.toString(), Date.now());
        schedule(code);
      });
      ws.on('close', () => {
        e.sockets.delete(id);
        e.room.closeConn(id, Date.now());
        schedule(code);
      });
      ws.on('error', () => { /* close follows */ });
    });
  });

  // drop phones that vanished without closing the socket
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) { ws.terminate(); continue; }
      alive.set(ws, false);
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, HEARTBEAT_MS);

  await new Promise<void>(resolve => server.listen(opts.port ?? 8787, opts.host ?? '0.0.0.0', resolve));
  const addr = server.address() as { port: number };
  const url = `http://localhost:${addr.port}`;
  log(`PvP server on ${url}${staticDir ? ` (static: ${staticDir})` : ''}`);

  return {
    url,
    port: addr.port,
    rooms,
    async close() {
      clearInterval(heartbeat);
      for (const code of [...rooms.keys()]) destroy(code);
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>(r => server.close(() => r()));
    },
  };
}

// CLI
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fast = process.env.PVP_FAST === '1';
  startPvpServer({
    port: Number(process.env.PORT ?? 8787),
    timing: fast ? { nextHandMs: 30, showdownMs: 30, botMinMs: 20, botMaxMs: 40 } : undefined,
    rateLimitPerSec: fast ? 1000 : undefined,
    log: m => console.log(new Date().toISOString(), m),
  }).catch(err => { console.error(err); process.exit(1); });
}
