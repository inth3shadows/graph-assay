// The code-graph-rag subject (`cgr`, https://github.com/vitali87/code-graph-rag, MIT): index a
// directory offline in a sandboxed HOME, and map its JSON export to a snapshot v1. Install:
// tools/setup.sh (PyPI 0.7.180 with treesitter-full, hash-locked by docker/requirements.lock; without
// treesitter-full, TS and Go files become bare File nodes). Pins: TECHNICAL.md, Docker reproduction.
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
import { askVersion, versionOf, type VersionInfo } from './version.ts';

export const name = 'code-graph-rag';
/** Where index() leaves the export, inside the indexed dir (and excluded from the index). */
const OUT = '.graph-assay';

export const defaultBuild = () => path.join(config.subjects, 'cgr/venv/bin/cgr');

/**
 * The Go toolchain for code-graph-rag's Go type checker (`GO_FRONTEND=auto`, its default, adds
 * `go/types` call facts when Go 1.27.2 or newer is on PATH; otherwise it falls back to tree-sitter
 * without failing). CGQA_CGR_GO is that Go install and CGQA_CGR_GOMODCACHE a module cache holding the
 * checker's modules and each Go repository's (tools/repro.ts fills it): the tool indexes offline.
 * Both unset: no Go on PATH, the tree-sitter fallback (every run before this was added). One set
 * without the other is refused. CGQA_CGR_GO_FRONTEND is passed as GO_FRONTEND (unset: `auto`, its default), always, so
 * the recorded setting is the one it was given (#167); a repository's `.env` cannot set it, since the tool runs outside
 * the repository (#168). It reads the value exactly (goFrontendSetting). Exactly `treesitter` reproduces the fallback: no Go is put on PATH or mounted, so neither
 * variable is used and a half-set pair is not refused (#162, #165).
 */
