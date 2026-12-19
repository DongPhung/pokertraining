import { evaluate } from '../engine/evaluator';
import { icm } from './icm';
import { FieldIcm } from './fieldIcm';
import { NUM_COMBOS, COMBO_C1, COMBO_C2, COMBO_CLASS } from './combos';
import { bendFreqs, boardScare, type BendProfile } from '../bot/profileBend';
import { comboStrengths } from '../bot/strength';

/**
 * Heads-up flop/turn/river solver (Discounted CFR, vectorized over hand combos) with ICM utilities.
 * Player 0 = out of position (acts first), player 1 = in position.
 * Flop solves (3-card board): flop betting with the `flop` tree, every turn card as a chance node
 * (sampled per iteration), a small `turnInFlop` tree on the turn, and no river betting: a hand that
 * reaches the end of the turn is valued by its exact equity over the river cards (the turn is re-solved
 * with the full tree once the card is dealt).
 * The bet tree is configurable per street (see `BetTree`): bet sizes as pot fractions for an OOP lead and
 * for IP after a check, one raise size as a multiple of the bet faced, and all-in always available.
 * Sizes too close to all-in (or to each other) are dropped so the tree stays small at low SPR.
 */
export interface StreetTree {
  oopBet: number[]; // OOP lead sizes (pot fraction)
  ipBet: number[]; // IP sizes after OOP checks (pot fraction)
  raise: number[]; // first raise: raise to `mult` × the bet faced; later raises are all-in only
}
export interface BetTree {
  name: string;
  /** flop sizes (flop solves) */
  flop: StreetTree;
  /** turn sizes used inside a flop solve (the turn is re-solved with `turn` once the card is dealt) */
  turnInFlop: StreetTree;

  turn: StreetTree;
  river: StreetTree;
  /** river sizes used inside a turn solve (the river is re-solved with `river` once the card is dealt) */
  riverInTurn?: StreetTree;
  /** bets + raises per street (incl. all-in) */
  maxRaises: number;
}

/** Old tree (≤ S2): turn 66%, river 60%, raises all-in only. Fast on any phone. */
export const TREE_COMPACT: BetTree = {
  name: 'compact',
  flop: { oopBet: [0.33], ipBet: [0.33, 0.75], raise: [3] },
  turnInFlop: { oopBet: [0.66], ipBet: [0.66], raise: [] },
  turn: { oopBet: [0.66], ipBet: [0.66], raise: [] },
  river: { oopBet: [0.33, 0.75], ipBet: [0.33, 0.75, 1.25], raise: [2.5] },
  riverInTurn: { oopBet: [0.6], ipBet: [0.6], raise: [] },
  maxRaises: 3,
};
/** S3 tree: turn/river 33% / 75% / 125%, raise 2.5x or all-in (S4: same sizes on the flop). */
export const TREE_FULL: BetTree = {
  name: 'full',
  flop: { oopBet: [0.33, 0.75], ipBet: [0.33, 0.75, 1.25], raise: [2.5] },
  turnInFlop: { oopBet: [0.75], ipBet: [0.75], raise: [] },
  turn: { oopBet: [0.33, 0.75], ipBet: [0.33, 0.75, 1.25], raise: [2.5] },
  river: { oopBet: [0.33, 0.75, 1.25], ipBet: [0.33, 0.75, 1.25], raise: [2.5] },
  riverInTurn: { oopBet: [0.75], ipBet: [0.75], raise: [] },
  maxRaises: 3,
};
export const TREES: Record<string, BetTree> = { compact: TREE_COMPACT, full: TREE_FULL };

/** Bets bigger than this share of the remaining stack become all-in only. */
const NEAR_ALLIN = 0.7;
/**
 * Flop solves only: an all-in is offered on the flop when the stack behind is at most this many pots
 * (and on the turn inside a flop solve at most TURN_IN_FLOP_ALLIN_POTS), or when no other size fits.
 * Shoving 15+ pots is never part of the strategy and the extra lines slow the solve down.
 */
export const FLOP_ALLIN_POTS = 4;
export const TURN_IN_FLOP_ALLIN_POTS = 2;

export interface PFSpot {
  board: number[]; // 3 (flop), 4 (turn) or 5 (river) cards
  ranges: [ArrayLike<number>, ArrayLike<number>]; // 1326 weights each: [OOP, IP]
  pot: number; // chips already in the middle (from everyone)
  stacks: [number, number]; // chips behind at the root (OOP, IP)
  tableStacks: number[]; // every seat's chips behind right now (for ICM)
  seats: [number, number]; // table seats of OOP, IP
  payouts: number[]; // remaining payouts (prize-pool fractions)
  /** multi-table tournament: stacks of every other alive player; `payouts` then covers table + field */
  field?: number[];
  maxCombos?: number;
  mustKeep?: number[]; // combo indices that must stay in the ranges (the real hands)
  /** bet tree (default: full). A name ('compact' | 'full') or a custom tree. */
  tree?: BetTree | string;
  /** turn solve only: deal this many river cards per iteration (public chance sampling); 0 = all */
  riverSample?: number;
  /** flop solve only: deal this many turn cards per iteration (public chance sampling); 0 = all */
  turnSample?: number;
  /** cash game: utilities are chip results in bb (relative to the root) instead of ICM */
  chipEV?: boolean;
  bb?: number;
}

export type ActKind = 'check' | 'bet' | 'raise' | 'allin' | 'fold' | 'call';
/** frac: chips added / pot before the action; mult: raise-to as a multiple of the bet faced (raises only) */
export interface PFAct { kind: ActKind; frac: number; chips: number; label: string; mult?: number }

export function resolveTree(t: BetTree | string | undefined): BetTree {
  if (!t) return TREE_FULL;
  if (typeof t === 'string') return TREES[t] ?? TREE_FULL;
  return t;
}

