#!/usr/bin/env node
// Hermetic tests for the sync differential's history lane (sync-history.ts, #235 step 7a): a local git
// repository stands in for a dev repository; nothing is fetched from the network and no tool runs.
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendLog, exportWindow, fetchHistory, firstParents, gitError, historyPathRefusal, laneCoverage, pickWindow, planLanes, planWindows, plainFiles, readLog, takeLogged, type Repo } from './sync-history.ts';
import { fold, loadSeed, materialize, treeKey, type StepResult } from './sync.ts';
import { SYNC_OUTPUT_DIRS } from './sync-subjects.ts';
import * as sandbox from '../lib/sandbox.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-history-test-'));
let passed = 0, failed = 0;
const check = (name: string, fn: () => void) => {
  try { fn(); passed++; } catch (e) { failed++; console.log(`FAIL ${name}`); console.log(`  ${String(e?.stack ?? e).split('\n').slice(0, 6).join('\n  ')}`); }
};
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid' };
const git = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...a], { cwd: dir, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const exportForward = (git: string, repo: string, pin: string, commits: string[], out: string) =>
  exportWindow(git, planLanes({ repo, commits }, ['forward'], '1')[0], pin, out);
const write = (dir: string, rel: string, s: string, mode = 0o644) => { const t = path.join(dir, rel); fs.mkdirSync(path.dirname(t), { recursive: true }); fs.writeFileSync(t, s); fs.chmodSync(t, mode); };

// c1: a.py, b/c.py, run.sh (exec), link -> a.py; c2: a.py changed, b/c.py deleted, d.py added;
// c3: only the link moves (no plain file changes: dropped); c4: run.sh loses its exec bit, e.py added.
const src = path.join(tmp, 'src'); fs.mkdirSync(src); git(src, 'init', '-q', '-b', 'main');
write(src, 'a.py', 'def a():\n    return 1\n'); write(src, 'b/c.py', 'import a\n'); write(src, 'run.sh', '#!/bin/sh\n', 0o755);
fs.symlinkSync('a.py', path.join(src, 'link')); git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'c1');
write(src, 'a.py', 'def a():\n    return 2\n'); fs.rmSync(path.join(src, 'b'), { recursive: true }); write(src, 'd.py', 'x = 1\n');
git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'c2');
fs.unlinkSync(path.join(src, 'link')); fs.symlinkSync('d.py', path.join(src, 'link')); git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'c3');
fs.chmodSync(path.join(src, 'run.sh'), 0o644); write(src, 'e.py', 'y = 2\n'); git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'c4');
const pin = git(src, 'rev-parse', 'HEAD');
const repo: Repo = { name: 'toy', url: `file://${src}`, sha: pin, split: 'dev' };
const bare = path.join(tmp, 'bare');

