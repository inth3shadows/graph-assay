// The reference before the tools (#108): tools/repro.ts runs the compiler reference on every row, with no measured tool, and
// keeps each outcome in reference.json. For `--corpus draw` it also walks the drawn order until enough candidates pass
// (SPEC §9, "Oracle-only check"). Nothing here starts a measured tool.
//
// What went wrong is never guessed from a message. Anything but a finish is tried once more from the start, and then counts
// against the repository only if the reference finishes on a repository of our own in the same language. Go modules are fetched
// before that, under a time limit of their own; one that does not come in three tries is nobody's to have only if a module of our
// own does come, into the same cache. Otherwise the run stops, and no outcome is kept.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fetchRepos } from '../differential/builds.ts';
import { NoAnswer, SAFE_GIT } from '../lib/sandbox.ts';
import { backend } from '../oracle/sandboxed.ts';
import { sliceScores } from '../lib/scores.ts';
import { excludedPaths } from '../lib/vendored.ts';
import { DRAW, LIST, loadDraw, order, sha256, type Language, type Side } from './corpus-draw.ts';

/** What the check of a drawn candidate runs under (#108): changing one changes which candidates pass. A held-out run with reserves takes the same (#392). */
export const RULE = { cpus: 3, memory: 6 * 1024 ** 3, seconds: 600, calls: 100 };
/** oracle/run.sh's status when the reference failed on the repository, and `timeout`'s own. */
const FAILED = 3; const TIMED_OUT = 124; const KILLED = 137;
/** Below this much free disk a failure would say nothing about the repository. */
const MIN_FREE = 2 * 1024 ** 3;
const FETCHES = 3;
/** Seconds one try at a repository's Go modules may take, and one download of our own. What a try fetched stays for the next. */
export const MODULES = 600; const DOWNLOAD = 120;
/** Linux refuses one environment variable over 128 KiB; a longer list goes to oracle.ts in a file. */
const MAX_VARIABLE = 100_000;
const CGROUP = '/sys/fs/cgroup';
/** What git says when GitHub answered that the repository or the commit is not there. Anything else is the network's. */
const GONE = /repository (?:'[^']*' )?not found|repository unavailable|access to this repository has been disabled|could not read Username|not our ref/i;

export interface Row { name: string; url: string; sha: string; language: string; license: string; split: string; category: string; setup: string; exclude: string[]; id?: number; rank?: number }
export interface Attempt { outcome: 'finished' | 'failed' | 'timeout'; seconds: number; load: number }
/** One row's outcome; `stopped` is none: the run ended there, for `reason`, after the attempts named. `calls`: the call sites the reference knows, all and outside test code; null when not recorded per site.
 * `modules`: the reference went without some Go modules, since they did not come, or oracle/run.sh does not ask for them in such a repository. */
export interface Outcome { name: string; sha: string; language: string; id?: number; rank?: number; outcome: 'passed' | 'failed' | 'stopped'; reason?: string; exclude: string[]; calls?: { all: number; nonTest: number } | null; modules?: 'incomplete' | 'not asked for'; attempts: Attempt[] }
export interface Passed { row: Row; dir: string }
/** tools/repro.ts's step runner: gives the exit status, throws on one that is not allowed. */
export type Step = (cmd: string, argv: string[], label: string, o: { extra: Record<string, string>; allowedExitCodes: number[]; cwd?: string }) => number;
/** `caches`: where oracle/run.sh keeps its SCIP indexes and its Go modules. `free` is the tests' to replace. */
export interface Run { out: string; caches: { scip: string; modules: string }; step: Step; seconds: number; record: (o: Outcome) => void; free?: (dir: string) => number }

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

