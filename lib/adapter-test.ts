#!/usr/bin/env node
// Hermetic adapter tests (part of `graph-assay check`):
//   1. mapping: each adapter's snapshot of a frozen index (lib/test/adapters/<subject>/: the source,
//      plus codegraph's .codegraph DB, code-graph-rag's export, or codebase-memory-mcp's or
//      code-review-graph's extract) equals the committed golden
//      snapshot. A change to how an adapter maps a tool's output shows up as a diff here.
//   2. sandbox: what a codegraph, codebase-memory-mcp or code-review-graph index process can see (environment, HOME, network),
//      and that code-graph-rag runs from its sandbox HOME, not from the repo, whose `.env` it would read (#168).
//   node lib/adapter-test.ts --update   rewrites the golden snapshots (after a deliberate change)
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as codegraph from './subjects/codegraph.ts';
import * as cgr from './subjects/code-graph-rag.ts';
import * as cbm from './subjects/codebase-memory-mcp.ts';
import * as crg from './subjects/code-review-graph.ts';
import * as cgc from './subjects/codegraphcontext.ts';
import { validateSnapshot } from './snapshot.ts';
import * as sandbox from './sandbox.ts';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { CORPUS, readRepos } from '../differential/builds.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
// The sandbox probes below are Node scripts: under the docker backend the container needs this Node.
process.env.GRAPH_ASSAY_SANDBOX_RO = [process.env.GRAPH_ASSAY_SANDBOX_RO, process.execPath].filter(Boolean).join(':');
const update = process.argv.includes('--update');
let n = 0;
const check = (name, fn) => { n++; try { fn(); } catch (e) { console.error(`FAIL ${name}\n${e.message}`); process.exitCode = 1; } };

// Fields that name the adapter build or the machine, not the mapping.
const normalize = (s) => JSON.parse(JSON.stringify({ ...s, subject: { ...s.subject, adapterSha256: '<hash>', version: '<version>' } }));
for (const [name, adapter] of [['codegraph', codegraph], ['code-graph-rag', cgr], ['codebase-memory-mcp', cbm], ['code-review-graph', crg], ['codegraphcontext', cgc]] as const) {
  const dir = path.join(here, 'test', 'adapters', name);
  const golden = path.join(here, 'test', 'adapters', `${name}.snapshot.json`);
  check(`${name}: snapshot of the frozen index matches the golden snapshot`, () => {
    const snap = normalize(adapter.snapshot(dir));
    if (update) fs.writeFileSync(golden, `${JSON.stringify(snap, null, 1)}\n`);
    assert.deepEqual(snap, JSON.parse(fs.readFileSync(golden, 'utf8')));
  });
  check(`${name}: snapshot validates against snapshot v1`, () => {
    const problems = validateSnapshot(adapter.snapshot(dir));
    assert.deepEqual(problems, []);
  });
}

check('codegraph sandbox: allowlisted env, private HOME, no network where unshare works', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-adapter-test-'));
  try {
    // A stand-in "build": records what the index process sees.
    const probe = path.join(tmp, 'probe.mjs');
    fs.writeFileSync(probe, `import * as fs from 'node:fs'; import * as os from 'node:os';
const ifaces = Object.entries(os.networkInterfaces()).filter(([k]) => k !== 'lo').length;
fs.writeFileSync(process.env.HOME + '/seen.json', JSON.stringify({ keys: Object.keys(process.env), home: process.env.HOME, ifaces }));\n`);
    const work = path.join(tmp, 'repo'); fs.mkdirSync(work);
    process.env.GRAPH_ASSAY_TEST_SECRET = 'x'; process.env.CODEGRAPH_TEST_SWITCH = '1';
    const home = path.join(tmp, 'home');
    const r = codegraph.index(work, probe, { args: [], home });
    delete process.env.GRAPH_ASSAY_TEST_SECRET; delete process.env.CODEGRAPH_TEST_SWITCH;
    assert.equal(r.ok, true, r.output);
    const seen = JSON.parse(fs.readFileSync(path.join(home, 'seen.json'), 'utf8'));
    assert(!seen.keys.includes('GRAPH_ASSAY_TEST_SECRET'), 'a caller variable reached the index');
    assert(seen.keys.includes('CODEGRAPH_TEST_SWITCH'), "codegraph's own switches must pass");
    assert.notEqual(seen.home, os.homedir());
    if (codegraph.canIsolateNetwork()) assert.equal(seen.ifaces, 0, 'the index process has a network interface');
    else console.log('note: unshare unavailable here; network isolation not checked');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('codebase-memory-mcp: a code file with only a File node is a file; a File never contains another file\'s definitions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-cbm-file-only-'));
  try {
    fs.mkdirSync(path.join(tmp, '.graph-assay'));
    const db = new DatabaseSync(path.join(tmp, '.graph-assay', 'cbm.db'));
    db.exec(`CREATE TABLE nodes (id, label, name, qualified_name, file_path, start_line, end_line, properties);
      CREATE TABLE edges (id, source_id, target_id, type, properties);`);
    const node = db.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    // Rows as cbm 0.12.1 writes them. Go (gorilla/mux): a File node, no Module, package-level qnames.
    // client.ts beside client.js (fixtures/cbm-candidates/cbm1): the .js file took the Module, the .ts file
    // is File-only, and cbm's File client.ts "defines" client.js's function. x.swift: File-only with an
    // extension the adapter does not know. user.tmpl: File-only, not code.
    for (const r of [[1, 'Project', 'graph-assay', 'graph-assay', '', 0, 0], [2, 'File', 'main.go', 'graph-assay.main.go.__file__', 'main.go', 0, 0],
      [3, 'Function', 'main', 'graph-assay.main', 'main.go', 3, 5], [4, 'Function', 'helper', 'graph-assay.helper', 'main.go', 7, 8],
      [5, 'File', 'user.tmpl', 'graph-assay.user.tmpl.__file__', 'user.tmpl', 0, 0],
      [10, 'Module', 'client', 'graph-assay.client', 'client.js', 1, 3], [11, 'File', 'client.js', 'graph-assay.client.js.__file__', 'client.js', 0, 0],
      [12, 'Function', 'send', 'graph-assay.client.send', 'client.js', 1, 3],
      [13, 'File', 'client.ts', 'graph-assay.client.ts.__file__', 'client.ts', 0, 0], [14, 'Function', 'encode', 'graph-assay.client.encode', 'client.ts', 1, 2],
      [30, 'File', 'x.swift', 'graph-assay.x.swift.__file__', 'x.swift', 0, 0], [31, 'Function', 'f', 'graph-assay.x.f', 'x.swift', 1, 2]]) node.run(...r, '{}');
    const edge = db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?, ?)');
    edge.run(1, 2, 3, 'DEFINES', '{}'); edge.run(2, 3, 4, 'CALLS', JSON.stringify({ line: 4, callee: 'helper', strategy: 'same_module' }));
    edge.run(3, 13, 14, 'DEFINES', '{}'); edge.run(4, 13, 12, 'DEFINES', '{}'); edge.run(5, 13, 11, 'DEFINES', '{}');
    edge.run(6, 12, 14, 'CALLS', JSON.stringify({ line: 2, callee: 'encode' }));
    db.close();
    const snap = cbm.snapshot(tmp);
    assert.deepEqual(validateSnapshot(snap), []);
    assert.deepEqual(snap.files, [{ path: 'client.js', language: 'javascript' }, { path: 'client.ts', language: 'typescript' }, { path: 'main.go', language: 'go' }]);
    assert.deepEqual(snap.nodes.filter((n) => ['main.go', 'client.ts'].includes(n.file)).map((n) => `${n.kind} ${n.qname}`),
      ['file main.go', 'function main', 'function helper', 'file client.ts', 'function encode']);
    assert.deepEqual(snap.edges.map((e) => [e.kind, e.src, e.dst, e.line]), [['contains', '2', '3', null], ['calls', '3', '4', 4], ['contains', '13', '14', null], ['calls', '12', '14', 2]]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// #49: stores cbm 0.12.1 wrote for lib/test/adapters/codebase-memory-mcp-file-only/{go,java,py} (frozen, so a
// change in cbm's naming fails here). Every file but plain.py has only a File node.
const fileOnly = (lang: string) => {
  const snap = cbm.snapshot(path.join(here, 'test', 'adapters', 'codebase-memory-mcp-file-only', lang));
  assert.deepEqual(validateSnapshot(snap), []);
  const q = new Map(snap.nodes.map((n) => [n.id, n.qname]));
  const names = (file: string) => snap.nodes.filter((n) => n.file === file && n.kind !== 'file').map((n) => n.qname).sort();
  const contains = snap.edges.filter((e) => e.kind === 'contains').map((e) => `${q.get(e.src)} > ${q.get(e.dst)}`).sort();
  return { snap, names, contains };
};
check('codebase-memory-mcp #49: Java in File-only files: containers from the directory prefix; a class named like its file keeps its members', () => {
  const { names } = fileOnly('java');
  assert.deepEqual(names('src/A.java'), ['A', 'A::Inner', 'A::Inner::run', 'A::run', 'B', 'B::other', 'B::run']);
  assert.deepEqual(names('src/Svc.java'), ['Svc', 'Svc::Api', 'Svc::Api::call', 'Svc::Mode', 'Svc::Mode::ON', 'Svc::Mode::flip', 'Svc::run']);
  // Svc.kt beside Svc.java: Kotlin names it from the stem (`src.Svc.Kt.run`), so the stem is stripped there.
  assert.deepEqual(names('src/Svc.kt'), ['Kt', 'Kt::run']);
});
check('codebase-memory-mcp #49: Python beside a same-stem file that took the Module: containers from the stem prefix; a Module file unchanged', () => {
  const { snap, names } = fileOnly('py');
  assert.deepEqual(names('pkg/aliases.py'), ['Config', 'Config::Nested', 'Config::Nested::read_config', 'Config::read_config', 'read_config']);
  assert.deepEqual(names('pkg/plain.py'), ['Plain', 'Plain::go', 'go']);
  // aliases.ini's Module (an extension the adapter does not know) still makes it a file of its own.
  assert.deepEqual(snap.files.find((f) => f.path === 'pkg/aliases.ini'), { path: 'pkg/aliases.ini', language: null });
  assert.deepEqual(names('pkg/aliases.ini'), ['x', 'y']);
});
check('codebase-memory-mcp #49: Go: a method takes the type its parent_class names, also across files; a node cbm folded from two receivers is the method its span is', () => {
  const { names, contains } = fileOnly('go');
  // router.go:7 is `func (r *Route) Match`; cbm folded Router.Match (line 6) into it (PR #96 review, V1 redesign).
  assert.deepEqual(names('router.go'), ['Route', 'Route::Match', 'Router', 'helper']);
  assert.deepEqual(names('middleware.go'), ['Route::Name', 'Router::Use']);
  assert.deepEqual(contains, ['Route > Route::Match', 'Route > Route::Name', 'Router > Router::Use', 'middleware.go > Route::Name', 'middleware.go > Router::Use',
    'router.go > Route', 'router.go > Route::Match', 'router.go > Router', 'router.go > helper']);
});
check('codebase-memory-mcp #49 (PR #96 review, C1): a Go function cbm folded with a same-named method stays a function: no owner name, no owner edge', () => {
  // a.go: `func (t *T) M()` and `func M()` are one Function node (line 7) with T's DEFINES_METHOD; d.go `func P()`
  // folds with e.go's `func (w W) P()` the same way. b.go's method U.N absorbs c.go's `func N()` as a Method: owner kept.
  const { snap, names, contains } = fileOnly('go-fold');
  assert.deepEqual(names('a.go'), ['M', 'T']);
  assert.deepEqual(names('d.go'), ['P']);
  assert.deepEqual(names('b.go'), ['U', 'U::N']);
  assert.deepEqual(contains.filter((c) => !c.endsWith('.go') && !/\.go > /.test(c)), ['U > U::N']);
  assert.equal(snap.nodes.find((n) => n.file === 'a.go' && n.name === 'M').kind, 'function');
});
check('codebase-memory-mcp #49 (PR #96 review, C2): a class cbm folded across same-stem files contains no method of the other file', () => {
  const { snap, names, contains } = fileOnly('ts-fold');
  const byId = new Map(snap.nodes.map((n) => [n.id, n]));
  const cross = snap.edges.filter((e) => e.kind === 'contains' && byId.get(e.src).file !== byId.get(e.dst).file);
  assert.deepEqual(cross.map((e) => `${byId.get(e.src).qname}@${byId.get(e.src).file} > ${byId.get(e.dst).qname}@${byId.get(e.dst).file}`), []);
  assert.ok(contains.includes('A > A::onlyJs') && contains.includes('C > C::go'));
  // pkg/m.py beside m.pyi: cbm 0.12.1 writes no node for the stub, so m.py is an ordinary Module file.
  assert.deepEqual(names('pkg/m.py'), ['P', 'P::impl_only', 'P::run']);
  assert.equal(snap.files.some((f) => f.path === 'pkg/m.pyi'), false);
});
check('codebase-memory-mcp #49 (PR #96 review, C3, C1): the same owner edge written twice is still one owner; a Function takes none', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-cbm-dup-owner-'));
  try {
    fs.mkdirSync(path.join(tmp, '.graph-assay'));
    const db = new DatabaseSync(path.join(tmp, '.graph-assay', 'cbm.db'));
    db.exec(`CREATE TABLE nodes (id, label, name, qualified_name, file_path, start_line, end_line, properties);
      CREATE TABLE edges (id, source_id, target_id, type, properties);`);
    const node = db.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const r of [[1, 'File', 'r.go', 'graph-assay.r.go.__file__', 'r.go', 0, 0], [2, 'Struct', 'R', 'graph-assay.R', 'r.go', 3, 3],
      [3, 'Method', 'Use', 'graph-assay.Use', 'r.go', 5, 5], [4, 'Function', 'Open', 'graph-assay.Open', 'r.go', 7, 7]])
      node.run(...r, Number(r[0]) >= 3 ? JSON.stringify({ parent_class: 'graph-assay.R' }) : '{}');
    const edge = db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?, ?)');
    edge.run(1, 2, 3, 'DEFINES_METHOD', '{}'); edge.run(2, 2, 3, 'DEFINES_METHOD', '{}'); edge.run(3, 2, 4, 'DEFINES_METHOD', '{}');
    db.close();
    const snap = cbm.snapshot(tmp);
    assert.equal(snap.nodes.find((n) => n.id === '3').qname, 'R::Use');
    assert.ok(snap.edges.some((e) => e.kind === 'contains' && e.src === '2' && e.dst === '3'));
    // A Function never takes an owner, even one a parent_class and an owner edge would give it (C1).
    assert.equal(snap.nodes.find((n) => n.id === '4').qname, 'Open');
    assert.ok(!snap.edges.some((e) => e.kind === 'contains' && e.dst === '4' && e.src === '2'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('codebase-memory-mcp #49 (PR #96 review, V1): a folded Go method whose only owner edge is the absorbed method\'s takes its parent_class', () => {
  // u.go `func (t T) Close` and v.go `func (w V) Close` are one node at u.go:3 (parent_class T) whose only
  // DEFINES_METHOD comes from V.
  const { names, contains } = fileOnly('go-parent');
  assert.deepEqual(names('u.go'), ['T::Close']);
  // cbm wrote no edge from T, and V's edge is the absorbed method's: no owner edge (the adapter invents none).
  assert.deepEqual(contains.filter((c) => !/\.go > /.test(c)), []);
});
check('codebase-memory-mcp #49 (PR #96 review, V2): a Go file whose prefix does not hold still names its flat methods by their owner', () => {
  // t_linux.go and t_windows.go both declare T (build tags); cbm keeps t_linux.go's, so t_windows.go's field
  // `T.h` has no container in its file and no prefix holds there.
  const { names, contains } = fileOnly('go-buildtags');
  assert.ok(names('t_windows.go').includes('T::Handle'), names('t_windows.go').join(', '));
  assert.ok(contains.includes('T > T::Handle'));
  assert.deepEqual(names('s.go'), ['S', 'S::Run']);
});
check('codebase-memory-mcp #49 (PR #96 review, round 3 N1): a Go method is never named for a type in another directory or language', () => {
  // models/user.go's `type User` has the same qname as models.py's `class User`; cbm folds the struct into the
  // Python class, so Go's Save and Name have parent_class `models.User` (in models.py).
  const { snap, names } = fileOnly('poly-fold');
  assert.deepEqual(names('models/user.go'), ['ID', 'Name', 'Save']); // the struct itself was folded away
  const byId = new Map(snap.nodes.map((n) => [n.id, n]));
  assert.deepEqual(snap.edges.filter((e) => e.kind === 'contains' && byId.get(e.src).file !== byId.get(e.dst).file), []);
  // models.py's Module is `graph-assay.models#py` (cbm steps around the `models/` directory), which prefixes none of
  // its definitions; they are named from the directory and stem, as a File-only file's are (#100).
  assert.deepEqual(names('models.py'), ['User', 'User::Name', 'User::save']);
});
check('codebase-memory-mcp #100: a Module whose qname prefixes none of its definitions takes the File-only candidates', () => {
  const mod = { id: 8, label: 'Module', qname: 'graph-assay.models#py' };
  const file = { id: 4, label: 'File', qname: 'graph-assay.models.py.__file__' };
  const defs = [{ file: 'models.py', qname: 'graph-assay.models.User' }, { file: 'models.py', qname: 'graph-assay.models.User.save' }];
  assert.equal(cbm.filePrefixes(new Map([['models.py', mod]]), defs, new Map([['models.py', file]])).get('models.py'), 'graph-assay.models');
  // A Module that prefixes any definition keeps its qname, as before; one with no File row, or no candidate that holds, gets none.
  assert.equal(cbm.filePrefixes(new Map([['models.py', { ...mod, qname: 'graph-assay.models' }]]), defs, new Map([['models.py', file]])).get('models.py'), 'graph-assay.models');
  assert.equal(cbm.filePrefixes(new Map([['models.py', mod]]), defs).has('models.py'), false);
  // Not a code file: cbm names `docs/index.md`'s sections from the directory, and they keep their names (click, requests).
  const doc = { id: 2, label: 'Module', qname: 'graph-assay.docs.index' };
  assert.equal(cbm.filePrefixes(new Map([['docs/index.md', doc]]), [{ file: 'docs/index.md', qname: 'graph-assay.docs.Welcome-to-Click' }],
    new Map([['docs/index.md', { id: 1, label: 'File', qname: 'graph-assay.docs.index.md.__file__' }]])).has('docs/index.md'), false);
  assert.equal(cbm.filePrefixes(new Map([['models.py', mod]]), [{ file: 'models.py', qname: 'graph-assay.models.Gone.run' }], new Map([['models.py', file]])).has('models.py'), false);
});
check('codebase-memory-mcp #103 review (S1, A3): one file node per path, whichever Modules cbm wrote', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-cbm-modules-'));
  try {
    fs.mkdirSync(path.join(tmp, '.graph-assay'));
    const db = new DatabaseSync(path.join(tmp, '.graph-assay', 'cbm.db'));
    db.exec(`CREATE TABLE nodes (id, label, name, qualified_name, file_path, start_line, end_line, properties);
      CREATE TABLE edges (id, source_id, target_id, type, properties);`);
    const node = db.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const r of [
      // S1: a non-code file whose only Module is not named by its path is still a file, as before #103.
      [1, 'File', 'a.ini', 'graph-assay.a.ini.__file__', 'a.ini', 0, 0], [2, 'Module', 'settings', 'graph-assay.a', 'a.ini', 1, 3],
      [3, 'Section', 'core', 'graph-assay.a.core', 'a.ini', 1, 2],
      // A3: two Modules named by the same path are one file; the second's edges are the first's.
      [4, 'File', 'b.ts', 'graph-assay.b.ts.__file__', 'b.ts', 0, 0], [5, 'Module', 'b.ts', 'graph-assay.b', 'b.ts', 1, 4],
      [6, 'Module', 'b.ts', 'graph-assay.b', 'b.ts', 1, 4], [7, 'Class', 'C', 'graph-assay.b.C', 'b.ts', 2, 3]]) node.run(...r, '{}');
    const edge = db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?, ?)');
    edge.run(1, 1, 2, 'DEFINES', '{}'); edge.run(2, 6, 7, 'DEFINES', '{}'); edge.run(3, 4, 6, 'DEFINES', '{}');
    db.close();
    const snap = cbm.snapshot(tmp);
    assert.deepEqual(validateSnapshot(snap), []);
    assert.deepEqual(snap.nodes.filter((n) => n.kind === 'file').map((n) => `${n.id} ${n.file}`).sort(), ['2 a.ini', '5 b.ts']);
    assert.deepEqual(snap.nodes.filter((n) => n.kind !== 'file').map((n) => `${n.file} ${n.qname}`).sort(), ['a.ini core', 'b.ts C']);
    assert.deepEqual(snap.edges.map((e) => `${e.kind} ${e.src} ${e.dst}`), ['contains 5 7']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('codebase-memory-mcp #97: a TypeScript namespace is a definition in its file, not the file', () => {
  // cbm 0.12.1 stores `namespace NS` as a Module whose name is `NS`; the file's own Module is named by its path.
  const { snap, names, contains } = fileOnly('ts-ns');
  const files = snap.nodes.filter((n) => n.kind === 'file').map((n) => n.file).sort();
  assert.deepEqual(files, ['src/nested.ts', 'src/onlyns.json', 'src/onlyns.ts', 'src/solo.ts']);
  assert.deepEqual(names('src/solo.ts'), ['A', 'A::run', 'B', 'B::run', 'NS', 'NS::inner']);
  assert.equal(snap.nodes.find((n) => n.qname === 'NS').kind, 'namespace');
  // onlyns.json took the stem's Module, so onlyns.ts has only a File node and a namespace: #49's prefix rule (PR #96).
  assert.deepEqual(names('src/onlyns.ts'), ['Q', 'Q::run', 'Z', 'Z::zz']);
  assert.deepEqual(names('src/nested.ts'), ['Outer', 'Outer::Inner', 'Outer::Inner::f', 'Outer::g', 'top']);
  const q = new Map(snap.nodes.map((n) => [n.id, n.qname]));
  assert.deepEqual(snap.edges.filter((e) => e.kind === 'calls').map((e) => `${q.get(e.src)} > ${q.get(e.dst)}`).sort(), ['Outer::Inner::f > Outer::g', 'top > Outer::Inner::f']);
  assert.ok(contains.includes('src/solo.ts > NS') && contains.includes('src/onlyns.ts > Z'), contains.join(', '));
});
check('codebase-memory-mcp #49: no prefix holds (a container cbm did not write): the file keeps bare names', () => {
  const rows = [{ id: 1, label: 'File', qname: 'graph-assay.pkg.m.py.__file__' }];
  const prefixes = cbm.filePrefixes(new Map([['pkg/m.py', rows[0]]]), [{ file: 'pkg/m.py', qname: 'graph-assay.pkg.m.Gone.run' }]);
  assert.equal(prefixes.has('pkg/m.py'), false);
  // A File qname of another shape (cbm's .html test resources): no prefix either.
  assert.equal(cbm.filePrefixes(new Map([['a/b.py', { id: 2, label: 'File', qname: 'a/b.py' }]]), [{ file: 'a/b.py', qname: 'graph-assay.a.b.f' }]).has('a/b.py'), false);
});

check('codebase-memory-mcp sandbox: allowlisted env, private HOME and cache, root confined, no network where unshare works', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-adapter-test-'));
  try {
    // A stand-in binary: records what the index process sees.
    const probe = path.join(tmp, 'probe.mjs');
    fs.writeFileSync(probe, `#!${process.execPath}
import * as fs from 'node:fs'; import * as os from 'node:os';
const ifaces = Object.entries(os.networkInterfaces()).filter(([k]) => k !== 'lo').length;
fs.writeFileSync(process.env.HOME + '/seen.json', JSON.stringify({ keys: Object.keys(process.env), env: process.env, ifaces }));\n`, { mode: 0o755 });
    const work = path.join(tmp, 'repo'); fs.mkdirSync(work);
    process.env.GRAPH_ASSAY_TEST_SECRET = 'x'; process.env.CBM_WORKERS = '2'; process.env.CBM_DOWNLOAD_URL = 'http://example.invalid';
    const home = path.join(tmp, 'home');
    const r = cbm.index(work, probe, { args: [], home });
    delete process.env.GRAPH_ASSAY_TEST_SECRET; delete process.env.CBM_WORKERS; delete process.env.CBM_DOWNLOAD_URL;
    assert.equal(r.ok, true, r.output);
    const seen = JSON.parse(fs.readFileSync(path.join(home, 'seen.json'), 'utf8'));
    assert(!seen.keys.includes('GRAPH_ASSAY_TEST_SECRET'), 'a caller variable reached the index');
    assert(!seen.keys.includes('CBM_DOWNLOAD_URL'), 'a cbm setting outside the allowlist reached the index');
    assert.equal(seen.env.CBM_WORKERS, '2', "cbm's tuning switches must pass");
    assert.notEqual(seen.env.HOME, os.homedir());
    assert(seen.env.CBM_CACHE_DIR.startsWith(seen.env.HOME), 'the cache must live in the sandbox HOME');
    assert.equal(seen.env.CBM_ALLOWED_ROOT, work);
    if (cbm.canIsolateNetwork()) assert.equal(seen.ifaces, 0, 'the index process has a network interface');
    else console.log('note: unshare unavailable here; network isolation not checked');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

/** Set env vars for the duration of `fn`, then restore what the caller had. */
const withEnv = <T>(vars: Record<string, string>, fn: () => T): T => {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
};

check('code-review-graph sandbox: allowlisted env, private HOME and data dir, repo root pinned, enrichment off, no network where unshare works', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-adapter-test-'));
  try {
    // A stand-in program: records what it sees and, like `build`, writes a graph.db into CRG_DATA_DIR.
    const probe = path.join(tmp, 'probe.mjs');
    fs.writeFileSync(probe, `#!${process.execPath}
import * as fs from 'node:fs'; import * as os from 'node:os'; import { DatabaseSync } from 'node:sqlite';
const ifaces = Object.entries(os.networkInterfaces()).filter(([k]) => k !== 'lo').length;
fs.writeFileSync(process.env.HOME + '/seen.json', JSON.stringify({ keys: Object.keys(process.env), env: process.env, ifaces, argv: process.argv.slice(2), cwd: process.cwd() }));
fs.mkdirSync(process.env.CRG_DATA_DIR, { recursive: true });
const db = new DatabaseSync(process.env.CRG_DATA_DIR + '/graph.db');
db.exec("CREATE TABLE IF NOT EXISTS nodes (kind, name, qualified_name, file_path, line_start, line_end, language, parent_name); CREATE TABLE IF NOT EXISTS edges (id, kind, source_qualified, target_qualified, file_path, line, extra, confidence_tier, target_resolution)");
db.close();\n`, { mode: 0o755 });
    const work = path.join(tmp, 'repo'); fs.mkdirSync(work);
    let r; const first = path.join(tmp, 'home0');
    withEnv({ GRAPH_ASSAY_TEST_SECRET: 'x', CRG_SERIAL_PARSE: '1', CRG_OPENAI_API_KEY: 'x', CRG_REPO_ROOT: '/elsewhere' }, () => { r = crg.index(work, probe, { home: first }); });
    assert.equal(r.ok, true, r.output);
    const seen = JSON.parse(fs.readFileSync(path.join(first, 'seen.json'), 'utf8'));
    assert(!seen.keys.includes('GRAPH_ASSAY_TEST_SECRET'), 'a caller variable reached the index');
    assert(!seen.keys.includes('CRG_OPENAI_API_KEY'), 'an embedding-provider key reached the index');
    assert.equal(seen.env.CRG_SERIAL_PARSE, '1', "crg's parse switches must pass");
    assert.equal(seen.env.CRG_DISABLE_ENRICHMENT, '1');
    // crg walks up to the nearest .git unless told the root: the indexed dir, never a caller's value
    assert.equal(seen.env.CRG_REPO_ROOT, work);
    assert.deepEqual(seen.argv, ['build', '--repo', work]);
    // crg starts `python -c`, which imports from its working directory first: never the repository
    assert.equal(seen.cwd, fs.realpathSync(first)); assert.equal(seen.env.PYTHONSAFEPATH, '1');
    assert.notEqual(seen.env.HOME, os.homedir());
    assert(seen.env.CRG_DATA_DIR.startsWith(seen.env.HOME) && seen.env.CRG_HOME.startsWith(seen.env.HOME), 'crg state must live in the sandbox HOME');
    assert(fs.existsSync(path.join(work, '.graph-assay', 'crg.db')), 'a default build extracts the graph');
    if (crg.canIsolateNetwork()) assert.equal(seen.ifaces, 0, 'the index process has a network interface');
    else console.log('note: unshare unavailable here; network isolation not checked');
    // an explicit full rebuild with a kept HOME must refresh the extract, not leave the last one
    const home = path.join(tmp, 'home');
    assert.equal(crg.index(work, probe, { home }).ok, true);
    fs.writeFileSync(path.join(work, '.graph-assay', 'crg.db'), 'stale');
    const again = crg.index(work, probe, { home, args: ['build'] });
    assert.equal(again.ok, true, again.output);
    assert.notEqual(fs.readFileSync(path.join(work, '.graph-assay', 'crg.db'), 'utf8').slice(0, 5), 'stale', 'args [build] left a stale extract');
    // crg's update ignores CRG_REPO_ROOT, so it needs --repo too; an explicit --repo is kept as given
    assert.equal(crg.index(work, probe, { home, args: ['update'] }).ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'seen.json'), 'utf8')).argv, ['update', '--repo', work]);
    assert.equal(crg.index(work, probe, { home, args: ['update', '--repo', work] }).ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'seen.json'), 'utf8')).argv, ['update', '--repo', work]);
    assert.equal(crg.index(work, probe, { home, args: ['update', `--repo=${work}`] }).ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'seen.json'), 'utf8')).argv, ['update', `--repo=${work}`]);
    // the `env` option adds switches but never re-roots crg
    assert.equal(crg.index(work, probe, { home, env: { CRG_REPO_ROOT: '/elsewhere', PYTHONSAFEPATH: '' } }).ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'seen.json'), 'utf8')).env.CRG_REPO_ROOT, work);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'seen.json'), 'utf8')).env.PYTHONSAFEPATH, '1');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

