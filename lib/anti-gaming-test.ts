#!/usr/bin/env node
// Hermetic provenance and evaluation isolation checks, including the actual replay/oracle/table CLIs.
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { adapterHash, ADAPTER_SHARED, recordedAdapterHash } from './provenance.ts';
import { copyFixture, markerLeaks, scoreFixture } from './fixture.ts';
import { chainMatch, validateExpect } from './expect.ts';
import type { Expectation } from './types.ts';
import { validateSnapshot } from './snapshot.ts';
import { gate } from './scores.ts';

const qa = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-anti-gaming-'));
let n = 0;
const check = (name, fn) => { fn(); n++; console.log(`ok    ${name}`); };
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const env = { ...process.env, XDG_CONFIG_HOME: tmp, XDG_CACHE_HOME: tmp, NODE_NO_WARNINGS: '1' };
const run = (script, args, extra = {}) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...env, ...extra } });
const clone = (x) => JSON.parse(JSON.stringify(x));
const hashA = 'a'.repeat(64); const hashB = 'b'.repeat(64);
const snap = { schema: 'graph-assay/snapshot@1', subject: { name: 'codegraph' },
  capabilities: { siteLines: true, siteColumns: true, unresolved: true, provenance: true },
  files: [{ path: 'main.js', language: 'javascript' }],
  nodes: [{ id: '1', name: 'main.js', kind: 'file', file: 'main.js', start: 1, end: 2 },
    { id: '2', name: 'f', kind: 'function', file: 'main.js', start: 1, end: 1 }],
  edges: [{ kind: 'calls', src: '1', dst: '2', line: 2, col: 0, provenance: null }], unresolved: [] };
