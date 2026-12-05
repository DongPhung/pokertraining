/**
 * "Chơi với bạn" screen: lobby, waiting room and the 8-seat PvP table.
 * main.ts owns the page shell (tabs, settings, dock sizing) and calls in here when the PvP tab is open.
 * No trainer, no hints: the server decides everything, this only draws the view it sends.
 */
import { STREET_NAMES } from '../engine/game';
import type { Card } from '../engine/cards';
import { PvpClient, createRoom, serverBase, DEFAULT_SERVER, hasRoomToken, type EndReason } from '../net/client';
import { loadWallet, saveWallet, clearWallet, type CashPort } from '../net/wallet';
import { EMOJIS, normalizeRoomCode } from '../pvp/protocol';
import { PVP_BB, PVP_SEATS, PVP_STACK, PVP_MIN_BUYIN, PVP_MAX_BUYIN, ACTION_MS, type TableView, type PublicSeat } from '../pvp/table';
import { cardHTML, fmtChips, amountHTML, posTokenHTML, escapeHTML } from './shared';

export interface PvpHost {
  render(): void;
  settings(): { unit: string; posColor: boolean; vibrate: boolean; actionFx: boolean };
  isActive(): boolean;
  /** the Cash session's hero stack, shared with this screen */
  cash: CashPort;
}

const NAME_KEY = 'gtoft.pvp.name';
const lsGet = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };

const P = {
  host: null as PvpHost | null,
  client: null as PvpClient | null,
  name: lsGet(NAME_KEY) ?? '',
  code: '',
  /** bring Cash chips to the table (when there are some) */
  useWallet: true,
  /** chips (bb) typed in the buy-in box; kept across re-renders */
  buyInBB: 0,
  /** chips asked for in the join that is being sent; taken out of Cash once the server accepts */
  pendingBuyIn: undefined as number | undefined,
  busy: false,
  msg: '',
  popup: null as null | { title: string; text: string },
  confirm: null as null | { kind: 'leave' } | { kind: 'kick'; seat: number; name: string },
  raiseTo: 0,
  raiseKey: '',
  sizingOpen: false,
  emojiOpen: false,
  toast: '',
  toastTimer: 0 as unknown as ReturnType<typeof setTimeout>,
  seenCards: new Set<string>(),
  seenActs: new Set<string>(),
  buzzKey: '',
  lastBadge: false,
  ticker: 0 as unknown as ReturnType<typeof setInterval>,
};

const END_TEXT: Record<EndReason, { title: string; text: string }> = {
  roomFull: { title: 'Phòng đã đủ 8 người', text: 'Bàn này đã kín chỗ. Bạn đợi có người rời phòng rồi thử lại, hoặc tạo phòng mới.' },
  noRoom: { title: 'Không tìm thấy phòng', text: 'Mã phòng sai, hoặc phòng đã đóng vì không còn ai.' },
  kicked: { title: 'Bạn đã được mời ra', text: 'Chủ phòng đã mời bạn ra khỏi bàn.' },
  replaced: { title: 'Phòng đang mở ở nơi khác', text: 'Bạn vừa mở phòng này ở một tab hoặc máy khác, nên tab này dừng lại.' },
  closed: { title: 'Phòng đã đóng', text: 'Phòng đóng vì không còn ai kết nối.' },
  left: { title: '', text: '' },
  lost: { title: 'Mất kết nối', text: 'Không kết nối lại được trong 2 phút nên ghế đã bị trả lại. Bạn có thể vào lại phòng với 200BB mới.' },
};

export function initPvp(host: PvpHost) {
  P.host = host;
  const q = new URLSearchParams(location.search).get('room');
  if (q) P.code = normalizeRoomCode(q) ?? '';
  // chips left at a table from an earlier visit (app closed, tab gone): bring them home
  const w = loadWallet();
  if (w && !hasRoomToken(w.code)) settleWallet();
}

// ------------------------------------------------------------------ wallet (Cash chips <-> friends table)

/** Chips on their way back to Cash from the table in `code`, and the net result of the stay (chips). */
function settleWallet(): void {
  const w = loadWallet();
  if (!w) return;
  clearWallet(); // first: never pay out twice
  P.host!.cash.settle(w.last, w.invested);
  const d = w.last - w.invested;
  P.msg = `Đã trả ${fmtBB(w.last)} về Cash (${d >= 0 ? '+' : '−'}${fmtBB(Math.abs(d))} so với lúc mang sang).`;
}
const fmtBB = (chips: number) => `${(Math.floor(chips / (PVP_BB / 10)) / 10).toFixed(1).replace(/\.0$/, '')}bb`;

/** Keep the wallet record in step with the table: last stack seen, and top-ups (new buy-ins). */
function trackWallet(c: PvpClient) {
  const w = loadWallet();
  if (!w || w.code !== c.code) return;
  const v = c.view;
  const me = v && v.you !== null ? v.seats[v.you] : null;
  if (!me) return;
  let dirty = false;
  if (me.invested > w.invested) { w.invested = me.invested; dirty = true; }
  if (me.stack !== w.last) { w.last = me.stack; dirty = true; }
  if (dirty) saveWallet(w);
}

/** The buy-in the lobby is offering from the Cash session, or why not. */
function walletOffer(): { ok: true; maxBB: number; minBB: number } | { ok: false; why: string } {
  const b = P.host!.cash.balance();
  if (!b) return { ok: false, why: 'Chưa có phiên Cash để mang chip sang. Bạn vào bàn với 200BB ảo.' };
  if (b.busy) return { ok: false, why: 'Đang có ván Cash dở. Chơi xong ván đó rồi mới mang chip sang được; bây giờ bạn vào bàn với 200BB ảo.' };
  const max = Math.min(b.stack, PVP_MAX_BUYIN);
  if (max < PVP_MIN_BUYIN) return { ok: false, why: `Chip Cash còn ${fmtBB(b.stack)}, chưa đủ ${fmtBB(PVP_MIN_BUYIN)} để mang sang. Bạn vào bàn với 200BB khởi đầu (ảo, không lấy từ Cash).` };
  return { ok: true, minBB: PVP_MIN_BUYIN / PVP_BB, maxBB: Math.floor(max / PVP_BB) };
}