check('fetch: a dev repository is fetched bare with its history; nothing is checked out', () => {
  assert.equal(fetchHistory(repo, 10, bare), bare);
  assert.ok(fs.existsSync(path.join(bare, 'HEAD')) && !fs.existsSync(path.join(bare, 'a.py')));
  assert.equal(firstParents(bare, pin, 10).length, 4);
  assert.deepEqual(firstParents(bare, pin, 2), firstParents(bare, pin, 10).slice(2), 'depth keeps the newest commits');
});
check('fetch: a held-out repository is refused before anything is fetched', () => {
  const dest = path.join(tmp, 'held');
  assert.throws(() => fetchHistory({ ...repo, split: 'heldout' }, 10, dest), /heldout repository: history lanes use the dev split only/);
  assert.ok(!fs.existsSync(dest));
  assert.throws(() => fetchHistory({ ...repo, sha: 'main' }, 10, dest), /not a full commit id/);
});
check('window: the same seed and name give the same window, inside the history, of steps + 1 commits', () => {
  const cs = Array.from({ length: 50 }, (_, i) => `c${i}`);
  const w = pickWindow(cs, 9, '1', 'toy');
  assert.equal(w.length, 10); assert.deepEqual(w, pickWindow(cs, 9, '1', 'toy'));
  assert.deepEqual(w, cs.slice(cs.indexOf(w[0]), cs.indexOf(w[0]) + 10), 'consecutive');
  const starts = new Set(['1', '2', '3', '4', '5', '6'].map((s) => pickWindow(cs, 9, s, 'toy')[0]));
  assert.ok(starts.size > 1, 'another seed moves the window');
  assert.deepEqual(pickWindow(cs.slice(0, 3), 9, '1', 'toy'), cs.slice(0, 3), 'short history: all of it');
  assert.throws(() => pickWindow(['c0'], 9, '1', 'toy'), /need at least 2/);
});
check('export: each kept step rebuilds exactly its commit\'s plain files, modes included; links left out and counted', () => {
  const cs = firstParents(bare, pin, 10);
  const out = path.join(tmp, 'export'); fs.mkdirSync(out);
  const w = exportForward(bare, 'toy', pin, cs, out);
  assert.deepEqual(w.commits, [cs[0], cs[1], cs[3]]); assert.deepEqual(w.dropped, [cs[2]]); assert.deepEqual(w.leftOut, ['link']);
  const seed = loadSeed(w.seedDir, SYNC_OUTPUT_DIRS);
  assert.equal(seed.steps.length, 2); assert.deepEqual(seed.steps[0].deletes, ['b/c.py']);
  const gh = path.join(tmp, 'gh'); fs.mkdirSync(gh);
  w.commits.forEach((c, k) => {
    const dir = path.join(tmp, `m${k}`); materialize(seed, k, dir, gh);
    const want = plainFiles(bare, c).files;
    const got = new Map<string, string>();
    const walk = (rel: string) => { for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (r === '.git') continue; if (e.isDirectory()) walk(r); else got.set(r, ((fs.statSync(path.join(dir, r)).mode & 0o111) ? '100755' : '100644')); } };
    walk('');
    assert.deepEqual([...got.keys()].sort(), [...want.keys()].sort(), `files at step ${k}`);
    for (const [p, e] of want) {
      assert.equal(got.get(p), e.mode, `${p} mode at step ${k}`);
      assert.deepEqual(fs.readFileSync(path.join(dir, p)), spawnSync('git', ['cat-file', 'blob', e.blob], { cwd: src, env }).stdout, `${p} content at step ${k}`);
    }
  });
  assert.notEqual(treeKey(path.join(tmp, 'm1')), treeKey(path.join(tmp, 'm2')), 'the mode-only change is a different tree');
});
check('export: a path the seed format cannot hold refuses the window', () => {
  for (const [rel, why] of [['.codegraph/x', /output dir \.codegraph/], ['DELETE', /root file named DELETE/], ['a\nb', /DELETE line cannot hold/], [' a', /DELETE line cannot hold/], ['x/.git/y', /inside \.git/]] as const)
    assert.match(historyPathRefusal(rel, SYNC_OUTPUT_DIRS) ?? '', why, JSON.stringify(rel));
  assert.equal(historyPathRefusal('src/DELETE', SYNC_OUTPUT_DIRS), null, 'DELETE below the root is a plain file');
  const r2 = path.join(tmp, 'src2'); fs.mkdirSync(r2); git(r2, 'init', '-q', '-b', 'main');
  write(r2, 'a.py', '1\n'); git(r2, 'add', '-A'); git(r2, 'commit', '-q', '-m', 'c1');
  write(r2, '.codegraph/db', 'x\n'); git(r2, 'add', '-A'); git(r2, 'commit', '-q', '-m', 'c2');
  const out = path.join(tmp, 'export2'); fs.mkdirSync(out);
  const head = git(r2, 'rev-parse', 'HEAD');
  const b2 = fetchHistory({ name: 'toy2', url: `file://${r2}`, sha: head, split: 'dev' }, 10, path.join(tmp, 'bare2'));
  assert.throws(() => exportForward(b2, 'toy2', head, firstParents(b2, head, 10), out), /commit [0-9a-f]{7}: inside the tool's output dir \.codegraph/);
});
check('export: a window whose later commits change no plain file is refused', () => {
  const cs = firstParents(bare, pin, 10);
  const out = path.join(tmp, 'export3'); fs.mkdirSync(out);
  assert.throws(() => exportForward(bare, 'toy', pin, [cs[1], cs[2]], out), /no commit after the first changes a plain file/);
});
check('CLI: held-out and unknown repositories and bad counts are usage errors (exit 2), before any fetch', () => {
  const cli = (...a: string[]) => spawnSync(process.execPath, [new URL('./sync-history.ts', import.meta.url).pathname, ...a], { encoding: 'utf8', env: { ...process.env, GRAPH_ASSAY_ISOLATION: 'none' } });
  const fake = path.join(tmp, 'build'); fs.writeFileSync(fake, '');
  const held = cli(fake, 'httpx'); assert.equal(held.status, 2); assert.match(held.stderr, /httpx is a heldout repository/);
  const none = cli(fake, 'nosuch'); assert.equal(none.status, 2); assert.match(none.stderr, /unknown repository nosuch \(requests, click, mux, ky, express, or dev\)/);
  for (const bad of [['--steps', '0'], ['--depth', '1'], ['--steps', 'x']]) assert.equal(cli(fake, 'dev', ...bad).status, 2, bad.join(' '));
  const docker = cli(fake, 'dev'); assert.equal(docker.status, 2); assert.match(docker.stderr, /runs only under Docker isolation/);
  assert.match(cli('default').stderr, /usage: .*sync-history\.ts \[--subject code-graph-rag \| code-review-graph \| codebase-memory-mcp \| codegraph\]/);
});

// Review round 1 (.review/feat-235-sync-history.md): H1-H7, H10.
let nrepo = 0;
/** A repository from `commits` (each a map of path -> content, or null to delete; '' as a key with value '' makes an
 * empty commit), fetched bare; returns the bare dir, its first-parent commits and the source dir. */
const history = (commits: Record<string, string | null>[]) => {
  const dir = path.join(tmp, `r${++nrepo}`); fs.mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main');
  for (const [i, c] of commits.entries()) {
    for (const [rel, s] of Object.entries(c)) {
      if (rel === '') continue;
      if (s === null) fs.rmSync(path.join(dir, rel), { recursive: true }); else { fs.rmSync(path.join(dir, rel), { recursive: true, force: true }); write(dir, rel, s); }
    }
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '--allow-empty', '-m', `c${i + 1}`);
  }
  const head = git(dir, 'rev-parse', 'HEAD');
  const b = fetchHistory({ name: `r${nrepo}`, url: `file://${dir}`, sha: head, split: 'dev' }, 50, path.join(tmp, `bare${nrepo}`));
  return { bare: b, head, src: dir, commits: firstParents(b, head, 50) };
};
/** Export all of `h`'s commits and check that every kept step rebuilds exactly its commit: plain files, modes, bytes,
 * and no directory the commit does not have. */
