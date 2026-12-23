// The reference before the tools (#108): tools/repro.ts runs the compiler reference on every row, with no measured tool, and
// keeps each outcome in reference.json. For `--corpus draw` it also walks the drawn order until enough candidates pass
// (SPEC §9, "Oracle-only check"). Nothing here starts a measured tool.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fetchRepos } from '../differential/builds.ts';
import { sliceScores } from '../lib/scores.ts';
import { excludedPaths } from '../lib/vendored.ts';
import { DRAW, LIST, loadDraw, order, sha256, type Language, type Side } from './corpus-draw.ts';

/** What the check of a drawn candidate runs under (#108): changing one changes which candidates pass. */
const RULE = { cpus: 3, memory: 6 * 1024 ** 3, seconds: 600, calls: 100 };
/** oracle/run.sh's status when the reference failed on the repository, and `timeout`'s own. */
const FAILED = 3; const TIMED_OUT = 124; const KILLED = 137;
/** Below this much free disk a failure would say nothing about the repository. */
const MIN_FREE = 2 * 1024 ** 3;
const FETCHES = 3;
/** What git says when GitHub answered that the repository or the commit is not there. Anything else is the network's. */
const GONE = /repository (?:'[^']*' )?not found|repository unavailable|access to this repository has been disabled|could not read Username|not our ref/i;

export interface Row { name: string; url: string; sha: string; language: string; license: string; split: string; category: string; setup: string; exclude: string[]; id?: number; rank?: number }
export interface Attempt { outcome: 'finished' | 'failed' | 'timeout'; seconds: number; load: number }
/** One row's outcome. `calls`: the call sites the reference knows, all and outside test code; null when not recorded per site. */
export interface Outcome { name: string; sha: string; language: string; id?: number; rank?: number; outcome: 'passed' | 'failed'; reason?: string; exclude: string[]; calls?: { all: number; nonTest: number } | null; attempts: Attempt[] }
export interface Passed { row: Row; dir: string }
/** tools/repro.ts's step runner: gives the exit status, throws on one that is not allowed. */
export type Step = (cmd: string, argv: string[], label: string, o: { extra: Record<string, string>; allowedExitCodes: number[] }) => number;
export interface Run { out: string; step: Step; seconds: number; record: (o: Outcome) => void }

export const LANG: Record<string, string> = { python: 'python', go: 'go', typescript: 'ts', javascript: 'ts' };

/** The time limit of one attempt, in seconds. */
export function timeLimit(env = process.env): number {
  const v = env.ORACLE_REFERENCE_TIMEOUT_S; if (v === undefined || v === '') return RULE.seconds;
  if (!/^[1-9]\d*$/.test(v)) throw new Error(`ORACLE_REFERENCE_TIMEOUT_S takes whole seconds; got ${v}`);
  return Number(v);
}

const read = (f: string) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return null; } };
/** Refuses a check of drawn candidates under other limits than the rule's. */
export function requireLimits(seconds: number, cgroup = process.env.CGQA_CGROUP ?? '/sys/fs/cgroup'): { cpus: number; memory: number } {
  if (seconds !== RULE.seconds) throw new Error(`ORACLE_REFERENCE_TIMEOUT_S: a drawn candidate gets ${RULE.seconds} seconds`);
  const [quota, period] = (read(path.join(cgroup, 'cpu.max')) ?? '').split(' ').map(Number); const memory = Number(read(path.join(cgroup, 'memory.max')) ?? NaN);
  if (quota / period !== RULE.cpus || memory !== RULE.memory) throw new Error(`a drawn candidate is checked with 3 CPUs and 6 GB: start the container with --cpus 3 --memory 6g`);
  return { cpus: RULE.cpus, memory };
}

/** One side of the draw in order, as corpus rows. Throws while that order does not exist. */
export function candidates(root: string, side: Side): { rows: Record<Language, Row[]>; identity: { file: string; sha256: string; draw: { file: string; sha256: string } } } {
  const { rows, draw } = loadDraw(root);
  const ranked = order(rows, side, draw.sides.randomness, null).map((r): Row & { language: Language } => ({
    // an owner's name never holds two underscores in a row, so the first pair separates it
    name: r.name, url: `https://github.com/${r.name.replace('__', '/')}.git`, sha: r.commit, language: r.language, license: r.license, split: side, category: 'drawn', setup: '-', exclude: [], id: r.id, rank: r.rank }));
  const of = (l: Language) => ranked.filter((r) => r.language === l);
  return { rows: { python: of('python'), go: of('go') }, identity: { file: LIST, sha256: draw.list, draw: { file: DRAW, sha256: sha256(fs.readFileSync(path.join(root, DRAW))) } } };
}

const pause = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
/** The candidate's checkout, or why GitHub no longer has it. Throws when GitHub could not be asked. */
function fetchCandidate(dest: string, row: Row): { dir: string } | { gone: string } {
  const wait = Number(process.env.CGQA_FETCH_WAIT_MS ?? 10_000);
  for (let t = 1; ; t++) {
    try { return { dir: fetchRepos(dest, [row])[0] }; } catch (e) {
      if (t < FETCHES) { pause(t * wait); continue; }
      const why = (e as Error).message; if (!GONE.test(why)) throw e;
      return { gone: why };
    }
  }
}

