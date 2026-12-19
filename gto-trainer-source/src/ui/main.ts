import './style.css';
import { cardHTML, fmtChips, amountHTML as sharedAmountHTML, posTokenHTML } from './shared';
import { loadWallet, type CashPort } from '../net/wallet';
import { initPvp, pvpMainHTML, pvpSideHTML, pvpClick, pvpKey, pvpAfterRender, pvpBadge, pvpLinkCode } from './pvp';
import { type Card, rankOf, suitOf, RANKS, SUIT_SYMBOLS, makeRng } from '../engine/cards';
import { Hand, STREET_NAMES, type Action } from '../engine/game';
import { CATEGORY_NAMES_VI, categoryOf } from '../engine/evaluator';
import { Tournament, PAYOUTS, PRIZE_POOL, LEVELS } from '../engine/tournament';
import { advise, sampleAction, regimeOf, type Advice, type GridLayer } from '../bot/advisor';
import { prepareHand, deviceSpeed, knownDeviceSpeed, resetDeviceSpeed } from '../gto/solverClient';
import { HandModel, setTreeMode, setFlopMode, FULL_TREE_MAX_BENCH_MS, type TreeMode, type FlopMode } from '../bot/handModel';
import { CashTable, CASH_BB, hudLine, allInAdjustedNet, emptyHud, type HudStats } from '../engine/cash';
import { profilePostflop, PROFILE_INFO, type Profile } from '../bot/profiles';
import { botHandAt, completeOptions } from '../bot/botHand';
import { pickTourProfiles, revealLine, seatProfile } from '../bot/tourProfiles';
import { expertObserve, expertView, newExpertState, reviveExpertState, type ExpertState } from '../bot/expert';
import { simulateCash } from '../sim/cashSim';
import type { AdvisorCtx } from '../bot/advisor';
import { gradeDecision, updateStats, GRADE_TEXT, type Feedback, type SessionStats } from '../trainer/trainer';
import { explainDecision, EXPLAIN_FAQ, type ExplainInput, type Outcome } from '../trainer/explain';
import { exploitLesson, PROFILE_SHORT } from '../trainer/exploitLesson';
import { escapeHTML } from './shared';
import { className, classOf } from '../gto/handclass';
import { icm } from '../gto/icm';
import {
  storeFeedback, adviceFromStored, loadHistory, saveHand, loadStats, addToStats, clearAll, CATEGORIES,
  loadDrillConfig, saveDrillConfig, replayRecord, holeIndex, isCashCategory,
  loadCashSession, saveCashSession, loadCashConfig, saveCashConfig, loadSettings, saveSettings, type Settings, type CashConfig, type HandRecord, type StatsByCat, type StoredFeedback, type DrillConfig,
  loadMttRecent, clearMttRecent, type MttHandRecord,
} from '../trainer/records';
import { MttSession, recordMttHand } from '../trainer/mttSession';
import { mttLevelAt, type MttEvent } from '../engine/mtt';

type Mode = 'tour' | 'mtt' | 'cash' | 'drill' | 'review' | 'pvp';
type DrillKind = 'pf-open' | 'pf-call' | 'pre-open' | 'pre-vsraise' | 'cash-rfi' | 'cash-vsopen' | 'cash-vs3bet' | 'cash-bvb';

const BOT_NAMES = ['Akira', 'Mei', 'Sora', 'Ren', 'Yuki'];
const SLOTS = [
  { x: 50, y: 86 }, { x: 13, y: 67 }, { x: 14, y: 26 }, { x: 50, y: 8 }, { x: 86, y: 26 }, { x: 87, y: 67 },
];
const DRILL_SLOTS: Record<number, number[]> = { 2: [0, 3], 3: [0, 2, 4], 4: [0, 1, 3, 5], 5: [0, 1, 2, 4, 5], 6: [0, 1, 2, 3, 4, 5] };

const rng = makeRng();
const KEY_TOUR_KIND = 'gtoft.v1.tourKind';
function loadTourKind(): 'ft' | 'mtt' { try { return localStorage.getItem(KEY_TOUR_KIND) === 'mtt' ? 'mtt' : 'ft'; } catch { return 'ft'; } }
function setTourKind(k: 'ft' | 'mtt') { S.tourKind = k; try { localStorage.setItem(KEY_TOUR_KIND, k); } catch { /* ignore */ } }

const S = {
  mode: 'tour' as Mode,
  t: null as Tournament | null,
  /** tournament bot types by player id (hidden until the tournament ends) */
  tourProfiles: [] as Profile[],
  /** expert bots' states (gear, reads on every opponent) by `${mode}:${name}` */
  experts: {} as Record<string, ExpertState>,
  hand: null as Hand | null,
  names: [] as string[], // by hand seat
  slots: [] as number[], // slot per hand seat
  ghosts: [] as { slot: number; name: string; text: string; empty?: boolean }[],
  heroSeat: 0,
  waitingHero: false,
  raiseTo: 0,
  set: loadSettings() as Settings,
  settingsOpen: false,
  sizingOpen: false,
  seenCards: new Set<string>(),
  seenActs: new Set<string>(),
  collect: null as number[] | null,
  dealKey: '',
  autoTimer: 0 as unknown as ReturnType<typeof setTimeout>,
  fast: false,
  advice: null as Advice | null, // precomputed for hero's current decision
  showHint: false,
  lastFeedback: null as Feedback | null,
  /** the hand `lastFeedback` was graded in (its result explains why a grade and a result can disagree) */
  fbHand: null as Hand | null,
  faqOpen: false,
  history: [] as Feedback[],
  stats: { graded: 0, good: 0, mistakes: 0, evLoss: 0 } as SessionStats,
  statsBB: { graded: 0, good: 0, mistakes: 0, evLoss: 0 } as SessionStats,
  handOver: false,
  resultText: '',
  modal: null as null | { title: string; big: string; text: string },
  drillAnswered: false,
  timer: 0 as unknown as ReturnType<typeof setTimeout>,
  showLog: false,
  solving: false,
  model: null as HandModel | null,
  rec: null as HandRecord | null,
  histList: loadHistory() as HandRecord[],
  /** the 10 most recent MTT hero hands (separate from histList) */
  mttList: loadMttRecent() as MttHandRecord[],
  allStats: loadStats() as StatsByCat,
  reviewId: null as number | null,
  /** true when reviewId refers to an entry of mttList instead of histList */
  reviewMtt: false,
  reviewStep: 0,
  reviewReveal: true,
  drillCfg: loadDrillConfig() as DrillConfig,
  drillMsg: '',
  viewBB: null as number | null,
  saved: {} as Partial<Record<'tour' | 'mtt' | 'cash', Record<string, unknown>>>,
  cash: null as null | { table: CashTable; depth: number; net: number[]; ev: number[] },
  cashCfg: loadCashConfig() as CashConfig,
  cashSetup: false,
  simText: '',
  drillKind: '' as DrillKind | '',
  /** which tournament the Giải đấu tab opens: the final table or the 100-player MTT */
  tourKind: loadTourKind(),
  /** the 100-player tournament (null = none started / restored yet) */
  mtt: null as MttSession | null,
  /** MTT: the hero asked for the next hand but the table can't deal yet (hand-for-hand, rebalance) */
  mttWait: false,
  /** MTT: active (visible, in-mode) ms of the hero hand in progress */
  mttHandMs: 0,
  /** MTT: the "Sảnh giải" sheet and its tab */
  mttLobby: null as null | 'rank' | 'pay' | 'blinds',
  /** MTT: result / standings modal */
  mttResult: false,
  /** MTT: fast-forward after the hero is out */
  mttFF: null as null | { alive0: number; alive: number },
  /** MTT: latest bust at another table (one quiet line) */
  mttTicker: '',
  /** MTT: graded decisions of this tournament (kept apart from the final table's list) */
  mttHistory: [] as Feedback[],
  mttSavedAt: 0,
};

const app = document.getElementById('app')!;
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => app.querySelector(sel) as T | null;

// ---------------- helpers ----------------
function bbFmt(chips: number, bb = S.viewBB ?? S.hand?.bb ?? 2000): string {
  return fmtChips(chips, bb, S.set.unit);
}
function money(x: number) { return '$' + x.toFixed(2); }
/** Cards dealt for the first time in this hand get a short deal-in animation. */
function dealCls(c: Card): string {
  if (!S.dealKey || S.mode === 'review') return '';
  const k = S.dealKey + ':' + c;
  if (S.seenCards.has(k)) return '';
  S.seenCards.add(k);
  return 'deal';
}
const payoutsNow = () => PAYOUTS;
const isPlay = () => S.mode === 'tour' || S.mode === 'mtt' || S.mode === 'cash';
const isCashDrill = () => S.mode === 'drill' && S.drillKind.startsWith('cash');
/** Advisor context for the current mode (cash adds the solver depth and each seat's profile). */
function ctxNow(): AdvisorCtx {
  if (S.mode === 'cash' && S.cash) {
    return { payouts: [1], rng, cash: { depth: S.cash.depth, profiles: S.cash.table.seats.map(x => x.profile as Profile), hero: S.heroSeat, exploit: S.set.exploit !== 'off' }, expert: expertHook };
  }
  if (isCashDrill()) return { payouts: [1], rng, cash: { depth: S.drillCfg.cashDepth, profiles: S.names.map(() => 'gto' as Profile), hero: S.heroSeat } };
  // tournament: bots play their (hidden) types; the hero's trainer stays GTO
  if (S.mode === 'tour' && S.t) return { payouts: payoutsNow(), rng, profiles: S.t.seatMap.map(i => S.tourProfiles[i] ?? 'gto'), hero: S.heroSeat, expert: expertHook };
  // 100-player MTT: field ICM (stacks at the other tables, frozen at the deal) + the tournament's remaining payouts
  if (S.mode === 'mtt' && S.mtt?.cur) return S.mtt.advisorCtx(rng, expertHook);
  return { payouts: payoutsNow(), rng };
}
/** The expert bot's state for a hand seat (null if that seat is not an expert bot in cash / the tournament). */
function expertState(seat: number): ExpertState | null {
  if (seat === S.heroSeat) return null;
  if (S.mode === 'mtt') return S.mtt ? S.mtt.expertState(seat) : null; // kept by player id across table moves
  let prof: Profile | undefined;
  if (S.mode === 'cash' && S.cash) prof = S.cash.table.seats[seat]?.profile as Profile;
  else if (S.mode === 'tour' && S.t) prof = S.tourProfiles[S.t.seatMap[seat]];
  if (prof !== 'expert' || !S.names[seat]) return null;
  return (S.experts[`${S.mode}:${S.names[seat]}`] ??= newExpertState(rng));
}
function expertHook(h: Hand, seat: number) {
  if (S.mode === 'mtt') return S.mtt ? S.mtt.expertView(h, seat) : null;
  const st = expertState(seat);
  return st ? expertView(st, h, seat, S.names, S.mode === 'tour' ? payoutsNow() : undefined) : null;
}
/** After a hand: every expert bot learns from it (actions and shown cards only). */
function expertsLearn(h: Hand) {
  for (let seat = 0; seat < h.n; seat++) { const st = expertState(seat); if (st) expertObserve(st, h, seat, S.names, rng); }
}
/** Drop the expert states of one mode (a new tournament / cash session starts fresh reads). */
function resetExperts(mode: 'cash' | 'tour') { for (const k of Object.keys(S.experts)) if (k.startsWith(mode + ':')) delete S.experts[k]; }
/**
 * Context for the hand model and the hero's advice: in a tournament the bots' types stay hidden, so ranges
 * and solves model every player as GTO (bots still bend their own actions through ctxNow()).
 */
function modelCtx(): AdvisorCtx {
  // expert bots' gear and reads are private too: the model sees them as their neutral (GTO-like) selves
  const c = { ...ctxNow(), expert: undefined };
  return c.profiles ? { ...c, profiles: undefined, hero: undefined } : c;
}
const unitOf = (a: { unit?: string } | null | undefined) => (a?.unit === 'bb' ? 'bb' : '$');
function fmtEV(x: number, unit: string) { return unit === 'bb' ? `${x >= 0 ? '' : '-'}${Math.abs(x).toFixed(2)}bb` : money(x * PRIZE_POOL); }
function fmtLoss(x: number, unit: string) { return unit === 'bb' ? `${x.toFixed(2)}bb` : money(x); }

/** The seat's latest action on the current street (null if none / only blind posts). */
interface SeatAction { kind: 'check' | 'call' | 'bet' | 'raise' | 'allin' | 'fold'; to: number; logIdx: number }
function lastAction(h: Hand, seat: number): SeatAction | null {
  for (let i = h.log.length - 1; i >= 0; i--) {
    const a = h.log[i];
    if (a.seat !== seat) continue;
    if (a.type === 'fold') return { kind: 'fold', to: 0, logIdx: i };
    if (a.street !== h.street && !h.finished) return h.allIn[seat] ? { kind: 'allin', to: 0, logIdx: i } : null;
    if (a.type === 'post-sb' || a.type === 'post-bb' || a.type === 'post-ante') return null;
    if (a.allIn && a.type !== 'check') return { kind: 'allin', to: a.to, logIdx: i };
    return { kind: a.type as SeatAction['kind'], to: a.to, logIdx: i };
  }
  return null;
}

/** Position token colour class (BTN is marked by the dealer chip instead). */
function posToken(name: string): string {
  return posTokenHTML(name, S.set.posColor);
}

/** Where each seat's bet chip sits on the felt (between the seat and the pot, clear of cards and labels). */
// slots: 0 = you (bottom), 1 = left-bottom, 2 = left-top, 3 = top, 4 = right-top, 5 = right-bottom
const CHIP_POS = [{ x: 50, y: 68 }, { x: 34, y: 62 }, { x: 39, y: 35 }, { x: 50, y: 25 }, { x: 61, y: 35 }, { x: 66, y: 62 }];
/** Dealer chip: on the felt beside its seat, toward the table centre. */
const DEALER_POS = [{ x: 70, y: 78 }, { x: 26, y: 55 }, { x: 31, y: 24 }, { x: 69, y: 11 }, { x: 69, y: 24 }, { x: 74, y: 55 }];

/** Amount with a smaller unit: "14" + "bb". */
function amountHTML(chips: number): string {
  return sharedAmountHTML(chips, S.viewBB ?? S.hand?.bb ?? 2000, S.set.unit);
}

// ---------------- tournament flow ----------------
function newTournament() {
  S.lastFeedback = null;
  clearTimeout(S.timer);
  S.mode = 'tour';
  S.modal = null;
  S.t = new Tournament({ names: ['Bạn', ...BOT_NAMES], rng, handsPerLevel: 10 });
  S.tourProfiles = pickTourProfiles(S.t.players.length, S.set.tourBots ?? 'random', rng);
  resetExperts('tour');
  nextHand();
}

function newDealKey() { S.dealKey = String(Date.now() + Math.random()); S.seenCards.clear(); S.seenActs.clear(); S.collect = null; }

function nextHand() {
  clearTimeout(S.autoTimer);
  newDealKey();
  if (S.mode === 'cash') nextCashHand();
  else if (S.mode === 'mtt') { if (!mttDeal()) return; }
  else {
    const t = S.t!;
    if (t.isOver()) return endTournament();
    S.hand = t.startHand();
    S.heroSeat = t.seatMap.indexOf(0);
    S.names = t.seatMap.map(i => t.players[i].name);
    S.slots = t.seatMap.slice();
    S.ghosts = t.players.filter(p => p.place !== null).map(p => ({ slot: p.id, name: p.name, text: `Hạng ${p.place}` }));
  }
  S.handOver = false;
  S.resultText = '';
  S.advice = null; S.showHint = false;
  const h = S.hand!;
  S.model?.dispose();
  S.model = new HandModel(h, modelCtx());
  const isCash = S.mode === 'cash';
  const mcur = S.mode === 'mtt' ? S.mtt?.cur ?? null : null;
  S.rec = {
    id: Date.now(), ts: Date.now(), game: isCash ? 'cash' : 'tour',
    handNo: isCash ? S.cash!.table.handNo + 1 : mcur ? S.mtt!.heroHands + 1 : S.t!.handNo + 1,
    level: isCash ? 0 : mcur ? mcur.ctx.level : S.t!.level + 1, sb: h.sb, bb: h.bb, ante: h.ante,
    stacks: h.startStacks.slice(), button: h.button, deck: h.deckOrder.slice(), actions: [], names: S.names.slice(),
    slots: S.slots.slice(), ghosts: S.ghosts.map(g => ({ ...g })), heroSeat: S.heroSeat, heroNet: 0, resultText: '', feedback: [],
  };
  if (isCash) { render(); step(); return; }
  S.solving = true;
  render();
  prepareHand(h, mcur ? mcur.payouts : payoutsNow(), mcur ? mcur.field : undefined).then(() => {
    if (S.hand !== h) return;
    S.solving = false;
    step();
  });
}

