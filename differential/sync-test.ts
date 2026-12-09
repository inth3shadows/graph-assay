#!/usr/bin/env node
// Hermetic checks for the sync differential (differential/sync.ts, #235), with stub subjects instead
// of real tools: each verdict is reachable and only for its own reason, a stale update is caught (the
// positive control), the comparison sees an edge moved between two same-span nodes, a drift a later
// step repairs is still reported, and unsafe seeds or work trees are refused.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { canonical, diffCanonical } from './modes.ts';
import { applyStep, checkRel, exitCode, loadSeed, materialize, report, runSeed, waitPastSecond, type StepResult } from './sync.ts';
import { codegraphComplete, codegraphIncremental, type Run, type SyncSubject } from './sync-subjects.ts';
import * as sandbox from '../lib/sandbox.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-sync-test-'));
let passed = 0; let failed = 0;
function check(name: string, fn: () => void) {
  try { fn(); passed++; } catch (e) { failed++; console.error(`FAIL ${name}\n  ${String(e.message).split('\n').join('\n  ')}`); }
}

// A seed on disk: { s0: {path: text}, s1: {...}, ... }; a step's DELETE is a list.
let seedN = 0;
function mkSeed(spec: Record<string, Record<string, string | string[]>>) {
  const dir = path.join(tmp, `seed-${++seedN}`);
  for (const [step, files] of Object.entries(spec)) {
    for (const [f, text] of Object.entries(files)) {
      const p = path.join(dir, step, f); fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, Array.isArray(text) ? text.join('\n') : text);
    }
  }
  return dir;
}

// The stub tool's graph of a tree: a file node per file; `def NAME` and `twin A B` (two functions on
// one line, the same span) define nodes; `call NAME` is an edge from the file to the first node named NAME,
// or an unresolved ref when there is none.
function graphOf(dir: string, retarget = false) {
  const nodes = []; const edges = []; const unresolved = []; const calls = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.name === '.git' || e.name === '.stub') continue;
      if (e.isDirectory()) { walk(r); continue; }
      const lines = fs.readFileSync(path.join(dir, r), 'utf8').split('\n');
      const fileId = `n${nodes.length}`;
      nodes.push({ id: fileId, kind: 'file', name: r, file: r, start: 1, end: lines.length, language: 'stub' });
      lines.forEach((l, i) => {
        const def = /^def (\w+)/.exec(l); const twin = /^twin (\w+) (\w+)/.exec(l); const call = /^call (\w+)/.exec(l);
        if (def) nodes.push({ id: `n${nodes.length}`, kind: 'function', name: def[1], file: r, start: i + 1, end: i + 1, language: 'stub' });
        if (twin) for (const n of [twin[1], twin[2]]) nodes.push({ id: `n${nodes.length}`, kind: 'function', name: n, file: r, start: i + 1, end: i + 1, language: 'stub' });
        if (call) calls.push({ src: fileId, file: r, line: i + 1, name: call[1] });
      });
    }
  };
  walk('');
  for (const c of calls) {
    let t = nodes.find((n) => n.kind === 'function' && n.name === c.name);
    // the retargeting stub links the call to the target's same-span twin instead
    if (t && retarget) t = nodes.find((n) => n.kind === 'function' && n !== t && n.file === t.file && n.start === t.start) ?? t;
    if (t) edges.push({ kind: 'calls', src: c.src, dst: t.id, line: c.line, col: 0 });
    else unresolved.push({ src: c.src, file: c.file, line: c.line, col: 0, name: c.name, kind: 'calls' });
  }
  return { schema: 'snapshot.v1', subject: { name: 'stub' }, capabilities: {}, files: nodes.filter((n) => n.kind === 'file').map((n) => ({ path: n.file, language: 'stub' })), nodes, edges, unresolved };
}

