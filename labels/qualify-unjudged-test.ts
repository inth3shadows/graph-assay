#!/usr/bin/env node
// Checks for the known-answer cases of the unjudged-edge question (labels/qualify-unjudged.ts, #258). The committed set is
// checked as it is (files, hashes, forms, counts), and copies of it with one thing changed must fail. No case is run: that
// needs python3, go and bubblewrap (`node labels/qualify-unjudged.ts --check`); the runs here are made up.
import { spawnSync } from 'node:child_process';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { copySeed } from '../lib/fixture-install.ts';
import { sandboxWorks } from './labellers.ts';
import { question, repoCopy } from './questions.ts';
import { DIR, QA, READ_SET, caseHash, check, load, readableInSandbox, setHash, staticProblems, verdict, type CaseSet, type Item, type Key, type Run } from './qualify-unjudged.ts';

let n = 0;
const test = async (name: string, f: () => void | Promise<void>) => { await f(); n++; console.log(`ok    ${name}`); };
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-qualify-')));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const set = load();
const at = (c: { file: string; line: number }) => `${c.file}:${c.line}`;
const keyOf = (s: CaseSet, id: string) => s.key.find((k) => k.id === id)!;
/** A copy of the committed set to change. */
let copies = 0;
const copy = (): CaseSet => { const root = path.join(tmp, `set${++copies}`); copySeed(DIR, root); return load(root); };
const save = (s: CaseSet) => {
  fs.writeFileSync(path.join(s.root, 'items.jsonl'), s.items.map((i) => `${JSON.stringify(i)}\n`).join(''));
  fs.writeFileSync(path.join(s.root, 'key.jsonl'), s.key.map((k) => `${JSON.stringify(k)}\n`).join(''));
  fs.writeFileSync(path.join(s.root, 'exceptions.json'), JSON.stringify(s.exceptions));
};
const problems = (change: (s: CaseSet) => void) => { const s = copy(); change(s); return staticProblems(s); };
/** The run that confirms an answer. */
const agreeing = (i: Item, k: Key): Run => ({ reached: true, called: k.half === 'listed' ? [k.truth] : k.elsewhere ? [k.elsewhere] : [] });
/** What each case's run says in this file: it confirms the answer, except for the cases on the exception list. */
const madeUp = async (i: Item, k: Key): Promise<Run> => (set.exceptions[i.id] ? { reached: true, called: k.half === 'listed' ? [] : [at(i.candidates[0])] } : agreeing(i, k));
const cli = (args: string[], env = process.env) => { const r = spawnSync(process.execPath, [path.join(QA, 'labels/qualify-unjudged.ts'), ...args], { encoding: 'utf8', env, timeout: 60_000 }); return { status: r.status, out: r.stdout + r.stderr }; };
const plain = set.items.find((i) => i.lang === 'javascript' && i.form === 'named' && keyOf(set, i.id).half === 'listed' && i.candidates.length > 1 && !set.exceptions[i.id])!;

await test('the committed set is whole: 60 and 60 cases, each question in its form, each answer resting on a rule its question holds', () => {
  assert.deepEqual(staticProblems(set), []);
  assert.equal(set.items.length, 123);
});

await test('a changed case fails: one character, a renamed file, an added file', () => {
  for (const change of [
    (d: string) => { const f = path.join(d, plain.site.file); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('a', 'b')); },
    (d: string) => fs.renameSync(path.join(d, plain.site.file), path.join(d, `x${plain.site.file}`)),
    (d: string) => fs.writeFileSync(path.join(d, 'extra.js'), ''),
  ]) assert.match(problems((s) => change(path.join(s.root, 'cases', plain.id))).join('\n'), new RegExp(`${plain.id}: its files hash to [0-9a-f]{16}`));
});

