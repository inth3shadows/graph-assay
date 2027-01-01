// Labellers for the blind oracle-noise study (SPEC §9, P3). Each runs agentically with read-only
// access to one repo copy and nothing else: no MCP servers, no web, no user instructions, so no
// labeller can consult a subject under test (codegraph is an MCP server on this machine).
//
//   opus     Claude Code CLI, claude-opus-5-5 --effort high; HOME is an empty temp dir (no
//            CLAUDE.md, hooks, plugins, MCP); `--tools Read,Grep,Glob` (the only built-ins loaded). Env CLAUDE_CODE_OAUTH_TOKEN.
//   sol      Codex CLI, gpt-6.1-sol, reasoning high, `-s read-only`; ~/.codex/config.toml (its MCP
//            servers, providers) not loaded, plugins / apps / web search / image generation off,
//            the repository's AGENTS.md not loaded. HOME and CODEX_HOME are empty temp dirs (no AGENTS.md or skills of
//            the user's); CODEX_HOME holds only the existing login (auth.json). Without one, env
//            CODEX_API_KEY, else OPENAI_API_KEY. Refused where /etc/codex configures codex.
//   astra    the same Codex setup with gpt-6-astra; tie-breaker on opus/sol disagreements only.
//   kimi-k3, glm-5.3
//            harness runtime (labels/harness_label.py): read-only repo tools on the LiteLLM
//            gateway; every turn's serving deployment is recorded. Env HARNESS_GATEWAY_KEY.
// probe(name) asks the labeller for its tool list and fails on anything outside its allowance; toolList(name)
// reads the list from the CLI's own structured output instead, never from the model (#9): opus and the harness
// labellers. Codex has none (its --json names no tools), so sol and astra rest on the probe.
// With isolation.mode 'bwrap' (labels/run.ts sets it where bwrap works) each labeller process runs in
// oracle/sandboxed.ts's sandbox with the network kept: the host read-only, $HOME, /tmp and /run empty, and only its
// repository copy, its CLI and its own credentials bound back there; the rest of the host stays readable (#9, SECURITY.md).
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PROBE_MS } from '../lib/sandbox.ts'; // no relative entry of PATH: a labeller starts with a repository as its folder
import { bindable, bwrapArgs } from '../oracle/sandboxed.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const HARNESS = process.env.CGQA_HARNESS ?? null;
// What a labeller process may see from the caller's environment: paths, locale, and the one
// credential its own CLI needs. Nothing else (other tokens, cloud keys) reaches a model's tools.
const BASE_ENV = /^(PATH|LANG|LC_[A-Z]+|TZ|TMPDIR|HOME|USER|TERM)$/;
const envWith = (...keys) => Object.fromEntries(Object.entries(process.env).filter(([k]) => BASE_ENV.test(k) || keys.includes(k)));

type ShOpts = { cwd?: string; env?: typeof process.env; input?: string; timeoutMs?: number; until?: (out: string) => boolean };
/** Labeller processes still running. Each leads a process group: an npm-installed CLI is a wrapper that starts the real one,
 * which must end with it, or it would go on without the directories it works in. */
const live = new Set<ChildProcess>();
const stop = (p: ChildProcess) => { try { process.kill(-p.pid!, 'SIGKILL'); } catch { p.kill('SIGKILL'); } };
function sh(cmd, args, { cwd, env, input = '', timeoutMs = 900_000, until }: ShOpts = {}) {
  return new Promise<any>((resolve) => {
    const p = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    if (p.pid) live.add(p);
    let out = ''; let err = '';

    // A missing binary or a broken stdin is this labeller's failure, not the whole run's.
    p.on('error', (e) => { live.delete(p); clearTimeout(t); resolve({ code: null, signal: null, out, err: `${err}${e.message}` }); });
    p.stdin.on('error', () => {});
    const t = setTimeout(() => stop(p), timeoutMs);
    p.stdout.on('data', (d) => {
      out += d;
      // until: once the output holds what was wanted (a structured tool list), stop before a model answers, and
      // answer at once (a child it left may hold the pipe open)
      if (until?.(out)) { stop(p); clearTimeout(t); resolve({ code: null, signal: 'SIGKILL', out, err }); }
    });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code, signal) => { live.delete(p); clearTimeout(t); resolve({ code, signal, out, err }); });
    p.stdin.end(input);
  });
}

