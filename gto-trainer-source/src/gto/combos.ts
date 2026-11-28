import type { Card } from '../engine/cards';
import { classOf } from './handclass';

/** All 1326 two-card combos. */
export const NUM_COMBOS = 1326;
export const COMBO_C1 = new Uint8Array(NUM_COMBOS);
export const COMBO_C2 = new Uint8Array(NUM_COMBOS);
export const COMBO_CLASS = new Uint8Array(NUM_COMBOS);
const INDEX = new Int16Array(52 * 52).fill(-1);
{
  let k = 0;
  for (let a = 0; a < 52; a++) for (let b = a + 1; b < 52; b++) {
    COMBO_C1[k] = a; COMBO_C2[k] = b; COMBO_CLASS[k] = classOf(a, b);
    INDEX[a * 52 + b] = k; INDEX[b * 52 + a] = k;
    k++;
  }
}
export const comboIndex = (a: Card, b: Card) => INDEX[a * 52 + b];

/** Expand a 169-class frequency vector to 1326 combo weights (each combo gets its class frequency). */
export function classToCombos(classFreq: ArrayLike<number>): Float64Array {
  const w = new Float64Array(NUM_COMBOS);
  for (let k = 0; k < NUM_COMBOS; k++) w[k] = classFreq[COMBO_CLASS[k]];
  return w;
}

export function removeBlocked(w: Float64Array, cards: Card[]): Float64Array {
  const out = w.slice();
  for (let k = 0; k < NUM_COMBOS; k++) {
    for (const c of cards) if (COMBO_C1[k] === c || COMBO_C2[k] === c) { out[k] = 0; break; }
  }
  return out;
}
