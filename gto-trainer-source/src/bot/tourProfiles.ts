/**
 * Bot types in the tournament (final table). Types are hidden from the player during the tournament and
 * revealed on the result screen. Preflop, a bot plays the ICM solver's answer of a stronger or weaker hand
 * class (its range scaled toward its type, keeping the solver's structure), then a small type-specific nudge
 * (station: calls instead of raising; maniac: raises some of its calls). Postflop uses profilePostflop
 * exactly like cash.
 */
import type { Hand } from '../engine/game';
import { STRENGTH_PCT } from '../gto/equity';
import type { Advice, AdviceOption } from './advisor';
import { lagBluff, type Profile } from './profiles';

/** Types a tournament bot can be dealt when "Kiểu bot" is Ngẫu nhiên. Add a profile here to put it in the mix. */
export const TOUR_BOT_POOL: readonly Profile[] = ['gto', 'nit', 'station', 'maniac', 'expert'];

export type TourBotsMode = 'random' | 'gto';

/** Profile per tournament player (index 0 = hero, always 'gto'). */
export function pickTourProfiles(n: number, mode: TourBotsMode, rng: () => number): Profile[] {
  const out: Profile[] = ['gto'];
  for (let i = 1; i < n; i++) out.push(mode === 'gto' ? 'gto' : TOUR_BOT_POOL[Math.floor(rng() * TOUR_BOT_POOL.length)]);
  return out;
}

/** Context fields used to find a seat's profile (structural, so advisor.ts / handModel.ts can pass AdvisorCtx). */
export interface ProfileCtx {
  cash?: { profiles: Profile[]; hero: number };
  profiles?: Profile[];
  hero?: number;
}

/** Profile a seat plays with (hero and unknown seats: 'gto'). Cash first, then the tournament field. */
export function seatProfile(ctx: ProfileCtx, seat: number): Profile {
  if (ctx.cash) return seat === ctx.cash.hero ? 'gto' : ctx.cash.profiles[seat] ?? 'gto';
  if (!ctx.profiles || seat === ctx.hero) return 'gto';
  return ctx.profiles[seat] ?? 'gto';
}

/** Classes from best to worst. */
const BY_STRENGTH: number[] = Array.from({ length: STRENGTH_PCT.length }, (_, i) => i).sort((a, b) => STRENGTH_PCT[a] - STRENGTH_PCT[b]);

/** Class whose strength percentile is closest to `p`. */
export function classAtPct(p: number): number {
  const x = Math.min(1, Math.max(0, p));
  let lo = 0, hi = BY_STRENGTH.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (STRENGTH_PCT[BY_STRENGTH[mid]] <= x) lo = mid; else hi = mid;
  }
  const a = BY_STRENGTH[lo], b = BY_STRENGTH[hi];
  return Math.abs(STRENGTH_PCT[a] - x) <= Math.abs(STRENGTH_PCT[b] - x) ? a : b;
}

/** Range scale per type: the bot plays its hand like the class at pct × scale (scale < 1 = wider, > 1 = tighter). */
const SCALE: Record<'nit' | 'station' | 'maniac', { open: number; openShort: number; facing: number; facingShort: number }> = {
  nit: { open: 1.7, openShort: 1.3, facing: 1.9, facingShort: 1.4 },
  station: { open: 0.9, openShort: 0.9, facing: 0.5, facingShort: 0.6 },
  maniac: { open: 0.62, openShort: 0.7, facing: 0.75, facingShort: 0.75 },
};
/** hands this strong never fold preflop, whatever the type */
const PREMIUM_PCT = 0.02;
/** stack (bb) at or below which a short-stack scale is used */
const SHORT_BB = 10;

function effBB(h: Hand, seat: number): number {
  let eff = 0;
  for (let i = 0; i < h.n; i++) if (i !== seat && !h.folded[i]) eff = Math.max(eff, Math.min(h.startStacks[seat], h.startStacks[i]));
  return eff / h.bb;
}

/**
 * Preflop advice for a tournament bot of type `p` holding class `hc`.
 * `gtoFor(c)` returns the GTO (solver / heuristic) advice for class c at the same decision.
 */
export function tourPreflop(h: Hand, seat: number, hc: number, p: Profile, gtoFor: (c: number) => Advice): Advice {
  if (p !== 'nit' && p !== 'station' && p !== 'maniac') return gtoFor(hc);
  const facing = h.log.some(a => a.street === 0 && (a.type === 'raise' || a.type === 'bet'));
  const short = effBB(h, seat) <= SHORT_BB;
  const sc = SCALE[p];
  const scale = facing ? (short ? sc.facingShort : sc.facing) : (short ? sc.openShort : sc.open);
  const pct = STRENGTH_PCT[hc];
  const base = gtoFor(classAtPct(pct * scale));
  const opts: AdviceOption[] = base.options.map(o => ({ ...o, ev: undefined }));
  const idx = (pred: (k: AdviceOption['key']) => boolean) => opts.map((o, i) => (pred(o.key) ? i : -1)).filter(i => i >= 0);
  const fold = idx(k => k === 'fold'), call = idx(k => k === 'call' || k === 'check');
  const aggr = idx(k => k === 'raise' || k === 'allin' || k === 'bet');
  const move = (from: number[], to: number[], share: number) => {
    if (!from.length || !to.length) return;
    let moved = 0;
    for (const i of from) { const d = opts[i].freq * share; opts[i].freq -= d; moved += d; }
    let tot = 0;
    for (const i of to) tot += opts[i].freq;
    for (const i of to) opts[i].freq += tot > 0 ? moved * (opts[i].freq / tot) : moved / to.length;
  };
  if (facing && p === 'station' && pct > PREMIUM_PCT) move(aggr, call, 0.85);
  // LAG: polarized re-raises — suited aces / connectors that would fold become bluff raises, strong hands raise more
  if (facing && p === 'maniac') {
    if (lagBluff(hc) && pct <= 0.6) move(fold, aggr, 0.5);
    if (pct <= 0.08) move(call, aggr, 0.5);
  }
  // nobody folds a premium: give the fold share to the continuing actions
  if (pct <= PREMIUM_PCT) {
    const cont = [...aggr, ...call];
    if (cont.length) move(fold, cont, 1);
  }
  const s = opts.reduce((a, o) => a + o.freq, 0) || 1;
  return {
    ...base, handClass: hc, layers: undefined, exploit: undefined,
    options: opts.filter(o => o.freq > 1e-9).map(o => ({ ...o, freq: o.freq / s })),
  };
}

/** Result-screen line naming every bot's type (shown only once the tournament is over). */
export function revealLine(names: string[], profiles: Profile[], label: (p: Profile) => string): string {
  return names.map((n, i) => (i === 0 ? '' : `${n}: ${label(profiles[i] ?? 'gto')}`)).filter(Boolean).join(' · ');
}
