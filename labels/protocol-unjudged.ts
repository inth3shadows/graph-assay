#!/usr/bin/env node
// The labelling protocol of the unjudged-edge question (labels/UNJUDGED.md §4, #258), and the gate that lets labels/run.ts ask it.
// labels/protocol-unjudged.json is written from the code, the cases and the pilot's draw: the question over every branch of its
// wording, the known-answer cases with their answers, both item files, the bar, the scorer's code, and who is asked in which order.
// Its sha256 is the protocol's identity. Every answer row carries it, and no answer is in it, so asking does not change it.
//
//   node labels/protocol-unjudged.ts             verify: exit 1 where anything it pins has changed, or where the results
//                                                (labels/unjudged/results.json, once there are any) are not of this protocol
//   node labels/protocol-unjudged.ts --update [--pilot <dir>]
//                                                write it again after a deliberate change: a new protocol. <dir> holds the pilot's
//                                                items.jsonl and frame.json (labels/sample-unjudged.ts), with ORACLE_WORK=<run dir>/work;
//                                                without it the pilot stays as pinned. Refused once there are results
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { config } from '../lib/config.ts';
import { isMain } from '../lib/main.ts';
import { LABELLERS, boxedArgs, cli, pythonCli } from './labellers.ts';
import { DIR, QA, caseHash, load, readableInSandbox, setHash, staticProblems } from './qualify-unjudged.ts';
import { parseAnswer, question, repoCopy } from './questions.ts';
import { FORMS, UNNAMED, drawSample } from './sample-unjudged.ts';
import { BAR, MAX_UNRESOLVED, TRIES, answersOf, drawProblems, needsThird, readDraw, readResults, type Results } from './score-unjudged.ts';

export const PROTOCOL = path.join(QA, 'labels', 'protocol-unjudged.json');
export const RESULTS = path.join(DIR, 'results.json');
const TRY_MS = 899_000;
/** Who labels, and who takes the place of one that fails, in this order. The third seat breaks ties. */
export const SEATS = ['opus', 'sol', 'astra'];
export const SPARES = ['kimi-k3', 'glm-5.3'];

const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const jsonl = (b: Buffer | string) => b.toString().split('\n').filter(Boolean).map((l) => JSON.parse(l));
interface Pilot { items: string; frame: string; questions: number; prompts: string; repos: Record<string, string> }

/** The question over every branch of its wording, without a repository: changes exactly when a sentence, a letter's meaning or the
 * order of candidates does. */
export function questionSha256(): string {
  const out: unknown[] = []; const kinds = [['function'], ['class'], ['function', 'class'], Array(21).fill('function')];
  for (const form of FORMS) for (const lang of ['python', 'javascript', 'go']) for (const name of ['NAME', UNNAMED, '__init__', 'constructor', '__new__']) for (const ks of kinds) {
    out.push(question({ id: 'protocol', lang, form, site: { file: 'site.ext', line: 1, name }, candidates: ks.map((kind, i) => ({ file: 'c.ext', line: i + 1, kind })) }, '/nonexistent'));
  }
  return sha(JSON.stringify(out));
}

/** How a reply is read, from what is read in a few of them. */
export function readingSha256(): string {
  const letters = { A: 'a.py:1', B: 'b.py:2', V: 'no-call', Z: 'cannot-tell' }; const c = (x: unknown, more = {}) => JSON.stringify({ choice: x, ...more });
  const replies = [c('A', { evidence: 'a.py:1', confidence: 'high' }), c('b'), c(' V '), c('Q'), c('AB'), c('cannot-tell'), c(''), c(null), c(1), c(['A']), `I say ${c('A')} no, ${c('B')}`, `${c('A')} {"choice": `, c('A', { evidence: '{ p }' }), '{"answer":"A"}', '{"x":1,"choice":"A"}', '{ "choice": "A" }', '{\n  "choice": "A"\n}', 'A', 'A) a.py:1', '', `\`\`\`json\n${c('A')}\n\`\`\``];
  return sha(JSON.stringify(replies.map((r) => parseAnswer(r, letters))));
}