/** The page opened with ?room=CODE */
export const pvpLinkCode = () => P.code;

/** Your turn in a room while another tab is open: main shows a dot on the PvP tab. */
export function pvpBadge(): boolean {
  const v = P.client?.view;
  return !!v && P.client!.status === 'open' && !!v.legal;
}

const inRoom = () => !!P.client && (P.client.status === 'open' || P.client.status === 'connecting' || P.client.status === 'reconnecting');

function changed() {
  const c = P.client!;
  if (c.status === 'ended') {
    // another tab/device took the seat over ('replaced'): the chips are still at the table, theirs to bring home
    const w = loadWallet();
    if (w && w.code === c.code && c.ended !== 'replaced') settleWallet();
  } else trackWallet(c);
  if (c.status === 'ended' && c.ended && c.ended !== 'left') P.popup = END_TEXT[c.ended];
  if (c.status === 'ended') stopTicker();
  else startTicker();
  // vibrate once when it becomes your turn
  const v = c.view;
  if (v?.legal) {
    const key = `${v.handId}:${v.street}:${v.pot}`;
    if (key !== P.buzzKey) {
      P.buzzKey = key;
      if (P.host!.settings().vibrate && 'vibrate' in navigator) { try { navigator.vibrate(60); } catch { /* ignore */ } }
    }
  }
  const badge = pvpBadge();
  if (P.host!.isActive() || badge !== P.lastBadge) P.host!.render();
  P.lastBadge = badge;
}

function startTicker() {
  if (P.ticker) return;
  P.ticker = setInterval(tick, 200);
}
function stopTicker() { clearInterval(P.ticker); P.ticker = 0 as unknown as ReturnType<typeof setInterval>; }

/** Countdown bars and seconds, updated in place (no full re-render). */
function tick() {
  if (!P.host?.isActive() || !P.client) return;
  const now = P.client.serverNow();
  document.querySelectorAll<HTMLElement>('[data-deadline]').forEach(el => {
    const left = Math.max(0, Number(el.dataset.deadline) - now);
    const frac = Math.min(1, left / ACTION_MS);
    el.style.setProperty('--t', String(frac));
    el.classList.toggle('low', left < 8000);
    const s = el.querySelector('b');
    if (s) s.textContent = String(Math.ceil(left / 1000));
  });
  document.querySelectorAll<HTMLElement>('[data-nexthand]').forEach(el => {
    const b = el.querySelector('b');
    if (b) b.textContent = String(Math.max(0, Math.ceil((Number(el.dataset.nexthand) - now) / 1000)));
  });
  // drop expired emoji bubbles
  if (P.client.emojis.some(x => Date.now() - x.at > 3500)) {
    P.client.emojis = P.client.emojis.filter(x => Date.now() - x.at <= 3500);
    P.host.render();
  }
}

// ------------------------------------------------------------------ formatting

const S = () => P.host!.settings();
const fmt = (chips: number) => fmtChips(chips, PVP_BB, S().unit);
const amt = (chips: number) => amountHTML(chips, PVP_BB, S().unit);
const netBB = (chips: number) => `${chips >= 0 ? '+' : '−'}${Math.abs(chips / PVP_BB).toFixed(1).replace(/\.0$/, '')}bb`;

function dealCls(handId: number, c: Card): string {
  const k = `${handId}:${c}`;
  if (P.seenCards.has(k)) return '';
  P.seenCards.add(k);
  return 'deal';
}

// ------------------------------------------------------------------ layout

interface XY { x: number; y: number }
/** Seat slots clockwise from you (bottom). Narrow = phone portrait. */
const SLOTS_WIDE: XY[] = [
  { x: 50, y: 87 }, { x: 19, y: 79 }, { x: 7, y: 47 }, { x: 20, y: 15 }, { x: 50, y: 7 }, { x: 80, y: 15 }, { x: 93, y: 47 }, { x: 81, y: 79 },
];
const SLOTS_NARROW: XY[] = [
  { x: 50, y: 88 }, { x: 13, y: 73 }, { x: 11, y: 46 }, { x: 18, y: 18 }, { x: 50, y: 7 }, { x: 82, y: 18 }, { x: 89, y: 46 }, { x: 87, y: 73 },
];
/** Phone held sideways: the table is short, so seats hug the rail and labels float. */
const SLOTS_LAND: XY[] = [
  { x: 50, y: 83 }, { x: 19, y: 80 }, { x: 7, y: 47 }, { x: 19, y: 15 }, { x: 50, y: 12 }, { x: 81, y: 15 }, { x: 93, y: 47 }, { x: 81, y: 80 },
];
/** Phone portrait is too tight for computed spots: bet chips and dealer button per slot, by hand. */
const CHIPS_NARROW: XY[] = [
  { x: 50, y: 74 }, { x: 33, y: 67 }, { x: 25, y: 58 }, { x: 33, y: 31 }, { x: 50, y: 22 }, { x: 67, y: 31 }, { x: 75, y: 58 }, { x: 67, y: 67 },
];
const DEALER_NARROW: XY[] = [
  { x: 69, y: 82 }, { x: 28, y: 77 }, { x: 25, y: 50 }, { x: 32, y: 20 }, { x: 64, y: 11 }, { x: 68, y: 20 }, { x: 75, y: 50 }, { x: 72, y: 77 },
];
const CENTER: XY = { x: 50, y: 47 };
const lerp = (a: XY, b: XY, t: number): XY => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

function slotsNow(): XY[] {
  if (window.matchMedia('(orientation: landscape) and (max-height: 520px)').matches) return SLOTS_LAND;
  return window.matchMedia('(max-width: 639px)').matches ? SLOTS_NARROW : SLOTS_WIDE;
}

// ------------------------------------------------------------------ render: lobby

