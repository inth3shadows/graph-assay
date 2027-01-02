// The code-review-graph subject (`crg`, https://github.com/tirth8205/code-review-graph, MIT): index a
// directory with `code-review-graph build` in a sandboxed HOME and data dir, keep the graph's nodes
// and edges (paths made relative to the repo) as a small SQLite file inside the indexed dir, and map
// that to a snapshot v1. This is the only place in graph-assay that knows crg's storage schema.
// Install: tools/setup.sh (PyPI 2.4.0, core only, hash-locked by docker/crg-requirements.lock).
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { config } from '../config.ts';
import { SNAPSHOT_SCHEMA } from '../snapshot.ts';
import { adapterHash } from '../provenance.ts';
import { isMain } from '../main.ts';
import * as sandbox from '../sandbox.ts';
import type { Snapshot, SnapshotEdge, SnapshotNode, Unresolved } from '../types.ts';
import { askVersion, type VersionInfo } from './version.ts';

export const name = 'code-review-graph';
/** Where index() leaves the graph, inside the indexed dir; dropped before the next index. */
const OUT = '.graph-assay';
const DB = 'crg.db';
/** crg writes `<repo>/.code-review-graph/.gitignore` even with CRG_DATA_DIR elsewhere. */
const OWN = '.code-review-graph';

export const defaultBuild = () => path.join(config.subjects, 'code-review-graph', 'venv', 'bin', 'code-review-graph');

// Environment a build may see: locale, PATH and crg's own parse switches; never its data, home,
// enrichment or any embedding-provider setting, which the sandbox sets or leaves off.
const PASS_ENV = /^(PATH|LANG|LC_[A-Z]+|TZ|CRG_(SERIAL_PARSE|GIT_TIMEOUT))$/;
/** The index runs isolated (lib/sandbox.ts: unshare or docker), not with network access. */
export const canIsolateNetwork = sandbox.isolated;

/**
 * Index `dir` with the crg binary `build`: one `build` (full parse, core install: no embeddings;
 * Jedi enrichment forced off) with HOME, CRG_HOME and CRG_DATA_DIR in a temp dir, an allowlisted
 * environment and isolation where it can (lib/sandbox.ts). The repo root is pinned to `dir` (`--repo` and
 * CRG_REPO_ROOT; crg otherwise walks up to the nearest .git). It runs from HOME, not from `dir`: crg starts
 * `python -c`, which imports modules from its working directory first (PYTHONSAFEPATH, Python 3.11 and newer, says
 * the same to a process that changes directory). Then copy the graph's `nodes` and
 * `edges`, paths made relative to `dir`, to `dir`/.graph-assay/crg.db. `home` keeps HOME and data
 * across calls (then `args: ['update']` is incremental); `build` and `update` args extract again,
 * other `args` run as `<build> <args>` in the same sandbox.
 * Returns {ok, status, signal, output, stdout, ms}.
 */
