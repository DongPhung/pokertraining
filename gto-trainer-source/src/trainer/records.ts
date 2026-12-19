import type { Feedback, Grade, DecisionFacts } from './trainer';
import type { Advice, GridLayer } from '../bot/advisor';
import { Hand, type Action } from '../engine/game';

/** A feedback entry stripped to plain JSON (for localStorage and the hand review). */
export interface StoredFeedback {
  decisionIdx: number; // index into HandRecord.actions of the action this graded
  handNo: number;
  street: number;
  handName: string;
  position: string;
  chosen: string;
  grade: Grade;
  title: string;
  detail: string;
  evLoss: number;
  category: string;
  unit?: '$' | 'bb';
  facts?: DecisionFacts;
  advice: StoredAdvice;
  /** graded against the EV vs the bots (exploit) instead of GTO */
  basis?: 'exploit';
}

export interface StoredAdvice {
  source: Advice['source'];
  kind: Advice['kind'];
  note: string;
  exact?: boolean;
  restLabel?: string;
  handClass: number;
  options: { key: string; label: string; freq: number; ev?: number }[];
  unit?: '$' | 'bb';
  game?: 'tour' | 'cash';
  exploit?: Advice['exploit'];
  layers?: { label: string; color: string; freq: number[] }[];
  present?: number[];
  equity?: number;
  quality?: Advice['quality'];
}

export interface HandRecord {
  id: number;
  game?: 'tour' | 'cash';
  ts: number;
  handNo: number;
  level: number;
  sb: number; bb: number; ante: number;
  stacks: number[];
  button: number;
  deck: number[];
  actions: { seat: number; type: string; to?: number }[];
  names: string[];
  slots: number[];
  /** seats drawn without a player: busted (final table) or empty physical seats (`empty`, MTT) */
  ghosts: { slot: number; name: string; text: string; empty?: boolean }[];
  heroSeat: number;
  heroNet: number;
  resultText: string;
  feedback: StoredFeedback[];
}

export interface CatStat { n: number; good: number; mistakes: number; evLoss: number }
export type StatsByCat = Record<string, CatStat>;

export const CATEGORIES = [
  'Mở push/fold (≤15bb)',
  'Gọi all-in (≤15bb)',
  'Mở 15–50bb',
  'Đối mặt open-raise',
  'Gọi open-shove',
  'Đối mặt 3bet all-in',
  'Flop (HU)',
  'Turn (HU)',
  'River (HU)',
  'Cash: RFI',
  'Cash: đối mặt open',
  'Cash: đối mặt 3bet',
  'Cash: đối mặt 4bet',
  'Cash: đối mặt 5bet',
  'Cash: flop (HU)',
  'Cash: turn (HU)',
  'Cash: river (HU)',
  'Cash khai thác: preflop',
  'Cash khai thác: flop',
  'Cash khai thác: turn',
  'Cash khai thác: river',
];
export const isCashCategory = (c: string) => c.startsWith('Cash');

