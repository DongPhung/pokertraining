import { describe, it, expect } from 'vitest';
import { explainDecision, EXPLAIN_FAQ, type ExplainInput } from '../src/trainer/explain';
import { decisionFacts, gradeDecision } from '../src/trainer/trainer';
import type { Advice } from '../src/bot/advisor';
import { Hand } from '../src/engine/game';
import { makeRng, shuffledDeck } from '../src/engine/cards';

const opt = (key: string, label: string, freq: number, ev?: number) => ({ key: key as never, label, action: { type: 'call' as const }, freq, ev });

function cashAdvice(over: Partial<Advice> = {}): ExplainInput['advice'] {
  return {
    source: 'solver', kind: 'postflop', unit: 'bb', game: 'cash',
    options: [opt('fold', 'Fold', 0, 0), opt('call', 'Call', 1, 1.2), opt('raise', 'Raise 75%', 0, 0.4)],
    ...over,
  };
}
const facts = { potBB: 20, toCallBB: 10, need: 1 / 3, betPct: 1, spr: 3 };
const text = (e: ReturnType<typeof explainDecision>) => e.blocks.map(b => `${b.head}\n${b.text}`).join('\n');

describe('explainDecision', () => {
  it('grades the decision, not the result: a win that was a mistake says so with the loss per 100 hands', () => {
    const e = explainDecision({ grade: 'big', evLoss: 1.2, chosen: 'Fold', street: 3, advice: cashAdvice({ options: [opt('fold', 'Fold', 0, 0), opt('call', 'Call', 1, 1.2)] }), facts },
      { netBB: 14 });
    const t = text(e);
    expect(t).toContain('Fold có EV thấp hơn Call 1.2bb');
    expect(t).toContain('120bb'); // 100 × 1.2
    // folding: the result of the hand says nothing about the call, and the text says that
    expect(t).toContain('Bạn đã fold nên không biết call');
  });

  it('a won hand with a bad non-fold decision explains luck vs EV', () => {
    const adv = cashAdvice({ equity: 0.2, options: [opt('fold', 'Fold', 1, 0), opt('call', 'Call', 0, -2)] });
    const e = explainDecision({ grade: 'big', evLoss: 2, chosen: 'Call', street: 3, advice: adv, facts }, { netBB: 30 });
    const o = e.blocks.find(b => b.head.startsWith('Thắng ván này'))!;
    expect(o).toBeDefined();
    expect(o.text).toContain('thắng 30bb');
    expect(o.text).toContain('20%');
    expect(o.text).toContain('may');
  });

  it('a lost hand with a right decision says losing is normal, with the lose rate from the equity', () => {
    const adv = cashAdvice({ equity: 0.4, options: [opt('fold', 'Fold', 0, 0), opt('call', 'Call', 1, 0.3)] });
    const e = explainDecision({ grade: 'good', evLoss: 0, chosen: 'Call', street: 3, advice: adv, facts }, { netBB: -25 });
    const o = e.blocks.find(b => b.head.startsWith('Thua ván này nhưng quyết định vẫn đúng'))!;
    expect(o).toBeDefined();
    expect(o.text).toContain('thua 25bb');
    expect(o.text).toContain('60%'); // 1 − 0.40
    // pot odds: 10 into 30 needs 33%, you have 40%
    const nums = e.blocks.find(b => b.head === 'Con số của tình huống')!;
    expect(nums.text).toContain('cần thắng ít nhất 33%');
    expect(nums.text).toContain('thắng khoảng 40%');
    expect(nums.text).toContain('Cao hơn mức cần');
    expect(nums.text).not.toContain('equity realization');
  });

  it('raw equity above the pot-odds need but solver folds: explains equity realization instead of contradicting itself', () => {
    const adv = cashAdvice({ equity: 0.27, options: [opt('fold', 'Fold', 1, 0), opt('call', 'Call', 0, -7.43)] });
    const e = explainDecision({ grade: 'big', evLoss: 7.43, chosen: 'Call', street: 1, advice: adv, facts: { potBB: 73, toCallBB: 18, need: 0.2, betPct: 0.33, spr: 0.8 } });
    const n = e.blocks.find(b => b.head === 'Con số của tình huống')!;
    expect(n.text).toContain('Equity thô cao hơn mức cần, nhưng solver vẫn chọn Fold');
    expect(n.text).toContain('equity realization');
    expect(n.text).not.toContain('call có lời');
  });

  it('raw equity below the need but solver calls: says why', () => {
    const adv = cashAdvice({ equity: 0.2, options: [opt('fold', 'Fold', 0, 0), opt('call', 'Call', 1, 0.5)] });
    const e = explainDecision({ grade: 'good', evLoss: 0, chosen: 'Call', street: 3, advice: adv, facts });
    expect(e.blocks.find(b => b.head === 'Con số của tình huống')!.text).toContain('nhưng solver vẫn chọn Call');
  });

  it('preflop: no "bet % of pot" wording, shows how strong the hand is', () => {
    const adv: ExplainInput['advice'] = { source: 'solver', kind: 'vsOpen', unit: 'bb', game: 'cash', options: [opt('fold', 'Fold', 1, 0), opt('call', 'Call', 0, -0.9)] };
    const e = explainDecision({ grade: 'small', evLoss: 0.9, chosen: 'Call', street: 0, advice: adv, facts: { potBB: 4, toCallBB: 2.5, need: 0.38, betPct: null, spr: null, pctTop: 0.4 } });
    const n = e.blocks.find(b => b.head === 'Con số của tình huống')!;
    expect(n.text).toContain('top 40%');
    expect(n.text).not.toContain('% pot:');
    expect(n.text).toContain('Để call bạn bỏ thêm 2.5bb');
  });

  it('an action outside the solver model is explained, not graded', () => {
    const adv: ExplainInput['advice'] = { source: 'solver', kind: 'rfi', unit: 'bb', game: 'cash', options: [opt('fold', 'Fold', 0, -0.85), opt('raise', 'Raise 2.5bb', 1, 0)] };
    const e = explainDecision({ grade: 'info', evLoss: 0, chosen: 'Call', street: 0, advice: adv });
    expect(e.blocks[0].text).toContain('Nước bạn chọn (Call) không có trong mô hình');
    expect(e.rows.find(r => r.label === 'Fold')!.gap).toBeCloseTo(0.85, 6);
  });

  it('a barely converged solve says to treat the grade as a rough guide', () => {
    const adv = cashAdvice({ quality: { kind: 'solve', iters: 109, conv: 0.138, potBB: 2.5 }, options: [opt('check', 'Check', 0, -0.48), opt('bet', 'Bet 33%', 1, 0)] });
    const e = explainDecision({ grade: 'small', evLoss: 0.48, chosen: 'Check', street: 1, advice: adv });
    const t = e.blocks.find(b => b.head === 'Nên tin điểm này tới đâu')!;
    expect(t.text).toContain('Độ tin cậy thấp');
    expect(t.text).toContain('chỉ để tham khảo');
  });

  it('checking back a hand the solver bets: bluff or value, depending on the equity', () => {
    const noBet = { potBB: 20, toCallBB: 0, need: null, betPct: null, spr: 3 };
    const adv = (eq: number) => cashAdvice({ equity: eq, options: [opt('check', 'Check', 0, -1.3), opt('bet', 'Bet 125%', 0.5, 0), opt('bet', 'Bet 33%', 0.5, -0.05)] });
    const bluff = explainDecision({ grade: 'big', evLoss: 1.3, chosen: 'Check', street: 3, advice: adv(0.01), facts: noBet });
    expect(bluff.blocks.find(b => b.head === 'Vì sao nên bet')!.text).toContain('là bluff');
    expect(bluff.blocks.find(b => b.head === 'GTO chơi hỗn hợp')!.text).toContain('Nước bạn chọn (Check) không nằm trong số đó');
    const value = explainDecision({ grade: 'small', evLoss: 0.6, chosen: 'Check', street: 3, advice: adv(0.8), facts: noBet });
    expect(value.blocks.find(b => b.head === 'Vì sao nên bet')!.text).toContain('lấy giá trị');
    const mid = explainDecision({ grade: 'small', evLoss: 0.6, chosen: 'Check', street: 3, advice: adv(0.45), facts: noBet });
    expect(mid.blocks.some(b => b.head === 'Vì sao nên bet')).toBe(false);
  });

  it('no outcome block while the hand is still being played', () => {
    const e = explainDecision({ grade: 'good', evLoss: 0, chosen: 'Call', street: 3, advice: cashAdvice(), facts }, null);
    expect(e.blocks.some(b => /ván này/.test(b.head))).toBe(false);
  });

  it('mixed strategies are explained, and the table shows each action against the best', () => {
    const adv = cashAdvice({ options: [opt('fold', 'Fold', 0.6, 0), opt('call', 'Call', 0.4, 0.01)] });
    const e = explainDecision({ grade: 'good', evLoss: 0.01, chosen: 'Fold', street: 3, advice: adv, facts });
    expect(e.blocks.some(b => b.head === 'GTO chơi hỗn hợp')).toBe(true);
    expect(e.rows.map(r => [r.label, r.best, r.mine])).toEqual([['Fold', false, true], ['Call', true, false]]);
    expect(e.rows[0].gap).toBeCloseTo(0.01, 6);
    expect(e.rows[1].gap).toBe(0);
  });

  it('a loss inside the solver noise is called out', () => {
    const adv = cashAdvice({ quality: { kind: 'solve', iters: 300, conv: 0.03, potBB: 20 }, options: [opt('fold', 'Fold', 0, 0), opt('call', 'Call', 1, 0.5)] });
    const e = explainDecision({ grade: 'small', evLoss: 0.5, chosen: 'Fold', street: 3, advice: adv, facts });
    const t = e.blocks.find(b => b.head === 'Nên tin điểm này tới đâu')!;
    expect(t.text).toContain('300 vòng');
    expect(t.text).toContain('3% pot');
    expect(t.text).toContain('0.6bb'); // 3% of 20bb
    expect(t.text).toContain('nằm trong sai số');
  });

  it('flop book answers are flagged as coarse', () => {
    const adv = cashAdvice({ quality: { kind: 'book', potBB: 12 }, options: [opt('check', 'Check', 0.5, 0), opt('bet', 'Bet 33%', 0.5, -0.02)] });
    const e = explainDecision({ grade: 'mixed', evLoss: 0.02, chosen: 'Bet 33%', street: 1, advice: adv });
    const t = e.blocks.find(b => b.head === 'Nên tin điểm này tới đâu')!;
    expect(t.text).toContain('dữ liệu giải trước');
    expect(t.text).toContain('0.6bb'); // 5% of 12bb
  });

  it('ungraded spots say why instead of inventing a verdict', () => {
    const adv: ExplainInput['advice'] = { source: 'heuristic', kind: 'other', options: [opt('fold', 'Fold', 1)] };
    const e = explainDecision({ grade: 'info', evLoss: 0, chosen: 'Fold', street: 1, advice: adv });
    expect(e.blocks).toHaveLength(1);
    expect(e.blocks[0].head).toBe('Vì sao chưa chấm điểm');
  });

  it('tournament spots are shown in dollars', () => {
    const adv: ExplainInput['advice'] = { source: 'solver', kind: 'open', unit: '$', exact: true, options: [opt('allin', 'All-in', 1, 0.2), opt('fold', 'Fold', 0, 0.19)] };
    const e = explainDecision({ grade: 'small', evLoss: 1.5, chosen: 'Fold', street: 0, advice: adv });
    expect(text(e)).toContain('$1.50');
    expect(text(e)).toContain('$150.00'); // per 100
    expect(e.rows[0].gap).toBe(0);
    expect(e.rows[1].gap).toBeGreaterThan(0);
  });

  it('every faq entry has a question and an answer', () => {
    expect(EXPLAIN_FAQ.length).toBeGreaterThanOrEqual(4);
    for (const x of EXPLAIN_FAQ) { expect(x.q.length).toBeGreaterThan(5); expect(x.a.length).toBeGreaterThan(40); }
  });
});

