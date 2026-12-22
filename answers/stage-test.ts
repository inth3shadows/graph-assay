#!/usr/bin/env node
// answers/stage.ts with stub steps: no tool build, no network. Each stub writes what the real step would leave behind.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readRepos } from '../differential/builds.ts';
import { workSuffix } from '../lib/subjects/names.ts';
import { DESCRIPTION, differentAnswers, goModules, HELDOUT_BUILDS, sampleDifference, stage } from './stage.ts';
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

const VERSIONS = { codegraph: HELDOUT_BUILDS.codegraph.version, cgr: '0.7.180', cbm: '0.12.1', crg: '2.4.0', cgrGo: 'go version go1.27.2 linux/amd64' };
let runs = 0;
/** A finished run directory over `names`. */
function makeRun(split: 'dev' | 'heldout', names = pinned.filter((r) => r.split === split).map((r) => r.name), versions: Record<string, unknown> = VERSIONS) {
  const run = path.join(tmp, `run${runs++}`);
  const rows = pinned.filter((r) => names.includes(r.name));
  write(path.join(run, 'corpus-v4.txt'), fs.readFileSync(CORPUS, 'utf8').split('\n').filter((l) => names.includes(l.split(/\s+/)[0])).join('\n'));
  write(path.join(run, 'tables.json'), { split });
  write(path.join(run, 'manifest.json'), { versions });
  for (const r of rows) {
    write(path.join(run, 'repos', r.name, r.language === 'go' ? 'go.mod' : 'README'), 'module x\n');
    write(path.join(run, 'scip', `${r.name}-${r.sha.slice(0, 12)}-x.scip`), 'scip');
    for (const s of NON_CODEGRAPH) {
      const w = path.join(run, 'work', `w-${r.name}${workSuffix(s)}`);
      write(path.join(w, 'snapshot.json'), {}); write(path.join(w, 'out-missing.json'), {}); fs.mkdirSync(path.join(w, 'repo'));
    }
  }
  return run;
}
const GO = { CGQA_CGR_GO: '/go', CGQA_CGR_GOMODCACHE: '/cache' };
const result = (repo: string, name = 'f') => ({ id: 'q001', repo, dirn: 'callers', error: null, targetNode: null, items: [{ label: name, node: { id: '1', name, file: 'a.ts', start: 1, end: 2 } }] });
type Stub = { index?: (subject: string, repo: string) => object | null; fail?: (s: Step) => number | null | undefined; drawn?: object; answer?: string };
/** Runs the stage and returns its record and the steps it ran. */
function go(run: string, subjects = ALL, stub: Stub = {}, base: NodeJS.ProcessEnv = GO, opts: Parameters<typeof stage>[4] = {}) {
  const steps: Step[] = [];
  const exec: Exec = (s) => {
    steps.push(s);
    write(s.log, `log of ${s.label}\n`);
    const status = stub.fail?.(s);
    if (status !== undefined) return { status };
    const [script, ...a] = s.args; const name = path.basename(script);
    if (name === 'oracle-dump.ts') write(a[4], {});
    if (name === 'sample.ts') write(a[2], stub.drawn ?? { oracle: a[1], items: a.slice(3).map((d) => ({ repo: path.basename(d, '.json') })) });
    if (name === 'index.ts') for (const repo of a.slice(3)) {
      const left = stub.index ? stub.index(a[0], repo) : {};
      if (!left) continue;
      const i = { ok: true, status: 0, version: HELDOUT_BUILDS[a[0]].version, ...left };
      write(path.join(a[2], a[0], repo, 'index.json'), i);
      if (i.ok) write(path.join(a[2], a[0], repo, 'snapshot.json'), {});
    }
    if (name === 'capture.ts') write(a[5], { results: [result('falcon', stub.answer)] });
    if (name === 'score.ts') { write(a[6], {}); write(s.stdout, '# scores\n'); }
    return { status: 0 };
  };
  const log = console.log; console.log = () => {};
  try { return { record: stage(run, subjects, exec, base, opts), steps, labels: steps.map((s) => s.label) }; } finally { console.log = log; }
}
const tree = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => path.join(e.parentPath, e.name)).filter((f) => !f.startsWith(path.join(dir, 'answers') + path.sep)).sort()
  .map((f) => `${path.relative(dir, f)} ${createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`);
const heldoutNames = pinned.filter((r) => r.split === 'heldout').map((r) => r.name);

