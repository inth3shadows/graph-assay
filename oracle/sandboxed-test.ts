// oracle/sandboxed.ts and the indexer scripts that use it (#8): option parsing, the environment and exit
// status passed through (backend none, hermetic), every SCIP indexer in run.sh and scip-python.sh run
// through it, scip-java's container hardened and pinned, and scip-python-env.py still scip-python's own.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { config } from '../lib/config.ts';
import { parse } from './sandboxed.ts';

const here = import.meta.dirname;
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };

check('parse: mounts resolved, K=V environment, memory, the indexer after `--`', () => {
  const o = parse(['--ro', 'a', '--rw', '/w', '--env', 'GOFLAGS=', '--env', 'X=a=b', '--memory', '8g', '--nice', '--', '/bin/x', '--ro', 'y']);
  assert.deepEqual(o.ro, [path.resolve('a')]); assert.deepEqual(o.rw, ['/w']);
  assert.deepEqual(o.env, { GOFLAGS: '', X: 'a=b' }); assert.equal(o.memory, '8g'); assert.equal(o.nice, true);
  assert.deepEqual(o.argv, ['/bin/x', '--ro', 'y']);
});

check('parse: refuses an unknown option, a missing value, `=V` and an indexer not given by absolute path', () => {
  assert.throws(() => parse(['--net', '--', '/bin/x']), /unknown option --net/);
  assert.throws(() => parse(['--ro']), /--ro needs a value/);
  assert.throws(() => parse(['--env', '=v', '--', '/bin/x']), /--env takes K=V/);
  assert.throws(() => parse(['--', 'x']), /absolute path/);
  assert.throws(() => parse(['--ro', '/a']), /absolute path/);
});

check('the indexer gets PATH, locale and the given --env only, and its exit status; stderr names the isolation', () => {
  const r = spawnSync(process.execPath, [path.join(here, 'sandboxed.ts'), '--env', 'GIVEN=1', '--', '/bin/sh', '-c', 'echo "$GIVEN:${GA_SECRET:-none}:${PATH:+path}"; exit 3'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, GA_SECRET: 'x', GRAPH_ASSAY_ISOLATION: 'none' } });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(r.stdout.trim(), '1:none:path');
  assert.match(r.stderr, /indexer isolation: none/);
});

// A shell command with its continuation lines joined.
const commands = (file: string) => fs.readFileSync(path.join(here, file), 'utf8').replace(/\\\n\s*/g, ' ').split('\n');
check('run.sh and scip-python.sh run scip-typescript, scip-go and scip-python through sandboxed.ts, writing a fresh dir', () => {
  const lines = [...commands('run.sh'), ...commands('scip-python.sh')];
  for (const re of [/scip-typescript" index/, /"\$tools\/scip-go" --output/, /scip-python" index/]) {
    const hits = lines.filter((l) => re.test(l) && !/^\s*#/.test(l));
    assert.equal(hits.length, 1, `${re}: ${hits.length} invocations`);
    assert.match(hits[0], /sandboxed(\.ts"?|\[@\]})/, `${re} runs outside the sandbox`);
    assert.match(hits[0], /--output "\$(w\/scip-out|box\/out)\/index\.scip"/, `${re} writes outside its own output dir`);
  }
});

check('scip-java runs without capabilities or new privileges, with bounded processes and memory, from a digest-pinned image', () => {
  const s = commands('scip-java.sh').join('\n');
  for (const f of ['--cap-drop ALL', '--security-opt no-new-privileges', '--pids-limit 4096', '--memory "$mem" --memory-swap "$mem"']) assert.ok(s.includes(f), f);
  assert.match(s, /^image=sourcegraph\/scip-java:[0-9.]+@sha256:[0-9a-f]{64}$/m);
});

// The probe is copied from the installed scip-python; skipped where the tools are not installed (CI).
const dist = path.join(config.tools, 'node_modules', '@sourcegraph', 'scip-python', 'dist', 'scip-python.js');
if (fs.existsSync(dist)) {
  check('scip-python-env.py is the installed scip-python\'s own package probe, below its header', () => {
    const m = /s="(#!\/usr\/bin\/env python3\\nimport sys[\s\S]*?)";a\.writeFileSync/.exec(fs.readFileSync(dist, 'utf8'));
    assert.ok(m, 'the probe script is no longer where scip-python kept it: re-check --environment (#8)');
    const theirs: string = JSON.parse(`"${m![1]}"`);
    const ours = fs.readFileSync(path.join(here, 'scip-python-env.py'), 'utf8').split('\n').filter((l, i) => i === 0 || !l.startsWith('# ')).join('\n');
    assert.equal(ours, theirs);
  });
} else console.log('skip  scip-python-env.py against scip-python (no tools install)');

console.log(`${n}/${n} sandboxed checks`);
