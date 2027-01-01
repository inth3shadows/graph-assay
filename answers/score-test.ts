#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Snapshot } from '../lib/types.ts';
import { answersDigest, captureAnswers, codegraphRow, repoInputs } from './capture.ts';
import type { CapturedAnswers } from './capture.ts';
import type { CallerRule } from './score.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import { callerRule, checkGroups, diagnosticLanguages, loadProject, OUTCOMES, outcomeTable, readReplies, scoreQuestion, scoreSample, summarize, summarizeAll, summarizeOutcomes } from './score.ts';

const key = (a: string, b: string) => `${a}/${b}`;
const pairs = (...rows: [string, string][]) => new Map(rows.map((pair) => [key(...pair), pair]));
const project = {
  oracle: pairs(['from', 'f'], ['f', 'one'], ['f', 'two']),
  decoratorOnly: pairs(['f', 'decorator']),
  subject: pairs(['from', 'f'], ['f', 'one'], ['f', 'wrong'], ['f', 'decorator']),
  voiced: new Set([key('f', 'wrong'), key('f', 'decorator')]),
  key, mapCaller: ({ ssimple }) => ssimple, mapTarget: ({ tname }) => tname, name: (sym: string) => sym,
  answers: (_caller, callee) => ['wrong', 'decorator', 'guess'].includes(callee),
  guessed: new Set<string>(), skipped: new Set<string>(), excluded: () => false, unresolvedCall: (_caller: string, _names: string[]) => false,
};
const question = { id: 'q001', repo: 'fixture', lang: 'typescript', bin: '1', sym: 'f', name: 'f', file: 'source.ts', line: 1, callers: ['from'], callees: ['one', 'two'] };
const node = (name: string) => ({ id: name, name, kind: 'function', file: 'source.ts', start: 1, end: 2 });
const row = {
  id: question.id, repo: question.repo, dirn: 'callees' as const, error: null, ambiguous: false, stable: null,
  truncated: false, targetNode: node('f'),
  items: [node('one'), node('one'), node('wrong'), node('decorator'), node('silent'), null].map((node) => ({ node })),
};

const scored = scoreQuestion(question, 'callees', project, row);
assert.deepEqual(scored.answer, { tp: 1, fp: 1, unaligned: 2, precision: 0.5, recall: 0.5, recallAtCutoff: 0.5 });
assert.deepEqual(scored.stored, { tp: 1, fp: 1, unaligned: 1, precision: 0.5, recall: 0.5 });
assert.equal(scored.unmapped, 1);
const cut = scoreQuestion(question, 'callees', project, { ...row, truncated: true, items: [{ node: node('one') }] });
assert.equal(cut.answer.recall, 0.5);
assert.equal(cut.answer.recallAtCutoff, 1);
assert.deepEqual([summarize([cut]).answer.recallAtCutoff, summarize([cut]).answer.pooledRecallAtCutoff], [{ mean: 1, questions: 1 }, 1]);
const short = scoreQuestion(question, 'callees', project, { ...row, items: [{ node: node('one') }] });
assert.equal(short.answer.recallAtCutoff, 0.5, 'only a truncated answer is normalized');
const wide = scoreQuestion(question, 'callees', project, { ...row, truncated: true, items: ['one', 'wrong', 'silent'].map((name) => ({ node: node(name) })) });
assert.equal(wide.answer.recallAtCutoff, 0.5, 'the cut-off never exceeds the oracle answer');
const callers = scoreQuestion(question, 'callers', project, { ...row, dirn: 'callers', items: ['from', 'other'].map((name) => ({ node: node(name) })) });
assert.deepEqual(callers.answer, { tp: 1, fp: 0, unaligned: 1, precision: 1, recall: 1, recallAtCutoff: 1 });
const emptyCut = scoreQuestion(question, 'callees', project, { ...row, truncated: true, items: [] });
assert.equal(emptyCut.answer.recallAtCutoff, 0);
// A relation label means "no call" only where the snapshot holds no call for the pair.
const reference = { ...row, truncated: true, items: [{ node: node('two'), relations: ['imports', 'references'] }] };
const onlyReference = scoreQuestion(question, 'callees', project, reference);
assert.equal(onlyReference.answer.tp, 0);
assert.equal(onlyReference.nonCall, 1);
assert.equal(onlyReference.answer.recallAtCutoff, 0);
const calledToo = scoreQuestion(question, 'callees', project, { ...reference, items: [{ node: node('one'), relations: ['references'] }] });
assert.equal(calledToo.answer.tp, 1);
assert.equal(calledToo.nonCall, 0);
// Two nodes of one definition (a constant and the function it holds): the row may name either.
const alias = scoreQuestion(question, 'callees', { ...project, mapTarget: ({ tname }) => tname.replace(/-constant$/, '') }, {
  ...reference, items: [{ node: node('one-constant'), relations: ['references'] }] });
assert.deepEqual([alias.answer.tp, alias.nonCall], [1, 0]);
// A pair the snapshot only guesses earns nothing on either side; one it also asserts is scored.
const guessing = { ...project, guessed: new Set([key('f', 'one'), key('f', 'two'), key('f', 'guess')]) };
const guesses = scoreQuestion(question, 'callees', guessing, { ...row, items: ['one', 'two', 'two', 'guess'].map((name) => ({ node: node(name) })) });
assert.deepEqual(guesses.answer, { tp: 1, fp: 0, unaligned: 0, precision: 1, recall: 0.5, recallAtCutoff: 0.5 });
assert.deepEqual(guesses.guessed, { total: 2, found: 1, byName: 0 });
assert.equal(summarize([guesses]).guessedFound, 1);
// A returned pair no edge holds, where the caller keeps an unresolved call by the callee's name, is the CLI's own
// name match: a guess. A pair the snapshot asserts, or a row labelled with another relation, is unaffected.
const asked: [string, string[]][] = [];
const unresolvedCall = (known: string[]) => (caller: string, names: string[]) => { asked.push([caller, names]); return names.some((n) => known.includes(n)); };
const joined = scoreQuestion(question, 'callees', { ...project, unresolvedCall: unresolvedCall(['one', 'two', 'guess']) }, {
  ...row, items: ['one', 'two', 'two', 'guess', 'wrong'].map((name) => ({ node: node(name) })) });
assert.deepEqual(joined.guessed, { total: 2, found: 1, byName: 2 });
assert.deepEqual(joined.answer, { tp: 1, fp: 1, unaligned: 0, precision: 0.5, recall: 0.5, recallAtCutoff: 0.5 });
assert.equal(summarize([joined]).guessedByName, 2);
assert.deepEqual(asked[0], ['f', ['two']], 'callees: the caller is F, the name the returned definition\'s');
asked.length = 0;
const asTarget = { ...project, subject: pairs(), mapTarget: () => 'f', unresolvedCall: unresolvedCall(['renamed']) };
const renamed = scoreQuestion({ ...question, name: '#f' }, 'callers', asTarget, {
  ...row, dirn: 'callers', targetNode: { ...node('f'), name: 'renamed' }, items: [{ node: node('from') }] });
assert.deepEqual(asked, [['from', ['#f', 'f', 'renamed']]], 'callers: the returned node calls, by the sampled name or the target\'s');
assert.deepEqual([renamed.guessed, renamed.answer.tp], [{ total: 1, found: 1, byName: 1 }, 0]);
const labelled = scoreQuestion(question, 'callees', { ...project, unresolvedCall: () => true }, reference);
assert.deepEqual([labelled.nonCall, labelled.guessed.total], [1, 0]);
// One verdict per definition: a class and its constructor are one, under the class's name and either node's.
const asClass = (known: string[], ...names: string[]) => {
  const scored = scoreQuestion({ ...question, callees: ['X'] }, 'callees', {
    ...project, oracle: pairs(['f', 'X']), subject: pairs(), mapTarget: ({ tname }) => (tname === 'f' ? 'f' : 'X'), unresolvedCall: unresolvedCall(known),
  }, { ...row, items: names.map((name) => ({ node: node(name) })) });
  return [scored.guessed.total, scored.answer.tp];
};
assert.deepEqual(asClass(['X'], 'X', 'constructor'), [1, 0]);
assert.deepEqual(asClass(['X'], 'constructor'), [1, 0]);
assert.deepEqual(asClass(['alias'], 'alias'), [1, 0]);
assert.deepEqual(asClass(['Y'], 'X', 'constructor'), [0, 1]);
// Rows of one definition: a label sets it aside only when every row has one.
const halfLabelled = scoreQuestion(question, 'callees', project, { ...row, items: [...reference.items, { node: node('two') }] });
assert.deepEqual([halfLabelled.nonCall, halfLabelled.answer.tp], [0, 1]);

