#!/usr/bin/env node
// Score a tool against Jelly's recorded JavaScript call graphs (BSD-3-Clause; fetched, not vendored:
// tools/fetch-benchmarks.sh). Jelly's authors ran each program of tests/micro and tests/approx and recorded which
// function every call reached: X.json beside the program X.js. Nothing of the checkout is run here.
//
// Usage: node benchmarks/jelly.ts [--subject name] <build | default> [micro | approx | suite/program ...] [--json out.json]
//
// A diagnostic: recall only (one run covers one path, so an edge the recording lacks is not wrong), function pairs only
// (SPEC §3), and no table reads it. The expected set comes from the recording and the program's source (#237):
//   caller    the innermost named function, method or class around the call's position, else the file. Not the caller the
//             recording names: that one is wrong for a default value's call and stops at anonymous functions.
//   callee    the function or class at exactly the recorded start and end. A constructor is its class.
//   left out  an end in node_modules, a callee position with no function, an anonymous callee, a callee with no static name
// Guessed edges (any provenance) are never hits (SPEC §4); a pair only a guess satisfies has its own column.
// Known limit: a pair does not name the call, so an edge from the wrong call can satisfy the right pair.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as TS from 'typescript';
import { isMain } from '../lib/main.ts';
import { adapterHash } from '../lib/provenance.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import { buildFor, subject } from '../lib/subjects/index.ts';

type Ts = typeof TS;
/** A function or class of a program: offsets `start` (as the recorder counts it) and `end`, and the 1-based first line. */
type Def = {
  file: string; start: number; end: number; startLine: number; isClass: boolean;
  /** Its names, each with the line a node must span to hold it: its own, then the one it is assigned to. Empty: see `why`. */
  names: { name: string; line: number }[]; why: 'anonymous' | 'no-static-name';
  /** A constructor's class; every other definition itself. */
  unit: Def;
};
type Program = { file: string; text: string; lineStarts: number[]; defs: Def[]; calls: { start: number; end: number; name: string | null }[] };
type Recording = { name: string; files: string[]; programs: Map<string, Program>; calls: { file: string; start: number; end: number; callee: { file: string; start: number; end: number } }[] };
type Pair = { key: string; label: string; how: 'own' | 'another' | 'class'; caller: Def | null; callerFile: string; callee: Def };
type Expected = { recording: Recording; pairs: Pair[]; leftOut: Record<string, number> };
type Snap = { nodes: { id: string; kind: string; name: string; file: string; start: number; end: number }[]; edges: { src: string; dst: string; kind: string; line?: number | null; provenance?: string | null }[] };

const SUITES = ['micro', 'approx'];
/** Recordings left out by name, and why. */
const LEFT_OUT: Record<string, string> = { 'micro/timers': 'its recording has another format' };
const PROGRAM_EXT = ['js', 'mjs', 'cjs', 'jsx', 'ts'];
const REASONS = ['node_modules', 'no-match', 'anonymous', 'no-static-name'];

/** The pinned dev dependency, as tools/shrink.ts loads it; null when it is not installed. */
export function loadTypeScript(): Ts | null {
  try { return createRequire(import.meta.url)('typescript') as Ts; } catch (e) { if (e.code === 'MODULE_NOT_FOUND') return null; throw e; }
}