function indexOnce(dir, build = defaultBuild(), { timeoutMs = 600_000, home = null, args = null, nice = false, env: extra = {}, reader = {} as { ms?: number; mb?: number }, timeFile = null as string | null, first = true } = {}) {
  dir = path.resolve(dir); // the tool runs from HOME: a relative dir would name another one there
  const indexing = !args || args[0] === 'build' || args[0] === 'update';
  if (indexing && !timeFile) needReader(); // who gives a file for the time (oracle/run.sh) has asked already
  const ownHome = !home;
  const h = path.resolve(home || fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-home-')));
  const data = path.join(h, 'crg-data');
  fs.mkdirSync(path.join(h, 'tmp'), { recursive: true });
  const out = path.join(dir, OUT);
  if (indexing) fs.rmSync(out, { recursive: true, force: true });
  const env: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => PASS_ENV.test(k))),
    HOME: h, XDG_CONFIG_HOME: path.join(h, '.config'), XDG_CACHE_HOME: path.join(h, '.cache'), TMPDIR: path.join(h, 'tmp'),
    CRG_HOME: path.join(h, '.crg'), CRG_DATA_DIR: data, CRG_DISABLE_ENRICHMENT: '1', NO_COLOR: '1', DO_NOT_TRACK: '1',
    PYTHONDONTWRITEBYTECODE: '1', ...extra, CRG_REPO_ROOT: dir, PYTHONSAFEPATH: '1',
  };
  // build and update need --repo: update ignores CRG_REPO_ROOT and walks up to the nearest .git
  let cmd: string[] = args ?? ['build'];
  if ((cmd[0] === 'build' || cmd[0] === 'update') && !cmd.some((a) => a === '--repo' || a.startsWith('--repo='))) cmd = [...cmd, '--repo', dir];
  const t0 = Date.now();
  try {
    // the repo read-only: crg writes its graph under HOME, and its marker dir OWN in a repo with no
    // .git (it fails without); a plain dir made here, a link or file the repository tracks there removed
    const marker = path.join(dir, OWN);
    const prep = sandbox.isolated() ? sandbox.outputDir(marker) : null;
    if (prep) return { ok: false, status: null, signal: null, output: prep, stdout: '', ms: Date.now() - t0 };
    const r = sandbox.runTool([path.resolve(build), ...cmd], { cwd: h, env, timeoutMs, nice, rw: [marker, h], ro: [dir], venv: true }, first);
    const ms = Date.now() - t0; writeTime(timeFile); // the tool's own time, without the reader's
    let output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n[graph-assay] spawn failed: ${r.error.message}` : ''}${r.signal ? `\n[graph-assay] killed by ${r.signal}` : ''}`;
    let ok = r.status === 0;
    // the tool could write its store and its marker dir: nothing in them may be a link or a special file
    const bad = ok && indexing ? sandbox.vetAll(data, marker, out) : null;
    if (bad) { ok = false; output += `\n${bad}`; }
    if (ok && indexing) {
      const store = path.join(data, 'graph.db');
      if (!fs.existsSync(store)) { ok = false; output += '\n[graph-assay] crg wrote no graph.db'; }
      else {
        // the store and the output dir were writable inside the sandbox: follow no link out of them
        try {
          sandbox.confined(h, store); sandbox.confined(dir, out); fs.mkdirSync(out, { recursive: true });
          const why = readStore(store, dir, { nice, timeFile, ...reader }); if (why) { ok = false; output += `\n${why}`; }
        } catch (e) { ok = false; output += `\n[graph-assay] extract failed: ${e.message}`; }
      }
    }
    return { ok, status: r.status, signal: r.signal, output, stdout: r.stdout ?? '', ms };
  } finally {
    if (ownHome) sandbox.remove(h);
  }
}
/** indexOnce(), which takes the same. `first`: whether this is the tool's first run on the repository (lib/sandbox.ts runTool). Without it, a run with no `args` is. */
export const index: typeof indexOnce = (dir, build, o = {}) => { const first = o.first ?? (o.args == null); return sandbox.firstRun(first, () => indexOnce(dir, build, { ...o, first })); };

/** The limits of the process that reads a store (readStore): milliseconds, MB for each file that it writes, MB of heap. The same on every machine,
 * so that a store is read or refused alike everywhere. */
const READER = { ms: 120_000, mb: 1024, heap: 2048 };
/** Starts what follows its first argument (512-byte blocks) with a limit on the size of a file and without core files. Node starts the shell, so that
 * it is the sandbox's own: as the first program, docker would mount the host's over it. */
const LIMITED = `const r = require('node:child_process').spawnSync('/bin/sh', ['-c', 'ulimit -c 0 && ulimit -f "$1" && shift && exec "$@"', 'sh', ...process.argv.slice(1)], { stdio: 'inherit' }); process.exit(r.status ?? 1);`;

/**
 * Copy the graph out of `store` into `dir`/.graph-assay with extract(), in a process of its own in the sandbox: a tool wrote the store, and a
 * value in it can end Node or fill the disk. Unless the caller takes the snapshot in another process (it then names a file for the time, below),
 * the process also reads the copy once, as snapshot() will. Returns why it failed, or null; after a failure the output dir is gone.
 *
 * `timeFile`: a file for the seconds that this took beyond extract() itself: they are graph-assay's, and no part of the tool's index time.
 */
