// The CodeGraphContext subject (`cgc`, https://github.com/CodeGraphContext/CodeGraphContext, MIT; #373): index a
// directory offline in a sandboxed HOME, read the tool's Kuzu store with its own Python in a second sandboxed step, keep the
// nodes, call edges and inheritance (paths made relative to the repo) as JSON inside the indexed dir, and map that to a
// snapshot v1.
// This is the only place in graph-assay that knows cgc's storage schema. Install: tools/setup.sh --cgc (PyPI 0.6.16,
// hash-locked by docker/cgc-requirements.lock, with its tree-sitter parsers in <venv>/parsers).
import { spawnSync } from 'node:child_process';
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

export const name = 'codegraphcontext';
/** Where index() leaves the graph, inside the indexed dir; dropped before the next index. */
const OUT = '.graph-assay';
const FILE = 'cgc.json';
/** The tool's ignore list. Without one it writes a default into the repository; where it cannot (a read-only mount), it
 * silently drops all its ignore rules, `.gitignore` included. */
const IGNORE = '.cgcignore';

export const defaultBuild = () => path.join(config.subjects, 'codegraphcontext', 'venv', 'bin', 'cgc');

/** Reads the store read-only and writes its nodes, call and inheritance edges and a count of every table as JSON. The rows
 * are the tool's own; extract() maps them. Only the columns named here: a node also holds its source text. */
export const READER = `
import json, sys, kuzu
store, out = sys.argv[1:3]
con = kuzu.Connection(kuzu.Database(store, read_only=True))
def rows(q):
    r = con.execute(q)
    while r.has_next():
        yield r.get_next()
def key(i):
    return f"{i['table']}:{i['offset']}"
KEEP = ['name', 'path', 'line_number', 'end_line', 'occurrence_index', 'function_line_number', 'class_context', 'language', 'lang']
CALL = ['line_number', 'full_call_name', 'resolution_tier', 'source']
EDGES = {'CALLS': CALL, 'HEURISTIC_CALLS': CALL, 'INHERITS': []}
res = con.execute('CALL show_tables() RETURN name, type')
tables = []
while res.has_next():
    tables.append(res.get_next())
counts, nodes, edges = {}, [], []
for name, kind in sorted(tables):
    if kind != 'NODE':
        continue
    counts[name] = next(rows(f'MATCH (n:\`{name}\`) RETURN count(*)'))[0]
    have = [c[1] for c in rows(f"CALL table_info('{name}') RETURN *")]
    cols = [c for c in KEEP if c in have]
    for r in rows(f'MATCH (n:\`{name}\`) RETURN id(n)' + ''.join(f', n.\`{c}\`' for c in cols)):
        nodes.append({'key': key(r[0]), 'label': name, **dict(zip(cols, r[1:]))})
for name, cols in EDGES.items():
    counts[name] = next(rows(f'MATCH ()-[e:{name}]->() RETURN count(*)'))[0]
    for r in rows(f'MATCH (a)-[e:{name}]->(b) RETURN id(a), id(b)' + ''.join(f', e.{c}' for c in cols)):
        edges.append({'table': name, 'src': key(r[0]), 'dst': key(r[1]), **dict(zip(cols, r[2:]))})
with open(out, 'x', encoding='utf-8') as f:
    json.dump({'counts': counts, 'nodes': nodes, 'edges': edges}, f)
`;

/** Put an empty ignore file into the repository (see IGNORE), or accept the plain file that is there. A link is never
 * followed, and a folder of that name would turn the tool's ignore rules off: both are refused. */
function ignoreFile(file: string): { made: boolean; error: string | null } {
  try { fs.closeSync(fs.openSync(file, 'wx')); return { made: true, error: null }; } catch (e) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (e.code === 'EEXIST' && st?.isFile()) return { made: false, error: null };
    return { made: false, error: `[graph-assay] cannot use ${file}: ${e.code === 'EEXIST' ? 'it is there and is not a plain file' : (e.code ?? e.message)}` };
  }
}

/** Remove what is at `p`: a link or a file itself, or a folder with all it holds. Only folders are made writable for it (a file needs
 * no mode of its own to be deleted), and no link is followed. False, and said on stderr, when it is still there. */
