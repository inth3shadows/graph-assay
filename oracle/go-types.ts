// Go types read from a file's own source, lexed whole (comments, strings and raw strings skipped, never
// the subject's data), for the `skip-composite-literal` rule (SPEC §5): the type expressions of
// composite literals, the spans of signatures, and the declarations of named types.
import type { braces } from './braces.ts';

type Span = [from: number, to: number];
const WORD = /[\p{L}_][\p{L}\p{N}_]*/uy;
const KEYWORDS = new Set(('break case chan const continue default defer else fallthrough for func go goto if import interface map package range '
  + 'return select struct switch type var').split(' '));

export function goTypes(fileText: (file: string) => string, lex: ReturnType<typeof braces>) {
  const { skipLex, skipBlock, skipGroup, lineStarts } = lex;
  const word = (t: string, i: number) => { WORD.lastIndex = i; return WORD.exec(t)?.[0] ?? ''; };
  // Past blanks and block comments; past line breaks and line comments too, where `lines` (inside a group).
  const blank = (t: string, i: number, lines = false) => {
    for (;;) {
      if (t[i] === ' ' || t[i] === '\t' || t[i] === '\r' || (lines && t[i] === '\n')) i++;
      else if (t[i] === '/' && (t[i + 1] === '*' || (lines && t[i + 1] === '/'))) i = skipLex(t, i, 'x');
      else return i;
    }
  };
  // `[T, map[K]V]`: t[i] is `[`. The index after its `]` when it holds only types, or -1.
  const typeArgs = (t: string, i: number, holes: Span[]): number => {
    i = blank(t, i + 1, true);
    for (;;) {
      i = typeAt(t, i, holes); if (i < 0) return -1;
      i = blank(t, i, true);
      if (t[i] === ',') { i = blank(t, i + 1, true); if (t[i] !== ']') continue; }
      return t[i] === ']' ? i + 1 : -1;
    }
  };
  // The index just after the type that starts at t[i], or -1 when none does. A line break ends a type
  // (Go inserts a semicolon there), except inside its groups. `holes` collects the array lengths: an
  // expression, whose types are not the type's own.
  const typeAt = (t: string, i: number, holes: Span[]): number => {
    if (t[i] === '*') return typeAt(t, blank(t, i + 1), holes);
    if (t[i] === '(') {
      const k = typeAt(t, blank(t, i + 1, true), holes);
      if (k < 0) return -1;
      const end = blank(t, k, true);
      return t[end] === ')' ? end + 1 : -1;
    }
    if (t[i] === '[') {
      const k = skipGroup(t, i); if (k < 0) return -1;
      const end = typeAt(t, blank(t, k), holes);
      if (end >= 0) holes.push([i, k]);
      return end;
    }
    if (t.startsWith('<-', i)) {
      const k = blank(t, i + 2);
      return word(t, k) === 'chan' ? typeAt(t, blank(t, k + 4), holes) : -1;
    }
    const w = word(t, i);
    if (!w) return -1;
    const after = i + w.length;
    if (w === 'map') {
      const k = blank(t, after); if (t[k] !== '[') return -1;
      const key = typeAt(t, blank(t, k + 1, true), holes); if (key < 0) return -1;
      const close = blank(t, key, true);
      return t[close] === ']' ? typeAt(t, blank(t, close + 1), holes) : -1;
    }
    if (w === 'chan') {
      let k = blank(t, after);
      if (t.startsWith('<-', k)) k = blank(t, k + 2);
      return typeAt(t, k, holes);
    }
    if (w === 'func') {
      const k = blank(t, after);
      return t[k] === '(' ? result(t, skipGroup(t, k), holes) : -1;
    }
    if (w === 'struct' || w === 'interface') {
      const k = blank(t, after);
      return t[k] === '{' ? skipBlock(t, k) : -1;
    }
    if (KEYWORDS.has(w)) return -1;
    let k = after;
    if (t[k] === '.') { const sel = word(t, k + 1); if (!sel) return -1; k += 1 + sel.length; }
    if (t[k] === '[') { const args = typeArgs(t, k, holes); if (args >= 0) k = args; }
    return k;
  };
  // From just after a parameter list: the index after the result list or type, if there is one.
  const result = (t: string, i: number, holes: Span[]): number => {
    if (i < 0) return -1;
    const k = blank(t, i);
    if (t[k] === '(') return skipGroup(t, k);
    const end = typeAt(t, k, holes);
    return end < 0 ? i : end;
  };
  // From just after a `func`: the offset of its body's `{`, or -1 when it has none (a func type in a
  // parameter, a field, `var f func() T = g`, a type declaration).
  const bodyOpen = (t: string, i: number): number => {
    i = blank(t, i);
    const name = word(t, i);
    if (name) i = blank(t, i + name.length); // func f(…)
    else if (t[i] === '(') {
      // a method's receiver: `(r R) name(`; otherwise a func literal's parameters
      const recv = skipGroup(t, i); if (recv < 0) return -1;
      const k = blank(t, recv); const m = word(t, k);
      if (m && !KEYWORDS.has(m)) {
        const p = blank(t, k + m.length);
        const tp = t[p] === '[' ? skipGroup(t, p) : p;
        if (tp >= 0 && t[blank(t, tp)] === '(') i = p;
      }
    }
    if (t[i] === '[') { i = skipGroup(t, i); if (i < 0) return -1; i = blank(t, i); }
    if (t[i] !== '(') return -1;
    const end = result(t, skipGroup(t, i), []); if (end < 0) return -1;
    const open = blank(t, end);
    return t[open] === '{' ? open : -1;
  };

  interface Scan { literals: { span: Span; holes: Span[] }[]; signatures: Span[]; types: Set<string> }
  const scans = new Map<string, Scan>();
  const scan = (file: string): Scan => {
    const known = scans.get(file);
    if (known) return known;
    const out: Scan = { literals: [], signatures: [], types: new Set() };
    scans.set(file, out);
    const t = fileText(file);
    let line = 1; let counted = 0;
    // The line of an offset; offsets only grow (a group's members come before the walk resumes at it).
    const lineOf = (off: number) => { const a = lineStarts(file); if (off < counted) line = 1; counted = off; while (line < a.length && a[line] <= off) line++; return line; };
    const declare = (i: number) => { const w = word(t, i); if (w && !KEYWORDS.has(w)) out.types.add(`${lineOf(i)}:${w}`); };
    // `type X …`, or the members of `type ( … )`: a name that starts a line at the group's own level.
    const typeDecl = (i: number) => {
      i = blank(t, i);
      if (t[i] !== '(') { declare(i); return; }
      const end = skipGroup(t, i);
      let first = true;
      for (let j = i + 1; j < end - 1;) {
        if (first) { j = blank(t, j, true); if (j >= end - 1) break; declare(j); first = false; }
        const k = skipLex(t, j, 'x'); if (k !== j) { j = k; continue; }
        const next = t[j] === '(' || t[j] === '[' ? skipGroup(t, j) : t[j] === '{' ? skipBlock(t, j) : j + 1;
        if (next < 0) return;
        if (t[j] === '\n' || t[j] === ';') first = true;
        j = next;
      }
    };
    let prev = '\n'; let prevWord = ''; let inLiteral = -1;
    for (let j = 0; j < t.length;) {
      const k = skipLex(t, j, 'x');
      if (k !== j) { if (t[j] !== '/') { prev = 'x'; prevWord = ''; } j = k; continue; }
      const w = word(t, j);
      // A literal's type, read from its first token: not from the middle of a name's selector, nor from
      // an index (`x[i]`, `f()[i]`), whose `[` follows an operand.
      const operand = prev === 'w' ? !KEYWORDS.has(prevWord) : prev === ')' || prev === ']' || prev === '}' || prev === 'x';
      if (j >= inLiteral && (w ? t[j - 1] !== '.' : t[j] === '[' && !operand) && w !== 'func' && w !== 'interface' && w !== 'chan') {
        const holes: Span[] = [];
        const end = typeAt(t, j, holes);
        if (end >= 0 && t[blank(t, end)] === '{') { out.literals.push({ span: [j, end], holes }); inLiteral = end; }
      }
      if (w) {
        // A `func` right after `[`, `]`, `*`, `.` (`...func`), `chan` or `chan<-` is a func type inside another type.
        if (w === 'func' && !['[', ']', '*', '.'].includes(prev) && prevWord !== 'chan') {
          const open = bodyOpen(t, j + 4);
          if (open >= 0) out.signatures.push([j, open]);
        }
        if (w === 'type') typeDecl(j + 4);
        prev = 'w'; prevWord = w; j += w.length; continue;
      }
      // A line break ends a type: Go inserts a semicolon after `]`, so `x[0]\nfunc f() T {` is a declaration.
      if (t[j] === '\n') { prev = '\n'; prevWord = ''; }
      else if (prevWord === 'chan' && t.startsWith('<-', j)) { prev = '-'; j += 2; continue; }
      else if (!/\s/.test(t[j])) { prev = t[j]; prevWord = ''; }
      j++;
    }
    return out;
  };
  const offset = (file: string, line: number, col: number) => lineStarts(file)[line - 1] + col;
  const within = (off: number) => ([a, b]: Span) => a <= off && off < b;
  return {
    /** Whether the position is inside the type expression of a composite literal (`[]struct{ a T }{…}`). */
    inLiteralType: (file: string, line: number, col: number) => {
      const here = within(offset(file, line, col));
      return scan(file).literals.some((l) => here(l.span) && !l.holes.some(here));
    },
    /** Whether the position is between a declaration's or func literal's `func` and its body's `{`. */
    inSignature: (file: string, line: number, col: number) => scan(file).signatures.some(within(offset(file, line, col))),
    /** The column just after the type arguments (`[int]`) that start at or after `col` and end on the line, or null when none do. */
    pastTypeArgs: (file: string, line: number, col: number) => {
      const t = fileText(file); const from = blank(t, offset(file, line, col));
      const end = t[from] === '[' ? typeArgs(t, from, []) : -1;
      return end < 0 || t.slice(from, end).includes('\n') ? null : end - offset(file, line, 0);
    },
    /** Whether `name` is declared as a type on the line, alone or in a `type ( … )` group. */
    declaresType: (file: string, line: number, name: string) => scan(file).types.has(`${line}:${name}`),
  };
}
