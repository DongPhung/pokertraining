/**
 * Server-side bots for PvP rooms: the PvE cash bots' fast path (preflop tables / profiles,
 * equity-driven postflop), with two guarantees:
 *
 * 1. Fairness — the bot never reads anyone else's cards or the undealt deck. It decides on a
 *    replayed copy of the hand where every card it cannot see is a random unseen card.
 * 2. Any table size — the solved preflop data is 6-max only. 7–8 handed (once the extra early
 *    seats have folded) and 2–5 handed hands are mapped onto an equivalent 6-max hand; anything
 *    else falls back to the PvE preflop heuristic.
 */
import { Hand, type Action } from '../engine/game';
import type { Card } from '../engine/cards';
import { advise, sampleAction, type AdvisorCtx } from '../bot/advisor';
import { profilePostflop, type Profile } from '../bot/profiles';
import { botHandQuick, completeOptions } from '../bot/botHand';
import { cashSolver, lockedSolver } from '../bot/cashAdvisor';
import { expertView, type ExpertState } from '../bot/expert';

export const BOT_PROFILES: Profile[] = ['gto', 'nit', 'station', 'maniac', 'expert'];
export const BOT_NAMES = ['Akira', 'Mei', 'Sora', 'Ren', 'Yuki', 'Haru', 'Kai', 'Nao'];
const DEPTH_BB = 200;

/**
 * Build the 200bb preflop tables, their EV cache and every bot profile's locked copy now
 * (≈70ms at server start) instead of inside a bot's turn — a Workers Free invocation gets 10ms.
 */
let warmed = false;
export function warmBots() {
  if (warmed) return;
  warmed = true;
  cashSolver(DEPTH_BB).evaluateCached();
  const h6 = new Hand({ stacks: new Array(6).fill(DEPTH_BB * 100), button: 3, sb: 50, bb: 100, ante: 0, deck: Array.from({ length: 52 }, (_, i) => i) });
  for (const p of BOT_PROFILES) for (let i = 0; i < 6; i++) {
    if (p === 'gto' || p === 'expert') continue;
    const profiles = new Array<Profile>(6).fill('gto'); profiles[i] = p;
    lockedSolver(h6, { depth: DEPTH_BB, profiles, hero: -1 });
  }
}

/** Fast seeded integer source (mulberry32) — one crypto seed per bot decision is plenty. */
export function seededRandInt(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 0x100000000) * n);
  };
}

const unseenShuffled = (known: Set<Card>, randInt: (n: number) => number): Card[] => {
  const rest: Card[] = [];
  for (let c = 0; c < 52; c++) if (!known.has(c)) rest.push(c);
  for (let i = rest.length - 1; i > 0; i--) { const j = randInt(i + 1); [rest[i], rest[j]] = [rest[j], rest[i]]; }
  return rest;
};

const voluntary = (h: Hand) => h.log.filter(a => !a.type.startsWith('post'));
const replayAct = (h: Hand, a: { type: string; to?: number }) =>
  h.act(a.type === 'bet' || a.type === 'raise' ? { type: a.type, to: a.to } : { type: a.type as Action['type'] });

/**
 * The hand as `seat` sees it: same stacks, blinds, actions and board, the seat's own cards,
 * and random unseen cards everywhere else (other players' holes, the undealt deck).
 */
export function redactedHand(h: Hand, seat: number, randInt: (n: number) => number): Hand {
  const n = h.n;
  const deck: (Card | -1)[] = new Array(52).fill(-1);
  const holePos = (s: number, r: number) => r * n + ((s - h.button - 1 + n) % n);
  deck[holePos(seat, 0)] = h.hole[seat][0];
  deck[holePos(seat, 1)] = h.hole[seat][1];
  const boardPos = [2 * n + 1, 2 * n + 2, 2 * n + 3, 2 * n + 5, 2 * n + 7];
  h.board.forEach((c, i) => { deck[boardPos[i]] = c; });
  const known = new Set<Card>([...h.hole[seat], ...h.board]);
  const fill = unseenShuffled(known, randInt);
  let k = 0;
  for (let i = 0; i < 52; i++) if (deck[i] === -1) deck[i] = fill[k++];
  const r = new Hand({ stacks: h.startStacks.slice(), button: h.button, sb: h.sb, bb: h.bb, ante: h.ante, deck: deck as Card[] });
  for (const a of voluntary(h)) { if (r.finished) break; replayAct(r, a); }
  return r;
}

/** Preflop seat order UTG … BB. */
const preflopOrder = (h: Hand) => Array.from({ length: h.n }, (_, k) => (h.bbSeat + 1 + k) % h.n);

