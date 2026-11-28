import type { Hand } from '../engine/game';

/**
 * Common heads-up flop spots of the 6-max cash game (100bb) that are solved offline (scripts/genFlop.ts).
 * Each spot is a preflop line: who raises / calls, everyone else folds.
 */
export interface FlopSpotDef {
  id: string;
  label: string;
  /** preflop line used to build the spot offline (positions in a 6-max hand) */
  line: [string, 'raise' | 'call'][];
}
export const FLOP_SPOTS: FlopSpotDef[] = [
  { id: 'srp-lp-bb', label: 'Pot mở đơn CO/BTN vs BB', line: [['BTN', 'raise'], ['BB', 'call']] },
  { id: 'srp-ep-bb', label: 'Pot mở đơn UTG/HJ vs BB', line: [['HJ', 'raise'], ['BB', 'call']] },
  { id: 'srp-sb-bb', label: 'Pot mở đơn SB vs BB', line: [['SB', 'raise'], ['BB', 'call']] },
  { id: '3bp-blind-lp', label: 'Pot 3bet, blind 3bet vs CO/BTN', line: [['BTN', 'raise'], ['BB', 'raise'], ['BTN', 'call']] },
  { id: '3bp-ip', label: 'Pot 3bet, 3bet có vị trí', line: [['CO', 'raise'], ['BTN', 'raise'], ['CO', 'call']] },
];

/** Effective stacks (bb, at the start of the hand) for which the 100bb data is used. */
export const FLOP_BOOK_DEPTH: [number, number] = [70, 140];

/**
 * Which pre-solved spot a heads-up flop of a cash hand corresponds to (null = none: solve it at the table).
 * Positions are grouped (CO/BTN, UTG/HJ, SB/BB) since their ranges and the flop play are close.
 */
export function classifyFlopSpot(h: Hand): string | null {
  if (h.n !== 6 || h.street < 1 || h.ante > 0) return null;
  const pre = h.log.filter(a => a.street === 0 && (a.type === 'call' || a.type === 'raise' || a.type === 'bet'));
  const pos = h.positionNames();
  const seats = [...new Set(pre.map(a => a.seat))];
  if (seats.length !== 2 || pre.some(a => a.allIn)) return null;
  const eff = Math.min(...seats.map(s => h.startStacks[s])) / h.bb;
  if (eff < FLOP_BOOK_DEPTH[0] || eff > FLOP_BOOK_DEPTH[1]) return null;
  const types = pre.map(a => a.type).join(',');
  const lp = (p: string) => p === 'CO' || p === 'BTN';
  const ep = (p: string) => p === 'UTG' || p === 'HJ';
  if (types === 'raise,call') {
    const opener = pos[pre[0].seat], caller = pos[pre[1].seat];
    if (caller === 'BB' && lp(opener)) return 'srp-lp-bb';
    if (caller === 'BB' && ep(opener)) return 'srp-ep-bb';
    if (caller === 'BB' && opener === 'SB') return 'srp-sb-bb';
    return null;
  }
  if (types === 'raise,raise,call' && pre[0].seat === pre[2].seat) {
    const opener = pos[pre[0].seat], three = pos[pre[1].seat];
    if ((three === 'SB' || three === 'BB') && lp(opener)) return '3bp-blind-lp';
    if (lp(three) && (ep(opener) || opener === 'CO') && three !== opener) return '3bp-ip';
    return null;
  }
  return null;
}
