import type { Action, Hand } from '../engine/game';
import type { Advice } from '../bot/advisor';
import { className } from '../gto/handclass';
import { PRIZE_POOL } from '../engine/tournament';

export type Grade = 'good' | 'mixed' | 'small' | 'big' | 'info';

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

export function gradeDecision(h: Hand, seat: number, a: Action, advice: Advice, handNo: number): Feedback {
  const key = matchOption(h, a);
  const handName = className(advice.handClass);
  const position = h.positionNames()[seat];
  const base = { handNo, street: h.street, handName, position, advice };
  const chosenOpt = advice.options.find(o => o.key === key)
    // a call that puts us all-in is the same as the "call" option in push/fold spots
    ?? (key === 'allin' ? advice.options.find(o => o.key === 'call') : undefined);
  const chosenLabel = chosenOpt?.label ?? labelOf(key);

  if (advice.source === 'solver') {
    const isBB = advice.unit === 'bb';
    const scale = isBB ? 1 : PRIZE_POOL;
    const fmtU = (x: number) => (isBB ? `${x >= 0 ? '' : '-'}${Math.abs(x).toFixed(2)}bb` : fmt$(x));
    const [tGood, tMixed, tSmall] = isBB ? [0.05, 0.25, 1] : [0.1, 0.5, 2];
    const best = advice.options.reduce((m, o) => Math.max(m, o.ev ?? -Infinity), -Infinity);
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
    const loss = Math.max(0, (best - (chosenOpt.ev ?? best)) * scale);
    let grade: Grade;
    if (loss < tGood) grade = 'good';
    else if (loss < tMixed) grade = 'mixed';
    else if (loss < tSmall) grade = 'small';
    else grade = 'big';
    const title = grade === 'good' ? (advice.exact ? GRADE_TEXT.good : 'Khớp solver') : `${GRADE_TEXT[grade]}: mất ${fmtU(loss)}`;
    let sizeNote = '';
    if (key === 'raise' && chosenOpt.action.to && a.to && Math.abs(a.to - chosenOpt.action.to) > 0.3 * h.bb) {
      sizeNote = ` Size bạn chọn khác mô hình (${(chosenOpt.action.to / h.bb).toFixed(1)}bb), EV tính theo size mô hình.`;
    }
    return {
      ...base, chosen: chosenLabel, grade, evLoss: loss, title,
      detail: `${advice.note}. GTO: ${strat}. EV (${isBB ? 'bb' : '$ giải thưởng'}): ${evs}.${sizeNote}${exploit}`,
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
