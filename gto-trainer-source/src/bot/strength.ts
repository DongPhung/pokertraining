import { evaluate } from '../engine/evaluator';
import { NUM_COMBOS, COMBO_C1, COMBO_C2 } from '../gto/combos';

/**
 * Hand strength of combos at a node: equity (0..1) vs a weighted opponent range on the current board.
 *  - river: exact share of the opponent's range the combo beats (ties count half); 1 = cannot lose
 *  - flop/turn: the same share averaged over runouts (so draws count), every river card on the turn,
 *    an evenly spread subset of (turn, river) pairs on the flop
 * Card removal: the opponent's combos sharing a card with ours are left out.
 * Light imports only (evaluator + combo tables): used by the solver Web Worker for node-locking too.
 */
export function comboStrengths(board: readonly number[], mine: ArrayLike<number>, opp: ArrayLike<number>, flopRunouts = 90): Float64Array {
  const n = mine.length;
  const out = new Float64Array(n);
  const onBoard = new Uint8Array(52);
  for (const c of board) onBoard[c] = 1;
  const oppIdx: number[] = [];
  for (let k = 0; k < NUM_COMBOS; k++) if (opp[k] > 0 && !onBoard[COMBO_C1[k]] && !onBoard[COMBO_C2[k]]) oppIdx.push(k);
  if (!oppIdx.length) { out.fill(0.5); return out; }
  const runouts = runoutsOf(board, onBoard, flopRunouts);
  const cnt = new Float64Array(n);
  const cards = new Array<number>(7);
  const oRank = new Float64Array(oppIdx.length), oW = new Float64Array(oppIdx.length);
  const ord: number[] = oppIdx.map((_, i) => i);
  const sortedR = new Float64Array(oppIdx.length), cumW = new Float64Array(oppIdx.length + 1);
  const withCard: number[][] = Array.from({ length: 52 }, () => []);
  oppIdx.forEach((k, j) => { withCard[COMBO_C1[k]].push(j); withCard[COMBO_C2[k]].push(j); });
  for (const ro of runouts) {
    const full = board.concat(ro);
    for (let i = 0; i < 5; i++) cards[2 + i] = full[i];
    const blocked = (c: number) => ro.includes(c);
    let m = 0;
    for (let j = 0; j < oppIdx.length; j++) {
      const k = oppIdx[j];
      if (blocked(COMBO_C1[k]) || blocked(COMBO_C2[k])) { oRank[j] = -1; oW[j] = 0; continue; }
      cards[0] = COMBO_C1[k]; cards[1] = COMBO_C2[k];
      oRank[j] = evaluate(cards); oW[j] = opp[k]; m++;
    }
    if (!m) continue;
    ord.sort((a, b) => oRank[a] - oRank[b]);
    cumW[0] = 0;
    for (let j = 0; j < ord.length; j++) { sortedR[j] = oRank[ord[j]]; cumW[j + 1] = cumW[j] + oW[ord[j]]; }
    const tot = cumW[ord.length];
    if (!(tot > 0)) continue;
    for (let i = 0; i < n; i++) {
      const k = mine[i];
      const c1 = COMBO_C1[k], c2 = COMBO_C2[k];
      if (onBoard[c1] || onBoard[c2] || blocked(c1) || blocked(c2)) continue;
      cards[0] = c1; cards[1] = c2;
      const r = evaluate(cards);
      const lo = lowerBound(sortedR, ord.length, r), hi = lowerBound(sortedR, ord.length, r + 0.5);
      let won = cumW[lo] + 0.5 * (cumW[hi] - cumW[lo]), all = tot;
      // card removal: opponent combos holding one of our cards (a combo holding both is listed twice)
      for (const c of [c1, c2]) for (const j of withCard[c]) {
        const w = oW[j];
        if (!(w > 0)) continue;
        const k = oppIdx[j];
        if (c === c2 && (COMBO_C1[k] === c1 || COMBO_C2[k] === c1)) continue;
        all -= w;
        if (oRank[j] < r) won -= w; else if (oRank[j] === r) won -= 0.5 * w;
      }
      if (!(all > 1e-12)) continue;
      out[i] += won / all;
      cnt[i]++;
    }
  }
  for (let i = 0; i < n; i++) out[i] = cnt[i] > 0 ? out[i] / cnt[i] : 0.5;
  return out;
}

/** Strength of a single combo (see comboStrengths). */
export function comboStrength(board: readonly number[], combo: number, opp: ArrayLike<number>): number {
  return comboStrengths(board, [combo], opp)[0];
}

function lowerBound(a: Float64Array, n: number, x: number): number {
  let lo = 0, hi = n;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; }
  return lo;
}

/** Cards to come: [] on the river, every card on the turn, an even spread of pairs on the flop. */
function runoutsOf(board: readonly number[], onBoard: Uint8Array, flopRunouts: number): number[][] {
  if (board.length >= 5) return [[]];
  const rest: number[] = [];
  for (let c = 0; c < 52; c++) if (!onBoard[c]) rest.push(c);
  if (board.length === 4) return rest.map(c => [c]);
  const pairs: number[][] = [];
  for (let a = 0; a < rest.length; a++) for (let b = a + 1; b < rest.length; b++) pairs.push([rest[a], rest[b]]);
  if (pairs.length <= flopRunouts) return pairs;
  // stride coprime-ish with the pair layout so turn and river cards both spread
  const out: number[][] = [];
  const step = pairs.length / flopRunouts;
  for (let i = 0; i < flopRunouts; i++) out.push(pairs[Math.floor(i * step + step / 2)]);
  return out;
}
