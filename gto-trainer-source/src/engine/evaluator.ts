import type { Card } from './cards';

// Hand categories
export const HIGH_CARD = 0, PAIR = 1, TWO_PAIR = 2, TRIPS = 3, STRAIGHT = 4,
  FLUSH = 5, FULL_HOUSE = 6, QUADS = 7, STRAIGHT_FLUSH = 8;

export const CATEGORY_NAMES_VI = [
  'Mậu thầu', 'Một đôi', 'Hai đôi', 'Sám cô', 'Sảnh', 'Thùng', 'Cù lũ', 'Tứ quý', 'Thùng phá sảnh',
];

const K = 16; // kicker base

/** Highest straight top-rank in a rank bitmask (bit r = rank r present), or -1. Handles wheel. */
function straightHigh(mask: number): number {
  // add ace as low card at bit -1 → shift everything up by one
  const m = (mask << 1) | ((mask >> 12) & 1);
  for (let hi = 13; hi >= 4; hi--) {
    if (((m >> (hi - 4)) & 31) === 31) return hi - 1; // convert back to rank index
  }
  return -1;
}

function topBits(mask: number, n: number): number[] {
  const out: number[] = [];
  for (let r = 12; r >= 0 && out.length < n; r--) if (mask & (1 << r)) out.push(r);
  return out;
}

function pack(cat: number, ks: number[]): number {
  let v = cat;
  for (let i = 0; i < 5; i++) v = v * K + (ks[i] ?? 0);
  return v;
}

/**
 * Evaluate 5..7 cards. Higher score = better hand. Scores are directly comparable.
 */
export function evaluate(cards: ArrayLike<Card>, n = cards.length): number {
  const counts = new Int8Array(13);
  const suitMask = [0, 0, 0, 0];
  const suitCount = [0, 0, 0, 0];
  let rankMask = 0;
  for (let i = 0; i < n; i++) {
    const c = cards[i];
    const r = c >> 2, s = c & 3;
    counts[r]++;
    suitMask[s] |= 1 << r;
    suitCount[s]++;
    rankMask |= 1 << r;
  }
  // flush?
  for (let s = 0; s < 4; s++) {
    if (suitCount[s] >= 5) {
      const sh = straightHigh(suitMask[s]);
      if (sh >= 0) return pack(STRAIGHT_FLUSH, [sh]);
      return pack(FLUSH, topBits(suitMask[s], 5));
    }
  }
  let quad = -1, trip1 = -1, trip2 = -1, pair1 = -1, pair2 = -1;
  for (let r = 12; r >= 0; r--) {
    const c = counts[r];
    if (c === 4) quad = r;
    else if (c === 3) { if (trip1 < 0) trip1 = r; else if (trip2 < 0) trip2 = r; }
    else if (c === 2) { if (pair1 < 0) pair1 = r; else if (pair2 < 0) pair2 = r; }
  }
  if (quad >= 0) return pack(QUADS, [quad, topBits(rankMask & ~(1 << quad), 1)[0]]);
  if (trip1 >= 0) {
    const fhPair = Math.max(trip2, pair1);
    if (fhPair >= 0) return pack(FULL_HOUSE, [trip1, fhPair]);
  }
  const sh = straightHigh(rankMask);
  if (sh >= 0) return pack(STRAIGHT, [sh]);
  if (trip1 >= 0) return pack(TRIPS, [trip1, ...topBits(rankMask & ~(1 << trip1), 2)]);
  if (pair1 >= 0 && pair2 >= 0) {
    return pack(TWO_PAIR, [pair1, pair2, topBits(rankMask & ~(1 << pair1) & ~(1 << pair2), 1)[0]]);
  }
  if (pair1 >= 0) return pack(PAIR, [pair1, ...topBits(rankMask & ~(1 << pair1), 3)]);
  return pack(HIGH_CARD, topBits(rankMask, 5));
}

export function categoryOf(score: number): number {
  return Math.floor(score / K ** 5);
}