/** A crg store `file` with the columns extract() and snapshot() read. */
const crgStore = (file: string, nodes: unknown[][], edges: unknown[][]) => {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE nodes (kind, name, qualified_name, file_path, line_start, line_end, language, parent_name);
           CREATE TABLE edges (id, kind, source_qualified, target_qualified, file_path, line, extra, confidence_tier, target_resolution);`);
  db.exec('BEGIN');
  const pn = db.prepare('INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?)'); const pe = db.prepare('INSERT INTO edges VALUES (?,?,?,?,?,?,?,?,?)');
  for (const n of nodes) pn.run(...(n as any[]));
  for (const e of edges) pe.run(...(e as any[]));
  db.exec('COMMIT');
  db.close();
};

/** For a stub docker: what the first program in the container says when it was given a mark (STARTER in lib/sandbox.ts). */
const STARTED = `case " $* " in *' -i '*) read -r mark; echo "$mark here" >&2;; esac\n`;
/** What an index says that ends because its tool was not started. */
const notStarted = (index: () => unknown) => { let said = ''; assert.throws(index, (e: Error) => { said = e.message; return e instanceof sandbox.NotStarted; }); return said; };
/** A stand-in CodeGraphContext install: `bin/cgc` records what it sees and runs `body`, `bin/python` writes `graph` where the reader would. */
const cgcVenv = (tmp: string, { body = '', graph = { counts: { File: 0, CALLS: 0, HEURISTIC_CALLS: 0, INHERITS: 0 }, nodes: [], edges: [] } as unknown, python = '' } = {}) => {
  const bin = path.join(tmp, 'venv', 'bin'); fs.mkdirSync(bin, { recursive: true });
  for (const d of ['parsers', 'lib/python3.12/site-packages']) fs.mkdirSync(path.join(tmp, 'venv', d), { recursive: true });
  const seen = (file: string) => `#!${process.execPath}
import * as fs from 'node:fs'; import * as os from 'node:os';
const ifaces = Object.entries(os.networkInterfaces()).filter(([k]) => k !== 'lo').length; const args = process.argv.slice(2); const at = args[0] === 'index' ? args[1] + '/.cgcignore' : '';
fs.writeFileSync(process.env.HOME + '/${file}', JSON.stringify({ env: process.env, ifaces, args, cwd: process.cwd(), ignore: at && fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : null }));\n`;
  fs.writeFileSync(path.join(bin, 'cgc'), `${seen('cgc.json')}${body}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'python'), `${seen('python.json')}${python}\nfs.writeFileSync(args[3], ${JSON.stringify(JSON.stringify(graph))});\n`, { mode: 0o755 });
  return path.join(bin, 'cgc');
};
const inTmp = (fn: (tmp: string, work: string) => void) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-cgc-'))); const work = path.join(tmp, 'repo'); fs.mkdirSync(work);
  try { fn(tmp, work); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
};
const noIsolation = (what: string) => { sandbox.resetBackend(); if (sandbox.isolated()) return false; console.log(`note: no isolation here; ${what} not checked`); return true; };

