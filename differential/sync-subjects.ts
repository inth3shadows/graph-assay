// How the sync differential (differential/sync.ts, #235) drives each subject: a fresh index, the
// subject's own incremental update, a snapshot, whether an index finished, and whether an update ran
// incrementally. Everything goes through the subject's adapter as it is (lib/subjects/), so no adapter
// changes for this; the adapters run the tool in lib/sandbox.ts.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as codegraph from '../lib/subjects/codegraph.ts';
import * as crg from '../lib/subjects/code-review-graph.ts';
import * as cgr from '../lib/subjects/code-graph-rag.ts';
import * as cbm from '../lib/subjects/codebase-memory-mcp.ts';
import * as sandbox from '../lib/sandbox.ts';
import type { Snapshot } from '../lib/types.ts';

export type Run = { ok: boolean; status: number | null; output: string; stdout?: string; ms: number };
export type Completeness = { ok: boolean; why?: string };
export type SyncSubject = {
  name: string;
  /** The tool's output dir, relative to the indexed tree: an edit step may never touch it. */
  outputDir: string;
  /** Index `dir` from nothing, keeping the tool's state in `home`. */
  fresh: (dir: string, home: string) => Run;
  /** The tool's incremental update of `dir`, with the state `fresh` (or the last update) left in `home`. */
  update: (dir: string, home: string) => Run;
  snapshot: (dir: string) => Snapshot;
  /** If the update writes an export, defer it until both concurrent updates stop. */
  updateConcurrent?: SyncSubject['update'];
  snapshotConcurrent?: (dir: string, home: string) => Snapshot;
  /** Did the index or update in `dir` finish? An exit status of 0 does not say so (#235). `run` is the run that
   * made it, for a tool that reports unfinished work only in its output. */
  complete: (dir: string, home: string, run: Run) => Completeness;
  /** Does the update's output show it ran incrementally? Without that, an unchanged graph proves nothing. */
  incremental: (r: Run) => boolean;
  /** A reported full rebuild can replace a peer's incremental graph during concurrent replay. */
  rebuilt?: (r: Run) => boolean;
  version: string | null;
};

const tail = (s: string) => s.trim().split('\n').slice(-1)[0] ?? '';

/** codegraph's `status --json`: complete only when the index says so and nothing is left pending. */
export function codegraphComplete(r: Run): Completeness {
  if (!r.ok) return { ok: false, why: `status failed (${r.status}): ${tail(r.output)}` };
  let s;
  try { s = JSON.parse((r.stdout ?? '').trim()); } catch { return { ok: false, why: 'status --json printed no JSON' }; }
  const ix = s?.index ?? {}; const pc = s?.pendingChanges ?? {};
  // The same conditions as codegraph's own `status --strict`, read from the JSON (#235).
  const ul = s?.unparsedLanguages;
  const why = [
    ix.state !== 'complete' && `index.state ${ix.state ?? 'missing'}`,
    ix.pendingRefs !== 0 && `pendingRefs ${ix.pendingRefs ?? 'missing'}`,
    s?.rebuildInProgress !== false && `rebuildInProgress ${s?.rebuildInProgress ?? 'missing'}`,
    !(pc.added === 0 && pc.modified === 0 && pc.removed === 0) && `pendingChanges ${JSON.stringify(s?.pendingChanges ?? null)}`,
    ix.filesNeedingReindex !== 0 && `filesNeedingReindex ${ix.filesNeedingReindex ?? 'missing'}`,
    !(Array.isArray(ul) && ul.length === 0) && `unparsedLanguages ${ul === undefined ? 'missing' : JSON.stringify(ul)}`,
  ].filter(Boolean);
  return why.length ? { ok: false, why: why.join(', ') } : { ok: true };
}

/** `codegraph sync` reports the files it took in: "Synced 1 changed files" ("1,234" past a thousand).
 * "Synced 0" took in nothing. Colour codes are dropped first. */
