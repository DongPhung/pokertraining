import { describe, it, expect, beforeEach } from 'vitest';
import { makeRng } from '../src/engine/cards';
import {
  PvpTable, PVP_STACK, PVP_BB, PVP_MIN_BUYIN, PVP_MAX_BUYIN, investedOf, type PvpTiming,
} from '../src/pvp/table';
import { Room, type RoomIO } from '../src/pvp/room';
import { parseClientMsg, type ServerMsg, type ClientMsg } from '../src/pvp/protocol';
import { CashTable, CASH_BB } from '../src/engine/cash';
import { loadWallet, saveWallet, clearWallet } from '../src/net/wallet';

const T0 = 7_000_000;
const FAST: Partial<PvpTiming> = { nextHandMs: 10, showdownMs: 10, botMinMs: 0, botMaxMs: 0 };
const seeded = (seed: number) => { const r = makeRng(seed); return (n: number) => Math.floor(r() * n); };
const conserved = (t: PvpTable) => expect(t.chipsInPlay() + t.forfeited).toBe(t.totalBoughtIn);

/** play to the end of the current/next hand, humans check/call */
function playHands(t: PvpTable, now: number, hands: number): number {
  const target = t.handId + hands;
  for (let i = 0; i < 20000 && !(t.handId >= target && t.phase !== 'hand'); i++) {
    const h = t.hand;
    if (t.phase === 'hand' && h) {
      const p = t.seats[t.handSeats[h.toAct]];
      if (p && !p.bot) { const L = h.legal(); t.act(p.id, t.handId, L.canCheck ? { type: 'check' } : { type: 'call' }, now); continue; }
    }
    const d = t.nextDeadline();
    if (d === null) break;
    now = Math.max(now, d);
    t.tick(now);
  }
  return now;
}

describe('PvP variable buy-in (chips carried from Cash)', () => {
  it('seats a player with the chips they bring, within the allowed range', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(1), timing: FAST });
    expect(t.join('a', 'An', 0, T0, 12_345)).toEqual({ ok: true, seat: 0 });
    expect(t.player('a')!.stack).toBe(12_345);
    expect(t.player('a')!.wallet).toBe(true);
    expect(investedOf(t.player('a')!)).toBe(12_345);
    expect(t.totalBoughtIn).toBe(12_345);
    conserved(t);
  });

  it('rejects amounts outside the range or not whole chips', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(1), timing: FAST });
    for (const bad of [0, -5, PVP_MIN_BUYIN - 1, PVP_MAX_BUYIN + 1, 1.5, Number.NaN, Infinity]) {
      expect(t.join('a', 'An', 0, T0, bad)).toEqual({ ok: false, error: 'badBuyIn' });
    }
    expect(t.players.length).toBe(0);
    expect(t.totalBoughtIn).toBe(0);
    expect(t.join('a', 'An', 0, T0, PVP_MIN_BUYIN).ok).toBe(true);
    expect(t.join('b', 'Bo', 1, T0, PVP_MAX_BUYIN).ok).toBe(true);
  });

  it('without a buy-in nothing changes: 200BB, not a wallet player', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(1), timing: FAST });
    t.join('a', 'An', 0, T0);
    expect(t.player('a')!.stack).toBe(PVP_STACK);
    expect(t.player('a')!.wallet).toBe(false);
  });

  it('net is measured against what the player brought', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(2), timing: FAST });
    t.join('a', 'An', 0, T0, 15_000);
    t.join('b', 'Bo', 1, T0);
    const v = t.viewFor('a');
    expect(v.seats[0]!.invested).toBe(15_000);
    expect(v.seats[0]!.net).toBe(0);
    expect(v.seats[1]!.net).toBe(0);
  });

  it('a queued joiner (waiting for a bot seat) keeps the buy-in they asked for', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(3), timing: FAST });
    t.join('h', 'Host', 0, T0);
    for (let i = 0; i < 7; i++) t.addBot('h', undefined, T0);
    t.start('h', T0);
    expect(t.isFull).toBe(true);
    const r = t.join('n', 'Newbie', undefined, T0, 18_000);
    expect(r.ok).toBe(true);
    // finish hands until the bot has given up its seat
    let now = T0;
    for (let i = 0; i < 40 && !t.player('n'); i++) now = playHands(t, now, 1);
    expect(t.player('n')).not.toBeNull();
    expect(investedOf(t.player('n')!)).toBe(18_000); // (the stack may already have moved: a hand can start at once)
    expect(t.player('n')!.wallet).toBe(true);
    conserved(t);
  });

  it('chips are conserved over many hands with mixed buy-ins and bots', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(5), timing: FAST });
    t.join('a', 'An', 0, T0, 10_000);
    t.join('b', 'Bo', 1, T0, 400_000);
    t.join('c', 'Chi', 2, T0);
    t.addBot('a', undefined, T0);
    t.start('a', T0);
    let now = T0;
    for (let i = 0; i < 25; i++) { now = playHands(t, now, 1); conserved(t); }
  });

  it('wallet players top up an amount they choose; others always get 200BB', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(6), timing: FAST });
    t.join('w', 'Ví', 0, T0, 16_000);
    t.join('v', 'Ảo', 1, T0);
    for (const id of ['w', 'v']) { t.player(id)!.stack = 0; }
    t.totalBoughtIn -= 16_000 + PVP_STACK; // pretend those chips went to the others
    // the wallet player must name the amount, and it must be valid
    expect(t.topup('w', T0)).toBe(false);
    expect(t.topup('w', T0, 1)).toBe(false);
    expect(t.topup('w', T0, PVP_MAX_BUYIN + 1)).toBe(false);
    expect(t.topup('w', T0, 20_000)).toBe(true);
    expect(t.player('w')!.stack).toBe(20_000);
    expect(investedOf(t.player('w')!)).toBe(36_000);
    expect(t.player('w')!.buyIns).toBe(2);
    // virtual players ignore any amount
    expect(t.topup('v', T0, 999_999)).toBe(true);
    expect(t.player('v')!.stack).toBe(PVP_STACK);
    expect(investedOf(t.player('v')!)).toBe(2 * PVP_STACK);
  });

  it('carried chips are never topped up automatically', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(7), timing: FAST });
    t.join('w', 'Ví', 0, T0, 16_000);
    t.setAutoTopup('w', true, T0);
    expect(t.player('w')!.autoTopup).toBe(false);
  });

  it('snapshots from before variable buy-ins still load (invested falls back to full buy-ins)', () => {
    const t = new PvpTable({ now: T0, randInt: seeded(8), timing: FAST });
    t.join('a', 'An', 0, T0);
    t.join('b', 'Bo', 1, T0);
    const snap = t.toJSON();
    for (const s of snap.seats) if (s) { delete (s as { invested?: number }).invested; delete (s as { wallet?: boolean }).wallet; s.buyIns = 2; }
    const u = PvpTable.fromJSON(snap);
    expect(investedOf(u.player('a')!)).toBe(2 * PVP_STACK);
    expect(u.viewFor('a').seats[0]!.net).toBe(-PVP_STACK);
    const again = PvpTable.fromJSON(t.toJSON());
    expect(again.player('a')!.invested).toBe(PVP_STACK);
  });
});