function clear(p: string): boolean {
  const there = () => fs.lstatSync(p, { throwIfNoEntry: false });
  try { if (there()?.isDirectory()) fs.rmSync(p, { recursive: true, force: true }); else if (there()) fs.unlinkSync(p); } catch {
    if (there()?.isDirectory()) {
      const opts = { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } } as const;
      spawnSync('find', [p, '-type', 'd', '-execdir', 'chmod', 'u+rwx', '--', '{}', ';'], opts); // before it enters each one
      spawnSync('rm', ['-rf', '--', p], opts);
    }
  }
  if (!there()) return true;
  console.error(`[graph-assay] could not remove ${p}`);
  return false;
}

/**
 * Index `dir` with the cgc binary `build`: one `cgc index` into the embedded Kuzu store under HOME, then READER over that
 * store with the venv's Python, both isolated (lib/sandbox.ts; never with network) and with a fixed environment. It
 * runs from HOME, not from `dir`: the tool reads settings from its working directory. A kept `home` gets a fresh store, so
 * every index is a full one. Other `args` run as `cgc <args>` in the same sandbox. The repository holds the same files
 * afterwards, apart from .graph-assay/.
 * Returns {ok, status, signal, output, stdout, ms}.
 */
/** What each run of the tool gets, on top of a caller's variables (minus the tool's own, CGC_*): the backend, no SCIP pass, no settings of a project. */
const fixedEnv = (h: string, parsers: string, extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', NO_COLOR: '1', DO_NOT_TRACK: '1', PYTHONDONTWRITEBYTECODE: '1',
  ...Object.fromEntries(Object.entries(extra).filter(([k]) => !k.startsWith('CGC_'))),
  HOME: h, XDG_CONFIG_HOME: path.join(h, '.config'), XDG_CACHE_HOME: path.join(h, '.cache'), TMPDIR: path.join(h, 'tmp'), PYTHONSAFEPATH: '1',
  DEFAULT_DATABASE: 'kuzudb', SCIP_INDEXER: 'false', CGC_IGNORE_PROJECT_ENV: '1', TREE_SITTER_LANGUAGE_PACK_LIBS_DIR: parsers,
});
const parsersOf = (build: string) => path.join(path.dirname(path.dirname(path.resolve(build))), 'parsers');

