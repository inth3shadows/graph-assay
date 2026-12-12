#!/usr/bin/env node
// Sync differential (#235): a tool's incremental update must end with the same graph as a fresh index
// of the same tree. The tool updates after each seed edit and is compared with two fresh indexes.
//
// Usage: node differential/sync.ts [--subject <name>] <build | default> <seed dir | seeds ...>
//          [--disturb crash|concurrent] [--json out] [--show N] [--keep]
//   A seed dir holds s0/ (the starting tree) and s1/, s2/, ... (the steps, in order). A step's files
//   are written over the tree; a DELETE file at the step's root lists paths (one per line) to remove
//   afterwards. `seeds` expands to every dir under differential/sync-seeds/. --keep leaves the work
//   dirs in place and prints where.
//
// Verdicts per step (after each step's update, a re-update runs with nothing changed):
//   SAME              the updated graph equals the fresh one, and the update ran incrementally
//   UNCHANGED         no sign the update ran, the step wrote no listed file, and the graph never moved
//   DRIFT             the two fresh indexes agree; the updated graph differs from them
//   UNSTABLE          the re-update moved the graph
//   INCOMPLETE        the update (or re-update) exited 0 but left work pending
//   NONDETERMINISTIC  the two fresh indexes of the step's tree differ
//   INCONCLUSIVE      the graphs agree, but nothing shows the update ran incrementally (if not UNCHANGED)
//   FAILED            the step could not be evaluated: a tool run failed, a fresh index did not finish,
//                     or the step was unsafe to apply (it is never compared)
// The re-update decides a step that agreed; beside a finding it is only recorded.
// Exit 0 = every step SAME or UNCHANGED; 1 = findings (DRIFT, UNSTABLE, INCOMPLETE, NONDETERMINISTIC) and
// every step evaluated;
// 2 = usage, refusal, or a step not evaluated (FAILED, INCONCLUSIVE);
// 3 = the subject is skipped (SYNC_SKIPPED): nothing compared, the reason printed and recorded.
//
// Isolation: Docker only. Between steps the host writes files and runs git in the tree the tool just
// indexed; under `unshare -rn` the tool runs with the user's file permissions and could plant a link
// or a git setting there for the host to follow (SECURITY.md, #51). The Docker sandbox mounts the tree
// read-only apart from the tool's own output dir. A skipped subject (SYNC_SKIPPED) runs nothing, so it needs no
// Docker: its build is only asked its version.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, diffCanonical, errLine } from './modes.ts';
import { crashDelay, disturbUpdate, isDisturbance, type Concurrent, type Crash, type Disturbance } from './sync-disturb.ts';
import { SYNC_OUTPUT_DIRS, SYNC_SKIPPED, SYNC_SUBJECTS, type Run, type SyncSubject } from './sync-subjects.ts';
import { adapterHash } from '../lib/provenance.ts';
import { subject as subjectOf, buildFor } from '../lib/subjects/index.ts';
import * as sandbox from '../lib/sandbox.ts';
import { isMain } from '../lib/main.ts';

export const VERDICTS = ['SAME', 'UNCHANGED', 'DRIFT', 'UNSTABLE', 'INCOMPLETE', 'NONDETERMINISTIC', 'INCONCLUSIVE', 'FAILED'] as const;
export const SEEDS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sync-seeds');
const FINDINGS = new Set(['DRIFT', 'UNSTABLE', 'INCOMPLETE', 'NONDETERMINISTIC']);
/** A step whose update agreed with the fresh index: the re-update's result decides it. */
const AGREED = new Set(['SAME', 'UNCHANGED', 'INCONCLUSIVE']);
/** The paths a canonical graph lists as files. */
const listed = (c): string[] => [...c.files.keys()].map((k: string) => JSON.parse(k)[0]);
export const UNEVALUATED = new Set(['FAILED', 'INCONCLUSIVE']);

type Step = { files: string[]; deletes: string[] };
export type Seed = { dir: string; name: string; base: string[]; steps: Step[] };

// A name as a case-insensitive filesystem (APFS, NTFS) or HFS+ would see it: case folded, and the
// code points HFS+ ignores dropped (the same set git refuses in `.git`, CVE-2014-9390).
export const fold = (s: string) => s.normalize('NFC').replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, '').toLowerCase().replace(/\u03c2/g, '\u03c3'); // final sigma folds as σ

