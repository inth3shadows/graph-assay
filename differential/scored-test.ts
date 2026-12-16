#!/usr/bin/env node
// Hermetic checks for differential/scored.ts: every class a changed site can get, the join by call site (a target
// that moves under the same verdict class is no regression), the refusals (another spec, SCIP version or repo pin,
// no per-site records, an unknown verdict), and the CLI's exit codes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkManifests, classifyForward, classifyMissing, compareRuns, describeShape, markdown, oracleCode, regressions, shellWord } from './scored.ts';
import { forwardClass, missingCause } from '../lib/scores.ts';

let n = 0;
const check = (name, fn) => { fn(); n++; console.log(`ok    ${name}`); };
const here = path.dirname(fileURLToPath(import.meta.url));
const f = (site, name, key, target) => ({ site, name, key, target });
const m = (site, name, cause, scip = `sym ${name}.`) => ({ site, name, key: `missing|${cause}|py|method`, target: null, scip });
const m0 = (site, name, cause) => m(site, name, cause);
const classes = (xs) => Object.fromEntries(xs.map((x) => [`${x.site} ${x.name}`, x.class]));

check('forward: each change gets its class; unchanged sites are left out', () => {
  const base = [
    f('a.py:1', 'x', 'ok|calls|import', 'a.py:x:5'), // unchanged
    f('a.py:2', 'y', 'ok|calls|import', 'a.py:y:9'), // gains a wrong edge -> regressed
    f('a.py:3', 'z', 'wrong-target|calls|import', 'b.py:z:1'), // -> ok: fixed
    f('a.py:4', 'w', 'wrong-target|calls|import', 'b.py:w:1'), // -> another wrong target: still wrong
    f('a.py:5', 'v', 'ok|calls|import', 'a.py:v:3'), // ok -> ok-overload-set at another line: moved
    f('a.py:7', 'u', 'ok|calls|import', 'a.py:u:3'), // dropped: lost
    f('a.py:8', 't', 'no-scip-ref|calls|import', 'a.py:t:3'), // unverified edge dropped
    f('a.py:9', 's', 'local-shadow|calls|import', 'a.py:s:3'), // wrong edge dropped: fixed
  ];
  const head = [
    f('a.py:1', 'x', 'ok|calls|import', 'a.py:x:5'),
    f('a.py:2', 'y', 'ok|calls|import', 'a.py:y:9'), f('a.py:2', 'y', 'wrong-target|calls|import', 'c.py:y:2'),
    f('a.py:3', 'z', 'ok|calls|import', 'a.py:z:7'),
    f('a.py:4', 'w', 'external|calls|import', 'c.py:w:1'),
    f('a.py:5', 'v', 'ok-overload-set|calls|import', 'a.py:v:8'),
    f('a.py:6', 'q', 'ok|calls|import', 'a.py:q:2'), // new right edge: gained
  ];
  assert.deepEqual(classes(classifyForward(base, head)), {
    'a.py:2 y': 'regressed', 'a.py:3 z': 'fixed', 'a.py:4 w': 'still-wrong', 'a.py:5 v': 'moved', 'a.py:6 q': 'gained',
    'a.py:7 u': 'lost', 'a.py:8 t': 'unverified', 'a.py:9 s': 'fixed' });
});

check('forward: a new wrong edge at a site with no edge before is a regression; repeated edges count', () => {
  assert.deepEqual(classes(classifyForward([], [f('a.py:1', 'x', 'cross-file-unimported|calls|import', 'b.py:x:1')])), { 'a.py:1 x': 'regressed' });
  const one = [f('a.py:1', 'x', 'ok|calls|import', 'a.py:x:1')];
  assert.deepEqual(classes(classifyForward(one, [...one, ...one])), { 'a.py:1 x': 'gained' });
});

check('forward: strict is the headline: tolerant-only matches and noise are wrong; only unaligned verdicts are unverified', () => {
  const base = [f('a.py:1', 'x', 'ok|calls', 't'), f('a.py:2', 'y', 'ok|calls', 't'), f('a.py:3', 'z', 'external|calls', 't'), f('a.py:4', 'w', 'scip-local-undefined|calls', 't')];
  const head = [f('a.py:1', 'x', 'ok-other-column|calls', 't'), f('a.py:2', 'y', 'noise:scip-unresolved-module|calls', 't'), f('a.py:3', 'z', 'noise:scip-shorthand-property|calls', 't'),
    f('a.py:5', 'v', 'scip-name-mismatch|calls', 'u')];
  assert.deepEqual(classes(classifyForward(base, head)), { 'a.py:1 x': 'regressed', 'a.py:2 y': 'regressed', 'a.py:3 z': 'still-wrong', 'a.py:4 w': 'unverified', 'a.py:5 v': 'unverified' });
});

