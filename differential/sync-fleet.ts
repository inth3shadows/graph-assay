#!/usr/bin/env node
// Run the sync differential's history lanes (sync-history.ts) on several subjects at once, inside a memory
// budget (#289).
//
//   node differential/sync-fleet.ts [--subjects a,b] [--jobs N] [--mem 4g] [--heap 1024] [--reserve 4g]
//          [--out dir] <sync-history args: repo ... | dev, --steps, --lanes, --budget, ...>
//
// Before anything starts, the number of subjects that run at once is worked out from the memory there is:
// each job may use `containers` x --mem inside Docker (2 containers under --disturb concurrent, else 1) and
// a sync-history process of at most --heap MiB of old space, plus an estimated overhead, on the host; under
// --disturb, two more node processes (the driver and the supervisor) at the overhead estimate, uncapped: their
// heap cannot be capped through NODE_OPTIONS, which codegraph's adapter passes into its container. Jobs = the most that fit both in MemAvailable less --reserve and in what this process's cgroup
// still allows; none fitting is a refusal (exit 2) that prints the numbers.
//
// Every container a job starts gets --memory and --memory-swap at --mem, from a `docker` wrapper first on
// that job's PATH (dockerEnv() takes the client's PATH from the process), and no job starts unless `docker`
// resolves to its wrapper in that job's environment. lib/sandbox.ts is left alone: it is
// part of every adapter's hash (lib/provenance.ts ADAPTER_SHARED), frozen until #109 publishes. Each subject
// gets its own ORACLE_CACHE (<oracle cache>/fleet/<subject>), so no two jobs fetch into one bare repository.
// Docker's out-of-memory events are counted per subject, because a step the cap killed reads FAILED, never
// DRIFT, and a run whose steps the cap killed is under-provisioned, not clean.
//
// Stopping (SIGINT, SIGTERM, SIGHUP or SIGQUIT to the fleet, or the end of the run) does not rely on any signal
// reaching the right process. Three steps, each enough for what the others miss:
//   1. gate: the fleet writes a stop file, and from then on every job's wrapper refuses `docker run`, whoever
//      asks (an orphaned --disturb driver included), so no container starts after the stop;
//   2. tree: SIGTERM-style signal to every descendant of every job (collected before any is signalled, so none
//      is reparented out of reach first), then SIGKILL to what is left after STOP_GRACE_MS;
//   3. settle: once the jobs have ended, containers labelled with this run are removed until two listings in a
//      row are empty, so one still being created is caught; a run that cannot get there exits 2.
// Jobs stay in the fleet's process group, so a terminal's Ctrl-C or hangup and a `timeout` reach them directly.
// A job stopped by the fleet reads not clean whatever it exited with. Writes to a terminal that hung up fail
// with EIO: the fleet ignores output errors, so a hangup cannot crash it before the steps above. A fleet that
// dies without cleaning up (SIGKILL, a crash) is covered by a guardian: a process of its own group that the
// fleet tells each job's pid on a pipe. If the pipe closes before the fleet writes `done`, the guardian closes
// the gate, signals the jobs' trees, removes the run's containers, and kills what is left after the grace.
//
// <out>/<subject>.json, .jsonl (sync-history's --log; the same --out again resumes it, and with --retry also
// reruns the windows with a step not evaluated) and .log for each subject; <out>/fleet.json for the run.
// Exit 0 when every job exited 0, 1 when the worst was 1, else 2; 2 also when a container hit the cap or the
// out-of-memory count is unknown, since a tool can survive a killed child and still exit 0.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../lib/config.ts';
import { isMain } from '../lib/main.ts';
import { SYNC_SUBJECTS } from './sync-subjects.ts';

