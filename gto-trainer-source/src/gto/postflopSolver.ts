import { evaluate } from '../engine/evaluator';
import { icm } from './icm';
import { NUM_COMBOS, COMBO_C1, COMBO_C2 } from './combos';

/**
 * Heads-up turn/river solver (Discounted CFR, vectorized over hand combos) with ICM utilities.
 * Player 0 = out of position (acts first), player 1 = in position.
 * Bet tree (kept small so it runs in a browser):
 *   turn:  check / bet `turnBet`×pot / all-in;  vs bet: fold / call / raise all-in
 *   river: check / bet `riverBet`×pot / all-in; vs bet: fold / call / raise all-in
 */
export interface PFSpot {
  board: number[]; // 4 (turn) or 5 (river) cards
  ranges: [ArrayLike<number>, ArrayLike<number>]; // 1326 weights each: [OOP, IP]
  pot: number; // chips already in the middle (from everyone)
  stacks: [number, number]; // chips behind at the root (OOP, IP)
  tableStacks: number[]; // every seat's chips behind right now (for ICM)
  seats: [number, number]; // table seats of OOP, IP
  payouts: number[]; // remaining payouts (prize-pool fractions)
  maxCombos?: number;
  mustKeep?: number[]; // combo indices that must stay in the ranges (the real hands)
  turnBet?: number;
  riverBet?: number;
  /** cash game: utilities are chip results in bb (relative to the root) instead of ICM */
  chipEV?: boolean;
  bb?: number;
}

export type ActKind = 'check' | 'bet' | 'allin' | 'fold' | 'call';
export interface PFAct { kind: ActKind; frac: number; chips: number; label: string }

interface Players { idx: Int32Array; c1: Uint8Array; c2: Uint8Array; w: Float64Array; n: number; byCombo: Int32Array; withCard: Int32Array[] }

interface DNode { k: 0; p: 0 | 1; acts: PFAct[]; ch: Node[]; reg: Float64Array; ss: Float64Array; sig: Float64Array; board: number[]; pot: number; toCall: number }
interface CNode { k: 1; cards: number[]; ch: Node[]; board: number[] }
interface TNode { k: 2; fold: -1 | 0 | 1; board: number[]; u: [number[], number[]]; valid?: [Uint8Array, Uint8Array]; bi?: BoardInfo } // u[p]: fold → [value]; showdown → [win, lose, tie]
type Node = DNode | CNode | TNode;

interface BoardInfo { rank: [Int32Array, Int32Array]; order: [Int32Array, Int32Array]; valid: [Uint8Array, Uint8Array] }

export type PathStep = { a: number } | { card: number };

export interface NodeInfo {
  player: 0 | 1;
  acts: PFAct[];
  /** avg strategy for the acting player's combo (by 1326 index), or null if not in range */
  strategyFor(combo: number): number[] | null;
  /** $ value (prize-pool fraction) of each action for the acting player's combo */
  evFor(combo: number): number[] | null;
  /** full strategy arrays [action][comboIdx in player list] and the combo list */
  combos: Int32Array;
  strategy: Float64Array[];
  reach: Float64Array; // acting player's reach at this node (weights)
  pot: number;
  toCall: number;
}

export class PostflopSolver {
  readonly spot: PFSpot;
  readonly pl: [Players, Players];
  readonly same: [Int32Array, Int32Array];
  readonly root: Node;
  iterations = 0;
  nodeCount = 0;
  private boards = new Map<string, BoardInfo>();
  private uMemo = new Map<string, [number, number]>();
  private t = 1;

  constructor(spot: PFSpot) {
    this.spot = spot;
    const maxC = spot.maxCombos ?? 300;
    this.pl = [0, 1].map(p => this.makePlayers(spot.ranges[p], spot.board, maxC, spot.mustKeep ?? [])) as [Players, Players];
    this.same = [0, 1].map(p => {
      const me = this.pl[p], op = this.pl[1 - p];
      const s = new Int32Array(me.n);
      for (let i = 0; i < me.n; i++) s[i] = op.byCombo[me.idx[i]];
      return s;
    }) as [Int32Array, Int32Array];
    this.root = this.build(spot.board.slice(), spot.board.length === 4 ? 'turn' : 'river', [0, 0], [0, 0], 0, 0);
  }