check('forward: more wrong edges at a site that already had one is a regression; fewer is a fix', () => {
  const ok = f('a.py:1', 'x', 'ok|calls', 'a'); const w1 = f('a.py:1', 'x', 'wrong-target|calls', 'b'); const w2 = f('a.py:1', 'x', 'external|calls', 'c');
  assert.deepEqual(classes(classifyForward([ok, w1], [ok, w1, w2])), { 'a.py:1 x': 'regressed' });
  assert.deepEqual(classes(classifyForward([w1, w2], [w1])), { 'a.py:1 x': 'fixed' });
  assert.deepEqual(classes(classifyForward([w1], [ok, w2])), { 'a.py:1 x': 'still-wrong' });
  assert.deepEqual(classes(classifyForward([f('a.py:1', 'x', 'ok|calls|import', 'a')], [f('a.py:1', 'x', 'ok|calls|exact', 'a')])), { 'a.py:1 x': 'moved' });
});

check('missing: classed by the count of wrong causes; sites in one run only are counted', () => {
  const base = [m('a.py:1', 'x', 'found'), m('a.py:2', 'y', 'unresolved-ref'), m('a.py:3', 'z', 'wrong-edge'),
    m('a.py:4', 'w', 'found'), m('a.py:5', 'v', 'found-other-line'), m('a.py:6', 'u', 'found')];
  const head = [m('a.py:1', 'x', 'unresolved-ref'), m('a.py:2', 'y', 'found'), m('a.py:3', 'z', 'no-ref'),
    m('a.py:4', 'w', 'found'), m('a.py:5', 'v', 'found'), m('a.py:7', 't', 'found')];
  const r = classifyMissing(base, head);
  // found-other-line is a strict miss (SPEC §5): reaching found fixes it
  assert.deepEqual(classes(r.sites), { 'a.py:1 x': 'regressed', 'a.py:2 y': 'fixed', 'a.py:3 z': 'still-wrong', 'a.py:5 v': 'fixed' });
  assert.equal(r.onlyBase, 1); assert.equal(r.onlyHead, 1);
  // the same site and name with another oracle symbol is another unit
  assert.equal(classifyMissing([m('a.py:1', 'x', 'found', 's1')], [m('a.py:1', 'x', 'found', 's2')]).onlyBase, 1);
});

check('missing: decorator sites are out of the headline (SPEC §4): counted, never classed', () => {
  const d = (cause) => ({ site: 'a.py:1', name: 'command', key: `decorator|${cause}|py|function`, target: null, scip: 'sym command.' });
  const r = classifyMissing([d('found'), m('a.py:2', 'y', 'found')], [d('unresolved-ref'), m('a.py:2', 'y', 'found')]);
  assert.deepEqual(r.sites, []); assert.equal(r.decorators, 1); assert.equal(r.onlyBase + r.onlyHead, 0);
  assert.throws(() => classifyMissing([{ site: 'a', name: 'x', key: 'other|found|py' }], []), /unknown missing-direction record/);
});

check('an unknown verdict or cause throws (SPEC §5), on either side', () => {
  assert.throws(() => classifyForward([f('a.py:1', 'x', 'maybe|calls', 't')], [f('a.py:1', 'x', 'maybe|calls', 't')]), /unknown forward verdict maybe/);
  assert.throws(() => classifyForward([f('a.py:1', 'x', 'maybe|calls', 't')], []), /unknown forward verdict maybe/);
  assert.throws(() => classifyMissing([], [m('a.py:1', 'x', 'perhaps')]), /unknown missing-edge verdict/);
  assert.throws(() => forwardClass('maybe|calls'), /SPEC §5/); assert.throws(() => missingCause('missing|perhaps|py'), /SPEC §5/);
  assert.equal(forwardClass('ok-overload-set|calls|x'), 'match'); assert.equal(forwardClass('noise:scip-shorthand-property|calls'), 'noise');
  assert.equal(missingCause('missing|found-other-line|ts|term'), 'found-other-line');
});