async function getAdvice(h: Hand, seat: number): Promise<Advice> {
  const m = isPlay() ? S.model : null;
  let a: Advice | null = null;
  if (m && m.h === h) {
    try { a = await m.advise(seat); } catch (e) { console.error(e); }
    // hero: how often the real hand wins vs the opponent's range, for the explanation
    if (a && seat === S.heroSeat && h.street > 0) {
      try { const e = m.heroEquity(seat); if (e !== null) a = { ...a, equity: e }; } catch (e) { console.error(e); }
      // best response vs the bot locked to its profile (cash, heads-up, solved spot)
      if (S.mode === 'cash' && S.set.exploit !== 'off') {
        try {
          const x = await m.exploitFor(seat, a);
          // equity vs the bot's range at this very node (as GTO would have it) is more precise than the
          // street-start range; the lesson shows it next to the equity vs the range the bot really has
          if (x) a = { ...a, exploit: x, ...(x.eqGto !== undefined ? { equity: x.eqGto } : {}) };
        } catch (e) { console.error(e); }
      }
    }
  }
  if (!a) a = advise(h, seat, seat === S.heroSeat ? modelCtx() : ctxNow());
  // cash and tournament bots bend postflop play toward their profile
  if (isPlay() && seat !== S.heroSeat && h.street > 0) {
    const prof = seatProfile(ctxNow(), seat);
    // GTO bots: only the river value guard (no fold / check-back / flat with the top of the range)
    if (prof !== 'gto' || h.street === 3) a = profilePostflop(completeOptions(a, h, seat, prof), prof, await botHandAt(h, seat, rng, m), prof === 'expert' ? expertHook(h, seat) : null);
  }
  // hero postflop in cash: rule-based exploit note against the non-GTO opponents still in the pot
  if (S.mode === 'cash' && S.cash && seat === S.heroSeat && h.street > 0 && !a.exploit) {
    const opp = S.cash.table.seats.map((x, i) => ({ x, i })).filter(o => o.i !== seat && !h.folded[o.i] && o.x.profile !== 'gto');
    if (opp.length) {
      a = { ...a, exploit: { label: '', key: '', gain: 0, evs: [], kind: 'rule', note: '(ước lượng) ' + opp.map(o => `Trước ${o.x.name} [${PROFILE_INFO[o.x.profile as Profile].short}]: ${PROFILE_INFO[o.x.profile as Profile].exploit}`).join(' ') } };
    }
  }
  return a;
}

function step() {
  const h = S.hand!;
  clearTimeout(S.timer);
  if (h.finished) return onHandEnd();
  const m = isPlay() ? S.model : null;
  if (m && m.h === h && m.needsPrepare()) {
    S.solving = true;
    S.waitingHero = false;
    render();
    m.prepare().catch(e => console.error(e)).then(() => {
      if (S.hand !== h) return;
      S.solving = false;
      step();
    });
    return;
  }
  if (h.toAct === S.heroSeat) {
    if (!S.waitingHero && S.set.vibrate && isPlay()) { try { navigator.vibrate?.(25); } catch { /* unsupported */ } }
    S.waitingHero = true;
    S.sizingOpen = false;
    S.advice = null;
    const L = h.legal();
    S.raiseTo = defaultRaise(h);
    if (!L.canRaise) S.raiseTo = 0;
    render();
    // precompute advice (solver may take a moment)
    const logLen = h.log.length;
    S.timer = setTimeout(async () => {
      const a = await getAdvice(h, S.heroSeat);
      if (S.hand !== h || !S.waitingHero || h.log.length !== logLen) return;
      S.advice = a;
      // solver spot: start the size picker on the tree size closest to the default
      if (a.source === 'solver' && a.kind === 'postflop' && S.raiseTo === defaultRaise(h)) {
        const tos = a.options.filter(o => (o.key === 'bet' || o.key === 'raise') && o.action.to).map(o => o.action.to!);
        if (tos.length) S.raiseTo = tos.reduce((b, t) => (Math.abs(t - S.raiseTo) < Math.abs(b - S.raiseTo) ? t : b));
      }
      render();
    }, 30);
    return;
  }
  S.waitingHero = false;
  render();
  const heroOut = h.folded[S.heroSeat] && S.set.ffFold;
  const delay = heroOut ? 120 : S.set.speed === 'fast' ? 220 : S.set.speed === 'slow' ? 1100 : 650;
  S.timer = setTimeout(botAct, delay);
}

async function botAct() {
  const h = S.hand!;
  if (h.finished) return step();
  const seat = h.toAct;
  const adv = await getAdvice(h, seat);
  if (S.hand !== h || h.toAct !== seat) return;
  const act = sampleAction(adv, rng).action;
  if (S.model && S.model.h === h) await S.model.observe(seat, act).catch(e => console.error(e));
  if (S.hand !== h || h.toAct !== seat) return;
  actThen(h, act, step);
}

/** Apply an action; if it closes a street with chips out, slide them into the pot first. */
function actThen(h: Hand, a: Action, then: () => void) {
  const before = h.streetBet.slice(), street = h.street;
  h.act(a);
  const closed = h.finished || h.street !== street;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const fast = h.folded[S.heroSeat] && S.set.ffFold;
  if (closed && before.some(x => x > 0) && S.set.actionFx && !reduced && !fast) {
    S.collect = before;
    render();
    setTimeout(() => { if (S.hand === h) { S.collect = null; then(); } }, 300);
  } else then();
}

function heroAct(a: Action) {
  const h = S.hand!;
  if (!S.waitingHero) return;
  if ((S.set.trainer && isPlay()) || S.mode === 'drill') {
    const adv = S.advice ?? advise(h, S.heroSeat, ctxNow());
    const handNo = S.mode === 'tour' ? (S.t!.handNo + 1) : S.mode === 'mtt' && S.mtt ? S.mtt.heroHands + 1 : S.mode === 'cash' && S.cash ? S.cash.table.handNo + 1 : S.history.length + 1;
    const fb = gradeDecision(h, S.heroSeat, a, adv, handNo, S.mode === 'cash' && S.set.exploit === 'grade' ? 'exploit' : 'gto');
    S.lastFeedback = fb;
    S.fbHand = h;
    if (S.mode === 'mtt' && S.mtt) {
      // 100-player MTT: graded for this tournament only, never in the all-time stats
      S.mttHistory.unshift(fb);
      if (S.mttHistory.length > 60) S.mttHistory.pop();
      if (unitOf(adv) === 'bb') S.mtt.statsBB = updateStats(S.mtt.statsBB, fb); else S.mtt.stats = updateStats(S.mtt.stats, fb);
    } else {
      S.history.unshift(fb);
      if (S.history.length > 60) S.history.pop();
      if (unitOf(adv) === 'bb') S.statsBB = updateStats(S.statsBB, fb); else S.stats = updateStats(S.stats, fb);
      S.allStats = addToStats(S.allStats, fb);
    }
    if (isPlay() && S.rec) S.rec.feedback.push(storeFeedback(fb, decisionsOf(h).length));
  }
  S.waitingHero = false;
  S.showHint = false;
  S.advice = null;
  if (S.mode === 'drill') {
    S.drillAnswered = true;
    revealDrill(a);
    render();
    return;
  }
  const m = S.model && S.model.h === h ? S.model : null;
  (m ? m.observe(S.heroSeat, a).catch(e => console.error(e)) : Promise.resolve()).then(() => {
    if (S.hand !== h) return;
    actThen(h, a, step);
  });
}

function onHandEnd() {
  const h = S.hand!;
  S.waitingHero = false;
  S.handOver = true;
  const r = h.result!;
  const parts: string[] = [];
  r.pots.forEach((p, i) => {
    const who = p.winners.map(w => S.names[w]).join(' & ');
    const sc = r.scores[p.winners[0]];
    const how = sc !== null && r.shown.filter(Boolean).length > 1 ? ` (${CATEGORY_NAMES_VI[categoryOf(sc)]})` : '';
    const label = r.pots.length > 1 ? (i === 0 ? 'Main pot' : `Side pot ${i}`) + ': ' : '';
    parts.push(`${label}${who} thắng ${bbFmt(p.amount)}${how}`);
  });
  S.resultText = parts.join(' · ');
  if (S.mode !== 'mtt') expertsLearn(h); // MTT: the session's experts learn in finishHeroHand
  if (S.mode === 'mtt' && S.mtt?.cur) mttHandEnd(h);
  else if (S.mode === 'tour') {
    const busted = S.t!.finishHand();
    if (busted.length) S.resultText += ' · Loại: ' + busted.map(b => `${b.name} (hạng ${b.place})`).join(', ');
    if (S.rec) {
      S.rec.actions = decisionsOf(h);
      S.rec.heroNet = r.net[S.heroSeat];
      S.rec.resultText = S.resultText;
      S.histList = saveHand(S.rec);
    }
  } else if (S.mode === 'cash' && S.cash) {
    const c = S.cash;
    const evNet = allInAdjustedNet(h, S.heroSeat, rng);
    c.table.finishHand();
    const prevNet = c.net.length ? c.net[c.net.length - 1] : 0, prevEv = c.ev.length ? c.ev[c.ev.length - 1] : 0;
    c.net.push(prevNet + r.net[S.heroSeat] / CASH_BB);
    c.ev.push(prevEv + evNet / CASH_BB);
    if (S.rec) {
      S.rec.actions = decisionsOf(h);
      S.rec.heroNet = r.net[S.heroSeat];
      S.rec.resultText = S.resultText;
      S.histList = saveHand(S.rec);
    }
    persistCash();
  }
  render();
  if (S.set.autoNext > 0 && isPlay() && !(S.mode === 'tour' && S.t?.isOver()) && !(S.mode === 'mtt' && (!S.mtt || S.mtt.heroDone() || S.mtt.heroResolving()))) {
    clearTimeout(S.autoTimer);
    const mode = S.mode;
    S.autoTimer = setTimeout(() => { if (S.hand === h && S.handOver && S.mode === mode && !S.settingsOpen) nextHand(); }, S.set.autoNext * 1000);
  }
}

/** The voluntary actions of a hand (posts excluded), in order. */
function decisionsOf(h: Hand): HandRecord['actions'] {
  return h.log.filter(e => e.type !== 'post-sb' && e.type !== 'post-bb' && e.type !== 'post-ante')
    .map(e => (e.type === 'bet' || e.type === 'raise' ? { seat: e.seat, type: e.type, to: e.to } : { seat: e.seat, type: e.type }));
}

// ---------------- switching modes (pause / resume tournament & cash) ----------------
const PLAY_KEYS = ['hand', 'names', 'slots', 'ghosts', 'heroSeat', 'handOver', 'resultText', 'model', 'rec', 'lastFeedback', 'fbHand'] as const;
function leavePlay() {
  if (!isPlay()) return;
  clearTimeout(S.timer);
  const o: Record<string, unknown> = {};
  for (const k of PLAY_KEYS) o[k] = (S as Record<string, unknown>)[k];
  S.saved[S.mode as 'tour' | 'mtt' | 'cash'] = o;
  if (S.mode === 'mtt') { S.mttLobby = null; S.mtt?.save(); } // the MTT clock stops while away
  S.waitingHero = false;
  S.solving = false;
  S.model = null; // parked with the mode (the next mode's hand must not dispose it)
}
function resumePlay(mode: 'tour' | 'mtt' | 'cash'): boolean {
  const o = S.saved[mode];
  if (!o) return false;
  for (const k of PLAY_KEYS) (S as Record<string, unknown>)[k] = o[k];
  delete S.saved[mode];
  S.mode = mode;
  S.modal = null;
  S.advice = null; S.showHint = false;
  if (mode === 'mtt' && (!S.hand || !S.mtt?.cur)) { if (S.mttWait) nextHand(); else render(); }
  else if (S.handOver) render(); else step();
  return true;
}
function enterTour() {
  if (S.mode === 'tour' || S.mode === 'mtt') return;
  if (S.tourKind === 'mtt') { enterMtt(); return; }
  enterFinalTable();
}
function enterFinalTable() {
  if (S.mode === 'tour') return;
  leavePlay();
  setTourKind('ft');
  if (!S.t || S.t.isOver() || !resumePlay('tour')) { delete S.saved.tour; newTournament(); }
}
function enterCash() {
  if (S.mode === 'cash' && !S.cashSetup) return;
  leavePlay();
  S.modal = null;
  if (S.cash && resumePlay('cash')) return;
  if (!S.cash) {
    const saved = loadCashSession();
    if (saved) { S.lastFeedback = null; restoreCash(saved); nextHand(); return; }
  }
  S.mode = 'cash';
  S.cashSetup = true;
  S.hand = null;
  render();
}
function enterDrill() { leavePlay(); newDrill(); }
function enterPvp() { leavePlay(); S.mode = 'pvp'; S.modal = null; render(); }
function enterReview() { leavePlay(); S.mode = 'review'; S.modal = null; S.histList = loadHistory(); S.mttList = loadMttRecent(); S.reviewMtt = false; render(); }

// ---------------- cash game ----------------
function resolveProfiles(cfg: CashConfig): Profile[] {
  const pool: Profile[] = ['gto', 'nit', 'station', 'maniac', 'expert'];
  return ['gto', ...cfg.profiles.map(p => (p === 'random' ? pool[Math.floor(rng() * pool.length)] : p) as Profile)];
}
function startCash() {
  delete S.saved.cash;
  S.lastFeedback = null;
  S.model?.dispose();
  S.model = null;
  const profiles = resolveProfiles(S.cashCfg);
  const table = new CashTable({ names: ['Bạn', ...BOT_NAMES], profiles, depthBB: S.cashCfg.depth, rng });
  S.cash = { table, depth: S.cashCfg.depth, net: [], ev: [] };
  resetExperts('cash');
  S.cashSetup = false;
  S.mode = 'cash';
  S.simText = '';
  persistCash();
  nextHand();
}
function persistCash() {
  const c = S.cash;
  if (!c) return;
  saveCashSession({
    depth: c.depth, button: c.table.button, handNo: c.table.handNo, net: c.net.slice(-2000), ev: c.ev.slice(-2000), inbox: c.table.inbox || undefined,
    seats: c.table.seats.map(x => ({ name: x.name, isHero: x.isHero, profile: x.profile, stack: x.stack, buyIn: x.buyIn, hud: { ...x.hud } })),
    expert: Object.fromEntries(Object.entries(S.experts).filter(([k]) => k.startsWith('cash:'))),
  });
}
function restoreCash(sv: NonNullable<ReturnType<typeof loadCashSession>>) {
  const table = new CashTable({ names: sv.seats.map(x => x.name), profiles: sv.seats.map(x => x.profile), depthBB: sv.depth, rng });
  sv.seats.forEach((x, i) => { Object.assign(table.seats[i], { stack: x.stack, buyIn: x.buyIn, hud: { ...emptyHud(), ...x.hud } as HudStats }); });
  table.button = sv.button;
  table.handNo = sv.handNo;
  table.inbox = sv.inbox ?? 0;
  S.cash = { table, depth: sv.depth, net: sv.net ?? [], ev: sv.ev ?? [] };
  resetExperts('cash');
  for (const [k, v] of Object.entries(sv.expert ?? {})) if (k.startsWith('cash:')) S.experts[k] = reviveExpertState(v, rng);
  S.mode = 'cash';
  S.cashSetup = false;
}
// ---------------- chips carried to the friends table (shared wallet) ----------------
/** A Cash hand is on the table (live, or parked while another tab is open): the hero stack can't be touched. */
function cashHandRunning(): boolean {
  if (!S.cash) return false;
  const o = S.mode === 'cash' && !S.cashSetup ? { hand: S.hand, handOver: S.handOver } : (S.saved.cash as { hand?: Hand | null; handOver?: boolean } | undefined);
  return !!o && !!o.hand && !o.handOver;
}
function heroCash(): { seat: { stack: number; buyIn: number }; depth: number; save(): void; flush(): void } | null {
  if (S.cash) {
    const t = S.cash.table, seat = t.seats.find(x => x.isHero);
    return seat ? { seat, depth: S.cash.depth, save: persistCash, flush: () => { seat.stack += t.inbox; t.inbox = 0; } } : null;
  }
  const sv = loadCashSession(), seat = sv?.seats.find(x => x.isHero);
  return sv && seat ? { seat, depth: sv.depth, save: () => saveCashSession(sv), flush: () => { seat.stack += sv.inbox ?? 0; sv.inbox = undefined; } } : null;
}
const cashPort: CashPort = {
  balance() {
    const h = heroCash();
    if (!h) return null;
    const inbox = S.cash ? S.cash.table.inbox : loadCashSession()?.inbox ?? 0;
    return { stack: h.seat.stack + inbox, depth: h.depth * CASH_BB, busy: cashHandRunning() };
  },
  take(chips) {
    const h = heroCash();
    if (!h || cashHandRunning()) return false;
    h.flush();
    if (!Number.isSafeInteger(chips) || chips <= 0 || chips > h.seat.stack) return false;
    h.seat.stack -= chips;
    h.seat.buyIn -= chips; // not a loss: the chips are only away from this table
    h.save();
    return true;
  },
  settle(last, invested) {
    const h = heroCash();
    if (!h) return;
    h.seat.buyIn += invested; // what went out (and any top-ups) is now bought in for good
    if (S.cash && cashHandRunning()) S.cash.table.inbox += last;
    else h.seat.stack += last;
    h.save();
  },
};

function nextCashHand() {
  const c = S.cash!;
  S.hand = c.table.startHand();
  S.heroSeat = 0;
  S.names = c.table.seats.map(x => x.name);
  S.slots = [0, 1, 2, 3, 4, 5];
  S.ghosts = [];
}

function endTournament() {
  const t = S.t!;
  const me = t.players[0];
  const place = me.place ?? 1;
  S.modal = {
    title: place === 1 ? 'Vô địch!' : `Bạn về hạng ${place}`,
    big: money(t.prizeFor(place)),
    text: `Sau ${t.handNo} ván. Trainer: ${S.stats.graded} quyết định được chấm, ${S.stats.mistakes} lỗi, tổng EV mất ${money(S.stats.evLoss)}.`
      + `<br><br><b>Kiểu của các bot:</b> ${revealLine(t.players.map(p => p.name), S.tourProfiles, p => PROFILE_INFO[p].name)}`,
  };
  render();
}