/** The functions, classes and calls of one file. */
function parse(ts: Ts, file: string, text: string): Program {
  const kind = /\.jsx$/.test(file) ? ts.ScriptKind.JSX : /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const defs: Def[] = []; const calls: Program['calls'] = [];
  const seeThrough = (n: TS.Node) => ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n);
  const ASSIGN = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken]);
  // The recorder's start: after export, default, static and decorators, but at `async`.
  const startOf = (n: TS.Node) => {
    let pos = n.getStart(sf);
    for (const m of (ts.canHaveModifiers(n) && n.modifiers) || []) {
      if (m.kind === ts.SyntaxKind.AsyncKeyword) return m.getStart(sf);
      pos = m.end + /^(?:\s|\/\/.*|\/\*[^]*?\*\/)*/.exec(text.slice(m.end))[0].length;
    }
    return pos;
  };
  /** A declared name or key; null when it is not known from the source (a number, a template, any other computed key). */
  const keyName = (n: TS.Node): string | null => {
    if (ts.isComputedPropertyName(n)) return ts.isStringLiteral(n.expression) ? n.expression.text : null;
    return ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteral(n) ? n.text : null;
  };
  /** The last name of a variable, member or string element; null for anything else. */
  const lastName = (n: TS.Node): string | null => {
    while (seeThrough(n)) n = (n as TS.ParenthesizedExpression).expression;
    if (ts.isIdentifier(n)) return n.text;
    if (ts.isPropertyAccessExpression(n)) return n.name.text;
    return ts.isElementAccessExpression(n) && ts.isStringLiteral(n.argumentExpression) ? n.argumentExpression.text : null;
  };
  /** Is the `a = b` a default in an assignment pattern (`[a = b] = c`, `({ k: a = b } = c)`, `for ([a = b] of c)`)? */
  const isPatternDefault = (n: TS.Node): boolean => {
    let p = n.parent; let inLiteral = false;
    for (let c = n; p; c = p, p = p.parent) {
      if (ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p)) { inLiteral = true; continue; }
      if (ts.isPropertyAssignment(p) && p.initializer === c || ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) continue;
      if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === c) { if (inLiteral) return true; continue; }
      return inLiteral && (ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === c;
    }
    return false;
  };
  /** What the function or class is the value of: undefined nothing, null something without a static name. */
  const assigned = (n: TS.Node): string | null | undefined => {
    let c = n; let p = n.parent;
    while (seeThrough(p)) { c = p; p = p.parent; }
    if (ts.isVariableDeclaration(p) && p.initializer === c) return ts.isIdentifier(p.name) ? p.name.text : undefined;
    if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.initializer === c) return keyName(p.name);
    if (ts.isBinaryExpression(p) && ASSIGN.has(p.operatorToken.kind) && p.right === c && !isPatternDefault(p)) return lastName(p.left);
    return undefined;
  };
  const visit = (n: TS.Node, cls: Def | null) => {
    if (ts.isClassLike(n) || (ts.isFunctionLike(n) && (n as TS.FunctionLikeDeclaration).body)) {
      const start = startOf(n); const end = n.getEnd(); const own = (n as TS.NamedDeclaration).name; const value = ts.isExpression(n) ? assigned(n) : undefined;
      const names: Def['names'] = [];
      if (ts.isConstructorDeclaration(n)) names.push({ name: 'constructor', line: line(start) });
      const declared = own && keyName(own); if (declared != null) names.push({ name: declared, line: line(own.getStart(sf)) });
      if (value != null) names.push({ name: value, line: line(start) });
      const d: Def = { file, start, end, startLine: line(start), isClass: ts.isClassLike(n), names, why: own || value === null ? 'no-static-name' : 'anonymous', unit: null };
      d.unit = ts.isConstructorDeclaration(n) && cls ? cls : d;
      defs.push(d); if (d.isClass) cls = d;
    }
    const called = ts.isCallExpression(n) || ts.isNewExpression(n) ? n.expression : ts.isTaggedTemplateExpression(n) ? n.tag : null;
    if (called) calls.push({ start: n.getStart(sf), end: n.getEnd(), name: lastName(called) });
    ts.forEachChild(n, (c) => visit(c, cls));
  };
  visit(sf, null);
  return { file, text, lineStarts: [...sf.getLineStarts()], defs, calls };
}

/** The recordings of a suite: each X.json with a program X beside it. */
export function listRecordings(dir: string): string[] {
  const all = new Set(fs.readdirSync(dir));
  return [...all].filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length)).filter((n) => PROGRAM_EXT.some((e) => all.has(`${n}.${e}`))).sort();
}

