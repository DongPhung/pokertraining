import type { Action, Hand } from '../engine/game';
import { CashPreflopSolver } from '../gto/cashPreflop';
import { CASH_DATA } from '../gto/cashData';
import { STRENGTH_PCT } from '../gto/equity';
import { profile3, profileCall5, profileOpen, PROFILE_INFO, type Profile, type Strat3 } from './profiles';
import { COLORS, type Advice, type AdviceOption, type GridLayer } from './advisor';

export interface CashCtx {
  depth: number; // 50 / 100 / 200
  profiles: Profile[]; // by seat
  hero: number; // hero seat
  /** compute the postflop best response vs the bot in a heads-up pot (hero only) */
  exploit?: boolean;
}

const gtoCache = new Map<number, CashPreflopSolver>();
export function cashSolver(depth: number): CashPreflopSolver {
  const d = [50, 100, 200].reduce((a, b) => (Math.abs(b - depth) < Math.abs(a - depth) ? b : a));
  let s = gtoCache.get(d);
  if (!s) { s = CashPreflopSolver.fromData(CASH_DATA[d]); gtoCache.set(d, s); }
  return s;
}

/** Seats in preflop action order (UTG … BB) for a 6-max hand. */
export function actionOrder(h: Hand): number[] {
  const out: number[] = [];
  for (let k = 0; k < h.n; k++) out.push((h.bbSeat + 1 + k) % h.n);
  return out;
}

export type CashNode =
  | { node: 'open'; k: number }
  | { node: 'n1' | 'n2' | 'n3' | 'n4'; k: number; m: number };

/** Locate the current preflop decision in the cash tree (null if outside it). */
export function cashSpot(h: Hand): CashNode | null {
  if (h.street !== 0 || h.n !== 6) return null;
  const order = actionOrder(h);
  const vol = h.log.filter(a => a.street === 0 && (a.type === 'call' || a.type === 'raise' || a.type === 'bet'));
  if (vol.some(a => a.type !== 'raise')) return null; // limps / calls are outside the ladder
  const me = order.indexOf(h.toAct);
  if (vol.length === 0) return h.toAct === h.bbSeat ? null : { node: 'open', k: me };
  const k = order.indexOf(vol[0].seat);
  if (vol.length === 1) return me > k ? { node: 'n1', k, m: me } : null;
  const m = order.indexOf(vol[1].seat);
  if (m <= k || vol.slice(2).some((a, i) => a.seat !== (i % 2 === 0 ? vol[0].seat : vol[1].seat))) return null;
  const onlyTwo = h.folded.every((f, i) => f || i === vol[0].seat || i === vol[1].seat);
  if (!onlyTwo) return null;
  if (vol.length === 2 && me === k) return { node: 'n2', k, m };
  if (vol.length === 3 && me === m) return { node: 'n3', k, m };
  if (vol.length === 4 && me === k) return { node: 'n4', k, m };
  return null;
}

/** Copy of the GTO solver with each non-GTO bot's strategies replaced by its profile (node-locking). */
const lockCache = new Map<string, CashPreflopSolver>();
export function lockedSolver(h: Hand, ctx: CashCtx): CashPreflopSolver {
  const base = cashSolver(ctx.depth);
  const order = actionOrder(h);
  const profOf = order.map(seat => (seat === ctx.hero ? 'gto' : ctx.profiles[seat] ?? 'gto') as Profile);
  const key = `${base.depth}|${profOf.join(',')}`;
  let s = lockCache.get(key);
  if (s) return s;
  s = base.clone();
  const n = s.n;
  for (let i = 0; i < n; i++) {
    const p = profOf[i];
    if (p === 'gto') continue;
    if (i < n - 1) s.open[i] = profileOpen(p, s.open[i]);
    for (let k = 0; k < n; k++) for (let m = k + 1; m < n; m++) {
      if (m === i) {
        s.n1[k][m] = profile3(p, s.n1[k][m], 'n1', true);
        s.n3[k][m] = profile3(p, s.n3[k][m], 'n3', !s.t4AllIn[k][m]);
      }
      if (k === i) {
        s.n2[k][m] = profile3(p, s.n2[k][m], 'n2', !s.t3AllIn[k][m]);
        s.n4[k][m] = profileCall5(p, s.n4[k][m]);
      }
    }
  }
  lockCache.set(key, s);
  if (lockCache.size > 40) lockCache.delete(lockCache.keys().next().value!);
  return s;
}

