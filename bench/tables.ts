#!/usr/bin/env node
// Benchmark tables v1 (SPEC §9): call-site and function-pair tracks, per subject, from the oracle's
// per-repo results on one corpus split. Edge tiers lead (T2 compiler agreement, T1 ground truth); every score sits next
// to its coverage waterfall and resource use.
//
// Usage: node bench/tables.ts [--corpus corpus/v1.txt] [--split dev] [--t1 <dir>] [--noise <noise.json>] [--t3 <dir>]
//                              [--subjects a,b,...] [--md out.md] [--json out.json] [--seed 1] [--canonical | --strict]
//                              [--errata corpus/errata.json]
//   --subjects: which subjects to table (lib/subjects/names.ts). Default: every subject with a complete run
//   on the split (one with only half-finished runs is named, not chosen); with none, every subject with a T1 or T3 file; with neither, every subject. With
//   --canonical the default is every canonical subject (names.ts CANONICAL_SUBJECTS, SPEC §10, v8.0); --subjects
//   may show any of them, and the run must still hold every canonical subject's run on every repo, so the
//   tables published separately for each subject come from one run.
//   The averages cover the repos every chosen subject ran (SPEC §8), so a subject run on fewer repos
//   narrows them; a default selection that narrows them says so on stderr.
//   --canonical: only for a table cut inside the Docker image, by tools/repro.ts or from one of its runs scored
//   again there (labels/UNJUDGED.md §3; SPEC §10). Without it the banner marks a development run.
//   --strict: refuse the incomplete evidence --canonical refuses (a missing run, another spec's results, a noise
//   file without the protocol, incomplete or mismatched T3), for any subjects. The tables stay a development run's.
//   Oracle results are read from the work dirs run.sh leaves: w-pub-<name> (or, where that does not exist, w-<name>),
//   plus w-…-<subject> for the others. One without both outputs is a missing run (names.ts runDir, #161). --t1 <dir>: replay-<tag>.json and pycg-<tag>.json (tags in names.ts).
//
// T2 call-site, forward (precision of the subject's located call edges against SCIP):
//   match     ok, ok-overload-set, ok-undefined-class (SPEC §4, §5)      + tolerant: ok-other-column, local-module-alias
//   mismatch  wrong-target, external, local-shadow, cross-file-unimported, receiver-fallback, wrong-value-use;
//             noise:* counts as mismatch in strict and is left out in tolerant
//   unaligned no-scip-ref, outside-scip, scip-local-undefined (SCIP names a local it never defines:
//             the oracle has no answer, e.g. CommonJS require under an inferred tsconfig), scip-name-mismatch
//             (Python: SCIP's symbol names another definition than its token); not scored
// T2 call-site, missing (recall over SCIP-resolved call sites): found; tolerant adds found-other-line.
//   found-heuristic-only (the subject's only edge there is a guess) is reported, never counted.
// T2 function-pair (SPEC §3, out-missing.json `pairs`): matched (caller, callee) pairs over the oracle's
//   pairs (recall) and over the subject pairs the oracle answers for (precision); silent, skipped and
//   decorator-only pairs are shown, not scored.
// Averages: macro (mean of repos; the headline, SPEC §9) and micro (pooled sites), 95% CIs from a
// repo-cluster bootstrap, over the repos every subject ran (SPEC §8). A failed subject run is scored.
// Per language (#151, SPEC §9 v8.1): each track's macro strict precision and recall per language, over the same rows, each
// cell's bootstrap on its own seeded stream; reported only, no average above moves.
// Test and non-test code (#108, SPEC §9 v9.4): the same four rates over each part, and the paired differences over the repos
// where neither subject failed; each cell on its own seeded stream, reported only.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { config } from '../lib/config.ts';
import { summarizeRobustness, compareAll, robustnessMarkdown } from './robustness.ts';
import { SUBJECT_NAMES, TAG, parseSubjects, CANONICAL_SUBJECTS, NOISE_SUBJECTS, SITE_LINES, runDir, halfFinishedNote } from '../lib/subjects/names.ts';
import { recordedAdapterHash } from '../lib/provenance.ts';
import { forward, forwardTiers, missing, pairs, sliceScores, SLICES, MATCH_VERDICTS, UNALIGNED_REASONS } from '../lib/scores.ts';
import { CORPUS, readRepos } from '../differential/builds.ts';
import { DIAGNOSTIC_FLOOR, MIN_STRATUM_LABELS, MIN_STRATUM_WEIGHT, noiseGate } from '../labels/score.ts';
import { stratumCounts, type StratumCount } from '../labels/strata.ts';
import { SPEC_VERSION, sameMajor } from '../lib/spec.ts';
import { RUN_SCHEMA, chains, isEarlier, leftOut, readSettled, registeredFile, settledFile, type Earlier } from '../lib/settle.ts';
// SPEC §12: results are compared within one major; the tables accept any minor of it and name the version they apply.
const SPEC_MAJOR = SPEC_VERSION.replace(/\.\d+$/, '');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : d; };
const corpus = opt('--corpus', CORPUS); const errataGiven = args.includes('--errata'); const defaultErrata = path.join(path.dirname(CORPUS), 'errata.json');
const errataArg = opt('--errata', defaultErrata);
if (typeof errataArg !== 'string' || !errataArg || errataArg.startsWith('--')) { console.error('tables: --errata needs a file'); process.exit(2); }
const errataFile = path.resolve(errataArg); const split = opt('--split', 'dev');
const t3Dir = opt('--t3', null);
const t1Dir = opt('--t1', null); const noiseFile = opt('--noise', null);
const canonical = (() => { const i = args.indexOf('--canonical'); if (i < 0) return false; args.splice(i, 1); return true; })();
const strict = (() => { const i = args.indexOf('--strict'); if (i >= 0) args.splice(i, 1); return canonical || i >= 0; })();
const evidence = canonical ? 'canonical' : 'strict';
const mdOut = opt('--md', null); const jsonOut = opt('--json', null); const seed = Number(opt('--seed', '1'));
const subjectsOpt = opt('--subjects', null);

const workDir = (name, subject) => runDir(config.work, name, subject).dir;
/** A missing run as the tables name it: a half-finished one with its directory (#161). */
const halfFinished = (name, subject) => { const d = runDir(config.work, name, subject).halfFinished; return d ? `half-finished ${path.basename(d)}` : null; };
const missingRun = (name, subject) => `${name} (${subject}${halfFinished(name, subject) ? `: ${halfFinished(name, subject)}` : ''})`;
/** A JSON file and the sha256 of the bytes it was parsed from. */
const readHashed = (f) => {
  try { const bytes = fs.readFileSync(f); return { json: JSON.parse(bytes.toString('utf8')), sha256: createHash('sha256').update(bytes).digest('hex') }; } catch (e) { throw new Error(`${f}: ${e.message}`); }
};
const readJson = (f) => readHashed(f).json;

