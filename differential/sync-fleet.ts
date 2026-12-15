#!/usr/bin/env node
// Run the sync differential's history lanes (sync-history.ts) on several subjects at once, inside a memory
// budget (#289).
//
//   node differential/sync-fleet.ts [--subjects a,b] [--jobs N] [--mem 4g] [--heap 1024] [--reserve 4g]
//          [--out dir] <sync-history args: repo ... | dev, --steps, --lanes, --budget, ...>
//
// Before anything starts, the number of subjects that run at once is worked out from the memory there is:
// each job may use `containers` x --mem inside Docker (2 containers under --disturb concurrent, else 1) and
// a sync-history process of at most --heap MiB of old space, plus an estimated overhead, on the host. Jobs = the most that fit both in MemAvailable less --reserve and in what this process's cgroup
// still allows; none fitting is a refusal (exit 2) that prints the numbers.
//
// Every container a job starts gets --memory and --memory-swap at --mem, from a `docker` wrapper first on
// that job's PATH (dockerEnv() takes the client's PATH from the process). lib/sandbox.ts is left alone: it is
// part of every adapter's hash (lib/provenance.ts ADAPTER_SHARED), frozen until #109 publishes. Each subject
// gets its own ORACLE_CACHE (<oracle cache>/fleet/<subject>), so no two jobs fetch into one bare repository.
// Docker's out-of-memory events are counted per subject, because a step the cap killed reads FAILED, never
// DRIFT, and a run whose steps the cap killed is under-provisioned, not clean.
//
// <out>/<subject>.json, .jsonl (sync-history's --log; the same --out again resumes it) and .log for each
// subject; <out>/fleet.json for the run. Exit 0 when every job exited 0, 1 when the worst was 1, else 2.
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
const MIB = 2 ** 20;
const GIB = 2 ** 30;
/** A node process's memory beyond its old-space cap (code, young generation, buffers): an estimate. */
export const NODE_OVERHEAD = 256 * MIB;
/** The label every capped container carries: `<run id>/<subject>`. */
export const LABEL = 'graph-assay.fleet';
/** sync-history options the fleet sets for each job, which the caller may not pass. */
const OWNED = ['--subject', '--json', '--log', '--resume'];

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

export type Budget = { available: number; headroom: number | null; reserve: number; mem: number; heap: number; containers: number; want: number };
export type Plan = { jobs: number; perJobDocker: number; perJobHost: number; why: string };

/** How many jobs fit. Every job's Docker side (containers × mem) and host side (heap + overhead)
 * must fit in MemAvailable less the reserve, and the host sides also in the cgroup's headroom. */
export function memoryPlan(b: Budget): Plan {
  const perJobDocker = b.containers * b.mem;
  const perJobHost = b.heap + NODE_OVERHEAD;
  const byHost = Math.floor((b.available - b.reserve) / (perJobDocker + perJobHost));
  const byCgroup = b.headroom == null ? Infinity : Math.floor(b.headroom / perJobHost);
  const jobs = Math.max(0, Math.min(b.want, byHost, byCgroup));
  const why = `MemAvailable ${gib(b.available)} − reserve ${gib(b.reserve)} fits ${Math.max(0, byHost)} job(s) of ${gib(perJobDocker)} in Docker`
    + ` (${b.containers} × ${gib(b.mem)}) + ${gib(perJobHost)} on the host (${b.heap / MIB} MiB heap + ${NODE_OVERHEAD / MIB} MiB)`
    + (b.headroom == null ? '; no cgroup limit' : `; cgroup headroom ${gib(b.headroom)} fits ${Math.max(0, byCgroup)}`)
    + `; ${b.want} wanted`;
  return { jobs, perJobDocker, perJobHost, why };
}

/** The `docker` wrapper for one subject: `run` gets the memory cap (no swap) and the fleet label; every other
 * command goes through unchanged. Values are checked and written into the script, so nothing is read from
 * the environment when it runs. */
