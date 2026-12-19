import { EQ } from './equity';
import { COMBOS, NUM_CLASSES, TOTAL_COMBOS } from './handclass';
import { icm } from './icm';
import { FieldIcm } from './fieldIcm';

const N = NUM_CLASSES;

export interface PushFoldSpot {
  stacks: number[]; // chip stacks BEFORE posting, in seat order
  button: number;
  sb: number;
  bb: number;
  ante: number; // BB ante
  payouts: number[]; // payouts for the remaining places (index 0 = 1st)
  /**
   * Multi-table tournament: stacks of every other alive player (not at this table). Then `payouts` covers
   * table + field and the $ model is the tournament-wide one (fieldIcm.ts). Absent: final table, icm().
   */
  field?: number[];
}

export interface PushFoldSolution {
  spot: PushFoldSpot;
  order: number[]; // seats in preflop action order
  push: Float64Array[]; // push[k][h] for opener at order index k
  call: Float64Array[][]; // call[k][m][h] caller at order index m facing push by k
  iterations: number;
  /** $EV of each player at equilibrium (root node) */
  rootEV: number[];
}

/**
 * Multi-way push/fold Nash solver with ICM (fictitious play over 169 hand classes).
 * Model: players act in order; the first to enter must go all-in; after a push each later player
 * may call all-in or fold. Simplification: at most one caller (after a call the rest fold).
 * Card removal between players is ignored.
 */
export class PushFoldSolver {
  readonly spot: PushFoldSpot;
  readonly n: number;
  readonly order: number[];
  private post: number[]; // chips each seat has posted (incl. BB ante)
  private avail: number[]; // max chips a seat can put in "live" (stack minus ante for BB)
  private forcedIn: boolean[]; // already all-in by posting
  private icmSteal: number[][]; // [k] → ICM vector if opener k pushes and all fold
  private icmWalk: number[];
  private icmShow: number[][][][]; // [k][m][w] w=0: k wins, w=1: m wins
  push: Float64Array[];
  call: Float64Array[][];
  iterations = 0;

  constructor(spot: PushFoldSpot) {
    this.spot = spot;
    const n = (this.n = spot.stacks.length);
    const sbSeat = n === 2 ? spot.button : (spot.button + 1) % n;
    const bbSeat = n === 2 ? (spot.button + 1) % n : (spot.button + 2) % n;
    const order: number[] = [];
    if (n === 2) order.push(sbSeat, bbSeat);
    else for (let k = 0; k < n; k++) order.push((bbSeat + 1 + k) % n);
    this.order = order;

    const S = spot.stacks;
    this.post = new Array(n).fill(0);
    this.post[sbSeat] = Math.min(spot.sb, S[sbSeat]);
    const bbBlind = Math.min(spot.bb, S[bbSeat]);
    const bbAnte = Math.min(spot.ante, S[bbSeat] - bbBlind);
    this.post[bbSeat] = bbBlind + bbAnte;
    this.avail = S.map((s, i) => (i === bbSeat ? s - bbAnte : s));
    this.forcedIn = S.map((s, i) => this.post[i] >= s);
    const anteOf = (i: number) => (i === bbSeat ? bbAnte : 0);

    const fm = spot.field ? new FieldIcm(n, spot.field, spot.payouts) : null;
    const toICM = fm ? (st: number[]) => fm.equity(st) : (st: number[]) => icm(st, spot.payouts);
    // steal outcomes
    this.icmSteal = order.map(kSeat => {
      const st = S.map((s, i) => (i === kSeat ? s : s - this.post[i]));
      st[kSeat] += this.post.reduce((a, p, i) => a + (i === kSeat ? 0 : p), 0);
      return toICM(st);
    });
    {
      const st = S.slice();
      st[sbSeat] -= this.post[sbSeat];
      st[bbSeat] += this.post[sbSeat];
      this.icmWalk = toICM(st);
    }
    this.icmShow = order.map((kSeat, k) => order.map((mSeat, m) => {
      if (m <= k) return [];
      const E = Math.min(this.avail[kSeat], this.avail[mSeat]);
      const others = S.map((_, i) => i).filter(i => i !== kSeat && i !== mSeat);
      const deadOthers = others.reduce((a, i) => a + this.post[i], 0);
      const anteIn = anteOf(kSeat) + anteOf(mSeat);
      const pot = 2 * E + deadOthers + anteIn;
      const res: number[][] = [];
      for (const [w, l] of [[kSeat, mSeat], [mSeat, kSeat]]) {
        const st = S.slice();
        for (const i of others) st[i] -= this.post[i];
        st[l] = S[l] - E - anteOf(l);
        st[w] = S[w] - E - anteOf(w) + pot;
        res.push(toICM(st));
      }
      return res;
    }));

    this.push = order.map(() => new Float64Array(N).fill(0.3));
    this.call = order.map(() => order.map(() => new Float64Array(N).fill(0.2)));
    // forced players
    order.forEach((seat, k) => {
      if (this.forcedIn[seat]) {
        this.push[k].fill(1);
        for (let j = 0; j < k; j++) this.call[j][k].fill(1);
      }
    });
  }

