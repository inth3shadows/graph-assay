#!/usr/bin/env node
// Scores labellers on the unjudged-edge question (labels/UNJUDGED.md, #258): the pass bar over the known-answer cases
// (labels/qualify-unjudged.ts) and, for the labellers that pass, the rule the pilot on the dev draw is held to. Asks nobody.
//
//   node labels/score-unjudged.ts [<results.json>]            recompute everything the file records from the answer files it
//                                                             lists: exit 0 when all of it holds, 1 when anything does not
//   node labels/score-unjudged.ts [<results.json>] --write    fill in what a draft leaves out (hashes, scores, verdicts). Nothing
//                                                             recorded is replaced: where it differs from what the files give,
//                                                             nothing is written. An entry that records any score has to be whole,
//                                                             with `set` beside it, so scores that a strike changes are all taken
//                                                             out first, and `set` with them where the case set changed
//
// results.json (default labels/unjudged/results.json; every file in it is relative to its directory):
//   protocol        the sha256 of the labelling protocol, which every answer row must carry too
//   set             the sha256 of the case set (setHash)
//   struck          cases taken out for every labeller at once: [{id, cites, note}], where the answer conflicts with the rule `cites`
//   qualification   {<labeller>: {file, sha256, verdict, over, halves, misses, notScored}}
//   pilot           {items: {file, sha256}, frame: {file, sha256}, labellers: [a, b], tiebreak: c, answers: {<labeller>: {file, sha256}},
//                   verdict, tools}
// An answer file holds one row per try (labels/labellers.ts labelRow, plus `protocol`), in the order asked.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMain } from '../lib/main.ts';
import { LABELLERS } from './labellers.ts';
import { CITES, DIR, QA, dirOf, load, setHash, staticProblems, type CaseSet, type Item, type Key } from './qualify-unjudged.ts';
import { FIXED, question } from './questions.ts';
import { DRAW, FORMS, MAX_CANDIDATES, UNREAD, neverRead } from './sample-unjudged.ts';

export const SCHEMA = 'graph-assay/unjudged-results@1';
/** The pass bar, for each half of 60 on its own: the most cases a labeller may get wrong in all, in one form, in one of the
 * languages named, and on one hard rule, and the most it may leave without a usable answer. */
export const BAR = { wrong: 3, form: 2, language: { javascript: 2, go: 2 } as Record<string, number>, rule: 1, unusable: 6 };
/** How often one question is asked before it counts as having no valid answer. */
export const TRIES = 3;
/** The largest share of sampled edges without a result that still leaves an estimate (UNJUDGED.md §5), in percent. */
export const MAX_UNRESOLVED = 20;

interface Row { id: string; labeller: string; model?: string; deployment?: string; ok: boolean; choice?: string; answer?: string; served_by?: string[]; protocol?: string }
type Asked = Pick<Item, 'id' | 'candidates'>;
/** Each question's answer: null where there is no valid one in TRIES tries, undefined while it has tries left. */
export type Answers = Map<string, string | null | undefined>;
export interface Strike { id: string; cites: string; note: string }
interface Listed { file: string; sha256: string }
interface Half { cases: number; right: number; wrong: number; unusable: number; wrongBy: { form: Record<string, number>; language: Record<string, number>; rule: Record<string, number> } }
export interface Qualification { verdict: 'PASS' | 'FAIL'; over: string[]; halves: Record<Key['half'], Half>; misses: { id: string; answer: string | null }[]; notScored: Record<string, string | null> }
interface Cell { sampled: number; right: number; wrong: number; unresolved: number; unread: number; estimate: boolean }
interface Tool extends Cell { why: string[]; languages: Record<string, Cell>; repos: Record<string, Cell> }
export interface PilotResult { verdict: 'PASS' | 'FAIL'; tools: Record<string, Tool> }
type PilotItem = Item & { meta: { target: string; edges: { subject: string; target: string; reason: string; unread?: string }[] } };
interface Frame { itemsSha256: string; subjects: Record<string, Record<string, { language: string; unaligned: number; sampled: number }>> }
export interface Results {
  schema: string; protocol: string; set: string; struck: Strike[]; qualification: Record<string, Listed & Qualification>;
  pilot?: { items: Listed; frame: Listed; labellers: string[]; tiebreak: string; answers: Record<string, Listed> } & PilotResult;
}