function walletHTML(): string {
  const o = walletOffer();
  if (!o.ok) return `<div class="note">${o.why}</div>`;
  const bb = Math.min(o.maxBB, Math.max(o.minBB, P.buyInBB || Math.min(o.maxBB, 200)));
  return `<div class="pvp-wallet">
    <label class="pvp-check"><input type="checkbox" id="pvp-wallet" ${P.useWallet ? 'checked' : ''}> <span>Mang chip từ Cash sang <small>(có ${fmtBB(P.host!.cash.balance()!.stack)})</small></span></label>
    ${P.useWallet ? `<label class="pvp-field"><span>Số chip mang vào (${o.minBB}–${o.maxBB}bb)</span><input id="pvp-buyin" type="number" inputmode="numeric" min="${o.minBB}" max="${o.maxBB}" step="1" value="${bb}"></label>
    <div class="note">Rời bàn thì chip còn lại về Cash; thắng thua ở đây tính vào Cash. Không mang thì vào bàn với 200BB ảo như cũ.</div>` : '<div class="note">Bạn vào bàn với 200BB ảo, không liên quan Cash.</div>'}
  </div>`;
}

function lobbyHTML(): string {
  const base = serverBase();
  return `<div class="pvp-lobby panel">
    <h3>Chơi với bạn bè</h3>
    <div class="note">Tối đa 8 người một bàn · blind 50/100 · vào bàn 200BB (hoặc chip mang từ Cash), hết chip thì top-up · thoát giữa ván là mất số chip đã cược · không có trainer.</div>
    <label class="pvp-field"><span>Tên của bạn</span><input id="pvp-name" maxlength="16" autocomplete="nickname" placeholder="Ví dụ: Dong" value="${escapeHTML(P.name)}"></label>
    ${walletHTML()}
    ${P.code ? `<div class="pvp-invite">Bạn được mời vào phòng <b>${P.code}</b></div>` : ''}
    <div class="pvp-join">
      <input id="pvp-code" maxlength="6" autocapitalize="characters" autocomplete="off" placeholder="Mã phòng" value="${escapeHTML(P.code)}">
      <button class="btn ${P.code ? 'primary' : ''}" data-act="pvp-join" ${P.busy ? 'disabled' : ''}>Vào phòng</button>
    </div>
    <button class="btn ${P.code ? '' : 'primary'}" data-act="pvp-create" ${P.busy ? 'disabled' : ''}>Tạo phòng mới</button>
    ${P.msg ? `<div class="pvp-msg">${P.msg}</div>` : ''}
    ${base !== DEFAULT_SERVER ? `<div class="note">Máy chủ: ${escapeHTML(base)}</div>` : ''}
  </div>`;
}

// ------------------------------------------------------------------ render: table

function seatHTML(v: TableView, s: PublicSeat | null, seat: number, slotIdx: number, felt: string[], canMove: boolean): string {
  const slots = slotsNow();
  const narrow = slots === SLOTS_NARROW;
  const slot = slots[slotIdx];
  const you = v.you;
  if (!s) {
    const isHost = v.you !== null && v.hostSeat === v.you;
    if (!canMove && !isHost) return '';
    const sit = canMove ? `<button class="nm" data-act="pvp-seat" data-seat="${seat}">+ Ngồi đây</button>` : '';
    const bot = isHost ? `<button class="addbot" data-act="pvp-addbot" data-seat="${seat}">+ Bot</button>` : '';
    return `<div class="seat empty" style="left:${slot.x}%;top:${slot.y}%"><div class="plate">${sit}${bot}</div></div>`;
  }
  const hero = seat === you;
  const res = v.phase === 'between' ? v.lastResult : null;
  const winner = !!res && res.net[seat] !== undefined && res.pots.some(p => p.winners.includes(seat));
  const toact = v.toActSeat === seat;
  let cards = '';
  if (s.cards) cards = s.cards.map(c => cardHTML(c, hero ? dealCls(v.handId, c) : '')).join('');
  else if (s.hasCards) cards = cardHTML(null) + cardHTML(null);
  let label = '';
  if (s.act && !hero && v.phase === 'hand') {
    const key = `${v.handId}:${seat}:${s.act.kind}:${s.act.to}:${v.street}`;
    const fresh = S().actionFx && !P.seenActs.has(key);
    P.seenActs.add(key);
    const text = s.act.kind === 'allin' ? 'ALL-IN' : s.act.kind.toUpperCase();
    const a = (s.act.kind === 'call' || s.act.kind === 'bet' || s.act.kind === 'raise' || s.act.kind === 'allin') && s.act.to > 0 ? ` <b>${amt(s.act.to)}</b>` : '';
    label = `<div class="alabel a-${s.act.kind}${fresh ? ' pop' : ''}${s.act.latest ? '' : ' old'}">${text}${a}</div>`;
  }
  if (res && res.net[seat] !== undefined && res.net[seat] > 0) label = `<div class="alabel a-call">+${amt(res.net[seat])}</div>`;
  const top = slot.y < 15;
  const flags = [
    !s.connected && !s.leaving ? '<span class="flag off">mất kết nối</span>' : '',
    s.leaving ? '<span class="flag off">đã rời</span>' : '',
    s.sittingOut && !s.leaving ? '<span class="flag">ngồi ngoài</span>' : '',
    s.needsTopup && !s.leaving ? '<span class="flag">hết chip</span>' : '',
  ].join('');
  const emo = P.client!.emojis.find(x => x.seat === seat);
  const timer = toact && v.deadline ? `<div class="tbar" data-deadline="${v.deadline}"><i></i></div>` : '';
  const cls = ['seat', slot.x < 30 ? 'side-l' : slot.x > 70 ? 'side-r' : '', top ? 'top' : '', hero ? 'hero' : '',
    s.folded ? 'folded' : '', toact ? 'toact' : '', winner ? 'winner' : '', s.allIn && !s.folded ? 'allin' : '',
    !s.connected || s.sittingOut || s.leaving ? 'away' : ''].join(' ');
  const labelSlot = hero ? '' : `<div class="alabel-slot">${label}</div>`;
  // bet chip and dealer button on the felt
  if (s.bet > 0 && v.phase === 'hand') {
    const p = narrow ? CHIPS_NARROW[slotIdx] : lerp(slot, CENTER, hero ? 0.36 : 0.5);
    felt.push(`<div class="chipbet" style="left:${p.x}%;top:${p.y}%"><i class="coin"></i>${amt(s.bet)}</div>`);
  }
  if (v.buttonSeat === seat) {
    let p: XY;
    if (narrow) p = DEALER_NARROW[slotIdx];
    else if (hero) p = { x: slot.x + 19, y: slot.y - 6 }; // beside your cards
    else {
      // toward the centre, then sideways off the chip's line
      const dx = CENTER.x - slot.x, dy = CENTER.y - slot.y, len = Math.hypot(dx, dy) || 1;
      const q = lerp(slot, CENTER, 0.3);
      p = { x: q.x - (dy / len) * 8, y: q.y + (dx / len) * 8 };
    }
    felt.push(`<div class="dchip" style="left:${p.x}%;top:${p.y}%">D</div>`);
  }
  // the host can remove a bot right from its seat (also mid-hand: it folds and leaves)
  const kickBot = s.bot && v.you !== null && v.hostSeat === v.you && !s.leaving
    ? `<button class="kickbot" data-act="pvp-kick" data-seat="${seat}" title="Bỏ bot ${escapeHTML(s.name)}" aria-label="Bỏ bot ${escapeHTML(s.name)}">✕</button>` : '';
  return `<div class="${cls}" style="left:${slot.x}%;top:${slot.y}%">
    ${top ? '' : labelSlot}
    <div class="cards">${cards}</div>
    <div class="plate">${kickBot}${posTokenHTML(s.position, S().posColor)}
      <div class="nm">${s.isHost ? '<i class="crown" title="Chủ phòng">★</i>' : ''}${s.bot ? '<i class="bottag">BOT</i>' : ''}${escapeHTML(s.name)}</div>
      <div class="stk">${s.stack === 0 && s.allIn && v.phase === 'hand' ? 'All-in' : fmt(s.stack)}</div>${flags ? `<div class="flags">${flags}</div>` : ''}${timer}</div>
    ${top ? labelSlot : ''}
    ${emo ? `<div class="emo">${EMOJIS[emo.e]}</div>` : ''}
  </div>`;
}