  // ---- helpers over current strategies ----
  private weighted(strat: Float64Array): Float64Array {
    const w = new Float64Array(N);
    for (let h = 0; h < N; h++) w[h] = strat[h] * COMBOS[h];
    return w;
  }

  /** eqv[h] = equity of class h vs weighted range w (0.5 if empty). */
  private eqVector(w: Float64Array): Float64Array {
    let den = 0;
    for (let g = 0; g < N; g++) den += w[g];
    const out = new Float64Array(N);
    if (den <= 0) { out.fill(0.5); return out; }
    for (let h = 0; h < N; h++) {
      let s = 0;
      const row = h * N;
      for (let g = 0; g < N; g++) s += w[g] * EQ[row + g];
      out[h] = s / den;
    }
    return out;
  }

  /** Compute all EV tables for the current strategy profile. */
  private evalMemo: ReturnType<PushFoldSolver['evaluate']> | null = null;
  /** evaluate() memoized for a finished solve (strategies no longer change). */
  evaluateCached(): ReturnType<PushFoldSolver['evaluate']> {
    if (!this.evalMemo) this.evalMemo = this.evaluate();
    return this.evalMemo;
  }

  evaluate() {
    const n = this.n;
    const pushW = this.push.map(s => this.weighted(s));
    const pPush = pushW.map(w => w.reduce((a, b) => a + b, 0) / TOTAL_COMBOS);
    const callW: Float64Array[][] = [];
    const pCall: number[][] = [];
    const eqVsCall: Float64Array[][] = []; // [k][m][h]: opener hand h vs m's calling range
    const eqVsPush: Float64Array[] = pushW.map(w => this.eqVector(w)); // [k][g]: caller hand g vs k's push range
    const eqRR: number[][] = [];
    for (let k = 0; k < n; k++) {
      callW.push([]); pCall.push([]); eqVsCall.push([]); eqRR.push([]);
      const den = pushW[k].reduce((a, b) => a + b, 0);
      for (let m = 0; m < n; m++) {
        if (m <= k) { callW[k].push(new Float64Array(0)); pCall[k].push(0); eqVsCall[k].push(new Float64Array(0)); eqRR[k].push(0.5); continue; }
        const w = this.weighted(this.call[k][m]);
        callW[k].push(w);
        const cw = w.reduce((a, b) => a + b, 0);
        pCall[k].push(cw / TOTAL_COMBOS);
        const ev = this.eqVector(w);
        eqVsCall[k].push(ev);
        // range vs range: k's push range vs m's call range
        let s = 0;
        for (let h = 0; h < N; h++) s += pushW[k][h] * ev[h];
        eqRR[k].push(den > 0 ? s / den : 0.5);
      }
    }
    // values (vectors) of "facing push from k, next decider m" nodes: after[k][m]
    const after: number[][][] = [];
    for (let k = 0; k < n; k++) {
      after.push(new Array(n + 1));
      let v = this.icmSteal[k].slice();
      after[k][n] = v;
      for (let m = n - 1; m > k; m--) {
        const show = this.icmShow[k][m];
        const e = eqRR[k][m];
        const pc = pCall[k][m];
        v = v.map((x, i) => (1 - pc) * x + pc * (e * show[0][i] + (1 - e) * show[1][i]));
        after[k][m] = v;
      }
    }
    // opener node values: open[k] (k = n-1 → BB walk)
    const open: number[][] = new Array(n);
    open[n - 1] = this.icmWalk;
    for (let k = n - 2; k >= 0; k--) {
      const pp = pPush[k];
      open[k] = open[k + 1].map((x, i) => (1 - pp) * x + pp * after[k][k + 1][i]);
    }
    return { pPush, pCall, eqVsCall, eqVsPush, after, open };
  }