export const QUIET_GIT = { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
const fetchWait = () => Number(process.env.CGQA_FETCH_WAIT_MS ?? 10_000);
const pause = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
/** The candidate's checkout, or why GitHub no longer has it. Throws when GitHub could not be asked. Git must not ask for a password, and must
 * speak English: `QUIET_GIT` in the environment. */
export function fetchCandidate(dest: string, row: Row): { dir: string } | { gone: string } {
  for (let t = 1; ; t++) {
    try { return { dir: fetchRepos(dest, [row])[0] }; } catch (e) {
      if (t < FETCHES) { pause(t * fetchWait()); continue; }
      const why = (e as Error).message; if (!GONE.test(why)) throw e;
      return { gone: why };
    }
  }
}

/** Throws when a disk the run writes to is nearly full. */
function requireDisk(run: Run, name: string, ...more: string[]): void {
  const free = run.free ?? ((d: string) => { const s = fs.statfsSync(d); return s.bavail * s.bsize; });
  for (const dir of [run.out, os.tmpdir(), run.caches.scip, run.caches.modules, ...more]) {
    fs.mkdirSync(dir, { recursive: true });
    if (free(dir) < MIN_FREE) throw new Error(`${name}: less than 2 GB free at ${dir}`);
  }
}
/** What tells oracle/run.sh which paths are vendored or generated. */
export function excludeEnv(out: string, row: Row): Record<string, string> {
  const list = row.exclude.join(',');
  if (Buffer.byteLength(list) <= MAX_VARIABLE) return { ORACLE_EXCLUDE: list };
  const file = path.join(out, 'exclude', `${row.name}.txt`); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, list);
  return { ORACLE_EXCLUDE: '', ORACLE_EXCLUDE_FILE: file };
}
/** How the indexers are isolated, asked in this process and only once, so that no attempt's time limit can end the question and count against the repository.
 * oracle/run.sh gets the kind, or why nobody can tell: it then stops, unless the reference is in the cache. */
function isolation(): Record<string, string> {
  try { return { GRAPH_ASSAY_INDEX_ISOLATION: backend() }; } catch (e) { if (!(e instanceof NoAnswer)) throw e; return { ORACLE_NO_INDEX_ISOLATION: e.message }; }
}
/** One call of oracle/run.sh. It reads Go modules from the cache alone; with `CGQA_GO_MODULES=fetch` it only fetches them. */
const reference = (run: Run, name: string, dir: string, lang: string, label: string, extra: Record<string, string>, seconds = run.seconds) =>
  run.step('timeout', ['-k', '30', String(seconds), 'bash', 'oracle/run.sh', name, dir, lang], label, { extra: { CGQA_SUBJECT: 'none', CGQA_GO_MODULES: 'cached', ...(extra.CGQA_GO_MODULES === 'fetch' ? {} : isolation()), ...extra }, allowedExitCodes: [0, FAILED, TIMED_OUT, KILLED] });

/** One call between two functions, per language. The number keeps the index of an earlier one from being reused. */
const CONTROL: Record<string, (n: number) => Record<string, string>> = {
  python: (n) => ({ 'a.py': `def f(x):\n    return x\n\n\ndef g():\n    return f(${n})\n` }),
  ts: (n) => ({ 'a.ts': `export function f(x: number) { return x; }\nexport function g() { return f(${n}); }\n` }),
  go: (n) => ({ 'a.go': `package control\n\nfunc f(x int) int { return x }\n\nfunc g() int { return f(${n}) }\n`, 'go.mod': 'module example.com/control\n\ngo 1.20\n' }),
};
let controls = 0;
/** Throws unless a Go module of our own can be downloaded, now, into the disk and directory of `cache`. Its own cache in there is
 * empty and it has no go.sum, so the module proxy and the checksum database are both asked. */
function requireDownload(run: Run, what: string, cache: string): void {
  requireDisk(run, what, cache);
  const label = `control-download-${++controls}`; const dir = path.join(run.out, 'control', label); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'go.mod'), 'module example.com/control\n\ngo 1.20\n\nrequire github.com/pkg/errors v0.9.1\n');
  // a name of its own: a run that was killed here leaves its directory in a cache that outlives it
  const own = fs.mkdtempSync(path.join(cache, `${label}-`)); let status: number;
  try {
    status = run.step('timeout', ['-k', '30', String(DOWNLOAD), 'go', 'mod', 'download', 'all'], label, { cwd: dir, allowedExitCodes: [0, 1, TIMED_OUT, KILLED],
      extra: { GOMODCACHE: own, GOPATH: path.join(dir, 'gopath'), GOFLAGS: '-mod=mod -modcacherw', GOWORK: 'off' } });
  } finally { fs.rmSync(own, { recursive: true, force: true }); }
  if (status !== 0) throw new Error(`${what}: a Go module of our own cannot be downloaded either (logs/${label}.log), so this is no outcome`);
}
/** Tries a download into `cache` three times. What the last one threw, when nobody can have those modules; throws when the network
 * or the disk is at fault. */