  private makePlayers(range: ArrayLike<number>, board: number[], maxC: number, keep: number[]): Players {
    const cand: { k: number; w: number }[] = [];
    const blocked = (k: number) => board.includes(COMBO_C1[k]) || board.includes(COMBO_C2[k]);
    let mx = 0;
    for (let k = 0; k < NUM_COMBOS; k++) if (range[k] > 0 && !blocked(k)) { cand.push({ k, w: range[k] }); mx = Math.max(mx, range[k]); }
    for (const k of keep) if (!blocked(k) && !cand.some(c => c.k === k)) cand.push({ k, w: Math.max(1e-4 * mx, 1e-6) });
    cand.sort((a, b) => b.w - a.w);
    let list = cand.filter(c => c.w >= mx * 0.005);
    if (list.length > maxC) list = list.slice(0, maxC);
    for (const k of keep) if (!list.some(c => c.k === k)) { const c = cand.find(x => x.k === k); if (c) list.push(c); }
    const n = list.length;
    const P: Players = {
      idx: Int32Array.from(list.map(c => c.k)), c1: new Uint8Array(n), c2: new Uint8Array(n), w: Float64Array.from(list.map(c => c.w)),
      n, byCombo: new Int32Array(NUM_COMBOS).fill(-1), withCard: [],
    };
    const wc: number[][] = Array.from({ length: 52 }, () => []);
    for (let i = 0; i < n; i++) {
      P.c1[i] = COMBO_C1[P.idx[i]]; P.c2[i] = COMBO_C2[P.idx[i]];
      P.byCombo[P.idx[i]] = i;
      wc[P.c1[i]].push(i); wc[P.c2[i]].push(i);
    }
    P.withCard = wc.map(a => Int32Array.from(a));
    return P;
  }

  // ---------------- tree ----------------
  private util(x0: number, x1: number, winner: -1 | 0 | 1): [number, number] {
    const key = `${x0}|${x1}|${winner}`;
    const m = this.uMemo.get(key);
    if (m) return m;
    const S = this.spot;
    const st = S.tableStacks.slice();
    st[S.seats[0]] = S.stacks[0] - x0;
    st[S.seats[1]] = S.stacks[1] - x1;
    const total = S.pot + x0 + x1;
    if (winner === -1) { st[S.seats[0]] += total / 2; st[S.seats[1]] += total / 2; }
    else st[S.seats[winner]] += total;
    let r: [number, number];
    if (S.chipEV) {
      const bb = S.bb ?? 1;
      r = [(st[S.seats[0]] - S.stacks[0]) / bb, (st[S.seats[1]] - S.stacks[1]) / bb];
    } else {
      const e = icm(st, S.payouts);
      r = [e[S.seats[0]], e[S.seats[1]]];
    }
    this.uMemo.set(key, r);
    return r;
  }

  private showdownNode(board: number[], x: number[]): TNode {
    const w = this.util(x[0], x[1], 0), l = this.util(x[0], x[1], 1), t = this.util(x[0], x[1], -1);
    return { k: 2, fold: -1, board, u: [[w[0], l[0], t[0]], [l[1], w[1], t[1]]] };
  }

  private endStreet(board: number[], street: 'turn' | 'river', x: number[]): Node {
    const S = this.spot;
    const rem = [S.stacks[0] - x[0], S.stacks[1] - x[1]];
    if (street === 'river') return this.showdownNode(board, x);
    const cards: number[] = [];
    for (let c = 0; c < 52; c++) if (!board.includes(c)) cards.push(c);
    const allIn = rem[0] <= 0 || rem[1] <= 0;
    const ch = cards.map(c => {
      const b = [...board, c];
      return allIn ? this.showdownNode(b, x) : this.build(b, 'river', x.slice(), [0, 0], 0, 0);
    });
    return { k: 1, cards, ch, board };
  }

