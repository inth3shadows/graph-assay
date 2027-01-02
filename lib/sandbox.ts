// How a subject's index process is isolated from the host (SECURITY.md). One runner for every adapter:
//   unshare  `unshare -rn`: no network (Linux with unprivileged user namespaces).
//   docker   a throwaway container (docker/sandbox.Dockerfile): no network, no capabilities, no new
//            privileges, read-only root, the caller's uid, a lifetime bounded inside the container, and
//            only these bind mounts: the indexed dir and the subject's install read-only, the sandbox
//            HOME and the subject's own output dirs read-write, each at the path the caller gave (and at
//            its real path, if a symlink leads there). The indexed dir is read-only because the host
//            runs git and the oracle in it afterwards: a tool that could write it could plant a git
//            config (core.fsmonitor) or a link the host would then follow (#51). Where unshare only cuts the network, this also keeps the host's other files
//            (~/.ssh, other repos, credentials) out of reach.
//   none     no isolation (macOS, or nothing above works): the subject runs with network access.
// GRAPH_ASSAY_ISOLATION=unshare|docker|none picks one; otherwise the first that works, in that order
// (docker only once the image is built: tools/setup.sh), with a warning when none of them is there. When the
// system gives no usable answer about one (a docker daemon that hangs), nothing starts: backend() throws. A
// caller that needs isolation passes `require: true` and gets a failed result instead of a run with network.
// GRAPH_ASSAY_SANDBOX_RO=<path>[:<path>...] adds read-only mounts to the docker backend (a toolchain the
// image lacks, such as the prefix of a venv's Python).
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** The entries of a search path that start at the root. Any other entry (`.`, `node_modules/.bin`, an empty one) means the folder that a
 * program stands in, and graph-assay's programs often stand in the repository under test. */
const rooted = (list: string, by: string | RegExp) => list.split(by).filter((p) => p.startsWith('/')).join(':');
// Loading this file drops the others, for this process and all that it starts. Every script that can start a program loads it (lib/sandbox-test.ts).
process.env.PATH = rooted(process.env.PATH ?? '', ':') || '/usr/bin:/bin';
if (process.env.LD_LIBRARY_PATH !== undefined) {
  process.env.LD_LIBRARY_PATH = rooted(process.env.LD_LIBRARY_PATH, /[:;]/); // ld.so takes both
  if (!process.env.LD_LIBRARY_PATH) delete process.env.LD_LIBRARY_PATH;
}
const isLink = (p: string) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
/** Where graph-assay's own PATH has the program `name`. Never the PATH that a tool gets, which can start with the tool's own folder. Without `at`,
 * `unclear` names an entry that could not be read, so that nobody can say that the program is not there. */
export function own(name: string): { at?: string; unclear?: string } {
  let unclear: string | undefined;
  for (const d of rooted(process.env.PATH ?? '', ':').split(':')) {
    const p = `${d}/${name}`; // not path.join: it would shorten `link/../bin` to another folder than the one that the system opens
    try { if (!fs.statSync(p).isFile()) continue; fs.accessSync(p, fs.constants.X_OK); return { at: p }; } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      // a link that leads nowhere is not "no such program": an upgrade replaces such links
      if (code === 'EACCES' || ((code === 'ENOENT' || code === 'ENOTDIR') && !isLink(p))) continue;
      unclear ??= `${p}: ${code}`;
    }
  }
  return { unclear };
}

export const SANDBOX_IMAGE = 'graph-assay-sandbox:1';
export const BACKENDS = ['unshare', 'docker', 'none'] as const;
export type Backend = (typeof BACKENDS)[number];
/** The image's Python, the only interpreter a venv may use under docker (unless mounted). */
export const IMAGE_PYTHON = '/usr/bin/python3.12';
/** How long a question to the system about its isolation may take. No answer by then ends the run, so it is long; it must end, so that nothing waits for a hung daemon. */
export const PROBE_MS = 30_000;
/** Host dirs the image has its own copy of: mounting one would replace the image's. */
const SYSTEM = new Set(['/', '/bin', '/sbin', '/lib', '/lib64', '/usr', '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/lib64', '/etc', '/tmp']);

/** The docker client's own environment, the same for every docker call: which daemon and config. */
export function dockerEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
  for (const [k, v] of Object.entries(process.env)) if (/^DOCKER_/.test(k) && v !== undefined) env[k] = v;
  env.DOCKER_CONFIG ??= path.join(os.homedir(), '.docker');
  return env;
}

/** What the system says about one kind of isolation. `absent`: it is certainly not there. `unclear`: there was no answer that can be used, so nobody knows. */
export type Probe = { is: 'works' } | { is: 'absent' | 'unclear'; why: string };
/** The namespaces that a probe asks for, by the names of their limits in LIMITS. */
type Namespace = 'user' | 'net' | 'mnt' | 'pid' | 'ipc';
const LIMITS = '/proc/sys/user';
const DENIED = ['Operation not permitted', 'Permission denied', 'Function not implemented'];
const answers = (steps: string[], and: string[] = []) => steps.flatMap((s) => [...DENIED, ...and].map((a) => `${s}: ${a}`));
/** Every text that means: this machine does not let the program make a sandbox. Whole texts, compared as they are, with the step that was refused: the same answer of the kernel
 * to another step (a mount that goes away, a program that cannot be started inside) says nothing about the sandbox. A real one that is missing here stops the run and shows
 * itself. `full`: no more namespaces, which is a no only while a limit is 0. `at` is the program's path, by which getopt names it, and `args` what it was given. */
