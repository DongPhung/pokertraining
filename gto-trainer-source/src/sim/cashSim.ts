import { CashTable, CASH_BB, hudLine, allInAdjustedNet } from '../engine/cash';
import { advise, sampleAction, type AdvisorCtx } from '../bot/advisor';
import { profilePostflop, type Profile } from '../bot/profiles';
import { botHandAt, botHandQuick, completeOptions } from '../bot/botHand';
import { HandModel } from '../bot/handModel';
import { expertObserve, expertView, newExpertState, type ExpertState } from '../bot/expert';
import type { Hand } from '../engine/game';

/** Expert bots' states by seat (created on demand) and the advisor hook / end-of-hand update for them. */
function expertKit(profiles: Profile[], rng: () => number, states: Record<number, ExpertState>) {
  const keys = profiles.map((_, i) => `s${i}`);
  const get = (seat: number) => (profiles[seat] === 'expert' ? (states[seat] ??= newExpertState(rng)) : null);
  return {
    hook: (h: Hand, seat: number) => { const st = get(seat); return st ? expertView(st, h, seat, keys) : null; },
    view: (h: Hand, seat: number) => { const st = get(seat); return st ? expertView(st, h, seat, keys) : null; },
    observe: (h: Hand) => { profiles.forEach((p, seat) => { const st = get(seat); if (st) expertObserve(st, h, seat, keys, rng); }); },
  };
}

export interface SimResult {
  hands: number;
  seats: { profile: string; bb100: number; ev100: number; vpip: number; pfr: number; threeBet: number; af: number }[];
}

/**
 * Bot-vs-bot cash simulation (fast path: preflop from the cash solver / profiles,
 * postflop from the equity heuristic, no turn/river solve). Used to sanity-check the bots:
 * six GTO bots should be ≈ 0 bb/100, and GTO should beat the exploitable profiles.
 */
export function simulateCash(profiles: Profile[], hands: number, depthBB = 100, rng: () => number = Math.random,
  onProgress?: (done: number) => void, experts: Record<number, ExpertState> = {}): SimResult {
  const names = profiles.map((p, i) => `${p}${i}`);
  const t = new CashTable({ names, profiles, depthBB, rng });
  const evNet = profiles.map(() => 0);
  const ex = expertKit(profiles, rng, experts);
  for (let n = 0; n < hands; n++) {
    const h = t.startHand();
    // every seat is a bot here; "hero" seat index is irrelevant (-1)
    const ctx: AdvisorCtx = { payouts: [1], rng, cash: { depth: depthBB, profiles, hero: -1 }, expert: ex.hook };
    while (!h.finished) {
      const seat = h.toAct;
      let adv = advise(h, seat, ctx);
      if (h.street > 0 && (profiles[seat] !== 'gto' || h.street === 3)) adv = profilePostflop(completeOptions(adv, h, seat, profiles[seat]), profiles[seat], () => botHandQuick(h, seat, rng), ex.view(h, seat));
      h.act(sampleAction(adv, rng).action);
    }
    ex.observe(h);
    for (let i = 0; i < profiles.length; i++) evNet[i] += allInAdjustedNet(h, i, rng, 300);
    t.finishHand();
    if (onProgress && n % 50 === 0) onProgress(n);
  }
  return {
    hands,
    seats: profiles.map((p, i) => {
      const l = hudLine(t.seats[i].hud);
      return { profile: p, bb100: (t.netBB(i) / hands) * 100, ev100: (evNet[i] / CASH_BB / hands) * 100, vpip: l.vpip, pfr: l.pfr, threeBet: l.threeBet, af: l.af };
    }),
  };
}

/**
 * Same simulation, but heads-up pots on the turn/river are played by the postflop solver (HandModel),
 * like at the real table. Much slower (one turn solve + one river re-solve per HU pot).
 */
export async function simulateCashSolver(profiles: Profile[], hands: number, depthBB = 100, rng: () => number = Math.random,
  onProgress?: (done: number, solves: number) => void): Promise<SimResult & { solves: number }> {
  const names = profiles.map((p, i) => `${p}${i}`);
  const t = new CashTable({ names, profiles, depthBB, rng });
  const evNet = profiles.map(() => 0);
  let solves = 0;
  const ex = expertKit(profiles, rng, {});
  for (let n = 0; n < hands; n++) {
    const h = t.startHand();
    const ctx: AdvisorCtx = { payouts: [1], rng, cash: { depth: depthBB, profiles, hero: -1 }, expert: ex.hook };
    const m = new HandModel(h, ctx);
    while (!h.finished) {
      if (m.needsPrepare()) { await m.prepare(); solves++; }
      const seat = h.toAct;
      let adv = (await m.advise(seat)) ?? advise(h, seat, ctx);
      if (h.street > 0 && (profiles[seat] !== 'gto' || h.street === 3)) adv = profilePostflop(completeOptions(adv, h, seat, profiles[seat]), profiles[seat], await botHandAt(h, seat, rng, m), ex.view(h, seat));
      const a = sampleAction(adv, rng).action;
      await m.observe(seat, a);
      h.act(a);
    }
    ex.observe(h);
    m.dispose();
    for (let i = 0; i < profiles.length; i++) evNet[i] += allInAdjustedNet(h, i, rng, 300);
    t.finishHand();
    if (onProgress && n % 50 === 0) onProgress(n, solves);
  }
  return {
    hands, solves,
    seats: profiles.map((p, i) => {
      const l = hudLine(t.seats[i].hud);
      return { profile: p, bb100: (t.netBB(i) / hands) * 100, ev100: (evNet[i] / CASH_BB / hands) * 100, vpip: l.vpip, pfr: l.pfr, threeBet: l.threeBet, af: l.af };
    }),
  };
}
