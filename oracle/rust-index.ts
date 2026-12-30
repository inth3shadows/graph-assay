// What a rust-analyzer index answers for certain (#368). The index gives every reference a name, and several functions
// can share one: rust-analyzer builds a name from the path alone, so a function inside a function has the name of the one
// outside, and a method that a macro wrote has the name of a written one. An answer is certain when it is the one definition
//   - with that name and that range, where the index gives the reference a range: rust-analyzer writes the range of the
//     definition it resolved beside each reference in the definition's own file;
//   - with that name, for a reference in another file, unless that definition lies in a function or a `const _` block:
//     nothing outside can call it, so the reference means one that the index does not have.
// Every other reference to a function of the project keeps its place and gets the symbol NO_ANSWER, which has no definition.
// Functions that share a name get SCIP's own mark for that, `name(+1).`, `name(+2).`, by file and position: the order of the
// files in an index differs from run to run.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { scipKind } from './symbols.ts';

/** Local to a document, like the scorer's other symbols without a definition (SPEC §5, `scip-local-undefined`). */
export const NO_ANSWER = 'local no-answer';

/**
 * Why there is no certain answer. `no-definition`: the project has none of that name (`#[derive]` or a macro wrote it).
 * `other-crate`: the same, but another crate has that function (a file that two programs include has the name that one of
 * them gives it, and the other one's calls use its own). `ambiguous`: it has
 * some, and none or several of them can be the one meant. `no-caller`: a call that lies in no function, `const` or `static` of the
 * index (code that `#[cfg]` switches off, an attribute's argument).
 */
export type Reason = 'no-definition' | 'other-crate' | 'ambiguous' | 'no-caller';

export type Occurrence = { symbol: string; symbol_roles?: number; range: number[]; enclosing_range?: number[] | null; noAnswer?: Reason; was?: string };
type Doc = { relative_path: string; position_encoding?: number; occurrences?: Occurrence[] };
type Definition = { file: string; at: number; end: number; o: Occurrence; inside: boolean };

