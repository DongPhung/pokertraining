/**
 * PvP table rules for the "Chơi với bạn" mode — pure TypeScript, no network, no DOM.
 *
 * The server (P2) wraps one PvpTable per room. Everything a client may see goes through
 * `viewFor(playerId)` and `takeSummaries()`; the deck and other players' hole cards never
 * leave this object unless the cards are shown at showdown.
 *
 * Time is injected (`now`), and the caller drives deadlines with `tick(now)`.
 */
import { type Card, secureShuffledDeck, cryptoRandomInt } from '../engine/cards';
import { Hand, type Action, type Legal, type Street } from '../engine/game';
import { type HudStats, emptyHud, updateHud } from '../engine/cash';
import type { Profile } from '../bot/profiles';
import { BOT_NAMES, BOT_PROFILES, botAction, seededRandInt } from './bots';
import { expertObserve, reviveExpertState, type ExpertState } from '../bot/expert';

export const PVP_SEATS = 8;
export const PVP_SB = 50;
export const PVP_BB = 100;
export const PVP_STACK = 200 * PVP_BB; // 200BB
/** Buy-in a player may bring from their Cash session (self-declared: the server has no accounts). */
export const PVP_MIN_BUYIN = 100 * PVP_BB;
export const PVP_MAX_BUYIN = 5000 * PVP_BB;
export const validBuyIn = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= PVP_MIN_BUYIN && n <= PVP_MAX_BUYIN;
export const ACTION_MS = 30_000;
export const RECONNECT_MS = 120_000;
export const NEXT_HAND_MS = 3_000;
export const SHOWDOWN_HAND_MS = 5_000;
export const TIMEOUTS_TO_SIT_OUT = 2;
export const MAX_NAME = 16;
/** finished-hand summaries kept for a player whose client has not collected them (e.g. offline) */
export const MAX_PENDING_SUMMARIES = 30;

export type JoinError = 'roomFull' | 'seatTaken' | 'badName' | 'alreadySeated' | 'badBuyIn';
export type AddBotError = 'notHost' | 'roomFull' | 'seatTaken';
/** How long a bot "thinks" before acting (uniform in [min, max]). */
export const BOT_MIN_MS = 700;
export const BOT_MAX_MS = 1_800;
export type ActError = 'noHand' | 'staleHand' | 'notYourTurn' | 'notSeated';

export interface PvpPlayer {
  id: string;
  name: string;
  seat: number;
  stack: number;
  buyIns: number;
  /** total chips bought in (net = stack - invested); absent in old snapshots = buyIns * PVP_STACK */
  invested?: number;
  /** sat down with chips carried from the Cash session: top-ups are chosen by the client, never automatic */
  wallet?: boolean;
  joinedAt: number;
  sittingOut: boolean;
  connected: boolean;
  disconnectedAt: number | null;
  timeouts: number;
  autoTopup: boolean;
  leaving: boolean; // left (or kicked/expired) while still in a hand; removed when it ends
  handsPlayed: number;
  hud: HudStats;
  /** server-side bot (added by the host); the profile is never shown to clients */
  bot?: { profile: Profile; /** expert bots: gear + reads on the players (plain JSON, saved with the room) */ expert?: ExpertState };
  /** bot giving its seat to a waiting player once the current hand ends */
  yielding?: boolean;
}

/** Chips a player has bought in so far (snapshots from before variable buy-ins only had full 200BB buy-ins). */
export const investedOf = (p: Pick<PvpPlayer, 'invested' | 'buyIns'>): number => p.invested ?? p.buyIns * PVP_STACK;

/** A player waiting for a bot to give up its seat (the room was full of people + bots). */
export interface PendingJoin { id: string; name: string; at: number; /** the bot giving up its seat */ botId: string; seat: number; buyIn?: number }

export interface PublicSeat {
  seat: number;
  name: string;
  stack: number;
  buyIns: number;
  /** total chips bought in */
  invested: number;
  net: number; // chips, = stack - invested
  isHost: boolean;
  isYou: boolean;
  sittingOut: boolean;
  connected: boolean;
  leaving: boolean;
  needsTopup: boolean;
  inHand: boolean;
  folded: boolean;
  allIn: boolean;
  bet: number; // committed on the current street
  hasCards: boolean;
  /** Only your own cards, or cards shown at showdown. */
  cards?: Card[];
  position?: string;
  /** latest action on the current street (or fold / all-in from earlier streets) */
  act?: { kind: 'check' | 'call' | 'bet' | 'raise' | 'allin' | 'fold'; to: number; latest: boolean };
  hud: HudStats;
  bot: boolean;
}

export interface ResultView {
  handId: number;
  /** table seats that won each pot */
  pots: { amount: number; winners: number[] }[];
  /** net chip change by table seat (only seats that were dealt in) */
  net: Record<number, number>;
  /** cards shown at showdown, by table seat */
  shown: Record<number, Card[]>;
  /** names of the players dealt in, by table seat (a seat may have changed hands since) */
  names: Record<number, string>;
}

