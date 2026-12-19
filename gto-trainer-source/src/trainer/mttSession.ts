/**
 * The hero's side of the 100-player tournament (MTT), without any DOM: creates the tournament (runner with a
 * hidden random type per bot), starts / finishes the hero's real hands at their table, gives the advisor the
 * tournament context (field ICM, remaining payouts, per-seat types), keeps the expert bots' reads by PLAYER id
 * (so they survive table moves), counts which bots sat with the hero (for the reveal at the end), builds the
 * MTT context of each recorded hand, and saves / restores the whole session between hero hands.
 *
 * Time only moves through `tick` (→ MttRunner.tick); the UI calls it with real elapsed time while the mode is
 * active and the page is visible. A hand in progress is never saved: a restore resumes from the last save.
 */
import type { Hand } from '../engine/game';
import { Mtt, type MttConfig, type MttEvent, type MttPlayer, type MttSnapshot, type MttTable } from '../engine/mtt';
import { MttRunner, type MttRunnerPace } from '../sim/mttSim';
import type { Profile } from '../bot/profiles';
import { pickTourProfiles, type TourBotsMode } from '../bot/tourProfiles';
import { expertObserve, expertView, newExpertState, reviveExpertState, type ExpertState } from '../bot/expert';
import type { ExpertView } from '../bot/profileBend';
import type { AdvisorCtx } from '../bot/advisor';
import type { SessionStats } from './trainer';
import { pushMttRecent, type HandRecord, type MttHandContext } from './records';

export const MTT_SAVE_KEY = 'gtoft.v1.mtt.save';

/**
 * 99 bot nicknames for the 100-player field (index k → player id k + 1). Neutral on purpose: a name never
 * hints at the bot's hidden type. Short enough for a 360 px seat plate.
 */
export const MTT_BOT_NAMES: readonly string[] = [
  'Akira', 'Mei', 'Sora', 'Ren', 'Yuki', 'Haru', 'Kai', 'Nao', 'Rin', 'Taro',
  'Emi', 'Hana', 'Kenji', 'Riku', 'Mika', 'Sho', 'Aoi', 'Daichi', 'Nori', 'Yuna',
  'Minh', 'Lan', 'Huy', 'Linh', 'Nam', 'Mai', 'Tuấn', 'Vy', 'Khoa', 'Trang',
  'Bảo', 'Ngọc', 'Phong', 'Thảo', 'Long', 'Hiếu', 'Quân', 'Duy', 'An', 'Chi',
  'Leo', 'Max', 'Noah', 'Mia', 'Zoe', 'Liam', 'Ella', 'Finn', 'Ivy', 'Owen',
  'Luca', 'Nina', 'Omar', 'Iris', 'Theo', 'Ada', 'Eli', 'Rosa', 'Hugo', 'Lena',
  'Jonas', 'Elsa', 'Marco', 'Sofia', 'Diego', 'Inês', 'Pablo', 'Lucía', 'Mateo', 'Clara',
  'Felix', 'Greta', 'Oskar', 'Freya', 'Anton', 'Vera', 'Igor', 'Dasha', 'Pavel', 'Mira',
  'Yusuf', 'Leila', 'Ravi', 'Priya', 'Arjun', 'Meera', 'Sami', 'Nadia', 'Tomás', 'Eva',
  'Jin', 'Seo-yun', 'Minho', 'Hyun', 'Wei', 'Lin', 'Chen', 'Bo', 'Xiu',
];

/** Names by player id (0 = hero "Bạn"), shuffled so the same nickname lands on a different type each time. */
export function mttNames(rng: () => number, entries = 100): string[] {
  const pool = MTT_BOT_NAMES.slice();
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  const out = ['Bạn'];
  for (let i = 1; i < entries; i++) out.push(pool[i - 1] ?? `Bot ${i}`);
  return out;
}

const zeroStats = (): SessionStats => ({ graded: 0, good: 0, mistakes: 0, evLoss: 0 });

/** The hero's hand in progress at their table. Everything the advisor needs is frozen at the deal. */
export interface HeroHand {
  hand: Hand;
  tableId: number;
  /** hand seat → player id */
  seatMap: number[];
  heroSeat: number;
  /** names by hand seat */
  names: string[];
  /** expert read keys by hand seat (player ids as strings: stable across table moves) */
  keys: string[];
  /** hidden type by hand seat (the hero's seat is 'gto') */
  profiles: Profile[];
  /** stacks of every alive player at the other tables, frozen at the deal */
  field: number[];
  /** remaining payouts of the whole tournament (fractions of the pool, 1st first) */
  payouts: number[];
  /** table slot per hand seat (0 = bottom = hero, clockwise by physical seat) */
  slots: number[];
  /** slots of the physical seats that were empty at the deal */
  emptySlots: number[];
  /** tournament context of the hand (stored with the recorded hand) */
  ctx: MttHandContext;
}