await test('a changed answer fails: another listed definition by its run, any other answer by the rule it cites', async () => {
  const other = at(plain.candidates.find((c) => at(c) !== keyOf(set, plain.id).truth)!);
  const swapped = copy(); keyOf(swapped, plain.id).truth = other;
  assert.deepEqual(staticProblems(swapped, { read: false }), []); // but for the set's hash, only the run can tell
  const real = async (i: Item) => madeUp(i, keyOf(set, i.id));
  assert.deepEqual((await check(swapped, real)).problems, [`${plain.id}: the answer is ${other}, and the run calls ${keyOf(set, plain.id).truth}`]);
  assert.deepEqual((await check(set, real)).problems, []);
  // the run says only which listed definitions were called, so it cannot tell two answers of the second half apart
  for (const k of set.key.filter((x) => x.half === 'none')) for (const to of ['no-call', 'external', 'local', 'other-in-repo', 'cannot-tell']) {
    if (to === k.truth) continue;
    const s = { ...set, key: set.key.map((x) => (x.id === k.id ? { ...x, truth: to } : x)) };
    assert.notDeepEqual(staticProblems(s, { quota: false, read: false }), [], `${k.id}: ${k.truth} read as ${to}`);
  }
  for (const to of ['no-call', 'external', 'nowhere.py:3']) assert.match(problems((s) => { keyOf(s, plain.id).truth = to; }).join('\n'), /is in the wrong half/);
});

await test('the verdict: a run must start, reach the statement and call what the answer says, and nothing else that is listed', () => {
  const k = keyOf(set, plain.id); const other = at(plain.candidates.find((c) => at(c) !== k.truth)!);
  assert.equal(verdict(plain, k, { reached: true, called: [k.truth] }), null);
  assert.equal(verdict(plain, k, { reached: true, called: [k.truth, 'unlisted.js:1'] }), null);
  assert.match(verdict(plain, k, { reached: true, called: [] })!, /calls no listed definition/);
  assert.match(verdict(plain, k, { reached: true, called: [k.truth, other] })!, /and the run calls/);
  assert.match(verdict(plain, k, { reached: false, called: [k.truth] })!, /never reaches/);
  assert.match(verdict(plain, k, { reached: true, called: [k.truth], error: 'exit 1' })!, /did not run: exit 1/);
  const none = set.items.find((i) => keyOf(set, i.id).truth === 'no-call' && !set.exceptions[i.id])!;
  assert.equal(verdict(none, keyOf(set, none.id), { reached: true, called: [] }), null);
  assert.match(verdict(none, keyOf(set, none.id), { reached: true, called: [at(none.candidates[0])] })!, /the answer is no-call, and the run calls/);
  const elsewhere = set.items.find((i) => keyOf(set, i.id).elsewhere)!;
  assert.match(verdict(elsewhere, keyOf(set, elsewhere.id), { reached: true, called: [] })!, /the run does not call it/);
});

await test('the exception list: a disagreement needs an entry, an entry needs a disagreement, a named reason and a second reading', () => {
  const [id, e] = Object.entries(set.exceptions)[0]; const i = set.items.find((x) => x.id === id)!; const k = keyOf(set, id);
  const against: Run = { reached: true, called: k.half === 'listed' ? [] : [at(i.candidates[0])] };
  assert.equal(verdict(i, k, against, e), null);
  assert.match(verdict(i, k, against)!, /the answer is/);
  assert.match(verdict(i, k, agreeing(i, k), e)!, /on the exception list .* and the run confirms its answer/);
  assert.match(verdict(i, k, { ...against, reached: false }, e)!, /never reaches/); // an exception excuses no broken run
  // nor an answer that the run contradicts by calling another listed definition
  const other = at(plain.candidates.find((c) => at(c) !== keyOf(set, plain.id).truth)!);
  assert.match(verdict(plain, { ...keyOf(set, plain.id), truth: other }, { reached: true, called: [keyOf(set, plain.id).truth] }, { reason: 'not-started', note: 'n', second: other })!, /the answer is/);
  assert.match(problems((s) => { s.exceptions[id].reason = 'hard'; }).join(), /no reason is called hard/);
  assert.match(problems((s) => { s.exceptions[id].second = null; }).join(), /second reading is missing/);
  assert.match(problems((s) => { s.exceptions[id].second = 'cannot-tell'; }).join(), /second reading is cannot-tell/);
  assert.match(problems((s) => { s.exceptions[id].note = ' '; }).join(), /without a note/);
  assert.match(problems((s) => { s.exceptions['0'.repeat(16)] = { ...e }; }).join(), /an exception without a case/);
  assert.match(problems((s) => { for (const x of s.key.filter((y) => y.half === 'none').slice(0, 11)) s.exceptions[x.id] = { ...e, second: x.truth }; }).join(), /none: 1[1-9] exceptions, more than 10/);
});

