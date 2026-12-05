/**
 * Plain-language explanation of a graded decision (Vietnamese).
 *
 * The grade is about the decision, not the hand's result: it compares the EV of the action you took with
 * the EV of the best action, averaged over every time you would face this exact spot. The explanation
 * spells that out with the numbers of the spot, and — once the hand is over — says why the result
 * can disagree with the grade.
 *
 * Pure functions on plain data, so the same text works live, in the hand review and in tests.
 */
import type { Advice, AdviceOption } from '../bot/advisor';
import type { DecisionFacts, Grade } from './trainer';
import { PRIZE_POOL } from '../engine/tournament';
import { exploitLesson, exploitPicks, PROFILE_SHORT } from './exploitLesson';

export type Tone = 'good' | 'warn' | 'bad' | 'info';

export interface ExplainBlock { head: string; text: string; tone: Tone }

/** One line of the comparison table of the actions. */
export interface ExplainRow {
  label: string;
  /** how often GTO plays it (0..1) */
  freq: number;
  /** EV below the best action, in display units (0 for the best one); null when the spot has no EVs */
  gap: number | null;
  best: boolean;
  mine: boolean;
  /** EV below the best action vs the bot(s) (exploit column); null when there is no exploit data */
  xGap: number | null;
  /** best action vs the bot(s) */
  xBest: boolean;
}

export interface ExplainInput {
  grade: Grade;
  /** EV lost, in display units ($ for tournaments, bb for cash) */
  evLoss: number;
  /** label of the action you took */
  chosen: string;
  street: number;
  advice: Pick<Advice, 'options' | 'source' | 'kind' | 'unit' | 'game' | 'exact' | 'equity' | 'quality' | 'exploit'>;
  facts?: DecisionFacts;
  /** the grade is against the EV vs the bot(s), not GTO */
  basis?: 'exploit';
}

export interface Explanation { rows: ExplainRow[]; blocks: ExplainBlock[] }

/** What happened in the hand after the decision, in bb (positive = you won). */
export interface Outcome { netBB: number }

const pct = (x: number) => `${Math.round(x * 100)}%`;
const num = (x: number, d = 1) => String(Math.round(x * 10 ** d) / 10 ** d);

function unitFmt(unit: 'bb' | '$') {
  return (x: number) => {
    const a = Math.abs(x);
    return unit === 'bb' ? `${num(a, a >= 100 ? 0 : a >= 10 ? 1 : 2)}bb` : `$${a.toFixed(2)}`;
  };
}

function bestOf(options: AdviceOption[] | Advice['options']): { best: Advice['options'][number] | null; hasEV: boolean } {
  const withEV = options.filter(o => o.ev !== undefined && Number.isFinite(o.ev));
  if (!withEV.length) return { best: null, hasEV: false };
  return { best: withEV.reduce((m, o) => (o.ev! > m.ev! ? o : m)), hasEV: true };
}

/** Rough size of the solver's error on one decision (bb), when it can be told. */
function noiseOf(a: ExplainInput['advice']): number | null {
  const q = a.quality;
  if (!q || (a.unit ?? '$') !== 'bb' || q.potBB === undefined) return null;
  if (q.kind === 'book') return 0.05 * q.potBB;
  return q.conv !== undefined ? q.conv * q.potBB : null;
}

