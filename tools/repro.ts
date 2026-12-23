#!/usr/bin/env node
// Docker's entry point. Orchestration only: all scores come from the existing scorers.
import { fileURLToPath } from 'node:url';
import * as fs from 'node:fs';
import { adapterHash } from '../lib/provenance.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import { SUBJECT_NAMES, TAG, CANONICAL_SUBJECTS, NOISE_SUBJECTS } from '../lib/subjects/names.ts';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { CORPUS, readRepos, fetchRepos } from '../differential/builds.ts';
import { readPins } from '../lib/pins.ts';

const qa = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
// The corpus is read once: the usage and the selection come from the same rows.
// --corpus picks the preregistered file (default v1, the published 2026-12 run's corpus; that run, SPEC v7.0 over codegraph and
// code-graph-rag, reproduces from the results-2026-12 tag, not from this SPEC v8 tree; v4 is the next held-out
// set, #149; v3 stays runnable as registered, but its koa row is not blind for codegraph, corpus/ERRATA.md).
const CORPORA = ['v1', 'v3', 'v4'];
// Read before the option loop (the usage lists the chosen corpus's repos); given twice it is refused, not first- or last-wins,
// so a wrapper that appends --corpus never silently runs the other corpus.
const ci = args.indexOf('--corpus');
if (ci >= 0 && args.indexOf('--corpus', ci + 1) >= 0) throw new Error('--corpus given more than once');
const corpusName = ci < 0 ? 'v1' : args[ci + 1];
if (ci >= 0 && (!corpusName || corpusName.startsWith('--'))) throw new Error(`--corpus needs a value (${CORPORA.join(' or ')})`);
if (!CORPORA.includes(corpusName)) throw new Error(`--corpus: unknown ${corpusName} (use ${CORPORA.join(' or ')})`);
const CORPUS_FILE = corpusName === 'v1' ? CORPUS : path.join(path.dirname(CORPUS), `${corpusName}.txt`);
const corpusRepos = readRepos(CORPUS_FILE);
// --help says which split each repo is in (#58).
const names = (sp: string) => [...new Set(corpusRepos.filter((r) => r.split === sp).map((r) => r.name))].join('|');
// SPEC §10 (v8.0): a canonical run indexes every canonical subject (names.ts); bench/tables.ts --canonical tables them.
// A dev run of fewer subjects is a development run; the held-out split takes the canonical set only.
const CANONICAL = CANONICAL_SUBJECTS;
const usage = `usage: tools/repro.ts [--split dev | --split heldout --publish] [--repo dev: ${names('dev')}; heldout: ${names('heldout')}] [--subjects ${SUBJECT_NAMES.join(',')}] [--out /results] [--corpus ${CORPORA.join('|')}, default v1]\n  --split heldout is refused without --publish (held-out repos are indexed only for published tables, SPEC §9),\n  and --publish without it (a dev run is never a publication run);\n  --subjects defaults to ${CANONICAL.join(',')}, the canonical subjects (SPEC §10); a dev run may name fewer, which must include\n  ${NOISE_SUBJECTS.join(' and ')} (the noise gate reads their runs) and gives development tables; --split heldout takes the canonical set only\n  --corpus v4 also asks the answer track's questions, last (answers/SCORING.md)`;
if (args.includes('--help')) { console.log(usage); process.exit(0); }
const opts: Record<string, string> = { '--split': 'dev', '--out': '/results', '--corpus': 'v1', '--subjects': CANONICAL.join(',') };
// --publish is a bare flag (no value), read in place, so it never stands in for another option's value (#58).
let publish = false;
while (args.length) {
  const k = args.shift();
  if (k === '--publish') { publish = true; continue; }
  const v = args.shift();
  if (!['--split', '--repo', '--out', '--subjects', '--corpus'].includes(k) || !v || v.startsWith('--')) throw new Error(usage);
  opts[k] = v;
}
const split = opts['--split'];
if (!['dev', 'heldout'].includes(split)) throw new Error(`Unknown split: ${split} (use dev or heldout)`);
if (split === 'heldout' && !publish) throw new Error('The heldout split is reserved for publication: pass --publish together with --split heldout.');
if (publish && split !== 'heldout') throw new Error('--publish applies only to --split heldout: a dev run is never a publication run.');
// v3's held-out set is superseded: its koa row is not blind for codegraph (corpus/ERRATA.md). Dev runs on v3 stay possible.
if (publish && corpusName === 'v3') throw new Error('--corpus v3 is not published: v4 supersedes its held-out set (corpus/ERRATA.md); use --corpus v4.');
const subjects = opts['--subjects'].split(',').map((s) => s.trim()).filter(Boolean);
const unknown = subjects.filter((s) => !SUBJECT_NAMES.includes(s));
if (unknown.length || !subjects.length || new Set(subjects).size !== subjects.length) throw new Error(`--subjects: ${unknown.length ? `unknown ${unknown.join(', ')}` : 'empty or repeated'} (use ${SUBJECT_NAMES.join(', ')})`);
// The tables' noise gate counts strata over codegraph's and code-graph-rag's runs (SPEC §9, bench/tables.ts): without one of
// them the tables step would fail, after every index.
const lacking = NOISE_SUBJECTS.filter((s) => !subjects.includes(s));
if (lacking.length && split === 'dev') throw new Error(`--subjects must include ${lacking.join(', ')}: the tables' noise gate reads the runs of ${NOISE_SUBJECTS.join(' and ')}`);
const canonical = [...subjects].sort().join() === [...CANONICAL].sort().join();
// Held-out repos are indexed only for published tables (SPEC §9), once: a held-out run indexes every canonical subject, so one
// blind run measures them all (SPEC §10); a run of fewer publishes none.
if (split === 'heldout' && !canonical) throw new Error(`--split heldout runs the canonical subjects only, all of them (${CANONICAL.join(', ')}); got: ${subjects.join(', ')} (the published SPEC v7.0 run of codegraph and code-graph-rag reproduces from the results-2026-12 tag)`);
const repos = corpusRepos.filter((r) => r.split === split && (!opts['--repo'] || r.name === opts['--repo']));
if (!repos.length) throw new Error(`Unknown ${split} repo: ${opts['--repo']}`);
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
const env = { ...process.env, ORACLE_WORK: path.join(out, 'work'), ORACLE_SCIP_CACHE: path.join(out, 'scip'),
  PYCG_DIR: path.join(out, 'pycg'), ORACLE_SHOW: '0', CODEGRAPH_KERNEL: '0' };
