#!/usr/bin/env node
// Sync differential, history lane (#235 step 7a): the sync differential on a real repository's history. A
// window of consecutive first-parent commits before a dev repository's pin is exported as a seed (s0 = the
// first commit's regular files, sK = the files commit K changed or added, with a DELETE list for those it
// removed) and run through the seed runner as it is: after each commit the tool updates its index, and the
// result is compared with two fresh indexes of that commit's tree.
//
// Usage: node differential/sync-history.ts [--subject <name>] <build | default> <repo ... | dev>
//          [--steps N] [--seed S] [--depth D] [--windows W] [--lanes forward,reverse,jumps,filewise]
//          [--disturb crash|concurrent] [--budget MIN] [--log file [--resume [--retry]]]
//          [--json out] [--show N] [--keep]
//   --steps  commits replayed after the first (default 10); --seed picks the windows (default 1);
//   --depth  first-parent commits fetched before the pin (default 200); --windows per repository (default 1),
//   interleaved across repositories; --lanes picks replay orders within each window (default forward;
//   filewise splits each commit into one change per step, at most 8);
//   --budget starts no lane after MIN minutes (those not run are listed, and
//   the run exits 2); --log appends one JSON line per finished window, synced to disk; --resume skips the
//   windows the log already holds (a log from another subject, build, version, hash, --steps, --depth or --disturb is refused);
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
import { assertDocker, checkRel, differentialHash, disturbanceCoverage, finish, fold, report, runSeed, UNEVALUATED, VERDICTS, type StepResult, type TruthCache } from './sync.ts';
import { isDisturbance, type Disturbance } from './sync-disturb.ts';
import { SYNC_OUTPUT_DIRS, SYNC_SUBJECTS, disturbRefusal } from './sync-subjects.ts';
import { config } from '../lib/config.ts';
import { adapterHash } from '../lib/provenance.ts';
import { subject as subjectOf, buildFor } from '../lib/subjects/index.ts';
import { needReader, stopIfNotStarted } from '../lib/reader.ts';
import * as sandbox from '../lib/sandbox.ts';
import { isMain } from '../lib/main.ts';