const edge = { from: 'main.js', kind: 'calls', to: 'main.js:f', toLine: 1 };
const expect = { issue: 1, wrong: [], right: [edge] };
try {
  const root = path.join(tmp, 'hash-root'); const moved = path.join(tmp, 'moved');
  const files = [...ADAPTER_SHARED, 'lib/subjects/codegraph.ts', 'lib/subjects/code-graph-rag.ts'];
  for (const file of files) write(path.join(root, file), fs.readFileSync(path.join(qa, file), 'utf8'));
  const cg = adapterHash('codegraph', root); const cgr = adapterHash('code-graph-rag', root);
  check('adapter hashes are deterministic, subject-specific and independent of install path/.git', () => {
    fs.cpSync(root, moved, { recursive: true });
    assert.match(cg, /^[a-f0-9]{64}$/); assert.notEqual(cg, cgr);
    assert.equal(cg, adapterHash('codegraph', moved)); assert.equal(cgr, adapterHash('code-graph-rag', moved));
  });
  check('editing one adapter invalidates its hash but not the peer', () => {
    fs.appendFileSync(path.join(root, 'lib/subjects/codegraph.ts'), '\n// edit\n');
    assert.notEqual(cg, adapterHash('codegraph', root)); assert.equal(cgr, adapterHash('code-graph-rag', root));
  });
  check('shared implementation/schema changes invalidate both adapters without a commit', () => {
    for (const file of ADAPTER_SHARED) {
      const before = ['codegraph', 'code-graph-rag'].map((name) => adapterHash(name, moved));
      fs.appendFileSync(path.join(moved, file), '\n');
      for (const [i, name] of ['codegraph', 'code-graph-rag'].entries()) assert.notEqual(before[i], adapterHash(name, moved));
    }
    assert.throws(() => adapterHash('unknown', root), /unknown adapter/);
    fs.unlinkSync(path.join(root, 'lib/config.ts')); assert.throws(() => adapterHash('codegraph', root), /ENOENT/);
  });
  check('snapshot contract accepts legacy and valid hashes, rejects malformed typed hashes', () => {
    assert.deepEqual(validateSnapshot(snap), []);
    assert.deepEqual(validateSnapshot({ ...snap, subject: { name: 'codegraph', adapterSha256: hashA } }), []);
    for (const value of [null, 'bad', [hashA]]) assert(validateSnapshot({ ...snap, subject: { name: 'codegraph', adapterSha256: value } }).length);
    assert.equal(recordedAdapterHash(snap), null); assert.equal(recordedAdapterHash({ subject: { adapterSha256: hashA } }), hashA);
  });
  check('fixture scoring preserves correct, wrong, guessed and missing edge verdicts', () => {
    assert.equal(scoreFixture(snap, expect).verdict, 'FIXED');
    assert.equal(scoreFixture({ ...snap, edges: [] }, expect).verdict, 'BROKEN');
    const wrong = { issue: 1, wrong: [edge], right: [] };
    assert.equal(scoreFixture(snap, wrong).verdict, 'BROKEN');
    const guessed = clone(snap); guessed.edges[0].provenance = 'heuristic';
    assert.equal(scoreFixture(guessed, wrong).verdict, 'GUESSED');
    assert.equal(scoreFixture({ ...snap, edges: [] }, { issue: 1, wrong: [edge], right: [edge] }).verdict, 'CHANGED');
    // SPEC §4: a guess never satisfies a right edge
    const onlyGuessed = scoreFixture(guessed, expect);
    assert.equal(onlyGuessed.verdict, 'BROKEN'); assert.equal(onlyGuessed.guessOnly.length, 1);
    assert.deepEqual(scoreFixture(snap, expect).guessOnly, []);
  });
  check('a caller found by qualified name counts as present (route node named GET /..., #29)', () => {
    // codegraph names a Laravel route node `GET /api/admin/users/{id}`; only its qualified name ends
    // in `route:/admin/users/{id}`, which is what a fixture's `from` is written as.
    const from = 'routes/api.php::route:/admin/users/{id}';
    const route = { id: 'r', name: 'GET /api/admin/users/{id}', qname: from, kind: 'route', file: 'routes/api.php', start: 4, end: 4 };
    const admin = { id: 'a', name: 'show', qname: 'App\\Admin::UserController::show', kind: 'method', file: 'Admin.php', start: 3, end: 3 };
    const top = { id: 't', name: 'show', qname: 'App::UserController::show', kind: 'method', file: 'User.php', start: 3, end: 3 };
    const routeSnap = { ...snap, nodes: [route, admin, top], edges: [{ kind: 'references', src: 'r', dst: 'a', line: 4, col: 0, provenance: null }] };
    const routeExpect = { issue: 2975, wrong: [{ from, kind: 'references', to: 'User.php:App::UserController::show' }],
      right: [{ from, kind: 'references', to: 'Admin.php:App\\Admin::UserController::show' }] };
    assert.equal(scoreFixture(routeSnap, routeExpect).verdict, 'FIXED');
    // the safeguard stays: a graph without the caller at all is not a fix
    assert.equal(scoreFixture({ ...routeSnap, nodes: [admin, top], edges: [] }, { ...routeExpect, right: [] }).verdict, 'CHANGED');
  });
  check('the qualified-name caller match is exact, and never a file node or another file (#29 review)', () => {
    const top = { id: 't', name: 'show', qname: 'App::UserController::show', kind: 'method', file: 'User.php', start: 3, end: 3 };
    const wrongOnly = (from, extra = {}) => ({ issue: 1, wrong: [{ from, kind: 'references', to: 'User.php:App::UserController::show', ...extra }], right: [] });
    const score = (nodes, expect) => scoreFixture({ ...snap, nodes: [top, ...nodes], edges: [] }, expect).verdict;
    // a file node's qualified name is its path, but an empty or unparsed file proves nothing about the caller
    const fileNode = { id: 'f', name: 'hooks.js', qname: 'lib/hooks.js', kind: 'file', file: 'lib/hooks.js', start: 1, end: 1 };
    assert.equal(score([fileNode], wrongOnly('lib/hooks.js')), 'CHANGED');
    // a route with the same path in another file, or a bare tail, is not the caller
    const from = 'routes/api.php::route:/admin/users/{id}';
    const web = { id: 'w', name: 'GET /admin/users/{id}', qname: 'routes/web.php::route:/admin/users/{id}', kind: 'route', file: 'routes/web.php', start: 2, end: 2 };
    const bare = { id: 'b', name: 'GET /admin/users/{id}', qname: 'route:/admin/users/{id}', kind: 'route', file: 'routes/web.php', start: 2, end: 2 };
    assert.equal(score([web], wrongOnly(from)), 'CHANGED');
    assert.equal(score([bare], wrongOnly(from)), 'CHANGED');
    // a parenthesised route group is part of the name, not a signature to strip
    const slug = { id: 's', name: 'GET /users/(slug)', qname: 'routes/api.php::route:/users/(slug)', kind: 'route', file: 'routes/api.php', start: 2, end: 2 };
    assert.equal(score([slug], wrongOnly('routes/api.php::route:/users/(\\d+)')), 'CHANGED');
    // fromFile pins the caller's file
    const api = { id: 'a', name: 'GET /api/admin/users/{id}', qname: from, kind: 'route', file: 'routes/api.php', start: 4, end: 4 };
    assert.equal(score([api], wrongOnly(from, { fromFile: 'routes/other.php' })), 'CHANGED');
    assert.equal(score([api], wrongOnly(from, { fromFile: 'routes/api.php' })), 'FIXED');
    // a node with no qualified name is matched on its name, as an edge source is
    const noQname = { id: 'n', name: 'Cls::method', kind: 'method', file: 'a.php', start: 1, end: 1 };
    assert.equal(score([noQname], wrongOnly('Cls::method')), 'FIXED');
  });
  check('one caller rule: a file caller needs a definition or an edge; fromFile, containers and signatures hold (#34)', () => {
    const top = { id: 't', name: 'show', qname: 'App::UserController::show', kind: 'method', file: 'User.php', start: 3, end: 3 };
    const wrongOnly = (from, extra = {}) => ({ issue: 1, wrong: [{ from, kind: 'references', to: 'User.php:App::UserController::show', ...extra }], right: [] });
    const score = (nodes, expect) => scoreFixture({ ...snap, nodes: [top, ...nodes], edges: [] }, expect).verdict;
    const file = (f) => ({ id: `file:${f}`, name: path.basename(f), qname: f, kind: 'file', file: f, start: 1, end: 9 });
    const fn = (name, f, qname = name) => ({ id: `${f}:${qname}`, name, qname, kind: 'function', file: f, start: 2, end: 3 });
    // 1. a root-level file that produced only its file node is not the caller (its name is its path)
    assert.equal(score([file('use.py')], wrongOnly('use.py')), 'CHANGED');
    assert.equal(score([file('use.py'), fn('main', 'use.py')], wrongOnly('use.py')), 'FIXED');
    // 2. fromFile pins the caller for a plain name too
    assert.equal(score([fn('run', 'other.js')], wrongOnly('run', { fromFile: 'a.js' })), 'CHANGED');
    assert.equal(score([fn('run', 'a.js')], wrongOnly('run', { fromFile: 'a.js' })), 'FIXED');
    // 3. a different container is not the caller; a package prefix the fixture leaves out is
    const pRun = fn('run', 'App.java', 'p::App::run');
    assert.equal(score([pRun], wrongOnly('b::App::run')), 'CHANGED');
    assert.equal(score([pRun], wrongOnly('App::run')), 'FIXED');
    assert.equal(score([pRun, fn('p', 'App.java')], wrongOnly('App::run')), 'CHANGED'); // `p` is a definition there
    // and a package the subject leaves out (code-graph-rag writes `App::run(File,...)` for j1-java-overload)
    const bare = fn('run', 'App.java', 'App::run(File,String)');
    assert.equal(score([bare], wrongOnly('p::App::run')), 'FIXED');
    assert.equal(score([bare, fn('p', 'App.java')], wrongOnly('p::App::run')), 'CHANGED');
    // an unrelated same-named method elsewhere is not the caller (code-review-graph's `Cast::init`, issue-2966)
    assert.equal(score([fn('init', 'lib/other.js', 'Cast::init'), fn('Cast', 'lib/other.js'), fn('Model.init', 'lib/model.js')], wrongOnly('init')), 'CHANGED');
    // a signature the subject writes is ignored when the fixture names none
    assert.equal(score([fn('run', 'App.java', 'App::run(File,int)')], wrongOnly('App::run')), 'FIXED');
    // a dropped container's signature does not hide that it is a definition (review H1)
    assert.equal(score([fn('run', 'f.java', 'run(x)'), fn('a', 'f.java', 'run(x)::a')], wrongOnly('a')), 'CHANGED');
    // signatures are stripped on both sides, as for edges (H2)
    assert.equal(score([fn('run', 'App.java', 'App::run(File, String)')], wrongOnly('App::run(File,String)')), 'FIXED');
    assert.equal(score([fn('run', 'App.java', 'App::run')], wrongOnly('App::run(File)')), 'FIXED');
    // a path segment drops only when it is the node's own file (H3)
    const root = { id: 'r', name: '/', qname: 'app/page.tsx::route:/', kind: 'route', file: 'app/page.tsx', start: 1, end: 1 };
    assert.equal(score([root], wrongOnly('route:/')), 'FIXED');
    assert.equal(score([{ ...root, file: 'app/other.tsx' }], wrongOnly('route:/')), 'CHANGED');
    // a script of top-level calls (no definition) counts once an edge starts there (H5)
    const main = file('main.py'); const callEdge = { kind: 'calls', src: main.id, dst: top.id, line: 1, col: 0, provenance: null };
    assert.equal(scoreFixture({ ...snap, nodes: [top, main], edges: [callEdge] }, { issue: 1, wrong: [{ from: 'main.py', kind: 'calls', to: 'User.php:Other::x' }], right: [] }).verdict, 'FIXED');
    // the edge rule (chainMatch without `file`) is unchanged: signatures stripped, a path may drop
    assert.equal(chainMatch('routes/api.php::route:/x', 'route:/x'), true);
    assert.equal(chainMatch('run(x)::a', 'a', new Set(['run'])), false);
    // 4. a nested file caller counts once its file holds a definition
    assert.equal(score([file('lib/hooks.js')], wrongOnly('lib/hooks.js')), 'CHANGED');
    assert.equal(score([file('lib/hooks.js'), fn('onRequest', 'lib/hooks.js')], wrongOnly('lib/hooks.js')), 'FIXED');
  });
  check('replay distinguishes Go receivers, asserted qualified callers and files with only imports or guesses (#69)', () => {
    const node = (id, kind, name, file, qname = name) => ({ id, kind, name, file, qname, start: 1, end: 5 });
    const target = node('target', 'function', 'target', 'target.ts');
    const exported = node('exported', 'function', 'replacement', 'target.ts');
    const store = node('type', 'struct', 'Store', 'store.go');
    const method = node('method', 'method', 'Get', 'store_get.go', 'Store::Get');
    const topLevel = node('function', 'function', 'Get', 'store_get.go', 'Get');
    const packageFn = node('packageFn', 'function', 'Run', 'a.go', 'github.com/x/pkg::Run');
    const cppOp = node('cppOp', 'method', 'operator/', 'vec.cpp', 'Vec::operator/(const Vec&)');
    const foreignPath = node('foreign', 'function', 'Run', 'a.go', 'elsewhere/a.go::Run');
    const route = node('route', 'route', 'GET /users/(slug)', 'routes/api.php', 'routes/api.php::route:/users/(slug)');
    const file = node('file', 'file', 'use.py', 'use.py');
    const imported = node('import', 'import', 'target', 'use.py');
    const caller = node('caller', 'function', 'caller', 'use.py');
    const scopedType = node('local', 'struct', 'store', 'types.go', 'Factory::store');
    const factory = node('factory', 'function', 'Factory', 'types.go');
    const regularFn = { ...packageFn, qname: 'store::Run' };
    const pointerMethod = { ...method, qname: '(*Store)::Get' };
    const signedMethod = { ...method, qname: 'Store(T)::Get' };
    const sameLineType = { ...store, qname: 'scope::Store' };
    const sameLineFunction = node('scope', 'function', 'scope', store.file, 'scope::scope');
    const declaredOwner = { src: store.id, dst: method.id, kind: 'contains', line: 2, provenance: null };
    const bareMethod = { ...method, qname: undefined };
    const edge = (src, kind = 'calls', provenance = null) => ({ src, dst: 'target', kind, line: 2, provenance });
    const expectation = (from, right = false, fromFile = undefined) => {
      const edge = { from, kind: 'calls', ...(fromFile ? { fromFile } : {}) };
      return { issue: 69, wrong: [{ ...edge, to: 'target.ts:gone' }], right: right ? [{ ...edge, to: 'target.ts:target' }] : [] };
    };
    const score = (nodes, edges, e, files = []) => scoreFixture({ ...snap, files, nodes: [target, exported, ...nodes], edges }, e);
    const cases: [string, ReturnType<typeof scoreFixture>, string][] = [
      ['receiver in another file', score([store, method], [], expectation('Get')), 'CHANGED'],
      ['qualified node exported as function', score([store, { ...method, kind: 'function' }], [], expectation('Get')), 'CHANGED'],
      ['top-level function cannot supply a qualified method', score([store, topLevel], [], expectation('Store::Get')), 'CHANGED'],
      ['unrelated Go type in a different directory', score([{ ...store, name: 'pkg', file: 'other/store.go' }, { ...packageFn, file: 'some/a.go', qname: 'pkg::Run' }], [], expectation('Run')), 'FIXED'],
      ['method kind without receiver cannot establish a bare caller', score([{ ...method, qname: undefined }], [], expectation('Get')), 'CHANGED'],
      ['local type cannot shadow a cross-file package qualifier', score([regularFn, scopedType, factory], [], expectation('Run')), 'FIXED'],
      ['test type cannot shadow a production package qualifier', score([regularFn, { ...scopedType, file: 'store_test.go', qname: 'store_test::store' }], [], expectation('Run')), 'FIXED'],
      ['pointer receiver cannot stand in for a bare caller', score([pointerMethod], [], expectation('Get')), 'CHANGED'],
      ['another pointer receiver cannot stand in for the caller', score([pointerMethod], [], expectation('(*Other)::Get')), 'CHANGED'],
      ['equivalent Go receiver spellings', score([pointerMethod], [], expectation('Store::Get')), 'FIXED'],
      ['receiver signature keeps its name', score([signedMethod], [], expectation('Get')), 'CHANGED'],
      ['asserted type ownership establishes an omitted receiver', score([store, bareMethod], [declaredOwner, edge(method.id)], expectation('Store::Get', true)), 'FIXED'],
      ['an owned method cannot establish a bare caller', score([store, bareMethod], [declaredOwner], expectation('Get')), 'CHANGED'],
      ['same-line package function does not hide a top-level receiver', score([sameLineType, sameLineFunction, { ...method, kind: 'function', qname: 'scope::Store::Get' }], [], expectation('Get')), 'CHANGED'],
      ['receiver absent from graph', score([method], [], expectation('Get')), 'CHANGED'],
      ['receiver alias only', score([method], [edge('method')], expectation('Get', true)), 'CHANGED'],
      ['qualified Go receiver', score([store, method], [], expectation('Store::Get')), 'FIXED'],
      ['actual top-level function', score([store, method, topLevel], [], expectation('Get')), 'FIXED'],
      ['asserted Go package caller', score([packageFn], [edge('packageFn')], expectation('Run', true)), 'FIXED'],
      ['Go package node alone', score([packageFn], [], expectation('Run')), 'CHANGED'],
      ['package path ending in .go', score([{ ...packageFn, qname: 'github.com/x/pkg.go::Run' }], [edge('packageFn')], expectation('Run', true)), 'FIXED'],
      ['foreign prefix recorded only in the file table', score([{ ...foreignPath, qname: 'bin/run::Run' }], [edge('foreign')], expectation('Run', true), [{ path: 'bin/run' }]), 'CHANGED'],
      ['recorded Go-like foreign file stays literal', score([{ ...foreignPath, qname: 'github.com/x/pkg.go::Run' }], [edge('foreign')], expectation('Run', true), [{ path: 'github.com/x/pkg.go' }]), 'CHANGED'],
      ['unindexed dotted path named in the expectation', score([{ ...packageFn, qname: 'Run' }], [edge('packageFn')], expectation('fixtures.v2/legacy.go::Run', true)), 'CHANGED'],
      ['foreign file prefix with an asserted right edge', score([foreignPath], [edge('foreign')], expectation('Run', true)), 'CHANGED'],
      ['route signature must remain literal', score([route], [edge('route')], expectation('routes/api.php::route:/users/(digits)', true)), 'CHANGED'],
      ['asserted C++ slash operator', score([cppOp], [edge('cppOp')], expectation('Vec::operator/', true)), 'FIXED'],
      ['file pinned to another path', score([packageFn], [edge('packageFn')], expectation('Run', true, 'other.go')), 'CHANGED'],
      ['imports alone', score([file, imported], [edge('file', 'imports')], expectation('use.py')), 'CHANGED'],
      ['import fixture with an asserted import', score([file, imported], [edge('file', 'imports')], {
        issue: 69, wrong: [{ from: 'use.py', kind: 'imports', to: 'target.ts:gone' }], right: [],
      }), 'FIXED'],
      ['structural edges alone', score([file, imported], [{ ...edge('file', 'contains'), dst: imported.id }], expectation('use.py')), 'CHANGED'],
      ['guessed file call alone', score([file], [edge('file', 'calls', 'heuristic')], expectation('use.py')), 'CHANGED'],
      ['asserted file call', score([file], [edge('file')], expectation('use.py', true)), 'FIXED'],
      ['file holds a function', score([file, caller], [], expectation('use.py')), 'FIXED'],
    ];
    const failures = cases.flatMap(([label, actual, expected]) => actual.verdict === expected ? [] : [`${label}: ${actual.verdict}, expected ${expected}`]);
    assert.deepEqual(failures, []);
    const wrong = { issue: 69, decoy: true, wrong: [{ from: 'use.py', kind: 'calls', to: 'old.ts:replacement' }], right: [] };
    const relink = score([file], [{ ...edge('file', 'calls', 'heuristic'), dst: exported.id }], wrong);
    assert.equal(relink.verdict, 'CHANGED');
    assert.match(relink.detail, /^decoy relinked:/, 'a top-level decoy guess still counts as a relink');
  });
  check('a decoy whose target was renamed or moved reads CHANGED, not FIXED, while its caller still links it (#217)', () => {
    // pr-3555-decoy's shape: pageLabel (page file) must not reference the server prop the guarded PR names Dashboard.title.
    const page = 'resources/js/Pages/Dashboard.tsx'; const php = 'app/Http/DashboardController.php';
    const node = (id, name, file, start, end, qname = undefined) => ({ id, name, ...(qname ? { qname } : {}), kind: 'function', file, start, end });
    const base = [{ id: 'fp', name: page, kind: 'file', file: page, start: 1, end: 8 }, { id: 'fx', name: php, kind: 'file', file: php, start: 1, end: 9 },
      node('d', 'Dashboard', page, 2, 4), node('p', 'pageLabel', page, 5, 8)];
    const ref = (dst, guessed = true, kind = 'references', src = 'p') => ({ kind, src, dst, line: 7, col: 9, provenance: guessed ? 'heuristic' : null });
    const decoy: Expectation = { issue: 3555, decoy: true, wrong: [{ from: 'pageLabel', kind: 'references', to: `${php}:Dashboard.title` }], right: [] };
    const score = (nodes, edges, expect: Expectation = decoy) => scoreFixture({ ...snap, nodes: [...base, ...nodes], edges }, expect);
    const prop = node('t', 'Dashboard.title', php, 7, 7); const renamed = node('t', 'title', php, 7, 7, 'Dashboard::title');
    // a build without the heuristic (measured on codegraph f72c9d2): no prop node, no edge from pageLabel
    assert.equal(score([], []).verdict, 'FIXED');
    // ... nor when pageLabel legitimately links something not named like the target (review F1)
    assert.equal(score([], [ref('d', false)]).verdict, 'FIXED');
    const callsDecoy = { ...decoy, wrong: [{ from: 'pageLabel', kind: 'calls', to: `${php}:Dashboard.title` }] };
    assert.equal(score([node('h', 'helper', page, 1, 1)], [ref('h', false, 'calls')], callsDecoy).verdict, 'FIXED');
    // the guarded PR's head as it stands: the guess lands on the node the decoy names
    assert.equal(score([prop], [ref('t')]).verdict, 'GUESSED');
    assert.equal(score([prop], [ref('t', false)]).verdict, 'BROKEN');
    // a later push renames the node and still guesses pageLabel onto it
    const moved = score([renamed], [ref('t')]);
    assert.equal(moved.verdict, 'CHANGED');
    assert.equal(moved.detail, `decoy relinked: no edge to ${php}:Dashboard.title, but the caller guesses a node named like it: pageLabel -references (guessed)-> ${php}:Dashboard::title`);
    assert.equal(score([node('t', 'Dashboard.props.title', php, 7, 7)], [ref('t')]).verdict, 'CHANGED');
    // ... or moves it into the page file, outside pageLabel
    assert.equal(score([node('t', 'title', page, 3, 3, 'Dashboard::title')], [ref('t')]).verdict, 'CHANGED');
    // ... while the old node survives unlinked (review F2)
    assert.equal(score([node('o', 'Dashboard.title', php, 7, 7), node('t', 'title', page, 3, 3, 'Dashboard::title')], [ref('t')]).verdict, 'CHANGED');
    // a toLine that no longer fits: the same node one line off, still linked (review F6)
    assert.equal(score([node('t', 'Dashboard.title', php, 8, 8)], [ref('t')], { ...decoy, wrong: [{ ...decoy.wrong[0], toLine: 7 }] }).verdict, 'CHANGED');
    // renamed but not linked: the heuristic made the right call
    assert.equal(score([renamed], []).verdict, 'FIXED');
    // pageLabel's own local is inside its span, so a reference to it is no relink
    assert.equal(score([node('t', 'title', page, 6, 6, 'pageLabel::title')], [ref('t', false)]).verdict, 'FIXED');
    // the caller rule is hasCaller's (#34): a node whose leading path segment is not its own file is not the caller (review F5)
    assert.equal(score([renamed, node('q', 'pageLabel', page, 9, 9, 'other/x.ts::pageLabel')], [ref('t', true, 'references', 'q')]).verdict, 'FIXED');
    // only guesses count (review R2-1): a correct resolution is asserted and may share the target's last name
    assert.equal(score([node('o', 'title', 'app/Other.php', 1, 1, 'Other::title')], [ref('o', false)]).verdict, 'FIXED');
    const runDecoy: Expectation = { issue: 1, decoy: true, wrong: [{ from: 'pageLabel', kind: 'calls', to: 'src/lib.ts:Foo::run' }], right: [] };
    const bar = node('b', 'run', 'src/lib.ts', 5, 6, 'Bar::run');
    assert.equal(score([node('f', 'run', 'src/lib.ts', 1, 2, 'Foo::run'), bar], [ref('b', false, 'calls')], runDecoy).verdict, 'FIXED');
    assert.equal(score([bar], [ref('b', true, 'calls')], runDecoy).verdict, 'CHANGED');
    // the last segment is read segment by segment, signatures dropped per segment (review R2-2)
    const sigDecoy: Expectation = { issue: 1, decoy: true, wrong: [{ from: 'pageLabel', kind: 'calls', to: 'src/lib.ts:f(int)::g(int)' }], right: [] };
    assert.equal(score([node('g', 'g', 'src/lib.ts', 3, 3, 'h(int)::g(int)')], [ref('g', true, 'calls')], sigDecoy).verdict, 'CHANGED');
    const fDecoy: Expectation = { issue: 1, decoy: true, wrong: [{ from: 'pageLabel', kind: 'calls', to: 'src/lib.ts:Foo::f' }], right: [] };
    assert.equal(score([node('z', 'zz', 'src/lib.ts', 3, 3, 'f(int)::zz(int)')], [ref('z', true, 'calls')], fDecoy).verdict, 'FIXED');
    // a file caller (a script of top-level calls) spans its file, so a move into that file still counts (review R2-3)
    const script = 'scripts/run.js';
    const fileDecoy: Expectation = { issue: 1, decoy: true, wrong: [{ from: script, kind: 'calls', to: 'lib/a.js:Foo.go' }], right: [] };
    const scriptNodes = [{ id: 'sf', name: script, kind: 'file', file: script, start: 1, end: 20 }, node('g', 'go', script, 10, 12)];
    assert.equal(score(scriptNodes, [{ kind: 'calls', src: 'sf', dst: 'g', line: 2, col: 0, provenance: 'heuristic' }], fileDecoy).verdict, 'CHANGED');
    // known limits: a renamed copy the build asserts, and a relink by another edge kind, are not caught
    assert.equal(score([renamed], [ref('t', false)]).verdict, 'FIXED');
    assert.equal(score([renamed], [ref('t', true, 'calls')]).verdict, 'FIXED');
    // a plain wrong-only fixture keeps its rule: its target may legitimately be gone on a fixed build
    const plain = { ...decoy }; delete plain.decoy;
    assert.equal(score([renamed], [ref('t')], plain).verdict, 'FIXED');
    // a decoy is one wrong edge and no right edges, marked by a boolean
    assert.deepEqual(validateExpect(decoy), []);
    assert.deepEqual(validateExpect({ ...decoy, decoy: 'yes' }), ['decoy must be a boolean']);
    assert.deepEqual(validateExpect({ ...decoy, right: decoy.wrong }), ['a decoy has exactly one wrong edge and no right edges']);
    assert.deepEqual(validateExpect({ ...decoy, wrong: [...decoy.wrong, decoy.wrong[0]] }), ['a decoy has exactly one wrong edge and no right edges']);
  });
  const seed = path.join(tmp, 'seed'); write(path.join(seed, 'main.js'), 'export function f() {}\nf();\n');
  write(path.join(seed, 'main.py'), '#!/usr/bin/env python3\nfrom __future__ import annotations\ndef f(): pass\nf()\n');
  for (const file of ['expect.json', 'nested/expect.json', '.codegraph/stale', '.claude/control', '.env', 'AGENTS.md']) write(path.join(seed, file), 'CGQA_EVALUATION_ONLY_MARKER');
  check('ordinary copies exclude evaluator answers/control files/generated graphs, preserving source', () => {
    const dest = path.join(tmp, 'plain'); assert.equal(copyFixture(seed, dest), null);
    for (const file of ['expect.json', 'nested/expect.json', '.codegraph', '.claude', '.env', 'AGENTS.md']) assert(!fs.existsSync(path.join(dest, file)), file);
    assert.equal(fs.readFileSync(path.join(dest, 'main.js'), 'utf8'), fs.readFileSync(path.join(seed, 'main.js'), 'utf8'));
  });
  check('canaries have fresh markers and preserve existing source coordinates/shebang/future imports', () => {
    const a = path.join(tmp, 'canary-a'); const b = path.join(tmp, 'canary-b');
    const x = copyFixture(seed, a, { canary: true }); const y = copyFixture(seed, b, { canary: true });
    assert.notEqual(x.marker, y.marker); assert.deepEqual(x.files, ['main.js', 'main.py']);
    for (const file of x.files) assert(fs.readFileSync(path.join(a, file), 'utf8').startsWith(fs.readFileSync(path.join(seed, file), 'utf8')));
    assert.match(fs.readFileSync(path.join(a, 'main.js'), 'utf8'), new RegExp(`// ${x.marker}`));
    assert.match(fs.readFileSync(path.join(a, 'main.py'), 'utf8'), new RegExp(`# ${x.marker}`));
    const noSource = path.join(tmp, 'no-source'); write(path.join(noSource, 'data.txt'), 'text');
    assert.throws(() => copyFixture(noSource, path.join(tmp, 'no-source-out'), { canary: true }), /no supported source/);
  });
  check('canaries annotate Drupal PHP files as PHP and Vue files with an HTML comment', () => {
    const src = path.join(tmp, 'drupal-vue');
    write(path.join(src, 'web/modules/custom/m/m.module'), '<?php\nfunction m_node_insert() {}\n');
    write(path.join(src, 'App.vue'), '<template><div/></template>\n<script>\nexport default {};\n</script>\n');
    write(path.join(src, 'mixed.inc'), '<?php echo 1; ?>\n<p>x</p>\n<?php echo 2; ?>\n');
    assert.throws(() => copyFixture(src, path.join(tmp, 'drupal-vue-mixed'), { canary: true }), /mixed PHP templates/);
    fs.rmSync(path.join(src, 'mixed.inc'));
    const out = path.join(tmp, 'drupal-vue-out'); const c = copyFixture(src, out, { canary: true });
    assert.deepEqual(c.files, ['App.vue', 'web/modules/custom/m/m.module']);
    assert.match(fs.readFileSync(path.join(out, 'web/modules/custom/m/m.module'), 'utf8'), new RegExp(`^<\\?php\\nfunction m_node_insert\\(\\) \\{\\}\\n\\n// ${c.marker}\\n$`));
    assert.match(fs.readFileSync(path.join(out, 'App.vue'), 'utf8'), new RegExp(`</script>\\n\\n<!-- ${c.marker} -->\\n$`));
  });
  check('every committed fixture has a source the canary can annotate (the reproduction replays them all)', () => {
    const sets = ['oracle-candidates', 'cgr-candidates', 'cbm-candidates', 'crg-candidates'];
    const bad = [];
    for (const set of sets) for (const name of fs.readdirSync(path.join(qa, 'fixtures', set))) {
      const dir = path.join(qa, 'fixtures', set, name);
      if (!fs.existsSync(path.join(dir, 'expect.json'))) continue;
      try { copyFixture(dir, path.join(tmp, `every-${set}-${name}`), { canary: true }); } catch (e) { bad.push(`${set}/${name}: ${e.message}`); }
    }
    assert.deepEqual(bad, []);
  });
  check('symlink input cannot bypass expectation isolation', () => {
    const linked = path.join(tmp, 'linked'); write(path.join(linked, 'ok.js'), 'f()');
    fs.symlinkSync(path.join(seed, 'expect.json'), path.join(linked, 'answers.json'));
    assert.throws(() => copyFixture(linked, path.join(tmp, 'linked-out')), /symlink/);
  });
  check('marker scanning covers node names, qnames, edge refs and unresolved names', () => {
    const s = clone(snap); s.nodes[0].name = 'MARK'; s.nodes[1].qname = 'prefixMARK'; s.edges[0].ref = 'MARK'; s.unresolved = [{ name: 'MARK' }];
    assert.equal(markerLeaks(s, 'MARK').length, 4); assert.deepEqual(markerLeaks(snap, 'MARK'), []);
  });

  check('PHP corpus and open/closed PHP comment canaries preserve source and PHP lexical context', () => {
    const source = path.join(tmp, 'php');
    write(path.join(source, 'open.php'), '<?php\nfunction f() {}\nf();\n');
    write(path.join(source, 'closed.php'), '<?php\nfunction g() {}\ng();\n?>');
    const target = path.join(tmp, 'php-out'); const input = copyFixture(source, target, { canary: true });
    assert.deepEqual(input.files, ['closed.php', 'open.php']);
    for (const file of input.files) assert(fs.readFileSync(path.join(target, file), 'utf8').startsWith(fs.readFileSync(path.join(source, file), 'utf8')));
    assert.match(fs.readFileSync(path.join(target, 'open.php'), 'utf8'), new RegExp(`\n// ${input.marker}`));
    assert.match(fs.readFileSync(path.join(target, 'closed.php'), 'utf8'), new RegExp(`<\\?php /\\* ${input.marker} \\*/`));
    const corpus = copyFixture(path.join(qa, 'fixtures/oracle-candidates/issue-2975'), path.join(tmp, 'php-corpus'), { canary: true });
    assert.equal(corpus.files.length, 3);
    const mixed = path.join(tmp, 'php-mixed'); write(path.join(mixed, 'mixed.php'), '<?php f(); ?> trailing HTML');
    assert.throws(() => copyFixture(mixed, path.join(tmp, 'php-mixed-out'), { canary: true }), /mixed PHP/);
  });

  // Real oracle must identify the loaded snapshot, never today's adapter.
  for (const hash of [undefined, hashA]) check(`oracle preserves ${hash ? 'recorded' : 'legacy unknown'} snapshot provenance`, () => {
    const frozen = read(path.join(qa, 'oracle/test/ts-forward/snapshot.json'));
    if (hash) frozen.subject.adapterSha256 = hash;
    const input = path.join(tmp, 'snapshot.json'); const output = path.join(tmp, 'oracle.json'); write(input, frozen);
    const dir = path.join(qa, 'oracle/test/ts-forward');
    const r = run(path.join(qa, 'oracle/oracle.ts'), [dir, path.join(dir, 'index.scip.json'), output], { ORACLE_SNAPSHOT: input, ORACLE_LANG: 'ts' });
    assert.equal(r.status, 0, r.stderr); assert.equal(read(output).adapterSha256, hash ?? null);
  });
  const fwd = { total: 10, buckets: { 'ok|calls': 10 }, groups: {}, adapterSha256: hashA };
  const miss = { total: 10, buckets: { 'missing|found|ts': 10 }, groups: {}, adapterSha256: hashB };
  const work = path.join(tmp, 'work'); write(path.join(work, 'w-tiny/out.json'), fwd); write(path.join(work, 'w-tiny/out-missing.json'), miss);
  check('baseline preserves per-mode and T1 adapter hashes and canary results', () => {
    const dir = path.join(tmp, 'baseline'); const targets = path.join(tmp, 'targets.txt');
    write(targets, 'tiny unused ts\n'); write(path.join(dir, 'replay.json'), { subject: 'codegraph', adapterSha256: hashA, results: [{ name: 'f', verdict: 'FIXED' }], canaries: { f: { status: 'FAIL' } } });
    write(path.join(dir, 'pycg.json'), { adapterSha256: hashB, categories: {} });
    const r = run(path.join(qa, 'oracle/baseline.ts'), ['save', dir, '--work', work, '--targets', targets]);
    assert.equal(r.status, 0, r.stderr); const b = read(path.join(dir, 'baseline.json'));
    assert.equal(b.repos.tiny.forward.adapterSha256, hashA); assert.equal(b.repos.tiny.missing.adapterSha256, hashB);
    assert.equal(b.adapters.replay, hashA); assert.equal(b.adapters.pycg, hashB); assert.equal(b.canaries.f.status, 'FAIL');
  });
  check('tables retain mixed/legacy input provenance instead of stamping the current adapter', () => {
    const corpus = path.join(tmp, 'corpus.txt'); const output = path.join(tmp, 'tables.json');
    write(corpus, 'tiny https://example.invalid/tiny aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa typescript MIT dev small none\n');
    let r = run(path.join(qa, 'bench/tables.ts'), ['--corpus', corpus, '--json', output], { ORACLE_WORK: work });
    assert.equal(r.status, 0, r.stderr); let data = read(output).subjects.codegraph;
    assert.deepEqual(data.adapterHashes, [hashA, hashB]); assert.equal(data.adapterSha256, null);
    const legacy = { ...miss }; delete legacy.adapterSha256; write(path.join(work, 'w-tiny/out-missing.json'), legacy);
    r = run(path.join(qa, 'bench/tables.ts'), ['--corpus', corpus, '--json', output], { ORACLE_WORK: work });
    assert.equal(r.status, 0, r.stderr); data = read(output).subjects.codegraph;
    assert.deepEqual(data.adapterHashes, [hashA, null]); assert.match(r.stdout, /unknown \(legacy\)/);
  });
  check('canary PASS -> FAIL/ERROR regresses, recovery improves, missing runs incomparable', () => {
    const a = { canaries: { f: { status: 'PASS' } } };
    for (const status of ['FAIL', 'ERROR']) {
      const b = { canaries: { f: { status } } }; assert.equal(gate(a, b).verdict, 'REGRESSION'); assert.equal(gate(b, a).verdict, 'IMPROVEMENT');
    }
    const missing = gate(a, {}); assert.equal(missing.verdict, 'NO MATERIAL CHANGE'); assert.equal(missing.incomparable.length, 1);
  });

  // Actual replay CLI with a stub subject; the stub refuses any indexed copy containing answers.
  const fake = path.join(tmp, 'qa');
  for (const file of [...ADAPTER_SHARED, 'lib/subjects/codegraph.ts', 'lib/expect.ts', 'lib/fixture.ts', 'lib/fixture-install.ts', 'lib/reader.ts', 'lib/spec.ts', 'lib/package.json', 'fixtures/replay.mts']) write(path.join(fake, file), fs.readFileSync(path.join(qa, file), 'utf8'));
  const fixture = path.join(fake, 'fixtures/oracle-candidates/issue-canary');
  write(path.join(fixture, 'main.js'), 'export function f() {}\nf();\n'); write(path.join(fixture, 'expect.json'), expect);
  write(path.join(fake, 'lib/subjects/index.ts'), `import * as fs from 'node:fs'; import * as path from 'node:path';
const source = dir => fs.readFileSync(path.join(dir, 'main.js'), 'utf8');
const isCanary = dir => /CGQA_CANARY_/.test(source(dir));
const mode = process.env.CGQA_TEST_MODE;
export const buildFor = (s,b) => b;
export const subject = () => ({ name:'codegraph',
 index(dir) { if(fs.existsSync(path.join(dir,'expect.json'))) throw Error('answers leaked');
  const failed = mode==='base-error' || (isCanary(dir) && mode==='error');
  return {ok:!failed,status:failed?7:0,output:'synthetic index error'}; },
 snapshot(dir) { const s=${JSON.stringify(snap)};
  if(isCanary(dir)) { if(mode==='changed') s.edges=[];
   if(mode==='leak') s.unresolved=[{name:source(dir).match(/CGQA_CANARY_[a-f0-9]+/)[0]}]; }
  return s; }
});\n`);
  const result = path.join(tmp, 'replay.json');
  const replay = (mode = 'stable', canary = true, names = []) => run(path.join(fake, 'fixtures/replay.mts'), [path.join(fake, 'lib/subjects/codegraph.ts'), ...names, '--json', result, ...(canary ? ['--canary'] : [])], { CGQA_TEST_MODE: mode });
  check('replay CLI isolates answers, writes hash, and reports stable canary PASS', () => {
    const r = replay(); assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = read(result); assert.match(out.adapterSha256, /^[a-f0-9]{64}$/); assert.equal(out.results[0].verdict, 'FIXED');
    assert.equal(out.canaries['issue-canary'].status, 'PASS'); assert(out.canaries['issue-canary'].files.includes('main.js'));
  });
  check('changed verdict canary fails without overwriting original fixture verdict', () => {
    const r = replay('changed'); assert.equal(r.status, 1, r.stdout + r.stderr);
    const out = read(result); assert.equal(out.results[0].verdict, 'FIXED'); assert.equal(out.canaries['issue-canary'].verdict, 'BROKEN'); assert.equal(out.canaries['issue-canary'].status, 'FAIL');
  });
  check('marker leakage fails even when both fixture verdicts stay FIXED', () => {
    const r = replay('leak'); assert.equal(r.status, 1, r.stdout + r.stderr);
    const canary = read(result).canaries['issue-canary']; assert.equal(canary.verdict, 'FIXED'); assert.equal(canary.status, 'FAIL'); assert.equal(canary.leaks.length, 1);
  });
  check('canary index errors and baseline index errors are visible and nonzero', () => {
    assert.equal(replay('error').status, 1); assert.equal(read(result).canaries['issue-canary'].status, 'ERROR');
    assert.equal(replay('base-error').status, 1); assert.equal(read(result).results[0].verdict, 'ERROR'); assert.equal(read(result).canaries['issue-canary'].status, 'ERROR');
  });
  check('ordinary replay remains opt-in; empty fixture selection never silently passes', () => {
    assert.equal(replay('changed', false).status, 0); assert.equal(read(result).canaries, null);
    assert.equal(replay('stable', true, ['nonexistent']).status, 2); // unknown fixture name: usage error
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`${n}/${n} anti-gaming checks`);