export interface TableView {
  you: number | null; // your table seat
  hostSeat: number | null;
  started: boolean;
  paused: boolean;
  phase: 'waiting' | 'hand' | 'between';
  handId: number;
  buttonSeat: number | null;
  sbSeat: number | null;
  bbSeat: number | null;
  street: Street | null;
  board: Card[];
  pot: number;
  toActSeat: number | null;
  deadline: number | null;
  /** between hands: when the next hand is dealt (server time) */
  nextHandAt: number | null;
  /** present only when it is your turn */
  legal?: Legal;
  seats: (PublicSeat | null)[];
  lastResult: ResultView | null;
  blinds: { sb: number; bb: number };
  /** you are waiting for a bot to give you its seat after the current hand */
  waitingSeat: boolean;
}

/** Everything one player is allowed to keep about a finished hand (for the room history). */
export interface HandSummary {
  handId: number;
  ts: number;
  sb: number;
  bb: number;
  /** table seat of each hand index */
  seats: number[];
  names: string[];
  stacks: number[]; // start stacks by hand index
  button: number; // hand index
  actions: { seat: number; type: string; to?: number }[]; // hand indices, voluntary actions only
  board: Card[];
  heroIndex: number; // hand index of the player this summary is for
  /** known hole cards by hand index: your own + shown at showdown */
  known: Record<number, Card[]>;
  net: number[]; // by hand index
}

export interface PvpTiming {
  actionMs: number;
  reconnectMs: number;
  nextHandMs: number;
  showdownMs: number;
  botMinMs: number;
  botMaxMs: number;
}
export const DEFAULT_TIMING: PvpTiming = {
  actionMs: ACTION_MS, reconnectMs: RECONNECT_MS, nextHandMs: NEXT_HAND_MS, showdownMs: SHOWDOWN_HAND_MS,
  botMinMs: BOT_MIN_MS, botMaxMs: BOT_MAX_MS,
};

export interface PvpTableOptions {
  now?: number;
  randInt?: (n: number) => number;
  /** shorter pauses for bot tests; the real rooms use DEFAULT_TIMING */
  timing?: Partial<PvpTiming>;
}

/** Plain-JSON state of a table, for saving in Durable Object storage. */
export interface TableSnapshot {
  v: 1;
  seats: (PvpPlayer | null)[];
  hostId: string | null;
  started: boolean;
  paused: boolean;
  phase: 'waiting' | 'hand' | 'between';
  handId: number;
  handSeats: number[];
  handIds: string[];
  handNames: string[];
  buttonSeat: number;
  deadline: number | null;
  betweenUntil: number | null;
  lastResult: ResultView | null;
  forfeited: number;
  totalBoughtIn: number;
  version: number;
  now: number;
  timing: PvpTiming;
  summaries: Record<string, HandSummary[]>;
  /** the current or last hand, rebuilt by replaying its actions on the same deck */
  hand: { stacks: number[]; button: number; deck: Card[]; actions: { type: string; to?: number }[] } | null;
  // added with bots (absent in older snapshots)
  pending?: PendingJoin[];
  botSeq?: number;
  botActAt?: number | null;
}

/** A seat's latest action on the current street (null if none / only blind posts). */
function lastActionOf(h: Hand, seat: number): PublicSeat['act'] | null {
  let latest = -1;
  for (let i = h.log.length - 1; i >= 0; i--) if (!h.log[i].type.startsWith('post')) { latest = i; break; }
  for (let i = h.log.length - 1; i >= 0; i--) {
    const a = h.log[i];
    if (a.seat !== seat) continue;
    if (a.type === 'fold') return { kind: 'fold', to: 0, latest: i === latest };
    if (a.street !== h.street && !h.finished) return h.allIn[seat] ? { kind: 'allin', to: 0, latest: false } : null;
    if (a.type.startsWith('post')) return null;
    if (a.allIn && a.type !== 'check') return { kind: 'allin', to: a.to, latest: i === latest };
    return { kind: a.type as 'check' | 'call' | 'bet' | 'raise', to: a.to, latest: i === latest };
  }
  return null;
}

export class PvpTable {
  readonly seats: (PvpPlayer | null)[] = new Array(PVP_SEATS).fill(null);
  hostId: string | null = null;
  started = false;
  paused = false;
  phase: 'waiting' | 'hand' | 'between' = 'waiting';
  handId = 0;
  hand: Hand | null = null;
  /** table seat of each hand index of the current/last hand */
  handSeats: number[] = [];
  buttonSeat = -1;
  deadline: number | null = null; // current actor's deadline
  betweenUntil: number | null = null;
  lastResult: ResultView | null = null;
  /** chips that left the table with players who left / were removed (for conservation checks) */
  forfeited = 0;
  totalBoughtIn = 0;
  /** monotonically increasing; bumps on every visible change */
  version = 0;
  /** players waiting for a bot's seat */
  pending: PendingJoin[] = [];
  /** when the bot to act will act */
  botActAt: number | null = null;
  private botSeq = 0;