// Where the adapters (code-review-graph, code-graph-rag, codebase-memory-mcp) extract a snapshot in the tree.
const GRAPH_ASSAY_DIR = '.graph-assay';

/** Null when `rel` is a plain relative path an edit may touch; else why not. `outputDir` is the tool's output
 * dir, or several (a committed seed must suit every subject). */
export function checkRel(rel: string, outputDir: string | string[]): string | null {
  if (!rel || path.isAbsolute(rel) || /[\\\0]/.test(rel)) return `not a plain relative path: ${JSON.stringify(rel)}`;
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return `not a plain relative path: ${JSON.stringify(rel)}`;
  if (parts.some((p) => fold(p) === '.git')) return `inside .git: ${rel}`;
  if (fold(parts[0]) === fold(GRAPH_ASSAY_DIR)) return `inside graph-assay's own dir ${GRAPH_ASSAY_DIR}: ${rel}`;
  for (const o of [outputDir].flat()) if (fold(parts[0]) === fold(o)) return `inside the tool's output dir ${o}: ${rel}`;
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
export function loadSeed(dir: string, outputDir: string | string[]): Seed {
  dir = path.resolve(dir);
  const name = path.basename(dir);
  // Only s0/ and s1/, s2/, ... and each a real directory (a link is not followed): a mistyped step
  // must not be skipped silently, which would test less than the seed says.
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const e of entries) if (!(e.isDirectory() && /^s(0|[1-9]\d*)$/.test(e.name))) throw new Error(`${name}: unexpected entry ${e.name} (a seed holds only s0/ and s1/, s2/, ... directories)`);
  if (!entries.some((e) => e.name === 's0')) throw new Error(`${name}: no s0/ directory`);
  const stepNames = entries.map((e) => e.name).filter((d) => d !== 's0').sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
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
    // One path per line, as written: only a CRLF's \r is dropped. Spaces around a path are refused
    // rather than trimmed, since trimming would delete a different file.
    const deletes = all.includes('DELETE')
      ? fs.readFileSync(path.join(dir, d, 'DELETE'), 'utf8').split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l !== '') : [];
    for (const l of deletes) if (l !== l.trim()) throw new Error(`${name}/${d}/DELETE: spaces around ${JSON.stringify(l)}`);
    check(files, d); check(deletes, `${d}/DELETE`);
    // deletions run before files (applyStep), so a path in both would be written, not removed: say which is meant
    for (const f of files) if (deletes.includes(f)) throw new Error(`${name}/${d}: both writes and deletes ${f}`);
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
  // a directory the deletion left empty goes too, as git keeps none: a later step may put a file of that name there
  const parts = rel.split('/').slice(0, -1);
  for (let i = parts.length; i > 0; i--) {
    const d = path.join(root, ...parts.slice(0, i));
    if (fs.readdirSync(d).length) break;
    fs.rmdirSync(d);
  }
}

/** Apply step `k` (1-based) of `seed` to `root`: its deletions (and any directory they empty), then its files, so
 * a step can turn a file into a directory of the same name or back. Returns the written files whose bytes changed
 * (a rewrite with the same bytes, or a new mode only, changes nothing a tool indexes). */
