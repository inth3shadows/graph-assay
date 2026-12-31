// What is a call, a caller and a declaration in Rust (SPEC §1, §2, §4, #368), asked by the three tracks through `ctx.rust`,
// which is null for every other language. The index has been read by then (rust-index.ts): a reference is certain or NO_ANSWER.
import { codeOf, isCalled, NO_ANSWER } from './rust-index.ts';
import { rangeOf, reLit, scipKind } from './symbols.ts';

type Ref = { start: number; end: number; symbol: string };
type Node = { sfile: string; sstart: number; send: number; ssimple: string };

export function rustRules({ index, fileText, lineOf, range16, refsAt }: {
  index: any; fileText: (file: string) => string; lineOf: (file: string, line: number) => string;
  range16: (file: string, o: unknown) => number[]; refsAt: Map<string, Ref[]>;
}) {
  const codes = new Map<string, string[]>();
  /** A file's code by line, one character per byte, as the index counts its columns. */
  const code = (file: string) => codes.get(file) ?? codes.set(file, codeOf(Buffer.from(fileText(file), 'utf8')).split('\n')).get(file);
  const noAnswer = (r: Ref) => r.symbol.endsWith(`#${NO_ANSWER}`);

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
      if (code(doc.relative_path)[e.length === 4 ? e[2] : e[0]]?.[e.at(-1) - 1] === ';') declared.add(o.symbol);
    }
    for (const symbols of byRange.values()) if (symbols.length > 1) for (const s of symbols) shared.add(s);
  }

  /** The names without an answer, by file: nothing says where a call of one goes. */
  const silent = new Map<string, { line: number; name: string }[]>();
  const silence = (file: string, line: number, name: string) => { (silent.get(file) ?? silent.set(file, []).get(file)).push({ line, name }); };
  for (const [at, refs] of refsAt) {
    const i = at.lastIndexOf(':'); const file = at.slice(0, i); const line = Number(at.slice(i + 1));
    for (const r of refs) if (noAnswer(r)) silence(file, line, lineOf(file, line).slice(r.start, r.end));
  }

  return {
    noAnswer, place, span, silence,
    /** Whether the reference is called: a `(` follows it, after type arguments if it has any, on its line or a later one. */
    called: (file: string, o: unknown) => { const r = rangeOf(o); return isCalled(code(file), r[0], r.at(-1)); },
    /** `Some(x)`, `Point { x }`, `m!(..)`: the name of a type, a variant or a macro, which is no call. */
    notCalled: (r: Ref) => scipKind(r.symbol) === 'type' || r.symbol.endsWith('!'),
    /** The references that the subject's own path names: for `P::parse`, those right after `P::`. All of them when none is, or there is no path. */
    ofPath: <T extends Ref>(refs: T[], text: string, ref: string | null | undefined): T[] | null => {
      const before = /([\p{L}\p{N}_]+)\s*::\s*[\p{L}\p{N}_]+$/u.exec(ref ?? '')?.[1];
      if (!before) return null;
      const after = new RegExp(`(?<![\\p{L}\\p{N}_])${reLit(before)}\\s*(?:::\\s*<[^()]*>)?\\s*::\\s*(?:r#)?$`, 'u');
      const named = refs.filter((r) => after.test(text.slice(0, r.start)));
      return named.length ? named : refs;
    },
    /** Without the fields, variables and parameters of the name, unless they are called (`depth: opts.depth()`): a call is none of them. All when nothing else is there. */
    callable: <T extends Ref>(file: string, line: number, refs: T[]): T[] => {
      const text = lineOf(file, line);
      const can = refs.filter((r) => scipKind(r.symbol) === 'method' || noAnswer(r) || isCalled(code(file), line - 1, Buffer.byteLength(text.slice(0, r.end))));
      return can.length ? can : refs;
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
    /** The column of the name of the subject's node on its first line, null if it is not there: several definitions can stand on one line, and a node has no column. */
    columnOfName: (e: Node): number | null => {
      const at = lineOf(e.sfile, e.sstart).search(new RegExp(`(?<![\\p{L}\\p{N}_])${reLit(e.ssimple)}(?![\\p{L}\\p{N}_])`, 'u'));
      return at < 0 ? null : at;
    },
    /** Whether a call by one of these names, on these lines, has no answer. */
    silentAt: (file: string, from: number, to: number, names: ReadonlySet<string>) => (silent.get(file) ?? []).some((x) => x.line >= from && x.line <= to && names.has(x.name)),
  };
}
