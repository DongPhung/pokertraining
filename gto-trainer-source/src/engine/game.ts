import { type Card, shuffledDeck } from './cards';
import { evaluate } from './evaluator';

export type Street = 0 | 1 | 2 | 3; // preflop, flop, turn, river
export const STREET_NAMES = ['Preflop', 'Flop', 'Turn', 'River'];

export type ActionType = 'fold' | 'check' | 'call' | 'bet' | 'raise';
export interface Action {
  type: ActionType;
  /** For bet/raise: the total amount the player has committed on this street after the action. */
  to?: number;
}

export interface LoggedAction {
  seat: number;
  street: Street;
  type: ActionType | 'post-sb' | 'post-bb' | 'post-ante';
  amount: number; // chips added by this action
  to: number; // street total after action
  allIn: boolean;
}

export interface HandConfig {
  stacks: number[]; // chip stacks in seat order (only players in the hand)
  button: number; // index into stacks
  sb: number;
  bb: number;
  ante: number; // big-blind ante (paid by BB)
  rng?: () => number;
  deck?: Card[]; // optional preset deck order (top = index 0)
}

export interface Legal {
  canFold: boolean;
  canCheck: boolean;
  toCall: number; // chips needed to call (capped at stack)
  canRaise: boolean;
  minTo: number; // min total for street when betting/raising
  maxTo: number; // all-in total for street
  isBet: boolean; // true if no bet yet this street (bet vs raise)
}

export interface PotResult {
  amount: number;
  eligible: number[];
  winners: number[];
}

export interface HandResult {
  pots: PotResult[];
  net: number[]; // chip change for each seat
  shown: boolean[]; // whose cards are shown
  scores: (number | null)[];
  board: Card[];
}

export class Hand {
  readonly n: number;
  readonly startStacks: number[];
  stacks: number[];
  readonly button: number;
  readonly sbSeat: number;
  readonly bbSeat: number;
  readonly sb: number;
  readonly bb: number;
  readonly ante: number;
  hole: Card[][] = [];
  board: Card[] = [];
  private deck: Card[];
  /** the full deck order used for this hand (for replays) */
  readonly deckOrder: Card[];
  private deckPos = 0;

  street: Street = 0;
  streetBet: number[]; // committed this street
  total: number[]; // committed this hand (excluding ante)
  dead = 0; // ante money (goes to main pot)
  folded: boolean[];
  allIn: boolean[];
  hasActed: boolean[];
  locked: boolean[]; // may not re-raise (after an incomplete raise)
  currentBet = 0;
  lastRaise = 0; // size of the last full raise increment
  toAct = -1;
  log: LoggedAction[] = [];
  finished = false;
  result: HandResult | null = null;
  /** seat that made the last bet/raise on the current street */
  aggressor = -1;
  /** last preflop raiser (for c-bet heuristics) */
  preflopAggressor = -1;

  constructor(cfg: HandConfig) {
    this.n = cfg.stacks.length;
    if (this.n < 2) throw new Error('Need at least 2 players');
    this.startStacks = cfg.stacks.slice();
    this.stacks = cfg.stacks.slice();
    this.button = cfg.button;
    this.sb = cfg.sb; this.bb = cfg.bb; this.ante = cfg.ante;
    this.deck = cfg.deck ? cfg.deck.slice() : shuffledDeck(cfg.rng ?? Math.random);
    this.deckOrder = this.deck.slice();
    if (this.n === 2) {
      this.sbSeat = this.button;
      this.bbSeat = (this.button + 1) % 2;
    } else {
      this.sbSeat = (this.button + 1) % this.n;
      this.bbSeat = (this.button + 2) % this.n;
    }
    this.streetBet = new Array(this.n).fill(0);
    this.total = new Array(this.n).fill(0);
    this.folded = new Array(this.n).fill(false);
    this.allIn = new Array(this.n).fill(false);
    this.hasActed = new Array(this.n).fill(false);
    this.locked = new Array(this.n).fill(false);

    // deal: one card at a time starting left of button (cosmetic)
    for (let i = 0; i < this.n; i++) this.hole.push([]);
    for (let r = 0; r < 2; r++) for (let k = 1; k <= this.n; k++) this.hole[(this.button + k) % this.n].push(this.draw());

    // post blinds (blind has priority over ante for the BB)
    this.post(this.sbSeat, this.sb, 'post-sb');
    this.post(this.bbSeat, this.bb, 'post-bb');
    const a = Math.min(this.ante, this.stacks[this.bbSeat]);
    if (a > 0) {
      this.stacks[this.bbSeat] -= a;
      this.dead += a;
      if (this.stacks[this.bbSeat] === 0) this.allIn[this.bbSeat] = true;
      this.log.push({ seat: this.bbSeat, street: 0, type: 'post-ante', amount: a, to: this.streetBet[this.bbSeat], allIn: this.allIn[this.bbSeat] });
    }
    this.currentBet = Math.max(this.bb, this.streetBet[this.sbSeat]);
    this.lastRaise = this.bb;
    this.toAct = this.n === 2 ? this.sbSeat : (this.bbSeat + 1) % this.n;
    this.advanceIfNeeded(true);
  }

