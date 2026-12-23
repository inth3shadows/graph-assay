#!/usr/bin/env node
// How many repositories the next corpus needs (#108), from the trial's tables:
//
//   node tools/corpus-size.ts <tables.json>
//
// The rule is fixed before the trial runs, so its result cannot choose it. The goal is a 95% interval no wider than 5
// points either side of the gap between codegraph and code-graph-rag, over the repositories where both ran (SPEC §9 v9.4),
// on the function-pair track: precision and recall, on all code and on non-test code. For each of the four:
//
//   s       the upper 80% limit (one-sided) of the standard deviation of the trial's per-repository differences, both
//           languages together. A trial of 20 can show too small a spread by luck; the limit is 1.18 times its estimate.
//   needed  (1.96 × s / 5)², rounded up; at least 5, below which SPEC §9 gives a difference no interval.
//
// The size is the largest of the four, divided by the share of trial repositories where neither compared tool failed (a
// failed run gives no difference), and rounded up to the same number for each language. Above 60 for a language: do not build.
// A repository where both ran but one has no rate on a measure (0 of 0) is left out of that measure and named; it does not
// raise the size.
//
// There is no size from tables that are not 10 Python and 10 Go repositories, that hold results of another SPEC major, or
// where a measure has under 5 differences in either language: the size is for both. As with "do not build", nothing is
// registered then and the maintainer decides. Which 20 repositories they are is not checked, so the corpus and split the
// tables name are printed.
//
// The table it prints holds the trial's scores, which stay private until their notice ends (AGENTS.md). The size, the
// failure rate and the input's sha256 do not. Exit 0 with a size or "do not build", 1 when the tables give none, 2 on usage.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { isMain } from '../lib/main.ts';
import { sameMajor, SPEC_VERSION } from '../lib/spec.ts';

export const TOOLS = ['codegraph', 'code-graph-rag'] as const;
export const MEASURES = [
  { metric: 'pair precision', code: 'all' }, { metric: 'pair recall', code: 'all' },
  { metric: 'pair precision', code: 'nonTest' }, { metric: 'pair recall', code: 'nonTest' },
] as const;
type Measure = typeof MEASURES[number];
const nameOf = (m: Measure) => `${m.metric}${m.code === 'all' ? ', all code' : ' on non-test code'}`;

const HALF_WIDTH = 5; // points
const Z = 1.96;
const CONFIDENCE = 0.8;
const MIN_FOR_INTERVAL = 5; // SPEC §9's paired differences
const MAX_PER_LANGUAGE = 60;
const MIN_PER_LANGUAGE = 5; // differences of the trial, on every measure: half of its repositories
const TRIAL = { python: 10, go: 10 } as const;

/** `diffs` are fractions, A − B or B − A, one per repository in `repos`. `failed`: a compared tool failed there. */
export interface Trial { repos: { repo: string; language: string; failed: boolean }[]; measures: (Measure & { repos: string[]; diffs: number[] })[] }
/** `sd` and `limit` in points. `noRate`: both tools ran, but one has no rate on this measure. */
export interface Sized { metric: string; code: string; n: number; sd: number; limit: number; needed: number; noRate: string[] }
export interface Size { measures: Sized[]; needed: number; failedShare: number; total: number; perLanguage: number; build: boolean }

