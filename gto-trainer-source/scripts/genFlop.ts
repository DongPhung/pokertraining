// Solves the common cash flop spots offline (scripts/flop-raw/<spot>/<flop>.json); pack them with scripts/packFlop.ts.
//   npx tsx scripts/genFlop.ts [spotIds,comma|all] [flopIdxFrom] [flopIdxTo] [timeSec] [combos]
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { Hand } from '../src/engine/game';
import { parseCards, makeRng } from '../src/engine/cards';
import { adviseClass, type AdvisorCtx } from '../src/bot/advisor';
import { preflopRanges } from '../src/bot/rangeInfer';
import { PostflopSolver, type PFSpot, type PathStep } from '../src/gto/postflopSolver';
import { FLOP_SPOTS, classifyFlopSpot } from '../src/gto/flopSpots';
import { REP_FLOPS } from '../src/gto/flopBuckets';

const arg = (i: number, d: string) => process.argv[i] ?? d;
const spotIds = arg(2, 'all') === 'all' ? FLOP_SPOTS.map(s => s.id) : arg(2, '').split(',');
const [from, to] = [Number(arg(3, '0')), Number(arg(4, String(REP_FLOPS.length - 1)))];
const timeSec = Number(arg(5, '60')), combos = Number(arg(6, '300'));
const force = !!process.env.FORCE;

const BB = 100, STACK = 100 * BB;
const ctx: AdvisorCtx = { payouts: [1], rng: makeRng(1), cash: { depth: 100, profiles: ['gto', 'gto', 'gto', 'gto', 'gto', 'gto'], hero: -1 } };

/** A 6-max hand (button = seat 0) played along a spot's preflop line, with `flop` dealt. */
export function spotHand(line: [string, string][], flop: number[]): Hand {
  const rest = Array.from({ length: 52 }, (_, i) => i).filter(c => !flop.includes(c));
  const deck = [...rest.slice(0, 13), ...flop, ...rest.slice(13)];
  const h = new Hand({ stacks: Array(6).fill(STACK), button: 0, sb: BB / 2, bb: BB, ante: 0, deck });
  let k = 0;
  while (h.street === 0 && !h.finished) {
    const seat = h.toAct, pos = h.positionNames()[seat];
    const step = line[k];
    if (step && step[0] === pos) {
      const adv = adviseClass(h, seat, 0, ctx); // sizes do not depend on the hand class
      const o = adv.options.find(x => x.key === step[1] || (step[1] === 'raise' && x.key === 'allin'));
      if (!o) throw new Error(`no ${step[1]} for ${pos}: ${adv.options.map(x => x.key)}`);
      h.act(o.action);
      k++;
    } else h.act({ type: 'fold' });
  }
  if (k !== line.length || h.street !== 1) throw new Error('line not played: ' + JSON.stringify(line));
  return h;
}

function seatsOrder(h: Hand, a: number, b: number): [number, number] {
  const d = (s: number) => (s - h.button - 1 + h.n) % h.n;
  return d(a) < d(b) ? [a, b] : [b, a];
}

for (const id of spotIds) {
  const def = FLOP_SPOTS.find(s => s.id === id)!;
  mkdirSync(`scripts/flop-raw/${id}`, { recursive: true });
  for (let fi = from; fi <= to; fi++) {
    const out = `scripts/flop-raw/${id}/${fi}.json`;
    if (existsSync(out) && !force) continue;
    const flop = parseCards(REP_FLOPS[fi]);
    const h = spotHand(def.line, flop);
    if (classifyFlopSpot(h) !== id) throw new Error(`classify mismatch ${id}: ${classifyFlopSpot(h)}`);
    const rg = preflopRanges(h, ctx)!;
    const [a, b] = [...rg.keys()];
    const [oop, ip] = seatsOrder(h, a, b);
    const spot: PFSpot = {
      board: flop, ranges: [rg.get(oop)!, rg.get(ip)!], pot: h.pot, stacks: [h.stacks[oop], h.stacks[ip]],
      tableStacks: h.stacks.slice(), seats: [oop, ip], payouts: [1], chipEV: true, bb: BB,
      maxCombos: combos, tree: 'full', turnSample: 4,
    };
    const t0 = Date.now();
    const s = new PostflopSolver(spot);
    s.solve({ maxIters: 100000, timeMs: timeSec * 1000 });
    const conv = s.exploitabilityPot({ flopOnly: true, turnCards: 16 });
    const solveMs = Date.now() - t0;
    // every flop decision node
    const nodes: unknown[] = [];
    const root = s.reaches([])!;
    const m0 = root[0].reduce((x, y) => x + y, 0), m1 = root[1].reduce((x, y) => x + y, 0);
    const walk = (path: PathStep[]) => {
      const q = s.query(path);
      if (!q) return;
      const r = s.reaches(path)!;
      const prob = (r[0].reduce((x, y) => x + y, 0) / m0) * (r[1].reduce((x, y) => x + y, 0) / m1);
      const nA = q.acts.length;
      const potBB = q.pot / BB;
      // per combo of the acting player: reach, strategy, EV loss of each action (share of the pot)
      const combos: number[] = [], reach: number[] = [], strat: number[] = [], loss: number[] = [];
      for (let i = 0; i < q.combos.length; i++) {
        const w = q.reach[i];
        if (!(w > 1e-9)) continue;
        const c = q.combos[i];
        const ev = q.evFor(c)!, st = q.strategyFor(c)!;
        const best = Math.max(...ev);
        combos.push(c); reach.push(+w.toPrecision(4));
        for (let x = 0; x < nA; x++) { strat.push(+st[x].toFixed(4)); loss.push(+((best - ev[x]) / potBB).toFixed(4)); }
      }
      nodes.push({
        path: path.map(p => (p as { a: number }).a), player: q.player, pot: q.pot, toCall: q.toCall, prob: +prob.toFixed(5),
        acts: q.acts.map(x => ({ kind: x.kind, frac: +x.frac.toFixed(4), mult: x.mult, label: x.label })),
        combos, reach, strat, loss,
      });
      for (let x = 0; x < nA; x++) walk([...path, { a: x }]);
    };
    walk([]);
    writeFileSync(out, JSON.stringify({ spot: id, flop: REP_FLOPS[fi], pot: h.pot, stacks: spot.stacks, n: [s.pl[0].n, s.pl[1].n], iterations: s.iterations, conv, solveMs, nodes }));
    console.log(`${id} ${REP_FLOPS[fi]}: ${s.iterations} it, ${(solveMs / 1000).toFixed(0)}s, n=${s.pl[0].n}/${s.pl[1].n}, flop deviation ${(conv * 100).toFixed(2)}% pot, ${nodes.length} nodes, pot ${h.pot / BB}bb`);
  }
}
