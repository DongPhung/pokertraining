import type { Hand, Action } from '../engine/game';
import { evaluate } from '../engine/evaluator';
import { NUM_COMBOS, COMBO_C1, COMBO_C2, comboIndex, COMBO_CLASS } from '../gto/combos';
import { NUM_CLASSES } from '../gto/handclass';
import type { PathStep, PFSpot, PFAct } from '../gto/postflopSolver';
import type { PFNode } from '../gto/pfShared';
import { pfSolve, pfQuery, pfFree, pfReach, pfExploit, deviceSpeed, knownDeviceSpeed } from '../gto/solverClient';
import type { ExploitInfo, SolverLock } from '../gto/postflopSolver';
import type { Profile } from './profiles';
import { canonField } from '../gto/fieldIcm';
import { classifyFlopSpot } from '../gto/flopSpots';
import { getBookSpot, bookHasSpot, bookEntry, mapBookAction, type BookSpot, type BookAct } from '../gto/flopBook';
import { flopBucket, nearestRepFlop, BUCKET_NAMES, REP_FLOPS } from '../gto/flopBuckets';
import { profilePostflop } from './profiles';
import { comboStrengths } from './strength';
import { boardScare, type BendHand } from './profileBend';
import { seatProfile } from './tourProfiles';
import { COLORS, type Advice, type AdviceOption, type AdvisorCtx, type GridLayer } from './advisor';
import { RangeTracker, policyFromRanges, probClass } from './multiway';
import { preflopRanges, probOf, FLOOR } from './rangeInfer';
import { matchOption } from '../trainer/trainer';

// ---------------- bet tree / solve budgets ----------------
export type TreeMode = 'auto' | 'compact' | 'full';
export type TreeName = 'compact' | 'full';
/** Per tree: time budget of a turn solve, iteration cap, combos kept per range, river cards dealt per iteration. */
export const TURN_PARAMS: Record<TreeName, { ms: number; iters: number; combos: number; sample: number }> = {
  compact: { ms: 2200, iters: 160, combos: 220, sample: 0 },
  full: { ms: 2600, iters: 800, combos: 200, sample: 4 },
};
/**
 * Flop solve at the table (no pre-solved data for the spot): time budget, iteration cap, combos kept
 * per range (spread over the hand classes), turn cards dealt per iteration.
 */
export const FLOP_PARAMS: Record<TreeName, { ms: number; iters: number; combos: number; sample: number }> = {
  compact: { ms: 2500, iters: 1500, combos: 150, sample: 3 },
  full: { ms: 3000, iters: 1500, combos: 150, sample: 3 },
};
/** The river is re-solved with the full river tree once the card is dealt (real pot and stacks). */
export const RIVER_SOLVE_MS = 900;
export const RIVER_SOLVE_ITERS = 300;
export const RIVER_MAX_COMBOS = 260;
/** River re-solve from tracked ranges (no valid turn solve) only on devices at least this fast (bench ms). */
export const RESOLVE_MAX_BENCH_MS = 600;
/** 'auto' uses the full tree when the device benchmark (see runBench) takes at most this many ms. */
export const FULL_TREE_MAX_BENCH_MS = 190;
// kept for older callers
export const TURN_SOLVE_MS = TURN_PARAMS.compact.ms;
export const TURN_SOLVE_ITERS = TURN_PARAMS.compact.iters;
export const TURN_MAX_COMBOS = TURN_PARAMS.compact.combos;

let treeMode: TreeMode = 'auto';
export function setTreeMode(m: TreeMode) { treeMode = m; }
export function getTreeMode(): TreeMode { return treeMode; }
/** Tree the next turn (or flop) solve will use. */
export async function chosenTree(): Promise<TreeName> {
  if (treeMode !== 'auto') return treeMode;
  return (await deviceSpeed()) <= FULL_TREE_MAX_BENCH_MS ? 'full' : 'compact';
}

/**
 * Flop play in heads-up pots:
 *  auto  — pre-solved data for the common cash spots, a solve at the table for the rest
 *  book  — pre-solved data only (other spots: the old equity policy, no waiting)
 *  solve — always solve at the table
 *  off   — the old equity policy everywhere
 */
export type FlopMode = 'auto' | 'book' | 'solve' | 'off';
let flopMode: FlopMode = 'auto';
export function setFlopMode(m: FlopMode) { flopMode = m; }
export function getFlopMode(): FlopMode { return flopMode; }

function solveNote(s: { iterations: number; conv: number; tree: TreeName; street: 1 | 2 | 3 }): string {
  const tree = s.street === 3 ? 'river giải lại, 33/75/125%, raise 2.5x'
    : s.street === 1 ? (s.tree === 'full' ? 'flop 33/75%, IP thêm 125%, raise 2.5x; turn 75%; river tính theo equity' : 'cây gọn: flop 33%, IP thêm 75%, raise 3x; turn 66%; river tính theo equity')
      : s.tree === 'full' ? 'cây đầy đủ 33/75/125%, raise 2.5x' : 'cây gọn 66%';
  const where = s.street === 1 ? ' ở flop' : s.street === 2 ? ' ở turn' : '';
  const conv = Number.isFinite(s.conv) ? `, độ lệch Nash ~${(Math.max(0, s.conv) * 100).toFixed(1)}% pot${where}` : '';
  return `${s.iterations} vòng lặp, ${tree}${conv}`;
}

type TreeAct = Pick<PFAct, 'kind' | 'frac' | 'mult' | 'label'> | BookAct;

