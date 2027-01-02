// Disturb one incremental update through the existing Docker sandbox (#235).
import childProcess, { execFile, spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { isMain } from '../lib/main.ts';
import { dockerEnv } from '../lib/sandbox.ts';
import type { Run } from './sync-subjects.ts';

export type Disturbance = 'crash' | 'concurrent';
export const isDisturbance = (value: unknown): value is Disturbance => value === 'crash' || value === 'concurrent';
export type Crash = { afterMs: number; landed: boolean };
export type Concurrent = { overlap: boolean; runs: Pick<Run, 'ok' | 'status' | 'ms'>[] };

type Update = { mode: Disturbance; subject: string; work: string; afterMs: number };
type Observation = { landed: boolean; overlap: boolean; pair?: [Run, Run]; error?: string; unsafe?: boolean };
type Result = { run: Run; observation: Observation };
const SCRIPT = import.meta.filename;
const LABEL = 'graph-assay.sandbox=1';
const DOCKER_TIMEOUT = 570_000; // leave time for cleanup before the adapter's 600 s timeout
const CONTROL_TIMEOUT = 5_000;
const UNCONFIRMED_SHUTDOWN = 'Docker supervisor returned before sandbox shutdown was confirmed';
const MAX_OUTPUT = 256 << 20;
const TOOL_NODE_OPTIONS = 'GRAPH_ASSAY_DISTURB_NODE_OPTIONS';
const oneLine = (text: string) => text.trim().split('\n').at(-1) || 'no output';

export function crashDelay(seed: string, step: number, previousMs: number): number {
  const draw = createHash('sha256').update(JSON.stringify([seed, step])).digest().readUInt32BE() / 2 ** 32;
  return Math.round(previousMs * (0.1 + 0.8 * draw));
}

/** Run the adapter in a dedicated process with its Docker call guarded against early return. */
export function disturbUpdate(update: Update, build: string, home: string): Result {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-disturb-'));
  try {
    fs.writeFileSync(path.join(temp, 'request.json'), JSON.stringify(update));
    const env: NodeJS.ProcessEnv = { ...process.env, GRAPH_ASSAY_ISOLATION: 'docker' };
    env[TOOL_NODE_OPTIONS] = env.NODE_OPTIONS;
    delete env.NODE_OPTIONS;
    const driver = spawnSync(process.execPath, [SCRIPT, 'driver', temp, build, home], {
      env,
      encoding: 'utf8', timeout: 750_000, // the tool's 600 s, and the 120 s of an adapter that reads its store in a process of its own
      killSignal: 'SIGTERM',
    });
    const driverError = `disturbance driver: ${driver.error?.message ?? oneLine(driver.stderr ?? '')}`;
    const unsafe = fs.existsSync(path.join(temp, 'active'));
    const file = path.join(temp, 'observation.json');
    if (unsafe) {
      let observation: Observation = { landed: false, overlap: false, error: UNCONFIRMED_SHUTDOWN };
      try { observation = read(temp, 'observation.json'); }
      catch {
        // A supervisor that died before cleanup may have left owned containers running.
        // Keep the unsafe result even when emergency cleanup succeeds.
        const errors = stopInterrupted(temp);
        if (errors.length) observation.error = [observation.error, ...errors].join(' | ');
      }
      return { run: { ok: false, status: null, output: driverError, ms: 0 }, observation: { ...observation, unsafe } };
    }
    if (driver.status !== 0) throw new Error(driverError);
    const run: Run = read(temp, 'run.json');
    const observation: Observation = fs.existsSync(file) ? read(temp, 'observation.json') : {
      landed: false, overlap: false, error: `no sandbox run observed: ${oneLine(run.output)}`,
    };
    return { run, observation };
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

function read(dir: string, file: string) { return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); }

/** Guard the sandbox's Docker spawn in the disposable driver. An unsafe exit throws before the
 * adapter can inspect writable output, even if the supervisor was killed. */
function guardDockerRun(temp: string) {
  const original = childProcess.spawnSync;
  let tool = true; // an update's first `docker run` is the tool's; an adapter can then read its store in another
  childProcess.spawnSync = ((cmd: string, args?: string[] | SpawnSyncOptions, options?: SpawnSyncOptions) => {
    if (!Array.isArray(args)) return original(cmd, args);
    if (path.basename(cmd) !== 'docker' || args[0] !== 'run' || !tool) return original(cmd, args, options); // lib/sandbox.ts starts it by its full path
    tool = false;
    const env = { ...options?.env };
    env[TOOL_NODE_OPTIONS] = env.NODE_OPTIONS;
    delete env.NODE_OPTIONS;
    const result = original(process.execPath, [SCRIPT, 'docker', temp, ...args], { ...options, env });
    if (fs.existsSync(path.join(temp, 'active'))) {
      throw new Error(UNCONFIRMED_SHUTDOWN);
    }
    return result;
  }) as typeof spawnSync;
  syncBuiltinESMExports();
}

function readCid(file: string): string {
  try { return fs.readFileSync(file, 'utf8').trim(); }
  catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
}

function stopInterrupted(temp: string): string[] {
  let names: string[];
  try { names = fs.readFileSync(path.join(temp, 'active'), 'utf8').split('\n'); }
  catch (e) { return [`could not read planned containers: ${e.message}`]; }
  return names.flatMap((name, i) => {
    let id: string;
    try { id = readCid(path.join(temp, `container-${i}`)); }
    catch (e) { return [`could not read container ID for ${name}: ${e.message}`]; }
    if (!/^[a-f0-9]{64}$/.test(id)) return [`no container ID recorded for ${name}`];
    const r = spawnSync('docker', ['rm', '-f', '--', id], { env: dockerEnv(), encoding: 'utf8', timeout: CONTROL_TIMEOUT, killSignal: 'SIGKILL' });
    return r.status === 0 || /No such container/i.test(r.stderr ?? '') ? []
      : [`could not stop ${name}: ${r.error?.message ?? oneLine(r.stderr ?? '')}`];
  });
}

function docker(args: string[], timeout: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv, input = '') {
  const started = performance.now();
  return new Promise<Run & { stderr: string; problem?: string }>((resolve) => {
    const c = execFile('docker', args, { timeout, signal, env, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT }, (error, stdout, stderr) => {
      const status = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      const problem = error && status === null ? String(error.code ?? error.signal ?? 'docker client stopped') : undefined;
      resolve({ ok: status === 0, status, stdout, stderr, output: [stdout, stderr, problem].filter(Boolean).join('\n'), ms: Math.round(performance.now() - started), problem });
    });
    c.stdin?.on('error', () => {}); c.stdin?.end(input); // the mark that lib/sandbox.ts gives its starter
  });
}

async function supervise(temp: string, request: Update, args: string[], toolNodeOptions?: string): Promise<number> {
  const nameAt = args.indexOf('--name') + 1;
  const first = args[nameAt];
  const prefix = `graph-assay-${process.ppid}-`;
  if (args[0] !== 'run' || !nameAt || !first?.startsWith(prefix) || !/^[a-f0-9]{8}$/.test(first.slice(prefix.length))
    || args[args.indexOf('--label') + 1] !== LABEL) throw new Error('unexpected Docker sandbox invocation');

  const calls = [args];
  const names = [first];
  if (request.mode === 'concurrent') {
    const second = [...args];
    do { second[nameAt] = prefix + randomBytes(4).toString('hex'); } while (second[nameAt] === first);
    names.push(second[nameAt]);
    calls.push(second);
  }

  const input = fs.readFileSync(0, 'utf8');
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  const active = path.join(temp, 'active');
  const report = path.join(temp, 'observation.json');
  const cidFiles = names.map((_, i) => path.join(temp, `container-${i}`));
  fs.writeFileSync(active, names.join('\n'));
  let finished = false;
  const env = { ...process.env, NODE_OPTIONS: toolNodeOptions };
  const runs = Promise.all(calls.map((call, i) => docker(
    ['run', '--cidfile', cidFiles[i], ...call.slice(1)], DOCKER_TIMEOUT, stop.signal, env, input,
  ))).finally(() => { finished = true; });
  const ownId = (i: number) => readCid(cidFiles[i]);
  const observation: Observation = { landed: false, overlap: false };
  let killSent = false;
  let killAt: number | undefined;
  let killProblem: string | undefined;
  try {
    while (!finished && !stop.signal.aborted) {
      const listed = await docker(['ps', '--no-trunc', '--filter', `label=${LABEL}`, '--format', '{{.ID}} {{.Names}}'], CONTROL_TIMEOUT);
      if (!listed.ok) { observation.error = `docker ps: ${oneLine(listed.output)}`; break; }
      const live = new Map(listed.stdout.trim().split('\n').map((line) => {
        const [id, name] = line.split(' ');
        return [name, id];
      }));
      const running = (name: string, i: number) => {
        const id = ownId(i);
        return /^[a-f0-9]{64}$/.test(id) && live.get(name) === id;
      };
      if (request.mode === 'concurrent') {
        if (names.every(running)) { observation.overlap = true; break; }
      } else {
        const id = live.get(first);
        if (running(first, 0)) {
          killAt ??= performance.now() + request.afterMs;
          if (performance.now() >= killAt && !finished && !stop.signal.aborted) {
            const killed = await docker(['kill', '-s', 'KILL', id], CONTROL_TIMEOUT);
            killSent = killed.ok;
            if (!killSent) killProblem = `docker kill: ${oneLine(killed.output)}`;
            break;
          }
        }
      }
      const delay = killAt === undefined ? 20 : Math.max(20, killAt - performance.now());
      await Promise.race([pause(delay, undefined, { ref: false }), runs]);
    }
    const [primary, second] = await runs;
    observation.landed = killSent && primary.status === 137;
    if (killSent && !observation.landed) observation.error = `Docker acknowledged SIGKILL but the update exited ${primary.status}`;
    if (killProblem && !primary.ok) observation.error = killProblem;
    const cleanup = await Promise.all([primary, ...(second ? [second] : [])].map(async (run, i) => {
      if (!run.problem && run.status !== 125) return null;
      // Docker itself failed. It may have left a running container even after its client exited.
      const id = ownId(i);
      if (/^[a-f0-9]{64}$/.test(id)) {
        const removed = await docker(['rm', '-f', '--', id], CONTROL_TIMEOUT);
        if (!removed.ok && !/No such container/i.test(removed.stderr)) {
          return `could not stop ${names[i]}: ${oneLine(removed.output)}`;
        }
      } else {
        const listed = await docker(['ps', '-a', '--filter', `label=${LABEL}`, '--format', '{{.Names}}'], CONTROL_TIMEOUT);
        if (!listed.ok || listed.stdout.split(/\s+/).includes(names[i])) {
          return `could not verify that ${names[i]} stopped`;
        }
      }
      observation.error ??= `docker run: ${oneLine(run.output)}`;
      return null;
    }));
    if (cleanup.some(Boolean)) throw new Error(cleanup.filter(Boolean).join('; '));
    fs.unlinkSync(active);

    // The adapter reads the tool's store once. Feed it a successful tool run when one
    // exists, while keeping both original runs for the replay's verdict and diagnostics.
    let selected = primary;
    if (second) {
      const kernel = process.env.CODEGRAPH_KERNEL ?? '0';
      const check = (r: typeof primary): Run => {
        const { status, output, stdout, ms } = r;
        const kernelMissing = request.subject === 'codegraph' && kernel !== '0'
          && !/\[codegraph-kernel\] loaded /.test(output);
        return {
          ok: r.ok && !kernelMissing, status, stdout, ms,
          output: kernelMissing ? `${output}\ncodegraph update did not load the requested kernel` : output,
        };
      };
      observation.pair = [check(primary), check(second)];
      if (!observation.pair[0].ok && observation.pair[1].ok) selected = second;
    }
    fs.writeFileSync(report, JSON.stringify(observation));
    process.stdout.write(selected.stdout);
    process.stderr.write(selected.stderr);
    return selected.status ?? 1;
  } catch (e) {
    observation.error = e.message;
    fs.writeFileSync(report, JSON.stringify(observation));
    return 1;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

if (isMain(import.meta.url)) {
  const [command, temp, ...args] = process.argv.slice(2);
  const request: Update = read(temp, 'request.json');
  const toolNodeOptions = process.env[TOOL_NODE_OPTIONS];
  delete process.env[TOOL_NODE_OPTIONS];
  try {
    if (command === 'driver') {
      if (toolNodeOptions !== undefined) process.env.NODE_OPTIONS = toolNodeOptions;
      // The supervisor receives the Docker invocation's environment, including the tool's writable
      // HOME. Load the adapter registry (which reads host config) only in the driver.
      const { SYNC_SUBJECTS } = await import('./sync-subjects.ts');
      const { subject } = await import('../lib/subjects/index.ts');
      const adapter = subject(request.subject); if ('needReader' in adapter) adapter.needReader(true); // the run has asked, at its start (lib/reader.ts)
      guardDockerRun(temp);
      const [build, home] = args;
      const subj = SYNC_SUBJECTS[request.subject].make(build, null);
      const update = request.mode === 'concurrent' ? subj.updateConcurrent ?? subj.update : subj.update;
      const run = update(request.work, home);
      fs.writeFileSync(path.join(temp, 'run.json'), JSON.stringify(run));
    } else if (command === 'docker') {
      process.exitCode = await supervise(temp, request, args, toolNodeOptions);
    }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