// codegraph's relation suffixes, as its CLI prints them and the frozen collector stores them.
const site = { ...node('bar'), file: 'b.ts', start: 5, end: 8 };
const sites = [{ ...site, id: 'far', start: 20, end: 22 }, site];
const relation = (label: string, known: typeof site | null) => {
  const { node: found, relations } = codegraphRow({ node: known, label }, sites);
  return [found?.id ?? null, relations];
};
assert.deepEqual(relation('function bar b.ts:6', site), ['bar', []]);
assert.deepEqual(relation('function bar b.ts:6 [references]', site), ['bar', ['references']]);
assert.deepEqual(relation('function bar b.ts:6 [navigates]', site), ['bar', ['navigates']]);
assert.deepEqual(relation('function bar [imports, references] b.ts:6', null), ['bar', ['imports', 'references']]);
assert.deepEqual(relation('function bar (calls itself) b.ts:6', null), ['bar', []]);
assert.deepEqual(relation('function bar (calls itself) b.ts:6 [references]', null), ['bar', ['references']]);
assert.deepEqual(relation('file c.ts [imports, references] c.ts:1', { ...site, id: 'file:c.ts', kind: 'file' }), ['file:c.ts', ['imports', 'references']]);
// The collector's own lookup: no `#`, the innermost node around the line, and a resolved node keeps its name.
const inner = { ...site, id: 'inner', start: 6, end: 7 };
assert.equal(codegraphRow({ node: null, label: 'function bar (calls itself) b.ts:6' }, [site, inner]).node.id, 'inner');
const next = { ...site, id: 'next', start: 9, end: 10 };
assert.equal(codegraphRow({ node: null, label: 'function bar (calls itself) b.ts:8' }, [next, site]).node.id, 'bar');
assert.equal(codegraphRow({ node: null, label: 'method #bar (calls itself) b.ts:6' }, [site]).node.id, 'bar');
assert.deepEqual(relation('route x [a, b] b.ts:6', { ...site, name: 'x [a, b]' }), ['bar', []]);
assert.deepEqual(relation('function gone [imports, references] b.ts:6', null), [null, ['imports', 'references']]);
const wrongTarget = scoreQuestion(question, 'callees', project, { ...row, targetNode: node('other') });
assert.equal(wrongTarget.status, 'wrong-target');
assert.equal(wrongTarget.answer.recall, 0);
const unknown = scoreQuestion(question, 'callees', project, { ...row, targetNode: null });
assert.equal(unknown.targetIdentity, 'unknown');
assert.equal(unknown.answer.tp, 1);
// A named target that maps to no oracle definition is another function, unless it stands where F is defined.
const unmappedTarget = (at: Partial<ReturnType<typeof node>>) => {
  const scored = scoreQuestion({ ...question, line: 10 }, 'callees', { ...project, mapTarget: (e) => (['one', 'wrong', 'decorator', 'silent'].includes(e.tname) ? e.tname : null) },
    { ...row, targetNode: { ...node('f'), start: 10, end: 12, ...at } });
  return [scored.status, scored.targetIdentity, scored.answer.tp];
};
assert.deepEqual(unmappedTarget({}), ['answered', 'unknown', 1]);
assert.deepEqual(unmappedTarget({ name: '#f' }), ['answered', 'unknown', 1]);
assert.deepEqual(unmappedTarget({ start: 11 }), ['wrong-target', 'wrong', 0]);
assert.deepEqual(unmappedTarget({ name: 'g' }), ['wrong-target', 'wrong', 0]);
assert.deepEqual(unmappedTarget({ kind: 'file', start: 1 }), ['wrong-target', 'wrong', 0]);
assert.deepEqual(unmappedTarget({ file: 'elsewhere.ts' }), ['wrong-target', 'wrong', 0]);
assert.deepEqual(unmappedTarget({ start: 13, end: 14 }), ['wrong-target', 'wrong', 0]);
assert.deepEqual(unmappedTarget({ start: 1, end: 9 }), ['wrong-target', 'wrong', 0]);
const failed = scoreQuestion(question, 'callees', project, { ...row, error: 'query failed' });
assert.equal(failed.answer.recall, 0);
assert.equal(failed.stored.recall, 0.5);

const missing = scoreSample([question], [row], () => project);
assert.equal(missing[0].status, 'missing');
const summary = summarize(missing);
assert.equal(summary.questions, 2);
assert.equal(summary.answered, 1);
assert.equal(summary.missing, 1);
assert.equal(summary.answer.pooledRecall, 1 / 3);
assert.deepEqual(summary.answer.recall, { mean: 1 / 4, questions: 2 }, 'the headline weighs each question the same');
// One large question cannot carry the headline: precision averages the questions with a judged answer.
const large = { ...scored, answer: { ...scored.answer, tp: 1, fp: 9, precision: 0.1 } };
const clean = { ...scored, answer: { ...scored.answer, tp: 1, fp: 0, precision: 1 } };
const silent = { ...scored, answer: { ...scored.answer, tp: 0, fp: 0, precision: null } };
const spread = summarize([large, clean, silent]).answer;
assert.equal(spread.pooledPrecision, 2 / 11);
assert.deepEqual(spread.precision, { mean: 0.55, questions: 2 });
assert.deepEqual(summarize([{ ...scored, answer: { ...scored.answer, recallAtCutoff: 1 } }, scored]).answer.recallAtCutoff, { mean: 0.75, questions: 2 });
// SPEC §9: a diagnostic language is shown, and left out of the averages over all languages.
const mixed = summarizeAll([scored, { ...failed, lang: 'go' }], ['go']);
assert.deepEqual([mixed.all.questions, mixed.callees.questions, mixed.callers.questions], [1, 1, 0]);
assert.deepEqual(Object.entries(mixed.languages).map(([lang, s]) => [lang, s.diagnostic, s.all.errors]), [['go', true, 1], ['typescript', false, 0]]);
const gated = { corpus: 'corpus-v4.txt', repos: ['a', 'b'], spec: SPEC_VERSION, noiseGate: { go: {}, python: {} }, diagnostic: { go: {} } };
const from = (...langs: string[]) => langs.map((lang) => ({ repo: 'a', lang }));
assert.deepEqual(diagnosticLanguages(gated, 'v4.txt', from('python', 'go', 'go')), ['go']);
assert.deepEqual(diagnosticLanguages({ ...gated, corpus: 'v4.txt' }, 'v4.txt', from('python')), []);
assert.throws(() => diagnosticLanguages(gated, 'v3.txt', from('go')), /different corpus/);
assert.throws(() => diagnosticLanguages(gated, 'v4.txt', [{ repo: 'c', lang: 'go' }]), /do not cover c/);
assert.throws(() => diagnosticLanguages({ ...gated, spec: 'SPEC v7.0' }, 'v4.txt', from('go')), /SPEC v7.0/);
assert.throws(() => diagnosticLanguages(gated, 'v4.txt', from('go', 'typescript')), /do not gate typescript/);
assert.throws(() => diagnosticLanguages({ ...gated, diagnostic: undefined }, 'v4.txt', from('go')), /do not gate go/);
const counted = summarize([scoreQuestion(question, 'callees', project, { ...row, ambiguous: true, stable: false }), wrongTarget, unknown, failed]);
assert.deepEqual([counted.answered, counted.errors, counted.wrongTarget, counted.unknownTarget], [2, 1, 1, 1]);
assert.deepEqual([counted.ambiguous, counted.instabilityChecked, counted.unstable], [1, 1, 1]);
assert.deepEqual(summarize([]).answer.recall, { mean: null, questions: 0 });
assert.equal(summarize([]).answer.pooledRecall, null);
assert.equal(scoreQuestion({ ...question, callees: [] }, 'callees', { ...project, oracle: pairs() }).answer.recall, null);
assert.throws(() => scoreSample([question], [row, row], () => project), /duplicate answer/);
assert.throws(() => scoreSample([question, question], [row], () => project), /duplicate question/);
assert.throws(() => scoreSample([question], [{ ...row, repo: 'other' }], () => project), /unexpected/);
assert.throws(() => scoreSample([question], [{ ...row, dirn: 'inbound' as never }], () => project), /unexpected/);
assert.throws(() => scoreQuestion({ ...question, callees: ['one', 'different'] }, 'callees', project, row), /oracle pairs differ/);

