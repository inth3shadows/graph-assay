#!/usr/bin/env node
// The answer track as one stage (#334): runs the steps of answers/PREREGISTRATION.md "Held-out commands", then capture and
// score (answers/SCORING.md), over one finished reproduction run directory. It adds no scoring rule and writes only under
// <run>/answers/, or <run>/answers-v5/ with --questions v5; neither may exist before.
//
// Usage: node answers/stage.ts <run dir> <subject>... [--questions v4|v5] [--recorded <dir of <subject>.json captures>]
//   <run dir> is a finished `tools/repro.ts --corpus v4` output: repos/, scip/, work/, corpus-v4.txt, manifest.json, tables.json.
// A dev run asks its own draw and scores the answers, which are exploratory. A held-out run asks the committed sample
// (answers/heldout-v4-sample.json) after checking that its own draw equals it in every field but `oracle`, and scores nothing:
// with --recorded it counts the questions answered otherwise than in those captures (PREREGISTRATION.md, 2026-12-22, #334).
// It refuses a held-out run with only some of the rows, or with other tool builds than the canonical held-out run's.
// --questions v5 asks a dev run the next corpus's kind of questions instead, in <run>/answers-v5/ (answers/PREREGISTRATION-v5.md, #224), drawn by
// its own sampler over the run's Python and Go rows. With it, every held-out run is refused until that file says how one is asked.
// Every subject must be the build the run measured, isolated by `unshare` (SPEC §11). A subject that did not index every sampled
// repository is not asked; stage.json names it and the repositories. That is a result of the subject only when the run recorded the
// same failure: any other failed index may be this machine's, and fails the stage. Exit 0 with a subject not indexed, 1 when the stage
// failed (stage.json says why), 2 when it refused to start (nothing is written).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { readRepos } from '../differential/builds.ts';
import { isMain } from '../lib/main.ts';
import { sameMajor, SPEC_VERSION } from '../lib/spec.ts';
import { CANONICAL_SUBJECTS, workSuffix } from '../lib/subjects/names.ts';
import { scipPath } from './capture.ts';

const qa = path.dirname(import.meta.dirname);
const CORPUS = path.join(qa, 'corpus', 'v4.txt');
const FROZEN = path.join(import.meta.dirname, 'heldout-v4-sample.json');
/** The sample's `oracle` text. Fixed, so two draws of one run are the same file. */
export const DESCRIPTION = 'the run directory holding this file (answers/stage.ts)';
/** The canonical held-out run's builds, `key` as in a run's manifest.json `versions` (PREREGISTRATION.md, 2026-12-22, #334). */
export const BUILDS: Record<string, { key: string; version: string }> = {
  codegraph: { key: 'codegraph', version: '1dd70eb2f9987e2110f8962557f467f6107a94ae' }, 'code-graph-rag': { key: 'cgr', version: '0.7.180' },
  'codebase-memory-mcp': { key: 'cbm', version: '0.12.1' }, 'code-review-graph': { key: 'crg', version: '2.4.0' },
};
const HELDOUT_GO = 'go version go1.27.2 ';
/** Whose sampling rule the questions follow: corpus v4's (PREREGISTRATION.md) or the next corpus's (PREREGISTRATION-v5.md). */
const QUESTIONS = ['v4', 'v5'] as const;
type Questions = typeof QUESTIONS[number];
export const STAGE_SCHEMA = 'graph-assay/answer-stage@1';

export type Step = { label: string; cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; log: string; stdout?: string };
/** Runs one step, its output in `log` (stdout in `stdout` when given), and returns its exit status, null when it was killed. */
export type Exec = (step: Step) => { status: number | null; error?: string };
type Row = ReturnType<typeof readRepos>[number];
type SubjectResult = { status: 'pending' | 'scored' | 'captured' | 'not-indexed' | 'failed'; questions?: number; differ?: string[]; notIndexed?: string[]; error?: string; answers?: string; score?: string };

const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

export const spawnStep: Exec = ({ cmd, args, cwd, env, log, stdout }) => {
  const err = fs.openSync(log, 'w');
  const out = stdout ? fs.openSync(stdout, 'w') : err;
  try {
    const r = spawnSync(cmd, args, { cwd, env, stdio: ['ignore', out, err] });
    return { status: r.status, error: r.error?.message ?? (r.signal ? `killed by ${r.signal}` : undefined) };
  } finally { fs.closeSync(err); if (out !== err) fs.closeSync(out); }
};