/**
 * Map a preflop decision onto a 6-max hand (virtual seats: 0 UTG, 1 HJ, 2 CO, 3 BTN, 4 SB, 5 BB).
 * 7–8 handed: only once every extra early seat has folded without putting money in.
 * 2–5 handed: the missing early seats are added as players who fold first.
 * Returns null when the spot has no 6-max equivalent.
 */
export function sixMaxView(h: Hand, seat: number, randInt: (n: number) => number): { h6: Hand; seat6: number; realOf: number[] } | null {
  if (h.street !== 0 || h.n < 2) return null;
  const order = preflopOrder(h);
  const n = h.n;
  const vol = voluntary(h);
  let real: number[]; // real seats mapped to virtual positions 6 - real.length … 5
  if (n > 6) {
    const extra = order.slice(0, n - 6);
    if (extra.includes(seat)) return null;
    for (const e of extra) {
      const acts = vol.filter(a => a.seat === e);
      if (acts.length !== 1 || acts[0].type !== 'fold') return null;
    }
    real = order.slice(n - 6);
  } else real = order;
  const dummies = 6 - real.length;
  const realOf: number[] = new Array(6).fill(-1); // virtual seat -> real seat
  real.forEach((s, i) => { realOf[dummies + i] = s; });
  const seat6 = realOf.indexOf(seat);
  if (seat6 < 0) return null;
  const stacks = realOf.map(s => (s < 0 ? DEPTH_BB * h.bb : h.startStacks[s]));
  // deck: the bot's own cards in its virtual seat, everything else random and unseen
  const deck: (Card | -1)[] = new Array(52).fill(-1);
  const holePos = (s: number, r: number) => r * 6 + ((s - 3 - 1 + 6) % 6);
  deck[holePos(seat6, 0)] = h.hole[seat][0];
  deck[holePos(seat6, 1)] = h.hole[seat][1];
  const fill = unseenShuffled(new Set(h.hole[seat]), randInt);
  let k = 0;
  for (let i = 0; i < 52; i++) if (deck[i] === -1) deck[i] = fill[k++];
  const h6 = new Hand({ stacks, button: 3, sb: h.sb, bb: h.bb, ante: 0, deck: deck as Card[] });
  for (let v = 0; v < dummies; v++) { if (h6.toAct !== v) return null; h6.act({ type: 'fold' }); }
  for (const a of vol) {
    const v = realOf.indexOf(a.seat);
    if (v < 0) continue; // an extra early seat's fold
    if (h6.finished || h6.toAct !== v) return null;
    replayAct(h6, a);
  }
  if (h6.finished || h6.toAct !== seat6) return null;
  return { h6, seat6, realOf };
}

/**
 * One bot decision. `randInt` drives both the hidden-card filling and the mixed-strategy sampling.
 * `expert`: an expert bot's state and a stable key per hand seat (player ids) for its reads on the players.
 */
export function botAction(h: Hand, seat: number, profile: Profile, randInt: (n: number) => number,
  expert?: { state: ExpertState; keys: readonly string[] } | null): Action {
  const rng = () => randInt(0x40000000) / 0x40000000;
  const profilesFor = (n: number, me: number) => Array.from({ length: n }, (_, i) => (i === me ? profile : 'gto') as Profile);
  if (h.street === 0) {
    const six = sixMaxView(h, seat, randInt);
    if (six) {
      const keys6 = six.realOf.map(r => (r < 0 || !expert ? '' : expert.keys[r]));
      const ctx: AdvisorCtx = {
        payouts: [1], rng, cash: { depth: DEPTH_BB, profiles: profilesFor(6, six.seat6), hero: -1 },
        expert: expert && profile === 'expert' ? (hh, s) => expertView(expert.state, hh, s, keys6) : undefined,
      };
      return sampleAction(advise(six.h6, six.seat6, ctx), rng).action;
    }
  }
  const view = redactedHand(h, seat, randInt);
  const exHook = expert && profile === 'expert' ? (hh: Hand, s: number) => expertView(expert.state, hh, s, expert.keys) : undefined;
  const ctx: AdvisorCtx = { payouts: [1], rng, cash: { depth: DEPTH_BB, profiles: profilesFor(h.n, seat), hero: -1 }, lite: true, expert: exHook };
  let adv = advise(view, seat, ctx);
  if (h.street > 0 && (profile !== 'gto' || h.street === 3)) adv = profilePostflop(completeOptions(adv, view, seat, profile), profile, () => botHandQuick(view, seat, rng, null, 150), exHook?.(view, seat) ?? null); // few trials: the room server has a small CPU budget
  return sampleAction(adv, rng).action;
}
