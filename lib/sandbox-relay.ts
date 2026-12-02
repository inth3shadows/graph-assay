// The process bound for lib/sandbox.ts's `none` and `unshare` backends: run as
// `node sandbox-relay.ts <timeoutMs> <cmd...>` by spawnSync, it starts the command in its own process
// group, so a timeout reaches the workers it forks (SIGTERM to the group, SIGKILL 10 s later), and stays in
// the caller's group itself, so a terminal's SIGINT/SIGQUIT (or a SIGTERM/SIGHUP) reaches it and is passed
// on as SIGTERM to the command's group, with the same SIGKILL backstop. A signal that arrives before the
// command starts is held and passed on once it runs. The command's own result goes back on fd 3 as JSON,
// exactly as Node saw it ({code} or {signal}, or {error} when it could not start), and the relay exits 0:
// it never re-raises a signal on itself, so a crash leaves no second core dump and an exit code of 128+n
// is never read as signal n. A timeout reports the signal the relay sent ({signal, timedOut}). Once the
// command's leader exits, the rest of its process group gets SIGKILL at once. Known limit: a worker that
// leaves the group (setsid, `set -m`) is out of reach; none of the adapters' index commands does. The relay runs without the command's NODE_*
// variables (NODE_OPTIONS is the tool's, not the relay's: a --require or --inspect there would run here
// too); the command gets its environment unchanged from GRAPH_ASSAY_RELAY_ENV. Known limit: Node cannot
// name a real-time signal (34-64), so a command killed by one reads as exit 0.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';

const [ms, ...cmd] = process.argv.slice(2);
const timeoutMs = Number(ms);
const env = JSON.parse(process.env.GRAPH_ASSAY_RELAY_ENV ?? 'null') ?? process.env;
// setTimeout holds at most 2^31-1 ms: a longer bound is re-armed
const MAX_DELAY = 2 ** 31 - 1;
const after = (delay: number, fn: () => void) => { timers.push(setTimeout(() => (delay > MAX_DELAY ? after(delay - MAX_DELAY, fn) : fn()), Math.min(delay, MAX_DELAY))); };
const KILL_AFTER_MS = 10_000;
let child: ReturnType<typeof spawn> | null = null;
let early = false;
let sent: 'SIGTERM' | 'SIGKILL' | null = null;
let timedOut = false;
let finished = false;
const timers: ReturnType<typeof setTimeout>[] = [];

const group = (sig: 'SIGTERM' | 'SIGKILL') => {
  if (!child?.pid) return;
  sent = sig;
  try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
};
const stop = () => {
  if (!child?.pid) { early = true; return; }
  if (sent) return;
  group('SIGTERM');
  after(KILL_AFTER_MS, () => group('SIGKILL'));
};
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) process.on(s, stop);
// a listener keeps SIGUSR1 from starting the relay's inspector (its output would land in the tool's stderr)
process.on('SIGUSR1', () => {});

const done = (result: Record<string, unknown>) => {
  if (finished) return;
  finished = true;
  for (const t of timers) clearTimeout(t);
  try { fs.writeSync(3, JSON.stringify(result)); } catch { /* the caller is gone */ }
  process.exit(0);
};

child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', detached: true, env });
child.on('error', (e: Error & { code?: string }) => done({ error: e.message, errno: e.code ?? null }));
child.on('exit', (code, signal) => {
  const result = timedOut ? { code: null, signal: sent, timedOut: true } : { code, signal };
  // nothing in the command's group outlives its leader: a worker left running would hold the pipes until the
  // backstop (V1). The leader is reaped by now, so in theory its pid could be reused as a new group's id in
  // between; that needs a pid wrap within microseconds, and is accepted.
  try { process.kill(-child!.pid!, 'SIGKILL'); } catch { /* the group is gone */ }
  done(result);
});
if (early) stop();
if (timeoutMs > 0) after(timeoutMs, () => { if (sent) return; timedOut = true; group('SIGTERM'); after(KILL_AFTER_MS, () => group('SIGKILL')); });
