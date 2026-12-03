// The first directory outside the repository that a Go workspace would read (#122): a go.work `use`, or a
// local `replace` (`=> ./x`, `=> ../x`, `=> /x`) in go.work, the root go.mod or a used module's go.mod.
// oracle/run.sh downloads no modules on the host when there is one. It reads the files as text and runs no
// go command, so nothing (no toolchain a go.mod names) is fetched to answer. A use dir that resolves outside
// counts itself; its go.mod is not read.
//
//   node oracle/go-outside.ts <repo dir>     prints that directory, or nothing
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';

/** Directive arguments in a go.mod / go.work: `use x` and each line of a `use ( ... )` block, likewise `replace`. */
function directives(text: string, verb: string): string[] {
  const out: string[] = [];
  let block = false;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (block) { if (line === ')') block = false; else if (line) out.push(line); continue; }
    const m = new RegExp(`^${verb}\\s*(\\(?)\\s*(.*)$`).exec(line);
    if (!m) continue;
    if (m[1] === '(') block = true; else if (m[2]) out.push(m[2]);
  }
  return out;
}
const unquote = (s: string) => s.replace(/^"(.*)"$/, '$1').replace(/^`(.*)`$/, '$1');
const local = (p: string) => p === '.' || p === '..' || p.startsWith('./') || p.startsWith('../') || p.startsWith('/');
const replaced = (text: string) => directives(text, 'replace').flatMap((r) => {
  const to = r.split('=>')[1]?.trim().split(/\s+/)[0];
  return to && local(unquote(to)) ? [unquote(to)] : [];
});
const read = (f: string) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

export function goOutside(repo: string): string | undefined {
  const root = fs.realpathSync(repo);
  const inside = (d: string, base: string) => {
    let r: string;
    try { r = fs.realpathSync(path.resolve(base, d)); } catch { return true; } // missing: nothing to read
    return r === root || r.startsWith(`${root}/`);
  };
  const work = read(path.join(repo, 'go.work'));
  const uses = directives(work, 'use').map(unquote);
  for (const u of uses) if (!inside(u, repo)) return u;
  for (const d of replaced(work)) if (!inside(d, repo)) return d;
  for (const dir of ['.', ...uses]) {
    const base = path.resolve(repo, dir);
    for (const d of replaced(read(path.join(base, 'go.mod')))) if (!inside(d, base)) return d;
  }
  return undefined;
}

if (isMain(import.meta.url)) {
  const d = goOutside(process.argv[2] ?? '.');
  if (d) console.log(d);
}