const bbStr = (x: number) => `${Math.round(x * 10) / 10}bb`;

export interface NodeView { labels: string[]; keys: AdviceOption['key'][]; actions: Action[]; freqs: number[]; evs: number[]; layers: GridLayer[]; kind: Advice['kind']; note: string }

/**
 * `off`: tree index of the table's first seat (6 - n for a short-handed table solved with the 6-max tree);
 * `label`: prefix of the note ("Cash" by default).
 */
export function nodeView(s: CashPreflopSolver, sp: CashNode, h: Hand, hc: number, withEV: boolean, off = 0, label = 'Cash'): NodeView {
  const L = h.legal();
  const bb = h.bb;
  const to = (x: number) => Math.min(L.maxTo, Math.max(L.minTo, Math.round(x * bb)));
  const E = withEV ? s.evaluateCached() : null;
  const pos = h.positionNames();
  if (sp.node === 'open') {
    const o = s.open[sp.k];
    const ev = E ? s.ev0(E, sp.k, hc) : [0, 0];
    return {
      kind: 'rfi', note: `${label} ${s.depth}bb · mở đầu tiên (RFI)`,
      labels: ['Fold', `Raise ${bbStr(s.O[sp.k])}`], keys: ['fold', 'raise'],
      actions: [{ type: 'fold' }, { type: 'raise', to: to(s.O[sp.k]) }],
      freqs: [1 - o[hc], o[hc]], evs: ev,
      layers: [{ label: 'Raise', color: COLORS.raise, freq: o }],
    };
  }
  const { k, m } = sp;
  if (sp.node === 'n4') {
    const c = s.n4[k][m];
    const ev = E ? s.ev4(E, k, m, hc) : [0, 0];
    return {
      kind: 'vs5bet', note: `${label} ${s.depth}bb · đối mặt 5bet all-in`, labels: ['Fold', 'Call'], keys: ['fold', 'call'],
      actions: [{ type: 'fold' }, { type: 'call' }], freqs: [1 - c[hc], c[hc]], evs: ev,
      layers: [{ label: 'Call', color: COLORS.call, freq: c }],
    };
  }
  const strat: Strat3 = sp.node === 'n1' ? s.n1[k][m] : sp.node === 'n2' ? s.n2[k][m] : s.n3[k][m];
  const ev = E ? (sp.node === 'n1' ? s.ev1(E, k, m, hc) : sp.node === 'n2' ? s.ev2(E, k, m, hc) : s.ev3(E, k, m, hc)) : [0, 0, 0];
  const raiseTo = sp.node === 'n1' ? s.T[k][m] : sp.node === 'n2' ? s.Fr[k][m] : s.depth;
  const raiseAllowed = isFinite(ev[2]) && (sp.node === 'n1' || (sp.node === 'n2' ? !s.t3AllIn[k][m] : !s.t4AllIn[k][m])) && L.canRaise;
  const isAllIn = raiseTo >= s.depth || to(raiseTo) >= L.maxTo;
  const raiseName = sp.node === 'n1' ? '3bet' : sp.node === 'n2' ? '4bet' : '5bet';
  const villain = sp.node === 'n2' ? m : k;
  const labels = ['Fold', 'Call'];
  const keys: AdviceOption['key'][] = ['fold', 'call'];
  const actions: Action[] = [{ type: 'fold' }, { type: 'call' }];
  const freqs = [strat[0][hc], strat[1][hc]];
  const evs = [ev[0], ev[1]];
  if (raiseAllowed) {
    labels.push(isAllIn ? 'All-in' : `${raiseName} ${bbStr(raiseTo)}`);
    keys.push(isAllIn ? 'allin' : 'raise');
    actions.push({ type: 'raise', to: isAllIn ? L.maxTo : to(raiseTo) });
    freqs.push(strat[2][hc]);
    evs.push(ev[2]);
  } else freqs[1] += strat[2][hc];
  const kind: Advice['kind'] = sp.node === 'n1' ? 'vsOpen' : sp.node === 'n2' ? 'vs3bet' : 'vs4bet';
  const what = sp.node === 'n1' ? 'open' : sp.node === 'n2' ? '3bet' : '4bet';
  return {
    kind, note: `${label} ${s.depth}bb · đối mặt ${what} của ${pos[actionOrder(h)[villain - off]]}`, labels, keys, actions, freqs, evs,
    layers: [{ label: 'Call', color: COLORS.call, freq: strat[1] }, ...(raiseAllowed ? [{ label: isAllIn ? 'All-in' : raiseName, color: isAllIn ? COLORS.allin : COLORS.raise, freq: strat[2] }] : [])],
  };
}

