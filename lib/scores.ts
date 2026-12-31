// Shared T2 bucket mapping for benchmark tables and build-vs-build effect-size gating.
import { isTestFile } from './test-path.ts';
/** The §5 verdicts that are a strict match, in SPEC order; the tables show each (SPEC §7, v11.1). */
export const MATCH_VERDICTS = ['ok', 'ok-overload-set', 'ok-undefined-class'] as const;
const STRICT_OK = new RegExp(`^(${MATCH_VERDICTS.join('|')})\\|`); const TOL_OK = /^(ok-other-column|local-module-alias)\|/;
/** The forward verdicts that are a non-match in both variants (SPEC §5); triage reads the same set (bench/triage.ts, tools/triage/tag-fixtures.ts). */
export const FORWARD_MISMATCH = /^(wrong-target|external|local-shadow|cross-file-unimported|receiver-fallback|wrong-value-use)\|/;
const MISMATCH = FORWARD_MISMATCH;
/** The §5 reasons a forward unit has no oracle answer (unaligned), in SPEC order; the tables show each (SPEC §7, v8.5). */
export const UNALIGNED_REASONS = ['no-scip-ref', 'outside-scip', 'scip-local-undefined', 'scip-name-mismatch'] as const;
const NOISE = /^noise:/; const UNALIGNED = new RegExp(`^(${UNALIGNED_REASONS.join('|')})\\|`);

/** Verdict counts keyed `verdict|...` (oracle out-forward.json / out-missing.json `buckets`). */
type Buckets = Record<string, number>;
export interface ForwardResult { buckets: Buckets; skipped?: Record<string, number> }
export interface MissingResult { buckets: Buckets; decorators?: { causes?: Record<string, number>; total: number } }
interface Trigger { scope: string; metric: string; before: number[] | string; after: number[] | string; sites?: number; deltaPoints?: number; verdict: string }

export function forward(j: ForwardResult) {
  const c = { match: 0, tol: 0, mismatch: 0, noise: 0, unaligned: 0 };
  // unalignedBy: the unaligned count split by §5 reason, every reason present (0 included), summing to unaligned.
  const unalignedBy = Object.fromEntries(UNALIGNED_REASONS.map((r) => [r, 0])) as Record<typeof UNALIGNED_REASONS[number], number>;
  // matchedBy: the strict matches split by §5 verdict the same way, so what a rule adds to them is visible.
  const matchedBy = Object.fromEntries(MATCH_VERDICTS.map((r) => [r, 0])) as Record<typeof MATCH_VERDICTS[number], number>;
  for (const [k, v] of Object.entries(j.buckets)) {
    const cls = forwardClass(k); c[cls] += v;
    if (cls === 'match') matchedBy[k.split('|')[0]] += v;
    if (cls === 'unaligned') unalignedBy[k.split('|')[0]] += v;
  }
  const skippedBy = j.skipped ?? {};
  const skipped = Object.values(skippedBy).reduce((a, b) => a + b, 0);
  const strict = [c.match, c.match + c.tol + c.mismatch + c.noise];
  // SPEC §7 (v8.6, #257): skipped edges are guessed (§4, apart by design), unjudgeable (in scope, no oracle answer:
  // `no-site-line`) or out of scope by a rule (`corpus-exclude`, each `skip-*`, `rust-not-a-call`; §1, §5). Unjudgeable edges with the
  // unaligned ones are what headline precision cannot see: judgedShare is judged ÷ (judged + unjudgeable), and worst
  // and best are strict agreement if every unjudgeable edge disagreed or agreed with the oracle.
  // Every key is classed explicitly; one outside the four classes throws, as forwardClass does (#267 review F6).
  let guessed = 0; let noSiteLine = 0; let outOfScope = 0;
  for (const [k, v] of Object.entries(skippedBy)) {
    if (k.startsWith('guessed')) guessed += v;
    else if (k === 'no-site-line') noSiteLine += v;
    else if (k === 'corpus-exclude' || k === 'rust-not-a-call' || k.startsWith('skip-')) outOfScope += v;
    else throw new Error(`unknown forward skip ${k} (SPEC §7): fix the oracle or the mapping`);
  }
  const unjudgeable = c.unaligned + noSiteLine;
  const inScope = strict[1] + unjudgeable;
  return { ...c, unalignedBy, skipped, skippedBy, strict, tolerant: [c.match + c.tol, c.match + c.tol + c.mismatch],
    guessed, unjudgeable, outOfScope,
    judgedShare: [strict[1], inScope], worst: [c.match, inScope], best: [c.match + unjudgeable, inScope], matchedBy };
}
/** One forward verdict key's class, the one mapping forward() and differential/scored.ts count by (SPEC §5): match is a strict match, tol a tolerant-only
 * match, mismatch a non-match in both variants, noise a documented oracle artifact, unaligned no oracle answer.
 * Throws on a verdict the spec does not list, as forward() does. */
