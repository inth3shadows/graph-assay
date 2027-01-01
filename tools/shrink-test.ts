// Hermetic interestingness tests: real copying, fixture verdicts, compiler-symbol join and CLI;
// Expensive subject/oracle execution is replaced; compiler regressions use pinned TypeScript.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as sandbox from '../lib/sandbox.ts';
import { checkCandidate, compileBaseline, confirmRight, executable, goNoPackages, goTestExec, main, oracleEnv, parseArgs, pythonBaseline, runners as realRunners, symbolChain } from './shrink.ts';
import type { Oracle, Runners } from './shrink.ts';
import type { Expectation, Snapshot } from '../lib/types.ts';


const snapshot: Snapshot = {
  schema: 'graph-assay/snapshot@1', subject: { name: 'codegraph' },
  capabilities: { siteLines: true, siteColumns: false, unresolved: true, provenance: true },
  files: [{ path: 'caller.ts' }, { path: 'target.ts' }, { path: 'wrong.ts' }],
  nodes: [
    { id: 'caller', kind: 'method', file: 'caller.ts', name: 'run', qname: 'Handler::run', start: 3, end: 7 },
    { id: 'right', kind: 'method', file: 'target.ts', name: 'find', qname: 'Handler::find', start: 9, end: 11 },
    { id: 'wrong', kind: 'function', file: 'wrong.ts', name: 'find', start: 1, end: 1 },
  ],
  edges: [{ src: 'caller', dst: 'wrong', kind: 'calls', line: 5 }], unresolved: [],
};
const expect: Expectation = { issue: null, wrong: [{ from: 'Handler::run', kind: 'calls', to: 'wrong.ts:find' }],
  right: [{ from: 'Handler::run', kind: 'calls', to: 'target.ts:Handler::find' }] };
const sym = 'scip-typescript npm . . `target.ts`/Handler#find().';
const oracle: Oracle = { index: { documents: [{ relative_path: 'target.ts', occurrences: [{ symbol: sym, symbol_roles: 1, range: [8, 0, 4] }] }] },
  forward: { sites: [] }, missing: { sites: [{ site: 'caller.ts:5', key: 'missing|wrong-edge|ts|method>method', scip: sym }] } };