type StubMode = { staleOn?: number[]; flap?: boolean; incompleteUpdate?: boolean; incompleteTruth?: boolean; noSignal?: boolean; failUpdate?: boolean; retarget?: boolean; plantLink?: string };
function stub(mode: StubMode = {}): SyncSubject & { freshCalls: number } {
  let updates = 0; let flaps = 0;
  const write = (dir: string, g, state: string) => {
    fs.mkdirSync(path.join(dir, '.stub'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stub', 'graph.json'), JSON.stringify(g));
    fs.writeFileSync(path.join(dir, '.stub', 'state'), state);
  };
  const ok = (output: string): Run => ({ ok: true, status: 0, output, stdout: output, ms: 1 });
  const s = {
    name: 'stub', outputDir: '.stub', version: null, freshCalls: 0,
    fresh(dir: string) {
      s.freshCalls++;
      const g = graphOf(dir);
      if (mode.flap) g.nodes.push({ id: 'flap', kind: 'function', name: `flap${flaps++}`, file: g.nodes[0].file, start: 1, end: 1, language: 'stub' });
      write(dir, g, mode.incompleteTruth && dir.includes('truth-') ? 'pending' : 'complete');
      return ok('indexed');
    },
    update(dir: string) {
      updates++;
      if (mode.failUpdate) return { ok: false, status: 3, output: 'boom', ms: 1 };
      if (!mode.staleOn?.includes(updates)) write(dir, graphOf(dir, mode.retarget), mode.incompleteUpdate ? 'pending' : 'complete');
      if (mode.plantLink) { sandbox.remove(path.join(dir, 'pkg')); fs.symlinkSync(mode.plantLink, path.join(dir, 'pkg')); }
      return ok(mode.noSignal ? 'done' : 'Synced 1 changed files');
    },
    snapshot: (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, '.stub', 'graph.json'), 'utf8')),
    complete: (dir: string) => (fs.readFileSync(path.join(dir, '.stub', 'state'), 'utf8') === 'complete' ? { ok: true } : { ok: false, why: 'stub pending' }),
    incremental: (r: Run) => r.output.includes('Synced'),
  };
  return s;
}

// A fake clock: sleeping advances it, so no test waits for real seconds.
function clock() { let t = 1_000_000.5; return { now: () => t, sleep: (ms: number) => { t += ms; } }; }
const run = (subj: SyncSubject, seed: string, o = {}) => runSeed(subj, seed, { backend: () => 'docker', ...clock(), ...o });
const verdicts = (r) => r.steps.map((s: StepResult) => s.verdict);

const twoStep = () => mkSeed({
  s0: { 'a.txt': 'def foo\ndef bar\n', 'b.txt': 'call foo\n' },
  s1: { 'b.txt': 'call bar\n' },
  s2: { 'b.txt': 'call foo\n' },
});

check('a correct update reads SAME at every step', () => {
  assert.deepEqual(verdicts(run(stub(), twoStep())), ['SAME', 'SAME']);
});
check('positive control: an update that keeps the old graph reads DRIFT', () => {
  const r = run(stub({ staleOn: [1] }), mkSeed({ s0: { 'a.txt': 'def foo\ndef bar\n', 'b.txt': 'call foo\n' }, s1: { 'b.txt': 'call bar\n' } }));
  assert.deepEqual(verdicts(r), ['DRIFT']);
  assert.deepEqual(r.steps[0].diff.edges.map((x) => [x.a, x.b]).sort(), [[0, 1], [1, 0]], 'the edge to bar is missing, the edge to foo is stale');
});
check('per-step truth: a drift that a later step repairs is still reported', () => {
  assert.deepEqual(verdicts(run(stub({ staleOn: [1] }), twoStep())), ['DRIFT', 'SAME']);
});
check('an update that leaves work pending reads INCOMPLETE', () => {
  const r = run(stub({ incompleteUpdate: true }), twoStep());
  assert.deepEqual(verdicts(r), ['INCOMPLETE', 'INCOMPLETE']);
  assert.equal(r.steps[0].why, 'stub pending');
});
check('fresh indexes that differ read NONDETERMINISTIC', () => {
  assert.deepEqual(verdicts(run(stub({ flap: true }), twoStep())), ['NONDETERMINISTIC', 'NONDETERMINISTIC']);
});
check('an equal graph with no sign of an incremental update reads INCONCLUSIVE', () => {
  assert.deepEqual(verdicts(run(stub({ noSignal: true }), twoStep())), ['INCONCLUSIVE', 'INCONCLUSIVE']);
});
check('a failed update reads FAILED', () => {
  const r = run(stub({ failUpdate: true }), twoStep());
  assert.deepEqual(verdicts(r), ['FAILED', 'FAILED']);
  assert.match(r.steps[0].error, /update failed \(3\): boom/);
});
check('a fresh index that exits 0 but did not finish is never used as truth', () => {
  const r = run(stub({ incompleteTruth: true }), twoStep());
  assert.deepEqual(verdicts(r), ['FAILED', 'FAILED']);
  assert.match(r.steps[0].error, /did not finish: stub pending/);
});
check('an edge moved between two same-span nodes reads DRIFT', () => {
  const seed = mkSeed({ s0: { 'a.txt': 'twin p q\n', 'b.txt': 'call p\n' }, s1: { 'b.txt': 'call p\n\n' } });
  const r = run(stub({ retarget: true }), seed);
  assert.deepEqual(verdicts(r), ['DRIFT']);
  // without names in the node identity the two graphs compare equal: why the sync comparison adds them
  const dir = path.join(tmp, 'twin'); materialize(loadSeed(seed, '.stub'), 1, dir, fs.mkdtempSync(path.join(tmp, 'gh-')));
  assert.deepEqual(diffCanonical(canonical(graphOf(dir)), canonical(graphOf(dir, true))), {});
  assert.notDeepEqual(diffCanonical(canonical(graphOf(dir), { names: true }), canonical(graphOf(dir, true), { names: true })), {});
});
check('a tree is indexed fresh once per distinct content', () => {
  const s = stub();
  const seed = mkSeed({ s0: { 'a.txt': 'def foo\n', 'b.txt': 'call foo\n' }, s1: { 'b.txt': 'call foo\n\n' }, s2: { 'b.txt': 'call foo\n\n' } });
  assert.deepEqual(verdicts(run(s, seed)), ['SAME', 'SAME']);
  assert.equal(s.freshCalls, 3, 'the work tree once, then two fresh indexes for the one distinct tree after s1 and s2');
});
check('DELETE removes files after the step writes its own', () => {
  const seed = mkSeed({ s0: { 'a.txt': 'def foo\n', 'b.txt': 'call foo\n' }, s1: { 'c.txt': 'call foo\n', DELETE: ['a.txt'] } });
  const r = run(stub(), seed);
  assert.deepEqual(verdicts(r), ['SAME']);
  const dir = path.join(tmp, 'del'); materialize(loadSeed(seed, '.stub'), 1, dir, fs.mkdtempSync(path.join(tmp, 'gh-')));
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f !== '.git').sort(), ['b.txt', 'c.txt']);
});

