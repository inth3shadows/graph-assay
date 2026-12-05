#!/usr/bin/env node
// Hermetic check that tools/setup.sh gives code-graph-rag one venv per lock (#125): a changed lock gets a
// fresh venv-<hash> (earlier ones are removed once it is linked), the same lock reuses a venv whose python
// runs, a failed install keeps the working one, and `venv` links to the current one. Stand-ins for python (it only makes the venv directory) and uname; nothing is installed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
    printf '#!/bin/sh\\necho "$0" >> ${installs}\\nl=$(for a; do l=$a; done; echo $l)\\n! grep -q FAIL "$l" || exit 1\\ncp "$l" "$(dirname "$0")/../lock"\\n' > "$d/bin/pip"
    printf '#!/bin/sh\\n' > "$d/bin/cgr"; printf '#!/bin/sh\\nexit 0\\n' > "$d/bin/python"; chmod +x "$d/bin/pip" "$d/bin/cgr" "$d/bin/python";;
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
  console.log('setup-test: ok');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
