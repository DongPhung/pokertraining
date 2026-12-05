/**
 * Messages between the PvP client and the room server (JSON over WebSocket).
 * Shared by the browser client, the Node server and the Cloudflare Durable Object.
 */
import type { TableView, HandSummary } from './table';

/** The fixed emoji set; clients send an index, never free text. */
export const EMOJIS = ['👍', '😂', '😮', '😡', '😭', '🔥', '🙏', '👏', '🤔', '😎', '💸', '🍀'] as const;

export const MAX_MSG_BYTES = 1024;

/** Room codes: 6 characters, no look-alikes (0/O, 1/I). */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;

export type ActType = 'fold' | 'check' | 'call' | 'bet' | 'raise';
export type HostCmd = 'start' | 'pause' | 'resume' | 'kick' | 'next' | 'addBot';

export type ClientMsg =
  | { t: 'hello'; name: string; token?: string; seat?: number; buyIn?: number }
  | { t: 'act'; handId: number; a: ActType; to?: number }
  | { t: 'topup'; amount?: number }
  | { t: 'autoTopup'; on: boolean }
  | { t: 'sitOut' }
  | { t: 'sitIn' }
  | { t: 'leave' }
  | { t: 'seat'; seat: number }
  | { t: 'emoji'; e: number }
  | { t: 'host'; cmd: HostCmd; seat?: number }
  | { t: 'ping'; c: number };

export type ErrorCode =
  | 'badMessage' | 'notJoined' | 'alreadyJoined' | 'badName' | 'seatTaken'
  | 'noHand' | 'staleHand' | 'notYourTurn' | 'notSeated' | 'notHost' | 'cannotStart' | 'cannotTopup' | 'cannotMove' | 'slowDown' | 'cannotAddBot' | 'badBuyIn';

export type ServerMsg =
  /** seat null: queued until a bot gives up its seat after the current hand */
  | { t: 'welcome'; code: string; token: string; seat: number | null; resumed: boolean }
  | { t: 'state'; now: number; v: TableView }
  | { t: 'hands'; list: HandSummary[] }
  | { t: 'emoji'; seat: number; e: number }
  | { t: 'roomFull' }
  | { t: 'noRoom' }
  | { t: 'kicked' }
  | { t: 'left' }
  | { t: 'replaced' }
  | { t: 'closed' }
  | { t: 'error'; code: ErrorCode }
  | { t: 'pong'; c: number; s: number };

/** WebSocket close codes used by the server (4000–4999 are free for applications). */
export const CLOSE = {
  normal: 1000,
  roomFull: 4001,
  noRoom: 4002,
  kicked: 4003,
  replaced: 4004,
  closed: 4005,
  tooFast: 4008,
  badMessage: 4009,
} as const;

const ACT_TYPES: readonly string[] = ['fold', 'check', 'call', 'bet', 'raise'];
const HOST_CMDS: readonly string[] = ['start', 'pause', 'resume', 'kick', 'next', 'addBot'];
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x);
const isSeat = (x: unknown): x is number => isInt(x) && x >= 0 && x < 8;

/** Parse and validate one client message; anything unexpected returns null. */
export function parseClientMsg(raw: unknown): ClientMsg | null {
  if (typeof raw !== 'string' || raw.length > MAX_MSG_BYTES) return null;
  let m: Record<string, unknown>;
  try {
    const x = JSON.parse(raw);
    if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
    m = x;
  } catch { return null; }
  switch (m.t) {
    case 'hello': {
      if (typeof m.name !== 'string' || m.name.length > 64) return null;
      if (m.token !== undefined && (typeof m.token !== 'string' || m.token.length > 64)) return null;
      if (m.seat !== undefined && !isSeat(m.seat)) return null;
      if (m.buyIn !== undefined && !isInt(m.buyIn)) return null;
      return { t: 'hello', name: m.name, token: m.token as string | undefined, seat: m.seat as number | undefined, buyIn: m.buyIn as number | undefined };
    }
    case 'act': {
      if (!isInt(m.handId) || typeof m.a !== 'string' || !ACT_TYPES.includes(m.a)) return null;
      if (m.to !== undefined && (!isInt(m.to) || m.to < 0)) return null;
      return { t: 'act', handId: m.handId, a: m.a as ActType, to: m.to as number | undefined };
    }
    case 'topup':
      if (m.amount !== undefined && !isInt(m.amount)) return null;
      return { t: 'topup', amount: m.amount as number | undefined };
    case 'sitOut': case 'sitIn': case 'leave':
      return { t: m.t };
    case 'seat':
      return isSeat(m.seat) ? { t: 'seat', seat: m.seat } : null;
    case 'autoTopup':
      return typeof m.on === 'boolean' ? { t: 'autoTopup', on: m.on } : null;
    case 'emoji':
      return isInt(m.e) && m.e >= 0 && m.e < EMOJIS.length ? { t: 'emoji', e: m.e } : null;
    case 'host':
      if (typeof m.cmd !== 'string' || !HOST_CMDS.includes(m.cmd)) return null;
      if (m.cmd === 'kick' && !isSeat(m.seat)) return null;
      if (m.seat !== undefined && !isSeat(m.seat)) return null;
      return { t: 'host', cmd: m.cmd as HostCmd, seat: m.seat as number | undefined };
    case 'ping':
      return typeof m.c === 'number' && Number.isFinite(m.c) ? { t: 'ping', c: m.c } : null;
    default:
      return null;
  }
}

export function newRoomCode(randInt: (n: number) => number): string {
  let s = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) s += ROOM_CODE_ALPHABET[randInt(ROOM_CODE_ALPHABET.length)];
  return s;
}

export function normalizeRoomCode(raw: string): string | null {
  const s = raw.trim().toUpperCase();
  if (s.length !== ROOM_CODE_LENGTH) return null;
  for (const c of s) if (!ROOM_CODE_ALPHABET.includes(c)) return null;
  return s;
}

/** 128-bit random hex string from the platform CSPRNG. */
export function randomToken(bytes = 16): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}