/** Reads one recording and the programs it names. Throws on anything but the one known shape: a recording is never skipped silently. */
export function readRecording(ts: Ts, dir: string, name: string): Recording {
  const root = fs.realpathSync(dir);
  const real = (f: string) => { const at = path.join(root, f); if (fs.realpathSync(at) !== at) throw new Error(`${f} is a link, or lies behind one`); return fs.readFileSync(at, 'utf8'); };
  const raw = JSON.parse(real(`${name}.json`));
  for (const k of ['files', 'call2fun']) if (!Array.isArray(raw?.[k])) throw new Error(`${k} is not a list`);
  for (const k of ['functions', 'calls']) if (raw[k] === null || typeof raw[k] !== 'object') throw new Error(`${k} is not an object`);
  if (raw.ignore !== undefined && !(Array.isArray(raw.ignore) && raw.ignore.length === 0)) throw new Error('ignore is not empty');
  const programs = new Map<string, Program>();
  for (const f of raw.files) {
    if (typeof f !== 'string' || path.posix.isAbsolute(f) || path.posix.normalize(f) !== f || f.split('/').includes('..')) throw new Error(`${f} is not a plain path inside the suite`);
    programs.set(f, parse(ts, f, real(f)));
  }
  // `file:line:column:line:column`, 1-based, the end exclusive
  const range = (pos: unknown) => {
    const m = /^(\d+):(\d+):(\d+):(\d+):(\d+)$/.exec(String(pos)); const file = m && raw.files[Number(m[1])];
    if (!file) throw new Error(`position ${pos} names no file and range`);
    const p = programs.get(file);
    const at = (l: number, c: number) => {
      const from = p.lineStarts[l - 1]; const off = from + c - 1;
      if (from === undefined || c < 1 || off > (p.lineStarts[l] ?? p.text.length)) throw new Error(`position ${pos} lies outside ${file}`);
      return off;
    };
    return { file, start: at(Number(m[2]), Number(m[3])), end: at(Number(m[4]), Number(m[5])) };
  };
  // Every position is read, also one that call2fun does not use: a recording that does not fit its sources is an error.
  const functions = new Map(Object.entries(raw.functions).map(([id, pos]) => [id, range(pos)]));
  const sites = new Map(Object.entries(raw.calls).map(([id, pos]) => {
    const r = range(pos);
    if (!touching(programs.get(r.file), r).length) throw new Error(`no call in ${r.file} at ${pos}`);
    return [id, r];
  }));
  const calls = raw.call2fun.map((x: unknown) => {
    const site = Array.isArray(x) && x.length === 2 && sites.get(String(x[0])); const callee = site && functions.get(String(x[1]));
    if (!callee) throw new Error(`call2fun ${JSON.stringify(x)} names no call and function`);
    return { ...site, callee };
  });
  return { name, files: raw.files, programs, calls };
}

/** The calls a recorded range stands for. The recorder may count parentheses around a call in or out, so the same text but
 * for those comes first; else every call that starts or ends in the range. */
function touching(p: Program, r: { start: number; end: number }) {
  const only = (what: RegExp, a: number, b: number) => what.test(p.text.slice(Math.min(a, b), Math.max(a, b)));
  const same = p.calls.filter((c) => only(/^[\s(]*$/, c.start, r.start) && only(/^[\s)]*$/, c.end, r.end)); // `f()()` is not `f()`
  return same.length ? same : p.calls.filter((c) => (c.start >= r.start && c.start < r.end) || (c.end > r.start && c.end <= r.end));
}

/** The innermost named definition around an offset, as its unit (a constructor is its class); null: the file. A definition
 * holds the code after its start: a call that begins where a function does is not made by it. */
function around(p: Program, at: number): Def | null {
  const held = p.defs.filter((d) => d.unit.names.length && d.start < at && at < d.end);
  return held.sort((a, b) => b.start - a.start || a.end - b.end)[0]?.unit ?? null;
}

const idOf = (d: Def | null, file: string) => (d ? `${file}:${d.start}` : file);

/** The pairs a recording expects, and how many recorded calls were left out, by reason. No subject takes part. */
export function expectedSet(recording: Recording): Expected {
  const leftOut = Object.fromEntries(REASONS.map((r) => [r, 0]));
  const pairs = new Map<string, Pair>(); const seen = new Set<string>();
  const vendored = (f: string) => f.split('/').includes('node_modules');
  for (const c of recording.calls) {
    const record = `${c.file}:${c.start}:${c.end}>${c.callee.file}:${c.callee.start}:${c.callee.end}`;
    if (seen.has(record)) continue;
    seen.add(record);
    const hit = recording.programs.get(c.callee.file).defs.find((d) => d.start === c.callee.start && d.end === c.callee.end);
    const callee = hit?.unit;
    const why = vendored(c.file) || vendored(c.callee.file) ? 'node_modules' : !callee ? 'no-match' : callee.names.length ? null : callee.why;
    if (why) { leftOut[why]++; continue; }
    const program = recording.programs.get(c.file); const caller = around(program, c.start);
    const own = touching(program, c).some((x) => x.name === callee.names[0].name);
    const key = `${idOf(caller, c.file)} -> ${idOf(callee, callee.file)}`;
    const how = callee.isClass ? 'class' : own ? 'own' : 'another';
    const old = pairs.get(key);
    if (old) { if (how === 'own') old.how = how; continue; }
    const label = (d: Def) => `${d.names[0].name}@${d.startLine}`;
    pairs.set(key, { key, label: `${caller ? label(caller) : c.file} -> ${label(callee)}`, how, caller, callerFile: c.file, callee });
  }
  return { recording, pairs: [...pairs.values()], leftOut };
}