  private now: number;
  private randInt: (n: number) => number;
  /** uniform [0, 1) from randInt (expert bots' gear clock) */
  private rng01 = () => this.randInt(0x40000000) / 0x40000000;
  readonly timing: PvpTiming;
  private summaries = new Map<string, HandSummary[]>();
  private handIds: string[] = []; // player id per hand index (kept even if they leave)
  private handNames: string[] = [];

  constructor(opts: PvpTableOptions = {}) {
    this.now = opts.now ?? Date.now();
    this.randInt = opts.randInt ?? cryptoRandomInt;
    this.timing = { ...DEFAULT_TIMING, ...opts.timing };
  }

  // ---------------------------------------------------------------- queries

  player(id: string): PvpPlayer | null {
    return this.seats.find(p => p?.id === id) ?? null;
  }
  get players(): PvpPlayer[] { return this.seats.filter((p): p is PvpPlayer => p !== null); }
  get isFull(): boolean { return this.players.length >= PVP_SEATS; }
  get humans(): PvpPlayer[] { return this.players.filter(p => !p.bot); }
  isPending(id: string): boolean { return this.pending.some(q => q.id === id); }

  /** in the current hand (dealt and not yet finished) */
  inHand(p: PvpPlayer): boolean {
    return this.phase === 'hand' && this.handSeats.includes(p.seat) && this.handIds[this.handSeats.indexOf(p.seat)] === p.id;
  }

  private canBeDealt(p: PvpPlayer): boolean {
    return !p.sittingOut && !p.leaving && p.connected && p.stack > 0;
  }

  /** At least two players can be dealt in, and at least one of them is a person (bots never play alone). */
  private canDeal(): boolean {
    const ready = this.players.filter(p => this.canBeDealt(p));
    return ready.length >= 2 && ready.some(p => !p.bot);
  }

  /** Earliest pending deadline, for the server's alarm. */
  nextDeadline(): number | null {
    const ds: number[] = [];
    if (this.deadline !== null) ds.push(this.deadline);
    if (this.betweenUntil !== null) ds.push(this.betweenUntil);
    if (this.botActAt !== null) ds.push(this.botActAt);
    for (const p of this.players) if (p.disconnectedAt !== null) ds.push(p.disconnectedAt + this.timing.reconnectMs);
    return ds.length ? Math.min(...ds) : null;
  }

  chipsInPlay(): number {
    const stacks = this.players.reduce((a, p) => a + p.stack, 0);
    if (this.phase !== 'hand' || !this.hand) return stacks;
    // during a hand, player.stack still holds the start stack; count the hand's state instead
    // (players who left mid-hand are still part of hand.stacks until it ends)
    const inHandNow = this.hand.stacks.reduce((a, b) => a + b, 0) + this.hand.pot;
    const notDealt = this.players.filter(p => !this.inHand(p)).reduce((a, p) => a + p.stack, 0);
    return inHandNow + notDealt;
  }

  // ---------------------------------------------------------------- seating

  /**
   * Sit down. When the table is full of people and bots, a bot gives up its seat: at once if it
   * is not in the current hand, otherwise after the hand (the joiner is queued: `seat: null`).
   */
  join(id: string, rawName: string, seat?: number, now = this.now, buyIn?: number): { ok: true; seat: number | null } | { ok: false; error: JoinError } {
    this.now = now;
    if (this.player(id) || this.isPending(id)) return { ok: false, error: 'alreadySeated' };
    const name = rawName.trim().replace(/\s+/g, ' ');
    if (name.length < 1 || name.length > MAX_NAME) return { ok: false, error: 'badName' };
    if (buyIn !== undefined && !validBuyIn(buyIn)) return { ok: false, error: 'badBuyIn' };
    if (!this.isFull && seat !== undefined && seat >= 0 && seat < PVP_SEATS && this.seats[seat] !== null) return { ok: false, error: 'seatTaken' };
    if (this.isFull) {
      const bots = this.players.filter(p => p.bot && !p.leaving && !p.yielding);
      if (!bots.length) return { ok: false, error: 'roomFull' };
      const free = bots.find(p => !this.inHand(p));
      if (free) { this.removePlayer(free); seat = free.seat; }
      else {
        const b = bots[bots.length - 1];
        b.yielding = true;
        this.pending.push({ id, name, at: now, botId: b.id, seat: b.seat, buyIn });
        this.touch();
        return { ok: true, seat: null };
      }
    }
    return { ok: true, seat: this.seatPlayer(id, name, seat, now, buyIn) };
  }

