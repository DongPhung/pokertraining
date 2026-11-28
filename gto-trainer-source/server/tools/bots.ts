/**
 * Bot clients that play a whole PvP room over real WebSockets — for testing a running server.
 *
 *   npx tsx server/tools/bots.ts http://localhost:8787 500
 *
 * Checks while playing:
 *  - nobody ever sees another player's cards, except cards shown after a hand
 *  - chips add up between hands (sum of stacks = buy-ins x 200BB)
 *  - a 9th player is turned away with roomFull
 *  - a player who drops mid-hand gets the same seat back with the token
 *  - every player receives a summary for each hand they played
 */
import { WebSocket } from 'ws';
import { pathToFileURL } from 'node:url';
import type { ServerMsg, ClientMsg } from '../../src/pvp/protocol';
import { PVP_STACK, type TableView } from '../../src/pvp/table';

export interface BotRunOptions {
  hands: number;
  players?: number;
  reconnectAtHand?: number;
  timeoutMs?: number;
  log?: (m: string) => void;
}

export interface BotRunResult {
  code: string;
  hands: number;
  summaries: number[];
  problems: string[];
  roomFullOk: boolean;
  reconnectOk: boolean;
  ms: number;
}

class Bot {
  ws!: WebSocket;
  token = '';
  seat = -1;
  v: TableView | null = null;
  lastTurnKey = '';
  lastTopupHand = -1;
  lastSitInHand = -1;
  expectClose = false;
  summaries = 0;
  handsDealt = new Set<number>();
  constructor(readonly name: string, readonly url: string, readonly run: Runner) {}

  connect(token?: string): Promise<ServerMsg> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      let settled = false;
      this.ws.on('open', () => this.send({ t: 'hello', name: this.name, token }));
      this.ws.on('message', d => {
        const m = JSON.parse(d.toString()) as ServerMsg;
        if (!settled && (m.t === 'welcome' || m.t === 'roomFull' || m.t === 'noRoom')) { settled = true; resolve(m); }
        if (m.t === 'welcome') { this.token = m.token; this.seat = m.seat ?? -1; }
        this.onMessage(m);
      });
      this.ws.on('error', e => { if (!settled) { settled = true; reject(e); } });
      this.ws.on('close', (code: number) => {
        if (!this.expectClose && code !== 1000 && code !== 1005) this.run.problem(`${this.name}: closed by server (${code})`);
      });
    });
  }

  send(m: ClientMsg) { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m)); }

  onMessage(m: ServerMsg) {
    if (m.t === 'error') {
      if (m.code !== 'staleHand' && m.code !== 'cannotTopup') this.run.problem(`${this.name}: error ${m.code}`);
    }
    if (m.t === 'hands') this.summaries += m.list.length;
    if (m.t !== 'state') return;
    const v = m.v;
    this.v = v;
    this.run.check(this, v);
    if (v.phase === 'hand' && v.you !== null && v.seats[v.you]?.inHand) this.handsDealt.add(v.handId);
    const me = v.you !== null ? v.seats[v.you] : null;
    if (me?.needsTopup && this.lastTopupHand !== v.handId) { this.lastTopupHand = v.handId; this.send({ t: 'topup' }); }
    if (me?.sittingOut && this.lastSitInHand !== v.handId) { this.lastSitInHand = v.handId; this.send({ t: 'sitIn' }); }
    // a state message can repeat while it is still our turn (someone else topped up, an emoji...):
    // act once per decision point
    const turnKey = JSON.stringify([v.handId, v.street, v.pot, v.seats.map(s => s?.bet ?? 0)]);
    if (v.legal && v.toActSeat === v.you && !this.run.paused(this) && turnKey !== this.lastTurnKey) {
      this.lastTurnKey = turnKey;
      const L = v.legal;
      const x = Math.random();
      const msg: ClientMsg = x < 0.2 && L.canFold ? { t: 'act', handId: v.handId, a: 'fold' }
        : x < 0.35 && L.canRaise ? { t: 'act', handId: v.handId, a: L.isBet ? 'bet' : 'raise', to: L.minTo + Math.floor(Math.random() * Math.min(L.maxTo - L.minTo + 1, 2000)) }
        : x < 0.38 && L.canRaise ? { t: 'act', handId: v.handId, a: 'raise', to: L.maxTo }
        : { t: 'act', handId: v.handId, a: L.canCheck ? 'check' : 'call' };
      setTimeout(() => this.send(msg), Math.floor(Math.random() * 3));
    }
    this.run.progress(this, v);
  }
}

class Runner {
  problems: string[] = [];
  bots: Bot[] = [];
  dropped: Bot | null = null;
  done!: () => void;
  maxHand = 0;
  constructor(readonly opts: BotRunOptions) {}
  problem(p: string) { if (this.problems.length < 50) this.problems.push(p); }
  paused(b: Bot) { return b === this.dropped; }

