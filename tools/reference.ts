// The reference before the tools (#108): tools/repro.ts runs the compiler reference on every row, with no measured tool, and
// keeps each outcome in reference.json. For `--corpus draw` it also walks the drawn order until enough candidates pass
// (SPEC §9, "Oracle-only check"). Nothing here starts a measured tool.
//
// A failure counts against a repository only when this machine is shown to work: before one is recorded, the reference has to
// finish on a repository of our own in the same language, with nothing cached. Otherwise the run stops, and no outcome is kept.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fetchRepos } from '../differential/builds.ts';
import { SAFE_GIT } from '../lib/sandbox.ts';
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
/** How bash and oracle/sandboxed.ts report a process that was killed. */
const KILL = /line \d+: +\d+ Killed\b|^\[graph-assay\] the indexer was killed/m;
/** Linux refuses one environment variable over 128 KiB; a longer list goes to oracle.ts in a file. */
const MAX_VARIABLE = 100_000;
const CGROUP = '/sys/fs/cgroup';
/** What git says when GitHub answered that the repository or the commit is not there. Anything else is the network's. */
const GONE = /repository (?:'[^']*' )?not found|repository unavailable|access to this repository has been disabled|could not read Username|not our ref/i;

export interface Row { name: string; url: string; sha: string; language: string; license: string; split: string; category: string; setup: string; exclude: string[]; id?: number; rank?: number }
/** `modules`: some Go modules could not be downloaded, so the reference knew less. */
export interface Attempt { outcome: 'finished' | 'failed' | 'timeout'; seconds: number; load: number; modules?: 'incomplete' }
/** One row's outcome; `stopped` is none: the run ended there, for `reason`, after the attempts named. `calls`: the call sites the reference knows, all and outside test code; null when not recorded per site. */
export interface Outcome { name: string; sha: string; language: string; id?: number; rank?: number; outcome: 'passed' | 'failed' | 'stopped'; reason?: string; exclude: string[]; calls?: { all: number; nonTest: number } | null; attempts: Attempt[] }
/** `modules`: whether the reference had every Go module. */
export interface Passed { row: Row; dir: string; modules: boolean }
/** tools/repro.ts's step runner: gives the exit status, throws on one that is not allowed. */
export type Step = (cmd: string, argv: string[], label: string, o: { extra: Record<string, string>; allowedExitCodes: number[] }) => number;
/** `caches`: where oracle/run.sh keeps its SCIP indexes and its Go modules. `free` and `ooms` are the tests' to replace. */
export interface Run { out: string; caches: { scip: string; modules: string }; step: Step; seconds: number; record: (o: Outcome) => void; free?: (dir: string) => number; ooms?: () => number | null }

export const LANG: Record<string, string> = { python: 'python', go: 'go', typescript: 'ts', javascript: 'ts' };

/** The time limit of one attempt, in seconds. */
export function timeLimit(env = process.env): number {
  const v = env.ORACLE_REFERENCE_TIMEOUT_S; if (v === undefined || v === '') return RULE.seconds;
  if (!/^[1-9]\d*$/.test(v)) throw new Error(`ORACLE_REFERENCE_TIMEOUT_S takes whole seconds; got ${v}`);
  return Number(v);
}