/** Where labeller processes run. labels/run.ts sets 'bwrap' where the sandbox works. */
export const isolation = { mode: 'host' as 'bwrap' | 'host' };
/** 'bwrap' when the labeller sandbox works here (the real arguments, network kept), else 'host';
 * GRAPH_ASSAY_LABEL_ISOLATION=bwrap|none forces one. */
export function sandboxWorks(): 'bwrap' | 'host' {
  const forced = process.env.GRAPH_ASSAY_LABEL_ISOLATION;
  if (forced === 'none') return 'host';
  if (forced && forced !== 'bwrap') throw new Error(`GRAPH_ASSAY_LABEL_ISOLATION must be bwrap or none; got ${forced}`);
  if (forced === 'bwrap') return 'bwrap';
  const r = spawnSync('bwrap', boxedArgs(['/bin/true'], '/usr', [], []), { stdio: 'ignore', timeout: PROBE_MS, killSignal: 'SIGKILL' });
  return r.status === 0 ? 'bwrap' : 'host';
}
/** The first `cmd` on PATH as found (onPath) or as its real path (exe): inside the sandbox nothing under $HOME
 * resolves through its links. A relative PATH entry is skipped. */
export function onPath(cmd: string): string {
  for (const d of (process.env.PATH ?? '').split(':')) {
    if (!path.isAbsolute(d)) continue;
    const f = path.join(d, cmd);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* next */ }
  }
  throw new Error(`${cmd} is not on PATH`);
}
export const exe = (cmd: string) => fs.realpathSync(onPath(cmd));

/** The `#!` line of `file` without the `#!`, or null for a binary. */
function shebang(file: string): string | null {
  const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(256); const n = fs.readSync(fd, b, 0, 256, 0); fs.closeSync(fd);
  const head = b.subarray(0, n).toString('latin1');
  return head.startsWith('#!') ? head.slice(2).split('\n')[0].trim() : null;
}
/** Version managers whose shims are links to one binary that picks the program by the name it was started under. (asdf,
 * pyenv and nodenv use scripts.) Started by its real path, or without its own files, a shim cannot work. */
const SHIM = /^(mise|rtx|volta|volta-shim|proto|proto-shim|snap)$/;
/** The interpreter a `#!` line names and the arguments it puts before the script, split as the kernel and
 * `env -S` split them. Null for a line that `env` reads in a way not reproduced here (other options, quotes, variables). */
