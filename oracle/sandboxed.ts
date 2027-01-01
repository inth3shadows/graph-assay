// Run one SCIP indexer isolated (#8, SECURITY.md), over the host's own toolchain so its index is the one
// an unisolated run makes. The first of these that works, or GRAPH_ASSAY_INDEX_ISOLATION=bwrap|unshare|none. When
// the system gives no usable answer about one, no indexer starts (lib/sandbox.ts):
//   bwrap    bubblewrap: the host filesystem read-only, $HOME and /tmp empty and writable (thrown away after)
//            except the paths given here (--ro read-only, --rw writable), its own network (loopback only), PID and IPC namespaces.
//            The indexer sees the same compilers, interpreters and packages as the host, and nothing under
//            $HOME or /tmp it was not given (~/.ssh, credentials, other repositories there); the rest of
//            the host filesystem (/mnt, /srv, /var/tmp) stays readable.
//   unshare  `unshare -rn`: no network; the indexer keeps the user's file permissions.
//   none     no isolation, with a warning (macOS, or neither works).
// --memory caps it through a systemd user scope (MemoryMax, no swap) where `systemd-run --user` works.
// This is the pattern of modelbench's bench/review/sandbox.py. On Ubuntu 24.04 bwrap needs an AppArmor
// profile that grants it user namespaces (SECURITY.md).
//
//   node oracle/sandboxed.ts --isolation   prints the kind in use; exit 4 and the reason when that cannot be told
//   node oracle/sandboxed.ts [--ro P]... [--ro-extra P]... [--rw P]... [--overlay P]... [--env K=V]... [--memory 16g] [--nice] -- /abs/exe args...
//
// --overlay P: writable inside the sandbox, every write thrown away when it ends (bwrap >= 0.11's
// --tmp-overlay); the host's P never changes. Without it that run falls back to unshare, where the indexer
// writes P itself, as it does under none.
// --ro-extra is for a path the repository or its installed packages name (a node_modules link's target, a
// .pth line): it is not bound when its real path lies in a dot-dir directly under $HOME (~/.ssh, ~/.config).
// Under bwrap one that leads outside the checkout (ORACLE_CHECKOUT, which oracle/run.sh sets) is bound only when the user named
// that folder, or one above it, in GRAPH_ASSAY_INDEX_RO: whoever wrote the repository chose the link, not whoever runs this.
//   node oracle/sandboxed.ts --path [<.venv>]           for oracle/run.sh: the PATH without the entries that the checkout leads to a closed folder,
//                                                       whether the .venv is open, a tag for the cache key when the checkout leads to a named folder there, and what was taken out (each ends with a NUL)
//   node oracle/sandboxed.ts --outside <file> <run>     for oracle/run.sh: reads names and paths (each ends with a NUL), says on stderr which
//                                                       are not opened and how to open them, writes their names to the file, prints a tag for the cache key
// No path is bound that is, or leads to, $HOME, /tmp, an ancestor of either, or anything under /run, /proc,
// /dev or /sys; each path left out is named on stderr.
//
// The indexer sees PATH, HOME, locale and TZ from the caller, and each --env on top. Its output streams through;
// the exit status is its own (1 when it was killed). The isolation used goes to stderr first, so the
// indexer's log records it.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';
import { choose, HELLO, NoAnswer, own, tryNamespaces } from '../lib/sandbox.ts'; // and no relative entry of PATH: an indexer starts with the repository as its folder

const PASS_ENV = /^(PATH|HOME|LANG|LC_[A-Z]+|TZ)$/;
export const BACKENDS = ['bwrap', 'unshare', 'none'] as const;
export type Backend = (typeof BACKENDS)[number];

