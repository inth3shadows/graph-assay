// Hermetic reducer tests: the real ddmin, block splitting, materialization, logging and CLI, with
// the expensive `--check` replaced by a predicate over the candidate's files.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { blocks, ddmin, main, parseArgs, pinnedFiles, reduce } from './reduce.ts';
import type { Check } from './reduce.ts';
import type { Expectation } from '../lib/types.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-reduce-test-'));
try {
  // ddmin finds a minimal subset, and tries the empty set first.
  const calls: number[][] = [];
  assert.deepEqual(ddmin([1, 2, 3, 4, 5, 6, 7, 8], (keep) => { calls.push(keep); return keep.includes(3) && keep.includes(6); }), [3, 6]);
  assert.deepEqual(calls[0], []);
  assert.deepEqual(ddmin([1, 2, 3], () => true), []);
  assert.deepEqual(ddmin([1, 2, 3], () => false), [1, 2, 3]);

  // Blocks: column-0 starts; comments, blank lines and decorators join the next block; closers join the previous one.
  const go = ['package p', '', '// F does f.', 'func F() int {', '\treturn 1', '}', '', 'import (', '\t"fmt"', ')'];
  assert.deepEqual(blocks(go), [[0], [1, 2, 3, 4, 5], [6, 7, 8, 9]]);
  const py = ['import os', '@dec', 'def f():', '    return 1', '', 'class A:', '    x = 1'];
  assert.deepEqual(blocks(py), [[0], [1, 2, 3], [4, 5, 6]]);
  assert.deepEqual(blocks(['  indented first', 'x']), [[0], [1]]);
  // PR #219 R8: an indented JSDoc body belongs to the declaration after it.
  assert.deepEqual(blocks(['function a() {}', '/**', ' * Doc.', ' */', 'export function b() {}']), [[0], [1, 2, 3, 4]]);

  // Pinned files come from the expectation's targets and fromFile.
  const expect: Expectation = { issue: null, wrong: [{ from: 'run', kind: 'calls', to: 'wrong.ts:find' }],
    right: [{ from: 'run', kind: 'calls', to: 'target.ts:Handler::find', fromFile: 'caller.ts' }] };
  assert.deepEqual([...pinnedFiles(expect)].sort(), ['caller.ts', 'target.ts', 'wrong.ts']);

  // A candidate is "interesting" when caller.ts still calls find(), wrong.ts and target.ts still define
  // it, and helper.ts still defines the import caller.ts needs. Everything else is padding.
  const input = path.join(root, 'input'); fs.mkdirSync(path.join(input, 'node_modules.fixture/lib'), { recursive: true });
  const pad = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `export function ${tag}${i}() {\n  return ${i};\n}\n`).join('\n');
  fs.writeFileSync(path.join(input, 'caller.ts'), `import { helper } from './helper.ts';\n${pad(5, 'c')}\nexport function run() {\n  helper();\n  find();\n}\n${pad(5, 'd')}`);
  fs.writeFileSync(path.join(input, 'target.ts'), `${pad(4, 't')}\nexport class Handler {\n  find() {}\n}\n`);
  fs.writeFileSync(path.join(input, 'wrong.ts'), `export function find() {}\n${pad(3, 'w')}`);
  fs.writeFileSync(path.join(input, 'helper.ts'), `${pad(3, 'h')}\nexport function helper() {}\n`);
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(input, `junk${i}.ts`), pad(4, `j${i}`));
  fs.writeFileSync(path.join(input, 'tsconfig.json'), '{}');
  fs.writeFileSync(path.join(input, 'node_modules.fixture/lib/index.d.ts'), 'export {};\n');
  const read = (dir: string, f: string) => fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '';
  const seenDirs: string[] = [];
  const check: Check = (dir) => {
    seenDirs.push(dir);
    const ok = /helper\(\);/.test(read(dir, 'caller.ts')) && /find\(\);/.test(read(dir, 'caller.ts')) && /export function run\(\) \{[\s\S]*\}/.test(read(dir, 'caller.ts'))
      && /export function helper\(\) \{\}/.test(read(dir, 'helper.ts')) && /import \{ helper \}/.test(read(dir, 'caller.ts'))
      && /class Handler \{\n  find\(\) \{\}\n\}/.test(read(dir, 'target.ts')) && /export function find\(\) \{\}/.test(read(dir, 'wrong.ts'))
      && fs.existsSync(path.join(dir, 'tsconfig.json')) && fs.existsSync(path.join(dir, 'node_modules.fixture/lib/index.d.ts'));
    return { exitCode: ok ? 0 : 1, ms: 1, conditions: { subject: { ok, detail: ok ? 'BROKEN' : 'FIXED' } } };
  };
  const out = path.join(root, 'out');
  const before = fs.readFileSync(path.join(input, 'caller.ts'), 'utf8');
  const r = reduce(input, expect, 'ts', out, check, 500);
  assert.equal(r.exitCode, 0, r.detail);
  assert.equal(fs.readFileSync(path.join(input, 'caller.ts'), 'utf8'), before, 'the input is never edited');
  assert.equal(check(out).exitCode, 0, 'the result passes the check');
  for (let i = 0; i < 6; i++) assert.ok(!fs.existsSync(path.join(out, `junk${i}.ts`)), `junk${i}.ts removed`);
  assert.ok(fs.existsSync(path.join(out, 'tsconfig.json')) && fs.existsSync(path.join(out, 'node_modules.fixture/lib/index.d.ts')), 'pinned files kept');
  assert.ok(!/function [cdthw]\d/.test(['caller.ts', 'target.ts', 'wrong.ts', 'helper.ts'].map((f) => read(out, f)).join('\n')), 'padding blocks removed');
  assert.ok(r.after < r.before / 4, `${r.before} -> ${r.after}`);
  assert.deepEqual(JSON.parse(read(out, 'expect.json')), expect);
  const log = read(out, 'steps.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.length, r.steps); assert.equal(log[0].phase, 'precheck');
  assert.ok(log.every((s) => s.step && s.phase && typeof s.exitCode === 'number'));
  assert.ok(r.cached > 0, 'repeated candidates come from the cache');
  assert.ok(seenDirs.every((d) => !fs.existsSync(d) || d === out), 'step directories are removed');

  // Step cap: exit 1 with the best result so far, which still passes.
  const capped = reduce(input, expect, 'ts', path.join(root, 'capped'), check, 5);
  assert.equal(capped.exitCode, 1); assert.equal(capped.steps, 5);
  assert.equal(check(path.join(root, 'capped')).exitCode, 0);

  // An input that does not pass is refused (exit 2), and so is a non-empty --out.
  const never: Check = () => ({ exitCode: 1, ms: 1, conditions: { subject: { ok: false, detail: 'FIXED' } } });
  const refused = reduce(input, expect, 'ts', path.join(root, 'never'), never);
  assert.equal(refused.exitCode, 2); assert.match(refused.detail, /does not pass --check \(subject: FIXED\)/);
  // R7: the log that explains the refusal stays, and nothing else is written
  assert.deepEqual(fs.readdirSync(path.join(root, 'never')), ['steps.jsonl']);
  assert.throws(() => reduce(input, expect, 'ts', out, check), /not empty/);
  // A check error mid-reduction stops it rather than counting as "not interesting" (exit 2), and (R7)
  // the best result so far, which the check accepted, is still written.
  let n = 0;
  const flaky: Check = (dir) => (++n === 9 ? { exitCode: 2, ms: 1, conditions: { oracle: { ok: false, error: true, detail: 'scip crashed' } } } : check(dir));
  const errored = reduce(input, expect, 'ts', path.join(root, 'flaky'), flaky);
  assert.equal(errored.exitCode, 2); assert.match(errored.detail, /check error: scip crashed/);
  assert.equal(check(path.join(root, 'flaky')).exitCode, 0, 'the best result so far is written');

  // PR #219 R1/R5/R6: what copyFixture refuses, and an --out the reduction would write into, are refused.
  const linked = path.join(root, 'linked'); fs.cpSync(input, linked, { recursive: true });
  fs.mkdirSync(path.join(linked, 'node_modules.fixture/.bin')); fs.symlinkSync('../lib/index.d.ts', path.join(linked, 'node_modules.fixture/.bin/tool'));
  assert.throws(() => reduce(linked, expect, 'ts', path.join(root, 'linked-out'), check), /symbolic link/);
  fs.symlinkSync(input, path.join(root, 'input-link'));
  assert.throws(() => reduce(path.join(root, 'input-link'), expect, 'ts', path.join(root, 'link-out'), check), /symbolic link/);
  assert.throws(() => reduce(input, expect, 'ts', path.join(input, 'reduced'), check), /inside the input/);
  assert.ok(!fs.existsSync(path.join(input, 'reduced')), 'the input is untouched');

  // R2/R3: the output is the tree the check accepted: nested installs kept, the input's own log not copied over the new one.
  const nested = path.join(root, 'nested'); fs.cpSync(input, nested, { recursive: true });
  fs.mkdirSync(path.join(nested, 'sub/node_modules/dep'), { recursive: true }); fs.writeFileSync(path.join(nested, 'sub/node_modules/dep/index.d.ts'), 'export {};\n');
  fs.mkdirSync(path.join(nested, 'sub/node_modules.fixture/seed'), { recursive: true }); fs.writeFileSync(path.join(nested, 'sub/node_modules.fixture/seed/index.js'), 'exports.x = 1;\n');
  fs.writeFileSync(path.join(nested, 'steps.jsonl'), '{"old":true}\n');
  const needsNested: Check = (dir) => (fs.existsSync(path.join(dir, 'sub/node_modules/dep/index.d.ts')) && fs.existsSync(path.join(dir, 'sub/node_modules.fixture/seed/index.js'))
    ? check(dir) : { exitCode: 1, ms: 1, conditions: { compile: { ok: false, detail: 'nested install missing' } } });
  const nestedOut = path.join(root, 'nested-out');
  const rn = reduce(nested, expect, 'ts', nestedOut, needsNested, 500);
  assert.equal(rn.exitCode, 0, rn.detail); assert.equal(needsNested(nestedOut).exitCode, 0, 'the written output passes the same check');
  const newLog = read(nestedOut, 'steps.jsonl').trim().split('\n');
  assert.equal(newLog.length, rn.steps); assert.ok(!/"old"/.test(newLog.join('')), "the input's steps.jsonl does not replace this run's log");

  // R4: a file that becomes unused only after a block pass is removed whole, not left empty.
  const later = path.join(root, 'later'); fs.cpSync(input, later, { recursive: true });
  fs.writeFileSync(path.join(later, 'caller.ts'), `import './late.ts';\n${read(input, 'caller.ts')}`);
  fs.writeFileSync(path.join(later, 'late.ts'), pad(2, 'late'));
  const lateNeeded: Check = (dir) => (/import '\.\/late\.ts'/.test(read(dir, 'caller.ts')) && !fs.existsSync(path.join(dir, 'late.ts'))
    ? { exitCode: 1, ms: 1, conditions: { compile: { ok: false, detail: 'late.ts missing' } } } : check(dir));
  const laterOut = path.join(root, 'later-out');
  assert.equal(reduce(later, expect, 'ts', laterOut, lateNeeded, 500).exitCode, 0);
  assert.ok(!fs.existsSync(path.join(laterOut, 'late.ts')), 'late.ts removed once nothing imports it');

  // CLI.
  assert.throws(() => parseArgs([input, 'e.json', 'ts']), /usage/);
  assert.throws(() => parseArgs([input, 'e.json', 'rust', '--out', 'o']), /usage/);
  assert.throws(() => parseArgs([input, 'e.json', 'ts', '--out', 'o', '--max-steps', '0']), /positive integer/);
  assert.equal(parseArgs([input, 'e.json', 'go', '--out', 'o']).maxSteps, 200);
  const ej = path.join(root, 'expect.json'); fs.writeFileSync(ej, JSON.stringify(expect));
  const printed: string[] = [];
  assert.equal(main([input, ej, 'ts', '--out', path.join(root, 'cli')], () => check, (l) => printed.push(l)), 0);
  assert.match(printed[0], /^reduce: done - reduced \d+ to \d+ source lines in \d+ steps/);
  console.log('reduce: ddmin, blocks, pinning, reduction, cap, refusal, errors and CLI passed');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
