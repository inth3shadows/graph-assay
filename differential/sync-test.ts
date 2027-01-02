#!/usr/bin/env node
// Hermetic checks for the sync differential (differential/sync.ts, #235), with stub subjects instead
// of real tools: each verdict is reachable and only for its own reason, a stale update is caught (the
// positive control), the comparison sees an edge moved between two same-span nodes, a drift a later
// step repairs is still reported, and unsafe seeds or work trees are refused.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { canonical, diffCanonical } from './modes.ts';
import { applyStep, checkRel, exitCode, loadSeed, materialize, report, runSeed, treeKey, waitPastSecond, type StepResult } from './sync.ts';
import { CODEGRAPH_ENV, CODEGRAPH_OUTPUT_DIR, codegraphSubject, codegraphComplete, codegraphIncremental, type Run, type SyncSubject } from './sync-subjects.ts';
import * as subjects from './sync-subjects.ts';
import * as sandbox from '../lib/sandbox.ts';
import * as sync from './sync.ts';
import { readPins } from '../lib/pins.ts';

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
function graphOf(dir: string, retarget = false, dirs = false, skipDocs = false, visible?: Set<string>) {
  const nodes = []; const edges = []; const unresolved = []; const calls = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.name === '.git' || e.name === '.stub' || (skipDocs && e.name.endsWith('.md'))) continue;
      if (e.isDirectory()) { if (dirs) nodes.push({ id: `n${nodes.length}`, kind: 'dir', name: r, file: r, start: 0, end: 0, language: 'stub' }); walk(r); continue; }
      if (visible && !visible.has(r)) continue;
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

