// The process bound for lib/sandbox.ts's `none` and `unshare` backends: run as
// `node sandbox-relay.ts <timeoutMs> <cmd...>` by spawnSync, it starts the command in its own process
// group, so a timeout reaches the workers it forks (SIGTERM to the group, SIGKILL 10 s later), and stays in
// the caller's group itself, so a terminal's SIGINT/SIGQUIT (or a SIGTERM/SIGHUP) reaches it and is passed
// on as SIGTERM to the command's group, with the same SIGKILL backstop. A signal that arrives before the
// command starts is held and passed on once it runs. The command's own result goes back on fd 3 as JSON,
// exactly as Node saw it ({code} or {signal}, or {error} when it could not start), and the relay exits 0:
// it never re-raises a signal on itself, so a crash leaves no second core dump and an exit code of 128+n
// is never read as signal n. A timeout reports the signal the relay sent ({signal, timedOut}).
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';

const [ms, ...cmd] = process.argv.slice(2);
const timeoutMs = Number(ms);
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
  timers.push(setTimeout(() => group('SIGKILL'), KILL_AFTER_MS));
};
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) process.on(s, stop);

const done = (result: Record<string, unknown>) => {
  if (finished) return;
  finished = true;
  for (const t of timers) clearTimeout(t);
  try { fs.writeSync(3, JSON.stringify(result)); } catch { /* the caller is gone */ }
  process.exit(0);
};

child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', detached: true });
child.on('error', (e: Error & { code?: string }) => done({ error: e.message, errno: e.code ?? null }));
child.on('exit', (code, signal) => done(timedOut ? { code: null, signal: sent, timedOut: true } : { code, signal }));
if (early) stop();
if (timeoutMs > 0) timers.push(setTimeout(() => { if (sent) return; timedOut = true; group('SIGTERM'); timers.push(setTimeout(() => group('SIGKILL'), KILL_AFTER_MS)); }, timeoutMs));