function indexOnce(dir, build = defaultBuild(), { timeoutMs = 600_000, home = null, args = null, nice = false, env: extra = {}, first = true } = {}) {
  dir = path.resolve(dir); // the tool runs from HOME: a relative dir would name another one there
  const ownHome = !home;
  const h = path.resolve(home || fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-home-')));
  fs.mkdirSync(path.join(h, 'tmp'), { recursive: true });
  const venv = path.dirname(path.dirname(path.resolve(build)));
  const parsers = parsersOf(build);
  const out = path.join(dir, OUT); const ignore = path.join(dir, IGNORE); const dump = path.join(h, 'graph.json');
  const env = fixedEnv(h, parsers, extra);
  const t0 = Date.now(); let made = false;
  const done = (r: { status?: number | null; signal?: any; stdout?: string }, ok: boolean, output: string) =>
    ({ ok, status: r.status ?? null, signal: r.signal ?? null, output, stdout: r.stdout ?? '', ms: Date.now() - t0 });
  const said = (r: sandbox.RunResult) => `${r.stdout}${r.stderr}${r.error ? `\n[graph-assay] spawn failed: ${r.error.message}` : ''}${r.signal ? `\n[graph-assay] killed by ${r.signal}` : ''}`;
  try {
    if (args === null) {
      if (!fs.existsSync(parsers)) return done({}, false, `[graph-assay] no parsers at ${parsers}: install with tools/setup.sh --cgc`);
      // a run refused for want of isolation leaves the repo as it was
      if (sandbox.isolated()) {
        // or the tool would index the last graph
        if (!clear(out)) return done({}, false, `[graph-assay] cannot remove ${out}, which an earlier run left`);
        const put = ignoreFile(ignore); made = put.made;
        if (put.error) return done({}, false, put.error);
      }
      for (const p of [path.join(h, '.codegraphcontext'), dump]) if (!clear(p)) return done({}, false, `[graph-assay] cannot remove ${p}, which an earlier run left`);
    }
    // Fail closed: it never indexes with network access (lib/sandbox.ts `require`).
    const opts = { cwd: h, timeoutMs, nice, rw: [h], venv: true, require: true };
    const r = sandbox.runTool([path.resolve(build), ...(args ?? ['index', dir, '--no-progress'])], { ...opts, env, ro: [dir, ...(fs.existsSync(parsers) ? [parsers] : [])] }, first);
    let output = said(r);
    if (args !== null || r.status !== 0) return done(r, r.status === 0, output);
    // docker runs the venv's python as the image's own, which does not know the venv: name its packages
    const lib = path.join(venv, 'lib'); const py = fs.existsSync(lib) ? fs.readdirSync(lib).find((d) => /^python3\.\d+$/.test(d)) : undefined;
    const read = sandbox.run([path.join(venv, 'bin', 'python'), '-c', READER, path.join(h, '.codegraphcontext/global/db/kuzudb'), dump],
      { ...opts, env: { ...env, ...(py ? { PYTHONPATH: path.join(lib, py, 'site-packages') } : {}) }, ro: [venv] });
    if (read.status !== 0) return done({ ...read, stdout: r.stdout }, false, `${output}\n[graph-assay] cannot read the store:\n${said(read)}`);
    // the tool could write its HOME: nothing in it may be a link or a special file
    const bad = sandbox.vetAll(h, out);
    if (bad) return done(r, false, `${output}\n${bad}`);
    try {
      // it can exit 0 after it failed on a file, and one it failed to write has the same row as a good one: its summary has the number.
      // That row only: before it, the tool can print source text of the repository, in a table drawn with other lines
      const failed = Number(/^\| Files failed to parse +\| (\d+) +\|$/m.exec(r.stdout)?.[1] ?? 0);
      const graph: Graph = { ...extract(JSON.parse(fs.readFileSync(sandbox.confined(h, dump), 'utf8')), dir), failed };
      sandbox.confined(dir, out); fs.mkdirSync(out, { recursive: true });
      const to = sandbox.confined(dir, path.join(out, FILE));
      fs.writeFileSync(`${to}.tmp`, JSON.stringify(graph), { flag: 'wx' }); fs.renameSync(`${to}.tmp`, to);
      if (failed) output += `\n[graph-assay] the tool failed on ${failed} file(s): the graph may lack what they hold`;
      if (graph.unread.length) output += `\n[graph-assay] ${graph.unread.length} source file(s) are not in the graph (ignored, or not read), e.g. ${graph.unread.slice(0, 3).join(', ')}`;
    } catch (e) { return done(r, false, `${output}\n[graph-assay] extract failed: ${e.message}`); }
    return done(r, true, output);
  } finally {
    if (made) clear(ignore);
    if (ownHome) sandbox.remove(h);
  }
}
/** indexOnce(), which takes the same. `first`: whether this is the tool's first run on the repository (lib/sandbox.ts runTool). Without it, a run with no `args` is. */
export const index: typeof indexOnce = (dir, build, o = {}) => { const first = o.first ?? (o.args == null); return sandbox.firstRun(first, () => indexOnce(dir, build, { ...o, first })); };

type RawNode = { key: string; label: string; name?: string | null; path?: string | null; line_number?: number | null; end_line?: number | null;
  occurrence_index?: number | null; function_line_number?: number | null; class_context?: string | null; language?: string | null; lang?: string | null };
type RawEdge = { table: string; src: string; dst: string; line_number?: number | null; full_call_name?: string | null; resolution_tier?: number | null; source?: string | null };
export type Raw = { counts: Record<string, number>; nodes: RawNode[]; edges: RawEdge[] };
/** What index() keeps: the snapshot's nodes and edges, the store's own counts, and what was left out of the snapshot and why. */
export type Graph = { counts: Record<string, number>; nodes: SnapshotNode[]; edges: SnapshotEdge[];
  left: { folders: number; modules: number; noPath: number; edges: number; extends: number }; unread: string[]; failed?: number };

/** Sources of the languages SPEC scores, for the count of files the tool did not read. */
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx|pyi?|go)$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', OUT]);
function sources(root: string): string[] {
  const found: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p); } else if (e.isFile() && SOURCE.test(e.name)) found.push(p);
    }
  };
  walk('');
  return found;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const line = (v: unknown): number | null => (Number.isInteger(v) && (v as number) > 0 ? v as number : null);

/** Map the rows READER wrote for the repository at `root` to nodes and edges with relative paths, in an order of their own:
 * Kuzu's row order changes between runs. */
