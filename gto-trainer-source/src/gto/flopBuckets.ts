import { evaluate, categoryOf, STRAIGHT } from '../engine/evaluator';
import { parseCards, type Card } from '../engine/cards';

/**
 * Hand groups on the flop (made hand × draw), used to store pre-solved flop strategies compactly and to
 * carry them over from a representative flop to a similar real flop.
 */
export const BUCKET_NAMES = [
  'Sảnh / thùng / cù lũ+', 'Sám (set, trips)', 'Hai đôi',
  'Overpair', 'Overpair + draw',
  'Top pair kicker tốt', 'Top pair kicker tốt + draw',
  'Top pair kicker yếu', 'Top pair kicker yếu + draw',
  'Đôi giữa', 'Đôi giữa + draw',
  'Đôi yếu', 'Đôi yếu + draw',
  'A-high', 'A-high + gutshot', 'A-high + draw mạnh', 'A-high + combo draw',
  'Mậu thầu', 'Mậu thầu + gutshot', 'Mậu thầu + draw mạnh', 'Mậu thầu + combo draw',
];
export const NUM_BUCKETS = BUCKET_NAMES.length;

/** When a group is empty on the stored flop, try these instead (closest first). */
export const BUCKET_FALLBACK: number[][] = [
  [1, 2], [2, 0], [1, 3],
  [5, 2], [3, 6],
  [3, 7, 2], [5, 8, 4],
  [5, 9], [7, 6, 10],
  [11, 7], [9, 12, 8],
  [9, 13], [11, 10, 19],
  [17, 11], [13, 18], [14, 19, 13], [15, 20, 14],
  [13, 11], [17, 14], [18, 15, 17], [19, 16, 18],
];

const JACK = 9, ACE = 12;

/** Ranks (as a bitmask) that complete a straight together with `mask`, not counting straights already made. */
function straightOuts(mask: number): number {
  const has = (m: number) => {
    const x = (m << 1) | ((m >> 12) & 1);
    for (let hi = 13; hi >= 4; hi--) if (((x >> (hi - 4)) & 31) === 31) return true;
    return false;
  };
  if (has(mask)) return 0;
  let n = 0;
  for (let r = 0; r < 13; r++) if (!(mask & (1 << r)) && has(mask | (1 << r))) n++;
  return n;
}

/** Group of hole cards (c1, c2) on a 3-card flop. */
export function flopBucket(c1: Card, c2: Card, flop: ArrayLike<Card>): number {
  const cards = [c1, c2, flop[0], flop[1], flop[2]];
  const cat = categoryOf(evaluate(cards, 5));
  if (cat >= STRAIGHT) return 0;
  const br = [flop[0] >> 2, flop[1] >> 2, flop[2] >> 2];
  const distinct = [...new Set(br)].sort((a, b) => b - a);
  let h1 = c1 >> 2, h2 = c2 >> 2;
  if (h2 > h1) [h1, h2] = [h2, h1];
  const cnt = (r: number) => br.filter(x => x === r).length;
  const m1 = cnt(h1), m2 = cnt(h2);
  // draws
  const suits = [0, 0, 0, 0];
  for (const c of cards) suits[c & 3]++;
  let fd = false;
  for (let s = 0; s < 4; s++) if (suits[s] === 4 && ((c1 & 3) === s || (c2 & 3) === s)) fd = true;
  let mask = 0;
  for (const c of cards) mask |= 1 << (c >> 2);
  const outs = straightOuts(mask);
  const oesd = outs >= 2, gut = outs === 1;
  const strongDraw = fd || oesd;
  const pair = (base: number) => base + (strongDraw ? 1 : 0);
  const top = distinct[0], second = distinct[1] ?? -1;
  if (h1 === h2) {
    if (m1 >= 1) return 1; // set (quads is a monster above)
    if (h1 > top) return pair(3);
    if (h1 > second) return pair(9);
    return pair(11);
  }
  if (m1 >= 2 || m2 >= 2) return 1; // trips
  if (m1 >= 1 && m2 >= 1) return 2;
  if (m1 >= 1 || m2 >= 1) {
    const pr = m1 >= 1 ? h1 : h2, kick = m1 >= 1 ? h2 : h1;
    if (pr === top) return kick >= JACK ? pair(5) : pair(7);
    if (pr === second) return pair(9);
    return pair(11);
  }
  const level = fd && (oesd || gut) ? 3 : strongDraw ? 2 : gut ? 1 : 0;
  return (h1 === ACE ? 13 : 17) + level;
}

