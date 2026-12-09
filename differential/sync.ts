#!/usr/bin/env node
// Sync differential (#235): a tool's incremental update must end with the same graph as a fresh index
// of the same tree. A seed is a starting tree and a list of edit steps; after each step the tool
// updates its index, and the result is compared with two fresh indexes of the tree that step produced.
//
// Usage: node differential/sync.ts <codegraph.js | default> <seed dir | seeds ...> [--json out] [--show N] [--keep]
//   A seed dir holds s0/ (the starting tree) and s1/, s2/, ... (the steps, in order). A step's files
//   are written over the tree; a DELETE file at the step's root lists paths (one per line) to remove
//   afterwards. `seeds` expands to every dir under differential/sync-seeds/. --keep leaves the work
//   dirs in place and prints where.
//
// Verdicts per step:
//   SAME              the updated graph equals the fresh one, and the update ran incrementally
//   DRIFT             the two fresh indexes agree; the updated graph differs from them
//   INCOMPLETE        the update exited 0 but left work pending (the subject's completeness check)
//   NONDETERMINISTIC  the two fresh indexes of the step's tree differ
//   INCONCLUSIVE      the graphs agree, but nothing shows the update ran incrementally
//   FAILED            the step could not be evaluated: a tool run failed, a fresh index did not finish,
//                     or the step was unsafe to apply (it is never compared)
// Exit 0 = every step SAME; 1 = findings (DRIFT, INCOMPLETE, NONDETERMINISTIC) and every step evaluated;
// 2 = usage, refusal, or a step not evaluated (FAILED, INCONCLUSIVE).
//
// Isolation: Docker only. Between steps the host writes files and runs git in the tree the tool just
// indexed; under `unshare -rn` the tool runs with the user's file permissions and could plant a link
// or a git setting there for the host to follow (SECURITY.md, #51). The Docker sandbox mounts the tree
// read-only apart from the tool's own output dir.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, diffCanonical, errLine } from './modes.ts';
import { codegraphSubject, type SyncSubject } from './sync-subjects.ts';
import { adapterHash } from '../lib/provenance.ts';
import { subject as subjectOf, buildFor } from '../lib/subjects/index.ts';
import * as sandbox from '../lib/sandbox.ts';
import { isMain } from '../lib/main.ts';

export const VERDICTS = ['SAME', 'DRIFT', 'INCOMPLETE', 'NONDETERMINISTIC', 'INCONCLUSIVE', 'FAILED'] as const;
export const SEEDS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sync-seeds');
const FINDINGS = new Set(['DRIFT', 'INCOMPLETE', 'NONDETERMINISTIC']);
const UNEVALUATED = new Set(['FAILED', 'INCONCLUSIVE']);

type Step = { files: string[]; deletes: string[] };
export type Seed = { dir: string; name: string; base: string[]; steps: Step[] };

/** Null when `rel` is a plain relative path an edit may touch; else why not. */
export function checkRel(rel: string, outputDir: string): string | null {
  if (!rel || path.isAbsolute(rel) || /[\\\0]/.test(rel)) return `not a plain relative path: ${JSON.stringify(rel)}`;
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return `not a plain relative path: ${JSON.stringify(rel)}`;
  if (parts.includes('.git')) return `inside .git: ${rel}`;
  if (parts[0] === outputDir) return `inside the tool's output dir ${outputDir}: ${rel}`;
  return null;
}

/** Every regular file under `root`, relative and sorted; anything else (a link, a FIFO) is refused. */
function filesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) out.push(r);
      else throw new Error(`${path.join(root, r)}: not a plain file or directory`);
    }
  };
  walk('');
  return out.sort();
}

