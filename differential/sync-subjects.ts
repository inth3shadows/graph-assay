// How the sync differential (differential/sync.ts, #235) drives each subject: a fresh index, the
// subject's own incremental update, a snapshot, whether an index finished, and whether an update ran
// incrementally. Everything goes through the subject's adapter as it is (lib/subjects/), so no adapter
// changes for this; the adapters run the tool in lib/sandbox.ts.
import * as codegraph from '../lib/subjects/codegraph.ts';
import * as crg from '../lib/subjects/code-review-graph.ts';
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
  /** Did the index or update in `dir` finish? An exit status of 0 does not say so (#235). `run` is the run that
   * made it, for a tool that reports unfinished work only in its output. */
  complete: (dir: string, home: string, run: Run) => Completeness;
  /** Does the update's output show it ran incrementally? Without that, an unchanged graph proves nothing. */
  incremental: (r: Run) => boolean;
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

export function codegraphSubject(build: string): SyncSubject {
  return {
    name: codegraph.name,
    outputDir: CODEGRAPH_OUTPUT_DIR,
    fresh: (dir, home) => codegraph.index(dir, build, { home, env: CODEGRAPH_ENV }),
    update: (dir, home) => codegraph.index(dir, build, { home, args: ['sync'], env: CODEGRAPH_ENV }),
    snapshot: (dir) => codegraph.snapshot(dir, { build }),
    complete: (dir, home) => codegraphComplete(codegraph.index(dir, build, { home, args: ['status', '--json'], env: CODEGRAPH_ENV })),
    incremental: codegraphIncremental,
    version: codegraph.version(build),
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

export function crgSubject(build: string): SyncSubject {
  return {
    name: crg.name,
    outputDir: CRG_OUTPUT_DIR,
    fresh: (dir, home) => crg.index(dir, build, { home }),
    update: (dir, home) => crg.index(dir, build, { home, args: ['update'] }),
    snapshot: (dir) => crg.snapshot(dir, { build }),
    complete: (dir, home, run) => crgComplete(crg.index(dir, build, { home, args: ['status', '--json', '--repo', dir] }), run),
    incremental: crgIncremental,
    version: crg.version(build),
  };
}

/** Every subject the sync differential drives, by its adapter's name: its output dir, and how to make it. */
export const SYNC_SUBJECTS: Record<string, { outputDir: string; make: (build: string) => SyncSubject }> = {
  [codegraph.name]: { outputDir: CODEGRAPH_OUTPUT_DIR, make: codegraphSubject },
  [crg.name]: { outputDir: CRG_OUTPUT_DIR, make: crgSubject },
};

/** Every subject's output dir, from the registry: a committed seed must leave all of them alone. */
export const SYNC_OUTPUT_DIRS = Object.values(SYNC_SUBJECTS).map((s) => s.outputDir);
