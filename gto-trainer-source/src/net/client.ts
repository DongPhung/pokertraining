/**
 * Browser client for a PvP room: create/join, WebSocket with automatic reconnect,
 * server clock offset, and the room's hand history (sessionStorage, cleared on leaving).
 */
import type { ClientMsg, ServerMsg, ErrorCode } from '../pvp/protocol';
import { CLOSE, normalizeRoomCode } from '../pvp/protocol';
import type { TableView, HandSummary } from '../pvp/table';

export const DEFAULT_SERVER = 'https://poker-pvp.dolphung0708.workers.dev';
const SERVER_KEY = 'pvp.server';
const MAX_HISTORY = 120;
/** give up reconnecting after the server's 120 s seat grace */
const RECONNECT_GIVE_UP_MS = 125_000;
const PING_MS = 10_000;
/** no message at all for this long = the socket is dead (phones often never fire 'close') */
const SILENT_MS = 25_000;

export type EndReason = 'roomFull' | 'noRoom' | 'kicked' | 'replaced' | 'left' | 'closed' | 'lost';
export type Status = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'ended';

export interface EmojiShown { seat: number; e: number; at: number }

/** Server base URL: ?server=… (remembered for this tab) or the deployed Cloudflare server. */
export function serverBase(): string {
  try {
    const q = new URLSearchParams(location.search).get('server');
    if (q) { sessionStorage.setItem(SERVER_KEY, q); return q.replace(/\/$/, ''); }
    const saved = sessionStorage.getItem(SERVER_KEY);
    if (saved) return saved.replace(/\/$/, '');
  } catch { /* storage unavailable */ }
  return DEFAULT_SERVER;
}

const wsBase = (base: string) => base.replace(/^http/, 'ws');
const tokenKey = (code: string) => `pvp.token.${code}`;
/** this tab still holds a seat token for the room (the page may have been reloaded) */
export function hasRoomToken(code: string): boolean { try { return sessionStorage.getItem(tokenKey(code)) !== null; } catch { return false; } }
const histKey = (code: string) => `pvp.hist.${code}`;
const ss = {
  get(k: string): string | null { try { return sessionStorage.getItem(k); } catch { return null; } },
  set(k: string, v: string) { try { sessionStorage.setItem(k, v); } catch { /* full or blocked */ } },
  del(k: string) { try { sessionStorage.removeItem(k); } catch { /* ignore */ } },
};