/** The first field where two samples differ, `oracle` aside, or null. */
export function sampleDifference(drawn: Record<string, unknown>, frozen: Record<string, unknown>): string | null {
  const keys = new Set([...Object.keys(frozen), ...Object.keys(drawn)]);
  keys.delete('oracle');
  return [...keys].find((k) => !isDeepStrictEqual(drawn[k], frozen[k])) ?? null;
}

type Answer = { id: string; dirn: string; error: string | null; targetNode: Def | null; items: { label?: string; node: Def | null }[] };
type Def = { file: string; name: string; start: number; end: number };
const question = (a: Answer) => `${a.id} ${a.dirn}`;
/** The questions two captures of one subject answer differently, by the rule of PREREGISTRATION.md (2026-12-22, #334). Both must
 * come from capture.ts with the same row mapping. */
export function differentAnswers(now: Answer[], recorded: Answer[]): string[] {
  const def = (n: Def | null) => n && JSON.stringify([n.file, n.name, n.start, n.end]);
  const row = (i: Answer['items'][number]) => def(i.node) ?? `label ${(i.label ?? '').replace(/\brepo__[0-9a-f]{8}\b\.?/g, '')}`;
  const answer = (a: Answer) => [a.error === null, def(a.targetNode), [...new Set(a.items.map(row))].sort()];
  const old = new Map(recorded.map((a) => [question(a), a]));
  if (old.size !== recorded.length || now.length !== old.size || now.some((a) => !old.has(question(a)))) throw new Error('the two captures do not hold the same questions');
  return now.filter((a) => !isDeepStrictEqual(answer(a), answer(old.get(question(a))))).map(question);
}

/** The directories of the Go modules go would build, as tools/repro.ts picks them: none under vendor/, testdata/, node_modules/ or
 * a directory starting with `.` or `_`, unless the root has a go.work. Copies every go.mod and go.sum to `to`, links not followed. */
export function goModules(repo: string, to: string): string[] {
  const found: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(repo, rel), { withFileTypes: true })) {
      const child = path.join(rel, e.name);
      if (e.isDirectory()) { if (e.name !== '.git') walk(child); continue; }
      if (!e.isFile() || (e.name !== 'go.mod' && e.name !== 'go.sum')) continue;
      fs.mkdirSync(path.join(to, rel), { recursive: true });
      fs.copyFileSync(path.join(repo, child), path.join(to, child));
      if (e.name === 'go.mod') found.push(rel);
    }
  };
  walk('.');
  const work = fs.lstatSync(path.join(repo, 'go.work'), { throwIfNoEntry: false })?.isFile() ?? false;
  const skipped = (m: string) => m !== '.' && m.split(path.sep).some((d) => /^[._]/.test(d) || ['vendor', 'testdata', 'node_modules'].includes(d));
  return found.filter((m) => work || !skipped(m)).sort();
}

/** The environment the steps get: no switch that narrows the questions, changes a tool, its build or its isolation, or changes the
 * oracle. What says where the image's tools are stays. codegraph runs its WASM kernel, as in tools/repro.ts. */
export function stepEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = new Set(['ORACLE_TOOLS', 'CODEGRAPH_BUILD', 'CODEGRAPH_NO_TELEMETRY']);
  const drop = (k: string) => !keep.has(k) && (/^(ASK|ORACLE|CODEGRAPH|CBM|CRG|CGR|GRAPH_ASSAY)_/.test(k) || ['CGQA_BUILD', 'CGQA_SUBJECT', 'CGQA_TEST_MODE'].includes(k));
  return { ...Object.fromEntries(Object.entries(base).filter(([k]) => !drop(k))), CODEGRAPH_KERNEL: '0', GRAPH_ASSAY_ISOLATION: 'unshare' };
}

