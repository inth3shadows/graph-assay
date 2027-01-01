#!/usr/bin/env node
// Hermetic checks for differential/scored-builds.ts: the refusals made before anything runs, the side manifests
// scored.ts checks, and runBoth with a stand-in oracle runner (one build per side, one shared SCIP cache, a repo the
// runner fails on making that side `failed` and the comparison incomplete).
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DROP, plan, run, runBoth, sideManifest } from './scored-builds.ts';
import { checkManifests, compareRuns, Refused } from './scored.ts';

let n = 0;
const check = (name, fn) => { fn(); n++; console.log(`ok    ${name}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-scored-builds-'));
const row = (name, language = 'python', setup = '-') => ({ name, url: `https://example.invalid/${name}.git`, sha: 'a'.repeat(40), language, license: 'MIT', split: 'dev', category: 'x', setup, exclude: [] });
const clone = (dir, name) => fs.mkdirSync(path.join(dir, name, '.git'), { recursive: true });
const atPin = () => 'a'.repeat(40); // every fake clone is at its row's pin

try {
  check('plan: a missing clone, an unknown language or setup, and an npm row without its lock are refused', () => {
    const repos = path.join(tmp, 'repos'); for (const r of ['a', 'b', 'c', 'd']) clone(repos, r);
    assert.deepEqual(plan([row('a'), row('b', 'go'), row('c', 'javascript')], repos, undefined, atPin).map((r) => r.lang), ['python', 'go', 'ts']);
    assert.throws(() => plan([row('zz')], repos, undefined, atPin), (e) => e instanceof Refused && /no clone/.test(e.message));
    assert.throws(() => plan([{ ...row('a'), split: 'reserve' }], repos, undefined, atPin), (e) => e instanceof Refused && /a: a reserve is closed/.test(e.message)); // #392
    assert.throws(() => plan([row('a', 'cobol')], repos, undefined, atPin), (e) => e instanceof Refused && /no oracle runner/.test(e.message));
    // review C10: a name every object inherits is no language
    assert.throws(() => plan([row('a', 'constructor')], repos, undefined, atPin), (e) => e instanceof Refused && /no oracle runner/.test(e.message));
    // review C3: the manifest records the pin, so a clone elsewhere is refused, not indexed
    assert.throws(() => plan([row('a')], repos, undefined, () => 'b'.repeat(40)), (e) => e instanceof Refused && new RegExp(`at ${'b'.repeat(40)}, not its pin`).test(e.message));
    // without the stub: a fake .git is no repository, and the refusal says what git said
    assert.throws(() => plan([row('a')], repos), (e) => e instanceof Refused && /is at no commit \(git: fatal: /.test(e.message));
    assert.throws(() => plan([row('a', 'python', 'pip')], repos, undefined, atPin), (e) => e instanceof Refused && /unknown setup/.test(e.message));
    const root = path.join(tmp, 'root'); fs.mkdirSync(path.join(root, 'docker'), { recursive: true });
    assert.throws(() => plan([row('d', 'typescript', 'npm')], repos, root, atPin), (e) => e instanceof Refused && /docker\/d-package-lock.json/.test(e.message));
    fs.writeFileSync(path.join(root, 'docker', 'd-package-lock.json'), '{}');
    assert.equal(plan([row('d', 'typescript', 'npm')], repos, root, atPin)[0].lang, 'ts');
  });

  check('sideManifest: two sides from one checkout pass scored.ts\'s checks; a failed side says so', () => {
    const rows = [row('a')];
    const b = sideManifest(rows, 'complete', [], '/b/codegraph.js'); const h = sideManifest(rows, 'complete', [], '/h/codegraph.js');
    assert.ok(Object.keys(b.files).includes('oracle/oracle.ts') && Object.keys(b.files).includes('lib/scip.ts'));
    assert.ok(!Object.keys(b.files).some((f) => f.startsWith('lib/subjects/')));
    assert.deepEqual(b.repos, [{ name: 'a', sha: 'a'.repeat(40) }]);
    const said = checkManifests(b, h);
    assert.match(said, /same SCIP tool versions, repo pins and oracle code/);
    const f = sideManifest(rows, 'failed', ['a: run.sh exited 1'], '/h/codegraph.js');
    assert.equal(f.status, 'failed'); assert.deepEqual(f.failures, ['a: run.sh exited 1']);
    assert.equal('failures' in b, false);
  });

  check('runBoth: each side runs its own build into its own work dir with one SCIP cache; a failing repo makes the comparison incomplete', () => {
    const repos = path.join(tmp, 'rb-repos'); for (const r of ['a', 'b']) clone(repos, r);
    const builds = path.join(tmp, 'builds'); fs.mkdirSync(builds);
    const oldJs = path.join(builds, 'old.js'); const newJs = path.join(builds, 'new.js'); fs.writeFileSync(oldJs, ''); fs.writeFileSync(newJs, '');
    // Stand-in for oracle/run.sh: records its env, writes one forward site whose verdict depends on the build, and
    // fails on repo b with the new build.
    const stub = path.join(tmp, 'stub.sh');
    fs.writeFileSync(stub, `#!/usr/bin/env bash
set -eu
cd "$2" # as oracle/run.sh changes directory: a relative ORACLE_WORK or cache would land in the wrong place
w="$ORACLE_WORK/w-$1"; mkdir -p "$w"
echo "$CODEGRAPH_BUILD $ORACLE_SCIP_CACHE \${ORACLE_MODE:-unset} $3" > "$w/env.txt"
case "$CODEGRAPH_BUILD" in *new.js) k='wrong-target|calls|exact|method>method'; t='x.py:g:9';; *) k='ok|calls|exact|method>method'; t='x.py:f:3';; esac
[ "$1" = b ] && [ "\${CODEGRAPH_BUILD##*/}" = new.js ] && exit 7
printf '{"spec":"SPEC v8.2","subject":"codegraph","sites":[{"site":"x.py:1","name":"f","key":"%s","target":"%s"}]}' "$k" "$t" > "$w/out.json"
`);
    const out = path.join(tmp, 'rb-out');
    const prev = process.env.ORACLE_MODE; process.env.ORACLE_MODE = 'missing'; // a caller's oracle switch is never inherited
    let times;
    // --out as CI passes it: a bare name, relative to the caller's working directory
    const cwd = process.cwd(); process.chdir(tmp);
    try { times = runBoth(oldJs, newJs, plan([row('a'), row('b', 'go')], repos, undefined, atPin), path.basename(out), stub); } finally {
      process.chdir(cwd); if (prev === undefined) delete process.env.ORACLE_MODE; else process.env.ORACLE_MODE = prev;
    }
    assert.deepEqual(Object.keys(times).sort(), ['base/a', 'base/b', 'head/a', 'head/b']);
    const env = (side, r) => fs.readFileSync(path.join(out, side, 'work', `w-${r}`, 'env.txt'), 'utf8').trim().split(' ');
    assert.deepEqual(env('base', 'a'), [oldJs, path.join(out, 'scip'), 'unset', 'python']);
    assert.deepEqual(env('head', 'a'), [newJs, path.join(out, 'scip'), 'unset', 'python']);
    assert.equal(env('head', 'b')[3], 'go');
    const mb = JSON.parse(fs.readFileSync(path.join(out, 'base', 'manifest.json'), 'utf8'));
    const mh = JSON.parse(fs.readFileSync(path.join(out, 'head', 'manifest.json'), 'utf8'));
    assert.equal(mb.status, 'complete'); assert.equal(mh.status, 'failed');
    assert.match(mh.failures.join(), /^b: stub\.sh exited 7 \(logs\/oracle-head-b\.log\)$/);
    assert.ok(fs.existsSync(path.join(out, 'logs', 'oracle-head-b.log')));
    const r = compareRuns(path.join(out, 'base'), path.join(out, 'head'));
    assert.equal(r.dirs['w-a'].counts.forward.regressed, 1);
    assert.ok(r.incomplete.some((x) => /status failed/.test(x)), r.incomplete.join('; '));
    assert.ok(r.incomplete.some((x) => /w-b/.test(x)), r.incomplete.join('; '));
  });
  check('review C6-C8: run() names a spawn error and a signal; npm leftovers are removed; no inherited failure switch', () => {
    const log = path.join(tmp, 'run.log');
    assert.equal(run('true', [], log), null);
    assert.equal(run('bash', ['-c', 'exit 3'], log), 'exited 3');
    assert.match(fs.readFileSync(log, 'utf8'), /scored-builds: bash exited 3/);
    assert.equal(run('/nonexistent/npm', [], log), 'failed to run (ENOENT)');
    assert.equal(run('bash', ['-c', 'kill -TERM $$'], log), 'killed by SIGTERM');
    assert.ok(DROP.includes('ORACLE_SUBJECT_FAILED') && DROP.includes('ORACLE_STEP') && DROP.includes('GRAPH_ASSAY_INDEX_RO'));
    // an npm row with a stand-in npm: the lock and node_modules it adds to the shared clone are gone afterwards,
    // a file the clone already had stays
    const repos = path.join(tmp, 'npm-repos'); fs.mkdirSync(path.join(repos, 'ky'), { recursive: true });
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: path.join(repos, 'ky') }).status, 0); fs.writeFileSync(path.join(repos, 'ky', 'kept.txt'), 'x');
    // what an interrupted run left (an untracked lock, node_modules) is removed too
    fs.writeFileSync(path.join(repos, 'ky', 'package-lock.json'), 'stale'); fs.mkdirSync(path.join(repos, 'ky', 'node_modules', 'old'), { recursive: true });
    const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'npm'), '#!/usr/bin/env bash\n[[ " $* " == *" --git=git "* ]] || exit 9 # a repository\'s .npmrc can name another program\nmkdir -p node_modules/x\n', { mode: 0o755 });
    const stub = path.join(tmp, 'ok.sh'); fs.writeFileSync(stub, '#!/usr/bin/env bash\n[ -z "${ORACLE_SUBJECT_FAILED:-}" ] || exit 8\n[ -d "$2/node_modules/x" ] || exit 9\nmkdir -p "$ORACLE_WORK/w-$1"\n');
    const js = path.join(tmp, 'b.js'); fs.writeFileSync(js, '');
    const prev = process.env.PATH; process.env.PATH = `${bin}:${prev}`;
    process.env.ORACLE_SUBJECT_FAILED = '1';
    try { runBoth(js, js, plan([row('ky', 'typescript', 'npm')], repos, undefined, atPin), path.join(tmp, 'npm-out'), stub); } finally { process.env.PATH = prev; delete process.env.ORACLE_SUBJECT_FAILED; }
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'npm-out', 'base', 'manifest.json'), 'utf8')).status, 'complete');
    // a lock the clone tracks is refused, never overwritten or removed
    const real = path.join(tmp, 'tracked', 'ky'); fs.mkdirSync(real, { recursive: true });
    const g = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: real }).status, 0, a.join(' '));
    g('init', '-q'); fs.writeFileSync(path.join(real, 'package-lock.json'), 'mine'); g('add', 'package-lock.json'); g('commit', '-qm', 'x');
    assert.throws(() => runBoth(js, js, plan([row('ky', 'typescript', 'npm')], path.dirname(real), undefined, atPin), path.join(tmp, 'npm-out2'), stub),
      (e) => e instanceof Refused && /ky: package-lock.json is tracked in the clone/.test(e.message));
    assert.equal(fs.readFileSync(path.join(real, 'package-lock.json'), 'utf8'), 'mine');
    // git that cannot answer is no answer: refused, nothing overwritten (a .git that is a file, not a repository)
    const broken = path.join(tmp, 'broken', 'ky'); fs.mkdirSync(broken, { recursive: true }); fs.writeFileSync(path.join(broken, '.git'), 'gitdir: /nonexistent');
    fs.writeFileSync(path.join(broken, 'package-lock.json'), 'theirs');
    assert.throws(() => runBoth(js, js, [{ ...row('ky', 'typescript', 'npm'), dir: broken, lang: 'ts' }], path.join(tmp, 'npm-out3'), stub),
      (e) => e instanceof Refused && /git could not say whether package-lock.json is tracked/.test(e.message));
    assert.equal(fs.readFileSync(path.join(broken, 'package-lock.json'), 'utf8'), 'theirs');
    assert.deepEqual(fs.readdirSync(path.join(repos, 'ky')).sort(), ['.git', 'kept.txt']);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`scored-builds-test: ${n} checks passed`);
