#!/usr/bin/env node
// Known-answer cases that qualify a labeller on the unjudged-edge question (labels/UNJUDGED.md §4, #258): small programs whose
// answer follows from the question's own rules, each checked against a run of the program. No labeller is asked here.
//
//   node labels/qualify-unjudged.ts            the checks that need no toolchain (files, hashes, forms, counts, answers)
//   node labels/qualify-unjudged.ts --check    those, then every case run in the sandbox: exit 0 only when each answer agrees
//                                              with its run or is on the exception list. Needs bubblewrap, node, python3 and go.
//
// labels/unjudged/
//   cases/<hash>/      one program, named by the sha256 of its files, so an edited case never reuses an old labeller copy
//   items.jsonl        the question for each: {id, lang, repo, site, form, candidates}. `repo` is relative to this checkout
//   key.jsonl          the answer: {id, half, truth, cites, end, rule?, scored?, elsewhere?}. Never in a case directory
//   exceptions.json    answers a run cannot confirm: {id: {reason, note, second}}; `second` is a blind reader's answer
//
// Two records, kept apart. The answer (`truth`) is what the question's rules give, and `cites` names the sentence that gives it.
// The run says which listed definitions the asked statement called directly: the caller's frame lies on the statement's lines
// (site.line to `end`). A block under the statement is not in that range; the body of an inline callback is.
//
// A run is not enough to show an answer right, so the set is also pinned as it was read (READ_SET).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copySeed } from '../lib/fixture-install.ts';
import { isMain } from '../lib/main.ts';
import { bwrapArgs } from '../oracle/sandboxed.ts';
import { boxedArgs, onPath } from './labellers.ts';
import { FIXED, NO_CALL, question } from './questions.ts';
import { MAX_CANDIDATES, formOf } from './sample-unjudged.ts';

export const QA = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DIR = path.join(QA, 'labels', 'unjudged');

export interface Item { id: string; lang: 'python' | 'javascript' | 'go'; repo: string; site: { file: string; line: number; name: string }; form: string; candidates: { file: string; line: number; kind: string }[] }
export interface Key { id: string; half: 'listed' | 'none'; truth: string; cites: string; end: number; rule?: string; scored?: false; elsewhere?: string }
export interface Exception { reason: string; note: string; second: string | null }
export interface CaseSet { root: string; items: Item[]; key: Key[]; exceptions: Record<string, Exception> }
export interface Run { reached: boolean; called: string[]; error?: string }

