// Hermetic checks for the unjudged-edge sampler (labels/sample-unjudged.ts, #258) on a made-up run:
// what it draws from, how many, the questions it builds, and what it refuses.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { loadSnapshot } from '../lib/snapshot.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import * as codegraph from '../lib/subjects/codegraph.ts';
import { runDir } from '../lib/subjects/names.ts';
import { graphSha256 } from '../oracle/graph-digest.ts';
import { question } from './questions.ts';
import { MAX_CANDIDATES, UNNAMED, allocate, drawSample, formOf, overloadEnd, shownName } from './sample-unjudged.ts';

let n = 0;
const test = (name: string, f: () => void) => { f(); n++; console.log(`ok    ${name}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-unjudged-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

test('shownName and formOf: what a question calls the callee, and how that shows at the site', () => {
  const at = (text: string, name: string, target = name, o: { owner?: string; coined?: boolean; twins?: boolean } = {}) => { const s = shownName(text, name, target, o); return [s, formOf(text, s)]; };
  assert.deepEqual(at('x = run(1)', 'run'), ['run', 'named']);
  assert.deepEqual(at('x = rerun(1)', 'run'), ['run', 'off-line']);
  assert.deepEqual(at('r.$get(1)', '$get'), ['$get', 'named']);
  assert.deepEqual(at('v = d["a"]', '__getitem__'), ['__getitem__', 'implicit']);
  // a constructor, by its class where the line names it
  assert.deepEqual(at('a = D(1)', '__init__', '__init__', { owner: 'D' }), ['D', 'named']);
  assert.deepEqual(at('throw new E(1)', 'constructor', 'constructor', { owner: 'E' }), ['E', 'named']);
  // an edge to a constructor: the line and the class decide, never the name the subject recorded there
  const same = (text: string, owner: string, want: [string, string], o = {}) => { for (const read of [owner, '__init__', 'cls', 'Derived']) assert.deepEqual(at(text, read, '__init__', { owner, ...o }), want, `${text} read as ${read}`); };
  same('cls = D; cls(1)', 'D', ['__init__', 'constructor']); same('x = Derived()', 'Base', ['__init__', 'constructor']);
  same('x: D = make()', 'D', ['__init__', 'constructor']); same('if isinstance(x, D): y = cls()', 'D', ['__init__', 'constructor']); same('raise D', 'D', ['__init__', 'constructor']);
  same('D.__init__(self)', 'D', ['__init__', 'named']); same('x = Derived(D())', 'D', ['D', 'named']);
  // another class has that name: the line's `D()` may make that one, so its name settles nothing
  same('x = D()', 'D', ['__init__', 'constructor'], { twins: true });
  same('x = new ns.D()', 'D', ['D', 'named']); same('x = mod.D()', 'D', ['D', 'named']);
  assert.deepEqual(at('cls(1)', 'cls', 'D'), ['cls', 'named']); // linked to the class itself
  assert.deepEqual(at('D.__init__(self)', '__init__', '__init__', { owner: 'D' }), ['__init__', 'named']);
  assert.deepEqual(at('super().__init__()', '__init__', '__init__', { owner: 'D' }), ['__init__', 'named']);
  assert.deepEqual(at('a = D[int](1)', '__init__', '__init__', { owner: 'D' }), ['D', 'named']);
  // a class the line only mentions is not what it calls
  assert.deepEqual(at('x: D = make()', '__init__', '__init__', { owner: 'D' }), ['__init__', 'constructor']);
  assert.deepEqual(at('return map(D, xs)', '__init__', '__init__', { owner: 'D' }), ['__init__', 'constructor']);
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
const node = (file: string, name: string, kind: string, start: number, end: number, qname = name) => ({ id: `${file}:${start}:${qname}:${kind}`, kind, name, qname, file, language: 'python', start, end });
const NODES = [node('m.py', 'm.py', 'file', 1, 48), node('m.py', 'D', 'class', 1, 2), node('m.py', '__init__', 'method', 2, 2, 'D::__init__'),
  node('m.py', 'run', 'function', 3, 3), node('m.py', 'go', 'function', 4, 48), node('other.py', 'run', 'function', 1, 1), node('other.py', 'run', 'import', 9, 9, 'run2')];
const RUN = 'm.py:run:3'; const OTHER = 'other.py:run:1';
/** What scoring the run as it is now, and cutting its tables, would record (SPEC §10): the graph in both results, both results in each row. */
function record(dir: string, tables: any) {
  for (const [subject, { rows }] of Object.entries<any>(tables.subjects)) for (const row of rows) {
    const w = runDir(path.join(dir, 'work'), row.repo, subject).dir; if (!w) continue;
    const file = path.join(w, 'snapshot.json'); const copy = fs.mkdtempSync(path.join(tmp, 'db-'));
    if (!fs.existsSync(file)) fs.cpSync(path.join(w, 'repo', '.codegraph'), path.join(copy, '.codegraph'), { recursive: true });
    const graph = graphSha256(fs.existsSync(file) ? loadSnapshot(file) : codegraph.snapshot(copy));
    const sha = ['out.json', 'out-missing.json'].map((f) => { editJson(path.join(w, f), (o) => { o.graphSha256 = graph; }); return createHash('sha256').update(fs.readFileSync(path.join(w, f))).digest('hex'); });
    row.inputs = { forward: sha[0], missing: sha[1] };
  }
}
const rescored = (dir: string) => { editJson(path.join(dir, 'tables.json'), (t) => record(dir, t)); return dir; };
function editJson(file: string, change: (o: any) => void) { const o = JSON.parse(fs.readFileSync(file, 'utf8')); change(o); fs.writeFileSync(file, JSON.stringify(o)); }
function makeRun(name: string, sites: Record<string, Record<string, Site[]>>, change: (tables: any) => void = () => {}, { src: SOURCES = SRC as Record<string, string[]>, nodes = NODES } = {}) {
  const dir = path.join(tmp, name); const tables: any = { spec: SPEC_VERSION, corpus: 'c.txt', noiseGate: { python: {}, javascript: {} }, averagedRepos: ['lib', 'app', 'jsapp'], diagnostic: { javascript: {} }, subjects: {} };
  for (const [subject, repos] of Object.entries(sites)) {
    tables.subjects[subject] = { callSite: subject !== 'gamma', rows: [] };
    for (const [repo, list] of Object.entries(repos)) {
      const w = path.join(dir, 'work', `w-${repo}-${subject}`);
      // run.sh clones the repository once per subject; codegraph's clone is the one the questions quote
      for (const src of [path.join(dir, 'work', `w-${repo}`, 'repo'), path.join(w, 'repo')]) {
        fs.mkdirSync(src, { recursive: true });
        for (const [f, lines] of Object.entries(SOURCES)) fs.writeFileSync(path.join(src, f), lines.join('\n'));
      }
      const buckets: Record<string, number> = {}; for (const s of list) buckets[s[2]] = (buckets[s[2]] ?? 0) + 1;
      fs.writeFileSync(path.join(w, 'out.json'), JSON.stringify({ buckets, skipped: { 'guessed:heuristic': 5, 'no-site-line': 2, 'skip-property-read': 3 }, sites: list.map(([site, nm, key, target]) => ({ site, name: nm, key, target })) }));
      fs.writeFileSync(path.join(w, 'out-missing.json'), '{}');
      fs.writeFileSync(path.join(w, 'snapshot.json'), JSON.stringify({ schema: 'graph-assay/snapshot@1', subject: { name: subject }, capabilities: { siteLines: true, siteColumns: false, unresolved: false, provenance: true }, files: [{ path: 'm.py' }], nodes, edges: [], unresolved: [] }));
      const ok = list.filter((s) => s[2].startsWith('ok')).length; const un = list.filter((s) => s[2] === UN).length;
      tables.subjects[subject].rows.push({ repo, language: repo === 'jsapp' ? 'javascript' : 'python', siteLines: subject !== 'gamma', spec: [SPEC_VERSION, SPEC_VERSION], failed: null, fwd: { strict: [ok, list.length - un], unaligned: un } });
    }
  }
  record(dir, tables); change(tables);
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
  assert.deepEqual(frame.subjects.alpha.app, { language: 'python', judged: 1, match: 1, unaligned: 41, noSiteLine: 2, sampled: 41, unread: 0, reason: { 'no-scip-ref': 41 }, form: { named: 41 } });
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
  const src = { 'm.py': ['class B:', '    def __init__(self): pass', 'class D(B):', '    def go(self):', '        super().__init__()', '        load(1)', '        load(2); p.get(1)',
    '@overload', 'def load(x: int): ...', '@overload', 'def load(x: str): ...', 'def load(x): pass',
    'class P(Protocol):', '    @overload', '    def get(self, x: int): ...', '    @overload', '    def get(self, x: str): ...', 'class Q:', '    def get(self, x): pass'] };
  const nodes = [node('m.py', 'B', 'class', 1, 2), node('m.py', '__init__', 'method', 2, 2, 'B::__init__'), node('m.py', 'D', 'class', 3, 7), node('m.py', 'load', 'function', 8, 9), node('m.py', 'load', 'function', 10, 11), node('m.py', 'load', 'function', 12, 12),
    node('m.py', 'P', 'class', 13, 17), node('m.py', 'get', 'method', 14, 15, 'P::get'), node('m.py', 'get', 'method', 16, 17, 'P::get'), node('m.py', 'Q', 'class', 18, 19), node('m.py', 'get', 'method', 19, 19, 'Q::get')];
  const { items } = drawSample(makeRun('callee', { alpha: { app: [['m.py:7', 'load', OK, 'm.py:load:12'], ['m.py:5', '__init__', UN, 'm.py:B::__init__:2'], ['m.py:6', 'load', UN, 'm.py:load:8'], ['m.py:7', 'get', UN, 'm.py:P::get:14']] } }, undefined, { src, nodes }));
  const got = Object.fromEntries(items.map((i) => [i.site.name, [i.meta.edges[0].target, ...i.candidates.map((c) => `${c.file}:${c.line}`)]]));
  // P's stubs have no implementation: they are one callee, and Q's method is another
  assert.deepEqual(got, { __init__: ['m.py:1', 'm.py:1'], load: ['m.py:12', 'm.py:12'], get: ['m.py:16', 'm.py:16', 'm.py:19'] });
});

test('overloadEnd: the oracle\'s rule for a Python overload set', () => {
  const end = (src: string, start = 1) => overloadEnd(src.split('\n'), start, 'f');
  assert.equal(end('@overload\ndef f(a): ...\n@typing.overload\ndef f(b): ...\n\n# the real one\nasync def f(x): pass'), 7);
  assert.equal(end('def f(x): pass\ndef f(y): pass'), null);
  assert.equal(end('@overload\n@wraps(\n    g,\n)\ndef f(a): ...\ndef f(x): pass'), 6);
  assert.equal(end('if A:\n    @overload\n    def f(a): ...\nelse:\n    def f(x): pass', 2), 3);
  assert.equal(end('@overload\ndef f(a): ...\ndef g():\n    def f(x): pass\ndef f(x): pass'), 5);
  assert.equal(end('def g():\n    @overload\n    def h(): ...\ndef f(x): pass', 4), null);
  assert.equal(end('@wraps\ndef g(): pass\n@overload\ndef f(a): ...\ndef f(x): pass'), null);
});

test('questions: an edge whose answer could mean several definitions on one line is marked before any label', () => {
  const src = { 'm.js': ['const a = () => 1, b = () => 2;', 'var c = bind(x), d = bind(y);', 'o = { a: { get() {} }, b: { get() {} } };', 'const ky = (i) => go(i, () => 1);', 'all(function () {}).all(function () {});', 'go(function () {});', 'class E { constructor() {} }',
    ...Array(10).fill('a(); b(); d(); o.b.get(); ky(); cb(); new E(); go(); new cls()'), 'new cls()'] };
  const f = (name: string, line: number, kind = 'function', qname = name) => node('m.js', name, kind, line, line, qname);
  const nodes = [f('a', 1), f('b', 1), f('c', 2, 'variable'), f('d', 2, 'variable'), f('get', 3, 'method', 'a::get'), f('get', 3, 'method', 'b::get'), f('ky', 4), f('anonymous_3_24', 4), f('anonymous_4_4', 5), f('anonymous_4_24', 5), f('anonymous_5_3', 6), f('E', 7, 'class'), f('constructor', 7, 'method', 'E::constructor')];
  const un: Site[] = [['m.js:8', 'b', UN, 'm.js:a:1'], ['m.js:9', 'b', UN, 'm.js:b:1'], ['m.js:8', 'd', UN, 'm.js:c:2'], ['m.js:8', 'get', UN, 'm.js:a::get:3'], ['m.js:8', 'ky', UN, 'm.js:ky:4'], ['m.js:10', 'anonymous_3_24', UN, 'm.js:anonymous_3_24:4'], ['m.js:8', 'cb', UN, 'm.js:anonymous_3_24:4'],
    ['m.js:11', 'anonymous_4_4', UN, 'm.js:anonymous_4_4:5'], ['m.js:12', 'anonymous_5_3', UN, 'm.js:anonymous_5_3:6'], ['m.js:8', 'E', UN, 'm.js:E:7'],
    // another name for the only definition on its line
    ['m.js:8', 'go', UN, 'm.js:anonymous_5_3:6'], ['m.js:18', 'cls', UN, 'm.js:E::constructor:7']];
  const { items, frame } = drawSample(makeRun('line', { alpha: { app: [['m.js:17', 'b', OK, 'm.js:b:1'], ...un] } }, undefined, { src, nodes }));
  const marked = Object.fromEntries(items.map((i) => [`${i.site.line} ${i.site.name}`, i.meta.edges[0].unread ?? 'read']));
  assert.deepEqual(marked, { '8 b': 'shared-line', '9 b': 'read', '8 d': 'shared-line', '8 get': 'shared-line', '8 ky': 'read', [`10 ${UNNAMED}`]: 'unnamed', '8 cb': 'shared-line', [`11 ${UNNAMED}`]: 'unnamed', [`12 ${UNNAMED}`]: 'unnamed', '8 E': 'read', '8 go': 'read', '18 constructor': 'constructor' });
  assert.equal(frame.subjects.alpha.app.unread, 8);
  for (const i of items) { const { meta, ...open } = i; assert.ok(meta); assert.doesNotMatch(JSON.stringify(open), /anonymous/); }
});

test('questions: an edge to a constructor whose class the line does not name is marked unread, whatever name its subject recorded', () => {
  const src = { 'b.py': ['class C:', '    def __init__(self): pass'], 'm.py': ['class C(b.C): pass', 'x = C()', 'x = C(C())', 'x = C(y, (1, 2))', 'if (C()): pass', 'class E:', '    def __init__(self): pass', 'e = E(E())'] };
  const nodes = [node('b.py', 'C', 'class', 1, 2), node('b.py', '__init__', 'method', 2, 2, 'C::__init__'), node('m.py', 'C', 'class', 1, 1), node('m.py', 'E', 'class', 6, 7), node('m.py', '__init__', 'method', 7, 7, 'E::__init__')];
  const to = 'b.py:C::__init__:2'; const edges = (name: string): Site[] => [['m.py:3', 'C', OK, 'm.py:C:1'], ...[2, 3, 4, 5].map((l): Site => [`m.py:${l}`, name, UN, to]), ['m.py:8', name, UN, 'm.py:E::__init__:7']];
  // alpha records the name on the line, beta none: one question for both
  const { items } = drawSample(makeRun('inherit', { alpha: { app: edges('C') }, beta: { app: edges('__init__') } }, undefined, { src, nodes }));
  assert.deepEqual(items.map((i) => `${i.site.line} ${i.site.name} ${i.form} ${i.meta.edges.map((e) => `${e.subject} ${e.target} ${e.unread ?? 'read'}`).join(', ')}`).sort(), [
    '2 __init__ constructor alpha b.py:1 constructor, beta b.py:1 constructor', '3 __init__ constructor alpha b.py:1 constructor, beta b.py:1 constructor',
    '4 __init__ constructor alpha b.py:1 constructor, beta b.py:1 constructor', '5 __init__ constructor alpha b.py:1 constructor, beta b.py:1 constructor', '8 E named alpha m.py:6 read, beta m.py:6 read']);
  // the line names the class, and no other class has that name: read
  const one = { 'm.py': ['class E:', '    def __init__(self): pass', 'e = E()', 'super().__init__(E())', 'E.__init__(self)'] };
  const own = [node('m.py', 'E', 'class', 1, 2), node('m.py', '__init__', 'method', 2, 2, 'E::__init__')];
  const r = drawSample(makeRun('own', { alpha: { app: [['m.py:3', 'E', OK, 'm.py:E:1'], ...[3, 4, 5].map((l): Site => [`m.py:${l}`, '__init__', UN, 'm.py:E::__init__:2'])] } }, undefined, { src: one, nodes: own }));
  assert.deepEqual(r.items.map((i) => `${i.site.line} ${i.site.name} ${i.meta.edges[0].unread ?? 'read'}`).sort(), ['3 E read', '4 E read', '5 __init__ constructor']);
  // one question, one mark: an edge to the class asked about as `__init__` is as unread as the constructor's
  const both = drawSample(makeRun('both', { alpha: { app: [['m.py:3', 'E', OK, 'm.py:E:1'], ['m.py:5', '__init__', UN, 'm.py:E:1']] }, beta: { app: [['m.py:3', 'E', OK, 'm.py:E:1'], ['m.py:5', '__init__', UN, 'm.py:E::__init__:2']] } }, undefined, { src: one, nodes: own }));
  assert.deepEqual(both.items.map((i) => i.meta.edges.map((e) => `${e.subject} ${e.unread ?? 'read'}`)), [['alpha constructor', 'beta constructor']]);
  // a constructor with no class node: still by the question
  const anon = drawSample(makeRun('anon', { alpha: { app: [['m.py:3', '__init__', OK, 'm.py:E::__init__:2'], ['m.py:5', '__init__', UN, 'm.py:E::__init__:2']] } }, undefined, { src: one, nodes: [own[1]] }));
  assert.equal(anon.items[0].meta.edges[0].unread, 'constructor');
});

test('TypeScript: no repository of it is drawn from, and an edge into a declaration file is marked', () => {
  const src = { 'm.js': ['add(1)', 'add(2)', 'function add() {}'], 'i.d.ts': ['export function add(n: number): number;'] };
  const run: Record<string, Record<string, Site[]>> = { alpha: { app: [['m.js:1', 'add', OK, 'm.js:add:3'], ['m.js:2', 'add', UN, 'i.d.ts:add:1']] } };
  const o = { src, nodes: [node('m.js', 'add', 'function', 3, 3), node('i.d.ts', 'add', 'function', 1, 1)] };
  assert.equal(drawSample(makeRun('dts', run, undefined, o)).items[0].meta.edges[0].unread, 'typescript');
  assert.throws(() => drawSample(makeRun('ts', run, (t) => { t.subjects.alpha.rows[0].language = 'typescript'; }, o)), /app: the method has no rule yet for TypeScript/);
});

test('frame: every input the sample depends on is hashed', () => {
  const dir = makeRun('hashed', BASE); const before = drawSample(dir).frame.inputs;
  const changed = (rels: string[], edit: (s: string) => string) => {
    const files = rels.map((rel) => path.join(dir, rel)); const old = files.map((f) => fs.readFileSync(f, 'utf8')); files.forEach((f, i) => fs.writeFileSync(f, edit(old[i])));
    const now = drawSample(rescored(dir)).frame.inputs; files.forEach((f, i) => fs.writeFileSync(f, old[i])); rescored(dir);
    return Object.keys(now).filter((k) => now[k] !== before[k]);
  };
  assert.deepEqual(changed(['work/w-app-alpha/snapshot.json'], (s) => s.replace('"import"', '"function"')), ['tables.json', ...['out.json', 'out-missing.json', 'snapshot.json'].map((f) => `work/w-app-alpha/${f}`)]);
  assert.deepEqual(changed(['w-app', 'w-app-alpha', 'w-app-beta'].map((w) => `work/${w}/repo/m.py`), (s) => `${s}\n`), ['work/w-app/repo']);
  // read only to list candidates: no edge of `app` in this run links or names a site there
  const lone = makeRun('lone', { alpha: { app: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, RUN]] } }); const was = drawSample(lone).frame.inputs['work/w-app/repo'];
  for (const w of ['w-app', 'w-app-alpha']) fs.appendFileSync(path.join(lone, 'work', w, 'repo', 'other.py'), '\n');
  assert.notEqual(drawSample(lone).frame.inputs['work/w-app/repo'], was);
});

test('draw: reads a codegraph database without writing in the run', () => {
  const dir = makeRun('db', { alpha: { app: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, RUN]] }, codegraph: { app: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, RUN]] } });
  const w = path.join(dir, 'work', 'w-app'); const store = path.join(w, 'repo', '.codegraph'); fs.mkdirSync(store);
  for (const f of ['out.json', 'out-missing.json']) fs.renameSync(path.join(dir, 'work', 'w-app-codegraph', f), path.join(w, f)); // codegraph's own place, and no snapshot
  const db = new DatabaseSync(path.join(store, 'codegraph.db'));
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line);
    CREATE TABLE edges (kind, source, target, line, col, provenance, metadata); CREATE TABLE unresolved_refs (from_node_id, file_path, line, col, reference_name, reference_kind);
    INSERT INTO nodes VALUES (1, 'function', 'run', 'run', 'm.py', 'python', 3, 3);`);
  db.close();
  assert.deepEqual(fs.readdirSync(store), ['codegraph.db']); rescored(dir);
  fs.chmodSync(store, 0o500);
  try {
    const { items, frame } = drawSample(dir);
    assert.deepEqual(items[0].meta.edges.map((e) => e.subject), ['alpha', 'codegraph']);
    assert.ok(frame.inputs['work/w-app/repo/.codegraph/codegraph.db']);
    assert.deepEqual(fs.readdirSync(store), ['codegraph.db']);
  } finally { fs.chmodSync(store, 0o700); }
});