  private draw(): Card { return this.deck[this.deckPos++]; }

  private post(seat: number, amount: number, type: 'post-sb' | 'post-bb') {
    const a = Math.min(amount, this.stacks[seat]);
    this.stacks[seat] -= a;
    this.streetBet[seat] += a;
    this.total[seat] += a;
    if (this.stacks[seat] === 0) this.allIn[seat] = true;
    this.log.push({ seat, street: 0, type, amount: a, to: this.streetBet[seat], allIn: this.allIn[seat] });
  }

  get pot(): number {
    return this.total.reduce((a, b) => a + b, 0) + this.dead;
  }

  /** Pot including all current street bets. */
  activeCount(): number { return this.folded.filter(f => !f).length; }

  legal(): Legal {
    const s = this.toAct;
    const stack = this.stacks[s];
    const toCall = Math.min(this.currentBet - this.streetBet[s], stack);
    const maxTo = this.streetBet[s] + stack;
    const isBet = this.currentBet === 0;
    const minTo = Math.min(maxTo, isBet ? this.bb : this.currentBet + this.lastRaise);
    // others who can still respond (not folded, not all-in, excluding me)
    const othersCanAct = this.folded.some((f, i) => i !== s && !f && !this.allIn[i]);
    const canRaise = !this.locked[s] && maxTo > this.currentBet && othersCanAct;
    return { canFold: toCall > 0, canCheck: toCall === 0, toCall, canRaise, minTo, maxTo, isBet };
  }

  act(a: Action): void {
    if (this.finished) throw new Error('Hand finished');
    const s = this.toAct;
    const L = this.legal();
    switch (a.type) {
      case 'fold':
        if (!L.canFold) { this.act({ type: 'check' }); return; }
        this.folded[s] = true;
        this.log.push({ seat: s, street: this.street, type: 'fold', amount: 0, to: this.streetBet[s], allIn: false });
        break;
      case 'check':
        if (!L.canCheck) throw new Error('Cannot check');
        this.log.push({ seat: s, street: this.street, type: 'check', amount: 0, to: this.streetBet[s], allIn: false });
        break;
      case 'call': {
        if (L.toCall === 0) { this.act({ type: 'check' }); return; }
        this.commit(s, L.toCall);
        this.log.push({ seat: s, street: this.street, type: 'call', amount: L.toCall, to: this.streetBet[s], allIn: this.allIn[s] });
        break;
      }
      case 'bet':
      case 'raise': {
        if (!L.canRaise) { this.act({ type: L.toCall > 0 ? 'call' : 'check' }); return; }
        let to = Math.round(a.to ?? L.minTo);
        to = Math.max(L.minTo, Math.min(L.maxTo, to));
        const add = to - this.streetBet[s];
        const raiseBy = to - this.currentBet;
        this.commit(s, add);
        const full = raiseBy >= this.lastRaise;
        if (full) {
          this.lastRaise = raiseBy;
          for (let i = 0; i < this.n; i++) if (i !== s) { this.hasActed[i] = false; this.locked[i] = false; }
        } else {
          // incomplete all-in raise: those who already acted must respond but cannot re-raise
          for (let i = 0; i < this.n; i++) if (i !== s && this.hasActed[i]) { this.hasActed[i] = false; this.locked[i] = true; }
        }
        this.currentBet = to;
        this.aggressor = s;
        if (this.street === 0) this.preflopAggressor = s;
        this.log.push({ seat: s, street: this.street, type: L.isBet ? 'bet' : 'raise', amount: add, to, allIn: this.allIn[s] });
        break;
      }
    }
    this.hasActed[s] = true;
    this.advanceIfNeeded(false);
  }

  private commit(s: number, chips: number) {
    const c = Math.min(chips, this.stacks[s]);
    this.stacks[s] -= c;
    this.streetBet[s] += c;
    this.total[s] += c;
    if (this.stacks[s] === 0) this.allIn[s] = true;
  }

  private needsAction(i: number): boolean {
    if (this.folded[i] || this.allIn[i]) return false;
    return !this.hasActed[i] || this.streetBet[i] < this.currentBet;
  }

  /** Move toAct to next player needing action, or close the street / hand. */
  private advanceIfNeeded(initial: boolean) {
    for (;;) {
      if (this.activeCount() === 1) { this.finishByFold(); return; }
      // find next player needing action, starting from toAct (initial) or toAct+1
      const start = initial ? this.toAct : (this.toAct + 1) % this.n;
      initial = false;
      let found = -1;
      for (let k = 0; k < this.n; k++) {
        const i = (start + k) % this.n;
        if (this.needsAction(i)) { found = i; break; }
      }
      // special: a lone player who is not all-in and already matched doesn't need to act
      const canActCount = this.folded.filter((f, i) => !f && !this.allIn[i]).length;
      if (found >= 0 && !(canActCount === 1 && this.streetBet[found] >= this.currentBet)) {
        this.toAct = found;
        return;
      }
      // street over
      this.returnUncalled();
      if (this.street === 3) { this.showdown(); return; }
      const canAct = this.folded.filter((f, i) => !f && !this.allIn[i]).length;
      this.nextStreet();
      if (canAct <= 1) {
        // run it out
        while (this.street < 3) this.nextStreet();
        this.showdown();
        return;
      }
      // first to act postflop: first active after button
      this.toAct = (this.button + 1) % this.n;
      initial = true;
    }
  }