/** The real action (and option key) a tree action stands for at the current decision. */
function realAction(h: Hand, seat: number, x: TreeAct): { key: AdviceOption['key']; action: Action } {
  const L = h.legal();
  let action: Action;
  if (x.kind === 'fold') action = { type: 'fold' };
  else if (x.kind === 'check') action = { type: 'check' };
  else if (x.kind === 'call') action = { type: 'call' };
  else if (x.kind === 'allin') action = { type: L.isBet ? 'bet' : 'raise', to: L.maxTo };
  else if (x.kind === 'raise') {
    // raise to mult × the bet faced (real amounts may differ a little from the tree)
    const to = Math.round((x.mult ?? 2.5) * h.currentBet);
    action = { type: 'raise', to: Math.min(L.maxTo, Math.max(L.minTo, to)) };
  } else {
    const to = Math.round(h.streetBet[seat] + x.frac * h.pot);
    action = { type: L.isBet ? 'bet' : 'raise', to: Math.min(L.maxTo, Math.max(L.minTo, to)) };
  }
  const key = ((x.kind === 'bet' || x.kind === 'raise') && (action.to ?? 0) >= L.maxTo ? 'allin' : x.kind) as AdviceOption['key'];
  return { key, action };
}

/** Chips a bet/raise adds, as a share of the pot before it (the tree's `frac`). */
function actionFrac(h: Hand, a: Action): number {
  const L = h.legal();
  const to = Math.min(L.maxTo, Math.max(L.minTo, a.to ?? L.minTo));
  return (to - h.streetBet[h.toAct]) / Math.max(1, h.pot);
}

interface FlopState {
  src: 'book' | 'solve' | 'policy';
  valid: boolean;
  // pre-solved data
  spot?: BookSpot;
  rep?: number; // representative flop index
  path: number[];
  node: number; // book node index at the current decision (-1: not stored)
  // table solve
  sid?: number;
  iterations?: number;
  conv?: number;
  tree?: TreeName;
  spath: PathStep[];
  /** seats of the solve's player 0 (OOP) and 1 (IP) */
  oop?: number;
  ip?: number;
}

/**
 * Per-hand model for heads-up pots: tracks both players' ranges (as the bots model them), plays the flop
 * from pre-solved data or a flop solve (or the equity policy), and runs a turn/river solver once the pot
 * is heads-up on the turn.
 */
export class HandModel {
  readonly h: Hand;
  readonly ctx: AdvisorCtx;
  /** seats of the two players when the pot became heads-up on the flop, else null */
  hu: [number, number] | null = null;
  ranges = new Map<number, Float64Array>();
  private initDone = false;
  flop: FlopState | null = null;
  // turn/river solve state
  solve: { sid: number; iterations: number; conv: number; tree: TreeName; street: 2 | 3; oop: number; ip: number; path: PathStep[]; riverAdded: boolean; valid: boolean } | null = null;
  private solving: Promise<void> | null = null;
  private flopCache = new Map<string, Map<number, Advice>>();
  /** multiway pots: ranges of everyone in the pot, tracked with the multiway policy */
  private mw: RangeTracker | null = null;
  private mwFailed = false;

  constructor(h: Hand, ctx: AdvisorCtx) {
    this.h = h;
    this.ctx = ctx;
  }

  // ---------------- range inference ----------------
  private initRanges() {
    if (this.initDone) return;
    this.initDone = true;
    const r = preflopRanges(this.h, this.ctx);
    if (!r) return;
    this.ranges = r;
    this.hu = [...r.keys()] as [number, number];
  }

  // ---------------- flop source ----------------
  private setupFlop(): FlopState | null {
    if (this.flop || !this.hu || this.h.street !== 1) return this.flop;
    const h = this.h;
    const fresh = h.log.every(e => e.street !== 1);
    const st: FlopState = { src: 'policy', valid: true, path: [], node: -1, spath: [] };
    const spotId = this.ctx.cash ? classifyFlopSpot(h) : null;
    // vs a non-GTO bot with the exploit view on, 'auto' solves the flop at the table: the pre-solved data
    // has no tree to lock the bot's strategy in
    const wantTree = flopMode === 'auto' && !!this.exploitTarget();
    if (fresh && !wantTree && (flopMode === 'auto' || flopMode === 'book') && bookHasSpot(spotId)) {
      const spot = getBookSpot(spotId!);
      const rep = nearestRepFlop(h.board.slice(0, 3));
      if (spot && rep.idx >= 0) { st.src = 'book'; st.spot = spot; st.rep = rep.idx; st.node = spot.byPath.get('') ?? -1; }
    }
    if (st.src === 'policy' && fresh && (flopMode === 'auto' || flopMode === 'solve')) st.src = 'solve';
    this.flop = st;
    return st;
  }

  /** Is the flop played from the pre-solved data / a solve right now? */
  flopSource(): 'book' | 'solve' | 'policy' | null {
    if (this.h.street !== 1) return null;
    this.initRanges();
    const f = this.setupFlop();
    if (!f) return null;
    if (!f.valid) return 'policy';
    if (f.src === 'book' && f.node < 0) return 'policy';
    if (f.src === 'solve' && f.sid === undefined) return 'policy';
    return f.src;
  }

