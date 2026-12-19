/**
 * Multi-table tournament (MTT) engine: 100 entries, 6-max tables, time-based blind levels with BB ante,
 * table breaking / balancing, seat redraws (2 tables, final table), hand-for-hand on the bubble and
 * payouts with ties split. Pure logic: no UI, no bots, no history. The caller (UI or simulator) drives the
 * clock (`advanceClock`) and plays each table's hands (`startHand` → act on the Hand → `finishHand`).
 *
 * Tables in a hand are never changed: a player may be seated at a table mid-hand (they join next hand), but
 * nobody leaves a table that is in a hand. Breaks that would touch a busy table are deferred, and while a
 * redraw is pending no table starts a hand.
 */
import { Hand } from './game';

export interface MttLevel { sb: number; bb: number; ante: number }

/** Blind levels (BB ante = BB). After the list, each level is +25% (rounded to a nice number). */
export const MTT_LEVELS: MttLevel[] = [
  [500, 1000], [600, 1200], [800, 1600], [1000, 2000], [1250, 2500], [1500, 3000], [2000, 4000], [2500, 5000],
  [3000, 6000], [4000, 8000], [5000, 10000], [6000, 12000], [8000, 16000], [10000, 20000], [12500, 25000],
  [15000, 30000], [20000, 40000], [25000, 50000], [30000, 60000], [40000, 80000], [50000, 100000],
  [60000, 120000], [80000, 160000], [100000, 200000],
].map(([sb, bb]) => ({ sb, bb, ante: bb }));

/** Round to 2 significant digits on a 1/2/2.5/5 grid-ish scale (keeps blinds readable). */
function niceRound(x: number): number {
  const p = Math.pow(10, Math.floor(Math.log10(x)) - 1);
  return Math.round(x / p) * p;
}

/** Level `i` (0-based), extending the table by +25% per level. */
export function mttLevelAt(i: number): MttLevel {
  if (i < MTT_LEVELS.length) return MTT_LEVELS[i];
  let bb = MTT_LEVELS[MTT_LEVELS.length - 1].bb;
  for (let k = MTT_LEVELS.length - 1; k < i; k++) bb = niceRound(bb * 1.25);
  const sb = niceRound(bb / 2);
  return { sb, bb, ante: bb };
}

/** Payout fractions of the prize pool for places 1..15 (sum = 1). */
export const MTT_PAYOUTS: number[] = [0.255, 0.165, 0.12, 0.095, 0.075, 0.06, 0.05, 0.04, 0.035, 0.025, 0.025, 0.025, 0.01, 0.01, 0.01];
export const MTT_BUYIN = 10;

export interface MttPlayer {
  id: number;
  name: string;
  isHero: boolean;
  stack: number;
  /** table id / seat index while alive */
  table: number | null;
  seat: number | null;
  /** finishing place once busted (best place of a tie group), 1 for the winner */
  place: number | null;
  /** places shared with others busted in the same hand-for-hand round (1 = no tie) */
  tie: number;
  /** prize won ("$" units) */
  prize: number;
}

export interface MttTable {
  id: number;
  /** player id per physical seat (null = empty) */
  seats: (number | null)[];
  /** physical seat of the dealer button */
  button: number;
  handNo: number;
  hand: Hand | null;
  /** hand seat -> player id for the current hand */
  seatMap: number[];
  /** hand-for-hand round this table last played */
  h4hRound: number;
  /** the hand in progress was dealt as a hand-for-hand round hand */
  h4hHand: boolean;
}

export type MttEvent =
  | { type: 'level'; level: number; info: MttLevel }
  | { type: 'bust'; player: number; place: number; tie: number; prize: number }
  | { type: 'move'; player: number; from: number; to: number; seat: number; reason: 'balance' | 'break' }
  | { type: 'break'; table: number }
  | { type: 'redraw'; tables: number }
  | { type: 'final' }
  | { type: 'handForHand'; on: boolean }
  | { type: 'itm' }
  | { type: 'over'; winner: number };

export interface MttConfig {
  entries?: number;
  seatsPerTable?: number;
  startStack?: number;
  /** level length in ms of (active) clock time */
  levelMs?: number;
  /** names by player id; id 0 is the hero */
  names?: string[];
  payouts?: number[];
  buyIn?: number;
  /** redraw all seats when the field fits on this many tables (default [2, 1]) */
  redrawAtTables?: number[];
  rng?: () => number;
}

