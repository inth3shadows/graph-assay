#!/usr/bin/env node
// Hermetic check that oracle/run.sh indexes a Python repo against the source checkout's .venv (#4): the
// clone it indexes never holds one. Stand-ins for scip-python and scip; the subject has no build that
// runs, so the oracle scores an empty snapshot (SPEC §8) and only the indexing step matters.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockTree } from '../lib/npm-tree.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
// The stand-in scip-python records each run outside any sandbox mount; isolation is sandboxed-test.ts's.
process.env.GRAPH_ASSAY_INDEX_ISOLATION = 'none';
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-venv-')));
try {
  const put = (f: string, t = '', mode = 0o644) => { const p = path.join(tmp, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t, { mode }); return p; };
  const configs = path.join(tmp, 'configs'); fs.mkdirSync(configs);
  // in the npm tree of this checkout's lock, where oracle/run.sh reads it (lib/npm-tree.ts)
  const tree = `tools/${lockTree()}/node_modules`;
  put(`${tree}/@sourcegraph/scip-python/package.json`, '{"version":"0.0.0"}');
  // Records the project it was given and each run.
  put(`${tree}/.bin/scip-python`, `#!/usr/bin/env node
const fs=require('node:fs');const a=process.argv;fs.writeFileSync(a[a.indexOf('--output')+1],'index');
const d=${JSON.stringify(configs)};fs.writeFileSync(d+'/'+fs.readdirSync(d).length+'.json',JSON.stringify({cfg:JSON.parse(fs.readFileSync('pyrightconfig.json','utf8')),files:fs.readdirSync('.')}));
`, 0o755);
  const scip = put('scip', '#!/bin/sh\necho \'{"documents":[]}\'\n', 0o755);
  const build = put('codegraph.js', 'process.exit(1);\n');
  const src = path.join(tmp, 'src');
  put('src/a.py', 'import dep\n');
  const git = (...a: string[]) => assert.equal(spawnSync('git', ['-C', src, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }).status, 0, `git ${a.join(' ')}`);
  git('init', '-q'); git('add', 'a.py'); git('commit', '-qm', 'x');
  const runs = () => fs.readdirSync(configs).length;
  const run = () => {
    const r = spawnSync('bash', [path.join(here, 'run.sh'), 't', src, 'python'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1',
      CGQA_SUBJECT: '', CODEGRAPH_BUILD: build, ORACLE_WORK: path.join(tmp, 'work'), ORACLE_SCIP_CACHE: path.join(tmp, 'scip-cache'), ORACLE_TOOLS: path.join(tmp, 'tools'), SCIP_BIN: scip, ORACLE_REDACT: '' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(fs.readFileSync(path.join(configs, `${runs() - 1}.json`), 'utf8'));
  };
  const without = run();
  assert.deepEqual([without.cfg.venvPath, without.cfg.venv], [undefined, undefined], 'no .venv: none is named');
  run(); assert.equal(runs(), 1, 'a second run without a .venv is a cache hit');

  const site = 'src/.venv/lib/python3.12/site-packages';
  put('src/.venv/pyvenv.cfg', 'version = 3.12.1\n'); put(`${site}/dep-1.0.dist-info/METADATA`);
  const withVenv = run();
  assert.equal(runs(), 2, 'a .venv is another cache key');
  assert.deepEqual([withVenv.cfg.venvPath, withVenv.cfg.venv], [src, '.venv'], 'the source checkout\'s .venv is named');
  assert.ok(!withVenv.files.includes('.venv'), 'the venv is never copied among the indexed files');
  assert.ok(!fs.existsSync(path.join(tmp, 'work/w-t/repo/.venv')), 'nor put in the clone the subject indexes');
  run(); assert.equal(runs(), 2, 'the same .venv is a cache hit');

  fs.renameSync(path.join(tmp, `${site}/dep-1.0.dist-info`), path.join(tmp, `${site}/dep-1.1.dist-info`));
  run(); assert.equal(runs(), 3, 'another version of a package is another cache key');
  put(`${site}/editable.pth`, '/one\n');
  run(); put(`${site}/editable.pth`, '/two\n');
  run(); assert.equal(runs(), 5, 'a path file and its contents are part of the cache key');
  put('src/.venv/pyvenv.cfg', 'version = 3.13.0\n');
  run(); assert.equal(runs(), 6, 'the interpreter version is part of the cache key');
  // An editable sibling (a path file naming a directory outside the checkout): its sources are in the key.
  put('sibling/sib/__init__.py', 'def f(): pass\n');
  put(`${site}/_sib.pth`, `${path.join(tmp, 'sibling')}\n`);
  run(); const sib = runs(); run();
  assert.equal(runs(), sib, 'an unchanged editable sibling is a cache hit');
  put('sibling/sib/__init__.py', 'def g(): pass\n');
  run(); assert.equal(runs(), sib + 1, 'an editable sibling\'s sources are part of the cache key');
  // A VCS editable pip put in the venv (an untracked directory of the checkout): its sources are in the key (W5).
  put('src/.venv/src/dep/dep/__init__.py', 'def a(): pass\n');
  put(`${site}/__editable__.dep-1.0.pth`, `${path.join(src, '.venv/src/dep')}\n`);
  run(); const vcs = runs();
  put('src/.venv/src/dep/dep/__init__.py', 'def b(): pass\n');
  run(); assert.equal(runs(), vcs + 1, 'an untracked editable inside the checkout is part of the cache key');
  // A directory only staged in the checkout is not in the indexed clone: its sources are in the key (X3).
  put('src/staged/st/__init__.py', 'def a(): pass\n'); git('add', 'staged');
  put(`${site}/_staged.pth`, `${path.join(src, 'staged')}\n`);
  run(); const staged = runs();
  put('src/staged/st/__init__.py', 'def b(): pass\n'); git('add', 'staged');
  run(); assert.equal(runs(), staged + 1, 'a staged, uncommitted editable is part of the cache key');
  git('rm', '-rq', '--cached', 'staged'); fs.rmSync(path.join(src, 'staged'), { recursive: true }); fs.rmSync(path.join(tmp, `${site}/_staged.pth`));
  // A path file naming a directory that cannot be entered is named in the warning (X6).
  if (process.getuid?.() !== 0) {
    const shut = path.join(tmp, 'shut'); fs.mkdirSync(shut, { recursive: true }); fs.chmodSync(shut, 0o600);
    put(`${site}/_shut.pth`, `${shut}\n`);
    try {
      const r = spawnSync('bash', [path.join(here, 'run.sh'), 't', src, 'python'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1',
        CGQA_SUBJECT: '', CODEGRAPH_BUILD: build, ORACLE_WORK: path.join(tmp, 'work'), ORACLE_SCIP_CACHE: path.join(tmp, 'scip-cache'), ORACLE_TOOLS: path.join(tmp, 'tools'), SCIP_BIN: scip, ORACLE_REDACT: '' } });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stderr, /cannot read .*shut /, 'the unreadable directory is named');
    } finally { fs.chmodSync(shut, 0o755); fs.rmSync(path.join(tmp, `${site}/_shut.pth`)); }
  }
  // A sibling directory that cannot be read is a named warning and part of the key, never an exit (W6).
  if (process.getuid?.() !== 0) {
    const locked = path.join(tmp, 'sibling/sib/locked'); fs.mkdirSync(locked, { recursive: true }); fs.chmodSync(locked, 0);
    try {
      const before = runs();
      const r = spawnSync('bash', [path.join(here, 'run.sh'), 't', src, 'python'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1',
        CGQA_SUBJECT: '', CODEGRAPH_BUILD: build, ORACLE_WORK: path.join(tmp, 'work'), ORACLE_SCIP_CACHE: path.join(tmp, 'scip-cache'), ORACLE_TOOLS: path.join(tmp, 'tools'), SCIP_BIN: scip, ORACLE_REDACT: '' } });
      assert.equal(r.status, 0, `an unreadable sibling directory stops run.sh: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /cannot read .*sibling/, 'and is named');
      assert.equal(runs(), before + 1, 'and changes the cache key');
    } finally { fs.chmodSync(locked, 0o755); fs.rmSync(locked, { recursive: true, force: true }); }
  }
  // An editable install of the project itself resolves to the indexed copy, never the source checkout.
  put('src/python/mypkg/__init__.py', 'def h(): pass\n'); git('add', 'python'); git('commit', '-qm', 'pkg');
  put(`${site}/_self.pth`, `${path.join(src, 'python')}\n`);
  const self = run();
  assert.deepEqual(self.cfg.extraPaths, ['python', 'src', '.'], 'the copy\'s directory an editable self-install names comes first');
  // A file the commit lacks inside a tracked editable directory (a generated `_version.py`, a submodule's
  // sources) is read from the checkout by pyright: it is in the key. A tracked file is read from the copy (Y5).
  put('src/python/mypkg/_version.py', 'v = 1\n');
  run(); const untracked = runs();
  put('src/python/mypkg/_version.py', 'v = 2\n');
  run(); assert.equal(runs(), untracked + 1, 'an untracked file in a tracked editable directory is part of the cache key');
  put('src/python/mypkg/__init__.py', 'def h2(): pass\n');
  run(); assert.equal(runs(), untracked + 1, 'an uncommitted edit of a tracked file is not (the copy holds the commit)');
  put('src/python/mypkg/__init__.py', 'def h(): pass\n'); fs.rmSync(path.join(src, 'python/mypkg/_version.py'));
  // A name that starts with `-` is a file, not an option; an unreadable one is named, never dropped (B3).
  put('src/python/-lead.py', 'v = 1\n'); put('src/python/zz.py', 'v = 1\n');
  run(); const lead = runs();
  put('src/python/-lead.py', 'v = 2\n');
  run(); assert.equal(runs(), lead + 1, 'an untracked file named -lead.py is part of the cache key');
  if (process.getuid?.() !== 0) {
    const shut = path.join(src, 'python/mypkg/a_gen.py'); fs.writeFileSync(shut, 'v = 1\n'); fs.chmodSync(shut, 0);
    try {
      const r = spawnSync('bash', [path.join(here, 'run.sh'), 't', src, 'python'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1',
        CGQA_SUBJECT: '', CODEGRAPH_BUILD: build, ORACLE_WORK: path.join(tmp, 'work'), ORACLE_SCIP_CACHE: path.join(tmp, 'scip-cache'), ORACLE_TOOLS: path.join(tmp, 'tools'), SCIP_BIN: scip, ORACLE_REDACT: '' } });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stderr, /cannot read \S*\/src\/python /, 'an unreadable untracked file is a named warning');
    } finally { fs.chmodSync(shut, 0o644); fs.rmSync(shut); }
  }
  fs.rmSync(path.join(src, 'python/-lead.py')); fs.rmSync(path.join(src, 'python/zz.py'));
  // scip-python.sh does not remap a directory whose path holds `"` or `\`: pyright reads all of it from the
  // checkout, so its tracked files are in the key too (B5).
  put('src/we"ird/wp/__init__.py', 'def a(): pass\n'); git('add', 'we"ird'); git('commit', '-qm', 'weird');
  put(`${site}/_weird.pth`, `${path.join(src, 'we"ird')}\n`);
  run(); const weird = runs();
  put('src/we"ird/wp/__init__.py', 'def b(): pass\n');
  run(); assert.equal(runs(), weird + 1, 'a tracked editable directory scip-python.sh cannot remap is keyed whole');
  fs.rmSync(path.join(tmp, `${site}/_weird.pth`));
  // An unreadable path file is a warning and part of the key, not a silent exit.
  if (process.getuid?.() !== 0) {
    const bad = put(`${site}/zz-bad.pth`, '/x\n'); fs.chmodSync(bad, 0);
    const before = runs();
    const r = spawnSync('bash', [path.join(here, 'run.sh'), 't', src, 'python'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1',
      CGQA_SUBJECT: '', CODEGRAPH_BUILD: build, ORACLE_WORK: path.join(tmp, 'work'), ORACLE_SCIP_CACHE: path.join(tmp, 'scip-cache'), ORACLE_TOOLS: path.join(tmp, 'tools'), SCIP_BIN: scip, ORACLE_REDACT: '' } });
    assert.equal(r.status, 0, `an unreadable path file stops run.sh: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /cannot read .*zz-bad\.pth/, 'and is named');
    assert.equal(runs(), before + 1, 'and changes the cache key');
    fs.chmodSync(bad, 0o644);
  }
  // #169: the indexer never sees a tool's config file, and a clone with files removed has a cache key of its own
  {const keys = () => fs.readdirSync(path.join(tmp, 'scip-cache')).filter((f) => f.endsWith('.scip')).length;
   put('src/codegraph.json', '{}'); put('src/.cgrignore', 'a.py\n'); git('add', 'codegraph.json', '.cgrignore'); git('commit', '-qm', 'tool configs');
   const before = keys(); const masked = run();
   assert.ok(!masked.files.includes('codegraph.json') && !masked.files.includes('.cgrignore'), `indexer saw a tool config: ${masked.files}`);
   assert.ok(masked.files.includes('a.py'));
   assert.deepEqual(fs.readFileSync(path.join(tmp, 'work/w-t/masked.txt'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)), ['.cgrignore', 'codegraph.json']);
   assert.equal(keys(), before + 1); const n = runs(); run(); assert.equal(runs(), n, 'the same masked clone is a cache hit');
   // S2 (PR #180 review): an index of this very commit made without the mask tag (as run.sh made before v8.2) is never
   // reused for the masked clone. run.sh's own text with the tag removed, run as run.sh ($0, so qa resolves).
   const script = fs.readFileSync(path.join(here, 'run.sh'), 'utf8');
   const untagged = script.replace(' $venv_state $mask_tag $npm_tag | sha256', ' $venv_state $npm_tag | sha256');
   assert.notEqual(untagged, script, 'the key line moved: update this test');
   fs.rmSync(path.join(tmp, 'scip-cache'), { recursive: true, force: true });
   const env = { ...process.env, NODE_NO_WARNINGS: '1', CGQA_SUBJECT: '', CODEGRAPH_BUILD: build, ORACLE_WORK: path.join(tmp, 'work'),
     ORACLE_SCIP_CACHE: path.join(tmp, 'scip-cache'), ORACLE_TOOLS: path.join(tmp, 'tools'), SCIP_BIN: scip, ORACLE_REDACT: '' };
   const old = spawnSync('bash', ['-c', untagged, path.join(here, 'run.sh'), 't', src, 'python'], { encoding: 'utf8', env });
   assert.equal(old.status, 0, old.stdout + old.stderr); assert.equal(keys(), 1);
   const tagged = spawnSync('bash', [path.join(here, 'run.sh'), 't', src, 'python'], { encoding: 'utf8', env });
   assert.equal(tagged.status, 0, tagged.stdout + tagged.stderr);
   assert.doesNotMatch(tagged.stdout, /SCIP cache hit/, 'the masked clone reused the unmasked commit\'s index');
   assert.equal(keys(), 2);}
  // S4 (PR #180 review): a path-file directory the commit holds only tool config in is gone from the masked clone, and pyright
  // reads it from the checkout: its untracked sources stay in the key, so editing one is another key.
  {put('src/gen/codegraph.json', '{}'); git('add', 'gen/codegraph.json'); git('commit', '-qm', 'gen holds only tool config');
   put('src/gen/made.py', 'def made(): pass\n'); put(`${site}/_gen.pth`, `${path.join(src, 'gen')}\n`);
   run(); const n = runs(); run(); assert.equal(runs(), n, 'unchanged: a cache hit');
   put('src/gen/made.py', 'def made(): return 2\n'); run(); assert.equal(runs(), n + 1, 'an edited untracked source under a masked-away directory is another key');}
  // Round 3 of PR #180: a path-file directory that is a submodule (a gitlink in the commit, an empty directory in the clone):
  // pyright reads its sources from the checkout, so editing one is another key.
  {const mod = path.join(tmp, 'mod'); put('mod/m.py', 'def m(): pass\n');
   const mgit = (...a: string[]) => assert.equal(spawnSync('git', ['-C', mod, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }).status, 0, `git ${a.join(' ')}`);
   mgit('init', '-q'); mgit('add', 'm.py'); mgit('commit', '-qm', 'm');
   git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', mod, 'sub'); git('commit', '-qm', 'submodule');
   put(`${site}/_sub.pth`, `${path.join(src, 'sub')}\n`);
   run(); const n = runs(); run(); assert.equal(runs(), n, 'unchanged: a cache hit');
   put('src/sub/m.py', 'def m(): return 3\n'); run(); assert.equal(runs(), n + 1, 'an edited source in a submodule path-file directory is another key');}
  // scip-python.sh writes its pyrightconfig.json on the host: one the repository tracks as a link is replaced, never written through.
  {const outside = put('outside.txt', 'kept');
   fs.symlinkSync(outside, path.join(src, 'pyrightconfig.json')); git('add', 'pyrightconfig.json'); git('commit', '-qm', 'linked pyright config');
   const linked = run();
   assert.equal(fs.readFileSync(outside, 'utf8'), 'kept', 'a tracked link is not written through');
   assert.deepEqual([linked.cfg.venvPath, linked.cfg.venv], [src, '.venv'], 'the indexer still gets the generated config');
   fs.rmSync(outside); git('commit', '-q', '--allow-empty', '-m', 'the link dangles');
   run(); assert.ok(!fs.existsSync(outside), 'nor a dangling one');
   fs.unlinkSync(path.join(src, 'pyrightconfig.json')); put('src/pyrightconfig.json', '{"extraPaths":["theirs"]}'); git('add', 'pyrightconfig.json'); git('commit', '-qm', 'plain pyright config');
   assert.ok(!run().cfg.extraPaths.includes('theirs'), 'a tracked plain one is replaced, as before');}
  console.log('ok    venv: run.sh indexes Python against the source checkout\'s .venv, and keys the SCIP cache on it');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