export function applyStep(root: string, seed: Seed, k: number): string[] {
  const step = seed.steps[k - 1];
  const changed = [];
  for (const f of step.deletes) deleteFile(root, f);
  for (const f of step.files) {
    const src = path.join(seed.dir, `s${k}`, f);
    const old = path.join(root, f);
    // placeFile refuses anything but a plain file at the path; read the old bytes only from one
    const same = fs.lstatSync(old, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(old).equals(fs.readFileSync(src));
    placeFile(root, f, src);
    if (!same) changed.push(f);
  }
  return changed;
}

/** git for the host's own use: its own empty HOME, no system or global config, no hooks, no fsmonitor. */
function git(dir: string, gitHome: string, args: string[]) {
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: gitHome, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'graph-assay', GIT_AUTHOR_EMAIL: 'sync@graph-assay.invalid', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'graph-assay', GIT_COMMITTER_EMAIL: 'sync@graph-assay.invalid', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd: dir, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout || r.error?.message || `status ${r.status}`).trim().split('\n')[0]}`);
  return r.stdout;
}

/** The tree after step `k` (0 = s0), built from the seed alone in `dst`: s0 committed, steps on top uncommitted. */
export function materialize(seed: Seed, k: number, dst: string, gitHome: string) {
  fs.mkdirSync(dst);
  for (const f of seed.base) placeFile(dst, f, path.join(seed.dir, 's0', f));
  git(dst, gitHome, ['init', '-q', '-b', 'main']);
  git(dst, gitHome, ['add', '-A']);
  git(dst, gitHome, ['commit', '-q', '--allow-empty', '-m', 's0']);
  for (let i = 1; i <= k; i++) applyStep(dst, seed, i);
}

/** Hash of a built tree (not its .git): every directory, empty ones included, and every file with its
 * mode and content. The fresh-index cache also keys on the seed's Git baseline. */
export function treeKey(root: string): string {
  const h = createHash('sha256');
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && e.name === '.git') continue;
      const st = fs.lstatSync(path.join(root, r));
      if (e.isDirectory()) { h.update(`d\0${r}\0${st.mode & 0o7777}\0`); walk(r); }
      else h.update(`f\0${r}\0${st.mode & 0o7777}\0${createHash('sha256').update(fs.readFileSync(path.join(root, r))).digest('hex')}\0`);
    }
  };
  walk('');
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
type Truth = { diff: Record<string, any> } | { canon: ReturnType<typeof canonical> };
type TruthFailure = { error: string };
export type Again = { ms?: number; error?: string; why?: string; diff?: Record<string, any> };
export type StepResult = { step: number; verdict: (typeof VERDICTS)[number]; ms?: number; incremental?: boolean; why?: string; error?: string; diff?: Record<string, any>; again?: Again; crash?: Crash; concurrent?: Concurrent; comparisonVerdict?: (typeof VERDICTS)[number] };
/** Completed fresh-index comparisons for one subject and build. */
export type TruthCache = Map<string, Truth>;
export type DisturbedReplay = { mode: Disturbance; build: string; run?: typeof disturbUpdate };
export type RunOptions = { disturb?: DisturbedReplay; backend?: () => string; now?: () => number; sleep?: (ms: number) => void; keep?: boolean; truths?: TruthCache };

/** Refuse unless the sandbox runs tools in Docker. */
export function assertDocker(backend: () => string = sandbox.backend) {
  const b = backend();
  if (b !== 'docker') throw new Error(`the sync differential runs only under Docker isolation (got ${b}): set GRAPH_ASSAY_ISOLATION=docker after tools/setup.sh builds ${sandbox.SANDBOX_IMAGE} (SECURITY.md)`);
}

/** Run one seed through `subj`. Returns one result per step; the work dirs are removed unless `keep`. */
export function runSeed(subj: SyncSubject, seedDir: string, { backend = sandbox.backend, now = Date.now, sleep = realSleep, keep = false, truths = new Map(), disturb }: RunOptions = {}) {
  assertDocker(backend);
  const seed = loadSeed(seedDir, subj.outputDir);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-sync-'));
  const gitHome = path.join(tmp, 'git-home'); fs.mkdirSync(gitHome);
  const steps: StepResult[] = [];
  const failures = new Map<string, TruthFailure>();
  let unsafe = false;
  const failAll = (from: number, error: string) => { for (let k = from; k <= seed.steps.length; k++) steps.push({ step: k, verdict: 'FAILED', error }); };
  let n = 0;
  let baseline: string;
  // Two fresh indexes of the tree after step k, each in its own copy with its own HOME.
  // The same files under different Git baselines can have different tracked/ignored paths.
  // Completed comparisons can be shared. Failures are reused only within this seed.
  const truth = (k: number): Truth | TruthFailure => {
    const id = ++n;
    let key: string | null = null;
    const canon = [];
    const fail = (error: string): TruthFailure => { const t = { error }; if (key) failures.set(key, t); return t; };
    for (const side of ['a', 'b']) {
      const dir = path.join(tmp, `truth-${id}-${side}`); const home = `${dir}-home`;
      // A failure is cached whether it was returned or thrown, and names no step: a later step with the
      // same tree reuses it. Before the key exists (side a's tree not yet built) nothing is cached.
      try {
        materialize(seed, k, dir, gitHome);
        if (side === 'a') {
          key = `${baseline}\0${treeKey(dir)}`;
          const cached = failures.get(key) ?? truths.get(key);
          if (cached) return cached;
        }
        fs.mkdirSync(home);
        const r = subj.fresh(dir, home);
        if (!r.ok) return fail(`fresh index ${side} failed (${r.status}): ${lastLine(r.output)}`);
        const snap = subj.snapshot(dir);
        const c = subj.complete(dir, home, r);
        if (!c.ok) return fail(`fresh index ${side} did not finish: ${c.why}`);
        canon.push(canonical(snap, { names: true }));
      } catch (e) { return fail(`fresh index ${side}: ${errLine(e)}`); } finally { if (!keep) { sandbox.remove(dir); sandbox.remove(home); } }
    }
    const diff = diffCanonical(canon[0], canon[1]);
    const t: Truth = Object.keys(diff).length ? { diff } : { canon: canon[0] };
    truths.set(key, t);
    return t;
  };
  const done = () => ({ seed: seed.name, steps, ...(keep || unsafe ? { kept: tmp } : {}) });
  try {
    const work = path.join(tmp, 'work'); const home = path.join(tmp, 'home');
    let last: number;
    let previousMs = 0;
    // The work tree's graph before the next step's update (after the first index, then after each
    // re-update); null once a run failed, as the index is then in an unknown state.
    let before = null;
    try {
      fs.mkdirSync(home);
      materialize(seed, 0, work, gitHome);
      baseline = git(work, gitHome, ['rev-parse', 'HEAD']).trim();
      const r0 = subj.fresh(work, home);
      previousMs = r0.ms;
      if (!r0.ok) { failAll(1, `first index failed (${r0.status}): ${lastLine(r0.output)}`); return done(); }
      const c0 = subj.complete(work, home, r0);
      if (!c0.ok) { failAll(1, `first index did not finish: ${c0.why}`); return done(); }
      before = canonical(subj.snapshot(work), { names: true });
    } catch (e) { failAll(1, `first index: ${errLine(e)}`); return done(); } finally { last = now(); }
    for (let k = 1; k <= seed.steps.length; k++) {
      waitPastSecond(last, now, sleep);
      let written: string[];
      try { written = applyStep(work, seed, k); } catch (e) { failAll(k, `step ${k} not applied: ${errLine(e)}`); break; }
      const row: StepResult = { step: k, verdict: 'FAILED' };
      const prev = before; before = null;
      let missed: string | undefined;
      try {
        let runs: Run[];
        if (disturb) {
          const afterMs = disturb.mode === 'crash' ? crashDelay(seed.name, k, previousMs) : 0;
          const { run, observation } = (disturb.run ?? disturbUpdate)({ mode: disturb.mode, subject: subj.name, work, afterMs }, disturb.build, home);
          if (disturb.mode === 'crash') row.crash = { afterMs, landed: observation.landed };
          else {
            row.concurrent = { overlap: observation.overlap, runs: observation.pair?.map(({ ok, status, ms }) => ({ ok, status, ms })) ?? [] };
          }
          unsafe = observation.unsafe === true;
          if (observation.error || unsafe) throw new Error(observation.error ?? 'sandbox shutdown could not be confirmed');
          if (disturb.mode === 'crash') {
            const recovery = subj.update(work, home);
            previousMs = recovery.ms;
            if (!observation.landed && !run.ok) throw new Error(`crash attempt failed (${run.status}): ${lastLine(run.output)}`);
            if (!observation.landed) missed = 'SIGKILL did not land';
            runs = [recovery];
          } else {
            if (!observation.pair) throw new Error('no sandbox pair observed');
            runs = observation.pair;
            if (!run.ok && runs.some((attempt) => attempt.ok)) {
              throw new Error(`concurrent adapter failed (${run.status}): ${lastLine(run.output)}`);
            }
            if (!observation.overlap) missed = 'Docker did not observe both updates running together';
          }
        } else runs = [subj.update(work, home)];
        row.ms = runs[0].ms;
        const failures = runs.flatMap((r, i) => {
          const label = row.concurrent ? `update ${i + 1}` : row.crash ? 'recovery update' : 'update';
          return r.ok ? [] : [`${label} failed (${r.status}): ${lastLine(r.output)}`];
        });
        if (failures.length) row.error = failures.join(' | ');
        const successful = runs.filter((r) => r.ok);
        if (!successful.length) continue;
        const rebuilt = row.concurrent && successful.some((run) => subj.rebuilt?.(run));
        row.incremental = !rebuilt && successful.some((run) => subj.incremental(run));
        const snapshot = row.concurrent && subj.snapshotConcurrent ? subj.snapshotConcurrent(work, home) : subj.snapshot(work);
        const updated = canonical(snapshot, { names: true });
        const c = successful.map((run) => subj.complete(work, home, run)).find((c) => !c.ok) ?? { ok: true };
        if (!c.ok) row.why = c.why;
        last = now();
        // The re-update: nothing changed since the update, so the graph must not move.
        const again: Again = {};
        waitPastSecond(last, now, sleep);
        const t0 = now();
        try {
          const r2 = subj.update(work, home);
          again.ms = r2.ms;
          if (!r2.ok) {
            again.error = `re-update failed (${r2.status}): ${lastLine(r2.output)}`;
            // a move before the failure is still a move: look, if the index can still be read
            try { const moved = diffCanonical(updated, canonical(subj.snapshot(work), { names: true })); if (Object.keys(moved).length) again.diff = moved; } catch { /* unreadable: FAILED says enough */ }
          } else {
            const after = canonical(subj.snapshot(work), { names: true });
            const moved = diffCanonical(updated, after);
            if (Object.keys(moved).length) again.diff = moved;
            const c2 = subj.complete(work, home, r2);
            if (!c2.ok) again.why = `after re-update: ${c2.why}`;
            else before = after;
          }
        } catch (e) { again.error = `re-update: ${errLine(e)}`; } finally { last = now(); again.ms ??= last - t0; }
        row.again = again;
        const t = truth(k);
        if ('error' in t) { row.error = [row.error, t.error].filter(Boolean).join(' | '); continue; }
        if ('diff' in t) { row.verdict = 'NONDETERMINISTIC'; row.diff = t.diff; continue; }
        const diff = diffCanonical(t.canon, updated);
        const differs = Object.keys(diff).length > 0;
        if (!c.ok) { row.verdict = 'INCOMPLETE'; if (differs) row.diff = diff; }
        else if (differs) { row.verdict = 'DRIFT'; row.diff = diff; }
        else if (rebuilt) { row.verdict = 'INCONCLUSIVE'; row.why = 'a concurrent update reported a full rebuild'; }
        else if (row.incremental) row.verdict = 'SAME';
        else {
          // UNCHANGED only when the step changed the bytes of no file the fresh index lists: a missed edit to an
          // indexed file that leaves the graph as it was must not pass. (A deleted listed file, or one no longer
          // listed, moves the graph from the one before the step, so it is never UNCHANGED.)
          const seen = new Set(listed(t.canon));
          const untouched = prev && !written.some((f) => seen.has(f));
          row.verdict = untouched && !Object.keys(diffCanonical(prev, updated)).length ? 'UNCHANGED' : 'INCONCLUSIVE';
        }
        if (AGREED.has(row.verdict)) {
          if (again.diff) row.verdict = 'UNSTABLE';
          else if (again.error) { row.verdict = 'FAILED'; row.error = [row.error, again.error].filter(Boolean).join(' | '); }
          else if (again.why) { row.verdict = 'INCOMPLETE'; row.why = again.why; }
        }
      } catch (e) {
        row.verdict = 'FAILED';
        row.error = [row.error, errLine(e)].filter(Boolean).join(' | ');
      } finally {
        if (row.verdict !== 'FAILED' && (row.error || missed)) {
          row.comparisonVerdict = row.verdict;
          row.verdict = row.error ? 'FAILED' : 'INCONCLUSIVE';
        }
        if (missed) row.why = [missed, row.why].filter(Boolean).join(' | ');
        last = Math.max(last, now());
        steps.push(row);
      }
      if (unsafe) { failAll(k + 1, 'sandbox shutdown could not be confirmed'); break; }
    }
    return done();
  } finally {
    if (!keep && !unsafe) sandbox.remove(tmp);
  }
}

/** One line per step, and up to `show` differing entries per category. */
export function report(results: { seed: string; steps: StepResult[] }[], show = 5, disturb?: Disturbance): string {
  const lines = [];
  for (const { seed, steps } of results) {
    for (const s of steps) {
      lines.push(`${seed.padEnd(20)} step ${String(s.step).padEnd(3)} ${s.verdict}${s.why ? `: ${s.why}` : ''}${s.error ? `: ${s.error}` : ''}`);
      if (s.crash) lines.push(`    crash: SIGKILL ${s.crash.landed ? 'landed' : 'missed'} (delay ${s.crash.afterMs} ms)`);
      if (s.concurrent) lines.push(`    concurrent: overlap ${s.concurrent.overlap ? 'observed' : 'unobserved'}, exits ${s.concurrent.runs.map((r) => r.status ?? 'unknown').join(', ')}`);
      if (s.comparisonVerdict && s.comparisonVerdict !== s.verdict) lines.push(`    graph comparison: ${s.comparisonVerdict}`);
      for (const [cat, d] of Object.entries(s.diff ?? {})) {
        const label = (s.comparisonVerdict ?? s.verdict) === 'NONDETERMINISTIC' ? ['fresh a', 'fresh b'] : ['fresh', 'updated'];
        for (const x of (d as any[]).slice(0, show)) lines.push(`    ${cat}: ${label[0]} ${x.a}, ${label[1]} ${x.b}  ${x.key}`);
        if ((d as any[]).length > show) lines.push(`    ${cat}: ... ${(d as any[]).length - show} more`);
      }
      if (s.again?.error && s.again.error !== s.error) lines.push(`    again: ${s.again.error}`);
      if (s.again?.why && s.again.why !== s.why) lines.push(`    again: ${s.again.why}`);
      for (const [cat, d] of Object.entries(s.again?.diff ?? {})) {
        for (const x of (d as any[]).slice(0, show)) lines.push(`    again ${cat}: updated ${x.a}, again ${x.b}  ${x.key}`);
        if ((d as any[]).length > show) lines.push(`    again ${cat}: ... ${(d as any[]).length - show} more`);
      }
    }
  }
  const all = results.flatMap((r) => r.steps);
  const count = (v) => all.filter((s) => s.verdict === v).length;
  const evaluated = all.filter((s) => !UNEVALUATED.has(s.verdict)).length;
  lines.push(`${all.length} steps: ${VERDICTS.map((v) => `${v} ${count(v)}`).join(', ')}; evaluated ${evaluated}/${all.length}`);
  if (disturb) {
    const totals = disturbanceCoverage(all, disturb);
    const label = disturb === 'crash' ? 'SIGKILL landed' : 'overlaps observed';
    lines.push(`${disturb}: ${label} in ${totals.observed}/${totals.attempts} attempts (${all.filter((s) => s.step > 0).length} replay steps)`);
  }
  return lines.join('\n');
}

export function disturbanceCoverage(steps: readonly StepResult[], mode: Disturbance) {
  const attempts = steps.filter((s) => mode === 'crash' ? s.crash : s.concurrent);
  return {
    attempts: attempts.length,
    observed: attempts.filter((s) => mode === 'crash' ? s.crash?.landed : s.concurrent?.overlap).length,
  };
}

export function exitCode(results: { steps: StepResult[] }[]): number {
  const all = results.flatMap((r) => r.steps);
  if (!all.length || all.some((s) => UNEVALUATED.has(s.verdict))) return 2;
  return all.some((s) => FINDINGS.has(s.verdict)) ? 1 : 0;
}

/** Every seed in turn; a seed that cannot be loaded or run is one FAILED row (step 0), and the rest still run. */
export function runAll(subj: SyncSubject, seeds: string[], opts: RunOptions = {}) {
  return seeds.map((s) => {
    try { return runSeed(subj, s, opts); } catch (e) { return { seed: path.basename(s), steps: [{ step: 0, verdict: 'FAILED' as const, error: errLine(e) }] }; }
  });
}

/** Seed arguments: `seeds` is every directory under `dir` (other files there are not seeds); none is an error. */
export function expandSeeds(args: string[], dir = SEEDS_DIR): string[] {
  const out = args.flatMap((s) => (s === 'seeds'
    ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)).sort() : [s]));
  if (!out.length) throw new Error(`no seeds in ${dir}`);
  return [...new Set(out.map((s) => path.resolve(s)))];
}

// A GitHub issue reference: owner as GitHub allows it (1-39 letters, digits and single inner hyphens), repo (not
// `.` or `..`), issue number from 1.
const UPSTREAM = /^(?=[A-Za-z0-9-]{1,39}\/)[A-Za-z0-9](?:-?[A-Za-z0-9])*\/(?!\.\.?#)[A-Za-z0-9._-]+#[1-9]\d*$/;

/** The seeds directory's own check (part of `graph-assay check` through sync-test.ts): it holds only seed
 * directories and `index.json`, every seed loads, and the index describes exactly those seeds, each with the
 * upstream issue it was made for (owner/repo#N) or null, and a line about what it does. Returns the problems,
 * none when all is well. */
export function checkSeedIndex(dir: string, outputDir: string | string[]): string[] {
  const problems: string[] = [];
  // An unreadable index is one problem; the seeds are still checked, so it hides none of theirs.
  let index: Record<string, { upstream?: unknown; about?: unknown } | null> | null = null;
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) index = v; else problems.push('index.json: not a JSON object');
  } catch (e) { problems.push(`index.json: ${errLine(e)}`); }
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) if (!e.isDirectory() && !(e.name === 'index.json' && e.isFile())) problems.push(`${e.name}: not a seed directory`);
  const seeds = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  for (const s of seeds) {
    try { loadSeed(path.join(dir, s), outputDir); } catch (e) {
      const m = errLine(e); problems.push(`${s}: ${m.startsWith(`${s}: `) ? m.slice(s.length + 2) : m.startsWith(`${s}/`) ? m.slice(s.length + 1) : m}`);
    }
    if (index && !Object.hasOwn(index, s)) problems.push(`${s}: not in index.json`);
  }
  for (const [s, v] of Object.entries(index ?? {})) {
    if (!seeds.includes(s)) problems.push(`${s}: in index.json but not a seed`);
    if (!(v && (v.upstream === null || (typeof v.upstream === 'string' && UPSTREAM.test(v.upstream))) && typeof v.about === 'string' && v.about.trim()))
      problems.push(`${s}: index.json entry needs "upstream" (owner/repo#N or null) and "about"`);
  }
  return problems;
}

