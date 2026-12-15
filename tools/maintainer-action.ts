#!/usr/bin/env node
// The maintainer Action's script (action.yml): replay a fixture set on the PR's build and on its merge base's
// build with fixtures/replay.mts (the same replay the fixture watch and the PR watch run; no scorer of its own),
// confirm the changes with a rerun, and write a verdict per fixture and the totals as markdown.
//
// Usage: node tools/maintainer-action.ts --build <entry> --base-build <entry> [--subject codegraph]
//          [--fixture-set <name under fixtures/>] [--fail-on none|<classes>] [--summary file]
//   --fail-on: none (the default: report only), or a comma list of the classes that fail the run: regressions
//   (isRegression) and decoys (isDecoyHit, #216), e.g. regressions,decoys.
//   --summary: the markdown is appended to this file (the job summary) as the run goes, so a run cut short
//   (a job timeout) still shows how far it got; without it, printed.
// Exit: 0 fine; 1 a change of a class `--fail-on` names (a regression, a decoy hit);
//       2 the comparison could not be made: a bad input, a fixture set with no fixture, a replay that did not score
//         the whole set, or either build erroring on every fixture. The reason goes to the summary too.
//       A fixture erroring on both builds is rerun on both; one that errors on both again is listed, not compared.
// It reads no token and writes only the summary file and its own temp directory.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DECOY_RELINKED } from '../lib/fixture.ts';
import type { Backend } from '../lib/sandbox.ts';
import { code, decoyHit, diff, rerunNames, rows, withIssues, type Change, type Row } from './fixture-watch.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const qa = path.join(here, '..');
/** The default fixture set of each subject that has one (fixtures/<set>). */
export const DEFAULT_SETS: Record<string, string> = { codegraph: 'oracle-candidates', 'code-graph-rag': 'cgr-candidates', 'codebase-memory-mcp': 'cbm-candidates' };
const SET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The classes of change `--fail-on` can name; `none` names none. */
export const FAIL_ON = ['regressions', 'decoys'];
/** The classes a `--fail-on` value names: `none`, or a comma list of FAIL_ON, each once; spaces around each are allowed (#229 review, F4). */
export function failOnClasses(v: string): Set<string> {
  if (v.trim() === 'none') return new Set();
  const cs = v.split(',').map((c) => c.trim());
  if (cs.some((c) => !FAIL_ON.includes(c)) || new Set(cs).size !== cs.length) throw new Error(`--fail-on must be none or a comma list of ${FAIL_ON.join(', ')}; got ${JSON.stringify(v)}`);
  return new Set(cs);
}
// The replay's environment is an allow-list: what Node, the sandbox and the adapters read (each adapter then
// passes on less). Nothing else of the runner's reaches the build: no GITHUB_*/ACTIONS_* token, key or URL, and no
// value carrying credentials in a URL (any userinfo on a non-ssh scheme, or a password on ssh://; ssh://user@host is kept).
// DOCKER_* is passed whole, as lib/sandbox.ts's dockerEnv forwards it (DOCKER_TLS_VERIFY, DOCKER_CERT_PATH).
const PASS_ENV = /^(PATH|HOME|LANG|LC_[A-Z]+|TZ|TMPDIR|TERM|NODE_OPTIONS|NODE_NO_WARNINGS|XDG_(CACHE|CONFIG)_HOME|(DOCKER|GRAPH_ASSAY|CODEGRAPH|CGQA|CBM|CRG)_[A-Z0-9_]+)$/;
const SECRET_NAME = /TOKEN|SECRET|PASS|(^|_)PW(_|$)|CREDENTIAL|AUTH|KEY|_PAT$/i;
function urlHasCredentials(s: string): boolean {
  try {
    const u = new URL(s);
    return Boolean((u.username || u.password) && (u.protocol !== 'ssh:' || u.password !== ''));
  } catch { return false; }
}
/** Whether `v` holds a URL with credentials: any userinfo on a non-ssh scheme, or a password (`:`) on `ssh://`. */
export function hasUrlCredentials(v: string): boolean {
  if (!v.includes('@')) return false;
  // Whole-value WHATWG URL parse handles spaces, embedded control chars and special-scheme slash variants verbatim,
  // unless a tab/newline precedes a known URL scheme before the first `:` (where WHATWG would glue a prior line onto it).
  const firstColon = v.indexOf(':');
  if (!(firstColon > 0 && /[\t\r\n](?:ssh|https?|wss?|ftp|file)$/i.test(v.slice(0, firstColon))) && urlHasCredentials(v)) return true;
  // Split on ASCII whitespace so newline/tab-separated tokens never glue onto the next URL, then scan each token
  // monotonically (strictly O(n) — no regex backtracking).
  for (const tok of v.split(/[ \t\r\n]+/)) {
    if (!tok.includes('@') || !tok.includes(':')) continue;
    if (urlHasCredentials(tok)) return true;
    let pos = 0;
    while (pos < tok.length) {
      const colon = tok.indexOf(':', pos);
      if (colon < 0) break;
      let start = colon;
      while (start > 0 && /[A-Za-z0-9+.-]/.test(tok[start - 1])) start--;
      while (start < colon && !/[A-Za-z]/.test(tok[start])) start++;
      const rawScheme = tok.slice(start, colon);
      const after = colon + 1;
      const isSlash = (c: string | undefined) => c === '/' || c === '\\';
      const hasSlashes = tok[after] === '/' && tok[after + 1] === '/';
      const hasDoubleSlash = isSlash(tok[after]) && isSlash(tok[after + 1]);
      const spMatch = /(?:https?|wss?|ftp|file)$/i.exec(rawScheme);
      const exactSpecial = Boolean(spMatch && spMatch[0].length === rawScheme.length && spMatch[0].toLowerCase() !== 'file' && !isSlash(tok[start - 1]));
      if (spMatch && (hasDoubleSlash || exactSpecial)) {
        const spScheme = spMatch[0].toLowerCase();
        let authStart = after;
        while (authStart < tok.length && isSlash(tok[authStart])) authStart++;
        // `file:///` (3+ slashes) has an empty host and starts a local path, not an authority.
        if (spScheme === 'file' && authStart - after !== 2) { pos = Math.max(after, authStart); continue; }
        let end = authStart, at = -1;
        while (end < tok.length && !isSlash(tok[end]) && tok[end] !== '?' && tok[end] !== '#') {
          if (tok[end] === '@') at = end;
          end++;
        }
        if (at > authStart) return true;
        pos = tok[end - 1] === ':' && end - 1 > colon ? end - 1 : Math.max(after, end);
        continue;
      }
      if (hasSlashes && rawScheme.length > 0) {
        const authStart = after + 2;
        let end = authStart, at = -1;
        while (end < tok.length && tok[end] !== '/' && tok[end] !== '?' && tok[end] !== '#') {
          if (tok[end] === '@') at = end;
          end++;
        }
        if (at > authStart) {
          const userinfo = tok.slice(authStart, at);
          if (rawScheme.toLowerCase() !== 'ssh' || userinfo.includes(':')) return true;
        }
        pos = tok[end - 1] === ':' && end - 1 > colon ? end - 1 : Math.max(after + 2, end);
        continue;
      }
      pos = after;
    }
  }
  return false;
}
export const replayEnv = (env: Record<string, string | undefined>) => Object.fromEntries(Object.entries(env).filter(([k, v]) => PASS_ENV.test(k) && !SECRET_NAME.test(k) && !hasUrlCredentials(v ?? '')));
/** The allowed names left out for URL credentials in their value (named on stderr, never the value). */
export const droppedForUrlCredentials = (env: Record<string, string | undefined>) => Object.entries(env).filter(([k, v]) => PASS_ENV.test(k) && !SECRET_NAME.test(k) && hasUrlCredentials(v ?? '')).map(([k]) => k).sort();

