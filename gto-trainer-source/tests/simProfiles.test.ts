import { describe, it, expect } from 'vitest';
import { appendFileSync } from 'node:fs';
import { makeRng } from '../src/engine/cards';
import { simulateCash } from '../src/sim/cashSim';
import type { Profile } from '../src/bot/profiles';

// Bot-vs-bot fast path by profile; skipped unless PROF_HANDS is set, e.g.
// PROF_BASE: the profile the others are compared to (default gto).
//   PROF_HANDS=3000 PROF_SEED=1 PROF_LINEUP=gto,nit,station,maniac,gto,gto npx vitest run tests/simProfiles.test.ts
const N = Number(process.env.PROF_HANDS ?? 0);
const OUT = process.env.PROF_OUT;

describe.skipIf(!N)('bot-vs-bot by profile (fast path)', () => {
  it('runs', () => {
    const lineup = (process.env.PROF_LINEUP ?? 'gto,nit,station,maniac,gto,gto').split(',') as Profile[];
    const seed = Number(process.env.PROF_SEED ?? 1);
    const t0 = Date.now();
    const r = simulateCash(lineup, N, 100, makeRng(seed));
    const base = process.env.PROF_BASE ?? 'gto';
    const g = r.seats.filter(s => s.profile === base);
    const gEv = g.length ? g.reduce((a, s) => a + s.ev100, 0) / g.length : 0;
    const line = JSON.stringify({
      hands: N, seed, secs: Math.round((Date.now() - t0) / 1000), lineup: lineup.join(','),
      seats: r.seats.map(s => [s.profile, +s.ev100.toFixed(1), +s.vpip.toFixed(0), +s.pfr.toFixed(0), +s.threeBet.toFixed(0), +s.af.toFixed(1)]),
      base, baseMinus: r.seats.filter(s => s.profile !== base).map(s => [s.profile, +(gEv - s.ev100).toFixed(1)]),
    });
    console.log(line);
    if (OUT) appendFileSync(OUT, line + '\n');
    expect(r.hands).toBe(N);
  }, 7_200_000);
});