check('refused: any isolation but Docker', () => {
  assert.throws(() => runSeed(stub(), twoStep(), { backend: () => 'unshare', ...clock() }), /only under Docker isolation \(got unshare\)/);
  assert.throws(() => runSeed(stub(), twoStep(), { backend: () => 'none', ...clock() }), /only under Docker isolation \(got none\)/);
});
check('refused: paths that leave the tree, enter .git or the output dir', () => {
  for (const [p, why] of [['../x', /plain relative/], ['/etc/passwd', /plain relative/], ['a/../../x', /plain relative/], ['a//b', /plain relative/],
    ['.git/config', /inside \.git/], ['sub/.git/hooks/post-checkout', /inside \.git/], ['.stub/graph.json', /output dir/], ['a\\b', /plain relative/]] as const) {
    assert.match(checkRel(p, '.stub') ?? '', why, p);
  }
  assert.equal(checkRel('src/.stub/x', '.stub'), null, 'only the top-level output dir is reserved');
  assert.throws(() => loadSeed(mkSeed({ s0: { 'a.txt': 'x' }, s1: { DELETE: ['../../victim'] } }), '.stub'), /s1\/DELETE: not a plain relative path/);
  assert.throws(() => loadSeed(mkSeed({ s0: { 'a.txt': 'x' }, s1: { '.stub/graph.json': '{}' } }), '.stub'), /s1: inside the tool's output dir/);
  assert.throws(() => loadSeed(mkSeed({ s0: { '.git/config': '[core]' }, s1: { 'a.txt': 'x' } }), '.stub'), /s0: inside \.git/);
});
check('refused: seeds without s0, without steps, with a gap, or holding a link', () => {
  assert.throws(() => loadSeed(mkSeed({ s1: { 'a.txt': 'x' } }), '.stub'), /no s0\//);
  assert.throws(() => loadSeed(mkSeed({ s0: { 'a.txt': 'x' } }), '.stub'), /no steps/);
  assert.throws(() => loadSeed(mkSeed({ s0: { 'a.txt': 'x' }, s2: { 'a.txt': 'y' } }), '.stub'), /no gap \(found s2\)/);
  const linked = mkSeed({ s0: { 'a.txt': 'x' }, s1: { 'a.txt': 'y' } });
  fs.symlinkSync('/etc/passwd', path.join(linked, 's1', 'b.txt'));
  assert.throws(() => loadSeed(linked, '.stub'), /not a plain file or directory/);
});
check('refused: a step whose write would pass through a link the tool left in the tree', () => {
  const outside = fs.mkdtempSync(path.join(tmp, 'outside-'));
  const seed = mkSeed({ s0: { 'pkg/a.txt': 'def foo\n', 'b.txt': 'call foo\n' }, s1: { 'b.txt': 'call foo\n\n' }, s2: { 'pkg/a.txt': 'def foo\ndef bar\n' } });
  const r = run(stub({ plantLink: outside }), seed);
  assert.equal(r.steps[1].verdict, 'FAILED');
  assert.match(r.steps[1].error, /step 2 not applied: .*pkg is not a plain directory/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written through the link');
});
check('applyStep refuses to delete through a link or a missing file', () => {
  const seed = loadSeed(mkSeed({ s0: { 'd/a.txt': 'x' }, s1: { DELETE: ['d/a.txt'] }, s2: { DELETE: ['d/nope.txt'] } }), '.stub');
  const dir = path.join(tmp, 'apply'); materialize(seed, 0, dir, fs.mkdtempSync(path.join(tmp, 'gh-')));
  applyStep(dir, seed, 1);
  assert.throws(() => applyStep(dir, seed, 2), /DELETE d\/nope\.txt: no such file/);
  const out = fs.mkdtempSync(path.join(tmp, 'outside-')); fs.writeFileSync(path.join(out, 'nope.txt'), 'keep');
  sandbox.remove(path.join(dir, 'd')); fs.symlinkSync(out, path.join(dir, 'd'));
  assert.throws(() => applyStep(dir, seed, 2), /d is not a plain directory/);
  assert.equal(fs.readFileSync(path.join(out, 'nope.txt'), 'utf8'), 'keep');
});

check('waitPastSecond waits until past the next whole second, and not when already there', () => {
  const c = clock(); const sleeps = [];
  const sleep = (ms) => { sleeps.push(ms); c.sleep(ms); };
  waitPastSecond(1_000_400, c.now, sleep);
  assert.ok(c.now() >= 1_001_000, `clock at ${c.now()}`);
  const n = sleeps.length;
  waitPastSecond(990_000, c.now, sleep);
  assert.equal(sleeps.length, n, 'no wait when the clock is already past');
});
check('report and exit code: findings exit 1, an unevaluated step exits 2', () => {
  const r = (...v) => [{ seed: 'x', steps: v.map((verdict, i) => ({ step: i + 1, verdict })) }];
  assert.equal(exitCode(r('SAME', 'SAME')), 0);
  assert.equal(exitCode(r('SAME', 'DRIFT')), 1);
  assert.equal(exitCode(r('NONDETERMINISTIC', 'INCOMPLETE')), 1);
  assert.equal(exitCode(r('DRIFT', 'INCONCLUSIVE')), 2);
  assert.equal(exitCode(r('SAME', 'FAILED')), 2);
  assert.match(report(r('SAME', 'DRIFT', 'FAILED')), /3 steps: SAME 1, DRIFT 1, INCOMPLETE 0, NONDETERMINISTIC 0, INCONCLUSIVE 0, FAILED 1; evaluated 2\/3$/);
});
check('codegraph: completeness from status --json, incremental from the sync line', () => {
  const st = (o) => ({ ok: true, status: 0, output: '', stdout: JSON.stringify(o), ms: 1 });
  const good = { index: { state: 'complete', pendingRefs: 0 }, rebuildInProgress: false, pendingChanges: { added: 0, modified: 0, removed: 0 } };
  assert.deepEqual(codegraphComplete(st(good)), { ok: true });
  assert.match((codegraphComplete(st({ ...good, index: { state: 'indexing', pendingRefs: 3 } })) as any).why, /index\.state indexing, pendingRefs 3/);
  assert.match((codegraphComplete(st({ ...good, pendingChanges: { added: 0, modified: 1, removed: 0 } })) as any).why, /pendingChanges/);
  assert.match((codegraphComplete(st({ index: { state: 'complete', pendingRefs: 0 } })) as any).why, /rebuildInProgress missing, pendingChanges null/);
  assert.match((codegraphComplete({ ok: true, status: 0, output: '', stdout: 'not json', ms: 1 }) as any).why, /no JSON/);
  assert.match((codegraphComplete({ ok: false, status: 1, output: 'unknown command', ms: 1 }) as any).why, /status failed \(1\): unknown command/);
  assert.equal(codegraphIncremental({ ok: true, status: 0, output: '◆  Synced 1 changed files ●  Modified: 1', ms: 1 }), true);
  assert.equal(codegraphIncremental({ ok: true, status: 0, output: 'Indexed 4 files', ms: 1 }), false);
});

sandbox.remove(tmp);
console.log(`sync-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
