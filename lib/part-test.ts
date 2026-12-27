#!/usr/bin/env node
// Checks of lib/part.ts (#388): how each way a container can end counts, what is taken from its directory, and the record.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fsDefault, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { ending, GRAPH_LIMIT, hashes, PART_SCHEMA, STEPS, takeFile, takeIndex, treeHash, validatePart, type Ended, type Part } from './part.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-part-')); let n = 0; let dirs = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
const end = (exit: number | null = 0, more: Partial<Ended> = {}): Ended => ({ exit, memory: false, time: false, size: false, ...more });
/** What a finished index step leaves, with some files other than usual; null leaves one out. */
const left = (more: Record<string, string | null> = {}) => {
  const d = path.join(tmp, String(++dirs)); fs.mkdirSync(d);
  for (const [f, t] of Object.entries({ 'snapshot.json': '{}', 'indexed-commit': 'abc\n', 'init.log': 'log', 'index.time': '1.5 2048\n', ...more })) if (t !== null) fs.writeFileSync(path.join(d, f), t);
  return d;
};
const miss = (d: string, e: Ended, reason: string | RegExp) => {
  const r = takeIndex(d, e, 'abc'); assert.equal(r.outcome, 'miss'); assert.match(r.reason!, reason instanceof RegExp ? reason : new RegExp(`^${reason}$`)); assert(!('snapshot.json' in r.files)); return r;
};
try {
  const good = (more: any = {}): Part => ({ schema: PART_SCHEMA, run: { id: 'r1', image: 'sha256:1', machine: 'm1', hostScript: 'a'.repeat(64), spec: 'SPEC v11.2', limits: { cpus: 3 } }, step: 'index', attempt: 1, subject: 'codegraph',
    repo: { name: 'mux', sha: 'b'.repeat(40) }, reference: 'c'.repeat(64), inputs: { source: 'd'.repeat(64) }, container: { id: 'x', seconds: 1.5, ...end() }, outcome: 'done', files: hashes({ 'snapshot.json': Buffer.from('{}'), 'indexed-commit': Buffer.from('b') }), ...more });
  check('a tool that ends with 0 and leaves a graph is scored, also when one of its processes ran out of memory', () => {
    for (const e of [end(), end(0, { memory: true })]) {
      const r = takeIndex(left(), e, 'abc'); assert.equal(r.outcome, 'done'); assert.equal(r.reason, undefined); assert.deepEqual(Object.keys(r.files).sort(), ['index.time', 'indexed-commit', 'init.log', 'snapshot.json']);
    }
  });
  check('a tool that errs, runs out of time or memory, or leaves no graph, a link or too large a one misses the repository', () => {
    miss(left(), end(1), 'exit 1'); miss(left(), end(137, { time: true }), 'out of time'); miss(left(), end(1, { memory: true }), 'out of memory');
    miss(left({ 'snapshot.json': null }), end(), /^left no snapshot\.json$/); miss(left({ 'indexed-commit': null }), end(), /did not finish/); miss(left({ 'indexed-commit': 'abd\n' }), end(), /^named another commit than the one it was given$/); for (const t of [' abc\n', 'abc \n', 'abc', 'abc\n\n', 'abc\u00a0\n']) miss(left({ 'indexed-commit': t }), end(), /^named another commit/); miss(path.join(left(), 'init.log'), end(), /did not finish/);
    assert.deepEqual(Object.keys(miss(left(), end(1), 'exit 1').files).sort(), ['index.time', 'init.log'], 'its logs are kept');
    const other = path.join(tmp, 'other'); fs.writeFileSync(other, 'secret');
    for (const link of [fs.symlinkSync, fs.linkSync]) { const d = left({ 'snapshot.json': null, 'init.log': null }); link(other, path.join(d, 'snapshot.json')); link(other, path.join(d, 'init.log')); assert(!('init.log' in miss(d, end(), /^left a link as snapshot\.json$/).files)); }
    const d = left({ 'snapshot.json': null }); fs.mkdirSync(path.join(d, 'snapshot.json')); miss(d, end(), /^left a snapshot\.json that is no file$/);
    const big = left(); fs.truncateSync(path.join(big, 'snapshot.json'), GRAPH_LIMIT + 1); miss(big, end(), /over the limit/); assert.equal(GRAPH_LIMIT, 200_000_000);
    const log = left(); fs.truncateSync(path.join(log, 'init.log'), 20_000_001); const r = takeIndex(log, end(), 'abc'); assert.equal(r.outcome, 'done'); assert(!('init.log' in r.files), 'a log over its limit is left out');
  });
  check('a named pipe in a file\'s place does not hold up the host', () => {
    const d = left({ 'snapshot.json': null }); assert.equal(spawnSync('mkfifo', [path.join(d, 'snapshot.json')]).status, 0); miss(d, end(), /is no file/);
  });
  check('a tool that failed misses the repository, with a reason only when it is one of run.sh\'s own', () => {
    const none = 'failed, and gave no reason that can be used';
    for (const own of ['index exited 1', 'index exited 124', 'snapshot failed']) miss(left({ 'subject-failed': `${own}\n` }), end(), own);
    for (const text of ['', 'snapshot failed', 'index exited 1\nx\n', 'index exited 1000\n', 'xsnapshot failed\n', 'see https://example.com\n', `snapshot failed\n${' '.repeat(100)}`]) miss(left({ 'subject-failed': text }), end(), none);
    const d = left(); fs.symlinkSync('/etc/hostname', path.join(d, 'subject-failed')); miss(d, end(), none);
  });
  check('an index step that ended before the tool was started is no failure of the tool: the run stops', () => {
    for (const e of [end(4), end(125), end(126), end(127), end(4, { memory: true })]) { const r = takeIndex(left(), e, 'abc'); assert.equal(r.outcome, 'stopped'); assert.match(r.reason!, /before its work began/); assert.deepEqual(r.files, {}); }
    miss(left(), end(4, { time: true }), 'out of time');
  });
  check('every ending gives a record that the check accepts, and no other outcome for it', () => {
    let n = 0; const { subject: _, ...score } = good({ step: 'score' });
    for (const exit of [null, 0, 1, 2, 3, 4, 124, 125, 126, 127, 128, 134, 137, 143]) for (let f = 0; f < 8; f++) {
      const e = end(exit, { memory: !!(f & 1), time: !!(f & 2), size: !!(f & 4) });
      for (const more of [{}, { 'snapshot.json': null }, { 'indexed-commit': null }, { 'subject-failed': 'snapshot failed\n' }, { 'subject-failed': `${'x'.repeat(199)} y` }]) {
        const { files, ...r } = takeIndex(left(more), e, 'abc'); const p = good({ ...r, files: hashes(files), container: { ...good().container, ...e } }); assert.deepEqual(validatePart(p), [], JSON.stringify(p)); n++;
        for (const o of ['done', 'miss', 'stopped']) if (o !== r.outcome && !(r.outcome === 'done' && o === 'miss') && !(r.outcome === 'miss' && o === 'done')) assert.notDeepEqual(validatePart({ ...p, outcome: o, reason: o === 'done' ? undefined : 'x', files: {} }), [], `${o} for ${JSON.stringify(e)}`);
      }
      const p = { ...score, ...ending('score', e), files: {}, container: { ...good().container, ...e } }; assert.deepEqual(validatePart(p), [], JSON.stringify(p));
    }
    assert.equal(n, 14 * 8 * 5);
  });
  check('an error of this machine is no failure of the tool', () => {
    const open = fs.openSync; try {
      fsDefault.openSync = () => { throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); }; syncBuiltinESMExports(); assert.throws(() => takeFile(tmp, 'x', 1), /too many open files/);
    } finally { fsDefault.openSync = open; syncBuiltinESMExports(); }
    if (process.getuid?.() !== 0) { const d = left(); fs.chmodSync(path.join(d, 'snapshot.json'), 0); miss(d, end(), /cannot be read \(EACCES\)/); }
  });
  check('a tool that wrote more than its limit misses the repository, and nothing it left is read', () => {
    assert.deepEqual(miss(left(), end(137, { size: true }), 'wrote more than its limit').files, {});
  });
  check('a container that did not start, or was ended from outside, gives no outcome: the run stops', () => {
    // Docker's word on memory is about any process in it, at any time; and what the host calls unclear is, whatever else is known
    const unclear = 'left paused';
    for (const e of [end(null), end(137), end(143), end(137, { memory: true }), end(255, { memory: true }), end(0, { unclear }), end(1, { unclear }), end(124, { time: true, unclear }), end(137, { size: true, unclear })]) {
      const r = takeIndex(left(), e, 'abc'); assert.equal(r.outcome, 'stopped'); assert.deepEqual(r.files, {}); assert.match(r.reason!, e.unclear ? /^left paused$/ : /did not start|from outside/);
      const p = good({ container: { id: 'x', seconds: 1, ...e }, outcome: 'stopped', reason: r.reason, files: {} }); assert.deepEqual(validatePart(p), []); assert.notDeepEqual(validatePart({ ...p, outcome: 'miss' }), []);
      for (const s of STEPS) if (s !== 'index') assert.equal(ending(s, e).outcome, 'stopped', s);
    }
  });
  check('scoring that fails on an empty graph too says that the reference failed; any other step of ours that fails stops the run', () => {
    for (const s of STEPS) if (s !== 'index') {
      assert.deepEqual(ending(s, end()), { outcome: 'done' }); assert.equal(ending(s, end(3)).outcome, s === 'score' ? 'reference failed' : 'stopped', s);
      for (const e of [end(1), end(1, { memory: true }), end(137, { time: true }), end(3, { time: true }), end(3, { size: true }), end(3, { memory: true })]) assert.equal(ending(s, e).outcome, 'stopped', s);
    }
  });
  check('the hash of a directory changes with every name, kind, byte, link target and right to run, and with nothing else', () => {
    const make = (edit: (d: string) => void = () => {}) => {
      const d = path.join(tmp, `tree-${++dirs}`); fs.mkdirSync(path.join(d, 'sub', 'empty'), { recursive: true }); fs.writeFileSync(path.join(d, 'a'), 'one'); fs.writeFileSync(path.join(d, 'sub', 'b'), 'two'); fs.symlinkSync('a', path.join(d, 'l')); edit(d); return d;
    };
    const base = treeHash(make()); assert.match(base, /^[0-9a-f]{64}$/); assert.equal(treeHash(make((d) => { fs.utimesSync(path.join(d, 'a'), 1, 1); fs.chmodSync(path.join(d, 'a'), 0o600); })), base);
    const seen = new Set([base]); const f = (d: string, ...p: string[]) => path.join(d, ...p);
    for (const edit of [(d: string) => fs.writeFileSync(f(d, 'a'), 'onf'), (d: string) => fs.renameSync(f(d, 'a'), f(d, 'c')), (d: string) => fs.chmodSync(f(d, 'a'), 0o755), (d: string) => fs.rmdirSync(f(d, 'sub', 'empty')), (d: string) => fs.writeFileSync(f(d, 'sub', 'empty', 'x'), ''),
      (d: string) => { fs.rmSync(f(d, 'l')); fs.symlinkSync('sub/b', f(d, 'l')); }, (d: string) => { fs.rmSync(f(d, 'l')); fs.writeFileSync(f(d, 'l'), 'a'); }, (d: string) => fs.renameSync(f(d, 'sub', 'b'), f(d, 'b')),
      (d: string) => fs.writeFileSync(Buffer.concat([Buffer.from(`${d}/`), Buffer.from([0xff])]), ''), (d: string) => fs.writeFileSync(Buffer.concat([Buffer.from(`${d}/`), Buffer.from([0xfe])]), '')]) { const h = treeHash(make(edit)); assert(!seen.has(h), edit.toString()); seen.add(h); }
    // the fields do not run into each other, a link is no file, and any right to run counts
    const one = (fill: (d: string) => void) => { const d = path.join(tmp, `tree-${++dirs}`); fs.mkdirSync(d); fill(d); return treeHash(d); };
    assert.notEqual(one((d) => fs.symlinkSync('c', f(d, 'ab'))), one((d) => fs.symlinkSync('bc', f(d, 'a')))); assert.notEqual(one((d) => fs.symlinkSync(hashes({ x: Buffer.from('') }).x, f(d, 'a'))), one((d) => fs.writeFileSync(f(d, 'a'), '')));
    assert.notEqual(treeHash(make((d) => fs.chmodSync(f(d, 'a'), 0o610))), base); assert.notEqual(one((d) => fs.writeFileSync(f(d, 'a'), 'x')), one((d) => fs.writeFileSync(f(d, 'a'), 'x\0')));
    const big = 3 * (1 << 20) + 5; assert.notEqual(one((d) => fs.writeFileSync(f(d, 'a'), Buffer.alloc(big))), one((d) => fs.writeFileSync(f(d, 'a'), Buffer.concat([Buffer.alloc(big - 1), Buffer.from('x')]))));
    const list = fs.readdirSync; const d0 = make(); try { fsDefault.readdirSync = ((...a: any[]) => (list as any)(...a).reverse()) as any; syncBuiltinESMExports(); assert.equal(treeHash(d0), base, 'the order a directory is listed in does not count'); } finally { fsDefault.readdirSync = list; syncBuiltinESMExports(); }
    assert.throws(() => treeHash(make((d) => assert.equal(spawnSync('mkfifo', [f(d, 'p')]).status, 0))), /p is no file, directory or link/);
    const real = make(); const link = path.join(tmp, 'tree-link'); fs.symlinkSync(real, link); assert.throws(() => treeHash(link), /is no directory/); assert.throws(() => treeHash(f(real, 'a')), /is no directory/);
  });
  check('only a file name is taken', () => { for (const f of ['../x', 'a/b', '.', '..', '']) assert.throws(() => takeFile(tmp, f, 1), /not a file name/); });
  check('a record names its run, its work and what it was given, and nothing that its step has not', () => {
    assert.deepEqual(validatePart(good()), []); assert.deepEqual(validatePart(JSON.parse(JSON.stringify(good()))), []);
    const tool = { repo: undefined, reference: undefined }; assert.deepEqual(validatePart(good({ step: 'versions', ...tool })), []); assert.deepEqual(validatePart(good({ step: 'score', subject: undefined })), []);
    const fetch = { step: 'fetch', subject: undefined, reference: undefined, trees: { source: 'a'.repeat(64) } }; assert.deepEqual(validatePart(good(fetch)), []); assert.deepEqual(validatePart(good({ ...fetch, trees: undefined, outcome: 'stopped', files: {}, reason: 'x', container: { ...good().container, ...end(1) } })), []);
    for (const p of [good({ ...fetch, trees: undefined }), good({ ...fetch, trees: {} }), good({ ...fetch, trees: { source: 'x' } }), good({ trees: fetch.trees }), good({ ...fetch, outcome: 'stopped', files: {}, reason: 'x', container: { ...good().container, ...end(1) } })]) assert.match(validatePart(p).join('; '), /^trees of a/);
    assert.match(validatePart(good({ run: { ...good().run, machine: undefined } })).join('; '), /^run: id, image, machine/);
    const { subject: _, repo: __, reference: ___, ...bare } = good(); assert.deepEqual(validatePart({ ...bare, step: 'reference', repo: good().repo }), []); assert.deepEqual(validatePart({ ...bare, step: 'fixtures', subject: 'codegraph' }), []);
    const g = good(); const wrong: [any, RegExp][] = [[{ ...bare, step: 'reference' }, /repo of/], [{ ...bare, step: 'fixtures' }, /subject of/], [good({ run: { ...g.run, image: '' } }), /run:/], [good({ run: { ...g.run, spec: undefined } }), /run:/], [good({ attempt: 1.5 }), /attempt/],
      [good({ run: { ...g.run, limits: undefined } }), /limits/], [good({ run: { ...g.run, limits: { cpus: Infinity } } }), /limits/], [good({ inputs: ['a'.repeat(64)] }), /inputs/], [good({ container: { ...g.container, id: '' } }), /container/], [good({ step: 'versions', repo: undefined }), /reference of/],
      [null, /not an object/], [good({ schema: 'x' }), /schema/], [good({ run: { ...g.run, id: '' } }), /run:/], [good({ run: { ...g.run, hostScript: 'x' } }), /run:/], [good({ run: { ...g.run, limits: { cpus: 0 } } }), /limits/],
      [good({ attempt: 0 }), /attempt/], [good({ step: 'other' }), /unknown step/], [good({ subject: undefined }), /subject of/], [good({ step: 'score' }), /subject of/], [good({ repo: { name: 'mux', sha: 'main' } }), /repo of/],
      [good({ step: 'versions', reference: undefined }), /repo of/], [good({ reference: undefined }), /reference of/], [good({ inputs: { source: 'x' } }), /inputs/], [good({ files: undefined }), /files/], [good({ container: { ...g.container, time: 1 } }), /container/],
      [good({ outcome: 'fine', reason: 'x' }), /^outcome$/], [good({ outcome: 'miss' }), /reason/], [good({ reason: 'x' }), /reason/], [good({ outcome: 'reference failed', reason: 'x' }), /only scoring/], [good({ step: 'score', subject: undefined, outcome: 'miss', reason: 'x' }), /only a tool/],
      [good({ outcome: 'stopped', reason: 'x' }), /nothing is used/], [good({ repo: { name: '../x', sha: 'b'.repeat(40) } }), /repo of/], [good({ repo: { name: '..', sha: 'b'.repeat(40) } }), /repo of/], [good({ files: { ...g.files, '../x': 'a'.repeat(64) } }), /files/],
      [good({ container: { ...g.container, seconds: -3 } }), /container/], [good({ container: { ...g.container, exit: -1 } }), /container/], [good({ outcome: 'miss', files: {}, reason: 'a\nb' }), /plain line/], [good({ outcome: 'miss', files: {}, reason: 'x'.repeat(201) }), /plain line/],
      // an outcome that its ending cannot have given
      ...[end(137), end(null), end(1), end(0, { size: true }), end(0, { time: true })].map((e): [any, RegExp] => [good({ container: { ...g.container, ...e } }), /is not what this ending gives/]),
      [good({ files: {} }), /is not what/], [good({ files: hashes({ 'indexed-commit': Buffer.from('b') }) }), /is not what/], [good({ files: hashes({ 'snapshot.json': Buffer.from('') }) }), /is not what/], [good({ outcome: 'miss', reason: 'x' }), /is not what/], [good({ outcome: 'miss', files: {}, reason: 'x', container: { ...g.container, ...end(137) } }), /is not what/],
      [good({ outcome: 'stopped', files: {}, reason: 'x' }), /is not what/], [good({ step: 'score', subject: undefined, outcome: 'reference failed', reason: 'x' }), /is not what/], [good({ step: 'score', subject: undefined, container: { ...g.container, ...end(3) } }), /is not what/], [good({ step: 'score', subject: undefined, outcome: 'stopped', files: {}, reason: 'x', container: { ...g.container, ...end(3) } }), /is not what/]];
    for (const p of [good({ outcome: 'miss', files: {}, reason: 'left no snapshot.json' }), good({ outcome: 'miss', files: {}, reason: 'out of time', container: { ...g.container, ...end(137, { time: true }) } }), good({ outcome: 'stopped', files: {}, reason: 'x', container: { ...g.container, ...end(null) } }),
      good({ outcome: 'stopped', files: {}, reason: 'x', container: { ...g.container, ...end(4) } }), good({ step: 'score', subject: undefined, outcome: 'reference failed', reason: 'x', container: { ...g.container, ...end(3) } })]) assert.deepEqual(validatePart(p), []);
    // a step of ours that ended well and left something out gave nothing; a tool that did so has missed (above)
    for (const step of ['reference', 'fixtures', 'score']) { const p = good({ step, ...(step === 'fixtures' ? { repo: undefined, reference: undefined } : { subject: undefined }), ...(step === 'reference' ? { reference: undefined } : {}), outcome: 'stopped', files: {}, reason: 'left no x' }); assert.deepEqual(validatePart(p), []); assert.match(validatePart({ ...p, reason: undefined }).join('; '), /reason/); }
    for (const [p, why] of wrong) assert.match(validatePart(p).join('; '), why);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`${n}/${n} part checks`);