/** What a labeller is shown and can read: each question as it reads in the copy it gets, and that copy's files. */
export function asShown(items: any[], root: string): { prompts: string; repos: Record<string, string> } {
  const copies = new Map<string, string>(); for (const i of items) if (!copies.has(i.repo)) copies.set(i.repo, repoCopy(path.resolve(root, i.repo)));
  return { prompts: sha(JSON.stringify(items.map((i) => question(i, copies.get(i.repo)!).prompt))), repos: Object.fromEntries([...copies].sort().map(([r, c]) => [r, treeHash(c)])) };
}
/** Every file, link and directory name of a copy, with the contents. */
function treeHash(dir: string): string {
  const out: string[][] = [];
  const visit = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const p = path.posix.join(rel, e.name); const abs = path.join(dir, p);
      if (e.isDirectory()) { out.push([p, 'directory']); visit(p); } else out.push([p, e.isSymbolicLink() ? `link ${fs.readlinkSync(abs)}` : sha(fs.readFileSync(abs))]);
    }
  };
  visit(''); return sha(JSON.stringify(out.sort((a, b) => (a[0] < b[0] ? -1 : 1))));
}

/** The labellers' copy of a repository is made once and kept; why it is not what the repository holds now, or null. */
function outdated(repo: string): string | null {
  const src = path.resolve(config.work, repo); let kept: string; let real: string;
  try { real = fs.realpathSync(src); kept = repoCopy(src); } catch (e) { return `${repo}: ${(e as Error).message}`; }
  // a copy goes by the path it was asked for, so one asked for through a link is made anew
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-pilot-')); const link = path.join(dir, path.basename(src)); fs.symlinkSync(real, link);
  const open = (d: string) => { fs.chmodSync(d, 0o700); for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) open(path.join(d, e.name)); };
  let now: string | null = null;
  try { now = repoCopy(link); return treeHash(now) === treeHash(kept) ? null : `${repo}: the labellers' copy (${kept}) is not what the repository holds now: delete it`; } catch (e) { return `${repo}: ${(e as Error).message}`; } finally { if (now) { open(now); fs.rmSync(now, { recursive: true, force: true }); } fs.rmSync(dir, { recursive: true, force: true }); }
}

/** The run a work directory is of: the directory that holds it and the run's tables.json. Where the work directory is a link, each
 * place it leads through is looked at, and without a tables.json anywhere it is the last. */
function runOf(work: string): string {
  let at = path.resolve(work);
  for (let hops = 0; hops < 40 && !fs.existsSync(path.join(path.dirname(at), 'tables.json')); hops++) {
    if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) break;
    at = path.resolve(fs.realpathSync(path.dirname(at)), fs.readlinkSync(at));
  }
  return path.dirname(at);
}

/** What to pin of the pilot in `dir`, and why it cannot be: a draw the scorer would refuse, one the sampler does not make from the
 * run now, or a labellers' copy older than its repository. */
export function pilotOf(dir: string, redraw: (runDir: string) => { jsonl: string; frame: any } = drawSample): { pilot: Pilot | null; problems: string[] } {
  const read = (f: string) => { const bytes = fs.readFileSync(path.join(dir, f)); return { listed: { file: f, sha256: sha(bytes) }, bytes, there: true }; };
  let both: ReturnType<typeof read>[];
  try { both = [read('items.jsonl'), read('frame.json')]; } catch (e) { return { pilot: null, problems: [(e as Error).message] }; }
  const [asked, counted] = both; const problems: string[] = []; const { items, frame } = readDraw(asked, counted, problems);
  if (!items || !frame) return { pilot: null, problems };
  problems.push(...drawProblems(items, frame)); if (problems.length) return { pilot: null, problems };
  const runDir = runOf(config.work); let again: ReturnType<typeof redraw>;
  try { again = redraw(runDir); } catch (e) { return { pilot: null, problems: [`the pilot cannot be drawn again from ${runDir}: ${(e as Error).message}`] }; }
  const plain = (f: object) => ({ ...JSON.parse(JSON.stringify(f)), run: '' }); // the run's directory may have another name
  if (again.jsonl !== asked.bytes.toString('utf8')) problems.push(`the sampler draws other questions from ${runDir} now`);
  else if (!isDeepStrictEqual(plain(again.frame), plain(frame))) problems.push('the run is not what the questions were drawn from: the frame differs');
  problems.push(...[...new Set(items.map((i) => (i as unknown as { repo: string }).repo))].flatMap((r) => outdated(r) ?? []));
  return problems.length ? { pilot: null, problems } : { pilot: { items: asked.listed.sha256, frame: counted.listed.sha256, questions: items.length, ...asShown(items, config.work) }, problems };
}

