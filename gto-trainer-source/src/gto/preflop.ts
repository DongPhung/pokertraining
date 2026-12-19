import { EQ } from './equity';
import { COMBOS, NUM_CLASSES, TOTAL_COMBOS } from './handclass';
import { icm } from './icm';
import { FieldIcm } from './fieldIcm';

const N = NUM_CLASSES;

export interface PreflopSpot {
  stacks: number[]; // chip stacks BEFORE posting, in seat order
  button: number;
  sb: number;
  bb: number;
  ante: number; // BB ante
  payouts: number[]; // remaining payouts (fractions of prize pool)
  /** multi-table tournament: stacks of every other alive player (see PushFoldSpot.field) */
  field?: number[];
}

/** Opener actions */
export const OF = 0, OR = 1, OS = 2; // fold, raise (open), shove
/** Responder actions vs an open raise */
export const RF = 0, RC = 1, RS = 2; // fold, call, 3bet-shove

type Vec = number[];

/**
 * Equity realization for called (non all-in) pots. Win probability = e^g / (e^g + (1-e)^g'),
 * with a larger exponent out of position: strong hands realize more, weak hands and OOP less
 * (they often have to give up to bets). At e = 0.5 the IP player wins about 55%.
 */
export const G_IP = 1.25, G_OOP = 1.6;
/** Extra exponent per player still behind a cold-caller (squeeze / multiway risk not in the tree). */
export const G_SQUEEZE = 0.12;
const realize = (e: number, gMe: number, gOpp: number) => {
  const me = Math.pow(Math.max(e, 1e-6), gMe), opp = Math.pow(Math.max(1 - e, 1e-6), gOpp);
  return me / (me + opp);
};

/**
 * Preflop ICM solver for 15–40bb final tables (fictitious play over 169 classes).
 * Tree (single-responder simplification: after the first non-fold response everyone else folds):
 *  - Opener (first to enter): fold / open-raise to R / all-in.
 *  - After an open-raise, each later player: fold / call / 3bet all-in.
 *    · call → heads-up pot, settled by equity with a position realization factor
 *    · 3bet all-in → opener: fold / call.
 *  - After an all-in open, each later player: fold / call.
 */
export class PreflopSolver {
  readonly spot: PreflopSpot;
  readonly n: number;
  readonly order: number[]; // seats in preflop action order
  readonly sbSeat: number;
  readonly bbSeat: number;
  readonly raiseTo: number[]; // per order index: open size (chips, total)
  readonly canShove: boolean[][]; // [k][m] m may 3bet-shove over k's raise
  readonly calledAllIn: boolean[][]; // [k][m] a call of k's raise puts someone all-in
  readonly ipVs: boolean[][]; // [k][m] true if k is in position vs m postflop
  readonly gam: number[][][]; // [k][m] → [exponent of opener k, exponent of caller m]
  private T: number[]; // max live chips per seat (stack - ante)
  private blind: number[];
  private anteOf: number[];
  private forcedIn: boolean[];

  // ICM vectors (by order indices)
  private vSteal: Vec[] = [];
  private vWalk: Vec;
  private vAllin: Vec[][][] = []; // [k][m][0 = k wins, 1 = m wins]
  private vCalled: Vec[][][] = [];
  private vReshFold: Vec[][] = []; // k raised, m shoved, k folds

  // strategies
  open: Float64Array[][]; // [k][action][h]
  vsRaise: Float64Array[][][]; // [k][m][action][h]
  vsResh: Float64Array[][]; // [k][m][h] prob opener calls m's 3bet-shove
  vsPush: Float64Array[][]; // [k][m][h] prob m calls k's open shove
  iterations = 0;

