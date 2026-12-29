#!/usr/bin/env node
// Hermetic check of the load check (oracle/rust-load.ts): what cargo said about a build, and whether rust-analyzer's
// index of it may be used. One case per rule. The messages are cut down to the fields cargo 1.101.0 writes that the
// check reads; oracle/scip-rust-test.sh runs the same cases through cargo itself.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { loadCheck } from './rust-load.ts';

const here = import.meta.dirname;
type Target = { kind: string[]; name: string; 'required-features'?: string[] };
const lib = (name: string): Target => ({ kind: ['lib'], name });
const bin = (name: string, ...rf: string[]): Target => ({ kind: ['bin'], name, ...(rf.length ? { 'required-features': rf } : {}) });
const macro = (name: string): Target => ({ kind: ['proc-macro'], name });
const build: Target = { kind: ['custom-build'], name: 'build-script-build' };
const id = (name: string) => `path+file:///work/${name}#0.1.0`;
/** cargo metadata for a workspace of `own` packages, with `deps` beside it, and the features each one has on. */
const metadata = (own: Record<string, Target[]>, deps: string[] = [], features: Record<string, string[]> = {}) => JSON.stringify({
  workspace_members: Object.keys(own).map(id),
  packages: [...Object.entries(own).map(([name, targets]) => ({ name, id: id(name), targets })), ...deps.map((name) => ({ name, id: id(name), targets: [lib(name)] }))],
  resolve: { nodes: [...Object.keys(own), ...deps].map((name) => ({ id: id(name), features: features[name] ?? [] })) },
});
const artifact = (pkg: string, target: Target, { test = false, files = [`lib${target.name}.rmeta`] } = {}) =>
  JSON.stringify({ reason: 'compiler-artifact', package_id: id(pkg), target, profile: { test }, filenames: files });
const ran = (pkg: string) => JSON.stringify({ reason: 'build-script-executed', package_id: id(pkg) });
const error = (pkg: string, target: Target, level = 'error') => JSON.stringify({ reason: 'compiler-message', package_id: id(pkg), target, message: { level } });
const run = (meta: string, messages: string[], stderr = '', exit = messages.length ? 0 : 101) => loadCheck(meta, messages.join('\n'), stderr, exit);
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
const passes = (r: ReturnType<typeof loadCheck>, listed: string[] = []) => assert.deepEqual(r, { refused: [], listed });
const refuses = (r: ReturnType<typeof loadCheck>, ...why: RegExp[]) => {
  assert.equal(r.refused.length, why.length, `refused: ${JSON.stringify(r.refused)}`);
  why.forEach((w, i) => assert.match(r.refused[i], w));
  assert.deepEqual(r.listed, [], 'what is refused is not also listed as harmless');
};

