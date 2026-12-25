#!/usr/bin/env node
// Answer track (#224): draw the question sample of the next held-out corpus (#108). The rule is preregistered in
// answers/PREREGISTRATION-v5.md, which says why; this file is pinned there by its sha256. It reads the corpus file, each repository's
// SCIP index and its tracked files, never a tool's graph or answer. The first sample (sample.ts) stays as it is.
//
// Per repository: up to 2 functions from each count of callers (1, 2-5, 6-20, >20), of those called from outside tests, and up to
// 2 that nobody in the repository calls, only where every other place the name is written is accounted for.
//
// Usage: node answers/sample-v5.ts <corpus file> <split> <scip dir> <work dir> <out sample.json>
//   <work dir>/w-<repo>-reference/repo is the repository's checkout (tools/repro.ts --reference-only); without it, any subject's.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileDigest, scipPath } from './capture.ts';
import { readRepos } from '../differential/builds.ts';
import { isMain } from '../lib/main.ts';
import { SAFE_GIT } from '../lib/sandbox.ts';
import { SNAPSHOT_SCHEMA } from '../lib/snapshot.ts';
import { SUBJECT_NAMES } from '../lib/subjects/names.ts';
import { isTestFile } from '../lib/test-path.ts';
import { createContext, type Context } from '../oracle/context.ts';
import { missing } from '../oracle/missing.ts';
import { stringEnd } from '../oracle/py-signature.ts';
import { SOURCES } from '../oracle/sources.ts';
import { defName, scipKind } from '../oracle/symbols.ts';

export const SEED = 224;
export const PER_STRATUM = 2;
export const CALLED = [['1', 1, 1], ['2-5', 2, 5], ['6-20', 6, 20], ['>20', 21, Infinity]] as const;
/** In the order they are drawn: own names only fill what shared names leave. */
export const NOBODY = ['nobody-shared', 'nobody-own'] as const;
export type Lang = 'python' | 'go';
const LANGS: string[] = ['python', 'go'];

export interface Subject { sym: string; name: string; file: string; line: number; callers: string[]; callees: string[] }
export interface Population { oraclePairs: number; strata: Record<string, Subject[]> }

/** Files that are read by people: a name there is no use of the function. */
const PROSE = /\.(?:md|markdown|rst|adoc|txt)$|(?:^|\/)(?:LICEN[CS]E|COPYING|NOTICE|AUTHORS|README|CHANGELOG|CHANGES)$/i;
const WORD = /[\p{L}_][\p{L}\p{N}_]*/gu;
const LONGEST = 200;
/** The words of a line and where they start. An escape or a format takes letters of the word behind it (`"\\nlone()"`, `"%-5slone()"`), how
 * many depends on the language, and a format can hold nearly anything. So a word with a backslash or a `%` anywhere before it on the
 * line stands for every name it ends with (`ending`). */
function* words(line: string): Generator<{ word: string; at: number; ending: boolean }> {
  const format = line.search(/[\\%]/);
  for (const { 0: word, index: at } of line.matchAll(WORD)) {
    yield { word, at, ending: false };
    if (format >= 0 && format < at) for (let i = Math.max(1, word.length - LONGEST); i < word.length; i++) yield { word: word.slice(i), at: at + i, ending: true };
  }
}