const roundTrip = (h: ReturnType<typeof history>) => {
  const out = path.join(tmp, `x${nrepo}`); fs.mkdirSync(out);
  const w = exportForward(h.bare, `r${nrepo}`, h.head, h.commits, out);
  const seed = loadSeed(w.seedDir, SYNC_OUTPUT_DIRS);
  const gh = path.join(tmp, `gh${nrepo}`); fs.mkdirSync(gh);
  w.commits.forEach((c, k) => {
    const dir = path.join(out, `m${k}`); materialize(seed, k, dir, gh);
    const want = plainFiles(h.bare, c).files;
    const files = new Map<string, string>(); const dirs: string[] = [];
    const walk = (rel: string) => { for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (r === '.git') continue; if (e.isDirectory()) { dirs.push(r); walk(r); } else files.set(r, (fs.statSync(path.join(dir, r)).mode & 0o111) ? '100755' : '100644'); } };
    walk('');
    assert.deepEqual([...files.keys()].sort(), [...want.keys()].sort(), `files at step ${k}`);
    const wantDirs = new Set([...want.keys()].flatMap((f) => f.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))));
    assert.deepEqual(dirs.sort(), [...wantDirs].sort(), `directories at step ${k}`);
    for (const [f, e] of want) assert.deepEqual(fs.readFileSync(path.join(dir, f)), spawnSync('git', ['cat-file', 'blob', e.blob], { cwd: h.src, env }).stdout, `${f} at step ${k}`);
  });
  return w;
};
check('H1: a path that turns from file to directory, and back, replays exactly', () => {
  roundTrip(history([{ a: 'x\n', 'k.py': '1\n' }, { a: null, 'a/b.py': 'y\n' }, { 'a/b.py': null, a: 'z\n' }]));
  roundTrip(history([{ 'p/q/r.py': '1\n', 's.py': '2\n' }, { p: '3\n' }]));
});
check('H10: a directory a step empties is gone, as in the commit', () => {
  roundTrip(history([{ 'b/c.py': '1\n', 'b/d/e.py': '2\n', 'a.py': '0\n' }, { b: null }]));
});
check('H2: a first commit with no plain files exports an empty s0/', () => {
  const w = roundTrip(history([{ '': '' }, { 'a.py': '1\n' }]));
  assert.equal(loadSeed(w.seedDir, SYNC_OUTPUT_DIRS).base.length, 0);
});
/** Commits whose trees are written with git plumbing (any path bytes, any case), not through the filesystem, so a
 * case-insensitive or byte-checking filesystem (APFS) cannot change them; fetched bare. */
