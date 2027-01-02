// A part: what one container of a reproduction run left, as the host records it (#388). The host writes the record after the
// container is gone, and takes from its directory only files it asks for by name: a tool that a repository took over could have
// written anything there. No container is started here.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const PART_SCHEMA = 'graph-assay/part@1';
/** The largest graph taken from a tool, in bytes. The largest of the runs up to 2026-12 has 18 MB. */
export const GRAPH_LIMIT = 200_000_000;
/** The largest other file: a log, or a file of one line. A larger log is left out. */
const TEXT_LIMIT = 20_000_000;

export const STEPS = ['fetch', 'reference', 'versions', 'index', 'fixtures', 'score'] as const;
export type Step = (typeof STEPS)[number];
/** How a container ended, from Docker and from the host's own watch. `exit` is null when it never started. `memory`: Docker says that
 * something in it was ended for memory, which need not be what ended it. `time`, `size`: it passed that limit, by its own clock or the host's
 * watch. `unclear`: why the host cannot tell what this ending shows, whatever the rest says. */
export interface Ended { exit: number | null; memory: boolean; time: boolean; size: boolean; unclear?: string }
/** `done`: its files count. `miss`: the tool failed on this repository (SPEC §8). `reference failed`: the row has no result.
 * `stopped`: no outcome; the run stops, and nothing of this container is used. */
export type Outcome = 'done' | 'miss' | 'reference failed' | 'stopped';
export interface Ending { outcome: Outcome; reason?: string }

export interface Part {
  schema: typeof PART_SCHEMA;
  /** The run it belongs to: fixed when the run starts. One machine makes a run, from one image. */
  run: { id: string; image: string; machine: string; hostScript: string; spec: string; limits: Record<string, number> };
  step: Step; attempt: number;
  /** The tool, for `versions`, `index` and `fixtures`. */
  subject?: string;
  /** The repository, for `fetch`, `reference`, `index` and `score`. */
  repo?: { name: string; sha: string };
  /** The sha256 of reference.json, for `index` and `score`. */
  reference?: string;
  /** What it was given, by name: the sha256 of the source, the modules, the compiler's index, the graphs. */
  inputs: Record<string, string>;
  container: Ended & { id: string; seconds: number };
  outcome: Outcome; reason?: string;
  /** What was taken from it, by name. */
  files: Record<string, string>;
  /** For a finished `fetch`: the `treeHash` of each directory it left, which later containers are given read-only. */
  trees?: Record<string, string>;
}

/** What each step needs to name, and whether its part is of a tool. */
const NAMES: Record<Step, { subject: boolean; repo: boolean; reference: boolean }> = {
  fetch: { subject: false, repo: true, reference: false }, reference: { subject: false, repo: true, reference: false },
  versions: { subject: true, repo: false, reference: false }, index: { subject: true, repo: true, reference: true },
  fixtures: { subject: true, repo: false, reference: false }, score: { subject: false, repo: true, reference: true },
};

/** The reasons that `oracle/run.sh` writes in subject-failed. A tool could have put any other text there, and a reason goes into tables. */
const OURS = /^(index exited \d{1,3}|snapshot failed)\n$/;
/** The exit codes of a container whose work never began: `oracle/run.sh` where the tool was not started (4; its sandbox shows that, lib/sandbox.ts), and
 * Docker (125 to 127). A tool can change neither. */
const NOT_BEGUN = [4, 125, 126, 127];

/** Whether a container ended in a way that nothing it was started for explains. The first process of ours never ends above 127 by itself
 * (the host script starts it so). No signal from the container ends it, and an ordinary shortage of memory ends a larger one.
 * A tool that is set on stopping the run can still do so; no score comes of that. */
function unexplained(e: Ended): string | null {
  if (e.exit === null) return 'the container did not start';
  if (e.unclear) return e.unclear;
  if (e.time || e.size) return null;
  if (NOT_BEGUN.includes(e.exit)) return `the container ended before its work began (exit ${e.exit})`;
  return e.exit > 127 ? `the container was ended from outside (exit ${e.exit})` : null;
}
/** Why a tool's container that was not ended from outside gave no graph, or null. */
const limited = (e: Ended) => (e.size ? 'wrote more than its limit' : e.time ? 'out of time' : e.exit !== 0 ? (e.memory ? 'out of memory' : `exit ${e.exit}`) : null);

