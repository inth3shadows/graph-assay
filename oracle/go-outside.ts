// The first directory outside the repository that a Go workspace would read (#122): a go.work `use`, or a
// local `replace` (`=> ./x`, `=> ../x`, `=> /x`) in go.work, the root go.mod or a used module's go.mod.
// oracle/run.sh downloads no modules on the host when there is one. It reads the files as text and runs no
// go command, so nothing (no toolchain a go.mod names) is fetched to answer.
//
// The reading is strict, not a copy of Go's parser: it accepts only the plain one-line forms below and
// counts any other line as outside, so a spelling go might read differently fails closed.
//   VERB ARGS             a directive (`use` and `replace` are read; other verbs are skipped)
//   VERB (   ...   )      a block; one argument list per line, `)` alone closes it; `VERB ()` is empty
//   use DIR               DIR one word
//   replace OLD [V] => NEW [V]      each a word, `=>` standing alone
// A "quoted" word of path characters without `//` is read as the bare word. A line with another quote, a backslash or a control character before any `//`, a `=>`, `(` or `)` anywhere
// else, a word that is not printable ASCII, or a use / replace word with a character outside
// [A-Za-z0-9._~+-/@:] is not plain. A path whose real path cannot be found for any reason but
// ENOENT (a link loop, no permission) is not proven inside and counts as outside.
//
//   node oracle/go-outside.ts <repo dir>     prints what it found (printable ASCII only), or nothing
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';

type Found = { dirs: string[]; odd?: string };
const WORD = /^[\x21-\x7e]+$/;
const plainWord = (w: string) => WORD.test(w) && !w.includes('=>') && !w.includes('(') && !w.includes(')');
// a use / replace word: the characters of module paths, versions and ordinary dir names only
const pathWord = (w: string) => /^[A-Za-z0-9._~+\-/@:]+$/.test(w);

/** The `use` dirs or local `replace` targets of one go.work / go.mod, or the first line it cannot read plainly. */
export function directives(text: string, verb: 'use' | 'replace', file: string): Found {
  const dirs: string[] = [];
  let block: string | undefined;
  const lines = text.split('\n');
  for (let n = 0; n < lines.length; n++) {
    const raw = lines[n].endsWith('\r') ? lines[n].slice(0, -1) : lines[n];
    const odd = { dirs, odd: `${file} line ${n + 1}` };
    // the comment is cut at the first `//` before any quote is read (a `//` inside quotes leaves a lone quote: odd),
    // then a "quoted" word of path characters means its text to go and is taken as the bare word
    const ci = raw.indexOf('//');
    const code = (ci < 0 ? raw : raw.slice(0, ci)).replace(/"([A-Za-z0-9._~+\-/@:]*)"/g, (m, t: string) => t || m);
    if (/["`\\]|[\x00-\x08\x0a-\x1f\x7f]/.test(code)) return odd;
    const w = code.trim().split(/[ \t]+/).filter(Boolean);
    if (!w.length) continue;
    if (block !== undefined) {
      if (w.length === 1 && w[0] === ')') { block = undefined; continue; }
      if (block !== verb) { if (!w.every((x) => plainWord(x) || (block === 'replace' && x === '=>'))) return odd; continue; }
      const d = entry(verb, w);
      if (d === null) return odd;
      if (d !== undefined) dirs.push(d);
      continue;
    }
    if (w.length === 2 && w[1] === '(' && plainWord(w[0])) { block = w[0]; continue; }
    if (w.length === 2 && w[1] === '()' && plainWord(w[0])) continue;
    if (w.length === 3 && w[1] === '(' && w[2] === ')' && plainWord(w[0])) continue;
    if (w[0] !== verb) {
      if (!plainWord(w[0]) || w.slice(1).some((x) => !plainWord(x) && !(w[0] === 'replace' && x === '=>'))) return odd;
      continue;
    }
    const d = entry(verb, w.slice(1));
    if (d === null) return odd;
    if (d !== undefined) dirs.push(d);
  }
  return block === undefined ? { dirs } : { dirs, odd: `${file} (a block not closed)` };
}

/** One argument list: the dir it names, undefined for a replace with a module (not a dir) target, null if not plain. */
function entry(verb: 'use' | 'replace', a: string[]): string | undefined | null {
  if (verb === 'use') return a.length === 1 && pathWord(a[0]) ? a[0] : null;
  const k = a.indexOf('=>');
  if (!(k === 1 || k === 2) || a.length < k + 2 || a.length > k + 3) return null;
  if (!a.every((x, i) => i === k || pathWord(x))) return null;
  // go takes a target without a version as a directory (`./x`, `/x`, and `C:x` on every OS) or rejects the file;
  // with a version it is a module, unless it looks like a directory (then go rejects it): a dir either way here
  const to = a[k + 1];
  const dir = a.length === k + 2 || to === '.' || to === '..' || /^(\.\.?\/|\/|[A-Za-z]:)/.test(to);
  return dir ? to : undefined;
}

const read = (f: string) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

export function goOutside(repo: string): string | undefined {
  const root = fs.realpathSync(repo);
  const seen = new Map<string, boolean>();
  const inside = (d: string, base: string) => {
    const p = path.resolve(base, d);
    let v = seen.get(p);
    if (v === undefined) {
      try {
        const r = fs.realpathSync(p);
        v = r === root || r.startsWith(`${root}/`);
      } catch (e) {
        v = (e as NodeJS.ErrnoException).code === 'ENOENT'; // missing: nothing to read; a loop or EACCES: not proven inside
      }
      seen.set(p, v);
    }
    return v;
  };
  const work = read(path.join(repo, 'go.work'));
  const uses = directives(work, 'use', 'go.work');
  if (uses.odd) return uses.odd;
  for (const u of uses.dirs) if (!inside(u, repo)) return u;
  const wr = directives(work, 'replace', 'go.work');
  if (wr.odd) return wr.odd;
  for (const d of wr.dirs) if (!inside(d, repo)) return d;
  for (const dir of new Set(['.', ...uses.dirs])) {
    const base = path.resolve(repo, dir);
    const r = directives(read(path.join(base, 'go.mod')), 'replace', path.join(dir, 'go.mod'));
    if (r.odd) return r.odd;
    for (const d of r.dirs) if (!inside(d, base)) return d;
  }
  return undefined;
}

if (isMain(import.meta.url)) {
  const d = goOutside(process.argv[2] ?? '.');
  if (d) console.log((d.length > 200 ? `${d.slice(0, 200)}...` : d).replace(/[^\x20-\x7e]/g, '?'));
}