const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const jsonl = <T>(b: Buffer) => b.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as T);
const at = (c: { file: string; line: number }) => `${c.file}:${c.line}`;
const usable = (a: string | null | undefined): a is string => !!a && a !== FIXED.Z;

/** Whether a row holds an answer of the labeller itself: one another model served (a gateway's fallback), or no one says who did, is a
 * failed try. */
export const isValid = (r: Pick<Row, 'ok' | 'served_by'>, deployment: string) => r.ok && !!r.served_by?.length && r.served_by.every((s) => s === deployment);

/** One labeller's answers to `items`, and why they cannot be scored: a question not asked to the end, a row for no question,
 * of another labeller or protocol, an answer that is not the one its letter stands for, or a question asked again after its answer.
 * With `some`, a question never asked is no problem and has no entry (the tie-breaker is asked only where two others differ).
 * `finished` is false while a question is still to be asked. Without the questions (null) only the rows are judged, and without a
 * protocol (null) not theirs. */
export function answersOf(items: Asked[] | null, rows: Row[], labeller: string, protocol: string | null, some = false): { answers: Answers; problems: string[]; finished: boolean } {
  let finished = true; const problems: string[] = []; const answers: Answers = new Map(); const byId = new Map(items?.map((i) => [i.id, [] as Row[]]));
  if (!Object.hasOwn(LABELLERS, labeller)) return { answers, problems: [`no labeller is called ${labeller}`], finished: false };
  const { model, deployment } = LABELLERS[labeller];
  rows.forEach((r, n) => {
    const say = (what: string) => problems.push(`${labeller}, row ${n + 1} (${r?.id}): ${what}`);
    if (typeof r?.ok !== 'boolean' || (r.served_by !== undefined && !Array.isArray(r.served_by))) return say('is no row of an answer file');
    if (!r.ok && (r.choice !== undefined || r.answer !== undefined)) say('is a failed try that holds an answer');
    if (r.labeller !== labeller) say(`is ${r.labeller}'s`);
    if (r.model !== model || r.deployment !== deployment) say(`was asked of ${r.model} (${r.deployment}), not ${model} (${deployment})`);
    if (protocol !== null && r.protocol !== protocol) say(`was asked under the protocol ${r.protocol ?? '(none)'}, not ${protocol}`);
    const tries = byId.get(r.id);
    if (tries) tries.push(r); else if (items) say('answers no question of this set');
  });
  if (!items) return { answers, problems, finished: false };
  for (const i of items) {
    const tries = byId.get(i.id)!; if (some && !tries.length) continue;
    const { letters } = question(i, ''); // the letters do not depend on the repository
    const offered = (r: Row) => typeof r.choice === 'string' && Object.hasOwn(letters, r.choice) && letters[r.choice] === r.answer;
    for (const r of tries) if (r.ok && !offered(r)) problems.push(`${labeller}, ${i.id}: the letter ${r.choice} does not stand for ${r.answer}`);
    const valid = tries.findIndex((r) => offered(r) && isValid(r, deployment));
    if (tries.length > TRIES) problems.push(`${labeller}, ${i.id}: ${tries.length} tries, at most ${TRIES}`);
    if (valid >= 0 && valid < tries.length - 1) problems.push(`${labeller}, ${i.id}: asked again after a valid answer`);
    if (valid < 0 && tries.length < TRIES) { finished = false; problems.push(`${labeller}, ${i.id}: no valid answer yet, after ${tries.length} of ${TRIES} tries`); }
    answers.set(i.id, valid >= 0 ? tries[valid].answer! : tries.length < TRIES ? undefined : null);
  }
  return { answers, problems, finished };
}

/** What the estimate would make of an answer. `wrong`: a definition judged right that is not, or the reverse. In the half
 * without a right definition another "none of these" answer than the key's is not wrong, but three labellers who split over
 * those leave the edge without a result, so it is as little use as "cannot tell". */
export function mark(item: Asked, key: Key, answer: string | null): 'right' | 'wrong' | 'unusable' {
  if (!usable(answer)) return 'unusable';
  if (answer === key.truth) return 'right';
  return key.half === 'listed' || item.candidates.some((c) => at(c) === answer) ? 'wrong' : 'unusable';
}