describe('PvP buy-in over the wire', () => {
  class IO implements RoomIO {
    out: ServerMsg[] = [];
    send(_id: string, m: ServerMsg) { this.out.push(m); }
    close() {}
  }
  const mk = () => {
    const io = new IO();
    const rng = makeRng(3);
    let tok = 0;
    const room = new Room('ABCDEF', io, { now: T0, randInt: n => Math.floor(rng() * n), newToken: () => `tok${++tok}`.padEnd(16, 'x') });
    const send = (id: string, m: ClientMsg | object, now = T0) => room.message(id, JSON.stringify(m), now);
    return { io, room, send };
  };

  it('parses buyIn and amount, rejects non-integers', () => {
    expect(parseClientMsg(JSON.stringify({ t: 'hello', name: 'A', buyIn: 5000 }))).toMatchObject({ t: 'hello', buyIn: 5000 });
    expect(parseClientMsg(JSON.stringify({ t: 'hello', name: 'A', buyIn: '5000' }))).toBeNull();
    expect(parseClientMsg(JSON.stringify({ t: 'hello', name: 'A', buyIn: 1.5 }))).toBeNull();
    expect(parseClientMsg(JSON.stringify({ t: 'topup' }))).toEqual({ t: 'topup', amount: undefined });
    expect(parseClientMsg(JSON.stringify({ t: 'topup', amount: 4000 }))).toEqual({ t: 'topup', amount: 4000 });
    expect(parseClientMsg(JSON.stringify({ t: 'topup', amount: 'a lot' }))).toBeNull();
  });

  it('hello with a buy-in seats the player with exactly that stack', () => {
    const { io, room, send } = mk();
    room.open('c0', T0); send('c0', { t: 'hello', name: 'A', buyIn: 17_500 });
    const st = [...io.out].reverse().find(m => m.t === 'state') as Extract<ServerMsg, { t: 'state' }>;
    expect(st.v.seats[0]!.stack).toBe(17_500);
    expect(st.v.seats[0]!.invested).toBe(17_500);
  });

  it('hello with a bad buy-in is refused and nobody sits down', () => {
    const { io, room, send } = mk();
    room.open('c0', T0); send('c0', { t: 'hello', name: 'A', buyIn: 99_999_999 });
    expect(io.out.find(m => m.t === 'error')).toEqual({ t: 'error', code: 'badBuyIn' });
    expect(io.out.some(m => m.t === 'welcome')).toBe(false);
    expect(room.table.players.length).toBe(0);
  });

  it('a wallet player tops up with the amount in the message', () => {
    const { room, send } = mk();
    room.open('c0', T0); send('c0', { t: 'hello', name: 'A', buyIn: 17_500 });
    room.open('c1', T0); send('c1', { t: 'hello', name: 'B' });
    const a = room.table.players.find(p => p.name === 'A')!;
    a.stack = 0; room.table.totalBoughtIn -= 17_500;
    send('c0', { t: 'topup' });
    expect(a.stack).toBe(0); // no amount: refused
    send('c0', { t: 'topup', amount: 19_000 });
    expect(a.stack).toBe(19_000);
  });
});

