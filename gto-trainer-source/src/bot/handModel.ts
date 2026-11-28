import { Hand, type Action, type LoggedAction } from '../engine/game';
import { evaluate } from '../engine/evaluator';
import { NUM_COMBOS, COMBO_C1, COMBO_C2, comboIndex, COMBO_CLASS } from '../gto/combos';
import { NUM_CLASSES } from '../gto/handclass';
import type { PathStep, PFSpot } from '../gto/postflopSolver';
import type { PFNode } from '../gto/pfShared';
import { pfSolve, pfQuery, pfFree, pfReach, deviceSpeed } from '../gto/solverClient';
import { profilePostflop } from './profiles';
import { adviseClass, postflopPolicy, COLORS, type Advice, type AdviceOption, type AdvisorCtx, type GridLayer } from './advisor';
import { matchOption } from '../trainer/trainer';

const FLOOR = 0.02; // keep a little weight for actions the model thinks unlikely (players deviate)
// ---------------- bet tree / solve budgets ----------------
export type TreeMode = 'auto' | 'compact' | 'full';
export type TreeName = 'compact' | 'full';
/** Per tree: time budget of a turn solve, iteration cap, combos kept per range, river cards dealt per iteration. */
export const TURN_PARAMS: Record<TreeName, { ms: number; iters: number; combos: number; sample: number }> = {
  compact: { ms: 2200, iters: 160, combos: 220, sample: 0 },
  full: { ms: 2600, iters: 800, combos: 200, sample: 4 },
};
/** The river is re-solved with the full river tree once the card is dealt (real pot and stacks). */
export const RIVER_SOLVE_MS = 900;
export const RIVER_SOLVE_ITERS = 300;
export const RIVER_MAX_COMBOS = 260;
/** 'auto' uses the full tree when the device benchmark (see runBench) takes at most this many ms. */
export const FULL_TREE_MAX_BENCH_MS = 190;
// kept for older callers
export const TURN_SOLVE_MS = TURN_PARAMS.compact.ms;
export const TURN_SOLVE_ITERS = TURN_PARAMS.compact.iters;
export const TURN_MAX_COMBOS = TURN_PARAMS.compact.combos;

let treeMode: TreeMode = 'auto';
export function setTreeMode(m: TreeMode) { treeMode = m; }
export function getTreeMode(): TreeMode { return treeMode; }
/** Tree the next turn solve will use. */
export async function chosenTree(): Promise<TreeName> {
  if (treeMode !== 'auto') return treeMode;
  return (await deviceSpeed()) <= FULL_TREE_MAX_BENCH_MS ? 'full' : 'compact';
}

function toAction(e: LoggedAction): Action {
  if (e.type === 'bet' || e.type === 'raise') return { type: e.type, to: e.to };
  return { type: e.type as Action['type'] };
}

function solveNote(s: { iterations: number; conv: number; tree: TreeName; street: 2 | 3 }): string {
  const tree = s.street === 3 ? 'river giải lại, 33/75/125%, raise 2.5x' : s.tree === 'full' ? 'cây đầy đủ 33/75/125%, raise 2.5x' : 'cây gọn 66%';
  const conv = Number.isFinite(s.conv) ? `, độ lệch Nash ~${(Math.max(0, s.conv) * 100).toFixed(1)}% pot${s.street === 2 ? ' ở turn' : ''}` : '';
  return `${s.iterations} vòng lặp, ${tree}${conv}`;
}

/** Probability that a player with option set `adv` takes `key`. */
function probOf(adv: Advice, key: string): number {
  let p = 0;
  for (const o of adv.options) if (o.key === key || (key === 'allin' && o.key === 'call' && adv.options.every(x => x.key !== 'allin'))) p += o.freq;
  return p;
}

/**
 * Per-hand model for heads-up pots: tracks both players' ranges (as the bots model them),
 * runs the flop policy per combo, and a turn/river solver once the pot is heads-up on the turn.
 */
export class HandModel {
  readonly h: Hand;
  readonly ctx: AdvisorCtx;
  /** seats of the two players when the pot became heads-up on the flop, else null */
  hu: [number, number] | null = null;
  ranges = new Map<number, Float64Array>();
  private initDone = false;
  // postflop solve state
  solve: { sid: number; iterations: number; conv: number; tree: TreeName; street: 2 | 3; oop: number; ip: number; path: PathStep[]; riverAdded: boolean; valid: boolean } | null = null;
  private solving: Promise<void> | null = null;
  private flopCache = new Map<string, Map<number, Advice>>();

  constructor(h: Hand, ctx: AdvisorCtx) {
    this.h = h;
    this.ctx = ctx;
  }

