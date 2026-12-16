#!/usr/bin/env node
// Hermetic checks of oracle/missing.ts `byId`, the last tie-break of a miss key's target node (#161): one total
// order over mixed ids, so the node picked from any snapshot order is the same.
import { byId } from './missing.ts';

let n = 0; let failed = 0;
const check = (name: string, ok: boolean) => { n++; if (!ok) { failed++; console.log(`FAIL  ${name}`); } };
const sign = (v: number) => Math.sign(v);
const ids = ['10', '2a', '3', '01', '1', '9', 'b', 'function:x'];

check('reflexive: every id equals itself', ids.every((x) => byId(x, x) === 0));
check('antisymmetric: byId(x, y) = -byId(y, x)', ids.every((x) => ids.every((y) => sign(byId(x, y)) === -sign(byId(y, x)))));
check('distinct ids never compare equal (01 and 1 too)', ids.every((x) => ids.every((y) => x === y || byId(x, y) !== 0)));
let intransitive = '';
for (const x of ids) for (const y of ids) for (const z of ids) {
  if (byId(x, y) < 0 && byId(y, z) < 0 && !(byId(x, z) < 0)) intransitive ||= `${x} < ${y} < ${z} but not ${x} < ${z}`;
}
check(`transitive${intransitive ? `: ${intransitive}` : ''}`, !intransitive);

// The least id, as the target-node loop keeps it, from every order of a small mixed set.
const least = (xs: string[]) => xs.reduce((best, x) => (byId(x, best) < 0 ? x : best));
const perms = (xs: string[]): string[][] => xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
for (const set of [['10', '2a', '3'], ['10', '2a', '3', '01', '1', 'b']]) {
  const winners = new Set(perms(set).map(least));
  check(`one least id of ${set.join(' ')} in every order (got ${[...winners].join(', ')})`, winners.size === 1);
}
check('digit ids by value: 9 before 10', byId('9', '10') < 0);
check('digit ids before other ids: 10 before 2a', byId('10', '2a') < 0);
check('equal value, by text: 01 before 1', byId('01', '1') < 0);

console.log(`${n - failed}/${n} byId checks`);
if (failed) process.exit(1);
