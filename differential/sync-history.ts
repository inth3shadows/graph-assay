#!/usr/bin/env node
// Sync differential, history lane (#235 step 7a): the sync differential on a real repository's history. A
// window of consecutive first-parent commits before a dev repository's pin is exported as a seed (s0 = the
// first commit's regular files, sK = the files commit K changed or added, with a DELETE list for those it
// removed) and run through the seed runner as it is: after each commit the tool updates its index, and the
// result is compared with two fresh indexes of that commit's tree.
//
// Usage: node differential/sync-history.ts [--subject <name>] <build | default> <repo ... | dev>
//          [--steps N] [--seed S] [--depth D] [--windows W] [--budget MIN] [--log file [--resume [--retry]]]
//          [--json out] [--show N] [--keep]
//   --steps  commits replayed after the first (default 10); --seed picks the windows (default 1);
//   --depth  first-parent commits fetched before the pin (default 200); --windows per repository (default 1),
//   interleaved across repositories; --budget starts no window after MIN minutes (those not run are listed, and
//   the run exits 2); --log appends one JSON line per finished window, synced to disk; --resume skips the
//   windows the log already holds (a log from another subject, build, version, hash, --steps or --depth is refused);
//   --retry also runs again the logged windows with a step not evaluated (FAILED, INCONCLUSIVE)
//
// Repositories come from corpus/v1.txt's dev split only: held-out repositories stay blind (SPEC §9). Each is
// fetched bare into the oracle cache (`sync-history/<name>`) and read from git objects only: nothing is checked
// out, so no filter, attribute or hook of the repository runs on the host. Symlinks and submodules are left out
// of every tree (the seed format holds plain files) and counted; a commit that changes no plain file is dropped
// and counted; a path the seed format cannot hold refuses the window. Exit codes are the seed runner's.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CORPUS, readRepos } from './builds.ts';
import { errLine } from './modes.ts';
import { assertDocker, checkRel, differentialHash, finish, fold, report, runSeed, skipSubject, UNEVALUATED, VERDICTS, type StepResult } from './sync.ts';
import { SYNC_OUTPUT_DIRS, SYNC_SKIPPED, SYNC_SUBJECTS } from './sync-subjects.ts';
import { config } from '../lib/config.ts';
import { adapterHash } from '../lib/provenance.ts';
import { subject as subjectOf, buildFor } from '../lib/subjects/index.ts';
import * as sandbox from '../lib/sandbox.ts';
import { isMain } from '../lib/main.ts';

export const HISTORY_CACHE = path.join(config.oracleCache, 'sync-history');
export type Repo = { name: string; url: string; sha: string; split: string };
export type HistoryWindow = { name: string; repo: string; pin: string; seedDir: string; commits: string[]; dropped: string[]; leftOut: string[] };

let emptyHome: string | null = null;
/** Why git failed, in one line: the spawn error, else its stderr's first non-blank line, else the signal or status. */
export function gitError(args: string[], r: { status: number | null; signal?: string | null; stderr?: Buffer | null; error?: Error }): string {
  // a spawn error (ENOBUFS, ETIMEDOUT) is the cause even when git printed a warning first
  const err = r.error?.message || r.stderr?.toString().trim().split('\n')[0] || (r.signal ? `killed by ${r.signal}` : `status ${r.status}`);
  return `git ${args[0]} failed: ${err}`;
}

/** git on a fetched repository: an empty HOME, no system or global config, no hooks or fsmonitor, no prompt,
 * https and file transports only. Returns stdout as bytes; throws with gitError. */
export function hostGit(dir: string, args: string[], input?: Buffer): Buffer {
  if (!emptyHome) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-history-git-'));
    emptyHome = home;
    process.once('exit', () => fs.rmSync(home, { recursive: true, force: true }));
  }
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: emptyHome, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.file.allow=always'];
  const r = spawnSync('git', [...safe, ...args], { cwd: dir, env, input, maxBuffer: 2 ** 31 - 1 });
  if (r.status !== 0) throw new Error(gitError(args, r));
  return r.stdout;
}