/** The whole protocol as the code and the cases give it. Only the pilot's draw is not in the repository, so its hashes are passed in. */
export function describe(pilot: Pilot) {
  const set = load(); const file = (f: string) => sha(fs.readFileSync(path.join(DIR, f)));
  const first = JSON.parse(fs.readFileSync(path.join(QA, 'labels', 'protocol.json'), 'utf8')).labellers;
  return {
    name: 'graph-assay unjudged-edge labelling protocol 1', method: 'labels/UNJUDGED.md',
    question: { source: 'labels/questions.ts question(), for an item with a form', sha256: questionSha256(), hashed: 'the prompt and its letters for each form, language, kind of name and kind of candidate, without a repository' },
    cases: { dir: 'labels/unjudged', set: setHash(set), items: file('items.jsonl'), answers: file('key.jsonl'), exceptions: file('exceptions.json') },
    pilot,
    bar: { perHalfOf60: BAR, triesPerQuestion: TRIES, mostUnresolvedPercent: MAX_UNRESOLVED },
    scorer: { 'labels/score-unjudged.ts': sha(fs.readFileSync(path.join(QA, 'labels', 'score-unjudged.ts'))) },
    asking: {
      order: 'every seat and each spare that is needed answers the known-answer cases first; the pilot is asked only of labellers that passed, the first two seats every question, the third only where they differ',
      seats: SEATS, spares: SPARES, spare: 'a seat whose labeller failed goes to the next spare that passed; a spare is asked only where one is needed',
      try: 'a reply, readable or not, also an empty one, or 15 minutes without one; a labeller that could not be asked (its CLI, login, quota or network failed) used up no try, and that is logged apart',
      tries: { reply: isTry({ ok: true, error: null }, 0), emptyReply: isTry({ ok: false, error: null }, 0), failedStart: isTry({ ok: false, error: 'x' }, 0), failedAfterMs: TRY_MS },
      isolation: 'bubblewrap only, after a check that the sandbox hides the answer key, the draw, its run and the answers',
      reading: readingSha256(), code: { 'labels/harness_label.py': sha(fs.readFileSync(path.join(QA, 'labels', 'harness_label.py'))) },
    },
    labellers: Object.fromEntries([...SEATS, ...SPARES].map((n) => { const { model, effort, deployment } = LABELLERS[n]; return [n, { model, effort, deployment, family: first[n].family, runtime: first[n].runtime }]; })),
  };
}
export type Protocol = ReturnType<typeof describe>;

const differs = (a: any, b: any, at = ''): string[] => {
  const both = [a, b].every((x) => typeof x === 'object' && x !== null && !Array.isArray(x));
  if (!both) return JSON.stringify(a) === JSON.stringify(b) ? [] : [`${at} is ${JSON.stringify(b)} now, and the protocol pins ${JSON.stringify(a)}`];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => differs(a[k], b[k], at ? `${at}.${k}` : k));
};
const isPilot = (p: any): p is Pilot => ['items', 'frame', 'prompts'].every((k) => /^[0-9a-f]{64}$/.test(p?.[k])) && Number.isInteger(p.questions) && Object.values(p.repos ?? {}).length > 0;

/** The protocol file, its identity and what no longer matches it. */
export function loadUnjudged(file = PROTOCOL): { sha256: string; protocol: Protocol; problems: string[] } {
  const text = fs.readFileSync(file, 'utf8'); const protocol = JSON.parse(text);
  const problems = staticProblems(load()).map((p) => `the case set: ${p}`);
  if (!isPilot(protocol.pilot)) problems.push('pilot: the draw is not pinned');
  problems.push(...differs(protocol, JSON.parse(JSON.stringify(describe(protocol.pilot)))));
  return { sha256: sha(text), protocol, problems };
}