/** One labeller against the bar. */
export function qualify(set: CaseSet, answers: Answers, struck: Strike[] = []): Qualification {
  const items = new Map(set.items.map((i) => [i.id, i])); const out = new Set(struck.map((s) => s.id));
  const over: string[] = []; const misses: Qualification['misses'] = [];
  const half = (name: Key['half']): Half => {
    const h: Half = { cases: 0, right: 0, wrong: 0, unusable: 0, wrongBy: { form: {}, language: {}, rule: {} } };
    for (const k of set.key) {
      if (k.half !== name || k.scored === false || out.has(k.id)) continue;
      const i = items.get(k.id)!; const answer = answers.get(k.id) ?? null; const m = mark(i, k, answer);
      h.cases++; h[m]++;
      if (m !== 'right') misses.push({ id: k.id, answer });
      const add = (by: Record<string, number>, of: string | undefined) => { if (of) by[of] = (by[of] ?? 0) + (m === 'wrong' ? 1 : 0); };
      add(h.wrongBy.form, i.form); add(h.wrongBy.language, i.lang); add(h.wrongBy.rule, k.rule);
    }
    const limit = (n: number, max: number, what: string) => { if (n > max) over.push(`${name}: ${n} ${what}, at most ${max}`); };
    limit(h.wrong, BAR.wrong, 'wrong'); limit(h.unusable, BAR.unusable, 'without a usable answer');
    for (const [f, n] of Object.entries(h.wrongBy.form)) limit(n, BAR.form, `wrong of the form ${f}`);
    for (const [l, max] of Object.entries(BAR.language)) limit(h.wrongBy.language[l] ?? 0, max, `wrong in ${l}`);
    for (const [r, n] of Object.entries(h.wrongBy.rule)) limit(n, BAR.rule, `wrong on the rule ${r}`);
    return h;
  };
  const halves = { listed: half('listed'), none: half('none') };
  const notScored = Object.fromEntries(set.key.filter((k) => k.scored === false).map((k) => [k.id, answers.get(k.id) ?? null]));
  return { verdict: over.length ? 'FAIL' : 'PASS', over, halves, misses, notScored };
}

/** The answer two labellers give; null where no two do. "Cannot tell" never counts (SPEC §9). */
export function agreed(answers: (string | null | undefined)[]): string | null {
  const given = answers.filter(usable);
  return given.find((a, i) => given.indexOf(a) < i) ?? null;
}

/** Whether the third labeller has to answer a question: the first two differ, one of them has an answer, and an edge is read. */
export const needsThird = (i: { meta: { edges: { unread?: string }[] } }, a: string | null, b: string | null) => i.meta.edges.some((e) => !e.unread) && agreed([a, b]) === null && (usable(a) || usable(b));

const sampled = (f: Frame, subject: string, repo: string) => Object.hasOwn(f.subjects, subject) && Object.hasOwn(f.subjects[subject], repo);
/** What is wrong with a draw, whatever was answered: an edge never read that is not marked so, or, where the frame could be read,
 * one it does not count. */
export function drawProblems(items: PilotItem[], frame: Frame | null): string[] {
  const out: string[] = []; const seen = new Map<string, number>(); const cell = (s: string, r: string) => JSON.stringify([s, r]);
  for (const i of items) {
    const never = neverRead(i.site.name);
    for (const e of i.meta.edges) {
      if (never && !e.unread) out.push(`${i.id}: an edge of ${e.subject} is not marked as never read (${never}): the draw is not one of this sampler`);
      if (frame && !sampled(frame, e.subject, i.meta.target)) out.push(`${i.id}: the frame has no sample of ${e.subject} on ${i.meta.target}`);
      const c = cell(e.subject, i.meta.target); seen.set(c, (seen.get(c) ?? 0) + 1);
    }
  }
  if (!frame) return out;
  for (const [s, repos] of Object.entries(frame.subjects)) for (const [r, f] of Object.entries(repos)) {
    const held = seen.get(cell(s, r)) ?? 0; if (held !== f.sampled) out.push(`${s} on ${r}: the questions hold ${held} sampled edges, the frame ${f.sampled}`);
  }
  if (!Object.keys(frame.subjects).length) out.push('the frame names no tool');
  return out;
}

/** The pilot's rule (UNJUDGED.md §5): a tool keeps its estimate while at most MAX_UNRESOLVED percent of its sampled edges have no
 * result, those never read included, and every repository with unjudged edges has at least one that does. PASS when every tool
 * keeps its own. The same is said per language, and decides nothing: each language rests on one or two repositories.
 * `finished` is false while an answer it rests on is still to come. */