export interface MttSnapshot {
  v: 1;
  cfg: { entries: number; seats: number; startStack: number; levelMs: number; payouts: number[]; buyIn: number; redrawAt: number[] };
  players: MttPlayer[];
  tables: Omit<MttTable, 'hand' | 'seatMap' | 'h4hHand'>[];
  h4hBusts: { pid: number; table: number; start: number }[];
  clockMs: number;
  level: number;
  h4h: boolean;
  h4hRound: number;
  itm: boolean;
  nextTableId: number;
}

export class Mtt {
  readonly entries: number;
  readonly seats: number;
  readonly startStack: number;
  readonly levelMs: number;
  readonly payouts: number[];
  readonly buyIn: number;
  readonly redrawAt: number[];
  rng: () => number;

  players: MttPlayer[] = [];
  tables: MttTable[] = [];
  clockMs = 0;
  level = 0;
  /** hand-for-hand mode (bubble) */
  h4h = false;
  h4hRound = 0;
  /** players busted in the current hand-for-hand round, resolved when every table has played it */
  h4hBusts: { pid: number; table: number; start: number }[] = [];
  itm = false;
  private nextTableId = 0;

  constructor(cfg: MttConfig = {}) {
    this.entries = cfg.entries ?? 100;
    this.seats = cfg.seatsPerTable ?? 6;
    this.startStack = cfg.startStack ?? 200000;
    this.levelMs = cfg.levelMs ?? 120000;
    this.payouts = cfg.payouts ?? MTT_PAYOUTS;
    this.buyIn = cfg.buyIn ?? MTT_BUYIN;
    this.redrawAt = cfg.redrawAtTables ?? [2, 1];
    this.rng = cfg.rng ?? Math.random;
    for (let i = 0; i < this.entries; i++) {
      this.players.push({
        id: i, name: cfg.names?.[i] ?? (i === 0 ? 'Bạn' : `Bot ${i}`), isHero: i === 0,
        stack: this.startStack, table: null, seat: null, place: null, tie: 1, prize: 0,
      });
    }
    // initial seating: shuffle, deal round-robin over the needed tables, random empty seats / button
    const nT = Math.ceil(this.entries / this.seats);
    for (let t = 0; t < nT; t++) this.tables.push(this.newTable());
    const order = this.shuffle(this.players.map(p => p.id));
    order.forEach((pid, k) => this.seatAt(this.tables[k % nT], pid, this.randomEmptySeat(this.tables[k % nT])));
    for (const t of this.tables) t.button = this.randomOccupied(t);
  }

  // ---------------- queries ----------------

  get prizePool(): number { return this.entries * this.buyIn; }
  get paidPlaces(): number { return this.payouts.length; }
  get levelInfo(): MttLevel { return mttLevelAt(this.level); }
  get nextLevelInfo(): MttLevel { return mttLevelAt(this.level + 1); }
  /** ms left in the current level */
  get levelRemainingMs(): number { return (this.level + 1) * this.levelMs - this.clockMs; }

  alive(): MttPlayer[] { return this.players.filter(p => p.place === null); }
  aliveCount(): number { let n = 0; for (const p of this.players) if (p.place === null) n++; return n; }
  get hero(): MttPlayer { return this.players[0]; }
  heroTable(): MttTable | null { const t = this.hero.table; return t === null ? null : this.table(t); }
  table(id: number): MttTable | null { return this.tables.find(t => t.id === id) ?? null; }
  tableCount(t: MttTable): number { return t.seats.reduce<number>((a, s) => a + (s === null ? 0 : 1), 0); }
  isOver(): boolean { return this.aliveCount() <= 1; }
  /** total chips in play (constant) */
  totalChips(): number { return this.entries * this.startStack; }
  avgStack(): number { const n = this.aliveCount(); return n ? this.totalChips() / n : 0; }
  /** alive players by stack, biggest first (rank 1 = chip leader) */
  chipRanking(): MttPlayer[] { return this.alive().sort((a, b) => b.stack - a.stack || a.id - b.id); }
  /** 1-based chip rank of a player (alive) or their finishing place */
  rankOf(pid: number): number {
    const p = this.players[pid];
    if (p.place !== null) return p.place;
    return this.chipRanking().findIndex(x => x.id === pid) + 1;
  }
  /** players still to bust before the money (0 once in the money) */
  toMoney(): number { return Math.max(0, this.aliveCount() - this.paidPlaces); }
  prizeFor(place: number): number { return (this.payouts[place - 1] ?? 0) * this.prizePool; }
  /** a redraw or table break is waiting for busy tables to finish their hands */
  pendingRebalance = false;