/** A path made absolute with `..` kept: through a link it means the link target's parent, as the kernel walks it. */
const abs = (v: string) => (path.isAbsolute(v) ? v : `${process.cwd()}/${v}`);
export function parse(args: string[]) {
  const o = { ro: [] as string[], extra: [] as string[], rw: [] as string[], overlay: [] as string[], env: {} as Record<string, string>, memory: undefined as string | undefined, nice: false, argv: [] as string[] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const val = () => { const v = args[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === '--') { o.argv = args.slice(i + 1); break; }
    else if (a === '--ro') o.ro.push(abs(val()));
    else if (a === '--ro-extra') o.extra.push(abs(val()));
    else if (a === '--rw') o.rw.push(abs(val()));
    else if (a === '--overlay') o.overlay.push(abs(val()));
    else if (a === '--env') { const v = val(); const eq = v.indexOf('='); if (eq < 1) throw new Error(`--env takes K=V; got ${v}`); o.env[v.slice(0, eq)] = v.slice(eq + 1); }
    else if (a === '--memory') {
      // the sizes docker's --memory takes too (scip-java gets the same value): 16g, 16G, 16gb, 1t
      const m = /^([1-9][0-9]*)([kmgt])b?$/i.exec(val()); if (!m) throw new Error(`--memory takes a size such as 16g; got ${args[i]}`);
      o.memory = m[1] + m[2].toUpperCase();
    }
    else if (a === '--nice') o.nice = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.argv.length || !path.isAbsolute(o.argv[0])) throw new Error('give the indexer after `--`, its executable as an absolute path');
  return o;
}

const works = (cmd: string[]) => spawnSync(cmd[0], cmd.slice(1), { stdio: 'ignore', timeout: 10_000 }).status === 0;
const chosen = new Map<boolean, Backend | Error>();
/** Tests only: forget the cached choices. */
export const resetBackend = () => chosen.clear();
/** The namespaces that bubblewrap asks for with bwrapArgs(): one for users only when neither its user nor its file makes it root. */
export const asks = (uid = -1, mode = 0): ('mnt' | 'net' | 'pid' | 'ipc' | 'user')[] => ['mnt', 'net', 'pid', 'ipc', ...(uid === 0 || mode & 0o4000 ? [] : ['user' as const])];
/** The isolation of an indexer, chosen once per process (GRAPH_ASSAY_INDEX_ISOLATION, else the first that works). Throws, each time, when that cannot be told. */
export function backend(overlay = false, ms?: number): Backend {
  const forced = process.env.GRAPH_ASSAY_INDEX_ISOLATION;
  if (forced) {
    if (!(BACKENDS as readonly string[]).includes(forced)) throw new Error(`GRAPH_ASSAY_INDEX_ISOLATION must be one of ${BACKENDS.join(', ')}; got ${forced}`);
    return forced as Backend;
  }
  // the probe is the real run's sandbox, so a host where only part of bwrap works (no new procfs) falls back;
  // the overlay (bwrap >= 0.11) only for a run that asks for one
  let how = chosen.get(overlay);
  if (!how) {
    const probe = bwrapArgs({ ro: [], rw: [], overlay: overlay ? ['/usr'] : [], cwd: '/' }, HELLO);
    try {
      how = choose<Backend>([['bwrap', () => tryNamespaces('bwrap', probe, asks(process.getuid?.(), fs.statSync(own('bwrap').at ?? '', { throwIfNoEntry: false })?.mode), { ms })],
        ['unshare', () => tryNamespaces('unshare', ['-rn', ...HELLO], ['user', 'net'], { ms })]], 'indexer', 'GRAPH_ASSAY_INDEX_ISOLATION').kind ?? 'none';
    } catch (e) { how = e as Error; }
    chosen.set(overlay, how);
  }
  if (how instanceof Error) throw how;
  return how;
}

const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
const under = (p: string, d: string) => p === d || p.startsWith(d === '/' ? '/' : `${d}/`);
/** Kept empty in the sandbox: binding one of these back, or an ancestor of one, would undo that. */
const hiddenRoots = () => [...new Set([os.homedir(), real(os.homedir()), '/tmp', real('/tmp')])];
/** Never bound, whatever names them: the session bus and the docker socket live under /run; /proc, /dev
 * and /sys are the sandbox's own. */
const NEVER = ['/run', '/var/run', '/proc', '/dev', '/sys'];
/** Why a path, as given or through the links that lead to it, may not be bound; undefined when it may. */
export function refusal(p: string, extra = false): string | undefined {
  for (const q of new Set([p, real(p)])) {
    if (!fs.existsSync(q)) return 'does not exist';
    if (hiddenRoots().some((h) => under(h, q))) return `${q} is $HOME, /tmp or an ancestor`;
    if (NEVER.some((n) => under(q, n))) return `${q} is under ${NEVER.find((n) => under(q, n))}`;
  }
  const first = path.relative(real(os.homedir()), real(p)).split(path.sep)[0];
  if (extra && first !== '..' && first.startsWith('.')) return `${real(p)} is in a dot-dir of $HOME`;
  return undefined;
}
export const bindable = (p: string) => refusal(p) === undefined;

/** p walked as the kernel walks it: its real path, and every link met on the way (in p, or in the target
 * of a link met), with the directory that link leads to. `..` after a link is the target's parent. */
export function walk(p: string): { real: string; links: [string, string][] } {
  const links: [string, string][] = [];
  let hops = 0;
  const go = (base: string, rel: string): string => {
    for (const c of rel.split('/')) {
      if (!c || c === '.') continue;
      if (c === '..') { base = path.dirname(base); continue; }
      const next = path.join(base, c);
      let link = false;
      try { link = fs.lstatSync(next).isSymbolicLink(); } catch { /* missing: walked as written */ }
      if (!link) { base = next; continue; }
      if (++hops > 40) throw new Error('too many links');
      const t = fs.readlinkSync(next);
      const to = go(t.startsWith('/') ? '/' : base, t);
      links.push([next, to]);
      base = to;
    }
    return base;
  };
  return { real: go('/', p), links };
}

/** Why a folder may not be named in GRAPH_ASSAY_INDEX_RO; undefined when it may. Only a real path: a link could lead somewhere else tomorrow. */
function unnameable(p: string): string | undefined {
  if (!path.isAbsolute(p)) return 'is not an absolute path';
  let at: string; try { if (!fs.statSync(p).isDirectory()) return 'is no folder'; at = fs.realpathSync(p); } catch { return 'is no folder that can be read'; }
  return at !== p ? `is not its real path: give ${at}` : refusal(p) && 'is $HOME, /tmp, a folder above one of them, or under /run, /proc, /dev or /sys';
}
/** The folders outside the checkout that the user lets the indexers read (GRAPH_ASSAY_INDEX_RO). Throws on one that cannot be meant. */
export function named(): string[] {
  return [...new Set((process.env.GRAPH_ASSAY_INDEX_RO ?? '').split(':').filter(Boolean).map((e) => {
    const p = e.replace(/(.)\/+$/, '$1'); const why = unnameable(p);
    if (why) throw new Error(`GRAPH_ASSAY_INDEX_RO: ${p} ${why}`);
    return p;
  }))];
}
/** Why the sandbox opens the real path `at`, or that it does not: it hides nothing there, it is in the checkout, or the user named it. Who made the link
 * that leads there does not matter. A checkout that is $HOME, /tmp or above one of them opens nothing: it holds all that the sandbox hides. */
export function opens(at: string, names: string[]): 'shown' | 'checkout' | 'named' | 'closed' {
  const checkout = process.env.ORACLE_CHECKOUT;
  if (![...hiddenRoots(), ...NEVER].some((h) => under(at, h))) return 'shown';
  if (checkout && under(at, checkout) && !hiddenRoots().some((h) => under(h, checkout))) return 'checkout';
  return names.some((d) => under(at, d)) ? 'named' : 'closed';
}
/** Whether the way `w` leads through the checkout out of it: then the repository can have chosen where to. */
const leavesCheckout = (w: ReturnType<typeof walk>, checkout: string) => !under(w.real, checkout) && w.links.some(([l]) => under(l, checkout));
/** The given paths by that rule. An --ro-extra that a named folder holds is bound like any --ro, and a closed one is not bound. Nor is an --ro that leads through the
 * checkout to a closed folder: oracle/run.sh gives none, but a link can lead elsewhere since it asked. `way`: the walk() that the bind uses too, so that both see one target. */
export function byRule(given: { ro: string[]; extra: string[] }, names: string[], way = walk) {
  const o = { ro: [] as string[], extra: [] as string[], closed: [] as string[] }; const checkout = process.env.ORACLE_CHECKOUT ?? '/nonexistent';
  const tried = (p: string) => { try { return way(p); } catch { return undefined; } }; // a link to itself: bwrapArgs() leaves it out, and says why
  for (const p of given.ro) { const w = tried(p); o[w && leavesCheckout(w, checkout) && opens(w.real, names) === 'closed' ? 'closed' : 'ro'].push(p); }
  for (const p of given.extra) { const w = tried(p); const how = w && opens(w.real, names); o[how === 'named' ? 'ro' : how === 'closed' ? 'closed' : 'extra'].push(p); }
  return o;
}
const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isVenv = (d: string) => fs.existsSync(path.join(d, 'pyvenv.cfg'));
/** PATH for a run under bubblewrap, whose programs and their folders the indexer can read: without the entries whose way leads through the checkout to a
 * closed folder, and without the `bin` of the closed `.venv` however it is written. `out`: each entry that the checkout leads to a closed folder, by its path in the
 * checkout, with the folder to name for it. `order`: when the checkout leads an entry to a named folder, the real paths of all that stay and are there, in their
 * order: which python, pip, node or go comes first, and what these start in turn, decides an index. */
export function openPath(entries: string[], names: string[], closedVenv?: string): { path: string[]; out: [string, string][]; gone: string[]; order: string[] } {
  const checkout = process.env.ORACLE_CHECKOUT ?? '/nonexistent'; const o = { path: [] as string[], out: [] as [string, string][], gone: [] as string[], order: [] as string[] }; let isNamed = false;
  let bin: string | undefined; try { bin = closedVenv && walk(path.join(closedVenv, 'bin')).real; } catch { /* a link to itself */ }
  if (bin && opens(bin, names) !== 'closed') bin = undefined; // a link to /usr/bin
  for (const e of entries) {
    let w: ReturnType<typeof walk>;
    try { w = walk(e); } catch { o.gone.push(e); if (under(e, checkout)) o.out.push([path.relative(checkout, e), e]); continue; } // no program can be started through it either
    const how = under(w.real, checkout) || leavesCheckout(w, checkout) ? opens(w.real, names) : 'shown';
    if (bin && w.real === bin) o.gone.push(e);
    else if (how === 'closed') {
      o.gone.push(e); const up = path.dirname(w.real);
      // its path in the checkout: from where its way enters that
      const parts = e.split('/'); const enters = parts.findIndex((_, i) => i > 0 && under(walk(parts.slice(0, i + 1).join('/')).real, checkout));
      o.out.push([enters > 0 ? path.relative(checkout, path.join(walk(parts.slice(0, enters + 1).join('/')).real, ...parts.slice(enters + 1))) : path.relative(checkout, w.links.find(([l]) => under(l, checkout))?.[0] ?? w.real), isVenv(up) ? up : w.real]);
    } else { o.path.push(e); if (fs.existsSync(e)) { o.order.push(w.real); isNamed ||= how === 'named'; } } // `x/none/..` is not there for the system
  }
  if (!isNamed) o.order = [];
  return o;
}
/** What of `found` (a name in the checkout, and the path it leads to) lies outside the checkout and is hidden unless it is named: in order, each once. */
export function outside(found: [string, string][], names: string[]): { name: string; at: string; open: boolean }[] {
  const all = new Map<string, { name: string; at: string; open: boolean }>();
  for (const [name, p] of found) {
    let at = p; let how: ReturnType<typeof opens> = 'closed'; try { at = walk(p).real; how = opens(at, names); } catch { /* a link to itself */ }
    if (how === 'named' || how === 'closed') all.set(JSON.stringify([name, at]), { name, at, open: how === 'named' });
  }
  return [...all].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
}
/** Whether the line that says how to open a folder may hold it. Not what the user would hardly mean: the folder that holds their projects, or one of their settings. */
function offered(at: string): boolean {
  const first = path.relative(real(os.homedir()), at).split(path.sep)[0]; const checkout = process.env.ORACLE_CHECKOUT;
  return !unnameable(at) && /^[\x20-\x39\x3b-\x7e]+$/.test(at) && !(checkout && under(checkout, at)) && (first === '..' || !first.startsWith('.') || isVenv(at)); // no `:`
}
const MAX_TOLD = 20;
/** What a run says about the folders that it did not open: each once, with the first name that leads there (a venv's lib64 is often its lib), and nothing that lies in another
 * of them that the setting would open, nor a file in any. Redacted, the number of names, as in the results. "Not opened", and not "closed": what the user's own PATH opens can lie there. */
export function tell(run: string, closed: { name: string; at: string }[], names: string[], redact = false): string[] {
  if (!closed.length) return [];
  const paths = new Set(closed.map((c) => c.name)).size; if (redact) return [`${run}: ${paths} ${paths === 1 ? 'path leads' : 'paths lead'} outside the checkout, to what was not opened to the indexer`];
  const all = closed.filter((c, i) => closed.every((x, j) => (x.at === c.at ? j >= i : !(under(c.at, x.at) && (offered(x.at) || isFile(c.at))))));
  const some = all.length === 1 ? '1 folder outside the checkout was' : `${all.length} folders outside the checkout were`;
  const plain = (s: string) => (s.length > 200 ? `${s.slice(0, 200)}...` : s).replace(/[^\x20-\x7e]/g, '?');
  const told = all.slice(0, MAX_TOLD); const open = [...new Set([...names, ...told.map((c) => c.at).filter(offered)])];
  return [`${run}: ${some} not opened to the indexer:`, ...told.map((c) => `${run}:   ${plain(c.name)} -> ${plain(c.at)}${fs.existsSync(c.at) ? '' : ' (does not exist)'}`), ...(all.length > MAX_TOLD ? [`${run}:   and ${all.length - MAX_TOLD} more`] : []),
    ...(open.length > names.length ? [`${run}: if an import needs one of these, and only if you trust this repository (leave out what you do not need): GRAPH_ASSAY_INDEX_RO='${open.join(':').replaceAll("'", "'\\''")}'`] : [])];
}

/** bubblewrap's arguments: the host read-only, $HOME, /tmp and /run empty, then each given path bound back
 * (parents before children, writable ones writable). A path is bound at its real path; every link on the way
 * to it (links inside link targets too) that would be hidden (under $HOME or /tmp, and in no bound dir or
 * remade link, whatever the order given) is made again as a link to where it leads, so the path, and `..`
 * through it, resolves as on the host; a link inside a bound dir is there already. Each path left out is
 * pushed onto `dropped`. */
type Mode = 0 | 1 | 2; // read-only, writable, a throwaway overlay
export function bwrapArgs(o: { ro: string[]; rw: string[]; extra?: string[]; overlay?: string[]; cwd: string; net?: boolean }, argv: string[], dropped: string[] = [], way = walk): string[] {
  const binds = new Map<string, Mode>();
  const set = (p: string, m: Mode) => binds.set(p, Math.max(m, binds.get(p) ?? 0) as Mode);
  const links = new Map<string, string>(); // link path -> where it leads
  for (const [list, m, extra] of [[o.ro, 0, false], [o.extra ?? [], 0, true], [o.rw, 1, false], [o.overlay ?? [], 2, false]] as const) {
    for (const p of list) {
      let w: ReturnType<typeof walk>;
      try { w = way(p); } catch (e) { dropped.push(`${p} (${(e as Error).message})`); continue; }
      const why = refusal(w.real, extra) ?? (fs.existsSync(p) ? undefined : 'does not exist');
      if (why) { dropped.push(`${p} (${why})`); continue; }
      set(w.real, m);
      for (const [l, to] of w.links) links.set(l, to);
    }
  }
  // shallow links first, so one inside another remade link is seen as already shown
  const made = new Map<string, string>();
  for (const [p, to] of [...links].sort(([a], [b]) => a.split('/').length - b.split('/').length)) {
    // only a link inside a hidden root needs making; $HOME or /tmp itself, or an ancestor, is a link on the
    // host's read-only root already (making it again would collide with it)
    const shown = [...binds.keys(), ...made.keys()].some((b) => b !== p && under(p, b)) || !hiddenRoots().some((h) => h !== p && under(p, h));
    if (!shown) made.set(p, to);
  }
  const ordered = [...binds].sort(([a], [b]) => a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0));
  const flag = (p: string, m: Mode) => (m === 2 ? ['--overlay-src', p, '--tmp-overlay', p] : [m === 1 ? '--bind' : '--ro-bind', p, p]);
  return ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', real(os.homedir()),
    ...ordered.flatMap(([p, m]) => flag(p, m)),
    // a remade link's target exists even when nothing under it is bound, so `..` can step back out of it
    ...[...new Set([...made.values()].filter((t) => hiddenRoots().some((h) => under(t, h)) && !binds.has(t)))].sort().flatMap((t) => ['--dir', t]),
    ...[...made].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).flatMap(([p, r]) => ['--symlink', r, p]),
    // net (the labellers, #9): the host's network, and the resolver file /etc/resolv.conf leads to when /run hides it
    ...(o.net ? resolver() : ['--unshare-net']), '--unshare-ipc', '--unshare-pid', '--die-with-parent', '--new-session', '--chdir', o.cwd, '--', ...argv];
}
/** The same for what was given, by the rule about folders outside the checkout (byRule), and what stays closed by it. Each path is looked up once, also one that fails: what was
 * judged is what is bound. `look` is for the test. */
