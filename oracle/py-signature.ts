// The parts of a Python `def` or `class` statement that run in the scope around it (SPEC §2, `py-signature-scope`): each
// parameter's default value, and a class's bases and keywords. Annotations and type parameters are no part: whether and
// when they run depends on the Python version. A lambda in a default is part of it, its body too: the scope around the
// body is the one around the `def`. tools/py-signature-check.ts compares this with Python's own parser.

/** A place in a file: 1-based line, 0-based column. */
type Place = [line: number, col: number];
export type Span = [from: Place, to: Place];

/** A Python file's lines with string literals and `#` comments blanked (line breaks kept), so a bracket in `"smile :)"`,
 * `# see f)` or a triple-quoted message spanning lines is not counted. */
export function blankPython(t: string): string[] {
  let out = ''; let i = 0;
  while (i < t.length) {
    const c = t[i];
    if (c === '#') { while (i < t.length && t[i] !== '\n') { out += ' '; i++; } continue; }
    if (c === '"' || c === "'") {
      const q = t.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      out += ' '.repeat(q.length); i += q.length;
      while (i < t.length && !t.startsWith(q, i)) {
        if (t[i] === '\\') { out += ' ' + (t[i + 1] === '\n' ? '\n' : ' '); i += 2; continue; }
        if (q.length === 1 && t[i] === '\n') break;
        out += t[i] === '\n' ? '\n' : ' '; i++;
      }
      if (t.startsWith(q, i)) { out += ' '.repeat(q.length); i += q.length; }
      continue;
    }
    out += c; i++;
  }
  return out.split('\n');
}

const WORD = /[\p{L}\p{M}\p{N}_]+/uy;

/** The spans of the statement whose name ends at `col` on `line`. `text(l)` is a line as `blankPython` gives it, and `last`
 * the last line to read. Null when the statement cannot be read: no `(` after a function's name, or no `)` that closes it. */
export function signatureSpans(text: (l: number) => string, last: number, line: number, col: number, isClass: boolean): Span[] | null {
  const spans: Span[] = [];
  let depth = 0; let open = false; let typeParams = 0; let lambdas = 0;
  let from: Place | null = null;
  const close = (to: Place) => { if (from) spans.push([from, to]); from = null; };
  for (let l = line; l <= last; l++) {
    const t = text(l);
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