/** Fetch `repo`'s pin with `depth` commits of history into a bare repository at `dest`; dev repositories only. */
export function fetchHistory(repo: Repo, depth: number, dest = path.join(HISTORY_CACHE, repo.name)): string {
  if (repo.split !== 'dev') throw new Error(`${repo.name} is a ${repo.split} repository: history lanes use the dev split only (held-out repositories stay blind)`);
  if (!/^[0-9a-f]{40}$/.test(repo.sha)) throw new Error(`${repo.name}: pin ${repo.sha} is not a full commit id`);
  if (!fs.existsSync(path.join(dest, 'HEAD'))) { fs.mkdirSync(dest, { recursive: true }); hostGit(dest, ['init', '-q', '--bare']); }
  hostGit(dest, ['fetch', '-q', '--depth', String(depth), repo.url, repo.sha]);
  hostGit(dest, ['cat-file', '-e', `${repo.sha}^{commit}`]);
  // a ref keeps the pin's history reachable, so git's automatic gc never prunes it from the cache
  hostGit(dest, ['update-ref', 'refs/graph-assay/pin', repo.sha]);
  return dest;
}

/** First-parent commits up to and including `pin`, oldest first, at most `depth`. */
export function firstParents(git: string, pin: string, depth: number): string[] {
  return hostGit(git, ['rev-list', '--first-parent', `--max-count=${depth}`, pin]).toString().split('\n').filter(Boolean).reverse();
}

/** `steps` + 1 consecutive commits of `commits` (all of them when there are fewer), starting where a hash of
 * `seed` and `name` points: the same arguments always give the same window. */
export function pickWindow(commits: string[], steps: number, seed: string, name: string, index = 0, attempt = 0): string[] {
  if (commits.length < 2) throw new Error(`${name}: ${commits.length} commit(s) of history, need at least 2`);
  const n = Math.min(steps + 1, commits.length);
  // window 0 keeps the key a single window always had, so one --seed still picks the same commits
  const key = (index ? `${seed}\0${name}\0${index}` : `${seed}\0${name}`) + (attempt ? `\0${attempt}` : '');
  const start = createHash('sha256').update(key).digest().readUInt32BE(0) % (commits.length - n + 1);
  return commits.slice(start, start + n);
}

/** `windows` windows per repository, interleaved (each repository's window 0, then each one's window 1, ...) so
 * a time budget reaches every repository. Window i starts where `pickWindow(..., i)` does; if an earlier window of
 * that repository started there, where one of 16 further hashes of i points, and if all are taken, at the next start
 * not yet used (wrapping round), so every distinct start is taken before a repository gives fewer windows. Window i
 * depends on neither --windows nor the other repositories. A history of fewer than 2 commits gets none (the
 * caller says so). */
export function planWindows(repos: { name: string; commits: string[] }[], windows: number, steps: number, seed: string): { repo: string; commits: string[] }[] {
  const out: { repo: string; commits: string[] }[] = [];
  const live = repos.filter((r) => r.commits.length >= 2);
  const used = new Map(live.map((r) => [r.name, new Set<number>()]));
  const n = (r: { commits: string[] }) => Math.min(steps + 1, r.commits.length);
  const full = (r: { name: string; commits: string[] }) => used.get(r.name).size >= r.commits.length - n(r) + 1;
  for (let i = 0; i < windows && !live.every(full); i++) {
    for (const r of live) {
      if (full(r)) continue;
      const at = (attempt: number) => r.commits.indexOf(pickWindow(r.commits, steps, seed, r.name, i, attempt)[0]);
      let start = at(0);
      for (let a = 1; a <= 16 && used.get(r.name).has(start); a++) start = at(a);
      while (used.get(r.name).has(start)) start = (start + 1) % (r.commits.length - n(r) + 1);
      used.get(r.name).add(start); out.push({ repo: r.name, commits: r.commits.slice(start, start + n(r)) });
    }
  }
  return out;
}

