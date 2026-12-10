#!/usr/bin/env node
// #41: lib/manifest.ts scorers() fingerprints every file a scorer runs. Its file list is written out by
// hand, so this test walks the local imports of every scoring entry point and requires each file, and
// the package.json that makes its directory's .ts load as ES modules, to be in the fingerprint.
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SCORING_ENTRIES, importClosure, scorers } from './manifest.ts';
import { oracleCode } from '../differential/scored.ts';

const qa = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };

check('scorers() fingerprints every file a scoring entry point loads, and its package.json', () => {
  const hashed = scorers().files;
  const missing = importClosure(SCORING_ENTRIES).filter((f) => !(f in hashed));
  assert.deepEqual(missing, [], `scorers() leaves out: ${missing.join(', ')}`);
});
check('the import walk follows relative imports and package.json markers', () => {
  const c = importClosure(['bench/tables.ts']);
  for (const f of ['bench/tables.ts', 'bench/package.json', 'bench/robustness.ts', 'labels/score.ts', 'labels/strata.ts', 'differential/builds.ts', 'lib/spec.ts']) assert.ok(c.includes(f), f);
});
check('the edgediff workflow runs on a change to any file the build differ loads (#41)', () => {
  // Its pull_request path filter is a hand list; a PR touching an unlisted import would skip the self-test.
  const wf = fs.readFileSync(path.join(qa, '.github/workflows/edgediff.yml'), 'utf8');
  const block = /\n {2}pull_request:\n {4}paths:\n((?: {6}(?:- .*|#.*)\n)+)/.exec(wf);
  assert.ok(block, 'edgediff.yml has no pull_request paths block');
  const paths = new Set([...block[1].matchAll(/^ {6}- (\S+)$/gm)].map((m) => m[1]));
  // The scored job (#191) also runs the oracle (oracle/run.sh and what it runs, oracleCode()) and installs its tools.
  // run.sh runs lib/subjects/index.ts, which oracleCode() leaves out (adapters are hashed apart); review C4.
  const scoredJob = [...importClosure(['differential/scored-builds.ts', 'lib/subjects/index.ts']), ...oracleCode(),
    'pins.env', 'tools/pins-args', 'tools/setup-oracle-tools.sh', 'docker/package.json', 'docker/package-lock.json', 'docker/ky-package-lock.json'];
  const missing = [...new Set([...importClosure(['differential/builds.ts']), ...scoredJob])].filter((f) => !paths.has(f));
  assert.deepEqual(missing, [], `edgediff.yml's path filter leaves out: ${missing.join(', ')}`);
});
check('the edgediff workflow caches nothing upstream code could have written (#200)', () => {
  // Allow-list: the only cache is the oracle tools', restored and saved before any step that builds or runs a subject.
  // Builds are not cached (a cached build could hold what unsandboxed code wrote after it, #199), plain actions/cache is
  // out (it saves after every step of the job), and a save never runs on failure.
  const wf = fs.readFileSync(path.join(qa, '.github/workflows/edgediff.yml'), 'utf8');
  assert.doesNotMatch(wf, /uses: actions\/cache@/, 'plain actions/cache saves after the whole job');
  // any other cache action (quoted, third-party) is out too: only actions/cache/restore and /save, checked below
  for (const m of wf.matchAll(/uses:\s*["']?([^\s"']*cache[^\s"']*)/gi)) assert.match(m[1], /^actions\/cache\/(restore|save)@[0-9a-f]{40}$/, `cache action ${m[1]}`);
  // the tools cache: restored by the pins' hash (no restore-keys), saved under the key the restore computed
  assert.doesNotMatch(wf, /restore-keys:/, 'restore-keys can restore another key\'s tools');
  const jobs = wf.slice(wf.indexOf('\njobs:\n')).split(/\n(?= {2}[a-z][\w-]*:\n)/).slice(1);
  let saves = 0;
  for (const job of jobs) {
    const name = job.trim().split(':')[0];
    let ran = false;
    const steps = job.split(/\n(?= {6}- )/).slice(1);
    // a failing step that the job steps over could leave a half-made dir for the save (verify round)
    if (steps.some((st) => /uses: actions\/cache\/save@/.test(st))) assert.ok(!steps.some((st) => /\n {8}continue-on-error:/.test(st)), `${name}: continue-on-error in a job that saves a cache`);
    for (const step of steps) {
      // setup actions cache in a post step, after every step of the job: setup-node takes no cache, setup-go cache: false
      if (/uses: actions\/setup-node@/.test(step)) assert.doesNotMatch(step, /\n {10}cache(-dependency-path)?:/, `${name}: setup-node with a cache`);
      if (/uses: actions\/setup-go@/.test(step)) assert.match(step, /\n {10}cache: false\n?/, `${name}: setup-go without cache: false`);
      const cache = /uses: actions\/cache\/(restore|save)@/.exec(step);
      if (cache) {
        assert.match(step, /\n {10}path: ~\/\.local\/share\/graph-assay\/tools\n/, `${name}: a cache of anything but the oracle tools`);
        assert.ok(!ran, `${name}: a cache step after a step that runs code other than the tools install`);
        if (cache[1] === 'restore') assert.match(step, /\n {10}key: oracle-tools-\$\{\{ hashFiles\('pins\.env', 'tools\/pins-args', /, `${name}: tools restore not keyed by the pins`);
        if (cache[1] === 'save') assert.match(step, /\n {10}key: \$\{\{ steps\.tools\.outputs\.cache-primary-key \}\}/, `${name}: tools save not under the restored key`);
        if (cache[1] === 'save') { saves++; assert.doesNotMatch(step, /always\(\)|failure\(\)|cancelled\(\)/, `${name}: a save that can run after a failure`); }
      }
      if (/(^ {6}- |\n {8})(run|uses):/.test(step) && !/^ {8}run: tools\/setup-oracle-tools\.sh$/m.test(step) && !/uses: actions\/(checkout|setup-node|setup-go|cache\/(restore|save))@/.test(step)) ran = true;
    }
  }
  assert.equal(saves, 1, 'expected exactly the oracle tools save');
});
for (const name of ['fixture-watch', 'pr-watch']) check(`the ${name} workflow caches nothing (#202)`, () => {
  // Neither watch workflow caches builds or tools: upstream code runs in the replay job, so any cache save could
  // persist what upstream code wrote (#199, #202). Allow-list every `uses:` action (preventing unreviewed setup/build
  // actions with built-in caching) and forbid `cache` inputs on setup-node regardless of YAML formatting.
  const raw = fs.readFileSync(path.join(qa, `.github/workflows/${name}.yml`), 'utf8');
  // Strip YAML comments (full-line and inline after whitespace) outside run blocks so comments neither hide nor fake `uses:`.
  const wf = raw.replace(/(^|\s)#[^\n]*/g, '$1');
  const allowedAction = /^actions\/(checkout|setup-node|upload-artifact|download-artifact)@[0-9a-f]{40}$/;
  const jobsIdx = wf.search(/\njobs:\s*\n/);
  assert.ok(jobsIdx >= 0, `${name}.yml has no jobs block`);
  const jobs = wf.slice(jobsIdx).split(/\n(?= {2}[A-Za-z_][\w-]*:\s*\n)/).slice(1);
  assert.ok(jobs.length > 0, `${name}.yml has no jobs`);
  let totalUses = 0;
  for (const job of jobs) {
    const jname = job.trim().split(':')[0];
    const stepsIdx = job.search(/\n {4}steps:\s*\n/);
    assert.ok(stepsIdx >= 0, `${name}/${jname}: no steps block`);
    const stepsText = job.slice(stepsIdx);
    const indentMatch = /\n( +- )/.exec(stepsText);
    assert.ok(indentMatch, `${name}/${jname}: no steps found`);
    const steps = stepsText.split(new RegExp(`\\n(?=${indentMatch[1]})`)).slice(1);
    assert.ok(steps.length > 0, `${name}/${jname}: empty steps`);
    for (const step of steps) {
      for (const m of step.matchAll(/(?:^|\n)\s*(?:-\s*)?["']?uses["']?\s*:\s*\n?\s*["']?([^\s"']+)["']?/gi)) {
        totalUses++;
        assert.match(m[1], allowedAction, `${name}/${jname}: unexpected action ${m[1]}`);
        if (/^actions\/setup-node@/i.test(m[1])) {
          // Reject cache / cache-dependency-path under any indentation, quoting or YAML flow mapping.
          assert.doesNotMatch(step, /(?:^|[\n{,\s])["']?cache(?:-dependency-path)?["']?\s*:/i, `${name}/${jname}: setup-node with a cache`);
        }
      }
    }
  }
  assert.ok(totalUses > 0, `${name}.yml: expected at least one uses: step`);
});
for (const name of ['fixture-watch', 'pr-watch']) check(`the ${name} workflow runs on a change to any file the replay or the watch tool loads`, () => {
  // Same hand list as edgediff's: a PR touching an unlisted import would skip the watch's dry run.
  const wf = fs.readFileSync(path.join(qa, `.github/workflows/${name}.yml`), 'utf8');
  const block = /\n {2}pull_request:\n {4}paths:\n((?: {6}(?:- .*|#.*)\n)+)/.exec(wf);
  assert.ok(block, `${name}.yml has no pull_request paths block`);
  const paths = new Set([...block[1].matchAll(/^ {6}- (\S+)$/gm)].map((m) => m[1]));
  // #253 G5: the fixture watch's sandbox, its image and the pins the image is built from (#249)
  const sandbox = name === 'fixture-watch' ? ['tools/ci-sandbox.sh', 'docker/ci-sandbox.Dockerfile', 'tools/pins-args', 'pins.env'] : [];
  const missing = [...importClosure(['fixtures/replay.mts', 'tools/fixture-watch.ts']), 'tools/build-codegraph.sh', ...sandbox]
    .filter((f) => !paths.has(f));
  assert.deepEqual(missing, [], `${name}.yml's path filter leaves out: ${missing.join(', ')}`);
});
// #199, #249: on GitHub's runners bwrap and unshare are blocked and the runner user has passwordless sudo, so a commit's
// build or index run on the host is root on the VM. In each job that runs upstream code (edgediff's two, the fixture
// watch's replay) every line that runs code under test (a build, the
// built codegraph.js, an index, the oracle, npm) must be one tools/ci-sandbox.sh call with that code inside its quoted
// script and nothing chained after it; a probe comes before the first; every --take follows a --stop in its step, with
// no sandbox run in between (a killed step leaves its container running, and a running sandbox could swap a directory
// for a symlink mid-copy); and no upload names a sandbox directory. Returns what breaks those rules.
const UNDER_TEST = /build-codegraph\.sh|fixtures\/replay\.mts|differential\/(?:builds|scored-builds|scored)\.ts(?! --fetch)|oracle\/|codegraph\.js|\b(?:np[mx]|pnpm|yarn)\b|\$RUNNER_TEMP\/builds\/[^\s"':]*\/(?:dist|node_modules|bin)\b|\$RUNNER_TEMP\/repos\/|\bcd\b[^;&|]*\$RUNNER_TEMP\/(?:builds|repos)\b/;
const SANDBOX_CALL = /^\s*(?:[A-Z_][A-Z0-9_]*=\S+\s+)*tools\/ci-sandbox\.sh\s+(?:(?:--offline|--ro\s+\S+|--rw\s+\S+|--env\s+[A-Z_][A-Z0-9_]*)\s+)*--\s+'([^']*)'(?:\s+"[^"\s;&|]*"|\s+[^\s;&|'"]+)*(?:\s+\|\|\s+true)?\s*$/;
// #253 G1: a path under RUNNER_TEMP (any spelling) is one a sandbox may have written. A variable or a step's env entry
// assigned from one, or a loop over one, holds one too, in the shell or the expression (`${{ env.X }}`) spelling.
const TEMP = String.raw`\$\{?RUNNER_TEMP\b\}?|\$\{\{\s*runner\.temp\s*\}\}`;
const taintRe = (vars: Set<string>) => {
  const v = [...vars].join('|');
  return new RegExp(vars.size ? `${TEMP}|\\$\\{?(?:${v})\\b|\\$\\{\\{\\s*env\\.(?:${v})\\s*\\}\\}` : TEMP);
};
function taintedVars(job: string): Set<string> {
  const vars = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    const t = taintRe(vars);
    const add = (v: string, rhs: string) => { if (!vars.has(v) && t.test(rhs)) { vars.add(v); grew = true; } };
    for (const m of job.matchAll(/(?:^|[\s;&|(])(?:(?:export|local|readonly|declare(?:\s+-\w+)?)\s+)?([A-Za-z_]\w*)=("[^"]*"|\$\{[^}]*\}|\S*)/gm)) add(m[1], m[2]);
    for (const m of job.matchAll(/\bfor\s+([A-Za-z_]\w*)\s+in\s+([^;\n]*)/g)) add(m[1], m[2]);
    for (const m of job.matchAll(/^\s+([A-Za-z_]\w*):[ \t]+(.+)$/gm)) add(m[1], m[2]);
  }
  return vars;
}
// What the host may do with such a path: name it (a lower-case shell variable, a loop, a test), make it, mount it
// into a sandbox, copy out of it with --take, or fetch the corpus into it before any sandbox has written there.
// Anything else (git -C, cat, cp, node, bash, cd, an action's input, an env entry) reads or runs what a sandbox left.
// Lower case only (#253 H1): PATH, HOME, BASH_ENV, NODE_OPTIONS, LD_* and GIT_* tell a host program what to run.
const HOST_OK = [
  /^(?:then|do|else|fi|done|true|:|continue|break)?$/,
  /^(?:[a-z_][a-z0-9_]*=(?:"[^"]*"|\$\{[^}]*\}|[^\s"]*)\s*)+$/,
  /^mkdir -p(?:\s+(?:"[^"]*"|[^\s"]+))+$/,
  /^for [A-Za-z_]\w* in .+$/,
  /^(?:\[|test)\s/,
  /^tools\/ci-sandbox\.sh --take(?:\s+(?:"[^"]*"|[^\s"]+)){3}$/,
];
// A mounted or fetched path, its variables expanded, cut at the first one still unknown (a loop variable): two paths
// overlap when one is a prefix of the other there.
const resolvePath = (p: string, defs: Map<string, string>) => {
  for (let i = 0; i < 4; i++) p = p.replace(/\$\{?([a-z_]\w*)\}?/g, (m, v) => defs.get(v) ?? m);
  p = p.replace(new RegExp(TEMP, 'g'), '$RUNNER_TEMP');
  const cut = p.indexOf('$', 1);
  return cut < 0 ? p.replace(/\/*$/, '/') : p.slice(0, cut);
};
function sandboxViolations(wf: string, jobNames = ['edgediff', 'scored']): string[] {
  const bad: string[] = [];
  const jobs = Object.fromEntries(wf.slice(wf.indexOf('\njobs:\n')).split(/\n(?= {2}[a-z][\w-]*:\n)/).slice(1).map((j) => [j.trim().split(':')[0], j]));
  for (const name of jobNames) {
    const job = jobs[name];
    if (!job) { bad.push(`no ${name} job`); continue; }
    let probed = false, runs = 0;
    const vars = taintedVars(job), tainted = taintRe(vars);
    const defs = new Map([...job.matchAll(/(?:^|[\s;])([a-z_]\w*)="([^"$]*\$\{?RUNNER_TEMP\}?[^"]*)"/gm)].map((m) => [m[1], m[2]]));
    const written: string[] = [];
    // the job's own keys (env, defaults) apply to every step: no sandbox directory there (#253 H2)
    for (const l of job.split(/\n(?= {6}- )/)[0].split('\n')) if (tainted.test(l)) bad.push(`${name}: names a directory a sandbox may have written, outside a step: ${l.trim()}`);
    for (const step of job.split(/\n(?= {6}- )/).slice(1)) {
      // one logical line per shell command: backslash continuations joined, comments dropped
      const lines = step.replace(/\s*\\\n\s*/g, ' ').split('\n').filter((l) => !/^\s*#/.test(l));
      let stopped = false;
      for (const l of lines) {
        // #253 G1: the host touches a path a sandbox may have written only in the HOST_OK ways
        const host = l.replace(/^\s*(?:-\s+)?run:\s*\|?\s*/, '').replace(/'[^']*'/g, "''");
        if (tainted.test(host)) {
          if (/\$\(|`|[<>]/.test(host)) bad.push(`${name}: a substitution or redirect next to a sandbox directory: ${l.trim()}`);
          else for (let c of host.split(/\s*(?:;|&&|\|\||\||&)\s*/)) {
            c = c.trim().replace(/^(?:(?:if|then|do|else|elif|while|until|!)\s+)+/, '');
            if (!tainted.test(c) || HOST_OK.some((r) => r.test(c))) continue;
            const call = /^(?:[A-Z_][A-Z0-9_]*=\S+\s+)*tools\/ci-sandbox\.sh\s/.exec(c);
            if (call) {
              const mounts = [...c.matchAll(/--(ro|rw)\s+"?([^":\s]+)[^\s]*/g)];
              for (const [, mode, host] of mounts) if (mode === 'rw') written.push(resolvePath(host, defs));
              if (!tainted.test(c.replace(/--(?:ro|rw)\s+\S+/g, ''))) continue;
            }
            const fetch = /^node differential\/builds\.ts --fetch "?([^"\s]+)"?$/.exec(c);
            if (fetch) {
              const into = resolvePath(fetch[1], defs);
              if (!written.some((w) => w.startsWith(into) || into.startsWith(w))) continue;
            }
            bad.push(`${name}: touches a directory a sandbox may have written, on the host: ${l.trim()}`);
          }
        }
        if (/tools\/ci-sandbox\.sh --probe\b/.test(l)) probed = true;
        // #253 G4: any sandbox run (a probe too) between the stop and the take needs a stop of its own
        if (l.split('tools/ci-sandbox.sh').slice(1).some((seg) => !/^\s+--(?:stop|take)\b/.test(seg))) stopped = false;
        // the stop counts only as a line of its own: `--stop || true`, `--stop &` or a comment naming it stop nothing
        if (/^\s*tools\/ci-sandbox\.sh --stop\s*$/.test(l)) stopped = true;
        if (/tools\/ci-sandbox\.sh --take\b/.test(l) && !stopped) bad.push(`${name}: --take before --stop in its step: ${l.trim()}`);
        if (!UNDER_TEST.test(l)) continue;
        runs++;
        // a sandbox run after a stop needs a stop of its own before the next take
        stopped = false;
        const m = SANDBOX_CALL.exec(l);
        // the host shell runs a command substitution in the call's own arguments (round 2)
        const rest = m ? l.replace(m[1], '') : l;
        // ...and a redirect sends the container's output where a later host step reads it (GITHUB_ENV, a script)
        if (!m || !UNDER_TEST.test(m[1]) || UNDER_TEST.test(rest) || /\$\(|`|[<>]/.test(rest)) bad.push(`${name}: runs code under test outside the sandbox: ${l.trim()}`);
        else if (!probed) bad.push(`${name}: no sandbox probe before ${l.trim()}`);
      }
    }
    if (runs < 2) bad.push(`${name}: expected a build and a comparison, found ${runs}`);
    const upload = job.indexOf('actions/upload-artifact');
    if (upload < 0) bad.push(`${name}: no upload step to check`);
    else if (/\/out\b/.test(job.slice(upload)) || tainted.test(job.slice(upload))) bad.push(`${name}: uploads a sandbox directory`);
  }
  return bad;
}
check('the edgediff workflow runs the code under test only in the CI sandbox, probes it first, and stops it before a take (#199)', () => {
  const wf = fs.readFileSync(path.join(qa, '.github/workflows/edgediff.yml'), 'utf8');
  assert.deepEqual(sandboxViolations(wf), []);
  // each of these, added to the scored job, must be caught (review round 1: M2, M3, H1)
  const at = wf.indexOf('      - name: Scored diff');
  const add = (run: string) => wf.slice(0, at) + `      - name: added\n        run: |\n          ${run}\n` + wf.slice(at);
  for (const run of [
    'node "$RUNNER_TEMP/builds/new/dist/bin/codegraph.js" --version',
    `tools/ci-sandbox.sh --offline -- 'true'; node differential/scored-builds.ts a b c`,
    `tools/ci-sandbox.sh --offline -- 'true' && bash oracle/run.sh x y python`,
    'npm --prefix "$RUNNER_TEMP/builds/new" run build',
    `tools/ci-sandbox.sh --offline -- 'node differential/scored.ts' | sh`,
    'tools/ci-sandbox.sh --take "$out" scored/logs scored/logs',
    `tools/ci-sandbox.sh --offline -- 'node oracle/x.ts' "$(bash scripts/setup.sh)"`,
    "tools/ci-sandbox.sh --offline -- 'node oracle/x.ts' `bash scripts/setup.sh`",
    // verify round 2
    `tools/ci-sandbox.sh --offline -- 'node differential/builds.ts a b c' >> "$GITHUB_ENV"`,
    'cd "$RUNNER_TEMP/builds/new" && node dist/index.js',
    'pnpm --dir "$RUNNER_TEMP/builds/new" run build',
    'yarn --cwd "$RUNNER_TEMP/builds/new" build',
    'bash "$RUNNER_TEMP/repos/fastify/scripts/setup.sh"',
    'tools/ci-sandbox.sh --stop || true\n          tools/ci-sandbox.sh --take "$out" scored/logs scored/logs',
    'tools/ci-sandbox.sh --stop & tools/ci-sandbox.sh --take "$out" scored/logs scored/logs',
    'tools/ci-sandbox.sh --take "$out" scored/logs scored/logs # tools/ci-sandbox.sh --stop',
    // #253 round 1 (G1): the host fetches into a directory a sandbox already wrote
    'node differential/builds.ts --fetch "$RUNNER_TEMP/builds"',
  ]) assert.ok(sandboxViolations(add(run)).length > 0, `not caught: ${run}`);
  assert.ok(sandboxViolations(wf.replaceAll('actions/upload-artifact', 'actions/no-upload')).some((v) => /no upload step/.test(v)), 'a job with no upload passes');
  const sh = fs.readFileSync(path.join(qa, 'tools/ci-sandbox.sh'), 'utf8');
  const run = sh.slice(sh.indexOf('exec docker run'));
  for (const flag of ['--init', '--label "$LABEL"', '--memory "$mem"', '--memory-swap "$mem"', '--pids-limit', '--cap-drop ALL', '--security-opt no-new-privileges', '--user "$(id -u):$(id -g)"', '-v "$PWD:/ga:ro"', 'GRAPH_ASSAY_ISOLATION=none'])
    assert.ok(run.includes(flag), `ci-sandbox.sh's docker run lacks ${flag}`);
  assert.doesNotMatch(run, /--privileged|docker\.sock|--network[ =]host|--pid[ =]host|--ipc[ =]host|--cap-add|seccomp[=:]unconfined/, 'ci-sandbox.sh loosens the container');
});
check('the fixture watch runs upstream codegraph only in the CI sandbox, probes it first, and stops it before a take (#249)', () => {
  const wf = fs.readFileSync(path.join(qa, '.github/workflows/fixture-watch.yml'), 'utf8');
  assert.deepEqual(sandboxViolations(wf, ['replay']), []);
  const at = wf.indexOf('      - name: Report (job summary');
  const add = (run: string) => wf.slice(0, at) + `      - name: added\n        run: |\n          ${run}\n` + wf.slice(at);
  for (const run of [
    'node fixtures/replay.mts "$NEW_JS" --json watch/next.json',
    `tools/ci-sandbox.sh --offline -- 'true'; node fixtures/replay.mts x`,
    // a sandbox run after the step's stop, then a take with no stop of its own
    `tools/ci-sandbox.sh --stop\n          tools/ci-sandbox.sh --offline -- 'node fixtures/replay.mts x --json /out/a.json'\n          tools/ci-sandbox.sh --take "$out" a.json watch/a.json`,
    // #253 round 1, G1: a host line that touches a directory a sandbox wrote, in any spelling. git runs the
    // build's own .git/config (core.fsmonitor); a copy follows symlinks the sandbox planted
    'git -C "$RUNNER_TEMP/builds/new" status',
    'node "${RUNNER_TEMP}/watch-out/x.mjs"',
    'b="$RUNNER_TEMP/builds"; node "$b/new/dist/index.js"',
    'bash "$out/setup.sh"',
    'cat "$RUNNER_TEMP/watch-out/next/next.json" > watch/next.json',
    'cp -r "$RUNNER_TEMP/watch-out" watch/',
    'for f in "$out"/*.sh; do bash "$f"; done',
    // G4: any sandbox run between the stop and the take, not only one that runs code under test
    `tools/ci-sandbox.sh --stop\n          tools/ci-sandbox.sh --probe\n          tools/ci-sandbox.sh --take "$out/next" next.json watch/next.json`,
  ]) assert.ok(sandboxViolations(add(run), ['replay']).length > 0, `not caught: ${run}`);
  // G1: a directory named through the step's env, in the expression spelling
  const withEnv = (env: string, run: string) => wf.slice(0, at) + `      - name: added\n        env:\n          ${env}\n        run: ${run}\n` + wf.slice(at);
  for (const [e, run] of [
    ['B: ${{ runner.temp }}/builds', 'node "$B/new/dist/index.js"'],
    // #253 round 2, H1: a variable a program reads as code or a search path, pointed at a sandbox's output
    ['BASH_ENV: ${{ runner.temp }}/watch-out/next/x.sh', 'true'],
    ['NODE_OPTIONS: --require ${{ runner.temp }}/watch-out/next/x.js', 'node tools/fixture-watch.ts --help'],
    ['PATH: ${{ runner.temp }}/watch-out/next:/usr/bin:/bin', 'git status'],
    // H2: the expression spelling of a variable
    ['d: ${{ runner.temp }}', 'node ${{ env.d }}/watch-out/next/x.mjs'],
  ]) assert.ok(sandboxViolations(withEnv(e, run), ['replay']).length > 0, `not caught: env ${e}, run ${run}`);
  for (const run of [
    'PATH="$RUNNER_TEMP/watch-out/next:$PATH"\n          node tools/fixture-watch.ts --help',
    'HOME="$RUNNER_TEMP/watch-out/next"\n          git status',
  ]) assert.ok(sandboxViolations(add(run), ['replay']).length > 0, `not caught: ${run}`);
  // a sandbox directory named in the job's own env, outside any step
  const job = wf.replace(/(\n {2}replay:\n(?: {4}.*\n)*? {4}runs-on: [^\n]*\n)/, '$1    env:\n      d: ${{ runner.temp }}/watch-out/next\n');
  assert.notEqual(job, wf);
  assert.ok(sandboxViolations(job, ['replay']).length > 0, 'not caught: a job-level env entry');
});
// ci-sandbox.sh runs on GitHub's Linux runners only (GNU find, realpath; /etc is not /private/etc)
if (process.platform === 'linux') check('ci-sandbox.sh --take copies regular files only, never through a symlink, and refuses host paths as mounts (#199)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ga-take-')));
  const sh = path.join(qa, 'tools/ci-sandbox.sh');
  const take = (...a: string[]) => spawnSync(sh, ['--take', ...a], { encoding: 'utf8', env: { ...process.env, PATH: `${tmp}/nodocker:${process.env.PATH}` } });
  try {
    // a docker that lists no running sandbox, so this needs no daemon
    fs.mkdirSync(path.join(tmp, 'nodocker'));
    fs.writeFileSync(path.join(tmp, 'nodocker', 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const out = path.join(tmp, 'out');
    fs.mkdirSync(path.join(out, 'scored', 'd', 'nl\n'), { recursive: true });
    fs.writeFileSync(path.join(out, 'scored', 'a.md'), 'a');
    fs.writeFileSync(path.join(out, 'scored', 'd', 'b.json'), 'b');
    fs.writeFileSync(path.join(out, 'scored', 'd', 'nl\n', 'c'), 'c');
    fs.symlinkSync('/etc/passwd', path.join(out, 'scored', 'link'));
    fs.symlinkSync('/etc', path.join(out, 'scored', 'd', 'etc'));
    fs.symlinkSync('/etc', path.join(out, 'evil'));
    let r = take(out, 'scored', path.join(tmp, 'taken'));
    assert.equal(r.status, 0, r.stderr);
    const got = spawnSync('find', ['.', '-mindepth', '1', '-type', 'f', '-print0'], { cwd: path.join(tmp, 'taken'), encoding: 'utf8' }).stdout.split('\0').filter(Boolean).sort();
    // the last one sits in a directory whose name ends in a newline (review L8)
    assert.deepEqual(got, ['./a.md', './d/b.json', './d/nl\n/c']);
    for (const [rel, why] of [['scored/link', 'a symlink'], ['evil/passwd', 'a symlinked directory on the way'], ['evil', 'a symlinked directory'], ['../out/scored/a.md', 'a .. component'], ['/etc/passwd', 'an absolute REL']]) {
      r = take(out, rel, path.join(tmp, 'x'));
      assert.notEqual(r.status, 0, `${why} was taken`); assert.ok(!fs.existsSync(path.join(tmp, 'x')), `${why} was taken`);
    }
    r = take(out, '', path.join(tmp, 'x'));
    assert.equal(r.status, 2, 'an empty REL took the whole root'); assert.ok(!fs.existsSync(path.join(tmp, 'x')));
    // a docker that lists a running sandbox, or that fails: nothing is taken
    for (const [body, why] of [['echo abc123', /still running/], ['exit 1', /docker ps failed/]] as const) {
      fs.writeFileSync(path.join(tmp, 'nodocker', 'docker'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      r = take(out, 'scored/a.md', path.join(tmp, 'y'));
      assert.equal(r.status, 1); assert.match(r.stderr, why); assert.ok(!fs.existsSync(path.join(tmp, 'y')));
    }
    // refused before docker runs, so this needs no docker
    const rt = path.join(tmp, 'rt');
    for (const d of ['_runner_file_commands', 'ok']) fs.mkdirSync(path.join(rt, d), { recursive: true });
    for (const [m, env] of [['/:/x', {}], ['/etc:/x', {}], ['/run:/x', {}], [`${os.homedir()}:/x`, {}], [`${path.dirname(os.homedir())}:/x`, {}], ['rel:/x', {}],
      [`${rt}:/x`, { RUNNER_TEMP: rt }], [`${rt}/_runner_file_commands:/x`, { RUNNER_TEMP: rt }], [`${out}:/x`, { RUNNER_TEMP: rt }]] as const) {
      r = spawnSync(sh, ['--rw', m, '--', 'true'], { encoding: 'utf8', cwd: tmp, env: { ...process.env, ...env } });
      assert.equal(r.status, 2, `${m} ${JSON.stringify(env)}: ${r.stderr}`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('the walk reads every import form, takes the nearest package.json, and refuses a dangling import', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-closure-'));
  try {
    const w = (f: string, s: string) => { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), s); };
    w('package.json', '{}'); w('a/package.json', '{}');
    w('a/entry.ts', "import {\n  x,\n} from './b.ts';\nimport './side.ts';\nexport { y } from '../c/d.ts';\nconst z = await import('../e/f.mts');\nconst t = await import(`./tpl.ts`);\nimport eq = require('./req.ts');\n");
    w('a/b.ts', ''); w('a/side.ts', ''); w('c/d.ts', ''); w('e/f.mts', ''); w('a/tpl.ts', ''); w('a/req.ts', '');
    const c = importClosure(['a/entry.ts'], tmp);
    assert.deepEqual(c, ['a/b.ts', 'a/entry.ts', 'a/package.json', 'a/req.ts', 'a/side.ts', 'a/tpl.ts', 'c/d.ts', 'e/f.mts', 'package.json']);
    w('a/bad.ts', "import { q } from './missing.ts';\n");
    assert.throws(() => importClosure(['a/bad.ts'], tmp), /a\/bad\.ts: import '\.\/missing\.ts' resolves to no file/);
    // Comments are not read; a computed template is not followed; a query is not part of the path; a .d.ts takes no marker.
    w('a/quiet.ts', "// see import './gone.ts'\n/* from './gone.ts' */\nconst m = await import(`./x/${'n'}.ts`);\nimport './b.ts?v=1';\nimport type { T } from '../types/t.d.ts';\n");
    w('types/t.d.ts', ''); w('types/package.json', '{}');
    assert.deepEqual(importClosure(['a/quiet.ts'], tmp), ['a/b.ts', 'a/package.json', 'a/quiet.ts', 'types/t.d.ts']);
    // A directory is not a file; a wrongly relative import is not rescued from the repo root.
    w('a/dir.ts', "import './sub';\n"); fs.mkdirSync(path.join(tmp, 'a/sub'));
    assert.throws(() => importClosure(['a/dir.ts'], tmp), /a\/dir\.ts: import '\.\/sub' resolves to no file/);
    w('util.ts', ''); w('a/rel.ts', "import './util.ts';\n");
    assert.throws(() => importClosure(['a/rel.ts'], tmp), /resolves to no file/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('scorers() hashes the oracle\'s shell steps, which no import reaches', () => {
  const hashed = scorers().files;
  // The tracked ones, as scorers() hashes only tracked files (an untracked scratch script is not provenance).
  const tracked = spawnSync('git', ['ls-files', ':(glob)oracle/*.sh'], { cwd: qa, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  assert.ok(tracked.includes('oracle/run.sh'), 'git ls-files lists oracle/run.sh');
  for (const f of tracked) assert.ok(f in hashed, f);
});
check('without git, scorers() fingerprints the files present (same set and hashes as git) and records head and dirty as unknown', () => {
  const git = scorers();
  assert.equal(typeof git.dirty, 'boolean'); assert.match(git.head ?? '', /^[0-9a-f]{40}$/);
  // A copy of the tracked tree with no .git: what the Docker image holds (.dockerignore excludes .git).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-manifest-nogit-'));
  try {
    const tracked = spawnSync('git', ['ls-files', '-z'], { cwd: qa, encoding: 'utf8' }).stdout.split('\0').filter((f) => f && fs.existsSync(path.join(qa, f)));
    for (const f of tracked) { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.copyFileSync(path.join(qa, f), path.join(tmp, f)); }
    assert.ok(!fs.existsSync(path.join(tmp, '.git')));
    const bare = scorers(tmp);
    assert.ok(Object.keys(bare.files).length > 50, `only ${Object.keys(bare.files).length} files fingerprinted`);
    assert.deepEqual(Object.keys(bare.files), Object.keys(git.files));
    assert.deepEqual(bare.files, git.files);
    assert.equal(bare.sha256, git.sha256);
    assert.equal(bare.head, null); assert.equal(bare.dirty, null);
    // git on a tree that is a repository but not on PATH: the same answer.
    const noGit = scorers(qa, () => null);
    assert.equal(noGit.sha256, git.sha256); assert.equal(noGit.head, null); assert.equal(noGit.dirty, null);
    // `git status` failing alone leaves dirty unknown, never false.
    const flaky = scorers(qa, (cmd, args, cwd) => (args[0] === 'status' ? null : (() => { const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : null; })()));
    assert.equal(flaky.dirty, null); assert.equal(flaky.sha256, git.sha256);
    // A scratch file the pathspecs do not name is not fingerprinted.
    fs.writeFileSync(path.join(tmp, 'lib/scratch.ts'), 'x'); fs.writeFileSync(path.join(tmp, 'oracle/notes.txt'), 'x');
    assert.ok('lib/scratch.ts' in scorers(tmp).files); assert.ok(!('oracle/notes.txt' in scorers(tmp).files));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('without git, an unreadable fingerprinted file throws, as the git path does (F5c)', () => {
  if (process.getuid?.() === 0) return; // root reads mode-000 files
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-manifest-unreadable-'));
  try {
    fs.mkdirSync(path.join(tmp, 'lib')); fs.writeFileSync(path.join(tmp, 'lib/a.ts'), 'x'); fs.writeFileSync(path.join(tmp, 'lib/b.ts'), 'y');
    fs.chmodSync(path.join(tmp, 'lib/b.ts'), 0);
    assert.throws(() => scorers(tmp), /EACCES|permission denied/i);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
// AGENTS.md "Review leftovers": an issue labelled harm:* becomes a sub-issue of its class's issue. The workflow's
// class map must equal the one AGENTS.md lists, and its run block (run here under a stub gh) attaches only an issue
// with exactly one harm:* label that is not a class issue itself, when it has no parent or sits under another class
// issue (then it is moved).
check('the harm-routing workflow routes by the class map AGENTS.md lists', () => {
  const wf = fs.readFileSync(path.join(qa, '.github/workflows/harm-routing.yml'), 'utf8');
  const agents = fs.readFileSync(path.join(qa, 'AGENTS.md'), 'utf8');
  const decl = /declare -A parent=\(([^)]*)\)/.exec(wf);
  assert.ok(decl, 'harm-routing.yml has no class map');
  const pairs = (re: RegExp, text: string) => Object.fromEntries([...text.matchAll(re)].map((m) => [m[1], m[2]]));
  const wfMap = pairs(/\[(harm:[\w-]+|idea)\]=(\d+)/g, decl[1]);
  const rule = /^- Review leftovers[\s\S]*?(?=\n- |\n\n)/m.exec(agents);
  assert.ok(rule, 'AGENTS.md has no "Review leftovers" rule');
  assert.equal(Object.keys(wfMap).length, 6, 'expected the five harm classes and idea');
  assert.deepEqual(pairs(/`(harm:[\w-]+|idea)` #(\d+)/g, rule[0].replace(/\s+/g, ' ')), wfMap, 'AGENTS.md and the workflow name different class issues');
  // Least privilege and no injection: no token scope at the top, no action, no expression inside the script.
  assert.match(wf, /^permissions: \{\}$/m);
  assert.match(wf, /\n {4}permissions:\n {6}issues: write\n {4}steps:/);
  assert.doesNotMatch(wf, /^\s*(?:- )?uses:/m, 'harm-routing.yml uses an action');
  // The triggers and the job around the script, pinned whole: what fires it, with which token, for which issue.
  assert.ok(wf.includes(`\non:\n  issues:\n    types: [labeled, unlabeled]\n  workflow_dispatch:\n    inputs:\n      issue:
        description: Number of the issue to route\n        required: true\n        type: number\n\npermissions: {}\n\njobs:\n  route:
    if: github.event_name == 'workflow_dispatch' || startsWith(github.event.label.name, 'harm:') || github.event.label.name == 'idea'
    # On the job, not the workflow, so a run skipped by the if (a label that is not a class label) does not take the group's
    # one pending slot and cancel a pending routing run. GitHub's concurrency docs do not say how a skipped job is
    # treated; a lost run is retried with workflow_dispatch.
    concurrency:\n      group: harm-routing-\${{ github.event.issue.number || inputs.issue }}\n      cancel-in-progress: false\n    runs-on: ubuntu-24.04
    timeout-minutes: 5\n    permissions:\n      issues: write\n    steps:\n      - name: Attach the issue to its class issue\n        env:
          GH_TOKEN: \${{ github.token }}\n          REPO: \${{ github.repository }}\n          ISSUE: \${{ github.event.issue.number || inputs.issue }}
        run: |\n`), 'harm-routing.yml: its triggers, token or job changed');
  // No workflow-level concurrency: a skipped run (a label that is not a class label) would take the group's one pending slot
  // and cancel a pending routing run.
  assert.equal((wf.match(/^\S/gm) ?? []).filter((c) => c !== '#').length, 4, 'harm-routing.yml: a top-level key was added');
  const block = /\n {8}run: \|\n((?:(?: {10}.*)?\n)+)/.exec(wf);
  assert.ok(block, 'harm-routing.yml has no run block');
  const script = block[1].replace(/^ {10}/gm, '');
  assert.doesNotMatch(script, /\$\{\{/, 'an expression inside the run block');
  // Every feature the script needs, joined with && so any one missing skips it (macOS /bin/bash 3.2 has no declare -A);
  // CI must run it.
  const can = spawnSync('bash', ['-c', 'set -u; declare -A x=([a]=1) && mapfile -t y < /dev/null && e=() && : "${e[@]}" && command -v jq'], { encoding: 'utf8' });
  if (can.status !== 0) {
    assert.ok(!process.env.CI, 'CI must run the harm-routing script, which needs bash 4.4 and jq');
    console.log('note  harm-routing run block not executed here: it needs bash 4.4 and jq'); return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harm-routing-'));
  try {
    fs.mkdirSync(path.join(tmp, 'bin'));
    // The stub answers `gh api repos/R/issues/N [--jq F]` from N.json and logs each POST's arguments; it fails a POST
    // when the file `fail` exists.
    fs.writeFileSync(path.join(tmp, 'bin/gh'), [
      '#!/usr/bin/env bash',
      'if [ "$2" = -X ]; then echo "${*:3}" >> "$STUB/posts"; if [ -e "$STUB/fail" ]; then echo "HTTP 422: Validation Failed" >&2; exit 1; fi; exit 0; fi',
      'if [ "${3:-}" = --jq ]; then jq -r "$4" "$STUB/${2##*/}.json"; else cat "$STUB/${2##*/}.json"; fi', ''].join('\n'), { mode: 0o755 });
    const here = (k: number) => `https://api.github.com/repos/o/r/issues/${k}`;
    // Every class issue open with 3 sub-issues, unless a case says otherwise.
    // A class given as null is unreadable (its GET fails). action is the event's (labeled, unlabeled, or '' for a
    // dispatch); the workflow ignores it, and the cases pass it to show that.
    const route = (n: number, labels: string[], parentUrl: string | null, extra: object = {}, status: number | 'fails' = 0, classes: Record<number, object | null> = {}, action = 'labeled') => {
      for (const k of [261, 262, 263, 264, 265, 266]) {
        if (classes[k] === null) fs.rmSync(path.join(tmp, `${k}.json`), { force: true });
        else fs.writeFileSync(path.join(tmp, `${k}.json`), JSON.stringify({ id: 9000 + k, number: k, state: 'open', sub_issues_summary: { total: 3 }, ...classes[k] }));
      }
      fs.writeFileSync(path.join(tmp, `${n}.json`), JSON.stringify({ id: 9000 + n, number: n, parent_issue_url: parentUrl, labels: labels.map((name) => ({ name })), ...extra }));
      fs.rmSync(path.join(tmp, 'posts'), { force: true });
      const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, STUB: tmp, RUNNER_TEMP: tmp, REPO: 'o/r', ISSUE: String(n), ACTION: action } });
      if (status === 'fails') assert.notEqual(r.status, 0, `#${n}: ${r.stdout}${r.stderr}`);
      else assert.equal(r.status, status, `#${n}: ${r.stdout}${r.stderr}`);
      const posts = fs.existsSync(path.join(tmp, 'posts')) ? fs.readFileSync(path.join(tmp, 'posts'), 'utf8').trim() : '';
      return { out: r.stdout, posts };
    };
    assert.equal(route(300, ['P3', 'harm:output'], null).posts, 'POST repos/o/r/issues/265/sub_issues -F sub_issue_id=9300');
    assert.equal(route(301, ['harm:code-health'], null).posts, 'POST repos/o/r/issues/266/sub_issues -F sub_issue_id=9301');
    // Relabelled from one class to another (or the second of two labels removed): moved, never left behind.
    assert.equal(route(307, ['harm:score'], here(265)).posts, 'POST repos/o/r/issues/262/sub_issues -F sub_issue_id=9307 -F replace_parent=true');
    // An idea goes under the roadmap, and in and out of it like any class; label case does not matter (#268 W2, W3).
    assert.equal(route(314, ['idea'], null).posts, 'POST repos/o/r/issues/261/sub_issues -F sub_issue_id=9314');
    assert.equal(route(317, ['idea'], here(265)).posts, 'POST repos/o/r/issues/261/sub_issues -F sub_issue_id=9317 -F replace_parent=true');
    assert.equal(route(305, ['harm:output'], here(261)).posts, 'POST repos/o/r/issues/265/sub_issues -F sub_issue_id=9305 -F replace_parent=true');
    assert.equal(route(315, ['Harm:Score'], null).posts, 'POST repos/o/r/issues/262/sub_issues -F sub_issue_id=9315');
    // Its last class label removed: it leaves the class issue (#268 W2).
    const left = route(316, ['P3'], here(265), {}, 0, {}, 'unlabeled');
    assert.equal(left.posts, 'DELETE repos/o/r/issues/265/sub_issue -F sub_issue_id=9316');
    assert.ok(left.out.includes('#316 has no class label; detached from #265'), left.out);
    // An unknown harm: label is warned about and not counted: a typo does not pin an issue under its old class (#271 A2).
    const typo = route(325, ['harm:scor'], here(261), {}, 0, {}, 'labeled');
    assert.equal(typo.posts, 'DELETE repos/o/r/issues/261/sub_issue -F sub_issue_id=9325');
    assert.ok(typo.out.includes('::warning::harm:scor names no class issue'), typo.out);
    // The labels alone decide, whatever the event: a class issue's sub-issues are the issues carrying its label, so a
    // dispatch also detaches (it retries a failed or cancelled detach; #271 verify round 2).
    const redo = route(322, ['P3'], here(265), {}, 0, {}, '');
    assert.equal(redo.posts, 'DELETE repos/o/r/issues/265/sub_issue -F sub_issue_id=9322');
    // A refused detach, an unreadable class issue and a class issue in an unknown state fail with what failed (#271 N1, N3, N5).
    fs.writeFileSync(path.join(tmp, 'fail'), '');
    assert.ok(route(321, [], here(265), {}, 1, {}, 'unlabeled').out.includes('::error::could not detach #321 from #265: HTTP 422'));
    fs.rmSync(path.join(tmp, 'fail'));
    assert.ok(route(323, ['harm:output'], null, {}, 1, { 265: null }).out.includes('::error::could not read class issue #265; retry with workflow_dispatch:'));
    const odd = route(324, ['harm:output'], null, {}, 1, { 265: { state: undefined } });
    assert.ok(odd.out.includes('::error::class issue #265 reads as state null') && !odd.out.includes('is closed'), odd.out);
    // A closed class issue: the run fails before attaching (#268 W4).
    const shut = route(318, ['harm:output'], null, {}, 1, { 265: { state: 'closed' } });
    assert.equal(shut.posts, '');
    assert.ok(shut.out.includes('::error::#265 is closed'), shut.out);
    for (const [n, labels, parentUrl, says, extra] of [
      [302, ['P3'], null, '0 class labels', {}],
      [303, ['harm:output', 'harm:score'], null, '2 class labels', {}],
      [319, ['harm:output', 'idea'], null, '2 class labels', {}],
      [308, ['harm:output', 'harm:score'], here(265), '::warning::#308 has 2 class labels and stays under class issue #265', {}],
      [263, ['harm:isolation'], null, 'is a class issue itself', {}],
      [261, ['idea'], null, 'is a class issue itself', {}],
      [304, ['harm:output'], here(265), 'already under #265', {}],
      [320, ['harm:output'], here(150), 'a parent outside the class issues', {}],
      [309, ['harm:output'], 'https://api.github.com/repos/other/repo/issues/265', 'a parent outside the class issues', {}],
      [306, ['harm:new'], null, 'names no class issue', {}],
      [310, ['harm:output'], null, 'is a pull request', { pull_request: { url: 'x' } }],
    ] as const) {
      const r = route(n, [...labels], parentUrl, extra);
      assert.equal(r.posts, '', `#${n} was attached`);
      assert.ok(r.out.includes(says), `#${n}: ${r.out}`);
    }
    // An ISSUE that is not a plain number (a REST dispatch can send any string) stops before any call or annotation.
    // '٣' (Arabic-Indic three) tests something only where en_US.UTF-8 exists: there a [0-9] range in bash matches it.
    const wide = spawnSync('bash', ['-c', '[[ ٣ == [0-9] ]]'], { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } }).status === 0;
    if (!wide) console.log('note  no locale here where [0-9] matches other digits; the ٣ case tests nothing');
    for (const bad of ['12\n::warning::forged', '406/..', '', '٣', '012']) {
      const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'en_US.UTF-8', PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, STUB: tmp, RUNNER_TEMP: tmp, REPO: 'o/r', ISSUE: bad } });
      assert.equal(r.status, 1, `ISSUE ${JSON.stringify(bad)}: ${r.stdout}${r.stderr}`);
      assert.ok(!/^::warning::forged/m.test(r.stdout) && r.stdout.startsWith('::error::'), `ISSUE ${JSON.stringify(bad)}: ${r.stdout}`);
    }
    // Labels jq cannot read fail the run instead of reading as "no harm:* labels".
    assert.ok(route(312, [], null, { labels: null }, 'fails').posts === '');
    // A refused POST fails the run with the class issue's sub-issue count, not a bare API error.
    fs.writeFileSync(path.join(tmp, 'fail'), '');
    assert.ok(route(311, ['harm:output'], null, {}, 1, { 265: { sub_issues_summary: { total: 100 } } }).out.includes('::error::could not attach #311 under #265 (it has 100 sub-issues): HTTP 422'));
    assert.ok(route(313, ['harm:output'], null, {}, 1, { 265: { sub_issues_summary: undefined } }).out.includes('(it has an unknown number of sub-issues)'));
    fs.rmSync(path.join(tmp, 'fail'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
console.log(`${n}/${n} manifest checks`);
