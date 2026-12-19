import type { Hand } from '../engine/game';
import { tourDeepSolver } from '../gto/tourDeep';
import { actionOrder, cashSolver, nodeView, snap, type CashNode } from './cashAdvisor';
import { openerEffBB, PREFLOP_MAX_BB, type Advice } from './advisor';

/**
 * Deep-stack tournament preflop (effective stack > PREFLOP_MAX_BB): advice from the precomputed ladder solver with a
 * 1bb BB ante (src/gto/tourDeep.ts). Effective stack = the opener's (same rule as the shallower regimes).
 * Tables of 3-6 players use the 6-max tree on the last n seats, heads-up uses its own tree; 7+ players: no advice.
 * A hand without a BB ante (< 0.5bb) uses the no-ante cash trees instead (no heads-up tree for it: old estimate).
 * Values are chip EV in bb (ICM is ignored: with this many chips behind, early in a big field it is a small effect),
 * so the trainer grades these spots in bb, like cash.
 */

/** Locate the decision in the (offset) ladder; `off` = 6 - n for 3-6 players, 0 heads-up. Null if outside the ladder. */
export function deepSpot(h: Hand): { node: CashNode; off: number; tree: 2 | 6 } | null {
  if (h.street !== 0 || h.n < 2 || h.n > 6) return null;
  const off = h.n === 2 ? 0 : 6 - h.n, tree = h.n === 2 ? 2 : 6;
  const order = actionOrder(h);
  const vol = h.log.filter(a => a.street === 0 && (a.type === 'call' || a.type === 'raise' || a.type === 'bet'));
  if (vol.some(a => a.type !== 'raise')) return null; // limps / calls are outside the ladder
  const me = order.indexOf(h.toAct) + off;
  if (vol.length === 0) return h.toAct === h.bbSeat ? null : { node: { node: 'open', k: me }, off, tree };
  const k = order.indexOf(vol[0].seat) + off;
  if (vol.length === 1) return me > k ? { node: { node: 'n1', k, m: me }, off, tree } : null;
  const m = order.indexOf(vol[1].seat) + off;
  if (m <= k || vol.slice(2).some((a, i) => a.seat !== (i % 2 === 0 ? vol[0].seat : vol[1].seat))) return null;
  if (!h.folded.every((f, i) => f || i === vol[0].seat || i === vol[1].seat)) return null;
  if (vol.length === 2 && me === k) return { node: { node: 'n2', k, m }, off, tree };
  if (vol.length === 3 && me === m) return { node: { node: 'n3', k, m }, off, tree };
  if (vol.length === 4 && me === k) return { node: { node: 'n4', k, m }, off, tree };
  return null;
}

/** True when this decision belongs to the deep regime (opener's effective stack above PREFLOP_MAX_BB). */
export function isDeepSpot(h: Hand): boolean {
  if (h.street !== 0) return false;
  const first = h.log.find(a => a.street === 0 && a.type === 'raise');
  return openerEffBB(h, first ? first.seat : h.toAct) > PREFLOP_MAX_BB;
}

export function tourDeepAdvice(h: Hand, hc: number): Advice | null {
  if (!isDeepSpot(h)) return null;
  const sp = deepSpot(h);
  if (!sp) return null;
  const first = h.log.find(a => a.street === 0 && a.type === 'raise');
  const eff = openerEffBB(h, first ? first.seat : h.toAct);
  const noAnte = h.ante < 0.5 * h.bb;
  if (noAnte && sp.tree === 2) return null;
  const s = noAnte ? cashSolver(eff) : tourDeepSolver(sp.tree, eff);
  const v = nodeView(s, sp.node, h, hc, true, sp.off, 'Giải đấu sâu');
  const f = snap(v.freqs, v.evs);
  return {
    source: 'solver', kind: v.kind, handClass: hc, unit: 'bb', game: 'tour',
    note: v.note + (noAnte ? ' · không ante' : ' · ante 1bb') + ', chip EV (mô hình đơn giản hoá)',
    options: v.labels.map((label, i) => ({ key: v.keys[i], label, action: v.actions[i], freq: f[i], ev: v.evs[i] })),
    layers: v.layers,
  };
}
