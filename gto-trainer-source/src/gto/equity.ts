import { EQUITY_B64 } from './equityData';
import { COMBOS, NUM_CLASSES, TOTAL_COMBOS } from './handclass';

const N = NUM_CLASSES;

function decode(): Float32Array {
  const bin = atob(EQUITY_B64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const u16 = new Uint16Array(bytes.buffer);
  const out = new Float32Array(N * N);
  for (let i = 0; i < out.length; i++) out[i] = u16[i] / 65535;
  return out;
}

/** EQ[h * 169 + g] = all-in preflop equity of class h vs class g (ties count half). */
export const EQ = decode();

/** Equity of class h against a weighted range (weights per class, already combo-weighted). */
export function eqVsRange(h: number, rangeW: ArrayLike<number>): number {
  let num = 0, den = 0;
  const row = h * N;
  for (let g = 0; g < N; g++) {
    const w = rangeW[g];
    if (w > 0) { num += w * EQ[row + g]; den += w; }
  }
  return den > 0 ? num / den : 0.5;
}

/** Equity vs a random hand, per class. */
export const EQ_VS_RANDOM = Float64Array.from({ length: N }, (_, h) => eqVsRange(h, COMBOS));

/** Classes sorted strongest → weakest by equity vs random. */
export const STRENGTH_ORDER: number[] = Array.from({ length: N }, (_, i) => i).sort((a, b) => EQ_VS_RANDOM[b] - EQ_VS_RANDOM[a]);

/** Percentile (0 = best, 1 = worst) of each class by cumulative combos. */
export const STRENGTH_PCT = (() => {
  const pct = new Float64Array(N);
  let cum = 0;
  for (const h of STRENGTH_ORDER) { pct[h] = (cum + COMBOS[h] / 2) / TOTAL_COMBOS; cum += COMBOS[h]; }
  return pct;
})();

/** Combo-weighted range made of the top `fraction` of hands. */
export function topRange(fraction: number): Float64Array {
  const w = new Float64Array(N);
  for (let h = 0; h < N; h++) if (STRENGTH_PCT[h] <= fraction) w[h] = COMBOS[h];
  return w;
}