  /** Whether this table may deal its next hand now. */
  canStartHand(tableId: number): boolean {
    const t = this.table(tableId);
    if (!t || t.hand || this.isOver() || this.pendingRebalance) return false;
    if (this.tableCount(t) < 2) return false;
    if (this.h4h && t.h4hRound >= this.h4hRound) return false; // already played this round
    return true;
  }

  /** Hand-for-hand: this table has played the round and waits for the others. */
  isWaiting(tableId: number): boolean {
    const t = this.table(tableId);
    return !!t && !t.hand && this.h4h && t.h4hRound >= this.h4hRound;
  }

  // ---------------- clock ----------------

  /** Advance the active clock. Level changes take effect from the next hand dealt. */
  advanceClock(ms: number): MttEvent[] {
    if (ms <= 0 || this.isOver()) return [];
    this.clockMs += ms;
    const lvl = Math.floor(this.clockMs / this.levelMs);
    const ev: MttEvent[] = [];
    while (this.level < lvl) { this.level++; ev.push({ type: 'level', level: this.level, info: this.levelInfo }); }
    return ev;
  }

  // ---------------- hands ----------------

  /** Physical seats in clockwise order starting after `from` (excluding it). */
  private occupiedAfter(t: MttTable, from: number): number[] {
    const out: number[] = [];
    for (let k = 1; k < this.seats; k++) {
      const s = (from + k) % this.seats;
      if (t.seats[s] !== null) out.push(s);
    }
    return out;
  }

  /** Button seat for the table's next hand (moves to the next occupied seat after the first hand). */
  private nextButton(t: MttTable): number {
    if (t.handNo === 0 && t.seats[t.button] !== null) return t.button;
    return this.occupiedAfter(t, t.button)[0];
  }

  /** Player id who would post the big blind next hand at this table. */
  nextBigBlind(t: MttTable): number | null {
    if (this.tableCount(t) < 2) return null;
    const btn = this.nextButton(t);
    const after = this.occupiedAfter(t, btn); // SB, BB, ... (heads-up: [other, btn])
    const bbSeat = this.tableCount(t) === 2 ? after[0] : after[1];
    return t.seats[bbSeat];
  }

  startHand(tableId: number): Hand {
    const t = this.table(tableId);
    if (!t || !this.canStartHand(tableId)) throw new Error(`table ${tableId} cannot start a hand`);
    t.button = this.nextButton(t);
    const order = [t.button, ...this.occupiedAfter(t, t.button)].sort((a, b) => a - b);
    t.seatMap = order.map(s => t.seats[s]!);
    const L = this.levelInfo;
    t.hand = new Hand({
      stacks: t.seatMap.map(pid => this.players[pid].stack),
      button: order.indexOf(t.button), sb: L.sb, bb: L.bb, ante: L.ante, rng: this.rng,
    });
    t.h4hHand = this.h4h;
    if (this.h4h) t.h4hRound = this.h4hRound;
    return t.hand;
  }

  /** Apply a finished hand: stacks, busts, places, then table breaks / balancing / redraws. */
  finishHand(tableId: number): MttEvent[] {
    const t = this.table(tableId);
    const h = t?.hand;
    if (!t || !h) throw new Error(`table ${tableId} has no hand`);
    if (!h.finished) throw new Error('hand not finished');
    const ev: MttEvent[] = [];
    const busted: { pid: number; table: number; start: number }[] = [];
    t.seatMap.forEach((pid, i) => {
      this.players[pid].stack = h.stacks[i];
      if (h.stacks[i] === 0) busted.push({ pid, table: t.id, start: h.startStacks[i] });
    });
    const wasH4h = t.h4hHand;
    t.hand = null;
    t.seatMap = [];
    t.h4hHand = false;
    t.handNo++;
    for (const b of busted) this.unseat(b.pid);

    if (wasH4h && this.h4h) {
      // busts of a hand-for-hand round are placed together once every table has played the round;
      // nobody is moved in the middle of a round
      this.h4hBusts.push(...busted);
      if (!this.h4hRoundDone()) return ev;
      ev.push(...this.resolveBusts(this.h4hBusts));
      this.h4hBusts = [];
      this.h4hRound++;
    } else {
      ev.push(...this.resolveBusts(busted));
      if (this.h4h && !this.h4hRoundDone()) return ev;
    }
    ev.push(...this.rebalance());
    return ev;
  }

  /** every table that can play has played the current hand-for-hand round (and no hand is running) */
  private h4hRoundDone(): boolean {
    return this.tables.every(x => x.hand === null && (x.h4hRound >= this.h4hRound || this.tableCount(x) < 2));
  }

