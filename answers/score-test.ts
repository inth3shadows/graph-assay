#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Snapshot } from '../lib/types.ts';
import { answersDigest, captureAnswers, codegraphRow } from './capture.ts';
import type { CapturedAnswers } from './capture.ts';
import { loadProject, scoreQuestion, scoreSample, summarize } from './score.ts';

const key = (a: string, b: string) => `${a}/${b}`;
const pairs = (...rows: [string, string][]) => new Map(rows.map((pair) => [key(...pair), pair]));
const project = {
  oracle: pairs(['from', 'f'], ['f', 'one'], ['f', 'two']),
  decoratorOnly: pairs(['f', 'decorator']),
  subject: pairs(['from', 'f'], ['f', 'one'], ['f', 'wrong'], ['f', 'decorator']),
  voiced: new Set([key('f', 'wrong'), key('f', 'decorator')]),
  key, mapCaller: ({ ssimple }) => ssimple, mapTarget: ({ tname }) => tname,
  answers: (_caller, callee) => ['wrong', 'decorator', 'guess'].includes(callee),
  guessed: new Set<string>(), skipped: new Set<string>(), excluded: () => false,
  nodeCalls: (id: string) => ['one', 'from'].includes(id),
};
const question = { id: 'q001', repo: 'fixture', lang: 'typescript', bin: '1', sym: 'f', name: 'f', callers: ['from'], callees: ['one', 'two'] };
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
assert.equal(summarize([cut]).answer.recallAtCutoff, 1);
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
// Another node of the same definition makes the call; the labelled node itself does not.
const sibling = scoreQuestion(question, 'callees', { ...project, mapTarget: ({ tname }) => tname.replace(/-constant$/, '') }, {
  ...reference, items: [{ node: node('one-constant'), relations: ['references'] }] });
assert.deepEqual([sibling.answer.tp, sibling.nonCall], [0, 1]);
// A pair the snapshot only guesses earns nothing on either side; one it also asserts is scored.
const guessing = { ...project, guessed: new Set([key('f', 'one'), key('f', 'two'), key('f', 'guess')]) };
const guesses = scoreQuestion(question, 'callees', guessing, { ...row, items: ['one', 'two', 'two', 'guess'].map((name) => ({ node: node(name) })) });
assert.deepEqual(guesses.answer, { tp: 1, fp: 0, unaligned: 0, precision: 1, recall: 0.5, recallAtCutoff: 0.5 });
assert.deepEqual(guesses.guessed, { total: 2, found: 1 });
assert.equal(summarize([guesses]).guessedFound, 1);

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
const failed = scoreQuestion(question, 'callees', project, { ...row, error: 'query failed' });
assert.equal(failed.answer.recall, 0);
assert.equal(failed.stored.recall, 0.5);

const missing = scoreSample([question], [row], () => project);
assert.equal(missing[0].status, 'missing');
const summary = summarize(missing);
assert.equal(summary.questions, 2);
assert.equal(summary.answered, 1);
assert.equal(summary.missing, 1);
assert.equal(summary.answer.recall, 1 / 3);
assert.equal(summary.answer.macroRecall, 1 / 4);
const counted = summarize([scoreQuestion(question, 'callees', project, { ...row, ambiguous: true, stable: false }), wrongTarget, unknown, failed]);
assert.deepEqual([counted.answered, counted.errors, counted.wrongTarget, counted.unknownTarget], [2, 1, 1, 1]);
assert.deepEqual([counted.ambiguous, counted.instabilityChecked, counted.unstable], [1, 1, 1]);
assert.equal(summarize([]).answer.recall, null);
assert.equal(scoreQuestion({ ...question, callees: [] }, 'callees', { ...project, oracle: pairs() }).answer.recall, null);
assert.throws(() => scoreSample([question], [row, row], () => project), /duplicate answer/);
assert.throws(() => scoreSample([question, question], [row], () => project), /duplicate question/);
assert.throws(() => scoreSample([question], [{ ...row, repo: 'other' }], () => project), /unexpected/);
assert.throws(() => scoreSample([question], [{ ...row, dirn: 'inbound' as never }], () => project), /unexpected/);
assert.throws(() => scoreQuestion({ ...question, callees: ['one', 'different'] }, 'callees', project, row), /oracle pairs differ/);

