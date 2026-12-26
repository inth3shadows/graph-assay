#!/usr/bin/env node
// Phase A: the fixture shrinker's interestingness gate. No reduction is performed here.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { config } from '../lib/config.ts';
import { copyFixture, scoreFixture } from '../lib/fixture.ts';
import { chainMatch, definedNames, validateExpect } from '../lib/expect.ts';
import { isMain } from '../lib/main.ts';
import { loadScip } from '../lib/scip.ts';
import { subject } from '../lib/subjects/index.ts';
import { rangeOf } from '../oracle/symbols.ts';
import * as sandbox from '../lib/sandbox.ts';
import type { Expectation, Snapshot } from '../lib/types.ts';

const qa = path.resolve(import.meta.dirname, '..');
const usage = 'usage: node tools/shrink.ts --check <candidate dir> <expect.json> <ts|python|go> [--build <codegraph.js>] [--json <file>] [--against <input dir>]';
const ORACLE_TIMEOUT_MS = 600_000;
const JS_SOURCE = /\.(?:[cm]?js|jsx|xsjs|xsjslib)$/i;
export type Language = 'ts' | 'python' | 'go';
/** problems holds the diagnostics eligible for comparison with the input's baseline. */
export type Condition = { ok: boolean; detail: string; error?: boolean; problems?: string[] };
export type Oracle = { index: any; forward: { sites: any[] }; missing: { sites: any[] } };
/** For Python, the input a candidate was reduced from. pyBaseline: its problems (pythonBaseline); a
 * candidate is rejected only for problems beyond these, and without it every problem rejects.
 * pyInput: its directory, so py-check.py can reject a deleted binding the candidate still uses. */
export type CheckOptions = { pyBaseline?: string[]; pyInput?: string; tsBaseline?: string[] };
export type Runners = {
  subject: (dir: string, build: string) => Snapshot;
  oracle: (dir: string, lang: Language, build: string, work: string) => Oracle;
  compile: (dir: string, lang: Language, work: string, opts?: CheckOptions) => Condition;
};

export function parseArgs(argv: string[]) {
  const args = [...argv];
  const opt = (key: string) => {
    const i = args.indexOf(key); if (i < 0) return undefined;
    const value = args[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`${key} needs a value; ${usage}`);
    args.splice(i, 2); return path.resolve(value);
  };
  const build = opt('--build') ?? config.codegraphBuild; const json = opt('--json'); const against = opt('--against');
  if (args.length !== 4 || args[0] !== '--check' || args.slice(1).some((a) => a.startsWith('--'))
    || !['ts', 'python', 'go'].includes(args[3])) throw new Error(usage);
  return { dir: path.resolve(args[1]), expect: path.resolve(args[2]), lang: args[3] as Language, build: path.resolve(build), json, against };
}

/** The chain after the final namespace descriptor. TS uses a file namespace, Python a module,
 * Go a package. The *definition document*, not that namespace, supplies the target's file.
 * Parse quoted descriptors too (a literal dot in a name is not a chain separator). Locals and
 * unknown descriptor encodings are deliberately unconfirmed rather than matched by last name.
 * scip-typescript puts a `typeLiteralN:` descriptor between a type alias and its members, which no
 * subject names, so it is left out: `type C = { get(): void }` has C::get (#208). Only there, and for a
 * member's own literal inside it: `make().typeLiteral0:k` is a member of what make returns, not make::k. */