  // ---------------- range inference ----------------
  private initRanges() {
    if (this.initDone) return;
    this.initDone = true;
    const h = this.h;
    if (h.street < 1) return;
    const active = h.folded.map((f, i) => (f ? -1 : i)).filter(i => i >= 0);
    if (active.length !== 2 || active.some(i => h.allIn[i] && h.stacks[i] === 0 && false)) return;
    // replay preflop to get per-class action probabilities
    const cls = new Map<number, Float64Array>(active.map(s => [s, new Float64Array(NUM_CLASSES).fill(1)]));
    const r = new Hand({ stacks: h.startStacks, button: h.button, sb: h.sb, bb: h.bb, ante: h.ante, deck: h.deckOrder });
    for (const e of h.log) {
      if (e.street !== 0) break;
      if (e.type === 'post-sb' || e.type === 'post-bb' || e.type === 'post-ante') continue;
      if (r.toAct !== e.seat) break; // should not happen
      const a = toAction(e);
      if (cls.has(e.seat)) {
        const key = matchOption(r, a);
        const w = cls.get(e.seat)!;
        for (let c = 0; c < NUM_CLASSES; c++) {
          const adv = adviseClass(r, e.seat, c, this.ctx);
          w[c] *= Math.max(FLOOR, probOf(adv, key));
        }
      }
      r.act(a);
    }
    const blocked = (k: number) => h.board.slice(0, 3).some(c => c === COMBO_C1[k] || c === COMBO_C2[k]);
    for (const s of active) {
      const w = cls.get(s)!;
      const comb = new Float64Array(NUM_COMBOS);
      for (let k = 0; k < NUM_COMBOS; k++) comb[k] = blocked(k) ? 0 : w[COMBO_CLASS[k]];
      this.ranges.set(s, comb);
    }
    this.hu = [active[0], active[1]];
  }

  // ---------------- flop policy ----------------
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

  /** Flop policy for every combo of `seat` at the current decision (cached per decision). */
  private flopPolicies(seat: number): Map<number, Advice> {
    const key = `${this.h.log.length}:${seat}`;
    let m = this.flopCache.get(key);
    if (m) return m;
    const opp = this.hu![0] === seat ? this.hu![1] : this.hu![0];
    const mine = this.ranges.get(seat)!, oppR = this.ranges.get(opp)!;
    const eqs = this.comboEquities(mine, oppR);
    // make sure the real hand is present
    const real = comboIndex(this.h.hole[seat][0], this.h.hole[seat][1]);
    if (!eqs.has(real)) {
      const tmp = new Float64Array(NUM_COMBOS); tmp[real] = 1;
      for (const [k, v] of this.comboEquities(tmp, oppR)) eqs.set(k, v);
    }
    m = new Map();
    for (const [k, e] of eqs) {
      m.set(k, postflopPolicy(this.h, seat, COMBO_CLASS[k], e,
        `Policy flop: equity ~${(e * 100).toFixed(0)}% vs range đối thủ (cập nhật theo hành động)`));
    }
    this.flopCache.set(key, m);
    return m;
  }

  /** The policy each combo of `seat` follows as the model believes (profile applied for bots). */
  private modelPolicy(seat: number, combo: number): Advice | undefined {
    const adv = this.flopPolicies(seat).get(combo);
    const cash = this.ctx.cash;
    if (!adv || !cash || seat === cash.hero) return adv;
    return profilePostflop(adv, cash.profiles[seat] ?? 'gto');
  }

  // ---------------- turn/river solver ----------------
  needsPrepare(): boolean {
    const h = this.h;
    if (h.finished || h.street < 2) return false;
    this.initRanges();
    if (!this.hu || this.solving) return false;
    if (this.hu.some(s => h.folded[s])) return false;
    if (this.hu.some(s => h.stacks[s] === 0)) return false;
    const fresh = h.log.filter(e => e.street === h.street).length === 0;
    if (h.street === 2) return !this.solve && fresh;
    // river: re-solve with the full river tree from the turn solve's ranges
    return h.street === 3 && fresh && !!this.solve && this.solve.valid && this.solve.street === 2;
  }

  private seatsOrder(): [number, number] {
    const h = this.h;
    const [a, b] = this.hu!;
    // postflop order: first to act after the button is OOP
    const distA = (a - h.button - 1 + h.n) % h.n, distB = (b - h.button - 1 + h.n) % h.n;
    return distA < distB ? [a, b] : [b, a];
  }

  private baseSpot(oop: number, ip: number): Omit<PFSpot, 'board' | 'ranges'> {
    const h = this.h;
    return {
      pot: h.pot,
      stacks: [h.stacks[oop], h.stacks[ip]],
      tableStacks: h.stacks.slice(),
      seats: [oop, ip],
      payouts: this.ctx.payouts.slice(0, h.n),
      chipEV: !!this.ctx.cash, bb: h.bb,
      mustKeep: [comboIndex(h.hole[oop][0], h.hole[oop][1]), comboIndex(h.hole[ip][0], h.hole[ip][1])],
    };
  }

