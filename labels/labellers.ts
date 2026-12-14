// Labellers for the blind oracle-noise study (SPEC §9, P3). Each runs agentically with read-only
// access to one repo copy and nothing else: no MCP servers, no web, no user instructions, so no
// labeller can consult a subject under test (codegraph is an MCP server on this machine).
//
//   opus     Claude Code CLI, claude-opus-5-5 --effort high; HOME is an empty temp dir (no
//            CLAUDE.md, hooks, plugins, MCP); `--tools Read,Grep,Glob` (the only built-ins loaded). Env CLAUDE_CODE_OAUTH_TOKEN.
//   sol      Codex CLI, gpt-6.1-sol, reasoning high, `-s read-only`; ~/.codex/config.toml (its MCP
//            servers, providers) not loaded, plugins / apps / web search / image generation off,
//            the repository's AGENTS.md not loaded (on the host, the user's own in CODEX_HOME still is). Uses the existing Codex
//            login (auth.json) or, without one, env CODEX_API_KEY, else OPENAI_API_KEY.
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
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bwrapArgs } from '../oracle/sandboxed.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const HARNESS = process.env.CGQA_HARNESS ?? null;
// What a labeller process may see from the caller's environment: paths, locale, and the one
// credential its own CLI needs. Nothing else (other tokens, cloud keys) reaches a model's tools.
const BASE_ENV = /^(PATH|LANG|LC_[A-Z]+|TZ|TMPDIR|HOME|USER|TERM)$/;
const envWith = (...keys) => Object.fromEntries(Object.entries(process.env).filter(([k]) => BASE_ENV.test(k) || keys.includes(k)));

type ShOpts = { cwd?: string; env?: typeof process.env; input?: string; timeoutMs?: number; until?: (out: string) => boolean };
function sh(cmd, args, { cwd, env, input = '', timeoutMs = 900_000, until }: ShOpts = {}) {
  return new Promise<any>((resolve) => {
    const p = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';

    // A missing binary or a broken stdin is this labeller's failure, not the whole run's.
    p.on('error', (e) => { clearTimeout(t); resolve({ code: null, signal: null, out, err: `${err}${e.message}` }); });
    p.stdin.on('error', () => {});
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => {
      out += d;
      // until: once the output holds what was wanted (a structured tool list), stop before a model answers, and
      // answer at once (a child it left may hold the pipe open)
      if (until?.(out)) { p.kill('SIGKILL'); clearTimeout(t); resolve({ code: null, signal: 'SIGKILL', out, err }); }
    });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code, signal) => { clearTimeout(t); resolve({ code, signal, out, err }); });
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
  const r = spawnSync('bwrap', boxedArgs(['/bin/true'], '/usr', [], []), { stdio: 'ignore', timeout: 10_000 });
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

/** How to start CLI `cmd` in the sandbox: the argv before its arguments, and what to bind read-only. A native
 * binary runs as itself. A script runs under the interpreter its `#!` line names (`/usr/bin/env X` looked up on
 * PATH), with the package around it bound (the outermost node_modules it lies in, else the nearest dir holding
 * package.json, else the script's dir): an npm install of codex or Claude Code. A shell-script wrapper is refused, since what it runs is not known. */
export function cli(cmd: string): { argv: string[]; ro: string[] } {
  const real = exe(cmd);
  const fd = fs.openSync(real, 'r'); const b = Buffer.alloc(256); const n = fs.readSync(fd, b, 0, 256, 0); fs.closeSync(fd);
  const head = b.subarray(0, n).toString('latin1');
  if (!head.startsWith('#!')) return { argv: [real], ro: [real] };
  const words = head.slice(2).split('\n')[0].trim().split(/\s+/);
  let interp = words[0];
  if (path.basename(interp) === 'env') interp = words.slice(1).find((w) => !w.startsWith('-')) ?? '';
  if (!interp || /^(sh|bash|dash|zsh|ksh|fish)$/.test(path.basename(interp)))
    throw new Error(`${cmd} (${real}) is a shell-script wrapper; the labeller sandbox cannot tell what it runs: put the CLI itself first on PATH`);
  const ip = path.isAbsolute(interp) ? fs.realpathSync(interp) : exe(interp);
  // inside node_modules: that whole tree (the outermost node_modules), since a hoisted install (pnpm, yarn, a
  // project's own) keeps the CLI's platform package beside it, not in it; else the nearest package.json dir
  const parts = real.split('/'); const top = parts.indexOf('node_modules');
  let pkg = top > 0 ? parts.slice(0, top + 1).join('/') : path.dirname(real);
  if (top <= 0) while (pkg !== '/' && !fs.existsSync(path.join(pkg, 'package.json'))) pkg = path.dirname(pkg);
  return { argv: [ip, real], ro: [ip, pkg === '/' ? path.dirname(real) : pkg] };
}
/** python3 as found on PATH (a venv's bin/python3 stays the venv's) and what it needs bound: its prefix, base
 * prefix and user site, asked of the interpreter itself. */