/** Every pair with its verdict: `hit` by an asserted edge, `guess` when only a guessed one satisfies it, else `miss`. */
export function score(e: Expected, snap: Snap): (Pair & { verdict: 'hit' | 'guess' | 'miss' })[] {
  const strip = (s: string) => s.replace(/^[[\]'"`]+|[[\]'"`]+$/g, '');
  const named = (node: string, name: string) => node === name || strip(node) === name || strip(node.slice(node.lastIndexOf('.') + 1)) === name;
  const nodes = new Map(snap.nodes.map((n) => [n.id, n]));
  /** The definition a node stands for (SPEC §2): its file, its name, its span over the name's line. Of several it is the
   * outermost, which comes first: an inner one's own node does not reach the outer one's name. The constructor of an
   * unnamed class stands for nothing, and the search ends there: what lies inside it is not what the node is. */
  const held = (n: Snap['nodes'][number]): Def | null => {
    if (n.kind === 'file' || n.kind === 'import') return null;
    const fits = e.recording.programs.get(n.file)?.defs.find((d) => d.names.some((m) => named(n.name, m.name) && n.start <= m.line && m.line <= n.end));
    return fits?.unit.names.length ? fits.unit : null;
  };
  /** The caller an edge's source stands for (SPEC §3): the definition it holds, else the one around it, else the file. The
   * node is found by its name on its first line; one whose name is not there is the unnamed function that starts on it,
   * else in the innermost named one that does. */
  const source = (n: Snap['nodes'][number]): string => {
    const p = e.recording.programs.get(n.file); const own = held(n);
    if (own || !p || n.kind === 'file' || p.lineStarts[n.start - 1] === undefined) return idOf(own, n.file);
    const from = p.lineStarts[n.start - 1]; const text = p.text.slice(from, p.lineStarts[n.start]);
    const name = strip(n.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const at = name ? text.search(new RegExp(`(?<![\\w$])${name}(?![\\w$])`)) : -1;
    const starting = p.defs.filter((d) => d.startLine === n.start); const unnamed = starting.find((d) => !d.unit.names.length);
    return idOf(at >= 0 ? around(p, from + at) : unnamed || !starting.length ? around(p, unnamed?.start ?? from) : starting.at(-1).unit, n.file);
  };
  const found = { asserted: new Set<string>(), guessed: new Set<string>() };
  for (const x of snap.edges) {
    if (x.kind !== 'calls' && x.kind !== 'instantiates') continue;
    const s = nodes.get(x.src); const t = nodes.get(x.dst); const callee = t && held(t);
    // An edge recorded at its target's own first line is no call (SPEC §3, `skip-framework-self-site`).
    if (!s || !callee || (x.line != null && s.file === t.file && x.line === t.start)) continue;
    found[x.provenance == null ? 'asserted' : 'guessed'].add(`${source(s)} -> ${idOf(callee, callee.file)}`);
  }
  return e.pairs.map((p) => ({ ...p, verdict: found.asserted.has(p.key) ? 'hit' : found.guessed.has(p.key) ? 'guess' : 'miss' }));
}

function main() {
  const fail = (msg: string): never => { console.error(msg); process.exit(2); };
  const args = process.argv.slice(2);
  const option = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : null; };
  const jsonOut = option('--json'); const subj = subject(option('--subject') ?? 'codegraph');
  const [buildArg, ...only] = args;
  const build = buildArg && buildFor(subj, buildArg);
  const bench = process.env.JELLY_DIR ?? path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'graph-assay/oracle/bench/jelly');
  const suiteDir = (s: string) => path.join(bench, 'tests', s);
  if (!build || !fs.existsSync(build) || !SUITES.every((s) => fs.existsSync(suiteDir(s)))) fail('usage: node benchmarks/jelly.ts [--subject name] <build | default> [micro | approx | suite/program ...] [--json out.json]  (run tools/fetch-benchmarks.sh first)');
  const ts = loadTypeScript();
  if (!ts) fail("benchmarks/jelly.ts reads the programs with typescript, a dev dependency: run 'npm ci --ignore-scripts' in the repository first");
  const all = SUITES.flatMap((s) => listRecordings(suiteDir(s)).map((n) => `${s}/${n}`)).filter((n) => !Object.hasOwn(LEFT_OUT, n));
  const picks = (n: string, o: string) => n === o || n.startsWith(`${o}/`);
  // Fail closed: a mistyped name must not print a zero total and exit 0.
  for (const o of only) if (Object.hasOwn(LEFT_OUT, o)) fail(`${o} is left out: ${LEFT_OUT[o].replace('its recording has', 'a recording in')}`);
  const unknown = only.filter((o) => !all.some((n) => picks(n, o)));
  if (unknown.length) fail(`unknown suite or program: ${unknown.join(', ')} (suites: ${SUITES.join(', ')})`);
  const names = all.filter((n) => !only.length || only.some((o) => picks(n, o)));
  if (!names.length) fail(`no recordings under ${path.join(bench, 'tests')}`);
  // The whole expected set first, so a recording that cannot be read stops the run before any tool does.
  const sets = names.map((name) => {
    const [suite, rec] = name.split('/');
    try { return { name, suite, set: expectedSet(readRecording(ts, suiteDir(suite), rec)) }; } catch (e) { return fail(`${name}: ${e.message}`); }
  });
  const expectedSha256 = createHash('sha256').update(sets.flatMap(({ name, set }) => set.pairs.map((p) => `${name} ${p.key}\n`)).sort().join('')).digest('hex');

  const HOW = ['own', 'another', 'class'] as const;
  const empty = () => ({ programs: 0, expected: 0, hit: 0, guessOnly: 0, errors: 0, split: Object.fromEntries(HOW.map((h) => [h, { expected: 0, hit: 0 }])), leftOut: Object.fromEntries(REASONS.map((r) => [r, 0])) });
  const suites = Object.fromEntries([...new Set(sets.map((s) => s.suite))].map((s) => [s, empty()]));
  const results = [];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-jelly-'));
  try {
    for (const { name, suite, set } of sets) {
      const dir = path.join(work, name.replace('/', '__'));
      for (const f of set.recording.files) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.copyFileSync(path.join(suiteDir(suite), f), path.join(dir, f)); }
      fs.mkdirSync(dir, { recursive: true });
      const r = subj.index(dir, build);
      // An index that fails counts every pair as a miss, as in the PyCG benchmark (SPEC §9).
      const pairs = r.ok ? score(set, subj.snapshot(dir, { build })) : set.pairs.map((p) => ({ ...p, verdict: 'miss' as const }));
      const t = suites[suite]; t.programs++; if (!r.ok) t.errors++;
      for (const p of pairs) { t.expected++; t.split[p.how].expected++; if (p.verdict === 'hit') { t.hit++; t.split[p.how].hit++; } else if (p.verdict === 'guess') t.guessOnly++; }
      for (const k of REASONS) t.leftOut[k] += set.leftOut[k];
      const hit = pairs.filter((p) => p.verdict === 'hit').length;
      const of = (v: string) => pairs.filter((p) => p.verdict === v).map((p) => p.label);
      results.push({ name, ...(r.ok ? {} : { error: r.output.trim().split('\n').slice(-2).join(' | ') }), expected: pairs.length, hit, misses: of('miss'), guessOnly: of('guess'), leftOut: set.leftOut });
    }
  } finally { fs.rmSync(work, { recursive: true, force: true }); }

  for (const r of results) {
    if (r.error !== undefined) { console.log(`ERROR  ${r.name}: ${r.error}`); continue; }
    if (r.hit === r.expected) continue;
    console.log(`FAIL   ${r.name.padEnd(42)} ${r.hit}/${r.expected}`);
    for (const m of r.misses) console.log(`         miss  ${m}`);
    for (const g of r.guessOnly) console.log(`         guess ${g}`);
  }
  const cell = (x: { hit: number; expected: number }, w: number) => `${x.hit}/${x.expected}`.padStart(w);
  console.log('\nsuite   programs   found          own name  another way      class  guess-only');
  for (const [s, v] of Object.entries(suites)) {
    console.log(`${s.padEnd(7)} ${String(v.programs).padStart(8)} ${cell(v, 7)} ${(v.expected ? `${Math.round((100 * v.hit) / v.expected)}%` : '-').padStart(5)} ${cell(v.split.own, 11)} ${cell(v.split.another, 12)} ${cell(v.split.class, 10)} ${String(v.guessOnly).padStart(11)}${v.errors ? `  (${v.errors} errors)` : ''}`);
  }
  console.log('\nleft out (recorded calls)');
  for (const [s, v] of Object.entries(suites)) console.log(`${s.padEnd(7)} ${REASONS.map((k) => `${k} ${v.leftOut[k]}`).join(', ')}`);
  if (!only.length) for (const [n, why] of Object.entries(LEFT_OUT)) console.log(`${n}: ${why}`);
  console.log(`expected set: ${sets.reduce((k, { set }) => k + set.pairs.length, 0)} pairs, sha256 ${expectedSha256}`);
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ spec: SPEC_VERSION, subject: subj.name, adapterSha256: adapterHash(subj.name), only, expectedSha256, suites, results }, null, 1));
  // A failed index means the run is not a measurement: exit 1. A miss is a score.
  if (results.some((r) => r.error !== undefined)) process.exit(1);
}

if (isMain(import.meta.url)) main();