/** Who sits where, by the verdicts so far. `ask`: who still has to answer the cases; `none`: why nobody can go on. */
export function cast(verdicts: Record<string, 'PASS' | 'FAIL' | undefined>): { ask: string[]; seats: string[] | null; none: string | null } {
  const ask: string[] = []; const seats: string[] = []; const spares = [...SPARES]; let short = false;
  for (const seat of SEATS) {
    let who: string | undefined = seat;
    while (who !== undefined && verdicts[who] === 'FAIL') who = spares.shift();
    if (who === undefined) { short = true; continue; }
    seats.push(who); if (verdicts[who] === undefined) ask.push(who);
  }
  if (short) return { ask: [], seats: null, none: `too few labellers passed: ${[...SEATS, ...SPARES].filter((n) => verdicts[n] === 'FAIL').join(', ')} failed` };
  return { ask, seats: ask.length ? null : seats, none: null };
}

/** The results, if there are any, and why they are not this protocol's. */
export function resultsOf(file: string, sha256: string, protocol: Protocol): { results: Results | null; problems: string[] } {
  if (!fs.existsSync(file)) return { results: null, problems: [] };
  const { results, problems } = readResults(file); const out = problems.map((p) => `the results: ${p}`);
  if (problems.length) return { results, problems: out };
  if (results.protocol !== sha256) out.push(`the results are of the protocol ${results.protocol}, and this one is ${sha256}`);
  const p = results.pilot;
  if (p) {
    for (const k of ['items', 'frame'] as const) if (p[k].sha256 !== protocol.pilot[k]) out.push(`the results' pilot has the ${k} ${p[k].sha256}, and the protocol pins ${protocol.pilot[k]}`);
    const { seats } = cast(verdictsOf(results));
    if (!seats || [...p.labellers].sort().join() !== seats.slice(0, 2).sort().join() || p.tiebreak !== seats[2]) out.push(`the results' pilot was labelled by ${p.labellers.join(' and ')} with ${p.tiebreak}, and the protocol's order gives ${seats ? `${seats[0]} and ${seats[1]} with ${seats[2]}` : 'nobody yet'}`);
  }
  return { results, problems: out };
}
const verdictsOf = (r: Results | null) => Object.fromEntries(Object.entries(r?.qualification ?? {}).map(([n, q]) => [n, q.verdict]));

/** Whether asking used up one of a question's tries: a reply came (an empty one too), or none in the 15 minutes labellers.ts gives
 * (a second less here). Any other failure, such as a login or a quota, says nothing about the question. */
export const isTry = (r: { ok: boolean; error?: string | null }, ms: number) => r.ok || r.error === null || ms >= TRY_MS;

const NAME = '\\p{L}\\p{M}\\p{N}_'; // what a file name is written with, beside . and -
/** Where an absolute path can begin: after an escaped line break or a colour code, or where no relative path is under way. */
const START = `(?:(?<=\\\\[nrt]|\\x1b\\[[\\d;]{0,20}m)|(?<!<copy>|<copies>|<home>|[${NAME}.)\\]\\-]\`?))`;
const WINDOWS = '[A-Za-z]:\\\\{1,2}Users';
/** Somebody else's home directory, as a text can quote it from the repository: labels/data-scan-test.ts refuses those too. */
const OTHERS = new RegExp(`${START}(?:/(?:home|Users)/{1,3}[${NAME}.\\-]+)+|${START}/root(?=/)|${WINDOWS}(?:\\\\{1,2}[${NAME}.\\-]+)?`, 'gu');
const literal = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A text without this machine's directories: the labellers' copy is `<copy>`, the directory of the copies `<copies>`, a home
 * directory `<home>`. `cut`: the text may begin inside one of them. */