export function goSetup(h: string) {
  const go = process.env.CGQA_CGR_GO || null; const cache = process.env.CGQA_CGR_GOMODCACHE || null;
  const env: Record<string, string> = { GO_FRONTEND: process.env.CGQA_CGR_GO_FRONTEND || 'auto' };
  if (process.env.CGQA_CGR_GO_FRONTEND === 'treesitter') return { path: '', env, ro: [] as string[] };
  if (Boolean(go) !== Boolean(cache)) throw new Error('code-graph-rag: set both CGQA_CGR_GO and CGQA_CGR_GOMODCACHE, or neither');
  if (!go) return { path: '', env, ro: [] as string[] };
  Object.assign(env, { GOMODCACHE: cache, GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local', GOCACHE: path.join(h, 'gocache') });
  return { path: `${path.join(go, 'bin')}:`, env, ro: [go, cache] };
}

/** `go version` of the CGQA_CGR_GO toolchain, or null when none is configured. */
export function goVersionInfo(): VersionInfo {
  const go = process.env.CGQA_CGR_GO;
  if (!go) return { version: null };
  const bin = path.join(go, 'bin', 'go');
  return versionOf(spawnSync(bin, ['version'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GOTOOLCHAIN: 'local' } }), `${bin} version`);
}
export const goVersion = () => goVersionInfo().version;

/** The GO_FRONTEND setting code-graph-rag reads from CGQA_CGR_GO_FRONTEND: its enum matches exactly, anything else (TreeSitter, GOTYPES, unset) is its default, auto (#165, checked on 0.7.180). */
export const goFrontendSetting = (raw = process.env.CGQA_CGR_GO_FRONTEND) => (['auto', 'treesitter', 'gotypes'].includes(raw ?? '') ? raw : 'auto');

/**
 * Index `dir` with the cgr binary `build`: one `start --update-graph` (parse, sync into the
 * embedded store under HOME/.cgr, export the project), isolated (lib/sandbox.ts; never with network), with
 * an empty environment apart from PATH, the sandbox HOME and the Go settings of goSetup(). `home` keeps a HOME across calls.
 * `args` other than the default are run as `cgr <args>` in the same sandbox (queries). The tool runs from its HOME, not
 * from `dir`: code-graph-rag reads a `.env` in its working directory (pydantic-settings and python-dotenv), and a
 * repository's own `.env` must not set it (#168). A query names the repository itself (`--repo-path`).
 * Returns {ok, status, signal, output, stdout, ms}.
 */
function indexOnce(dir, build = defaultBuild(), { timeoutMs = 600_000, home = null, args = null, nice = false, env: extra = {}, first = true } = {}) {
  dir = path.resolve(dir); // the tool gets it absolute: it runs from its HOME, not from dir (#168)
  const ownHome = !home;
  const h = path.resolve(home || fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-home-')));
  fs.mkdirSync(h, { recursive: true });
  const out = path.join(dir, OUT);
  const argv = args ?? ['-q', 'start', '--repo-path', '.', '--update-graph', '-o', path.join(out, 'export.json'),
    '--no-start-stack', '--no-embeddings', '--exclude', OUT];
  // it runs from its HOME, not from dir (#168): the repository is named by its absolute path, not `.`
  if (!args) argv[argv.indexOf('--repo-path') + 1] = dir;
  const t0 = Date.now();
  try {
    // inside the try: a refused Go setup still removes the HOME made here (#165)
    const go = goSetup(h);
    const env = { PATH: `${path.dirname(path.resolve(build))}:${go.path}/usr/bin:/bin`, HOME: h, LANG: 'C.UTF-8', NO_COLOR: '1', ...go.env, ...extra };
    // its export dir, the only place in the repo it may write: a plain dir made here, emptied for an
    // index so an export the repository tracks is never taken for the tool's (sandbox.outputDir)
    // only where it will run: a run refused for want of isolation leaves the repo as it was
    const prep = sandbox.isolated() ? sandbox.outputDir(out, args === null) : null;
    if (prep) return { ok: false, status: null, signal: null, output: prep, stdout: '', ms: Date.now() - t0 };
    // Fail closed: code-graph-rag never indexes with network access (lib/sandbox.ts `require`).
    const r = sandbox.runTool([path.resolve(build), ...argv], { cwd: h, env, timeoutMs, nice, maxBuffer: 256 << 20, rw: [out, h], ro: [dir, ...go.ro], venv: true, require: true }, first);
    let output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n[graph-assay] spawn failed: ${r.error.message}` : ''}${r.signal ? `\n[graph-assay] killed by ${r.signal}` : ''}`;
    // the tool could write its output dir: nothing in it may be a link or a special file
    const bad = sandbox.vet(out);
    if (bad) output += `\n${bad}`;
    const ok = r.status === 0 && !bad && (args !== null || fs.existsSync(path.join(out, 'export.json')));
    return { ok, status: r.status, signal: r.signal, output, stdout: r.stdout ?? '', ms: Date.now() - t0 };
  } finally {
    if (ownHome) sandbox.remove(h);
  }
}
/** indexOnce(), which takes the same. `first`: whether this is the tool's first run on the repository (lib/sandbox.ts runTool). Without it, a run with no `args` is. */
export const index: typeof indexOnce = (dir, build, o = {}) => { const first = o.first ?? (o.args == null); return sandbox.firstRun(first, () => indexOnce(dir, build, { ...o, first })); };

/** The release version the program reports, asked in the sandbox and, like an index, never without isolation; or null. */
export function versionInfo(build = defaultBuild()): VersionInfo {
  return askVersion(build, { env: () => ({ PATH: `${path.dirname(path.resolve(build))}:/usr/bin:/bin` }), venv: true, require: true });
}
export const version = (build = defaultBuild()) => versionInfo(build).version;

const LANG = {
  '.py': 'python', '.pyi': 'python', '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'tsx',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'jsx', '.go': 'go', '.java': 'java',
  '.rs': 'rust', '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.hpp': 'cpp', '.cs': 'csharp', '.php': 'php',
  '.rb': 'ruby', '.kt': 'kotlin', '.scala': 'scala', '.lua': 'lua', '.dart': 'dart', '.md': 'markdown',
};
const lang = (p) => LANG[path.extname(p).toLowerCase()] ?? null;
const KIND = { CALLS: 'calls', INSTANTIATES: 'instantiates', IMPORTS: 'imports', REFERENCES: 'references', INHERITS: 'extends', IMPLEMENTS: 'implements', OVERRIDES: 'overrides' };
// `a.b.m(java.io.File,int)` -> ['a', 'b', 'm(java.io.File,int)']: dots inside a signature stay.
const segments = (q) => { const out = []; let cur = ''; let depth = 0; for (const ch of q) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === '.' && !depth) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out; };
const edgeKind = (t) => KIND[t] ?? (/^(DEFINES|CONTAINS)/.test(t) ? 'contains' : t.toLowerCase());

/** Map `dir`'s cgr export (left there by index()) to a snapshot v1. */
export function snapshot(dir: string, { build = null as string | null } = {}): Snapshot {
  dir = path.resolve(dir); // relative dirs would resolve twice once the tool runs with cwd = dir
  // written by the sandboxed tool: follow no link it may have left out of the repo
  const bad = sandbox.vet(path.join(dir, OUT)); if (bad) throw new Error(bad);
  const g = JSON.parse(fs.readFileSync(sandbox.confined(dir, path.join(dir, OUT, 'export.json')), 'utf8'));
  const lines = new Map<string, number>();
  // A module's path comes from the export: read it only as a plain file inside the repo (no `..`, no
  // link out, no FIFO); otherwise its line count is unknown (1).
  const lineCount = (p: string) => {
    if (!lines.has(p)) {
      let n = 1; const f = path.join(dir, p);
      try { if (sandbox.within(dir, f) && fs.statSync(f).isFile()) n = fs.readFileSync(f, 'utf8').split('\n').length; } catch { /* unreadable: 1 */ }
      lines.set(p, n);
    }
    return lines.get(p);
  };
  // Module qualified names, by path: a definition's local name is its qname minus its module's.
  const moduleQ = new Map<string, string>(g.nodes.filter((n) => n.labels.includes('Module') && n.properties.path).map((n) => [n.properties.path, n.properties.qualified_name]));
  const nodes: SnapshotNode[] = [];
  const keep = new Set<string>();
  for (const n of g.nodes) {
    const p = n.properties; const label = n.labels[0];
    // Project, Folder, Package, File (listed under files), and external modules (no path in the repo)
    if (!p.path || ['Project', 'Folder', 'Package', 'File'].includes(label) || label.startsWith('External')) continue;
    const id = String(n.node_id);
    keep.add(id);
    if (label === 'Module') {
      nodes.push({ id, kind: 'file', name: p.path, qname: p.path, file: p.path, language: lang(p.path), start: 1, end: lineCount(p.path) });
      continue;
    }
    const mq = moduleQ.get(p.path);
    const local = mq && p.qualified_name?.startsWith(`${mq}.`) ? p.qualified_name.slice(mq.length + 1) : (p.qualified_name ?? p.name);
    nodes.push({ id, kind: label.toLowerCase(), name: p.name ?? segments(local).pop(), qname: segments(local).join('::'), file: p.path,
      language: lang(p.path), start: p.start_line ?? 1, end: p.end_line ?? p.start_line ?? 1 });
  }
  const edges: SnapshotEdge[] = [];
  for (const r of g.relationships) {
    const src = String(r.from_id); const dst = String(r.to_id);
    if (!keep.has(src) || !keep.has(dst)) continue;
    const q = r.properties ?? {};
    edges.push({ kind: edgeKind(r.type), src, dst, line: q.line ?? null, col: q.col ?? null, ref: null,
      resolvedBy: q.resolution ?? null, provenance: q.resolution && q.resolution !== 'exact' ? q.resolution : null });
  }
  const files = g.nodes.filter((n) => n.labels.includes('File') && n.properties.path).map((n) => ({ path: n.properties.path, language: lang(n.properties.path) }));
  return {
    schema: SNAPSHOT_SCHEMA,
    subject: { name, adapterSha256: adapterHash(name), version: build ? version(build) : null, config: { extras: 'treesitter-full', embeddings: false } },
    capabilities: {
      // cgr's export lists unresolved names per module without a line, so none are exported
      siteLines: true, siteColumns: true, columnEncoding: 'utf8', unresolved: false, provenance: true,
      edgeKinds: [...new Set(edges.map((e) => e.kind))].sort(),
    },
    files,
    nodes,
    edges,
    unresolved: [],
  };
}

// CLI: node lib/subjects/code-graph-rag.ts index <dir> [cgr] | snapshot <dir> <out.json> [cgr]
if (isMain(import.meta.url)) {
  const [cmd, dir, a, b] = process.argv.slice(2);
  if (cmd === 'index' && dir) {
    sandbox.indexCommand(() => index(dir, a ?? defaultBuild()));
  } else if (cmd === 'snapshot' && dir && a) {
    const { writeSnapshot } = await import('../snapshot.ts');
    writeSnapshot(a, snapshot(dir, { build: b ?? defaultBuild() }));
  } else {
    console.error('usage: code-graph-rag.ts index <dir> [cgr] | snapshot <dir> <out.json> [cgr]');
    process.exit(2);
  }
}