export function categoryOfFeedback(f: Feedback): string {
  const a = f.advice;
  if (a.source !== 'solver') return 'Ước lượng';
  if (f.basis === 'exploit') return `Cash khai thác: ${['preflop', 'flop', 'turn', 'river'][f.street] ?? 'river'}`;
  // the raise-ladder kinds come from the cash data, or (game 'tour') the deep tournament data (> 50bb, BB ante)
  const ladder = a.game === 'tour' ? 'Giải đấu sâu' : 'Cash';
  switch (a.kind) {
    case 'rfi': return `${ladder}: RFI`;
    case 'vsOpen': return `${ladder}: đối mặt open`;
    case 'vs3bet': return `${ladder}: đối mặt 3bet`;
    case 'vs4bet': return `${ladder}: đối mặt 4bet`;
    case 'vs5bet': return `${ladder}: đối mặt 5bet`;
    case 'open': return a.exact ? CATEGORIES[0] : CATEGORIES[2];
    case 'call': return a.exact ? CATEGORIES[1] : CATEGORIES[4];
    case 'vsRaise': return CATEGORIES[3];
    case 'vsReshove': return CATEGORIES[5];
    case 'postflop':
      if (a.game === 'cash') return f.street === 1 ? 'Cash: flop (HU)' : f.street === 2 ? 'Cash: turn (HU)' : 'Cash: river (HU)';
      return f.street === 1 ? 'Flop (HU)' : f.street === 2 ? 'Turn (HU)' : 'River (HU)';
    default: return 'Khác';
  }
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const layerOut = (l: GridLayer) => ({ label: l.label, color: l.color, freq: Array.from(l.freq, r3) });

export function storeFeedback(f: Feedback, decisionIdx: number): StoredFeedback {
  const a = f.advice;
  return {
    decisionIdx, handNo: f.handNo, street: f.street, handName: f.handName, position: f.position, chosen: f.chosen,
    grade: f.grade, title: f.title, detail: f.detail, evLoss: f.evLoss, category: categoryOfFeedback(f), unit: a.unit,
    facts: f.facts, ...(f.basis ? { basis: f.basis } : {}),
    advice: {
      source: a.source, kind: a.kind, note: a.note, exact: a.exact, restLabel: a.restLabel, handClass: a.handClass,
      unit: a.unit, game: a.game, exploit: a.exploit,
      options: a.options.map(o => ({ key: o.key, label: o.label, freq: r3(o.freq), ev: o.ev })),
      layers: a.layers?.map(layerOut),
      present: a.present ? Array.from(a.present) : undefined,
      equity: a.equity !== undefined ? r3(a.equity) : undefined,
      quality: a.quality,
    },
  };
}

/** Rebuild an Advice-like object for rendering a stored feedback. */
export function adviceFromStored(s: StoredAdvice): Advice {
  return {
    source: s.source, kind: s.kind, note: s.note, exact: s.exact, restLabel: s.restLabel, handClass: s.handClass,
    unit: s.unit, game: s.game, exploit: s.exploit,
    options: s.options.map(o => ({ key: o.key as never, label: o.label, freq: o.freq, ev: o.ev, action: { type: 'check' } })),
    layers: s.layers?.map(l => ({ label: l.label, color: l.color, freq: Float64Array.from(l.freq) })),
    present: s.present ? Float64Array.from(s.present) : undefined,
    equity: s.equity, quality: s.quality,
  };
}

// ---------------- persistence (localStorage, best effort) ----------------
const KEY_HIST = 'gtoft.v1.history';
const KEY_STATS = 'gtoft.v1.stats';
const KEY_DRILL = 'gtoft.v1.drill';
const MAX_HANDS = 120;

function load<T>(key: string, fallback: T): T {
  try {
    const s = localStorage.getItem(key);
    return s ? (JSON.parse(s) as T) : fallback;
  } catch { return fallback; }
}
function save(key: string, v: unknown) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* storage full or unavailable */ }
}

export function loadHistory(): HandRecord[] { return load<HandRecord[]>(KEY_HIST, []); }
export function saveHand(rec: HandRecord): HandRecord[] {
  const list = loadHistory().filter(r => r.id !== rec.id);
  list.unshift(rec);
  while (list.length > MAX_HANDS) list.pop();
  save(KEY_HIST, list);
  return list;
}

export function loadStats(): StatsByCat { return load<StatsByCat>(KEY_STATS, {}); }
export function addToStats(stats: StatsByCat, f: Feedback): StatsByCat {
  if (f.grade === 'info') return stats;
  const cat = categoryOfFeedback(f);
  const c = stats[cat] ?? { n: 0, good: 0, mistakes: 0, evLoss: 0 };
  const out = {
    ...stats,
    [cat]: {
      n: c.n + 1,
      good: c.good + (f.grade === 'good' || f.grade === 'mixed' ? 1 : 0),
      mistakes: c.mistakes + (f.grade === 'small' || f.grade === 'big' ? 1 : 0),
      evLoss: c.evLoss + f.evLoss,
    },
  };
  save(KEY_STATS, out);
  return out;
}

export function clearAll() {
  try { localStorage.removeItem(KEY_HIST); localStorage.removeItem(KEY_STATS); } catch { /* ignore */ }
}

// ---------------- MTT recent hands (hero only, separate from history/stats) ----------------
const KEY_MTT_RECENT = 'gtoft.v1.mtt.recent';
const MTT_RECENT_MAX = 10;

/** Table/tournament context of a hero hand played in the 100-player MTT. */
export interface MttHandContext {
  level: number; sb: number; bb: number; ante: number;
  table: number; seat: number;
  alive: number; rank: number; avgStack: number;
  inMoney: boolean; handForHand: boolean;
  ts: number;
}
/** A stored MTT hand: a normal HandRecord (so replay/review code works unchanged) plus MTT context. */
export interface MttHandRecord extends HandRecord { mtt: MttHandContext }

/** The last 10 hero hands from MTT play, newest first. Not added to history or stats. */
export function loadMttRecent(): MttHandRecord[] {
  const v = load<unknown>(KEY_MTT_RECENT, []);
  if (!Array.isArray(v)) return [];
  return v.filter((r): r is MttHandRecord =>
    !!r && typeof r === 'object' && typeof (r as MttHandRecord).id === 'number'
    && Array.isArray((r as MttHandRecord).actions) && typeof (r as MttHandRecord).mtt === 'object' && (r as MttHandRecord).mtt !== null);
}
/** Put a hand at the front of the ring, dropping any older entry with the same id and anything past 10. */
export function pushMttRecent(rec: MttHandRecord): void {
  const list = loadMttRecent().filter(r => r.id !== rec.id);
  list.unshift(rec);
  if (list.length > MTT_RECENT_MAX) list.length = MTT_RECENT_MAX;
  save(KEY_MTT_RECENT, list);
}
export function clearMttRecent(): void {
  try { localStorage.removeItem(KEY_MTT_RECENT); } catch { /* ignore */ }
}

