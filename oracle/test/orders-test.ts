// The node orders of a "shuffle" self-test case (orders.ts, #161): which ones exist, and which a --mutate run tries,
// both in orders.ts and as run.ts calls it.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { otherOrders, ordersToTry, shuffled } from './orders.ts';

let n = 0; let failed = 0;
const check = (name: string, ok: boolean) => { n++; if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}`); };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const PINNED_SEED_2 = '0,9,4,1,6,5,3,8,2,7';
const nodes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const others = otherOrders(nodes, 4);
check('"shuffle": 4 gives 4 other orders', others.length === 4);
check('the first other order is the reversed one', others[0].label === 'nodes reversed' && same(others[0].nodes, [...nodes].reverse()));
check('the rest are seeded shuffles, seeds 2..4', same(others.slice(1).map((o) => o.label), ['nodes shuffled, seed 2', 'nodes shuffled, seed 3', 'nodes shuffled, seed 4']));
check('each order is a permutation of the nodes', others.every((o) => same([...o.nodes].sort((a, b) => a - b), nodes)));
check('a seed gives the same order on every run', same(shuffled(nodes, 3), shuffled(nodes, 3)) && same(otherOrders(nodes, 4), others));
check('the input is left as it was', same(nodes, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
// A change to the generator changes every shuffled case's orders, so they are pinned: seed 2 on these 10 nodes, and
// the sha256 of seeds 2..9 on 64 nodes (recorded from the generator as it is, so a change to a step that only some
// draws reach, such as the last swap or the bits kept of each draw, also shows).
check('seed 2 order is pinned', same(shuffled(nodes, 2), others[1].nodes) && others[1].nodes.join(',') === PINNED_SEED_2);
const range = Array.from({ length: 64 }, (_, i) => i);
const digest = createHash('sha256').update(JSON.stringify([2, 3, 4, 5, 6, 7, 8, 9].map((seed) => shuffled(range, seed)))).digest('hex');
check('seeds 2..9 on 64 nodes are pinned', digest === '2abb70fbda41f5712f4fb1517bf776b8e5385fff70c06984d462af1e65478763');

const all = [{ label: '' }, ...others];
check('a plain run tries every order', same(ordersToTry(all, false), all));
check('a mutation run tries the own and the reversed order only', same(ordersToTry(all, true).map((o) => o.label), ['', 'nodes reversed']));
check('a mutation run of a case with no "shuffle" tries its one order', same(ordersToTry([{ label: '' }], true), [{ label: '' }]));

// run.ts as it calls ordersToTry: one "shuffle": 4 case, one rule disabled that the case survives (a Python rule on a
// TS case, so both its orders run). --dump prints each order's sites, and a label before every order but the own one;
// the first site line repeats once per order, so its count is the number of orders run.
const run = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.ts');
const rule = 'noise:pytest-fixture-param';
const r = spawnSync(process.execPath, [run, '--mutate', '--dump', `--rule=${rule}`, 'ts-tnode-order'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
const lines = (r.stdout ?? '').split('\n');
const cut = lines.findIndex((l) => l.startsWith('mutation: '));
const pass = (ls: string[]) => {
  const sites = ls.filter((l) => /^  [^ (]/.test(l)).map((l) => l.slice(0, 40));
  return { runs: sites.filter((l) => l === sites[0]).length, labels: ls.filter((l) => /^  \(/.test(l)).map((l) => l.trim()) };
};
const plain = pass(cut < 0 ? lines : lines.slice(0, cut)); const mutated = pass(cut < 0 ? [] : lines.slice(cut));
const allLabels = ['(nodes reversed)', '(nodes shuffled, seed 2)', '(nodes shuffled, seed 3)', '(nodes shuffled, seed 4)'];
check(`run.ts plain pass passes and reaches the mutation pass (${r.status === null ? r.signal : `exit ${r.status}`})`, lines.includes('ok    ts-tnode-order 6/6') && cut >= 0 && lines.some((l) => l.startsWith(`SURVIVED  ${rule}`)));
check(`run.ts plain pass runs all 5 orders (ran ${plain.runs}: own, ${plain.labels.join(', ')})`, plain.runs === 5 && same(plain.labels, allLabels));
check(`run.ts with a rule disabled runs the own and reversed orders only (ran ${mutated.runs}: own, ${mutated.labels.join(', ')})`, mutated.runs === 2 && same(mutated.labels, ['(nodes reversed)']));

console.log(`\n${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
