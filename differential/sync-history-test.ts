#!/usr/bin/env node
// Hermetic tests for the sync differential's history lane (sync-history.ts, #235 step 7a): a local git
// repository stands in for a dev repository; nothing is fetched from the network and no tool runs.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { exportWindow, fetchHistory, firstParents, historyPathRefusal, pickWindow, plainFiles, type Repo } from './sync-history.ts';
import { loadSeed, materialize, treeKey } from './sync.ts';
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
  const w = exportWindow(bare, 'toy', pin, cs, out);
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
  assert.throws(() => exportWindow(b2, 'toy2', head, firstParents(b2, head, 10), out), /commit [0-9a-f]{7}: inside the tool's output dir \.codegraph/);
});
check('export: a window whose later commits change no plain file is refused', () => {
  const cs = firstParents(bare, pin, 10);
  const out = path.join(tmp, 'export3'); fs.mkdirSync(out);
  assert.throws(() => exportWindow(bare, 'toy', pin, [cs[1], cs[2]], out), /no commit after the first changes a plain file/);
});
check('CLI: held-out and unknown repositories and bad counts are usage errors (exit 2), before any fetch', () => {
  const cli = (...a: string[]) => spawnSync(process.execPath, [new URL('./sync-history.ts', import.meta.url).pathname, ...a], { encoding: 'utf8', env: { ...process.env, GRAPH_ASSAY_ISOLATION: 'none' } });
  const fake = path.join(tmp, 'build'); fs.writeFileSync(fake, '');
  const held = cli(fake, 'httpx'); assert.equal(held.status, 2); assert.match(held.stderr, /httpx is a heldout repository/);
  const none = cli(fake, 'nosuch'); assert.equal(none.status, 2); assert.match(none.stderr, /unknown repository nosuch \(requests, click, mux, ky, express, or dev\)/);
  for (const bad of [['--steps', '0'], ['--depth', '1'], ['--steps', 'x']]) assert.equal(cli(fake, 'dev', ...bad).status, 2, bad.join(' '));
  const docker = cli(fake, 'dev'); assert.equal(docker.status, 2); assert.match(docker.stderr, /runs only under Docker isolation/);
  assert.match(cli('default').stderr, /usage: .*sync-history\.ts \[--subject code-graph-rag \| code-review-graph \| codegraph\]/);
});

sandbox.remove(tmp);
console.log(`sync-history-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