function resultLine(v: TableView): string {
  const res = v.phase === 'between' ? v.lastResult : null;
  if (!res) return '';
  const winners = [...new Set(res.pots.flatMap(p => p.winners))];
  const names = winners.map(s => (s === v.you && res.net[s] !== undefined ? 'Bạn' : escapeHTML(res.names?.[s] ?? v.seats[s]?.name ?? '?')));
  const mine = v.you !== null ? res.net[v.you] : undefined;
  const me = mine === undefined ? '' : mine > 0 ? ` · bạn <b class="pos">+${fmt(mine)}</b>` : mine < 0 ? ` · bạn <b class="neg">−${fmt(-mine)}</b>` : '';
  return `${names.join(', ')} thắng${me}`;
}

function tableHTML(v: TableView): string {
  const you = v.you ?? 0;
  const me = v.you !== null ? v.seats[v.you] : null;
  const canMove = !!me && !me.inHand;
  const felt: string[] = [];
  const seats: string[] = [];
  for (let seat = 0; seat < PVP_SEATS; seat++) {
    seats.push(seatHTML(v, v.seats[seat], seat, (seat - you + PVP_SEATS) % PVP_SEATS, felt, canMove));
  }
  const board = v.board.map((c, i) => cardHTML(c, `${dealCls(v.handId, c)} b${i}`)).join('');
  const center = v.phase === 'waiting'
    ? `<div class="pvp-code-big"><span>Mã phòng</span><b>${P.client!.code}</b></div>`
    : `<div class="board">${board}</div>
       ${v.phase === 'hand' || v.pot ? `<div class="pot"><span>Pot</span> <b>${amt(v.pot)}</b>${v.phase === 'hand' && v.street !== null ? `<em>${STREET_NAMES[v.street]}</em>` : ''}</div>` : ''}
       ${resultLine(v) ? `<div class="result-line">${resultLine(v)}</div>` : ''}`;
  return `<div class="table-wrap t8">
    <div class="felt"></div>
    <div class="center">${center}</div>
    ${felt.join('')}
    ${seats.join('')}
  </div>`;
}

function infoBarHTML(v: TableView | null): string {
  const c = P.client!;
  const st = c.status === 'open' ? '<span class="net on">● Đã kết nối</span>'
    : c.status === 'reconnecting' ? '<span class="net warn">● Đang kết nối lại…</span>'
    : '<span class="net warn">● Đang kết nối…</span>';
  const me = v && v.you !== null ? v.seats[v.you] : null;
  return `<div class="infobar">
    <span>Phòng <b>${c.code}</b> · blinds <b>50/100</b></span>
    ${v && v.handId ? `<span>Ván <b>${v.handId}</b></span>` : ''}
    ${me ? `<span>Bạn <b class="${me.net >= 0 ? 'pos' : 'neg'}">${netBB(me.net)}</b>${me.buyIns > 1 ? ` · mua vào ${me.buyIns} lần` : ''}</span>` : ''}
    ${st}
  </div>`;
}

// ------------------------------------------------------------------ render: actions

function sizePresets(v: TableView): { label: string; to: number }[] {
  const L = v.legal!;
  const bets = v.seats.map(s => s?.bet ?? 0);
  const current = Math.max(...bets);
  const potAfterCall = v.pot + L.toCall;
  const clamp = (x: number) => Math.max(L.minTo, Math.min(L.maxTo, Math.round(x / 10) * 10));
  const list: { label: string; to: number }[] = [];
  if (v.street === 0) {
    if (current <= PVP_BB) for (const x of [2.5, 3, 4]) list.push({ label: `${x}bb`, to: clamp(x * PVP_BB) });
    else for (const x of [2.5, 3]) list.push({ label: `${x}x`, to: clamp(x * current) });
  } else {
    for (const [lab, f] of [['⅓', 1 / 3], ['½', 0.5], ['¾', 0.75], ['Pot', 1]] as [string, number][]) list.push({ label: lab, to: clamp(current + f * potAfterCall) });
  }
  list.push({ label: 'All-in', to: L.maxTo });
  return list.filter((p, i) => list.findIndex(q => q.to === p.to) === i);
}

function emojiBar(): string {
  if (!P.emojiOpen) return '';
  return `<div class="emoji-bar">${EMOJIS.map((e, i) => `<button data-act="pvp-emoji" data-e="${i}">${e}</button>`).join('')}</div>`;
}