function readStore(store: string, dir: string, { ms = READER.ms, mb = READER.mb, nice = false, timeFile = null as string | null } = {}): string | null {
  const out = path.join(dir, OUT); const lib = path.resolve(import.meta.dirname, '..');
  const t0 = performance.now();
  const r = sandbox.run([process.execPath, '-e', LIMITED, String(mb * 2048), process.execPath, '--no-warnings', `--max-old-space-size=${READER.heap}`,
    import.meta.filename, 'read', store, dir, String(mb), ...(timeFile ? [] : ['trial'])], {
    // lib/config.ts asks for the home directory, which a user without a passwd entry has only by name
    cwd: out, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/nonexistent' }, timeoutMs: ms, nice,
    // SQLite opens a store in write-ahead mode, as crg's is, only where it can write beside it
    rw: [out, path.dirname(store)], ro: [dir, lib, path.join(lib, '..', 'schema')],
  });
  const took = performance.now() - t0;
  writeTime(timeFile, (Math.max(0, took - Number(/^\[reader\] (\d+)$/m.exec(r.stdout)?.[1] ?? 0)) / 1000).toFixed(2));
  const bad = r.status === 0 ? sandbox.vetAll(out) : null;
  if (r.status === 0 && !bad) return null;
  sandbox.remove(out);
  if (bad) return `[graph-assay] extract failed: ${bad}`;
  // our own error, or what Node says when it ends itself (its first line, `# Fatal error in , line 0`, says nothing)
  const said = /^(?:Error: |FATAL ERROR: |# (?!Fatal error in)\S).*$/m.exec(r.stderr)?.[0] ?? `${r.stderr} ${r.error?.message ?? ''}`;
  const why = took >= ms ? `not done in ${ms / 1000} s` : said.replace(/\s+/g, ' ').trim().slice(0, 300) || `exit ${r.status}`;
  return `[graph-assay] extract failed: ${/^\[reader\] started$/m.test(r.stdout) || took >= ms ? '' : "graph-assay's own reader did not start: "}${why}`;
}

/** Puts `seconds` in `file`, where one is given, as a new file; without them, only removes what the tool left there, which would
 * be taken off its time. A folder is never removed: there is no time then. */
function writeTime(file: string | null, seconds?: string) {
  if (!file) return;
  const dir = path.dirname(file); try { fs.chmodSync(dir, (fs.statSync(dir).mode & 0o7777) | 0o700); } catch { /* another user's: the tool cannot have locked it */ }
  try { fs.unlinkSync(file); } catch { /* none there, or a folder */ }
  if (seconds) try { fs.writeFileSync(file, `${seconds}\n`, { flag: 'wx' }); } catch { /* the tool's time then holds the reader's */ }
}

/** Whether readStore() works on this machine: it reads a small store of graph-assay's own. Asked before the tool runs (needReader(), and
 * oracle/run.sh), so that where the process cannot start there is no result, and not a failed index of the tool (SPEC §8). Returns why it does not
 * work, or null. */
export function checkReader(): string | null {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-reader-'));
  try {
    const dir = path.join(tmp, 'repo'); const store = path.join(tmp, 'store', 'graph.db');
    fs.mkdirSync(path.join(dir, OUT), { recursive: true }); fs.mkdirSync(path.dirname(store));
    const db = new DatabaseSync(store);
    try { db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE nodes (kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, line_start INTEGER, line_end INTEGER, language TEXT);
      CREATE TABLE edges (id INTEGER, kind TEXT, source_qualified TEXT, target_qualified TEXT, file_path TEXT, line INTEGER, extra TEXT, confidence_tier TEXT);`); } finally { db.close(); }
    return readStore(store, dir);
  } finally { sandbox.remove(tmp); }
}

let readerWorks = false;
/** Throws where checkReader() finds that no store can be read here. index() asks before the tool runs, until the answer was yes once in this process;
 * whoever says `asked` has done so in another process. */
export function needReader(asked = false) {
  readerWorks ||= asked; if (readerWorks) return;
  const why = checkReader(); if (why) throw new Error(`graph-assay cannot read a store of ${name} here, so it was not run: ${why}`);
  readerWorks = true;
}

/** `snapshot <dir> <file> <build>` in a process of its own with the time and the heap of READER: oracle/run.sh takes the snapshot apart from the
 * index, and what the graph holds comes from the tool. Returns how that process ended, or null when it wrote the snapshot. */
export function limitedSnapshot(dir: string, file: string, build: string | null, { ms = READER.ms, heap = READER.heap } = {}): string | null {
  const r = spawnSync(process.execPath, ['--no-warnings', `--max-old-space-size=${heap}`, import.meta.filename, 'snapshot', dir, file, ...(build === null ? [] : [build])],
    { stdio: 'inherit', timeout: ms, killSignal: 'SIGKILL' });
  if (r.status === 0) return null;
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return `not done in ${ms / 1000} s`;
  return r.error?.message ?? (r.signal ? `killed by ${r.signal}` : `exit ${r.status}`);
}

/** Copy the nodes and edges of crg's store `from` into a new SQLite file `to`, with every path
 * (crg stores absolute ones, also inside qualified names and edge metadata) made relative to `root`. */
export function extract(from: string, to: string, root: string) {
  fs.rmSync(to, { force: true });
  // The repo as given and as resolved (a temp dir behind a symlink; on macOS /var/... resolves to
  // /private/var/..., which holds the given path as text), each also with any backslash as the
  // forward slash crg writes in its place: strip whichever crg wrote, longest first, and only where a
  // value starts with it.
  const roots = [path.resolve(root), fs.realpathSync(root)];
  const prefixes = [...new Set([...roots, ...roots.map((p) => p.replace(/\\/g, '/'))])].map((p) => `${p}/`).sort((a, b) => b.length - a.length);
  const rel = (v: any) => { if (typeof v !== 'string') return v; const p = prefixes.find((x) => v.startsWith(x)); return p ? v.slice(p.length) : v; };
  // Edge metadata is JSON that Python wrote (non-ASCII escaped as \uXXXX): parse it and strip every
  // string inside, keys included, so the escaping never hides a path. JSON that does not parse (Python
  // writes NaN) is stripped as text, wherever a string starts with a prefix in either spelling.
  const deep = (v: any): any => (typeof v === 'string' ? rel(v) : Array.isArray(v) ? v.map(deep)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [rel(k), deep(x)])) : v);
  const pyEscape = (t: string) => JSON.stringify(t).slice(1, -1).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const quoted = [...new Set(prefixes.flatMap((p) => [JSON.stringify(p).slice(0, -1), `"${pyEscape(p)}`]))].sort((a, b) => b.length - a.length);
  const relJson = (v: any) => {
    if (typeof v !== 'string') return v;
    try { return JSON.stringify(deep(JSON.parse(v))); } catch { return quoted.reduce((t, q) => t.split(q).join('"'), v); }
  };
  // Written under a temporary name and renamed once complete: a failed copy leaves no crg.db that
  // snapshot() would read as an empty graph.
  const tmp = `${to}.tmp`;
  fs.rmSync(tmp, { force: true });
  let src: DatabaseSync | null = null; let db: DatabaseSync | null = null;
  try {
    src = new DatabaseSync(from, { readOnly: true });
    db = new DatabaseSync(tmp);
    db.exec(`CREATE TABLE nodes (kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, line_start INTEGER, line_end INTEGER, language TEXT);
             CREATE TABLE edges (id INTEGER, kind TEXT, source_qualified TEXT, target_qualified TEXT, file_path TEXT, line INTEGER, extra TEXT, confidence_tier TEXT);
             BEGIN;`);
    const putNode = db.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const n of src.prepare('SELECT kind, name, qualified_name, file_path, line_start, line_end, language FROM nodes').iterate() as Iterable<any>)
      putNode.run(n.kind, rel(n.name), rel(n.qualified_name), rel(n.file_path), n.line_start, n.line_end, n.language);
    const putEdge = db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const e of src.prepare('SELECT id, kind, source_qualified, target_qualified, file_path, line, extra, confidence_tier FROM edges').iterate() as Iterable<any>)
      putEdge.run(e.id, e.kind, rel(e.source_qualified), rel(e.target_qualified), rel(e.file_path), e.line, relJson(e.extra), e.confidence_tier);
    db.exec('COMMIT;');
    db.close(); db = null;
    fs.renameSync(tmp, to);
  } finally {
    db?.close(); src?.close();
    fs.rmSync(tmp, { force: true });
  }
}

/** The release version the program reports (`code-review-graph 2.4.0`), or null. */
export function versionInfo(build = defaultBuild()): VersionInfo {
  return askVersion(build, { env: () => ({ PATH: '/usr/bin:/bin' }), venv: true });
}
export const version = (build = defaultBuild()) => versionInfo(build).version;

const KIND = { CALLS: 'calls', CONTAINS: 'contains', IMPORTS_FROM: 'imports', REFERENCES: 'references', INHERITS: 'extends',
  IMPLEMENTS: 'implements' };
// crg's own tiers (graph.py v2.4.0): EXTRACTED (the source names the symbol and the node exists),
// INFERRED (a resolver chose the node from other evidence, e.g. a receiver's class), AMBIGUOUS
// (several nodes fit and nothing chooses), UNRESOLVED (no node). SPEC Terms: the subject's marking
// decides; only AMBIGUOUS says the target is a guess. crg stores an ambiguous call with a bare target
// and its candidates in `extra.ambiguous_targets`; snapshot() links it to each candidate as guessed.
const GUESSED = new Set(['AMBIGUOUS']);
/** crg's symbol part of a qualified name: `<file>::<Class>.<member>[:S<hash>[:n]]` -> `Class.member`. */
const symbol = (id: string) => { const cut = id.indexOf('::'); return (cut >= 0 ? id.slice(cut + 2) : id).replace(/:S[0-9a-f]+(?::\d+)?$/, ''); };
// `ns.I.m(a.b)` -> ['ns', 'I', 'm(a.b)']: dots inside a signature stay.
const segments = (q: string) => { const out: string[] = []; let cur = ''; let depth = 0; for (const ch of q) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === '.' && !depth) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out; };

