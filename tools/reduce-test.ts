// Hermetic reducer tests: the real ddmin, block splitting, materialization, logging and CLI, with
// the expensive `--check` replaced by a predicate over the candidate's files.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { blocks, ddmin, main, parseArgs, pinnedFiles, pythonOptions, reduce } from './reduce.ts';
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
  // round 2: code after a one-line comment on the same line is code
  assert.deepEqual(blocks(['/* eslint-disable */ export function helper() {}', 'export function b() {}']), [[0], [1]]);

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
  // A check error the environment causes (the last accepted state fails too) stops the run (exit 2),
  // and (R7) the best result so far, which the check accepted, is still written.
  let n = 0;
  const broken: Check = (dir) => (++n >= 9 ? { exitCode: 2, ms: 1, conditions: { oracle: { ok: false, error: true, detail: 'scip crashed' } } } : check(dir));
  const errored = reduce(input, expect, 'ts', path.join(root, 'flaky'), broken);
  assert.equal(errored.exitCode, 2); assert.match(errored.detail, /check error: scip crashed/);
  assert.equal(check(path.join(root, 'flaky')).exitCode, 0, 'the best result so far is written');
  // Round 2, V1: a check error the candidate causes (the last accepted state still passes) is "not interesting".
  const candidateCrash: Check = (dir) => (read(dir, 'caller.ts') && !/import \{ helper \}/.test(read(dir, 'caller.ts'))
    ? { exitCode: 2, ms: 1, conditions: { subject: { ok: false, error: true, detail: 'indexer crashed on this candidate' } } } : check(dir));
  const crashOut = path.join(root, 'crash-out'); const crashed = reduce(input, expect, 'ts', crashOut, candidateCrash, 500);
  assert.equal(crashed.exitCode, 0, crashed.detail); assert.ok(crashed.after < crashed.before / 4, `${crashed.before} -> ${crashed.after}`);
  assert.ok(read(crashOut, 'steps.jsonl').includes('"phase":"recheck"'), 'the recheck is logged');
  // V2: a check error on the input itself writes only the log.
  const preErr = reduce(input, expect, 'ts', path.join(root, 'pre-err'), () => ({ exitCode: 2, ms: 1, conditions: { oracle: { ok: false, error: true, detail: 'down' } } }));
  assert.equal(preErr.exitCode, 2); assert.deepEqual(fs.readdirSync(path.join(root, 'pre-err')), ['steps.jsonl']);
  // Round 3, W1: so does any error thrown before the input is accepted (a full /tmp, a failed copy).
  const preThrow = reduce(input, expect, 'ts', path.join(root, 'pre-throw'), () => { throw new Error('ENOSPC: no space left on device, mkdtemp'); });
  assert.equal(preThrow.exitCode, 2); assert.match(preThrow.detail, /ENOSPC/); assert.doesNotMatch(preThrow.detail, /best result/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'pre-throw')), ['steps.jsonl']);
  // W5: setting up --out failing leaves no temp directory behind.
  const tmpRoot = fs.mkdtempSync(path.join(root, 'tmpdir-')); const savedTmp = process.env.TMPDIR; process.env.TMPDIR = tmpRoot;
  try {
    fs.writeFileSync(path.join(root, 'a-file'), 'x\n');
    assert.throws(() => reduce(input, expect, 'ts', path.join(root, 'a-file', 'out'), check), /ENOTDIR|EEXIST/);
    assert.deepEqual(fs.readdirSync(tmpRoot), [], 'no graph-assay-reduce-* left');
  } finally { if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp; }
  // V4: any other failure after the precheck still writes the best result.
  let m = 0;
  const throwing: Check = (dir) => { if (++m === 9) throw new Error('ENOSPC: no space left on device'); return check(dir); };
  const thrown = reduce(input, expect, 'ts', path.join(root, 'thrown'), throwing);
  assert.equal(thrown.exitCode, 2); assert.match(thrown.detail, /ENOSPC/); assert.equal(check(path.join(root, 'thrown')).exitCode, 0);

  // PR #219 R1/R5/R6: what copyFixture refuses, and an --out the reduction would write into, are refused.
  const linked = path.join(root, 'linked'); fs.cpSync(input, linked, { recursive: true });
  fs.mkdirSync(path.join(linked, 'node_modules.fixture/.bin')); fs.symlinkSync('../lib/index.d.ts', path.join(linked, 'node_modules.fixture/.bin/tool'));
  assert.throws(() => reduce(linked, expect, 'ts', path.join(root, 'linked-out'), check), /symbolic link/);
  // F3: a link where copyFixture never looks (a root node_modules, .git) is not refused
  const npmLinked = path.join(root, 'npm-linked'); fs.cpSync(input, npmLinked, { recursive: true });
  fs.mkdirSync(path.join(npmLinked, 'node_modules/.bin'), { recursive: true }); fs.symlinkSync('../typescript/bin/tsc', path.join(npmLinked, 'node_modules/.bin/tsc'));
  fs.mkdirSync(path.join(npmLinked, '.git')); fs.symlinkSync('missing', path.join(npmLinked, '.git/dangling'));
  assert.equal(reduce(npmLinked, expect, 'ts', path.join(root, 'npm-linked-out'), check, 500).exitCode, 0);
  fs.symlinkSync(input, path.join(root, 'input-link'));
  assert.throws(() => reduce(path.join(root, 'input-link'), expect, 'ts', path.join(root, 'link-out'), check), /symbolic link/);
  assert.throws(() => reduce(input, expect, 'ts', path.join(input, 'reduced'), check), /inside the input/);
  // V3: a child whose name starts with `..`, and an --out reached through a link into the input
  assert.throws(() => reduce(input, expect, 'ts', path.join(input, '..reduced'), check), /inside the input/);
  fs.symlinkSync(input, path.join(root, 'into-input'));
  assert.throws(() => reduce(input, expect, 'ts', path.join(root, 'into-input', 'reduced'), check), /inside the input/);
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

  // Round 2: what copyFixture hides from the check is not in the candidates or the output either.
  const hidden = path.join(root, 'hidden'); fs.cpSync(input, hidden, { recursive: true });
  // W3: sources there too (.env.ts, .claude/x.ts, .codegraph-cache/h.ts) are not sources
  for (const f of ['.git/HEAD', '.env', '.env.local', 'AGENTS.md', '.codegraph/x', 'node_modules/stray/index.js', '.env.ts', '.claude/x.ts', '.codegraph-cache/h.ts']) {
    fs.mkdirSync(path.dirname(path.join(hidden, f)), { recursive: true }); fs.writeFileSync(path.join(hidden, f), 'x\n');
  }
  const sawHidden: string[] = [];
  const noHidden: Check = (dir) => { for (const f of ['.git', '.env', '.env.local', 'AGENTS.md', '.codegraph', 'node_modules', '.env.ts', '.claude', '.codegraph-cache']) if (fs.existsSync(path.join(dir, f))) sawHidden.push(f); return check(dir); };
  const hiddenOut = path.join(root, 'hidden-out');
  assert.equal(reduce(hidden, expect, 'ts', hiddenOut, noHidden, 500).exitCode, 0);
  assert.deepEqual([...new Set(sawHidden)], [], 'candidates hold nothing copyFixture hides');
  for (const f of ['.git', '.env', '.env.local', 'AGENTS.md', '.codegraph', 'node_modules', '.env.ts', '.claude', '.codegraph-cache']) assert.ok(!fs.existsSync(path.join(hiddenOut, f)), `${f} not in --out`);

  // R4: a file that becomes unused only after a block pass is removed whole, not left empty.
  const later = path.join(root, 'later'); fs.cpSync(input, later, { recursive: true });
  fs.writeFileSync(path.join(later, 'caller.ts'), `import './late.ts';\n${read(input, 'caller.ts')}`);
  fs.writeFileSync(path.join(later, 'late.ts'), pad(2, 'late'));
  const lateNeeded: Check = (dir) => (/import '\.\/late\.ts'/.test(read(dir, 'caller.ts')) && !fs.existsSync(path.join(dir, 'late.ts'))
    ? { exitCode: 1, ms: 1, conditions: { compile: { ok: false, detail: 'late.ts missing' } } } : check(dir));
  const laterOut = path.join(root, 'later-out');
  assert.equal(reduce(later, expect, 'ts', laterOut, lateNeeded, 500).exitCode, 0);
  assert.ok(!fs.existsSync(path.join(laterOut, 'late.ts')), 'late.ts removed once nothing imports it');

  // #220 (1): a failed final write leaves only the log in --out and reports the write error with the run's own outcome.
  // An input file that becomes unreadable after the last step makes the final copy fail, as a full disk would.
  // Root reads any file, so the case is skipped there.
  if (process.getuid?.() !== 0) {
    for (const [tag, max, expectDetail] of [['cap', 6, /step cap 6 hit/], ['error', 500, /ENOSPC/]] as const) {
      const src = path.join(root, `write-fails-in-${tag}`); fs.cpSync(input, src, { recursive: true });
      const data = path.join(src, 'data.txt'); fs.writeFileSync(data, 'x\n'); let calls = 0;
      const lockAt: Check = (dir) => {
        if (++calls === 6) { fs.chmodSync(data, 0o000); if (tag === 'error') throw new Error('ENOSPC: no space left on device'); }
        return check(dir);
      };
      const wOut = path.join(root, `write-fails-${tag}`);
      try {
        const w = reduce(src, expect, 'ts', wOut, lockAt, max);
        assert.equal(w.exitCode, 2, w.detail); assert.match(w.detail, expectDetail); assert.match(w.detail, /EACCES/);
        assert.deepEqual(fs.readdirSync(wOut), ['steps.jsonl'], `${tag}: no partial result in --out`);
      } finally { fs.chmodSync(data, 0o644); }
    }
  } else console.log('skip  #220 (1): root reads an unreadable file');

  // Review round 1: a rename that fails part-way moves back what was already moved. A non-empty directory planted in --out
  // under the name of the last entry (wrong.ts, in sorted order) makes that rename fail after the others succeeded.
  {
    const rOut = path.join(root, 'rename-fails'); let calls = 0;
    const plantAt: Check = (dir) => { if (++calls === 6) { fs.mkdirSync(path.join(rOut, 'wrong.ts/x'), { recursive: true }); } return check(dir); };
    const rr = reduce(input, expect, 'ts', rOut, plantAt, 6);
    assert.equal(rr.exitCode, 2, rr.detail); assert.match(rr.detail, /^writing the result failed: .*--out holds only steps\.jsonl \(the run: step cap 6 hit/);
    assert.deepEqual(fs.readdirSync(rOut).sort(), ['steps.jsonl', 'wrong.ts'], 'entries moved before the failure are moved back out');
    assert.deepEqual(fs.readdirSync(path.join(rOut, 'wrong.ts')), ['x']);
  }

  // #220 (2): candidates that crash the check are counted, so a run where every one crashes does not read as a plain "done".
  const allCrashIn = path.join(root, 'all-crash'); fs.cpSync(input, allCrashIn, { recursive: true });
  const same = (dir: string) => fs.readdirSync(allCrashIn).every((f) => !f.endsWith('.ts') || read(dir, f) === read(allCrashIn, f)) && fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).length === fs.readdirSync(allCrashIn).filter((f) => f.endsWith('.ts')).length;
  const allCrash: Check = (dir) => (same(dir) ? check(dir) : { exitCode: 2, ms: 1, conditions: { subject: { ok: false, error: true, detail: 'indexer crashed' } } });
  const ac = reduce(allCrashIn, expect, 'ts', path.join(root, 'all-crash-out'), allCrash, 500);
  assert.ok(ac.exitCode === 0 || ac.exitCode === 1, ac.detail); assert.equal(ac.after, ac.before);
  assert.ok(ac.crashed > 0); assert.match(ac.detail, new RegExp(`${ac.crashed} candidates made the check error`));
  assert.match(crashed.detail, /\d+ candidates? made the check error/, 'a run with some crashing candidates says so');

  // #220 (3): a crash in a candidate that already failed a normal condition needs no recheck.
  const crashAndFail: Check = (dir) => (read(dir, 'caller.ts') && !/import \{ helper \}/.test(read(dir, 'caller.ts'))
    ? { exitCode: 2, ms: 1, conditions: { subject: { ok: false, error: true, detail: 'indexer crashed' }, compile: { ok: false, detail: 'helper is not defined' } } } : check(dir));
  const cfOut = path.join(root, 'crash-fail-out'); const cf = reduce(input, expect, 'ts', cfOut, crashAndFail, 500);
  assert.equal(cf.exitCode, 0, cf.detail);
  assert.ok(!read(cfOut, 'steps.jsonl').includes('"phase":"recheck"'), 'no recheck when a normal condition failed');
  assert.ok(cf.crashed > 0, 'a candidate that errored and failed normally still counts as one that made the check error');

  // #220 (5): project files that are sources (__init__.py) are shrunk too, though never removed whole.
  const pyPkg = path.join(root, 'py-pkg'); fs.mkdirSync(path.join(pyPkg, 'pkg'), { recursive: true });
  const pyPad = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `def ${tag}${i}():\n    return ${i}\n`).join('\n');
  fs.writeFileSync(path.join(pyPkg, 'pkg/__init__.py'), `${pyPad(4, 'p')}\nclass Target:\n    def run(self):\n        pass\n`);
  fs.writeFileSync(path.join(pyPkg, 'main.py'), 'from pkg import Target\n\nTarget().run()\n');
  fs.mkdirSync(path.join(pyPkg, 'other')); fs.writeFileSync(path.join(pyPkg, 'other/__init__.py'), pyPad(2, 'o'));
  fs.mkdirSync(path.join(pyPkg, 'empty')); fs.writeFileSync(path.join(pyPkg, 'empty/__init__.py'), '');
  const pyExpect: Expectation = { issue: null, wrong: [{ from: 'main.py', kind: 'calls', to: 'pkg/__init__.py:Target::run' }], right: [] };
  const pyCheck: Check = (dir) => {
    const ok = /class Target:\n    def run\(self\):\n        pass/.test(read(dir, 'pkg/__init__.py')) && /Target\(\)\.run\(\)/.test(read(dir, 'main.py')) && /from pkg import Target/.test(read(dir, 'main.py'));
    return { exitCode: ok ? 0 : 1, ms: 1, conditions: { subject: { ok, detail: ok ? 'BROKEN' : 'FIXED' } } };
  };
  const pyOut = path.join(root, 'py-pkg-out'); const rp = reduce(pyPkg, pyExpect, 'python', pyOut, pyCheck, 500);
  assert.equal(rp.exitCode, 0, rp.detail); assert.ok(!/def p\d/.test(read(pyOut, 'pkg/__init__.py')), `__init__.py shrunk: ${read(pyOut, 'pkg/__init__.py')}`);
  assert.ok(fs.existsSync(path.join(pyOut, 'other/__init__.py')), 'an __init__.py the check does not need is emptied, never removed');
  assert.ok(!/def o\d/.test(read(pyOut, 'other/__init__.py')));
  assert.ok(!read(pyOut, 'steps.jsonl').includes('empty/__init__.py'), 'an empty file costs no step');

  // #220 (6): a source that is not valid UTF-8 keeps its bytes.
  const latin = path.join(root, 'latin'); fs.cpSync(input, latin, { recursive: true });
  const latinBytes = Buffer.concat([Buffer.from('// caf'), Buffer.from([0xe9]), Buffer.from('\n'), fs.readFileSync(path.join(input, 'wrong.ts'))]);
  fs.writeFileSync(path.join(latin, 'wrong.ts'), latinBytes);
  const hasByte = (dir: string) => fs.existsSync(path.join(dir, 'wrong.ts')) && fs.readFileSync(path.join(dir, 'wrong.ts')).includes(Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  const byteCheck: Check = (dir) => (hasByte(dir) ? check(dir) : { exitCode: 1, ms: 1, conditions: { compile: { ok: false, detail: 'latin-1 byte lost' } } });
  const latinOut = path.join(root, 'latin-out'); const rl = reduce(latin, expect, 'ts', latinOut, byteCheck, 500);
  assert.equal(rl.exitCode, 0, rl.detail); assert.ok(hasByte(latinOut), 'the byte 0xE9 is written back as it was');

  // CLI.
  assert.throws(() => parseArgs([input, 'e.json', 'ts']), /usage/);
  assert.throws(() => parseArgs([input, 'e.json', 'rust', '--out', 'o']), /usage/);
  assert.throws(() => parseArgs([input, 'e.json', 'ts', '--out', 'o', '--max-steps', '0']), /positive integer/);
  assert.equal(parseArgs([input, 'e.json', 'go', '--out', 'o']).maxSteps, 200);
  const ej = path.join(root, 'expect.json'); fs.writeFileSync(ej, JSON.stringify(expect));
  const printed: string[] = [];
  assert.equal(main([input, ej, 'ts', '--out', path.join(root, 'cli')], () => check, (l) => printed.push(l)), 0);
  assert.match(printed[0], /^reduce: done - reduced \d+ to \d+ source lines in \d+ steps/);
  // Python options: the baseline is computed at the first check (after reduce's refusals and log), once;
  // an input with no baseline still gets its precheck, which then reports the input's own error.
  let compiles = 0;
  const stub = (r: { ok: boolean; detail: string; problems?: string[] }) => ({ subject: () => { throw new Error('unused'); }, oracle: () => { throw new Error('unused'); }, compile: () => { compiles++; return r; } });
  const pyIn = path.join(root, 'py-in'); fs.mkdirSync(pyIn); fs.writeFileSync(path.join(pyIn, 'a.py'), 'import gone\n');
  const withBase = pythonOptions(pyIn, stub({ ok: false, detail: '1 Python problem', problems: ['a.py: gone'] }) as any);
  assert.equal(compiles, 0, 'nothing runs before the first check');
  assert.deepEqual(withBase(), { pyInput: pyIn, pyBaseline: ['a.py: gone'] });
  withBase(); assert.equal(compiles, 1, 'the baseline is computed once');
  const noBase = pythonOptions(pyIn, stub({ ok: false, detail: 'compiler exited 1: SyntaxError' }) as any);
  assert.deepEqual(noBase(), { pyInput: pyIn }, 'an input that does not compile has no baseline, and no error is thrown');
  compiles = 0; noBase(); assert.equal(compiles, 0, 'a failed baseline is not retried');
  const failing = pythonOptions(pyIn, { ...stub({ ok: true, detail: '' }), compile: () => { throw new Error('compiler: pyright exited 3: bad config'); } } as any);
  assert.throws(() => failing(), /pyright exited 3/, 'any other baseline failure is the error, not swallowed');
  console.log('reduce: ddmin, blocks, pinning, reduction, cap, refusal, errors, CLI and Python options passed');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