check('a package whose library, program and build script were built passes', () => {
  passes(run(metadata({ a: [lib('a'), bin('a'), build] }), [ran('a'), artifact('a', lib('a')), artifact('a', bin('a'))]));
});
check('a line that is no JSON (a build script or macro that prints) is passed over', () => {
  passes(run(metadata({ a: [lib('a')] }), ['hello', '{not json', '3', 'null', artifact('a', lib('a'))]));
});
check('a library that was not built is refused', () => {
  refuses(run(metadata({ a: [lib('a')] }), [error('a', lib('a'))], 'error: could not compile `a` (lib) due to 1 previous error', 101), /^a: lib a was not built/);
});
check('a program is not taken for the library of the same name', () => {
  refuses(run(metadata({ a: [lib('a'), bin('a')] }), [artifact('a', lib('a')), error('a', bin('a'))], '', 101), /^a: bin a was not built/);
});
check('the test build of a library does not stand for the library', () => {
  refuses(run(metadata({ a: [lib('a')] }), [artifact('a', lib('a'), { test: true })], '', 101), /^a: lib a was not built/);
});
check('a cdylib or staticlib is a library', () => {
  const c: Target = { kind: ['cdylib', 'staticlib'], name: 'a' };
  refuses(run(metadata({ a: [c] }), [artifact('a', bin('a'))], '', 101), /^a: lib a was not built/);
  passes(run(metadata({ a: [c] }), [artifact('a', c)]));
});
check('a build script that did not run is refused, in any member', () => {
  refuses(run(metadata({ a: [lib('a')], b: [lib('b'), build] }), [artifact('a', lib('a')), artifact('b', build), artifact('b', lib('b'))],
    'error: failed to run custom build command for `b v0.1.0 (/work/b)`', 101), /^b: its build script did not run/);
});
check('a macro that fails to link is refused, although its code compiled', () => {
  refuses(run(metadata({ m: [macro('m')] }), [artifact('m', macro('m')), error('m', macro('m'))], '', 101), /^m: macro m was not built/);
});
check('a macro that nothing uses is compiled and never linked: it passes', () => {
  passes(run(metadata({ m: [macro('m')] }), [artifact('m', macro('m'))]));
});
check('a macro that was linked passes', () => {
  passes(run(metadata({ m: [macro('m')] }), [artifact('m', macro('m'), { files: ['libm-0.so'] })]));
});
check('a macro that was linked and whose own unit tests do not compile passes', () => {
  passes(run(metadata({ m: [macro('m')] }), [artifact('m', macro('m'), { files: ['libm-0.so'] }), error('m', macro('m'))],
    'error: could not compile `m` (lib test) due to 1 previous error', 101), ['m (lib test)']);
});
check('a program behind a feature that is off is left out', () => {
  passes(run(metadata({ a: [lib('a'), bin('tool', 'cli')] }), [artifact('a', lib('a'))]));
});
check('a program behind a feature that is on must be built', () => {
  refuses(run(metadata({ a: [lib('a'), bin('tool', 'cli')] }, [], { a: ['cli'] }), [artifact('a', lib('a'))], '', 101), /^a: bin tool was not built/);
});
check('a program that cargo tried and failed to build is refused, whatever its features say', () => {
  refuses(run(metadata({ a: [lib('a'), bin('tool', 'dep/cli')] }), [artifact('a', lib('a')), error('a', bin('tool'))], '', 101), /^a: bin tool was not built/);
});
check('a test, benchmark or example that does not compile is only listed', () => {
  const stderr = 'error: could not compile `a` (bench "speed") due to 2 previous errors\nerror: could not compile `a` (lib test) due to 1 previous error; 3 warnings emitted';
  passes(run(metadata({ a: [lib('a')] }), [artifact('a', lib('a')), error('a', { kind: ['bench'], name: 'speed' }), error('a', lib('a'))], stderr, 101), ['a (bench "speed")', 'a (lib test)']);
});
check('another package that does not compile is refused, by its message or by cargo\'s own output', () => {
  const m = metadata({ a: [lib('a')] }, ['dep']);
  refuses(run(m, [artifact('a', lib('a')), error('dep', lib('dep'))], '', 101), /^dep, a package it depends on, was not built/);
  refuses(run(m, [artifact('a', lib('a'))], 'error: could not compile `dep` (lib) due to 1 previous error', 101), /^dep, a package/);
});
check('another package whose build script fails is refused: only cargo\'s own output says so', () => {
  refuses(run(metadata({ a: [lib('a')] }, ['dep']), [artifact('a', lib('a'))], 'error: failed to run custom build command for `dep v0.1.0 (/work/dep)`\n\nCaused by:', 101), /^dep, a package/);
});
check('a warning is no failure', () => {
  passes(run(metadata({ a: [lib('a')] }, ['dep']), [artifact('a', lib('a')), error('dep', lib('dep'), 'warning'), error('a', lib('a'), 'warning')]));
});
check('a cargo that was killed is refused, whatever it had built', () => {
  refuses(run(metadata({ a: [lib('a')] }), [artifact('a', lib('a'))], '', 137), /^cargo check ended with exit 137/);
});
check('metadata without a workspace member is refused', () => {
  refuses(run(metadata({}), [], '', 0), /^cargo metadata names no package/);
  assert.throws(() => loadCheck('', '', '', 0));
});
check('oracle/run.sh still refuses rust: nothing scores such an index yet (#368)', () => {
  const r = spawnSync('bash', [path.join(here, 'run.sh'), 'x', here, 'rust'], { encoding: 'utf8', env: { ...process.env, CGQA_SUBJECT: 'none' } });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /language must be ts, python, go or jvm/);
});
console.log(`ok    ${n} checks of the Rust load check`);