  private build(board: number[], street: 'turn' | 'river', x: number[], bets: number[], q: 0 | 1, nRaises: number, oopChecked = false): Node {
    const S = this.spot;
    const o = (1 - q) as 0 | 1;
    const rem = [S.stacks[0] - x[0], S.stacks[1] - x[1]];
    const pot = S.pot + x[0] + x[1];
    const toCall = bets[o] - bets[q];
    const acts: PFAct[] = [];
    const ch: Node[] = [];
    const add = (a: PFAct, node: Node) => { acts.push(a); ch.push(node); };
    const frac = street === 'turn' ? (S.turnBet ?? 0.66) : (S.riverBet ?? 0.6);
    if (toCall <= 0) {
      // check
      if (q === 0) add({ kind: 'check', frac: 0, chips: 0, label: 'Check' }, this.build(board, street, x, bets, 1, nRaises, true));
      else add({ kind: 'check', frac: 0, chips: 0, label: 'Check' }, this.endStreet(board, street, x));
      if (rem[q] > 0 && rem[o] > 0) {
        const amt = Math.round(frac * pot);
        if (amt < rem[q] * 0.8) {
          const nx = x.slice(); nx[q] += amt;
          const nb = bets.slice(); nb[q] += amt;
          add({ kind: 'bet', frac, chips: amt, label: `Bet ${Math.round(frac * 100)}%` }, this.build(board, street, nx, nb, o, nRaises + 1));
        }
        const nx = x.slice(); nx[q] += rem[q];
        const nb = bets.slice(); nb[q] += rem[q];
        add({ kind: 'allin', frac: rem[q] / pot, chips: rem[q], label: 'All-in' }, this.build(board, street, nx, nb, o, nRaises + 1));
      }
    } else {
      const fu = this.util(x[0], x[1], o);
      add({ kind: 'fold', frac: 0, chips: 0, label: 'Fold' }, { k: 2, fold: q, board, u: [[fu[0]], [fu[1]]] });
      const c = Math.min(toCall, rem[q]);
      const cx = x.slice(); cx[q] += c;
      const cb = bets.slice(); cb[q] += c;
      add({ kind: 'call', frac: 0, chips: c, label: 'Call' }, this.endStreet(board, street, cx));
      if (rem[q] > toCall && rem[o] > 0 && nRaises < 3) {
        const nx = x.slice(); nx[q] += rem[q];
        const nb = bets.slice(); nb[q] += rem[q];
        add({ kind: 'allin', frac: rem[q] / pot, chips: rem[q], label: 'All-in' }, this.build(board, street, nx, nb, o, nRaises + 1));
      }
    }
    void oopChecked;
    const n = this.pl[q].n;
    this.nodeCount++;
    return { k: 0, p: q, acts, ch, reg: new Float64Array(acts.length * n), ss: new Float64Array(acts.length * n), sig: new Float64Array(acts.length * n), board, pot, toCall: Math.max(0, toCall) };
  }

  // ---------------- boards ----------------
  private boardInfo(board: number[]): BoardInfo {
    const key = board.slice().sort((a, b) => a - b).join(',');
    let bi = this.boards.get(key);
    if (bi) return bi;
    const cards = new Array<number>(7);
    for (let i = 0; i < 5; i++) cards[2 + i] = board[i];
    const rank = [0, 1].map(p => {
      const P = this.pl[p];
      const r = new Int32Array(P.n);
      for (let i = 0; i < P.n; i++) {
        if (board.includes(P.c1[i]) || board.includes(P.c2[i])) { r[i] = -1; continue; }
        cards[0] = P.c1[i]; cards[1] = P.c2[i];
        r[i] = evaluate(cards);
      }
      return r;
    }) as [Int32Array, Int32Array];
    const order = rank.map(r => {
      const ids: number[] = [];
      for (let i = 0; i < r.length; i++) if (r[i] >= 0) ids.push(i);
      ids.sort((a, b) => r[a] - r[b]);
      return Int32Array.from(ids);
    }) as [Int32Array, Int32Array];
    const valid = rank.map(r => Uint8Array.from(r, x => (x >= 0 ? 1 : 0))) as [Uint8Array, Uint8Array];
    bi = { rank, order, valid };
    this.boards.set(key, bi);
    return bi;
  }

  private validMemo = new Map<string, [Uint8Array, Uint8Array]>();
  private validFor(board: number[]): [Uint8Array, Uint8Array] {
    const key = board.slice().sort((a, b) => a - b).join(',');
    let v = this.validMemo.get(key);
    if (!v) {
      v = [0, 1].map(p => {
        const P = this.pl[p];
        const m = new Uint8Array(P.n);
        for (let i = 0; i < P.n; i++) m[i] = board.includes(P.c1[i]) || board.includes(P.c2[i]) ? 0 : 1;
        return m;
      }) as [Uint8Array, Uint8Array];
      this.validMemo.set(key, v);
    }
    return v;
  }

  /** Opponent reach compatible with each of p's combos (card removal). */
  private compat(p: 0 | 1, ro: Float64Array, board: number[], valid?: Uint8Array, outBuf?: Float64Array): Float64Array {
    const vm = valid ?? this.validFor(board)[p];
    const me = this.pl[p], op = this.pl[1 - p];
    const cs = this.scr('cs', 52);
    let R = 0;
    for (let o = 0; o < op.n; o++) { const r = ro[o]; if (r) { R += r; cs[op.c1[o]] += r; cs[op.c2[o]] += r; } }
    const out = outBuf ?? new Float64Array(me.n);
    const same = this.same[p];
    for (let i = 0; i < me.n; i++) {
      if (!vm[i]) continue;
      out[i] = R - cs[me.c1[i]] - cs[me.c2[i]] + (same[i] >= 0 ? ro[same[i]] : 0);
    }
    return out;
  }

