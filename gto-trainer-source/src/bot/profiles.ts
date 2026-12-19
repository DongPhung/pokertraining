import { STRENGTH_PCT } from '../gto/equity';
import type { Advice, AdviceOption } from './advisor';
import { bendFreqs, type BendHand } from './profileBend';

export type Profile = 'gto' | 'nit' | 'station' | 'maniac';

export const PROFILE_INFO: Record<Profile, { name: string; short: string; color: string; exploit: string }> = {
  gto: { name: 'GTO', short: 'GTO', color: '#7aa7ff', exploit: 'Không khai thác được, chơi GTO.' },
  nit: { name: 'Nit (quá chặt)', short: 'Nit', color: '#9ad14f', exploit: 'Steal blind và bluff nhiều hơn, fold khi Nit raise hay đánh lớn.' },
  station: { name: 'Calling station', short: 'Station', color: '#e6b450', exploit: 'Value bet mỏng hơn với size lớn, bỏ bluff (nhất là river).' },
  maniac: { name: 'Maniac', short: 'Maniac', color: '#ef6461', exploit: 'Bắt bluff rộng hơn, check để Maniac tự cược, check-raise tay mạnh.' },
};

export type Strat3 = [Float64Array, Float64Array, Float64Array];
type NodeKind = 'n1' | 'n2' | 'n3';

const N = 169;
/** Fraction of a class at a threshold band: 1 if pct ≤ t. */
const top = (h: number, t: number) => (STRENGTH_PCT[h] <= t ? 1 : 0);

/** Opening frequency per class for a profile (GTO keeps the solver's). */
export function profileOpen(p: Profile, gto: Float64Array): Float64Array {
  if (p === 'gto') return gto;
  const o = new Float64Array(N);
  for (let h = 0; h < N; h++) {
    if (p === 'nit') o[h] = top(h, 0.11);
    else if (p === 'station') o[h] = top(h, 0.12);
    else o[h] = top(h, 0.55);
  }
  return o;
}

/** fold/call/raise frequencies at a response node for a profile. */
export function profile3(p: Profile, gto: Strat3, node: NodeKind, raiseAllowed: boolean): Strat3 {
  if (p === 'gto') return gto;
  const f = new Float64Array(N), c = new Float64Array(N), r = new Float64Array(N);
  for (let h = 0; h < N; h++) {
    const pct = STRENGTH_PCT[h];
    let rr = 0, cc = 0;
    if (p === 'nit') {
      rr = pct <= (node === 'n1' ? 0.03 : 0.022) ? 1 : 0;
      cc = pct <= (node === 'n1' ? 0.1 : node === 'n2' ? 0.06 : 0.035) ? 1 - rr : 0;
    } else if (p === 'station') {
      rr = pct <= 0.02 ? 1 : 0;
      cc = pct <= (node === 'n1' ? 0.45 : node === 'n2' ? 0.3 : 0.15) ? 1 - rr : 0;
    } else {
      rr = pct <= (node === 'n3' ? 0.08 : 0.1) ? 1 : pct <= (node === 'n3' ? 0.3 : 0.6) ? 0.35 : 0;
      cc = pct <= (node === 'n1' ? 0.4 : 0.3) ? 1 - rr : 0;
    }
    if (!raiseAllowed) { cc = Math.min(1, cc + rr); rr = 0; }
    r[h] = rr; c[h] = cc; f[h] = Math.max(0, 1 - rr - cc);
  }
  return [f, c, r];
}

/** Probability of calling a 5bet all-in. */
export function profileCall5(p: Profile, gto: Float64Array): Float64Array {
  if (p === 'gto') return gto;
  const t = p === 'nit' ? 0.02 : p === 'station' ? 0.08 : 0.2;
  return Float64Array.from({ length: N }, (_, h) => top(h, t));
}

/**
 * Postflop: bend an advice's frequencies toward a profile's tendencies (used for bots).
 * `hand`: the combo's strength vs the opponent's range and the street (see src/bot/botHand.ts), or a thunk
 * computing it (only called when needed: GTO bots only need it on the river, for the value guard).
 */
export function profilePostflop(adv: Advice, p: Profile, hand?: BendHand | (() => BendHand | null) | null): Advice {
  if (!adv.options.length) return adv;
  let hd: BendHand | null | undefined = typeof hand === 'function' ? undefined : hand;
  const get = () => (hd === undefined ? (hd = typeof hand === 'function' ? hand() : hand ?? null) : hd);
  if (p === 'gto') {
    // GTO bots follow the solver; only the river value guard applies (no check-back / call with the nuts)
    const h = get();
    if (!h || h.street !== 3) return adv;
  }
  const h = get();
  const f = bendFreqs(p, adv.options.map(o => o.key), adv.options.map(o => o.action.to ?? 0), adv.options.map(o => o.freq), h ?? undefined);
  const opts: AdviceOption[] = adv.options.map((o, i) => ({ ...o, freq: f[i] }));
  return { ...adv, options: opts };
}