export function pilot(items: PilotItem[], frame: Frame, first: [Answers, Answers], tiebreak: Answers): PilotResult & { problems: string[]; finished: boolean } {
  let finished = true; const problems = drawProblems(items, frame); const tools: Record<string, Tool> = {};
  const empty = (): Cell => ({ sampled: 0, right: 0, wrong: 0, unresolved: 0, unread: 0, estimate: true });
  for (const [s, repos] of Object.entries(frame.subjects)) {
    tools[s] = { ...empty(), why: [], languages: {}, repos: {} };
    for (const [r, f] of Object.entries(repos)) { tools[s].repos[r] = empty(); tools[s].languages[f.language] ??= empty(); }
  }
  for (const i of items) {
    const [a, b] = first.map((m) => m.get(i.id)); const c = tiebreak.get(i.id);
    if (a === undefined || b === undefined) finished = false; // nobody knows yet whether they differ
    else if (needsThird(i, a, b) && c === undefined) {
      finished = false;
      if (!tiebreak.has(i.id)) problems.push(`${i.id}: the first two labellers differ, and the third was not asked`);
    }
    const answer = agreed([a, b, c]);
    for (const e of i.meta.edges) {
      if (!sampled(frame, e.subject, i.meta.target)) continue; // drawProblems says so
      const t = tools[e.subject]; const repo = t.repos[i.meta.target];
      for (const cell of [t, repo, t.languages[frame.subjects[e.subject][i.meta.target].language]]) {
        cell.sampled++; if (e.unread) cell.unread++;
        cell[e.unread || answer === null ? 'unresolved' : answer === e.target ? 'right' : 'wrong']++;
      }
    }
  }
  for (const [s, t] of Object.entries(tools)) {
    const repos = Object.entries(frame.subjects[s]);
    const whyNot = (c: Cell, rs: typeof repos) => {
      const why = c.unresolved * 100 > MAX_UNRESOLVED * c.sampled ? [`${c.unresolved} of ${c.sampled} sampled edges without a result, more than ${MAX_UNRESOLVED}%`] : [];
      if (!rs.length) why.push('no repository of it is in the draw');
      for (const [r, f] of rs) if (f.unaligned > 0 && t.repos[r].sampled === t.repos[r].unresolved) why.push(`no sampled edge of ${r} has a result`);
      return why;
    };
    for (const [r, f] of repos) t.repos[r].estimate = !whyNot(t.repos[r], [[r, f]]).length;
    for (const [l, c] of Object.entries(t.languages)) c.estimate = !whyNot(c, repos.filter(([, f]) => f.language === l)).length;
    t.why = whyNot(t, repos); t.estimate = !t.why.length;
  }
  return { verdict: Object.values(tools).every((t) => t.estimate) ? 'PASS' : 'FAIL', tools, problems, finished };
}

const shown = (x: unknown) => (typeof x === 'string' ? x : JSON.stringify(x));
const plain = (x: any) => typeof x === 'object' && x !== null && !Array.isArray(x);
/** What `given` holds and `recorded` leaves out, as paths. */
const gaps = (recorded: any, given: any, where = ''): string[] => (!plain(recorded) || !plain(given) ? [] : Object.keys(given).flatMap((k) => (Object.hasOwn(recorded, k) ? gaps(recorded[k], given[k], `${where}${k}.`) : [`${where}${k}`])));
/** An entry of the results that records any score has to be whole: with a hash left out, a changed file could pass for the one that
 * was scored. Where its files gave no scores to compare with, that much is said from the entry alone; a file it does not name is
 * named by whoever reads it. */
