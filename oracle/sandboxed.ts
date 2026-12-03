// Run one SCIP indexer isolated (#8, SECURITY.md), over the host's own toolchain so its index is the one
// an unisolated run makes. The first of these that works, or GRAPH_ASSAY_INDEX_ISOLATION=bwrap|unshare|none:
//   bwrap    bubblewrap: the host filesystem read-only, $HOME and /tmp empty and writable (thrown away after)
//            except the paths given here (--ro read-only, --rw writable), its own network (loopback only), PID and IPC namespaces.
//            The indexer sees the same compilers, interpreters and packages as the host, and none of the
//            user's files it was not given (~/.ssh, credentials, other repositories).
//   unshare  `unshare -rn`: no network; the indexer keeps the user's file permissions.
//   none     no isolation, with a warning (macOS, or neither works).
// --memory caps it through a systemd user scope (MemoryMax, no swap) where `systemd-run --user` works.
// This is the pattern of modelbench's bench/review/sandbox.py. On Ubuntu 24.04 bwrap needs an AppArmor
// profile that grants it user namespaces (SECURITY.md).
//
//   node oracle/sandboxed.ts [--ro P]... [--rw P]... [--env K=V]... [--memory 16g] [--nice] -- /abs/exe args...
//
// The indexer sees PATH, HOME, locale and TZ from the caller, and each --env on top. Its output streams through;
// the exit status is its own (1 when it was killed). The isolation used goes to stderr first, so the
// indexer's log records it.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';

const PASS_ENV = /^(PATH|HOME|LANG|LC_[A-Z]+|TZ)$/;
export const BACKENDS = ['bwrap', 'unshare', 'none'] as const;
export type Backend = (typeof BACKENDS)[number];

export function parse(args: string[]) {
  const o = { ro: [] as string[], rw: [] as string[], env: {} as Record<string, string>, memory: undefined as string | undefined, nice: false, argv: [] as string[] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const val = () => { const v = args[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === '--') { o.argv = args.slice(i + 1); break; }
    else if (a === '--ro') o.ro.push(path.resolve(val()));
    else if (a === '--rw') o.rw.push(path.resolve(val()));
    else if (a === '--env') { const v = val(); const eq = v.indexOf('='); if (eq < 1) throw new Error(`--env takes K=V; got ${v}`); o.env[v.slice(0, eq)] = v.slice(eq + 1); }
    else if (a === '--memory') { const m = val(); if (!/^[1-9][0-9]*[kmgKMG]?$/.test(m)) throw new Error(`--memory takes a size such as 16g; got ${m}`); o.memory = m.toUpperCase(); }
    else if (a === '--nice') o.nice = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.argv.length || !path.isAbsolute(o.argv[0])) throw new Error('give the indexer after `--`, its executable as an absolute path');
  return o;
}

const works = (cmd: string[]) => spawnSync(cmd[0], cmd.slice(1), { stdio: 'ignore', timeout: 10_000 }).status === 0;
export function backend(): Backend {
  const forced = process.env.GRAPH_ASSAY_INDEX_ISOLATION;
  if (forced) {
    if (!(BACKENDS as readonly string[]).includes(forced)) throw new Error(`GRAPH_ASSAY_INDEX_ISOLATION must be one of ${BACKENDS.join(', ')}; got ${forced}`);
    return forced as Backend;
  }
  if (works(['bwrap', '--ro-bind', '/', '/', '--unshare-net', 'true'])) return 'bwrap';
  if (works(['unshare', '-rn', 'true'])) return 'unshare';
  return 'none';
}

const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
/** A path that is $HOME, /tmp or one of their ancestors (`/`, `/home`) is never bound: it would undo the hiding. */
const hides = (p: string) => [os.homedir(), '/tmp'].some((h) => h === p || h.startsWith(p === '/' ? '/' : `${p}/`));

/** bubblewrap's arguments: the host read-only, $HOME and /tmp empty, then each given path (and its real
 * path, when a link leads there) bound back, parents before children, writable ones writable. */
export function bwrapArgs(o: { ro: string[]; rw: string[]; cwd: string }, argv: string[]): string[] {
  const binds = new Map<string, boolean>(); // path -> writable
  for (const [list, rw] of [[o.ro, false], [o.rw, true]] as const) {
    for (const p of list) for (const q of new Set([p, real(p)])) if (!hides(q) && fs.existsSync(q)) binds.set(q, rw || binds.get(q) === true);
  }
  const ordered = [...binds].sort(([a], [b]) => a.split('/').length - b.split('/').length);
  // /run empty too: the user's session bus there (/run/user/<uid>/bus) would let the indexer start a process
  // outside the sandbox (`systemd-run --user`), and the docker socket is root-equivalent
  return ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', os.homedir(),
    ...ordered.flatMap(([p, rw]) => [rw ? '--bind' : '--ro-bind', p, p]),
    '--unshare-net', '--unshare-ipc', '--unshare-pid', '--die-with-parent', '--new-session', '--chdir', o.cwd, '--', ...argv];
}

if (isMain(import.meta.url)) {
  let o: ReturnType<typeof parse>; let how: Backend;
  try { o = parse(process.argv.slice(2)); how = backend(); } catch (e) { console.error(`sandboxed.ts: ${(e as Error).message}`); process.exit(2); }
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => PASS_ENV.test(k) && v !== undefined)) as Record<string, string>, ...o.env };
  let cmd = how === 'bwrap' ? ['bwrap', ...bwrapArgs({ ...o, cwd: process.cwd() }, o.argv)] : how === 'unshare' ? ['unshare', '-rn', ...o.argv] : o.argv;
  if (o.nice) cmd = ['nice', '-n', '10', ...cmd];
  // systemd-run reaches the user's manager through the session bus; the indexer never gets its address
  const scoped = o.memory && works(['systemd-run', '--user', '--scope', '--quiet', 'true']);
  const bus = Object.fromEntries(['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
  if (scoped) cmd = ['systemd-run', '--user', '--scope', '--quiet', '-p', `MemoryMax=${o.memory}`, '-p', 'MemorySwapMax=0', '--',
    'env', '-u', 'XDG_RUNTIME_DIR', '-u', 'DBUS_SESSION_BUS_ADDRESS', ...cmd];
  console.error(`[graph-assay] indexer isolation: ${how}${o.memory ? (scoped ? `, memory ${o.memory}` : ', no memory limit (systemd-run --user unavailable)') : ''}`);
  if (how === 'none') console.error('[graph-assay] the indexer runs unisolated, with network access: neither bwrap nor unshare -rn works here (SECURITY.md)');
  const r = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit', env: scoped ? { ...env, ...bus } : env });
  if (r.error) console.error(`sandboxed.ts: ${r.error.message}`);
  process.exit(r.status ?? 1);
}