  /**
   * Places for players busted together. Within one table the bigger starting stack places higher; players
   * at the same position of their table's order (hand-for-hand, different tables) tie and split the prizes.
   */
  private resolveBusts(busts: { pid: number; table: number; start: number }[]): MttEvent[] {
    if (!busts.length) return [];
    const ev: MttEvent[] = [];
    const byTable = new Map<number, typeof busts>();
    for (const b of busts) {
      const l = byTable.get(b.table) ?? [];
      l.push(b);
      byTable.set(b.table, l);
    }
    const groups: number[][] = []; // groups[k] = players k-th biggest at their table
    for (const l of byTable.values()) {
      l.sort((a, b) => b.start - a.start);
      l.forEach((b, k) => { (groups[k] ??= []).push(b.pid); });
    }
    // the batch is still counted alive; survivors take places 1..survivors, the batch the next ones
    let place = this.aliveCount() - busts.length + 1;
    for (const g of groups) {
      const places = g.map((_, k) => place + k);
      const pot = places.reduce((a, pl) => a + this.prizeFor(pl), 0);
      for (const pid of g) {
        const p = this.players[pid];
        p.place = place;
        p.tie = g.length;
        p.prize = pot / g.length;
        ev.push({ type: 'bust', player: pid, place, tie: g.length, prize: p.prize });
      }
      place += g.length;
    }
    const alive = this.aliveCount();
    if (alive === 1) {
      const w = this.alive()[0];
      w.place = 1; w.prize = this.prizeFor(1); w.tie = 1;
      if (w.table !== null) this.unseat(w.id);
      ev.push({ type: 'over', winner: w.id });
    }
    if (!this.itm && alive <= this.paidPlaces) { this.itm = true; ev.push({ type: 'itm' }); }
    return ev;
  }

  // ---------------- seating ----------------

