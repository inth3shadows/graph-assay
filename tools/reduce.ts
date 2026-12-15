#!/usr/bin/env node
// Phase B of #189: shrink a fixture candidate while `tools/shrink.ts --check` still accepts it.
// Files first, then top-level blocks, then lines (ddmin at each level), until a pass removes nothing
// or the step cap is hit. The input is never edited: every candidate is a fresh directory.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { config } from '../lib/config.ts';
import { validateExpect } from '../lib/expect.ts';
import { fixtureHides } from '../lib/fixture.ts';
import { isMain } from '../lib/main.ts';
import { checkCandidate, compileBaseline } from './shrink.ts';
import type { CheckOptions, Condition, Language } from './shrink.ts';
import type { Expectation } from '../lib/types.ts';

const usage = 'usage: node tools/reduce.ts <input dir> <expect.json> <ts|python|go> --out <dir> [--build <codegraph.js>] [--max-steps <n>]';
export type CheckResult = { exitCode: number; conditions: Record<string, Condition>; ms: number };
export type Check = (dir: string) => CheckResult;
/** Reducible sources: path → lines, read as latin1 so every byte round-trips, valid UTF-8 or not (#220). Every
 * other file is copied unchanged. */
type State = Map<string, string[]>;

const SOURCES: Record<Language, RegExp> = {
  ts: /\.(?:[cm]?[jt]sx?)$/,
  go: /\.go$/,
  python: /\.py$/,
};
/** Never removed whole: the expectation, project and module files, and the fixture's install seed. Those that are
 * sources (`__init__.py`, `setup.py`) still lose blocks and lines like any other source (#220). */
const PINNED = /(?:^|\/)(?:expect\.json|go\.mod|go\.sum|go\.work|tsconfig[^/]*\.json|package(?:-lock)?\.json|pyproject\.toml|setup\.(?:py|cfg)|__init__\.py)$/;
const SKIP_DIRS = new Set(['node_modules', 'node_modules.fixture', '.git', '.codegraph']);

class StepCap extends Error {}
class CheckError extends Error {}

export function parseArgs(argv: string[]) {
  const args = [...argv];
  const opt = (key: string) => {
    const i = args.indexOf(key); if (i < 0) return undefined;
    const value = args[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`${key} needs a value; ${usage}`);
    args.splice(i, 2); return value;
  };
  const out = opt('--out'); const build = opt('--build') ?? config.codegraphBuild; const max = opt('--max-steps');
  if (!out || args.length !== 3 || args.some((a) => a.startsWith('--')) || !['ts', 'python', 'go'].includes(args[2])) throw new Error(usage);
  const maxSteps = max === undefined ? 200 : Number(max);
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new Error(`--max-steps must be a positive integer; ${usage}`);
  return { input: path.resolve(args[0]), expect: path.resolve(args[1]), lang: args[2] as Language, out: path.resolve(out), build: path.resolve(build), maxSteps };
}

/** Files named by the expectation (`to` before the colon, and `fromFile`) are never removed whole. */
export function pinnedFiles(expect: Expectation): Set<string> {
  const files = new Set<string>();
  for (const e of [...expect.wrong, ...expect.right]) {
    const cut = e.to.indexOf(':'); if (cut > 0) files.add(e.to.slice(0, cut));
    if (e.fromFile) files.add(e.fromFile);
  }
  return files;
}

/** Top-level blocks as line-index lists. A block starts at a column-0 line that does not close a
 * bracket; blank lines, comments and decorators join the block after them, and indented or closing
 * lines join the block before them. No parser: a wrong split only costs steps, never a bad fixture. */
export function blocks(lines: string[]): number[][] {
  const out: number[][] = []; let pending: number[] = []; let inComment = false;
  lines.forEach((line, i) => {
    const t = line.trimStart();
    // a block comment opened in column 0 runs to its `*/`, indented body lines included
    if (inComment) { pending.push(i); inComment = !t.includes('*/'); return; }
    if (line === t && t.startsWith('/*') && !t.includes('*/', 2)) { pending.push(i); inComment = true; return; }
    // a comment line, but not one with code after a closing `*/`
    if (!t || (line === t && /^(?:\/\/|\/\*|\*|#|@)/.test(t) && !/\*\/\s*\S/.test(t))) { pending.push(i); return; }
    if (line === t && !/^[)\]}]/.test(t)) { out.push([...pending, i]); pending = []; return; }
    if (!out.length) out.push([]);
    out[out.length - 1].push(...pending, i); pending = [];
  });
  if (pending.length) { if (out.length) out[out.length - 1].push(...pending); else out.push(pending); }
  return out;
}