export function symbolChain(symbol: string): string | null {
  const rest = /^\S+ \S+ \S+ \S+ (.+)$/.exec(symbol)?.[1];
  if (!rest) return null;
  let i = 0; let names: string[] = [];
  let owner = ''; let inAlias = false; // the previous descriptor's suffix, and whether an alias's literal is open
  while (i < rest.length) {
    let name = '';
    if (rest[i] === '`') {
      i++; let closed = false;
      while (i < rest.length) {
        if (rest[i] !== '`') { name += rest[i++]; continue; }
        if (rest[i + 1] === '`') { name += '`'; i += 2; continue; }
        i++; closed = true; break;
      }
      if (!closed) return null;
    } else {
      const m = /^[^/#.:()[\]`]+/.exec(rest.slice(i));
      if (!m) return null;
      name = m[0]; i += name.length;
    }
    const suffix = rest[i++];
    const literal = suffix === ':' && /^typeLiteral\d+$/.test(name) && symbol.startsWith('scip-typescript ')
      && (owner === '#' || (inAlias && owner === '.'));
    owner = suffix;
    if (literal) { inAlias = true; continue; }
    if (suffix === '/') names = [];
    else if (suffix === '#' || suffix === '.' || suffix === ':') names.push(name);
    else if (suffix === '(') {
      const end = rest.indexOf(').', i); if (end < 0) return null;
      i = end + 2; names.push(name);
    } else return null;
  }
  return names.length ? names.join('::') : null;
}

/** Kinds whose body can hold a call site, so that compete with the caller for a site's line. */
const CALLABLE = new Set(['function', 'method', 'constructor', 'test', 'component']);
/** The oracle records call sites only (oracle/oracle.ts), so only these right edges are checkable. */
const CHECKABLE = new Set(['calls', 'instantiates']);
function requireCheckable(expect: Expectation) {
  const unsupported = expect.right.filter((e) => !CHECKABLE.has(e.kind));
  if (unsupported.length) throw new Error(`the oracle confirms only calls/instantiates right edges, not ${unsupported.map((e) => `${e.kind} ${e.from} -> ${e.to}`).join('; ')}`);
}

/** Confirm compiler symbols at call sites, regardless of the subject's inverse verdict (found,
 * wrong-edge, unresolved-ref, ...). Use subject node spans for callers: SCIP occurrence ranges
 * name only the definition token, and enclosing_range is not written by all three indexers.
 * Sites and spans are line-granular, so a site confirms a caller only when the caller is the one
 * innermost callable on that line: a nested function or a second function on the line rejects.
 * A function-local target has no chain in SCIP, only a number per document: it confirms the one subject
 * node with the called name that starts on the local's definition line (#208). `source` reads an indexed
 * file, to see that the line declares this local as a function: in `function cb(cb) { cb(); }` the call is
 * to the parameter. Without it no local confirms. */
export function confirmRight(snapshot: Snapshot, expect: Expectation, oracle: Oracle, source?: (file: string) => string): Condition {
  requireCheckable(expect);
  const defined = definedNames(snapshot);
  const defs = new Map<string, { file: string; line: number; chain: string }[]>();
  const locals = new Map<string, { file: string; range: number[] }[]>();
  // Locals the compiler names at one reference together with another symbol: a function declared twice in
  // JavaScript. The index does not say which one runs.
  const shared = new Set<string>();
  for (const doc of oracle.index.documents ?? []) {
    const at = new Map<string, Set<string>>();
    for (const o of doc.occurrences ?? []) if (!(o.symbol_roles & 1)) { const k = rangeOf(o).join(); at.set(k, (at.get(k) ?? new Set()).add(o.symbol)); }
    for (const symbols of at.values()) if (symbols.size > 1) for (const s of symbols) shared.add(`${doc.relative_path}#${s}`);
  }
  for (const doc of oracle.index.documents ?? []) for (const o of doc.occurrences ?? []) {
    if (!(o.symbol_roles & 1) || typeof o.symbol !== 'string') continue;
    const range = rangeOf(o);
    if (/^local \S+$/.test(o.symbol)) { // sites name it `<document>#local N`
      const key = `${doc.relative_path}#${o.symbol}`;
      locals.set(key, [...(locals.get(key) ?? []), { file: doc.relative_path, range }]);
      continue;
    }
    const chain = symbolChain(o.symbol); if (!chain) continue;
    if (!defs.has(o.symbol)) defs.set(o.symbol, []);
    defs.get(o.symbol).push({ file: doc.relative_path, line: range[0] + 1, chain });
  }
  /** Whether the line at `range` begins by declaring `name` as a function: `function`, `def`, or a const that is
   * directly an arrow function. Any other variable's value need not be the function the subject has on that line
   * (`const run = wrap(function run() {})`), and in JavaScript a `function` can be bound again (`inner = ...`) where
   * the index still names the function. TypeScript reports a reassignment error in the compile condition.
   * Columns are UTF-16 units or bytes by indexer, the same here: only whitespace and a keyword may come before the name. */
  const declares = (file: string, range: number[], name: string) => {
    const text = source?.(file)?.split('\n')[range[0]];
    if (text === undefined || text.slice(range[1], range[2]) !== name) return false;
    const before = text.slice(0, range[1]);
    return (!JS_SOURCE.test(file) && /^\s*(?:async\s+)?(?:function\s*\*\s*|(?:function|def)\s+)$/.test(before))
      || (/^\s*const\s+$/.test(before) && /^\s*=\s*(?:async\b\s*)?(?:\([^()]*\)\s*(?::[^=()]*)?|[\w$]+\s*)=>/.test(text.slice(range[2])));
  };
  const records = [...oracle.forward.sites.filter((r) => /^ok(?:$|[-|])/.test(r.key)),
    ...oracle.missing.sites.filter((r) => /^(?:missing|decorator)\|/.test(r.key))];
  const absent = expect.right.filter((edge) => {
    const cut = edge.to.indexOf(':'); const file = edge.to.slice(0, cut); const chain = edge.to.slice(cut + 1);
    const targets = snapshot.nodes.filter((n) => n.file === file && n.kind !== 'file' && chainMatch(n.qname ?? n.name, chain, defined(file), { file }));
    const onTargetLine = (line: number) => {
      if (!edge.toLine || edge.toLine === line) return true;
      const [target] = targets;
      if (targets.length !== 1 || target.start !== edge.toLine) return false;
      const definitions = [...defs.values()].flat().filter((d) => d.file === file && d.chain === chain);
      if (definitions.length !== 1) return false;
      const text = source?.(file)?.split(/\r?\n/);
      // SCIP's global definition must not stand in for a potentially same-named local.
      for (const occurrences of locals.values()) for (const local of occurrences) {
        if (local.file === file && (!text || text[local.range[0]]?.slice(local.range[1], local.range[2]) === target.name)) return false;
      }
      if (target.start <= line && line <= target.end) return true;
      // Codegraph can start a const arrow on the line after the declaration's name.
      if (!text || !/\.[cm]?tsx?$/.test(file) || line + 1 !== target.start) return false;
      const declared = /^\s*(?:export\s+)?const\s+([\w$]+)\s*=\s*$/.exec(text[line - 1] ?? '');
      return declared?.[1] === target.name && /^\s*(?:async\s+)?(?:\([^()]*\)|[\w$]+)\s*=>/.test(text[line] ?? '');
    };
    const isLocal = (r: { name?: string; scip?: string }) => {
      const [d, again] = locals.get(r.scip) ?? [];
      if (!d || again || shared.has(r.scip)) return false; // declared more than once
      const line = d.range[0] + 1;
      const here = snapshot.nodes.filter((n) => n.file === d.file && n.start === line && n.name === r.name);
      return here.length === 1 && targets.includes(here[0]) && (!edge.toLine || edge.toLine === line) && declares(d.file, d.range, r.name);
    };
    const callers = snapshot.nodes.filter((n) => (!edge.fromFile || n.file === edge.fromFile)
      && chainMatch(n.qname ?? n.name, edge.from, defined(n.file), { file: n.file }));
    const innermost = (file: string, line: number) => {
      const around = snapshot.nodes.filter((n) => n.file === file && n.start <= line && line <= n.end
        && (CALLABLE.has(n.kind) || callers.includes(n)));
      const size = Math.min(...around.map((n) => n.end - n.start));
      return around.filter((n) => n.end - n.start === size);
    };
    return !records.some((r) => {
      const site = /^(.*):(\d+)$/.exec(r.site); if (!site) return false;
      const inner = innermost(site[1], Number(site[2]));
      // A decorated callable's span can start at its decorator. Only use decorator records for
      // file callers when no callable span owns the line.
      if (r.key.startsWith('decorator|') && (edge.kind !== 'calls' || inner[0]?.kind !== 'file')) return false;
      return inner.length === 1 && callers.includes(inner[0])
        && ((defs.get(r.scip) ?? []).some((d) => d.file === file && d.chain === chain && onTargetLine(d.line)) || isLocal(r));
    });
  });
  return { ok: !absent.length, detail: absent.length ? `unconfirmed right edge(s): ${absent.map((e) => `${e.from} -> ${e.to}`).join('; ')}` : `confirmed ${expect.right.length} right edge(s)` };
}

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.error || r.signal || r.status === null) throw new Error(`${path.basename(cmd)}: ${r.error?.message ?? r.signal ?? 'no exit status'}`);
  return r;
}

