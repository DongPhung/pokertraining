import { Hand } from './game';

export interface Level { sb: number; bb: number; ante: number }

export const LEVELS: Level[] = [
  { sb: 1000, bb: 2000, ante: 2000 },
  { sb: 1250, bb: 2500, ante: 2500 },
  { sb: 1500, bb: 3000, ante: 3000 },
  { sb: 2000, bb: 4000, ante: 4000 },
  { sb: 2500, bb: 5000, ante: 5000 },
  { sb: 3000, bb: 6000, ante: 6000 },
  { sb: 4000, bb: 8000, ante: 8000 },
  { sb: 5000, bb: 10000, ante: 10000 },
  { sb: 6000, bb: 12000, ante: 12000 },
  { sb: 8000, bb: 16000, ante: 16000 },
  { sb: 10000, bb: 20000, ante: 20000 },
  { sb: 15000, bb: 30000, ante: 30000 },
  { sb: 20000, bb: 40000, ante: 40000 },
];

export const PAYOUTS = [0.40, 0.25, 0.15, 0.10, 0.06, 0.04];
export const PRIZE_POOL = 1000; // "$" units for display

export interface TPlayer {
  id: number;
  name: string;
  isHero: boolean;
  stack: number;
  place: number | null; // finishing place once busted (1-based)
}

export interface TournamentConfig {
  names: string[]; // index 0 = hero
  stacksBB?: number[]; // starting stacks in big blinds at level 0
  handsPerLevel?: number;
  rng?: () => number;
}

export class Tournament {
  players: TPlayer[];
  button: number; // index into players (alive or not)
  handNo = 0;
  level = 0;
  handsPerLevel: number;
  rng: () => number;
  hand: Hand | null = null;
  /** mapping hand seat -> player index for the current hand */
  seatMap: number[] = [];

  constructor(cfg: TournamentConfig) {
    this.rng = cfg.rng ?? Math.random;
    this.handsPerLevel = cfg.handsPerLevel ?? 10;
    const bb = LEVELS[0].bb;
    this.players = cfg.names.map((name, i) => {
      const sBB = cfg.stacksBB?.[i] ?? 8 + Math.floor(this.rng() * 38);
      return { id: i, name, isHero: i === 0, stack: Math.round(sBB) * bb, place: null };
    });
    this.button = Math.floor(this.rng() * this.players.length);
  }

  alive(): TPlayer[] { return this.players.filter(p => p.place === null); }

  get levelInfo(): Level { return LEVELS[Math.min(this.level, LEVELS.length - 1)]; }

  isOver(): boolean {
    return this.alive().length <= 1 || this.players[0].place !== null;
  }

  startHand(): Hand {
    const alive = this.players.map((p, i) => ({ p, i })).filter(x => x.p.place === null);
    // move button to next alive player (from current position)
    if (this.handNo > 0) {
      for (let k = 1; k <= this.players.length; k++) {
        const j = (this.button + k) % this.players.length;
        if (this.players[j].place === null) { this.button = j; break; }
      }
    } else if (this.players[this.button].place !== null) {
      this.button = alive[0].i;
    }
    this.seatMap = alive.map(x => x.i);
    const btnSeat = this.seatMap.indexOf(this.button);
    const L = this.levelInfo;
    this.hand = new Hand({
      stacks: alive.map(x => x.p.stack), button: btnSeat, sb: L.sb, bb: L.bb, ante: L.ante, rng: this.rng,
    });
    return this.hand;
  }

  /** Apply hand result to stacks, assign places, advance level. Returns players busted this hand. */
  finishHand(): TPlayer[] {
    const h = this.hand!;
    if (!h.finished) throw new Error('hand not finished');
    const startStacks = this.seatMap.map(i => this.players[i].stack);
    this.seatMap.forEach((pi, seat) => { this.players[pi].stack = h.stacks[seat]; });
    const busted = this.seatMap
      .map((pi, seat) => ({ pi, start: startStacks[seat] }))
      .filter(x => this.players[x.pi].stack === 0)
      // bigger starting stack finishes higher
      .sort((a, b) => a.start - b.start);
    let remaining = this.alive().length; // includes those just busted
    for (const b of busted) {
      this.players[b.pi].place = remaining;
      remaining--;
    }
    if (this.alive().length === 1) this.alive()[0].place = 1;
    this.handNo++;
    this.level = Math.floor(this.handNo / this.handsPerLevel);
    return busted.map(b => this.players[b.pi]);
  }

  prizeFor(place: number): number {
    return (PAYOUTS[place - 1] ?? 0) * PRIZE_POOL;
  }
}
