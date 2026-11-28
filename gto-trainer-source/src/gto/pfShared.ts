import type { PostflopSolver, PathStep, PFAct } from './postflopSolver';

/** Plain, transferable description of a postflop decision node. */
export interface PFNode {
  player: 0 | 1;
  acts: PFAct[];
  combos: Int32Array; // combo indices (1326 space) of the acting player
  strategy: Float64Array[]; // [action][i] average strategy
  reach: Float64Array; // acting player's reach weights at the node
  pot: number;
  toCall: number;
  evs: Record<number, number[]>; // combo → $ value of each action (requested combos only)
}

export function serializeNode(s: PostflopSolver, path: PathStep[], evCombos: number[]): PFNode | null {
  const q = s.query(path);
  if (!q) return null;
  const evs: Record<number, number[]> = {};
  for (const c of evCombos) { const v = q.evFor(c); if (v) evs[c] = v; }
  return { player: q.player, acts: q.acts, combos: q.combos, strategy: q.strategy, reach: q.reach, pot: q.pot, toCall: q.toCall, evs };
}

export function nodeStrategyFor(n: PFNode, combo: number): number[] | null {
  for (let i = 0; i < n.combos.length; i++) if (n.combos[i] === combo) return n.strategy.map(s => s[i]);
  return null;
}

/**
 * Solve within a time budget, keeping a slice of it to measure convergence
 * (exploitability as a share of the pot; turn solves: at the turn decisions only).
 */
export function solveAndMeasure(s: PostflopSolver, timeMs: number, maxIters: number): number {
  const flop = s.spot.board.length === 3;
  const turn = s.spot.board.length === 4;
  const reserve = flop ? 0.1 : turn ? (s.tree.name === 'full' ? 0.15 : 0.06) : 0.03;
  s.solve({ maxIters, timeMs: Math.max(50, timeMs * (1 - reserve)) });
  // flop: best response at the flop decisions only, estimated on 12 of the 49 turn cards
  if (flop) return s.exploitabilityPot({ flopOnly: true, turnCards: FLOP_CONV_CARDS });
  return s.exploitabilityPot({ turnOnly: turn });
}
/** turn cards used to estimate the convergence of a flop solve */
export const FLOP_CONV_CARDS = 12;