export function withoutPaths(text: string, copy: string, { cut = false, home = os.homedir() } = {}): string {
  const real = (d: string) => { try { return fs.realpathSync(d); } catch { return d; } };
  const known = [[copy, '<copy>'], [path.dirname(copy), '<copies>'], [home, '<home>']].flatMap(([d, name]) => [...new Set([d, real(d)])].filter((x) => x.length > 1).flatMap((x) => {
    // /root is also how a relative path can go on; two levels and more are taken for the directory wherever they stand
    const one = x.indexOf('/', 1) < 0; const last = path.basename(x).length;
    const asPath = { d: x, name, last, body: (one ? START : '') + '/' + x.slice(1).split('/').map(literal).join('/{1,3}'), end: `(?![${NAME}\\-]|\\.[${NAME}])` };
    // Claude Code names a project's directory after its path, every other character a dash
    return one ? [asPath] : [asPath, { ...asPath, d: x.replace(/[^A-Za-z0-9]/g, '-'), body: literal(x.replace(/[^A-Za-z0-9]/g, '-')), end: '(?![A-Za-z0-9])' }];
  }));
  let t = text;
  if (cut) {
    // the rest of one: any part where the path goes on, or else its whole last name
    const rest = known.flatMap((k) => Array.from({ length: k.d.length - 1 }, (_, i) => ({ ...k, d: k.d.slice(i + 1) })))
      .find((k) => t.startsWith(k.d) && (t[k.d.length] === '/' || (k.d.length >= k.last && new RegExp(`^${k.end}`, 'u').test(t.slice(k.d.length)))));
    if (rest) t = rest.name + t.slice(rest.d.length);
  }
  for (const k of known) t = t.replace(new RegExp(k.body + k.end, 'gu'), () => k.name);
  return t.replace(OTHERS, '<home>');
}

type Reply = { ok: boolean; text: string; error?: string | null; served_by?: string[] };
const DEEPEST = 100; // levels of a value a row keeps
/** A reply, and what was read in it (parseAnswer), as a published row may hold them: no text names a directory of this machine. The
 * choice, the answer and the kind of each value stay. */
export function publicReply<R extends Reply, A extends { evidence?: unknown; confidence?: unknown }>(r: R, a: A | null, copy: string): { reply: R; read: A | null } {
  const clean = (x: any, level = 0): any => {
    if (typeof x === 'string') return withoutPaths(x, copy);
    if (!x || typeof x !== 'object') return x;
    if (level >= DEEPEST) return '<nested deeper>';
    if (Array.isArray(x)) return x.map((y) => clean(y, level + 1));
    const seen = new Set<string>(); // two keys can read the same without their directories
    return Object.fromEntries(Object.entries(x).map(([k, v]) => {
      const name = withoutPaths(k, copy); let key = name;
      for (let i = 2; seen.has(key); i++) key = `${name} (${i})`;
      seen.add(key); return [key, clean(v, level + 1)];
    }));
  };
  // labellers.ts keeps the last 300 characters of an error, so only one of that length can begin inside a path
  const error = r.error == null ? r.error : withoutPaths(r.error, copy, { cut: r.error.length >= 300 });
  // JSON may write a slash as \/, and a reply that could not be read is quoted as it is
  return { reply: { ...r, text: withoutPaths(r.text.replaceAll('\\/', '/'), copy), error, served_by: clean(r.served_by) }, read: a && { ...a, evidence: clean(a.evidence), confidence: clean(a.confidence) } };
}

/** Hold `file` as the only run that asks this labeller here; returns what lets go of it. Two would ask the same questions, and a file
 * with a question asked again after its answer counts for nothing. */
export function lock(file: string): () => void {
  try { fs.writeFileSync(file, `${process.pid}`, { flag: 'wx' }); } catch (e) {
    if ((e as { code?: string }).code !== 'EEXIST') throw e;
    const pid = Number(fs.readFileSync(file, 'utf8')); let there = true;
    if (pid) try { process.kill(pid, 0); } catch (x) { there = (x as { code?: string }).code !== 'ESRCH'; }
    throw new Error(there ? `${file}: process ${pid || '(unknown)'} is asking this labeller; wait for it to end, or delete the file if no labels/run.ts is running` : `${file} was left by process ${pid}, which is gone: delete it and run again`);
  }
  return () => fs.rmSync(file, { force: true });
}

/** What a labeller's sandbox holds beside the copy: the programs it runs, as labellers.ts binds them. */
function programs(name: string): string[] {
  if (name === 'opus') return cli('claude').ro;
  if (LABELLERS[name].deployment === LABELLERS[name].model) return cli('codex').ro;
  if (!process.env.CGQA_HARNESS) throw new Error(`${name} needs CGQA_HARNESS (a checkout of the harness runtime)`);
  return [...pythonCli().ro, process.env.CGQA_HARNESS];
}