function halfRecorded(recorded: Results, results: Results): string[] {
  const all = (scores: string[]) => Object.fromEntries(scores.map((k) => [k, null]));
  const hashed = (of: Record<string, any>) => Object.fromEntries(Object.entries(of).filter(([, l]) => typeof l?.file === 'string').map(([k]) => [k, { sha256: null }]));
  const ofPilot = ['verdict', 'tools']; const ofLabeller = ['verdict', 'over', 'halves', 'misses', 'notScored']; const p: any = recorded.pilot;
  const entries: [string, any, any, string[]][] = plain(p) ? [['pilot', p, results.pilot ?? { ...hashed({ items: p.items, frame: p.frame }), answers: hashed(p.answers ?? {}), ...all(ofPilot) }, ofPilot]] : [];
  for (const [n, q] of Object.entries<any>(recorded.qualification ?? {})) if (plain(q)) entries.push([`qualification.${n}`, q, results.qualification[n] ?? all(['sha256', ...ofLabeller]), ofLabeller]);
  const scored = entries.filter(([, r, , scores]) => scores.some((k) => Object.hasOwn(r, k)));
  const out = scored.flatMap(([name, r, given]) => { const left = gaps(r, given); return left.length ? [`${name} records scores and leaves out ${left.join(', ')}`] : []; });
  if (scored.length && recorded.set === undefined) out.push('scores are recorded without the case set they are about');
  return out;
}

/** Where `recorded` says something else than `given`, or something `given` does not. What it leaves out is no contradiction. */
function contradictions(recorded: any, given: any, where = ''): string[] {
  if (!plain(recorded) || !plain(given)) return isDeepStrictEqual(recorded, given) ? [] : [`${where}: the results say ${JSON.stringify(recorded)}, and the files give ${JSON.stringify(given)}`];
  return Object.keys(recorded).flatMap((k) => { const w = where ? `${where}.${k}` : k; return Object.hasOwn(given, k) ? contradictions(recorded[k], given[k], w) : [`${w}: the files give no such field`]; });
}

type Read = { listed: Listed; bytes: Buffer };
/** The pilot's questions, or null with the first reason they cannot be read. */
function readItems({ listed, bytes }: Read, problems: string[]): PilotItem[] | null {
  const bad = (why: string) => { problems.push(`the pilot's questions: ${listed.file}: ${why}`); return null; };
  let items: any[]; try { items = jsonl(bytes); } catch (e) { return bad((e as Error).message); }
  const candidate = (c: any) => typeof c?.file === 'string' && Number.isInteger(c.line) && typeof c.kind === 'string';
  // an edge whose target is not offered could only be judged wrong
  const edge = (e: any, offered: string[]) => typeof e?.subject === 'string' && offered.includes(e.target) && (e.unread === undefined || UNREAD.includes(e.unread));
  const n = items.findIndex((i) => typeof i?.id !== 'string' || typeof i.lang !== 'string' || typeof i.site?.name !== 'string' || typeof i.site.file !== 'string' || !Number.isInteger(i.site.line) || !FORMS.includes(i.form) || !Array.isArray(i.candidates) || i.candidates.length > MAX_CANDIDATES || !i.candidates.every(candidate)
    || typeof i.meta?.target !== 'string' || !Array.isArray(i.meta.edges) || !i.meta.edges.length || !i.meta.edges.every((e: any) => edge(e, i.candidates.map(at))));
  return n < 0 ? items : bad(`row ${n + 1} is no question`);
}
/** The same for its frame. What else it says is judged only when every count is one: a count left out would skip a rule. */
function readFrame({ listed, bytes }: Read, problems: string[]): (Frame & Record<string, unknown>) | null {
  const bad = (why: string) => { problems.push(`the pilot's frame: ${listed.file}: ${why}`); return null; };
  let f: any; try { f = JSON.parse(bytes.toString('utf8')); } catch (e) { return bad((e as Error).message); }
  if (!plain(f)) return bad('is no frame');
  if (!plain(f.subjects)) return bad('names no tools');
  // as a key it would set an object's prototype, and the tool would be in no verdict
  if (Object.entries<any>(f.subjects).some(([s, repos]) => [s, ...Object.entries<any>(repos ?? {}).flatMap(([r, c]) => [r, c?.language])].includes('__proto__'))) return bad('a tool, a repository or a language is called __proto__');
  for (const [s, repos] of Object.entries<any>(f.subjects)) {
    if (!plain(repos)) return bad(`${s} names no repositories`);
    for (const [r, c] of Object.entries<any>(repos)) if (typeof c?.language !== 'string' || !Number.isInteger(c.sampled) || !Number.isInteger(c.unaligned) || c.sampled < 0 || c.sampled > c.unaligned) return bad(`the counts of ${s} on ${r} are not whole numbers with a language, no more sampled than there are`);
  }
  return f;
}