/** A plain file of the directory that a container wrote, or why there is none. No link is followed, and none is taken for a file. */
export function takeFile(dir: string, name: string, limit: number): { data: Buffer } | { problem: string } {
  if (path.basename(name) !== name || ['', '.', '..'].includes(name)) throw new Error(`not a file name: ${name}`);
  let fd: number;
  // not blocking: a named pipe would wait for a writer
  try { fd = fs.openSync(path.join(dir, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // anything else is this machine's fault (no file descriptor left, a bad disk), and no outcome
    if (!['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ENXIO'].includes(code ?? '')) throw e;
    return { problem: code === 'ENOENT' || code === 'ENOTDIR' ? `left no ${name}` : code === 'ELOOP' ? `left a link as ${name}` : `left a ${name} that cannot be read (${code})` };
  }
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile()) return { problem: `left a ${name} that is no file` };
    if (s.nlink !== 1) return { problem: `left a link as ${name}` };
    if (s.size > limit) return { problem: `left a ${name} of ${s.size} bytes, over the limit of ${limit}` };
    return { data: fs.readFileSync(fd) };
  } finally { fs.closeSync(fd); }
}

/** What the host takes from a tool's container (`oracle/run.sh` with ORACLE_STEP=index), and how that ending counts. The graph itself
 * is checked where it is scored, not on the host. `sha` is the commit it had to index: scoring refuses a graph of another. Byte for byte, since
 * scoring reads the name in its own way, and what only one of the two accepts would stop the run for good. */
export function takeIndex(dir: string, ended: Ended, sha: string): Ending & { files: Record<string, Buffer> } {
  const why = unexplained(ended); if (why) return { outcome: 'stopped', reason: why, files: {} };
  const files: Record<string, Buffer> = {};
  // the logs and the index time never decide; without them the run says so by their absence
  for (const f of ['init.log', 'snapshot.log', 'index.time']) { const t = ended.size ? { problem: '' } : takeFile(dir, f, TEXT_LIMIT); if ('data' in t) files[f] = t.data; }
  const miss = (reason: string) => ({ outcome: 'miss' as const, reason, files });
  const over = limited(ended); if (over) return miss(over);
  const mark = takeFile(dir, 'indexed-commit', 100); if ('problem' in mark) return miss('did not finish its index step');
  if (mark.data.toString('latin1') !== `${sha}\n`) return miss('named another commit than the one it was given');
  const failed = takeFile(dir, 'subject-failed', 100); const text = 'data' in failed ? failed.data.toString('latin1') : '';
  if ('data' in failed || failed.problem !== 'left no subject-failed') return miss(OURS.test(text) ? text.trim() : 'failed, and gave no reason that can be used');
  const graph = takeFile(dir, 'snapshot.json', GRAPH_LIMIT); if ('problem' in graph) return miss(graph.problem);
  files['snapshot.json'] = graph.data; files['indexed-commit'] = mark.data;
  return { outcome: 'done', files };
}

/** How the ending of any other container counts. Only the scoring one can say that the reference failed (exit 3 of `oracle/run.sh`); the
 * reference's own outcomes are in the file it writes. */
export function ending(step: Exclude<Step, 'index'>, e: Ended): Ending {
  const why = unexplained(e) ?? limited(e);
  if (why === null) return { outcome: 'done' };
  if (step === 'score' && e.exit === 3 && !e.size && !e.time && !e.memory) return { outcome: 'reference failed', reason: 'the scorer fails on an empty graph too' };
  return { outcome: 'stopped', reason: `${step}: ${why}` };
}