interface Players { idx: Int32Array; c1: Uint8Array; c2: Uint8Array; w: Float64Array; n: number; byCombo: Int32Array; withCard: Int32Array[] }

type Arr = Float64Array | Float32Array;
interface DNode { k: 0; p: 0 | 1; acts: PFAct[]; ch: Node[]; reg: Arr; ss: Arr; sig: Arr; board: number[]; pot: number; toCall: number }
interface CNode { k: 1; cards: number[]; ch: Node[]; board: number[] }
interface TNode { k: 2; fold: -1 | 0 | 1; board: number[]; u: [number[], number[]]; valid?: [Uint8Array, Uint8Array]; bi?: BoardInfo } // u[p]: fold → [value]; showdown → [win, lose, tie]
/** flop solves: showdown valued by equity over the cards still to come (no more betting) */
interface ENode { k: 3; board: number[]; u: [number[], number[]] }
type Node = DNode | CNode | TNode | ENode;

interface BoardInfo { rank: [Int32Array, Int32Array]; order: [Int32Array, Int32Array]; valid: [Uint8Array, Uint8Array] }

export type PathStep = { a: number } | { card: number };
/** A bot's strategy locked in the solver: player index and profile. */
export interface SolverLock { p: 0 | 1; profile: BendProfile }
/** How a bot answers a hero action: share of fold / call (or check) / raise over its range. */
export interface ExploitAnswer { fold: number; call: number; raise: number }
export interface ExploitInfo {
  player: 0 | 1;
  acts: PFAct[];
  /** combo → value of each action vs the locked bot, hero playing the best response afterwards */
  evs: Record<number, number[]>;
  /** per action: the bot's answer if it is the bot's turn next (locked and as GTO), else null */
  answers: ({ lock: ExploitAnswer; gto: ExploitAnswer } | null)[];
  /** bot's range at the node (1326 weights): as it really plays (locked) and as GTO would have it */
  botReach: Float64Array;
  botReachGto: Float64Array;
}
type Street = 'flop' | 'turn' | 'river';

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
  private fieldIcm: FieldIcm | null = null;
  private t = 1;
  readonly tree: BetTree;
  /** building river subtrees under a turn root */
  private inTurn = false;
  /** flop solve (turn cards are chance nodes, river is an equity showdown) */
  readonly inFlop: boolean;
  // public chance sampling (turn solves)
  private sampleK = 0;
  private sampleIdx: Int32Array | null = null;
  private rngState = 0x9e3779b9;

  constructor(spot: PFSpot) {
    this.spot = spot;
    this.tree = resolveTree(spot.tree);
    this.inTurn = spot.board.length === 4;
    this.inFlop = spot.board.length === 3;
    const maxC = spot.maxCombos ?? 300;
    this.pl = [0, 1].map(p => this.makePlayers(spot.ranges[p], spot.board, maxC, spot.mustKeep ?? [], this.inFlop)) as [Players, Players];
    this.same = [0, 1].map(p => {
      const me = this.pl[p], op = this.pl[1 - p];
      const s = new Int32Array(me.n);
      for (let i = 0; i < me.n; i++) s[i] = op.byCombo[me.idx[i]];
      return s;
    }) as [Int32Array, Int32Array];
    this.conf = this.inFlop ? this.conflicts() : new Uint8Array(0); // only equity showdowns (flop solves) need it
    this.root = this.build(spot.board.slice(), this.inFlop ? 'flop' : this.inTurn ? 'turn' : 'river', [0, 0], [0, 0], 0, 0);
    if (this.inTurn && spot.riverSample && spot.riverSample > 0 && spot.riverSample < 52 - 4 - 4) this.sampleK = spot.riverSample;
    if (this.inFlop && spot.turnSample && spot.turnSample > 0 && spot.turnSample < 52 - 3 - 4) this.sampleK = spot.turnSample;
  }

  private makePlayers(range: ArrayLike<number>, board: number[], maxC: number, keep: number[], stratified = false): Players {
    const cand: { k: number; w: number }[] = [];
    const blocked = (k: number) => board.includes(COMBO_C1[k]) || board.includes(COMBO_C2[k]);
    let mx = 0;
    for (let k = 0; k < NUM_COMBOS; k++) if (range[k] > 0 && !blocked(k)) { cand.push({ k, w: range[k] }); mx = Math.max(mx, range[k]); }
    for (const k of keep) if (!blocked(k) && !cand.some(c => c.k === k)) cand.push({ k, w: Math.max(1e-4 * mx, 1e-6) });
    cand.sort((a, b) => b.w - a.w);
    let list = cand.filter(c => c.w >= mx * 0.005);
    if (list.length > maxC) list = stratified ? reduceRange(list, board, maxC, keep) : list.slice(0, maxC);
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
      let e: number[];
      if (S.field) {
        if (!this.fieldIcm) this.fieldIcm = new FieldIcm(st.length, S.field, S.payouts);
        e = this.fieldIcm.equity(st);
      } else e = icm(st, S.payouts);
      r = [e[S.seats[0]], e[S.seats[1]]];
    }
    this.uMemo.set(key, r);
    return r;
  }

  private showdownNode(board: number[], x: number[]): TNode {
    const w = this.util(x[0], x[1], 0), l = this.util(x[0], x[1], 1), t = this.util(x[0], x[1], -1);
    return { k: 2, fold: -1, board, u: [[w[0], l[0], t[0]], [l[1], w[1], t[1]]] };
  }

  /** Is an all-in offered here? (always, except deep on the flop / turn of a flop solve) */
  private allinOk(street: Street, behind: number, pot: number): boolean {
    if (!this.inFlop) return true;
    return behind <= pot * (street === 'flop' ? FLOP_ALLIN_POTS : TURN_IN_FLOP_ALLIN_POTS);
  }

  private equityNode(board: number[], x: number[]): ENode {
    const sd = this.showdownNode(board, x);
    return { k: 3, board, u: sd.u };
  }

  private endStreet(board: number[], street: Street, x: number[]): Node {
    const S = this.spot;
    const rem = [S.stacks[0] - x[0], S.stacks[1] - x[1]];
    const allIn = rem[0] <= 0 || rem[1] <= 0;
    // flop solves: no river betting — the rest of the hand is valued by its equity over the river cards
    if (this.inFlop && (street !== 'flop' || allIn)) return this.equityNode(board, x);
    if (street === 'river') return this.showdownNode(board, x);
    const cards: number[] = [];
    for (let c = 0; c < 52; c++) if (!board.includes(c)) cards.push(c);
    const next: Street = street === 'flop' ? 'turn' : 'river';
    const ch = cards.map(c => {
      const b = [...board, c];
      return allIn ? this.showdownNode(b, x) : this.build(b, next, x.slice(), [0, 0], 0, 0);
    });
    return { k: 1, cards, ch, board };
  }

  private build(board: number[], street: Street, x: number[], bets: number[], q: 0 | 1, nRaises: number): Node {
    const S = this.spot;
    const o = (1 - q) as 0 | 1;
    const rem = [S.stacks[0] - x[0], S.stacks[1] - x[1]];
    const pot = S.pot + x[0] + x[1];
    const toCall = bets[o] - bets[q];
    const acts: PFAct[] = [];
    const ch: Node[] = [];
    const add = (a: PFAct, node: Node) => { acts.push(a); ch.push(node); };
    const st = street === 'flop' ? this.tree.flop
      : street === 'turn' ? (this.inFlop ? this.tree.turnInFlop : this.tree.turn)
        : this.inTurn ? (this.tree.riverInTurn ?? this.tree.river) : this.tree.river;
    const put = (amt: number): [number[], number[]] => {
      const nx = x.slice(); nx[q] += amt;
      const nb = bets.slice(); nb[q] += amt;
      return [nx, nb];
    };
    if (toCall <= 0) {
      if (q === 0) add({ kind: 'check', frac: 0, chips: 0, label: 'Check' }, this.build(board, street, x, bets, 1, nRaises));
      else add({ kind: 'check', frac: 0, chips: 0, label: 'Check' }, this.endStreet(board, street, x));
      if (rem[q] > 0 && rem[o] > 0) {
        const sizes = q === 0 ? st.oopBet : st.ipBet;
        const used: number[] = [];
        for (const f of sizes) {
          const amt = Math.round(f * pot);
          if (amt <= 0 || amt >= rem[q] * NEAR_ALLIN) continue;
          if (used.some(u => Math.abs(u - amt) < 0.12 * amt)) continue;
          used.push(amt);
          const [nx, nb] = put(amt);
          add({ kind: 'bet', frac: f, chips: amt, label: `Bet ${Math.round(f * 100)}%` }, this.build(board, street, nx, nb, o, nRaises + 1));
        }
        if (!used.length || this.allinOk(street, rem[q], pot)) {
          const [nx, nb] = put(rem[q]);
          add({ kind: 'allin', frac: rem[q] / pot, chips: rem[q], label: 'All-in' }, this.build(board, street, nx, nb, o, nRaises + 1));
        }
      }
    } else {
      const fu = this.util(x[0], x[1], o);
      add({ kind: 'fold', frac: 0, chips: 0, label: 'Fold' }, { k: 2, fold: q, board, u: [[fu[0]], [fu[1]]] });
      const c = Math.min(toCall, rem[q]);
      const [cx] = put(c);
      add({ kind: 'call', frac: 0, chips: c, label: 'Call' }, this.endStreet(board, street, cx));
      if (rem[q] > toCall && rem[o] > 0 && nRaises < this.tree.maxRaises) {
        let raised = false;
        if (nRaises === 1) {
          for (const m of st.raise) {
            const amt = Math.round(m * bets[o]) - bets[q];
            if (amt < 2 * toCall || amt >= rem[q] * NEAR_ALLIN) continue;
            const [nx, nb] = put(amt);
            add({ kind: 'raise', frac: amt / pot, chips: amt, mult: m, label: `Raise ${m}x` }, this.build(board, street, nx, nb, o, nRaises + 1));
            raised = true;
          }
        }
        if (!raised || this.allinOk(street, rem[q] - toCall, pot + toCall)) {
          const [nx, nb] = put(rem[q]);
          add({ kind: 'allin', frac: rem[q] / pot, chips: rem[q], label: 'All-in' }, this.build(board, street, nx, nb, o, nRaises + 1));
        }
      }
    }
    const n = this.pl[q].n;
    this.nodeCount++;
    // flop solves have thousands of turn nodes: single precision keeps memory down
    const A = this.inFlop ? Float32Array : Float64Array;
    return { k: 0, p: q, acts, ch, reg: new A(acts.length * n), ss: new A(acts.length * n), sig: new A(acts.length * n), board, pot, toCall: Math.max(0, toCall) };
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
    const c1 = me.c1, c2 = me.c2, oc1 = op.c1, oc2 = op.c2, same = this.same[p];
    const win = this.scr('win', me.n);
    const v = this.alloc(me.n);
    // forward pass: opponent reach below each of my ranks (minus combos sharing a card)
    let W = 0, j = 0;
    const cw = this.scr('cw', 52);
    const nO = oo.length;
    for (let ii = 0; ii < om.length; ii++) {
      const i = om[ii], s = rk[i];
      while (j < nO && ork[oo[j]] < s) { const o = oo[j++]; const r = ro[o]; if (r) { W += r; cw[oc1[o]] += r; cw[oc2[o]] += r; } }
      win[i] = W - cw[c1[i]] - cw[c2[i]];
    }
    while (j < nO) { const o = oo[j++]; const r = ro[o]; if (r) { W += r; cw[oc1[o]] += r; cw[oc2[o]] += r; } }
    // now W / cw hold the totals: compatible reach = W - cw[c1] - cw[c2] + same combo
    const R = W;
    const tot = this.scr('tot', 52);
    tot.set(cw.subarray(0, 52));
    W = 0; j = nO - 1; cw.fill(0, 0, 52);
    for (let ii = om.length - 1; ii >= 0; ii--) {
      const i = om[ii], s = rk[i];
      while (j >= 0 && ork[oo[j]] > s) { const o = oo[j--]; const r = ro[o]; if (r) { W += r; cw[oc1[o]] += r; cw[oc2[o]] += r; } }
      const lose = W - cw[c1[i]] - cw[c2[i]];
      const compat = R - tot[c1[i]] - tot[c2[i]] + (same[i] >= 0 ? ro[same[i]] : 0);
      const w = win[i];
      const tie = compat - w - lose;
      v[i] = w * uW + lose * uL + (tie > 0 ? tie : 0) * uT;
    }
    return v;
  }

  // ---------------- equity showdowns (flop solves) ----------------
  /** conf[i * n1 + o] = 1 when OOP combo i and IP combo o share a card */
  private readonly conf: Uint8Array;
  private conflicts(): Uint8Array {
    const [a, b] = this.pl;
    const m = new Uint8Array(a.n * b.n);
    for (let i = 0; i < a.n; i++) {
      const x1 = a.c1[i], x2 = a.c2[i], row = i * b.n;
      for (let o = 0; o < b.n; o++) {
        const y1 = b.c1[o], y2 = b.c2[o];
        if (x1 === y1 || x1 === y2 || x2 === y1 || x2 === y2) m[row + o] = 1;
      }
    }
    return m;
  }
  private eqMemo = new Map<string, Float32Array>();
  /** time spent building equity matrices (ms, for benchmarks) */
  eqMs = 0;
  /**
   * E[i * n1 + o] = OOP combo i's share of the pot against IP combo o (ties count half), averaged over
   * every runout of the remaining cards; 0 when the two combos conflict or one is blocked by the board.
   */
  private eqMatrix(board: number[]): Float32Array {
    const key = board.slice().sort((a, b) => a - b).join(',');
    let E = this.eqMemo.get(key);
    if (E) return E;
    if (this.inFlop) { this.buildFlopEquities(); E = this.eqMemo.get(key); if (E) return E; }
    const t0 = Date.now();
    const [P0, P1] = this.pl, n1 = P1.n, conf = this.conf;
    E = new Float32Array(P0.n * n1);
    let nR = 0;
    for (let r = 0; r < 52; r++) {
      if (board.includes(r)) continue;
      nR++;
      this.addShowdown(E, null, this.boardInfo([...board, r]), conf);
    }
    const inv = 1 / (nR - 4);
    for (let k = 0; k < E.length; k++) E[k] *= inv;
    this.eqMemo.set(key, E);
    this.eqMs += Date.now() - t0;
    return E;
  }

  /** E (and E2) += OOP's share of the pot against each IP combo on one 5-card board. */
  private addShowdown(E: Float32Array, E2: Float32Array | null, bi: BoardInfo, conf: Uint8Array) {
    const rk0 = bi.rank[0], rk1 = bi.rank[1], n0 = rk0.length, n1 = rk1.length;
    for (let i = 0; i < n0; i++) {
      const a = rk0[i];
      if (a < 0) continue;
      const row = i * n1;
      for (let o = 0; o < n1; o++) {
        const b = rk1[o];
        if (b < 0 || conf[row + o]) continue;
        const x = a > b ? 1 : a === b ? 0.5 : 0;
        if (x) { E[row + o] += x; if (E2) E2[row + o] += x; }
      }
    }
  }

  /** Flop solve: equity matrices of every turn board and of the flop, each 5-card runout compared once. */
  private buildFlopEquities() {
    const t0 = Date.now();
    const board = this.spot.board;
    const [P0, P1] = this.pl, size = P0.n * P1.n, conf = this.conf;
    const cards: number[] = [];
    for (let c = 0; c < 52; c++) if (!board.includes(c)) cards.push(c);
    const Et = new Map<number, Float32Array>();
    for (const t of cards) Et.set(t, new Float32Array(size));
    for (let a = 0; a < cards.length; a++) for (let b = a + 1; b < cards.length; b++) {
      const t = cards[a], r = cards[b];
      const bi = this.boardInfo([...board, t, r]);
      this.addShowdown(Et.get(t)!, Et.get(r)!, bi, conf);
      this.boards.delete([...board, t, r].sort((x, y) => x - y).join(',')); // not needed again
    }
    const Ef = new Float32Array(size);
    const invR = 1 / (cards.length - 1 - 4), invT = 1 / (cards.length - 4);
    for (const t of cards) {
      const E = Et.get(t)!;
      for (let k = 0; k < size; k++) { Ef[k] += E[k] * invR; E[k] *= invR; }
      this.eqMemo.set([...board, t].sort((x, y) => x - y).join(','), E);
    }
    for (let k = 0; k < size; k++) Ef[k] *= invT;
    this.eqMemo.set(board.slice().sort((x, y) => x - y).join(','), Ef);
    this.eqMs += Date.now() - t0;
  }

  /** Values of p's combos at an equity showdown (chip-linear in the share of the pot won). */
  private equityValue(p: 0 | 1, ro: Float64Array, node: ENode): Float64Array {
    const E = this.eqMatrix(node.board);
    const me = this.pl[p], n0 = this.pl[0].n, n1 = this.pl[1].n;
    const [uW, uL] = node.u[p];
    const c = this.compat(p, ro, node.board, undefined, this.alloc(me.n));
    if (p === 0) {
      for (let i = 0; i < n0; i++) {
        if (!c[i]) continue;
        let s = 0;
        const row = i * n1;
        for (let o = 0; o < n1; o++) { const r = ro[o]; if (r) s += E[row + o] * r; }
        c[i] = uL * c[i] + (uW - uL) * s;
      }
      return c;
    }
    const s = this.scr('eqs', n1);
    for (let i = 0; i < n0; i++) {
      const r = ro[i];
      if (!r) continue;
      const row = i * n1;
      for (let o = 0; o < n1; o++) s[o] += E[row + o] * r;
    }
    for (let o = 0; o < n1; o++) if (c[o]) c[o] = uL * c[o] + (uW - uL) * (c[o] - s[o]);
    return c;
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
  private currentSig(node: DNode): Arr {
    const n = this.pl[node.p].n, nA = node.acts.length, reg = node.reg, sig = node.sig;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let a = 0; a < nA; a++) { const x = reg[a * n + i]; if (x > 0) s += x; }
      if (s > 0) for (let a = 0; a < nA; a++) { const x = reg[a * n + i]; sig[a * n + i] = x > 0 ? x / s : 0; }
      else for (let a = 0; a < nA; a++) sig[a * n + i] = 1 / nA;
    }
    return sig;
  }

  /** Evaluation aid: keep turn nodes at their average strategy and re-solve only the river subtrees. */
  private freezeTurn = false;
  private avgFlat(node: DNode): Arr {
    const n = this.pl[node.p].n, nA = node.acts.length, src = node.ss, out = node.sig;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let a = 0; a < nA; a++) { const x = src[a * n + i]; if (x > 0) s += x; }
      for (let a = 0; a < nA; a++) { const x = src[a * n + i]; out[a * n + i] = s > 0 ? (x > 0 ? x / s : 0) : 1 / nA; }
    }
    return out;
  }
  /**
   * Turn-only exploitability: lock the turn strategies, solve every river subtree exactly for `iters`
   * iterations, then measure exploitability. Isolates the error of the turn decisions (benchmarks/tests).
   */
  turnExploitability(iters = 150): number {
    if (!this.inTurn) return this.exploitability();
    const reset = (node: Node) => {
      if (node.k === 2 || node.k === 3) return;
      if (node.k === 0 && node.board.length === 5) { node.reg.fill(0); node.ss.fill(0); }
      for (const c of node.ch) reset(c);
    };
    reset(this.root);
    const [K, t] = [this.sampleK, this.t];
    this.sampleK = 0; this.freezeTurn = true; this.t = 1;
    this.solve({ maxIters: iters });
    this.freezeTurn = false; this.sampleK = K; this.t = t; this.iterations -= iters;
    return this.exploitability();
  }

  private pool = new Map<number, Float64Array[]>();
  private alloc(n: number): Float64Array {
    const a = this.pool.get(n)?.pop();
    if (a) { a.fill(0); return a; }
    return new Float64Array(n);
  }
  /** pooled array whose contents the caller overwrites completely */
  private allocRaw(n: number): Float64Array {
    return this.pool.get(n)?.pop() ?? new Float64Array(n);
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
    const out = this.allocRaw(r.length);
    out.set(r);
    for (const i of this.pl[p].withCard[card]) out[i] = 0;
    return out;
  }

  private cfr(node: Node, p: 0 | 1, rs: Float64Array, ro: Float64Array): Float64Array {
    const me = this.pl[p];
    if (node.k === 3) return this.equityValue(p, ro, node);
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
      let anyO = false;
      for (let i = 0; i < ro.length; i++) if (ro[i]) { anyO = true; break; }
      if (!anyO) return v;
      const nC = node.cards.length;
      const sIdx = this.sampleIdx;
      const K = this.sampleK && sIdx ? this.sampleK : nC;
      // unbiased estimate of the average over all river cards when only K are dealt this iteration
      const wgt = (1 / (52 - node.board.length - 4)) * (nC / K);
      for (let j = 0; j < K; j++) {
        const ci = K === nC ? j : sIdx![j];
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
    const frozen = this.freezeTurn && node.board.length === 4;
    const sig = frozen ? this.avgFlat(node) : this.currentSig(node);
    if (node.p === p && frozen) {
      const v = this.alloc(me.n), n = me.n;
      for (let a = 0; a < nA; a++) {
        const r = this.allocRaw(n), off = a * n;
        for (let i = 0; i < n; i++) r[i] = rs[i] * sig[off + i];
        const x = this.cfr(node.ch[a], p, r, ro);
        this.free(r);
        for (let i = 0; i < n; i++) v[i] += sig[off + i] * x[i];
        this.free(x);
      }
      return v;
    }
    if (node.p === p) {
      const n = me.n;
      const v = this.alloc(n);
      const va: Float64Array[] = [];
      for (let a = 0; a < nA; a++) {
        const r = this.allocRaw(n);
        const off = a * n;
        for (let i = 0; i < n; i++) r[i] = rs[i] * sig[off + i];
        // values are needed for regrets even where own reach is zero (counterfactual)
        const x = this.cfr(node.ch[a], p, r, ro);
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
      const r = this.allocRaw(on);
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

  // ---------------- node-locking (exploit) ----------------
  /** one player's strategy replaced by its average strategy bent toward a bot profile */
  private lock: SolverLock | null = null;
  private lockMemo = new Map<DNode, Float64Array[]>();
  private withLock<T>(lock: SolverLock, f: () => T): T {
    const prev = this.lock;
    this.lock = lock;
    this.lockMemo.clear();
    try { return f(); } finally { this.lock = prev; this.lockMemo.clear(); }
  }
  /** Strategy a decision node is played with in evaluations: the average strategy, or the locked one. */
  private policy(node: DNode): Float64Array[] {
    const L = this.lock;
    if (!L || L.profile === 'gto' || node.p !== L.p) return this.strategy(node, true);
    let s = this.lockMemo.get(node);
    if (s) return s;
    s = this.strategy(node, true);
    const kinds = node.acts.map(a => a.kind), sizes = node.acts.map(a => a.chips);
    const n = this.pl[node.p].n, nA = node.acts.length, f = new Array<number>(nA);
    const str = this.strengths(node.p, node.board);
    const street = (node.board.length - 2) as 1 | 2 | 3;
    const scare = boardScare(node.board);
    for (let i = 0; i < n; i++) {
      for (let a = 0; a < nA; a++) f[a] = s[a][i];
      const b = bendFreqs(L.profile, kinds, sizes, f, { s: str[i], street, scare });
      for (let a = 0; a < nA; a++) s[a][i] = b[a];
    }
    this.lockMemo.set(node, s);
    return s;
  }

  /** Strength (0..1) of each combo of player p vs the opponent's range at the root, per board (memoized). */
  private strengthMemo = new Map<string, Float64Array>();
  private strengths(p: 0 | 1, board: number[]): Float64Array {
    const key = `${p}|${board.join(',')}`;
    let s = this.strengthMemo.get(key);
    if (s) return s;
    const me = this.pl[p], op = this.pl[1 - p];
    const opp = new Float64Array(NUM_COMBOS);
    for (let i = 0; i < op.n; i++) opp[op.idx[i]] = op.w[i];
    s = comboStrengths(board, me.idx, opp, 40);
    this.strengthMemo.set(key, s);
    return s;
  }

  /**
   * Best response of the player to act at `path` against an opponent locked to a bot profile.
   * Reaches along the path follow the locked strategy for the bot (average strategy for the other player);
   * below the node the bot keeps playing its locked strategy and the player to act plays the best response.
   * Returns, for each requested combo, the value of every action (same units as `query().evFor`), and
   * for the first requested combo how the bot answers each action (fold/call/raise share, locked vs GTO)
   * and the bot's range at the node (locked and GTO, 1326 weights) for equity comparisons.
   */
  exploit(path: PathStep[], lockP: 0 | 1, profile: BendProfile, combos: number[], opts: { cards?: number } = {}): ExploitInfo | null {
    const gtoReach = this.reaches(path);
    if (!gtoReach) return null;
    // chance nodes below: an evenly spread subset of the cards keeps the query fast (default: 16 river cards
    // in turn solves, 24 turn cards in flop solves; river solves have no chance node)
    const nCards = opts.cards ?? (this.inFlop ? 24 : 16);
    const nb = this.spot.board.length + path.filter(st => 'card' in st).length;
    if (nb < 5 && nCards < 52 - nb - 4) {
      const board = new Set(this.spot.board);
      for (const st of path) if ('card' in st) board.add(st.card);
      const cards: number[] = [];
      for (let c = 0; c < 52; c++) if (!board.has(c)) cards.push(c);
      const step = cards.length / nCards;
      this.evalCards = new Set(Array.from({ length: nCards }, (_, i) => cards[Math.floor(i * step + step / 2)]));
    }
    try { return this.exploitAt(path, lockP, profile, combos, gtoReach); } finally { this.evalCards = null; }
  }

  private exploitAt(path: PathStep[], lockP: 0 | 1, profile: BendProfile, combos: number[], gtoReach: [Float64Array, Float64Array]): ExploitInfo | null {
    return this.withLock({ p: lockP, profile }, () => {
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
          const sig = this.policy(node)[st.a];
          if (!sig) return null;
          for (let i = 0; i < r[node.p].length; i++) r[node.p][i] *= sig[i];
          node = node.ch[st.a];
        }
      }
      if (node.k !== 0 || node.p === lockP) return null;
      const dn = node, q = dn.p, o = lockP;
      const P = this.pl[q], O = this.pl[o];
      const comp = this.compat(q, r[o], dn.board);
      const vals = dn.ch.map(c => {
        const v = this.evalTree(c, q, r[o], true);
        for (let i = 0; i < v.length; i++) v[i] = comp[i] > 0 ? v[i] / comp[i] : 0;
        return v;
      });
      const evs: Record<number, number[]> = {};
      for (const c of combos) { const i = P.byCombo[c]; if (i >= 0) evs[c] = vals.map(v => v[i]); }
      // how the bot answers each action of the hero combo (card removal: bot combos sharing a card are out)
      const hero = combos[0];
      const blocked = (k: number) => hero !== undefined && (COMBO_C1[k] === COMBO_C1[hero] || COMBO_C1[k] === COMBO_C2[hero] || COMBO_C2[k] === COMBO_C1[hero] || COMBO_C2[k] === COMBO_C2[hero]);
      const gtoO = new Float64Array(O.n);
      for (let i = 0; i < O.n; i++) gtoO[i] = gtoReach[o][O.idx[i]];
      const answer = (child: Node, reach: Float64Array, locked: boolean): ExploitAnswer | null => {
        if (child.k !== 0 || child.p !== o) return null;
        const sig = locked ? this.policy(child) : this.strategy(child, true);
        const out = { fold: 0, call: 0, raise: 0 };
        let tot = 0;
        for (let i = 0; i < O.n; i++) {
          const w = reach[i];
          if (!(w > 0) || blocked(O.idx[i])) continue;
          tot += w;
          child.acts.forEach((a, ai) => {
            const x = w * sig[ai][i];
            if (a.kind === 'fold') out.fold += x;
            else if (a.kind === 'call' || a.kind === 'check') out.call += x;
            else out.raise += x;
          });
        }
        if (!(tot > 0)) return null;
        return { fold: out.fold / tot, call: out.call / tot, raise: out.raise / tot };
      };
      const answers = dn.ch.map(c => {
        const lockA = answer(c, r[o], true), gtoA = answer(c, gtoO, false);
        return lockA && gtoA ? { lock: lockA, gto: gtoA } : null;
      });
      const toFull = (x: Float64Array) => { const out = new Float64Array(NUM_COMBOS); for (let i = 0; i < O.n; i++) out[O.idx[i]] = x[i]; return out; };
      return { player: q, acts: dn.acts, evs, answers, botReach: toFull(r[o]), botReachGto: gtoReach[o] };
    });
  }

  /** chance cards evaluated in evalTree (null = all); flop exploitability uses a fixed subset */
  private evalCards: Set<number> | null = null;
  /** Value of the tree for p under average strategies (or best response if br). brLen: BR only at boards of that length. */
  private evalTree(node: Node, p: 0 | 1, ro: Float64Array, br = false, brLen = 0): Float64Array {
    const me = this.pl[p];
    if (node.k === 3) return this.equityValue(p, ro, node);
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
      const sub = this.evalCards;
      const nC = node.cards.length;
      let K = nC;
      if (sub) { K = 0; for (const c of node.cards) if (sub.has(c)) K++; }
      const wgt = (1 / (52 - node.board.length - 4)) * (nC / Math.max(1, K));
      for (let ci = 0; ci < nC; ci++) {
        const card = node.cards[ci];
        if (sub && K < nC && !sub.has(card)) continue;
        const vc = this.evalTree(node.ch[ci], p, this.maskCard(ro, (1 - p) as 0 | 1, card), br, brLen);
        for (let i = 0; i < me.n; i++) v[i] += vc[i] * wgt;
        for (const i of me.withCard[card]) v[i] -= vc[i] * wgt;
      }
      return v;
    }
    const sig = this.policy(node);
    const nA = node.acts.length;
    if (node.p === p) {
      const useBr = br && (!brLen || node.board.length === brLen);
      const v = new Float64Array(me.n).fill(useBr ? -Infinity : 0);
      for (let a = 0; a < nA; a++) {
        const x = this.evalTree(node.ch[a], p, ro, br, brLen);
        for (let i = 0; i < me.n; i++) v[i] = useBr ? Math.max(v[i], x[i]) : v[i] + sig[a][i] * x[i];
      }
      return v;
    }
    const v = new Float64Array(me.n);
    const on = this.pl[node.p].n;
    for (let a = 0; a < nA; a++) {
      const r = new Float64Array(on);
      let any = false;
      for (let i = 0; i < on; i++) { const x = ro[i] * sig[a][i]; r[i] = x; if (x) any = true; }
      if (!any) continue;
      const x = this.evalTree(node.ch[a], p, r, br, brLen);
      for (let i = 0; i < me.n; i++) v[i] += x[i];
    }
    return v;
  }

  private rootReach(p: 0 | 1): Float64Array {
    return this.pl[p].w.slice();
  }

  private rand(): number {
    // xorshift32, deterministic per solver
    let x = this.rngState;
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    this.rngState = x;
    return x / 4294967296;
  }

  /** Pick the river cards dealt in this iteration (same cards in every chance node of the tree). */
  private drawSample() {
    const nC = 52 - this.spot.board.length;
    if (!this.sampleIdx || this.sampleIdx.length !== nC) this.sampleIdx = Int32Array.from({ length: nC }, (_, i) => i);
    const a = this.sampleIdx;
    for (let i = 0; i < this.sampleK; i++) {
      const j = i + Math.floor(this.rand() * (nC - i));
      const t = a[i]; a[i] = a[j]; a[j] = t;
    }
  }

  /**
   * Both players' reach (1326 weights) at the end of `path` under the average strategies
   * (with `lock`: that player's strategy bent toward a bot profile, as the bot really plays).
   */
  reaches(path: PathStep[], lock?: SolverLock | null): [Float64Array, Float64Array] | null {
    if (lock && lock.profile !== 'gto') return this.withLock(lock, () => this.reaches(path));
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
        const sig = this.policy(node)[st.a];
        if (!sig) return null;
        for (let i = 0; i < r[node.p].length; i++) r[node.p][i] *= sig[i];
        node = node.ch[st.a];
      }
    }
    return [0, 1].map(p => {
      const out = new Float64Array(NUM_COMBOS);
      const P = this.pl[p];
      for (let i = 0; i < P.n; i++) out[P.idx[i]] = r[p][i];
      return out;
    }) as [Float64Array, Float64Array];
  }

  solve(opts: { maxIters?: number; timeMs?: number } = {}): this {
    const maxIters = opts.maxIters ?? 200;
    const deadline = opts.timeMs ? Date.now() + opts.timeMs : Infinity;
    for (let it = 0; it < maxIters; it++) {
      const t = this.t;
      this.dPos = Math.pow(t, 1.5) / (Math.pow(t, 1.5) + 1); this.dNeg = 0.5; this.dStrat = Math.pow(t / (t + 1), 2);
      if (this.sampleK) this.drawSample();
      for (const p of [0, 1] as const) this.free(this.cfr(this.root, p, this.rootReach(p), this.rootReach((1 - p) as 0 | 1)));
      this.t++;
      this.iterations++;
      if (Date.now() > deadline && it >= 8) break;
    }
    return this;
  }

  /**
   * Exploitability in prize-pool units (bb in cash), averaged over both players' ranges
   * (meaningful as a convergence check when utilities are chip-linear).
   * turnOnly: best responses only at turn decisions, river play kept at the average strategy —
   * a cheap convergence measure for turn solves whose river is re-solved once the card is dealt.
   */
  exploitability(opts: { turnOnly?: boolean; flopOnly?: boolean; turnCards?: number } = {}): number {
    const brLen = opts.turnOnly && this.inTurn ? 4 : opts.flopOnly && this.inFlop ? 3 : 0;
    // flop solves: estimate on a fixed, evenly spread subset of turn cards (all 49 is slow)
    if (this.inFlop && opts.turnCards && opts.turnCards < 49) {
      const cards: number[] = [];
      for (let c = 0; c < 52; c++) if (!this.spot.board.includes(c)) cards.push(c);
      const step = cards.length / opts.turnCards;
      this.evalCards = new Set(Array.from({ length: opts.turnCards }, (_, i) => cards[Math.floor(i * step + step / 2)]));
    }
    let tot = 0;
    try {
      for (const p of [0, 1] as const) {
        const ro = this.rootReach((1 - p) as 0 | 1);
        const br = this.evalTree(this.root, p, ro, true, brLen);
        const av = this.evalTree(this.root, p, ro, false);
        const w = this.pl[p].w, c = this.compat(p, ro, this.spot.board);
        let num = 0, den = 0;
        for (let i = 0; i < w.length; i++) { num += w[i] * (br[i] - av[i]); den += w[i] * c[i]; }
        tot += den > 0 ? num / den : 0;
      }
    } finally { this.evalCards = null; }
    return tot / 2;
  }

  /** Exploitability as a share of the pot at the root. */
  exploitabilityPot(opts: { turnOnly?: boolean; flopOnly?: boolean; turnCards?: number } = {}): number {
    const S = this.spot;
    const potU = S.chipEV ? S.pot / (S.bb ?? 1) : null;
    const ex = this.exploitability(opts);
    if (potU) return ex / potU;
    // ICM: compare to the $ swing of winning vs losing the pot right now
    const w = this.util(0, 0, 0), l = this.util(0, 0, 1);
    const swing = Math.abs(w[0] - l[0]) || 1;
    return ex / swing;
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

/**
 * Shrink a range to about `maxC` combos without biasing it: every hand class keeps a share of its combos
 * proportional to its weight (spread over the suit patterns that matter on this board), and the kept combos
 * carry the weight of the dropped ones so each class keeps its total weight.
 */
export function reduceRange(list: { k: number; w: number }[], board: number[], maxC: number, keep: number[]): { k: number; w: number }[] {
  const byClass = new Map<number, { k: number; w: number }[]>();
  let tot = 0;
  for (const c of list) {
    const cl = COMBO_CLASS[c.k];
    let a = byClass.get(cl);
    if (!a) { a = []; byClass.set(cl, a); }
    a.push(c); tot += c.w;
  }
  const bs = [0, 0, 0, 0];
  for (const c of board) bs[c & 3]++;
  // suit pattern of a combo relative to the board (flush potential), used to spread the kept combos
  const sig = (k: number) => {
    const a = COMBO_C1[k] & 3, b = COMBO_C2[k] & 3;
    return a === b ? 10 + bs[a] : Math.max(bs[a], bs[b]) * 4 + Math.min(bs[a], bs[b]);
  };
  const out: { k: number; w: number }[] = [];
  const keepSet = new Set(keep);
  for (const [cl, combos] of byClass) {
    const W = combos.reduce((s, c) => s + c.w, 0);
    let n = Math.max(1, Math.round((maxC * W) / tot));
    if (n >= combos.length) { out.push(...combos); continue; }
    // interleave suit patterns (flush potential), then the exact suits inside each pattern, so the kept
    // combos are spread evenly over the suits; heaviest first inside a bucket; real hands always kept
    // (each class starts at a different suit pattern so no suit is favoured across the range)
    const bySig = spread(combos, c => sig(c.k), cl, g => spread(g, c => (COMBO_C1[c.k] & 3) * 4 + (COMBO_C2[c.k] & 3), cl * 5));
    const picked: { k: number; w: number }[] = combos.filter(c => keepSet.has(c.k));
    for (const c of bySig) { if (picked.length >= n) break; if (!picked.includes(c)) picked.push(c); }
    const kw = picked.reduce((s, c) => s + c.w, 0);
    for (const c of picked) out.push({ k: c.k, w: (c.w * W) / kw });
  }
  return out;
}

/** Round-robin over the groups of `xs` (by `key`, starting at group `rot`), each group ordered by `inner`. */
function spread<T>(xs: T[], key: (x: T) => number, rot = 0, inner: (g: T[]) => T[] = g => g): T[] {
  const groups = new Map<number, T[]>();
  for (const x of xs) { const k = key(x); if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(x); }
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0] - b[0]).map(([, g]) => inner(g));
  const r = rot % sorted.length;
  const gl = [...sorted.slice(r), ...sorted.slice(0, r)];
  const out: T[] = [];
  for (let i = 0; out.length < xs.length; i++) for (const g of gl) if (i < g.length) out.push(g[i]);
  return out;
}

/** Fixed small turn solve used to estimate this device's speed (ms; lower is faster). */
export function benchSpot(): PFSpot {
  // Ks 7d 2c 9h, two medium ranges, 100bb SRP — deterministic weights without importing the equity tables
  const w = new Float64Array(NUM_COMBOS);
  for (let k = 0; k < NUM_COMBOS; k++) { const a = COMBO_C1[k] >> 2, b = COMBO_C2[k] >> 2; w[k] = a + b >= 16 || a === b ? 1 : 0; }
  return { board: [47, 21, 0, 30], ranges: [w, w], pot: 600, stacks: [9400, 9400], tableStacks: [9400, 9400], seats: [0, 1], payouts: [1, 0], chipEV: true, bb: 100, maxCombos: 100, tree: 'compact' };
}
export function runBench(): number {
  const t0 = Date.now();
  new PostflopSolver(benchSpot()).solve({ maxIters: 8 });
  return Date.now() - t0;
}
