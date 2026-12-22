#!/usr/bin/env node
// tools/corpus-size.ts: how many repositories the next corpus needs (#108). No network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SPEC_VERSION } from '../lib/spec.ts';
import { chiSquareQuantile, corpusSize, limitFactor, repositoriesFor, trialOf, MEASURES, TOOLS, type Trial } from './corpus-size.ts';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'corpus-size.ts');
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
const near = (a: number, b: number, by: number, what = '') => assert.ok(Math.abs(a - b) <= by, `${what} ${a} is not within ${by} of ${b}`);

const REPOS = Array.from({ length: 20 }, (_, i) => ({ repo: `r${i}`, language: i < 10 ? 'python' : 'go' }));
/** 20 values whose sample standard deviation is exactly `sd` points, around `mean` points, as fractions. */
const spread = (sd: number, mean = 3) => { const k = sd * Math.sqrt(19 / 20); return REPOS.map((_, i) => (mean + (i % 2 ? k : -k)) / 100); };
/** A trial with one spread per measure; `failed` repositories give no difference. */
const trial = (sds: number[], failed: string[] = []): Trial => ({
  repos: REPOS.map((r) => ({ ...r, failed: failed.includes(r.repo) })),
  measures: MEASURES.map((m, i) => { const keep = REPOS.map((r, j) => [r.repo, spread(sds[i])[j]] as const).filter(([r]) => !failed.includes(r)); return { ...m, repos: keep.map(([r]) => r), diffs: keep.map(([, d]) => d) }; }),
});