export function forwardClass(k: string): 'match' | 'tol' | 'mismatch' | 'noise' | 'unaligned' {
  const key = `${k}|`;
  if (STRICT_OK.test(key)) return 'match'; if (TOL_OK.test(key)) return 'tol'; if (MISMATCH.test(key)) return 'mismatch';
  if (NOISE.test(key)) return 'noise'; if (UNALIGNED.test(key)) return 'unaligned';
  throw new Error(`unknown forward verdict ${k} (SPEC §5): fix the oracle or the mapping`);
}
/** Call-site precision by the subject's recorded resolution tier (snapshot `resolvedBy`), from the third
 * segment of each forward bucket key (`verdict|kind|resolvedBy[|...]`, `-` when the edge records none).
 * A reported breakdown only: scored/ok/wrong use the same buckets as `forward().strict`, so the tiers sum
 * to it. Null when no scored edge records a tier. */
export function forwardTiers(j: ForwardResult) {
  const t: Record<string, { scored: number; ok: number; wrong: number }> = {};
  for (const [k, v] of Object.entries(j.buckets)) {
    const key = `${k}|`;
    const scored = STRICT_OK.test(key) || TOL_OK.test(key) || MISMATCH.test(key) || NOISE.test(key);
    const tier = k.split('|')[2];
    if (!scored || tier === undefined) continue;
    const x = (t[tier] ??= { scored: 0, ok: 0, wrong: 0 });
    x.scored += v;
    if (STRICT_OK.test(key)) x.ok += v; else if (MISMATCH.test(key)) x.wrong += v;
  }
  return Object.keys(t).some((k) => k !== '-') ? t : null;
}
const CAUSES = new Set(['found', 'found-heuristic-only', 'found-other-line', 'receiver-fallback', 'wrong-edge',
  'unresolved-ref', 'no-ref', 'target-not-a-node', 'file-not-indexed', 'target-file-not-indexed']);
/** One missing-direction key's cause (`missing|<cause>|...`, or `decorator|<cause>|...` for a decorator site; SPEC §5),
 * the one mapping missing() and differential/scored.ts read; throws on a cause the spec does not list. */
export function missingCause(k: string): string {
  const cause = k.split('|')[1];
  if (!CAUSES.has(cause)) throw new Error(`unknown missing-edge verdict ${k} (SPEC §5): fix the oracle or the mapping`);
  return cause;
}
export function missing(j: MissingResult) {
  const c: Record<string, number> = {};
  for (const [k, v] of Object.entries(j.buckets)) { const cause = missingCause(k); c[cause] = (c[cause] ?? 0) + v; }
  const total = Object.values(c).reduce((a, b) => a + b, 0);
  // SPEC §4 columns: @decl units (in the headline, also shown alone) and decorator sites (never in it).
  const decl = [0, 0];
  for (const [k, v] of Object.entries(j.buckets)) if (k.split('|')[3]?.includes('@decl')) { decl[1] += v; if (k.split('|')[1] === 'found') decl[0] += v; }
  const decorators = j.decorators ? [j.decorators.causes?.found ?? 0, j.decorators.total] : null;
  return { causes: c, total, strict: [c.found ?? 0, total], tolerant: [(c.found ?? 0) + (c['found-other-line'] ?? 0), total], guessOnly: c['found-heuristic-only'] ?? 0, decl, decorators };
}