export const HISTORY_CACHE = path.join(config.oracleCache, 'sync-history');
export type Repo = { name: string; url: string; sha: string; split: string };
const LANES = ['forward', 'reverse', 'jumps', 'filewise'] as const;
type Lane = (typeof LANES)[number];
const isLane = (value: unknown): value is Lane => (LANES as readonly unknown[]).includes(value);
type PlannedWindow = { repo: string; commits: string[] };
/** `fileSeed` (filewise only) orders each commit's changes, so it is part of the window's identity. */
type PlannedLane = { name: string; repo: string; start: string; lane: Lane; order: string[]; fileSeed?: string };
/** `stepCommits` (filewise only): the commit whose changes each step applies, step 0 the first commit. */
export type HistoryWindow = PlannedLane & { pin: string; seedDir: string; commits: string[]; dropped: string[]; leftOut: string[]; stepCommits?: string[] };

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
export function planWindows(repos: { name: string; commits: string[] }[], windows: number, steps: number, seed: string): PlannedWindow[] {
  const out: PlannedWindow[] = [];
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

function jumpOrder(commits: string[], key: string): string[] {
  const positions = commits.map((_, i) => i);
  // For two or three commits, zero or one nonadjacent move is the maximum.
  const required = commits.length < 4 ? commits.length - 2 : commits.length - 1;
  for (let attempt = 0; attempt < 32; attempt++) {
    const order = [...positions];
    for (let i = order.length - 1; i > 0; i--) {
      const j = createHash('sha256').update(`${key}\0${attempt}\0${i}`).digest().readUInt32BE(0) % (i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
    if (order.filter((p, i) => i > 0 && Math.abs(p - order[i - 1]) > 1).length >= required) return order.map((i) => commits[i]);
  }
  // Odd positions then even positions put at least two between indices, including the wrap for length >= 4.
  const order = [...commits.filter((_, i) => i % 2), ...commits.filter((_, i) => !(i % 2))];
  return createHash('sha256').update(key).digest()[0] % 2 ? order.reverse() : order;
}

/** Replay the same commits in each requested order, keeping the forward start as the window's identity. */
export function planLanes({ repo, commits }: PlannedWindow, lanes: readonly Lane[], seed: string): PlannedLane[] {
  const start = commits[0];
  const name = `${repo}@${start.slice(0, 7)}+${commits.length - 1}`;
  return lanes.map((lane) => ({
    repo, start, lane, name: lane === 'forward' ? name : `${name}.${lane}`,
    order: lane === 'jumps' ? jumpOrder(commits, `${seed}\0${repo}\0${start}`) : lane === 'reverse' ? [...commits].reverse() : [...commits],
    ...(lane === 'filewise' ? { fileSeed: seed } : {}),
  }));
}

/** What makes two runs' windows comparable: a log line from a run that differs in any of these is refused. */
export type RunIdentity = { subject: string; build: string; version: string | null; adapterSha256: string; differentialSha256: string; steps: number; depth: number; disturb: Disturbance | null };
const noVersion = (id: RunIdentity) => { if (id.version == null) throw new Error(`${id.build} reports no version, so a log cannot tell its runs from another build's`); };
type LogWindow = Omit<HistoryWindow, 'seedDir' | 'pin'> & { pin?: string };
type LogResult = { seed: string; steps: StepResult[] };
type LaneResult = LogResult & { kept?: string; lane?: Lane };
/** Another seed can pick the same window but generate a distinct jump or filewise order. Keep a log entry for each order. */
const logKey = ({ repo, start, lane, order, fileSeed }: PlannedLane) => JSON.stringify(fileSeed == null ? [repo, start, lane, order] : [repo, start, lane, order, fileSeed]);
/** The logged window for a planned one, or null. One logged under another pin is from another history: refused. */
export function takeLogged(done: ReturnType<typeof readLog>, p: PlannedLane, pin: string) {
  const prior = done.get(logKey(p));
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
    const w = e.window;
    if (typeof w?.name !== 'string' || typeof w.repo !== 'string' || typeof w.start !== 'string' || !isLane(w.lane)
      || !Array.isArray(w.order) || !w.order.includes(w.start) || w.order.some((c) => typeof c !== 'string')
      || typeof w.commits?.[0] !== 'string' || !Array.isArray(e.result?.steps)
      || (w.lane === 'filewise' ? typeof w.fileSeed !== 'string' : w.fileSeed !== undefined)) {
      throw new Error(`${file} line ${i + 1}: invalid window name, repository, start, lane, order, file seed, commits or steps`);
    }
    const bad = e.result.steps.findIndex((s) => !(s && typeof s === 'object' && (VERDICTS as readonly string[]).includes(s.verdict)));
    if (bad >= 0) throw new Error(`${file} line ${i + 1}: a step with no known verdict (step ${bad + 1}: ${JSON.stringify(e.result.steps[bad])})`);
    const key = logKey(w);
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

/** Filewise steps: one commit's changes (a file written or deleted) in a seeded order, at most FILE_STEPS groups.
 * A deletion that clashes with a write goes first, so no step builds a tree that puts a file under a file or holds
 * two names a case-insensitive filesystem merges. A clash is a path or directory of one that folds equal to one of
 * the other's but is spelled differently, or one path under the other. */
const FILE_STEPS = 8;
function fileGroups(changed: [string, Entry][], deleted: string[], key: string) {
  const prefixes = (p: string) => p.split('/').map((_, i, a) => a.slice(0, i + 1).join('/'));
  // every written path and directory above it, folded once: linear in the changes, not writes x deletions
  const written = new Map<string, { raw: string; file: boolean }>();
  for (const [w] of changed) prefixes(w).forEach((q, i, a) => written.set(fold(q), { raw: q, file: i === a.length - 1 }));
  const clash = (d: string) => prefixes(d).some((q, i, a) => { const e = written.get(fold(q)); return !!e && (e.raw !== q || e.file || i === a.length - 1); });
  const rank = (p: string) => createHash('sha256').update(`${key}\0${p}`).digest('hex');
  type Change = { path: string; write?: [string, Entry]; first: boolean };
  const changes: Change[] = [
    ...changed.map(([p, e]): Change => ({ path: p, write: [p, e], first: false })),
    ...deleted.map((p): Change => ({ path: p, first: clash(p) })),
  ].map((ch) => ({ ch, r: rank(`${ch.write ? 'w' : 'd'}\0${ch.path}`) }))
    .sort((x, y) => Number(y.ch.first) - Number(x.ch.first) || (x.r < y.r ? -1 : x.r > y.r ? 1 : 0)).map((x) => x.ch);
  const n = Math.min(FILE_STEPS, changes.length);
  return Array.from({ length: n }, (_, g) => {
    const part = changes.slice(Math.floor((g * changes.length) / n), Math.floor(((g + 1) * changes.length) / n));
    return { changed: part.flatMap((ch) => (ch.write ? [ch.write] : [])), deleted: part.filter((ch) => !ch.write).map((ch) => ch.path) };
  });
}

/** Export the lane's commits in replay order from `git` as a seed in `outDir/<name>`. A commit that changes no plain file
 * is dropped; a path the seed format cannot hold throws. */
export function exportWindow(git: string, lane: PlannedLane, pin: string, outDir: string, outputDirs: string[] = SYNC_OUTPUT_DIRS): HistoryWindow {
  const { name, order } = lane;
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
  let prev = tree(order[0]);
  write(path.join(seedDir, 's0'), [...prev]);
  const kept = [order[0]]; const dropped: string[] = []; const stepCommits = [order[0]];
  for (const c of order.slice(1)) {
    const cur = tree(c);
    const changed = [...cur].filter(([p, e]) => prev.get(p)?.blob !== e.blob || prev.get(p)?.mode !== e.mode);
    const deleted = [...prev.keys()].filter((p) => !cur.has(p));
    if (!changed.length && !deleted.length) { dropped.push(c); continue; }
    const groups = lane.fileSeed == null ? [{ changed, deleted }] : fileGroups(changed, deleted, `${lane.fileSeed}\0${lane.repo}\0${lane.start}\0${c}`);
    for (const g of groups) {
      const dir = path.join(seedDir, `s${stepCommits.length}`);
      fs.mkdirSync(dir);
      write(dir, g.changed);
      if (g.deleted.length) fs.writeFileSync(path.join(dir, 'DELETE'), `${g.deleted.join('\n')}\n`);
      stepCommits.push(c);
    }
    kept.push(c); prev = cur;
  }
  if (kept.length < 2) throw new Error(`${name}: no commit after the first changes a plain file`);
  return { ...lane, pin, seedDir, commits: kept, dropped, leftOut: [...leftOut].sort(), ...(lane.fileSeed == null ? {} : { stepCommits }) };
}

/** Count replay steps separately from diagnostics and work deferred by the budget. */
export function laneCoverage(lane: Lane, results: readonly Pick<LaneResult, 'lane' | 'steps'>[], deferred: readonly Pick<PlannedLane, 'lane'>[]) {
  const replays = results.filter((r) => r.lane === lane);
  const steps = replays.flatMap((r) => r.steps).filter((s) => s.step > 0);
  return {
    evaluated: steps.filter((s) => !UNEVALUATED.has(s.verdict)).length,
    steps: steps.length,
    deferred: deferred.filter((p) => p.lane === lane).length,
    failedBeforeReplay: replays.filter((r) => r.steps.some((s) => s.step === 0 && s.verdict === 'FAILED')).length,
  };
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
  const disturbArg = opt('--disturb');
  const disturb = isDisturbance(disturbArg) ? disturbArg : null;
  if (disturbArg !== null && !disturb) { console.error('--disturb expects crash or concurrent'); process.exit(2); }
  const subjectName = opt('--subject') ?? 'codegraph';
  const show = Number(opt('--show') ?? 5);
  const steps = Number(opt('--steps') ?? 10);
  const depth = Number(opt('--depth') ?? 200);
  const seed = opt('--seed') ?? '1';
  const windowsPer = Number(opt('--windows') ?? 1);
  const lanes = (opt('--lanes') ?? 'forward').split(',');
  if (!lanes.every(isLane) || new Set(lanes).size !== lanes.length) {
    console.error(`--lanes expects a comma-separated list of distinct lanes (${LANES.join(', ')})`);
    process.exit(2);
  }
  const budgetArg = opt('--budget');
  const budget = budgetArg == null ? null : Number(budgetArg);
  const logFile = opt('--log');
  const resume = flag('--resume');
  const retry = flag('--retry');
  const keep = flag('--keep');
  const [buildArg, ...repoArgs] = args;
  const usage = `usage: node differential/sync-history.ts [--subject ${Object.keys(SYNC_SUBJECTS).sort().join(' | ')}] <build | default> <repo ... | dev> [--steps N] [--seed S] [--depth D] [--windows W] [--lanes forward,reverse,jumps,filewise] [--disturb crash|concurrent] [--budget MIN] [--log file [--resume [--retry]]] [--json out] [--show N] [--keep]`;
  const count = (n: number) => Number.isInteger(n) && n >= 1;
  if (!buildArg || !repoArgs.length || !Number.isInteger(show) || show < 0 || !count(steps) || !count(depth) || depth < 2 || !count(windowsPer)
    || (budget != null && !(budget > 0)) || (resume && !logFile) || (retry && !resume)) { console.error(usage); process.exit(2); }
  if (logFile && !resume && fs.existsSync(logFile)) { console.error(`${logFile} exists: --resume to go on with it, or remove it`); process.exit(2); }
  const make = Object.hasOwn(SYNC_SUBJECTS, subjectName) ? SYNC_SUBJECTS[subjectName].make : null;
  if (!make) { console.error(`unknown subject ${subjectName} (${Object.keys(SYNC_SUBJECTS).sort().join(', ')})`); process.exit(2); }
  const refused = disturbRefusal(subjectName, disturb); if (refused) { console.error(refused); process.exit(2); }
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
  try { assertDocker(); } catch (e) { console.error(e.message); process.exit(2); }
  needReader(subjectOf(subjectName));
  const subj = make(build);
  const id: RunIdentity = { subject: subj.name, build: path.resolve(build), version: subj.version, adapterSha256: adapterHash(subj.name), differentialSha256: differentialHash(), steps, depth, disturb };
  let done: ReturnType<typeof readLog>;
  try { done = logFile ? readLog(logFile, id, retry) : new Map(); } catch (e) { console.error(e.message); process.exit(2); }
  const started = Date.now();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-history-'));
  const windows: LogWindow[] = [];
  const results: LaneResult[] = [];
  const deferred: PlannedLane[] = [];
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
    let plan: PlannedWindow[] = [];
    try { plan = planWindows(histories, windowsPer, steps, seed); } catch (e) { results.push({ seed: 'history', steps: [{ step: 0, verdict: 'FAILED', error: `history: ${errLine(e)}` }] }); }
    const planned = Object.fromEntries(histories.map((h) => [h.name, plan.filter((p) => p.repo === h.name).length]));
    const short = Object.entries(planned).filter(([, n]) => n < windowsPer).map(([repo, n]) => `${repo} ${n} (${histories.find((h) => h.name === repo).commits.length} commits of history)`);
    const groups = plan.map((p) => planLanes(p, lanes, seed));
    const keys = new Set(groups.flat().map(logKey));
    const outside = [...done].filter(([k]) => !keys.has(k)).map(([, v]) => v.window.name);
    if (outside.length) console.error(`${logFile}: ${outside.length} logged window(s) not in this run's plan, not reported: ${outside.join(', ')}`);
    const unevaluated = [...done].filter(([k, v]) => keys.has(k) && v.result.steps.some((s) => UNEVALUATED.has(s.verdict))).length;
    if (unevaluated) console.error(`${logFile}: ${unevaluated} logged window(s) with a step not evaluated, reused: --retry runs them again`);
    const runLane = (p: PlannedLane, truths: TruthCache) => {
      const { name, lane } = p;
      const pin = repos.find((x) => x.name === p.repo).sha;
      let prior: ReturnType<typeof takeLogged>;
      try { prior = takeLogged(done, p, pin); } catch (e) { results.push({ seed: name, lane, steps: [{ step: 0, verdict: 'FAILED', error: `log: ${errLine(e)}` }] }); return; }
      if (prior) { windows.push(prior.window); results.push({ ...prior.result, lane }); console.error(`${name}: from ${logFile}`); return; }
      if (budget != null && Date.now() - started > budget * 60_000) { deferred.push(p); return; }
      let w: HistoryWindow;
      try {
        w = exportWindow(gits.get(p.repo), p, pin, tmp);
      } catch (e) { results.push({ seed: name, lane, steps: [{ step: 0, verdict: 'FAILED', error: `history: ${errLine(e)}` }] }); return; }
      const { seedDir, ...logged } = w;
      windows.push(logged);
      console.error(`${w.name}: ${w.commits[0].slice(0, 7)}..${w.commits.at(-1).slice(0, 7)}, ${(w.stepCommits ?? w.commits).length - 1} steps; ${w.dropped.length} commit(s) with no plain-file change dropped; ${w.leftOut.length} path(s) left out (links, submodules)`);
      let res: { seed: string; steps: StepResult[]; kept?: string };
      try { res = runSeed(subj, seedDir, { keep, truths, disturb: disturb ? { mode: disturb, build } : undefined }); } catch (e) { stopIfNotStarted(e, () => { if (!keep) sandbox.remove(tmp); }); res = { seed: w.name, steps: [{ step: 0, verdict: 'FAILED', error: errLine(e) }] }; }
      results.push({ ...res, lane });
      if (logFile && !logFailed) {
        try { appendLog(logFile, id, logged, { seed: res.seed, steps: res.steps }); } catch (e) { logFailed = true; console.error(`${logFile}: not written (${errLine(e)}); the run goes on, unlogged, and exits 2`); }
      }
    };
    for (const group of groups) {
      const truths: TruthCache = new Map();
      for (const p of group) runLane(p, truths);
    }
    for (const r of results) if (r.kept) console.error(`${r.seed}: kept ${r.kept}`);
    console.log(report(results, show, disturb));
    const coverage = Object.fromEntries(lanes.map((lane) => {
      const totals = laneCoverage(lane, results, deferred);
      console.log(`${lane}: ${totals.evaluated}/${totals.steps} steps evaluated, ${totals.deferred} window(s) deferred, ${totals.failedBeforeReplay} window(s) failed before replay`);
      return [lane, totals];
    }));
    const notRun = deferred.map((p) => p.name);
    if (short.length) console.log(`fewer windows than --windows ${windowsPer}, as many distinct starts as the history holds: ${short.join(', ')}`);
    if (notRun.length) console.log(`${notRun.length} window(s) not run, past the ${budget}-minute budget: ${notRun.join(', ')}`);
    const history = windows.map((w) => ({ ...w, steps }));
    code = finish(results, jsonOut, { subject: subj.name, build, version: subj.version, adapterSha256: id.adapterSha256, seed, depth, windows: windowsPer, planned, lanes, coverage, budget, notRun, history,
      ...(disturb ? { disturb, disturbanceCoverage: disturbanceCoverage(results.flatMap((r) => r.steps), disturb) } : {}) });
    if ((notRun.length || logFailed) && code < 2) code = 2; // windows not run are steps not evaluated; a log not written cannot be resumed
  } finally {
    // process.exit would skip this: the seeds are removed first, then the exit
    if (!keep) sandbox.remove(tmp); else console.error(`seeds kept in ${tmp}`);
  }
  process.exit(code);
}