// ---------------- 100-player tournament (MTT) ----------------
/** 1250 → "1.25K", 100000 → "100K", 2500000 → "2.5M" */
function fmtKM(x: number): string {
  const f = (v: number) => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  if (x >= 1e6) return f(x / 1e6) + 'M';
  if (x >= 1000) return f(x / 1000) + 'K';
  return String(Math.round(x));
}
function mmss(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
const placeText = (place: number, tie: number) => (tie > 1 ? `${place}–${place + tie - 1}` : String(place));

/** Short-lived notices over the page (outside #app, so re-renders don't drop them). */
function toast(text: string, kind: '' | 'good' | 'warn' | 'big' = '') {
  let box = document.getElementById('toasts');
  if (!box) { box = document.createElement('div'); box.id = 'toasts'; box.setAttribute('aria-live', 'polite'); document.body.appendChild(box); }
  while (box.children.length >= 3) box.firstElementChild!.remove();
  const el = document.createElement('div');
  el.className = `mtoast ${kind}`;
  el.innerHTML = text;
  box.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 400); }, kind === 'big' ? 5500 : 3800);
}

/** Deal the hero's next MTT hand; false (and a waiting screen) when the table can't deal yet. */
function mttDeal(): boolean {
  const sess = S.mtt!;
  if (sess.heroDone() || sess.mtt.isOver()) { S.mttWait = false; S.mttResult = true; render(); return false; }
  if (!sess.canStartHeroHand()) { S.mttWait = true; render(); return false; }
  S.mttWait = false;
  const cur = sess.startHeroHand();
  S.hand = cur.hand;
  S.heroSeat = cur.heroSeat;
  S.names = cur.names.slice();
  S.slots = cur.slots.slice();
  S.ghosts = cur.emptySlots.map(slot => ({ slot, name: 'Trống', text: '', empty: true }));
  S.mttHandMs = 0;
  return true;
}

/** The hero's MTT hand is over: apply it to the tournament, store it in the 10-hand ring, save the session. */
function mttHandEnd(h: Hand) {
  const sess = S.mtt!;
  const cur = sess.cur!;
  const out = cur.seatMap.filter((_, seat) => h.stacks[seat] === 0);
  const ev = sess.finishHeroHand(S.mttHandMs);
  if (out.length) {
    S.resultText += ' · Loại: ' + out.map(pid => {
      const p = sess.mtt.players[pid];
      return `${p.name}${p.place !== null ? ` (hạng ${placeText(p.place, p.tie)})` : ''}`;
    }).join(', ');
  }
  if (S.rec) {
    S.rec.actions = decisionsOf(h);
    S.rec.heroNet = h.result!.net[S.heroSeat];
    S.rec.resultText = S.resultText;
    recordMttHand(S.rec, cur.ctx);
    S.mttList = loadMttRecent();
  }
  sess.save();
  S.mttSavedAt = performance.now();
  mttEvents(ev, false);
}

/** Notices for tournament events (moves of the hero, redraws, bubble, money, levels; one quiet line for busts). */
function mttEvents(ev: MttEvent[], fromClock: boolean) {
  const sess = S.mtt;
  if (!sess || !ev.length) return;
  const m = sess.mtt;
  const me = m.hero;
  let moved: Extract<MttEvent, { type: 'move' }> | null = null;
  let redraw = 0, final = false, heroBust = false, rerender = false;
  const busts: Extract<MttEvent, { type: 'bust' }>[] = [];
  for (const e of ev) {
    if (e.type === 'level') toast(`Level <b>${e.level + 1}</b>: blinds <b>${fmtKM(e.info.sb)}/${fmtKM(e.info.bb)}</b>, ante ${fmtKM(e.info.ante)}`);
    else if (e.type === 'bust') { if (e.player === 0) heroBust = true; else busts.push(e); }
    else if (e.type === 'move' && e.player === 0) moved = e;
    else if (e.type === 'redraw') redraw = e.tables;
    else if (e.type === 'final') final = true;
    else if (e.type === 'handForHand') { rerender = true; if (e.on) toast('<b>Bong bóng!</b> Chơi hand-for-hand: mỗi bàn chơi một ván rồi chờ các bàn khác.', 'warn'); }
    else if (e.type === 'itm') toast(me.place === null ? '<b>Bạn đã vào tiền!</b> 15 người còn lại đều có thưởng.' : 'Bong bóng vỡ: 15 người còn lại đã vào tiền.', 'good');
    else if (e.type === 'over') rerender = true;
  }
  if (busts.length && fromClock) {
    const b = busts[busts.length - 1];
    S.mttTicker = `${escapeHTML(m.players[b.player].name)} bị loại · hạng ${placeText(b.place, b.tie)}${busts.length > 1 ? ` (+${busts.length - 1} người)` : ''}`;
  }
  if (me.place === null && me.table !== null) {
    const seat = (me.seat ?? 0) + 1;
    if (final) toast(`<b>Bàn chung kết!</b> Bốc thăm lại chỗ ngồi: bạn ở ghế ${seat}.`, 'big');
    else if (redraw) toast(`Còn ${redraw} bàn: bốc thăm lại chỗ ngồi. Bạn sang <b>bàn ${me.table + 1}, ghế ${seat}</b>.`, 'big');
    else if (moved) toast(`Bạn được chuyển sang <b>bàn ${moved.to + 1}, ghế ${moved.seat + 1}</b>${moved.reason === 'break' ? ' (bàn cũ giải tán)' : ' (cân bằng bàn)'}.`, 'big');
  }
  // the hero's place came in with the clock (busted in a hand-for-hand round the other tables just finished)
  if (heroBust && fromClock) { S.mttResult = true; sess.save(); rerender = true; }
  if (rerender && fromClock) render();
}

function mttRunning(): boolean { return !!S.mtt && !S.mtt.heroDone() && !S.mtt.mtt.isOver(); }

function newMtt() {
  if (mttRunning() && !window.confirm('Bạn đang chơi dở một giải 100 người. Bỏ giải đó và bắt đầu giải mới?')) return;
  clearTimeout(S.timer);
  clearTimeout(S.autoTimer);
  if (S.mode !== 'mtt') leavePlay();
  setTourKind('mtt');
  delete S.saved.mtt;
  MttSession.clearSave();
  if (S.mode === 'mtt') S.model?.dispose();
  S.model = null;
  S.mtt = MttSession.create({ rng, mode: S.set.tourBots ?? 'random' });
  S.mtt.save();
  S.mttSavedAt = performance.now();
  Object.assign(S, { mttHistory: [], mttTicker: '', mttFF: null, mttResult: false, mttWait: false, mttLobby: null });
  S.mode = 'mtt';
  S.modal = null;
  S.hand = null;
  S.handOver = false;
  S.lastFeedback = null;
  S.fbHand = null;
  nextHand();
}

function enterMtt() {
  if (S.mode === 'mtt') return;
  leavePlay();
  setTourKind('mtt');
  S.modal = null;
  if (S.mtt && resumePlay('mtt')) return;
  delete S.saved.mtt;
  S.mode = 'mtt';
  Object.assign(S, { hand: null, handOver: false, lastFeedback: null, fbHand: null, mttWait: false, mttLobby: null, waitingHero: false });
  if (!S.mtt) {
    S.mtt = MttSession.restore(rng); // a session saved between hands (null: show the intro)
    if (S.mtt) { S.mttHistory = []; S.mttTicker = ''; S.mttFF = null; }
  }
  if (!S.mtt) { render(); return; }
  if (S.mtt.heroDone() || S.mtt.heroResolving()) { S.mttResult = S.mtt.heroDone(); render(); return; }
  nextHand();
}

/** Play the rest of the tournament after the hero is out, in small batches (progress bar), then standings. */
async function mttFastForward() {
  const sess = S.mtt;
  if (!sess || !sess.heroDone() || S.mttFF) return;
  S.mttFF = { alive0: sess.mtt.aliveCount(), alive: sess.mtt.aliveCount() };
  render();
  while (!sess.mtt.isOver()) {
    if (S.mtt !== sess) return; // a new tournament was started meanwhile
    let r;
    try { r = sess.fastForwardStep(60); } catch (e) { console.error(e); break; }
    S.mttFF = { alive0: S.mttFF?.alive0 ?? r.alive, alive: r.alive };
    const bar = document.querySelector<HTMLElement>('.ffbar i');
    if (bar && S.mode === 'mtt') {
      bar.style.width = `${Math.round(mttFFPct() * 100)}%`;
      const t = document.querySelector('.ffnote');
      if (t) t.textContent = `Còn ${r.alive} người…`;
    }
    await new Promise(res => setTimeout(res, 16));
  }
  if (S.mtt !== sess) return;
  MttSession.clearSave();
  S.mttFF = null;
  S.mttResult = true;
  if (S.mode === 'mtt') render();
}
/** Blinds tab: bring the current level into view. */
function scrollLevel() {
  const row = document.getElementById('lv-cur');
  const sheet = row?.closest('.sheet');
  if (row && sheet) sheet.scrollTop = Math.max(0, row.offsetTop - sheet.clientHeight / 2);
}
function mttFFPct(): number {
  const f = S.mttFF;
  return f ? Math.min(1, (f.alive0 - f.alive) / Math.max(1, f.alive0 - 1)) : 0;
}

/** Final table / 100-player picker at the top of the Giải đấu tab. */
function tourPickerHTML(): string {
  const live = mttRunning() ? '<i class="seg-dot"></i>' : '';
  return `<div class="seg tour-kind"><button data-act="kind-ft" class="${S.mode === 'tour' ? 'on' : ''}">Final table</button><button data-act="kind-mtt" class="${S.mode === 'mtt' ? 'on' : ''}">Giải 100 người${live}</button></div>`;
}

function mttIntroHTML(): string {
  return `<div class="panel mtt-intro"><h3>Giải 100 người</h3>
    <ul>
      <li>Bạn và 99 bot, bàn 6 người, stack đầu <b>200.000</b> (200bb), BB ante.</li>
      <li>Blinds tăng mỗi <b>2 phút</b> thời gian thật. Đồng hồ dừng khi bạn rời app, tắt màn hình hay sang tab khác.</li>
      <li>15 người có thưởng (quỹ ${money(1000)}). Hand-for-hand ở bong bóng, bốc thăm lại chỗ khi còn 2 bàn và ở bàn chung kết.</li>
      <li>Chỉ bàn của bạn được chơi thật; các bàn khác chạy mô phỏng. Trainer dùng ICM toàn giải.</li>
      <li>Kiểu của bot bị ẩn, lộ ra khi giải kết thúc. Chỉ lưu 10 ván gần nhất của bạn (tab Xem lại), không tính vào lịch sử và thống kê chung.</li>
    </ul>
    <button class="btn primary" data-act="mtt-start">Bắt đầu giải</button></div>`;
}

/** Info bar + bubble banner + bust ticker (refreshed in place by the clock). */
function mttHeadHTML(): string {
  const sess = S.mtt!;
  const m = sess.mtt;
  const L = m.levelInfo, N = m.nextLevelInfo;
  const me = m.hero;
  const alive = m.aliveCount();
  const rank = me.place ?? m.rankOf(0);
  const tables = m.tables.length;
  const avgBB = m.avgStack() / L.bb;
  const reason = sess.waitReason();
  const heroT = sess.heroTable();
  const waitH4h = !!heroT && m.isWaiting(heroT.id);
  let banner = '';
  if (m.h4h && me.place === null) banner = `<div class="mtt-banner warn"><b>Bong bóng · Hand-for-hand</b>${waitH4h || reason === 'resolving' ? ' · Đang chờ các bàn khác…' : ''}</div>`;
  else if (S.mttWait && (reason === 'rebalance' || reason === 'short')) banner = '<div class="mtt-banner">Đang xếp lại bàn…</div>';
  return `<div class="infobar mtt" data-act="mtt-lobby">
      <span><b>L${m.level + 1}</b> · <b>${fmtKM(L.sb)}/${fmtKM(L.bb)}</b> ante ${fmtKM(L.ante)}</span>
      <span class="clk">⏱ <b>${mmss(m.levelRemainingMs)}</b> → ${fmtKM(N.sb)}/${fmtKM(N.bb)}</span>
      <span>${me.place === null ? `Hạng <b>${rank}</b>/${alive}` : `Về hạng <b>${placeText(me.place, me.tie)}</b>`}</span>
      <span>TB <b>${avgBB >= 100 ? avgBB.toFixed(0) : avgBB.toFixed(1)}bb</b></span>
      <span>${tables > 1 ? `<b>${tables}</b> bàn` : '<b>Bàn chung kết</b>'}</span>
      <span>${m.itm ? '<b class="pos">Đã vào tiền</b>' : `Còn <b>${m.toMoney()}</b> tới tiền`}</span>
      <button class="mini-btn" data-act="mtt-lobby">Sảnh ▸</button>
    </div>${banner}${S.mttTicker ? `<div class="mtt-ticker">${S.mttTicker}</div>` : ''}`;
}

function mttMainHTML(): string {
  const sess = S.mtt;
  if (!sess) return mttIntroHTML();
  const h = S.hand;
  const tbl = h ? tableHTML(h, liveView()) : `<div class="mtt-wait">${sess.heroDone() ? 'Bạn đã bị loại khỏi giải.' : 'Đang chờ bàn của bạn chia bài…'}</div>`;
  return `<div id="mtt-head">${mttHeadHTML()}</div>${tbl}${actionsHTML()}`;
}

/** Waiting line in the action bar when the hero's table can't deal. */
function mttWaitText(): string {
  const r = S.mtt!.waitReason();
  if (r === 'h4h') return 'Hand-for-hand: đang chờ các bàn khác chơi xong ván này…';
  if (r === 'resolving') return 'Bạn hết chip. Đang chờ các bàn khác chơi xong vòng hand-for-hand để xếp hạng…';
  if (r === 'short') return 'Bàn của bạn đang chờ thêm người được chuyển tới…';
  return 'Đang xếp lại bàn…';
}

function mttActionsHTML(): string | null {
  const sess = S.mtt;
  if (!sess) return '';
  if (S.solving && S.hand && !S.handOver) return null; // the normal "solving" line
  if (S.hand && !S.handOver) return null; // the normal action bar
  if (sess.heroDone()) return `<div class="actions"><button class="btn primary" data-act="mtt-result">Xem kết quả</button></div>`;
  if (sess.heroResolving() || S.mttWait) return `<div class="actions"><div class="waiting">${mttWaitText()}</div></div>`;
  return `<div class="actions"><button class="btn primary" data-act="next-hand">Ván tiếp →${S.set.autoNext ? `<small>tự sang sau ${S.set.autoNext} giây</small>` : ''}</button></div>`;
}

function mttLobbyHTML(): string {
  const tab = S.mttLobby ?? 'rank';
  const b = (k: string, l: string) => `<button data-act="mtt-ltab" data-tab="${k}" class="${tab === k ? 'on' : ''}">${l}</button>`;
  return `<div class="modal-bg" data-act="mtt-lobby-close"><div class="modal sheet mtt-lobby" data-stop="1">
    <div class="lobby-top"><h2>Sảnh giải</h2><button class="icon-btn" data-act="mtt-lobby-close" aria-label="Đóng">✕</button></div>
    <div class="seg">${b('rank', 'Xếp hạng')}${b('pay', 'Giải thưởng')}${b('blinds', 'Blinds')}</div>
    <div id="mtt-lobby-body">${mttLobbyBody()}</div>
    ${mttRunning() ? '<button class="btn ghost" data-act="mtt-new">Bỏ giải này, bắt đầu giải mới</button>' : ''}
  </div></div>`;
}

function mttLobbyBody(): string {
  const sess = S.mtt!;
  const m = sess.mtt;
  const L = m.levelInfo;
  const alive = m.aliveCount();
  const head = `<div class="note lobby-sum">Level <b>${m.level + 1}</b> · ${fmtKM(L.sb)}/${fmtKM(L.bb)} ante ${fmtKM(L.ante)} · còn ${mmss(m.levelRemainingMs)} · <b>${alive}</b>/${m.entries} người · ${m.tables.length} bàn · TB ${fmtKM(m.avgStack())} · quỹ ${money(m.prizePool)}</div>`;
  const tab = S.mttLobby ?? 'rank';
  if (tab === 'rank') {
    const rows = m.chipRanking().map((p, i) => `<tr class="${p.id === 0 ? 'me' : ''}"><td class="num">${i + 1}</td><td>${escapeHTML(p.name)}</td><td class="num">${fmtKM(p.stack)}</td><td class="num">${(p.stack / L.bb).toFixed(p.stack / L.bb >= 100 ? 0 : 1)}</td><td class="num">${p.table !== null ? p.table + 1 : '–'}</td></tr>`).join('');
    const out = m.players.filter(p => p.place !== null).length;
    return `${head}<table class="stt lobby-t"><thead><tr><th class="num">#</th><th>Người chơi</th><th class="num">Stack</th><th class="num">bb</th><th class="num">Bàn</th></tr></thead><tbody>${rows}</tbody></table>
      ${out ? `<div class="note">${out} người đã bị loại.</div>` : ''}`;
  }
  if (tab === 'pay') {
    const rows = m.payouts.map((f, i) => {
      const place = i + 1;
      const who = m.players.filter(p => p.place !== null && p.place <= place && place < p.place + p.tie);
      return `<tr class="${who.some(p => p.id === 0) ? 'me' : ''}"><td class="num">${place}</td><td class="num">${(f * 100).toFixed(1)}%</td><td class="num">${money(f * m.prizePool)}</td><td>${who.map(p => escapeHTML(p.name) + (p.tie > 1 ? ' (chia)' : '')).join(', ')}</td></tr>`;
    }).join('');
    return `${head}<table class="stt lobby-t"><thead><tr><th class="num">Hạng</th><th class="num">%</th><th class="num">Thưởng</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      <div class="note">${m.itm ? 'Đã vào tiền.' : `Còn ${m.toMoney()} người bị loại nữa là vào tiền.`} Đồng hạng (hand-for-hand) chia đều tiền của các hạng đó.</div>`;
  }
  const n = Math.max(30, m.level + 6);
  const rows = Array.from({ length: n }, (_, i) => {
    const x = mttLevelAt(i);
    return `<tr class="${i === m.level ? 'me' : ''}"${i === m.level ? ' id="lv-cur"' : ''}><td class="num">${i + 1}</td><td class="num">${fmtKM(x.sb)}/${fmtKM(x.bb)}</td><td class="num">${fmtKM(x.ante)}</td><td class="num">${mmss(i * m.levelMs)}</td></tr>`;
  }).join('');
  return `${head}<table class="stt lobby-t"><thead><tr><th class="num">Level</th><th class="num">Blinds</th><th class="num">Ante</th><th class="num">Bắt đầu</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="note">Mỗi level ${mmss(m.levelMs)} thời gian thật (đồng hồ dừng khi bạn rời app). Level mới áp dụng từ ván chia sau đó.</div>`;
}

