import type { Hand } from '../engine/game';
import { neededSolves, PREFLOP_ITERS, PUSHFOLD_ITERS } from '../bot/advisor';
import { hasPushFold, primePushFold, solvePushFold } from './pushfold';
import { hasPreflop, primePreflop, solvePreflop } from './preflop';
import SolverWorker from './solverWorker?worker&inline';
import { PostflopSolver, runBench, type PFSpot, type PathStep, type SolverLock, type ExploitInfo } from './postflopSolver';
import type { BendProfile } from '../bot/profileBend';
import { serializeNode, solveAndMeasure, type PFNode } from './pfShared';

let worker: Worker | null = null;
let failed = false;
let nextId = 1;
const pending = new Map<number, (d: any) => void>();

function getWorker(): Worker | null {
  if (failed) return null;
  if (!worker) {
    try {
      worker = new SolverWorker();
      worker.onmessage = (e: MessageEvent) => {
        const cb = pending.get(e.data.id);
        if (cb) { pending.delete(e.data.id); cb(e.data); }
      };
      worker.onerror = () => { failed = true; worker = null; for (const cb of pending.values()) cb(null); pending.clear(); };
    } catch {
      failed = true;
      return null;
    }
  }
  return worker;
}

/**
 * Make sure the solvers this hand may need are solved (in a background worker when possible).
 * Multi-table tournament: pass the same `field` (and tournament-wide remaining `payouts`) as AdvisorCtx;
 * the spot sent to the worker carries it.
 */
export async function prepareHand(h: Hand, payouts: number[], field?: readonly number[]): Promise<void> {
  const need = neededSolves(h, payouts, field);
  const pushfold = need.pushfold && !hasPushFold(need.spot);
  const preflop = need.preflop && !hasPreflop(need.spot);
  if (!pushfold && !preflop) return;
  const w = getWorker();
  if (w) {
    const id = nextId++;
    const res = await new Promise<any>(resolve => {
      pending.set(id, resolve);
      w.postMessage({ id, spot: need.spot, pushfold, preflop, pfIters: PUSHFOLD_ITERS, preIters: PREFLOP_ITERS });
    });
    if (res) {
      if (res.pf) primePushFold(need.spot, res.pf);
      if (res.pre) primePreflop(need.spot, res.pre);
      return;
    }
  }
  // fallback: solve on the main thread
  await new Promise(r => setTimeout(r, 0));
  if (pushfold) solvePushFold(need.spot, PUSHFOLD_ITERS);
  if (preflop) solvePreflop(need.spot, PREFLOP_ITERS);
}

// ---------------- postflop ----------------
let nextSid = 1;
const localSolves = new Map<number, PostflopSolver>();

function call(msg: Record<string, unknown>): Promise<any> {
  const w = getWorker();
  if (!w) return Promise.resolve(undefined);
  const id = nextId++;
  return new Promise(resolve => { pending.set(id, resolve); w.postMessage({ ...msg, id }); });
}

/** Solve a heads-up turn/river spot. Returns a solve id, iterations and convergence (exploitability / pot). */
export async function pfSolve(spot: PFSpot, opts: { timeMs: number; maxIters: number }): Promise<{ sid: number; iterations: number; conv: number }> {
  const sid = nextSid++;
  const res = await call({ type: 'pf-solve', sid, spot, ...opts });
  if (res && typeof res.iterations === 'number') return { sid, iterations: res.iterations, conv: res.conv };
  await new Promise(r => setTimeout(r, 0));
  const s = new PostflopSolver(spot);
  const conv = solveAndMeasure(s, opts.timeMs, opts.maxIters);
  localSolves.set(sid, s);
  if (localSolves.size > 3) localSolves.delete(localSolves.keys().next().value!);
  return { sid, iterations: s.iterations, conv };
}

/** Both players' reach (1326 weights each) at a path of a solve. */
export async function pfReach(sid: number, path: PathStep[], lock?: SolverLock | null): Promise<[Float64Array, Float64Array] | null> {
  const local = localSolves.get(sid);
  if (local) return local.reaches(path, lock);
  const res = await call({ type: 'pf-reach', sid, path, lock: lock ?? null });
  return res ? res.reach : null;
}

// ---------------- device speed (for the "auto" bet tree) ----------------
const SPEED_KEY = 'gtoft.v1.speed';
let speedMs: number | null = null;
let speedRun: Promise<number> | null = null;
/** ms the benchmark solve takes on this device (cached for the session and in localStorage). */
export function deviceSpeed(): Promise<number> {
  if (speedMs !== null) return Promise.resolve(speedMs);
  try {
    const v = Number(globalThis.localStorage?.getItem(SPEED_KEY));
    if (v > 0) { speedMs = v; return Promise.resolve(v); }
  } catch { /* no storage */ }
  if (!speedRun) {
    speedRun = (async () => {
      const res = await call({ type: 'pf-bench' });
      let ms = res && typeof res.ms === 'number' ? res.ms : 0;
      if (!ms) { runBench(); ms = runBench(); }
      speedMs = ms;
      try { globalThis.localStorage?.setItem(SPEED_KEY, String(ms)); } catch { /* ignore */ }
      return ms;
    })();
  }
  return speedRun;
}
export function knownDeviceSpeed(): number | null {
  if (speedMs === null) {
    try { const v = Number(globalThis.localStorage?.getItem(SPEED_KEY)); if (v > 0) speedMs = v; } catch { /* no storage */ }
  }
  return speedMs;
}
/** forget the stored speed (re-measured next time) */
export function resetDeviceSpeed() {
  speedMs = null; speedRun = null;
  try { globalThis.localStorage?.removeItem(SPEED_KEY); } catch { /* ignore */ }
}

export async function pfQuery(sid: number, path: PathStep[], evCombos: number[]): Promise<PFNode | null> {
  const local = localSolves.get(sid);
  if (local) return serializeNode(local, path, evCombos);
  const res = await call({ type: 'pf-query', sid, path, evCombos });
  return res ? res.node : null;
}

/** Best response at `path` for the player to act vs the other player locked to a bot profile. */
export async function pfExploit(sid: number, path: PathStep[], lockP: 0 | 1, profile: BendProfile, combos: number[]): Promise<ExploitInfo | null> {
  const local = localSolves.get(sid);
  if (local) return local.exploit(path, lockP, profile, combos);
  const res = await call({ type: 'pf-exploit', sid, path, lockP, profile, combos });
  return res ? res.info : null;
}

export function pfFree(sid: number) {
  localSolves.delete(sid);
  const w = worker;
  if (w && !failed) w.postMessage({ type: 'pf-free', sid });
}

/** Force synchronous (main-thread) solving — used by tests. */
export function disableWorker() { failed = true; }