// quiet: like codegraph, the stub indexes no *.md file and says it synced only when its graph changed.
// failOn: the update calls (1-based, re-updates included) that fail. againMoves / failAgain / pendingAgain:
// an update that finds nothing changed moves the graph / fails / leaves work pending (on the update calls in
// againOn only, when given).
type StubMode = { quiet?: boolean; gitScope?: boolean; failOn?: number[]; againOn?: number[]; againMoves?: boolean; failAgain?: boolean; pendingAgain?: boolean; throwTruthSnapshot?: boolean; dirs?: boolean; now?: () => number; staleOn?: number[]; flap?: boolean; incompleteUpdate?: boolean; incompleteTruth?: boolean; noSignal?: boolean; failUpdate?: boolean; retarget?: boolean; plantLink?: string };
function stub(mode: StubMode = {}): SyncSubject & { freshCalls: number; workRuns: number[] } {
  let updates = 0; let flaps = 0;
  const write = (dir: string, g, state: string) => {
    fs.mkdirSync(path.join(dir, '.stub'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stub', 'graph.json'), JSON.stringify(g));
    fs.writeFileSync(path.join(dir, '.stub', 'state'), state);
  };
  const ok = (output: string): Run => ({ ok: true, status: 0, output, stdout: output, ms: 1 });
  const graph = (dir: string, retarget = false) => {
    let visible: Set<string> | undefined;
    if (mode.gitScope) {
      const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: dir, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
      visible = new Set(r.stdout.split('\0'));
    }
    return graphOf(dir, retarget, mode.dirs, mode.quiet, visible);
  };
  const s = {
    name: 'stub', outputDir: '.stub', version: null, freshCalls: 0, workRuns: [] as number[],
    fresh(dir: string) {
      s.freshCalls++;
      if (mode.now && !dir.includes('truth-')) s.workRuns.push(mode.now());
      const g = graph(dir);
      if (mode.flap) g.nodes.push({ id: 'flap', kind: 'function', name: `flap${flaps++}`, file: g.nodes[0].file, start: 1, end: 1, language: 'stub' });
      write(dir, g, mode.incompleteTruth && dir.includes('truth-') ? 'pending' : 'complete');
      return ok('indexed');
    },
    update(dir: string) {
      updates++;
      if (mode.now) s.workRuns.push(mode.now());
      if (mode.failUpdate || mode.failOn?.includes(updates)) return { ok: false, status: 3, output: 'boom', ms: 1 };
      const g = graph(dir, mode.retarget);
      const unchanged = JSON.stringify(g) === fs.readFileSync(path.join(dir, '.stub', 'graph.json'), 'utf8');
      const same = unchanged && (!mode.againOn || mode.againOn.includes(updates));
      const moved = (): void => write(dir, { ...g, nodes: [...g.nodes, { id: 'again', kind: 'function', name: `again${updates}`, file: g.nodes[0].file, start: 1, end: 1, language: 'stub' }] }, 'complete');
      if (same && mode.failAgain) { if (mode.againMoves) moved(); return { ok: false, status: 3, output: 'boom again', ms: 1 }; }
      let changed = false;
      if (same && mode.againMoves) write(dir, { ...g, nodes: [...g.nodes, { id: 'again', kind: 'function', name: `again${updates}`, file: g.nodes[0].file, start: 1, end: 1, language: 'stub' }] }, 'complete');
      else if (same && mode.pendingAgain) write(dir, g, 'pending');
      else if (!mode.staleOn?.includes(updates)) { write(dir, g, mode.incompleteUpdate ? 'pending' : 'complete'); changed = !unchanged; }
      if (mode.plantLink) { sandbox.remove(path.join(dir, 'pkg')); fs.symlinkSync(mode.plantLink, path.join(dir, 'pkg')); }
      return ok(mode.noSignal ? 'done' : mode.quiet && !changed ? 'up to date' : 'Synced 1 changed files');
    },
    snapshot: (dir: string) => {
      if (mode.throwTruthSnapshot && dir.includes('truth-')) throw new Error('snapshot exploded');
      return JSON.parse(fs.readFileSync(path.join(dir, '.stub', 'graph.json'), 'utf8'));
    },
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
check('crash runs recovery and re-update, but a missed SIGKILL cannot pass', () => {
  const subj = stub();
  let calls = 0;
  const r = run(subj, twoStep(), { disturb: {
    mode: 'crash', build: '/stub',
    run: () => {
      const landed = ++calls === 1;
      return { run: { ok: !landed, status: landed ? 137 : 0, output: '', ms: 1 }, observation: { landed, overlap: false } };
    },
  } });
  assert.deepEqual(verdicts(r), ['SAME', 'INCONCLUSIVE']);
  assert.ok(r.steps.every((step) => step.again));
  assert.equal(sync.exitCode([r]), 2);
  assert.match(report([r], 0, 'crash'), /SIGKILL landed in 1\/2 attempts/);
});

check('concurrent uses the pair as the update, requires evidence of overlap and keeps failed-run diagnostics', () => {
  const subj = stub();
  let calls = 0;
  const r = run(subj, twoStep(), { disturb: {
    mode: 'concurrent', build: '/stub',
    run: ({ work }, _build: string, home: string) => {
      const first = subj.update(work, home);
      const failed = ++calls === 2;
      const second = failed ? { ok: false, status: 4, output: 'database busy', ms: 2 } : { ...first, output: 'up to date' };
      return { run: first, observation: { landed: false, overlap: true, pair: [first, second] } };
    },
  } });
  assert.deepEqual(verdicts(r), ['SAME', 'FAILED']);
  assert.match(r.steps[1].error, /update 2 failed \(4\): database busy/);
  assert.ok(r.steps[1].again, 'the surviving graph is checked even when one update exits nonzero');
  assert.deepEqual(r.steps[1].concurrent.runs.map((x) => x.status), [0, 4]);

  const missed = stub();
  const m = run(missed, twoStep(), { disturb: {
    mode: 'concurrent', build: '/stub',
    run: ({ work }, _build: string, home: string) => {
      const first = missed.update(work, home);
      return { run: first, observation: { landed: false, overlap: false, pair: [first, first] } };
    },
  } });
  assert.deepEqual(verdicts(m), ['INCONCLUSIVE', 'INCONCLUSIVE']);
  assert.match(report([m], 0, 'concurrent'), /overlaps observed in 0\/2 attempts/);
});
check('an explicit concurrent full rebuild cannot earn credit for a stale incremental update', () => {
  const normal = stub({ staleOn: [1] });
  const subj = { ...normal, incremental: subjects.crgIncremental, rebuilt: subjects.crgRebuilt };
  const seed = mkSeed({ s0: { 'a.txt': 'def old\n' }, s1: { 'a.txt': 'def new\n' } });
  assert.deepEqual(verdicts(run(stub({ staleOn: [1] }), seed)), ['DRIFT']);
  const r = run(subj, seed, { disturb: {
    mode: 'concurrent', build: '/stub',
    run: ({ work }, _build: string, home: string) => {
      const stale = { ...subj.update(work, home), output: 'Incremental: 1 files updated' };
      const repaired = { ...subj.update(work, home), output: 'Full rebuild (no usable incremental base): 1 files' };
      return { run: stale, observation: { landed: false, overlap: true, pair: [stale, repaired] } };
    },
  } });
  assert.deepEqual(verdicts(r), ['INCONCLUSIVE']);
  assert.equal(r.steps[0].incremental, false);
  assert.match(r.steps[0].why ?? '', /reported a full rebuild/);
  assert.ok(r.steps[0].again);
  assert.equal(sync.exitCode([r]), 2);
});

check('unobserved overlap keeps drift diagnostics and remains retryable', () => {
  const subj = stub({ staleOn: [1, 2] });
  const r = run(subj, twoStep(), { disturb: {
    mode: 'concurrent', build: '/stub',
    run: ({ work }, _build: string, home: string) => {
      const first = subj.update(work, home);
      return { run: first, observation: { landed: false, overlap: false, pair: [first, first] } };
    },
  } });
  assert.equal(r.steps[0].verdict, 'INCONCLUSIVE');
  assert.equal(r.steps[0].comparisonVerdict, 'DRIFT');
  assert.ok(r.steps[0].diff?.edges.length);
  assert.equal(sync.exitCode([r]), 2);
});

check('unconfirmed container cleanup halts replay before recovery and retains the work tree', () => {
  const subj = stub({ failUpdate: true });
  const r = run(subj, twoStep(), { disturb: {
    mode: 'crash', build: '/stub',
    run: () => ({
      run: { ok: false, status: null, output: '', ms: 0 },
      observation: { landed: false, overlap: false, unsafe: true, error: 'cannot stop sandbox' },
    }),
  } });
  try {
    assert.deepEqual(verdicts(r), ['FAILED', 'FAILED']);
    assert.equal(r.steps[0].error, 'cannot stop sandbox');
    assert.equal(r.steps[1].error, 'sandbox shutdown could not be confirmed');
    assert.ok(fs.existsSync(r.kept));
    assert.equal(fs.readFileSync(path.join(r.kept, 'work', 'b.txt'), 'utf8'), 'call bar\n');
  } finally { if (r.kept) sandbox.remove(r.kept); }
});

check('positive control: an update that keeps the old graph reads DRIFT', () => {
  const r = run(stub({ staleOn: [1] }), mkSeed({ s0: { 'a.txt': 'def foo\ndef bar\n', 'b.txt': 'call foo\n' }, s1: { 'b.txt': 'call bar\n' } }));
  assert.deepEqual(verdicts(r), ['DRIFT']);
  assert.deepEqual(r.steps[0].diff.edges.map((x) => [x.a, x.b]).sort(), [[0, 1], [1, 0]], 'the edge to bar is missing, the edge to foo is stale');
});
check('per-step truth: a drift that a later step repairs is still reported', () => {
  // update calls 1 and 2 are step 1's update and re-update: both stale, so step 2's update repairs
  assert.deepEqual(verdicts(run(stub({ staleOn: [1, 2] }), twoStep())), ['DRIFT', 'SAME']);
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
check('two seeds reuse their shared truth pair and build their own initial indexes', () => {
  const s = stub();
  const truths = new Map();
  const first = mkSeed({ s0: { 'a.txt': 'def first\n' }, s1: { 'a.txt': 'def shared\n' } });
  const second = mkSeed({ s0: { 'a.txt': 'def first\n' }, s1: { 'a.txt': 'def shared\n' }, s2: { 'a.txt': 'def third\n' } });
  assert.deepEqual(verdicts(run(s, first, { truths })), ['SAME']);
  assert.equal(s.freshCalls, 3);
  assert.deepEqual(verdicts(run(s, second, { truths })), ['SAME', 'SAME']);
  assert.equal(s.freshCalls, 6, 'one additional initial index and a pair for the new tree');
});
check('a transient fresh-index failure in one seed cannot hide drift in another', () => {
  const makeSeed = () => mkSeed({ s0: { 'a.txt': 'def first\n' }, s1: { 'a.txt': 'def shared\n' } });
  const s = stub({ staleOn: [3, 4] });
  const fresh = s.fresh;
  let failed = false;
  s.fresh = (dir, home) => {
    if (!failed && path.basename(dir) === 'truth-1-b') {
      failed = true;
      return { ok: false, status: 24, output: 'transient failure', ms: 1 };
    }
    return fresh(dir, home);
  };
  const truths = new Map();
  const first = run(s, makeSeed(), { truths });
  assert.deepEqual(verdicts(first), ['FAILED']);
  assert.match(first.steps[0].error, /fresh index b failed \(24\)/);
  assert.deepEqual(verdicts(run(s, makeSeed(), { truths })), ['DRIFT']);
});
check('fresh comparisons do not cross Git baselines with different tracked files', () => {
  const s = stub({ gitScope: true });
  const truths = new Map();
  const forward = mkSeed({ s0: { 'a.py': 'def a\n' }, s1: { '.gitignore': 'a.py\n' } });
  const reverse = mkSeed({ s0: { '.gitignore': 'a.py\n' }, s1: { 'a.py': 'def a\n' } });
  assert.deepEqual(verdicts(run(s, forward, { truths })), ['SAME']);
  assert.deepEqual(verdicts(run(s, reverse)), ['SAME']);
  assert.deepEqual(verdicts(run(s, reverse, { truths })), ['SAME']);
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
  // d/b.txt keeps d/ after s1 (a deletion that empties a directory removes it, H10)
  const seed = loadSeed(mkSeed({ s0: { 'd/a.txt': 'x', 'd/b.txt': 'y' }, s1: { DELETE: ['d/a.txt'] }, s2: { DELETE: ['d/nope.txt'] } }), '.stub');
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
  assert.match(report(r('SAME', 'DRIFT', 'FAILED')), /3 steps: SAME 1, UNCHANGED 0, DRIFT 1, UNSTABLE 0, INCOMPLETE 0, NONDETERMINISTIC 0, INCONCLUSIVE 0, FAILED 1; evaluated 2\/3$/);
});
check('codegraph: completeness from status --json, incremental from the sync line', () => {
  const st = (o) => ({ ok: true, status: 0, output: '', stdout: JSON.stringify(o), ms: 1 });
  const good = { index: { state: 'complete', pendingRefs: 0, filesNeedingReindex: 0 }, unparsedLanguages: [], rebuildInProgress: false, pendingChanges: { added: 0, modified: 0, removed: 0 } };
  assert.deepEqual(codegraphComplete(st(good)), { ok: true });
  assert.match((codegraphComplete(st({ ...good, index: { state: 'indexing', pendingRefs: 3 } })) as any).why, /index\.state indexing, pendingRefs 3/);
  assert.match((codegraphComplete(st({ ...good, pendingChanges: { added: 0, modified: 1, removed: 0 } })) as any).why, /pendingChanges/);
  assert.match((codegraphComplete(st({ index: { state: 'complete', pendingRefs: 0 } })) as any).why, /rebuildInProgress missing, pendingChanges null/);
  assert.match((codegraphComplete({ ok: true, status: 0, output: '', stdout: 'not json', ms: 1 }) as any).why, /no JSON/);
  assert.match((codegraphComplete({ ok: false, status: 1, output: 'unknown command', ms: 1 }) as any).why, /status failed \(1\): unknown command/);
  assert.equal(codegraphIncremental({ ok: true, status: 0, output: '◆  Synced 1 changed files ●  Modified: 1', ms: 1 }), true);
  assert.equal(codegraphIncremental({ ok: true, status: 0, output: 'Indexed 4 files', ms: 1 }), false);
});

// Review round 1 (.review/feat-235-sync-runner.md): one check per finding.
check('F1: "Synced 0 changed files" is no sign the update took the step in', () => {
  assert.equal(codegraphIncremental({ ok: true, status: 0, output: '◆  Synced 0 changed files ●', ms: 1 }), false);
  assert.equal(codegraphIncremental({ ok: true, status: 0, output: '◆  Synced 2 changed files ●', ms: 1 }), true);
});
check('V2: a step that both writes and deletes one path is refused (deletions run first, so its meaning is unclear)', () => {
  assert.throws(() => loadSeed(mkSeed({ s0: { 'a.txt': 'x' }, s1: { 'a.txt': 'y', DELETE: ['a.txt'] } }), '.stub'), /s1: both writes and deletes a\.txt/);
});
check('F2: trees that differ only in empty directories are separate fresh indexes', () => {
  const a = fs.mkdtempSync(path.join(tmp, 'f2-')); fs.writeFileSync(path.join(a, 'a.txt'), 'x');
  const b = fs.mkdtempSync(path.join(tmp, 'f2-')); fs.writeFileSync(path.join(b, 'a.txt'), 'x'); fs.mkdirSync(path.join(b, 'new'));
  assert.notEqual(treeKey(a), treeKey(b));
  // H10: a deletion removes the directory it empties, as git keeps none, so s2 and s4 are s0's tree again
  const s = stub({ dirs: true });
  const seed = mkSeed({ s0: { 'a.txt': 'def foo\n' }, s1: { 'new/f.txt': 'x\n' }, s2: { DELETE: ['new/f.txt'] }, s3: { 'z/g.txt': 'y\n' }, s4: { DELETE: ['z/g.txt'] } });
  assert.deepEqual(verdicts(run(s, seed)), ['SAME', 'SAME', 'SAME', 'SAME']);
  assert.equal(s.freshCalls, 7, 'the work tree once, then two fresh indexes for each of three distinct trees');
});
check('F3: a seed entry that is not s0/ or a step dir is refused', () => {
  for (const extra of ['s01', 'S2', 's2_x']) {
    const seed = mkSeed({ s0: { 'a.txt': 'x' }, s1: { 'a.txt': 'y' }, [extra]: { 'a.txt': 'z' } });
    assert.throws(() => loadSeed(seed, '.stub'), new RegExp(`unexpected entry ${extra}`), extra);
  }
  const fileStep = mkSeed({ s0: { 'a.txt': 'x' }, s1: { 'a.txt': 'y' } }); fs.writeFileSync(path.join(fileStep, 's2'), 'not a dir');
  assert.throws(() => loadSeed(fileStep, '.stub'), /unexpected entry s2/);
});
check('F4: a step dir that is a link is refused', () => {
  const outside = fs.mkdtempSync(path.join(tmp, 'outside-')); fs.writeFileSync(path.join(outside, 'x.txt'), 'secret');
  const seed = mkSeed({ s0: { 'a.txt': 'x' } }); fs.symlinkSync(outside, path.join(seed, 's1'));
  assert.throws(() => loadSeed(seed, '.stub'), /unexpected entry s1/);
});
check('F5: a DELETE line is taken as written (CRLF allowed), and refused when spaces surround it', () => {
  assert.throws(() => loadSeed(mkSeed({ s0: { 'a.txt': 'x', 'b.txt': 'y' }, s1: { DELETE: [' b.txt '] } }), '.stub'), /DELETE: spaces around " b\.txt "/);
  const crlf = mkSeed({ s0: { 'a.txt': 'def foo\n', 'b.txt': 'call foo\n' }, s1: { DELETE: ['a.txt\r', ''] } });
  assert.deepEqual(loadSeed(crlf, '.stub').steps[0].deletes, ['a.txt']);
});
check('F6: .git and the output dir are matched without regard to case or ignorable characters', () => {
  assert.match(checkRel('.GIT/config', '.stub') ?? '', /inside \.git/);
  assert.match(checkRel('sub/.Git/HEAD', '.stub') ?? '', /inside \.git/);
  assert.match(checkRel('.g‌it/config', '.stub') ?? '', /inside \.git/);
  assert.match(checkRel('.STUB/graph.json', '.stub') ?? '', /output dir/);
});
check('F7: one bad seed is reported as FAILED and the other seeds still run', () => {
  const good = twoStep(); const bad = mkSeed({ s0: { 'a.txt': 'x' } });
  const r = sync.runAll(stub(), [good, bad], { backend: () => 'docker', ...clock() });
  assert.deepEqual(r.map((x) => x.steps.map((s) => s.verdict)), [['SAME', 'SAME'], ['FAILED']]);
  assert.match(r[1].steps[0].error, /no steps/);
  assert.equal(sync.exitCode(r), 2);
  const kept = runSeed(stub({ failUpdate: true }), twoStep(), { backend: () => 'docker', ...clock(), keep: true });
  assert.ok(kept.kept && fs.existsSync(kept.kept), 'a kept run says where'); sandbox.remove(kept.kept);
  const failedFirst = { ...stub(), fresh: () => ({ ok: false, status: 9, output: 'no', ms: 1 }) };
  const k2 = runSeed(failedFirst, twoStep(), { backend: () => 'docker', ...clock(), keep: true });
  assert.ok(k2.kept && fs.existsSync(k2.kept), 'kept is reported when the first index fails too'); sandbox.remove(k2.kept);
  const throwsFirst = { ...stub(), complete: () => { throw new Error('status exploded'); } };
  const r3 = runSeed(throwsFirst, twoStep(), { backend: () => 'docker', ...clock() });
  assert.deepEqual(verdicts(r3), ['FAILED', 'FAILED']); assert.match(r3.steps[0].error, /status exploded/);
});
check('F8: a fresh index that failed is not run again for the same tree', () => {
  const s = stub({ incompleteTruth: true });
  const seed = mkSeed({ s0: { 'a.txt': 'def foo\n', 'b.txt': 'call foo\n' }, s1: { 'b.txt': 'call foo\n\n' }, s2: { 'b.txt': 'call foo\n\n' } });
  assert.deepEqual(verdicts(run(s, seed)), ['FAILED', 'FAILED']);
  assert.equal(s.freshCalls, 2, 'the work tree once, then one fresh index that did not finish, reused for step 2');
});
check('F9: an incomplete update is recorded even when the step cannot be judged', () => {
  const r = run(stub({ flap: true, incompleteUpdate: true }), twoStep());
  assert.equal(r.steps[0].verdict, 'NONDETERMINISTIC');
  assert.equal(r.steps[0].why, 'stub pending');
});
check('F10: `seeds` takes seed dirs only, and no steps at all is not a pass', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'seeds-'));
  fs.mkdirSync(path.join(root, 'one')); fs.writeFileSync(path.join(root, 'README.md'), 'about the seeds');
  assert.deepEqual(sync.expandSeeds(['seeds'], root), [path.join(root, 'one')]);
  assert.throws(() => sync.expandSeeds(['seeds'], fs.mkdtempSync(path.join(tmp, 'empty-'))), /no seeds/);
  assert.equal(sync.exitCode([]), 2);
  assert.equal(sync.exitCode([{ steps: [] }]), 2);
});
check('F11: an empty s0/ is a valid start', () => {
  const seed = mkSeed({ s1: { 'a.txt': 'def foo\n' } }); fs.mkdirSync(path.join(seed, 's0'));
  assert.deepEqual(verdicts(run(stub(), seed)), ['SAME']);
});
check('C1: every update runs past the whole second after the previous run on the work tree', () => {
  const c = clock(); const s = stub({ now: c.now });
  runSeed(s, mkSeed({ s0: { 'a.txt': 'def foo\n' }, s1: { 'a.txt': 'def bar\n' }, s2: { 'a.txt': 'def baz\n' }, s3: { 'a.txt': 'def qux\n' } }), { backend: () => 'docker', ...c });
  assert.equal(s.workRuns.length, 7, 'the first index, then each of three updates and its re-update');
  for (let i = 1; i < s.workRuns.length; i++) assert.ok(s.workRuns[i] >= (Math.floor(s.workRuns[i - 1] / 1000) + 1) * 1000, `run ${i} at ${s.workRuns[i]} after ${s.workRuns[i - 1]}`);
});

// Review round 2 (verify): F12-F17.
check('F12: a fresh index that threw is cached too, and a reused failure does not name another step', () => {
  const s = stub({ throwTruthSnapshot: true });
  const seed = mkSeed({ s0: { 'a.txt': 'def foo\n' }, s1: { 'b.txt': 'x\n' }, s2: { 'b.txt': 'y\n' }, s3: { 'b.txt': 'x\n' } });
  const r = run(s, seed);
  assert.deepEqual(verdicts(r), ['FAILED', 'FAILED', 'FAILED']);
  assert.equal(s.freshCalls, 3, 'the work tree once, one fresh index each for the trees of steps 1 and 2, none for step 3');
  assert.match(r.steps[2].error, /snapshot exploded/);
  assert.doesNotMatch(r.steps[2].error, /step 1/);
});
check('F13: a seed named twice runs once', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'seeds-'));
  fs.mkdirSync(path.join(root, 'one'));
  assert.deepEqual(sync.expandSeeds(['seeds', path.join(root, 'one'), 'seeds'], root), [path.join(root, 'one')]);
});
check('F14: the sync count is read with thousands separators and through colour codes', () => {
  assert.equal(codegraphIncremental({ ok: true, status: 0, output: '◆  Synced 1,234 changed files ●', ms: 1 }), true);
  assert.equal(codegraphIncremental({ ok: true, status: 0, output: '\x1b[32m◆\x1b[0m  Synced \x1b[1m2\x1b[0m changed files', ms: 1 }), true);
  assert.equal(codegraphIncremental({ ok: true, status: 0, output: 'Synced 0 changed files', ms: 1 }), false);
});
check('F15: an index with files stored without symbols, or a language that yielded none, is not finished', () => {
  const st = (o) => ({ ok: true, status: 0, output: '', stdout: JSON.stringify(o), ms: 1 });
  const good = { index: { state: 'complete', pendingRefs: 0, filesNeedingReindex: 0 }, unparsedLanguages: [], rebuildInProgress: false, pendingChanges: { added: 0, modified: 0, removed: 0 } };
  assert.match((codegraphComplete(st({ ...good, index: { ...good.index, filesNeedingReindex: 1 } })) as any).why, /filesNeedingReindex 1/);
  assert.match((codegraphComplete(st({ ...good, unparsedLanguages: ['python'] })) as any).why, /unparsedLanguages \["python"\]/);
  assert.match((codegraphComplete(st({ ...good, index: { state: 'complete', pendingRefs: 0 }, unparsedLanguages: undefined })) as any).why, /filesNeedingReindex missing, unparsedLanguages missing/);
});
check('F16: codegraph runs in the C locale, so its counts are ASCII digits', () => {
  assert.deepEqual(CODEGRAPH_ENV, { LANG: 'C', LC_ALL: 'C' });
});
check('F17: a --json file that cannot be written exits 2, not 1', () => {
  const r = [{ seed: 'x', steps: [{ step: 1, verdict: 'SAME' as const }] }];
  assert.equal(sync.finish(r, path.join(tmp, 'no', 'such', 'dir', 'r.json'), {}, () => {}), 2);
  const ok = path.join(tmp, 'r.json');
  assert.equal(sync.finish(r, ok, { subject: 'stub' }, () => {}), 0);
  assert.equal(JSON.parse(fs.readFileSync(ok, 'utf8')).subject, 'stub');
});

