import type { Hand } from '../engine/game';
import { neededSolves, PREFLOP_ITERS, PUSHFOLD_ITERS } from '../bot/advisor';
import { hasPushFold, primePushFold, solvePushFold } from './pushfold';
import { hasPreflop, primePreflop, solvePreflop } from './preflop';
import SolverWorker from './solverWorker?worker&inline';
import { PostflopSolver, type PFSpot, type PathStep } from './postflopSolver';
import { serializeNode, type PFNode } from './pfShared';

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

/** Make sure the solvers this hand may need are solved (in a background worker when possible). */
export async function prepareHand(h: Hand, payouts: number[]): Promise<void> {
  const need = neededSolves(h, payouts);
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

/** Solve a heads-up turn/river spot. Returns a solve id. */
export async function pfSolve(spot: PFSpot, opts: { timeMs: number; maxIters: number }): Promise<{ sid: number; iterations: number }> {
  const sid = nextSid++;
  const res = await call({ type: 'pf-solve', sid, spot, ...opts });
  if (res && typeof res.iterations === 'number') return { sid, iterations: res.iterations };
  await new Promise(r => setTimeout(r, 0));
  const s = new PostflopSolver(spot).solve(opts);
  localSolves.set(sid, s);
  if (localSolves.size > 3) localSolves.delete(localSolves.keys().next().value!);
  return { sid, iterations: s.iterations };
}

export async function pfQuery(sid: number, path: PathStep[], evCombos: number[]): Promise<PFNode | null> {
  const local = localSolves.get(sid);
  if (local) return serializeNode(local, path, evCombos);
  const res = await call({ type: 'pf-query', sid, path, evCombos });
  return res ? res.node : null;
}

export function pfFree(sid: number) {
  localSolves.delete(sid);
  const w = worker;
  if (w && !failed) w.postMessage({ type: 'pf-free', sid });
}

/** Force synchronous (main-thread) solving — used by tests. */
export function disableWorker() { failed = true; }
