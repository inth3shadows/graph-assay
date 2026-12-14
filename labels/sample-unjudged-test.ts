// Hermetic checks for the unjudged-edge sampler (labels/sample-unjudged.ts, #258) on a made-up run:
// what it draws from, how many, the questions it builds, and what it refuses.
import { spawnSync } from 'node:child_process';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { question } from './questions.ts';
import { MAX_CANDIDATES, UNNAMED, allocate, drawSample, formOf, shownName } from './sample-unjudged.ts';

let n = 0;
const test = (name: string, f: () => void) => { f(); n++; console.log(`ok    ${name}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-unjudged-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

test('shownName and formOf: what a question calls the callee, and how that shows at the site', () => {
  const at = (text: string, name: string, target = name, o: { owner?: string; coined?: boolean } = {}) => { const s = shownName(text, name, target, o); return [s, formOf(text, s)]; };
  assert.deepEqual(at('x = run(1)', 'run'), ['run', 'named']);
  assert.deepEqual(at('x = rerun(1)', 'run'), ['run', 'off-line']);
  assert.deepEqual(at('r.$get(1)', '$get'), ['$get', 'named']);
  assert.deepEqual(at('v = d["a"]', '__getitem__'), ['__getitem__', 'implicit']);
  // a constructor, by its class where the line names it
  assert.deepEqual(at('a = D(1)', '__init__', '__init__', { owner: 'D' }), ['D', 'named']);
  assert.deepEqual(at('throw new E(1)', 'constructor', 'constructor', { owner: 'E' }), ['E', 'named']);
  assert.deepEqual(at('cls = D; cls(1)', 'cls', '__init__', { owner: 'D' }), ['cls', 'named']);
  assert.deepEqual(at('D.__init__(self)', '__init__', '__init__', { owner: 'D' }), ['__init__', 'named']);
  assert.deepEqual(at('super().__init__()', '__init__', '__init__', { owner: 'D' }), ['__init__', 'named']);
  assert.deepEqual(at('return map(D, xs)', '__init__', '__init__', { owner: 'D' }), ['D', 'named']); // named, not called
  // both on one line: the class called there is the callee
  assert.deepEqual(at('super().__init__(D())', '__init__', '__init__', { owner: 'D' }), ['D', 'named']);
  assert.deepEqual(at('def __init__(self, opts=m.D()):', '__init__', '__init__', { owner: 'D' }), ['D', 'named']);
  assert.deepEqual(at('constructor() { this.x = new Foo<T>(); }', 'constructor', 'constructor', { owner: 'Foo' }), ['Foo', 'named']);
  // a constructor whose class is not on the line, in both languages: never an operator
  assert.deepEqual(at('a = make()', '__init__', '__init__', { owner: 'D' }), ['__init__', 'constructor']);
  assert.deepEqual(at('super(x);', 'constructor', 'constructor', { owner: 'Base' }), ['constructor', 'constructor']);
  // a name the subject made up, whatever its pattern; a name the subject read at the site is the source's
  assert.deepEqual(at('run(', 'iife_arrow_12_4', 'iife_arrow_12_4', { coined: true }), [UNNAMED, 'unnamed']);
  assert.deepEqual(at('cb(1)', 'cb', 'anonymous_4_2', { coined: true }), ['cb', 'named']);
  assert.deepEqual(at('chain(', 'then', 'anonymous_4_2', { coined: true }), ['then', 'off-line']);
});

test('allocate: by unjudged share, at least min, at most all', () => {
  // shares 0.1, 0.3, 0.1 of 50
  assert.deepEqual(allocate([{ judged: 900, frame: 100 }, { judged: 700, frame: 300 }, { judged: 9, frame: 1 }], 50, 1), [10, 30, 1]);
  assert.deepEqual(allocate([{ judged: 990, frame: 10 }, { judged: 100, frame: 900 }], 20, 10), [10, 20]);
  assert.deepEqual(allocate([{ judged: 5, frame: 0 }, { judged: 5, frame: 4 }], 100, 10), [0, 4]);
  assert.deepEqual(allocate([{ judged: 5, frame: 0 }], 100, 10), [0]);
});

// Two repositories that count (app, lib), one of a diagnostic language (jsapp). `alpha` and `beta` have sites, `gamma` none.
type Site = [site: string, name: string, key: string, target: string];
const UN = 'no-scip-ref|calls|x|function>meta'; const OK = 'ok|calls|x';
const SRC = { 'm.py': ['class D:', '    def __init__(self): pass', 'def run(): pass', 'def go():', '    D(1)', '    run()', '    run()', '    q()', ...Array(40).fill('    run()')], 'other.py': ['def run(): pass'] };
const node = (file: string, name: string, kind: string, start: number, end: number, qname = name) => ({ id: `${file}:${start}:${name}`, kind, name, qname, file, language: 'python', start, end });
const NODES = [node('m.py', 'm.py', 'file', 1, 48), node('m.py', 'D', 'class', 1, 2), node('m.py', '__init__', 'method', 2, 2, 'D::__init__'),
  node('m.py', 'run', 'function', 3, 3), node('m.py', 'go', 'function', 4, 48), node('other.py', 'run', 'function', 1, 1), node('other.py', 'run', 'import', 9, 9, 'run2')];
const RUN = 'm.py:run:3'; const OTHER = 'other.py:run:1';
function makeRun(name: string, sites: Record<string, Record<string, Site[]>>, change: (tables: any) => void = () => {}, { src: SOURCES = SRC as Record<string, string[]>, nodes = NODES } = {}) {
  const dir = path.join(tmp, name); const tables: any = { spec: 'SPEC v0', corpus: 'c.txt', averagedRepos: ['lib', 'app', 'jsapp'], diagnostic: { javascript: {} }, subjects: {} };
  for (const [subject, repos] of Object.entries(sites)) {
    tables.subjects[subject] = { callSite: subject !== 'gamma', rows: [] };
    for (const [repo, list] of Object.entries(repos)) {
      const src = path.join(dir, 'work', `w-${repo}`, 'repo'); const w = path.join(dir, 'work', `w-${repo}-${subject}`);
      fs.mkdirSync(src, { recursive: true }); fs.mkdirSync(w, { recursive: true });
      for (const [f, lines] of Object.entries(SOURCES)) fs.writeFileSync(path.join(src, f), lines.join('\n'));
      const buckets: Record<string, number> = {}; for (const s of list) buckets[s[2]] = (buckets[s[2]] ?? 0) + 1;
      fs.writeFileSync(path.join(w, 'out.json'), JSON.stringify({ buckets, skipped: { 'guessed:heuristic': 5, 'no-site-line': 2, 'skip-property-read': 3 }, sites: list.map(([site, nm, key, target]) => ({ site, name: nm, key, target })) }));
      fs.writeFileSync(path.join(w, 'snapshot.json'), JSON.stringify({ schema: 'graph-assay/snapshot@1', subject: { name: subject }, capabilities: { siteLines: true, siteColumns: false, unresolved: false, provenance: true }, files: [{ path: 'm.py' }], nodes, edges: [], unresolved: [] }));
      const ok = list.filter((s) => s[2].startsWith('ok')).length; const un = list.filter((s) => s[2] === UN).length;
      tables.subjects[subject].rows.push({ repo, language: repo === 'jsapp' ? 'javascript' : 'python', siteLines: subject !== 'gamma', failed: null, fwd: { strict: [ok, list.length - un], unaligned: un } });
    }
  }
  change(tables);
  fs.writeFileSync(path.join(dir, 'tables.json'), JSON.stringify(tables));
  return dir;
}
const many = (from: number, to: number, key = UN, target = RUN): Site[] => Array.from({ length: to - from + 1 }, (_, i) => [`m.py:${from + i}`, 'run', key, target]);
const BASE = {
  alpha: { app: [['m.py:5', '__init__', UN, 'm.py:D::__init__:2'], ['m.py:6', 'run', OK, RUN], ...many(9, 48)] as Site[], lib: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, RUN]] as Site[], jsapp: many(9, 20) },
  beta: { app: [['m.py:5', 'D', UN, 'm.py:D:1'], ['m.py:6', 'run', UN, OTHER], ['m.py:7', 'run', OK, RUN]] as Site[], lib: [['m.py:7', 'run', UN, OTHER]] as Site[] },
  gamma: { app: many(9, 12) },
};
const base = makeRun('base', BASE);

test('draw: only unjudged edges of the repositories the headline averages', () => {
  const { items, frame } = drawSample(base, { n: 1000 });
  assert.deepEqual(frame.repos, ['app', 'lib']);
  assert.deepEqual(Object.keys(frame.subjects), ['alpha', 'beta']);
  assert.deepEqual(frame.leftOut, { 'alpha jsapp': 'diagnostic language (javascript)', 'beta jsapp': 'diagnostic language (javascript)', 'beta lib': 'no judged edge' });
  assert.deepEqual(frame.subjects.alpha.app, { language: 'python', judged: 1, match: 1, unaligned: 41, noSiteLine: 2, sampled: 41, sharedLine: 0, reason: { 'no-scip-ref': 41 }, form: { named: 41 } });
  const edges = items.flatMap((i) => i.meta.edges.map((e) => `${e.subject} ${i.id} ${e.target}`));
  assert.equal(edges.length, 41 + 1 + 2);
  assert.equal(new Set(edges).size, edges.length);
  assert.ok(!edges.some((e) => e.startsWith('alpha u:app:m.py:6:'))); // judged: never drawn
});

test('questions: one per site and name, whoever links there, with every linked definition as a candidate', () => {
  const { items } = drawSample(base, { n: 1000 });
  const at = (id: string) => items.filter((i) => i.id === id);
  const [ctor] = at('u:app:m.py:5:D');
  assert.equal(at('u:app:m.py:5:D').length, 1);
  assert.deepEqual(ctor.meta.edges, [{ subject: 'alpha', target: 'm.py:1', reason: 'no-scip-ref' }, { subject: 'beta', target: 'm.py:1', reason: 'no-scip-ref' }]);
  assert.deepEqual(ctor.candidates, [{ file: 'm.py', line: 1, kind: 'class' }]);
  // beta's unjudged edge at line 6: alpha's judged one there is a candidate, and the import is no definition
  const [six] = at('u:app:m.py:6:run');
  assert.deepEqual(six.candidates.map((c) => `${c.file}:${c.line}`), ['m.py:3', 'other.py:1']);
  assert.deepEqual(six.meta.edges, [{ subject: 'beta', target: 'other.py:1', reason: 'no-scip-ref' }]);
  assert.equal(six.repo, 'w-app/repo');
});

test('questions: a definition of another name that a judged edge links there is a candidate', () => {
  const dir = makeRun('alias', { alpha: { app: [['m.py:7', 'run', OK, 'm.py:go:4']] }, beta: { app: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, RUN]] } });
  const { items: [i] } = drawSample(dir);
  assert.deepEqual(i.candidates.map((c) => `${c.file}:${c.line}`), ['m.py:3', 'm.py:4', 'other.py:1']);
  assert.deepEqual(i.meta.edges.map((e) => e.subject), ['beta']);
});

test('questions: nothing a labeller sees names a subject', () => {
  const { items } = drawSample(base, { n: 1000 });
  for (const i of items) assert.doesNotMatch(question(i, path.join(base, 'work', i.repo)).prompt, /alpha|beta|gamma|no-scip-ref/);
  for (const i of items) { const { meta, ...open } = i; assert.doesNotMatch(JSON.stringify(open), /alpha|beta|gamma|no-scip-ref/); assert.ok(meta); }
});

test('draw: the seed decides it, and the same seed gives the same bytes', () => {
  const a = drawSample(base, { n: 8, min: 1 });
  assert.equal(drawSample(base, { n: 8, min: 1 }).jsonl, a.jsonl);
  assert.equal(drawSample(base, { n: 8, min: 1 }).frame.itemsSha256, a.frame.itemsSha256);
  assert.notEqual(drawSample(base, { n: 8, min: 1, seed: '259' }).jsonl, a.jsonl);
});

test('draw: every edge of a stratum is as likely as the others', () => {
  const seen = new Map<string, number>(); const draws = 600; let size = 0;
  for (let s = 0; s < draws; s++) {
    const { items, frame } = drawSample(base, { n: 10, min: 1, seed: `t${s}` });
    size = frame.subjects.alpha.app.sampled;
    for (const i of items) for (const e of i.meta.edges) if (e.subject === 'alpha' && i.meta.target === 'app') seen.set(i.id, (seen.get(i.id) ?? 0) + 1);
  }
  const p = size / 41; const sd = Math.sqrt(draws * p * (1 - p));
  assert.equal(seen.size, 41);
  for (const [id, c] of seen) assert.ok(Math.abs(c - draws * p) < 4.5 * sd, `${id}: drawn ${c} times, expected ${(draws * p).toFixed(0)}`);
});

test('draw: two subjects with the same unjudged edges draw the same ones', () => {
  const dir = makeRun('same', { alpha: { app: [['m.py:6', 'run', OK, RUN], ...many(9, 48)] }, beta: { app: [['m.py:6', 'run', OK, RUN], ...many(9, 48, UN, OTHER)] } });
  const { items, frame } = drawSample(dir, { n: 12 });
  assert.equal(frame.items, 12);
  for (const i of items) assert.deepEqual(i.meta.edges.map((e) => e.subject), ['alpha', 'beta']);
});

test('draw: two edges of one subject at one site and name are two units', () => {
  const dir = makeRun('twice', { alpha: { app: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, RUN], ['m.py:7', 'run', UN, OTHER]] } });
  const { items, frame } = drawSample(dir);
  assert.equal(frame.subjects.alpha.app.sampled, 2);
  assert.deepEqual(items.map((i) => i.meta.edges.map((e) => e.target).sort()), [['m.py:3', 'other.py:1']]);
});

test('questions: at most 21 candidates, the linked ones always among them', () => {
  const extra = Array.from({ length: 30 }, (_, i) => node(`z${i}.py`, 'run', 'function', 1, 1));
  const src = { ...SRC, ...Object.fromEntries(extra.map((x) => [x.file, ['def run(): pass']])) };
  const { items: [i] } = drawSample(makeRun('crowd', { alpha: { app: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, RUN]] } }, undefined, { src, nodes: [...NODES, ...extra] }));
  assert.equal(i.candidates.length, MAX_CANDIDATES); assert.equal(i.meta.truncated, true);
  assert.ok(i.candidates.some((c) => c.file === 'm.py' && c.line === 3));
  // one call linked to 30 definitions: asked in two parts, and every edge's target is a candidate of its own part
  const all = extra.map((x): Site => ['m.py:7', 'run', UN, `${x.file}:run:1`]);
  const { items, frame } = drawSample(makeRun('fan', { alpha: { app: [['m.py:6', 'run', OK, RUN], ...all] } }, undefined, { src, nodes: [...NODES, ...extra] }));
  assert.equal(frame.subjects.alpha.app.sampled, 30);
  assert.deepEqual(items.map((x) => x.id).sort(), ['u:app:m.py:7:run', 'u:app:m.py:7:run#2']);
  assert.equal(items.flatMap((x) => x.meta.edges).length, 30);
  for (const x of items) { assert.ok(x.candidates.length <= MAX_CANDIDATES); for (const e of x.meta.edges) assert.ok(x.candidates.some((c) => `${c.file}:${c.line}` === e.target)); }
});

test('questions: one callee is one candidate (SPEC §4)', () => {
  const src = { 'm.py': ['class B:', '    def __init__(self): pass', 'class D(B):', '    def go(self):', '        super().__init__()', '        load(1)', '        load(2)',
    '@overload', 'def load(x: int): ...', '@overload', 'def load(x: str): ...', 'def load(x): pass'],
  'c.ts': ['export function pick(a: string): string;', 'export function pick(a: number): number;', 'export function pick(a: any) {', '  return a;', '}', 'pick(1); pick(2);', 'add(1)'],
  'i.d.ts': ['export function add(n: number): number;'], 'i.js': ['// add', 'exports.add = function add(n) { return n; };'] };
  const nodes = [node('m.py', 'B', 'class', 1, 2), node('m.py', '__init__', 'method', 2, 2, 'B::__init__'), node('m.py', 'D', 'class', 3, 7), node('m.py', 'load', 'function', 8, 9), node('m.py', 'load', 'function', 10, 11), node('m.py', 'load', 'function', 12, 12),
    node('c.ts', 'pick', 'function', 1, 1), node('c.ts', 'pick', 'function', 2, 2), node('c.ts', 'pick', 'function', 3, 5), node('i.d.ts', 'add', 'function', 1, 1), node('i.js', 'add', 'function', 2, 2)];
  const { items } = drawSample(makeRun('callee', { alpha: { app: [['m.py:7', 'load', OK, 'm.py:load:12'], ['m.py:5', '__init__', UN, 'm.py:B::__init__:2'], ['m.py:6', 'load', UN, 'm.py:load:8'], ['c.ts:6', 'pick', UN, 'c.ts:pick:1'], ['c.ts:7', 'add', UN, 'i.d.ts:add:1']] } }, undefined, { src, nodes }));
  const got = Object.fromEntries(items.map((i) => [i.site.name, [i.meta.edges[0].target, ...i.candidates.map((c) => `${c.file}:${c.line}`)]]));
  assert.deepEqual(got, { __init__: ['m.py:1', 'm.py:1'], load: ['m.py:12', 'm.py:12'], pick: ['c.ts:3', 'c.ts:3'], add: ['i.js:2', 'i.js:2'] });
});

test('questions: a line that starts several definitions is marked on the edge, a name nobody wrote is not shown', () => {
  const src = { 'm.js': ['const a = () => 1, b = () => 2;', 'b();', 'go(function () {});', 'b(); cb()', 'class E { constructor() {} }', 'new E()'] };
  const nodes = [node('m.js', 'a', 'function', 1, 1), node('m.js', 'b', 'function', 1, 1), node('m.js', 'anonymous_2_3', 'function', 3, 3), node('m.js', 'E', 'class', 5, 5), node('m.js', 'constructor', 'method', 5, 5, 'E::constructor')];
  const { items, frame } = drawSample(makeRun('line', { alpha: { app: [['m.js:4', 'b', OK, 'm.js:b:1'], ['m.js:2', 'b', UN, 'm.js:a:1'], ['m.js:4', 'anonymous_2_3', UN, 'm.js:anonymous_2_3:3'], ['m.js:6', 'E', UN, 'm.js:E:5']] } }, undefined, { src, nodes }));
  const by = Object.fromEntries(items.map((i) => [i.site.name, i.meta.edges]));
  assert.deepEqual(by, { b: [{ subject: 'alpha', target: 'm.js:1', reason: 'no-scip-ref', sharedLine: true }], E: [{ subject: 'alpha', target: 'm.js:5', reason: 'no-scip-ref' }], [UNNAMED]: [{ subject: 'alpha', target: 'm.js:3', reason: 'no-scip-ref' }] });
  assert.equal(frame.subjects.alpha.app.sharedLine, 1);
  for (const i of items) { const { meta, ...open } = i; assert.ok(meta); assert.doesNotMatch(JSON.stringify(open), /anonymous/); }
});

test('frame: every input the sample depends on is hashed', () => {
  const dir = makeRun('hashed', BASE); const before = drawSample(dir).frame.inputs;
  const changed = (rel: string, edit: (s: string) => string) => {
    const f = path.join(dir, rel); const old = fs.readFileSync(f, 'utf8'); fs.writeFileSync(f, edit(old));
    const now = drawSample(dir).frame.inputs; fs.writeFileSync(f, old);
    return Object.keys(now).filter((k) => now[k] !== before[k]);
  };
  assert.deepEqual(changed('work/w-app-alpha/snapshot.json', (s) => s.replace('"import"', '"function"')), ['work/w-app-alpha/snapshot.json']);
  assert.deepEqual(changed('work/w-app/repo/m.py', (s) => `${s}\n`), ['work/w-app/repo']);
});

test('draw: reads a codegraph database without writing in the run', () => {
  const dir = makeRun('db', { alpha: { app: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, RUN]] }, codegraph: { app: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, RUN]] } });
  const w = path.join(dir, 'work', 'w-app'); const store = path.join(w, 'repo', '.codegraph'); fs.mkdirSync(store);
  fs.renameSync(path.join(dir, 'work', 'w-app-codegraph', 'out.json'), path.join(w, 'out.json')); // codegraph's own place, and no snapshot
  const db = new DatabaseSync(path.join(store, 'codegraph.db'));
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line);
    CREATE TABLE edges (kind, source, target, line, col, provenance, metadata); CREATE TABLE unresolved_refs (from_node_id, file_path, line, col, reference_name, reference_kind);
    INSERT INTO nodes VALUES (1, 'function', 'run', 'run', 'm.py', 'python', 3, 3);`);
  db.close();
  assert.deepEqual(fs.readdirSync(store), ['codegraph.db']);
  fs.chmodSync(store, 0o500);
  try {
    const { items, frame } = drawSample(dir);
    assert.deepEqual(items[0].meta.edges.map((e) => e.subject), ['alpha', 'codegraph']);
    assert.ok(frame.inputs['work/w-app/repo/.codegraph/codegraph.db']);
    assert.deepEqual(fs.readdirSync(store), ['codegraph.db']);
  } finally { fs.chmodSync(store, 0o700); }
});