  /** $EV of push vs fold for opener k with hand h. */
  openerEV(E: ReturnType<PushFoldSolver['evaluate']>, k: number, h: number): { push: number; fold: number } {
    const n = this.n, seat = this.order[k];
    let ev = 0, reach = 1;
    for (let m = k + 1; m < n; m++) {
      const pc = E.pCall[k][m];
      const e = E.eqVsCall[k][m][h];
      const show = this.icmShow[k][m];
      ev += reach * pc * (e * show[0][seat] + (1 - e) * show[1][seat]);
      reach *= 1 - pc;
    }
    ev += reach * this.icmSteal[k][seat];
    return { push: ev, fold: E.open[k + 1][seat] };
  }

  /** $EV of call vs fold for caller m facing push by k, with hand g. */
  callerEV(E: ReturnType<PushFoldSolver['evaluate']>, k: number, m: number, g: number): { call: number; fold: number } {
    const seat = this.order[m];
    const e = E.eqVsPush[k][g];
    const show = this.icmShow[k][m];
    return { call: e * show[1][seat] + (1 - e) * show[0][seat], fold: E.after[k][m + 1][seat] };
  }

  /** Run fictitious play. */
  solve(iterations = 300): PushFoldSolution {
    const n = this.n;
    for (let t = 0; t < iterations; t++) {
      const E = this.evaluate();
      const alpha = 1 / (t + 2);
      for (let k = 0; k < n - 1; k++) {
        if (this.forcedIn[this.order[k]]) continue;
        const s = this.push[k];
        for (let h = 0; h < N; h++) {
          const v = this.openerEV(E, k, h);
          const br = v.push > v.fold ? 1 : 0;
          s[h] += (br - s[h]) * alpha;
        }
        for (let m = k + 1; m < n; m++) {
          if (this.forcedIn[this.order[m]]) continue;
          const c = this.call[k][m];
          for (let g = 0; g < N; g++) {
            const v = this.callerEV(E, k, m, g);
            const br = v.call > v.fold ? 1 : 0;
            c[g] += (br - c[g]) * alpha;
          }
        }
      }
      this.iterations++;
      this.evalMemo = null;
    }
    const E = this.evaluate();
    return {
      spot: this.spot, order: this.order, push: this.push, call: this.call,
      iterations: this.iterations, rootEV: E.open[0],
    };
  }

  exportStrategies() {
    return { push: this.push.map(a => Array.from(a)), call: this.call.map(r => r.map(a => Array.from(a))) };
  }
  importStrategies(d: ReturnType<PushFoldSolver['exportStrategies']>) {
    this.push = d.push.map(a => Float64Array.from(a));
    this.call = d.call.map(r => r.map(a => Float64Array.from(a)));
    this.iterations = -1;
    this.evalMemo = null;
  }

  /** Max $ any player could gain by deviating (in each decision node, averaged over hands). */
  exploitability(): number {
    const E = this.evaluate();
    let worst = 0;
    for (let k = 0; k < this.n - 1; k++) {
      let gain = 0, tot = 0;
      for (let h = 0; h < N; h++) {
        const v = this.openerEV(E, k, h);
        const cur = this.push[k][h] * v.push + (1 - this.push[k][h]) * v.fold;
        gain += COMBOS[h] * (Math.max(v.push, v.fold) - cur); tot += COMBOS[h];
      }
      worst = Math.max(worst, gain / tot);
    }
    return worst;
  }
}

const cache = new Map<string, PushFoldSolver>();

export function spotKey(s: PushFoldSpot): string {
  const k: unknown[] = [s.stacks, s.button, s.sb, s.bb, s.ante, s.payouts];
  if (s.field) k.push(s.field);
  return JSON.stringify(k);
}

export function hasPushFold(spot: PushFoldSpot) { return cache.has(spotKey(spot)); }
export function primePushFold(spot: PushFoldSpot, d: ReturnType<PushFoldSolver['exportStrategies']>) {
  const s = new PushFoldSolver(spot);
  s.importStrategies(d);
  cache.set(spotKey(spot), s);
}

/** Solve (cached). Returns the solver so callers can query EVs. */
export function solvePushFold(spot: PushFoldSpot, iterations = 300): PushFoldSolver {
  const key = spotKey(spot);
  let s = cache.get(key);
  if (!s) {
    s = new PushFoldSolver(spot);
    s.solve(iterations);
    cache.set(key, s);
    if (cache.size > 30) cache.delete(cache.keys().next().value!);
  }
  return s;
}
