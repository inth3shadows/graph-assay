#!/usr/bin/env node
// Which functions, methods and types does a tool lack that universal-ctags finds? For languages with no compiler oracle (#142).
//
// Usage: node benchmarks/definitions.ts --tags <file> --language <L> --subject <name> <dir> [--json out.json]
//
// <file> is the output of universal-ctags 6 or later, run by hand in <dir> (for a directory of one language):
//   ctags --options=NONE --output-format=json --extras=+p --fields=+neKlS --sort=no --languages=<L> --language-force=<L> -R -f - .
//
// A diagnostic, in one direction: ctags misses definitions and mislabels some newer syntax, so a row is a candidate that a
// person checks before writing a fixture, and what only the tool has is counted, never called wrong. No table reads it and
// SPEC does not define it. The reference comes from ctags alone, never from what the tool indexed. The rules:
//   reference  the ctags kinds in KINDS, callable or type. Dropped and counted: names that stay anonymous, lambdas, a Ruby
//              class or module in lower case (a variable assigned `Class.new`), an all-capitals C or C++ function with no return
//              type (a macro call)
//   match      same file and name, callable with callable and type with type, and the node's span holds the definition's
//              line. One node for one definition, the nearest start first
//   groups     a definition is in exactly one: found; held differently (a node left over starts on its line, with another
//              name or class); lacking; in a file the tool did not index as this language
// Exit 2 when the input cannot be trusted whole, 1 when the index fails, else 0, whatever is lacking.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';
import { adapterHash } from '../lib/provenance.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import { buildFor, subject } from '../lib/subjects/index.ts';

type Ref = { file: string; line: number; kind: string; name: string; callable: boolean };
type Dropped = Record<'anonymous' | 'lambda' | 'lowerCaseClass' | 'allCapitals', number>;
type Reference = { version: string; refs: Ref[]; dropped: Dropped; unused: Record<string, number>; otherLanguages: number; notExercised: string[] };
type Tag = { _type: string; name: string; path: string; pattern?: string; language: string; line: number; kind: string; typeref?: string; scope?: string };
type Node = { id: string; kind: string; name: string; file: string; language?: string | null; start: number; end: number };

/** Per language: the ctags kinds of its callables and types, and the tools' names for it (C and C++ count as one). */
export const KINDS: Record<string, { callable: string[]; type: string[]; tools: string[] }> = {
  C: { callable: ['function'], type: ['struct', 'enum', 'union'], tools: ['c', 'cpp'] },
  'C++': { callable: ['function'], type: ['class', 'struct', 'enum', 'union'], tools: ['c', 'cpp'] },
  'C#': { callable: ['method'], type: ['class', 'struct', 'interface', 'enum'], tools: ['csharp'] },
  Ruby: { callable: ['method', 'singletonMethod'], type: ['class', 'module'], tools: ['ruby'] },
  Rust: { callable: ['function', 'method'], type: ['struct', 'enum', 'interface'], tools: ['rust'] },
  PHP: { callable: ['function'], type: ['class', 'interface', 'trait'], tools: ['php'] },
  Kotlin: { callable: ['method'], type: ['class', 'interface', 'object'], tools: ['kotlin'] },
  Java: { callable: ['method'], type: ['class', 'interface', 'enum', 'annotation'], tools: ['java'] },
  Go: { callable: ['func'], type: ['struct', 'interface', 'type'], tools: ['go'] },
};
// The tools' node kinds, one table for all of them. A kind in neither set nor OTHER is printed: it may be a definition.
const CALLABLE = new Set(['function', 'method', 'constructor', 'test']);
const TYPE = new Set(['class', 'struct', 'interface', 'enum', 'union', 'trait', 'module', 'object', 'protocol', 'type', 'type_alias', 'moduleinterface']);
const OTHER = new Set(['file', 'import', 'export', 'variable', 'constant', 'field', 'property', 'enum_member', 'namespace', 'package', 'parameter', 'macro', 'component', 'route']);

const count = (o: Record<string, number>, k: string) => { o[k] = (o[k] ?? 0) + 1; };
const counter = (): Record<string, number> => Object.create(null);
const bare = (name: string) => name.replace(/\s+/g, '');
/** The names a node answers to: its own, and that without the scope it may carry (`A::b`, `n.A.b`). */
const namesOf = (name: string) => { const b = bare(name); return new Set([b, ...[...b.matchAll(/(?<=::|\.)/g)].map((m) => b.slice(m.index))]); };
/** Names, paths and a tool's output come from the measured sources: none of their control characters reaches the terminal. */
const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, '?');

