/**
 * Web Worker entry: plays the rest of an MTT quickly after the hero busted (see MttRunner.fastForwardStep).
 *   in:  { type: 'run', snapshot: MttSnapshot, profiles: Profile[], seed: number, handMs?: number, batch?: number }
 *   out: { type: 'progress', alive, hands, clockMs }  (every batch)
 *        { type: 'done', snapshot: MttSnapshot, events: MttEvent[], hands: number }
 *        { type: 'error', message }
 * The snapshot must be taken between hands with the hero already out. Wire it with
 * `new Worker(new URL('./mttWorker.ts', import.meta.url), { type: 'module' })`.
 */
import { makeRng } from '../engine/cards';
import { Mtt, type MttEvent, type MttSnapshot } from '../engine/mtt';
import type { Profile } from '../bot/profiles';
import { MttRunner } from './mttSim';

self.onmessage = (e: MessageEvent) => {
  const d = e.data;
  const post = (m: unknown) => (self as unknown as Worker).postMessage(m);
  if (d?.type !== 'run') return;
  try {
    const rng = makeRng(d.seed);
    const mtt = Mtt.fromJSON(d.snapshot as MttSnapshot, rng);
    const runner = new MttRunner({ mtt, profiles: d.profiles as Profile[], rng });
    if (typeof d.handMs === 'number') runner.recordHeroHandDuration(d.handMs);
    const events: MttEvent[] = [];
    let hands = 0;
    for (;;) {
      const r = runner.fastForwardStep(d.batch ?? 300);
      events.push(...r.events);
      hands += r.hands;
      post({ type: 'progress', alive: r.alive, hands, clockMs: r.clockMs });
      if (r.done) break;
    }
    post({ type: 'done', snapshot: mtt.toJSON(), events, hands });
  } catch (err) {
    post({ type: 'error', message: String((err as Error)?.message ?? err) });
  }
};
