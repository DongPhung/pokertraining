import { STRENGTH_PCT } from '../gto/equity';
import type { Advice, AdviceOption } from './advisor';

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

/** Postflop: bend an advice's frequencies toward a profile's tendencies (used for bots). */
export function profilePostflop(adv: Advice, p: Profile): Advice {
  if (p === 'gto') return adv;
  const opts: AdviceOption[] = adv.options.map(o => ({ ...o }));
  const get = (k: string) => opts.filter(o => o.key === k);
  const sum = (os: AdviceOption[]) => os.reduce((a, o) => a + o.freq, 0);
  const move = (from: AdviceOption[], to: AdviceOption[], share: number) => {
    if (!from.length || !to.length) return;
    let moved = 0;
    for (const o of from) { const d = o.freq * share; o.freq -= d; moved += d; }
    const tot = sum(to);
    for (const o of to) o.freq += tot > 0 ? moved * (o.freq / tot) : moved / to.length;
  };
  const fold = get('fold'), check = get('check'), call = get('call');
  const aggr = opts.filter(o => o.key === 'bet' || o.key === 'raise' || o.key === 'allin');
  const facing = fold.length > 0;
  const biggest = aggr.length ? [aggr.reduce((a, b) => ((b.action.to ?? 0) > (a.action.to ?? 0) ? b : a))] : [];
  if (p === 'station') {
    if (facing) { move(fold, call, 0.75); move(aggr, call, 0.8); }
    else move(aggr, check, 0.45);
  } else if (p === 'nit') {
    if (facing) { move(call, fold, 0.45); move(aggr, fold, 0.5); }
    else move(aggr, check, 0.45);
  } else {
    if (facing) { move(fold, call, 0.6); move(call, biggest, 0.35); }
    else move(check, biggest.length ? biggest : aggr, 0.6);
  }
  return { ...adv, options: opts };
}