check('the chi-square quantile matches the printed tables', () => {
  for (const [p, df, x] of [[0.2, 19, 13.716], [0.2, 10, 6.179], [0.2, 5, 2.343], [0.2, 1, 0.0642], [0.2, 2, 0.4463], [0.95, 10, 18.307], [0.5, 19, 18.338]]) near(chiSquareQuantile(p, df), x, 0.0006, `p=${p} df=${df}`);
  near(limitFactor(20), 1.18, 0.005); assert.ok(limitFactor(10) > limitFactor(20));
});
check('worked example: v4\'s spread of 13.4 points needs 28 repositories, and its upper limit from a 20-repository trial 39', () => {
  // codegraph − code-graph-rag, function-pair recall, corpus v4 under SPEC v9.0
  const v4 = [3.9, 6.9, 33.1, 0.0, -3.1, -0.6]; const m = v4.reduce((a, b) => a + b) / 6; const sd = Math.sqrt(v4.reduce((a, b) => a + (b - m) ** 2, 0) / 5);
  near(sd, 13.4, 0.05); assert.equal(repositoriesFor(sd), 28);
  const s = corpusSize(trial([7.7, 13.4, 5, 9]));
  near(s.measures[1].sd, 13.4, 1e-9); near(s.measures[1].limit, 15.8, 0.05); assert.deepEqual(s.measures.map((x) => x.needed), [13, 39, 6, 18]);
  assert.deepEqual([s.needed, s.total, s.perLanguage, s.build], [39, 40, 20, true]);
});
check('the size is the largest of the four measures, non-test code included', () => {
  for (let i = 0; i < 4; i++) { const sds = [5, 5, 5, 5]; sds[i] = 13.4; assert.equal(corpusSize(trial(sds)).needed, 39, MEASURES[i].metric + MEASURES[i].code); }
});
check('the size is raised by the share of trial repositories where a compared tool failed, then rounded up to an even split', () => {
  // 18 repositories left, so the limit's factor is a little larger too
  // by hand: chi-square 0.2 quantile at 17 degrees of freedom 12.002, so the limit is 13.4 × 1.190; (1.96 × 15.95 / 5)² = 39.1; 40 / 0.9 = 44.4 (40 × 1.1 would give 44)
  const t = trial([5, 13.4, 5, 5], ['r0', 'r15']); const k = 0.134 * Math.sqrt(17 / 18); t.measures[1].diffs = t.measures[1].diffs.map((_, i) => (i % 2 ? k : -k));
  const s = corpusSize(t); near(s.measures[1].sd, 13.4, 1e-9); near(s.measures[1].limit, 15.95, 0.01);
  assert.deepEqual([s.measures[1].n, s.needed, s.total, s.perLanguage], [18, 40, 46, 23]); near(s.failedShare, 0.1, 1e-12);
});
check('above 60 for either language nothing is built; 60 is still built', () => {
  const at = (needed: number) => corpusSize(trial([5, Math.sqrt(needed - 0.5) * 5 / 1.96 / limitFactor(20), 5, 5]));
  assert.deepEqual([at(120).total, at(120).perLanguage, at(120).build], [120, 60, true]);
  assert.deepEqual([at(121).total, at(121).perLanguage, at(121).build], [122, 61, false]);
});
check('a spread near zero still asks for the five repositories an interval needs', () => { const s = corpusSize(trial([0.1, 0.1, 0, 0])); assert.deepEqual([s.needed, s.total], [5, 6]); });
check('simulation: with v4\'s spread as the truth the rule picks 24 to 55 in 80% of trials, 38 in the middle; with twice the spread it stops in 73%', () => {
  // normal differences from a fixed generator, so every run gives the same numbers
  let state = 108;
  const uniform = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return (state + 0.5) / 2 ** 32; };
  const normal = () => Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
  const run = (scale: number) => Array.from({ length: 4000 }, () => { const t = trial([0, 0, 0, 0]); [7.7, 13.4].forEach((sd, i) => { t.measures[i].diffs = REPOS.map(() => Math.max(-1, Math.min(1, normal() * sd * scale / 100))); }); return corpusSize(t); });
  const once = run(1).map((s) => s.needed).sort((a, b) => a - b); const twice = run(2);
  near(once[400], 24, 1, '10th percentile'); near(once[2000], 38, 1, 'median'); near(once[3600], 55, 1.5, '90th percentile');
  near(twice.filter((s) => !s.build).length / 4000, 0.73, 0.02, 'stopped');
});
check('a trial that is not complete gives no size', () => {
  const bad = (edit: (t: Trial) => void, why: RegExp) => { const t = trial([5, 5, 5, 5]); edit(t); assert.throws(() => corpusSize(t), why); };
  bad((t) => { t.repos.pop(); t.measures.forEach((m) => { m.repos.pop(); m.diffs.pop(); }); }, /10 python and 10 go/);
  bad((t) => { t.repos[0].language = 'go'; }, /not 9 and 11/);
  bad((t) => { t.repos.push({ repo: 'js', language: 'javascript', failed: true }); }, /10 and 10 of 21/);
  bad((t) => { t.repos[1].repo = 'r0'; }, /twice/);
  bad((t) => { t.measures.pop(); }, /four measures/);
  bad((t) => { t.measures[1] = t.measures[0]; }, /four measures/);
  bad((t) => { t.measures[0].diffs[0] = NaN; }, /not a number/);
  bad((t) => { t.measures[0].diffs[0] = 40; }, /not a number between/);
  bad((t) => { t.measures[0].diffs.pop(); }, /a difference for each/);
  bad((t) => { t.measures[0].repos[0] = 'other'; }, /not one of the trial's/);
  bad((t) => { t.measures[0].repos[0] = 'r1'; }, /r1 twice/);
  bad((t) => { t.repos[0].failed = true; }, /failed there/);
  bad((t) => { t.measures.forEach((m) => { m.repos.shift(); m.diffs.shift(); }); }, /r0 .* no difference/);
  // a tool that fails on a whole language says nothing about it, whatever the other language shows
  const onlyFrom = (m: Trial['measures'][number], keep: (i: number) => boolean) => { const idx = REPOS.map((_, i) => i).filter(keep); m.diffs = idx.map((i) => m.diffs[i]); m.repos = idx.map((i) => `r${i}`); };
  bad((t) => { t.repos.forEach((r) => { r.failed = r.language === 'go'; }); t.measures.forEach((m) => onlyFrom(m, (i) => i < 10)); }, /pair precision, all code has a difference on 10 python and 0 go .* at least 5 of each/);
  bad((t) => onlyFrom(t.measures[3], (i) => i < 14), /pair recall on non-test code has a difference on 10 python and 4 go/);
  bad((t) => onlyFrom(t.measures[1], (i) => i > 5), /pair recall, all code has a difference on 4 python and 10 go/);
  const five = trial([5, 5, 5, 5]); onlyFrom(five.measures[3], (i) => i < 15); assert.equal(corpusSize(five).measures[3].n, 15);
});
check('a repository with no rate on one measure only is named, and does not count as failed', () => {
  const t = trial([5, 13.4, 5, 5]); t.measures[2].repos.shift(); t.measures[2].diffs.shift();
  // nor does it raise the size: the measure that decides it, with 19 differences spread by exactly 13.4
  const u = trial([5, 13.4, 5, 5]); u.measures[1].repos.shift(); u.measures[1].diffs = u.measures[1].repos.map((_, i) => (i === 18 ? 0 : i % 2 ? 0.134 : -0.134));
  const x = corpusSize(u); near(x.measures[1].sd, 13.4, 1e-9); assert.deepEqual([x.measures[1].n, x.needed, x.total], [19, 39, 40]);
  const s = corpusSize(t); assert.deepEqual(s.measures[2].noRate, ['r0']); assert.deepEqual(s.measures[1].noRate, []); assert.equal(s.failedShare, 0);
});

/** The tables' JSON of a trial (bench/tables.ts, SPEC §9 v9.4), as far as the size reads it. */
const tablesOf = (t: Trial, over: Record<string, unknown> = {}, failing = 0) => {
  const rows = (tool: number) => t.repos.map((r) => ({ repo: r.repo, language: r.language, failed: r.failed && tool === failing ? 'timeout' : null }));
  const gap = (metric: string, code: string) => { const m = t.measures.find((x) => x.metric === metric && x.code === code) as Trial['measures'][number];
    return [{ a: 'codegraph', b: 'codebase-memory-mcp', repos: [], diffs: [] }, { a: 'code-graph-rag', b: 'codegraph', repos: m.repos, diffs: m.diffs.map((d) => -d) }]; };
  return { spec: SPEC_VERSION, corpus: 'trial.txt', split: 'dev', otherSpec: [] as string[], diagnostic: null, subjects: { codegraph: { rows: rows(0) }, 'code-graph-rag': { rows: rows(1) } },
    bothRan: Object.fromEntries(['pair precision', 'pair recall'].map((m) => [m, { all: gap(m, 'all'), nonTest: gap(m, 'nonTest') }])), ...over };
};
check('the trial is read from the tables, whichever tool comes first; a table that cannot give all four measures is refused', () => {
  const t = trial([5, 13.4, 5, 9], ['r3']); const read = trialOf(tablesOf(t));
  assert.deepEqual(read.repos, t.repos); assert.deepEqual(corpusSize(read), corpusSize(t));
  assert.deepEqual(trialOf(tablesOf(t, {}, 1)).repos, t.repos, 'a failure of the second tool counts too');
  assert.throws(() => trialOf(tablesOf(t, { spec: 'SPEC v8.9' })), /SPEC v8\.9/);
  // the tables name their own version there, whatever the results in them were scored under
  assert.throws(() => trialOf(tablesOf(t, { otherSpec: ['r1 (codegraph: SPEC v8.9)'] })), /another spec major: r1 \(codegraph: SPEC v8\.9\)/);
  // a table that does not say is refused too, or the check above would switch itself off
  assert.throws(() => trialOf(tablesOf(t, { otherSpec: undefined })), /do not say whether/);
  // JSON has no NaN: a rate that is none is null there
  const hole = tablesOf(t); hole.bothRan['pair recall'].all[1].diffs[0] = null as never; assert.throws(() => corpusSize(trialOf(JSON.parse(JSON.stringify(hole)))), /not a number between/);
  assert.throws(() => trialOf(tablesOf(t, { bothRan: undefined })), /v9\.4/);
  assert.throws(() => trialOf(tablesOf(t, { diagnostic: { go: 'unmeasured' } })), /go is diagnostic/);
  const split = tablesOf(t); split.bothRan['pair recall'].nonTest = [{ a: 'codegraph', b: 'code-graph-rag', repos: [], diffs: [], notRecorded: ['codegraph'] }] as never;
  Object.assign(split.subjects.codegraph, { slices: { functionPair: { notRecorded: [{ repo: 'r7', reason: 'its counts do not add up' }] } } });
  assert.throws(() => trialOf(split), /pair recall on non-test code: not split for codegraph \(r7: its counts do not add up\)/);
  const one = tablesOf(t); one.subjects['code-graph-rag'].rows.pop(); assert.throws(() => trialOf(one), /different repositories/);
  const none = tablesOf(t); delete (none.subjects as Record<string, unknown>)['code-graph-rag']; assert.throws(() => trialOf(none), /code-graph-rag/);
});
check('command line: the size and what it was read from, or the reason there is none', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-size-'));
  try {
    const run = (...a: string[]) => spawnSync(process.execPath, [script, ...a], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    const f = path.join(tmp, 'tables.json'); fs.writeFileSync(f, JSON.stringify(tablesOf(trial([7.7, 13.4, 5, 9]))));
    const ok = run(f); assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stdout, /^40 repositories: 20 python and 20 go$/m); assert.match(ok.stdout, /^input: corpus trial\.txt, split dev, sha256 [0-9a-f]{64}$/m); assert.match(ok.stdout, /pair recall, all code +20 +13\.4 +15\.8 +39/);
    fs.writeFileSync(f, JSON.stringify(tablesOf(trial([7.7, 40, 5, 9])))); const no = run(f); assert.equal(no.status, 0); assert.match(no.stdout, /^do not build: /m);
    fs.writeFileSync(f, '{}'); const bad = run(f); assert.equal(bad.status, 1); assert.match(bad.stderr, /^corpus-size: /);
    assert.equal(run().status, 2); assert.equal(run(f, f).status, 2);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('it reads what bench/tables.ts writes: a trial of 20 made-up results, one of them a failed run', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-size-')); const root = path.dirname(path.dirname(script));
  try {
    const write = (f: string, x: unknown) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof x === 'string' ? x : JSON.stringify(x)); };
    write(path.join(tmp, 'corpus.txt'), REPOS.map((r) => `${r.repo} https://github.com/x/${r.repo} ${'a'.repeat(40)} ${r.language} MIT dev lib - -`).join('\n') + '\n');
    const counts = (oracle: number, matched: number, wrong: number) => ({ oracle, subject: matched + wrong, matched, subjectOnly: { oracleDisagrees: wrong, oracleSilent: 0 } });
    // of 100 pairs in each part, code-graph-rag finds 50; codegraph 50 or 70 in non-test code and 50 or 60 in test code
    REPOS.forEach((r, i) => ['', '-code-graph-rag'].forEach((tool) => {
      const failed = r.repo === 'r3' && !tool; const more = !tool && i % 2 ? 1 : 0; const a = failed ? 0 : 50 + 20 * more; const b = failed ? 0 : 50 + 10 * more; const wrong = failed ? 0 : 5;
      const common = { sites: [], spec: SPEC_VERSION, siteLines: true, ...(failed ? { subjectFailed: 'timeout' } : {}) }; const dir = path.join(tmp, 'work', `w-${r.repo}${tool}`);
      write(path.join(dir, 'out.json'), { ...common, buckets: {}, skipped: {} });
      write(path.join(dir, 'out-missing.json'), { ...common, buckets: {}, decorators: { total: 0, causes: {} }, pairs: { ...counts(200, a + b, 2 * wrong), skipped: 0, decorators: { oracle: 0, subject: 0 }, unmappedEdges: 0, skippedEdges: {}, guessOnly: 0,
        callerRanges: { enclosing: 0, braces: 0, none: 0 }, slices: { nonTest: counts(100, a, wrong), test: counts(100, b, wrong) } } });
    }));
    const env = { ...process.env, NODE_NO_WARNINGS: '1', ORACLE_WORK: path.join(tmp, 'work') }; const json = path.join(tmp, 'tables.json');
    const cut = spawnSync(process.execPath, [path.join(root, 'bench', 'tables.ts'), '--corpus', path.join(tmp, 'corpus.txt'), '--split', 'dev', '--subjects', TOOLS.join(','), '--json', json, '--md', path.join(tmp, 'tables.md')], { cwd: root, encoding: 'utf8', env });
    assert.equal(cut.status, 0, cut.stderr);
    const tables = JSON.parse(fs.readFileSync(json, 'utf8')); assert.deepEqual([tables.otherSpec, tables.corpus, tables.split], [[], 'corpus.txt', 'dev']);
    const s = corpusSize(trialOf(tables));
    // 19 differences left, 9 of them 15 points on all code and 20 on non-test code, the others 0
    const sd = (d: number) => { const m = 9 * d / 19; return Math.sqrt((9 * (d - m) ** 2 + 10 * m ** 2) / 18); };
    near(s.measures[1].sd, sd(15), 1e-9); near(s.measures[3].sd, sd(20), 1e-9); assert.deepEqual(s.measures.map((m) => m.n), [19, 19, 19, 19]);
    near(s.failedShare, 0.05, 1e-12); assert.equal(s.needed, repositoriesFor(sd(20) * limitFactor(19))); assert.equal(s.perLanguage, Math.ceil(s.needed / 0.95 / 2));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
console.log(`${n} checks passed`);
