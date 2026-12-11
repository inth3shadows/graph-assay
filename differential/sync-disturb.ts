// Disturb one incremental update through the existing Docker sandbox (#235).
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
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
const MAX_OUTPUT = 256 << 20;
const TOOL_NODE_OPTIONS = 'GRAPH_ASSAY_DISTURB_NODE_OPTIONS';
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
const oneLine = (text: string) => text.trim().split('\n').at(-1) || 'no output';

export function crashDelay(seed: string, step: number, previousMs: number): number {
  const draw = createHash('sha256').update(JSON.stringify([seed, step])).digest().readUInt32BE() / 2 ** 32;
  return Math.round(previousMs * (0.1 + 0.8 * draw));
}

/** The child runs the normal adapter. Its private Docker shim touches only this update's invocation. */
export function disturbUpdate(update: Update, build: string, home: string): Result {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-disturb-'));
  try {
    const originalPath = dockerEnv().PATH;
    fs.writeFileSync(path.join(temp, 'request.json'), JSON.stringify(update));
    const launcher = [process.execPath, SCRIPT, 'docker', temp, originalPath].map(quote).join(' ');
    // Keep preloads for the container, but never let host Node load one from the indexed CWD.
    const shim = `#!/bin/sh
unset ${TOOL_NODE_OPTIONS}
if [ "\${NODE_OPTIONS+x}" = x ]; then
  export ${TOOL_NODE_OPTIONS}="$NODE_OPTIONS"
fi
unset NODE_OPTIONS
exec ${launcher} "$@"
`;
    fs.writeFileSync(path.join(temp, 'docker'), shim, { mode: 0o700 });
    const env: NodeJS.ProcessEnv = { ...process.env, GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${temp}:${originalPath}` };
    env[TOOL_NODE_OPTIONS] = env.NODE_OPTIONS;
    delete env.NODE_OPTIONS;
    const driver = spawnSync(process.execPath, [SCRIPT, 'driver', temp, build, home], {
      env,
      encoding: 'utf8', timeout: 630_000, killSignal: 'SIGTERM',
    });
    const driverError = `disturbance driver: ${driver.error?.message ?? oneLine(driver.stderr ?? '')}`;
    const unsafe = fs.existsSync(path.join(temp, 'active'));
    const file = path.join(temp, 'observation.json');
    if (unsafe) {
      let observation: Observation = { landed: false, overlap: false, error: driverError };
      try { observation = read(temp, 'observation.json'); } catch { /* a missing or torn report cannot clear the active marker */ }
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

function docker(args: string[], timeout: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv) {
  const started = performance.now();
  return new Promise<Run & { stderr: string; problem?: string }>((resolve) => {
    execFile('docker', args, { timeout, signal, env, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT }, (error, stdout, stderr) => {
      const status = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      const problem = error && status === null ? String(error.code ?? error.signal ?? 'docker client stopped') : undefined;
      resolve({ ok: status === 0, status, stdout, stderr, output: [stdout, stderr, problem].filter(Boolean).join('\n'), ms: Math.round(performance.now() - started), problem });
    });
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

  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  const active = path.join(temp, 'active');
  const report = path.join(temp, 'observation.json');
  const cidFiles = names.map((_, i) => path.join(temp, `container-${i}`));
  const driver = process.ppid;
  fs.writeFileSync(active, names.join('\n'));
  let finished = false;
  const env = { ...process.env, NODE_OPTIONS: toolNodeOptions };
  const runs = Promise.all(calls.map((call, i) => docker(
    ['run', '--cidfile', cidFiles[i], ...call.slice(1)], DOCKER_TIMEOUT, stop.signal, env,
  ))).finally(() => { finished = true; });
  const ownId = (i: number) => {
    try { return fs.readFileSync(cidFiles[i], 'utf8').trim(); }
    catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
  };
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

    // The adapter performs host-side extraction once. Feed it a successful tool run when one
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
    try { fs.writeFileSync(report, JSON.stringify(observation)); }
    finally {
      // The adapter vets and may read the tool's output immediately after Docker returns. Stop it
      // before it does that if the daemon cannot confirm that all sandboxes have stopped.
      if (fs.existsSync(active) && process.ppid === driver) process.kill(driver, 'SIGKILL');
    }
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
      // The shim inherits the Docker invocation's environment, including the tool's writable HOME.
      // Load the adapter registry (which reads host config) only in the driver.
      const { SYNC_SUBJECTS } = await import('./sync-subjects.ts');
      const [build, home] = args;
      const subj = SYNC_SUBJECTS[request.subject].make(build, null);
      const update = request.mode === 'concurrent' ? subj.updateConcurrent ?? subj.update : subj.update;
      const run = update(request.work, home);
      fs.writeFileSync(path.join(temp, 'run.json'), JSON.stringify(run));
    } else if (command === 'docker') {
      const [originalPath, ...dockerArgs] = args;
      process.env.PATH = originalPath;
      process.exitCode = await supervise(temp, request, dockerArgs, toolNodeOptions);
    }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