describe('decisionFacts', () => {
  function riverHand() {
    const h = new Hand({ stacks: [20000, 20000], button: 0, sb: 50, bb: 100, ante: 0, deck: shuffledDeck(makeRng(7)) });
    // heads-up: limp-check to the river, then the other player bets
    h.act({ type: 'call' }); h.act({ type: 'check' });
    for (let s = 1; s <= 2; s++) { h.act({ type: 'check' }); h.act({ type: 'check' }); }
    return h;
  }

  it('pot odds, bet size and made hand at a facing-bet decision', () => {
    const h = riverHand();
    expect(h.street).toBe(3);
    const bettor = h.toAct;
    h.act({ type: 'bet', to: 200 }); // pot was 200, bet 100% pot
    const hero = h.toAct;
    expect(hero).not.toBe(bettor);
    const f = decisionFacts(h, hero, { handClass: 0 } as Advice);
    expect(f.toCallBB).toBeCloseTo(2, 5);
    expect(f.potBB).toBeCloseTo(4, 5); // 200 in the pot + the 200 bet
    expect(f.need).toBeCloseTo(f.toCallBB / (f.potBB + f.toCallBB), 6);
    expect(f.betPct).toBeCloseTo(1, 5);
    expect(typeof f.made).toBe('string');
    expect(f.spr).toBeGreaterThan(0);
  });

  it('gradeDecision attaches the facts', () => {
    const h = riverHand();
    h.act({ type: 'bet', to: 200 });
    const hero = h.toAct;
    const adv: Advice = { source: 'solver', kind: 'postflop', unit: 'bb', game: 'cash', handClass: 0,
      options: [{ key: 'call', label: 'Call', action: { type: 'call' }, freq: 1, ev: 1 }, { key: 'fold', label: 'Fold', action: { type: 'fold' }, freq: 0, ev: 0 }], note: '' };
    const fb = gradeDecision(h, hero, { type: 'fold' }, adv, 1);
    expect(fb.facts?.need).toBeGreaterThan(0);
    expect(fb.grade).toBe('big');
  });
});