/** sha256 of the code that decides a verdict beyond the adapter (this runner and the subjects' completeness and
 * incremental rules), recorded beside the adapter's hash so two runs under different rules never look alike. */
export function differentialHash(): string {
  const h = createHash('sha256');
  for (const f of ['sync.ts', 'sync-subjects.ts', 'sync-history.ts', 'sync-disturb.ts']) h.update(`${f}\0`).update(fs.readFileSync(new URL(`./${f}`, import.meta.url))).update('\0');
  return h.digest('hex');
}

/** Write the --json record, if one was asked for; false (with the reason logged) when it cannot be written. */
function writeRecord(results: { steps: StepResult[] }[], jsonOut: string | null, meta: object, log: (m: string) => void): boolean {
  if (!jsonOut) return true;
  try { fs.writeFileSync(jsonOut, JSON.stringify({ ...meta, differentialSha256: differentialHash(), results }, null, 1)); return true; } catch (e) { log(`--json ${jsonOut}: ${errLine(e)}`); return false; }
}

/** Write the --json file, if asked for, and give the exit code. A file that cannot be written is exit 2,
 * never 1, which would read as findings. */
export function finish(results: { steps: StepResult[] }[], jsonOut: string | null, meta: object, log: (m: string) => void = console.error): number {
  return writeRecord(results, jsonOut, meta, log) ? exitCode(results) : 2;
}

