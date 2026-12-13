#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readRepos } from '../differential/builds.ts';
import { isMain } from '../lib/main.ts';
import { SUBJECT_NAMES } from '../lib/subjects/names.ts';
import type { SnapshotNode } from '../lib/types.ts';
import { createContext } from '../oracle/context.ts';
import { missing } from '../oracle/missing.ts';
import { CAPTURE_SCHEMA, digest, fileDigest, snapshotPath } from './capture.ts';
import type { Answer, CapturedAnswers } from './capture.ts';
import { pairTrackFull } from './pairs-full.ts';

const directions = ['callers', 'callees'] as const;
type Direction = typeof directions[number];
type Question = { id: string; repo: string; lang: string; bin: string; sym: string; name: string; callers: string[]; callees: string[] };
type PairIndex = ReturnType<typeof pairTrackFull>;
type Project = Pick<PairIndex, 'oracle' | 'decoratorOnly' | 'subject' | 'voiced' | 'key' | 'mapCaller' | 'mapTarget' | 'answers'>;

const asCaller = (n: SnapshotNode) => ({ sfile: n.file, ssimple: n.name, skind: n.kind, sstart: n.start, send: n.end });
const asTarget = (n: SnapshotNode) => ({ tfile: n.file, tname: n.name, tstart: n.start, tend: n.end });
const fraction = (num: number, den: number) => den === 0 ? null : num / den;
const questionKey = (id: string, dir: Direction) => `${id}/${dir}`;

function incident(pairs: Iterable<[string, string]>, symbol: string, dir: Direction) {
  const result = new Set<string>();
  const end = dir === 'callers' ? 1 : 0;
  for (const pair of pairs) if (pair[end] === symbol) result.add(pair[1 - end]);
  return result;
}

function count(symbols: Iterable<string>, truth: Set<string>, judged: (symbol: string) => boolean) {
  let tp = 0, fp = 0, unaligned = 0;
  for (const symbol of symbols) {
    if (truth.has(symbol)) tp++;
    else if (judged(symbol)) fp++;
    else unaligned++;
  }
  return { tp, fp, unaligned, precision: fraction(tp, tp + fp), recall: fraction(tp, truth.size) };
}