function mttResultHTML(): string {
  const sess = S.mtt!;
  const m = sess.mtt;
  const me = m.hero;
  const over = m.isOver();
  const ff = S.mttFF;
  let title = '', big = '';
  if (me.place === 1) { title = 'Vô địch!'; big = money(me.prize); }
  else if (me.place !== null) {
    title = me.tie > 1 ? `Hạng ${placeText(me.place, me.tie)}, chia đều` : `Bạn về hạng ${me.place}`;
    big = money(me.prize);
  }
  const st = sess.stats, sb = sess.statsBB;
  const graded = st.graded + sb.graded, mistakes = st.mistakes + sb.mistakes;
  const lossTxt = [st.evLoss > 0.005 ? money(st.evLoss) : '', sb.evLoss > 0.005 ? `${sb.evLoss.toFixed(1)}bb` : ''].filter(Boolean).join(' + ') || money(0);
  let body = `<div class="note">Sau ${sess.heroHands} ván của bạn · level ${m.level + 1}. Trainer: ${graded} quyết định được chấm, ${mistakes} lỗi, EV mất ${lossTxt}.</div>`;
  if (ff) {
    body += `<div class="ffbar"><i style="width:${Math.round(mttFFPct() * 100)}%"></i></div><div class="note ffnote">Còn ${ff.alive} người…</div>`;
  }
  if (over) {
    const top = sess.standings(m.paidPlaces);
    const winner = top.find(p => p.place === 1);
    body += `<div class="note">Vô địch: <b>${escapeHTML(winner?.name ?? '?')}</b>${winner?.id === 0 ? ' (bạn)' : ''}</div>
      <table class="stt lobby-t"><thead><tr><th class="num">Hạng</th><th>Người chơi</th><th class="num">Thưởng</th></tr></thead><tbody>${top.map(p => `<tr class="${p.id === 0 ? 'me' : ''}"><td class="num">${placeText(p.place!, p.tie)}</td><td>${escapeHTML(p.name)}</td><td class="num">${money(p.prize)}</td></tr>`).join('')}</tbody></table>`;
    const rev = sess.revealList();
    if (rev.length) {
      body += `<h3 class="rev-h">Kiểu của các bot từng ngồi cùng bàn bạn</h3><div class="reveal">${rev.map(x => `<div><span>${escapeHTML(x.name)}</span><span class="ptag" style="--pc:${PROFILE_INFO[x.profile].color}">${PROFILE_INFO[x.profile].name}</span><small>${x.hands} ván</small></div>`).join('')}</div>`;
    }
  }
  const buttons = over
    ? `<button class="btn primary" data-act="mtt-new">Giải mới</button><button class="btn" data-act="modal-review">Xem lại các ván</button>`
    : `<button class="btn primary" data-act="mtt-ff" ${ff ? 'disabled' : ''}>Tua nhanh tới hết giải</button><button class="btn" data-act="mtt-new" ${ff ? 'disabled' : ''}>Giải mới</button>`;
  return `<div class="modal-bg"><div class="modal mtt-result"><h2>${title}</h2>${big ? `<div class="big">${big}</div>` : ''}${body}<div class="row">${buttons}</div></div></div>`;
}

// The tournament clock: real elapsed time while the MTT is on screen (paused when hidden or in another mode).
const MTT_PULSE_MS = 250;
/** longest step the clock may take at once (a late timer after sleep or a busy thread must not jump) */
const MTT_MAX_STEP_MS = 1000;
let mttLast = 0;
function mttPulse() {
  const now = performance.now();
  const dt = mttLast ? Math.min(MTT_MAX_STEP_MS, Math.max(0, now - mttLast)) : 0;
  mttLast = now;
  const sess = S.mtt;
  if (!sess || S.mode !== 'mtt' || document.hidden || S.mttFF || sess.heroDone() || sess.mtt.isOver()) return;
  if (S.hand && !S.handOver && sess.cur) S.mttHandMs += dt;
  const ev = sess.tick(dt);
  if (ev.length) mttEvents(ev, true);
  if (S.mode !== 'mtt' || S.mtt !== sess) return;
  if (S.mttWait && !sess.cur && sess.canStartHeroHand()) { nextHand(); return; }
  if (!sess.cur && now - S.mttSavedAt > 10000) { sess.save(); S.mttSavedAt = now; }
  const head = document.getElementById('mtt-head');
  if (head) head.innerHTML = mttHeadHTML();
  const wait = app.querySelector('.main > .actions .waiting');
  if (wait && S.mttWait) wait.textContent = mttWaitText();
  const lb = document.getElementById('mtt-lobby-body');
  if (lb && Math.floor(now / 1000) !== Math.floor((now - dt) / 1000)) {
    const sheet = lb.closest('.sheet');
    const top = sheet?.scrollTop ?? 0;
    lb.innerHTML = mttLobbyBody();
    if (sheet) sheet.scrollTop = top;
  }
}
setInterval(mttPulse, MTT_PULSE_MS);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) S.mtt?.save(); // between hands only (a hand in progress is never saved)
  mttLast = performance.now();
});
window.addEventListener('pagehide', () => { S.mtt?.save(); });

function defaultRaise(h: Hand): number {
  const L = h.legal();
  if (!L.canRaise) return 0;
  if (h.street === 0) {
    const vol = h.log.some(a => a.street === 0 && (a.type === 'raise' || a.type === 'bet'));
    return clampRaise(h, vol ? h.currentBet * 2.5 : h.bb * 2.2);
  }
  return clampRaise(h, potFraction(h, 0.5));
}
function clampRaise(h: Hand, to: number): number {
  const L = h.legal();
  const unit = h.bb / 10;
  return Math.max(L.minTo, Math.min(L.maxTo, Math.round(to / unit) * unit));
}
function potFraction(h: Hand, f: number): number {
  const L = h.legal();
  return h.currentBet + f * (h.pot + L.toCall);
}

// ---------------- drill mode ----------------
/** Build a cash-game training spot (6-max, chosen depth). */
function makeCashDrill(kind: DrillKind, cfg: DrillConfig): { h: Hand; hero: number } | null {
  const n = 6, D = cfg.cashDepth;
  const h = new Hand({ stacks: new Array(n).fill(D * CASH_BB), button: Math.floor(rng() * n), sb: CASH_BB / 2, bb: CASH_BB, ante: 0, rng });
  const order: number[] = [];
  for (let k = 0; k < n; k++) order.push((h.bbSeat + 1 + k) % n);
  const pos = h.positionNames();
  const want = (seat: number) => !cfg.position || pos[seat] === cfg.position;
  const foldTo = (seat: number) => { while (!h.finished && h.toAct !== seat) h.act({ type: 'fold' }); return !h.finished && h.toAct === seat; };
  const pick = <T,>(a: T[]) => a[Math.floor(rng() * a.length)];
  const openTo = (seat: number) => (seat === h.sbSeat ? 3 : 2.5) * CASH_BB;
  if (kind === 'cash-rfi') {
    const c = order.slice(0, 5).filter(want);
    if (!c.length) return null;
    const hero = pick(c);
    return foldTo(hero) ? { h, hero } : null;
  }
  if (kind === 'cash-bvb') {
    const heroSB = cfg.position ? cfg.position === 'SB' : rng() < 0.5;
    if (cfg.position && cfg.position !== 'SB' && cfg.position !== 'BB') return null;
    if (heroSB) return foldTo(h.sbSeat) ? { h, hero: h.sbSeat } : null;
    if (!foldTo(h.sbSeat)) return null;
    h.act({ type: 'raise', to: openTo(h.sbSeat) });
    return !h.finished && h.toAct === h.bbSeat ? { h, hero: h.bbSeat } : null;
  }
  if (kind === 'cash-vsopen') {
    const c = order.slice(1).filter(want);
    if (!c.length) return null;
    const hero = pick(c);
    const opener = pick(order.slice(0, order.indexOf(hero)).filter(x => x !== h.bbSeat));
    if (opener === undefined || !foldTo(opener)) return null;
    h.act({ type: 'raise', to: openTo(opener) });
    return foldTo(hero) ? { h, hero } : null;
  }
  // cash-vs3bet: hero opens, someone behind 3bets, everyone else folds
  const c = order.slice(0, 5).filter(want);
  if (!c.length) return null;
  const hero = pick(c);
  const k = order.indexOf(hero);
  const m = k + 1 + Math.floor(rng() * (n - 1 - k));
  if (!foldTo(hero)) return null;
  h.act({ type: 'raise', to: openTo(hero) });
  const tb = order[m];
  if (!foldTo(tb)) return null;
  const ip = (s1: number, s2: number) => ((s1 - h.button - 1 + n) % n) > ((s2 - h.button - 1 + n) % n);
  const T = Math.min(D, (ip(tb, hero) ? 3 : 4) * (openTo(hero) / CASH_BB));
  h.act({ type: 'raise', to: Math.min(h.legal().maxTo, Math.round(T * CASH_BB)) });
  return foldTo(hero) ? { h, hero } : null;
}

function setupDrillHand(kind: DrillKind, h: Hand, hero: number) {
  const n = h.n;
  newDealKey();
  S.drillMsg = '';
  S.drillAnswered = false;
  S.lastFeedback = null;
  S.drillKind = kind;
  S.hand = h;
  S.heroSeat = hero;
  S.names = Array.from({ length: n }, (_, i) => (i === hero ? 'Bạn' : BOT_NAMES[(i - (i > hero ? 1 : 0)) % BOT_NAMES.length]));
  const sl = DRILL_SLOTS[n];
  S.slots = Array.from({ length: n }, (_, i) => sl[(i - hero + n) % n]);
  S.ghosts = [];
  S.handOver = false;
  S.resultText = '';
  S.waitingHero = true;
  S.advice = null;
  S.showHint = false;
}

function newDrill() {
  clearTimeout(S.timer);
  S.mode = 'drill';
  S.modal = null;
  const cfg = S.drillCfg;
  const kinds = (cfg.kinds.length ? cfg.kinds : ['pf-open', 'pf-call', 'pre-open', 'pre-vsraise']) as DrillKind[];
  const L0 = LEVELS[0];
  for (let attempt = 0; attempt < 3000; attempt++) {
    const kind = kinds[Math.floor(rng() * kinds.length)];
    if (kind.startsWith('cash')) {
      const made = makeCashDrill(kind, cfg);
      if (!made) continue;
      setupDrillHand(kind, made.h, made.hero);
      S.advice = advise(made.h, made.hero, ctxNow());
      S.solving = false;
      render();
      return;
    }
    const n = cfg.players || 3 + Math.floor(rng() * 4);
    const deep = kind.startsWith('pre');
    const lo = deep ? Math.max(cfg.minBB, 12) : Math.max(cfg.minBB, 2);
    const hi = deep ? Math.max(cfg.maxBB, 16) : Math.min(cfg.maxBB, 25);
    if (lo > hi) continue;
    const stacks = Array.from({ length: n }, () => Math.round((lo + rng() * (hi - lo)) * 2) / 2 * L0.bb);
    const button = Math.floor(rng() * n);
    const h = new Hand({ stacks, button, sb: L0.sb, bb: L0.bb, ante: L0.ante, rng });
    const order: number[] = [];
    let cur = h.toAct;
    for (let k = 0; k < n; k++) { order.push(cur); cur = (cur + 1) % n; }
    const pos = h.positionNames();
    const foldTo = (seat: number) => { while (!h.finished && h.toAct !== seat) h.act({ type: 'fold' }); return !h.finished && h.toAct === seat; };
    const wantPos = (seat: number) => !cfg.position || pos[seat] === cfg.position;
    let hero: number;
    if (kind === 'pf-open' || kind === 'pre-open') {
      const candidates = order.filter(x => x !== h.bbSeat && wantPos(x));
      if (!candidates.length) continue;
      hero = candidates[Math.floor(rng() * candidates.length)];
      if (!foldTo(hero)) continue;
      if (regimeOf(h, hero) !== (kind === 'pf-open' ? 'pushfold' : 'preflop')) continue;
    } else {
      const heroCands = order.slice(1).filter(wantPos);
      if (!heroCands.length) continue;
      hero = heroCands[Math.floor(rng() * heroCands.length)];
      const hi2 = order.indexOf(hero);
      const openers = order.slice(0, hi2).filter(x => x !== h.bbSeat);
      if (!openers.length) continue;
      const opener = openers[Math.floor(rng() * openers.length)];
      if (!foldTo(opener)) continue;
      if (regimeOf(h, opener) !== (kind === 'pf-call' ? 'pushfold' : 'preflop')) continue;
      const L = h.legal();
      const size = opener === h.sbSeat && n > 2 ? 3 : 2.2;
      h.act({ type: 'raise', to: kind === 'pf-call' ? L.maxTo : Math.min(L.maxTo, Math.round(size * h.bb)) });
      if (!foldTo(hero)) continue;
    }
    newDealKey();
    S.drillMsg = '';
    S.drillAnswered = false;
    S.lastFeedback = null;
    S.drillKind = kind;
    S.hand = h;
    S.heroSeat = hero;
    S.names = Array.from({ length: n }, (_, i) => (i === hero ? 'Bạn' : BOT_NAMES[(i - (i > hero ? 1 : 0)) % BOT_NAMES.length]));
    const sl = DRILL_SLOTS[n];
    S.slots = Array.from({ length: n }, (_, i) => sl[(i - hero + n) % n]);
    S.ghosts = [];
    S.handOver = false;
    S.resultText = '';
    S.waitingHero = true;
    S.advice = null;
    S.showHint = false;
    S.solving = true;
    render();
    prepareHand(h, payoutsNow()).then(() => {
      if (S.hand !== h) return;
      S.advice = advise(h, hero, { payouts: payoutsNow(), rng });
      S.solving = false;
      render();
    });
    return;
  }
  S.hand = null;
  S.drillMsg = 'Không tạo được tình huống với tuỳ chỉnh này. Push/fold cần stack ≤15bb, spot 15–50bb cần stack trên 15bb, và vị trí phải có ở số người đã chọn (ví dụ bàn 3 người không có UTG).';
  render();
}

function revealDrill(a: Action) {
  const h = S.hand!;
  const L = h.legal();
  const words = a.type === 'fold' ? 'Bạn fold' : a.type === 'call' ? 'Bạn call' : (a.to ?? 0) >= L.maxTo ? 'Bạn all-in' : `Bạn raise ${bbFmt(a.to ?? 0)}`;
  const opener = [...h.log].reverse().find(x => x.street === 0 && x.type === 'raise' && x.seat !== S.heroSeat);
  void opener;
  // bot cards in drills are random (not drawn from their range), so they stay hidden
  S.resultText = words;
}