/** sandbox.run takes an absolute executable (the Docker backend mounts its real toolchain). */
export function executable(name: string, search = process.env.PATH ?? ''): string {
  for (const dir of search.split(path.delimiter)) {
    const file = path.resolve(dir, name);
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file; } catch { /* next PATH entry */ }
  }
  throw new Error(`compiler executable not found on PATH: ${name}`);
}

/** The `go test -exec` program, which runs where the compiler runs: inside the image under docker. */
/** Whether a failed `go test` only found no packages to test, which is valid (#209 G1). */
export function goNoPackages(out: string): boolean {
  return /^no packages to test$/m.test(out) && !/^(FAIL\b|# )/m.test(out);
}

export function goTestExec(backend: sandbox.Backend, search = process.env.PATH ?? ''): string {
  return backend === 'docker' ? '/usr/bin/true' : executable('true', search);
}

const CJS_WRAPPER = new Set(['exports', 'require', 'module', '__filename', '__dirname']);
const boundNames = (p: any): string[] => p?.type === 'Identifier' ? [p.name]
  : p?.type === 'ObjectPattern' ? p.properties.flatMap((q: any) => boundNames(q.type === 'RestElement' ? q.argument : q.value))
  : p?.type === 'ArrayPattern' ? p.elements.flatMap(boundNames)
  : p?.type === 'AssignmentPattern' ? boundNames(p.left) : p?.type === 'RestElement' ? boundNames(p.argument) : [];
let parserCache: any;
/** acorn with acorn-jsx, loaded on first use (dev dependencies, like the pinned TypeScript). */
const jsParser = () => {
  if (!parserCache) {
    const require = createRequire(import.meta.url);
    const acorn: typeof import('acorn') = require('acorn');
    const jsx: typeof import('acorn-jsx') = require('acorn-jsx');
    parserCache = acorn.Parser.extend(jsx());
  }
  return parserCache;
};

/** Why a JS file is not valid JavaScript, or null. One pinned parser (acorn with its JSX plugin)
 * judges every JS file, so the verdict does not depend on the host Node or on a second parser
 * (#208 A8 (b)). .mjs is a module, .cjs is CommonJS (a script inside a function wrapper), and
 * .js/.jsx may be either. Only text is parsed, in-process: nothing from the candidate runs. */
export function jsSyntaxError(file: string, text: string): string | null {
  const parser = jsParser();
  const ext = path.extname(file).toLowerCase();
  const modes = ext === '.mjs' ? ['module'] : ext === '.cjs' ? ['commonjs'] : ['module', 'commonjs'];
  const errors: string[] = [];
  for (const mode of modes) {
    try {
      const program: any = parser.parse(text, { ecmaVersion: 'latest', sourceType: mode === 'module' ? 'module' : 'script',
        allowReturnOutsideFunction: mode === 'commonjs', allowHashBang: true });
      // CommonJS code runs inside function(exports, require, module, __filename, __dirname): a
      // top-level lexical declaration of one of those names is a redeclaration Node rejects.
      const clash = mode === 'commonjs' && program.body.flatMap((s: any) => s.type === 'VariableDeclaration' && s.kind !== 'var'
        ? s.declarations.flatMap((d: any) => boundNames(d.id)) : s.type === 'ClassDeclaration' && s.id ? [s.id.name] : [])
        .find((n: string) => CJS_WRAPPER.has(n));
      if (clash) { errors.push(`commonjs: Identifier '${clash}' has already been declared (CommonJS wrapper)`); continue; }
      return null;
    } catch (e) {
      // A stack overflow on deep nesting is not a verdict on the code, but rejecting is the safe side.
      errors.push(`${mode}: ${e instanceof RangeError ? 'too deeply nested to parse' : (e as Error).message}`);
    }
  }
  return errors.join('; ');
}

export function oracleEnv(work: string, build: string) {
  const env = { ...process.env };
  // tools/repro.ts's switches, plus subject selection/failure and corpus exclusions: the caller
  // must not substitute a snapshot, suppress a rule, or exclude the candidate from this check.
  for (const k of ['ORACLE_DISABLE', 'ORACLE_MODE', 'ORACLE_LANG', 'ORACLE_SNAPSHOT', 'ORACLE_REDACT',
    'CGQA_BUILD', 'CGQA_SUBJECT', 'ORACLE_SUBJECT_FAILED', 'ORACLE_EXCLUDE', 'ORACLE_EXCLUDE_FILE', 'ORACLE_STEP']) delete env[k];
  return { ...env, CODEGRAPH_BUILD: build, CODEGRAPH_KERNEL: '0', ORACLE_WORK: path.join(work, 'oracle'),
    ORACLE_SCIP_CACHE: path.join(work, 'scip'), ORACLE_GOMODCACHE: path.join(work, 'gomod'), ORACLE_SHOW: '0' };
}

const TS_INTRINSIC_MESSAGE = "JSX element implicitly has type 'any' because no interface 'JSX.IntrinsicElements' exists.";
const tsIntrinsicProblem = (key: string) => key.startsWith('[7026,');

/** A baseline can carry a static bare import or configless JSX with no intrinsic declarations.
 * A static import's statement must fit on one line, have no resolution attributes and be a
 * top-level import; removing lines from a multiline reference could change its resolution mode.
 * File, diagnostic, column and source line identify an occurrence even when preceding lines move. */
function tsCompilerProblems(output: string, dir: string, sources: Set<string>, inferJsx: boolean): string[] | null {
  const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');
  const keys: string[] = [];
  const files = new Map<string, { source: string; lines: string[]; imports?: Set<string>; sourceHash?: string }>();
  for (const diagnostic of output.trimEnd().split(/\r?\n/)) {
    const match = /^(.+)\((\d+),(\d+)\): error TS(\d+): (.+)$/.exec(diagnostic);
    if (!match) return null;
    const [, file, line, column, code, message] = match;
    const relative = path.relative(dir, path.resolve(dir, file));
    if (!sources.has(relative)) return null;
    let info = files.get(relative);
    if (!info) {
      const source = fs.readFileSync(path.join(dir, relative), 'utf8').replace(/^\uFEFF/, '');
      files.set(relative, info = { source, lines: source.split(/\r\n?|\n|\u2028|\u2029/) });
    }
    const text = info.lines[Number(line) - 1];
    if (text === undefined) return null;
    if (inferJsx && relative.endsWith('.tsx') && code === '7026' && message === TS_INTRINSIC_MESSAGE) {
      // An identical line can be typed in one scope and untyped in another. When the
      // line is ambiguous, carry its diagnostics only if the file itself is unchanged.
      if (info.lines.indexOf(text) !== info.lines.lastIndexOf(text)) {
        info.sourceHash ??= createHash('sha256').update(info.source).digest('hex');
        keys.push(JSON.stringify([7026, relative, line, column, text, info.sourceHash]));
      } else keys.push(JSON.stringify([7026, relative, column, text]));
      continue;
    }
    const name = code === '2307' ? /^Cannot find module '([^']+)' or its corresponding type declarations\.$/.exec(message)?.[1]
      : code === '2882' ? /^Cannot find module or type declarations for side-effect import of '([^']+)'\.$/.exec(message)?.[1]
      : undefined;
    if (!name || !/^(?:@[\w.-]+\/)?[\w][\w.-]*(?:\/[\w.-]+)*$/.test(name)) return null;
    if (!info.imports) {
      const tree = ts.createSourceFile(relative, info.source, ts.ScriptTarget.Latest);
      info.imports = new Set();
      for (const node of tree.statements) {
        if (!ts.isImportDeclaration(node) || node.attributes || !ts.isStringLiteral(node.moduleSpecifier)) continue;
        const start = tree.getLineAndCharacterOfPosition(node.getStart(tree));
        const end = tree.getLineAndCharacterOfPosition(node.getEnd());
        if (start.line !== end.line) continue;
        const token = tree.getLineAndCharacterOfPosition(node.moduleSpecifier.getStart(tree));
        info.imports.add(JSON.stringify([token.line + 1, token.character + 1, node.moduleSpecifier.text]));
      }
    }
    if (!info.imports.has(JSON.stringify([Number(line), Number(column), name]))) return null;
    keys.push(JSON.stringify([Number(code), relative, column, name, text]));
  }
  return keys;
}