/** Why no hand is being dealt: list who is not ready. */
function waitingReasons(v: TableView, isHost: boolean): string {
  const seats = v.seats.filter((s): s is PublicSeat => !!s && !s.leaving);
  const ready = seats.filter(s => s.stack > 0 && s.connected && !s.sittingOut);
  const why = seats.filter(s => !ready.includes(s)).map(s => {
    const who = s.isYou ? 'Bạn' : escapeHTML(s.name);
    const r = s.needsTopup ? 'hết chip, chờ top-up' : !s.connected ? 'mất kết nối' : 'đang ngồi ngoài';
    return `<li>${who}: ${r}</li>`;
  }).join('');
  if (ready.length >= 2 && !ready.some(s => !s.bot)) {
    return `<div class="waiting">Bot không tự chơi với nhau: cần ít nhất 1 người sẵn sàng.${why ? `<ul class="why">${why}</ul>` : ''}</div>`;
  }
  if (ready.length >= 2) {
    return isHost ? '<button class="btn primary" data-act="pvp-next">Chia ván mới</button>' : '<div class="waiting">Sắp chia ván mới…</div>';
  }
  const more = isHost ? ' Mời thêm bạn hoặc thêm bot.' : ' Mời thêm bạn vào phòng.';
  const add = isHost && seats.length < PVP_SEATS ? '<button class="btn" data-act="pvp-addbot">+ Thêm bot</button>' : '';
  return `<div class="waiting">Cần ít nhất 2 người sẵn sàng để chia ván (đang có ${ready.length}).${why ? `<ul class="why">${why}</ul>` : more}</div>${add}`;
}

function smallRow(v: TableView): string {
  const me = v.you !== null ? v.seats[v.you] : null;
  return `<div class="row pvp-small">
    <button class="btn ghost" data-act="pvp-emoji-open">${P.emojiOpen ? 'Đóng' : '😊 Emoji'}</button>
    ${me && v.started ? (me.sittingOut ? '<button class="btn ghost" data-act="pvp-sitin">Vào lại bàn</button>' : '<button class="btn ghost" data-act="pvp-sitout">Ngồi ngoài</button>') : '<button class="btn ghost" data-act="pvp-share">Mời bạn</button>'}
  </div>`;
}

function actionsHTML(v: TableView | null): string {
  const c = P.client!;
  if (!v || c.status === 'connecting') return `<div class="actions"><div class="waiting">Đang vào phòng ${c.code}…</div></div>`;
  if (c.status === 'reconnecting') return `<div class="actions"><div class="waiting">Mất kết nối, đang nối lại… Ghế của bạn được giữ 2 phút.</div></div>`;
  if (v.waitingSeat) {
    return `<div class="actions"><div class="waiting seatwait"><b>Phòng đã đủ 8 ghế.</b> Một bot sẽ nhường ghế cho bạn ngay khi ván này kết thúc…</div>${emojiBar()}</div>`;
  }
  const me = v.you !== null ? v.seats[v.you] : null;
  const isHost = v.hostSeat === v.you;
  const players = v.seats.filter(Boolean).length;

  if (v.legal && v.toActSeat === v.you) {
    const L = v.legal;
    const key = `${v.handId}:${v.street}:${v.pot}`;
    if (key !== P.raiseKey) {
      P.raiseKey = key; P.sizingOpen = false;
      const presets = sizePresets(v);
      P.raiseTo = presets.length > 1 ? presets[Math.min(1, presets.length - 2)].to : L.minTo;
    }
    const raiseLabel = P.raiseTo >= L.maxTo ? 'All-in' : L.isBet ? 'Bet' : 'Raise';
    const clock = v.deadline ? `<div class="pvp-clock" data-deadline="${v.deadline}">Lượt của bạn · còn <b>${Math.ceil(Math.max(0, v.deadline - c.serverNow()) / 1000)}</b> giây<i></i></div>` : '';
    const compact = window.matchMedia('(max-width: 959px)').matches;
    const callBtn = L.canCheck ? '<button class="btn call" data-act="pvp-check">Check</button>' : `<button class="btn call" data-act="pvp-call">Call<small>${fmt(L.toCall)}</small></button>`;
    const sizes = `<div class="sizes">${sizePresets(v).map(p => `<button data-act="pvp-size" data-to="${p.to}" class="${p.to === P.raiseTo ? 'on' : ''}">${p.label}</button>`).join('')}</div>
      <div class="slider"><input id="pvp-slider" type="range" min="${L.minTo}" max="${L.maxTo}" step="10" value="${P.raiseTo}"><output id="pvp-out">${fmt(P.raiseTo)}</output></div>`;
    if (compact && L.canRaise && !P.sizingOpen) {
      return `<div class="actions">${clock}<div class="row">
        ${L.canFold ? '<button class="btn fold" data-act="pvp-fold">Fold</button>' : ''}${callBtn}
        <button class="btn raise" data-act="pvp-sizing">${L.isBet ? 'Bet' : 'Raise'} ▴<small>chọn size</small></button></div></div>`;
    }
    if (compact && L.canRaise) {
      return `<div class="actions">${clock}${sizes}<div class="row"><button class="btn" data-act="pvp-sizing-close">Huỷ</button>
        <button class="btn raise" data-act="pvp-raise" id="pvp-raise">${raiseLabel}<small id="pvp-raise-amt">${fmt(P.raiseTo)}</small></button></div></div>`;
    }
    return `<div class="actions">${clock}${L.canRaise ? sizes : ''}<div class="row">
      ${L.canFold ? '<button class="btn fold" data-act="pvp-fold">Fold</button>' : ''}${callBtn}
      ${L.canRaise ? `<button class="btn raise" data-act="pvp-raise" id="pvp-raise">${raiseLabel}<small id="pvp-raise-amt">${fmt(P.raiseTo)}</small></button>` : ''}
    </div></div>`;
  }

  let main = '';
  const topup = me?.needsTopup ? `<button class="btn primary" data-act="pvp-topup">Top-up ${topupChips(c) / PVP_BB}BB<small>${loadWallet()?.code === c.code ? 'tính vào Cash như một lần mua thêm' : 'bạn đã hết chip'}</small></button>` : '';
  if (topup && v.phase !== 'between') {
    main = topup;
  } else if (!v.started) {
    main = isHost
      ? `<button class="btn primary" data-act="pvp-start" ${players < 2 ? 'disabled' : ''}>Bắt đầu${players < 2 ? '<small>cần ít nhất 2 người (hoặc thêm bot)</small>' : `<small>${players} người đã ngồi</small>`}</button>
         ${players < PVP_SEATS ? '<button class="btn" data-act="pvp-addbot">+ Thêm bot</button>' : ''}`
      : `<div class="waiting">Chờ chủ phòng bắt đầu… (${players} người đã ngồi)</div>`;
  } else if (v.paused && v.phase !== 'hand') {
    main = isHost ? '<button class="btn primary" data-act="pvp-resume">Tiếp tục chơi</button>' : '<div class="waiting">Chủ phòng đang tạm dừng bàn</div>';
  } else if (v.phase === 'waiting') {
    main = waitingReasons(v, isHost);
  } else if (v.phase === 'between') {
    const left = v.nextHandAt ? Math.max(0, Math.ceil((v.nextHandAt - c.serverNow()) / 1000)) : 0;
    main = `${topup}<div class="waiting" data-nexthand="${v.nextHandAt ?? 0}">Ván tiếp theo tự chia sau <b>${left}</b> giây</div>
      ${isHost && !topup ? '<button class="btn primary" data-act="pvp-next">Chia ván mới ngay</button>' : ''}`;
  } else {
    const who = v.toActSeat !== null ? v.seats[v.toActSeat]?.name ?? '' : '';
    main = `<div class="waiting">${me?.inHand ? '' : 'Bạn chờ ván sau · '}${escapeHTML(who)} đang suy nghĩ…</div>`;
  }
  return `<div class="actions">${main}${emojiBar()}${smallRow(v)}</div>`;
}