// ---------------- rendering ----------------
function render() {
  const reviewRec = S.mode === 'review' && S.reviewId !== null ? (S.reviewMtt ? S.mttList : S.histList).find(r => r.id === S.reviewId) ?? null : null;
  S.viewBB = reviewRec ? reviewRec.bb : null;
  const h = S.hand;
  let main = '', side = '';
  if (S.mode === 'pvp') {
    main = pvpMainHTML();
    side = pvpSideHTML();
  } else if (S.mode === 'review') {
    main = reviewMainHTML(reviewRec);
    side = reviewSideHTML(reviewRec);
  } else {
    if (S.mode === 'cash' && (S.cashSetup || !S.cash)) {
      main = cashSetupHTML();
      side = statsHTML();
    } else if (S.mode === 'mtt') {
      main = tourPickerHTML() + mttMainHTML();
      side = S.mtt ? `${trainerHTML()}${logHTML()}` : '';
    } else {
      main = `${S.mode === 'tour' ? tourPickerHTML() : ''}${infoBar()}${h ? tableHTML(h, liveView()) : ''}${actionsHTML()}`;
      side = `${trainerHTML()}${S.mode === 'cash' ? cashSessionHTML() + logHTML() : S.mode === 'tour' ? logHTML() : drillConfigHTML()}`;
    }
  }
  const keep = typingNow() ? (() => { const e = document.activeElement as HTMLInputElement; return { id: e.id, value: e.value, a: e.selectionStart, b: e.selectionEnd }; })() : null;
  app.innerHTML = `
    <div class="app">
      <div class="topbar">
        <div class="brand">GTO Trainer<small>NLH 6-max</small></div>
        <div class="tabs">
          <button data-act="mode-tour" class="${S.mode === 'tour' || S.mode === 'mtt' ? 'on' : ''}">Giải đấu</button>
          <button data-act="mode-cash" class="${S.mode === 'cash' ? 'on' : ''}">Cash</button>
          <button data-act="mode-drill" class="${S.mode === 'drill' ? 'on' : ''}">Luyện</button>
          <button data-act="mode-review" class="${S.mode === 'review' ? 'on' : ''}">Xem lại</button>
          <button data-act="mode-pvp" class="${S.mode === 'pvp' ? 'on' : ''}">Bạn bè${pvpBadge() && S.mode !== 'pvp' ? '<i class="tab-dot"></i>' : ''}</button>
        </div>
        ${S.mode === 'tour' || S.mode === 'mtt' ? tourPickerHTML() : ''}
        <button class="icon-btn" data-act="settings" aria-label="Cài đặt" title="Cài đặt">⚙</button>
      </div>
      <div class="main${S.mode === 'mtt' ? ' mtt' : ''}">${main}</div>
      <div class="side">${side}</div>
    </div>
    ${S.settingsOpen ? settingsHTML() : ''}
    ${S.modal ? `<div class="modal-bg"><div class="modal"><h2>${S.modal.title}</h2><div class="big">${S.modal.big}</div><div class="note">${S.modal.text}</div>
      <button class="btn primary" data-act="new-tour">Giải mới</button><button class="btn" data-act="modal-review">Xem lại các ván</button></div></div>` : ''}
    ${S.mode === 'mtt' && S.mtt && S.mttLobby ? mttLobbyHTML() : ''}
    ${S.mode === 'mtt' && S.mtt && S.mttResult ? mttResultHTML() : ''}
  `;
  document.body.classList.toggle('two-color', !S.set.fourColor);
  syncDock();
  const log = $('.log'); if (log) log.scrollTop = log.scrollHeight;
  const slider = $<HTMLInputElement>('#raise-slider');
  if (slider) slider.addEventListener('input', () => { S.raiseTo = Number(slider.value); updateRaiseLabels(); });
  if (S.mode === 'pvp') pvpAfterRender(app);
  if (keep?.id) {
    const el = document.getElementById(keep.id);
    if (el instanceof HTMLInputElement) {
      if (el.value !== keep.value) el.value = keep.value;
      el.focus({ preventScroll: true });
      try { el.setSelectionRange(keep.a, keep.b); } catch { /* some input types have no selection */ }
    }
  }
}

interface TableView { names: string[]; slots: number[]; ghosts: { slot: number; name: string; text: string; empty?: boolean }[]; heroSeat: number; revealAll: boolean; resultText: string; badges?: string[] }
/** Tour/cash: once a hand the hero was dealt into is over, flip every bot's cards (folded ones too) so the hero can study their lines. */
function revealBotsNow(): boolean {
  const h = S.hand;
  if (!h || !h.finished || !isPlay() || S.heroSeat < 0 || S.set.revealBots === 'off') return false;
  return S.set.revealBots === 'dealt' || !h.folded[S.heroSeat];
}
function liveView(): TableView {
  const v: TableView = { names: S.names, slots: S.slots, ghosts: S.ghosts, heroSeat: S.heroSeat, revealAll: revealBotsNow(), resultText: S.resultText };
  if (S.mode === 'cash' && S.cash) {
    v.badges = S.cash.table.seats.map((x, i) => {
      const l = hudLine(x.hud);
      const prof = PROFILE_INFO[x.profile as Profile];
      const tag = i === S.heroSeat ? '' : `<span class="ptag" style="--pc:${prof.color}">${prof.short}</span>`;
      const hud = l.hands ? `<span class="hud">${l.vpip.toFixed(0)}/${l.pfr.toFixed(0)}/${l.threeBet.toFixed(0)} · ${l.hands}</span>` : '';
      return tag + hud;
    });
  }
  return v;
}

function infoBar(): string {
  const h = S.hand;
  if (!h) return '';
  if (S.mode === 'cash' && S.cash) {
    const c = S.cash;
    const hands = c.table.handNo;
    const net = c.net.length ? c.net[c.net.length - 1] : 0;
    return `<div class="infobar"><span>Cash <b>${c.depth}bb</b> · blinds <b>0.5/1bb</b> · không rake</span>
      <span>Ván <b>${hands + (S.handOver ? 0 : 1)}</b></span>
      <span>Bạn <b class="${net >= 0 ? 'pos' : 'neg'}">${net >= 0 ? '+' : ''}${net.toFixed(1)}bb</b>${hands ? ` · <b>${(net / hands * 100).toFixed(1)}</b> bb/100` : ''}</span></div>`;
  }
  if (isCashDrill()) {
    return `<div class="infobar"><span>Cash <b>${S.drillCfg.cashDepth}bb</b> · blinds <b>0.5/1bb</b> · 6-max</span></div>`;
  }
  if (S.mode === 'drill') {
    return `<div class="infobar"><span>Blinds <b>${h.sb / 1000}K/${h.bb / 1000}K</b> · BB ante <b>${h.ante / 1000}K</b></span><span>Còn <b>${h.n}</b> người · payout ${PAYOUTS.slice(0, h.n).map(p => p * 100 + '%').join('/')}</span></div>`;
  }
  const t = S.t!;
  const L = t.levelInfo;
  const alive = t.players.filter(p => p.place === null || h.n > 0);
  const st = t.seatMap.map(i => t.players[i].stack);
  const eq = icm(h.finished ? st : h.startStacks, PAYOUTS.slice(0, h.n));
  const heroEq = S.heroSeat >= 0 ? eq[S.heroSeat] * PRIZE_POOL : 0;
  void alive;
  return `<div class="infobar">
    <span>Level <b>${t.level + 1}</b> · <b>${fmtK(L.sb)}/${fmtK(L.bb)}</b> ante <b>${fmtK(L.ante)}</b></span>
    <span>Ván <b>${t.handNo + (S.handOver ? 0 : 1)}</b> · còn <b>${h.n}</b> người</span>
    <span>ICM của bạn <b>${money(heroEq)}</b></span>
  </div>`;
}
const fmtK = (x: number) => (x >= 1000 ? (x / 1000).toString().replace(/\.0+$/, '') + 'K' : String(x));

function tableHTML(h: Hand, v: TableView): string {
  const pos = h.positionNames();
  const live = S.mode !== 'review';
  const seats: string[] = [];
  const felt: string[] = [];
  // most recent action on the table (older labels are dimmed)
  let latest = -1;
  for (let i = h.log.length - 1; i >= 0; i--) { const t = h.log[i].type; if (t !== 'post-sb' && t !== 'post-bb' && t !== 'post-ante') { latest = i; break; } }
  for (let s = 0; s < h.n; s++) {
    const slotIdx = v.slots[s];
    const slot = SLOTS[slotIdx];
    const hero = s === v.heroSeat;
    const r = h.result;
    const isWinner = !!r && r.pots.some(p => p.winners.includes(s));
    const showCards = hero || (r && r.shown[s] && r.shown.filter(Boolean).length > 1) || v.revealAll;
    const cards = h.folded[s] && !hero && !v.revealAll ? '' : h.hole[s].map(c => cardHTML(showCards ? c : null, showCards ? dealCls(c) : '')).join('');
    const la = lastAction(h, s);
    let label = '';
    if (la && !hero) {
      const key = `${S.dealKey}:a${la.logIdx}`;
      const fresh = live && S.set.actionFx && !S.seenActs.has(key);
      if (live) S.seenActs.add(key);
      const text = la.kind === 'allin' ? 'ALL-IN' : la.kind.toUpperCase();
      const amt = (la.kind === 'call' || la.kind === 'bet' || la.kind === 'raise' || la.kind === 'allin') && la.to > 0 ? ` <b>${amountHTML(la.to)}</b>` : '';
      label = `<div class="alabel a-${la.kind}${fresh ? ' pop' : ''}${la.logIdx !== latest ? ' old' : ''}">${text}${amt}</div>`;
    }
    const topSeat = slot.y < 15;
    const cls = ['seat', slot.x < 30 ? 'side-l' : slot.x > 70 ? 'side-r' : '', topSeat ? 'top' : '', hero ? 'hero' : '', h.folded[s] ? 'folded' : '',
      h.toAct === s ? 'toact' : '', isWinner ? 'winner' : '', h.allIn[s] && !h.folded[s] ? 'allin' : ''].join(' ');
    const labelSlot = hero ? '' : `<div class="alabel-slot">${label}</div>`;
    seats.push(`<div class="${cls}" style="left:${slot.x}%;top:${slot.y}%">
      ${topSeat ? '' : labelSlot}
      <div class="cards">${cards}</div>
      <div class="plate">${posToken(pos[s])}
        <div class="nm">${v.names[s]}</div>${v.badges?.[s] ? `<div class="badges">${v.badges[s]}</div>` : ''}<div class="stk">${h.stacks[s] === 0 && h.allIn[s] && !h.finished ? 'All-in' : bbFmt(h.stacks[s])}</div></div>
      ${topSeat ? labelSlot : ''}
    </div>`);
    // bet chip on the felt (or the chip sliding into the pot at the end of a street)
    const collect = live && S.collect;
    const amount = collect ? collect[s] : !h.finished ? h.streetBet[s] : 0;
    if (amount > 0) {
      const p = CHIP_POS[slotIdx];
      felt.push(`<div class="chipbet${collect ? ' collect' : ''}" style="left:${p.x}%;top:${p.y}%"><i class="coin"></i>${amountHTML(amount)}</div>`);
    }
    if (h.button === s) {
      const p = DEALER_POS[slotIdx];
      felt.push(`<div class="dchip" style="left:${p.x}%;top:${p.y}%">D</div>`);
    }
  }
  for (const g of v.ghosts) {
    const slot = SLOTS[g.slot];
    if (g.empty) { // MTT: a physical seat nobody sits in
      seats.push(`<div class="seat ghost vacant" style="left:${slot.x}%;top:${slot.y}%"><div class="plate"><div class="nm">${g.name}</div></div></div>`);
      continue;
    }
    seats.push(`<div class="seat ghost" style="left:${slot.x}%;top:${slot.y}%"><div class="cards"></div><div class="plate"><div class="nm">${g.name}</div><div class="stk">${g.text}</div></div></div>`);
  }
  const board = h.board.map((c, i) => cardHTML(c, `${dealCls(c)} b${i}`)).join('');
  return `<div class="table-wrap">
    <div class="felt"></div>
    <div class="center">
      <div class="board">${board}</div>
      <div class="pot"><span>Pot</span> <b>${amountHTML(h.pot)}</b>${!h.finished ? `<em>${STREET_NAMES[h.street]}</em>` : ''}</div>
      ${v.resultText ? `<div class="result-line">${v.resultText}</div>` : ''}
    </div>
    ${felt.join('')}
    ${seats.join('')}
  </div>`;
}

function actionsHTML(): string {
  if (S.mode === 'mtt') { const x = mttActionsHTML(); if (x !== null) return x; }
  const h = S.hand;
  if (!h) return '';
  if (S.mode === 'drill') {
    if (S.drillAnswered) return `<div class="actions"><button class="btn primary" data-act="next-drill">Tình huống tiếp →</button></div>`;
    const hc = className(classOf(h.hole[S.heroSeat][0], h.hole[S.heroSeat][1]));
    const pos = h.positionNames();
    const opener = [...h.log].reverse().find(a => a.street === 0 && a.type === 'raise' && a.seat !== S.heroSeat);
    const q = opener
      ? `${S.names[opener.seat]} (${pos[opener.seat]}) ${opener.allIn ? 'all-in ' + bbFmt(opener.to) : 'raise ' + bbFmt(opener.to)}. Bạn cầm <b>${hc}</b> ở ${pos[S.heroSeat]}, stack ${bbFmt(h.stacks[S.heroSeat] + h.streetBet[S.heroSeat])}.`
      : `Mọi người fold tới bạn. Bạn cầm <b>${hc}</b> ở ${pos[S.heroSeat]}, stack ${bbFmt(h.stacks[S.heroSeat] + h.streetBet[S.heroSeat])}.`;
    if (S.solving || !S.advice) return `<div class="actions"><div class="drill-q">${q}</div><div class="waiting">Đang giải spot…</div></div>`;
    const opts = [...S.advice.options].sort((x, y) => (x.key === 'fold' ? -1 : y.key === 'fold' ? 1 : 0));
    const cls = (k: string) => (k === 'fold' ? 'fold' : k === 'call' ? 'call' : 'raise');
    return `<div class="actions"><div class="drill-q">${q}</div><div class="row">
      ${opts.map((o, i) => `<button class="btn ${cls(o.key)}" data-opt="${i}">${o.key === 'raise' ? 'Raise' : o.label}${o.key === 'raise' || o.key === 'allin' ? `<small>${bbFmt(o.action.to ?? 0)}</small>` : o.key === 'call' ? `<small>${bbFmt(h.legal().toCall)}</small>` : ''}</button>`).join('')}
    </div></div>`;
  }
  if (S.solving) return `<div class="actions"><div class="waiting">${h.street >= 2 ? 'Đang giải turn/river (heads-up)…' : h.street === 1 ? 'Đang giải flop (heads-up)…' : 'Đang giải các spot preflop của ván này…'}</div></div>`;
  if (S.handOver) {
    const over = S.mode === 'tour' && !!S.t?.isOver();
    return `<div class="actions"><button class="btn primary" data-act="next-hand">${over ? 'Xem kết quả' : 'Ván tiếp →'}${S.set.autoNext && !over ? `<small>tự sang sau ${S.set.autoNext} giây</small>` : ''}</button></div>`;
  }
  if (!S.waitingHero) return `<div class="actions"><div class="waiting">${S.names[h.toAct] ?? ''} đang suy nghĩ…</div></div>`;
  const L = h.legal();
  const sizes = sizePresets(h);
  const raiseLabel = S.raiseTo >= L.maxTo ? 'All-in' : L.isBet ? 'Bet' : 'Raise';
  const compact = window.matchMedia('(max-width: 959px)').matches;
  if (compact && L.canRaise && !S.sizingOpen) {
    return `<div class="actions"><div class="row">
      ${L.canFold ? '<button class="btn fold" data-act="fold">Fold</button>' : ''}
      ${L.canCheck ? '<button class="btn call" data-act="check">Check</button>' : `<button class="btn call" data-act="call">Call<small>${bbFmt(L.toCall)}</small></button>`}
      <button class="btn raise" data-act="sizing-open">${L.isBet ? 'Bet' : 'Raise'} ▴<small>chọn size</small></button>
    </div></div>`;
  }
  if (compact && L.canRaise && S.sizingOpen) {
    return `<div class="actions"><div class="sizes">${sizes.map(p => `<button data-size="${p.to}" class="${Math.abs(p.to - S.raiseTo) < 1 ? 'on' : ''}">${p.label}</button>`).join('')}</div>
      <div class="slider"><input id="raise-slider" type="range" min="${L.minTo}" max="${L.maxTo}" step="${h.bb / 10}" value="${S.raiseTo}"><output id="raise-out">${bbFmt(S.raiseTo)}</output></div>
      <div class="row"><button class="btn" data-act="sizing-close">Huỷ</button>
      <button class="btn raise" data-act="raise" id="raise-btn">${raiseLabel}<small id="raise-small">${bbFmt(S.raiseTo)}</small></button></div></div>`;
  }
  return `<div class="actions">
    ${L.canRaise ? `<div class="sizes">${sizes.map(p => `<button data-size="${p.to}" class="${Math.abs(p.to - S.raiseTo) < 1 ? 'on' : ''}">${p.label}</button>`).join('')}</div>
    <div class="slider"><input id="raise-slider" type="range" min="${L.minTo}" max="${L.maxTo}" step="${h.bb / 10}" value="${S.raiseTo}"><output id="raise-out">${bbFmt(S.raiseTo)}</output></div>` : ''}
    <div class="row">
      ${L.canFold ? '<button class="btn fold" data-act="fold">Fold</button>' : ''}
      ${L.canCheck ? '<button class="btn call" data-act="check">Check</button>' : `<button class="btn call" data-act="call">Call<small>${bbFmt(L.toCall)}</small></button>`}
      ${L.canRaise ? `<button class="btn raise" data-act="raise" id="raise-btn">${raiseLabel}<small id="raise-small">${bbFmt(S.raiseTo)}</small></button>` : ''}
    </div>
  </div>`;
}

function updateRaiseLabels() {
  const h = S.hand!; const L = h.legal();
  const out = $('#raise-out'); if (out) out.textContent = bbFmt(S.raiseTo);
  const sm = $('#raise-small'); if (sm) sm.textContent = bbFmt(S.raiseTo);
  const btn = $('#raise-btn');
  if (btn && btn.firstChild) btn.firstChild.textContent = S.raiseTo >= L.maxTo ? 'All-in' : L.isBet ? 'Bet' : 'Raise';
  app.querySelectorAll<HTMLButtonElement>('.sizes button').forEach(b => b.classList.toggle('on', Math.abs(Number(b.dataset.size) - S.raiseTo) < 1));
}