// SPEC §3 "Functions nobody calls" (#224): what a reply to "who calls F" says, by the first outcome that fits.
type Reply = { items?: (ReturnType<typeof node> | null)[]; total?: number | null; raw?: string[]; error?: string | null; targetNode?: ReturnType<typeof node> | null; relations?: string[] };
const asksCallers = { ...project, oracle: pairs(['from', 'f']), subject: pairs(['from', 'f']), guessed: new Set([key('guess', 'f')]), skipped: new Set([key('literal', 'f')]),
  mapCaller: ({ ssimple }) => (ssimple === 'gone' ? null : ssimple), excluded: (file: string) => file === 'vendor.ts', unresolvedCall: (caller: string) => caller === 'by-name' };
const calledF = { ...question, callees: [], group: 'called' as const, bin: '1' };
const read = (reply: Reply | null, tool = 'codegraph', q: typeof calledF = calledF, p: typeof asksCallers = asksCallers) => {
  const { items = [], relations, ...rest } = reply ?? {};
  const answer = { ...row, dirn: 'callers' as const, raw: ['no callers'], total: items.length, items: items.map((n) => ({ node: n, ...(relations ? { relations } : {}) })), ...rest };
  const [one] = readReplies([q], scoreSample([q], reply ? [answer] : [], () => p), reply ? [answer] : [], tool).filter((x) => x.dir === 'callers');
  return `${one.outcome}${one.unread ? ', unread' : ''}`;
};
const DECLINED = '{\n  "status": "ok",\n  "summary": "\'get\' is a common builtin \\u2014 callers_of skipped to avoid noise.",\n  "result_count": 0\n}\n';
assert.equal(read(null), 'failed', 'no response');
assert.equal(read({ error: 'not found' }), 'failed');
assert.equal(read({ error: 'not found', total: 3 }), 'failed', 'an error is not counted as unread');
assert.equal(read({ targetNode: { ...node('other') } }), 'failed', 'about another definition');
assert.equal(read({ targetNode: { ...node('other') }, items: [node('from')] }), 'failed');
assert.equal(read({ total: 2 }), 'failed, unread', 'callers reported, none readable');
assert.equal(read({ total: 2, raw: [DECLINED] }, 'code-review-graph'), 'failed, unread', 'failed comes before declined');
assert.equal(read({ items: [node('from')] }), 'names-caller', 'a right one');
assert.equal(read({ items: [node('stranger')] }), 'names-caller', 'one the oracle does not judge');
assert.equal(read({ items: [node('stranger')] }, 'codegraph', calledF, { ...asksCallers, answers: () => true }), 'names-caller', 'one the oracle calls wrong');
assert.equal(read({ items: [null] }), 'names-caller', 'a row without a node still claims a caller');
assert.equal(read({ items: [node('gone')] }), 'names-caller', 'so does a node with no definition');
assert.equal(read({ items: [{ ...node('x'), file: 'vendor.ts' }] }), 'names-caller', 'an excluded file is no guess');
assert.equal(read({ items: [node('literal')] }), 'names-caller', 'nor is a skipped pair');
assert.equal(read({ items: [node('from')], targetNode: null }), 'names-caller', 'rows decide before the target does');
assert.equal(read({ items: [node('from')], raw: [DECLINED] }, 'code-review-graph'), 'names-caller', 'and before a declining text');
assert.equal(read({ items: [node('guess')] }), 'guess-only');
assert.equal(read({ items: [node('by-name')] }), 'guess-only', 'guessed by name');
assert.equal(read({ items: [node('ref')], relations: ['references'] }), 'guess-only', 'not a call');
assert.equal(read({ items: [node('guess'), node('by-name'), node('from')] }), 'names-caller', 'one row that is no guess is enough');
assert.equal(read({ raw: [DECLINED], targetNode: null }, 'code-review-graph'), 'declined');
assert.equal(read({ raw: ['{"status": "ambiguous"}', DECLINED] }, 'code-review-graph'), 'declined', 'the last call answers, whatever it shows');
assert.equal(read({ raw: [DECLINED, '{"result_count": 0}'] }, 'code-review-graph'), 'nobody', 'an earlier call does not');
assert.equal(read({ raw: [DECLINED] }, 'codegraph'), 'nobody', 'the text is code-review-graph\'s');
assert.equal(read({ raw: ['"summary": "callers can be missing here"'] }, 'code-review-graph'), 'nobody', 'a warning after a lookup');
assert.equal(read({ raw: ['"summary": "Found 0. skipped 2 same-named test symbol(s)"'] }, 'code-review-graph'), 'nobody');
assert.equal(read({ raw: ['"a": "x is a common builtin"\n"b": "skipped to avoid noise"'] }, 'code-review-graph'), 'nobody', 'both parts in one line');
assert.equal(read({ targetNode: null }), 'target-not-shown');
for (const raw of [[''], [' \n'], ['{"status":"ambiguous"}', '']]) assert.equal(read({ raw, total: null, targetNode: null }, 'codebase-memory-mcp'), 'failed', 'an empty reply is no response');
assert.equal(read({ raw: ['', '{"result_count": 0}'] }), 'nobody', 'only the last call has to answer');
assert.equal(read({ raw: [''], items: [node('from')] }), 'names-caller');
assert.equal(read({}), 'nobody');
assert.equal(read({ total: null }), 'nobody', 'no total reported');
// The registration asks whether the reply shows its definition, so F by name, file and span is shown, mapped or not.
assert.equal(read({}, 'codegraph', calledF, { ...asksCallers, mapTarget: () => null }), 'nobody');
assert.throws(() => read({ raw: undefined }), /no reply text/);

// The groups are the sample's own. One that does not match its callers, or only some questions of a sample, is refused.
const nobodyF = { ...calledF, id: 'q002', group: 'nobody' as const, bin: 'nobody-own', callers: [], callees: ['one'] };
assert.equal(checkGroups([calledF, nobodyF], 'SPEC v10'), true);
assert.equal(checkGroups([question], 'SPEC v9'), false);
for (const [items, rule] of [[[question], 'SPEC v10'], [[calledF], 'SPEC v9'], [[calledF, question], 'SPEC v10'], [[{ ...nobodyF, group: 'other' }], 'SPEC v10'],
  [[{ ...nobodyF, callers: ['x'] }], 'SPEC v10'], [[{ ...calledF, callers: [] }], 'SPEC v10'], [[{ ...nobodyF, bin: '1' }], 'SPEC v10'], [[{ ...calledF, bin: 'nobody-own' }], 'SPEC v10']] as const) {
  assert.throws(() => checkGroups(items as never, rule), /group/, JSON.stringify([items, rule]));
}

// "What does F call" of the "nobody" group is asked, checked against the sample and then left out. Its callers row has an outcome.
const nobodyProject = { ...project, oracle: pairs(['from', 'f'], ['f', 'one']) };
const both = [calledF, nobodyF].map((q) => ({ ...q, sym: q === calledF ? 'g' : 'f', callers: q === calledF ? ['h'] : [] }));
const pairedProject = { ...nobodyProject, oracle: pairs(['h', 'g'], ['f', 'one']) };
const replies = both.flatMap((q) => (['callers', 'callees'] as const).map((dirn) => ({ ...row, id: q.id, dirn, raw: ['callers: 0'], total: 0, targetNode: null, items: [] })));
const paired = readReplies(both, scoreSample(both, replies, () => pairedProject), replies, 'codegraph');
assert.deepEqual(paired.map((x) => [x.id, x.dir, x.group, x.outcome ?? null]), [['q001', 'callers', 'called', 'target-not-shown'], ['q001', 'callees', 'called', null], ['q002', 'callers', 'nobody', 'target-not-shown']]);
assert.throws(() => scoreSample([{ ...both[1], callees: [] }], [], () => pairedProject), /oracle pairs differ/);