  private returnUncalled() {
    let hi = -1, hiAmt = -1, second = 0;
    for (let i = 0; i < this.n; i++) {
      const b = this.streetBet[i];
      if (b > hiAmt) { second = Math.max(second, hiAmt); hiAmt = b; hi = i; }
      else second = Math.max(second, b);
    }
    // second must consider all players (folded contributions count as called)
    const excess = hiAmt - second;
    if (excess > 0 && hi >= 0) {
      this.streetBet[hi] -= excess;
      this.total[hi] -= excess;
      this.stacks[hi] += excess;
      if (this.stacks[hi] > 0) this.allIn[hi] = false;
    }
  }

  private nextStreet() {
    this.street = (this.street + 1) as Street;
    if (this.street === 1) { this.draw(); this.board.push(this.draw(), this.draw(), this.draw()); }
    else { this.draw(); this.board.push(this.draw()); }
    this.streetBet.fill(0);
    this.hasActed.fill(false);
    this.locked.fill(false);
    this.currentBet = 0;
    this.lastRaise = this.bb;
    this.aggressor = -1;
  }

  private finishByFold() {
    this.returnUncalled();
    const w = this.folded.findIndex(f => !f);
    const amount = this.pot;
    const net = this.startStacks.map((s, i) => -(s - this.stacks[i]));
    net[w] += amount;
    this.stacks[w] += amount;
    this.result = {
      pots: [{ amount, eligible: [w], winners: [w] }],
      net, shown: new Array(this.n).fill(false), scores: new Array(this.n).fill(null), board: this.board.slice(),
    };
    this.finished = true;
    this.toAct = -1;
  }

  private showdown() {
    const scores: (number | null)[] = this.hole.map((h, i) => this.folded[i] ? null : evaluate([...h, ...this.board]));
    const contrib = this.total.slice();
    const levels = [...new Set(contrib.filter((_, i) => !this.folded[i]))].sort((a, b) => a - b);
    const pots: PotResult[] = [];
    let prev = 0;
    for (const L of levels) {
      let amount = 0;
      for (let i = 0; i < this.n; i++) amount += Math.max(0, Math.min(contrib[i], L) - Math.min(contrib[i], prev));
      if (pots.length === 0) amount += this.dead;
      const eligible = [];
      for (let i = 0; i < this.n; i++) if (!this.folded[i] && contrib[i] >= L) eligible.push(i);
      if (amount > 0) pots.push({ amount, eligible, winners: [] });
      prev = L;
    }
    // folded players' contributions above the highest live level (shouldn't happen after returnUncalled) go to last pot
    let leftover = 0;
    for (let i = 0; i < this.n; i++) leftover += Math.max(0, contrib[i] - prev);
    if (leftover > 0 && pots.length) pots[pots.length - 1].amount += leftover;

    const net = this.startStacks.map((s, i) => -(s - this.stacks[i]));
    for (const p of pots) {
      let best = -1;
      for (const i of p.eligible) best = Math.max(best, scores[i]!);
      const winners = p.eligible.filter(i => scores[i] === best);
      // odd chips: first winner left of button
      winners.sort((a, b) => ((a - this.button - 1 + this.n) % this.n) - ((b - this.button - 1 + this.n) % this.n));
      p.winners = winners;
      const share = Math.floor(p.amount / winners.length);
      let rem = p.amount - share * winners.length;
      for (const w of winners) {
        const got = share + (rem > 0 ? 1 : 0);
        if (rem > 0) rem--;
        this.stacks[w] += got;
        net[w] += got;
      }
    }
    // only players reaching showdown with >1 live player show
    const shown = this.folded.map(f => !f);
    this.result = { pots, net, shown, scores, board: this.board.slice() };
    this.finished = true;
    this.toAct = -1;
  }

  /** Position labels for each seat. */
  positionNames(): string[] {
    return positionNames(this.n, this.button);
  }
}

export function positionNames(n: number, button: number): string[] {
  const byOffset: Record<number, string[]> = {
    2: ['BTN/SB', 'BB'],
    3: ['BTN', 'SB', 'BB'],
    4: ['BTN', 'SB', 'BB', 'CO'],
    5: ['BTN', 'SB', 'BB', 'HJ', 'CO'],
    6: ['BTN', 'SB', 'BB', 'UTG', 'HJ', 'CO'],
    7: ['BTN', 'SB', 'BB', 'UTG', 'LJ', 'HJ', 'CO'],
    8: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'LJ', 'HJ', 'CO'],
  };
  const names = byOffset[n] ?? [];
  const out: string[] = new Array(n);
  for (let i = 0; i < n; i++) out[(button + i) % n] = names[i] ?? `P${i}`;
  return out;
}
