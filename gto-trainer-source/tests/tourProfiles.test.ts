import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/engine/cards';
import { Hand } from '../src/engine/game';
import { Tournament, PAYOUTS } from '../src/engine/tournament';
import { advise, adviseClass, sampleAction, type AdvisorCtx } from '../src/bot/advisor';
import { profilePostflop, type Profile } from '../src/bot/profiles';
import { TOUR_BOT_POOL, pickTourProfiles, seatProfile, classAtPct, revealLine } from '../src/bot/tourProfiles';
import { DEFAULT_SETTINGS } from '../src/trainer/records';
import { COMBOS, NUM_CLASSES, TOTAL_COMBOS } from '../src/gto/handclass';
import { STRENGTH_PCT } from '../src/gto/equity';

const AA = (() => { let b = 0; for (let c = 0; c < NUM_CLASSES; c++) if (STRENGTH_PCT[c] < STRENGTH_PCT[b]) b = c; return b; })();

function tourHand(stackBB: number, button = 0): Hand {
  return new Hand({ stacks: new Array(6).fill(stackBB * 2000), button, sb: 1000, bb: 2000, ante: 2000, rng: makeRng(7) });
}
const ctxFor = (profiles: Profile[], hero = -1): AdvisorCtx => ({ payouts: PAYOUTS, rng: makeRng(1), profiles, hero });
/** Share of all combos that put chips in voluntarily (any non-fold, non-check action). */
function width(h: Hand, seat: number, ctx: AdvisorCtx): number {
  let w = 0;
  for (let c = 0; c < NUM_CLASSES; c++) {
    const a = adviseClass(h, seat, c, ctx);
    const play = a.options.filter(o => o.key !== 'fold' && o.key !== 'check').reduce((s, o) => s + o.freq, 0);
    w += COMBOS[c] * play;
  }
  return w / TOTAL_COMBOS;
}
const foldOf = (a: ReturnType<typeof advise>) => a.options.filter(o => o.key === 'fold').reduce((s, o) => s + o.freq, 0);

describe('tournament bot types', () => {
  it('default setting is a random (hidden) mix, pool has every type', () => {
    expect(DEFAULT_SETTINGS.tourBots).toBe('random');
    for (const p of ['gto', 'nit', 'station', 'maniac'] as Profile[]) expect(TOUR_BOT_POOL).toContain(p);
  });

  it('assigns profiles: hero GTO, all GTO mode, random mode draws from the pool', () => {
    const rng = makeRng(3);
    const r = pickTourProfiles(6, 'random', rng);
    expect(r[0]).toBe('gto');
    expect(r.length).toBe(6);
    r.forEach(p => expect(TOUR_BOT_POOL).toContain(p));
    expect(pickTourProfiles(6, 'gto', rng).every(p => p === 'gto')).toBe(true);
    const seen = new Set<Profile>();
    for (let i = 0; i < 40; i++) pickTourProfiles(6, 'random', rng).slice(1).forEach(p => seen.add(p));
    expect(seen.size).toBe(TOUR_BOT_POOL.length);
  });

  it('seatProfile: hero and unknown seats are GTO, cash takes precedence', () => {
    const tour = { profiles: ['nit', 'maniac'] as Profile[], hero: 0 };
    expect(seatProfile(tour, 0)).toBe('gto');
    expect(seatProfile(tour, 1)).toBe('maniac');
    expect(seatProfile(tour, 5)).toBe('gto');
    expect(seatProfile({}, 1)).toBe('gto');
    expect(seatProfile({ cash: { profiles: ['gto', 'station'], hero: 0 }, profiles: ['nit', 'nit'] }, 1)).toBe('station');
  });

  it('classAtPct finds the best and worst classes', () => {
    expect(classAtPct(0)).toBe(AA);
    expect(STRENGTH_PCT[classAtPct(1)]).toBeGreaterThan(0.99);
  });

  for (const bb of [8, 30, 70]) {
    it(`opening ranges at ${bb}bb: maniac wider than GTO, nit tighter`, () => {
      const h = tourHand(bb);
      const seat = h.toAct; // first to act (UTG)
      const wGto = width(h, seat, ctxFor(['gto', 'gto', 'gto', 'gto', 'gto', 'gto']));
      const all = (p: Profile) => ctxFor(new Array(6).fill(p));
      const wNit = width(h, seat, all('nit'));
      const wMan = width(h, seat, all('maniac'));
      expect(wMan).toBeGreaterThan(wGto * 1.3);
      expect(wNit).toBeLessThan(wGto * 0.85);
      expect(wNit).toBeGreaterThan(0); // a nit still plays its top range (also when short: shoves)
    }, 60000);
  }

  it('the hero always gets the GTO answer', () => {
    const h = tourHand(30);
    const seat = h.toAct;
    const gto = width(h, seat, ctxFor(new Array(6).fill('gto')));
    const asHero = width(h, seat, ctxFor(new Array(6).fill('maniac'), seat));
    expect(asHero).toBeCloseTo(gto, 6);
  }, 60000);

  it('nobody folds AA, opening or facing a raise / shove, at any depth', () => {
    for (const bb of [6, 12, 30, 70]) {
      for (const p of ['nit', 'station', 'maniac'] as Profile[]) {
        const ctx = ctxFor(new Array(6).fill(p));
        const h = tourHand(bb);
        expect(foldOf(adviseClass(h, h.toAct, AA, ctx))).toBe(0);
        // open (raise or shove), then the next player faces it
        const L = h.legal();
        h.act({ type: 'raise', to: bb <= 12 ? L.maxTo : Math.min(L.maxTo, 2.2 * 2000) });
        expect(foldOf(adviseClass(h, h.toAct, AA, ctx))).toBe(0);
      }
    }
  }, 60000);

  it('station calls a shove wider than GTO; nit narrower', () => {
    const h = tourHand(12);
    h.act({ type: 'raise', to: h.legal().maxTo });
    const seat = h.toAct;
    const all = (p: Profile) => ctxFor(new Array(6).fill(p));
    const wGto = width(h, seat, all('gto'));
    expect(width(h, seat, all('station'))).toBeGreaterThan(wGto);
    expect(width(h, seat, all('nit'))).toBeLessThan(wGto);
  }, 60000);

  it('reveal line names every bot, not the hero', () => {
    const line = revealLine(['Bạn', 'Akira', 'Mei'], ['gto', 'nit', 'maniac'], p => p.toUpperCase());
    expect(line).toBe('Akira: NIT · Mei: MANIAC');
  });

  it('a tournament with random hidden types plays to the end', () => {
    const rng = makeRng(11);
    const t = new Tournament({ names: ['H', 'A', 'B', 'C', 'D', 'E'], rng, handsPerLevel: 6 });
    const profiles = pickTourProfiles(6, 'random', rng);
    let hands = 0;
    while (t.alive().length > 1 && hands < 300) {
      const h = t.startHand();
      const ctx: AdvisorCtx = { payouts: PAYOUTS, rng, profiles: t.seatMap.map(i => profiles[i]), hero: t.seatMap.indexOf(0) };
      while (!h.finished) {
        const seat = h.toAct;
        let adv = advise(h, seat, ctx);
        const p = seatProfile(ctx, seat);
        if (h.street > 0 && p !== 'gto') adv = profilePostflop(adv, p);
        h.act(sampleAction(adv, rng).action);
      }
      t.finishHand();
      hands++;
    }
    expect(t.players.filter(p => p.place === 1).length).toBe(1);
  }, 120000);
});