export function explainDecision(inp: ExplainInput, outcome?: Outcome | null): Explanation {
  const { advice, facts, grade } = inp;
  const unit: 'bb' | '$' = advice.unit === 'bb' ? 'bb' : '$';
  const scale = unit === 'bb' ? 1 : PRIZE_POOL;
  const fmtU = unitFmt(unit);
  const { best, hasEV } = bestOf(advice.options);
  const mineOpt = advice.options.find(o => o.label === inp.chosen);
  const blocks: ExplainBlock[] = [];
  const ex = advice.exploit;
  const xs = ex?.optEvs && ex.optEvs.length === advice.options.length && ex.optEvs.every(Number.isFinite) ? ex.optEvs : null;
  const xBestV = xs ? Math.max(...xs) : 0;
  const xBestI = xs ? xs.indexOf(xBestV) : -1;
  const rows: ExplainRow[] = advice.options.map((o, i) => ({
    label: o.label, freq: o.freq,
    gap: hasEV && o.ev !== undefined && best ? Math.max(0, (best.ev! - o.ev) * scale) : null,
    best: !!best && o === best, mine: o === mineOpt,
    xGap: xs ? Math.max(0, (xBestV - xs[i]) * scale) : null,
    xBest: i === xBestI,
  }));
  const byExploit = inp.basis === 'exploit' && !!xs;
  const botName = ex?.kind === 'postflop' ? (PROFILE_SHORT[ex.profile ?? ''] ?? 'bot') : 'các bot trên bàn';
  const xBestOpt = xBestI >= 0 ? advice.options[xBestI] : null;

  // ---- not graded: no solver model for this spot, or your action is not in it
  if (grade === 'info' || advice.source !== 'solver' || !mineOpt || !best) {
    const inModel = advice.source === 'solver' && !mineOpt;
    blocks.push({
      head: 'Vì sao chưa chấm điểm', tone: 'info',
      text: inModel
        ? `Nước bạn chọn (${inp.chosen}) không có trong mô hình solver cho tình huống này; mô hình chỉ có: ${advice.options.map(o => `${o.label} ${pct(o.freq)}`).join(', ')}. Vì vậy trainer không trừ điểm. Bảng bên dưới cho thấy các nước trong mô hình hơn kém nhau bao nhiêu.`
        : 'Tình huống này nằm ngoài mô hình solver (ví dụ pot có từ 3 người, hoặc spot chưa có lời giải), nên trainer chỉ đưa gợi ý ước lượng và không trừ điểm. Hãy xem gợi ý như ý tưởng tham khảo, không phải đáp án.',
    });
    return { rows, blocks };
  }

  const loss = inp.evLoss;
  const eq = advice.equity;
  const fold = /fold/i.test(inp.chosen);

  // ---- 1) verdict
  if (byExploit && xBestOpt) {
    const gtoPick = exploitPicks(advice.options, ex!);
    const gtoLabel = gtoPick ? advice.options[gtoPick.bg].label : best.label;
    if (grade === 'good' || grade === 'mixed') {
      blocks.push({
        head: grade === 'good' ? 'Khai thác đúng' : 'Chấp nhận được', tone: 'good',
        text: grade === 'good'
          ? `${inp.chosen} là nước lời nhất trước ${botName} (chấm theo EV khai thác, không theo GTO).${mineOpt.label !== gtoLabel ? ` GTO chọn ${gtoLabel}, nhưng ${botName} chơi lệch nên nước của bạn lời hơn.` : ''}`
          : `${inp.chosen} kém ${xBestOpt.label} khoảng ${fmtU(loss)} trước ${botName}: gần như ngang nhau.`,
      });
    } else {
      blocks.push({
        head: grade === 'big' ? 'Sai nặng (khai thác)' : 'Sai nhẹ (khai thác)', tone: grade === 'big' ? 'bad' : 'warn',
        text: `Trước ${botName}, ${inp.chosen} kém ${xBestOpt.label} ${fmtU(loss)} EV mỗi lần.${mineOpt.label === gtoLabel ? ` Đây là nước GTO: không sai về lý thuyết, nhưng bỏ lỡ tiền mà ${botName} để lại.` : ''} Trainer đang chấm theo khai thác (đổi trong ⚙ Cài đặt).`,
      });
    }
  } else if (grade === 'good') {
    blocks.push({
      head: 'Vì sao chuẩn', tone: 'good',
      text: `${inp.chosen} khớp chiến lược GTO${mineOpt.freq > 0 ? ` (solver chơi nước này ${pct(mineOpt.freq)} số lần)` : ''}.${advice.exact ? ' Đây là đáp án chính xác của mô hình.' : ''} Nghĩa là về lâu dài không có nước nào lời hơn đáng kể.`,
    });
  } else if (grade === 'mixed') {
    blocks.push({
      head: 'Chấp nhận được', tone: 'good',
      text: `${inp.chosen} kém ${best.label} khoảng ${fmtU(loss)} — nhỏ tới mức solver coi hai nước gần như ngang nhau. Không cần lo.`,
    });
  } else {
    blocks.push({
      head: grade === 'big' ? 'Vì sao bị chấm sai nặng' : 'Vì sao bị chấm sai nhẹ', tone: grade === 'big' ? 'bad' : 'warn',
      text: `${inp.chosen} có EV thấp hơn ${best.label} ${fmtU(loss)}. EV là kết quả trung bình: nếu gặp đúng tình huống này 100 lần và lần nào cũng chọn ${inp.chosen}, bạn mất khoảng ${fmtU(loss * 100)} so với chơi chuẩn. Điểm này chấm quyết định, không chấm việc ván này thắng hay thua.`,
    });
  }

  // ---- 2) numbers of the spot
  if (facts) {
    const parts: string[] = [];
    if (facts.pctTop !== undefined) parts.push(`Tay của bạn nằm trong top ${num(facts.pctTop * 100, 0)}% các tay khởi đầu.`);
    if (facts.made) parts.push(`Tay hiện có: ${facts.made.toLowerCase()}.`);
    parts.push(`Pot ${num(facts.potBB)}bb${facts.spr !== null && inp.street > 0 ? `, stack hiệu dụng còn ${num(facts.spr)} lần pot` : ''}.`);
    if (facts.need !== null) {
      const lead = inp.street > 0 && facts.betPct !== null ? `Đối thủ bet ${num(facts.betPct * 100, 0)}% pot: bạn` : 'Để call bạn';
      parts.push(`${lead} bỏ thêm ${num(facts.toCallBB)}bb để tranh pot ${num(facts.potBB + facts.toCallBB)}bb, nên cần thắng ít nhất ${num(facts.need * 100, 0)}% số lần thì call mới hoà vốn (đây là equity thô, chưa tính các vòng cược sau).`);
    }
    if (eq !== undefined) {
      const need = facts.need;
      const above = need !== null && eq >= need + 0.03, below = need !== null && eq <= need - 0.03;
      let rel = '';
      if (need !== null) {
        if (best.key === 'fold' && above) {
          rel = ' Equity thô cao hơn mức cần, nhưng solver vẫn chọn Fold: nếu call, bạn còn phải đoán tiếp ở các vòng sau, thường ở thế bất lợi, nên chỉ giữ được một phần equity (người ta gọi là equity realization). Đủ pot odds chưa chắc đủ để call.';
        } else if (best.key === 'call' && below) {
          rel = ' Equity thô thấp hơn mức cần, nhưng solver vẫn chọn Call: giá trị thật của call lớn hơn equity thô vì đối thủ còn có thể bluff hoặc bỏ bài ở các vòng sau.';
        } else if (above) rel = ' Cao hơn mức cần, nên về equity call có lời.';
        else if (below) rel = ' Thấp hơn mức cần, nên call thường lỗ trừ khi bạn còn outs hoặc cần bắt bluff để đối thủ không bluff được vô tội vạ.';
        else rel = ' Gần sát mức cần: đây là kiểu spot solver hay trộn call/fold vì EV hai nước gần như bằng nhau.';
      }
      parts.push(`Tay bạn thắng khoảng ${pct(eq)} số lần trước range mà mô hình gán cho đối thủ${inp.street === 3 ? ' (tại showdown)' : ' (tính tới showdown, chưa kể tiền cược các vòng sau)'}.${rel}`);
    }
    blocks.push({ head: 'Con số của tình huống', tone: 'info', text: parts.join(' ') });
  }

  // ---- 3) what the best action is for (nothing to call: bet for value or as a bluff)
  const aggressive = best.key === 'bet' || best.key === 'raise' || best.key === 'allin';
  if (!byExploit && facts && facts.need === null && eq !== undefined && aggressive && mineOpt !== best && (grade === 'small' || grade === 'big') && inp.street > 0) {
    if (eq >= 0.65) {
      blocks.push({
        head: 'Vì sao nên bet', tone: 'info',
        text: `Tay bạn thắng khoảng ${pct(eq)} số lần trước range của đối thủ, tức mạnh hơn phần lớn range đó. Bet để lấy giá trị từ các tay yếu hơn; check là bỏ phí tiền mà các tay đó sẵn sàng trả.`,
      });
    } else if (eq <= 0.2) {
      blocks.push({
        head: 'Vì sao nên bet', tone: 'info',
        text: `Tay bạn gần như thua ở showdown (khoảng ${pct(eq)}), nên bet ở đây là bluff. GTO dùng chính những tay không có giá trị showdown để bluff, vừa cân bằng với các tay mạnh bet cùng kích cỡ, vừa buộc đối thủ bỏ cả những tay hơn bạn.`,
      });
    }
  }

  // ---- 4) mixed strategy
  const often = advice.options.filter(o => o.freq >= 0.1).sort((a, b) => b.freq - a.freq);
  if (often.length >= 2) {
    blocks.push({
      head: 'GTO chơi hỗn hợp', tone: 'info',
      text: `Với tay này solver không luôn chọn một nước: ${often.map(o => `${o.label} ${pct(o.freq)}`).join(', ')}. Các nước đó có EV gần bằng nhau, nên chọn nước nào trong đó cũng đúng. Solver trộn để đối thủ không đoán được bạn; bạn không cần "đoán đúng nước nhiều % hơn".${mineOpt.freq < 0.1 ? ` Nước bạn chọn (${inp.chosen}) không nằm trong số đó.` : ''}`,
    });
  } else if (!byExploit && (grade === 'good' || grade === 'mixed') && mineOpt.freq < 0.1) {
    blocks.push({
      head: 'Nước hiếm nhưng vẫn ổn', tone: 'info',
      text: `Solver hiếm khi chọn ${inp.chosen} với tay này (${pct(mineOpt.freq)}), nhưng EV của nó chỉ kém nước tốt nhất ${fmtU(loss)} nên không bị tính là lỗi.`,
    });
  }

  // ---- 5) result of the hand vs quality of the decision
  if (outcome && Math.abs(outcome.netBB) >= 0.05) {
    const win = outcome.netBB > 0;
    const amount = `${num(Math.abs(outcome.netBB))}bb`;
    const bad = grade === 'small' || grade === 'big';
    if (fold && bad) {
      blocks.push({
        head: 'Kết quả ván không đo được nước này', tone: 'info',
        text: `Bạn đã fold nên không biết call sẽ thắng hay thua. Trainer so EV trung bình của các nước, không dựa vào lá bài ra sau đó.`,
      });
    } else if (win && bad) {
      blocks.push({
        head: 'Thắng ván này nhưng vẫn là lỗi', tone: 'warn',
        text: `Ván này bạn thắng ${amount}, nhưng quyết định ${inp.chosen} vẫn kém ${best.label} ${fmtU(loss)} EV.${eq !== undefined && eq < 0.5 ? ` Tay bạn chỉ thắng khoảng ${pct(eq)} số lần trước range này, nên lần này là may.` : ''} Thắng một ván không chứng minh quyết định đúng: EV chỉ lộ ra khi lặp lại tình huống nhiều lần.`,
      });
    } else if (!win && !bad) {
      blocks.push({
        head: 'Thua ván này nhưng quyết định vẫn đúng', tone: 'good',
        text: `Ván này bạn thua ${amount}.${eq !== undefined ? ` Với tay này bạn thua khoảng ${pct(1 - eq)} số lần trước range của đối thủ, nên thua là chuyện bình thường.` : ''} Trainer chấm theo kỳ vọng dài hạn: ${grade === 'good' ? `${inp.chosen} vẫn là nước có EV cao nhất hoặc ngang cao nhất` : `${inp.chosen} chỉ kém nước tốt nhất ${fmtU(loss)}`}. Cứ chơi đúng, kết quả sẽ tự cân bằng sau nhiều ván.`,
      });
    } else if (!win && bad) {
      blocks.push({
        head: 'Thua ván, một phần do quyết định', tone: 'warn',
        text: `Ván này bạn thua ${amount}. Quyết định ${inp.chosen} làm mất thêm ${fmtU(loss)} EV so với nước chuẩn; phần còn lại của khoản thua là phương sai (lá bài ra sau).`,
      });
    }
  }

  // ---- 6) how far to trust it
  const noise = noiseOf(advice);
  const q = advice.quality;
  let trust = '';
  if (advice.exact) trust = 'Độ tin cậy cao: đáp án là cân bằng Nash chính xác của mô hình push/fold có ICM.';
  else if (q?.kind === 'book') {
    trust = `Độ tin cậy trung bình: flop dùng dữ liệu giải trước, tính trung bình theo nhóm tay trên flop mẫu gần nhất với flop này. Nó không thấy blocker, draw cụ thể hay nét riêng của flop, nên chênh dưới khoảng ${noise !== null ? fmtU(noise) : '5% pot'} nên coi là hoà.`;
  } else if (q?.kind === 'solve') {
    const rough = q.conv !== undefined && q.conv >= 0.05;
    const level = q.conv === undefined ? 'trung bình' : q.conv < 0.03 ? 'khá tốt' : rough ? 'thấp' : 'trung bình';
    trust = `Độ tin cậy ${level}: solver giải lúc chơi${q.iters ? ` (${q.iters} vòng lặp)` : ''}${q.conv !== undefined ? `, còn lệch Nash khoảng ${num(q.conv * 100)}% pot${noise !== null ? ` (sai số cỡ ${fmtU(noise)})` : ''}` : ''}. Chênh lệch EV nhỏ hơn mức này là nhiễu.${rough ? ' Lời giải còn thô (giải chưa kịp hội tụ), nên điểm này chỉ để tham khảo.' : ''}`;
  } else if (advice.kind === 'postflop') trust = '';
  else trust = 'Độ tin cậy khá: mô hình preflop đã đơn giản hoá (ít size cược, thường chỉ hai người trong pot), nên tay sát ranh giới có thể lệch chút so với solver đầy đủ.';
  if (trust && noise !== null && loss > 0 && loss <= noise) trust += ` Mức mất ${fmtU(loss)} của bạn nằm trong sai số này, đừng coi là lỗi chắc chắn.`;
  if (trust) blocks.push({ head: 'Nên tin điểm này tới đâu', tone: 'info', text: trust });

  const lesson = ex && xs ? exploitLesson(advice.options, ex) : null;
  if (lesson) blocks.push({ head: `Khai thác ${botName}: ${lesson.head}`, tone: lesson.tag === 'same' ? 'info' : 'warn', text: lesson.text });
  if (ex && !byExploit && (grade === 'small' || grade === 'big')) {
    blocks.push({
      head: 'Nước "sai" theo GTO có thể lời trước bot', tone: 'info',
      text: xs
        ? `Đang chấm theo GTO. Trước ${botName}, nước lời nhất là ${xBestOpt?.label} (xem cột Khai thác trong bảng). Muốn được chấm theo khai thác: ⚙ Cài đặt → Khai thác bot.`
        : 'Trainer chấm theo GTO, tức giả định đối thủ chơi cân bằng. Bot Nit, Station hay Maniac chơi lệch nên đôi khi nước bị trừ điểm lại lời hơn trước đúng bot đó. Xem mục Khai thác.',
    });
  }
  return { rows, blocks };
}

