import { describe, it, expect } from 'vitest';
import { icm } from '../src/gto/icm';
import { FieldIcm, fieldMode, canonField, moneyProximity, FIELD_CHIP_EV_RATIO } from '../src/gto/fieldIcm';
import { PushFoldSolver, spotKey, hasPushFold } from '../src/gto/pushfold';
import { PreflopSolver } from '../src/gto/preflop';
import { PostflopSolver, benchSpot, type PFSpot } from '../src/gto/postflopSolver';
import { className, COMBOS, TOTAL_COMBOS } from '../src/gto/handclass';
import { Hand } from '../src/engine/game';
import { parseCards } from '../src/engine/cards';
import { MTT_PAYOUTS } from '../src/engine/mtt';
import { advise, pushFoldSpot, neededSolves, type AdvisorCtx, type Advice } from '../src/bot/advisor';
import { bubbleFactor } from '../src/bot/multiway';
import { prepareHand, disableWorker } from '../src/gto/solverClient';
import { expertView, newExpertState } from '../src/bot/expert';

const idx = (name: string) => Array.from({ length: 169 }, (_, i) => i).find(i => className(i) === name)!;
const pct = (a: Float64Array) => a.reduce((x, v, h) => x + v * COMBOS[h], 0) / TOTAL_COMBOS;
const freq = (a: Advice, key: string) => a.options.filter(o => o.key === key).reduce((s, o) => s + o.freq, 0);
function lcg(seed: number) {
  let s = seed;
  return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
}
const sd = (xs: number[]) => {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
};

// A 6-max table of a 100-player MTT late in the game: blinds 25k/50k, BB ante 50k.
const BB = 50000;
const TABLE = [60, 12, 14, 25, 9, 30].map(x => x * BB); // BTN big stack, SB, BB (medium), UTG, HJ, CO
const TSUM = TABLE.reduce((a, b) => a + b, 0);
const CHIPS = 100 * 200000;
/** 16 alive, 15 paid: two short stacks at other tables */
const BUBBLE = [150000, 300000, ...Array.from({ length: 8 }, (_, i) => Math.round((CHIPS - TSUM - 450000) / 8 + (i - 3.5) * 100000))];
/** 80 alive: far from the money */
const FAR = Array.from({ length: 74 }, (_, i) => Math.round((CHIPS - TSUM) / 74 + (i - 36.5) * 2000));
/** 12 alive (in the money): ladder with a short stack elsewhere */
const ITM = [400000, 900000, 1500000, 2200000, 2600000, CHIPS - TSUM - 7600000];
const payFor = (field: number[]) => MTT_PAYOUTS.slice(0, 6 + field.length);
const spotOf = (field?: number[]) => ({
  stacks: TABLE, button: 0, sb: BB / 2, bb: BB, ante: BB,
  ...(field ? { payouts: payFor(field), field: canonField(field) } : { payouts: [1, 0, 0, 0, 0, 0] }),
});