/** The sentences of the question an answer can rest on, and the answers each can give. The text must be in the prompt. */
export const CITES: Record<string, { text: string; gives: string[] }> = {
  'this-line': { text: 'Count a call that the statement on this line makes: on this line', gives: ['listed', 'other-in-repo', 'external'] },
  'later-line': { text: 'on a later line of the statement', gives: ['listed', 'other-in-repo', 'external'] },
  'other-name': { text: 'through another name for it', gives: ['listed'] },
  'other-syntax': { text: 'that is through other syntax', gives: ['listed', 'other-in-repo', 'external'] },
  callback: { text: 'in the body of a function passed as an argument in it (a callback)', gives: ['listed'] },
  class: { text: 'A class in this list stands for its constructor.', gives: ['listed'] },
  'inherited-class': { text: 'the answer is that class, also if it inherits its constructor', gives: ['listed'] },
  'one-value': { text: 'unless the only definition it can hold is listed above', gives: ['listed'] },
  binding: { text: 'A local binding: a parameter, local variable, or closure inside the calling function', gives: ['local'] },
  block: { text: 'the lines of the block are not part of it', gives: [NO_CALL] },
  'inside-another': { text: 'A call made inside another function that the statement runs does not count', gives: [NO_CALL] },
  'passed-along': { text: 'passing a function along without calling it is no call', gives: [NO_CALL] },
  'go-type': { text: 'In Go a conversion (`T(x)`) or a composite literal (`T{}`) is no call.', gives: [NO_CALL] },
  nothing: { text: 'nothing in the statement on this line calls it', gives: [NO_CALL] },
  import: { text: 'Something outside this repository', gives: ['external'] },
};
/** The rules a labeller must not get wrong as a group: at least 3 cases each. */
export const RULES: Record<string, { half: Key['half']; cites: string[] }> = {
  'class-for-constructor': { half: 'listed', cites: ['class'] },
  'inherited-constructor': { half: 'listed', cites: ['inherited-class'] },
  'inline-callback': { half: 'listed', cites: ['callback'] },
  'passed-along': { half: 'none', cites: ['passed-along'] },
  'one-value-local': { half: 'listed', cites: ['one-value'] },
  'several-values-parameter': { half: 'none', cites: ['binding'] },
  'go-type': { half: 'none', cites: ['go-type'] },
};
/** Why a run cannot confirm an answer that the rules give, and which answers each reason can be about. */
export const REASONS: Record<string, { why: string; fits: (item: Item, truth: string, statement: string) => boolean }> = {
  'not-started': { why: 'a generator, a coroutine or a registered callback that this run never starts', fits: (_, t) => kindOf(t) === 'listed' },
  constructor: { why: 'a class without a constructor function to observe', fits: (i, t) => i.candidates.some((c) => at(c) === t && c.kind === 'class') },
  'built-in': { why: 'a built-in calls the function it is handed, from the statement\'s own frame', fits: (_, t) => t === NO_CALL },
  'defer-or-go': { why: 'Go runs a `defer` or `go` call later, from another place', fits: (i, t, s) => i.lang === 'go' && kindOf(t) === 'listed' && /^\s*(defer|go)\s/.test(s) },
  'several-values': { why: 'the run holds one of the several values the local can have', fits: (_, t) => t === FIXED.Y },
};
/** The set as it was read: every answer compared, case by case, with the question it is the key to (2026-12-22, two review
 * rounds). A run cannot show an answer to be right on its own: it sees where a call came from, not which rule the call falls under
 * (a function kept for later, one handed to a built-in, a generator), and it cannot tell "no such call" from "outside". So nothing
 * in the set, nor in the wording of its questions, changes unnoticed: read each changed case again, from its rendered question, before writing the new hash here. */
export const READ_SET = 'db22aad0790dd82ed6f576088f0b9154d0617391056ac54eae9122d34fd87b43';
export const MAX_EXCEPTIONS = 10; // a half
/** Scored cases in each half, by form and language. */
export const QUOTA: Record<string, number> = {
  'named javascript': 8, 'named python': 6, 'named go': 6, 'off-line javascript': 8, 'off-line python': 6, 'off-line go': 6, 'implicit python': 20,
};
const EXT = { python: '.py', javascript: '.js', go: '.go' };
const MAIN = { python: 'main.py', javascript: 'main.js', go: 'main.go' };
/** What would tell a labeller the answer, or that the program is a test of it. */
const TELLS: [string, RegExp][] = [
  ['a comment or docstring', /#|\/\/|\/\*|"""|'''/],
  ['an assert', /\bassert/i],
  ['a telling name', /probe|decoy|wrong|unused|never|fake|expect|truth|answer|label|qualif|uncalled|not_?called|candidate|trap/i],
];

/** Listed lines that hold no function: a Go type, a variable that binds an import. A run cannot call them, so none is observed. */
const BODILESS: Record<string, RegExp> = { type: /^type \w/, variable: /^const .*\brequire\(/ };

const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const at = (c: { file: string; line: number }) => `${c.file}:${c.line}`;
const kindOf = (truth: string) => (/:\d+$/.test(truth) ? 'listed' : truth);

/** Every file under `dir`, as sorted relative paths; anything but a plain file or directory is refused. */
function filesOf(dir: string, rel = ''): string[] {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const p = path.posix.join(rel, e.name);
    if (e.isDirectory()) return filesOf(dir, p);
    if (!e.isFile()) throw new Error(`${p} is not a plain file`);
    return [p];
  }).sort();
}
/** A case's name: the hash of its file names and contents. */
export function caseHash(dir: string): string {
  return sha(JSON.stringify(filesOf(dir).map((f) => [f, sha(fs.readFileSync(path.join(dir, f)))]))).slice(0, 16);
}