// SPEC §3 function-pair track, from out-missing.json `pairs`; null for results that predate it.
// Precision counts a subject pair the oracle lacks only where the oracle answers for it (it has a
// reference named like the callee inside the caller); silent, skipped and decorator-only pairs are
// shown, never scored. One variant: noise and line-window rules are call-site rules.
export function pairs(j) {
  const p = j.pairs;
  if (!p) return null;
  return { precision: [p.matched, p.matched + p.subjectOnly.oracleDisagrees], recall: [p.matched, p.oracle],
    oracle: p.oracle, subject: p.subject, disagrees: p.subjectOnly.oracleDisagrees, silent: p.subjectOnly.oracleSilent,
    skipped: p.skipped, guessOnly: p.guessOnly, decorators: [p.decorators.found, p.decorators.total],
    unmapped: p.unmappedEdges.caller + p.unmappedEdges.target,
    // null for results that predate the count (before #39)
    skippedEdges: p.skippedEdges ? Object.values(p.skippedEdges as Record<string, number>).reduce((a, b) => a + b, 0) : null,
    callerRanges: p.callerRanges, atFile: p.unitsAtFileLevel };
}

// SPEC §9 (v9.4, #108): the strict T2 scores over non-test code and over test code, by lib/test-path.ts. A call site
// belongs to its own file, read from the per-site records, so any recorded run with them can be split; a function pair
// to its caller's, which only the oracle knows, so it records the two counts (oracle/pairs.ts). A track whose result
// does not carry what the split needs, or whose slices do not sum to the score, says why instead of giving a number.
export const SLICES = ['nonTest', 'test'] as const;
type Slice = typeof SLICES[number];
/** One part's two rates, each [hits, total]. */
interface PartRates { precision: number[]; recall: number[] }
type SliceTrack = { notRecorded?: string; nonTest?: PartRates; test?: PartRates };
export function sliceScores(fwd: any, miss: any): { callSite: SliceTrack; functionPair: SliceTrack } {
  const UNEVEN = 'its test and non-test counts do not add up to its score';
  const adds = (whole: number[], a: number[], b: number[]) => whole.every((v, i) => v === a[i] + b[i]);
  const track = (whole: PartRates, of: (s: Slice) => PartRates): SliceTrack => {
    const x = { nonTest: of('nonTest'), test: of('test') };
    return adds(whole.precision, x.nonTest.precision, x.test.precision) && adds(whole.recall, x.nonTest.recall, x.test.recall) ? x : { notRecorded: UNEVEN };
  };
  const inSlice = (sites: any[], s: Slice) => {
    const buckets: Buckets = {};
    // a decorator site is recorded beside the buckets, never in them (SPEC §4)
    for (const x of sites) if (!x.key.startsWith('decorator|') && isTestFile(x.site.slice(0, x.site.lastIndexOf(':'))) === (s === 'test')) buckets[x.key] = (buckets[x.key] ?? 0) + 1;
    return buckets;
  };
  const callSite: SliceTrack = !Array.isArray(fwd.sites) || !Array.isArray(miss.sites) ? { notRecorded: 'no per-site records' }
    : track({ precision: forward({ buckets: fwd.buckets }).strict, recall: missing({ buckets: miss.buckets }).strict },
      (s) => ({ precision: forward({ buckets: inSlice(fwd.sites, s) }).strict, recall: missing({ buckets: inSlice(miss.sites, s) }).strict }));
  const p = miss.pairs; const rates = (q: any) => ({ precision: [q.matched, q.matched + q.subjectOnly.oracleDisagrees], recall: [q.matched, q.oracle] });
  const functionPair: SliceTrack = !p ? { notRecorded: 'recorded before the function-pair track' } : !p.slices ? { notRecorded: 'recorded before SPEC v9.4' }
    : track(rates(p), (s) => rates(p.slices[s]));
  return { callSite, functionPair };
}

/** Compare saved baselines. Rates use strict scores; undefined rates cannot trigger.
 * Incomparable repos are excluded from BOTH micro pools. No input is mutated.
 * For changing precision denominators, sites = max(lost matches, added mismatches)
 * (reversed for a gain), avoiding double-counting a match becoming a mismatch.
 */