const isDef = (o: Occurrence) => ((o.symbol_roles ?? 0) & 1) === 1;
const isFunction = (o: Occurrence) => scipKind(o.symbol) === 'method';
/** `cargo <name> <version>` of a global symbol. */
const packageOf = (symbol: string) => symbol.split(' ', 4).slice(1).join(' ');
/** A symbol's crate with its package (`cargo a 1.0.0 test/x/`), and its path in that crate, then without its first module, and so on. */
function crateAndPaths(symbol: string): [string, string[]] {
  const full = symbol.split(' ').slice(1).join(' '); const crate = /^\S+ \S+ \S+ (?:(?:bin|test|example|bench)\/[^/]+|[\w-]+)\//.exec(full)?.[0] ?? '';
  const paths = [full.slice(crate.length)];
  for (let m: RegExpExecArray | null; (m = /^\w+\//.exec(paths.at(-1)));) paths.push(paths.at(-1).slice(m[0].length));
  return [crate, paths];
}
/** A position as one number, to compare. */
const point = (line: number, column: number) => line * 2 ** 26 + column;
const span = (r: number[]): [number, number] => [point(r[0], r[1]), r.length === 4 ? point(r[2], r[3]) : point(r[0], r[2])];
/** Whether a macro call starts there: the range of what a macro wrote is the whole call. */
const MACRO_CALL = /^(?:\w+::)*\w+!\s*[({[]/;

/** A file's lines as bytes, since the index counts its columns in bytes. */
function linesOf(file: string): Buffer[] {
  const text = fs.readFileSync(file); const lines: Buffer[] = [];
  for (let from = 0; from <= text.length;) {
    const nl = text.indexOf(10, from); const to = nl < 0 ? text.length : nl;
    lines.push(text.subarray(from, to)); from = to + 1;
  }
  return lines;
}

/** The text from a position on, over at most `more` further lines, one character per byte. */
const textFrom = (lines: Buffer[], line: number, column: number, more: number) =>
  [lines[line]?.subarray(column), ...lines.slice(line + 1, line + 1 + more)].map((b) => b?.toString('latin1') ?? '').join('\n');

/** Whether the token that ends there is called: a `(` follows it, after type arguments (`f::<T>(x)`) if it has any. */
export function isCalled(lines: Buffer[], line: number, end: number): boolean {
  const text = textFrom(lines, line, end, 12); const rest = /^\s*(::\s*<)?/.exec(text); let i = rest[0].length;
  if (rest[1]) for (let depth = 1; depth > 0; i++) {
    if (i >= text.length) return false;
    if (text[i] === '<') depth++; else if (text[i] === '>' && text[i - 1] !== '-') depth--;
  }
  return /^\s*\(/.test(text.slice(i));
}

/** The `const _: … = { … }` blocks: the index has no name for them, so they are read from the text. */
function unnamedConsts(lines: Buffer[]): [number, number][] {
  const found: [number, number][] = [];
  lines.forEach((l, start) => {
    if (!/^\s*const\s+_\s*:[^=]*=\s*\{/.test(l.toString('latin1'))) return;
    for (let i = start, depth = 0; i < lines.length; i++) {
      for (const b of lines[i]) if (b === 123) depth++; else if (b === 125) depth--;
      if (depth <= 0) { found.push([point(start, 0), point(i, lines[i].length)]); return; }
    }
  });
  return found;
}

/** For each of `spans`, whether it lies in one of `around` that is not the same span. */
function inside(spans: [number, number][], around: [number, number][]): boolean[] {
  const all = [...spans.map((s, i) => ({ s, i })), ...around.map((s) => ({ s, i: -1 }))].sort((a, b) => a.s[0] - b.s[0] || b.s[1] - a.s[1]);
  const result = spans.map(() => false); let reach = -1; // how far the spans that started so far go, those equal to this one left out
  for (let k = 0; k < all.length;) {
    let same = k; while (same < all.length && all[same].s[0] === all[k].s[0] && all[same].s[1] === all[k].s[1]) same++;
    let own = false;
    for (const x of all.slice(k, same)) if (x.i >= 0) result[x.i] = reach >= x.s[1]; else own = true;
    if (own) reach = Math.max(reach, all[k].s[1]);
    k = same;
  }
  return result;
}

/**
 * The index with certain answers only: changed in place and returned. `tracked` holds the files of the commit: a document
 * that is not one of them (a file that a build script wrote) is left out. `noAnswer` counts the calls without an answer by
 * reason, `untrackedDocuments` the documents left out, `toldApart` the calls to one of several functions of a name.
 */
export function certainAnswers<T extends { documents?: Doc[] }>(index: T, repo: string, tracked: ReadonlySet<string>) {
  const listed = index.documents ?? [];
  const documents = index.documents = listed.filter((d) => tracked.has(d.relative_path));
  const noAnswer: Record<Reason, number> = { 'no-definition': 0, 'other-crate': 0, ambiguous: 0, 'no-caller': 0 }; let toldApart = 0;
  const text = new Map<string, Buffer[]>();
  const byName = new Map<string, Definition[]>(); const packages = new Set<string>();
  const crates = { whole: new Map<string, Set<string>>(), end: new Map<string, Set<string>>() }; // of a path in its crate, and of one without its first modules

  for (const d of documents) {
    if (d.position_encoding !== 1) throw new Error(`[graph-assay] ${d.relative_path}: a rust-analyzer index counts its columns in UTF-8 bytes, this one does not say so`);
    const lines = linesOf(path.join(repo, d.relative_path)); text.set(d.relative_path, lines);
    const functions: Occurrence[] = [];
    for (const o of d.occurrences ?? []) {
      // a raw name is the name (`r#async` is `async`), and its token starts after the mark
      o.symbol = o.symbol.replace(/`r#(\w+)`/g, '$1');
      if (o.range.length === 3 && lines[o.range[0]]?.subarray(o.range[1], o.range[1] + 2).toString('latin1') === 'r#') o.range = [o.range[0], o.range[1] + 2, o.range[2]];
      if (!isDef(o) || scipKind(o.symbol) === 'local') continue;
      packages.add(packageOf(o.symbol));
      if (isFunction(o)) functions.push(o);
    }
    const spans = functions.map((o) => span(o.enclosing_range ?? o.range));
    const own = spans.filter((_, i) => { const r = functions[i].enclosing_range; return r && !MACRO_CALL.test(textFrom(lines, r[0], r[1], 1)); });
    const nested = inside(spans, [...own, ...unnamedConsts(lines)]);
    functions.forEach((o, i) => {
      const [crate, paths] = crateAndPaths(o.symbol);
      paths.forEach((p, k) => { for (const m of k ? [crates.end] : [crates.whole, crates.end]) (m.get(p) ?? m.set(p, new Set()).get(p)).add(crate); });
      const same = byName.get(o.symbol) ?? []; byName.set(o.symbol, same);
      same.push({ file: d.relative_path, at: spans[i][0], end: spans[i][1], o, inside: nested[i] });
    });
  }
  for (const same of byName.values()) same.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.at - b.at || a.o.range[0] - b.o.range[0] || a.o.range[1] - b.o.range[1]));

  // whether another crate has it: the same path, or one that ends with the other
  const elsewhere = (symbol: string) => {
    const [crate, paths] = crateAndPaths(symbol);
    return [crates.end.get(paths[0]), ...paths.map((p) => crates.whole.get(p))].some((of) => [...of ?? []].some((c) => c !== crate));
  };
  for (const d of documents) {
    const lines = text.get(d.relative_path);
    // where a call has a caller: the functions, constants and statics of the index
    const callers = (d.occurrences ?? []).filter((o) => isDef(o) && o.enclosing_range && ['method', 'term'].includes(scipKind(o.symbol))).map((o) => span(o.enclosing_range));
    const refs = (d.occurrences ?? []).filter((o) => !isDef(o) && isFunction(o) && packages.has(packageOf(o.symbol)));
    const held = inside(refs.map((o) => span(o.range)), callers);
    refs.forEach((o, i) => {
      const called = isCalled(lines, o.range[0], o.range[o.range.length - 1]);
      const same = byName.get(o.symbol) ?? [];
      const means = o.enclosing_range?.length
        ? same.filter((x) => x.file === d.relative_path && x.at === span(o.enclosing_range)[0] && x.end === span(o.enclosing_range)[1])
        : same.length === 1 && same[0].file !== d.relative_path && !same[0].inside ? same : [];
      const why: Reason | null = same.length === 0 ? (elsewhere(o.symbol) ? 'other-crate' : 'no-definition')
        : means.length !== 1 ? 'ambiguous' : called && !held[i] ? 'no-caller' : null;
      if (why) {
        if (called) noAnswer[why]++;
        o.noAnswer = why; o.was = o.symbol; o.symbol = NO_ANSWER;
      } else if (same.length > 1) {
        if (called) toldApart++;
        o.symbol = numbered(o.symbol, same.indexOf(means[0]));
      }
    });
  }
  // last, since the references were matched by the names as they were
  for (const [name, same] of byName) if (same.length > 1) same.forEach((x, i) => { x.o.symbol = numbered(name, i); });
  return Object.assign(index, { noAnswer, toldApart, untrackedDocuments: listed.length - documents.length });
}

const numbered = (symbol: string, i: number) => symbol.replace(/\(\)\.$/, `(+${i + 1}).`);
