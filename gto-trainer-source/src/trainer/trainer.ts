import type { Action, Hand } from '../engine/game';
import type { Advice } from '../bot/advisor';
import { className } from '../gto/handclass';
import { STRENGTH_PCT } from '../gto/equity';
import { evaluate } from '../engine/evaluator';
import { CATEGORY_NAMES_VI, categoryOf } from '../engine/evaluator';
import { PRIZE_POOL } from '../engine/tournament';

export type Grade = 'good' | 'mixed' | 'small' | 'big' | 'info';

/** Plain numbers about the spot at the moment of the decision (before the action), used to explain the grade. */
export interface DecisionFacts {
  /** pot including every bet on the street, in bb */
  potBB: number;
  toCallBB: number;
  /** equity needed to break even on a call (0..1); null when there is nothing to call */
  need: number | null;
  /** the bet you face as a share of the pot before it; null unless you face the first bet of the street */
  betPct: number | null;
  /** effective stack ÷ pot (postflop) */
  spr: number | null;
  /** name of your made hand on this board (postflop) */
  made?: string;
  /** preflop: your hand is in the top X (0..1) of starting hands */
  pctTop?: number;
}

export interface Feedback {
  handNo: number;
  street: number;
  handName: string;
  position: string;
  chosen: string;
  grade: Grade;
  title: string;
  detail: string;
  evLoss: number; // $ (prize pool units)
  advice: Advice;
  facts?: DecisionFacts;
  /** graded against the EV vs the bots (best response) instead of GTO */
  basis?: 'exploit';
}

export interface SessionStats {
  graded: number;
  good: number;
  mistakes: number;
  evLoss: number;
}

export const GRADE_TEXT: Record<Grade, string> = {
  good: 'Chuẩn GTO',
  mixed: 'Chấp nhận (chênh EV rất nhỏ)',
  small: 'Sai nhẹ',
  big: 'Sai nặng',
  info: 'Ước lượng',
};

const fmt$ = (x: number) => (x >= 0 ? '' : '-') + '$' + Math.abs(x).toFixed(2);

/** Which advice option an action corresponds to. */
export function matchOption(h: Hand, a: Action): string {
  const L = h.legal();
  if (a.type === 'fold') return L.canFold ? 'fold' : 'check';
  if (a.type === 'check') return 'check';
  if (a.type === 'call') return L.toCall === 0 ? 'check' : 'call';
  const to = Math.min(L.maxTo, Math.max(L.minTo, a.to ?? L.minTo));
  if (to >= L.maxTo) return 'allin';
  return L.isBet ? 'bet' : 'raise';
}

/** Facts about the spot (call before the action is applied). */
export function decisionFacts(h: Hand, seat: number, advice: Advice): DecisionFacts {
  const L = h.legal();
  const bb = h.bb;
  const pot = h.pot;
  const toCall = L.toCall;
  const need = toCall > 0 ? toCall / (pot + toCall) : null;
  const betPct = h.street > 0 && toCall > 0 && h.streetBet[seat] === 0 && pot - toCall > 0 ? toCall / (pot - toCall) : null;
  const facts: DecisionFacts = { potBB: pot / bb, toCallBB: toCall / bb, need, betPct, spr: null };
  if (h.street > 0 && pot > 0) {
    let opp = 0;
    for (let i = 0; i < h.n; i++) if (i !== seat && !h.folded[i]) opp = Math.max(opp, h.stacks[i]);
    facts.spr = Math.min(h.stacks[seat], opp) / pot;
    if (h.board.length >= 3) {
      try { facts.made = CATEGORY_NAMES_VI[categoryOf(evaluate([...h.hole[seat], ...h.board]))]; } catch { /* leave unnamed */ }
    }
  } else if (h.street === 0) {
    facts.pctTop = STRENGTH_PCT[advice.handClass];
  }
  return facts;
}

/** EVs to grade with: vs the bots when asked and available (aligned with the options), else null (GTO). */
export function exploitEVs(advice: Advice, basis: 'gto' | 'exploit'): number[] | null {
  const x = advice.exploit?.optEvs;
  if (basis !== 'exploit' || advice.source !== 'solver' || !x || x.length !== advice.options.length || !x.every(Number.isFinite)) return null;
  return x;
}

