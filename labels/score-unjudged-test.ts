#!/usr/bin/env node
// Checks for the scorer of the unjudged-edge question (labels/score-unjudged.ts, #258), on made-up answers: every limit of the
// pass bar and of the pilot's rule at its edge and one past it, and a results file that must not be believed. The numbers are
// written out here, so a changed limit fails. Asks nobody.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DIR, QA, RULES, load, type Item, type Key } from './qualify-unjudged.ts';
import { question } from './questions.ts';
import { agreed, answersOf, mark, passed, pilot, qualify, recompute, type Answers, type Results } from './score-unjudged.ts';

let n = 0;
const test = (name: string, f: () => void) => { f(); n++; console.log(`ok    ${name}`); };
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-score-unjudged-')));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const set = load(); const itemOf = new Map(set.items.map((i) => [i.id, i])); const keyOf = new Map(set.key.map((k) => [k.id, k]));
const at = (c: { file: string; line: number }) => `${c.file}:${c.line}`;
type Half = Key['half']; const HALVES: Half[] = ['listed', 'none'];
/** The first `count` scored cases of a half that fit, on no hard rule unless one is named. */
const pick = (half: Half, count: number, want: { form?: string; lang?: string; rule?: string }) => {
  const ids = set.key.filter((k) => k.half === half && k.scored !== false && k.rule === want.rule).map((k) => itemOf.get(k.id)!)
    .filter((i) => (!want.form || i.form === want.form) && (!want.lang || i.lang === want.lang)).map((i) => i.id);
  assert.ok(ids.length >= count, `${ids.length} cases for ${JSON.stringify({ half, ...want })}`);
  return ids.slice(0, count);
};
/** An answer that reads as wrong: no listed definition where one is right, a listed one where none is. */
const wrong = (id: string) => (keyOf.get(id)!.half === 'listed' ? 'no-call' : at(itemOf.get(id)!.candidates[0]));
const right = (): Answers => new Map(set.key.map((k) => [k.id, k.truth]));
const with_ = (bad: string[], to: (id: string) => string | null = wrong): Answers => { const a = right(); assert.equal(new Set(bad).size, bad.length); for (const id of bad) a.set(id, to(id)); return a; };
const over = (a: Answers) => { const q = qualify(set, a); assert.equal(q.verdict, q.over.length ? 'FAIL' : 'PASS'); return q.over; };

test('the bar: every answer right passes, with 60 cases in each half and the 3 others reported', () => {
  const q = qualify(set, right());
  assert.deepEqual([q.verdict, q.halves.listed.right, q.halves.none.right, q.misses, Object.keys(q.notScored).length], ['PASS', 60, 60, [], 3]);
});

test('the bar: 3 wrong in a half pass and 4 fail, whatever the other half', () => {
  for (const h of HALVES) {
    const four = [...pick(h, 1, { form: 'named', lang: 'python' }), ...pick(h, 1, { form: 'off-line', lang: 'python' }), ...pick(h, 2, { form: 'implicit' })];
    assert.deepEqual(over(with_(four.slice(0, 3))), []);
    assert.deepEqual(over(with_(four)), [`${h}: 4 wrong, at most 3`]);
  }
  // the halves are never pooled: 3 and 3 pass, 4 and 0 fail
  const three = (h: Half) => [...pick(h, 1, { form: 'named', lang: 'python' }), ...pick(h, 2, { form: 'implicit' })];
  assert.deepEqual(over(with_([...three('listed'), ...three('none')])), []);
});

test('the bar: 2 wrong in a form pass and 3 fail, in each form', () => {
  for (const h of HALVES) for (const form of ['named', 'off-line']) {
    const three = ['python', 'javascript', 'go'].flatMap((lang) => pick(h, 1, { form, lang }));
    assert.deepEqual(over(with_(three.slice(0, 2))), []);
    assert.deepEqual(over(with_(three)), [`${h}: 3 wrong of the form ${form}, at most 2`]);
  }
  for (const h of HALVES) { const three = pick(h, 3, { form: 'implicit' }); assert.deepEqual(over(with_(three.slice(0, 2))), []); assert.deepEqual(over(with_(three)), [`${h}: 3 wrong of the form implicit, at most 2`]); }
});

test('the bar: 2 wrong in JavaScript or in Go pass and 3 fail; Python has no limit of its own', () => {
  const three = (h: Half, lang: string) => [...pick(h, 2, { form: 'named', lang }), ...pick(h, 1, { form: 'off-line', lang })];
  for (const h of HALVES) for (const lang of ['javascript', 'go']) {
    assert.deepEqual(over(with_(three(h, lang).slice(0, 2))), []);
    assert.deepEqual(over(with_(three(h, lang))), [`${h}: 3 wrong in ${lang}, at most 2`]);
  }
  for (const h of HALVES) assert.deepEqual(over(with_(three(h, 'python'))), []);
});

test('the bar: 1 wrong on a hard rule passes and 2 fail, for each of the seven', () => {
  assert.equal(Object.keys(RULES).length, 7);
  for (const [rule, { half }] of Object.entries(RULES)) {
    const two = pick(half, 2, { rule });
    assert.deepEqual(over(with_(two.slice(0, 1))), []);
    assert.deepEqual(over(with_(two)), [`${half}: 2 wrong on the rule ${rule}, at most 1`]);
  }
});

test('the bar: 6 without a usable answer in a half pass and 7 fail, whether "cannot tell" or no valid answer', () => {
  for (const h of HALVES) for (const to of ['cannot-tell', null]) {
    const seven = pick(h, 7, { form: 'implicit' });
    assert.deepEqual(over(with_(seven.slice(0, 6), () => to)), []);
    assert.deepEqual(over(with_(seven, () => to)), [`${h}: 7 without a usable answer, at most 6`]);
  }
  // another "none of these" answer than the key's is as little use, and is no wrong one
  const seven = set.key.filter((k) => k.truth === 'no-call' && !k.rule).slice(0, 7).map((k) => k.id);
  assert.deepEqual(over(with_(seven.slice(0, 6), () => 'external')), []);
  assert.deepEqual(over(with_(seven, () => 'external')), ['none: 7 without a usable answer, at most 6']);
});

test('what an answer counts as', () => {
  const l = set.items.find((i) => keyOf.get(i.id)!.half === 'listed' && i.candidates.length > 1)!; const lk = keyOf.get(l.id)!;
  const other = at(l.candidates.find((c) => at(c) !== lk.truth)!);
  assert.deepEqual([lk.truth, other, 'no-call', 'external', 'local', 'other-in-repo', 'cannot-tell', null].map((a) => mark(l, lk, a)), ['right', 'wrong', 'wrong', 'wrong', 'wrong', 'wrong', 'unusable', 'unusable']);
  const o = set.items.find((i) => keyOf.get(i.id)!.truth === 'external' && keyOf.get(i.id)!.scored !== false)!; const ok = keyOf.get(o.id)!;
  assert.deepEqual(['external', at(o.candidates[0]), 'no-call', 'local', 'other-in-repo', 'cannot-tell', null].map((a) => mark(o, ok, a)), ['right', 'wrong', 'unusable', 'unusable', 'unusable', 'unusable', 'unusable']);
});

test('a labeller who always says yes, or never does, fails the half that shows it', () => {
  const always = with_(set.key.filter((k) => k.half === 'none' && k.scored !== false).map((k) => k.id));
  assert.equal(qualify(set, always).halves.none.wrong, 60); assert.equal(qualify(set, always).halves.listed.wrong, 0);
  assert.ok(over(always).every((o) => o.startsWith('none: '))); assert.ok(over(always).length);
  const never = new Map(set.key.map((k) => [k.id, 'no-call'])); assert.ok(over(never).includes('listed: 60 wrong, at most 3'));
});

test('a struck case and one that is not scored count for nobody', () => {
  const four = [...pick('none', 1, { form: 'named', lang: 'python' }), ...pick('none', 1, { form: 'off-line', lang: 'python' }), ...pick('none', 2, { form: 'implicit' })];
  const q = qualify(set, with_(four), [{ id: four[0], cites: 'nothing', note: 'n' }]);
  assert.deepEqual([q.verdict, q.halves.none.cases, q.halves.none.wrong, q.halves.listed.cases], ['PASS', 59, 3, 60]);
  const extra = set.key.filter((k) => k.scored === false).map((k) => k.id);
  const asked = qualify(set, with_(extra)); assert.deepEqual([asked.verdict, asked.misses], ['PASS', []]);
  assert.deepEqual(asked.notScored, Object.fromEntries(extra.map((id) => [id, wrong(id)])));
});