test('export.ts freezes a drawn sample', () => {
  const out = path.join(tmp, 'export-in'); const dest = path.join(tmp, 'export-out'); const { items, jsonl } = drawSample(base, { n: 5 });
  fs.mkdirSync(out); fs.writeFileSync(path.join(out, 'items.jsonl'), jsonl);
  fs.writeFileSync(path.join(out, 'opus.jsonl'), `${JSON.stringify({ id: items[0].id, ok: true, answer: 'm.py:3' })}\n`);
  const r = spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'export.ts'), path.join(out, 'items.jsonl'), out, dest], { encoding: 'utf8', cwd: tmp, env: { ...process.env, ORACLE_WORK: path.join(base, 'work') } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'items.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).repo), items.map((i) => i.repo));
});

test('refuses a run whose outputs are not the ones its tables show', () => {
  assert.throws(() => drawSample(makeRun('moved', BASE, (t) => { t.subjects.alpha.rows[0].fwd.unaligned++; })), /not the run the tables show/);
  assert.throws(() => drawSample(makeRun('strict', BASE, (t) => { t.subjects.alpha.rows[0].fwd.strict[0]--; })), /not the run the tables show/);
  const few = makeRun('few', BASE); const f = path.join(few, 'work', 'w-app-alpha', 'out.json'); const o = JSON.parse(fs.readFileSync(f, 'utf8')); o.sites.pop(); fs.writeFileSync(f, JSON.stringify(o));
  assert.throws(() => drawSample(few), /lists 40 of its 41 unaligned edges/);
  assert.throws(() => drawSample(makeRun('gone', { alpha: { app: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, 'm.py:run:99']] } })), /snapshot does not hold/);
  assert.throws(() => drawSample(base, { n: Number.NaN }), /whole numbers/);
});