export function shimScript(realDocker: string, memBytes: number, label: string): string {
  if (!path.isAbsolute(realDocker) || /['\n\r]/.test(realDocker)) throw new Error(`docker path not usable in a wrapper: ${JSON.stringify(realDocker)}`);
  if (!Number.isSafeInteger(memBytes) || memBytes < 6 * MIB) throw new Error(`--mem must be at least 6m (Docker's minimum): ${memBytes}`);
  if (!/^[A-Za-z0-9._/-]+$/.test(label)) throw new Error(`label not usable in a wrapper: ${JSON.stringify(label)}`);
  return [
    '#!/bin/sh',
    `# graph-assay sync-fleet (#289): caps every container this job starts at ${memBytes} bytes, swap off`,
    `if [ "$1" = run ]; then shift; exec '${realDocker}' run --memory ${memBytes} --memory-swap ${memBytes} --label '${LABEL}=${label}' "$@"; fi`,
    `exec '${realDocker}' "$@"`,
    '',
  ].join('\n');
}

/** The first executable `docker` on `pathVar`, by its real path, skipping `skip`. */
export function findDocker(pathVar: string, skip?: string): string | null {
  for (const d of pathVar.split(path.delimiter).filter(Boolean)) {
    if (skip && path.resolve(d) === path.resolve(skip)) continue;
    const f = path.join(d, 'docker');
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return fs.realpathSync(f); } catch { /* next */ }
  }
  return null;
}

export type Job = { subject: string; argv: string[]; env: NodeJS.ProcessEnv; log: string };
export type JobResult = { subject: string; status: number | null; signal: string | null; minutes: number; error?: string };

export type Queue = { done: Promise<JobResult[]>; stop: (signal: NodeJS.Signals) => void };

/** Run the jobs, at most `jobs` at once, in order; `done` resolves when all have ended. `stop` starts no more
 * jobs (each reads `not started`) and sends `signal` to the running ones. `onStart` sees the running count,
 * for the tests. */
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
          results[i] = { subject: j.subject, status, signal, minutes: (Date.now() - started) / 60_000, ...(error ? { error } : {}) };
          try { fs.closeSync(fd); } catch { /* closed */ }
          running--; launch();
        };
        try {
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
  return { done, stop: (signal) => { stopped = true; for (const c of live) c.kill(signal); launch(); } };
}

/** Docker out-of-memory events for one run, counted per subject. `alive` is false once the watch has stopped
 * by itself, when the counts are no longer complete. */
export function watchOoms(runId: string, docker = 'docker') {
  const counts = new Map<string, number>();
  let alive = true; let why = '';
  const child = spawn(docker, ['events', '--filter', 'event=oom', '--filter', `label=${LABEL}`, '--format', `{{index .Actor.Attributes "${LABEL}"}}`],
    { stdio: ['ignore', 'pipe', 'pipe'] });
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
    stop() { stopping = true; child.kill(); },
  };
}

