/**
 * Tournament-wide $ equity for one table of a multi-table tournament ("field ICM").
 *
 * The exact Malmuth-Harville recursion in icm.ts is exponential in the number of players: fine for a final
 * table, impossible for 20–100 players. A solve only ever needs the equity of the players at ONE table, for
 * a handful of resulting stack vectors of that table, while every other alive player ("the field") keeps the
 * same stack for the whole hand. Three regimes, chosen once per spot (from the players alive at the start
 * of the hand, so every outcome vector of a solve uses the same model):
 *
 * - chip:  far from the money (alive > FIELD_CHIP_EV_RATIO × places still paid) or a single prize left.
 *          Equity = chips / all chips in play × prize money still to win: the only linear form that keeps
 *          the prize pool conserved in every outcome of a hand (an intercept a + b·chips would vanish from
 *          the total when a player busts). $ differences are chip differences × pool / chips, so the
 *          bubble factor is exactly 1 and the solvers play chip EV.
 * - exact: at most FIELD_EXACT_MAX players in total → icm() on table + field (bit-for-bit the old model).
 * - mc:    near / in the money: Malmuth-Harville estimated by Monte Carlo over finishing orders. Harville's
 *          order (1st ∝ stack, then the same among the rest) is exactly an exponential race: player i
 *          finishes at time Eᵢ / stackᵢ with Eᵢ ~ Exp(1), earliest = 1st. The Eᵢ are drawn ONCE per spot
 *          (fixed sample set, antithetic pairs U / 1−U, fixed seed) and reused for every outcome vector:
 *          common random numbers, so the $ difference between two actions has far less noise than each
 *          absolute value (~0.06% of the pool on average). Each player's own draw is integrated out exactly
 *          (see compute()), which makes the estimate smooth in the stacks. Field players' times never change
 *          within a spot, so they are sorted once per sample and merged with the table's few.
 *
 * Players with 0 chips in an outcome vector busted in this hand: like icm(), they share the places just below
 * everybody still alive (table + field).
 */
import { icm } from './icm';

/** Chip EV when the players alive are more than this many times the places still paid. */
export const FIELD_CHIP_EV_RATIO = 3;
/** Up to this many players in total (table + field) the exact recursion is used. */
export const FIELD_EXACT_MAX = 7;
/** Monte Carlo finishing orders per spot (antithetic pairs, so even). */
export const FIELD_MC_SAMPLES = 1000;
/** Fixed seed: a spot's equities depend only on its inputs. */
export const FIELD_MC_SEED = 0x2545f491;

export type FieldMode = 'chip' | 'exact' | 'mc';

export interface FieldIcmOpts {
  samples?: number;
  seed?: number;
  /** force a regime (tests) */
  mode?: FieldMode;
}

/** Places still paid (payouts > 0). */
export function paidPlaces(payouts: readonly number[]): number {
  let k = 0;
  for (const p of payouts) if (p > 0) k++;
  return k;
}

/** Regime for `alive` players (table + field) with these remaining payouts. */
export function fieldMode(alive: number, payouts: readonly number[]): FieldMode {
  const paid = paidPlaces(payouts);
  if (paid <= 1 || alive > FIELD_CHIP_EV_RATIO * paid) return 'chip';
  if (alive <= FIELD_EXACT_MAX) return 'exact';
  return 'mc';
}

/**
 * How close to the money (0 = chip EV regime, 1 = on the bubble or in the money), for heuristics that
 * scale an ICM pressure: linear from FIELD_CHIP_EV_RATIO × paid alive down to paid + 1 alive.
 */
export function moneyProximity(alive: number, payouts: readonly number[]): number {
  const paid = paidPlaces(payouts);
  if (paid <= 1) return 0;
  const far = FIELD_CHIP_EV_RATIO * paid, bubble = paid + 1;
  if (alive >= far) return 0;
  if (alive <= bubble) return 1;
  return (far - alive) / (far - bubble);
}

/**
 * Canonical form of a field for spots and cache keys: alive stacks only, biggest first, rounded to about
 * 1/100–1/1000 of the average stack, so near-identical fields share a solve and the order never matters.
 */