function sizePresets(h: Hand): { label: string; to: number }[] {
  const L = h.legal();
  const list: { label: string; to: number }[] = [];
  if (h.street === 0) {
    const opened = h.log.some(a => a.street === 0 && (a.type === 'raise' || a.type === 'bet'));
    if (!opened) for (const x of [2, 2.2, 2.5, 3]) list.push({ label: `${x}bb`, to: clampRaise(h, x * h.bb) });
    else for (const x of [2.2, 2.5, 3]) list.push({ label: `${x}x`, to: clampRaise(h, x * h.currentBet) });
  } else if (S.advice && S.advice.source === 'solver' && S.advice.kind === 'postflop') {
    // heads-up turn/river: offer exactly the sizes in the solver's bet tree
    for (const o of S.advice.options) {
      if ((o.key !== 'bet' && o.key !== 'raise') || !o.action.to) continue;
      list.push({ label: o.label.replace(/^(Bet|Raise) /, ''), to: o.action.to });
    }
  } else {
    for (const [lab, f] of [['⅓', 1 / 3], ['½', 0.5], ['¾', 0.75], ['Pot', 1]] as [string, number][]) list.push({ label: lab, to: clampRaise(h, potFraction(h, f)) });
  }
  list.push({ label: 'All-in', to: L.maxTo });
  // dedupe
  return list.filter((p, i) => list.findIndex(q => q.to === p.to) === i);
}

function adviceHTML(a: Advice, heroClass: number, withLesson = true): string {
  const best = a.options.reduce((m, o) => (o.freq > m.freq ? o : m), a.options[0]);
  const u = unitOf(a);
  const ex = a.exploit;
  return `<div class="strat">${a.options.map(o => `<span class="${o === best ? 'best' : ''}">${o.label} ${(o.freq * 100).toFixed(0)}%${o.ev !== undefined ? ` · ${fmtEV(o.ev, u)}` : ''}</span>`).join('')}</div>
    <div class="m" style="margin-top:6px">${a.source === 'solver' ? 'Solver · ' : ''}${a.note}</div>
    ${ex ? exploitHTML(a, withLesson) : ''}
    ${a.layers ? gridHTML(a.layers, heroClass, a.restLabel ?? 'Fold', a.present) : ''}`;
}

/** Exploit part of an advice: lesson (postflop best response), EV of each action vs the bot(s), or the rule of thumb. */
function exploitHTML(a: Advice, withLesson = true): string {
  const ex = a.exploit!;
  if (ex.kind === 'postflop' && ex.optEvs) {
    const lesson = withLesson ? exploitLesson(a.options, ex) : null;
    const name = PROFILE_SHORT[ex.profile ?? ''] ?? 'bot';
    const best = Math.max(...ex.optEvs);
    return `<div class="exploit"><b>Khai thác ${escapeHTML(name)}${lesson ? `: ${escapeHTML(lesson.head)}` : ''}</b>
      ${lesson ? `<div>${escapeHTML(lesson.text)}</div>` : ''}
      <div class="m">EV trước ${escapeHTML(name)}: ${a.options.map((o, i) => `<span class="${ex.optEvs![i] === best ? 'xbest' : ''}">${escapeHTML(o.label)} ${fmtEV(ex.optEvs![i], 'bb')}</span>`).join(' · ')}</div></div>`;
  }
  return `<div class="exploit"><b>Khai thác:</b> ${ex.note}${ex.evs.length ? `<div class="m">EV trước đội hình bàn: ${ex.evs.map(e => `${e.label} ${fmtEV(e.ev, 'bb')}`).join(' · ')}</div>` : ''}</div>`;
}

function gridHTML(layers: GridLayer[], me: number, rest = 'Fold', present?: Float64Array): string {
  const cells: string[] = [];
  for (let i = 0; i < 169; i++) {
    // stacked horizontal bar: each layer's share, remainder = fold
    let acc = 0;
    const stops: string[] = [];
    const tip: string[] = [];
    for (const L of layers) {
      const f = Math.max(0, Math.min(1, L.freq[i]));
      if (f < 0.01) continue;
      stops.push(`${L.color} ${(acc * 100).toFixed(0)}% ${((acc + f) * 100).toFixed(0)}%`);
      tip.push(`${L.label} ${(f * 100).toFixed(0)}%`);
      acc += f;
    }
    if (acc < 0.99) stops.push(`#18241f ${(acc * 100).toFixed(0)}% 100%`);
    const bg = `linear-gradient(90deg, ${stops.join(', ')})`;
    const dim = present && !present[i] ? ';opacity:.18' : '';
    cells.push(`<div class="${i === me ? 'me' : ''}" style="background:${bg}${dim}" title="${className(i)} ${tip.join(', ') || rest}">${className(i)}</div>`);
  }
  const legend = layers.map(L => {
    const pct = Array.from(L.freq).reduce((a, f, i) => a + f * comboCount(i), 0) / 1326;
    return `<span><i style="background:${L.color}"></i>${L.label} ${(pct * 100).toFixed(1)}%</span>`;
  }).join('');
  return `<div style="margin-top:10px"><div class="grid13">${cells.join('')}</div>
    <div class="legend"><span class="keys">${legend}<span><i style="background:#18241f"></i>${rest}</span></span><span>${present ? 'Ô mờ = ngoài range · ' : ''}Viền trắng = tay của bạn</span></div></div>`;
}
function comboCount(i: number) { const r = Math.floor(i / 13), c = i % 13; return r === c ? 6 : r < c ? 4 : 12; }

function cashSetupHTML(): string {
  const c = S.cashCfg;
  const opts: [string, string][] = [['gto', 'GTO'], ['nit', 'Nit (quá chặt)'], ['station', 'Calling station'], ['maniac', 'Maniac (LAG)'], ['expert', 'Expert'], ['random', 'Ngẫu nhiên']];
  const saved = loadCashSession();
  return `<div class="panel cash-setup"><h3>Bàn cash 6-max</h3>
    <div class="note" style="margin-bottom:12px">Bạn ngồi với 5 bot, blinds 0.5/1bb, không rake, tự top-up về stack đầu khi thấp hơn. Bot GTO dùng range preflop giải sẵn và solver turn/river; các kiểu khác lệch khỏi GTO theo cách riêng để bạn luyện khai thác.</div>
    <div class="cfg">
      <div class="cfg-row"><span>Stack</span><select data-cash="depth">${[50, 100, 200].map(d => `<option value="${d}" ${c.depth === d ? 'selected' : ''}>${d}bb</option>`).join('')}</select></div>
      ${BOT_NAMES.map((nm, i) => `<div class="cfg-row"><span>${nm}</span><select data-cash="p${i}">${opts.map(([v, l]) => `<option value="${v}" ${c.profiles[i] === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>`).join('')}
    </div>
    ${loadWallet() ? `<div class="note warn" style="margin-top:12px">Chip Cash của bạn đang ở bàn bạn bè. Rời bàn đó để chip về lại, rồi mới tạo được phiên mới (nếu không số chip mang sang sẽ không có chỗ về).</div>` : ''}
    <button class="btn primary" data-act="cash-start" style="margin-top:14px;width:100%" ${loadWallet() ? 'disabled' : ''}>Bắt đầu phiên mới</button>
    ${saved && S.cash ? `<button class="btn" data-act="cash-resume" style="margin-top:8px;width:100%">Quay lại phiên đang chơi</button>` : ''}
    <div class="ptypes">${(['gto', 'nit', 'station', 'maniac', 'expert'] as Profile[]).map(p => `<div><span class="ptag" style="--pc:${PROFILE_INFO[p].color}">${PROFILE_INFO[p].short}</span> ${PROFILE_INFO[p].exploit}</div>`).join('')}</div>
  </div>`;
}

function lineChart(series: { values: number[]; color: string; label: string }[]): string {
  const all = series.flatMap(x => x.values);
  if (Math.max(...series.map(x => x.values.length)) < 2) return '<div class="empty">Chơi vài ván để thấy biểu đồ.</div>';
  const W = 320, H = 120, n = Math.max(...series.map(x => x.values.length));
  const lo = Math.min(0, ...all), hi = Math.max(0, ...all);
  const span = hi - lo || 1;
  const X = (i: number) => (i / Math.max(1, n - 1)) * W;
  const Y = (v: number) => H - ((v - lo) / span) * H;
  const paths = series.map(x => `<path d="${x.values.map((v, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(v).toFixed(1)}`).join('')}" fill="none" stroke="${x.color}" stroke-width="2" vector-effect="non-scaling-stroke"/>`).join('');
  return `<div class="chart"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><line x1="0" x2="${W}" y1="${Y(0)}" y2="${Y(0)}" stroke="#3a4d45" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/>${paths}</svg>
    <div class="legend"><span class="keys">${series.map(x => `<span><i style="background:${x.color}"></i>${x.label} ${x.values.length ? (x.values[x.values.length - 1] >= 0 ? '+' : '') + x.values[x.values.length - 1].toFixed(1) + 'bb' : ''}</span>`).join('')}</span><span>${hi.toFixed(0)} / ${lo.toFixed(0)}bb</span></div></div>`;
}

function cashSessionHTML(): string {
  const c = S.cash;
  if (!c) return '';
  const hands = c.table.handNo;
  const net = c.net.length ? c.net[c.net.length - 1] : 0, ev = c.ev.length ? c.ev[c.ev.length - 1] : 0;
  const per = (x: number) => (hands ? (x / hands) * 100 : 0).toFixed(1);
  const rows = c.table.seats.map((x, i) => {
    const l = hudLine(x.hud);
    const prof = PROFILE_INFO[x.profile as Profile];
    const nb = c.table.netBB(i);
    return `<tr><td>${x.name}${i === 0 ? '' : ` <span class="ptag" style="--pc:${prof.color}">${prof.short}</span>`}</td><td class="num">${l.vpip.toFixed(0)}</td><td class="num">${l.pfr.toFixed(0)}</td><td class="num">${l.threeBet.toFixed(0)}</td><td class="num">${l.af.toFixed(1)}</td><td class="num ${nb >= 0 ? 'pos' : 'neg'}">${nb >= 0 ? '+' : ''}${nb.toFixed(0)}</td></tr>`;
  }).join('');
  return `<div class="panel"><h3><span class="grow">Phiên cash</span><button class="chip-toggle" data-act="cash-new">Bàn mới</button></h3>
    <div class="stats"><div><b>${hands}</b><span>Ván</span></div><div><b class="${net >= 0 ? 'pos' : 'neg'}">${per(net)}</b><span>bb/100</span></div><div><b>${per(ev)}</b><span>All-in EV</span></div><div><b>${net >= 0 ? '+' : ''}${net.toFixed(0)}</b><span>bb</span></div></div>
    ${lineChart([{ values: c.net, color: '#4fd1a5', label: 'Thắng thua' }, { values: c.ev, color: '#e6b450', label: 'All-in EV' }])}
    <div class="scroll" style="margin-top:10px"><table class="stt"><thead><tr><th>Người chơi</th><th class="num">VPIP</th><th class="num">PFR</th><th class="num">3bet</th><th class="num">AF</th><th class="num">bb</th></tr></thead><tbody>${rows}</tbody></table></div>
    ${loadWallet() ? `<div class="note warn" style="margin-top:6px">Một phần chip Cash đang ở bàn bạn bè. Phần đó không tính thắng thua cho tới khi bạn rời bàn; lúc đó chip còn lại về Cash và kết quả bạn bè được cộng/trừ vào đây.</div>` : ''}
    <div class="note" style="margin-top:6px">HUD trên ghế: VPIP/PFR/3bet · số ván. All-in EV thay kết quả các ván all-in trước river bằng phần equity kỳ vọng.</div>
    <div class="sim"><button class="btn" data-act="cash-sim" ${S.simText.startsWith('Đang') ? 'disabled' : ''}>Kiểm tra bot: mô phỏng 1.000 ván bot đấu bot</button>${S.simText ? `<div class="note">${S.simText}</div>` : ''}</div>
  </div>`;
}

async function runCashSim() {
  const c = S.cash;
  if (!c) return;
  const profiles = c.table.seats.map(x => x.profile as Profile);
  profiles[0] = 'gto';
  S.simText = 'Đang mô phỏng…';
  render();
  await new Promise(r => setTimeout(r, 30));
  const total = 1000, chunk = 100;
  const sums = profiles.map(() => ({ bb: 0, ev: 0 }));
  for (let done = 0; done < total; done += chunk) {
    const r = simulateCash(profiles, chunk, c.depth, rng);
    r.seats.forEach((x, i) => { sums[i].bb += x.bb100 * chunk / 100; sums[i].ev += x.ev100 * chunk / 100; });
    S.simText = `Đang mô phỏng… ${done + chunk}/${total} ván`;
    if (S.mode === 'cash') { const el = $('.sim .note'); if (el) el.textContent = S.simText; }
    await new Promise(r2 => setTimeout(r2, 0));
  }
  S.simText = `Kết quả ${total} ván (bb/100, ghế "Bạn" do bot GTO chơi): ` + profiles.map((p, i) => `${c.table.seats[i].name} [${PROFILE_INFO[p].short}] ${(sums[i].ev / total * 100).toFixed(0)}`).join(' · ') + '. Mẫu ngắn nên dao động lớn (±30bb/100); xu hướng cần thấy: bot GTO thắng các kiểu bot còn lại.';
  render();
}

function trainerHTML(): string {
  if (isPlay() && !S.set.trainer) {
    return `<div class="panel"><h3>Trainer</h3><div class="empty">Trainer đang tắt. Bật lại ở thanh trên để chấm từng quyết định.</div></div>`;
  }
  const h = S.hand;
  let hint = '';
  if (S.waitingHero && h) {
    if (S.showHint && S.advice) hint = `<div class="fb info"><div class="t">Gợi ý</div>${adviceHTML(S.advice, classOf(h.hole[S.heroSeat][0], h.hole[S.heroSeat][1]))}</div>`;
    else hint = `<button class="btn" data-act="hint" ${S.advice ? '' : 'disabled'}>${S.advice ? 'Xem gợi ý GTO' : 'Đang tính…'}</button>`;
  }
  const fb = S.lastFeedback;
  const fbHTML = fb ? `<div class="fb ${fb.grade}">
      <div class="t">${fb.title}</div>
      <div class="m">Ván ${fb.handNo} · ${STREET_NAMES[fb.street]} · ${fb.position} · ${fb.handName} · bạn chọn <b>${fb.chosen}</b></div>
      ${explainHTML({ grade: fb.grade, evLoss: fb.evLoss, chosen: fb.chosen, street: fb.street, advice: fb.advice, facts: fb.facts, basis: fb.basis }, liveOutcome())}
      ${adviceHTML(fb.advice, fb.advice.handClass, false)}
    </div>` : `<div class="empty">Chưa có quyết định nào. Mỗi lần bạn hành động, trainer sẽ chấm ở đây.</div>`;
  const cashView = S.mode === 'cash' || isCashDrill();
  const mttView = S.mode === 'mtt' && !!S.mtt;
  const st = mttView ? sumStats(S.mtt!.stats, S.mtt!.statsBB) : cashView ? S.statsBB : S.stats;
  const hist = (mttView ? S.mttHistory : S.history.filter(f => (unitOf(f.advice) === 'bb') === cashView)).slice(0, 25).map(f => `<div class="it"><span class="g ${f.grade}"></span><span>#${f.handNo} ${f.position} ${f.handName}: ${f.chosen}</span><span class="x">${f.grade === 'info' ? 'ước lượng' : f.evLoss > 0.005 ? '-' + fmtLoss(f.evLoss, unitOf(f.advice)) : f.grade === 'good' ? (f.basis ? 'Khai thác chuẩn' : f.advice.exact ? 'Chuẩn GTO' : 'Khớp solver') : GRADE_TEXT[f.grade]}</span></div>`).join('');
  return `<div class="panel"><h3><span class="grow">Trainer</span></h3>
    <div style="display:grid;gap:10px">${hint}${fbHTML}${faqHTML()}</div></div>
    <div class="panel"><h3>Phiên luyện</h3>
      <div class="stats"><div><b>${st.graded}</b><span>Đã chấm</span></div><div><b>${st.graded ? Math.round(st.good / st.graded * 100) : 0}%</b><span>Chuẩn</span></div><div><b>${st.mistakes}</b><span>Lỗi</span></div><div><b>${mttView ? mttLossText() : cashView ? st.evLoss.toFixed(1) + 'bb' : money(st.evLoss)}</b><span>EV mất</span></div></div>
      ${hist ? `<div class="history" style="margin-top:10px">${hist}</div>` : ''}
      <div class="note" style="margin-top:8px">${mttView
        ? `Giải 100 người: chấm theo ICM toàn giải (stack mọi bàn khác, các giải thưởng còn lại trên quỹ ${money(1000)}); spot preflop sâu trên 50bb chấm theo bb. Kết quả chỉ tính cho giải này, không vào thống kê chung.`
        : cashView
        ? 'Cash: chấm preflop theo solver 6-max (open, 3bet, 4bet, 5bet) và turn/river khi pot còn 2 người, EV tính bằng bb. Gợi ý khai thác không bị trừ điểm.'
        : `Chấm điểm các tình huống có solver: preflop (push/fold ≤15bb, mở và đối mặt open-raise 15–50bb, đối mặt 3bet all-in) và turn/river khi pot còn 2 người. Tình huống khác hiển thị gợi ý ước lượng. EV tính theo $ trên quỹ thưởng ${money(PRIZE_POOL)}.`}</div>
    </div>`;
}