  async prepare(): Promise<void> {
    if (!this.needsPrepare()) { if (this.solving) await this.solving; return; }
    const h = this.h;
    const [oop, ip] = this.seatsOrder();
    this.solving = (async () => {
      if (h.street === 2) {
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
      const old = this.solve!;
      this.syncRiver();
      const reach = await pfReach(old.sid, old.path);
      const mass = (r: ArrayLike<number>) => { let t = 0; for (let i = 0; i < r.length; i++) t += r[i]; return t; };
      if (!reach || mass(reach[0]) <= 1e-9 || mass(reach[1]) <= 1e-9) { old.valid = false; return; }
      const spot: PFSpot = {
        ...this.baseSpot(oop, ip),
        board: h.board.slice(0, 5),
        ranges: [reach[0], reach[1]],
        maxCombos: RIVER_MAX_COMBOS, tree: 'full',
      };
      const r = await pfSolve(spot, { timeMs: RIVER_SOLVE_MS, maxIters: RIVER_SOLVE_ITERS });
      pfFree(old.sid);
      this.solve = { sid: r.sid, iterations: r.iterations, conv: r.conv, tree: 'full', street: 3, oop, ip, path: [], riverAdded: true, valid: true };
    })();
    try { await this.solving; } finally { this.solving = null; }
  }

  dispose() { if (this.solve) pfFree(this.solve.sid); }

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
    if (key === 'allin') return find('allin');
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
      const pol = this.flopPolicies(seat);
      const key = matchOption(h, a);
      const w = this.ranges.get(seat)!;
      for (let k = 0; k < NUM_COMBOS; k++) {
        if (!(w[k] > 0)) continue;
        const adv = pol.get(k) ? this.modelPolicy(seat, k) : undefined;
        if (!adv) { w[k] = 0; continue; }
        w[k] *= Math.max(FLOOR, probOf(adv, key));
      }
      return;
    }
    if (this.solve && this.solve.valid) {
      this.syncRiver();
      const node = await pfQuery(this.solve.sid, this.solve.path, []);
      if (!node) { this.solve.valid = false; return; }
      const idx = this.mapAction(node, a);
      if (idx < 0) { this.solve.valid = false; return; }
      this.solve.path.push({ a: idx });
    }
  }

  /** Advice for `seat` at the current postflop decision, or null if the model has none. */
  async advise(seat: number): Promise<Advice | null> {
    const h = this.h;
    if (h.street === 0) return null;
    this.initRanges();
    if (!this.hu || !this.hu.includes(seat)) return null;
    const combo = comboIndex(h.hole[seat][0], h.hole[seat][1]);
    if (h.street === 1) return this.flopPolicies(seat).get(combo) ?? null;
    if (this.solving) await this.solving;
    if (!this.solve || !this.solve.valid) return null;
    this.syncRiver();
    const node = await pfQuery(this.solve.sid, this.solve.path, [combo]);
    if (!node) { this.solve.valid = false; return null; }
    const strat = node.combos.indexOf(combo) >= 0 ? node.strategy.map(s => s[node.combos.indexOf(combo)]) : null;
    const evs = node.evs[combo];
    if (!strat || !evs) return null;
    const L = h.legal();
    const opts: AdviceOption[] = node.acts.map((x, i) => {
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
    node.combos.forEach((c, j) => { if (node.reach[j] > 1e-9) present[COMBO_CLASS[c]] = 1; });
    node.acts.forEach((x, i) => {
      if (x.kind === 'fold' || x.kind === 'check') return;
      const num = new Float64Array(NUM_CLASSES), den = new Float64Array(NUM_CLASSES);
      node.combos.forEach((c, j) => { const r = node.reach[j]; num[COMBO_CLASS[c]] += r * node.strategy[i][j]; });
      node.combos.forEach((c, j) => { den[COMBO_CLASS[c]] += node.reach[j]; });
      const f = new Float64Array(NUM_CLASSES);
      for (let c = 0; c < NUM_CLASSES; c++) f[c] = den[c] > 0 ? num[c] / den[c] : 0;
      layers.push({ label: x.label, color: x.kind === 'call' ? COLORS.call : x.kind === 'allin' ? COLORS.allin : COLORS.raise, freq: f });
    });
    return {
      source: 'solver', kind: 'postflop', handClass: COMBO_CLASS[combo],
      unit: this.ctx.cash ? 'bb' : '$', game: this.ctx.cash ? 'cash' : 'tour',
      note: `Solver ${h.street === 2 ? 'turn' : 'river'} HU ${this.ctx.cash ? 'chip EV' : 'có ICM'} (${solveNote(this.solve)})`,
      options: opts, layers, present, restLabel: facing ? 'Fold' : 'Check',
    };
  }
}
