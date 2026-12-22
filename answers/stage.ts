#!/usr/bin/env node
// The answer track as one stage (#334): runs the steps of answers/PREREGISTRATION.md "Held-out commands", then capture and
// score (answers/SCORING.md), over one finished reproduction run directory. It adds no scoring rule and writes only under
// <run>/answers/.
//
// Usage: node answers/stage.ts <run dir> <subject>... [--recorded <dir of <subject>.json captures>]
//   <run dir> is a `tools/repro.ts --corpus v4` output: repos/, scip/, work/, corpus-v4.txt, manifest.json, tables.json.
// A dev run asks its own draw and scores the answers, which are exploratory. A held-out run asks the committed sample
// (answers/heldout-v4-sample.json) after checking that its own draw equals it in every field but `oracle`, and scores nothing:
// with --recorded it counts the questions answered otherwise than in those captures (PREREGISTRATION.md, 2026-12-22, #334).
// It refuses a run with only some of the held-out rows, or with other tool builds than the canonical held-out run's.
// A subject that did not index every sampled repository is not asked; stage.json names it and the repositories. Exit 0 with
// such a subject; exit 1 when the stage itself fails (stage.json then says why).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { readRepos } from '../differential/builds.ts';
import { isMain } from '../lib/main.ts';
import { SUBJECT_NAMES, workSuffix } from '../lib/subjects/names.ts';
import { scipPath } from './capture.ts';

const qa = path.dirname(import.meta.dirname);
const CORPUS = path.join(qa, 'corpus', 'v4.txt');
const FROZEN = path.join(import.meta.dirname, 'heldout-v4-sample.json');
/** The sample's `oracle` text. Fixed, so two draws of one run are the same file. */
export const DESCRIPTION = 'the run directory holding this file (answers/stage.ts)';
/** The canonical held-out run's builds, keyed as in a run's manifest.json `versions` (PREREGISTRATION.md, 2026-12-22, #334). */
export const HELDOUT_BUILDS: Record<string, { key: string; version: string }> = {
  codegraph: { key: 'codegraph', version: '1dd70eb2f9987e2110f8962557f467f6107a94ae' }, 'code-graph-rag': { key: 'cgr', version: '0.7.180' },
  'codebase-memory-mcp': { key: 'cbm', version: '0.12.1' }, 'code-review-graph': { key: 'crg', version: '2.4.0' },
};
const HELDOUT_GO = 'go version go1.27.2 ';
export const STAGE_SCHEMA = 'graph-assay/answer-stage@1';

export type Step = { label: string; cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; log: string; stdout?: string };
/** Runs one step, its output in `log` (stdout in `stdout` when given), and returns its exit status. */
export type Exec = (step: Step) => { status: number | null; error?: string };
type Row = ReturnType<typeof readRepos>[number];
type SubjectResult = { status: 'pending' | 'scored' | 'captured' | 'not-indexed' | 'failed'; questions?: number; differ?: string[]; notIndexed?: string[]; error?: string; answers?: string; score?: string };

const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

