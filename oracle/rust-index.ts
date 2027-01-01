// What a rust-analyzer index answers for certain (#368). The index gives every reference a name, and several functions
// can share one: rust-analyzer builds a name from the path alone, so a function inside a function has the name of the one
// outside, and a method that a macro wrote has the name of a written one. An answer is certain when it is the one definition
//   - with that name and that range, where the index gives the reference a range: rust-analyzer writes the range of the
//     definition it resolved beside each reference in the definition's own file;
//   - with that name, for a reference in another file, unless that definition lies in anything but modules and traits (a
//     function, a constant's value, a macro's call): nothing outside can be known to call it, so the reference can mean one
//     that the index does not have.
// And never for what a macro of the project gets: it can write that twice, change it or leave it out, and the index has one answer.
// Nor where a `#[cfg]` may have switched the code off: the index does not say so.
// Every other reference to a function of the project keeps its place and gets the symbol NO_ANSWER, which has no definition.
// Functions that share a name get SCIP's own mark for that, `name(+1).`, `name(+2).`, by file and position: the order of the
// files in an index differs from run to run.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { scipKind } from './symbols.ts';

/** Local to a document, like the scorer's other symbols without a definition (SPEC §5, `scip-local-undefined`). */
export const NO_ANSWER = 'local no-answer';

/**
 * Why there is no certain answer. `no-definition`: the index has none of that name in the project (`#[derive]` or a macro wrote it),
 * or only what an `extern` block declares: the function that runs is another one, of the project or not.
 * `other-crate`: a file that two programs include is in the index once, under the name that one of them gives it: a call into it
 * by the other one's name for it, or a call out of it, which can mean another function in each. `ambiguous`: it has some, and
 * none or several of them can be the one meant. `no-caller`: it lies in no function, `const` or `static` of the index (a field's
 * type, a variant's value, a `const _`, a function that is switched off, the function that a `#[proc_macro]` or its like exports:
 * the index has that one as a macro) and in no `use`. `cfg`: it stands in a body, where a `#[cfg]` may have switched it off.
 * `macro`: it stands in the call of a macro of the project, or in what one of its attribute macros gets. `attribute`: it stands in
 * an attribute of a function (`#[case(f())]`): a function that the attribute's macro writes calls it, and the index does not have that one.
 */
export type Reason = 'no-definition' | 'other-crate' | 'ambiguous' | 'no-caller' | 'cfg' | 'macro' | 'attribute';

export type Occurrence = { symbol: string; symbol_roles?: number; range: number[]; enclosing_range?: number[] | null; noAnswer?: Reason; was?: string };
type Doc = { relative_path: string; position_encoding?: number; occurrences?: Occurrence[] };
type Definition = { file: string; at: number; end: number; o: Occurrence; inside: boolean };
type Span = [number, number];

