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
// Stopping (SIGINT, SIGTERM, SIGHUP or SIGQUIT to the fleet, or the end of the run):
//   1. gate: once the run's stop file exists, every job's wrapper refuses `docker run`, whoever asks (an orphaned
//      --disturb driver included), so no container starts after a stop;
//   2. stop set: on a signal, every process of every job (descendants first, collected before any is signalled)
//      is recorded with its start time and sent SIGTERM, once, whatever signal the fleet got (a terminal's Ctrl-C
//      has already reached the jobs, and a second signal would end a --disturb supervisor's own cleanup); what a
//      job or a process of the set starts meanwhile joins it unsignalled, so that cleanup can run; after
//      STOP_GRACE_MS, SIGKILL goes to those still running as the same process (same pid and start time,
//      read with TZ=UTC), so a pid reused by an unrelated process is never hit, and to the jobs the fleet has not
//      reaped. Pid 1 and below, the fleet and its ancestors are never signalled. Without `ps`, only the jobs the
//      fleet started and has not reaped are signalled (their pids cannot have been reused);
//   3. settle: once the jobs have ended, the run's containers are removed until two listings in a row are empty
//      and no container of the run was created for QUIET_MS, counted from the later of the last `create` event
//      and the gate closing; a run that cannot get there in 60 s exits 2.
// Jobs stay in the fleet's process group, so a terminal's Ctrl-C or hangup and a `timeout` reach them directly.
// A job stopped by the fleet reads not clean whatever it exited with. Writes to a terminal that hung up fail
// with EIO: the fleet ignores output errors, so a hangup cannot crash it before the steps above.
//
// A fleet killed outright (SIGKILL) cleans nothing up, a known limit: its jobs run on to their end, every container
// still capped. A fleet refuses to start while a sync-history runs with the history cache one of its jobs would use
// (ORACLE_CACHE <oracle cache>/fleet/<subject>, whatever its --out), so it never runs beside them.
//
// <out>/<subject>.json, .jsonl (sync-history's --log; the same --out again resumes it) and .log for each subject;
// <out>/fleet.json for the run. A resume reuses the logged windows with a step not evaluated (FAILED, INCONCLUSIVE),
// as a stop or a kill leaves them, unless --retry is given: the summary names each subject that reused one, so a
// stop's windows are rerun on purpose and a tool's own failures are never retried silently.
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
import { SYNC_SUBJECTS, disturbRefusal } from './sync-subjects.ts';

const HISTORY = fileURLToPath(new URL('./sync-history.ts', import.meta.url));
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
/** What sync-history writes when a resume reused windows with a step not evaluated. */
export const REUSED = /logged window\(s\) with a step not evaluated, reused: --retry runs them again/;
/** How long a stopped job gets before SIGKILL. */
export const STOP_GRACE_MS = 30_000;
/** The signals that stop the fleet. */
export const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;
/** How long no container of the run may have been created before the settle step may end. */
export const QUIET_MS = 5_000;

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
 * once `stopFile` exists; every other command goes through unchanged. Values are checked and written into the
 * script, so nothing is read from the environment when it runs. */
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

export type JobSpec = { subjects: string[]; args: string[]; out: string; runId: string; mem: number; heapMiB: number; realDocker: string; pathVar: string; cacheRoot: string; retry?: boolean };

/** The file whose existence makes every wrapper of the run refuse `docker run`. */
export const stopFile = (out: string, runId: string) => path.join(out, '.bin', runId, 'STOP');

/** One job per subject: its wrapper written under <out>/.bin/<run id>/<subject>, its sync-history command and
 * its environment. The wrappers stay after the run: deleting one while its job runs would put the real docker
 * first on that job's PATH, and every container after that would run uncapped. */
export function makeJobs(o: JobSpec): Job[] {
  return o.subjects.map((subject) => {
    const bin = path.join(o.out, '.bin', o.runId, subject);
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'docker'), shimScript(o.realDocker, o.mem, `${o.runId}/${subject}`, stopFile(o.out, o.runId)), { mode: 0o755 });
    const log = path.join(o.out, `${subject}.jsonl`);
    // over a log, resume it; with --retry, also rerun its windows with a step not evaluated. --retry needs
    // --resume, and --resume a log.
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

export type Queue = { done: Promise<JobResult[]>; stop: () => void; pids: () => number[] };

export type ProcTable = Map<number, { ppid: number; start: string }>;
export type Proc = { pid: number; start: string };

/** pid, parent and start time of each process, from a `ps -eo pid=,ppid=,lstart=` listing. */
export function parseTable(listing: string): ProcTable {
  const t: ProcTable = new Map();
  for (const line of listing.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) t.set(Number(m[1]), { ppid: Number(m[2]), start: m[3] });
  }
  return t;
}

