// How the sync differential (differential/sync.ts, #235) drives each subject: a fresh index, the
// subject's own incremental update, a snapshot, whether an index finished, and whether an update ran
// incrementally. Everything goes through the subject's adapter as it is (lib/subjects/), so no adapter
// changes for this; the adapters run the tool in lib/sandbox.ts.
import * as codegraph from '../lib/subjects/codegraph.ts';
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
  /** Did the index or update in `dir` finish? An exit status of 0 does not say so (#235). */
  complete: (dir: string, home: string) => Completeness;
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
  const why = [
    ix.state !== 'complete' && `index.state ${ix.state ?? 'missing'}`,
    ix.pendingRefs !== 0 && `pendingRefs ${ix.pendingRefs ?? 'missing'}`,
    s?.rebuildInProgress !== false && `rebuildInProgress ${s?.rebuildInProgress ?? 'missing'}`,
    !(pc.added === 0 && pc.modified === 0 && pc.removed === 0) && `pendingChanges ${JSON.stringify(s?.pendingChanges ?? null)}`,
  ].filter(Boolean);
  return why.length ? { ok: false, why: why.join(', ') } : { ok: true };
}

/** `codegraph sync` reports the files it took in: "Synced 1 changed files". "Synced 0" took in nothing. */
export const codegraphIncremental = (r: Run) => Number(/\bSynced (\d+) changed files?\b/.exec(r.output)?.[1] ?? 0) >= 1;

export function codegraphSubject(build: string): SyncSubject {
  return {
    name: codegraph.name,
    outputDir: '.codegraph',
    fresh: (dir, home) => codegraph.index(dir, build, { home }),
    update: (dir, home) => codegraph.index(dir, build, { home, args: ['sync'] }),
    snapshot: (dir) => codegraph.snapshot(dir, { build }),
    complete: (dir, home) => codegraphComplete(codegraph.index(dir, build, { home, args: ['status', '--json'] })),
    incremental: codegraphIncremental,
    version: codegraph.version(build),
  };
}