check('codegraphcontext sandbox: fixed env, run from a private HOME, parsers named, no network; its ignore file is there only during the index (#373)', () => {
  if (noIsolation('codegraphcontext')) return;
  inTmp((tmp, work) => {
    const build = cgcVenv(tmp); const home = path.join(tmp, 'home'); fs.writeFileSync(path.join(work, 'a.py'), 'x = 1\n');
    fs.mkdirSync(path.join(work, '.graph-assay')); fs.writeFileSync(path.join(work, '.graph-assay', 'cgc.json'), 'stale');
    fs.mkdirSync(path.join(home, '.codegraphcontext'), { recursive: true }); fs.writeFileSync(path.join(home, '.codegraphcontext', 'old-store'), '');
    let r; withEnv({ GRAPH_ASSAY_TEST_SECRET: 'x', SCIP_INDEXER: 'true', CGC_LOAD_PROJECT_ENV: '1', DEFAULT_DATABASE: 'neo4j' }, () => { r = cgc.index(work, build, { home, env: { SCIP_INDEXER: 'true', CGC_RUNTIME_DB_TYPE: 'neo4j', CGC_RUNTIME_DB_PATH: '/tmp/x' } }); });
    assert.equal(r.ok, true, r.output); assert.match(r.output, /1 source file\(s\) are not in the graph .*a\.py/);
    const read = (f: string) => JSON.parse(fs.readFileSync(path.join(home, f), 'utf8')); const [tool, py] = [read('cgc.json'), read('python.json')];
    for (const [what, s] of [['index', tool], ['reader', py]]) {
      for (const k of ['GRAPH_ASSAY_TEST_SECRET', 'CGC_LOAD_PROJECT_ENV', 'CGC_RUNTIME_DB_TYPE', 'CGC_RUNTIME_DB_PATH']) assert(!(k in s.env), `${what}: ${k} of the caller got in`);
      assert.deepEqual([s.env.SCIP_INDEXER, s.env.DEFAULT_DATABASE, s.env.CGC_IGNORE_PROJECT_ENV, s.env.PYTHONSAFEPATH], ['false', 'kuzudb', '1', '1'], what);
      assert.equal(s.cwd, home, `${what}: runs from its HOME, never from the repository`); assert.equal(s.env.HOME, home); assert.equal(s.ifaces, 0, `${what} has a network interface`);
    }
    assert(!fs.existsSync(path.join(home, '.codegraphcontext', 'old-store')), 'the store of an earlier index in this HOME is still there');
    assert.deepEqual(tool.args, ['index', work, '--no-progress']); assert.equal(tool.env.TREE_SITTER_LANGUAGE_PACK_LIBS_DIR, path.join(tmp, 'venv/parsers'));
    assert.equal(py.env.PYTHONPATH, path.join(tmp, 'venv/lib/python3.12/site-packages')); assert.equal(py.args[0], '-c');
    assert.equal(tool.ignore, '', 'an empty ignore file is there while the tool indexes');
    assert.deepEqual(fs.readdirSync(work).sort(), ['.graph-assay', 'a.py'], 'the repository holds something new');
    assert.deepEqual(cgc.snapshot(work).nodes, []); assert.equal(cgc.snapshot(work).subject.config!.sourceFilesNotInGraph, 1);
    // no parsers: said before anything is run
    fs.rmSync(path.join(tmp, 'venv/parsers'), { recursive: true }); assert.match(notStarted(() => cgc.index(work, build)), /no parsers at .*setup\.sh --cgc/);
  });
});

check('codegraphcontext: a plain ignore file is kept, where a link or folder is there the tool is not started, and ours is removed after a failure (#373)', () => {
  if (noIsolation("codegraphcontext's ignore file")) return;
  inTmp((tmp, work) => {
    const build = cgcVenv(tmp); const ignore = path.join(work, '.cgcignore'); const home = path.join(tmp, 'home');
    fs.writeFileSync(ignore, 'gen/\n'); const r = cgc.index(work, build, { home }); assert.equal(r.ok, true, r.output);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'cgc.json'), 'utf8')).ignore, 'gen/\n'); assert.equal(fs.readFileSync(ignore, 'utf8'), 'gen/\n');
    fs.rmSync(ignore); fs.rmSync(path.join(work, '.graph-assay'), { recursive: true }); const victim = path.join(tmp, 'victim');
    for (const target of [victim, path.join(tmp, 'missing')]) {
      fs.writeFileSync(victim, 'host file'); fs.symlinkSync(target, ignore);
      assert.match(notStarted(() => cgc.index(work, build)), /not a plain file/); assert.equal(fs.readlinkSync(ignore), target, 'the link is left as it was');
      assert.equal(fs.readFileSync(victim, 'utf8'), 'host file'); assert(!fs.existsSync(path.join(tmp, 'missing')), 'a file was made through the link'); fs.rmSync(ignore);
    }
    fs.mkdirSync(ignore); assert.match(notStarted(() => cgc.index(work, build)), /not a plain file/); assert(fs.statSync(ignore).isDirectory()); fs.rmdirSync(ignore);
    for (const broken of [{ body: 'process.exit(3);' }, { python: 'process.exit(3);' }, { python: `fs.writeFileSync(args[3], '{"counts":{},"nodes":[],"edges":[]}'); process.exit(3);` }, { graph: {} }]) {
      fs.rmSync(path.join(tmp, 'venv'), { recursive: true }); const f = cgc.index(work, cgcVenv(tmp, broken));
      assert.equal(f.ok, false, JSON.stringify(broken)); assert.deepEqual(fs.readdirSync(work), [], `files are left after a failed index (${JSON.stringify(broken)})`);
    }
  });
});

check('codegraphcontext: a link the tool leaves in its HOME fails the index; a run refused for want of isolation leaves the repo as it was (#373)', () => {
  inTmp((tmp, work) => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      sandbox.resetBackend(); fs.mkdirSync(path.join(work, '.graph-assay'));
      assert.match(notStarted(() => cgc.index(work, cgcVenv(tmp))), /refusing to run without isolation/); assert.deepEqual(fs.readdirSync(work), ['.graph-assay']);
    });
    if (noIsolation('a link in its HOME')) return;
    const victim = path.join(tmp, 'victim.json'); fs.writeFileSync(victim, '{"counts":{},"nodes":[],"edges":[]}');
    const l = cgc.index(work, cgcVenv(tmp, { python: `fs.symlinkSync(${JSON.stringify(victim)}, args[3]); process.exit(0);` }));
    assert.equal(l.ok, false); assert.match(l.output, /graph\.json is a link/); assert.deepEqual(fs.readdirSync(work), []);
  });
});

check('codegraphcontext extract: files, parameters, repeated names, guesses and what is left out; the row order does not matter (#373)', () => {
  inTmp((_tmp, work) => {
    for (const [f, t] of [['a.py', 'import os\n\ndef run(fn):\n    fn()\n\nrun(1)\n'], ['s.css', 'tfoot th, tfoot td {}\n'], ['m.go', 'package m\n'], ['skipped.ts', '']]) fs.writeFileSync(path.join(work, f), t);
    const at = (f: string) => path.join(work, f);
    const raw: cgc.Raw = { counts: { Repository: 1, File: 3, Module: 1, Function: 4, Parameter: 1, Class: 4, ExternalClass: 1, CALLS: 5, HEURISTIC_CALLS: 1, INHERITS: 2 }, nodes: [
      { key: '0:0', label: 'Repository', name: 'repo', path: work },
      { key: '1:0', label: 'File', name: 'a.py', path: at('a.py'), language: 'python' }, { key: '1:1', label: 'File', name: 's.css', path: at('s.css'), language: 'css' }, { key: '1:2', label: 'File', name: 'm.go', path: at('m.go'), language: 'go' },
      { key: '3:0', label: 'Module', name: 'os', lang: 'python' },
      { key: '4:0', label: 'Function', name: '<module>', path: at('a.py'), line_number: 1, end_line: 6, lang: 'python' },
      { key: '4:1', label: 'Function', name: 'run', path: at('a.py'), line_number: 3, end_line: 4, lang: 'python' },
      { key: '4:2', label: 'Function', name: 'Get', path: at('m.go'), line_number: 9, end_line: null, class_context: 'Router', lang: 'go' },
      { key: '4:3', label: 'Function', name: 'far', path: '/elsewhere/x.py', line_number: 1, end_line: 2, lang: 'python' },
      { key: '17:0', label: 'Parameter', name: 'fn', path: at('a.py'), function_line_number: 3 },
      { key: '5:0', label: 'Class', name: 'tfoot', path: at('s.css'), line_number: 1, end_line: 1, occurrence_index: 0 }, { key: '5:1', label: 'Class', name: 'tfoot', path: at('s.css'), line_number: 1, end_line: 1, occurrence_index: 1 },
      { key: '5:2', label: 'Class', name: 'Router', path: at('m.go'), line_number: 3, end_line: 5, lang: 'go' },
      { key: '5:3', label: 'Class', name: 'Sub', path: at('a.py'), line_number: 5, end_line: 5, lang: 'python' }, { key: '9:0', label: 'ExternalClass', name: 'Base' }], edges: [
      { table: 'INHERITS', src: '5:3', dst: '5:2' }, { table: 'INHERITS', src: '5:3', dst: '9:0' },
      { table: 'CALLS', src: '4:0', dst: '4:1', line_number: 6, full_call_name: 'run', resolution_tier: 2 },
      { table: 'CALLS', src: '4:1', dst: '17:0', line_number: 4, full_call_name: 'fn', resolution_tier: 2 },
      { table: 'CALLS', src: '4:1', dst: '4:3', line_number: 4, resolution_tier: 4 }, { table: 'CALLS', src: '4:1', dst: '3:0', line_number: 4 },
      { table: 'CALLS', src: '4:2', dst: '5:2', line_number: 0, full_call_name: 'Router' },
      { table: 'HEURISTIC_CALLS', src: '4:2', dst: '4:1', line_number: 9, full_call_name: 'run', resolution_tier: 8 }] };
    const g = cgc.extract(raw, work); const node = (n: string) => g.nodes.filter((x) => x.name === n);
    assert.deepEqual(g.left, { folders: 1, modules: 1, noPath: 3, edges: 2, extends: 1 }); assert.deepEqual(g.unread, ['skipped.ts']);
    assert.deepEqual(node('fn').map((n) => [n.kind, n.qname, n.start, n.end]), [['parameter', 'run::fn', 3, 4]], 'a parameter spans its function');
    assert.equal(new Set(node('tfoot').map((n) => n.id)).size, 2, 'two of one name on a line keep separate nodes');
    assert.deepEqual(node('Get').map((n) => [n.qname, n.start, n.end]), [['Router::Get', 9, 9]]); assert.deepEqual(node('a.py').map((n) => [n.kind, n.start, n.end]), [['file', 1, 7]]);
    const name = new Map(g.nodes.map((n) => [n.id, n.qname])); const text = (x: unknown) => JSON.stringify(x);
    assert.deepEqual(g.edges.filter((e) => e.kind === 'extends').map((e) => [name.get(e.src), name.get(e.dst), e.line, e.provenance]), [['Sub', 'Router', null, null]], 'a class outside the repository is counted, not linked');
    assert.deepEqual(g.edges.filter((e) => e.kind === 'calls').map((e) => text([name.get(e.src), name.get(e.dst), e.line, e.ref, e.resolvedBy, e.provenance])).sort(), [
      ['Router::Get', 'Router', null, 'Router', null, null], ['Router::Get', 'run', 9, 'run', 'tier 8', 'heuristic'], ['a.py', 'run', 6, 'run', 'tier 2', null], ['run', 'run::fn', 4, 'fn', 'parameter', null]].map(text).sort());
    const other = cgc.extract({ counts: raw.counts, nodes: [...raw.nodes].reverse(), edges: [...raw.edges].reverse() }, work); assert.deepEqual(other, g);
    assert.throws(() => cgc.extract({ ...raw, edges: [{ ...raw.edges[0], source: 'scip' }] }, work), /SCIP/);
  });
});

check('codegraphcontext extract: a function on line 1 keeps its parameters; a file it could not parse, or a stub, counts as not read (#373)', () => {
  inTmp((_tmp, work) => {
    for (const [f, t] of [['a.py', 'def run(fn):\n    fn()\n\ndef fn(): pass\n'], ['deep.py', 'x = 1\n'], ['stub.pyi', 'x: int\n'], ['empty.py', '']]) fs.writeFileSync(path.join(work, f), t);
    const at = (f: string) => path.join(work, f);
    const g = cgc.extract({ counts: {}, nodes: [
      { key: '1:0', label: 'File', name: 'a.py', path: at('a.py'), language: 'python' }, { key: '1:1', label: 'File', name: 'deep.py', path: at('deep.py'), language: null }, { key: '1:2', label: 'File', name: 'empty.py', path: at('empty.py'), language: 'python' },
      { key: '4:0', label: 'Function', name: '<module>', path: at('a.py'), line_number: 1, end_line: 4, lang: 'python' }, { key: '4:1', label: 'Function', name: 'run', path: at('a.py'), line_number: 1, end_line: 2, lang: 'python' },
      { key: '17:0', label: 'Parameter', name: 'fn', path: at('a.py'), function_line_number: 1 }], edges: [] }, work);
    assert.deepEqual(g.nodes.filter((n) => n.kind === 'parameter').map((n) => [n.qname, n.start, n.end]), [['run::fn', 1, 2]], 'the span is the function\'s, not the one of the made-up <module>');
    assert.deepEqual(g.unread, ['deep.py', 'stub.pyi']);
  });
});