// ------------------------------------------------------------------ render: side panel

function sideHTML(v: TableView | null): string {
  const c = P.client!;
  const isHost = !!v && v.hostSeat === v.you;
  const rows = v ? v.seats.map((s, i) => {
    if (!s) return '';
    const hud = s.hud.hands ? `${Math.round(s.hud.vpip / s.hud.hands * 100)}/${Math.round(s.hud.pfr / s.hud.hands * 100)} · ${s.hud.hands}` : '–';
    const kick = isHost && !s.isYou ? `<button class="mini-btn" data-act="pvp-kick" data-seat="${i}">${s.bot ? 'Bỏ bot' : 'Mời ra'}</button>` : '';
    return `<tr class="${s.isYou ? 'me' : ''}"><td>${s.isHost ? '★ ' : ''}${s.bot ? '<i class="bottag">BOT</i>' : ''}${escapeHTML(s.name)}${!s.connected && !s.leaving ? ' <span class="flag off">mất kết nối</span>' : ''}</td>
      <td class="num">${fmt(s.stack)}</td><td class="num ${s.net >= 0 ? 'pos' : 'neg'}">${netBB(s.net)}</td><td class="num">${s.buyIns}</td><td class="num hudc">${hud}</td><td>${kick}</td></tr>`;
  }).join('') : '';
  const hist = c.history.slice(-8).reverse().map(h => {
    const net = h.net[h.heroIndex];
    return `<div class="hrow-mini"><span>Ván ${h.handId}</span><b class="${net > 0 ? 'pos' : net < 0 ? 'neg' : ''}">${net === 0 ? '0' : netBB(net)}</b></div>`;
  }).join('');
  return `<div class="panel pvp-room">
      <h3>Phòng ${c.code}<span class="grow"></span><button class="mini-btn" data-act="pvp-share">Chia sẻ link</button></h3>
      <div class="note">Gửi link hoặc mã phòng cho bạn bè. Tối đa 8 người, không có người xem.${isHost ? ' Thiếu người thì thêm bot; bạn bè vào sau sẽ được bot nhường ghế.' : ''}</div>
      ${isHost ? `<div class="row host-row">${v?.started ? (v.paused ? '<button class="mini-btn" data-act="pvp-resume">Tiếp tục</button>' : '<button class="mini-btn" data-act="pvp-pause">Tạm dừng sau ván này</button>') : ''}
        <button class="mini-btn" data-act="pvp-addbot" ${v && v.seats.every(Boolean) ? 'disabled' : ''}>+ Thêm bot</button></div>` : ''}
      <button class="btn leave" data-act="pvp-leave">Rời phòng</button>
    </div>
    <div class="panel">
      <h3>Người chơi</h3>
      <table class="ptable"><thead><tr><th>Tên</th><th>Stack</th><th>Lời/lỗ</th><th>Mua</th><th title="VPIP/PFR · số ván">HUD</th><th></th></tr></thead><tbody>${rows}</tbody></table>
    </div>
    <div class="panel">
      <h3>Lịch sử phòng<span class="grow"></span><small>${c.history.length} ván</small></h3>
      ${hist || '<div class="note">Chưa có ván nào. Lịch sử chỉ giữ trong phòng này và bị xoá khi bạn rời phòng.</div>'}
    </div>`;
}

function overlaysHTML(): string {
  let out = '';
  if (P.popup) {
    out += `<div class="modal-bg"><div class="modal"><h2>${P.popup.title}</h2><div class="note">${P.popup.text}</div>
      <button class="btn primary" data-act="pvp-popup-ok">OK</button></div></div>`;
  }
  if (P.confirm) {
    const k = P.confirm;
    const title = k.kind === 'leave' ? 'Rời phòng?' : `Mời ${escapeHTML(k.name)} ra?`;
    const carried = k.kind === 'leave' && loadWallet() !== null;
    const text = k.kind === 'leave'
      ? (carried ? 'Chip còn lại trên bàn sẽ về Cash (chip đã cược trong ván đang chơi thì mất). Lịch sử của phòng này sẽ bị xoá.' : 'Bạn sẽ mất số chip đang có và lịch sử của phòng này. Vào lại sẽ bắt đầu với 200BB.')
      : 'Người này mất ghế và số chip đang có.';
    out += `<div class="modal-bg"><div class="modal"><h2>${title}</h2><div class="note">${text}</div>
      <div class="row"><button class="btn" data-act="pvp-confirm-no">Thôi</button><button class="btn fold" data-act="pvp-confirm-yes">${k.kind === 'leave' ? 'Rời phòng' : 'Mời ra'}</button></div></div></div>`;
  }
  if (P.toast) out += `<div class="toast">${P.toast}</div>`;
  return out;
}