await test('the counts: a case missing, asked twice, moved to another half or taken off a rule', () => {
  const rule = set.key.find((k) => k.rule === 'go-type')!;
  assert.match(problems((s) => { s.items = s.items.filter((i) => i.id !== plain.id); }).join('\n'), /a case without a question[^]*an answer without a question[^]*not 60/);
  assert.match(problems((s) => { s.items.push(plain); }).join('\n'), /more than once/);
  assert.match(problems((s) => { keyOf(s, plain.id).half = 'none'; }).join('\n'), /in the wrong half/);
  assert.match(problems((s) => { delete keyOf(s, rule.id).rule; }).join('\n'), /rests on go-type and does not say so[^]*2 cases of go-type, fewer than 3/);
  assert.match(problems((s) => { keyOf(s, plain.id).scored = false; }).join('\n'), /4 unscored cases/);
  assert.match(problems((s) => { s.items.find((i) => i.id === plain.id)!.form = 'off-line'; }).join('\n'), /the name shows as named, not off-line/);
});

await test('a case may not tell its answer: a comment, an assert or a telling name', () => {
  for (const [line, what] of [['// the second one', 'a comment'], ['assert(app);', 'an assert'], ['const decoy = 1;', 'a telling name'], ['const notCalled = 1;', 'a telling name']] as const) {
    const s = copy(); const old = path.join(s.root, 'cases', plain.id); const f = path.join(old, plain.site.file);
    fs.appendFileSync(f, `${line}\n`);
    const id = caseHash(old); fs.renameSync(old, path.join(s.root, 'cases', id)); // renamed as an author would
    const i = s.items.find((x) => x.id === plain.id)!; keyOf(s, plain.id).id = id; i.id = id; i.repo = `labels/unjudged/cases/${id}`;
    assert.match(staticProblems(s).join('\n'), new RegExp(`${id}: .* holds ${what}`));
  }
});

await test('the command: exit 0 on the set, 1 for a changed answer, a changed case and a missing toolchain, 2 for a bad option', () => {
  assert.equal(cli([]).status, 0);
  const answer = copy(); const k = answer.key.find((x) => x.truth === 'no-call')!; k.truth = 'external'; save(answer);
  let r = cli(['--dir', answer.root]); assert.equal(r.status, 1); assert.match(r.out, /does not give the answer external/);
  const reread = copy(); Object.assign(reread.key.find((x) => x.truth === 'external' && x.cites === 'other-syntax')!, { truth: 'no-call', cites: 'nothing' }); save(reread);
  r = cli(['--dir', reread.root]); assert.equal(r.status, 1); assert.match(r.out, /PROBLEM the set is not the one that was read[^]*\n1 problems/);
  const edited = copy(); fs.appendFileSync(path.join(edited.root, 'cases', plain.id, plain.site.file), '\n');
  r = cli(['--check', '--dir', edited.root]); assert.equal(r.status, 1); assert.match(r.out, /a changed case is a new case/);
  const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
  r = cli(['--check'], { ...process.env, PATH: bin }); assert.equal(r.status, 1); assert.match(r.out, /PROBLEM bwrap is not on PATH/); assert.doesNotMatch(r.out, /every answer stands/);
  for (const c of ['bwrap', 'node', 'python3']) fs.symlinkSync('/bin/true', path.join(bin, c));
  r = cli(['--check'], { ...process.env, PATH: bin }); assert.equal(r.status, 1); assert.match(r.out, /PROBLEM go is not on PATH/);
  assert.equal(cli(['--chekc']).status, 2);
});

await test('the set is the one that was read: any change to a question, an answer or an exception fails, also one the other checks let pass', () => {
  assert.equal(setHash(set), READ_SET);
  const none = set.key.find((k) => k.truth === 'external' && k.cites === 'other-syntax')!; const exc = Object.keys(set.exceptions)[0];
  const other = at(plain.candidates.find((c) => at(c) !== keyOf(set, plain.id).truth)!);
  const changes: [string, (s: CaseSet) => void][] = [
    ['another answer with a sentence to match', (s) => Object.assign(keyOf(s, none.id), { truth: 'no-call', cites: 'nothing' })],
    ['another listed answer with an exception for it', (s) => { keyOf(s, plain.id).truth = other; s.exceptions[plain.id] = { reason: 'not-started', note: 'n', second: other }; }],
    ['another end of the statement', (s) => { keyOf(s, plain.id).end += 1; }],
    ['another sentence', (s) => { keyOf(s, plain.id).cites = 'later-line'; }],
    ['another reason', (s) => { s.exceptions[exc].reason = 'not-started'; }],
    ['another order of the candidates', (s) => { s.items.find((i) => i.id === plain.id)!.candidates.reverse(); }],
  ];
  for (const [what, change] of changes) assert.match(problems(change).join('\n'), /the set is not the one that was read/, what);
  // the first is what neither a run nor the other checks can tell
  const s = copy(); changes[0][1](s); assert.deepEqual(staticProblems(s, { read: false }), []);
  // the answers were read against the question as a labeller sees it, so another wording is another set
  assert.notEqual(setHash(set, (i, d) => ({ ...question(i, d), prompt: question(i, d).prompt.replace('does not count, and', 'counts, and') })), READ_SET);
});