/** A CHANGED row that is no relink: for a decoy, its caller left the graph (lib/fixture.ts scoreFixture). */
const lostCaller = (r: Row | undefined) => r?.verdict === 'CHANGED' && !r.detail.startsWith(DECOY_RELINKED);
/** A replay that says nothing about the guess: the caller left the graph, or the build failed to index (#262). */
const lostOrFailed = (r: Row | undefined) => lostCaller(r) || r?.verdict === 'ERROR';
/** A decoy whose caller is lost, or whose build fails to index, on either replay of this build: a regression,
 *  whichever replay came first (#231, #262). */
const lostOnEither = (c: Change, again: Row | undefined) => !!c.to.decoy && (lostOrFailed(c.to) || lostOrFailed(again));
/** A decoy hit on either replay of this build: the first, or the rerun when the first lost the caller or failed to
 *  index. A split between a hit and a lost caller or an ERROR counts in both classes, so no `fail-on` choice lets it
 *  pass (#233 G1, #262). */
const hitOnEither = (c: Change, again: Row | undefined) => !!c.from
  && (decoyHit(c.from, c.to) || (!!again && lostOrFailed(c.to) && decoyHit(c.from, { ...again, decoy: c.to.decoy })));

/**
 * Whether a change fails `fail-on regressions`, given the fixture's rerun on this build (`again`):
 * - FIXED on the merge base and anything else on this build (BROKEN, GUESSED, CHANGED: FIXED means every right
 *   edge is there and the caller is in the graph; or ERROR), unless the rerun on this build is FIXED. An unstable
 *   change counts too. A decoy hit is not a regression of a fix: it is its own class (isDecoyHit), unless either
 *   replay on this build reads a lost caller (#231); then it counts in both.
 * - any verdict on the merge base and ERROR on this build, when the rerun errors again (a crash cannot pass).
 */