check('the committed seeds load, and index.json describes exactly them', () => {
  assert.deepEqual(sync.checkSeedIndex(sync.SEEDS_DIR, subjects.SYNC_OUTPUT_DIRS), []);
  const root = fs.mkdtempSync(path.join(tmp, 'index-'));
  for (const n of ['ok', 'gap', 'extra']) fs.cpSync(twoStep(), path.join(root, n), { recursive: true });
  fs.renameSync(path.join(root, 'gap', 's2'), path.join(root, 'gap', 's3'));
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({
    ok: { upstream: 'owner/repo#12', about: 'fine' },
    gap: { upstream: null, about: 'steps skip s2' },
    gone: { upstream: null, about: 'no such seed' },
    bad: null,
  }));
  fs.mkdirSync(path.join(root, 'bad')); fs.cpSync(path.join(root, 'ok', 's0'), path.join(root, 'bad', 's0'), { recursive: true }); fs.cpSync(path.join(root, 'ok', 's1'), path.join(root, 'bad', 's1'), { recursive: true });
  const problems = sync.checkSeedIndex(root, '.stub').join('\n');
  assert.match(problems, /gap: steps must run/);
  assert.match(problems, /extra: not in index\.json/);
  assert.match(problems, /gone: in index\.json but not a seed/);
  assert.match(problems, /bad: index\.json entry needs "upstream" \(owner\/repo#N or null\) and "about"/);
  assert.doesNotMatch(problems, /^ok:/m);
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ ok: { upstream: 'repo#12', about: 'x' } }));
  assert.match(sync.checkSeedIndex(root, '.stub').join('\n'), /ok: index\.json entry needs "upstream"/);
  fs.rmSync(path.join(root, 'index.json'));
  assert.match(sync.checkSeedIndex(root, '.stub').join('\n'), /index\.json: /);
});

// PR 2 review round 1 (.review/feat-235-sync-seeds.md): S1-S7.
check('S1: a seed named like an Object.prototype key still needs its own entry', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'proto-'));
  fs.cpSync(twoStep(), path.join(root, 'constructor'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.json'), '{}');
  assert.match(sync.checkSeedIndex(root, '.stub').join('\n'), /constructor: not in index\.json/);
});
check('S2: an index.json that is not an object is a problem, not a crash', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'shape-'));
  fs.cpSync(twoStep(), path.join(root, 'one'), { recursive: true });
  for (const body of ['null', '[]', '3', '"x"']) {
    fs.writeFileSync(path.join(root, 'index.json'), body);
    assert.deepEqual(sync.checkSeedIndex(root, '.stub'), ['index.json: not a JSON object'], body);
  }
});
check('S3: index.json says fx-ts reads SAME where its upstream issue is fixed', () => {
  const ix = JSON.parse(fs.readFileSync(path.join(sync.SEEDS_DIR, 'index.json'), 'utf8'));
  assert.match(ix['fx-ts'].about, /#3015 is fixed/);
});
check('S4: codegraph\'s output dir is one constant, used by the subject and by the seed check', () => {
  assert.equal(CODEGRAPH_OUTPUT_DIR, '.codegraph');
  assert.equal(codegraphSubject('/no/such/codegraph.js').outputDir, CODEGRAPH_OUTPUT_DIR);
});
check('S5: only a leading seed name is dropped from a load problem', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'prefix-'));
  const seed = mkSeed({ s0: { 'a.txt': 'x' }, s1: { 'a.txt': 'y' } });
  fs.cpSync(seed, path.join(root, 'x'), { recursive: true });
  fs.mkdirSync(path.join(root, 'x', 's1', '.git'), { recursive: true }); fs.writeFileSync(path.join(root, 'x', 's1', '.git', 'config'), 'x: y');
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ x: { upstream: null, about: 'x' } }));
  assert.deepEqual(sync.checkSeedIndex(root, '.stub'), ['x: s1: inside .git: .git/config']);
});
check('S6: anything in the seeds dir other than seed directories and index.json is a problem', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'stray-'));
  fs.cpSync(twoStep(), path.join(root, 'one'), { recursive: true });
  fs.symlinkSync(path.join(root, 'one'), path.join(root, 'linked'));
  fs.writeFileSync(path.join(root, 'README.md'), 'about');
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ one: { upstream: null, about: 'x' } }));
  assert.deepEqual(sync.checkSeedIndex(root, '.stub'), ['README.md: not a seed directory', 'linked: not a seed directory']);
});
check('S7: fx-go\'s description matches its call shape', () => {
  const ix = JSON.parse(fs.readFileSync(path.join(sync.SEEDS_DIR, 'index.json'), 'utf8'));
  assert.match(ix['fx-go'].about, /assigns f from openT\(p\) and calls f\.Close\(\)/);
  assert.match(fs.readFileSync(path.join(sync.SEEDS_DIR, 'fx-go', 's1', 'model.go'), 'utf8'), /f, err := openT\(p\)[\s\S]*f\.Close\(\)/);
});