const HASH = /^[0-9a-f]{64}$/; const isStr = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isName = (v: unknown): v is string => isStr(v) && /^[\w.@+-]+$/.test(v) && !/^\.+$/.test(v);
const isHashes = (v: any) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([k, x]) => isName(k) && isStr(x) && HASH.test(x));
/** Whether an ending can have given that outcome; the files decide the rest. */
function agrees(p: any): boolean {
  const e = p.container as Ended; const has = (f: string) => Object.hasOwn(p.files, f);
  // a step of ours that ended well and still left something out is stopped too: the host found nothing to use
  if (p.step !== 'index') { const o = ending(p.step, e).outcome; return o === p.outcome || (o === 'done' && p.outcome === 'stopped'); }
  if (p.outcome === 'stopped' || unexplained(e)) return p.outcome === 'stopped' && unexplained(e) !== null;
  return p.outcome === 'done' ? limited(e) === null && has('snapshot.json') && has('indexed-commit') : !has('snapshot.json');
}
const OUTCOMES: Outcome[] = ['done', 'miss', 'reference failed', 'stopped'];
/** What is wrong with a part's record; empty when nothing is. */
export function validatePart(p: any): string[] {
  if (!p || typeof p !== 'object') return ['not an object'];
  const bad: string[] = [];
  const need = (ok: boolean, what: string) => { if (!ok) bad.push(what); };
  need(p.schema === PART_SCHEMA, `schema is ${JSON.stringify(p.schema)}, expected ${PART_SCHEMA}`);
  need(isStr(p.run?.id) && isStr(p.run?.image) && isStr(p.run?.machine) && HASH.test(p.run?.hostScript ?? '') && isStr(p.run?.spec), 'run: id, image, machine, hostScript or spec');
  need(!!p.run?.limits && typeof p.run.limits === 'object' && Object.values(p.run.limits).every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0), 'run.limits');
  need(Number.isInteger(p.attempt) && p.attempt > 0, 'attempt'); need(OUTCOMES.includes(p.outcome), 'outcome');
  need(isHashes(p.inputs), 'inputs'); need(isHashes(p.files), 'files');
  const c = p.container; need(isStr(c?.id) && Number.isFinite(c?.seconds) && c.seconds >= 0 && (c.exit === null || (Number.isInteger(c.exit) && c.exit >= 0)) && ['memory', 'time', 'size'].every((k) => typeof c[k] === 'boolean') && (c.unclear === undefined || isStr(c.unclear)), 'container');
  if (!STEPS.includes(p.step)) return [...bad, `unknown step ${JSON.stringify(p.step)}`];
  const n = NAMES[p.step as Step];
  need(n.subject ? isStr(p.subject) : p.subject === undefined, `subject of a ${p.step} part`);
  need(n.repo ? isName(p.repo?.name) && /^[0-9a-f]{40}$/.test(p.repo?.sha ?? '') : p.repo === undefined, `repo of a ${p.step} part`);
  need(n.reference ? HASH.test(p.reference ?? '') : p.reference === undefined, `reference of a ${p.step} part`);
  need(p.step === 'fetch' && p.outcome === 'done' ? isHashes(p.trees) && Object.keys(p.trees).length > 0 : p.trees === undefined, `trees of a ${p.step} part`);
  need(p.outcome === 'done' ? p.reason === undefined : isStr(p.reason) && /^[\x20-\x7e]{1,200}$/.test(p.reason), 'reason: every outcome but done has one, of one plain line');
  need(p.outcome !== 'miss' || p.step === 'index', 'miss: only a tool can miss a repository'); need(p.outcome !== 'reference failed' || p.step === 'score', 'reference failed: only scoring can find that');
  need(p.outcome !== 'stopped' || Object.keys(p.files ?? {}).length === 0, 'files: nothing is used of a container that was stopped');
  if (!bad.length && !agrees(p)) bad.push(`outcome: ${p.outcome} is not what this ending gives`);
  return bad;
}

export const hashes = (files: Record<string, Buffer>) => Object.fromEntries(Object.entries(files).map(([k, v]) => [k, createHash('sha256').update(v).digest('hex')]));

/** The sha256 of a file, read piece by piece: a source can hold one too large to read whole. */
function fileHash(file: Buffer): string {
  const h = createHash('sha256'); const piece = Buffer.alloc(1 << 20); const fd = fs.openSync(file, 'r');
  try { for (let n; (n = fs.readSync(fd, piece, 0, piece.length, null)) > 0;) h.update(piece.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest('hex');
}
/** The sha256 of a directory: every path in it with its kind, whether a file can be run, and a file's bytes or a link's target. No link
 * is followed. Throws on anything but files, directories and links. */
export function treeHash(dir: string): string {
  const h = createHash('sha256'); if (!fs.lstatSync(dir).isDirectory()) throw new Error(`${dir} is no directory`);
  const add = (...fields: string[]) => { for (const f of fields) h.update(`${Buffer.byteLength(f, 'latin1')}:`).update(f, 'latin1'); };
  const walk = (rel: Buffer) => {
    const at = (p: Buffer) => Buffer.concat([Buffer.from(`${dir}/`), p]);
    // names as bytes: two that are no valid text must not read as one
    for (const name of (fs.readdirSync(at(rel), { encoding: 'buffer' }) as unknown as Buffer[]).sort(Buffer.compare)) {
      const p = rel.length ? Buffer.concat([rel, Buffer.from('/'), name]) : name; const s = fs.lstatSync(at(p)); const id = p.toString('latin1');
      if (s.isDirectory()) { add('d', id); walk(p); }
      else if (s.isSymbolicLink()) add('l', id, (fs.readlinkSync(at(p), { encoding: 'buffer' }) as unknown as Buffer).toString('latin1'));
      else if (s.isFile()) add(s.mode & 0o111 ? 'x' : 'f', id, fileHash(at(p)));
      else throw new Error(`${dir}: ${p.toString()} is no file, directory or link`);
    }
  };
  walk(Buffer.alloc(0)); return h.digest('hex');
}