export const codegraphIncremental = (r: Run) => {
  const m = /\bSynced ([\d,]+) changed files?\b/.exec(r.output.replace(/\x1b\[[0-9;]*m/g, ''));
  return Number((m?.[1] ?? '0').replace(/,/g, '')) >= 1;
};

/** codegraph's output dir in the indexed tree: an edit step may never touch it. */
export const CODEGRAPH_OUTPUT_DIR = '.codegraph';

/** codegraph prints counts with toLocaleString(): the C locale keeps them ASCII digits whatever the host's LANG. */
export const CODEGRAPH_ENV = { LANG: 'C', LC_ALL: 'C' };

export function codegraphSubject(build: string, version = codegraph.version(build)): SyncSubject {
  return {
    name: codegraph.name,
    outputDir: CODEGRAPH_OUTPUT_DIR,
    fresh: (dir, home) => codegraph.index(dir, build, { home, env: CODEGRAPH_ENV }),
    update: (dir, home) => codegraph.index(dir, build, { home, args: ['sync'], env: CODEGRAPH_ENV }),
    snapshot: (dir) => codegraph.snapshot(dir, { build }),
    complete: (dir, home) => codegraphComplete(codegraph.index(dir, build, { home, args: ['status', '--json'], env: CODEGRAPH_ENV })),
    incremental: codegraphIncremental,
    version,
  };
}

/** code-review-graph's marker dir in the indexed tree (its graph lives under HOME). */
export const CRG_OUTPUT_DIR = '.code-review-graph';

// What a crg run reports, and nothing else does, when it left work undone: files that failed to parse (`build`
// prints "Errors: N", `update` "Warning: N file(s) failed to parse", keeping such a file's previous rows), and any
// line crg logs at WARNING or above (its build and update log as "LEVEL: message"). The logged ones are many and
// grow with crg: a stage or resolver that failed, change discovery that failed and went on with a partial list.
// None is logged on any build or update of the committed seeds, so a false alarm reads INCOMPLETE, never SAME.
const CRG_UNFINISHED = /^Errors: [1-9]\d*.*$|\bWarning: \d+ file\(s\) failed to parse[^\n]*|^(?:WARNING|ERROR|CRITICAL): [^\n]*/gm;

/** code-review-graph is complete when `status --json` says `build_incomplete` false (its build-state marker:
 * no files missing, post-processing done) and the run that made the index reported no unfinished work. */
export function crgComplete(status: Run, run: Run): Completeness {
  if (!status.ok) return { ok: false, why: `status failed (${status.status}): ${tail(status.output)}` };
  let s;
  try { s = JSON.parse(tail(status.stdout ?? '')); } catch { return { ok: false, why: 'status --json printed no JSON' }; }
  const why = [
    s?.build_incomplete !== false && `build_incomplete ${s?.build_incomplete ?? 'missing'}`,
    ...((run?.output ?? '').match(CRG_UNFINISHED) ?? []),
  ].filter(Boolean);
  return why.length ? { ok: false, why: why.join(', ') } : { ok: true };
}

/** `code-review-graph update` reports "Incremental: N files updated"; with no usable base it prints "Full
 * rebuild" instead, which proves nothing about the incremental path. Known limit: crg's C++ identity fallback
 * rebuilds in full yet still prints "Incremental"; only C++ trees reach it, and no seed has C++. */
export const crgIncremental = (r: Run) => Number(/^Incremental: (\d+) files? updated\b/m.exec(r.output)?.[1] ?? 0) >= 1;

export const crgRebuilt = (r: Run) => /^Full rebuild\b/m.test(r.output);

export function crgSubject(build: string, version = crg.version(build)): SyncSubject {
  return {
    name: crg.name,
    outputDir: CRG_OUTPUT_DIR,
    fresh: (dir, home) => crg.index(dir, build, { home }),
    update: (dir, home) => crg.index(dir, build, { home, args: ['update'] }),
    snapshot: (dir) => crg.snapshot(dir, { build }),
    complete: (dir, home, run) => crgComplete(crg.index(dir, build, { home, args: ['status', '--json', '--repo', dir] }), run),
    incremental: crgIncremental,
    rebuilt: crgRebuilt,
    version,
  };
}

/** code-graph-rag's output dir in the indexed tree, where its adapter has it write the export. */
export const CGR_OUTPUT_DIR = '.graph-assay';

/** The adapter's own invocation (lib/subjects/code-graph-rag.ts) without `-q`. Under `-q` cgr logs errors only,
 * which hides both its incremental counts and its warnings; how much it logs does not change the graph. A test
 * holds this to the adapter's default, so a change there fails until it is made here too. */
export const cgrArgs = (dir: string) => {
  const d = path.resolve(dir);
  return ['start', '--repo-path', d, '--update-graph', '-o', path.join(d, CGR_OUTPUT_DIR, 'export.json'),
    '--no-start-stack', '--no-embeddings', '--exclude', CGR_OUTPUT_DIR];
};

type CgrIndex = (dir: string, home: string, args: string[]) => Run;

/** One cgr run over `dir`. Given args, the adapter keeps its output dir and does not ask for the export, so the
 * export an earlier run left is removed first and this run must write a new one. A link or special file in the
 * output dir (the tool can write it) stops the run before anything there is removed. */
export function cgrRun(dir: string, home: string, index: CgrIndex, args = cgrArgs(dir)): Run {
  const out = path.join(path.resolve(dir), CGR_OUTPUT_DIR);
  const exp = path.join(out, 'export.json');
  const bad = sandbox.vet(out);
  if (bad) return { ok: false, status: null, output: bad, ms: 0 };
  sandbox.remove(exp);
  // remove() reports what it could not remove instead of throwing: an export still there would be read as this run's
  if (fs.lstatSync(exp, { throwIfNoEntry: false })) return { ok: false, status: null, output: `[graph-assay] could not remove the last export ${exp}`, ms: 0 };
  const r = index(dir, home, args);
  if (!r.ok) return r;
  if (fs.lstatSync(exp, { throwIfNoEntry: false })?.isFile()) return r;
  return { ...r, ok: false, output: `${r.output}\n[graph-assay] code-graph-rag exited 0 but wrote no export` };
}

// cgr logs through loguru as "<time> | <LEVEL> | <module>:<function>:<line> - <message>". Unfinished work: any
// line at WARNING or above (a file it failed to parse or ingest, a resolver or pass that failed), files it skipped
// as unreadable (logged at INFO), and what Python or a library reports in its own form (a stdlib logging warning, a
// `warnings` line, a traceback). None is printed on any index or update of the committed seeds, so a false alarm
// reads INCOMPLETE, never SAME.
const CGR_UNFINISHED = new RegExp([
  String.raw`^[^\n|]*\| (?:WARNING|ERROR|CRITICAL) +\| [^\n]*`,
  String.raw`^[^\n|]*\| INFO +\| \S+ - Skipped [1-9]\d* unreadable files[^\n]*`,
  String.raw`^(?:WARNING|ERROR|CRITICAL):[^\n]*`,
  String.raw`^[^\n]*:\d+: \w*Warning: [^\n]*`,
  String.raw`^Traceback \(most recent call last\):`,
].join('|'), 'gm');

/** The run's output with a line break between stdout and stderr: the adapter joins them as they are, so a stdout
 * that does not end in one would glue the first stderr line onto its last. */
function cgrText(r: Run): string {
  const out = r?.output ?? '';
  return r?.stdout && out.startsWith(r.stdout) ? `${r.stdout}\n${out.slice(r.stdout.length)}` : out;
}

/** At most three reasons, then how many more. */
const whyOf = (why: string[]) => (why.length > 3 ? `${why.slice(0, 3).join(', ')} (+${why.length - 3} more)` : why.join(', '));

/** Work cgr's own state says it still owes: a marker named `.cgr-...pending...` in a checkout's state dir
 * (`$HOME/.cgr/state/<project>/`), left by a prune, a cleanup or an embeddings pass it did not finish. The tool
 * writes this HOME, so nothing in it is followed: `.cgr` and `state` must be plain directories, a project entry
 * that is not one is unfinished, and so is anything that cannot be read. Only names are read. A state that names no
 * checkout with a hash cache is not proof that nothing is owed (cgr would have moved its state), so it counts too. */
export function cgrOwed(home: string): string[] {
  const cgrHome = path.join(home, '.cgr');
  const state = path.join(cgrHome, 'state');
  try {
    if (!fs.lstatSync(cgrHome, { throwIfNoEntry: false })?.isDirectory() || !fs.lstatSync(state, { throwIfNoEntry: false })?.isDirectory())
      return ['no code-graph-rag state under its home'];
    const owed: string[] = [];
    const projects = fs.readdirSync(state, { withFileTypes: true });
    if (!projects.length) return ['no code-graph-rag checkout state under its home'];
    for (const p of projects) {
      if (!p.isDirectory()) { owed.push(`${p.name} in its state is not a plain directory`); continue; }
      const files = fs.readdirSync(path.join(state, p.name), { withFileTypes: true });
      if (!files.some((f) => f.name === '.cgr-hash-cache.json' && f.isFile())) owed.push(`${p.name} has no .cgr-hash-cache.json`);
      for (const f of files) if (/^\.cgr-.*pending/.test(f.name)) owed.push(`${p.name}/${f.name}`);
    }
    return owed;
  } catch (e) {
    return [`cannot read code-graph-rag state (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`];
  }
}

/** code-graph-rag is complete when the run that made the index logged at INFO (so its log was visible: a silenced
 * one would hide every warning), reported no unfinished work, and its state owes none. */
export function cgrComplete(home: string, run: Run): Completeness {
  const text = cgrText(run);
  // the invisible log and owed work first: the cap may cut the log lines that follow
  const why = [
    ...(/^[^\n|]*\| INFO +\| /m.test(text) ? [] : ['code-graph-rag logged nothing at INFO: its log was not visible']),
    ...cgrOwed(home),
    ...(text.match(CGR_UNFINISHED) ?? []),
  ];
  return why.length ? { ok: false, why: whyOf(why) } : { ok: true };
}

/** An update cgr ran incrementally logs "Skipped N unchanged files" (files its hash cache matched); a run from
 * nothing has no cache to match and never does. */
export const cgrIncremental = (r: Run) =>
  Number(/^[^\n|]*\| INFO +\| \S+ - Skipped (\d+) unchanged files$/m.exec(cgrText(r))?.[1] ?? 0) >= 1;

/** Run only the shared graph update. The replay exports the store after both writers stop. */
function cgrConcurrentArgs(dir: string) {
  const args = cgrArgs(dir);
  args.splice(args.indexOf('-o'), 2);
  return args;
}

export function cgrSubject(build: string, version = cgr.version(build)): SyncSubject {
  const index: CgrIndex = (dir, home, args) => cgr.index(dir, build, { home, args });
  return {
    name: cgr.name,
    outputDir: CGR_OUTPUT_DIR,
    fresh: (dir, home) => cgrRun(dir, home, index),
    update: (dir, home) => cgrRun(dir, home, index),
    snapshot: (dir) => cgr.snapshot(dir, { build }),
    updateConcurrent: (dir, home) => index(dir, home, cgrConcurrentArgs(dir)),
    snapshotConcurrent: (dir, home) => {
      const args = ['export', '--repo-path', dir, '-o', path.join(dir, CGR_OUTPUT_DIR, 'export.json')];
      const r = cgrRun(dir, home, index, args);
      if (!r.ok) throw new Error(`export after concurrent updates failed (${r.status}): ${tail(r.output)}`);
      return cgr.snapshot(dir, { build });
    },
    complete: (_dir, home, run) => cgrComplete(home, run),
    incremental: cgrIncremental,
    version,
  };
}

/** Every subject the sync differential drives, by its adapter's name: its output dir, and how to make it. */
export const SYNC_SUBJECTS: Record<string, { outputDir: string; make: (build: string, version?: string | null) => SyncSubject }> = {
  [codegraph.name]: { outputDir: CODEGRAPH_OUTPUT_DIR, make: codegraphSubject },
  [crg.name]: { outputDir: CRG_OUTPUT_DIR, make: crgSubject },
  [cgr.name]: { outputDir: CGR_OUTPUT_DIR, make: cgrSubject },
};

/**
 * Tools the sync differential does not run, and why. Each reason was measured on the tool's pinned version,
 * and sync-test fails when that pin moves, so the reason is measured again rather than carried forward.
 */
export const SYNC_SKIPPED: Record<string, { version: string; why: string }> = {
  // 8,000 files, one changed: fresh 19.3 s, update 15.4 s and a new store (`store_meta.db_uid`); the same in
  // fast and moderate mode and in a git repo; an unchanged tree is a no-op (plan, PR 5).
  [cbm.name]: { version: '0.12.1', why: 'no incremental update: codebase-memory-mcp 0.12.1 rebuilds its whole store when any file changed (a one-shot index_repository with its home kept, measured 2026-12-10, #235)' },
};

/** Every subject's output dir, from the registry: a committed seed must leave all of them alone. */
export const SYNC_OUTPUT_DIRS = Object.values(SYNC_SUBJECTS).map((s) => s.outputDir);