/** A pilot's questions and their frame, each null where it cannot be read, and what is wrong with the two as a pair. */
export function readDraw(itemsFile: Read & { there: boolean }, frameFile: Read & { there: boolean }, problems: string[]) {
  const items = itemsFile.there ? readItems(itemsFile, problems) : null; const frame = frameFile.there ? readFrame(frameFile, problems) : null;
  if (frame) {
    if (itemsFile.there && frame.itemsSha256 !== itemsFile.listed.sha256) problems.push(`the pilot: the frame is of the questions ${frame.itemsSha256}, not ${itemsFile.listed.sha256}`);
    for (const [k, v] of Object.entries(DRAW)) if (frame[k] !== v) problems.push(`the pilot: the frame's ${k} is ${JSON.stringify(frame[k])}, not ${JSON.stringify(v)}`);
  }
  if (items && new Set(items.map((i) => i.id)).size !== items.length) problems.push('the pilot: a question is listed twice');
  return { items, frame };
}

/** Everything `recorded` should say, recomputed from the files it lists, and what is wrong with it. What a draft leaves out is a
 * problem unless `draft` is set; what it says and the files do not is always one. `unfinished` lists the labellers, and `pilot`, that
 * were not asked to the end: those have no verdict. */
export function recompute(recorded: Results, dir: string, { draft = false, set: given }: { draft?: boolean; set?: CaseSet } = {}): { results: Results; problems: string[]; unfinished: string[] } {
  const problems: string[] = []; const unfinished: string[] = []; const results: Results = { schema: SCHEMA, protocol: '', set: '', struck: [], qualification: {} };
  /** One part of the reading. What it throws is a problem of `what`, and the other parts still run. */
  const part = <T>(what: string, f: () => T): T | null => { try { return f(); } catch (e) { problems.push(`${what}: not in their form: ${(e as Error).message}`); return null; } };
  if (!plain(recorded)) return { results, problems: ['the results: not in their form: no object'], unfinished };
  // null where it has a defect: nobody is judged by it then
  const set = part('the known-answer cases', () => { const s = given ?? load(); const why = staticProblems(s); problems.push(...why.map((p) => `the case set: ${p}`)); results.set = setHash(s); return why.length ? null : s; });
  const protocol = typeof recorded.protocol === 'string' && /^[0-9a-f]{64}$/.test(recorded.protocol) ? recorded.protocol : null;
  if (protocol === null) problems.push(`the protocol ${JSON.stringify(recorded.protocol)} is not a sha256`); else results.protocol = protocol;
  if (set && recorded.set !== undefined && recorded.set !== results.set) problems.push(`the results are about the case set ${shown(recorded.set)}, and this one is ${results.set}`);
  if (recorded.schema !== undefined && recorded.schema !== SCHEMA) problems.push(`the schema is ${shown(recorded.schema)}, not ${SCHEMA}`);
  const read = (l: Partial<Listed> | undefined, what: string): { listed: Listed; bytes: Buffer; there: boolean } => {
    const file = typeof l?.file === 'string' ? l.file : ''; const none = { listed: { file, sha256: '' }, bytes: Buffer.alloc(0), there: false };
    const full = path.resolve(dir, file);
    if (!file || path.isAbsolute(file) || !full.startsWith(`${path.resolve(dir)}${path.sep}`)) { problems.push(`${what}: ${JSON.stringify(l?.file ?? '')} is not a file beside the results`); return none; }
    let bytes: Buffer;
    try { if (fs.realpathSync(full) !== path.join(fs.realpathSync(dir), path.normalize(file))) throw new Error('is reached through a link'); bytes = fs.readFileSync(full); } catch (e) { problems.push(`${what}: ${file}: ${(e as Error).message}`); return none; }
    const sha256 = sha(bytes);
    if (l?.sha256 !== undefined && l.sha256 !== sha256) problems.push(`${what}: ${file} hashes to ${sha256}, and the results record ${l.sha256}`);
    return { listed: { file, sha256 }, bytes, there: true };
  };
  // `items` is null where the questions cannot be read: no answer can be judged then, but what is wrong with the file is still said
  const answers = (l: Partial<Listed> | undefined, name: string, items: Asked[] | null, some = false) => {
    const { listed, bytes, there } = read(l, name); const none = { listed, there: false, answers: new Map() as Answers, finished: false };
    if (!there) return none;
    let rows: Row[];
    try { rows = jsonl<Row>(bytes); } catch (e) { problems.push(`${name}: ${listed.file}: ${(e as Error).message}`); return none; }
    const a = answersOf(items, rows, name, protocol, some); problems.push(...a.problems);
    return { listed, there: items !== null && Object.hasOwn(LABELLERS, name), answers: a.answers, finished: a.finished };
  };

  const key = new Map(set?.key.map((k) => [k.id, k])); const items = new Map(set?.items.map((i) => [i.id, i]));
  const struck = part('the struck cases', () => {
    const all = recorded.struck ?? []; const before = problems.length;
    all.forEach((s, n) => {
      const k = key.get(s.id);
      if (set && (!k || k.scored === false)) problems.push(`struck: ${s.id} is no scored case`);
      if (all.findIndex((x) => x.id === s.id) !== n) problems.push(`struck: ${s.id} is listed twice`);
      if (typeof s.cites !== 'string' || !Object.hasOwn(CITES, s.cites)) problems.push(`struck: ${s.id}: no rule is called ${s.cites}`);
      else if (k && !question(items.get(s.id)!, dirOf(set, items.get(s.id)!)).prompt.includes(CITES[s.cites].text)) problems.push(`struck: ${s.id}: its question does not hold the rule ${s.cites}`);
      if (typeof s.note !== 'string' || !s.note.trim()) problems.push(`struck: ${s.id}: no note says how its answer conflicts with the rule`);
      for (const f of Object.keys(s)) if (!['id', 'cites', 'note'].includes(f)) problems.push(`struck: ${s.id}: a strike has no field ${f}`);
    });
    return problems.length > before ? null : all; // a strike that is refused must not change a verdict either
  });
  results.struck = struck ?? [];
  for (const [name, q] of Object.entries(recorded.qualification ?? {})) part(name, () => {
    const a = answers(q, name, set && struck ? set.items : null);
    if (a.there && !a.finished) unfinished.push(name);
    if (a.finished) results.qualification[name] = { ...a.listed, ...qualify(set!, a.answers, struck!) };
  });

  const p = recorded.pilot;
  if (p && (!Array.isArray(p.labellers) || p.labellers.length !== 2 || new Set([...p.labellers, p.tiebreak]).size !== 3 || ![...p.labellers, p.tiebreak].every((n) => n && typeof n === 'string'))) problems.push('the pilot: two labellers and a third as the tie-breaker are needed');
  else if (p) part('the pilot', () => {
    const [a, b, c] = [...p.labellers, p.tiebreak];
    // who made each model, as the first protocol records it
    part('the labellers of labels/protocol.json', () => {
      const { labellers } = JSON.parse(fs.readFileSync(path.join(QA, 'labels', 'protocol.json'), 'utf8')); const [of, and] = [a, b].map((n) => labellers[n]?.family);
      for (const [n, f] of [[a, of], [b, and]]) if (typeof f !== 'string') problems.push(`labels/protocol.json names no family of ${n}`);
      if (typeof of === 'string' && of === and) problems.push(`the pilot: ${a} and ${b} are of one family`);
    });
    // listed, and without a verdict: why is said where its answers were read
    const unjudged = [a, b, c].filter((n) => Object.hasOwn(recorded.qualification ?? {}, n) && !results.qualification[n]);
    for (const n of [a, b, c]) {
      if (unfinished.includes(n)) problems.push(`the pilot: ${n} has not finished the qualification`);
      else if (!unjudged.includes(n) && results.qualification[n]?.verdict !== 'PASS') problems.push(`the pilot: ${n} has not passed the qualification`);
    }
    for (const n of Object.keys(p.answers ?? {})) if (![a, b, c].includes(n)) problems.push(`the pilot: ${n} is not one of its labellers`);
    const itemsFile = read(p.items, 'the pilot\'s questions'); const frameFile = read(p.frame, 'the pilot\'s frame');
    const { items, frame } = readDraw(itemsFile, frameFile, problems);
    const by = (n: string, some = false) => part(`${n}: ${shown(p.answers?.[n]?.file)}`, () => answers(p.answers?.[n], n, items, some)) ?? { listed: { file: '', sha256: '' }, there: false, answers: new Map() as Answers, finished: false };
    const x = by(a); const y = by(b); const z = p.answers?.[c] ? by(c, true) : null; // no file where it was never asked: pilot() says where it had to be
    if (items && frame && x.there && y.there && z?.there !== false) {
      const { problems: more, finished, ...result } = pilot(items, frame, [x.answers, y.answers], z?.answers ?? new Map());
      problems.push(...more.map((m) => `the pilot: ${m}`));
      if (!finished || z?.finished === false || unjudged.some((n) => unfinished.includes(n))) unfinished.push('pilot');
      else if ([a, b, c].every((n) => results.qualification[n]?.verdict === 'PASS')) results.pilot = { items: itemsFile.listed, frame: frameFile.listed, labellers: [a, b], tiebreak: c, answers: { [a]: x.listed, [b]: y.listed, ...(z ? { [c]: z.listed } : {}) }, ...result };
    } else if (items) problems.push(...drawProblems(items, frame).map((m) => `the pilot: ${m}`));
  });
  problems.push(...halfRecorded(recorded, results));
  if (!problems.length) problems.push(...contradictions(recorded, results));
  if (!draft && !problems.length && !isDeepStrictEqual(recorded, results)) problems.push('the results do not say what their answer files give (--write shows what they give)');
  return { results, problems, unfinished };
}