// The rates, on counts that differ in every outcome so that no two can be swapped unseen.
type Read = ReturnType<typeof readReplies>[number];
const many = (group: 'called' | 'nobody', bin: string, lang: string, counts: Partial<Record<typeof OUTCOMES[number] | 'unread', number>>) => Object.entries(counts).flatMap(([name, n]) => (
  Array.from({ length: n }, () => ({ dir: 'callers', group, bin, lang, outcome: name === 'unread' ? 'failed' : name, unread: name === 'unread' }) as unknown as Read)));
const replied = [
  ...many('called', '1', 'python', { failed: 2, unread: 1, 'names-caller': 20, 'guess-only': 4, declined: 5, 'target-not-shown': 6, nobody: 8 }),
  { ...paired[1] },
  ...many('nobody', 'nobody-shared', 'go', { 'names-caller': 1, nobody: 2 }),
  ...many('nobody', 'nobody-own', 'go', { failed: 1, 'names-caller': 2, 'guess-only': 3, declined: 4, 'target-not-shown': 5, nobody: 6 }),
];
const rates = summarizeOutcomes(replied, []);
assert.deepEqual(rates.all.called, { questions: 46, answered: 32, answeredShare: 32 / 46, unread: 1, falseNobody: 8 / 32,
  outcomes: { failed: 3, 'names-caller': 20, 'guess-only': 4, declined: 5, 'target-not-shown': 6, nobody: 8 } });
const { shared, own, ...nobodyRates } = rates.all.nobody;
assert.deepEqual(nobodyRates, { questions: 24, answered: 14, answeredShare: 14 / 24, unread: 0, rightNobody: 8 / 24, inventedCaller: 3 / 14,
  outcomes: { failed: 1, 'names-caller': 3, 'guess-only': 3, declined: 4, 'target-not-shown': 5, nobody: 8 } });
assert.deepEqual([shared.questions, shared.outcomes.nobody, own.questions, own.outcomes.nobody], [3, 2, 21, 6]);
assert.deepEqual(Object.keys(rates.languages), ['go', 'python', 'typescript']);
assert.deepEqual([rates.languages.go.called.falseNobody, rates.languages.go.called.answeredShare, rates.languages.python.nobody.rightNobody, rates.languages.python.nobody.inventedCaller], [null, null, null, null], 'nothing to divide by is blank, not 0');
assert.equal(rates.languages.python.called.falseNobody, 0.25);
// SPEC §9: a diagnostic language is shown apart, and left out over all languages.
const apart = summarizeOutcomes(replied, ['go']);
assert.deepEqual([apart.all.nobody.questions, apart.all.called.questions, apart.languages.go.diagnostic, apart.languages.go.nobody.questions, apart.languages.python.diagnostic], [0, 46, true, 24, false]);

// Every column holds another number here, so no two can be swapped unseen.
assert.deepEqual(outcomeTable(apart).slice(2), [
  '| all | called | 46 | 32 (69.6%) | 20 | 4 | 8 | 5 | 6 | 3 (1) | 25.0% |  |  |',
  '| all | nobody | 0 | 0 (–) | 0 | 0 | 0 | 0 | 0 | 0 (0) |  | – | – |',
  '| all | nobody, shared name | 0 | 0 (–) | 0 | 0 | 0 | 0 | 0 | 0 (0) |  |  |  |',
  '| all | nobody, own name | 0 | 0 (–) | 0 | 0 | 0 | 0 | 0 | 0 (0) |  |  |  |',
  '| go (diagnostic) | called | 0 | 0 (–) | 0 | 0 | 0 | 0 | 0 | 0 (0) | – |  |  |',
  '| go (diagnostic) | nobody | 24 | 14 (58.3%) | 3 | 3 | 8 | 4 | 5 | 1 (0) |  | 33.3% | 21.4% |',
  '| go (diagnostic) | nobody, shared name | 3 | 3 (100.0%) | 1 | 0 | 2 | 0 | 0 | 0 (0) |  |  |  |',
  '| go (diagnostic) | nobody, own name | 21 | 11 (52.4%) | 2 | 3 | 6 | 4 | 5 | 1 (0) |  |  |  |',
  ...outcomeTable(apart).slice(10),
]);
assert.deepEqual(outcomeTable(apart).slice(10).map((l) => l.split(' | ').slice(0, 3).join(' | ')), ['| python | called | 46', '| python | nobody | 0', '| python | nobody, shared name | 0', '| python | nobody, own name | 0',
  '| typescript | called | 0', '| typescript | nobody | 0', '| typescript | nobody, shared name | 0', '| typescript | nobody, own name | 0']);
assert.equal(outcomeTable(apart)[1], `|${'---|'.repeat(13)}`, 'one cell for each of the 13 columns, or it is no table');
assert.equal(outcomeTable(apart)[0].split(' | ').length, 13);
assert.equal(outcomeTable(apart)[0], '| Slice | Group | Questions | Answered | Names a caller | Guess only | Nobody | Declined | Target not shown | Failed (unread) | False "nobody" | Right "nobody" | Invented caller |');

