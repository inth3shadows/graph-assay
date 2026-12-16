// The node orders of a "shuffle" self-test case (orders.ts, #161): which ones exist, and which a --mutate run tries.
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
// Pinned so a change to the generator, which would change every shuffled case's orders, shows here first.
check('seed 2 order is pinned', same(shuffled(nodes, 2), others[1].nodes) && others[1].nodes.join(',') === PINNED_SEED_2);

const all = [{ label: '' }, ...others];
check('a plain run tries every order', same(ordersToTry(all, false), all));
check('a mutation run tries the own and the reversed order only', same(ordersToTry(all, true).map((o) => o.label), ['', 'nodes reversed']));
check('a mutation run of a case with no "shuffle" tries its one order', same(ordersToTry([{ label: '' }], true), [{ label: '' }]));

console.log(`\n${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
