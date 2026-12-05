/**
 * "Shared wallet" between the Cash session and the friends (PvP) table.
 *
 * Sitting down with Cash chips moves them out of the Cash hero stack; leaving the friends table
 * (for any reason) moves what is left back. The server cannot check any of this: it has no accounts,
 * so the amount a player brings is simply declared (and range-checked). This record, kept in
 * localStorage, is what lets the chips find their way home even if the app is closed first.
 *
 * Chips are 1:1 (both tables use 100 chips per big blind).
 */
const KEY = 'gtoft.v1.pvpwallet';

export interface WalletRec {
  /** room the chips are in */
  code: string;
  /** chips taken from Cash so far (first buy-in + top-ups) */
  invested: number;
  /** last stack seen at the table (chips already bet in the running hand are not counted) */
  last: number;
}

export function loadWallet(): WalletRec | null {
  try {
    const x = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (x && typeof x.code === 'string' && Number.isFinite(x.invested) && Number.isFinite(x.last)) return x as WalletRec;
  } catch { /* ignore */ }
  return null;
}
export function saveWallet(w: WalletRec) { try { localStorage.setItem(KEY, JSON.stringify(w)); } catch { /* ignore */ } }
export function clearWallet() { try { localStorage.removeItem(KEY); } catch { /* ignore */ } }

/** What the friends screen needs from the Cash session (implemented by main.ts). */
export interface CashPort {
  /** Hero's Cash stack in chips, the session depth, and whether a Cash hand is running (stack can't be touched then). */
  balance(): { stack: number; depth: number; busy: boolean } | null;
  /** Take `chips` out of the hero stack (they are not counted as a Cash loss). False if not possible. */
  take(chips: number): boolean;
  /** Settle a finished stay: `last` chips come back, `invested` is what was taken out in total. */
  settle(last: number, invested: number): void;
}