/** The definitions ctags lists for `language`. Throws when the text is no complete ctags output over `files`. */
export function readTags(text: string, language: string, files: Set<string>): Reference {
  if (['JavaScript', 'TypeScript'].includes(language)) throw new Error(`${language}: ctags finds too few of its definitions to be a reference, and it has a compiler oracle (oracle/)`);
  if (!Object.hasOwn(KINDS, language)) throw new Error(`no kind table for ${language}; languages: ${Object.keys(KINDS).join(', ')}`);
  if (text && !text.endsWith('\n')) throw new Error('the last line has no newline: the ctags output is cut off');
  const tags: Tag[] = []; let version: string | null = null;
  for (const [i, line] of text.split('\n').slice(0, -1).entries()) {
    let t: any; try { t = JSON.parse(line); } catch { /* refused below */ }
    if (t?._type === 'ptag') {
      if (t.name !== 'TAG_PROGRAM_VERSION') continue;
      if (version !== null) throw new Error(`line ${i + 1}: a second ctags output starts here`);
      version = String(t.path); if (!(Number.parseInt(version, 10) >= 6)) throw new Error(`written by ctags ${version}; universal-ctags 6 or later is needed`);
      continue;
    }
    if (t?._type !== 'tag') throw new Error(`line ${i + 1} is not a ctags JSON row (--output-format=json)`);
    const missing = ['name', 'path', 'kind', 'language'].filter((k) => typeof t[k] !== 'string'); if (!(Number.isInteger(t.line) && t.line > 0)) missing.push('line');
    if (missing.length) throw new Error(`line ${i + 1}: a tag without ${missing.join(', ')} (--fields=+neKlS)`);
    const file = path.posix.normalize(t.path);
    if (!files.has(file)) throw new Error(`line ${i + 1}: ${t.path} is not a file in the directory (run ctags inside it; with links in it, add --links=no)`);
    tags.push({ ...t, path: file });
  }
  if (version === null) throw new Error('no TAG_PROGRAM_VERSION row: no ctags output, or written without --extras=+p');

  const own = tags.filter((t) => t.language === language); const { callable, type } = KINDS[language];
  const typedefs = new Map<string, string>();
  for (const t of own) if (t.kind === 'typedef' && t.typeref) { const k = `${t.path}\0${t.typeref.split(':').pop()}`; if (!typedefs.has(k)) typedefs.set(k, t.name); }
  const dropped: Dropped = { anonymous: 0, lambda: 0, lowerCaseClass: 0, allCapitals: 0 }; const unused = counter(); const refs: Ref[] = [];
  for (const t of own) {
    const isCallable = callable.includes(t.kind); let name = t.name;
    if (!isCallable && !type.includes(t.kind)) { count(unused, t.kind); continue; }
    // ctags' own names for what has none: `__anon`, or PHP's `AnonymousClass`, and at least 12 hex digits.
    const anonymous = /^__anon[0-9a-f]{12,}$/.test(name) || (language === 'PHP' && /^AnonymousClass[0-9a-f]{12,}$/.test(name));
    if (['<lambda>', '<anonymous>'].includes(name) || (anonymous && isCallable)) { dropped.lambda++; continue; }
    if (anonymous) { name = typedefs.get(`${t.path}\0${name}`); if (!name) { dropped.anonymous++; continue; } }
    // `def self.force_encoding(...)` can come out as `self`; the pattern is the source line, with / and \ escaped.
    if (language === 'Ruby' && name === 'self') name = /\bdef\s+self\.([^\s(;$]+)/.exec((t.pattern ?? '').replace(/\\(.)/g, '$1'))?.[1] ?? name;
    if (language === 'Ruby' && !isCallable && /^[a-z_]/.test(name)) { dropped.lowerCaseClass++; continue; }
    if (['C', 'C++'].includes(language) && isCallable && /^[A-Z][A-Z0-9_]+$/.test(name) && !t.typeref && t.scope?.split('::').pop() !== name) { dropped.allCapitals++; continue; }
    refs.push({ file: t.path, line: t.line, kind: t.kind, name, callable: isCallable });
  }
  if (!refs.length) throw new Error(`no reference definition of ${language} in the ctags output`);
  return { version, refs, dropped, unused, otherLanguages: tags.length - own.length, notExercised: [...callable, ...type].filter((k) => !refs.some((r) => r.kind === k)) };
}

/** Puts every reference definition in one group, and counts what only the tool has. */
export function compare(refs: Ref[], snap: { nodes: Node[] }, language: string) {
  const { tools } = KINDS[language]; const unknownKinds = counter();
  const files = new Map<string, { language: string | null; defs: Node[] }>();
  for (const n of snap.nodes) {
    const f = files.get(n.file) ?? { language: null, defs: [] }; files.set(n.file, f);
    if (n.kind === 'file') f.language = n.language ?? null;
    if (CALLABLE.has(n.kind) || TYPE.has(n.kind)) f.defs.push(n); else if (!OTHER.has(n.kind)) count(unknownKinds, n.kind);
  }
  const why = (file: string) => {
    const f = files.get(file); if (!f) return 'no node';
    if (f.language) return tools.includes(f.language) ? null : `read as ${f.language}`;
    return f.defs.length ? null : 'no language and no definition';
  };
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const byFile = Map.groupBy([...refs].sort((a, b) => order(a.file, b.file) || a.line - b.line || order(a.name, b.name) || order(a.kind, b.kind)), (r) => r.file);
  const found: { ref: Ref; node: Node }[] = []; const held: typeof found = []; const lacking: Ref[] = []; const notIndexed: { file: string; why: string; refs: Ref[] }[] = [];
  const taken = new Set<Node>();
  for (const [file, here] of byFile) {
    const reason = why(file); if (reason) { notIndexed.push({ file, why: reason, refs: here }); continue; }
    // Looked up by name and by line, never by keeping every pair: a file can hold thousands of definitions, all on one line.
    // Ties go to the shorter node, then by kind and name, then to the definition first by name, so neither the snapshot's
    // order nor the rows' matters.
    const defs = files.get(file).defs.sort((a, b) => a.end - b.end || order(a.kind, b.kind) || order(a.name, b.name));
    const names = new Map(defs.map((n) => [n, namesOf(n.name)])); const named = new Map<string, Node[]>();
    for (const n of defs) for (const k of names.get(n)) { const same = named.get(k); if (same) same.push(n); else named.set(k, [n]); }
    const left = new Set(here);
    const sameClass = (r: Ref, n: Node) => r.callable === CALLABLE.has(n.kind);
    const take = (pairs: typeof found, out: typeof found) => {
      for (const { ref, node } of pairs) if (left.has(ref) && !taken.has(node)) { left.delete(ref); taken.add(node); out.push({ ref, node }); }
    };
    // Nearest start first, then the definition first in `here`, then the node first in `defs`: each definition walks its
    // candidates in that order, and the pair that comes first among all the walks is taken next. No list of every pair is
    // made, so memory grows with definitions and nodes, not with their product.
    const rank = new Map(defs.map((n, i) => [n, i]));
    const byStart = new Map<string, Node[]>(); // a name and a class: its nodes by start, latest first
    for (const [k, ns] of named) for (const callable of [true, false]) {
      byStart.set(`${callable}\0${k}`, ns.filter((n) => CALLABLE.has(n.kind) === callable).sort((a, b) => b.start - a.start || rank.get(a) - rank.get(b)));
    }
    const walks = here.map((ref, i) => ({ ref, i, list: byStart.get(`${ref.callable}\0${bare(ref.name)}`) ?? [], at: -1 }));
    // the walk's next candidate that holds the line; its first one starts on or above the line
    const next = (w: (typeof walks)[number]) => {
      if (w.at < 0) { let lo = 0, hi = w.list.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (w.list[mid].start > w.ref.line) lo = mid + 1; else hi = mid; } w.at = lo; } else w.at++;
      while (w.at < w.list.length && (w.list[w.at].end < w.ref.line || taken.has(w.list[w.at]))) w.at++;
      return w.at < w.list.length;
    };
    const before = (a: (typeof walks)[number], b: (typeof walks)[number]) => {
      const da = a.ref.line - a.list[a.at].start, db = b.ref.line - b.list[b.at].start;
      return da !== db ? da < db : a.i !== b.i ? a.i < b.i : rank.get(a.list[a.at]) < rank.get(b.list[b.at]);
    };
    const heap = walks.filter(next); // a binary heap on `before`
    const down = (k: number) => { for (;;) { let m = k; for (const c of [2 * k + 1, 2 * k + 2]) if (c < heap.length && before(heap[c], heap[m])) m = c; if (m === k) return; [heap[k], heap[m]] = [heap[m], heap[k]]; k = m; } };
    for (let k = (heap.length >> 1) - 1; k >= 0; k--) down(k);
    while (heap.length) {
      const w = heap[0]; const node = w.list[w.at];
      if (!taken.has(node)) { take([{ ref: w.ref, node }], found); heap[0] = heap[heap.length - 1]; heap.pop(); }
      else if (!next(w)) { heap[0] = heap[heap.length - 1]; heap.pop(); }
      if (heap.length) down(0);
    }
    const starting = Map.groupBy(defs.filter((n) => !taken.has(n)), (n) => n.start);
    for (const [line, rs] of Map.groupBy([...left], (r) => r.line)) {
      // The name first, then the class, then whatever is left over.
      for (const fits of [(r: Ref, n: Node) => names.get(n).has(bare(r.name)), sameClass, () => true]) {
        for (const node of starting.get(line) ?? []) { const ref = rs.find((r) => left.has(r) && fits(r, node)); if (ref) take([{ ref, node }], held); }
      }
    }
    lacking.push(...here.filter((r) => left.has(r)));
  }
  // A file ctags lists nothing in counts too. With no language named, it may hold this one or another: counted apart.
  const extra = (of: (file: string, language: string | null) => boolean) => [...files].flatMap(([f, v]) => (of(f, v.language) ? v.defs.filter((n) => !taken.has(n)) : [])).length;
  const onlyTool = extra((f, l) => (l ? tools.includes(l) : byFile.has(f))); const noLanguage = extra((f, l) => !l && !byFile.has(f));
  return { found, held, lacking, notIndexed, onlyTool, noLanguage, unknownKinds };
}

