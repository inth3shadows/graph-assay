#!/usr/bin/env node
// Hermetic test of the Jelly scorer (part of `graph-assay check`): made-up programs with recordings in Jelly's
// format, made-up snapshots, one case per rule of benchmarks/jelly.ts. No fetched data and no tool is needed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADAPTER_SHARED } from '../lib/provenance.ts';
import { expectedSet, listRecordings, loadTypeScript, readRecording, score } from './jelly.ts';

const qa = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let n = 0;
const check = (name: string, fn: () => void) => { n++; try { fn(); } catch (e) { console.error(`FAIL ${name}\n${e.message}`); process.exitCode = 1; } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-jelly-test-'));
const write = (f: string, text: unknown) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof text === 'string' ? text : JSON.stringify(text)); };
const ts = loadTypeScript();

// A program is written with marks: `«f:` ... `»` around the source of a recorded function or call, named by the mark.
type Marked = { text: string; at: Record<string, string> };
function unmark(src: string): Marked {
  let text = ''; let line = 1; let col = 1; const open: [string, string][] = []; const at: Record<string, string> = {};
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '«') { const j = src.indexOf(':', i); open.push([src.slice(i + 1, j), `${line}:${col}`]); i = j; continue; }
    if (src[i] === '»') { const [name, from] = open.pop(); at[name] = `${from}:${line}:${col}`; continue; }
    text += src[i]; if (src[i] === '\n') { line++; col = 1; } else col++;
  }
  return { text, at };
}
let seq = 0;
/** Writes `files` (marked sources) and a recording whose call2fun is `calls` ([call mark, function mark]). */
function program(files: Record<string, string>, calls: [string, string][], over: Record<string, unknown> = {}) {
  const dir = path.join(tmp, `suite${++seq}`); const names = Object.keys(files); const at: Record<string, string> = {};
  names.forEach((f, i) => { const m = unmark(files[f]); write(path.join(dir, f), m.text); for (const [k, v] of Object.entries(m.at)) at[k] = `${i}:${v}`; });
  const id = (k: string) => { assert(at[k], `no mark ${k}`); return at[k]; };
  const cs = [...new Set(calls.map(([c]) => c))]; const fns = [...new Set(calls.map(([, f]) => f))];
  write(path.join(dir, 'p.json'), { entries: [names[0]], time: 'x', files: names, functions: Object.fromEntries(fns.map((f, i) => [i, id(f)])),
    calls: Object.fromEntries(cs.map((c, i) => [i, id(c)])), fun2fun: [], call2fun: calls.map(([c, f]) => [cs.indexOf(c), fns.indexOf(f)]), ignore: [], ...over });
  return dir;
}
const read = (dir: string) => readRecording(ts, dir, 'p');
/** The expected pairs as `caller -> callee` labels with their split, and what was left out. */
const expected = (files: Record<string, string>, calls: [string, string][]) => {
  const e = expectedSet(read(program(files, calls)));
  return { pairs: e.pairs.map((p) => `${p.label} (${p.how})`).sort(), leftOut: Object.fromEntries(Object.entries(e.leftOut).filter(([, v]) => v)) };
};
const one = (src: string, calls: [string, string][] = [['c', 'f']]) => expected({ 'a.js': src }, calls);

