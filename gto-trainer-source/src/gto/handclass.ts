import { type Card, RANKS, rankOf, suitOf, makeCard } from '../engine/cards';

/**
 * 169 starting-hand classes on a 13x13 grid. Row/col 0 = Ace ... 12 = Deuce.
 * i == j: pair; i < j: suited (row = high card); i > j: offsuit (col = high card).
 * index = i * 13 + j
 */
export const NUM_CLASSES = 169;

export const gridRank = (i: number) => 12 - i; // grid index → card rank

export function classOf(a: Card, b: Card): number {
  let ra = rankOf(a), rb = rankOf(b);
  if (ra < rb) [ra, rb] = [rb, ra];
  const hi = 12 - ra, lo = 12 - rb; // grid indices, hi <= lo
  if (ra === rb) return hi * 13 + hi;
  return suitOf(a) === suitOf(b) ? hi * 13 + lo : lo * 13 + hi;
}

export function className(idx: number): string {
  const i = Math.floor(idx / 13), j = idx % 13;
  if (i === j) return RANKS[gridRank(i)] + RANKS[gridRank(i)];
  if (i < j) return RANKS[gridRank(i)] + RANKS[gridRank(j)] + 's';
  return RANKS[gridRank(j)] + RANKS[gridRank(i)] + 'o';
}

export function classCombos(idx: number): number {
  const i = Math.floor(idx / 13), j = idx % 13;
  return i === j ? 6 : i < j ? 4 : 12;
}

export const COMBOS = Float64Array.from({ length: NUM_CLASSES }, (_, k) => classCombos(k));
export const TOTAL_COMBOS = 1326;

/** All concrete combos [c1, c2] of a class. */
export function combosOf(idx: number): [Card, Card][] {
  const i = Math.floor(idx / 13), j = idx % 13;
  const out: [Card, Card][] = [];
  if (i === j) {
    const r = gridRank(i);
    for (let s1 = 0; s1 < 4; s1++) for (let s2 = s1 + 1; s2 < 4; s2++) out.push([makeCard(r, s1), makeCard(r, s2)]);
  } else if (i < j) {
    const h = gridRank(i), l = gridRank(j);
    for (let s = 0; s < 4; s++) out.push([makeCard(h, s), makeCard(l, s)]);
  } else {
    const h = gridRank(j), l = gridRank(i);
    for (let s1 = 0; s1 < 4; s1++) for (let s2 = 0; s2 < 4; s2++) if (s1 !== s2) out.push([makeCard(h, s1), makeCard(l, s2)]);
  }
  return out;
}