  private showdown(p: 0 | 1, ro: Float64Array, node: TNode): Float64Array {
    const me = this.pl[p], op = this.pl[1 - p];
    const bi = node.bi ?? (node.bi = this.boardInfo(node.board));
    const rk = bi.rank[p], ork = bi.rank[1 - p], om = bi.order[p], oo = bi.order[1 - p];
    const [uW, uL, uT] = node.u[p];
    const compat = this.compat(p, ro, node.board, bi.valid[p], this.scr('compat', me.n));
    const win = this.scr('win', me.n), lose = this.scr('lose', me.n);
    let W = 0, j = 0;
    const cw = this.scr('cw', 52);
    for (let ii = 0; ii < om.length; ii++) {
      const i = om[ii], s = rk[i];
      while (j < oo.length && ork[oo[j]] < s) { const o = oo[j++]; const r = ro[o]; if (r) { W += r; cw[op.c1[o]] += r; cw[op.c2[o]] += r; } }
      win[i] = W - cw[me.c1[i]] - cw[me.c2[i]];
    }
    W = 0; j = oo.length - 1; cw.fill(0, 0, 52);
    for (let ii = om.length - 1; ii >= 0; ii--) {
      const i = om[ii], s = rk[i];
      while (j >= 0 && ork[oo[j]] > s) { const o = oo[j--]; const r = ro[o]; if (r) { W += r; cw[op.c1[o]] += r; cw[op.c2[o]] += r; } }
      lose[i] = W - cw[me.c1[i]] - cw[me.c2[i]];
    }
    const v = this.alloc(me.n);
    for (let ii = 0; ii < om.length; ii++) {
      const i = om[ii];
      const tie = Math.max(0, compat[i] - win[i] - lose[i]);
      v[i] = win[i] * uW + lose[i] * uL + tie * uT;
    }
    return v;
  }