/** A skipped subject's exit code: not 0, which would read as every step SAME, nor 1 or 2 (pytest's "no tests ran" is 5). */
export const SKIPPED_EXIT = 3;

/** A skipped subject (SYNC_SKIPPED): no steps, the run's metadata and the reason in the record; exit 3, or 2 when
 * the record cannot be written. */
export function finishSkipped(meta: object, why: string, jsonOut: string | null, log: (m: string) => void = console.error): number {
  return writeRecord([], jsonOut, { ...meta, skipped: why }, log) ? SKIPPED_EXIT : 2;
}

/** Skip `name` (in SYNC_SKIPPED) with `build`: refused (2) unless the build reports the version the skip was
 * measured on; else the record is written and, once it is, the reason printed (3). */
export function skipSubject(name: string, skip: { version: string; why: string }, build: string, jsonOut: string | null, disturb?: Disturbance): number {
  const info = subjectOf(name).versionInfo(build);
  const refused = skipRefusal(name, skip, info);
  if (refused) { console.error(refused); return 2; }
  const code = finishSkipped({ subject: name, build, version: info.version, adapterSha256: adapterHash(name), ...(disturb ? { disturb } : {}) }, skip.why, jsonOut);
  if (code === SKIPPED_EXIT) console.log(`${name}: skipped, ${skip.why}`);
  return code;
}

