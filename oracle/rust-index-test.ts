#!/usr/bin/env node
// Hermetic check of what is certain in a rust-analyzer index (oracle/rust-index.ts): on the two small programs in
// oracle/test/rust/, against what ran when they were run (recorded.txt), and on indexes made here for one rule each.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadScip } from '../lib/scip.ts';
import { certainAnswers, codeOf, isCalled, NO_ANSWER, type Occurrence, type Reason } from './rust-index.ts';

let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
const dir = path.join(import.meta.dirname, 'test', 'rust');
// written.rs is written while building: in the index, not in the commit
const tracked = new Set(fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.rs') && path.basename(f) !== 'written.rs'));
const read = (change = (index) => index) => certainAnswers(change(loadScip(path.join(dir, 'index.scip.json'))), dir, tracked);
type Read = ReturnType<typeof read>;
const isDef = (o: Occurrence) => ((o.symbol_roles ?? 0) & 1) === 1;
const occurrences = (index: Read) => index.documents.flatMap((d) => (d.occurrences ?? []).map((o) => ({ o, at: `${d.relative_path}:${o.range[0] + 1}` })));
const place = (index: Read) => new Map<string, string>(occurrences(index).filter(({ o }) => isDef(o)).map(({ o, at }) => [o.symbol, at]));
/** `<file>:<line> <file>:<line of the function>` of each answer to a project function, and `<file>:<line> <reason> <name>` of each reference without one. */
function answers(index: Read) {
  const defs = place(index); const refs = occurrences(index).filter(({ o }) => !isDef(o));
  return {
    given: new Set(refs.filter(({ o }) => /\)\.$/.test(o.symbol) && defs.has(o.symbol)).map(({ o, at }) => `${at} ${defs.get(o.symbol)}`)),
    none: refs.filter(({ o }) => o.noAnswer).map(({ o, at }) => `${at} ${o.noAnswer} ${/([\w]+)\(\)\.$/.exec(o.was)[1]}`),
  };
}
const index = read(); const { given, none } = answers(index);
const recorded = fs.readFileSync(path.join(dir, 'recorded.txt'), 'utf8').trim().split('\n');
const lineOf = (text: string, file: string) => { const i = fs.readFileSync(path.join(dir, file), 'utf8').split('\n').findIndex((l) => l.includes(text)); assert.ok(i >= 0, text); return `${file}:${i + 1}`; };
const main = (text: string) => lineOf(text, 'calls/src/main.rs'); const lib = (text: string) => lineOf(text, 'names/src/lib.rs'); const other = (text: string) => lineOf(text, 'names/src/other.rs'); const off = (text: string) => lineOf(text, 'names/src/off.rs'); const through = (text: string) => lineOf(text, 'names/src/through.rs');

check('what ran is what the index answers, or it gives a declaration or no answer by a rule', () => {
  const name = main('fn name(&self) -> i32;'); const dog = main('fn name(&self) -> i32 { 1 }'); const cat = main('fn name(&self) -> i32 { 2 }');
  // a trait's method through a bound, `impl Trait`, `dyn Trait` or `self`: its declaration is the answer
  const declared = [[main('        self.name()'), dog], [main('fn generic<'), cat], [main('fn impl_trait('), cat], [main('fn dynamic('), dog]];
  for (const [at] of declared) assert.ok(given.has(`${at} ${name}`), at);
  const nameless = [
    `calls/src/main.rs:125 ${lineOf('pub fn free', 'calls/src/b.rs')}`, // through a pointer: the index names the pointer there
    `${main('        across::home()')} ${lineOf('pub fn home', 'names/src/across.rs')}`, // into a file of another package: the index has no reference there
    `${lib('macro_rules! several')} ${lib('pub fn helper() -> i32 { 1 }')}`, `${lib('macro_rules! several')} ${lib('several!(twin')}`, // a macro's own text holds no reference
  ];
  const expected = new Set([...declared.map((d) => d.join(' ')), ...nameless]);
  const reasons = new Map(none.map((x) => [x.split(' ')[0], x]));
  const left = recorded.filter((r) => !given.has(r) && !expected.has(r) && !reasons.has(r.split(' ')[0]));
  assert.deepEqual(left, []);
  assert.deepEqual([...expected].filter((e) => !recorded.includes(e) || given.has(e)), []);
});
check('nothing it answers for a line that ran is another function than the one that ran', () => {
  const ran = new Map<string, Set<string>>();
  for (const r of recorded) { const [at, fn] = r.split(' '); (ran.get(at) ?? ran.set(at, new Set()).get(at)).add(fn); }
  const name = main('fn name(&self) -> i32;');
  assert.deepEqual([...given].filter((g: string) => { const [at, fn] = g.split(' '); return ran.has(at) && !ran.get(at).has(fn) && fn !== name; }), []);
});
check('an answer on a line that never ran is one of these: switched-off code never runs, and a wrong answer there shows nowhere else', () => {
  const ran = new Set(recorded.map((r) => r.split(' ')[0])); const b = lineOf('pub fn free', 'calls/src/b.rs');
  assert.deepEqual([...given].filter((g: string) => !ran.has(g.split(' ')[0])).sort(), [
    `${lineOf('bodies(g.stream()', 'attributes/src/lib.rs')} ${lineOf('fn bodies(', 'attributes/src/lib.rs')}`, // in the compiler
    `${main('use b::')} ${b}`, `${main('let f: fn() -> i32 = free')} ${b}`, // a name without a call
    `${lineOf('assert!(shared()', 'names/build.rs')} ${lineOf('fn shared', 'names/src/shared.rs')}`,
    `${lib('pub const FOUR')} ${lib('const fn four')}`, `${lib('pub const CONSTANT')} ${lib('pub const CONSTANT')}`, `${lib('pub static STATIC')} ${lib('pub static STATIC')}`, // while compiling
    `${lineOf('        around(),', 'names/src/main.rs')} ${lib('named!(around')}`,
    ...['kept', 'kept_too'].map((f) => `${lineOf(`through::${f}()`, 'names/src/main.rs')} ${through(`pub fn ${f}()`)}`), // it ran, without the body that would say so
  ].sort());
});
check('every reference without an answer has its reason', () => {
  assert.deepEqual([...none].sort(), [
    // what a macro of the project gets
    `${main('call!(free)')} macro free`, `${lib('named!(around')} macro in_macro`, `${through('each!(self')} macro write`, `${through('twice!(chosen())')} macro chosen`,
    ...['    when! {', 'only_when! {', 'on_windows! {', 'pub fn kept()', 'pub fn kept_too()'].map((text) => `${through(text)} macro chosen`),
    ...['on_windows! { let', 'through! { let', 'fn third()'].map((text) => `${off(text)} macro build`),
    `${through('pub fn passed()')} no-caller chosen`, // a name without a call, in a function that is switched off
    `${lib('in_function!();').replace(/\d+$/, (d) => `${+d + 1}`)} ambiguous helper`, // written by a macro inside the function: its range is the macro call
    `${lib('Derived::default()')} no-definition default`, `${lib('d.clone().n')} no-definition clone`, // written by `#[derive]`
    `${lib('    Config::default().n')} ambiguous default`, // the derived one has the name of the written one
    `${lib('pub fn switched_off')} no-caller helper`,
    `${lib('pub fn calls_c')} no-definition abs`, `${lib('pub fn calls_c')} no-definition toupper`, // C's
    // behind a `#[cfg]` in a body, on or off, up to the `;` or the end of the block
    `${lib('helper() + 1')} cfg helper`, `${lib('    imp()')} cfg imp`,
    `${lib('Some(build) => build()')} cfg build`, `${lib('return build();')} cfg build`, `${lib('fn imp() -> [i32')} cfg helper`, `${lib('let b = plain()')} cfg plain`,
    // `off.rs`: what an attribute may switch off, and what it leaves on up to the end of the brackets around it
    ...['fn first()', 'fn second()', '#![cfg(windows)] let build = || 8', 'let build = || 10', 'pub fn go(&self) -> i32 { build() }', 'pub fn after(', 'let build = || 11'].map((text) => `${off(text)} cfg build`),
    `${off('let build = || 11').replace(/\d+$/, (d) => `${+d + 1}`)} cfg build`,
    `${lineOf('crate::mine()', 'names/src/both.rs')} other-crate mine`, `${lineOf('        both::twice()', 'names/src/main.rs')} other-crate twice`, // the program's own `both` and `mine`
    `${lineOf('crate::mine()', 'names/src/across.rs')} other-crate mine`, `${lineOf('crate::mine()', 'names/src/under/mod.rs')} other-crate mine`, `${lineOf('crate::mine()', 'names/src/under/deep.rs')} other-crate mine`,
    `${lib('shared::shared()')} other-crate shared`, `${lineOf('common::setup()', 'names/tests/two.rs')} other-crate setup`, // a file of two programs has the name that one gives it
    `${lib('written::written()')} no-definition written`, // in a file that is not in the commit
    `${lineOf('another_name::inner()', 'names/src/main.rs')} no-definition inner`, // in a file that the index has under another name
    `${lineOf('through::moved()', 'names/src/main.rs')} ambiguous moved`, // an attribute macro moved the written one, and a macro wrote one in its place
    `${lineOf('        walk(2)', 'names/src/main.rs')} ambiguous walk`, `${other('crate::helper()')} ambiguous helper`, `${other('crate::hidden()')} ambiguous hidden`, // from another file, a name that several have
    // from another file, a name whose only function in the index lies where nothing outside can call it
    ...['in_constant', 'in_static', 'in_variant', 'in_macro', 'after_attribute', 'in_closure', 'on_next_line', 'after_brace', 'in_wrapped'].map((name) => `${other(`crate::${name}()`)} ambiguous ${name}`),
    `${lib('pub struct Field')} no-caller four`, `${lineOf('fn wrap(', 'attributes/src/lib.rs')} no-caller bodies`, // in a field's type; in the function of a macro
    ...[['pub fn on_windows(', 1, 1], ['let new = [', 2, 1], ['.chain(block(new))', 0, 1], ['pub fn hide(', 2, 1]].flatMap(([line, texts, blocks]) => [...Array(texts).fill('text'), ...Array(blocks).fill('block')].map((f) => `${lineOf(line as string, 'attributes/src/lib.rs')} no-caller ${f}`)),
    `${lib('pub enum Variant')} no-caller in_variant`, `${lib('fn in_closure() -> i32 { 70 }')} no-caller in_closure`, // in a variant's value; in a `const _`
  ].sort());
  assert.deepEqual([index.noAnswer, index.untrackedDocuments], [{ 'no-definition': 6, 'other-crate': 7, ambiguous: 15, 'no-caller': 14, cfg: 14, macro: 11, attribute: 0 }, 1]);
  assert.deepEqual(occurrences(index).filter(({ o }) => o.noAnswer && o.symbol !== NO_ANSWER), []);
});

