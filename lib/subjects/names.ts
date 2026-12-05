// Every subject graph-assay measures, as data. No adapter is imported here, so the scorers
// (bench/tables.ts, bench/triage.ts) can use it and still read snapshots only. lib/subjects/index.ts
// registers the adapters under the same names (names-test.ts checks the two agree).
export const SUBJECT_NAMES = ['codegraph', 'code-graph-rag', 'codebase-memory-mcp', 'code-review-graph'];

/**
 * SPEC §10 (v8.0): the canonical subjects. A canonical run indexes every one of them on every repository of its
 * split; a canonical table shows any of them, cut from such a run. Written out, not SUBJECT_NAMES: a new adapter
 * joins the canonical set only in a SPEC version step.
 */
export const CANONICAL_SUBJECTS = ['codegraph', 'code-graph-rag', 'codebase-memory-mcp', 'code-review-graph'];

/**
 * SPEC §9: the labelled oracle-noise sample was drawn from these two subjects' per-site results, so the noise
 * gate's strata are counted over them alone, whatever subjects are canonical or tabled.
 */
export const NOISE_SUBJECTS = ['codegraph', 'code-graph-rag'];

/**
 * Whether each subject's snapshots carry call-site lines (its adapter's `capabilities.siteLines`; names-test.ts
 * checks the two agree). SPEC §3: a subject without them has no call-site score, on any repository, including
 * one where it failed (the failure stub run.sh writes records no capability of the adapter's).
 */
export const SITE_LINES: Record<string, boolean> = { codegraph: true, 'code-graph-rag': true, 'codebase-memory-mcp': false, 'code-review-graph': true };

/** Short tag in T1/T3 result file names: replay-<tag>.json, pycg-<tag>.json, meta-<tag>.json. */
export const TAG = { codegraph: 'cg', 'code-graph-rag': 'cgr', 'codebase-memory-mcp': 'cbm', 'code-review-graph': 'crg' };

/** Work-dir suffix, as oracle/run.sh names them: w-<name> for codegraph, w-<name>-<subject> otherwise. */
export const workSuffix = (subject: string) => (subject === 'codegraph' ? '' : `-${subject}`);

/** The run's codegraph work dir for any subject's work dir (strips a subject suffix). */
export function baseWorkDir(dir: string) {
  const s = SUBJECT_NAMES.find((n) => n !== 'codegraph' && dir.endsWith(workSuffix(n)));
  return s ? dir.slice(0, -workSuffix(s).length) : dir;
}

/** Parse `--subjects a,b`; exits with usage on an unknown name. */
export function parseSubjects(list: string) {
  const names = list.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = names.filter((n) => !SUBJECT_NAMES.includes(n));
  if (bad.length || !names.length) { console.error(`unknown subject ${bad.join(', ') || '(none)'}; subjects: ${SUBJECT_NAMES.join(', ')}`); process.exit(2); }
  return names;
}
