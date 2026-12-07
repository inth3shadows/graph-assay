#!/usr/bin/env node
// Scored build diff from two codegraph builds (#191 step 3): run the compiler oracle on the corpus's dev repos once per
// build, then compare the two runs with differential/scored.ts. What the edgediff workflow's `scored` job runs.
//
// Usage: node differential/scored-builds.ts <old codegraph.js> <new codegraph.js> <repos dir> --out <dir>
//          [--corpus corpus/v1.txt] [--split dev] [--scip-cache dir] [--md out] [--json out] [--show N]
//   <repos dir>: the corpus clones, as `node differential/builds.ts --fetch <repos dir>` makes them (one dir per name).
//   --out: a new or empty dir; it gets base/ and head/ (each a results dir: work/ and manifest.json), scip/ (the SCIP
//   cache both builds share, unless --scip-cache names a lasting one), logs/ (one log per oracle run)
//   and times.json (seconds per side and repo).
// Each repo runs oracle/run.sh once per build (CODEGRAPH_BUILD), with one SCIP cache for both: run.sh keys the index by
// the repo's commit and the SCIP tools, so the second build indexes codegraph only. npm rows are set up first from
// docker/<name>-package-lock.json (`npm ci --ignore-scripts`), as tools/repro.ts does. A side's manifest is `complete`
// only when run.sh exited 0 on every repo; otherwise it is `failed` and names them, and scored.ts reports the
// comparison incomplete.
// Exit codes are scored.ts's: 0 no regression, 1 some regression, 2 usage, an incomplete comparison or an error.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CORPUS, readRepos } from './builds.ts';
import { compareRuns, markdown, oracleCode, regressions, Refused } from './scored.ts';
import { tools } from '../lib/manifest.ts';
import { isMain } from '../lib/main.ts';

const qa = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LANG = { python: 'python', go: 'go', typescript: 'ts', javascript: 'ts' };
export const lockOf = (name: string, root = qa) => path.join(root, 'docker', `${name}-package-lock.json`);
// Oracle switches never inherited from the caller: each could change the verdicts or select a stale snapshot (tools/repro.ts).
// ORACLE_SUBJECT_FAILED is set by run.sh itself; one left in the caller's shell would mark every run failed.
export const DROP = ['ORACLE_DISABLE', 'ORACLE_MODE', 'ORACLE_LANG', 'ORACLE_SNAPSHOT', 'ORACLE_REDACT', 'CGQA_BUILD', 'CGQA_SUBJECT', 'ORACLE_SUBJECT_FAILED'];
/** One step's limit: a hung index is a failed repo, not a cancelled job with no report. Ten oracle runs (five dev repos,
 * two builds) at this limit plus setup fit in the scored job's 120 minutes; a normal run takes under a minute. */
export const RUN_TIMEOUT_MS = 8 * 60 * 1000;
let timeoutBin: boolean | undefined;
/** Whether coreutils `timeout` is on PATH (it is on Linux; stock macOS lacks it). */
export const hasTimeout = () => (timeoutBin ??= spawnSync('timeout', ['--version'], { stdio: 'ignore' }).status === 0);
/** A clone's HEAD, or why git could not say (named in the refusal). */
const gitHead = (dir: string) => {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : `no commit (git: ${(r.error?.message ?? r.stderr.trim().split('\n')[0]) || `exit ${r.status}`})`;
};

/** The rows to run, with their clone dirs; refuses a missing clone, a clone not at its pin (the manifest records the
 * pin, so it must be what is indexed), a language the oracle has no runner for here, and an npm row without its lock,
 * before anything runs. */
export function plan(repos, reposDir: string, root = qa, headOf = gitHead) {
  return repos.map((r) => {
    const dir = path.join(reposDir, r.name);
    if (!fs.existsSync(path.join(dir, '.git'))) throw new Refused(`${r.name}: no clone at ${dir} (node differential/builds.ts --fetch ${reposDir})`);
    const head = headOf(dir);
    if (head !== r.sha) throw new Refused(`${r.name}: clone at ${dir} is at ${head}, not its pin ${r.sha} (node differential/builds.ts --fetch ${reposDir})`);
    const lang = Object.hasOwn(LANG, r.language) ? LANG[r.language] : undefined;
    if (!lang) throw new Refused(`${r.name}: language ${r.language} has no oracle runner here`);
    if (r.setup === 'npm' && !fs.existsSync(lockOf(r.name, root))) throw new Refused(`${r.name}: setup npm needs ${path.relative(root, lockOf(r.name, root))}`);
    if (r.setup !== '-' && r.setup !== 'npm' && r.setup !== undefined) throw new Refused(`${r.name}: unknown setup ${r.setup}`);
    return { ...r, dir, lang };
  });
}