check('manifests: SCIP versions, shared repo pins and the oracle code must agree; a missing manifest is reported, not refused', () => {
  const man = (tools, sha, files: any = { 'oracle/forward.ts': '1', 'lib/scores.ts': '2' }) => ({ versions: { tools: { 'scip-python': tools } }, repos: [{ name: 'r', sha }, { name: 'only-here', sha: 'x' }], files });
  assert.equal(checkManifests(man('0.6.8', 'a'), { ...man('0.6.8', 'a'), repos: [{ name: 'r', sha: 'a' }] }), 'checked: same SCIP tool versions, repo pins and oracle code');
  assert.throws(() => checkManifests(man('0.6.8', 'a'), man('0.6.8', 'a', { 'oracle/forward.ts': '9', 'lib/scores.ts': '2' })), /oracle's code differs between the runs: oracle\/forward.ts/);
  // lib/scores.ts is not oracle code (the oracle never imports it); lib/scip.ts, lib/snapshot.ts and lib/spec.ts are
  assert.match(checkManifests(man('0.6.8', 'a'), man('0.6.8', 'a', { 'oracle/forward.ts': '1', 'lib/scores.ts': '3' })), /^checked: same SCIP tool versions, repo pins and oracle code$/);
  for (const f of ['lib/scip.ts', 'lib/snapshot.ts', 'lib/spec.ts', 'oracle/run.sh']) {
    assert.throws(() => checkManifests(man('0.6.8', 'a', { [f]: '1' }), man('0.6.8', 'a', { [f]: '2' })), new RegExp(`oracle's code differs between the runs: ${f.replace(/[./]/g, '\\$&')}`));
  }
  // a file only one side records counts as a difference
  assert.throws(() => checkManifests(man('0.6.8', 'a', {}), man('0.6.8', 'a', { 'lib/scip.ts': '1' })), /lib\/scip.ts/);
  const code = oracleCode();
  for (const f of ['oracle/oracle.ts', 'oracle/forward.ts', 'oracle/missing.ts', 'lib/scip.ts', 'lib/snapshot.ts', 'lib/spec.ts', 'oracle/run.sh']) assert.ok(code.has(f), f);
  for (const f of ['lib/scores.ts', 'oracle/baseline.ts', 'lib/subjects/codegraph.ts']) assert.ok(!code.has(f), f);
  assert.ok(![...code].some((f) => f.startsWith('oracle/test/')));
  assert.match(checkManifests(man('0.6.8', 'a', { 'oracle/forward.ts': '1', 'lib/subjects/x.ts': '1' }), man('0.6.8', 'a', { 'oracle/forward.ts': '1', 'lib/subjects/x.ts': '2' })), /adapter files differ: lib\/subjects\/x.ts$/);
  assert.equal(checkManifests({ repos: [] }, { repos: [] }), 'not checked; SCIP tool versions not recorded; no repo pinned on both sides; oracle code hashes not recorded');
  assert.equal(checkManifests(man('0.6.8', 'a'), { ...man('0.6.8', 'a'), repos: [{ name: 'z', sha: 'a' }] }), 'checked: same SCIP tool versions and oracle code; no repo pinned on both sides');
  assert.throws(() => checkManifests(man('0.6.8', 'a'), man('0.6.9', 'a')), /SCIP tool versions differ/);
  assert.throws(() => checkManifests(man('0.6.8', 'a'), man('0.6.8', 'b')), /repos pinned at different commits: r/);
  assert.equal(checkManifests(null, man('0.6.8', 'a')), 'not checked: no manifest.json on the base side');
  assert.equal(checkManifests(null, null), 'not checked: no manifest.json on either side');
});

check('manifests: the npm tree (#173) is compared when both sides record it, and noted when one does not', () => {
  const man = (tools: Record<string, unknown>) => ({ versions: { tools: { ...tools, 'scip-python': '0.6.8' } }, repos: [{ name: 'r', sha: 'a' }], files: { 'oracle/forward.ts': '1' } });
  const ok = 'checked: same SCIP tool versions, repo pins and oracle code';
  assert.equal(checkManifests(man({ npmTree: 'npm-0123456789abcdef' }), man({ npmTree: 'npm-0123456789abcdef' })), ok);
  assert.throws(() => checkManifests(man({ npmTree: 'npm-0123456789abcdef' }), man({ npmTree: 'npm-fedcba9876543210' })), /the npm trees differ: base npm-0123456789abcdef, head npm-fedcba9876543210/);
  assert.throws(() => checkManifests(man({ npmTree: null }), man({ npmTree: 'npm-fedcba9876543210' })), /the npm trees differ: base none, head npm-fedcba9876543210/);
  // a manifest from before #173 has no npmTree: the versions are compared without it, and that is said
  assert.equal(checkManifests(man({}), man({ npmTree: 'npm-0123456789abcdef' })), `${ok}; npm tree not recorded on the base side`);
  assert.equal(checkManifests(man({ npmTree: 'npm-0123456789abcdef' }), man({})), `${ok}; npm tree not recorded on the head side`);
  assert.throws(() => checkManifests(man({}), { ...man({ npmTree: 'npm-0123456789abcdef' }), versions: { tools: { npmTree: 'npm-0123456789abcdef', 'scip-python': '0.6.9' } } }), /SCIP tool versions differ/);
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-scored-'));
function run(name, dirs, manifest = null) {
  const root = path.join(tmp, name); const work = manifest ? path.join(root, 'work') : root;
  for (const [d, files] of Object.entries<any>(dirs)) {
    fs.mkdirSync(path.join(work, d), { recursive: true });
    for (const [file, j] of Object.entries(files)) fs.writeFileSync(path.join(work, d, file), JSON.stringify(j));
  }
  if (manifest) fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest));
  return root;
}
const out = (sites, extra = {}) => ({ spec: 'SPEC v8.2', subject: 'codegraph', sites, ...extra });
const cli = (...a) => spawnSync(process.execPath, [path.join(here, 'scored.ts'), ...a], { encoding: 'utf8' });

check('compareRuns: counts per work dir and in total; a dir on one side only is listed, not compared', () => {
  const base = run('b1', { 'w-r': { 'out.json': out([f('a.py:1', 'x', 'ok|calls', 'a.py:x:1')]), 'out-missing.json': out([m('a.py:1', 'x', 'found')]) },
    'w-gone': { 'out.json': out([]) } });
  const head = run('h1', { 'w-r': { 'out.json': out([f('a.py:1', 'x', 'wrong-target|calls', 'b.py:x:1')]), 'out-missing.json': out([m('a.py:1', 'x', 'wrong-edge')]) } });
  const r = compareRuns(base, head);
  assert.equal(r.total.forward.regressed, 1); assert.equal(r.total.missing.regressed, 1); assert.equal(regressions(r), 2);
  assert.deepEqual(r.notCompared, ['w-gone (base only)']);
  assert.match(r.manifests, /^not checked: no manifest.json on either side/);
  assert.match(markdown(r), /## regressed: 2 sites in 2 shapes[\s\S]*`a.py:1` x: -ok\|calls a.py:x:1, \+wrong-target\|calls b.py:x:1\n    - inspect: `node oracle\/site.ts \S+\/h1\/w-r a.py:1 x --subject codegraph`/);
  assert.equal(r.unscored, false);
});

check('groups: sites group by class, direction, subject and the shape of the edge that changed, across work dirs', () => {
  const W = 'wrong-target|calls|exact|method>method'; const E = 'external|calls|import|function>function'; const OK = 'ok|calls|exact|method>method';
  const side = (name, edges) => run(name, Object.fromEntries(Object.entries(edges).map(([d, es]) => [d, { 'out.json': out(es as any[], d.endsWith('-code-graph-rag') ? { subject: 'code-graph-rag' } : {}) }])));
  const base = side('gb', { 'w-a': [f('a.py:1', 'x', OK, 'a'), f('a.py:2', 'y', OK, 'a'), f('a.py:3', 'z', E, 'e')], 'w-b': [f('b.py:1', 'x', OK, 'a')],
    'w-b-code-graph-rag': [f('b.py:1', 'x', OK, 'a')] });
  const head = side('gh', { 'w-a': [f('a.py:1', 'x', OK, 'a'), f('a.py:1', 'x', W, 'w'), f('a.py:2', 'y', W, 'w'), f('a.py:3', 'z', E, 'e'), f('a.py:3', 'z', E, 'e2')],
    'w-b': [f('b.py:1', 'x', OK, 'a'), f('b.py:1', 'x', W, 'w')], 'w-b-code-graph-rag': [f('b.py:1', 'x', OK, 'a'), f('b.py:1', 'x', W, 'w')] });
  const r = compareRuns(base, head);
  const shapes = r.groups.map((g) => [g.class, g.subject ?? null, g.shape, g.sites, Object.keys(g.dirs).join()]);
  // three codegraph sites in two work dirs are one group (the added wrong edge's key, not the site's other edges);
  // a.py:3 is regressed by the external edge it added; code-graph-rag's is another subject. Ties sort by shape.
  assert.deepEqual(shapes, [['regressed', 'codegraph', W, 3, 'w-a,w-b'], ['regressed', 'codegraph', E, 1, 'w-a'], ['regressed', 'code-graph-rag', W, 1, 'w-b-code-graph-rag']]);
  assert.equal(r.groups[0].examples.length, 2);
  assert.deepEqual(r.groups[0].examples[0].added, [`${W} w`]); assert.equal(r.groups[0].examples[0].unchanged, 1);
  assert.match(r.groups[2].examples[0].inspect, /site.ts \S+\/gh\/w-b b.py:1 x --subject code-graph-rag$/);
  assert.match(markdown(r, 1), /## regressed: 5 sites in 3 shapes[\s\S]*\.\.\. 2 more shapes/);
  const m = classifyMissing([m0('a.py:1', 'x', 'found'), m0('a.py:2', 'y', 'unresolved-ref')], [m0('a.py:1', 'x', 'no-ref'), m0('a.py:2', 'y', 'found')]);
  assert.deepEqual(m.sites.map((s) => [s.class, s.shape]), [['regressed', 'missing|no-ref|py|method'], ['fixed', 'missing|unresolved-ref|py|method']]);
});

check('shapes: each class takes the changed edge of its own family and side', () => {
  const W = 'wrong-target|calls|exact|method>method'; const W2 = 'wrong-target|calls|import|method>method'; const OK = 'ok|calls|exact|method>method';
  const U = 'no-scip-ref|calls|exact|method>method';
  const shape = (b, h) => classifyForward(b, h).map((x) => [x.class, x.shape])[0];
  // fixed: the removed wrong edge (base side), even when a right edge was added
  assert.deepEqual(shape([f('a', 'x', W, 't')], [f('a', 'x', OK, 'u')]), ['fixed', W]);
  // still-wrong where only a right edge changed: the wrong edge that stays, not the right one
  assert.deepEqual(shape([f('a', 'x', W, 't')], [f('a', 'x', W, 't'), f('a', 'x', OK, 'u')]), ['still-wrong', W]);
  // still-wrong by a tier change: the head's new key
  assert.deepEqual(shape([f('a', 'x', W, 't')], [f('a', 'x', W2, 't')]), ['still-wrong', W2]);
  assert.deepEqual(shape([f('a', 'x', U, 't')], []), ['unverified', U]);
  assert.deepEqual(shape([f('a', 'x', OK, 't')], []), ['lost', OK]);
  // missing: the wrong cause that changed, never a found record, and the side's wrong cause when none changed
  const mm = (b, h) => classifyMissing(b.map((c) => m0('a.py:1', 'x', c)), h.map((c) => m0('a.py:1', 'x', c))).sites.map((x) => [x.class, x.shape])[0];
  assert.deepEqual(mm(['found', 'found', 'no-ref'], ['found']), ['fixed', 'missing|no-ref|py|method']);
  assert.deepEqual(mm(['found', 'no-ref'], ['no-ref']), ['still-wrong', 'missing|no-ref|py|method']);
  // a tier change alone shows in the example (by full key), and the inspect command is shell-safe
  const base = run('tb', { 'w-r': { 'out.json': out([f('a.py:1', '$el', W, 't')]) } }); const head = run('th', { 'w-r': { 'out.json': out([f('a.py:1', '$el', W2, 't')]) } });
  const e = compareRuns(base, head).groups[0].examples[0];
  assert.deepEqual([e.removed, e.added, e.unchanged], [[`${W} t`], [`${W2} t`], 0]);
  assert.match(e.inspect, / a.py:1 '\$el' --subject codegraph$/);
  assert.equal(shellWord("it's"), `'it'\\''s'`); assert.equal(shellWord('src/a.py:12'), 'src/a.py:12');
  assert.equal(describeShape('ok|calls|exact'), '`ok|calls|exact` (no kinds in this key)'); assert.match(describeShape(W), /the subject links a method, the compiler says method/);
});

check('dual review: unaligned-only changes are unverified, missing right-only changes are moved, examples show keys', () => {
  const U = 'no-scip-ref|calls|exact|method>method'; const OK = 'ok|calls|exact|method>method'; const OK2 = 'ok-overload-set|calls|exact|method>method';
  const one = (b, h) => classifyForward(b, h)[0].class;
  assert.equal(one([f('a', 'x', U, 'A')], [f('a', 'x', U, 'B')]), 'unverified');
  assert.equal(one([f('a', 'x', OK, 'A'), f('a', 'x', U, 'u')], [f('a', 'x', OK2, 'B'), f('a', 'x', U, 'u')]), 'moved');
  assert.equal(one([f('a', 'x', OK, 'A'), f('a', 'x', U, 'u')], [f('a', 'x', OK, 'A'), f('a', 'x', U, 'v')]), 'unverified');
  const ms = (b, h) => classifyMissing(b.map((k) => ({ site: 'a.py:1', name: 'x', key: k, scip: 's' })), h.map((k) => ({ site: 'a.py:1', name: 'x', key: k, scip: 's' }))).sites[0];
  const mv = ms(['missing|found|py|method', 'missing|found|py|method'], ['missing|found|py|method']);
  assert.deepEqual([mv.class, mv.shape], ['moved', 'missing|found|py|method']);
  assert.deepEqual([ms(['missing|found|py|method'], ['missing|found|py|method@decl']).class], ['moved']);
  // a key change under the same cause shows in the example
  const base = run('kb', { 'w-r': { 'out.json': out([]), 'out-missing.json': out([{ site: 'a.py:1', name: 'x', key: 'missing|no-ref|py|method', scip: 's' }]) } });
  const head = run('kh', { 'w-r': { 'out.json': out([]), 'out-missing.json': out([{ site: 'a.py:1', name: 'x', key: 'missing|no-ref|py|method>method', scip: 's' }]) } });
  const g = compareRuns(base, head).groups.find((x) => x.class === 'still-wrong');
  assert.deepEqual([g.examples[0].removed, g.examples[0].added], [['missing|no-ref|py|method'], ['missing|no-ref|py|method>method']]);
  // moved, gained and lost are counted, never grouped
  const gr = compareRuns(run('gb2', { 'w-r': { 'out.json': out([f('a', 'x', OK, 'A'), f('b', 'y', OK, 'A')]) } }), run('gh2', { 'w-r': { 'out.json': out([f('a', 'x', OK2, 'B'), f('c', 'z', OK, 'A')]) } }));
  assert.deepEqual([gr.total.forward.moved, gr.total.forward.lost, gr.total.forward.gained, gr.groups.length], [1, 1, 1, 0]);
  assert.equal(describeShape('ok-other-column|calls|exact'), '`ok-other-column|calls|exact` (no kinds in this key)');
  // an unlisted verdict that only starts like an unaligned one is unknown (SPEC §5)
  assert.throws(() => classifyForward([f('a', 'x', 'no-scip-ref-new|calls|x', 't')], []), /unknown forward verdict/);
});

check('dual review: a comparison missing something on one side, or from an unfinished run, is incomplete', () => {
  const both = { 'out.json': out([]), 'out-missing.json': out([m('a.py:1', 'x', 'found')]) };
  const fwdOnly = { 'out.json': out([]) };
  let r = compareRuns(run('ib', { 'w-r': both }), run('ih', { 'w-r': fwdOnly }));
  assert.deepEqual(r.incomplete, ['w-r (missing direction: out-missing.json absent on the head side)']);
  r = compareRuns(run('ib2', { 'w-r': both, 'w-s': both }), run('ih2', { 'w-r': both }));
  assert.deepEqual(r.incomplete, ['w-s (base only)']); assert.match(markdown(r), /\*\*Incomplete:\*\* w-s \(base only\)/);
  r = compareRuns(run('ib3', { 'w-r': fwdOnly }), run('ih3', { 'w-r': fwdOnly }));
  assert.deepEqual(r.incomplete, []); assert.match(markdown(r), /Not compared: w-r \(missing direction: out-missing.json absent on both sides\)/);
  const man = (status) => ({ versions: { tools: { s: '1' } }, repos: [{ name: 'r', sha: 'a' }], files: { 'lib/spec.ts': '1' }, ...(status ? { status } : {}) });
  r = compareRuns(run('ib4', { 'w-r': both }, man('complete')), run('ih4', { 'w-r': both }, man('failed')));
  assert.deepEqual(r.incomplete, ["the head run's manifest says status failed, not complete"]);
  // a subject failure recorded only in out-missing.json leaves the dir out too
  r = compareRuns(run('ib5', { 'w-r': both }), run('ih5', { 'w-r': { 'out.json': out([]), 'out-missing.json': out([], { subjectFailed: 'timeout' }) } }));
  assert.deepEqual([r.failed, Object.keys(r.dirs)], [['w-r (the subject failed on head)'], []]);
  // a results dir whose manifest.json is missing still reads its work/
  const noMan = run('nm', { 'w-r': both }, man('complete')); fs.rmSync(path.join(noMan, 'manifest.json'));
  r = compareRuns(run('ib6', { 'w-r': both }, man('complete')), noMan);
  assert.deepEqual(Object.keys(r.dirs), ['w-r']); assert.equal(r.manifests, 'not checked: no manifest.json on the head side');
  const p = cli(run('ib7', { 'w-r': both }), run('ih7', { 'w-r': fwdOnly })); assert.equal(p.status, 2, p.stderr);
});

check('unscored: only when unverified changes outnumber fixed and regressed together (a tie is scored)', () => {
  const U = 'no-scip-ref|calls|exact|method>method'; const W = 'wrong-target|calls|exact|method>method';
  const tie = compareRuns(run('ub', { 'w-r': { 'out.json': out([f('a', 'x', U, 't'), f('b', 'y', W, 't')]) } }), run('uh', { 'w-r': { 'out.json': out([]) } }));
  assert.deepEqual([tie.total.forward.unverified, tie.total.forward.fixed, tie.unscored], [1, 1, false]);
});

check('compareRuns: unverified changes outnumbering decided ones mark the diff unscored', () => {
  const base = run('b2', { 'w-r': { 'out.json': out([f('a.py:1', 'x', 'no-scip-ref|calls', 't'), f('a.py:2', 'y', 'outside-scip|calls', 't')]) } });
  const head = run('h2', { 'w-r': { 'out.json': out([]) } });
  const r = compareRuns(base, head);
  assert.equal(r.unscored, true); assert.match(markdown(r), /\*\*Unscored:\*\*/);
  assert.match(r.notCompared.join(), /w-r \(missing direction: out-missing.json absent on both sides\)/);
});

check('compareRuns refuses runs under another spec or subject (either direction), without per-site records, or with nothing in common', () => {
  const head = run('h3', { 'w-r': { 'out.json': out([]), 'out-missing.json': out([]) } });
  assert.throws(() => compareRuns(run('b6', { 'w-r': { 'out.json': out([]), 'out-missing.json': out([], { spec: 'SPEC v8.1' }) } }), head), /missing-direction runs differ in spec/);
  assert.throws(() => compareRuns(run('b7', { 'w-r': { 'out.json': out([]), 'out-missing.json': out([], { subject: 'x' }) } }), head), /missing-direction runs differ in subject/);
  assert.throws(() => compareRuns(run('b8', { 'w-other': { 'out.json': out([]) } }), head), /nothing to compare/);
  const failed = compareRuns(run('b9', { 'w-r': { 'out.json': out([]), 'out-missing.json': out([]) } }), run('h9', { 'w-r': { 'out.json': out([], { subjectFailed: 'timeout' }), 'out-missing.json': out([]) } }));
  assert.deepEqual(failed.failed, ['w-r (the subject failed on head)']); assert.deepEqual(failed.dirs, {});
  // a failed side is left out of the counts: a head that failed must not read as fixes, a base that failed as regressions
  const wr = { 'out.json': out([f('a.py:1', 'x', 'wrong-target|calls', 'b'), f('a.py:2', 'y', 'ok|calls', 'a')]) };
  for (const [b, h] of [[wr, { 'out.json': out([], { subjectFailed: 'timeout' }) }], [{ 'out.json': out([], { subjectFailed: 'timeout' }) }, wr]]) {
    const r = compareRuns(run(`fb${n}${b === wr}`, { 'w-r': b, 'w-s': wr }), run(`fh${n}${b === wr}`, { 'w-r': h, 'w-s': wr }));
    assert.equal(r.total.forward.fixed + r.total.forward.regressed + r.total.forward.lost + r.total.forward.gained, 0);
    assert.deepEqual(Object.keys(r.dirs), ['w-s']); assert.equal(r.failed.length, 1);
  }
  assert.throws(() => compareRuns(run('b3', { 'w-r': { 'out.json': out([], { spec: 'SPEC v8.1' }) } }), head), /differ in spec/);
  assert.throws(() => compareRuns(run('b4', { 'w-r': { 'out.json': out([], { subject: 'code-graph-rag' }) } }), head), /differ in subject/);
  assert.throws(() => compareRuns(run('b5', { 'w-r': { 'out.json': { spec: 'SPEC v8.2', subject: 'codegraph' } } }), head), /ORACLE_ALLSITES/);
});

check('CLI: exit 0 without a regression, 1 with one, 2 on a refused pair or bad usage', () => {
  const same = run('s', { 'w-r': { 'out.json': out([f('a.py:1', 'x', 'ok|calls', 't')]) } }, { versions: { tools: { s: '1' } }, repos: [{ name: 'r', sha: 'a' }], status: 'complete' });
  const regressed = run('g', { 'w-r': { 'out.json': out([f('a.py:1', 'x', 'external|calls', 'u')]) } }, { versions: { tools: { s: '1' } }, repos: [{ name: 'r', sha: 'a' }], status: 'complete' });
  const otherScip = run('o', { 'w-r': { 'out.json': out([]) } }, { versions: { tools: { s: '2' } }, repos: [{ name: 'r', sha: 'a' }], status: 'complete' });
  let p = cli(same, same); assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /checked: same SCIP tool versions/);
  const json = path.join(tmp, 'r.json'); const md = path.join(tmp, 'r.md');
  p = cli(same, regressed, '--json', json, '--md', md); assert.equal(p.status, 1, p.stderr);
  assert.equal(JSON.parse(fs.readFileSync(json, 'utf8')).total.forward.regressed, 1); assert.match(fs.readFileSync(md, 'utf8'), /## regressed/);
  p = cli(same, otherScip); assert.equal(p.status, 2); assert.match(p.stderr, /SCIP tool versions differ/);
  assert.equal(cli(same).status, 2); assert.equal(cli(same, same, '--show', 'x').status, 2); assert.equal(cli(same, same, '--md').status, 2);
  assert.equal(cli(same, path.join(tmp, 'nope')).status, 2); assert.equal(cli(same, same, '--bogus').status, 2);
  p = cli(same, run('hf', { 'w-r': { 'out.json': out([], { subjectFailed: 'timeout' }) } })); assert.equal(p.status, 2, p.stderr); assert.match(p.stdout, /\*\*Incomplete:\*\*/);
  // an error after the comparison (an unwritable --json) is 2, never 1, so it cannot pass for a regression
  p = cli(same, regressed, '--json', path.join(tmp, 'no-such-dir', 'r.json')); assert.equal(p.status, 2); assert.match(p.stderr, /scored: error: ENOENT/);
  const many = run('many', { 'w-r': { 'out.json': out([1, 2, 3].map((i) => f(`a.py:${i}`, 'x', `external|calls|tier${i}|function>function`, 'u'))) } });
  p = cli(same, many, '--show', '1'); assert.equal(p.status, 1); assert.match(p.stdout, /## regressed: 3 sites in 3 shapes[\s\S]*\.\.\. 2 more shapes/);
  p = cli(same, run('bad', { 'w-r': { 'out.json': out([f('a.py:1', 'x', 'maybe|calls', 't')]) } })); assert.equal(p.status, 2); assert.match(p.stderr, /unknown forward verdict/);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`scored-test: ${n} checks passed`);