/** ddmin over complements: drop one of n chunks at a time, coarse to fine. Kept order is preserved. */
export function ddmin<T>(items: T[], test: (keep: T[]) => boolean): T[] {
  if (items.length && test([])) return [];
  let n = 2;
  while (items.length >= 2) {
    const size = Math.ceil(items.length / n);
    const chunks = Array.from({ length: Math.ceil(items.length / size) }, (_, k) => items.slice(k * size, (k + 1) * size));
    let reduced = false;
    for (let k = 0; k < chunks.length; k++) {
      const keep = chunks.filter((_, j) => j !== k).flat();
      if (test(keep)) { items = keep; n = Math.max(n - 1, 2); reduced = true; break; }
    }
    if (!reduced) { if (size === 1) break; n = Math.min(items.length, n * 2); }
  }
  if (items.length === 1 && test([])) return [];
  return items;
}

function listFiles(dir: string, rel = ''): string[] {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (fixtureHides(dir, path.join(dir, p))) return []; // the check never sees it, so it is no source
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : listFiles(dir, p);
    return e.isFile() ? [p] : [];
  });
}

const size = (state: State) => [...state.values()].reduce((n, l) => n + l.length, 0);

/** The first symbolic link at or under `p`, or null. copyFixture refuses any, so the reducer does too. */
function firstLink(p: string, root = p): string | null {
  if (fs.lstatSync(p).isSymbolicLink()) return p;
  if (!fs.statSync(p).isDirectory()) return null;
  for (const e of fs.readdirSync(p)) {
    const child = path.join(p, e);
    if (fixtureHides(root, child)) continue; // copyFixture never looks there, so neither does the check
    const l = firstLink(child, root); if (l) return l;
  }
  return null;
}

/** Writes a candidate, and at the end the result, the same way: every file of the input except its
 * reducible sources, a previous run's root `steps.jsonl` and what copyFixture hides from the check (`.git`,
 * `.env*`, `AGENTS.md`, ...), then the state's sources. So the output is exactly the tree the check accepted. */
function materialize(input: string, sources: Set<string>, state: State, dir: string) {
  fs.cpSync(input, dir, { recursive: true, filter: (src) => {
    const rel = path.relative(input, src).split(path.sep).join('/');
    return src === input || (!sources.has(rel) && rel !== 'steps.jsonl' && !fixtureHides(input, src));
  } });
  for (const [f, lines] of state) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), lines.join('\n'), 'latin1'); }
}

/** `crashed`: candidates that made the check error (exit 2) and were counted as not interesting. */
export type ReduceResult = { exitCode: number; steps: number; cached: number; crashed: number; before: number; after: number; detail: string };

/** Reduces `input` into `out` while `check` returns exit 0. Exit 0 done, 1 step cap hit (best so far
 * written), 2 when the input itself is not interesting or something failed. */
