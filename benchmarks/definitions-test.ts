#!/usr/bin/env node
// Hermetic test of the definition check (part of `graph-assay check`): ctags rows as universal-ctags 6.2.1 writes them and
// made-up snapshots, one case per rule of benchmarks/definitions.ts. It runs neither ctags nor a tool.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADAPTER_SHARED } from '../lib/provenance.ts';
import { compare, KINDS, readTags } from './definitions.ts';

const qa = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let n = 0;
const check = (name: string, fn: () => void) => { n++; try { fn(); } catch (e) { console.error(`FAIL ${name}\n${e.message}`); process.exitCode = 1; } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-definitions-test-'));
const write = (f: string, text: string) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

type Row = [line: number, kind: string, name: string, more?: Record<string, unknown>];
const VERSION = { _type: 'ptag', name: 'TAG_PROGRAM_VERSION', path: '6.2.1', pattern: '' };
const lines = (...rows: unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
const tag = (language: string, [line, kind, name, more]: Row) => ({ _type: 'tag', name, path: 'a.x', pattern: '/^$/', language, line, kind, ...more });
const tags = (language: string, rows: Row[]) => lines(VERSION, ...rows.map((r) => tag(language, r)));
const read = (language: string, rows: Row[]) => readTags(tags(language, rows), language, new Set(['a.x', 'b.x', 'sub/c.x']));
const names = (language: string, rows: Row[]) => read(language, rows).refs.map((r) => r.name);

// A node: kind, name, start, end and, when not a.x, its file. The file node of a.x has the language, unless `files` says otherwise.
type N = [kind: string, name: string, start: number, end: number, file?: string];
const FILE: Record<string, string> = { C: 'c', 'C++': 'cpp', 'C#': 'csharp', Ruby: 'ruby', Java: 'java', Go: 'go', PHP: 'php' };
function groups(language: string, rows: Row[], nodes: N[], files: Record<string, string | null> = { 'a.x': FILE[language] }) {
  const all = [...Object.entries(files).map(([f, l]) => ({ id: f, kind: 'file', name: f, file: f, language: l, start: 1, end: 99 })),
    ...nodes.map(([kind, name, start, end, file], i) => ({ id: `n${i}`, kind, name, file: file ?? 'a.x', language: null, start, end }))];
  const r = compare(read(language, rows).refs, { nodes: all }, language); const at = (d: { line: number; name: string }) => `${d.name}@${d.line}`;
  return { found: r.found.map((f) => `${at(f.ref)} ${f.node.id}`), held: r.held.map((h) => `${at(h.ref)} ${h.node.kind} ${h.node.name}`), lacking: r.lacking.map(at), out: r.notIndexed.map((f) => `${f.file} ${f.why} ${f.refs.length}`), only: r.onlyTool, unknown: { ...r.unknownKinds }, raw: r };
}
const only = (g: ReturnType<typeof groups>) => [g.found.length, g.held.length, g.lacking.length, g.out.length];

try {
  // --- the reference
  check('each language counts its own ctags kinds, callable or type, and nothing else', () => {
    const want: Record<string, [string, string]> = { C: ['function', 'struct enum union'], 'C++': ['function', 'class struct enum union'], 'C#': ['method', 'class struct interface enum'],
      Ruby: ['method singletonMethod', 'class module'], Rust: ['function method', 'struct enum interface'], PHP: ['function', 'class interface trait'], Kotlin: ['method', 'class interface object'],
      Java: ['method', 'class interface enum annotation'], Go: ['func', 'struct interface type'] };
    assert.deepEqual(Object.keys(KINDS).sort(), Object.keys(want).sort());
    for (const [l, [callable, type]] of Object.entries(want)) {
      const kinds = [...callable.split(' '), ...type.split(' ')];
      const r = read(l, [...kinds, 'member', 'macro'].map((k, i) => [i + 1, k, `Name${i}`]));
      assert.deepEqual(r.refs.map((x) => `${x.kind} ${x.callable}`), kinds.map((k) => `${k} ${callable.split(' ').includes(k)}`), l);
      assert.deepEqual({ ...r.unused }, { member: 1, macro: 1 }, l);
    }
  });
  check('table kinds the input never has are named, a kind with dropped tags only among them', () => {
    assert.deepEqual(read('C', [[1, 'function', 'f'], [2, 'struct', '__anond352d99a0108']]).notExercised, ['struct', 'enum', 'union']);
  });
  check('tags of other languages are counted apart', () => {
    const r = readTags(lines(VERSION, tag('C', [1, 'function', 'f']), tag('C++', [2, 'function', 'g'])), 'C', new Set(['a.x']));
    assert.deepEqual([r.refs.map((x) => x.name), r.otherLanguages], [['f'], 1]);
  });
  check('an anonymous struct takes the name of the typedef that points at it, in its own file; one behind a pointer stays anonymous', () => {
    const rows: Row[] = [[1, 'struct', '__anond352d99a0108'], [1, 'typedef', 'One', { typeref: 'struct:__anond352d99a0108' }], [1, 'typedef', 'Alias', { typeref: 'struct:__anond352d99a0108' }],
      [5, 'enum', '__anond352d99a0203'], [5, 'typedef', 'PtrOnly', { typeref: 'enum:__anond352d99a0203 *' }], [9, 'struct', '__anond352d99a0308', { path: 'b.x' }], [9, 'typedef', 'Else', { typeref: 'struct:__anond352d99a0308' }], [12, 'struct', 'named']];
    const r = read('C', rows); assert.deepEqual(r.refs.map((x) => `${x.name} ${x.kind} ${x.line}`), ['One struct 1', 'named struct 12']); assert.equal(r.dropped.anonymous, 2);
  });
  check('a typedef in a namespace names its struct too', () => {
    assert.deepEqual(names('C++', [[1, 'union', '__anon1075d1a7010a'], [3, 'typedef', 'U', { typeref: 'union:v8::internal::__anon1075d1a7010a' }]]), ['U']);
  });
  check('a typedef that points at nothing is only unused', () => {
    const r = read('C#', [[1, 'typedef', 'FILE'], [2, 'class', 'K']]); assert.deepEqual([r.refs.map((x) => x.name), { ...r.unused }], [['K'], { typedef: 1 }]);
  });
  check('lambdas and anonymous classes are dropped, names that only look like them are kept', () => {
    const cpp = read('C++', [[1, 'function', '__anon4f850a3e0102'], [2, 'function', '__anonymous_init'], [3, 'class', '__anonabc']]);
    assert.deepEqual([cpp.refs.map((x) => x.name), cpp.dropped.lambda, cpp.dropped.anonymous], [['__anonymous_init', '__anonabc'], 1, 0]);
    const kt = read('Kotlin', [[1, 'method', '<lambda>'], [2, 'method', 'lambda'], [3, 'method', '<anonymous>'], [4, 'method', 'anonymous']]); assert.deepEqual([kt.refs.map((x) => x.name), kt.dropped.lambda], [['lambda', 'anonymous'], 2]);
    assert.deepEqual(names('Ruby', [[1, 'method', '<=>'], [2, 'method', '<<']]), ['<=>', '<<']);
    const php = read('PHP', [[1, 'class', 'AnonymousClass7ee46c820100'], [2, 'class', 'AnonymousClassTest']]); assert.deepEqual([php.refs.map((x) => x.name), php.dropped.anonymous], [['AnonymousClassTest'], 1]);
    assert.deepEqual(names('Java', [[1, 'class', 'AnonymousClass7ee46c820100']]), ['AnonymousClass7ee46c820100']);
  });
  check('a Ruby tag named self takes its name from the source line; a method that is called self keeps it', () => {
    const p = (s: string) => ({ pattern: `/^  ${s}$/` });
    assert.deepEqual(names('Ruby', [[1, 'singletonMethod', 'self', p('def self.force_encoding(data, *) data end')], [2, 'singletonMethod', 'self', p('def self.bare')], [3, 'singletonMethod', 'self', p('def self.\\/(o); end')], [4, 'singletonMethod', 'self', p('def self.a?; end')], [5, 'method', 'self', p('def self; end')]]),
      ['force_encoding', 'bare', '/', 'a?', 'self']);
    assert.deepEqual(names('PHP', [[1, 'function', 'self', p('def self.x()')]]), ['self']);
  });
  check('a Ruby class in lower case is a variable and is dropped; a method in lower case, or another language, is not', () => {
    const r = read('Ruby', [[1, 'class', 'thing'], [2, 'class', '_t'], [3, 'class', 'Thing'], [4, 'method', 'go'], [5, 'module', 'mod']]);
    assert.deepEqual([r.refs.map((x) => x.name), r.dropped.lowerCaseClass], [['Thing', 'go'], 3]); assert.deepEqual(names('Java', [[1, 'class', 'thing']]), ['thing']);
  });
  check('an all-capitals C or C++ function with no return type is a macro call, unless it is a constructor', () => {
    const rows: Row[] = [[1, 'function', 'TEST_CASE'], [2, 'function', 'WINMAIN', { typeref: 'typename:int' }], [3, 'function', 'FOO', { scope: 'n::FOO' }], [4, 'function', 'BAR', { scope: 'n::FOO' }], [5, 'function', 'X'], [6, 'function', 'Main'], [7, 'struct', 'POINT']];
    for (const l of ['C', 'C++']) { const r = read(l, rows); assert.deepEqual([r.refs.map((x) => x.name), r.dropped.allCapitals], [['WINMAIN', 'FOO', 'X', 'Main', 'POINT'], 2], l); }
    assert.deepEqual(names('PHP', [[1, 'function', 'TEST_CASE']]), ['TEST_CASE']);
  });
  check('paths are read relative to the directory, with or without ./', () => {
    const r = readTags(lines(VERSION, tag('C', [1, 'function', 'f', { path: './sub/c.x' }]), tag('C', [1, 'function', 'g', { path: 'sub/c.x' }])), 'C', new Set(['sub/c.x']));
    assert.deepEqual(r.refs.map((x) => x.file), ['sub/c.x', 'sub/c.x']);
  });
  check('a file of tags that cannot be trusted whole is refused', () => {
    const good = tag('C', [1, 'function', 'f']); const files = new Set(['a.x']); const bad = (text: string, why: RegExp, l = 'C') => assert.throws(() => readTags(text, l, files), why);
    assert.equal(readTags(lines(VERSION, good), 'C', files).version, '6.2.1');
    bad(lines(good), /TAG_PROGRAM_VERSION/); bad('', /TAG_PROGRAM_VERSION/); bad(lines({ ...VERSION, path: '5.9.0' }, good), /5\.9\.0/); bad(lines({ ...VERSION, path: 'new' }, good), /new/);
    bad(lines(VERSION, good, VERSION, good), /line 3.*second/); bad(lines(VERSION, VERSION, good), /second/); readTags(lines({ ...VERSION, path: '10.0.0' }, good), 'C', files);
    bad(`${lines(VERSION, good)}{"_type": "tag"`, /last line/); bad(lines(VERSION, good).trimEnd(), /last line/);
    for (const x of ['{"_type": "tag"', '[]', 'null', '7', '', 'f\ta.x\t1']) bad(`${lines(VERSION)}${x}\n${lines(good)}`, /line 2/);
    for (const k of ['name', 'path', 'line', 'kind', 'language']) { const { [k]: _, ...rest } = good as Record<string, unknown>; bad(lines(VERSION, good, rest), new RegExp(`line 3.*${k}`)); }
    bad(lines(VERSION, { ...good, line: 0 }), /line/); bad(lines(VERSION, { ...good, line: '1' }), /line/); bad(lines(VERSION, { ...good, _type: 'x' }), /line 2/);
    for (const p of ['nope.x', '/a.x', '../a.x', '.', '']) bad(lines(VERSION, good, { ...good, path: p }), /not a file/);
    bad(lines(VERSION, good, { ...good, path: 'nope.x', kind: 'member', language: 'Make' }), /not a file/);
  });
  check('a language with no table, or no reference definition of it, is refused', () => {
    for (const l of ['JavaScript', 'TypeScript']) assert.throws(() => read(l, [[1, 'function', 'f']]), /compiler oracle/);
    for (const l of ['Swift', 'c', 'toString', '__proto__']) assert.throws(() => read(l, [[1, 'function', 'f']]), /no kind table.*C\+\+/);
    assert.throws(() => read('C', []), /no reference definition/); assert.throws(() => read('C', [[1, 'member', 'm']]), /no reference definition/); assert.throws(() => read('C', [[1, 'function', 'TEST_CASE']]), /no reference definition/);
    assert.throws(() => readTags(tags('C++', [[1, 'function', 'f']]), 'C', new Set(['a.x'])), /no reference definition/);
  });

  // --- the match
  check('a definition is found by name, class and a span that holds its line, the span\'s first and last line included', () => {
    const at = (line: number) => only(groups('C', [[line, 'function', 'f']], [['function', 'f', 3, 5]]));
    assert.deepEqual([2, 3, 5, 6].map((l) => at(l)[0]), [0, 1, 1, 0]); assert.deepEqual(at(2), [0, 0, 1, 0]);
    assert.deepEqual(groups('C', [[3, 'function', 'f']], [['function', 'F', 3, 5]]).found, []);
  });
  check('a node in another file does not count', () => {
    assert.deepEqual(only(groups('C', [[3, 'function', 'f']], [['function', 'f', 3, 5, 'b.x']])), [0, 0, 1, 0]);
  });
  check('every callable and type kind of the tools counts, and only with its own class', () => {
    for (const k of ['function', 'method', 'constructor', 'test']) { assert.equal(groups('C', [[1, 'function', 'f']], [[k, 'f', 1, 2]]).found.length, 1, k); assert.equal(groups('C', [[1, 'struct', 'f']], [[k, 'f', 1, 2]]).found.length, 0, k); }
    for (const k of ['class', 'struct', 'interface', 'enum', 'union', 'trait', 'module', 'object', 'protocol', 'type', 'type_alias', 'moduleinterface']) { assert.equal(groups('C', [[1, 'struct', 'f']], [[k, 'f', 1, 2]]).found.length, 1, k); assert.equal(groups('C', [[1, 'function', 'f']], [[k, 'f', 1, 2]]).found.length, 0, k); }
  });
  check('a missing constructor does not hide behind its class', () => {
    const g = groups('Java', [[1, 'class', 'K'], [2, 'method', 'K']], [['class', 'K', 1, 5]]); assert.deepEqual([g.found, g.lacking], [['K@1 n0'], ['K@2']]);
  });
  check('one node is one definition: a missing overload does not hide behind its twin, the nearest start wins', () => {
    const g = groups('Java', [[2, 'method', 'f'], [4, 'method', 'f']], [['method', 'f', 4, 5]]); assert.deepEqual([g.found, g.lacking], [['f@4 n0'], ['f@2']]);
    const nested = groups('Go', [[1, 'func', 'f'], [3, 'func', 'f']], [['function', 'f', 1, 9], ['function', 'f', 3, 4]]); assert.deepEqual(nested.found, ['f@1 n0', 'f@3 n1']);
    const inner = groups('Go', [[1, 'func', 'f'], [3, 'func', 'f']], [['function', 'f', 1, 9]]); assert.deepEqual([inner.found, inner.lacking], [['f@1 n0'], ['f@3']]);
  });
  check('an outer node is left for the definition only it can hold', () => {
    assert.deepEqual(groups('Go', [[2, 'func', 'f'], [4, 'func', 'f']], [['function', 'f', 1, 9], ['function', 'f', 2, 3]]).found, ['f@2 n1', 'f@4 n0']);
    assert.deepEqual(groups('Go', [[3, 'func', 'f'], [4, 'func', 'f']], [['function', 'f', 1, 5], ['function', 'f', 3, 5]]).found, ['f@3 n1', 'f@4 n0']);
  });
  check('at the same distance the earlier line wins', () => {
    const g = groups('Java', [[5, 'method', 'f'], [3, 'method', 'f']], [['method', 'f', 4, 9], ['method', 'f', 2, 3]]); assert.deepEqual(g.found, ['f@3 n1', 'f@5 n0']);
    const t = groups('Java', [[5, 'method', 'f'], [5, 'method', 'f']], [['method', 'f', 5, 5]]); assert.deepEqual(only(t), [1, 0, 1, 0]);
  });
  check('the result does not depend on the order of the rows or the nodes', () => {
    const rows: Row[] = [[3, 'method', 'f'], [5, 'method', 'f'], [5, 'method', 'g']]; const nodes: N[] = [['method', 'f', 2, 9], ['method', 'f', 4, 9], ['method', 'x', 5, 6], ['class', 'y', 5, 6]];
    const twins: N[] = [['method', 'f', 5, 5], ['function', 'f', 5, 5]];
    const twin = (ns: N[]) => groups('Java', [[5, 'method', 'f'], [5, 'method', 'g']], ns).held;
    for (const ns of [['c', 'd'], ['d', 'c']]) assert.deepEqual(groups('Java', [[5, 'method', 'g']], ns.map((x): N => ['method', x, 5, 5])).held, ['g@5 method c']);
    for (const ks of [['class', 'method'], ['method', 'class']]) assert.deepEqual(groups('Java', ks.map((k): Row => [5, k, 'K']), []).raw.lacking.map((r) => r.kind), ['class', 'method']);
    assert.deepEqual(twin(twins), ['g@5 method f']); assert.deepEqual(twin([...twins].reverse()), twin(twins));
    const strip = (g: ReturnType<typeof groups>) => [g.raw.found.map((f) => `${f.ref.line} ${f.node.start}`), g.held, g.lacking];
    assert.deepEqual(strip(groups('Java', [...rows].reverse(), [...nodes].reverse())), strip(groups('Java', rows, nodes)));
  });
  check('of two nodes of one name that start together the shorter one is nearer, in any order', () => {
    const rows: Row[] = [[1, 'method', 'f'], [2, 'method', 'f']]; const nodes: N[] = [['method', 'f', 1, 1], ['method', 'f', 1, 4]];
    assert.deepEqual(groups('Java', rows, nodes).found, ['f@1 n0', 'f@2 n1']); assert.deepEqual(groups('Java', rows, [...nodes].reverse()).found, ['f@1 n1', 'f@2 n0']);
  });
  check('a file with thousands of definitions, on lines of their own or all on one, is matched in little time and memory', () => {
    const t = process.cpuUsage().user; const before = process.memoryUsage().heapUsed;
    for (const line of [(i: number) => i, () => 1]) for (const [name, want] of [['m', [3000, 0, 0, 0]], ['n', [0, 3000, 0, 0]]] as [string, number[]][]) {
      const rows: Row[] = []; const nodes: N[] = []; for (let i = 1; i <= 3000; i++) { rows.push([line(i), 'method', `m${i}`]); nodes.push(['method', `${name}${i}`, line(i), line(i)]); }
      assert.deepEqual(only(groups('Java', rows, nodes)), want);
    }
    // one name, all on one line: every definition fits every node (round 3, W3)
    const rows: Row[] = []; const nodes: N[] = []; for (let i = 1; i <= 4000; i++) { rows.push([1, 'method', 'm']); nodes.push(['method', 'm', 1, 1]); }
    assert.deepEqual(only(groups('Java', rows, nodes)), [4000, 0, 0, 0]);
    assert.ok((process.cpuUsage().user - t) / 1e6 < 20, 'under 20 s of CPU'); assert.ok(process.memoryUsage().heapUsed - before < 500e6, 'under 500 MB');
  });
  check('a name may carry its scope and blanks; part of a name is not the name', () => {
    const one = (ref: string, node: string) => groups('C++', [[1, 'function', ref]], [['function', node, 1, 2]]).found.length;
    for (const [ref, node] of [['b', 'A::b'], ['b', 'n.A.b'], ['A.b', 'n.A.b'], ['b', 'A:::b'], ['operator ==', 'operator=='], ['operator ==', 'A::operator =='], ['operator ()', 'operator()'], ['operator new', 'operator  new']]) assert.equal(one(ref, node), 1, `${ref} ${node}`);
    for (const [ref, node] of [['b', 'ab'], ['b', 'b::a'], ['b', 'A:b'], ['A::b', 'b'], ['b', '::'], ['==', 'operator==']]) assert.equal(one(ref, node), 0, `${ref} ${node}`);
  });

  // --- held differently, files, counts
  check('an unmatched node that starts on the line holds the definition under another name or class', () => {
    assert.deepEqual(groups('C#', [[3, 'method', 'Point']], [['struct', 'Point', 3, 3]]).held, ['Point@3 struct Point']);
    assert.deepEqual(groups('C++', [[3, 'struct', 'hash']], [['struct', 'hash<int>', 3, 5]]).held, ['hash@3 struct hash<int>']);
    assert.deepEqual(only(groups('C++', [[3, 'struct', 'hash']], [['struct', 'hash<int>', 2, 5]])), [0, 0, 1, 0]);
  });
  check('... also under another name and another class, and its name may carry blanks', () => {
    assert.deepEqual(groups('Java', [[3, 'method', 'a']], [['class', 'b', 3, 3]]).held, ['a@3 class b']);
    assert.deepEqual(groups('C++', [[3, 'function', 'operator ==']], [['function', 'b', 3, 3], ['struct', 'operator==', 3, 3]]).held, ['operator ==@3 struct operator==']);
  });
  check('a node that is found already, that holds another, or that is no definition holds nothing', () => {
    assert.deepEqual(groups('Java', [[3, 'class', 'K'], [3, 'method', 'K']], [['class', 'K', 3, 5]]).lacking, ['K@3']);
    assert.deepEqual(only(groups('Java', [[3, 'method', 'a'], [3, 'method', 'b']], [['method', 'c', 3, 3]])), [0, 1, 1, 0]);
    assert.deepEqual(only(groups('Java', [[3, 'method', 'a']], [['field', 'a', 3, 3]])), [0, 0, 1, 0]);
    for (const rows of [[[3, 'method', 'a'], [3, 'method', 'b']], [[3, 'method', 'b'], [3, 'method', 'a']]] as Row[][]) assert.deepEqual(groups('Java', rows, [['method', 'c', 3, 3]]).lacking, ['b@3']);
  });
  check('of several, the node with the name comes first, then the one of its class', () => {
    assert.deepEqual(groups('Java', [[3, 'method', 'a']], [['method', 'b', 3, 3], ['class', 'a', 3, 3]]).held, ['a@3 class a']);
    assert.deepEqual(groups('Java', [[3, 'method', 'a']], [['class', 'b', 3, 3], ['method', 'c', 3, 3]]).held, ['a@3 method c']);
    assert.deepEqual(groups('Java', [[3, 'method', 'a'], [3, 'class', 'b']], [['method', 'b', 3, 3], ['class', 'a', 3, 3]]).held, ['a@3 class a', 'b@3 method b']);
  });
  check('the rows come by file, then line', () => {
    const b = { path: 'b.x' }; const g = groups('Java', [[7, 'method', 'p', b], [2, 'method', 'q', b], [5, 'method', 'a'], [3, 'method', 'c'], [9, 'method', 'z'], [8, 'method', 'y']], [['class', 'a', 5, 5], ['method', 'x', 3, 3], ['class', 'p', 7, 7, 'b.x'], ['method', 'r', 2, 2, 'b.x']], { 'a.x': 'java', 'b.x': 'java' });
    assert.deepEqual([g.held, g.lacking], [['c@3 method x', 'a@5 class a', 'q@2 method r', 'p@7 class p'], ['y@8', 'z@9']]);
  });
  check('a file with no node, or read as another language, is not indexed, and its definitions are in no other group', () => {
    const rows: Row[] = [[1, 'function', 'f'], [2, 'function', 'g']];
    assert.deepEqual(groups('C', rows, [], {}).out, ['a.x no node 2']); assert.deepEqual(only(groups('C', rows, [], {})), [0, 0, 0, 1]);
    assert.deepEqual(groups('C', rows, [['function', 'f', 1, 1]], { 'a.x': 'php' }).out, ['a.x read as php 2']); assert.deepEqual(only(groups('C', rows, [['function', 'f', 1, 1]], { 'a.x': 'php' })), [0, 0, 0, 1]);
    for (const l of ['C', 'C++']) for (const f of ['c', 'cpp']) assert.deepEqual(only(groups(l, rows, [], { 'a.x': f })), [0, 0, 2, 0], `${l} ${f}`);
  });
  check('a file with no language counts as indexed when it holds a definition', () => {
    const rows: Row[] = [[1, 'function', 'f']];
    assert.deepEqual(groups('C', rows, [], { 'a.x': null }).out, ['a.x no language and no definition 1']); assert.deepEqual(groups('C', rows, [['import', 'f', 1, 1]], { 'a.x': null }).out.length, 1);
    assert.deepEqual(only(groups('C', rows, [['function', 'g', 5, 5]], { 'a.x': null })), [0, 0, 1, 0]); assert.deepEqual(only(groups('C', rows, [['function', 'f', 1, 1]], {})), [1, 0, 0, 0]);
  });
  check('each language knows the tools\' name for it', () => {
    for (const [l, f] of Object.entries({ C: 'c', 'C++': 'cpp', 'C#': 'csharp', Ruby: 'ruby', Rust: 'rust', PHP: 'php', Kotlin: 'kotlin', Java: 'java', Go: 'go' })) {
      const kind = { C: 'function', 'C++': 'function', PHP: 'function', Rust: 'function', Go: 'func' }[l] ?? 'method'; assert.deepEqual(groups(l, [[1, kind, 'f']], [], { 'a.x': f }).out, [], l); assert.equal(groups(l, [[1, kind, 'f']], [], { 'a.x': 'python' }).out.length, 1, l);
    }
  });
  check('what only the tool has is counted, in files of the language, and a kind no table knows is named', () => {
    const g = groups('C', [[1, 'function', 'f']], [['function', 'f', 1, 1], ['function', 'extra', 5, 5], ['struct', 's', 7, 7], ['function', 'p', 1, 1, 'b.x'], ['function', 'q', 1, 1, 'sub/c.x'], ['gadget', 'z', 1, 1], ['gadget', 'y', 2, 2], ['variable', 'v', 1, 1]], { 'a.x': 'c', 'b.x': 'c', 'sub/c.x': 'php' });
    assert.deepEqual([g.only, g.raw.noLanguage, g.unknown], [3, 0, { gadget: 2 }]);
    const none = groups('C', [[1, 'function', 'f']], [['function', 'f', 1, 1], ['function', 'g', 2, 2], ['function', 'p', 1, 1, 'b.x']], { 'a.x': null, 'b.x': null }); assert.deepEqual([none.only, none.raw.noLanguage], [1, 1]);
    for (const k of ['file', 'import', 'export', 'variable', 'constant', 'field', 'property', 'enum_member', 'namespace', 'package', 'parameter', 'macro', 'component', 'route']) assert.deepEqual(groups('C', [[1, 'function', 'f']], [[k, 'z', 1, 1]]).unknown, {}, k);
  });

  // --- the command
  const fake = path.join(tmp, 'qa');
  for (const f of [...ADAPTER_SHARED, 'lib/spec.ts', 'lib/package.json', 'benchmarks/definitions.ts', 'benchmarks/package.json']) write(path.join(fake, f), fs.readFileSync(path.join(qa, f), 'utf8'));
  write(path.join(fake, 'lib/subjects/codegraph.ts'), '// stub\n');
  // The stub records the files it was asked to index, fails when one is fail.c, and answers the nodes of $NODES.
  write(path.join(fake, 'lib/subjects/index.ts'), `import * as fs from 'node:fs'; import * as os from 'node:os'; import * as path from 'node:path'; import { spawnSync } from 'node:child_process';
import * as sandbox from '../sandbox.ts';
const CLEAN = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }; // HOME, and with it git's global settings, is the sandbox's
const files = (d) => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => path.relative(d, path.join(e.parentPath, e.name))).sort();
export const buildFor = (s, b) => process.env.BUILD;
export const subject = (name) => { if (name === 'nope') process.exit(2); return { name,
  index: (dir, build, { env } = {}) => { fs.writeFileSync(process.env.SEEN, JSON.stringify([dir, files(dir)]));
    // git as a tool runs it: through lib/sandbox.ts, with a HOME of its own (no isolation here, as on a host without it)
    if (process.env.GIT) { process.env.GRAPH_ASSAY_ISOLATION = 'none'; const home = fs.mkdtempSync(path.join(os.tmpdir(), 'h-')); const exe = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
      const git = (...a) => sandbox.run([exe, ...a], { cwd: dir, env: { ...CLEAN, HOME: home, ...env }, rw: [home], ro: [dir], timeoutMs: 30_000 }).stdout;
      fs.writeFileSync(process.env.GIT, git('rev-parse', '--absolute-git-dir') + git('status', '--short')); fs.rmSync(home, { recursive: true }); }
    return fs.existsSync(path.join(dir, 'fail.c')) ? { ok: false, status: 1, output: 'synthetic\\nindex \\x1b[31mfailure' } : { ok: true, status: 0, output: '' }; },
  snapshot: () => { if (process.env.NODES === 'throw') throw new Error('snapshot \\x1b[31mlost'); return { nodes: JSON.parse(process.env.NODES) }; } }; };
`);
  const dir = path.join(tmp, 'src'); const seen = path.join(tmp, 'seen'); const out = path.join(tmp, 'out.json'); const file = path.join(tmp, 'tags'); const t2 = path.join(tmp, 'tmpdir'); fs.mkdirSync(t2);
  for (const f of ['a.c', 'b.c', 'sub/c.c', 'README', '.git/config', 'sub/.codegraph/x.db', '.code-review-graph/g.db', 'sub/.git', 'sub/.GIT/config', 'wt/.git', 'wt/w.c']) write(path.join(dir, f), 'x\n');
  fs.symlinkSync('a.c', path.join(dir, 'link.c')); fs.symlinkSync(tmp, path.join(dir, 'away'));
  const node = (id: string, kind: string, name: string, f: string, start = 1, language: string | null = null) => ({ id, kind, name, file: f, start, end: start, language });
  const NODES = [node('A', 'file', 'a.c', 'a.c', 1, 'c'), node('f', 'function', 'f', 'a.c'), node('w', 'function', 'wrapped', 'a.c', 4), node('C', 'file', 'c.c', 'sub/c.c', 1, 'c'), node('u', 'function', 'u', 'a.c', 9), node('z', 'gadget', 'z', 'a.c'), node('r', 'function', 'r', 'README')];
  const at = (p: string, ...r: Row) => ({ ...tag('C', r), path: p });
  const rows = [at('./a.c', 1, 'function', 'f'), at('./a.c', 4, 'function', 'g'), at('./a.c', 7, 'struct', 'S'), at('./a.c', 7, 'member', 'm'), at('./sub/c.c', 2, 'function', 'h\x1b[31m'), at('./sub/c.c', 1, 'function', 'k'), at('./b.c', 3, 'function', 'p'), at('./b.c', 4, 'function', 'TEST_CASE')];
  const run = (args: string[], env: Record<string, string> = {}) => { fs.rmSync(seen, { force: true }); return spawnSync(process.execPath, [path.join(fake, 'benchmarks/definitions.ts'), ...args], { encoding: 'utf8', env: { ...process.env, BUILD: file, SEEN: seen, NODES: JSON.stringify(NODES), TMPDIR: t2, NODE_NO_WARNINGS: '1', ...env } }); };
  const args = ['--tags', file, '--language', 'C', '--subject', 'codegraph', dir];
  write(file, lines(VERSION, ...rows));
  check('a run prints the reference, every group and the counts, and --json holds the same rows', () => {
    const r = run([...args, '--json', out]); assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const want of [/^C: 6 reference definitions in 3 files, by ctags 6\.2\.1: function 5, struct 1$/m, /^dropped: anonymous 0, lambda 0, lower-case class 0, all-capitals 1$/m, /^not used: member 1; 0 tags of other languages$/m, /^not exercised: enum, union$/m,
      /^no reference definition: 2 of 5 files/m, /^a\.c\n {2}a\.c:7 struct S\nsub\/c\.c\n {2}sub\/c\.c:1 function k\n {2}sub\/c\.c:2 function h\?\[31m$/m, /^ {2}a\.c:4 function g {2}\(codegraph: function wrapped\)$/m, /^ {2}b\.c: no node, 1 definition$/m,
      /^found 1, held differently 1, lacking 3, in a file not indexed as C 1$/m, /^only codegraph has: 1 definition \(.*\); 1 more in files it names no language for$/m, /^kinds no table knows: gadget 1$/m, /candidate/]) assert.match(r.stdout, want);
    assert.doesNotMatch(r.stdout, /not indexed by/); assert.doesNotMatch(r.stdout, /\x1b/);
    const j = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepEqual([j.subject, j.language, j.ctags, j.found, j.reference], ['codegraph', 'C', '6.2.1', 1, { definitions: 6, byKind: { function: 5, struct: 1 }, dropped: { anonymous: 0, lambda: 0, lowerCaseClass: 0, allCapitals: 1 }, unused: { member: 1 }, otherLanguages: 0, notExercised: ['enum', 'union'], filesWithout: ['README', 'wt/w.c'] }]);
    assert.deepEqual(j.lacking.map((d: any) => `${d.file}:${d.line} ${d.kind} ${d.name}`), ['a.c:7 struct S', 'sub/c.c:1 function k', 'sub/c.c:2 function h\x1b[31m']);
    assert.deepEqual([j.heldDifferently, j.notIndexed, j.onlyTool, j.onlyToolNoLanguage, j.unknownKinds], [[{ file: 'a.c', line: 4, kind: 'function', name: 'g', tool: { kind: 'function', name: 'wrapped' } }], [{ file: 'b.c', why: 'no node', definitions: [{ file: 'b.c', line: 3, kind: 'function', name: 'p' }] }], 1, 1, { gadget: 1 }]);
    assert.match(j.adapterSha256, /^[0-9a-f]{64}$/);
  });
  check('it indexes a copy with the plain files only, and leaves nothing behind', () => {
    const r = run(args); assert.equal(r.status, 0, r.stdout + r.stderr); const [d, files] = JSON.parse(fs.readFileSync(seen, 'utf8'));
    assert.notEqual(fs.existsSync(d) || d === dir, true); assert.deepEqual(files, ['README', 'a.c', 'b.c', 'sub/c.c', 'wt/w.c']); // no .git file either: a worktree's or submodule's names the real repository
    assert.deepEqual(fs.readdirSync(t2), []);
  });
  check('git, run by a tool in the copy, obeys no repository of the sources and finds none above the copy', () => {
    const git = path.join(tmp, 'git'); const ran = path.join(tmp, 'ran'); const bare = path.join(tmp, 'bare'); const inside = path.join(tmp, 'repo/tmp'); fs.mkdirSync(inside, { recursive: true });
    spawnSync('git', ['init', '-q', path.join(tmp, 'repo')]); write(path.join(bare, 'a.c'), 'x\n');
    for (const [f, text] of Object.entries({ HEAD: 'ref: refs/heads/main\n', 'objects/k': '', 'refs/k': '', 'm.sh': `#!/bin/sh\ntouch ${ran}\n`, config: '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = ./m.sh\n' })) write(path.join(bare, f), text);
    fs.chmodSync(path.join(bare, 'm.sh'), 0o755); const here = [...args.slice(0, -1), bare]; write(file, lines(VERSION, at('a.c', 1, 'function', 'f')));
    const r = run(here, { GIT: git }); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(fs.readFileSync(git, 'utf8'), ''); assert.equal(fs.existsSync(ran), false);
    const up = run(args, { GIT: git, TMPDIR: inside }); assert.equal(up.status, 0, up.stderr); assert.equal(fs.readFileSync(git, 'utf8'), ''); write(file, lines(VERSION, ...rows));
    spawnSync('git', ['status'], { cwd: bare }); assert.equal(fs.existsSync(ran), true, 'without the settings git runs the script, so this test can fail');
  });
  check('when no file is indexed as the language, it says so', () => {
    const r = run(args, { NODES: '[]' }); assert.equal(r.status, 0); assert.match(r.stdout, /^C: not indexed by codegraph$/m); assert.match(r.stdout, /^only codegraph has: 0 definitions \(not checked: ctags misses some\)$/m); assert.match(r.stdout, /^found 0, held differently 0, lacking 0, in a file not indexed as C 6$/m);
  });
  check('a failed index prints no group and exits 1', () => {
    write(path.join(dir, 'fail.c'), ''); fs.rmSync(out, { force: true }); const r = run([...args, '--json', out]); fs.rmSync(path.join(dir, 'fail.c'));
    assert.equal(r.status, 1); assert.match(r.stderr, /codegraph.*index \?\[31mfailure/); assert.doesNotMatch(r.stdout, /found|lacking/); assert.equal(fs.existsSync(out), false); assert.deepEqual(fs.readdirSync(t2), []);
  });
  check('a snapshot that cannot be read exits 1 the same way', () => {
    const r = run(args, { NODES: 'throw' }); assert.equal(r.status, 1); assert.match(r.stderr, /codegraph.*snapshot \?\[31mlost\n$/); assert.equal(r.stdout, ''); assert.deepEqual(fs.readdirSync(t2), []);
  });
  check('an error after the index is one line and exits 1', () => {
    if (!fs.existsSync('/dev/full')) return;
    const r = run([...args, '--json', '/dev/full']); assert.equal(r.status, 1); assert.match(r.stderr, /^ENOSPC.*\n$/); assert.deepEqual(fs.readdirSync(t2), []);
  });
  check('every unusable input exits 2 with the reason, before anything is indexed', () => {
    const bad = (a: string[], why: RegExp, env = {}) => { const r = run(a, env); assert.equal(r.status, 2, `${a}: ${r.stdout}${r.stderr}`); assert.match(r.stderr, why); assert.doesNotMatch(r.stderr, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/); assert.equal(fs.existsSync(seen), false); assert.equal(r.stdout, ''); };
    const swap = (i: number, v: string) => args.map((x, k) => (k === i ? v : x));
    bad([], /usage/); bad(args.slice(0, -1), /usage/); bad([...args, 'more'], /usage/); bad([...args, '--jsno', out], /usage/); bad([...args, '--json'], /usage/); bad([...args, '--json', path.join(tmp, 'none', 'o.json')], /--json/); bad([...args, '--json', tmp], /--json/); bad([...args, '--json', ''], /usage/);
    const locked = path.join(tmp, 'locked'); fs.mkdirSync(locked); write(path.join(locked, 'o.json'), ''); fs.symlinkSync('gone', path.join(tmp, 'dangling')); fs.chmodSync(path.join(locked, 'o.json'), 0o444); fs.chmodSync(locked, 0o555); const still = path.join(tmp, 'still.json'); write(still, ''); fs.chmodSync(still, 0o444);
    for (const f of [path.join(tmp, 'dangling'), path.join(dir, 'away'), `${path.join(tmp, 'new')}/`, ...(process.getuid?.() === 0 ? [] : [path.join(locked, 'n.json'), path.join(locked, 'o.json'), still])]) bad([...args, '--json', f], /--json/);
    fs.chmodSync(locked, 0o755); const shut = path.join(dir, 'sh\x1b[31mut'); fs.mkdirSync(shut, { mode: 0 }); if (process.getuid?.() !== 0) bad(args, /sh\?\[31mut/); fs.rmdirSync(shut); for (const i of [0, 2, 4]) bad(args.filter((_, k) => k !== i && k !== i + 1), /usage/);
    bad(swap(1, path.join(tmp, 'none')), /none/); bad(swap(6, path.join(tmp, 'none')), /not a directory/); bad(swap(6, file), /not a directory/); bad(swap(3, 'JavaScript'), /compiler oracle/); bad(swap(3, 'Swift'), /no kind table/); bad(args, /no build/, { BUILD: path.join(tmp, 'none') });
    const tagsOf = (text: string, why: RegExp) => { write(file, text); bad(args, why, { BUILD: dir }); };
    tagsOf(lines(...rows), /TAG_PROGRAM_VERSION/); tagsOf(lines(VERSION, ...rows).trimEnd(), /last line/); tagsOf(lines(VERSION), /no reference definition/); tagsOf(lines(VERSION, at('gone.c', 1, 'function', 'f')), /gone\.c.*not a file/);
    tagsOf(lines(VERSION, at('link.c', 1, 'function', 'f')), /link\.c.*--links=no/); tagsOf(lines(VERSION, at('.git/config', 1, 'function', 'f')), /not a file/);
    tagsOf(lines(VERSION, at('\x1b]0;t\x07x.c', 1, 'function', 'f')), /\?\]0;t\?x\.c is not a file/); tagsOf(lines({ ...VERSION, path: '\x1b[2J5' }, ...rows), /\?\[2J5/); write(file, lines(VERSION, ...rows));
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
if (!process.exitCode) console.log(`${n}/${n} definition checks`);