describe('field ICM model', () => {
  it('regimes: chip EV far from the money, exact for ≤ 7 players, Monte Carlo in between', () => {
    expect(fieldMode(80, MTT_PAYOUTS)).toBe('chip');
    expect(fieldMode(15 * FIELD_CHIP_EV_RATIO + 1, MTT_PAYOUTS)).toBe('chip');
    expect(fieldMode(15 * FIELD_CHIP_EV_RATIO, MTT_PAYOUTS)).toBe('mc');
    expect(fieldMode(16, MTT_PAYOUTS)).toBe('mc');
    expect(fieldMode(7, MTT_PAYOUTS.slice(0, 7))).toBe('exact');
    expect(fieldMode(30, [1])).toBe('chip');
    expect(moneyProximity(80, MTT_PAYOUTS)).toBe(0);
    expect(moneyProximity(16, MTT_PAYOUTS)).toBe(1);
    expect(moneyProximity(12, MTT_PAYOUTS)).toBe(1);
    const mid = moneyProximity(30, MTT_PAYOUTS);
    expect(mid).toBeGreaterThan(0.3); expect(mid).toBeLessThan(0.7);
  });

  it('Monte Carlo matches exact Malmuth-Harville on random 6–9 player fields (< 0.5% of the pool)', () => {
    const r = lcg(11);
    const PAYS = [[0.5, 0.3, 0.2], [0.4, 0.25, 0.15, 0.1, 0.06, 0.04], MTT_PAYOUTS.slice(0, 9), [0.65, 0.35], [0.3, 0.2, 0.15, 0.12, 0.1, 0.08, 0.05]];
    let sum = 0, cnt = 0, worst = 0;
    for (let trial = 0; trial < 30; trial++) {
      const N = 6 + (trial % 4), nT = 6;
      const st = Array.from({ length: N }, () => Math.round(1000 + r() * 20000));
      if (trial % 5 === 0) st[trial % nT] = 0; // a table player busted in this hand
      const p = PAYS[trial % PAYS.length];
      const exact = icm(st, p.slice(0, N));
      const e = new FieldIcm(nT, st.slice(nT), p, { mode: 'mc' }).equity(st.slice(0, nT));
      for (let i = 0; i < nT; i++) { const d = Math.abs(e[i] - exact[i]); sum += d; cnt++; worst = Math.max(worst, d); }
    }
    console.log('MC vs exact ICM: mean abs error', (sum / cnt).toFixed(5), 'worst', worst.toFixed(5));
    expect(sum / cnt).toBeLessThan(0.005);
    expect(worst).toBeLessThan(0.02);
  });

  it('≤ 7 players uses the exact recursion (identical to icm())', () => {
    const st = [3000, 5000, 0, 8000, 1200], field = [4000, 2500];
    const p = [0.4, 0.25, 0.15, 0.1, 0.06, 0.04];
    const f = new FieldIcm(5, field, p);
    expect(f.mode).toBe('exact');
    expect(f.equity(st)).toEqual(icm([...st, ...field], p).slice(0, 5));
  });

  it('Monte Carlo conserves the prize pool (up to noise) and pays busted players the places they bust in', () => {
    const st = [5000, 9000, 1200, 7000, 3000, 6600, 2500, 4400, 800];
    const p = MTT_PAYOUTS.slice(0, 9);
    const all = new FieldIcm(9, [], p, { mode: 'mc' }).equity(st);
    // each player's own draw is integrated out separately, so the total is conserved up to sampling noise
    expect(Math.abs(all.reduce((a, b) => a + b, 0) - p.reduce((a, b) => a + b, 0))).toBeLessThan(0.002);
    // in the money, 12 left: one table player busts → 12th place; two bust together → share 11th + 12th
    const field = [800000, 1500000, 2000000, 2500000, 3000000, 4000000];
    const pay12 = MTT_PAYOUTS.slice(0, 12);
    const m = new FieldIcm(6, field, pay12);
    expect(m.mode).toBe('mc');
    expect(m.equity([0, 1e6, 1e6, 1e6, 1e6, 1e6])[0]).toBeCloseTo(pay12[11], 12);
    const two = m.equity([0, 0, 1e6, 1e6, 1e6, 3e6]);
    expect(two[0]).toBeCloseTo((pay12[10] + pay12[11]) / 2, 12);
    expect(two[1]).toBe(two[0]);
  });

  it('common random numbers: EV differences between outcomes are far tighter than with independent samples', () => {
    const r = lcg(5);
    const base = [600000, 900000, 1400000, 700000, 1100000, 500000];
    const field = Array.from({ length: 14 }, () => Math.round(300000 + r() * 2500000));
    const p = MTT_PAYOUTS;
    const ratio: number[] = [];
    for (const pot of [50000, 300000]) {
      // seat 1 wins / loses `pot` chips against seat 2
      const win = base.slice(); win[1] += pot; win[2] -= pot;
      const lose = base.slice(); lose[1] -= pot; lose[2] += pot;
      const crn: number[] = [], ind: number[] = [];
      for (let s = 0; s < 16; s++) {
        const a = new FieldIcm(6, field, p, { seed: 1000 + s });
        const b = new FieldIcm(6, field, p, { seed: 5000 + s });
        crn.push(a.equity(win)[1] - a.equity(lose)[1]);
        ind.push(a.equity(win)[1] - b.equity(lose)[1]);
      }
      const sC = sd(crn), sI = sd(ind), mean = crn.reduce((x, y) => x + y, 0) / crn.length;
      console.log(`±${pot / 1000}k: EV(win) − EV(lose) = ${mean.toFixed(5)}, spread across seeds: CRN ${sC.toExponential(2)}, independent ${sI.toExponential(2)}`);
      ratio.push(sC / sI);
    }
    expect(ratio[0]).toBeLessThan(0.2); // a small pot: an order of magnitude tighter
    expect(ratio[1]).toBeLessThan(0.6); // ±1/3 of a stack still clearly tighter
  });

  it('is deterministic and the field order does not matter', () => {
    const field = [1200000, 300000, 2500000, 800000, 1500000, 600000, 2100000, 900000, 1700000, 400000];
    const a = new FieldIcm(6, canonField(field), payFor(field)).equity(TABLE);
    const b = new FieldIcm(6, canonField(field.slice().reverse()), payFor(field)).equity(TABLE);
    expect(a).toEqual(b);
    const s1 = new PushFoldSolver(spotOf(BUBBLE)); s1.solve(60);
    const s2 = new PushFoldSolver(spotOf(BUBBLE)); s2.solve(60);
    expect(s1.exportStrategies()).toEqual(s2.exportStrategies());
  });
});

