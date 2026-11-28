import { FLOP_BOOK } from './flopData';
import { FLOP_SPOTS } from './flopSpots';
import { NUM_BUCKETS, BUCKET_FALLBACK } from './flopBuckets';
import type { ActKind } from './postflopSolver';

/**
 * Pre-solved flop strategies (scripts/genFlop.ts → scripts/packFlop.ts → flopData.ts).
 * Per spot, representative flop, flop decision node and hand group: the average strategy and the
 * average EV loss of each action (share of the pot, 0 = best), quantized to 4 bits each.
 */
export interface FlopBookData {
  v: number;
  flops: string[];
  /** EV-loss levels (share of the pot) indexed by the low nibble */
  levels: number[];
  spots: Record<string, { pot: number; stacks: [number, number]; bb: number; conv: number; nodes: [number[], 0 | 1, [ActKind, number, number?][]][]; data: string }>;
}

export interface BookAct { kind: ActKind; frac: number; mult?: number; label: string }
export interface BookNode { path: number[]; p: 0 | 1; acts: BookAct[] }
export interface BookSpot {
  id: string;
  label: string;
  pot: number;
  stacks: [number, number];
  bb: number;
  /** average convergence of the offline solves (share of the pot) */
  conv: number;
  nodes: BookNode[];
  byPath: Map<string, number>;
  /** entry[flop][node][bucket] = byte offset of the bucket's actions, or -1 */
  entry: Int32Array[][];
  bytes: Uint8Array;
}

export function actLabel(kind: ActKind, frac: number, mult?: number): string {
  switch (kind) {
    case 'check': return 'Check';
    case 'fold': return 'Fold';
    case 'call': return 'Call';
    case 'allin': return 'All-in';
    case 'raise': return `Raise ${mult ?? 2.5}x`;
    default: return `Bet ${Math.round(frac * 100)}%`;
  }
}

function b64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const cache = new Map<string, BookSpot>();
export function getBookSpot(id: string): BookSpot | null {
  const hit = cache.get(id);
  if (hit) return hit;
  const raw = FLOP_BOOK.spots[id];
  if (!raw) return null;
  const nodes: BookNode[] = raw.nodes.map(([path, p, acts]) => ({
    path, p, acts: acts.map(([kind, frac, mult]) => ({ kind, frac, mult: mult ?? undefined, label: actLabel(kind, frac, mult ?? undefined) })),
  }));
  const bytes = b64(raw.data);
  let pos = 0;
  const entry = FLOP_BOOK.flops.map(() => nodes.map(n => {
    const e = new Int32Array(NUM_BUCKETS).fill(-1);
    const mask = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16);
    pos += 3;
    for (let k = 0; k < NUM_BUCKETS; k++) if (mask & (1 << k)) { e[k] = pos; pos += n.acts.length; }
    return e;
  }));
  if (pos !== bytes.length) throw new Error(`flop book ${id}: bad data (${pos}/${bytes.length})`);
  const spot: BookSpot = {
    id, label: FLOP_SPOTS.find(s => s.id === id)?.label ?? id, pot: raw.pot, stacks: raw.stacks, bb: raw.bb, conv: raw.conv,
    nodes, byPath: new Map(nodes.map((n, i) => [n.path.join(','), i])), entry, bytes,
  };
  cache.set(id, spot);
  return spot;
}

export const bookHasSpot = (id: string | null) => !!id && !!FLOP_BOOK.spots[id];

/**
 * Strategy and EV loss (share of the pot) of a hand group at a node; groups that are empty on the
 * stored flop fall back to the closest group that is not. `bucket` in the result is the group used.
 */
export function bookEntry(spot: BookSpot, flop: number, node: number, bucket: number): { strat: number[]; loss: number[]; bucket: number } | null {
  const e = spot.entry[flop]?.[node];
  if (!e) return null;
  const tried = new Set<number>();
  const queue = [bucket];
  while (queue.length) {
    const b = queue.shift()!;
    if (tried.has(b)) continue;
    tried.add(b);
    if (e[b] >= 0) {
      const nA = spot.nodes[node].acts.length, off = e[b];
      const q = Array.from(spot.bytes.subarray(off, off + nA));
      const s = q.map(x => x >> 4), tot = s.reduce((a, x) => a + x, 0);
      return {
        strat: s.map(x => (tot > 0 ? x / tot : 1 / nA)),
        loss: q.map(x => FLOP_BOOK.levels[x & 15]),
        bucket: b,
      };
    }
    queue.push(...(BUCKET_FALLBACK[b] ?? []));
  }
  // last resort: the most common group at this node
  let best = -1;
  for (let k = 0; k < NUM_BUCKETS; k++) if (e[k] >= 0) { best = k; break; }
  return best >= 0 ? bookEntry(spot, flop, node, best) : null;
}

/** Closest action of a node to a real action (kind, chips added / pot before the action). */
export function mapBookAction(node: BookNode, key: string, frac: number): number {
  const find = (k: string) => node.acts.findIndex(a => a.kind === k);
  if (key === 'fold' || key === 'check' || key === 'call') return find(key);
  if (key === 'allin') { const i = find('allin'); if (i >= 0) return i; }
  let best = -1, bd = Infinity;
  node.acts.forEach((a, i) => {
    if (a.kind !== 'bet' && a.kind !== 'raise' && a.kind !== 'allin') return;
    const d = Math.abs(Math.log((a.frac + 0.01) / (frac + 0.01)));
    if (d < bd) { bd = d; best = i; }
  });
  return best;
}