/** Short answers to the questions the grades most often raise (shown on demand in the trainer). */
export const EXPLAIN_FAQ: { q: string; a: string }[] = [
  {
    q: 'Tôi thắng ván mà vẫn bị chấm "sai nặng"?',
    a: 'Điểm chấm quyết định, không chấm kết quả. Ví dụ bạn call một cú bet to bằng tay chỉ thắng 20% số lần khi cần 33%: lần này bạn bắt được bluff nên thắng, nhưng chơi 100 lần như vậy bạn lỗ. Trainer tính EV trung bình của từng nước, nên thắng may vẫn bị trừ điểm.',
  },
  {
    q: 'Tôi call rồi thua rất nặng mà vẫn "khớp solver"?',
    a: 'Một quyết định đúng vẫn thua rất nhiều lần. Nếu tay bạn thắng 40% khi chỉ cần 33% để call, bạn vẫn thua 60% số lần, và mỗi lần thua là cả một cú call. Solver chọn call vì 40% lần thắng sẽ trả đủ cho 60% lần thua. Đừng sửa lối chơi chỉ vì một ván thua.',
  },
  {
    q: 'Vì sao solver lúc call lúc fold với cùng một tay?',
    a: 'Khi EV của hai nước gần bằng nhau, solver chơi hỗn hợp (ví dụ call 40%, fold 60%) để đối thủ không khai thác được. Chọn một trong hai nước đó đều đúng. Trainer chỉ trừ điểm khi nước bạn chọn kém hẳn.',
  },
  {
    q: '"Mất 0,8bb" nghĩa là gì?',
    a: 'Là EV của nước tốt nhất trừ EV nước bạn chọn, tính trung bình mỗi lần gặp đúng spot này. Không phải bạn vừa mất 0,8bb trong ván. Ngưỡng ở cash: dưới 0,05bb là chuẩn, dưới 0,25bb chấp nhận, dưới 1bb sai nhẹ, từ 1bb trở lên sai nặng. Ở giải đấu: 0,10 / 0,50 / 2,00 đô trên quỹ thưởng.',
  },
  {
    q: 'Vì sao nước GTO lại bị chấm sai khi gặp bot?',
    a: 'GTO là cách chơi không ai khai thác được, nhưng cũng không tự khai thác ai. Bot Station gần như không bỏ bài, nên bluff mất tiền và value bet lớn lời hơn; bot Nit bỏ bài quá nhiều, nên bluff (kể cả raise bluff) lời hơn và cần fold khi nó cược mạnh; bot Maniac bluff quá nhiều, nên bắt bluff rộng hơn và check để nó tự cược. Khi chấm theo khai thác, trainer khoá chiến lược của bot theo đúng kiểu của nó rồi tìm nước lời nhất cho bạn, nên nước GTO có thể bị trừ điểm vì bỏ lỡ tiền bot để lại.',
  },
  {
    q: 'Khi nào không nên tin điểm?',
    a: 'Flop dùng dữ liệu giải trước tính theo nhóm tay trên flop mẫu gần nhất, nên chênh nhỏ chỉ là hoà. Solver giải lúc chơi còn sai số (ghi trong mục "Nên tin điểm này tới đâu"). Ở Cash, gặp bot Nit, Station, Maniac trong pot 2 người, trainer mặc định chấm theo khai thác (EV trước đúng kiểu bot đó, đổi trong ⚙ → Khai thác bot); spot ngoài mô hình (pot nhiều người) vẫn chấm theo GTO, tức giả định đối thủ chơi cân bằng. Size cược của bạn khác cây solver thì được chấm theo size gần nhất.',
  },
];