try {
  // --- the expected set: callers
  check('a call at the top level has the file as its caller; one in a function, that function', () => {
    assert.deepEqual(one('«f:function f() { «d:g()»; }»\n«g:function g() {}»\n«c:f()»;\n', [['c', 'f'], ['d', 'g']]).pairs, ['a.js -> f@1 (own)', 'f@1 -> g@2 (own)']);
  });
  check('a call in an anonymous function belongs to the named function around it, else to the file', () => {
    assert.deepEqual(one('«f:function f() {}»\nfunction g() { [1].map(() => «c:f()»); }\n[1].map(function () { «d:f()»; });\n', [['c', 'f'], ['d', 'f']]).pairs, ['a.js -> f@1 (own)', 'g@2 -> f@1 (own)']);
  });
  check('a named function inside another is a caller itself', () => {
    assert.deepEqual(one('«f:function f() {}»\nfunction g() {\n  function h() { «c:f()»; }\n  h();\n}\n').pairs, ['h@3 -> f@1 (own)']);
  });
  check('a default value\'s call belongs to the function that declares the parameter', () => {
    assert.deepEqual(one('«f:function f() {}»\nfunction g(x = «c:f()») {}\ng();\n').pairs, ['g@2 -> f@1 (own)']);
  });
  check('constructor code and field initialisers belong to the class', () => {
    assert.deepEqual(one('«f:function f() {}»\nclass C {\n  w = «d:f()»;\n  constructor() { «c:f()»; }\n}\n', [['c', 'f'], ['d', 'f']]).pairs, ['C@2 -> f@1 (own)']);
  });
  check('a call that starts where a function starts is not made by that function', () => {
    assert.deepEqual(one('const x = «c:«f:function named() {}»()»;\n').pairs, ['a.js -> named@1 (another)']);
  });

  // --- the expected set: callees by position
  check('a callee is found after export, default and static, and from async on', () => {
    assert.deepEqual(one('export /* x */ // y\n «f:function f() {}»\nexport default «g:async function g() {}»\nclass C { static «h:async h() {}» }\n«c:f()»; «d:g()»; «e:C.h()»;\n', [['c', 'f'], ['d', 'g'], ['e', 'h']]).pairs,
      ['a.js -> f@2 (own)', 'a.js -> g@3 (own)', 'a.js -> h@4 (own)']);
  });
  check('start and end must both match: the module starts at 1:1 too', () => {
    const r = one('«m:«f:function f() {}»\n«c:f()»;\n»', [['c', 'm']]);
    assert.deepEqual(r, { pairs: [], leftOut: { 'no-match': 1 } });
  });
  check('a constructor\'s position means its class', () => {
    assert.deepEqual(one('class C { «f:constructor() {}» }\n«c:new C()»;\n').pairs, ['a.js -> C@1 (class)']);
    assert.deepEqual(one('«f:class C { constructor() {} }»\n«c:new C()»;\n').pairs, ['a.js -> C@1 (class)']);
  });

  // --- the expected set: names
  for (const [name, src, want] of [
    ['a variable', 'const x = «f:() => 1»;', 'x'], ['a member', 'o.x = «f:function () {}»;', 'x'], ['a string element', 'o["x"] = «f:() => 1»;', 'x'],
    ['a property', 'const o = { x: «f:() => 1» };', 'x'], ['a string key', 'const o = { "x": «f:() => 1» };', 'x'], ['a computed string key', 'class C { «f:["x"]() {}» }', 'x'],
    ['a class field', 'class C { x = «f:() => 1»; }', 'x'], ['a private method', 'class C { «f:#x() {}» }', '#x'], ['parentheses', 'const x = ((«f:() => 1»));', 'x'],
    ['a ??= assignment', 'x ??= «f:() => 1»;', 'x'], ['a ||= assignment', 'x ||= «f:() => 1»;', 'x'], ['a &&= assignment', 'x &&= «f:() => 1»;', 'x'], ['an assignment inside an object', 'const o = { k: x = «f:() => 1» };', 'x'], ['an assignment inside an assigned list', 'z = [x = «f:() => 1»];', 'x'], ['an assignment to a member of a list', '[1, 2].x = «f:() => 1»;', 'x'], ['its own name first', 'const y = «f:function x() {}»;', 'x']]) {
    check(`a callee takes its name from ${name}`, () => assert.deepEqual(one(`${src}\n«c:go()»;\n`), { pairs: [`a.js -> ${want}@1 (another)`], leftOut: {} }));
  }
  check('as, satisfies and ! are seen through', () => {
    assert.deepEqual(expected({ 'a.ts': 'const x = («f:function () {}» as any)!;\nconst y = «g:function () {}» satisfies unknown;\n«c:x()»; «d:y()»;\n' }, [['c', 'f'], ['d', 'g']]).pairs, ['a.ts -> x@1 (own)', 'a.ts -> y@2 (own)']);
  });
  for (const [name, src, why] of [
    ['a number element', 'arguments[0] = «f:() => 1»;', 'no-static-name'], ['a number key', 'const o = { 0: «f:() => 1» };', 'no-static-name'], ['a computed key', 'const o = { «f:[k + 1]() {}» };', 'no-static-name'],
    ['a template key', 'const o = { «f:[`k`]() {}» };', 'no-static-name'], ['a variable element', 'o[k] = «f:() => 1»;', 'no-static-name'],
    ['an argument', 'go(«f:() => 1»);', 'anonymous'], ['a parameter\'s default', 'function g(x = «f:() => 1») {}', 'anonymous'], ['a destructuring default', 'const { x = «f:() => 1» } = o;', 'anonymous'],
    ['a default in an assignment pattern', '[x = «f:() => 1»] = o;', 'anonymous'], ['a default behind a spread', '[...[x = «f:() => 1»]] = o;', 'anonymous'], ['a default in a for-of pattern', 'for ([x = «f:() => 1»] of o) ;', 'anonymous'], ['a default in a nested assignment pattern', '({ a: x = «f:() => 1» } = o);', 'anonymous']]) {
    check(`${name} gives a callee no name: left out as ${why}`, () => assert.deepEqual(one(`${src}\n«c:go()»;\n`), { pairs: [], leftOut: { [why]: 1 } }));
  }

  // --- the expected set: pairs, reasons, split
  check('pairs are distinct by position, not by name; several calls of one pair are one', () => {
    const r = one('class A { «f:m() {}» }\nclass B { «g:m() {}» }\n«c:a.m()»; «d:a.m()»; «e:b.m()»;\n', [['c', 'f'], ['d', 'f'], ['e', 'g']]);
    assert.deepEqual(r.pairs, ['a.js -> m@1 (own)', 'a.js -> m@2 (own)']);
  });
  check('a call recorded twice with one callee is left out once', () => assert.deepEqual(one('go(«f:() => 1»);\n«c:go()»;\n', [['c', 'f'], ['c', 'f']]).leftOut, { anonymous: 1 }));
  check('an end in node_modules leaves the call out, whichever end and before any other reason', () => {
    const files = { 'a.js': '«f:function f() {}»\n«c:lib()»;\n', 'node_modules/l/index.js': 'module.exports = «g:() => 1»;\nfunction lib(cb) { «d:cb()»; }\n' };
    assert.deepEqual(expected(files, [['c', 'g'], ['d', 'f'], ['d', 'g']]), { pairs: [], leftOut: { 'node_modules': 3 } });
  });
  check('a node_modules directory below another one counts too', () => assert.deepEqual(expected({ 'a.js': '«c:f()»;\n', 'lib/node_modules/l.js': '«f:function f() {}»\n' }, [['c', 'f']]).leftOut, { node_modules: 1 }));
  check('split: own name when any recorded call ends in it, else another way; a class is its own group', () => {
    const src = '«f:function f() {}»\n«k:class K {}»\nconst t = f;\n';
    assert.deepEqual(one(`${src}«c:t()»;\n`).pairs, ['a.js -> f@1 (another)']);
    assert.deepEqual(one(`${src}«c:f.call()»;\n`).pairs, ['a.js -> f@1 (another)']);
    assert.deepEqual(one('exports.y = «f:function f() {}»;\n«c:lib.y()»;\n').pairs, ['a.js -> f@1 (another)'], 'the name it is assigned to is not its own');
    assert.deepEqual(one('function f() { return o.f; }\nconst o = { «f:f() {}» };\n«c:f()()»;\n').pairs, ['a.js -> f@2 (another)'], 'f()() is not f()');
    assert.deepEqual(one(`${src}((«c:f)())»;\n`).pairs, ['a.js -> f@1 (own)'], 'a range with one parenthesis of a pair');
    assert.deepEqual(one(`${src}«c:f(1)» + 1;\n`.replace('(1)»', '»(1)')).pairs, ['a.js -> f@1 (own)'], 'a range that holds only the start of the call');
    assert.deepEqual(one(`${src}«c:o[v]()»;\n`).pairs, ['a.js -> f@1 (another)']);
    assert.deepEqual(one(`${src}«c:t()»; «d:o.f()»;\n`, [['c', 'f'], ['d', 'f']]).pairs, ['a.js -> f@1 (own)']);
    assert.deepEqual(one(`${src}«c:t(o.f())»;\n`).pairs, ['a.js -> f@1 (another)'], 'a call among the arguments is another call');
    assert.deepEqual(one(`${src}«c:(f)()»;\n`).pairs, ['a.js -> f@1 (own)']);
    assert.deepEqual(one(`${src}«c:f\`x\`»;\n`).pairs, ['a.js -> f@1 (own)']);
    assert.deepEqual(one(`${src}«c:new K()»;\n`, [['c', 'k']]).pairs, ['a.js -> K@2 (class)']);
  });

  // --- what counts as a recording, and what is an error
  const ok = { 'a.js': '«f:function f() {}»\n«c:f()»;\n' };
  check('a recording is a JSON file with a program of its name beside it', () => {
    const dir = path.join(tmp, 'list');
    for (const f of ['a.js', 'a.json', 'b.mjs', 'b.json', 'a-patterns.json', 'package.json', 'c.js', 'sub/d.js', 'sub/d.json']) write(path.join(dir, f), '{}');
    assert.deepEqual(listRecordings(dir), ['a', 'b']);
  });
  check('a good recording reads, with fields it does not need', () => assert.equal(expectedSet(read(program(ok, [['c', 'f']]))).pairs.length, 1));
  for (const [name, over, why] of [
    ['a missing field', { call2fun: undefined }, /call2fun/], ['an array for an object', { calls: [] , functions: null }, /functions/], ['a non-empty ignore', { ignore: ['0:1:1:1:2'] }, /ignore/],
    ['an absolute path', { files: ['/etc/hostname'] }, /hostname/], ['a path out of the suite', { files: ['../x.js'] }, /\.\.\/x\.js/], ['a path not in its plain form', { files: ['./a.js'] }, /\.\/a\.js/], ['a hidden ..', { files: ['a/../a.js'] }, /a\/\.\.\/a\.js/], ['a missing file', { files: ['gone.js'] }, /gone\.js/],
    ['a call number it does not have', { call2fun: [[7, 0]] }, /call2fun/], ['a function number it does not have', { call2fun: [[0, 7]] }, /call2fun/], ['a position that is none', { calls: { 0: '0:1' } }, /0:1/],
    ['a file number it does not have', { calls: { 0: '4:1:1:1:2' } }, /4:1:1:1:2/], ['a column 0', { calls: { 0: '0:2:0:2:4' } }, /0:2:0:2:4/], ['a bad position no call uses', { functions: { 0: '0:1:1:1:16', 5: 'zzz' } }, /zzz/], ['a bad call position no call uses', { calls: { 0: '0:2:1:2:4', 5: '0:1:1:1:9' } }, /no call/], ['a third part in a call2fun entry', { call2fun: [[0, 0, 0]] }, /call2fun/], ['a call position past the end of the file', { calls: { 0: '0:9:1:9:4' } }, /0:9:1:9:4/], ['a call position with no call', { calls: { 0: '0:1:1:1:9' } }, /no call/]] as [string, Record<string, unknown>, RegExp][]) {
    check(`an error, not a skip: ${name}`, () => assert.throws(() => expectedSet(read(program(ok, [['c', 'f']], over))), why));
  }
  check('an error, not a skip: a file that is a link, or lies behind one', () => {
    const dir = program(ok, [['c', 'f']]); fs.renameSync(path.join(dir, 'a.js'), path.join(dir, 'real.js')); fs.symlinkSync('real.js', path.join(dir, 'a.js'));
    assert.throws(() => read(dir), /a\.js.*link/);
    const behind = program({ 'd/a.js': ok['a.js'] }, [['c', 'f']]); fs.renameSync(path.join(behind, 'd'), path.join(behind, 'e')); fs.symlinkSync('e', path.join(behind, 'd'));
    assert.throws(() => read(behind), /d\/a\.js.*link/);
    const rec = program(ok, [['c', 'f']]); fs.renameSync(path.join(rec, 'p.json'), path.join(rec, 'q')); fs.symlinkSync('q', path.join(rec, 'p.json'));
    assert.throws(() => read(rec), /p\.json.*link/);
  });

  // --- matching
  type N = [id: string, kind: string, name: string, start: number, end: number, file?: string];
  type E = [src: string, dst: string, kind?: string, provenance?: string];
  const snap = (nodes: N[], edges: E[]) => ({
    nodes: [['F', 'file', 'a.js', 1, 99] as N, ...nodes].map(([id, kind, name, start, end, file]) => ({ id, kind, name, file: file ?? 'a.js', start, end })),
    edges: edges.map(([src, dst, kind, provenance]) => ({ src, dst, kind: kind ?? 'calls', provenance: provenance ?? null })) });
  /** Labels of the pairs hit, and of those only a guess satisfies. */
  const hits = (src: string, calls: [string, string][], nodes: N[], edges: E[], files: Record<string, string> = {}) => {
    const r = score(expectedSet(read(program({ 'a.js': src, ...files }, calls))), snap(nodes, edges));
    return { hit: r.filter((p) => p.verdict === 'hit').map((p) => p.label), guess: r.filter((p) => p.verdict === 'guess').map((p) => p.label) };
  };
  const base = '«f:function f() {}»\nfunction g() { «c:f()»; }\n';
  const bn: N[] = [['f', 'function', 'f', 1, 1], ['g', 'function', 'g', 2, 2]];
  const hit = (...a: Parameters<typeof hits>) => hits(...a).hit.length;
  check('a calls or instantiates edge from caller to callee is a hit; another kind is not', () => {
    assert.deepEqual(hits(base, [['c', 'f']], bn, [['g', 'f']]), { hit: ['g@2 -> f@1'], guess: [] });
    assert.equal(hit(base, [['c', 'f']], bn, [['g', 'f', 'instantiates']]), 1);
    assert.equal(hit(base, [['c', 'f']], bn, [['g', 'f', 'references']]), 0);
    assert.equal(hit(base, [['c', 'f']], bn, [['f', 'g']]), 0);
    assert.equal(hit(base, [['c', 'f']], bn, [['F', 'f']]), 0);
  });
  check('an edge with a provenance is a guess, never a hit, and not counted twice', () => {
    assert.deepEqual(hits(base, [['c', 'f']], bn, [['g', 'f', 'calls', 'heuristic']]), { hit: [], guess: ['g@2 -> f@1'] });
    assert.deepEqual(hits(base, [['c', 'f']], bn, [['g', 'f', 'calls', 'heuristic'], ['g', 'f']]), { hit: ['g@2 -> f@1'], guess: [] });
  });
  check('an edge recorded at its target\'s own first line is no call (SPEC §3)', () => {
    const src = 'go(«f:function f() {}»);\nfunction g() { «c:f()»; }\n';
    const r = (line: number | null, target = 'f') => score(expectedSet(read(program({ 'a.js': src, 'b.js': '' }, [['c', 'f']]))), { ...snap([['f', 'function', 'f', 1, 1], bn[1], ['b', 'function', 'b', 1, 1, 'b.js']], []), edges: [{ src: 'g', dst: target, kind: 'calls', line }] })[0].verdict;
    assert.equal(r(1), 'miss'); assert.equal(r(2), 'hit'); assert.equal(r(null), 'hit');
    const far = expectedSet(read(program({ 'a.js': '«c:f()»;\n', 'b.js': '«f:function f() {}»\n' }, [['c', 'f']])));
    assert.equal(score(far, { nodes: [{ id: 'F', kind: 'file', name: 'a.js', file: 'a.js', start: 1, end: 1 }, { id: 'f', kind: 'function', name: 'f', file: 'b.js', start: 1, end: 1 }], edges: [{ src: 'F', dst: 'f', kind: 'calls', line: 1 }] })[0].verdict, 'hit', 'the same line of another file');
  });
  check('a target node needs the file, the name and a span over the name\'s line', () => {
    const at = (t: N) => hit(base, [['c', 'f']], [bn[1], t], [['g', 'f']], { 'b.js': '' });
    assert.equal(at(['f', 'function', 'f', 1, 1, 'b.js']), 0); assert.equal(at(['f', 'function', 'x', 1, 1]), 0);
    assert.equal(at(['f', 'function', 'f', 2, 2]), 0); assert.equal(at(['f', 'function', 'f', 1, 2]), 1);
  });
  check('an import or a file node never stands for a function', () => {
    assert.equal(hit(base, [['c', 'f']], [bn[1], ['f', 'import', 'f', 1, 1]], [['g', 'f']]), 0);
    assert.equal(hit(base, [['c', 'f']], [bn[1], ['f', 'file', 'f', 1, 1]], [['g', 'f']]), 0);
  });
  check('names: quotes and brackets are stripped, the last part of a dotted name counts', () => {
    const src = 'o.f = «f:() => 1»;\nfunction g() { «c:o.f()»; }\n';
    for (const name of ['f', '"f"', "['f']", 'o.f', 'o["x"].f', 'A.prototype.f']) assert.equal(hit(src, [['c', 'f']], [bn[1], ['f', 'function', name, 1, 1]], [['g', 'f']]), 1, name);
    for (const name of ['of', 'f.x', 'o']) assert.equal(hit(src, [['c', 'f']], [bn[1], ['f', 'function', name, 1, 1]], [['g', 'f']]), 0, name);
  });
  check('names: a string key with a dot in it is one name', () => {
    const src = 'o["x.y"] = «f:() => 1»;\nfunction g() { «c:o["x.y"]()»; }\n';
    for (const [name, want] of [['x.y', 1], ['"x.y"', 1], ['y', 0]] as [string, number][]) assert.equal(hit(src, [['c', 'f']], [bn[1], ['f', 'function', name, 1, 1]], [['g', 'f']]), want, name);
  });
  check('a named function expression assigned to another name answers to both', () => {
    const src = 'exports.y = «f:function f() {}»;\nfunction g() { «c:f()»; }\n';
    for (const name of ['f', 'y', 'exports.y']) assert.equal(hit(src, [['c', 'f']], [bn[1], ['f', 'function', name, 1, 1]], [['g', 'f']]), 1, name);
  });
  check('a function named by an assignment may start at the assignment or at its own first line', () => {
    const src = 'const f =\n  «f:() => {\n  }»;\nfunction g() { «c:f()»; }\n'; const g: N = ['g', 'function', 'g', 4, 4];
    assert.equal(hit(src, [['c', 'f']], [g, ['f', 'function', 'f', 1, 3]], [['g', 'f']]), 1);
    assert.equal(hit(src, [['c', 'f']], [g, ['f', 'function', 'f', 2, 3]], [['g', 'f']]), 1);
    assert.equal(hit(src, [['c', 'f']], [g, ['f', 'variable', 'f', 1, 1]], [['g', 'f']]), 0);
  });
  check('of two functions of one name, one inside the other, each node stands for its own', () => {
    const src = 'function g() { «c:f()»; «d:o.f()»; }\n«f:function f() {\n  o = { «h:f() {}» };\n}»\n';
    const nodes: N[] = [['g', 'function', 'g', 1, 1], ['f', 'function', 'f', 2, 4], ['h', 'method', 'f', 3, 3]];
    assert.deepEqual(hits(src, [['c', 'f'], ['d', 'h']], nodes, [['g', 'f']]).hit, ['g@1 -> f@2']);
    assert.deepEqual(hits(src, [['c', 'f'], ['d', 'h']], nodes, [['g', 'h']]).hit, ['g@1 -> f@3']);
  });
  check('a class is held by its node or by its constructor\'s, as callee and as caller', () => {
    const src = '«f:class K {\n  constructor() { «c:g()»; }\n  m() {}\n}»\n«g:function g() { «d:new K()»; }»\n';
    const nodes: N[] = [['K', 'class', 'K', 1, 4], ['ctor', 'method', 'constructor', 2, 2], ['m', 'method', 'm', 3, 3], ['g', 'function', 'g', 5, 5]];
    const calls: [string, string][] = [['c', 'g'], ['d', 'f']];
    for (const k of ['K', 'ctor']) assert.equal(hit(src, calls, nodes, [['g', k], [k, 'g']]), 2, k);
    assert.equal(hit(src, calls, nodes, [['g', 'm'], ['m', 'g']]), 0);
  });
  check('a constructor node never stands for a class around its own', () => {
    const src = '«f:class K {\n  m() { return class { constructor() {} }; }\n}»\n«c:new K()»;\n';
    assert.equal(hit(src, [['c', 'f']], [['ctor', 'method', 'constructor', 2, 2]], [['F', 'ctor']]), 0);
  });
  check('the constructor of an anonymous class stands for nothing: its edge comes from the definition around it', () => {
    const src = '«f:function f() {}»\nfunction g() {\n  return mk(class {\n    constructor() { «c:f()»; }\n  });\n}\n';
    assert.deepEqual(hits(src, [['c', 'f']], [bn[0], ['g', 'function', 'g', 2, 6], ['k', 'method', 'constructor', 4, 4]], [['k', 'f']]).hit, ['g@2 -> f@1']);
  });
  check('... also when a named class with a constructor lies inside it', () => {
    const src = '«f:function f() {}»\nmk(class {\n  constructor() {\n    «k:class K { constructor() {} }»\n    «d:new K()»;\n    «c:f()»;\n  }\n});\n'; const calls: [string, string][] = [['c', 'f'], ['d', 'k']];
    const nodes: N[] = [bn[0], ['outer', 'method', 'constructor', 3, 7], ['K', 'class', 'K', 4, 4]];
    assert.deepEqual(hits(src, calls, nodes, [['F', 'outer']]).hit, []);
    assert.deepEqual(hits(src, calls, nodes, [['outer', 'K'], ['outer', 'f']]).hit, ['a.js -> f@1', 'a.js -> K@4']);
  });
  check('a name is held at its own line, not at the first line of its function', () => {
    const src = '«f:function\n  f() {}»\nfunction g() { «c:f()»; }\n'; const g: N = ['g', 'function', 'g', 3, 3];
    assert.equal(hit(src, [['c', 'f']], [g, ['f', 'function', 'f', 2, 2]], [['g', 'f']]), 1);
    assert.equal(hit(src, [['c', 'f']], [g, ['f', 'function', 'f', 1, 1]], [['g', 'f']]), 0);
  });
  check('an edge from a node that is no function comes from the definition around it, else from the file', () => {
    const src = '«f:function f() {}»\nclass K {\n  w = «c:f()»;\n}\nconst r = «d:f()»;\n'; const calls: [string, string][] = [['c', 'f'], ['d', 'f']];
    const nodes: N[] = [['f', 'function', 'f', 1, 1], ['K', 'class', 'K', 2, 4], ['w', 'property', 'w', 3, 3], ['r', 'constant', 'r', 5, 5]];
    assert.deepEqual(hits(src, calls, nodes, [['w', 'f']]).hit, ['K@2 -> f@1']);
    assert.deepEqual(hits(src, calls, nodes, [['r', 'f']]).hit, ['a.js -> f@1']);
  });
  check('a variable whose value is a function is that function, not the file', () => {
    const src = '«f:function f() {}»\nconst g = () => «c:f()»;\n«d:f()»;\n'; const calls: [string, string][] = [['c', 'f'], ['d', 'f']];
    assert.deepEqual(hits(src, calls, [bn[0], ['g', 'variable', 'g', 2, 2]], [['g', 'f']]).hit, ['g@2 -> f@1']);
  });
  check('on one line, the place of a node\'s name decides what is around it', () => {
    const src = '«f:function f() {}»\nconst o = { m() {} }, r = «c:f()»;\nexport class K { w = «d:f()» }\n'; const calls: [string, string][] = [['c', 'f'], ['d', 'f']];
    assert.deepEqual(hits(src, calls, [bn[0], ['o', 'constant', 'o', 2, 2]], [['o', 'f']]).hit, ['a.js -> f@1']);
    assert.deepEqual(hits(src, calls, [bn[0], ['w', 'field', 'w', 3, 3]], [['w', 'f']]).hit, ['K@3 -> f@1']);
  });

  check('a node for an anonymous function is no caller itself: the definition around its line is', () => {
    const src = '«f:function f() {}»\nfunction g() { [1].map(() => «c:f()»); }\n';
    assert.deepEqual(hits(src, [['c', 'f']], [...bn, ['x', 'function', '<anonymous>', 2, 2]], [['x', 'f']]).hit, ['g@2 -> f@1']);
    const late = '«f:function f() {}»\nexport const g = (xs) => xs.map((x) => {\n  return «c:f()»;\n});\n';
    assert.deepEqual(hits(late, [['c', 'f']], [bn[0], ['x', 'function', '<anonymous>', 2, 4]], [['x', 'f']]).hit, ['g@2 -> f@1']);
  });
  check('a node whose name is not on its first line comes from the named function that starts there, when no unnamed one does', () => {
    const src = '«f:function f() {}»\nconst o = {\n  foo() { return «c:f()»; },\n};\nfunction a() {} [1].map(() => «d:f()»);\n'; const calls: [string, string][] = [['c', 'f'], ['d', 'f']];
    assert.deepEqual(hits(src, calls, [bn[0], ['x', 'method', 'anonymous_2_2', 3, 3]], [['x', 'f']]).hit, ['foo@3 -> f@1']);
    assert.deepEqual(hits(src, calls, [bn[0], ['x', 'function', 'anonymous_4_2', 5, 5]], [['x', 'f']]).hit, ['a.js -> f@1']);
  });
  check('a node\'s name is looked up as text, as a whole word; a span past the end of the file is no error', () => {
    const src = '«f:function f() {}»\nconst o = { $w() {} }; class K { $ = «c:f()» }\nconst p = { ab() {}, ba() {} }; class L { a = «d:f()» }\n'; const calls: [string, string][] = [['c', 'f'], ['d', 'f']];
    assert.deepEqual(hits(src, calls, [bn[0], ['x', 'field', '$', 2, 2]], [['x', 'f']]).hit, ['K@2 -> f@1']);
    assert.deepEqual(hits(src, calls, [bn[0], ['x', 'field', 'a', 3, 3]], [['x', 'f']]).hit, ['L@3 -> f@1']);
    assert.deepEqual(hits('«f:function f() {}»\n«c:f()»;\nfunction g() { let x; }\n', [['c', 'f']], [bn[0], ['x', 'field', 'x', 70, 71]], [['x', 'f']]).hit, ['a.js -> f@1']);
  });

  // --- the command
  const fake = path.join(tmp, 'qa');
  for (const f of [...ADAPTER_SHARED, 'lib/spec.ts', 'lib/package.json', 'benchmarks/jelly.ts', 'benchmarks/package.json']) write(path.join(fake, f), fs.readFileSync(path.join(qa, f), 'utf8'));
  write(path.join(fake, 'lib/subjects/codegraph.ts'), '// stub\n');
  // The stub records what it was asked to index, fails on a program that has fail.js, and otherwise answers one edge, file -> f.
  write(path.join(fake, 'lib/subjects/index.ts'), `import * as fs from 'node:fs'; import * as path from 'node:path';
const files = (d) => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(d, path.join(e.parentPath, e.name))).sort();
export const buildFor = (s, b) => b;
export const subject = (name) => ({ name,
  index: (dir) => { fs.appendFileSync(process.env.SEEN, JSON.stringify(files(dir)) + '\\n'); return fs.existsSync(path.join(dir, 'fail.js')) ? { ok: false, status: 1, output: 'synthetic index failure' } : { ok: true, status: 0, output: '' }; },
  snapshot: () => ({ nodes: [{ id: 'F', kind: 'file', name: 'a.js', file: 'a.js', start: 1, end: 9 }, { id: 'f', kind: 'function', name: 'f', file: 'a.js', start: 1, end: 1 }], edges: [{ kind: 'calls', src: 'F', dst: 'f', line: 2, provenance: null }] }) });
`);
  const bench = path.join(tmp, 'bench'); const suite = (s: string, name: string, files: Record<string, string>, calls: [string, string][]) => {
    const dir = program(files, calls);
    for (const f of Object.keys(files)) write(path.join(bench, 'tests', s, f), fs.readFileSync(path.join(dir, f), 'utf8'));
    write(path.join(bench, 'tests', s, `${name}.js`), ''); fs.copyFileSync(path.join(dir, 'p.json'), path.join(bench, 'tests', s, `${name}.json`));
  };
  const two = { 'a.js': '«f:function f() { «d:g()»; }»\n«c:f()»;\n«g:function g() {}»\n', 'node_modules/l/i.js': '1;\n' };
  suite('micro', 'good', two, [['c', 'f'], ['d', 'g']]);
  write(path.join(bench, 'tests/micro/timers.js'), ''); write(path.join(bench, 'tests/micro/timers.json'), { modules: [], fun2fun: [] });
  suite('approx', 'other', two, [['c', 'f']]);
  const build = path.join(tmp, 'build.js'); write(build, ''); const seen = path.join(tmp, 'seen'); const out = path.join(tmp, 'out.json');
  const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [path.join(fake, 'benchmarks/jelly.ts'), ...args], { encoding: 'utf8', env: { ...process.env, JELLY_DIR: bench, SEEN: seen, NODE_NO_WARNINGS: '1', ...env } });
  check('without typescript the command exits 2 and says what to run', () => {
    const r = run([build]); assert.equal(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /typescript.*npm ci/);
  });
  fs.mkdirSync(path.join(fake, 'node_modules')); fs.symlinkSync(path.join(qa, 'node_modules/typescript'), path.join(fake, 'node_modules/typescript'));
  check('a run scores both suites, prints the split and the size and hash of the expected set, and exits 0', () => {
    const r = run([build, '--json', out]); assert.equal(r.status, 0, r.stdout + r.stderr);
    const j = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepEqual([j.suites.micro.hit, j.suites.micro.expected, j.suites.approx.hit, j.suites.approx.expected], [1, 2, 1, 1]);
    assert.match(r.stdout, /^micro +1 +1\/2 /m); assert.match(r.stdout, /own name +another way +class/); assert.match(r.stdout, /miss +f@1 -> g@3/);
    assert.match(r.stdout, new RegExp(`expected set: 3 pairs, sha256 ${j.expectedSha256}`));
    assert.deepEqual(j.only, []);
  });
  check('each recording is indexed in a directory holding exactly its files, node_modules ones too', () => {
    assert.deepEqual(fs.readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), [['a.js', 'node_modules/l/i.js'], ['a.js', 'node_modules/l/i.js']]);
  });
  check('the expected set does not depend on the subject', () => {
    const a = run(['--subject', 'x', build]).stdout.match(/expected set: .*/)[0]; assert.equal(a, run(['--subject', 'y', build]).stdout.match(/expected set: .*/)[0]);
  });
  check('a suite or a program can be named; a wrong name, or timers, exits 2', () => {
    for (const a of ['micro', 'approx/other']) assert.equal(run([build, a]).status, 0, a);
    for (const a of ['macro', 'micro/nope', 'micro/goo', 'toString', '__proto__']) { const r = run([build, 'approx', a]); assert.equal(r.status, 2, a); assert.match(r.stderr, new RegExp(`unknown.*${a}`)); }
    const t = run([build, 'micro/timers']); assert.equal(t.status, 2); assert.match(t.stderr, /timers.*another format/);
  });
  check('an index that fails counts its pairs as misses and the run exits 1', () => {
    suite('micro', 'broken', { ...two, 'fail.js': '1;\n' }, [['c', 'f'], ['d', 'g']]);
    const r = run([build, '--json', out]); assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stdout, /ERROR +micro\/broken: synthetic index failure/);
    const j = JSON.parse(fs.readFileSync(out, 'utf8')); assert.deepEqual([j.suites.micro.hit, j.suites.micro.expected, j.suites.micro.errors], [1, 4, 1]);
    fs.rmSync(path.join(bench, 'tests/micro/broken.json'));
  });
  check('a bad recording stops the run before anything is indexed, exit 2', () => {
    write(path.join(bench, 'tests/approx/bad.js'), ''); write(path.join(bench, 'tests/approx/bad.json'), { files: [] }); fs.rmSync(seen);
    const r = run([build]); assert.equal(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /approx\/bad/); assert(!fs.existsSync(seen));
  });
  check('the printed table: totals, the split, guess-only pairs and the calls left out; nothing is left in the temporary directory', () => {
    const b2 = path.join(tmp, 'bench2'); const t2 = path.join(tmp, 'tmpdir'); fs.mkdirSync(t2);
    const save = (s: string, files: Record<string, string>, calls: [string, string][]) => { const dir = program(files, calls); for (const f of Object.keys(files)) write(path.join(b2, 'tests', s, f), fs.readFileSync(path.join(dir, f), 'utf8')); fs.copyFileSync(path.join(dir, 'p.json'), path.join(b2, 'tests', s, 'a.json')); };
    const src = '«f:function f() {}»\n«c:f()»;\n«g:class K {}»\n«d:new K()»;\n«h:function h() {}»\n«e:t()»;\ngo(«i:() => 1»); «j:x()»;\no[1] = «k:() => 1»;\n';
    save('micro', { 'a.js': src }, [['c', 'f'], ['d', 'g'], ['e', 'h'], ['j', 'i'], ['j', 'k']]); save('approx', { 'a.js': src }, [['c', 'f']]);
    const snapshot = { nodes: [['F', 'file', 'a.js', 1, 9], ['f', 'function', 'f', 1, 1], ['K', 'class', 'K', 3, 3], ['h', 'function', 'h', 5, 5]].map(([id, kind, name, start, end]) => ({ id, kind, name, file: 'a.js', start, end })),
      edges: [['f', null], ['K', null], ['h', 'guess']].map(([dst, provenance]) => ({ kind: 'calls', src: 'F', dst, line: null, provenance })) };
    const index = path.join(fake, 'lib/subjects/index.ts'); const old = fs.readFileSync(index, 'utf8');
    write(index, old.replace(/snapshot: [^]*$/, `snapshot: () => (${JSON.stringify(snapshot)}) });\n`));
    const r = run([build], { JELLY_DIR: b2, TMPDIR: t2 }); write(index, old);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^micro +1 +2\/3 +67% +1\/1 +0\/1 +1\/1 +1$/m); assert.match(r.stdout, /^approx +1 +1\/1 +100% +1\/1 +0\/0 +0\/0 +0$/m);
    assert.match(r.stdout, /^micro +node_modules 0, no-match 0, anonymous 1, no-static-name 1$/m); assert.match(r.stdout, /guess a\.js -> h@5/);
    assert.deepEqual(fs.readdirSync(t2).filter((f) => f.startsWith('cg-jelly')), []);
  });
  check('no checkout, or no build, exits 2', () => {
    assert.equal(run([build], { JELLY_DIR: path.join(tmp, 'nowhere') }).status, 2); assert.equal(run([]).status, 2); assert.equal(run([path.join(tmp, 'nobuild')]).status, 2);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
if (!process.exitCode) console.log(`${n}/${n} Jelly scorer checks`);
