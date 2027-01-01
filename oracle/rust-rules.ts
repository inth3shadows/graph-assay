// What is a call, a caller and a declaration in Rust (SPEC §1, §2, §4, #368), asked by the three tracks through `ctx.rust`,
// which is null for every other language. The index has been read by then (rust-index.ts): a reference is certain or NO_ANSWER.
import { codeOf, isCalled, NO_ANSWER } from './rust-index.ts';
import { defName, rangeOf, reLit, scipKind } from './symbols.ts';

/** A path as the text or a subject writes it, as plain names: `r#f` is `f`; `P::<i32>::f`, `P::f::<i32>`, `<P>::f` and `<P as T>::f` are `P::f`. */
export function plainPath(path: string): string {
  let s = path.replace(/(?<![\p{L}\p{N}_])r#(?=[\p{L}_]|$)/gu, '').replace(/[-=]>/g, ' ');
  for (let was = ''; was !== s;) {
    was = s;
    s = s.replace(/(?:::\s*)?<([^<>]*)>/g, (_, inside, at) => (/[\p{L}\p{N}_]/u.test(was[at - 1] ?? '') ? '' : inside.split(/\s+as\s+/)[0].trim()));
  }
  return s;
}

type Ref = { start: number; end: number; symbol: string };
type Node = { sfile: string; sstart: number; send: number; ssimple: string };

export function rustRules({ index, fileText, lineOf, range16 }: {
  index: any; fileText: (file: string) => string; lineOf: (file: string, line: number) => string;
  range16: (file: string, o: unknown) => number[];
}) {
  const codes = new Map<string, string[]>();
  /** A file's code by line, one character per byte, as the index counts its columns. */
  const code = (file: string) => codes.get(file) ?? codes.set(file, codeOf(Buffer.from(fileText(file), 'utf8')).split('\n')).get(file);
  const noAnswer = (r: Ref) => r.symbol.endsWith(`#${NO_ANSWER}`);

  /** `Some(x)`, `Point { x }`, `m!(..)`, `#[m]`: the name of a type, a variant or a macro, which is no call. */
  const notCalled = (r: Ref) => scipKind(r.symbol) === 'type' || /[!:]$/.test(r.symbol);
  /** Whether a `(` follows the reference on that line, as in `called`. */
  const calledAt = (file: string, line: number, r: Ref) => isCalled(code(file), line - 1, Buffer.byteLength(lineOf(file, line).slice(0, r.end)));

  /** A place as one number, from a line counted from 0 and a column in UTF-16 code units. */
  const place = (line: number, column: number) => line * 2 ** 26 + column;
  const span = (file: string, range: number[]): [number, number] => {
    const r = range16(file, { range });
    return r.length === 4 ? [place(r[0], r[1]), place(r[2], r[3])] : [place(r[0], r[1]), place(r[0], r[2])];
  };

  const shared = new Set<string>(); const declared = new Set<string>();
  for (const doc of index.documents) {
    const byRange = new Map<string, string[]>();
    for (const o of doc.occurrences ?? []) {
      const e = o.enclosing_range;
      if (!((o.symbol_roles ?? 0) & 1) || scipKind(o.symbol) !== 'method' || !e?.length) continue;
      (byRange.get(e.join()) ?? byRange.set(e.join(), []).get(e.join())).push(o.symbol);
      // right behind its type's name, the method is a trait's (`impl#[P]f().` is an `impl`'s); a macro call that wrote a function can end in `;` too
      if (/#(?:`[^`]*`|[\p{L}\p{N}_]+)\([^)]*\)\.$/u.test(o.symbol) && code(doc.relative_path)[e.length === 4 ? e[2] : e[0]]?.[e.at(-1) - 1] === ';') declared.add(o.symbol);
    }
    for (const symbols of byRange.values()) if (symbols.length > 1) for (const s of symbols) shared.add(s);
  }

  /** The parameters of functions and closures: the index says which locals they are (SCIP's kinds `Parameter` and `SelfParameter`). The text does not: `|f: F| f(1) != "a" || ..`. */
  const parameters = new Set<string>();
  for (const doc of index.documents) for (const s of doc.symbols ?? []) if (s.kind === 37 || s.kind === 44) parameters.add(`${doc.relative_path}#${s.symbol}`);

  /** The names without an answer, by file: nothing says where a call of one goes. */
  const silent = new Map<string, { line: number; name: string }[]>();
  const silence = (file: string, line: number, name: string) => { (silent.get(file) ?? silent.set(file, []).get(file)).push({ line, name }); };
  // by the function's name, not the text's: `use f as g; g()` is a call of `f`
  for (const doc of index.documents) for (const o of doc.occurrences ?? []) if (o.symbol === NO_ANSWER) silence(doc.relative_path, o.range[0] + 1, defName(o.was));

  return {
    noAnswer, place, span, silence,
    /** Whether the reference is called: a `(` follows it, after type arguments if it has any, on its line or a later one. */
    called: (file: string, o: unknown) => { const r = rangeOf(o); return isCalled(code(file), r[0], r.at(-1)); },
    notCalled,
    /** The references that the subject's own path names: for `P::parse`, those right after `P::`. All of them when none is, null when the reference is no path. */
    ofPath: <T extends Ref>(refs: T[], text: string, ref: string | null | undefined): T[] | null => {
      const path = /([\p{L}\p{N}_]+)[^\p{L}\p{N}_]*::\s*[\p{L}\p{N}_]+$/u.exec(ref ?? '');
      if (!path) return null;
      const after = new RegExp(`(?<![\\p{L}\\p{N}_])${reLit(path[1])}[^\\p{L}\\p{N}_]*::\\s*$`, 'u');
      const named = refs.filter((r) => after.test(plainPath(text.slice(0, r.start))));
      return named.length ? named : refs;
    },
    /** Without the modules, fields, variables and parameters of the name, unless they are called (`depth: opts.depth()`, `log::log!()`): a call is none of them. All when nothing else is there. */
    callable: <T extends Ref>(file: string, line: number, refs: T[]): T[] => {
      const can = refs.filter((r) => scipKind(r.symbol) === 'method' || noAnswer(r) || notCalled(r) || calledAt(file, line, r));
      return can.length ? can : refs;
    },
    calledAt,
    /** Whether the variable whose name starts there is bound to a closure: `let f = |x| x`, also when the closure starts up to six lines below. A parameter never is. */
    bindsClosure: (symbol: string, file: string, line: number, column: number, name: string) => {
      if (parameters.has(symbol)) return false;
      const from = Buffer.byteLength(lineOf(file, line).slice(0, column) + name);
      const rest = [code(file)[line - 1]?.slice(from) ?? '', ...code(file).slice(line, line + 6)].join('\n').trimStart();
      let i = 0; // to the `=` behind the type, if it has one: not one of `Item = i32` in it, nor a `;` of `[i32; 2]`
      if (rest[0] === ':') for (let depth = 0; i < rest.length && !(depth === 0 && /[=;]/.test(rest[i])); i++) {
        if (/[([{<]/.test(rest[i])) depth++; else if (/[)\]}]/.test(rest[i]) || (rest[i] === '>' && rest[i - 1] !== '-')) depth--;
      }
      return /^=\s*(?:&\s*(?:mut\s+)?)?(?:async\s+)?(?:move\s+)?\|/.test(rest.slice(i));
    },
    /** Functions that one macro call made: they share one range, so a call in it has no known caller. */
    shared: (symbol: string) => shared.has(symbol),
    /** A trait's method without a body: its definition ends in `;`. */
    declared: (symbol: string) => declared.has(symbol),
    /** Whether the file writes the subject's node with `fn`: it is no closure, `const` or `static`. */
    isFunction: (e: Node) => {
      const fn = new RegExp(`\\bfn\\s+(?:r#)?${reLit(e.ssimple)}(?![\\p{L}\\p{N}_])`, 'u');
      for (let l = e.sstart; l <= e.send; l++) if (fn.test(lineOf(e.sfile, l))) return true;
      return false;
    },
    /** The column of the name of the subject's node on its first line, null if it is not there (`anonymous_3_20`): several definitions can stand on one line, and a node has no column. */
    columnOfName: (e: Node) => {
      const at = lineOf(e.sfile, e.sstart).search(new RegExp(`(?<![\\p{L}\\p{N}_])${reLit(e.ssimple)}(?![\\p{L}\\p{N}_])`, 'u'));
      return at < 0 ? null : at;
    },
    /** Whether a call by one of these names, on these lines, has no answer. */
    silentAt: (file: string, from: number, to: number, names: ReadonlySet<string>) => (silent.get(file) ?? []).some((x) => x.line >= from && x.line <= to && names.has(x.name)),
  };
}