// Never inherit oracle switches that could change the scores or select a stale snapshot. CGQA_BUILD would make oracle/run.sh
// index another build than the default one the versions step, T1 and T3 read, and one value for every non-codegraph subject (#162).
for (const k of ['ORACLE_DISABLE', 'ORACLE_MODE', 'ORACLE_LANG', 'ORACLE_SNAPSHOT', 'ORACLE_REDACT', 'CGQA_BUILD']) delete env[k];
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
  if (!allowedExitCodes.includes(r.status)) {
    // the stdout file's tail too when the step has one: whatever it printed there is not in the log (#165)
    for (const f of stdout ? [stdout, log] : [log]) console.error(fs.readFileSync(f, 'utf8').trim().split('\n').slice(-12).join('\n'));
    throw new Error(`${label}: ${r.error?.message ?? `exit ${r.status}, signal ${r.signal}`} (log: ${log}${stdout ? `, stdout: ${stdout}` : ''})`);
  }
  const last = fs.readFileSync(stdout ?? log, 'utf8').trim().split('\n').pop();
  if (last) console.log(last);
}
const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
// Every labelled item is from a dev repo, so a held-out table carries the dev sample's noise rates; it says so (#58).
const note = `Oracle noise is recomputed from the committed labels snapshot (labels/data/); no labeller runs here, and it covers the whole labelled sample whatever --repo selects.${split === 'heldout' ? ' The labelled sample is drawn from the dev split only: these held-out tables carry its noise rates.' : ''}`;
// SPEC §10 run identity beyond the per-file hashes: corpus version, effective subject timeout,
// expectation schema and labelling protocol (each oracle output records its position encodings).
const manifest: Record<string, any> = { schema: 'graph-assay/repro@1', spec: SPEC_VERSION, snapshotSchema: 'graph-assay/snapshot@1', expectationSchema: 'graph-assay/expect@1',
  corpus: { file: path.relative(qa, CORPUS_FILE), sha256: hash(CORPUS_FILE) }, split, publish, subjectTimeoutMs: 600_000,
  labellingProtocol: hash(path.join(qa, 'labels', 'protocol.json')),
  adapters: Object.fromEntries(subjects.map((name) => [name, adapterHash(name)])), canonical,
  started: new Date().toISOString(), platform: { os: os.release(), arch: os.arch(), node: process.version },
  repos, pycg: readPins().PYCG_COMMIT, noise: note, files: {}, status: 'running' };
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
for (const f of ['Dockerfile', 'pins.env', 'SPEC.md', 'tools/repro.ts', 'differential/builds.ts', 'differential/modes.ts', 'differential/package.json', 'tools/package.json']) manifest.files[f] = hash(path.join(qa, f));
// Written beside and renamed, so a full disk never truncates the status already saved.
const save = () => {
  const file = path.join(out, 'manifest.json');
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`); fs.renameSync(`${file}.tmp`, file);
};
save();
try {
  // Fail early with the exact Docker namespace requirement, before fetching the corpus.
  run('unshare', ['-rn', 'true'], 'namespace-check');
  // Each subject's version with the reason when there is none (#138): versionErrors is keyed like versions. Only stdout is
  // parsed (logs/versions.json): on a host, importing the adapters prints Node 22's SQLite ExperimentalWarning to stderr (#162).
  const versionsJson = path.join(out, 'logs', 'versions.json');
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
      if (canonical || publish) throw new Error(`versions: no version for ${unread.map((k) => `${k} (${why(k)})`).join('; ')}`);
      manifest.versionErrors = Object.fromEntries(unread.map((k) => [k, why(k)]));
      console.error(`repro: warning: no version for ${unread.map((k) => `${k} (${why(k)})`).join('; ')}; a development run goes on, the manifest records why`);
      save();
    }
  }
  console.log(`repro: fetch pinned ${split} corpus`);
  const dirs = fetchRepos(path.join(out, 'repos'), repos);
  // Every repo is set up before any is indexed, so a failed npm ci stops the run before it indexes anything (#58).
  for (const [i, r] of repos.entries()) {
    if (r.setup === 'npm') {
      fs.copyFileSync(lockOf(r), path.join(dirs[i], 'package-lock.json'));
      run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], `setup-${r.name}`, { cwd: dirs[i] });
    }
    // code-graph-rag's Go type checker runs offline: fetch the modules into its cache first, from a copy of
    // every go.mod and go.sum (the root's and each nested module's, e.g. docs/go.mod) so the indexed checkout
    // is not touched. The copy keeps the tree's paths,
    // so a nested module's `replace x => ../` still finds its target's go.mod. One `go mod download all` per
    // module, in that module's directory. With the checker off (CGQA_CGR_GO_FRONTEND=treesitter) nothing
    // reads the cache, so the download is skipped.
    if (r.language === 'go' && process.env.CGQA_CGR_GOMODCACHE && process.env.CGQA_CGR_GO_FRONTEND !== 'treesitter') {
      const mod = fs.mkdtempSync(path.join(os.tmpdir(), `gomod-${r.name}-`));
      try {
        // Copy every go.mod and go.sum at its path (every directory but .git; symlinks are not followed, the repo
        // is untrusted, SECURITY.md), so any module's local `replace` target is in the copy wherever it lives.
        const found: string[] = [];
        const walk = (rel: string) => {
          for (const e of fs.readdirSync(path.join(dirs[i], rel), { withFileTypes: true })) {
            const child = path.join(rel, e.name);
            if (e.isDirectory()) { if (e.name !== '.git') walk(child); continue; }
            if (!e.isFile() || (e.name !== 'go.mod' && e.name !== 'go.sum')) continue;
            fs.mkdirSync(path.join(mod, rel), { recursive: true });
            fs.copyFileSync(path.join(dirs[i], child), path.join(mod, child));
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
        // every module is downloaded, skipped directories included, and every failure stops the run. Each module
        // resolves on its own (GOWORK=off), as the root always did; no corpus Go row has a go.work (2026-12-04).
        const work = (() => { try { return fs.lstatSync(path.join(dirs[i], 'go.work')).isFile(); } catch { return false; } })();
        for (const m of found.filter((m) => work || !skipped(m)).sort()) {
          const label = m === '.' ? `gomod-${r.name}` : `gomod-${r.name}--${encodeURIComponent(m)}`;
          const opts = { cwd: path.join(mod, m), extra: { GOMODCACHE: process.env.CGQA_CGR_GOMODCACHE, GOFLAGS: '-mod=mod', GOWORK: 'off' } };
          if (m === '.' || work) { run('go', ['mod', 'download', 'all'], label, opts); continue; }
          try { run('go', ['mod', 'download', 'all'], label, opts); } catch (e) {
            (manifest.goModuleDownloadFailures ??= []).push({ repo: r.name, module: m, log: `logs/${label}.log` }); save();
            console.warn(`repro: ${label}: nested module download failed, going on (${(e as Error).message}); recorded in manifest.json`);
          }
        }
      } finally { fs.rmSync(mod, { recursive: true, force: true }); }
    }
  }
  for (const [i, r] of repos.entries()) {
    for (const subj of subjects) {
      run('bash', ['oracle/run.sh', r.name, dirs[i], { python: 'python', go: 'go', typescript: 'ts', javascript: 'ts' }[r.language]],
        `oracle-${r.name}-${subj}`, { extra: { CGQA_SUBJECT: subj, ORACLE_EXCLUDE: r.exclude.join(',') } });
      // SPEC §11 (#169): the tool config files oracle/run.sh removed from this repo's clone; the same for every subject.
      const w = path.join(out, 'work', subj === 'codegraph' ? `w-${r.name}` : `w-${r.name}-${subj}`);
      const masked = fs.readFileSync(path.join(w, 'masked.txt'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const seen = (manifest.masked ??= {})[r.name];
      if (seen && JSON.stringify(seen) !== JSON.stringify(masked)) throw new Error(`${r.name}: subjects masked different files`);
      manifest.masked[r.name] = masked; save();
    }
  }
  fetchRepos(out, [{ name: 'pycg', url: 'https://github.com/vitsalis/PyCG.git', sha: manifest.pycg }]);
  for (const [subj, tag] of subjects.map((s) => [s, TAG[s]])) {
    for (const [stage, script] of [['replay', 'fixtures/replay.mts'], ['pycg', 'benchmarks/pycg.ts']]) {
      const json = path.join(out, 't1', `${stage}-${tag}.json`);
      run('node', [script, '--subject', subj, 'default', ...(stage === 'replay' && subj === 'codegraph' ? ['--canary'] : []), '--json', json], `${stage}-${tag}`);
      // PyCG exits 1 on an ERROR snippet (the run then fails above); this re-check also refuses an empty or errored JSON, so no partial T1 is published.
      const data = JSON.parse(fs.readFileSync(json, 'utf8'));
      if (!data.results.length || data.results.some((r) => r.error || r.verdict === 'ERROR')) throw new Error(`${stage}-${tag}: incomplete T1 results`);
    }
  }
  for (const [subj, tag] of subjects.map((s) => [s, TAG[s]])) {
    run('node', ['metamorphic/run.ts', '--subject', subj, 'default', 'fixtures', '--relations', 'decoy,shift,repeat', '--json', path.join(out, 't3', `meta-${tag}.json`)],
      `t3-${tag}`, { allowedExitCodes: [0, 1] });
  }
  // The corpus file lists only the repos this run indexed, so a --repo subset's tables cover that subset, never the whole split.
  // Named for its corpus beyond v1 (corpus-v3.txt, corpus-v4.txt), so the tables' heading and `corpus` field say which corpus (SPEC §12);
  // v1 keeps corpus.txt, as the published reproduction wrote it.
  const corpus = path.join(out, corpusName === 'v1' ? 'corpus.txt' : `corpus-${corpusName}.txt`);
  fs.writeFileSync(corpus, repos.map((r) => [r.name, r.url, r.sha, r.language, r.license, r.split, r.category, r.setup, r.exclude.length ? r.exclude.join(',') : '-'].join(' ')).join('\n') + '\n');
  const data = path.join(qa, 'labels', 'data');
  const samples = fs.readdirSync(data).sort().flatMap((d) => [path.join(data, d, 'items.jsonl'), path.join(data, d)]);
  run('node', ['labels/noise.ts', ...samples, '--protocol', path.join(qa, 'labels', 'protocol.json'), '--json', path.join(out, 'noise.json')], 'noise');
  run('node', ['bench/tables.ts', ...(canonical ? ['--canonical'] : ['--strict', '--subjects', subjects.join(',')]), '--corpus', corpus, '--split', split, '--t1', path.join(out, 't1'), '--t3', path.join(out, 't3'), '--seed', '1',
    '--noise', path.join(out, 'noise.json'), '--md', path.join(out, 'tables.md'), '--json', path.join(out, 'tables.json')], 'tables');
  const table = JSON.parse(fs.readFileSync(path.join(out, 'tables.json'), 'utf8'));
  if (table.missingRuns.length) throw new Error(`Missing oracle runs: ${table.missingRuns.join(', ')}`);
  fs.appendFileSync(path.join(out, 'tables.md'), `\n${note}\n`);
  manifest.status = 'complete'; save();
  console.log(`repro: complete — ${repos.length} ${split} repo(s), ${subjects.join(' + ')}, T1 replay + PyCG + T3 robustness`);
  console.log(`repro: ${note}`);
  console.log(`repro: tables written to ${out}/tables.md and ${out}/tables.json`);
} catch (error) {
  manifest.status = 'failed'; manifest.error = error.message; save();
  console.error(`repro: FAILED: ${error.message}`); process.exitCode = 1;
}

// The answer track (answers/stage.ts, #334), whose questions are drawn from corpus v4's rows. It runs after the block above, on a
// run already saved as complete: whatever happens here, the call-site status and tables stay as they are.
if (corpusName === 'v4' && manifest.status === 'complete') {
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