export function isRegression(c: Change, again: Row | undefined): boolean {
  if (!c.from || (decoyHit(c.from, c.to) && !lostOnEither(c, again))) return false;
  if (c.from.verdict === 'FIXED' && c.to.verdict !== 'FIXED') return again?.verdict !== 'FIXED';
  return c.to.verdict === 'ERROR' && (!again || again.verdict === 'ERROR');
}
/**
 * Whether a change fails `fail-on decoys` (#216): a decoy that read FIXED on the merge base reads BROKEN, GUESSED or
 * CHANGED by a relink on this build (it makes the guess the decoy guards against; decoyHit), unless the rerun on this
 * build is FIXED. An unstable change counts too, and so does a hit on the rerun when the first replay lost the
 * caller or failed to index: a split between a hit and a lost caller or an ERROR is both a decoy hit and a regression
 * (#231, #233 G1, #262).
 */
export function isDecoyHit(c: Change, again: Row | undefined): boolean {
  return hitOnEither(c, again) && again?.verdict !== 'FIXED';
}

// Detail text is the PR build's output: inline code only (no link, image or HTML), and a pipe escaped for the table.
const cell = (s: string) => code(s.slice(0, 160)).replace(/\|/g, '\\|');
const tally = (rs: Row[]) => Object.entries(rs.reduce((t, r) => ({ ...t, [r.verdict]: (t[r.verdict] ?? 0) + 1 }), {} as Record<string, number>)).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
const LABEL: Record<string, string> = { regression: 'REGRESSION', decoy: 'decoy hit', fixed: 'fixed', edges: 'wrong edges changed', changed: 'changed', error: 'ERROR', recovered: 'indexes again', 'prev-error': 'errored on the merge base', unstable: 'unstable (reruns disagree)', new: 'new' };

/** Why the two replays cannot be compared, or null: either side all ERROR after error reruns. */
export function unhealthy(prev: Row[], next: Row[], again?: Map<string, Row>): string | null {
  if (prev.length && prev.every((r) => r.verdict === 'ERROR')) return 'the merge base failed to index every fixture (is the base build, or the Node running it, broken?)';
  if (next.length && next.every((r) => r.verdict === 'ERROR' && (again?.get(r.name)?.verdict ?? 'ERROR') === 'ERROR')) return 'this build failed to index every fixture (is the build, or the Node running it, broken?)';
  return null;
}

/** The fixtures ERROR on both replays. */
export const bothErrors = (prev: Row[], next: Row[]) => {
  const errs = new Set(prev.filter((r) => r.verdict === 'ERROR').map((r) => r.name));
  return next.filter((r) => r.verdict === 'ERROR' && errs.has(r.name)).map((r) => r.name).sort();
};
/** `rows` with each row of the same name in `again` put in its place. */
const replaced = (rows: Row[], again: Row[]) => { const m = new Map(again.map((r) => [r.name, r])); return rows.map((r) => m.get(r.name) ?? r); };