// Run the new entry point against a known decoded SCIP index and the snapshot that supplies the answer nodes.
const root = path.resolve(import.meta.dirname, '..');
// The stored track's skips and the corpus row's exclusions hold for answers too.
const caseProject = (name: string, lang: string, exclude = '', rule: CallerRule = 'SPEC v9') => {
  const dir = path.join(root, 'oracle/test', name);
  return loadProject(dir, path.join(dir, 'index.scip.json'), lang, path.join(dir, 'snapshot.json'), exclude, rule);
};
const callees = ({ snapshot, pairs: project }: ReturnType<typeof caseProject>, name: string, items: Snapshot['nodes']) => {
  const targetNode = snapshot.nodes.find((n) => n.name === name);
  const sym = project.mapTarget({ tfile: targetNode.file, tname: name, tstart: targetNode.start, tend: targetNode.end });
  const truth = [...project.oracle.values()].filter(([caller]) => caller === sym).map(([, callee]) => callee);
  return scoreQuestion({ ...question, sym, name, callees: truth }, 'callees', project, { ...row, targetNode, items: items.map((node) => ({ node })) });
};
const go = caseProject('go-composite-literal', 'go');
const literal = callees(go, 'NewT', go.snapshot.nodes.filter((n) => n.name === 'T'));
assert.equal(literal.oracle, 0);
assert.equal(literal.skipped, 1);
assert.equal(literal.answer.fp, 0);
// A sample is judged by the calls it was drawn from: corpus v4's was drawn before SPEC v16.0 read `Conv[int](1)` as a call (#414).
const typeArgs = (rule: CallerRule) => { const { pairs: p } = caseProject('go-type-arguments', 'go', '', rule); return [...p.oracle.values()].map(([a, b]) => `${p.name(a)} -> ${p.name(b)}`).sort(); };
assert.deepEqual(typeArgs('SPEC v9'), ['convertsCall -> ID', 'value -> Map']);
assert.deepEqual(typeArgs('SPEC v10'), ['calls -> Conv', 'calls -> arg', 'convertsCall -> ID', 'value -> Map']);
{
  const dir = path.join(root, 'oracle/test/go-type-arguments'); const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-score-dump-'));
  try {
    const out = path.join(work, 'dump.json');
    const r = spawnSync(process.execPath, [path.join(root, 'answers/oracle-dump.ts'), dir, path.join(dir, 'index.scip.json'), 'go', path.join(dir, 'snapshot.json'), out], { encoding: 'utf8', env: { ...process.env, ORACLE_EXCLUDE: '' } });
    assert.equal(r.status, 0, r.stderr);
    const { where, oracle } = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepEqual(oracle.map(([a, b]) => `${where[a].name} -> ${where[b].name}`).sort(), typeArgs('SPEC v9'), 'the frozen dump and the scorer read one sample by the same rules');
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}
// A pair only skipped oracle sites carry is no call on either side, though a reference of its name is in the caller.
const js = caseProject('js-missing', undefined);
const alias2 = js.snapshot.nodes.find((n) => n.name === 'basename');
const skippedSite = callees(js, 'more', [alias2]);
assert.deepEqual([skippedSite.skipped, skippedSite.answer.fp, skippedSite.stored.fp], [1, 0, 0]);
// A guess beside an asserted edge the track skips, for its sites or for the edge itself, stays skipped.
const alsoGuessed = (name: string, lang: string | undefined, caller: string, callee: string) => {
  const dir = path.join(root, 'oracle/test', name);
  const snap = JSON.parse(fs.readFileSync(path.join(dir, 'snapshot.json'), 'utf8')) as Snapshot;
  const id = (n: string) => snap.nodes.find((x) => x.name === n).id;
  const held = snap.edges.find((e) => e.src === id(caller) && e.dst === id(callee) && ['calls', 'instantiates'].includes(e.kind));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-score-guess-'));
  try {
    return [[held, { ...held, provenance: 'heuristic' }], [{ ...held, provenance: 'heuristic' }, held], [{ ...held, provenance: 'heuristic' }]].map((edges) => {
      const file = path.join(work, 'snapshot.json');
      fs.writeFileSync(file, JSON.stringify({ ...snap, edges: [...snap.edges.filter((e) => e !== held), ...edges] }));
      const loaded = loadProject(dir, path.join(dir, 'index.scip.json'), lang, file, '', 'SPEC v9');
      const scored = callees(loaded, caller, [loaded.snapshot.nodes.find((n) => n.name === callee)]);
      return [scored.skipped, scored.guessed.total];
    });
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
};
assert.deepEqual(alsoGuessed('js-missing', undefined, 'more', 'basename'), [[1, 0], [1, 0], [0, 1]]);
assert.deepEqual(alsoGuessed('go-composite-literal', 'go', 'NewT', 'T'), [[1, 0], [1, 0], [0, 1]]);
// One skipped site takes nothing from a pair a scored site also carries.
const star = caseProject('py-star-import', 'python');
const bothSites = callees(star, 'through_package', star.snapshot.nodes.filter((n) => n.name === 'Response'));
assert.deepEqual([bothSites.skipped, bothSites.answer.tp, bothSites.oracle, bothSites.stored.tp], [0, 1, 2, 2]);
const vendored = { id: 'v', name: 'vendored', kind: 'function', file: 'vendor/lib/util.py', start: 1, end: 2 };
const outside = callees(caseProject('py-exclude', 'python', 'vendor'), 'run', [vendored]);
assert.equal(outside.skipped, 1);
assert.deepEqual([outside.answer.tp, outside.answer.fp], [0, 0]);
// Without the exclusion the pair counts again: this index holds no edge for it, only the unresolved call by its name.
const inside = callees(caseProject('py-exclude', 'python'), 'run', [vendored]);
assert.deepEqual([inside.skipped, inside.guessed, inside.answer.tp], [0, { total: 1, found: 1, byName: 1 }, 0]);

// SPEC §3: each sample is scored by the caller rule it was drawn with. `g()` in a default value of `inline` is called by
// `inline` for corpus v4's sample, and by the file for the next one's.
const committed = JSON.parse(fs.readFileSync(path.join(root, 'answers/heldout-v4-sample.json'), 'utf8')) as { rule: string };
const nextRule = 'answers/PREREGISTRATION-v5.md';
assert.equal(callerRule(committed), 'SPEC v9');
assert.equal(callerRule({ rule: nextRule }), 'SPEC v10');
for (const [file, rule] of [['sample.ts', committed.rule], ['sample-v5.ts', nextRule]]) {
  assert.ok(fs.readFileSync(path.join(root, 'answers', file), 'utf8').includes(`rule: '${rule}'`), `${file} writes the rule the scorer knows`);
}
for (const rule of [undefined, '', 'toString', `${nextRule} `]) assert.throws(() => callerRule({ rule }), /no known sampling rule/);
const callersOf = (rule: CallerRule, name: string) => {
  const { pairs } = caseProject('py-pairs-signature', 'python', '', rule);
  return [...pairs.oracle.values()].filter(([, callee]) => callee.endsWith(` main/${name}().`)).map(([caller]) => caller.split(' main/').at(-1)).sort();
};
assert.ok(callersOf('SPEC v9', 'g').includes('inline().') && !callersOf('SPEC v9', 'g').includes('file:main.py'));
assert.ok(callersOf('SPEC v10', 'g').includes('file:main.py') && !callersOf('SPEC v10', 'g').includes('inline().'));
// Where no call is in a signature, both rules give one project: the same pairs, guesses, skips and mapping.
const covered = new Set<string>();
for (const [name, lang] of [['go-pairs', 'go'], ['js-pairs', undefined], ['js-missing', undefined], ['py-star-import', 'python'], ['py-pairs', 'python'], ['ts-missing', undefined]]) {
  const [v9, v10] = (['SPEC v9', 'SPEC v10'] as const).map((rule) => {
    const { snapshot, pairs: p } = caseProject(name, lang, '', rule);
    const ends = snapshot.nodes.map((n) => [p.mapCaller({ sfile: n.file, ssimple: n.name, skind: n.kind, sstart: n.start, send: n.end }),
      p.mapTarget({ tfile: n.file, tname: n.name, tstart: n.start, tend: n.end })]);
    const known = [...p.oracle.values(), ...p.subject.values()] as [string, string][];
    const names = known.map(([, callee]) => p.name(callee));
    const answers = known.flatMap(([caller]) => known.map(([, callee]) => p.answers(caller, callee, p.name(callee)))).filter(Boolean);
    return { names, answers, oracle: [...p.oracle], decoratorOnly: [...p.decoratorOnly], subject: [...p.subject], voiced: [...p.voiced], guessed: [...p.guessed], skipped: [...p.skipped], ends };
  });
  assert.deepEqual(v10, v9, name);
  for (const [part, list] of Object.entries(v9)) if (list.length) covered.add(part);
}
assert.deepEqual([...covered].sort(), ['answers', 'decoratorOnly', 'ends', 'guessed', 'names', 'oracle', 'skipped', 'subject', 'voiced'], 'the fixtures reach every part');

// The command line scores by the sample's rule too: the callers it was drawn with are accepted, the other rule's refused.
const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-score-rule-'));
try {
  const from = path.join(root, 'oracle/test/py-pairs-signature'), at = (...p: string[]) => path.join(runDir, ...p);
  const snap = JSON.parse(fs.readFileSync(path.join(from, 'snapshot.json'), 'utf8')) as Snapshot;
  fs.mkdirSync(at('run/scip'), { recursive: true });
  fs.writeFileSync(at('corpus.txt'), `sig https://example.invalid/sig ${'1'.repeat(40)} python MIT dev fixture - -\n`);
  fs.copyFileSync(path.join(from, 'index.scip.json'), at('run/scip', `sig-${'1'.repeat(12)}-test.scip.json`));
  fs.writeFileSync(at('run/tables.json'), JSON.stringify({ corpus: 'corpus.txt', repos: ['sig'], spec: SPEC_VERSION, split: 'dev', noiseGate: { python: {} }, diagnostic: {} }));
  const run = (rule: string, drawnBy: CallerRule, extra: [string, string][] = [], { tool = snap.subject.name, raw = ['callers: 0'], group = true } = {}) => {
    const pairs = [...caseProject('py-pairs-signature', 'python', '', drawnBy).pairs.oracle.values()] as [string, string][];
    const items = [['main', 'g'], ...extra].map(([module, name], i) => {
      const sym = pairs.flat().find((end) => end.endsWith(` ${module}/${name}().`));
      const callers = pairs.filter(([, callee]) => callee === sym).map(([caller]) => caller);
      return { ...question, id: `q${i}`, repo: 'sig', lang: 'python', sym, name, file: `${module}.py`, line: snap.nodes.find((n) => n.file === `${module}.py` && n.name === name).start,
        callers, callees: pairs.filter(([caller]) => caller === sym).map(([, callee]) => callee),
        ...(rule === nextRule && group ? callers.length ? { group: 'called', bin: '1' } : { group: 'nobody', bin: 'nobody-own' } : {}) };
    });
    fs.writeFileSync(at('sample.json'), JSON.stringify({ corpus: 'corpus.txt', rule, items }));
    fs.cpSync(from, at(tool, 'sig/repo'), { recursive: true });
    fs.writeFileSync(at(tool, 'sig/snapshot.json'), JSON.stringify({ ...snap, subject: { ...snap.subject, name: tool } }));
    fs.writeFileSync(at('answers.json'), JSON.stringify(captureAnswers(tool, at('sample.json'), runDir, at('run/scip'), at('corpus.txt'), () => ({
      tool, version: snap.subject.version ?? null, sample: 'sample.json',
      results: items.flatMap(({ id }) => (['callers', 'callees'] as const).map((dirn) => ({ ...row, id, repo: 'sig', dirn, raw, total: 0, targetNode: null, items: [] }))) }))));
    return spawnSync(process.execPath, [path.join(root, 'answers/score.ts'), ...['sample.json', 'answers.json', '.', 'run/scip', 'corpus.txt', 'run/tables.json', 'out.json'].map((p) => at(p))], { encoding: 'utf8' });
  };
  for (const [rule, by, other] of [[committed.rule, 'SPEC v9', 'SPEC v10'], [nextRule, 'SPEC v10', 'SPEC v9']] as const) {
    const right = run(rule, by); assert.equal(right.status, 0, right.stderr);
    const wrong = run(rule, other); assert.equal(wrong.status, 2); assert.match(wrong.stderr, /oracle pairs differ/);
  }
  const score = () => JSON.parse(fs.readFileSync(at('out.json'), 'utf8'));
  // Corpus v4's result keeps its fields: no group, no outcome, no second table.
  const first = run(committed.rule, 'SPEC v9');
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /nobody/i);
  assert.ok(!('outcomes' in score()) && score().rows.every((r: object) => !('group' in r) && !('outcome' in r) && !('unread' in r)));
  const alone = run(nextRule, 'SPEC v10'), headline = score().summary;
  assert.equal(alone.status, 0, alone.stderr);
  const withNobody = run(nextRule, 'SPEC v10', [['broken', 'unclosed']]);
  assert.equal(withNobody.status, 0, withNobody.stderr);
  assert.deepEqual(score().summary, headline, 'the "nobody" group moves no average');
  assert.deepEqual(score().rows.map((r: { id: string; dir: string; outcome?: string }) => [r.id, r.dir, r.outcome ?? null]), [['q0', 'callers', 'target-not-shown'], ['q0', 'callees', null], ['q1', 'callers', 'target-not-shown']]);
  assert.deepEqual([score().outcomes.all.called.questions, score().outcomes.all.nobody.questions, score().outcomes.all.nobody.rightNobody], [1, 1, 0]);
  // A language the tables hold diagnostic is left out of both tables' averages, and named so in both.
  const gates = fs.readFileSync(at('run/tables.json'), 'utf8');
  fs.writeFileSync(at('run/tables.json'), JSON.stringify({ ...JSON.parse(gates), diagnostic: { python: {} } }));
  const set = run(nextRule, 'SPEC v10', [['broken', 'unclosed']]);
  assert.equal(set.status, 0, set.stderr);
  assert.deepEqual([score().summary.all.questions, score().outcomes.all.called.questions, score().outcomes.all.nobody.questions, score().outcomes.languages.python.diagnostic], [0, 0, 0, true]);
  assert.match(set.stdout, /^\| python \(diagnostic\) callers \| /m);
  assert.match(set.stdout, /^\| python \(diagnostic\) \| nobody \| 1 \| /m);
  fs.writeFileSync(at('run/tables.json'), gates);
  const declined = run(nextRule, 'SPEC v10', [], { tool: 'code-review-graph', raw: [DECLINED] });
  assert.equal(declined.status, 0, declined.stderr);
  assert.equal(score().rows[0].outcome, 'declined', 'the declining texts are the scored tool\'s');
  const ungrouped = run(nextRule, 'SPEC v10', [], { group: false });
  assert.equal(ungrouped.status, 2); assert.match(ungrouped.stderr, /group \(none\) does not fit/);
  assert.match(withNobody.stdout, /^\| all \| nobody \| 1 \| 0 \(0\.0%\) \| 0 \| 0 \| 0 \| 0 \| 1 \| 0 \(0\) \|  \| 0\.0% \| – \|$/m);
  assert.match(withNobody.stdout, /^\| python \| called \| 1 \| 0 \(0\.0%\) \| 0 \| 0 \| 0 \| 0 \| 1 \| 0 \(0\) \| – \|  \|  \|$/m);
} finally { fs.rmSync(runDir, { recursive: true, force: true }); }

const fixture = path.join(root, 'oracle/test/ts-missing');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-score-answers-'));
try {
  const snap = JSON.parse(fs.readFileSync(path.join(fixture, 'snapshot.json'), 'utf8')) as Snapshot;
  const via = snap.nodes.find((n) => n.name === 'viaIface');
  const direct = snap.nodes.find((n) => n.name === 'direct');
  const run = snap.nodes.find((n) => n.name === 'run' && n.start === 2);
  const file = snap.nodes.find((n) => n.id === 'file:shapes.ts');
  assert.ok(via && direct && run && file && file.end > 1);
  const dir = path.join(tmp, snap.subject.name, 'fixture');
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(fixture, path.join(dir, 'repo'), { recursive: true });
  const snapshotFile = path.join(dir, 'snapshot.json');
  const snapshotBytes = fs.readFileSync(path.join(fixture, 'snapshot.json'));
  fs.writeFileSync(snapshotFile, snapshotBytes);
  // A guessed edge at its target's own declaration: the pair track skips it before it reads the guess.
  const selfGuess = path.join(tmp, 'self-guess.json');
  fs.writeFileSync(selfGuess, JSON.stringify({ ...snap, edges: [...snap.edges,
    { kind: 'calls', src: via.id, dst: via.id, line: via.start, col: 0, provenance: 'heuristic' }] }));
  const self = loadProject(fixture, path.join(fixture, 'index.scip.json'), undefined, selfGuess, '', 'SPEC v9');
  const viaSelf = callees(self, 'viaIface', [via]);
  assert.deepEqual([viaSelf.skipped, viaSelf.answer.tp, viaSelf.answer.fp, viaSelf.guessed.total], [1, 0, 0, 0]);
  // The index keeps the call it could not resolve instead of an edge: the CLI's answer is a name match. Only a call
  // reference, from a node of the same caller, that names the callee counts.
  const held = snap.edges.find((e) => e.src === via.id && e.dst === run.id);
  const nameOnly = (ref: Partial<Snapshot['unresolved'][number]>) => {
    const bare = path.join(tmp, 'name-only.json');
    fs.writeFileSync(bare, JSON.stringify({ ...snap, edges: snap.edges.filter((e) => e !== held),
      unresolved: [{ src: via.id, file: via.file, line: held.line, name: 'shape.run', kind: 'calls', ...ref }] }));
    const scored = callees(loadProject(fixture, path.join(fixture, 'index.scip.json'), undefined, bare, '', 'SPEC v9'), 'viaIface', [run]);
    return [scored.guessed.byName, scored.answer.tp];
  };
  assert.deepEqual(nameOnly({}), [1, 0]);
  assert.deepEqual(nameOnly({ name: 'run' }), [1, 0]);
  assert.deepEqual(nameOnly({ name: 'rerun' }), [0, 1]);
  assert.deepEqual(nameOnly({ kind: 'imports' }), [0, 1]);
  assert.deepEqual(nameOnly({ src: direct.id }), [0, 1]);
  assert.deepEqual(nameOnly({ src: null }), [0, 1]);
  const corpus = path.join(tmp, 'test-corpus.txt');
  const pin = '1'.repeat(40);
  fs.writeFileSync(corpus, `fixture https://example.invalid/fixture ${pin} typescript MIT dev fixture - -\n`);
  const corpusBytes = fs.readFileSync(corpus);
  const scipDir = path.join(tmp, 'run/scip');
  fs.mkdirSync(scipDir, { recursive: true });
  const tables = path.join(tmp, 'run/tables.json');
  const gate = { corpus: path.basename(corpus), repos: ['fixture'], spec: SPEC_VERSION, split: 'dev', canonical: true, noiseGate: { typescript: {}, python: {} }, diagnostic: {} };
  fs.writeFileSync(tables, JSON.stringify(gate));
  const scip = path.join(scipDir, `fixture-${pin.slice(0, 12)}-test.scip.json`);
  fs.copyFileSync(path.join(fixture, 'index.scip.json'), scip);
  const scipBytes = fs.readFileSync(scip);
  const sample = path.join(tmp, 'sample.json');
  const answers = path.join(tmp, 'answers.json');
  const out = path.join(tmp, 'score.json');
  const sym = (name: string) => 'scip-typescript npm . . `shapes.ts`/' + name + '().';
  const q = { ...question, sym: sym('viaIface'), name: 'viaIface', callers: [sym('direct')], callees: [sym('Iface#run')] };
  const qSample = { corpus: path.basename(corpus), rule: committed.rule, items: [q] };
  const sampleBytes = JSON.stringify(qSample);
  fs.writeFileSync(sample, sampleBytes);
  const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
  const rawResponse = (targetNode = via, label = 'method run shapes.ts:2') => ({ tool: snap.subject.name,
    version: snap.subject.version ?? null, sample: path.basename(sample), results: [
      { ...row, dirn: 'callers' as const, targetNode, items: [{ node: direct }, { node: { ...file, end: 1 } }] },
      { ...row, targetNode, items: [{ node: run, label }] },
    ] });
  const capture = (collect: () => ReturnType<typeof rawResponse>) => captureAnswers(snap.subject.name, sample, tmp, scipDir, corpus, collect);
  const response = (targetNode = via, label?: string) => fs.writeFileSync(answers, JSON.stringify(
    capture(() => rawResponse(targetNode, label))));
  // Change a captured answer file and keep its digest consistent, to reach the checks behind the digest.
  const edit = (change: (data: CapturedAnswers) => void) => {
    const data = JSON.parse(fs.readFileSync(answers, 'utf8')) as CapturedAnswers;
    change(data);
    data.capture.answersSha256 = answersDigest(data);
    fs.writeFileSync(answers, JSON.stringify(data));
  };
  const cli = () => spawnSync(process.execPath, [path.join(root, 'answers/score.ts'), sample, answers, tmp, scipDir, corpus, tables, out], { encoding: 'utf8' });
  const rejects = (pattern: RegExp) => {
    const bad = cli();
    assert.ifError(bad.error);
    assert.equal(bad.status, 2, bad.stderr);
    assert.match(bad.stderr, pattern);
  };
  response();
  const good = cli();
  assert.ifError(good.error);
  assert.equal(good.status, 0, good.stderr);
  const result = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(result.spec, SPEC_VERSION);
  // SPEC §3 (v10.0): corpus v4's sample is scored by the frozen pair code, without `py-signature-scope`, and the result and its table say so.
  assert.equal(result.callerRule, 'SPEC v9'); assert.ok(good.stdout.startsWith(`${SPEC_VERSION} (callers by SPEC v9), answer track, `), good.stdout);
  assert.equal(result.development, true);
  assert.equal(result.split, 'dev');
  assert.match(good.stdout, /answer track, `dev` split, development result \(not canonical, SPEC §10\), /);
  assert.equal(result.adapterSha256, snap.subject.adapterSha256 ?? null);
  assert.ok(result.positionEncoding.fixture.oracle.length);
  assert.deepEqual(result.tables, { sha256: digest(JSON.stringify(gate)), spec: SPEC_VERSION, split: 'dev', canonical: true });
  assert.equal(result.summary.all.answered, 2);
  assert.deepEqual(result.summary.all.answer.recall, { mean: 1, questions: 2 });
  assert.deepEqual(result.summary.all.stored.recall, { mean: 1, questions: 2 });
  assert.match(good.stdout, /^\| all \| 2\/2 \| .*100\.0% \(n=2\) \/ 100\.0%/m);
  fs.writeFileSync(tables, JSON.stringify({ ...gate, diagnostic: { typescript: {} } }));
  const diagnostic = cli();
  assert.equal(diagnostic.status, 0, diagnostic.stderr);
  assert.match(diagnostic.stdout, /left out of the first three rows: typescript/);
  assert.match(diagnostic.stdout, /^\| all \| 0\/0 \| – \(n=0\) \/ – /m);
  assert.match(diagnostic.stdout, /^\| typescript \(diagnostic\) callers \| 1\/1 /m);
  const elsewhere = path.join(tmp, 'tables.json');
  fs.copyFileSync(tables, elsewhere);
  const otherRun = spawnSync(process.execPath, [path.join(root, 'answers/score.ts'), sample, answers, tmp, scipDir, corpus, elsewhere, out], { encoding: 'utf8' });
  assert.equal(otherRun.status, 2);
  assert.match(otherRun.stderr, /not from one run directory/);
  for (const split of ['heldout', undefined]) {
    fs.writeFileSync(tables, JSON.stringify({ ...gate, split }));
    rejects(/tables are for split (heldout|\(none\)), but the corpus puts fixture in dev/);
  }
  // A second sampled repository: in the other split, then in no corpus row.
  const twoRepos = JSON.stringify({ ...qSample, items: [q, { ...q, id: 'second', repo: 'second' }] });
  fs.writeFileSync(sample, twoRepos);
  fs.writeFileSync(tables, JSON.stringify({ ...gate, repos: ['fixture', 'second'] }));
  for (const [row, refusal] of [
    [`second https://example.invalid/second ${pin} typescript MIT heldout fixture - -\n`, /tables are for split dev, but the corpus puts second in heldout/],
    ['', /unknown repository second/],
  ] as const) {
    fs.writeFileSync(corpus, corpusBytes + row);
    edit((data) => { data.capture.sampleSha256 = digest(twoRepos); data.capture.corpusSha256 = digest(corpusBytes + row); });
    rejects(refusal);
  }
  fs.writeFileSync(corpus, corpusBytes);
  fs.writeFileSync(sample, sampleBytes);
  response();
  fs.writeFileSync(tables, JSON.stringify({ ...gate, corpus: 'other.txt' }));
  rejects(/tables are for a different corpus file/);
  fs.writeFileSync(tables, JSON.stringify(gate));
  assert.equal(result.summary.all.unmapped, 0);
  assert.equal(result.sampleSha256, digest(sampleBytes));
  assert.equal(result.inputs.fixture.snapshotSha256, digest(snapshotBytes));
  assert.equal(result.inputs.fixture.scipSha256, digest(scipBytes));

  // The same filename, question ID and repo can identify a different oracle-confirmed question.
  response(null);
  fs.writeFileSync(sample, JSON.stringify({ ...qSample, items: [
    { ...q, sym: sym('Iface#run'), name: 'run', callers: [sym('direct'), sym('viaIface')], callees: [] },
  ] }));
  rejects(/sample digest mismatch/);
  fs.writeFileSync(sample, sampleBytes);
  response();
  // Removing only the edges keeps all node coordinates and the version identical.
  fs.writeFileSync(snapshotFile, JSON.stringify({ ...snap, edges: [] }));
  rejects(/snapshot digest mismatch/);
  fs.writeFileSync(snapshotFile, snapshotBytes);
  const legacy = JSON.parse(fs.readFileSync(answers, 'utf8'));
  delete legacy.capture;
  fs.writeFileSync(answers, JSON.stringify(legacy));
  rejects(/capture metadata required/);
  response({ ...via, start: via.start + 1 });
  rejects(/from another snapshot/);

  // Each of these can move a score while every sampled oracle pair stays the same.
  const source = path.join(dir, 'repo/shapes.ts');
  const sourceBytes = fs.readFileSync(source);
  response();
  fs.writeFileSync(scip, Buffer.concat([scipBytes, Buffer.from('\n')]));
  rejects(/SCIP index digest mismatch/);
  fs.writeFileSync(scip, scipBytes);
  fs.writeFileSync(source, Buffer.concat([sourceBytes, Buffer.from('// edited\n')]));
  rejects(/source tree digest mismatch/);
  fs.writeFileSync(source, sourceBytes);
  // The oracle reads every file the index names inside the repository, also one Git does not track or that is a link
  // (one that leads out of the repository it never reads: #325).
  const git = (...args: string[]) => assert.equal(spawnSync('git', ['-C', path.join(dir, 'repo'), ...args]).status, 0);
  git('init', '-q');
  fs.symlinkSync('loop', path.join(dir, 'repo/loop'));
  git('add', 'case.json', 'loop');
  response();
  assert.equal(cli().status, 0);
  fs.writeFileSync(source, Buffer.concat([sourceBytes, Buffer.from('// edited\n')]));
  rejects(/source tree digest mismatch/);
  fs.rmSync(path.join(dir, 'repo/loop'));
  const linked = path.join(dir, 'repo', 'linked.ts');
  fs.writeFileSync(linked, sourceBytes);
  fs.rmSync(source);
  fs.symlinkSync(linked, source);
  response();
  assert.equal(cli().status, 0);
  fs.appendFileSync(linked, '// edited\n');
  rejects(/source tree digest mismatch/);
  // a source linked out of the repository: the oracle never reads it (its document is left out, and its text reads as
  // empty), so the pairs differ from the frozen sample and scoring refuses (#325)
  const away = path.join(tmp, 'away.ts');
  fs.writeFileSync(away, sourceBytes); fs.rmSync(source); fs.symlinkSync(away, source);
  response();
  rejects(/oracle pairs differ from the frozen sample/);
  // The capture's source digest reads no file outside the repository either (#325): not one reached through a link,
  // one the index names (`go test`'s build cache) or one the snapshot names. Each digests as missing, so one that is
  // there, edited or gone gives the same digest.
  const scipOut = path.join(tmp, 'outside.scip.json');
  const scipJson = JSON.parse(scipBytes.toString());
  fs.writeFileSync(scipOut, JSON.stringify({ ...scipJson, documents: [...scipJson.documents, { ...scipJson.documents[0], relative_path: '../index-named.ts' }] }));
  fs.writeFileSync(snapshotFile, JSON.stringify({ ...snap, nodes: [...snap.nodes, { ...file, id: 'file:../snapshot-named.ts', file: '../snapshot-named.ts' }] }));
  const outside = [away, path.join(dir, 'index-named.ts'), path.join(dir, 'snapshot-named.ts')];
  const sourceSha = () => repoInputs(tmp, snap.subject.name, 'fixture', scipOut).sourceSha256;
  for (const f of outside.slice(1)) fs.rmSync(f, { force: true });
  fs.rmSync(away);
  const missing = sourceSha();
  for (const f of outside) fs.writeFileSync(f, sourceBytes);
  assert.equal(sourceSha(), missing, 'an outside file that is there is not read');
  for (const f of outside) fs.appendFileSync(f, '// edited\n');
  assert.equal(sourceSha(), missing, 'an edited outside file is not read');
  fs.writeFileSync(snapshotFile, snapshotBytes);
  fs.rmSync(source);
  fs.writeFileSync(source, sourceBytes);
  response();
  fs.appendFileSync(corpus, '# edited\n');
  rejects(/corpus digest mismatch/);
  fs.writeFileSync(corpus, corpusBytes);
  const dropped = JSON.parse(fs.readFileSync(answers, 'utf8'));
  dropped.results[0].items.pop();
  fs.writeFileSync(answers, JSON.stringify(dropped));
  rejects(/answers digest mismatch/);

  response();
  edit((data) => { data.version = 'other'; });
  rejects(/different subject builds/);
  response();
  edit((data) => { data.tool = 'other'; });
  rejects(/unknown subject/);
  response();
  edit((data) => { data.results[0].items[0].node.end++; });
  rejects(/from another snapshot/);
  response();
  edit((data) => { data.results[0].items[1].node = { ...file, id: 'file:gone.ts', file: 'gone.ts', name: 'gone.ts', end: 1 }; });
  rejects(/from another snapshot/);
  response();
  const second = scip.replace('-test', '-second');
  fs.copyFileSync(scip, second);
  rejects(/expected one SCIP/);
  fs.rmSync(second);
  fs.writeFileSync(corpus, corpusBytes.toString().replace(' typescript ', ' python '));
  response();
  rejects(/corpus language mismatch/);
  fs.writeFileSync(corpus, corpusBytes.toString().replace(/- -\n$/, '- shapes.ts\n'));
  response();
  rejects(/oracle pairs differ/);
  fs.writeFileSync(corpus, corpusBytes);
  fs.writeFileSync(sample, JSON.stringify({ ...qSample, corpus: 'other.txt' }));
  response();
  rejects(/different corpus file/);
  // A sample of the next corpus is scored by the new caller rule and says so; one that names no known rule is refused.
  fs.writeFileSync(sample, JSON.stringify({ ...qSample, rule: nextRule, items: [{ ...q, group: 'called' }] }));
  response();
  const next = cli();
  assert.equal(next.status, 0, next.stderr);
  assert.ok(next.stdout.startsWith(`${SPEC_VERSION} (callers by SPEC v10), answer track, `), next.stdout);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).callerRule, 'SPEC v10');
  fs.writeFileSync(sample, JSON.stringify({ ...qSample, rule: 'another rule' }));
  response();
  rejects(/no known sampling rule/);
  fs.writeFileSync(sample, sampleBytes);
  assert.throws(() => capture(() => ({ ...rawResponse(), tool: 'other' })), /different subject or sample/);
  assert.throws(() => capture(() => ({ ...rawResponse(), sample: 'other.json' })), /different subject or sample/);
  // Only codegraph's labels are read as relations.
  fs.cpSync(dir, path.join(tmp, 'code-graph-rag/fixture'), { recursive: true });
  const unlabelled = captureAnswers('code-graph-rag', sample, tmp, scipDir, corpus, () => (
    { ...rawResponse(via, 'method run shapes.ts:2 [references]'), tool: 'code-graph-rag' }));
  assert.equal(unlabelled.results[1].items[0].relations, undefined);

  // The snapshot holds the call, so the label adds a relation and takes nothing away.
  response(via, 'method run shapes.ts:2 [references]');
  assert.equal(cli().status, 0);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).summary.callees.answer.pooledRecall, 1);
  fs.writeFileSync(snapshotFile, JSON.stringify({ ...snap, edges: snap.edges.map((e) => (
    e.src === via.id && e.dst === run.id ? { ...e, kind: 'references' } : e)) }));
  response(via, 'method run shapes.ts:2 [references]');
  const nonCall = cli();
  assert.ifError(nonCall.error);
  assert.equal(nonCall.status, 0, nonCall.stderr);
  const excluded = JSON.parse(fs.readFileSync(out, 'utf8')).summary.callees;
  assert.equal(excluded.answer.pooledRecall, 0);
  assert.equal(excluded.nonCall, 1);
  assert.equal(excluded.answer.judged, 0);
  fs.writeFileSync(snapshotFile, snapshotBytes);

  // One result covers several repositories, so their snapshots must come from one adapter.
  const twin = path.join(tmp, snap.subject.name, 'twin');
  fs.cpSync(dir, twin, { recursive: true });
  fs.copyFileSync(scip, path.join(scipDir, `twin-${pin.slice(0, 12)}-test.scip.json`));
  fs.writeFileSync(corpus, corpusBytes.toString() + corpusBytes.toString().replaceAll('fixture', 'twin'));
  fs.writeFileSync(sample, JSON.stringify({ ...qSample, items: [q, { ...q, id: 'q002', repo: 'twin' }] }));
  fs.writeFileSync(tables, JSON.stringify({ ...gate, repos: ['fixture', 'twin'] }));
  response();
  assert.equal(cli().status, 0);
  fs.writeFileSync(path.join(twin, 'snapshot.json'), JSON.stringify({ ...snap, subject: { ...snap.subject, adapterSha256: 'f'.repeat(64) } }));
  response();
  rejects(/twin: snapshots come from different adapters/);
  fs.writeFileSync(corpus, corpusBytes);
  fs.writeFileSync(sample, sampleBytes);

  assert.throws(() => capture(() => {
    fs.writeFileSync(sample, sampleBytes + '\n');
    return rawResponse();
  }), /sample changed during collection/);
  fs.writeFileSync(sample, sampleBytes);
  assert.throws(() => capture(() => {
    fs.writeFileSync(snapshotFile, JSON.stringify({ ...snap, edges: [] }));
    return rawResponse();
  }), /snapshot changed during collection/);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('ok    answer scoring: mapping, denominators, failures, provenance and CLI');