export function ruledArgs(o: Parameters<typeof bwrapArgs>[0], argv: string[], names: string[], dropped: string[] = [], look = walk): { args: string[]; closed: string[] } {
  const ways = new Map<string, () => ReturnType<typeof walk>>();
  const once = (p: string) => {
    if (!ways.has(p)) try { const w = look(p); ways.set(p, () => w); } catch (e) { ways.set(p, () => { throw e; }); }
    return ways.get(p)!();
  };
  const { closed, ...by } = byRule({ ro: o.ro, extra: o.extra ?? [] }, names, once);
  return { args: bwrapArgs({ ...o, ...by }, argv, dropped, once), closed };
}

/** /etc/resolv.conf's real file, bound read-only when it lies under /run (systemd-resolved's stub), else nothing. */
function resolver(): string[] {
  let r: string;
  try { r = fs.realpathSync('/etc/resolv.conf'); } catch { return []; }
  return under(r, '/run') ? ['--ro-bind', r, r] : [];
}

if (isMain(import.meta.url) && process.argv[2] === '--isolation') {
  try { console.log(backend()); } catch (e) { if (e instanceof NoAnswer) { console.log(e.message); process.exit(4); } console.error(`sandboxed.ts: ${(e as Error).message}`); process.exit(2); }
} else if (isMain(import.meta.url) && process.argv[2] === '--path') {
  try {
    const names = named(); const venv = process.argv[3]; const at = venv && walk(venv).real; const closed = at && opens(at, names) === 'closed' ? at : undefined;
    const before = (process.env.PATH ?? '').split(':'); const o = openPath(before, names, closed);
    for (const name of ['node', 'git', 'rsync', 'bwrap']) {
      process.env.PATH = before.join(':'); const was = own(name).at; process.env.PATH = o.path.join(':');
      if (was && !own(name).at) throw new Error(`${name} is only in ${process.env.ORACLE_REDACT === '1' ? 'a folder on PATH' : was.slice(0, -name.length - 1)}, which leads outside the checkout and stays closed: put another ${name} on PATH, or name the folder that it leads to in GRAPH_ASSAY_INDEX_RO`);
    }
    const tag = o.order.length ? `path-${createHash('sha256').update(JSON.stringify(o.order)).digest('hex').slice(0, 16)}` : '';
    process.stdout.write([o.path.join(':'), venv ? (closed ? 'closed' : 'open') : '', tag, ...o.out.flat()].map((s) => `${s}\0`).join(''));
  } catch (e) { console.error(`sandboxed.ts: ${(e as Error).message}`); process.exit(2); }
} else if (isMain(import.meta.url) && process.argv[2] === '--outside') {
  try {
    const [file, run] = process.argv.slice(3); const given = fs.readFileSync(0, 'utf8').split('\0'); const names = named();
    const all = outside(Array.from({ length: given.length >> 1 }, (_, i) => [given[2 * i], given[2 * i + 1]]), names); const closed = all.filter((x) => !x.open);
    for (const l of tell(run, closed, names, process.env.ORACLE_REDACT === '1')) console.error(l);
    if (closed.length) fs.writeFileSync(file, JSON.stringify([...new Set(closed.map((c) => c.name))]), { flag: 'wx' });
    if (all.length) console.log(`outside-${createHash('sha256').update(JSON.stringify(all.map((x) => [x.name, x.at, x.open]))).digest('hex').slice(0, 16)}`);
  } catch (e) { console.error(`sandboxed.ts: ${(e as Error).message}`); process.exit(2); }
} else if (isMain(import.meta.url)) {
  let o: ReturnType<typeof parse>; let how: Backend; let names: string[] = [];
  try { o = parse(process.argv.slice(2)); how = backend(o.overlay.length > 0); if (how === 'bwrap') names = named(); } catch (e) { console.error(`sandboxed.ts: ${(e as Error).message}`); process.exit(2); }
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => PASS_ENV.test(k) && v !== undefined)) as Record<string, string>, ...o.env };
  const dropped: string[] = [];
  // the program that was asked: none of these is looked up on the PATH that the indexer gets
  const its = (name: string) => { const { at } = own(name); if (!at) { console.error(`sandboxed.ts: ${name} is not on PATH`); process.exit(1); } return at; };
  const { args, closed } = how === 'bwrap' ? ruledArgs({ ...o, cwd: process.cwd() }, o.argv, names, dropped) : { args: [], closed: [] };
  let cmd = how === 'bwrap' ? [its(how), ...args] : how === 'unshare' ? [its(how), '-rn', ...o.argv] : o.argv;
  if (o.nice) cmd = [its('nice'), '-n', '10', ...cmd];
  // systemd-run reaches the user's manager through the session bus; the indexer never gets its address
  const scoped = o.memory && works(['systemd-run', '--user', '--scope', '--quiet', 'true']);
  const bus = Object.fromEntries(['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
  if (scoped) cmd = [its('systemd-run'), '--user', '--scope', '--quiet', '-p', `MemoryMax=${o.memory}`, '-p', 'MemorySwapMax=0', '--',
    its('env'), '-u', 'XDG_RUNTIME_DIR', '-u', 'DBUS_SESSION_BUS_ADDRESS', ...cmd];
  console.error(`[graph-assay] indexer isolation: ${how}${o.memory ? (scoped ? `, memory ${o.memory}` : ', no memory limit (systemd-run --user unavailable)') : ''}`);
  for (const d of dropped) console.error(`[graph-assay] not bound into the sandbox: ${d}`);
  for (const d of closed) console.error(`[graph-assay] not bound into the sandbox: ${d} (it leads outside the checkout, and GRAPH_ASSAY_INDEX_RO does not name that folder)`);
  if (how === 'none') console.error('[graph-assay] the indexer runs unisolated, with network access: neither bwrap nor unshare -rn works here (SECURITY.md)');
  const r = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit', env: scoped ? { ...env, ...bus } : env });
  if (r.error) console.error(`sandboxed.ts: ${r.error.message}`);
  process.exit(r.status ?? 1);
}