const read = (f: string) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return null; } };
/** Refuses a check of drawn candidates under other limits than the rule's. */
export function requireLimits(seconds: number, cgroup = process.env.CGQA_CGROUP ?? CGROUP): { cpus: number; memory: number; swap: number | null; cgroup?: string } {
  if (seconds !== RULE.seconds) throw new Error(`ORACLE_REFERENCE_TIMEOUT_S: a drawn candidate gets ${RULE.seconds} seconds`);
  const [quota, period] = (read(path.join(cgroup, 'cpu.max')) ?? '').split(' ').map(Number); const memory = Number(read(path.join(cgroup, 'memory.max')) ?? NaN);
  // no file: this kernel gives no swap limit to read
  const swap = read(path.join(cgroup, 'memory.swap.max'));
  if (quota / period !== RULE.cpus || memory !== RULE.memory || (swap !== null && swap !== '0')) throw new Error(`a drawn candidate is checked with 3 CPUs, 6 GB and no swap: start the container with --cpus 3 --memory 6g --memory-swap 6g`);
  return { cpus: RULE.cpus, memory, swap: swap === null ? null : 0, ...(cgroup === CGROUP ? {} : { cgroup }) };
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

const fetchWait = () => Number(process.env.CGQA_FETCH_WAIT_MS ?? 10_000);
const pause = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
/** The candidate's checkout, or why GitHub no longer has it. Throws when GitHub could not be asked. */
function fetchCandidate(dest: string, row: Row): { dir: string } | { gone: string } {
  for (let t = 1; ; t++) {
    try { return { dir: fetchRepos(dest, [row])[0] }; } catch (e) {
      if (t < FETCHES) { pause(t * fetchWait()); continue; }
      const why = (e as Error).message; if (!GONE.test(why)) throw e;
      return { gone: why };
    }
  }
}

/** How often this container ran out of memory; null when that cannot be read. */
function outOfMemory(): number | null { const m = /^oom (\d+)$/m.exec(read(path.join(CGROUP, 'memory.events')) ?? ''); return m ? Number(m[1]) : null; }
/** Throws when a disk the reference writes to is nearly full. */
function requireDisk(run: Run, name: string): void {
  const free = run.free ?? ((d: string) => { const s = fs.statfsSync(d); return s.bavail * s.bsize; });
  for (const dir of [run.out, os.tmpdir(), run.caches.scip, run.caches.modules]) {
    fs.mkdirSync(dir, { recursive: true });
    if (free(dir) < MIN_FREE) throw new Error(`${name}: less than 2 GB free at ${dir}`);
  }
}
/** What tells oracle/run.sh which paths are vendored or generated. */
export function excludeEnv(out: string, row: Row): Record<string, string> {
  const list = row.exclude.join(',');
  if (Buffer.byteLength(list) <= MAX_VARIABLE) return { ORACLE_EXCLUDE: list };
  const file = path.join(out, 'exclude', `${row.name}.txt`); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, list);
  return { ORACLE_EXCLUDE_FILE: file };
}
const workDir = (run: Run, name: string) => path.join(run.out, 'work', `w-${name}-reference`);
/** Whether the reference had to go on without some Go module (oracle/run.sh leaves this file). */
const modulesMissing = (run: Run, name: string) => fs.existsSync(path.join(workDir(run, name), 'modules-missing'));
const reference = (run: Run, name: string, dir: string, lang: string, label: string, extra: Record<string, string>) =>
  run.step('timeout', ['-k', '30', String(run.seconds), 'bash', 'oracle/run.sh', name, dir, lang], label, { extra: { CGQA_SUBJECT: 'none', ...extra }, allowedExitCodes: [0, FAILED, TIMED_OUT, KILLED] });