  constructor(spot: PreflopSpot) {
    this.spot = spot;
    const n = (this.n = spot.stacks.length);
    const S = spot.stacks;
    this.sbSeat = n === 2 ? spot.button : (spot.button + 1) % n;
    this.bbSeat = n === 2 ? (spot.button + 1) % n : (spot.button + 2) % n;
    const order: number[] = [];
    if (n === 2) order.push(this.sbSeat, this.bbSeat);
    else for (let k = 0; k < n; k++) order.push((this.bbSeat + 1 + k) % n);
    this.order = order;

    this.blind = new Array(n).fill(0);
    this.blind[this.sbSeat] = Math.min(spot.sb, S[this.sbSeat]);
    this.blind[this.bbSeat] = Math.min(spot.bb, S[this.bbSeat]);
    this.anteOf = new Array(n).fill(0);
    this.anteOf[this.bbSeat] = Math.min(spot.ante, S[this.bbSeat] - this.blind[this.bbSeat]);
    this.T = S.map((s, i) => s - this.anteOf[i]);
    this.forcedIn = S.map((_, i) => this.blind[i] >= this.T[i]);

    this.raiseTo = order.map(seat => {
      const size = seat === this.sbSeat && n > 2 ? 3 : 2.2;
      return Math.min(this.T[seat], Math.round(size * spot.bb));
    });
    // postflop order: SB, BB, then the rest by seat after BB (HU: BB first)
    const postIdx = (seat: number) => {
      if (n === 2) return seat === this.bbSeat ? 0 : 1;
      return (seat - this.sbSeat + n) % n;
    };
    this.ipVs = order.map(a => order.map(b => postIdx(a) > postIdx(b)));
    this.gam = order.map((_, k) => order.map((_, m) => {
      if (m <= k) return [1, 1];
      const ipK = this.ipVs[k][m];
      const behind = n - 1 - m; // players still to act after the caller
      return [ipK ? G_IP : G_OOP, (ipK ? G_OOP : G_IP) + G_SQUEEZE * behind];
    }));
    this.canShove = order.map((ks, k) => order.map((ms, m) => m > k && this.T[ms] > this.raiseTo[k] && !this.forcedIn[ms]));
    this.calledAllIn = order.map((ks, k) => order.map(ms => Math.min(this.T[ks], this.T[ms]) <= this.raiseTo[k]));

    const fm = spot.field ? new FieldIcm(n, spot.field, spot.payouts) : null;
    const pot0 = this.blind.reduce((a, b) => a + b, 0) + this.anteOf.reduce((a, b) => a + b, 0);
    const outcome = (X: number[], w: number): Vec => {
      const st = S.map((s, i) => s - X[i] - this.anteOf[i]);
      st[w] += X.reduce((a, b) => a + b, 0) + this.anteOf.reduce((a, b) => a + b, 0);
      return fm ? fm.equity(st) : icm(st, spot.payouts);
    };
    void pot0;
    const base = () => this.blind.slice();
    this.vSteal = order.map(seat => outcome(base(), seat));
    this.vWalk = outcome(base(), this.bbSeat);
    for (let k = 0; k < n; k++) {
      const ks = order[k];
      this.vAllin.push([]); this.vCalled.push([]); this.vReshFold.push([]);
      for (let m = 0; m < n; m++) {
        const ms = order[m];
        if (m <= k) { this.vAllin[k].push([]); this.vCalled[k].push([]); this.vReshFold[k].push([]); continue; }
        const E = Math.min(this.T[ks], this.T[ms]);
        const Xa = base(); Xa[ks] = E; Xa[ms] = E;
        this.vAllin[k].push([outcome(Xa, ks), outcome(Xa, ms)]);
        const C = Math.min(this.raiseTo[k], this.T[ks], this.T[ms]);
        const Xc = base(); Xc[ks] = Math.max(C, this.blind[ks]); Xc[ms] = Math.max(C, this.blind[ms]);
        this.vCalled[k].push([outcome(Xc, ks), outcome(Xc, ms)]);
        const Xf = base(); Xf[ks] = this.raiseTo[k];
        this.vReshFold[k].push(outcome(Xf, ms));
      }
    }

    const mk = (v: number) => new Float64Array(N).fill(v);
    this.open = order.map(() => [mk(0.5), mk(0.3), mk(0.2)]);
    this.vsRaise = order.map(() => order.map(() => [mk(0.6), mk(0.25), mk(0.15)]));
    this.vsResh = order.map(() => order.map(() => mk(0.3)));
    this.vsPush = order.map(() => order.map(() => mk(0.2)));
    order.forEach((seat, k) => {
      if (this.forcedIn[seat]) {
        this.open[k] = [mk(0), mk(0), mk(1)];
        for (let j = 0; j < k; j++) { this.vsRaise[j][k] = [mk(0), mk(1), mk(0)]; this.vsPush[j][k].fill(1); }
      }
    });
    for (let k = 0; k < n; k++) for (let m = k + 1; m < n; m++) {
      if (!this.canShove[k][m] && !this.forcedIn[order[m]]) {
        const v = this.vsRaise[k][m];
        for (let h = 0; h < N; h++) { v[RC][h] += v[RS][h]; v[RS][h] = 0; }
      }
    }
  }