const sha256 = (f: string) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
/** A side's manifest in the shape scored.ts checks: status, SCIP tool versions, repo pins, and the oracle code's hashes. */
export function sideManifest(rows, status: string, failures: string[], build: string, root = qa) {
  return { schema: 'graph-assay/scored-side@1', status, ...(failures.length ? { failures } : {}), build,
    versions: { tools: tools() }, repos: rows.map((r) => ({ name: r.name, sha: r.sha })),
    files: Object.fromEntries([...oracleCode(root)].sort().map((f) => [f, sha256(path.join(root, f))])) };
}

/** Runs one step into its log; returns null on success, else why it failed (exit code, signal, spawn error or timeout),
 * also appended to the log. With a timeout the step runs under coreutils `timeout`, which signals its whole process
 * group (SIGTERM, then SIGKILL 30 s later), so the indexers a step started die with it. */
export function run(cmd: string, argv: string[], log: string, opts: { cwd?: string; env?: Record<string, string>; timeout?: number } = {}) {
  const fd = fs.openSync(log, 'w');
  try {
    // Without coreutils timeout (stock macOS) the limit falls back to spawnSync's, which ends the step's own process only.
    const group = Boolean(opts.timeout) && hasTimeout();
    const [c, a] = group ? ['timeout', ['-k', '30', `${opts.timeout / 1000}s`, cmd, ...argv]] : [cmd, argv];
    const t0 = Date.now();
    const r = spawnSync(c, a, { cwd: opts.cwd ?? qa, env: opts.env, stdio: ['ignore', fd, fd],
      ...(opts.timeout && !group ? { timeout: opts.timeout, killSignal: 'SIGKILL' as const } : {}) });
    const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
    // timeout(1) exits 124 on a timeout (137 when the grace period ran out too); a step exiting 124 or 137 itself, before
    // the limit, keeps its own code. 127: timeout could not find the command.
    const timedOut = code === 'ETIMEDOUT' || (group && (r.status === 124 || r.status === 137) && Date.now() - t0 >= opts.timeout);
    const why = timedOut ? `timed out after ${opts.timeout / 1000}s` : r.error ? `failed to run (${code ?? r.error.message})`
      : r.signal ? `killed by ${r.signal}` : group && r.status === 127 ? 'failed to run (exit 127)' : r.status !== 0 ? `exited ${r.status}` : null;
    if (why) fs.writeSync(fd, `\nscored-builds: ${path.basename(cmd)} ${why}\n`);
    return why;
  } finally { fs.closeSync(fd); }
}

/** `script` is the oracle runner (tests pass a stand-in); every other step is the same. */
export function runBoth(oldBuild: string, newBuild: string, rows, outArg: string, script = 'oracle/run.sh', scipCache = path.join(outArg, 'scip')) {
  // Every path the runner gets is absolute: oracle/run.sh changes directory, and runs from qa, not the caller's dir.
  const out = path.resolve(outArg);
  for (const d of ['logs', 'base/work', 'head/work']) fs.mkdirSync(path.join(out, d), { recursive: true });
  fs.mkdirSync(scipCache, { recursive: true });
  const env: Record<string, string> = { ...process.env as Record<string, string>, ORACLE_SCIP_CACHE: path.resolve(scipCache), ORACLE_SHOW: '0', CODEGRAPH_KERNEL: '0' };
  for (const k of DROP) delete env[k];
  // npm rows: run.sh borrows the clone's node_modules. What this adds to the clone (the lock, node_modules) is removed
  // at the end, so the shared --fetch clone is left as it was for builds.ts.
  // Only paths git does not track are touched, and both are removed at the end even when they were there before (an
  // interrupted run's); a tracked lock is refused rather than overwritten.
  const added: string[] = [];
  try {
    for (const r of rows.filter((x) => x.setup === 'npm')) {
      for (const f of ['package-lock.json', 'node_modules']) {
        if (spawnSync('git', ['ls-files', '--error-unmatch', f], { cwd: r.dir, stdio: 'ignore' }).status === 0) throw new Refused(`${r.name}: ${f} is tracked in the clone; setup npm would overwrite it`);
        added.push(path.join(r.dir, f));
      }
      fs.copyFileSync(lockOf(r.name), path.join(r.dir, 'package-lock.json'));
      const why = run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], path.join(out, 'logs', `setup-${r.name}.log`), { cwd: r.dir, env, timeout: RUN_TIMEOUT_MS });
      if (why) throw new Error(`${r.name}: npm ci ${why} (logs/setup-${r.name}.log)`);
    }
    return oracleBoth(oldBuild, newBuild, rows, out, script, env);
  } finally { for (const f of added) fs.rmSync(f, { recursive: true, force: true }); }
}