const spawnStep: Exec = ({ cmd, args, cwd, env, log, stdout }) => {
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
/** The questions two captures of one subject answer differently, by the rule of PREREGISTRATION.md (2026-12-22, #334). Both must
 * come from capture.ts with the same row mapping. */
export function differentAnswers(now: Answer[], recorded: Answer[]): string[] {
  const key = (a: Answer) => `${a.id} ${a.dirn}`;
  const def = (n: Def | null) => n && JSON.stringify([n.file, n.name, n.start, n.end]);
  const row = (i: Answer['items'][number]) => def(i.node) ?? `label ${(i.label ?? '').replace(/\brepo__[0-9a-f]{8}\b\.?/g, '')}`;
  const answer = (a: Answer) => [a.error === null, def(a.targetNode), [...new Set(a.items.map(row))].sort()];
  const old = new Map(recorded.map((a) => [key(a), a]));
  if (old.size !== recorded.length || now.length !== old.size || now.some((a) => !old.has(key(a)))) throw new Error('the two captures do not hold the same questions');
  return now.filter((a) => !isDeepStrictEqual(answer(a), answer(old.get(key(a))))).map(key);
}

/** Go modules go would build, as tools/repro.ts picks them: none under vendor/, testdata/, node_modules/ or a directory
 * starting with `.` or `_`, unless the root has a go.work. Copies every go.mod and go.sum to `to`, links not followed. */
export function goModules(repo: string, to: string): { module: string; required: boolean }[] {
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
  return found.filter((m) => work || !skipped(m)).sort().map((module) => ({ module, required: module === '.' || work }));
}

export function stage(run: string, subjects: string[], exec: Exec = spawnStep, base: NodeJS.ProcessEnv = process.env, { recorded = null, corpusFile = CORPUS, frozenFile = FROZEN }: { recorded?: string | null; corpusFile?: string; frozenFile?: string } = {}) {
  const unknown = subjects.filter((s) => !SUBJECT_NAMES.includes(s));
  if (!subjects.length || unknown.length || new Set(subjects).size !== subjects.length) throw new Error(`subjects must be one or more of ${SUBJECT_NAMES.join(', ')}, each once; got: ${subjects.join(', ') || '(none)'}`);
  const rows = readRepos(path.join(run, 'corpus-v4.txt'));
  const pins = new Map(readRepos(corpusFile).map((r) => [r.name, r]));
  const foreign = rows.filter((r) => !isDeepStrictEqual(r, pins.get(r.name)));
  if (!rows.length || foreign.length) throw new Error(`corpus-v4.txt is not rows of corpus/v4.txt: ${foreign.map((r) => r.name).join(', ') || '(empty)'}`);
  const tables = json(path.join(run, 'tables.json'));
  if (rows.some((r) => r.split !== tables.split)) throw new Error(`tables.json is for split ${tables.split}, corpus-v4.txt is not`);
  const heldout = [...pins.values()].filter((r) => r.split === 'heldout');
  const isHeldout = tables.split === 'heldout';
  if (recorded && !isHeldout) throw new Error('--recorded compares a held-out run only');
  if (isHeldout) {
    const missing = heldout.filter((h) => !rows.some((r) => r.name === h.name)).map((h) => h.name);
    if (missing.length) throw new Error(`a held-out run without ${missing.join(', ')}: no held-out question is asked (answers/PREREGISTRATION.md, Deviations)`);
    const { versions = {} } = json(path.join(run, 'manifest.json'));
    const other = Object.values(HELDOUT_BUILDS).filter((b) => versions[b.key] !== b.version).map((b) => `${b.key} ${versions[b.key] ?? '(none)'}, not ${b.version}`);
    if (!String(versions.cgrGo ?? '').startsWith(HELDOUT_GO)) other.push(`cgrGo ${versions.cgrGo ?? '(none)'}, not ${HELDOUT_GO.trim()}`);
    if (base.CGQA_CGR_GO_FRONTEND === 'treesitter') other.push('code-graph-rag without its Go type checker (CGQA_CGR_GO_FRONTEND=treesitter)');
    if (other.length) throw new Error(`other builds than the canonical held-out run's (${other.join('; ')}): no held-out question is asked (answers/PREREGISTRATION.md, Deviations)`);
  }

  const out = path.join(run, 'answers');
  // Not recursive: an earlier stage's output is never mixed with this one's, nor a link followed.
  fs.mkdirSync(out);
  const at = (...x: string[]) => path.join(out, ...x);
  for (const d of ['logs', 'dumps', 'scratch', 'captures', 'scores']) fs.mkdirSync(at(d));
  const record = {
    schema: STAGE_SCHEMA, status: 'running', error: undefined as string | undefined, split: tables.split as string, repositories: rows.map((r) => r.name),
    sample: null as null | { file: string; sha256: string; frozen: boolean; drawnSha256: string },
    dumpedFrom: {} as Record<string, string>, goModulesMissing: [] as { repo: string; module: string }[],
    subjects: Object.fromEntries(subjects.map((s) => [s, { status: 'pending' }])) as Record<string, SubjectResult>,
  };
  const save = () => fs.writeFileSync(at('stage.json'), `${JSON.stringify(record, null, 2)}\n`);
  save();

  // No switch that narrows the questions (answers/ask.ts), picks another tool build, or changes the oracle reaches a step.
  const env = { ...base };
  for (const k of ['ASK_REPOS', 'ASK_ONCE', 'CGQA_BUILD', 'CGQA_SUBJECT', 'ORACLE_EXCLUDE', 'ORACLE_DISABLE', 'ORACLE_SNAPSHOT', 'ORACLE_NPM_TREE']) delete env[k];
  const step = (label: string, cmd: string, args: string[], more: Partial<Step> = {}) => {
    console.log(`answers: ${label}`);
    const s = { label, cmd, args, cwd: qa, log: at('logs', `${label}.log`), ...more, env: { ...env, ...more.env } };
    const r = exec(s);
    if (r.status === 0) return null;
    const tail = fs.existsSync(s.log) ? fs.readFileSync(s.log, 'utf8').trim().split('\n').slice(-3).join(' | ').slice(-600) : '';
    return `${label}: ${r.error ?? `exit ${r.status}`}${tail ? `: ${tail}` : ''}`;
  };
  const must = (error: string | null) => { if (error) throw new Error(error); };
  const script = (name: string) => path.join(import.meta.dirname, name);
  const node = process.execPath;

  try {
    must(step('frozen-files', node, [script('sample-test.ts')]));

    // code-graph-rag falls back to tree-sitter without failing when a Go module is missing, so look before anything is indexed.
    if (subjects.includes('code-graph-rag') && base.CGQA_CGR_GO_FRONTEND !== 'treesitter') {
      const go = rows.filter((r) => r.language === 'go');
      if (go.length && !(base.CGQA_CGR_GO && base.CGQA_CGR_GOMODCACHE)) throw new Error(`Go modules for ${go.map((r) => r.name).join(', ')}: CGQA_CGR_GO and CGQA_CGR_GOMODCACHE are not both set, so code-graph-rag would index without its Go type checker`);
      const known: { repo: string; module: string }[] = json(path.join(run, 'manifest.json')).goModuleDownloadFailures ?? [];
      for (const r of go) {
        const copy = at('gomod', r.name);
        fs.mkdirSync(copy, { recursive: true });
        for (const { module, required } of goModules(path.join(run, 'repos', r.name), copy)) {
          const error = step(`gomod-${r.name}${module === '.' ? '' : `--${encodeURIComponent(module)}`}`, path.join(base.CGQA_CGR_GO, 'bin', 'go'), ['mod', 'download', 'all'], {
            cwd: path.join(copy, module), env: { GOMODCACHE: base.CGQA_CGR_GOMODCACHE, GOFLAGS: '-mod=mod', GOWORK: 'off', GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local' } });
          if (!error) continue;
          // The run itself went on without a nested module it could not download; the stage then does too, and says so.
          if (required || !known.some((k) => k.repo === r.name && k.module === module)) throw new Error(`Go modules for ${r.name} (${module}) are not in CGQA_CGR_GOMODCACHE, so code-graph-rag would index without its Go type checker: ${error}`);
          record.goModulesMissing.push({ repo: r.name, module });
        }
      }
      fs.rmSync(at('gomod'), { recursive: true, force: true });
    }

    // Any non-codegraph snapshot gives the same oracle pairs (PREREGISTRATION.md); code-graph-rag's is the documented one.
    const usable = (r: Row, s: string) => {
      const w = path.join(run, 'work', `w-${r.name}${workSuffix(s)}`);
      try { return !json(path.join(w, 'out-missing.json')).subjectFailed && fs.existsSync(path.join(w, 'snapshot.json')) ? w : null; } catch { return null; }
    };
    const sources = ['code-graph-rag', ...SUBJECT_NAMES.filter((s) => s !== 'codegraph' && s !== 'code-graph-rag')];
    // By name: the sample lists its inputs in the order the dumps are given.
    const byName = [...rows].sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const r of byName) {
      const from = sources.find((s) => usable(r, s));
      if (!from) throw new Error(`${r.name}: no snapshot to read the oracle pairs with (every non-codegraph subject failed it)`);
      const w = usable(r, from);
      record.dumpedFrom[r.name] = from;
      must(step(`dump-${r.name}`, node, [script('oracle-dump.ts'), path.join(w, 'repo'), scipPath(path.join(run, 'scip'), r.name, r.sha),
        ['typescript', 'javascript'].includes(r.language) ? 'ts' : r.language, path.join(w, 'snapshot.json'), at('dumps', `${r.name}.json`)], { env: { ORACLE_EXCLUDE: r.exclude.join(',') } }));
    }
    const drawn = at('drawn-sample.json');
    must(step('sample', node, [script('sample.ts'), corpusFile, DESCRIPTION, drawn, ...byName.map((r) => at('dumps', `${r.name}.json`))]));
    let sample = drawn;
    if (isHeldout) {
      const field = sampleDifference(json(drawn), json(frozenFile));
      if (field) throw new Error(`the drawn sample differs from ${path.basename(frozenFile)} in \`${field}\`: no question is asked (answers/PREREGISTRATION.md, Deviations)`);
      sample = at('sample.json');
      fs.copyFileSync(frozenFile, sample);
    }
    record.sample = { file: path.basename(sample), sha256: sha256(sample), frozen: isHeldout, drawnSha256: sha256(drawn) };
    save();
    const sampled = [...new Set((json(sample).items as { repo: string }[]).map((q) => q.repo))];

    for (const s of subjects) {
      const result = record.subjects[s];
      // index.ts goes on past a repository it cannot index and exits 0, so each index.json decides, not the exit status.
      const indexError = step(`index-${s}`, node, [script('index.ts'), s, path.join(run, 'repos'), at('scratch'), ...rows.map((r) => r.name)]);
      const notIndexed = sampled.filter((repo) => {
        const d = at('scratch', s, repo);
        try { return json(path.join(d, 'index.json')).ok !== true || !fs.existsSync(path.join(d, 'snapshot.json')); } catch { return true; }
      });
      // Killed by a signal or the time limit is this machine's failure as far as anyone can tell, not a result of the tool.
      const killed = notIndexed.filter((repo) => { try { return json(at('scratch', s, repo, 'index.json')).status === null; } catch { return true; } });
      // The stage may run in another image than the run did, so the build that indexed is checked, not only the run's.
      const built = isHeldout ? sampled.filter((repo) => !notIndexed.includes(repo) && json(at('scratch', s, repo, 'index.json')).version !== HELDOUT_BUILDS[s].version) : [];
      if (killed.length) Object.assign(result, { status: 'failed', error: `index-${s}: no index and no exit status for ${killed.join(', ')} (killed, timed out or never run)${indexError ? `: ${indexError}` : ''}` });
      else if (built.length) Object.assign(result, { status: 'failed', error: `index-${s}: ${built.join(', ')} indexed by another build than ${HELDOUT_BUILDS[s].version}` });
      else if (notIndexed.length) Object.assign(result, { status: 'not-indexed', notIndexed, ...(indexError ? { error: indexError } : {}) });
      else {
        const answers = at('captures', `${s}.json`); const score = at('scores', `${s}.json`);
        const error = step(`capture-${s}`, node, [script('capture.ts'), s, sample, at('scratch'), path.join(run, 'scip'), corpusFile, answers])
          ?? (isHeldout ? null : step(`score-${s}`, node, [script('score.ts'), sample, answers, at('scratch'), path.join(run, 'scip'), corpusFile, path.join(run, 'tables.json'), score], { stdout: at('scores', `${s}.md`) }));
        if (error) Object.assign(result, { status: 'failed', error });
        else if (isHeldout) {
          const { results } = json(answers);
          Object.assign(result, { status: 'captured', answers: sha256(answers), questions: results.length,
            ...(recorded ? { differ: differentAnswers(results, json(path.join(recorded, `${s}.json`)).results) } : {}) });
        } else Object.assign(result, { status: 'scored', answers: sha256(answers), score: sha256(score) });
      }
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
  const { values, positionals: [run, ...subjects] } = parseArgs({ allowPositionals: true, options: { recorded: { type: 'string' } } });
  if (!run) { console.error('usage: node answers/stage.ts <run dir> <subject>... [--recorded <captures dir>]'); process.exit(2); }
  try {
    const r = stage(path.resolve(run), subjects, spawnStep, process.env, { recorded: values.recorded ? path.resolve(values.recorded) : null });
    for (const [s, x] of Object.entries(r.subjects)) console.log(`answers: ${s}: ${x.status}${x.notIndexed ? ` (${x.notIndexed.join(', ')})` : ''}${x.differ ? `, ${x.differ.length} of ${x.questions} answers differ` : ''}`);
    if (r.status !== 'complete') { console.error(`answers: FAILED: ${r.error}`); process.exitCode = 1; }
  } catch (e) { console.error(`answers: ${(e as Error).message}`); process.exitCode = 2; }
}