describe('Cash side of the wallet', () => {
  const hero = (t: CashTable) => t.seats.find(s => s.isHero)!;

  it('chips returned while a hand runs wait in the inbox and land when it ends', () => {
    const t = new CashTable({ names: ['Bạn', 'B1', 'B2'], profiles: ['gto', 'gto', 'gto'], depthBB: 100, rng: makeRng(4) });
    const h = t.startHand();
    t.inbox += 2_500;
    expect(t.netBB(0)).toBeCloseTo(25, 5);
    // fold everyone to the end quickly: just make sure the hand finishes
    while (!h.finished) { const L = h.legal(); h.act(L.canCheck ? { type: 'check' } : { type: 'fold' }); }
    t.finishHand();
    expect(t.inbox).toBe(0);
    expect(hero(t).stack + 0).toBe(h.stacks[0] + 2_500);
  });

  it('an inbox restored from a saved session is paid before the next hand', () => {
    const t = new CashTable({ names: ['Bạn', 'B1', 'B2'], profiles: ['gto', 'gto', 'gto'], depthBB: 100, rng: makeRng(4) });
    hero(t).stack = 4_000;
    hero(t).buyIn = 10_000;
    t.inbox = 8_000;
    t.startHand();
    expect(t.inbox).toBe(0);
    // 4000 + 8000 = 12000 >= 10000 depth: no top-up needed
    expect(hero(t).stack).toBe(12_000);
    expect(hero(t).buyIn).toBe(10_000);
  });

  it('take then settle: net is untouched while chips are away, and shows the table result after', () => {
    // mirrors CashPort in main.ts: take = stack-=x, buyIn-=x ; settle = buyIn+=invested, stack+=last
    const t = new CashTable({ names: ['Bạn', 'B1'], profiles: ['gto', 'gto'], depthBB: 100, rng: makeRng(4) });
    const h = hero(t);
    const before = t.netBB(0);
    const x = 6_000;
    h.stack -= x; h.buyIn -= x;
    expect(t.netBB(0)).toBeCloseTo(before, 5);
    // a Cash hand starts and tops the stack back up to depth: net still unchanged
    t.startHand();
    expect(t.netBB(0)).toBeCloseTo(before, 5);
    const invested = x + 10_000, last = 13_000; // one top-up of 100BB, ended with 130BB
    h.buyIn += invested; h.stack += last;
    expect(t.netBB(0)).toBeCloseTo(before + (last - invested) / CASH_BB, 5);
  });
});

describe('wallet record', () => {
  beforeEach(() => {
    const m = new Map<string, string>();
    (globalThis as unknown as { localStorage: Storage }).localStorage = {
      getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); },
      removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: () => null, length: 0,
    } as Storage;
  });

  it('round-trips and clears', () => {
    expect(loadWallet()).toBeNull();
    saveWallet({ code: 'ABCDEF', invested: 10_000, last: 7_000 });
    expect(loadWallet()).toEqual({ code: 'ABCDEF', invested: 10_000, last: 7_000 });
    clearWallet();
    expect(loadWallet()).toBeNull();
  });

  it('ignores corrupt data', () => {
    localStorage.setItem('gtoft.v1.pvpwallet', '{"code":5}');
    expect(loadWallet()).toBeNull();
    localStorage.setItem('gtoft.v1.pvpwallet', 'not json');
    expect(loadWallet()).toBeNull();
  });

  it('PVP_BB and CASH_BB agree (chips are carried 1:1)', () => {
    expect(PVP_BB).toBe(CASH_BB);
  });
});
