#!/usr/bin/env node
// Hermetic checks of oracle/ts-ast.ts on in-memory sources: the binding at a local's definition, and
// positions the source does not hold (review of SPEC v7.0, round 3).
import { tsBindings, type Binding } from './ts-ast.ts';

let n = 0; let failed = 0;
const check = (name: string, ok: boolean) => { n++; if (!ok) { failed++; console.log(`FAIL  ${name}`); } };
const files: Record<string, string> = {};
const at = tsBindings((f) => files[f] ?? '');
// The binding of the `k`-th occurrence of `token` in file `f` (1-based line, UTF-16 column of its start).
const of = (f: string, token: string, k = 1, shift = 0): Binding => {
  const text = files[f].replace(/^﻿/, '');
  let i = -1; for (let j = 0; j < k; j++) i = text.indexOf(token, i + 1);
  const before = text.slice(0, i).split('\n');
  return at(f, before.length, before[before.length - 1].length + shift);
};

files['a.ts'] = [
  "export function quoted() { const o = { 'sha-256': (s: string) => s, \"q\"() { return 'q'; }, 'v': 1 }; return o['sha-256']('a') + o.q(); }",
  'export function priv() { class K { #p = () => 1; #m() { return 2; } #v = 3; run() { return this.#p() + this.#m(); } } return new K().run(); }',
  'export function bound() { const h = function () { return 1; }.bind(null); const k = (() => 2).bind(null); const r = f.bind(null); return h() + k() + r(); }',
  "export function mod() { const x = module.require('x'); const y = other.require('y'); return x + y; }",
].join('\n');
check('a quoted property bound to an arrow is callable (X2)', of('a.ts', "'sha-256'") === 'callable' && of('a.ts', "'sha-256'", 1, 1) === 'callable');
check('a quoted method name is callable (X2)', of('a.ts', '"q"') === 'callable');
check('a quoted property bound to a value is not (X2)', of('a.ts', "'v'") === 'other');
check('a private field bound to an arrow and a private method are callable (X2)', of('a.ts', '#p') === 'callable' && of('a.ts', '#m') === 'callable');
check('a private field bound to a value is not (X2)', of('a.ts', '#v') === 'other');
check('a function or arrow bound with .bind() is callable, any other .bind() is not (X4)', of('a.ts', 'h =') === 'callable' && of('a.ts', 'k =') === 'callable' && of('a.ts', 'r =') === 'other');
check('module.require is a require, other.require is not (X7)', of('a.ts', 'x =') === 'module' && of('a.ts', 'y =') === 'other');

files['b.ts'] = 'function f() { const g = () => 1; }\nx\n';
let threw = '';
try {
  for (const [line, col] of [[1, 500], [2, 9], [3, 500], [0, 0], [99, 0]] as const) if (at('b.ts', line, col) !== 'other') threw += ` ${line}:${col} not other`;
  if (at('missing.ts', 1, 40) !== 'other') threw += ' missing file not other';
} catch (e) { threw += ` threw ${(e as Error).message}`; }
check(`a position past the source is 'other', never an error (X1)${threw}`, threw === '');

// a column one past a line's newline is not the next line's first name (Y2), with LF or CRLF
files['c.ts'] = 'const o = {\nf: () => 1 };\n'; files['d.ts'] = 'const o = {\r\nf: () => 1 };\n';
check('a column past the end of line 1 does not read line 2 (Y2)', at('c.ts', 1, 12) === 'other' && at('d.ts', 1, 13) === 'other' && at('c.ts', 2, 0) === 'callable');

files['bom.ts'] = '﻿export function b() { const f = () => 1; return f(); }\n';
check('a BOM file reads line 1 at the columns SCIP gives (X9)', of('bom.ts', 'f =') === 'callable');

console.log(`${n - failed}/${n} ts-ast checks`);
if (failed) process.exit(1);