export function snap(freqs: number[], evs: number[], gap = 0.05): number[] {
  let b = 0;
  for (let i = 1; i < evs.length; i++) if (evs[i] > evs[b]) b = i;
  const second = Math.max(...evs.filter((_, i) => i !== b), -Infinity);
  if (evs[b] - second > gap) return evs.map((_, i) => (i === b ? 1 : 0));
  const s = freqs.reduce((a, x) => a + x, 0) || 1;
  return freqs.map(f => f / s);
}

/**
 * Cash preflop advice. For bots (profile ≠ gto) frequencies come from the profile;
 * for the hero it is the GTO answer plus the best exploit against the bots' profiles.
 */
export function cashAdvice(h: Hand, seat: number, hc: number, ctx: CashCtx): Advice | null {
  const sp = cashSpot(h);
  if (!sp) return null;
  const isHero = seat === ctx.hero;
  const prof = isHero ? 'gto' : ctx.profiles[seat] ?? 'gto';
  // non-GTO profiles play their locked tables (the expert plays GTO here; it adapts in adviseClass)
  if (!isHero && prof !== 'gto' && prof !== 'expert') {
    const locked = lockedSolver(h, ctx);
    const v = nodeView(locked, sp, h, hc, false);
    if (prof === 'station' && sp.node === 'open' && v.freqs[1] < 0.5 && STRENGTH_PCT[hc] <= 0.4 && h.legal().toCall > 0) {
      // calling stations limp a wide range instead of folding (outside the solver tree)
      return {
        source: 'heuristic', kind: v.kind, handClass: hc, unit: 'bb', game: 'cash', note: `${PROFILE_INFO[prof].name}: limp`,
        options: [{ key: 'call', label: 'Limp', action: { type: 'call' }, freq: 1 }],
      };
    }
    const s = v.freqs.reduce((a, x) => a + x, 0) || 1;
    return {
      source: 'heuristic', kind: v.kind, handClass: hc, unit: 'bb', game: 'cash',
      note: `${PROFILE_INFO[prof].name}: tần suất theo kiểu bot`,
      options: v.labels.map((label, i) => ({ key: v.keys[i], label, action: v.actions[i], freq: v.freqs[i] / s })),
    };
  }
  const gto = cashSolver(ctx.depth);
  const v = nodeView(gto, sp, h, hc, true);
  const f = snap(v.freqs, v.evs);
  const adv: Advice = {
    source: 'solver', kind: v.kind, handClass: hc, unit: 'bb', game: 'cash', note: v.note + ' (mô hình đơn giản hoá)',
    options: v.labels.map((label, i) => ({ key: v.keys[i], label, action: v.actions[i], freq: f[i], ev: v.evs[i] })),
    layers: v.layers,
  };
  if (isHero && ctx.profiles.some((p, i) => i !== ctx.hero && p !== 'gto')) {
    const locked = lockedSolver(h, ctx);
    const lv = nodeView(locked, sp, h, hc, true);
    let best = 0;
    lv.evs.forEach((x, i) => { if (x > lv.evs[best]) best = i; });
    let gtoBest = 0;
    f.forEach((x, i) => { if (x > f[gtoBest]) gtoBest = i; });
    const gain = lv.evs[best] - lv.evs[gtoBest];
    adv.exploit = {
      label: lv.labels[best], key: lv.keys[best], gain,
      evs: lv.labels.map((l, i) => ({ label: l, ev: lv.evs[i] })),
      kind: 'preflop',
      optEvs: lv.labels.length === v.labels.length && lv.labels.every((l, i) => l === v.labels[i]) && lv.evs.every(Number.isFinite) ? lv.evs.slice() : undefined,
      note: gain > 0.05
        ? `Trước đội hình bàn này, ${lv.labels[best]} lời hơn nước GTO (${lv.labels[gtoBest]}) khoảng ${gain.toFixed(2)}bb.`
        : 'Nước GTO cũng là nước tốt nhất trước đội hình bàn này.',
    };
  }
  return adv;
}