/** This machine's process table; null when `ps` fails. */
export function processTable(): ProcTable | null {
  // lstart is local time: one zone and one locale, whatever this process's environment says
  const ls = spawnSync('ps', ['-eo', 'pid=,ppid=,lstart='], { encoding: 'utf8', timeout: 10_000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
  return ls.status === 0 ? parseTable(ls.stdout) : null;
}

/** Every descendant of `root` (not root itself), deepest first. */
export function descendants(root: number, table: ProcTable): number[] {
  const kids = new Map<number, number[]>();
  for (const [pid, { ppid }] of table) kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  const out: number[] = [];
  const walk = (p: number) => { for (const k of kids.get(p) ?? []) { if (k !== root && !out.includes(k)) { walk(k); out.push(k); } } };
  walk(root);
  return out;
}

/** Pids a stop may never signal: 1 and below, `self` and every ancestor of `self`. */
export function protectedPids(table: ProcTable, self = process.pid): Set<number> {
  const keep = new Set<number>([0, 1, self]);
  for (let p = table.get(self)?.ppid; p != null && p > 1 && !keep.has(p); p = table.get(p)?.ppid) keep.add(p);
  return keep;
}

/** Each root's processes (descendants first, then the root) as they are in `table`, without protected pids; a
 * protected root (pid 1, the fleet, an ancestor) adds nothing. */
export function stopSet(roots: number[], table: ProcTable, self = process.pid): Proc[] {
  const keep = protectedPids(table, self);
  const out: Proc[] = [];
  for (const r of roots) {
    // a protected root is never walked: pid 1's descendants are every process on the machine
    if (r <= 1 || keep.has(r)) continue;
    for (const pid of [...descendants(r, table), r]) {
    const e = table.get(pid);
      if (e && pid > 1 && !keep.has(pid) && !out.some((x) => x.pid === pid)) out.push({ pid, start: e.start });
    }
  }
  return out;
}

/** Those of `set` still running as the same process: same pid and same start time. */
export const survivors = (set: Proc[], table: ProcTable) => set.filter((p) => table.get(p.pid)?.start === p.start);

const send = (procs: Proc[], signal: NodeJS.Signals) => { for (const p of procs) { if (p.pid > 1) { try { process.kill(p.pid, signal); } catch { /* gone */ } } } };
const sendPids = (pids: number[], signal: NodeJS.Signals) => send(pids.map((pid) => ({ pid, start: '' })), signal);

/** Send SIGTERM once to every process of each job `live()` returns (the jobs the fleet started and has not
 * reaped), keep adding, unsignalled, what a job or a process of the set starts (a supervisor's cleanup), and after
 * `graceMs` send SIGKILL to the set's survivors (same pid and start time) and to the jobs still live; resolves when
 * none is left. Without a process table, only `live()` is signalled: an unreaped child's pid cannot belong to
 * anything else. */
export async function stopTrees(live: () => number[], graceMs = STOP_GRACE_MS, pollMs = 250, self = process.pid): Promise<{ killed: number; error?: string }> {
  const end = Date.now() + graceMs;
  const set: Proc[] = [];
  let error: string | undefined;
  const add = (table: ProcTable, roots: number[]) => {
    const fresh = stopSet(roots, table, self).filter((p) => !set.some((x) => x.pid === p.pid && x.start === p.start));
    set.push(...fresh); return fresh;
  };
  const first = processTable();
  if (first) send(add(first, live()), 'SIGTERM');
  else { error = 'ps failed: only the jobs themselves were signalled'; sendPids(live(), 'SIGTERM'); }
  for (;;) {
    await new Promise((r) => setTimeout(r, pollMs));
    const past = Date.now() >= end;
    const now = processTable();
    if (!now) {
      error ??= 'ps failed during the stop: only the jobs themselves were killed';
      if (!past) continue;
      const own = live(); sendPids(own, 'SIGKILL');
      return { killed: own.length, error };
    }
    // what a job, or any process of the set, starts meanwhile joins the set unsignalled: it is a stopped
    // process's cleanup, and the gate keeps it from starting a container; SIGKILL at the grace if still there
    add(now, [...live(), ...survivors(set, now).map((p) => p.pid)]);
    const left = survivors(set, now);
    if (!left.length && !live().length) return { killed: 0, ...(error ? { error } : {}) };
    if (past) {
      const own = live().filter((pid) => !left.some((p) => p.pid === pid));
      send(left, 'SIGKILL'); sendPids(own, 'SIGKILL');
      return { killed: left.length + own.length, ...(error ? { error } : {}) };
    }
  }
}

/** The script a `node [node options] <script> ...` command line runs; null for any other command. */
export function nodeScript(words: string[]): string | null {
  if (!/(^|\/)node(js)?$/.test(words[0] ?? '')) return null;
  return words.slice(1).find((w) => !w.startsWith('-')) ?? null;
}

/** A process's ORACLE_CACHE: its value, null when the process has none, undefined when its environment cannot be
 * read (not Linux, or not this user's). */
export function envCache(pid: number): string | null | undefined {
  let env: string;
  try { env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8'); } catch { return undefined; }
  const v = env.split('\0').find((e) => e.startsWith('ORACLE_CACHE='));
  return v == null ? null : v.slice('ORACLE_CACHE='.length);
}

/** The processes (`pid command`) of a `ps -eo pid=,args=` listing that run sync-history with the history cache a
 * job of this run would use (`<cacheRoot>/fleet/<subject>`): a fleet killed outright leaves its jobs running, and
 * that cache is the same whatever --out a run has. Where a process's environment cannot be read, a fleet job's own
 * command (`--subject <s>` and `--log <dir>/<s>.jsonl`) counts instead. */
export function busyWith(subjects: string[], listing: string, cacheRoot: string, cacheOf: (pid: number) => string | null | undefined = envCache): string[] {
  const caches = new Map(subjects.map((s) => [path.resolve(cacheRoot, 'fleet', s), s]));
  return listing.split('\n').map((l) => l.trim()).filter((l) => {
    const [pid, ...words] = l.split(/\s+/);
    if (!/(^|\/)sync-history\.ts$/.test(nodeScript(words) ?? '')) return false;
    const cache = cacheOf(Number(pid));
    if (cache !== undefined) return cache != null && caches.has(path.resolve(cache));
    const s = words[words.indexOf('--subject') + 1];
    const log = words[words.indexOf('--log') + 1];
    return words.includes('--subject') && subjects.includes(s) && words.includes('--log') && path.basename(log ?? '') === `${s}.jsonl`;
  });
}

/** Whether the part of a job's output log from byte `from` says sync-history reused windows with a step not
 * evaluated. */
export function reusedUnevaluated(log: string, from: number): boolean {
  let text = '';
  try { const fd = fs.openSync(log, 'r'); try { const n = Math.max(0, fs.fstatSync(fd).size - from); const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, from); text = b.toString('utf8'); } finally { fs.closeSync(fd); } } catch { return false; }
  return REUSED.test(text);
}

/** Run the jobs, at most `jobs` at once, in order; `done` resolves when all have ended. `stop` starts no more
 * jobs (each reads `not started`) and marks the running ones `stopped`; the caller signals them (stopTrees,
 * with `pids`). `onStart` sees the running count, for the tests. */
export function runQueue(list: Job[], jobs: number, onStart?: (running: number) => void): Queue {
  if (!(jobs >= 1)) throw new Error(`jobs must be at least 1: ${jobs}`);
  const results: JobResult[] = new Array(list.length);
  const live = new Set<ReturnType<typeof spawn>>();
  let next = 0; let running = 0; let stopped = false;
  let launch: () => void;
  const done = new Promise<JobResult[]>((resolve) => {
    launch = () => {
      if (stopped) for (; next < list.length; next++) results[next] = { subject: list[next].subject, status: null, signal: null, minutes: 0, error: 'not started: the fleet was stopped' };
      if (next >= list.length && running === 0) { resolve(results); return; }
      while (running < jobs && next < list.length) {
        const i = next++; const j = list[i];
        const started = Date.now();
        let fd: number;
        try { fd = fs.openSync(j.log, 'a'); } catch (e) {
          results[i] = { subject: j.subject, status: null, signal: null, minutes: 0, error: `log: ${e.message}` };
          continue;
        }
        running++; onStart?.(running);
        const done = (status: number | null, signal: string | null, error?: string) => {
          if (results[i]) return;
          results[i] = { subject: j.subject, status, signal, minutes: (Date.now() - started) / 60_000, ...(error ? { error } : {}), ...(stopped ? { stopped: true as const } : {}) };
          try { fs.closeSync(fd); } catch { /* closed */ }
          running--; launch();
        };
        try {
          // in the fleet's own process group: a terminal's Ctrl-C or hangup reaches it as it reaches the fleet
          const child = spawn(j.argv[0], j.argv.slice(1), { env: j.env, stdio: ['ignore', fd, fd] });
          live.add(child);
          child.on('error', (e) => { live.delete(child); done(null, null, e.message); });
          child.on('exit', (status, signal) => { live.delete(child); done(status, signal); });
        } catch (e) { done(null, null, e.message); }
      }
      if (next >= list.length && running === 0) resolve(results);
    };
    launch();
  });
  return { done, stop: () => { stopped = true; launch(); }, pids: () => [...live].map((c) => c.pid).filter((p): p is number => p != null) };
}

/** Docker out-of-memory events for one run, counted per subject, and the time of the last `create` of one of the
 * run's containers (0 for none). `alive` is false once the watch has stopped by itself, when the counts are no
 * longer complete. `why` is then what docker said, or how the watch ended while docker has said nothing: its message can
 * arrive after the exit (#329). */
export function watchOoms(runId: string, docker = 'docker') {
  const counts = new Map<string, number>();
  let alive = true; let said = ''; let ended = ''; let lastCreate = 0;
  // In its own process group, so a Ctrl-C meant for the jobs does not end the count (the Docker CLI turns an
  // ignored SIGINT back on, so it cannot simply ignore one). Out of the fleet's group, nothing would end it if
  // the fleet died, so a shell holds the fleet's end of a pipe on fd 3 and ends `docker events` when it closes.
  const child = spawn('/bin/sh', ['-c', 'exec 3<&0; "$0" "$@" </dev/null & w=$!; (read _ <&3; kill $w 2>/dev/null) & r=$!; wait $w; s=$?; kill $r 2>/dev/null; exit $s',
    docker, 'events', '--filter', 'type=container', '--filter', 'event=oom', '--filter', 'event=create', '--filter', `label=${LABEL}`, '--format', `{{.Action}} {{index .Actor.Attributes "${LABEL}"}}`],
  { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d; const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) {
      const [action, label = ''] = l.trim().split(' ');
      const [id, subject] = label.split('/');
      if (id !== runId || !subject) continue;
      if (action === 'oom') counts.set(subject, (counts.get(subject) ?? 0) + 1);
      else if (action === 'create') lastCreate = Date.now();
    }
  });
  child.stderr.on('data', (d) => { said += d; });
  let stopping = false;
  child.on('error', (e) => { alive = false; ended ||= e.message; });
  child.on('exit', (code, signal) => { if (!stopping) { alive = false; ended ||= `docker events exited ${code ?? signal}`; } });
  return {
    counts, child,
    get alive() { return alive; }, get why() { return said.trim() || ended; }, get lastCreate() { return lastCreate; },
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

/** Remove this run's containers until two listings in a row find none and no container of the run was created
 * for `quietMs`, counted from the later of `since` (the gate closing) and `lastCreate()`, so one still being
 * created when the jobs ended is caught; an error once `deadlineMs` has passed. */
export async function settleLeftovers(runId: string, docker = 'docker', o: { deadlineMs?: number; pauseMs?: number; quietMs?: number; since?: number; lastCreate?: () => number } = {}) {
  const { deadlineMs = 60_000, pauseMs = 1000, quietMs = QUIET_MS, since = Date.now(), lastCreate = () => 0 } = o;
  const end = Date.now() + deadlineMs;
  let removed = 0; let empty = 0; let error: string | undefined;
  for (;;) {
    const r = removeLeftovers(runId, docker);
    removed += r.removed; error = r.error;
    empty = r.removed === 0 && !r.error ? empty + 1 : 0;
    if (empty >= 2 && Date.now() - Math.max(since, lastCreate()) >= quietMs) return { removed };
    if (Date.now() >= end) return { removed, error: error ?? `containers still listed or still being created after ${Math.round(deadlineMs / 1000)} s` };
    await new Promise((res) => setTimeout(res, pauseMs));
  }
}

/** Exit code for the run: 0 when every job exited 0, 1 when the worst was 1, else 2. A container that hit the
 * cap, or a count that is unknown (null), makes it 2: a tool that survives a killed child can still exit 0. So
 * does a job the fleet stopped, whatever it exited with, and a run whose containers could not all be removed. */
export const fleetExit = (rows: (JobResult & { oomKills: number | null })[], cleanedUp = true) =>
  !cleanedUp || rows.some((r) => r.oomKills !== 0 || r.stopped) ? 2
    : rows.every((r) => r.status === 0) ? 0 : rows.every((r) => r.status === 0 || r.status === 1) ? 1 : 2;

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const ri = args.indexOf('--retry');
  const retry = ri >= 0;
  if (retry) args.splice(ri, 1);
  const opt = (k: string) => {
    const i = args.indexOf(k); if (i < 0) return null; const v = args[i + 1];
    if (v == null || v.startsWith('--')) { console.error(`${k} needs a value`); process.exit(2); }
    args.splice(i, 2); return v;
  };
  const known = Object.keys(SYNC_SUBJECTS).sort();
  const usual = known.filter((s) => !SYNC_SUBJECTS[s].byName);
  const subjects = (opt('--subjects') ?? usual.join(',')).split(',');
  const jobsArg = opt('--jobs');
  const mem = parseSize(opt('--mem') ?? '4g');
  const heapMiB = Number(opt('--heap') ?? 1024);
  const reserve = parseSize(opt('--reserve') ?? '4g');
  const out = path.resolve(opt('--out') ?? path.join(config.oracleCache, 'fleet', 'runs', new Date().toISOString().replace(/[:.]/g, '-')));
  const usage = `usage: node differential/sync-fleet.ts [--subjects ${usual.join(',')}] [--jobs N] [--mem 4g] [--heap MiB] [--reserve 4g] [--out dir] [--retry] <sync-history args: repo ... | dev, --steps N, --lanes ..., --budget MIN, ...>`;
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
  const refused = subjects.map((s) => disturbRefusal(s, disturb)).filter(Boolean); if (refused.length) bad(refused.join('\n'));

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
  const linux = process.platform === 'linux';
  const plan = memoryPlan({
    available: linux ? Math.min(memAvailable(meminfo) ?? os.freemem(), total ?? Infinity) : os.totalmem(), daemon: linux ? null : total ?? 0, headroom: cgroupHeadroom(procCgroup), reserve, mem, heap: heapMiB * MIB,
    containers: disturb === 'concurrent' ? 2 : 1, helpers: disturb ? DISTURB_HELPERS : 0, want: Math.min(jobsWanted, subjects.length),
  });
  console.error(`sync-fleet: ${plan.why} → ${plan.jobs} at once${!linux ? ' (totals, not free memory: this system does not report free memory the fleet can use)' : ''}`);
  if (plan.jobs < 1) { console.error('sync-fleet: no job fits: lower --mem or --heap, or free memory'); process.exit(2); }

  const runId = randomBytes(6).toString('hex');
  const realDocker = findDocker(process.env.PATH ?? '');
  if (!realDocker) { console.error('no docker on PATH'); process.exit(2); }
  const ps = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * MIB });
  if (ps.status !== 0) { console.error('sync-fleet: `ps -eo pid=,args=` failed: it is needed to stop the jobs'); process.exit(2); }
  const busy = busyWith(subjects, ps.stdout, config.oracleCache).filter((l) => Number(l.split(/\s+/)[0]) !== process.pid);
  if (busy.length) {
    console.error(`sync-fleet: sync-history is still running with this run's history cache under ${path.join(config.oracleCache, 'fleet')} (a fleet killed outright leaves its jobs running): wait for it, or stop it`);
    for (const b of busy) console.error(`  ${b.slice(0, 200)}`);
    process.exit(2);
  }
  let list: Job[];
  try {
    fs.mkdirSync(out, { recursive: true });
    list = makeJobs({ subjects, args, out, runId, mem, heapMiB, realDocker, pathVar: process.env.PATH ?? '', cacheRoot: config.oracleCache, retry });
  } catch (e) { console.error(`sync-fleet: cannot set up ${out}: ${e.message}`); process.exit(2); }
  const problems = list.map(wrapperProblem).filter(Boolean);
  if (problems.length) { for (const m of problems) console.error(`sync-fleet: ${m}`); console.error('sync-fleet: refusing: containers would start uncapped'); process.exit(2); }

  // a terminal that hung up fails every write with EIO: that must not crash the fleet before it cleans up
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  const gate = stopFile(out, runId);
  let gateAt = 0;
  const closeGate = () => { if (gateAt) return; gateAt = Date.now(); try { fs.writeFileSync(gate, ''); } catch { /* the fleet's pid gate and the settle step remain */ } };
  const ooms = watchOoms(runId, realDocker);
  process.once('exit', () => ooms.stop());
  for (const j of list) console.error(`sync-fleet: ${j.subject} → ${j.log}`);
  const logFrom = new Map(list.map((j) => { let n = 0; try { n = fs.statSync(j.log).size; } catch { /* new */ } return [j.subject, n]; }));
  const queue = runQueue(list, plan.jobs);
  let stopping: Promise<{ killed: number; error?: string }> | null = null;
  for (const s of STOP_SIGNALS) {
    process.on(s, () => {
      closeGate(); queue.stop();
      stopping ??= stopTrees(() => queue.pids());
      console.error(`sync-fleet: ${s}, stopping the jobs`);
    });
  }
  const results = await queue.done;
  const stop = stopping ? await stopping : null;
  // whatever ended the jobs, nothing of this run may start a container now, and none may outlive it
  closeGate();
  const left = await settleLeftovers(runId, realDocker, { since: gateAt, lastCreate: () => ooms.lastCreate });
  ooms.stop();
  const watched = ooms.alive;
  const rows = results.map((r) => ({ ...r, oomKills: watched ? (ooms.counts.get(r.subject) ?? 0) : null }));
  const reused = list.filter((j) => reusedUnevaluated(j.log, logFrom.get(j.subject) ?? 0)).map((j) => j.subject);
  const code = fleetExit(rows, !left.error);
  try {
    fs.writeFileSync(path.join(out, 'fleet.json'), `${JSON.stringify({ runId, args, subjects, retry, mem, heapMiB, reserve, plan, jobs: rows, reused, stop, leftovers: left, exit: code }, null, 1)}\n`);
  } catch (e) { console.error(`sync-fleet: fleet.json not written: ${e.message}`); process.exitCode = 2; }
  console.log(`sync-fleet ${runId}: ${plan.jobs} at once, containers capped at ${gib(mem)}`);
  for (const r of rows) {
    console.log(`  ${r.subject.padEnd(18)} exit ${r.status ?? r.signal ?? 'none'}${r.stopped ? ' (stopped)' : ''}  ${r.minutes.toFixed(1)} min  OOM kills ${r.oomKills ?? 'unknown'}${r.error ? `  (${r.error})` : ''}`);
  }
  if (stop?.killed) console.log(`  ${stop.killed} process(es) did not stop within ${STOP_GRACE_MS / 1000} s and were killed`);
  if (stop?.error) console.log(`  could not signal the jobs' processes: ${stop.error}`);
  if (left.removed) console.log(`  removed ${left.removed} container(s) a stopped job left running`);
  if (left.error) console.log(`  containers of this run may still be running (${left.error}): docker ps --filter label=${LABEL}`);
  if (!watched) console.log(`  OOM kills unknown: the docker events watch stopped (${ooms.why || 'no reason given'})`);
  if (reused.length) console.log(`  ${reused.join(', ')}: reused logged windows with a step not evaluated (see ${reused.length > 1 ? 'their' : 'its'} .log); --retry runs them again`);
  if (rows.some((r) => r.oomKills)) console.log('  a container hit the cap, so the run is not clean: raise --mem and rerun with the same --out and --retry');
  if (rows.some((r) => r.stopped)) console.log('  stopped: the same --out again resumes; add --retry to run again the windows the stop left not evaluated');
  console.log(`  ${out}`);
  process.exit(Math.max(code, Number(process.exitCode ?? 0)));
}
