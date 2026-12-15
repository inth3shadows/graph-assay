// Labelling questions: one call site, a shuffled unattributed candidate list, and three fixed
// answers (outside the repo, local binding, cannot tell). Items are JSONL:
//   {id, lang, repo: <source dir>, site: {file, line, name}, candidates: [{file, line, kind, name}],
//    truth?: "<file>:<line>" | "outside" (X or Y counts) | "reject:<file>:<line>,..." (any answer but
//    those and cannot-tell), stratum?, meta?, form?}
// An item with a `form` asks about an unjudged edge (labels/UNJUDGED.md §4): a fourth fixed answer, "no such call", and a
// sentence by how the name shows at the site. Without one the prompt is the one labels/protocol.json pins.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { config } from '../lib/config.ts';
import { FIXTURE_INSTALL } from '../lib/fixture-install.ts';
import { walk } from '../oracle/sandboxed.ts';

export const FIXED = { W: 'other-in-repo', X: 'external', Y: 'local', Z: 'cannot-tell' };
/** The answer V of a question with a `form`: nothing in the statement calls the name. */
export const NO_CALL = 'no-call';
/** What such a question says about the name, by `form` (labels/sample-unjudged.ts FORMS). None says that there is a call. */
const ABSENT = ' It is not written on this line.';
const FORM_NOTES = new Map<string, string>([
  ['named', ''],
  ['constructor', `${ABSENT} If the statement runs a constructor, that is by making an object of a class (calling it, \`new\`, raising it) or by \`super(...)\`.`],
  ['unnamed', ''],
  ['implicit', `${ABSENT} If the statement calls it, that is through other syntax: an operator, reading an attribute, a statement such as \`with\` or \`for\`, calling an object, or a built-in function that stands for it (\`len(x)\` calls \`__len__\`).`],
  ['off-line', `${ABSENT} If the statement calls it, that is on a later line or through another name for it.`],
]);
const CONSTRUCTOR = /^(__init__|constructor|__new__)$/;
/** What such a question counts as a call, and what a listed class stands for (SPEC §1, §4; Go has no constructors). */
function rules(item): string {
  const { name } = item.site;
  const counts = 'Count a call that the statement on this line makes: on this line, on a later line of the statement, or in the body of a function passed as an argument in it (a callback). Where the statement has a block of its own (`if`, `for`, `with`, `def`, `class`), the lines of the block are not part of it. A call made inside another function that the statement runs does not count, and passing a function along without calling it is no call.';
  if (item.lang === 'go') return `${counts} In Go a conversion (\`T(x)\`) or a composite literal (\`T{}\`) is no call.`;
  const out = [counts];
  if (item.candidates.some((c) => c.kind === 'class')) out.push('A class in this list stands for its constructor.');
  if (CONSTRUCTOR.test(name)) out.push('If the class has no constructor of its own, the answer is the class it inherits one from.');
  else if (out.length > 1 && (item.form === 'named' || item.form === 'off-line')) out.push(`Where \`${name}\` is a class, the answer is that class, also if it inherits its constructor.`);
  return out.join(' ');
}
// Never shown to a labeller: subject outputs, answer keys, and agent instructions or tool configs.
const HIDE = new Set(['.git', '.codegraph', '.graph-assay', 'node_modules', FIXTURE_INSTALL, 'expect.json', 'case.json', 'snapshot.json', 'index.scip.json',
  'CLAUDE.md', 'AGENTS.md', '.mcp.json', '.claude', '.codex', '.agents', '.cursor',
  'AGENTS.override.md', 'CLAUDE.local.md', 'GEMINI.md', '.cursorrules', '.windsurfrules', 'copilot-instructions.md']);

const key = (c) => `${c.file}:${c.line}`;
const order = (id, cands) => [...cands].sort((a, b) => createHash('sha256').update(`${id}|${key(a)}`).digest('hex')
  .localeCompare(createHash('sha256').update(`${id}|${key(b)}`).digest('hex')));

/** Delete every link in the directory `root` that leads out of it, through other links too; returns their paths in it. */
function dropOutwardLinks(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) visit(p);
      else if (e.isSymbolicLink()) {
        let to: string;
        try { to = walk(p).real; } catch { continue; } // a loop leads nowhere, on the host and in the sandbox alike
        if (to !== root && !to.startsWith(`${root}/`)) out.push(p);
      }
    }
  };
  visit(root);
  // deleted last: a link through another outward link must still be seen to lead out
  for (const p of out) {
    // the copy keeps the source's modes, and a link in a read-only directory cannot be removed
    const dir = path.dirname(p); const { mode } = fs.statSync(dir);
    fs.chmodSync(dir, mode | 0o700); fs.rmSync(p); fs.chmodSync(dir, mode);
  }
  return out.map((p) => path.relative(root, p)).sort();
}