/** The markdown after the heading: totals, then every fixture's verdict on both builds, changed ones first. */
export function summarize(o: { prev: Row[]; next: Row[]; changes: Change[]; again: Map<string, Row>; failOn: string; problem?: string | null; bothError?: string[] }): string {
  const bothError = new Set(o.bothError ?? []);
  const byName = new Map(o.changes.map((c) => [c.name, c]));
  const before = new Map(o.prev.map((r) => [r.name, r]));
  // Nothing was compared when there is a problem: no row is called a regression or a decoy hit.
  const classes = failOnClasses(o.failOn);
  const regression = (c: Change) => !o.problem && isRegression(c, o.again.get(c.name));
  const hit = (c: Change) => !o.problem && isDecoyHit(c, o.again.get(c.name));
  const regressions = o.changes.filter(regression); const hits = o.changes.filter(hit);
  const fails = [classes.has('regressions') && regressions.length ? 'a regression' : '', classes.has('decoys') && hits.length ? 'a decoy hit' : ''].filter(Boolean);
  const order = [...o.next].sort((a, b) => Number(byName.has(b.name)) - Number(byName.has(a.name)) || a.name.localeCompare(b.name));
  const verdict = o.problem ? 'not compared' : classes.size ? (fails.length ? `failing: ${fails.join(' and ')}` : 'passing') : '';
  const lines = ['', `- merge base (table): ${tally(o.prev)}`, `- this build (table): ${tally(o.next)}`,
    `- changed: ${o.changes.length} (${regressions.length} regression(s), ${hits.length ? `${hits.length} decoy hit(s), ` : ''}${o.changes.filter((c) => c.kind === 'fixed').length} fixed)`,
    ...(bothError.size ? [`- erroring on both builds, rerun on both and erroring again (not compared): ${bothError.size} (${[...bothError].join(', ')})`] : []),
    `- fail-on: ${FAIL_ON.filter((k) => classes.has(k)).join(',') || 'none'}${verdict ? ` (${verdict})` : ''}`, '', // normalized (#231)
    'The whole set is replayed on both builds, by the replay the fixture watch uses; table totals count the comparison rows below (after merge-base and both-build error reruns; this-build confirmation reruns appear in the change column). A verdict is BROKEN (the bug is there), GUESSED (there, but marked as a guess), FIXED (no wrong edge, every right edge), CHANGED (wrong edge gone, but a right edge is missing, the caller left the graph, or the caller of a decoy guesses a renamed copy of its target) or ERROR (index failed). A regression: FIXED on the merge base and not FIXED here (unless a rerun here is FIXED), or an index that fails here twice. A decoy hit: a decoy fixture, which marks a guess a change should not make, read FIXED on the merge base and reads BROKEN, GUESSED, or CHANGED by a relink, here (unless a rerun here is FIXED); it is not a regression of a fix, unless one replay here makes the guess and the other loses the caller of the decoy: then it counts as both.', '',
    '| fixture | upstream issue | merge base | this build | change |', '|---|---|---|---|---|'];
  for (const r of order) {
    const c = byName.get(r.name);
    let text = '';
    if (c) {
      const again = o.again.get(c.name);
      // A decoy's rerun with the same verdict but another detail (a relink vs a lost caller) shows that detail (#233 G2).
      const note = again && again.verdict !== c.to.verdict ? `; rerun on this build: ${again.verdict}`
        : again && c.to.decoy && again.detail !== c.to.detail ? `; rerun on this build: ${again.verdict}: ${cell(again.detail)}` : '';
      // Labelled by the classes it fails; a split between a decoy hit and a lost caller can fail both (#233 G1).
      const heads = [classes.has('regressions') && regression(c) ? 'REGRESSION' : '', classes.has('decoys') && hit(c) ? 'DECOY HIT' : ''].filter(Boolean);
      const own = heads.length === 1 && c.kind === (heads[0] === 'REGRESSION' ? 'regression' : 'decoy');
      text = heads.length ? `${heads.join(' and ')}${own ? '' : ` (${LABEL[c.kind] ?? c.kind}${note})`}` : `${LABEL[c.kind] ?? c.kind}${note}`;
      if (c.kind !== 'fixed' && c.to.detail) text += `: ${cell(c.to.detail)}`;
    } else if (bothError.has(r.name)) text = 'errors on both builds (not compared)';
    lines.push(`| ${r.name} | ${r.issue ? `#${r.issue}` : '-'} | ${before.get(r.name)?.verdict ?? '-'} | ${r.verdict} | ${text} |`);
  }
  return lines.join('\n') + '\n';
}

function opt(args: string[], k: string): string | undefined {
  const i = args.indexOf(k);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${k} needs a value`);
  return v;
}

/** What the summary says about the isolation a replay ran under (lib/sandbox.ts `backend`, which the replay records, #243). */
const ISOLATION = new Map<unknown, string>(Object.entries({
  unshare: 'unshare, no network',
  docker: 'docker, no network',
  none: 'none, the fixtures were indexed with network access and this user\'s file permissions',
} satisfies Record<Backend, string>));

/** One replay of `build` over `set`, through fixtures/replay.mts: the rows it scored. Exit 1 (some ERROR) is a result; 2 or no file is not. */
function replay(subject: string, setDir: string, build: string, out: string, names: string[], isolated: (how: string) => void): Row[] {
  const r = spawnSync(process.execPath, [path.join(qa, 'fixtures/replay.mts'), '--subject', subject, '--root', setDir, build, ...names, '--json', out], { encoding: 'utf8', env: replayEnv(process.env), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  // The replay's output is the PR build's: inline code only in the summary, as a detail is (F8).
  if (r.status === null || r.status > 1 || !fs.existsSync(out)) throw new Error(`replay of ${build} failed (exit ${r.status ?? r.signal}): ${code((r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | '))}`);
  console.error(`replayed ${build}: ${r.stdout.trim().split('\n').pop()}`);
  const result = JSON.parse(fs.readFileSync(out, 'utf8'));
  isolated(ISOLATION.get(result.isolation) ?? 'not recorded');
  return rows(result);
}

/** Require `rs` to hold every fixture in `want` and nothing extra (a partial replay is not a pass for the missing ones). */
function requireFixtures(side: string, rs: Row[], want: string[]): Row[] {
  const got = new Set(rs.map((r) => r.name));
  const missing = want.filter((n) => !got.has(n));
  if (missing.length || rs.length !== want.length) throw new Error(`the replay of ${side} did not score the whole set (missing: ${missing.join(', ') || 'none'})`);
  return rs;
}

/** Thrown for a comparison that could not be made (exit 2); its message goes to the summary. */
class CouldNotCompare extends Error {}

export function main(args: string[]): number {
  // The summary file first, so every later exit-2 path can leave its reason there (F14).
  const summary = opt(args, '--summary');
  const out = (s: string) => { if (summary) fs.appendFileSync(summary, s); else process.stdout.write(s); };
  try {
    return run(args, out);
  } catch (e) {
    out(`\n**graph-assay: could not compare: ${(e as Error).message.replace(/[\r\n]+/g, ' ')}**\n\n`);
    throw e;
  }
}

function run(args: string[], out: (s: string) => void): number {
  const subject = opt(args, '--subject') ?? 'codegraph';
  const build = opt(args, '--build'); const base = opt(args, '--base-build');
  if (!build || !base) throw new Error('--build and --base-build are both needed');
  const set = opt(args, '--fixture-set') ?? DEFAULT_SETS[subject];
  if (!set) throw new Error(`${subject} has no default fixture set: pass --fixture-set`);
  if (!SET_NAME.test(set)) throw new Error(`bad --fixture-set: ${set}`);
  const failOn = opt(args, '--fail-on') ?? 'none';
  const classes = failOnClasses(failOn);
  const setDir = path.join(qa, 'fixtures', set);
  if (!fs.existsSync(setDir) || !fs.statSync(setDir).isDirectory()) throw new Error(`no fixture set ${set} under fixtures/`);
  for (const b of [build, base]) if (!fs.existsSync(b)) throw new Error(`no such build: ${b}`);
  if (fs.realpathSync(build) === fs.realpathSync(base)) throw new Error('--build and --base-build are the same file: nothing would be compared (build the merge base into its own directory)');
  const all = fs.readdirSync(setDir).filter((n) => fs.existsSync(path.join(setDir, n, 'expect.json'))).sort();
  if (!all.length) throw new Error(`fixture set ${set} holds no fixture (no directory with an expect.json): nothing would be compared`);
  const dropped = droppedForUrlCredentials(process.env);
  if (dropped.length) console.error(`maintainer-action: not passed to the replay (a URL with credentials in its value): ${dropped.join(', ')}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-action-'));
  // Written as it goes: a job that times out still shows the heading and the replays that finished.
  out(`### graph-assay: ${subject}, fixture set ${set} (${all.length} fixtures)\n\n`);
  try {
    // Each isolation is named once, before the first replay that ran under it.
    const named = new Set<string>();
    const isolated = (how: string) => { if (!named.has(how)) { named.add(how); out(`- isolation: ${how}\n`); } };
    const play = (b: string, file: string, names: string[] = []) => withIssues(replay(subject, setDir, path.resolve(b), path.join(work, file), names, isolated), setDir);
    let prev = play(base, 'prev.json');
    out(`- replayed the merge base (first replay): ${tally(prev)}\n`);
    let next = play(build, 'next.json');
    out(`- replayed this build (first replay): ${tally(next)}\n`);
    // The whole set or nothing: a replay that dropped a fixture is not a pass for it.
    requireFixtures('merge base', prev, all);
    requireFixtures('this build', next, all);
    // A fixture erroring on both builds is rerun on both, and one erroring only on the merge base is rerun there: the
    // rerun's verdicts stand in for the first ones, so one that indexes again is compared as usual (a merge base that
    // timed out once cannot hide a regression), and one erroring on both again is listed, uncompared.
    const both = bothErrors(prev, next);
    const nextErr = new Set(next.filter((r) => r.verdict === 'ERROR').map((r) => r.name));
    const baseOnly = prev.filter((r) => r.verdict === 'ERROR' && !nextErr.has(r.name)).map((r) => r.name).sort();
    const baseErr = [...both, ...baseOnly].sort();
    if (baseErr.length) prev = replaced(prev, requireFixtures('merge base (error rerun)', play(base, 'eprev.json', baseErr), baseErr));
    if (both.length) {
      next = replaced(next, requireFixtures('this build (error rerun)', play(build, 'enext.json', both), both));
      out(`- reran ${both.length} fixture(s) erroring on both builds on both\n`);
    }
    if (baseOnly.length) out(`- reran ${baseOnly.length} fixture(s) erroring only on the merge base there\n`);
    const bothError = bothErrors(prev, next);
    // As the PR watch: a change of verdict or wrong edges counts only if a rerun on both builds says the same.
    // A fixture the merge base scored that errors here is rerun here (unless already rerun in `both`): a failure counts
    // only if it repeats, and checking health afterwards lets a small set recover from one timeout per fixture.
    const bothSet = new Set(both);
    const picked = rerunNames(prev, next);
    const scored = new Set(prev.filter((r) => r.verdict !== 'ERROR').map((r) => r.name));
    const errored = next.filter((r) => r.verdict === 'ERROR' && scored.has(r.name) && !bothSet.has(r.name)).map((r) => r.name);
    const confirmList = [...picked, ...errored].sort();
    const confirmPrev = picked.length ? requireFixtures('merge base (confirmation rerun)', play(base, 'cprev.json', picked), picked) : [];
    const confirmNext = confirmList.length ? requireFixtures('this build (confirmation rerun)', play(build, 'cnext.json', confirmList), confirmList) : [];
    if (picked.length || errored.length) out(`- reran ${picked.length} changed fixture(s) on both builds and ${errored.length} erroring one(s) on this build\n`);
    // Only a fixture erroring on both builds after the reruns is quiet; one the merge base could not index twice that
    // this build scores is listed as having errored on the merge base.
    const changes = diff(prev, next, { erroring: new Set(bothError), ...(picked.length ? { confirmPrev, confirmNext } : {}) });
    const again = new Map(confirmNext.map((r) => [r.name, r]));
    const problem = unhealthy(prev, next, again);
    if (problem) {
      out(summarize({ prev, next, changes, again, failOn, problem, bothError }));
      throw new CouldNotCompare(problem);
    }
    out(summarize({ prev, next, changes, again, failOn, bothError }) + '\n');
    const bad = classes.has('regressions') ? changes.filter((c) => isRegression(c, again.get(c.name))) : [];
    const hits = classes.has('decoys') ? changes.filter((c) => isDecoyHit(c, again.get(c.name))) : [];
    if (bad.length) console.error(`regressions (FIXED before and not now, or an index that fails twice): ${bad.map((c) => c.name).join(', ')}`);
    if (hits.length) console.error(`decoy hits (a decoy FIXED before reads BROKEN, GUESSED, or CHANGED by a relink, now): ${hits.map((c) => c.name).join(', ')}`);
    return bad.length || hits.length ? 1 : 0;
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

// Node loads the main module by its real path, so argv[1] is resolved too: a symlinked action path still runs main.
const entry = (a: string) => { try { return fs.realpathSync(a); } catch { return path.resolve(a); } };
if (process.argv[1] && entry(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error(`maintainer-action: ${e instanceof CouldNotCompare ? 'could not compare: ' : ''}${(e as Error).message}`); process.exit(2); }
}