/**
 * Give every definition node its container chain (`Class::method`, `Outer::Inner::m`, `f::inner`).
 * crg's symbol names a member's owner (`Router.Host` for a Go receiver method, `Main.N.b`, `Inner.m`
 * for a nested class's method, `C.helper` for a function nested in a method): the owner is the node
 * of the same file with that symbol, else one whose symbol ends in it (`Outer.Inner` for `Inner`);
 * of several, one whose span holds the node, the smallest such, else the first. crg's hash suffix on
 * repeated names (`A.m:S<hash>`) is ignored, so spans decide between same-named classes. When a
 * definition inside the owner holds the node more tightly (the method `m` around `C.helper`), that one
 * is the container. A symbol with no owner node keeps its own segments (a C++ namespace, a receiver
 * type declared elsewhere). A bare symbol (a top-level or nested function) is held by the innermost
 * node of the same file whose span strictly holds it. Two definitions on one span (a one-line nested
 * function) cannot be told apart by spans and nest only where the symbol says so.
 */
function qualify(nodes: SnapshotNode[]) {
  const byFile = new Map<string, SnapshotNode[]>();
  for (const n of nodes) if (n.kind !== 'file') (byFile.get(n.file) ?? byFile.set(n.file, []).get(n.file)).push(n);
  const spans = (o: SnapshotNode, n: SnapshotNode) => o.start <= n.start && n.end <= o.end;
  const same = (o: SnapshotNode, n: SnapshotNode) => o.start === n.start && o.end === n.end;
  for (const list of byFile.values()) {
    // A name crg writes with dots (`Foo.prototype.bar`, `module.exports`, a test description) is one
    // segment: only what precedes it in the symbol names an owner.
    const segsOf = (n: SnapshotNode) => {
      const sym = symbol(n.id);
      if (!n.name.includes('.')) return segments(sym);
      if (sym === n.name) return [sym];
      return sym.endsWith(`.${n.name}`) ? [...segments(sym.slice(0, -n.name.length - 1)), n.name] : segments(sym);
    };
    const segs = new Map(list.map((n) => [n, segsOf(n)]));
    // every node under its symbol, and under each dotted tail of it (`Outer.Inner` also as `Inner`)
    const exact = new Map<string, SnapshotNode[]>(); const tail = new Map<string, SnapshotNode[]>();
    const add = (m: Map<string, SnapshotNode[]>, k: string, n: SnapshotNode) => (m.get(k) ?? m.set(k, []).get(k)).push(n);
    for (const n of list) { const s = segs.get(n); add(exact, s.join('.'), n); for (let i = 1; i < s.length; i++) add(tail, s.slice(i).join('.'), n); }
    // innermost strict span holder, by a stack walk (an AST's spans nest; equal spans never hold each other)
    const holder = new Map<SnapshotNode, SnapshotNode>();
    const stack: SnapshotNode[] = [];
    for (const n of [...list].sort((a, b) => a.start - b.start || b.end - a.end)) {
      while (stack.length && (!spans(stack[stack.length - 1], n) || same(stack[stack.length - 1], n))) stack.pop();
      if (stack.length) holder.set(n, stack[stack.length - 1]);
      stack.push(n);
    }
    const pick = (n: SnapshotNode, cands: SnapshotNode[] | undefined) => {
      let best: SnapshotNode | null = null;
      for (const o of cands ?? []) if (o !== n && spans(o, n) && (!best || o.end - o.start < best.end - best.start)) best = o;
      return best;
    };
    const done = new Map<SnapshotNode, string>();
    const chain = (n: SnapshotNode, seen: Set<SnapshotNode>): string => {
      if (done.has(n)) return done.get(n);
      if (seen.has(n)) return n.name; // owners and holders cannot cycle on real input; never loop on bad input
      seen.add(n);
      const s = segs.get(n);
      const h = holder.get(n);
      let outer: string | null = null;
      if (s.length > 1) {
        const prefix = s.slice(0, -1).join('.');
        const first = (c: SnapshotNode[] | undefined) => c?.find((o) => o !== n) ?? null;
        const owner = pick(n, exact.get(prefix)) ?? pick(n, tail.get(prefix)) ?? first(exact.get(prefix)) ?? first(tail.get(prefix));
        if (!owner) outer = s.slice(0, -1).map((x) => x.replace(/\(.*\)$/, '')).join('::');
        else {
          // a definition nested deeper under the owner holds the node more tightly: the method `m`
          // around `C.helper`, or around Rust's `Foo.helper` where `struct Foo` is declared apart
          const o = chain(owner, seen);
          outer = h && h !== owner && chain(h, seen).startsWith(`${o}::`) ? chain(h, seen) : o;
        }
      } else if (h) outer = chain(h, seen);
      const q = outer ? `${outer}::${n.name}` : n.name;
      done.set(n, q);
      return q;
    };
    for (const n of list) n.qname = chain(n, new Set());
  }
}