export function pvpMainHTML(): string {
  if (!inRoom()) return lobbyHTML() + overlaysHTML();
  const v = P.client!.view;
  return `${infoBarHTML(v)}${v ? tableHTML(v) : ''}${actionsHTML(v)}${overlaysHTML()}`;
}

export function pvpSideHTML(): string {
  if (!inRoom()) {
    return `<div class="panel"><h3>Cách chơi</h3><div class="note pvp-help">
      <p>1. Nhập tên, bấm <b>Tạo phòng mới</b>.</p><p>2. Bấm <b>Chia sẻ link</b> và gửi cho bạn bè (Zalo, Messenger…), hoặc đọc mã phòng 6 ký tự.</p>
      <p>3. Đủ người thì chủ phòng bấm <b>Bắt đầu</b>. Thiếu người, chủ phòng có thể <b>thêm bot</b>; bot nhường ghế khi bạn bè vào sau. Mỗi lượt có 30 giây.</p>
      <p>Rớt mạng: ghế và chip được giữ 2 phút. Rời phòng: mất chip, vào lại có 200BB.</p></div></div>`;
  }
  return sideHTML(P.client!.view);
}

/** Wire the raise slider after main re-renders. */
export function pvpAfterRender(root: HTMLElement) {
  const sl = root.querySelector<HTMLInputElement>('#pvp-slider');
  if (sl) sl.addEventListener('input', () => { P.raiseTo = Number(sl.value); updateRaise(root); });
  const wc = root.querySelector<HTMLInputElement>('#pvp-wallet');
  if (wc) wc.addEventListener('change', () => { P.useWallet = wc.checked; P.host!.render(); });
  // typing in the buy-in box must not re-render the page (that closes the Android keyboard)
  const bi = root.querySelector<HTMLInputElement>('#pvp-buyin');
  if (bi) bi.addEventListener('input', () => { P.buyInBB = Number(bi.value) || 0; });
  tick();
}

function updateRaise(root: ParentNode) {
  const v = P.client?.view;
  if (!v?.legal) return;
  const out = root.querySelector('#pvp-out'); if (out) out.textContent = fmt(P.raiseTo);
  const sm = root.querySelector('#pvp-raise-amt'); if (sm) sm.textContent = fmt(P.raiseTo);
  const btn = root.querySelector('#pvp-raise');
  if (btn?.firstChild) btn.firstChild.textContent = P.raiseTo >= v.legal.maxTo ? 'All-in' : v.legal.isBet ? 'Bet' : 'Raise';
  root.querySelectorAll<HTMLButtonElement>('.sizes button').forEach(b => b.classList.toggle('on', Number(b.dataset.to) === P.raiseTo));
  const sl = root.querySelector<HTMLInputElement>('#pvp-slider'); if (sl && Number(sl.value) !== P.raiseTo) sl.value = String(P.raiseTo);
}

// ------------------------------------------------------------------ events

function showToast(t: string) {
  P.toast = t;
  clearTimeout(P.toastTimer);
  P.toastTimer = setTimeout(() => { P.toast = ''; P.host!.render(); }, 2200);
  P.host!.render();
}

function readName(root: ParentNode): string | null {
  const el = root.querySelector<HTMLInputElement>('#pvp-name');
  const name = (el?.value ?? P.name).trim().replace(/\s+/g, ' ');
  if (!name) { P.msg = 'Nhập tên trước đã.'; P.host!.render(); return null; }
  if (name.length > 16) { P.msg = 'Tên tối đa 16 ký tự.'; P.host!.render(); return null; }
  P.name = name;
  lsSet(NAME_KEY, name);
  return name;
}

/** Chips to bring from Cash: a number, undefined (play with the virtual 200BB), or null (typed value is wrong). */
function readBuyIn(root: ParentNode): number | undefined | null {
  const o = walletOffer();
  if (!o.ok || !P.useWallet) return undefined;
  const raw = Number(root.querySelector<HTMLInputElement>('#pvp-buyin')?.value ?? P.buyInBB);
  if (!Number.isFinite(raw) || raw < o.minBB || raw > o.maxBB) {
    P.msg = `Số chip mang vào phải từ ${o.minBB} đến ${o.maxBB}bb.`;
    P.host!.render();
    return null;
  }
  P.buyInBB = Math.floor(raw);
  return P.buyInBB * PVP_BB;
}

function connect(code: string, name: string, buyIn?: number) {
  P.client ??= new PvpClient(changed);
  P.client.onWelcome = resumed => {
    if (resumed) return;
    // a brand-new seat: first bring home chips left by an earlier stay, then take the new buy-in out of Cash
    if (loadWallet()) settleWallet();
    const want = P.pendingBuyIn;
    P.pendingBuyIn = undefined;
    if (want === undefined) return;
    if (P.host!.cash.take(want)) saveWallet({ code: P.client!.code, invested: want, last: want });
    else {
      // Cash changed under us (a hand started, chips gone): do not sit on chips that are not ours
      P.client!.leave();
      P.msg = 'Chip Cash đã thay đổi, chưa mang sang được. Thử lại.';
    }
  };
  P.pendingBuyIn = buyIn;
  if (new URLSearchParams(location.search).has('debug')) (window as unknown as { __pvp: PvpClient }).__pvp = P.client;
  P.seenCards.clear(); P.seenActs.clear(); P.raiseKey = '';
  P.msg = '';
  P.client.join(code, name, undefined, buyIn);
  const url = new URL(location.href);
  url.searchParams.set('room', code);
  history.replaceState(null, '', url.toString());
}

