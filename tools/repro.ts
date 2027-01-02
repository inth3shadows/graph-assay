#!/usr/bin/env node
// Docker's entry point. Orchestration only: all scores come from the existing scorers.
import { fileURLToPath } from 'node:url';
import * as fs from 'node:fs';
import { adapterHash } from '../lib/provenance.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import { TAG, CANONICAL_SUBJECTS, NOISE_SUBJECTS } from '../lib/subjects/names.ts';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { CORPUS, readRepos, fetchRepos } from '../differential/builds.ts';
import { readPins } from '../lib/pins.ts';
import { config } from '../lib/config.ts';
import { maskRepo } from '../oracle/mask.ts';
import { finishRun, referenceText } from './finish.ts';
import { chains, readSettled, settledFile } from '../lib/settle.ts';
import { LANG, MODULES, QUIET_GIT, candidates, checkRow, download, excludeEnv, fetchCandidate, fetchModules, requireLimits, timeLimit, walk, type Outcome, type Passed, type Row, type Run } from './reference.ts';

const qa = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
// The corpus is read once: the usage and the selection come from the same rows.
// --corpus picks the preregistered file (default v1, the published 2026-12 run's corpus; that run, SPEC v7.0 over codegraph and
// code-graph-rag, reproduces from the results-2026-12 tag, not from this SPEC v8 tree; v4 is the next held-out
// set, #149; v3 stays runnable as registered, but its koa row is not blind for codegraph, corpus/ERRATA.md).
// `draw` is no file of rows: the candidates of one side of the draw, in drawn order (#108, tools/corpus-draw.ts).
const CORPORA = ['v1', 'v3', 'v4', 'draw'];
// Read before the option loop (the usage lists the chosen corpus's repos); given twice it is refused, not first- or last-wins,
// so a wrapper that appends --corpus never silently runs the other corpus.
const ci = args.indexOf('--corpus');
if (ci >= 0 && args.indexOf('--corpus', ci + 1) >= 0) throw new Error('--corpus given more than once');
const corpusName = ci < 0 ? 'v1' : args[ci + 1];
if (ci >= 0 && (!corpusName || corpusName.startsWith('--'))) throw new Error(`--corpus needs a value (${CORPORA.join(' or ')})`);
if (!CORPORA.includes(corpusName)) throw new Error(`--corpus: unknown ${corpusName} (use ${CORPORA.join(' or ')})`);
const CORPUS_FILE = corpusName === 'v1' ? CORPUS : path.join(path.dirname(CORPUS), `${corpusName}.txt`);
const fromDraw = corpusName === 'draw';
const corpusRepos = fromDraw ? [] : readRepos(CORPUS_FILE);
// --help says which split each repo is in (#58).
const names = (sp: string) => [...new Set(corpusRepos.filter((r) => r.split === sp).map((r) => r.name))].join('|');
// SPEC §10 (v8.0): a canonical run indexes every canonical subject (names.ts); bench/tables.ts --canonical tables them.
// A dev run of fewer subjects is a development run; the held-out split takes the canonical set only.
const CANONICAL = CANONICAL_SUBJECTS;
const usage = `usage: tools/repro.ts [--split dev | --split heldout --publish] [--repo dev: ${names('dev')}; heldout: ${names('heldout')}] [--subjects ${CANONICAL.join(',')}] [--out /results] [--corpus ${CORPORA.join('|')}, default v1] [--reference-only]\n  --split heldout is refused without --publish (held-out repos are indexed only for published tables, SPEC §9),\n  and --publish without it (a dev run is never a publication run);\n  --subjects defaults to ${CANONICAL.join(',')}, the canonical subjects (SPEC §10); a dev run may name fewer, which must include\n  ${NOISE_SUBJECTS.join(' and ')} (the noise gate reads their runs) and gives development tables; --split heldout takes the canonical set only\n  --corpus v4 also asks the answer track's questions, last, but not with --parts (answers/SCORING.md)\n  the compiler reference runs on every repository before any tool; --reference-only stops there and starts no tool, so it may read a\n  held-out split without --publish. A repository on which it fails is recorded in reference.json\n  --corpus draw --split discovery|heldout --passes N: the drawn candidates in order, until N of each language pass the check (#108); no tool\n  runs on the held-out side
  --stage S: one part of a run on its own, for a run whose parts have a container each (#388); it makes no table.
    fetch and reference start no tool, so they take a held-out row without --publish
    fetch      --repo R | --repo pycg   the source without the tools' config files, its npm packages and Go modules; the only stage with a network.
               A held-out row or a reserve (--split reserve) that GitHub no longer has is recorded as gone (#392)
    reference  --repo R --fetched DIR   the compiler reference on what that fetch left in DIR, which it only reads
    versions   --subjects S             one tool's version
    fixtures   --subjects S --fetched DIR   T1 and T3 of one tool; DIR is the fetch of pycg
  --parts DIR: the finish of a run whose parts had a container each (tools/finish.ts, #388). It starts no tool: it checks that the parts in DIR are one
    whole run and makes the tables from them; --split, --repo, --subjects and --corpus are the run's own. Not with --publish yet`;
