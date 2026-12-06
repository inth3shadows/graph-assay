#!/usr/bin/env node
// tools/fixture-links.ts: which open upstream threads a fixture covers but never link graph-assay.
import assert from 'node:assert/strict';
import { gaps, type Thread } from './fixture-links.ts';

let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
const t = (number: number, kind: Thread['kind'], over: Partial<Thread> = {}): Thread =>
  ({ number, kind, state: 'open', title: `t${number}`, body: '', comments: [], ...over });
const nums = (g: ReturnType<typeof gaps>) => g.map((x) => x.number);

check('an open issue with a fixture and no link is a gap', () => {
  assert.deepEqual(nums(gaps(new Set([10]), [t(10, 'issue')])), [10]);
});
check('a link in the body or in any comment covers the thread', () => {
  const linked = 'see [graph-assay](https://github.com/inth3shadows/graph-assay/tree/x/fixtures/oracle-candidates/issue-10)';
  assert.deepEqual(nums(gaps(new Set([10, 11]), [t(10, 'issue', { body: linked }), t(11, 'issue', { comments: ['thanks', linked] })])), []);
});
check('a bare "graph-assay" word without a fixture link is still a gap', () => {
  assert.deepEqual(nums(gaps(new Set([10]), [t(10, 'issue', { comments: ['graph-assay will get a fixture for this'] })])), [10]);
  // Nor is a link to the project that isn't to a fixture (its README, an issue of its own).
  assert.deepEqual(nums(gaps(new Set([10]), [t(10, 'issue', { body: 'https://github.com/inth3shadows/graph-assay/issues/99' })])), [10]);
});
check('closed threads and issues without a fixture are not gaps', () => {
  assert.deepEqual(nums(gaps(new Set([10]), [t(10, 'issue', { state: 'closed' }), t(12, 'issue')])), []);
});
check('a PR is a gap when it names a fixture\'s issue, and reports which', () => {
  const g = gaps(new Set([10, 11]), [t(20, 'pr', { body: 'Fixes #10, related to #11 and #99' })]);
  assert.deepEqual(g, [{ number: 20, kind: 'pr', title: 't20', fixtureIssues: [10, 11] }]);
});
check('a PR whose own number is a fixture (pr-N) is covered by it', () => {
  assert.deepEqual(gaps(new Set([20]), [t(20, 'pr')]).map((x) => x.fixtureIssues), [[20]]);
});
check('a PR naming no fixture issue is not a gap', () => {
  assert.deepEqual(nums(gaps(new Set([10]), [t(20, 'pr', { body: 'Fixes #99' })])), []);
});
check('the title counts as a reference, and the result is sorted', () => {
  assert.deepEqual(nums(gaps(new Set([10]), [t(30, 'pr', { title: 'fix: #10' }), t(10, 'issue')])), [10, 30]);
});
console.log(`${n} checks passed`);