/**
 * The plain files of `dir`, without links, git's own and the indexes tools leave in a repository. `.git` is a file in a linked
 * worktree or a submodule, and names the real repository: a copy that holds it would lead a tool's git there.
 */
function plainFiles(dir: string, under = ''): string[] {
  return fs.readdirSync(path.join(dir, under), { withFileTypes: true }).flatMap((e) => {
    const rel = path.posix.join(under, e.name);
    if (['.git', '.codegraph', '.code-review-graph'].includes(e.name.toLowerCase())) return []; // `.GIT` is `.git` on macOS
    if (e.isDirectory()) return plainFiles(dir, rel);
    return e.isFile() ? [rel] : [];
  }).sort();
}

/** Can `file` be written, as far as can be told without touching it? Asked before the index, which can take long. */
function writable(file: string): boolean {
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st ? fs.statSync(file).isDirectory() : file.endsWith('/')) return false;
    fs.accessSync(st ? file : path.dirname(file), fs.constants.W_OK); return true;
  } catch { return false; }
}

function main() {
  const fail = (msg: string): never => { console.error(clean(msg)); process.exit(2); };
  const args = process.argv.slice(2); const opts: Record<string, string> = {};
  const usage = 'usage: node benchmarks/definitions.ts --tags <file> --language <L> --subject <name> <dir> [--json out.json]  (the header says how to write <file>)';
  for (const name of ['--tags', '--language', '--subject', '--json']) { const i = args.indexOf(name); if (i >= 0) opts[name] = args.splice(i, 2)[1] ?? fail(usage); }
  const [dir] = args; const language = opts['--language'];
  if (args.length !== 1 || opts['--json'] === '' || !opts['--tags'] || !language || !opts['--subject']) fail(usage);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) fail(`${dir} is not a directory`);
  const out = opts['--json'];
  if (out && !writable(out)) fail(`--json ${out}: cannot be written`);
  let files: string[]; let ref: Reference;
  try { files = plainFiles(dir); } catch (e) { fail(e.message); }
  try { ref = readTags(fs.readFileSync(opts['--tags'], 'utf8'), language, new Set(files)); } catch (e) { fail(`${opts['--tags']}: ${e.message}`); }
  const subj = subject(opts['--subject']); const build = buildFor(subj, 'default');
  if (!build || !fs.existsSync(build)) fail(`no build of ${subj.name} (tools/setup.sh)`);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-definitions-')); let r: ReturnType<typeof compare>;
  try {
    const copy = path.join(work, 'src');
    for (const f of files) { fs.mkdirSync(path.dirname(path.join(copy, f)), { recursive: true }); fs.copyFileSync(path.join(dir, f), path.join(copy, f)); }
    // The copy has no `.git`, so git would look for a repository above it, which is not this directory's: a tool that runs
    // git finds none. (The sandbox makes git refuse the sources themselves as a repository, lib/sandbox.ts.)
    const env = { GIT_CEILING_DIRECTORIES: fs.realpathSync(work) };
    const i = subj.index(copy, build, { env }); if (!i.ok) throw new Error(i.output.trim().split('\n').slice(-2).join(' | '));
    r = compare(ref.refs, subj.snapshot(copy, { build }), language);
  } catch (e) {
    // Not a measurement: no group is printed, so that nothing reads as lacking.
    console.error(clean(`${subj.name} could not index ${dir}: ${e.message}`)); process.exitCode = 1; return;
  } finally { fs.rmSync(work, { recursive: true, force: true }); }

  const byKind = counter(); for (const d of ref.refs) count(byKind, d.kind);
  const withRefs = new Set(ref.refs.map((d) => d.file)); const filesWithout = files.filter((f) => !withRefs.has(f));
  const list = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  const many = (k: number, what: string) => `${k} ${what}${k === 1 ? '' : 's'}`;
  const say = (line = '') => console.log(clean(line));
  const row = (d: Ref) => `${d.file}:${d.line} ${d.kind} ${d.name}`;
  say(`${language}: ${many(ref.refs.length, 'reference definition')} in ${many(withRefs.size, 'file')}, by ctags ${ref.version}: ${list(byKind)}`);
  say(`dropped: anonymous ${ref.dropped.anonymous}, lambda ${ref.dropped.lambda}, lower-case class ${ref.dropped.lowerCaseClass}, all-capitals ${ref.dropped.allCapitals}`);
  say(`not used: ${list(ref.unused)}; ${many(ref.otherLanguages, 'tag')} of other languages`);
  say(`not exercised: ${ref.notExercised.join(', ') || 'none'}`);
  say(`no reference definition: ${filesWithout.length} of ${many(files.length, 'file')} (--json names them)`);
  if (r.notIndexed.length === withRefs.size) { say(); say(`${language}: not indexed by ${subj.name}`); }
  if (r.lacking.length) {
    say(); say('lacking');
    for (const [file, defs] of Map.groupBy(r.lacking, (d) => d.file)) { say(file); for (const d of defs) say(`  ${row(d)}`); }
  }
  if (r.held.length) { say(); say('held differently'); for (const h of r.held) say(`  ${row(h.ref)}  (${subj.name}: ${h.node.kind} ${h.node.name})`); }
  if (r.notIndexed.length) { say(); say(`files not indexed as ${language}`); for (const f of r.notIndexed) say(`  ${f.file}: ${f.why}, ${many(f.refs.length, 'definition')}`); }
  say();
  say(`found ${r.found.length}, held differently ${r.held.length}, lacking ${r.lacking.length}, in a file not indexed as ${language} ${r.notIndexed.reduce((k, f) => k + f.refs.length, 0)}`);
  say(`only ${subj.name} has: ${many(r.onlyTool, 'definition')} (not checked: ctags misses some)${r.noLanguage ? `; ${r.noLanguage} more in files it names no language for` : ''}`);
  if (Object.keys(r.unknownKinds).length) say(`kinds no table knows: ${list(r.unknownKinds)}`);
  say('Each row is a candidate: ctags can be wrong, so read the source first.');

  const plain = ({ file, line, kind, name }: Ref) => ({ file, line, kind, name });
  if (out) {
    fs.writeFileSync(out, JSON.stringify({ spec: SPEC_VERSION, subject: subj.name, adapterSha256: adapterHash(subj.name), language, ctags: ref.version,
      reference: { definitions: ref.refs.length, byKind, dropped: ref.dropped, unused: ref.unused, otherLanguages: ref.otherLanguages, notExercised: ref.notExercised, filesWithout },
      found: r.found.length, heldDifferently: r.held.map((h) => ({ ...plain(h.ref), tool: { kind: h.node.kind, name: h.node.name } })), lacking: r.lacking.map(plain),
      notIndexed: r.notIndexed.map((f) => ({ file: f.file, why: f.why, definitions: f.refs.map(plain) })), onlyTool: r.onlyTool, onlyToolNoLanguage: r.noLanguage, unknownKinds: r.unknownKinds }, null, 1));
  }
}

if (isMain(import.meta.url)) {
  try { main(); } catch (e) { console.error(clean(e.message)); process.exitCode = 1; }
}