  private strategy(node: DNode, avg: boolean): Float64Array[] {
    const n = this.pl[node.p].n, nA = node.acts.length;
    const src = avg ? node.ss : node.reg;
    const out = Array.from({ length: nA }, () => new Float64Array(n));
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let a = 0; a < nA; a++) { const x = src[a * n + i]; if (x > 0) s += x; }
      for (let a = 0; a < nA; a++) { const x = src[a * n + i]; out[a][i] = s > 0 ? (x > 0 ? x / s : 0) : 1 / nA; }
    }
    return out;
  }

  /** Current regret-matching strategy into node.sig (flat [a*n+i]). */
  private currentSig(node: DNode): Float64Array {
    const n = this.pl[node.p].n, nA = node.acts.length, reg = node.reg, sig = node.sig;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let a = 0; a < nA; a++) { const x = reg[a * n + i]; if (x > 0) s += x; }
      if (s > 0) for (let a = 0; a < nA; a++) { const x = reg[a * n + i]; sig[a * n + i] = x > 0 ? x / s : 0; }
      else for (let a = 0; a < nA; a++) sig[a * n + i] = 1 / nA;
    }
    return sig;
  }

  private pool = new Map<number, Float64Array[]>();
  private alloc(n: number): Float64Array {
    const a = this.pool.get(n)?.pop();
    if (a) { a.fill(0); return a; }
    return new Float64Array(n);
  }
  private free(a: Float64Array) {
    let l = this.pool.get(a.length);
    if (!l) { l = []; this.pool.set(a.length, l); }
    if (l.length < 4096) l.push(a);
  }
  private scratch = new Map<string, Float64Array>();
  private scr(name: string, n: number): Float64Array {
    let a = this.scratch.get(name);
    if (!a || a.length < n) { a = new Float64Array(Math.max(n, 52)); this.scratch.set(name, a); }
    a.fill(0, 0, n);
    return a;
  }

  private dPos = 0.5; private dNeg = 0.5; private dStrat = 0.25;

  private maskCard(r: Float64Array, p: 0 | 1, card: number): Float64Array {
    const out = this.alloc(r.length);
    out.set(r);
    for (const i of this.pl[p].withCard[card]) out[i] = 0;
    return out;
  }

  private cfr(node: Node, p: 0 | 1, rs: Float64Array, ro: Float64Array): Float64Array {
    const me = this.pl[p];
    if (node.k === 2) {
      if (node.fold >= 0) {
        const c = this.compat(p, ro, node.board, (node.valid ?? (node.valid = this.validFor(node.board)))[p], this.alloc(me.n));
        const u = node.u[p][0];
        for (let i = 0; i < me.n; i++) c[i] *= u;
        return c;
      }
      return this.showdown(p, ro, node);
    }
    if (node.k === 1) {
      const v = this.alloc(me.n);
      const wgt = 1 / (52 - node.board.length - 4);
      for (let ci = 0; ci < node.cards.length; ci++) {
        const card = node.cards[ci];
        const rs2 = this.maskCard(rs, p, card), ro2 = this.maskCard(ro, (1 - p) as 0 | 1, card);
        const vc = this.cfr(node.ch[ci], p, rs2, ro2);
        for (let i = 0; i < me.n; i++) v[i] += vc[i] * wgt;
        for (const i of me.withCard[card]) v[i] -= vc[i] * wgt; // hands holding the dealt card cannot see it
        this.free(vc); this.free(rs2); this.free(ro2);
      }
      return v;
    }
    const nA = node.acts.length;
    const sig = this.currentSig(node);
    if (node.p === p) {
      const n = me.n;
      const v = this.alloc(n);
      const va: Float64Array[] = [];
      for (let a = 0; a < nA; a++) {
        const r = this.alloc(n);
        const off = a * n;
        let any = false;
        for (let i = 0; i < n; i++) { const x = rs[i] * sig[off + i]; r[i] = x; if (x) any = true; }
        // still need values for regrets even if own reach is zero (counterfactual), but can skip if no reach anywhere
        const x = this.cfr(node.ch[a], p, r, ro);
        void any;
        this.free(r);
        va.push(x);
        for (let i = 0; i < n; i++) v[i] += sig[off + i] * x[i];
      }
      const pos = this.dPos, neg = this.dNeg, sd = this.dStrat;
      const reg = node.reg, ss = node.ss;
      for (let a = 0; a < nA; a++) {
        const off = a * n, x = va[a];
        for (let i = 0; i < n; i++) {
          const g = reg[off + i];
          reg[off + i] = g * (g > 0 ? pos : neg) + x[i] - v[i];
          ss[off + i] = ss[off + i] * sd + rs[i] * sig[off + i];
        }
        this.free(x);
      }
      return v;
    }
    const v = this.alloc(me.n);
    const on = this.pl[node.p].n;
    for (let a = 0; a < nA; a++) {
      const r = this.alloc(on);
      const off = a * on;
      let any = false;
      for (let i = 0; i < on; i++) { const x = ro[i] * sig[off + i]; r[i] = x; if (x) any = true; }
      if (!any) { this.free(r); continue; }
      const x = this.cfr(node.ch[a], p, rs, r);
      this.free(r);
      for (let i = 0; i < me.n; i++) v[i] += x[i];
      this.free(x);
    }
    return v;
  }

  /** Value of the tree for p under average strategies (or best response if br). */
  private evalTree(node: Node, p: 0 | 1, ro: Float64Array, br = false): Float64Array {
    const me = this.pl[p];
    if (node.k === 2) {
      if (node.fold >= 0) {
        const c = this.compat(p, ro, node.board);
        for (let i = 0; i < me.n; i++) c[i] *= node.u[p][0];
        return c;
      }
      return this.showdown(p, ro, node);
    }
    if (node.k === 1) {
      const v = new Float64Array(me.n);
      const wgt = 1 / (52 - node.board.length - 4);
      for (let ci = 0; ci < node.cards.length; ci++) {
        const card = node.cards[ci];
        const vc = this.evalTree(node.ch[ci], p, this.maskCard(ro, (1 - p) as 0 | 1, card), br);
        for (let i = 0; i < me.n; i++) v[i] += vc[i] * wgt;
        for (const i of me.withCard[card]) v[i] -= vc[i] * wgt;
      }
      return v;
    }
    const sig = this.strategy(node, true);
    const nA = node.acts.length;
    if (node.p === p) {
      const v = new Float64Array(me.n).fill(br ? -Infinity : 0);
      for (let a = 0; a < nA; a++) {
        const x = this.evalTree(node.ch[a], p, ro, br);
        for (let i = 0; i < me.n; i++) v[i] = br ? Math.max(v[i], x[i]) : v[i] + sig[a][i] * x[i];
      }
      return v;
    }
    const v = new Float64Array(me.n);
    const on = this.pl[node.p].n;
    for (let a = 0; a < nA; a++) {
      const r = new Float64Array(on);
      for (let i = 0; i < on; i++) r[i] = ro[i] * sig[a][i];
      const x = this.evalTree(node.ch[a], p, r, br);
      for (let i = 0; i < me.n; i++) v[i] += x[i];
    }
    return v;
  }

  private rootReach(p: 0 | 1): Float64Array {
    return this.pl[p].w.slice();
  }

  solve(opts: { maxIters?: number; timeMs?: number } = {}): this {
    const maxIters = opts.maxIters ?? 200;
    const deadline = opts.timeMs ? Date.now() + opts.timeMs : Infinity;
    for (let it = 0; it < maxIters; it++) {
      const t = this.t;
      this.dPos = Math.pow(t, 1.5) / (Math.pow(t, 1.5) + 1); this.dNeg = 0.5; this.dStrat = Math.pow(t / (t + 1), 2);
      for (const p of [0, 1] as const) this.free(this.cfr(this.root, p, this.rootReach(p), this.rootReach((1 - p) as 0 | 1)));
      this.t++;
      this.iterations++;
      if (Date.now() > deadline && it >= 8) break;
    }
    return this;
  }

  /**
   * Exploitability in prize-pool units, averaged over both players' ranges
   * (meaningful as a convergence check when utilities are chip-linear).
   */
  exploitability(): number {
    let tot = 0;
    for (const p of [0, 1] as const) {
      const ro = this.rootReach((1 - p) as 0 | 1);
      const br = this.evalTree(this.root, p, ro, true);
      const av = this.evalTree(this.root, p, ro, false);
      const w = this.pl[p].w, c = this.compat(p, ro, this.spot.board);
      let num = 0, den = 0;
      for (let i = 0; i < w.length; i++) { num += w[i] * (br[i] - av[i]); den += w[i] * c[i]; }
      tot += den > 0 ? num / den : 0;
    }
    return tot / 2;
  }

  /** Walk a path from the root; returns info about the decision node reached (or null). */
  query(path: PathStep[]): NodeInfo | null {
    let node: Node = this.root;
    const r: [Float64Array, Float64Array] = [this.rootReach(0), this.rootReach(1)];
    for (const st of path) {
      if ('card' in st) {
        if (node.k !== 1) return null;
        const ci = node.cards.indexOf(st.card);
        if (ci < 0) return null;
        r[0] = this.maskCard(r[0], 0, st.card); r[1] = this.maskCard(r[1], 1, st.card);
        node = node.ch[ci];
      } else {
        if (node.k !== 0) return null;
        const sig = this.strategy(node, true)[st.a];
        if (!sig) return null;
        const q = node.p;
        for (let i = 0; i < r[q].length; i++) r[q][i] *= sig[i];
        node = node.ch[st.a];
      }
    }
    if (node.k !== 0) return null;
    const dn = node;
    const q = dn.p, o = (1 - q) as 0 | 1;
    const P = this.pl[q];
    const sig = this.strategy(dn, true);
    let evs: Float64Array[] | null = null;
    const getEvs = () => {
      if (!evs) {
        const comp = this.compat(q, r[o], dn.board);
        evs = dn.ch.map(c => {
          const v = this.evalTree(c, q, r[o]);
          for (let i = 0; i < v.length; i++) v[i] = comp[i] > 0 ? v[i] / comp[i] : 0;
          return v;
        });
      }
      return evs;
    };
    return {
      player: q, acts: dn.acts, combos: P.idx, strategy: sig, reach: r[q], pot: dn.pot, toCall: dn.toCall,
      strategyFor: (combo: number) => { const i = P.byCombo[combo]; return i < 0 ? null : sig.map(s => s[i]); },
      evFor: (combo: number) => { const i = P.byCombo[combo]; return i < 0 ? null : getEvs().map(e => e[i]); },
    };
  }

  /** The child step at a chance node for a dealt card, if the path currently sits on a chance node. */
  isChanceAt(path: PathStep[]): boolean {
    let node: Node = this.root;
    for (const st of path) {
      if ('card' in st) { if (node.k !== 1) return false; node = node.ch[node.cards.indexOf(st.card)]; }
      else { if (node.k !== 0) return false; node = node.ch[st.a]; }
      if (!node) return false;
    }
    return node.k === 1;
  }
}
