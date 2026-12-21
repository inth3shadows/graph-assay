#!/usr/bin/env node
// Hermetic checks for bench/triage.ts: shapes rank by macro headline points (not raw sites), noise is
// left out, shapes that share call sites are linked, and decoy findings are counted.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRepos } from '../differential/builds.ts';
import { decoyFindings, describe, knownFor, leftOutBy, rankShapes } from './triage.ts';

let n = 0;
const check = (name, fn) => { fn(); n++; console.log(`ok    ${name}`); };
const WRONG = 'wrong-target|calls|exact-match|method>method';
const FALLBACK = 'receiver-fallback|calls|import|constant>term';
const MISSED = 'missing|receiver-fallback|ts|term@decl>method';
const row = (repo, fwdBuckets, missBuckets, sites: any = {}): any => ({ repo, workDir: `/w/w-${repo}`,
  fwd: { buckets: fwdBuckets, skipped: {}, groups: {}, sites: sites.fwd ?? [] },
  miss: { buckets: missBuckets, groups: {}, sites: sites.miss ?? [] } });

check('a shape costing more macro points outranks one with more sites (SPEC §9 macro)', () => {
  const rows = [
    row('small', { 'ok|calls': 95, [WRONG]: 5 }, { 'missing|found|py|method': 10 }),
    row('big', { 'ok|calls': 960, [FALLBACK]: 40 }, { 'missing|found|py|method': 10 }),
  ];
  const { shapes } = rankShapes(rows);
  assert.deepEqual(shapes.map((s) => s.key), [WRONG, FALLBACK]);
  assert.equal(shapes[0].points, 2.5); // 100 * 5/100 over 2 repos
  assert.equal(shapes[1].points, 2); // 100 * 40/1000 over 2 repos
});
check('noise is counted, never ranked (SPEC §5)', () => {
  const { shapes, noise } = rankShapes([row('r', { 'ok|calls': 8, 'noise:pytest-fixture-param|calls|-|function>parameter': 2 }, {})]);
  assert.equal(shapes.length, 0);
  assert.deepEqual(noise, { 'noise:pytest-fixture-param': 2 });
});
check('a wrong edge and the missed call at the same sites are linked as the same calls', () => {
  const sites = { fwd: [{ site: 'a.ts:3', name: 'get', key: FALLBACK }, { site: 'a.ts:4', name: 'get', key: FALLBACK }],
    miss: [{ site: 'a.ts:3', name: 'get', key: MISSED }, { site: 'a.ts:4', name: 'get', key: MISSED }, { site: 'b.ts:9', name: 'x', key: 'missing|no-ref|ts|method' }] };
  const { shapes } = rankShapes([row('r', { 'ok|calls': 8, [FALLBACK]: 2 }, { 'missing|found|ts|method': 7, [MISSED]: 2, 'missing|no-ref|ts|method': 1 }, sites)]);
  const fb = shapes.find((s) => s.key === FALLBACK);
  assert.deepEqual(fb.sameCalls.map((o) => [o.key, o.shared]), [[MISSED, 2]]);
  assert.deepEqual(shapes.find((s) => s.key === 'missing|no-ref|ts|method').sameCalls, []);
});
check('decoy captures and losses come from the T3 diffs', () => {
  const d = decoyFindings([{ relation: 'decoy', seed: 'c', diffs: { CAPTURED: ['orch.ts:5 check -calls-> zz_cg_decoy/decoy-fns.ts:has'], LOST: ['orch.ts:5 check -calls-> cache.ts:Cache::has'], GAINED: [] } },
    { relation: 'decoy', seed: 'a', diffs: { CAPTURED: [], LOST: [], GAINED: [] } }, { relation: 'shift', seed: 'a', diffs: {} }]);
  assert.equal(d.seeds, 2); assert.equal(d.changed, 1); assert.equal(d.captured.length, 1); assert.equal(d.lost.length, 1);
});
check('shapes read in plain words', () => {
  assert.match(describe(MISSED), /^missed call \(receiver-fallback\) in ts: callee is a term, a bodiless declaration; the subject has a method there$/);
  assert.match(describe(WRONG), /^wrong-target calls edge \(resolved by exact-match\): the subject links a method, the compiler says method$/);
});
check('a filed fixture matches a shape it produces in the same language, with its replay verdict', () => {
  const known = { fixtures: {
    'g1-go-new-receiver': { issue: 3237, lang: 'go', shapes: { [WRONG]: 1 } },
    'py-same-key': { issue: 9, lang: 'python', shapes: { [WRONG]: 2 } },
    'java-untagged': { issue: 7, lang: 'other', shapes: null } } };
  const shape = { key: WRONG, langs: ['go'] };
  assert.deepEqual(knownFor(shape, known, { 'g1-go-new-receiver': 'BROKEN' }), [{ fixture: 'g1-go-new-receiver', issue: 3237, verdict: 'BROKEN' }]);
  assert.deepEqual(knownFor({ key: WRONG, langs: ['typescript'] }, known), []);
  assert.deepEqual(knownFor({ key: FALLBACK, langs: ['go'] }, known), []);
});
check('the row language travels with a shape', () => {
  const r = row('mux', { 'ok|calls': 8, [WRONG]: 2 }, {}); r.language = 'go';
  assert.deepEqual(rankShapes([r]).shapes[0].langs, ['go']);
});
check('every subject with a work dir is triaged, under its own work-dir suffix; --subjects narrows the set', () => {
  const qa = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-triage-'));
  try {
    const repo = readRepos(undefined, 'dev')[0].name;
    for (const sfx of ['', '-code-review-graph']) {
      const dir = path.join(work, `w-pub-${repo}${sfx}`); fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'out.json'), JSON.stringify({ buckets: { 'ok|calls': 1, [WRONG]: 1 }, skipped: {}, groups: {}, sites: [] }));
      fs.writeFileSync(path.join(dir, 'out-missing.json'), JSON.stringify({ buckets: {}, groups: {}, sites: [] }));
    }
    const run = (extra = []) => { const out = path.join(work, 't.json');
      const r = spawnSync(process.execPath, [path.join(qa, 'bench/triage.ts'), ...extra, '--work', work, '--known', path.join(work, 'none.json'), '--json', out, '--md', path.join(work, 't.md')], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr); return JSON.parse(fs.readFileSync(out, 'utf8')); };
    const all = run();
    assert.deepEqual(Object.keys(all.subjects), ['codegraph', 'code-review-graph']);
    assert.equal(all.subjects['code-review-graph'].shapes[0].key, WRONG);
    assert.deepEqual(Object.keys(run(['--subjects', 'code-review-graph']).subjects), ['code-review-graph']);
    // a T3 file alone selects its subject; nothing found lists every subject as not run (a wrong --work shows)
    const t3 = path.join(work, 't3'); fs.mkdirSync(t3); fs.writeFileSync(path.join(t3, 'meta-cbm.json'), '[]');
    assert.deepEqual(Object.keys(run(['--t3', t3]).subjects), ['codegraph', 'codebase-memory-mcp', 'code-review-graph']);
    const empty = path.join(work, 'empty'); fs.mkdirSync(empty);
    const none = run(['--work', empty]);
    assert.equal(Object.keys(none.subjects).length, 4); assert.ok(Object.values<any>(none.subjects).every((v) => v.notRun.length === readRepos(undefined, 'dev').length));
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});
check('a half-finished run is named, and never replaced by the complete w-<repo> beside it (#161)', () => {
  const qa = path.dirname(path.dirname(fileURLToPath(import.meta.url))); const [a, b] = readRepos(undefined, 'dev').map((r) => r.name);
  for (const files of [[], ['out.json'], ['out-missing.json']]) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-triage-'));
    const put = (d: string, names = ['out.json', 'out-missing.json']) => { fs.mkdirSync(path.join(work, d));
      for (const f of names) fs.writeFileSync(path.join(work, d, f), JSON.stringify({ buckets: f === 'out.json' ? { 'ok|calls': 1, [WRONG]: 1 } : {}, skipped: {}, groups: {}, sites: [] })); };
    try {
      put(`w-${a}`); put(`w-${b}`); put(`w-pub-${a}`, files); put(`w-pub-${b}-codebase-memory-mcp`, files);
      const out = path.join(work, 't.json'); const md = path.join(work, 't.md');
      const r = spawnSync(process.execPath, [path.join(qa, 'bench/triage.ts'), '--work', work, '--known', path.join(work, 'none.json'), '--json', out, '--md', md], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const j = JSON.parse(fs.readFileSync(out, 'utf8')); const text = fs.readFileSync(md, 'utf8');
      assert.deepEqual(Object.keys(j.subjects), ['codegraph'], 'a half-finished run alone does not choose its subject');
      assert.deepEqual(j.subjects.codegraph.shapes[0].repos.map((x) => x.repo), [b]);
      assert.ok(j.subjects.codegraph.notRun.includes(`${a} (half-finished w-pub-${a})`)); assert.match(text, new RegExp(`Not run: .*${a} \\(half-finished w-pub-${a}\\)`));
      assert.match(text, new RegExp(`Not chosen, only half-finished runs: codebase-memory-mcp \\(w-pub-${b}-codebase-memory-mcp\\)`));
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  }
});
check('with the tables JSON, triage leaves out the rows the tables do not average (#6)', () => {
  const tables = { averagedRepos: ['a', 'b', 'c'], diagnostic: { typescript: { diagnostic: true } }, otherSpec: ['c (codegraph: SPEC v4.0, SPEC v5.0)'],
    subjects: { codegraph: { noSiteLines: ['b'] }, 'code-graph-rag': { noSiteLines: [] } } };
  const why = (subj, repo, language = 'python') => leftOutBy(tables, subj, { repo, language });
  assert.equal(why('codegraph', 'a'), null);
  assert.match(why('codegraph', 'z'), /not averaged/);
  assert.match(why('codegraph', 'a', 'typescript'), /diagnostic/);
  assert.match(why('codegraph', 'b'), /site lines/); assert.equal(why('code-graph-rag', 'b'), null);
  assert.equal(why('codegraph', 'c'), null); // another SPEC version stays in, as the tables average it
  assert.equal(why('code-review-graph', 'z'), null); // a subject the tables do not cover keeps every row
  // leftOutBy restates this call-site filter: change both together
  const tablesSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'tables.ts'), 'utf8');
  assert.ok(tablesSrc.includes("v.rows.filter((x) => !diagnostic.has(x.language) && !notRun.has(x.repo) && !(callSite && x.siteLines === false))"),
    "bench/tables.ts's averaging filter changed: update leftOutBy in bench/triage.ts to match");
});
console.log(`${n}/${n} triage checks`);