  private seatPlayer(id: string, name: string, seat: number | undefined, now: number, buyIn?: number): number {
    let s = seat ?? this.seats.findIndex(x => x === null);
    if (s < 0 || s >= PVP_SEATS || this.seats[s] !== null) s = this.seats.findIndex(x => x === null);
    const chips = buyIn ?? PVP_STACK;
    this.seats[s] = {
      id, name, seat: s, stack: chips, buyIns: 1, invested: chips, wallet: buyIn !== undefined, joinedAt: now, sittingOut: false, connected: true,
      disconnectedAt: null, timeouts: 0, autoTopup: false, leaving: false, handsPlayed: 0, hud: emptyHud(),
    };
    this.totalBoughtIn += chips;
    if (!this.hostId) this.hostId = id;
    this.touch();
    this.maybeStartWaiting(now);
    return s;
  }

  /** Host: seat a bot (random hidden style) in an empty seat. */
  addBot(byId: string, seat?: number, now = this.now): { ok: true; seat: number } | { ok: false; error: AddBotError } {
    this.now = now;
    if (byId !== this.hostId) return { ok: false, error: 'notHost' };
    if (this.isFull) return { ok: false, error: 'roomFull' };
    if (seat !== undefined && this.seats[seat] !== null) return { ok: false, error: 'seatTaken' };
    const s = seat ?? this.seats.findIndex(x => x === null);
    const used = new Set(this.players.map(p => p.name.toLowerCase()));
    const name = BOT_NAMES.find(n => !used.has(n.toLowerCase())) ?? `Bot ${this.botSeq + 1}`;
    const id = `bot:${++this.botSeq}`;
    this.seats[s] = {
      id, name, seat: s, stack: PVP_STACK, buyIns: 1, invested: PVP_STACK, joinedAt: now, sittingOut: false, connected: true,
      disconnectedAt: null, timeouts: 0, autoTopup: true, leaving: false, handsPlayed: 0, hud: emptyHud(),
      bot: { profile: BOT_PROFILES[this.randInt(BOT_PROFILES.length)] },
    };
    this.totalBoughtIn += PVP_STACK;
    this.touch();
    this.maybeStartWaiting(now);
    return { ok: true, seat: s };
  }

  /** Voluntary leave (also used for kick and reconnect expiry). Stack is lost. */
  leave(id: string, now = this.now): void {
    this.now = now;
    if (this.cancelPending(id)) return;
    const p = this.player(id);
    if (!p) return;
    this.summaries.delete(id);
    if (this.inHand(p)) {
      p.leaving = true;
      p.connected = false;
      p.disconnectedAt = null;
      this.settle(false);
    } else {
      this.removePlayer(p);
    }
    this.dropBotsIfAlone();
    this.touch();
  }

  /** A queued joiner gave up: the bot keeps its seat (unless someone else is still queued). */
  private cancelPending(id: string): boolean {
    const i = this.pending.findIndex(q => q.id === id);
    if (i < 0) return false;
    const [q] = this.pending.splice(i, 1);
    const b = this.player(q.botId);
    if (b) b.yielding = false;
    this.touch();
    return true;
  }

  /** Bots only play with people: once the last person has left, the bots go too. */
  private dropBotsIfAlone() {
    if (this.players.some(p => !p.bot && !p.leaving) || this.pending.length) return;
    for (const b of this.players) {
      if (!b.bot) continue;
      if (this.inHand(b)) b.leaving = true;
      else this.removePlayer(b);
    }
    if (this.phase === 'hand') this.settle(false);
  }

  kick(byId: string, targetSeat: number, now = this.now): boolean {
    if (byId !== this.hostId) return false;
    const t = this.seats[targetSeat];
    if (!t || t.id === byId) return false;
    this.leave(t.id, now);
    return true;
  }

  disconnect(id: string, now = this.now): void {
    this.now = now;
    if (this.cancelPending(id)) return;
    const p = this.player(id);
    if (!p || p.leaving || !p.connected) return;
    p.connected = false;
    p.disconnectedAt = now;
    this.touch();
  }

  reconnect(id: string, now = this.now): boolean {
    this.now = now;
    const p = this.player(id);
    if (!p || p.leaving) return false;
    p.connected = true;
    p.disconnectedAt = null;
    this.touch();
    this.maybeStartWaiting(now);
    return true;
  }

  sitOut(id: string): void {
    const p = this.player(id);
    if (p && !p.sittingOut) { p.sittingOut = true; this.touch(); }
  }

  sitIn(id: string, now = this.now): void {
    const p = this.player(id);
    if (!p || !p.sittingOut) return;
    p.sittingOut = false;
    p.timeouts = 0;
    this.touch();
    this.maybeStartWaiting(now);
  }

