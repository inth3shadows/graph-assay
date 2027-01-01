#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readRepos } from '../differential/builds.ts';
import { isMain } from '../lib/main.ts';
import { recordedAdapterHash } from '../lib/provenance.ts';
import { sameMajor, SPEC_VERSION } from '../lib/spec.ts';
import { CANONICAL_SUBJECTS } from '../lib/subjects/names.ts';
import type { SnapshotNode } from '../lib/types.ts';
import { createContext } from '../oracle/context.ts';
import { missing, namesIt } from '../oracle/missing.ts';
import type { PairMaps } from '../oracle/pairs.ts';
import { answersDigest, CAPTURE_SCHEMA, changedInput, digest, fileDigest, repoInputs, scipPath, snapshotPath } from './capture.ts';
import type { Answer, CapturedAnswers, RepoInputs } from './capture.ts';
import { pairTrackFull } from './pairs-full.ts';

const directions = ['callers', 'callees'] as const;
type Direction = typeof directions[number];
type Question = { id: string; repo: string; lang: string; bin: string; sym: string; name: string; file: string; line: number; callers: string[]; callees: string[]; group?: Group };
/** A sample of answers/sample-v5.ts has two groups (SPEC §3, #224). Corpus v4's has none. */
type Group = 'called' | 'nobody';
type Project = Omit<PairMaps, 'skippedPairs'> & {
  /** Pairs the pair track skips: for how the snapshot holds them (a Go composite literal, a property read), or
   * because only oracle sites a `skip-*` rule removes carry them. */
  skipped: Set<string>;
  excluded: (file: string) => boolean;
  /** Whether the snapshot keeps an unresolved call from this caller that names the callee. */
  unresolvedCall: (caller: string, names: string[]) => boolean;
};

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
  // A target the oracle has no definition for is another function, unless it has F's name and its span holds F.
  const at = row?.targetNode, plain = (name: string) => name.replace(/^#/, '');
  const here = at && at.kind !== 'file' && at.file === q.file && plain(at.name) === plain(q.name) && at.start <= q.line && q.line <= at.end;
  const targetIdentity = target ? (target === q.sym ? 'matched' : 'wrong') : !at || here ? 'unknown' : 'wrong';
  const status = !row ? 'missing' : row.error ? 'error' : targetIdentity === 'wrong' ? 'wrong-target' : 'answered';
  const shown = row?.items.length ?? 0;
  const seen = new Map<string, Set<string>>();
  const guesses = new Set<string>(), byName = new Set<string>();
  let unmapped = 0, nonCall = 0, skipped = 0;
  // The unit is the definition, so gather its rows first and decide once.
  const returned = new Map<string, { names: Set<string>; rows: number; labelled: number }>();
  if (status === 'answered') for (const { node, relations } of row.items) {
    if (node && p.excluded(node.file)) { skipped++; continue; }
    const symbol = node && (dir === 'callers' ? p.mapCaller(asCaller(node)) : p.mapTarget(asTarget(node)));
    if (!symbol) { unmapped++; continue; }
    const entry = returned.get(symbol) ?? { names: new Set<string>(), rows: 0, labelled: 0 };
    entry.names.add(node.name);
    entry.rows++;
    if (relations?.length) entry.labelled++;
    returned.set(symbol, entry);
  }
  for (const [symbol, { names, rows, labelled }] of returned) {
    // Hold an answer to the stored track's rules: a pair the snapshot only guesses, or that the track skips, is no
    // scored pair. A relation label names relations besides a call, so it means "no call" only where the snapshot
    // holds no call for the pair, the unit both sides are scored on.
    const pair = pairKey(symbol);
    if (!p.subject.has(pair)) {
      if (p.guessed.has(pair)) { guesses.add(symbol); continue; }
      if (p.skipped.has(pair)) { skipped += rows; continue; }
      if (labelled === rows) { nonCall += rows; continue; }
      // No call edge holds the pair, but the index kept a call by that name it could not resolve: the CLI joined the
      // two by name when asked, which is a guess (code-review-graph marks these rows `target_resolution: unresolved`).
      const callee = dir === 'callers' ? [q.name, ...(row.targetNode ? [row.targetNode.name] : [])] : [p.name(symbol), ...names];
      if (p.unresolvedCall(dir === 'callers' ? symbol : q.sym, [...new Set(callee.filter(Boolean).flatMap((n) => [n, n.replace(/^#/, '')]))])) {
        guesses.add(symbol); byName.add(symbol); continue;
      }
    }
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
    oracle: truth.size, shown, unmapped, nonCall, skipped,
    guessed: { total: guesses.size, found: [...guesses].filter((symbol) => truth.has(symbol)).length, byName: byName.size }, cutoff, answer: { ...answer, recallAtCutoff: fraction(answer.tp, cutoff) }, stored,
  };
}

type ScoreRow = ReturnType<typeof scoreQuestion>;

export function summarize(rows: ScoreRow[]) {
  const sum = (f: (row: ScoreRow) => number) => rows.reduce((total, row) => total + f(row), 0);
  const countStatus = (status: ScoreRow['status']) => rows.filter((row) => row.status === status).length;
  const truth = sum((row) => row.oracle);
  // The headline (SPEC §3): the mean over the questions where the measure has a value, with how many those are.
  const mean = (f: (row: ScoreRow) => number | null) => {
    const values = rows.map(f).filter((value) => value !== null);
    return { mean: fraction(values.reduce((a, b) => a + b, 0), values.length), questions: values.length };
  };
  const measure = (side: 'answer' | 'stored') => {
    const tp = sum((row) => row[side].tp);
    const fp = sum((row) => row[side].fp);
    return {
      precision: mean((row) => row[side].precision), recall: mean((row) => row[side].recall),
      pooledPrecision: fraction(tp, tp + fp), pooledRecall: fraction(tp, truth),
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
    unmapped: sum((row) => row.unmapped), nonCall: sum((row) => row.nonCall), skipped: sum((row) => row.skipped),
    guessed: sum((row) => row.guessed.total), guessedFound: sum((row) => row.guessed.found),
    guessedByName: sum((row) => row.guessed.byName), oracle: truth,
    answer: {
      ...measure('answer'), recallAtCutoff: mean((row) => row.answer.recallAtCutoff),
      pooledRecallAtCutoff: fraction(sum((row) => row.answer.tp), sum((row) => row.cutoff)),
    },
    stored: measure('stored'),
  };
}

/** The averages over all languages leave the diagnostic ones out (SPEC §9); each language also has its own. */
export function summarizeAll(rows: ScoreRow[], diagnostic: string[]) {
  const slices = (part: ScoreRow[]) => ({
    all: summarize(part), callers: summarize(part.filter((row) => row.dir === 'callers')), callees: summarize(part.filter((row) => row.dir === 'callees')),
  });
  return {
    ...slices(rows.filter((row) => !diagnostic.includes(row.lang))),
    languages: Object.fromEntries([...new Set(rows.map((row) => row.lang))].sort().map((lang) => (
      [lang, { diagnostic: diagnostic.includes(lang), ...slices(rows.filter((row) => row.lang === lang)) }]))),
  };
}

/** How a reply to "who calls F" reads (SPEC §3, answers/PREREGISTRATION-v5.md): the first of these that fits. */
export const OUTCOMES = ['failed', 'names-caller', 'guess-only', 'declined', 'target-not-shown', 'nobody'] as const;
type Outcome = typeof OUTCOMES[number];

/** The texts that say a lookup was not done, per tool. An entry in answers/PREREGISTRATION-v5.md completes the list
 * before any held-out question is asked; no text here ever changes its class. */
const DECLINES: Record<string, RegExp> = { 'code-review-graph': /is a common builtin.*skipped to avoid noise/ };

function readReply(scored: ScoreRow, reply: Answer | undefined, tool: string): { outcome: Outcome; unread: boolean } {
  // The tool reports callers and the collector could read none of them: the tool did not say "nobody".
  const unread = scored.status === 'answered' && scored.shown === 0 && reply.total > 0;
  const as = (outcome: Outcome) => ({ outcome, unread });
  // An empty reply is no response. The frozen collector records it as an error for every tool but codebase-memory-mcp.
  const silent = scored.shown === 0 && reply?.raw?.at(-1)?.trim() === '';
  if (scored.status !== 'answered' || unread || silent) return as('failed');
  // Every row but a guess, a guess by name and one that is not a call claims a caller, also where §3 cannot judge it.
  const { tp, fp, unaligned } = scored.answer;
  if (tp + fp + unaligned + scored.unmapped + scored.skipped > 0) return as('names-caller');
  if (scored.shown > 0) return as('guess-only');
  if (!reply.raw?.length) throw new Error(`${scored.repo} ${questionKey(scored.id, scored.dir)}: no reply text`);
  if (DECLINES[tool]?.test(reply.raw.at(-1))) return as('declined');
  return as(reply.targetNode ? 'nobody' : 'target-not-shown');
}

/** Whether the sample has groups. They come with the sampler of the next corpus, on every question or on none. */
export function checkGroups(questions: Question[], rule: CallerRule) {
  const grouped = rule === 'SPEC v10';
  for (const q of questions) {
    const fits = !grouped ? q.group === undefined
      : q.group === 'nobody' ? q.callers.length === 0 && /^nobody-(shared|own)$/.test(q.bin) : q.group === 'called' && q.callers.length > 0 && !q.bin.startsWith('nobody');
    if (!fits) throw new Error(`${q.repo} ${q.id}: group ${q.group ?? '(none)'} does not fit the question or the sample`);
  }
  return grouped;
}

/** The rows of a sample with groups: each names its group, and "who calls F" its outcome. What a function nobody calls
 * calls itself is asked but not scored. */
export function readReplies(questions: Question[], rows: ScoreRow[], replies: Answer[], tool: string) {
  const groups = new Map(questions.map((q) => [q.id, q.group]));
  const byQuestion = new Map(replies.map((reply) => [questionKey(reply.id, reply.dirn), reply]));
  return rows.filter((row) => row.dir === 'callers' || groups.get(row.id) !== 'nobody').map((row) => ({
    ...row, group: groups.get(row.id), ...(row.dir === 'callers' ? readReply(row, byQuestion.get(questionKey(row.id, row.dir)), tool) : {} as { outcome?: Outcome; unread?: boolean }),
  }));
}

type GroupedRow = ReturnType<typeof readReplies>[number];

function countOutcomes(rows: GroupedRow[]) {
  const outcomes = Object.fromEntries(OUTCOMES.map((name) => [name, rows.filter((row) => row.outcome === name).length])) as Record<Outcome, number>;
  const answered = outcomes['names-caller'] + outcomes['guess-only'] + outcomes.nobody;
  return { questions: rows.length, answered, answeredShare: fraction(answered, rows.length), unread: rows.filter((row) => row.unread).length, outcomes };
}

/** The outcomes of "who calls F" and the three rates on them. Over all languages the diagnostic ones are left out, as in the averages. */
export function summarizeOutcomes(rows: GroupedRow[], diagnostic: string[]) {
  const slice = (part: GroupedRow[]) => {
    const of = (group: Group, bin?: string) => countOutcomes(part.filter((row) => row.dir === 'callers' && row.group === group && (!bin || row.bin === bin)));
    const called = of('called'), nobody = of('nobody');
    return {
      called: { ...called, falseNobody: fraction(called.outcomes.nobody, called.answered) },
      nobody: { ...nobody, rightNobody: fraction(nobody.outcomes.nobody, nobody.questions), inventedCaller: fraction(nobody.outcomes['names-caller'], nobody.answered),
        shared: of('nobody', 'nobody-shared'), own: of('nobody', 'nobody-own') },
    };
  };
  return {
    all: slice(rows.filter((row) => !diagnostic.includes(row.lang))),
    languages: Object.fromEntries([...new Set(rows.map((row) => row.lang))].sort().map((lang) => (
      [lang, { diagnostic: diagnostic.includes(lang), ...slice(rows.filter((row) => row.lang === lang)) }]))),
  };
}

const pct = (n: number | null) => n === null ? '–' : `${(100 * n).toFixed(1)}%`;

/** The second table: four lines for each slice. A cell that does not apply to the group is blank. */
export function outcomeTable({ all, languages }: ReturnType<typeof summarizeOutcomes>) {
  const line = (slice: string, group: string, c: ReturnType<typeof countOutcomes>, ...rates: string[]) => `| ${[slice, group, c.questions, `${c.answered} (${pct(c.answeredShare)})`,
    c.outcomes['names-caller'], c.outcomes['guess-only'], c.outcomes.nobody, c.outcomes.declined, c.outcomes['target-not-shown'], `${c.outcomes.failed} (${c.unread})`, ...rates].join(' | ')} |`;
  const slices = [['all', all] as const, ...Object.entries(languages).map(([lang, s]) => [`${lang}${s.diagnostic ? ' (diagnostic)' : ''}`, s] as const)];
  return [
    '| Slice | Group | Questions | Answered | Names a caller | Guess only | Nobody | Declined | Target not shown | Failed (unread) | False "nobody" | Right "nobody" | Invented caller |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...slices.flatMap(([name, { called, nobody }]) => [
      line(name, 'called', called, pct(called.falseNobody), '', ''),
      line(name, 'nobody', nobody, '', pct(nobody.rightNobody), pct(nobody.inventedCaller)),
      line(name, 'nobody, shared name', nobody.shared, '', '', ''),
      line(name, 'nobody, own name', nobody.own, '', '', ''),
    ]),
  ];
}

type Tables = { corpus?: string; repos?: string[]; spec?: string; split?: string; canonical?: boolean; noiseGate?: Record<string, unknown>; diagnostic?: Record<string, unknown> };

/** The sampled languages that the same run's tables hold diagnostic; refuses tables that do not say for each. */
export function diagnosticLanguages(tables: Tables, corpus: string, questions: Pick<Question, 'repo' | 'lang'>[]) {
  // A reproduction copies corpus/v4.txt to corpus-v4.txt and tables it under that name (tools/repro.ts).
  if (tables.corpus !== corpus && tables.corpus !== `corpus-${corpus}`) throw new Error('tables are for a different corpus file');
  const untabled = questions.find((q) => !tables.repos?.includes(q.repo));
  if (untabled) throw new Error(`tables do not cover ${untabled.repo}`);
  const languages = [...new Set(questions.map((q) => q.lang))];
  if (!sameMajor(tables.spec, SPEC_VERSION)) throw new Error(`tables are scored under ${tables.spec}, not ${SPEC_VERSION}'s major`);
  for (const lang of languages) if (!tables.noiseGate?.[lang] || !tables.diagnostic) throw new Error(`tables do not gate ${lang} for oracle noise (SPEC §9)`);
  return languages.filter((lang) => tables.diagnostic[lang]).sort();
}

/** What a sample says it was drawn by (`rule`) -> the SPEC whose rule picks an oracle pair's caller in it (SPEC §3, #322).
 * Corpus v4's was drawn, and is scored, by the frozen pairs-full.ts, which has no `py-signature-scope`. */
const CALLER_RULES = {
  // answers/sample.ts
  'F = oracle function/method definition (SCIP `().`, no local) with >=1 oracle caller on the SPEC function-pair track; strata language x caller count (1, 2-5, 6-20, >20); per stratum sort by (repo, symbol), mulberry32(seed) Fisher-Yates, first perCell': 'SPEC v9',
  // answers/sample-v5.ts
  'answers/PREREGISTRATION-v5.md': 'SPEC v10',
} as const;
export type CallerRule = typeof CALLER_RULES[keyof typeof CALLER_RULES];

export function callerRule(sample: { rule?: string }): CallerRule {
  if (!Object.hasOwn(CALLER_RULES, sample.rule ?? '')) throw new Error('the sample names no known sampling rule, so no caller rule');
  return CALLER_RULES[sample.rule];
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

export function loadProject(repo: string, scipFile: string, lang: string, snapshot: string, exclude: string, rule: CallerRule) {
  // What is a call is the sample's too: one drawn before SPEC v16.0 keeps the calls it was drawn from, as in oracle-dump.ts.
  const disabled = new Set(rule === 'SPEC v9' ? ['go-type-arguments', 'skip-conversion'] : []);
  const ctx = createContext({ repo, scipFile, lang, snapshot, exclude, missing: true, redact: false, allSites: true, show: 0, disabled });
  const log = console.log;
  console.log = () => {};
  let maps: PairMaps;
  try { maps = missing(ctx).pairMaps; } finally { console.log = log; }
  // The same missing-site projection the frozen oracle-dump.ts uses to derive the sample.
  const units = ctx.allSites.map((site) => {
    const i = site.site.lastIndexOf(':');
    return { file: site.site.slice(0, i), line: Number(site.site.slice(i + 1)), sym: site.scip, decorator: site.key.startsWith('decorator|') };
  });
  const pairs = rule === 'SPEC v9' ? pairTrackFull(ctx, units, ctx.skippedUnits) : maps;
  // The pair track puts every call edge it can map in `subject` or `guessed`, except the ones a rule skips. Some
  // rules apply before it looks at provenance, so a guessed edge can be skipped too.
  const skipped = new Set<string>();
  for (const edge of ctx.allEdges) {
    if (!ctx.CALL_KINDS.has(edge.kind)) continue;
    const caller = pairs.mapCaller(edge), target = caller && pairs.mapTarget(edge);
    const pair = caller && target && pairs.key(caller, target);
    if (!pair || pairs.subject.has(pair)) continue;
    // An asserted edge decides over a guess of the same pair: only a pair no edge asserts is guessed.
    if (edge.prov == null) pairs.guessed.delete(pair);
    if (!pairs.guessed.has(pair)) skipped.add(pair);
  }
  // As oracle/pairs.ts: a pair only skipped oracle sites carry is no call, whatever the snapshot asserts (SPEC §3, §7).
  for (const pair of pairs.skippedPairs) if (!pairs.oracle.has(pair) && !pairs.decoratorOnly.has(pair)) {
    if (pairs.subject.delete(pair)) pairs.guessed.delete(pair);
    skipped.add(pair);
  }
  const nodes = new Map(ctx.snap.nodes.map((node) => [node.id, node]));
  const unresolved = new Map<string, string[]>();
  for (const ref of ctx.snap.unresolved) {
    const node = ctx.CALL_KINDS.has(ref.kind) && nodes.get(ref.src);
    const caller = node && pairs.mapCaller(asCaller(node));
    if (caller) (unresolved.get(caller) ?? unresolved.set(caller, []).get(caller)).push(ref.name);
  }
  const unresolvedCall = (caller: string, names: string[]) => (unresolved.get(caller) ?? []).some((ref) => names.some((name) => namesIt(ref, name)));
  return {
    snapshot: ctx.snap, pairs: { ...pairs, skipped, excluded: ctx.excluded, unresolvedCall },
    positionEncoding: { subject: ctx.subjectEncoding, oracle: [...new Set(ctx.docEncoding.values())].sort() },
  };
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

function main([sampleFile, answersFile, scratch, scipDir, corpusFile, tablesFile, out, ...extra]: string[]) {
  if (!out || extra.length) throw new Error('usage: node answers/score.ts <sample.json> <answers.json> <scratch dir> <scip dir> <corpus file> <tables.json> <out.json>');
  const sampleBytes = fs.readFileSync(sampleFile);
  const answerBytes = fs.readFileSync(answersFile);
  const sample = JSON.parse(sampleBytes.toString()) as { corpus: string; rule?: string; items: Question[] };
  const answers = JSON.parse(answerBytes.toString()) as CapturedAnswers;
  const sampleSha256 = digest(sampleBytes);
  if (sample.corpus !== path.basename(corpusFile)) throw new Error('sample names a different corpus file');
  if (!CANONICAL_SUBJECTS.includes(answers.tool)) throw new Error('unknown subject');
  if (answers.capture?.schema !== CAPTURE_SCHEMA) throw new Error('capture metadata required; use answers/capture.ts');
  if (sampleSha256 !== answers.capture.sampleSha256) throw new Error('sample digest mismatch');
  if (answersDigest(answers) !== answers.capture.answersSha256) throw new Error('answers digest mismatch');
  const rule = callerRule(sample);
  const grouped = checkGroups(sample.items, rule);
  const corpusSha256 = fileDigest(corpusFile);
  if (corpusSha256 !== answers.capture.corpusSha256) throw new Error('corpus digest mismatch');
  // Tables name no SCIP index, so the run directory ties the two: <run>/tables.json beside <run>/scip (tools/repro.ts).
  if (path.dirname(fs.realpathSync(tablesFile)) !== path.dirname(fs.realpathSync(scipDir))) throw new Error('tables and SCIP indexes are not from one run directory');
  const tablesBytes = fs.readFileSync(tablesFile);
  const tables = JSON.parse(tablesBytes.toString()) as Tables;
  const diagnostic = diagnosticLanguages(tables, sample.corpus, sample.items);
  const repos = new Map(readRepos(corpusFile).map((repo) => [repo.name, repo]));
  const { split } = tables;
  const misplaced = sample.items.find((q) => repos.has(q.repo) && repos.get(q.repo).split !== split);
  if (misplaced) throw new Error(`tables are for split ${split ?? '(none)'}, but the corpus puts ${misplaced.repo} in ${repos.get(misplaced.repo).split}`);
  const projects = new Map<string, Project>();
  const inputs = new Map<string, RepoInputs>();
  const positionEncoding: Record<string, unknown> = {};
  let adapterSha256: string | null = null;
  const scored = scoreSample(sample.items, answers.results, (name) => {
    if (projects.has(name)) return projects.get(name);
    const row = repos.get(name);
    if (!row || !/^[\w-][\w.-]*$/.test(name)) throw new Error(`unknown repository ${name}`);
    if (!sample.items.filter((q) => q.repo === name).every((q) => q.lang === row.language)) throw new Error(`${name}: corpus language mismatch`);
    const scipFile = scipPath(scipDir, name, row.sha);
    const base = path.join(scratch, answers.tool, name);
    const snapshotFile = snapshotPath(scratch, answers.tool, name);
    const read = repoInputs(scratch, answers.tool, name, scipFile);
    const mismatch = changedInput(answers.capture.inputs?.[name], read);
    if (mismatch) throw new Error(`${name}: ${mismatch} digest mismatch`);
    const lang = ['typescript', 'javascript'].includes(row.language) ? undefined : row.language;
    const { snapshot, pairs, positionEncoding: encoding } = loadProject(path.join(base, 'repo'), scipFile, lang, snapshotFile, row.exclude.join(','), rule);
    const changed = changedInput(read, repoInputs(scratch, answers.tool, name, scipFile));
    if (changed) throw new Error(`${name}: ${changed} changed during scoring`);
    if (snapshot.subject.name !== answers.tool || (snapshot.subject.version ?? null) !== answers.version) {
      throw new Error(`${name}: answer and snapshot use different subject builds`);
    }
    const adapter = recordedAdapterHash(snapshot);
    if (projects.size && adapter !== adapterSha256) throw new Error(`${name}: snapshots come from different adapters`);
    adapterSha256 = adapter;
    positionEncoding[name] = encoding;
    checkNodes(snapshot.nodes, snapshot.files.map((file) => file.path), answers.results.filter((result) => result.repo === name));
    projects.set(name, pairs);
    inputs.set(name, read);
    return pairs;
  });
  const read = grouped ? readReplies(sample.items, scored, answers.results, answers.tool) : null;
  const rows = read ?? scored;
  // Precision and recall are the called group's: a function nobody calls has no caller to find.
  const summary = summarizeAll(read ? read.filter((row) => row.group !== 'nobody') : scored, diagnostic);
  const outcomes = read && summarizeOutcomes(read, diagnostic);
  if (fileDigest(corpusFile) !== corpusSha256) throw new Error('corpus changed during scoring');
  fs.writeFileSync(out, JSON.stringify({
    // Development means not canonical (SPEC §3, §10), whichever split the questions come from.
    spec: SPEC_VERSION, callerRule: rule, development: true, split, subject: answers.tool, version: answers.version, adapterSha256, positionEncoding, corpus: sample.corpus, corpusSha256,
    sampleSha256, answersSha256: digest(answerBytes), inputs: Object.fromEntries(inputs), diagnostic,
    tables: { sha256: digest(tablesBytes), spec: tables.spec, split, canonical: tables.canonical ?? null }, rows, summary, ...(outcomes ? { outcomes } : {}),
  }, null, 2) + '\n');
  const both = (headline: { mean: number | null; questions: number }, pooled: number | null) => `${pct(headline.mean)} (n=${headline.questions}) / ${pct(pooled)}`;
  console.log(`${SPEC_VERSION} (callers by ${rule}), answer track, \`${split}\` split, development result (not canonical, SPEC §10), ${answers.tool}. Each cell: mean over n questions (headline) / pooled.${diagnostic.length ? ` Diagnostic, left out of the first three rows: ${diagnostic.join(', ')}.` : ''}`);
  console.log('');
  console.log('| Slice | Answered / planned | Answer precision | Answer recall | Cut-off recall | Guessed (in oracle) | Stored precision | Stored recall |');
  console.log('|---|---|---|---|---|---|---|---|');
  const { languages, ...overall } = summary;
  const lines: [string, ReturnType<typeof summarize>][] = [...Object.entries(overall), ...Object.entries(languages).flatMap(([lang, s]) => (
    directions.map((dir): [string, ReturnType<typeof summarize>] => [`${lang}${s.diagnostic ? ' (diagnostic)' : ''} ${dir}`, s[dir]])))];
  for (const [name, s] of lines) {
    console.log(`| ${name} | ${s.answered}/${s.questions} | ${both(s.answer.precision, s.answer.pooledPrecision)} | ${both(s.answer.recall, s.answer.pooledRecall)} | ${both(s.answer.recallAtCutoff, s.answer.pooledRecallAtCutoff)} | ${s.guessed} (${s.guessedFound}) | ${both(s.stored.precision, s.stored.pooledPrecision)} | ${both(s.stored.recall, s.stored.pooledRecall)} |`);
  }
  if (!outcomes) return;
  console.log('');
  console.log('Replies to "who calls F" (SPEC §3), for functions with a caller and for functions with no caller the compiler oracle resolves inside the repository. The first table covers the called group only. A blank cell does not apply to the group.');
  console.log('');
  console.log(outcomeTable(outcomes).join('\n'));
}

if (isMain(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (e) { console.error(`answer score: ${e.message}`); process.exitCode = 2; }
}
