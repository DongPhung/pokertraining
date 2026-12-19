import type { Hand } from '../engine/game';
import { comboIndex } from '../gto/combos';
import { postflopEquity, type Advice, type AdviceOption } from './advisor';
import { boardScare, type BendHand } from './profileBend';
import { comboStrengths } from './strength';
import type { HandModel } from './handModel';
import type { Profile } from './profiles';

/**
 * The bot's hand at a postflop decision, for profile bending (see profileBend.ts):
 * strength of its real combo vs the opponent's range when a hand model follows the pot (heads-up),
 * otherwise Monte Carlo equity vs every opponent still in (ranges from the preflop action).
 */
export async function botHandAt(h: Hand, seat: number, rng: () => number, model?: HandModel | null): Promise<BendHand | null> {
  if (h.street < 1) return null;
  if (model && model.h === h) {
    try { const x = await model.botHand(seat); if (x) return x; } catch (e) { console.error(e); }
  }
  return botHandQuick(h, seat, rng);
}

/** Synchronous version without a hand model (bot-vs-bot fast path, PvP bots). */
export function botHandQuick(h: Hand, seat: number, rng: () => number, oppRange?: ArrayLike<number> | null, trials?: number): BendHand | null {
  if (h.street < 1) return null;
  const street = h.street as 1 | 2 | 3;
  const scare = boardScare(h.board);
  if (oppRange) return { s: comboStrengths(h.board, [comboIndex(h.hole[seat][0], h.hole[seat][1])], oppRange)[0], street, scare };
  return { s: postflopEquity(h, seat, rng, trials ?? (street === 3 ? 300 : 200)), street, scare };
}

/**
 * Add the legal actions an advice left out (with frequency 0), so a profile can move frequency into them:
 * e.g. the equity policy may offer only "call" with the nuts. Facing a bet: fold, call and a raise (3x, or
 * all-in when the stack is short); first to act: check, a bet of 2/3 pot and all-in.
 */
export function completeOptions(adv: Advice, h: Hand, seat: number, profile?: Profile): Advice {
  const L = h.legal();
  // the maniac sizes from its own polarized set; the expert keeps the spot's sizes (the multiway policy uses one
  // size per spot, solver nodes offer the same sizes to every combo) and spreads its bets over them evenly
  if (profile === 'maniac' && L.toCall === 0 && L.canRaise) adv = canonicalBets(adv, h, seat);
  const have = new Set(adv.options.map(o => o.key));
  const add: AdviceOption[] = [];
  const unit = Math.max(1, h.bb / 10);
  const round = (x: number) => Math.max(unit, Math.round(x / unit) * unit);
  if (L.toCall > 0) {
    if (!have.has('fold')) add.push({ key: 'fold', label: 'Fold', action: { type: 'fold' }, freq: 0 });
    if (!have.has('call')) add.push({ key: 'call', label: 'Call', action: { type: 'call' }, freq: 0 });
    if (L.canRaise && !have.has('raise') && !have.has('allin')) {
      const to = Math.min(L.maxTo, Math.max(L.minTo, round(h.currentBet * 3)));
      const shallow = h.stacks[seat] <= 2 * h.pot || to >= L.maxTo;
      add.push(shallow ? { key: 'allin', label: 'All-in', action: { type: 'raise', to: L.maxTo }, freq: 0 } : { key: 'raise', label: 'Raise', action: { type: 'raise', to }, freq: 0 });
    }
  } else {
    if (!have.has('check') && L.canCheck) add.push({ key: 'check', label: 'Check', action: { type: 'check' }, freq: 0 });
    if (L.canRaise && !have.has('bet') && !have.has('allin')) {
      const to = Math.min(L.maxTo, Math.max(L.minTo, round(h.streetBet[seat] + 0.66 * h.pot)));
      add.push(to >= L.maxTo ? { key: 'allin', label: 'All-in', action: { type: 'bet', to: L.maxTo }, freq: 0 } : { key: 'bet', label: 'Bet 66%', action: { type: 'bet', to }, freq: 0 });
    }
  }
  return add.length ? { ...adv, options: [...adv.options, ...add] } : adv;
}

/** Bet sizes (share of the pot) the maniac chooses from when the advice is not a solver node. */
export const CANON_BETS = [0.33, 0.75, 1.25];

/**
 * First to act, for the maniac (sizes value and bluffs alike from a polarized set): outside a solver node the
 * policy's bet size can depend on the hand, so replace its bets by one fixed set (33% / 75% / 125% pot + all-in),
 * each bet's frequency going to the closest size. Solver nodes already offer the same sizes to every combo.
 */
export function canonicalBets(adv: Advice, h: Hand, seat: number): Advice {
  if (adv.source === 'solver') {
    // add the all-in if missing (a polarized player shoves sometimes)
    if (adv.options.some(o => o.key === 'allin')) return adv;
    const L = h.legal();
    return { ...adv, options: [...adv.options, { key: 'allin', label: 'All-in', action: { type: 'bet', to: L.maxTo }, freq: 0 }] };
  }
  const L = h.legal();
  const unit = Math.max(1, h.bb / 10);
  const round = (x: number) => Math.max(unit, Math.round(x / unit) * unit);
  const base = h.streetBet[seat];
  const sizes: AdviceOption[] = [];
  for (const fr of CANON_BETS) {
    const to = Math.min(L.maxTo, Math.max(L.minTo, round(base + fr * h.pot)));
    if (to >= L.maxTo || sizes.some(o => o.action.to === to)) continue;
    sizes.push({ key: 'bet', label: `Bet ${Math.round(fr * 100)}%`, action: { type: 'bet', to }, freq: 0 });
  }
  const allin: AdviceOption = { key: 'allin', label: 'All-in', action: { type: 'bet', to: L.maxTo }, freq: 0 };
  const passive: AdviceOption[] = [];
  for (const o of adv.options) {
    if (o.key !== 'bet' && o.key !== 'raise' && o.key !== 'allin') { passive.push({ ...o }); continue; }
    const to = o.key === 'allin' ? L.maxTo : o.action.to ?? L.minTo;
    if (to >= L.maxTo || !sizes.length) { allin.freq += o.freq; continue; }
    const add = Math.max(1, to - base);
    let best = sizes[0], bd = Infinity;
    for (const z of sizes) { const d = Math.abs(Math.log((z.action.to! - base) / add)); if (d < bd) { bd = d; best = z; } }
    best.freq += o.freq;
  }
  return { ...adv, options: [...passive, ...sizes, allin] };
}