// ---- answer files

const P = 'a'.repeat(64);
const MODEL: Record<string, string> = { opus: 'claude-opus-5-5', sol: 'gpt-6.1-sol', astra: 'gpt-6-astra' };
type Row = Parameters<typeof answersOf>[1][number];
const row = (i: Pick<Item, 'id' | 'candidates'>, who: string, answer: string | null): Row => {
  const base = { id: i.id, labeller: who, model: MODEL[who], deployment: MODEL[who], served_by: [MODEL[who]], protocol: P };
  if (answer === null) return { ...base, ok: false };
  const { letters } = question(i, ''); return { ...base, ok: true, choice: Object.keys(letters).find((l) => letters[l] === answer)!, answer };
};
/** A labeller's file: three failed tries where there is no answer. */
const rowsOf = (items: Item[], who: string, a: Answers) => items.filter((i) => a.has(i.id)).flatMap((i) => (a.get(i.id) === null ? [1, 2, 3].map(() => row(i, who, null)) : [row(i, who, a.get(i.id)!)]));

test('an answer file: 3 tries at most, the first valid answer stands, and nothing in it is of another set, labeller or protocol', () => {
  const [i, j] = set.items; const good = row(i, 'opus', at(i.candidates[0])); const bad = row(i, 'opus', null);
  const read = (rows: Row[], some = false) => { const r = answersOf([i], rows, 'opus', P, some); return [r.answers.get(i.id), r.problems.join('; ')]; };
  const a = at(i.candidates[0]);
  assert.deepEqual(read([good]), [a, '']); assert.deepEqual(read([bad, bad, good]), [a, '']); assert.deepEqual(read([bad, bad, bad]), [null, '']);
  assert.match(read([bad, bad])[1]!, /no valid answer yet, after 2 of 3 tries/); assert.match(read([])[1]!, /after 0 of 3 tries/);
  assert.match(read([bad, bad, bad, good])[1]!, /4 tries, at most 3/); assert.match(read([good, good])[1]!, /asked again after a valid answer/);
  // another model's answer is a failed try
  const other = { ...good, served_by: [MODEL.opus, 'fallback'] };
  assert.match(read([other])[1]!, /after 1 of 3 tries/); assert.deepEqual(read([other, other, other]), [null, '']); assert.deepEqual(read([other, good]), [a, '']);
  // the model is the labeller's own, not whatever the row says of itself; an answer that names no server is nobody's
  for (const x of [{ model: 'gpt-9', deployment: 'gpt-9', served_by: ['gpt-9'] }, { model: undefined }, { deployment: undefined }]) assert.match(read([{ ...good, ...x }])[1]!, /was asked of .*, not claude-opus-5-5/);
  assert.match(read([{ ...good, served_by: [] }])[1]!, /after 1 of 3 tries/); assert.match(read([{ ...good, served_by: undefined }])[1]!, /after 1 of 3 tries/);
  // a row that is not one labelRow writes
  for (const x of [{ ok: 'false' }, { served_by: 'x' }, { choice: 'ZZ', answer: undefined }, { choice: undefined, answer: undefined }, { choice: 'constructor', answer: undefined }]) { const [answer, why] = read([{ ...good, ...x } as any]); assert.equal(answer, undefined); assert.match(why!, /is no row of an answer|does not stand for/); }
  assert.match(read([null as any])[1]!, /is no row of an answer/);
  assert.match(read([{ ...good, labeller: 'sol' }])[1]!, /is sol's/); assert.match(read([{ ...good, protocol: 'b' }])[1]!, /under the protocol b, not a{64}/);
  assert.match(read([{ ...good, protocol: undefined }])[1]!, /under the protocol \(none\)/);
  assert.match(read([good, row(j, 'opus', 'external')])[1]!, /answers no question of this set/);
  assert.match(read([{ ...good, answer: 'external' }])[1]!, /does not stand for external/);
  // a tie-breaker is asked some questions only, and each of those to the end
  assert.deepEqual(read([], true), [undefined, '']); assert.match(read([bad], true)[1]!, /after 1 of 3 tries/);
});

// ---- the pilot

type Edge = { subject: string; repo: string; unread?: string };
const LANG: Record<string, string> = { click: 'python', express: 'javascript', mux: 'go' };
/** One question per edge, whose two candidates are the edge's target and another definition. */
const draw = (edges: Edge[], extra: Record<string, string[]> = {}) => {
  const items = edges.map((e, k): any => ({ id: `u:${k}`, lang: LANG[e.repo], repo: `w-${e.repo}/repo`, site: { file: 'm.py', line: k + 1, name: 'f' }, form: 'named',
    candidates: [{ file: 'm.py', line: 900, kind: 'function' }, { file: 'm.py', line: 901, kind: 'function' }], meta: { target: e.repo, edges: [{ subject: e.subject, target: 'm.py:900', reason: 'no-scip-ref', ...(e.unread ? { unread: e.unread } : {}) }] } }));
  const jsonl = items.map((i) => `${JSON.stringify(i)}\n`).join(''); const subjects: Record<string, any> = {};
  for (const e of edges) { const c = ((subjects[e.subject] ??= {})[e.repo] ??= { language: LANG[e.repo], unaligned: 0, sampled: 0 }); c.unaligned++; c.sampled++; }
  for (const [s, repos] of Object.entries(extra)) for (const r of ((subjects[s] ??= {}), repos)) subjects[s][r] = { language: LANG[r], unaligned: 0, sampled: 0 };
  return { items, jsonl, frame: { schema: 'graph-assay/unjudged-frame@1', method: 'labels/UNJUDGED.md', run: 'dev', seed: '258', n: 100, min: 10, itemsSha256: createHash('sha256').update(jsonl).digest('hex'), subjects } };
};
const edges = (subject: string, repo: string, count: number, unread?: string): Edge[] => Array.from({ length: count }, () => ({ subject, repo, ...(unread ? { unread } : {}) }));
/** Two labellers who agree that the target is right, but for the questions of `split`, which stay without a result. */
const answered = (items: any[], split: number[] = []) => { const m = (v: string): Answers => new Map(items.map((i, k) => [i.id, split.includes(k) ? v : 'm.py:900'])); return { first: [m('external'), m('no-call')] as [Answers, Answers], tie: new Map(split.map((k) => [items[k].id, 'local'])) as Answers }; };
const run = (d: ReturnType<typeof draw>, split: number[] = []) => { const a = answered(d.items, split); const r = pilot(d.items, d.frame, a.first, a.tie); assert.deepEqual(r.problems, []); return r; };

test('an answer file: a failed try holds no answer', () => {
  const i = set.items[0]; const r = row(i, 'opus', keyOf.get(i.id)!.truth);
  for (const bad of [{ ...r, ok: false }, { ...r, ok: false, choice: undefined }, { ...r, ok: false, answer: undefined }]) assert.match(answersOf([i], [bad as any, r], 'opus', P).problems.join(), /is a failed try that holds an answer/);
});

test('two of three: the answer two labellers give, never "cannot tell"', () => {
  assert.equal(agreed(['x', 'x']), 'x'); assert.equal(agreed(['x', 'y']), null); assert.equal(agreed(['x', 'y', 'y']), 'y'); assert.equal(agreed(['x', 'y', 'x']), 'x');
  assert.equal(agreed(['cannot-tell', 'cannot-tell']), null); assert.equal(agreed([null, null, null]), null); assert.equal(agreed([null, 'x', 'x']), 'x');
  assert.equal(agreed(['external', 'no-call', 'local']), null);
});

test('the pilot: 20% without a result keep the estimate, one more edge makes it a range', () => {
  const d = draw(edges('t', 'click', 10));
  assert.deepEqual([run(d, [0, 1]).verdict, run(d, [0, 1]).tools.t.why], ['PASS', []]);
  assert.deepEqual([run(d, [0, 1, 2]).verdict, run(d, [0, 1, 2]).tools.t.why], ['FAIL', ['3 of 10 sampled edges without a result, more than 20%']]);
  const big = draw(edges('t', 'click', 101)); const first = (k: number) => Array.from({ length: k }, (_, x) => x);
  assert.equal(run(big, first(20)).verdict, 'PASS'); assert.equal(run(big, first(21)).verdict, 'FAIL'); // 21 of 101 is 20.8%
});

test('the pilot: an edge that is never read counts as without a result, whatever its answer', () => {
  const d = (unread: number) => draw([...edges('t', 'click', unread, 'unnamed'), ...edges('t', 'click', 10 - unread)]);
  assert.equal(run(d(2)).verdict, 'PASS'); const r = run(d(3)); assert.equal(r.verdict, 'FAIL'); assert.deepEqual([r.tools.t.unread, r.tools.t.unresolved, r.tools.t.right], [3, 3, 7]);
  assert.equal(run(d(2), [9]).verdict, 'FAIL'); // two never read and one without an agreed answer
});

test('the pilot: each tool on its own, so one that does well hides none that does not', () => {
  const r = run(draw([...edges('good', 'click', 90), ...edges('bad', 'click', 10)]), [90, 91, 92]);
  assert.equal(r.verdict, 'FAIL'); assert.deepEqual([r.tools.good.estimate, r.tools.bad.estimate], [true, false]);
});

test('the pilot: a language over the limit is reported and decides nothing', () => {
  const r = run(draw([...edges('t', 'click', 20), ...edges('t', 'express', 5)]), [20, 21]);
  assert.equal(r.verdict, 'PASS'); assert.deepEqual([r.tools.t.languages.javascript.estimate, r.tools.t.languages.python.estimate], [false, true]);
  assert.deepEqual([r.tools.t.repos.express.estimate, r.tools.t.repos.click.estimate], [false, true]);
});

test('the pilot: a repository without one result has no rate, so the tool has a range only; one without unjudged edges is fine', () => {
  const d = draw([...edges('t', 'click', 40), ...edges('t', 'express', 1)], { t: ['mux'] });
  assert.equal(run(d).verdict, 'PASS'); assert.equal(run(d).tools.t.repos.mux.estimate, true);
  const r = run(d, [40]); assert.deepEqual([r.verdict, r.tools.t.why], ['FAIL', ['no sampled edge of express has a result']]);
});

test('the pilot: a tool with no repository in the draw has nothing to estimate', () => {
  const r = run(draw(edges('t', 'click', 10), { gone: [] })); assert.deepEqual([r.verdict, r.tools.t.estimate, r.tools.gone.why], ['FAIL', true, ['no repository of it is in the draw']]);
});

test('the pilot: the third labeller decides where the first two differ, either way', () => {
  const d = draw(edges('t', 'click', 1));
  const one = (v: string): Answers => new Map([['u:0', v]]);
  const said = (a: string, b: string, c: string) => { const { t } = pilot(d.items, d.frame, [one(a), one(b)], one(c)).tools; return t.right ? 'right' : t.wrong ? 'wrong' : 'unresolved'; };
  assert.deepEqual([said('m.py:900', 'external', 'm.py:900'), said('external', 'm.py:900', 'm.py:900'), said('m.py:900', 'external', 'external'), said('m.py:900', 'external', 'local')], ['right', 'right', 'wrong', 'unresolved']);
});

test('the pilot: an answer is right when it is the definition the edge links, and any other agreed one is wrong', () => {
  const d = draw(edges('t', 'click', 4)); const a: Answers = new Map([['u:0', 'm.py:900'], ['u:1', 'm.py:901'], ['u:2', 'no-call'], ['u:3', 'external']]);
  const r = pilot(d.items, d.frame, [a, a], new Map()); assert.deepEqual([r.tools.t.right, r.tools.t.wrong, r.tools.t.unresolved, r.problems], [1, 3, 0, []]);
});

test('the pilot: the third labeller is needed exactly where the first two differ and one of them has an answer', () => {
  const d = draw(edges('t', 'click', 1));
  const need = (a: string | null, b: string | null) => pilot(d.items, d.frame, [new Map([['u:0', a]]), new Map([['u:0', b]])], new Map()).problems.length;
  assert.deepEqual([need('external', 'external'), need('external', 'local'), need('external', 'cannot-tell'), need(null, 'external'), need('cannot-tell', null), need('cannot-tell', 'cannot-tell')], [0, 1, 1, 1, 0, 0]);
  // no answer to a question whose edges are all never read is used, so none is missing
  const u = draw(edges('t', 'click', 1, 'unnamed')); assert.deepEqual(pilot(u.items, u.frame, [new Map([['u:0', 'external']]), new Map([['u:0', 'local']])], new Map()).problems, []);
});

test('the pilot: a draw that does not mark what is never read is refused, as one from before the rule', () => {
  for (const [name, why] of [['a function without a name', 'unnamed'], ['__init__', 'constructor'], ['constructor', 'constructor'], ['__new__', 'constructor']]) {
    const d = draw([...edges('t', 'click', 9), ...edges('t', 'click', 1, why)]); d.items[9].site.name = name; assert.deepEqual(run(d).problems, []);
    delete d.items[9].meta.edges[0].unread; const a = answered(d.items);
    assert.deepEqual(pilot(d.items, d.frame, a.first, a.tie).problems, [`u:9: an edge of t is not marked as never read (${why}): the draw is not one of this sampler`]);
  }
});

test('the pilot: questions that are not the ones its frame counts are refused', () => {
  const d = draw(edges('t', 'click', 3)); const a = answered(d.items);
  assert.match(pilot(d.items.slice(1), d.frame, a.first, a.tie).problems.join(), /t on click: the questions hold 2 sampled edges, the frame 3/);
  d.items[0].meta.edges[0].subject = 'u'; assert.match(pilot(d.items, d.frame, a.first, a.tie).problems.join(), /no sample of u on click/);
});

// ---- the results file

let dirs = 0;
const put = (dir: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const lines = (rows: object[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
const cli = (...args: string[]) => { const r = spawnSync(process.execPath, [path.join(QA, 'labels', 'score-unjudged.ts'), ...args], { encoding: 'utf8', timeout: 60_000 }); return { status: r.status, out: r.stdout + r.stderr }; };
const pilotDraw = draw([...edges('t', 'click', 10), ...edges('t', 'express', 10)]);
/** A results file of three labellers that pass and a pilot in which the third decided two questions. */
const made = (change: (r: any) => void = () => {}, answers: Record<string, Answers> = {}) => {
  const dir = path.join(tmp, `r${++dirs}`); const file = path.join(dir, 'results.json'); const a = answered(pilotDraw.items, [0, 1]);
  const r: any = { protocol: P, qualification: {}, pilot: { items: { file: 'pilot/items.jsonl' }, frame: { file: 'pilot/frame.json' }, labellers: ['opus', 'sol'], tiebreak: 'astra', answers: {} } };
  for (const who of ['opus', 'sol', 'astra']) { r.qualification[who] = { file: `answers/${who}.jsonl` }; put(dir, `answers/${who}.jsonl`, lines(rowsOf(set.items, who, answers[who] ?? right()))); }
  put(dir, 'pilot/items.jsonl', pilotDraw.jsonl); put(dir, 'pilot/frame.json', JSON.stringify(pilotDraw.frame));
  for (const [who, m] of [['opus', a.first[0]], ['sol', a.first[1]], ['astra', a.tie]] as const) { r.pilot.answers[who] = { file: `pilot/${who}.jsonl` }; put(dir, `pilot/${who}.jsonl`, lines(rowsOf(pilotDraw.items, who, m))); }
  change(r); put(dir, 'results.json', JSON.stringify(r)); return { dir, file };
};
const problems = (file: string, draft = false) => recompute(JSON.parse(fs.readFileSync(file, 'utf8')) as Results, path.dirname(file), { draft }).problems.join('\n');
const done = (...a: Parameters<typeof made>) => { const m = made(...a); const { results, problems: p } = recompute(JSON.parse(fs.readFileSync(m.file, 'utf8')), m.dir, { draft: true }); assert.deepEqual(p, []); fs.writeFileSync(m.file, JSON.stringify(results)); return m; };
const edit = (file: string, f: (r: any) => void) => { const r = JSON.parse(fs.readFileSync(file, 'utf8')); f(r); fs.writeFileSync(file, JSON.stringify(r)); };

test('a results file: a draft is filled in once, then holds; a draft alone does not count', () => {
  const { file } = made(); assert.match(problems(file), /do not say what their answer files give/);
  const w = cli(file, '--write'); assert.equal(w.status, 0, w.out); assert.match(w.out, /opus: PASS[^]*pilot: PASS/);
  const again = cli(file); assert.equal(again.status, 0, again.out); assert.match(again.out, /the results are what their files give/);
  assert.deepEqual(passed(file), ['opus', 'sol', 'astra']);
});

test('a results file: any changed file, hash, score or verdict is refused', () => {
  for (const f of ['answers/opus.jsonl', 'pilot/items.jsonl', 'pilot/frame.json', 'pilot/astra.jsonl']) {
    const { dir, file } = done(); fs.appendFileSync(path.join(dir, f), '\n');
    assert.match(problems(file), new RegExp(`${f} hashes to [0-9a-f]{64}, and the results record`)); assert.throws(() => passed(file), /does not hold/);
    assert.match(problems(file, true), /and the results record/); // --write does not take the new hash either
    const before = fs.readFileSync(file, 'utf8'); assert.equal(cli(file, '--write').status, 1); assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
  for (const [change, why] of [
    [(r: any) => { r.qualification.opus.halves.none.wrong = 1; }, /qualification\.opus\.halves\.none\.wrong: the results say 1, and the files give 0/],
    [(r: any) => { r.qualification.opus.misses = [{ id: 'x', answer: null }]; }, /qualification\.opus\.misses: the results say/],
    [(r: any) => { r.pilot.tools.t.right++; }, /pilot\.tools\.t\.right: the results say/], [(r: any) => { r.pilot.verdict = 'FAIL'; }, /pilot\.verdict: the results say "FAIL"/],
    [(r: any) => { r.note = 'x'; }, /note: the files give no such field/], [(r: any) => { delete r.struck; }, /do not say what their answer files give/],
    [(r: any) => { delete r.qualification.opus.sha256; }, /leaves out sha256/], [(r: any) => { delete r.pilot.answers.sol.sha256; }, /leaves out answers\.sol\.sha256/],
  ] as [(r: any) => void, RegExp][]) { const { file } = done(); edit(file, change); assert.match(problems(file), why); }
  for (const [change, why] of [
    [(r: any) => { r.set = 'b'.repeat(64); }, /about the case set b/], [(r: any) => { r.schema = 'x'; }, /the schema is x/], [(r: any) => { r.protocol = 'b'.repeat(64); }, /asked under the protocol a+, not b+/],
    [(r: any) => { r.protocol = undefined; }, /is not a sha256/], [(r: any) => { r.qualification.opus.sha256 = 'b'.repeat(64); }, /and the results record b+/],
  ] as [(r: any) => void, RegExp][]) { const { file } = done(); edit(file, change); assert.match(problems(file), why); }
});

test('a results file: --write fills gaps and replaces nothing that is recorded', () => {
  const refuses = (file: string, why: RegExp) => { const before = fs.readFileSync(file, 'utf8'); const w = cli(file, '--write'); assert.equal(w.status, 1, w.out); assert.match(w.out, why); assert.equal(fs.readFileSync(file, 'utf8'), before); };
  const changed = done(); edit(changed.file, (r) => { r.qualification.sol.verdict = 'FAIL'; r.note = 'x'; });
  refuses(changed.file, /qualification\.sol\.verdict: the results say "FAIL", and the files give "PASS"[^]*note: the files give no such field/);
  // a changed answer file with its hash deleted: the scores beside it still speak against it, and a score needs a hash
  const { dir, file } = done(); const id = pick('none', 1, { form: 'implicit' })[0];
  put(dir, 'answers/opus.jsonl', lines(rowsOf(set.items, 'opus', with_([id])))); edit(file, (r) => { delete r.qualification.opus.sha256; });
  refuses(file, /qualification\.opus records scores and leaves out sha256/);
  // the same for whatever else a score rests on, where the scores would not show the change: a block with a score is whole
  const parts: [string, (r: any) => void, string][] = [
    ['pilot/sol.jsonl', (r) => { delete r.pilot.answers.sol.sha256; }, 'pilot records scores and leaves out answers\\.sol\\.sha256'],
    ['pilot/frame.json', (r) => { delete r.pilot.frame.sha256; }, 'pilot records scores and leaves out frame\\.sha256'],
    ['pilot/items.jsonl', (r) => { delete r.pilot.items.sha256; }, 'pilot records scores and leaves out items\\.sha256'],
    ['pilot/sol.jsonl', (r) => { delete r.pilot.answers.sol; }, 'sol: "" is not a file beside the results'], ['pilot/sol.jsonl', (r) => { delete r.pilot.answers.sol.sha256; delete r.pilot.verdict; }, 'pilot records scores and leaves out answers\\.sol\\.sha256, verdict'],
    ['', (r) => { delete r.set; }, 'scores are recorded without the case set they are about'], ['', (r) => { delete r.pilot; delete r.set; }, 'scores are recorded without the case set'],
    ['', (r) => { delete r.qualification.sol.misses; }, 'qualification\\.sol records scores and leaves out misses'],
  ];
  for (const [f, change, why] of parts) {
    const m = done(); edit(m.file, change);
    // question 0 has no result either way, so no count in the pilot moves
    if (f === 'pilot/sol.jsonl') { const a = answered(pilotDraw.items, [0, 1]).first[1]; a.set('u:0', 'cannot-tell'); put(m.dir, f, lines(rowsOf(pilotDraw.items, 'sol', a))); }
    if (f === 'pilot/frame.json') put(m.dir, f, JSON.stringify({ ...pilotDraw.frame, run: 'other' }));
    refuses(m.file, new RegExp(why));
  }
  // any one score left beside the file is enough
  for (const k of ['verdict', 'over', 'halves', 'misses', 'notScored']) { const m = done(); edit(m.file, (r) => { r.qualification.sol = { file: r.qualification.sol.file, [k]: r.qualification.sol[k] }; }); refuses(m.file, /qualification\.sol records scores and leaves out sha256/); }
  for (const k of ['verdict', 'tools']) { const m = done(); edit(m.file, (r) => { delete r.pilot.items.sha256; for (const x of ['verdict', 'tools']) if (x !== k) delete r.pilot[x]; }); refuses(m.file, /pilot records scores and leaves out items\.sha256/); }
  // a strike changes scores: the ones recorded before it have to be taken out by hand, so the change shows
  const four = [...pick('none', 1, { form: 'named', lang: 'python' }), ...pick('none', 1, { form: 'off-line', lang: 'python' }), ...pick('none', 2, { form: 'implicit' })];
  const alone = done((r) => { delete r.pilot; }, { sol: with_(four) }); edit(alone.file, (r) => { r.struck = [{ id: four[0], cites: 'nothing', note: 'n' }]; });
  refuses(alone.file, /qualification\.sol\.verdict: the results say "FAIL", and the files give "PASS"/);
  edit(alone.file, (r) => { for (const [k, q] of Object.entries<any>(r.qualification)) r.qualification[k] = { file: q.file, sha256: q.sha256 }; });
  assert.equal(cli(alone.file, '--write').status, 0); assert.deepEqual(passed(alone.file), ['opus', 'sol', 'astra']);
});

test('a results file: a case set that is not the one that was read counts for nothing', () => {
  const { file, dir } = done(); const other = structuredClone(set); other.key[0].end++;
  assert.match(recompute(JSON.parse(fs.readFileSync(file, 'utf8')), dir, { set: other }).problems.join('\n'), /the case set: the set is not the one that was read/);
});

test('a results file: what is no results file, or lists none, is refused with a reason and not a crash', () => {
  const draft = (f: (r: any) => void) => problems(made(f).file, true); const shape = /^(the struck cases: not in their form: .*|the pilot's questions: pilot\/items\.jsonl: row 1 is no question|the pilot's frame: pilot\/frame\.json: the counts of t on click .*)$/m;
  for (const struck of ['x', {}, [null]]) assert.match(draft((r) => { r.struck = struck; }), shape);
  for (const [f, text] of [['pilot/items.jsonl', 'null\n'], ['pilot/items.jsonl', '3\n'], ['pilot/frame.json', JSON.stringify({ ...pilotDraw.frame, subjects: { t: { click: null } } })]]) { const m = made(); put(m.dir, f, text); assert.match(problems(m.file, true), shape); }
  for (const text of ['null', '3', '[]', '{bad', '']) { const m = made(); put(m.dir, 'results.json', text); const w = cli(m.file, '--write'); assert.equal(w.status, 1); assert.match(w.out, /^PROBLEM /m); assert.doesNotMatch(w.out, /at .*score-unjudged\.ts/); assert.equal(fs.readFileSync(m.file, 'utf8'), text); }
  { const m = made(); put(m.dir, 'results.json', '{bad'); assert.throws(() => passed(m.file), /does not hold:\n.*JSON/); }
  // a score that is there and is no score
  for (const [change, why] of [[(r: any) => { r.pilot.tools = null; }, /pilot\.tools: the results say null/], [(r: any) => { r.qualification.opus.halves = null; }, /qualification\.opus\.halves: the results say null/]] as [(r: any) => void, RegExp][]) { const m = done(); edit(m.file, change); assert.match(problems(m.file, true), why); }
  // a field nobody knows is named as that, also in a draft
  assert.equal(draft((r) => { r.qualification.opus.note = 'n'; }), 'qualification.opus.note: the files give no such field');
  assert.equal(draft((r) => { r.pilot.verdct = 'PASS'; }), 'pilot.verdct: the files give no such field');
});

test('a results file: each defect is named with its file, once, and hides no other', () => {
  const said = (change: (r: any) => void, files: Record<string, string> = {}) => { const m = made(change); for (const [f, text] of Object.entries(files)) put(m.dir, f, text); return problems(m.file, true).split('\n'); };
  const none = () => {};
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const frameOf = (o: object) => JSON.stringify({ ...pilotDraw.frame, ...o });
  const one = (got: string[], why: RegExp) => { assert.equal(got.length, 1, got.slice(0, 5).join('\n')); assert.match(got[0], why); };
  // a file that is missing, or has one broken line: no question of it is said to lack an answer, and nobody has failed
  one(said((r) => { r.qualification.opus.file = 'gone'; }), /^opus: gone: ENOENT/);
  one(said(none, { 'answers/opus.jsonl': lines(rowsOf(set.items, 'opus', right())).slice(0, -9) }), /^opus: answers\/opus\.jsonl: .*JSON/);
  one(said(none, { 'pilot/sol.jsonl': '{bad\n' }), /^sol: pilot\/sol\.jsonl: .*JSON/);
  const cut = `${pilotDraw.jsonl}{bad\n`; one(said(none, { 'pilot/items.jsonl': cut, 'pilot/frame.json': frameOf({ itemsSha256: hash(cut) }) }), /^the pilot's questions: pilot\/items\.jsonl: .*JSON/);
  { const m = made((r) => { r.qualification.opus.file = 'gone'; }); assert.doesNotMatch(cli(m.file).out, /opus: FAIL/); }
  // a frame with one bad count is said to have that, and not another hash, seed or size
  for (const cell of [null, { language: 'python', sampled: 10 }, { language: 'python', sampled: 10, unaligned: '10' }, { language: 'python', sampled: 10, unaligned: 9 }, { sampled: 10, unaligned: 10 }, { language: 'python', sampled: '10', unaligned: 10 }, { language: 'python', sampled: -1, unaligned: 10 }]) {
    const subjects = structuredClone(pilotDraw.frame.subjects) as any; subjects.t.click = cell; one(said(none, { 'pilot/frame.json': frameOf({ subjects }) }), /^the pilot's frame: pilot\/frame\.json: the counts of t on click /);
  }
  one(said(none, { 'pilot/frame.json': frameOf({ subjects: { t: null } }) }), /^the pilot's frame: pilot\/frame\.json: t names no repositories$/);
  // what does not follow from the missing file is still said
  const two = said((r) => { r.pilot.items.file = 'gone'; r.pilot.answers.sol.file = 'gone too'; }); assert.equal(two.length, 2); assert.match(two.join(), /questions: gone: ENOENT.*sol: gone too: ENOENT/);
  const old = structuredClone(pilotDraw.items) as any[]; old[3].site.name = 'a function without a name'; const text = lines(old);
  const draws = said((r) => { r.pilot.answers.sol.file = 'gone'; }, { 'pilot/items.jsonl': text, 'pilot/frame.json': frameOf({ itemsSha256: hash(text) }) });
  assert.equal(draws.length, 2); assert.match(draws.join(), /sol: gone: ENOENT.*not marked as never read \(unnamed\)/);
  { const m = done(); edit(m.file, (r) => { delete r.qualification.opus.sha256; r.pilot.frame.file = 'gone'; }); assert.match(problems(m.file, true), /frame: gone: ENOENT[^]*qualification\.opus records scores and leaves out sha256/); }
  const both = said((r) => { r.protocol = 'x'; r.struck = [null]; }); assert.equal(both.length, 2); assert.match(both.join(), /is not a sha256.*the struck cases: not in their form/);
  assert.match(said((r) => { delete r.pilot; r.qualification.opus.file = 3; }).join(), /^opus: 3 is not a file beside the results$/);
  { const m = made(); put(m.dir, 'results.json', ''); assert.match(cli(m.file).out, /^PROBLEM results\.json: /m); }
});

test('a results file: a FAIL cannot be recorded as a PASS, and lets nobody on to the pilot', () => {
  const four = [...pick('none', 1, { form: 'named', lang: 'python' }), ...pick('none', 1, { form: 'off-line', lang: 'python' }), ...pick('none', 2, { form: 'implicit' })];
  const alone = done((r) => { delete r.pilot; }, { sol: with_(four) });
  assert.deepEqual(passed(alone.file), ['opus', 'astra']);
  edit(alone.file, (r) => { r.qualification.sol.verdict = 'PASS'; r.qualification.sol.over = []; }); assert.match(problems(alone.file), /qualification\.sol\.verdict: the results say "PASS", and the files give "FAIL"/);
  for (const who of ['opus', 'sol', 'astra']) assert.match(problems(made(undefined, { [who]: with_(four) }).file, true), new RegExp(`the pilot: ${who} has not passed`));
});

test('a results file: files elsewhere, a file that is a link, an unknown labeller, one file for two', () => {
  const draft = (f: (r: any) => void) => problems(made(f).file, true);
  assert.match(draft((r) => { r.qualification.opus.file = '../r1/answers/opus.jsonl'; }), /is not a file beside the results/);
  assert.match(draft((r) => { r.qualification.opus.file = path.join(DIR, 'key.jsonl'); }), /is not a file beside the results/);
  assert.match(draft((r) => { delete r.pilot; r.qualification.opus.file = 'answers/gone.jsonl'; }), /^opus: answers\/gone\.jsonl: ENOENT[^\n]*$/);
  for (const x of [null, 'x', 3]) assert.match(draft((r) => { r.qualification.opus = x; }), /^opus: "" is not a file beside the results$/);
  // the same for the pilot's files: the one that is missing is named, and nothing that only follows from it
  for (const [f, what] of [['items', 'the pilot\'s questions'], ['frame', 'the pilot\'s frame']]) assert.match(draft((r) => { r.pilot[f].file = 'gone'; }), new RegExp(`^${what}: gone: ENOENT[^\\n]*$`));
  for (const who of ['opus', 'sol', 'astra']) assert.match(draft((r) => { r.pilot.answers[who].file = 'gone'; }), new RegExp(`^${who}: gone: ENOENT[^\\n]*$`));
  assert.match(draft((r) => { r.qualification.me = { file: 'answers/opus.jsonl' }; }), /no labeller is called me/);
  assert.match(draft((r) => { r.qualification.sol.file = 'answers/opus.jsonl'; }), /is opus's/);
  const { dir, file } = done(); const f = path.join(dir, 'answers', 'opus.jsonl'); const away = path.join(tmp, 'away.jsonl'); fs.renameSync(f, away); fs.symlinkSync(away, f);
  assert.match(problems(file), /is reached through a link/);
});

test('a results file: the pilot needs two labellers of different families, a third, and the questions its frame is of', () => {
  const draft = (f: (r: any) => void) => problems(made(f).file, true);
  assert.match(draft((r) => { r.pilot.labellers = ['sol', 'astra']; r.pilot.tiebreak = 'opus'; }), /sol and astra are of one family/);
  for (const f of [(r: any) => { r.pilot.labellers = ['opus']; }, (r: any) => { r.pilot.tiebreak = 'sol'; }, (r: any) => { delete r.pilot.tiebreak; }, (r: any) => { delete r.pilot.labellers; }]) assert.match(draft(f), /two labellers and a third/);
  assert.match(draft((r) => { delete r.pilot.answers.astra; }), /u:0: the first two labellers differ, and the third was not asked/);
  assert.match(draft((r) => { r.pilot.answers.sol = r.pilot.answers.opus; }), /is opus's/);
  assert.match(draft((r) => { r.pilot.answers['kimi-k3'] = r.pilot.answers.opus; }), /kimi-k3 is not one of its labellers/);
  const { dir, file } = made(); put(dir, 'pilot/items.jsonl', pilotDraw.jsonl.replace('"line":1,', '"line":7,')); assert.match(problems(file, true), /the frame is of the questions/);
  for (const [k, v] of Object.entries({ seed: '259', n: 10, min: 1, schema: 'x', method: 'y' })) {
    const other = made(); put(other.dir, 'pilot/frame.json', JSON.stringify({ ...pilotDraw.frame, [k]: v })); assert.match(problems(other.file, true), new RegExp(`the frame's ${k} is "?${v}"?, not `));
  }
  for (const f of ['null', '3', '{}', '{"subjects":null}', '{"subjects":{"t":null}}', 'x']) { const other = made(); put(other.dir, 'pilot/frame.json', f); assert.match(problems(other.file, true), /^the pilot's frame: pilot\/frame\.json: (is no frame|names no tools|t names no repositories|.*JSON.*)$/m); }
  // one question twice, in a frame that counts it twice
  const two = pilotDraw.jsonl.split('\n')[5]; const twice = `${pilotDraw.jsonl}${two}\n`; const frame = structuredClone(pilotDraw.frame); frame.subjects.t.click.sampled++; frame.subjects.t.click.unaligned++; frame.itemsSha256 = createHash('sha256').update(twice).digest('hex');
  put(dir, 'pilot/items.jsonl', twice); put(dir, 'pilot/frame.json', JSON.stringify(frame)); assert.equal(problems(file, true), 'the pilot: a question is listed twice');
});

test('a results file: a case is struck by name, once, for a rule and with a reason', () => {
  const id = pick('none', 1, { form: 'implicit' })[0]; const draft = (struck: any[]) => problems(made((r) => { r.struck = struck; }).file, true); const ok = { id, cites: 'nothing', note: 'why' };
  assert.equal(draft([ok]), '');
  assert.match(draft([ok, ok]), /listed twice/); assert.match(draft([{ ...ok, note: ' ' }]), /no note/); assert.match(draft([{ ...ok, cites: 'taste' }]), /no rule is called taste/);
  const py = pick('none', 1, { form: 'named', lang: 'python' })[0]; assert.equal(draft([{ ...ok, id: py, cites: 'go-type' }]), `struck: ${py}: its question does not hold the rule go-type`);
  assert.match(draft([{ ...ok, id: 'x' }]), /x is no scored case/); assert.match(draft([{ ...ok, id: set.key.find((k) => k.scored === false)!.id }]), /is no scored case/);
});

// ---- what is said about a file that cannot be judged (review of #328)

test('a results file: a qualification that is not finished is said to be that, and is no FAIL', () => {
  for (const kept of [100, 0]) {
    const m = made(); put(m.dir, 'answers/opus.jsonl', lines(rowsOf(set.items, 'opus', right()).slice(0, kept)));
    const { out, status } = cli(m.file, '--write'); assert.equal(status, 1); assert.match(out, /^opus: not finished$/m); assert.doesNotMatch(out, /opus: FAIL|opus has not passed/); assert.match(out, /^sol: PASS$/m);
    assert.match(out, /^PROBLEM opus, \S+: no valid answer yet, after 0 of 3 tries$/m); assert.throws(() => passed(m.file), /no valid answer yet/);
  }
  assert.doesNotMatch(cli(made((r) => { r.qualification.opus.file = 'gone'; }).file).out, /not finished/); // nobody knows
  // three failed tries are an end: that labeller is judged
  const seven = pick('none', 7, { form: 'implicit' }); assert.match(cli(made(undefined, { opus: with_(seven, () => null) }).file).out, /^opus: FAIL \(none: 7 without/m);
});

test('a results file: a pilot that is not finished is said to be that, and has no verdict', () => {
  const cut = (who: string) => { const m = made(); const f = path.join(m.dir, `pilot/${who}.jsonl`); fs.writeFileSync(f, `${fs.readFileSync(f, 'utf8').split('\n').slice(0, 1).join('\n')}\n`); return m; };
  for (const [m, why] of [[cut('opus'), /PROBLEM opus, u:1: no valid answer yet/], [cut('astra'), /PROBLEM the pilot: u:1: the first two labellers differ, and the third was not asked/], [made((r) => { delete r.pilot.answers.astra; }), /PROBLEM the pilot: u:0: the first two labellers differ/]] as const) {
    const { out, status } = cli(m.file, '--write'); assert.equal(status, 1); assert.match(out, /^pilot: not finished$/m); assert.doesNotMatch(out, /pilot: (PASS|FAIL)|opus: not finished/); assert.match(out, why);
  }
  // also where no disagreement shows it: the first two stopped at the same question, or the third has tries left
  const both = made(); for (const who of ['opus', 'sol']) { const f = path.join(both.dir, `pilot/${who}.jsonl`); fs.writeFileSync(f, `${fs.readFileSync(f, 'utf8').split('\n').slice(0, 5).join('\n')}\n`); }
  const third = made(); put(third.dir, 'pilot/astra.jsonl', lines([row(pilotDraw.items[0], 'astra', 'local'), row(pilotDraw.items[1], 'astra', null)]));
  for (const m of [both, third]) assert.match(cli(m.file).out, /^pilot: not finished$/m);
  // a file that is missing or broken is that, and says nothing of how far the asking got
  assert.doesNotMatch(cli(made((r) => { r.pilot.answers.sol.file = 'gone'; }).file).out, /not finished/);
});

test('a results file: a deleted hash or set is named also where the entry\'s own files cannot be read', () => {
  const said = (change: (r: any) => void) => { const m = done(); edit(m.file, change); return problems(m.file, true); };
  assert.match(said((r) => { r.qualification.opus.file = 'gone'; delete r.qualification.opus.sha256; }), /opus: gone: ENOENT[^]*qualification\.opus records scores and leaves out sha256$/);
  assert.match(said((r) => { r.pilot.items.file = 'gone'; delete r.pilot.frame.sha256; }), /questions: gone: ENOENT[^]*pilot records scores and leaves out frame\.sha256$/);
  assert.match(said((r) => { r.pilot.items.file = 'gone'; delete r.pilot.answers.sol.sha256; delete r.pilot.tools; }), /pilot records scores and leaves out answers\.sol\.sha256, tools$/);
  assert.match(said((r) => { delete r.pilot; for (const q of Object.values<any>(r.qualification)) q.file = 'gone'; delete r.set; }), /scores are recorded without the case set they are about$/);
  // an entry that is missing is named once, by the reading of it
  assert.doesNotMatch(said((r) => { r.pilot.items.file = 'gone'; delete r.pilot.answers.sol; delete r.pilot.frame; }), /leaves out/);
  // a draft records no score, so nothing is missing from it
  const m = made((r) => { r.qualification.opus.file = 'gone'; r.pilot.items.file = 'gone'; }); assert.doesNotMatch(problems(m.file, true), /records scores|recorded without/);
});

test('a results file: a draw that does not mark what is never read is refused also without its frame', () => {
  const old = structuredClone(pilotDraw.items) as any[]; old[3].site.name = 'a function without a name';
  for (const frame of ['{bad', null]) {
    const m = made(); put(m.dir, 'pilot/items.jsonl', lines(old)); if (frame === null) fs.rmSync(path.join(m.dir, 'pilot/frame.json')); else put(m.dir, 'pilot/frame.json', frame);
    const got = problems(m.file, true).split('\n'); assert.equal(got.length, 2); assert.match(got[0], /^the pilot's frame: /); assert.match(got[1], /^the pilot: u:3: an edge of t is not marked as never read \(unnamed\)/);
  }
});

test('a results file: a row of the draw that the sampler does not write is no question', () => {
  const said = (f: (i: any) => void) => {
    const items = structuredClone(pilotDraw.items) as any[]; f(items[2]); const text = lines(items); const m = made(); put(m.dir, 'pilot/items.jsonl', text);
    put(m.dir, 'pilot/frame.json', JSON.stringify({ ...pilotDraw.frame, itemsSha256: createHash('sha256').update(text).digest('hex') })); return problems(m.file, true);
  };
  assert.equal(said(() => {}), '');
  const many = (n: number) => Array.from({ length: n }, (_, k) => ({ file: 'm.py', line: 900 + k, kind: 'function' }));
  assert.doesNotMatch(said((i) => { i.candidates = many(21); }), /no question/); // the most there are letters for
  const no: Record<string, (i: any) => void> = {
    'no id': (i) => { delete i.id; }, 'no name': (i) => { delete i.site.name; }, 'no site': (i) => { delete i.site; }, 'no form': (i) => { delete i.form; }, 'another form': (i) => { i.form = 'x'; }, 'a form in a list': (i) => { i.form = ['named']; },
    'candidates that are no list': (i) => { i.candidates = {}; }, 'candidates in a string': (i) => { i.candidates = 'ab'; }, 'no candidate': (i) => { i.candidates = []; }, 'too many': (i) => { i.candidates = many(22); }, 'a candidate that is none': (i) => { i.candidates[1] = null; },
    'a candidate without a file': (i) => { delete i.candidates[1].file; }, 'a candidate without a line': (i) => { delete i.candidates[1].line; }, 'a line in quotes': (i) => { i.candidates[1].line = '901'; },
    'a candidate without a kind': (i) => { delete i.candidates[1].kind; }, 'no file': (i) => { delete i.site.file; }, 'no line': (i) => { delete i.site.line; }, 'no language': (i) => { delete i.lang; }, 'an empty list of edges': (i) => { i.meta.edges = []; },
    'no meta': (i) => { delete i.meta; }, 'no repository': (i) => { delete i.meta.target; }, 'no edges': (i) => { delete i.meta.edges; }, 'an edge that is none': (i) => { i.meta.edges[0] = null; },
    'an edge without a subject': (i) => { delete i.meta.edges[0].subject; }, 'an edge without a target': (i) => { delete i.meta.edges[0].target; }, 'a target that is no candidate': (i) => { i.meta.edges[0].target = 'm.py:7'; },
    'a target in a list': (i) => { i.meta.edges[0].target = ['m.py:900']; }, 'an unknown reason not to read it': (i) => { i.meta.edges[0].unread = 'x'; }, 'an unread that is none': (i) => { i.meta.edges[0].unread = false; },
  };
  for (const [what, f] of Object.entries(no)) assert.equal(said(f), "the pilot's questions: pilot/items.jsonl: row 3 is no question", what);
});

test('a results file: a broken case set or first protocol is not said to be a defect of the results', () => {
  const m = made(); const read = (o: object) => recompute(JSON.parse(fs.readFileSync(m.file, 'utf8')), m.dir, { draft: true, ...o }).problems;
  assert.match(read({ set: { ...set, items: null } }).join('\n'), /^the known-answer cases: not in their form: [^\n]*$/);
  // the same for the files themselves, in a copy of the scripts
  const copy = path.join(tmp, 'copy'); fs.mkdirSync(path.join(copy, 'labels'), { recursive: true });
  for (const f of ['lib', 'oracle', 'node_modules', 'package.json', 'pins.env']) fs.symlinkSync(path.join(QA, f), path.join(copy, f));
  for (const f of fs.readdirSync(path.join(QA, 'labels'))) if (f.endsWith('.ts')) fs.copyFileSync(path.join(QA, 'labels', f), path.join(copy, 'labels', f));
  const run = () => spawnSync(process.execPath, [path.join(copy, 'labels', 'score-unjudged.ts'), m.file], { encoding: 'utf8', timeout: 60_000 }).stdout;
  assert.match(run(), /^PROBLEM the known-answer cases: not in their form: ENOENT/m);
  fs.symlinkSync(DIR, path.join(copy, 'labels', 'unjudged'));
  for (const l of [{}, [], { opus: {}, sol: {} }, { opus: { family: 'a' } }]) { fs.writeFileSync(path.join(copy, 'labels', 'protocol.json'), JSON.stringify({ labellers: l })); const out = run(); assert.match(out, /^PROBLEM labels\/protocol\.json names no family of sol$/m); assert.doesNotMatch(out, /of one family/); }
  fs.writeFileSync(path.join(copy, 'labels', 'protocol.json'), JSON.stringify({ labellers: { sol: { family: 'a' } } })); assert.match(run(), /^PROBLEM labels\/protocol\.json names no family of opus$/m);
  for (const text of ['{bad', '{}']) { fs.writeFileSync(path.join(copy, 'labels', 'protocol.json'), text); assert.match(run(), /^PROBLEM the labellers of labels\/protocol\.json: not in their form: /m); }
});

test('a results file: an answer file with a broken line is named also where the questions cannot be read', () => {
  for (const who of ['opus', 'sol', 'astra']) { const m = made((r) => { r.pilot.items.file = 'gone'; }); put(m.dir, `pilot/${who}.jsonl`, '{bad\n'); const got = problems(m.file, true); assert.match(got, new RegExp(`^${who}: pilot/${who}\\.jsonl: .*JSON`, 'm')); assert.equal(got.split('\n').length, 2); }
});

test('a results file: a name is a string, not a list of one', () => {
  const draft = (f: (r: any) => void) => problems(made(f).file, true); const id = pick('none', 1, { form: 'implicit' })[0];
  assert.match(draft((r) => { r.struck = [{ id, cites: ['nothing'], note: 'why' }]; }), /^struck: \S+: no rule is called nothing$/);
  for (const f of [(r: any) => { r.pilot.labellers = [['opus'], 'sol']; }, (r: any) => { r.pilot.labellers = ['opus', ['sol']]; }, (r: any) => { r.pilot.tiebreak = ['astra']; }, (r: any) => { r.pilot.tiebreak = ''; }]) assert.match(draft(f), /^the pilot: two labellers and a third as the tie-breaker are needed$/);
});

test('a results file: what breaks the reading is named by what was being read', () => {
  const said = (file: string) => { const m = made(); put(m.dir, file, '{"id":{"toString":1},"ok":true}\n'); return problems(m.file, true); };
  assert.match(said('answers/sol.jsonl'), /^sol: not in their form: [^\n]*$/); assert.match(said('pilot/sol.jsonl'), /^sol: pilot\/sol\.jsonl: not in their form: [^\n]*$/);
  assert.match(recompute(null as any, tmp).problems.join('\n'), /^the results: not in their form: [^\n]*$/);
});

test('a results file: what is said of the pilot fits how far each labeller got', () => {
  const cutTo = (dir: string, f: string, n: number) => { const p = path.join(dir, f); fs.writeFileSync(p, `${fs.readFileSync(p, 'utf8').split('\n').slice(0, n).join('\n')}\n`); };
  // each of the first two alone, stopped at a question the other could not tell: nothing but the missing answer shows it
  const last = pilotDraw.items.length - 1;
  for (const [who, other] of [['opus', 'sol'], ['sol', 'opus']]) {
    const m = made(); const a = answered(pilotDraw.items, [0, 1]).first[1]; a.set(`u:${last}`, 'cannot-tell'); if (other === 'opus') a.set('u:0', 'external').set('u:1', 'external');
    put(m.dir, `pilot/${other}.jsonl`, lines(rowsOf(pilotDraw.items, other, a))); cutTo(m.dir, `pilot/${who}.jsonl`, last);
    const { out } = cli(m.file); assert.match(out, /^pilot: not finished$/m); assert.match(out, new RegExp(`^1 problems`, 'm'));
  }
  // where one of the first two has not come to a question, nobody knows yet whether they differ
  const m = made(); cutTo(m.dir, 'pilot/opus.jsonl', 1); assert.doesNotMatch(problems(m.file, true), /the first two labellers differ/);
  // the third has tries left on a question that needed no third
  const more = made(); fs.appendFileSync(path.join(more.dir, 'pilot/astra.jsonl'), lines([row(pilotDraw.items[5], 'astra', null)])); assert.match(cli(more.file).out, /^pilot: not finished$/m);
  const third = made(); put(third.dir, 'pilot/astra.jsonl', lines([row(pilotDraw.items[0], 'astra', 'local'), row(pilotDraw.items[1], 'astra', null)])); assert.equal(problems(third.file, true), 'astra, u:1: no valid answer yet, after 1 of 3 tries');
  // no verdict that rests on a labeller who is not known to have passed
  for (const who of ['opus', 'astra']) { const q = made(); cutTo(q.dir, `answers/${who}.jsonl`, 100); const { out } = cli(q.file); assert.match(out, /^pilot: not finished$/m); assert.match(out, new RegExp(`^PROBLEM the pilot: ${who} has not finished the qualification$`, 'm')); }
  assert.doesNotMatch(cli(made((r) => { r.qualification.opus.file = 'gone'; }).file).out, /^pilot: /m);
  // a name that is no labeller was asked nothing
  const no = cli(made((r) => { r.qualification.nobody = { file: 'answers/opus.jsonl' }; }).file).out; assert.match(no, /^PROBLEM no labeller is called nobody$/m); assert.doesNotMatch(no, /^nobody: /m);
});

test('a results file: what cannot be read hides neither the verdicts reached nor a later defect', () => {
  const m = done(); edit(m.file, (r) => { r.struck = [null]; delete r.qualification.sol.sha256; r.pilot.frame.file = 'gone'; });
  const got = problems(m.file, true); assert.match(got, /^the struck cases: not in their form/m); assert.match(got, /frame: gone: ENOENT/); assert.match(got, /qualification\.sol records scores and leaves out sha256/); assert.equal(got.split('\n').length, 3);
  assert.match(problems(made((r) => { r.struck = [{ id: 'x', cites: 'nothing', note: 5 }]; r.qualification.opus.file = 'gone'; }).file, true), /^struck: x is no scored case\nstruck: x: no note[^\n]*\nopus: gone: ENOENT[^\n]*$/);
  const id = made(); put(id.dir, 'answers/sol.jsonl', '{"id":{"toString":1},"ok":true}\n'); const { out } = cli(id.file); assert.match(out, /^opus: PASS$/m); assert.match(out, /^astra: PASS$/m); assert.doesNotMatch(out, /^sol: /m);
});

test('a results file: a case set with a defect judges nobody, and blames nobody for it', () => {
  const m = done(); edit(m.file, (r) => { r.struck = [{ id: set.items[0].id, cites: 'nothing', note: 'why' }]; });
  const got = recompute(JSON.parse(fs.readFileSync(m.file, 'utf8')), m.dir, { draft: true, set: { ...set, items: set.items.slice(1) } });
  assert.ok(got.problems.length); for (const p of got.problems) assert.match(p, /^the case set: /); assert.deepEqual([got.results.qualification, got.unfinished], [{}, []]);
});

test('a results file: a protocol is a string, and one that is none is not held against each row', () => {
  for (const protocol of [[P], 'x', undefined]) assert.match(problems(made((r) => { r.protocol = protocol; }).file, true), /^the protocol [^\n]* is not a sha256$/);
});

test('a results file: rows of another labeller, model or protocol are named also without the questions', () => {
  const said = (change: object) => { const m = made((r) => { r.pilot.items.file = 'gone'; }); put(m.dir, 'pilot/opus.jsonl', lines([{ ...row(pilotDraw.items[0], 'opus', 'external'), ...change }])); return problems(m.file, true); };
  assert.equal(said({}).split('\n').length, 1);
  for (const [change, why] of [[{ labeller: 'sol' }, /is sol's/], [{ model: 'x' }, /was asked of x/], [{ protocol: 'b' }, /under the protocol b/], [{ ok: 1 }, /is no row of an answer file/]] as const) assert.match(said(change), why);
});

// ---- the low findings left open in #332

test('a results file: a pilot has a verdict only where all three labellers passed', () => {
  const four = [...pick('none', 1, { form: 'named', lang: 'python' }), ...pick('none', 1, { form: 'off-line', lang: 'python' }), ...pick('none', 2, { form: 'implicit' })];
  for (const who of ['opus', 'sol', 'astra']) for (const m of [made(undefined, { [who]: with_(four) }), made((r) => { delete r.qualification[who]; })]) {
    const { out } = cli(m.file); assert.match(out, new RegExp(`^PROBLEM the pilot: ${who} has not passed the qualification$`, 'm')); assert.doesNotMatch(out, /^pilot: /m);
  }
});

test('a results file: a broken row in one pilot answer file is of that file, and hides none of the others', () => {
  const m = made(); put(m.dir, 'pilot/opus.jsonl', '{"id":{"toString":1},"ok":true}\n'); for (const who of ['sol', 'astra']) put(m.dir, `pilot/${who}.jsonl`, '{bad\n');
  const got = problems(m.file, true).split('\n'); assert.equal(got.length, 3); assert.match(got[0], /^opus: pilot\/opus\.jsonl: not in their form/); assert.match(got[1], /^sol: pilot\/sol\.jsonl: .*JSON/); assert.match(got[2], /^astra: pilot\/astra\.jsonl: .*JSON/);
});

test('a results file: a strike that is refused judges nobody', () => {
  const four = [...pick('none', 1, { form: 'named', lang: 'python' }), ...pick('none', 1, { form: 'off-line', lang: 'python' }), ...pick('none', 2, { form: 'implicit' })];
  const ok = { id: four[0], cites: 'nothing', note: 'n' };
  for (const [struck, why] of [[{ ...ok, cites: 'taste' }, 'no rule is called taste'], [{ ...ok, note: { toString: 1 } }, 'no note says how its answer conflicts with the rule'], [{ ...ok, verdict: 'PASS' }, 'a strike has no field verdict']] as const) {
    const { out, status } = cli(made((r) => { r.struck = [struck]; }, { sol: with_(four) }).file); assert.equal(status, 1);
    assert.match(out, new RegExp(`^PROBLEM struck: ${four[0]}: ${why}$`, 'm')); assert.doesNotMatch(out, /^(sol|opus|pilot|struck[^:]*): /m); assert.match(out, /^1 problems/m);
  }
});

test('a results file: a schema or a case set that cannot be printed is a problem like any other', () => {
  for (const [k, why] of [['schema', /^the schema is \{"toString":1\}, not /m], ['set', /^the results are about the case set \{"toString":1\}, /m]] as const) { const m = done(); edit(m.file, (r) => { r[k] = { toString: 1 }; }); assert.match(problems(m.file), why); }
});

test('the pilot: not finished while the third has tries left, also for a caller of its own', () => {
  const d = draw(edges('t', 'click', 1)); const said = (tie: Answers) => { const r = pilot(d.items, d.frame, [new Map([['u:0', 'external']]), new Map([['u:0', 'local']])], tie); return [r.finished, r.problems.length]; };
  assert.deepEqual([said(new Map()), said(new Map([['u:0', undefined]])), said(new Map([['u:0', null]]))], [[false, 1], [false, 0], [true, 0]]);
});

test('a results file: a name that JavaScript gives a meaning of its own is refused or read as any other', () => {
  const frame = (f: (s: any) => string) => { const m = made(); put(m.dir, 'pilot/frame.json', f(JSON.stringify(pilotDraw.frame))); return problems(m.file, true); };
  assert.match(frame((s) => s.replace('"subjects":{', '"subjects":{"__proto__":{"click":{"language":"python","unaligned":0,"sampled":0}},')), /^the pilot's frame: pilot\/frame\.json: a tool, a repository or a language is called __proto__$/);
  assert.match(frame((s) => s.replace('"t":{', '"t":{"__proto__":{"language":"python","unaligned":0,"sampled":0},')), /is called __proto__$/); assert.match(frame((s) => s.replace('"language":"python"', '"language":"__proto__"')), /is called __proto__$/);
  const d = draw(edges('t', 'click', 2)); d.items[1].meta.edges[0].subject = 'constructor'; d.items[1].meta.target = 'name'; const a = answered(d.items);
  assert.match(pilot(d.items, d.frame, a.first, a.tie).problems.join('\n'), /^u:1: the frame has no sample of constructor on name$/m);
});

test('the committed results hold and name every labeller asked; the CLI says so when there are none', () => {
  const file = path.join(DIR, 'results.json'); assert.equal(problems(file), '');
  // An entry taken out leaves results that still hold, so who was asked is listed here.
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).qualification).sort(), ['astra', 'opus', 'sol']);
  const none = cli(path.join(tmp, 'no-such-results.json')); assert.equal(none.status, 2); assert.match(none.out, /no results yet/);
  assert.equal(cli('--typo').status, 2);
});
console.log(`${n} unjudged-score checks passed`);
