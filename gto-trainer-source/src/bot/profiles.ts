import { STRENGTH_PCT } from '../gto/equity';
import type { Advice, AdviceOption } from './advisor';
import { COMBOS } from '../gto/handclass';
import { bendFreqs, type BendHand, type ExpertView } from './profileBend';

export type Profile = 'gto' | 'nit' | 'station' | 'maniac' | 'expert';

export const PROFILE_INFO: Record<Profile, { name: string; short: string; color: string; exploit: string }> = {
  gto: { name: 'GTO', short: 'GTO', color: '#7aa7ff', exploit: 'Không khai thác được, chơi GTO.' },
  nit: { name: 'Nit (quá chặt)', short: 'Nit', color: '#9ad14f', exploit: 'Steal blind và bluff nhiều hơn, fold khi Nit raise hay đánh lớn.' },
  station: { name: 'Calling station', short: 'Station', color: '#e6b450', exploit: 'Value bet mỏng hơn với size lớn, bỏ bluff (nhất là river).' },
  maniac: { name: 'Maniac (LAG)', short: 'Maniac', color: '#ef6461', exploit: 'Hung hăng nhưng có chọn lọc: bluff bằng draw và tay không có showdown, barrel lá đáng sợ, size value và bluff như nhau. Ở river Maniac vẫn bluff hơi nhiều: bắt bluff rộng vừa phải, đừng fold quá nhiều trước overbet; check-raise tay mạnh khi Maniac c-bet.' },
  expert: { name: 'Expert', short: 'Expert', color: '#c792ea', exploit: 'Không có lỗ hổng cố định: chơi gần GTO, đổi nhịp theo thời gian và tự điều chỉnh theo thói quen của bạn. Hãy chơi cân bằng, đừng lặp một lối đánh.' },
};

export type Strat3 = [Float64Array, Float64Array, Float64Array];
type NodeKind = 'n1' | 'n2' | 'n3';

const N = 169;
/** Fraction of a class at a threshold band: 1 if pct ≤ t. */
const top = (h: number, t: number) => (STRENGTH_PCT[h] <= t ? 1 : 0);

/** Range width (share of the 1326 combos) of a per-class frequency array. */
function widthOf(f: Float64Array): number {
  let t = 0;
  for (let h = 0; h < N; h++) t += f[h] * COMBOS[h];
  return t / 1326;
}

/** Grid helpers (row/col 0 = ace … 12 = deuce; i < j suited, i > j offsuit). */
const gi = (h: number) => Math.floor(h / 13), gj = (h: number) => h % 13;
const isPair = (h: number) => gi(h) === gj(h);
const isSuited = (h: number) => gi(h) < gj(h);
/** high / low grid index of a class (0 = ace) */
const hiLo = (h: number): [number, number] => { const i = gi(h), j = gj(h); return i <= j ? [i, j] : [j, i]; };
/** suited ace, suited connector / one-gapper (5+ high), suited broadway: hands a LAG raises as bluffs */
export function lagBluff(h: number): boolean {
  if (!isSuited(h)) return false;
  const [hi, lo] = hiLo(h);
  return hi === 0 || (lo - hi <= 2 && lo <= 9) || (hi <= 1 && lo <= 5);
}
/** ace blockers for 4bet bluffs: A5s–A2s, plus A9s–A6s and ATo–AJo less often */
function aceBlocker(h: number): number {
  const [hi, lo] = hiLo(h);
  if (hi !== 0 || isPair(h)) return 0;
  if (isSuited(h)) return lo >= 9 ? 1 : lo >= 5 ? 0.5 : 0;
  return lo === 3 || lo === 4 ? 0.3 : 0;
}

/**
 * Play order for widening a range: strength, with suited hands and pairs ahead of offsuit hands of similar
 * strength (they play better postflop). Lower = added first.
 */
const PLAY_SCORE = Float64Array.from({ length: N }, (_, h) => STRENGTH_PCT[h] * (isPair(h) ? 0.75 : isSuited(h) ? 0.7 : 1.15));
const BY_PLAY = Array.from({ length: N }, (_, h) => h).sort((a, b) => PLAY_SCORE[a] - PLAY_SCORE[b]);

