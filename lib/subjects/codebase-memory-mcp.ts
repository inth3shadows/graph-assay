// The codebase-memory-mcp subject (`cbm`, https://github.com/DeusData/codebase-memory-mcp, MIT): index
// a directory with the release binary in a sandboxed HOME and cache, keep the graph's nodes and edges
// as a small SQLite file inside the indexed dir, and map that to a snapshot v1. This is the only place
// in graph-assay that knows cbm's storage schema. Install: tools/setup.sh (pinned release, sha256).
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
import type { Snapshot, SnapshotEdge, SnapshotNode } from '../types.ts';
import { askVersion, type VersionInfo } from './version.ts';

export const name = 'codebase-memory-mcp';
/** Where index() leaves the graph, inside the indexed dir; dropped before the next index. */
const OUT = '.graph-assay';
const DB = 'cbm.db';
/** The project name cbm stores; every qualified name starts with `<PROJECT>.`. */
const PROJECT = 'graph-assay';

export const defaultBuild = () => path.join(config.subjects, 'codebase-memory-mcp', 'codebase-memory-mcp');

// Environment an index may see: locale, PATH and cbm's own tuning switches; never its cache, root,
// download or diagnostics settings, which the sandbox sets or leaves off.
const PASS_ENV = /^(PATH|LANG|LC_[A-Z]+|TZ|CBM_(WORKERS|MEM_BUDGET_MB|LOG_LEVEL))$/;
/** The index runs isolated (lib/sandbox.ts: unshare or docker), not with network access. */
export const canIsolateNetwork = sandbox.isolated;

/**
 * Index `dir` with the cbm binary `build`: one-shot `cli index_repository` (mode full, no
 * persistence artifact in the repo), HOME and CBM_CACHE_DIR in a temp dir, CBM_ALLOWED_ROOT = `dir`,
 * an allowlisted environment and isolation where it can (lib/sandbox.ts). Then copy the project's `nodes`
 * and `edges` tables to `dir`/.graph-assay/cbm.db (the full store carries search indexes and vectors
 * a snapshot never reads). `home` keeps HOME and cache across calls (incremental re-index); `args`
 * other than the default run as `<build> <args>` in the same sandbox. Returns {ok, status, signal,
 * output, stdout, ms}.
 */
