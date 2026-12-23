#!/usr/bin/env node
// Hermetic checks of oracle/py-signature.ts: odd signatures against the answers Python's own parser gave for them
// (py-signature-odd.json; no Python runs here), and the signatures it must say it cannot read.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { blankPython, inSpans, signatureSpans } from '../oracle/py-signature.ts';
import { compare, type Definition } from './py-signature-check.ts';

let n = 0;
const check = (name: string, f: () => void) => { try { f(); n++; } catch (e) { console.log(`FAIL  ${name}\n${(e as Error).message}`); process.exitCode = 1; } };
const here = (f: string) => new URL(f, import.meta.url);
const source = fs.readFileSync(here('py-signature-odd.py'), 'utf8');
const { definitions } = JSON.parse(fs.readFileSync(here('py-signature-odd.json'), 'utf8')) as { definitions: Definition[] };

check('the recorded answers are for the source as it is', () => {
  const names = [...source.matchAll(/(?:^|\n)\s*(?:async )?(?:def|class)[\s\\]+([\p{L}\p{N}_]+)/gu)].map((m) => m[1]).sort();
  assert.deepEqual(definitions.map((d) => d.name).sort(), names); assert.equal(names.length, 22);
});
check('every odd signature is read as Python reads it', () => assert.deepEqual(compare('odd.py', source, definitions).differences, []));
check('the comparison sees a value outside its span, an annotation inside one and a missing span', () => {
  const at = (name: string) => definitions.find((d) => d.name === name)!; const d = at('compared');
  const says = (x: Definition) => compare('odd.py', source, [x]).differences.join('\n');
  assert.match(says({ ...d, around: [...d.around, d.annotations[0]] }), /is in no span[\s\S]*3 spans for 4 defaults/);
  assert.match(says({ ...d, annotations: [d.around[0]] }), /the annotation at .* is in a span/);
  assert.match(says({ ...d, body: d.around[0][0] }), /the body is in a span/);
});

const spans = (text: string, isClass = false) => { const b = blankPython(text); const m = /^(?:def|class) (\w+)/.exec(text)!; return signatureSpans(b, b.lines.length, 1, m[0].length, isClass); };
check('two callers on one line: the default is in a span, the body is not', () => {
  const s = spans('def f(x=g()): return h()')!;
  assert.deepEqual(s, [[[1, 8], [1, 11]]]); assert.ok(inSpans(s, [1, 8])); assert.ok(!inSpans(s, [1, 21])); assert.ok(!inSpans(s, [1, 11])); assert.ok(!inSpans(s, [1, 7]));
});
check('a class without parentheses has no bases, and is not unread', () => { assert.deepEqual(spans('class X: pass', true), []); assert.deepEqual(spans('class X[T]: pass', true), []); });
check('unread: nested same quotes in an f-string hide a bracket', () => assert.equal(spans('def f(a=f"{d["("]}", b=g()): return b'), null));
const unread = (name: string, text: string, isClass = false) => check(`unread: ${name}`, () => assert.equal(spans(text, isClass), null));
unread('a quote reused in an f-string field exposes a closing bracket', 'def f(a=f"{d[")"]}", b=g()): return b');
unread('a quote reused in an f-string field exposes a comma', 'def f(a=f"{", ".join(g())}"): return a');
unread('a quote reused after a string that holds a brace', 'def f(a=f"{\'}\' + d[")"]}", b=g()): return b');
unread('a quote reused after an inner pair of braces', 'def f(a=f"{ {1: 2}[d[")"]] }", b=g()): return b');
unread('the string\'s quote inside another string in a field', 'def f(a=f"{d[\'")\']}", b=g()): return b');
unread('the prefix in other spellings', 'def f(a=Fr"{d[")"]}", b=g()): return b');
unread('a class base with such an f-string', 'class C(g(rf"{d[")"]}"), h()): pass', true);
unread('an f-string field over a line end', 'def f(a=f"{\n  d[1])}", b=g()): return b');
unread('a string continued over a CRLF line end', 'def f(msg="a\\\r\nb)", v=g()):\r\n    return h()\r\n');
check('unread: an earlier string that ended too early blanks the statement', () => {
  const b = blankPython('x = f"{"""a"""}"\ndef f(a=g()): pass\n'); assert.equal(signatureSpans(b, b.lines.length, 2, 5, false), null);
  // a class with no parenthesis after its name has no bases, so a blanked one would read as that
  const c = blankPython('x = f"{"""a"""}"\nclass C(g()):\n    """doc"""\n'); assert.equal(signatureSpans(c, c.lines.length, 2, 7, true), null);
});
check('an f-string that closes its fields is read', () => {
  for (const s of ['f"{x}"', 'f"{{"', 'f"{x:{w}}"', 'f"{ {1: 2}[1] }"', 'f"{\'{\'}"', 'Rf"{d[\'(\']}"', '"{"', 'f""']) assert.equal(spans(`def f(a=${s}, b=g()): pass`)?.length, 2, s);
});
check('unread: no parenthesis after a function\'s name, or none that closes', () => { assert.equal(spans('def f: pass'), null); assert.equal(spans('def f(x=g('), null); assert.equal(spans('class X(g(', true), null); });
check('a quote left open ends with its line', () => assert.deepEqual(blankPython('x = "(\ny = (\n').lines, ['x =   ', 'y = (', '']));
if (!process.exitCode) console.log(`py-signature: ${n}/${n} checks`);