const plumbed = (trees: [Buffer | string, string][][]) => {
  const dir = path.join(tmp, `r${++nrepo}`); fs.mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main');
  for (const [i, entries] of trees.entries()) {
    git(dir, 'read-tree', '--empty');
    const lines = entries.map(([p, s]) => {
      const sha = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, env, input: s, encoding: 'utf8' }).stdout.trim();
      return Buffer.concat([Buffer.from(`100644 ${sha}\t`), Buffer.from(p), Buffer.from('\n')]);
    });
    const r = spawnSync('git', ['update-index', '--index-info'], { cwd: dir, env, input: Buffer.concat(lines) });
    assert.equal(r.status, 0, String(r.stderr));
    git(dir, 'commit', '-q', '--allow-empty', '-m', `c${i + 1}`);
  }
  const head = git(dir, 'rev-parse', 'HEAD');
  const b = fetchHistory({ name: `p${nrepo}`, url: `file://${dir}`, sha: head, split: 'dev' }, 50, path.join(tmp, `bare${nrepo}`));
  const out = path.join(tmp, `x${nrepo}`); fs.mkdirSync(out);
  return () => exportForward(b, `p${nrepo}`, head, firstParents(b, head, 50), out);
};
check('H3: a path that is not valid UTF-8 refuses the window', () => {
  const bad = (b: number) => Buffer.concat([Buffer.from([b]), Buffer.from('.py')]);
  assert.throws(plumbed([[['a.py', '1\n']], [['a.py', '1\n'], [bad(0xff), 'one'], [bad(0xfe), 'two']]]), /not valid UTF-8/);
});
check('H4: two paths equal after case folding refuse the window; a case-only rename replays', () => {
  assert.throws(plumbed([[['a.py', '1\n']], [['Makefile', 'x\n'], ['makefile', 'y\n']]]), /Makefile and makefile differ only in case/);
  assert.throws(plumbed([[['a.py', '1\n']], [['A/x.py', 'x\n'], ['a', 'y\n']]]), /A and a differ only in case/);
  roundTrip(history([{ 'Foo.py': '1\n', 'a.py': '0\n' }, { 'Foo.py': null, 'foo.py': '1\n' }]));
});
check('V9: names equal under case folding but not toLowerCase (final sigma) refuse the window', () => {
  assert.throws(plumbed([[['a.py', '1\n']], [['\u03b1\u03c3.py', 'x\n'], ['\u03b1\u03c2.py', 'y\n']]]), /differ only in case/);
});
check('V10: a tree that names one path twice refuses the window', () => {
  const dir = path.join(tmp, `r${++nrepo}`); fs.mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main');
  const blob = (s: string) => spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, env, input: s, encoding: 'utf8' }).stdout.trim();
  const entry = (name: string, sha: string) => Buffer.concat([Buffer.from(`100644 ${name}\0`), Buffer.from(sha, 'hex')]);
  const tree = (...e: Buffer[]) => spawnSync('git', ['hash-object', '-w', '-t', 'tree', '--literally', '--stdin'], { cwd: dir, env, input: Buffer.concat(e), encoding: 'utf8' }).stdout.trim();
  const c1 = git(dir, 'commit-tree', tree(entry('a', blob('1\n'))), '-m', 'c1');
  const c2 = git(dir, 'commit-tree', tree(entry('a', blob('2\n')), entry('a', blob('3\n'))), '-p', c1, '-m', 'c2');
  git(dir, 'update-ref', 'refs/heads/main', c2);
  const b = fetchHistory({ name: 'dup', url: `file://${dir}`, sha: c2, split: 'dev' }, 50, path.join(tmp, `bare${nrepo}`));
  const out = path.join(tmp, `x${nrepo}`); fs.mkdirSync(out);
  assert.throws(() => exportForward(b, 'dup', c2, firstParents(b, c2, 50), out), /names a twice/);
});
check('V1: a root file or directory that folds to DELETE refuses the window', () => {
  for (const rel of ['delete', 'Delete', 'DELETE/x.py', 'delete/y.py']) assert.match(historyPathRefusal(rel, SYNC_OUTPUT_DIRS) ?? '', /DELETE/, rel);
  assert.equal(historyPathRefusal('src/delete', SYNC_OUTPUT_DIRS), null);
});
check('V3: an export never reuses a seed directory that exists', () => {
  const h = history([{ 'a.py': '1\n' }, { 'a.py': '2\n' }]);
  const out = path.join(tmp, `z${nrepo}`); fs.mkdirSync(out);
  // an export that failed after writing s0/ leaves it behind; the next export must not merge into it
  fs.mkdirSync(path.join(out, `v3@${h.commits[0].slice(0, 7)}+1`, 's0'), { recursive: true });
  fs.writeFileSync(path.join(out, `v3@${h.commits[0].slice(0, 7)}+1`, 's0', 'stale.py'), 'x');
  assert.throws(() => exportForward(h.bare, 'v3', h.head, h.commits, out), /EEXIST/);
});
check('H5: a process that ran host git leaves no empty HOME behind', () => {
  const own = fs.mkdtempSync(path.join(tmp, 'tmpdir-'));
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(new URL('./sync-history.ts', import.meta.url).href)}); m.hostGit(${JSON.stringify(tmp)}, ['--version']); if (!(await import('node:fs')).readdirSync(${JSON.stringify(own)}).length) process.exit(3);`], { encoding: 'utf8', env: { ...process.env, TMPDIR: own } });
  assert.equal(r.status, 0, `the child made its HOME under its TMPDIR: ${r.stderr}`);
  assert.deepEqual(fs.readdirSync(own), []);
});
check('H6: a git failure with no stderr still names its cause', () => {
  assert.match(gitError(['cat-file'], { status: null, stderr: Buffer.alloc(0), error: Object.assign(new Error('spawnSync git ENOBUFS'), { code: 'ENOBUFS' }) }), /git cat-file failed: spawnSync git ENOBUFS/);
  assert.match(gitError(['fetch'], { status: null, signal: 'SIGKILL', stderr: Buffer.alloc(0) }), /git fetch failed: killed by SIGKILL/);
  assert.match(gitError(['fetch'], { status: 128, stderr: Buffer.from('fatal: no\nmore\n') }), /git fetch failed: fatal: no$/);
  assert.match(gitError(['fetch'], { status: 1, stderr: Buffer.from('  \n') }), /git fetch failed: status 1$/);
  assert.match(gitError(['fetch'], { status: null, stderr: Buffer.from('warning: x\n'), error: new Error('spawnSync git ENOBUFS') }), /failed: spawnSync git ENOBUFS/);
});
check('H7: the fetched pin is kept by a ref, so git does not prune its objects', () => {
  const r = spawnSync('git', ['for-each-ref', '--format=%(refname) %(objectname)'], { cwd: bare, env, encoding: 'utf8' });
  assert.match(r.stdout, new RegExp(`^refs/graph-assay/pin ${pin}$`, 'm'));
});

// #235 step 7c: several windows, a time budget, a flight log and resume.
const hist = (n: number) => Array.from({ length: n }, (_, i) => `c${String(i).padStart(3, '0')}`);
check('7c W1: window 0 is the one --seed always picked; more windows are other, distinct picks', () => {
  const c = hist(100);
  assert.deepEqual(pickWindow(c, 5, '1', 'r', 0), pickWindow(c, 5, '1', 'r'));
  // window 0's start is the one a single window always had: sha256(seed NUL name), first 4 bytes, modulo the starts
  const start = createHash('sha256').update('1\0r').digest().readUInt32BE(0) % (100 - 6 + 1);
  assert.deepEqual(pickWindow(c, 5, '1', 'r', 0), c.slice(start, start + 6));
  const plan = planWindows([{ name: 'r', commits: c }], 4, 5, '1');
  assert.equal(plan.length, 4);
  assert.equal(new Set(plan.map((w) => w.commits[0])).size, 4, 'no window picked twice');
  assert.deepEqual(planWindows([{ name: 'r', commits: c }], 4, 5, '1'), plan, 'the same arguments, the same windows');
});
check('7c W2: windows are interleaved across repositories, so a budget reaches every one', () => {
  const plan = planWindows([{ name: 'a', commits: hist(50) }, { name: 'b', commits: hist(50) }], 2, 3, '1');
  assert.deepEqual(plan.map((w) => w.repo), ['a', 'b', 'a', 'b']);
});
check('7c W3: a history too short for distinct windows gives fewer, never a repeat', () => {
  const plan = planWindows([{ name: 'r', commits: hist(5) }], 10, 3, '1');
  assert.ok(plan.length >= 1 && plan.length <= 2, `${plan.length} windows`);
  assert.equal(new Set(plan.map((w) => w.commits[0])).size, plan.length);
});
const forward = (repo: string, start: string) => planLanes({ repo, commits: [start] }, ['forward'], '1')[0];
const ident = { subject: 'codegraph', build: '/b/codegraph.js', version: '1.6.7', adapterSha256: 'a', differentialSha256: 'd', steps: 5, depth: 200, disturb: null };
check('7c L1: the log is one JSON line per finished window, read back by name', () => {
  const f = path.join(tmp, 'l1.jsonl');
  appendLog(f, ident, { ...forward('r', 'x'), name: 'r@c000000+5', commits: ['x'], dropped: [], leftOut: [] }, { seed: 'r@c000000+5', steps: [{ step: 1, verdict: 'SAME' }] });
  appendLog(f, ident, { ...forward('r', 'y'), name: 'r@c010000+5', commits: ['y'], dropped: [], leftOut: [] }, { seed: 'r@c010000+5', steps: [{ step: 1, verdict: 'DRIFT' }] });
  assert.equal(fs.readFileSync(f, 'utf8').trim().split('\n').length, 2);
  const got = readLog(f, ident);
  assert.deepEqual([...got.values()].map((v) => v.window.name), ['r@c000000+5', 'r@c010000+5']);
  assert.equal(takeLogged(got, forward('r', 'y'), undefined)?.result.steps[0].verdict, 'DRIFT');
  assert.equal(readLog(path.join(tmp, 'none.jsonl'), ident).size, 0, 'no log yet: nothing done');
});
check('7c L2: a log from another run (subject, version, hashes, steps, depth or disturbance) is refused', () => {
  const f = path.join(tmp, 'l2.jsonl');
  appendLog(f, ident, { ...forward('r', 'x'), name: 'w', commits: [], dropped: [], leftOut: [] }, { seed: 'w', steps: [] });
  for (const k of Object.keys(ident)) assert.throws(() => readLog(f, { ...ident, [k]: k === 'steps' || k === 'depth' ? 7 : 'other' }), new RegExp(`another run.*${k}`), k);
  assert.throws(() => readLog(f, { ...ident, version: null }), /no version/, 'a build with no version cannot be tied to a log');
  assert.throws(() => appendLog(path.join(tmp, 'l2b.jsonl'), { ...ident, version: null }, { ...forward('r', 'x'), name: 'w', commits: [], dropped: [], leftOut: [] }, { seed: 'w', steps: [] }), /no version/);
});
check('logs from a crash run are refused by regular and concurrent replay', () => {
  const f = path.join(tmp, 'disturbed.jsonl');
  const crash = { ...ident, disturb: 'crash' as const };
  const window = { ...forward('r', 'x'), name: 'w', commits: ['x'], dropped: [], leftOut: [] };
  const result = { seed: 'w', steps: [{ step: 1, verdict: 'INCONCLUSIVE' as const, crash: { afterMs: 80, landed: false } }] };
  appendLog(f, crash, window, result);
  assert.deepEqual([...readLog(f, crash).values()][0].result, result);
  assert.equal(readLog(f, crash, true).size, 0);
  assert.throws(() => readLog(f, ident), /another run: disturb/);
  assert.throws(() => readLog(f, { ...ident, disturb: 'concurrent' }), /another run: disturb/);
});
check('7c L3: a torn last line (a crash mid-write) is dropped, so that window runs again; a torn line before it is refused', () => {
  const f = path.join(tmp, 'l3.jsonl');
  appendLog(f, ident, { ...forward('r', 'c1'), name: 'w1', commits: ['c1'], dropped: [], leftOut: [] }, { seed: 'w1', steps: [] });
  fs.appendFileSync(f, '{"name":"w2","res');
  assert.deepEqual([...readLog(f, ident).values()].map((v) => v.window.name), ['w1']);
  fs.appendFileSync(f, '\n{"name":"w3"}\n');
  assert.throws(() => readLog(f, ident), /line 2/);
});

check('7c C1: the CLI refuses --resume without --log, a log that exists without --resume, and a bad --windows or --budget', () => {
  const cli = (...a: string[]) => spawnSync(process.execPath, [new URL('./sync-history.ts', import.meta.url).pathname, 'default', 'dev', ...a], { encoding: 'utf8' });
  for (const a of [['--resume'], ['--windows', '0'], ['--windows', '1.5'], ['--budget', '0'], ['--budget', 'soon']]) {
    const r = cli(...a); assert.equal(r.status, 2, a.join(' ')); assert.match(r.stderr, /^usage: /m, a.join(' '));
  }
  const f = path.join(tmp, 'c1.jsonl'); fs.writeFileSync(f, '');
  const r = cli('--log', f); assert.equal(r.status, 2); assert.match(r.stderr, /exists: --resume to go on with it, or remove it/);
});

// Review round 1 (7c), named by ledger id (.review/feat-235-sync-budget.md).
const lw = (name: string, start = 'c000', repo = 'r') => ({ ...forward(repo, start), name, pin: 'p', commits: [start], dropped: [], leftOut: [] });
check('7c review B1: an append after a torn last line starts on a fresh line, so the log stays readable', () => {
  const f = path.join(tmp, 'b1.jsonl');
  appendLog(f, ident, lw('w1', 'c001'), { seed: 'w1', steps: [{ step: 1, verdict: 'SAME' }] });
  fs.appendFileSync(f, '{"subject":"codegraph","vers');
  appendLog(f, ident, lw('w2', 'c002'), { seed: 'w2', steps: [{ step: 1, verdict: 'SAME' }] });
  assert.deepEqual([...readLog(f, ident).values()].map((v) => v.window.name), ['w1', 'w2']);
});
check('7c review B2/S2: a window logged with a step not evaluated is reused, or with --retry runs again; the latest line counts', () => {
  const f = path.join(tmp, 'b2.jsonl');
  appendLog(f, ident, lw('w1', 'c001'), { seed: 'w1', steps: [{ step: 1, verdict: 'SAME' }, { step: 2, verdict: 'FAILED' }] });
  appendLog(f, ident, lw('w2', 'c002'), { seed: 'w2', steps: [{ step: 1, verdict: 'INCONCLUSIVE' }] });
  assert.equal(readLog(f, ident).size, 2, 'without --retry: reused, so a chain of budgeted resumes finishes');
  assert.equal(readLog(f, ident, true).size, 0, '--retry: both run again');
  appendLog(f, ident, lw('w1', 'c001'), { seed: 'w1', steps: [{ step: 1, verdict: 'SAME' }, { step: 2, verdict: 'DRIFT' }] });
  assert.deepEqual([...readLog(f, ident, true).values()].map((v) => v.window.name), ['w1'], 'the later line, fully evaluated, is the one that counts');
});
check('7c review B3: a repository with too short a history gets no window; the others still do', () => {
  const plan = planWindows([{ name: 'a', commits: hist(50) }, { name: 'tiny', commits: ['only'] }], 2, 3, '1');
  assert.deepEqual(plan.map((w) => w.repo), ['a', 'a']);
});
check('7c review B5: windows take every distinct start before giving up, and no more', () => {
  assert.equal(planWindows([{ name: 'r', commits: hist(20) }], 10, 10, '1').length, 10, '10 starts, 10 windows');
  assert.equal(planWindows([{ name: 'r', commits: hist(20) }], 12, 10, '1').length, 10, 'only 10 starts exist');
});
check('7c review B6/S3: a logged window is found by repository and full start, and refused under another pin', () => {
  const f = path.join(tmp, 'b6.jsonl');
  // two starts sharing a 7-character prefix: one name, two windows
  appendLog(f, ident, lw('r@c000aaa+0', 'c000aaaa1'), { seed: 'r@c000aaa+0', steps: [{ step: 1, verdict: 'SAME' }] });
  appendLog(f, ident, lw('r@c000aaa+0', 'c000aaaa2'), { seed: 'r@c000aaa+0', steps: [{ step: 1, verdict: 'DRIFT' }] });
  const done = readLog(f, ident);
  assert.equal(takeLogged(done, forward('r', 'c000aaaa1'), 'p')?.result.steps[0].verdict, 'SAME');
  assert.equal(takeLogged(done, forward('r', 'c000aaaa2'), 'p')?.result.steps[0].verdict, 'DRIFT');
  assert.equal(takeLogged(done, forward('r', 'c111'), 'p'), null, 'not logged');
  assert.equal(takeLogged(done, forward('other', 'c000aaaa1'), 'p'), null, 'another repository: not logged');
  assert.throws(() => takeLogged(done, forward('r', 'c000aaaa1'), 'q'), /another history/);
});
check('7c review B9: a logged step with no known verdict is refused', () => {
  const f = path.join(tmp, 'b9.jsonl');
  appendLog(f, ident, lw('w1'), { seed: 'w1', steps: [{ step: 1, verdict: 'MAYBE' } as never] });
  assert.throws(() => readLog(f, ident), /line 1: .*verdict/);
});

// Review round 2 (7c, verify).
check('7c review V1: a logged step that is not an object with a known verdict (0, "", false, null) is refused by line', () => {
  for (const bad of [0, '', false, null]) {
    const f = path.join(tmp, `v1-${String(bad)}.jsonl`); fs.rmSync(f, { force: true });
    appendLog(f, ident, lw('w1'), { seed: 'w1', steps: [bad as never] });
    assert.throws(() => readLog(f, ident), /line 1: a step with no known verdict/, JSON.stringify(bad));
  }
});
check('7c review V3: --windows far past the distinct starts stops once every start is used', () => {
  const t0 = Date.now();
  assert.equal(planWindows([{ name: 'r', commits: hist(50) }], 1e9, 10, '1').length, 40);
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
});
check('7c review S7: a window whose start is taken goes to another hashed start, not the neighbour of the one taken', () => {
  const c = hist(1000);
  // find a seed whose window 1 hashes to window 0's start (W1 pins window 0)
  let seed = '';
  for (let s = 0; s < 200000 && !seed; s++) if (pickWindow(c, 5, String(s), 'r', 1)[0] === pickWindow(c, 5, String(s), 'r', 0)[0]) seed = String(s);
  assert.ok(seed, 'a colliding seed exists');
  const [w0, w1] = planWindows([{ name: 'r', commits: c }], 2, 5, seed);
  assert.notEqual(w1.commits[0], w0.commits[0]);
  assert.ok(Math.abs(c.indexOf(w1.commits[0]) - c.indexOf(w0.commits[0])) > 1, 'not a near-copy of window 0');
});
check('7c review S7: the first W windows stay the same when --windows grows', () => {
  const r = [{ name: 'r', commits: hist(30) }];
  assert.deepEqual(planWindows(r, 20, 5, '3').slice(0, 8), planWindows(r, 8, 5, '3'));
});

check('history lanes keep the same window and name, with reproducible jumps', () => {
  const commits = hist(10); const repo = 'r';
  const [forward, reverse, jumps] = planLanes({ repo, commits }, ['forward', 'reverse', 'jumps'], '1');
  assert.deepEqual(forward.order, commits);
  assert.deepEqual(reverse.order, [...commits].reverse());
  assert.deepEqual([forward.name, reverse.name, jumps.name], ['r@c000+9', 'r@c000+9.reverse', 'r@c000+9.jumps']);
  assert.deepEqual([forward.start, reverse.start, jumps.start], Array(3).fill(commits[0]));
  assert.deepEqual([...jumps.order].sort(), commits);
  assert.deepEqual(planLanes({ repo, commits }, ['jumps'], '1'), [jumps]);
  for (const [otherRepo, otherCommits, otherSeed] of [['s', commits, '1'], [repo, ['other', ...commits.slice(1)], '1'], [repo, commits, '2']] as const) {
    const [other] = planLanes({ repo: otherRepo, commits: [...otherCommits] }, ['jumps'], otherSeed);
    assert.notDeepEqual(other.order.map((c) => otherCommits.indexOf(c)), jumps.order.map((c) => commits.indexOf(c)));
  }
  for (let i = 0; i < 12; i++) {
    const [short] = planLanes({ repo, commits: commits.slice(0, 3) }, ['jumps'], String(i));
    assert.ok(short.order.some((c, j, order) => j > 0 && Math.abs(commits.indexOf(c) - commits.indexOf(order[j - 1])) > 1));
  }
});
check('each lane replays the requested trees, including files restored and modes reverted', () => {
  const commits = firstParents(bare, pin, 10);
  const out = fs.mkdtempSync(path.join(tmp, 'lanes-'));
  const gh = fs.mkdtempSync(path.join(tmp, 'git-home-'));
  const plans = planLanes({ repo: 'toy', commits }, ['forward', 'reverse', 'jumps'], '1');
  const keys = new Map<string, string>();
  for (const p of plans) {
    const w = exportWindow(bare, p, pin, out);
    assert.equal(w.name, p.name);
    assert.equal(w.lane, p.lane);
    assert.equal(w.start, commits[0]);
    assert.equal(w.commits.length + w.dropped.length, commits.length);
    assert.equal(w.dropped.length, p.lane === 'jumps' && Math.abs(p.order.indexOf(commits[1]) - p.order.indexOf(commits[2])) !== 1 ? 0 : 1);
    const seed = loadSeed(w.seedDir, SYNC_OUTPUT_DIRS);
    w.commits.forEach((c, k) => {
      const dir = path.join(out, `${w.lane}-${k}`);
      materialize(seed, k, dir, gh);
      const key = treeKey(dir);
      const files = plainFiles(bare, c).files;
      // The two link-only variants are the same tree and may both be visited in a nonconsecutive order.
      const expected = JSON.stringify([...files]);
      if (keys.has(expected)) assert.equal(key, keys.get(expected), `${w.lane} step ${k}`);
      else keys.set(expected, key);
    });
  }
});
check('resume retrieves only the matching lane and exact jump order', () => {
  const f = path.join(tmp, 'lanes.jsonl');
  const planned = { repo: 'r', commits: hist(8) };
  const plans = planLanes(planned, ['forward', 'reverse', 'jumps'], '1');
  for (const p of plans) {
    appendLog(f, ident, { ...p, pin: 'p', commits: p.order, dropped: [], leftOut: [] },
      { seed: p.name, steps: [{ step: 1, verdict: p.lane === 'reverse' ? 'FAILED' : 'SAME' }] });
  }
  const done = readLog(f, ident);
  assert.equal(done.size, 3);
  for (const p of plans) assert.equal(takeLogged(done, p, 'p')?.window.lane, p.lane);
  const [otherJump] = planLanes(planned, ['jumps'], '2');
  assert.notDeepEqual(otherJump.order, plans[2].order);
  assert.equal(takeLogged(done, otherJump, 'p'), null);
  assert.equal(takeLogged(readLog(f, ident, true), plans[1], 'p'), null);
  assert.ok(takeLogged(readLog(f, ident, true), plans[2], 'p'));

  const short = planLanes({ repo: 'r', commits: hist(2) }, ['forward', 'reverse', 'jumps'], '1');
  const shortFile = path.join(tmp, 'short-lanes.jsonl');
  for (const p of short) appendLog(shortFile, ident, { ...p, pin: 'p', commits: p.order, dropped: [], leftOut: [] }, { seed: p.name, steps: [] });
  assert.equal(readLog(shortFile, ident).size, 3, 'two-commit lanes keep separate entries even when they replay the same order');
});
check('distinct jump orders in one log retain separate completed results and retries', () => {
  const f = path.join(tmp, 'jump-orders.jsonl');
  const window = { repo: 'r', commits: hist(8) };
  const [a] = planLanes(window, ['jumps'], '1');
  const [b] = planLanes(window, ['jumps'], '2');
  assert.notDeepEqual(a.order, b.order);
  appendLog(f, ident, { ...a, pin: 'p', commits: a.order, dropped: [], leftOut: [] }, { seed: a.name, steps: [{ step: 1, verdict: 'SAME' }] });
  appendLog(f, ident, { ...b, pin: 'p', commits: b.order, dropped: [], leftOut: [] }, { seed: b.name, steps: [{ step: 1, verdict: 'FAILED' }] });
  assert.equal(takeLogged(readLog(f, ident), a, 'p')?.result.steps[0].verdict, 'SAME');
  assert.equal(takeLogged(readLog(f, ident), b, 'p')?.result.steps[0].verdict, 'FAILED');
  const retry = readLog(f, ident, true);
  assert.equal(takeLogged(retry, a, 'p')?.result.steps[0].verdict, 'SAME');
  assert.equal(takeLogged(retry, b, 'p'), null);
});
check('every planned jump spans multiple commits when the window has at least four', () => {
  for (const n of [4, 5, 6, 10]) {
    const commits = hist(n);
    for (let i = 0; i < 12; i++) {
      const [jump] = planLanes({ repo: 'r', commits }, ['jumps'], String(i));
      assert.deepEqual([...jump.order].sort(), commits);
      const positions = jump.order.map((c) => commits.indexOf(c));
      assert.ok(positions.slice(1).every((p, j) => Math.abs(p - positions[j]) > 1), `${n} commits, seed ${i}: ${positions}`);
    }
  }
});
check('filewise replays each commit one change at a time and reaches every commit tree', () => {
  const commits = firstParents(bare, pin, 10);
  const out = fs.mkdtempSync(path.join(tmp, 'filewise-'));
  const gh = fs.mkdtempSync(path.join(tmp, 'git-home-'));
  const [forward, filewise] = planLanes({ repo: 'toy', commits }, ['forward', 'filewise'], '1');
  assert.equal(filewise.name, `${forward.name}.filewise`);
  assert.deepEqual(filewise.order, commits);
  const fw = exportWindow(bare, forward, pin, out);
  const w = exportWindow(bare, filewise, pin, out);
  assert.deepEqual(w.commits, fw.commits);
  assert.deepEqual(w.dropped, fw.dropped);
  // c2: a.py changed, b/c.py deleted, d.py added; c4: run.sh's mode, e.py added
  assert.deepEqual(w.stepCommits, [commits[0], commits[1], commits[1], commits[1], commits[3], commits[3]]);
  const seed = loadSeed(w.seedDir, SYNC_OUTPUT_DIRS);
  const fwSeed = loadSeed(fw.seedDir, SYNC_OUTPUT_DIRS);
  for (const s of seed.steps) assert.equal(s.files.length + s.deletes.length, 1);
  w.stepCommits.forEach((c, k) => {
    if (k && w.stepCommits[k + 1] === c) return;
    const a = path.join(out, `fw-${k}`); const b = path.join(out, `fwd-${k}`);
    materialize(seed, k, a, gh); materialize(fwSeed, fw.commits.indexOf(c), b, gh);
    assert.equal(treeKey(a), treeKey(b), `filewise step ${k} ends commit ${c.slice(0, 7)}`);
  });
});

// c1: x (a file), Foo.py, src/Docs/x.md; c2: x becomes x/y.py, Foo.py becomes foo.py, src/Docs/x.md becomes src/docs/y.md,
// 20 files added; c3: x/y.py becomes x again
const big = path.join(tmp, 'big'); fs.mkdirSync(big); git(big, 'init', '-q', '-b', 'main');
write(big, 'x', 'file\n'); write(big, 'Foo.py', 'F = 1\n'); write(big, 'src/Docs/x.md', 'x\n'); git(big, 'add', '-A'); git(big, 'commit', '-q', '-m', 'b1');
fs.rmSync(path.join(big, 'x')); write(big, 'x/y.py', 'y = 1\n'); fs.rmSync(path.join(big, 'Foo.py')); write(big, 'foo.py', 'F = 2\n');
fs.rmSync(path.join(big, 'src'), { recursive: true }); write(big, 'src/docs/y.md', 'y\n');
for (let i = 0; i < 20; i++) write(big, `f${String(i).padStart(2, '0')}.py`, `v = ${i}\n`);
git(big, 'add', '-A'); git(big, 'commit', '-q', '-m', 'b2');
fs.rmSync(path.join(big, 'x'), { recursive: true }); write(big, 'x', 'file again\n'); git(big, 'add', '-A'); git(big, 'commit', '-q', '-m', 'b3');
const bigPin = git(big, 'rev-parse', 'HEAD');
const bigBare = fetchHistory({ name: 'big', url: `file://${big}`, sha: bigPin, split: 'dev' }, 10, path.join(tmp, 'big-bare'));