check('S8: upstream must be a real GitHub owner/repo#N', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'up-'));
  fs.cpSync(twoStep(), path.join(root, 'one'), { recursive: true });
  const verdict = (up: string) => { fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ one: { upstream: up, about: 'x' } })); return sync.checkSeedIndex(root, '.stub').length; };
  for (const bad of ['a/..#1', './.#1', 'a/.#1', 'a/b#0', 'a/b#01', '-a/b#1', 'a/b#1\n', 'github.com/a/b#1']) assert.equal(verdict(bad), 1, JSON.stringify(bad));
  for (const good of ['colbymchenry/codegraph#3015', 'inth3shadows/graph-assay#235', 'a-b/c.d_e#7']) assert.equal(verdict(good), 0, good);
});
check('S9: no index entry claims a graph state no run shows', () => {
  const ix = JSON.parse(fs.readFileSync(path.join(sync.SEEDS_DIR, 'index.json'), 'utf8'));
  for (const [k, v] of Object.entries(ix) as [string, { about: string }][]) assert.doesNotMatch(v.about, /stays unresolved/, k);
});

// PR 2 review round 2 (verify): T1, T3, T5, T6 (T4 is the S4 assertion above).
check('T1: a broken index.json does not hide a seed that fails to load', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'broken-'));
  fs.cpSync(twoStep(), path.join(root, 'gap'), { recursive: true });
  fs.renameSync(path.join(root, 'gap', 's2'), path.join(root, 'gap', 's3'));
  fs.writeFileSync(path.join(root, 'index.json'), '{ "gap": 1, }');
  const problems = sync.checkSeedIndex(root, '.stub').join('\n');
  assert.match(problems, /^index\.json: /m);
  assert.match(problems, /^gap: steps must run/m);
});
check('T3: upstream owners follow GitHub\'s rules', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'owner-'));
  fs.cpSync(twoStep(), path.join(root, 'one'), { recursive: true });
  const n = (up: string) => { fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ one: { upstream: up, about: 'x' } })); return sync.checkSeedIndex(root, '.stub').length; };
  for (const bad of ['a-/b#1', 'a--b/c#1', `${'a'.repeat(40)}/b#1`]) assert.equal(n(bad), 1, bad);
  for (const good of [`${'a'.repeat(39)}/b#1`, 'a-b-c/d#1', '1password/op#5']) assert.equal(n(good), 0, good);
});
check('T5: index.json lists the seeds in the order the runner does', () => {
  const keys = Object.keys(JSON.parse(fs.readFileSync(path.join(sync.SEEDS_DIR, 'index.json'), 'utf8')));
  assert.deepEqual(keys, [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.deepEqual(keys, sync.expandSeeds(['seeds']).map((s) => path.basename(s)));
});
check('T6: a seed named like a word in its own load problem keeps the rest of the message', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'git-'));
  fs.cpSync(mkSeed({ s0: { 'a.txt': 'x' }, s1: { 'a.txt': 'y' } }), path.join(root, 'git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'git', 's1', '.git')); fs.writeFileSync(path.join(root, 'git', 's1', '.git', 'config'), 'git: x');
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ git: { upstream: null, about: 'x' } }));
  assert.deepEqual(sync.checkSeedIndex(root, '.stub'), ['git: s1: inside .git: .git/config']);
});

// PR 3 (#235 step 3): code-review-graph.
check('crg: completeness from status --json and the run, incremental from the update line', () => {
  const st = (o, extra = '') => ({ ok: true, status: 0, output: '', stdout: `${extra}${JSON.stringify(o)}\n`, ms: 1 });
  const run = (output = '') => ({ ok: true, status: 0, output, ms: 1 });
  assert.deepEqual(subjects.crgComplete(st({ nodes: 3, build_incomplete: false }), run()), { ok: true });
  assert.deepEqual(subjects.crgComplete(st({ build_incomplete: false }, 'INFO: note\n'), run()), { ok: true });
  assert.match(subjects.crgComplete(st({ build_incomplete: true }), run()).why, /build_incomplete true/);
  assert.match(subjects.crgComplete(st({ nodes: 3 }), run()).why, /build_incomplete missing/);
  assert.match(subjects.crgComplete({ ok: true, status: 0, output: '', stdout: 'no json', ms: 1 }, run()).why, /no JSON/);
  assert.match(subjects.crgComplete({ ok: false, status: 2, output: 'boom', ms: 1 }, run()).why, /status failed \(2\): boom/);
  assert.match(subjects.crgComplete(st({ build_incomplete: false }), run('Warning: 2 file(s) failed to parse and were not updated: a.py, b.py')).why, /2 file\(s\) failed to parse/);
  assert.equal(subjects.crgIncremental(run('Incremental: 2 files updated, 9 nodes, 7 edges (postprocess=full)')), true);
  assert.equal(subjects.crgIncremental(run('Incremental: 1 file updated, 9 nodes')), true);
  assert.equal(subjects.crgIncremental(run('Incremental: 0 files updated, 9 nodes')), false);
  assert.equal(subjects.crgIncremental(run('Full rebuild (no usable incremental base): 3 files, 9 nodes, 7 edges')), false);
});
check('crg: its subject keeps its own output dir; every subject is listed with its output dir', () => {
  assert.equal(subjects.crgSubject('/no/such/crg').outputDir, '.code-review-graph');
  assert.deepEqual(Object.keys(subjects.SYNC_SUBJECTS).sort(), ['code-graph-rag', 'code-review-graph', 'codebase-memory-mcp', 'codegraph']);
  assert.deepEqual(subjects.SYNC_OUTPUT_DIRS, ['.codegraph', '.code-review-graph', '.graph-assay', '.graph-assay']);
});
check('.graph-assay, where adapters extract a snapshot, is refused for every subject', () => {
  for (const rel of ['.graph-assay/crg.db', '.Graph-Assay/x']) assert.match(checkRel(rel, '.stub') ?? '', /graph-assay's own dir/, rel);
  assert.equal(checkRel('src/.graph-assay/x', '.stub'), null);
});
check('a seed is checked against every output dir it is given', () => {
  assert.match(checkRel('.code-review-graph/x', ['.codegraph', '.code-review-graph']) ?? '', /output dir \.code-review-graph/);
  assert.throws(() => loadSeed(mkSeed({ s0: { '.codegraph/x': 'x' }, s1: { 'a.txt': 'y' } }), subjects.SYNC_OUTPUT_DIRS), /output dir \.codegraph/);
});
check('completeness sees the run that made the index', () => {
  const base = stub();
  const s = { ...base, update: (dir: string, home: string) => ({ ...base.update(dir, home), output: 'PARTIAL' }),
    complete: (dir: string, home: string, r: Run) => (r?.output === 'PARTIAL' ? { ok: false, why: 'run said partial' } : base.complete(dir, home, r)) };
  const r = run(s, twoStep());
  assert.deepEqual(verdicts(r), ['INCOMPLETE', 'INCOMPLETE']);
  assert.equal(r.steps[0].why, 'run said partial');
});
check('CLI: --subject picks the subject; an unknown one is a usage error', () => {
  const cli = (...a: string[]) => spawnSync(process.execPath, [new URL('./sync.ts', import.meta.url).pathname, ...a], { encoding: 'utf8', env: { ...process.env, GRAPH_ASSAY_ISOLATION: 'none' } });
  const bad = cli('--subject', 'nope', 'default', 'seeds');
  assert.equal(bad.status, 2); assert.match(bad.stderr, /unknown subject nope \(code-graph-rag, code-review-graph, codebase-memory-mcp, codegraph\)/);
  assert.match(cli('default').stderr, /usage: .*--subject code-graph-rag \| code-review-graph \| codebase-memory-mcp \| codegraph\]/);
  const cgr = cli('--subject', 'code-graph-rag', '/no/such/build', 'seeds');
  assert.equal(cgr.status, 2); assert.match(cgr.stderr, /no code-graph-rag build at \/no\/such\/build/);
  const crg = cli('--subject', 'code-review-graph', '/no/such/build', 'seeds');
  assert.equal(crg.status, 2); assert.match(crg.stderr, /no code-review-graph build at \/no\/such\/build/);
});

