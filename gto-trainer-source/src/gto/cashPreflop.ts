import { EQ } from './equity';
import { COMBOS, NUM_CLASSES, TOTAL_COMBOS } from './handclass';

const N = NUM_CLASSES;
const F = 0, C = 1, R = 2;

/**
 * Cash-game preflop solver (chip EV, bb units, blinds 0.5/1, no ante) for a full raise ladder:
 *   opener: fold / open (2.5bb, SB 3bb)
 *   responder (first non-fold ends the others): fold / call / 3bet (3x IP, 4x OOP)
 *   opener vs 3bet: fold / call / 4bet (2.2x)
 *   responder vs 4bet: fold / call / 5bet all-in
 *   opener vs 5bet: fold / call
 * A raise that would put in ≥45% of the stack becomes all-in (and the ladder stops there).
 * Called pots are settled by equity with position realization (exponent model) and a
 * penalty for cold-callers with players still behind; all-ins use raw equity.
 */
export interface CashTree {
  n: number;
  depth: number; // effective stack in bb
  /** BB ante in bb, posted by the BB as dead money (tournaments). Default 0 = cash. */
  ante?: number;
  /** two players only: the SB is the button, so it is in position postflop (default false = 6-max seat order) */
  headsUp?: boolean;
}

const G = {
  srp: [1.25, 1.6], // [IP, OOP] single-raised pot
  p3: [1.15, 1.4],
  p4: [1.05, 1.15],
  squeeze: 0.12,
};

const realize = (e: number, gMe: number, gOpp: number) => {
  const me = Math.pow(Math.max(e, 1e-6), gMe), opp = Math.pow(Math.max(1 - e, 1e-6), gOpp);
  return me / (me + opp);
};

type Strat3 = [Float64Array, Float64Array, Float64Array];

export class CashPreflopSolver {
  readonly n: number;
  readonly depth: number;
  readonly ante: number;
  readonly headsUp: boolean;
  readonly blind: number[]; // by order index
  readonly O: number[]; // open size per opener
  readonly T: number[][]; // 3bet size [k][m] (capped at depth)
  readonly Fr: number[][]; // 4bet size
  readonly t3AllIn: boolean[][];
  readonly t4AllIn: boolean[][];
  readonly ipM: boolean[][]; // m in position vs k
  readonly dead: number[][];
  open: Float64Array[];
  n1: Strat3[][];
  n2: Strat3[][];
  n3: Strat3[][];
  n4: Float64Array[][];
  iterations = 0;

  constructor(tree: CashTree) {
    const n = (this.n = tree.n), D = (this.depth = tree.depth);
    this.ante = tree.ante ?? 0;
    this.headsUp = !!tree.headsUp && n === 2;
    this.blind = Array.from({ length: n }, (_, i) => (i === n - 2 ? 0.5 : i === n - 1 ? 1 : 0));
    this.O = Array.from({ length: n }, (_, k) => (k === n - 2 ? 3 : 2.5));
    // postflop order: SB first … BTN last (heads-up the SB is the button and acts last)
    const postIdx = (i: number) => (this.headsUp ? n - 1 - i : i <= n - 3 ? i + 2 : i - (n - 2));
    this.ipM = Array.from({ length: n }, (_, k) => Array.from({ length: n }, (_, m) => postIdx(m) > postIdx(k)));
    this.T = this.O.map((o, k) => Array.from({ length: n }, (_, m) => Math.min(D, (this.ipM[k][m] ? 3 : 4) * o)));
    this.t3AllIn = this.T.map(r => r.map(t => t >= 0.45 * D));
    this.Fr = this.T.map((r, k) => r.map((t, m) => (this.t3AllIn[k][m] ? D : Math.min(D, 2.2 * t))));
    this.t4AllIn = this.Fr.map((r, k) => r.map((f, m) => this.t3AllIn[k][m] || f >= 0.45 * D));
    const totalBlinds = this.blind.reduce((a, b) => a + b, 0) + this.ante; // the ante is dead money
    this.dead = Array.from({ length: n }, (_, k) => Array.from({ length: n }, (_, m) => totalBlinds - this.blind[k] - this.blind[m]));
    const mk = (v: number) => new Float64Array(N).fill(v);
    const s3 = (f: number, c: number, r: number): Strat3 => [mk(f), mk(c), mk(r)];
    this.open = Array.from({ length: n }, () => mk(0.3));
    this.n1 = Array.from({ length: n }, () => Array.from({ length: n }, () => s3(0.6, 0.25, 0.15)));
    this.n2 = Array.from({ length: n }, () => Array.from({ length: n }, () => s3(0.5, 0.35, 0.15)));
    this.n3 = Array.from({ length: n }, () => Array.from({ length: n }, () => s3(0.5, 0.3, 0.2)));
    this.n4 = Array.from({ length: n }, () => Array.from({ length: n }, () => mk(0.3)));
    for (let k = 0; k < n; k++) for (let m = k + 1; m < n; m++) {
      if (this.t3AllIn[k][m]) { this.n2[k][m] = s3(0.6, 0.4, 0); }
      if (this.t4AllIn[k][m]) { this.n3[k][m] = s3(0.6, 0.4, 0); }
    }
  }