/** Settings under which lib/sandbox.ts isolates with a stand-in that runs its arguments and logs them: a test's stub program need not exist in the sandbox image. */
const standInUnshare = (tmp: string) => {
  const bin = path.join(tmp, 'stand-in'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'unshare'), `#!/bin/sh\necho "$*" >> ${path.join(tmp, 'unshare.log')}\nshift\nexec "$@"\n`, { mode: 0o755 });
  return { GRAPH_ASSAY_ISOLATION: 'unshare', PATH: `${bin}:${process.env.PATH}` };
};
check('the version of a tool is asked in the sandbox, from an empty HOME of its own; what cannot start is named; a version is asked once', () => {
  inTmp((tmp) => {
    const how = standInUnshare(tmp); const asked = path.join(tmp, 'unshare.log'); const log = path.join(tmp, 'log.json');
    const env = (vars: Record<string, string>, fn: () => void) => withEnv({ ...how, GRAPH_ASSAY_TEST_SECRET: 'x', ...vars }, () => { sandbox.resetBackend(); fn(); }); // each call makes a new choice of backend
    for (const [name, tool, confined] of [['cgr', cgr, true], ['cbm', cbm, false], ['crg', crg, false], ['cgc', cgc, true]] as const) {
      const at = path.join(tmp, name); const put = (says: string) => fs.writeFileSync(at, `#!${process.execPath}\nconst fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), env: process.env, home: fs.readdirSync(process.env.HOME) })); ${says}\n`, { mode: 0o755 });
      env({}, () => {
        put("console.error('cannot run'); process.exit(3);"); assert.deepEqual(tool.versionInfo(at), { version: null, error: `${at} --version: exit 3: cannot run` });
        put(`console.log('${name} 7.8.9');`); assert.deepEqual(tool.versionInfo(at), { version: '7.8.9' }, 'a failure is not kept');
        const seen = JSON.parse(fs.readFileSync(log, 'utf8'));
        assert.equal(seen.cwd, seen.env.HOME, name); assert(!fs.existsSync(seen.env.HOME), 'its HOME is removed'); assert.deepEqual(seen.home.sort(), ['.gitconfig', 'tmp']);
        assert(!('GRAPH_ASSAY_TEST_SECRET' in seen.env), name); assert.equal(seen.env.TMPDIR, path.join(seen.env.HOME, 'tmp'));
        assert.equal(seen.env.PATH, name === 'cgr' ? `${tmp}:/usr/bin:/bin` : '/usr/bin:/bin');
        assert.equal(fs.readFileSync(asked, 'utf8'), `-rn ${at} --version\n`.repeat(2), `${name} ran outside the sandbox`);
        put("process.exit(1);"); assert.equal(tool.version(at), '7.8.9'); assert.equal(fs.readFileSync(asked, 'utf8').split('\n').length, 3, 'asked again');
        // named before the sandbox is asked, whose answer would not tell
        const gone = path.join(tmp, 'gone'); assert.match(tool.versionInfo(gone).error ?? '', /gone --version: spawnSync .*gone ENOENT/);
        const dead = path.join(tmp, `${name}-dead`); fs.writeFileSync(dead, '#!/nonexistent/python3\n', { mode: 0o755 }); assert.match(tool.versionInfo(dead).error ?? '', /its interpreter \/nonexistent\/python3 is missing/);
        assert.equal(fs.readFileSync(asked, 'utf8').split('\n').length, 3);
      });
      fs.rmSync(asked); put(`console.log('${name} 7.8.9');`);
      env({ GRAPH_ASSAY_ISOLATION: 'chroot' }, () => assert.match(tool.versionInfo(at).error ?? '', /--version: GRAPH_ASSAY_ISOLATION must be one of unshare, docker, none; got chroot/));
      // a tool that is never indexed without isolation is not asked for its version without it either
      env({ GRAPH_ASSAY_ISOLATION: 'none' }, () => { const v = tool.versionInfo(at); if (confined) assert.match(v.error ?? '', /refusing to run without isolation/); else assert.equal(v.version, '7.8.9'); });
      assert(!fs.existsSync(asked));
    }
    // one program asked by two adapters: the answer of one is not the other's
    const both = path.join(tmp, 'both'); fs.writeFileSync(both, `#!${process.execPath}\nconsole.log('1.2.3');\n`, { mode: 0o755 });
    env({ GRAPH_ASSAY_ISOLATION: 'none' }, () => { assert.equal(cbm.versionInfo(both).version, '1.2.3'); for (const t of [cgr, cgc]) assert.match(t.versionInfo(both).error ?? '', /refusing to run without isolation/); });
    // what else is printed beside a version, as by Docker's client
    const loud = path.join(tmp, 'loud'); fs.writeFileSync(loud, `#!${process.execPath}\nconsole.error('WARNING: client 27.1.2 is old\\nCodeGraphContext 0.6.16');\n`, { mode: 0o755 });
    env({}, () => assert.deepEqual(cgc.versionInfo(loud), { version: '0.6.16' }));
    // a fault of ours is a reason, not an exception, which would count as the tool's failure (SPEC §8)
    env({ TMPDIR: path.join(tmp, 'no-such-folder') }, () => assert.match(cbm.versionInfo(loud).error ?? '', /loud --version: ENOENT.*no-such-folder/));
    // a pipe is not waited for, in a process of its own, which a wait would not end; nor does a folder that is gone make it throw
    const pipe = path.join(tmp, 'pipe'); assert.equal(spawnSync('mkfifo', ['-m', '755', pipe]).status, 0);
    const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { versionInfo } from ${JSON.stringify(path.join(here, 'subjects', 'codebase-memory-mcp.ts'))}; console.log(JSON.stringify(versionInfo(${JSON.stringify(pipe)})));
const { mkdirSync, rmdirSync } = await import('node:fs'); const gone = ${JSON.stringify(path.join(tmp, 'gone-folder'))}; mkdirSync(gone); process.chdir(gone); rmdirSync(gone); console.log(JSON.stringify(versionInfo('./cbm')));`],
      { encoding: 'utf8', timeout: 20_000, env: { ...process.env, GRAPH_ASSAY_ISOLATION: 'none' } }); assert.equal(r.status, 0, `${r.signal} ${r.stderr}`); const [p, g] = r.stdout.trim().split('\n').map((l) => JSON.parse(l)); assert.equal(p.version, null); assert.equal(g.version, null); assert.match(g.error, /cbm --version: ENOENT.*cwd/);
  });
  sandbox.resetBackend();
});

check('codegraphcontext: the version is read from a private HOME and directory; a locked output directory of an earlier run is replaced (#373)', () => {
  inTmp((tmp, work) => {
    const build = path.join(tmp, 'cgc'); const log = path.join(tmp, 'log.json');
    fs.writeFileSync(build, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), env: process.env })); console.error('CodeGraphContext 9.8.7');\n`, { mode: 0o755 }); // the tool prints it to stderr
    withEnv({ ...standInUnshare(tmp), GRAPH_ASSAY_TEST_SECRET: 'x' }, () => { sandbox.resetBackend(); assert.equal(cgc.version(build), '9.8.7'); });
    const seen = JSON.parse(fs.readFileSync(log, 'utf8')); assert.equal(seen.cwd, seen.env.HOME); assert.notEqual(seen.env.HOME, os.tmpdir()); assert(!fs.existsSync(seen.env.HOME), 'its HOME is removed');
    assert.equal(seen.env.CGC_IGNORE_PROJECT_ENV, '1'); assert(!('GRAPH_ASSAY_TEST_SECRET' in seen.env));
    if (noIsolation('a locked output directory')) return;
    const locked = path.join(work, '.graph-assay', 'locked'); fs.mkdirSync(locked, { recursive: true }); fs.writeFileSync(path.join(locked, 'f'), ''); fs.chmodSync(locked, 0o500);
    try { const r = cgc.index(work, cgcVenv(tmp)); assert.equal(r.ok, true, r.output); assert(!fs.existsSync(locked), 'the old output is still there'); } finally { if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700); }
    // output that cannot be deleted would be indexed as source (root can delete anything)
    if (process.getuid?.() === 0) return;
    const old = path.join(work, '.graph-assay'); fs.writeFileSync(path.join(old, 'x.py'), 'def stale(): pass\n'); fs.writeFileSync(path.join(work, '.cgcignore'), ''); fs.chmodSync(work, 0o500);
    const said: string[] = []; const error = console.error; console.error = (m: string) => { said.push(m); };
    try { const why = notStarted(() => cgc.index(work, cgcVenv(tmp))); assert.deepEqual(said, [`[graph-assay] could not remove ${old}`]); assert.match(why, /cannot remove .*\.graph-assay/, 'beside old output that is still there'); } finally { console.error = error; fs.chmodSync(work, 0o700); }
    // a link in its place is removed itself or fails the index: what it points to is not touched
    const target = path.join(tmp, 'target');
    const mode = () => fs.statSync(path.join(target, 'f')).mode & 0o777;
    fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'f'), ''); fs.chmodSync(path.join(target, 'f'), 0o400); fs.rmSync(old, { recursive: true }); fs.symlinkSync(target, old); fs.chmodSync(work, 0o500);
    try { notStarted(() => cgc.index(work, cgcVenv(tmp))); assert.equal(mode(), 0o400, 'the mode of a file outside the repository changed'); } finally { fs.chmodSync(work, 0o700); }
    const l = cgc.index(work, cgcVenv(tmp)); assert.equal(l.ok, true, l.output); assert.equal(mode(), 0o400); assert(fs.lstatSync(old).isDirectory());
    const inner = path.join(old, 'a', 'b'); fs.mkdirSync(inner, { recursive: true }); fs.linkSync(path.join(target, 'f'), path.join(inner, 'f')); fs.chmodSync(inner, 0o100); fs.chmodSync(path.dirname(inner), 0);
    const h = cgc.index(work, cgcVenv(tmp)); assert.equal(h.ok, true, h.output); assert.equal(mode(), 0o400, 'a hard link in locked old output'); assert.deepEqual(fs.readdirSync(old), ['cgc.json']);
  });
});

check('codegraphcontext: files the tool says it failed on are recorded; a kept HOME with a folder in the way still works (#373)', () => {
  if (noIsolation('files the tool failed on')) return;
  inTmp((tmp, work) => {
    const home = path.join(tmp, 'home'); fs.mkdirSync(path.join(home, 'graph.json', 'x'), { recursive: true });
    const r = cgc.index(work, cgcVenv(tmp, { body: "console.log('\u2502 f(` \u2502 a.js:1 \u2502\\n\u2502 Files failed to parse 7 \u2502\\nFiles failed to parse 8'); console.error('| Files failed to parse | 9               |'); console.log('| Files by extension    | .py (python): 2 |\\n| Files failed to parse | 2               |');" }), { home }); assert.equal(r.ok, true, r.output);
    assert.equal(cgc.snapshot(work).subject.config!.filesFailed, 2); assert.match(r.output, /failed on 2 file/);
    const ok = cgc.index(work, cgcVenv(tmp)); assert.equal(cgc.snapshot(work).subject.config!.filesFailed, 0); assert.doesNotMatch(ok.output, /failed on/);
  });
});

check('codegraphcontext (real, where installed): ignored sources stay out and repeated names stay apart, the same under each backend (#373)', () => {
  if (!fs.existsSync(cgc.defaultBuild())) { console.log('note: CodeGraphContext is not installed (tools/setup.sh --cgc); its own ignore rules not checked'); return; }
  const seen: string[] = [];
  for (const how of ['unshare', 'docker'] as const) inTmp((_tmp, work) => {
    withEnv({ GRAPH_ASSAY_ISOLATION: how }, () => {
      sandbox.resetBackend();
      if (sandbox.run(['/usr/bin/true'], { cwd: work, env: { PATH: '/usr/bin:/bin' }, timeoutMs: 30_000, rw: [], ro: [work] }).status !== 0) { console.log(`note: ${how} does not work here`); return; }
      spawnSync('git', ['init', '-q', work]);
      for (const [f, t] of [['.gitignore', 'gen/\n'], ['gen/g.py', 'def g(): pass\n'], ['a.py', 'def f(): pass\nf()\nclass A(Exception):\n    def __init__(self): pass\nclass B(A): pass\nB()\n'], ['deep.py', `x = ${Array(3000).fill(1).join('+')}\n`], ['s.css', 'tfoot th, tfoot td {}\n'], ['x.js', 'const o = { a: { x() {} }, b: { x() {} } };\n']]) {
        fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true }); fs.writeFileSync(path.join(work, f), t);
      }
      const r = cgc.index(work); assert.equal(r.ok, true, r.output); const s = cgc.snapshot(work); assert.deepEqual(validateSnapshot(s), []);
      assert.deepEqual(s.files.map((f) => f.path), ['.gitignore', 'a.py', 'deep.py', 's.css', 'x.js'], how); assert.equal(s.nodes.filter((n) => n.name === 'x').length, 2, `${how}: two functions of one name on a line`);
      const q = new Map(s.nodes.map((n) => [n.id, n.name])); assert.deepEqual(s.edges.filter((e) => e.kind === 'extends').map((e) => [q.get(e.src), q.get(e.dst)]), [['B', 'A']], how); assert.equal(cgc.version(), '0.6.16');
      assert.equal(s.subject.config!.sourceFilesNotInGraph, 2); assert.equal(s.subject.config!.filesFailed, 1); assert(!fs.existsSync(path.join(work, '.cgcignore'))); seen.push(JSON.stringify(s));
    });
  });
  sandbox.resetBackend(); assert.equal(new Set(seen).size, seen.length ? 1 : 0, 'the backends give different graphs');
});