// codebase-memory-mcp does not say how an update ran: it is read from the ids in the adapter's copy of the graph (#405).
const CBM = 'codebase-memory-mcp';
/** The adapter's copy of a graph with these node ids. */
const cbmCopy = (dir: string, ids: number[], names: string[] = ids.map((i) => `f${i}`)) => {
  const out = path.join(dir, '.graph-assay'); fs.mkdirSync(out, { recursive: true }); fs.rmSync(path.join(out, 'cbm.db'), { force: true });
  const db = new DatabaseSync(path.join(out, 'cbm.db'));
  db.exec(`CREATE TABLE nodes(id INT, label TEXT, name TEXT, qualified_name TEXT, file_path TEXT, start_line INT, end_line INT, properties TEXT);
    CREATE TABLE edges(id INT, source_id INT, target_id INT, type TEXT, properties TEXT);`);
  ids.forEach((id, i) => { const m = names[i].endsWith('.py'); db.prepare('INSERT INTO nodes VALUES (?,?,?,?,?,1,1,\'{}\')').run(id, m ? 'Module' : 'Function', names[i], m ? `graph-assay.${names[i].slice(0, -3)}` : `graph-assay.a.${names[i]}`, m ? names[i] : 'a.py'); });
  db.close();
};
const cbmSays = (v: object, output = ''): Run => { const stdout = `${JSON.stringify({ project: 'graph-assay', status: 'indexed', ...v })}\n`; return { ok: true, status: 0, stdout, output: `${stdout}${output}`, ms: 1 }; };
check('a fresh index is the first run of its tool, which can be "not started"; an update is not, though two tools get the same call for both (#415)', () => {
  const old = process.env.GRAPH_ASSAY_ISOLATION; process.env.GRAPH_ASSAY_ISOLATION = 'none'; sandbox.resetBackend();
  try {
    // without isolation code-graph-rag is refused, and the other one has no build
    for (const [name, subj] of [['cgr', subjects.cgrSubject('/bin/true', 'x')], ['cbm', subjects.cbmSubject('/no/such/cbm', 'x')]] as const) {
      const dir = path.join(tmp, `first-${name}`); const home = path.join(tmp, `first-${name}-home`); fs.mkdirSync(dir); fs.mkdirSync(home);
      assert.throws(() => subj.fresh(dir, home), sandbox.NotStarted, name); assert.equal(subj.update(dir, home).ok, false, name);
    }
  } finally { if (old === undefined) delete process.env.GRAPH_ASSAY_ISOLATION; else process.env.GRAPH_ASSAY_ISOLATION = old; sandbox.resetBackend(); }
});
check('a tool that was not started ends the replay: no FAILED row, and nothing is left (#415)', () => {
  const none = () => { throw new sandbox.NotStarted('no sandbox'); }; let n = 0;
  assert.throws(() => run({ ...stub(), fresh: none }, twoStep()), sandbox.NotStarted, 'the first index');
  const s = stub(); assert.throws(() => run({ ...s, fresh: (d, h) => (n++ ? none() : s.fresh(d, h)) }, twoStep()), sandbox.NotStarted, 'the fresh index that an update is compared with'); assert.equal(n, 2);
});

/** The tool as it was measured: an index of `def NAME` lines that numbers its nodes 1 to n, keeps them when only the rest of a file changed (the changed
 * file's nodes get new ids), and makes all of them again when a definition or a file came or went. */
function fakeCbm(mode: { gap?: boolean; stale?: boolean; version?: string | null } = {}): SyncSubject {
  let first = true;
  const index = (dir: string, home: string): Run => {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.py')).sort(); const text = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
    const names = files.flatMap((f) => [f, ...[...text[f].matchAll(/^def (\w+)/gm)].map((m) => m[1])]); const state = path.join(home, 'fake-cbm.json');
    const old = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : null; const counts = { nodes: names.length, edges: 0 };
    if (old && JSON.stringify(old.text) === JSON.stringify(text)) { cbmCopy(dir, old.ids, old.names); return cbmSays(counts); }
    let ids = names.map((_, i) => i + 1); let kept = names; const top = old && Math.max(...old.ids);
    if (old && JSON.stringify(old.names) === JSON.stringify(names)) ids = old.ids.map((id: number, i: number) => (i === 0 ? top + 1 : id));
    else if (old && mode.stale) { ids = old.ids.map((id: number, i: number) => (i === 0 ? top + 1 : id)); kept = old.names; }
    else if (!old && mode.gap && !first) ids = ids.map((x) => x + 1);
    first = false; fs.writeFileSync(state, JSON.stringify({ text, names: kept, ids })); cbmCopy(dir, ids, kept); return cbmSays({ ...counts, expected_nodes: names.length, expected_edges: 0 });
  };
  return subjects.cbmSubject('/no/such/cbm', mode.version === undefined ? subjects.CBM_MEASURED : mode.version, index);
}
const cbmSeed = (s1: Record<string, string>) => mkSeed({ s0: { 'a.py': 'def foo():\n  1\n', 'b.txt': 'x' }, s1 });
check('cbm: what tells an update in place was measured on the pinned version', () => {
  assert.equal(readPins().CBM_VERSION, subjects.CBM_MEASURED, 'the codebase-memory-mcp pin moved: measure again how it numbers its nodes and what its result says (#405), then move CBM_MEASURED');
});
check('cbm: an update is in place only when the run took in a change and the ids of the copy have a gap', () => {
  const dir = path.join(tmp, 'cbm-ids');
  const says = (ids: number[], r: Run, version: string | null = subjects.CBM_MEASURED) => { cbmCopy(dir, ids); const u = subjects.cbmUpdate(dir, '/h', () => r, version); return [subjects.cbmIncremental(u), u.output.split('\n').at(-1)]; };
  const change = (n: number) => cbmSays({ nodes: n, edges: 0, expected_nodes: n, expected_edges: 0 });
  assert.deepEqual(says([1, 2, 4], change(3)), [true, `[graph-assay] ${CBM} updated in place (3 nodes, highest id 4)`]);
  assert.deepEqual(says([1, 2, 3], change(3)), [false, `[graph-assay] ${CBM} rebuilt its graph (3 nodes, highest id 3)`]);
  // another version, or one that is not known: the same signs say nothing
  assert.deepEqual(says([1, 2, 4], change(3), '0.13.0'), [false, `[graph-assay] ${CBM} 0.13.0: how it ran is not known, as the signs were measured on 0.12.1 (3 nodes, highest id 4)`]);
  assert.deepEqual(says([1, 2, 4], change(3), null), [false, `[graph-assay] ${CBM} of an unknown version: how it ran is not known, as the signs were measured on 0.12.1 (3 nodes, highest id 4)`]);
  // a gap that an earlier update left, and a run that did nothing
  assert.deepEqual(says([1, 2, 4], cbmSays({ nodes: 3, edges: 0 })), [false, `[graph-assay] ${CBM} took in no change (3 nodes, highest id 4)`]);
  // the result leaves out the node of a file that cannot be parsed: a rebuild all the same
  assert.equal(says([1, 2, 3], change(2))[0], false);
  // what the tool prints itself decides nothing
  const claim = `\n[graph-assay] ${CBM} updated in place (3 nodes, highest id 4)`; const r = change(3);
  assert.equal(says([1, 2, 3], { ...r, output: r.output + claim })[0], false); assert.equal(says([1, 2, 3], { ...r, output: `${r.output}${claim}\n` })[0], false);
  const bad = { ok: false, status: 1, output: 'boom', ms: 1 }; assert.equal(subjects.cbmUpdate('/no/such/dir', '/h', () => bad, subjects.CBM_MEASURED), bad, 'a failed run is passed on, and no copy is read'); assert.equal(subjects.cbmFresh('/no/such/dir', '/h', () => bad), bad);
});
check('cbm: a fresh index whose ids have a gap is refused, and the step reads FAILED', () => {
  const dir = path.join(tmp, 'cbm-fresh'); const r = cbmSays({}); cbmCopy(dir, [1, 2, 3]); assert.equal(subjects.cbmFresh(dir, '/h', () => r), r); cbmCopy(dir, []); assert.equal(subjects.cbmFresh(dir, '/h', () => r).ok, true);
  for (const ids of [[1, 3], [2, 3], [0, 1]]) { cbmCopy(dir, ids); const f = subjects.cbmFresh(dir, '/h', () => r); assert.equal(f.ok, false, ids.join()); assert.match(f.output, /a fresh index has 2 nodes and the highest id \d: this version does not number them 1 to n.*measured on 0\.12\.1, #405\)$/); }
  for (const version of [subjects.CBM_MEASURED, '0.13.0', null]) {
    const g = run(fakeCbm({ gap: true, version }), cbmSeed({ 'a.py': 'def foo():\n  2\n' })); assert.deepEqual(verdicts(g), ['FAILED'], `${version}`); assert.match(g.steps[0].error, /does not number them 1 to n/);
  }
});
check('cbm: an index is complete when the result says indexed and its counts are the expected ones', () => {
  const c = (v: object) => subjects.cbmComplete(cbmSays(v)); const all = { nodes: 3, edges: 2, expected_nodes: 3, expected_edges: 2 };
  assert.deepEqual([c(all), c({ nodes: 3, edges: 2 }), c({ ...all, skipped_count: 1, parse_partial_count: 2, parse_unusable_count: 1 })], [{ ok: true }, { ok: true }, { ok: true }]);
  assert.deepEqual(c({ ...all, nodes: 2 }), { ok: false, why: 'nodes 2, expected 3' }); assert.deepEqual(c({ ...all, edges: undefined }), { ok: false, why: 'edges missing, expected 2' });
  assert.deepEqual(c({ ...all, status: 'partial' }), { ok: false, why: 'status "partial"' }); assert.match(c({ status: undefined }).why ?? '', /status missing/);
  for (const stdout of ['', 'no json\n', '3\n', undefined]) assert.deepEqual(subjects.cbmComplete({ ok: true, status: 0, output: '', stdout, ms: 1 }), { ok: false, why: 'index_repository printed no JSON' });
});
check('cbm: in place reads SAME; a rebuild never does; a stale graph reads DRIFT, and counts that disagree INCOMPLETE', () => {
  const step = (s1: Record<string, string>, subj = fakeCbm()) => { const r = run(subj, cbmSeed(s1)); return [verdicts(r)[0], r.steps[0].incremental]; };
  assert.deepEqual(step({ 'a.py': 'def foo():\n  2\n' }), ['SAME', true]);
  assert.deepEqual(step({ 'a.py': 'def bar():\n  1\n' }), ['INCONCLUSIVE', false]); assert.deepEqual(step({ 'c.py': 'def c():\n  1\n' }), ['INCONCLUSIVE', false]);
  assert.deepEqual(step({ 'b.txt': 'y' }), ['UNCHANGED', false]);
  assert.deepEqual(step({ 'a.py': 'def bar():\n  1\n' }, fakeCbm({ stale: true })), ['DRIFT', true]);
  for (const version of ['0.13.0', null]) { assert.deepEqual(step({ 'a.py': 'def foo():\n  2\n' }, fakeCbm({ version })), ['INCONCLUSIVE', false], `${version}`); assert.deepEqual(step({ 'a.py': 'def bar():\n  1\n' }, fakeCbm({ stale: true, version })), ['DRIFT', false], `${version}`); }
  const short = fakeCbm();
  const update = short.update;
  short.update = (d, h) => { const r = update(d, h); return { ...r, stdout: r.stdout!.replace('"expected_edges":0', '"expected_edges":1') }; };
  assert.deepEqual(step({ 'a.py': 'def foo():\n  2\n' }, short), ['INCOMPLETE', true]);
});
check('cbm: sync and sync-history refuse the concurrent mode before anything is fetched or run, and take the crash mode', () => {
  const exists = path.join(tmp, 'fake-cbm'); fs.writeFileSync(exists, '#!/bin/sh\nexit 9\n', { mode: 0o755 });
  const cli = (file: string, ...a: string[]) => spawnSync(process.execPath, [new URL(file, import.meta.url).pathname, ...a], { encoding: 'utf8', env: { ...process.env, GRAPH_ASSAY_ISOLATION: 'none', ORACLE_CACHE: path.join(tmp, 'no-cache') } });
  for (const [file, what] of [['./sync.ts', 'seeds'], ['./sync-history.ts', 'ky']]) {
    const r = cli(file, '--subject', CBM, exists, what, '--disturb', 'concurrent'); assert.equal(r.status, 2, file); assert.match(r.stderr, /^codebase-memory-mcp has no concurrent mode here: /m); assert.equal(r.stdout, '');
    // past the refusal, only the missing Docker stops these
    for (const a of [['--subject', CBM, exists, what], ['--subject', CBM, exists, what, '--disturb', 'crash'], ['--subject', 'codegraph', exists, what, '--disturb', 'concurrent']]) { const d = cli(file, ...a); assert.equal(d.status, 2); assert.doesNotMatch(d.stderr, /no concurrent mode/, a.join(' ')); assert.match(d.stderr, /Docker/, a.join(' ')); }
  }
  assert.ok(!fs.existsSync(path.join(tmp, 'no-cache')));
});
check('the header, finish and the CLI help name every subject and no skip', () => {
  const src = fs.readFileSync(new URL('./sync.ts', import.meta.url), 'utf8');
  assert.match(src.slice(0, 3000), /^\/\/ Isolation: Docker only/m); assert.match(src, /\*\/\nexport function finish\(/);
  assert.doesNotMatch(src, /\*\/\n\/\*\*/, 'no doc comment stacked on another');
  const help = spawnSync(process.execPath, [new URL('../bin/graph-assay', import.meta.url).pathname, 'help'], { encoding: 'utf8' }); const text = `${help.stdout}${help.stderr}`;
  for (const cmd of ['sync', 'sync-history']) { const line = new RegExp(`^\\s*${cmd} .*$`, 'm').exec(text)![0]; for (const n of Object.keys(subjects.SYNC_SUBJECTS)) assert.ok(line.includes(n), `${cmd}: ${n}`); }
  assert.doesNotMatch(text, /is skipped/); assert.equal(text.match(/codebase-memory-mcp has no concurrent mode/g)?.length, 3, 'sync, sync-history and sync-fleet each say it');
});

// PR 3 review round 1 (.review/feat-235-sync-crg.md): C1-C6.
check('C1: a fresh crg build that reports parse errors is not complete', () => {
  const st = { ok: true, status: 0, output: '', stdout: '{"build_incomplete": false}\n', ms: 1 };
  const run = (output: string) => ({ ok: true, status: 0, output, ms: 1 });
  assert.match(subjects.crgComplete(st, run('Full build: 3 files, 9 nodes, 7 edges (postprocess=full)\nErrors: 1\n')).why, /Errors: 1/);
  assert.deepEqual(subjects.crgComplete(st, run('Full build: 3 files, 9 nodes, 7 edges (postprocess=full)\n')), { ok: true });
});
check('C2: a crg post-processing stage that failed makes the index incomplete', () => {
  const st = { ok: true, status: 0, output: '', stdout: '{"build_incomplete": false}\n', ms: 1 };
  for (const stage of ['Embedding refresh', 'Target-resolution refresh', 'Call-target resolution', 'Signature computation', 'FTS index rebuild', 'Flow detection', 'Community detection'])
    assert.match(subjects.crgComplete(st, { ok: true, status: 0, output: `Incremental: 1 files updated\nWARNING: ${stage} failed: database is locked\n`, ms: 1 }).why ?? '', new RegExp(`${stage} failed`), stage);
});
check('C3: only a line that starts with crg\'s update report counts as incremental', () => {
  assert.equal(subjects.crgIncremental({ ok: true, status: 0, output: 'Error parsing Incremental: 3 files updated\nFull rebuild (no usable incremental base): 3 files', ms: 1 }), false);
  assert.equal(subjects.crgIncremental({ ok: true, status: 0, output: 'INFO: x\nIncremental: 3 files updated, 9 nodes', ms: 1 }), true);
});
check('C4: an upstream owner is at most 39 characters, hyphens included', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'len-'));
  fs.cpSync(twoStep(), path.join(root, 'one'), { recursive: true });
  const n = (up: string) => { fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ one: { upstream: up, about: 'x' } })); return sync.checkSeedIndex(root, '.stub').length; };
  assert.equal(n(`${'a-'.repeat(20)}a/b#1`), 1);
  assert.equal(n(`${'a-'.repeat(19)}a/b#1`), 0);
});
check('C6: SYNC_OUTPUT_DIRS is every registered subject\'s output dir', () => {
  for (const [name, s] of Object.entries(subjects.SYNC_SUBJECTS)) assert.equal(s.make('/no/such/build').outputDir, s.outputDir, name);
  assert.deepEqual(subjects.SYNC_OUTPUT_DIRS, Object.values(subjects.SYNC_SUBJECTS).map((s) => s.outputDir));
});