function interpreter(line: string): { name: string; flags: string[] } | null {
  const [, name = '', rest = ''] = /^(\S+)\s*(.*)$/.exec(line) ?? [];
  if (path.basename(name) !== 'env') return { name, flags: rest ? [rest] : [] }; // the kernel passes one argument
  const split = /^(?:-S|--split-string=)\s*(.*)$/.exec(rest);
  const words = split ? split[1].split(/\s+/) : [rest];
  if (!words[0] || /^-|=/.test(words[0]) || (split && /["'\\$#]/.test(split[1]))) return null;
  return { name: words[0], flags: words.slice(1) };
}
/** How to start CLI `cmd` in the sandbox: the argv before its arguments, and what to bind read-only. A native
 * binary runs as itself. A script runs under the interpreter its `#!` line names (`/usr/bin/env X` looked up on
 * PATH) with that line's flags, and with the package around it bound (the outermost node_modules it lies in, else the nearest dir holding
 * package.json, else the script's dir): an npm install of codex or Claude Code. A shell-script wrapper is refused, since
 * what it runs is not known, and so is a version manager's shim, for the CLI or for its interpreter (#129). */
export function cli(cmd: string): { argv: string[]; ro: string[] } {
  const real = exe(cmd);
  if (SHIM.test(path.basename(real))) throw new Error(`${cmd} (${onPath(cmd)}) is a version manager's shim; the labeller sandbox cannot run it: put the CLI itself first on PATH`);
  const line = shebang(real);
  if (line === null) return { argv: [real], ro: [real] };
  const by = interpreter(line);
  if (!by) throw new Error(`${cmd} (${real}) starts with "#!${line}"; the labeller sandbox cannot reproduce that: put a CLI with a plain interpreter line first on PATH`);
  if (!by.name || /^(sh|bash|dash|zsh|ksh|fish)$/.test(path.basename(by.name)))
    throw new Error(`${cmd} (${real}) is a shell-script wrapper; the labeller sandbox cannot tell what it runs: put the CLI itself first on PATH`);
  const found = path.isAbsolute(by.name) ? by.name : onPath(by.name); const ip = fs.realpathSync(found);
  if (shebang(ip) !== null || SHIM.test(path.basename(ip)))
    throw new Error(`${path.basename(by.name)} (${found}), which runs ${cmd}, is a script or a version manager's shim; the labeller sandbox cannot run it: put the real ${path.basename(by.name)} first on PATH`);
  // inside node_modules: that whole tree (the outermost node_modules), since a hoisted install (pnpm, yarn, a
  // project's own) keeps the CLI's platform package beside it, not in it; else the nearest package.json dir
  const parts = real.split('/'); const top = parts.indexOf('node_modules');
  let pkg = top > 0 ? parts.slice(0, top + 1).join('/') : path.dirname(real);
  if (top <= 0) while (pkg !== '/' && !fs.existsSync(path.join(pkg, 'package.json'))) pkg = path.dirname(pkg);
  return { argv: [ip, ...by.flags, real], ro: [ip, pkg === '/' ? path.dirname(real) : pkg] };
}
/** Asks python for itself, the directories it runs from, and where its packages lie: sys.path (`.pth` lines included) and
 * the source of every editable install (PEP 610), which an import hook can serve without a sys.path entry. */
const PYTHON_ASKS = `
import json, site, sys
from importlib import metadata
from urllib.parse import urlsplit
from urllib.request import url2pathname
editable = []
for d in metadata.distributions():
    try:
        u = json.loads(d.read_text("direct_url.json") or "{}")
        if u.get("dir_info", {}).get("editable"): editable.append(url2pathname(urlsplit(u["url"]).path))
    except Exception: pass
print(json.dumps({"exe": sys.executable, "path": sys.path, "dirs": [sys.prefix, sys.base_prefix, site.getusersitepackages()], "packages": sys.path + editable}))
`;
/** python3 as found on PATH (a venv's bin/python3 stays the venv's) and what it needs bound, asked of the interpreter
 * itself. A shim (pyenv, asdf, mise) runs as the interpreter it starts, if that finds the same packages. */
export function pythonCli(): { argv: string[]; ro: string[] } {
  const f = onPath('python3');
  type Python = { exe: string; path: string[]; dirs: string[]; packages: string[] };
  const ask = (exe: string): Python => {
    const r = spawnSync(exe, ['-c', PYTHON_ASKS], { cwd: '/', env: envWith(), encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(`python3 (${exe}) does not run: ${(r.stderr || '').trim().slice(-200)}`);
    return JSON.parse(r.stdout.trim().split('\n').pop());
  };
  const py = ask(f);
  const there = (d: string) => path.isAbsolute(d) && fs.existsSync(d);
  // a wrapper that sets PYTHONPATH or the like is kept: without it the interpreter would miss the same packages
  const alike = () => { try { return ask(py.exe).path.join('\n') === py.path.join('\n'); } catch { return false; } };
  const self = there(py.exe) && fs.realpathSync(py.exe) !== fs.realpathSync(f) && alike() ? py.exe : f;
  // self too: a link on PATH (not a venv) is remade in the sandbox, so argv[0] resolves there as here. A package
  // directory that may not be bound ($HOME itself on sys.path) is left out: binding it would undo the sandbox
  return { argv: [self], ro: [...new Set([...py.dirs.filter(there), self, fs.realpathSync(self), ...py.packages.filter((d) => there(d) && bindable(d))])] };
}
/** A failed start as sh() reports one: this labeller's failure, not the run's. */
const failed = (e: unknown) => Promise.resolve({ code: null, signal: null, out: '', err: (e as Error).message });
/** Run argv (argv[0] absolute) as a labeller process: in the sandbox with cwd (the repository copy) and `ro` bound
 * read-only and `rw` writable, the network kept; on the host as it is. A path the sandbox would leave out fails the
 * call rather than running without it. */
export function boxedArgs(argv: string[], cwd: string, ro: string[], rw: string[]): string[] {
  const dropped: string[] = [];
  const a = bwrapArgs({ ro: [cwd, ...ro], rw, cwd, net: true }, argv, dropped);
  if (dropped.length) throw new Error(`not bound into the labeller sandbox: ${dropped.join('; ')}`);
  return a;
}
/** What to add to a failed start on the host: Codex and Claude Code get an empty HOME there too, where a version manager's
 * shim finds no installed version. Wrappers are not refused, as in the sandbox: one that needs no HOME works. */
function emptyHomeHint(cmd: string): string {
  if (cmd === 'python3') return '';
  try { cli(cmd); return ''; } catch { return `\n${cmd} is started with an empty HOME, and the one on PATH is a wrapper or a version manager's shim, which may need yours: put the CLI and its interpreter first on PATH`; }
}
/** The end of what a failed CLI said, whole before any hint. */
const said = (r: { err: string; out: string; hint?: string }) => (r.err.trim() || r.out.trim()).slice(-300) + (r.hint ?? '');
/** Run CLI `cmd` with `args` as a labeller process: on the host by name, as before; in the sandbox through cli()
 * (or pythonCli()), with cwd, `ro` and `rw` bound. Any failure to start is returned, never thrown. */
function run(cmd: string, args: string[], { cwd, ro = [], rw = [], ...o }: ShOpts & { cwd: string; ro?: string[]; rw?: string[] }) {
  if (isolation.mode === 'host') return sh(cmd, args, { cwd, ...o }).then((r) => r.code ? { ...r, hint: emptyHomeHint(cmd) } : r);
  try {
    const c = cmd === 'python3' ? pythonCli() : cli(cmd);
    // the sandbox's /tmp is its only writable temp directory: a TMPDIR elsewhere is read-only there, and codex's own shell
    // sandbox cannot start in it, so the model would answer without reading the code (#262)
    return sh('bwrap', boxedArgs([...c.argv, ...args], cwd, [...c.ro, ...ro], rw), { cwd, ...o, env: { ...(o.env ?? process.env), TMPDIR: '/tmp' } });
  } catch (e) { return failed(e); }
}
const home = () => process.env.HOME ?? os.homedir();
/** Empty counts as unset, as codex has it: else its login is missed and an API key used instead. */
const codexHome = () => process.env.CODEX_HOME || path.join(home(), '.codex');

/** The user's config.toml is not loaded, so none of its MCP servers, providers or hooks reach a labeller (#129); the
 * rest turns off what codex has on without one. Plugins: codex fetches those installed on the account, with their MCP
 * servers and skills. features.hooks stays off for hooks kept outside config.toml. project_root_markers: with a `.git` in
 * a directory above the repository copy ($HOME kept in git, say), codex would load that directory's skills. */
const CODEX_OVERRIDES = ['--ignore-user-config', '-c', 'features.plugins=false', '-c', 'analytics.enabled=false',
  '-c', 'features.apps=false', '-c', 'web_search=disabled', '-c', 'features.image_generation=false', '-c', 'project_doc_max_bytes=0',
  '-c', 'features.hooks=false', '-c', 'project_root_markers=[]'];

/** Where codex keeps the machine's own configuration; tests point it elsewhere. */
export const codexSystem = { dir: '/etc/codex' };

/** The login the sandboxed codex processes share: a directory holding only a copy of the real auth.json. codex rotates the
 * refresh token in auth.json, which spends the old one, by renaming a new file over it, and a file bound on its own cannot
 * be renamed over. One copy for all of them, kept in step with the real file while any runs, so that neither another
 * labeller nor the user's own codex is left with a spent token (#129). */
type Login = { dir: string; copy: string; auth: string; was: Buffer; users: number; timer: ReturnType<typeof setInterval>; warned: boolean; unsaved: boolean };
const logins = new Map<string, Login>();
const SYNC_MS = 500;
/** Put `data` in place of `file`, which held `was`, as codex does: a new file renamed over it. Compared again just before,
 * since a newer one may have come: codex locks auth.json.lock while it saves (flock), which node cannot. Says whether `file` now holds `data`. */
function replace(file: string, data: Buffer, was: Buffer): boolean {
  const next = `${file}.${randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(next, data, { mode: 0o600, flag: 'wx' }); // wx: never through a link planted under that name
    if (readPlain(file).equals(was)) fs.renameSync(next, file);
    return readPlain(file).equals(data);
  } finally { fs.rmSync(next, { force: true }); }
}
/** A file that a labeller process can write, read on the host: never through a link, which could lead to one the sandbox
 * hides from it, and never from a pipe, which would hang the run. */
function readPlain(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try { if (!fs.fstatSync(fd).isFile()) throw new Error(`${file} is not a plain file`); return fs.readFileSync(fd); } finally { fs.closeSync(fd); }
}
/** Whether `data` can stand for a login that read as `was`: not one that is only half written. */
function whole(data: Buffer, was: Buffer): boolean {
  const json = (b: Buffer) => { try { JSON.parse(b.toString()); return true; } catch { return false; } };
  return data.length > 0 && (json(data) || !json(was));
}
/** Copy a rotated login to the side that lacks it. The real file wins when both changed: the user's own codex rotated it, or
 * they logged in again. `unsaved`: the copy may hold the only valid login. */
function syncLogin(l: Login) {
  try {
    const mine = readPlain(l.copy); l.unsaved = whole(mine, l.was) && !mine.equals(l.was);
    const real = fs.readFileSync(l.auth);
    if (!whole(real, l.was)) return; // the next look sees the rest
    if (!real.equals(l.was)) { if (real.equals(mine) || replace(l.copy, real, mine)) l.was = real; }
    else if (l.unsaved && replace(l.auth, mine, real)) l.was = mine;
    l.unsaved = false;
  } catch (e) {
    // logged out meanwhile: not undone. With its directory gone too (a home that was unmounted), it is out of reach instead
    if (!fs.existsSync(l.copy)) l.unsaved = false;
    if ((e as { code?: string }).code === 'ENOENT' && fs.existsSync(path.dirname(l.auth))) l.unsaved = false;
    if (!l.warned) console.error(`${l.auth} could not be kept in step with the labellers' copy (${(e as Error).message})`);
    l.warned = true;
  }
}
/** Where the copy of the login goes: the temporary directory if it is one every labeller's sandbox hides, else /tmp. */
function hiddenTmp(): string {
  try { const t = fs.realpathSync(os.tmpdir()); if (t.startsWith('/tmp/')) return t; } catch { /* /tmp then */ }
  return '/tmp';
}
/** Where a labeller's own directory goes: its sessions and answers are not for the labellers beside it to read. */
const workTmp = () => (isolation.mode === 'bwrap' ? hiddenTmp() : os.tmpdir());
const readOr = (f: string) => { try { return readPlain(f).toString(); } catch { return ''; } };
function borrowLogin(auth: string): Login {
  let l = logins.get(auth);
  if (l && !fs.existsSync(l.copy)) { clearInterval(l.timer); l = undefined; } // one that could not be put back, moved since
  if (l) syncLogin(l);
  else {
    const was = fs.readFileSync(auth);
    const dir = fs.mkdtempSync(path.join(hiddenTmp(), 'cgqa-label-login-')), copy = path.join(dir, 'auth.json');
    fs.writeFileSync(copy, was, { mode: 0o600 });
    const made: Login = { dir, copy, auth, was, users: 0, warned: false, unsaved: false, timer: setInterval(() => syncLogin(made), SYNC_MS) };
    made.timer.unref(); logins.set(auth, made); l = made;
  }
  l.users++;
  return l;
}
/** Delete the copy, unless it is the only valid login: that would log the user out. It then stays, for the next labeller too. */
function dropLogin(l: Login) {
  syncLogin(l);
  if (l.unsaved) { console.error(`codex rotated your login and ${l.auth} could not be updated: move ${l.copy} there, or log in again`); return; }
  clearInterval(l.timer); if (logins.get(l.auth) === l) logins.delete(l.auth); // not one made since, when this copy vanished
  fs.rmSync(l.dir, { recursive: true, force: true });
}
function returnLogin(l: Login) { if (--l.users > 0) syncLogin(l); else dropLogin(l); }

/** codex's arguments and environment, and the login it borrows. `dir`, a temporary directory, holds its answer, an empty
 * HOME and a CODEX_HOME with nothing in it but a link to the login, on the host as in the sandbox: so no AGENTS.md, skill
 * or config.toml (which can hold tokens) of the user's reaches a labeller (#129). The link leads to the real auth.json on
 * the host and to the shared copy in the sandbox; codex follows it when it rotates the login. Without an auth.json the
 * login is an API key (CODEX_API_KEY, else OPENAI_API_KEY): a keyring is out of reach. Codex itself reads CODEX_API_KEY
 * only, and prefers it to auth.json, so the key is passed under that name and only without an auth.json. */
function codexRun(model: string, cwd: string, dir: string, out: string, prompt: string) {
  // codex loads what is there for every run (config.toml, managed_config.toml, requirements.toml, rules, skills), and no
  // option turns it off. Anything is refused: a later codex may read more
  const system = fs.existsSync(codexSystem.dir) ? fs.readdirSync(codexSystem.dir)[0] : undefined;
  if (system) throw new Error(`${path.join(codexSystem.dir, system)} exists, and codex can give a labeller the settings, instructions, hooks, rules or skills in ${codexSystem.dir}: label on a machine or in a container without them`);
  const h = codexHome(); const boxed = isolation.mode === 'bwrap';
  // a typo must not trade a login for the API key
  if (process.env.CODEX_HOME && !fs.existsSync(h)) throw new Error(`CODEX_HOME ${h} does not exist`);
  const file = path.join(h, 'auth.json'); const auth = fs.existsSync(file) ? fs.realpathSync(file) : null;
  const key = auth ? undefined : process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY;
  if (boxed && !auth && !key) throw new Error(`no ${file} and no CODEX_API_KEY or OPENAI_API_KEY (a keyring login?): the labeller sandbox cannot reach a keyring`);
  const user = path.join(dir, 'home'), own = path.join(dir, 'codex');
  for (const d of [user, own]) fs.mkdirSync(d, { mode: 0o700 });
  const args = ['exec', '-m', model, '-c', 'model_reasoning_effort=high', ...CODEX_OVERRIDES,
    '-s', 'read-only', '-C', cwd, '--skip-git-repo-check', '-o', out, prompt];
  const login = auth && boxed ? borrowLogin(auth) : null;
  const uses = login?.copy ?? auth;
  if (uses) fs.symlinkSync(uses, path.join(own, 'auth.json'));
  return { args, login, file: uses, env: { ...envWith(), ...(key ? { CODEX_API_KEY: key } : {}), HOME: user, CODEX_HOME: own } };
}

/** Whether codex would rotate this login now: 0.177.3 does when the access token has under five minutes left, and on
 * nothing else in the file. It also does when the server refuses the token, which nothing here shows. */
function rotationDue(login: string): boolean {
  try { return JSON.parse(Buffer.from(JSON.parse(login).tokens.access_token.split('.')[1], 'base64url').toString()).exp * 1000 < Date.now() + 600_000; } catch { return false; }
}
const pause = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
/** Temporary directories of the codex processes still running, each with the login file that codex writes to. */
const codexDirs = new Map<string, string | null>();
/** However the run ends (labels/run.ts exits on a signal), stop every labeller, then put a rotated login back and leave no
 * copy of it. Codex that may be rotating the login gets up to ten seconds to save it: killed before that, it would take the
 * new login with it. The pause lets the kill reach codex inside the sandbox, which ends with its parent. */
process.on('exit', () => {
  const due = [...new Set(codexDirs.values())].filter((f): f is string => f !== null && rotationDue(readOr(f)));
  if (due.length) console.error('stopping: codex may be renewing its login, waiting up to 10 s for it');
  for (let i = 0; i < 200 && due.some((f) => rotationDue(readOr(f))); i++) pause(50);
  for (const p of live) stop(p);
  if (live.size && codexDirs.size) pause(200);
  for (const l of [...logins.values()]) try { dropLogin(l); } catch { /* the rest still goes */ }
  for (const d of codexDirs.keys()) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* the rest still goes */ }
});

/** A Codex CLI labeller: reasoning high, read-only sandbox, MCP / apps / web off (CODEX_OVERRIDES). */
const codexLabeller = (model) => ({
  model, effort: 'high', deployment: model,
  async ask(cwd, prompt) {
    const dir = fs.mkdtempSync(path.join(workTmp(), 'cgqa-label-codex-')); const out = path.join(dir, 'last.txt');
    codexDirs.set(dir, null); let c: ReturnType<typeof codexRun> | undefined;
    try {
      try { c = codexRun(model, cwd, dir, out, prompt); } catch (e) { return { ok: false, text: '', error: (e as Error).message, served_by: [model] }; }
      codexDirs.set(dir, c.file);
      const r = await run('codex', c.args, { cwd, env: c.env, rw: [dir, ...(c.login ? [c.login.dir] : [])] });
      const text = readOr(out).trim();
      return { ok: r.code === 0 && !!text, text, error: r.code === 0 ? null : said(r), served_by: [model] };
    } finally { codexDirs.delete(dir); if (c?.login) returnLogin(c.login); fs.rmSync(dir, { recursive: true, force: true }); }
  },
  // no structured tool list: `codex exec --json` names no tools, and a local endpoint changes what codex sends
  // (#9 follow-up); the self-report probe stays its check
  allow: (tools) => tools.every((t) => !/mcp__|web|image_gen|github|search_service/i.test(t)),
});

/** Claude Code as the opus labeller: an empty temporary HOME (no CLAUDE.md, hooks, plugins or MCP servers), the
 * three read-only built-ins and nothing else, then `rest` (output format and prompt). */
async function claude(cwd: string, rest: string[], o: ShOpts = {}) {
  const h = fs.mkdtempSync(path.join(workTmp(), 'cgqa-label-home-'));
  try {
    const env = { PATH: process.env.PATH, HOME: h, CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? '', LANG: 'C.UTF-8' };
    return await run('claude', ['-p', '--model', 'claude-opus-5-5', '--effort', 'high', '--tools', 'Read,Grep,Glob', '--allowedTools', 'Read', 'Grep', 'Glob', ...rest],
      { cwd, env, rw: [h], ...o });
  } finally { fs.rmSync(h, { recursive: true, force: true }); }
}

/** The tool names harness's `read_only_repo_tools` exposes (harness/roles.py: Tool(name=...)). */
export const HARNESS_TOOLS = /^(read_file|list_files)$/;

export const LABELLERS = {
  opus: {
    model: 'claude-opus-5-5', effort: 'high', deployment: 'claude-opus-5-5',
    async ask(cwd, prompt) {
      const r = await claude(cwd, ['--output-format', 'text', prompt]);
      return { ok: r.code === 0, text: r.out.trim(), error: r.code === 0 ? null : said(r), served_by: ['claude-opus-5-5'] };
    },
    /** The tools and MCP servers Claude Code loaded, from the first event of its stream-json output (`system`
     * `init`), with the labeller's own arguments; stopped there, before the model answers. */
    async tools(cwd) {
      const r = await claude(cwd, ['--output-format', 'stream-json', '--verbose', 'Reply with ok.'], { until: (o) => o.includes('\n'), timeoutMs: 120_000 });
      let j: any;
      try { j = JSON.parse(r.out.split('\n')[0]); } catch { return { tools: null, error: `no stream-json init event: ${said(r)}` }; }
      if (j.type !== 'system' || j.subtype !== 'init' || !Array.isArray(j.tools)) return { tools: null, error: `first event is ${j.type}/${j.subtype}, not system/init` };
      return { tools: [...j.tools, ...(j.mcp_servers ?? []).map((m) => `mcp__${m.name ?? m}`)] };
    },
    allow: (tools) => tools.every((t) => /^(Read|Grep|Glob|TodoWrite|ToolSearch|Skill|StructuredOutput)$/i.test(t)),
  },
  sol: codexLabeller('gpt-6.1-sol'),
  astra: codexLabeller('gpt-6-astra'),
};
/** labels/harness_label.py under python3 with the harness checkout (CGQA_HARNESS) on PYTHONPATH and the gateway key. */
async function harness(cwd: string, args: string[], rw: string[], o: ShOpts = {}) {
  if (!HARNESS) return failed(new Error('the harness labeller needs CGQA_HARNESS (a checkout of the harness runtime)'));
  const env = { ...envWith('HARNESS_GATEWAY_KEY', 'HARNESS_GATEWAY'), PYTHONPATH: HARNESS };
  const script = path.join(here, 'harness_label.py');
  return run('python3', [script, ...args], { cwd, env, ro: [script, HARNESS], rw, ...o });
}

// The gateway deployment each must be served by (Synthetic); harness raises on any other.
const DEPLOYMENT = { 'kimi-k3': 'openai/hf:moonshotai/Kimi-K3', 'glm-5.3': 'openai/hf:zai-org/GLM-5.3' };
for (const m of ['kimi-k3', 'glm-5.3']) {
  LABELLERS[m] = {
    model: m, effort: 'default', deployment: DEPLOYMENT[m],
    async ask(cwd, prompt) {
      const pf = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-label-h-')), 'prompt.txt');
      fs.writeFileSync(pf, prompt);
      try {
        const r = await harness(cwd, [m, cwd, pf, DEPLOYMENT[m]], [path.dirname(pf)]);
        if (r.code !== 0) return { ok: false, text: '', error: said(r), served_by: [] };
        const j = JSON.parse(r.out.trim().split('\n').pop());
        return { ok: true, text: j.text.trim(), error: null, served_by: j.served_by, forced: j.forced, tokens: j.tokens, cost: j.cost };
      } finally { fs.rmSync(path.dirname(pf), { recursive: true, force: true }); }
    },
    /** The names of the tools harness_label.py builds for the labeller (`--tools`), from the code, not the model. */
    async tools(cwd) {
      const r = await harness(cwd, ['--tools', cwd], [], { timeoutMs: 120_000 });
      try { return { tools: JSON.parse(r.out.trim().split('\n').pop()) }; } catch { return { tools: null, error: (r.err || r.out).trim().slice(-200) }; }
    },
    // harness offers exactly its read-only repo tools (roles.read_only_repo_tools): read_file and list_files; whole names, never a substring
    allow: (tools) => tools.every((t) => HARNESS_TOOLS.test(t)),
  };
}

/** The tool names in a probe answer. List decoration is dropped: backticks, bold, quotes, brackets, a bullet or
 * `1.` at the start of an entry, a trailing dot, a `functions.` prefix, "and"/"or". Every other whitespace-separated
 * token is a name, a parenthetical's words and non-ASCII names included, so the allow-list sees all of them: an
 * answer with prose in it ("read_file (reads a file)") is refused, never trimmed until it passes (G2). */
export function parseProbe(text: string): string[] {
  const tools: string[] = [];
  // a comma, newline or slash separates names (`Read/Grep/Glob`)
  for (const entry of text.split(/[,\n/]/)) {
    const bare = entry.replace(/^\s*(?:[-+*\u2022\u00b7]|\d+[.)])\s+/u, ' ')
      // Markdown escapes and emphasis inside a name are removed, not spaced, so `**mcp**__x` and `mcp\_\_x` stay whole (V3)
      .replace(/[\\`*]/g, '').replace(/["'\u201c\u201d\u2018\u2019()[\]{}]/gu, ' ');
    for (const tok of bare.split(/\s+/u)) {
      // punctuation around a name (`<mcp__x>`, `-mcp__x`, `bash.`) is decoration too: stripping it only shows the name
      // (repeated until nothing changes, so `functions.<x>` and `functions.functions.x` are `x`)
      let t = tok; let was = '';
      while (t !== was) { was = t; t = t.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, '').replace(/^functions\./, ''); }
      if (t && !/^(and|or)$/i.test(t)) tools.push(t);
    }
  }
  return tools;
}

/** Ask the labeller for its tool list in an empty dir; {ok, tools, offending}. */
export async function probe(name) {
  const L = LABELLERS[name];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-probe-'));
  try {
    const r = await L.ask(dir, 'List the exact names of every tool or function you can call right now, comma separated, nothing else.');
    if (!r.ok) return { ok: false, tools: [], offending: [], error: r.error };
    const tools = parseProbe(r.text);
    // A name holding anything but ASCII letters, digits, `_`, `.` and `-` is offending whatever the list: markup,
    // entities, zero-width or soft-hyphen characters and look-alike letters inside a name can hide a forbidden one
    // from a denylist, and no real tool name needs them (review rounds 2-4: S10, T5, V3, W1). A name and its NFKC
    // form must both pass.
    const offending = tools.filter((t) => /[^A-Za-z0-9_.-]/.test(t) || !L.allow([t]) || !L.allow([t.normalize('NFKC')]));
    // an answer naming no tool at all is no evidence of a read-only tool set
    if (!tools.length) return { ok: false, tools, offending: [], error: 'the probe answer names no tool' };
    return { ok: offending.length === 0, tools, offending };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** The labeller's tool list from its CLI's structured output (never the model's word), in an empty dir: {ok, tools,
 * offending, error}. Every name must pass the same checks as probe()'s. */
export async function toolList(name) {
  const L = LABELLERS[name];
  if (!L.tools) return { ok: false, tools: [], offending: [], error: `${name} has no structured tool list` };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-probe-'));
  try {
    const r = await L.tools(dir);
    if (!r.tools) return { ok: false, tools: [], offending: [], error: r.error ?? 'no tool list' };
    const offending = r.tools.filter((t) => /[^A-Za-z0-9_.-]/.test(t) || !L.allow([t]));
    if (!r.tools.length) return { ok: false, tools: [], offending: [], error: 'the CLI reports no tool at all' };
    return { ok: offending.length === 0, tools: r.tools, offending };
  } catch (e) {
    return { ok: false, tools: [], offending: [], error: (e as Error).message };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** One answer row of `<labeller>.jsonl`. `forced` (the harness ran out of turns and made the labeller answer) is
 * recorded only when true, so rows from labellers that never report it stay byte-identical. */
export function labelRow(item, name, r, a, ms) {
  return { id: item.id, labeller: name, model: LABELLERS[name].model, deployment: LABELLERS[name].deployment, ok: !!a, ...(a ?? {}), served_by: r.served_by ?? [],
    error: r.ok ? (a ? null : `unparsable: ${r.text.slice(0, 200)}`) : r.error, ms, ...(r.cost != null ? { cost: r.cost, tokens: r.tokens } : {}), ...(r.forced ? { forced: true } : {}) };
}