const clone = <T>(v: T): T => structuredClone(v);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shrink-test-'));
const dir = path.join(root, 'candidate'); fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, 'caller.ts'), 'export function run() {}\n');
const answers = path.join(dir, 'expect.json'); fs.writeFileSync(answers, JSON.stringify(expect));
const build = path.join(root, 'codegraph.js'); fs.writeFileSync(build, '');
let runs = 0;
const runners: Runners = {
  subject(copy) { assert.notEqual(copy, dir); assert.ok(fs.existsSync(path.join(copy, 'caller.ts'))); assert.ok(!fs.existsSync(path.join(copy, 'expect.json'))); return clone(snapshot); },
  oracle(copy) { runs++; assert.notEqual(copy, dir); assert.ok(!fs.existsSync(path.join(copy, '.codegraph'))); return clone(oracle); },
  compile(copy) { assert.notEqual(copy, dir); fs.writeFileSync(path.join(copy, 'compiler-output'), ''); return { ok: true, detail: 'compiles' }; },
};
const check = (overrides: Partial<Runners> = {}, exp = expect) => checkCandidate(dir, exp, 'ts', build, { ...runners, ...overrides });
const changedOracle = (change: (o: Oracle) => void) => { const o = clone(oracle); change(o); return o; };
const right = (o: Oracle, exp = expect, snap = snapshot) => confirmRight(snap, exp, o).ok;
const originalIsolation = process.env.GRAPH_ASSAY_ISOLATION;
const originalPath = process.env.PATH;
const withBackend = <T>(b: string | undefined, fn: () => T): T => {
  const previous = process.env.GRAPH_ASSAY_ISOLATION;
  if (b === undefined) delete process.env.GRAPH_ASSAY_ISOLATION; else process.env.GRAPH_ASSAY_ISOLATION = b;
  sandbox.resetBackend();
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.GRAPH_ASSAY_ISOLATION; else process.env.GRAPH_ASSAY_ISOLATION = previous;
    sandbox.resetBackend();
  }
};
try {
  assert.equal(check().exitCode, 0);
  const fixed = clone(snapshot); fixed.edges = [{ src: 'caller', dst: 'right', kind: 'calls', line: 5 }];
  assert.equal(check({ subject: () => fixed }).exitCode, 1, 'FIXED must reject');
  const guessed = clone(snapshot); guessed.edges[0].provenance = 'heuristic';
  assert.equal(check({ subject: () => guessed }).exitCode, 1, 'GUESSED must reject');
  const missing = changedOracle((o) => { o.missing.sites = []; });
  assert.equal(check({ oracle: () => missing }).exitCode, 1, 'unconfirmed target must reject');
  assert.equal(check({ compile: () => ({ ok: false, detail: 'type error' }) }).exitCode, 1, 'invalid code must reject');
  for (const site of ['caller.ts:2', 'caller.ts:8', 'other.ts:5']) {
    const o = changedOracle((o) => { o.missing.sites[0].site = site; });
    assert.equal(check({ oracle: () => o }).exitCode, 1, 'symbol outside caller must reject');
  }
  for (const site of ['caller.ts:3', 'caller.ts:7']) assert.ok(right(changedOracle((o) => { o.missing.sites[0].site = site; })));
  assert.ok(!right(changedOracle((o) => { o.index.documents[0].relative_path = 'wrong.ts'; })), 'file comes from definition');
  assert.ok(!right(changedOracle((o) => { o.index.documents[0].occurrences[0].symbol_roles = 0; })), 'reference is not definition');
  assert.ok(!right(changedOracle((o) => { o.missing.sites[0].scip = 'local 0'; })), 'local symbol cannot confirm global target');
  assert.ok(!right(changedOracle((o) => { o.missing.sites[0].target = 'target.ts:Handler::find:9'; o.missing.sites[0].scip = null; })), 'use scip, not subject target');
  const wrongChain = clone(expect); wrongChain.right[0].to = 'target.ts:Other::find';
  assert.ok(!right(oracle, wrongChain), 'last name alone is insufficient');
  const fromFile = clone(expect); fromFile.right[0].fromFile = 'other.ts'; assert.ok(!right(oracle, fromFile));
  const toLine = clone(expect); toLine.right[0].toLine = 9; assert.ok(right(oracle, toLine));
  toLine.right[0].toLine = 10; assert.ok(!right(oracle, toLine));
  const movedToken = changedOracle((o) => { o.index.documents[0].occurrences[0].range[0] = 9; });
  toLine.right[0].toLine = 9;
  assert.ok(right(movedToken, toLine), 'a later definition token within the unique target span');
  const outside = changedOracle((o) => { o.index.documents[0].occurrences[0].range[0] = 15; });
  assert.ok(!right(outside, toLine), 'a definition token outside the target span is not evidence');
  movedToken.index.documents[0].occurrences.push({ symbol: sym, symbol_roles: 1, range: [10, 0, 4] });
  assert.ok(!right(movedToken, toLine), 'two compiler definitions must stay line-specific');
  const split = clone(snapshot); split.nodes[1].start = 10;
  const splitExpect = clone(expect); splitExpect.right[0].toLine = 10;
  const splitSource = () => '\n'.repeat(8) + 'export const find =\n  () => 1;\n';
  assert.ok(confirmRight(split, splitExpect, oracle, splitSource).ok, 'a const arrow starts after its name');
  const shadowed = changedOracle((o) => {
    o.index.documents[0].occurrences.push({ symbol: 'local 1', symbol_roles: 1, range: [9, 0, 4] });
  });
  assert.ok(!confirmRight(split, splitExpect, shadowed, () => '\n'.repeat(8) + 'export const find =\nfind => 1;\n').ok,
    'a name shared with a local is ambiguous');

  const decorator = changedOracle((o) => {
    o.missing.sites[0] = { ...o.missing.sites[0], site: 'caller.ts:2', key: 'decorator|no-ref|ts|method' };
  });
  const fileCaller = clone(snapshot);
  fileCaller.nodes.push({ id: 'file-caller', kind: 'file', file: 'caller.ts', name: 'caller.ts', start: 1, end: 10 });
  const fileEdge = clone(expect); fileEdge.right[0].from = 'caller.ts';
  assert.ok(right(decorator, fileEdge, fileCaller), 'a file-scoped decorator can confirm a call');
  assert.ok(!right(decorator, expect, fileCaller), 'a decorator does not belong to the decorated callable');
  fileCaller.nodes[0].start = 2;
  assert.ok(!right(decorator, fileEdge, fileCaller), 'an overlapping callable makes decorator scope uncertain');
  assert.ok(!right(decorator, expect, fileCaller), 'the decorator line cannot confirm the overlapping callable');

  const forward = changedOracle((o) => { o.forward.sites = [{ ...o.missing.sites[0], key: 'ok-overload-set|calls' }]; o.missing.sites = []; });
  assert.ok(right(forward)); forward.forward.sites[0].key = 'wrong-target|calls'; assert.ok(!right(forward));
  const several = clone(expect); several.right.push({ ...expect.right[0], to: 'target.ts:Other::find' }); assert.ok(!right(oracle, several), 'every right edge');
  // A1: sites are lines, so the innermost callable on the line must be exactly the caller.
  const sameLine = clone(snapshot); sameLine.nodes.push({ id: 'c', kind: 'function', file: 'caller.ts', name: 'c', start: 5, end: 5 });
  const sameLineCaller = clone(snapshot); sameLineCaller.nodes[0].start = sameLineCaller.nodes[0].end = 5; sameLineCaller.nodes.push(sameLine.nodes[3]);
  assert.ok(!right(oracle, expect, sameLineCaller), 'another function on the call line must not confirm the caller');
  assert.ok(!right(oracle, expect, sameLine), 'a call inside a nested function must not confirm the outer caller');
  const nestedElsewhere = clone(snapshot); nestedElsewhere.nodes.push({ ...sameLine.nodes[3], start: 6, end: 6 });
  assert.ok(right(oracle, expect, nestedElsewhere), 'a nested function on another line does not matter');
  const container = clone(snapshot); container.nodes.push({ id: 'cls', kind: 'class', file: 'caller.ts', name: 'Handler', start: 1, end: 9 },
    { id: 'v', kind: 'variable', file: 'caller.ts', name: 'x', start: 5, end: 5 });
  assert.ok(right(oracle, expect, container), 'non-callable enclosing nodes do not compete');
  // #208: a type alias's members are `Client#typeLiteral0:get.` to scip-typescript, `Client::get` to the subject.
  const literal = changedOracle((o) => { for (const x of [o.index.documents[0].occurrences[0], o.missing.sites[0]]) { if ('symbol' in x) x.symbol = 'scip-typescript npm . . `target.ts`/Handler#typeLiteral0:find.'; else x.scip = 'scip-typescript npm . . `target.ts`/Handler#typeLiteral0:find.'; } });
  assert.ok(right(literal), 'a type literal member is confirmed under its alias');
  assert.ok(!right(literal, wrongChain), 'the alias must still match');
  // #208: a call to a function-local definition. SCIP numbers locals per document, so the definition's line and the
  // called name pick the subject node; same-named locals elsewhere (issue-2944, issue-2949) must not be confirmed.
  const nested = clone(snapshot); nested.nodes.push({ id: 'l1', kind: 'function', file: 'caller.ts', name: 'inner', qname: 'one::inner', start: 4, end: 4 },
    { id: 'l2', kind: 'function', file: 'caller.ts', name: 'inner', qname: 'two::inner', start: 8, end: 8 });
  const localOracle = changedOracle((o) => { o.index.documents.push({ relative_path: 'caller.ts', occurrences: [{ symbol: 'local 3', symbol_roles: 1, range: [3, 11, 16] }] },
    { relative_path: 'other.ts', occurrences: [{ symbol: 'local 3', symbol_roles: 1, range: [7, 11, 16] }] });
    o.missing.sites = [{ site: 'caller.ts:5', name: 'inner', key: 'missing|unresolved-ref|ts|local', scip: 'caller.ts#local 3' }]; });
  // caller.ts line 4 defines the local `inner` at columns 11-16.
  const texts: Record<string, string> = { 'caller.ts': '\n\n\n  function inner() {}\n', 'other.ts': '\n\n\n\n\n\n\n  function inner() {}\n' };
  const rightIn = (o: Oracle, exp: Expectation, snap: Snapshot, t = texts) => confirmRight(snap, exp, o, (f) => t[f]).ok;
  const toLocal = (to: string, line?: number) => { const e = clone(expect); e.right[0] = { ...e.right[0], to, ...(line ? { toLine: line } : {}) }; return e; };
  assert.ok(rightIn(localOracle, toLocal('caller.ts:one::inner'), nested), 'the local defined on that line');
  assert.ok(rightIn(localOracle, toLocal('caller.ts:one::inner', 4), nested));
  assert.ok(!rightIn(localOracle, toLocal('caller.ts:one::inner', 8), nested), 'toLine still counts');
  assert.ok(!rightIn(localOracle, toLocal('caller.ts:two::inner'), nested), 'a same-named local on another line');
  assert.ok(!rightIn(localOracle, toLocal('target.ts:Handler::find'), nested), 'a local never confirms another definition');
  const elsewhere = clone(nested); elsewhere.nodes.push({ id: 'l4', kind: 'function', file: 'other.ts', name: 'inner', qname: 'four::inner', start: 8, end: 8 });
  assert.ok(!rightIn(localOracle, toLocal('other.ts:four::inner'), elsewhere), 'local numbers are per document');
  const renamed = clone(localOracle); renamed.missing.sites[0].name = 'other'; assert.ok(!rightIn(renamed, toLocal('caller.ts:one::inner'), nested), 'the called name must be the target\'s');
  const twoOnLine = clone(nested); twoOnLine.nodes.push({ id: 'l3', kind: 'function', file: 'caller.ts', name: 'inner', qname: 'three::inner', start: 4, end: 4 });
  assert.ok(!rightIn(localOracle, toLocal('caller.ts:one::inner'), twoOnLine), 'two same-named locals on one line are ambiguous');
  for (const start of [3, 5]) { const near = clone(nested); near.nodes.find((n) => n.id === 'l1').start = start; assert.ok(!rightIn(localOracle, toLocal('caller.ts:one::inner'), near), 'the node must start on the definition line'); }
  // The local must be what the line declares, not a parameter or inner variable that shares the function's name:
  // `function cb(cb) { cb(); }`, or `const cb =\n  (cb) => cb()`, whose subject node starts on the second line.
  const line4 = (text: string) => { const o = clone(localOracle); const at = /^  (const|let|var) inner/.test(text) ? text.indexOf('inner') : text.lastIndexOf('inner');
    o.index.documents[1].occurrences[0].range = [3, at, at + 5]; return rightIn(o, toLocal('caller.ts:one::inner'), nested, { 'caller.ts': `\n\n\n${text}\n` }); };
  // Only a function declaration, or a const that is directly an arrow function: any other variable's value need not be
  // the function the subject has on that line (`const run = wrap(function run() {})`).
  for (const text of ['  function inner() {}', 'async function* inner() {}', '  function *inner() {}', '  function*inner() {}', '    def inner():', '    async def inner():', "  function inner() { return '\u00e9'; }",
    '  const inner = () => 1;', '  const inner = async (a, b) => {', '  const inner = (j: number): number => j + 2;', '  const inner = x => x;', '  const inner=async x=>x;']) assert.ok(line4(text), text);
  for (const text of ['  function inner(inner) {}', '  (inner) => {', '  function inner(a, { inner }) {}', '  (x) => { const inner = x; inner(); }', '  function other(inner) {}', '  return inner', '  functioninner() {}',
    '  const inner', '  let inner = () => 1;', '  var inner = () => 1;', '  const inner = wrap(() => 1);', '  const inner = (function inner() {})();', '  const inner = (0, f) || (() => 1);', '  const inner = function inner() {}.bind(x);', '  const inner = [() => 1];', '  const inner = wrap(f = () => 1);', '  x; const inner = () => 1;', '  const f = function inner() {}', '  x; function inner() {}']) assert.ok(!line4(text), text);
  // In a JavaScript file a nested `function inner` can be bound again (`var inner = ...`, `inner = ...`) and the index
  // names only the function at the call. TypeScript refuses both (TS2300, TS2630). A const cannot be rebound.
  for (const ext of ['js', 'jsx', 'cjs', 'mjs', 'JS', 'xsjs', 'xsjslib']) {
    const as = <T>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll('caller.ts', `caller.${ext}`));
    const confirms = (text: string, col: number) => { const o = as(localOracle); o.index.documents[1].occurrences[0].range = [3, col, col + 5];
      return rightIn(o, as(toLocal('caller.ts:one::inner')), as(nested), { [`caller.${ext}`]: `\n\n\n${text}\n` }); };
    assert.ok(!confirms('  function inner() {}', 11), `a function in a .${ext} file can be rebound`);
    assert.ok(confirms('  const inner = () => 1;', 8), `a const arrow in a .${ext} file cannot`);
  }
  // Declared twice in JavaScript: the compiler names both symbols at the call, and the last one runs.
  const both = clone(localOracle); both.index.documents[1].occurrences.push({ symbol: 'local 4', symbol_roles: 1, range: [5, 11, 16] }, { symbol: 'local 3', range: [4, 2, 7] });
  assert.ok(rightIn(both, toLocal('caller.ts:one::inner'), nested), 'another local nearby does not matter');
  both.index.documents[1].occurrences.push({ symbol: 'local 4', range: [4, 2, 7] });
  assert.ok(!rightIn(both, toLocal('caller.ts:one::inner'), nested), 'two symbols at one reference are ambiguous');
  const twice = clone(localOracle); twice.index.documents[1].occurrences.push({ symbol: 'local 3', symbol_roles: 1, range: [5, 11, 16] });
  assert.ok(!rightIn(twice, toLocal('caller.ts:one::inner'), nested), 'a local declared twice: the last one runs');
  assert.ok(!rightIn(localOracle, toLocal('caller.ts:one::inner'), nested, { 'caller.ts': '\n\n\n  function other() {}\n' }), 'the declared name must be the called name');
  const unlike = clone(nested); Object.assign(unlike.nodes.find((n) => n.id === 'l1'), { name: 'foo', qname: 'one::foo' });
  assert.ok(!rightIn(localOracle, toLocal('caller.ts:one::foo'), unlike), 'the subject node must have the called name');
  assert.ok(!right(localOracle, toLocal('caller.ts:one::inner'), nested), 'no source, no confirmation');
  // A different subject start is not evidence on its own, especially when either side can miss a definition (#276 review F2).
  const later = clone(snapshot); Object.assign(later.nodes.find((n) => n.id === 'right'), { start: 10, end: 10 });
  const at10 = clone(expect); at10.right[0].toLine = 10; assert.ok(!right(oracle, at10, later), 'a split declaration requires source evidence');
  // A2: the oracle sees call sites only; other kinds cannot be confirmed, so the check errors.
  for (const kind of ['imports', 'references']) {
    const other = clone(expect); other.right[0].kind = kind;
    const r = check({ oracle: () => { throw new Error('oracle must not run for an uncheckable kind'); } }, other);
    assert.equal(r.exitCode, 2, `${kind} right edge is not checkable`); assert.match(r.conditions.oracle.detail, /calls\/instantiates/, 'refused before the oracle runs');
  }
  const instantiates = clone(expect); instantiates.right[0].kind = 'instantiates'; assert.ok(right(oracle, instantiates));
  const noRight = { ...expect, right: [] }; const before = runs;
  assert.equal(check({ oracle: () => { throw new Error('must skip'); } }, noRight).exitCode, 0);
  assert.equal(runs, before);
  assert.match(check({}, noRight).conditions.oracle.detail, /skipped/);
  for (const lane of ['subject', 'oracle', 'compile']) {
    const r = check({ [lane]: () => { throw new Error('tool unavailable'); } });
    assert.equal(r.exitCode, 2, 'execution errors differ from uninteresting candidates'); assert.ok(r.conditions[lane].error);
  }
  // The measured symbols from one real fixture per language. The shared descriptor grammar
  // yields the same chains; the SCIP definition document handles Go's package namespace.
  for (const [symbol, chain] of [
    [sym, 'Handler::find'],
    ['scip-python python repo 0 base/GenericCRUDService#delete().', 'GenericCRUDService::delete'],
    ['scip-go gomod example.com/p bf1de1fc45a4 `example.com/p`/Route#Host().', 'Route::Host'],
    ['scip-typescript npm . . `a.ts`/`a.b`#`x``y`().', 'a.b::x`y'],
    ['scip-typescript npm . . `a.ts`/C#typeLiteral0:a.typeLiteral12:get.', 'C::a::get'],
    ['scip-typescript npm . . `a.ts`/typeLiteral0#get().', 'typeLiteral0::get'], // a class of that name
    ['scip-typescript npm . . `a.ts`/C#typeLiteral:get.', 'C::typeLiteral::get'], // numbered only
    // Only a type alias's own literal: a member of a function's return type, or of a variable's or property's type, is
    // not a definition nested in it, which the subject would name the same (#276 review, F1).
    ['scip-typescript npm . . `a.ts`/make().typeLiteral0:k().', 'make::typeLiteral0::k'],
    ['scip-typescript npm . . `a.ts`/C#make().typeLiteral0:k().', 'C::make::typeLiteral0::k'],
    ['scip-typescript npm . . `a.ts`/x.typeLiteral0:k().', 'x::typeLiteral0::k'],
    ['scip-typescript npm . . `a.ts`/C#p.typeLiteral0:k().', 'C::p::typeLiteral0::k'],
    ['scip-typescript npm . . `a.ts`/C#typeLiteral0:make().typeLiteral1:k().', 'C::make::typeLiteral1::k'],
    ['scip-python python repo 0 a/C#typeLiteral0:get.', 'C::typeLiteral0::get'], // scip-typescript's descriptor only
  ]) assert.equal(symbolChain(symbol), chain);
  for (const symbol of ['local 0', 'garbage', 'scip-go gomod p v p/Bad[', 'scip-typescript npm . . `unclosed']) assert.equal(symbolChain(symbol), null);
  for (const args of [[], ['--check', dir, answers, 'jvm'], ['--check', dir, answers, 'ts', '--wat'], ['--check', dir, answers, 'ts', '--json'], ['--check', dir, answers, 'ts', '--build', build, '--build', build]]) {
    assert.throws(() => parseArgs(args)); assert.equal(main(args, runners, () => {}), 2);
  }
  const json = path.join(root, 'result.json'); const lines: string[] = [];
  assert.equal(main(['--check', dir, answers, 'ts', '--build', build, '--json', json], runners, (s) => lines.push(s)), 0);
  const result = JSON.parse(fs.readFileSync(json, 'utf8')); assert.equal(result.exitCode, 0); assert.ok(result.ms >= 0);
  assert.equal(lines.length, 3); assert.ok(lines.every((s) => s.includes(': ok')));
  fs.writeFileSync(answers, '{}'); assert.equal(main(['--check', dir, answers, 'ts', '--build', build], runners, () => {}), 2);
  assert.ok(!fs.existsSync(path.join(dir, 'compiler-output')), 'original candidate is unchanged');
  const env = oracleEnv(root, build);
  for (const key of ['ORACLE_DISABLE', 'ORACLE_MODE', 'ORACLE_LANG', 'ORACLE_SNAPSHOT', 'ORACLE_REDACT', 'CGQA_BUILD', 'CGQA_SUBJECT', 'ORACLE_SUBJECT_FAILED', 'ORACLE_EXCLUDE', 'ORACLE_STEP']) assert.ok(!(key in env));
  assert.equal(env.CODEGRAPH_BUILD, build); assert.equal(env.ORACLE_SCIP_CACHE, path.join(root, 'scip'));
  fs.chmodSync(build, 0o755); assert.equal(executable('codegraph.js', root), build);
  assert.throws(() => executable('missing-compiler', root), /not found on PATH/);
  const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, 'shrink.ts'), '--check', dir, answers, 'jvm'], { encoding: 'utf8' });
  assert.equal(cli.status, 2); assert.match(cli.stdout, /usage:/);
  const refusal = withBackend('none', () => check({ compile: realRunners.compile }));
  assert.equal(refusal.exitCode, 2);
  assert.match(refusal.conditions.compile.detail, /refusing to run without isolation/);
  // the runner's own failure before the compiler starts is no verdict on the candidate either
  if (process.getuid?.() !== 0) {
    const bin = path.join(root, 'stub-unshare'); fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'unshare'), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
    const was = process.env.PATH; process.env.PATH = `${bin}:${was}`;
    const unwritable: Runners['compile'] = (...a) => { const mask = process.umask(0o222); try { return realRunners.compile(...a); } finally { process.umask(mask); } };
    try {
      const r = withBackend('unshare', () => check({ compile: unwritable }));
      assert.match(r.conditions.compile.detail, /cannot write/); assert.equal(r.exitCode, 2);
    } finally { process.env.PATH = was; }
  }
  let cacheTree: string;
  const cleaned = check({ oracle(_copy, _lang, _build, work) {
    cacheTree = work;
    const pkg = path.join(work, 'gomod', 'cache', 'package');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'main.go'), 'package main');
    fs.chmodSync(pkg, 0o555);
    return clone(oracle);
  } });
  assert.equal(cleaned.exitCode, 0);
  assert.ok(!fs.existsSync(cacheTree), 'the read-only module cache is removed');
  const relay = sandbox.runBounded(['sh', '-c', 'trap "exit 0" TERM; sleep 30 & wait'], {
    cwd: root, env: { PATH: originalPath }, timeoutMs: 200,
  });
  assert.equal(relay.timedOut, true);
  assert.equal(relay.status, null);

  // Hosted CI can lack all isolation backends. Stand in only for the namespace boundary when
  // needed to run the trusted snippets through the actual compilers. The refusal above stays real.
  const actualBackend = sandbox.backend();
  if (spawnSync('unshare', ['-rn', 'true'], { timeout: sandbox.PROBE_MS, killSignal: 'SIGKILL' }).status !== 0) {
    const bin = path.join(root, 'fake-unshare'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'unshare'), '#!/bin/sh\n[ "$1" = -rn ] || exit 125\nshift\nexec "$@"\n', { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
  }
  process.env.GRAPH_ASSAY_ISOLATION = actualBackend === 'none' ? 'unshare' : actualBackend;
  sandbox.resetBackend();
  // Exercise the actual pinned compiler, still with stand-in subject/oracle runners: no
  // indexers or tool builds. A candidate's tsconfig must not hide invalid source from the gate.
  const cases = [
    { name: 'files', config: { compilerOptions: { types: [] }, files: ['caller.ts'] }, bad: 'bad.ts', code: 1 },
    { name: 'include-exclude', config: { compilerOptions: { types: [] }, include: ['caller.ts'], exclude: ['nested'] }, bad: 'nested/bad.cts', code: 1 },
    { name: 'nocheck', config: { extends: './base.json' }, base: { compilerOptions: { noCheck: true, types: [] } }, bad: 'bad.ts', code: 1 },
    { name: 'configured-js', config: { compilerOptions: { allowJs: true, checkJs: true, types: [] }, files: ['caller.ts'] }, bad: 'bad.js', code: 1 },
    { name: 'project-options', config: { extends: './base.json', files: ['caller.ts'] }, base: { compilerOptions: { target: 'ES2022', types: [] } }, good: 'nested/good.mts', code: 0 },
  ];
  const failures: string[] = [];
  for (const c of cases) {
    const input = path.join(root, c.name); fs.mkdirSync(input);
    fs.writeFileSync(path.join(input, 'caller.ts'), 'export const caller = 1;\n');
    fs.writeFileSync(path.join(input, 'tsconfig.json'), JSON.stringify(c.config));
    if (c.base) fs.writeFileSync(path.join(input, 'base.json'), JSON.stringify(c.base));
    const extra = c.bad ?? c.good;
    fs.mkdirSync(path.dirname(path.join(input, extra)), { recursive: true });
    fs.writeFileSync(path.join(input, extra), c.bad ? c.bad.endsWith('.js')
      ? "/** @type {number} */ const bad = 'not a number';\n" : "const bad: number = 'not a number';\n" : 'export const good = 1n;\n');
    const checked = checkCandidate(input, expect, 'ts', build, { ...runners, compile: realRunners.compile });
    if (checked.exitCode !== c.code || (c.bad && !checked.conditions.compile.detail.includes('TS2322')))
      failures.push(`${c.name}: expected exit ${c.code}, got ${checked.exitCode}: ${checked.conditions.compile.detail}`);
  }
  assert.deepEqual(failures, [], 'candidate configuration cannot suppress TypeScript validity checking');
  // #208 A8: a candidate's own declaration files are checked even when its config sets skipLibCheck.
  const dtsCases: { name: string; files: Record<string, string>; code: number; detail?: RegExp }[] = [
    // skipLibCheck stays as configured when the candidate has no .d.ts of its own (#209 L1).
    { name: 'ts-config-project-types', files: {
      'tsconfig.json': '{"compilerOptions":{"types":["some-types"]}}',
      'caller.ts': 'export const caller = onlyInPackage;\n',
      'node_modules.fixture/@types/some-types/index.d.ts': 'declare const onlyInPackage: number;\n',
    }, code: 0 },
    { name: 'tsx-without-config', files: { 'caller.tsx': 'export const caller = () => <div />;\n' }, code: 0 },
    { name: 'tsx-without-config-type-error', files: { 'caller.tsx': 'export const caller = () => <div>{undefinedName}</div>;\n' }, code: 1, detail: /undefinedName/ },
    { name: 'skiplibcheck-dependency', files: { 'caller.ts': 'import { y } from "lib";\nexport const caller = y;\n', 'tsconfig.json': '{"compilerOptions":{"skipLibCheck":true,"types":[]}}',
      'node_modules.fixture/lib/package.json': '{"name":"lib","types":"index.d.ts"}', 'node_modules.fixture/lib/index.d.ts': 'export declare const y: number;\ndeclare const x: Missing;\n' }, code: 0 },
    { name: 'dts-skiplibcheck', files: { 'caller.ts': 'export const caller = 1;\n', 'tsconfig.json': '{"compilerOptions":{"skipLibCheck":true,"types":[]}}', 'bad.d.ts': 'declare const x: DoesNotExist;\n' }, code: 1, detail: /DoesNotExist/ },
    // An arbitrary-extension declaration file is the candidate's own too (#209 D3).
    { name: 'dts-arbitrary-extension', files: { 'caller.ts': 'export const caller = 1;\n', 'tsconfig.json': '{"compilerOptions":{"skipLibCheck":true,"allowArbitraryExtensions":true,"types":[]}}',
      'x.d.css.ts': 'declare const a: DoesNotExist;\nexport default a;\n' }, code: 1, detail: /DoesNotExist/ },
  ];
  const dtsFailures: string[] = [];
  for (const c of dtsCases) {
    const input = path.join(root, c.name); fs.mkdirSync(input);
    for (const [f, text] of Object.entries(c.files)) { fs.mkdirSync(path.dirname(path.join(input, f)), { recursive: true }); fs.writeFileSync(path.join(input, f), text); }
    const checked = checkCandidate(input, expect, 'ts', build, { ...runners, subject: () => clone(snapshot), compile: realRunners.compile });
    if (checked.exitCode !== c.code || (c.detail && !c.detail.test(checked.conditions.compile.detail)))
      dtsFailures.push(`${c.name}: expected exit ${c.code}, got ${checked.exitCode}: ${checked.conditions.compile.detail}`);
  }
  assert.deepEqual(dtsFailures, [], 'own declaration files are checked');
  const writeTs = (name: string, source: string, files: Record<string, string> = {}) => {
    const input = path.join(root, name); fs.mkdirSync(input);
    for (const [file, text] of Object.entries({ 'caller.ts': source, ...files })) fs.writeFileSync(path.join(input, file), text);
    return input;
  };
  const bareImport = 'import { dependency } from "missing-dependency";\n';
  const tsInput = writeTs('ts-baseline', `// unused\n${bareImport}export const caller = dependency;\n`);
  const tsRunners = { ...runners, compile: realRunners.compile };
  const tsBaseline = compileBaseline(tsInput, 'ts', tsRunners);
  assert.equal(tsBaseline.length, 1);
  const movedImport = writeTs('ts-moved-import', `${bareImport}export const caller = dependency;\n`);
  assert.equal(checkCandidate(movedImport, expect, 'ts', build, tsRunners).exitCode, 1, 'strict check requires dependencies');
  assert.equal(checkCandidate(movedImport, expect, 'ts', build, tsRunners, { tsBaseline }).exitCode, 0, 'the same import can move by deletion');
  for (const [label, source] of [
    ['type-error', `${bareImport}export const caller: number = "bad";\n`],
    ['syntax-error', `${bareImport}export const caller = ;\n`],
    ['local-import', `${bareImport}import { gone } from "./gone";\nexport const caller = dependency;\n`],
    ['new-package', `${bareImport}import { other } from "new-dependency";\nexport const caller = [dependency, other];\n`],
    ['changed-import', `${bareImport.replace('dependency }', 'other }')}export const caller = other;\n`],
  ]) {
    const input = writeTs(`ts-new-${label}`, source);
    assert.equal(checkCandidate(input, expect, 'ts', build, tsRunners, { tsBaseline }).exitCode, 1, label);
  }
  const tsExpect = path.join(root, 'ts-expect.json'); fs.writeFileSync(tsExpect, JSON.stringify(expect));
  const tsOutput: string[] = [];
  assert.equal(main(['--check', movedImport, tsExpect, 'ts', '--build', build, '--against', tsInput], tsRunners, (line) => tsOutput.push(line)), 0, tsOutput.join('\n'));

  const typeImport = writeTs('ts-dynamic-type-import', 'export type Caller =\n  import("missing-dependency"\n  ).T;\n');
  assert.throws(() => compileBaseline(typeImport, 'ts', tsRunners), /TS2307/, 'multiline type imports can change resolution mode when lines are deleted');

  const sideEffect = writeTs('ts-side-effect-import', 'import "missing-dependency";\nexport const caller = 1;\n');
  const sideEffectBase = compileBaseline(sideEffect, 'ts', tsRunners);
  assert.equal(sideEffectBase.length, 1);
  assert.equal(checkCandidate(sideEffect, expect, 'ts', build, tsRunners, { tsBaseline: sideEffectBase }).exitCode, 0);

  const jsx = { 'entry.tsx': 'export const P = () => <panel mode="on" />;\n' };
  const typedJsx = writeTs('ts-local-jsx', 'export const caller = 1;\n', {
    ...jsx, 'local-jsx.d.ts': 'declare namespace JSX { interface IntrinsicElements { panel: { mode: "on" } } }\n',
  });
  const untypedJsx = writeTs('ts-deleted-jsx-types', 'export const caller = 1;\n', jsx);
  const jsxBase = compileBaseline(typedJsx, 'ts', tsRunners);
  assert.deepEqual(jsxBase, []);
  assert.equal(checkCandidate(untypedJsx, expect, 'ts', build, tsRunners, { tsBaseline: jsxBase }).exitCode, 1, 'a candidate cannot lose fixture-local JSX types');
  const untypedJsxBase = compileBaseline(untypedJsx, 'ts', tsRunners);
  assert.equal(checkCandidate(untypedJsx, expect, 'ts', build, tsRunners, { tsBaseline: untypedJsxBase }).exitCode, 0);
  const repeatedTag = '  export const V = () => <panel />;\n';
  const jsxTypes = '  namespace React { export namespace JSX { export interface IntrinsicElements { panel: {} } } }\n';
  const mixed = writeTs('ts-mixed-jsx-scopes', 'export const caller = 1;\n', {
    'entry.tsx': `namespace A {\n${repeatedTag}}\nnamespace B {\n${jsxTypes}${repeatedTag}}\n`,
  });
  const mixedBaseline = compileBaseline(mixed, 'ts', tsRunners);
  assert.equal(mixedBaseline.length, 1);
  assert.equal(checkCandidate(mixed, expect, 'ts', build, tsRunners, { tsBaseline: mixedBaseline }).exitCode, 0);
  const swapped = writeTs('ts-swapped-jsx-diagnostics', 'export const caller = 1;\n', {
    'entry.tsx': `namespace A {\n}\nnamespace B {\n${repeatedTag}}\n`,
  });
  assert.equal(checkCandidate(swapped, expect, 'ts', build, tsRunners, { tsBaseline: mixedBaseline }).exitCode, 1,
    'an identical JSX line in a different scope cannot inherit a removed baseline diagnostic');



  // #208 A8 (b): every JS file must parse, whatever the config says. One pinned parser (acorn with
  // acorn-jsx) for all of them: .mjs as a module, .cjs as CommonJS, .js/.jsx as either.
  const badJs = 'function (( {{{\n';
  const scriptCases: { name: string; files: Record<string, string>; code: number; detail?: RegExp }[] = [
    { name: 'js-syntax-no-config', files: { 'caller.ts': 'export const caller = 1;\n', 'bad.js': badJs }, code: 1, detail: /bad\.js/ },
    { name: 'js-syntax-config-without-allowjs', files: { 'caller.ts': 'export const caller = 1;\n', 'tsconfig.json': '{"compilerOptions":{"types":[]}}', 'lib/bad.mjs': badJs }, code: 1, detail: /bad\.mjs/ },
    { name: 'js-early-error', files: { 'caller.ts': 'export const caller = 1;\n', 'a.js': 'const x;\n' }, code: 1, detail: /a\.js/ },
    { name: 'js-redeclare', files: { 'a.mjs': 'let a = 1; let a = 2;\n' }, code: 1, detail: /a\.mjs/ },
    { name: 'cjs-esm-syntax', files: { 'a.cjs': 'import x from "y";\nmodule.exports = x;\n' }, code: 1, detail: /a\.cjs/ },
    { name: 'js-only-valid', files: { 'a.js': 'export function f() { return 1; }\n', 'b.jsx': 'export const C = () => <div>{1}</div>;\n', 'c.cjs': 'module.exports = { g: () => 2 };\n' }, code: 0 },
    { name: 'js-only-invalid', files: { 'a.js': badJs }, code: 1, detail: /a\.js/ },
    { name: 'js-only-config-without-allowjs', files: { 'tsconfig.json': '{"compilerOptions":{"types":[]}}', 'a.js': 'export const f = 1;\n' }, code: 0 },
    { name: 'js-only-config-invalid', files: { 'tsconfig.json': '{"compilerOptions":{"types":[]}}', 'a.js': 'const x;\n' }, code: 1, detail: /a\.js/ },
    { name: 'js-types-unchecked', files: { 'caller.ts': 'export const caller = 1;\n', 'ok.js': "/** @type {number} */ const x = 'a';\nimport { y } from './missing.js';\n" }, code: 0 },
    // Valid code a TypeScript syntax pass or a single module format rejected (#209 review S1-S3).
    { name: 'js-ts-check-import', files: { 'caller.ts': 'export const caller = 1;\n', 'c.js': '// @ts-check\nimport { z } from "pkg";\nexport const w = z;\n' }, code: 0 },
    { name: 'js-legacy-octal', files: { 'caller.ts': 'export const caller = 1;\n', 'legacy.js': 'var a = 010;\nvar s = "\\08";\n', 'html.js': '<!-- legacy\nvar b = 1;\n' }, code: 0 },
    { name: 'js-esm-under-commonjs', files: { 'caller.ts': 'export const caller = 1;\n', 'package.json': '{"type":"commonjs"}', 'src/e.js': 'import { x } from "./m.js";\nexport const y = x;\n', 'src/m.js': 'export const x = 1;\n' }, code: 0 },
    { name: 'js-cjs-return', files: { 'a.js': 'if (!module) return;\nmodule.exports = 1;\n' }, code: 0 },
    // JSX in .js and .jsx: valid JSX passes; a JSX syntax error rejects.
    { name: 'jsx-in-js-valid', files: { 'App.js': 'export const App = () => <div className="a">{1}</div>;\n' }, code: 0 },
    { name: 'jsx-syntax-error', files: { 'App.jsx': 'export const App = () => <div>;\n' }, code: 1, detail: /App\.jsx/ },
    // Plan review P1, P2, P5: ESM .js with no package type, early errors beside JSX, a JS-only allowJs project.
    { name: 'esm-no-type-garbage', files: { 'caller.ts': 'export const caller = 1;\n', 'a.js': 'export const a = 1;\nfunction (( {{{\n' }, code: 1, detail: /a\.js/ },
    { name: 'esm-no-type-early-error', files: { 'a.js': 'import { y } from "./b.js";\nconst x;\n', 'b.js': 'export const y = 1;\n' }, code: 1, detail: /a\.js/ },
    { name: 'jsx-early-error', files: { 'App.jsx': 'export const App = () => <div/>;\nconst x;\n' }, code: 1, detail: /App\.jsx/ },
    { name: 'jsx-grammar-error', files: { 'App.js': 'export const App = () => <div/>;\nconst o = { get x(a) { return a; } };\n' }, code: 1, detail: /App\.js/ },
    { name: 'jsx-legacy-octal', files: { 'App.jsx': 'var a = 010;\nvar C = <div/>;\n' }, code: 0 },
    { name: 'js-only-checkjs-project', files: { 'tsconfig.json': '{"compilerOptions":{"allowJs":true,"checkJs":true,"types":[]}}', 'a.js': "/** @type {number} */ const x = 'a';\nexport { x };\n" }, code: 1, detail: /TS2322/ },
    // PR #212 review: CommonJS wrapper names, extensions codegraph indexes, nested install seeds, tsc options.
    { name: 'cjs-wrapper-redeclare', files: { 'a.cjs': 'let exports = 1;\nmodule.exports = exports;\n' }, code: 1, detail: /a\.cjs.*exports/ },
    { name: 'cjs-wrapper-class', files: { 'a.cjs': 'class module {}\n' }, code: 1, detail: /a\.cjs/ },
    { name: 'js-cjs-only-wrapper-redeclare', files: { 'a.js': 'const { require } = globalThis;\nreturn;\n' }, code: 1, detail: /a\.js/ },
    { name: 'cjs-wrapper-var-ok', files: { 'a.cjs': 'var exports = module.exports;\nfunction require2() {}\nexports.x = 1;\n' }, code: 0 },
    { name: 'esm-wrapper-names-ok', files: { 'a.mjs': 'const require = 1;\nexport { require };\n' }, code: 0 },
    { name: 'js-uppercase-extension', files: { 'caller.ts': 'export const caller = 1;\n', 'b.JS': 'const y;\n' }, code: 1, detail: /b\.JS/ },
    { name: 'js-xsjs-extension', files: { 'caller.ts': 'export const caller = 1;\n', 'lib.xsjslib': 'const y;\n' }, code: 1, detail: /lib\.xsjslib/ },
    { name: 'js-nested-install-seed', files: { 'a.js': 'export const a = 1;\n', 'sub/node_modules.fixture/bad.js': 'const x;\n' }, code: 1, detail: /bad\.js/ },
    { name: 'js-only-config-pretty', files: { 'tsconfig.json': '{"compilerOptions":{"pretty":true,"types":[]}}', 'a.js': 'export const a = 1;\n' }, code: 0 },
    { name: 'js-only-config-files', files: { 'tsconfig.json': '{"compilerOptions":{"types":[]},"files":["a.js"]}', 'a.js': 'export const f = 1;\n' }, code: 0 },
    { name: 'js-only-config-error', files: { 'tsconfig.json': '{"compilerOptions":{"bogus":1}}', 'a.js': 'export const a = 1;\n' }, code: 1, detail: /bogus/ },
    { name: 'jsx-in-js-syntax-error', files: { 'caller.ts': 'export const caller = 1;\n', 'App.js': 'export const App = () => <div>{1}</div>;\nfunction (( {{{\n' }, code: 1, detail: /App\.js/ },
  ];
  const scriptFailures: string[] = [];
  for (const c of scriptCases) {
    const input = path.join(root, c.name); fs.mkdirSync(input);
    for (const [f, text] of Object.entries(c.files)) { fs.mkdirSync(path.dirname(path.join(input, f)), { recursive: true }); fs.writeFileSync(path.join(input, f), text); }
    const checked = checkCandidate(input, expect, 'ts', build, { ...runners, subject: () => clone(snapshot), compile: realRunners.compile });
    if (checked.exitCode !== c.code || (c.detail && !c.detail.test(checked.conditions.compile.detail)))
      scriptFailures.push(`${c.name}: expected exit ${c.code}, got ${checked.exitCode}: ${checked.conditions.compile.detail.slice(0, 160)}`);
  }
  assert.deepEqual(scriptFailures, [], 'every JS file parses');
  // A3: Go test files and build-tag-excluded files are part of the fixture, so they must be valid too.
  let goOk = true; try { executable('go'); } catch { goOk = false; }
  if (goOk) {
    const goCases: { name: string; files: Record<string, string>; code: number; noRoot?: boolean; detail?: RegExp }[] = [
      { name: 'go-module-unavailable-offline', files: {
        'go.mod': 'module example.com/p\n\ngo 1.21\nrequire example.com/offline-dep v1.0.0\n',
        'go.sum': 'example.com/offline-dep v1.0.0 h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\nexample.com/offline-dep v1.0.0/go.mod h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n',
        'p.go': 'package p\nimport _ "example.com/offline-dep/pkg"\n',
      }, code: 2, detail: /modules unavailable offline/ },
      { name: 'go-valid', files: { 'p_test.go': 'package p\n\nimport "testing"\n\nfunc TestX(t *testing.T) { _ = F() }\n' }, code: 0 },
      { name: 'go-test-file', files: { 'zz_test.go': 'package p\n\nimport "testing"\n\nfunc TestX(t *testing.T) { var x int = "s"; _ = x }\n' }, code: 1 },
      { name: 'go-xtest-file', files: { 'zz_test.go': 'package p_test\n\nimport "testing"\n\nfunc TestX(t *testing.T) { undefinedFn() }\n' }, code: 1 },
      { name: 'go-tag-excluded', files: { 'other.go': '//go:build ignore_me\n\npackage p\n\nfunc G( {\n' }, code: 1 },
      // Broken Go the go tool never compiles (an _x/ directory imported only from a tag-excluded file) still rejects.
      { name: 'go-ignored-dir-import', files: { 'other.go': '//go:build ignore_me\n\npackage p\n\nimport _ "example.com/p/_x"\n', '_x/x.go': 'package x\n\nfunc G( {\n' }, code: 1 },
      { name: 'go-nested-package', files: { 'sub/s.go': 'package sub\n\nfunc S( {\n' }, code: 1 },
      // #208 R3: ./... stops at a nested module, so each module is built on its own.
      { name: 'go-nested-module-type-error', files: { 'sub/go.mod': 'module example.com/sub\n\ngo 1.21\n', 'sub/s.go': 'package sub\n\nvar x int = "s"\n' }, code: 1 },
      { name: 'go-nested-module-test-error', files: { 'sub/go.mod': 'module example.com/sub\n\ngo 1.21\n', 'sub/s.go': 'package sub\n', 'sub/s_test.go': 'package sub\n\nimport "testing"\n\nfunc TestS(t *testing.T) { undefinedFn() }\n' }, code: 1 },
      // #209 G1: a module with no buildable package is valid.
      { name: 'go-nested-module-no-packages', files: { 'docs/go.mod': 'module example.com/docs\n\ngo 1.21\n', 'tagged/go.mod': 'module example.com/tagged\n\ngo 1.21\n', 'tagged/t.go': '//go:build ignore\n\npackage tagged\n' }, code: 0 },
      // #209 D1: root files outside any module are never left to gofmt alone. The root is built and
      // fails as no module: skipping it let this type error through, so the detail pins the root build.
      { name: 'go-no-root-module-root-error', detail: /^compiler exited 1: .*does not contain main module/s, noRoot: true, files: { 'root.go': 'package main\n\nfunc main2() { var x int = "s"; _ = x }\n', 'sub/go.mod': 'module example.com/sub\n\ngo 1.21\n', 'sub/s.go': 'package sub\n\nfunc S() int { return 2 }\n' }, code: 1 },
      { name: 'go-nested-module-valid', files: { 'sub/go.mod': 'module example.com/sub\n\ngo 1.21\n', 'sub/s.go': 'package sub\n\nfunc S() int { return 2 }\n' }, code: 0 },
    ];
    const goFailures: string[] = [];
    for (const c of goCases) {
      const input = path.join(root, c.name); fs.mkdirSync(input);
      if (!c.noRoot) {
        fs.writeFileSync(path.join(input, 'go.mod'), 'module example.com/p\n\ngo 1.21\n');
        fs.writeFileSync(path.join(input, 'p.go'), 'package p\n\nfunc F() int { return 1 }\n');
      }
      for (const [f, text] of Object.entries(c.files)) { fs.mkdirSync(path.dirname(path.join(input, f)), { recursive: true }); fs.writeFileSync(path.join(input, f), text); }
      const checked = checkCandidate(input, c.name === 'go-module-unavailable-offline' ? { ...expect, right: [] } : expect, 'go', build, { ...runners, subject: () => clone(snapshot), compile: realRunners.compile });
      if (checked.exitCode !== c.code || (c.detail && !c.detail.test(checked.conditions.compile.detail))) goFailures.push(`${c.name}: expected exit ${c.code}, got ${checked.exitCode}: ${checked.conditions.compile.detail}`);
    }
    assert.deepEqual(goFailures, [], 'Go test and tag-excluded files are checked');
  } else console.log('shrink: go not on PATH, Go compile cases skipped');
  // #221: a Python candidate must compile, and have no name or import problem its input does not
  // have (tools/py-check.py, then pinned pyright). `base`: the input the baseline comes from ('self':
  // the candidate's own files); without one every problem rejects, as `shrink --check` with no --against.
  let hostPy = false; try { hostPy = spawnSync(executable('python3'), ['-c', 'import sys; sys.exit(sys.version_info < (3, 12))']).status === 0; } catch { /* no python3 */ }
  const lib = { 'lib.py': 'def Option(default=None):\n    return default\n' };
  const U = (n: string) => new RegExp(`"${n}" is not defined`);
  const pyCases: { name: string; files: Record<string, string>; code: number; detail?: RegExp; base?: Record<string, string> | 'self' }[] = [
    { name: 'py-valid', files: { ...lib, 'cli.py': 'from typing import Annotated\nfrom lib import Option\ndef annotated(name: Annotated[str, Option()] = "y"):\n    return name\n' }, code: 0 },
    { name: 'py-undefined-annotation', files: { ...lib, 'cli.py': 'from lib import Option\ndef annotated(name: Annotated[str, Option()] = "y"):\n    return name\n' }, code: 1, detail: /cli\.py: \[reportUndefinedVariable\] "Annotated" is not defined/ },
    { name: 'py-undefined-in-body', files: { 'a.py': 'def f():\n    return missing()\n' }, code: 1, detail: U('missing') },
    { name: 'py-class-name-in-method', files: { 'a.py': 'class C:\n    y = 1\n    def m(self):\n        return y\n' }, code: 1, detail: U('y') },
    { name: 'py-string-annotation-undefined', files: { 'a.py': 'def f(x: "Missing") -> int:\n    return 1\n' }, code: 1, detail: U('Missing') },
    { name: 'py-top-function-leak', files: { 'a.py': 'def top():\n    leaked = 1\nprint(leaked)\n' }, code: 1, detail: U('leaked') },
    { name: 'py-top-method', files: { 'a.py': 'class Stack:\n    def __init__(self):\n        self.items = []\n    def top(self, default):\n        return self.items[-1] if self.items else default\n' }, code: 0 },
    { name: 'py-augassign-module', files: { 'a.py': 'hits += 1\n' }, code: 1, detail: /"hits" is (unbound|not defined)/ },
    { name: 'py-augassign-local', files: { 'a.py': 'def f(xs):\n    for x in xs:\n        total += x\n    return total\n' }, code: 1, detail: /"total" is/ },
    { name: 'py-augassign-global', files: { 'a.py': 'def f():\n    global n\n    n += 1\n' }, code: 1, detail: /"n"/ },
    { name: 'py-global-never-assigned', files: { 'a.py': 'def f():\n    global X\n    return X\n' }, code: 1, detail: /"X"/ },
    { name: 'py-del-unbound', files: { 'a.py': 'del zz\n' }, code: 1, detail: /"zz"/ },
    { name: 'py-bindings', files: { 'a.py': 'count = 0\ncount += 1\ndef f(xs):\n    total = 0\n    for x in xs:\n        total += x\n    return total\ndef g():\n    global X\n    X = 1\ndef h():\n    global J\n    import json as J\ndef k():\n    return X, J\nys = [y for x in range(3) if (y := x)]\nprint(y)\n' }, code: 0 },
    { name: 'py-setter-without-getter', files: { 'a.py': 'class C:\n    @x.setter\n    def x(self, v):\n        pass\n' }, code: 1, detail: /"x" is/ },
    { name: 'py-class-scope-annotations', files: { 'a.py': 'class Config:\n    class Mode:\n        pass\n    mode: Mode\n    Alias = int\n    def f(self, a: Alias) -> Alias:\n        return a\nclass C:\n    x = int\n    type A = x\n    def g[T](self, a: x) -> x:\n        return a\n' }, code: 0 },
    { name: 'py-version-guards', files: { 'a.py': 'import sys\nif sys.version_info[0] < 3:\n    text_type = unicode\nif sys.version_info >= (3, 13):\n    E = PythonFinalizationError\ntry:\n    get_ipython\nexcept NameError:\n    pass\nPY2 = sys.version_info[0] == 2\nif PY2:\n    rng = xrange\nt = unicode if sys.version_info < (3,) else str\n' }, base: 'self', code: 0 },
    { name: 'py-deep-expression', files: { 'a.py': `x = ${Array(1500).fill('"a"').join(' + ')}\n` }, base: 'self', code: 0 },
    { name: 'py-deep-expression-strict', files: { 'a.py': `x = ${Array(1500).fill('"a"').join(' + ')}\n` }, code: 1 },
    { name: 'py-implicit-names', files: { 'a.py': 'from os.path import *\nclass C:\n    m = __module__\n    def f(self):\n        return __class__, __name__, __file__, len, join\n' }, code: 0 },
    { name: 'py-cross-file-deleted-def', files: { 'lib.py': 'X = 1\n', 'cli.py': 'from lib import Option\nprint(Option)\n' }, code: 1, detail: /"Option" is unknown import symbol/ },
    { name: 'py-cross-file-relative', files: { 'pkg/__init__.py': '', 'pkg/a.py': 'from .b import gone\n', 'pkg/b.py': 'Y = 1\n' }, code: 1, detail: /"gone" is unknown import symbol/ },
    { name: 'py-cross-file-submodule', files: { 'pkg/__init__.py': '', 'main.py': 'import pkg.missing\n' }, code: 1, detail: /Import "pkg\.missing" could not be resolved/ },
    { name: 'py-cross-file-valid', files: { 'pkg/__init__.py': 'from .core import run\nfrom . import util\n', 'pkg/core.py': 'def run():\n    return 1\n', 'pkg/util.py': 'from .core import run as r\n', 'pkg/sub/__init__.py': '', 'pkg/sub/leaf.py': 'from ..core import run\n', 'src/app/__init__.py': 'V = 1\n', 'main.py': 'from app import V\nfrom pkg.sub.leaf import run\nimport pkg.util\n' }, code: 0 },
    { name: 'py-relative-missing-module', files: { 'pkg/__init__.py': '', 'pkg/a.py': 'from .util import thing\nthing()\n' }, code: 1, detail: /Import "\.util" could not be resolved/ },
    { name: 'py-dotted-missing-module', files: { 'a/__init__.py': '', 'm.py': 'import a.b.c\n' }, code: 1, detail: /Import "a\.b\.c" could not be resolved/ },
    { name: 'py-input-module-deleted', files: { 'a.py': 'from util import thing\nimport helpers\nthing(helpers)\n' }, base: { 'a.py': 'from util import thing\nimport helpers\nthing(helpers)\n', 'util.py': 'def thing(x):\n    return x\n', 'helpers.py': '' }, code: 1, detail: /Import "util" could not be resolved/ },
    { name: 'py-external-module', files: { 'a.py': 'from helpers import fmt\nimport pytest\nfmt(pytest)\n' }, base: 'self', code: 0 },
    { name: 'py-external-module-strict', files: { 'a.py': 'from helpers import fmt\nimport pytest\nfmt(pytest)\n' }, code: 1, detail: /Import "helpers" could not be resolved/ },
    { name: 'py-module-runtime-submodule', files: { 'pkg/__init__.py': '', 'pkg/packages.py': 'import sys\n', 'a.py': 'from pkg.packages.urllib3 import x\n' }, base: 'self', code: 0 },
    { name: 'py-star-stdlib-miss', files: { 'a.py': 'from os.path import *\nprint(compute(), join)\n' }, code: 1, detail: U('compute') },
    { name: 'py-star-candidate-miss', files: { 'pkg/__init__.py': '', 'pkg/models.py': 'X = 1\n_p = 2\n', 'pkg/a.py': 'from .models import *\nprint(X, _p)\n' }, code: 1, detail: U('_p') },
    { name: 'py-star-valid', files: { 'm.py': '__all__ = ["pub"]\npub = 1\n', 'pkg/__init__.py': 'from .core import *\nprint(core.run)\n', 'pkg/core.py': 'def run():\n    pass\n', 'a.py': 'from m import *\ntry:\n    from _codecs import *\nexcept ImportError:\n    pass\nprint(pub, encode)\n' }, base: 'self', code: 0 },
    { name: 'py-global-only-export', files: { 'lib.py': 'def set_n(v):\n    global n\n    n = v\n', 'a.py': 'from lib import n\n' }, code: 1, detail: /cannot import 'n': lib\.py binds it only inside a function/ },
    { name: 'py-read-before-global-function', files: { 'a.py': 'print(X)\ndef f():\n    global X\n    X = 1\n' }, code: 1, detail: /a\.py: 'X' is bound only inside a function/ },
    { name: 'py-setup-function', files: { 'lib.py': 'def _init():\n    global X\n    X = 1\n_init()\nprint(X)\n', 'a.py': 'from lib import X\n' }, base: 'self', code: 0 },
    { name: 'py-nonlocal-leak', files: { 'a.py': 'def outer():\n    count = 0\n    def inc():\n        nonlocal count\n        count += 1\n    return inc\ndef other():\n    return count\n' }, code: 1, detail: U('count') },
    { name: 'py-nonlocal-export', files: { 'lib.py': 'def outer():\n    leaked = 0\n    def inc():\n        nonlocal leaked\n        leaked = 1\n    return inc\n', 'a.py': 'from lib import leaked\n' }, code: 1, detail: /"leaked" is unknown import symbol/ },
    { name: 'py-global-nonlocal-valid', files: { 'lib.py': 'n = None\ndef set_n(v):\n    global n\n    n = v\n', 'a.py': 'from lib import n\ndef get():\n    return _cache\ndef init():\n    global _cache\n    _cache = {}\ndef outer():\n    count = 0\n    def inc():\n        nonlocal count\n        count += 1\n        return count\n    return inc\n' }, code: 0 },
    { name: 'py-python2-name', files: { 'a.py': 'def total(f, xs):\n    return reduce(f, xs)\n' }, code: 1, detail: U('reduce') },
    { name: 'py-python2-name-py3-branch', files: { 'a.py': 'import sys\nif sys.version_info >= (3,):\n    total = reduce(lambda a, b: a + b, [1, 2])\n' }, code: 1, detail: U('reduce') },
    { name: 'py-too-deep', files: { 'a.py': `x = ${'-'.repeat(200000)}1\n` }, code: 1 },
    { name: 'py-class-comprehension', files: { 'a.py': 'class C:\n    n = 2\n    ys = [n for _ in range(2)]\n' }, code: 1, detail: U('n') },
    { name: 'py-class-comprehension-valid', files: { 'a.py': 'm = 1\nclass C:\n    n = 2\n    m = 3\n    ys = [x for x in range(n)]\n    zs = [m + len(x) for x in "ab"]\n' }, code: 0 },
    { name: 'py-guarded-read-outside', files: { 'lib.py': 'X = 1\n', 'a.py': 'try:\n    from lib import helper\nexcept ImportError:\n    pass\nhelper()\n' }, code: 1, detail: /"helper" is unknown import symbol/ },
    { name: 'py-global-del', files: { 'a.py': 'def f():\n    global n\n    del n\n' }, code: 1, detail: /"n"/ },
    { name: 'py-global-comprehension-target', files: { 'a.py': 'def f():\n    global n\n    [n for n in range(3)]\n    return n\n' }, code: 1, detail: /"n"/ },
    { name: 'py-shadowed-py-compile', files: { 'py_compile.py': 'import sys\nsys.exit(0)\n', 'a.py': 'return 1\n' }, code: 1, detail: /'return' outside function/ },
    // round 3
    { name: 'py-own-submodule-deleted', files: { 'pkg/__init__.py': 'from . import models\n', 'main.py': 'import pkg\n' }, base: { 'pkg/__init__.py': 'from . import models\n', 'pkg/models.py': 'X = 1\n', 'main.py': 'import pkg\n' }, code: 1, detail: /cannot import 'models' from its own package/ },
    { name: 'py-own-submodule-absolute', files: { 'pkg/__init__.py': 'from pkg import models\n', 'main.py': 'import pkg\n' }, code: 1, detail: /cannot import 'models' from its own package/ },
    { name: 'py-own-submodule-valid', files: { 'pkg/__init__.py': 'from . import models\nx = 1\nfrom . import x\n', 'pkg/models.py': 'X = 1\n', 'main.py': 'import pkg\n' }, code: 0 },
    { name: 'py-all-undefined', files: { 'a.py': '__all__ = ["gone", "kept"]\nkept = 1\n' }, code: 1, detail: /"gone" is specified in __all__/ },
    { name: 'py-all-conditional', files: { 'a.py': '__all__ = ["a"]\na = 1\ntry:\n    from os import sep\n    __all__ += ["sep"]\nexcept ImportError:\n    pass\nimport sys\nif sys.platform == "linux":\n    __all__.append("b")\n    b = 2\n' }, code: 0 },
    { name: 'py-guarded-import-deleted', files: { 'lib.py': 'try:\n    from fast import helper\nexcept ImportError:\n    helper = None\n', 'a.py': 'from lib import helper\n' }, base: { 'lib.py': 'try:\n    from fast import helper\nexcept ImportError:\n    helper = None\n', 'fast.py': 'def helper():\n    pass\n', 'a.py': 'from lib import helper\n' }, code: 1, detail: /Import "fast" could not be resolved/ },
    { name: 'py-optional-import-flag', files: { 'a.py': 'try:\n    import ujson\n    HAS = True\nexcept ImportError:\n    HAS = False\n' }, base: 'self', code: 0 },
    { name: 'py-version-branch-deleted', files: { 'a.py': 'import sys\nif sys.version_info[0] >= 3:\n    pass\nelse:\n    text_type = unicode\nprint(text_type)\n' }, base: { 'a.py': 'import sys\nif sys.version_info[0] >= 3:\n    text_type = str\nelse:\n    text_type = unicode\nprint(text_type)\n' }, code: 1, detail: /"text_type" is (unbound|not defined)/ },
    { name: 'py-branch-binding-deleted', files: { 'a.py': 'import sys\nif sys.argv:\n    loads = 1\nprint(loads)\n' }, base: { 'a.py': 'import sys\nif sys.argv:\n    loads = 1\nelse:\n    loads = 2\nprint(loads)\n' }, code: 1, detail: /"loads" is possibly unbound/ },
    { name: 'py-stub-and-native-modules', files: { 'pkg/__init__.py': '', 'pkg/_speedups.pyi': 'def f() -> int: ...\n', 'pkg/_c.cpython-312-x86_64-linux-gnu.so': '', 'pkg/a.py': 'from ._speedups import f\nfrom ._c import g\n' }, base: 'self', code: 0 },
    // Round 4: deletions pyright cannot see, caught by py-check.py's deleted-binding rule (--input).
    { name: 'py-type-checking-else', files: { 'a.py': 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from functools import cached_property\n\nclass C:\n    @cached_property\n    def x(self):\n        return 1\n' },
      base: { 'a.py': 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from functools import cached_property\nelse:\n    cached_property = property\n\nclass C:\n    @cached_property\n    def x(self):\n        return 1\n' }, code: 1, detail: /'cached_property' is still read but a binding of it in the module was deleted/ },
    { name: 'py-module-getattr', files: { 'pkg/__init__.py': 'def __getattr__(name):\n    raise AttributeError(name)\n', 'pkg/core.py': 'def run():\n    return 1\n', 'main.py': 'from pkg import run\nprint(run())\n' },
      base: { 'pkg/__init__.py': 'from .core import run\n\ndef __getattr__(name):\n    raise AttributeError(name)\n', 'pkg/core.py': 'def run():\n    return 1\n', 'main.py': 'from pkg import run\nprint(run())\n' }, code: 1, detail: /'run' is still imported from 'pkg'/ },
    { name: 'py-class-getattr', files: { 'a.py': 'class C:\n    def __getattr__(self, n):\n        raise AttributeError(n)\nprint(C().y)\n' },
      base: { 'a.py': 'class C:\n    y = 1\n    def __getattr__(self, n):\n        raise AttributeError(n)\nprint(C().y)\n' }, code: 1, detail: /'y' is still referenced as an attribute or string but a binding of it in C was deleted/ },
    { name: 'py-stub-beside-module', files: { 'm.py': '', 'm.pyi': 'def foo() -> int: ...\n', 'main.py': 'from m import foo\nprint(foo())\n' },
      base: { 'm.py': 'def foo():\n    return 1\n', 'm.pyi': 'def foo() -> int: ...\n', 'main.py': 'from m import foo\nprint(foo())\n' }, code: 1, detail: /'foo' is still imported from 'm'/ },
    { name: 'py-type-ignore-comment', files: { 'lib.py': 'x = 1\n', 'main.py': 'from lib import helper  # type: ignore[attr-defined]\nprint(helper())\n' },
      base: { 'lib.py': 'def helper():\n    return 1\n', 'main.py': 'from lib import helper  # type: ignore[attr-defined]\nprint(helper())\n' }, code: 1, detail: /'helper' is still imported from 'lib'/ },
    { name: 'py-pyright-ignore-comment', files: { 'lib.py': 'x = 1\n', 'main.py': 'from lib import helper  # pyright: ignore[reportAttributeAccessIssue]\nprint(helper())\n' },
      base: { 'lib.py': 'def helper():\n    return 1\n', 'main.py': 'from lib import helper  # pyright: ignore[reportAttributeAccessIssue]\nprint(helper())\n' }, code: 1, detail: /'helper' is still imported from 'lib'/ },
    { name: 'py-pyright-basic-comment', files: { 'main.py': '# pyright: basic\nimport os\nif os.environ.get("A"):\n    x = 1\nprint(x)\n' },
      base: { 'main.py': '# pyright: basic\nimport os\nif os.environ.get("A"):\n    x = 1\nelse:\n    x = 2\nprint(x)\n' }, code: 1, detail: /'x' is still read but a binding of it in the module was deleted/ },
    { name: 'py-version-branch', files: { 'a.py': 'import sys\nif sys.version_info >= (3, 13):\n    deprecated = warnings.deprecated\nelse:\n    deprecated = None\n' },
      base: { 'a.py': 'import sys\nif sys.version_info >= (3, 13):\n    import warnings\n    deprecated = warnings.deprecated\nelse:\n    deprecated = None\n' }, code: 1, detail: /'warnings' is still read but a binding of it in the module was deleted/ },
    { name: 'py-unresolved-import-root', files: { 'pyproject.toml': '[tool.pyright]\nextraPaths = ["server"]\n', 'server/helpers.py': '', 'tests/test_attr.py': 'from helpers import check\nprint(check(1))\n' },
      base: { 'pyproject.toml': '[tool.pyright]\nextraPaths = ["server"]\n', 'server/helpers.py': 'def check(x):\n    return x\n', 'tests/test_attr.py': 'from helpers import check\nprint(check(1))\n' }, code: 1, detail: /'check' is still imported from 'helpers'/ },
    { name: 'py-deleted-module-still-imported', files: { 'a.py': 'try:\n    import fastlib\nexcept ImportError:\n    fastlib = None\n' },
      base: { 'a.py': 'try:\n    import fastlib\nexcept ImportError:\n    fastlib = None\n', 'fastlib.py': 'X = 1\n' }, code: 1, detail: /deleted module 'fastlib' is still imported/ },
    // The rule judges deletions only: an input accepts itself, and a deletion nothing references passes.
    { name: 'py-unreferenced-deletion', files: { 'a.py': 'import os\nprint(os.sep)\n' }, base: { 'a.py': 'import os\nimport json\nprint(os.sep)\ndef unused():\n    return 1\n' }, code: 0 },
    // Round 5: a star import in another file, a bare relative import, and a file the check leaves out.
    { name: 'py-star-import-consumer', files: { 'lib.py': 'x = 1\n', 'main.py': '# type: ignore\nfrom lib import *\nprint(helper())\n' },
      base: { 'lib.py': 'def helper():\n    return 1\n', 'main.py': '# type: ignore\nfrom lib import *\nprint(helper())\n' }, code: 1, detail: /'helper' is still read through a star import of 'lib'/ },
    { name: 'py-relative-package-name', files: { 'pkg/__init__.py': 'X = 1\n', 'pkg/a.py': 'from . import VERSION  # type: ignore\nprint(VERSION)\n' },
      base: { 'pkg/__init__.py': 'X = 1\nVERSION = "1"\n', 'pkg/a.py': 'from . import VERSION  # type: ignore\nprint(VERSION)\n' }, code: 1, detail: /'VERSION' is still imported from 'pkg'/ },
    { name: 'py-unparsed-unchecked-file', files: { 'a.py': 'print(1)\n', 'node_modules.fixture/gyp/old.py': 'print "py2"\n' }, base: 'self', code: 0 },
    { name: 'py-same-problem-twice', files: { 'a.py': 'import gone\nimport gone\n' }, base: { 'a.py': 'import gone\n' }, code: 1, detail: /Import "gone" could not be resolved/ },
    { name: 'py-deleted-method', files: { 'a.py': 'class C:\n    pass\nC().m()\n' }, base: { 'a.py': 'class C:\n    def m(self):\n        pass\nC().m()\n' }, code: 1, detail: /Cannot access attribute "m" for class "C"/ },
    { name: 'py-deleted-module-attribute', files: { 'lib.py': 'X = 1\n', 'a.py': 'import lib\nlib.func()\n' }, code: 1, detail: /"func" is not a known attribute of module "lib"/ },
    { name: 'py-own-submodule-kinds', files: { 'pkg/__init__.py': 'from . import _speedups, _c, sub, ns\n', 'pkg/_speedups.pyi': 'def f() -> int: ...\n', 'pkg/_c.cpython-312-x86_64-linux-gnu.so': '', 'pkg/sub/__init__.py': '', 'pkg/ns/m.py': '', 'main.py': 'import pkg\n' }, base: 'self', code: 0 },
    { name: 'py-own-submodule-kinds-strict', files: { 'pkg/__init__.py': 'from . import sub, ns\n', 'pkg/sub/__init__.py': '', 'pkg/ns/m.py': '', 'main.py': 'import pkg\n' }, code: 0 },
    // #230: each comprehension and lambda is its own scope. Its targets and parameters bind only there, so deleting an
    // unrelated binding of the same name is valid; its first iterable, a lambda's defaults and a walrus outside a lambda
    // body belong to the scope around it.
    ...Object.entries({ positional: 'x', 'positional-only': 'x, /', varargs: '*x', 'keyword-only': '*, x=1', kwargs: '**x' }).map(([kind, params]) => ({ name: `py-lambda-param-${kind}`,
      files: { 'a.py': `f = lambda ${params}: x\n` }, base: { 'a.py': `x = 1\nf = lambda ${params}: x\n` }, code: 0 })),
    { name: 'py-nested-comprehension-iterable', files: { 'a.py': 'a = [[1]]\nr = [[y for y in x] for x in a]\n' }, base: { 'a.py': 'a = [[1]]\nx = 0\nr = [[y for y in x] for x in a]\n' }, code: 0 },
    { name: 'py-class-comprehension-reads-past-class', files: { 'a.py': 'x = 1\nclass C:\n    ys = [x for _ in range(2)]\n' }, base: { 'a.py': 'x = 1\nclass C:\n    x = 2\n    ys = [x for _ in range(2)]\n' }, code: 0 },
    { name: 'py-dotfile-uncounted', files: { 'a.py': 'X = 1\n', '.hid.py': 'Y = 2\n' }, code: 0 },
    { name: 'py-dot-directory-uncounted', files: { 'a.py': 'X = 1\n', '.d/b.py': 'Y = 2\n' }, code: 0 },
    { name: 'py-two-lambdas-same-param', files: { 'a.py': 'def f():\n    g = lambda x: x\n    return g\n' }, base: { 'a.py': 'def f():\n    g = lambda x: x\n    h = lambda x: x + 1\n    return g\n' }, code: 0 },
    { name: 'py-comprehension-walrus', files: { 'a.py': 'def f(a):\n    return y\n' }, base: { 'a.py': 'def f(a):\n    [(y := v) for v in a]\n    return y\n' }, code: 1, detail: /'y' is still read but a binding of it in f was deleted/ },
    { name: 'py-comprehension-own-iterable', files: { 'a.py': 'a = [1]\nr = [x for x in x]\n' }, base: { 'a.py': 'a = [1]\nx = a\nr = [x for x in x]\n' }, code: 1, detail: /'x' is still read but a binding of it in the module was deleted/ },
    { name: 'py-lambda-default-walrus', files: { 'a.py': 'def f():\n    return y\n' }, base: { 'a.py': 'def f():\n    g = lambda v=(y := 1): v\n    return y\n' }, code: 1, detail: /'y' is still read but a binding of it in f was deleted/ },
    { name: 'py-lambda-body-walrus', files: { 'a.py': 'g = lambda: (y := 1) + y\n' }, base: { 'a.py': 'y = 0\ng = lambda: (y := 1) + y\n' }, code: 0 },
    // An attribute or subscript target binds no name in the comprehension but is still a store that outlives it.
    { name: 'py-attr-target', files: { 'a.py': 'class O:\n    pass\no = O()\nr = [0 for o.v in range(2)]\nprint(o.v)\n' }, base: { 'a.py': 'class O:\n    pass\no = O()\no.v = 1\nr = [0 for o.v in range(2)]\nprint(o.v)\n' }, code: 0 },
    { name: 'py-starred-attr-target-deleted', files: { 'a.py': 'class O:\n    pass\no = O()\nprint(o.v)\n' }, base: { 'a.py': 'class O:\n    pass\no = O()\nr = [0 for *o.v, in [(1, 2)]]\nprint(o.v)\n' }, code: 1, detail: /'v' is still referenced as an attribute or string/ },
    ...Object.entries({ starred: 'a, *b', tuple: '(a, b)', list: '[a, b]' }).map(([shape, target]) => ({ name: `py-${shape}-target-binds-in-comprehension`,
      files: { 'a.py': `pairs = [(1, 2)]\nr = [b for ${target} in pairs]\n` }, base: { 'a.py': `pairs = [(1, 2)]\nb = 0\nr = [b for ${target} in pairs]\n` }, code: 0 })),
    { name: 'py-lambda-default-reads-comprehension', files: { 'a.py': 'a = [1]\nfs = [lambda v=x: v for x in a]\n' }, base: { 'a.py': 'a = [1]\nx = 0\nfs = [lambda v=x: v for x in a]\n' }, code: 0 },
    { name: 'py-lambda-default-reads-module', files: { 'a.py': 'f = lambda x=x: x\n' }, base: { 'a.py': 'x = 1\nf = lambda x=x: x\n' }, code: 1, detail: /'x' is still read but a binding of it in the module was deleted/ },
    { name: 'py-comprehension-lambda-comprehension', files: { 'a.py': 'a = [1]\nfs = [lambda: [x + y for y in a] for x in a]\n' }, base: { 'a.py': 'a = [1]\nx = 0\ny = 0\nfs = [lambda: [x + y for y in a] for x in a]\n' }, code: 0 },
    { name: 'py-class-comprehension-iterable', files: { 'a.py': 'class C:\n    ys = [i for i in range(n)]\n' }, base: { 'a.py': 'class C:\n    n = 2\n    ys = [i for i in range(n)]\n' }, code: 1, detail: /'n' is still read but a binding of it in C was deleted/ },
    { name: 'py-target-shapes', files: { 'a.py': 'class O:\n    v = 0\no = O()\nd = {}\npairs = [(1, 2)]\nt = [a for (a, b) in pairs]\nl = [a for [a, b] in pairs]\ns = [b for a, *b in pairs]\nat = [o.v for o.v in range(2)]\nsu = [d[0] for d[0] in range(2)]\nlam = lambda p, /, q, *r, s=1, **t: (p, q, r, s, t)\n' }, base: 'self', code: 0 },
  ];
  const write = (dir: string, files: Record<string, string>) => { for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); } return dir; };
  // P13: use the image's interpreter under Docker and the host's under unshare.
  const backends = [...(hostPy ? ['unshare'] : []), ...(actualBackend === 'docker' ? ['docker'] : [])];
  const pyFailures: string[] = [];
  const real = { ...runners, subject: () => clone(snapshot), compile: realRunners.compile };
  for (const b of backends) {
    for (const c of pyCases) {
      const input = write(path.join(root, `${c.name}-${b ?? 'default'}`), c.files);
      const checked = withBackend(b, () => {
        const baseDir = c.base && (c.base === 'self' ? input : write(path.join(root, `${c.name}-${b ?? 'default'}-base`), c.base));
        return checkCandidate(input, expect, 'python', build, real, baseDir ? { pyBaseline: pythonBaseline(baseDir, real), pyInput: baseDir } : {});
      });
      if (checked.exitCode !== c.code || (c.detail && !c.detail.test(checked.conditions.compile.detail))) pyFailures.push(`${c.name} (${b ?? sandbox.backend()}): expected exit ${c.code}, got ${checked.exitCode}: ${checked.conditions.compile.detail.slice(0, 300)}`);
    }
  }
  assert.deepEqual(pyFailures, [], 'Python candidates compile and add no name or import problem');
  if (!backends.length) console.log('shrink: no Python 3.12+ to run, Python compile cases skipped');
  else {
    // An input that does not compile has no baseline; Go has no baseline option.
    assert.throws(() => pythonBaseline(write(path.join(root, 'py-base-broken'), { 'a.py': 'return 1\n' }), real), /the input does not compile/);
    const ej = path.join(root, 'py-expect.json'); fs.writeFileSync(ej, JSON.stringify(expect));
    const printed: string[] = [];
    assert.equal(main(['--check', root, ej, 'go', '--build', build, '--against', root], real, (l) => printed.push(l)), 2);
    assert.match(printed.join('\n'), /--against applies to TypeScript and Python only/);
  }
  // An interpreter py-check.py cannot run on (exit 125) is an execution error, not a rejected candidate.
  const fakePy = path.join(root, 'fakepy'); fs.mkdirSync(fakePy);
  fs.writeFileSync(path.join(fakePy, 'python3'), '#!/bin/sh\necho "tools/py-check.py needs Python 3.12 or later"\nexit 125\n'); fs.chmodSync(path.join(fakePy, 'python3'), 0o755);
  const oldPath = process.env.PATH; process.env.PATH = `${fakePy}${path.delimiter}${oldPath}`;
  try {
    const input = path.join(root, 'py-old-interpreter'); fs.mkdirSync(input); fs.writeFileSync(path.join(input, 'a.py'), 'x = 1\n');
    const checked = withBackend('unshare', () => checkCandidate(input, expect, 'python', build, { ...runners, subject: () => clone(snapshot), compile: realRunners.compile }));
    assert.equal(checked.exitCode, 2, 'an interpreter that cannot run the check is an error');
    assert.match(checked.conditions.compile.detail, /needs Python 3\.12/);
  } finally { process.env.PATH = oldPath; }
  // V1: under docker, go test -exec runs inside the image, so the host's `true` path is irrelevant.
  const fakeBin = path.join(root, 'fakebin'); fs.mkdirSync(fakeBin); fs.writeFileSync(path.join(fakeBin, 'true'), ''); fs.chmodSync(path.join(fakeBin, 'true'), 0o755);
  assert.equal(goTestExec('docker', fakeBin), '/usr/bin/true');
  // go test prints FAIL and the package separated by a tab: any failure line voids "no packages to test".
  assert.equal(goNoPackages('go: warning: "./..." matched no packages\nno packages to test\n'), true);
  assert.equal(goNoPackages('no packages to test\nFAIL\t./... [setup failed]\n'), false);
  assert.equal(goNoPackages('no packages to test\nFAIL\n'), false);
  assert.equal(goNoPackages('no packages to test\n# example.com/sub\n./s.go:3:13: cannot use\n'), false);
  assert.equal(goTestExec('none', fakeBin), path.join(fakeBin, 'true'));
  console.log('shrink: verdict, oracle target and caller span, compilation, skip, errors and CLI passed');
} finally {
  if (originalIsolation === undefined) delete process.env.GRAPH_ASSAY_ISOLATION; else process.env.GRAPH_ASSAY_ISOLATION = originalIsolation;
  if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
  sandbox.resetBackend();
  fs.rmSync(root, { recursive: true, force: true });
}
