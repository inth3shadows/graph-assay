// Which paths of a drawn repository are vendored or generated, so not the project's own code (SPEC §1, §7; #108). A corpus
// chosen by hand lists them in its file; a drawn one gets them from these patterns, so nobody decides about one repository.
// They match nothing in the Python and Go rows of corpora v1 to v4, whose files were checked by eye.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SAFE_GIT } from './sandbox.ts';
import { SOURCES } from '../oracle/sources.ts';

/** Directory names that hold other projects' code, as a whole path segment. */
const VENDORED = new Set(['vendor', 'vendored', '_vendor', 'third_party', 'third-party', 'thirdparty', 'node_modules', 'site-packages', 'Godeps']);
/** The line Go defines for generated files (https://go.dev/s/generatedcode). */
const GO_LINE = /^\/\/ Code generated .* DO NOT EDIT\.$/;
/** Python has no such rule: `@generated`, or a header that says both that the file was generated and that nobody should edit it.
 * "The generated file" is not enough: a generator's own header says that. */
const PY_MARK = /(?:^|\s)@generated\b/;
const GENERATED = /auto(?:matically)?[-_ ]?generated\b|\bgenerated (?:by|from|with|using)\b|\b(?:is|was|been|code) generated\b|^[#\s"']*generated\b/im;
const NO_EDIT = /\b(?:do not|don['’]?t) (?:manually |hand[- ]?)?(?:edit|modify|change)\b/i;
const HEAD = 64 * 1024;

/** Whether a source file's text says, above its first line of code, that it was generated. For Python that is its comments and
 * its docstring. */
export function isGenerated(text: string, language: 'python' | 'go'): boolean {
  const body = text.replace(/^\uFEFF/, '');
  return language === 'go' ? goGenerated(body) : pythonGenerated(body);
}
function goGenerated(text: string): boolean {
  let block = false;
  for (const line of text.split(/\r?\n/)) {
    let rest = line;
    for (;;) {
      if (block) { const end = rest.indexOf('*/'); if (end < 0) { rest = ''; break; } rest = rest.slice(end + 2); block = false; }
      if (!rest.trim().startsWith('/*')) break;
      rest = rest.slice(rest.indexOf('/*') + 2); block = true;
    }
    if (rest === line && GO_LINE.test(line)) return true;
    if (rest.trim() && !rest.trim().startsWith('//')) return false;
  }
  return false;
}
function pythonGenerated(text: string): boolean {
  const said: string[] = []; let rest = text;
  const comments = () => { for (let m; (m = /^\s*#([^\n]*)(?:\n|$)/.exec(rest)); rest = rest.slice(m[0].length)) said.push(`#${m[1]}`); };
  comments();
  const doc = /^\s*[rRuU]?("""|''')([\s\S]*?)(?:\1|$(?![\s\S]))/.exec(rest);
  if (doc) { said.push(doc[2]); rest = rest.slice(doc[0].length); comments(); }
  const header = said.join('\n');
  return PY_MARK.test(header) || (GENERATED.test(header) && NO_EDIT.test(header));
}

/** The vendored directories and generated files among a checkout's tracked source files, as a corpus file's `exclude`
 * column takes them. Throws when that column cannot hold one: it separates paths by commas and columns by spaces. */
export function excludedPaths(repo: string, language: 'python' | 'go'): string[] {
  const r = spawnSync('git', [...SAFE_GIT, 'ls-files', '-z'], { cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files in ${repo}: ${r.error?.message ?? r.stderr.trim()}`);
  const out = new Set<string>();
  for (const file of r.stdout.split('\0').filter((f) => SOURCES[language].test(f))) {
    const dirs = file.split('/').slice(0, -1); const i = dirs.findIndex((d) => VENDORED.has(d));
    if (i >= 0) { out.add(dirs.slice(0, i + 1).join('/')); continue; }
    const at = path.join(repo, file);
    if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isFile()) continue; // a link is not read through
    if (isGenerated(head(at), language)) out.add(file);
  }
  const list = [...out].sort();
  const bad = list.find((p) => /[\s,]/.test(p) || p === '-');
  if (bad !== undefined) throw new Error(`the corpus format cannot hold the path ${JSON.stringify(bad)}`);
  return list;
}

function head(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { const b = Buffer.alloc(HEAD); return b.subarray(0, fs.readSync(fd, b, 0, HEAD, 0)).toString('utf8'); } finally { fs.closeSync(fd); }
}
