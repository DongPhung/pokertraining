import { it } from 'vitest';
import { appendFileSync } from 'node:fs';
const log = (...a: unknown[]) => appendFileSync('/tmp/diag.txt', a.join(' ') + '\n');
import { makeRng } from '../src/engine/cards';
import { CashTable, allInAdjustedNet, CASH_BB } from '../src/engine/cash';
import { advise, sampleAction, type AdvisorCtx } from '../src/bot/advisor';
import { profilePostflop, type Profile } from '../src/bot/profiles';
import { botHandQuick, completeOptions } from '../src/bot/botHand';

function run(pre: Profile[], post: Profile[], hands: number, seed: number) {
  const rng = makeRng(seed);
  const t = new CashTable({ names: pre.map((p, i) => p + i), profiles: pre, depthBB: 100, rng });
  const ev = pre.map(() => 0);
  const stats = { riverBets: 0, riverBluffs: 0, bySize: new Map<string, [number, number]>() };
  for (let n = 0; n < hands; n++) {
    const h = t.startHand();
    const ctx: AdvisorCtx = { payouts: [1], rng, cash: { depth: 100, profiles: pre, hero: -1 } };
    while (!h.finished) {
      const seat = h.toAct;
      let adv = advise(h, seat, ctx);
      let hd: any = null;
      if (h.street > 0 && (post[seat] !== 'gto' || h.street === 3)) { hd = botHandQuick(h, seat, rng); adv = profilePostflop(completeOptions(adv, h, seat, post[seat]), post[seat], hd); }
      const o = sampleAction(adv, rng);
      if (post[seat] === 'maniac' && h.street === 3 && h.legal().toCall === 0 && (o.key === 'bet' || o.key === 'allin')) {
        const k = o.key === 'allin' ? 'allin' : String(Math.round(((o.action.to ?? 0) - h.streetBet[seat]) / h.pot * 100));
        const e = stats.bySize.get(k) ?? [0, 0]; e[0]++; if (hd && hd.s < 0.45) e[1]++; stats.bySize.set(k, e);
        stats.riverBets++; if (hd && hd.s < 0.45) stats.riverBluffs++;
      }
      h.act(o.action);
    }
    for (let i = 0; i < pre.length; i++) ev[i] += allInAdjustedNet(h, i, rng, 200);
    t.finishHand();
  }
  return { ev: ev.map(x => +(x / CASH_BB / hands * 100).toFixed(1)), bluffShare: +(stats.riverBluffs / Math.max(1, stats.riverBets)).toFixed(2), bets: stats.riverBets, sizes: [...stats.bySize.entries()].map(([k, [a, b]]) => `${k}:${a}/${(b / a).toFixed(2)}`).join(' ') };
}
const G: Profile = 'gto', M: Profile = 'maniac';
it('diag', () => {
  const N = Number(process.env.DH ?? 3000);
  for (const d of (process.env.DV ?? 'noair1,noair2,noair3,nosize').split(',')) { (globalThis as any).__MDBG = d; log('post only ' + d, JSON.stringify(run([G, G, G, G, G, G], [G, G, G, M, G, G], N, 1))); log('post only s2 ' + d, JSON.stringify(run([G, G, G, G, G, G], [G, G, G, M, G, G], N, 2))); }
  (globalThis as any).__MDBG = undefined;
  if (process.env.ONLY) return;
  log('pre+post maniac', JSON.stringify(run([G, G, G, M, G, G], [G, G, G, M, G, G], N, 1)));
  log('pre only      ', JSON.stringify(run([G, G, G, M, G, G], [G, G, G, G, G, G], N, 1)));
  log('post only     ', JSON.stringify(run([G, G, G, G, G, G], [G, G, G, M, G, G], N, 1)));
}, 3_600_000);