function indexOnce(dir, build = defaultBuild(), { timeoutMs = 600_000, home = null, args = null, nice = false, env: extra = {}, reader = {} as { ms?: number; mb?: number }, timeFile = null as string | null, first = true } = {}) {
  dir = path.resolve(dir); // relative dirs would resolve twice once the tool runs with cwd = dir
  if (!args && !timeFile) needReader(); // who gives a file for the time (oracle/run.sh) has asked already
  const ownHome = !home;
  const h = path.resolve(home || fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-home-')));
  const cache = path.join(h, 'cbm-cache');
  fs.mkdirSync(path.join(h, 'tmp'), { recursive: true });
  const out = path.join(dir, OUT);
  if (!args) fs.rmSync(out, { recursive: true, force: true });
  const env: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => PASS_ENV.test(k))),
    HOME: h, XDG_CONFIG_HOME: path.join(h, '.config'), XDG_CACHE_HOME: path.join(h, '.cache'), TMPDIR: path.join(h, 'tmp'),
    CBM_CACHE_DIR: cache, CBM_ALLOWED_ROOT: dir, DO_NOT_TRACK: '1', NO_COLOR: '1', ...extra,
  };
  const argv = [path.resolve(build), ...(args ?? ['cli', '--quiet', 'index_repository', '--repo-path', dir, '--name', PROJECT, '--mode', 'full'])];
  const t0 = Date.now();
  try {
    const r = sandbox.runTool(argv, { cwd: dir, env, timeoutMs, nice, rw: [h], ro: [dir] }, first); // the repo read-only: cbm writes its store under HOME, nothing in the repo
    const ms = Date.now() - t0; writeTime(timeFile); // the tool's own time, without the reader's
    let output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n[graph-assay] spawn failed: ${r.error.message}` : ''}${r.signal ? `\n[graph-assay] killed by ${r.signal}` : ''}`;
    let ok = r.status === 0;
    // the tool could write its store (the host writes the output dir): nothing in either may be a link or a special file
    const bad = ok && !args ? sandbox.vetAll(cache, out) : null;
    if (bad) { ok = false; output += `\n${bad}`; }
    if (ok && !args) {
      const store = path.join(cache, `${PROJECT}.db`);
      if (!/"status"\s*:\s*"indexed"/.test(r.stdout ?? '') || !fs.existsSync(store)) { ok = false; output += '\n[graph-assay] cbm reported no indexed store'; }
      else {
        // the store and the output dir were writable inside the sandbox: follow no link out of them
        try { sandbox.confined(h, store); sandbox.confined(dir, out); fs.mkdirSync(out, { recursive: true }); const why = readStore(store, dir, { nice, timeFile, ...reader }); if (why) { ok = false; output += `\n${why}`; } }
        catch (e) { ok = false; output += `\n${e.message}`; }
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
    rw: [out], ro: [dir, path.dirname(store), lib, path.join(lib, '..', 'schema')],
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
    const dir = path.join(tmp, 'repo'); const store = path.join(tmp, 'store', 'graph-assay.db');
    fs.mkdirSync(path.join(dir, OUT), { recursive: true }); fs.mkdirSync(path.dirname(store));
    const db = new DatabaseSync(store);
    try { db.exec(`CREATE TABLE nodes (id INTEGER, label TEXT, name TEXT, qualified_name TEXT, file_path TEXT, start_line INTEGER, end_line INTEGER, properties TEXT);
      CREATE TABLE edges (id INTEGER, source_id INTEGER, target_id INTEGER, type TEXT, properties TEXT);`); } finally { db.close(); }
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

/** Copy the nodes and edges of cbm's store `from` into a new SQLite file `to`. The store is only read: SQLite may write to a database that it
 * attaches, so it gets a copy of the file and of its write-ahead log, made beside `to` and removed again. */
export function extract(from: string, to: string) {
  const own = `${to}.store`;
  const clear = () => { for (const end of ['', '-wal', '-shm', '-journal']) fs.rmSync(own + end, { force: true }); };
  fs.rmSync(to, { force: true }); clear();
  // A journal that still has to be rolled back means that the tool's last write was cut off: no finished index. The copy below leaves the journal
  // out, so it could hold half of that write. SQLite refuses to read such a store through a read-only connection.
  if (fs.existsSync(`${from}-journal`)) {
    const db = new DatabaseSync(from, { readOnly: true });
    try { db.prepare('SELECT count(*) FROM sqlite_master').get(); } finally { db.close(); }
  }
  try {
    for (const end of ['', '-wal']) if (!end || fs.existsSync(from + end)) fs.copyFileSync(from + end, own + end, fs.constants.COPYFILE_EXCL);
    const db = new DatabaseSync(to);
    try {
      db.exec(`ATTACH DATABASE '${own.replaceAll("'", "''")}' AS src; BEGIN;
        CREATE TABLE nodes AS SELECT id, label, name, qualified_name, file_path, start_line, end_line, properties FROM src.nodes;
        CREATE TABLE edges AS SELECT id, source_id, target_id, type, properties FROM src.edges;
        COMMIT; DETACH DATABASE src;`);
    } finally { db.close(); }
  } finally { clear(); }
}

/** The release version the binary reports (`codebase-memory-mcp 0.12.1`), or null. */
export function versionInfo(build = defaultBuild()): VersionInfo {
  return askVersion(build, { env: () => ({ PATH: '/usr/bin:/bin' }) });
}
export const version = (build = defaultBuild()) => versionInfo(build).version;

const LANG = {
  '.py': 'python', '.pyi': 'python', '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'tsx',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'jsx', '.go': 'go', '.java': 'java',
  '.kt': 'kotlin', '.rs': 'rust', '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.hpp': 'cpp', '.cs': 'csharp',
  '.php': 'php', '.rb': 'ruby',
};
const lang = (p: string) => LANG[path.extname(p).toLowerCase()] ?? null;
const KIND = { CALLS: 'calls', CALL_REFERENCE: 'references', USAGE: 'references', IMPORTS: 'imports', DEFINES: 'contains',
  DEFINES_METHOD: 'contains', INHERITS: 'extends', IMPLEMENTS: 'implements' };
// cbm's own list of weak short-name strategies (registry.c weak_short_name_strategy, v0.12.1): a
// match on a name alone, not on a receiver or an import. SPEC §1: the subject's marking decides.
const GUESSED = new Set(['unique_name', 'suffix_match', 'field_type_hint', 'fuzzy']);
// Labels that are not code definitions. A File node duplicates the file's Module node, or stands in
// for a file that has no Module (snapshot()).
const SKIP = new Set(['File', 'Folder', 'Project', 'Branch', 'Route']);

type FileRow = { id: number; label: string; qname: string };

/**
 * The qname prefix of each file's definitions. A Module node's own qname, when the file has no definitions or
 * one sits under it. A Module none sits under (`graph-assay.models#py`: cbm renames the Module of `models.py`
 * beside a `models/` directory but names its definitions `graph-assay.models.User`, #100) takes the candidates
 * of a file with only a File node, read from the file's File node (`fileNodes`), if it is a code file. A file with only a File node
 * (`<project>.<path with / as .>.__file__`) has none, and cbm 0.12.1 names its definitions from the
 * directory (Java `src.A.Inner.run`, Go `Match`) or from the directory and the file's stem (Python
 * `pkg.aliases.Config.read_config` beside an `aliases.ini` that took the Module). The shorter candidate
 * is taken when it holds: every definition is under it and every container its local names leaves
 * (`A`, `A.Inner` for `A.Inner.run`) is a definition of the file, as lib/expect.ts reads containers.
 * Otherwise the longer one; neither holds: no prefix (bare names). #47 tried the stem first and stripped
 * a class named like its file (`Svc.java`: `Svc.run` became `run`).
 */
export function filePrefixes(moduleOf: Map<string, FileRow>, defs: { file: string; qname: string }[],
  fileNodes: Map<string, FileRow> = new Map()): Map<string, string> {
  const byFile = new Map<string, string[]>();
  for (const d of defs) (byFile.get(d.file) ?? byFile.set(d.file, []).get(d.file)).push(d.qname);
  const out = new Map<string, string>();
  for (const [file, mod] of moduleOf) {
    const qs = byFile.get(file) ?? [];
    if (mod.label === 'Module' && (!qs.length || qs.some((q) => q.startsWith(`${mod.qname}.`)))) { out.set(file, mod.qname); continue; }
    // Only a code file's Module: a doc's sections (`docs/index.md`) keep their names, as File-only files are only code files.
    const m = mod.label !== 'Module' ? mod : lang(file) ? fileNodes.get(file) : undefined;
    const base = path.posix.basename(file); const tail = `.${base}.__file__`;
    if (!m?.qname.endsWith(tail)) continue;
    const dir = m.qname.slice(0, -tail.length);
    const holds = (p: string) => {
      if (!qs.every((q) => q.startsWith(`${p}.`))) return false;
      const locals = new Set(qs.map((q) => q.slice(p.length + 1)));
      return [...locals].every((l) => { const s = l.split('.'); return s.slice(0, -1).every((_, i) => locals.has(s.slice(0, i + 1).join('.'))); });
    };
    const ext = path.posix.extname(base);
    const p = [dir, `${dir}.${ext ? base.slice(0, -ext.length) : base}`].find(holds);
    if (p !== undefined) out.set(file, p);
  }
  return out;
}

/** Map `dir`/.graph-assay/cbm.db (left there by index()) to a snapshot v1. */
export function snapshot(dir: string, { build = null as string | null } = {}): Snapshot {
  dir = path.resolve(dir); // relative dirs would resolve twice once the tool runs with cwd = dir
  const bad = sandbox.vet(path.join(dir, OUT)); if (bad) throw new Error(bad);
  const db = new DatabaseSync(sandbox.confined(dir, path.join(dir, OUT, DB)), { readOnly: true });
  try {
    type Row = { id: number; label: string; name: string; qname: string; file: string; start: number; end: number; parent: unknown };
    // `parent_class`: the qname of the type cbm says a method belongs to.
    const rows = db.prepare(`SELECT id, label, name, qualified_name AS qname, file_path AS file, start_line AS start,
                                    end_line AS "end", CASE WHEN json_valid(properties) THEN json_extract(properties, '$.parent_class') END AS parent
                             FROM nodes ORDER BY id`).all() as unknown as Row[];
    const er = db.prepare('SELECT source_id AS src, target_id AS dst, type, properties FROM edges ORDER BY id').all() as unknown as
      { src: number; dst: number; type: string; properties: string }[];
    // A file is its Module node, the one named by its path; File nodes (the same file) are folded into it.
    // Any other Module is a TypeScript namespace (`NS` in `src/solo.ts`), a definition in the file (#97).
    // cbm 0.12.1 writes no Module for some files, only a File node: Go and Java files, and a file whose
    // extensionless path another file's Module already took (`aliases.py` next to `aliases.ini`). There the
    // File node of a code file (a known extension) is the file. One file node per path: a second Module named
    // by the same path is folded into the first (#103 review, A3). A non-code file none of whose Modules is
    // named by its path takes a Module, as before #103 (S1): no Module of the ~30 non-code formats probed was.
    const fileModule = (n: Row) => n.label === 'Module' && n.name === n.file;
    const moduleOf = new Map<string, Row>();
    const alias = new Map<number, number>();
    for (const n of rows) {
      if (!fileModule(n) || !n.file || n.file.startsWith(`${OUT}/`)) continue;
      if (moduleOf.has(n.file)) alias.set(n.id, moduleOf.get(n.file).id); else moduleOf.set(n.file, n);
    }
    for (const n of rows) {
      if (n.label === 'Module' && n.file && !n.file.startsWith(`${OUT}/`) && !lang(n.file) && !moduleOf.has(n.file)) moduleOf.set(n.file, n);
    }
    const fileNodes = new Map<string, Row>();
    for (const n of rows) {
      if (n.label !== 'File' || !n.file || n.file.startsWith(`${OUT}/`)) continue;
      fileNodes.set(n.file, n);
      if (moduleOf.has(n.file)) alias.set(n.id, moduleOf.get(n.file).id);
      else if (lang(n.file)) moduleOf.set(n.file, n);
    }
    // A method's owner is the type its `parent_class` names, not cbm's DEFINES_METHOD edges. Go: cbm folds
    // same-named methods of different receivers into one node (gorilla/mux's eight `Match` methods are one)
    // whose span and `parent_class` are one method's, while its owner edges come from all of them, or only
    // from one it folded away (PR #96 review, V1). It also folds a function with a same-named method into a
    // Function node that keeps the method's owner edge (C1): a Function has no owner.
    const byQname = new Map<string, Row[]>();
    for (const n of rows) if (n.qname) (byQname.get(n.qname) ?? byQname.set(n.qname, []).get(n.qname)).push(n);
    const ownerOf = (n: Row): Row | null => {
      if (n.label !== 'Method' || typeof n.parent !== 'string') return null;
      const c = (byQname.get(n.parent) ?? []).filter((o) => !['Method', 'Function', 'Module', 'File', 'Folder', 'Project'].includes(o.label));
      return c.length === 1 ? c[0] : null;
    };
    const rowById = new Map(rows.map((n) => [n.id, n]));
    const defs = rows.filter((n) => n.file && moduleOf.has(n.file) && !fileModule(n) && moduleOf.get(n.file).id !== n.id
      && !SKIP.has(n.label) && !n.file.startsWith(`${OUT}/`));
    const prefixOf = filePrefixes(moduleOf, defs, fileNodes);
    const local = new Map<number, string>();
    // `<project>.<dir>.<module>.<Class>.<member>`: the local part is what follows the file's prefix
    // (filePrefixes). Without one, a definition keeps cbm's bare name.
    for (const n of defs) {
      const p = prefixOf.get(n.file);
      local.set(n.id, p !== undefined && n.qname.startsWith(`${p}.`) ? n.qname.slice(p.length + 1) : n.name);
    }
    // Go writes a method flat, `<dir>.<name>` (`graph-assay.Match`): its receiver is only in `parent_class`.
    // Such a method in a File-only file is `<owner>.<name>`. Flatness is read from cbm's own qname, not from
    // the local: a bare-name fallback is not flat (`onlyTs` in `a.ts` beside `a.js`, where cbm folded class A
    // into a.js: C2), and a Go file whose prefix does not hold still has flat methods (V2).
    const named = new Set<number>(); // methods named by their owner: the only containment that may cross files
    for (const n of defs) {
      const m = moduleOf.get(n.file); const o = ownerOf(n);
      if (m.label === 'Module' || o === null || !local.has(o.id)) continue;
      // A Go receiver type lives in its method's package directory. An owner elsewhere, or in another
      // language, is a type cbm folded into a same-qname one (`models/user.go`'s User into `models.py`'s
      // class User): the method keeps its bare name (PR #96 review, round 3 N1).
      if (path.posix.dirname(o.file) !== path.posix.dirname(n.file) || lang(o.file) !== lang(n.file)) continue;
      const base = path.posix.basename(n.file); const tail = `.${base}.__file__`;
      if (!m.qname.endsWith(tail) || n.qname !== `${m.qname.slice(0, -tail.length)}.${n.name}`) continue;
      local.set(n.id, `${local.get(o.id)}.${n.name}`);
      named.add(n.id);
    }
    const nodes: SnapshotNode[] = [];
    for (const n of rows) {
      // no file: injected builtins (`builtins.len`), routes, the project and branch nodes
      const mod = n.file ? moduleOf.get(n.file) : null;
      const isFile = mod?.id === n.id;
      if (alias.has(n.id)) continue; // a File node, or a second Module of the file: folded into the file
      if (!n.file || (SKIP.has(n.label) && !isFile) || n.file.startsWith(`${OUT}/`)) continue;
      if (!mod) continue;
      if (isFile) {
        nodes.push({ id: String(n.id), kind: 'file', name: n.file, qname: n.file, file: n.file, language: lang(n.file), start: 1, end: Math.max(1, n.end) });
        continue;
      }
      nodes.push({ id: String(n.id), kind: n.label === 'Module' ? 'namespace' : n.label.toLowerCase(), name: n.name, qname: local.get(n.id).split('.').join('::'), file: n.file,
        language: lang(n.file), start: n.start, end: Math.max(n.start, n.end) });
    }
    const keep = new Set(nodes.map((n) => n.id));
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const edges: SnapshotEdge[] = [];
    for (const e of er) {
      const src = String(alias.get(e.src) ?? e.src); const dst = String(alias.get(e.dst) ?? e.dst);
      // An edge to a node the snapshot does not hold (a route, a builtin) is dropped with it.
      if (!keep.has(src) || !keep.has(dst)) continue;
      if (src === dst && (alias.has(e.src) || alias.has(e.dst))) continue; // File DEFINES its own Module
      if (KIND[e.type] === 'contains') {
        // An owner edge is kept only from the type `parent_class` names: a folded method's edges from the
        // methods it absorbed, and a folded function's, are dropped (V1, C1). The edges cbm wrote are filtered,
        // never added: a folded method whose only edge came from the absorbed type gets none, though its name
        // comes from `parent_class`; and a duplicated edge passes through twice (its owner still counts once, C3).
        if (e.type === 'DEFINES_METHOD' && ownerOf(rowById.get(e.dst))?.id !== e.src) continue;
        // Containment crosses files only as the owner of a Go method named by it (a receiver type declared
        // in another file). Anything else across files is one of cbm's folds: a File's DEFINES of a
        // same-stem file (`client.ts` "defines" `client.js`'s functions), or a class folded across
        // `a.js`/`a.ts` "defining" the other file's method (PR #96 review, C2).
        if (byId.get(src)?.file !== byId.get(dst)?.file && !(e.type === 'DEFINES_METHOD' && named.has(e.dst))) continue;
      }
      let p: Record<string, any> = {};
      try { p = JSON.parse(e.properties || '{}'); } catch { /* malformed properties: no metadata */ }
      const strategy = typeof p.strategy === 'string' ? p.strategy : null;
      edges.push({ kind: KIND[e.type] ?? e.type.toLowerCase(), src, dst, line: Number.isInteger(p.line) ? p.line : null, col: null,
        ref: typeof p.callee === 'string' ? p.callee : null, resolvedBy: strategy,
        provenance: strategy && GUESSED.has(strategy) ? strategy : null });
    }
    const files = [...moduleOf.keys()].sort().map((f) => ({ path: f, language: lang(f) }));
    return {
      schema: SNAPSHOT_SCHEMA,
      subject: { name, adapterSha256: adapterHash(name), version: build ? version(build) : null, config: { mode: 'full' } },
      capabilities: {
        // cbm keeps one edge per (caller, callee, type) with the line of one of its sites, so lines
        // are not call sites: SPEC §3 scores a subject without site lines on the function-pair track.
        // USAGE (an unproven callable target) has no line, so no unresolved references are exported.
        siteLines: false, siteColumns: false, columnEncoding: null, unresolved: false, provenance: true,
        edgeKinds: [...new Set(edges.map((e) => e.kind))].sort(),
      },
      files,
      nodes,
      edges,
      unresolved: [],
    };
  } finally {
    db.close();
  }
}

// CLI: node lib/subjects/codebase-memory-mcp.ts index <dir> [binary [file for the reader's seconds]] | snapshot <dir> <out.json> [binary] | limited-snapshot (the same, within limits) | check-reader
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
      const claims = ['', '-wal'].reduce((n, end) => n + (fs.statSync(dir + end, { throwIfNoEntry: false })?.size ?? 0), 0) / 2 ** 20;
      if (claims > Number(b)) throw new Error(`the store claims ${Math.round(claims)} MB, over the limit of ${b} MB`); // extract() copies all of it
      const t0 = performance.now(); extract(dir, path.join(a, OUT, DB)); console.log(`[reader] ${Math.round(performance.now() - t0)}`);
      if (process.argv[6] === 'trial') snapshot(a);
    } catch (e) { console.error(`Error: ${String(e.message).replace(/\s+/g, ' ').slice(0, 300)}`); process.exit(1); }
  } else {
    console.error('usage: codebase-memory-mcp.ts index <dir> [binary [time file]] | snapshot <dir> <out.json> [binary] | limited-snapshot <dir> <out.json> [binary] | check-reader');
    process.exit(2);
  }
}