// indexes made here, one rule each
const PKG = 'rust-analyzer cargo p 0.1.0 '; const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-index-'));
type Def = { symbol: string; line: number; item?: number[] }; type Ref = { symbol: string; line: number; to?: number[] };
/** A document: each definition and reference is the first `name(` of its line, `item` and `to` are the ranges the index gives. */
function document(file: string, lines: string[], defs: Def[], refs: Ref[]) {
  fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true }); fs.writeFileSync(path.join(work, file), lines.join('\n'));
  const at = (symbol: string, line: number) => { const name = /(\w+)`?\(\)\.$/.exec(symbol)[1]; const c = Buffer.from(lines[line]).indexOf(name + '('); assert.ok(c >= 0, `${name} on line ${line}`); return [line, c, c + name.length]; };
  const whole = (line: number) => [line, 0, Buffer.byteLength(lines[line])];
  return { relative_path: file, position_encoding: 1, occurrences: [
    ...defs.map(({ symbol, line, item }) => ({ symbol: PKG + symbol, symbol_roles: 1, range: at(symbol, line), enclosing_range: item ?? whole(line) })),
    ...refs.map(({ symbol, line, to }) => ({ symbol: PKG + symbol, symbol_roles: 0, range: at(symbol, line), enclosing_range: to ?? [] }))] };
}
const all = (documents: ReturnType<typeof document>[]) => certainAnswers({ documents }, work, new Set(documents.map((d) => d.relative_path)));
/** What the references became, in order and without those to macros: the symbol without the package, or the reason. */
const became = (documents: ReturnType<typeof document>[]) => occurrences(all(documents) as Read).filter(({ o }) => !isDef(o) && !/[!:]$/.test(o.symbol)).map(({ o }) => o.noAnswer ?? o.symbol.slice(PKG.length));
const F = { symbol: 'lib/f().', line: 0 };
/** `d` with what the index says of each macro `m` (of the project) and `w` (of another package) in a line, for `m!(`, `m ! (`, `#[m]` and `m,`. */
const macros = (d: ReturnType<typeof document>, line: number, text: string) => {
  for (const m of text.matchAll(/\b[mw]\b(?=\s*[!\](),])/g)) { const c = Buffer.byteLength(text.slice(0, m.index)); d.occurrences.push({ symbol: m[0] === 'm' ? `${PKG}lib/m${text[m.index + 1] === ']' ? ':' : '!'}` : 'rust-analyzer cargo core 1.0.0 lib/w!', symbol_roles: 0, range: [line, c, c + 1], enclosing_range: [] }); }
  return d;
};
try {
  check('in its own file a reference means the definition with its range, and none when no definition has it', () => {
    const lines = ['fn f() {} fn g() { f() }', 'fn h() { fn f() {} f() }'];
    const defs = [{ ...F, item: [0, 0, 9] }, { symbol: 'lib/f().', line: 1, item: [1, 9, 18] }, { symbol: 'lib/h().', line: 1 }];
    const call = (to?: number[]) => { const d = document('src/lib.rs', lines, defs, [{ symbol: 'lib/f().', line: 1, to }]); d.occurrences.at(-1).range = [1, 19, 20]; return became([d]); };
    assert.deepEqual(call([1, 9, 18]), ['lib/f(+2).']); assert.deepEqual(call([0, 0, 9]), ['lib/f(+1).']);
    assert.deepEqual(call([0, 0, 24]), ['ambiguous']); assert.deepEqual(call([1, 9, 24]), ['ambiguous']); assert.deepEqual(call([1, 0, 18]), ['ambiguous']); assert.deepEqual(call(), ['ambiguous']);
    assert.deepEqual(became([document('src/lib.rs', ['fn f() {}', 'fn g() { f() }'], [F, { symbol: 'lib/g().', line: 1 }], [{ symbol: 'lib/f().', line: 1 }])]), ['ambiguous'], 'the index gives a range to each reference that means the only one');
  });
  check('a range that a definition of another file has too means nothing here', () => {
    const a = document('src/a.rs', ['fn f() {}'], [F], []); const b = document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0, to: [0, 0, 9] }]);
    assert.deepEqual(became([a, b]), ['ambiguous']);
  });
  check('from another file it means the only definition of its name, unless nothing outside can call that one', () => {
    const user = () => document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }]);
    const h = { symbol: 'lib/h().', line: 0, item: [0, 0, 2, 1] };
    assert.deepEqual(became([document('src/a.rs', ['fn f() {}'], [F], []), user()]), ['lib/f().']);
    assert.deepEqual(became([document('src/a.rs', ['fn h() {', 'fn f() {}', '}'], [h, { ...F, line: 1 }], []), user()]), ['ambiguous'], 'in a function');
    assert.deepEqual(became([document('src/a.rs', ['const _: () = {', 'fn f() {}', '};'], [{ ...F, line: 1 }], []), user()]), ['ambiguous'], 'in a const without a name');
    assert.deepEqual(became([document('src/a.rs', ['fn f() {}', 'fn f() {}'], [F, { ...F, line: 1 }], []), user()]), ['ambiguous'], 'two of them');
    // functions that one macro call wrote have its range, and none of them lies in another
    const made = [0, 0, 11]; const by = document('src/a.rs', ['make!(f, h); // f( h('], [{ ...F, item: made }, { symbol: 'lib/h().', line: 0, item: made }], []);
    assert.deepEqual(became([by, user()]), ['lib/f().'], 'beside another of its macro');
    const longer = document('src/a.rs', ['make!(f, h); // f( h('], [{ ...F, item: [0, 6, 7] }, { symbol: 'lib/h().', line: 0, item: made }], []);
    assert.deepEqual(became([longer, user()]), ['ambiguous'], 'in the text of the macro call that wrote another');
    longer.occurrences[0].enclosing_range = [0, 0, 7]; assert.deepEqual(became([longer, user()]), ['ambiguous'], 'at the start of that text');
    assert.deepEqual(became([document('src/a.rs', ['fn h() {}fn f() {}'], [{ ...F, item: [0, 9, 18] }, { symbol: 'lib/h().', line: 0, item: [0, 0, 9] }], []), user()]), ['lib/f().'], 'right after another');
    // what may lie around it: a module and a trait, nothing else that has a name
    const around = (symbol: string, text: string) => { const d = document('src/a.rs', [text, 'fn f() {}', '}'], [{ ...F, line: 1 }], []); const at = text.indexOf('N');
      d.occurrences.push({ symbol: `${PKG}lib/${symbol}`, symbol_roles: 1, range: [0, at, at + 1], enclosing_range: [0, 0, 2, 1] }); return became([d, user()]); };
    for (const [symbol, text] of [['N/', 'mod N {'], ['N#', 'pub trait N {']]) assert.deepEqual(around(symbol, text), ['lib/f().'], text);
    for (const [symbol, text] of [['N.', 'const N: i32 = {'], ['N.', 'static N: i32 = {'], ['N#', 'struct N([u8; {'], ['N#', 'type N = [u8; {'], ['E#N#', 'N = {']]) assert.deepEqual(around(symbol, text), ['ambiguous'], text);
  });
  check('a function that the project has only under the name of another crate is told from one it does not have', () => {
    const use = (symbol: string) => document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol, line: 0 }]);
    for (const [has, asks] of [['lib/f().', 'bin/x/f().'], ['test/one/common/f().', 'test/two/common/f().'], ['custom-build/f().', 'lib/shared/f().'], ['lib/shared/f().', 'custom-build/f().']])
      assert.deepEqual(became([document('src/a.rs', ['fn f() {}'], [{ symbol: has, line: 0 }], []), use(asks)]), ['other-crate'], asks);
    assert.deepEqual(became([document('src/a.rs', ['fn f() {}'], [{ symbol: 'lib/a/f().', line: 0 }], []), use('lib/b/f().')]), ['no-definition']);
    assert.deepEqual(became([document('src/a.rs', ['fn f() {}'], [{ symbol: 'lib/a/f().', line: 0 }], []), use('lib/f().')]), ['no-definition'], 'its own crate is no other one');
  });
  check('outside every function, constant and static only what a `use` names has an answer', () => {
    const at = (line: string, defs: Def[] = []) => became([document('src/a.rs', ['fn f() {}'], [F], []), document('src/b.rs', [line], defs, [{ symbol: 'lib/f().', line: 0 }])]);
    assert.deepEqual(at('#[cfg(no)] fn g() { f() }'), ['no-caller']);
    assert.deepEqual(at('fn g() { f() }', [{ symbol: 'lib/g().', line: 0 }]), ['lib/f().']);
    const d = document('src/b.rs', ['const N: i32 = f();'], [], [{ symbol: 'lib/f().', line: 0 }]);
    d.occurrences.push({ symbol: `${PKG}lib/N.`, symbol_roles: 1, range: [0, 6, 7], enclosing_range: [0, 0, 19] });
    assert.deepEqual(became([document('src/a.rs', ['fn f() {}'], [F], []), d]), ['lib/f().']);
    // a field is no caller, a constant of a trait or of a type is one
    const term = (symbol: string, text: string) => { const x = document('src/b.rs', [text], [], [{ symbol: 'lib/f().', line: 0 }]); const at = text.indexOf('N');
      x.occurrences.push({ symbol: `${PKG}lib/${symbol}`, symbol_roles: 1, range: [0, at, at + 1], enclosing_range: [0, 0, text.length] }); return became([document('src/a.rs', ['fn f() {}'], [F], []), macros(x, 0, text)]); };
    assert.deepEqual(term('S#N.', 'pub N: [u8; f()]'), ['no-caller']);
    for (const symbol of ['T#N.', 'impl#[S]N.']) assert.deepEqual(term(symbol, 'const N: i32 = f();'), ['lib/f().'], symbol);
    assert.deepEqual(term('impl#[S]N.', 'w!(N, f());'), ['lib/f().']);
    const mention = document('src/b.rs', ['use a::f; // f('], [], [{ symbol: 'lib/f().', line: 0 }]); mention.occurrences[0].range = [0, 7, 8];
    assert.deepEqual(became([document('src/a.rs', ['fn f() {}'], [F], []), mention]), ['lib/f().']);
    const other = (lines: string[], line: number) => { const x = document('src/b.rs', lines, [], []); const at = lines[line].indexOf('f'); x.occurrences.push({ symbol: `${PKG}lib/f().`, symbol_roles: 0, range: [line, at, at + 1], enclosing_range: [] }); return became([document('src/a.rs', ['fn f() {}'], [F], []), x]); };
    assert.deepEqual(other(['pub use a::{b,', ' f};'], 1), ['lib/f().']); assert.deepEqual(other(['use a; type T = X<f>;'], 0), ['no-caller'], 'a name that is no call, in no `use`'); assert.deepEqual(other(['impl X + use<A> { f }'], 0), ['no-caller']);
  });
  const a = document('src/a.rs', ['fn f() {}'], [F], []);
  /** What a call of `f` in the last line became, all of it in `fn g`. */
  const g = (...lines: string[]) => { const last = lines.length - 1; const d = document('src/b.rs', lines, [{ symbol: 'lib/g().', line: 0, item: [0, 0, last, Buffer.byteLength(lines[last])] }], [{ symbol: 'lib/f().', line: last }]);
    lines.forEach((l, i) => macros(d, i, l)); return became([a, d]); };
  check('what follows a `#[cfg]` in a body has no answer, up to the end of its statement or of the brackets around it', () => {
    for (const text of ['#[cfg(no)] f()', '#[cfg(no)] #[allow(b)] return f();', '#[cfg(no)] { a(); f() }', '#[cfg(no)] for f in x { f() }', 'match x { #[cfg(no)] Some(y) => f(), _ => 1 }', '#[cfg(no)] fn h() { f() }',
      '#[cfg(no)] fn h() -> A<{ 3 }> { f() }', '#[cfg(no)] fn h() -> [u8; 3] { f() }', '#[cfg(no)] fn \u00fcber() { f() }', 'let x = S { #[cfg(no)] a: 1, b: f() };', '{ #![cfg(no)] f() }', '# [ cfg(no) ] f()', '#[cfg_attr(a, cfg(no))] f()', '#[a::before(1)] fn h() { f() }', '#[::a::before(1)] fn h() { f() }', '#[\u00fc(1)] fn h() { f() }', '#[testing::before(1)] fn h() { f() }', '{ #![cfg(no)] a(); f() }', 'w!(#[cfg(no)] a(); f())', '#[cfg(a = "]")] f()'])
      assert.deepEqual(g(`fn g() { ${text} }`), ['cfg'], text);
    assert.deepEqual(g('fn g() { #[cfg(any(', 'a, b))] f() }'), ['cfg'], 'over two lines');
    for (const name of ['test', 'path', 'derive', 'ignore', 'inline', 'must_use', 'doc']) assert.deepEqual(g(`fn g() { #[${name}] fn h() { f() } }`), ['lib/f().'], name);
    for (const text of ['#[cfg(no)] a(); f()', '#[cfg(no)] { a(); }; f()', '{ #[cfg(no)] a() } f()', '#[allow(cfg)] f()', '#[inline] fn h() { f() }', '# [ rustfmt::skip ] f()', 'w!(a); #[cfg(no)] b(); f()', 'x[#[cfg(no)] 1]; f()', '"#[cfg(no)]"; f()', '/* #[cfg(no)] */ f()', 'if cfg!(no) { f() }', 'S { #[cfg(no)] a: 1 }; f()'])
      assert.deepEqual(g(`fn g() { ${text} }`), ['lib/f().'], text);
    // what is in the index is on: a mark counts from inside the innermost function around the call
    for (const text of ['#[cfg(yes)] fn g() { f() }', `#[a::since(1)] ${' '.repeat(300)} # [cfg(yes)] pub(crate) unsafe fn g() { f() }`, '#[cfg(yes)] #[w] impl S { fn g() { f() } }', '#[cfg(yes)] w! { fn g() { f() } }']) assert.deepEqual(g(text), ['lib/f().'], text);
    for (const text of ['#[w] impl S { #[cfg(no)] fn h() { f() } fn g() {} }', 'w! { #[cfg(no)] fn h() { f() } fn g() {} }', '#[cfg(yes)] w! { #[cfg(no)] fn h() { f() } fn g() {} }']) assert.deepEqual(g(text), ['cfg'], text); // the range of the whole
    const within = (text: string) => { const from = text.indexOf('#['); const d = document('src/b.rs', [text], [{ symbol: 'lib/g().', line: 0 }, { symbol: 'lib/h().', line: 0, item: [0, from, text.indexOf('}') + 1] }], [{ symbol: 'lib/f().', line: 0 }]); return became([a, d]); };
    assert.deepEqual(within('fn g() { #[cfg(yes)] fn h() { f() } }'), ['lib/f().']); assert.deepEqual(within('fn g() { #[inline] fn h() { #[cfg(no)] f() } }'), ['cfg']); assert.deepEqual(within('fn g() { #[cfg(yes)] fn h() { 1 } f() }'), ['cfg'], 'after it, on the way to a `;`');
    const n = document('src/b.rs', ['const N: i32 = { #[cfg(no)] f() };'], [], [{ symbol: 'lib/f().', line: 0 }]);
    n.occurrences.push({ symbol: `${PKG}lib/N.`, symbol_roles: 1, range: [0, 6, 7], enclosing_range: [0, 0, 34] }); assert.deepEqual(became([a, n]), ['cfg'], 'in a constant');
    const uses = document('src/b.rs', ['fn g() { #[cfg(no)] x(f, f()) }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }, { symbol: 'lib/f().', line: 0 }]); uses.occurrences[1].range = [0, 22, 23];
    const both = all([a, uses]); assert.deepEqual([both.noAnswer.cfg, occurrences(both as Read).filter(({ o }) => o.noAnswer === 'cfg').length], [1, 2], 'a mention has none either, and is not counted');
  });
  check('what a macro of the project gets has no answer: its call, and the item behind an attribute that is one', () => {
    for (const text of ['m!(f())', 'm! { a(); f() }', 'm![f()]', 'm ! (f())', 'w!(m!(f()))', 'm!(w!(f()))', 'm!(a[b(c), f()])', 'unknown!(f())', '\u00fc; m!(f())']) assert.deepEqual(g(`fn g() { ${text} }`), ['macro'], text);
    for (const text of ['w!(f())', 'm!(a()); f()', 'm!(a) + f()', 'if !(f()) {}', 'a != (f())', 'x[m]; f()', 'm(f())', '"m!("; f()']) assert.deepEqual(g(`fn g() { ${text} }`), ['lib/f().'], text);
    for (const text of ['#[m] fn g() { f() }', '#[a::m(x)] #[inline] pub fn g() { f() }', '#[inline] # [ m ] fn g() { f() }', '#[cfg_attr(a, m)] fn g() { f() }', '#[m] impl S { fn a() {} fn g() { f() } }', '#[m] fn g() -> A<{ 3 }> { f() }', '#[m] impl A<{ 1 }, { 2 }> for S { fn g() { f() } }', '#[m] fn g(a: [u8; 3]) { f() }', '#[m] mod n { fn a() {} fn g() { f() } }', '#[m] fn g() where A: B { f() }', '#[m(f())] fn g() {}', '#[m] #[b] /* } */ fn g() { f() }']) assert.deepEqual(g(text), ['macro'], text);
    for (const text of ['#[m] fn a() {} fn g() { f() }', '#[m] use a::b; fn g() { f() }', '#[m] struct S { a: i32 } #[inline] fn g() { f() }', '#[derive(m)] struct S(i32); fn g() { f() }', '#[w] fn g() { f() }', '#[m] mod n { fn a() {} } fn g() { f() }', '{ #[m] type A = B } fn g() { f() }']) assert.deepEqual(g(text), ['lib/f().'], text);
    for (const text of ['{ 1 } + f()', 'if a { 1 } else { f() }', '{ 1 } as i32 + f()']) {
      const line = `#[m] const N: i32 = ${text};`; const d = macros(document('src/b.rs', [line], [], [{ symbol: 'lib/f().', line: 0 }]), 0, line);
      d.occurrences.push({ symbol: `${PKG}lib/N.`, symbol_roles: 1, range: [0, 11, 12], enclosing_range: [0, 0, line.length] }); assert.deepEqual(became([a, d]), ['macro'], text);
    }
    const named = document('src/b.rs', ['#[a(N)] fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }]); named.occurrences.push({ symbol: `${PKG}lib/N.`, symbol_roles: 0, range: [0, 4, 5], enclosing_range: [] });
    assert.deepEqual(became([a, named])[0], 'lib/f().', 'what an attribute names is no macro');
    // nor is a function in there known to be visible from another file
    const from = (text: string) => { const c = text.indexOf('fn f'); return became([macros(document('src/a.rs', [text], [{ ...F, item: [0, c, c + 9] }], []), 0, text), document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }])]).at(-1); };
    assert.equal(from('#[m] fn f() {}'), 'ambiguous'); assert.equal(from('#[m] fn a() {} fn f() {}'), 'lib/f().'); assert.equal(from('#[w] fn f() {}'), 'lib/f().');
    // the index can name several macros at one place, one that a macro wrote among them
    const two = (first: string, second: string) => { const d = document('src/b.rs', ['fn g() { x!(f()) }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }]); for (const symbol of [first, second]) d.occurrences.push({ symbol, symbol_roles: 0, range: [0, 9, 10], enclosing_range: [] }); return became([a, d])[0]; };
    const [own, other] = [`${PKG}lib/x!`, 'rust-analyzer cargo core 1.0.0 lib/x!']; assert.deepEqual([two(own, other), two(other, own), two(other, other)], ['macro', 'macro', 'lib/f().']);
    const d = document('src/b.rs', ['fn g() { m!(f, f()) }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }, { symbol: 'lib/f().', line: 0 }]); d.occurrences[1].range = [0, 12, 13];
    assert.deepEqual(all([a, d]).noAnswer, { 'no-definition': 0, 'other-crate': 0, ambiguous: 0, 'no-caller': 0, cfg: 0, macro: 1, attribute: 0 }, 'a mention has none either, and is not counted');
  });
  check('a call in an attribute of a function has no answer: what the attribute writes makes it', () => {
    for (const text of ['#[w(f())] fn g() {}', '#[inline] #[w(1, f())] pub fn g() {}', '#[w(f())] #[inline] fn g() {}']) assert.deepEqual(g(text), ['attribute'], text);
    for (const text of ['fn g() { #[inline] f() }', '#[w(1)] fn g() { f() }', 'fn g(a: [u8; f()]) {}']) assert.deepEqual(g(text), ['lib/f().'], text);
    assert.deepEqual(g('#[m(f())] fn g() {}'), ['macro'], 'a macro of the project comes first');
    // functions that a macro of another package wrote have the range of its call
    const text = 'w!(fn g() { f() } fn h() {})'; const two = document('src/b.rs', [text], [{ symbol: 'lib/g().', line: 0 }, { symbol: 'lib/h().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }]);
    assert.deepEqual(became([a, macros(two, 0, text)]), ['lib/f().'], 'before the name of the second');
    const d = document('src/b.rs', ['#[w(f, f())] fn g() {} // g('], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }, { symbol: 'lib/f().', line: 0 }]); d.occurrences[1].range = [0, 4, 5];
    const both = all([a, d]); assert.deepEqual([both.noAnswer.attribute, occurrences(both as Read).filter(({ o }) => o.noAnswer === 'attribute').length], [1, 2], 'a mention has none either, and is not counted');
  });
  check('of several reasons the first one counts: which function it is, then where it stands', () => {
    const has = (n: number) => document('src/a.rs', Array(n).fill('fn f() {}'), Array.from({ length: n }, (_, line) => ({ ...F, line })), []);
    const of = (n: number, text: string, inside = true) => { const d = document('src/b.rs', [text], inside ? [{ symbol: 'lib/g().', line: 0 }] : [], [{ symbol: 'lib/f().', line: 0 }]); return became([has(n), d]).at(-1); };
    assert.equal(of(2, 'fn g() { #[cfg(no)] f() }'), 'ambiguous'); assert.equal(of(2, 'fn g() { m!(f()) }'), 'ambiguous'); assert.equal(of(2, 'm!(f())', false), 'ambiguous');
    assert.equal(of(1, 'm!(f())', false), 'no-caller'); assert.equal(of(1, 'fn g() { m!(#[cfg(no)] f()) }'), 'cfg');
  });
  check('in a file that two programs can have, a call out of it has no answer', () => {
    const module = (symbol: string, last: number) => ({ symbol, symbol_roles: 1, range: [0, 0, last, 0], enclosing_range: [0, 0, last, 0] });
    /** A call of `target` in a file whose module is `own` of the library, when the first `m` or `r#m` of a line of the program's `other` is `named`. */
    const of = (file: string, other: string[], { named = 'bin/x/m/', pkg = PKG, defined = false, own = 'lib/m/', bare = false, target = 'lib/f().', more = [] as ReturnType<typeof document>[] } = {}) => {
      const lib = document('src/lib.rs', ['fn f() {}', 'fn f2() {}'], [F], []); lib.occurrences.push(module(`${PKG}lib/`, 2));
      const m = document(file, ['fn g() { f(); }', 'fn h() {}'], [{ symbol: `${own}g().`, line: 0 }, { symbol: `${own}h().`, line: 1 }], [{ symbol: 'lib/f().', line: 0 }]);
      Object.assign(m.occurrences.at(-1), { symbol: PKG + target, enclosing_range: target.endsWith('h().') ? [1, 0, 9] : [] }); if (!bare) m.occurrences.push(module(PKG + own, 2));
      const bin = document('src/main.rs', other, [], []); bin.occurrences.push(module(`${pkg}bin/x/`, other.length));
      const line = other.findIndex((l) => /\bm\b/.test(l)); if (line >= 0) { const from = other[line].search(/(?:r#)?\bm\b/); const raw = other[line].startsWith('r#', from) ? 3 : 1; const c = Buffer.byteLength(other[line].slice(0, from));
        bin.occurrences.push({ symbol: pkg + (raw === 3 ? named.replace(/m\/$/, '`r#m`/') : named), symbol_roles: defined ? 1 : 0, range: [line, c, c + raw], enclosing_range: [] }); }
      return occurrences(all([lib, m, bin, document('src/bin/y.rs', ['fn f() {}'], [{ symbol: 'bin/y/f().', line: 0 }], []), ...more]) as Read).filter(({ o, at }) => !isDef(o) && at === `${file}:1`).map(({ o }) => o.noAnswer ?? o.symbol.slice(PKG.length)).join();
    };
    // the program's module has no definition in the index: its file has the library's name
    for (const other of [['mod m;'], ['pub mod r#m;'], ['declare!(m);']]) assert.equal(of('src/m.rs', other), 'other-crate', other[0]);
    assert.equal(of('src/m/mod.rs', ['mod m;']), 'other-crate'); assert.equal(of('src/xm.rs', ['mod m;'], { own: 'lib/xm/' }), 'lib/f().', 'another file');
    assert.equal(of('src/m.rs', ['mod m;'], { defined: true }), 'other-crate', 'of another package: the index has it where the `mod` stands');
    for (const other of ['extern crate a as m;', 'mod m {}']) assert.equal(of('src/m.rs', [other], { defined: true }), 'lib/f().', other);
    assert.equal(of('src/m.rs', ['mod m;'], { named: 'lib/m/' }), 'lib/f().', 'the one that the index defines');
    assert.equal(of('src/m.rs', ['mod m;'], { pkg: 'rust-analyzer cargo q 0.1.0 ', named: 'lib/m/' }), 'other-crate', 'a package of the project');
    // only a `mod`, or a macro that gets the name, is a sign of a file: a macro can write `mod m { .. }`, and then every path has it
    for (const text of ['use m::a;', 'use a::m;', 'use a::{m, b};', 'm;', 'w!(m::a);', 'w!(a::m);', 'w!(a :: r#m :: b);']) assert.equal(of('src/m.rs', [text]), 'lib/f().', text);
    for (const text of ['w!(a, r#m);', 'a::w! { m }']) assert.equal(of('src/m.rs', [text]), 'other-crate', text);
    assert.equal(of('src/m.rs', ['w!(m);'], { defined: true }), 'lib/f().', 'a macro that writes `mod m { .. }` with the name it gets');
    const mention = (text: string, name: string, symbol: string) => { const d = document('src/c.rs', [text], [], []); const c = Buffer.byteLength(text.slice(0, text.lastIndexOf(name)));
      d.occurrences.push({ symbol, symbol_roles: 0, range: [0, c, c + Buffer.byteLength(name)], enclosing_range: [] }); return { more: [d] }; };
    for (const [pkg, to] of [[PKG, 'other-crate'], ['rust-analyzer cargo core 1.0.0 ', 'lib/f().']]) assert.equal(of('src/m.rs', ['fn x() {}'], mention('w!(m);', 'm', `${pkg}lib/n/m/`)), to, pkg);
    // under another name
    const at = (file: string, ...lines: string[]) => of(file, lines, { own: 'lib/z/' });
    assert.equal(at('src/z.rs', '#[path = "z.rs"]', 'pub(crate) mod m;'), 'other-crate'); assert.equal(at('src/q/z.rs', '#[cfg_attr(a, path="../src/./q/z.rs")] mod r#m;'), 'other-crate'); assert.equal(at('src/z.rs', '#[path = "q/z.rs"] mod m;'), 'lib/f().', 'another folder');
    assert.equal(at('src/z.rs', '#[path = "z.rs"] mod n; mod m;'), 'lib/f().', 'the file of a module that has its definition');
    for (const text of ['#[cfg_attr(a, path = "y.rs")] #[cfg_attr(b, path = "z.rs")] mod m;', '#[cfg_attr(a, path = "z.rs")] #[cfg_attr(b, path = "y.rs")] mod m;', '#[path = "z.rs"] /* a; b { c } */ mod m;', `#[path = "z.rs"] ${' '.repeat(600)} mod m;`, 'mod n {} #[path = "z.rs"] mod m;', 'mod a { #[path = "z.rs"] mod m; }'])
      assert.equal(at('src/z.rs', text), 'other-crate', text);
    assert.equal(at('src/z.rs', 'mod a { #![path = "z.rs"] } mod m;'), 'lib/f().', 'of the module in front'); assert.equal(at('src/z.rs', '#[path = "z.rs"] mod a { mod m; }'), 'lib/f().', 'of the module around it');
    assert.equal(of('src/\u00fc.rs', ['#[path = "\u00fc.rs"] mod m;'], { own: 'lib/z/' }), 'other-crate', 'a name that is not ASCII');
    assert.equal(of('src/z.rs', ['fn x() {}'], { own: 'lib/z/', ...mention('#[path = "z.rs"] mod \u00fc;', '\u00fc', `${PKG}bin/c/\`\u00fc\`/`) }), 'other-crate', 'a module whose name is not');
    for (const text of ['include!("z.rs");', 'include!(concat!(env!("A"), "/src/z.rs"));', 'include! { "../z.rs" }']) assert.equal(at('src/z.rs', text), 'other-crate', text);
    for (const text of ['include!("a.rs"); "z.rs"', 'include_str!("z.rs");']) assert.equal(at('src/z.rs', text), 'lib/f().', text);
    // what lies in it stays, and so do the modules in it
    assert.equal(of('src/m.rs', ['mod m;'], { target: 'lib/m/h().' }), 'lib/m/h().'); assert.equal(of('src/m.rs', ['mod m;'], { target: 'bin/y/f().' }), 'other-crate', 'to a third one: `super` can be another module in each');
    assert.equal(of('src/m.rs', ['mod m;'], { bare: true, target: 'lib/m/h().' }), 'lib/m/h().', 'a file without a module of its own'); assert.equal(of('src/m.rs', ['mod m;'], { bare: true }), 'other-crate');
    const deep = (target: string, ...also: string[]) => { const d = document('src/m/deep.rs', ['fn i() { f(); }'], [{ symbol: 'lib/m/deep/i().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }]); d.occurrences.push(module(`${PKG}lib/m/deep/`, 1)); d.occurrences[1].symbol = PKG + target;
      const lib = document('src/lib.rs', ['fn f() {}'], [F], []); lib.occurrences.push(module(`${PKG}lib/`, 1)); const m = document('src/m.rs', ['fn h() {}'], [{ symbol: 'lib/m/h().', line: 0 }], []); m.occurrences.push(module(`${PKG}lib/m/`, 1), { symbol: `${PKG}lib/m/n/`, symbol_roles: 1, range: [0, 5, 6], enclosing_range: [0, 0, 9] });
      const bin = document('src/main.rs', ['mod m;', ...also], [], []); bin.occurrences.push({ symbol: `${PKG}bin/x/m/`, symbol_roles: 0, range: [0, 4, 5], enclosing_range: [] }); return occurrences(all([d, lib, m, bin]) as Read).filter(({ o, at }) => !isDef(o) && at === 'src/m/deep.rs:1').map(({ o }) => o.noAnswer ?? o.symbol.slice(PKG.length)).join(); };
    assert.equal(deep('lib/f().'), 'other-crate'); assert.equal(deep('lib/m/h().'), 'lib/m/h().');
    assert.equal(deep('lib/m/h().', 'include!("m/deep.rs");'), 'other-crate', 'shared on its own too, and there `super` is another module');
  });
  check('a function in the call of a macro is not known to be visible from another file', () => {
    const of = (...lines: string[]) => { const line = lines.findIndex((l) => l.includes('fn f()')); const c = lines[line].indexOf('fn f()');
      const own = document('src/a.rs', lines, [{ ...F, line, item: [line, c, line, c + 9] }], []); const calls = document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }]);
      const known = structuredClone(own); lines.forEach((text, i) => macros(known, i, text)); // whether the index names the macro or not
      const [one, two] = [own, known].map((d) => became([d, structuredClone(calls)]).at(-1)); assert.equal(one, two, lines[0]); return one; };
    for (const lines of [['w! { fn f() {} }'], ['a::w!(fn f() {});'], ['w![', '{ x; } fn f() {}', '];'], ['\u00fc! { fn f() {} }'], ['w! { a!(); fn f() {} }'], ['m! { fn f() {} }']]) assert.equal(of(...lines), 'ambiguous', lines[0]);
    for (const lines of [['w! { a; } fn f() {}'], ['w!(a!(), b);', 'fn f() {}'], ['mod m { fn f() {} }'], ['// w! {', 'fn f() {}']]) assert.equal(of(...lines), 'lib/f().', lines[0]);
  });
  check('a function that an `extern` block declares is no answer: another one runs. Its symbol has no path', () => {
    // in a block, and behind a macro that writes the block: the range of both is then the macro's call
    const own = (symbol: string, text: string, item: number[]) => { const d = document('src/a.rs', [text], [{ symbol, line: 0, item }, { symbol: 'lib/h().', line: 0, item: [0, text.indexOf('fn h('), text.length] }], [{ symbol, line: 0, to: item }]);
      d.occurrences.at(-1).range = [0, text.lastIndexOf('f()'), text.lastIndexOf('f()') + 1]; return d; };
    const calls = (symbol: string) => document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol, line: 0 }]);
    const of = (...documents: ReturnType<typeof document>[]) => occurrences(all(documents) as Read).filter(({ o, at }) => !isDef(o) && /src\/[ab]\.rs/.test(at)).map(({ o }) => o.noAnswer ?? o.symbol.slice(PKG.length));
    const [block, written] = ['extern "C" { fn f(); } fn h() { f() }', 'w! { fn f(); } fn h() { f() }'];
    for (const [text, item] of [[block, [0, 13, 20]], [written, [0, 0, 14]]] as const) {
      assert.deepEqual(of(own('f().', text, [...item]), calls('f().')), ['no-definition', 'no-definition'], text);
      assert.deepEqual(of(own('f().', text, [...item]), calls('lib/f().'), document('src/c.rs', ['fn f() {}'], [F], [])), ['no-definition', 'lib/f().'], `${text}, beside one with a body`);
    }
    assert.deepEqual(of(own('lib/f().', 'extern "C" fn f() {} fn h() { f() }', [0, 0, 20]), calls('lib/f().')), ['lib/f().', 'lib/f().'], 'one with a body');
    // nor does a declaration make a function of its name one of two programs, or the other way round
    assert.deepEqual(of(calls('lib/f().'), document('src/bin/y.rs', [block], [{ symbol: 'f().', line: 0, item: [0, 13, 20] }], [])), ['no-definition']);
    assert.deepEqual(of(calls('f().'), document('src/bin/y.rs', ['fn f() {}'], [{ symbol: 'bin/y/f().', line: 0 }], [])), ['no-definition']);
  });
  check("a function of another package is left as it is, and a file that is not in the commit is left out", () => {
    const d = document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }]);
    d.occurrences[1].symbol = 'rust-analyzer cargo other 1.0.0 lib/f().';
    assert.equal(all([d]).documents[0].occurrences[1].symbol, 'rust-analyzer cargo other 1.0.0 lib/f().');
    const both = [document('src/a.rs', ['fn f() {}'], [F], []), document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }])];
    for (const there of [true, false]) { // such a file is mostly gone, with the copy that was built
      if (!there) fs.rmSync(path.join(work, 'src/a.rs'));
      const out = certainAnswers({ documents: structuredClone(both) }, work, new Set(['src/b.rs']));
      assert.deepEqual([out.documents.map((x) => x.relative_path), out.untrackedDocuments, out.noAnswer['no-definition']], [['src/b.rs'], 1, 1]);
    }
  });
  check('a definition with an empty range has only its name', () => {
    const user = document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }]);
    const d = document('src/a.rs', ['fn f() {}'], [F], []); d.occurrences[0].enclosing_range = []; assert.deepEqual(became([d, user]), ['lib/f().']);
    const hidden = document('src/a.rs', ['const _: () = {', 'fn f() {}', '};'], [{ ...F, line: 1 }], []); hidden.occurrences[0].enclosing_range = []; assert.deepEqual(became([hidden, user]), ['ambiguous'], 'it still stands where it stands');
    // it does not upset the order of the others
    const names = ['a', 'g', 'z', 'b', 'c', 'd']; const refs = [5, 1].map((line) => ({ symbol: 'lib/f().', line }));
    const callers = document('src/b.rs', names.map((name) => `fn ${name}() { f() }`), ['a', 'b', 'c', 'd', 'z', 'g'].map((name) => ({ symbol: `lib/${name}().`, line: names.indexOf(name) })), refs);
    callers.occurrences[4].enclosing_range = []; assert.deepEqual(became([document('src/a.rs', ['fn f() {}'], [F], []), callers]), ['lib/f().', 'lib/f().']);
  });
  check('columns count bytes, and a raw name is the name without its mark', () => {
    const f = document('src/a.rs', ['fn f() {}'], [F], []);
    assert.deepEqual(became([f, document('src/b.rs', ['#[cfg(no)] fn g() { "éé→"; f() }'], [], [{ symbol: 'lib/f().', line: 0 }])]), ['no-caller']);
    assert.throws(() => all([{ ...f, position_encoding: 2 }]), /src\/a\.rs: .* UTF-8 bytes/);
    const raw = document('src/a.rs', ['fn r#async() {} fn g() { r#async() }'], [{ symbol: 'lib/async().', line: 0, item: [0, 0, 15] }, { symbol: 'lib/g().', line: 0, item: [0, 16, 36] }], [{ symbol: 'lib/async().', line: 0, to: [0, 0, 15] }]);
    for (const [i, range] of [[0, [0, 3, 10]], [2, [0, 25, 32]]] as const) { raw.occurrences[i].range = [...range]; raw.occurrences[i].symbol = `${PKG}lib/\`r#async\`().`; }
    assert.deepEqual(all([raw]).documents[0].occurrences.map((o) => [o.symbol.slice(PKG.length), o.range]), [['lib/async().', [0, 5, 10]], ['lib/g().', [0, 19, 20]], ['lib/async().', [0, 27, 32]]]);
  });
  check('a comment, a string and a character hold no code, and each keeps its place', () => {
    const code = (text: string) => codeOf(Buffer.from(text)); const gone = (n: number) => ' '.repeat(n);
    for (const [text, end] of [['a // b', gone(4)], ['a /* b /* c */ d */ e', `${gone(18)} e`.slice(1)], ['a /**/ b', `${gone(4)} b`], ['a /* b', gone(4)], ['a "b\\"c" d', `${gone(6)} d`], ['a "b\nc" d', `${gone(2)}\n${gone(2)} d`],
      ['a r"b\\" c', `${gone(5)} c`], ['a br#"b"c"# d', `${gone(9)} d`], ["a '{' b", `${gone(3)} b`], ["a '\\'' b", `${gone(4)} b`], ["a '\\u{1F}' b", `${gone(8)} b`], ["a b'\\\\' b", `b${gone(4)} b`], ["a '→' b", `${gone(5)} b`]])
      assert.equal(code(text), `a ${end}`, text);
    for (const text of ["f<'a, 'b>(x: &'a T)", "'a: loop { break 'a; }", 'r#fn(a)', 'a / b * c']) assert.equal(code(text), text, text);
  });
  check('a `const _` ends at its `;`, however it is written, and without one it takes the rest of the file', () => {
    const of = (...lines: string[]) => { const line = lines.findIndex((l) => l.includes('fn f()')); const c = lines[line].indexOf('fn f()'); return became([document('src/a.rs', lines, [{ ...F, line, item: [line, c, c + 9] }], []), document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }])])[0]; };
    for (const lines of [['#[a] const _: () = {', 'fn f() {}', '};'], ['const _: () =', '{ fn f() {} };'], ['const _: fn() = || {', 'fn f() {}', '};'], ['const _: () = if A { } else {', 'fn f() {}', '};'], ["const _: () = { '}'; \"}\"; /* } */", 'fn f() {}', '};'], ['const  _ : () = {', 'fn f() {}']]) assert.equal(of(...lines), 'ambiguous', lines[0]);
    for (const lines of [['const _: () = {', '};', 'fn f() {}'], ['const _: [u8; 2] = [0; 2];', 'fn f() {}'], ['// const _: () = {', 'fn f() {}'], ['const _A: () = {', 'fn f() {} };']]) assert.equal(of(...lines), 'lib/f().', lines[0]);
  });
  check('a `(` after the name, or after its type arguments, makes a call', () => {
    const called = (text: string) => { const c = text.indexOf('f') + 1; return isCalled(codeOf(Buffer.from(text)).split('\n'), 0, c); };
    for (const t of ['f()', 'f ()', 'f::<A>()', 'f::<Vec<A>>()', 'f::<fn() -> A>()', 'f :: < A > ( )', 'f\n  ()', 'f::<\n  A,\n>()', 'f /* ( */ ()', 'f // why\n()']) assert.ok(called(t), t);
    assert.ok(!isCalled(['p == (q)'], 0, 4), 'the `eq` of an operator');
    for (const t of ['f', 'f;', 'f, ()', 'f::<A>', 'f::<A', 'f::g()', 'f.g()', 'f)()']) assert.ok(!called(t), t);
  });
  check('only calls are counted, also where another mention gets no answer', () => {
    const lines = ['use a::f; // f(', 'fn g() { f() }'];
    const of = (has: Def[]) => {
      const d = document('src/b.rs', lines, [{ symbol: 'lib/g().', line: 1 }], [{ symbol: 'lib/f().', line: 0 }, { symbol: 'lib/f().', line: 1 }]); d.occurrences[1].range = [0, 7, 8];
      const own = document('src/a.rs', ['fn f() {}', 'fn f() { f; f() }'], has, has.length ? [{ symbol: 'lib/f().', line: 1, to: [0, 0, 9] }, { symbol: 'lib/f().', line: 1, to: [0, 0, 9] }] : []);
      if (has.length) { own.occurrences.at(-2).range = [1, 9, 10]; own.occurrences.at(-1).range = [1, 12, 13]; }
      return all([own, d]);
    };
    const without = of([]); assert.deepEqual([without.noAnswer['no-definition'], occurrences(without as Read).filter(({ o }) => o.noAnswer).length], [1, 2]);
    const two = of([{ ...F, item: [0, 0, 9] }, { ...F, line: 1 }]); assert.deepEqual([two.noAnswer.ambiguous, two.toldApart], [1, 1]);
  });
  check('functions that share a name are numbered by file and place, whatever the order in the index', () => {
    const make = () => [
      document('src/a.rs', ['', 'fn f() {} fn g() { f() }', 'fn f() { f() }'], [{ symbol: 'lib/f().', line: 1, item: [1, 0, 9] }, { symbol: 'lib/f().', line: 2 }, { symbol: 'lib/g().', line: 1, item: [1, 10, 24] }], [{ symbol: 'lib/f().', line: 2, to: [2, 0, 14] }]),
      document('src/b.rs', ['fn f() { f() }'], [F], [{ symbol: 'lib/f().', line: 0, to: [0, 0, 14] }])];
    const names = (documents: ReturnType<typeof make>) => all(documents).documents.sort((a, b) => (a.relative_path < b.relative_path ? -1 : 1)).map((d) => d.occurrences.map((o) => `${o.range[0]} ${o.symbol.slice(PKG.length)}`).sort());
    const expected = [['1 lib/f(+1).', '1 lib/g().', '2 lib/f(+2).', '2 lib/f(+2).'], ['0 lib/f(+3).', '0 lib/f(+3).']];
    assert.deepEqual(names(make()), expected); assert.deepEqual(names(make().reverse()), expected);
    const turned = make(); for (const d of turned) d.occurrences.reverse(); assert.deepEqual(names(turned), expected);
  });
} finally { fs.rmSync(work, { recursive: true, force: true }); }
check('the order of the files in the index changes nothing', () => {
  const flat = (x: Read) => JSON.stringify([x.noAnswer, x.toldApart, [...x.documents].sort((a, b) => (a.relative_path < b.relative_path ? -1 : 1))]);
  const turned = read((i) => { i.documents.reverse(); return i; });
  assert.equal(flat(turned), flat(index)); assert.ok(index.toldApart > 0);
});
console.log(`${n}/${n} rust-index checks`);