/** Remove a copy, read-only directories included. */
function removeTree(dir: string) {
  const open = (d: string) => { fs.chmodSync(d, 0o700); for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) open(path.join(d, e.name)); };
  open(dir); fs.rmSync(dir, { recursive: true, force: true });
}
/** A labeller's copy of the item's repo: cached per source dir and per HIDE set, with HIDE removed. Links are
 * copied as written (verbatimSymlinks), so a relative link inside the repository leads within the copy, as it does
 * on the host and in the labeller sandbox alike (#9). One that leads out of the copy (an absolute one always does) is left
 * out and named on stderr: it would lead to the host's files on the host, the ones HIDE removes included, and nowhere in the
 * sandbox (#129). The cache key names both rules, so an older copy is not reused. */
export function repoCopy(src) {
  const hide = createHash('sha256').update(`${[...HIDE].sort().join('\n')}\nlinks: verbatim, none outward`).digest('hex').slice(0, 8);
  const name = `${createHash('sha256').update(path.resolve(src)).digest('hex').slice(0, 12)}-${hide}`;
  const dst = path.join(config.oracleCache, '..', 'labels', 'repos', `${path.basename(src)}-${name}`);
  if (!fs.existsSync(dst)) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const tmp = fs.mkdtempSync(`${dst}.tmp-`); // its own, so neither a stopped run's leftover nor a parallel run is in the way
    try {
      // the real path: a source that is itself a link would be copied as that link, and the links dropped in the source
      const root = fs.realpathSync(src);
      fs.cpSync(root, tmp, { recursive: true, verbatimSymlinks: true, filter: (p) => p === root || !HIDE.has(path.basename(p)) });
      const dropped = dropOutwardLinks(fs.realpathSync(tmp));
      if (dropped.length) console.error(`${path.basename(src)}: ${dropped.length} links lead out of the repository and are left out of the labellers' copy: ${dropped.slice(0, 20).join(', ').replace(/[\x00-\x1f\x7f-\x9f]/g, '?')}${dropped.length > 20 ? ', ...' : ''}`); // a file name can hold terminal codes
      fs.renameSync(tmp, dst);
    } catch (e) {
      removeTree(tmp);
      if (!fs.existsSync(dst)) throw e; // a parallel run made it first
    }
  }
  return dst;
}

/** {prompt, letters: {A: "<file>:<line>", ..., X/Y/Z: fixed}} for one item. */
export function question(item, repoDir) {
  const lineText = (f, l) => { try { return fs.readFileSync(path.join(repoDir, f), 'utf8').split('\n')[l - 1]?.trim() ?? ''; } catch { return ''; } };
  // A..V for candidates: W..Z are the fixed answers. Item builders cap candidates at 22, or at 21 where V is fixed too.
  const unjudged = item.form !== undefined; const cap = unjudged ? 21 : 22;
  if (item.candidates.length > cap) throw new Error(`${item.id}: ${item.candidates.length} candidates, at most ${cap}`);
  const note = unjudged ? FORM_NOTES.get(item.form) : '';
  if (note === undefined) throw new Error(`${item.id}: no question is written for the form '${item.form}'`);
  const letters: Record<string, any> = {};
  const rows = order(item.id, item.candidates).map((c, i) => {
    const L = String.fromCharCode(65 + i);
    letters[L] = key(c);
    return `${L}) ${c.file}:${c.line}  ${lineText(c.file, c.line).slice(0, 140)}`;
  });
  if (unjudged) letters.V = NO_CALL;
  for (const [L, v] of Object.entries(FIXED)) letters[L] = v;
  const name = item.form === 'unnamed' ? item.site.name : `\`${item.site.name}\``; // a description, not a name
  const prompt = `You are labelling one call site in the repository in the current directory.

Call site: ${item.site.file}, line ${item.site.line}:
    ${lineText(item.site.file, item.site.line)}
${!unjudged ? `The called name is ${name}.` : item.form === 'unnamed' ? 'The function asked about has no name in the source: a candidate line is where one starts.' : `The name asked about is ${name}.${note}`}

${unjudged ? `Question: if the statement on this line calls ${name}, which definition does that call execute?` : `Question: when this line runs, which definition does the call to ${name} execute?`}
${unjudged ? `\n${rules(item)}\n` : ''}
${rows.join('\n')}
${unjudged ? 'V) No such call: nothing in the statement on this line calls it\n' : ''}W) A definition in this repository that is not listed above (put its file:line in evidence)
X) Something outside this repository (a builtin, the standard library, or an installed package)
Y) A local binding: a parameter, local variable, or closure inside the calling function${unjudged ? ', unless the only definition it can hold is listed above' : ''}
Z) Cannot tell from the code

Read whatever you need; follow imports. Answer with only one line of JSON:
{"choice": "<letter>", "evidence": "<file:line that decides it>", "confidence": "high|medium|low"}`;
  return { prompt, letters };
}