  /**
   * Top up to 200BB. Only when your stack is 0 and you are not in a hand.
   * A player who brought chips from Cash chooses the amount (`amount`); everyone else gets 200BB.
   */
  topup(id: string, now = this.now, amount?: number): boolean {
    const p = this.player(id);
    if (!p || p.leaving || p.stack > 0 || this.inHand(p)) return false;
    const add = p.wallet ? amount : PVP_STACK;
    if (add === undefined || (p.wallet && !validBuyIn(add))) return false;
    p.stack = add;
    p.buyIns++;
    p.invested = investedOf(p) + add;
    this.totalBoughtIn += add;
    this.touch();
    this.maybeStartWaiting(now);
    return true;
  }

  /** Move to an empty seat while not dealt into the current hand. */
  moveSeat(id: string, seat: number): boolean {
    const p = this.player(id);
    if (!p || p.leaving || this.inHand(p) || seat < 0 || seat >= PVP_SEATS || this.seats[seat] !== null) return false;
    this.seats[p.seat] = null;
    p.seat = seat;
    this.seats[seat] = p;
    this.touch();
    return true;
  }

  setAutoTopup(id: string, on: boolean, now = this.now): void {
    const p = this.player(id);
    if (!p) return;
    p.autoTopup = on && !p.wallet; // carried chips are never topped up for you
    if (on && p.stack === 0 && !this.inHand(p)) this.topup(id, now);
    this.touch();
  }

  // ---------------------------------------------------------------- host controls

  start(byId: string, now = this.now): boolean {
    this.now = now;
    if (byId !== this.hostId || this.started) return false;
    if (!this.canDeal()) return false;
    this.started = true;
    this.paused = false;
    this.startHand();
    return true;
  }

  /** Host: deal the next hand now instead of waiting out the pause after a hand. */
  dealNow(byId: string, now = this.now): boolean {
    this.now = now;
    if (byId !== this.hostId || !this.started || this.paused) return false;
    if (this.phase === 'between') { this.betweenUntil = now; this.tick(now); }
    else if (this.phase === 'waiting') this.maybeStartWaiting(now);
    return this.phase === 'hand';
  }

  /** Pause after the current hand (or resume). */
  setPaused(byId: string, paused: boolean, now = this.now): boolean {
    if (byId !== this.hostId || !this.started) return false;
    this.paused = paused;
    this.touch();
    if (!paused) this.maybeStartWaiting(now);
    return true;
  }

  // ---------------------------------------------------------------- play

  act(id: string, handId: number, a: Action, now = this.now): { ok: true } | { ok: false; error: ActError } {
    this.now = now;
    const p = this.player(id);
    if (!p) return { ok: false, error: 'notSeated' };
    if (this.phase !== 'hand' || !this.hand) return { ok: false, error: 'noHand' };
    if (handId !== this.handId) return { ok: false, error: 'staleHand' };
    if (this.handSeats[this.hand.toAct] !== p.seat || this.handIds[this.hand.toAct] !== id) return { ok: false, error: 'notYourTurn' };
    p.timeouts = 0;
    this.hand.act(a);
    this.settle(true);
    return { ok: true };
  }

  /** Process deadlines: action timeouts, reconnect expiry, next hand. */
  tick(now: number): void {
    this.now = now;
    // reconnect grace expired -> treated as leaving
    for (const p of this.players) {
      if (p.disconnectedAt !== null && now >= p.disconnectedAt + this.timing.reconnectMs) this.leave(p.id, now);
    }
    // one bot decision per tick (keeps each server invocation short; the next one is due right away)
    if (this.phase === 'hand' && this.hand && this.botActAt !== null && now >= this.botActAt) this.botTurn();
    // action timeout (loop: several timeouts can be overdue after a long sleep)
    let guard = 0;
    while (this.phase === 'hand' && this.hand && this.deadline !== null && now >= this.deadline && guard++ < 64) {
      const actor = this.seats[this.handSeats[this.hand.toAct]];
      if (actor?.bot && this.handIds[this.hand.toAct] === actor.id) break; // bots act through botActAt
      if (actor) {
        actor.timeouts++;
        if (actor.timeouts >= TIMEOUTS_TO_SIT_OUT) actor.sittingOut = true;
      }
      // fold, or check when checking is free (Hand turns an unnecessary fold into a check)
      this.hand.act({ type: 'fold' });
      this.settle(true);
    }
    if (this.phase === 'between' && this.betweenUntil !== null && now >= this.betweenUntil) {
      this.betweenUntil = null;
      if (this.started && !this.paused && this.canDeal()) this.startHand();
      else { this.phase = 'waiting'; this.touch(); }
    }
  }

  // ---------------------------------------------------------------- views