  // ---------------- flop policy (equity) ----------------
  /** Monte Carlo equity of each combo in `mine` vs weighted `opp` on the current board (to the river). */
  private comboEquities(mine: Float64Array, opp: Float64Array, samples = 40): Map<number, number> {
    const board = this.h.board;
    const oppIdx: number[] = [], cum: number[] = [];
    let tot = 0;
    for (let k = 0; k < NUM_COMBOS; k++) if (opp[k] > 0) { tot += opp[k]; oppIdx.push(k); cum.push(tot); }
    const out = new Map<number, number>();
    if (!oppIdx.length) return out;
    const rng = this.ctx.rng;
    const pick = () => {
      const x = rng() * tot;
      let lo = 0, hi = cum.length - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < x) lo = m + 1; else hi = m; }
      return oppIdx[lo];
    };
    const used = new Uint8Array(52);
    const a7 = new Array<number>(7), b7 = new Array<number>(7);
    for (let k = 0; k < NUM_COMBOS; k++) {
      if (!(mine[k] > 0)) continue;
      const m1 = COMBO_C1[k], m2 = COMBO_C2[k];
      if (board.includes(m1) || board.includes(m2)) continue;
      let win = 0, n = 0;
      for (let t = 0; t < samples * 3 && n < samples; t++) {
        const o = pick();
        const o1 = COMBO_C1[o], o2 = COMBO_C2[o];
        if (o1 === m1 || o1 === m2 || o2 === m1 || o2 === m2) continue;
        used.fill(0);
        for (const c of board) used[c] = 1;
        used[m1] = used[m2] = used[o1] = used[o2] = 1;
        const full = board.slice();
        while (full.length < 5) { let c: number; do { c = Math.floor(rng() * 52); } while (used[c]); used[c] = 1; full.push(c); }
        a7[0] = m1; a7[1] = m2; b7[0] = o1; b7[1] = o2;
        for (let i = 0; i < 5; i++) { a7[2 + i] = full[i]; b7[2 + i] = full[i]; }
        const ea = evaluate(a7), eb = evaluate(b7);
        win += ea > eb ? 1 : ea === eb ? 0.5 : 0;
        n++;
      }
      out.set(k, n ? win / n : 0.5);
    }
    return out;
  }

  /** Per-combo policy of `seat` from the tracked heads-up ranges (no solve): the multiway/fallback policy. */
  private equityPolicies(seat: number, note = 'Policy: range theo dõi theo hành động'): Map<number, Advice> {
    const opp = this.hu![0] === seat ? this.hu![1] : this.hu![0];
    const mine = this.ranges.get(seat)!, oppR = this.ranges.get(opp)!;
    const real = comboIndex(this.h.hole[seat][0], this.h.hole[seat][1]);
    return policyFromRanges(this.h, seat, mine, [{ seat: opp, w: oppR }], this.ctx, [real], ` · ${note}`).map;
  }

  // ---------------- multiway (and turn/river without a valid solve) ----------------
  /** Tracker of every player's range in a pot that was not heads-up on the flop. */
  private tracker(): RangeTracker | null {
    if (this.mw || this.mwFailed) return this.mw;
    try {
      const t = new RangeTracker(this.h, this.ctx, (seat, adv, _c, _s, hand) => this.bend(seat, adv, () => hand) ?? adv);
      if (t.ok) this.mw = t; else this.mwFailed = true;
    } catch (e) { console.error(e); this.mwFailed = true; }
    return this.mw;
  }

  /**
   * A multiway pot that is heads-up at the start of the turn or river: hand the two tracked ranges to the
   * heads-up model so the street is solved like any heads-up pot.
   */
  private adoptHeadsUp(): boolean {
    const h = this.h;
    if (this.hu || h.street < 2 || h.log.some(e => e.street === h.street)) return false;
    const active = h.folded.map((f, i) => (f ? -1 : i)).filter(i => i >= 0);
    if (active.length !== 2) return false;
    const t = this.tracker();
    if (!t) return false;
    t.sync(h);
    const a = t.ranges.get(active[0]), b = t.ranges.get(active[1]);
    if (!a || !b) return false;
    this.ranges = new Map([[active[0], Float64Array.from(a)], [active[1], Float64Array.from(b)]]);
    this.hu = [active[0], active[1]];
    return true;
  }

  /** Update a heads-up range with the policy (turn/river after the solve went off its tree, or none ran). */
  private policyObserve(seat: number, a: Action) {
    const key = matchOption(this.h, a);
    const w = this.ranges.get(seat);
    if (!w) return;
    const pol = this.equityPolicies(seat);
    for (let k = 0; k < NUM_COMBOS; k++) {
      if (!(w[k] > 0)) continue;
      const adv = this.bend(seat, pol.get(k));
      w[k] = adv ? w[k] * Math.max(FLOOR, probClass(adv, key)) : 0;
    }
  }

  /** Take the ranges from the solve at its last valid node (before it went off its tree). */
  private async rangesFromSolve(): Promise<void> {
    const s = this.solve;
    if (!s) return;
    const tgt = this.exploitTarget();
    const lock: SolverLock | null = tgt ? { p: tgt.bot === s.oop ? 0 : 1, profile: tgt.profile } : null;
    let reach: [Float64Array, Float64Array] | null = null;
    try { reach = await pfReach(s.sid, s.path, lock); } catch (e) { console.error(e); }
    if (!reach) return;
    const mass = (r: ArrayLike<number>) => { let t = 0; for (let i = 0; i < r.length; i++) t += r[i]; return t; };
    if (mass(reach[0]) <= 1e-9 || mass(reach[1]) <= 1e-9) return;
    this.ranges.set(s.oop, Float64Array.from(reach[0]));
    this.ranges.set(s.ip, Float64Array.from(reach[1]));
  }

  // ---------------- flop: pre-solved data ----------------
  private bookAdvice(seat: number, combo: number, cacheByBucket?: Map<number, Advice>): Advice | null {
    const f = this.flop!, spot = f.spot!, node = spot.nodes[f.node];
    const h = this.h;
    const bucket = flopBucket(COMBO_C1[combo], COMBO_C2[combo], h.board);
    const hit = cacheByBucket?.get(bucket);
    if (hit) return hit;
    const e = bookEntry(spot, f.rep!, f.node, bucket);
    if (!e) return null;
    const potBB = h.pot / h.bb;
    const options: AdviceOption[] = node.acts.map((x, i) => {
      const { key, action } = realAction(h, seat, x);
      return { key, label: x.label, action, freq: e.strat[i], ev: -e.loss[i] * potBB };
    });
    const same = e.bucket === bucket ? '' : ` (nhóm này không có trên flop mẫu, dùng nhóm gần nhất: ${BUCKET_NAMES[e.bucket]})`;
    const adv: Advice = {
      source: 'solver', kind: 'postflop', handClass: COMBO_CLASS[combo], unit: 'bb', game: 'cash',
      note: `Flop HU chip EV · dữ liệu giải trước: ${spot.label}, flop mẫu ${REP_FLOPS[f.rep!]} (gần nhất với flop này) · nhóm tay: ${BUCKET_NAMES[bucket]}${same} · EV trung bình theo nhóm tay, tính so với nước tốt nhất`,
      options, restLabel: h.legal().toCall > 0 ? 'Fold' : 'Check',
      quality: { kind: 'book', potBB: h.pot / h.bb },
    };
    cacheByBucket?.set(bucket, adv);
    return adv;
  }

  /** Grid layers of the book strategy over the acting player's range. */
  private bookLayers(seat: number): { layers: GridLayer[]; present: Float64Array } {
    const f = this.flop!, node = f.spot!.nodes[f.node];
    const w = this.ranges.get(seat)!;
    const nA = node.acts.length;
    const num = Array.from({ length: nA }, () => new Float64Array(NUM_CLASSES)), den = new Float64Array(NUM_CLASSES);
    const byBucket = new Map<number, number[]>();
    for (let k = 0; k < NUM_COMBOS; k++) {
      if (!(w[k] > 0)) continue;
      const b = flopBucket(COMBO_C1[k], COMBO_C2[k], this.h.board);
      let s = byBucket.get(b);
      if (!s) { s = bookEntry(f.spot!, f.rep!, f.node, b)?.strat ?? new Array(nA).fill(1 / nA); byBucket.set(b, s); }
      const c = COMBO_CLASS[k];
      den[c] += w[k];
      for (let a = 0; a < nA; a++) num[a][c] += w[k] * s[a];
    }
    const present = Float64Array.from(den, d => (d > 0 ? 1 : 0));
    const layers: GridLayer[] = [];
    node.acts.forEach((x, a) => {
      if (x.kind === 'fold' || x.kind === 'check') return;
      layers.push({ label: x.label, color: x.kind === 'call' ? COLORS.call : x.kind === 'allin' ? COLORS.allin : COLORS.raise, freq: Float64Array.from(den, (d, c) => (d > 0 ? num[a][c] / d : 0)) });
    });
    return { layers, present };
  }

  // ---------------- flop: per-combo policies (range tracking) ----------------
  /** Policy of every combo of `seat` at the current flop decision (cached per decision). */
  private async flopPolicies(seat: number): Promise<Map<number, Advice>> {
    const key = `${this.h.log.length}:${seat}`;
    const hit = this.flopCache.get(key);
    if (hit) return hit;
    let m: Map<number, Advice> | null = null;
    const src = this.flopSource();
    const f = this.flop;
    if (src === 'book' && f) {
      m = new Map();
      const byBucket = new Map<number, Advice>();
      const w = this.ranges.get(seat)!;
      const real = comboIndex(this.h.hole[seat][0], this.h.hole[seat][1]);
      for (let k = 0; k < NUM_COMBOS; k++) {
        if (!(w[k] > 0) && k !== real) continue;
        const a = this.bookAdvice(seat, k, byBucket);
        if (a) m.set(k, a);
      }
      if (!m.has(real)) { f.valid = false; m = null; }
    } else if (src === 'solve' && f) {
      const node = await pfQuery(f.sid!, f.spath, []);
      if (node) m = this.solvePolicies(seat, node);
      else f.valid = false;
    }
    if (!m) m = this.equityPolicies(seat);
    this.flopCache.set(key, m);
    return m;
  }

  /** Per-combo advice from a flop solve node; combos dropped from the solve get their class average. */
  private solvePolicies(seat: number, node: PFNode): Map<number, Advice> {
    const h = this.h, nA = node.acts.length;
    const opts = node.acts.map(x => realAction(h, seat, x));
    const mk = (freq: number[]): Advice => ({
      source: 'solver', kind: 'postflop', handClass: 0, note: '',
      options: node.acts.map((x, i) => ({ key: opts[i].key, label: x.label, action: opts[i].action, freq: freq[i] })),
    });
    const m = new Map<number, Advice>();
    const clsNum = Array.from({ length: nA }, () => new Float64Array(NUM_CLASSES)), clsDen = new Float64Array(NUM_CLASSES);
    node.combos.forEach((c, j) => {
      const freq = node.strategy.map(s => s[j]);
      m.set(c, mk(freq));
      const r = node.reach[j] + 1e-9, cl = COMBO_CLASS[c];
      clsDen[cl] += r;
      for (let a = 0; a < nA; a++) clsNum[a][cl] += r * freq[a];
    });
    const w = this.ranges.get(seat)!;
    for (let k = 0; k < NUM_COMBOS; k++) {
      if (!(w[k] > 0) || m.has(k)) continue;
      const cl = COMBO_CLASS[k];
      if (clsDen[cl] > 0) m.set(k, mk(clsNum.map(x => x[cl] / clsDen[cl])));
    }
    return m;
  }

  /** The policy a combo of `seat` follows as the model believes (profile applied for bots). */
  private bend(seat: number, adv: Advice | undefined, hand?: () => BendHand | null): Advice | undefined {
    const hero = this.ctx.cash ? this.ctx.cash.hero : this.ctx.hero;
    if (!adv || seat === hero) return adv;
    // bots (cash and tournament): their profile; GTO bots get the river value guard only
    const p = seatProfile(this.ctx, seat);
    return profilePostflop(adv, p, hand, p === 'expert' ? this.ctx.expert?.(this.h, seat) ?? null : null);
  }

  /** Strength of every combo of `seat`'s range vs the opponent's range on the current board (flop range tracking). */
  private rangeStrengths(seat: number): Map<number, number> {
    const opp = this.hu![0] === seat ? this.hu![1] : this.hu![0];
    const w = this.ranges.get(seat)!, oppR = this.ranges.get(opp)!;
    const mine: number[] = [];
    for (let k = 0; k < NUM_COMBOS; k++) if (w[k] > 0) mine.push(k);
    const s = comboStrengths(this.h.board, mine, oppR, 40);
    return new Map(mine.map((k, i) => [k, s[i]]));
  }

  /**
   * The bot's own hand at the current decision for profile bending: strength of its real combo vs the
   * opponent's range (the solve's reach on the turn/river, the tracked range on the flop). Null outside a
   * heads-up pot the model follows.
   */
  async botHand(seat: number): Promise<BendHand | null> {
    const h = this.h;
    if (h.street < 1) return null;
    this.initRanges();
    if (!this.hu || !this.hu.includes(seat)) return null;
    const opp = this.hu[0] === seat ? this.hu[1] : this.hu[0];
    let oppR: ArrayLike<number> | undefined = this.ranges.get(opp);
    if (h.street >= 2 && this.solve && this.solve.valid) {
      if (this.solving) await this.solving;
      this.syncRiver();
      const r = await pfReach(this.solve.sid, this.solve.path, null);
      if (r) oppR = r[opp === this.solve.oop ? 0 : 1];
    }
    if (!oppR) return null;
    let mass = 0;
    for (let k = 0; k < oppR.length; k++) mass += oppR[k];
    if (!(mass > 1e-9)) return null;
    const combo = comboIndex(h.hole[seat][0], h.hole[seat][1]);
    return { s: comboStrengths(h.board, [combo], oppR)[0], street: h.street as 1 | 2 | 3, scare: boardScare(h.board) };
  }

  // ---------------- solves ----------------
  needsPrepare(): boolean {
    const h = this.h;
    if (h.finished || h.street < 1) return false;
    this.initRanges();
    if (!this.hu) this.adoptHeadsUp();
    if (!this.hu || this.solving) return false;
    if (this.hu.some(s => h.folded[s])) return false;
    if (this.hu.some(s => h.stacks[s] === 0)) return false;
    const fresh = h.log.filter(e => e.street === h.street).length === 0;
    if (h.street === 1) {
      const f = this.setupFlop();
      return !!f && f.src === 'solve' && f.sid === undefined && f.valid && fresh;
    }
    if (h.street === 2) return !this.solve && fresh;
    // river: re-solve with the full river tree from the turn solve's ranges, or from the tracked ranges when
    // the turn had no valid solve (off-tree action, multiway turn) — unless the device is slow
    if (h.street !== 3 || !fresh) return false;
    if (this.solve && this.solve.valid) return this.solve.street === 2;
    const speed = knownDeviceSpeed();
    return speed === null || speed <= RESOLVE_MAX_BENCH_MS;
  }

  private seatsOrder(): [number, number] {
    const h = this.h;
    const [a, b] = this.hu!;
    // postflop order: first to act after the button is OOP
    const distA = (a - h.button - 1 + h.n) % h.n, distB = (b - h.button - 1 + h.n) % h.n;
    return distA < distB ? [a, b] : [b, a];
  }

  /** multi-table tournament: the field and the tournament's remaining payouts (overrides the table slice) */
  private fieldPart(): Partial<Pick<PFSpot, 'field' | 'payouts'>> {
    const f = this.ctx.field ? canonField(this.ctx.field) : [];
    return f.length ? { field: f, payouts: this.ctx.payouts.slice(0, this.h.n + f.length) } : {};
  }

  private baseSpot(oop: number, ip: number): Omit<PFSpot, 'board' | 'ranges'> {
    const h = this.h;
    return {
      pot: h.pot,
      stacks: [h.stacks[oop], h.stacks[ip]],
      tableStacks: h.stacks.slice(),
      seats: [oop, ip],
      payouts: this.ctx.payouts.slice(0, h.n),
      ...this.fieldPart(),
      chipEV: !!this.ctx.cash, bb: h.bb,
      mustKeep: [comboIndex(h.hole[oop][0], h.hole[oop][1]), comboIndex(h.hole[ip][0], h.hole[ip][1])],
    };
  }

  async prepare(): Promise<void> {
    if (!this.needsPrepare()) { if (this.solving) await this.solving; return; }
    const h = this.h;
    const [oop, ip] = this.seatsOrder();
    this.solving = (async () => {
      if (h.street === 1) {
        const f = this.flop!;
        const tree = await chosenTree();
        const P = FLOP_PARAMS[tree];
        const spot: PFSpot = {
          ...this.baseSpot(oop, ip),
          board: h.board.slice(0, 3),
          ranges: [Array.from(this.ranges.get(oop)!), Array.from(this.ranges.get(ip)!)],
          maxCombos: P.combos, tree, turnSample: P.sample,
        };
        const r = await pfSolve(spot, { timeMs: P.ms, maxIters: P.iters });
        Object.assign(f, { sid: r.sid, iterations: r.iterations, conv: r.conv, tree, oop, ip });
        return;
      }
      if (h.street === 2) {
        if (this.flop?.sid !== undefined) { pfFree(this.flop.sid); this.flop.sid = undefined; this.flop.valid = false; }
        const tree = await chosenTree();
        const P = TURN_PARAMS[tree];
        const spot: PFSpot = {
          ...this.baseSpot(oop, ip),
          board: h.board.slice(0, 4),
          ranges: [Array.from(this.ranges.get(oop)!), Array.from(this.ranges.get(ip)!)],
          maxCombos: P.combos, tree, riverSample: P.sample,
        };
        const r = await pfSolve(spot, { timeMs: P.ms, maxIters: P.iters });
        this.solve = { sid: r.sid, iterations: r.iterations, conv: r.conv, tree, street: 2, oop, ip, path: [], riverAdded: false, valid: true };
        return;
      }
      const old = this.solve && this.solve.valid ? this.solve : null;
      const mass = (r: ArrayLike<number>) => { let t = 0; for (let i = 0; i < r.length; i++) t += r[i]; return t; };
      let reach: [Float64Array, Float64Array] | null;
      if (old) {
        this.syncRiver();
        // the bot's range on the river is the one it really plays to (strategy bent by its profile)
        const tgt = this.exploitTarget();
        const lock: SolverLock | null = tgt ? { p: tgt.bot === old.oop ? 0 : 1, profile: tgt.profile } : null;
        reach = await pfReach(old.sid, old.path, lock);
        if (!reach || mass(reach[0]) <= 1e-9 || mass(reach[1]) <= 1e-9) { old.valid = false; return; }
      } else {
        // no valid turn solve: re-solve the river from the tracked ranges (real pot and stacks)
        const a = this.ranges.get(oop), b = this.ranges.get(ip);
        if (!a || !b || mass(a) <= 1e-9 || mass(b) <= 1e-9) return;
        const board = h.board.slice(0, 5);
        const clean = (r: Float64Array) => Float64Array.from(r, (x, k) => (board.includes(COMBO_C1[k]) || board.includes(COMBO_C2[k]) ? 0 : x));
        reach = [clean(a), clean(b)];
        if (mass(reach[0]) <= 1e-9 || mass(reach[1]) <= 1e-9) return;
      }
      const spot: PFSpot = {
        ...this.baseSpot(oop, ip),
        board: h.board.slice(0, 5),
        ranges: [reach[0], reach[1]],
        maxCombos: RIVER_MAX_COMBOS, tree: 'full',
      };
      const r = await pfSolve(spot, { timeMs: RIVER_SOLVE_MS, maxIters: RIVER_SOLVE_ITERS });
      if (this.solve) pfFree(this.solve.sid);
      this.solve = { sid: r.sid, iterations: r.iterations, conv: r.conv, tree: 'full', street: 3, oop, ip, path: [], riverAdded: true, valid: true };
    })();
    try { await this.solving; } finally { this.solving = null; }
  }

  dispose() {
    if (this.solve) pfFree(this.solve.sid);
    if (this.flop?.sid !== undefined) pfFree(this.flop.sid);
  }

  private syncRiver() {
    const s = this.solve!;
    if (this.h.street === 3 && !s.riverAdded) { s.path.push({ card: this.h.board[4] }); s.riverAdded = true; }
  }

  private mapAction(node: PFNode, a: Action): number {
    const h = this.h;
    const L = h.legal();
    const key = matchOption(h, a);
    const find = (k: string) => node.acts.findIndex(x => x.kind === k);
    if (key === 'fold') return find('fold');
    if (key === 'check') return find('check');
    if (key === 'call') return find('call');
    if (key === 'allin') { const i = find('allin'); if (i >= 0) return i; }
    // bet/raise of some size: closest by chips added (all-in counts as its own size)
    const to = Math.min(L.maxTo, Math.max(L.minTo, a.to ?? L.minTo));
    const add = to - h.streetBet[h.toAct];
    let best = -1, bd = Infinity;
    node.acts.forEach((x, i) => {
      if (x.kind !== 'bet' && x.kind !== 'raise' && x.kind !== 'allin') return;
      const d = Math.abs(Math.log((x.chips + 1) / (add + 1)));
      if (d < bd) { bd = d; best = i; }
    });
    return best;
  }

  // ---------------- public API ----------------
  /** Must be called BEFORE h.act(action) for every action of the hand. */
  async observe(seat: number, a: Action): Promise<void> {
    const h = this.h;
    if (h.street === 0) return;
    this.initRanges();
    if (!this.hu || !this.hu.includes(seat)) return;
    if (h.street === 1) {
      if (this.solving) await this.solving;
      const pol = await this.flopPolicies(seat);
      const key = matchOption(h, a);
      const w = this.ranges.get(seat)!;
      let str: Map<number, number> | null = null;
      const handOf = (k: number) => () => {
        if (!str) str = this.rangeStrengths(seat);
        return { s: str.get(k) ?? 0.5, street: 1 as const, scare: boardScare(this.h.board) };
      };
      for (let k = 0; k < NUM_COMBOS; k++) {
        if (!(w[k] > 0)) continue;
        const adv = this.bend(seat, pol.get(k), handOf(k));
        if (!adv) { w[k] = 0; continue; }
        w[k] *= Math.max(FLOOR, probOf(adv, key));
      }
      // follow the action in the pre-solved tree / the flop solve
      const f = this.flop;
      const src = this.flopSource();
      if (f && src === 'book') {
        const node = f.spot!.nodes[f.node];
        const idx = mapBookAction(node, key, actionFrac(h, a));
        if (idx < 0) f.valid = false;
        else { f.path.push(idx); f.node = f.spot!.byPath.get(f.path.join(',')) ?? -1; }
      } else if (f && src === 'solve') {
        const node = await pfQuery(f.sid!, f.spath, []);
        const idx = node ? this.mapAction(node, a) : -1;
        if (idx < 0) f.valid = false; else f.spath.push({ a: idx });
      }
      return;
    }
    if (this.solving) await this.solving;
    if (this.solve && this.solve.valid && (this.solve.street === h.street || (h.street === 3 && this.solve.street === 2))) {
      this.syncRiver();
      const node = await pfQuery(this.solve.sid, this.solve.path, []);
      const idx = node ? this.mapAction(node, a) : -1;
      if (idx >= 0) { this.solve.path.push({ a: idx }); return; }
      // off the solve's tree: take the ranges at the last valid node and go on with the policy
      await this.rangesFromSolve();
      this.solve.valid = false;
    }
    this.policyObserve(seat, a);
  }

  /** Advice for `seat` at the current postflop decision, or null if the model has none. */
  async advise(seat: number): Promise<Advice | null> {
    const h = this.h;
    if (h.street === 0) return null;
    this.initRanges();
    if (!this.hu) this.adoptHeadsUp();
    if (!this.hu) {
      // multiway: tracked-range policy
      const t = this.tracker();
      if (!t || !t.ranges.has(seat) || h.folded[seat]) return null;
      try { return t.advice(h, seat); } catch (e) { console.error(e); return null; }
    }
    if (!this.hu.includes(seat)) return null;
    const combo = comboIndex(h.hole[seat][0], h.hole[seat][1]);
    if (this.solving) await this.solving;
    if (h.street === 1) {
      const src = this.flopSource();
      const f = this.flop;
      if (src === 'book' && f) {
        const adv = this.bookAdvice(seat, combo);
        if (adv) return { ...adv, ...this.bookLayers(seat) };
        f.valid = false;
      } else if (src === 'solve' && f) {
        const node = await pfQuery(f.sid!, f.spath, [combo]);
        const adv = node ? this.nodeAdvice(seat, combo, node,
          `Solver flop HU ${this.ctx.cash ? 'chip EV' : 'có ICM'} (${solveNote({ iterations: f.iterations!, conv: f.conv!, tree: f.tree!, street: 1 })})`,
          { iters: f.iterations!, conv: f.conv! }) : null;
        if (adv) return adv;
        f.valid = false;
      }
      return (await this.flopPolicies(seat)).get(combo) ?? null;
    }
    const viaPolicy = () => this.equityPolicies(seat, this.solve ? 'lời giải ra khỏi cây cược, dùng policy trên range theo dõi' : 'chưa có lời giải, dùng policy trên range theo dõi').get(combo) ?? null;
    if (!this.solve || !this.solve.valid || (this.solve.street !== h.street && !(h.street === 3 && this.solve.street === 2))) return viaPolicy();
    this.syncRiver();
    const node = await pfQuery(this.solve.sid, this.solve.path, [combo]);
    if (!node) { this.solve.valid = false; return viaPolicy(); }
    return this.nodeAdvice(seat, combo, node,
      `Solver ${h.street === 2 ? 'turn' : 'river'} HU ${this.ctx.cash ? 'chip EV' : 'có ICM'} (${solveNote(this.solve)})`,
      { iters: this.solve.iterations, conv: this.solve.conv });
  }

  /** Advice for a combo at a solved decision node (strategy, EV of every action, range grid). */
  private nodeAdvice(seat: number, combo: number, node: PFNode, note: string, q?: { iters: number; conv: number }): Advice | null {
    const h = this.h;
    const j = node.combos.indexOf(combo);
    const strat = j >= 0 ? node.strategy.map(s => s[j]) : null;
    const evs = node.evs[combo];
    if (!strat || !evs) return null;
    const opts: AdviceOption[] = node.acts.map((x, i) => {
      const { key, action } = realAction(h, seat, x);
      return { key, label: x.label, action, freq: strat[i], ev: evs[i] };
    });
    // snap clear EV winners (residual mixing of a short solve)
    let b = 0;
    evs.forEach((v, i) => { if (v > evs[b]) b = i; });
    const second = Math.max(...evs.filter((_, i) => i !== b), -Infinity);
    if (evs[b] - second > (this.ctx.cash ? 0.05 : 0.002)) opts.forEach((o, i) => { o.freq = i === b ? 1 : 0; });
    // class-level grid of the aggressive / continuing actions, weighted by reach
    const layers: GridLayer[] = [];
    const facing = node.toCall > 0;
    const present = new Float64Array(NUM_CLASSES);
    node.combos.forEach((c, k) => { if (node.reach[k] > 1e-9) present[COMBO_CLASS[c]] = 1; });
    node.acts.forEach((x, i) => {
      if (x.kind === 'fold' || x.kind === 'check') return;
      const num = new Float64Array(NUM_CLASSES), den = new Float64Array(NUM_CLASSES);
      node.combos.forEach((c, k) => { const r = node.reach[k]; num[COMBO_CLASS[c]] += r * node.strategy[i][k]; den[COMBO_CLASS[c]] += r; });
      const f = new Float64Array(NUM_CLASSES);
      for (let c = 0; c < NUM_CLASSES; c++) f[c] = den[c] > 0 ? num[c] / den[c] : 0;
      layers.push({ label: x.label, color: x.kind === 'call' ? COLORS.call : x.kind === 'allin' ? COLORS.allin : COLORS.raise, freq: f });
    });
    return {
      source: 'solver', kind: 'postflop', handClass: COMBO_CLASS[combo],
      unit: this.ctx.cash ? 'bb' : '$', game: this.ctx.cash ? 'cash' : 'tour',
      note, options: opts, layers, present, restLabel: facing ? 'Fold' : 'Check',
      quality: { kind: 'solve', iters: q?.iters, conv: q && Number.isFinite(q.conv) ? Math.max(0, q.conv) : undefined, potBB: h.pot / h.bb },
    };
  }

  /** Hero vs a non-GTO bot heads-up in cash with the exploit view on: the bot's seat and profile. */
  exploitTarget(): { hero: number; bot: number; profile: Exclude<Profile, 'gto' | 'expert'> } | null {
    const cash = this.ctx.cash;
    if (!cash || !cash.exploit) return null;
    this.initRanges();
    if (!this.hu || !this.hu.includes(cash.hero)) return null;
    const bot = this.hu[0] === cash.hero ? this.hu[1] : this.hu[0];
    const profile = cash.profiles[bot] ?? 'gto';
    // the expert has no fixed leak to lock (it adapts): no exploit view against it
    return profile === 'gto' || profile === 'expert' ? null : { hero: cash.hero, bot, profile };
  }

  /**
   * Best response for the hero at the current solved decision vs the bot locked to its profile:
   * the value of each of `adv`'s options, how the bot answers them, and the hero's equity vs the bot's range
   * as it really plays and as a GTO player would have it. Null outside a solved heads-up spot.
   */
  async exploitFor(seat: number, adv: Advice): Promise<NonNullable<Advice['exploit']> | null> {
    const tgt = this.exploitTarget();
    const h = this.h;
    if (!tgt || seat !== tgt.hero || h.street === 0 || adv.source !== 'solver' || adv.kind !== 'postflop') return null;
    let sid: number | undefined, path: PathStep[] = [], oop: number | undefined;
    if (h.street === 1) {
      const f = this.flop;
      if (!f || this.flopSource() !== 'solve' || f.sid === undefined) return null;
      sid = f.sid; path = f.spath; oop = f.oop;
    } else {
      if (!this.solve || !this.solve.valid) return null;
      this.syncRiver();
      sid = this.solve.sid; path = this.solve.path; oop = this.solve.oop;
    }
    if (sid === undefined || oop === undefined) return null;
    const combo = comboIndex(h.hole[seat][0], h.hole[seat][1]);
    let info: ExploitInfo | null = null;
    try { info = await pfExploit(sid, path, tgt.bot === oop ? 0 : 1, tgt.profile, [combo]); } catch (e) { console.error(e); }
    const evs = info?.evs[combo];
    if (!info || !evs || evs.length !== adv.options.length || info.acts.some((a, i) => a.label !== adv.options[i].label)) return null;
    const mine = new Float64Array(NUM_COMBOS); mine[combo] = 1;
    const eqOf = (r: Float64Array) => {
      let t = 0; for (let k = 0; k < NUM_COMBOS; k++) t += r[k];
      return t > 1e-12 ? this.comboEquities(mine, r, 200).get(combo) : undefined;
    };
    const eqLock = eqOf(info.botReach), eqGto = eqOf(info.botReachGto);
    let best = 0, gtoBest = 0;
    evs.forEach((v, i) => { if (v > evs[best]) best = i; });
    adv.options.forEach((o, i) => { if (o.freq > adv.options[gtoBest].freq) gtoBest = i; });
    const gain = evs[best] - evs[gtoBest];
    return {
      label: adv.options[best].label, key: adv.options[best].key, gain,
      evs: adv.options.map((o, i) => ({ label: o.label, ev: evs[i] })),
      note: gain > 0.05
        ? `Trước bot này, ${adv.options[best].label} lời hơn nước GTO (${adv.options[gtoBest].label}) khoảng ${gain.toFixed(2)}bb.`
        : 'Nước GTO cũng là nước tốt nhất (hoặc ngang) trước bot này.',
      kind: 'postflop', profile: tgt.profile, optEvs: evs.slice(),
      answers: info.answers.map(a => (a ? { lock: { ...a.lock }, gto: { ...a.gto } } : null)),
      addBB: adv.options.map(o => (o.action.to !== undefined && (o.key === 'bet' || o.key === 'raise' || o.key === 'allin') ? (o.action.to - h.streetBet[seat]) / h.bb : 0)),
      potBB: h.pot / h.bb, toCallBB: h.legal().toCall / h.bb,
      eqLock, eqGto,
    };
  }

  /**
   * Hero's chance to win at showdown with the real hand vs the opponent's tracked range on the current
   * board (unknown cards dealt at random). Null outside a heads-up pot or without a range to compare to.
   */
  heroEquity(seat: number, samples = 160): number | null {
    const h = this.h;
    if (h.street === 0) return null;
    this.initRanges();
    if (!this.hu) {
      const t = this.tracker();
      if (!t || !t.ranges.has(seat) || h.folded[seat]) return null;
      try { return t.strength(h, seat, comboIndex(h.hole[seat][0], h.hole[seat][1])).eq; } catch { return null; }
    }
    if (!this.hu.includes(seat)) return null;
    const opp = this.hu[0] === seat ? this.hu[1] : this.hu[0];
    const oppR = this.ranges.get(opp);
    if (!oppR) return null;
    const mine = new Float64Array(NUM_COMBOS);
    mine[comboIndex(h.hole[seat][0], h.hole[seat][1])] = 1;
    const e = this.comboEquities(mine, oppR, samples).get(comboIndex(h.hole[seat][0], h.hole[seat][1]));
    return e === undefined ? null : e;
  }

  /** Short description of the flop source for the status line (null outside a heads-up flop). */
  flopLabel(): string | null {
    const src = this.flopSource();
    if (!src) return null;
    const f = this.flop!;
    if (src === 'book') return `Flop: dữ liệu giải trước (${f.spot!.label}, flop mẫu ${REP_FLOPS[f.rep!]})`;
    if (src === 'solve') return 'Flop: giải lúc chơi';
    return null;
  }
}