// Run the new entry point against a known decoded SCIP index and the snapshot that supplies the answer nodes.
const root = path.resolve(import.meta.dirname, '..');
// The stored track's skips and the corpus row's exclusions hold for answers too.
const caseProject = (name: string, lang: string, exclude = '') => {
  const dir = path.join(root, 'oracle/test', name);
  return loadProject(dir, path.join(dir, 'index.scip.json'), lang, path.join(dir, 'snapshot.json'), exclude);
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
const vendored = { id: 'v', name: 'vendored', kind: 'function', file: 'vendor/lib/util.py', start: 1, end: 2 };
const outside = callees(caseProject('py-exclude', 'python', 'vendor'), 'run', [vendored]);
assert.equal(outside.skipped, 1);
assert.deepEqual([outside.answer.tp, outside.answer.fp], [0, 0]);
assert.equal(callees(caseProject('py-exclude', 'python'), 'run', [vendored]).answer.tp, 1);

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
    { kind: 'calls', src: via.id, dst: via.id, line: via.start, col: 0, provenance: 'heuristic' },
    { kind: 'references', src: direct.id, dst: file.id, line: 1, col: 0, provenance: null },
    { kind: 'calls', src: run.id, dst: file.id, line: 1, col: 0, provenance: null }] }));
  const self = loadProject(fixture, path.join(fixture, 'index.scip.json'), undefined, selfGuess, '');
  const viaSelf = callees(self, 'viaIface', [via]);
  assert.deepEqual([viaSelf.skipped, viaSelf.answer.tp, viaSelf.answer.fp, viaSelf.guessed.total], [1, 0, 0, 0]);
  // A labelled row counts by its own call, also to a target node that maps to no definition.
  const toFile = { id: file.id, symbol: 'none' };
  assert.equal(self.pairs.nodeCalls(run.id, toFile, 'callers'), true);
  assert.equal(self.pairs.nodeCalls(direct.id, toFile, 'callers'), false);
  assert.equal(self.pairs.nodeCalls(run.id, { symbol: self.pairs.mapCaller({ sfile: via.file, ssimple: via.name, skind: via.kind, sstart: via.start, send: via.end }) }, 'callees'), true);
  const corpus = path.join(tmp, 'test-corpus.txt');
  const pin = '1'.repeat(40);
  fs.writeFileSync(corpus, `fixture https://example.invalid/fixture ${pin} typescript MIT dev fixture - -\n`);
  const corpusBytes = fs.readFileSync(corpus);
  const scip = path.join(tmp, `fixture-${pin.slice(0, 12)}-test.scip.json`);
  fs.copyFileSync(path.join(fixture, 'index.scip.json'), scip);
  const scipBytes = fs.readFileSync(scip);
  const sample = path.join(tmp, 'sample.json');
  const answers = path.join(tmp, 'answers.json');
  const out = path.join(tmp, 'score.json');
  const sym = (name: string) => 'scip-typescript npm . . `shapes.ts`/' + name + '().';
  const q = { ...question, sym: sym('viaIface'), name: 'viaIface', callers: [sym('direct')], callees: [sym('Iface#run')] };
  const qSample = { corpus: path.basename(corpus), items: [q] };
  const sampleBytes = JSON.stringify(qSample);
  fs.writeFileSync(sample, sampleBytes);
  const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
  const rawResponse = (targetNode = via, label = 'method run shapes.ts:2') => ({ tool: snap.subject.name,
    version: snap.subject.version ?? null, sample: path.basename(sample), results: [
      { ...row, dirn: 'callers' as const, targetNode, items: [{ node: direct }, { node: { ...file, end: 1 } }] },
      { ...row, targetNode, items: [{ node: run, label }] },
    ] });
  const capture = (collect: () => ReturnType<typeof rawResponse>) => captureAnswers(snap.subject.name, sample, tmp, tmp, corpus, collect);
  const response = (targetNode = via, label?: string) => fs.writeFileSync(answers, JSON.stringify(
    capture(() => rawResponse(targetNode, label))));
  // Change a captured answer file and keep its digest consistent, to reach the checks behind the digest.
  const edit = (change: (data: CapturedAnswers) => void) => {
    const data = JSON.parse(fs.readFileSync(answers, 'utf8')) as CapturedAnswers;
    change(data);
    data.capture.answersSha256 = answersDigest(data);
    fs.writeFileSync(answers, JSON.stringify(data));
  };
  const cli = () => spawnSync(process.execPath, [path.join(root, 'answers/score.ts'), sample, answers, tmp, tmp, corpus, out], { encoding: 'utf8' });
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
  assert.equal(result.draft, true);
  assert.equal(result.summary.all.answered, 2);
  assert.equal(result.summary.all.answer.recall, 1);
  assert.equal(result.summary.all.stored.recall, 1);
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
  // The oracle reads every file the index names, also one Git does not track or that is a link.
  const git = (...args: string[]) => assert.equal(spawnSync('git', ['-C', path.join(dir, 'repo'), ...args]).status, 0);
  git('init', '-q');
  git('add', 'case.json');
  response();
  assert.equal(cli().status, 0);
  fs.writeFileSync(source, Buffer.concat([sourceBytes, Buffer.from('// edited\n')]));
  rejects(/source tree digest mismatch/);
  const linked = path.join(tmp, 'linked.ts');
  fs.writeFileSync(linked, sourceBytes);
  fs.rmSync(source);
  fs.symlinkSync(linked, source);
  response();
  assert.equal(cli().status, 0);
  fs.appendFileSync(linked, '// edited\n');
  rejects(/source tree digest mismatch/);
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
  fs.writeFileSync(sample, sampleBytes);
  assert.throws(() => capture(() => ({ ...rawResponse(), tool: 'other' })), /different subject or sample/);
  assert.throws(() => capture(() => ({ ...rawResponse(), sample: 'other.json' })), /different subject or sample/);
  // Only codegraph's labels are read as relations.
  fs.cpSync(dir, path.join(tmp, 'code-graph-rag/fixture'), { recursive: true });
  const unlabelled = captureAnswers('code-graph-rag', sample, tmp, tmp, corpus, () => (
    { ...rawResponse(via, 'method run shapes.ts:2 [references]'), tool: 'code-graph-rag' }));
  assert.equal(unlabelled.results[1].items[0].relations, undefined);

  // The snapshot holds the call, so the label adds a relation and takes nothing away.
  response(via, 'method run shapes.ts:2 [references]');
  assert.equal(cli().status, 0);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).summary.callees.answer.recall, 1);
  fs.writeFileSync(snapshotFile, JSON.stringify({ ...snap, edges: snap.edges.map((e) => (
    e.src === via.id && e.dst === run.id ? { ...e, kind: 'references' } : e)) }));
  response(via, 'method run shapes.ts:2 [references]');
  const nonCall = cli();
  assert.ifError(nonCall.error);
  assert.equal(nonCall.status, 0, nonCall.stderr);
  const excluded = JSON.parse(fs.readFileSync(out, 'utf8')).summary.callees;
  assert.equal(excluded.answer.recall, 0);
  assert.equal(excluded.nonCall, 1);
  assert.equal(excluded.answer.judged, 0);
  fs.writeFileSync(snapshotFile, snapshotBytes);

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