/** P(X <= x) for a chi-square variable: the lower incomplete gamma function's series, for whole degrees of freedom. */
function chiSquareCdf(x: number, df: number): number {
  if (x <= 0) return 0;
  // Γ(df/2 + 1), from Γ(1) or Γ(1/2) up
  let lnGamma = df % 2 ? Math.log(Math.PI) / 2 : 0;
  for (let k = df % 2 ? 0.5 : 1; k <= df / 2; k++) lnGamma += Math.log(k);
  let term = 1, sum = 1;
  for (let k = 1; term > sum * 1e-16; k++) { term *= x / 2 / (df / 2 + k); sum += term; }
  return Math.exp(df / 2 * Math.log(x / 2) - x / 2 - lnGamma) * sum;
}
export function chiSquareQuantile(p: number, df: number): number {
  let lo = 0, hi = 1;
  while (chiSquareCdf(hi, df) < p) hi *= 2;
  for (let i = 0; i < 100; i++) { const mid = (lo + hi) / 2; if (chiSquareCdf(mid, df) < p) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}
/** What a standard deviation estimated from n values is multiplied by for its one-sided upper 80% limit (normal values). */
export const limitFactor = (n: number) => Math.sqrt((n - 1) / chiSquareQuantile(1 - CONFIDENCE, n - 1));
/** Repositories for a 95% interval of 5 points either side, at a spread of `sd` points. */
export const repositoriesFor = (sd: number) => Math.max(MIN_FOR_INTERVAL, Math.ceil((Z * sd / HALF_WIDTH) ** 2));

const repeated = (xs: string[]) => xs.find((x, i) => xs.indexOf(x) !== i);

/** The size a trial gives. Throws on a trial that is not complete: a size from part of it would be a choice. */
export function corpusSize(trial: Trial): Size {
  const { repos } = trial; const twice = repeated(repos.map((r) => r.repo));
  if (twice) throw new Error(`the trial lists ${twice} twice`);
  const count = (l: string) => repos.filter((r) => r.language === l).length;
  if (repos.length !== TRIAL.python + TRIAL.go || count('python') !== TRIAL.python || count('go') !== TRIAL.go) throw new Error(`the trial is 10 python and 10 go repositories, not ${count('python')} and ${count('go')} of ${repos.length}`);
  if (trial.measures.length !== MEASURES.length || !MEASURES.every((m) => trial.measures.some((x) => x.metric === m.metric && x.code === m.code))) throw new Error('the size needs all four measures, each once');
  const ran = repos.filter((r) => !r.failed).map((r) => r.repo);
  const measures = trial.measures.map((m): Sized => {
    const what = nameOf(m); const again = repeated(m.repos);
    if (again) throw new Error(`${what} has ${again} twice`);
    if (m.repos.length !== m.diffs.length) throw new Error(`${what} does not have a difference for each of its repositories`);
    for (const r of m.repos) {
      const x = repos.find((y) => y.repo === r);
      if (!x) throw new Error(`${what} has ${r}, which is not one of the trial's repositories`);
      if (x.failed) throw new Error(`${what} has a difference for ${r}, but a tool failed there`);
    }
    if (!m.diffs.every((d) => typeof d === 'number' && Math.abs(d) <= 1)) throw new Error(`${what} has a difference that is not a number between -1 and 1`);
    const n = m.diffs.length;
    const [py, go] = Object.keys(TRIAL).map((l) => repos.filter((r) => r.language === l && m.repos.includes(r.repo)).length);
    if (Math.min(py, go) < MIN_PER_LANGUAGE) throw new Error(`${what} has a difference on ${py} python and ${go} go repositories; a size for both languages needs at least ${MIN_PER_LANGUAGE} of each`);
    const points = m.diffs.map((d) => 100 * d); const mean = points.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(points.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)); const limit = sd * limitFactor(n);
    return { metric: m.metric, code: m.code, n, sd, limit, needed: repositoriesFor(limit), noRate: ran.filter((r) => !m.repos.includes(r)) };
  });
  // both tools ran there, and no measure has it: the tables left it out for a reason of their own
  const lost = ran.filter((r) => measures.every((m) => m.noRate.includes(r)));
  if (lost.length) throw new Error(`${lost.join(', ')} did not fail but has no difference on any measure`);
  const needed = Math.max(...measures.map((m) => m.needed));
  const perLanguage = Math.ceil(Math.ceil(needed * repos.length / ran.length) / 2);
  return { measures, needed, failedShare: (repos.length - ran.length) / repos.length, total: 2 * perLanguage, perLanguage, build: perLanguage <= MAX_PER_LANGUAGE };
}