/** Why a skipped subject's build may not be skipped (null when it may): the reason holds only for the version it
 * was measured on, so another version, or a build with no version, is refused rather than skipped. */
export function skipRefusal(name: string, skip: { version: string }, info: { version: string | null; error?: string }): string | null {
  if (info.version === skip.version) return null;
  return `${name} ${info.version ?? `(no version: ${info.error ?? 'unknown'})`} is not the version the skip was measured on (${skip.version}): measure whether its re-index is incremental before skipping or running it (#235)`;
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
  const disturbArg = opt('--disturb');
  const disturb = isDisturbance(disturbArg) ? disturbArg : null;
  if (disturbArg !== null && !disturb) { console.error('--disturb expects crash or concurrent'); process.exit(2); }
  const subjectName = opt('--subject') ?? 'codegraph';
  const show = Number(opt('--show') ?? 5);
  const keep = flag('--keep');
  const [buildArg, ...seedArgs] = args;
  const runnable = Object.keys(SYNC_SUBJECTS).sort().join(' | ');
  const skipped = Object.keys(SYNC_SKIPPED).sort().join(', ');
  const usage = `usage: node differential/sync.ts [--subject ${runnable}] <build | default> <seed dir | seeds ...> [--disturb crash|concurrent] [--json out] [--show N] [--keep] (skipped: ${skipped})`;
  if (!buildArg || !seedArgs.length || !Number.isInteger(show) || show < 0) { console.error(usage); process.exit(2); }
  const skip = Object.hasOwn(SYNC_SKIPPED, subjectName) ? SYNC_SKIPPED[subjectName] : null;
  const make = Object.hasOwn(SYNC_SUBJECTS, subjectName) ? SYNC_SUBJECTS[subjectName].make : null;
  if (!make && !skip) { console.error(`unknown subject ${subjectName} (${Object.keys(SYNC_SUBJECTS).sort().join(', ')}; skipped: ${skipped})`); process.exit(2); }
  const build = buildFor(subjectOf(subjectName), buildArg);
  if (!fs.existsSync(build)) { console.error(`no ${subjectName} build at ${build}`); process.exit(2); }
  let seeds: string[];
  try { seeds = expandSeeds(seedArgs); if (!skip) assertDocker(); } catch (e) { console.error(e.message); process.exit(2); }
  if (skip) {
    // nothing runs, so no Docker; every seed must still load, and the build is only asked its version, as every
    // run's record does
    try { for (const s of seeds) loadSeed(s, SYNC_OUTPUT_DIRS); } catch (e) { console.error(errLine(e)); process.exit(2); }
    process.exit(skipSubject(subjectName, skip, build, jsonOut, disturb));
  }
  const subj = make(build);
  const results = runAll(subj, seeds, { keep, disturb: disturb ? { mode: disturb, build } : undefined });
  for (const r of results) if ('kept' in r && r.kept) console.error(`${r.seed}: kept ${r.kept}`);
  console.log(report(results, show, disturb));
  process.exit(finish(results, jsonOut, { subject: subj.name, build, version: subj.version, adapterSha256: adapterHash(subj.name),
    ...(disturb ? { disturb, disturbanceCoverage: disturbanceCoverage(results.flatMap((r) => r.steps), disturb) } : {}) }));
}