export function extract(raw: Raw, root: string): Graph {
  // the repo as given and as resolved: the tool stores the resolved path
  const roots = [...new Set([path.resolve(root), fs.realpathSync(root)])].map((p) => `${p}/`).sort((a, b) => b.length - a.length);
  const rel = (p: string | null | undefined) => { const r = p ? roots.find((x) => p.startsWith(x)) : undefined; return r ? p!.slice(r.length) : null; };
  const lines = (p: string) => {
    const f = path.join(root, p);
    try { return sandbox.within(root, f) && fs.statSync(f).isFile() ? Math.max(1, fs.readFileSync(f, 'utf8').split('\n').length) : 1; } catch { return 1; }
  };
  const left = { folders: 0, modules: 0, noPath: 0, edges: 0, extends: 0 }; const read = new Set<string>();
  const ids = new Map<string, string>(); const labels = new Map<string, string>(); // by the store's own key
  const nodes: SnapshotNode[] = []; const owner = new Map<SnapshotNode, string>(); const files = new Map<string, string>();
  const ends = new Map<string, number>(); // the last line of the function(s) that start on a line, for their parameters
  const at = (file: string, start: number) => `${file}\0${start}`;
  for (const n of raw.nodes) {
    labels.set(n.key, n.label); const file = rel(n.path);
    if (n.label === 'File' && file) files.set(file, JSON.stringify(['File', file]));
    if (n.label === 'File' && file && n.language) read.add(file); // a file it failed to parse has a node with no language
    if (n.label === 'Function' && n.name !== '<module>' && file && line(n.line_number)) ends.set(at(file, n.line_number!), Math.max(ends.get(at(file, n.line_number!)) ?? 0, n.end_line ?? 0));
  }
  for (const n of raw.nodes) {
    if (n.label === 'Repository' || n.label === 'Directory') { left.folders++; continue; }
    const file = rel(n.path);
    if (!file) { left.noPath++; continue; } // an imported module or a class outside the repository
    if (n.label === 'File') {
      ids.set(n.key, files.get(file)!);
      nodes.push({ id: files.get(file)!, kind: 'file', name: file, qname: file, file, language: n.language ?? null, start: 1, end: lines(file) });
      continue;
    }
    // the function the tool makes up for a Python file's own code is the file (SPEC §2)
    if (n.label === 'Function' && n.name === '<module>' && files.has(file)) { left.modules++; ids.set(n.key, files.get(file)!); continue; }
    const start = line(n.label === 'Parameter' ? n.function_line_number : n.line_number) ?? 1;
    // a parameter spans its function: that function's line is the only one the tool stores for it
    const end = Math.max(start, (n.label === 'Parameter' ? ends.get(at(file, start)) : n.end_line) ?? start);
    // the parts of the tool's own key; without the last, `tfoot th, tfoot td {}` gives two nodes one id
    const id = JSON.stringify([n.label, file, n.name ?? '', start, n.occurrence_index ?? 0]);
    ids.set(n.key, id);
    const node = { id, kind: n.label.toLowerCase(), name: n.name ?? '', qname: n.name ?? '', file, language: n.lang ?? null, start, end };
    nodes.push(node); if (n.class_context) owner.set(node, n.class_context);
  }
  nodes.sort((a, b) => byText(a.file, b.file) || a.start - b.start || byText(a.id, b.id));
  qualify(nodes, owner);
  const edges: SnapshotEdge[] = [];
  for (const e of raw.edges) {
    // its optional pass over a SCIP index would score our reference against itself; it is switched off
    if (e.source === 'scip') throw new Error('an edge comes from a SCIP index (SCIP_INDEXER is on)');
    const src = ids.get(e.src); const dst = ids.get(e.dst);
    const inherits = e.table === 'INHERITS';
    if (!src || !dst) { left[inherits ? 'extends' : 'edges']++; continue; } // a base class that is outside the repository, or that the tool did not resolve
    if (inherits) { edges.push({ kind: 'extends', src, dst, line: null, col: null, ref: null, resolvedBy: null, provenance: null }); continue; }
    // A call through a parameter ends at the parameter: claimed, and tagged so that a table by tier shows it apart.
    edges.push({ kind: 'calls', src, dst, line: line(e.line_number), col: null, ref: e.full_call_name ?? null,
      resolvedBy: labels.get(e.dst) === 'Parameter' ? 'parameter' : e.resolution_tier == null ? null : `tier ${e.resolution_tier}`,
      provenance: e.table === 'HEURISTIC_CALLS' ? 'heuristic' : null });
  }
  const order = new Map(edges.map((e) => [e, JSON.stringify([e.src, e.dst, e.line, e.ref, e.resolvedBy, e.provenance, e.kind])]));
  edges.sort((a, b) => byText(order.get(a)!, order.get(b)!));
  return { counts: raw.counts, nodes, edges, left, unread: sources(root).filter((f) => !read.has(f)).sort(byText) };
}

