// The first directory outside the repository that a Go workspace would read (#122): a go.work `use`, or a
// local `replace` (`=> ./x`, `=> ../x`, `=> /x`) in go.work, the root go.mod or a used module's go.mod.
// oracle/run.sh downloads no modules on the host when there is one. It reads the files as text and runs no
// go command, so nothing (no toolchain a go.mod names) is fetched to answer. A use dir that resolves outside
// counts itself; its go.mod is not read.
//
// The files are split into tokens as Go's own lexer does: a quoted string ("...", `...`) is one token, and
// `//` starts a comment only outside one. A quoted path with an escape (`\x2f`) is not decoded: it counts as
// outside, so a spelling this reader might take differently from go fails closed. Linear in the file size.
//
//   node oracle/go-outside.ts <repo dir>     prints that directory, or nothing
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';

/** One line's tokens: quoted strings whole, `(`, `)` and `=>` apart, a `//` comment dropped. */
export function tokens(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '/' && line[i + 1] === '/') break;
    if (c === '(' || c === ')') { out.push(c); i++; continue; }
    if (c === '=' && line[i + 1] === '>') { out.push('=>'); i += 2; continue; }
    if (c === '"' || c === '`') {
      let j = i + 1;
      while (j < line.length && line[j] !== c) j += c === '"' && line[j] === '\\' ? 2 : 1;
      out.push(line.slice(i, j + 1)); // an unterminated string keeps its open quote: unquote() fails it closed
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < line.length && !' \t\r()"`'.includes(line[j]) && !(line[j] === '=' && line[j + 1] === '>') && !(line[j] === '/' && line[j + 1] === '/')) j++;
    out.push(line.slice(i, j));
    i = j;
  }
  return out;
}

/** Each argument list of `verb x ...` and of every line of a `verb ( ... )` block. */
function directives(text: string, verb: string): string[][] {
  const out: string[][] = [];
  let block = false;
  for (const line of text.split('\n')) {
    const t = tokens(line);
    if (block) { if (t[0] === ')') block = false; else if (t.length) out.push(t); continue; }
    if (t[0] !== verb) continue;
    if (t[1] === '(') block = true; else if (t.length > 1) out.push(t.slice(1));
  }
  return out;
}

const ESCAPED: unique symbol = Symbol('escaped');
type Dir = string | typeof ESCAPED;
/** A token's text: quotes taken off; a "..." with an escape, or an unterminated string, is ESCAPED. */
function unquote(t: string): Dir {
  if (t.startsWith('`')) return t.length > 1 && t.endsWith('`') ? t.slice(1, -1) : ESCAPED;
  if (t.startsWith('"')) return t.length > 1 && t.endsWith('"') && !t.includes('\\') ? t.slice(1, -1) : ESCAPED;
  return t;
}
const local = (p: string) => p === '.' || p === '..' || p.startsWith('./') || p.startsWith('../') || p.startsWith('/');
const replaced = (text: string): Dir[] => directives(text, 'replace').flatMap((a): Dir[] => {
  const k = a.indexOf('=>');
  if (k < 0 || k + 1 >= a.length) return [];
  const to = unquote(a[k + 1]);
  return to === ESCAPED || local(to) ? [to] : [];
});
const read = (f: string) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

export function goOutside(repo: string): string | undefined {
  const root = fs.realpathSync(repo);
  const inside = (d: Dir, base: string) => {
    if (d === ESCAPED) return false;
    try {
      const r = fs.realpathSync(path.resolve(base, d));
      return r === root || r.startsWith(`${root}/`);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT'; // missing: nothing to read; a loop or EACCES: not proven inside
    }
  };
  const show = (d: Dir) => (d === ESCAPED ? '(a quoted path with an escape)' : d);
  const work = read(path.join(repo, 'go.work'));
  const uses = directives(work, 'use').map((a) => unquote(a[0]));
  for (const u of uses) if (!inside(u, repo)) return show(u);
  for (const d of replaced(work)) if (!inside(d, repo)) return show(d);
  for (const dir of ['.', ...(uses as string[])]) {
    const base = path.resolve(repo, dir);
    for (const d of replaced(read(path.join(base, 'go.mod')))) if (!inside(d, base)) return show(d);
  }
  return undefined;
}

if (isMain(import.meta.url)) {
  const d = goOutside(process.argv[2] ?? '.');
  if (d) console.log(d);
}