/** Runs the reference on one checkout: a time-out is tried once more, a failure is not. */
function attempt(run: Run, row: Row, dir: string): Pick<Outcome, 'attempts' | 'reason'> {
  const attempts: Attempt[] = [];
  for (;;) {
    const disk = fs.statfsSync(run.out);
    if (disk.bavail * disk.bsize < MIN_FREE) throw new Error(`${row.name}: less than 2 GB free at ${run.out}`);
    const label = `reference-${row.name}${attempts.length ? '-again' : ''}`; const load = Number(os.loadavg()[0].toFixed(1)); const start = Date.now();
    const status = run.step('timeout', ['-k', '30', String(run.seconds), 'bash', 'oracle/run.sh', row.name, dir, LANG[row.language]], label,
      { extra: { CGQA_SUBJECT: 'none', ORACLE_EXCLUDE: row.exclude.join(',') }, allowedExitCodes: [0, FAILED, TIMED_OUT, KILLED] });
    const took = Date.now() - start;
    // `timeout` gives 137 when it had to kill; so does a kill from outside, which says nothing about the repository
    if (status === KILLED && took < run.seconds * 1000) throw new Error(`${label}: killed after ${Math.round(took / 1000)} seconds`);
    const outcome = status === 0 ? 'finished' : status === FAILED ? 'failed' : 'timeout';
    attempts.push({ outcome, seconds: Math.round(took / 1000), load });
    if (outcome === 'finished') return { attempts };
    if (outcome === 'failed') return { attempts, reason: failure(path.join(run.out, 'logs', `${label}.log`)) };
    if (attempts.length === 2) return { attempts, reason: `the reference did not finish in ${run.seconds} seconds, twice` };
  }
}
/** The line in which oracle/run.sh says what failed, and what follows it. */
function failure(log: string): string {
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n'); const i = lines.findIndex((l) => / FAILED$/.test(l));
  return lines.slice(i < 0 ? -3 : i).join(' | ').slice(0, 600);
}
function countCalls(out: string, name: string): Outcome['calls'] {
  const w = path.join(out, 'work', `w-${name}-reference`); const json = (f: string) => JSON.parse(fs.readFileSync(path.join(w, f), 'utf8'));
  const { callSite } = sliceScores(json('out.json'), json('out-missing.json'));
  if ('notRecorded' in callSite) return null;
  const nonTest = callSite.nonTest.recall[1]; return { all: nonTest + callSite.test.recall[1], nonTest };
}
const identity = ({ name, sha, language, id, rank }: Row) => ({ name, sha, language, ...(id === undefined ? {} : { id, rank }) });

/** A registered row passes when the reference finishes on it. */
export function checkRow(run: Run, row: Row, dir: string): Outcome {
  const { attempts, reason } = attempt(run, row, dir);
  const o: Outcome = { ...identity(row), outcome: reason ? 'failed' : 'passed', ...(reason ? { reason } : { calls: countCalls(run.out, row.name) }), exclude: row.exclude, attempts };
  run.record(o); return o;
}

/** A drawn candidate also needs enough calls outside test code, once vendored and generated paths are out. */
function checkCandidate(run: Run, row: Row): Passed | null {
  const fail = (reason: string) => { run.record({ ...identity(row), outcome: 'failed', reason, exclude: [], attempts: [] }); return null; };
  const got = fetchCandidate(path.join(run.out, 'repos'), row);
  if ('gone' in got) return fail(`it cannot be fetched: ${got.gone}`);
  let exclude: string[];
  try { exclude = excludedPaths(got.dir, row.language as Language); } catch (e) { if (!/^the corpus format/.test((e as Error).message)) throw e; return fail((e as Error).message); }
  const kept = { ...row, exclude };
  let passed = false;
  checkRow({ ...run, record: (o) => {
    if (o.outcome === 'passed') {
      if (!o.calls) throw new Error(`${row.name}: the reference recorded no call sites`);
      passed = o.calls.nonTest >= RULE.calls;
      if (!passed) { o.outcome = 'failed'; o.reason = `${o.calls.nonTest} calls outside test code; ${RULE.calls} are needed`; }
    }
    run.record(o);
  } }, kept, got.dir);
  return passed ? { row: kept, dir: got.dir } : null;
}

/** The first `passes` candidates of each language that pass, in drawn order. */
export function walk(run: Run, rows: Record<Language, Row[]>, passes: number): Passed[] {
  const all: Passed[] = [];
  for (const language of ['python', 'go'] as const) {
    let found = 0;
    for (const row of rows[language]) { if (found === passes) break; const p = checkCandidate(run, row); if (p) { all.push(p); found++; } }
    if (found < passes) throw new Error(`only ${found} ${language} candidates pass, not ${passes}`);
  }
  return all;
}
