// The codegraph subject: index a directory in a sandboxed HOME, and export its SQLite store as a
// snapshot v1. This is the only place in graph-assay that knows codegraph's storage schema.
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
import type { Snapshot, SnapshotEdge, SnapshotFile, SnapshotNode, Unresolved } from '../types.ts';
import { versionOf, type VersionInfo } from './version.ts';

export const name = 'codegraph';
export const defaultBuild = () => config.codegraphBuild;

/**
 * Run the codegraph build `build` (path to dist/bin/codegraph.js) in `dir`: `init -y` by default,
 * or any other `args` (`['sync']`). HOME is a fresh temp dir outside `dir` (codegraph refuses to
 * init inside its own HOME), removed afterwards; pass `home` to keep one across calls (init, then
 * syncs). `kernel`: '0' (default) = wasm; any other value must load the native kernel; null leaves
 * CODEGRAPH_KERNEL unset (codegraph's own default). `nice` runs it at nice 10. `env` adds variables
 * (codegraph's switches, e.g. CODEGRAPH_PARSE_WORKERS) on top of the sandbox. The sandbox passes
 * only an allowlisted environment (no tokens or keys from the caller's shell) and runs isolated where it
 * can (lib/sandbox.ts: `unshare -rn`, else a no-network container); see SECURITY.md.
 * Returns {ok, status, signal, output (stdout + stderr), stdout, ms, kernelLoaded}.
 */
// Environment a codegraph index may see: locale, paths and codegraph's own switches; nothing else.
const PASS_ENV = /^(PATH|LANG|LC_[A-Z]+|TZ|TMPDIR|NODE_OPTIONS|CODEGRAPH_[A-Z0-9_]+)$/;
/** The index runs isolated (lib/sandbox.ts: unshare or docker), not with network access. */
export const canIsolateNetwork = sandbox.isolated;

function indexOnce(dir, build, { kernel = process.env.CODEGRAPH_KERNEL ?? '0', timeoutMs = 600_000, args = ['init', '-y'], home = null, nice = false, env: extra = {}, first = true } = {}) {
  dir = path.resolve(dir); // relative dirs would resolve twice once the tool runs with cwd = dir
  const ownHome = !home;
  const h = path.resolve(home || fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-home-')));
  if (!ownHome) fs.mkdirSync(h, { recursive: true });
  const env: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => PASS_ENV.test(k))),
    HOME: h, USERPROFILE: h, XDG_CONFIG_HOME: path.join(h, '.config'),
    CODEGRAPH_NO_TELEMETRY: '1', DO_NOT_TRACK: '1', NODE_NO_WARNINGS: '1',
  };
  for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CODEGRAPH_KERNEL']) delete env[k];
  if (kernel !== null) env.CODEGRAPH_KERNEL = kernel;
  if (kernel !== null && kernel !== '0') env.CODEGRAPH_KERNEL_DEBUG = '1';
  Object.assign(env, extra);
  const t0 = Date.now();
  try {
    // the build by its real path, so its package root (node_modules) is the one mounted
    const js = fs.existsSync(build) ? fs.realpathSync(build) : path.resolve(build);
    // the repo read-only: the tool writes only its store, a plain dir made here (emptied for `init`);
    // a link or file the repository tracks there is removed first, never mounted (sandbox.outputDir)
    const store = path.join(dir, '.codegraph');
    const prep = sandbox.outputDir(store, args[0] === 'init');
    if (prep) return { ok: false, status: null, signal: null, output: prep, stdout: '', ms: Date.now() - t0, kernelLoaded: false };
    const r = sandbox.runTool([process.execPath, js, ...args], { cwd: dir, env, timeoutMs, nice, rw: [store, h], ro: [dir, packageRoot(js)], node: true }, first);
    const output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n[graph-assay] spawn failed: ${r.error.message}` : ''}${r.signal ? `\n[graph-assay] killed by ${r.signal}` : ''}`;
    const kernelLoaded = /\[codegraph-kernel\] loaded /.test(output);
    // the tool could write its store: nothing in .codegraph may be a link or a special file
    const bad = sandbox.vet(path.join(dir, '.codegraph'));
    const ok = r.status === 0 && !bad && (kernel === null || kernel === '0' || kernelLoaded);
    return { ok, status: r.status, signal: r.signal, output: bad ? `${output}\n${bad}` : output, stdout: r.stdout ?? '', ms: Date.now() - t0, kernelLoaded };
  } finally {
    if (ownHome) sandbox.remove(h);
  }
}
/** indexOnce(), which takes the same. `first`: whether this is the tool's first run on the repository (lib/sandbox.ts runTool). Without it, an `init` is. */
export const index: typeof indexOnce = (dir, build, o = {}) => { const first = o.first ?? (o.args === undefined || o.args[0] === 'init'); return sandbox.firstRun(first, () => indexOnce(dir, build, { ...o, first })); };