const REFUSALS: Record<'unshare' | 'bwrap', (at: string, args: string[]) => { no: string[]; full: string[] }> = {
  // util-linux 2.34 to 2.42, and BusyBox 1.31 to 1.36 (Alpine), whose number stands for -r and -n
  unshare: (at) => {
    const make = ['unshare: unshare failed', 'unshare: unshare(0x50000000)']; const files = ['uid_map', 'gid_map', 'setgroups'].map((f) => `/proc/self/${f}`);
    const option = ['r', 'n'].flatMap((o) => [`${at}: invalid option -- '${o}'`, `${at}: unrecognized option: ${o}`]);
    return { no: [...answers(make, ['Invalid argument']), ...answers(['unshare: write error', ...files.flatMap((f) => [`unshare: write failed ${f}`, `unshare: cannot open ${f}`, `unshare: can't open '${f}'`])]),
      ...option, ...option.map((o) => `${o}\nTry 'unshare --help' for more information.`)], full: make.map((m) => `${m}: No space left on device`) };
  },
  // bubblewrap 0.4.1 to 0.11.2
  bwrap: (_, args) => { const given = args.slice(0, args.indexOf('--')); return {
    no: [...['create a', 'creating'].map((c) => `No permissions to ${c} new namespace, likely because the kernel does not allow non-privileged user namespaces. On e.g. debian this can be enabled with 'sysctl kernel.unprivileged_userns_clone=1'.`),
      'Creating new namespace failed, likely because the kernel does not support user namespaces.  bwrap must be installed setuid on such systems.', ...answers(['Creating new namespace failed'], ['Invalid argument']),
      ...answers(['setting up uid map', 'setting up gid map', 'error writing to setgroups', 'unshare user ns', ...['to look up lo', 'to create NETLINK_ROUTE socket', 'to bind NETLINK_ROUTE socket', 'RTM_NEWADDR', 'RTM_NEWLINK'].map((l) => `loopback: Failed ${l}`),
        'Failed to make / slave', 'Failed to mount tmpfs', 'Creating newroot failed', 'Creating oldroot failed', 'chdir /newroot', 'chdir base_path', 'chdir / (base path)', 'fchdir to oldroot', 'chdir /', 'setting up newroot bind', 'pivot_root', 'pivot_root(/newroot)', 'Failed to make old root rprivate', 'unmount old root', 'umount old root', "Can't mount proc on /newroot/proc", ...['/dev', ...given.filter((_, i) => given[i - 1] === '--tmpfs')].map((d) => `Can't mount tmpfs on /newroot${d}`), "Can't mount devpts on /newroot/dev/pts"]),
      'Unexpected capabilities but not setuid, old file caps config?', 'setuid use of bubblewrap is not supported in this build',
      ...given.filter((a) => a.startsWith('--')).flatMap((a) => [`Unknown option ${a}`, `The ${a} option is not permitted in setuid mode`])].map((l) => `bwrap: ${l}`),
    full: ['No space left on device', 'nesting depth or /proc/sys/user/max_*_namespaces exceeded (ENOSPC)'].map((l) => `bwrap: Creating new namespace failed: ${l}`) }; },
};
const tail = (s: string) => s.trim().split('\n').slice(-3).join(' | ').slice(0, 600);