export function download(run: Run, what: string, cache: string, go: () => void): Error | null {
  requireDisk(run, what, cache);
  for (let t = 1; ; t++) {
    try { go(); return null; } catch (e) {
      if (t < FETCHES) { pause(t * fetchWait()); continue; }
      requireDownload(run, what, cache); return e as Error;
    }
  }
}
/** Throws unless the reference works, now and here, on a repository of our own in that language. */
function requireControl(run: Run, row: Row): void {
  requireDisk(run, row.name);
  const lang = LANG[row.language];
  const name = `control-${lang}-${++controls}`; const dir = path.join(run.out, 'control', name); fs.mkdirSync(dir, { recursive: true });
  // the user's own git settings may sign commits or run hooks
  const git = (...a: string[]) => execFileSync('git', [...SAFE_GIT, '-c', 'user.name=graph-assay', '-c', 'user.email=control@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  for (const [f, text] of Object.entries(CONTROL[lang](controls))) { fs.writeFileSync(path.join(dir, f), text); git('add', f); }
  git('commit', '-q', '-m', 'control');
  const status = reference(run, name, dir, lang, `reference-${name}`, { ORACLE_EXCLUDE: '' });
  if (status !== 0 || countCalls(run.out, name)?.all === 0) throw new Error(`${row.name}: the reference fails on a repository of our own too (logs/reference-${name}.log), so its failure here is no outcome`);
}

/** Fetches the Go modules the reference reads, before its time starts. `incomplete` when nobody can have one of them. */
export function fetchModules(run: Run, row: Row, dir: string): Outcome['modules'] {
  const label = `modules-${row.name}`;
  const failed = download(run, label, run.caches.modules, () => {
    const status = reference(run, row.name, dir, 'go', label, { ...excludeEnv(run.out, row), CGQA_GO_MODULES: 'fetch' }, MODULES);
    if (status !== 0) throw new Error(`${label}: exit ${status}`);
  });
  if (failed) return 'incomplete';
  return fs.existsSync(path.join(run.out, 'work', `w-${row.name}-reference`, 'modules-not-asked-for')) ? 'not asked for' : undefined;
}

/** Runs the reference on one checkout, adding to `attempts`; twice when it does not finish, each time from the start. Why it did not
 * finish, or undefined when it did. Throws when that may be this machine's fault or the network's. */
function attempt(run: Run, row: Row, dir: string, attempts: Attempt[]): string | undefined {
  let log = '';
  for (const again of [false, true]) {
    requireDisk(run, row.name);
    const label = `reference-${row.name}${again ? '-again' : ''}`; log = path.join(run.out, 'logs', `${label}.log`);
    // the index of the first try would give the second a head start
    if (again) for (const f of fs.readdirSync(run.caches.scip)) if (f.startsWith(`${row.name}-${row.sha.slice(0, 12)}-`)) fs.rmSync(path.join(run.caches.scip, f));
    isolation(); // asked before the time starts, and kept
    const load = Number(os.loadavg()[0].toFixed(1)); const start = Date.now();
    const status = reference(run, row.name, dir, LANG[row.language], label, excludeEnv(run.out, row));
    const took = Date.now() - start;
    // `timeout` gives 137 when it had to kill; so does a kill from outside, which says nothing about the repository
    if (status === KILLED && took < run.seconds * 1000) throw new Error(`${label}: killed after ${Math.round(took / 1000)} seconds`);
    const outcome = status === 0 ? 'finished' : status === FAILED ? 'failed' : 'timeout';
    attempts.push({ outcome, seconds: Math.round(took / 1000), load });
    if (outcome === 'finished') return undefined;
  }
  requireControl(run, row);
  if (attempts[1].outcome === 'failed') return failure(log);
  return `the reference did not finish in ${run.seconds} seconds${attempts[0].outcome === 'timeout' ? ', twice' : ' at the second try; the first one failed'}`;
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

/** A registered row passes when the reference finishes on it. Null when it does not. `fetched`: its Go modules are there already, with what fetchModules said of them. */
export function checkRow(run: Run, row: Row, dir: string, fetched?: { modules?: Outcome['modules'] }): Passed | null {
  const attempts: Attempt[] = []; const base = { ...identity(row), exclude: row.exclude, attempts };
  let reason: string | undefined; let modules: Outcome['modules'];
  try {
    if (fetched) modules = fetched.modules; else if (row.language === 'go') modules = fetchModules(run, row, dir);
    reason = attempt(run, row, dir, attempts);
  } catch (e) { run.record({ ...base, outcome: 'stopped', reason: (e as Error).message }); throw e; }
  const o: Outcome = { ...base, ...(modules ? { modules } : {}), ...(reason ? { outcome: 'failed', reason } : { outcome: 'passed', calls: countCalls(run.out, row.name) }) };
  run.record(o); return o.outcome === 'passed' ? { row, dir } : null;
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
