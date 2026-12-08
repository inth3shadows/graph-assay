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
import { isMain } from '../lib/main.ts';
import { checkCandidate } from './shrink.ts';
import type { Condition, Language } from './shrink.ts';
import type { Expectation } from '../lib/types.ts';

const usage = 'usage: node tools/reduce.ts <input dir> <expect.json> <ts|python|go> --out <dir> [--build <codegraph.js>] [--max-steps <n>]';
export type CheckResult = { exitCode: number; conditions: Record<string, Condition>; ms: number };
export type Check = (dir: string) => CheckResult;
/** Reducible sources: path → lines. Every other file is copied unchanged. */
type State = Map<string, string[]>;

const SOURCES: Record<Language, RegExp> = {
  ts: /\.(?:[cm]?[jt]sx?)$/,
  go: /\.go$/,
  python: /\.py$/,
};
/** Never removed: the expectation, project and module files, and the fixture's install seed. */
const PINNED = /(?:^|\/)(?:expect\.json|go\.mod|go\.sum|go\.work|tsconfig[^/]*\.json|package(?:-lock)?\.json|pyproject\.toml|setup\.(?:py|cfg)|__init__\.py)$/;
const SKIP_DIRS = new Set(['node_modules', 'node_modules.fixture', '.git', '.codegraph']);

class StepCap extends Error {}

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
  const out: number[][] = []; let pending: number[] = [];
  lines.forEach((line, i) => {
    const t = line.trimStart();
    if (!t || (line === t && /^(?:\/\/|\/\*|\*|#|@)/.test(t))) { pending.push(i); return; }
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
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : listFiles(dir, p);
    return e.isFile() ? [p] : [];
  });
}

const size = (state: State) => [...state.values()].reduce((n, l) => n + l.length, 0);

/** Writes the candidate: everything from the input except its reducible sources, then the state's. */
function materialize(input: string, sources: Set<string>, state: State, dir: string) {
  fs.cpSync(input, dir, { recursive: true, filter: (src) => {
    const rel = path.relative(input, src).split(path.sep).join('/');
    return !sources.has(rel) && !fs.lstatSync(src).isSymbolicLink();
  } });
  for (const [f, lines] of state) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), lines.join('\n')); }
}

export type ReduceResult = { exitCode: number; steps: number; cached: number; before: number; after: number; detail: string };

/** Reduces `input` into `out` while `check` returns exit 0. Exit 0 done, 1 step cap hit (best so far
 * written), 2 when the input itself is not interesting or something failed. */
