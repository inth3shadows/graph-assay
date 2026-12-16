// Node orders for a self-test case's "shuffle": N (#161), and which of them a `run.ts --mutate` run tries.

// A seeded Fisher-Yates shuffle (mulberry32), so "shuffle" gives the same orders on every run.
export function shuffled<T>(xs: T[], seed: number): T[] {
  const out = [...xs];
  let a = seed >>> 0;
  const rand = () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

// The n other orders of a case's nodes: reversed first, then n-1 seeded shuffles (seeds 2..n).
export function otherOrders<T>(nodes: T[], n: number): { label: string, nodes: T[] }[] {
  const out = [];
  for (let k = 1; k <= n; k++) out.push({ label: k === 1 ? 'nodes reversed' : `nodes shuffled, seed ${k}`, nodes: k === 1 ? [...nodes].reverse() : shuffled(nodes, k) });
  return out;
}

// The orders a run tries, the snapshot's own first. A plain run tries every one. A mutation run tries the
// snapshot's own order only: it re-runs every case once per rule, so each extra order costs once per rule, and the
// plain pass that --mutate starts with has already held every order to every expectation. With every order tried,
// no rule was caught only by a reordered snapshot (31 rules on the 8 "shuffle" cases, #306), and CI's check timed
// out with the reversed one kept.
export const MUTATE_ORDERS = 1;
export function ordersToTry<T>(orders: T[], mutating: boolean): T[] {
  return mutating ? orders.slice(0, MUTATE_ORDERS) : orders;
}