export async function createRoom(base = serverBase()): Promise<string> {
  const r = await fetch(`${base}/api/rooms`, { method: 'POST' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const { code } = await r.json() as { code: string };
  return code;
}

export async function roomInfo(code: string, base = serverBase()): Promise<{ exists: boolean; players?: number; full?: boolean }> {
  const r = await fetch(`${base}/api/rooms/${encodeURIComponent(code)}`);
  return r.json();
}

export class PvpClient {
  status: Status = 'idle';
  code = '';
  name = '';
  seat = -1;
  view: TableView | null = null;
  ended: EndReason | null = null;
  lastError: ErrorCode | null = null;
  emojis: EmojiShown[] = [];
  history: HandSummary[] = [];
  /** serverTime ≈ Date.now() + offset */
  offset = 0;
  private ws: WebSocket | null = null;
  private retry = 0;
  private lostSince = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private wantSeat: number | undefined;
  private wantBuyIn: number | undefined;
  private lastSeen = 0;
  /** called when the server accepts us; `resumed` = same seat as before (no new buy-in) */
  onWelcome: ((resumed: boolean) => void) | null = null;

  constructor(private onChange: () => void, private base = serverBase()) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.status === 'reconnecting') this.reconnectNow();
    });
    window.addEventListener('online', () => { if (this.status === 'reconnecting') this.reconnectNow(); });
  }

  serverNow(): number { return Date.now() + this.offset; }

  get token(): string | null { return this.code ? ss.get(tokenKey(this.code)) : null; }

  /** Join (or resume, if this tab has a token for the room). */
  join(rawCode: string, name: string, seat?: number, buyIn?: number): boolean {
    const code = normalizeRoomCode(rawCode);
    if (!code) return false;
    this.stop();
    this.code = code;
    this.name = name;
    this.wantSeat = seat;
    this.wantBuyIn = buyIn;
    this.ended = null;
    this.lastError = null;
    this.view = null;
    this.emojis = [];
    try { this.history = JSON.parse(ss.get(histKey(code)) ?? '[]'); } catch { this.history = []; }
    this.status = 'connecting';
    this.open();
    this.onChange();
    return true;
  }

  send(m: ClientMsg) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  /** Leave the room for good: the server frees the seat, and the room history is wiped. */
  leave() {
    if (this.status === 'open') this.send({ t: 'leave' });
    this.finish('left');
  }

  /** Close the socket without telling the server (used when the app closes the screen). */
  private stop() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.retryTimer = null; this.pingTimer = null;
    if (this.ws) {
      this.ws.onclose = null; this.ws.onmessage = null; this.ws.onerror = null;
      try { this.ws.close(); } catch { /* ignore */ }
    }
    this.ws = null;
  }

  private finish(reason: EndReason) {
    this.stop();
    this.status = 'ended';
    this.ended = reason;
    if (this.code) { ss.del(tokenKey(this.code)); ss.del(histKey(this.code)); }
    this.history = [];
    this.onChange();
  }

  private open() {
    const ws = new WebSocket(`${wsBase(this.base)}/ws/${this.code}`);
    this.ws = ws;
    ws.onopen = () => {
      this.lastSeen = Date.now();
      const token = this.token ?? undefined;
      this.send({ t: 'hello', name: this.name, token, seat: token ? undefined : this.wantSeat, buyIn: token ? undefined : this.wantBuyIn });
      this.ping();
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.ping(), PING_MS);
    };
    ws.onmessage = ev => {
      this.lastSeen = Date.now();
      let m: ServerMsg;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      this.handle(m);
    };
    ws.onclose = ev => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
      const terminal: Record<number, EndReason> = {
        [CLOSE.roomFull]: 'roomFull', [CLOSE.noRoom]: 'noRoom', [CLOSE.kicked]: 'kicked',
        [CLOSE.replaced]: 'replaced', [CLOSE.closed]: 'closed',
      };
      if (this.status === 'ended') return;
      const r = terminal[ev.code];
      if (r) { this.finish(r); return; }
      if (ev.code === CLOSE.normal && this.ended === 'left') return;
      this.scheduleReconnect();
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  private scheduleReconnect() {
    if (this.status !== 'reconnecting') { this.status = 'reconnecting'; this.lostSince = Date.now(); this.retry = 0; }
    if (Date.now() - this.lostSince > RECONNECT_GIVE_UP_MS) { this.finish('lost'); return; }
    const delay = Math.min(8000, 400 * 2 ** this.retry++);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.open(); }, delay);
    this.onChange();
  }

  private reconnectNow() {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (!this.ws) this.open();
  }

  private ping() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && Date.now() - this.lastSeen > SILENT_MS) { this.dropSocket(); return; }
    this.send({ t: 'ping', c: Date.now() });
  }

  /** Abandon a socket that went silent and start reconnecting. */
  dropSocket() {
    const ws = this.ws;
    if (!ws) return;
    ws.onclose = null; ws.onmessage = null; ws.onerror = null;
    try { ws.close(); } catch { /* ignore */ }
    this.ws = null;
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.status !== 'ended') this.scheduleReconnect();
  }

  private handle(m: ServerMsg) {
    switch (m.t) {
      case 'welcome':
        ss.set(tokenKey(this.code), m.token);
        this.seat = m.seat ?? -1;
        this.status = 'open';
        this.retry = 0;
        this.onWelcome?.(m.resumed);
        break;
      case 'state':
        this.view = m.v;
        if (m.v.you !== null) this.seat = m.v.you;
        break;
      case 'hands':
        this.history.push(...m.list);
        if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
        ss.set(histKey(this.code), JSON.stringify(this.history));
        break;
      case 'emoji':
        this.emojis = this.emojis.filter(x => Date.now() - x.at < 4000 && x.seat !== m.seat);
        this.emojis.push({ seat: m.seat, e: m.e, at: Date.now() });
        break;
      case 'pong': {
        const now = Date.now();
        const rtt = now - m.c;
        if (rtt >= 0 && rtt < 5000) this.offset = m.s - (m.c + rtt / 2);
        return; // nothing visible changed
      }
      case 'error':
        this.lastError = m.code;
        break;
      case 'roomFull': this.finish('roomFull'); return;
      case 'noRoom': this.finish('noRoom'); return;
      case 'kicked': this.finish('kicked'); return;
      case 'replaced': this.finish('replaced'); return;
      case 'closed': this.finish('closed'); return;
      case 'left': this.finish('left'); return;
    }
    this.onChange();
  }
}
