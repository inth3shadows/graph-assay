#!/usr/bin/env node
// answers/stage.ts with stub steps: no tool build, no network. Each stub writes what the real step would leave behind.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readRepos } from '../differential/builds.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import { workSuffix } from '../lib/subjects/names.ts';
import { BUILDS, DESCRIPTION, differentAnswers, goModules, sampleDifference, spawnStep, stage, stepEnv } from './stage.ts';
import type { Exec, Step } from './stage.ts';

const qa = path.dirname(import.meta.dirname);
const CORPUS = path.join(qa, 'corpus', 'v4.txt');
const FROZEN = path.join(import.meta.dirname, 'heldout-v4-sample.json');
const ALL = ['codegraph', 'code-graph-rag', 'codebase-memory-mcp', 'code-review-graph'];
const NON_CODEGRAPH = ALL.slice(1);
const pinned = readRepos(CORPUS);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-stage-test-'));
const write = (file: string, data: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data)); };
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
let checks = 0;
const check = (name: string, fn: () => void) => { try { fn(); checks++; } catch (e) { console.error(`FAIL  ${name}`); throw e; } };

const VERSIONS = { codegraph: BUILDS.codegraph.version, cgr: '0.7.180', cbm: '0.12.1', crg: '2.4.0', cgrGo: 'go version go1.27.2 linux/amd64' };
let runs = 0;
/** A finished run directory over `names`; `more` goes into its manifest. */
function makeRun(split: 'dev' | 'heldout', names = pinned.filter((r) => r.split === split).map((r) => r.name), versions: Record<string, unknown> = VERSIONS, more: object = {}) {
  const run = path.join(tmp, `run${runs++}`);
  const rows = pinned.filter((r) => names.includes(r.name));
  write(path.join(run, 'corpus-v4.txt'), fs.readFileSync(CORPUS, 'utf8').split('\n').filter((l) => names.includes(l.split(/\s+/)[0])).join('\n'));
  write(path.join(run, 'tables.json'), { split, spec: SPEC_VERSION });
  write(path.join(run, 'manifest.json'), { status: 'complete', versions, ...more });
  for (const r of rows) {
    write(path.join(run, 'repos', r.name, r.language === 'go' ? 'go.mod' : 'README'), 'module x\n');
    write(path.join(run, 'scip', `${r.name}-${r.sha.slice(0, 12)}-x.scip`), 'scip');
    for (const s of ALL) {
      const w = path.join(run, 'work', `w-${r.name}${workSuffix(s)}`);
      write(path.join(w, 'snapshot.json'), {}); write(path.join(w, 'out-missing.json'), {}); fs.mkdirSync(path.join(w, 'repo'));
    }
  }
  return run;
}
const GO = { CGQA_CGR_GO: '/go', CGQA_CGR_GOMODCACHE: '/cache' };
const result = (repo: string, name = 'f') => ({ id: 'q001', repo, dirn: 'callers', error: null, targetNode: null, items: [{ label: name, node: { id: '1', name, file: 'a.ts', start: 1, end: 2 } }] });
const FROZEN_QUESTIONS = (json(FROZEN).items as { id: string; repo: string }[]).flatMap((q) => ['callers', 'callees'].map((dirn) => ({ ...result(q.repo), id: q.id, dirn })));
type Stub = { index?: (subject: string, repo: string) => object | null; snapshot?: (subject: string, repo: string) => boolean; go?: string; fail?: (s: Step) => number | null | undefined; drawn?: object; answer?: string; asked?: number };
/** Runs the stage and returns its record and the steps it ran. */
function go(run: string, subjects = ALL, stub: Stub = {}, base: NodeJS.ProcessEnv = GO, opts: Parameters<typeof stage>[4] = {}) {
  const steps: Step[] = [];
  const exec: Exec = (s) => {
    steps.push(s);
    write(s.log, `log of ${s.label}\n`);
    const status = stub.fail?.(s);
    if (status !== undefined && !s.label.startsWith('index-')) return { status };
    if (s.label === 'go-version') write(s.stdout, `${stub.go ?? VERSIONS.cgrGo}\n`);
    const [script, ...a] = s.args; const name = path.basename(script);
    if (name === 'oracle-dump.ts') write(a[4], {});
    if (name === 'sample.ts') write(a[2], stub.drawn ?? { oracle: a[1], items: a.slice(3).map((d) => ({ repo: path.basename(d, '.json') })) });
    if (name === 'sample-v5.ts') write(a[4], stub.drawn ?? { items: readRepos(a[0], a[1]).filter((r) => ['python', 'go'].includes(r.language)).map((r) => ({ repo: r.name })) });
    if (name === 'index.ts') for (const repo of a.slice(3)) {
      const left = stub.index ? stub.index(a[0], repo) : {};
      if (!left) continue;
      const i = { ok: true, status: 0, version: BUILDS[a[0]].version, ...left };
      write(path.join(a[2], a[0], repo, 'index.json'), i);
      if (stub.snapshot?.(a[0], repo) ?? i.ok) write(path.join(a[2], a[0], repo, 'snapshot.json'), {});
    }
    if (name === 'capture.ts') write(a[5], { results: [result('falcon', stub.answer), ...FROZEN_QUESTIONS.slice(1, stub.asked)] });
    if (name === 'score.ts') { write(a[6], {}); write(s.stdout, '# scores\n'); }
    return { status: status === undefined ? 0 : status };
  };
  const log = console.log; console.log = () => {};
  try { return { record: stage(run, subjects, exec, base, opts), steps, labels: steps.map((s) => s.label) }; } finally { console.log = log; }
}
const tree = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => path.join(e.parentPath, e.name)).filter((f) => !/^answers(-v5)?\//.test(path.relative(dir, f))).sort()
  .map((f) => `${path.relative(dir, f)} ${createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`);
const heldoutNames = pinned.filter((r) => r.split === 'heldout').map((r) => r.name);

try {
  check('a dev run: the order of the steps, their arguments, and nothing written outside answers/', () => {
    const run = makeRun('dev'); const before = tree(run);
    const { record, steps, labels } = go(run, ALL, {}, { ...GO, ASK_REPOS: 'mux', ORACLE_EXCLUDE: 'src', KEEP: 'yes' });
    assert.equal(record.status, 'complete', record.error);
    assert.deepEqual(labels, ['namespace-check', 'frozen-files', 'go-version', 'gomod-mux', 'dump-click', 'dump-express', 'dump-ky', 'dump-mux', 'dump-requests', 'sample',
      ...ALL.flatMap((s) => [...['requests', 'click', 'mux', 'ky', 'express'].map((r) => `index-${s}-${r}`), `capture-${s}`, `score-${s}`])]);
    assert.deepEqual([steps[0].cmd, steps[0].args], ['unshare', ['-rn', 'true']]);
    assert.deepEqual(tree(run), before);
    const at = (...x: string[]) => path.join(run, 'answers', ...x);
    const args = (label: string) => steps.find((s) => s.label === label).args.slice(1);
    const sha = pinned.find((r) => r.name === 'ky').sha.slice(0, 12); const w = path.join(run, 'work', `w-ky${workSuffix('code-graph-rag')}`);
    assert.deepEqual(args('dump-ky'), [path.join(w, 'repo'), path.join(run, 'scip', `ky-${sha}-x.scip`), 'ts', path.join(w, 'snapshot.json'), at('dumps', 'ky.json')]);
    assert.equal(args('dump-express')[2], 'ts');
    assert.equal(args('dump-mux')[2], 'go');
    assert.deepEqual(args('sample'), [CORPUS, DESCRIPTION, at('drawn-sample.json'), ...['click', 'express', 'ky', 'mux', 'requests'].map((r) => at('dumps', `${r}.json`))]);
    assert.deepEqual(args('index-codegraph-ky'), ['codegraph', path.join(run, 'repos'), at('scratch'), 'ky']);
    assert.deepEqual(args('capture-codegraph'), ['codegraph', at('drawn-sample.json'), at('scratch'), path.join(run, 'scip'), CORPUS, at('captures', 'codegraph.json')]);
    assert.deepEqual(args('score-codegraph'), [at('drawn-sample.json'), at('captures', 'codegraph.json'), at('scratch'), path.join(run, 'scip'), CORPUS, path.join(run, 'tables.json'), at('scores', 'codegraph.json')]);
    for (const s of steps) {
      assert.equal('ASK_REPOS' in s.env, false, s.label);
      assert.deepEqual([s.env.CODEGRAPH_KERNEL, s.env.GRAPH_ASSAY_ISOLATION], ['0', 'unshare']);
      assert.equal(s.env.KEEP, 'yes');
      assert.equal(s.env.ORACLE_EXCLUDE, s.label.startsWith('dump-') ? '' : undefined, s.label);
    }
    const gomod = steps.find((s) => s.label === 'gomod-mux');
    assert.deepEqual([gomod.cmd, gomod.args], ['/go/bin/go', ['mod', 'download', 'all']]);
    assert.deepEqual(Object.fromEntries(['GOMODCACHE', 'GOFLAGS', 'GOWORK', 'GOPROXY', 'GOSUMDB', 'GOTOOLCHAIN'].map((k) => [k, gomod.env[k]])),
      { GOMODCACHE: '/cache', GOFLAGS: '-mod=mod', GOWORK: 'off', GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local' });
    assert.equal(fs.existsSync(at('gomod')), false);
    assert.ok(gomod.cwd.startsWith(at()), 'the pinned checkout is not where go runs');
    const saved = json(at('stage.json'));
    assert.deepEqual(saved, JSON.parse(JSON.stringify(record)));
    assert.equal(saved.sample.frozen, false);
    assert.equal(saved.subjects.codegraph.status, 'scored');
    assert.equal(saved.subjects.codegraph.score, createHash('sha256').update(fs.readFileSync(at('scores', 'codegraph.json'))).digest('hex'));
  });
  check("a corpus row's exclude reaches its dump", () => {
    const corpus = path.join(tmp, 'corpus.txt'); const run = makeRun('dev', ['click']);
    const line = fs.readFileSync(path.join(run, 'corpus-v4.txt'), 'utf8').trim().replace(/-$/, 'a/,b/');
    write(corpus, line); write(path.join(run, 'corpus-v4.txt'), line);
    assert.equal(go(run, ['codegraph'], {}, GO, { corpusFile: corpus }).steps.find((s) => s.label === 'dump-click').env.ORACLE_EXCLUDE, 'a/,b/');
  });
  check('an earlier stage is never overwritten, nor a link followed', () => {
    const run = makeRun('dev', ['click']); go(run, ['codegraph']);
    const before = fs.readFileSync(path.join(run, 'answers', 'stage.json'), 'utf8');
    assert.throws(() => go(run, ['codegraph']), /EEXIST/);
    assert.equal(fs.readFileSync(path.join(run, 'answers', 'stage.json'), 'utf8'), before);
    const linked = makeRun('dev', ['click']); const elsewhere = path.join(tmp, 'elsewhere'); fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(linked, 'answers'));
    assert.throws(() => go(linked, ['codegraph']), /EEXIST/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });
  check('bad subjects, foreign rows and mixed splits are refused', () => {
    const run = makeRun('dev', ['click']);
    for (const s of [[], ['nope'], ['codegraph', 'codegraph'], ['codegraphcontext']]) assert.throws(() => go(run, s), /subjects must be/);
    const text = fs.readFileSync(path.join(run, 'corpus-v4.txt'), 'utf8');
    write(path.join(run, 'corpus-v4.txt'), text.replace(/[0-9a-f]{40}/, '0'.repeat(40)));
    assert.throws(() => go(run), /not rows of corpus\/v4\.txt: click/);
    write(path.join(run, 'corpus-v4.txt'), '# none\n'); assert.throws(() => go(run), /not rows of corpus\/v4\.txt: \(empty\)/);
    write(path.join(run, 'corpus-v4.txt'), text); write(path.join(run, 'tables.json'), { split: 'heldout', spec: SPEC_VERSION });
    assert.throws(() => go(run), /tables\.json is for split heldout/);
    write(path.join(run, 'tables.json'), { split: 'dev', spec: 'SPEC v8.2' });
    assert.throws(() => go(run), /scored under SPEC v8\.2/);
    assert.equal(fs.existsSync(path.join(run, 'answers')), false);
  });
  check('a run that did not complete is refused', () => {
    for (const status of ['failed', 'running', undefined]) {
      const run = makeRun('dev', ['click'], VERSIONS, { status });
      assert.throws(() => go(run), /the run is not complete/); assert.equal(fs.existsSync(path.join(run, 'answers')), false);
    }
  });
  check('steps get no switch that changes the questions, a tool, its isolation or the oracle', () => {
    const drop = ['ASK_ONCE', 'CGR_X', 'ORACLE_DISABLE', 'ORACLE_SNAPSHOT', 'ORACLE_NPM_TREE', 'CGQA_SUBJECT', 'CGQA_BUILD', 'CGQA_TEST_MODE', 'CODEGRAPH_KERNEL_DEBUG', 'CBM_WORKERS', 'CRG_SERIAL_PARSE', 'GRAPH_ASSAY_SANDBOX_RO'];
    const keep = ['PATH', 'HOME', 'ORACLE_TOOLS', 'CODEGRAPH_BUILD', 'CODEGRAPH_NO_TELEMETRY', 'CGQA_SUBJECTS', 'CGQA_CGR_GO', 'CGQA_CGR_GOMODCACHE'];
    const env = stepEnv({ ...Object.fromEntries([...drop, ...keep].map((k) => [k, 'x'])), CODEGRAPH_KERNEL: '1', GRAPH_ASSAY_ISOLATION: 'none' });
    assert.deepEqual(env, { ...Object.fromEntries(keep.map((k) => [k, 'x'])), CODEGRAPH_KERNEL: '0', GRAPH_ASSAY_ISOLATION: 'unshare' });
  });
  check('a real step: exit status, a kill, a missing program, and the two output files', () => {
    const log = path.join(tmp, 'step.log'); const stdout = path.join(tmp, 'step.out');
    const sh = (cmd: string, out?: string) => spawnStep({ label: 'x', cmd: 'sh', args: ['-c', cmd], cwd: tmp, env: process.env, log, stdout: out });
    assert.equal(sh('exit 3').status, 3);
    assert.deepEqual(sh('kill -9 $$'), { status: null, error: 'killed by SIGKILL' });
    assert.match(spawnStep({ label: 'x', cmd: '/no/such', args: [], cwd: tmp, env: {}, log }).error, /ENOENT/);
    sh('echo out; echo err >&2'); assert.equal(fs.readFileSync(log, 'utf8'), 'out\nerr\n');
    sh('echo out; echo err >&2', stdout); assert.deepEqual([fs.readFileSync(stdout, 'utf8'), fs.readFileSync(log, 'utf8')], ['out\n', 'err\n']);
  });
  check('a failed frozen-file check or dump stops before any index', () => {
    for (const label of ['namespace-check', 'frozen-files', 'dump-click', 'sample']) {
      const { record, labels } = go(makeRun('dev', ['click']), ['codegraph'], { fail: (s) => (s.label === label ? 1 : undefined) });
      assert.equal(record.status, 'failed'); assert.match(record.error, new RegExp(`^${label}: exit 1: log of ${label}`)); assert.equal(labels.at(-1), label);
    }
  });

  check("another Go than the run's, or another setting of the Go type checker, is refused", () => {
    const old = go(makeRun('dev'), ['code-graph-rag'], { go: 'go version go1.26.0 linux/amd64' });
    assert.match(old.record.error, /CGQA_CGR_GO is go version go1\.26\.0 linux\/amd64, and the run used go version go1\.27\.2/); assert.equal(old.labels.at(-1), 'go-version');
    for (const setting of ['treesitter', 'gotypes']) {
      assert.throws(() => go(makeRun('dev'), ALL, {}, { ...GO, CGQA_CGR_GO_FRONTEND: setting }), new RegExp(`is ${setting} here and was unset in the run`));
      assert.throws(() => go(makeRun('dev', undefined, { ...VERSIONS, cgrGoFrontendEnv: setting })), new RegExp(`is unset here and was ${setting} in the run`));
    }
  });
  check('missing Go modules stop the stage before any index, naming the repository', () => {
    const { record, labels } = go(makeRun('dev'), ALL, { fail: (s) => (s.label === 'gomod-mux' ? 1 : undefined) });
    assert.equal(record.status, 'failed'); assert.match(record.error, /Go modules for mux \(\.\) are not in/);
    assert.equal(labels.some((l) => l.startsWith('index-')), false);
    assert.match(go(makeRun('dev'), ALL, {}, {}).record.error, /Go modules for mux: CGQA_CGR_GO and CGQA_CGR_GOMODCACHE are not both set/);
    assert.equal(go(makeRun('dev', undefined, { ...VERSIONS, cgrGo: null, cgrGoFrontendEnv: 'treesitter' }), ALL, {}, { CGQA_CGR_GO_FRONTEND: 'treesitter' }).record.status, 'complete');
    assert.equal(go(makeRun('dev'), ['codegraph'], {}, { CGQA_CGR_GO_FRONTEND: 'treesitter' }).labels.includes('go-version'), false);
    assert.equal(go(makeRun('dev'), ['codegraph'], {}, {}).record.status, 'complete');
  });
  check("a nested module fails the stage unless the run's own download failed there too", () => {
    const nested = (known: object[]) => {
      const run = makeRun('dev', ['mux']); write(path.join(run, 'repos', 'mux', 'docs', 'go.mod'), 'module docs\n');
      write(path.join(run, 'manifest.json'), { status: 'complete', versions: VERSIONS, goModuleDownloadFailures: known });
      return go(run, ['code-graph-rag'], { fail: (s) => (s.label === 'gomod-mux--docs' ? 1 : undefined) }).record;
    };
    assert.match(nested([]).error, /Go modules for mux \(docs\)/);
    const known = nested([{ repo: 'mux', module: 'docs' }]);
    assert.equal(known.status, 'complete', known.error); assert.deepEqual(known.goModulesMissing, [{ repo: 'mux', module: 'docs' }]);
  });
  check('goModules picks the modules tools/repro.ts downloads', () => {
    const repo = path.join(tmp, 'mods'); const to = path.join(tmp, 'mods-copy');
    for (const d of ['.', 'docs', 'vendor/x', 'a/testdata/y', '_ex', '.hid']) write(path.join(repo, d, 'go.mod'), 'module m\n');
    write(path.join(repo, 'docs', 'go.sum'), 'sum');
    assert.deepEqual(goModules(repo, to), ['.', 'docs']);
    assert.ok(fs.existsSync(path.join(to, 'vendor/x/go.mod')) && fs.existsSync(path.join(to, 'docs/go.sum')));
    fs.mkdirSync(path.join(repo, 'go.work')); write(path.join(repo, '.git', 'go.mod'), 'module m\n');
    assert.deepEqual(goModules(repo, to), ['.', 'docs'], 'a directory named go.work, and .git'); fs.rmdirSync(path.join(repo, 'go.work'));
    write(path.join(repo, 'go.work'), 'go 1.27\n');
    assert.equal(goModules(repo, to).length, 6);
  });

  check('oracle pairs come from another snapshot when code-graph-rag failed the repository', () => {
    const run = makeRun('dev', ['click', 'ky']); const w = (s: string) => path.join(run, 'work', `w-click${workSuffix(s)}`);
    write(path.join(w('code-graph-rag'), 'out-missing.json'), { subjectFailed: true });
    const { record, steps } = go(run, ['codegraph']);
    assert.deepEqual(record.dumpedFrom, { click: 'codebase-memory-mcp', ky: 'code-graph-rag' });
    assert.equal(steps.find((s) => s.label === 'dump-click').args[1], path.join(w('codebase-memory-mcp'), 'repo'));
    fs.rmSync(path.join(run, 'answers'), { recursive: true });
    for (const s of NON_CODEGRAPH) write(path.join(w(s), 'out-missing.json'), { subjectFailed: true });
    const none = go(run, ['codegraph']);
    assert.match(none.record.error, /^click: no snapshot/); assert.equal(none.labels.includes('sample'), false);
  });

  check('a subject that did not index a sampled repository, here or in the run, is not asked, and the others are', () => {
    const run = makeRun('dev', ['click', 'ky']); write(path.join(run, 'work', 'w-ky', 'out-missing.json'), { subjectFailed: 'index exited 1' });
    const { record, labels } = go(run, ['codegraph', 'code-review-graph'], { index: (s, repo) => (s === 'codegraph' && repo === 'ky' ? { ok: false, status: 1 } : {}) });
    assert.equal(record.status, 'complete', record.error);
    assert.deepEqual(record.subjects.codegraph, { status: 'not-indexed', notIndexed: ['ky'] });
    assert.equal(record.subjects['code-review-graph'].status, 'scored');
    assert.equal(labels.includes('capture-codegraph') || labels.includes('score-codegraph'), false);
  });
  check('only sampled repositories are indexed', () => {
    const { labels } = go(makeRun('dev', ['click', 'ky']), ['codegraph'], { drawn: { oracle: DESCRIPTION, items: [{ repo: 'ky' }] } });
    assert.deepEqual(labels.filter((l) => l.startsWith('index-')), ['index-codegraph-ky']);
  });
  check('what this machine may have caused fails the stage and does not read as not indexed', () => {
    const faults: [string, Stub, RegExp][] = [
      ['tool killed or timed out', { index: (_, repo) => (repo === 'ky' ? { ok: false, status: null } : {}) }, /index-codegraph-ky: the tool was killed or timed out/],
      ['a failed index the run did not have, such as a full disk', { index: (_, repo) => (repo === 'ky' ? { ok: false, status: 1 } : {}) }, /index-codegraph-ky: the index failed, exit 1; the run has no such failure/],
      ['a failed index that left a snapshot', { index: (_, repo) => (repo === 'ky' ? { ok: false, status: 1 } : {}), snapshot: () => true }, /index-codegraph-ky: the index failed, exit 1/],
      ['a failed index with exit 0', { index: (_, repo) => (repo === 'ky' ? { ok: false, status: 0 } : {}) }, /index-codegraph-ky: the index failed, exit 0/],
      ['no index.json', { index: (_, repo) => (repo === 'ky' ? null : {}) }, /index-codegraph-ky: no index\.json/],
      ['step killed after index.json', { snapshot: (_, repo) => repo !== 'ky', fail: (s) => (s.label === 'index-codegraph-ky' ? null : undefined) }, /index-codegraph-ky: exit null/],
      ['no snapshot, and the run had one', { snapshot: (_, repo) => repo !== 'ky' }, /index-codegraph-ky: no snapshot\.json/],
      ['step failed after the snapshot', { fail: (s) => (s.label === 'index-codegraph-ky' ? 1 : undefined) }, /index-codegraph-ky: exit 1/],
      ['another build', { index: (_, repo) => (repo === 'ky' ? { version: 'other' } : {}) }, /index-codegraph-ky: build other, and the run used 1dd70eb/],
      ['an unknown build', { index: (_, repo) => (repo === 'ky' ? { version: null } : {}) }, /index-codegraph-ky: build \(unknown\)/],
    ];
    for (const [name, stub, why] of faults) {
      const only = { ...stub, ...(stub.index ? { index: (s: string, repo: string) => (s === 'codegraph' ? stub.index(s, repo) : {}) } : {}), ...(stub.snapshot ? { snapshot: (s: string, repo: string) => s !== 'codegraph' || stub.snapshot(s, repo) } : {}) };
      const { record, labels } = go(makeRun('dev', ['click', 'ky']), ['codegraph', 'code-review-graph'], only);
      assert.deepEqual([record.status, record.subjects.codegraph.status, record.subjects['code-review-graph'].status], ['failed', 'failed', 'scored'], name);
      assert.match(record.error, why, name); assert.equal(labels.includes('capture-codegraph'), false, name);
    }
  });
  check('a run that recorded the failure still does not blame the subject for a kill, a missing program or another build', () => {
    for (const [left, killed] of [[{ ok: false, status: null }, false], [{ ok: false, status: 127, version: null }, false], [{ ok: false, status: 1, version: 'other' }, false], [{ ok: false, status: 1 }, true]] as const) {
      const run = makeRun('dev', ['ky']); write(path.join(run, 'work', 'w-ky', 'out-missing.json'), { subjectFailed: true });
      const { record } = go(run, ['codegraph'], { index: () => left, fail: (s) => (killed && s.label === 'index-codegraph-ky' ? null : undefined) });
      assert.deepEqual([record.status, record.subjects.codegraph.status], ['failed', 'failed'], JSON.stringify(left));
    }
    const unknown = go(makeRun('dev', ['ky'], { ...VERSIONS, codegraph: null }), ['codegraph'], { index: () => ({ version: null }) });
    assert.match(unknown.record.error, /build \(unknown\), and the run used \(none\)/);
  });
  check("an invalid snapshot is the subject's failure when it failed there in the run too", () => {
    const run = makeRun('dev', ['click', 'ky']); write(path.join(run, 'work', 'w-ky', 'out-missing.json'), { subjectFailed: true });
    const { record } = go(run, ['codegraph'], { snapshot: (_, repo) => repo !== 'ky', fail: (s) => (s.label === 'index-codegraph-ky' ? 1 : undefined) });
    assert.equal(record.status, 'complete', record.error); assert.deepEqual(record.subjects.codegraph, { status: 'not-indexed', notIndexed: ['ky'] });
    fs.rmSync(path.join(run, 'answers'), { recursive: true });
    const killed = go(run, ['codegraph'], { snapshot: (_, repo) => repo !== 'ky', fail: (s) => (s.label === 'index-codegraph-ky' ? null : undefined) });
    assert.equal(killed.record.subjects.codegraph.status, 'failed', 'a killed step is never the tool failing');
  });
  check('a failed capture or score fails the stage after the other subjects', () => {
    for (const label of ['capture-codegraph', 'score-codegraph']) {
      const { record } = go(makeRun('dev', ['click']), ['codegraph', 'code-review-graph'], { fail: (s) => (s.label === label ? 2 : undefined) });
      assert.equal(record.status, 'failed'); assert.match(record.error, new RegExp(`^${label}: exit 2`)); assert.equal(record.subjects['code-review-graph'].status, 'scored');
      assert.equal(Boolean(record.subjects.codegraph.answers), label === 'score-codegraph', 'a finished capture keeps its hash');
    }
  });

  const next = { questions: 'v5' } as const;
  check("the next corpus's questions over a dev run: its own sampler, the run's rows, no oracle dump, and the same steps after that", () => {
    const run = makeRun('dev', ['click', 'ky', 'mux']); const before = tree(run);
    // As tools/repro.ts leaves a run: corpus v4's questions already asked.
    go(run); const first = fs.readFileSync(path.join(run, 'answers', 'stage.json'), 'utf8');
    const { record, steps, labels } = go(run, ALL, {}, GO, next);
    assert.equal(record.status, 'complete', record.error);
    assert.deepEqual(labels, ['namespace-check', 'frozen-files', 'go-version', 'gomod-mux', 'sample', ...ALL.flatMap((s) => [`index-${s}-click`, `index-${s}-mux`, `capture-${s}`, `score-${s}`])]);
    assert.deepEqual(tree(run), before);
    assert.equal(fs.readFileSync(path.join(run, 'answers', 'stage.json'), 'utf8'), first, "corpus v4's answers stay as they were");
    // `v4.txt`: the scorer takes the tables of that name and of the run's `corpus-v4.txt`.
    const at = (...x: string[]) => path.join(run, 'answers-v5', ...x); const corpus = at('v4.txt');
    assert.equal(fs.readFileSync(corpus, 'utf8'), fs.readFileSync(path.join(run, 'corpus-v4.txt'), 'utf8'));
    assert.deepEqual([fs.existsSync(at('dumps')), fs.existsSync(path.join(run, 'answers', 'dumps'))], [false, true]);
    assert.throws(() => go(run, ALL, {}, GO, next), /EEXIST/);
    const script = (label: string) => path.basename(steps.find((s) => s.label === label).args[0]);
    const args = (label: string) => steps.find((s) => s.label === label).args.slice(1);
    assert.deepEqual([script('frozen-files'), script('sample')], ['sample-v5-test.ts', 'sample-v5.ts']);
    assert.deepEqual(args('sample'), [corpus, 'dev', path.join(run, 'scip'), path.join(run, 'work'), at('drawn-sample.json')]);
    assert.deepEqual(args('capture-codegraph'), ['codegraph', at('drawn-sample.json'), at('scratch'), path.join(run, 'scip'), corpus, at('captures', 'codegraph.json')]);
    assert.deepEqual(args('score-codegraph'), [at('drawn-sample.json'), at('captures', 'codegraph.json'), at('scratch'), path.join(run, 'scip'), corpus, path.join(run, 'tables.json'), at('scores', 'codegraph.json')]);
    assert.deepEqual([record.questions, record.sample.frozen, record.dumpedFrom], ['v5', false, {}]);
    assert.equal(json(at('stage.json')).questions, 'v5');
    assert.equal('questions' in go(makeRun('dev', ['click']), ['codegraph']).record, false, "corpus v4's record has no new field");
  });
  check("no held-out question is asked with the next corpus's sample, whatever the run", () => {
    for (const opts of [next, { ...next, recorded: tmp }]) {
      const run = makeRun('heldout');
      assert.throws(() => go(run, ALL, {}, GO, opts), /no held-out question .*PREREGISTRATION-v5\.md.*declining texts.*#334/);
      assert.deepEqual(fs.readdirSync(run).filter((f) => f.startsWith('answers')), []);
    }
    const run = makeRun('dev', ['click']);
    assert.throws(() => go(run, ALL, {}, GO, { ...next, recorded: tmp }), /held-out run only/);
    assert.throws(() => go(run, ALL, {}, GO, { questions: 'v6' as 'v5' }), /--questions must be v4 or v5, not v6/);
    assert.deepEqual(fs.readdirSync(run).filter((f) => f.startsWith('answers')), []);
    assert.equal(go(makeRun('dev', ['mux', 'ky']), ['codegraph'], {}, GO, next).record.status, 'complete', 'Go without Python');
    const typed = makeRun('dev', ['ky', 'express']);
    assert.throws(() => go(typed, ALL, {}, GO, next), /no Python or Go repository/);
    assert.deepEqual(fs.readdirSync(typed).filter((f) => f.startsWith('answers')), []);
  });
  check('the command line passes --questions on', () => {
    const cli = (...a: string[]) => { const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'stage.ts'), ...a], { encoding: 'utf8', env: { ...process.env, PATH: '', CGQA_CGR_GO_FRONTEND: '' } }); return [r.status, r.stderr] as const; };
    const [status, err] = cli(makeRun('heldout'), 'codegraph', '--questions', 'v5');
    assert.equal(status, 2, err); assert.match(err, /no held-out question .*declining texts/);
    const [bad, why] = cli(makeRun('dev', ['click']), 'codegraph', '--questions', 'v6');
    assert.equal(bad, 2, why); assert.match(why, /--questions must be v4 or v5, not v6/);
  });
  check("the next corpus's stage stops at a changed frozen file, a failed draw and a draw with no question", () => {
    for (const label of ['frozen-files', 'sample']) {
      const { record, labels } = go(makeRun('dev', ['click']), ['codegraph'], { fail: (s) => (s.label === label ? 1 : undefined) }, GO, next);
      assert.equal(record.status, 'failed'); assert.match(record.error, new RegExp(`^${label}: exit 1`)); assert.equal(labels.at(-1), label);
    }
    const none = go(makeRun('dev', ['click']), ['codegraph'], { drawn: { items: [] } }, GO, next);
    assert.equal(none.record.status, 'failed'); assert.match(none.record.error, /the sample holds no question/); assert.equal(none.labels.at(-1), 'sample');
    assert.equal(go(makeRun('dev', ['click']), ['codegraph'], { drawn: { items: [] } }).labels.at(-1), 'score-codegraph', "corpus v4's stage goes on as before");
  });

  const drawn = { ...json(FROZEN), oracle: DESCRIPTION };
  check('a held-out run asks the committed sample, and scores nothing', () => {
    const run = makeRun('heldout'); const { record, steps, labels } = go(run, ALL, { drawn });
    assert.equal(record.status, 'complete', record.error);
    assert.equal(record.sample.frozen, true);
    assert.equal(record.sample.sha256, createHash('sha256').update(fs.readFileSync(FROZEN)).digest('hex'));
    assert.deepEqual(labels.filter((l) => l.startsWith('score-')), []);
    assert.ok(labels.includes('capture-codegraph'));
    assert.equal(steps.find((s) => s.label === 'capture-codegraph').args[2], path.join(run, 'answers', 'sample.json'));
    assert.deepEqual(Object.values(record.subjects).map((s) => [s.status, s.score, s.differ]), ALL.map(() => ['captured', undefined, undefined]));
    assert.deepEqual(labels.filter((l) => l.startsWith('dump-')), [...heldoutNames].sort().map((r) => `dump-${r}`));
  });
  check('a held-out draw that differs in any field but oracle asks nothing', () => {
    for (const other of [{ ...drawn, seed: 1 }, { ...drawn, extra: 1 }, { ...drawn, items: drawn.items.slice(1) }]) {
      const { record, labels } = go(makeRun('heldout'), ALL, { drawn: other });
      assert.equal(record.status, 'failed'); assert.match(record.error, /the drawn sample differs .* in `(seed|extra|items)`: no question is asked/);
      assert.equal(labels.some((l) => /^(index|capture)-/.test(l)), false);
    }
    assert.equal(sampleDifference(drawn, json(FROZEN)), null);
  });
  check('a held-out run of fewer repositories or with other builds is refused before anything is written', () => {
    const refused = (run: string, why: RegExp, env = GO) => { assert.throws(() => go(run, ALL, { drawn }, env), why); assert.equal(fs.existsSync(path.join(run, 'answers')), false); };
    refused(makeRun('heldout', heldoutNames.filter((n) => n !== 'resty')), /a held-out run without resty/);
    for (const [k, v] of Object.entries({ codegraph: 'f'.repeat(40), cgr: '0.8.0', cbm: null, crg: '2.5.0', cgrGo: 'go version go1.27.20 linux/amd64' }))
      refused(makeRun('heldout', heldoutNames, { ...VERSIONS, [k]: v }), new RegExp(`other builds .*${k} `));
    refused(makeRun('heldout', heldoutNames, { ...VERSIONS, cgrGo: null }), /cgrGo \(none\)/);
    refused(makeRun('heldout', heldoutNames, { ...VERSIONS, cgrGoFrontendEnv: 'gotypes' }), /cgrGoFrontendEnv gotypes, not unset/, { ...GO, CGQA_CGR_GO_FRONTEND: 'gotypes' } as typeof GO);
  });
  check('--recorded counts the answers that differ, on a held-out run only', () => {
    const recorded = path.join(tmp, 'recorded'); const capture = { tool: 'codegraph', capture: { sampleSha256: createHash('sha256').update(fs.readFileSync(FROZEN)).digest('hex') }, results: [result('falcon'), ...FROZEN_QUESTIONS.slice(1)] };
    write(path.join(recorded, 'codegraph.json'), capture);
    const differ = (answer: string) => go(makeRun('heldout'), ['codegraph'], { drawn, answer }, GO, { recorded }).record.subjects.codegraph;
    assert.deepEqual([differ('f').differ, differ('f').questions], [[], FROZEN_QUESTIONS.length]);
    assert.deepEqual(differ('g').differ, ['q001 callers']);
    assert.throws(() => go(makeRun('dev'), ['codegraph'], {}, GO, { recorded }), /held-out run only/);
    const refused = (subjects: string[], why: RegExp) => { const run = makeRun('heldout'); assert.throws(() => go(run, subjects, { drawn }, GO, { recorded }), why); assert.equal(fs.existsSync(path.join(run, 'answers')), false); };
    refused(ALL, /ENOENT/);
    for (const bad of [{ ...capture, tool: 'code-graph-rag' }, { ...capture, capture: { sampleSha256: 'x' } }, { ...capture, results: undefined }, { ...capture, results: capture.results.slice(1) }, { ...capture, results: [...capture.results, capture.results[0]] }]) { write(path.join(recorded, 'codegraph.json'), bad); refused(['codegraph'], /not codegraph's capture of the whole committed sample/); }
    write(path.join(recorded, 'codegraph.json'), capture);
    write(path.join(recorded, 'code-review-graph.json'), { ...capture, tool: 'code-review-graph' });
    const { record } = go(makeRun('heldout'), ['codegraph', 'code-review-graph'], { drawn, asked: 5 }, GO, { recorded });
    assert.deepEqual([record.status, record.subjects.codegraph.status, record.subjects['code-review-graph'].status], ['failed', 'failed', 'failed']);
    assert.match(record.error, /same questions/); assert.ok(record.subjects.codegraph.answers);
  });
  check('two answers differ by error, target or returned rows, and by nothing else', () => {
    const def = (name: string, start = 1, id = '1') => ({ id, name, file: 'a.ts', start, end: 9, kind: 'function' });
    const a = { id: 'q001', dirn: 'callers', error: null, targetNode: def('t'), items: [{ label: 'x', node: def('one') }, { label: 'repo__0123abcd.m.f hop 1', node: null }], raw: ['x'] };
    const same = (b: object) => differentAnswers([{ ...a, ...b }], [a]).length === 0;
    assert.ok(same({ raw: ['y'] }), 'raw text');
    assert.ok(same({ items: [...a.items].reverse() }), 'order');
    assert.ok(same({ items: [...a.items, a.items[0]] }), 'a repeated row');
    assert.ok(same({ targetNode: def('t', 1, '7'), items: [{ label: 'y', node: def('one', 1, '8') }, a.items[1]] }), 'node ids, and the label of a mapped row');
    assert.ok(same({ items: [a.items[0], { label: 'repo__ffff0000.m.f hop 1', node: null }] }), "the project name from the index directory's path");
    assert.ok(!same({ error: 'not found' }), 'error');
    assert.ok(!same({ targetNode: def('u') }) && !same({ targetNode: null }), 'target');
    assert.ok(!same({ items: [a.items[0]] }) && !same({ items: [{ label: 'x', node: def('one', 2) }, a.items[1]] }), 'rows');
    assert.ok(!same({ items: [a.items[0], { label: 'repo__0123abcd.m.g hop 1', node: null }] }), 'an unmapped label');
    assert.throws(() => differentAnswers([a], [{ ...a, dirn: 'callees' }]), /same questions/);
    assert.throws(() => differentAnswers([a], [a, { ...a, id: 'q002' }]), /same questions/);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`ok    answer stage: ${checks}/${checks} checks`);