test('export.ts freezes a drawn sample', () => {
  const out = path.join(tmp, 'export-in'); const dest = path.join(tmp, 'export-out'); const { items, jsonl, frame } = drawSample(base, { n: 5 });
  fs.mkdirSync(out); fs.writeFileSync(path.join(out, 'items.jsonl'), jsonl); fs.writeFileSync(path.join(out, 'frame.json'), JSON.stringify(frame)); // the sampler writes both
  fs.writeFileSync(path.join(out, 'opus.jsonl'), `${JSON.stringify({ id: items[0].id, ok: true, answer: 'm.py:3' })}\n`);
  const r = spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'export.ts'), path.join(out, 'items.jsonl'), out, dest], { encoding: 'utf8', cwd: tmp, env: { ...process.env, ORACLE_WORK: path.join(base, 'work') } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'items.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).repo), items.map((i) => i.repo));
});

test('refuses a run whose outputs are not the ones its tables show', () => {
  assert.throws(() => drawSample(makeRun('moved', BASE, (t) => { t.subjects.alpha.rows[0].fwd.unaligned++; })), /not the run the tables show/);
  assert.throws(() => drawSample(makeRun('strict', BASE, (t) => { t.subjects.alpha.rows[0].fwd.strict[0]--; })), /not the run the tables show/);
  const few = makeRun('few', BASE); const f = path.join(few, 'work', 'w-app-alpha', 'out.json'); const o = JSON.parse(fs.readFileSync(f, 'utf8')); o.sites.pop(); fs.writeFileSync(f, JSON.stringify(o)); rescored(few);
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
test('a file a snapshot names outside the repository is never read (#325)', () => {
  // an unjudged edge whose target node is in ../secret.py, beside the repository copy
  const o = { nodes: [...NODES, node('../secret.py', 'run', 'function', 1, 1)] };
  const dir = makeRun('outside', { alpha: { app: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, '../secret.py:run:1']] } }, undefined, o);
  const secret = path.join(dir, 'work', 'w-app', 'secret.py');
  // missing: nothing to read, and no error
  assert.doesNotThrow(() => drawSample(dir));
  // present: its bytes reach no input hash
  fs.writeFileSync(secret, 'def run(): pass\n'); const a = drawSample(dir).frame.inputs;
  fs.writeFileSync(secret, 'def run(): return 1\n'); const b = drawSample(dir).frame.inputs;
  assert.deepEqual(b, a);
});
// Which run is read (#339): the tables' own choice of directory, and nothing that could be another run's.
const ONE = { alpha: { app: [['m.py:6', 'run', OK, RUN], ['m.py:7', 'run', UN, RUN]] as Site[] } };
const inWork = (dir: string, ...rest: string[]) => path.join(dir, 'work', ...rest);
/** Copy the run's directories for `app` to the published names, the subject's only when `base` is false. */
const publish = (dir: string, { base: withBase = true } = {}) => { for (const s of [...(withBase ? [''] : []), '-alpha']) fs.cpSync(inWork(dir, `w-app${s}`), inWork(dir, `w-pub-app${s}`), { recursive: true }); };

