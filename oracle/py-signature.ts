// The parts of a Python `def` or `class` statement that run in the scope around it (SPEC §2, `py-signature-scope`): each
// parameter's default value, and a class's bases and keywords. Annotations and type parameters are no part: whether and
// when they run depends on the Python version. A lambda in a default is part of it, its body too: the scope around the
// body is the one around the `def`. tools/py-signature-check.ts compares this with Python's own parser.

/** A place in a file: 1-based line, 0-based column. */
type Place = [line: number, col: number];
export type Span = [from: Place, to: Place];

/** A Python file's lines with string literals and comments blanked, for `signatureSpans`. Strings end where Python 3.12 and
 * later end them. Code that only 3.11 and earlier accept can be misread: there `{{` in a format spec always opens a field.
 * (`pyLine` in context.ts, which other rules read, ends an f-string at the first quote like its own, also inside a field, and
 * a string at a CRLF line end that continues it.) */
export function pythonCode(t: string): string[] {
  let out = ''; let i = 0;
  while (i < t.length) {
    const quote = t[i] === '"' || t[i] === "'";
    if (!quote && t[i] !== '#') { out += t[i++]; continue; }
    const end = quote ? stringEnd(t, i) : lineEnd(t, i);
    out += t.slice(i, end).replace(/[^\n]/g, ' '); i = end;
  }
  return out.split('\n');
}

const lineEnd = (t: string, i: number) => { const e = t.indexOf('\n', i); return e < 0 ? t.length : e; };

/** The index after the string literal whose opening quote is at `i`; the end of the text when nothing closes it. */
export function stringEnd(t: string, i: number, depth = 0): number {
  const quote = t.startsWith(t[i].repeat(3), i) ? t[i].repeat(3) : t[i];
  const prefix = /(?<![a-z])(?:[ft]r?|r[ft])$/i.exec(t.slice(Math.max(0, i - 3), i))?.[0]; // f"", rt""; not the keyword in `if""`
  return literalEnd(t, i + quote.length, { quote, fields: !!prefix, raw: prefix?.length === 2, depth }, false);
}

interface Literal { quote: string; fields: boolean; raw: boolean; depth: number }
/** Fields inside fields. Python allows 200 brackets inside one another, and a field is one. */
const DEEPEST = 200;

/** The end of a string's literal text from `i`: after its closing quote, or where a format spec (`spec`) ends: at its `}`, or in
 * a one-line string at a line end (Python 3.12 only). In a spec `{{` opens a field, until a field in that spec has closed. */
function literalEnd(t: string, i: number, s: Literal, spec: boolean): number {
  let escapes = !spec;
  while (i < t.length) {
    const c = t[i];
    if (spec && c === '}') return i;
    if (t.startsWith(s.quote, i)) return i + s.quote.length;
    if (c === '\n' && s.quote.length === 1) return spec ? i : t.length; // outside a spec no Python: nothing after it can be read
    if (s.fields && c === '{' && escapes && t[i + 1] === '{') i += 2;
    else if (s.fields && c === '{') { i = s.depth < DEEPEST ? fieldEnd(t, i + 1, { ...s, depth: s.depth + 1 }) : t.length; escapes = true; }
    else if (c !== '\\') i++;
    else if (s.fields && !s.raw && t.startsWith('N{', i + 1)) i = (t.indexOf('}', i) + 1) || t.length; // \N{NAME} is no field
    else if (s.fields && /[{}]/.test(t[i + 1] ?? '')) i++; // a backslash does not escape a brace
    else i += t.startsWith('\r\n', i + 1) ? 3 : 2;
  }
  return t.length;
}

/** The index after the `}` of the replacement field whose code starts at `i`. */
function fieldEnd(t: string, i: number, s: Literal): number {
  for (let depth = 0; i < t.length;) {
    const c = t[i];
    if (c === '"' || c === "'") { i = stringEnd(t, i, s.depth); continue; }
    if (c === '#') { i = lineEnd(t, i); continue; }
    if (!depth && c === ':') { i = literalEnd(t, i + 1, s, true); continue; }
    i++;
    if ('([{'.includes(c)) depth++;
    else if (c === '}' && !depth) return i;
    else if (')]}'.includes(c)) depth--;
  }
  return t.length;
}

const WORD = /\p{XID_Continue}+/uy;

/** The spans of the statement whose name ends at `col` on `line`, in lines as `pythonCode` gives them; `last` is the last line
 * to read. Null when the statement cannot be read: no `(` after a function's name, or no `)` that closes it.
 * Only code that Python 3.12 and later cannot parse gives null; other such code can give wrong spans. */
export function signatureSpans(lines: string[], last: number, line: number, col: number, isClass: boolean): Span[] | null {
  const spans: Span[] = [];
  let depth = 0; let open = false; let typeParams = 0; let lambdas = 0;
  let from: Place | null = null;
  const close = (to: Place) => { if (from) spans.push([from, to]); from = null; };
  for (let l = line; l <= last; l++) {
    const t = lines[l - 1] ?? '';
    for (let i = l === line ? col : 0; i < t.length; i++) {
      const c = t[i];
      if (!open) {
        if (c === '[') typeParams++; else if (c === ']') typeParams--;
        else if (typeParams) continue;
        else if (c === '(') { open = true; if (isClass) from = [l, i + 1]; }
        else if (!/[\s\\]/.test(c)) return isClass ? [] : null; // `class X:` has no bases
        continue;
      }
      if ('([{'.includes(c)) { depth++; continue; }
      if (')]}'.includes(c)) { if (depth-- === 0) { close([l, i]); return spans; } continue; }
      if (depth || isClass) continue;
      WORD.lastIndex = i; const word = WORD.exec(t)?.[0];
      if (word) { if (word === 'lambda') lambdas++; i += word.length - 1; }
      else if (c === ':' && lambdas) lambdas--;
      else if (c === ',' && !lambdas) close([l, i]);
      else if (c === '=' && !lambdas && t[i + 1] !== '=' && !/[=!<>]/.test(t[i - 1] ?? '')) from = [l, i + 1];
    }
  }
  return null;
}

/** Whether a place lies in one of the spans. */
export const inSpans = (spans: Span[], [l, c]: Place) => spans.some(([[l0, c0], [l1, c1]]) => (l > l0 || (l === l0 && c >= c0)) && (l < l1 || (l === l1 && c < c1)));
