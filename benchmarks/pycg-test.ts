#!/usr/bin/env node
// Hermetic test of the PyCG scorer (part of `graph-assay check`): the real benchmarks/pycg.ts runs
// in a scratch tree against fabricated snippets and a stub subject whose snapshots are fixed, so the
// mapping (dotted names -> definition spans), hits, guesses, extras and failed indexes are pinned.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADAPTER_SHARED } from '../lib/provenance.ts';

const qa = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let n = 0;
const check = (name, fn) => { n++; try { fn(); } catch (e) { console.error(`FAIL ${name}\n${e.message}`); process.exitCode = 1; } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-pycg-test-'));
const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof text === 'string' ? text : JSON.stringify(text)); };

try {
  const fake = path.join(tmp, 'qa');
  for (const f of [...ADAPTER_SHARED, 'lib/spec.ts', 'lib/package.json', 'benchmarks/pycg.ts', 'benchmarks/package.json']) write(path.join(fake, f), fs.readFileSync(path.join(qa, f), 'utf8'));
  write(path.join(fake, 'lib/subjects/codegraph.ts'), '// stub\n');
  // main.py: f (lines 1-2) calls g (lines 3-4); the module calls f.
  const src = 'def f():\n    g()\ndef g():\n    pass\nf()\n';
  const node = (id, kind, name, start, end) => ({ id, kind, name, qname: name, file: 'main.py', language: 'python', start, end });
  const nodes = [node('m', 'file', 'main.py', 1, 5), node('f', 'function', 'f', 1, 2), node('g', 'function', 'g', 3, 4)];
  // #5: `main.h` names a module function the subject has no node for; its only `h` is a method, `C.h`.
  const methodNodes = [...nodes, node('C', 'class', 'C', 6, 8), { ...node('Ch', 'method', 'h', 7, 8), qname: 'C::h' }];
  // Per snippet: what the stub subject reports.
  const snaps = {
    clean: [{ kind: 'calls', src: 'm', dst: 'f', line: 5 }, { kind: 'calls', src: 'f', dst: 'g', line: 2 }],
    guess: [{ kind: 'calls', src: 'm', dst: 'f', line: 5 }, { kind: 'calls', src: 'f', dst: 'g', line: 2, provenance: 'heuristic' }],
    extra: [{ kind: 'calls', src: 'm', dst: 'f', line: 5 }, { kind: 'calls', src: 'f', dst: 'g', line: 2 }, { kind: 'calls', src: 'g', dst: 'f', line: 4 }],
    tail: [{ kind: 'calls', src: 'm', dst: 'f', line: 5 }, { kind: 'calls', src: 'f', dst: 'Ch', line: 2 }],
  };
  write(path.join(fake, 'lib/subjects/index.ts'), `import * as path from 'node:path';
const SNAPS = ${JSON.stringify(snaps)}; const NODES = ${JSON.stringify(nodes)}; const METHOD_NODES = ${JSON.stringify(methodNodes)};
const which = (dir) => path.basename(dir).split('__').pop();
export const buildFor = (s, b) => b;
export const subject = () => ({ name: 'codegraph',
  index: (dir) => which(dir) === 'broken' ? { ok: false, status: 1, output: 'synthetic index failure' } : { ok: true, status: 0, output: '' },
  snapshot: (dir) => ({ nodes: which(dir) === 'tail' ? METHOD_NODES : NODES, files: [{ path: 'main.py' }], unresolved: [], edges: SNAPS[which(dir)].map((e) => ({ provenance: null, ...e })) }) });
`);
  const bench = path.join(tmp, 'bench');
  for (const s of ['clean', 'guess', 'extra', 'broken', 'tail']) {
    write(path.join(bench, 'micro-benchmark/snippets/cat', s, 'main.py'), src);
    write(path.join(bench, 'micro-benchmark/snippets/cat', s, 'callgraph.json'), s === 'tail' ? { main: ['main.f'], 'main.f': ['main.h'] } : { main: ['main.f', '<builtin>.print'], 'main.f': ['main.g'], 'main.g': [] });
  }
  const build = path.join(tmp, 'build.js'); write(build, '');
  const out = path.join(tmp, 'pycg.json');
  const r = spawnSync(process.execPath, [path.join(fake, 'benchmarks/pycg.ts'), build, '--json', out],
    { encoding: 'utf8', env: { ...process.env, PYCG_DIR: bench, NODE_NO_WARNINGS: '1' } });
  const res = Object.fromEntries((fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')).results : []).map((x) => [x.name.split('/').pop(), x]));

  check('the scorer runs and writes results', () => assert.equal(Object.keys(res).length, 5, r.stdout + r.stderr));
  check('expected edges come from PyCG and the files on disk; builtins are left out', () => assert.equal(res.clean.expected, 2));
  check('a complete, exact graph hits every expected edge with no extras', () => {
    assert.equal(res.clean.hit, 2); assert.equal(res.clean.extra?.length ?? res.clean.extra, 0);
  });
  check('a guessed edge is never a hit; it is counted as guess-only', () => {
    assert.equal(res.guess.hit, 1); assert.equal(res.guess.guessOnly?.length ?? res.guess.guessOnly, 1);
  });
  check('an edge PyCG lacks between project nodes is an extra', () => assert.equal(res.extra.extra?.length ?? res.extra.extra, 1));
  check('a name resolves to the node of its exact path, never to a longer path ending in it (#5)', () => { assert.equal(res.tail.hit, 1); assert.equal(res.tail.expected, 2); });
  check('a failed index scores every expected edge as a miss', () => {
    assert.equal(res.broken.hit, 0); assert.equal(res.broken.expected, 2); assert.match(res.broken.error ?? '', /synthetic index failure/);
  });
  const run = (...extra) => spawnSync(process.execPath, [path.join(fake, 'benchmarks/pycg.ts'), build, ...extra],
    { encoding: 'utf8', env: { ...process.env, PYCG_DIR: bench, NODE_NO_WARNINGS: '1' } });
  const outJson = JSON.parse(fs.readFileSync(out, 'utf8'));
  check('an ERROR snippet (index failed) exits 1; a FAIL alone is a measurement and exits 0', () => {
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const ok = run('cat/clean', 'cat/extra', 'cat/guess');
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  });
  check('the JSON records how many snippets ran', () => {
    assert.equal(outJson.snippets, 5);
    const part = path.join(tmp, 'part.json');
    assert.equal(run('cat/clean', '--json', part).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(part, 'utf8')).snippets, 1);
  });
  check('the JSON records the category filter: [] for a full run, the given names otherwise (F3)', () => {
    assert.deepEqual(outJson.only, []);
    const part = path.join(tmp, 'part2.json');
    assert.equal(run('cat/clean', 'cat/extra', '--json', part).status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(part, 'utf8')).only, ['cat/clean', 'cat/extra']);
  });
  check('a mistyped category exits 2 naming it, even when another category matches', () => {
    for (const args of [['nope'], ['cat', 'nope/x'], ['cat/clean', 'cat/typo']]) {
      const bad = run(...args);
      assert.equal(bad.status, 2, args.join(' ') + bad.stdout + bad.stderr);
      assert.match(bad.stderr, new RegExp(`unknown categor(y|ies): .*${args[args.length - 1].replace('/', '\\/')}`));
    }
  });
  check('an empty snippet set exits 2', () => {
    const empty = path.join(tmp, 'empty'); fs.mkdirSync(path.join(empty, 'micro-benchmark/snippets/cat'), { recursive: true });
    const e = spawnSync(process.execPath, [path.join(fake, 'benchmarks/pycg.ts'), build], { encoding: 'utf8', env: { ...process.env, PYCG_DIR: empty, NODE_NO_WARNINGS: '1' } });
    assert.equal(e.status, 2, e.stdout + e.stderr); assert.match(e.stderr, /no snippets/);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
if (!process.exitCode) console.log(`${n}/${n} PyCG scorer checks`);