await test('an exception takes only the reason that fits its answer', () => {
  const fits: Record<string, number> = {};
  for (const [id, e] of Object.entries(set.exceptions)) for (const reason of ['not-started', 'constructor', 'built-in', 'defer-or-go', 'several-values']) {
    const bad = staticProblems({ ...set, exceptions: { ...set.exceptions, [id]: { ...e, reason } } }).filter((p) => p.startsWith(id));
    if (reason === e.reason) assert.deepEqual(bad, []); else if (!bad.length) fits[id] = (fits[id] ?? 0) + 1;
  }
  // the class without a constructor and the deferred call are listed answers too, so `not-started` stays open to them
  assert.ok(Object.values(fits).every((x) => x === 1) && Object.keys(fits).length <= 2, JSON.stringify(fits));
  // a wrong answer cannot be excused by naming a reason that is not about it
  const other = at(plain.candidates.find((c) => at(c) !== keyOf(set, plain.id).truth)!);
  for (const reason of ['constructor', 'built-in', 'defer-or-go', 'several-values'])
    assert.match(problems((s) => { keyOf(s, plain.id).truth = other; s.exceptions[plain.id] = { reason, note: 'n', second: other }; }).join('\n'), new RegExp(`${plain.id}: ${reason} does not fit`));
});

await test('several listed definitions do not point to a listed answer: both halves hold about as many such cases', () => {
  const several = (half: string) => set.items.filter((i) => i.candidates.length > 1 && keyOf(set, i.id).half === half && keyOf(set, i.id).scored !== false).length;
  assert.ok(several('none') >= several('listed'), `${several('none')} without a listed answer, ${several('listed')} with one`);
  const s = copy(); for (const i of s.items) if (keyOf(s, i.id).half === 'none') i.candidates = i.candidates.slice(0, 1);
  assert.match(staticProblems(s).join('\n'), /none: 0 cases list several definitions, fewer than the \d+ with a listed answer/);
});

let sandboxed = 'the key test ran';
await test('a labeller cannot read the answer key: it is in no copy, and readableInSandbox says whether the sandbox hides the committed one', () => {
  const src = path.join(DIR, 'cases', plain.id);
  for (const f of ['key.jsonl', 'exceptions.json', 'items.jsonl']) assert.ok(!fs.readdirSync(src, { recursive: true }).map(String).includes(f));
  if (sandboxWorks() !== 'bwrap') { sandboxed = 'the key test did not run: bubblewrap does not work here'; return; }
  const box = repoCopy(src);
  // a key under /tmp is hidden, as under $HOME; one the sandbox leaves in view must be reported, not assumed hidden
  const hidden = path.join(tmp, 'key.jsonl'); fs.copyFileSync(path.join(DIR, 'key.jsonl'), hidden);
  assert.equal(readableInSandbox(hidden, box), false);
  assert.equal(readableInSandbox('/etc/passwd', box), true);
  assert.equal(readableInSandbox(path.join(box, plain.site.file), box), true);
  // a directory is readable where its names are, and one of the labeller's own programs is
  const own = path.join(tmp, 'own'); fs.mkdirSync(own); fs.writeFileSync(path.join(own, 'x'), 'x');
  assert.deepEqual([readableInSandbox('/etc', box), readableInSandbox(own, box), readableInSandbox(own, box, [own]), readableInSandbox(path.join(own, 'x'), box, [own])], [true, false, true, true]);
  const home = fs.realpathSync(os.homedir()); const here = fs.realpathSync(DIR);
  assert.equal(readableInSandbox(path.join(here, 'key.jsonl'), box), !(here.startsWith(`${home}/`) || here.startsWith('/tmp/')));
});

console.log(`qualify-unjudged: ${n} tests pass (${sandboxed})`);