const HISTORY = fileURLToPath(new URL('./sync-history.ts', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const MIB = 2 ** 20;
const GIB = 2 ** 30;
/** A node process's memory beyond its old-space cap (code, young generation, buffers): an estimate. */
export const NODE_OVERHEAD = 256 * MIB;
/** The label every capped container carries: `<run id>/<subject>`. */
export const LABEL = 'graph-assay.fleet';
/** sync-history options the fleet sets for each job, which the caller may not pass. */
const OWNED = ['--subject', '--json', '--log', '--resume'];
/** The argument the wrapper answers with its label, so the fleet can see that `docker` resolves to it. */
export const PROBE = '--graph-assay-fleet-probe';
/** Under --disturb, the node processes each update adds besides sync-history: the driver and the supervisor. */
export const DISTURB_HELPERS = 2;
/** How long a stopped job gets before SIGKILL. */
export const STOP_GRACE_MS = 30_000;
/** The signals that stop the fleet. */
export const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;

/** `4g`, `512m`, `1.5g` or plain bytes, in bytes; NaN when it is not a size. */
export function parseSize(s: string): number {
  const m = /^(\d+(?:\.\d+)?)([kmg]?)$/i.exec(s.trim());
  if (!m) return NaN;
  const unit = { '': 1, k: 1024, m: MIB, g: GIB }[m[2].toLowerCase()];
  return Math.floor(Number(m[1]) * unit);
}

/** A size for people: GiB from 1 GiB up, else MiB. */
export const gib = (n: number) => (n >= GIB ? `${(n / GIB).toFixed(1)} GiB` : `${Math.round(n / MIB)} MiB`);

/** MemAvailable from /proc/meminfo text, in bytes; null when absent. */
export function memAvailable(meminfo: string): number | null {
  const m = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo);
  return m ? Number(m[1]) * 1024 : null;
}

/** The least memory any cgroup v2 ancestor of this process still allows (memory.max − memory.current), in
 * bytes; null when no ancestor sets a limit or cgroup v2 is not there. `root` is for tests. */
export function cgroupHeadroom(procCgroup: string, root = '/sys/fs/cgroup'): number | null {
  const line = procCgroup.split('\n').find((l) => l.startsWith('0::'));
  if (!line) return null;
  let rel = line.slice(3).trim();
  let least: number | null = null;
  for (;;) {
    const dir = path.join(root, rel);
    const read = (f: string) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').trim(); } catch { return null; } };
    const max = read('memory.max'); const cur = read('memory.current');
    if (max && max !== 'max' && cur && /^\d+$/.test(max) && /^\d+$/.test(cur)) {
      const free = Math.max(0, Number(max) - Number(cur));
      least = least == null ? free : Math.min(least, free);
    }
    if (rel === '/' || rel === '') break;
    rel = path.dirname(rel);
  }
  return least;
}

export type Budget = { available: number; daemon: number | null; headroom: number | null; reserve: number; mem: number; heap: number; containers: number; helpers: number; want: number };
export type Plan = { jobs: number; perJobDocker: number; perJobHost: number; why: string };

/** How many jobs fit. `available` is this host's free memory. When the containers run on this host (`daemon`
 * null), every job's Docker side (containers × mem) and host side (heap + overhead, plus overhead per helper)
 * share it, less the reserve. When they run in a VM or elsewhere (`daemon` = that machine's memory), the host
 * sides must fit in `available` and the Docker sides in `daemon`, each less the reserve. The host sides must
 * also fit in the cgroup's headroom. */
export function memoryPlan(b: Budget): Plan {
  const perJobDocker = b.containers * b.mem;
  const perJobHost = b.heap + NODE_OVERHEAD + b.helpers * NODE_OVERHEAD;
  const byHost = b.daemon == null ? Math.floor((b.available - b.reserve) / (perJobDocker + perJobHost))
    : Math.min(Math.floor((b.available - b.reserve) / perJobHost), Math.floor((b.daemon - b.reserve) / perJobDocker));
  const byCgroup = b.headroom == null ? Infinity : Math.floor(b.headroom / perJobHost);
  const jobs = Math.max(0, Math.min(b.want, byHost, byCgroup));
  const why = (b.daemon == null ? '' : `Docker's memory ${gib(b.daemon)} (another machine or a VM); `) + `free ${gib(b.available)} − reserve ${gib(b.reserve)} fits ${Math.max(0, byHost)} job(s) of ${gib(perJobDocker)} in Docker`
    + ` (${b.containers} × ${gib(b.mem)}) + ${gib(perJobHost)} on the host (${b.heap / MIB} MiB heap + ${NODE_OVERHEAD / MIB} MiB${b.helpers ? ` + ${b.helpers} helper(s) × ${NODE_OVERHEAD / MIB} MiB` : ''})`
    + (b.headroom == null ? '; no cgroup limit' : `; cgroup headroom ${gib(b.headroom)} fits ${Math.max(0, byCgroup)}`)
    + `; ${b.want} wanted`;
  return { jobs, perJobDocker, perJobHost, why };
}

/** The `docker` wrapper for one subject: `run` gets the memory cap (no swap) and the fleet label, and is refused
 * once `stopFile` exists; every other command goes through unchanged. Values are checked and written into the script, so nothing is read from
 * the environment when it runs. */
export function shimScript(realDocker: string, memBytes: number, label: string, stopFile: string): string {
  if (!path.isAbsolute(realDocker) || /['\n\r]/.test(realDocker)) throw new Error(`docker path not usable in a wrapper: ${JSON.stringify(realDocker)}`);
  if (!path.isAbsolute(stopFile) || /['\n\r]/.test(stopFile)) throw new Error(`stop file not usable in a wrapper: ${JSON.stringify(stopFile)}`);
  if (!Number.isSafeInteger(memBytes) || memBytes < 6 * MIB) throw new Error(`--mem must be at least 6m (Docker's minimum): ${memBytes}`);
  if (!/^[A-Za-z0-9._/-]+$/.test(label)) throw new Error(`label not usable in a wrapper: ${JSON.stringify(label)}`);
  return [
    '#!/bin/sh',
    `# graph-assay sync-fleet (#289): caps every container this job starts at ${memBytes} bytes, swap off`,
    `if [ "$1" = ${PROBE} ]; then echo '${label}'; exit 0; fi`,
    `if [ "$1" = run ] && [ -e '${stopFile}' ]; then echo 'graph-assay sync-fleet: stopped, no new container' >&2; exit 125; fi`,
    `if [ "$1" = run ]; then shift; exec '${realDocker}' run --memory ${memBytes} --memory-swap ${memBytes} --label '${LABEL}=${label}' "$@"; fi`,
    `exec '${realDocker}' "$@"`,
    '',
  ].join('\n');
}

/** The first executable `docker` on `pathVar`, as an absolute path (not resolved: a snap's `docker` link runs
 * `snap`, which picks the program by the name it was called by), skipping the directory `skip`. */
export function findDocker(pathVar: string, skip?: string): string | null {
  const real = (d: string) => { try { return fs.realpathSync(d); } catch { return path.resolve(d); } };
  for (const d of pathVar.split(path.delimiter).filter(Boolean)) {
    if (skip && real(d) === real(skip)) continue;
    const f = path.resolve(d, 'docker');
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* next */ }
  }
  return null;
}

export type JobSpec = { subjects: string[]; args: string[]; out: string; runId: string; mem: number; heapMiB: number; retry: boolean; realDocker: string; pathVar: string; cacheRoot: string };

/** One job per subject: its wrapper written under <out>/.bin/<run id>/<subject>, its sync-history command and
 * its environment. The wrappers stay after the run: deleting one while its job runs would put the real docker
 * first on that job's PATH, and every container after that would run uncapped. */
/** The file whose existence makes every wrapper of the run refuse `docker run`. */
export const stopFile = (out: string, runId: string) => path.join(out, '.bin', runId, 'STOP');

export function makeJobs(o: JobSpec): Job[] {
  return o.subjects.map((subject) => {
    const bin = path.join(o.out, '.bin', o.runId, subject);
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'docker'), shimScript(o.realDocker, o.mem, `${o.runId}/${subject}`, stopFile(o.out, o.runId)), { mode: 0o755 });
    const log = path.join(o.out, `${subject}.jsonl`);
    // --retry needs --resume, and --resume needs a log: a subject with no log yet starts fresh
    const again = fs.existsSync(log) ? ['--resume', ...(o.retry ? ['--retry'] : [])] : [];
    return {
      subject, log: path.join(o.out, `${subject}.log`),
      argv: [process.execPath, `--max-old-space-size=${o.heapMiB}`, HISTORY, '--subject', subject, 'default', ...o.args,
        '--json', path.join(o.out, `${subject}.json`), '--log', log, ...again],
      env: {
        ...process.env, PATH: `${bin}${path.delimiter}${o.pathVar}`, GRAPH_ASSAY_ISOLATION: 'docker',
        ORACLE_CACHE: path.join(o.cacheRoot, 'fleet', subject),
      },
    };
  });
}

/** Why `docker`, looked up as lib/sandbox.ts looks it up (by name, with the job's PATH), is not the job's
 * wrapper; null when it is. A wrapper that cannot run (an --out on a noexec mount) or a PATH entry split by a
 * delimiter in --out would otherwise let every container start uncapped, silently. */
export function wrapperProblem(job: Job): string | null {
  const label = new RegExp(`/${job.subject}$`);
  const r = spawnSync('docker', [PROBE], { env: { PATH: job.env.PATH }, encoding: 'utf8', timeout: 10_000 });
  const said = (r.stdout ?? '').trim();
  if (r.status === 0 && label.test(said)) return null;
  return `${job.subject}: \`docker\` does not resolve to the fleet's wrapper (${r.error?.message ?? (said || (r.stderr ?? '').trim().split('\n')[0] || `exit ${r.status}`)}); is --out on a noexec mount?`;
}

export type Job = { subject: string; argv: string[]; env: NodeJS.ProcessEnv; log: string };
export type JobResult = { subject: string; status: number | null; signal: string | null; minutes: number; error?: string; stopped?: true };

export type Queue = { done: Promise<JobResult[]>; stop: (signal: NodeJS.Signals) => void };

/** Every descendant of `root` (not root itself), deepest first, from a `ps -eo pid=,ppid=` listing. */
export function descendants(root: number, listing: string): number[] {
  const kids = new Map<number, number[]>();
  for (const line of listing.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  }
  const out: number[] = [];
  const walk = (p: number) => { for (const k of kids.get(p) ?? []) { if (k !== root && !out.includes(k)) { walk(k); out.push(k); } } };
  walk(root);
  return out;
}

/** Send `signal` to every descendant of each of `roots`, then to the roots: all are collected first, so a
 * child is not reparented out of reach by its parent dying before it is signalled. */
export function signalTrees(roots: number[], signal: NodeJS.Signals) {
  const ls = spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', timeout: 10_000 });
  const tree = roots.flatMap((r) => [...(ls.status === 0 ? descendants(r, ls.stdout) : []), r]);
  for (const pid of tree) { try { process.kill(pid, signal); } catch { /* gone */ } }
}

/** Run the jobs, at most `jobs` at once, in order; `done` resolves when all have ended. `stop` starts no more
 * jobs (each reads `not started`), sends `signal` to every process of the running ones and SIGKILL to what
 * is still running `graceMs` later; each reads `stopped`. `onStart` sees the running count, for the tests. */
export function runQueue(list: Job[], jobs: number, onStart?: (running: number, pid?: number) => void, graceMs = STOP_GRACE_MS): Queue {
  if (!(jobs >= 1)) throw new Error(`jobs must be at least 1: ${jobs}`);
  const results: JobResult[] = new Array(list.length);
  const live = new Map<ReturnType<typeof spawn>, number>(); // child -> index
  let next = 0; let running = 0; let stopped = false; let killer: NodeJS.Timeout | undefined;
  let launch: () => void;
  const done = new Promise<JobResult[]>((resolve) => {
    launch = () => {
      if (stopped) for (; next < list.length; next++) results[next] = { subject: list[next].subject, status: null, signal: null, minutes: 0, error: 'not started: the fleet was stopped' };
      if (next >= list.length && running === 0) { clearTimeout(killer); resolve(results); return; }
      while (running < jobs && next < list.length) {
        const i = next++; const j = list[i];
        const started = Date.now();
        let fd: number;
        try { fd = fs.openSync(j.log, 'a'); } catch (e) {
          results[i] = { subject: j.subject, status: null, signal: null, minutes: 0, error: `log: ${e.message}` };
          continue;
        }
        running++;
        const done = (status: number | null, signal: string | null, error?: string) => {
          if (results[i]) return;
          results[i] = { subject: j.subject, status, signal, minutes: (Date.now() - started) / 60_000, ...(error ? { error } : {}), ...(stopped ? { stopped: true as const } : {}) };
          try { fs.closeSync(fd); } catch { /* closed */ }
          running--; launch();
        };
        try {
          // in the fleet's own process group: a terminal's Ctrl-C or hangup reaches it as it reaches the fleet
          const child = spawn(j.argv[0], j.argv.slice(1), { env: j.env, stdio: ['ignore', fd, fd] });
          live.set(child, i);
          onStart?.(running, child.pid);
          child.on('error', (e) => { live.delete(child); done(null, null, e.message); });
          child.on('exit', (status, signal) => { live.delete(child); done(status, signal); });
        } catch (e) { done(null, null, e.message); }
      }
      if (next >= list.length && running === 0) { clearTimeout(killer); resolve(results); }
    };
    launch();
  });
  return {
    done,
    stop: (signal) => {
      stopped = true;
      signalTrees([...live.keys()].map((c) => c.pid), signal);
      killer ??= setTimeout(() => signalTrees([...live.keys()].map((c) => c.pid), 'SIGKILL'), graceMs);
      launch();
    },
  };
}

/** Docker out-of-memory events for one run, counted per subject. `alive` is false once the watch has stopped
 * by itself, when the counts are no longer complete. */
export function watchOoms(runId: string, docker = 'docker') {
  const counts = new Map<string, number>();
  let alive = true; let why = '';
  // In its own process group, so a Ctrl-C meant for the jobs does not end the count (the Docker CLI turns an
  // ignored SIGINT back on, so it cannot simply ignore one). Out of the fleet's group, nothing would end it if
  // the fleet died, so a shell holds the fleet's end of a pipe on fd 3 and ends `docker events` when it closes.
  const child = spawn('/bin/sh', ['-c', 'exec 3<&0; "$0" "$@" </dev/null & w=$!; (read _ <&3; kill $w 2>/dev/null) & r=$!; wait $w; s=$?; kill $r 2>/dev/null; exit $s',
    docker, 'events', '--filter', 'event=oom', '--filter', `label=${LABEL}`, '--format', `{{index .Actor.Attributes "${LABEL}"}}`],
  { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d; const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) {
      const [id, subject] = l.trim().split('/');
      if (id === runId && subject) counts.set(subject, (counts.get(subject) ?? 0) + 1);
    }
  });
  child.stderr.on('data', (d) => { why += d; });
  let stopping = false;
  child.on('error', (e) => { alive = false; why ||= e.message; });
  child.on('exit', (code) => { if (!stopping) { alive = false; why ||= `docker events exited ${code}`; } });
  return {
    counts, child,
    get alive() { return alive; }, get why() { return why.trim(); },
    stop() { stopping = true; try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } },
  };
}

