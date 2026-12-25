#!/usr/bin/env node
// Hermetic check that tools/setup.sh gives code-graph-rag one venv per lock (#125): a changed lock gets a
// fresh venv-<hash> (earlier ones are removed once it is linked), the same lock reuses a venv whose python
// runs, a failed install keeps the working one, and `venv` links to the current one; and that --cgc does the same for
// CodeGraphContext with its parsers, checked by sha256 (#373). Stand-ins for python (it only makes the venv directory) and uname; nothing is installed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const real = path.resolve(here, '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-setup-')));
try {
  const put = (f: string, t: string, mode = 0o644) => { const p = path.join(tmp, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t, { mode }); return p; };
  // a copy of the pieces setup.sh reads, so the test can change the lock
  for (const f of ['tools/setup.sh', 'tools/pins-args', 'pins.env', 'lib/config.ts', 'lib/main.ts']) put(`qa/${f}`, fs.readFileSync(path.join(real, f), 'utf8'), 0o755);
  const lock = (t: string) => put('qa/docker/requirements.lock', t);
  const installs = path.join(tmp, 'installs');
  // python: reports 3.12, makes `-m venv DIR` holding a pip that logs each install and keeps the lock it was
  // given, and a cgr
  const py = put('bin/python3.12', `#!/bin/sh
case "$1" in
  -c) echo 3.12;;
  -V) echo Python 3.12.0;;
  -m) d=$3; mkdir -p "$d/bin"
    printf '#!/bin/sh\\necho "$0" >> ${installs}\\necho "$*" > "$(dirname "$0")/../args"\\nl=$(for a; do l=$a; done; echo $l)\\n! grep -q FAIL "$l" || exit 1\\ncp "$l" "$(dirname "$0")/../lock"\\n' > "$d/bin/pip"
    printf '#!/bin/sh\\n' > "$d/bin/cgr"; cp "$d/bin/cgr" "$d/bin/cgc"; printf '#!/bin/sh\\nexit 0\\n' > "$d/bin/python"; chmod +x "$d/bin/pip" "$d/bin/cgr" "$d/bin/cgc" "$d/bin/python";;
esac
`, 0o755);
  put('bin/uname', '#!/bin/sh\n[ "$1" = -m ] && echo x86_64 || echo Linux\n', 0o755);
  const subjects = path.join(tmp, 'subjects');
  const env = { ...process.env, PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, GRAPH_ASSAY_SETUP_PYTHON: py, CGQA_SUBJECTS: subjects, XDG_CONFIG_HOME: path.join(tmp, 'cfg') };
  const setup = () => {
    const r = spawnSync('bash', [path.join(tmp, 'qa/tools/setup.sh'), '--no-codegraph', '--no-cbm', '--no-crg', '--no-scip', '--no-sandbox'], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.stdout;
  };
  const cgr = path.join(subjects, 'cgr');
  const venvs = () => fs.readdirSync(cgr).filter((n) => /^venv-[0-9a-f]{12}$/.test(n)).sort();
  const count = () => (fs.existsSync(installs) ? fs.readFileSync(installs, 'utf8').trim().split('\n').length : 0);

  const lockA = 'a==1 --hash=sha256:aa\nb==1 --hash=sha256:bb\n';
  lock(lockA);
  setup();
  const [first, ...none] = venvs();
  assert(first, 'a venv-<hash> directory exists');
  assert.deepEqual(none, [], 'one venv after the first run');
  assert.equal(fs.readlinkSync(path.join(cgr, 'venv')), first, '`venv` links to the lock venv');
  assert(fs.existsSync(path.join(cgr, 'venv/bin/cgr')), 'the consumer path cgr/venv/bin/cgr resolves');
  assert.equal(count(), 1);

  // the same lock reuses its venv
  assert.match(setup(), /already installed from this lock/);
  assert.deepEqual(venvs(), [first]); assert.equal(count(), 1, 'no second install');

  // a venv whose interpreter no longer runs is rebuilt, not reused
  fs.writeFileSync(path.join(cgr, first, 'bin/python'), '#!/bin/sh\nexit 127\n', { mode: 0o755 });
  assert.doesNotMatch(setup(), /already installed/, 'a venv whose python fails is reused');
  assert.equal(count(), 2);

  // a failed install keeps `venv` on the working venv, which stays in place
  lock('a==1 --hash=sha256:aa\nFAIL\n');
  const failed = spawnSync('bash', [path.join(tmp, 'qa/tools/setup.sh'), '--no-codegraph', '--no-cbm', '--no-crg', '--no-scip', '--no-sandbox'], { encoding: 'utf8', env });
  assert.notEqual(failed.status, 0, 'a failed pip install exits 0');
  assert.equal(fs.readlinkSync(path.join(cgr, 'venv')), first, 'a failed install moved `venv`');
  assert(fs.existsSync(path.join(cgr, first, 'bin/cgr')), 'a failed install removed the working venv');

  // a lock that drops a package gets a different venv, `venv` moves, and the earlier venvs are removed
  const lockB = 'a==1 --hash=sha256:aa\n';
  lock(lockB);
  setup();
  const [second, ...rest] = venvs();
  assert.deepEqual(rest, [], `earlier venvs are removed: ${venvs()}`);
  assert.notEqual(second, first);
  assert.equal(fs.readlinkSync(path.join(cgr, 'venv')), second);
  assert.equal(fs.readFileSync(path.join(cgr, second, 'lock'), 'utf8'), lockB);

  // going back to the first lock: the same directory name again (a hash of the lock), installed afresh
  lock(lockA);
  setup();
  assert.equal(fs.readlinkSync(path.join(cgr, 'venv')), first); assert.deepEqual(venvs(), [first]);

  // an install from before this scheme (a plain venv directory) is replaced once the new one works
  fs.rmSync(path.join(cgr, 'venv'));
  fs.mkdirSync(path.join(cgr, 'venv/bin'), { recursive: true }); fs.writeFileSync(path.join(cgr, 'venv/old-marker'), 'x');
  lock('c==1 --hash=sha256:cc\n');
  setup();
  assert(fs.lstatSync(path.join(cgr, 'venv')).isSymbolicLink()); assert(!fs.existsSync(path.join(cgr, 'venv/old-marker')));

  // --cgc (#373): CodeGraphContext and its parsers, only when asked for. The stand-in curl copies a prepared archive and logs
  // the address; the stand-in zstd passes a plain tar through.
  const cgc = path.join(subjects, 'codegraphcontext');
  assert(!fs.existsSync(cgc), 'nothing of CodeGraphContext is installed without --cgc');
  put('parsers/libtree_sitter_x.so', 'one');
  const archive = path.join(tmp, 'parsers.tar.zst'), curls = path.join(tmp, 'curls');
  const pack = () => { assert.equal(spawnSync('tar', ['cf', archive, '-C', path.join(tmp, 'parsers'), '.']).status, 0); return createHash('sha256').update(fs.readFileSync(archive)).digest('hex'); };
  const sum = (hex: string) => put('qa/docker/cgc-parsers.sha256', `${hex}  parsers-linux-x86_64.tar.zst\n`);
  const cgcLock = (extra = '') => put('qa/docker/cgc-requirements.lock', `codegraphcontext==0.0.1 \\\n    --hash=sha256:aa\ntree-sitter-language-pack==9.8.7 \\\n    --hash=sha256:bb\n${extra}`);
  put('bin/curl', `#!/bin/sh\nwhile [ $# -gt 0 ]; do case $1 in -o) out=$2; shift;; https:*) echo "$1" >> ${curls};; esac; shift; done\ncp ${archive} "$out"\n`, 0o755);
  const zstd = put('bin/zstd', '#!/bin/sh\nfor a; do f=$a; done\ncat "$f"\n[ -z "$ZSTD_FAILS" ]\n', 0o755);
  const tmpdir = path.join(tmp, 'tmpdir'); fs.mkdirSync(tmpdir);
  const setupCgc = (e: Record<string, string> = {}, ...more: string[]) => spawnSync('bash', [path.join(tmp, 'qa/tools/setup.sh'), '--cgc', '--no-codegraph', '--no-cgr', '--no-cbm', '--no-crg', '--no-scip', '--no-sandbox', ...more], { encoding: 'utf8', env: { ...env, TMPDIR: tmpdir, ...e } });
  const cgcVenvs = () => fs.readdirSync(cgc).filter((n) => n !== 'venv').sort();
  const works = (r: ReturnType<typeof setupCgc>) => { assert.equal(r.status, 0, r.stderr + r.stdout); return r.stdout; };

  // a wrong checksum stops it before anything is linked, and leaves nothing behind
  const good = pack();
  sum('0'.repeat(64)); cgcLock();
  let bad = setupCgc();
  assert.equal(bad.status, 1, bad.stdout); assert.match(bad.stderr, /parsers checksum mismatch: got [0-9a-f]{64}/);
  assert(!fs.existsSync(path.join(cgc, 'venv')), 'a wrong parser checksum links a venv');

  sum(good); works(setupCgc());
  const c1 = fs.readlinkSync(path.join(cgc, 'venv'));
  assert.match(c1, /^venv-[0-9a-f]{12}$/); assert.deepEqual(cgcVenvs(), [c1]);
  assert.equal(fs.readFileSync(path.join(cgc, 'venv/parsers/libtree_sitter_x.so'), 'utf8'), 'one');
  // the parsers' version comes from the lock, so the two cannot disagree
  assert.match(fs.readFileSync(curls, 'utf8').trim().split('\n').pop()!, /\/tree-sitter-language-pack\/releases\/download\/v9\.8\.7\/parsers-linux-x86_64\.tar\.zst$/);
  assert.match(fs.readFileSync(path.join(cgc, 'venv/args'), 'utf8'), /--no-deps --only-binary=:all: --require-hashes/);
  const downloads = () => fs.readFileSync(curls, 'utf8').trim().split('\n').length;
  const before = downloads();
  assert.match(works(setupCgc()), /already installed from this lock/); assert.equal(downloads(), before, 'the same pins download again');

  // a failed install or a wrong checksum keeps the working one; new parsers alone give a new venv
  cgcLock('FAIL\n'); assert.notEqual(setupCgc().status, 0); assert.equal(fs.readlinkSync(path.join(cgc, 'venv')), c1);
  cgcLock(); put('parsers/libtree_sitter_x.so', 'two');
  const next = pack();
  sum('1'.repeat(64)); bad = setupCgc(); assert.equal(bad.status, 1); assert.equal(fs.readlinkSync(path.join(cgc, 'venv')), c1);
  assert(fs.existsSync(path.join(cgc, 'venv/bin/cgc')), 'a failed install removed the working venv');
  sum(next); works(setupCgc());
  const c2 = fs.readlinkSync(path.join(cgc, 'venv'));
  assert.notEqual(c2, c1); assert.deepEqual(cgcVenvs(), [c2], 'earlier and failed venvs are removed');
  assert.equal(fs.readFileSync(path.join(cgc, 'venv/parsers/libtree_sitter_x.so'), 'utf8'), 'two');

  // review of c7109c5: a linked install that lost a part is rebuilt, and is not linked until it is whole, so a rebuild that
  // fails (here zstd, after writing everything) is not taken for an install by the next run
  const link = path.join(cgc, 'venv'), linked = () => fs.lstatSync(link, { throwIfNoEntry: false }) !== undefined;
  const damage: [string, () => void][] = [['parsers', () => fs.rmSync(path.join(link, 'parsers'), { recursive: true })],
    ['bin/cgc', () => fs.rmSync(path.join(link, 'bin/cgc'))], ['a python that runs', () => fs.writeFileSync(path.join(link, 'bin/python'), '#!/bin/sh\nexit 1\n')]];
  for (const [what, lose] of damage) {
    lose();
    const dry = works(setupCgc({}, '--dry-run')); assert.match(dry, /would run: install /); assert.equal(fs.readlinkSync(link), c2, '--dry-run changed the link');
    assert.notEqual(setupCgc({ ZSTD_FAILS: '1' }).status, 0, 'a failed unpack passes'); assert(!linked(), `without ${what}: a failed rebuild is linked`);
    fs.writeFileSync(path.join(cgc, c2, 'stray'), 'left by the failed run');
    assert.doesNotMatch(works(setupCgc()), /already installed/, `without ${what}: taken for an install`);
    assert.equal(fs.readlinkSync(link), c2); assert(fs.existsSync(path.join(link, 'parsers/libtree_sitter_x.so')));
    assert(!fs.existsSync(path.join(link, 'stray')), 'a rebuild keeps files of the failed one');
  }
  assert.deepEqual(fs.readdirSync(tmpdir), [], 'temporary folders are left behind');
  // a `tmp` in the caller's environment is not ours to delete
  const mine = path.join(tmp, 'mine'); put('mine/file', 'x'); fs.rmSync(link);
  works(setupCgc({ tmp: mine })); assert(fs.existsSync(path.join(mine, 'file')), "the caller's $tmp was deleted");
  // a plain directory in the link's place is replaced
  fs.rmSync(link); put('subjects/codegraphcontext/venv/old', 'x');
  works(setupCgc()); assert(fs.lstatSync(link).isSymbolicLink(), 'a plain venv directory is kept'); assert.equal(fs.readlinkSync(link), c2);
  // another interpreter gets a venv of its own
  const py2 = put('bin2/python3.12', fs.readFileSync(py, 'utf8'), 0o755);
  works(setupCgc({ GRAPH_ASSAY_SETUP_PYTHON: py2 })); assert.notEqual(fs.readlinkSync(link), c2);

  // its gates run before the first install: the platform, Python 3.12, and zstd
  const py13 = put('bin3/python3', fs.readFileSync(py, 'utf8').replace('echo 3.12;;', 'echo 3.13;;'), 0o755);
  bad = setupCgc({ GRAPH_ASSAY_SETUP_PYTHON: py13 }); assert.equal(bad.status, 1); assert.match(bad.stderr, /CodeGraphContext .*Python 3\.12 on Linux x86_64/);
  put('bin/uname', '#!/bin/sh\n[ "$1" = -m ] && echo aarch64 || echo Linux\n', 0o755);
  bad = setupCgc(); assert.equal(bad.status, 1); assert.match(bad.stderr, /CodeGraphContext .*Python 3\.12 on Linux x86_64/);
  put('bin/uname', '#!/bin/sh\n[ "$1" = -m ] && echo x86_64 || echo Linux\n', 0o755);
  fs.rmSync(zstd);
  // a PATH with every tool but zstd
  const only = path.join(tmp, 'only'); fs.mkdirSync(only);
  for (const d of (env.PATH ?? '').split(':').reverse()) for (const n of fs.existsSync(d) ? fs.readdirSync(d) : [])
    if (n !== 'zstd') { fs.rmSync(path.join(only, n), { force: true }); fs.symlinkSync(path.join(d, n), path.join(only, n)); }
  const n0 = downloads();
  bad = setupCgc({ PATH: only }); assert.equal(bad.status, 1, bad.stdout); assert.match(bad.stderr, /needs the zstd program/); assert.equal(downloads(), n0);
  console.log('setup-test: ok');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