function sumStats(a: SessionStats, b: SessionStats): SessionStats {
  return { graded: a.graded + b.graded, good: a.good + b.good, mistakes: a.mistakes + b.mistakes, evLoss: a.evLoss + b.evLoss };
}
/** MTT EV lost: $ (ICM spots) and bb (deep spots) side by side */
function mttLossText(): string {
  const a = S.mtt!.stats.evLoss, b = S.mtt!.statsBB.evLoss;
  if (b < 0.05) return money(a);
  if (a < 0.005) return b.toFixed(1) + 'bb';
  return `${money(a)}<small>+${b.toFixed(1)}bb</small>`;
}

function logHTML(): string {
  const h = S.hand;
  if (!h) return '';
  const lines: string[] = [];
  let st = -1;
  for (const a of h.log) {
    if (a.street !== st) { st = a.street; lines.push(`<div class="st">${STREET_NAMES[st]}${st > 0 ? ' · ' + h.board.slice(0, st === 1 ? 3 : st + 2).map(c => RANKS[rankOf(c)] + SUIT_SYMBOLS[suitOf(c)]).join(' ') : ''}</div>`); }
    const nm = S.names[a.seat];
    const txt = a.type === 'fold' ? 'fold' : a.type === 'check' ? 'check' : a.type === 'call' ? `call ${bbFmt(a.amount)}` :
      a.type === 'post-sb' ? `post SB ${bbFmt(a.amount)}` : a.type === 'post-bb' ? `post BB ${bbFmt(a.amount)}` : a.type === 'post-ante' ? `ante ${bbFmt(a.amount)}` :
      `${a.type} tới ${bbFmt(a.to)}`;
    lines.push(`<div>${nm}: ${txt}${a.allIn ? ' (all-in)' : ''}</div>`);
  }
  return `<div class="panel"><h3><span class="grow">Diễn biến ván</span></h3><div class="log">${lines.join('')}</div></div>`;
}

function drillConfigHTML(): string {
  const c = S.drillCfg;
  const kinds: [string, string][] = [['pf-open', 'Giải: mở push/fold (≤15bb)'], ['pf-call', 'Giải: gọi all-in (≤15bb)'], ['pre-open', 'Giải: mở 15–50bb'], ['pre-vsraise', 'Giải: đối mặt open-raise'],
    ['cash-rfi', 'Cash: RFI theo vị trí'], ['cash-vsopen', 'Cash: đối mặt open'], ['cash-vs3bet', 'Cash: đối mặt 3bet'], ['cash-bvb', 'Cash: blind vs blind']];
  const sel = (v: string | number, cur: string | number) => (String(v) === String(cur) ? 'selected' : '');
  return `<div class="panel"><h3>Tuỳ chỉnh tình huống</h3>
    <div class="cfg">
      <div class="cfg-row"><span>Dạng spot</span><div class="cfg-kinds">${kinds.map(([k, l]) => `<label class="ck"><input type="checkbox" data-cfg-kind="${k}" ${c.kinds.includes(k) ? 'checked' : ''}> ${l}</label>`).join('')}</div></div>
      <div class="cfg-row"><span>Số người (giải)</span><select data-cfg="players"><option value="0" ${sel(0, c.players)}>Ngẫu nhiên</option>${[3, 4, 5, 6].map(n => `<option value="${n}" ${sel(n, c.players)}>${n}</option>`).join('')}</select></div>
      <div class="cfg-row"><span>Vị trí của bạn</span><select data-cfg="position"><option value="" ${sel('', c.position)}>Ngẫu nhiên</option>${['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'].map(p => `<option ${sel(p, c.position)}>${p}</option>`).join('')}</select></div>
      <div class="cfg-row"><span>Stack cash</span><select data-cfg="cashDepth">${[50, 100, 200].map(d => `<option value="${d}" ${c.cashDepth === d ? 'selected' : ''}>${d}bb</option>`).join('')}</select></div>
      <div class="cfg-row"><span>Stack giải (bb)</span><div class="cfg-range"><input type="number" min="2" max="80" data-cfg="minBB" value="${c.minBB}"> – <input type="number" min="2" max="80" data-cfg="maxBB" value="${c.maxBB}"></div></div>
    </div>
    ${S.drillMsg ? `<div class="warn">${S.drillMsg}</div>` : ''}
    <button class="btn" data-act="next-drill" style="margin-top:10px;width:100%">Tạo tình huống mới</button>
    <div class="note" style="margin-top:10px">Giải: đáp án push/fold là Nash có ICM (chính xác theo mô hình), spot 15–50bb dùng preflop solver có ICM; payout 40/25/15/10/6/4%, BB ante. Cash: bàn 6 người, chip EV, range giải sẵn cho open/3bet/4bet/5bet (mô hình đơn giản hoá).</div>
  </div>`;
}

// ---------------- settings, install, dock ----------------
let installEvt: (Event & { prompt: () => Promise<void> }) | null = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e as typeof installEvt; if (S.settingsOpen) render(); });
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
async function doInstall() {
  if (!installEvt) return;
  try { await installEvt.prompt(); } catch { /* dismissed */ }
  installEvt = null;
  render();
}