check('codebase-memory-mcp: links the tool leaves in its output lead the host nowhere outside the repo (V3)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-cbm-links-'));
  try {
    const work = path.join(tmp, 'repo'); const outside = path.join(tmp, 'outside'); fs.mkdirSync(work); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'host.db'), 'host file');
    // A stand-in cbm that reports an indexed store, then replaces the output dir with a link out of the repo.
    const probe = path.join(tmp, 'probe.mjs');
    fs.writeFileSync(probe, `#!${process.execPath}
import * as fs from 'node:fs';
fs.mkdirSync(process.env.CBM_CACHE_DIR, { recursive: true });
fs.symlinkSync(${JSON.stringify(path.join(outside, 'host.db'))}, process.env.CBM_CACHE_DIR + '/graph-assay.db');
try { fs.symlinkSync(${JSON.stringify(outside)}, '.graph-assay'); } catch { /* a read-only repo (docker) */ }
console.log('{"status":"indexed"}');\n`, { mode: 0o755 });
    const r = cbm.index(work, probe);
    assert.equal(r.ok, false, r.output); assert.match(r.output, /is a link|leads outside/);
    assert.deepEqual(fs.readdirSync(outside), ['host.db']); assert.equal(fs.readFileSync(path.join(outside, 'host.db'), 'utf8'), 'host file');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('a link or special file in any tool output fails the index before the host opens it (R3-1, N2, N3)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-vet-'));
  try {
    const victim = path.join(tmp, 'victim'); fs.writeFileSync(victim, 'host file\n'.repeat(7));
    const probe = (name, body) => { const p = path.join(tmp, name); fs.writeFileSync(p, `#!${process.execPath}\nimport * as fs from 'node:fs';\n${body}\n`, { mode: 0o755 }); return p; };
    // cbm: a plain store, but a -shm sidecar link beside it (SQLite would open it read-write)
    const cbmWork = path.join(tmp, 'cbm'); fs.mkdirSync(cbmWork);
    const r1 = cbm.index(cbmWork, probe('cbm.mjs', `const c = process.env.CBM_CACHE_DIR; fs.mkdirSync(c, { recursive: true });
fs.writeFileSync(c + '/graph-assay.db', ''); fs.symlinkSync(${JSON.stringify(victim)}, c + '/graph-assay.db-shm');
console.log('{"status":"indexed"}');`));
    assert.equal(r1.ok, false); assert.match(r1.output, /graph-assay\.db-shm is a link/);
    // codegraph: a .codegraph sidecar link is a failed index, not a throw later in snapshot()
    const cgWork = path.join(tmp, 'cg'); fs.mkdirSync(cgWork);
    const r2 = codegraph.index(cgWork, probe('cg.mjs', `fs.mkdirSync('.codegraph', { recursive: true }); fs.writeFileSync('.codegraph/codegraph.db', ''); fs.symlinkSync(${JSON.stringify(victim)}, '.codegraph/codegraph.db-shm');`), { args: [] });
    assert.equal(r2.ok, false); assert.match(r2.output, /codegraph\.db-shm is a link/);
    assert.throws(() => codegraph.snapshot(cgWork), /is a link/);
    // cgr: an export naming a module path outside the repo, or a link in the repo, reads no host file
    const cgrWork = path.join(tmp, 'cgr'); fs.mkdirSync(path.join(cgrWork, '.graph-assay'), { recursive: true });
    fs.symlinkSync(victim, path.join(cgrWork, 'link.py'));
    const mod = (id, p) => ({ node_id: id, labels: ['Module'], properties: { path: p, qualified_name: `m${id}`, name: p } });
    fs.writeFileSync(path.join(cgrWork, '.graph-assay', 'export.json'), JSON.stringify({ nodes: [mod(1, '../victim'), mod(2, 'link.py')], relationships: [] }));
    const snap = cgr.snapshot(cgrWork);
    for (const n of snap.nodes.filter((x) => x.kind === 'file')) assert.equal(n.end, 1, `${n.file} was read (end ${n.end})`);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'host file\n'.repeat(7));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('every adapter mounts the indexed repo read-only and only its own output dir read-write (#51)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-mounts-')));
  const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin); const log = path.join(tmp, 'docker.log');
  // a stub docker: records one `run`'s arguments, one per line, and does nothing
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\n[ "$1" = run ] && printf '%s\\n' "$@" > ${log}\n${STARTED}exit 0\n`, { mode: 0o755 });
  const build = path.join(tmp, 'build'); fs.writeFileSync(build, '', { mode: 0o755 });
  const work = path.join(tmp, 'repo'); fs.mkdirSync(path.join(work, '.git'), { recursive: true });
  const oldPath = process.env.PATH;
  try {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${bin}:${oldPath}` }, () => {
      sandbox.resetBackend();
      for (const [name, adapter, writes] of [['codegraph', codegraph, ['.codegraph']], ['code-graph-rag', cgr, ['.graph-assay']],
        ['codebase-memory-mcp', cbm, []], ['code-review-graph', crg, ['.code-review-graph']], ['codegraphcontext', cgc, []]] as const) {
        fs.rmSync(log, { force: true });
        // any command of codegraphcontext mounts what its index does, and leaves out the second step, which reads its store
        adapter.index(work, build, { home: path.join(tmp, `home-${name}`), ...(adapter === cgc ? { args: ['index', work] } : {}) } as any);
        const args = fs.readFileSync(log, 'utf8').split('\n');
        const m = args.flatMap((a, i) => (args[i - 1] === '--mount' ? [a] : []));
        const target = (x: string) => /target=([^,]*)/.exec(x)![1];
        const repo = m.filter((x) => target(x) === work);
        assert.deepEqual(repo, [`type=bind,source=${work},target=${work},readonly`], `${name}: the repo is not mounted read-only`);
        const inside = m.filter((x) => target(x).startsWith(`${work}/`) && !x.endsWith(',readonly')).map((x) => path.relative(work, target(x)));
        assert.deepEqual(inside, writes, `${name}: writable inside the repo`);
        const firstInside = m.findIndex((x) => target(x).startsWith(`${work}/`));
        assert(firstInside === -1 || m.indexOf(repo[0]) < firstInside, `${name}: an output dir is mounted before the repo`);
      }
    });
  } finally { sandbox.resetBackend(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('docker (real): a tool cannot plant a git config or a link in the repo the host then uses (D1, #51)', () => {
  sandbox.resetBackend();
  if (sandbox.backend() !== 'docker') { console.log('note: docker backend not in use; D1 plants not checked'); return; }
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-d1-')));
  try {
    const work = path.join(tmp, 'repo'); fs.mkdirSync(path.join(work, '.git'), { recursive: true });
    fs.writeFileSync(path.join(work, '.git', 'config'), '[core]\n'); fs.writeFileSync(path.join(work, 'a.ts'), 'x\n');
    const victim = path.join(tmp, 'victim'); fs.writeFileSync(victim, 'host file\n');
    // a stand-in codegraph exploited by the repo: a host-run git would execute core.fsmonitor; the
    // host's ts-cover.ts writes tsconfig.graph-assay-oracle.json and reads every source file
    const probe = path.join(tmp, 'probe.mjs');
    fs.writeFileSync(probe, `import * as fs from 'node:fs';
const tried = (f) => { try { f(); } catch { /* read-only */ } };
tried(() => fs.appendFileSync('.git/config', '[core]\\n\\tfsmonitor = touch ${tmp}/PWNED\\n'));
tried(() => fs.symlinkSync(${JSON.stringify(victim)}, 'tsconfig.graph-assay-oracle.json'));
tried(() => { fs.rmSync('a.ts'); fs.symlinkSync(${JSON.stringify(victim)}, 'a.ts'); });
fs.mkdirSync('.codegraph', { recursive: true }); fs.writeFileSync('.codegraph/codegraph.db', '');\n`);
    const r = codegraph.index(work, probe, { args: [] });
    assert.equal(r.ok, true, r.output);
    assert.equal(fs.readFileSync(path.join(work, '.git', 'config'), 'utf8'), '[core]\n');
    assert.equal(fs.existsSync(path.join(work, 'tsconfig.graph-assay-oracle.json')), false);
    assert.equal(fs.lstatSync(path.join(work, 'a.ts')).isFile(), true);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('a repo that tracks a link or file at an output dir gets no rw mount outside it; a stale export is a failed index, and in a missing dir the tool is not started (#52 F1/F2/F4)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-tracked-')));
  const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin); const log = path.join(tmp, 'docker.log');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\n[ "$1" = run ] && printf '%s\\n' "$@" > ${log}\n${STARTED}exit 0\n`, { mode: 0o755 });
  const build = path.join(tmp, 'build'); fs.writeFileSync(build, '', { mode: 0o755 });
  const host = path.join(tmp, 'host'); fs.mkdirSync(host); fs.writeFileSync(path.join(host, 'f'), 'host');
  try {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${bin}:${process.env.PATH}` }, () => {
      sandbox.resetBackend();
      for (const [name, adapter, outDir] of [['codegraph', codegraph, '.codegraph'], ['code-graph-rag', cgr, '.graph-assay']] as const) {
        for (const target of ['.', '.git', host, 'FILE']) {
          const work = path.join(tmp, `repo-${name}-${path.basename(target)}`); fs.mkdirSync(path.join(work, '.git'), { recursive: true });
          if (target === 'FILE') fs.writeFileSync(path.join(work, outDir), 'tracked'); else fs.symlinkSync(target, path.join(work, outDir));
          fs.rmSync(log, { force: true });
          const r = adapter.index(work, build, { home: path.join(tmp, `home-${name}`) });
          const args = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n') : [];
          const rw = args.flatMap((a, i) => (args[i - 1] === '--mount' && !a.endsWith(',readonly') ? [a] : []));
          for (const m of rw) {
            const src = /source=([^,]*)/.exec(m)![1];
            assert(src !== work && !src.startsWith(`${work}/.git`) && !src.startsWith(host), `${name} ${outDir} -> ${target}: rw mount ${m}`);
          }
          assert.equal(fs.readFileSync(path.join(host, 'f'), 'utf8'), 'host');
          assert.equal(typeof r.ok, 'boolean');
        }
      }
      // a committed export the tool never wrote is not taken as its output
      const stale = path.join(tmp, 'repo-stale'); fs.mkdirSync(path.join(stale, '.graph-assay'), { recursive: true });
      fs.writeFileSync(path.join(stale, '.graph-assay', 'export.json'), '{"nodes":[],"relationships":[]}');
      assert.equal(cgr.index(stale, build, { home: path.join(tmp, 'home-stale') }).ok, false, 'a committed export.json was accepted');
      // a dir that does not exist is not created
      const typo = path.join(tmp, 'no-such-repo'); notStarted(() => codegraph.index(typo, build, { home: path.join(tmp, 'home-typo') })); assert.equal(fs.existsSync(typo), false);
    });
  } finally { sandbox.resetBackend(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('code-review-graph: a repo with no .git indexes; crg may write its marker dir, nothing else in the repo (#52 V1)', () => {
  sandbox.resetBackend();
  if (sandbox.backend() !== 'docker') { console.log('note: docker backend not in use; V1 not checked'); return; }
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-v1-')));
  try {
    const work = path.join(tmp, 'repo'); fs.mkdirSync(work); fs.writeFileSync(path.join(work, 'a.py'), 'x = 1\n');
    // like crg 2.4: with no .git it makes <repo>/.code-review-graph, then writes its graph to CRG_DATA_DIR
    const probe = path.join(tmp, 'probe.mjs');
    fs.writeFileSync(probe, `#!${process.execPath}
import * as fs from 'node:fs'; import { DatabaseSync } from 'node:sqlite';
const repo = process.env.CRG_REPO_ROOT;
fs.mkdirSync(repo + '/.code-review-graph', { recursive: true }); fs.writeFileSync(repo + '/.code-review-graph/.gitignore', '*\\n');
let rootWritable = true; try { fs.writeFileSync(repo + '/planted', ''); } catch { rootWritable = false; }
if (rootWritable) process.exit(3);
fs.mkdirSync(process.env.CRG_DATA_DIR, { recursive: true });
const db = new DatabaseSync(process.env.CRG_DATA_DIR + '/graph.db');
db.exec("CREATE TABLE nodes (kind, name, qualified_name, file_path, line_start, line_end, language, parent_name); CREATE TABLE edges (id, kind, source_qualified, target_qualified, file_path, line, extra, confidence_tier, target_resolution)");
db.close();\n`, { mode: 0o755 });
    const r = crg.index(work, probe);
    assert.equal(r.ok, true, r.output);
    assert.equal(fs.existsSync(path.join(work, 'planted')), false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('code-graph-rag: a run refused for want of isolation leaves the repo as it was (#52 V7)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-v7-')));
  try {
    const work = path.join(tmp, 'repo'); fs.mkdirSync(work); fs.writeFileSync(path.join(work, '.graph-assay'), 'tracked');
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      sandbox.resetBackend();
      const build = path.join(tmp, 'build'); fs.writeFileSync(build, '', { mode: 0o755 });
      assert.match(notStarted(() => cgr.index(work, build)), /refusing to run without isolation/);
    });
    assert.equal(fs.readFileSync(path.join(work, '.graph-assay'), 'utf8'), 'tracked');
  } finally { sandbox.resetBackend(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('code-graph-rag: a query run that leaves a link in its export dir is a failed run too (#52 F6)', () => {
  sandbox.resetBackend();
  if (!sandbox.isolated()) { console.log('note: no isolation here; code-graph-rag refuses to run, F6 not checked'); return; }
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-f6-')));
  try {
    const work = path.join(tmp, 'repo'); fs.mkdirSync(work);
    const probe = path.join(tmp, 'probe.mjs');
    fs.writeFileSync(probe, `#!${process.execPath}\nimport * as fs from 'node:fs';\nfs.symlinkSync('/etc/passwd', ${JSON.stringify(path.join(work, '.graph-assay', 'leak'))});\n`, { mode: 0o755 });
    const r = cgr.index(work, probe, { args: ['query'] });
    assert.equal(r.ok, false, r.output); assert.match(r.output, /leak is a link/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// code-graph-rag reads a `.env` in its working directory (pydantic-settings env_file, python-dotenv): run from the
// repository, a `.env` the repository commits would set the tool's settings (#168). It runs from its sandbox HOME.
check('code-graph-rag: runs from its sandbox HOME with --repo-path <repo>, so a .env in the repo sets nothing (#168)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-dotenv-')));
  const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin); const log = path.join(tmp, 'docker.log');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\n[ "$1" = run ] && printf '%s\\n' "$@" > ${log}\n${STARTED}exit 0\n`, { mode: 0o755 });
  const build = path.join(tmp, 'build'); fs.writeFileSync(build, '', { mode: 0o755 });
  const work = path.join(tmp, 'repo'); fs.mkdirSync(work); fs.writeFileSync(path.join(work, '.env'), 'GO_FRONTEND=treesitter\n');
  const home = path.join(tmp, 'home');
  try {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${bin}:${process.env.PATH}` }, () => {
      sandbox.resetBackend();
      cgr.index(work, build, { home });
      const args = fs.readFileSync(log, 'utf8').split('\n');
      const workdir = args[args.indexOf('--workdir') + 1];
      assert.equal(workdir, home, 'the tool does not run from its sandbox HOME');
      assert(!sandbox.within(work, workdir), 'the tool runs from inside the repository');
      assert.equal(fs.existsSync(path.join(workdir, '.env')), false);
      assert.equal(args[args.indexOf('--repo-path') + 1], work, 'the repository is not named by its absolute path');
    });
  } finally { sandbox.resetBackend(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('code-graph-rag (isolated): a stand-in that reads .env from its working directory sees no repo .env (#168)', () => {
  sandbox.resetBackend();
  if (!sandbox.isolated()) { console.log('note: no isolation here; code-graph-rag refuses to run, #168 run not checked'); return; }
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-dotenv-run-')));
  try {
    const work = path.join(tmp, 'repo'); fs.mkdirSync(work); fs.writeFileSync(path.join(work, '.env'), 'GO_FRONTEND=treesitter\n');
    // like code-graph-rag: settings from ./.env, the repository from --repo-path, the export to -o
    const probe = path.join(tmp, 'probe.mjs');
    fs.writeFileSync(probe, `#!${process.execPath}
import * as fs from 'node:fs';
const a = process.argv.slice(2); const at = (k) => a[a.indexOf(k) + 1];
const dotenv = fs.existsSync('.env') ? fs.readFileSync('.env', 'utf8') : null;
fs.writeFileSync(at('-o'), JSON.stringify({ nodes: [], relationships: [], dotenv, repo: at('--repo-path'), repoEnv: fs.existsSync(at('--repo-path') + '/.env') }));\n`, { mode: 0o755 });
    const r = cgr.index(work, probe);
    assert.equal(r.ok, true, r.output);
    const seen = JSON.parse(fs.readFileSync(path.join(work, '.graph-assay', 'export.json'), 'utf8'));
    assert.equal(seen.dotenv, null, `the tool read the repository's .env: ${seen.dotenv}`);
    assert.equal(seen.repo, work); assert.equal(seen.repoEnv, true, 'the tool did not reach the repository');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('every adapter: a relative directory and HOME are the caller\'s, wherever the tool runs', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-relative-'))); const was = process.cwd();
  try {
    const probe = path.join(tmp, 'probe.mjs');
    fs.writeFileSync(probe, `#!${process.execPath}\nimport * as fs from 'node:fs';\nconsole.log('HOME=' + process.env.HOME + ' settings=' + fs.existsSync(process.env.HOME + '/.gitconfig'));\n`, { mode: 0o755 });
    process.chdir(tmp);
    for (const [name, adapter] of [['codegraph', codegraph], ['codebase-memory-mcp', cbm], ['code-review-graph', crg], ['code-graph-rag', cgr], ['codegraphcontext', cgc]] as const) {
      // these two refuse to run without isolation
      const refuses = adapter === cgr || adapter === cgc;
      withEnv(refuses ? {} : { GRAPH_ASSAY_ISOLATION: 'none' }, () => {
        sandbox.resetBackend();
        if (refuses && !sandbox.isolated()) { console.log(`note: no isolation here; ${name} not checked with a relative HOME`); return; }
        fs.mkdirSync(`${name}/repo`, { recursive: true }); fs.mkdirSync(`${name}/home`);
        const r = adapter.index(`${name}/repo`, probe, { home: `${name}/home`, args: ['status'] });
        assert.match(r.output, new RegExp(`HOME=${path.join(tmp, name, 'home')} settings=true`), `${name}: ${r.output}`);
        // the HOME it makes itself, under a relative TMPDIR
        fs.mkdirSync(`${name}/tmpdir`); withEnv({ TMPDIR: `${name}/tmpdir` }, () => {
          const own = adapter.index(`${name}/repo`, probe, { args: ['status'] });
          assert.match(own.output, new RegExp(`HOME=${path.join(tmp, name, 'tmpdir')}/[^ ]+ settings=true`), `${name}: ${own.output}`);
        });
      });
    }
  } finally { process.chdir(was); sandbox.resetBackend(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('a missing build is a tool that was not started, and no sandbox HOME is left behind (K5/A5, #415)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-missing-build-'));
  // a private TMPDIR: the adapters make their sandbox HOME there, so other graph-assay runs do not count
  const priv = path.join(tmp, 'tmpdir'); fs.mkdirSync(priv); const oldTmp = process.env.TMPDIR; process.env.TMPDIR = priv;
  const homes = () => fs.readdirSync(priv).filter((d) => d.startsWith('cgqa-home-')).length;
  fs.writeFileSync(path.join(tmp, 'a-file'), '');
  try {
    const before = homes();
    for (const [name, adapter] of [['codegraph', codegraph], ['codebase-memory-mcp', cbm], ['code-review-graph', crg], ['code-graph-rag', cgr], ['codegraphcontext', cgc]] as const) {
      assert.match(notStarted(() => adapter.index(tmp, path.join(tmp, 'no-such-build'))), /no-such-build|no parsers|without isolation/, name);
      // nor is a HOME that cannot be made a failure of the tool; a later run on the repository has an ordinary failure
      assert.match(notStarted(() => adapter.index(tmp, path.join(tmp, 'no-such-build'), { home: path.join(tmp, 'a-file', 'home') })), /^\[graph-assay\] .*(ENOTDIR|EEXIST)/, name);
      assert.equal(adapter.index(tmp, path.join(tmp, 'no-such-build'), { args: ['status'] }).ok, false, `${name}: a later run`);
    }
    notStarted(() => codegraph.index(tmp, path.join(tmp, 'no-such-build'), { args: ['init', '-y'] })); // an init is a first run, also when the caller spells it out
    assert.equal(homes(), before, 'a sandbox HOME was left behind');
  } finally { if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp; fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('codebase-memory-mcp extract: every value byte for byte, also from a write-ahead log; nothing in the directory of the store changes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-adapter-test-'));
  try {
    const home = path.join(tmp, 'home'); const made = path.join(tmp, 'out'); for (const d of [home, made]) fs.mkdirSync(d); const out = path.join(made, 'cbm.db');
    const columns = { nodes: 'id INTEGER PRIMARY KEY, project TEXT, label TEXT, name TEXT, qualified_name TEXT, file_path TEXT, start_line INTEGER, end_line INTEGER, properties TEXT',
      edges: 'id INTEGER PRIMARY KEY, project TEXT, source_id INTEGER, target_id INTEGER, type TEXT, properties TEXT' };
    const tables = Object.entries(columns).map(([t, c]) => `CREATE TABLE ${t}(${c});`).join(' ');
    const all = (f: string, sql: string) => { const d = new DatabaseSync(f, { readOnly: true }); try { return d.prepare(sql).all().map((r) => Object.values(r)); } finally { d.close(); } };
    const bytes = () => fs.readdirSync(home).sort().map((f) => [f, fs.readFileSync(path.join(home, f)).toString('base64')]);
    /** The copy of a store: the directory of the store stays as it was, and beside the copy nothing is left. */
    const copy = (name: string, fails?: RegExp) => {
      for (const end of ['', '.store', '.store-wal', '.store-journal']) fs.writeFileSync(out + end, 'left by an earlier run'); const was = bytes(); const run = () => cbm.extract(path.join(home, name), out);
      if (fails) assert.throws(run, fails); else run();
      assert.deepEqual(bytes(), was); assert.deepEqual(fs.readdirSync(made).filter((f) => f !== 'cbm.db'), []);
      if (fails) assert.throws(() => all(out, 'SELECT * FROM nodes'), /no such table|unable to open/, 'no half of a copy, and not the last one');
    };
    const w = new DatabaseSync(path.join(home, 'store.db'));
    w.exec(`PRAGMA journal_mode = WAL; ${tables} INSERT INTO nodes VALUES (9007199254740993, 'p', 'Function', 'é''"', 'p.a', 'a.py', 1, NULL, '{"x":1.5}'), (2, 'p', 'Module', '', 'p', 'a.py', 1.5, 'x', NULL); INSERT INTO edges VALUES (7, 'p', 2, 9007199254740993, 'CALLS', '{}');`);
    copy('store.db'); // while the store is open, its rows are in the log only
    const nodes = 'SELECT quote(id), label, name, qualified_name, file_path, quote(start_line), quote(end_line), properties FROM nodes ORDER BY rowid';
    assert.deepEqual(all(out, nodes), [['2', 'Module', '', 'p', 'a.py', '1.5', "'x'", null], ['9007199254740993', 'Function', 'é\'"', 'p.a', 'a.py', '1', 'NULL', '{"x":1.5}']]);
    assert.deepEqual(all(out, 'SELECT id, source_id, quote(target_id), type, properties FROM edges'), [[7, 2, '9007199254740993', 'CALLS', '{}']]); w.close();
    const store = (name: string, sql: string) => { const d = new DatabaseSync(path.join(home, name)); d.exec(sql); d.close(); };
    const raw = (...cs: string[]) => cs.map((c) => `typeof(${c}), hex(CAST(${c} AS BLOB))`).join();
    // text that is no UTF-8 or holds a NUL, and empty values
    store('odd.db', `${tables} INSERT INTO nodes(id, name, qualified_name, file_path, properties) VALUES (1, CAST(x'636166E9' AS TEXT), CAST(x'616200636465' AS TEXT), CAST(x'EDA080' AS TEXT), ''), (2, x'', x'00FF', x'E9', NULL);
      INSERT INTO edges VALUES (1, 'p', 1, 2, CAST(x'E9' AS TEXT), x'');`); copy('odd.db');
    assert.deepEqual(all(out, `SELECT ${raw('name', 'qualified_name', 'file_path', 'properties')} FROM nodes ORDER BY id`), [['text', '636166E9', 'text', '616200636465', 'text', 'EDA080', 'text', ''], ['blob', '', 'blob', '00FF', 'blob', 'E9', 'null', '']]);
    assert.deepEqual(all(out, `SELECT ${raw('type', 'properties')} FROM edges`), [['text', 'E9', 'blob', '']]);
    // columns of other types keep their values; a journal that a writer left but finished with is no reason to refuse
    store('typeless.db', `PRAGMA journal_mode = PERSIST; ${tables.replace(/ (?:INTEGER PRIMARY KEY|INTEGER|TEXT)/g, '')} INSERT INTO nodes(id, name, start_line) VALUES (1, 5, 2.0), (2, '5', '2');`);
    assert(fs.existsSync(path.join(home, 'typeless.db-journal'))); copy('typeless.db'); assert.deepEqual(all(out, 'SELECT quote(name), quote(start_line) FROM nodes ORDER BY id'), [['5', '2.0'], ["'5'", "'2'"]]);
    // text of another encoding would come out as another text
    store('wide.db', `PRAGMA encoding = 'UTF-16le'; ${tables} INSERT INTO nodes(id, label) VALUES (1, 'Module');`); copy('wide.db', /same text encoding/);
    store('half.db', 'CREATE TABLE nodes(id, label, name, qualified_name, file_path, start_line, end_line, properties); INSERT INTO nodes(id) VALUES (1);'); copy('half.db', /no such table: src\.edges/);
    // a store whose last write was cut off is no finished index, and without its journal a copy would hold half of that write
    const live = path.join(tmp, 'live.db'); const l = new DatabaseSync(live); l.exec(`${tables} PRAGMA cache_size = 1; INSERT INTO nodes WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < 500) SELECT n, 'p', 'Function', 'before', 'p.a', 'a.py', 1, 1, '{}' FROM i; BEGIN; UPDATE nodes SET name = 'a longer name after';`);
    for (const end of ['', '-journal']) fs.copyFileSync(live + end, path.join(home, `cut.db${end}`)); l.exec('ROLLBACK'); l.close(); copy('cut.db', /readonly/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('code-review-graph index: a store extract() cannot read is a failed index, not a crash', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-adapter-test-'));
  try {
    const probe = path.join(tmp, 'probe.mjs'); // writes a graph.db without crg's tables (a schema change)
    fs.writeFileSync(probe, `#!${process.execPath}
import * as fs from 'node:fs'; import { DatabaseSync } from 'node:sqlite';
fs.mkdirSync(process.env.CRG_DATA_DIR, { recursive: true }); new DatabaseSync(process.env.CRG_DATA_DIR + '/graph.db').close();\n`, { mode: 0o755 });
    const work = path.join(tmp, 'repo'); fs.mkdirSync(work);
    const r = crg.index(work, probe);
    assert.equal(r.ok, false);
    assert.match(r.output, /\[graph-assay\] extract failed: /);
    assert(!fs.existsSync(path.join(work, '.graph-assay', 'crg.db')));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

/** Stand-ins for the two tools whose store graph-assay reads in a process of its own: a program that writes a store with `sql` and then runs `after`
 * (with `f`, the path of the store). */
const STORES = {
  'codebase-memory-mcp': { adapter: cbm, graph: 'cbm.db', store: "process.env.CBM_CACHE_DIR + '/graph-assay.db'",
    nodes: ['id INTEGER, label TEXT, name TEXT, qualified_name TEXT, file_path TEXT, start_line INTEGER, end_line INTEGER, properties TEXT', (name: string) => `1 AS id, 'Function' AS label, ${name} AS name, 'p.a.f' AS qualified_name, 'a.py' AS file_path, 1 AS start_line, 2 AS end_line, '{}' AS properties`],
    edges: 'id INTEGER, source_id INTEGER, target_id INTEGER, type TEXT, properties TEXT' },
  'code-review-graph': { adapter: crg, graph: 'crg.db', store: "process.env.CRG_DATA_DIR + '/graph.db'",
    nodes: ['kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, line_start INTEGER, line_end INTEGER, language TEXT', (name: string) => `'Function' AS kind, ${name} AS name, 'a.py::f' AS qualified_name, 'a.py' AS file_path, 1 AS line_start, 2 AS line_end, 'python' AS language`],
    edges: 'id INTEGER, kind TEXT, source_qualified TEXT, target_qualified TEXT, file_path TEXT, line INTEGER, extra TEXT, confidence_tier TEXT' },
} as const;
const storeWriter = (tmp: string, tool: keyof typeof STORES, sql: string, after = '') => {
  const p = path.join(tmp, `${tool}.mjs`);
  fs.writeFileSync(p, `#!${process.execPath}
import * as fs from 'node:fs'; import * as path from 'node:path'; import { DatabaseSync } from 'node:sqlite';
const f = ${STORES[tool].store}; fs.mkdirSync(path.dirname(f), { recursive: true });
const db = new DatabaseSync(f); db.exec(${JSON.stringify(sql)}); db.close(); ${after}
console.log('{"status":"indexed"}');\n`, { mode: 0o755 });
  return p;
};
/** The SQL of a store: its nodes are a table with one row, or a view when `from` or a name that is computed is given. */
const storeSql = (tool: keyof typeof STORES, { name = "'f'", from = '' } = {}) => {
  const { nodes: [columns, row], edges } = STORES[tool]; const plain = name === "'f'" && !from;
  return `${plain ? `CREATE TABLE nodes(${columns}); INSERT INTO nodes SELECT ${row(name)};` : `CREATE VIEW nodes AS ${from.includes('RECURSIVE') ? from.replace('SELECT *', () => `SELECT ${row(name)}`) : `SELECT ${row(name)}`};`} CREATE TABLE edges(${edges});`;
};

for (const tool of ['codebase-memory-mcp', 'code-review-graph'] as const) {
  check(`${tool} index: a store that would end this process, fill the disk or never end is a failed index (#264)`, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-reader-')); const { adapter, graph } = STORES[tool];
    try {
      const work = path.join(tmp, 'repo'); fs.mkdirSync(work); fs.writeFileSync(path.join(work, 'a.py'), 'def f():\n    pass\n'); const out = path.join(work, '.graph-assay');
      const index = (sql: string, { after = '', reader = {} } = {}) => adapter.index(work, storeWriter(tmp, tool, sql, after), { reader });
      const fails = (r: ReturnType<typeof index>, why: RegExp) => {
        assert.equal(r.ok, false, r.output); const lines = r.output.split('\n').filter((l) => l.includes('extract failed'));
        assert.equal(lines.length, 1, r.output); assert.match(lines[0], /^\[graph-assay\] extract failed: /); assert.match(lines[0], why); assert(lines[0].length < 400);
        assert(!fs.existsSync(out), 'a graph was left behind');
      };
      assert.equal(adapter.checkReader(), null); const good = index(storeSql(tool)); assert.equal(good.ok, true, good.output); assert.deepEqual(fs.readdirSync(out), [graph]);
      const db = new DatabaseSync(path.join(out, graph), { readOnly: true }); assert.deepEqual(db.prepare('SELECT name FROM nodes').all().map((x) => x.name), ['f']); db.close();
      // Node holds no string this long: Node 22 ends the process, with no error that can be caught; Node 24 gives undefined in place of the rows
      fails(index(storeSql(tool, { name: 'hex(zeroblob(300000000))' })), /: (# (Fatal JavaScript|Check failed)|FATAL ERROR|Error: (rows is not iterable|Iterator result undefined is not an object))/);
      const endless = (rest = '') => `WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r) SELECT * FROM r${rest}`;
      fails(index(storeSql(tool, { from: endless(), name: "printf('%.*c', 1000, 'x')" }), { reader: { mb: 8 } }), /: Error: /);
      fails(index(storeSql(tool, { from: endless(' WHERE x < 0') }), { reader: { ms: 4000 } }), /not done in 4 s/);
      // the store of #264, with the limits as they are: a header that claims 2,000 MB, over a file with a hole
      if (tool === 'codebase-memory-mcp') fails(index(storeSql(tool), { after: `const fd = fs.openSync(f, 'r+'); fs.ftruncateSync(fd, 2000 * 2 ** 20); const pages = Buffer.alloc(4);
pages.writeUInt32BE(2000 * 2 ** 20 / 4096); fs.writeSync(fd, pages, 0, 4, 28); fs.closeSync(fd);` }), /the store claims 2000 MB, over the limit of 1024 MB/);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
}

check('codebase-memory-mcp and code-review-graph index: whoever calls it, where the process that reads the store does not start the tool does not run and there is no result (#264)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-reader-'))); const work = path.join(tmp, 'repo'); fs.mkdirSync(work); const log = path.join(tmp, 'log'); const ran = path.join(tmp, 'ran'); const broken = path.join(tmp, 'broken');
  try {
    // a stand-in for unshare that notes each start of that process, and while `broken` is there does not start it
    fs.writeFileSync(path.join(tmp, 'unshare'), `#!/bin/sh\nshift\ncase "$*" in *'.ts read '*) echo x >> ${log}; [ ! -e ${broken} ] || { echo cannot start >&2; exit 127; };; esac\nexec "$@"\n`, { mode: 0o755 });
    const lines = (f: string) => { const n = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').length : 0; fs.rmSync(f, { force: true }); return n; };
    for (const tool of ['codebase-memory-mcp', 'code-review-graph'] as const) {
      const build = storeWriter(tmp, tool, storeSql(tool), `fs.appendFileSync(${JSON.stringify(ran)}, 'x');`);
      // each caller is a process of its own: the check is made once in each
      const caller = (opts: { args?: string[]; timeFile?: string } = {}) => { const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { subject } from ${JSON.stringify(path.join(here, 'subjects', 'index.ts'))};
const s = subject(${JSON.stringify(tool)}); for (let i = 0; i < 2; i++) try { console.log(s.index(${JSON.stringify(work)}, ${JSON.stringify(build)}, ${JSON.stringify(opts)}).ok); } catch (e) { console.log(e.message); }`],
        { encoding: 'utf8', env: { ...process.env, PATH: `${tmp}:${process.env.PATH}`, GRAPH_ASSAY_ISOLATION: 'unshare' } }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim().split('\n'); };
      fs.writeFileSync(broken, ''); const none = caller(); assert.equal(none.length, 2);
      for (const l of none) assert.match(l, new RegExp(`^\\[graph-assay\\] graph-assay cannot read a store of ${tool} here, so it was not run: .*own reader did not start: cannot start$`));
      assert.equal(lines(ran), 0, 'the tool ran'); assert.equal(lines(log), 4, 'tried again: it may start by then'); fs.rmSync(broken);
      assert.deepEqual(caller(), ['true', 'true']); assert.equal(lines(ran), 2); assert.equal(lines(log), 6, 'one check for two indexes');
      // oracle/run.sh has asked before; a question to the tool reads no store
      assert.deepEqual(caller({ timeFile: path.join(tmp, 'time') }), ['true', 'true']); assert.equal(lines(ran), 2); assert.equal(lines(log), 4);
      fs.writeFileSync(broken, ''); assert.deepEqual(caller({ args: ['status'] }), ['true', 'true']); assert.equal(lines(ran), 2); assert.equal(lines(log), 0);
      // the scorers that call index() themselves: no result, and no row that counts against the tool
      const pycg = path.join(tmp, 'pycg'); const snippet = path.join(pycg, 'micro-benchmark/snippets/x/one'); fs.mkdirSync(snippet, { recursive: true }); fs.writeFileSync(path.join(snippet, 'main.py'), 'def f():\n    pass\nf()\n'); fs.writeFileSync(path.join(snippet, 'callgraph.json'), '{"main": ["main.f"], "main.f": []}');
      const qa = path.join(here, '..'); const out = path.join(tmp, 'out.json'); fs.writeFileSync(path.join(tmp, 'docker'), '#!/bin/sh\necho cannot start >&2; exit 125\n', { mode: 0o755 });
      for (const [file, status, isolation, ...args] of [['benchmarks/pycg.ts', 1, 'unshare'], ['metamorphic/run.ts', 2, 'unshare', snippet],
        ['fixtures/replay.mts', 2, 'unshare', 'crg10-py-bare-call-own-method', '--root', path.join(qa, 'fixtures/crg-candidates')],
        ['differential/sync.ts', 2, 'docker', path.join(qa, 'differential/sync-seeds/fx-go-one')], ['differential/sync-history.ts', 2, 'docker', 'ky']] as [string, number, string, ...string[]][]) {
        const r = spawnSync(process.execPath, ['--no-warnings', path.join(qa, file), '--subject', tool, build, ...args, '--json', out],
          { encoding: 'utf8', env: { ...process.env, PYCG_DIR: pycg, PATH: `${tmp}:${process.env.PATH}`, GRAPH_ASSAY_ISOLATION: isolation, ORACLE_CACHE: path.join(tmp, 'cache'), GIT_ALLOW_PROTOCOL: 'none' } });
        assert.equal(r.status, status, `${file}: ${r.stdout}${r.stderr}`); assert.match(r.stderr, new RegExp(`cannot read a store of ${tool} here`), file); assert(!fs.existsSync(out), `${file} wrote a result`); assert.equal(lines(ran), 0, file);
      }
      lines(log); fs.rmSync(broken);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('the runners that index many items: where the sandbox does not start the tool they end without a result, and with no row that counts against it (#415)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-runners-'))); const out = path.join(tmp, 'out.json'); const qa = path.join(here, '..');
  try {
    fs.writeFileSync(path.join(tmp, 'docker'), '#!/bin/sh\n[ "$1" != run ] || { echo "docker: no space left" >&2; exit 125; }\n', { mode: 0o755 });
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"@colbymchenry/codegraph","version":"1.2.3"}'); const build = path.join(tmp, 'codegraph.js'); fs.writeFileSync(build, '');
    const pycg = path.join(tmp, 'pycg'); const snippet = path.join(pycg, 'micro-benchmark/snippets/x/one'); fs.mkdirSync(snippet, { recursive: true }); fs.writeFileSync(path.join(snippet, 'main.py'), 'def f():\n    pass\nf()\n'); fs.writeFileSync(path.join(snippet, 'callgraph.json'), '{"main": ["main.f"], "main.f": []}');
    // the history runner fetches a commit of the corpus: here it gets one of a local repository
    const local = path.join(tmp, 'local'); fs.mkdirSync(local); const git = (...a: string[]) => { const r = spawnSync('git', ['-C', local, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    git('init', '-q'); for (const x of ['1', '2', '3']) { fs.writeFileSync(path.join(local, 'a.ts'), `export const a = ${x};\n`); git('add', 'a.ts'); git('commit', '-qm', x); }
    const { sha } = readRepos(CORPUS, 'all').find((r: { name: string }) => r.name === 'ky'); const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(tmp, 'git'), `#!/bin/sh\nfor a; do shift; case $a in https://*) a='${local}';; ${sha}*) a=${git('rev-parse', 'HEAD')}\${a#${sha}};; esac; set -- "$@" "$a"; done; exec '${real}' "$@"\n`, { mode: 0o755 });
    const scratch = path.join(tmp, 'scratch'); fs.mkdirSync(scratch); const fixture = fs.readdirSync(path.join(qa, 'fixtures/oracle-candidates')).sort()[0];
    for (const [file, status, ...args] of [['benchmarks/pycg.ts', 1], ['metamorphic/run.ts', 2, snippet], ['fixtures/replay.mts', 2, fixture], ['differential/sync.ts', 2, path.join(qa, 'differential/sync-seeds/fx-go-one')],
      ['differential/sync-history.ts', 2, 'ky', '--steps', '1']] as [string, number, ...string[]][]) {
      const r = spawnSync(process.execPath, ['--no-warnings', path.join(qa, file), '--subject', 'codegraph', build, ...args, '--json', out], { encoding: 'utf8', env: { ...process.env, TMPDIR: scratch, PYCG_DIR: pycg, PATH: `${tmp}:${process.env.PATH}`, GRAPH_ASSAY_ISOLATION: 'docker', ORACLE_CACHE: path.join(tmp, 'cache') } });
      assert.equal(r.status, status, `${file}: ${r.stdout}${r.stderr}`); assert.match(r.stderr, /the sandbox \(docker\) did not start codegraph\.js: exit 125: docker: no space left/, file); assert(!fs.existsSync(out), `${file} wrote a result`);
      if (status === 2) assert.deepEqual(fs.readdirSync(scratch), [], `${file} left its work folder`); else fs.rmSync(scratch, { recursive: true }); fs.mkdirSync(scratch, { recursive: true });
    }
    // the same when the first index works and the second does not start
    fs.writeFileSync(build, `const fs = require('node:fs'); const { DatabaseSync } = require('node:sqlite'); fs.mkdirSync('.codegraph', { recursive: true }); const db = new DatabaseSync('.codegraph/codegraph.db');
db.exec('CREATE TABLE nodes (id,kind,name,qualified_name,file_path,language,start_line,end_line);CREATE TABLE edges (kind,source,target,line,col,provenance,metadata);CREATE TABLE unresolved_refs (from_node_id,file_path,line,col,reference_name,reference_kind);'); db.close();\n`);
    const once = path.join(tmp, 'once'); fs.writeFileSync(path.join(tmp, 'docker'), `#!/bin/sh\n[ "$1" = run ] || exit 0\ncase " $* " in *' -i '*) [ ! -e '${once}' ] || { echo "docker: no space left" >&2; exit 125; }; : > '${once}';; esac\nwhile [ "$1" != ${sandbox.SANDBOX_IMAGE} ]; do shift; done; shift; exec "$@"\n`, { mode: 0o755 });
    const questions = path.join(tmp, 'questions.json'); fs.writeFileSync(questions, JSON.stringify({ questions: [{ repo: local, q: ['status'] }] })); const on = ['--subject', 'codegraph', build];
    for (const [file, ...args] of [['metamorphic/run.ts', ...on, snippet], ['fixtures/replay.mts', ...on, fixture, '--canary'], ['differential/shadow.ts', build, build, questions]]) {
      const r = spawnSync(process.execPath, ['--no-warnings', path.join(qa, file), ...args, '--json', out], { encoding: 'utf8', env: { ...process.env, TMPDIR: scratch, PATH: `${tmp}:${process.env.PATH}`, GRAPH_ASSAY_ISOLATION: 'docker' } });
      assert.equal(r.status, 2, `${file}: ${r.stdout}${r.stderr}`); assert.match(r.stderr, /did not start codegraph\.js: exit 125/, file); assert(fs.existsSync(once), `${file}: the first index ran`); fs.rmSync(once);
      assert(!fs.existsSync(out), `${file} wrote a result`); assert.deepEqual(fs.readdirSync(scratch), [], `${file} left its work folder`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check("every adapter's own index command ends with 100 for a tool that was started and failed, with 4 for one that was not (#415)", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-command-'))); const exit = path.join(tmp, 'index.exit');
  try {
    // a docker that starts every tool, which then ends with 4, and runs our reader of stores here
    fs.writeFileSync(path.join(tmp, 'docker'), `#!/bin/sh\n[ "$1" = run ] || exit 0\ncase " $* " in *' -i '*) read -r m; echo "$m here" >&2; exit 4;; esac\nwhile [ "$1" != ${sandbox.SANDBOX_IMAGE} ]; do shift; done; shift; exec "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"@colbymchenry/codegraph","version":"1.2.3"}'); const build = path.join(tmp, 'build.js'); fs.writeFileSync(build, '#!/bin/sh\n', { mode: 0o755 });
    for (const tool of ['codegraph', 'code-graph-rag', 'codebase-memory-mcp', 'code-review-graph', 'codegraphcontext']) {
      const go = (b: string) => { const work = fs.mkdtempSync(path.join(tmp, 'work-')); const r = spawnSync(process.execPath, ['--no-warnings', path.join(here, 'subjects', `${tool}.ts`), 'index', work, b], { encoding: 'utf8', env: { ...process.env, PATH: `${tmp}:${process.env.PATH}`, GRAPH_ASSAY_ISOLATION: 'docker', GRAPH_ASSAY_INDEX_EXIT: exit } }); return [r.status, r.stdout + r.stderr] as const; };
      const [status, out] = go(tool === 'codegraphcontext' ? cgcVenv(tmp) : build); assert.equal(status, 100, `${tool}: ${out}`); assert.equal(fs.readFileSync(exit, 'utf8'), '4\n', tool); fs.rmSync(exit);
      const [none, said] = go(path.join(tmp, 'gone.js')); assert.equal(none, 4, `${tool}: ${said}`); assert(!fs.existsSync(exit), tool);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('codebase-memory-mcp and code-review-graph limited-snapshot: the snapshot that snapshot() takes, within the time and the heap of the process that reads the store (#264)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-reader-')); const work = path.join(tmp, 'repo'); fs.mkdirSync(work); const [a, b] = [path.join(tmp, 'a.json'), path.join(tmp, 'b.json')];
  try {
    for (const tool of ['codebase-memory-mcp', 'code-review-graph'] as const) {
      const { adapter } = STORES[tool]; const cli = path.join(here, 'subjects', `${tool}.ts`); const r = adapter.index(work, storeWriter(tmp, tool, storeSql(tool))); assert.equal(r.ok, true, r.output);
      // the build is only asked for its version here
      const build = path.join(tmp, 'version'); fs.writeFileSync(build, `#!/bin/sh\necho ${tool} 7.8.9\n`, { mode: 0o755 });
      const ran = spawnSync(process.execPath, ['--no-warnings', cli, 'limited-snapshot', work, a, build], { encoding: 'utf8' }); assert.equal(ran.status, 0, ran.stderr);
      assert.equal(spawnSync(process.execPath, ['--no-warnings', cli, 'snapshot', work, b, build]).status, 0); assert.equal(fs.readFileSync(a, 'utf8'), fs.readFileSync(b, 'utf8')); assert.match(JSON.parse(fs.readFileSync(a, 'utf8')).subject.version, /7\.8\.9/); fs.rmSync(a);
      // in a process of its own, so that what Node prints when it ends itself stays out of this one's output
      const limited = (dir: string, limits = {}) => { const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { limitedSnapshot } from ${JSON.stringify(cli)}; console.log(String(limitedSnapshot(${JSON.stringify(dir)}, ${JSON.stringify(a)}, ${JSON.stringify(build)}, ${JSON.stringify(limits)})));`], { encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
      assert.equal(limited(work, { ms: 1 }), 'not done in 0.001 s'); assert(!fs.existsSync(a)); assert.equal(limited(path.join(tmp, 'none')), 'exit 1');
      // a graph of 40,000 nodes in 20 MB of heap: Node ends that process, not its caller; within the limits as they are, it is taken
      const many = storeSql(tool, { from: 'WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r WHERE x < 40000) SELECT * FROM r' }).replace(tool === 'codebase-memory-mcp' ? '1 AS id' : "'a.py::f' AS qualified_name", tool === 'codebase-memory-mcp' ? 'x AS id' : "'a.py::f' || x AS qualified_name");
      const big = adapter.index(work, storeWriter(tmp, tool, many)); assert.equal(big.ok, true, big.output);
      assert.match(limited(work, { heap: 20 }), /^(killed by SIGABRT|exit 134)$/); assert.equal(limited(work), 'null'); assert(fs.existsSync(a)); fs.rmSync(a);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('codebase-memory-mcp and code-review-graph index: the time of the process that reads the store goes into the file that the caller gives, and it then leaves the snapshot to its caller (#264)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-reader-')); const file = path.join(tmp, 'reader.time'); const victim = path.join(tmp, 'victim');
  try {
    const work = path.join(tmp, 'repo'); fs.mkdirSync(work);
    for (const tool of ['codebase-memory-mcp', 'code-review-graph'] as const) {
      const { adapter } = STORES[tool];
      const timed = (sql: string) => {
        fs.rmSync(file, { force: true }); fs.writeFileSync(victim, 'host file'); fs.symlinkSync(victim, file); // as a tool could leave it
        const r = adapter.index(work, storeWriter(tmp, tool, sql), { timeFile: file });
        assert.equal(fs.readFileSync(victim, 'utf8'), 'host file'); assert(!fs.lstatSync(file).isSymbolicLink()); const text = fs.readFileSync(file, 'utf8'); assert.match(text, /^\d+\.\d\d\n$/); assert(Number(text) > 0); return r;
      };
      const r = timed(storeSql(tool)); assert.equal(r.ok, true, r.output); assert.equal(timed('CREATE TABLE x(y)').ok, false);
      // a folder with that name stays as it is, and there is no time; what a tool that then failed wrote there is gone
      const folder = path.join(tmp, 'folder'); fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, 'mine'), 'x');
      for (const named of [folder, path.join(tmp, 'link')]) { if (named !== folder) fs.symlinkSync(folder, named); const x = adapter.index(work, storeWriter(tmp, tool, storeSql(tool)), { timeFile: named }); assert.equal(x.ok, true, x.output); assert.deepEqual(fs.readdirSync(folder), ['mine']); }
      assert.match(fs.readFileSync(path.join(tmp, 'link'), 'utf8'), /^\d+\.\d\d\n$/); fs.rmSync(path.join(tmp, 'link'));
      const mine = path.join(tmp, `locked-${tool}`, 'reader.time'); fs.mkdirSync(path.dirname(mine));
      const own = withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => { sandbox.resetBackend(); return adapter.index(work, storeWriter(tmp, tool, storeSql(tool), `fs.writeFileSync(${JSON.stringify(mine)}, '99'); fs.chmodSync(${JSON.stringify(path.dirname(mine))}, 0o555); process.exit(3);`), { timeFile: mine }); }); sandbox.resetBackend();
      const left = fs.existsSync(mine); fs.chmodSync(path.dirname(mine), 0o700); assert.equal(own.status, 3, own.output); assert(!left, 'a time that the tool wrote was left');
    }
    // what extract() copies and snapshot() cannot take, a number too large and a node of no kind: found at once by whoever takes the snapshot in this process
    for (const [tool, from, to, why] of [['codebase-memory-mcp', 'SELECT 1 AS id', 'SELECT 9007199254740993 AS id', /too large/], ['code-review-graph', "'Function' AS kind", 'NULL AS kind', /of null/]] as const) {
      const { adapter } = STORES[tool]; const build = storeWriter(tmp, tool, storeSql(tool).replace(from, to));
      const now = adapter.index(work, build); assert.equal(now.ok, false, now.output); assert.match(now.output, /extract failed: Error: /); assert.match(now.output, why);
      assert.equal(adapter.index(work, build, { timeFile: file }).ok, true); assert.throws(() => adapter.snapshot(work), why);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('codebase-memory-mcp and code-review-graph index: what the process that reads the store sees, and what is said when it does not start (#264)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-reader-'))); const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin); const log = path.join(tmp, 'log');
  const work = path.join(tmp, 'repo'); fs.mkdirSync(work); const out = path.join(work, '.graph-assay'); const lib = path.resolve(here); const oldPath = process.env.PATH; const plan = path.join(tmp, 'plan'); const time = path.join(tmp, 'reader.time');
  try {
    for (const tool of ['codebase-memory-mcp', 'code-review-graph'] as const) {
      const build = storeWriter(tmp, tool, storeSql(tool)); const home = path.join(tmp, `home-${tool}`); fs.rmSync(log, { force: true });
      // a stub docker: notes each `run`; the first one, the tool's, runs the tool here, and the second ends as docker does when it cannot start a program
      fs.writeFileSync(path.join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs'); const first = !fs.existsSync(${JSON.stringify(log)}); if (process.argv[2] !== 'run') process.exit(0);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.HOME }) + '\\n');
const how = fs.existsSync(${JSON.stringify(plan)}) ? fs.readFileSync(${JSON.stringify(plan)}, 'utf8') : '';
if (!first && !how) { console.error('docker: exec failed'); process.exit(127); }
if (first) { const mark = Buffer.alloc(40); fs.writeSync(2, mark.toString('utf8', 0, fs.readSync(0, mark)).trim() + ' here\\n'); }
if (!first) { console.log('[reader] started'); if (how === 'link') fs.symlinkSync('/etc/passwd', ${JSON.stringify(path.join(out, STORES[tool].graph))}); else { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000); console.log('[reader] 2500'); } process.exit(0); }
process.exit(require('node:child_process').spawnSync(${JSON.stringify(build)}, { stdio: 'inherit' }).status);\n`, { mode: 0o755 });
      const index = (opts = {}) => withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', GRAPH_ASSAY_SANDBOX_RO: '', PATH: `${bin}:${oldPath}` }, () => { sandbox.resetBackend(); return STORES[tool].adapter.index(work, build, { home, ...opts }); });
      const next = (what: string) => { fs.rmSync(log); fs.rmSync(home, { recursive: true }); fs.writeFileSync(plan, what); };
      const r = index();
      assert.equal(r.ok, false); assert.match(r.output, /^\[graph-assay\] extract failed: graph-assay's own reader did not start: docker: exec failed$/m);
      const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); assert.equal(calls.length, 2); const { args, home: seen } = calls[1];
      const mounts = args.filter((_: string, i: number) => args[i - 1] === '--mount'); const target = (x: string) => /target=([^,]*)/.exec(x)![1];
      const writable = mounts.filter((x: string) => !x.endsWith(',readonly')).map(target).sort(); const readable = mounts.filter((x: string) => x.endsWith(',readonly')).map(target).sort();
      const data = path.join(home, tool === 'codebase-memory-mcp' ? 'cbm-cache' : 'crg-data'); const fixed = [work, lib, path.join(lib, '..', 'schema'), fs.realpathSync(process.execPath)];
      assert.deepEqual(writable, tool === 'codebase-memory-mcp' ? [out] : [out, data].sort()); assert.deepEqual(readable, (tool === 'codebase-memory-mcp' ? [...fixed, data] : fixed).sort());
      assert.equal(args[args.indexOf('--network') + 1], 'none'); assert.equal(args[args.indexOf('--workdir') + 1], out); assert.equal(seen, '/nonexistent', 'a user without a passwd entry has no other home');
      // its limits: 120 s (docker's own `timeout` ends 5 s after them), no core file, 1 GiB for a file in blocks of 512 bytes, 2 GB of heap
      const run = args.slice(args.indexOf(sandbox.SANDBOX_IMAGE) + 1); assert.deepEqual(run.slice(0, 4), ['/usr/bin/timeout', '-k', '10', '125']); assert.equal(run[5], '-e');
      assert.match(run[6], /'ulimit -c 0 && ulimit -f "\$1" && shift && exec "\$@"'/); assert.equal(run[7], '2097152'); assert(run.includes('--max-old-space-size=2048'));
      assert.deepEqual(args.filter((_: string, i: number) => args[i - 1] === '--env').map((x: string) => x.split('=')[0]).sort(), ['HOME', 'PATH']);
      // whatever it leaves beside the graph, or in its place, is looked at before this process opens it
      next('link'); const planted = index(); assert.equal(planted.ok, false); assert.match(planted.output, /extract failed: .*is a link/); assert(!fs.existsSync(out));
      // it waits 3 s and says that 2.5 of them were the copying: `ms` is the tool's alone, and the recorded seconds are the rest
      next('wait'); const t0 = performance.now(); const waited = index({ timeFile: time, nice: true }); const all = performance.now() - t0;
      assert.equal(waited.ok, true, waited.output); assert(all - waited.ms >= 2900, `${all} ${waited.ms}`);
      const own = Number(fs.readFileSync(time, 'utf8')); assert(own >= 0.4 && own <= (all - 2500) / 1000 + 0.01, `${own} ${all}`);
      assert(fs.readFileSync(log, 'utf8').trim().split('\n').every((l) => JSON.parse(l).args.includes('/usr/bin/nice'))); fs.rmSync(plan);
      // the same process tried on a store of graph-assay's own, as oracle/run.sh does before the tool runs: here it does not start, below it does
      const tried = () => withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', GRAPH_ASSAY_SANDBOX_RO: '', PATH: `${bin}:${oldPath}`, TMPDIR: tmp }, () => { sandbox.resetBackend(); return STORES[tool].adapter.checkReader(); });
      const before = fs.readdirSync(tmp); assert.match(tried()!, /graph-assay's own reader did not start: docker: exec failed/); assert.deepEqual(fs.readdirSync(tmp), before, 'it leaves nothing behind');
    }
  } finally { sandbox.resetBackend(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('code-review-graph extract: leading repo prefix only, given or resolved path, also inside edge metadata', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-adapter-test-')));
  try {
    // macOS shape: the given root is a symlink whose target path contains the given path as text
    // (/var/... -> /private/var/...), and crg stores the resolved one.
    const real = path.join(tmp, 'private', tmp, 'var', 'repo'); fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(path.join(tmp, 'private', tmp, 'var'), path.join(tmp, 'var'));
    const given = path.join(tmp, 'var', 'repo');
    assert(fs.realpathSync(given).includes(given));
    const R = `${fs.realpathSync(given)}/`;
    const src = path.join(tmp, 'graph.db'); const out = path.join(tmp, 'crg.db');
    crgStore(src, [
      ['File', `${R}app.py`, `${R}app.py`, `${R}app.py`, 1, 9, 'python', null],
      ['Function', 'echo', `${R}app.py::echo`, `${R}app.py`, 1, 2, 'python', null],
      ['Function', 'v', `${R}vendor${given}/m.py::v`, `${R}vendor${given}/m.py`, 1, 1, 'python', null],
    ], [[1, 'CALLS', `${R}app.py::echo`, 'g', `${R}app.py`, 2, JSON.stringify({ ambiguous_targets: [`${R}m.py::g`], collision_endpoint: `${R}m.py::g` }), 'AMBIGUOUS', 'unresolved']]);
    crg.extract(src, out, given);
    const db = new DatabaseSync(out, { readOnly: true });
    try {
      const q = (sql: string) => db.prepare(sql).all().map((r) => Object.values(r).join('|'));
      assert.deepEqual(q('SELECT qualified_name, file_path, name FROM nodes ORDER BY rowid'),
        ['app.py|app.py|app.py', 'app.py::echo|app.py|echo', `vendor${given}/m.py::v|vendor${given}/m.py|v`]);
      assert.deepEqual(q('SELECT source_qualified, file_path, extra FROM edges'),
        [`app.py::echo|app.py|${JSON.stringify({ ambiguous_targets: ['m.py::g'], collision_endpoint: 'm.py::g' })}`]);
    } finally { db.close(); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('code-review-graph extract: paths inside JSON that Python escaped (non-ASCII root); a failed extract leaves no file', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-adapter-test-')));
  try {
    const root = path.join(tmp, 'répo "q"'); fs.mkdirSync(root);
    // Python json.dumps (ensure_ascii): non-ASCII as \uXXXX, quotes escaped
    const pyJson = (v: unknown) => JSON.stringify(v).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const src = path.join(tmp, 'graph.db'); const out = path.join(tmp, 'crg.db');
    crgStore(src, [['Function', 'f', `${root}/a.py::f`, `${root}/a.py`, 1, 1, 'python', null]],
      [[1, 'CALLS', `${root}/a.py::f`, 'g', `${root}/a.py`, 1, pyJson({ ambiguous_targets: [`${root}/a.py::g`, 'other'] }), 'AMBIGUOUS', 'unresolved']]);
    { const d = new DatabaseSync(src, { readOnly: true }); try { assert((d.prepare('SELECT extra FROM edges').get() as any).extra.includes('r\\u00e9po'), 'the source extra must hold the escaped form'); } finally { d.close(); } }
    crg.extract(src, out, root);
    const db = new DatabaseSync(out, { readOnly: true });
    try { assert.deepEqual(JSON.parse((db.prepare('SELECT extra FROM edges').get() as any).extra), { ambiguous_targets: ['a.py::g', 'other'] }); } finally { db.close(); }
    // a path as an object key; metadata Python wrote but JSON cannot parse (NaN) still loses the root
    const src2 = path.join(tmp, 'graph2.db'); const out2 = path.join(tmp, 'crg2.db');
    crgStore(src2, [], [[1, 'CALLS', 'a', 'b', 'a.py', 1, JSON.stringify({ [`${root}/k.py`]: 1 }), 'EXTRACTED', 'direct'],
      [2, 'CALLS', 'a', 'b', 'a.py', 1, `{"score": NaN, "path": ${pyJson(`${root}/n.py`)}}`, 'EXTRACTED', 'direct']]);
    crg.extract(src2, out2, root);
    const db2 = new DatabaseSync(out2, { readOnly: true });
    try { assert.deepEqual(db2.prepare('SELECT extra FROM edges ORDER BY id').all().map((r: any) => r.extra), ['{"k.py":1}', '{"score": NaN, "path": "n.py"}']); } finally { db2.close(); }
    // crg writes a root holding a backslash with a forward slash in its place
    const bs = path.join(tmp, 'a\\b'); fs.mkdirSync(bs);
    const src3 = path.join(tmp, 'graph3.db'); const out3 = path.join(tmp, 'crg3.db');
    const fwd = bs.replace(/\\/g, '/');
    crgStore(src3, [['Function', 'f', `${fwd}/a.py::f`, `${fwd}/a.py`, 1, 1, 'python', null]], []);
    crg.extract(src3, out3, bs);
    const db3 = new DatabaseSync(out3, { readOnly: true });
    try { assert.deepEqual(Object.values(db3.prepare('SELECT qualified_name, file_path FROM nodes').get()), ['a.py::f', 'a.py']); } finally { db3.close(); }
    const bad = path.join(tmp, 'bad.db'); new DatabaseSync(bad).close(); // no tables: the copy fails
    assert.throws(() => crg.extract(bad, out, root));
    assert(!fs.existsSync(out), 'a failed extract left a crg.db behind');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('code-review-graph snapshot: container chains from crg symbols and spans; ambiguous calls become guessed edges', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-adapter-test-'));
  try {
    fs.mkdirSync(path.join(tmp, '.graph-assay'));
    const F = (f: string, end: number) => ['File', f, f, f, 1, end, null, null];
    crgStore(path.join(tmp, '.graph-assay', 'crg.db'), [
      F('r.go', 3), ['Class', 'Router', 'r.go::Router', 'r.go', 1, 1, 'go', null],
      ['Function', 'Host', 'r.go::Router.Host', 'r.go', 2, 2, 'go', 'Router'], ['Function', 'use', 'r.go::use', 'r.go', 3, 3, 'go', null],
      F('c.ts', 1), ['Class', 'K', 'c.ts::K', 'c.ts', 1, 1, 'typescript', null], ['Function', 'm', 'c.ts::K.m', 'c.ts', 1, 1, 'typescript', 'K'],
      ['Class', 'L', 'c.ts::L', 'c.ts', 1, 1, 'typescript', null], ['Function', 'n', 'c.ts::L.n', 'c.ts', 1, 1, 'typescript', 'L'],
      F('i.cpp', 4), ['Class', 'I', 'i.cpp::ns.I', 'i.cpp', 1, 2, 'cpp', 'ns'], ['Function', 'm', 'i.cpp::ns.I.m(a.b)', 'i.cpp', 4, 4, 'cpp', 'I'],
      F('app.py', 12), ['Function', 'version_option', 'app.py::version_option', 'app.py', 1, 5, 'python', null],
      ['Function', 'callback', 'app.py::callback', 'app.py', 2, 3, 'python', null],
      ['Class', 'Greeter', 'app.py::Greeter', 'app.py', 6, 10, 'python', null], ['Function', 'greet', 'app.py::Greeter.greet', 'app.py', 7, 9, 'python', 'Greeter'],
      ['Function', 'helper', 'app.py::helper', 'app.py', 8, 8, 'python', null], ['Function', 'helper', 'app.py::helper:Sab12:2', 'app.py', 11, 11, 'python', null],
      ['Function', 'g', 'app.py::g', 'app.py', 12, 12, 'python', null], ['Function', 'g', 'app.py::g:Scd34', 'app.py', 12, 12, 'python', null],
      F('n.py', 20), ['Class', 'Outer', 'n.py::Outer', 'n.py', 1, 4, 'python', null], ['Class', 'Inner', 'n.py::Outer.Inner', 'n.py', 2, 4, 'python', 'Outer'],
      ['Function', 'm', 'n.py::Inner.m', 'n.py', 3, 4, 'python', 'Inner'],
      ['Class', 'C', 'n.py::C', 'n.py', 5, 9, 'python', null], ['Function', 'm', 'n.py::C.m', 'n.py', 6, 9, 'python', 'C'],
      ['Function', 'helper', 'n.py::C.helper', 'n.py', 7, 8, 'python', 'C'],
      ['Function', 'f', 'n.py::f', 'n.py', 10, 13, 'python', null], ['Class', 'A', 'n.py::A', 'n.py', 11, 13, 'python', null],
      ['Function', 'm', 'n.py::A.m', 'n.py', 12, 13, 'python', 'A'],
      ['Function', 'g', 'n.py::g', 'n.py', 14, 17, 'python', null], ['Class', 'A', 'n.py::A:S77aa', 'n.py', 15, 17, 'python', null],
      ['Function', 'm', 'n.py::A.m:S88bb', 'n.py', 16, 17, 'python', 'A'],
      // crg 2.4.0 shapes: Java one-line nested class; one-line TS classes in a function; Rust impl in a fn
      F('Main.java', 1), ['Class', 'Main', 'Main.java::Main', 'Main.java', 1, 1, 'java', null], ['Class', 'N', 'Main.java::Main.N', 'Main.java', 1, 1, 'java', 'Main'],
      ['Function', 'b', 'Main.java::Main.N.b', 'Main.java', 1, 1, 'java', 'N'], ['Function', 'a', 'Main.java::Main.a', 'Main.java', 1, 1, 'java', 'Main'],
      F('a.ts', 3), ['Function', 'f', 'a.ts::f', 'a.ts', 1, 3, 'typescript', null], ['Class', 'K', 'a.ts::K', 'a.ts', 2, 2, 'typescript', null],
      ['Function', 'm', 'a.ts::K.m', 'a.ts', 2, 2, 'typescript', 'K'], ['Class', 'L', 'a.ts::L', 'a.ts', 2, 2, 'typescript', null],
      ['Function', 'n', 'a.ts::L.n', 'a.ts', 2, 2, 'typescript', 'L'],
      F('r.rs', 6), ['Class', 'A', 'r.rs::A', 'r.rs', 1, 1, 'rust', null], ['Function', 'f', 'r.rs::f', 'r.rs', 2, 6, 'rust', null],
      ['Function', 'm', 'r.rs::A.m', 'r.rs', 4, 4, 'rust', 'A'],
      // a nested A listed before the top-level A; A.m (a Go-style member declared apart) belongs to the top-level one
      F('o.go', 9), ['Class', 'Outer', 'o.go::Outer', 'o.go', 1, 3, 'go', null], ['Class', 'A', 'o.go::Outer.A', 'o.go', 2, 3, 'go', 'Outer'],
      ['Class', 'A', 'o.go::A', 'o.go', 4, 5, 'go', null], ['Function', 'm', 'o.go::A.m', 'o.go', 7, 9, 'go', 'A'],
      // crg names some nodes with dotted text (JS prototype and CommonJS assignments, test descriptions)
      F('e.js', 9), ['Function', 'Foo.prototype.bar', 'e.js::Foo.prototype.bar', 'e.js', 1, 1, 'javascript', null],
      ['Function', 'module.exports', 'e.js::module.exports', 'e.js', 2, 4, 'javascript', null], ['Function', 'a', 'e.js::a', 'e.js', 3, 3, 'javascript', null],
      ['Test', 'it:serves index.html@L6', 'e.js::it:serves index.html@L6', 'e.js', 6, 8, 'javascript', null], ['Function', 'h', 'e.js::h', 'e.js', 7, 7, 'javascript', null],
      // Rust: impl Foo { fn t(&self) { fn helper(){} struct Local; impl Local { fn lm(){} } } }, struct Foo declared below
      F('t.rs', 20), ['Function', 't', 't.rs::Foo.t', 't.rs', 2, 14, 'rust', 'Foo'], ['Function', 'helper', 't.rs::Foo.helper', 't.rs', 5, 5, 'rust', 'Foo'],
      ['Class', 'Local', 't.rs::Foo.Local', 't.rs', 11, 11, 'rust', 'Foo'], ['Function', 'lm', 't.rs::Local.lm', 't.rs', 13, 13, 'rust', 'Local'],
      ['Class', 'Foo', 't.rs::Foo', 't.rs', 18, 18, 'rust', null],
      F('late.go', 9), ['Function', 'Run', 'late.go::Srv.Run', 'late.go', 2, 3, 'go', 'Srv'], ['Class', 'Srv', 'late.go::Srv', 'late.go', 8, 9, 'go', null],
    ], [
      [1, 'CALLS', 'app.py::version_option', 'g', 'app.py', 4, JSON.stringify({ ambiguous_targets: ['app.py::g', 'app.py::g:Scd34', 'app.py::g'] }), 'AMBIGUOUS', 'unresolved'],
      [2, 'CALLS', 'app.py::version_option', 'nowhere', 'app.py', 5, JSON.stringify({ ambiguous_targets: ['x.py::nowhere'] }), 'AMBIGUOUS', 'unresolved'],
      [3, 'CALLS', 'r.go::use', 'r.go::Router.Host', 'r.go', 3, '{}', 'EXTRACTED', 'direct'],
    ]);
    const s = crg.snapshot(tmp);
    assert.deepEqual(validateSnapshot(s), []);
    const q = Object.fromEntries(s.nodes.map((x) => [x.id, x.qname]));
    assert.deepEqual([q['n.py::Outer.Inner'], q['n.py::Inner.m'], q['n.py::C.helper'], q['n.py::A.m'], q['n.py::A.m:S88bb'], q['late.go::Srv.Run']],
      ['Outer::Inner', 'Outer::Inner::m', 'C::m::helper', 'f::A::m', 'g::A::m', 'Srv::Run']);
    assert.deepEqual([q['r.go::Router.Host'], q['c.ts::K.m'], q['c.ts::L.n'], q['i.cpp::ns.I.m(a.b)']], ['Router::Host', 'K::m', 'L::n', 'ns::I::m']);
    assert.deepEqual([q['app.py::callback'], q['app.py::Greeter.greet'], q['app.py::helper'], q['app.py::helper:Sab12:2']],
      ['version_option::callback', 'Greeter::greet', 'Greeter::greet::helper', 'helper']);
    assert.deepEqual([q['Main.java::Main.N.b'], q['Main.java::Main.a'], q['a.ts::K.m'], q['a.ts::L.n'], q['r.rs::A.m'], q['o.go::A.m']],
      ['Main::N::b', 'Main::a', 'f::K::m', 'f::L::n', 'A::m', 'A::m']);
    assert.deepEqual([q['e.js::Foo.prototype.bar'], q['e.js::module.exports'], q['e.js::a'], q['e.js::it:serves index.html@L6'], q['e.js::h']],
      ['Foo.prototype.bar', 'module.exports', 'module.exports::a', 'it:serves index.html@L6', 'it:serves index.html@L6::h']);
    assert.deepEqual([q['t.rs::Foo.t'], q['t.rs::Foo.helper'], q['t.rs::Foo.Local'], q['t.rs::Local.lm']],
      ['Foo::t', 'Foo::t::helper', 'Foo::t::Local', 'Foo::t::Local::lm']);
    const guessed = s.edges.filter((e) => e.provenance).map((e) => `${e.src}>${e.dst}:${e.provenance}`).sort();
    assert.deepEqual(guessed, ['app.py::version_option>app.py::g:Scd34:ambiguous', 'app.py::version_option>app.py::g:ambiguous']);
    assert.deepEqual(s.unresolved.map((u) => `${u.line}:${u.name}`), ['5:nowhere']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('code-review-graph snapshot: container chains stay linear in the number of members', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-adapter-test-'));
  try {
    fs.mkdirSync(path.join(tmp, '.graph-assay'));
    const N = 20_000; // Go receiver methods, declared apart from their type: the symbol names the owner
    const nodes: unknown[][] = [['File', 'm.go', 'm.go', 'm.go', 1, N + 2, null, null], ['Class', 'Srv', 'm.go::Srv', 'm.go', 1, 1, 'go', null]];
    for (let i = 0; i < N; i++) nodes.push(['Function', `M${i}`, `m.go::Srv.M${i}`, 'm.go', i + 2, i + 2, 'go', 'Srv']);
    crgStore(path.join(tmp, '.graph-assay', 'crg.db'), nodes, []);
    const t0 = Date.now();
    const s = crg.snapshot(tmp);
    const ms = Date.now() - t0;
    assert.equal(s.nodes.find((x) => x.id === `m.go::Srv.M${N - 1}`).qname, `Srv::M${N - 1}`);
    // linear here takes about 0.2 s, the quadratic 4b431e8 about 20 s; the bound leaves room for a loaded runner
    assert(ms < 10_000, `snapshot of ${N} methods took ${ms} ms`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

if (!process.exitCode) console.log(`${n}/${n} adapter checks`);
