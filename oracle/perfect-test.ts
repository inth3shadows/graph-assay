#!/usr/bin/env node
// Self-test of how Rust is scored (#368), on the small programs in oracle/test/, without Rust or Docker: a graph made from the
// index itself scores 100% on both tracks, one wrong edge costs exactly that edge, and the calls that ran (recorded.txt), taken
// as a tool's graph, are wrong only where a rule names another function than the one that ran.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadScip } from '../lib/scip.ts';
import { perfectGraph, scoreGraph, scorePerfect } from './perfect.ts';
import { plainPath } from './rust-rules.ts';

let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
const programs = path.join(import.meta.dirname, 'test', 'rust'); const cases = path.join(import.meta.dirname, 'test', 'rust-forward');
const indexOf = (dir: string) => path.join(dir, 'index.scip.json');

for (const dir of [programs, cases]) {
  const name = path.basename(dir);
  check(`${name}: a perfect graph is right everywhere, with columns and without`, () => {
    for (const columns of [true, false]) {
      const { good, counts, odd } = scorePerfect(indexOf(dir), dir, { columns });
      assert.deepEqual([good, odd], [true, []], `${JSON.stringify(counts)}, columns: ${columns}`); assert.ok(counts.right > 0 && counts.unscored > 0);
    }
  });
  check(`${name}: with one edge moved to another function, that edge is lost and nothing else`, () => {
    const { counts: { right } } = scorePerfect(indexOf(dir), dir);
    for (const wrong of [1, right >> 1, right]) {
      const { good, counts, moved, odd } = scorePerfect(indexOf(dir), dir, { wrong });
      assert.ok(moved && good, `${moved}: ${JSON.stringify(counts)}`); assert.deepEqual([counts.ok, counts.wrong, counts.found], [right - 1, 1, right - 1]);
      assert.equal(new Set(odd.map((s) => s.site)).size, 1, 'both tracks lose it at the same place');
    }
  });
}

check('a `const` that a pattern names is not taken for a call through it', () => {
  assert.equal(scorePerfect(indexOf(cases), cases).skipped['rust-fn-pointer'], 1, 'POINTER() alone, not `m @ LIMIT`');
});

check('a path is read as plain names, in the text and in what a subject gives', () => {
  for (const [path, plain] of [['P::parse', 'P::parse'], ['r#mod::r#fn', 'mod::fn'], ['P::<i32>::parse', 'P::parse'], ['Any<i32>::make', 'Any::make'], ['x.parse::<Vec<i32>>', 'x.parse'],
    ['<P>::parse', 'P::parse'], ['<P as Into<Vec<i32>>>::into', 'P::into'], ['P::<fn(i32) -> i32>::parse', 'P::parse'], ['a.b', 'a.b']]) assert.equal(plainPath(path), plain);
});

check('what an attribute calls has no answer: a pair of the function under it is not wrong, though its body calls another of the name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-attribute-'));
  try {
    const lines = ['pub fn make() -> i32 { 1 }', 'pub mod b { pub fn make() -> i32 { 2 } }', '#[case(make())]', 'fn parses() { b::make(); }', '']; fs.mkdirSync(path.join(dir, 'src')); fs.writeFileSync(path.join(dir, 'src/lib.rs'), lines.join('\n'));
    const one = [0, 0, 26]; const two = [1, 12, 38]; // a reference has the range of what it means
    const symbol = (name: string) => `rust-analyzer cargo x 0.1.0 lib/${name}().`;
    const at = (line: number, token: string, name: string, role: 0 | 1, item: number[]) => { const a = lines[line].indexOf(token); return { symbol: symbol(name), range: [line, a, a + token.length], symbol_roles: role, enclosing_range: item }; };
    const index = { metadata: { tool_info: { name: 'rust-analyzer', version: '0' }, text_document_encoding: 1 }, documents: [{ language: 'rust', relative_path: 'src/lib.rs', position_encoding: 1,
      occurrences: [at(0, 'make', 'make', 1, one), at(1, 'make', 'b/make', 1, two), at(2, 'make', 'make', 0, one), at(3, 'parses', 'parses', 1, [2, 0, 3, 26]), at(3, 'make', 'b/make', 0, two)] }] };
    const scip = path.join(dir, 'index.scip.json'); fs.writeFileSync(scip, JSON.stringify(index));
    const { snapshot } = perfectGraph(loadScip(scip), dir); const { pairs, noAnswer } = scoreGraph(snapshot, scip, dir);
    assert.equal(noAnswer.attribute, 1); assert.deepEqual(pairs.list.map((p) => `${p.callee.split(' ').at(-1)} ${p.state}`), ['lib/b/make(). matched', 'lib/make(). silent']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

check('a raw name that the subject could not resolve is the name', () => {
  const { snapshot } = perfectGraph(loadScip(indexOf(cases)), cases); const gone = snapshot.edges.find((e) => e.ref === 'r#match'); assert.ok(gone);
  assert.deepEqual(snapshot.nodes.filter((n) => n.name === 'self'), [], 'a typed `self` before an assigned closure is no closure');
  snapshot.edges = snapshot.edges.filter((e) => e !== gone); (snapshot.unresolved as any[]).push({ file: 'src/lib.rs', name: 'r#match', line: gone.line, col: null, kind: 'calls' });
  assert.deepEqual(scoreGraph(snapshot, indexOf(cases), cases).calls.filter((c) => c.site.endsWith(`:${gone.line}`)).map((c) => c.key.split('|')[1]), ['unresolved-ref']);
});

check('regen.ts, which makes the inputs of the other languages, passes over a Rust case', () => {
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'test', 'regen.ts'), path.join(import.meta.dirname, 'oracle.ts'), 'rust-forward', 'rust-missing'], { encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout.trim().split('\n')], [0, ['rust-forward: rust-regen.ts makes its inputs', "rust-missing: reuses rust-forward's inputs"]], r.stderr);
});

