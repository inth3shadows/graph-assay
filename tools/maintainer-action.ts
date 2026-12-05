#!/usr/bin/env node
// The maintainer Action's script (action.yml): replay a fixture set on the PR's build and on its merge base's
// build with fixtures/replay.mts (the same replay the fixture watch and the PR watch run; no scorer of its own),
// confirm the changes with a rerun on both, and write a verdict per fixture and the totals as markdown.
//
// Usage: node tools/maintainer-action.ts --build <entry> --base-build <entry> [--subject codegraph]
//          [--fixture-set <name under fixtures/>] [--fail-on none|regressions] [--summary file]
//   --summary: the markdown is appended to this file (the job summary); without it, printed.
// Exit: 0 fine; 1 `--fail-on regressions` and a fixture went from FIXED to BROKEN, GUESSED or ERROR;
//       2 the comparison could not be made (a bad input, or a replay that did not score the whole set).
// It reads no token and writes only the summary file and its own temp directory.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { diff, rerunNames, rows, withIssues, type Change, type Row } from './fixture-watch.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const qa = path.join(here, '..');
/** The default fixture set of each subject that has one (fixtures/<set>). */
export const DEFAULT_SETS: Record<string, string> = { codegraph: 'oracle-candidates', 'code-graph-rag': 'cgr-candidates', 'codebase-memory-mcp': 'cbm-candidates' };
const SET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const FAIL_ON = ['none', 'regressions'];
// Dropped from the replay's environment: credentials and the runner's own variables (no token reaches the build).
const SECRET_ENV = /^(GITHUB_|ACTIONS_|RUNNER_|INPUT_|GH_|NPM_)|TOKEN|SECRET|PASSWORD|CREDENTIAL|API_?KEY/i;

/** A fixture that was passing and now is not: FIXED to BROKEN, GUESSED, or ERROR (an index that fails hides the bug). */
export const isRegression = (c: Change) => c.kind === 'regression' || (c.kind === 'error' && c.from?.verdict === 'FIXED');