// ---------------- representative flops ----------------
/**
 * Flops solved offline (scripts/genFlop.ts). Any real flop is matched to the closest one of the same
 * texture (paired or not, rainbow / two-tone / monotone).
 */
export const REP_FLOPS = [
  // rainbow
  'As Kd 7c', 'As 8d 3c', 'Ks Qd 9c', 'Ks 9d 4c', 'Qs Jd 6c', 'Js Td 8c', 'Ts 6d 2c', '9s 8d 5c', '7s 4d 2c', '6s 5d 4c',
  // two-tone: the top card suited (As Js 6d) or the two lower cards suited (Ad 7h 4h)
  'As Js 6d', 'Ad 7h 4h', 'Ks 8s 3d', 'Kd Th 5h', 'Qs Ts 7d', 'Jd 9s 4s', 'Ts 9s 5d', '8d 6s 4s', '7h 5d 2h', '6s 4s 2d',
  // monotone
  'As 9s 5s', 'Ks Js 4s', '8s 6s 5s',
  // paired
  'As Ad 6c', 'Ks 8d 8c', 'Qs Qd 9s', '9s 5d 5c', '7s 7d 2c', 'Js 4d 4s',
];

export interface FlopTexture { paired: number; suits: number; ranks: number[]; suitedHigh: boolean }
export function texture(flop: ArrayLike<Card>): FlopTexture {
  const ranks = [flop[0] >> 2, flop[1] >> 2, flop[2] >> 2].sort((a, b) => b - a);
  const distinctR = new Set(ranks).size;
  const ss = [flop[0] & 3, flop[1] & 3, flop[2] & 3];
  const distinctS = new Set(ss).size;
  // two-tone: is the top card one of the suited pair?
  let suitedHigh = false;
  if (distinctS === 2) {
    const sorted = [0, 1, 2].sort((a, b) => (flop[b] >> 2) - (flop[a] >> 2));
    const hs = flop[sorted[0]] & 3;
    suitedHigh = ss.filter(s => s === hs).length === 2;
  }
  return { paired: 3 - distinctR, suits: distinctS, ranks, suitedHigh };
}

/** distance between two flops of the same texture class (Infinity across classes) */
export function flopDistance(a: FlopTexture, b: FlopTexture): number {
  if (Math.min(a.paired, 1) !== Math.min(b.paired, 1) || a.suits !== b.suits) return Infinity;
  let d = 2 * Math.abs(a.ranks[0] - b.ranks[0]) + 1.2 * Math.abs(a.ranks[1] - b.ranks[1]) + 0.8 * Math.abs(a.ranks[2] - b.ranks[2]);
  // connectedness: gaps between the cards
  const gap = (t: FlopTexture) => t.ranks[0] - t.ranks[2];
  d += 0.5 * Math.abs(gap(a) - gap(b));
  if (a.suits === 2 && a.suitedHigh !== b.suitedHigh) d += 1;
  if (a.paired !== b.paired) d += 3; // trips board vs paired
  return d;
}

const REP_TEX = REP_FLOPS.map(f => texture(parseCards(f)));
/** Index of the representative flop closest to `flop`, and its distance. */
export function nearestRepFlop(flop: ArrayLike<Card>): { idx: number; dist: number } {
  const t = texture(flop);
  let idx = -1, dist = Infinity;
  REP_TEX.forEach((r, i) => { const d = flopDistance(t, r); if (d < dist) { dist = d; idx = i; } });
  return { idx, dist };
}