  viewFor(id: string | null): TableView {
    const me = id ? this.player(id) : null;
    const h = this.phase === 'hand' ? this.hand : null;
    const pos = this.hand && this.phase !== 'waiting' ? this.hand.positionNames() : [];
    const seats: (PublicSeat | null)[] = this.seats.map((p, s) => {
      if (!p) return null;
      const hi = this.handIndexOf(p);
      const dealt = hi >= 0 && this.phase === 'hand';
      const ps: PublicSeat = {
        seat: s, name: p.name, stack: dealt && h ? h.stacks[hi] : p.stack, buyIns: p.buyIns, invested: investedOf(p),
        net: p.stack - investedOf(p), // as of the start of the current hand
        isHost: p.id === this.hostId, isYou: p.id === id, sittingOut: p.sittingOut, connected: p.connected,
        leaving: p.leaving, needsTopup: p.stack === 0 && !dealt, inHand: dealt,
        folded: dealt && h ? h.folded[hi] : false, allIn: dealt && h ? h.allIn[hi] : false,
        bet: dealt && h ? h.streetBet[hi] : 0, hasCards: dealt && h ? !h.folded[hi] : false,
        hud: { ...p.hud }, bot: !!p.bot,
      };
      if (hi >= 0 && this.phase !== 'waiting') ps.position = pos[hi];
      if (dealt && h) { const a = lastActionOf(h, hi); if (a) ps.act = a; }
      if (dealt && h && p.id === id) ps.cards = h.hole[hi].slice();
      return ps;
    });
    // shown cards of the last finished hand
    const shownRes = this.phase === 'between' ? this.resultForView() : null;
    if (shownRes) {
      for (const [s, c] of Object.entries(shownRes.shown)) {
        const ps = seats[Number(s)];
        if (ps) ps.cards = c.slice();
      }
      if (me && this.hand) {
        const hi = this.handIndexOf(me);
        const ps = seats[me.seat];
        if (hi >= 0 && ps && !ps.cards) ps.cards = this.hand.hole[hi].slice();
      }
    }
    const view: TableView = {
      you: me ? me.seat : null,
      hostSeat: this.player(this.hostId ?? '')?.seat ?? null,
      started: this.started,
      paused: this.paused,
      phase: this.phase,
      handId: this.handId,
      buttonSeat: this.buttonSeat >= 0 && this.phase !== 'waiting' ? this.buttonSeat : null,
      sbSeat: this.hand && this.phase !== 'waiting' ? this.handSeats[this.hand.sbSeat] : null,
      bbSeat: this.hand && this.phase !== 'waiting' ? this.handSeats[this.hand.bbSeat] : null,
      street: h ? h.street : null,
      board: this.hand && this.phase !== 'waiting' ? this.hand.board.slice() : [],
      pot: h ? h.pot : 0,
      toActSeat: h ? this.handSeats[h.toAct] : null,
      deadline: h ? this.deadline : null,
      nextHandAt: this.phase === 'between' ? this.betweenUntil : null,
      seats,
      lastResult: this.phase === 'between' ? this.resultForView() : null,
      blinds: { sb: PVP_SB, bb: PVP_BB },
      waitingSeat: !!id && this.isPending(id),
    };
    if (h && me && this.handSeats[h.toAct] === me.seat && this.handIds[h.toAct] === me.id) view.legal = h.legal();
    return view;
  }

  /** Summaries of finished hands for this player, removed once taken. */
  takeSummaries(id: string): HandSummary[] {
    const s = this.summaries.get(id) ?? [];
    this.summaries.delete(id);
    return s;
  }

  // ---------------------------------------------------------------- persistence

  toJSON(): TableSnapshot {
    const h = this.hand;
    return structuredClone({
      v: 1 as const,
      seats: this.seats, hostId: this.hostId, started: this.started, paused: this.paused, phase: this.phase,
      handId: this.handId, handSeats: this.handSeats, handIds: this.handIds, handNames: this.handNames,
      buttonSeat: this.buttonSeat, deadline: this.deadline, betweenUntil: this.betweenUntil, lastResult: this.lastResult,
      forfeited: this.forfeited, totalBoughtIn: this.totalBoughtIn, version: this.version, now: this.now,
      timing: this.timing, summaries: Object.fromEntries(this.summaries),
      pending: this.pending, botSeq: this.botSeq, botActAt: this.botActAt,
      hand: h ? {
        stacks: h.startStacks.slice(), button: h.button, deck: h.deckOrder.slice(),
        actions: h.log.filter(a => !a.type.startsWith('post')).map(a => (a.type === 'bet' || a.type === 'raise' ? { type: a.type, to: a.to } : { type: a.type })),
      } : null,
    });
  }

