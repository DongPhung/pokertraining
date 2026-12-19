import { describe, it, expect, beforeEach } from 'vitest';
import {
  loadHistory, loadStats, loadMttRecent, pushMttRecent, clearMttRecent, type MttHandRecord,
} from '../src/trainer/records';

const store = new Map<string, string>();
const stub = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
  key: () => null,
  length: 0,
} as Storage;

function mk(id: number): MttHandRecord {
  return {
    id, ts: id, handNo: id, level: 3, sb: 100, bb: 200, ante: 200,
    stacks: [20000, 20000, 20000, 20000, 20000, 20000], button: 0,
    deck: Array.from({ length: 52 }, (_, i) => i),
    actions: [{ seat: 1, type: 'fold' }], names: [], slots: [], ghosts: [],
    heroSeat: 2, heroNet: -200, resultText: '', feedback: [],
    mtt: { level: 3, sb: 100, bb: 200, ante: 200, table: 4, seat: 2, alive: 80, rank: 40, avgStack: 20000, inMoney: false, handForHand: false, ts: id },
  } as MttHandRecord;
}

beforeEach(() => {
  store.clear();
  (globalThis as unknown as { localStorage: Storage }).localStorage = stub;
});

describe('MTT recent hands (last 10, hero only)', () => {
  it('keeps exactly the 10 newest, newest first', () => {
    for (let i = 1; i <= 13; i++) pushMttRecent(mk(i));
    const list = loadMttRecent();
    expect(list.length).toBe(10);
    expect(list.map(r => r.id)).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
  });

  it('pushing the same id twice does not duplicate it', () => {
    pushMttRecent(mk(1));
    pushMttRecent(mk(2));
    pushMttRecent(mk(1));
    expect(loadMttRecent().map(r => r.id)).toEqual([1, 2]);
  });

  it('does not change the general history or the stats', () => {
    const before = { h: loadHistory(), s: loadStats() };
    pushMttRecent(mk(1));
    pushMttRecent(mk(2));
    expect(loadHistory()).toEqual(before.h);
    expect(loadStats()).toEqual(before.s);
    expect(loadMttRecent().length).toBe(2);
  });

  it('clear empties the list', () => {
    pushMttRecent(mk(1));
    clearMttRecent();
    expect(loadMttRecent()).toEqual([]);
    expect(store.has('gtoft.v1.mtt.recent')).toBe(false);
  });

  it('corrupt or non-array data returns []', () => {
    store.set('gtoft.v1.mtt.recent', '{not json');
    expect(loadMttRecent()).toEqual([]);
    store.set('gtoft.v1.mtt.recent', '{"a":1}');
    expect(loadMttRecent()).toEqual([]);
    store.set('gtoft.v1.mtt.recent', '[1, null, "x", {"id":3}]');
    expect(loadMttRecent()).toEqual([]);
  });

  it('survives a reload (re-read from storage)', () => {
    pushMttRecent(mk(7));
    pushMttRecent(mk(8));
    // simulate a fresh page load: nothing cached in module state, only storage is read
    const raw = store.get('gtoft.v1.mtt.recent')!;
    store.clear();
    store.set('gtoft.v1.mtt.recent', raw);
    const back = loadMttRecent();
    expect(back.map(r => r.id)).toEqual([8, 7]);
    expect(back[0].mtt.table).toBe(4);
    expect(back[0].actions).toEqual([{ seat: 1, type: 'fold' }]);
  });
});