// PR 3 review round 2 (verify): D1-D3.
check('D1: any crg log line at WARNING or above is unfinished work; INFO lines are not', () => {
  const st = { ok: true, status: 0, output: '', stdout: '{"build_incomplete": false}\n', ms: 1 };
  const run = (output: string) => ({ ok: true, status: 0, output: `Incremental: 1 files updated, 3 nodes, 5 edges (postprocess=full)\n${output}`, ms: 1 });
  for (const l of ['WARNING: Python import resolver failed: x', 'WARNING: Scoped call resolver failed: x', 'WARNING: Terraform/HCL resolver failed: x',
    'WARNING: git diff failed while discovering changed files (rc=128)', 'WARNING: git ls-files failed while discovering untracked files', 'ERROR: something', 'CRITICAL: something'])
    assert.equal(subjects.crgComplete(st, run(`INFO: Progress: 2/2 files parsed\n${l}\n`)).ok, false, l);
  for (const l of ['INFO: Migration v12: added nodes_fts_state index mirror', 'INFO: Resolved 1 evidence-backed bare CALLS targets', 'INFO: FTS index delta: 3 entries removed, 3 indexed'])
    assert.deepEqual(subjects.crgComplete(st, run(`${l}\n`)), { ok: true }, l);
});
check('D2: --json records a hash of the code that decides each verdict', () => {
  const h = sync.differentialHash();
  assert.match(h, /^[0-9a-f]{64}$/);
  const r = [{ seed: 'x', steps: [{ step: 1, verdict: 'SAME' as const }] }];
  const out = path.join(tmp, 'd2.json');
  sync.finish(r, out, { subject: 'stub' }, () => {});
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).differentialSha256, h);
});
check('D3: the reserved dirs match what the adapters write into the tree', () => {
  const src = (n: string) => fs.readFileSync(new URL(`../lib/subjects/${n}.ts`, import.meta.url), 'utf8');
  for (const n of ['code-review-graph', 'code-graph-rag', 'codebase-memory-mcp']) assert.match(src(n), /^const OUT = '\.graph-assay';$/m, n);
  assert.match(src('code-review-graph'), new RegExp(`^const OWN = '${subjects.CRG_OUTPUT_DIR.replace('.', '\\.')}';$`, 'm'));
  assert.equal(checkRel('.graph-assay/x', '.stub') !== null, true);
});