/** Give every definition its container chain (`Class::method`, `f::inner`): the definitions whose span strictly holds it,
 * and for a parameter also its function, whose span it has. A member declared apart from its class (a Go method) takes the class the tool names. */
function qualify(nodes: SnapshotNode[], owner: Map<SnapshotNode, string>) {
  const holds = (o: SnapshotNode, n: SnapshotNode) => o.start <= n.start && n.end <= o.end && (o.start < n.start || n.end < o.end || n.kind === 'parameter');
  const byFile = Map.groupBy(nodes.filter((n) => n.kind !== 'file'), (n) => n.file);
  for (const list of byFile.values()) {
    const stack: SnapshotNode[] = [];
    // the list is in id order, so a function comes before the parameters that have its span
    for (const n of [...list].sort((a, b) => a.start - b.start || b.end - a.end)) {
      while (stack.length && !holds(stack.at(-1)!, n)) stack.pop();
      const chain = stack.length ? `${stack.at(-1)!.qname}::` : '';
      const cls = owner.get(n);
      n.qname = `${chain || (cls && cls !== n.name ? `${cls}::` : '')}${n.name}`;
      if (n.kind !== 'parameter' && n.kind !== 'variable') stack.push(n);
    }
  }
}

/** The release version the program reports (`CodeGraphContext 0.6.16`), or null. */
export function versionInfo(build = defaultBuild()): VersionInfo {
  // the tool prints its version to stderr; like an index, it never runs without isolation
  return askVersion(build, { env: (h) => fixedEnv(h, parsersOf(build)), stderr: /(?<=^CodeGraphContext v?)\d+\.\d+\.\d+\S*/m, venv: true, require: true });
}
export const version = (build = defaultBuild()) => versionInfo(build).version;

/** Map `dir`/.graph-assay/cgc.json (left there by index()) to a snapshot v1. */
export function snapshot(dir: string, { build = null as string | null } = {}): Snapshot {
  dir = path.resolve(dir);
  const bad = sandbox.vet(path.join(dir, OUT)); if (bad) throw new Error(bad);
  const g: Graph = JSON.parse(fs.readFileSync(sandbox.confined(dir, path.join(dir, OUT, FILE)), 'utf8'));
  return {
    schema: SNAPSHOT_SCHEMA,
    subject: { name, adapterSha256: adapterHash(name), version: build ? version(build) : null,
      config: { database: 'kuzudb', scipIndexer: false, sourceFilesNotInGraph: g.unread.length, callEdgesOutsideRepo: g.left.edges, basesNotResolved: g.left.extends, filesFailed: g.failed ?? 0 } },
    capabilities: {
      // one edge per caller, callee, line and argument text: `f(1); f(1)` on one line is one edge; no columns
      siteLines: true, siteColumns: false, columnEncoding: null, unresolved: false, provenance: true,
      edgeKinds: [...new Set(g.edges.map((e) => e.kind))].sort(),
    },
    files: g.nodes.filter((n) => n.kind === 'file').map((n) => ({ path: n.file, language: n.language ?? null })),
    nodes: g.nodes,
    edges: g.edges,
    unresolved: [],
  };
}

// CLI: node lib/subjects/codegraphcontext.ts index <dir> [binary] | snapshot <dir> <out.json> [binary]
if (isMain(import.meta.url)) {
  const [cmd, dir, a, b] = process.argv.slice(2);
  if (cmd === 'index' && dir) {
    sandbox.indexCommand(() => index(dir, a ?? defaultBuild(), { nice: process.env.CGQA_NICE === '1' }));
  } else if (cmd === 'snapshot' && dir && a) {
    const { writeSnapshot } = await import('../snapshot.ts');
    writeSnapshot(a, snapshot(dir, { build: b ?? null }));
  } else {
    console.error('usage: codegraphcontext.ts index <dir> [binary] | snapshot <dir> <out.json> [binary]');
    process.exit(2);
  }
}