if (args.includes('--help')) { console.log(usage); process.exit(0); }
const STAGES = ['fetch', 'reference', 'versions', 'fixtures'];
const given = new Set<string>();
const opts: Record<string, string> = { '--split': 'dev', '--out': '/results', '--corpus': 'v1', '--subjects': CANONICAL.join(',') };
// --publish is a bare flag (no value), read in place, so it never stands in for another option's value (#58).
let publish = false; let referenceOnly = false;
while (args.length) {
  const k = args.shift();
  if (k === '--publish') { publish = true; continue; }
  if (k === '--reference-only') { referenceOnly = true; continue; }
  const v = args.shift();
  if (!['--split', '--repo', '--out', '--subjects', '--corpus', '--passes', '--stage', '--fetched', '--parts'].includes(k) || !v || v.startsWith('--')) throw new Error(usage);
  opts[k] = v; given.add(k);
}
// Ctrl-C reaches every process of the terminal, but the kernel keeps it from process 1: the tool would end, and the run would go on and score it as a failure
if (process.pid === 1 && process.stdin.isTTY) throw new Error('process 1 of a container with a terminal: Ctrl-C would end the tool and not this run. Start it with docker run --init, or without -t');
const split = opts['--split'];
// One stage of a run (#388). fetch and reference start no tool, so like --reference-only they may read a held-out row without
// --publish; versions and fixtures start one tool and see no repository of the corpus.
const stage = opts['--stage']; const SPLITS = fromDraw ? ['discovery', 'heldout'] : ['dev', 'heldout', ...(stage === 'fetch' || stage === 'reference' ? ['reserve'] : [])]; const forTool = stage === 'versions' || stage === 'fixtures'; const forPycg = stage === 'fetch' && opts['--repo'] === 'pycg';
if (stage) {
  if (!STAGES.includes(stage)) throw new Error(`--stage: unknown ${stage} (use ${STAGES.join(', ')})`);
  if (fromDraw) throw new Error('--stage is for a registered corpus: the drawn candidates are walked in one run');
  if (publish) throw new Error('--stage takes no --publish: one stage of a run publishes nothing');
  if (referenceOnly) throw new Error('--stage takes no --reference-only: use --stage reference');
  if (forTool && (given.has('--repo') || given.has('--split'))) throw new Error(`--stage ${stage} reads no repository of the corpus: it takes no --repo and no --split`);
  if (forTool && (!given.has('--subjects') || opts['--subjects'].includes(','))) throw new Error(`--stage ${stage} takes one tool: --subjects S`);
  if (forPycg && given.has('--split')) throw new Error('--stage fetch --repo pycg takes no --split: PyCG is no row of the corpus');
  if (!forTool && given.has('--subjects')) throw new Error(`--stage ${stage} starts no tool: it takes no --subjects`);
  if (!forTool && !given.has('--repo')) throw new Error(`--stage ${stage} takes one repository: --repo R`);
  const reads = stage === 'reference' || stage === 'fixtures';
  if (reads && !given.has('--fetched')) throw new Error(`--stage ${stage} needs --fetched DIR, what --stage fetch left`);
  if (!reads && given.has('--fetched')) throw new Error(`--stage ${stage} takes no --fetched`);
  if (reads && /^(?!\.\.(\/|$))/.test(path.relative(opts['--fetched'], opts['--out']))) throw new Error('--out is inside --fetched, which a stage only reads');
} else if (given.has('--fetched')) throw new Error('--fetched is for --stage reference and --stage fixtures');
const parts = opts['--parts'] ? path.resolve(opts['--parts']) : null;
if (parts) {
  if (stage || referenceOnly) throw new Error(`--parts takes no ${stage ? '--stage' : '--reference-only'}: it finishes a whole run`);
  if (fromDraw) throw new Error('--parts is for a registered corpus: the drawn candidates are walked in one run');
  // The parts do not say yet how their containers were cut off from each other, and a published table has to rest on that.
  if (split === 'heldout' || publish) throw new Error('--parts takes no held-out run yet: nothing checks how its containers were set up (#388)');
  if (/^(?!\.\.(\/|$))/.test(path.relative(parts, path.resolve(opts['--out'])))) throw new Error('--out is inside --parts, which the finish only reads');
}
if (!SPLITS.includes(split)) throw new Error(`Unknown split: ${split} (use ${SPLITS.join(' or ')})`);
if (referenceOnly && publish) throw new Error('--reference-only runs no tool, so there is nothing to publish: leave out --publish');
if (referenceOnly && opts['--subjects'] !== CANONICAL.join(',')) throw new Error('--reference-only takes no --subjects: it starts no tool');
if (!fromDraw && opts['--passes']) throw new Error('--passes is for --corpus draw: a registered corpus names its rows');
if (fromDraw) {
  if (!/^[1-9]\d*$/.test(opts['--passes'] ?? '')) throw new Error('--corpus draw needs --passes N: how many candidates of each language must pass');
  if (opts['--repo']) throw new Error('--corpus draw takes no --repo: nobody picks a candidate');
  if (split === 'heldout' && !referenceOnly) throw new Error('no tool runs on the held-out side of the draw before a corpus registers its rows (SPEC §9): use --reference-only');
}
if (split === 'heldout' && !publish && !referenceOnly && !stage) throw new Error('The heldout split is reserved for publication: pass --publish together with --split heldout.');
if (publish && split !== 'heldout') throw new Error('--publish applies only to --split heldout: a dev run is never a publication run.');
// Rows whose reference failed are settled between runs (SPEC §8, #392), and only the host script keeps count of the runs.
if (publish && !fromDraw && readRepos(CORPUS_FILE, 'reserve').length) throw new Error(`corpus ${corpusName} registers reserves: its held-out run is one of tools/repro-host.ts, which starts no tool on it yet (#388)`);
// v3's held-out set is superseded: its koa row is not blind for codegraph (corpus/ERRATA.md). Dev runs on v3 stay possible.
if (publish && corpusName === 'v3') throw new Error('--corpus v3 is not published: v4 supersedes its held-out set (corpus/ERRATA.md); use --corpus v4.');
const subjects = opts['--subjects'].split(',').map((s) => s.trim()).filter(Boolean);
// The reproduction image holds the canonical subjects only; a subject outside them (codegraphcontext, #373) is unknown to it.
const unknown = subjects.filter((s) => !CANONICAL.includes(s));
if (unknown.length || !subjects.length || new Set(subjects).size !== subjects.length) throw new Error(`--subjects: ${unknown.length ? `unknown ${unknown.join(', ')}` : 'empty or repeated'} (use ${CANONICAL.join(', ')})`);
// The tables' noise gate counts strata over codegraph's and code-graph-rag's runs (SPEC §9, bench/tables.ts): without one of
// them the tables step would fail, after every index.
const lacking = NOISE_SUBJECTS.filter((s) => !subjects.includes(s));
if (lacking.length && split === 'dev' && !stage) throw new Error(`--subjects must include ${lacking.join(', ')}: the tables' noise gate reads the runs of ${NOISE_SUBJECTS.join(' and ')}`);
const canonical = [...subjects].sort().join() === [...CANONICAL].sort().join();
// Held-out repos are indexed only for published tables (SPEC §9), once: a held-out run indexes every canonical subject, so one
// blind run measures them all (SPEC §10); a run of fewer publishes none.
if ((split === 'heldout' || fromDraw) && !canonical) throw new Error(`--${fromDraw ? 'corpus draw' : 'split heldout'} runs the canonical subjects only, all of them (${CANONICAL.join(', ')}); got: ${subjects.join(', ')} (the published SPEC v7.0 run of codegraph and code-graph-rag reproduces from the results-2026-12 tag)`);
// SPEC §8: the rows of a held-out run are those of the corpus file after the replacements in its committed record. A stage goes by the file alone: the
// host script, which has worked out the rows itself, asks for a reserve as one.
const settled = split === 'heldout' && !stage && !fromDraw ? readSettled(CORPUS_FILE, readRepos(CORPUS_FILE, ['heldout', 'reserve'])) : null;
let repos = forTool || forPycg ? [] : (split === 'reserve' ? readRepos(CORPUS_FILE, 'reserve') : settled ? settled.rows.map((r) => ({ ...r, split: 'heldout' })) : corpusRepos).filter((r) => r.split === split && (!opts['--repo'] || r.name === opts['--repo']));
if (!fromDraw && !forTool && !forPycg && !repos.length) throw new Error(`Unknown ${split} repo: ${opts['--repo']}`);
const seconds = timeLimit();
const limits = fromDraw ? requireLimits(seconds) : null;
const drawn = fromDraw ? candidates(qa, split as 'discovery' | 'heldout') : null;
// An npm entry installs from its frozen lock (docker/<name>-package-lock.json); fail before fetching or indexing anything.
const lockOf = (r) => path.join(qa, 'docker', `${r.name}-package-lock.json`);
const noLock = repos.filter((r) => r.setup === 'npm' && !fs.existsSync(lockOf(r))).map((r) => r.name);
if (noLock.length) throw new Error(`No frozen npm lock for ${noLock.join(', ')}: add docker/<name>-package-lock.json`);
// An empty or truncated lock is refused too, not handed to npm mid-run (#58).
for (const r of repos.filter((x) => x.setup === 'npm')) {
  const f = `docker/${r.name}-package-lock.json`;
  let text; try { text = fs.readFileSync(lockOf(r), 'utf8'); } catch (e) { throw new Error(`The frozen npm lock for ${r.name} cannot be read (${e.code ?? e.message}): ${f}`); }
  let lock; try { lock = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { throw new Error(`The frozen npm lock for ${r.name} is not JSON (${e.message}): ${f}`); }
  // npm ci installs a v2 or v3 lock from its packages map. A map with no entry beyond the root ("") installs
  // nothing, which no npm-setup repo means (PR #107 review F1, F4, round 2).
  const pk = lock?.packages;
  if (![2, 3].includes(lock?.lockfileVersion) || typeof pk !== 'object' || pk === null || Array.isArray(pk) || !Object.keys(pk).some((k) => k !== ''))
    throw new Error(`The frozen npm lock for ${r.name} is not a valid package-lock: it needs lockfileVersion 2 or 3 and a non-empty packages map: ${f}`);
}
const out = path.resolve(opts['--out']);
// The image runs as uid 1000 (#10): an output dir it cannot read, create or write fails here, with the fix, not
// mid-run. Nothing is writable at /results unless a host directory is mounted there, so a run that forgot the
// mount fails too, instead of writing into a container --rm deletes (round 2, B4, B5).
try {
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`Output must be empty (prevents mixing runs): ${out}`);
  fs.mkdirSync(out, { recursive: true });
  fs.accessSync(out, fs.constants.W_OK);
} catch (e) {
  if (!['EACCES', 'EPERM', 'EROFS'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
  throw new Error(`Output ${out} is not writable by uid ${process.getuid?.()} (${(e as NodeJS.ErrnoException).code}): bind-mount a writable host directory at ${out} (-v "$PWD/repro-results:${out}") and run the image with --user "$(id -u):$(id -g)", so it writes as that directory's owner`);
}
for (const d of ['logs', 'work', 'scip', 't1', 't3']) fs.mkdirSync(path.join(out, d));
if (settled) fs.copyFileSync(settledFile(CORPUS_FILE), path.join(out, `settled-${corpusName}.json`));
const env = { ...process.env, ORACLE_WORK: path.join(out, 'work'), ORACLE_SCIP_CACHE: path.join(out, 'scip'),
  PYCG_DIR: path.join(out, 'pycg'), ORACLE_SHOW: '0', CODEGRAPH_KERNEL: '0', GRAPH_ASSAY_ONE_CONTAINER: '1' };
// A stage's Go modules for the reference are in the fetch's directory, not in this machine's cache.
const fetched = stage === 'fetch' ? out : given.has('--fetched') ? path.resolve(opts['--fetched']) : null;
if (fetched) Object.assign(env, { ORACLE_GOMODCACHE: path.join(fetched, 'modules', 'reference'), PYCG_DIR: path.join(fetched, 'pycg') });
// Never inherit oracle switches that could change the scores or select a stale snapshot. CGQA_BUILD would make oracle/run.sh
// index another build than the default one the versions step, T1 and T3 read, and one value for every non-codegraph subject (#162).
for (const k of ['ORACLE_DISABLE', 'ORACLE_MODE', 'ORACLE_LANG', 'ORACLE_SNAPSHOT', 'ORACLE_REDACT', 'ORACLE_EXCLUDE_FILE', 'ORACLE_STEP', 'ORACLE_SCORE_SECONDS', 'ORACLE_SCORE_HEAP', 'CGQA_BUILD', 'GRAPH_ASSAY_INDEX_RO']) delete env[k];
if (process.env.CGQA_BUILD) console.error(`repro: warning: CGQA_BUILD (${process.env.CGQA_BUILD}) is ignored: a reproduction run measures each subject's default build`);

// With stdout set, the step's stdout goes to that file alone and its log holds stderr, so a warning cannot corrupt output that is parsed (#162).
function run(cmd, argv, label, { cwd = qa, extra = {}, allowedExitCodes = [0], stdout = null } = {}) {
  console.log(`repro: ${label}`);
  const log = path.join(out, 'logs', `${label}.log`);
  const fd = fs.openSync(log, 'w');
  let r;
  try {
    const ofd = stdout ? fs.openSync(stdout, 'w') : fd;
    try { r = spawnSync(cmd, argv, { cwd, env: { ...env, ...extra }, stdio: ['ignore', ofd, fd] }); }
    finally { if (ofd !== fd) fs.closeSync(ofd); }
  } finally { fs.closeSync(fd); }
  // `timeout -k` kills itself with the step it could not end: 137, as a shell gives it
  const status = r.status ?? (r.signal === 'SIGKILL' ? 137 : null);
  if (!allowedExitCodes.includes(status)) {
    // the stdout file's tail too when the step has one: whatever it printed there is not in the log (#165)
    for (const f of stdout ? [stdout, log] : [log]) console.error(fs.readFileSync(f, 'utf8').trim().split('\n').slice(-12).join('\n'));
    throw new Error(`${label}: ${r.error?.message ?? `exit ${r.status}, signal ${r.signal}`} (log: ${log}${stdout ? `, stdout: ${stdout}` : ''})`);
  }
  const last = fs.readFileSync(stdout ?? log, 'utf8').trim().split('\n').pop();
  if (last) console.log(last);
  return status as number;
}
const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
// Every labelled item is from a dev repo, so a held-out table carries the dev sample's noise rates; it says so (#58).
const note = `Oracle noise is recomputed from the committed labels snapshot (labels/data/); no labeller runs here, and it covers the whole labelled sample whatever --repo selects.${split === 'heldout' ? ' The labelled sample is drawn from the dev split only: these held-out tables carry its noise rates.' : ''}`;
// SPEC §10 run identity beyond the per-file hashes: corpus version, effective subject timeout,
// expectation schema and labelling protocol (each oracle output records its position encodings).
const manifest: Record<string, any> = { schema: 'graph-assay/repro@1', spec: SPEC_VERSION, snapshotSchema: 'graph-assay/snapshot@1', expectationSchema: 'graph-assay/expect@1',
  corpus: drawn?.identity ?? { file: path.relative(qa, CORPUS_FILE), sha256: hash(CORPUS_FILE) }, split: forTool || forPycg ? null : split, publish, subjectTimeoutMs: 600_000,
  ...(stage ? { stage } : {}), referenceOnly, referenceTimeoutMs: seconds * 1000, ...(limits ? { passes: Number(opts['--passes']), limits } : {}),
  labellingProtocol: hash(path.join(qa, 'labels', 'protocol.json')),
  adapters: Object.fromEntries((referenceOnly || (stage && !forTool) ? [] : subjects).map((name) => [name, adapterHash(name)])), canonical: canonical && !fromDraw && !referenceOnly && !stage,
  started: new Date().toISOString(), platform: { os: os.release(), arch: os.arch(), node: process.version },
  repos, ...(settled ? { settled: { record: { file: path.relative(qa, settledFile(CORPUS_FILE)), sha256: hash(settledFile(CORPUS_FILE)) }, replaced: chains(settled.replaced) } } : {}),
  pycg: readPins().PYCG_COMMIT, noise: note, files: {}, status: 'running' };
// Include actual scorer/input bytes: Docker context intentionally excludes the host's .git.
for (const dir of ['lib', 'oracle', 'bench', 'benchmarks', 'fixtures', 'schema', 'corpus', 'docker', 'labels', 'metamorphic', 'answers']) {
  const walk = (d) => {
    for (const e of fs.readdirSync(path.join(qa, d), { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile()) manifest.files[f] = hash(path.join(qa, f));
    }
  };
  walk(dir);
}
for (const f of ['Dockerfile', 'pins.env', 'SPEC.md', 'tools/repro.ts', 'tools/reference.ts', 'tools/finish.ts', 'tools/repro-host.ts', 'tools/corpus-draw.ts', 'differential/builds.ts', 'differential/modes.ts', 'differential/package.json', 'tools/package.json']) manifest.files[f] = hash(path.join(qa, f));
// Written beside and renamed, so a full disk never truncates the status already saved.
const save = () => {
  const file = path.join(out, 'manifest.json');
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`); fs.renameSync(`${file}.tmp`, file);
};
save();
// Every row's outcome, saved as it comes: a run that stops keeps the attempts it made (SPEC §9).
const outcomes: Outcome[] = [];
const REFERENCE = path.join(out, 'reference.json');
const saveOutcomes = () => {
  // written beside and renamed, so a full disk never truncates the outcomes already saved
  fs.writeFileSync(`${REFERENCE}.tmp`, referenceText(SPEC_VERSION, manifest.corpus, split, outcomes)); fs.renameSync(`${REFERENCE}.tmp`, REFERENCE);
  manifest.reference = { file: 'reference.json', sha256: hash(REFERENCE) }; save();
};
// SPEC §11 (#169): the tool config files oracle/run.sh removed from this repo's clone; the same for the reference and every subject.
const recordMasked = (repo: string, workDir: string) => {
  const masked = fs.readFileSync(path.join(out, 'work', workDir, 'masked.txt'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const seen = (manifest.masked ??= {})[repo];
  if (seen && JSON.stringify(seen) !== JSON.stringify(masked)) throw new Error(`${repo}: subjects masked different files`);
  manifest.masked[repo] = masked; save();
};
const record = (o: Outcome) => {
  outcomes.push(o); saveOutcomes();
  if (o.calls !== undefined) recordMasked(o.name, `w-${o.name}-reference`);
  if (o.outcome === 'failed') console.error(`repro: the reference check failed on ${o.name}: ${o.reason}`);
};
const check: Run = { out, caches: { scip: env.ORACLE_SCIP_CACHE, modules: fetched ? path.join(fetched, 'modules', 'reference') : config.goModCache }, step: run, seconds, record };

function readVersions(): void {
  // Each subject's version with the reason when there is none (#138): versionErrors is keyed like versions. Only stdout is
  // parsed (logs/versions.json): on a host, importing the adapters prints Node 22's SQLite ExperimentalWarning to stderr (#162).
  const versionsJson = path.join(out, 'logs', 'versions.json');
  if (referenceOnly || stage === 'reference') {
    run('node', ['-e', `console.log(JSON.stringify({tools:(await import('./lib/manifest.ts')).tools()}))`], 'versions', { stdout: versionsJson });
    manifest.versions = { tools: JSON.parse(fs.readFileSync(versionsJson, 'utf8')).tools };
  } else {
  run('node', ['-e', `const {SUBJECTS}=await import('./lib/subjects/index.ts');const cgr=await import('./lib/subjects/code-graph-rag.ts');const go=cgr.goVersionInfo();let goSetupError=null;try{cgr.goSetup('/nonexistent')}catch(e){goSetupError=e.message};const vi=await Promise.all(${JSON.stringify(subjects.map((s) => [s === 'codegraph' ? s : TAG[s], s]))}.map(async([k,n])=>[k,await SUBJECTS[n].versionInfo(n==='codegraph'?(await import('./lib/config.ts')).config.codegraphBuild:undefined)]));console.log(JSON.stringify({...Object.fromEntries(vi.map(([k,i])=>[k,i.version])),versionErrors:Object.fromEntries(vi.filter(([,i])=>i.error).map(([k,i])=>[k,i.error])),cgrGo:go.version,cgrGoError:go.error,cgrGoSetupError:goSetupError,cgrGoFrontend:cgr.goFrontendSetting(),cgrGoFrontendEnv:process.env.CGQA_CGR_GO_FRONTEND??null,tools:(await import('./lib/manifest.ts')).tools()}))`], 'versions', { stdout: versionsJson });
  {
    const { versionErrors = {}, cgrGoError, cgrGoSetupError, ...versions } = JSON.parse(fs.readFileSync(versionsJson, 'utf8'));
    // A Go setting code-graph-rag's adapter refuses (CGQA_CGR_GO without CGQA_CGR_GOMODCACHE) would fail its first index after the
    // fetch; any run that measures it fails here instead (#165).
    if (cgrGoSetupError && subjects.includes('code-graph-rag')) { manifest.versions = versions; throw new Error(cgrGoSetupError); }
    // Under exactly `treesitter` the adapter puts no Go on PATH: a toolchain it read is not the run's (#165).
    const unusedGo = process.env.CGQA_CGR_GO_FRONTEND === 'treesitter';
    if (unusedGo && versions.cgrGo) { manifest.versionNotes = { cgrGo: `${versions.cgrGo} (unused: CGQA_CGR_GO_FRONTEND=treesitter)` }; versions.cgrGo = null; }
    manifest.versions = versions;
    // A canonical or published run whose measured subject has no version is not reproducible: it fails here, before any
    // index, with the adapter's reason. A development run records the reason and goes on.
    const unread = subjects.map((s) => (s === 'codegraph' ? s : TAG[s])).filter((k) => !versions[k]);
    // CGQA_CGR_GO names the Go toolchain code-graph-rag's type checker uses: set but unreadable, it is a missing version too (unset stays null, no error).
    // With the checker off (CGQA_CGR_GO_FRONTEND exactly `treesitter`, as code-graph-rag matches it: `TreeSitter` is its default, auto) the
    // adapter puts no Go on PATH (goSetup), so none is required; the reason is kept as a note (#162).
    if (cgrGoError && subjects.includes('code-graph-rag')) {
      if (!unusedGo) { unread.push('cgrGo'); versionErrors.cgrGo = cgrGoError; }
      else { manifest.versionNotes = { cgrGo: `${cgrGoError} (unused: CGQA_CGR_GO_FRONTEND=treesitter)` }; save(); }
    }
    if (unread.length) {
      const why = (k) => versionErrors[k] ?? 'the version is empty';
      if (canonical || publish || stage) throw new Error(`versions: no version for ${unread.map((k) => `${k} (${why(k)})`).join('; ')}`);
      manifest.versionErrors = Object.fromEntries(unread.map((k) => [k, why(k)]));
      console.error(`repro: warning: no version for ${unread.map((k) => `${k} (${why(k)})`).join('; ')}; a development run goes on, the manifest records why`);
      save();
    }
  }
  }
}
/** The rows at their pins, npm rows set up from their frozen locks. */
function fetchSources(): string[] {
  const dirs = fetchRepos(path.join(out, 'repos'), repos);
  // Every repo is set up before any is indexed, so a failed npm ci stops the run before it indexes anything (#58).
  for (const [i, r] of repos.entries()) if (r.setup === 'npm') {
    fs.copyFileSync(lockOf(r), path.join(dirs[i], 'package-lock.json'));
    run('npm', ['ci', '--ignore-scripts', '--git=git', '--no-audit', '--no-fund'], `setup-${r.name}`, { cwd: dirs[i] });
  }
  return dirs;
}
const fetchPycg = () => fetchRepos(out, [{ name: 'pycg', url: 'https://github.com/vitsalis/PyCG.git', sha: manifest.pycg }]);
// code-graph-rag's Go type checker runs offline: fetch the modules into its cache first, from a copy of
// every go.mod and go.sum (the root's and each nested module's, e.g. docs/go.mod) so the indexed checkout
// is not touched. The copy keeps the tree's paths,
// so a nested module's `replace x => ../` still finds its target's go.mod. One `go mod download all` per
// module, in that module's directory. With the checker off (CGQA_CGR_GO_FRONTEND=treesitter) nothing
// reads the cache, so the download is skipped.
const cgrCache = process.env.CGQA_CGR_GO_FRONTEND === 'treesitter' ? undefined : process.env.CGQA_CGR_GOMODCACHE;
function fetchCgrModules(r: Row, dir: string, cache: string): void {
  const mod = fs.mkdtempSync(path.join(os.tmpdir(), `gomod-${r.name}-`));
  try {
    // Copy every go.mod and go.sum at its path (every directory but .git; symlinks are not followed, the repo
    // is untrusted, SECURITY.md), so any module's local `replace` target is in the copy wherever it lives.
    const found: string[] = [];
    const walk = (rel: string) => {
      for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const child = path.join(rel, e.name);
        if (e.isDirectory()) { if (e.name !== '.git') walk(child); continue; }
        if (!e.isFile() || (e.name !== 'go.mod' && e.name !== 'go.sum')) continue;
        fs.mkdirSync(path.join(mod, rel), { recursive: true });
        fs.copyFileSync(path.join(dir, child), path.join(mod, child));
        if (e.name === 'go.mod') found.push(rel);
      }
    };
    walk('.');
    // Download only the modules go would build: none under vendor/, testdata/, node_modules/ or a directory
    // starting with . or _ (go skips those when matching packages).
    const skipped = (m: string) => m !== '.' && m.split(path.sep).some((d) => /^[._]/.test(d) || ['vendor', 'testdata', 'node_modules'].includes(d));
    // Without a root go.work the oracle indexes the root module only, so a nested module's failure is recorded
    // in the manifest and the run goes on: only its own files, which are not scored, lose type information.
    // With a root go.work (oracle/run.sh honours it, so any module may be indexed), go.work is not parsed here:
    // every module is downloaded, skipped directories included, and every failure stops the run, like the root module's.
    // A fetch stage records such a failure as `needed`, and the finish refuses the run (#388). Each module
    // resolves on its own (GOWORK=off), as the root always did; no corpus Go row has a go.work (2026-12-04).
    const work = (() => { try { return fs.lstatSync(path.join(dir, 'go.work')).isFile(); } catch { return false; } })();
    for (const m of found.filter((m) => work || !skipped(m)).sort()) {
      const label = m === '.' ? `gomod-${r.name}` : `gomod-${r.name}--${encodeURIComponent(m)}`;
      const opts = { cwd: path.join(mod, m), extra: { GOMODCACHE: cache, GOFLAGS: '-mod=mod', GOWORK: 'off' } };
      const go = () => { run('go', ['mod', 'download', 'all'], label, opts); };
      const timed = () => { run('timeout', ['-k', '30', String(MODULES), 'go', 'mod', 'download', 'all'], label, opts); };
      let failed: Error | null = null;
      // A drawn candidate is measured as it comes, so a module nobody can have is recorded there; a registered row's is not expected.
      // A fetch stage records it too: the reference comes after it, and the row needs that outcome whatever this tool can have.
      if (fromDraw || stage) failed = download(check, label, cache, timed);
      else if (m === '.' || work) go();
      else try { go(); } catch (e) { failed = e as Error; }
      if (!failed) continue;
      (manifest.goModuleDownloadFailures ??= []).push({ repo: r.name, module: m, log: `logs/${label}.log`, ...(stage && (m === '.' || work) ? { needed: true } : {}) }); save();
      console.warn(`repro: ${label}: ${m === '.' ? 'root' : 'nested'} module download failed, going on (${failed.message}); recorded in manifest.json`);
    }
  } finally { fs.rmSync(mod, { recursive: true, force: true }); }
}
/** T1 (replay and PyCG) and T3 of each subject. */
function runFixtures(): void {
  for (const [subj, tag] of subjects.map((s) => [s, TAG[s]])) {
    for (const [kind, script] of [['replay', 'fixtures/replay.mts'], ['pycg', 'benchmarks/pycg.ts']]) {
      const json = path.join(out, 't1', `${kind}-${tag}.json`);
      run('node', [script, '--subject', subj, 'default', ...(kind === 'replay' && subj === 'codegraph' ? ['--canary'] : []), '--json', json], `${kind}-${tag}`);
      // PyCG exits 1 on an ERROR snippet (the run then fails above); this re-check also refuses an empty or errored JSON, so no partial T1 is published.
      const data = JSON.parse(fs.readFileSync(json, 'utf8'));
      if (!data.results.length || data.results.some((r) => r.error || r.verdict === 'ERROR')) throw new Error(`${kind}-${tag}: incomplete T1 results`);
    }
  }
  for (const [subj, tag] of subjects.map((s) => [s, TAG[s]])) {
    run('node', ['metamorphic/run.ts', '--subject', subj, 'default', 'fixtures', '--relations', 'decoy,shift,repeat', '--json', path.join(out, 't3', `meta-${tag}.json`)],
      `t3-${tag}`, { allowedExitCodes: [0, 1] });
  }
}
/** `--stage fetch`: all that a later stage reads from the network, in `out`. No tool and no indexer runs. */
function fetchStage(): void {
  if (forPycg) { fetchPycg(); manifest.fetched = { name: 'pycg', sha: manifest.pycg }; return; }
  const [row] = repos;
  if (split !== 'dev') {
    Object.assign(process.env, QUIET_GIT); const got = fetchCandidate(path.join(out, 'repos'), row);
    // the row's outcome, not a failure of the fetch: the host script records it (SPEC §8)
    if ('gone' in got) { fs.mkdirSync(path.join(out, 'modules', 'reference'), { recursive: true }); manifest.gone = { name: row.name, sha: row.sha, reason: `it cannot be fetched: ${got.gone}` }; return; }
  }
  const [dir] = fetchSources();
  // oracle/run.sh takes them out of its own clone too; here they leave the files a tool's container is given
  manifest.masked = { [row.name]: maskRepo(dir) };
  // there for every language: a stage that only reads this directory cannot make it
  fs.mkdirSync(path.join(out, 'modules', 'reference'), { recursive: true });
  const modules = row.language === 'go' ? fetchModules(check, row, dir) : undefined;
  if (row.language === 'go' && cgrCache) {
    // with what the image's cache holds, the type checker's own modules: the tool gets one cache
    const cache = path.join(out, 'modules', 'cgr'); if (fs.existsSync(cgrCache)) fs.cpSync(fs.realpathSync(cgrCache), cache, { recursive: true });
    fetchCgrModules(row, dir, cache);
  }
  fs.rmSync(path.join(out, 'work'), { recursive: true, force: true }); // the clone the modules were read from
  manifest.fetched = { name: row.name, sha: row.sha, ...(modules ? { modules } : {}) };
}
/** Throws unless `--fetched` is the finished fetch of that repository, for this corpus and SPEC. */
function requireFetched(name: string, sha: string): { modules?: Outcome['modules'] } {
  const refuse = (why: string) => new Error(`${fetched}: not a finished fetch of ${name} (${why})`);
  let m: any; try { m = JSON.parse(fs.readFileSync(path.join(fetched!, 'manifest.json'), 'utf8')); } catch (e) { throw refuse((e as Error).message); }
  // only a fetch writes `fetched`
  for (const [what, is, want] of [['status', m?.status, 'complete'], ['spec', m?.spec, SPEC_VERSION], ['corpus', m?.corpus?.sha256, manifest.corpus.sha256],
    ['repository', m?.fetched?.name, name], ['commit', m?.fetched?.sha, sha]]) if (is !== want) throw refuse(`${what}: ${is ?? 'none'}, not ${want}`);
  return m.fetched;
}
/** `--stage reference`: a failure is the row's outcome, in reference.json, and the stage is complete. */
function referenceStage(): void {
  const [row] = repos; const { modules } = requireFetched(row.name, row.sha);
  saveOutcomes(); checkRow(check, row, path.join(fetched!, 'repos', row.name), { modules });
}

main: try {
  // Fail early with the exact Docker namespace requirement, before fetching the corpus. The finish starts nothing that needs it.
  if (!parts) run('unshare', ['-rn', 'true'], 'namespace-check');
  if (!parts && stage !== 'fetch' && stage !== 'fixtures') readVersions();
  // SPEC §8, §9 (#108): the reference on every row before any tool starts on one. `measured` is what is left for the tools.
  if (stage) {
    ({ fetch: fetchStage, reference: referenceStage, versions: () => {}, fixtures: () => { requireFetched('pycg', manifest.pycg); runFixtures(); } })[stage]!();
    manifest.status = 'complete'; save();
    console.log(`repro: complete — stage ${stage} of ${opts['--repo'] ?? subjects[0]}; no table is made`);
    break main;
  }
  let measured: Passed[]; const finished = parts ? finishRun(parts, { spec: SPEC_VERSION, corpus: manifest.corpus, split, publish, subjects, rows: repos, pycg: manifest.pycg, referenceTimeoutMs: manifest.referenceTimeoutMs, files: manifest.files }) : null;
  if (finished) {
    outcomes.push(...finished.outcomes); const { versions, versionNotes, masked, goModuleDownloadFailures } = finished;
    Object.assign(manifest, { versions, ...(Object.keys(versionNotes).length ? { versionNotes } : {}), masked, ...(goModuleDownloadFailures.length ? { goModuleDownloadFailures } : {}), parts: { ...finished.run, made: finished.parts } });
  }
  saveOutcomes();
  if (finished) {
    finished.layOut(out); measured = finished.measured.map((row) => ({ row, dir: path.join(out, 'repos', row.name) }));
  } else if (drawn) {
    Object.assign(process.env, QUIET_GIT);
    console.log(`repro: check drawn ${split} candidates until ${manifest.passes} of each language pass`);
    measured = walk(check, drawn.rows, manifest.passes);
    repos = measured.map((x) => x.row); manifest.repos = repos; save();
  } else {
    console.log(`repro: fetch pinned ${split} corpus`);
    const dirs = fetchSources();
    measured = repos.map((row, i) => checkRow(check, row, dirs[i])).filter((x) => x !== null);
  }
  if (referenceOnly) {
    manifest.status = 'complete'; save();
    console.log(`repro: complete — the reference alone on ${outcomes.length} ${split} repo(s), ${outcomes.filter((o) => o.outcome === 'passed').length} passed; no tool was started; ${REFERENCE}`);
    break main;
  }
  // A registered row the reference failed on is not run (SPEC §8). A canonical table needs every row, so a held-out run ends here, with no
  // row used up; a dev run goes on, and its tables are development tables that name the row.
  const notRun = drawn ? [] : [...outcomes.filter((o) => o.outcome === 'failed').map((o) => ({ repo: o.name, reason: o.reason })), ...(finished?.unscored ?? [])];
  if (notRun.length) {
    manifest.notRun = notRun; manifest.canonical = false; save();
    const which = notRun.map((x) => `${x.repo} (${x.reason})`).join('; ');
    if (split === 'heldout') throw new Error(`the reference failed on ${which}: a held-out table needs every row (SPEC §8), so no tool was started`);
    if (!measured.length) throw new Error(`the reference failed on ${which}: no row is left`);
  }
  if (!finished) for (const { row: r, dir } of measured) {
    if (r.language === 'go' && cgrCache) fetchCgrModules(r, dir, cgrCache);
  }
  if (!finished) for (const { row: r, dir } of measured) {
    for (const subj of subjects) {
      run('bash', ['oracle/run.sh', r.name, dir, LANG[r.language]],
        `oracle-${r.name}-${subj}`, { extra: { CGQA_SUBJECT: subj, ...excludeEnv(out, r) } });
      recordMasked(r.name, subj === 'codegraph' ? `w-${r.name}` : `w-${r.name}-${subj}`);
    }
  }
  if (!finished) { fetchPycg(); runFixtures(); }
  // The corpus file lists only the repos this run indexed, so a --repo subset's tables cover that subset, never the whole split.
  // Named for its corpus beyond v1 (corpus-v3.txt, corpus-v4.txt), so the tables' heading and `corpus` field say which corpus (SPEC §12);
  // v1 keeps corpus.txt, as the published reproduction wrote it.
  const corpus = path.join(out, corpusName === 'v1' ? 'corpus.txt' : `corpus-${corpusName}.txt`);
  fs.writeFileSync(corpus, repos.map((r) => [r.name, r.url, r.sha, r.language, r.license, r.split, r.category, r.setup, r.exclude.length ? r.exclude.join(',') : '-'].join(' ')).join('\n') + '\n');
  const data = path.join(qa, 'labels', 'data');
  const samples = fs.readdirSync(data).sort().flatMap((d) => [path.join(data, d, 'items.jsonl'), path.join(data, d)]);
  run('node', ['labels/noise.ts', ...samples, '--protocol', path.join(qa, 'labels', 'protocol.json'), '--json', path.join(out, 'noise.json')], 'noise');
  run('node', ['bench/tables.ts', ...(manifest.canonical ? ['--canonical'] : [...(notRun.length ? [] : ['--strict']), '--subjects', subjects.join(',')]), '--corpus', corpus, '--split', split, '--t1', path.join(out, 't1'), '--t3', path.join(out, 't3'), '--seed', '1',
    '--noise', path.join(out, 'noise.json'), '--md', path.join(out, 'tables.md'), '--json', path.join(out, 'tables.json')], 'tables');
  const table = JSON.parse(fs.readFileSync(path.join(out, 'tables.json'), 'utf8'));
  const missing = table.missingRuns.filter((m: string) => !notRun.some((x) => m.split(/[ /]/).includes(x.repo)));
  if (missing.length) throw new Error(`Missing oracle runs: ${missing.join(', ')}`);
  fs.appendFileSync(path.join(out, 'tables.md'), `\n${note}\n`);
  manifest.status = notRun.length ? 'incomplete' : 'complete'; save();
  if (notRun.length) { console.error(`repro: INCOMPLETE: not run: ${notRun.map((x) => `${x.repo} (${x.reason})`).join('; ')}`); process.exitCode = 1; }
  console.log(`repro: ${manifest.status} — ${measured.length} ${split} repo(s), ${subjects.join(' + ')}, T1 replay + PyCG + T3 robustness`);
  console.log(`repro: ${note}`);
  console.log(`repro: tables written to ${out}/tables.md and ${out}/tables.json`);
} catch (error) {
  manifest.status = 'failed'; manifest.error = error.message; save();
  console.error(`repro: FAILED: ${error.message}`); process.exitCode = 1;
}

// The answer track (answers/stage.ts, #334), whose questions are drawn from corpus v4's rows. It runs after the block above, on a
// run already saved as complete: whatever happens here, the call-site status and tables stay as they are.
if (corpusName === 'v4' && !referenceOnly && !stage && !parts && manifest.status === 'complete') {
  const record = path.join(out, 'answers', 'stage.json');
  manifest.answers = { status: 'running' }; save();
  try {
    run('node', ['answers/stage.ts', out, ...subjects], 'answers');
    manifest.answers = { status: 'complete', stage: { file: path.relative(out, record), sha256: hash(record) } };
  } catch (e) {
    let stage, why;
    try { stage = { file: path.relative(out, record), sha256: hash(record) }; why = JSON.parse(fs.readFileSync(record, 'utf8')).error; } catch { /* refused before it wrote one, or killed */ }
    why ??= fs.readFileSync(path.join(out, 'logs', 'answers.log'), 'utf8').trim().split('\n').pop();
    manifest.answers = { status: 'failed', error: why ? `${why} (${e.message})` : e.message, ...(stage ? { stage } : {}) };
    console.error(`repro: the call-site run is complete; its answer stage failed: ${manifest.answers.error}`); process.exitCode = 1;
  }
  save();
}