test('run: the published directory the tables read, not another with the same counts', () => {
  const dir = makeRun('pub', ONE); publish(dir);
  editJson(inWork(dir, 'w-pub-app-alpha', 'out.json'), (o) => { o.sites[1].target = OTHER; }); rescored(dir);
  const { items: [i], frame } = drawSample(dir);
  assert.equal(i.meta.edges[0].target, 'other.py:1'); assert.equal(i.repo, 'w-pub-app/repo');
  assert.deepEqual(Object.keys(frame.inputs).sort(), ['tables.json', 'work/w-pub-app-alpha/out-missing.json', 'work/w-pub-app-alpha/out.json', 'work/w-pub-app-alpha/snapshot.json', 'work/w-pub-app/repo']);
});

test('run: only published directories', () => {
  const dir = makeRun('pub-only', ONE); publish(dir); const want = drawSample(makeRun('plain', ONE)).items;
  for (const s of ['', '-alpha']) fs.rmSync(inWork(dir, `w-app${s}`), { recursive: true });
  assert.deepEqual(drawSample(dir).items, want.map((i) => ({ ...i, repo: 'w-pub-app/repo' })));
});

test('run: a half-finished directory is refused, never another in its place', () => {
  const dir = makeRun('half', ONE); publish(dir); fs.rmSync(inWork(dir, 'w-pub-app-alpha', 'out-missing.json'));
  assert.throws(() => drawSample(dir), /app: alpha's run is half-finished: w-pub-app-alpha/);
  const gone = makeRun('no-run', ONE); fs.rmSync(inWork(gone, 'w-app-alpha'), { recursive: true });
  assert.throws(() => drawSample(gone), /app: no run of alpha/);
});

test('run: one repository copy behind every subject', () => {
  const mixed = makeRun('mixed', { ...ONE, beta: ONE.alpha }); publish(mixed);
  assert.throws(() => drawSample(mixed), /app: the tables' runs are from different directories: w-pub-app, w-app/);
  // the only tabled subject is published, and the copy beside it is an older run's
  const lone = makeRun('lone-pub', ONE); publish(lone, { base: false });
  assert.throws(() => drawSample(lone), /app: no repository copy at w-pub-app\/repo/);
});

test('run: a source file that is not the one a subject was run on is refused', () => {
  const dir = makeRun('stale', ONE); const own = inWork(dir, 'w-app-alpha', 'repo', 'm.py'); const text = fs.readFileSync(own, 'utf8');
  fs.writeFileSync(own, `\n${text}`); assert.throws(() => drawSample(dir), /m\.py in w-app\/repo is not the file in w-app-alpha\/repo/);
  fs.rmSync(own); assert.throws(() => drawSample(dir), /m\.py in w-app\/repo is not the file in w-app-alpha\/repo/);
  // a file the draw does not read decides nothing
  fs.writeFileSync(own, text); fs.writeFileSync(inWork(dir, 'w-app-alpha', 'repo', 'README'), 'x'); assert.doesNotThrow(() => drawSample(dir));
});

test('run: tables or results of another spec major are refused', () => {
  for (const spec of ['SPEC v8.2', null]) {
    assert.throws(() => drawSample(makeRun(`tables-${spec}`, ONE, (t) => { t.spec = spec; })), /tables\.json is scored under .*rescore the run/);
    for (const i of [0, 1]) assert.throws(() => drawSample(makeRun(`row-${spec}-${i}`, ONE, (t) => { t.subjects.alpha.rows[0].spec[i] = spec; })), /app: alpha's results are scored under .*rescore the run/);
  }
  assert.throws(() => drawSample(makeRun('row-none', ONE, (t) => { delete t.subjects.alpha.rows[0].spec; })), /app: alpha's results are scored under no recorded spec/);
  const minor = SPEC_VERSION.replace(/\.\d+$/, '.0'); // another minor of this major moves no number (SPEC §12)
  assert.doesNotThrow(() => drawSample(makeRun('minor', ONE, (t) => { t.spec = minor; t.subjects.alpha.rows[0].spec = [minor, minor]; })));
});

test('run: tables cut without the noise gate are refused', () => {
  assert.throws(() => drawSample(makeRun('no-gate', BASE, (t) => { t.noiseGate = null; t.diagnostic = {}; })), /do not gate (python|javascript) for oracle noise/);
  assert.throws(() => drawSample(makeRun('part-gate', { alpha: { ...BASE.alpha, jsapp: ONE.alpha.app } }, (t) => { delete t.noiseGate.javascript; t.diagnostic = {}; })), /do not gate javascript for oracle noise/);
});

test('run: a language every subject failed on needs no noise gate, since nothing of it is drawn', () => {
  // the tables name such a language in noiseNotGated and gate the others (SPEC §9)
  const failed = (t: any) => { for (const s of Object.values<any>(t.subjects)) for (const r of s.rows) if (r.repo === 'jsapp') r.failed = 'timeout'; };
  const dir = makeRun('lang-failed', BASE, (t) => { failed(t); delete t.noiseGate.javascript; t.diagnostic = {}; });
  const { jsonl, frame } = drawSample(dir); assert.equal(jsonl, drawSample(base).jsonl); assert.equal(frame.leftOut['alpha jsapp'], 'the run failed');
});

test('run: held-out tables have to be canonical', () => {
  assert.throws(() => drawSample(makeRun('held', ONE, (t) => { t.split = 'heldout'; t.canonical = false; })), /held-out tables that are not canonical/);
  assert.doesNotThrow(() => drawSample(makeRun('held-ok', ONE, (t) => { t.split = 'heldout'; t.canonical = true; })));
});

/** Change one of alpha's results and cut the tables again, without scoring it again. */
const recut = (dir: string, f: 'out.json' | 'out-missing.json', change: (o: any) => void) => {
  const file = inWork(dir, 'w-app-alpha', f); editJson(file, change);
  editJson(path.join(dir, 'tables.json'), (t) => { t.subjects.alpha.rows[0].inputs[f === 'out.json' ? 'forward' : 'missing'] = createHash('sha256').update(fs.readFileSync(file)).digest('hex'); });
  return dir;
};
test('run: a result file rewritten after the tables were cut is refused, whatever its counts', () => {
  for (const [f, edit] of [['out.json', (o) => { o.sites[1].target = OTHER; }], ['out-missing.json', (o) => { o.total = 1; }]] as [string, (o: any) => void][]) {
    const dir = makeRun(`rewritten-${f}`, ONE); assert.doesNotThrow(() => drawSample(dir));
    editJson(inWork(dir, 'w-app-alpha', f), edit);
    assert.throws(() => drawSample(dir), new RegExp(`w-app-alpha/${f} is not the file the tables were cut from`));
  }
});

test('run: a graph that is not the one scored is refused', () => {
  // one more function of the called name: the labellers would be shown another list, and no count tells
  const dir = makeRun('regraphed', ONE);
  editJson(inWork(dir, 'w-app-alpha', 'snapshot.json'), (s) => { s.nodes.push(node('m.py', 'run', 'method', 9, 9, 'D::run')); });
  assert.throws(() => drawSample(dir), /w-app-alpha\/out\.json was not scored on the graph beside it/);
  for (const f of ['out.json', 'out-missing.json'] as const) {
    assert.throws(() => drawSample(recut(makeRun(`other-graph-${f}`, ONE), f, (o) => { o.graphSha256 = 'a'.repeat(64); })), new RegExp(`w-app-alpha/${f} was not scored on the graph beside it`));
  }
  // the snapshot's own record of its adapter is not the graph
  const same = makeRun('same-graph', ONE); editJson(inWork(same, 'w-app-alpha', 'snapshot.json'), (s) => { s.subject.adapterSha256 = 'f'.repeat(64); });
  assert.doesNotThrow(() => drawSample(same));
});

test('run: a digest that was never recorded is refused, and the message says to rescore', () => {
  for (const [name, change] of [['none', (r) => { delete r.inputs; }], ['forward', (r) => { delete r.inputs.forward; }], ['missing', (r) => { r.inputs.missing = null; }]] as [string, (r: any) => void][]) {
    assert.throws(() => drawSample(makeRun(`no-input-${name}`, ONE, (t) => change(t.subjects.alpha.rows[0]))), /app: the tables do not record .*rescore the run/);
  }
  for (const f of ['out.json', 'out-missing.json'] as const) {
    assert.throws(() => drawSample(recut(makeRun(`no-graph-${f}`, ONE), f, (o) => { delete o.graphSha256; })), new RegExp(`w-app-alpha/${f} does not record .*rescore the run`));
  }
});

test('run: a row the draw leaves out needs no digests', () => {
  const out = (t: any) => { const { alpha, beta } = t.subjects; alpha.rows.find((r) => r.repo === 'lib').failed = 'timeout'; beta.rows.find((r) => r.repo === 'app').siteLines = false; return [...alpha.rows, ...beta.rows].filter((r) => r.repo === 'lib' || r.siteLines === false); };
  const want = drawSample(makeRun('left-out', BASE, out)); assert.deepEqual(Object.values(want.frame.leftOut).sort(), ['diagnostic language (javascript)', 'diagnostic language (javascript)', 'no judged edge', 'no site lines', 'the run failed']);
  assert.equal(drawSample(makeRun('left-out-bare', BASE, (t) => { for (const r of out(t)) delete r.inputs; })).jsonl, want.jsonl);
});
console.log(`${n} unjudged-sample checks passed`);