const clean = (s: string, n = 160) => s.replace(/[\r\n|`<]+/g, ' ').trim().slice(0, n);
const tally = (rs: Row[]) => Object.entries(rs.reduce((t, r) => ({ ...t, [r.verdict]: (t[r.verdict] ?? 0) + 1 }), {} as Record<string, number>)).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
const LABEL: Record<string, string> = { regression: 'REGRESSION', fixed: 'fixed', edges: 'wrong edges changed', changed: 'changed', error: 'ERROR', recovered: 'indexes again', 'prev-error': 'errored on the merge base', unstable: 'unstable (reruns disagree)', new: 'new' };

/** The markdown: totals, then every fixture's verdict on both builds, changed ones first. */
export function summarize(o: { subject: string; set: string; prev: Row[]; next: Row[]; changes: Change[]; failOn: string }): string {
  const byName = new Map(o.changes.map((c) => [c.name, c]));
  const before = new Map(o.prev.map((r) => [r.name, r]));
  const regressions = o.changes.filter(isRegression);
  const order = [...o.next].sort((a, b) => Number(byName.has(b.name)) - Number(byName.has(a.name)) || a.name.localeCompare(b.name));
  const lines = [`### graph-assay: ${o.subject}, fixture set ${o.set} (${o.next.length} fixtures)`, '',
    `- merge base: ${tally(o.prev)}`, `- this build: ${tally(o.next)}`,
    `- changed: ${o.changes.length} (${regressions.length} regression(s), ${o.changes.filter((c) => c.kind === 'fixed').length} fixed)`,
    `- fail-on: ${o.failOn}${o.failOn === 'regressions' ? (regressions.length ? ' (failing: a fixture went from FIXED to broken)' : ' (passing)') : ''}`, '',
    'The whole set is replayed on both builds, by the replay the fixture watch uses; a verdict is BROKEN (the bug is there), GUESSED (there, but marked as a guess), FIXED, CHANGED (wrong edge gone, right edge missing) or ERROR (index failed).', '',
    '| fixture | upstream issue | merge base | this build | change |', '|---|---|---|---|---|'];
  for (const r of order) {
    const c = byName.get(r.name);
    lines.push(`| ${r.name} | ${r.issue ? `#${r.issue}` : '-'} | ${before.get(r.name)?.verdict ?? '-'} | ${r.verdict} | ${c ? `${LABEL[c.kind] ?? c.kind}${c.kind !== 'fixed' && c.to.detail ? `: ${clean(c.to.detail)}` : ''}` : ''} |`);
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

/** One replay of `build` over `set`, through fixtures/replay.mts: the rows it scored. Exit 1 (some ERROR) is a result; 2 or no file is not. */
function replay(subject: string, setDir: string, build: string, out: string, names: string[] = []): Row[] {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_ENV.test(k)));
  const r = spawnSync(process.execPath, [path.join(qa, 'fixtures/replay.mts'), '--subject', subject, '--root', setDir, build, ...names, '--json', out], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  if (r.status === null || r.status > 1 || !fs.existsSync(out)) throw new Error(`replay of ${build} failed (exit ${r.status ?? r.signal}): ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ')}`);
  console.error(`replayed ${build}: ${r.stdout.trim().split('\n').pop()}`);
  return rows(JSON.parse(fs.readFileSync(out, 'utf8')));
}

export function main(args: string[]): number {
  const subject = opt(args, '--subject') ?? 'codegraph';
  const build = opt(args, '--build'); const base = opt(args, '--base-build');
  if (!build || !base) throw new Error('--build and --base-build are both needed');
  const set = opt(args, '--fixture-set') ?? DEFAULT_SETS[subject];
  if (!set) throw new Error(`${subject} has no default fixture set: pass --fixture-set`);
  if (!SET_NAME.test(set)) throw new Error(`bad --fixture-set: ${set}`);
  const failOn = opt(args, '--fail-on') ?? 'none';
  if (!FAIL_ON.includes(failOn)) throw new Error(`--fail-on must be one of ${FAIL_ON.join(', ')}; got ${failOn}`);
  const setDir = path.join(qa, 'fixtures', set);
  if (!fs.existsSync(setDir) || !fs.statSync(setDir).isDirectory()) throw new Error(`no fixture set ${set} under fixtures/`);
  for (const b of [build, base]) if (!fs.existsSync(b)) throw new Error(`no such build: ${b}`);
  if (fs.realpathSync(build) === fs.realpathSync(base)) throw new Error('--build and --base-build are the same file: nothing would be compared (build the merge base into its own directory)');
  const all = fs.readdirSync(setDir).filter((n) => fs.existsSync(path.join(setDir, n, 'expect.json'))).sort();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-action-'));
  try {
    const iss = (rs: Row[]) => withIssues(rs, setDir);
    const prev = iss(replay(subject, setDir, path.resolve(base), path.join(work, 'prev.json')));
    const next = iss(replay(subject, setDir, path.resolve(build), path.join(work, 'next.json')));
    // The whole set or nothing: a replay that dropped a fixture is not a pass for it.
    for (const [side, rs] of [['merge base', prev], ['this build', next]] as const) {
      const missing = all.filter((n) => !rs.some((r) => r.name === n));
      if (missing.length || rs.length !== all.length) throw new Error(`the ${side} replay did not score the whole set (missing: ${missing.join(', ') || 'none'})`);
    }
    const picked = rerunNames(prev, next);
    let confirm = {};
    if (picked.length) {
      // As the PR watch: a change counts only if a rerun on both builds says the same.
      confirm = { confirmPrev: iss(replay(subject, setDir, path.resolve(base), path.join(work, 'cprev.json'), picked)), confirmNext: iss(replay(subject, setDir, path.resolve(build), path.join(work, 'cnext.json'), picked)) };
    }
    const changes = diff(prev, next, confirm);
    const md = summarize({ subject, set, prev, next, changes, failOn });
    const summary = opt(args, '--summary');
    if (summary) fs.appendFileSync(summary, md + '\n'); else process.stdout.write(md);
    const bad = changes.filter(isRegression);
    if (failOn === 'regressions' && bad.length) { console.error(`regressions (FIXED before, broken now): ${bad.map((c) => c.name).join(', ')}`); return 1; }
    return 0;
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error(`maintainer-action: ${(e as Error).message}`); process.exit(2); }
}