  private weighted(strat: Float64Array): Float64Array {
    const w = new Float64Array(N);
    for (let h = 0; h < N; h++) w[h] = strat[h] * COMBOS[h];
    return w;
  }
  private static sum(a: ArrayLike<number>) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s; }
  private eqVector(w: Float64Array): Float64Array {
    const den = PreflopSolver.sum(w);
    const out = new Float64Array(N);
    if (den <= 0) { out.fill(0.5); return out; }
    for (let h = 0; h < N; h++) {
      let s = 0;
      const row = h * N;
      for (let g = 0; g < N; g++) { const x = w[g]; if (x) s += x * EQ[row + g]; }
      out[h] = s / den;
    }
    return out;
  }

  private evalMemo: ReturnType<PreflopSolver['evaluate']> | null = null;
  /** evaluate() memoized for a finished solve (strategies no longer change). */
  evaluateCached(): ReturnType<PreflopSolver['evaluate']> {
    if (!this.evalMemo) this.evalMemo = this.evaluate();
    return this.evalMemo;
  }

  evaluate() {
    const n = this.n;
    const wO = this.open.map(acts => acts.map(a => this.weighted(a)));
    const pO = wO.map(acts => acts.map(w => PreflopSolver.sum(w) / TOTAL_COMBOS));
    const eqVsRaiseRange = wO.map(acts => this.eqVector(acts[OR]));
    const eqVsShoveRange = wO.map(acts => this.eqVector(acts[OS]));
    type Pair = {
      pF: number; pC: number; pS: number; eqVsC: Float64Array; eqVsS: Float64Array;
      pKcall: number; eqVsKcall: Float64Array; eCalledK: number; eResh: number;
      pPC: number; eqVsPC: Float64Array; ePush: number;
    };
    const P: Pair[][] = [];
    for (let k = 0; k < n; k++) {
      P.push([]);
      const wR = wO[k][OR], wS = wO[k][OS];
      const sR = PreflopSolver.sum(wR), sS = PreflopSolver.sum(wS);
      for (let m = 0; m < n; m++) {
        if (m <= k) { P[k].push(null as unknown as Pair); continue; }
        const v = this.vsRaise[k][m];
        const wC = this.weighted(v[RC]), wSh = this.weighted(v[RS]);
        const pC = PreflopSolver.sum(wC) / TOTAL_COMBOS, pS = PreflopSolver.sum(wSh) / TOTAL_COMBOS;
        const eqVsC = this.eqVector(wC), eqVsS = this.eqVector(wSh);
        const wRC = new Float64Array(N);
        for (let h = 0; h < N; h++) wRC[h] = wR[h] * this.vsResh[k][m][h];
        const sRC = PreflopSolver.sum(wRC);
        const pKcall = sR > 0 ? sRC / sR : 0;
        const eqVsKcall = this.eqVector(wRC);
        const allin = this.calledAllIn[k][m];
        let eC = 0, eR = 0;
        for (let h = 0; h < N; h++) {
          if (wR[h]) eC += wR[h] * (allin ? eqVsC[h] : realize(eqVsC[h], this.gam[k][m][0], this.gam[k][m][1]));
          if (wRC[h]) eR += wRC[h] * eqVsS[h];
        }
        const wPC = this.weighted(this.vsPush[k][m]);
        const eqVsPC = this.eqVector(wPC);
        let eP = 0;
        for (let h = 0; h < N; h++) if (wS[h]) eP += wS[h] * eqVsPC[h];
        P[k].push({
          pF: Math.max(0, 1 - pC - pS), pC, pS, eqVsC, eqVsS, pKcall, eqVsKcall,
          eCalledK: sR > 0 ? eC / sR : 0.5, eResh: sRC > 0 ? eR / sRC : 0.5,
          pPC: PreflopSolver.sum(wPC) / TOTAL_COMBOS, eqVsPC, ePush: sS > 0 ? eP / sS : 0.5,
        });
      }
    }
    const mix = (a: Vec, b: Vec, t: number) => a.map((x, i) => t * x + (1 - t) * b[i]);
    const afterRaise: Vec[][] = [], afterPush: Vec[][] = [];
    for (let k = 0; k < n; k++) {
      afterRaise.push(new Array(n + 1)); afterPush.push(new Array(n + 1));
      let vr = this.vSteal[k].slice(), vp = this.vSteal[k].slice();
      afterRaise[k][n] = vr; afterPush[k][n] = vp;
      for (let m = n - 1; m > k; m--) {
        const q = P[k][m];
        const called = mix(this.vCalled[k][m][0], this.vCalled[k][m][1], q.eCalledK);
        const reshCall = mix(this.vAllin[k][m][0], this.vAllin[k][m][1], q.eResh);
        const resh = mix(reshCall, this.vReshFold[k][m], q.pKcall);
        vr = vr.map((x, i) => q.pF * x + q.pC * called[i] + q.pS * resh[i]);
        afterRaise[k][m] = vr;
        const show = mix(this.vAllin[k][m][0], this.vAllin[k][m][1], q.ePush);
        vp = vp.map((x, i) => (1 - q.pPC) * x + q.pPC * show[i]);
        afterPush[k][m] = vp;
      }
    }
    const openV: Vec[] = new Array(n);
    openV[n - 1] = this.vWalk;
    for (let k = n - 2; k >= 0; k--) {
      const [f, r, s] = pO[k];
      openV[k] = openV[k + 1].map((x, i) => f * x + r * afterRaise[k][k + 1][i] + s * afterPush[k][k + 1][i]);
    }
    return { pO, P, afterRaise, afterPush, openV, eqVsRaiseRange, eqVsShoveRange };
  }

  /** $EV of [fold, raise, shove] for opener k holding h. */
  openerEV(E: ReturnType<PreflopSolver['evaluate']>, k: number, h: number): [number, number, number] {
    const n = this.n, seat = this.order[k];
    const fold = E.openV[k + 1][seat];
    let raise = 0, shove = 0, rr = 1, rp = 1;
    const cs = this.vsResh;
    for (let m = k + 1; m < n; m++) {
      const q = E.P[k][m];
      const eC = this.calledAllIn[k][m] ? q.eqVsC[h] : realize(q.eqVsC[h], this.gam[k][m][0], this.gam[k][m][1]);
      const called = eC * this.vCalled[k][m][0][seat] + (1 - eC) * this.vCalled[k][m][1][seat];
      const eS = q.eqVsS[h];
      const respCall = eS * this.vAllin[k][m][0][seat] + (1 - eS) * this.vAllin[k][m][1][seat];
      const respFold = this.vReshFold[k][m][seat];
      const c = cs[k][m][h];
      raise += rr * (q.pC * called + q.pS * (c * respCall + (1 - c) * respFold));
      rr *= q.pF;
      const eP = q.eqVsPC[h];
      shove += rp * q.pPC * (eP * this.vAllin[k][m][0][seat] + (1 - eP) * this.vAllin[k][m][1][seat]);
      rp *= 1 - q.pPC;
    }
    raise += rr * this.vSteal[k][seat];
    shove += rp * this.vSteal[k][seat];
    return [fold, raise, shove];
  }

  /** $EV of [fold, call, shove] for m facing k's open raise, holding g. */
  responderEV(E: ReturnType<PreflopSolver['evaluate']>, k: number, m: number, g: number): [number, number, number] {
    const seat = this.order[m];
    const q = E.P[k][m];
    const fold = E.afterRaise[k][m + 1][seat];
    const e = E.eqVsRaiseRange[k][g];
    const eM = this.calledAllIn[k][m] ? e : realize(e, this.gam[k][m][1], this.gam[k][m][0]);
    const call = eM * this.vCalled[k][m][1][seat] + (1 - eM) * this.vCalled[k][m][0][seat];
    let shove = -Infinity;
    if (this.canShove[k][m]) {
      const eK = q.eqVsKcall[g];
      shove = q.pKcall * (eK * this.vAllin[k][m][1][seat] + (1 - eK) * this.vAllin[k][m][0][seat]) + (1 - q.pKcall) * this.vReshFold[k][m][seat];
    }
    return [fold, call, shove];
  }

  /** $EV of [fold, call] for opener k facing m's 3bet-shove, holding h. */
  reshoveEV(E: ReturnType<PreflopSolver['evaluate']>, k: number, m: number, h: number): [number, number] {
    const seat = this.order[k];
    const e = E.P[k][m].eqVsS[h];
    return [this.vReshFold[k][m][seat], e * this.vAllin[k][m][0][seat] + (1 - e) * this.vAllin[k][m][1][seat]];
  }

  /** $EV of [fold, call] for m facing k's open shove, holding g. */
  pushCallEV(E: ReturnType<PreflopSolver['evaluate']>, k: number, m: number, g: number): [number, number] {
    const seat = this.order[m];
    const e = E.eqVsShoveRange[k][g];
    return [E.afterPush[k][m + 1][seat], e * this.vAllin[k][m][1][seat] + (1 - e) * this.vAllin[k][m][0][seat]];
  }

  solve(iterations = 120): this {
    const n = this.n;
    const argmax = (v: number[]) => { let b = 0; for (let i = 1; i < v.length; i++) if (v[i] > v[b]) b = i; return b; };
    for (let t = 0; t < iterations; t++) {
      const E = this.evaluate();
      const a = 1 / (t + 2);
      for (let k = 0; k < n - 1; k++) {
        const ks = this.order[k];
        if (!this.forcedIn[ks]) {
          const o = this.open[k];
          for (let h = 0; h < N; h++) {
            const br = argmax(this.openerEV(E, k, h));
            for (let x = 0; x < 3; x++) o[x][h] += ((x === br ? 1 : 0) - o[x][h]) * a;
          }
        }
        for (let m = k + 1; m < n; m++) {
          if (this.forcedIn[this.order[m]]) continue;
          const v = this.vsRaise[k][m], r = this.vsResh[k][m], p = this.vsPush[k][m];
          for (let g = 0; g < N; g++) {
            const br = argmax(this.responderEV(E, k, m, g));
            for (let x = 0; x < 3; x++) v[x][g] += ((x === br ? 1 : 0) - v[x][g]) * a;
            const pe = this.pushCallEV(E, k, m, g);
            p[g] += ((pe[1] > pe[0] ? 1 : 0) - p[g]) * a;
          }
          if (!this.forcedIn[ks]) {
            for (let h = 0; h < N; h++) {
              const re = this.reshoveEV(E, k, m, h);
              r[h] += ((re[1] > re[0] ? 1 : 0) - r[h]) * a;
            }
          }
        }
      }
      this.iterations++;
      this.evalMemo = null;
    }
    return this;
  }

  exportStrategies() {
    const a = (x: Float64Array) => Array.from(x);
    return {
      open: this.open.map(r => r.map(a)),
      vsRaise: this.vsRaise.map(r => r.map(q => q.map(a))),
      vsResh: this.vsResh.map(r => r.map(a)),
      vsPush: this.vsPush.map(r => r.map(a)),
    };
  }
  importStrategies(d: ReturnType<PreflopSolver['exportStrategies']>) {
    const f = (x: number[]) => Float64Array.from(x);
    this.open = d.open.map(r => r.map(f));
    this.vsRaise = d.vsRaise.map(r => r.map(q => q.map(f)));
    this.vsResh = d.vsResh.map(r => r.map(f));
    this.vsPush = d.vsPush.map(r => r.map(f));
    this.iterations = -1;
    this.evalMemo = null;
  }

  /** Average $ gain available to the opener at each node by best-responding (diagnostic). */
  exploitability(): number {
    const E = this.evaluate();
    let worst = 0;
    for (let k = 0; k < this.n - 1; k++) {
      let gain = 0;
      for (let h = 0; h < N; h++) {
        const ev = this.openerEV(E, k, h);
        const cur = ev[0] * this.open[k][0][h] + ev[1] * this.open[k][1][h] + ev[2] * this.open[k][2][h];
        gain += COMBOS[h] * (Math.max(...ev) - cur);
      }
      worst = Math.max(worst, gain / TOTAL_COMBOS);
      for (let m = k + 1; m < this.n; m++) {
        let g2 = 0;
        for (let g = 0; g < N; g++) {
          const ev = this.responderEV(E, k, m, g);
          const v = this.vsRaise[k][m];
          const cur = ev[0] * v[0][g] + ev[1] * v[1][g] + (isFinite(ev[2]) ? ev[2] * v[2][g] : 0);
          g2 += COMBOS[g] * (Math.max(...ev) - cur);
        }
        worst = Math.max(worst, g2 / TOTAL_COMBOS);
      }
    }
    return worst;
  }
}

const cache = new Map<string, PreflopSolver>();
export function hasPreflop(spot: PreflopSpot) { return cache.has(JSON.stringify(spot)); }
export function primePreflop(spot: PreflopSpot, d: ReturnType<PreflopSolver['exportStrategies']>) {
  const s = new PreflopSolver(spot);
  s.importStrategies(d);
  cache.set(JSON.stringify(spot), s);
}
export function solvePreflop(spot: PreflopSpot, iterations = 120): PreflopSolver {
  const key = JSON.stringify(spot);
  let s = cache.get(key);
  if (!s) {
    s = new PreflopSolver(spot).solve(iterations);
    cache.set(key, s);
    if (cache.size > 20) cache.delete(cache.keys().next().value!);
  }
  return s;
}