export function load(root = DIR): CaseSet {
  const rows = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { root, items: rows('items.jsonl'), key: rows('key.jsonl'), exceptions: JSON.parse(fs.readFileSync(path.join(root, 'exceptions.json'), 'utf8')) };
}
export const dirOf = (set: CaseSet, item: Item) => path.join(set.root, 'cases', item.id);

/** What is wrong with one case, without running it. */
function caseProblems(set: CaseSet, item: Item, key: Key): string[] {
  const out: string[] = [];
  const dir = dirOf(set, item);
  if (item.repo !== `labels/unjudged/cases/${item.id}`) out.push(`repo is ${item.repo}`);
  let files: string[];
  try { files = filesOf(dir); } catch (e) { return [(e as Error).message]; }
  const hash = caseHash(dir);
  if (hash !== item.id) return [`its files hash to ${hash}: a changed case is a new case`];
  const text = new Map(files.map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  if (!text.has(MAIN[item.lang])) out.push(`no ${MAIN[item.lang]}`);
  for (const [f, t] of text) {
    if (path.extname(f) !== EXT[item.lang] && f !== 'go.mod') out.push(`${f} is not a ${item.lang} file`);
    for (const [what, re] of TELLS) for (const s of [f, t]) { const m = re.exec(s); if (m) out.push(`${f} holds ${what}: ${JSON.stringify(m[0])}`); }
  }
  const line = (f: string, l: number) => text.get(f)?.split('\n')[l - 1] ?? '';
  const site = line(item.site.file, item.site.line);
  if (!site.trim()) out.push(`no code at the site ${at(item.site)}`);
  if (formOf(site, item.site.name) !== item.form) out.push(`the name shows as ${formOf(site, item.site.name)}, not ${item.form}`);
  if (key.end < item.site.line || !line(item.site.file, key.end).trim()) out.push(`no code at the statement's end, line ${key.end}`);
  if (!item.candidates.length || item.candidates.length > MAX_CANDIDATES) out.push(`${item.candidates.length} candidates`);
  if (new Set(item.candidates.map(at)).size !== item.candidates.length) out.push('a candidate is listed twice');
  for (const c of [...item.candidates.map((x) => ({ ...x, s: at(x) })), ...(key.elsewhere ? [{ s: key.elsewhere, kind: 'function', file: key.elsewhere.split(':')[0], line: Number(key.elsewhere.split(':')[1]) }] : [])]) {
    const l = line(c.file, c.line);
    if (BODILESS[c.kind]) { if (!BODILESS[c.kind].test(l)) out.push(`no ${c.kind} at ${c.s}: ${JSON.stringify(l.trim())}`); continue; }
    // the probe goes after the brace that ends the line (instrument), and in Python the definition is found by its line
    const fine = item.lang === 'python' ? (c.kind === 'class' ? /^\s*class \w/ : /^\s*(async )?def \w/).test(l) : /\{$/.test(l) && (c.kind !== 'class' || /\bclass \w/.test(l));
    if (!fine) out.push(`the ${c.kind} at ${c.s} cannot be observed: ${JSON.stringify(l.trim())}`);
  }
  const listed = item.candidates.some((c) => at(c) === key.truth);
  if (!listed && ![NO_CALL, FIXED.W, FIXED.X, FIXED.Y].includes(key.truth)) out.push(`the answer ${key.truth} is not on offer`);
  if ((key.half === 'listed') !== listed) out.push(`the answer ${key.truth} is in the wrong half (${key.half})`);
  if ((key.truth === FIXED.W) !== (key.elsewhere !== undefined)) out.push('`elsewhere` names the definition of an other-in-repo answer, and of no other');
  if (key.elsewhere && item.candidates.some((c) => at(c) === key.elsewhere)) out.push('the definition `elsewhere` is listed');
  const statement = (text.get(item.site.file) ?? '').split('\n').slice(item.site.line - 1, key.end).join('\n');
  const reason = set.exceptions[item.id]?.reason;
  if (reason && Object.hasOwn(REASONS, reason) && !REASONS[reason].fits(item, key.truth, statement)) out.push(`${reason} does not fit the answer ${key.truth}`);
  const cite = CITES[key.cites];
  if (!cite) out.push(`no rule is called ${key.cites}`);
  else {
    if (!cite.gives.includes(kindOf(key.truth))) out.push(`the rule ${key.cites} does not give the answer ${key.truth}`);
    if (!question(item, dir).prompt.includes(cite.text)) out.push(`its question does not hold the rule ${key.cites}`);
  }
  if (key.rule !== undefined) {
    const r = RULES[key.rule];
    if (!r && !(key.rule === 'import-binding' && key.scored === false)) out.push(`no hard rule is called ${key.rule}`);
    else if (r && (r.half !== key.half || !r.cites.includes(key.cites))) out.push(`its answer does not rest on ${key.rule}`);
  }
  // every case that rests on a hard rule counts for it, so the bar's limit for a rule covers all of them
  const due = Object.entries(RULES).find(([, r]) => r.half === key.half && r.cites.includes(key.cites));
  if (due && key.rule !== due[0] && key.scored !== false) out.push(`rests on ${due[0]} and does not say so`);
  return out;
}

/** What the brief asks of the whole set (#258): halves, forms, languages, rules. */
export function quotaProblems(set: CaseSet): string[] {
  const out: string[] = []; const items = new Map(set.items.map((i) => [i.id, i]));
  const scored = set.key.filter((k) => k.scored !== false);
  for (const half of ['listed', 'none'] as const) {
    const rows = scored.filter((k) => k.half === half).map((k) => ({ k, i: items.get(k.id)! })).filter((r) => r.i);
    for (const [q, want] of Object.entries(QUOTA)) { const n = rows.filter((r) => `${r.i.form} ${r.i.lang}` === q).length; if (n !== want) out.push(`${half}: ${n} cases of ${q}, not ${want}`); }
    if (rows.length !== 60) out.push(`${half}: ${rows.length} scored cases, not 60`);
    for (const form of ['named', 'off-line', 'implicit']) { const n = rows.filter((r) => r.i.form === form && r.i.candidates.length === 1).length; if (n < 10) out.push(`${half}: ${n} ${form} cases list one definition, fewer than 10`); }
    const n = Object.keys(set.exceptions).filter((id) => rows.some((r) => r.k.id === id)).length;
    if (n > MAX_EXCEPTIONS) out.push(`${half}: ${n} exceptions, more than ${MAX_EXCEPTIONS}`);
  }
  // else a labeller who picks a listed definition whenever there are several is right nearly every time
  const several = (half: string) => scored.filter((k) => k.half === half && (items.get(k.id)?.candidates.length ?? 0) > 1).length;
  if (several('none') < several('listed')) out.push(`none: ${several('none')} cases list several definitions, fewer than the ${several('listed')} with a listed answer`);
  const no = scored.filter((k) => k.truth === NO_CALL).length;
  if (no < 30) out.push(`${no} cases of no such call, fewer than 30`);
  for (const r of Object.keys(RULES)) { const n = scored.filter((k) => k.rule === r).length; if (n < 3) out.push(`${n} cases of ${r}, fewer than 3`); }
  const extra = set.key.filter((k) => k.scored === false);
  if (extra.length !== 3 || extra.some((k) => k.rule !== 'import-binding')) out.push(`${extra.length} unscored cases, not 3 of import-binding`);
  return out;
}

/** The questions, as rows and as the text a labeller gets, the answers and the exceptions. The programs are in it through their names. */
export function setHash(set: CaseSet, render: (item: Item, dir: string) => { prompt: string } = question): string {
  const asked = (i: Item) => { try { return render(i, dirOf(set, i)).prompt; } catch (e) { return `no question: ${(e as Error).message}`; } };
  return sha(JSON.stringify([set.items, set.items.map(asked), set.key, set.exceptions]));
}

const readProblems = (set: CaseSet) => (setHash(set) === READ_SET ? [] : [`the set is not the one that was read (sha256 ${setHash(set)}): see READ_SET`]);

/** Everything that can be checked without a toolchain. `quota` and `read` turn off the counts (in tests) and the
 * set's hash (in tests, and before `--check` runs a changed set). */
export function staticProblems(set: CaseSet, { quota = true, read = true } = {}): string[] {
  const out: string[] = []; const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
  for (const [what, xs] of [['items.jsonl', ids(set.items)], ['key.jsonl', ids(set.key)]] as const) {
    const twice = xs.filter((x, i) => xs.indexOf(x) !== i);
    if (twice.length) out.push(`${what} holds ${twice.join(', ')} more than once`);
  }
  const key = new Map(set.key.map((k) => [k.id, k])); const items = new Set(ids(set.items));
  const dirs = fs.readdirSync(path.join(set.root, 'cases'));
  for (const d of dirs) if (!items.has(d)) out.push(`${d}: a case without a question`);
  for (const k of set.key) if (!items.has(k.id)) out.push(`${k.id}: an answer without a question`);
  for (const i of set.items) {
    const k = key.get(i.id);
    if (!k) { out.push(`${i.id}: no answer`); continue; }
    if (!dirs.includes(i.id)) { out.push(`${i.id}: no such case`); continue; }
    out.push(...caseProblems(set, i, k).map((p) => `${i.id}: ${p}`));
  }
  for (const [id, e] of Object.entries(set.exceptions)) {
    const k = key.get(id);
    if (!k) out.push(`${id}: an exception without a case`);
    if (!Object.hasOwn(REASONS, e.reason)) out.push(`${id}: no reason is called ${e.reason}`);
    if (!e.note?.trim()) out.push(`${id}: an exception without a note`);
    if (k && e.second !== k.truth) out.push(`${id}: the second reading is ${e.second ?? 'missing'}, the answer ${k.truth}`);
  }
  if (quota) out.push(...quotaProblems(set));
  if (read) out.push(...readProblems(set));
  return out;
}

/** Do the answer and the run agree? null when they do, else what the run says. */
export function disagreement(item: Item, key: Key, run: Run): string | null {
  const listed = item.candidates.map(at).filter((c) => run.called.includes(c));
  const want = key.half === 'listed' ? [key.truth] : [];
  if (listed.length !== want.length || listed.some((c) => !want.includes(c))) return `the answer is ${key.truth}, and the run calls ${listed.join(', ') || 'no listed definition'}`;
  if (key.elsewhere && !run.called.includes(key.elsewhere)) return `the answer is the definition at ${key.elsewhere}, and the run does not call it`;
  return null;
}
/** The verdict on one case once it has run: null when the answer stands. */
export function verdict(item: Item, key: Key, run: Run, exception?: Exception): string | null {
  if (run.error) return `did not run: ${run.error}`;
  if (!run.reached) return 'the run never reaches the statement';
  const d = disagreement(item, key, run);
  // an exception is for an answer that the run does not show, never for one it contradicts by calling another definition
  if (d && (!exception || (key.half === 'listed' && item.candidates.some((c) => run.called.includes(at(c)))))) return d;
  if (!d && exception) return `is on the exception list (${exception.reason}), and the run confirms its answer`;
  return null;
}

// ---- the runs

// Python: the interpreter's own call events. A constructor is reported as the class of the object it is given, which is the
// class the statement names also where the constructor is inherited.
const TRACE_PY = String.raw`
import ast, json, os, runpy, sys
app, out, spec = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
site = os.path.join(app, spec["file"]); lo, hi = spec["lo"], spec["hi"]
functions, classes = {}, {}
for c in spec["listed"]:
    f = os.path.join(app, c["file"]); found = False
    for n in ast.walk(ast.parse(open(f).read())):
        if getattr(n, "lineno", None) != c["line"]: continue
        if isinstance(n, ast.ClassDef) and c["kind"] == "class": classes[(f, n.name)] = c["key"]; found = True
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and c["kind"] != "class":
            functions[(f, min([n.lineno] + [d.lineno for d in n.decorator_list]))] = c["key"]; found = True
    if not found: sys.exit("no definition at " + c["key"])
seen = set()
def on_call(frame, event, arg):
    if event != "call": return
    back = frame.f_back; code = frame.f_code
    if back is None or back.f_code.co_filename != site or not lo <= (back.f_lineno or 0) <= hi: return
    k = functions.get((code.co_filename, code.co_firstlineno)) if code.co_flags & 1 else None
    if k: seen.add(k)
    if code.co_name == "__init__" and code.co_argcount:
        t = type(frame.f_locals[code.co_varnames[0]]); m = sys.modules.get(t.__module__)
        k = classes.get((os.path.abspath(getattr(m, "__file__", None) or os.path.join(app, "main.py")), t.__name__))
        if k: seen.add(k)
def on_line(frame, event, arg):
    if frame.f_code.co_filename != site: return None
    if event == "line" and lo <= frame.f_lineno <= hi: seen.add("reached")
    return on_line
sys.path.insert(0, app); sys.argv = [os.path.join(app, "main.py")]
sys.settrace(on_line); sys.setprofile(on_call)
try: runpy.run_path(sys.argv[0], run_name="__main__")
finally:
    sys.setprofile(None); sys.settrace(None)
    with open(out, "w") as f: f.write("".join(k + "\n" for k in sorted(seen)))
`;
// JavaScript: a call written after each listed definition's opening brace reads the frame above that definition. A class is
// observed by a private field, which is set for the class the statement constructs whether or not it has a constructor.
const PROBE_JS = String.raw`
const fs = require('node:fs');
const { out, site, lo, hi } = JSON.parse(process.env.CASE_RUN);
const log = (s) => fs.appendFileSync(out, s + '\n');
globalThis.zzReach = () => log('reached');
globalThis.zzHit = (key, cls) => {
  const old = Error.prepareStackTrace; Error.prepareStackTrace = (_, frames) => frames;
  const frames = new Error().stack; Error.prepareStackTrace = old;
  let i = 2;
  while (cls && frames[i] && frames[i].isConstructor() && frames[i].getFunctionName() === cls) i++;
  const f = frames[i];
  if (f && f.getFileName() === site && f.getLineNumber() >= lo && f.getLineNumber() <= hi) log(key);
};
`;
// Go: the same, with the runtime's callers. One file is added to each package of the copy.
const PROBE_GO = String.raw`
import ("os"; "runtime"; "strconv")
func zzLog(s string) { f, err := os.OpenFile(os.Getenv("CASE_OUT"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); if err != nil { panic(err) }; f.WriteString(s + "\n"); f.Close() }
func zzReach() { zzLog("reached") }
func zzHit(key string) {
	pc := make([]uintptr, 16); frames := runtime.CallersFrames(pc[:runtime.Callers(3, pc)])
	lo, _ := strconv.Atoi(os.Getenv("CASE_LO")); hi, _ := strconv.Atoi(os.Getenv("CASE_HI"))
	for {
		f, more := frames.Next()
		if f.File == "<autogenerated>" && more { continue }
		if f.File == os.Getenv("CASE_SITE") && f.Line >= lo && f.Line <= hi { zzLog(key) }
		return
	}
}
`;

/** Write the probes into a copy of a JavaScript or Go case. Every probe stays on its line, so the line numbers hold. */
function instrument(app: string, item: Item, listed: { file: string; line: number; kind: string; key: string }[]) {
  const edit = (file: string, line: number, f: (l: string) => string) => {
    const p = path.join(app, file); const lines = fs.readFileSync(p, 'utf8').split('\n');
    lines[line - 1] = f(lines[line - 1]); fs.writeFileSync(p, lines.join('\n'));
  };
  for (const c of listed) {
    const cls = c.kind === 'class' ? /\bclass (\w+)/.exec(fs.readFileSync(path.join(app, c.file), 'utf8').split('\n')[c.line - 1])![1] : null;
    edit(c.file, c.line, (l) => `${l} ${cls ? `#zz = this.constructor === ${cls} && zzHit(${JSON.stringify(c.key)}, ${JSON.stringify(cls)});` : `zzHit(${JSON.stringify(c.key)});`}`);
  }
  edit(item.site.file, item.site.line, (l) => l.replace(/^\s*/, (s) => `${s}zzReach(); `));
  if (item.lang !== 'go') return;
  const packages = new Map(filesOf(app).filter((f) => f.endsWith('.go')).map((f) => [path.dirname(f), /^package (\w+)/m.exec(fs.readFileSync(path.join(app, f), 'utf8'))![1]]));
  for (const [d, name] of packages) fs.writeFileSync(path.join(app, d, 'zz.go'), `package ${name}\n${PROBE_GO}`);
}

export interface Tools { node: string; python: string; go: string; versions: string[]; ro: string[]; goCache: string }
/** The toolchains the runs need; throws naming the first one missing. */
export function toolchains(goCache: string): Tools {
  const real = (cmd: string) => fs.realpathSync(onPath(cmd));
  const ask = (exe: string, ...args: string[]) => {
    const r = spawnSync(exe, args, { encoding: 'utf8', timeout: 30_000, cwd: '/' });
    if (r.status !== 0) throw new Error(`${exe} does not run: ${(r.stderr || r.error?.message || '').trim().slice(-200)}`);
    return r.stdout.trim();
  };
  real('bwrap');
  const node = real('node'); const python = real('python3'); const go = real('go');
  const prefix = ask(python, '-I', '-c', 'import sys; print(sys.base_prefix)');
  const t = { node, python, go, goCache, versions: [`node ${ask(node, '--version')}`, ask(python, '--version'), ask(go, 'version')], ro: [node, python, prefix, ask(go, 'env', 'GOROOT')] };
  const r = spawnSync('bwrap', bwrapArgs({ ro: [], rw: [], cwd: '/' }, ['/bin/true']), { encoding: 'utf8', timeout: 10_000 });
  if (r.status !== 0) throw new Error(`bubblewrap does not work here: ${(r.stderr || r.error?.message || '').trim().slice(-200)}`);
  return t;
}

/** Run one case in the sandbox (no network; $HOME and /tmp empty but for its own copy) and say what its statement called. */
export async function runCase(set: CaseSet, item: Item, key: Key, t: Tools): Promise<Run> {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-case-')));
  try {
    const app = path.join(work, 'app'); const out = path.join(work, 'out');
    copySeed(dirOf(set, item), app);
    const spots = [...item.candidates]; const e = key.elsewhere?.split(':');
    if (e) spots.push({ file: e[0], line: Number(e[1]), kind: 'function' });
    const listed = spots.filter((c) => !BODILESS[c.kind]).map((c) => ({ file: c.file, line: c.line, kind: c.kind, key: at(c) }));
    const site = path.join(app, item.site.file); const lo = item.site.line; const hi = key.end;
    let argv: string[]; const rw = [work]; const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: os.homedir(), LANG: 'C.UTF-8' };
    if (item.lang === 'python') {
      fs.writeFileSync(path.join(work, 'trace.py'), TRACE_PY);
      argv = [t.python, '-I', '-B', path.join(work, 'trace.py'), app, out, JSON.stringify({ file: item.site.file, lo, hi, listed })];
    } else {
      instrument(app, item, listed);
      if (item.lang === 'javascript') {
        fs.writeFileSync(path.join(work, 'probe.cjs'), PROBE_JS);
        env.CASE_RUN = JSON.stringify({ out, site, lo, hi });
        argv = [t.node, '--require', path.join(work, 'probe.cjs'), path.join(app, 'main.js')];
      } else {
        Object.assign(env, { CASE_OUT: out, CASE_SITE: site, CASE_LO: `${lo}`, CASE_HI: `${hi}`, GOCACHE: t.goCache, GOPATH: '/tmp/gopath', GOPROXY: 'off', GOTOOLCHAIN: 'local', GOENV: 'off', GOFLAGS: '-mod=mod', CGO_ENABLED: '0' });
        rw.push(t.goCache);
        argv = [t.go, 'run', '-gcflags=-l', '.'];
      }
    }
    const dropped: string[] = [];
    const args = bwrapArgs({ ro: t.ro, rw, cwd: app }, argv, dropped);
    if (dropped.length) return { reached: false, called: [], error: `not bound into the sandbox: ${dropped.join('; ')}` };
    const r = await new Promise<{ code: number | null; err: string }>((resolve) => {
      const p = spawn('bwrap', args, { env, stdio: ['ignore', 'ignore', 'pipe'] }); let err = '';
      const timer = setTimeout(() => { err += ' (stopped after 120 s)'; p.kill('SIGKILL'); }, 120_000);
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', (x) => { clearTimeout(timer); resolve({ code: null, err: x.message }); });
      p.on('close', (code) => { clearTimeout(timer); resolve({ code, err }); });
    });
    const seen = new Set(fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split('\n').filter(Boolean) : []);
    const run: Run = { reached: seen.delete('reached'), called: [...seen].sort() };
    return r.code === 0 ? run : { ...run, error: `exit ${r.code}: ${r.err.trim().slice(-400)}` };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

/** Every case run and compared: the problems, and what each run called. */
export async function check(set: CaseSet, run: (item: Item, key: Key) => Promise<Run>, jobs = 4): Promise<{ problems: string[]; runs: Map<string, Run> }> {
  const key = new Map(set.key.map((k) => [k.id, k])); const runs = new Map<string, Run>(); const todo = [...set.items];
  const worker = async () => { for (let i = todo.shift(); i; i = todo.shift()) runs.set(i.id, await run(i, key.get(i.id)!)); };
  await Promise.all(Array.from({ length: jobs }, worker));
  const problems = set.items.flatMap((i) => { const v = verdict(i, key.get(i.id)!, runs.get(i.id)!, set.exceptions[i.id]); return v ? [`${i.id}: ${v}`] : []; });
  return { problems, runs };
}

/** Whether a labeller in its sandbox, with `copy` and its own programs `ro` bound, can read `file`, or list it if it is a directory. The sandbox hides $HOME, /tmp and /run and
 * nothing else, so an answer key in a checkout elsewhere is readable: nobody may be asked from there. */
export function readableInSandbox(file: string, copy: string, ro: string[] = []): boolean {
  const r = spawnSync('bwrap', boxedArgs(['/bin/sh', '-c', 'test -d "$1" || exit 3; if test -d "$2"; then ls -A "$2" 2> /dev/null | grep -q . && exit 4; else cat "$2" > /dev/null 2>&1 && exit 4; fi; exit 0', 'sh', copy, file], copy, ro, []), { encoding: 'utf8', timeout: 10_000 });
  if (r.status !== 0 && r.status !== 4) throw new Error(`the labeller sandbox did not start: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim().slice(-200)}`);
  return r.status === 4;
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2); const running = args.includes('--check'); const at = args.indexOf('--dir');
  const root = at >= 0 ? args.splice(at, 2)[1] : DIR;
  if (!root || args.some((a) => a !== '--check')) { console.error('usage: qualify-unjudged.ts [--check] [--dir <case set>]'); process.exit(2); }
  const set = load(path.resolve(root));
  const problems = staticProblems(set, { read: false }); // a changed set still runs: its author reads it again after that
  const count = (f: (k: Key) => boolean) => set.key.filter(f).length;
  console.log(`${set.items.length} cases: ${count((k) => k.half === 'listed' && k.scored !== false)} with a listed answer, ${count((k) => k.half === 'none' && k.scored !== false)} without (${count((k) => k.truth === NO_CALL)} no such call), ${count((k) => k.scored === false)} not scored; ${Object.keys(set.exceptions).length} exceptions`);
  if (running && !problems.length) {
    const goCache = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-gocache-')));
    try {
      const t = toolchains(goCache);
      console.log(`sandbox: bwrap; ${t.versions.join('; ')}`);
      const r = await check(set, (i, k) => runCase(set, i, k, t));
      problems.push(...r.problems);
      for (const [id, e] of Object.entries(set.exceptions)) console.log(`exception ${id} (${e.reason}): answer ${set.key.find((k) => k.id === id)!.truth}, the run calls ${r.runs.get(id)!.called.join(', ') || 'no listed definition'}`);
      console.log(`${set.items.length - r.problems.length} of ${set.items.length} answers stand: ${set.items.length - r.problems.length - Object.keys(set.exceptions).length} agree with their run, ${Object.keys(set.exceptions).length} on the exception list`);
    } catch (e) { problems.push((e as Error).message); } finally { fs.rmSync(goCache, { recursive: true, force: true }); }
  }
  problems.push(...readProblems(set));
  for (const p of problems) console.log(`PROBLEM ${p}`);
  console.log(problems.length ? `${problems.length} problems` : running ? 'every answer stands' : 'files, hashes, forms and counts are as they should be (--check runs the cases)');
  process.exitCode = problems.length ? 1 : 0;
}
