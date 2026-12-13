#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Snapshot } from '../lib/types.ts';
import { captureAnswers } from './capture.ts';
import { scoreQuestion, scoreSample, summarize } from './score.ts';

const key = (a: string, b: string) => `${a}/${b}`;
const pairs = (...rows: [string, string][]) => new Map(rows.map((pair) => [key(...pair), pair]));
const project = {
  oracle: pairs(['from', 'f'], ['f', 'one'], ['f', 'two']),
  decoratorOnly: pairs(['f', 'decorator']),
  subject: pairs(['from', 'f'], ['f', 'one'], ['f', 'wrong'], ['f', 'decorator']),
  voiced: new Set([key('f', 'wrong'), key('f', 'decorator')]),
  key, mapCaller: ({ ssimple }) => ssimple, mapTarget: ({ tname }) => tname,
  answers: (_caller, callee) => ['wrong', 'decorator'].includes(callee),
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
const emptyCut = scoreQuestion(question, 'callees', project, { ...row, truncated: true, items: [] });
assert.equal(emptyCut.answer.recallAtCutoff, 0);
const reference = { ...row, truncated: true, items: [{ node: node('one'), nonCall: true }] };
const onlyReference = scoreQuestion(question, 'callees', project, reference);
assert.equal(onlyReference.answer.tp, 0);
assert.equal(onlyReference.answer.recallAtCutoff, 0);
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
assert.equal(summarize([]).answer.recall, null);
assert.equal(scoreQuestion({ ...question, callees: [] }, 'callees', { ...project, oracle: pairs() }).answer.recall, null);
assert.throws(() => scoreSample([question], [row, row], () => project), /duplicate answer/);
assert.throws(() => scoreSample([question], [{ ...row, repo: 'other' }], () => project), /unexpected/);
assert.throws(() => scoreSample([question], [{ ...row, dirn: 'inbound' as never }], () => project), /unexpected/);
assert.throws(() => scoreQuestion({ ...question, callees: ['one', 'different'] }, 'callees', project, row), /oracle pairs differ/);

// Run the new entry point against a known decoded SCIP index and the snapshot that supplies the answer nodes.
const root = path.resolve(import.meta.dirname, '..');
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
  const corpus = path.join(tmp, 'test-corpus.txt');
  const pin = '1'.repeat(40);
  fs.writeFileSync(corpus, `fixture https://example.invalid/fixture ${pin} typescript MIT dev fixture - -\n`);
  fs.copyFileSync(path.join(fixture, 'index.scip.json'), path.join(tmp, `fixture-${pin.slice(0, 12)}-test.scip.json`));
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
  const response = (targetNode = via, label?: string) => fs.writeFileSync(answers, JSON.stringify(
    captureAnswers(snap.subject.name, sample, tmp, () => rawResponse(targetNode, label))));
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
  assert.match(result.inputs.fixture.scipSha256, /^[a-f0-9]{64}$/);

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

  response(via, 'method run shapes.ts:2 [references]');
  const nonCall = cli();
  assert.ifError(nonCall.error);
  assert.equal(nonCall.status, 0, nonCall.stderr);
  const excluded = JSON.parse(fs.readFileSync(out, 'utf8')).summary.callees;
  assert.equal(excluded.answer.recall, 0);
  assert.equal(excluded.nonCall, 1);
  assert.equal(excluded.answer.judged, 0);

  assert.throws(() => captureAnswers(snap.subject.name, sample, tmp, () => {
    fs.writeFileSync(sample, sampleBytes + '\n');
    return rawResponse();
  }), /sample changed during collection/);
  fs.writeFileSync(sample, sampleBytes);
  assert.throws(() => captureAnswers(snap.subject.name, sample, tmp, () => {
    fs.writeFileSync(snapshotFile, JSON.stringify({ ...snap, edges: [] }));
    return rawResponse();
  }), /snapshot changed during collection/);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('ok    answer scoring: mapping, denominators, failures, provenance and CLI');