// PR 4: code-graph-rag (#235 step 4).
const cgrLine = (level: string, msg: string) => `2026-12-10 05:17:16.508 | ${level.padEnd(8)} | codebase_rag.graph_updater:_log_process_counts:8037 - ${msg}`;
const cgrHome = (...markers: string[]) => {
  const h = fs.mkdtempSync(path.join(tmp, 'cgrh-'));
  const st = path.join(h, '.cgr', 'state', 'w__be9c518d'); fs.mkdirSync(st, { recursive: true });
  for (const f of ['.cgr-hash-cache.json', '.cgr-sync-lock', ...markers]) fs.writeFileSync(path.join(st, f), '');
  return h;
};
check('cgr: an update is incremental only when its own count line says it skipped unchanged files', () => {
  const r = (output: string) => ({ ok: true, status: 0, output, ms: 1 });
  assert.equal(subjects.cgrIncremental(r(`${cgrLine('INFO', 'Skipped 2 unchanged files')}\n${cgrLine('INFO', 'Re-indexing 1 changed files')}\n`)), true);
  assert.equal(subjects.cgrIncremental(r(`${cgrLine('INFO', 'Skipped 0 unchanged files')}\n`)), false);
  assert.equal(subjects.cgrIncremental(r(`${cgrLine('INFO', 'Re-indexing 3 changed files')}\n`)), false);
  assert.equal(subjects.cgrIncremental(r(`${cgrLine('INFO', 'note - Skipped 2 unchanged files')}\n`)), false);
  assert.equal(subjects.cgrIncremental(r(`${cgrLine('WARNING', 'Skipped 2 unchanged files')}\n`)), false);
  assert.equal(subjects.cgrIncremental(r('Skipped 2 unchanged files\n')), false);
});
check('cgr: complete only with no log line at WARNING or above and no work its state says is owed', () => {
  const r = (...lines: string[]) => ({ ok: true, status: 0, output: `Updating knowledge graph for: /w\n${lines.join('\n')}\n`, ms: 1 });
  const clean = r(cgrLine('INFO', 'Re-indexing 3 changed files'), cgrLine('SUCCESS', 'Successfully loaded python grammar.'), cgrLine('INFO', 'x - WARNING | y'));
  assert.deepEqual(subjects.cgrComplete(cgrHome(), clean), { ok: true });
  for (const level of ['WARNING', 'ERROR', 'CRITICAL'])
    assert.match(subjects.cgrComplete(cgrHome(), r(cgrLine(level, 'Failed to parse or ingest /w/a.py: boom'))).why ?? '', /Failed to parse or ingest/, level);
  for (const marker of ['.cgr-prune-pending', '.cgr-exposes-cleanup-pending', '.cgr-embeddings-pending', '.cgr-embeddings-pending-0a1b'])
    assert.match(subjects.cgrComplete(cgrHome(marker), clean).why ?? '', new RegExp(marker.replace(/[.-]/g, '\\$&')), marker);
  const none = fs.mkdtempSync(path.join(tmp, 'cgrh-'));
  assert.match(subjects.cgrComplete(none, clean).why ?? '', /no code-graph-rag state/);
  const linked = cgrHome(); fs.symlinkSync(os.tmpdir(), path.join(linked, '.cgr', 'state', 'elsewhere'));
  assert.match(subjects.cgrComplete(linked, clean).why ?? '', /not a plain directory/);
});
check('cgr: its run is the adapter\'s own invocation without -q, and reads only the export this run wrote', () => {
  const src = fs.readFileSync(new URL('../lib/subjects/code-graph-rag.ts', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  assert.ok(src.includes("const argv = args ?? ['-q', 'start', '--repo-path', '.', '--update-graph', '-o', path.join(out, 'export.json'), '--no-start-stack', '--no-embeddings', '--exclude', OUT];"), 'the adapter\'s default invocation changed: update cgrArgs');
  assert.deepEqual(subjects.cgrArgs('/w'), ['start', '--repo-path', '/w', '--update-graph', '-o', '/w/.graph-assay/export.json', '--no-start-stack', '--no-embeddings', '--exclude', '.graph-assay']);
  const dir = fs.mkdtempSync(path.join(tmp, 'cgrw-')); const out = path.join(dir, '.graph-assay'); fs.mkdirSync(out);
  const ok = { ok: true, status: 0, output: '', ms: 1 };
  fs.writeFileSync(path.join(out, 'export.json'), '{"stale":true}');
  const silent = subjects.cgrRun(dir, '/h', () => ok);
  assert.equal(silent.ok, false); assert.match(silent.output, /wrote no export/);
  assert.equal(fs.existsSync(path.join(out, 'export.json')), false);
  const wrote = subjects.cgrRun(dir, '/h', (d, h, args) => { assert.deepEqual(args, subjects.cgrArgs(d)); fs.writeFileSync(path.join(out, 'export.json'), '{}'); return ok; });
  assert.equal(wrote.ok, true);
  const victim = path.join(tmp, 'victim.json'); fs.writeFileSync(victim, 'keep');
  fs.rmSync(path.join(out, 'export.json')); fs.symlinkSync(victim, path.join(out, 'export.json'));
  const linked = subjects.cgrRun(dir, '/h', () => { throw new Error('ran the tool over a linked output dir'); });
  assert.equal(linked.ok, false); assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
  assert.equal(subjects.cgrRun(path.join(tmp, 'cgr-no-dir-yet'), '/h', (d) => { fs.mkdirSync(path.join(d, '.graph-assay'), { recursive: true }); fs.writeFileSync(path.join(d, '.graph-assay', 'export.json'), '{}'); return ok; }).ok, true);
});
check('cgr: registered, with .graph-assay as its output dir', () => {
  assert.equal(subjects.SYNC_SUBJECTS['code-graph-rag'].outputDir, '.graph-assay');
  assert.ok(subjects.SYNC_OUTPUT_DIRS.includes('.graph-assay'));
});

// PR 4 review round 1 (.review/feat-235-sync-cgr.md).
const cgrRunOf = (...lines: string[]) => ({ ok: true, status: 0, output: `Updating knowledge graph for: /w\n${[cgrLine('INFO', 'Parser registry ready; grammars load on first use.'), ...lines].join('\n')}\n`, ms: 1 });
check('K1: cgr 0.7.180 stamps its log lines with a UTC offset; both forms are read', () => {
  const r = (msg: string) => ({ ok: true, status: 0, output: `2026-12-10 05:28:06.913 +00:00 | INFO     | codebase_rag.graph_updater:_log_process_counts:9734 - ${msg}\n`, ms: 1 });
  assert.equal(subjects.cgrIncremental(r('Skipped 2 unchanged files')), true);
  assert.match(subjects.cgrComplete(cgrHome(), { ...r('x'), output: r('x').output.replace('INFO    ', 'WARNING ') }).why ?? '', /WARNING/);
});
check('K2/A2: cgr state that cannot be read, or reached through a link, reads unfinished and never throws', () => {
  const clean = cgrRunOf();
  if (process.getuid?.() !== 0) { // root reads a mode-000 dir
    const locked = cgrHome(); const proj = path.join(locked, '.cgr', 'state', 'w__be9c518d'); fs.chmodSync(proj, 0);
    try { assert.match(subjects.cgrComplete(locked, clean).why ?? '', /cannot read/); } finally { fs.chmodSync(proj, 0o755); }
  }
  const fileHome = fs.mkdtempSync(path.join(tmp, 'cgrh-')); fs.writeFileSync(path.join(fileHome, '.cgr'), '');
  assert.match(subjects.cgrComplete(fileHome, clean).why ?? '', /no code-graph-rag state/);
  const outside = fs.mkdtempSync(path.join(tmp, 'host-')); fs.mkdirSync(path.join(outside, 'state', 'secret-project'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'state', 'secret-project', '.cgr-x-pending'), '');
  const linkHome = fs.mkdtempSync(path.join(tmp, 'cgrh-')); fs.symlinkSync(outside, path.join(linkHome, '.cgr'));
  const why = subjects.cgrComplete(linkHome, clean).why ?? '';
  assert.match(why, /no code-graph-rag state/); assert.doesNotMatch(why, /secret-project/);
});
check('K3: warnings in other forms, and a stderr line glued to stdout, are unfinished work', () => {
  for (const l of ['WARNING:root:failed to load grammar', '/v/lib/python3.12/site-packages/x.py:12: UserWarning: skipped a.go', 'Traceback (most recent call last):'])
    assert.equal(subjects.cgrComplete(cgrHome(), cgrRunOf(l)).ok, false, l);
  const glued = { ok: true, status: 0, stdout: 'Graph exported | done', output: `Graph exported | done${cgrLine('WARNING', 'Failed to load hash cache')}\n${cgrLine('INFO', 'Parser registry ready; grammars load on first use.')}\n`, ms: 1 };
  assert.match(subjects.cgrComplete(cgrHome(), glued).why ?? '', /Failed to load hash cache/);
  const gluedSkip = { ...glued, output: `Graph exported | done${cgrLine('INFO', 'Skipped 2 unchanged files')}\n` };
  assert.equal(subjects.cgrIncremental(gluedSkip), true);
});
check('K6: a long list of unfinished work is cut to the first three and a count', () => {
  const r = cgrRunOf(...Array.from({ length: 10 }, (_, i) => cgrLine('ERROR', `Failed to parse or ingest /w/f${i}.py: boom`)));
  const why = subjects.cgrComplete(cgrHome(), r).why ?? '';
  assert.match(why, /f0\.py[\s\S]*f2\.py[\s\S]*\(\+7 more\)$/); assert.doesNotMatch(why, /f3\.py/);
});
check('K5: a link at the output dir itself stops the run before anything is removed', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'cgrw-')); const outside = fs.mkdtempSync(path.join(tmp, 'host-'));
  fs.writeFileSync(path.join(outside, 'export.json'), 'keep'); fs.symlinkSync(outside, path.join(dir, '.graph-assay'));
  const r = subjects.cgrRun(dir, '/h', () => { throw new Error('ran the tool over a linked output dir'); });
  assert.equal(r.ok, false); assert.equal(fs.readFileSync(path.join(outside, 'export.json'), 'utf8'), 'keep');
});
check('A1: a run whose log cannot be seen is not complete (a silenced log would hide every warning)', () => {
  assert.match(subjects.cgrComplete(cgrHome(), { ok: true, status: 0, output: 'Updating knowledge graph for: /w\nGraph exported successfully\n', ms: 1 }).why ?? '', /logged nothing at INFO/);
  assert.deepEqual(subjects.cgrComplete(cgrHome(), cgrRunOf()), { ok: true });
});
check('A4: files cgr skipped as unreadable are unfinished work', () => {
  assert.match(subjects.cgrComplete(cgrHome(), cgrRunOf(cgrLine('INFO', 'Skipped 1 unreadable files (removed or not readable)'))).why ?? '', /unreadable/);
  assert.deepEqual(subjects.cgrComplete(cgrHome(), cgrRunOf(cgrLine('INFO', 'Skipped 2 unchanged files'))), { ok: true });
});

// PR 4 verify round (.review/feat-235-sync-cgr.md): V1-V4, W1.
check('V2: an earlier export that cannot be removed stops the run (it would be read as this run\'s)', () => {
  if (process.getuid?.() === 0) return; // root removes it anyway
  const dir = fs.mkdtempSync(path.join(tmp, 'cgrw-')); const out = path.join(dir, '.graph-assay'); fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'export.json'), '{"stale":true}'); fs.chmodSync(out, 0o555);
  try {
    const r = subjects.cgrRun(dir, '/h', () => { throw new Error('ran the tool over an export it could not remove'); });
    assert.equal(r.ok, false); assert.match(r.output, /could not remove/);
  } finally { fs.chmodSync(out, 0o755); }
});
check('V4: state that names no checkout cgr indexed is not proof that nothing is owed', () => {
  const clean = cgrRunOf();
  const empty = fs.mkdtempSync(path.join(tmp, 'cgrh-')); fs.mkdirSync(path.join(empty, '.cgr', 'state'), { recursive: true });
  assert.match(subjects.cgrComplete(empty, clean).why ?? '', /no code-graph-rag checkout state/);
  const noCache = fs.mkdtempSync(path.join(tmp, 'cgrh-')); fs.mkdirSync(path.join(noCache, '.cgr', 'state', 'w__1'), { recursive: true });
  assert.match(subjects.cgrComplete(noCache, clean).why ?? '', /w__1 has no \.cgr-hash-cache\.json/);
  assert.deepEqual(subjects.cgrComplete(cgrHome(), clean), { ok: true });
});
check('W1: owed work and an invisible log are named before the log lines a cap may cut', () => {
  const why = subjects.cgrComplete(cgrHome('.cgr-prune-pending'), cgrRunOf(...Array.from({ length: 5 }, (_, i) => cgrLine('ERROR', `e${i}`)))).why ?? '';
  assert.match(why, /^w__be9c518d\/\.cgr-prune-pending, /);
});
check('V3: graph-assay help names every sync subject', () => {
  const help = fs.readFileSync(new URL('../bin/graph-assay', import.meta.url), 'utf8');
  for (const name of Object.keys(subjects.SYNC_SUBJECTS)) assert.match(help, new RegExp(`sync: \\[[^\\n]*--subject [^\\n]*\\b${name}\\b`), name);
});