  static fromJSON(snap: TableSnapshot, opts: Omit<PvpTableOptions, 'now' | 'timing'> = {}): PvpTable {
    if (snap.v !== 1) throw new Error('unknown snapshot version');
    const t = new PvpTable({ now: snap.now, randInt: opts.randInt, timing: snap.timing });
    const s = structuredClone(snap);
    for (let i = 0; i < PVP_SEATS; i++) t.seats[i] = s.seats[i] ?? null;
    t.hostId = s.hostId; t.started = s.started; t.paused = s.paused; t.phase = s.phase; t.handId = s.handId;
    t.handSeats = s.handSeats; t.handIds = s.handIds; t.handNames = s.handNames; t.buttonSeat = s.buttonSeat;
    t.deadline = s.deadline; t.betweenUntil = s.betweenUntil; t.lastResult = s.lastResult;
    t.forfeited = s.forfeited; t.totalBoughtIn = s.totalBoughtIn; t.version = s.version;
    t.summaries = new Map(Object.entries(s.summaries));
    t.pending = s.pending ?? []; t.botSeq = s.botSeq ?? 0; t.botActAt = s.botActAt ?? null;
    if (s.hand) {
      const h = new Hand({ stacks: s.hand.stacks, button: s.hand.button, sb: PVP_SB, bb: PVP_BB, ante: 0, deck: s.hand.deck });
      for (const a of s.hand.actions) {
        if (h.finished) break;
        h.act(a.type === 'bet' || a.type === 'raise' ? { type: a.type, to: a.to } : { type: a.type as Action['type'] });
      }
      t.hand = h;
    }
    return t;
  }

  // ---------------------------------------------------------------- internals

  /** The last result without net / cards for seats someone else has taken since (a bot gave its seat). */
  private resultForView(): ResultView | null {
    const r = this.lastResult;
    if (!r) return null;
    const out = structuredClone(r);
    for (const k of Object.keys(out.net)) {
      const s = Number(k);
      const hi = this.handSeats.indexOf(s);
      if (this.seats[s] && this.seats[s]!.id !== this.handIds[hi]) { delete out.net[s]; delete out.shown[s]; }
    }
    return out;
  }

  private touch() { this.version++; }

  private handIndexOf(p: PvpPlayer): number {
    const hi = this.handSeats.indexOf(p.seat);
    return hi >= 0 && this.handIds[hi] === p.id ? hi : -1;
  }

  private removePlayer(p: PvpPlayer) {
    this.forfeited += p.stack;
    p.stack = 0;
    this.seats[p.seat] = null;
    if (this.hostId === p.id) {
      const next = this.players.filter(x => !x.leaving && !x.bot).sort((a, b) => a.joinedAt - b.joinedAt || a.seat - b.seat)[0];
      this.hostId = next ? next.id : null;
    }
    if (this.players.length === 0) { this.started = false; this.paused = false; }
  }

  /** Queued joiners take the seats freed by bots. */
  private seatPending(now: number) {
    while (this.pending.length && !this.isFull) {
      const q = this.pending.shift()!;
      this.seatPlayer(q.id, q.name, q.seat, now, q.buyIn);
    }
  }

  private botTurn() {
    const h = this.hand!;
    const i = h.toAct;
    const p = this.seats[this.handSeats[i]];
    this.botActAt = null;
    if (!p?.bot || p.id !== this.handIds[i]) { this.settle(false); return; }
    let a: Action;
    const ex = p.bot.profile === 'expert' ? { state: (p.bot.expert = reviveExpertState(p.bot.expert, this.rng01)), keys: this.handIds } : null;
    try { a = botAction(h, i, p.bot.profile, seededRandInt(this.randInt(0x100000000)), ex); }
    catch { a = { type: 'fold' }; }
    try { h.act(a); } catch { h.act({ type: 'fold' }); }
    this.settle(true);
  }

  private maybeStartWaiting(now: number) {
    this.now = now;
    if (this.phase === 'waiting' && this.started && !this.paused && this.canDeal()) this.startHand();
  }

  private startHand() {
    const dealt = this.players.filter(p => this.canBeDealt(p)).sort((a, b) => a.seat - b.seat);
    if (!this.canDeal()) { this.phase = 'waiting'; this.touch(); return; }
    // button: first dealt seat clockwise after the previous button (random at the first hand)
    let btn: PvpPlayer;
    if (this.buttonSeat < 0) btn = dealt[this.randInt(dealt.length)];
    else btn = dealt.find(p => p.seat > this.buttonSeat) ?? dealt[0];
    this.buttonSeat = btn.seat;
    this.handSeats = dealt.map(p => p.seat);
    this.handIds = dealt.map(p => p.id);
    this.handNames = dealt.map(p => p.name);
    this.handId++;
    this.hand = new Hand({
      stacks: dealt.map(p => p.stack), button: dealt.indexOf(btn), sb: PVP_SB, bb: PVP_BB, ante: 0,
      deck: secureShuffledDeck(this.randInt),
    });
    this.phase = 'hand';
    this.lastResult = null;
    this.betweenUntil = null;
    this.settle(true);
  }