  private newTable(): MttTable {
    return { id: this.nextTableId++, seats: new Array(this.seats).fill(null), button: 0, handNo: 0, hand: null, seatMap: [], h4hRound: this.h4hRound, h4hHand: false };
  }
  private shuffle<T>(a: T[]): T[] {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(this.rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  private randomEmptySeat(t: MttTable): number {
    const e = t.seats.map((s, i) => (s === null ? i : -1)).filter(i => i >= 0);
    return e[Math.floor(this.rng() * e.length)];
  }
  private randomOccupied(t: MttTable): number {
    const o = t.seats.map((s, i) => (s === null ? -1 : i)).filter(i => i >= 0);
    return o.length ? o[Math.floor(this.rng() * o.length)] : 0;
  }
  private seatAt(t: MttTable, pid: number, seat: number) {
    if (t.seats[seat] !== null) throw new Error('seat taken');
    t.seats[seat] = pid;
    this.players[pid].table = t.id;
    this.players[pid].seat = seat;
  }
  private unseat(pid: number) {
    const p = this.players[pid];
    const t = p.table === null ? null : this.table(p.table);
    if (t && p.seat !== null && t.seats[p.seat] === pid) t.seats[p.seat] = null;
    p.seat = null;
    p.table = null;
  }

  /** Break tables, balance, redraw. Never touches a table in a hand (except seating someone there). */
  rebalance(): MttEvent[] {
    const ev: MttEvent[] = [];
    if (this.isOver()) { this.pendingRebalance = false; return ev; }
    // drop empty idle tables
    for (const t of this.tables.slice()) {
      if (!t.hand && this.tableCount(t) === 0) this.tables = this.tables.filter(x => x !== t);
    }
    const alive = this.aliveCount();
    const needed = Math.ceil(alive / this.seats);
    this.pendingRebalance = false;
    if (needed < this.tables.length && this.redrawAt.includes(needed)) {
      if (this.tables.some(t => t.hand)) { this.pendingRebalance = true; return ev; }
      ev.push(...this.redraw(needed));
      return ev;
    }
    // break tables while the field fits on fewer
    while (alive <= (this.tables.length - 1) * this.seats) {
      const idle = this.tables.filter(t => !t.hand);
      const fewest = Math.min(...this.tables.map(t => this.tableCount(t)));
      // break the smallest table; prefer an idle one among the smallest, else wait for it
      const cand = idle.filter(t => this.tableCount(t) === fewest).sort((a, b) => b.id - a.id)[0];
      if (!cand) { this.pendingRebalance = true; return ev; }
      ev.push({ type: 'break', table: cand.id });
      const movers = this.shuffle(cand.seats.filter((s): s is number => s !== null));
      this.tables = this.tables.filter(t => t !== cand);
      for (const pid of movers) {
        this.unseat(pid);
        const dest = this.smallestTable(this.tables);
        const seat = this.randomEmptySeat(dest);
        this.seatAt(dest, pid, seat);
        ev.push({ type: 'move', player: pid, from: cand.id, to: dest.id, seat, reason: 'break' });
      }
    }
    // balance: biggest table (idle) gives its next big blind to the smallest table
    for (let guard = 0; guard < 100; guard++) {
      const counts = this.tables.map(t => this.tableCount(t));
      const max = Math.max(...counts), min = Math.min(...counts);
      if (max - min < 2) break;
      const src = this.tables.filter(t => !t.hand && this.tableCount(t) === max).sort((a, b) => a.id - b.id)[0];
      if (!src) break; // retried when the busy big table finishes its hand
      const dest = this.smallestTable(this.tables.filter(t => t !== src));
      const pid = this.nextBigBlind(src)!;
      const from = src.id;
      this.unseat(pid);
      const seat = this.randomEmptySeat(dest);
      this.seatAt(dest, pid, seat);
      ev.push({ type: 'move', player: pid, from, to: dest.id, seat, reason: 'balance' });
    }
    ev.push(...this.updateH4h());
    return ev;
  }

  private smallestTable(ts: MttTable[]): MttTable {
    return ts.slice().sort((a, b) => this.tableCount(a) - this.tableCount(b) || a.id - b.id)[0];
  }

  /** Reseat everyone at random on `n` new tables (balanced), random buttons. */
  private redraw(n: number): MttEvent[] {
    const ev: MttEvent[] = [];
    const pids = this.shuffle(this.alive().map(p => p.id));
    for (const pid of pids) this.unseat(pid);
    this.tables = [];
    for (let k = 0; k < n; k++) this.tables.push(this.newTable());
    pids.forEach((pid, k) => { const t = this.tables[k % n]; this.seatAt(t, pid, this.randomEmptySeat(t)); });
    for (const t of this.tables) t.button = this.randomOccupied(t);
    ev.push({ type: 'redraw', tables: n });
    if (n === 1) ev.push({ type: 'final' });
    ev.push(...this.updateH4h());
    return ev;
  }

  private updateH4h(): MttEvent[] {
    const alive = this.aliveCount();
    const on = alive > this.paidPlaces && alive <= this.paidPlaces + 1 && this.tables.length > 1;
    if (on === this.h4h) return [];
    this.h4h = on;
    if (on) {
      // new round: every table plays it from now on
      this.h4hRound++;
      this.h4hBusts = [];
    }
    return [{ type: 'handForHand', on }];
  }

  // ---------------- persistence ----------------

  /** Snapshot between hands (hands in progress are not saved). */
  toJSON(): MttSnapshot {
    if (this.tables.some(t => t.hand)) throw new Error('snapshot only between hands');
    return {
      v: 1,
      cfg: { entries: this.entries, seats: this.seats, startStack: this.startStack, levelMs: this.levelMs, payouts: this.payouts, buyIn: this.buyIn, redrawAt: this.redrawAt },
      players: this.players.map(p => ({ ...p })),
      tables: this.tables.map(t => ({ id: t.id, seats: t.seats.slice(), button: t.button, handNo: t.handNo, h4hRound: t.h4hRound })),
      h4hBusts: this.h4hBusts.map(b => ({ ...b })),
      clockMs: this.clockMs, level: this.level, h4h: this.h4h, h4hRound: this.h4hRound, itm: this.itm, nextTableId: this.nextTableId,
    };
  }

  static fromJSON(s: MttSnapshot, rng: () => number = Math.random): Mtt {
    const m = new Mtt({ entries: 2, rng }); // placeholder, overwritten below
    const w = m as unknown as Record<string, unknown>;
    w.entries = s.cfg.entries; w.seats = s.cfg.seats; w.startStack = s.cfg.startStack; w.levelMs = s.cfg.levelMs;
    w.payouts = s.cfg.payouts.slice(); w.buyIn = s.cfg.buyIn; w.redrawAt = s.cfg.redrawAt.slice();
    m.players = s.players.map(p => ({ ...p }));
    m.tables = s.tables.map(t => ({ ...t, seats: t.seats.slice(), hand: null, seatMap: [], h4hHand: false }));
    m.h4hBusts = s.h4hBusts.map(b => ({ ...b }));
    m.clockMs = s.clockMs; m.level = s.level; m.h4h = s.h4h; m.h4hRound = s.h4hRound; m.itm = s.itm;
    m.nextTableId = s.nextTableId;
    return m;
  }
}