/** Where the comments of a Python or Go file start, Go's directives and block comments left out. */
function commentStarts(text: string, lang: Lang): number[] {
  const at: number[] = [];
  const after = (mark: string, i: number) => { const end = text.indexOf(mark, i); return end < 0 ? text.length : end + mark.length; };
  const start = lang === 'python' ? /["'#]/g : /\/\/|\/\*|["'`]/g;
  for (let m = start.exec(text); m; m = start.exec(text)) {
    const i = m.index;
    if (m[0] === '#' || m[0] === '//') { if (!/^\/\/(?:go:|export )/.test(text.slice(i, i + 9))) at.push(i); start.lastIndex = after('\n', i); }
    else if (lang === 'python') start.lastIndex = stringEnd(text, i);
    else if (m[0] === '/*') start.lastIndex = after('*/', i + 2);
    else if (m[0] === '`') start.lastIndex = after('`', i + 1);
    else { let j = i + 1; while (j < text.length && text[j] !== m[0] && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1; start.lastIndex = j + 1; }
  }
  return at;
}
/** The lines (from 0) that hold only a comment. A line inside a string is none, whatever it starts with. */
function commentLines(text: string, lang: Lang): Set<number> {
  const lines = new Set<number>(); let line = 0; let from = 0;
  for (const i of commentStarts(text, lang)) {
    for (let next = text.indexOf('\n', from); next >= 0 && next < i; next = text.indexOf('\n', from)) { line++; from = next + 1; }
    if (!text.slice(from, i).trim()) lines.add(line);
  }
  return lines;
}

/** Whether a Go name that ends at `i` is called: maybe type arguments, brackets in them too, then `(`. */
function called(line: string, i: number): boolean {
  const skip = () => { while (line[i] === ' ' || line[i] === '\t') i++; };
  skip();
  if (line[i] === '[') {
    let depth = 0;
    do { if (line[i] === '[') depth++; else if (line[i] === ']') depth--; i++; } while (depth && i < line.length);
    skip();
  }
  return line[i] === '(';
}
/** A Go name's other written places: the symbols the oracle has there (none: unaccounted for), and whether it is a call. A
 * conversion to a type is none. */
interface Use { symbols: string[]; call: boolean }

/** The regular files that are tracked or indexed, by name, with their paths: a name need not be UTF-8. A link, to a file or a
 * directory, is not followed. */
function repoFiles(repo: string, indexed: Set<string>): Map<string, Buffer> {
  // git would otherwise answer for a repository around this directory, with none of its files
  if (!fs.existsSync(path.join(repo, '.git'))) throw new Error(`${repo} is no git checkout`);
  const r = spawnSync('git', [...SAFE_GIT, 'ls-files', '-z'], { cwd: repo, encoding: 'latin1', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files in ${repo}: ${r.error?.message ?? r.stderr.trim()}`);
  const root = Buffer.from(`${fs.realpathSync(repo)}/`); const files = new Map<string, Buffer>();
  for (const bytes of new Set([...r.stdout.split('\0'), ...[...indexed].map((f) => Buffer.from(f).toString('latin1'))])) {
    const name = Buffer.from(bytes, 'latin1').toString(); const at = Buffer.concat([root, Buffer.from(bytes, 'latin1')]);
    if (bytes && fs.lstatSync(at, { throwIfNoEntry: false })?.isFile() && fs.realpathSync.native(at, { encoding: 'buffer' }).equals(at)) files.set(name.includes('\uFFFD') ? `\0${bytes}` : name, at); // no file name holds \0
  }
  return files;
}

/** Every place one of `names` is written: the lines of Python code, each use in Go code, and the names any other file holds. */
function written(ctx: Context, files: Map<string, Buffer>, lang: Lang, names: Set<string>) {
  const lines = new Map<string, string[]>(); const uses = new Map<string, Use[]>(); const elsewhere = new Set<string>();
  for (const [file, at] of files) {
    const own = SOURCES[lang].test(file);
    if (!own && PROSE.test(file)) continue;
    const text = fs.readFileSync(at, 'utf8');
    if (!own) { if (!text.includes('\0')) for (const line of text.split(/\r\n?|\n/)) for (const { word } of words(line)) if (names.has(word)) elsewhere.add(word); continue; }
    // a carriage return ends a line in Python, alone too
    const code = lang === 'python' ? text.replace(/\r\n?/g, '\n') : text;
    const comments = commentLines(code, lang);
    code.split('\n').forEach((line, i) => {
      if (comments.has(i)) return;
      if (lang === 'python') {
        // Python compares names in this form
        for (const { word } of words(line.normalize('NFKC'))) if (names.has(word)) (lines.get(word) ?? lines.set(word, []).get(word)).push(`${file}:${i + 1}`);
        return;
      }
      const refs = ctx.refsAt.get(`${file}:${i + 1}`) ?? [];
      for (const { word, at, ending } of words(line)) {
        if (!names.has(word) || /^\s*func\s+(?:\([^)]*\)\s*)?$/.test(line.slice(0, at))) continue;
        const symbols = refs.filter((r) => r.start <= at && at < r.end).map((r) => r.symbol);
        if (ending && symbols.length) continue; // code, no string: the oracle knows the whole word
        const call = called(line, at + word.length) && !symbols.every((s) => scipKind(s) === 'type');
        (uses.get(word) ?? uses.set(word, []).get(word)).push({ symbols, call });
      }
    });
  }
  return { lines, uses, elsewhere };
}

/** The functions of one repository that may be asked about, by stratum. It reads the index and the files, no tool. */
export function population(repo: string, scipFile: string, lang: Lang, exclude: string[]): Population {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-sample-'));
  let ctx: Context; let pairs: { caller: string; callee: string }[];
  const log = console.log;
  try {
    // The oracle's pairs do not depend on the graph beside them, so it gets an empty one.
    const snapshot = path.join(tmp, 'snapshot.json');
    fs.writeFileSync(snapshot, JSON.stringify({ schema: SNAPSHOT_SCHEMA, subject: { name: 'none', version: '0' },
      capabilities: { siteLines: false, siteColumns: false, unresolved: false, provenance: false }, files: [], nodes: [], edges: [], unresolved: [] }));
    ctx = createContext({ repo, scipFile, lang, missing: true, redact: false, allSites: true, show: 0, disabled: new Set(), exclude: exclude.join(','), snapshot });
    console.log = () => {};
    // with an empty graph every pair of the oracle is one the tool missed
    pairs = (missing(ctx).extra.pairs as { list: { caller: string; callee: string; state: string }[] }).list.filter((p) => p.state === 'missed');
  } finally { console.log = log; fs.rmSync(tmp, { recursive: true, force: true }); }

  const callers = new Map<string, Set<string>>(); const callees = new Map<string, Set<string>>();
  for (const { caller, callee } of pairs) {
    (callers.get(callee) ?? callers.set(callee, new Set()).get(callee)).add(caller);
    (callees.get(caller) ?? callees.set(caller, new Set()).get(caller)).add(callee);
  }
  const related = new Set<string>(); const decorated = new Set<string>();
  for (const s of [...ctx.index.documents.flatMap((d) => d.symbols ?? []), ...(ctx.index.external_symbols ?? [])]) {
    for (const r of s.relationships ?? []) { related.add(s.symbol); related.add(r.symbol); }
  }
  // scip-python's enclosing range of a function starts at its first decorator
  for (const o of ctx.index.documents.flatMap((d) => d.occurrences ?? [])) {
    if (((o.symbol_roles ?? 0) & 1) && o.enclosing_range?.length && o.enclosing_range[0] < (o.range?.[0] ?? 0)) decorated.add(o.symbol);
  }

  const files = repoFiles(repo, ctx.scipFiles); const all: Subject[] = [];
  for (const [sym, places] of ctx.defs) {
    const name = scipKind(sym) === 'method' ? defName(sym) : null;
    // a constructor needs no rule: its calls are its class's (SPEC §4), and its name starts with `__`
    if (!name || !files.has(places[0].file) || isTestFile(places[0].file) || ctx.excluded(places[0].file)) continue;
    all.push({ sym, name, ...places[0], callers: [...callers.get(sym) ?? []].sort(), callees: [...callees.get(sym) ?? []].sort() });
  }
  all.sort((a, b) => (a.sym < b.sym ? -1 : 1));
  const strata: Record<string, Subject[]> = Object.fromEntries([...CALLED.map(([bin]) => bin), ...NOBODY].map((k) => [k, []]));

  const inTests = (caller: string) => (caller.startsWith('file:') ? [caller.slice(5)] : (ctx.defs.get(caller) ?? []).map((d) => d.file)).every(isTestFile);
  for (const f of all) {
    const others = f.callers.filter((c) => c !== f.sym);
    if (!others.every(inTests)) strata[CALLED.find(([, lo, hi]) => others.length >= lo && others.length <= hi)[0]].push(f);
  }

  // any reference at all: one in a linked file is in none of the files read below
  const referenced = new Set([...ctx.refsAt.values()].flatMap((refs) => refs.map((x) => x.symbol)));
  const uncalled = all.filter((f) => !f.callers.length && !referenced.has(f.sym) && !decorated.has(f.sym) && !related.has(f.sym)
    && !(lang === 'python' ? f.name.startsWith('__') : /^(?:main|init)$/.test(f.name)));
  const { lines, uses, elsewhere } = written(ctx, files, lang, new Set(uncalled.map((f) => f.name)));
  const inRepo = (sym: string) => scipKind(sym) === 'method' && ctx.defs.has(sym);
  for (const f of uncalled) {
    if (elsewhere.has(f.name)) continue;
    if (lang === 'python') { if (lines.get(f.name)?.join() === `${f.file}:${f.line}`) strata['nobody-own'].push(f); continue; }
    const others = uses.get(f.name) ?? [];
    const method = f.sym.includes('#');
    if (!others.every((u) => u.symbols.length && u.symbols.every((s) => !(u.call && scipKind(s) === 'local') && (!method || inRepo(s))))) continue;
    strata[others.some((u) => u.call) ? 'nobody-shared' : 'nobody-own'].push(f);
  }
  return { oraclePairs: pairs.length, strata };
}

function mulberry32(a: number) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** The first `n` of a stratum, sorted by symbol and shuffled (Fisher-Yates) from a seed of its own: no other repository or
 * stratum moves the draw. */
export function pick(repo: string, stratum: string, list: Subject[], n: number): Subject[] {
  const out = [...list].sort((a, b) => (a.sym < b.sym ? -1 : 1));
  const rnd = mulberry32(createHash('sha256').update(`${SEED}|${repo}|${stratum}`).digest().readUInt32BE(0));
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out.slice(0, n);
}

/** One repository's questions, in the order they are asked. */
export function drawRepo(repo: string, lang: Lang, { strata }: Population) {
  const items = CALLED.flatMap(([bin]) => pick(repo, bin, strata[bin], PER_STRATUM).map((f) => ({ repo, lang, group: 'called', bin: bin as string, ...f })));
  let left = PER_STRATUM;
  for (const bin of NOBODY) for (const f of pick(repo, bin, strata[bin], left)) { items.push({ repo, lang, group: 'nobody', bin, ...f }); left--; }
  return items;
}

function checkout(work: string, repo: string): string {
  const dirs = ['reference', ...SUBJECT_NAMES].map((s) => path.join(work, `w-${repo}-${s}`, 'repo'));
  const dir = dirs.find((d) => fs.existsSync(path.join(d, '.git')));
  if (!dir) throw new Error(`${repo}: no checkout under ${work}`);
  return dir;
}

function main([corpus, split, scipDir, work, out, ...extra]: string[]) {
  if (!out || extra.length) { console.error('usage: node answers/sample-v5.ts <corpus file> <split> <scip dir> <work dir> <out sample.json>'); process.exit(2); }
  const rows = readRepos(corpus, split).sort((a, b) => (a.name < b.name ? -1 : 1));
  const asked = rows.filter((r) => LANGS.includes(r.language));
  if (!asked.length) throw new Error(`${corpus}: no Python or Go repository in split ${split}`);
  const inputs = []; const items = [];
  for (const row of asked) {
    const scip = scipPath(scipDir, row.name, row.sha); const lang = row.language as Lang;
    const p = population(checkout(work, row.name), scip, lang, row.exclude);
    inputs.push({ repo: row.name, lang, sha: row.sha, scipSha256: fileDigest(scip), oraclePairs: p.oraclePairs, population: Object.fromEntries(Object.entries(p.strata).map(([k, v]) => [k, v.length])) });
    items.push(...drawRepo(row.name, lang, p));
  }
  const doc = {
    what: 'graph-assay answer track: preregistered question sample (who calls F / what does F call)',
    rule: 'answers/PREREGISTRATION-v5.md', seed: SEED, perStratum: PER_STRATUM, sampler: fileDigest(fileURLToPath(import.meta.url)),
    corpus: path.basename(corpus), corpusSha256: fileDigest(corpus), split,
    leftOut: rows.filter((r) => !asked.includes(r)).map((r) => ({ repo: r.name, lang: r.language })), inputs,
    items: items.map((x, i) => ({ id: `q${String(i + 1).padStart(3, '0')}`, ...x })),
  };
  const text = `${JSON.stringify(doc, null, 1)}\n`;
  fs.writeFileSync(out, text);
  console.log(`items ${items.length}; sha256 ${createHash('sha256').update(text).digest('hex')}; sampler ${doc.sampler}`);
  for (const i of inputs) console.log(`  ${i.repo.padEnd(24)} ${Object.entries(i.population).map(([k, v]) => `${k}: ${v}`).join(', ')}`);
}

if (isMain(import.meta.url)) main(process.argv.slice(2));