// seeded PRNG for the bootstrap
const prng = (s: number) => { let a = s >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const rng = prng(seed);
const ratio = ([k, n]) => (n ? k / n : NaN);
const micro = (xs) => ratio(xs.reduce((a, [k, n]) => [a[0] + k, a[1] + n], [0, 0]));
const macro = (xs) => { const r = xs.map(ratio).filter((x) => !Number.isNaN(x)); return r.reduce((a, b) => a + b, 0) / r.length; };
function bootstrap(xs, f, iters = 2000, draw = rng) {
  if (xs.length < 2) return [NaN, NaN];
  const vals = [];
  for (let i = 0; i < iters; i++) vals.push(f(xs.map(() => xs[Math.floor(draw() * xs.length)])));
  // A draw whose repos all have zero denominators has no rate; NaN would break the sort order.
  const ok = vals.filter((v) => !Number.isNaN(v)).sort((a, b) => a - b);
  if (ok.length < iters / 2) return [NaN, NaN];
  return [ok[Math.floor(0.025 * ok.length)], ok[Math.floor(0.975 * ok.length)]];
}
const pct = (x) => (Number.isNaN(x) ? '-' : `${(100 * x).toFixed(1)}%`);
/** The tool's index seconds: index.time holds wall seconds, peak KB and, for some tools, the seconds of graph-assay's own process that read the
 * tool's store (oracle/run.sh), which are not the tool's. */
const toolSeconds = ([wall, , own]: number[]) => (own >= 0 && own <= wall ? Number((wall - own).toFixed(2)) : wall);
const ci = ([a, b]) => (Number.isNaN(a) ? '' : ` [${(100 * a).toFixed(1)}-${(100 * b).toFixed(1)}]`);

const repos = readRepos(corpus, split);
// SPEC §8: where the corpus file registers reserves, the rows of a held-out table are that file's after the replacements in its committed record
// (lib/settle.ts), and the table names the runs before its own, from the run.json that lies beside the run's copy of the rows. File and record are the
// repository's own, as the errata are. Null for any other table; what does not agree is refused under --strict and --canonical, and else named in the table.
const settled = (() => {
  // by the rows and not by the name of the split: --split all takes the held-out rows too
  const held = repos.filter((r) => r.split === 'heldout' || r.split === 'reserve'); if (split !== 'heldout' && !held.length) return null;
  // a canonical table is one of a corpus registered here (v1's copy is called corpus.txt); a file of any other name does not say which, and would pass unchecked
  const dir = path.dirname(CORPUS); const file = registeredFile(corpus, dir) ?? (canonical && path.basename(corpus) === 'corpus.txt' ? path.join(dir, 'v1.txt') : path.resolve(corpus)); const shown = (f: string) => (path.dirname(file) === dir ? path.relative(path.dirname(dir), f) : f);
  const problems: string[] = [];
  const refuse = () => { if (strict && problems.length) { console.error(`${evidence} tables need the rows and the runs of ${shown(file)}: ${problems.join('; ')}`); process.exit(2); } };
  if (canonical && (path.dirname(file) !== dir || !/^v\d+\.txt$/.test(path.basename(file)))) { problems.push('it is no corpus file of this checkout, nor a copy that a run names after one (corpus-v<N>.txt)'); refuse(); }
  if (!fs.existsSync(file)) { problems.push(`${shown(file)} is not here`); refuse(); return { corpus: { file: shown(file), sha256: null, reserves: null }, record: null, replaced: null, run: null, earlier: null, problems }; }
  const lines = readRepos(file, ['heldout', 'reserve']); const reserves = lines.filter((r) => r.split === 'reserve').length;
  const key = ({ split: _, ...r }: (typeof lines)[number]) => JSON.stringify(r);
  const names = (rows: typeof lines) => rows.map((r) => r.name).join(', ');
  if (!reserves) {
    const stray = canonical ? held.filter((r) => !lines.some((x) => key(x) === key(r))) : [];
    if (stray.length) { problems.push(`not among its held-out rows: ${names(stray)}`); refuse(); }
    return null;
  }
  const registered = { file: shown(file), sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
  let given: ReturnType<typeof readSettled<(typeof lines)[number]>> = null; let read = true; let differs = false; try { given = readSettled(file, lines); } catch (e) { read = false; problems.push((e as Error).message); }
  const record = given ? { file: shown(settledFile(file)), sha256: createHash('sha256').update(fs.readFileSync(settledFile(file))).digest('hex') } : null;
  if (read) {
    const want = given?.rows ?? lines.filter((r) => r.split === 'heldout');
    const lacking = want.filter((r) => !held.some((x) => x.name === r.name)); const extra = held.filter((r) => !want.some((x) => x.name === r.name)); const changed = held.filter((r) => want.some((x) => x.name === r.name && key(x) !== key(r)));
    const why = [lacking.length && `without ${names(lacking)}`, extra.length && `not among them: ${names(extra)}`, changed.length && `another line for ${names(changed)}`].filter(Boolean);
    if (!why.length && names(want) !== names(held)) why.push('in another order');
    differs = why.length > 0; if (differs) problems.push(`its rows are not those that ${registered.file}${record ? ` and ${record.file}` : ''} give: ${why.join('; ')}`);
  }
  const runFile = path.join(path.dirname(corpus), 'run.json'); let run: { id: string; sha256: string } | null = null; let earlier: Earlier[] | null = null;
  try {
    const { json: r, sha256 } = readHashed(runFile); const no = (why: string) => { throw new Error(`${runFile}: ${why}`); };
    if (r?.schema !== RUN_SCHEMA || r.split !== 'heldout' || r.publish !== true || r.corpus?.sha256 !== registered.sha256 || typeof r.run?.id !== 'string') no(`it is no held-out run of ${registered.file}`);
    if (!Array.isArray(r.earlier) || !r.earlier.every(isEarlier)) no('it does not name the held-out runs before it');
    run = { id: r.run.id, sha256 }; earlier = r.earlier;
    const lost = given && leftOut(given.record, r.earlier); if (lost) no(`it leaves out run ${lost.id}, after which the rows were settled`);
    if (!Array.isArray(r.repos) || r.repos.join() !== held.map((x) => x.name).join()) no('its rows are others');
  } catch (e) { problems.push((e as Error).message); }
  refuse();
  return { corpus: { ...registered, reserves }, record, replaced: given || (read && !differs) ? chains(given?.replaced ?? []) : null, run, earlier, ...(problems.length ? { problems } : {}) };
})();
const hasRun = (s) => repos.some((r) => workDir(r.name, s));
const hasTier = (s) => [[t1Dir, 'replay'], [t1Dir, 'pycg'], [t3Dir, 'meta']].some(([d, stage]) => d && fs.existsSync(path.join(d, `${stage}-${TAG[s]}.json`)));
const [chosen, chosenBy] = (() => {
  if (subjectsOpt !== null) return [parseSubjects(subjectsOpt ?? ''), '--subjects'];
  if (canonical) return [CANONICAL_SUBJECTS, 'the canonical subjects'];
  for (const [has, why] of [[hasRun, 'every subject with a complete run'], [hasTier, 'no complete run: every subject with a T1 or T3 file']] as const) {
    const found = SUBJECT_NAMES.filter(has); if (found.length) return [found, why];
  }
  return [CANONICAL_SUBJECTS, 'no inputs: the canonical subjects'];
})();
// SPEC §10 (v8.0): canonical tables are the reproduction's (tools/repro.ts), which runs every canonical subject.
// A canonical table shows any of them; the others' runs must exist too (checked below), so a table cut for one
// tool's maintainers and the one for another come from the same complete run.
if (canonical && chosen.some((s) => !CANONICAL_SUBJECTS.includes(s))) {
  console.error(`canonical tables cover the canonical subjects only (${CANONICAL_SUBJECTS.join(', ')}); got --subjects ${chosen.join(',')}`); process.exit(2);
}
// A subject with only half-finished runs is not chosen by default: it would leave every repo it did not finish out of every
// subject's averages (SPEC §8). It is named instead (#161); strict tables, which need every run, refuse it.
const notChosen = subjectsOpt === null && !canonical ? SUBJECT_NAMES.filter((s) => !chosen.includes(s)) : [];
const stray = halfFinishedNote(config.work, repos.map((r) => r.name), notChosen);
if (strict && stray) {
  const missing = notChosen.flatMap((s) => repos.filter((r) => halfFinished(r.name, s)).map((r) => missingRun(r.name, s)));
  console.error(`${evidence} tables need every run; missing: ${missing.join(', ')}. Pass --subjects to choose.`); process.exit(2);
}
const strayNote = stray ? `Not chosen, only half-finished runs: ${stray}` : '';
if (strayNote) console.error(`tables: ${strayNote}. Pass --subjects to choose.`);
const SUBJECTS = Object.fromEntries(chosen.map((s) => [s, { tag: TAG[s] }]));
const result: Record<string, any> = { corpus: path.basename(corpus), split, spec: SPEC_VERSION, canonical, bootstrap: { seed, resamples: 2000 }, repos: [], subjects: {}, missingRuns: [], ...(settled ? { settled } : {}) };
for (const subj of Object.keys(SUBJECTS)) {
  const rows = [];
  for (const r of repos) {
    const w = workDir(r.name, subj);
    // a run without both outputs (the missing-direction oracle did not finish) is a missing run, as an absent one
    if (!w) { result.missingRuns.push(missingRun(r.name, subj)); continue; }
    const time = fs.existsSync(path.join(w, 'index.time')) ? fs.readFileSync(path.join(w, 'index.time'), 'utf8').trim().split('\n').pop().split(/\s+/).map(Number) : null;
    const { json: fwd, sha256: forwardSha } = readHashed(path.join(w, 'out.json')); const { json: miss, sha256: missingSha } = readHashed(path.join(w, 'out-missing.json'));
    rows.push({ repo: r.name, language: r.language, spec: [fwd.spec ?? null, miss.spec ?? null], inputs: { forward: forwardSha, missing: missingSha },
      // SPEC §3: a subject without site lines has no call-site score (its edges are `skipped: no-site-line`). That is
      // its adapter's property (names.ts SITE_LINES), so it holds on a repo where it failed too: run.sh's failure stub
      // records no capability of the adapter's, and a failed run must not read as a call-site recall of 0 (SPEC §8).
      siteLines: SITE_LINES[subj] === false ? false : fwd.siteLines ?? miss.siteLines ?? null,
      adapters: { forward: recordedAdapterHash(fwd), missing: recordedAdapterHash(miss) }, fwd: forward(fwd), ...(forwardTiers(fwd) ? { tiers: forwardTiers(fwd) } : {}), miss: missing(miss), pairs: pairs(miss), slices: sliceScores(fwd, miss),
      // SPEC §8: a failed subject run is scored (recall 0 against the oracle's denominator; precision 0/0, left out)
      failed: fwd.subjectFailed ?? miss.subjectFailed ?? null,
      waterfall: miss.waterfall ?? fwd.waterfall ?? null, missSkipped: miss.skipped ?? {},
      indexSeconds: time ? toolSeconds(time) : null, peakMB: time ? Math.round(time[1] / 1024) : null });
  }
  const adapterHashes = [...new Set(rows.flatMap((r) => Object.values<any>(r.adapters)))];
  result.subjects[subj] = { rows, adapterHashes, adapterSha256: adapterHashes.length === 1 ? adapterHashes[0] : null };
}
// SPEC §8: subjects are averaged over the same repositories. A repo with no run for some subject (never
// attempted, or an oracle failure) is left out for every subject and listed; canonical tables refuse it.
if (strict && result.missingRuns.length) { console.error(`${evidence} tables need every run; missing: ${result.missingRuns.join(', ')}`); process.exit(2); }
// SPEC §8, §10: a canonical table is cut from a run of every canonical subject, whichever it shows, and the
// subjects it does not show are held to what the shown ones are: a run on every repo (both outputs readable)
// scored under this spec major (SPEC §12), so a table cut for one tool never stands on another's stale run.
const unshownSpecs = [];
if (canonical) {
  const unshown = CANONICAL_SUBJECTS.filter((s) => !(s in SUBJECTS));
  const absent = unshown.flatMap((s) => repos.filter((r) => !workDir(r.name, s)).map((r) => missingRun(r.name, s)));
  if (absent.length) { console.error(`canonical tables are cut from a run of every canonical subject (SPEC §10); missing: ${absent.join(', ')}`); process.exit(2); }
  const stale = unshown.flatMap((s) => repos.flatMap((r) => {
    const w = workDir(r.name, s);
    const specs = [readJson(path.join(w, 'out.json')).spec ?? null, readJson(path.join(w, 'out-missing.json')).spec ?? null];
    unshownSpecs.push(...specs);
    return specs.some((y) => !sameMajor(y, SPEC_VERSION)) ? [`${r.name} (${s}: ${[...new Set(specs)].map((y) => y ?? 'unrecorded').join(', ')})`] : [];
  }));
  if (stale.length) { console.error(`canonical tables need ${SPEC_MAJOR} results from every canonical subject, shown or not; got: ${stale.join(', ')}`); process.exit(2); }
}
const notRun = new Set(result.missingRuns.map((m) => m.replace(/ \(.*\)$/, '')));
const averaged = repos.filter((r) => !notRun.has(r.name));
// The noise gate below reads its subjects' runs whatever --subjects picks: their versions count like the tabled runs'.
const gateOnly = noiseFile && !canonical ? NOISE_SUBJECTS.filter((s) => !(s in SUBJECTS)).flatMap((s) => averaged.flatMap((r) => {
  const w = workDir(r.name, s);
  return w ? [{ repo: r.name, subject: s, spec: ['out.json', 'out-missing.json'].map((f) => readJson(path.join(w, f)).spec ?? null) }] : [];
})) : [];
// SPEC §12: results scored under another spec major never mix into these tables' averages silently (another minor's do, and are named: specsRead).
result.otherSpec = Object.entries<any>(result.subjects).flatMap(([s, v]) => v.rows.filter((x) => x.spec.some((y) => !sameMajor(y, SPEC_VERSION))).map((x) => `${x.repo} (${s}: ${[...new Set(x.spec)].map((y) => y ?? 'unrecorded').join(', ')})`));
result.otherSpec.push(...gateOnly.filter((x) => x.spec.some((y) => !sameMajor(y, SPEC_VERSION))).map((x) => `${x.repo} (${x.subject}, noise gate only: ${[...new Set(x.spec)].map((y) => y ?? 'unrecorded').join(', ')})`));
// SPEC §12 (v8.8): the versions the oracle results read were recorded under, those of a canonical run's unshown subjects
// and of the runs only the noise gate reads too.
const specOrder = (v) => (String(v).match(/\d+/g) ?? ['1e9']).map(Number); // `unrecorded` last
result.specsRead = [...new Set([...Object.values<any>(result.subjects).flatMap((v) => v.rows.flatMap((x) => x.spec)), ...unshownSpecs, ...gateOnly.flatMap((x) => x.spec)].map((y) => y ?? 'unrecorded'))]
  .sort((a, b) => { const [x, y] = [specOrder(a), specOrder(b)]; return x[0] - y[0] || (x[1] ?? 0) - (y[1] ?? 0); });
if (strict && result.otherSpec.length) { console.error(`${evidence} tables need ${SPEC_MAJOR} results; got: ${result.otherSpec.join(', ')}`); process.exit(2); }
result.averagedRepos = averaged.map((r) => r.name);
// SPEC §9: a language whose oracle is too noisy to score against is diagnostic. Its repos are shown
// per repo but left out of the T2 averages. The labelled sample's strata are weighted by their share of
// this run's sites where SCIP answers (labels/score.ts noiseGate). The strata are counted as the sample
// drew them, over codegraph's and code-graph-rag's per-site results (names.ts NOISE_SUBJECTS) whatever
// --subjects picks and however many subjects are canonical. Where one
// of them failed on a repo, that repo's strata come from the other alone (a failed run's misses would
// all be scip-only); one subject's strata only approximate the sampled ones (sites shift between
// strata, mostly toward agree). A repo where both failed adds no sites. A language with no counted
// repo is not gated only when every tabled subject failed on all its repos (in a canonical table, every
// canonical subject, shown or not, so tables cut from one run agree): their recall there is 0
// and their precision undefined whatever the oracle says, and SPEC §8 keeps them in the averages.
// Otherwise it is diagnostic, since a subject that ran would be scored against an ungated oracle.
// Without --noise nothing is excluded.
const population: Record<string, Record<string, StratumCount>> = {};
result.noisePopulationRepos = []; result.noiseOneSubject = []; result.noiseUncounted = [];
if (noiseFile) {
  for (const r of averaged) {
    const outputs = []; const failedSubj = [];
    for (const s of NOISE_SUBJECTS) {
      const w = workDir(r.name, s);
      // A run that never happened is a configuration gap, not a result (canonical tables refuse it earlier).
      if (!w) { console.error(`the noise gate counts strata over ${NOISE_SUBJECTS.join(' and ')} (the sample's subjects); ${r.name} has no ${s} run${halfFinished(r.name, s) ? ` (${halfFinished(r.name, s)})` : ''}`); process.exit(2); }
      const o = { w, fwd: readJson(path.join(w, 'out.json')), miss: readJson(path.join(w, 'out-missing.json')) };
      if (o.fwd.subjectFailed || o.miss.subjectFailed) failedSubj.push(s); else outputs.push(o);
    }
    if (!outputs.length) { result.noiseUncounted.push(`${r.name} (both subjects failed)`); continue; }
    // Missing per-site records are a run configuration error (redacted, or not ORACLE_ALLSITES), never a result.
    const bare = outputs.find((o) => !Array.isArray(o.fwd.sites) || !Array.isArray(o.miss.sites));
    if (bare) { console.error(`the noise gate needs per-site records in out.json and out-missing.json (oracle run with ORACLE_ALLSITES=1, not redacted): ${bare.w} lacks them`); process.exit(2); }
    result.noisePopulationRepos.push(r.name);
    if (failedSubj.length) result.noiseOneSubject.push(`${r.name} (${failedSubj.join(', ')} failed)`);
    const pop = (population[r.language] ??= {});
    for (const [k, c] of Object.entries(stratumCounts(outputs))) { pop[k] ??= { sites: 0, scipSites: 0 }; pop[k].sites += c.sites; pop[k].scipSites += c.scipSites; }
  }
}
const noiseTable = noiseFile ? readJson(noiseFile).table : null;
// Why a gate is diagnostic, in the tables' words (md note and JSON `reason`, set on diagnostic gates only).
const gateReason = (g) => (!g.labelled ? 'no labelled sample' : g.unmeasured.length
  ? `unmeasured: ${g.unmeasured.map((s) => `${s} carries ${pct(g.strata[s].weight)} of the weight with ${g.strata[s].answered} labelled answers`).join('; ')}`
  : g.estimate == null ? 'no run sites where SCIP answers'
    : `SCIP right where it answers, stratum-weighted ${pct(g.estimate)}, 95% lower bound ${pct(g.lower)}`);
// A tabled language with no counted repo: not gated only if every tabled subject (every canonical subject, in a
// canonical table) failed on all its repos.
const gateSubjects = canonical ? CANONICAL_SUBJECTS : Object.keys(SUBJECTS);
const failedOn = (s, repo) => {
  const row = result.subjects[s]?.rows.find((x) => x.repo === repo);
  if (row) return Boolean(row.failed);
  const w = workDir(repo, s); // an unshown canonical subject's run: present, checked above
  return Boolean(readJson(path.join(w, 'out.json')).subjectFailed ?? readJson(path.join(w, 'out-missing.json')).subjectFailed);
};
const allFailed = (lang) => gateSubjects.every((s) => averaged.filter((r) => r.language === lang).every((r) => failedOn(s, r.name)));
const uncountedLangs = noiseFile ? [...new Set(averaged.map((r) => r.language))].filter((l) => !population[l]) : [];
result.noiseNotGated = uncountedLangs.filter(allFailed).map((language) => ({ language, reason: `every ${canonical ? 'canonical' : 'tabled'} subject failed on every repo` }));
const gates = noiseTable ? Object.fromEntries([...Object.keys(population), ...uncountedLangs.filter((l) => !allFailed(l))].map((l) => {
  const g = noiseGate(noiseTable[l], population[l] ?? {});
  const reason = !population[l] ? `codegraph and code-graph-rag failed on every repo, and another ${canonical ? 'canonical' : 'tabled'} subject ran` : gateReason(g);
  return [l, { ...g, ...(g.diagnostic ? { reason } : {}) }];
})) : {};
const diagnostic = new Map(Object.entries(gates).filter(([, g]) => g.diagnostic));
if (subjectsOpt === null && notRun.size) {
  const short = Object.keys(SUBJECTS).filter((s) => repos.some((r) => !workDir(r.name, s)));
  console.error(`tables: ${short.join(', ')} ran on fewer repos; every subject's averages cover only ${result.averagedRepos.join(', ') || 'none'} (SPEC §8). Pass --subjects to choose.`);
}
// SPEC §3, §8: a subject without site lines has no call-site score: its call-site cells are not applicable,
// which is neither "not run" nor a failure (a failed run of it is recall 0 on the function-pair track only).
const NO_SITES = 'records no site lines (SPEC §3)';
// One metric's averages over the rows given (SPEC §9): macro and micro, each with its repo-cluster bootstrap interval.
// A repo whose denominator is zero for the metric is left out of its averages and listed.
const average = (rows, pick, draw = rng) => {
  const xs = rows.map(pick).filter(Boolean);
  const zero = rows.filter((x) => { const p = pick(x); return p && !p[1]; }).map((x) => x.repo);
  return { n: xs.filter((p) => p[1]).length, micro: micro(xs), microCI: bootstrap(xs, micro, 2000, draw), macro: macro(xs), macroCI: bootstrap(xs, macro, 2000, draw), zeroDenominator: zero };
};
// The per-language averages (#151) draw their resamples from a stream of their own per cell, seeded from --seed, the metric,
// the subject and the language: the averages above keep the shared stream they always drew from, and a cell reads the same
// in every table cut from one run, whichever other subjects it shows.
const cellDraw = (name, s, lang) => prng(createHash('sha256').update(`${seed}\0${name}\0${s}\0${lang}`).digest().readUInt32LE(0));
const byLanguage: Record<string, Record<string, Record<string, any>>> = {}; // subject -> metric -> language -> averages
for (const [s, v] of Object.entries<any>(result.subjects)) {
  v.callSite = !(SITE_LINES[s] === false || (v.rows.length && v.rows.every((x) => x.siteLines === false)));
  const agg: Record<string, any> = {};
  byLanguage[s] = {};
  for (const [name, pick] of ([['precision strict', (x) => x.fwd.strict], ['precision tolerant', (x) => x.fwd.tolerant], ['recall strict', (x) => x.miss.strict], ['recall tolerant', (x) => x.miss.tolerant],
    ['pair precision', (x) => x.pairs?.precision], ['pair recall', (x) => x.pairs?.recall]] as [string, (x: any) => any][])) {
    const callSite = !name.startsWith('pair');
    const rows = v.rows.filter((x) => !diagnostic.has(x.language) && !notRun.has(x.repo) && !(callSite && x.siteLines === false));
    agg[name] = { ...average(rows, pick), ...(callSite && !v.callSite ? { notApplicable: NO_SITES } : {}) };
    // the same rows, one language at a time
    byLanguage[s][name] = Object.fromEntries([...new Set(rows.map((x) => x.language))].map((l) => [l, average(rows.filter((x) => x.language === l), pick, cellDraw(name, s, l))]));
  }
  v.agg = agg;
  v.failed = v.rows.filter((x) => x.failed).map((x) => `${x.repo} (${x.failed})`);
  // Results from before the function-pair track (SPEC §3) carry no pairs; the track's averages leave them out.
  v.noPairs = v.rows.filter((x) => !x.pairs).map((x) => x.repo);
  v.noSiteLines = v.rows.filter((x) => x.siteLines === false).map((x) => x.repo);
}
// SPEC §7, §9 (v8.6, #257): beside headline precision, the share of in-scope asserted edges the oracle judged, and the
// bounds of strict agreement if every unjudgeable edge disagreed (worst) or agreed (best) with it. Over the rows and the
// repos where headline precision has a rate, so it lies between the bounds; a repo with unjudgeable edges but no judged
// one is listed. Outside `agg` and with no interval: reported only, and no draw moves an existing interval.
for (const v of Object.values<any>(result.subjects)) {
  if (!v.callSite) { v.judged = { notApplicable: NO_SITES }; continue; }
  const rows = v.rows.filter((x) => !diagnostic.has(x.language) && !notRun.has(x.repo) && x.siteLines !== false);
  const rated = rows.filter((x) => x.fwd.strict[1]);
  const both = (k) => { const xs = rated.map((x) => x.fwd[k]); return { macro: macro(xs), micro: micro(xs) }; };
  v.judged = { n: rated.length, share: both('judgedShare'), worst: both('worst'), best: both('best'),
    noJudged: rows.filter((x) => !x.fwd.strict[1] && x.fwd.judgedShare[1]).map((x) => x.repo) };
}
result.repos = repos.map((r) => r.name);
result.diagnostic = Object.fromEntries(diagnostic);
result.noiseGate = noiseTable ? gates : null;
// Reported per language (#151, SPEC §8, §9 v8.1): each track's strict precision and recall per language, over the rows the
// averages above use, so failures, not-run repos, zero denominators, diagnostic languages and n/a follow the same rules and
// no average above moves. A language whose repos were all left out is `not run`; a diagnostic one is left out as above;
// a call-site cell of a subject without site lines there is n/a (null, never 0). `noInterval` says why a cell has none.
const LANGUAGE_TRACKS = { callSite: { precision: 'precision strict', recall: 'recall strict' }, functionPair: { precision: 'pair precision', recall: 'pair recall' } };
// The bootstrap resamples every repo with a result, a zero denominator's too (bootstrap() needs two), so a language with one
// repo that has a rate can still get a degenerate interval [x-x]; an interval over one repository with a rate means nothing, so it has none.
const languageCell = (a) => {
  if (!a) return null;
  const noInterval = a.n === 1 ? 'one repository with a rate' : a.n > 1 && Number.isNaN(a.macroCI[0]) ? 'under half the resamples have a rate' : null;
  return { ...a, ...(a.n < 2 ? { microCI: [NaN, NaN], macroCI: [NaN, NaN] } : {}), ...(noInterval ? { noInterval } : {}) };
};
result.perLanguage = Object.fromEntries(Object.entries(LANGUAGE_TRACKS).map(([track, metrics]) => [track, Object.fromEntries([...new Set(repos.map((r) => r.language))].map((l) => {
  const scored = averaged.filter((r) => r.language === l).map((r) => r.name);
  const notRunHere = repos.filter((r) => r.language === l && notRun.has(r.name)).map((r) => r.name);
  const status = !scored.length ? 'not run' : diagnostic.has(l) ? 'diagnostic' : 'scored';
  const subjects = Object.fromEntries(Object.entries<any>(result.subjects).map(([s, v]) => {
    if (status !== 'scored') return [s, { precision: null, recall: null }];
    // the rows the cell averages: on the call-site track, those with site lines (the filter the averages use)
    const here = v.rows.filter((x) => x.language === l && !notRun.has(x.repo) && !(track === 'callSite' && x.siteLines === false));
    const failed = here.filter((x) => x.failed).map((x) => x.repo);
    // no call-site row here: the subject records no site lines on any of the language's repos
    const na = track === 'callSite' && (!v.callSite || !byLanguage[s][metrics.precision][l]);
    if (na) return [s, { precision: null, recall: null, notApplicable: NO_SITES, failed }];
    // results recorded before the function-pair track carry no pairs (SPEC §3): named, and a cell with no other repo is null
    const noPairs = track === 'functionPair' ? here.filter((x) => !x.pairs).map((x) => x.repo) : [];
    if (noPairs.length && noPairs.length === here.length) return [s, { precision: null, recall: null, noPairs, failed }];
    return [s, { precision: languageCell(byLanguage[s][metrics.precision][l]), recall: languageCell(byLanguage[s][metrics.recall][l]), failed, ...(noPairs.length ? { noPairs } : {}) }];
  }));
  return [l, { status, repos: scored, notRun: notRunHere, ...(status === 'diagnostic' ? { reason: diagnostic.get(l).reason } : {}), subjects }];
}))]));

// SPEC §9 (v8.4, #223): the paired difference between two subjects for each T2 headline metric. Per-tool intervals draw
// different repos for each subject, so their overlap says little about a gap; here one resample of repos serves both.
// The rows are the ones each subject's own average uses. Each pair and metric draws from a stream of its own, seeded
// from --seed, the metric and the pair, so no existing number moves and adding a subject changes no other pair's draws
// (a subject with a repo it did not run still removes that repo from every average, SPEC §8, and so from the pair).
// Reported only: never a rank, and nothing else is computed from it.
const PAIRED = { 'precision strict': (x) => x.fwd.strict, 'recall strict': (x) => x.miss.strict, 'pair precision': (x) => x.pairs?.precision, 'pair recall': (x) => x.pairs?.recall };
const PAIRED_MIN_INTERVAL = 5; const PAIRED_MIN_DROP = 3;
const pairDraw = (metric, a, b) => prng(createHash('sha256').update(`${seed}\0paired\0${metric}\0${a}\0${b}`).digest().readUInt32LE(0));
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
// Rates are exact fractions, so a mean that is 0 exactly can come out of floating point as ±1e-17: snapped to 0, it
// reads as zero for the drop-one test and prints without a sign.
const snap = (x: number) => (Math.abs(x) < 1e-12 ? 0 : x);
const scoredRows = (v, metric) => v.rows.filter((x) => !diagnostic.has(x.language) && !notRun.has(x.repo) && !(!metric.startsWith('pair') && x.siteLines === false));
const pairedDifference = (a, b, metric) => {
  const pick = PAIRED[metric]; const va = result.subjects[a]; const vb = result.subjects[b];
  if (!metric.startsWith('pair')) {
    const without = [a, b].find((s) => !result.subjects[s].callSite);
    if (without) return { a, b, n: 0, repos: [], diff: NaN, ci: [NaN, NaN], dropOne: [NaN, NaN], crossesZero: null, notApplicable: `${without} ${NO_SITES}`,
      ...(metric === 'precision strict' ? { sensitivity: null } : {}) };
  }
  const rateB = new Map(scoredRows(vb, metric).map((x) => [x.repo, ratio(pick(x) ?? [0, 0])]));
  const both = scoredRows(va, metric).map((x) => [x.repo, ratio(pick(x) ?? [0, 0]), rateB.get(x.repo)] as [string, number, number])
    .filter(([, ra, rb]) => !Number.isNaN(ra) && rb !== undefined && !Number.isNaN(rb));
  const d = both.map(([, ra, rb]) => ra - rb); const n = d.length;
  const diff = n ? snap(mean(d)) : NaN;
  const ci = n >= PAIRED_MIN_INTERVAL ? bootstrap(d, mean, 2000, pairDraw(metric, a, b)).map(snap) : [NaN, NaN];
  const drops = n >= PAIRED_MIN_DROP ? d.map((_, i) => snap(mean(d.filter((__, j) => j !== i)))) : [];
  const dropOne = drops.length ? [Math.min(...drops), Math.max(...drops)] : [NaN, NaN];
  return { a, b, n, repos: both.map(([r]) => r), diff, ci, dropOne, crossesZero: drops.length ? dropOne[0] <= 0 && dropOne[1] >= 0 : null,
    ...(n && n < PAIRED_MIN_INTERVAL ? { noInterval: `under ${PAIRED_MIN_INTERVAL} repositories` } : {}),
    ...(metric === 'precision strict' ? { sensitivity: n ? sensitivity(a, b, both.map(([r]) => r), diff) : null } : {}) };
};
// SPEC §9 (v8.6, #257): how far a call-site precision difference rests on unjudgeable edges, over the pair's repos. With
// qA and qB the rates at which each subject's unjudgeable edges agree with the oracle (one rate for all its repos), the
// difference is D(qA, qB) = L_A − L_B + s_A·qA − s_B·qB, L the mean worst-case rate and s the mean unjudgeable share;
// its range is [L_A − H_B, H_A − L_B]. When the range holds zero, the one-arm slice: the rate q below which the leading
// subject's unjudgeable edges turn the sign, the other's at its judged rate (that keeps its headline). Reported only.
function sensitivity(a: string, b: string, repoList: string[], diff: number) {
  const coef = (s: string) => {
    const f = new Map<string, any>(scoredRows(result.subjects[s], 'precision strict').map((x) => [x.repo, x.fwd]));
    const xs = repoList.map((r) => f.get(r));
    return { L: mean(xs.map((x) => x.worst[0] / x.worst[1])), s: mean(xs.map((x) => x.unjudgeable / x.worst[1])), p: mean(xs.map((x) => x.strict[0] / x.strict[1])) };
  };
  const A = coef(a); const B = coef(b);
  const range = [snap(A.L - (B.L + B.s)), snap(A.L + A.s - B.L)];
  const line = { L_A: A.L, s_A: A.s, L_B: B.L, s_B: B.s };
  if (diff === 0) return { range, line, state: 'tie', lead: null, q: null, qOther: null };
  const lead = diff > 0 ? a : b;
  // The sign holds when the range does not cross zero; a range that reaches zero only at its end at worst ties (#267 G1).
  if (diff > 0 ? range[0] >= 0 : range[1] <= 0) return { range, line, state: 'holds', lead, q: null, qOther: null };
  const [X, Y] = diff > 0 ? [A, B] : [B, A];
  // The range crosses zero. Two one-arm slices, each with the other subject at its judged rate (its headline): q, the rate
  // below which the leader's unjudgeable edges turn the sign, and qOther, the rate above which the trailing subject's do.
  // Each is a condition within its slice, not the only way the sign can turn (#267 G2). A threshold at or past
  // the end of [0, 1] turns nothing (at exactly 0 or 1 the difference only ties); both are snapped so float noise cannot
  // decide that (#267 review F3, F4, F5). q < 1 always: each repo's best-case rate is at least its judged rate.
  const q = X.s ? snap((Y.p - X.L) / X.s) : 0;
  const qOther = Y.s ? 1 - snap(1 - (X.p - Y.L) / Y.s) : 1;
  return { range, line, state: 'slice', lead, q: q > 0 ? q : null, qOther: qOther < 1 ? qOther : null };
}
// SPEC §9 (v9.4, #108): each headline rate over non-test code and over test code (lib/test-path.ts), over the rows the
// headline uses. A track is split only when every one of those rows can be: a split over fewer repositories would not stand
// beside the headline. Reported only; each cell draws from a stream of its own, so no other number moves.
const SLICE_TRACKS = { callSite: { precision: 'precision strict', recall: 'recall strict' }, functionPair: { precision: 'pair precision', recall: 'pair recall' } };
const pickSlice = (metric: string, slice: string) => (x) => x.slices[metric.startsWith('pair') ? 'functionPair' : 'callSite'][slice]?.[metric.includes('precision') ? 'precision' : 'recall'];
for (const [s, v] of Object.entries<any>(result.subjects)) {
  v.slices = Object.fromEntries(Object.entries(SLICE_TRACKS).map(([track, metrics]) => {
    if (track === 'callSite' && !v.callSite) return [track, { notApplicable: NO_SITES }];
    // a result with no function pairs at all is in no pair average, so it does not stop the split of the others
    const all = scoredRows(v, metrics.recall); const rows = track === 'functionPair' && all.some((x) => x.pairs) ? all.filter((x) => x.pairs) : all;
    const without = rows.filter((x) => x.slices[track].notRecorded);
    if (without.length) return [track, { notRecorded: without.map((x) => ({ repo: x.repo, reason: x.slices[track].notRecorded })) }];
    return [track, Object.fromEntries(SLICES.map((slice) => [slice, Object.fromEntries(Object.entries(metrics).map(([k, metric]) =>
      [k, languageCell(average(rows, pickSlice(metric, slice), cellDraw(`${metric}\0${slice}`, s, '')))]))]))];
  }));
}
// SPEC §9 (v9.4, #108): the paired difference over the repositories where neither subject failed, on all code and on each
// part. The difference above counts a failed subject's recall as 0 (SPEC §8), so it mixes how often a subject fails with what
// it finds where it runs; both stand, with each subject's failures. On all code the draws are the ones above, so where
// neither subject failed the two are the same. `diffs` holds the per-repo differences, in the order of `repos`.
const bothRan = (a: string, b: string, metric: string, slice: string | null) => {
  const pick = slice ? pickSlice(metric, slice) : PAIRED[metric]; const track = metric.startsWith('pair') ? 'functionPair' : 'callSite';
  const na = track === 'callSite' && [a, b].find((s) => !result.subjects[s].callSite);
  if (na) return { a, b, n: 0, repos: [], diffs: [], diff: NaN, ci: [NaN, NaN], notApplicable: `${na} ${NO_SITES}` };
  const absent = slice ? [a, b].filter((s) => result.subjects[s].slices[track].notRecorded) : [];
  if (absent.length) return { a, b, n: 0, repos: [], diffs: [], diff: NaN, ci: [NaN, NaN], notRecorded: absent };
  const ran = (s: string) => new Map<string, number>(scoredRows(result.subjects[s], metric).filter((x) => !x.failed).map((x) => [x.repo, ratio(pick(x) ?? [0, 0])]));
  const rb = ran(b); const both = [...ran(a)].filter(([r, x]) => !Number.isNaN(x) && rb.has(r) && !Number.isNaN(rb.get(r)));
  const d = both.map(([r, x]) => x - (rb.get(r) as number)); const n = d.length;
  return { a, b, n, repos: both.map(([r]) => r), diffs: d, diff: n ? snap(mean(d)) : NaN,
    ci: n >= PAIRED_MIN_INTERVAL ? bootstrap(d, mean, 2000, pairDraw(slice ? `${metric}\0${slice}` : metric, a, b)).map(snap) : [NaN, NaN],
    ...(n && n < PAIRED_MIN_INTERVAL ? { noInterval: `under ${PAIRED_MIN_INTERVAL} repositories` } : {}) };
};
const pairOrder = Object.keys(result.subjects).sort((x, y) => SUBJECT_NAMES.indexOf(x) - SUBJECT_NAMES.indexOf(y));
result.pairedDifferences = Object.fromEntries(Object.keys(PAIRED).map((metric) => [metric,
  pairOrder.flatMap((a, i) => pairOrder.slice(i + 1).map((b) => pairedDifference(a, b, metric)))]));
result.bothRan = Object.fromEntries(Object.keys(PAIRED).map((metric) => [metric, Object.fromEntries([['all', null], ...SLICES.map((s) => [s, s])].map(([name, slice]) => [name,
  pairOrder.flatMap((a, i) => pairOrder.slice(i + 1).map((b) => bothRan(a, b, metric, slice)))]))]));
const slicesMd = (() => {
  const cell = (a) => `${pct(a.macro)}${ci(a.macroCI)} n=${a.n}${a.noInterval ? ` (${a.noInterval}: no interval)` : ''}`;
  const notRecorded = (list) => `not split: ${[...new Set(list.map((x) => x.reason))].map((r) => `${r} (${list.filter((x) => x.reason === r).map((x) => x.repo).join(', ')})`).join('; ')}`;
  const rates = (track, title, [p, r]) => ['', `### ${title}`, '', `| subject | ${p}, non-test | ${p}, test | ${r}, non-test | ${r}, test |`, '|---|---|---|---|---|',
    ...Object.entries<any>(result.subjects).map(([s, v]) => { const x = v.slices[track];
      if (x.notApplicable) return `| ${s} | n/a: ${x.notApplicable} | n/a | n/a | n/a |`;
      if (x.notRecorded) return `| ${s} | ${notRecorded(x.notRecorded)} | - | - | - |`;
      return `| ${s} | ${cell(x.nonTest.precision)} | ${cell(x.test.precision)} | ${cell(x.nonTest.recall)} | ${cell(x.test.recall)} |`; })];
  const both = (x, f, without = '-') => (x.notRecorded ? without : `${f(x.nonTest)} / ${f(x.test)}`);
  const units = (x) => both(x, (y) => y.recall[1], `not split: ${x.notRecorded}`);
  const perRepo = ['', '### Per repo: non-test / test', '', '| subject | repo | SCIP call sites | precision strict | recall strict | oracle pairs | pair precision | pair recall |', '|---|---|---|---|---|---|---|---|',
    ...Object.entries<any>(result.subjects).flatMap(([s, v]) => v.rows.map((x) => { const c = x.slices.callSite; const p = x.slices.functionPair; const na = x.siteLines === false;
      return `| ${s} | ${x.repo}${x.failed ? ' (FAILED: scored as misses)' : ''}${diagnostic.has(x.language) ? ' (diagnostic)' : ''} | ${units(c)} | ${na ? 'n/a' : both(c, (y) => pct(ratio(y.precision)))} | ${na ? 'n/a' : both(c, (y) => pct(ratio(y.recall)))} | ${units(p)} | ${both(p, (y) => pct(ratio(y.precision)))} | ${both(p, (y) => pct(ratio(y.recall)))} |`; }))];
  const pts = (x) => `${x < 0 ? '−' : '+'}${Math.abs(100 * x).toFixed(1)}`;
  const gap = (d) => {
    if (d.notApplicable) return 'n/a'; if (d.notRecorded) return `not split for ${d.notRecorded.join(', ')}`; if (!d.n) return '- (no repo where both ran and have a rate)';
    if (Number.isNaN(d.ci[0])) return `${pts(d.diff)} pts (n=${d.n}: no interval, ${d.noInterval ?? 'under half the resamples have a rate'})`;
    return `${pts(d.diff)} pts [${pts(d.ci[0])}, ${pts(d.ci[1])}] n=${d.n}${d.ci[0] <= 0 && d.ci[1] >= 0 ? ' (reaches zero: does not show which is ahead)' : ''}`;
  };
  const failures = (s, metric) => { if (!metric.startsWith('pair') && !result.subjects[s].callSite) return 'n/a'; const rows = scoredRows(result.subjects[s], metric); return `${rows.filter((x) => x.failed).length} of ${rows.length}`; };
  const gaps = (title, [p, r]) => ['', `### ${title}`, '', `| subjects (A − B) | failed runs, A and B | ${p} | ${r} | ${p}, non-test | ${r}, non-test | ${p}, test | ${r}, test |`, '|---|---|---|---|---|---|---|---|',
    ...result.bothRan[p].all.map((d, i) => `| ${d.a} − ${d.b} | ${failures(d.a, r)}, ${failures(d.b, r)} | ${gap(d)} | ${gap(result.bothRan[r].all[i])} | ${gap(result.bothRan[p].nonTest[i])} | ${gap(result.bothRan[r].nonTest[i])} | ${gap(result.bothRan[p].test[i])} | ${gap(result.bothRan[r].test[i])} |`)];
  const empty = Object.entries<any>(result.subjects).flatMap(([s, v]) => Object.entries(SLICE_TRACKS).flatMap(([track, metrics]) => SLICES.flatMap((slice) => Object.entries(metrics)
    .map(([k, metric]) => [metric, v.slices[track][slice]?.[k].zeroDenominator ?? []] as [string, string[]]).filter(([, z]) => z.length).map(([metric, z]) => `${s} ${metric}, ${slice === 'test' ? 'test' : 'non-test'}: ${z.join(', ')}`))));
  return ['', '## T2 on test and non-test code',
    '', `Reported only (SPEC §9, v9.4); the averages above are over all code and do not change. A file is test code by its path: a directory named \`test\` or \`tests\`, or a file named \`*_test.go\`, \`test_*.py\`, \`*_test.py\` or \`conftest.py\`. A call counts by its own file, a function pair by its caller's (non-test if any of the caller's files is). Macro averages over the repos the averages above use, a repo with nothing in a part left out of that part; 95% repo-cluster bootstrap, seed ${seed}. A track is split only if every one of those repos' results records what the split needs.`,
    ...rates('callSite', 'Call-site track, by code', ['precision strict', 'recall strict']), ...rates('functionPair', 'Function-pair track, by code', ['pair precision', 'pair recall']),
    ...(empty.length ? ['', `Nothing to score in a part, so left out of its average: ${empty.join('; ')}.`] : []), ...perRepo,
    ...(pairOrder.length < 2 ? [] : ['', '## T2 differences where both subjects ran', '', `Reported only, never a ranking (SPEC §9, v9.4): the paired difference over the repos where neither subject failed, so it says what each finds where it runs. The paired differences above count a failed run's recall as 0 (SPEC §8); read both, with the failed runs beside them. Interval: 95%, resampling the same repos for both subjects, from ${PAIRED_MIN_INTERVAL} repos. The differences per repo are in the JSON (\`bothRan\`).`,
      ...gaps('Call-site track, both ran', ['precision strict', 'recall strict']), ...gaps('Function-pair track, both ran', ['pair precision', 'pair recall'])])];
})();
const pairedMd = (() => {
  const pts = (x) => `${x < 0 ? '−' : '+'}${Math.abs(100 * x).toFixed(1)}`;
  const cell = (d) => {
    if (d.notApplicable) return `n/a: ${d.notApplicable}`;
    if (!d.n) return '- (no repo where both have a rate)';
    const interval = Number.isNaN(d.ci[0]) ? ` (n=${d.n}: no interval ${d.noInterval ?? 'under half the resamples have a rate'})` : ` [${pts(d.ci[0])}, ${pts(d.ci[1])}] n=${d.n}`;
    const drop = Number.isNaN(d.dropOne[0]) ? '' : `; drop-one ${pts(d.dropOne[0])} to ${pts(d.dropOne[1])}${d.crossesZero ? ' (reaches or crosses zero)' : ''}`;
    return `${pts(d.diff)} pts${interval}${drop}`;
  };
  const bounds = (d) => {
    const x = d.sensitivity;
    if (!x) return d.notApplicable ? `n/a: ${d.notApplicable}` : '-';
    const range = `range ${pts(x.range[0])} to ${pts(x.range[1])} pts`;
    const other = x.lead === d.a ? d.b : d.a;
    if (x.state === 'tie') return `${range}; no difference`;
    if (x.state === 'holds') return `${range}: the sign holds in every case${x.range.includes(0) ? ', at worst a tie' : ''}`;
    // Each sentence is a condition within its slice, never a claim about every way the sign can turn (#267 G2).
    const arms = [...(x.q !== null ? [`with ${other}'s at its judged rate, the sign turns if ${x.lead}'s unjudgeable edges agree under ${(100 * x.q).toFixed(1)}%`] : []),
      ...(x.qOther !== null ? [`with ${x.lead}'s at its judged rate, the sign turns if ${other}'s unjudgeable edges agree over ${(100 * x.qOther).toFixed(1)}%`] : [])];
    return arms.length ? `${range}; ${arms.join('; ')}` : `${range}; with either subject's at its judged rate, the other's alone cannot turn the sign; both together can`;
  };
  const table = (title, [p, r], withBounds = false) => ['', `### ${title}`, '', `| subjects (A − B) | ${p} | ${r} |${withBounds ? ` ${p} under the bounds |` : ''}`, `|---|---|---|${withBounds ? '---|' : ''}`,
    ...result.pairedDifferences[p].map((d, i) => `| ${d.a} − ${d.b} | ${cell(d)} | ${cell(result.pairedDifferences[r][i])} |${withBounds ? ` ${bounds(d)} |` : ''}`)];
  if (pairOrder.length < 2) return [];
  return ['', '## T2 differences between subjects (paired)',
    '', `Reported only, never a ranking (SPEC §9): for each pair of subjects, the mean over the averaged repos where both have a rate of the per-repo difference A − B, in percentage points. It can differ from the gap between the two macro averages above where one subject has a zero denominator. Interval: 95%, resampling the same repos for both subjects (2000 resamples, seed ${seed}), from ${PAIRED_MIN_INTERVAL} repos; drop-one: the smallest and largest difference with any one repo left out, from ${PAIRED_MIN_DROP} repos. Over few repos both are optimistic.`,
    ...table('Call-site track', ['precision strict', 'recall strict'], true),
    '', 'Under the bounds (SPEC §9, v8.6): the range of the precision difference if every unjudgeable edge of each subject disagreed or agreed with the oracle; a range that reaches zero only at its end holds the sign (at worst a tie). When the range crosses zero, the rate below which the leading subject\'s unjudgeable edges, or above which the trailing subject\'s, would turn the sign, each with the other subject\'s at its judged rate: a condition within that slice, not the only way the sign can turn (one rate for all of a subject\'s repositories; the full sensitivity line is in the JSON). Strict agreement with the oracle, not correctness; reported only, never a rank.',
    ...table('Function-pair track', ['pair precision', 'pair recall'])];
})();

const md = [`# Benchmark tables v1 — corpus ${result.corpus}, split \`${split}\``, '',
  'Edge tiers lead (decision 2026-11-05); T0 question accuracy is experimental and not shown here. Both T2 tracks (SPEC §3), side by side, never combined.',
  `Scored under ${SPEC_VERSION} ([SPEC.md](SPEC.md)); inputs of another spec major are marked or refused, never mixed in silently, and another minor's of this major are scored as this one's (SPEC §12).`,
  ...(result.specsRead.length ? [`Oracle results read were recorded under: ${result.specsRead.join(', ')}.`] : []),
  `Generated ${new Date().toISOString().slice(0, 10)} by \`bench/tables.ts\`. ${canonical ? 'Canonical: reproduced in the Docker image, by `tools/repro.ts` or by scoring one of its runs again there (labels/UNJUDGED.md §3); the manifests beside it record every input (SPEC §10).' : 'Development run: canonical tables come only from `tools/repro.ts` in the Docker image (SPEC §10); this machine\'s Python environment can resolve the standard library differently.'}`, ''];
md.push(`Subjects: ${Object.keys(SUBJECTS).join(', ')} (${chosenBy}).${strayNote ? ` ${strayNote}.` : ''}`, '');
if (settled) {
  // a reason is what a tool printed about a repository: in a code span it is no markup, link or mention
  const code = (v: unknown) => `\`${String(v).replace(/`/g, "'").replace(/[\s\p{C}\p{Zl}\p{Zp}]+/gu, ' ')}\``;
  const { corpus: c, record, replaced, earlier, problems } = settled as typeof settled & { problems?: string[] };
  const source = record ? ` (\`${record.file}\`, sha256 \`${record.sha256}\`)` : '';
  if (problems) md.push(`**These are not tables of corpus ${path.basename(c.file, '.txt')}:** ${problems.map(code).join('; ')}`, '');
  const what = !replaced ? 'Which rows were replaced is not known.' : replaced.length ? `These took the place of rows whose reference failed, before any tool had started${source}:` : 'No row was replaced.';
  if (c.reserves !== null) md.push(`**Rows (SPEC §8):** \`${c.file}\` registers ${c.reserves} reserve${c.reserves === 1 ? '' : 's'}. ${what}`,
    ...(replaced ?? []).map((r) => `- ${r.row} → ${r.by}: the reference failed on ${[{ name: r.row, reason: r.reason }, ...r.failed].map((f) => `${f.name} (${code(f.reason)})`).join(', then on ')}`), '');
  if (earlier) md.push(`**Held-out runs of this corpus before this one:**${earlier.length ? '' : ' none.'}`,
    ...earlier.map((e) => (e.id === null ? '- a run without a readable record, which counts as one in which a tool had started' : `- ${code(e.id)}, begun ${code(e.started)}: ${e.toolsStarted ? 'a tool had started, or nobody can tell' : 'no tool started'}. Its rows: ${e.repos ? e.repos.map(String).join(', ') : 'not known'}`)), '');
}
// Corpus errata (corpus/errata.json, the machine-readable corpus/ERRATA.md; --errata for another file): each
// entry's rows, matched by repository name and pinned commit, are named here and in the JSON for every tabled
// subject that ran them; the note changes no score and claims nothing about averaging (#124). Read from the repository's corpus/
// directory, not next to --corpus: the reproduction tables a copy of the rows it indexed (corpus.txt, or corpus-<v>.txt for v3 and v4).
{
  const file = errataFile;
  const fail = (why: string) => { console.error(`${file}: ${why}`); process.exit(2); };
  let entries: any[] = [];
  // a file asked for, or the repository's own under --canonical, must exist: a missing one would drop the note silently
  if (!fs.existsSync(file) && (errataGiven || canonical)) fail('not found');
  if (fs.existsSync(file)) {
    let doc: any; try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail(`not JSON (${(e as Error).message})`); }
    if (!doc || !Array.isArray(doc.entries)) fail('needs an entries array');
    doc.entries.forEach((e: any, i: number) => {
      const rowsOk = Array.isArray(e?.rows) && e.rows.length && e.rows.every((r: any) => Array.isArray(r) && r.length === 2 && r.every((x: any) => typeof x === 'string' && x));
      const subjectsOk = e?.subjects === '*' || (Array.isArray(e?.subjects) && e.subjects.length && e.subjects.every((x: any) => SUBJECT_NAMES.includes(x)));
      if (!rowsOk || !subjectsOk || typeof e?.label !== 'string' || !e.label) fail(`entry ${i + 1} needs rows ([[repo, commit], ...]), subjects ("*" or a list of ${SUBJECT_NAMES.join(', ')}) and a label`);
    });
    entries = doc.entries;
    result.errataFile = { file: file === defaultErrata ? path.relative(path.dirname(path.dirname(CORPUS)), file) : file, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
  }
  result.errata = entries.map((e) => {
    const subjects = Object.keys(SUBJECTS).filter((s) => e.subjects === '*' || e.subjects.includes(s));
    // a row this table has, for a subject that ran it (a run left out is named under "Not run", not here)
    const marked = subjects.flatMap((s) => repos.filter((r) => e.rows.some(([n, c]) => n === r.name && c === r.sha) && workDir(r.name, s)).map((r) => [s, r.name]));
    return { rows: marked, label: e.label };
  }).filter((e) => e.rows.length);
  // Per subject, the rows it ran: the note marks rows and claims nothing about averaging, which the usual rules
  // decide (a run missing for one subject, a diagnostic language) and the sections below report.
  const bySubject = (rows: string[][]) => [...new Set(rows.map(([s]) => s))].map((s) => `${s}: ${rows.filter(([x]) => x === s).map(([, r]) => r).join(', ')}`).join('; ');
  if (result.errata.length) md.push(`**Corpus errata (\`${result.errataFile.file}\`${file === defaultErrata ? ', from `corpus/ERRATA.md`' : ''}; they mark rows and change no score):**`,
    ...result.errata.map((e) => `- ${bySubject(e.rows)}: ${e.label}.`), '');
}
md.push('Adapter hashes (from recorded inputs): ' + Object.entries<any>(result.subjects).map(([s, v]) => `${s}: ${v.adapterHashes.length ? v.adapterHashes.map((h) => h ?? 'unknown (legacy)').join(', ') : 'no inputs'}`).join('; '), '');
if (result.missingRuns.length) md.push(`**Not run (left out of every subject's averages):** ${result.missingRuns.join(', ')}`, '');
for (const [s, v] of Object.entries<any>(result.subjects)) if (v.failed.length) md.push(`**${s} failed (scored as misses, SPEC §8):** ${v.failed.join(', ')}`, '');
md.push('## T2 compiler agreement (call-site track)', '', '| subject | precision strict (macro) | precision strict (micro) | precision tolerant (macro) | recall strict (macro) | recall strict (micro) | recall tolerant (macro) |', '|---|---|---|---|---|---|---|');
for (const [s, { agg, callSite }] of Object.entries<any>(result.subjects)) {
  const g = (k, m) => `${pct(agg[k][m])}${ci(agg[k][`${m}CI`])} n=${agg[k].n}`;
  if (!callSite) { md.push(`| ${s} | n/a: ${NO_SITES} | n/a | n/a | n/a | n/a | n/a |`); continue; }
  md.push(`| ${s} | ${g('precision strict', 'macro')} | ${g('precision strict', 'micro')} | ${g('precision tolerant', 'macro')} | ${g('recall strict', 'macro')} | ${g('recall strict', 'micro')} | ${g('recall tolerant', 'macro')} |`);
}
// #151: the per-language tables, one per track, printed after the function-pair track's per-repo table and before the per-repo
// coverage waterfall.
const perLanguageMd = (() => {
  const cell = (a) => (!a ? '-' : `${pct(a.macro)}${ci(a.macroCI)} n=${a.n}${a.noInterval ? ` (${a.noInterval}: no interval)` : ''}`);
  const table = (track, title, [p, r]) => ['', `### ${title}`, '', `| language | subject | repos | ${p} | ${r} |`, '|---|---|---|---|---|',
    ...Object.entries<any>(result.perLanguage[track]).flatMap(([l, x]) => {
      const repoList = `${x.repos.length}${x.repos.length ? `: ${x.repos.join(', ')}` : ''}${x.notRun.length ? ` (not run: ${x.notRun.join(', ')})` : ''}`;
      if (x.status === 'not run') return [`| ${l} | every subject | ${repoList} | not run (SPEC §8) | not run (SPEC §8) |`];
      if (x.status === 'diagnostic') return [`| ${l} (diagnostic) | every subject | ${repoList} | left out: diagnostic (SPEC §9) | left out: diagnostic (SPEC §9) |`];
      return Object.entries<any>(x.subjects).map(([s, c]) => {
        const NO_PAIRS = 'no function-pair results (recorded before the track)';
        // an n/a cell gives the reason itself
        const noLines = track === 'callSite' && !c.notApplicable ? result.subjects[s].noSiteLines.filter((n) => x.repos.includes(n)) : [];
        const repoCell = `${repoList}${c.failed.length ? `; failed (scored as misses, SPEC §8): ${c.failed.join(', ')}` : ''}${c.noPairs && c.precision ? `; ${NO_PAIRS}: ${c.noPairs.join(', ')}` : ''}${noLines.length ? `; left out, no site lines (SPEC §3): ${noLines.join(', ')}` : ''}`;
        if (c.notApplicable) return `| ${l} | ${s} | ${repoCell} | n/a: ${c.notApplicable} | n/a |`;
        return c.noPairs && !c.precision ? `| ${l} | ${s} | ${repoCell} | ${NO_PAIRS} | ${NO_PAIRS} |` : `| ${l} | ${s} | ${repoCell} | ${cell(c.precision)} | ${cell(c.recall)} |`;
      });
    })];
  return ['', '## T2 compiler agreement per language',
    '', `Reported per language, by the rules of the averages above (SPEC §8, §9): each cell is the macro average over the language's repos every subject ran, with a failed run scored, a zero denominator left out, a diagnostic language left out and a subject without site lines n/a on the call-site track; no average above changes. Intervals are the same 95% repo-cluster bootstrap (2000 resamples) within the language, each cell drawing from its own stream seeded from seed ${seed}; a cell over one repository with a rate (n=1) has no interval, over two the interval spans their two rates, and n is the number of repos a cell averages over (a failed run's precision and a zero denominator have no rate). Micro averages are in the JSON (\`perLanguage\`).`,
    ...table('callSite', 'Call-site track', ['precision strict (macro)', 'recall strict (macro)']),
    ...table('functionPair', 'Function-pair track', ['precision (macro)', 'recall (macro)'])];
})();
const diagNote = [...diagnostic].map(([l, d]) => `${l} (${d.reason})`).join(', ');
// SPEC §7, §9 (v8.6, #257): headline precision beside the share of in-scope asserted edges it rests on and its bounds,
// in a table of its own so the headline table above stays as it was.
const judgedMd = ['', '### Call-site precision beside its judged share', '', '| subject | precision strict (macro) | judged share (macro) | bounds (macro) |', '|---|---|---|---|',
  ...Object.entries<any>(result.subjects).map(([s, { agg, judged }]) => (judged.notApplicable ? `| ${s} | n/a: ${judged.notApplicable} | n/a | n/a |`
    : `| ${s} | ${pct(agg['precision strict'].macro)}${ci(agg['precision strict'].macroCI)} n=${agg['precision strict'].n} | ${pct(judged.share.macro)} n=${judged.n}${judged.noJudged.length ? ` (${judged.noJudged.length} with no judged edge, left out)` : ''} | ${Number.isNaN(judged.worst.macro) ? '-' : `${pct(judged.worst.macro)}–${pct(judged.best.macro)}`} |`)),
  '', 'The judged share is judged ÷ (judged + unjudgeable) in-scope asserted call edges, unjudgeable being unaligned edges and edges without a site line; guessed edges and edges out of scope by a rule (`corpus-exclude`, each `skip-*`) are in neither. The bounds are the strict precision if every unjudgeable edge disagreed or agreed with the oracle: agreement with the oracle, not correctness. Both are over the repos where precision has a rate, with no interval, and reported only (SPEC §7, §9).',
  ...Object.entries<any>(result.subjects).filter(([, v]) => v.judged.noJudged?.length).map(([s, v]) => `\n${s} has unjudgeable call edges but no judged one, so no precision and no bounds, on ${v.judged.noJudged.join(', ')}.`)];