export interface Asking { itemsFile: string; outDir: string; labellers: string[]; tiebreak: string[] | null; isolation: string; protocol?: string; results?: string; canRead?: typeof readableInSandbox; programs?: (labeller: string) => string[] }
/** What labels/run.ts may ask: the questions, where their repositories lie, and the protocol each row has to carry. Throws with the
 * reason when it may not. */
export function gate({ itemsFile, outDir, labellers, tiebreak, isolation, protocol: file = PROTOCOL, results: resultsFile = RESULTS, canRead = readableInSandbox, programs: given }: Asking): { sha256: string; items: any[]; root: string; unable: Record<string, string> } {
  const bytes = fs.readFileSync(itemsFile); const all = jsonl(bytes); const formed = all.filter((i) => i.form !== undefined).length;
  const what = `${formed} item${formed === 1 ? ' asks' : 's ask'} the unjudged-edge question`;
  const { sha256, protocol, problems } = loadUnjudged(file);
  const isCases = sha(bytes) === protocol.cases.items;
  if (!isCases && sha(bytes) !== protocol.pilot.items) throw new Error(`${what}, and this is neither of the two item files that labels/protocol-unjudged.json pins (the known-answer cases and the pilot)`);
  if (problems.length) throw new Error(`${what}, and labels/protocol-unjudged.json does not hold:\n  ${problems.join('\n  ')}`);
  if (isolation !== 'bwrap') throw new Error(`${what}: they are asked only where bubblewrap works, so that no labeller can read an answer (--unsafe-host and GRAPH_ASSAY_LABEL_SANDBOX do not change that)`);
  // who
  const done = resultsOf(resultsFile, sha256, protocol); if (done.problems.length) throw new Error(done.problems.join('\n  '));
  const verdicts = verdictsOf(done.results); const who = cast(verdicts);
  const judged = labellers.filter((n) => verdicts[n]); const early = labellers.filter((n) => !who.ask.includes(n));
  if (isCases) {
    if (tiebreak) throw new Error('the known-answer cases have no tie-breaker: each labeller answers all of them');
    if (judged.length) throw new Error(`${judged.join(', ')}: the qualification is over, and is not asked again`);
    if (early.length) throw new Error(`${early.join(', ')}: not needed${who.none ? `, since ${who.none}` : ` while ${who.ask.join(', ') || 'nobody'} still ${who.ask.length === 1 ? 'has' : 'have'} to answer the cases`}`);
  } else {
    if (done.results?.pilot) throw new Error(`the pilot is over (${done.results.pilot.verdict}), and is not asked again`);
    if (!who.seats) throw new Error(`the pilot is asked only of labellers that passed the qualification: ${who.none ?? `${who.ask.join(', ')} ${who.ask.length === 1 ? 'has' : 'have'} no verdict yet`}`);
    const [a, b, c] = who.seats;
    if (tiebreak ? [...tiebreak].sort().join() !== [a, b].sort().join() || labellers.join() !== c : labellers.some((n) => n !== a && n !== b)) throw new Error(`the pilot is labelled by ${a} and ${b}, and then by ${c} with --tiebreak ${a},${b}`);
  }
  if (!isCases) {
    // two runs can give the same questions; the frame says which draw this is, and is published with the answers
    const frame = path.join(path.dirname(itemsFile), 'frame.json');
    if (!fs.existsSync(frame)) throw new Error(`${frame} is not there: it says which draw the pilot's questions are`);
    if (sha(fs.readFileSync(frame)) !== protocol.pilot.frame) throw new Error(`${frame} is not the frame that labels/protocol-unjudged.json pins: another draw of the same questions`);
  }
  // what they are shown
  const root = isCases ? QA : config.work; const shown = asShown(all, root);
  if (isCases) for (const i of all) { if (caseHash(repoCopy(path.resolve(root, i.repo))) !== i.id) throw new Error(`${i.id}: the labellers' copy is not the case`); }
  else for (const p of differs({ prompts: protocol.pilot.prompts, repos: protocol.pilot.repos }, shown, 'pilot')) throw new Error(`the repositories under ${root} are not the ones the pilot was drawn from (set ORACLE_WORK=<run dir>/work): ${p}`);
  // and what they must not see. One whose programs cannot be found or bound cannot start, and is not asked
  const box = repoCopy(path.resolve(root, all[0].repo)); const unable: Record<string, string> = {}; const own = new Map<string, string[]>();
  for (const n of labellers) try { const ro = (given ?? programs)(n); boxedArgs(['/bin/true'], box, ro, []); own.set(n, ro); } catch (e) { unable[n] = (e as Error).message; }
  fs.mkdirSync(outDir, { recursive: true }); const mark = path.join(fs.realpathSync(outDir), `.hidden-${process.pid}`); fs.writeFileSync(mark, 'x');
  try {
    const secret = [path.join(DIR, 'key.jsonl'), path.join(DIR, 'exceptions.json'), mark, ...(isCases ? [] : [itemsFile, root, path.join(runOf(root), 'tables.json')]), resultsFile].filter((f) => fs.existsSync(f)).map((f) => fs.realpathSync(f));
    for (const ro of own.values()) for (const f of secret) if (canRead(f, box, ro)) throw new Error(`the labellers' sandbox can read ${f === mark ? 'the answers' : path.basename(f)}: keep this checkout, the run and the output directory under $HOME or /tmp, and out of the directories of the labellers' own programs`);
  } finally { fs.rmSync(mark, { force: true }); }
  // the answers so far
  const soFar = (n: string) => {
    const f = path.join(outDir, `${n}.jsonl`); let rows: any[] = [];
    if (fs.existsSync(f)) try { rows = jsonl(fs.readFileSync(f)); } catch (e) { throw new Error(`${f} cannot be added to: ${(e as Error).message}`); }
    const { answers, problems: why } = answersOf(all, rows, n, sha256, true); const wrong = why.filter((p) => !/: no valid answer yet, after \d+ of \d+ tries$/.test(p));
    if (wrong.length) throw new Error(`${f} cannot be added to:\n  ${wrong.join('\n  ')}`);
    return answers;
  };
  // every labeller's: one directory is of one protocol and one set of questions
  for (const n of Object.keys(LABELLERS)) soFar(n);
  if (!tiebreak) return { sha256, items: all, root, unable };
  const [a, b] = tiebreak.map(soFar); const open = all.filter((i) => a.get(i.id) === undefined || b.get(i.id) === undefined).length;
  if (open) throw new Error(`the tie-breaker is asked last: ${tiebreak.join(' or ')} still has ${open} question${open === 1 ? '' : 's'} to answer`);
  return { sha256, items: all.filter((i) => needsThird(i, a.get(i.id)!, b.get(i.id)!)), root, unable };
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2); const update = args.includes('--update'); const at = args.indexOf('--pilot'); const dir = at >= 0 ? args.splice(at, 2)[1] : null;
  if (args.some((a) => a !== '--update') || (at >= 0 && (!dir || !update))) { console.error('usage: protocol-unjudged.ts [--update [--pilot <dir>]]'); process.exit(2); }
  if (update) {
    if (fs.existsSync(RESULTS)) { console.log('PROBLEM there are results under this protocol (labels/unjudged/results.json): a changed one needs new cases and a new file'); process.exit(1); }
    let pilot: Pilot;
    if (dir) {
      const drawn = pilotOf(dir); if (!drawn.pilot) { for (const p of drawn.problems) console.log(`PROBLEM ${p}`); process.exit(1); }
      pilot = drawn.pilot;
    } else pilot = JSON.parse(fs.readFileSync(PROTOCOL, 'utf8')).pilot;
    fs.writeFileSync(PROTOCOL, `${JSON.stringify(describe(pilot), null, 1)}\n`);
  }
  const { sha256, protocol, problems } = loadUnjudged(); const done = resultsOf(RESULTS, sha256, protocol); problems.push(...done.problems);
  console.log(`unjudged-edge labelling protocol sha256 ${sha256}`);
  const who = cast(verdictsOf(done.results));
  console.log(`  ${who.none ?? (who.seats ? `the pilot is labelled by ${who.seats[0]} and ${who.seats[1]}, with ${who.seats[2]} as the tie-breaker` : `to qualify: ${who.ask.join(', ')}`)}`);
  for (const p of problems) console.log(`PROBLEM ${p}`);
  process.exitCode = problems.length ? 1 : 0;
}
