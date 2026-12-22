#!/usr/bin/env node
// Hermetic check for the preregistered answer-track sampler (answers/sample.ts, answers/PREREGISTRATION.md):
// the draw is fixed by the rule (eligibility, strata, seed, per-stratum cap, language from the corpus), and
// every frozen file still has the sha256 PREREGISTRATION.md records, so an edit after the freeze shows.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { draw, repoOf, PER_CELL, SEED } from './sample.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
assert.equal(SEED, 135); assert.equal(PER_CELL, 6);
assert.equal(repoOf('/x/work/w-falcon-code-graph-rag/repo'), 'falcon');
assert.equal(repoOf('/x/work/w-urfave-cli/repo'), 'urfave-cli');
assert.equal(repoOf('/x/work/w-find-my-way-codebase-memory-mcp/repo'), 'find-my-way');

// one python repo: f0 has 1 caller, f1..f9 have 2..10 callers, so bins 1 (1), 2-5 (4), 6-20 (5); a local and a
// non-method symbol and a symbol with no definition site are never eligible
const where = {}; const oracle = [];
for (let i = 0; i < 10; i++) {
  const sym = `py . m/f${i}().`; where[sym] = { file: 'm.py', line: i + 1, name: `f${i}` };
  for (let c = 0; c <= i; c++) oracle.push([`py . m/c${c}().`, sym]);
}
oracle.push(['py . m/c0().', 'local 3'], ['py . m/c0().', 'py . m/Klass#'], ['py . m/c0().', 'py . m/nowhere().']);
where['py . m/Klass#'] = { file: 'm.py', line: 50, name: 'Klass' };
const dump = { repo: '/w/work/w-falcon-codegraph/repo', oracle, where };
const a = draw([dump], { falcon: 'python' });
assert.deepEqual(a.strata['python|1'], { population: 1, sampled: 1 });
assert.deepEqual(a.strata['python|2-5'], { population: 4, sampled: 4 });
assert.deepEqual(a.strata['python|6-20'], { population: 5, sampled: 5 });
assert.deepEqual(a.strata['go|1'], { population: 0, sampled: 0 }, 'every stratum is recorded, empty ones too');
assert.equal(a.items.length, 10);
assert.ok(a.items.every((x) => x.lang === 'python' && x.repo === 'falcon' && x.sym.endsWith(').') && !x.sym.includes('local')));
assert.deepEqual(a.items.map((x) => x.id), a.items.map((_, i) => `q${String(i + 1).padStart(3, '0')}`));
// fixed order: the same input gives the same draw, and the seed decides it
assert.deepEqual(draw([dump], { falcon: 'python' }).items.map((x) => x.sym), a.items.map((x) => x.sym));
// the cap: 9 functions in one stratum give PER_CELL of them, which ones decided by the seed
const big = { repo: '/w/work/w-resty/repo', oracle: [], where: {} };
for (let i = 0; i < 9; i++) { const s = `go . p/g${i}().`; big.where[s] = { file: 'p.go', line: i, name: `g${i}` }; big.oracle.push([`go . p/h${i}().`, s]); }
const b = draw([big], { resty: 'go' });
assert.deepEqual(b.strata['go|1'], { population: 9, sampled: PER_CELL });
const other = draw([big], { resty: 'go' }, 7);
assert.notDeepEqual(other.items.map((x) => x.sym), b.items.map((x) => x.sym), 'another seed draws other functions');
assert.throws(() => draw([big], {}), /no scored language/);
// golden shuffle: pins the sort, Fisher-Yates and mulberry32 independently of the file hash
assert.deepEqual(b.items.map((x) => x.name), ['g6', 'g8', 'g4', 'g3', 'g0', 'g2']);
// bin edges: 5, 6, 20, 21 callers fall in 2-5, 6-20, 6-20, >20
const edges = { repo: '/w/work/w-echo/repo', oracle: [], where: {} };
for (const n of [5, 6, 20, 21]) {
  const s = `go . e/n${n}().`; edges.where[s] = { file: 'e.go', line: n, name: `n${n}` };
  for (let c = 0; c < n; c++) edges.oracle.push([`go . e/c${c}().`, s]);
}
assert.deepEqual(Object.fromEntries(draw([edges], { echo: 'go' }).items.map((x) => [x.name, x.bin])), { n5: '2-5', n6: '6-20', n20: '6-20', n21: '>20' });

// the frozen files are as PREREGISTRATION.md records them
const prereg = fs.readFileSync(path.join(here, 'PREREGISTRATION.md'), 'utf8');
const pinned = [...prereg.matchAll(/^([0-9a-f]{64})  (answers\/[\w.-]+)$/gm)];
assert.ok(pinned.length >= 7, 'PREREGISTRATION.md lists the frozen files with their sha256');
assert.ok(pinned.some(([, , file]) => file === 'answers/heldout-v4-sample.json'), 'PREREGISTRATION.md does not pin the held-out sample');
for (const [, sha, file] of pinned) {
  const got = createHash('sha256').update(fs.readFileSync(path.join(here, '..', file))).digest('hex');
  assert.equal(got, sha, `${file} changed after the freeze (PREREGISTRATION.md records ${sha})`);
}
console.log(`ok    answers: the preregistered draw is fixed by its rule and seed; ${pinned.length} frozen files match their sha256`);