/** The last name of a module's symbol; one that is not ASCII stands between two marks. */
const nameOf = (o: Occurrence) => /([^/ `]*)`?\/$/.exec(o.symbol)[1];
const isDef = (o: Occurrence) => ((o.symbol_roles ?? 0) & 1) === 1;
const isFunction = (o: Occurrence) => scipKind(o.symbol) === 'method';
/** `name!`, and `name:` for one that a package exports to be an attribute. */
const isMacro = (o: Occurrence) => /[!:]$/.test(o.symbol);
/**
 * A function that an `extern` block declares: another function runs, of the project or not. Its symbol has no crate and no module
 * (`f().`), whoever wrote the block; that of any other function has (`lib/f().`).
 */
const isForeign = (o: Occurrence) => /^\S+ \S+ \S+ \S+ [^/]+$/.test(o.symbol);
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
const span = (r: number[]): Span => [point(r[0], r[1]), r.length === 4 ? point(r[2], r[3]) : point(r[0], r[2])];

/**
 * A file's code: one character per byte, since the index counts its columns in bytes, and spaces for what a comment, a
 * string or a character literal holds, so that a brace or a word in one of them is none.
 */
export function codeOf(bytes: Buffer): string {
  const text = bytes.toString('latin1'); let code = ''; let from = 0;
  const token = /\/\/[^\n]*|\/\*|\b[bc]?r(#*)"[^]*?"\1|"|'(?:\\[^][^'\n]*|[^\\'\n\x80-\xff]|[\x80-\xff]{2,4})'/g;
  for (let m: RegExpExecArray | null; (m = token.exec(text));) {
    if (m[0] === '"') { // one step at a time: a long one is too much for one expression
      const mark = /\\[^]|"/g; mark.lastIndex = token.lastIndex; let end = text.length;
      for (let k: RegExpExecArray | null; (k = mark.exec(text));) if (k[0] === '"') { end = mark.lastIndex; break; }
      token.lastIndex = end;
    }
    if (m[0] === '/*') { // a comment in a comment ends on its own
      const mark = /\/\*|\*\//g; mark.lastIndex = m.index; let depth = 0; let end = text.length;
      for (let k: RegExpExecArray | null; (k = mark.exec(text));) if ((depth += k[0] === '/*' ? 1 : -1) === 0) { end = mark.lastIndex; break; }
      token.lastIndex = end;
    }
    code += text.slice(from, m.index) + text.slice(m.index, token.lastIndex).replace(/[^\n]/g, ' '); from = token.lastIndex;
  }
  return code + text.slice(from);
}

/** The text from a position on, over at most `more` further lines. */
const textFrom = (lines: string[], line: number, column: number, more: number) =>
  [lines[line]?.slice(column) ?? '', ...lines.slice(line + 1, line + 1 + more)].join('\n');

/** Whether the token that ends there is called: it is a name (not the `==` of a derived `eq`) and a `(` follows it, after type arguments (`f::<T>(x)`) if it has any. */
export function isCalled(lines: string[], line: number, end: number): boolean {
  if (!/[\w\x80-\xff]/.test(lines[line]?.[end - 1] ?? '')) return false;
  const text = textFrom(lines, line, end, 12); const rest = /^\s*(::\s*<)?/.exec(text); let i = rest[0].length;
  if (rest[1]) for (let depth = 1; depth > 0; i++) {
    if (i >= text.length) return false;
    if (text[i] === '<') depth++; else if (text[i] === '>' && text[i - 1] !== '-') depth--;
  }
  return /^\s*\(/.test(text.slice(i));
}

/**
 * An attribute that can take away what stands behind it: a `#[cfg]`, or one that is not built into Rust, as `#[rustversion::before(1.0)]`.
 */
const SWITCH = /#\s*(!?)\s*\[\s*(?!(?:allow|bench|clippy|cold|deny|deprecated|derive|diagnostic|doc|expect|export_name|forbid|ignore|inline|link_section|macro_export|macro_use|must_use|no_mangle|non_exhaustive|path|repr|rustfmt|should_panic|target_feature|test|track_caller|unsafe|used|warn)\b)[\w:\x80-\xff]/g;

/** A file's code with its places: as an offset, and as a line and column in one number. */
function placed(code: string) {
  const starts = [0]; for (let i = -1; (i = code.indexOf('\n', i + 1)) >= 0;) starts.push(i + 1);
  // for each offset, the end of the brackets around it, and the first `;` before that which lies in no bracket of its own
  const close = new Int32Array(code.length + 1).fill(code.length); const stop = close.slice();
  let end = code.length; let next = end; const outer: Span[] = [];
  for (let i = code.length - 1; i >= 0; i--) {
    const c = code[i];
    if (c === ')' || c === ']' || c === '}') { outer.push([end, next]); end = next = i; }
    else if (c === '(' || c === '[' || c === '{') [end, next] = outer.pop() ?? [code.length, code.length];
    else if (c === ';') next = i;
    close[i] = end; stop[i] = next;
  }
  const attribute = /\s*#\s*!?\s*\[/y;
  /** Where what follows the attributes at `from` starts. */
  const past = (from: number) => { let i = from; for (attribute.lastIndex = i; attribute.test(code); attribute.lastIndex = i) i = close[attribute.lastIndex] + 1; return i; };
  /** Where the item at `from` ends: after its `;`, or after a `}` after which nothing of it can follow (`-> A<{ 3 }> {`, `{ 1 } + f();`). */
  const item = (from: number) => {
    const token = /[([{;]/g; token.lastIndex = from; const goesOn = /\s*(?:(?:as|else)\b|[^\w\s#;)\]}\x80-\xff])/y;
    for (let m: RegExpExecArray | null; (m = token.exec(code)) && m.index < close[from];) {
      if (m[0] === ';') return m.index + 1;
      token.lastIndex = goesOn.lastIndex = close[m.index + 1] + 1; if (m[0] === '{' && !goesOn.test(code)) return token.lastIndex;
    }
    return close[from];
  };
  return {
    code, close, stop, past, item, offset: (line: number, column: number) => starts[line] + column,
    at: (offset: number) => { let lo = 0; let hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= offset) lo = m; else hi = m - 1; } return point(lo, offset - starts[lo]); },
  };
}

/**
 * The range that the index gives a function or a constant, without the attributes in front: they decide about all of it, and the
 * index has it. For what `#[async_trait]` or another macro wrote it is the range of the whole `impl` or macro call.
 */
const body = ({ offset, at, past }: ReturnType<typeof placed>, range: number[]): Span => [at(past(offset(range[0], range[1]))), span(range)[1]];

/**
 * What the index does not say, read from the code; `macros` has the place of each macro that the index names, and whether it is
 * one of the project. `written`: what such a macro gets: its call, or the item behind its attribute; also the call of one that the
 * index does not name (a macro of a function). `hidden`: all of that, the calls of other macros and each `const _`: nothing in them
 * is known to be visible from outside. `off`: what a `#[cfg]` may switch off, from the attribute to the `;` of its statement, or to
 * the end of the brackets around it (always so in a macro's call, which can put it anywhere, and for `#![cfg]`, which is about the
 * block it stands in). rust-analyzer still gives the names in there an answer, without the variables and functions that are
 * switched off too. `uses`: each `use`. `calls`: the call of any macro.
 */
function unsaid({ code, at, close, stop, item }: ReturnType<typeof placed>, macros: ReadonlyMap<number, boolean>) {
  const spans = (rule: RegExp, end: (m: RegExpExecArray) => number) => [...code.matchAll(rule)].map((m): Span => [at(m.index), at(end(m))]);
  const calls = [...code.matchAll(/(?<![\w\x80-\xff])([\w\x80-\xff]+)(\s*)!\s*[([{]/g)].map((m) => ({ own: macros.get(at(m.index)), apart: m[2] !== '', span: [at(m.index), at(close[m.index + m[0].length])] as Span }))
    .filter((c) => c.own !== undefined || !c.apart); // `if !(a)`
  const attributes = [...code.matchAll(/#\s*!?\s*\[/g)].map((m) => ({ from: m.index, span: [at(m.index), at(close[m.index + m[0].length])] as Span }));
  const own = [...macros].filter(([, is]) => is).map(([from]): Span => [from, from]);
  const behind = innermost(own, attributes.map((a) => a.span)).filter((i) => i >= 0).map((i): Span => [attributes[i].span[0], at(item(attributes[i].from))]);
  const written = [...calls.filter((c) => c.own !== false).map((c) => c.span), ...behind];
  const marks = [...code.matchAll(SWITCH)]; const inCall = innermost(marks.map((m) => [at(m.index), at(m.index)]), calls.map((c) => c.span));
  return {
    written, hidden: [...spans(/\bconst\s+_\s*:/g, (m) => stop[m.index]), ...calls.map((c) => c.span), ...behind],
    off: marks.map((m, i): Span => [at(m.index), at((m[1] || inCall[i] >= 0 ? close : stop)[m.index])]), uses: spans(/\buse\s[^;]*/g, (m) => m.index + m[0].length),
    calls: calls.map((c) => c.span),
  };
}

/** For each of `spans`, which one of `around` lies closest around it and is not the same span; -1 for none. */
function innermost(spans: Span[], around: Span[]): number[] {
  const all = [...around.map((s, i) => ({ s, i, asks: false })), ...spans.map((s, i) => ({ s, i, asks: true }))].sort((a, b) => a.s[0] - b.s[0] || b.s[1] - a.s[1]);
  const result = spans.map(() => -1); const open: typeof all = [];
  for (const x of all) {
    while (open.length && open.at(-1).s[1] < x.s[0]) open.pop();
    if (x.asks) result[x.i] = open.findLast(({ s }) => s[1] >= x.s[1] && (s[0] !== x.s[0] || s[1] !== x.s[1]))?.i ?? -1; else open.push(x);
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
  const noAnswer: Record<Reason, number> = { 'no-definition': 0, 'other-crate': 0, ambiguous: 0, 'no-caller': 0, cfg: 0, macro: 0, attribute: 0 }; let toldApart = 0;
  const read = new Map<string, { lines: string[]; callers: Span[]; bodies: Span[]; module: string; unsaid: ReturnType<typeof unsaid> }>();
  const byName = new Map<string, Definition[]>(); const packages = new Set<string>(); const modules = new Set<string>(); const missing = new Set<string>(); // modules without a file of their own
  const crates = { whole: new Map<string, Set<string>>(), end: new Map<string, Set<string>>() }; // of a path in its crate, and of one without its first modules

  const texts = documents.map((d) => fs.readFileSync(path.join(repo, d.relative_path))); const codes = texts.map(codeOf);
  for (const o of documents.flatMap((d) => d.occurrences ?? [])) {
    o.symbol = o.symbol.replace(/`r#(\w+)`/g, '$1'); // a raw name is the name (`r#async` is `async`)
    if (isDef(o) && scipKind(o.symbol) !== 'local') packages.add(packageOf(o.symbol));
    if (isDef(o) && scipKind(o.symbol) === 'namespace') modules.add(o.symbol);
  }

  for (const [n, d] of documents.entries()) {
    if (d.position_encoding !== 1) throw new Error(`[graph-assay] ${d.relative_path}: a rust-analyzer index counts its columns in UTF-8 bytes, this one does not say so`);
    const text = placed(codes[n]); const lines = codes[n].split('\n'); let module = '';
    const functions: Occurrence[] = []; const unknown: Occurrence[] = []; const callers: Span[] = []; const bodies: Span[] = []; const around: Span[] = []; const macros = new Map<number, boolean>();
    for (const o of d.occurrences ?? []) {
      // a raw name's token starts after the mark
      if (o.range.length === 3 && lines[o.range[0]]?.slice(o.range[1], o.range[1] + 2) === 'r#') o.range = [o.range[0], o.range[1] + 2, o.range[2]];
      const kind = scipKind(o.symbol); const before = lines[o.range[0]]?.slice(0, o.range[1]) ?? '';
      // a file that two programs have is in the index under one of them: the other one's module has no definition, or has it at its `mod x;`
      if (kind === 'namespace' && packages.has(packageOf(o.symbol)) && (isDef(o) || !modules.has(o.symbol))) {
        const after = lines[o.range[0]]?.slice(o.range[2]) ?? '';
        if (/\bmod\s+(?:r#)?$/.test(before)) { if (!isDef(o) || /^\s*;/.test(after)) missing.add(nameOf(o)); }
        // or a macro gets its name. A path is no sign of a file: a macro can write `mod x { .. }`
        else if (!isDef(o) && !/::\s*(?:r#)?$/.test(before) && !/^\s*::/.test(after)) unknown.push(o);
      }
      if (!isDef(o) && isMacro(o)) macros.set(span(o.range)[0], macros.get(span(o.range)[0]) || packages.has(packageOf(o.symbol)));
      if (!isDef(o) || kind === 'local') continue;
      if (kind === 'namespace' && o.range[0] === 0 && o.range[1] === 0) module = o.symbol; // a file's own module stands at its start
      if (isFunction(o)) functions.push(o);
      if (!o.enclosing_range?.length) continue;
      if (kind !== 'namespace' && !(kind === 'type' && /\btrait\s+$/.test(before))) around.push(span(o.enclosing_range));
      // a field has the kind and, in a trait, the name of a constant
      if (kind === 'method' || (kind === 'term' && !(/#[\w`]+\.$/.test(o.symbol) && !/\bconst\s+$/.test(before)))) { callers.push(span(o.enclosing_range)); bodies.push(body(text, o.enclosing_range)); }
    }
    const says = unsaid(text, macros); innermost(unknown.map((o) => span(o.range)), says.calls).forEach((call, i) => { if (call >= 0) missing.add(nameOf(unknown[i])); });
    read.set(d.relative_path, { lines, callers, bodies, module, unsaid: says });
    const spans = functions.map((o) => span(o.enclosing_range?.length ? o.enclosing_range : o.range)); const nested = innermost(spans, [...around, ...says.hidden]);
    functions.forEach((o, i) => {
      const [crate, paths] = crateAndPaths(o.symbol);
      paths.forEach((p, k) => { for (const m of k ? [crates.end] : [crates.whole, crates.end]) (m.get(p) ?? m.set(p, new Set()).get(p)).add(crate); });
      const same = byName.get(o.symbol) ?? []; byName.set(o.symbol, same);
      same.push({ file: d.relative_path, at: spans[i][0], end: spans[i][1], o, inside: nested[i] >= 0 });
    });
  }
  for (const same of byName.values()) same.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.at - b.at || a.o.range[0] - b.o.range[0] || a.o.range[1] - b.o.range[1]));

  // whether another crate has it: the same path, or one that ends with the other
  const elsewhere = (symbol: string) => {
    const [crate, paths] = crateAndPaths(symbol);
    return [crates.end.get(paths[0]), ...paths.map((p) => crates.whole.get(p))].some((of) => [...of ?? []].some((c) => c !== crate));
  };
  // The files that two programs can have: that of such a module, and one that an `include!` names. Only by the end of the path: at
  // worst it is another file of that name too, with the modules in it.
  const named = [...missing].flatMap((name) => [`${name}.rs`, `${name}/mod.rs`]);
  for (const [n, bytes] of texts.entries()) {
    for (const m of codes[n].matchAll(/\bmod\s+(?:r#)?([\w\x80-\xff]+)\s*;/g)) {
      if (!missing.has(Buffer.from(m[1], 'latin1').toString())) continue;
      const from = Math.max(...[';', '{', '}'].map((c) => codes[n].lastIndexOf(c, m.index))) + 1; // its attributes
      for (const [, file] of bytes.toString('utf8', from, m.index).matchAll(/\bpath\s*=\s*"([^"\n]+)"/g)) named.push(file);
    }
    for (const m of bytes.toString('utf8').matchAll(/\binclude!\s*[([{][^;]{0,500}?"([^"\n]+\.rs)"/g)) named.push(m[1]);
  }
  const ends = named.map((f) => `/${path.posix.normalize(f).replace(/^(?:\.\.\/|\/)+/, '')}`);
  const shared = new Set(documents.map((d) => d.relative_path).filter((f) => ends.some((e) => `/${f}`.endsWith(e))));
  const roots = [...shared].map((f) => read.get(f).module).filter(Boolean); // and the modules in them
  for (const d of documents) {
    const { lines, callers, bodies, module, unsaid: { written, off, uses } } = read.get(d.relative_path);
    const own = roots.filter((m) => module.startsWith(m)); const twice = own.length > 0 || shared.has(d.relative_path);
    const refs = (d.occurrences ?? []).filter((o) => !isDef(o) && isFunction(o) && packages.has(packageOf(o.symbol)));
    const at = refs.map((o) => span(o.range)); const [held, inUse, made, mark, inBody] = [callers, uses, written, off, bodies].map((x) => innermost(at, x));
    refs.forEach((o, i) => {
      const called = isCalled(lines, o.range[0], o.range[o.range.length - 1]);
      const same = byName.get(o.symbol) ?? [];
      const means = o.enclosing_range?.length
        ? same.filter((x) => x.file === d.relative_path && x.at === span(o.enclosing_range)[0] && x.end === span(o.enclosing_range)[1])
        : same.length === 1 && same[0].file !== d.relative_path && !same[0].inside ? same : [];
      const why: Reason | null = isForeign(o) ? 'no-definition' : same.length === 0 ? (elsewhere(o.symbol) ? 'other-crate' : 'no-definition')
        : twice && !(own.length > 0 && own.every((m) => o.symbol.startsWith(m))) && same.some((x) => x.file !== d.relative_path) ? 'other-crate'
        : means.length !== 1 ? 'ambiguous' : held[i] < 0 && inUse[i] < 0 ? 'no-caller'
        // what is in front of the innermost function around it is about all of that function, and the index has it: it is on
        : mark[i] >= 0 && inBody[i] >= 0 && off[mark[i]][0] >= bodies[inBody[i]][0] ? 'cfg' : made[i] >= 0 ? 'macro'
        : held[i] >= 0 && at[i][0] < bodies[held[i]][0] ? 'attribute' : null;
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