/** `recompute` for a file; one that is no JSON is a problem like any other. */
export function readResults(file: string, draft = false): ReturnType<typeof recompute> {
  let recorded: any = null; let why: string[] = [];
  try { recorded = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { why = [`${path.basename(file)}: ${(e as Error).message}`]; }
  const r = recompute(recorded, path.dirname(file), { draft }); return why.length ? { ...r, problems: why } : r;
}

/** The labellers that passed, from a results file that holds; throws with what is wrong when it does not. */
export function passed(file: string): string[] {
  const { results, problems } = readResults(file);
  if (problems.length) throw new Error(`${file} does not hold:\n  ${problems.join('\n  ')}`);
  return Object.entries(results.qualification).filter(([, q]) => q.verdict === 'PASS').map(([n]) => n);
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2); const w = args.indexOf('--write'); if (w >= 0) args.splice(w, 1);
  if (args.length > 1 || args.some((a) => a.startsWith('-'))) { console.error('usage: score-unjudged.ts [<results.json>] [--write]'); process.exit(2); }
  const file = path.resolve(args[0] ?? path.join(DIR, 'results.json'));
  if (!fs.existsSync(file)) { console.error(`${file}: no results yet`); process.exit(2); }
  const { results, problems, unfinished } = readResults(file, w >= 0);
  const by = (n: Record<string, number>) => Object.entries(n).filter(([, x]) => x).map(([k, x]) => `${k} ${x}`).join(', ');
  for (const [name, q] of Object.entries(results.qualification)) {
    console.log(`${name}: ${q.verdict}${q.over.length ? ` (${q.over.join('; ')})` : ''}`);
    for (const [h, x] of Object.entries(q.halves)) console.log(`  ${h}: ${x.right} of ${x.cases} right, ${x.wrong} wrong${x.wrong ? ` (${[by(x.wrongBy.form), by(x.wrongBy.language), by(x.wrongBy.rule)].filter(Boolean).join('; ')})` : ''}, ${x.unusable} without a usable answer`);
  }
  for (const name of unfinished) console.log(`${name}: not finished`);
  if (results.struck.length) console.log(`struck for every labeller: ${results.struck.map((s) => `${s.id} (${s.cites}: ${s.note})`).join('; ')}`);
  if (results.pilot) {
    console.log(`pilot: ${results.pilot.verdict}`);
    for (const [s, t] of Object.entries(results.pilot.tools)) {
      console.log(`  ${s}: ${t.estimate ? 'keeps its estimate' : `a range only, ${t.why.join('; ')}`}: ${t.right} right, ${t.wrong} wrong, ${t.unresolved} of ${t.sampled} without a result (${t.unread} never read)`);
      console.log(`    by language: ${Object.entries(t.languages).map(([l, c]) => `${l} ${c.unresolved} of ${c.sampled} without${c.estimate ? '' : ', a range only'}`).join('; ')}`);
    }
  }
  for (const p of problems) console.log(`PROBLEM ${p}`);
  if (w >= 0 && !problems.length) fs.writeFileSync(file, `${JSON.stringify(results, null, 1)}\n`);
  console.log(problems.length ? `${problems.length} problems: these results do not count` : w >= 0 ? `written: ${file}` : 'the results are what their files give');
  process.exitCode = problems.length ? 1 : 0;
}