/** spawnSync options for a process group of its own: Node honours `detached` here (verified: the child's pgid is
 * its pid), though its types leave it out. */
const OWN_GROUP = { detached: true } as {};

/** Remove every container still labelled with this run (one a stopped job left behind); how many, or why not. */
export function removeLeftovers(runId: string, docker = 'docker'): { removed: number; error?: string } {
  // in their own process group: a second Ctrl-C must not cut the removal short
  const ls = spawnSync(docker, ['ps', '-a', '--filter', `label=${LABEL}`, '--format', `{{.ID}} {{.Label "${LABEL}"}}`], { encoding: 'utf8', timeout: 30_000, ...OWN_GROUP });
  if (ls.status !== 0) return { removed: 0, error: `docker ps: ${(ls.stderr || ls.error?.message || '').trim()}` };
  const ids = ls.stdout.split('\n').map((l) => l.trim().split(' ')).filter(([id, label]) => id && label?.startsWith(`${runId}/`)).map(([id]) => id);
  if (!ids.length) return { removed: 0 };
  const rm = spawnSync(docker, ['rm', '-f', '--', ...ids], { encoding: 'utf8', timeout: 60_000, ...OWN_GROUP });
  if (rm.status === 0) return { removed: ids.length };
  // a stopped job's own `docker run --rm` may already be removing it, or have removed it: either way it is going
  const errors = (rm.stderr ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const going = /removal of container \S+ is already in progress|No such container/;
  if (!rm.error && errors.length && errors.every((l) => going.test(l))) return { removed: ids.length };
  return { removed: 0, error: `docker rm: ${(rm.stderr || rm.error?.message || '').trim()}` };
}

/** Remove this run's containers until two listings in a row find none (one still being created shows up on a
 * later listing), or `deadlineMs` passes. */
export async function settleLeftovers(runId: string, docker = 'docker', deadlineMs = 60_000, pauseMs = 1000) {
  const end = Date.now() + deadlineMs;
  let removed = 0; let empty = 0; let error: string | undefined;
  while (empty < 2) {
    const r = removeLeftovers(runId, docker);
    removed += r.removed; error = r.error;
    empty = r.removed === 0 && !r.error ? empty + 1 : 0;
    if (empty >= 2) break;
    if (Date.now() >= end) return { removed, error: error ?? `containers still listed after ${Math.round(deadlineMs / 1000)} s` };
    await new Promise((res) => setTimeout(res, pauseMs));
  }
  return { removed };
}

/** The guardian (`sync-fleet.ts --guard <run id> <out> <docker>`): reads `pid N` lines from `input` until
 * `done`; if `input` ends first, the fleet died without cleaning up, so it does the cleanup itself. */
export async function guard(runId: string, out: string, docker: string, input: NodeJS.ReadableStream, graceMs = STOP_GRACE_MS) {
  const pids: number[] = []; let done = false; let buf = '';
  await new Promise<void>((resolve) => {
    input.on('data', (d) => {
      buf += d; const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) { const m = /^pid (\d+)$/.exec(l.trim()); if (m) pids.push(Number(m[1])); else if (l.trim() === 'done') done = true; }
    });
    input.on('end', resolve); input.on('error', () => resolve()); input.on('close', resolve);
  });
  if (done) return { cleaned: false };
  try { fs.writeFileSync(stopFile(out, runId), ''); } catch { /* settle still removes what starts */ }
  signalTrees(pids, 'SIGTERM');
  const first = await settleLeftovers(runId, docker, graceMs);
  signalTrees(pids, 'SIGKILL');
  const second = await settleLeftovers(runId, docker);
  return { cleaned: true, removed: first.removed + second.removed, error: second.error };
}