check('filewise caps a large commit at 8 steps, orders by seed, and never builds a tree a filesystem cannot hold', () => {
  const commits = firstParents(bigBare, bigPin, 10);
  const gh = fs.mkdtempSync(path.join(tmp, 'git-home-'));
  const orders = new Set<string>();
  for (const s of ['1', '2', '3', '4', '5', '6', '7', '8']) {
    const out = fs.mkdtempSync(path.join(tmp, `big-${s}-`));
    const [p] = planLanes({ repo: 'big', commits }, ['filewise'], s);
    const w = exportWindow(bigBare, p, bigPin, out);
    assert.deepEqual(w.stepCommits, [commits[0], ...Array(8).fill(commits[1]), commits[2], commits[2]], `seed ${s}`);
    const seed = loadSeed(w.seedDir, SYNC_OUTPUT_DIRS);
    orders.add(JSON.stringify(seed.steps.map((st) => [st.files, st.deletes])));
    for (let k = 0; k <= seed.steps.length; k++) {
      const dir = path.join(out, `t${k}`);
      materialize(seed, k, dir, gh); // throws when a write lands under a file still there, or the reverse
      const walk = (rel: string) => {
        const names = fs.readdirSync(path.join(dir, rel)).filter((n) => rel || n !== '.git');
        assert.equal(new Set(names.map(fold)).size, names.length, `seed ${s} step ${k}: names equal once folded in /${rel}: ${names}`);
        for (const n of names) if (fs.statSync(path.join(dir, rel, n)).isDirectory()) walk(rel ? `${rel}/${n}` : n);
      };
      walk('');
    }
  }
  assert.ok(orders.size > 1, 'the seed changes the filewise order');
});
check('resume keeps a separate entry for each filewise seed and leaves the other lanes\' keys alone', () => {
  const f = path.join(tmp, 'filewise.jsonl');
  const window = { repo: 'r', commits: hist(4) };
  const [a] = planLanes(window, ['filewise'], '1');
  const [b] = planLanes(window, ['filewise'], '2');
  appendLog(f, ident, { ...a, pin: 'p', commits: a.order, dropped: [], leftOut: [] }, { seed: a.name, steps: [{ step: 1, verdict: 'SAME' }] });
  assert.ok(takeLogged(readLog(f, ident), a, 'p'));
  assert.equal(takeLogged(readLog(f, ident), b, 'p'), null);
  const [fwd] = planLanes(window, ['forward'], '1');
  assert.deepEqual(Object.keys(fwd).sort(), ['lane', 'name', 'order', 'repo', 'start']);
  // a filewise line without its seed would be keyed like no planned window and silently run again
  const { fileSeed, ...unseeded } = a;
  for (const [w, why] of [[unseeded, 'filewise with no seed'], [{ ...a, fileSeed: 1 }, 'a numeric seed'], [{ ...fwd, fileSeed: '1' }, 'forward with a seed']] as const) {
    const g = path.join(tmp, `filewise-bad-${why.replace(/ /g, '-')}.jsonl`);
    appendLog(g, ident, { ...(w as typeof a), pin: 'p', commits: w.order, dropped: [], leftOut: [] }, { seed: w.name, steps: [] });
    assert.throws(() => readLog(g, ident), /invalid window/, why);
  }
});
check('the CLI refuses an empty, unknown or repeated lane before loading a build', () => {
  for (const value of ['', 'sideways', 'forward,', 'forward,forward']) {
    const r = spawnSync(process.execPath, [new URL('./sync-history.ts', import.meta.url).pathname, 'default', 'dev', '--lanes', value], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--lanes expects/);
  }
});
check('lane coverage separates replayed steps, budget deferrals, and failures before replay', () => {
  const results: { lane?: 'forward' | 'reverse' | 'jumps'; steps: StepResult[] }[] = [
    { lane: 'reverse', steps: [{ step: 1, verdict: 'SAME' }, { step: 2, verdict: 'DRIFT' }] },
    { lane: 'reverse', steps: [{ step: 0, verdict: 'FAILED', error: 'export failed' }] },
    { lane: 'jumps', steps: [{ step: 1, verdict: 'FAILED' }, { step: 2, verdict: 'INCONCLUSIVE' }] },
    { steps: [{ step: 0, verdict: 'FAILED', error: 'repository fetch failed' }] },
  ];
  const deferred = [{ lane: 'reverse' }, { lane: 'forward' }] as const;
  assert.deepEqual(laneCoverage('reverse', results, deferred), { evaluated: 2, steps: 2, deferred: 1, failedBeforeReplay: 1 });
  assert.deepEqual(laneCoverage('forward', results, deferred), { evaluated: 0, steps: 0, deferred: 1, failedBeforeReplay: 0 });
  assert.deepEqual(laneCoverage('jumps', results, deferred), { evaluated: 0, steps: 2, deferred: 0, failedBeforeReplay: 0 });
});

sandbox.remove(tmp);
console.log(`sync-history-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