function settingsHTML(): string {
  const st = S.set;
  const sel = (key: string, opts: [string | number, string][], cur: string | number) =>
    `<select data-set="${key}">${opts.map(([v, l]) => `<option value="${v}" ${String(v) === String(cur) ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const ck = (key: string, on: boolean, label: string) => `<label class="ck"><input type="checkbox" data-set="${key}" ${on ? 'checked' : ''}> ${label}</label>`;
  let install = '';
  if (isStandalone()) install = '<div class="note">Đang chạy như app đã cài.</div>';
  else if (installEvt) install = '<button class="btn primary" data-act="install">Cài lên máy (chơi offline)</button>';
  else if (isIOS()) install = '<div class="note">iPhone/iPad: mở bằng Safari, bấm nút Chia sẻ rồi chọn "Thêm vào MH chính" để cài như app.</div>';
  else if (location.protocol.startsWith('http')) install = '<div class="note">Trình duyệt chưa đề nghị cài đặt. Trên Chrome/Edge, dùng menu ⋮ → "Cài đặt ứng dụng".</div>';
  else install = '<div class="note">Đang mở từ file. Muốn cài như app và chơi offline, hãy mở bản PWA từ một địa chỉ https (xem README).</div>';
  return `<div class="modal-bg" data-act="settings-close"><div class="modal sheet" data-stop="1">
    <h2>Cài đặt</h2>
    <div class="cfg">
      <div class="cfg-row"><span>Trainer</span>${ck('trainer', st.trainer, 'Chấm từng quyết định')}</div>
      <div class="cfg-row"><span>Tốc độ bot</span>${sel('speed', [['slow', 'Chậm'], ['normal', 'Thường'], ['fast', 'Nhanh']], st.speed)}</div>
      <div class="cfg-row"><span>Sang ván mới</span>${sel('autoNext', [[0, 'Bấm tay'], [2, 'Tự động sau 2 giây'], [4, 'Tự động sau 4 giây']], st.autoNext)}</div>
      <div class="cfg-row"><span>Kiểu bot (Giải đấu)</span>${sel('tourBots', [['random', 'Ngẫu nhiên (ẩn kiểu)'], ['gto', 'Toàn GTO']], st.tourBots ?? 'random')}</div>
      <div class="note">Ngẫu nhiên: mỗi bot trong giải được chia một kiểu (GTO, Nit, Calling station, Maniac, Expert) nhưng không hiện ra, để bạn tự đọc đối thủ. Kiểu của từng bot hiện ở màn kết quả khi giải kết thúc. Áp dụng từ giải mới.</div>
      <div class="cfg-row"><span>Lật bài bot khi hết ván</span>${sel('revealBots', [['dealt', 'Mọi ván bạn được chia bài'], ['stayed', 'Chỉ khi bạn chưa fold'], ['off', 'Tắt (chỉ lật khi showdown)']], st.revealBots)}</div>
      <div class="cfg-row"><span>Đơn vị</span>${sel('unit', [['bb', 'Big blind (bb)'], ['chips', 'Chip']], st.unit)}</div>
      <div class="cfg-row"><span>Cây cược turn/river</span>${sel('tree', [['auto', 'Tự động (theo tốc độ máy)'], ['compact', 'Gọn, nhanh (turn 66%)'], ['full', 'Đầy đủ (33/75/125%, raise 2.5x)']], st.tree)}</div>
      <div class="note">${treeNote()}</div>
      <div class="cfg-row"><span>Solver flop (pot 2 người)</span>${sel('flop', [['auto', 'Tự động: dữ liệu giải trước, không có thì giải lúc chơi'], ['book', 'Chỉ dữ liệu giải trước (không chờ)'], ['solve', 'Luôn giải lúc chơi'], ['off', 'Tắt (policy theo equity như cũ)']], st.flop)}</div>
      <div class="cfg-row"><span>Khai thác bot (Cash)</span>${sel('exploit', [['grade', 'Tính và chấm theo khai thác'], ['show', 'Tính nhưng chấm theo GTO'], ['off', 'Tắt (chỉ gợi ý theo quy tắc)']], st.exploit)}</div>
      <div class="note">Gặp bot Nit / Station / Maniac trong pot 2 người, solver khoá chiến lược của bot theo đúng kiểu của nó rồi tìm nước lời nhất cho bạn ở flop, turn, river: khi nào bluff nhiều hơn, bỏ bluff, value bet mỏng, bắt bluff hay fold. Trainer hiện thêm cột Khai thác. Chấm theo khai thác áp dụng cả preflop (khoá cả bàn). Khi Solver flop là Tự động, flop gặp bot lệch được giải lúc chơi (chờ ~3 giây) thay vì dùng dữ liệu giải trước.</div>
      <div class="note">Dữ liệu giải trước có cho cash 100bb (70–140bb): pot mở đơn CO/BTN, UTG/HJ, SB vs BB và pot 3bet (blind 3bet vs CO/BTN, 3bet có vị trí), trên 29 flop mẫu, chiến lược theo nhóm tay. Spot khác (giải đấu, stack khác, vị trí khác) được giải lúc chơi, chờ khoảng 3 giây. Trong lời giải flop, turn chỉ có 1 size và river không cược (tính theo equity); turn và river được giải lại đầy đủ khi lá ra.</div>
      <div class="cfg-row"><span>Hiển thị</span><div class="cfg-kinds">${ck('fourColor', st.fourColor, 'Bộ bài 4 màu')}${ck('ffFold', st.ffFold, 'Tua nhanh khi bạn đã fold')}${ck('vibrate', st.vibrate, 'Rung khi tới lượt (điện thoại)')}${ck('posColor', st.posColor, 'Tô màu vị trí')}${ck('actionFx', st.actionFx, 'Hiệu ứng hành động')}</div></div>
    </div>
    <div style="display:grid;gap:8px;margin-top:6px">${install}</div>
    <div class="note">Phím tắt trên máy tính: F fold · C check/call · R raise · ← → khi xem lại ván.</div>
    <button class="btn" data-act="settings-close">Đóng</button>
  </div></div>`;
}

function treeNote(): string {
  const ms = knownDeviceSpeed();
  const speed = ms === null ? 'Chưa đo tốc độ máy' : `Máy này giải bài đo mẫu mất ${ms} ms (≤ ${FULL_TREE_MAX_BENCH_MS} ms thì Tự động dùng cây đầy đủ)`;
  const auto = ms === null ? '' : ms <= FULL_TREE_MAX_BENCH_MS ? ' → đang dùng cây đầy đủ' : ' → đang dùng cây gọn';
  return `Cây đầy đủ cho bot và trainer nhiều size hơn nhưng cần máy nhanh (giải turn ~2,6 giây). River luôn được giải lại với 33/75/125% và raise 2.5x. ${speed}${S.set.tree === 'auto' ? auto : ''}. <a href="#" data-act="rebench">Đo lại</a>`;
}

/** Keep page content clear of the fixed action dock on small screens. */
function syncDock() {
  const dock = $('.main > .actions');
  const h = dock && window.matchMedia('(max-width: 959px)').matches ? dock.getBoundingClientRect().height : 0;
  document.documentElement.style.setProperty('--dock-h', `${Math.ceil(h)}px`);
}
/** A text box has focus (the on-screen keyboard is probably up). */
function typingNow(): boolean {
  const a = document.activeElement;
  return a instanceof HTMLTextAreaElement || (a instanceof HTMLInputElement && !['range', 'checkbox', 'radio', 'button'].includes(a.type));
}
// The soft keyboard resizes the page on Android. Re-drawing the whole screen then replaces the text box
// being typed in, which closes the keyboard at once — so while typing, only the dock height is updated.
window.addEventListener('resize', () => {
  if (typingNow()) { syncDock(); return; }
  if (S.waitingHero || S.mode === 'pvp') render(); else syncDock();
});

// ---------------- review & stats ----------------
function handCardsText(cards: number[]): string {
  return cards.map(c => `<span class="mini ${'cdhs'[suitOf(c)]}">${RANKS[rankOf(c)]}${SUIT_SYMBOLS[suitOf(c)]}</span>`).join('');
}

function gradeDot(g: string) { return `<span class="g ${g}"></span>`; }

function reviewMainHTML(rec: HandRecord | null): string {
  if (!rec) {
    const list = S.histList;
    const histPanel = !list.length ? `<div class="panel"><h3>Lịch sử ván</h3><div class="empty">Chưa có ván nào. Chơi ở tab Giải đấu, mỗi ván xong sẽ được lưu ở đây (trên trình duyệt này).</div></div>` : (() => {
    const rows = list.map(r => {
      const pos = positionNamesFor(r)[r.heroSeat];
      const hole = [r.deck[holeIndex(r, r.heroSeat, 0)], r.deck[holeIndex(r, r.heroSeat, 1)]];
      const net = r.heroNet / r.bb;
      const dots = r.feedback.map(f => gradeDot(f.grade)).join('');
      // losses can be in $ (ICM spots) and bb (cash / deep tournament spots) within one hand: sum each unit apart
      const lossBy = (u: string) => r.feedback.reduce((a, f) => a + ((f.unit ?? (r.game === 'cash' ? 'bb' : '$')) === u ? f.evLoss : 0), 0);
      const lossTxt = ['$', 'bb'].map(u => [u, lossBy(u)] as const).filter(([, x]) => x > 0.05).map(([u, x]) => `-${fmtLoss(x, u)}`).join(' ');
      return `<button class="hrow" data-act="review-open" data-id="${r.id}">
        <span class="hn">#${r.handNo}<small>${r.game === 'cash' ? 'Cash' : 'L' + r.level}</small></span><span class="hp">${pos}</span><span class="hc">${handCardsText(hole)}</span>
        <span class="hnet ${net > 0 ? 'pos' : net < 0 ? 'neg' : ''}">${net > 0 ? '+' : ''}${net.toFixed(1)}bb</span>
        <span class="hd">${dots}${lossTxt ? `<small>${lossTxt}</small>` : ''}</span></button>`;
    }).join('');
    return `<div class="panel"><h3><span class="grow">Lịch sử ván (${list.length})</span><button class="chip-toggle" data-act="clear-data">Xoá dữ liệu</button></h3><div class="hlist">${rows}</div>
      <div class="note" style="margin-top:8px">Lưu tối đa 120 ván gần nhất. Chấm: ${gradeDot('good')} chuẩn ${gradeDot('mixed')} chấp nhận ${gradeDot('small')} sai nhẹ ${gradeDot('big')} sai nặng ${gradeDot('info')} ước lượng.</div></div>`;
    })();
    const mtt = S.mttList;
    const mttRows = mtt.map(r => {
      const pos = positionNamesFor(r)[r.heroSeat];
      const hole = [r.deck[holeIndex(r, r.heroSeat, 0)], r.deck[holeIndex(r, r.heroSeat, 1)]];
      const net = r.heroNet;
      return `<button class="hrow" data-act="review-open-mtt" data-id="${r.id}">
        <span class="hn">L${r.mtt.level}<small>${r.sb}/${r.bb}${r.ante ? '+' + r.ante : ''}</small></span><span class="hp">${pos}</span><span class="hc">${handCardsText(hole)}</span>
        <span class="hnet ${net > 0 ? 'pos' : net < 0 ? 'neg' : ''}">${net > 0 ? '+' : ''}${fmtChips(net, r.bb, 'chips')}</span>
        <span class="hd"><small>Bàn ${r.mtt.table + 1} · #${r.mtt.rank}/${r.mtt.alive}</small></span></button>`;
    }).join('');
    const mttPanel = `<div class="panel"><h3><span class="grow">Giải 100 người — 10 ván gần nhất</span>${mtt.length ? '<button class="chip-toggle" data-act="clear-mtt">Xoá</button>' : ''}</h3>
      ${mtt.length ? `<div class="hlist">${mttRows}</div>` : '<div class="empty">Chưa có ván nào.</div>'}</div>`;
    return histPanel + mttPanel;
  }
  const N = rec.actions.length;
  const step = Math.max(0, Math.min(N, S.reviewStep));
  S.reviewStep = step;
  const h = replayRecord(rec, step);
  const next = step < N ? rec.actions[step] : null;
  const pos = h.positionNames();
  const actText = (a: HandRecord['actions'][number]) => {
    const who = rec.names[a.seat];
    const t = a.type === 'bet' || a.type === 'raise' ? `${a.type} tới ${bbFmt(a.to ?? 0, rec.bb)}` : a.type;
    return `${who} (${pos[a.seat]}) ${t}`;
  };
  const view: TableView = { names: rec.names, slots: rec.slots, ghosts: rec.ghosts, heroSeat: rec.heroSeat, revealAll: S.reviewReveal, resultText: h.finished ? rec.resultText : '' };
  const fbHere = rec.feedback.find(f => f.decisionIdx === step);
  return `<div class="infobar"><span>Ván <b>#${rec.handNo}</b> · ${rec.game === 'cash' ? '<b>Cash</b> · 0.5/1bb' : `Level <b>${rec.level}</b> · <b>${fmtK(rec.sb)}/${fmtK(rec.bb)}</b> ante <b>${fmtK(rec.ante)}</b>`}</span>
      <span>${new Date(rec.ts).toLocaleString('vi-VN')}</span></div>
    ${tableHTML(h, view)}
    <div class="actions">
      <div class="review-now">${next ? `${fbHere ? '<b>Quyết định của bạn:</b> ' : 'Tiếp theo: '}${actText(next)}` : '<b>Kết thúc ván</b>'}</div>
      <div class="row">
        <button class="btn" data-act="review-first" ${step === 0 ? 'disabled' : ''}>⏮</button>
        <button class="btn" data-act="review-prev" ${step === 0 ? 'disabled' : ''}>◀</button>
        <button class="btn" data-act="review-next" ${step >= N ? 'disabled' : ''}>▶</button>
        <button class="btn" data-act="review-last" ${step >= N ? 'disabled' : ''}>⏭</button>
      </div>
      <div class="row">
        <button class="btn" data-act="review-back">← Danh sách</button>
        <button class="btn ${S.reviewReveal ? 'call' : ''}" data-act="review-reveal">${S.reviewReveal ? 'Đang hiện bài đối thủ' : 'Hiện bài đối thủ'}</button>
      </div>
      <div class="note">Bước ${step}/${N}</div>
    </div>`;
}

function storedFbHTML(f: StoredFeedback, rec?: HandRecord): string {
  const adv = adviceFromStored(f.advice);
  const outcome = rec && rec.bb > 0 ? { netBB: rec.heroNet / rec.bb } : null;
  return `<div class="fb ${f.grade}">
    <div class="t">${f.title}</div>
    <div class="m">${STREET_NAMES[f.street]} · ${f.position} · ${f.handName} · bạn chọn <b>${f.chosen}</b> · ${f.category}</div>
    ${explainHTML({ grade: f.grade, evLoss: f.evLoss, chosen: f.chosen, street: f.street, advice: adv, facts: f.facts, basis: f.basis }, outcome)}
    ${adviceHTML(adv, adv.handClass, false)}
  </div>`;
}

/** Result of the hand the last graded decision was made in (null while it is still being played). */
function liveOutcome(): Outcome | null {
  const h = S.fbHand;
  if (!h || h !== S.hand || !h.finished || !h.result || S.heroSeat < 0 || h.bb <= 0) return null;
  const net = h.result.net[S.heroSeat];
  return net === undefined ? null : { netBB: net / h.bb };
}

/** The "why this grade" text, the comparison of the actions, and (after the hand) result vs decision. */
function explainHTML(inp: ExplainInput, outcome: Outcome | null): string {
  const ex = explainDecision(inp, outcome);
  const unit = inp.advice.unit === 'bb' ? 'bb' : '$';
  const showTable = ex.rows.length > 1 && ex.rows.some(r => r.gap !== null);
  const xcol = ex.rows.some(r => r.xGap !== null);
  const gapTxt = (g: number | null, best: boolean) => (g === null ? '–' : best ? 'tốt nhất' : '−' + fmtLoss(g, unit));
  const xh = xcol ? `<th>Khai thác${inp.basis === 'exploit' ? ' (chấm)' : ''}</th>` : '';
  const table = showTable ? `<table class="xtable"><thead><tr><th>Nước đi</th><th>GTO chơi</th><th>EV GTO${xcol && inp.basis !== 'exploit' ? ' (chấm)' : ''}</th>${xh}</tr></thead><tbody>${ex.rows.map(r =>
    `<tr class="${r.mine ? 'mine' : ''}"><td>${escapeHTML(r.label)}${r.mine ? ' <i>◀ bạn</i>' : ''}</td><td>${Math.round(r.freq * 100)}%</td><td>${gapTxt(r.gap, r.best)}</td>${xcol ? `<td class="${r.xBest ? 'xbest' : ''}">${gapTxt(r.xGap, r.xBest)}</td>` : ''}</tr>`).join('')}</tbody></table>
    ${xcol ? '<div class="note">EV GTO: giả định đối thủ chơi cân bằng. Khai thác: đối thủ chơi đúng kiểu bot của nó, bạn chọn nước lời nhất ở mọi bước sau.</div>' : ''}` : '';
  const blocks = ex.blocks.map(b => `<div class="xb ${b.tone}"><b>${escapeHTML(b.head)}</b><p>${escapeHTML(b.text)}</p></div>`).join('');
  return `<div class="explain">${blocks}${table}</div>`;
}

function faqHTML(): string {
  const list = S.faqOpen ? `<div class="faq">${EXPLAIN_FAQ.map(x => `<div class="xb info"><b>${escapeHTML(x.q)}</b><p>${escapeHTML(x.a)}</p></div>`).join('')}</div>` : '';
  return `<button class="btn ghost" data-act="faq">${S.faqOpen ? 'Ẩn giải thích' : 'Vì sao trainer chấm vậy?'}</button>${list}`;
}

function reviewSideHTML(rec: HandRecord | null): string {
  let out = '';
  if (rec) {
    const step = Math.max(0, Math.min(rec.actions.length, S.reviewStep));
    const cur = rec.feedback.find(f => f.decisionIdx === step);
    const list = rec.feedback.map(f => `<button class="it linkish" data-act="review-step" data-step="${f.decisionIdx}">${gradeDot(f.grade)}<span>${STREET_NAMES[f.street]} · ${f.handName}: ${f.chosen}</span><span class="x">${f.grade === 'info' ? 'ước lượng' : f.evLoss > 0.005 ? '-' + fmtLoss(f.evLoss, f.unit ?? '$') : 'tốt'}</span></button>`).join('');
    out += `<div class="panel"><h3>Quyết định của bạn trong ván</h3>
      ${cur ? storedFbHTML(cur, rec) : `<div class="empty">${rec.feedback.length ? 'Bấm một quyết định bên dưới, hoặc đi tới bước có quyết định của bạn để xem chấm điểm.' : 'Ván này không có quyết định nào được trainer ghi lại.'}</div>`}
      ${list ? `<div class="history" style="margin-top:10px">${list}</div>` : ''}</div>`;
  }
  out += statsHTML();
  return out;
}

function statsHTML(): string {
  const st = S.allStats;
  const rows = CATEGORIES.filter(c => st[c]).map(c => {
    const x = st[c];
    const acc = x.n ? Math.round((x.good / x.n) * 100) : 0;
    const u = isCashCategory(c) ? 'bb' : '$';
    return `<tr><td>${c}</td><td class="num">${x.n}</td><td class="num"><span class="bar"><i style="width:${acc}%"></i></span>${acc}%</td><td class="num">${fmtLoss(x.evLoss, u)}</td><td class="num">${fmtLoss(x.n ? x.evLoss / x.n : 0, u)}</td></tr>`;
  }).join('');
  // biggest leaks across stored hands
  const leaks: { rec: HandRecord; f: StoredFeedback }[] = [];
  // compare $ and bb losses on one scale: $1 of a $1000 prize pool ≈ 1bb is a rough, display-only equivalence
  for (const r of S.histList) for (const f of r.feedback) if (f.evLoss > 0.05) leaks.push({ rec: r, f });
  leaks.sort((a, b) => b.f.evLoss - a.f.evLoss);
  const leakRows = leaks.slice(0, 6).map(({ rec, f }) => `<button class="it linkish" data-act="review-jump" data-id="${rec.id}" data-step="${f.decisionIdx}">${gradeDot(f.grade)}<span>#${rec.handNo} ${f.position} ${f.handName}: ${f.chosen} · ${f.category}</span><span class="x">-${fmtLoss(f.evLoss, f.unit ?? '$')}</span></button>`).join('');
  return `<div class="panel"><h3>Thống kê theo loại tình huống</h3>
    ${rows ? `<div class="scroll"><table class="stt"><thead><tr><th>Loại</th><th class="num">Số lần</th><th class="num">Chuẩn</th><th class="num">EV mất</th><th class="num">TB/lần</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="empty">Chưa có quyết định nào được chấm.</div>'}
    ${leakRows ? `<h3 style="margin-top:14px">Lỗi tốn nhất (trong các ván đã lưu)</h3><div class="history">${leakRows}</div>` : ''}
    <div class="note" style="margin-top:8px">Cộng dồn mọi phiên trên trình duyệt này, gồm cả Luyện spot. "Chuẩn" gồm cả quyết định chấp nhận được (chênh EV dưới $0,50).</div>
  </div>`;
}

function positionNamesFor(r: HandRecord): string[] {
  return new Hand({ stacks: r.stacks, button: r.button, sb: r.sb, bb: r.bb, ante: r.ante, deck: r.deck }).positionNames();
}
// ---------------- events ----------------
app.addEventListener('click', e => {
  const el = (e.target as HTMLElement).closest('[data-act],[data-size],[data-opt],[data-stop]') as HTMLElement | null;
  if (!el || el.dataset.stop) return;
  if (S.mode === 'pvp' && pvpClick(el, app)) return;
  if (el.dataset.opt !== undefined && S.advice) {
    const opts = [...S.advice.options].sort((x, y) => (x.key === 'fold' ? -1 : y.key === 'fold' ? 1 : 0));
    const o = opts[Number(el.dataset.opt)];
    if (o) heroAct(o.action);
    return;
  }
  if (el.dataset.size) { S.raiseTo = Number(el.dataset.size); updateRaiseLabels(); const sl = $<HTMLInputElement>('#raise-slider'); if (sl) sl.value = String(S.raiseTo); return; }
  const act = el.dataset.act!;
  const h = S.hand;
  switch (act) {
    case 'fold': heroAct({ type: 'fold' }); break;
    case 'check': heroAct({ type: 'check' }); break;
    case 'call': heroAct({ type: 'call' }); break;
    case 'raise': heroAct({ type: 'raise', to: S.raiseTo }); break;
    case 'allin': if (h) heroAct({ type: 'raise', to: h.legal().maxTo }); break;
    case 'hint': S.showHint = true; render(); break;
    case 'faq': S.faqOpen = !S.faqOpen; render(); break;
    case 'next-hand': nextHand(); break;
    case 'new-tour': newTournament(); break;
    case 'mode-tour': if (S.modal && S.mode === 'tour') newTournament(); else enterTour(); break;
    case 'kind-ft': enterFinalTable(); break;
    case 'kind-mtt': enterMtt(); break;
    case 'mtt-start': case 'mtt-new': newMtt(); break;
    case 'mtt-lobby': if (S.mtt) { S.mttLobby = S.mttLobby ?? 'rank'; render(); if (S.mttLobby === 'blinds') scrollLevel(); } break;
    case 'mtt-lobby-close': S.mttLobby = null; render(); break;
    case 'mtt-ltab': S.mttLobby = (el.dataset.tab as typeof S.mttLobby) ?? 'rank'; render(); if (S.mttLobby === 'blinds') scrollLevel(); break;
    case 'mtt-result': S.mttResult = true; render(); break;
    case 'mtt-ff': mttFastForward(); break;
    case 'mode-drill': enterDrill(); break;
    case 'mode-review': enterReview(); break;
    case 'mode-pvp': enterPvp(); break;
    case 'mode-cash': enterCash(); break;
    case 'cash-start': if (loadWallet()) break; saveCashConfig(S.cashCfg); startCash(); break;
    case 'cash-resume': S.cashSetup = false; if (!resumePlay('cash')) nextHand(); break;
    case 'cash-new': leavePlay(); S.cashSetup = true; S.mode = 'cash'; render(); break;
    case 'cash-sim': runCashSim(); break;
    case 'modal-review': S.modal = null; S.mttResult = false; enterReview(); break;
    case 'review-open': S.reviewId = Number(el.dataset.id); S.reviewMtt = false; S.reviewStep = 0; render(); break;
    case 'review-jump': S.reviewId = Number(el.dataset.id); S.reviewMtt = false; S.reviewStep = Number(el.dataset.step); render(); break;
    case 'review-open-mtt': S.reviewId = Number(el.dataset.id); S.reviewMtt = true; S.reviewStep = 0; render(); break;
    case 'clear-mtt':
      if (window.confirm('Xoá 10 ván giải 100 người đã lưu? Không thể hoàn tác.')) { clearMttRecent(); S.mttList = []; render(); }
      break;
    case 'review-step': S.reviewStep = Number(el.dataset.step); render(); break;
    case 'review-back': S.reviewId = null; S.reviewMtt = false; render(); break;
    case 'review-first': S.reviewStep = 0; render(); break;
    case 'review-prev': S.reviewStep = Math.max(0, S.reviewStep - 1); render(); break;
    case 'review-next': S.reviewStep++; render(); break;
    case 'review-last': S.reviewStep = 9999; render(); break;
    case 'review-reveal': S.reviewReveal = !S.reviewReveal; render(); break;
    case 'clear-data': clearAll(); S.histList = []; S.allStats = {}; render(); break;
    case 'next-drill': newDrill(); break;
    case 'toggle-trainer': S.set.trainer = !S.set.trainer; saveSettings(S.set); render(); break;
    case 'settings': S.settingsOpen = true; render(); break;
    case 'rebench': e.preventDefault(); resetDeviceSpeed(); deviceSpeed().then(() => render()); render(); break;
    case 'settings-close': S.settingsOpen = false; render(); break;
    case 'install': doInstall(); break;
    case 'sizing-open': S.sizingOpen = true; render(); break;
    case 'sizing-close': S.sizingOpen = false; render(); break;
  }
});

app.addEventListener('change', e => {
  const el = e.target as HTMLInputElement;
  if (el.dataset.set) {
    const k = el.dataset.set as keyof Settings;
    const st = { ...S.set } as Record<string, unknown>;
    if (el.type === 'checkbox') st[k] = el.checked;
    else if (k === 'autoNext') st[k] = Number(el.value);
    else st[k] = el.value;
    S.set = st as unknown as Settings;
    saveSettings(S.set);
    if (k === 'tree') applyTree();
    if (k === 'flop') setFlopMode(S.set.flop as FlopMode);
    render();
    return;
  }
  if (el.dataset.cash) {
    const k = el.dataset.cash;
    const c = { ...S.cashCfg, profiles: S.cashCfg.profiles.slice() };
    if (k === 'depth') c.depth = Number(el.value);
    else c.profiles[Number(k.slice(1))] = el.value;
    S.cashCfg = c;
    saveCashConfig(c);
    return;
  }
  const c = { ...S.drillCfg };
  if (el.dataset.cfgKind) {
    const k = el.dataset.cfgKind;
    c.kinds = el.checked ? [...new Set([...c.kinds, k])] : c.kinds.filter(x => x !== k);
  } else if (el.dataset.cfg) {
    const key = el.dataset.cfg as keyof DrillConfig;
    if (key === 'position') c.position = el.value;
    else if (key === 'players') c.players = Number(el.value);
    else if (key === 'cashDepth') c.cashDepth = Number(el.value);
    else if (key === 'minBB' || key === 'maxBB') c[key] = Math.max(2, Math.min(80, Number(el.value) || 2));
  } else return;
  if (c.minBB > c.maxBB) [c.minBB, c.maxBB] = [c.maxBB, c.minBB];
  S.drillCfg = c;
  saveDrillConfig(c);
});

document.addEventListener('keydown', e => {
  if (S.mode === 'pvp') { pvpKey(e); return; }
  if (S.mode === 'review' && S.reviewId !== null) {
    if (e.key === 'ArrowRight') { S.reviewStep++; render(); }
    else if (e.key === 'ArrowLeft') { S.reviewStep = Math.max(0, S.reviewStep - 1); render(); }
    return;
  }
  if (!S.waitingHero || !S.hand) return;
  const L = S.hand.legal();
  if (e.key === 'f' && L.canFold) heroAct({ type: 'fold' });
  else if (e.key === 'c') heroAct({ type: L.canCheck ? 'check' : 'call' });
  else if (e.key === 'r' && L.canRaise && (S.mode === 'tour' || S.mode === 'mtt')) heroAct({ type: 'raise', to: S.raiseTo });
});

if (import.meta.env.MODE === 'pwa' && 'serviceWorker' in navigator && location.protocol.startsWith('http') && window.top === window) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('./sw.js').catch(() => { /* offline cache unavailable */ }); });
}

function applyTree() {
  setTreeMode(S.set.tree as TreeMode);
  // measure the device once in the background so the first turn solve doesn't wait for it
  if (S.set.tree === 'auto' && knownDeviceSpeed() === null) setTimeout(() => { deviceSpeed().then(() => { if (S.settingsOpen) render(); }); }, 1500);
}
applyTree();
setFlopMode((S.set.flop ?? 'auto') as FlopMode);

initPvp({
  render: () => render(),
  settings: () => ({ unit: S.set.unit, posColor: S.set.posColor, vibrate: S.set.vibrate, actionFx: S.set.actionFx }),
  isActive: () => S.mode === 'pvp',
  cash: cashPort,
});
// the Giải đấu tab opens the tournament played last (the 100-player one resumes from its save)
if (S.tourKind === 'mtt') { S.mode = 'review'; enterMtt(); } else newTournament();
if (pvpLinkCode()) enterPvp(); // opened from an invite link (?room=CODE)