export function reduce(input: string, expect: Expectation, lang: Language, out: string, check: Check, maxSteps = 200): ReduceResult {
  input = path.resolve(input); out = path.resolve(out);
  const link = firstLink(input);
  if (link) throw new Error(`${link} is a symbolic link: --check refuses a fixture with links (copyFixture); pass the directory itself, without links`);
  // compared as real paths, so a link to inside the input is inside; `..x` is a child, not a parent
  let probe = out; while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const rel = path.relative(fs.realpathSync(input), path.join(fs.realpathSync(probe), path.relative(probe, out)));
  if (!(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))) throw new Error(`--out ${out} is inside the input ${input}`);
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`--out ${out} exists and is not empty`);
  const files = listFiles(input);
  const sources = new Set(files.filter((f) => SOURCES[lang].test(f)));
  const pinned = pinnedFiles(expect);
  let state: State = new Map([...sources].sort().map((f) => [f, fs.readFileSync(path.join(input, f), 'latin1').split('\n')]));
  const before = size(state);
  fs.mkdirSync(out, { recursive: true });
  const log = fs.openSync(path.join(out, 'steps.jsonl'), 'w');
  // after --out is set up, so a failure there leaves no temp directory behind
  let tmp: string;
  try { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-reduce-')); } catch (e) { fs.closeSync(log); throw e; }
  const seen = new Map<string, boolean>(); let steps = 0; let cached = 0; let crashed = 0; let lastFailure = ''; let logOpen = true;
  const closeLog = () => { if (logOpen) { fs.closeSync(log); logOpen = false; } };
  const key = (s: State) => crypto.createHash('sha256').update(JSON.stringify([...s].sort(([a], [b]) => a.localeCompare(b)))).digest('hex');
  const recheck = (): boolean => {
    if (steps >= maxSteps) throw new StepCap();
    steps++;
    const dir = path.join(tmp, `step-${steps}`);
    try {
      materialize(input, sources, state, dir);
      const r = check(dir);
      fs.writeSync(log, `${JSON.stringify({ step: steps, phase: 'recheck', what: 'last accepted state', lines: size(state), files: state.size, exitCode: r.exitCode, failed: Object.entries(r.conditions).find(([, c]) => !c.ok)?.[0] ?? null, ms: r.ms })}\n`);
      return r.exitCode === 0;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const test = (candidate: State, phase: string, what: string): boolean => {
    const k = key(candidate);
    if (seen.has(k)) { cached++; if (seen.get(k)) state = candidate; return seen.get(k); }
    if (steps >= maxSteps) throw new StepCap();
    steps++;
    const dir = path.join(tmp, `step-${steps}`);
    try {
      materialize(input, sources, candidate, dir);
      const r = check(dir);
      const failed = Object.entries(r.conditions).find(([, c]) => !c.ok)?.[0] ?? null;
      if (failed) lastFailure = `${failed}: ${r.conditions[failed].detail.replace(/\s+/g, ' ').slice(0, 300)}`;
      fs.writeSync(log, `${JSON.stringify({ step: steps, phase, what, lines: size(candidate), files: candidate.size, exitCode: r.exitCode, failed, ms: r.ms })}\n`);
      if (r.exitCode === 2) {
        const error = `step ${steps} (${phase} ${what}): check error: ${Object.values(r.conditions).find((c) => c.error)?.detail ?? 'exit 2'}`;
        if (phase === 'precheck') throw new CheckError(error);
        // The candidate, or the environment? A condition that failed normally already settles it (#220). Otherwise
        // check the last accepted state again: if it still passes, this candidate broke the subject or the oracle
        // (code an indexer cannot take), so it is not interesting.
        if (!Object.values(r.conditions).some((c) => !c.ok && !c.error) && !recheck()) throw new CheckError(`${error}; the last accepted state fails too`);
        crashed++;
        seen.set(k, false);
        return false;
      }
      seen.set(k, r.exitCode === 0);
      if (r.exitCode === 0) state = candidate;
      return r.exitCode === 0;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  // The tree the check last accepted, and the expectation it was checked against. It is written into a staging
  // directory inside --out and its entries are then moved up (renames in one directory, so they need no space).
  // A failed write (a full disk) moves back out what was moved and leaves --out with the log alone, and the
  // result says why (#220). Not atomic: a process killed between the renames leaves part of the result and the
  // staging directory. Cleanup errors are reported, never thrown.
  const finish = (exitCode: number, detail: string, written = ''): ReduceResult => {
    const crashes = crashed ? `; ${crashed} candidate${crashed === 1 ? '' : 's'} made the check error (exit 2; see steps.jsonl)` : '';
    const result = { steps, cached, crashed, before, after: size(state) };
    const tryRm = (p: string) => { try { fs.rmSync(p, { recursive: true, force: true }); return ''; } catch (c) { return (c as Error).message; } };
    let stage = ''; const moved: string[] = [];
    try {
      stage = fs.mkdtempSync(path.join(out, '.reduce-staging-'));
      materialize(input, sources, state, stage);
      fs.writeFileSync(path.join(stage, 'expect.json'), `${JSON.stringify(expect, null, 1)}\n`);
      for (const e of fs.readdirSync(stage).sort()) { fs.renameSync(path.join(stage, e), path.join(out, e)); moved.push(e); }
    } catch (w) {
      const left = [...moved.map((e) => tryRm(path.join(out, e))), stage ? tryRm(stage) : ''].filter(Boolean);
      const holds = left.length ? `cleaning up --out failed too (${left[0]}), so it may hold part of the result` : '--out holds only steps.jsonl';
      return { ...result, exitCode: 2, detail: `writing the result failed: ${(w as Error).message}; ${holds} (the run: ${detail}${crashes})` };
    }
    const left = tryRm(stage);
    return { ...result, exitCode, detail: `${detail}${written}${crashes}${left ? `; the staging directory ${stage} is left: ${left}` : ''}` };
  };
  // Only a state the check accepted is ever written to --out: until the input passes, every way out
  // (refused, check error, thrown error) writes only the log, which says why.
  let accepted = false;
  try {
    if (!test(state, 'precheck', 'input')) {
      return { exitCode: 2, steps, cached, crashed, before, after: before, detail: `the input does not pass --check (${lastFailure})` };
    }
    accepted = true;
    // Files (only unpinned sources go whole), then blocks, then lines per file (largest first), until a
    // whole pass removes nothing: a file can become removable once a block that used it is gone.
    for (let pass = 1; ; pass++) {
      const startSize = size(state); const startFiles = state.size;
      const removable = [...state.keys()].filter((f) => !pinned.has(f) && !PINNED.test(f));
      ddmin(removable, (keep) => test(new Map([...state].filter(([f]) => !removable.includes(f) || keep.includes(f))), 'files', `keep ${keep.length}/${removable.length} (pass ${pass})`));
      for (const level of ['blocks', 'lines'] as const) {
        for (const f of [...state.keys()].sort((a, b) => state.get(b).length - state.get(a).length)) {
          const lines = state.get(f);
          const units = level === 'blocks' ? blocks(lines) : lines.map((_, i) => [i]);
          if (units.length < 2 && level === 'blocks') continue;
          if (lines.length === 1 && lines[0] === '') continue; // an empty file: nothing to remove, so no step (#220)
          ddmin(units, (keep) => {
            const idx = new Set(keep.flat());
            return test(new Map([...state].map(([g, l]) => [g, g === f ? lines.filter((_, i) => idx.has(i)) : l])), level, `${f} keep ${keep.length}/${units.length} (pass ${pass})`);
          });
        }
      }
      if (size(state) === startSize && state.size === startFiles) break;
    }
    closeLog();
    return finish(0, `reduced ${before} to ${size(state)} source lines in ${steps} steps`);
  } catch (e) {
    closeLog();
    if (!accepted) return { exitCode: 2, steps, cached, crashed, before, after: before, detail: `${e instanceof CheckError || e instanceof StepCap ? '' : 'error: '}${(e as Error).message || 'step cap hit before the input was checked'}` };
    if (e instanceof StepCap) return finish(1, `step cap ${maxSteps} hit: ${before} to ${size(state)} source lines so far`);
    // The best result so far was accepted by the check: keep it, and report the error (a check error, or
    // anything else after the precheck: a full disk, a failed copy).
    return finish(2, `${e instanceof CheckError ? '' : 'error: '}${(e as Error).message}`, `; the best result so far (${size(state)} source lines) is written`);
  } finally {
    closeLog();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Compute the input's baseline at the first check, after reduce()'s refusals and log.
 * Python also needs the input for its deleted-binding rule. If the input cannot supply a
 * baseline, the precheck reports the compiler's reason. */
export function baselineOptions(input: string, lang: 'ts' | 'python', runWith?: Parameters<typeof compileBaseline>[2]): () => CheckOptions {
  let base: string[] | undefined, done = false;
  return () => {
    if (!done) {
      try { base = compileBaseline(input, lang, runWith); } catch (e) {
        // Only an input that does not compile is left to the precheck; any other failure is the error.
        if (!/the input does not compile/.test(e instanceof Error ? e.message : String(e))) throw e;
      }
      done = true;
    }
    if (lang === 'ts') return base ? { tsBaseline: base } : {};
    return { pyInput: input, ...(base ? { pyBaseline: base } : {}) };
  };
}

export const pythonOptions = (input: string, runWith?: Parameters<typeof compileBaseline>[2]) => baselineOptions(input, 'python', runWith);

export function main(argv: string[], checkWith?: (expect: Expectation, lang: Language, build: string) => Check, print = console.log) {
  try {
    const o = parseArgs(argv);
    if (!fs.statSync(o.input).isDirectory()) throw new Error('input is not a directory');
    const expect = JSON.parse(fs.readFileSync(o.expect, 'utf8'));
    const bad = validateExpect(expect); if (bad.length) throw new Error(`expect.json: ${bad.join('; ')}`);
    if (!checkWith && !fs.statSync(o.build, { throwIfNoEntry: false })?.isFile()) throw new Error(`no build at ${o.build}`);
    const opts = o.lang === 'go' ? () => ({}) : baselineOptions(o.input, o.lang);
    const check = checkWith ? checkWith(expect, o.lang, o.build) : (dir: string) => checkCandidate(dir, expect, o.lang, o.build, undefined, opts());
    const r = reduce(o.input, expect, o.lang, o.out, check, o.maxSteps);
    print(`reduce: ${r.exitCode === 0 ? 'done' : r.exitCode === 1 ? 'step cap' : 'error'} - ${r.detail} (${r.cached} cached)`);
    return r.exitCode;
  } catch (e) { print(`reduce: error - ${e.message}`); return 2; }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