const zeroNotes = Object.entries<any>(result.subjects).flatMap(([s, v]) => Object.entries<any>(v.agg).filter(([, a]) => a.zeroDenominator.length).map(([k, a]) => `${s} ${k}: ${a.zeroDenominator.join(', ')}`));
md.push('', `Headline: macro, the mean of per-repo rates, so each repo weighs the same (SPEC §9); micro pools sites. CIs: 95%, repo-cluster bootstrap (2000 resamples, seed ${seed}); n is the number of repos a cell averages over, and CIs over few repos are wide and undercover.`,
  ...(zeroNotes.length ? ['', `Left out for a zero denominator (SPEC §9): ${zeroNotes.join('; ')}.`] : []),
  ...Object.entries<any>(result.subjects).filter(([, v]) => v.noSiteLines.length).map(([s, v]) => `\n${s} records no site lines: its call-site cells are n/a (not applicable, which is neither not run nor failed) for ${v.noSiteLines.join(', ')}; it is scored on the function-pair track (SPEC §3, §8).`),
  ...(result.otherSpec.length ? ['', `**Inputs scored under another spec major (development only):** ${result.otherSpec.join(', ')}.`] : []),
  ...(result.subjects['code-graph-rag'] ? ['', 'The guessed edges of code-graph-rag have varied between runs of one build in earlier releases (0.7.180: identical over three runs on the dev repos only, in the reproduction image, ky 71,595 edges; held-out repos not repeated; 0.7.1: ky 71,498–71,506, requests identical; 0.5.0: ky 72,042–72,050, requests 0–2 guessed edges), which can move a site in or out of the guess-only sites; on 0.5.0 scores moved by about 0.1 point (SPEC §10).'] : []),
  ...(result.subjects['code-review-graph'] ? ['', 'code-review-graph is set up as its core install (pinned lock, no extras) with its optional Jedi enrichment off (the adapter sets `CRG_DISABLE_ENRICHMENT=1`): Jedi re-resolves `receiver.method()` calls on a lowercase receiver other than `self`, `cls` or `super` in non-test Python files. Measured on the dev Python repos (2.4.0, Jedi 0.19.2, #109): call-site recall +0.4 points on requests and +1.0 on click, function-pair recall 59.9% to 60.2% and 45.2% to 46.4%, precision within 0.1 point.'] : []),
  ...(result.noiseNotGated.length ? ['', `Not gated by the oracle-noise rule (SPEC §9), kept in the averages: ${result.noiseNotGated.map((x) => `${x.language} (${x.reason}: recall 0, precision undefined)`).join(', ')}.`] : []),
  ...(diagnostic.size ? ['', `Diagnostic, left out of the averages (SPEC §9: stratum-weighted oracle-noise lower bound under ${pct(DIAGNOSTIC_FLOOR)}, or a stratum with at least ${pct(MIN_STRATUM_WEIGHT)} of the weight and under ${MIN_STRATUM_LABELS} labelled answers): ${diagNote}.`] : noiseFile ? [] : ['', 'No oracle-noise file given: no language is checked for diagnostic status.']),
  ...judgedMd,
  '', '## T2 compiler agreement (function-pair track)', '', '| subject | precision (macro) | precision (micro) | recall (macro) | recall (micro) |', '|---|---|---|---|---|',
  ...Object.entries<any>(result.subjects).map(([s, { agg }]) => { const g = (k, m) => `${pct(agg[k][m])}${ci(agg[k][`${m}CI`])} n=${agg[k].n}`; return `| ${s} | ${g('pair precision', 'macro')} | ${g('pair precision', 'micro')} | ${g('pair recall', 'macro')} | ${g('pair recall', 'micro')} |`; }),
  '', 'A unit is a (caller, callee) pair, counted once however many calls carry it (SPEC §3, §6). The caller is the innermost oracle definition around the call, else the file. Precision counts a subject pair the oracle lacks only where the oracle answers for it: an oracle reference named like the callee lies inside the caller. Pairs where it is silent are unaligned, as on the call-site track. Edges left out form no pair: an endpoint the oracle never indexed (unmapped), an edge recorded at its target\'s own declaration (skipped, `skip-framework-self-site`, or a Go composite literal, `skip-composite-literal`), or a Python property read (skipped, `skip-property-read`; SPEC §3, §5, §7). Guess-only pairs are oracle pairs that only guessed edges map to, caller and callee both; the per-repo table\'s guess-only sites count call sites, so the two differ: several sites can form one pair, and a guessed edge whose caller maps to another definition (or the file) forms another pair.',
  ...Object.entries<any>(result.subjects).filter(([, v]) => v.noPairs.length).map(([s, v]) => `\n${s}: no function-pair results (recorded before the track): ${v.noPairs.join(', ')}.`),
  '', '| subject | repo | oracle pairs | subject pairs | matched | oracle disagrees | oracle silent (unaligned) | skipped | precision | recall | guess-only pairs | decorator pairs found | edges left out: unmapped / skipped | caller ranges (enclosing / braces) | oracle sites at file level |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ...Object.entries<any>(result.subjects).flatMap(([s, { rows }]) => rows.filter((x) => x.pairs).map((x) => { const p = x.pairs; return `| ${s} | ${x.repo}${x.failed ? ' (FAILED: scored as misses)' : ''} | ${p.oracle} | ${p.subject} | ${p.precision[0]} | ${p.disagrees} | ${p.silent} | ${p.skipped} | ${pct(ratio(p.precision))} | ${pct(ratio(p.recall))} | ${p.guessOnly} | ${p.decorators[1] ? `${p.decorators[0]}/${p.decorators[1]}` : '-'} | ${p.unmapped} / ${p.skippedEdges ?? 'unknown (legacy)'} | ${p.callerRanges.enclosing} / ${p.callerRanges.braces} | ${p.atFile} |`; })),
  ...perLanguageMd,
  ...pairedMd,
  ...slicesMd,
  '', '## Per repo, with the coverage waterfall', '',
  '| subject | repo | lang | call edges | skipped (guessed / other) | unaligned | scored | precision strict | missing: SCIP sites | recall strict | guess-only sites | @decl found | decorators found | index s | peak MB |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const [s, { rows }] of Object.entries<any>(result.subjects)) {
  for (const x of rows) {
    const f = x.fwd; const guessed = Object.entries<any>(f.skippedBy).filter(([k]) => k.startsWith('guessed')).reduce((a, [, v]) => a + v, 0);
    const scored = f.strict[1];
    md.push(`| ${s} | ${x.repo}${x.failed ? ' (FAILED: scored as misses)' : ''} | ${x.language}${diagnostic.has(x.language) ? ' (diagnostic)' : ''} | ${scored + f.unaligned + f.skipped} | ${guessed} / ${f.skipped - guessed} | ${f.unaligned} | ${scored} | ${x.siteLines === false ? 'n/a' : pct(ratio(f.strict))} | ${x.miss.total} | ${x.siteLines === false ? 'n/a' : pct(ratio(x.miss.strict))} | ${x.miss.guessOnly} | ${x.miss.decl[1] ? `${x.miss.decl[0]}/${x.miss.decl[1]}` : '-'} | ${x.miss.decorators ? `${x.miss.decorators[0]}/${x.miss.decorators[1]}` : 'unknown (legacy)'} | ${x.indexSeconds ?? '-'} | ${x.peakMB ?? '-'} |`);
  }
}
// SPEC §7 (v11.1, #262): the per-repo strict matches split by §5 verdict, every row and every verdict (zeros shown), so
// what a rule adds to the matches is visible.
md.push('', '## Matched call edges by verdict', '',
  'SPEC §7: the strict matches of each repo, by §5 verdict. `ok-overload-set` and `ok-undefined-class` are matches by a rule. Every row and verdict is shown, zeros included.', '',
  `| subject | repo | matched | ${MATCH_VERDICTS.join(' | ')} |`, `|${'---|'.repeat(3 + MATCH_VERDICTS.length)}`);