const internal = (p: string) => p === OUT || p.startsWith(`${OUT}/`) || p === OWN || p.startsWith(`${OWN}/`);

/** Map `dir`/.graph-assay/crg.db (left there by index()) to a snapshot v1. */
export function snapshot(dir: string, { build = null as string | null } = {}): Snapshot {
  dir = path.resolve(dir); // relative dirs would resolve twice once the tool runs with cwd = dir
  const bad = sandbox.vet(path.join(dir, OUT)); if (bad) throw new Error(bad);
  const db = new DatabaseSync(sandbox.confined(dir, path.join(dir, OUT, DB)), { readOnly: true });
  try {
    type Row = { kind: string; name: string; qname: string; file: string; start: number | null; end: number | null; language: string | null };
    const rows = db.prepare(`SELECT kind, name, qualified_name AS qname, file_path AS file, line_start AS start, line_end AS "end",
                                    language FROM nodes ORDER BY file_path, line_start, qualified_name`).all() as unknown as Row[];
    const er = db.prepare(`SELECT kind, source_qualified AS src, target_qualified AS dst, file_path AS file, line, extra,
                                  confidence_tier AS tier FROM edges ORDER BY id`).all() as unknown as
      { kind: string; src: string; dst: string; file: string; line: number | null; extra: string; tier: string | null }[];
    const nodes: SnapshotNode[] = [];
    for (const n of rows) {
      if (!n.file || internal(n.file)) continue;
      const start = n.start ?? 1;
      if (n.kind === 'File') {
        nodes.push({ id: n.qname, kind: 'file', name: n.file, qname: n.file, file: n.file, language: n.language, start: 1, end: Math.max(1, n.end ?? 1) });
        continue;
      }
      // qname is filled in below by qualify()
      nodes.push({ id: n.qname, kind: n.kind.toLowerCase(), name: n.name, qname: n.name, file: n.file,
        language: n.language, start, end: Math.max(start, n.end ?? start) });
    }
    qualify(nodes);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const edges: SnapshotEdge[] = [];
    const unresolved: Unresolved[] = [];
    for (const e of er) {
      let x: Record<string, any> = {};
      try { x = JSON.parse(e.extra || '{}'); } catch { /* malformed extra: no metadata */ }
      const ref = typeof x.member_call === 'string' ? x.member_call : null;
      const line = Number.isInteger(e.line) && e.line > 0 ? e.line : null;
      if (!byId.has(e.src)) continue;
      if (!byId.has(e.dst)) {
        // An ambiguous call names a bare target and lists the candidates it could not choose between:
        // one guessed edge to each candidate the snapshot holds.
        const candidates = e.tier === 'AMBIGUOUS' && Array.isArray(x.ambiguous_targets) ? [...new Set(x.ambiguous_targets)].filter((t: any) => byId.has(t)) : [];
        for (const t of candidates) edges.push({ kind: KIND[e.kind] ?? e.kind.toLowerCase(), src: e.src, dst: t, line, col: null, ref,
          resolvedBy: e.tier, provenance: 'ambiguous' });
        if (candidates.length) continue;
        // An unresolved call names a bare target (`print`, `get`); other kinds to a non-node are dropped.
        if (e.kind === 'CALLS' && line) unresolved.push({ src: e.src, file: e.file, line, col: null, name: ref ?? e.dst, kind: 'calls' });
        continue;
      }
      edges.push({ kind: KIND[e.kind] ?? e.kind.toLowerCase(), src: e.src, dst: e.dst, line, col: null, ref,
        resolvedBy: e.tier ?? null, provenance: e.tier && GUESSED.has(e.tier) ? e.tier.toLowerCase() : null });
    }
    const files = nodes.filter((n) => n.kind === 'file').map((n) => ({ path: n.file, language: n.language ?? null }));
    return {
      schema: SNAPSHOT_SCHEMA,
      subject: { name, adapterSha256: adapterHash(name), version: build ? version(build) : null, config: { install: 'core', enrichment: false } },
      capabilities: {
        // one edge per (caller, callee, line): two calls on one line are one edge, and no columns
        siteLines: true, siteColumns: false, columnEncoding: null, unresolved: true, provenance: true,
        edgeKinds: [...new Set(edges.map((e) => e.kind))].sort(),
      },
      files,
      nodes,
      edges,
      unresolved,
    };
  } finally {
    db.close();
  }
}

