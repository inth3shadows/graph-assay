#!/usr/bin/env node
// Hermetic check of the load check (oracle/rust-load.ts): from what cargo said about a build, whether rust-analyzer's
// index of it may be used. The lines are cargo 1.101.0's own; oracle/scip-rust-test.sh runs such builds through cargo.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { loadCheck } from './rust-load.ts';

const here = import.meta.dirname;
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
const failed = (what: string) => `error: could not compile \`a\` (${what}) due to 1 previous error`;

check('a build that cargo calls complete passes, whatever it printed', () => {
  assert.deepEqual(loadCheck('', 0), { refused: [], listed: [] });
  assert.deepEqual(loadCheck('error: printed by a macro\n', 0), { refused: [], listed: [] });
});
check('a test, benchmark or example that does not compile is only listed', () => {
  const what = ['lib test', 'bin "a" test', 'example "k" test', 'test "k"', 'bench "k"', 'example "k"'];
  assert.deepEqual(loadCheck(`warning: x\n${what.map(failed).join('\n')}\n${failed('test "w"')}; 2 warnings emitted\n${failed('lib test').replace('1 previous error', '2 previous errors')}\nerror: could not compile \`a\` (test "killed")\n\nCaused by:\n  signal: 9`, 101),
    { refused: [], listed: [...what, 'test "w"', 'lib test', 'test "killed"'].map((w) => `a (${w})`) });
});
for (const [name, line] of [
  ['a library', failed('lib')], ['a program', failed('bin "a"')], ['a program named like a test', failed('bin "a test"')], ['a program whose name holds the words for a test', failed('bin "x" test) (bin "y"')], ['one whose name goes on as cargo does', failed('bin "x" test) due to (bin "y"')], ['a build script that does not compile', failed('build script')],
  ['a library whose compiler was killed', 'error: could not compile `a` (lib)'],
  ['a build script that fails', 'error: failed to run custom build command for `a v1.0.0 (/work/repo/old)`'],
  ['a build script that reports an error', 'error: dep@0.1.0: no such library'],
  ['an error this check does not know', 'error[E0000]: something new'],
]) {
  check(`${name} is refused, alone and beside a test that does not compile`, () => {
    assert.deepEqual(loadCheck(line, 101), { refused: [line], listed: [] });
    assert.deepEqual(loadCheck(`${failed('lib test')}\n${line}\n`, 101), { refused: [line], listed: ['a (lib test)'] });
  });
}
check('a line of a macro that only starts with the word is passed over', () => {
  assert.deepEqual(loadCheck(`errors so far: 0\nerror-free\n${failed('test "t"')}`, 101), { refused: [], listed: ['a (test "t")'] });
});
check('a failure that cargo does not name is refused', () => {
  assert.deepEqual(loadCheck('warning: x\n  error: indented, so quoted from elsewhere', 101).refused, ['cargo check failed and names no failure']);
});
check('a cargo that was killed is refused, whatever it had said', () => {
  assert.deepEqual(loadCheck(failed('lib test'), 137).refused, ['cargo check ended with exit 137']);
});
check('the exit status of the script is 1 for a refusal, 0 otherwise, 2 without an exit code', () => {
  const run = (...a: string[]) => spawnSync(process.execPath, [path.join(here, 'rust-load.ts'), ...a], { encoding: 'utf8' });
  assert.deepEqual([run('/dev/null', '101').status, run('/dev/null', '0').status, run('/dev/null').status], [1, 0, 2]);
  assert.match(run('/dev/null', '101').stderr, /rust-load: cargo check failed and names no failure/);
});
check('oracle/run.sh names the languages it takes when it gets another one', () => {
  const r = spawnSync('bash', [path.join(here, 'run.sh'), 'x', here, 'ruby'], { encoding: 'utf8', env: { ...process.env, CGQA_SUBJECT: 'none' } });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /language must be ts, python, go, jvm or rust/);
});
console.log(`ok    ${n} checks of the Rust load check`);