/** Read and check a seed: s0/ and s1..sN/ with no gaps, plain files only, every path allowed. */
export function loadSeed(dir: string, outputDir: string): Seed {
  dir = path.resolve(dir);
  const name = path.basename(dir);
  const st = fs.lstatSync(path.join(dir, 's0'), { throwIfNoEntry: false });
  if (!st?.isDirectory()) throw new Error(`${name}: no s0/ directory`);
  const stepNames = fs.readdirSync(dir).filter((d) => /^s[1-9]\d*$/.test(d)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  if (!stepNames.length) throw new Error(`${name}: no steps (s1/, s2/, ...)`);
  stepNames.forEach((d, i) => { if (d !== `s${i + 1}`) throw new Error(`${name}: steps must run s1..s${stepNames.length} with no gap (found ${d})`); });
  const check = (rels: string[], where: string) => {
    for (const r of rels) { const bad = checkRel(r, outputDir); if (bad) throw new Error(`${name}/${where}: ${bad}`); }
  };
  const base = filesUnder(path.join(dir, 's0'));
  check(base, 's0');
  const steps = stepNames.map((d) => {
    const all = filesUnder(path.join(dir, d));
    const files = all.filter((f) => f !== 'DELETE');
    const deletes = all.includes('DELETE')
      ? fs.readFileSync(path.join(dir, d, 'DELETE'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean) : [];
    check(files, d); check(deletes, `${d}/DELETE`);
    return { files, deletes };
  });
  return { dir, name, base, steps };
}

/** Walk `rel`'s parent dirs under `root`, making missing ones; refuse any that is not a plain directory. */
function plainParents(root: string, rel: string, make: boolean) {
  let d = root;
  for (const p of rel.split('/').slice(0, -1)) {
    d = path.join(d, p);
    const st = fs.lstatSync(d, { throwIfNoEntry: false });
    if (!st) { if (!make) throw new Error(`${rel}: ${path.relative(root, d)} does not exist`); fs.mkdirSync(d); }
    else if (!st.isDirectory()) throw new Error(`${rel}: ${path.relative(root, d)} is not a plain directory`);
  }
}

function placeFile(root: string, rel: string, src: string) {
  plainParents(root, rel, true);
  const t = path.join(root, rel);
  const st = fs.lstatSync(t, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error(`${rel}: exists and is not a plain file`);
  fs.copyFileSync(src, t);
}

function deleteFile(root: string, rel: string) {
  plainParents(root, rel, false);
  const t = path.join(root, rel);
  const st = fs.lstatSync(t, { throwIfNoEntry: false });
  if (!st) throw new Error(`DELETE ${rel}: no such file`);
  if (!st.isFile()) throw new Error(`DELETE ${rel}: not a plain file`);
  fs.unlinkSync(t);
}

/** Apply step `k` (1-based) of `seed` to `root`: its files, then its deletions. */
export function applyStep(root: string, seed: Seed, k: number) {
  const step = seed.steps[k - 1];
  for (const f of step.files) placeFile(root, f, path.join(seed.dir, `s${k}`, f));
  for (const f of step.deletes) deleteFile(root, f);
}

/** git for the host's own use: its own empty HOME, no system or global config, no hooks, no fsmonitor. */
function git(dir: string, gitHome: string, args: string[]) {
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: gitHome, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'graph-assay', GIT_AUTHOR_EMAIL: 'sync@graph-assay.invalid', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'graph-assay', GIT_COMMITTER_EMAIL: 'sync@graph-assay.invalid', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd: dir, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.error?.message || '').trim().split('\n')[0]}`);
}

/** The tree after step `k` (0 = s0), built from the seed alone in `dst`: s0 committed, steps on top uncommitted. */
export function materialize(seed: Seed, k: number, dst: string, gitHome: string) {
  fs.mkdirSync(dst);
  for (const f of seed.base) placeFile(dst, f, path.join(seed.dir, 's0', f));
  git(dst, gitHome, ['init', '-q', '-b', 'main']);
  git(dst, gitHome, ['add', '-A']);
  git(dst, gitHome, ['commit', '-q', '-m', 's0']);
  for (let i = 1; i <= k; i++) applyStep(dst, seed, i);
}

/** Content hash of the tree after step `k`, from the seed's files: what a fresh index is keyed by. */
function treeHash(seed: Seed, k: number): string {
  const files = new Map(seed.base.map((f) => [f, path.join(seed.dir, 's0', f)]));
  for (let i = 1; i <= k; i++) {
    for (const f of seed.steps[i - 1].files) files.set(f, path.join(seed.dir, `s${i}`, f));
    for (const f of seed.steps[i - 1].deletes) files.delete(f);
  }
  const h = createHash('sha256');
  for (const [f, src] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) h.update(`${f}\0${createHash('sha256').update(fs.readFileSync(src)).digest('hex')}\0`);
  return h.digest('hex');
}

const realSleep = (ms: number) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
/** Wait until the clock is past the whole second after `last`, so a file written next gets an mtime
 * later than anything the tool recorded at second or millisecond resolution. */
export function waitPastSecond(last: number, now: () => number = Date.now, sleep: (ms: number) => void = realSleep) {
  const target = (Math.floor(last / 1000) + 1) * 1000 + 10;
  for (let t = now(); t < target; t = now()) sleep(target - t);
}

const lastLine = (s: string) => s.trim().split('\n').slice(-3).join(' | ');
type Truth = { error: string } | { diff: Record<string, any> } | { canon: ReturnType<typeof canonical> };
export type StepResult = { step: number; verdict: (typeof VERDICTS)[number]; ms?: number; incremental?: boolean; why?: string; error?: string; diff?: Record<string, any> };
export type RunOptions = { backend?: () => string; now?: () => number; sleep?: (ms: number) => void; keep?: boolean };

/** Refuse unless the sandbox runs tools in Docker. */
export function assertDocker(backend: () => string = sandbox.backend) {
  const b = backend();
  if (b !== 'docker') throw new Error(`the sync differential runs only under Docker isolation (got ${b}): set GRAPH_ASSAY_ISOLATION=docker after tools/setup.sh builds ${sandbox.SANDBOX_IMAGE} (SECURITY.md)`);
}

/** Run one seed through `subj`. Returns one result per step; the work dirs are removed unless `keep`. */
export function runSeed(subj: SyncSubject, seedDir: string, { backend = sandbox.backend, now = Date.now, sleep = realSleep, keep = false }: RunOptions = {}) {
  assertDocker(backend);
  const seed = loadSeed(seedDir, subj.outputDir);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-sync-'));
  const gitHome = path.join(tmp, 'git-home'); fs.mkdirSync(gitHome);
  const steps: StepResult[] = [];
  const failAll = (from: number, error: string) => { for (let k = from; k <= seed.steps.length; k++) steps.push({ step: k, verdict: 'FAILED', error }); };
  const truths = new Map<string, Truth>();
  let n = 0;
  // Two fresh indexes of the tree after step k, each in its own copy with its own HOME.
  const truth = (k: number): Truth => {
    const key = treeHash(seed, k);
    if (truths.has(key)) return truths.get(key);
    const canon = [];
    for (const side of ['a', 'b']) {
      const dir = path.join(tmp, `truth-${++n}-${side}`); const home = `${dir}-home`;
      fs.mkdirSync(home);
      try {
        materialize(seed, k, dir, gitHome);
        const r = subj.fresh(dir, home);
        if (!r.ok) return { error: `fresh index ${side} of step ${k} failed (${r.status}): ${lastLine(r.output)}` };
        const snap = subj.snapshot(dir);
        const c = subj.complete(dir, home);
        if (!c.ok) return { error: `fresh index ${side} of step ${k} did not finish: ${c.why}` };
        canon.push(canonical(snap, { names: true }));
      } finally { if (!keep) { sandbox.remove(dir); sandbox.remove(home); } }
    }
    const diff = diffCanonical(canon[0], canon[1]);
    const t: Truth = Object.keys(diff).length ? { diff } : { canon: canon[0] };
    truths.set(key, t);
    return t;
  };
  try {
    const work = path.join(tmp, 'work'); const home = path.join(tmp, 'home');
    fs.mkdirSync(home);
    materialize(seed, 0, work, gitHome);
    const r0 = subj.fresh(work, home);
    if (!r0.ok) { failAll(1, `first index failed (${r0.status}): ${lastLine(r0.output)}`); return { seed: seed.name, steps }; }
    const c0 = subj.complete(work, home);
    if (!c0.ok) { failAll(1, `first index did not finish: ${c0.why}`); return { seed: seed.name, steps }; }
    let last = now();
    for (let k = 1; k <= seed.steps.length; k++) {
      waitPastSecond(last, now, sleep);
      try { applyStep(work, seed, k); } catch (e) { failAll(k, `step ${k} not applied: ${errLine(e)}`); break; }
      const row: StepResult = { step: k, verdict: 'FAILED' };
      try {
        const r = subj.update(work, home);
        row.ms = r.ms;
        if (!r.ok) { row.error = `update failed (${r.status}): ${lastLine(r.output)}`; continue; }
        row.incremental = subj.incremental(r);
        const snap = subj.snapshot(work);
        const c = subj.complete(work, home);
        last = now();
        const t = truth(k);
        if ('error' in t) { row.error = t.error; continue; }
        if ('diff' in t) { row.verdict = 'NONDETERMINISTIC'; row.diff = t.diff; continue; }
        const diff = diffCanonical(t.canon, canonical(snap, { names: true }));
        const differs = Object.keys(diff).length > 0;
        if (!c.ok) { row.verdict = 'INCOMPLETE'; row.why = c.why; if (differs) row.diff = diff; }
        else if (differs) { row.verdict = 'DRIFT'; row.diff = diff; }
        else row.verdict = row.incremental ? 'SAME' : 'INCONCLUSIVE';
      } catch (e) { row.verdict = 'FAILED'; row.error = errLine(e); } finally { last = Math.max(last, now()); steps.push(row); }
    }
    return { seed: seed.name, steps, ...(keep ? { kept: tmp } : {}) };
  } finally {
    if (!keep) sandbox.remove(tmp);
  }
}

/** One line per step, and up to `show` differing entries per category. */
export function report(results: { seed: string; steps: StepResult[] }[], show = 5): string {
  const lines = [];
  for (const { seed, steps } of results) {
    for (const s of steps) {
      lines.push(`${seed.padEnd(20)} step ${String(s.step).padEnd(3)} ${s.verdict}${s.why ? `: ${s.why}` : ''}${s.error ? `: ${s.error}` : ''}`);
      for (const [cat, d] of Object.entries(s.diff ?? {})) {
        const label = s.verdict === 'NONDETERMINISTIC' ? ['fresh a', 'fresh b'] : ['fresh', 'updated'];
        for (const x of (d as any[]).slice(0, show)) lines.push(`    ${cat}: ${label[0]} ${x.a}, ${label[1]} ${x.b}  ${x.key}`);
        if ((d as any[]).length > show) lines.push(`    ${cat}: ... ${(d as any[]).length - show} more`);
      }
    }
  }
  const all = results.flatMap((r) => r.steps);
  const count = (v) => all.filter((s) => s.verdict === v).length;
  const evaluated = all.filter((s) => !UNEVALUATED.has(s.verdict)).length;
  lines.push(`${all.length} steps: ${VERDICTS.map((v) => `${v} ${count(v)}`).join(', ')}; evaluated ${evaluated}/${all.length}`);
  return lines.join('\n');
}

export function exitCode(results: { steps: StepResult[] }[]): number {
  const all = results.flatMap((r) => r.steps);
  if (all.some((s) => UNEVALUATED.has(s.verdict))) return 2;
  return all.some((s) => FINDINGS.has(s.verdict)) ? 1 : 0;
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k) => {
    const i = args.indexOf(k); if (i < 0) return null; const v = args[i + 1];
    if (v == null || v.startsWith('--')) { console.error(`${k} needs a value`); process.exit(2); }
    args.splice(i, 2); return v;
  };
  const flag = (k) => { const i = args.indexOf(k); if (i < 0) return false; args.splice(i, 1); return true; };
  const jsonOut = opt('--json');
  const show = Number(opt('--show') ?? 5);
  const keep = flag('--keep');
  const [buildArg, ...seedArgs] = args;
  const usage = 'usage: node differential/sync.ts <codegraph.js | default> <seed dir | seeds ...> [--json out] [--show N] [--keep]';
  if (!buildArg || !seedArgs.length || !Number.isInteger(show) || show < 0) { console.error(usage); process.exit(2); }
  const build = buildFor(subjectOf('codegraph'), buildArg);
  if (!fs.existsSync(build)) { console.error(`no codegraph build at ${build}`); process.exit(2); }
  const seeds = seedArgs.flatMap((s) => (s === 'seeds' ? fs.readdirSync(SEEDS_DIR).sort().map((d) => path.join(SEEDS_DIR, d)) : [s]));
  try { assertDocker(); } catch (e) { console.error(e.message); process.exit(2); }
  const subj = codegraphSubject(build);
  const results = [];
  for (const s of seeds) {
    try { results.push(runSeed(subj, s, { keep })); } catch (e) { console.error(`${path.basename(s)}: ${errLine(e)}`); process.exit(2); }
    const kept = results.at(-1).kept; if (kept) console.error(`${path.basename(s)}: kept ${kept}`);
  }
  console.log(report(results, show));
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ subject: subj.name, build, version: subj.version, adapterSha256: adapterHash(subj.name), results }, null, 1));
  process.exit(exitCode(results));
}