async function share() {
  const c = P.client!;
  const url = new URL(location.href);
  url.search = '';
  url.searchParams.set('room', c.code);
  if (serverBase() !== DEFAULT_SERVER) url.searchParams.set('server', serverBase());
  const text = `Vào bàn poker với mình: phòng ${c.code}`;
  try {
    if (navigator.share) { await navigator.share({ title: 'Poker với bạn bè', text, url: url.toString() }); return; }
  } catch { /* cancelled */ return; }
  try { await navigator.clipboard.writeText(url.toString()); showToast('Đã chép link phòng'); }
  catch { showToast(`Mã phòng: ${c.code}`); }
}

function act(type: 'fold' | 'check' | 'call' | 'raise') {
  const v = P.client?.view;
  if (!v?.legal) return;
  if (type === 'raise') P.client!.send({ t: 'act', handId: v.handId, a: v.legal.isBet ? 'bet' : 'raise', to: P.raiseTo });
  else P.client!.send({ t: 'act', handId: v.handId, a: type });
  P.sizingOpen = false;
}

/** Top-up size: 200BB, or for Cash chips a fresh buy-in of the Cash table's depth. */
function topupChips(c: PvpClient): number {
  if (loadWallet()?.code !== c.code) return PVP_STACK;
  const d = P.host!.cash.balance()?.depth ?? PVP_STACK;
  return d < PVP_MIN_BUYIN ? PVP_STACK : Math.min(PVP_MAX_BUYIN, d); // under 100BB: start again from 200BB
}
function topupMsg(c: PvpClient) { return loadWallet()?.code === c.code ? { t: 'topup' as const, amount: topupChips(c) } : { t: 'topup' as const }; }

/** Handle a click inside the PvP screen. Returns false if main should handle it. */
export function pvpClick(el: HTMLElement, root: HTMLElement): boolean {
  const a = el.dataset.act ?? '';
  if (!a.startsWith('pvp-')) return false;
  const c = P.client;
  switch (a) {
    case 'pvp-create': {
      const name = readName(root); if (!name) break;
      const buyIn = readBuyIn(root); if (buyIn === null) break;
      P.busy = true; P.msg = ''; P.host!.render();
      createRoom().then(code => { P.busy = false; P.code = code; connect(code, name, buyIn); })
        .catch(() => { P.busy = false; P.msg = 'Không tạo được phòng: không kết nối được máy chủ. Kiểm tra mạng rồi thử lại.'; P.host!.render(); });
      break;
    }
    case 'pvp-join': {
      const name = readName(root); if (!name) break;
      const raw = root.querySelector<HTMLInputElement>('#pvp-code')?.value ?? '';
      const code = normalizeRoomCode(raw);
      if (!code) { P.msg = 'Mã phòng gồm 6 ký tự (chữ và số).'; P.host!.render(); break; }
      const buyIn = readBuyIn(root); if (buyIn === null) break;
      P.code = code;
      connect(code, name, buyIn);
      break;
    }
    case 'pvp-seat': c?.send({ t: 'seat', seat: Number(el.dataset.seat) }); break;
    case 'pvp-start': c?.send({ t: 'host', cmd: 'start' }); break;
    case 'pvp-pause': c?.send({ t: 'host', cmd: 'pause' }); break;
    case 'pvp-resume': c?.send({ t: 'host', cmd: 'resume' }); break;
    case 'pvp-next': c?.send({ t: 'host', cmd: 'next' }); break;
    case 'pvp-topup': c?.send(topupMsg(c)); break;
    case 'pvp-sitout': c?.send({ t: 'sitOut' }); break;
    case 'pvp-sitin': c?.send({ t: 'sitIn' }); break;
    case 'pvp-fold': act('fold'); break;
    case 'pvp-check': act('check'); break;
    case 'pvp-call': act('call'); break;
    case 'pvp-raise': act('raise'); break;
    case 'pvp-size': P.raiseTo = Number(el.dataset.to); updateRaise(root); break;
    case 'pvp-sizing': P.sizingOpen = true; P.host!.render(); break;
    case 'pvp-sizing-close': P.sizingOpen = false; P.host!.render(); break;
    case 'pvp-emoji-open': P.emojiOpen = !P.emojiOpen; P.host!.render(); break;
    case 'pvp-emoji': c?.send({ t: 'emoji', e: Number(el.dataset.e) }); P.emojiOpen = false; P.host!.render(); break;
    case 'pvp-share': share(); break;
    case 'pvp-leave': P.confirm = { kind: 'leave' }; P.host!.render(); break;
    case 'pvp-addbot': {
      const seat = el.dataset.seat !== undefined ? Number(el.dataset.seat) : undefined;
      c?.send({ t: 'host', cmd: 'addBot', seat });
      break;
    }
    case 'pvp-kick': {
      const seat = Number(el.dataset.seat);
      if (c?.view?.seats[seat]?.bot) { c.send({ t: 'host', cmd: 'kick', seat }); break; }
      P.confirm = { kind: 'kick', seat, name: c?.view?.seats[seat]?.name ?? '' };
      P.host!.render();
      break;
    }
    case 'pvp-confirm-no': P.confirm = null; P.host!.render(); break;
    case 'pvp-confirm-yes': {
      const k = P.confirm; P.confirm = null;
      if (k?.kind === 'leave' && c) {
        c.leave();
        P.code = '';
        const url = new URL(location.href); url.searchParams.delete('room'); history.replaceState(null, '', url.toString());
      } else if (k?.kind === 'kick') c?.send({ t: 'host', cmd: 'kick', seat: k.seat });
      P.host!.render();
      break;
    }
    case 'pvp-popup-ok': {
      const wasFull = P.client?.ended === 'roomFull';
      P.popup = null;
      if (!wasFull) {
        P.code = '';
        const url = new URL(location.href); url.searchParams.delete('room'); history.replaceState(null, '', url.toString());
      }
      P.host!.render();
      break;
    }
    default: return false;
  }
  return true;
}

/** Keyboard: F fold, C check/call, R raise. */
export function pvpKey(e: KeyboardEvent): boolean {
  const v = P.client?.view;
  if (!v?.legal || (e.target as HTMLElement)?.tagName === 'INPUT') return false;
  if (e.key === 'f' && v.legal.canFold) act('fold');
  else if (e.key === 'c') act(v.legal.canCheck ? 'check' : 'call');
  else if (e.key === 'r' && v.legal.canRaise) act('raise');
  else return false;
  return true;
}