test('draw: a failed run is left out and named', () => {
  const { frame } = drawSample(makeRun('failed', BASE, (t) => { t.subjects.alpha.rows[0].failed = 'timeout'; }));
  assert.equal(frame.leftOut['alpha app'], 'the run failed');
  assert.deepEqual(Object.keys(frame.subjects.alpha), ['lib']);
});

test('CLI: writes the sample once and never over another', () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sample-unjudged.ts'); const out = path.join(tmp, 'out');
  const run = (...a: string[]) => spawnSync(process.execPath, [script, ...a], { encoding: 'utf8' });
  const first = run(base, out, '--n', '5'); assert.equal(first.status, 0, first.stderr);
  const bytes = fs.readFileSync(path.join(out, 'items.jsonl'), 'utf8');
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'frame.json'), 'utf8')).n, 5);
  const again = run(base, out); assert.equal(again.status, 2); assert.match(again.stderr, /never replaced/);
  assert.equal(fs.readFileSync(path.join(out, 'items.jsonl'), 'utf8'), bytes);
  assert.equal(run(base).status, 2); assert.equal(run(base, '--typo').status, 2); assert.equal(run(base, path.join(tmp, 'o2'), '--typo', '3').status, 2);
});
console.log(`${n} unjudged-sample checks passed`);