function oracleBoth(oldBuild: string, newBuild: string, rows, out: string, script: string, env: Record<string, string>) {
  const times = {};
  for (const [side, build] of [['base', oldBuild], ['head', newBuild]] as const) {
    const failures = [];
    for (const r of rows) {
      const t0 = Date.now();
      const why = run('bash', [path.resolve(qa, script), r.name, path.resolve(r.dir), r.lang], path.join(out, 'logs', `oracle-${side}-${r.name}.log`),
        { env: { ...env, CODEGRAPH_BUILD: path.resolve(build), ORACLE_WORK: path.join(out, side, 'work'), ORACLE_EXCLUDE: r.exclude.join(',') }, timeout: RUN_TIMEOUT_MS });
      times[`${side}/${r.name}`] = Math.round((Date.now() - t0) / 1000);
      fs.writeFileSync(path.join(out, 'times.json'), JSON.stringify(times, null, 1));
      if (why) failures.push(`${r.name}: ${path.basename(script)} ${why} (logs/oracle-${side}-${r.name}.log)`);
    }
    fs.writeFileSync(path.join(out, side, 'manifest.json'), JSON.stringify(sideManifest(rows, failures.length ? 'failed' : 'complete', failures, path.resolve(build)), null, 1));
  }
  return times;
}

if (isMain(import.meta.url)) {
  const usage = 'usage: node differential/scored-builds.ts <old codegraph.js> <new codegraph.js> <repos dir> --out <dir> [--corpus f] [--split dev] [--scip-cache dir] [--md out] [--json out] [--show N]';
  try {
    const args = process.argv.slice(2);
    const opt = (k: string, d: string | null = null) => { const i = args.indexOf(k); if (i < 0) return d; const v = args[i + 1]; if (v === undefined || v.startsWith('--')) throw new Refused(`${k} needs a value`); args.splice(i, 2); return v; };
    const outArg = opt('--out'); const out = outArg && path.resolve(outArg); const corpus = opt('--corpus', CORPUS); const split = opt('--split', 'dev');
    const md = opt('--md'); const json = opt('--json'); const showArg = opt('--show'); const scipCache = opt('--scip-cache');
    const show = showArg === null ? 20 : Number(showArg);
    if (args.length !== 3 || args.some((a) => a.startsWith('--')) || !out || !Number.isInteger(show) || show < 0) throw new Refused(usage);
    const [oldBuild, newBuild, reposDir] = args;
    for (const b of [oldBuild, newBuild]) if (!fs.existsSync(b)) throw new Refused(`no build at ${b}`);
    if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Refused(`--out ${out} is not empty`);
    const rows = plan(readRepos(corpus, split), reposDir);
    if (!rows.length) throw new Refused(`${corpus} has no ${split} rows`);
    const times = runBoth(oldBuild, newBuild, rows, out, 'oracle/run.sh', scipCache ?? undefined);
    // name every failed oracle run first: when all failed, compareRuns refuses with nothing to compare
    for (const side of ['base', 'head']) for (const f of JSON.parse(fs.readFileSync(path.join(out, side, 'manifest.json'), 'utf8')).failures ?? []) console.error(`scored-builds: ${side}: ${f}`);
    const r = compareRuns(path.join(out, 'base'), path.join(out, 'head'));
    const total = Object.values<number>(times).reduce((a, b) => a + b, 0);
    const text = `${markdown(r, show)}\nOracle wall time: ${total}s over ${rows.length} repos and two builds (${Object.entries(times).map(([k, v]) => `${k} ${v}s`).join(', ')}).\n`;
    if (md) fs.writeFileSync(md, text); else process.stdout.write(text);
    if (json) fs.writeFileSync(json, JSON.stringify({ ...r, times }, null, 1));
    const n = regressions(r);
    console.error(`scored-builds: ${n} regressed site(s) across ${Object.keys(r.dirs).length} work dir(s)${r.unscored ? '; unscored' : ''}${r.failed.length || r.incomplete.length ? '; incomplete' : ''}`);
    process.exitCode = r.failed.length || r.incomplete.length ? 2 : n ? 1 : 0;
  } catch (e) {
    console.error(`scored-builds: ${e instanceof Refused ? '' : 'error: '}${e.message}`); process.exitCode = 2;
  }
}