/** The build's package root (its node_modules live there): the nearest dir above it with a package.json. */
function packageRoot(build: string) {
  for (let d = path.dirname(path.resolve(build)); d !== path.dirname(d); d = path.dirname(d)) if (fs.existsSync(path.join(d, 'package.json'))) return d;
  return path.dirname(path.resolve(build));
}

/** The build's checkout sha (or null), for the snapshot's subject.version. */
export function versionInfo(build): VersionInfo {
  if (!build) return { version: null, error: 'no codegraph build given' };
  const dir = path.dirname(path.resolve(build));
  return versionOf(spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }), `git -C ${dir} rev-parse HEAD`);
}
export const version = (build) => versionInfo(build).version;

/** Export `dir`/.codegraph/codegraph.db as a snapshot v1. */
export function snapshot(dir: string, { build = null as string | null, kernel = process.env.CODEGRAPH_KERNEL ?? '0' } = {}): Snapshot {
  dir = path.resolve(dir); // relative dirs would resolve twice once the tool runs with cwd = dir
  // written by the sandboxed tool: follow no link it may have left out of the repo
  const bad = sandbox.vet(path.join(dir, '.codegraph')); if (bad) throw new Error(bad);
  const db = new DatabaseSync(sandbox.confined(dir, path.join(dir, '.codegraph/codegraph.db')), { readOnly: true });
  try {
    const nodes = db.prepare(`SELECT id, kind, name, qualified_name AS qname, file_path AS file, language,
                                     start_line AS start, end_line AS "end" FROM nodes`).all() as unknown as (Omit<SnapshotNode, 'id'> & { id: number | string })[];
    const edges = db.prepare(`SELECT kind, source AS src, target AS dst, line, col, provenance,
                                     json_extract(metadata, '$.refName') AS ref,
                                     json_extract(metadata, '$.resolvedBy') AS resolvedBy
                                FROM edges`).all() as unknown as SnapshotEdge[];
    const unresolved = db.prepare(`SELECT from_node_id AS src, file_path AS file, line, col,
                                          reference_name AS name, reference_kind AS kind FROM unresolved_refs`).all() as unknown as Unresolved[];
    const fileRows = db.prepare(`SELECT DISTINCT file_path AS path, language FROM nodes WHERE kind = 'file'`).all() as unknown as SnapshotFile[];
    return {
      schema: SNAPSHOT_SCHEMA,
      subject: { name, adapterSha256: adapterHash(name), version: build ? version(build) : null, config: { kernel: kernel === '0' ? 'wasm' : 'native' } },
      capabilities: {
        // columns are UTF-16 code units (TS and Python; lib/conformance.ts checks it)
        siteLines: true, siteColumns: true, columnEncoding: 'utf16', unresolved: true, provenance: true,
        edgeKinds: [...new Set(edges.map((e) => e.kind))].sort(),
      },
      files: fileRows,
      nodes: nodes.map((n) => ({ ...n, id: String(n.id) })),
      edges: edges.map((e) => ({ ...e, src: String(e.src), dst: String(e.dst) })),
      unresolved: unresolved.map((u) => ({ ...u, src: u.src == null ? null : String(u.src) })),
    };
  } finally {
    db.close();
  }
}

// CLI, for shell scripts:
//   node lib/subjects/codegraph.ts index <dir> <codegraph.js>      exit status: 0, 4 or 100 (indexCommand in lib/sandbox.ts); output to stdout
//   node lib/subjects/codegraph.ts snapshot <dir> <out.json> [codegraph.js]
if (isMain(import.meta.url)) {
  const [cmd, dir, a, b] = process.argv.slice(2);
  if (cmd === 'index' && dir && a) {
    sandbox.indexCommand(() => index(dir, a, { nice: process.env.CGQA_NICE === '1' }));
  } else if (cmd === 'snapshot' && dir && a) {
    const { writeSnapshot } = await import('../snapshot.ts');
    writeSnapshot(a, snapshot(dir, { build: b ?? null }));
  } else {
    console.error('usage: codegraph.ts index <dir> <codegraph.js> | snapshot <dir> <out.json> [codegraph.js]');
    process.exit(2);
  }
}