try {
  check('a dev run: the order of the steps, their arguments, and nothing written outside answers/', () => {
    const run = makeRun('dev'); const before = tree(run);
    const { record, steps, labels } = go(run, ALL, {}, { ...GO, ASK_REPOS: 'mux', ASK_ONCE: '1', CGQA_BUILD: '/x', ORACLE_EXCLUDE: 'src', KEEP: 'yes' });
    assert.equal(record.status, 'complete', record.error);
    assert.deepEqual(labels, ['frozen-files', 'gomod-mux', 'dump-click', 'dump-express', 'dump-ky', 'dump-mux', 'dump-requests', 'sample',
      ...ALL.flatMap((s) => [`index-${s}`, `capture-${s}`, `score-${s}`])]);
    assert.deepEqual(tree(run), before);
    const at = (...x: string[]) => path.join(run, 'answers', ...x);
    const args = (label: string) => steps.find((s) => s.label === label).args.slice(1);
    const sha = pinned.find((r) => r.name === 'ky').sha.slice(0, 12); const w = path.join(run, 'work', `w-ky${workSuffix('code-graph-rag')}`);
    assert.deepEqual(args('dump-ky'), [path.join(w, 'repo'), path.join(run, 'scip', `ky-${sha}-x.scip`), 'ts', path.join(w, 'snapshot.json'), at('dumps', 'ky.json')]);
    assert.equal(args('dump-express')[2], 'ts');
    assert.equal(args('dump-mux')[2], 'go');
    assert.deepEqual(args('sample'), [CORPUS, DESCRIPTION, at('drawn-sample.json'), ...['click', 'express', 'ky', 'mux', 'requests'].map((r) => at('dumps', `${r}.json`))]);
    assert.deepEqual(args('index-codegraph'), ['codegraph', path.join(run, 'repos'), at('scratch'), 'requests', 'click', 'mux', 'ky', 'express']);
    assert.deepEqual(args('capture-codegraph'), ['codegraph', at('drawn-sample.json'), at('scratch'), path.join(run, 'scip'), CORPUS, at('captures', 'codegraph.json')]);
    assert.deepEqual(args('score-codegraph'), [at('drawn-sample.json'), at('captures', 'codegraph.json'), at('scratch'), path.join(run, 'scip'), CORPUS, path.join(run, 'tables.json'), at('scores', 'codegraph.json')]);
    for (const s of steps) {
      assert.deepEqual(['ASK_REPOS', 'ASK_ONCE', 'CGQA_BUILD'].filter((k) => k in s.env), [], s.label);
      assert.equal(s.env.KEEP, 'yes');
      assert.equal(s.env.ORACLE_EXCLUDE, s.label.startsWith('dump-') ? '' : undefined, s.label);
    }
    const gomod = steps.find((s) => s.label === 'gomod-mux');
    assert.deepEqual([gomod.cmd, gomod.args, gomod.env.GOPROXY, gomod.env.GOMODCACHE], ['/go/bin/go', ['mod', 'download', 'all'], 'off', '/cache']);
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
    for (const s of [[], ['nope'], ['codegraph', 'codegraph']]) assert.throws(() => go(run, s), /subjects must be/);
    const text = fs.readFileSync(path.join(run, 'corpus-v4.txt'), 'utf8');
    write(path.join(run, 'corpus-v4.txt'), text.replace(/[0-9a-f]{40}/, '0'.repeat(40)));
    assert.throws(() => go(run), /not rows of corpus\/v4\.txt: click/);
    write(path.join(run, 'corpus-v4.txt'), text); write(path.join(run, 'tables.json'), { split: 'heldout' });
    assert.throws(() => go(run), /tables\.json is for split heldout/);
    assert.equal(fs.existsSync(path.join(run, 'answers')), false);
  });
  check('a failed frozen-file check or dump stops before any index', () => {
    for (const label of ['frozen-files', 'dump-click', 'sample']) {
      const { record, labels } = go(makeRun('dev', ['click']), ['codegraph'], { fail: (s) => (s.label === label ? 1 : undefined) });
      assert.equal(record.status, 'failed'); assert.match(record.error, new RegExp(`^${label}: exit 1: log of ${label}`)); assert.equal(labels.at(-1), label);
    }
  });

  check('missing Go modules stop the stage before any index, naming the repository', () => {
    const { record, labels } = go(makeRun('dev'), ALL, { fail: (s) => (s.label === 'gomod-mux' ? 1 : undefined) });
    assert.equal(record.status, 'failed'); assert.match(record.error, /Go modules for mux \(\.\) are not in/);
    assert.equal(labels.some((l) => l.startsWith('index-')), false);
    assert.match(go(makeRun('dev'), ALL, {}, {}).record.error, /Go modules for mux: CGQA_CGR_GO and CGQA_CGR_GOMODCACHE are not both set/);
    assert.equal(go(makeRun('dev'), ALL, {}, { CGQA_CGR_GO_FRONTEND: 'treesitter' }).record.status, 'complete');
    assert.equal(go(makeRun('dev'), ['codegraph'], {}, {}).labels.includes('gomod-mux'), false);
  });
  check("a nested module fails the stage unless the run's own download failed there too", () => {
    const nested = (known: object[]) => {
      const run = makeRun('dev', ['mux']); write(path.join(run, 'repos', 'mux', 'docs', 'go.mod'), 'module docs\n');
      write(path.join(run, 'manifest.json'), { versions: VERSIONS, goModuleDownloadFailures: known });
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
    assert.deepEqual(goModules(repo, to), [{ module: '.', required: true }, { module: 'docs', required: false }]);
    assert.ok(fs.existsSync(path.join(to, 'vendor/x/go.mod')) && fs.existsSync(path.join(to, 'docs/go.sum')));
    write(path.join(repo, 'go.work'), 'go 1.27\n');
    assert.equal(goModules(repo, to).length, 6); assert.ok(goModules(repo, to).every((m) => m.required));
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

  check('a subject that did not index a sampled repository is not asked, and the others are', () => {
    const { record, labels } = go(makeRun('dev', ['click', 'ky']), ['codegraph', 'code-review-graph'], { index: (s, repo) => (s === 'codegraph' && repo === 'ky' ? { ok: false, status: 1 } : {}) });
    assert.equal(record.status, 'complete');
    assert.deepEqual(record.subjects.codegraph, { status: 'not-indexed', notIndexed: ['ky'] });
    assert.equal(record.subjects['code-review-graph'].status, 'scored');
    assert.equal(labels.includes('capture-codegraph') || labels.includes('score-codegraph'), false);
  });
  check('an index killed, timed out or never run fails the stage and does not read as not indexed', () => {
    for (const left of [{ ok: false, status: null }, null]) {
      const { record, labels } = go(makeRun('dev', ['click', 'ky']), ['codegraph', 'code-review-graph'], { index: (s, repo) => (s === 'codegraph' && repo === 'ky' ? left : {}) });
      assert.equal(record.status, 'failed'); assert.equal(record.subjects.codegraph.status, 'failed');
      assert.match(record.error, /index-codegraph: no index and no exit status for ky/);
      assert.equal(labels.includes('capture-codegraph'), false); assert.equal(record.subjects['code-review-graph'].status, 'scored');
    }
  });
  check('a failed capture or score fails the stage after the other subjects', () => {
    for (const label of ['capture-codegraph', 'score-codegraph']) {
      const { record } = go(makeRun('dev', ['click']), ['codegraph', 'code-review-graph'], { fail: (s) => (s.label === label ? 2 : undefined) });
      assert.equal(record.status, 'failed'); assert.match(record.error, new RegExp(`^${label}: exit 2`)); assert.equal(record.subjects['code-review-graph'].status, 'scored');
    }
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
    refused(makeRun('heldout'), /without its Go type checker/, { ...GO, CGQA_CGR_GO_FRONTEND: 'treesitter' } as typeof GO);
  });
  check("a held-out index made by another build than the run's is not asked", () => {
    const { record, labels } = go(makeRun('heldout'), ['codegraph'], { drawn, index: (_, repo) => (repo === 'falcon' ? { version: 'other' } : {}) });
    assert.equal(record.status, 'failed'); assert.match(record.error, /falcon indexed by another build/); assert.equal(labels.includes('capture-codegraph'), false);
  });
  check('--recorded counts the answers that differ, on a held-out run only', () => {
    const recorded = path.join(tmp, 'recorded'); write(path.join(recorded, 'codegraph.json'), { results: [result('falcon')] });
    const differ = (answer: string) => go(makeRun('heldout'), ['codegraph'], { drawn, answer }, GO, { recorded }).record.subjects.codegraph;
    assert.deepEqual([differ('f').differ, differ('f').questions], [[], 1]);
    assert.deepEqual(differ('g').differ, ['q001 callers']);
    assert.throws(() => go(makeRun('dev'), ['codegraph'], {}, GO, { recorded }), /held-out run only/);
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