/** Exit code for the run: 0 when every job exited 0, 1 when the worst was 1, else 2. */
export const fleetExit = (results: JobResult[]) =>
  results.every((r) => r.status === 0) ? 0 : results.every((r) => r.status === 0 || r.status === 1) ? 1 : 2;

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k: string) => {
    const i = args.indexOf(k); if (i < 0) return null; const v = args[i + 1];
    if (v == null || v.startsWith('--')) { console.error(`${k} needs a value`); process.exit(2); }
    args.splice(i, 2); return v;
  };
  const known = Object.keys(SYNC_SUBJECTS).sort();
  const subjects = (opt('--subjects') ?? known.join(',')).split(',');
  const jobsArg = opt('--jobs');
  const mem = parseSize(opt('--mem') ?? '4g');
  const heapMiB = Number(opt('--heap') ?? 1024);
  const reserve = parseSize(opt('--reserve') ?? '4g');
  const out = path.resolve(opt('--out') ?? path.join(config.oracleCache, 'fleet', 'runs', new Date().toISOString().replace(/[:.]/g, '-')));
  const usage = `usage: node differential/sync-fleet.ts [--subjects ${known.join(',')}] [--jobs N] [--mem 4g] [--heap MiB] [--reserve 4g] [--out dir] <sync-history args: repo ... | dev, --steps N, --lanes ..., --budget MIN, ...>`;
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
  const di = args.indexOf('--disturb');
  const disturb = di >= 0 ? args[di + 1] : null;

  const info = spawnSync('docker', ['info', '--format', '{{.MemoryLimit}} {{.SwapLimit}}'], { encoding: 'utf8', timeout: 30_000 });
  if (info.status !== 0) { console.error(`docker info failed: ${(info.stderr || info.error?.message || '').trim()}`); process.exit(2); }
  if (info.stdout.trim() !== 'true true') { console.error(`this Docker cannot cap memory and swap (MemoryLimit SwapLimit = ${info.stdout.trim()}): refusing, a cap is the point`); process.exit(2); }

  let meminfo = '';
  try { meminfo = fs.readFileSync('/proc/meminfo', 'utf8'); } catch { /* not Linux */ }
  let procCgroup = '';
  try { procCgroup = fs.readFileSync('/proc/self/cgroup', 'utf8'); } catch { /* not Linux */ }
  const plan = memoryPlan({
    available: memAvailable(meminfo) ?? os.freemem(), headroom: cgroupHeadroom(procCgroup), reserve, mem, heap: heapMiB * MIB,
    containers: disturb === 'concurrent' ? 2 : 1, want: Math.min(jobsWanted, subjects.length),
  });
  console.error(`sync-fleet: ${plan.why} → ${plan.jobs} at once`);
  if (plan.jobs < 1) { console.error('sync-fleet: no job fits: lower --mem or --heap, or free memory'); process.exit(2); }

  fs.mkdirSync(out, { recursive: true });
  const runId = randomBytes(6).toString('hex');
  // The wrappers stay in the output dir after the run. Deleting them while a job still runs would put the real
  // docker first on its PATH, and every container after that would run uncapped.
  const shims = path.join(out, '.bin', runId);
  const realDocker = findDocker(process.env.PATH ?? '');
  if (!realDocker) { console.error('no docker on PATH'); process.exit(2); }
  const list: Job[] = subjects.map((subject) => {
    const bin = path.join(shims, subject);
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'docker'), shimScript(realDocker, mem, `${runId}/${subject}`), { mode: 0o755 });
    const log = path.join(out, `${subject}.jsonl`);
    return {
      subject, log: path.join(out, `${subject}.log`),
      argv: [process.execPath, `--max-old-space-size=${heapMiB}`, HISTORY, '--subject', subject, 'default', ...args,
        '--json', path.join(out, `${subject}.json`), '--log', log, ...(fs.existsSync(log) ? ['--resume'] : [])],
      env: {
        ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, GRAPH_ASSAY_ISOLATION: 'docker',
        ORACLE_CACHE: path.join(config.oracleCache, 'fleet', subject),
      },
    };
  });
  const ooms = watchOoms(runId, realDocker);
  process.once('exit', () => ooms.stop());
  for (const j of list) console.error(`sync-fleet: ${j.subject} → ${j.log}`);
  const queue = runQueue(list, plan.jobs);
  // A stop reaches the jobs (each ends its own containers, as sync-history does alone), then the summary is written.
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { console.error(`sync-fleet: ${s}, stopping the jobs`); queue.stop(s); });
  const results = await queue.done;
  ooms.stop();
  const watched = ooms.alive;
  const rows = results.map((r) => ({ ...r, oomKills: watched ? (ooms.counts.get(r.subject) ?? 0) : null }));
  const code = fleetExit(results);
  fs.writeFileSync(path.join(out, 'fleet.json'), `${JSON.stringify({ runId, args, subjects, mem, heapMiB, reserve, plan, jobs: rows, exit: code }, null, 1)}\n`);
  console.log(`sync-fleet ${runId}: ${plan.jobs} at once, containers capped at ${gib(mem)}`);
  for (const r of rows) {
    console.log(`  ${r.subject.padEnd(18)} exit ${r.status ?? r.signal ?? 'none'}  ${r.minutes.toFixed(1)} min  OOM kills ${r.oomKills ?? 'unknown'}${r.error ? `  (${r.error})` : ''}`);
  }
  if (!watched) console.log(`  OOM kills unknown: the docker events watch stopped (${ooms.why || 'no reason given'})`);
  if (rows.some((r) => r.oomKills)) console.log('  a container hit the cap: its steps read FAILED, not clean; raise --mem and rerun with the same --out to resume');
  console.log(`  ${out}`);
  process.exit(code);
}