/** The trial in the JSON of bench/tables.ts. */
export function trialOf(tables: any): Trial {
  if (!sameMajor(tables.spec, SPEC_VERSION)) throw new Error(`the tables are scored under ${tables.spec ?? 'no recorded spec'}, not ${SPEC_VERSION}'s major`);
  if (!Array.isArray(tables.otherSpec)) throw new Error('the tables do not say whether they hold results of another spec major');
  if (tables.otherSpec.length) throw new Error(`the tables hold results scored under another spec major: ${tables.otherSpec.join(', ')}`);
  if (!tables.bothRan) throw new Error('the tables have no differences where both tools ran (SPEC v9.4): cut them again');
  const rows = TOOLS.map((t) => { const r = tables.subjects?.[t]?.rows; if (!r) throw new Error(`the tables have no ${t}`); return r as { repo: string; language: string; failed?: string | null }[]; });
  const names = rows.map((r) => r.map((x) => x.repo).sort().join(' '));
  if (names[0] !== names[1]) throw new Error(`the tables have different repositories for ${TOOLS.join(' and ')}`);
  const diagnostic = Object.keys(TRIAL).filter((l) => tables.diagnostic && l in tables.diagnostic);
  if (diagnostic.length) throw new Error(`${diagnostic.join(' and ')} is diagnostic in the tables, so it is in no difference`);
  const measures = MEASURES.map((m) => {
    const d = tables.bothRan[m.metric]?.[m.code]?.find((x: { a: string; b: string }) => TOOLS.every((t) => x.a === t || x.b === t));
    if (!d) throw new Error(`${nameOf(m)}: the tables do not compare ${TOOLS.join(' and ')}`);
    if (d.notRecorded) throw new Error(`${nameOf(m)}: not split for ${d.notRecorded.map((t: string) => `${t} (${(tables.subjects[t]?.slices?.functionPair?.notRecorded ?? []).map((x: { repo: string; reason: string }) => `${x.repo}: ${x.reason}`).join(', ')})`).join(', ')}`);
    return { ...m, repos: d.repos as string[], diffs: d.diffs as number[] };
  });
  return { repos: rows[0].map((r) => ({ repo: r.repo, language: r.language, failed: Boolean(r.failed || rows[1].find((x) => x.repo === r.repo)?.failed) })), measures };
}

function print(size: Size, input: Buffer, tables: any): void {
  const cells = (xs: (string | number)[]) => `${String(xs[0]).padEnd(34)}${xs.slice(1).map((x) => String(x).padStart(14)).join('')}`;
  console.log(cells(['measure', 'repositories', 'spread', 'upper limit', 'needed']));
  for (const m of size.measures) console.log(`${cells([nameOf(m as Measure), m.n, m.sd.toFixed(1), m.limit.toFixed(1), m.needed])}${m.noRate.length ? `   no rate: ${m.noRate.join(', ')}` : ''}`);
  console.log(`a compared tool failed on ${(100 * size.failedShare).toFixed(0)}% of the trial's repositories`);
  console.log(size.build ? `${size.total} repositories: ${size.perLanguage} python and ${size.perLanguage} go` : `do not build: ${size.perLanguage} for each language is above ${MAX_PER_LANGUAGE}`);
  console.log(`input: corpus ${tables.corpus}, split ${tables.split}, sha256 ${createHash('sha256').update(input).digest('hex')}`);
}

if (isMain(import.meta.url)) {
  const [file, ...rest] = process.argv.slice(2);
  if (!file || rest.length || file.startsWith('-')) { console.error('usage: corpus-size.ts <tables.json>'); process.exit(2); }
  try { const input = fs.readFileSync(file); const tables = JSON.parse(input.toString('utf8')); print(corpusSize(trialOf(tables)), input, tables); }
  catch (e) { console.error(`corpus-size: ${(e as Error).message}`); process.exitCode = 1; }
}