export interface MttSessionSave {
  v: 1;
  mtt: MttSnapshot;
  profiles: Profile[];
  pace: MttRunnerPace;
  /** hands each bot was dealt at the hero's table, by player id */
  seen: Record<string, number>;
  /** expert bots' states by player id */
  experts: Record<string, ExpertState>;
  heroHands: number;
  stats: SessionStats;
  statsBB: SessionStats;
  startedTs: number;
  savedTs: number;
}

export interface MttSessionOptions {
  rng: () => number;
  /** bot types: random hidden types (default) or all GTO */
  mode?: TourBotsMode;
  /** tournament overrides (tests: smaller fields) */
  config?: MttConfig;
}

/** Why the hero's table can't deal right now. */
export type HeroWait = 'none' | 'h4h' | 'rebalance' | 'short' | 'out' | 'resolving' | 'over';

export class MttSession {
  readonly runner: MttRunner;
  readonly rng: () => number;
  /** hands dealt to each bot at the hero's table (player id → hands) */
  seen: Record<number, number> = {};
  /** expert bots' gear and reads, by player id (persist across table moves) */
  experts: Record<number, ExpertState> = {};
  heroHands = 0;
  /** trainer results of this tournament ($ = ICM spots, bb = deep spots) */
  stats: SessionStats = zeroStats();
  statsBB: SessionStats = zeroStats();
  startedTs = Date.now();
  cur: HeroHand | null = null;

  private constructor(runner: MttRunner, rng: () => number) {
    this.runner = runner;
    this.rng = rng;
  }

  static create(opts: MttSessionOptions): MttSession {
    const rng = opts.rng;
    const entries = opts.config?.entries ?? 100;
    const names = opts.config?.names ?? mttNames(rng, entries);
    const runner = new MttRunner({ config: { ...opts.config, names }, rng, profiles: pickTourProfiles(entries, opts.mode ?? 'random', rng) });
    return new MttSession(runner, rng);
  }

  get mtt(): Mtt { return this.runner.mtt; }
  get profiles(): Profile[] { return this.runner.profiles; }
  get hero(): MttPlayer { return this.mtt.hero; }

  // ---------------- state of the hero ----------------

  /** the hero has a finishing place (busted, or won) */
  heroDone(): boolean { return this.hero.place !== null; }
  /** the hero busted in a hand-for-hand round that the other tables haven't finished: place still pending */
  heroResolving(): boolean { return this.hero.place === null && this.hero.table === null; }

  heroTable(): MttTable | null { return this.mtt.heroTable(); }

  waitReason(): HeroWait {
    const m = this.mtt;
    if (m.isOver()) return 'over';
    if (this.heroDone()) return 'out';
    if (this.heroResolving()) return 'resolving';
    const t = this.heroTable();
    if (!t) return 'resolving';
    if (t.hand) return 'none';
    // defensive: a deferred break / redraw only waits for a table in a hand; with none in a hand, do it now
    if (m.pendingRebalance && !m.tables.some(x => x.hand)) m.rebalance();
    if (m.pendingRebalance) return 'rebalance';
    if (m.tableCount(t) < 2) return 'short';
    if (m.isWaiting(t.id)) return 'h4h';
    return m.canStartHand(t.id) ? 'none' : 'rebalance';
  }

  canStartHeroHand(): boolean { return !this.cur && this.waitReason() === 'none'; }

  // ---------------- clock ----------------

  /** Advance the active tournament clock (simulated tables deal as they fall due). */
  tick(ms: number): MttEvent[] {
    if (!(ms > 0) || this.mtt.isOver()) return [];
    return this.runner.tick(ms);
  }

  // ---------------- the hero's hands ----------------