export function gate(old, next) {
  const triggers: Trigger[] = []; const incomparable = [];
  const pools = { precision: [[0, 0], [0, 0]], recall: [[0, 0], [0, 0]] };
  const compare = (scope: string, metric: string, before: number[], after: number[], scale: number, siteFloor = 0) => {
    if (!before[1] || !after[1]) return;
    // Cross multiplication keeps inclusive 1.0 / 0.5 point boundaries exact.
    const diff = BigInt(after[0]) * BigInt(before[1]) - BigInt(before[0]) * BigInt(after[1]);
    const magnitude = diff < 0n ? -diff : diff;
    if (magnitude * BigInt(scale) < BigInt(before[1]) * BigInt(after[1])) return;
    const [a, b] = diff < 0n ? [before, after] : [after, before];
    const sites = Math.max(a[0] - b[0], (b[1] - b[0]) - (a[1] - a[0]));
    if (sites < siteFloor) return;
    triggers.push({ scope, metric, before, after, sites,
      deltaPoints: 100 * (after[0] / after[1] - before[0] / before[1]),
      verdict: diff < 0n ? 'REGRESSION' : 'IMPROVEMENT' });
  };
  for (const repo of Object.keys({ ...old.repos, ...next.repos }).sort()) {
    const a = old.repos?.[repo]; const b = next.repos?.[repo];
    if (!a?.forward || !a?.missing || !b?.forward || !b?.missing) {
      incomparable.push({ scope: repo, reason: 'repo or oracle mode missing', lost: !!(a?.forward && a?.missing) });
      continue;
    }
    if (a.missing.total !== b.missing.total) {
      incomparable.push({ scope: repo, reason: 'missing-mode total changed', before: a.missing.total, after: b.missing.total, lost: true });
      continue;
    }
    for (const [metric, score] of [['precision', forward], ['recall', missing]] as const) {
      const mode = metric === 'precision' ? 'forward' : 'missing';
      const before = score(a[mode]).strict; const after = score(b[mode]).strict;
      compare(repo, metric, before, after, 100, 3);
      // A zero denominator has no rate; omit that metric on both sides of the pool.
      if (before[1] && after[1]) {
        for (let i = 0; i < 2; i++) { pools[metric][0][i] += before[i]; pools[metric][1][i] += after[i]; }
      }
    }
  }
  for (const [metric, [before, after]] of Object.entries(pools)) compare('T2 micro', metric, before, after, 200);

  const badFixtures = ['BROKEN', 'CHANGED', 'GUESSED'];
  for (const name of Object.keys({ ...old.replay, ...next.replay }).sort()) {
    const before = old.replay?.[name]; const after = next.replay?.[name];
    if (before == null || after == null || before === 'ERROR' || after === 'ERROR') {
      incomparable.push({ scope: `fixture ${name}`, reason: 'fixture missing or errored', lost: before != null && before !== 'ERROR' });
    } else if ((before === 'FIXED' && badFixtures.includes(after)) || (after === 'FIXED' && badFixtures.includes(before))) {
      triggers.push({ scope: `fixture ${name}`, metric: 'verdict', before, after,
        verdict: before === 'FIXED' ? 'REGRESSION' : 'IMPROVEMENT' });
    }
  }
  if (old.pycg || next.pycg) {
    const sum = (cs: Record<string, { hit: number; expected: number }>) => Object.values(cs).reduce(([k, n], c) => [k + c.hit, n + c.expected], [0, 0]);
    if (!old.pycg || !next.pycg) incomparable.push({ scope: 'PyCG', reason: 'run missing', lost: !!old.pycg });
    else {
      const before = sum(old.pycg); const after = sum(next.pycg);
      if (before[1] !== after[1]) incomparable.push({ scope: 'PyCG', reason: 'expected total changed', before: before[1], after: after[1], lost: true });
      else compare('PyCG micro', 'recall', before, after, 200);
    }
  }
  for (const name of Object.keys({ ...old.canaries, ...next.canaries }).sort()) {
    const before = old.canaries?.[name]?.status; const after = next.canaries?.[name]?.status;
    if (!before || !after) incomparable.push({ scope: `canary ${name}`, reason: 'canary not run on both builds', lost: !!before });
    else if (before === 'PASS' && ['FAIL', 'ERROR'].includes(after)) triggers.push({ scope: `canary ${name}`, metric: 'verdict', before, after, verdict: 'REGRESSION' });
    else if (after === 'PASS' && ['FAIL', 'ERROR'].includes(before)) triggers.push({ scope: `canary ${name}`, metric: 'verdict', before, after, verdict: 'IMPROVEMENT' });
  }
  const verdict = triggers.some((t) => t.verdict === 'REGRESSION') ? 'REGRESSION'
    : triggers.length ? 'IMPROVEMENT' : 'NO MATERIAL CHANGE';
  // Incomplete: a scope measured on the old build was left out, because it errored or vanished on the new one or its
  // total changed (the oracle's or PyCG's inputs did). A rate undefined on one side is omitted without this. The verdict
  // stays about what both builds measured; a caller that must fail closed checks `incomplete`.
  return { verdict, triggers, incomparable, incomplete: incomparable.some((x) => x.lost) };
}