export function gradeDecision(h: Hand, seat: number, a: Action, advice: Advice, handNo: number, basis: 'gto' | 'exploit' = 'gto'): Feedback {
  const key = matchOption(h, a);
  const handName = className(advice.handClass);
  const position = h.positionNames()[seat];
  const base = { handNo, street: h.street, handName, position, advice, facts: decisionFacts(h, seat, advice) };
  const chosenOpt = closestOption(h, seat, a, key, advice)
    // a call that puts us all-in is the same as the "call" option in push/fold spots
    ?? (key === 'allin' ? advice.options.find(o => o.key === 'call') : undefined);
  const chosenLabel = chosenOpt?.label ?? labelOf(key);

  if (advice.source === 'solver') {
    const isBB = advice.unit === 'bb';
    const scale = isBB ? 1 : PRIZE_POOL;
    const fmtU = (x: number) => (isBB ? `${x >= 0 ? '' : '-'}${Math.abs(x).toFixed(2)}bb` : fmt$(x));
    const [tGood, tMixed, tSmall] = isBB ? [0.05, 0.25, 1] : [0.1, 0.5, 2];
    const xEVs = exploitEVs(advice, basis);
    const evOf = (o: Advice['options'][number]) => (xEVs ? xEVs[advice.options.indexOf(o)] : o.ev);
    const best = advice.options.reduce((m, o) => Math.max(m, evOf(o) ?? -Infinity), -Infinity);
    const strat = advice.options.map(o => `${o.label} ${(o.freq * 100).toFixed(0)}%`).join(' · ');
    const evs = advice.options.map(o => `${o.label} ${fmtU((o.ev ?? 0) * scale)}`).join(' · ');
    const exploit = advice.exploit ? ` Khai thác: ${advice.exploit.note}` : '';
    if (!chosenOpt) {
      return {
        ...base, chosen: chosenLabel, grade: 'info', evLoss: 0,
        title: 'Ngoài mô hình solver',
        detail: `Bạn chọn ${chosenLabel}. Mô hình chỉ có: ${strat}. EV: ${evs}.${exploit}`,
      };
    }
    const loss = Math.max(0, (best - (evOf(chosenOpt) ?? best)) * scale);
    let grade: Grade;
    if (loss < tGood) grade = 'good';
    else if (loss < tMixed) grade = 'mixed';
    else if (loss < tSmall) grade = 'small';
    else grade = 'big';
    const title = xEVs
      ? (grade === 'good' ? 'Khai thác chuẩn' : `${GRADE_TEXT[grade]} (khai thác): mất ${fmtU(loss)}`)
      : grade === 'good' ? (advice.exact ? GRADE_TEXT.good : 'Khớp solver') : `${GRADE_TEXT[grade]}: mất ${fmtU(loss)}`;
    let sizeNote = '';
    if ((key === 'raise' || key === 'bet') && chosenOpt.action.to && a.to) {
      const L = h.legal();
      const mine = Math.min(L.maxTo, Math.max(L.minTo, a.to)), model = chosenOpt.action.to;
      const sizes = advice.options.filter(o => o.key === key).length;
      if (Math.abs(mine - model) > Math.max(0.3 * h.bb, 0.08 * model)) {
        sizeNote = sizes > 1
          ? ` Size bạn chọn (${(mine / h.bb).toFixed(1)}bb) không có trong cây, chấm theo size gần nhất: ${chosenOpt.label} (${(model / h.bb).toFixed(1)}bb).`
          : ` Size bạn chọn khác mô hình (${(model / h.bb).toFixed(1)}bb), EV tính theo size mô hình.`;
      }
    }
    const xs = xEVs ? ` EV trước bot (chấm theo cột này): ${advice.options.map((o, i) => `${o.label} ${fmtU(xEVs[i] * scale)}`).join(' · ')}.` : '';
    return {
      ...base, chosen: chosenLabel, grade, evLoss: loss, title, ...(xEVs ? { basis: 'exploit' as const } : {}),
      detail: `${advice.note}. GTO: ${strat}. EV (${isBB ? 'bb' : '$ giải thưởng'}): ${evs}.${xs}${sizeNote}${xEVs ? '' : exploit}`,
    };
  }
  const strat = advice.options.map(o => `${o.label} ${(o.freq * 100).toFixed(0)}%`).join(' · ');
  const agrees = (chosenOpt?.freq ?? 0) >= 0.25;
  return {
    ...base, chosen: chosenLabel, grade: 'info', evLoss: 0,
    title: agrees ? 'Khớp bot ước lượng' : 'Khác bot ước lượng',
    detail: `${advice.note}. Bot: ${strat}. (Chưa có solver cho tình huống này nên không chấm điểm.)`,
  };
}

/** The advice option an action maps to; among several sizes of the same kind, the closest one (by chips added). */
export function closestOption(h: Hand, seat: number, a: Action, key: string, advice: Advice): Advice['options'][number] | undefined {
  const same = advice.options.filter(o => o.key === key);
  if (same.length <= 1 || (key !== 'bet' && key !== 'raise')) return same[0];
  const L = h.legal();
  const base = h.streetBet[seat];
  const mine = Math.min(L.maxTo, Math.max(L.minTo, a.to ?? L.minTo)) - base;
  let best = same[0], bd = Infinity;
  for (const o of same) {
    const d = Math.abs(Math.log(((o.action.to ?? 0) - base + 1) / (mine + 1)));
    if (d < bd) { bd = d; best = o; }
  }
  return best;
}

function labelOf(key: string): string {
  return ({ fold: 'Fold', check: 'Check', call: 'Call', allin: 'All-in', raise: 'Raise', bet: 'Bet' } as Record<string, string>)[key] ?? key;
}

export function updateStats(s: SessionStats, f: Feedback): SessionStats {
  if (f.grade === 'info') return s;
  return {
    graded: s.graded + 1,
    good: s.good + (f.grade === 'good' || f.grade === 'mixed' ? 1 : 0),
    mistakes: s.mistakes + (f.grade === 'small' || f.grade === 'big' ? 1 : 0),
    evLoss: s.evLoss + f.evLoss,
  };
}