export function pythonCli(): { argv: string[]; ro: string[] } {
  const f = onPath('python3');
  const r = spawnSync(f, ['-c', 'import sys, site; print(sys.prefix); print(sys.base_prefix); print(site.getusersitepackages())'], { cwd: '/', encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) throw new Error(`python3 (${f}) does not run: ${(r.stderr || '').trim().slice(-200)}`);
  const dirs = r.stdout.split('\n').map((l) => l.trim()).filter((d) => path.isAbsolute(d) && fs.existsSync(d));
  // f itself too: a link on PATH (not a venv) is remade in the sandbox, so argv[0] resolves there as here
  return { argv: [f], ro: [...new Set([...dirs, f, fs.realpathSync(f)])] };
}
/** A failed start as sh() reports one: this labeller's failure, not the run's. */
const failed = (e: unknown) => Promise.resolve({ code: null, signal: null, out: '', err: (e as Error).message });
/** Run argv (argv[0] absolute) as a labeller process: in the sandbox with cwd (the repository copy) and `ro` bound
 * read-only and `rw` writable, `dirs` made empty, the network kept; on the host as it is. A path the sandbox would leave out fails the
 * call rather than running without it. */
export function boxedArgs(argv: string[], cwd: string, ro: string[], rw: string[], dirs: string[] = []): string[] {
  const dropped: string[] = [];
  const a = bwrapArgs({ ro: [cwd, ...ro], rw, dirs, cwd, net: true }, argv, dropped);
  if (dropped.length) throw new Error(`not bound into the labeller sandbox: ${dropped.join('; ')}`);
  return a;
}
/** Run CLI `cmd` with `args` as a labeller process: on the host by name, as before; in the sandbox through cli()
 * (or pythonCli()), with cwd, `ro` and `rw` bound. Any failure to start is returned, never thrown. */
function run(cmd: string, args: string[], { cwd, ro = [], rw = [], dirs = [], ...o }: ShOpts & { cwd: string; ro?: string[]; rw?: string[]; dirs?: string[] }) {
  if (isolation.mode === 'host') return sh(cmd, args, { cwd, ...o });
  try {
    const c = cmd === 'python3' ? pythonCli() : cli(cmd);
    return sh('bwrap', boxedArgs([...c.argv, ...args], cwd, [...c.ro, ...ro], rw, dirs), { cwd, ...o });
  } catch (e) { return failed(e); }
}
const home = () => process.env.HOME ?? os.homedir();
/** Empty counts as unset, as codex has it: else its login is missed and an API key used instead. */
const codexHome = () => process.env.CODEX_HOME || path.join(home(), '.codex');

/** The user's config.toml is not loaded, so none of its MCP servers, providers or hooks reach a labeller (#129); the
 * rest turns off what codex has on without one. Plugins: codex fetches those installed on the account, with their MCP
 * servers and skills. features.hooks stays off for hooks kept outside config.toml. /etc/codex is still loaded. */
const CODEX_OVERRIDES = ['--ignore-user-config', '-c', 'features.plugins=false', '-c', 'analytics.enabled=false',
  '-c', 'features.apps=false', '-c', 'web_search=disabled', '-c', 'features.image_generation=false', '-c', 'project_doc_max_bytes=0',
  '-c', 'features.hooks=false'];

/** codex's arguments and what the sandbox binds for it beyond the CLI: its login (auth.json) writable in place, since
 * codex rotates the refresh token in it, and never config.toml, which can hold tokens (#129). In the sandbox CODEX_HOME must lie
 * under $HOME (codex writes its sessions there, in the sandbox's empty home) and the login must be auth.json or an
 * API key (CODEX_API_KEY, else OPENAI_API_KEY): a keyring is out of reach. Codex itself reads CODEX_API_KEY only, and
 * prefers it to auth.json, so the key is passed under that name and only without an auth.json. */
function codexRun(model: string, cwd: string, out: string, prompt: string) {
  let h = codexHome(); const auth = path.join(h, 'auth.json'); const login = fs.existsSync(auth);
  const key = login ? undefined : process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY; const dirs: string[] = [];
  // codex makes ~/.codex itself but refuses a CODEX_HOME that does not exist, and it is always set below
  if (process.env.CODEX_HOME && !fs.existsSync(h)) throw new Error(`CODEX_HOME ${h} does not exist`);
  if (key) fs.mkdirSync(h, { recursive: true, mode: 0o700 });
  if (isolation.mode === 'bwrap') {
    const hr = fs.realpathSync(home());
    if (fs.existsSync(h) && !fs.realpathSync(h).startsWith(`${hr}/`)) throw new Error(`CODEX_HOME ${h} is outside $HOME: the labeller sandbox would leave it read-only`);
    if (!login && !key) throw new Error(`no ${auth} and no CODEX_API_KEY or OPENAI_API_KEY (a keyring login?): the labeller sandbox cannot reach a keyring`);
    // no auth.json to bind, so nothing makes CODEX_HOME in the sandbox, and codex refuses one that does not exist
    if (!login) { h = fs.realpathSync(h); dirs.push(h); }
  }
  const args = ['exec', '-m', model, '-c', 'model_reasoning_effort=high', ...CODEX_OVERRIDES,
    '-s', 'read-only', '-C', cwd, '--skip-git-repo-check', '-o', out, prompt];
  return { args, dirs, rw: [...(login ? [auth] : []), path.dirname(out)],
    env: { ...envWith(), ...(key ? { CODEX_API_KEY: key } : {}), CODEX_HOME: h } };
}

/** A Codex CLI labeller: reasoning high, read-only sandbox, MCP / apps / web off (CODEX_OVERRIDES). */
const codexLabeller = (model) => ({
  model, effort: 'high', deployment: model,
  async ask(cwd, prompt) {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-label-codex-')), 'last.txt');
    try {
      let c: ReturnType<typeof codexRun>;
      try { c = codexRun(model, cwd, out, prompt); } catch (e) { return { ok: false, text: '', error: (e as Error).message, served_by: [model] }; }
      const r = await run('codex', c.args, { cwd, env: c.env, rw: c.rw, dirs: c.dirs });
      const text = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim() : '';
      return { ok: r.code === 0 && !!text, text, error: r.code === 0 ? null : (r.err || r.out).trim().slice(-300), served_by: [model] };
    } finally { fs.rmSync(path.dirname(out), { recursive: true, force: true }); }
  },
  // no structured tool list: `codex exec --json` names no tools, and a local endpoint changes what codex sends
  // (#9 follow-up); the self-report probe stays its check
  allow: (tools) => tools.every((t) => !/mcp__|web|image_gen|github|search_service/i.test(t)),
});

/** Claude Code as the opus labeller: an empty temporary HOME (no CLAUDE.md, hooks, plugins or MCP servers), the
 * three read-only built-ins and nothing else, then `rest` (output format and prompt). */
async function claude(cwd: string, rest: string[], o: ShOpts = {}) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-label-home-'));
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
      return { ok: r.code === 0, text: r.out.trim(), error: r.code === 0 ? null : (r.err || r.out).trim().slice(-300), served_by: ['claude-opus-5-5'] };
    },
    /** The tools and MCP servers Claude Code loaded, from the first event of its stream-json output (`system`
     * `init`), with the labeller's own arguments; stopped there, before the model answers. */
    async tools(cwd) {
      const r = await claude(cwd, ['--output-format', 'stream-json', '--verbose', 'Reply with ok.'], { until: (o) => o.includes('\n'), timeoutMs: 120_000 });
      let j: any;
      try { j = JSON.parse(r.out.split('\n')[0]); } catch { return { tools: null, error: `no stream-json init event: ${(r.err || r.out).trim().slice(-200)}` }; }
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
        if (r.code !== 0) return { ok: false, text: '', error: (r.err || r.out).trim().slice(-300), served_by: [] };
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