  private w(s: Float64Array, base?: Float64Array): Float64Array {
    const out = new Float64Array(N);
    for (let h = 0; h < N; h++) out[h] = s[h] * (base ? base[h] : COMBOS[h]);
    return out;
  }
  private static sum(a: ArrayLike<number>) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s; }
  private eqVector(w: Float64Array): Float64Array {
    const den = CashPreflopSolver.sum(w);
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

  /** Evaluate the profile: per-pair range quantities needed by the EV functions. */
  evaluate() {
    const n = this.n;
    const wOpen = this.open.map(o => this.w(o));
    const eqVsOpen = wOpen.map(w => this.eqVector(w));
    const P: any[][] = [];
    for (let k = 0; k < n - 1; k++) {
      P.push([]);
      const sOpen = CashPreflopSolver.sum(wOpen[k]);
      for (let m = 0; m < n; m++) {
        if (m <= k) { P[k].push(null); continue; }
        const n1 = this.n1[k][m], n2 = this.n2[k][m], n3 = this.n3[k][m];
        const wC1 = this.w(n1[C]), wR3 = this.w(n1[R]);
        const sR3 = CashPreflopSolver.sum(wR3);
        const wKf2 = this.w(n2[F], wOpen[k]), wKc2 = this.w(n2[C], wOpen[k]), wKr4 = this.w(n2[R], wOpen[k]);
        const sKr4 = CashPreflopSolver.sum(wKr4);
        const wMc3 = this.w(n3[C], wR3), wMs5 = this.w(n3[R], wR3);
        const wKc4 = this.w(this.n4[k][m], wKr4);
        const sum = CashPreflopSolver.sum;
        P[k].push({
          pC1: sum(wC1) / TOTAL_COMBOS, pR1: sum(wR3) / TOTAL_COMBOS, pF1: Math.max(0, 1 - (sum(wC1) + sR3) / TOTAL_COMBOS),
          eqVsC1: this.eqVector(wC1), eqVsR3: this.eqVector(wR3),
          pKf2: sOpen ? sum(wKf2) / sOpen : 1, pKc2: sOpen ? sum(wKc2) / sOpen : 0, pKr2: sOpen ? sKr4 / sOpen : 0,
          eqVsKc2: this.eqVector(wKc2), eqVsKr4: this.eqVector(wKr4),
          pMf3: sR3 ? sum(this.w(n3[F], wR3)) / sR3 : 1, pMc3: sR3 ? sum(wMc3) / sR3 : 0, pMr3: sR3 ? sum(wMs5) / sR3 : 0,
          eqVsMc3: this.eqVector(wMc3), eqVsMs5: this.eqVector(wMs5),
          pKc4: sKr4 ? sum(wKc4) / sKr4 : 0, eqVsKc4: this.eqVector(wKc4),
        });
      }
    }
    return { eqVsOpen, P };
  }

  // ---------- EVs (bb, relative to the start of the hand) ----------
  /** k facing m's 5bet all-in: [fold, call] */
  ev4(E: ReturnType<CashPreflopSolver['evaluate']>, k: number, m: number, h: number): [number, number] {
    const D = this.depth, dead = this.dead[k][m];
    const e = E.P[k][m].eqVsMs5[h];
    return [-this.Fr[k][m], e * (2 * D + dead) - D];
  }
  /** m facing k's 4bet: [fold, call, 5bet all-in] */
  ev3(E: ReturnType<CashPreflopSolver['evaluate']>, k: number, m: number, g: number): [number, number, number] {
    const D = this.depth, dead = this.dead[k][m], q = E.P[k][m];
    const T = this.T[k][m], Fr = this.Fr[k][m];
    const ip = this.ipM[k][m];
    const e = q.eqVsKr4[g];
    const call = this.t4AllIn[k][m]
      ? e * (2 * Fr + dead) - Fr
      : realize(e, ip ? G.p4[0] : G.p4[1], ip ? G.p4[1] : G.p4[0]) * (2 * Fr + dead) - Fr;
    const shove = this.t4AllIn[k][m] ? -Infinity
      : (1 - q.pKc4) * (Fr + dead) + q.pKc4 * (q.eqVsKc4[g] * (2 * D + dead) - D);
    return [-T, call, shove];
  }
  /** k facing m's 3bet: [fold, call, 4bet] */
  ev2(E: ReturnType<CashPreflopSolver['evaluate']>, k: number, m: number, h: number): [number, number, number] {
    const D = this.depth, dead = this.dead[k][m], q = E.P[k][m];
    const O = this.O[k], T = this.T[k][m], Fr = this.Fr[k][m];
    const ipK = !this.ipM[k][m];
    const e = q.eqVsR3[h];
    const call = this.t3AllIn[k][m]
      ? e * (2 * T + dead) - T
      : realize(e, ipK ? G.p3[0] : G.p3[1], ipK ? G.p3[1] : G.p3[0]) * (2 * T + dead) - T;
    let raise = -Infinity;
    if (!this.t3AllIn[k][m]) {
      const ec = q.eqVsMc3[h];
      const called = this.t4AllIn[k][m]
        ? ec * (2 * D + dead) - D
        : realize(ec, ipK ? G.p4[0] : G.p4[1], ipK ? G.p4[1] : G.p4[0]) * (2 * Fr + dead) - Fr;
      const v4 = this.ev4(E, k, m, h);
      const c4 = this.n4[k][m][h];
      const resp = this.t4AllIn[k][m] ? 0 : c4 * v4[1] + (1 - c4) * v4[0];
      raise = q.pMf3 * (T + dead) + q.pMc3 * called + q.pMr3 * resp;
    }
    return [-O, call, raise];
  }
  /** m facing k's open: [fold, call, 3bet] */
  ev1(E: ReturnType<CashPreflopSolver['evaluate']>, k: number, m: number, g: number): [number, number, number] {
    const dead = this.dead[k][m], q = E.P[k][m];
    const O = this.O[k], T = this.T[k][m];
    const ip = this.ipM[k][m];
    const behind = this.n - 1 - m;
    const gm = (ip ? G.srp[0] : G.srp[1]) + G.squeeze * behind, gk = ip ? G.srp[1] : G.srp[0];
    const call = realize(E.eqVsOpen[k][g], gm, gk) * (2 * O + dead) - O;
    const ec = q.eqVsKc2[g];
    const called = this.t3AllIn[k][m]
      ? ec * (2 * T + dead) - T
      : realize(ec, ip ? G.p3[0] : G.p3[1], ip ? G.p3[1] : G.p3[0]) * (2 * T + dead) - T;
    let v3val = 0;
    if (!this.t3AllIn[k][m]) {
      const v3 = this.ev3(E, k, m, g);
      const s = this.n3[k][m];
      v3val = s[F][g] * v3[0] + s[C][g] * v3[1] + (isFinite(v3[2]) ? s[R][g] * v3[2] : 0);
    }
    const raise = q.pKf2 * (O + dead) + q.pKc2 * called + q.pKr2 * v3val;
    return [-this.blind[m], call, raise];
  }
  /** opener k: [fold, open] */
  ev0(E: ReturnType<CashPreflopSolver['evaluate']>, k: number, h: number): [number, number] {
    const n = this.n, O = this.O[k];
    let v = 0, reach = 1;
    for (let m = k + 1; m < n; m++) {
      const q = E.P[k][m], dead = this.dead[k][m];
      const ipK = !this.ipM[k][m];
      const behind = n - 1 - m;
      const gk = ipK ? G.srp[0] : G.srp[1], gm = (ipK ? G.srp[1] : G.srp[0]) + G.squeeze * behind;
      const called = realize(q.eqVsC1[h], gk, gm) * (2 * O + dead) - O;
      const v2 = this.ev2(E, k, m, h);
      const s = this.n2[k][m];
      const v2val = s[F][h] * v2[0] + s[C][h] * v2[1] + (isFinite(v2[2]) ? s[R][h] * v2[2] : 0);
      v += reach * (q.pC1 * called + q.pR1 * v2val);
      reach *= q.pF1;
    }
    const steal = this.blind.reduce((a, b) => a + b, 0) + this.ante - this.blind[k];
    v += reach * steal;
    return [-this.blind[k], v];
  }

  solve(iterations = 300): this {
    const n = this.n;
    const br = (v: number[]) => { let b = 0; for (let i = 1; i < v.length; i++) if (v[i] > v[b]) b = i; return b; };
    for (let t = 0; t < iterations; t++) {
      const E = this.evaluate();
      const a = 1 / (t + 2);
      const upd = (s: Float64Array[], h: number, b: number) => { for (let x = 0; x < s.length; x++) s[x][h] += ((x === b ? 1 : 0) - s[x][h]) * a; };
      for (let k = 0; k < n - 1; k++) {
        for (let h = 0; h < N; h++) {
          const v = this.ev0(E, k, h);
          this.open[k][h] += ((v[1] > v[0] ? 1 : 0) - this.open[k][h]) * a;
        }
        for (let m = k + 1; m < n; m++) {
          for (let h = 0; h < N; h++) {
            upd(this.n1[k][m], h, br(this.ev1(E, k, m, h)));
            upd(this.n2[k][m], h, br(this.ev2(E, k, m, h)));
            if (!this.t3AllIn[k][m]) upd(this.n3[k][m], h, br(this.ev3(E, k, m, h)));
            if (!this.t4AllIn[k][m]) {
              const v4 = this.ev4(E, k, m, h);
              this.n4[k][m][h] += ((v4[1] > v4[0] ? 1 : 0) - this.n4[k][m][h]) * a;
            }
          }
        }
      }
      this.iterations++;
    }
    return this;
  }

  // ---------- (de)serialization: quantized to bytes, base64 ----------
  exportData(): CashPreflopData {
    const q = (a: Float64Array) => b64(Uint8Array.from(a, x => Math.round(Math.max(0, Math.min(1, x)) * 255)));
    const pairs = (f: (k: number, m: number) => string[]) => {
      const out: Record<string, string[]> = {};
      for (let k = 0; k < this.n - 1; k++) for (let m = k + 1; m < this.n; m++) out[`${k}_${m}`] = f(k, m);
      return out;
    };
    return {
      n: this.n, depth: this.depth, iterations: this.iterations,
      ...(this.ante ? { ante: this.ante } : {}), ...(this.headsUp ? { headsUp: true } : {}),
      open: this.open.slice(0, this.n - 1).map(q),
      n1: pairs((k, m) => this.n1[k][m].map(q)),
      n2: pairs((k, m) => this.n2[k][m].map(q)),
      n3: pairs((k, m) => this.n3[k][m].map(q)),
      n4: pairs((k, m) => [q(this.n4[k][m])]),
    };
  }

  static fromData(d: CashPreflopData): CashPreflopSolver {
    const s = new CashPreflopSolver({ n: d.n, depth: d.depth, ante: d.ante, headsUp: d.headsUp });
    const u = (str: string) => Float64Array.from(unb64(str), x => x / 255);
    d.open.forEach((x, k) => { s.open[k] = u(x); });
    for (const [key, arr] of Object.entries(d.n1)) { const [k, m] = key.split('_').map(Number); s.n1[k][m] = arr.map(u) as Strat3; }
    for (const [key, arr] of Object.entries(d.n2)) { const [k, m] = key.split('_').map(Number); s.n2[k][m] = arr.map(u) as Strat3; }
    for (const [key, arr] of Object.entries(d.n3)) { const [k, m] = key.split('_').map(Number); s.n3[k][m] = arr.map(u) as Strat3; }
    for (const [key, arr] of Object.entries(d.n4)) { const [k, m] = key.split('_').map(Number); s.n4[k][m] = u(arr[0]); }
    s.iterations = d.iterations;
    return s;
  }

  /** Deep copy (for node-locking opponents to profile strategies). */
  clone(): CashPreflopSolver {
    const s = new CashPreflopSolver({ n: this.n, depth: this.depth, ante: this.ante, headsUp: this.headsUp });
    const c = (a: Float64Array) => a.slice();
    s.open = this.open.map(c);
    s.n1 = this.n1.map(r => r.map(x => x.map(c) as Strat3));
    s.n2 = this.n2.map(r => r.map(x => x.map(c) as Strat3));
    s.n3 = this.n3.map(r => r.map(x => x.map(c) as Strat3));
    s.n4 = this.n4.map(r => r.map(c));
    s.iterations = this.iterations;
    return s;
  }

  private memo: ReturnType<CashPreflopSolver['evaluate']> | null = null;
  evaluateCached() { return this.memo ?? (this.memo = this.evaluate()); }
}

export interface CashPreflopData {
  n: number; depth: number; iterations: number;
  ante?: number; headsUp?: boolean;
  open: string[];
  n1: Record<string, string[]>; n2: Record<string, string[]>; n3: Record<string, string[]>; n4: Record<string, string[]>;
}

function b64(u: Uint8Array): string {
  let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s);
}
function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