export function scoreQuestion(q: Question, dir: Direction, p: Project, row?: Answer) {
  const truth = incident(p.oracle.values(), q.sym, dir);
  const sampleTruth = new Set(q[dir]);
  if (truth.size !== sampleTruth.size || [...truth].some((symbol) => !sampleTruth.has(symbol))) {
    throw new Error(`${q.repo} ${questionKey(q.id, dir)}: oracle pairs differ from the frozen sample`);
  }
  const decorators = incident(p.decoratorOnly.values(), q.sym, dir);
  const pairKey = (other: string) => dir === 'callers' ? p.key(other, q.sym) : p.key(q.sym, other);
  const target = row?.targetNode && p.mapTarget(asTarget(row.targetNode));
  const targetIdentity = !target ? 'unknown' : target === q.sym ? 'matched' : 'wrong';
  const status = !row ? 'missing' : row.error ? 'error' : targetIdentity === 'wrong' ? 'wrong-target' : 'answered';
  const shown = row?.items.length ?? 0;
  const seen = new Map<string, Set<string>>();
  let unmapped = 0, nonCall = 0;
  if (status === 'answered') for (const item of row.items) {
    if (item.nonCall) { nonCall++; continue; }
    const { node } = item;
    const symbol = node && (dir === 'callers' ? p.mapCaller(asCaller(node)) : p.mapTarget(asTarget(node)));
    if (!symbol) { unmapped++; continue; }
    const names = seen.get(symbol) ?? new Set<string>();
    names.add(node.name);
    seen.set(symbol, names);
  }
  const judged = (other: string) => !decorators.has(other) && (dir === 'callers'
    ? p.answers(other, q.sym, q.name.replace(/^#/, ''))
    : [...seen.get(other)].some((name) => p.answers(q.sym, other, name)));
  const answer = count(seen.keys(), truth, judged);
  const stored = count(incident(p.subject.values(), q.sym, dir), truth, (other) =>
    !decorators.has(other) && p.voiced.has(pairKey(other)));
  const cutoff = status === 'answered' && row.truncated && shown > 0 ? Math.min(shown, truth.size) : truth.size;
  return {
    id: q.id, repo: q.repo, lang: q.lang, bin: q.bin, dir, status, targetIdentity, error: row?.error ?? null,
    stable: row?.stable ?? null, ambiguous: row?.ambiguous ?? false, truncated: row?.truncated ?? false,
    oracle: truth.size, shown, unmapped, nonCall, cutoff, answer: { ...answer, recallAtCutoff: fraction(answer.tp, cutoff) }, stored,
  };
}

type ScoreRow = ReturnType<typeof scoreQuestion>;

export function summarize(rows: ScoreRow[]) {
  const sum = (f: (row: ScoreRow) => number) => rows.reduce((total, row) => total + f(row), 0);
  const countStatus = (status: ScoreRow['status']) => rows.filter((row) => row.status === status).length;
  const truth = sum((row) => row.oracle);
  const measure = (side: 'answer' | 'stored') => {
    const tp = sum((row) => row[side].tp);
    const fp = sum((row) => row[side].fp);
    const nonempty = rows.filter((row) => row.oracle > 0);
    return {
      precision: fraction(tp, tp + fp), recall: fraction(tp, truth),
      macroRecall: fraction(sum((row) => row[side].recall ?? 0), nonempty.length),
      judged: tp + fp, unaligned: sum((row) => row[side].unaligned),
    };
  };
  return {
    questions: rows.length, answered: countStatus('answered'), missing: countStatus('missing'),
    errors: countStatus('error'), wrongTarget: countStatus('wrong-target'),
    unknownTarget: rows.filter((row) => row.status === 'answered' && row.targetIdentity === 'unknown').length,
    ambiguous: rows.filter((row) => row.ambiguous).length, truncated: rows.filter((row) => row.truncated).length,
    instabilityChecked: rows.filter((row) => row.stable !== null).length,
    unstable: rows.filter((row) => row.stable === false).length,
    unmapped: sum((row) => row.unmapped), nonCall: sum((row) => row.nonCall), oracle: truth,
    answer: { ...measure('answer'), recallAtCutoff: fraction(sum((row) => row.answer.tp), sum((row) => row.cutoff)) },
    stored: measure('stored'),
  };
}

export function scoreSample(questions: Question[], results: Answer[], project: (repo: string) => Project) {
  const ids = new Map(questions.map((q) => [q.id, q.repo]));
  if (!ids.size || ids.size !== questions.length) throw new Error('empty sample or duplicate question IDs');
  const byQuestion = new Map<string, Answer>();
  for (const row of results) {
    const key = questionKey(row.id, row.dirn);
    if (!directions.includes(row.dirn) || !ids.has(row.id) || ids.get(row.id) !== row.repo || byQuestion.has(key)) {
      throw new Error(`unexpected or duplicate answer ${row.repo} ${key}`);
    }
    if (!Array.isArray(row.items) || (row.error !== null && typeof row.error !== 'string')) throw new Error(`invalid answer ${key}`);
    byQuestion.set(key, row);
  }
  return questions.flatMap((q) => directions.map((dir) => scoreQuestion(q, dir, project(q.repo), byQuestion.get(questionKey(q.id, dir)))));
}

function loadProject(repo: string, scipFile: string, lang: string, snapshot: string, exclude: string) {
  const ctx = createContext({ repo, scipFile, lang, snapshot, exclude, missing: true, redact: false, allSites: true, show: 0, disabled: new Set() });
  const log = console.log;
  console.log = () => {};
  try { missing(ctx); } finally { console.log = log; }
  // The same missing-site projection the frozen oracle-dump.ts uses to derive the sample.
  const units = ctx.allSites.map((site) => {
    const i = site.site.lastIndexOf(':');
    return { file: site.site.slice(0, i), line: Number(site.site.slice(i + 1)), sym: site.scip, decorator: site.key.startsWith('decorator|') };
  });
  return { snapshot: ctx.snap, pairs: pairTrackFull(ctx, units, []) };
}

function checkNodes(nodes: SnapshotNode[], files: string[], rows: Answer[]) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const paths = new Set(files);
  for (const row of rows) for (const node of [row.targetNode, ...row.items.map((item) => item.node)]) {
    if (!node) continue;
    const recorded = byId.get(node.id);
    // The frozen collector represents every file: ID with this synthetic span, even when a node exists.
    if (node.id === `file:${node.file}` && node.kind === 'file' && node.name === path.basename(node.file) &&
        node.start === 1 && node.end === 1 && paths.has(node.file)) continue;
    if (!recorded || recorded.file !== node.file || recorded.kind !== node.kind || recorded.name !== node.name ||
        recorded.start !== node.start || recorded.end !== node.end) {
      throw new Error(`${row.repo} ${questionKey(row.id, row.dirn)}: answer node ${node.id} is from another snapshot`);
    }
  }
}

function main([sampleFile, answersFile, scratch, scipDir, corpusFile, out, ...extra]: string[]) {
  if (!out || extra.length) throw new Error('usage: node answers/score.ts <sample.json> <answers.json> <scratch dir> <scip dir> <corpus file> <out.json>');
  const sampleBytes = fs.readFileSync(sampleFile);
  const answerBytes = fs.readFileSync(answersFile);
  const sample = JSON.parse(sampleBytes.toString()) as { corpus: string; items: Question[] };
  const answers = JSON.parse(answerBytes.toString()) as CapturedAnswers;
  const sampleSha256 = digest(sampleBytes);
  if (sample.corpus !== path.basename(corpusFile)) throw new Error('sample names a different corpus file');
  if (!SUBJECT_NAMES.includes(answers.tool)) throw new Error('unknown subject');
  if (answers.capture?.schema !== CAPTURE_SCHEMA) throw new Error('capture metadata required; use answers/capture.ts');
  if (sampleSha256 !== answers.capture.sampleSha256) throw new Error('sample digest mismatch');
  const corpusSha256 = fileDigest(corpusFile);
  const repos = new Map(readRepos(corpusFile).map((repo) => [repo.name, repo]));
  const scipFiles = fs.readdirSync(scipDir);
  const projects = new Map<string, Project>();
  const inputs = new Map<string, { scipSha256: string; snapshotSha256: string }>();
  const rows = scoreSample(sample.items, answers.results, (name) => {
    if (projects.has(name)) return projects.get(name);
    const row = repos.get(name);
    if (!row || !/^[\w-][\w.-]*$/.test(name)) throw new Error(`unknown repository ${name}`);
    if (!sample.items.filter((q) => q.repo === name).every((q) => q.lang === row.language)) throw new Error(`${name}: corpus language mismatch`);
    const matches = scipFiles.filter((file) => file.startsWith(`${name}-${row.sha.slice(0, 12)}-`) && /\.scip(?:\.json)?$/.test(file));
    if (matches.length !== 1) throw new Error(`${name}: expected one SCIP for the corpus pin, found ${matches.length}`);
    const base = path.join(scratch, answers.tool, name);
    const snapshotFile = snapshotPath(scratch, answers.tool, name);
    const snapshotSha256 = fileDigest(snapshotFile);
    if (snapshotSha256 !== answers.capture.snapshotSha256?.[name]) throw new Error(`${name}: snapshot digest mismatch`);
    const scipFile = path.join(scipDir, matches[0]);
    const scipSha256 = fileDigest(scipFile);
    const lang = ['typescript', 'javascript'].includes(row.language) ? undefined : row.language;
    const { snapshot, pairs } = loadProject(path.join(base, 'repo'), scipFile, lang, snapshotFile, row.exclude.join(','));
    if (fileDigest(snapshotFile) !== snapshotSha256 || fileDigest(scipFile) !== scipSha256) {
      throw new Error(`${name}: snapshot or SCIP changed during scoring`);
    }
    if (snapshot.subject.name !== answers.tool || (snapshot.subject.version ?? null) !== answers.version) {
      throw new Error(`${name}: answer and snapshot use different subject builds`);
    }
    checkNodes(snapshot.nodes, snapshot.files.map((file) => file.path), answers.results.filter((result) => result.repo === name));
    projects.set(name, pairs);
    inputs.set(name, { scipSha256, snapshotSha256 });
    return pairs;
  });
  const summary = {
    all: summarize(rows),
    callers: summarize(rows.filter((row) => row.dir === 'callers')),
    callees: summarize(rows.filter((row) => row.dir === 'callees')),
  };
  if (fileDigest(corpusFile) !== corpusSha256) throw new Error('corpus changed during scoring');
  fs.writeFileSync(out, JSON.stringify({ draft: true, subject: answers.tool, version: answers.version, corpus: sample.corpus,
    corpusSha256, sampleSha256, answersSha256: digest(answerBytes), inputs: Object.fromEntries(inputs), rows, summary }, null, 2) + '\n');
  const pct = (n: number | null) => n === null ? '–' : `${(100 * n).toFixed(1)}%`;
  console.log('| Slice | Answered / planned | Answer precision | Answer recall | Cut-off recall | Stored precision | Stored recall |');
  console.log('|---|---|---|---|---|---|---|');
  for (const [name, s] of Object.entries(summary)) {
    console.log(`| ${name} | ${s.answered}/${s.questions} | ${pct(s.answer.precision)} | ${pct(s.answer.recall)} | ${pct(s.answer.recallAtCutoff)} | ${pct(s.stored.precision)} | ${pct(s.stored.recall)} |`);
  }
}

if (isMain(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (e) { console.error(`answer score: ${e.message}`); process.exitCode = 2; }
}