/** Start graph-assay's own `name` with `args`, once and with a time limit that holds: SIGKILL, and an error or a signal is looked at before the exit code. */
export function question(name: string, args: string[], env: NodeJS.ProcessEnv, ms = PROBE_MS): { status: number; stdout: string; stderr: string } | { is: 'absent' | 'unclear'; why: string } {
  const p = own(name);
  if (!p.at) return p.unclear ? { is: 'unclear', why: `${name} cannot be looked up (${p.unclear})` } : { is: 'absent', why: `${name} is not on PATH` };
  const r = spawnSync(p.at, args, { env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', timeout: ms, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  const said = tail(r.stderr ?? ''); const why = (what: string) => ({ is: 'unclear' as const, why: `${p.at} ${what}${said ? `: ${said}` : ''}` });
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ETIMEDOUT') return why(`gave no answer in ${ms / 1000} s`);
  if (r.error) return why(`could not be asked (${code ?? r.error.message})`);
  if (r.signal || r.status === null) return why(`was ended by ${r.signal || 'a signal'}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
/** What a probe has started inside. Its word on stdout proves that it ran: a program file that an install left empty or cut short also ends with 0, in silence. When it cannot be started there, nobody knows. */
export const HELLO = ['echo', 'graph-assay'];
/** Try a program that isolates with `args`, which make it start HELLO. Only one of its REFUSALS, and nothing else with it, is a no. A full table of namespaces is one
 * only while the limit of a kind that this probe asks for is 0. */
export function tryNamespaces(name: keyof typeof REFUSALS, args: string[], asks: Namespace[], o: { env?: NodeJS.ProcessEnv; ms?: number; limits?: string } = {}): Probe {
  const r = question(name, args, o.env ?? process.env, o.ms); if ('is' in r) return r;
  if (r.status === 0) return r.stdout.trim() === HELLO[1] ? { is: 'works' } : { is: 'unclear', why: `${name} ended with 0, but ${HELLO.join(' ')} in it printed ${r.stdout.trim() ? `something else: ${tail(r.stdout)}` : 'nothing'}` };
  const { no, full } = REFUSALS[name](own(name).at ?? name, args); const is = (texts: string[]) => !r.stdout && texts.some((l) => r.stderr === `${l}\n`);
  const zero = () => asks.some((n) => { try { return fs.readFileSync(path.join(o.limits ?? LIMITS, `max_${n}_namespaces`), 'utf8').trim() === '0'; } catch { return false; } });
  const lasting = r.status === 1 && (is(no) || (is(full) && zero()));
  return { is: lasting ? 'absent' : 'unclear', why: `${name} ended with ${r.status}${r.stderr.trim() ? `: ${tail(r.stderr)}` : ''}` };
}
/** Every answer by which Docker says that this user may not use the socket `p`, as the real clients give it: 29; 25 to 28, which send a ping first; 20.10 to 24. The client's
 * own warning may come first, about a settings file that it may not read (`sudo docker` leaves one): in two forms, from 26 on and before. */
const shutAnswers = (p: string, settings: string) => {
  const host = `http://${encodeURIComponent(p)}`; const list = `${host}/v1.24/images/json?filters=${encodeURIComponent(JSON.stringify({ reference: { [SANDBOX_IMAGE]: true } }))}`;
  const old = [`Head "${host}/_ping"`, `Get "${list}"`, `Get ${list}`].flatMap((request) => DENIED.slice(0, 2).map((d) => `permission denied while trying to connect to the Docker daemon socket at unix://${p}: ${request}: dial unix ${p}: connect: ${d.toLowerCase()}\n`));
  const first = ['', ...['', `${settings}: `].map((f) => `WARNING: Error loading config file: ${f}open ${settings}: permission denied\n`)];
  return [`permission denied while trying to connect to the docker API at unix://${p}\n`, ...old, ...old.map((l) => `Got ${l}`)].flatMap((l) => first.map((w) => w + l));
};
/** Whether `said` is such an answer, and true: the system is asked about the socket that it names. Only a name of plain characters counts, which Go and encodeURIComponent() write in the same way. */
const shut = (said: string, env: Record<string, string>) => {
  const p = / at unix:\/\/(\/[\w./-]+)(?=[:\n])/.exec(said)?.[1]; if (!p || !shutAnswers(p, path.join(env.DOCKER_CONFIG, 'config.json')).includes(said)) return false;
  try { if (!fs.statSync(p).isSocket()) return false; } catch { return false; }
  try { fs.accessSync(p, fs.constants.W_OK); return false; } catch (e) { return ['EACCES', 'EPERM'].includes((e as NodeJS.ErrnoException).code!); }
};
/** Ask Docker for the sandbox image. `image ls` tells an image that is not there (exit 0) from a daemon that does not answer; `image inspect` does not. As a table
 * it has a heading, also without an image, so silence is no answer. */
export function askDocker(ms?: number): Probe {
  const env = dockerEnv(); const r = question('docker', ['image', 'ls', '--format', 'table {{.ID}}', SANDBOX_IMAGE], env, ms); if ('is' in r) return r;
  if (r.status === 0 && /^IMAGE ID\n[0-9a-f]{12,}\n/.test(r.stdout)) return { is: 'works' };
  if (r.status === 0 && r.stdout === 'IMAGE ID\n') return { is: 'absent', why: `docker has no image ${SANDBOX_IMAGE} (tools/setup.sh)` };
  if (r.status === 1 && !r.stdout && shut(r.stderr, env)) return { is: 'absent', why: 'this user may not use docker' };
  return { is: 'unclear', why: `docker ended with ${r.status}: ${tail(r.stderr) || tail(r.stdout) || 'it said nothing'}` };
}
/** The first kind that works, asked in this order. One that is certainly not there is passed over. One without a usable answer ends the choice: a weaker kind is
 * never taken because a question had no answer (SECURITY.md). Null when none is there. */
export function choose<K extends string>(kinds: [K, () => Probe][], what: 'tool' | 'indexer', setting: string): { kind: K | null; without: string[] } {
  const without: string[] = [];
  for (const [kind, ask] of kinds) {
    const p = ask(); if (p.is === 'works') return { kind, without };
    if (p.is === 'unclear') throw new NoAnswer(`cannot tell whether ${kind} can isolate here, so no ${what} was started: ${p.why.slice(0, 1500)}. Repair it, or choose a kind yourself: ${setting}=none runs without isolation (SECURITY.md)`);
    without.push(p.why);
  }
  return { kind: null, without };
}
/** The system gave no usable answer about its isolation. Not a fault of a tool or of a repository. The text fits into a variable of the environment. */
export class NoAnswer extends Error { constructor(why: string) { super(why.replaceAll('\0', '').slice(0, 4000)); } }

let chosen: Backend | Error | undefined;
/** The isolation in use, chosen once per process (GRAPH_ASSAY_ISOLATION, else the first that works). Throws, each time, when that cannot be told. */
export function backend(ms?: number): Backend {
  if (chosen instanceof Error) throw chosen;
  if (chosen) return chosen;
  const forced = process.env.GRAPH_ASSAY_ISOLATION;
  if (forced) {
    if (!(BACKENDS as readonly string[]).includes(forced)) throw new Error(`GRAPH_ASSAY_ISOLATION must be one of ${BACKENDS.join(', ')}; got ${forced}`);
    return (chosen = forced as Backend);
  }
  try {
    const { kind } = choose<Backend>([['unshare', () => tryNamespaces('unshare', ['-rn', ...HELLO], ['user', 'net'], { ms })], ['docker', () => askDocker(ms)]], 'tool', 'GRAPH_ASSAY_ISOLATION');
    if (kind) return (chosen = kind);
  } catch (e) { throw (chosen = e as Error); }
  console.error(`[graph-assay] no isolation: unshare -rn does not work here and the ${SANDBOX_IMAGE} image is not usable (tools/setup.sh); subjects index with network access (SECURITY.md)`);
  return (chosen = 'none');
}
/** Tests only: forget the cached choice. */
export const resetBackend = () => { chosen = undefined; };
export const isolated = () => backend() !== 'none';
const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
/** Extra read-only mounts for the docker backend (GRAPH_ASSAY_SANDBOX_RO). */
export const extraRo = () => (process.env.GRAPH_ASSAY_SANDBOX_RO ?? '').split(':').filter(Boolean).map((p) => path.resolve(p));

export type RunOptions = {
  /** For runTool(): argv[0] is graph-assay's own Node and argv[1] the tool's file. */ node?: boolean;
  cwd: string; env: Record<string, string>; timeoutMs: number; nice?: boolean; maxBuffer?: number;
  /** Paths the process may write (its HOME, its own output dirs): nested inside an `ro` path is fine. */ rw: string[];
  /** Paths it must read besides the executable (mounted by itself): the indexed dir, the subject's install. */ ro: string[];
  /** The executable is a Python venv's script: mount the venv and check its interpreter. */ venv?: boolean;
  /** Refuse to run without isolation. */ require?: boolean;
};
type ProcessResult = { status: number | null; signal: ReturnType<typeof spawnSync>['signal']; stdout: string; stderr: string; error?: Error; timedOut?: boolean };
export type RunResult = ProcessResult & { isolation: Backend };
/** A tool was not started: no sandbox, a refusal of ours, or an install that cannot be executed. That says nothing about the tool (SPEC §8). */
export class NotStarted extends Error {}
const failed = (how: Backend, stderr: string): RunResult => ({ status: 1, signal: null, stdout: '', stderr: `[graph-assay] ${stderr}`, isolation: how });

/** What runs first in the sandbox: it reads a random mark, says that it is there, and turns into the tool, or says that it could not. The mark comes on
 * standard input. As an argument or in the environment the tool could read it, and claim itself that it was never started.
 * - without the whole mark, or where it cannot print the line, it does not start the tool.
 * - shopt: bash needs it to come back from a failed exec. In another shell that name could be a program of the tool's, on its PATH.
 * - $1: graph-assay's own Node, when it is what starts the tool there. One that misses a library in the image would start, and only then end.
 * - the loop: in Docker standard error is a pipe, which the tool could open again and take the mark out of. It takes its own line back until Docker has
 *   read it. Without a sandbox it is a socket, which cannot be opened again.
 * - the tool's standard input is /dev/null, and its environment has nothing that this shell added. */
const STARTER = `
IFS= read -r mark && [ \${#mark} = 32 ] || { echo 'no mark on standard input' >&2; exit 1; }
node=$1; shift
trap 'printf "%s not executed\\n" "$mark" >&2' EXIT; case $(command -v shopt) in shopt) shopt -s execfail;; esac
[ -z "$node" ] || "$node" -e 0 < /dev/null > /dev/null || exit 1
tries=0
while printf '%s here\\n' "$mark" >&2 || exit 1; [ -p /proc/$$/fd/2 ] && [ -n "$(/bin/dd if=/proc/$$/fd/2 iflag=nonblock bs=64 count=1 2>/dev/null)" ]; do
  tries=$((tries+1)); [ $tries -lt 5000 ] || exit 1
done
unset PWD OLDPWD SHLVL; exec "$@" < /dev/null; exit`;
const starter = (argv: string[], node: boolean) => ['/bin/sh', '-c', STARTER, 'sh', node ? argv[0] : '', ...argv];
let starts = 0; // how many tools runTool() has seen start in this process

/** run() for a tool's `first` run on a repository: throws NotStarted unless the sandbox shows that the tool was started. A later run is run() alone: the
 * tool has written its HOME and its output by then, so it can be the cause when that one does not start. */
export function runTool(argv: string[], o: RunOptions, first: boolean): RunResult {
  if (!first) return run(argv, o);
  const file = argv[o.node ? 1 : 0]; if (!fs.existsSync(file)) throw new NotStarted(`[graph-assay] no build at ${file}`);
  const mark = randomBytes(16).toString('hex'); const here = `${mark} here\n`; const not = `${mark} not executed\n`;
  const r = run(argv, { ...o, maxBuffer: (o.maxBuffer ?? MAX_BUFFER) + here.length }, mark);
  const stderr = r.stderr.replace(here, '').replace(not, '');
  if (!r.stderr.includes(here) || r.stderr.includes(not)) {
    const end = r.status !== null ? `exit ${r.status}` : r.error?.message ?? `ended by ${r.signal}`;
    throw new NotStarted(stderr.startsWith('[graph-assay] ') ? stderr : `[graph-assay] the sandbox (${r.isolation}) did not start ${path.basename(file)}: ${end}: ${stderr.trim().slice(-600)}`);
  }
  starts++;
  return { ...r, stderr };
}

/** An adapter's index(): on a `first` run, a failure or an exception before the tool was started is NotStarted. */
export function firstRun<T extends { ok: boolean; output: string }>(first: boolean, index: () => T): T {
  const before = starts; const none = () => first && starts === before;
  let r: T;
  try { r = index(); } catch (e) {
    if (!none() || e instanceof NotStarted) throw e;
    const { message } = e as Error; throw new NotStarted(message.startsWith('[graph-assay] ') ? message : `[graph-assay] ${message}`);
  }
  if (!r.ok && none()) throw new NotStarted(r.output);
  return r;
}

/** The exit code of an adapter's `index` command when the tool was started and failed. Nothing else ends with it by itself: Node has 1 to 14, GNU time
 * and docker 125 to 127. */
export const TOOL_FAILED = 100;
/** An adapter's `index` command, for oracle/run.sh. Exit 0: a graph. TOOL_FAILED: the tool's failure, whatever went wrong here after its start; its own exit
 * code goes into the file that GRAPH_ASSAY_INDEX_EXIT names, for the reason alone. 4: the tool was not started. */
export function indexCommand(index: () => { ok: boolean; status: number | null; output: string }): never {
  let code = 0; let own = 1; let said: string;
  try { const r = index(); said = r.output; if (!r.ok) { code = TOOL_FAILED; own = r.status || 1; } } catch (e) {
    code = starts ? TOOL_FAILED : 4; said = `${(starts && (e as Error).stack) || (e as Error).message}\n`;
  }
  try { process.stdout.write(said); } catch { /* the log alone */ }
  const file = process.env.GRAPH_ASSAY_INDEX_EXIT;
  // the tool may have put a link, a folder or a pipe there
  if (code === TOOL_FAILED && file) try { fs.rmSync(file, { recursive: true, force: true }); fs.writeFileSync(file, `${own}\n`, { flag: 'wx' }); } catch { /* the reason alone */ }
  process.exit(code);
}

const RELAY = path.join(import.meta.dirname, 'sandbox-relay.ts');
const MAX_BUFFER = 64 << 20;
type ProcessOptions = Pick<RunOptions, 'cwd' | 'env' | 'timeoutMs' | 'maxBuffer'> & { input?: string };
const spawn = (argv: string[], o: ProcessOptions): ProcessResult => {
  const r = spawnSync(argv[0], argv.slice(1), { cwd: o.cwd, env: o.env, encoding: 'utf8', maxBuffer: o.maxBuffer ?? MAX_BUFFER, timeout: o.timeoutMs, input: o.input });
  return { status: r.status, signal: r.signal, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
};

/** Run a command with its own process group so the timeout reaches its workers too.
 * The command supplies any isolation it needs. See sandbox-relay.ts for signal handling. */
export function runBounded(argv: string[], o: ProcessOptions): ProcessResult {
  if (!(o.timeoutMs > 0)) return spawn(argv, o);
  // NODE_* variables are for the command. They must not affect the relay.
  const relayEnv = { ...Object.fromEntries(Object.entries(o.env).filter(([k]) => !k.startsWith('NODE_'))), NODE_NO_WARNINGS: '1' };
  const r = spawnSync(process.execPath, [RELAY, String(o.timeoutMs), ...argv],
    { cwd: o.cwd, env: { ...relayEnv, GRAPH_ASSAY_RELAY_ENV: JSON.stringify(o.env) }, encoding: 'utf8', maxBuffer: o.maxBuffer ?? MAX_BUFFER, timeout: o.timeoutMs + 15_000, input: o.input, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  let res: { code?: number | null; signal?: ProcessResult['signal']; error?: string; errno?: string | null; timedOut?: boolean } | null = null;
  try { res = JSON.parse(String(r.output?.[3] ?? '')); } catch { /* the relay itself died: report it */ }
  const base = { stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  const errorCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  // No result: spawnSync stopped the relay or the relay failed. Exit 0 without one means the relay was told to stop.
  if (!res) return { ...base, status: r.status === 0 ? null : r.status, signal: r.signal ?? (r.status === 0 ? 'SIGTERM' : null), error: r.error, timedOut: errorCode === 'ETIMEDOUT' };
  if (res.error) return { ...base, status: null, signal: null, error: Object.assign(new Error(res.error), { code: res.errno ?? undefined }) };
  // spawnSync stopped it (its backstop, maxBuffer): a failure even when the relay's result arrived (V2).
  if (['ETIMEDOUT', 'ENOBUFS'].includes(errorCode ?? ''))
    return { ...base, status: null, signal: r.signal ?? 'SIGTERM', error: r.error, timedOut: errorCode === 'ETIMEDOUT' };
  return { ...base, status: res.code ?? null, signal: res.signal ?? null, error: r.error, timedOut: res.timedOut };
}

/**
 * Git takes a directory without .git for a repository when it holds HEAD, objects and refs, and then obeys the
 * config beside them, which can name programs to run. An indexed directory must not have that say. git (2.38 or
 * newer) refuses such a directory, before it reads the config, with this setting, and takes the setting only from
 * places the directory does not control: SAFE_GIT is for a git command this repository starts on a directory it
 * did not make, prepareHome() for the git commands a measured tool starts.
 * A directory with a .git of its own names programs too, and an indexer or tool that ran there may have written them (#388):
 * a file monitor and hooks are turned off here. No setting turns off the filters it can name, so diff, checkout, add and rm
 * are not for a checkout that something else could write.
 */
export const SAFE_GIT = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
const HOME_GITCONFIG = '[safe]\n\tbareRepository = explicit\n';

/**
 * Write the git settings of a run into its HOME (a file, since a measured tool may drop GIT_* variables). Whatever
 * is at `<home>/.gitconfig` is replaced, never followed: an earlier run could write there. Returns why it could
 * not, or null. A HOME that resolves outside the writable paths `rw` although it is reached through them is an error
 * (an earlier run could have made it a link); one that is nowhere in them is not this run's to write.
 */
export function prepareHome(home: string | undefined, rw: string[]): string | null {
  if (!home) return null;
  const h = path.resolve(home);
  if (!rw.some((w) => within(w, h))) {
    let reached = rw.some((w) => `${h}/`.startsWith(`${path.resolve(w)}/`)); // by name, when the writable path is now a link that leads nowhere
    for (let d = path.dirname(h); d !== path.dirname(d); d = path.dirname(d)) reached ||= rw.some((w) => within(w, d));
    return reached ? `HOME ${h} leads outside the paths this run may write` : null;
  }
  const file = path.join(h, '.gitconfig');
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st?.isDirectory()) remove(file); else if (st) fs.unlinkSync(file);
    fs.writeFileSync(file, HOME_GITCONFIG, { flag: 'wx' });
    return null;
  } catch (e) { return `cannot write ${file} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`; }
}

/** Run `argv` (absolute executable first) under the chosen isolation. With a `mark`, STARTER comes first (runTool). */
export function run(argv: string[], o: RunOptions, mark: string | null = null): RunResult {
  const how = backend();
  const at = Object.fromEntries([...(o.nice && how !== 'docker' ? ['nice'] : []), ...(how === 'none' ? [] : [how])].map((n) => [n, own(n).at]));
  const lost = Object.keys(at).find((n) => !at[n]); if (lost) return failed(how, `${lost} is not on PATH`);
  const nice = at.nice ? [at.nice, '-n', '10'] : [];
  if (how === 'none' && o.require) return failed(how, 'refusing to run without isolation: unshare -rn does not work here and the sandbox image is not built (tools/setup.sh); see SECURITY.md');
  // a relative HOME is the caller's: the tool can run in another directory, where it would name another one
  if (o.env.HOME) o = { ...o, env: { ...o.env, HOME: path.resolve(o.env.HOME) } };
  const home = prepareHome(o.env.HOME, o.rw);
  if (home) return failed(how, home);
  const input = mark === null ? undefined : `${mark}\n`;
  const cmd = mark === null ? argv : starter(argv, false); // outside Docker this process runs on that Node already
  if (how === 'unshare') return { ...runBounded([...nice, at.unshare!, '-rn', ...cmd], { ...o, input }), isolation: how };
  if (how === 'none') return { ...runBounded([...nice, ...cmd], { ...o, input }), isolation: how };
  const plan = dockerPlan(argv, o, `graph-assay-${process.pid}-${randomBytes(4).toString('hex')}`, mark !== null);
  if ('error' in plan) return failed(how, plan.error);
  const r = spawn([at.docker!, ...plan.args], { ...o, env: plan.clientEnv, input });
  // A timeout kills the docker client, not the container: remove it (the inner timeout bounds it anyway).
  if (r.signal || r.error) spawnSync(at.docker!, ['rm', '-f', plan.name], { stdio: 'ignore', env: dockerEnv(), timeout: 30_000 });
  return { ...r, isolation: how };
}

/**
 * The `docker run` arguments and the docker client's environment for one isolated process (exported
 * for the hermetic tests), or why it cannot run. Each mount binds the path's real source to the path
 * the caller gave (and to the real path, when they differ), so args and env that name the given paths
 * work inside. `--mount` refuses a missing source where `--volume` would create a root-owned one.
 * The subject's environment travels by name (`--env K`), its values in the client's environment, so
 * they are not on the docker command line.
 */
export function dockerPlan(argv: string[], o: RunOptions, name: string, marked = false): { args: string[]; clientEnv: Record<string, string>; name: string } | { error: string } {
  const uid = process.getuid?.() ?? 0; const gid = process.getgid?.() ?? 0;
  const exe = real(argv[0]);
  const ro = [...o.ro, ...extraRo()];
  if (o.venv && fs.existsSync(argv[0])) {
    const v = venvOf(argv[0]);
    if (v.error) return { error: v.error };
    if (v.root) ro.push(v.root);
  }
  // A rw dir whose parent lies inside a ro mount (an output dir in the repo) must be a plain directory:
  // a link the repo tracks there (`.codegraph -> .`, `-> .git`, `-> ~`) would mount its target
  // read-write (#52). Real paths on both sides, so neither may be named through a link to dodge it.
  for (const w of o.rw) {
    const parent = real(path.dirname(path.resolve(w)));
    if (!ro.some((r) => { const rr = real(r); return parent === rr || parent.startsWith(`${rr}/`); })) continue;
    const st = fs.lstatSync(w, { throwIfNoEntry: false });
    if (!st?.isDirectory()) return { error: `refusing to mount ${w} read-write: inside a read-only mount it must be a plain directory, not a link (one the repository tracks?) or a file` };
  }
  const binds = new Map<string, { src: string; ro: boolean }>(); // dst -> source
  let clash = '';
  const add = (p: string, readOnly: boolean) => {
    const src = real(p);
    for (const dst of new Set([path.resolve(p), src])) {
      if (binds.has(dst) && binds.get(dst)!.ro !== readOnly) clash ||= dst;
      binds.set(dst, { src, ro: readOnly });
    }
  };
  for (const p of o.rw) add(p, false);
  for (const p of ro) add(p, true);
  if (clash) return { error: `refusing to mount ${clash} both read-only and read-write` };
  // the executable by itself (never its whole directory), unless a mount already holds it
  if (![...binds.keys()].some((d) => exe === d || exe.startsWith(`${d}/`))) binds.set(exe, { src: exe, ro: true });
  // a parent before anything mounted inside it (a rw output dir inside the ro repo), whatever the order given
  const depth = (d: string) => d.split('/').length;
  const ordered = [...binds].sort(([a], [b]) => depth(a) - depth(b));
  // --mount is comma-separated: a `,` (or `"`, or a newline) in a path would end the field and could
  // add options (a second source=), so such a path is refused rather than quoted.
  const unsafe = [...binds].flatMap(([d, b]) => [d, b.src]).filter((p) => /[,"\n\r]/.test(p));
  if (unsafe.length) return { error: `refusing to mount a path with a comma, quote or line break: ${JSON.stringify(unsafe[0])}` };
  const shadow = [...binds.keys()].filter((d) => SYSTEM.has(d));
  if (shadow.length) return { error: `refusing to mount ${shadow.join(', ')} over the sandbox image's own` };
  // TMPDIR must be writable inside: one outside the mounts moves under the sandbox HOME (or /tmp).
  const env = { ...o.env };
  const writable = (p: string) => [...binds].some(([d, b]) => !b.ro && (p === d || p.startsWith(`${d}/`)));
  if (env.TMPDIR && !writable(path.resolve(env.TMPDIR))) {
    env.TMPDIR = env.HOME && writable(path.resolve(env.HOME)) ? path.join(env.HOME, 'tmp') : '/tmp';
    if (env.TMPDIR !== '/tmp') fs.mkdirSync(env.TMPDIR, { recursive: true });
  }
  // after the caller's own timeout, which removes it first; none when the caller sets none (0 or unset)
  // by their full path, as the tool's folder can come first on the container's PATH
  const bound = o.timeoutMs > 0 ? ['/usr/bin/timeout', '-k', '10', String(Math.ceil(o.timeoutMs / 1000) + 5)] : [];
  // DOCKER_* configure the client (dockerEnv), never the subject
  const passed = Object.keys(env).filter((k) => k !== 'PATH' && !/^DOCKER_/.test(k));
  return {
    name,
    clientEnv: { ...Object.fromEntries(passed.map((k) => [k, env[k]])), ...dockerEnv() },
    args: ['run', '--rm', ...(marked ? ['-i'] : []), '--init', '--pull', 'never', '--name', name, '--label', 'graph-assay.sandbox=1', '--network', 'none', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--read-only', '--tmpfs', '/tmp', '--pids-limit', '4096', '--user', `${uid}:${gid}`,
      '--workdir', path.resolve(o.cwd),
      ...ordered.flatMap(([dst, b]) => ['--mount', `type=bind,source=${b.src},target=${dst}${b.ro ? ',readonly' : ''}`]),
      ...(env.PATH ? ['--env', `PATH=${env.PATH}`] : []), ...passed.flatMap((k) => ['--env', k]),
      SANDBOX_IMAGE, ...bound, ...(o.nice ? ['/usr/bin/nice', '-n', '10'] : []), ...(marked ? starter([exe, ...argv.slice(1)], o.node === true) : [exe, ...argv.slice(1)])],
  };
}

/**
 * The venv a script belongs to (`<venv>/bin/<script>` with `<venv>/pyvenv.cfg`) and, under docker,
 * whether its interpreter runs there. Every hop of `bin/python3`'s link chain must exist inside the
 * container: inside the venv, the image's /usr/bin/python3.12 itself, or under a GRAPH_ASSAY_SANDBOX_RO
 * prefix. Resolving the whole chain on the host is not enough: `bin/python3 -> /usr/bin/python3 ->
 * python3.12` ends at the image's Python, but the image has no /usr/bin/python3 (pyvenv.cfg can disagree
 * too). A venv made from another Python gets a message instead of an opaque exec failure.
 */
export function venvOf(script: string): { root: string | null; error: string | null } {
  // A venv made through a symlinked path keeps that path in its scripts: the root is the venv as the
  // caller reached it (mounted there and at its real path), else as the script really lives.
  const given = path.dirname(path.dirname(path.resolve(script))); const reallyAt = path.dirname(path.dirname(real(script)));
  const d = fs.existsSync(path.join(given, 'pyvenv.cfg')) ? given : reallyAt;
  if (!fs.existsSync(path.join(d, 'pyvenv.cfg'))) return { root: null, error: null };
  // only what dockerPlan mounts: the venv root (at the path it was reached by and its real path)
  const mounted = [d, real(d), ...extraRo().flatMap((m) => [path.resolve(m), real(m)])];
  const inside = (p: string) => p === IMAGE_PYTHON || mounted.some((m) => p === m || p.startsWith(`${m}/`));
  let p = ['python3', 'python'].map((x) => path.join(d, 'bin', x)).find((x) => fs.lstatSync(x, { throwIfNoEntry: false }));
  const why = (at: string) => ({ root: d, error: `the docker sandbox has no Python at ${at}, which the venv ${d} uses: re-run tools/setup.sh where ${IMAGE_PYTHON} exists, or mount that Python's prefix with GRAPH_ASSAY_SANDBOX_RO` });
  if (!p) return why('(none found)');
  for (let hop = 0; hop < 40; hop++) {
    if (!inside(p)) return why(p);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) return why(`${p} (a dangling link)`);
    if (!st.isSymbolicLink()) return { root: d, error: null };
    p = path.resolve(path.dirname(p), fs.readlinkSync(p));
  }
  return why(`${p} (a link loop)`);
}

/**
 * Whether `p` stays inside `root` once every link is followed (`p` itself need not exist yet). A
 * sandboxed subject had write access to its mounts, so the host must not follow a link it may have
 * planted there to another host path when it reads or writes the subject's output afterwards.
 */
export function within(root: string, p: string, r = real(root)) {
  let t: string;
  try {
    // a link that cannot be followed (dangling, a loop, no permission) counts as outside
    if (fs.lstatSync(p, { throwIfNoEntry: false })) t = fs.realpathSync(p);
    else {
      // missing: its nearest existing ancestor, resolved, plus the rest (which holds no link yet)
      let a = path.isAbsolute(p) ? p : `${process.cwd()}/${p}`; const rest: string[] = [];
      while (!fs.lstatSync(a, { throwIfNoEntry: false })) { rest.unshift(path.basename(a)); if (path.dirname(a) === a) return false; a = path.dirname(a); }
      // a `..` after a missing dir can step back into an existing one, through links joining cannot see
      if (rest.includes('..')) return false;
      t = path.join(fs.realpathSync(a), ...rest);
    }
  } catch { return false; }
  return t === r || t.startsWith(`${r}/`);
}
/**
 * Why the tool-writable tree at `p` must not be touched, or null: any entry in it (or `p` itself) that
 * is not a plain file or directory (a link, FIFO, socket or device). The sandboxed tool could write
 * there, so the host checks the whole tree once, after the run and before it opens anything in it,
 * instead of guarding each path it opens (SQLite alone opens -wal, -shm and -journal files beside a
 * database). A missing `p` is fine: the caller reports a missing output its own way.
 */
export function vet(p: string): string | null {
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isDirectory()) {
      for (const e of fs.readdirSync(p)) { const bad = vet(path.join(p, e)); if (bad) return bad; }
      return null;
    }
  } catch (e) {
    // a tree the tool made too deep (ENAMETOOLONG) or unreadable (EACCES) is a failed index, not a throw
    return `[graph-assay] cannot check ${p} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); the indexed tool's output is not read`;
  }
  return st.isFile() ? null : `[graph-assay] ${p} is ${st.isSymbolicLink() ? 'a link' : 'not a plain file'}; the indexed tool's output must hold only files and directories, so it is not read`;
}
/** vet() for each of `trees`: the first problem, or null. */
export const vetAll = (...trees: string[]) => trees.map(vet).find(Boolean) ?? null;

/**
 * Remove a temp tree the sandboxed tool could write (its HOME): it may have left a directory it made
 * unreadable (mode 000), which rmSync cannot descend. Such dirs get their owner bits back, then it
 * retries. This changes nothing outside `p`: no link is followed, `p` itself included, and only
 * directories change mode. A file needs no mode of its own to be deleted, and it can be a hard link to one elsewhere.
 * The run must be over: a process still writing in `p` could put a link where find has just seen a directory.
 */
export function remove(p: string) {
  // with a trailing `/` or `/.`, a link would be the directory it leads to
  const at = p.replace(/(?<=[^/])(?:\/\.?)+$/, '');
  // `..` names no entry of its own, and after a link it is a directory outside
  if (/(?:^|\/)\.\.?$/.test(at)) { console.error(`[graph-assay] could not remove ${p}`); return; }
  try { fs.rmSync(at, { recursive: true, force: true }); return; } catch { /* below */ }
  // `find -execdir` changes each dir before it enters it and, like `rm -rf`, descends by directory handle, so a tree
  // too deep for one path (ENAMETOOLONG) goes too. -execdir refuses a PATH with relative parts, so it gets a fixed one.
  // The path is not normalized: `..` after a link is the parent of the link's target, for find as for rm.
  spawnSync('find', [at.startsWith('/') ? at : `./${at}`, '-type', 'd', '!', '-perm', '-700', '-execdir', 'chmod', 'u+rwx', '--', '{}', ';'], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
  spawnSync('rm', ['-rf', '--', at], { stdio: 'ignore' });
  // cleanup never replaces the caller's result: what is left is reported, not thrown
  if (fs.lstatSync(at, { throwIfNoEntry: false })) console.error(`[graph-assay] could not remove ${p}`);
}

/**
 * Prepare `p`, a tool's output dir inside the indexed repo, before it is mounted read-write: a plain
 * directory made by the host. A link or file the repository tracks there is removed (the entry, never
 * its target), so its target is never mounted; `fresh` also empties a directory (output an earlier run
 * or the repository left). The repo dir must exist: no index of a dir that is not there. Returns why
 * it could not, or null.
 */
export function outputDir(p: string, fresh = false): string | null {
  try {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    const keep = st?.isDirectory() && !fresh;
    if (st && !keep) remove(p); // also a tree an earlier run left unreadable or too deep
    if (!keep) fs.mkdirSync(p);
    return null;
  } catch (e) {
    return `[graph-assay] cannot prepare ${p} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
  }
}

/** `p` if it stays inside `root` (within()), else an Error naming it. */
export function confined(root: string, p: string) {
  if (!within(root, p)) throw new Error(`[graph-assay] ${p} leads outside ${root}; refusing to follow it (a link left by the indexed tool?)`);
  return p;
}