  /** Deal the hero's next hand (must be allowed by canStartHeroHand). Freezes the advisor context. */
  startHeroHand(): HeroHand {
    if (this.cur) throw new Error('hero hand already running');
    const m = this.mtt;
    const t = this.heroTable();
    if (!t || !this.canStartHeroHand()) throw new Error('hero table cannot deal');
    // context before the deal (the hand's own level / stacks)
    const L = m.levelInfo;
    const ctx: MttHandContext = {
      level: m.level + 1, sb: L.sb, bb: L.bb, ante: L.ante, table: t.id, seat: this.hero.seat ?? 0,
      alive: m.aliveCount(), rank: m.rankOf(0), avgStack: Math.round(m.avgStack()),
      inMoney: m.itm, handForHand: m.h4h, ts: Date.now(),
    };
    const hand = m.startHand(t.id);
    const seatMap = t.seatMap.slice();
    const heroSeat = seatMap.indexOf(0);
    const S = m.seats;
    const heroPhys = this.hero.seat ?? 0;
    const slotOf = (phys: number) => (phys - heroPhys + S) % S;
    const slots = seatMap.map(pid => slotOf(m.players[pid].seat ?? 0));
    const emptySlots: number[] = [];
    for (let p = 0; p < S; p++) if (t.seats[p] === null) emptySlots.push(slotOf(p));
    const field = m.players.filter(p => p.place === null && p.table !== t.id && p.stack > 0).map(p => p.stack);
    const cur: HeroHand = {
      hand, tableId: t.id, seatMap, heroSeat,
      names: seatMap.map(pid => m.players[pid].name),
      keys: seatMap.map(pid => String(pid)),
      profiles: seatMap.map(pid => (pid === 0 ? 'gto' : this.profiles[pid] ?? 'gto')),
      field,
      payouts: m.payouts.slice(0, m.aliveCount()),
      slots, emptySlots, ctx,
    };
    for (const pid of seatMap) if (pid !== 0) this.seen[pid] = (this.seen[pid] ?? 0) + 1;
    this.cur = cur;
    return cur;
  }

  /**
   * Apply the hero's finished hand: expert bots learn from it, stacks / busts / moves in the tournament,
   * the hand's active duration feeds the simulated tables' pace, and a 1 ms tick lets hand-for-hand tables
   * that waited for this one go on. Returns the events (the caller saves the session afterwards).
   */
  finishHeroHand(activeMs: number): MttEvent[] {
    const cur = this.cur;
    if (!cur) throw new Error('no hero hand');
    const h = cur.hand;
    if (!h.finished) throw new Error('hand not finished');
    for (let seat = 0; seat < h.n; seat++) {
      const st = this.expertState(seat);
      if (st) expertObserve(st, h, seat, cur.keys, this.rng);
    }
    const ev = this.mtt.finishHand(cur.tableId);
    this.cur = null;
    this.heroHands++;
    const r = this.runner;
    if (r.itmAtMs === null && ev.some(e => e.type === 'itm')) r.itmAtMs = this.mtt.clockMs;
    if (r.endAtMs === null && this.mtt.isOver()) r.endAtMs = this.mtt.clockMs;
    r.recordHeroHandDuration(activeMs);
    ev.push(...this.tick(1));
    return ev;
  }

  // ---------------- advisor ----------------

  /** Hidden type of a hand seat in the hero's current hand ('gto' for the hero / unknown). */
  seatProfile(seat: number): Profile {
    return this.cur?.profiles[seat] ?? 'gto';
  }

  /** The expert bot's state for a hand seat of the current hand (null if not an expert bot). */
  expertState(seat: number): ExpertState | null {
    const cur = this.cur;
    if (!cur || seat === cur.heroSeat || cur.profiles[seat] !== 'expert') return null;
    const pid = cur.seatMap[seat];
    return (this.experts[pid] ??= newExpertState(this.rng));
  }

  /** What an expert bot sees at its decision (tournament ICM through the field and remaining payouts). */
  expertView(h: Hand, seat: number): ExpertView | null {
    const st = this.expertState(seat);
    const cur = this.cur;
    return st && cur ? expertView(st, h, seat, cur.keys, cur.payouts, cur.field) : null;
  }

  /**
   * Advisor context for the hero's hand: bots bend toward their hidden type (profiles / expert); the caller
   * strips those for the hero's own advice and the hand model, exactly as at the final table.
   */
  advisorCtx(rng: () => number, expert?: AdvisorCtx['expert']): AdvisorCtx {
    const cur = this.cur;
    if (!cur) return { payouts: this.mtt.payouts.slice(0, this.mtt.aliveCount()), rng };
    return { payouts: cur.payouts, field: cur.field, rng, profiles: cur.profiles, hero: cur.heroSeat, expert };
  }

