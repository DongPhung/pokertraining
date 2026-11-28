/**
 * Malmuth-Harville ICM. Returns each player's expected payout.
 * Players with stack 0 are treated as busted in this hand: they take the lowest places
 * (payout averaged among them).
 */
export function icm(stacks: number[], payouts: number[]): number[] {
  const n = stacks.length;
  const eq = new Array(n).fill(0);
  const alive: number[] = [];
  for (let i = 0; i < n; i++) if (stacks[i] > 0) alive.push(i);
  const pays = payouts.slice(0, n);
  while (pays.length < n) pays.push(0);
  const m = alive.length;
  // busted players share places m+1..n
  const bustedIdx = stacks.map((s, i) => (s > 0 ? -1 : i)).filter(i => i >= 0);
  if (bustedIdx.length) {
    const avg = pays.slice(m).reduce((a, b) => a + b, 0) / bustedIdx.length;
    for (const i of bustedIdx) eq[i] = avg;
  }
  const places = Math.min(m, pays.length);
  const rec = (mask: number, place: number, prob: number) => {
    let total = 0;
    for (let k = 0; k < m; k++) if (mask & (1 << k)) total += stacks[alive[k]];
    for (let k = 0; k < m; k++) {
      if (!(mask & (1 << k))) continue;
      const p = prob * stacks[alive[k]] / total;
      eq[alive[k]] += p * pays[place];
      const rest = mask & ~(1 << k);
      if (rest && place + 1 < places && p > 1e-12) rec(rest, place + 1, p);
    }
  };
  if (m === 1) eq[alive[0]] += pays[0];
  else if (m > 1) rec((1 << m) - 1, 0, 1);
  return eq;
}