export function stage(run: string, subjects: string[], exec: Exec = spawnStep, base: NodeJS.ProcessEnv = process.env, { recorded = null, corpusFile = CORPUS, frozenFile = FROZEN, questions = 'v4' }: { recorded?: string | null; corpusFile?: string; frozenFile?: string; questions?: Questions } = {}) {
  if (!QUESTIONS.includes(questions)) throw new Error(`--questions must be ${QUESTIONS.join(' or ')}, not ${questions}`);
  const next = questions === 'v5';
  const unknown = subjects.filter((s) => !CANONICAL_SUBJECTS.includes(s));
  if (!subjects.length || unknown.length || new Set(subjects).size !== subjects.length) throw new Error(`subjects must be one or more of ${CANONICAL_SUBJECTS.join(', ')}, each once; got: ${subjects.join(', ') || '(none)'}`);
  const rows = readRepos(path.join(run, 'corpus-v4.txt'));
  const pins = new Map(readRepos(corpusFile).map((r) => [r.name, r]));
  const foreign = rows.filter((r) => !isDeepStrictEqual(r, pins.get(r.name)));
  if (!rows.length || foreign.length) throw new Error(`corpus-v4.txt is not rows of corpus/v4.txt: ${foreign.map((r) => r.name).join(', ') || '(empty)'}`);
  const tables = json(path.join(run, 'tables.json'));
  if (rows.some((r) => r.split !== tables.split)) throw new Error(`tables.json is for split ${tables.split}, corpus-v4.txt is not`);
  const heldout = [...pins.values()].filter((r) => r.split === 'heldout');
  const { status: runStatus, versions = {}, goModuleDownloadFailures: known = [] }: { status?: string; versions?: Record<string, string | null>; goModuleDownloadFailures?: { repo: string; module: string }[] } = json(path.join(run, 'manifest.json'));
  if (runStatus !== 'complete') throw new Error(`the run is not complete (manifest.json status: ${runStatus ?? '(none)'})`);
  const isHeldout = tables.split === 'heldout';
  if (next && isHeldout) throw new Error('no held-out question is asked with this sample before answers/PREREGISTRATION-v5.md holds the complete list of declining texts and the rule for a canonical run (#334)');
  if (next && !rows.some((r) => r.language === 'python' || r.language === 'go')) throw new Error("no Python or Go repository in the run, and the next corpus's questions are about those");
  const askCgr = subjects.includes('code-graph-rag');
  const goFrontend = base.CGQA_CGR_GO_FRONTEND || null;
  if (askCgr && goFrontend !== (versions.cgrGoFrontendEnv || null)) throw new Error(`CGQA_CGR_GO_FRONTEND is ${goFrontend ?? 'unset'} here and was ${versions.cgrGoFrontendEnv || 'unset'} in the run`);
  // score.ts refuses tables of another major too, but only after every question was asked.
  if (!isHeldout && !sameMajor(tables.spec, SPEC_VERSION)) throw new Error(`tables.json is scored under ${tables.spec}, this is ${SPEC_VERSION}: rescore the run first`);
  if (recorded && !isHeldout) throw new Error('--recorded compares a held-out run only');
  const before = new Map<string, Answer[]>();
  if (isHeldout) {
    const missing = heldout.filter((h) => !rows.some((r) => r.name === h.name)).map((h) => h.name);
    if (missing.length) throw new Error(`a held-out run without ${missing.join(', ')}: no held-out question is asked (answers/PREREGISTRATION.md, Deviations)`);
    const other = Object.values(BUILDS).filter((b) => versions[b.key] !== b.version).map((b) => `${b.key} ${versions[b.key] ?? '(none)'}, not ${b.version}`);
    if (!String(versions.cgrGo ?? '').startsWith(HELDOUT_GO)) other.push(`cgrGo ${versions.cgrGo ?? '(none)'}, not ${HELDOUT_GO.trim()}`);
    if (versions.cgrGoFrontendEnv) other.push(`cgrGoFrontendEnv ${versions.cgrGoFrontendEnv}, not unset`);
    if (other.length) throw new Error(`other builds than the canonical held-out run's (${other.join('; ')}): no held-out question is asked (answers/PREREGISTRATION.md, Deviations)`);
    // Read before anything is asked: a bad file found afterwards would cost the whole collection.
    const all = (json(frozenFile).items as { id: string }[]).flatMap((q) => [`${q.id} callers`, `${q.id} callees`]).sort();
    if (recorded) for (const s of subjects) {
      const file = path.join(recorded, `${s}.json`); const c = json(file);
      if (c.tool !== s || c.capture?.sampleSha256 !== sha256(frozenFile) || !isDeepStrictEqual((c.results as Answer[] | undefined)?.map(question).sort(), all)) throw new Error(`${file} is not ${s}'s capture of the whole committed sample`);
      before.set(s, c.results);
    }
  }

  // Its own directory: tools/repro.ts has already put the answers to corpus v4's questions in the other.
  const out = path.join(run, next ? 'answers-v5' : 'answers');
  // Not recursive: an earlier stage's output is never mixed with this one's, nor a link followed.
  fs.mkdirSync(out);
  const at = (...x: string[]) => path.join(out, ...x);
  for (const d of ['logs', ...(next ? [] : ['dumps']), 'scratch', 'captures', 'scores']) fs.mkdirSync(at(d));
  const record = {
    schema: STAGE_SCHEMA, status: 'running', error: undefined as string | undefined, split: tables.split as string, ...(next ? { questions } : {}), repositories: rows.map((r) => r.name),
    sample: null as null | { file: string; sha256: string; frozen: boolean; drawnSha256: string },
    dumpedFrom: {} as Record<string, string>, goModulesMissing: [] as typeof known,
    subjects: Object.fromEntries(subjects.map((s) => [s, { status: 'pending' }])) as Record<string, SubjectResult>,
  };
  const save = () => fs.writeFileSync(at('stage.json'), `${JSON.stringify(record, null, 2)}\n`);
  save();

  const env = stepEnv(base);
  const attempt = (label: string, cmd: string, args: string[], more: Partial<Step> = {}) => {
    console.log(`answers: ${label}`);
    const s = { label, cmd, args, cwd: qa, log: at('logs', `${label}.log`), ...more, env: { ...env, ...more.env } };
    const r = exec(s);
    const tail = r.status !== 0 && fs.existsSync(s.log) ? fs.readFileSync(s.log, 'utf8').trim().split('\n').slice(-3).join(' | ').slice(-600) : '';
    return { killed: r.status === null, error: r.status === 0 ? null : `${label}: ${r.error ?? `exit ${r.status}`}${tail ? `: ${tail}` : ''}` };
  };
  const step = (...a: Parameters<typeof attempt>) => attempt(...a).error;
  const must = (error: string | null) => { if (error) throw new Error(error); };
  const script = (name: string) => path.join(import.meta.dirname, name);
  const node = process.execPath;

  try {
    // As tools/repro.ts: without it three tools would index with network access, and code-graph-rag's refusal would read as its failure.
    must(step('namespace-check', 'unshare', ['-rn', 'true']));
    must(step('frozen-files', node, [script(next ? 'sample-v5-test.ts' : 'sample-test.ts')]));

    // code-graph-rag falls back to tree-sitter without failing when a Go module is missing, so look before anything is indexed.
    const go = askCgr && goFrontend !== 'treesitter' ? rows.filter((r) => r.language === 'go') : [];
    if (go.length) {
      if (!(base.CGQA_CGR_GO && base.CGQA_CGR_GOMODCACHE)) throw new Error(`Go modules for ${go.map((r) => r.name).join(', ')}: CGQA_CGR_GO and CGQA_CGR_GOMODCACHE are not both set, so code-graph-rag would index without its Go type checker`);
      const bin = path.join(base.CGQA_CGR_GO, 'bin', 'go');
      const goVersion = at('logs', 'go-version.txt');
      must(step('go-version', bin, ['version'], { stdout: goVersion }));
      const here = fs.readFileSync(goVersion, 'utf8').trim();
      if (here !== versions.cgrGo) throw new Error(`CGQA_CGR_GO is ${here || '(no version)'}, and the run used ${versions.cgrGo ?? '(none)'}`);
      for (const r of go) {
        const copy = at('gomod', r.name);
        fs.mkdirSync(copy, { recursive: true });
        for (const module of goModules(path.join(run, 'repos', r.name), copy)) {
          const error = step(`gomod-${r.name}${module === '.' ? '' : `--${encodeURIComponent(module)}`}`, bin, ['mod', 'download', 'all'], {
            cwd: path.join(copy, module), env: { GOMODCACHE: base.CGQA_CGR_GOMODCACHE, GOFLAGS: '-mod=mod', GOWORK: 'off', GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local' } });
          if (!error) continue;
          // The run itself went on without a nested module it could not download; the stage then does too, and says so.
          if (!known.some((k) => k.repo === r.name && k.module === module)) throw new Error(`Go modules for ${r.name} (${module}) are not in CGQA_CGR_GOMODCACHE, so code-graph-rag would index without its Go type checker: ${error}`);
          record.goModulesMissing.push({ repo: r.name, module });
        }
      }
      fs.rmSync(at('gomod'), { recursive: true, force: true });
    }

    // Any non-codegraph snapshot gives the same oracle pairs (PREREGISTRATION.md); code-graph-rag's is the documented one.
    const work = (r: Row, s: string) => path.join(run, 'work', `w-${r.name}${workSuffix(s)}`);
    // Null when the run has no result of the subject there.
    const failedInRun = (r: Row, s: string) => { try { return Boolean(json(path.join(work(r, s), 'out-missing.json')).subjectFailed); } catch { return null; } };
    const usable = (r: Row, s: string) => failedInRun(r, s) === false && fs.existsSync(path.join(work(r, s), 'snapshot.json'));
    const sources = ['code-graph-rag', ...CANONICAL_SUBJECTS.filter((s) => s !== 'codegraph' && s !== 'code-graph-rag')];
    const drawn = at('drawn-sample.json');
    // The new sampler takes every row of a split, so it gets the run's rows alone, under the corpus file's own name.
    const corpus = next ? at('v4.txt') : corpusFile;
    if (next) fs.copyFileSync(path.join(run, 'corpus-v4.txt'), corpus);
    // By name: the sample lists its inputs in the order the dumps are given.
    const byName = [...rows].sort((a, b) => (a.name < b.name ? -1 : 1));
    // The new sampler reads the oracle itself.
    for (const r of next ? [] : byName) {
      const from = sources.find((s) => usable(r, s));
      if (!from) throw new Error(`${r.name}: no snapshot to read the oracle pairs with (every non-codegraph subject failed it)`);
      const w = work(r, from);
      record.dumpedFrom[r.name] = from;
      must(step(`dump-${r.name}`, node, [script('oracle-dump.ts'), path.join(w, 'repo'), scipPath(path.join(run, 'scip'), r.name, r.sha),
        ['typescript', 'javascript'].includes(r.language) ? 'ts' : r.language, path.join(w, 'snapshot.json'), at('dumps', `${r.name}.json`)], { env: { ORACLE_EXCLUDE: r.exclude.join(',') } }));
    }
    must(step('sample', node, next ? [script('sample-v5.ts'), corpus, tables.split, path.join(run, 'scip'), path.join(run, 'work'), drawn]
      : [script('sample.ts'), corpus, DESCRIPTION, drawn, ...byName.map((r) => at('dumps', `${r.name}.json`))]));
    let sample = drawn;
    if (isHeldout) {
      const field = sampleDifference(json(drawn), json(frozenFile));
      if (field) throw new Error(`the drawn sample differs from ${path.basename(frozenFile)} in \`${field}\`: no question is asked (answers/PREREGISTRATION.md, Deviations)`);
      sample = at('sample.json');
      fs.copyFileSync(frozenFile, sample);
    }
    record.sample = { file: path.basename(sample), sha256: sha256(sample), frozen: isHeldout, drawnSha256: sha256(drawn) };
    save();
    const asked = new Set((json(sample).items as { repo: string }[]).map((q) => q.repo));
    const sampled = rows.filter((r) => asked.has(r.name));
    if (next && !sampled.length) throw new Error('the sample holds no question');

    // Why a subject's index of one repository is unusable, or null. `tool`: a result of the subject (SPEC §8), only when the run
    // recorded the same subject failing on the same repository, with the same build, and nothing was killed here. Any other failure
    // may be this machine's (a full disk, a missing program), so it is the stage's.
    const index = (s: string, r: Row): null | { by: 'tool' | 'stage'; error: string } => {
      const label = `index-${s}-${r.name}`;
      // One process per repository, so one that dies takes no other repository with it.
      const { killed, error } = attempt(label, node, [script('index.ts'), s, path.join(run, 'repos'), at('scratch'), r.name]);
      const dir = at('scratch', s, r.name);
      let made: { ok: boolean; status: number | null; version: string | null };
      try { made = json(path.join(dir, 'index.json')); } catch { return { by: 'stage', error: error ?? `${label}: no index.json` }; }
      const build = versions[BUILDS[s].key];
      if (made.version === null || made.version !== build) return { by: 'stage', error: `${label}: build ${made.version ?? '(unknown)'}, and the run used ${build ?? '(none)'}${error ? `; ${error}` : ''}` };
      if (made.ok === true && !error && fs.existsSync(path.join(dir, 'snapshot.json'))) return null;
      const why = error ?? `${label}: ${made.status === null ? 'the tool was killed or timed out' : made.ok !== true ? `the index failed, exit ${made.status}` : 'no snapshot.json'}`;
      if (killed || made.status === null) return { by: 'stage', error: why };
      return failedInRun(r, s) ? { by: 'tool', error: why } : { by: 'stage', error: `${why}; the run has no such failure` };
    };
    const collect = (s: string): SubjectResult => {
      const notIndexed: string[] = [];
      for (const r of sampled) {
        const bad = index(s, r);
        if (bad?.by === 'stage') return { status: 'failed', error: bad.error };
        if (bad) notIndexed.push(r.name);
      }
      if (notIndexed.length) return { status: 'not-indexed', notIndexed };
      const file = at('captures', `${s}.json`); const score = at('scores', `${s}.json`);
      const uncaptured = step(`capture-${s}`, node, [script('capture.ts'), s, sample, at('scratch'), path.join(run, 'scip'), corpus, file]);
      if (uncaptured) return { status: 'failed', error: uncaptured };
      const captured = { answers: sha256(file) };
      try {
        if (isHeldout) {
          const { results } = json(file);
          return { status: 'captured', ...captured, questions: results.length, ...(before.has(s) ? { differ: differentAnswers(results, before.get(s)) } : {}) };
        }
        const unscored = step(`score-${s}`, node, [script('score.ts'), sample, file, at('scratch'), path.join(run, 'scip'), corpus, path.join(run, 'tables.json'), score], { stdout: at('scores', `${s}.md`) });
        return unscored ? { status: 'failed', ...captured, error: unscored } : { status: 'scored', ...captured, score: sha256(score) };
      } catch (e) { return { status: 'failed', ...captured, error: `${s}: ${(e as Error).message}` }; }
    };
    for (const s of subjects) {
      try { record.subjects[s] = collect(s); } catch (e) { record.subjects[s] = { status: 'failed', error: `${s}: ${(e as Error).message}` }; }
      save();
    }
    const failed = subjects.filter((s) => record.subjects[s].status === 'failed');
    if (failed.length) throw new Error(failed.map((s) => record.subjects[s].error).join('; '));
    record.status = 'complete';
  } catch (e) {
    record.status = 'failed'; record.error = (e as Error).message;
  }
  save();
  return record;
}

if (isMain(import.meta.url)) {
  const { values, positionals: [run, ...subjects] } = parseArgs({ allowPositionals: true, options: { recorded: { type: 'string' }, questions: { type: 'string' } } });
  if (!run) { console.error('usage: node answers/stage.ts <run dir> <subject>... [--questions v4|v5] [--recorded <captures dir>]'); process.exit(2); }
  try {
    const r = stage(path.resolve(run), subjects, spawnStep, process.env, { recorded: values.recorded ? path.resolve(values.recorded) : null, questions: values.questions as Questions });
    for (const [s, x] of Object.entries(r.subjects)) console.log(`answers: ${s}: ${x.status}${x.notIndexed ? ` (${x.notIndexed.join(', ')})` : ''}${x.differ ? `, ${x.differ.length} of ${x.questions} answers differ` : ''}`);
    if (r.status !== 'complete') { console.error(`answers: FAILED: ${r.error}`); process.exitCode = 1; }
  } catch (e) { console.error(`answers: ${(e as Error).message}`); process.exitCode = 2; }
}