function newProblems(found: string[], baseline: string[] = []): string[] {
  const left = new Map<string, number>();
  for (const k of baseline) left.set(k, (left.get(k) ?? 0) + 1);
  return found.filter((k) => {
    const n = left.get(k) ?? 0;
    left.set(k, n - 1);
    return n <= 0;
  });
}

export const runners: Runners = {
  subject(dir, build) {
    const s = subject('codegraph'); const r = s.index(dir, build, { kernel: '0' });
    if (!r.ok) throw new Error(`subject index failed: ${r.output.trim().slice(-1200)}`);
    return s.snapshot(dir, { build, kernel: '0' });
  },
  oracle(dir, lang, build, work) {
    // Only the source copy is committed; no answers, subject store or compiler output in its HEAD.
    for (const args of [['init', '-q'], ['add', '-f', '--', '.', ':(exclude)node_modules', ':(exclude)**/node_modules/**'],
      ['-c', 'user.name=Fixture check', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Candidate']]) {
      const r = run('git', ['-c', 'core.hooksPath=/dev/null', ...args], dir); if (r.status) throw new Error(`candidate git: ${r.stderr.trim()}`);
    }
    const r = sandbox.runBounded(['bash', path.join(qa, 'oracle/run.sh'), 'candidate', dir, lang],
      { cwd: qa, env: oracleEnv(work, build), timeoutMs: ORACLE_TIMEOUT_MS });
    if (r.timedOut) throw new Error(`oracle timed out after ${ORACLE_TIMEOUT_MS / 1000}s`);
    if (r.error || r.signal || r.status === null) throw new Error(`oracle runner: ${r.error?.message ?? r.signal ?? 'no exit status'}`);
    if (r.status) throw new Error(`oracle runner exited ${r.status}: ${(r.stdout + r.stderr).trim().slice(-1800)}`);
    const read = (name: string) => {
      const o = JSON.parse(fs.readFileSync(path.join(work, 'oracle/w-candidate', name), 'utf8'));
      if (!Array.isArray(o.sites) || o.subjectFailed) throw new Error(`incomplete oracle output: ${name}`);
      return o;
    };
    const indices = fs.readdirSync(path.join(work, 'scip')).filter((f) => f.endsWith('.scip'));
    if (indices.length !== 1) throw new Error('oracle runner did not produce exactly one SCIP index');
    return { index: loadScip(path.join(work, 'scip', indices[0])), forward: read('out.json'), missing: read('out-missing.json') };
  },
  compile(dir, lang, work, opts = {}) {
    const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => !f.split(path.sep).some((p) => ['node_modules', 'node_modules.fixture', '.git', '.codegraph'].includes(p))
      && fs.statSync(path.join(dir, f)).isFile());
    // Each step is an argv and the directory it runs in; the first failing step rejects.
    // `pass` marks a nonzero exit that is still a pass (go test with no packages to test).
    // `problems` parses a step's stdout into problem keys when it exits with a status in `exits`
    // (default [0]); with `exits` set, any other status is an execution error, not a rejection.
    let cmd: string; let scriptFiles: string[] = [];
    let tsFiles = new Set<string>();
    let inferJsx = false;
    const steps: { argv: string[]; cwd: string; name?: string; pass?: (out: string) => boolean; problems?: (out: string) => string[]; exits?: number[] }[] = [];
    if (lang === 'ts') {
      cmd = process.execPath; const tsc = path.join(qa, 'node_modules/typescript/bin/tsc');
      if (!fs.existsSync(tsc)) throw new Error('pinned TypeScript missing; run npm ci --ignore-scripts');
      const sources = files.filter((f) => /\.[cm]?tsx?$/.test(f));
      tsFiles = new Set(sources);
      // Every extension codegraph indexes as JavaScript, in any case, including JS in a nested install
      // seed: copyFixture places only the root node_modules.fixture, and codegraph indexes the rest.
      const scripts = fs.readdirSync(dir, { recursive: true }).map(String)
        .filter((f) => !f.split(path.sep).some((p) => ['node_modules', '.git', '.codegraph'].includes(p))
          && JS_SOURCE.test(f) && fs.statSync(path.join(dir, f)).isFile());
      if (!sources.length && !scripts.length) throw new Error('candidate has no TypeScript or JavaScript sources');
      const project = path.join(dir, 'tsconfig.json');
      if (fs.existsSync(project)) {
        // Preserve project options (including extends), but never let files/include/exclude
        // hide invalid candidate TS, nor skipLibCheck the candidate's own declaration files
        // (#208 A8). JS includes still obey the project's allowJs/checkJs.
        // TypeScript looks up explicit `types` from the covering config's own directory.
        const cover = path.join(dir, `.graph-assay-check-${randomBytes(8).toString('hex')}.json`);
        // skipLibCheck also covers installed packages' declarations, which a project may skip for
        // good reason, so it is forced off only when the candidate has its own .d.ts or .d.<ext>.ts.
        const ownDts = sources.some((f) => /\.d\.([^/\\]+\.)?[cm]?ts$/.test(f));
        fs.writeFileSync(cover, JSON.stringify({ extends: project, ...(ownDts ? { compilerOptions: { skipLibCheck: false } } : {}),
          // Always set, so a project's own files list is never inherited (it can name JS: TS6504).
          files: sources.map((f) => path.join(dir, f)),
          include: scripts.map((f) => path.join(dir, f)), exclude: [] }), { flag: 'wx' });
        // With no TS sources `files` is empty and tsc reads only the JS the config includes, or nothing
        // (an explicit `files` means no "No inputs were found"); JS syntax is checked below either way.
        // --pretty false: a config's pretty option colours diagnostics even on a pipe.
        steps.push({ argv: [cmd, tsc, '--noEmit', '--noCheck', 'false', '--pretty', 'false', '--project', cover], cwd: dir });
      } else if (sources.length) {
        inferJsx = sources.some((f) => f.endsWith('.tsx'));
        steps.push({ argv: [cmd, tsc, '--noEmit', '--noCheck', 'false', '--pretty', 'false', '--ignoreConfig', ...(inferJsx ? ['--jsx', 'preserve'] : []), ...sources.map((f) => `./${f}`)], cwd: dir });
      }
      scriptFiles = scripts;
    } else if (lang === 'go') {
      // `go build` skips _test.go files and files a build constraint excludes, but both are fixture
      // sources the indexers read. Compile test packages without running them (-exec true), then
      // syntax-check every .go file (gofmt -e), which also covers tag-excluded files.
      cmd = executable('go');
      // ./... stops at a nested module (#208 R3), so build and test-compile every module on its own.
      const nested = files.filter((f) => path.basename(f) === 'go.mod' && path.dirname(f) !== '.').map((f) => path.dirname(f));
      // The root is always built: with no root go.mod, go rejects it rather than leave root files unchecked.
      const modules = ['.', ...nested];
      for (const m of modules) {
        const cwd = path.join(dir, m);
        // A module with no buildable package (a fenced-off directory) is valid: go build only warns.
        steps.push({ argv: [cmd, 'build', './...'], cwd },
          { argv: [cmd, 'test', '-vet=off', '-count=1', '-run', '^$', '-exec', goTestExec(sandbox.backend()), './...'], cwd,
            pass: goNoPackages });
      }
      // Every .go file, including ones the go tool ignores (testdata/, _x/): an indexer may still read
      // them, and a gate errs toward rejecting. A skip list let broken Go through (#207 review, R1).
      const goFiles = files.filter((f) => f.endsWith('.go')).map((f) => `./${f}`);
      if (goFiles.length) steps.push({ argv: [path.join(path.dirname(fs.realpathSync(cmd)), 'gofmt'), '-e', '-l', ...goFiles], cwd: dir });
    }
    else {
      // Docker's interpreter is part of the sandbox image; a host Homebrew Python needs a
      // different dynamic loader and cannot simply be mounted into that image.
      cmd = sandbox.backend() === 'docker' ? sandbox.IMAGE_PYTHON : executable('python3');
      const sources = files.filter((f) => f.endsWith('.py'));
      if (!sources.length) throw new Error('candidate has no Python sources');
      // compile() plus two import-time failures pyright accepts (tools/py-check.py), then pyright's
      // name and import diagnostics. py_compile alone checked syntax only, so a deleted import whose
      // name was still read passed (#221). py-check.py runs by path with -I, so no candidate module can
      // shadow the stdlib. Problems are keyed without line numbers, so code moving up does not count.
      // The input is copied as the candidate is, into the work dir the sandbox can read.
      const input = opts.pyInput ? path.join(work, 'input') : undefined;
      if (input) copyFixture(opts.pyInput!, input);
      steps.push({ argv: [cmd, '-I', path.join(qa, 'tools/py-check.py'), ...(input ? ['--input', input] : []), '.', ...sources.map((f) => `./${f}`)], cwd: dir,
        problems: (out) => out.split('\n').filter(Boolean).map((l) => l.replace(/^\.\//, '').replace(/^(.*?):\d+: /, '$1: ')) });
      // pyright 1.1.414 skips a file under a path part starting with `.`, even when listed in include (#230).
      steps.push(pyright(dir, work, files.filter((f) => /\.pyi?$/.test(f) && !f.split(path.sep).some((p) => p.startsWith('.'))).length));
    }
    const home = path.join(work, 'compile-home'); fs.mkdirSync(home);
    // Compilation can load config/plugins (Go/cgo in particular), so use the existing subject
    // sandbox runner, with no host credentials in the environment and writes only in temp dirs.
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: work,
      GOCACHE: path.join(work, 'gocache'), GOMODCACHE: path.join(work, 'gomod'), GOWORK: 'off', GOFLAGS: '',
      GOTOOLCHAIN: 'local', GOPROXY: 'off', GOSUMDB: 'off', PYTHONPYCACHEPREFIX: path.join(work, 'pycache') };
    // System runtimes come from the image itself: never mount /usr over its own toolchain. The image's
    // Python is not a host path; pyright runs on the host's node.
    const toolchains = new Set(steps.map((s) => s.argv[0]).filter((c) => c !== sandbox.IMAGE_PYTHON)
      .map((c) => path.dirname(path.dirname(fs.realpathSync(c)))).filter((t) => !['/usr', '/usr/local', '/'].includes(t)));
    const ro = [qa, ...toolchains];
    const found: string[] = [];
    let tsDiagnostic: string | undefined;
    for (const [i, { argv, cwd }] of steps.entries()) {
      const r = sandbox.run(argv, { cwd, env, timeoutMs: 600_000, rw: [work], ro, require: true });
      if (r.error || r.signal || r.status === null || r.status >= 125 || /^\[graph-assay\] /.test(r.stderr))
        throw new Error(`compiler: ${r.error?.message ?? r.signal ?? ((r.stdout + r.stderr).trim() || 'no exit status')}`);
      const where = path.relative(dir, cwd);
      const step = i ? ` (${path.basename(argv[0])} ${argv[1]}${where ? ` in ${where}` : ''})` : '';
      if (r.status && steps[i].pass?.(r.stdout + r.stderr)) continue;
      const { problems, exits } = steps[i]; const name = steps[i].name ?? path.basename(argv[1]);
      if (problems && (exits ?? [0]).includes(r.status)) {
        try { found.push(...problems(r.stdout)); } catch (e) { throw new Error(`compiler: ${name}: ${e.message}`); }
        continue;
      }
      if (exits) throw new Error(`compiler: ${name} exited ${r.status}: ${(r.stdout + r.stderr).trim().slice(-1800)}`);
      if (r.status && lang === 'go' && /: module lookup disabled by GOPROXY=off\s*$/m.test(r.stderr))
        throw new Error(`compiler needs Go modules unavailable offline${step}: ${r.stderr.trim().slice(-1800)}`);
      if (r.status && lang === 'ts' && !r.stderr) {
        const problems = tsCompilerProblems(r.stdout, dir, tsFiles, inferJsx);
        if (problems) { found.push(...problems); tsDiagnostic = r.stdout.trim().slice(-1800); continue; }
      }
      if (r.status) return { ok: false, detail: `compiler exited ${r.status}${step}: ${(r.stdout + r.stderr).trim().slice(-1800)}` };
    }
    // The oracle indexes JS too, so every JS file must parse as JavaScript (#208 A8 (b)).
    const jsErrors = scriptFiles.flatMap((f) => { const e = jsSyntaxError(f, fs.readFileSync(path.join(dir, f), 'utf8')); return e ? [`${f}: ${e}`] : []; });
    if (jsErrors.length) return { ok: false, detail: `JavaScript syntax (${jsErrors.length} file${jsErrors.length > 1 ? 's' : ''}): ${jsErrors.join('\n').slice(0, 1800)}` };
    if (lang === 'ts') {
      // A standalone TSX file can omit intrinsic declarations. A reduction must preserve
      // any declarations that were available in the input, just like its other types.
      const fresh = opts.tsBaseline ? newProblems(found, opts.tsBaseline) : found.filter((key) => !tsIntrinsicProblem(key));
      if (fresh.length) return { ok: false, problems: found, detail: tsDiagnostic! };
      const detail = found.length
        ? opts.tsBaseline ? `ts compiles with ${found.length} diagnostic(s) also present in the input`
          : 'ts compiles without JSX intrinsic declarations'
        : 'ts compiles';
      return { ok: true, problems: found, detail };
    }
    if (lang === 'go') return { ok: true, detail: 'go compiles' };
    const fresh = newProblems(found, opts.pyBaseline);
    if (fresh.length) return { ok: false, problems: found, detail: `${fresh.length} Python problem${fresh.length > 1 ? 's' : ''} ${opts.pyBaseline ? 'the input does not have' : '(no --against input)'}: ${fresh.join('\n').slice(0, 1800)}` };
    return { ok: true, problems: found, detail: `python compiles${found.length ? ` (${found.length} problem${found.length > 1 ? 's' : ''} the input also has)` : ''}` };
  },
};

/** The pyright rules the check enforces: names a candidate reads but never binds (or binds only on some
 * paths), imports that do not resolve, import names a module does not bind, and __all__ entries. Of
 * attribute errors only those about a name are kept (ATTRIBUTE_NAMES): the rest are type checking. */
const PYRIGHT_RULES = ['reportUndefinedVariable', 'reportPossiblyUnboundVariable', 'reportUnboundVariable', 'reportMissingImports',
  'reportAttributeAccessIssue', 'reportUnsupportedDunderAll'];
const ATTRIBUTE_NAMES = /is unknown import symbol|is not a known attribute of module|^Cannot access attribute "[^"]*" for class "[^"]*" Attribute "[^"]*" is unknown$/;

/** A pinned pyright run over the candidate: Python 3.12 on Linux, version checks evaluated, and an empty
 * environment, so the host's site-packages never decide whether an import resolves. Every error counts;
 * the enforced rules are errors and everything else that is a rule is off or a warning. */
function pyright(dir: string, work: string, sources: number) {
  const bin = path.join(qa, 'node_modules/pyright/index.js');
  if (!fs.existsSync(bin)) throw new Error('pinned pyright missing; run npm ci --ignore-scripts');
  fs.mkdirSync(path.join(work, 'pyright-venv/empty/lib/python3.12/site-packages'), { recursive: true });
  const rel = path.relative(work, dir); const config = path.join(work, 'pyrightconfig.json');
  fs.writeFileSync(config, JSON.stringify({ include: [rel], exclude: ['**/node_modules', '**/node_modules.fixture', '**/__pycache__'],
    pythonVersion: '3.12', pythonPlatform: 'Linux', typeCheckingMode: 'off', venvPath: 'pyright-venv', venv: 'empty',
    ...Object.fromEntries(PYRIGHT_RULES.map((r) => [r, 'error'])),
    executionEnvironments: [{ root: rel, extraPaths: [path.join(rel, 'src')] }] }), { flag: 'wx' });
  // Keys are relative to the real path, in case pyright reports files with symlinks resolved.
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
  const base = real(dir);
  return { argv: [process.execPath, bin, '--outputjson', '-p', config], cwd: dir, name: 'pyright', exits: [0, 1], problems: (out: string) => {
    const o = JSON.parse(out);
    // A config that matched no files would pass every candidate.
    if (o.summary.filesAnalyzed !== sources) throw new Error(`analyzed ${o.summary.filesAnalyzed} of ${sources} Python files`);
    return o.generalDiagnostics.map((d: any) => ({ ...d, message: d.message.replace(/\s+/g, ' ').trim() }))
      .filter((d: any) => d.severity === 'error' && (d.rule !== 'reportAttributeAccessIssue' || ATTRIBUTE_NAMES.test(d.message)))
      .map((d: any) => `${path.relative(base, real(d.file))}: [${d.rule ?? 'error'}] ${d.message}`);
  } };
}

/** Collect the input's baseline diagnostics. Syntax and other hard errors still reject the input. */
export function compileBaseline(dir: string, lang: 'ts' | 'python', runWith: Runners = runners): string[] {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-baseline-'));
  try {
    const copy = path.join(work, 'compile'); copyFixture(dir, copy);
    const r = runWith.compile(copy, lang, work);
    if (!r.ok && !r.problems) throw new Error(`the input does not compile: ${r.detail}`);
    return r.problems ?? [];
  } finally { sandbox.remove(work); }
}

export const pythonBaseline = (dir: string, runWith?: Runners) => compileBaseline(dir, 'python', runWith);

/** Runners are injected for hermetic tests; copying, scoring and confirmation stay real. */
export function checkCandidate(dir: string, expect: Expectation, lang: Language, build: string, runWith: Runners = runners, opts: CheckOptions = {}) {
  const t0 = Date.now(); const work = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-check-'));
  const conditions: Record<string, Condition> = {};
  const attempt = (name: string, fn: () => Condition) => {
    try { conditions[name] = fn(); } catch (e) { conditions[name] = { ok: false, error: true, detail: e.message }; }
  };
  let snapshot: Snapshot;
  try {
    attempt('subject', () => {
      const copy = path.join(work, 'subject'); copyFixture(dir, copy);
      snapshot = runWith.subject(copy, build);
      const scored = scoreFixture(snapshot, expect);
      return { ok: scored.verdict === 'BROKEN', detail: `${scored.verdict}${scored.detail ? `: ${scored.detail}` : ''}` };
    });
    attempt('oracle', () => {
      if (!expect.right.length) return { ok: true, detail: 'skipped (right: [])' };
      requireCheckable(expect); // before the costly oracle run, and even when the subject failed
      if (!snapshot) return { ok: false, error: true, detail: 'caller spans unavailable: subject failed' };
      const copy = path.join(work, 'source'); copyFixture(dir, copy);
      return confirmRight(snapshot, expect, runWith.oracle(copy, lang, build, work), (f) => fs.readFileSync(path.join(copy, f), 'utf8'));
    });
    attempt('compile', () => {
      const copy = path.join(work, 'compile'); copyFixture(dir, copy);
      return runWith.compile(copy, lang, work, opts);
    });
    const values = Object.values(conditions);
    return { conditions, ms: Date.now() - t0, exitCode: values.some((c) => c.error) ? 2 : values.every((c) => c.ok) ? 0 : 1 };
  } finally { sandbox.remove(work); }
}

export function main(argv: string[], runWith: Runners = runners, print = console.log) {
  try {
    const o = parseArgs(argv);
    if (!fs.statSync(o.dir).isDirectory()) throw new Error('candidate is not a directory');
    if (!fs.statSync(o.build).isFile()) throw new Error(`no build at ${o.build}`);
    const expect = JSON.parse(fs.readFileSync(o.expect, 'utf8'));
    const bad = validateExpect(expect); if (bad.length) throw new Error(`expect.json: ${bad.join('; ')}`);
    let opts: CheckOptions = {};
    if (o.against) {
      if (o.lang === 'go') throw new Error('--against applies to TypeScript and Python only');
      const baseline = compileBaseline(o.against, o.lang, runWith);
      opts = o.lang === 'ts' ? { tsBaseline: baseline } : { pyBaseline: baseline, pyInput: o.against };
    }
    const result = checkCandidate(o.dir, expect, o.lang, o.build, runWith, opts);
    if (o.json) fs.writeFileSync(o.json, `${JSON.stringify(result, null, 2)}\n`);
    for (const [name, c] of Object.entries(result.conditions)) print(`${name}: ${c.ok ? 'ok' : c.error ? 'error' : 'not interesting'} - ${c.detail.replace(/\s+/g, ' ')}`);
    return result.exitCode;
  } catch (e) { print(`shrink: error - ${e.message}`); return 2; }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