// CLI: node lib/subjects/code-review-graph.ts index <dir> [binary [file for the reader's seconds]] | snapshot <dir> <out.json> [binary] | limited-snapshot (the same, within limits) | check-reader
if (isMain(import.meta.url)) {
  const [cmd, dir, a, b] = process.argv.slice(2);
  if (cmd === 'index' && dir) {
    sandbox.indexCommand(() => index(dir, a ?? defaultBuild(), { nice: process.env.CGQA_NICE === '1', timeFile: b ?? null }));
  } else if (cmd === 'snapshot' && dir && a) {
    const { writeSnapshot } = await import('../snapshot.ts');
    writeSnapshot(a, snapshot(dir, { build: b ?? null }));
  } else if (cmd === 'check-reader') {
    const why = checkReader(); if (why) { console.error(why); process.exit(1); }
  } else if (cmd === 'limited-snapshot' && dir && a) {
    const why = limitedSnapshot(dir, a, b ?? null); if (why) { console.error(`[graph-assay] snapshot failed: ${why}`); process.exit(1); }
  } else if (cmd === 'read' && dir && a && b) { // what readStore() starts: read <store> <dir> <MB> [trial]
    console.log('[reader] started');
    try {
      const t0 = performance.now(); extract(dir, path.join(a, OUT, DB), a); console.log(`[reader] ${Math.round(performance.now() - t0)}`);
      if (process.argv[6] === 'trial') snapshot(a);
    } catch (e) { console.error(`Error: ${String(e.message).replace(/\s+/g, ' ').slice(0, 300)}`); process.exit(1); }
  } else {
    console.error('usage: code-review-graph.ts index <dir> [binary [time file]] | snapshot <dir> <out.json> [binary] | limited-snapshot <dir> <out.json> [binary] | check-reader');
    process.exit(2);
  }
}
