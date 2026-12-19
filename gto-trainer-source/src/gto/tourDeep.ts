import { CashPreflopSolver } from './cashPreflop';
import { NUM_CLASSES } from './handclass';
import { TOUR_DEEP_PACKED } from './tourDeepData';

/**
 * Deep-stack tournament preflop (effective stack > 50bb): the cash ladder solver with a 1bb BB ante, solved
 * offline (chip EV; early in a big tournament ICM ≈ chip EV) at a few depths, 6-max plus a heads-up tree.
 * Tables of 3-5 players use the 6-max strategies of the last n seats (a player's strategy depends only on the
 * players still behind him, so this is exact apart from the missing early-position callers).
 *
 * Packed format (see scripts/genTourDeep.ts): per tree one base64 string of BITS-bit values, vectors in the order
 * open[0..n-2], then per pair (k<m) n1 C,R · n2 C,R · n3 C,R · n4 (the fold share is 1 - C - R).
 */
export const TOUR_DEEP_ANTE = 1;
export const TOUR_DEEP_DEPTHS = [60, 100, 200];
export const TOUR_DEEP_BITS = 5;

const N = NUM_CLASSES;

export function packSolver(s: CashPreflopSolver, bits = TOUR_DEEP_BITS): string {
  const vecs: Float64Array[] = [...s.open.slice(0, s.n - 1)];
  for (let k = 0; k < s.n - 1; k++) for (let m = k + 1; m < s.n; m++) {
    vecs.push(s.n1[k][m][1], s.n1[k][m][2], s.n2[k][m][1], s.n2[k][m][2], s.n3[k][m][1], s.n3[k][m][2], s.n4[k][m]);
  }
  const L = (1 << bits) - 1;
  const out = new Uint8Array(Math.ceil(vecs.length * N * bits / 8));
  let bitPos = 0;
  for (const v of vecs) for (let i = 0; i < N; i++) {
    const q = Math.round(Math.max(0, Math.min(1, v[i])) * L);
    for (let b = 0; b < bits; b++, bitPos++) if ((q >> b) & 1) out[bitPos >> 3] |= 1 << (bitPos & 7);
  }
  let str = '';
  for (let i = 0; i < out.length; i++) str += String.fromCharCode(out[i]);
  return btoa(str);
}

export function unpackSolver(str: string, n: number, depth: number, headsUp: boolean, bits = TOUR_DEEP_BITS): CashPreflopSolver {
  const s = new CashPreflopSolver({ n, depth, ante: TOUR_DEEP_ANTE, headsUp });
  const bin = atob(str);
  const L = (1 << bits) - 1;
  let bitPos = 0;
  const next = (): Float64Array => {
    const v = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      let q = 0;
      for (let b = 0; b < bits; b++, bitPos++) q |= ((bin.charCodeAt(bitPos >> 3) >> (bitPos & 7)) & 1) << b;
      v[i] = q / L;
    }
    return v;
  };
  const fold = (c: Float64Array, r: Float64Array) => Float64Array.from(c, (x, i) => Math.max(0, 1 - x - r[i]));
  for (let k = 0; k < n - 1; k++) s.open[k] = next();
  for (let k = 0; k < n - 1; k++) for (let m = k + 1; m < n; m++) {
    const rd = (): [Float64Array, Float64Array, Float64Array] => { const c = next(), r = next(); return [fold(c, r), c, r]; };
    s.n1[k][m] = rd(); s.n2[k][m] = rd(); s.n3[k][m] = rd();
    s.n4[k][m] = next();
  }
  return s;
}

const cache = new Map<string, CashPreflopSolver>();

/** Depth of the data nearest (in log scale) to an effective stack. */
export function tourDeepDepth(effBB: number): number {
  let best = TOUR_DEEP_DEPTHS[0];
  for (const d of TOUR_DEEP_DEPTHS) if (Math.abs(Math.log(d / effBB)) < Math.abs(Math.log(best / effBB))) best = d;
  return best;
}

/** Solver for a 6-max (`n` = 6) or heads-up (`n` = 2) tree at the depth nearest to `effBB`. */
export function tourDeepSolver(n: 2 | 6, effBB: number): CashPreflopSolver {
  const depth = tourDeepDepth(effBB);
  const key = `${n}_${depth}`;
  let s = cache.get(key);
  if (!s) { s = unpackSolver(TOUR_DEEP_PACKED[key], n, depth, n === 2); cache.set(key, s); }
  return s;
}