  /**
   * After any change during a hand: auto-fold players who left when the action reaches them,
   * close the hand when it is over, otherwise restart the 30 s clock if the actor changed
   * (or always, when `resetClock`).
   */
  private settle(resetClock: boolean) {
    const h = this.hand;
    if (this.phase !== 'hand' || !h) return;
    const before = h.toAct;
    let guard = 0;
    while (!h.finished && guard++ < 64) {
      const p = this.seats[this.handSeats[h.toAct]];
      const gone = !p || p.id !== this.handIds[h.toAct] || p.leaving;
      if (!gone) break;
      h.act({ type: 'fold' });
    }
    if (h.finished) { this.botActAt = null; this.finishHand(); return; }
    if (resetClock || h.toAct !== before || this.deadline === null) {
      this.deadline = this.now + this.timing.actionMs;
      const actor = this.seats[this.handSeats[h.toAct]];
      const { botMinMs: lo, botMaxMs: hi } = this.timing;
      this.botActAt = actor?.bot ? this.now + lo + (hi > lo ? this.randInt(hi - lo + 1) : 0) : null;
    }
    this.touch();
  }

  private finishHand() {
    const h = this.hand!;
    const res = h.result!;
    this.deadline = null;
    // write stacks back; players who left mid-hand forfeit what they had
    const huds: HudStats[] = this.handSeats.map(() => emptyHud());
    updateHud(h, huds);
    // expert bots learn from the hand (actions and the cards shown only)
    this.handSeats.forEach((seat, i) => {
      const p = this.seats[seat];
      if (p && p.id === this.handIds[i] && p.bot?.profile === 'expert') {
        try { p.bot.expert = reviveExpertState(p.bot.expert, this.rng01); expertObserve(p.bot.expert, h, i, this.handIds, this.rng01); } catch { /* never block the table */ }
      }
    });
    this.handSeats.forEach((seat, i) => {
      const p = this.seats[seat];
      if (!p || p.id !== this.handIds[i]) { this.forfeited += h.stacks[i]; return; }
      p.stack = h.stacks[i];
      p.handsPlayed++;
      for (const k of Object.keys(p.hud) as (keyof HudStats)[]) p.hud[k] += huds[i][k];
    });
    // what is shown: on a showdown, winners always; everybody when betting was closed by all-ins
    const shownIdx = new Set<number>();
    const wentToShowdown = res.shown.some(Boolean);
    if (wentToShowdown) {
      const live = h.folded.map((f, i) => (f ? -1 : i)).filter(i => i >= 0);
      const notAllIn = live.filter(i => !h.allIn[i]).length;
      if (notAllIn <= 1 && live.some(i => h.allIn[i])) live.forEach(i => shownIdx.add(i));
      for (const p of res.pots) for (const w of p.winners) if (p.eligible.length > 1) shownIdx.add(w);
    }
    const shown: Record<number, Card[]> = {};
    shownIdx.forEach(i => { shown[this.handSeats[i]] = h.hole[i].slice(); });
    const net: Record<number, number> = {};
    this.handSeats.forEach((s, i) => { net[s] = res.net[i]; });
    this.lastResult = {
      handId: this.handId,
      pots: res.pots.map(p => ({ amount: p.amount, winners: p.winners.map(w => this.handSeats[w]) })),
      net, shown, names: Object.fromEntries(this.handSeats.map((s, i) => [s, this.handNames[i]])),
    };
    // per-player summaries (only for players still at the table)
    const actions = h.log.filter(a => !a.type.startsWith('post')).map(a => (a.type === 'bet' || a.type === 'raise' ? { seat: a.seat, type: a.type, to: a.to } : { seat: a.seat, type: a.type }));
    this.handSeats.forEach((seat, i) => {
      const p = this.seats[seat];
      if (!p || p.id !== this.handIds[i] || p.leaving || p.bot) return;
      const known: Record<number, Card[]> = { [i]: h.hole[i].slice() };
      shownIdx.forEach(j => { known[j] = h.hole[j].slice(); });
      const list = this.summaries.get(p.id) ?? [];
      list.push({
        handId: this.handId, ts: this.now, sb: PVP_SB, bb: PVP_BB, seats: this.handSeats.slice(), names: this.handNames.slice(),
        stacks: h.startStacks.slice(), button: h.button, actions, board: h.board.slice(), heroIndex: i, known, net: res.net.slice(),
      });
      if (list.length > MAX_PENDING_SUMMARIES) list.splice(0, list.length - MAX_PENDING_SUMMARIES);
      this.summaries.set(p.id, list);
    });
    // remove leavers, auto top-up
    for (const p of this.players) {
      if (p.leaving || p.yielding) { this.removePlayer(p); continue; }
      if (p.stack === 0 && p.autoTopup) { p.stack = PVP_STACK; p.buyIns++; p.invested = investedOf(p) + PVP_STACK; this.totalBoughtIn += PVP_STACK; }
    }
    this.seatPending(this.now);
    this.phase = 'between';
    this.betweenUntil = this.now + (wentToShowdown ? this.timing.showdownMs : this.timing.nextHandMs);
    this.touch();
  }
}