/** What makes two runs' windows comparable: a log line from a run that differs in any of these is refused. */
export type RunIdentity = { subject: string; build: string; version: string | null; adapterSha256: string; differentialSha256: string; steps: number; depth: number };
const noVersion = (id: RunIdentity) => { if (id.version == null) throw new Error(`${id.build} reports no version, so a log cannot tell its runs from another build's`); };
type LogWindow = Omit<HistoryWindow, 'seedDir' | 'pin'> & { pin?: string };
type LogResult = { seed: string; steps: StepResult[] };
/** A window's key in the log: its repository and full start commit (a name holds only 7 characters of it; --steps
 * and --depth, which fix its length, are in the run identity). */
export const logKey = (repo: string, start: string) => `${repo}\0${start}`;
/** The logged window for a planned one, or null. One logged under another pin is from another history: refused. */
export function takeLogged(done: ReturnType<typeof readLog>, p: { repo: string; commits: string[] }, pin: string) {
  const prior = done.get(logKey(p.repo, p.commits[0]));
  if (prior && prior.window.pin !== pin) throw new Error(`the log's ${prior.window.name} is from another history (pin ${prior.window.pin}; this run's is ${pin})`);
  return prior ?? null;
}
/** Appends one finished window to the flight log as a JSON line, synced to disk before it returns. */
export function appendLog(file: string, id: RunIdentity, window: LogWindow, result: LogResult) {
  noVersion(id);
  const created = !fs.existsSync(file);
  const fd = fs.openSync(file, 'a+');
  try {
    // a crash mid-write leaves a last line with no line break (readLog drops it): cut it off, so this line is whole
    const size = fs.fstatSync(fd).size;
    const last = Buffer.alloc(1);
    if (size && (fs.readSync(fd, last, 0, 1, size - 1), last[0] !== 0x0a)) fs.ftruncateSync(fd, fs.readFileSync(fd).lastIndexOf(0x0a) + 1);
    fs.writeSync(fd, `${JSON.stringify({ ...id, window, result })}\n`);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  if (created) { const d = fs.openSync(path.dirname(path.resolve(file)), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } }
}
/** The windows a flight log already holds, by `logKey`; the latest line for a window counts. With `retry`, a window
 * with a step not evaluated (FAILED, INCONCLUSIVE) is left out, so it runs again. A last line with no line break (a
 * crash mid-write) is dropped, so that window runs again; any other unreadable line, or a line from another run, is
 * refused. */
export function readLog(file: string, id: RunIdentity, retry = false): Map<string, { window: LogWindow; result: LogResult }> {
  noVersion(id);
  const done = new Map<string, { window: LogWindow; result: LogResult }>();
  if (!fs.existsSync(file)) return done;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.pop(); // '' after the last line break, or a torn line
  lines.forEach((l, i) => {
    let e;
    try { e = JSON.parse(l); } catch { throw new Error(`${file} line ${i + 1}: not a complete JSON line`); }
    for (const k of Object.keys(id) as (keyof RunIdentity)[]) {
      if (e?.[k] !== id[k]) throw new Error(`${file} line ${i + 1} is from another run: ${k} ${JSON.stringify(e?.[k])}, this run ${JSON.stringify(id[k])}`);
    }
    if (typeof e.window?.name !== 'string' || typeof e.window.repo !== 'string' || typeof e.window.commits?.[0] !== 'string' || !Array.isArray(e.result?.steps)) {
      throw new Error(`${file} line ${i + 1}: no window name, repository, start or steps`);
    }
    const bad = e.result.steps.findIndex((s) => !(s && typeof s === 'object' && (VERDICTS as readonly string[]).includes(s.verdict)));
    if (bad >= 0) throw new Error(`${file} line ${i + 1}: a step with no known verdict (step ${bad + 1}: ${JSON.stringify(e.result.steps[bad])})`);
    const key = logKey(e.window.repo, e.window.commits[0]);
    if (retry && e.result.steps.some((s) => UNEVALUATED.has(s.verdict))) done.delete(key);
    else done.set(key, { window: e.window, result: e.result });
  });
  return done;
}

type Entry = { mode: string; blob: string };
/** The plain files of `commit` (modes 100644 and 100755) and the paths left out (symlinks, submodules). A path
 * that is not valid UTF-8 throws: decoding it would change it, and could merge two paths into one. */
export function plainFiles(git: string, commit: string): { files: Map<string, Entry>; leftOut: string[] } {
  const files = new Map<string, Entry>(); const leftOut: string[] = [];
  const out = hostGit(git, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  for (let i = 0; i < out.length;) {
    const end = out.indexOf(0, i); const rec = out.subarray(i, end < 0 ? out.length : end); i = end < 0 ? out.length : end + 1;
    const tab = rec.indexOf(0x09); const [mode, type, blob] = rec.subarray(0, tab).toString('latin1').split(' ');
    const raw = rec.subarray(tab + 1); const p = raw.toString('utf8');
    if (!Buffer.from(p, 'utf8').equals(raw)) throw new Error(`commit ${commit.slice(0, 7)}: a path that is not valid UTF-8: ${JSON.stringify(raw.toString('latin1'))}`);
    // git refuses such a tree, but fetch does not check: one entry would silently replace the other
    if (files.has(p) || leftOut.includes(p)) throw new Error(`commit ${commit.slice(0, 7)}: the tree names ${p} twice`);
    if (type === 'blob' && (mode === '100644' || mode === '100755')) files.set(p, { mode, blob }); else leftOut.push(p);
  }
  return { files, leftOut };
}

/** The contents of `blobs`, read in one `cat-file --batch`. */
function readBlobs(git: string, blobs: string[]): Map<string, Buffer> {
  const want = [...new Set(blobs)];
  const out = new Map<string, Buffer>();
  if (!want.length) return out;
  const buf = hostGit(git, ['cat-file', '--batch'], Buffer.from(`${want.join('\n')}\n`));
  let i = 0;
  for (const sha of want) {
    const nl = buf.indexOf(0x0a, i);
    const [got, type, size] = buf.subarray(i, nl).toString().split(' ');
    if (got !== sha || type !== 'blob') throw new Error(`cat-file: expected blob ${sha}, got ${buf.subarray(i, nl).toString()}`);
    out.set(sha, buf.subarray(nl + 1, nl + 1 + Number(size)));
    i = nl + 1 + Number(size) + 1;
  }
  return out;
}

/** Why the seed format cannot hold `rel` (null when it can): every check the seed loader makes, plus a name
 * that would be read as a step's DELETE list or would not survive a DELETE line. */
export function historyPathRefusal(rel: string, outputDirs: string[]): string | null {
  if (/[\n\r]/.test(rel) || rel !== rel.trim()) return `a path a DELETE line cannot hold: ${JSON.stringify(rel)}`;
  // in any case, and a directory too: on a case-insensitive filesystem either would collide with a step's DELETE list
  if (fold(rel.split('/')[0]) === fold('DELETE')) return 'a root file named DELETE (or a directory, in any case), which a step would read as, or mix with, its deletions';
  return checkRel(rel, outputDirs);
}

/** Export `commits` (oldest first) from `git` as a seed in `outDir/<name>`. A commit that changes no plain file
 * is dropped; a path the seed format cannot hold throws. */
export function exportWindow(git: string, repo: string, pin: string, commits: string[], outDir: string, outputDirs: string[] = SYNC_OUTPUT_DIRS): HistoryWindow {
  const name = `${repo}@${commits[0].slice(0, 7)}+${commits.length - 1}`;
  const seedDir = path.join(outDir, name);
  const leftOut = new Set<string>();
  const write = (dir: string, files: [string, Entry][]) => {
    const blobs = readBlobs(git, files.map(([, e]) => e.blob));
    for (const [rel, e] of files) {
      const t = path.join(dir, rel);
      fs.mkdirSync(path.dirname(t), { recursive: true });
      fs.writeFileSync(t, blobs.get(e.blob)); fs.chmodSync(t, e.mode === '100755' ? 0o755 : 0o644);
    }
  };
  const tree = (c: string) => {
    const t = plainFiles(git, c);
    for (const p of t.leftOut) leftOut.add(p);
    const folded = new Map<string, string>();
    for (const p of t.files.keys()) {
      const bad = historyPathRefusal(p, outputDirs); if (bad) throw new Error(`${name}: commit ${c.slice(0, 7)}: ${bad}`);
      // every path and every directory above it: two equal once folded would be one on a case-insensitive filesystem
      for (const q of p.split('/').map((_, i, a) => a.slice(0, i + 1).join('/'))) {
        const seen = folded.get(fold(q));
        if (seen !== undefined && seen !== q) throw new Error(`${name}: commit ${c.slice(0, 7)}: ${seen} and ${q} differ only in case (or Unicode form), which a case-insensitive filesystem cannot hold apart`);
        folded.set(fold(q), q);
      }
    }
    return t.files;
  };
  fs.mkdirSync(seedDir); // never into one that exists: a failed export's s0/ would merge with this one
  fs.mkdirSync(path.join(seedDir, 's0')); // s0/ even when the first commit has no plain file
  let prev = tree(commits[0]);
  write(path.join(seedDir, 's0'), [...prev]);
  const kept = [commits[0]]; const dropped: string[] = [];
  for (const c of commits.slice(1)) {
    const cur = tree(c);
    const changed = [...cur].filter(([p, e]) => prev.get(p)?.blob !== e.blob || prev.get(p)?.mode !== e.mode);
    const deleted = [...prev.keys()].filter((p) => !cur.has(p));
    if (!changed.length && !deleted.length) { dropped.push(c); continue; }
    const dir = path.join(seedDir, `s${kept.length}`);
    fs.mkdirSync(dir);
    write(dir, changed);
    if (deleted.length) fs.writeFileSync(path.join(dir, 'DELETE'), `${deleted.join('\n')}\n`);
    kept.push(c); prev = cur;
  }
  if (kept.length < 2) throw new Error(`${name}: no commit after the first changes a plain file`);
  return { name, repo, pin, seedDir, commits: kept, dropped, leftOut: [...leftOut].sort() };
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k: string) => {
    const i = args.indexOf(k); if (i < 0) return null; const v = args[i + 1];
    if (v == null || v.startsWith('--')) { console.error(`${k} needs a value`); process.exit(2); }
    args.splice(i, 2); return v;
  };
  const flag = (k: string) => { const i = args.indexOf(k); if (i < 0) return false; args.splice(i, 1); return true; };
  const jsonOut = opt('--json');
  const subjectName = opt('--subject') ?? 'codegraph';
  const show = Number(opt('--show') ?? 5);
  const steps = Number(opt('--steps') ?? 10);
  const depth = Number(opt('--depth') ?? 200);
  const seed = opt('--seed') ?? '1';
  const windowsPer = Number(opt('--windows') ?? 1);
  const budgetArg = opt('--budget');
  const budget = budgetArg == null ? null : Number(budgetArg);
  const logFile = opt('--log');
  const resume = flag('--resume');
  const retry = flag('--retry');
  const keep = flag('--keep');
  const [buildArg, ...repoArgs] = args;
  const usage = `usage: node differential/sync-history.ts [--subject ${Object.keys(SYNC_SUBJECTS).sort().join(' | ')}] <build | default> <repo ... | dev> [--steps N] [--seed S] [--depth D] [--windows W] [--budget MIN] [--log file [--resume [--retry]]] [--json out] [--show N] [--keep]`;
  const count = (n: number) => Number.isInteger(n) && n >= 1;
  if (!buildArg || !repoArgs.length || !Number.isInteger(show) || show < 0 || !count(steps) || !count(depth) || depth < 2 || !count(windowsPer)
    || (budget != null && !(budget > 0)) || (resume && !logFile) || (retry && !resume)) { console.error(usage); process.exit(2); }
  if (logFile && !resume && fs.existsSync(logFile)) { console.error(`${logFile} exists: --resume to go on with it, or remove it`); process.exit(2); }
  const skip = Object.hasOwn(SYNC_SKIPPED, subjectName) ? SYNC_SKIPPED[subjectName] : null;
  const make = Object.hasOwn(SYNC_SUBJECTS, subjectName) ? SYNC_SUBJECTS[subjectName].make : null;
  if (!make && !skip) { console.error(`unknown subject ${subjectName} (${Object.keys(SYNC_SUBJECTS).sort().join(', ')}; skipped: ${Object.keys(SYNC_SKIPPED).sort().join(', ')})`); process.exit(2); }
  const build = buildFor(subjectOf(subjectName), buildArg);
  if (!fs.existsSync(build)) { console.error(`no ${subjectName} build at ${build}`); process.exit(2); }
  const all = readRepos(CORPUS, 'all') as Repo[];
  const repos: Repo[] = [];
  for (const a of repoArgs) {
    const hit = a === 'dev' ? all.filter((r) => r.split === 'dev') : all.filter((r) => r.name === a);
    if (!hit.length) { console.error(`unknown repository ${a} (${all.filter((r) => r.split === 'dev').map((r) => r.name).join(', ')}, or dev)`); process.exit(2); }
    for (const r of hit) {
      if (r.split !== 'dev') { console.error(`${r.name} is a ${r.split} repository: history lanes use the dev split only`); process.exit(2); }
      if (!repos.includes(r)) repos.push(r);
    }
  }
  if (skip) process.exit(skipSubject(subjectName, skip, build, jsonOut));
  try { assertDocker(); } catch (e) { console.error(e.message); process.exit(2); }
  const subj = make(build);
  const id: RunIdentity = { subject: subj.name, build: path.resolve(build), version: subj.version, adapterSha256: adapterHash(subj.name), differentialSha256: differentialHash(), steps, depth };
  let done: ReturnType<typeof readLog>;
  try { done = logFile ? readLog(logFile, id, retry) : new Map(); } catch (e) { console.error(e.message); process.exit(2); }
  const started = Date.now();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-history-'));
  const windows: LogWindow[] = [];
  const results: { seed: string; steps: StepResult[]; kept?: string }[] = [];
  const notRun: string[] = [];
  let logFailed = false;
  let code = 2;
  try {
    const gits = new Map<string, string>();
    const histories: { name: string; commits: string[] }[] = [];
    for (const r of repos) {
      try {
        const git = fetchHistory(r, depth); const commits = firstParents(git, r.sha, depth);
        if (commits.length < 2) throw new Error(`${commits.length} commit(s) of history, need at least 2`);
        gits.set(r.name, git); histories.push({ name: r.name, commits });
      } catch (e) { results.push({ seed: r.name, steps: [{ step: 0, verdict: 'FAILED', error: `history: ${errLine(e)}` }] }); }
    }
    let plan: { repo: string; commits: string[] }[] = [];
    try { plan = planWindows(histories, windowsPer, steps, seed); } catch (e) { results.push({ seed: 'history', steps: [{ step: 0, verdict: 'FAILED', error: `history: ${errLine(e)}` }] }); }
    const planned = Object.fromEntries(histories.map((h) => [h.name, plan.filter((p) => p.repo === h.name).length]));
    const short = Object.entries(planned).filter(([, n]) => n < windowsPer).map(([repo, n]) => `${repo} ${n} (${histories.find((h) => h.name === repo).commits.length} commits of history)`);
    const keys = new Set(plan.map((p) => logKey(p.repo, p.commits[0])));
    const outside = [...done].filter(([k]) => !keys.has(k)).map(([, v]) => v.window.name);
    if (outside.length) console.error(`${logFile}: ${outside.length} logged window(s) not in this run's plan, not reported: ${outside.join(', ')}`);
    const unevaluated = [...done].filter(([k, v]) => keys.has(k) && v.result.steps.some((s) => UNEVALUATED.has(s.verdict))).length;
    if (unevaluated) console.error(`${logFile}: ${unevaluated} logged window(s) with a step not evaluated, reused: --retry runs them again`);
    for (const p of plan) {
      const name = `${p.repo}@${p.commits[0].slice(0, 7)}+${p.commits.length - 1}`;
      let prior: ReturnType<typeof takeLogged>;
      try { prior = takeLogged(done, p, repos.find((x) => x.name === p.repo).sha); } catch (e) { results.push({ seed: name, steps: [{ step: 0, verdict: 'FAILED', error: `log: ${errLine(e)}` }] }); continue; }
      if (prior) { windows.push(prior.window); results.push(prior.result); console.error(`${name}: from ${logFile}`); continue; }
      if (budget != null && Date.now() - started > budget * 60_000) { notRun.push(name); continue; }
      let w: HistoryWindow;
      try {
        const r = repos.find((x) => x.name === p.repo);
        w = exportWindow(gits.get(p.repo), p.repo, r.sha, p.commits, tmp, SYNC_OUTPUT_DIRS);
      } catch (e) { results.push({ seed: name, steps: [{ step: 0, verdict: 'FAILED', error: `history: ${errLine(e)}` }] }); continue; }
      const { seedDir, ...logged } = w;
      windows.push(logged);
      console.error(`${w.name}: ${w.commits[0].slice(0, 7)}..${w.commits.at(-1).slice(0, 7)}, ${w.commits.length - 1} steps; ${w.dropped.length} commit(s) with no plain-file change dropped; ${w.leftOut.length} path(s) left out (links, submodules)`);
      let res: { seed: string; steps: StepResult[]; kept?: string };
      try { res = runSeed(subj, seedDir, { keep }); } catch (e) { res = { seed: w.name, steps: [{ step: 0, verdict: 'FAILED', error: errLine(e) }] }; }
      results.push(res);
      if (logFile && !logFailed) {
        try { appendLog(logFile, id, logged, { seed: res.seed, steps: res.steps }); } catch (e) { logFailed = true; console.error(`${logFile}: not written (${errLine(e)}); the run goes on, unlogged, and exits 2`); }
      }
    }
    for (const r of results) if (r.kept) console.error(`${r.seed}: kept ${r.kept}`);
    console.log(report(results, show));
    if (short.length) console.log(`fewer windows than --windows ${windowsPer}, as many distinct starts as the history holds: ${short.join(', ')}`);
    if (notRun.length) console.log(`${notRun.length} window(s) not run, past the ${budget}-minute budget: ${notRun.join(', ')}`);
    const history = windows.map((w) => ({ ...w, steps }));
    code = finish(results, jsonOut, { subject: subj.name, build, version: subj.version, adapterSha256: id.adapterSha256, seed, depth, windows: windowsPer, planned, budget, notRun, history });
    if ((notRun.length || logFailed) && code < 2) code = 2; // windows not run are steps not evaluated; a log not written cannot be resumed
  } finally {
    // process.exit would skip this: the seeds are removed first, then the exit
    if (!keep) sandbox.remove(tmp); else console.error(`seeds kept in ${tmp}`);
  }
  process.exit(code);
}