for (const [s, { rows }] of Object.entries<any>(result.subjects)) {
  for (const x of rows) md.push(`| ${s} | ${x.repo}${x.failed ? ' (FAILED: scored as misses)' : ''}${diagnostic.has(x.language) ? ' (diagnostic)' : ''} | ${(x.siteLines === false ? [`n/a: ${NO_SITES}`, ...MATCH_VERDICTS.map(() => 'n/a')] : [x.fwd.match, ...MATCH_VERDICTS.map((r) => x.fwd.matchedBy[r])]).join(' | ')} |`);
}
// SPEC §7 (v8.5, #241): the per-repo unaligned call edges split by §5 reason, every row and every reason (zeros
// shown), so a reason that starts firing on a repository is visible. The split sums to the unaligned column above.
md.push('', '## Unaligned call edges by reason', '',
  'SPEC §7: the unaligned call edges in the per-repo table, by the §5 reason the oracle has no answer at the edge\'s site. Every row and reason is shown, zeros included; the reasons sum to the unaligned column.', '',
  `| subject | repo | unaligned | ${UNALIGNED_REASONS.join(' | ')} |`, `|${'---|'.repeat(3 + UNALIGNED_REASONS.length)}`);
for (const [s, { rows }] of Object.entries<any>(result.subjects)) {
  for (const x of rows) md.push(`| ${s} | ${x.repo}${x.failed ? ' (FAILED: scored as misses)' : ''}${diagnostic.has(x.language) ? ' (diagnostic)' : ''} | ${x.fwd.unaligned} | ${UNALIGNED_REASONS.map((r) => x.fwd.unalignedBy[r]).join(' | ')} |`);
}
// SPEC §7 (#247): the per-repo skipped call edges by reason, guessed (by provenance) apart from the other rules, as the
// per-repo "skipped (guessed / other)" cell splits them, so a rule that starts firing on a repository is visible.
// Every row is listed; a reason not listed skipped no edge.
{
  const isGuessed = (k: string) => k.startsWith('guessed');
  // A provenance is the subject's own string: escape '|' and fold line breaks so a key cannot break the row, and sort by
  // code unit, not locale, so the order is the same on every machine.
  const cell = (k: string) => k.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
  const list = (e: [string, number][]) => e.filter(([, v]) => v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${cell(k)} ${v}`).join(', ') || '-';
  md.push('', '## Skipped call edges by reason', '',
    'SPEC §7: the skipped call edges in the per-repo table, by reason: guessed edges by provenance, the others by rule. Every row is shown; a reason not listed skipped no edge, and the two cells sum to the per-repo "guessed / other".', '',
    '| subject | repo | skipped | guessed (by provenance) | other (by rule) |', '|---|---|---|---|---|');
  for (const [s, { rows }] of Object.entries<any>(result.subjects)) {
    for (const x of rows) {
      const e = Object.entries<any>(x.fwd.skippedBy) as [string, number][];
      md.push(`| ${s} | ${x.repo}${x.failed ? ' (FAILED: scored as misses)' : ''}${diagnostic.has(x.language) ? ' (diagnostic)' : ''} | ${x.fwd.skipped} | ${list(e.filter(([k]) => isGuessed(k)))} | ${list(e.filter(([k]) => !isGuessed(k)))} |`);
    }
  }
}
// Reported breakdown only (#109): call-site precision by the resolution tier a subject's snapshot edges record
// (`resolvedBy`), per repo. Changes no average; a subject with no tier on any scored edge adds no row.
{
  const tierRows = Object.entries<any>(result.subjects).flatMap(([s, { rows }]) => rows.filter((x) => x.tiers).flatMap((x) =>
    Object.entries<any>(x.tiers).sort(([a], [b]) => a.localeCompare(b)).map(([tier, c]) => `| ${s} | ${x.repo}${diagnostic.has(x.language) ? ' (diagnostic)' : ''} | ${tier === '-' ? '(none recorded)' : String(tier).replace(/\|/g, '\\|')} | ${c.scored} | ${c.ok} | ${c.wrong} | ${pct(c.scored ? c.ok / c.scored : NaN)} |`)));
  if (tierRows.length) md.push('', '## Call-site precision by resolution tier', '',
    'Reported only, for subjects whose snapshot edges record a tier (`resolvedBy`); no average, score or skipped-edge rule uses it. Scored, ok and precision are strict (SPEC §3-§5), so a repo\'s tiers sum to its scored count above; wrong counts mismatches, and the rest of scored is tolerant matches and noise verdicts. Here ok counts every matching verdict, not only the §5 verdict `ok`.', '',
    '| subject | repo | tier | scored | ok | wrong | precision strict |', '|---|---|---|---|---|---|---|', ...tierRows);
}
// SPEC §7 file steps (files in corpus after exclusions -> supported language -> indexed by the subject
// -> indexed by the oracle), then the missing direction's units: SCIP call sites skipped by rule and scored.
md.push('', '## Coverage waterfall (files, then SCIP call sites)', '',
  '| subject | repo | files in corpus | excluded paths | supported language | indexed by subject | indexed by oracle | call sites skipped (by rule) | call sites scored |', '|---|---|---|---|---|---|---|---|---|');
for (const [s, { rows }] of Object.entries<any>(result.subjects)) {
  for (const x of rows) {
    const w = x.waterfall; const sk = Object.entries<any>(x.missSkipped).map(([k, v]) => `${k} ${v}`).join(', ') || '-';
    md.push(w ? `| ${s} | ${x.repo} | ${w.filesInCorpus} | ${w.excluded} | ${w.supportedLanguage} | ${w.indexedBySubject} | ${w.indexedByOracle} | ${sk} | ${x.miss.total} |`
      : `| ${s} | ${x.repo} | unknown (legacy) | - | - | - | - | ${sk} | ${x.miss.total} |`);
  }
}
if (t1Dir) {
  // Strict and canonical tables never show a partial T1: every tabled subject has both files, the PyCG
  // file was scored under this spec version, and no PyCG snippet ERRORed.
  if (strict) {
    const missingT1 = Object.values<any>(SUBJECTS).flatMap(({ tag }) => [`replay-${tag}.json`, `pycg-${tag}.json`]).filter((f) => !fs.existsSync(path.join(t1Dir, f)));
    if (missingT1.length) { console.error(`${evidence} tables need T1 results; missing: ${missingT1.map((f) => path.join(t1Dir, f)).join(', ')}`); process.exit(2); }
    const pycgs = Object.values<any>(SUBJECTS).map(({ tag }) => [`pycg-${tag}.json`, readJson(path.join(t1Dir, `pycg-${tag}.json`))]);
    const wrongSpec = pycgs.filter(([, d]) => !sameMajor(d.spec, SPEC_VERSION)).map(([f, d]) => `${f} (${d.spec ?? 'unrecorded'})`);
    if (wrongSpec.length) { console.error(`${evidence} tables need T1 PyCG results scored under ${SPEC_MAJOR}; got: ${wrongSpec.join(', ')}`); process.exit(2); }
    const errored = pycgs.filter(([, d]) => (d.results ?? []).some((r) => r.error)).map(([f]) => f);
    if (errored.length) { console.error(`${evidence} tables need T1 PyCG results without ERROR snippets; errors in: ${errored.join(', ')}`); process.exit(2); }
    // The same refusals tools/repro.ts makes: an empty or errored file is no T1 evidence, a filtered PyCG run is partial recall.
    const replays = Object.values<any>(SUBJECTS).map(({ tag }) => [`replay-${tag}.json`, readJson(path.join(t1Dir, `replay-${tag}.json`))]);
    const badReplay = [
      ...replays.filter(([, d]) => !sameMajor(d.spec, SPEC_VERSION)).map(([f, d]) => `${f} (SPEC ${d.spec ?? 'unrecorded'}, need ${SPEC_MAJOR})`),
      ...replays.filter(([, d]) => !Array.isArray(d.results) || !d.results.length).map(([f]) => `${f} (no results)`),
      ...replays.filter(([, d]) => (d.results ?? []).some((r) => r.error || r.verdict === 'ERROR')).map(([f]) => `${f} (ERROR result)`),
      // codegraph's replay runs with --canary (tools/repro.ts), which exits 1 unless every canary is PASS: a replay
      // made without it (canaries null) or with a failed canary is no evidence either (#114)
      ...replays.filter(([f]) => SUBJECTS.codegraph && f === `replay-${SUBJECTS.codegraph.tag}.json`)
        .flatMap(([f, d]) => {
          const c = d.canaries;
          if (!c || typeof c !== 'object' || !Object.keys(c).length) return [`${f} (no canaries: run the replay with --canary)`];
          const bad = Object.entries<any>(c).filter(([, v]) => v?.status !== 'PASS').map(([k, v]) => `${k} ${v?.status ?? 'missing'}`);
          return bad.length ? [`${f} (canary not PASS: ${bad.join(', ')})`] : [];
        })];
    if (badReplay.length) { console.error(`${evidence} tables need complete T1 replay results; refused: ${badReplay.join('; ')}`); process.exit(2); }
    const emptyPycg = pycgs.filter(([, d]) => !Array.isArray(d.results) || !d.results.length).map(([f]) => f);
    if (emptyPycg.length) { console.error(`${evidence} tables need T1 PyCG results; no results in: ${emptyPycg.join(', ')}`); process.exit(2); }
    const filtered = pycgs.filter(([, d]) => !Array.isArray(d.only) || d.only.length || typeof d.snippets !== 'number').map(([f]) => f);
    if (filtered.length) { console.error(`${evidence} tables need a full T1 PyCG run (no category filter recorded); refused: ${filtered.join(', ')}`); process.exit(2); }
  }
  md.push('', '## T1 ground truth', '', '| subject | fixture replay (codegraph-derived regression set) | PyCG micro recall | PyCG extra edges | PyCG guess-only edges |', '|---|---|---|---|---|');
  for (const [s, { tag }] of Object.entries<any>(SUBJECTS)) {
    const rp = path.join(t1Dir, `replay-${tag}.json`); const pp = path.join(t1Dir, `pycg-${tag}.json`);
    const replayInput = fs.existsSync(rp) ? readJson(rp) : null;
    const pycgInput = fs.existsSync(pp) ? readJson(pp) : null;
    result.subjects[s].t1Adapters = { replay: recordedAdapterHash(replayInput), pycg: recordedAdapterHash(pycgInput) };
    const replay = replayInput ? Object.entries<any>(replayInput.results.reduce((t, r) => ({ ...t, [r.verdict]: (t[r.verdict] ?? 0) + 1 }), {})).map(([k, v]) => `${k} ${v}`).join(', ') : '-';
    let pycg = ['-', '-', '-'];
    if (pycgInput) { const c = Object.values<any>(pycgInput.categories); const e = c.reduce((a, x) => a + x.expected, 0); const h = c.reduce((a, x) => a + x.hit, 0); pycg = [`${h}/${e} ${pct(h / e)}`, String(c.reduce((a, x) => a + x.extra, 0)), c.every((x) => x.guessOnly != null) ? String(c.reduce((a, x) => a + x.guessOnly, 0)) : 'unknown (legacy)']; }
    md.push(`| ${s} | ${replay} | ${pycg[0]} | ${pycg[1]} | ${pycg[2]} |`);
  }
  md.push('', 'T1 adapter hashes: ' + Object.entries<any>(result.subjects).map(([s, v]) => `${s}: replay ${v.t1Adapters.replay ?? 'unknown'}, PyCG ${v.t1Adapters.pycg ?? 'unknown'}`).join('; '));
  md.push('', 'The fixture replay is a selected defect corpus drawn from codegraph bugs: it is not exhaustive truth and favours other subjects.');
}
if (noiseFile) {
  const n = readJson(noiseFile);
  // SPEC §9: the labelling protocol is pinned and named by its hash in every table that uses the sample.
  result.noiseProtocol = n.protocol?.sha256 ?? null;
  if (strict && !n.protocol) { console.error(`${evidence} tables need a noise file made with --protocol (labels/protocol.json)`); process.exit(2); }
  md.push('', '## Oracle noise (blind labelled sample, truth = 2 of 3 with a tie-breaker)', '',
    n.protocol ? `Labelling protocol \`${n.protocol.sha256.slice(0, 16)}\` (sha256 of \`labels/protocol.json\`, which pins every labelling file, the prompt template \`${n.protocol.promptTemplateSha256.slice(0, 16)}\` and the models).` : 'Labelling protocol: not pinned (noise file made without --protocol; development only).', '',
    ...(n.protocol ? ['| labeller | model | role | qualification (known-answer items) |', '|---|---|---|---|',
      ...Object.entries<any>(n.protocol.labellers).map(([k, v]) => `| ${k} | ${v.model} (${v.effort}) | ${v.role} | ${v.qualification ? `${v.qualification.correct}/${v.qualification.answered} ${pct(v.qualification.correct / v.qualification.answered)}${ci(v.qualification.ci)}` : '-'} |`), ''] : []),
    `Labellers: ${n.labellers.join(', ')}.${n.labellers[2] && n.sided ? ` Where ${n.labellers[0]} and ${n.labellers[1]} disagree, ${n.labellers[2]} sided with: ${Object.entries<any>(n.sided).map(([k, v]) => `${k} ${v}`).join(', ') || 'none asked'}.` : ''}`, '', '| language | sites | consensus | no consensus (not imputed) | SCIP right when it answers, pooled (sample design) |', '|---|---|---|---|---|');
  for (const [lang, t] of Object.entries<any>(n.table)) { const a = t.ALL; md.push(`| ${lang} | ${a.items} | ${a.consensus} | ${a.items - a.consensus} ${pct((a.items - a.consensus) / a.items)} | ${a.scip[1] ? `${a.scip[0]}/${a.scip[1]} ${pct(a.scip[0] / a.scip[1])}` : '-'} |`); }
  // SPEC §9: the gate weights each stratum by its share of this run's sites where SCIP answers.
  md.push('', `Noise gate, strata weighted by this run's sites where SCIP answers (SPEC §9): each stratum's weight and its SCIP-right labelled answers. Counted over ${result.noisePopulationRepos.join(', ') || 'no repo'}${result.noiseOneSubject.length ? `; from one subject where the other failed: ${result.noiseOneSubject.join(', ')}` : ''}${result.noiseUncounted.length ? `; not counted in the strata: ${result.noiseUncounted.join(', ')}` : ''}.`, '',
    '| language | agree | disagree | scip-only | weighted SCIP right | 95% lower bound | diagnostic |', '|---|---|---|---|---|---|---|');
  for (const [lang, g] of Object.entries<any>(result.noiseGate)) {
    const cell = (st) => { const x = g.strata[st]; return x ? `${pct(x.weight)}: ${x.answered ? `${x.right}/${x.answered}` : 'no labels'}` : '-'; };
    md.push(`| ${lang} | ${cell('agree')} | ${cell('disagree')} | ${cell('scip-only')} | ${g.estimate == null ? '-' : pct(g.estimate)} | ${g.estimate == null ? '-' : pct(g.lower)} | ${g.diagnostic ? `yes${g.unmeasured.length ? ` (unmeasured: ${g.unmeasured.join(', ')})` : ''}` : 'no'} |`);
  }
  md.push('', 'SCIP accuracy is measured only on sites with a consensus; the sites without one are likely the harder ones, so it may read high.');
}
const robustness: Record<string, any> = {};
result.missingT3Runs = [];
for (const [name, { tag }] of Object.entries<any>(SUBJECTS)) {
  const file = t3Dir && path.join(t3Dir, `meta-${tag}.json`);
  robustness[name] = summarizeRobustness(file && fs.existsSync(file) ? readJson(file) : null, name);
  result.subjects[name].robustness = robustness[name];
  if (robustness[name].status === 'NOT RUN') result.missingT3Runs.push(name);
}
result.t3Comparison = compareAll(Object.values(robustness));
if (strict && (Object.values<any>(robustness).some((s) => !s.complete || Object.values<any>(s.relations).some((r) => r.errors || r.unverified))
  || result.t3Comparison.mismatched.length || result.t3Comparison.unknown.length || result.t3Comparison.unpaired.length)) throw new Error(`incomplete or mismatched ${canonical ? 'canonical ' : ''}T3 evidence`);
md.push('', ...robustnessMarkdown(robustness, result.t3Comparison), '');
const text = `${md.join('\n')}\n`;
if (mdOut) fs.writeFileSync(mdOut, text); else process.stdout.write(text);
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(result, null, 1));