/** Parse a labeller's reply into {choice, answer, evidence, confidence} or null. */
export function parseAnswer(text, letters) {
  // the last `{"choice"...}` object that parses (an evidence string may itself hold braces)
  const t = text ?? '';
  let j = null;
  for (let at = t.lastIndexOf('{'); at >= 0 && !j; at = at > 0 ? t.lastIndexOf('{', at - 1) : -1) {
    if (!/^\{\s*"choice"/.test(t.slice(at))) continue;
    for (let end = t.indexOf('}', at); end >= 0; end = t.indexOf('}', end + 1)) {
      try { j = JSON.parse(t.slice(at, end + 1)); break; } catch { /* keep extending */ }
    }
  }
  if (!j) return null;
  try {
    // Exactly one letter: 'cannot-tell' or 'none' must not be read as C or N.
    const choice = String(j.choice ?? '').trim().toUpperCase();
    if (!/^[A-Z]$/.test(choice) || !letters[choice]) return null;
    return { choice, answer: letters[choice], evidence: j.evidence ?? null, confidence: j.confidence ?? null };
  } catch { return null; }
}

/** Is `answer` correct for `truth`? `outside` accepts external or local; `reject:` any answer but the listed ones. */
export const correct = (answer, truth) => {
  if (truth === 'outside') return answer === 'external' || answer === 'local';
  if (truth.startsWith('reject:')) return answer !== 'cannot-tell' && !truth.slice(7).split(',').includes(answer);
  return answer === truth;
};

// SPEC §4 overload set (Python): a `@overload` stub and its implementation are one target, so
// every answer naming a stub is read as the implementation it belongs to.
const sourceCache = new Map();
/** The item's repo checkout; a relative `repo` (committed snapshots, labels/data/) is under the oracle work dir. */
export const repoOf = (item) => path.resolve(config.work, item.repo);
const fileLines = (repo, f) => { const k = `${repo}|${f}`; if (!sourceCache.has(k)) { try { sourceCache.set(k, fs.readFileSync(path.join(repo, f), 'utf8').split('\n')); } catch { sourceCache.set(k, []); } } return sourceCache.get(k); };
export function unstub(item, ans) {
  const m = /^(.*):(\d+)$/.exec(ans ?? '');
  if (!m || item.lang !== 'python') return ans;
  if (item.stubs) return item.stubs[ans] ?? ans; // precomputed by labels/export.ts
  const lines = fileLines(repoOf(item), m[1]); let i = Number(m[2]) - 1;
  const isStub = (k) => { for (let j = k - 1; j >= 0 && /^\s*@/.test(lines[j]); j--) if (/^\s*@(?:[\w.]+\.)?overload\b/.test(lines[j])) return true; return false; };
  while (i >= 0 && /^\s*@/.test(lines[i])) i++; // a span may start at the decorator
  const name = /^\s*(?:async\s+)?def\s+(\w+)/.exec(lines[i] ?? '')?.[1];
  if (!name || !isStub(i)) return ans;
  for (let k = i + 1; k < lines.length; k++) {
    if (new RegExp(`^\\s*(?:async\\s+)?def\\s+${name}\\b`).test(lines[k]) && !isStub(k)) {
      let s = k; while (s > 0 && /^\s*@/.test(lines[s - 1])) s--; // report at the implementation's span start
      const impl = item.candidates.find((c) => c.file === m[1] && c.line >= s + 1 && c.line <= k + 1);
      return impl ? `${impl.file}:${impl.line}` : `${m[1]}:${k + 1}`;
    }
  }
  return ans;
}

