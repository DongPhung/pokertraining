import { Hand } from './game';
import { evaluate } from './evaluator';
import type { Card } from './cards';

export const CASH_BB = 100; // chips per big blind
export const CASH_SB = 50;

export interface HudStats {
  hands: number;
  vpip: number; // hands with voluntary money preflop
  pfr: number; // hands with a preflop raise
  threeBetOpp: number; // faced exactly one raise preflop with a chance to act
  threeBet: number;
  postBetsRaises: number;
  postCalls: number;
}
export const emptyHud = (): HudStats => ({ hands: 0, vpip: 0, pfr: 0, threeBetOpp: 0, threeBet: 0, postBetsRaises: 0, postCalls: 0 });

export interface CashSeat {
  name: string;
  isHero: boolean;
  profile: string;
  stack: number;
  buyIn: number; // total chips bought in this session
  hud: HudStats;
}

/** Update HUD counters for every seat from a finished hand. */
export function updateHud(h: Hand, huds: HudStats[]) {
  for (let s = 0; s < h.n; s++) {
    const hud = huds[s];
    hud.hands++;
    const pre = h.log.filter(a => a.street === 0 && a.seat === s);
    if (pre.some(a => a.type === 'call' || a.type === 'raise' || a.type === 'bet')) hud.vpip++;
    if (pre.some(a => a.type === 'raise')) hud.pfr++;
    // 3bet opportunity: first time this seat acts while exactly one raise is in front of it
    let raises = 0, counted = false;
    for (const a of h.log) {
      if (a.street !== 0) break;
      if (a.seat === s && (a.type === 'fold' || a.type === 'call' || a.type === 'raise') && !counted) {
        if (raises === 1) { hud.threeBetOpp++; if (a.type === 'raise') hud.threeBet++; }
        counted = true;
      }
      if (a.type === 'raise') raises++;
    }
    for (const a of h.log) {
      if (a.street === 0 || a.seat !== s) continue;
      if (a.type === 'bet' || a.type === 'raise') hud.postBetsRaises++;
      else if (a.type === 'call') hud.postCalls++;
    }
  }
}

export function hudLine(x: HudStats): { vpip: number; pfr: number; threeBet: number; af: number; hands: number } {
  return {
    hands: x.hands,
    vpip: x.hands ? (x.vpip / x.hands) * 100 : 0,
    pfr: x.hands ? (x.pfr / x.hands) * 100 : 0,
    threeBet: x.threeBetOpp ? (x.threeBet / x.threeBetOpp) * 100 : 0,
    af: x.postCalls ? x.postBetsRaises / x.postCalls : x.postBetsRaises,
  };
}

/**
 * All-in adjusted result for `seat`: if the money went in before the river was dealt,
 * replace the actual pots won by the expected share (Monte Carlo over the remaining board).
 */
export function allInAdjustedNet(h: Hand, seat: number, rng: () => number, samples = 1500): number {
  const r = h.result!;
  const actualNet = r.net[seat];
  if (h.folded[seat]) return actualNet;
  const lastAct = [...h.log].reverse().find(a => a.type === 'call' || a.type === 'bet' || a.type === 'raise' || a.type === 'check' || a.type === 'fold');
  const street = lastAct ? lastAct.street : 0;
  const boardLen = [0, 3, 4, 5][street];
  const live = h.folded.map((f, i) => (f ? -1 : i)).filter(i => i >= 0);
  if (boardLen >= 5 || live.length < 2 || r.pots.length === 0 || !r.shown.some(Boolean)) return actualNet;
  // only adjust real all-ins (someone could not act further)
  if (!live.some(i => h.allIn[i])) return actualNet;
  const known = h.board.slice(0, boardLen);
  const used = new Set<Card>([...known, ...live.flatMap(i => h.hole[i])]);
  const rest: Card[] = [];
  for (let c = 0; c < 52; c++) if (!used.has(c)) rest.push(c);
  const potWins = r.pots.map(() => 0);
  const cards = new Array<number>(7);
  for (let t = 0; t < samples; t++) {
    // draw the missing board cards
    const b = known.slice();
    const pool = rest.slice();
    while (b.length < 5) { const j = Math.floor(rng() * pool.length); b.push(pool[j]); pool[j] = pool[pool.length - 1]; pool.pop(); }
    for (let i = 0; i < 5; i++) cards[2 + i] = b[i];
    const score = new Map<number, number>();
    for (const i of live) { cards[0] = h.hole[i][0]; cards[1] = h.hole[i][1]; score.set(i, evaluate(cards)); }
    r.pots.forEach((p, pi) => {
      if (!p.eligible.includes(seat)) return;
      let best = -1;
      for (const i of p.eligible) best = Math.max(best, score.get(i)!);
      const winners = p.eligible.filter(i => score.get(i) === best);
      if (winners.includes(seat)) potWins[pi] += 1 / winners.length;
    });
  }
  let expected = 0, actualWon = 0;
  r.pots.forEach((p, pi) => {
    expected += (potWins[pi] / samples) * p.amount;
    if (p.winners.includes(seat)) actualWon += p.amount / p.winners.length;
  });
  return actualNet - actualWon + expected;
}

/** A 6-max cash table: fixed seats, rotating button, automatic top-up to the starting stack. */
export class CashTable {
  seats: CashSeat[];
  button = 0;
  handNo = 0;
  readonly startStack: number;
  hand: Hand | null = null;
  rng: () => number;
  /** Chips owed to the hero (returned from the friends table while a hand was running); added before the next hand. */
  inbox = 0;

  constructor(opts: { names: string[]; profiles: string[]; depthBB: number; rng?: () => number }) {
    this.rng = opts.rng ?? Math.random;
    this.startStack = opts.depthBB * CASH_BB;
    this.seats = opts.names.map((name, i) => ({
      name, isHero: i === 0, profile: opts.profiles[i] ?? 'gto', stack: this.startStack, buyIn: this.startStack, hud: emptyHud(),
    }));
    this.button = Math.floor(this.rng() * this.seats.length);
  }

  startHand(): Hand {
    if (this.inbox) { const hero = this.seats.find(x => x.isHero); if (hero) hero.stack += this.inbox; this.inbox = 0; }
    for (const s of this.seats) {
      if (s.stack < this.startStack) { s.buyIn += this.startStack - s.stack; s.stack = this.startStack; }
    }
    if (this.handNo > 0) this.button = (this.button + 1) % this.seats.length;
    this.hand = new Hand({ stacks: this.seats.map(s => s.stack), button: this.button, sb: CASH_SB, bb: CASH_BB, ante: 0, rng: this.rng });
    return this.hand;
  }

  finishHand() {
    const h = this.hand!;
    this.seats.forEach((s, i) => { s.stack = h.stacks[i]; });
    if (this.inbox) { const hero = this.seats.find(x => x.isHero); if (hero) hero.stack += this.inbox; this.inbox = 0; }
    updateHud(h, this.seats.map(s => s.hud));
    this.handNo++;
  }

  /** Session result in bb for a seat (stack minus everything bought in). */
  netBB(i: number): number { return (this.seats[i].stack + (this.seats[i].isHero ? this.inbox : 0) - this.seats[i].buyIn) / CASH_BB; }
}