export interface DrillConfig { kinds: string[]; players: number; position: string; minBB: number; maxBB: number; cashDepth: number }
export const DEFAULT_DRILL: DrillConfig = { kinds: ['pf-open', 'pf-call', 'pre-open', 'pre-vsraise'], players: 0, position: '', minBB: 3, maxBB: 50, cashDepth: 100 };

// ---------------- cash session persistence ----------------
const KEY_CASH = 'gtoft.v1.cash';
const KEY_CASHCFG = 'gtoft.v1.cashcfg';
export interface CashSession {
  depth: number;
  seats: { name: string; isHero: boolean; profile: string; stack: number; buyIn: number; hud: Record<string, number> }[];
  button: number;
  handNo: number;
  net: number[]; // hero cumulative net (bb) after each hand
  ev: number[]; // hero cumulative all-in-adjusted net (bb)
  /** chips returned from the friends table that wait for the running hand to end */
  inbox?: number;
  /** expert bots' states (reads on the players, current gear) by `cash:${name}` */
  expert?: Record<string, unknown>;
}
export function loadCashSession(): CashSession | null { return load<CashSession | null>(KEY_CASH, null); }
export function saveCashSession(s: CashSession | null) { if (s) save(KEY_CASH, s); else { try { localStorage.removeItem(KEY_CASH); } catch { /* ignore */ } } }
export interface CashConfig { depth: number; profiles: string[] }
export const DEFAULT_CASH: CashConfig = { depth: 100, profiles: ['gto', 'nit', 'station', 'maniac', 'random'] };
export function loadCashConfig(): CashConfig { return { ...DEFAULT_CASH, ...load<Partial<CashConfig>>(KEY_CASHCFG, {}) }; }
export function saveCashConfig(c: CashConfig) { save(KEY_CASHCFG, c); }
export function loadDrillConfig(): DrillConfig { return { ...DEFAULT_DRILL, ...load<Partial<DrillConfig>>(KEY_DRILL, {}) }; }
export function saveDrillConfig(c: DrillConfig) { save(KEY_DRILL, c); }

/** Rebuild the hand state after the first `step` recorded actions. */
export function replayRecord(rec: HandRecord, step: number): Hand {
  const h = new Hand({ stacks: rec.stacks, button: rec.button, sb: rec.sb, bb: rec.bb, ante: rec.ante, deck: rec.deck });
  for (let i = 0; i < step && i < rec.actions.length && !h.finished; i++) {
    const a = rec.actions[i];
    h.act(a.type === 'bet' || a.type === 'raise' ? { type: a.type, to: a.to } : { type: a.type as Action['type'] });
  }
  return h;
}

/** Position in the deck of a seat's k-th hole card (dealing starts left of the button). */
export function holeIndex(r: Pick<HandRecord, 'stacks' | 'button'>, seat: number, k: number): number {
  const n = r.stacks.length;
  return k * n + ((seat - r.button - 1 + n) % n);
}

// ---------------- app settings ----------------
const KEY_SET = 'gtoft.v1.settings';
export interface Settings {
  trainer: boolean;
  speed: 'slow' | 'normal' | 'fast';
  autoNext: number; // seconds; 0 = off
  unit: 'bb' | 'chips';
  fourColor: boolean;
  vibrate: boolean;
  ffFold: boolean; // speed bots up once the hero has folded
  posColor: boolean; // coloured position tokens
  actionFx: boolean; // action label pop + chips sliding into the pot
  tree: 'auto' | 'compact' | 'full'; // turn/river bet tree (auto: by device speed)
  flop: 'auto' | 'book' | 'solve' | 'off'; // heads-up flop: pre-solved data / solve at the table / equity policy
  /** cash: best response vs the bots postflop (grade: grade against it; show: show it, grade GTO; off: neither, no extra flop solves) */
  exploit: 'grade' | 'show' | 'off';
  /** tournament bots: a random mix of (hidden) types, or all GTO; applies from the next tournament */
  tourBots: 'random' | 'gto';
  revealBots: 'dealt' | 'stayed' | 'off'; // tour/cash: flip every bot's hole cards once the hand ends (dealt: any hand the hero is dealt into; stayed: only if the hero didn't fold)
}
export const DEFAULT_SETTINGS: Settings = { trainer: true, speed: 'normal', autoNext: 0, unit: 'bb', fourColor: true, vibrate: true, ffFold: true, posColor: true, actionFx: true, tree: 'auto', flop: 'auto', exploit: 'grade', revealBots: 'dealt', tourBots: 'random' };
export function loadSettings(): Settings { return { ...DEFAULT_SETTINGS, ...load<Partial<Settings>>(KEY_SET, {}) }; }
export function saveSettings(s: Settings) { save(KEY_SET, s); }