  // ---------------- end of the tournament ----------------

  /** Play simulated hands after the hero is out; clears the save once the tournament is over. */
  fastForwardStep(maxHands = 120): { done: boolean; alive: number; events: MttEvent[] } {
    const r = this.runner.fastForwardStep(maxHands);
    if (r.done) MttSession.clearSave();
    return { done: r.done, alive: r.alive, events: r.events };
  }

  /** Bots that were dealt in at the hero's table, most hands first, with their (now revealed) type. */
  revealList(): { pid: number; name: string; hands: number; profile: Profile }[] {
    return Object.entries(this.seen)
      .map(([k, hands]) => { const pid = Number(k); return { pid, name: this.mtt.players[pid]?.name ?? '?', hands, profile: this.profiles[pid] ?? 'gto' }; })
      .filter(x => x.pid !== 0 && x.hands > 0)
      .sort((a, b) => b.hands - a.hands || a.pid - b.pid);
  }

  /** Finished players by place (ties share the best place), best first. */
  standings(maxPlace = Infinity): MttPlayer[] {
    return this.mtt.players.filter(p => p.place !== null && p.place <= maxPlace).sort((a, b) => a.place! - b.place! || a.id - b.id);
  }

  // ---------------- persistence ----------------

  /** Plain-JSON state between hero hands (throws while the hero's hand runs). */
  toSave(): MttSessionSave {
    if (this.cur) throw new Error('hero hand in progress');
    return {
      v: 1,
      mtt: this.mtt.toJSON(),
      profiles: this.profiles.slice(),
      pace: this.runner.paceState(),
      seen: Object.fromEntries(Object.entries(this.seen)),
      experts: Object.fromEntries(Object.entries(this.experts)),
      heroHands: this.heroHands,
      stats: { ...this.stats }, statsBB: { ...this.statsBB },
      startedTs: this.startedTs, savedTs: Date.now(),
    };
  }

  /** Save to localStorage between hands (no-op while a hero hand runs or once the tournament is over). */
  save(): boolean {
    if (this.cur || this.mtt.tables.some(t => t.hand)) return false;
    if (this.mtt.isOver()) { MttSession.clearSave(); return false; }
    try { localStorage.setItem(MTT_SAVE_KEY, JSON.stringify(this.toSave())); return true; } catch { return false; }
  }

  static fromSave(s: MttSessionSave, rng: () => number): MttSession {
    const mtt = Mtt.fromJSON(s.mtt, rng);
    const runner = new MttRunner({ mtt, profiles: s.profiles.slice(), rng });
    runner.restorePace(s.pace);
    const x = new MttSession(runner, rng);
    for (const [k, v] of Object.entries(s.seen ?? {})) if (typeof v === 'number') x.seen[Number(k)] = v;
    for (const [k, v] of Object.entries(s.experts ?? {})) x.experts[Number(k)] = reviveExpertState(v, rng);
    x.heroHands = s.heroHands ?? 0;
    x.stats = { ...zeroStats(), ...s.stats };
    x.statsBB = { ...zeroStats(), ...s.statsBB };
    x.startedTs = s.startedTs ?? Date.now();
    return x;
  }

  /** The saved session, if any (null when missing, unreadable or already over). */
  static load(): MttSessionSave | null {
    try {
      const raw = localStorage.getItem(MTT_SAVE_KEY);
      if (!raw) return null;
      const s = JSON.parse(raw) as MttSessionSave;
      if (!s || s.v !== 1 || !s.mtt || !Array.isArray(s.mtt.players) || !Array.isArray(s.profiles)) return null;
      if (s.mtt.players.filter(p => p.place === null).length <= 1) return null;
      return s;
    } catch { return null; }
  }

  static restore(rng: () => number): MttSession | null {
    const s = MttSession.load();
    if (!s) return null;
    try { return MttSession.fromSave(s, rng); } catch { return null; }
  }

  static clearSave(): void {
    try { localStorage.removeItem(MTT_SAVE_KEY); } catch { /* ignore */ }
  }
}

/**
 * Store a finished hero hand of the MTT: only in the 10-hand MTT ring — never in the 120-hand history and
 * never in the per-situation stats.
 */
export function recordMttHand(rec: HandRecord, ctx: MttHandContext): void {
  pushMttRecent({ ...rec, mtt: { ...ctx } });
}