/** One call between two functions, per language; Go's imports a module, so the download is tried too. The number keeps the index of an earlier one from being reused. */
const CONTROL: Record<string, (n: number) => Record<string, string>> = {
  python: (n) => ({ 'a.py': `def f(x):\n    return x\n\n\ndef g():\n    return f(${n})\n` }),
  ts: (n) => ({ 'a.ts': `export function f(x: number) { return x; }\nexport function g() { return f(${n}); }\n` }),
  go: (n) => ({
    'a.go': `package control\n\nimport "github.com/pkg/errors"\n\nfunc f(x int) error { return errors.New("x") }\n\nfunc g() error { return f(${n}) }\n`,
    'go.mod': 'module example.com/control\n\ngo 1.20\n\nrequire github.com/pkg/errors v0.9.1\n',
    'go.sum': 'github.com/pkg/errors v0.9.1 h1:FEBLx1zS214owpjy7qsBeixbURkuhQAwrK5UwLGTwt4=\ngithub.com/pkg/errors v0.9.1/go.mod h1:bwawxfHBFNV+L2hUp1rHADufV3IMtnDRdf1r5NINEl0=\n',
  }),
};
let controls = 0;
/** Throws unless the reference works, now and here, on a repository of our own in that language. */
function requireControl(run: Run, row: Row): void {
  requireDisk(run, row.name);
  const lang = LANG[row.language]; const name = `control-${lang}-${++controls}`; const dir = path.join(run.out, 'control', name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', [...SAFE_GIT, '-c', 'user.name=graph-assay', '-c', 'user.email=control@example.invalid', ...a], { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  for (const [f, text] of Object.entries(CONTROL[lang](controls))) { fs.writeFileSync(path.join(dir, f), text); git('add', f); }
  git('commit', '-q', '-m', 'control');
  const status = reference(run, name, dir, lang, `reference-${name}`, { ORACLE_EXCLUDE: '', ORACLE_GOMODCACHE: path.join(run.out, 'control', `${name}-modules`) });
  const works = status === 0 && !modulesMissing(run, name) && (countCalls(run.out, name)?.all ?? 1) > 0;
  if (!works) throw new Error(`${row.name}: the reference fails on a repository of our own too (logs/reference-${name}.log), so its failure here is no outcome`);
}

/** Runs the reference on one checkout, adding to `attempts`: a time-out is tried once more and a Go module that did not come twice
 * more, each from the start; a failure is not tried again. Throws when the fault is, or may be, this machine's or the network's. */
function attempt(run: Run, row: Row, dir: string, attempts: Attempt[]): { reason?: string; modules: boolean } {
  let timeouts = 0; let incomplete = 0;
  const ooms = run.ooms ?? outOfMemory;
  for (;;) {
    requireDisk(run, row.name);
    const n = attempts.length; const label = `reference-${row.name}${n ? '-again' : ''}${n > 1 ? n : ''}`;
    // the index of the attempt before would give this one a head start, or lack the modules it did not have
    if (n) for (const f of fs.readdirSync(run.caches.scip)) if (f.startsWith(`${row.name}-${row.sha.slice(0, 12)}-`)) fs.rmSync(path.join(run.caches.scip, f));
    const load = Number(os.loadavg()[0].toFixed(1)); const before = ooms(); const start = Date.now();
    const status = reference(run, row.name, dir, LANG[row.language], label, excludeEnv(run.out, row));
    const took = Date.now() - start;
    // `timeout` gives 137 when it had to kill; so does a kill from outside, which says nothing about the repository
    if (status === KILLED && took < run.seconds * 1000) throw new Error(`${label}: killed after ${Math.round(took / 1000)} seconds`);
    const outcome = status === 0 ? 'finished' : status === FAILED ? 'failed' : 'timeout'; const missing = outcome !== 'timeout' && modulesMissing(run, row.name);
    attempts.push({ outcome, seconds: Math.round(took / 1000), load, ...(missing ? { modules: 'incomplete' as const } : {}) });
    const log = path.join(run.out, 'logs', `${label}.log`);
    if (outcome === 'failed' && KILL.test(fs.readFileSync(log, 'utf8'))) {
      const after = ooms();
      if (before === null || after === null || after <= before) throw new Error(`${label}: something was killed, and not for the memory limit`);
    }
    if (outcome === 'timeout' && ++timeouts < 2) continue;
    if (outcome !== 'finished' || missing) requireControl(run, row);
    if (missing && ++incomplete < FETCHES) { pause(incomplete * fetchWait()); continue; }
    if (outcome === 'timeout') return { reason: `the reference did not finish in ${run.seconds} seconds, twice`, modules: true };
    return { ...(outcome === 'failed' ? { reason: failure(log) } : {}), modules: !missing };
  }
}
/** The line in which oracle/run.sh says what failed, with what follows it, or what came before when nothing does. */
function failure(log: string): string {
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n'); const i = lines.findIndex((l) => / FAILED$/.test(l));
  return lines.slice(i < 0 || i === lines.length - 1 ? -4 : i).join(' | ').slice(0, 600);
}
function countCalls(out: string, name: string): Outcome['calls'] {
  const w = path.join(out, 'work', `w-${name}-reference`); const json = (f: string) => JSON.parse(fs.readFileSync(path.join(w, f), 'utf8'));
  const { callSite } = sliceScores(json('out.json'), json('out-missing.json'));
  if ('notRecorded' in callSite) return null;
  const nonTest = callSite.nonTest.recall[1]; return { all: nonTest + callSite.test.recall[1], nonTest };
}
const identity = ({ name, sha, language, id, rank }: Row) => ({ name, sha, language, ...(id === undefined ? {} : { id, rank }) });

/** A registered row passes when the reference finishes on it. Null when it does not. */
export function checkRow(run: Run, row: Row, dir: string): Passed | null {
  const attempts: Attempt[] = []; const base = { ...identity(row), exclude: row.exclude, attempts };
  let got: ReturnType<typeof attempt>;
  try { got = attempt(run, row, dir, attempts); } catch (e) { run.record({ ...base, outcome: 'stopped', reason: (e as Error).message }); throw e; }
  const o: Outcome = { ...base, ...(got.reason ? { outcome: 'failed', reason: got.reason } : { outcome: 'passed', calls: countCalls(run.out, row.name) }) };
  run.record(o); return o.outcome === 'passed' ? { row, dir, modules: got.modules } : null;
}

/** A drawn candidate also needs enough calls outside test code, once vendored and generated paths are out. */
function checkCandidate(run: Run, row: Row): Passed | null {
  const fail = (reason: string) => { run.record({ ...identity(row), outcome: 'failed', reason, exclude: [], attempts: [] }); return null; };
  const got = fetchCandidate(path.join(run.out, 'repos'), row);
  if ('gone' in got) return fail(`it cannot be fetched: ${got.gone}`);
  let exclude: string[];
  try { exclude = excludedPaths(got.dir, row.language as Language); } catch (e) { if (!/^the corpus format/.test((e as Error).message)) throw e; return fail((e as Error).message); }
  // record() may turn the row's pass into a failure, and checkRow reads it back
  return checkRow({ ...run, record: (o) => {
    if (o.outcome === 'passed') {
      if (!o.calls) throw new Error(`${row.name}: the reference recorded no call sites`);
      if (o.calls.nonTest < RULE.calls) { o.outcome = 'failed'; o.reason = `${o.calls.nonTest} calls outside test code; ${RULE.calls} are needed`; }
    }
    run.record(o);
  } }, { ...row, exclude }, got.dir);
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
