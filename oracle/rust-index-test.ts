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
const main = (text: string) => lineOf(text, 'calls/src/main.rs'); const lib = (text: string) => lineOf(text, 'names/src/lib.rs'); const other = (text: string) => lineOf(text, 'names/src/other.rs'); const off = (text: string) => lineOf(text, 'names/src/off.rs');

check('what ran is what the index answers, or it gives a declaration or no answer by a rule', () => {
  const name = main('fn name(&self) -> i32;'); const dog = main('fn name(&self) -> i32 { 1 }'); const cat = main('fn name(&self) -> i32 { 2 }');
  // a trait's method through a bound, `impl Trait`, `dyn Trait` or `self`: its declaration is the answer
  const declared = [[main('        self.name()'), dog], [main('fn generic<'), cat], [main('fn impl_trait('), cat], [main('fn dynamic('), dog]];
  for (const [at] of declared) assert.ok(given.has(`${at} ${name}`), at);
  const nameless = [
    `calls/src/main.rs:125 ${lineOf('pub fn free', 'calls/src/b.rs')}`, // through a pointer: the index names the pointer there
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
  ].sort());
});
check('every reference without an answer has its reason', () => {
  assert.deepEqual([...none].sort(), [
    `${lib('in_function!();').replace(/\d+$/, (d) => `${+d + 1}`)} ambiguous helper`, // written by a macro inside the function: its range is the macro call
    `${lib('Derived::default()')} no-definition default`, `${lib('d.clone().n')} no-definition clone`, // written by `#[derive]`
    `${lib('    Config::default().n')} ambiguous default`, // the derived one has the name of the written one
    `${lib('pub fn switched_off')} no-caller helper`,
    // behind a `#[cfg]` in a body, on or off, up to the `;` or the end of the block
    `${lib('helper() + 1')} cfg helper`, `${lib('    imp()')} cfg imp`,
    `${lib('Some(build) => build()')} cfg build`, `${lib('return build();')} cfg build`, `${lib('fn imp() -> [i32')} cfg helper`, `${lib('let b = plain()')} cfg plain`,
    // `off.rs`: what a macro or an attribute may switch off, and what it leaves on up to the end of the brackets around it
    ...['on_windows! { let', 'through! { let', 'fn first()', 'fn second()', '#![cfg(windows)] let build = || 8', 'let build = || 10', 'pub fn go(&self) -> i32 { build() }', 'pub fn after(', 'let build = || 11'].map((text) => `${off(text)} cfg build`),
    `${off('let build = || 11').replace(/\d+$/, (d) => `${+d + 1}`)} cfg build`,
    `${lineOf('crate::mine()', 'names/src/both.rs')} other-crate mine`, `${lineOf('        both::twice()', 'names/src/main.rs')} other-crate twice`, // the program's own `both` and `mine`
    `${lib('shared::shared()')} other-crate shared`, `${lineOf('common::setup()', 'names/tests/two.rs')} other-crate setup`, // a file of two programs has the name that one gives it
    `${lib('written::written()')} no-definition written`, // in a file that is not in the commit
    `${lineOf('        walk(2)', 'names/src/main.rs')} ambiguous walk`, `${other('crate::helper()')} ambiguous helper`, `${other('crate::hidden()')} ambiguous hidden`, // from another file, a name that several have
    // from another file, a name whose only function in the index lies where nothing outside can call it
    ...['in_constant', 'in_static', 'in_variant', 'in_macro', 'after_attribute', 'in_closure', 'on_next_line', 'after_brace', 'in_wrapped'].map((name) => `${other(`crate::${name}()`)} ambiguous ${name}`),
    `${lib('pub struct Field')} no-caller four`, `${lineOf('fn wrap(', 'attributes/src/lib.rs')} no-caller bodies`, // in a field's type; in the function of a macro
    `${lib('pub enum Variant')} no-caller in_variant`, `${lib('fn in_closure() -> i32 { 70 }')} no-caller in_closure`, // in a variant's value; in a `const _`
  ].sort());
  assert.deepEqual([index.noAnswer, index.untrackedDocuments], [{ 'no-definition': 3, 'other-crate': 4, ambiguous: 14, cfg: 16, 'no-caller': 5 }, 1]);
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
/** What the references became, in order: the symbol without the package, or the reason. */
const became = (documents: ReturnType<typeof document>[]) => occurrences(all(documents) as Read).filter(({ o }) => !isDef(o)).map(({ o }) => o.noAnswer ?? o.symbol.slice(PKG.length));
const F = { symbol: 'lib/f().', line: 0 };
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
  check('a call outside every function, constant and static has no answer; another mention there keeps its own', () => {
    const at = (line: string, defs: Def[] = []) => became([document('src/a.rs', ['fn f() {}'], [F], []), document('src/b.rs', [line], defs, [{ symbol: 'lib/f().', line: 0 }])]);
    assert.deepEqual(at('#[cfg(no)] fn g() { f() }'), ['no-caller']);
    assert.deepEqual(at('fn g() { f() }', [{ symbol: 'lib/g().', line: 0 }]), ['lib/f().']);
    const d = document('src/b.rs', ['const N: i32 = f();'], [], [{ symbol: 'lib/f().', line: 0 }]);
    d.occurrences.push({ symbol: `${PKG}lib/N.`, symbol_roles: 1, range: [0, 6, 7], enclosing_range: [0, 0, 19] });
    assert.deepEqual(became([document('src/a.rs', ['fn f() {}'], [F], []), d]), ['lib/f().']);
    // a field is no caller, a constant of a trait or of a type is one
    const term = (symbol: string, text: string) => { const x = document('src/b.rs', [text], [], [{ symbol: 'lib/f().', line: 0 }]); const at = text.indexOf('N');
      x.occurrences.push({ symbol: `${PKG}lib/${symbol}`, symbol_roles: 1, range: [0, at, at + 1], enclosing_range: [0, 0, text.length] }); return became([document('src/a.rs', ['fn f() {}'], [F], []), x]); };
    assert.deepEqual(term('S#N.', 'pub N: [u8; f()]'), ['no-caller']);
    for (const symbol of ['T#N.', 'impl#[S]N.']) assert.deepEqual(term(symbol, 'const N: i32 = f();'), ['lib/f().'], symbol);
    assert.deepEqual(term('impl#[S]N.', 'constant!(N, f());'), ['lib/f().']);
    const mention = document('src/b.rs', ['use a::f; // f('], [], [{ symbol: 'lib/f().', line: 0 }]); mention.occurrences[0].range = [0, 7, 8];
    assert.deepEqual(became([document('src/a.rs', ['fn f() {}'], [F], []), mention]), ['lib/f().']);
  });
  check('what follows a `#[cfg]` in a body has no answer, up to the end of its statement or of the brackets around it; nor has the call of a macro that writes one', () => {
    // in this order: a macro is known only by one that stands after it
    const a = document('src/a.rs', ['fn f() {}', 'macro_rules! by_two { ($e:expr) => { by_another!($e) }; }', 'macro_rules! by_another { ($e:expr) => { cfg_no!($e) }; }', 'macro_rules! cfg_no { ($($t:tt)*) => { #[cfg(no)] { $($t)* } }; }',
      'macro_rules! w { ($(#[$a:meta])* $($t:tt)*) => { #[allow(b)] { $(#[$a])* $($t)* } }; }', 'cfg_no_more! { #[cfg(no)] }'], [F], []);
    const g = (...lines: string[]) => { const last = lines.length - 1;
      return became([a, document('src/b.rs', lines, [{ symbol: 'lib/g().', line: 0, item: [0, 0, last, Buffer.byteLength(lines[last])] }], [{ symbol: 'lib/f().', line: last }])]); };
    for (const text of ['#[cfg(no)] f()', '#[cfg(no)] #[allow(b)] return f();', '#[cfg(no)] { a(); f() }', '#[cfg(no)] for f in x { f() }', 'match x { #[cfg(no)] Some(y) => f(), _ => 1 }', '#[cfg(no)] fn h() { f() }',
      '#[cfg(no)] fn h() -> A<{ 3 }> { f() }', '#[cfg(no)] fn h() -> [u8; 3] { f() }', '#[cfg(no)] fn \u00fcber() { f() }', 'let x = S { #[cfg(no)] a: 1, b: f() };', '{ #![cfg(no)] f() }', '# [ cfg(no) ] f()', '#[cfg_attr(a, cfg(no))] f()', '#[a::before(1)] fn h() { f() }', '#[testing::before(1)] fn h() { f() }', '{ #![cfg(no)] a(); f() }', 'w!(#[cfg(no)] a(); f())', 'cfg_no! { a(); f() }', 'by_another!(f())', 'by_two!(f())', 'w! { cfg_no!(f()); }', '#[cfg(a = "]")] f()'])
      assert.deepEqual(g(`fn g() { ${text} }`), ['cfg'], text);
    assert.deepEqual(g('fn g() { #[cfg(any(', 'a, b))] f() }'), ['cfg'], 'over two lines');
    for (const text of ['#[cfg(no)] a(); f()', '#[cfg(no)] { a(); }; f()', '{ #[cfg(no)] a() } f()', '#[allow(cfg)] f()', '#[inline] fn h() { f() }', '# [ rustfmt::skip ] f()', 'cfg_no!(a()); f()', 'w!(f())', 'w!(a); #[cfg(no)] b(); f()', 'cfg_no_more!(f())', 'x[#[cfg(no)] 1]; f()', '"#[cfg(no)]"; f()', '/* #[cfg(no)] */ f()', 'if cfg!(no) { f() }', 'S { #[cfg(no)] a: 1 }; f()'])
      assert.deepEqual(g(`fn g() { ${text} }`), ['lib/f().'], text);
    // what is in the index is on: a mark counts from inside the innermost function around the call
    for (const text of ['#[cfg(yes)] fn g() { f() }', `#[a::since(1)] ${' '.repeat(300)} # [cfg(yes)] pub(crate) unsafe fn g() { f() }`, '#[cfg(yes)] #[wrap] impl S { fn g() { f() } }', '#[cfg(yes)] w! { fn g() { f() } }']) assert.deepEqual(g(text), ['lib/f().'], text);
    for (const text of ['#[wrap] impl S { #[cfg(no)] fn h() { f() } fn g() {} }', 'w! { #[cfg(no)] fn h() { f() } fn g() {} }', '#[cfg(yes)] w! { #[cfg(no)] fn h() { f() } fn g() {} }']) assert.deepEqual(g(text), ['cfg'], text); // the range of the whole
    const within = (text: string) => { const from = text.indexOf('#['); const d = document('src/b.rs', [text], [{ symbol: 'lib/g().', line: 0 }, { symbol: 'lib/h().', line: 0, item: [0, from, text.indexOf('}') + 1] }], [{ symbol: 'lib/f().', line: 0 }]); return became([a, d]); };
    assert.deepEqual(within('fn g() { #[cfg(yes)] fn h() { f() } }'), ['lib/f().']); assert.deepEqual(within('fn g() { #[inline] fn h() { #[cfg(no)] f() } }'), ['cfg']); assert.deepEqual(within('fn g() { #[cfg(yes)] fn h() { 1 } f() }'), ['cfg'], 'after it, on the way to a `;`');
    const n = document('src/b.rs', ['const N: i32 = { #[cfg(no)] f() };'], [], [{ symbol: 'lib/f().', line: 0 }]);
    n.occurrences.push({ symbol: `${PKG}lib/N.`, symbol_roles: 1, range: [0, 6, 7], enclosing_range: [0, 0, 34] }); assert.deepEqual(became([a, n]), ['cfg'], 'in a constant');
    const uses = document('src/b.rs', ['fn g() { #[cfg(no)] x(f, f()) }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }, { symbol: 'lib/f().', line: 0 }]); uses.occurrences[1].range = [0, 22, 23];
    const both = all([a, uses]); assert.deepEqual([both.noAnswer.cfg, occurrences(both as Read).filter(({ o }) => o.noAnswer === 'cfg').length], [1, 2], 'a mention has none either, and is not counted');
  });
  check('in a file that two programs have, a call out of it has no answer', () => {
    const module = (symbol: string, last: number) => ({ symbol: PKG + symbol, symbol_roles: 1, range: [0, 0, last, 0], enclosing_range: [0, 0, last, 0] });
    const says = (symbol: string, line: number) => ({ symbol: PKG + symbol, symbol_roles: 0, range: [line, 4, 5], enclosing_range: [] as number[] });
    const of = (other: string, target = 'lib/f().', more: string[] = [], pkg = PKG) => {
      const lib = document('src/lib.rs', ['mod m;', 'fn f() {}'], [{ ...F, line: 1 }], []); lib.occurrences.push(module('lib/', 1), says('lib/m/', 0));
      const m = document('src/m.rs', ['fn g() { f(); }', 'fn h() {}'], [{ symbol: 'lib/m/g().', line: 0 }, { symbol: 'lib/m/h().', line: 1 }], [{ symbol: 'lib/f().', line: 0 }]);
      m.occurrences.unshift(module('lib/m/', 1)); Object.assign(m.occurrences.at(-1), { symbol: PKG + target, enclosing_range: target === 'lib/m/h().' ? [1, 0, 9] : [] });
      const bin = document('src/main.rs', [other], [], []); bin.occurrences.push(module('bin/x/', 0), ...more.map((s) => module(s, 0)), { ...says('', 0), symbol: `${pkg}bin/x/m/`, range: [0, other.search(/(r#)?m;/), other.indexOf(';')] });
      return became([lib, m, bin, document('src/bin/y.rs', ['fn f() {}'], [{ symbol: 'bin/y/f().', line: 0 }], [])]).filter((x) => !x.endsWith('/'));
    };
    for (const text of ['mod m;', 'pub mod r#m;']) assert.deepEqual(of(text), ['other-crate'], text);
    assert.deepEqual(of('use m;'), ['lib/f().'], 'no module of its own'); assert.deepEqual(of('mod m;', 'lib/f().', ['bin/x/m/']), ['lib/f().'], 'its own file');
    assert.deepEqual(of('mod m;', 'lib/f().', [], 'rust-analyzer cargo q 0.1.0 '), ['lib/f().'], 'of another package');
    assert.deepEqual(of('mod m;', 'lib/m/h().'), ['lib/m/h().'], 'not out of it'); assert.deepEqual(of('mod m;', 'bin/y/f().'), ['bin/y/f().'], 'to a third one, the same for both');
    // a module written in a file is not that file
    const lib = document('src/lib.rs', ['mod m {}', 'fn g() { f() }'], [{ symbol: 'lib/g().', line: 1 }], [{ symbol: 'lib/a/f().', line: 1 }]); lib.occurrences.unshift(module('lib/', 1), { ...module('lib/m/', 0), range: [0, 4, 5] });
    const bin = document('src/main.rs', ['mod m;'], [], []); bin.occurrences.push(module('bin/x/', 0), says('bin/x/m/', 0));
    assert.deepEqual(became([lib, document('src/a.rs', ['fn f() {}'], [{ symbol: 'lib/a/f().', line: 0 }], []), bin]).filter((x) => !x.endsWith('/')), ['lib/a/f().']);
  });
  check('a function in the call of a macro is not known to be visible from another file', () => {
    const of = (...lines: string[]) => { const line = lines.findIndex((l) => l.includes('fn f()')); const c = lines[line].indexOf('fn f()');
      return became([document('src/a.rs', lines, [{ ...F, line, item: [line, c, line, c + 9] }], []), document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }])])[0]; };
    for (const lines of [['w! { fn f() {} }'], ['a::w!(fn f() {});'], ['w![', '{ x; } fn f() {}', '];'], ['\u00fc! { fn f() {} }'], ['w! { a!(); fn f() {} }']]) assert.equal(of(...lines), 'ambiguous', lines[0]);
    for (const lines of [['w! { a; } fn f() {}'], ['w!(a!(), b);', 'fn f() {}'], ['mod m { fn f() {} }'], ['// w! {', 'fn f() {}']]) assert.equal(of(...lines), 'lib/f().', lines[0]);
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
    const d = document('src/a.rs', ['fn f() {}'], [F], []); d.occurrences[0].enclosing_range = [];
    assert.deepEqual(became([d, document('src/b.rs', ['fn g() { f() }'], [{ symbol: 'lib/g().', line: 0 }], [{ symbol: 'lib/f().', line: 0 }])]), ['lib/f().']);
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
      const own = document('src/a.rs', ['fn f() {} type T = [f]; // f(', 'fn f() { f() }'], has, has.length ? [{ symbol: 'lib/f().', line: 0, to: [0, 0, 9] }, { symbol: 'lib/f().', line: 1, to: [0, 0, 9] }] : []);
      if (has.length) { own.occurrences.at(-2).range = [0, 20, 21]; own.occurrences.at(-1).range = [1, 9, 10]; }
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