  check(b: Bot, v: TableView) {
    v.seats.forEach((s, seat) => {
      if (!s?.cards || seat === v.you) return;
      if (v.phase !== 'between' || !v.lastResult || JSON.stringify(v.lastResult.shown[seat]) !== JSON.stringify(s.cards)) {
        this.problem(`${b.name} saw cards of seat ${seat} in phase ${v.phase}`);
      }
    });
    if (v.phase === 'between') {
      const seats = v.seats.filter(Boolean);
      const stacks = seats.reduce((a, s) => a + s!.stack, 0);
      const bought = seats.reduce((a, s) => a + s!.buyIns * PVP_STACK, 0);
      if (stacks !== bought) this.problem(`chips: stacks ${stacks} != buy-ins ${bought} (hand ${v.handId})`);
    }
  }

  progress(b: Bot, v: TableView) {
    this.maxHand = Math.max(this.maxHand, v.handId);
    if (b === this.bots[0] && v.phase === 'between' && v.handId >= this.opts.hands) this.done?.();
  }
}

export async function runBots(base: string, opts: BotRunOptions): Promise<BotRunResult> {
  const t0 = Date.now();
  const log = opts.log ?? (() => {});
  const n = opts.players ?? 8;
  const res = await fetch(`${base}/api/rooms`, { method: 'POST' });
  const { code } = await res.json() as { code: string };
  const wsUrl = `${base.replace(/^http/, 'ws')}/ws/${code}`;
  const run = new Runner(opts);
  log(`room ${code}`);

  for (let i = 0; i < n; i++) {
    const b = new Bot(`Bot${i + 1}`, wsUrl, run);
    run.bots.push(b);
    const w = await b.connect();
    if (w.t !== 'welcome') run.problem(`bot ${i} got ${w.t}`);
  }
  // the 9th player is refused
  let roomFullOk = true;
  if (n === 8) {
    const extra = new Bot('Thừa', wsUrl, run);
    extra.expectClose = true;
    const w = await extra.connect();
    roomFullOk = w.t === 'roomFull';
    await new Promise<void>(r => (extra.ws.readyState === WebSocket.CLOSED ? r() : extra.ws.once('close', () => r())));
  }

  const finished = new Promise<void>(r => { run.done = r; });
  run.bots[0].send({ t: 'host', cmd: 'start' });

  // drop one player mid-hand and resume with the token
  let reconnectOk = opts.reconnectAtHand === undefined;
  const reconnect = (async () => {
    if (opts.reconnectAtHand === undefined) return;
    const b = run.bots[Math.min(3, n - 1)];
    while (!(run.maxHand >= opts.reconnectAtHand && b.v?.phase === 'hand' && b.v.seats[b.seat]?.inHand)) await sleep(5);
    const seat = b.seat;
    run.dropped = b;
    b.expectClose = true;
    b.ws.terminate();
    await sleep(300);
    b.expectClose = false;
    const w = await b.connect(b.token);
    run.dropped = null;
    reconnectOk = w.t === 'welcome' && w.resumed && w.seat === seat;
    log(`reconnect: ${reconnectOk ? 'same seat' : JSON.stringify(w)}`);
  })();

  const timeout = opts.timeoutMs ?? 600_000;
  const timer = setTimeout(() => { run.problem(`timeout after ${timeout} ms at hand ${run.maxHand}`); run.done(); }, timeout);
  await finished;
  clearTimeout(timer);
  await Promise.race([reconnect, sleep(1000)]);
  await sleep(100);
  for (const b of run.bots) { b.expectClose = true; b.ws.close(); }

  // each bot should have a summary for every hand it was dealt that has finished
  for (const b of run.bots) {
    const expected = [...b.handsDealt].filter(h => h < run.maxHand || b.v?.phase === 'between').length;
    if (b.summaries + 1 < expected) run.problem(`${b.name}: ${b.summaries} summaries for ${expected} hands`);
  }
  return {
    code, hands: run.maxHand, summaries: run.bots.map(b => b.summaries), problems: run.problems,
    roomFullOk, reconnectOk, ms: Date.now() - t0,
  };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = (process.argv[2] ?? 'http://localhost:8787').replace(/\/$/, '');
  const hands = Number(process.argv[3] ?? 500);
  runBots(base, { hands, reconnectAtHand: Math.min(20, Math.floor(hands / 2)), log: m => console.log(m) }).then(r => {
    console.log(JSON.stringify({ ...r, problems: r.problems.length }, null, 1));
    for (const p of r.problems) console.log('PROBLEM', p);
    const ok = !r.problems.length && r.roomFullOk && r.reconnectOk;
    console.log(ok ? 'OK' : 'FAILED');
    process.exit(ok ? 0 : 1);
  }).catch(e => { console.error(e); process.exit(1); });
}