/** Maniac (LAG) open width from the GTO width at the same position: ~22% UTG … ~55% BTN / SB. */
export function lagOpenWidth(gtoWidth: number): number { return Math.min(0.6, gtoWidth * 1.25 + 0.035); }

/** Opening frequency per class for a profile (GTO and Expert keep the solver's; Expert widens per decision). */
export function profileOpen(p: Profile, gto: Float64Array): Float64Array {
  if (p === 'gto' || p === 'expert') return gto;
  const o = new Float64Array(N);
  if (p === 'maniac') {
    // keep the solver's range, then add hands in play order until the LAG width
    const target = lagOpenWidth(widthOf(gto));
    let w = 0;
    for (let h = 0; h < N; h++) { o[h] = gto[h] >= 0.5 ? 1 : 0; w += o[h] * COMBOS[h]; }
    for (const h of BY_PLAY) {
      if (w / 1326 >= target) break;
      if (o[h] < 1) { w += (1 - o[h]) * COMBOS[h]; o[h] = 1; }
    }
    return o;
  }
  for (let h = 0; h < N; h++) o[h] = p === 'nit' ? top(h, 0.11) : top(h, 0.12);
  return o;
}

/** fold/call/raise frequencies at a response node for a profile. */
export function profile3(p: Profile, gto: Strat3, node: NodeKind, raiseAllowed: boolean): Strat3 {
  if (p === 'gto' || p === 'expert') return gto;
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
    } else if (node === 'n1') {
      // LAG vs an open: polarized 3bet (value + suited aces / connectors), calls a medium range
      rr = pct <= 0.065 ? 1 : lagBluff(h) && pct <= 0.6 ? 0.9 : 0;
      cc = pct <= 0.3 ? 1 - rr : 0;
    } else if (node === 'n2') {
      // vs a 3bet: 4bet value + ace-blocker bluffs, call a strong range
      rr = pct <= 0.03 ? 1 : 0.55 * aceBlocker(h);
      cc = pct <= 0.17 ? 1 - rr : 0;
    } else {
      // vs a 4bet: 5bet jam the top, call a little, fold the bluffs
      rr = pct <= 0.022 ? 1 : 0;
      cc = pct <= 0.055 ? 1 - rr : 0;
    }
    if (!raiseAllowed) { cc = Math.min(1, cc + rr); rr = 0; }
    r[h] = rr; c[h] = cc; f[h] = Math.max(0, 1 - rr - cc);
  }
  return [f, c, r];
}

/** Probability of calling a 5bet all-in. */
export function profileCall5(p: Profile, gto: Float64Array): Float64Array {
  if (p === 'gto' || p === 'expert') return gto;
  const t = p === 'nit' ? 0.02 : p === 'station' ? 0.08 : 0.05;
  return Float64Array.from({ length: N }, (_, h) => top(h, t));
}

/**
 * Postflop: bend an advice's frequencies toward a profile's tendencies (used for bots).
 * `hand`: the combo's strength vs the opponent's range and the street (see src/bot/botHand.ts), or a thunk
 * computing it (only called when needed: GTO bots only need it on the river, for the value guard).
 */
export function profilePostflop(adv: Advice, p: Profile, hand?: BendHand | (() => BendHand | null) | null, exp?: ExpertView | null): Advice {
  if (!adv.options.length) return adv;
  let hd: BendHand | null | undefined = typeof hand === 'function' ? undefined : hand;
  const get = () => (hd === undefined ? (hd = typeof hand === 'function' ? hand() : hand ?? null) : hd);
  if (p === 'gto') {
    // GTO bots follow the solver; only the river value guard applies (no check-back / call with the nuts)
    const h = get();
    if (!h || h.street !== 3) return adv;
  }
  const h0 = get();
  const h = h0 && p === 'expert' && exp ? { ...h0, exp } : h0;
  const f = bendFreqs(p, adv.options.map(o => o.key), adv.options.map(o => o.action.to ?? 0), adv.options.map(o => o.freq), h ?? (p === 'expert' && exp ? { s: 0.55, street: 2, exp } : undefined));
  const opts: AdviceOption[] = adv.options.map((o, i) => ({ ...o, freq: f[i] }));
  return { ...adv, options: opts };
}