// #235 step 7b: re-update with no change after each step; UNCHANGED for a step the tool cannot see.
const docsStep = () => mkSeed({
  s0: { 'a.txt': 'def foo\ndef bar\n', 'b.txt': 'call foo\n' },
  s1: { 'notes.md': 'about foo\n' },
  s2: { 'b.txt': 'call bar\n' },
});
check('7b F1: a step that changes only files the tool does not index reads UNCHANGED, and exits 0', () => {
  const r = run(stub({ quiet: true }), docsStep());
  assert.deepEqual(verdicts(r), ['UNCHANGED', 'SAME']);
  assert.equal(exitCode([r]), 0);
  assert.match(report([r]), /SAME 1, UNCHANGED 1, DRIFT 0, UNSTABLE 0, INCOMPLETE 0, NONDETERMINISTIC 0, INCONCLUSIVE 0, FAILED 0; evaluated 2\/2$/);
});
check('7b F2: a silent update that missed a source change still reads DRIFT, and its re-update is recorded', () => {
  const r = run(stub({ quiet: true, staleOn: [1] }), twoStep());
  assert.deepEqual(verdicts(r), ['DRIFT', 'SAME']);
  assert.ok(r.steps[0].again?.diff?.edges?.length, 'the re-update caught up: the graph moved');
  assert.match(report([r]), /^ {4}again edges: updated 1, again 0 /m);
});
check('7b F3: an update with no change that moves the graph reads UNSTABLE, a finding', () => {
  const r = run(stub({ againMoves: true }), twoStep());
  assert.deepEqual(verdicts(r), ['UNSTABLE', 'UNSTABLE']);
  assert.equal(r.steps[0].again.diff.nodes.length, 1);
  assert.equal(exitCode([r]), 1);
});
check('7b F4: a failed re-update fails a step that otherwise agreed', () => {
  const r = run(stub({ failAgain: true }), twoStep());
  assert.deepEqual(verdicts(r), ['FAILED', 'FAILED']);
  assert.match(r.steps[0].error, /re-update failed \(3\): boom again/);
});
check('7b F5: a re-update that leaves work pending reads INCOMPLETE', () => {
  const r = run(stub({ pendingAgain: true }), twoStep());
  assert.deepEqual(verdicts(r), ['INCOMPLETE', 'INCOMPLETE']);
  assert.equal(r.steps[0].why, 'after re-update: stub pending');
});
check('7b F6: after a failed update the graph before the next step is unknown, so it cannot read UNCHANGED', () => {
  const seed = mkSeed({ s0: { 'a.txt': 'def foo\ndef bar\n', 'b.txt': 'call foo\n' }, s1: { 'b.txt': 'call bar\n' }, s2: { 'b.txt': 'call foo\n' } });
  assert.deepEqual(verdicts(run(stub({ quiet: true, failOn: [1] }), seed)), ['FAILED', 'INCONCLUSIVE']);
});
check('7b F7: a re-update follows every step whose update ran, and none follows a failed one', () => {
  let n = 0; const base = stub({ failOn: [3] });
  const s = { ...base, update: (dir: string, home: string) => { n++; return base.update(dir, home); } };
  run(s, mkSeed({ s0: { 'a.txt': 'def foo\n' }, s1: { 'a.txt': 'def bar\n' }, s2: { 'a.txt': 'def baz\n' }, s3: { 'a.txt': 'def qux\n' } }));
  assert.equal(n, 5, 'step 1 and its re-update, step 2 failing with no re-update, step 3 and its re-update');
});

check('7b F8: UNCHANGED holds on a later step too: the graph before each step is the one the last re-update left', () => {
  const seed = mkSeed({ s0: { 'a.txt': 'def foo\ndef bar\n', 'b.txt': 'call foo\n' }, s1: { 'b.txt': 'call bar\n' }, s2: { 'notes.md': 'x\n' }, s3: { 'notes.md': 'y\n' } });
  assert.deepEqual(verdicts(run(stub({ quiet: true }), seed)), ['SAME', 'UNCHANGED', 'UNCHANGED']);
});

// Review round 1 (7b), named by ledger id (.review/feat-235-sync-noop.md).
check('7b review N1: a missed change to a file the tool indexes is not UNCHANGED, even when the graph stays the same', () => {
  const seed = mkSeed({ s0: { 'a.txt': 'def foo\n# x\n' }, s1: { 'a.txt': 'def foo\n# y\n' }, s2: { 'gone.md': 'x\n' }, s3: { DELETE: ['gone.md'] } });
  assert.deepEqual(verdicts(run(stub({ quiet: true }), seed)), ['INCONCLUSIVE', 'UNCHANGED', 'UNCHANGED'], 'a.txt is indexed; the docs file never is');
  const del = mkSeed({ s0: { 'a.txt': 'def foo\n', 'b.txt': '# x\n' }, s1: { DELETE: ['b.txt'] } });
  assert.deepEqual(verdicts(run(stub({ quiet: true, staleOn: [1, 2] }), del)), ['DRIFT'], 'a missed deletion of an indexed file moves the fresh graph: DRIFT, never UNCHANGED');
});
check('7b review N4: a re-update that moved the graph reads UNSTABLE even when its completeness check then threw', () => {
  const base = stub({ againMoves: true }); let calls = 0;
  const s = { ...base, complete: (dir: string, home: string, r: Run) => { if (++calls === 3) throw new Error('status exploded'); return base.complete(dir, home, r); } };
  const r = run(s, twoStep());
  assert.equal(r.steps[0].verdict, 'UNSTABLE');
  assert.match(r.steps[0].again.error, /status exploded/);
});
check('7b review N5: every re-update that ran is recorded, with its time', () => {
  const r = run(stub(), twoStep());
  assert.deepEqual(r.steps.map((s: StepResult) => Object.keys(s.again ?? {})), [['ms'], ['ms']]);
  assert.equal(run(stub({ failUpdate: true }), twoStep()).steps[0].again, undefined, 'no re-update after a failed update');
});
check('7b review N8: the re-update decides UNCHANGED and INCONCLUSIVE steps too', () => {
  // update call 2 is step 1's re-update (step 1, docs only, reads UNCHANGED before it)
  assert.deepEqual(verdicts(run(stub({ quiet: true, againMoves: true, againOn: [2] }), docsStep())), ['UNSTABLE', 'SAME']);
  assert.deepEqual(verdicts(run(stub({ quiet: true, failAgain: true, againOn: [2] }), docsStep())), ['FAILED', 'SAME']);
  assert.deepEqual(verdicts(run(stub({ quiet: true, pendingAgain: true, againOn: [2] }), docsStep())), ['INCOMPLETE', 'SAME']);
  assert.deepEqual(verdicts(run(stub({ noSignal: true, againMoves: true }), twoStep())), ['UNSTABLE', 'UNSTABLE']);
});
check('7b review N9a: the graph before a step is the one the re-update left, moved or not', () => {
  const seed = mkSeed({ s0: { 'a.txt': 'def foo\ndef bar\n', 'b.txt': 'call foo\n' }, s1: { 'b.txt': 'call bar\n' }, s2: { 'notes.md': 'x\n' } });
  // step 2's update removes the node step 1's re-update added: the graph changed, so not UNCHANGED
  assert.deepEqual(verdicts(run(stub({ quiet: true, noSignal: true, againMoves: true, againOn: [2] }), seed)), ['UNSTABLE', 'INCONCLUSIVE']);
});
check('7b review N9b: after a re-update that left work pending, the graph before the next step is unknown', () => {
  const seed = mkSeed({ s0: { 'a.txt': 'def foo\ndef bar\n', 'b.txt': 'call foo\n' }, s1: { 'b.txt': 'call bar\n' }, s2: { 'notes.md': 'x\n' } });
  assert.deepEqual(verdicts(run(stub({ quiet: true, pendingAgain: true, againOn: [2] }), seed)), ['INCOMPLETE', 'INCONCLUSIVE']);
});

// Review round 2 (7b): V1, V3, V4.
check('7b review V1: rewriting an indexed file with the same bytes, or only its mode, can still read UNCHANGED', () => {
  const seed = mkSeed({ s0: { 'a.txt': 'def foo\n# x\n' }, s1: { 'a.txt': 'def foo\n# x\n' }, s2: { 'a.txt': 'def foo\n# x\n' } });
  fs.chmodSync(path.join(seed, 's2', 'a.txt'), 0o755);
  assert.deepEqual(verdicts(run(stub({ quiet: true }), seed)), ['UNCHANGED', 'UNCHANGED']);
  const s = loadSeed(mkSeed({ s0: { 'a.txt': '1\n', 'b.txt': '2\n' }, s1: { 'a.txt': '1\n', 'b.txt': '3\n', 'c.txt': '4\n' } }), '.stub');
  const d = path.join(fs.mkdtempSync(path.join(tmp, 'v1-')), 'tree'); materialize(s, 0, d, fs.mkdtempSync(path.join(tmp, 'v1h-')));
  assert.deepEqual(applyStep(d, s, 1).sort(), ['b.txt', 'c.txt'], 'applyStep returns the written files whose bytes changed');
});
check('7b review V3: a re-update that moved the graph and then failed reads UNSTABLE', () => {
  const r = run(stub({ againMoves: true, failAgain: true, againOn: [2] }), twoStep());
  assert.equal(r.steps[0].verdict, 'UNSTABLE');
  assert.match(r.steps[0].again.error, /re-update failed \(3\): boom again/);
});
check('7b review V4: a re-update that threw still records its time', () => {
  const base = stub(); let calls = 0;
  const s = { ...base, update: (dir: string, home: string) => { if (++calls === 2) throw new Error('spawn exploded'); return base.update(dir, home); } };
  const r = run(s, twoStep());
  assert.equal(r.steps[0].verdict, 'FAILED');
  assert.equal(typeof r.steps[0].again.ms, 'number');
});

sandbox.remove(tmp);
console.log(`sync-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