export function reduce(input: string, expect: Expectation, lang: Language, out: string, check: Check, maxSteps = 200): ReduceResult {
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`--out ${out} exists and is not empty`);
  const files = listFiles(input);
  const sources = new Set(files.filter((f) => SOURCES[lang].test(f) && !PINNED.test(f)));
  const pinned = pinnedFiles(expect);
  let state: State = new Map([...sources].sort().map((f) => [f, fs.readFileSync(path.join(input, f), 'utf8').split('\n')]));
  const before = size(state);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-reduce-'));
  fs.mkdirSync(out, { recursive: true });
  const log = fs.openSync(path.join(out, 'steps.jsonl'), 'w');
  const seen = new Map<string, boolean>(); let steps = 0; let cached = 0; let lastFailure = '';
  const key = (s: State) => crypto.createHash('sha256').update(JSON.stringify([...s].sort(([a], [b]) => a.localeCompare(b)))).digest('hex');
  const test = (candidate: State, phase: string, what: string): boolean => {
    const k = key(candidate);
    if (seen.has(k)) { cached++; return seen.get(k); }
    if (steps >= maxSteps) throw new StepCap();
    steps++;
    const dir = path.join(tmp, `step-${steps}`);
    try {
      materialize(input, sources, candidate, dir);
      const r = check(dir);
      const failed = Object.entries(r.conditions).find(([, c]) => !c.ok)?.[0] ?? null;
      if (failed) lastFailure = `${failed}: ${r.conditions[failed].detail.replace(/\s+/g, ' ').slice(0, 300)}`;
      fs.writeSync(log, `${JSON.stringify({ step: steps, phase, what, lines: size(candidate), files: candidate.size, exitCode: r.exitCode, failed, ms: r.ms })}\n`);
      if (r.exitCode === 2) throw new Error(`step ${steps} (${phase} ${what}): check error: ${Object.values(r.conditions).find((c) => c.error)?.detail ?? 'exit 2'}`);
      seen.set(k, r.exitCode === 0);
      if (r.exitCode === 0) state = candidate;
      return r.exitCode === 0;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const finish = (exitCode: number, detail: string): ReduceResult => {
    for (const f of listFiles(input)) if (!sources.has(f)) {
      fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true }); fs.copyFileSync(path.join(input, f), path.join(out, f));
    }
    for (const [f, lines] of state) { fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true }); fs.writeFileSync(path.join(out, f), lines.join('\n')); }
    // The install seed is part of the fixture (copyFixture places it); other skipped directories are not.
    if (fs.existsSync(path.join(input, 'node_modules.fixture'))) fs.cpSync(path.join(input, 'node_modules.fixture'), path.join(out, 'node_modules.fixture'), { recursive: true });
    fs.writeFileSync(path.join(out, 'expect.json'), `${JSON.stringify(expect, null, 1)}\n`);
    return { exitCode, steps, cached, before, after: size(state), detail };
  };
  try {
    if (!test(state, 'precheck', 'input')) {
      fs.closeSync(log); fs.rmSync(out, { recursive: true, force: true });
      return { exitCode: 2, steps, cached, before, after: before, detail: `the input does not pass --check (${lastFailure})` };
    }
    // Files: only unpinned sources can go whole.
    const removable = [...state.keys()].filter((f) => !pinned.has(f));
    ddmin(removable, (keep) => test(new Map([...state].filter(([f]) => !removable.includes(f) || keep.includes(f))), 'files', `keep ${keep.length}/${removable.length}`));
    // Blocks, then lines, per file (largest first), until a whole pass removes nothing.
    for (let pass = 1; ; pass++) {
      const startSize = size(state);
      for (const level of ['blocks', 'lines'] as const) {
        for (const f of [...state.keys()].sort((a, b) => state.get(b).length - state.get(a).length)) {
          const lines = state.get(f);
          const units = level === 'blocks' ? blocks(lines) : lines.map((_, i) => [i]);
          if (units.length < 2 && level === 'blocks') continue;
          ddmin(units, (keep) => {
            const idx = new Set(keep.flat());
            return test(new Map([...state].map(([g, l]) => [g, g === f ? lines.filter((_, i) => idx.has(i)) : l])), level, `${f} keep ${keep.length}/${units.length} (pass ${pass})`);
          });
        }
      }
      if (size(state) === startSize) break;
    }
    return finish(0, `reduced ${before} to ${size(state)} source lines in ${steps} steps`);
  } catch (e) {
    if (e instanceof StepCap) return finish(1, `step cap ${maxSteps} hit: ${before} to ${size(state)} source lines so far`);
    throw e;
  } finally {
    try { fs.closeSync(log); } catch { /* closed on the precheck path */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function main(argv: string[], checkWith?: (expect: Expectation, lang: Language, build: string) => Check, print = console.log) {
  try {
    const o = parseArgs(argv);
    if (!fs.statSync(o.input).isDirectory()) throw new Error('input is not a directory');
    const expect = JSON.parse(fs.readFileSync(o.expect, 'utf8'));
    const bad = validateExpect(expect); if (bad.length) throw new Error(`expect.json: ${bad.join('; ')}`);
    const check = checkWith ? checkWith(expect, o.lang, o.build) : (dir: string) => checkCandidate(dir, expect, o.lang, o.build);
    if (!checkWith && !fs.statSync(o.build).isFile()) throw new Error(`no build at ${o.build}`);
    const r = reduce(o.input, expect, o.lang, o.out, check, o.maxSteps);
    print(`reduce: ${r.exitCode === 0 ? 'done' : r.exitCode === 1 ? 'step cap' : 'error'} - ${r.detail} (${r.cached} cached)`);
    return r.exitCode;
  } catch (e) { print(`reduce: error - ${e.message}`); return 2; }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