export function canonField(others: readonly number[]): number[] {
  const f = others.filter(s => s > 0);
  if (!f.length) return [];
  const mean = f.reduce((a, b) => a + b, 0) / f.length;
  const q = Math.max(1, Math.pow(10, Math.floor(Math.log10(mean)) - 2));
  return f.map(s => Math.max(q, Math.round(s / q) * q)).sort((a, b) => b - a);
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class FieldIcm {
  /** players at the table (length of every vector passed to equity()) */
  readonly n: number;
  readonly field: readonly number[];
  readonly payouts: readonly number[];
  readonly mode: FieldMode;
  readonly samples: number;
  /** payouts padded with zeros to n + field players */
  private pays: Float64Array;
  private fieldChips: number;
  private poolTotal: number;
  // mc: per sample, the field's finishing times sorted ascending (K × m) and the table's Exp(1) draws (K × n)
  private ft: Float64Array | null = null;
  private et: Float64Array | null = null;
  private memo = new Map<string, number[]>();

  /**
   * @param n players at the table (all alive at the start of the hand)
   * @param field stacks of every other alive player in the tournament
   * @param payouts remaining payouts (prize-pool fractions, index 0 = 1st), for table + field
   */
  constructor(n: number, field: readonly number[], payouts: readonly number[], opts: FieldIcmOpts = {}) {
    this.n = n;
    this.field = field.filter(s => s > 0);
    this.payouts = payouts;
    const N = n + this.field.length;
    this.pays = new Float64Array(N);
    for (let i = 0; i < N && i < payouts.length; i++) this.pays[i] = payouts[i];
    this.fieldChips = this.field.reduce((a, b) => a + b, 0);
    this.poolTotal = this.pays.reduce((a, b) => a + b, 0);
    this.mode = opts.mode ?? fieldMode(N, payouts);
    this.samples = this.mode === 'mc' ? Math.max(2, (opts.samples ?? FIELD_MC_SAMPLES) & ~1) : 0;
    if (this.mode === 'mc') this.drawSamples(opts.seed ?? FIELD_MC_SEED);
  }

  private drawSamples(seed: number) {
    const K = this.samples, n = this.n, F = this.field, m = F.length;
    const rng = mulberry32(seed);
    const ft = (this.ft = new Float64Array(K * m));
    const et = (this.et = new Float64Array(K * n));
    const ea = new Float64Array(n + m), eb = new Float64Array(n + m);
    for (let s = 0; s < K; s += 2) {
      for (let j = 0; j < n + m; j++) {
        const u = (rng() * 4294967295 + 0.5) / 4294967296; // strictly inside (0, 1)
        ea[j] = -Math.log(u);
        eb[j] = -Math.log(1 - u); // antithetic twin
      }
      for (const [k, e] of [[s, ea], [s + 1, eb]] as const) {
        for (let i = 0; i < n; i++) et[k * n + i] = e[i];
        const row = ft.subarray(k * m, (k + 1) * m);
        for (let j = 0; j < m; j++) row[j] = e[n + j] / F[j];
        row.sort();
      }
    }
  }

  /** $ equity of each table player when the table's stacks are `table` (0 = busted in this hand). */
  equity(table: readonly number[]): number[] {
    const key = table.join(',');
    const hit = this.memo.get(key);
    if (hit) return hit.slice();
    const r = this.compute(table);
    this.memo.set(key, r);
    return r.slice();
  }

  private compute(T: readonly number[]): number[] {
    const n = this.n, m = this.field.length;
    if (this.mode === 'exact') return icm([...T, ...this.field], Array.from(this.pays)).slice(0, n);
    const eq = new Array(n).fill(0);
    const alive: number[] = [];
    for (let i = 0; i < n; i++) if (T[i] > 0) alive.push(i);
    const A = alive.length + m, b = n - alive.length;
    let bustedPay = 0;
    if (b > 0) {
      for (let p = A; p < A + b; p++) bustedPay += this.pays[p];
      for (let i = 0; i < n; i++) if (!(T[i] > 0)) eq[i] = bustedPay / b;
    }
    if (this.mode === 'chip') {
      let chips = this.fieldChips;
      for (const i of alive) chips += T[i];
      const pool = this.poolTotal - bustedPay;
      for (const i of alive) eq[i] = (pool * T[i]) / chips;
      return eq;
    }
    // Monte Carlo with the spot's fixed sample set, Rao-Blackwellized over each player's own draw: given
    // everyone else's finishing times τ(1) < τ(2) < …, player i (rate = stack sᵢ) finishes after exactly k of
    // them with probability e^(−sᵢτ(k)) − e^(−sᵢτ(k+1)), so E[payout | others] = p₁ + Σₖ (pₖ₊₁ − pₖ)·e^(−sᵢτ(k)).
    // That is smooth in every stack, which is what makes the common random numbers pay off.
    const K = this.samples, ft = this.ft!, et = this.et!, pays = this.pays;
    const na = alive.length;
    // only the paid places matter (payouts are non-increasing; trailing zeros add nothing)
    let L = 0;
    while (L < A && pays[L] > 0) L++;
    const dp = new Float64Array(L + 1); // dp[k] = p(k+1) − p(k), k ≥ 1
    for (let k = 1; k <= L; k++) dp[k] = (k < pays.length ? pays[k] : 0) - pays[k - 1];
    const t = new Float64Array(na), ord = new Int32Array(na), acc = new Float64Array(na);
    for (let s = 0; s < K; s++) {
      const eo = s * n, fo = s * m;
      for (let a = 0; a < na; a++) {
        t[a] = et[eo + alive[a]] / T[alive[a]];
        // insertion sort of the table's times (≤ 6)
        let j = a;
        while (j > 0 && t[ord[j - 1]] > t[a]) { ord[j] = ord[j - 1]; j--; }
        ord[j] = a;
      }
      for (let a = 0; a < na; a++) {
        const rate = T[alive[a]];
        let sum = pays[0], f = 0, c = 0;
        for (let k = 1; k <= L; k++) {
          if (c < na && ord[c] === a) c++;
          let tau: number;
          if (f < m && (c >= na || ft[fo + f] <= t[ord[c]])) tau = ft[fo + f++];
          else if (c < na) tau = t[ord[c++]];
          else break;
          if (dp[k] !== 0) sum += dp[k] * Math.exp(-rate * tau);
        }
        acc[a] += sum;
      }
    }
    for (let a = 0; a < na; a++) eq[alive[a]] = acc[a] / K;
    return eq;
  }
}

/** One cached model per (table size, field, payouts): the B4 bubble factor asks it many times per hand. */
const models = new Map<string, FieldIcm>();
export function fieldModel(n: number, field: readonly number[], payouts: readonly number[]): FieldIcm {
  const key = JSON.stringify([n, field, payouts]);
  let f = models.get(key);
  if (!f) {
    f = new FieldIcm(n, field, payouts);
    models.set(key, f);
    if (models.size > 6) models.delete(models.keys().next().value!);
  }
  return f;
}
