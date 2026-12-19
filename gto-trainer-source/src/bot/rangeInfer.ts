import { Hand, type Action, type LoggedAction } from '../engine/game';
import { NUM_COMBOS, COMBO_C1, COMBO_C2, COMBO_CLASS } from '../gto/combos';
import { NUM_CLASSES } from '../gto/handclass';
import { adviseClass, type Advice, type AdvisorCtx } from './advisor';
import { matchOption } from '../trainer/trainer';

/** keep a little weight for actions the model thinks unlikely (players deviate) */
export const FLOOR = 0.02;

export function toAction(e: LoggedAction): Action {
  if (e.type === 'bet' || e.type === 'raise') return { type: e.type, to: e.to };
  return { type: e.type as Action['type'] };
}

/** Probability that a player with option set `adv` takes `key`. */
export function probOf(adv: Advice, key: string): number {
  let p = 0;
  for (const o of adv.options) if (o.key === key || (key === 'allin' && o.key === 'call' && adv.options.every(x => x.key !== 'allin'))) p += o.freq;
  return p;
}

/**
 * Preflop ranges (1326 combo weights, flop cards removed) of the players still in a hand that reached
 * the flop heads-up, inferred by replaying the preflop actions against the preflop model of every class.
 * Null unless exactly two players are left.
 */
export function preflopRanges(h: Hand, ctx: AdvisorCtx): Map<number, Float64Array> | null {
  if (h.street < 1) return null;
  const active = h.folded.map((f, i) => (f ? -1 : i)).filter(i => i >= 0);
  if (active.length !== 2) return null;
  return replayPreflop(h, ctx, active);
}

/**
 * Preflop ranges (1326 combo weights, flop cards removed) of every player who saw the flop,
 * however many (used to track multiway pots). Null before the flop.
 */
export function flopRanges(h: Hand, ctx: AdvisorCtx): Map<number, Float64Array> | null {
  if (h.street < 1) return null;
  const foldedPre = new Set(h.log.filter(e => e.street === 0 && e.type === 'fold').map(e => e.seat));
  const active: number[] = [];
  for (let i = 0; i < h.n; i++) if (!foldedPre.has(i)) active.push(i);
  if (active.length < 2) return null;
  return replayPreflop(h, ctx, active);
}

function replayPreflop(h: Hand, ctx: AdvisorCtx, active: number[]): Map<number, Float64Array> {
  const cls = new Map<number, Float64Array>(active.map(s => [s, new Float64Array(NUM_CLASSES).fill(1)]));
  const r = new Hand({ stacks: h.startStacks, button: h.button, sb: h.sb, bb: h.bb, ante: h.ante, deck: h.deckOrder });
  for (const e of h.log) {
    if (e.street !== 0) break;
    if (e.type === 'post-sb' || e.type === 'post-bb' || e.type === 'post-ante') continue;
    if (r.toAct !== e.seat) break; // should not happen
    const a = toAction(e);
    if (cls.has(e.seat)) {
      const key = matchOption(r, a);
      const w = cls.get(e.seat)!;
      for (let c = 0; c < NUM_CLASSES; c++) {
        const adv = adviseClass(r, e.seat, c, ctx);
        w[c] *= Math.max(FLOOR, probOf(adv, key));
      }
    }
    r.act(a);
  }
  const flop = h.board.slice(0, 3);
  const blocked = (k: number) => flop.some(c => c === COMBO_C1[k] || c === COMBO_C2[k]);
  const out = new Map<number, Float64Array>();
  for (const s of active) {
    const w = cls.get(s)!;
    const comb = new Float64Array(NUM_COMBOS);
    for (let k = 0; k < NUM_COMBOS; k++) comb[k] = blocked(k) ? 0 : w[COMBO_CLASS[k]];
    out.set(s, comb);
  }
  return out;
}