check('what ran is right, unless a rule names another function than the one that ran', () => {
  const { snapshot } = perfectGraph(loadScip(indexOf(programs)), programs, { columns: false });
  const functions = snapshot.nodes.filter((x) => x.kind === 'function');
  const lines = fs.readFileSync(path.join(programs, 'recorded.txt'), 'utf8').trim().split('\n');
  const nowhere: string[] = [];
  const text = (site: string) => fs.readFileSync(path.join(programs, site.slice(0, site.lastIndexOf(':'))), 'utf8').split('\n')[Number(site.slice(site.lastIndexOf(':') + 1)) - 1].trim();
  snapshot.edges = lines.map((l) => {
    const [[file, line], [toFile, to]] = l.split(' ').map((p): [string, number] => [p.slice(0, p.lastIndexOf(':')), Number(p.slice(p.lastIndexOf(':') + 1))]);
    const around = functions.filter((x) => x.file === file && x.start <= line && line <= x.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
    const target = functions.find((x) => x.file === toFile && x.start === to);
    if (!target) { nowhere.push(l); return null; }
    return { src: (around ?? snapshot.nodes.find((x) => x.kind === 'file' && x.file === file)).id, dst: target.id, kind: 'calls', line, col: null, ref: target.name, provenance: null };
  }).filter(Boolean);
  // a function that a macro wrote runs on the line of the macro's call, where the index has none
  assert.deepEqual([nowhere.length, nowhere.filter((l) => !text(l.split(' ')[1]).endsWith('!();'))], [12, []]);
  const { edges, pairs } = scoreGraph(snapshot, indexOf(programs), programs);
  const verdicts = Map.groupBy(edges, (s) => s.key.split('|')[0]);
  // the call is to the trait's declaration (SPEC §1): which type's method runs, the call does not say
  assert.deepEqual(verdicts.get('wrong-target').map((s) => text(s.site)), ['self.name()', 'fn generic<T: Speak>(t: &T) -> i32 { t.name() }', 'fn impl_trait(t: impl Speak) -> i32 { t.name() }', 'fn dynamic(t: &dyn Speak) -> i32 { t.name() }']);
  // a function handed over is not called there (SPEC §1)
  assert.deepEqual(verdicts.get('wrong-value-use').map((s) => text(s.site)), ['fn by_name() -> i32 { None.unwrap_or_else(free) }']);
  const count = (verdict: string) => verdicts.get(verdict)?.length ?? 0;
  assert.deepEqual([edges.length, count('ok'), count('no-scip-ref'), count('scip-local-undefined')], [lines.length - 12, 149, 7, 25]);
  assert.equal(count('ok') + count('no-scip-ref') + count('scip-local-undefined') + 5, edges.length, 'nothing else');
  // the same as pairs, and the call through a pointer. The record gives a line, not a function: `twin` is called in the text of
  // `macro_rules! several`, which lies in none, so its caller is put down as the file here
  const short = (symbol: string) => symbol.replace(/^rust-analyzer cargo \S+ \S+ (?:bin\/calls\/)?/, '');
  assert.deepEqual(pairs.list.filter((p) => p.state === 'disagrees').map((p) => `${short(p.caller)} -> ${short(p.callee)}`), [
    'file:names/src/lib.rs -> lib/twin().', 'Speak#hello(). -> impl#[Dog][Speak]name().', 'by_name(). -> b/free().', 'dynamic(). -> impl#[Dog][Speak]name().',
    'generic(). -> impl#[Cat][Speak]name().', 'impl_trait(). -> impl#[Cat][Speak]name().', 'pointer(). -> b/free().']);
});
console.log(`${n}/${n} checks of the Rust scoring`);
