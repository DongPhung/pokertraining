/**
 * Small HTML helpers shared by the PvE screens (main.ts) and the PvP table (pvp.ts).
 * They take the display settings as arguments instead of reading the PvE state.
 */
import { type Card, rankOf, suitOf, RANKS, SUIT_SYMBOLS } from '../engine/cards';

export type Unit = 'bb' | 'chips';

export function cardHTML(c: Card | null, extra = ''): string {
  if (c === null) return `<div class="card back ${extra}"></div>`;
  const s = suitOf(c);
  return `<div class="card ${'cdhs'[s]} ${extra}"><span class="r">${RANKS[rankOf(c)].replace('T', '10')}</span><span class="s">${SUIT_SYMBOLS[s]}</span></div>`;
}

/** "14.5bb" or "1,450" / "14.5K" depending on the unit setting. */
export function fmtChips(chips: number, bb: number, unit: Unit | string): string {
  if (unit === 'chips') {
    const c = Math.round(chips);
    return c >= 100000 ? (c / 1000).toFixed(0) + 'K' : c >= 10000 ? (c / 1000).toFixed(1).replace(/\.0$/, '') + 'K' : c.toLocaleString('vi-VN');
  }
  const v = chips / bb;
  const s = v >= 100 ? v.toFixed(0) : v.toFixed(1);
  return s.replace(/\.0$/, '') + 'bb';
}

/** Amount with a smaller unit: "14" + "bb". */
export function amountHTML(chips: number, bb: number, unit: Unit | string): string {
  const t = fmtChips(chips, bb, unit);
  const m = t.match(/^(.*?)(bb|K)?$/)!;
  return `${m[1]}${m[2] ? `<small>${m[2]}</small>` : ''}`;
}

/** Position token on the plate corner (BTN is marked by the dealer chip instead). */
export function posTokenHTML(name: string | undefined, posColor: boolean): string {
  if (!name || name === 'BTN') return '';
  const label = name === 'BTN/SB' ? 'SB' : name === 'UTG+1' ? 'UTG1' : name;
  const cls = posColor ? `p-${label.toLowerCase().replace(/[^a-z0-9]/g, '')}` : 'p-plain';
  return `<span class="ptok ${cls}">${label}</span>`;
}

export const escapeHTML = (s: string) =>
  s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