/** Exit code for the run: 0 when every job exited 0, 1 when the worst was 1, else 2. A container that hit the
 * cap, or a count that is unknown (null), makes it 2: a tool that survives a killed child can still exit 0. So
 * does a job the fleet stopped, whatever it exited with, and a run whose containers could not all be removed. */
export const fleetExit = (rows: (JobResult & { oomKills: number | null })[], cleanedUp = true) =>
  !cleanedUp || rows.some((r) => r.oomKills !== 0 || r.stopped) ? 2
    : rows.every((r) => r.status === 0) ? 0 : rows.every((r) => r.status === 0 || r.status === 1) ? 1 : 2;

if (isMain(import.meta.url) && process.argv[2] === '--guard') {
  const [runId, out, docker] = process.argv.slice(3);
  // its own process group (detached): a Ctrl-C or hangup meant for the fleet must not end it
  for (const s of STOP_SIGNALS) process.on(s, () => {});
  await guard(runId, out, docker, process.stdin);
  process.exit(0);
} else if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k: string) => {
    const i = args.indexOf(k); if (i < 0) return null; const v = args[i + 1];
    if (v == null || v.startsWith('--')) { console.error(`${k} needs a value`); process.exit(2); }
    args.splice(i, 2); return v;
  };
  const flag = (k: string) => { const i = args.indexOf(k); if (i < 0) return false; args.splice(i, 1); return true; };
  const known = Object.keys(SYNC_SUBJECTS).sort();
  const subjects = (opt('--subjects') ?? known.join(',')).split(',');
  const jobsArg = opt('--jobs');
  const mem = parseSize(opt('--mem') ?? '4g');
  const heapMiB = Number(opt('--heap') ?? 1024);
  const reserve = parseSize(opt('--reserve') ?? '4g');
  const out = path.resolve(opt('--out') ?? path.join(config.oracleCache, 'fleet', 'runs', new Date().toISOString().replace(/[:.]/g, '-')));
  const retry = flag('--retry');
  const usage = `usage: node differential/sync-fleet.ts [--subjects ${known.join(',')}] [--jobs N] [--mem 4g] [--heap MiB] [--reserve 4g] [--out dir [--retry]] <sync-history args: repo ... | dev, --steps N, --lanes ..., --budget MIN, ...>`;
  const bad = (m: string) => { console.error(m); console.error(usage); process.exit(2); };
  if (!args.length) bad('no sync-history arguments (repositories, or dev)');
  const owned = args.filter((a) => OWNED.includes(a));
  if (owned.length) bad(`the fleet sets ${owned.join(', ')} for each subject`);
  const unknown = subjects.filter((s) => !known.includes(s));
  if (unknown.length || new Set(subjects).size !== subjects.length) bad(`--subjects: distinct names from ${known.join(', ')}${unknown.length ? ` (not ${unknown.join(', ')})` : ''}`);
  const jobsWanted = jobsArg == null ? subjects.length : Number(jobsArg);
  if (!Number.isInteger(jobsWanted) || jobsWanted < 1) bad('--jobs must be a whole number of at least 1');
  if (!(mem >= 6 * MIB)) bad('--mem must be a size of at least 6m, e.g. 4g');
  if (!Number.isInteger(heapMiB) || heapMiB < 64) bad('--heap must be a whole number of MiB, at least 64');
  if (!(reserve >= 0)) bad('--reserve must be a size, e.g. 4g');
  if (out.includes(path.delimiter)) bad(`--out may not contain '${path.delimiter}': the wrapper directory under it goes on PATH`);
  const di = args.indexOf('--disturb');
  const disturb = di >= 0 ? args[di + 1] : null;

  const info = spawnSync('docker', ['info', '--format', '{{.MemoryLimit}} {{.SwapLimit}} {{.MemTotal}}'], { encoding: 'utf8', timeout: 30_000 });
  if (info.status !== 0) { console.error(`docker info failed: ${(info.stderr || info.error?.message || '').trim()}`); process.exit(2); }
  const [memLimit, swapLimit, daemonTotal] = info.stdout.trim().split(/\s+/);
  if (memLimit !== 'true' || swapLimit !== 'true') { console.error(`this Docker cannot cap memory and swap (MemoryLimit ${memLimit}, SwapLimit ${swapLimit}): refusing, a cap is the point`); process.exit(2); }

  let meminfo = '';
  try { meminfo = fs.readFileSync('/proc/meminfo', 'utf8'); } catch { /* not Linux */ }
  let procCgroup = '';
  try { procCgroup = fs.readFileSync('/proc/self/cgroup', 'utf8'); } catch { /* not Linux */ }
  // On Linux the containers share this host's memory (a daemon reporting less, the smaller). Elsewhere (Docker
  // Desktop) they run in a VM: the jobs' own processes must fit this host and the containers the VM. Neither
  // reports usable free memory there (macOS's free count leaves out reclaimable pages; Docker gives the VM's
  // total), so both are totals: a known limit, and the plan says so.
  const total = Number(daemonTotal) > 0 ? Number(daemonTotal) : null;
  const linux = memAvailable(meminfo);
  const plan = memoryPlan({
    available: linux != null ? Math.min(linux, total ?? Infinity) : os.totalmem(), daemon: linux != null ? null : total ?? 0, headroom: cgroupHeadroom(procCgroup), reserve, mem, heap: heapMiB * MIB,
    containers: disturb === 'concurrent' ? 2 : 1, helpers: disturb ? DISTURB_HELPERS : 0, want: Math.min(jobsWanted, subjects.length),
  });
  console.error(`sync-fleet: ${plan.why} → ${plan.jobs} at once${linux == null ? ' (totals, not free memory: this system does not report free memory the fleet can use)' : ''}`);
  if (plan.jobs < 1) { console.error('sync-fleet: no job fits: lower --mem or --heap, or free memory'); process.exit(2); }

  const runId = randomBytes(6).toString('hex');
  const realDocker = findDocker(process.env.PATH ?? '');
  if (!realDocker) { console.error('no docker on PATH'); process.exit(2); }
  let list: Job[];
  try {
    fs.mkdirSync(out, { recursive: true });
    list = makeJobs({ subjects, args, out, runId, mem, heapMiB, retry, realDocker, pathVar: process.env.PATH ?? '', cacheRoot: config.oracleCache });
  } catch (e) { console.error(`sync-fleet: cannot set up ${out}: ${e.message}`); process.exit(2); }
  const problems = list.map(wrapperProblem).filter(Boolean);
  if (problems.length) { for (const m of problems) console.error(`sync-fleet: ${m}`); console.error('sync-fleet: refusing: containers would start uncapped'); process.exit(2); }

  // a terminal that hung up fails every write with EIO: that must not crash the fleet before it cleans up
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  const gate = stopFile(out, runId);
  const closeGate = () => { try { fs.writeFileSync(gate, ''); } catch { /* the settle step still removes what starts */ } };
  const ooms = watchOoms(runId, realDocker);
  process.once('exit', () => ooms.stop());
  const guardian = spawn(process.execPath, [SELF, '--guard', runId, out, realDocker], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
  guardian.stdin.on('error', () => {});
  guardian.unref();
  for (const j of list) console.error(`sync-fleet: ${j.subject} → ${j.log}`);
  const queue = runQueue(list, plan.jobs, (_, pid) => { if (pid) guardian.stdin.write(`pid ${pid}\n`); });
  for (const s of STOP_SIGNALS) process.on(s, () => { closeGate(); queue.stop(s); console.error(`sync-fleet: ${s}, stopping the jobs`); });
  const results = await queue.done;
  // whatever ended the jobs, nothing of this run may start a container now, and none may outlive it
  closeGate();
  const left = await settleLeftovers(runId, realDocker);
  guardian.stdin.end('done\n');
  ooms.stop();
  const watched = ooms.alive;
  const rows = results.map((r) => ({ ...r, oomKills: watched ? (ooms.counts.get(r.subject) ?? 0) : null }));
  const code = fleetExit(rows, !left.error);
  try {
    fs.writeFileSync(path.join(out, 'fleet.json'), `${JSON.stringify({ runId, args, subjects, retry, mem, heapMiB, reserve, plan, jobs: rows, leftovers: left, exit: code }, null, 1)}\n`);
  } catch (e) { console.error(`sync-fleet: fleet.json not written: ${e.message}`); process.exitCode = 2; }
  console.log(`sync-fleet ${runId}: ${plan.jobs} at once, containers capped at ${gib(mem)}`);
  for (const r of rows) {
    console.log(`  ${r.subject.padEnd(18)} exit ${r.status ?? r.signal ?? 'none'}${r.stopped ? ' (stopped)' : ''}  ${r.minutes.toFixed(1)} min  OOM kills ${r.oomKills ?? 'unknown'}${r.error ? `  (${r.error})` : ''}`);
  }
  if (left.removed) console.log(`  removed ${left.removed} container(s) a stopped job left running`);
  if (left.error) console.log(`  containers of this run may still be running (${left.error}): docker ps --filter label=${LABEL}`);
  if (!watched) console.log(`  OOM kills unknown: the docker events watch stopped (${ooms.why || 'no reason given'})`);
  if (rows.some((r) => r.oomKills)) console.log('  a container hit the cap, so the run is not clean: raise --mem and rerun with the same --out and --retry');
  console.log(`  ${out}`);
  process.exit(Math.max(code, Number(process.exitCode ?? 0)));
}
