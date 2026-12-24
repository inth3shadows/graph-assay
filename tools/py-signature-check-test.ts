#!/usr/bin/env node
// Hermetic checks of oracle/py-signature.ts: odd signatures against the answers Python's own parser gave for them
// (py-signature-odd.json; no Python runs here), and the signatures it must say it cannot read.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { inSpans, pythonCode, signatureSpans } from '../oracle/py-signature.ts';
import { compare, type Definition } from './py-signature-check.ts';

let n = 0;
const check = (name: string, f: () => void) => { try { f(); n++; } catch (e) { console.log(`FAIL  ${name}\n${(e as Error).message}`); process.exitCode = 1; } };
const here = (f: string) => new URL(f, import.meta.url);
const source = fs.readFileSync(here('py-signature-odd.py'), 'utf8');
const { definitions } = JSON.parse(fs.readFileSync(here('py-signature-odd.json'), 'utf8')) as { definitions: Definition[] };

check('the recorded answers are for the source as it is', () => {
  const names = [...source.matchAll(/(?:^|\n)\s*(?:async )?(?:def|class)[\s\\]+([\p{XID_Continue}]+)/gu)].map((m) => m[1]).sort();
  assert.deepEqual(definitions.map((d) => d.name).sort(), names); assert.equal(names.length, 35);
});
check('every odd signature is read as Python reads it', () => assert.deepEqual(compare('odd.py', source, definitions).differences, []));
check('the comparison sees a value outside its span, an annotation inside one and a missing span', () => {
  const at = (name: string) => definitions.find((d) => d.name === name)!; const d = at('compared');
  const says = (x: Definition) => compare('odd.py', source, [x]).differences.join('\n');
  assert.match(says({ ...d, around: [...d.around, d.annotations[0]] }), /is in no span[\s\S]*3 spans for 4 defaults/);
  assert.match(says({ ...d, annotations: [d.around[0]] }), /the annotation at .* is in a span/);
  assert.match(says({ ...d, body: d.around[0][0] }), /the body is in a span/);
});

const spans = (text: string, isClass = false) => { const m = /^(?:def|class) (\w+)/.exec(text)!; const lines = pythonCode(text); return signatureSpans(lines, lines.length, 1, m[0].length, isClass); };
check('two callers on one line: the default is in a span, the body is not', () => {
  const s = spans('def f(x=g()): return h()')!;
  assert.deepEqual(s, [[[1, 8], [1, 11]]]); assert.ok(inSpans(s, [1, 8])); assert.ok(!inSpans(s, [1, 21])); assert.ok(!inSpans(s, [1, 11])); assert.ok(!inSpans(s, [1, 7]));
});
check('a class without parentheses has no bases, and is not unread', () => { assert.deepEqual(spans('class X: pass', true), []); assert.deepEqual(spans('class X[T]: pass', true), []); });
check('unread: no parenthesis after a function\'s name, or none that closes', () => { assert.equal(spans('def f: pass'), null); assert.equal(spans('def f(x=g('), null); assert.equal(spans('class X(g(', true), null); });
check('a string continued over a CRLF line end is one string', () => {
  assert.deepEqual(spans('def f(msg="a\\\r\nb)", v=g()):\r\n    return h()\r\n'), [[[1, 10], [2, 3]], [[2, 7], [2, 10]]]);
  assert.deepEqual(spans('def f(msg="""a\\\r\n)""", v=g()):\r\n    return h()\r\n'), [[[1, 10], [2, 4]], [[2, 8], [2, 11]]]);
});
check('a line end after a format spec, in a one-line string (Python 3.12 only), ends the spec', () => assert.equal(spans('def f(a=f"{\n  x:.2f\n}", b=g()): return h()')?.length, 2));
check('strings nested deeper than Python allows leave the rest unread, and are no crash', () => {
  const nested = (n: number) => `def f(a=${'f"{'.repeat(n)}1${'}"'.repeat(n)}, b=g()): pass`;
  const specs = (n: number) => `def f(a=f"${'{x:'.repeat(n)}${'}'.repeat(n)}", b=g()): pass`;
  const both = (n: number) => `def f(a=${'f"{x:{'.repeat(n)}1${'}}"'.repeat(n)}, b=g()): pass`; // two fields a string
  assert.equal(spans(both(100))?.length, 2); assert.equal(spans(both(101)), null);
  assert.equal(spans(nested(149))?.length, 2); for (const n of [2_000, 100_000]) { assert.equal(spans(nested(n)), null); assert.equal(spans(specs(n)), null); }
});
check('a string that nothing closes leaves the rest unread', () => {
  assert.equal(spans('def f(a="x, b=g()):\n    return "y"\n'), null); assert.equal(spans('def f(a=f"{d[", b=g()):\n    return 1\n'), null);
  assert.equal(spans('def f(a="x):\n    return ")\n'), null);
  assert.deepEqual(pythonCode('assert"{" in x\n'), ['assert    in x', '']); // no f-string: the word is not a prefix
  assert.deepEqual(pythonCode('x = "(\ny = (\n'), ['x =   ', '     ', '']);
});
if (!process.exitCode) console.log(`py-signature: ${n}/${n} checks`);