describe('field ICM in the solvers', () => {
  it('far from the money (80 alive): bubble factor 1 and push/fold = chip-EV ranges', () => {
    const f = new FieldIcm(6, canonField(FAR), payFor(FAR));
    expect(f.mode).toBe('chip');
    const now = f.equity(TABLE)[2];
    const w = TABLE.slice(); w[2] += 300000; w[0] -= 300000;
    const l = TABLE.slice(); l[2] -= 300000; l[0] += 300000;
    expect((now - f.equity(l)[2]) / (f.equity(w)[2] - now)).toBeCloseTo(1, 9);

    const far = new PushFoldSolver(spotOf(FAR)); far.solve(150);
    const chip = new PushFoldSolver(spotOf()); chip.solve(150);
    let worst = 0;
    for (let k = 0; k < 6; k++) {
      for (let h = 0; h < 169; h++) worst = Math.max(worst, Math.abs(far.push[k][h] - chip.push[k][h]));
      for (let m = k + 1; m < 6; m++) for (let h = 0; h < 169; h++) worst = Math.max(worst, Math.abs(far.call[k][m][h] - chip.call[k][m][h]));
    }
    expect(worst).toBeLessThan(0.02);
  }, 30000);

  it('bubble (16 alive, 15 paid): the medium BB folds to a big stack\'s shove with hands it calls far from the money', () => {
    const solve = (field: number[]) => { const s = new PushFoldSolver(spotOf(field)); s.solve(150); return s; };
    const far = solve(FAR), bubble = solve(BUBBLE), itm = solve(ITM);
    // order: UTG, HJ, CO, BTN (3), SB, BB (5). Against the same any-two-cards shove from the button:
    const gain = (s: PushFoldSolver, hand: string) => {
      s.push[3].fill(1);
      const v = s.callerEV(s.evaluate(), 3, 5, idx(hand));
      return (v.call - v.fold) / v.fold;
    };
    for (const hand of ['K9o', '33', 'J9s']) {
      const gf = gain(far, hand), gb = gain(bubble, hand), gi = gain(itm, hand);
      console.log(`${hand} vs any two: call − fold far ${(gf * 100).toFixed(1)}%, in the money (12) ${(gi * 100).toFixed(1)}%, bubble ${(gb * 100).toFixed(1)}%`);
      expect(gf).toBeGreaterThan(0.15);
      expect(gb).toBeLessThan(-0.02);
      expect(gi).toBeGreaterThan(gb);
      expect(gi).toBeLessThan(gf);
    }
  }, 60000);

  it('bubble through the advisor: BB calls a button shove with 44 far from the money, folds it on the bubble', async () => {
    disableWorker();
    const play = async (field: number[]) => {
      const ctx: AdvisorCtx = { payouts: payFor(field), field, rng: () => 0.5 };
      // deal order: SB(1), BB(2), UTG(3), HJ(4), CO(5), BTN(0) — twice; BB gets 4c 4d
      const top = parseCards('2c 4c 8h 9d Ts 3h 7d 4d Jh 2h 5s Qd');
      const deck = [...top, ...Array.from({ length: 52 }, (_, c) => c).filter(c => !top.includes(c))];
      const h = new Hand({ stacks: TABLE, button: 0, sb: BB / 2, bb: BB, ante: BB, deck });
      h.act({ type: 'fold' }); h.act({ type: 'fold' }); h.act({ type: 'fold' }); // UTG, HJ, CO
      h.act({ type: 'raise', to: h.legal().maxTo }); // BTN shoves
      h.act({ type: 'fold' }); // SB
      expect(h.toAct).toBe(2);
      expect(h.hole[2].length).toBe(2);
      const need = neededSolves(h, ctx.payouts, field);
      expect(need.spot.field!.length).toBe(field.length);
      expect(need.spot.payouts).toEqual(MTT_PAYOUTS.slice(0, 6 + field.length));
      await prepareHand(h, ctx.payouts, field);
      expect(hasPushFold(need.spot)).toBe(true);
      return advise(h, 2, ctx);
    };
    const far = await play(FAR), bubble = await play(BUBBLE);
    expect(far.handClass).toBe(idx('44'));
    expect(freq(far, 'call')).toBeGreaterThan(0.9);
    expect(freq(bubble, 'fold')).toBeGreaterThan(0.9);
  }, 60000);

  it('B4 bubble factor: 1 far from the money, larger on the bubble than in the money', () => {
    const h = new Hand({ stacks: TABLE, button: 0, sb: BB / 2, bb: BB, ante: BB });
    const bf = (field: number[]) => bubbleFactor(h, 2, 0, 400000, { payouts: payFor(field), field, rng: () => 0.5 });
    const far = bf(FAR), bub = bf(BUBBLE), itm = bf(ITM);
    console.log('bubble factor BB vs BTN (400k): far', far.toFixed(3), 'in the money', itm.toFixed(3), 'bubble', bub.toFixed(3));
    expect(far).toBeCloseTo(1, 6);
    expect(bub).toBeGreaterThan(1.25);
    expect(itm).toBeGreaterThan(1.02);
    expect(itm).toBeLessThan(bub);
  });

  it('expert bots: no ICM pressure far from the money, full pressure on the bubble', () => {
    const h = new Hand({ stacks: TABLE, button: 0, sb: BB / 2, bb: BB, ante: BB });
    const st = newExpertState(() => 0.5);
    const keys = ['a', 'b', 'c', 'd', 'e', 'f'];
    const view = (field?: number[]) => expertView(st, h, 3, keys, field ? payFor(field) : [0.4, 0.25, 0.15, 0.1, 0.06, 0.04], field).icm;
    expect(view(FAR)).toBeCloseTo(0, 12);
    expect(view(BUBBLE)).toBeLessThan(-0.05); // a medium stack under a big stack's pressure
    expect(view(BUBBLE)).toBeCloseTo(view(), 1); // ≈ the final-table pressure
  });

  it('preflop solver takes the field too (chip EV far from the money = winner-take-all table)', () => {
    const deep = { stacks: [40, 22, 30, 25, 35, 28].map(x => x * BB), button: 0, sb: BB / 2, bb: BB, ante: BB };
    const far = new PreflopSolver({ ...deep, payouts: payFor(FAR), field: canonField(FAR) }).solve(60);
    const chip = new PreflopSolver({ ...deep, payouts: [1, 0, 0, 0, 0, 0] }).solve(60);
    for (let k = 0; k < 5; k++) for (let a = 0; a < 3; a++) expect(Math.abs(pct(far.open[k][a]) - pct(chip.open[k][a]))).toBeLessThan(0.01);
    const bub = new PreflopSolver({ ...deep, payouts: payFor(BUBBLE), field: canonField(BUBBLE) }).solve(60);
    // the BB calls a button open-shove, and the CO calls the BB's 3bet shove, much tighter on the bubble
    expect(pct(bub.vsPush[3][5])).toBeLessThan(pct(far.vsPush[3][5]) - 0.08);
    expect(pct(bub.vsResh[2][5])).toBeLessThan(pct(far.vsResh[2][5]) - 0.08);
  }, 60000);

  it('heads-up postflop solver: far from the money = chip EV, on the bubble the bet is called less', () => {
    const b = benchSpot();
    // turn, SRP between UTG (OOP, seat 3) and the CO (IP, seat 5), 10bb behind each; chips ×500 to tournament scale
    const x = 500;
    const mk = (field?: number[]): PFSpot => ({
      ...b, pot: 600 * x, stacks: [1000 * x, 1000 * x], seats: [3, 5],
      tableStacks: [3000000, 600000, 700000, 1000 * x, 450000, 1000 * x],
      ...(field ? { chipEV: false, payouts: payFor(field), field: canonField(field) } : { chipEV: true, bb: x * 100 }),
    });
    // IP's response to the OOP lead (first non-check action at the root)
    const vsBet = (spot: PFSpot) => {
      const s = new PostflopSolver(spot);
      s.solve({ maxIters: 60 });
      const r = s.query([])!;
      const bet = r.acts.findIndex(a => a.kind !== 'check');
      const q = s.query([{ a: bet }])!;
      const fold = q.acts.findIndex(a => a.kind === 'fold');
      let f = 0, tot = 0;
      for (let i = 0; i < q.combos.length; i++) { f += q.reach[i] * q.strategy[fold][i]; tot += q.reach[i]; }
      return f / tot;
    };
    const chip = vsBet(mk()), far = vsBet(mk(FAR)), bubble = vsBet(mk(BUBBLE));
    console.log('turn IP fold vs a lead: chip EV', chip.toFixed(3), 'far', far.toFixed(3), 'bubble', bubble.toFixed(3));
    expect(Math.abs(far - chip)).toBeLessThan(0.02);
    expect(bubble).toBeGreaterThan(chip + 0.05);
  }, 60000);

  it('final table unchanged: no field → same spot, same key, same model', () => {
    const h = new Hand({ stacks: [20000, 14000, 30000, 9000, 24000, 16000], button: 0, sb: 1000, bb: 2000, ante: 2000 });
    const pay = [0.4, 0.25, 0.15, 0.1, 0.06, 0.04];
    const s = pushFoldSpot(h, pay);
    expect('field' in s).toBe(false);
    expect(spotKey(s)).toBe(JSON.stringify([s.stacks, s.button, s.sb, s.bb, s.ante, s.payouts]));
    expect(pushFoldSpot(h, pay, [])).toEqual(s); // an empty field is a final table
    expect(new FieldIcm(6, [], pay).equity(s.stacks)).toEqual(icm(s.stacks, pay));
  });
});
