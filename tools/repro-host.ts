#!/usr/bin/env node
// A reproduction run whose every step has a container of its own (#388), started from the host, one container at a time:
//   node tools/repro-host.ts --image IMAGE --dir DIR [--corpus v1|v4] [--repo R] [--subjects a,b] [--cpus N] [--memory GB]
//   node tools/repro-host.ts --image IMAGE --dir DIR --corpus C --split heldout --publish (--first-run | --after EARLIER)
//   node tools/repro-host.ts --settle STOPPED --dir DIR   tries reserves for the rows whose reference failed in a held-out run (SPEC §8, #392)
//   node tools/repro-host.ts --dir DIR              goes on with a run or a step that stopped, with the settings it began with
// Only a fetch has a network. A tool sees its own copy of one repository; the fetched source, the compiler's index and every other
// tool's result are read-only to it or not there at all. DIR holds what `tools/repro.ts --parts` reads (tools/finish.ts says what), `now/` for the
// container that is running, and `out/`, the finished run. A run that was interrupted leaves its container going, and the next start
// takes it up again. Finished parts are never made again. A held-out run is only for a corpus that registers reserves so far, and ends before the
// first tool. It names the held-out run before it, so that `run.json` tells whether a tool had started in any of them: then no reserve comes in.
// `--settle` starts no tool. It writes DIR/settled.json, to be committed as corpus/settled/<corpus>.json with an entry in corpus/ERRATA.md.
// Exit: 0 done; 1 the run stopped, with the reason (start it again to go on), or finished without a repository whose reference failed; 2 usage.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { CORPUS, readRepos } from '../differential/builds.ts';
import { PART_SCHEMA, ending, hashes, takeFile, takeIndex, treeHash, validatePart, GRAPH_LIMIT, type Ended, type Ending, type Part, type Step } from '../lib/part.ts';
import { PINS_FILE, readPins } from '../lib/pins.ts';
import { remove } from '../lib/sandbox.ts';
import { SETTLED_SCHEMA, isEarlier, leftOut, readSettled, settle, settledFile, type Earlier, type Settled } from '../lib/settle.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import { CANONICAL_SUBJECTS, NOISE_SUBJECTS, TAG, workSuffix } from '../lib/subjects/names.ts';
import { RUN_SCHEMA, referenceText, scoreNames, type RunRecord } from './finish.ts';
import { LANG, RULE, excludeEnv, timeLimit, type Outcome, type Row } from './reference.ts';

const qa = path.join(import.meta.dirname, '..'); const SELF = 'tools/repro-host.ts'; const LABEL = 'graph-assay.repro-host';
const CODE = '/opt/graph-assay'; const OUT = '/results'; const FETCHED = '/fetched'; const CGR_MODULES = '/opt/subjects/cgr/gomod';
/** Seconds that each kind of container gets. The tool has a shorter limit of its own inside. The reference gets its own limit on top for each of its
 * two tries and the control repository, and scoring gets the sum of its scorers' limits. */
const SECONDS: Record<Step, number> = { fetch: 7200, reference: 1800, versions: 600, index: 1800, fixtures: 14400, score: 1800 };
/** GB on disk that a container may fill, its /tmp included. */
const DISK = 8;
/** The free disk, in bytes, at which a container is ended whatever it can be seen to hold. */
const LOW = Number(process.env.CGQA_HOST_LOW_DISK ?? 1.5e9);
/** Seconds after its time limit at which the host ends a container that has not ended itself. */
const GRACE = 60;
const PROCESSES = 2048;
/** Seconds and heap (MB) of one run of the scorer. */
const SCORE_SECONDS = 1200;
const SCORE_HEAP = 4096;
/** How long counting a running container's files may take at each look, in ms. */
const LOOK = Number(process.env.CGQA_HOST_LOOK_MS ?? 10_000);
/** How often the host looks at a running container, in ms. */
const POLL = Number(process.env.CGQA_HOST_POLL_MS ?? 2000);
class Stop extends Error {}
const HELP = 'node tools/repro-host.ts --image IMAGE --dir DIR [--corpus v1|v4] [--repo R] [--subjects a,b] [--cpus N] [--memory GB]\nnode tools/repro-host.ts --image IMAGE --dir DIR --corpus C --split heldout --publish (--first-run | --after EARLIER)   EARLIER: the directory of the held-out run before it; one without its run.json counts as a run in which a tool had started\nnode tools/repro-host.ts --settle STOPPED --dir DIR   tries reserves for the rows whose reference failed in that held-out run\nnode tools/repro-host.ts --dir DIR   goes on with a run or a step that stopped';
const usage = (why: string): never => { console.error(`repro-host: ${why}`); process.exit(2); };
const sha = (d: Buffer | string) => createHash('sha256').update(d).digest('hex');
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const json = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));
/** Written beside and renamed: a record is there whole or not at all. */
const write = (f: string, v: unknown) => { fs.writeFileSync(`${f}.tmp`, typeof v === 'string' ? v : `${JSON.stringify(v, null, 1)}\n`); fs.renameSync(`${f}.tmp`, f); };
/** Removes a directory that a container wrote, whatever is in it. What stayed would be there for the next container. */
const clear = (d: string) => { remove(d); if (fs.lstatSync(d, { throwIfNoEntry: false })) throw new Stop(`${d} cannot be removed`); };
const freeAt = (d: string) => { const s = fs.statfsSync(d); return s.bavail * s.bsize; };

/** What went wrong, out of what Docker printed: it can end with a hint. */
const said = (stderr: string) => { const lines = stderr.trim().split('\n'); return lines.find((l) => /error|no such|unable|cannot/i.test(l)) ?? lines[lines.length - 1]; };
function docker(args: string[], allow = false): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.error || (r.status !== 0 && !allow)) throw new Stop(`docker ${args[0]}: ${r.error?.message ?? (said(r.stderr) || `exit ${r.status}`)}`);
  return { status: r.status ?? 1, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

if (process.argv.includes('--help')) { console.log(HELP); process.exit(0); }
let v: Record<string, string | undefined> & { publish?: boolean; 'first-run'?: boolean };
try {
  v = parseArgs({ options: { ...Object.fromEntries(['image', 'dir', 'corpus', 'split', 'repo', 'subjects', 'cpus', 'memory', 'after', 'settle'].map((k) => [k, { type: 'string' as const }])), publish: { type: 'boolean' }, 'first-run': { type: 'boolean' } } }).values as typeof v;
} catch (e) { usage((e as Error).message); }
if (!v!.dir) usage('--dir DIR is required');
const root = path.resolve(v!.dir!); const at = (...p: string[]) => path.join(root, ...p); const NOW = at('now');
/** An empty directory of the host's, which no container has. */
const NONE = path.join(NOW, 'none');
const RUNNING = at('now.json');
// a mount is a comma-separated list, and `:` ends a path in a volume
if (/[,":\n\r]/.test(root)) usage(`--dir ${JSON.stringify(root)}: no comma, quote, colon or line break`);
const resumed = fs.existsSync(at('run.json'));
if (resumed && Object.keys(v!).some((k) => k !== 'dir')) usage(`${root} holds a run that has begun: it goes on as it began, so give --dir alone`);
if (!resumed && !v!.image && v!.settle === undefined) usage('--image IMAGE is required to begin a run');

const hostScript = sha(fs.readFileSync(path.join(qa, SELF)));
/** A file of this checkout and every other that it imports. */
function loaded(file: string, all = new Set<string>()): Set<string> {
  if (all.has(file)) return all; all.add(file);
  for (const [, f] of fs.readFileSync(path.join(qa, file), 'utf8').matchAll(/(?:from|import|import\()\s*'(\.{1,2}\/[^']+)'/g)) loaded(path.join(path.dirname(file), f), all);
  return all;
}
/** This machine, without its name. */
const machine = sha(`graph-assay\n${fs.readFileSync(process.env.CGQA_MACHINE_ID ?? '/etc/machine-id', 'utf8')}`).slice(0, 16);

const isRun = (r: any): r is RunRecord => r?.schema === RUN_SCHEMA && !!r.run && !!r.corpus;
const isHeldout = (r: RunRecord) => r.split === 'heldout' && r.publish === true;
/** The rows of a held-out run and the reserves, in the corpus file's order. */
const lines = (file: string): Row[] => readRepos(file, ['heldout', 'reserve']);
const settledRows = (file: string) => { try { return readSettled(file, lines(file)); } catch (e) { return usage((e as Error).message); } };
/** Refuses a chain of runs that leaves out one the committed record rests on. */
const covers = (record: Settled, runs: Earlier[], where: string) => { const r = leftOut(record, runs); if (r) usage(`${where}: the rows were settled after run ${r.id}, which is not among the held-out runs that it follows`); };

/** The rows of a held-out run that begins now, as the corpus file and its committed record give them. */
const rowsNow = (file: string) => (settledRows(file)?.rows ?? lines(file).filter((x) => x.split === 'heldout')).map((x) => x.name);
/** Once a tool has started in one of these runs, its rows stay (SPEC §8): what is wrong when the corpus file and its record give others now, or null. */
function moved(runs: Earlier[], now: string[], file: string): string | null {
  const r = runs.find((x) => x.toolsStarted && x.repos && x.repos.join() !== now.join()); if (!r) return null;
  return `a tool had started in run ${r.id} on ${r.repos!.join()}, and ${path.relative(qa, [settledFile(file), file].find((f) => fs.existsSync(f))!)} now gives ${now.join()}: those rows stay (SPEC §8)`;
}

/** The held-out runs up to the one in `dir`, as its run.json tells. One that does not say counts as a run in which a tool had started: nobody can tell.
 * `settled`: the runs that the committed record rests on, which stand in for a chain that is lost. */
function upTo(dir: string, corpus: string, settled: Earlier[]): Earlier[] {
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) usage(`--after ${dir}: no such directory`);
  let data: Buffer | null = null; let r: any = null; try { data = fs.readFileSync(path.join(dir, 'run.json')); r = JSON.parse(data.toString('utf8')); } catch { /* missing or damaged */ }
  if (isRun(r) && (!isHeldout(r) || r.corpus.sha256 !== corpus)) usage(`--after ${dir}: no held-out run of this corpus`);
  const is = isRun(r); const chain: Earlier[] | null = is && Array.isArray(r.earlier) && r.earlier.every(isEarlier) ? r.earlier : null;
  return [...(chain ?? settled), { id: is ? r.run.id : null, started: is ? r.started : null, sha256: data && sha(data), toolsStarted: !chain || r.toolsStarted !== false || !Array.isArray(r.repos), repos: is && Array.isArray(r.repos) ? r.repos : null }];
}

/** A step that settles the rows of a held-out run that stopped before any tool. It is made as that run made its references: by the same image and script, under the same limits. */
function beginStep(): RunRecord {
  const dir = path.resolve(v!.settle!);
  const no = (why: string): never => usage(`--settle ${dir}: ${why}`);
  for (const k of Object.keys(v!)) if (!['dir', 'settle'].includes(k)) usage(`--settle takes no --${k}: the step has the settings of the run that stopped`);
  if (fs.existsSync(root) && fs.readdirSync(root).length) usage(`${root} is not empty, and holds no run`);
  let data: Buffer; let r: any; try { data = fs.readFileSync(path.join(dir, 'run.json')); r = JSON.parse(data.toString('utf8')); } catch (e) { return no(`no run.json that can be read (${(e as Error).message})`); }
  if (!isRun(r) || !isHeldout(r)) return no('no held-out run made for publication');
  if (r.toolsStarted !== false || !Array.isArray(r.earlier) || !r.earlier.every((e) => isEarlier(e) && !e.toolsStarted)) return no('a tool had started in that run or in one before it, so its rows stay (SPEC §8): begin the run again, with --after');
  if (r.run.spec !== SPEC_VERSION || r.run.hostScript !== hostScript) return no('it was made by another version of this script: use the checkout that made it');
  const file = path.join(qa, 'corpus', path.basename(r.corpus.file)); if (!fs.existsSync(file) || sha(fs.readFileSync(file)) !== r.corpus.sha256) return no(`this checkout has another ${r.corpus.file}`);
  const before = settledRows(file); const runs: Earlier[] = [...r.earlier, { id: r.run.id, started: r.started, sha256: sha(data), toolsStarted: false, repos: r.repos }]; if (before) covers(before.record, r.earlier, dir);
  const rows = before?.rows ?? lines(file).filter((x) => x.split === 'heldout');
  const named = (its: { name: string }[]) => its.map((x) => x.name).join();
  if (!Array.isArray(r.repos) || r.repos.join() !== named(rows)) return no('its rows are not the ones that the corpus file and its record give');
  let all: { rows: Outcome[] }; try { all = json(path.join(dir, 'reference.json')); } catch { return no('its references did not all finish: let the run go on until they have'); }
  if (!Array.isArray(all?.rows) || !all.rows.every((o) => o?.outcome === 'passed' || (o?.outcome === 'failed' && !!o.reason)) || named(all.rows) !== r.repos.join()) return no('its reference.json does not hold one outcome for each row');
  const failed = all.rows.filter((o) => o.outcome === 'failed'); if (!failed.length) return no('no reference failed there, so there is nothing to settle');
  try { settle(lines(file), [...(before?.record.rounds ?? []), { failed, tried: [] }]); } catch (e) { return no(`its reference.json: ${(e as Error).message}`); }
  return { ...r, run: { ...r.run, ...fresh(), machine }, split: 'reserve', publish: false, subjects: [], repos: [], started: new Date().toISOString(), earlier: undefined, settles: { runs, rounds: before?.record.rounds ?? [], failed } };
}
/** The id of what begins now. */
const fresh = () => ({ id: `${new Date().toISOString().slice(0, 19).replace(/\D/g, '')}-${randomBytes(4).toString('hex')}` });

function begin(): RunRecord {
  if (fs.existsSync(root) && fs.readdirSync(root).length) usage(`${root} is not empty, and holds no run`);
  const name = v!.corpus ?? 'v1'; if (!['v1', 'v4'].includes(name)) usage(`--corpus: unknown ${name} (use v1 or v4)`);
  const split = v!.split ?? 'dev'; const held = split === 'heldout'; const file = name === 'v1' ? CORPUS : path.join(path.dirname(CORPUS), `${name}.txt`); const corpus = { file: path.relative(qa, file), sha256: sha(fs.readFileSync(file)) };
  if (!['dev', 'heldout'].includes(split)) usage(`--split: unknown ${split} (use dev or heldout)`);
  if (held !== !!v!.publish) usage('--split heldout and --publish go together: held-out repositories are indexed only for published tables (SPEC §9)');
  if (held && !lines(file).some((r) => r.split === 'reserve')) usage(`--split heldout: ${name} registers no reserves, and other held-out runs are not made here yet (#388)`);
  for (const k of ['repo', 'subjects']) if (held && v![k] !== undefined) usage(`--${k} is not for a held-out run: it takes every row and every tool`);
  if (held ? (v!.after !== undefined) === !!v!['first-run'] : v!.after !== undefined || v!['first-run']) usage(held ? 'a held-out run names the one before it, --after ITS DIRECTORY, or says that there is none, --first-run' : '--after and --first-run are for a held-out run');
  const settled = held ? settledRows(file) : null; const earlier = held ? (v!.after !== undefined ? upTo(path.resolve(v!.after), corpus.sha256, settled?.record.runs ?? []) : []) : undefined;
  if (settled) { if (v!['first-run']) usage(`--first-run: ${path.relative(qa, settledFile(file))} rests on earlier runs`); covers(settled.record, earlier!, `--after ${v!.after}`); }
  const subjects = v!.subjects !== undefined ? v!.subjects.split(',') : [...CANONICAL_SUBJECTS];
  if (new Set(subjects).size !== subjects.length || subjects.some((s) => !CANONICAL_SUBJECTS.includes(s))) usage(`--subjects: unknown or repeated (use ${CANONICAL_SUBJECTS.join(',')})`);
  const lacking = NOISE_SUBJECTS.filter((s) => !subjects.includes(s)); if (lacking.length) usage(`--subjects must include ${lacking.join(',')}: the tables' noise gate reads their runs`);
  // what Docker would refuse at the first container is refused here, before the run is fixed
  const number = (k: string, dflt: number, least: number, most: number) => { const n = Number(v![k] ?? dflt); if (!(n >= least && n <= most)) usage(`--${k} takes a number from ${least} to ${most} on this machine; got ${v![k] ?? dflt}`); return n; };
  const repos = (settled?.rows ?? readRepos(file, split)).filter((r: Row) => v!.repo === undefined || r.name === v!.repo).map((r: Row) => r.name); if (!repos.length) usage(`unknown ${split} repo: ${v!.repo}`);
  let tried = 0; try { tried = timeLimit(); } catch (e) { usage((e as Error).message); }
  const least = { cpus: RULE.cpus, memory: RULE.memory / 2 ** 30 }; // what the rows were registered under
  if (held && (tried !== RULE.seconds || Number(v!.cpus ?? least.cpus) !== least.cpus || Number(v!.memory ?? least.memory) !== least.memory)) usage(`a held-out run has the limits its rows were registered under: ${least.cpus} CPUs, ${least.memory} GB and ${RULE.seconds} seconds for a try of the reference`);
  const image = docker(['image', 'inspect', v!.image!, '--format', '{{.Id}}']).stdout;
  const limits = { cpus: number('cpus', 3, 0.1, os.cpus().length), memoryGB: number('memory', 6, 6, Math.floor(os.totalmem() / 2 ** 30)), diskGB: DISK, processes: PROCESSES, scorerSeconds: SCORE_SECONDS, scorerHeapMB: SCORE_HEAP, referenceTrySeconds: tried,
    // each tool's graph has two halves, and each may be made again on an empty graph
    ...Object.fromEntries(Object.entries(SECONDS).map(([k, n]) => [`${k}Seconds`, n + (k === 'score' ? subjects.length * 4 * SCORE_SECONDS : k === 'reference' ? 3 * tried : 0)])) };
  return { schema: RUN_SCHEMA, run: { ...fresh(), image, machine, hostScript, spec: SPEC_VERSION, limits },
    corpus, split, publish: held, subjects, repos, started: new Date().toISOString(), toolsStarted: !!earlier?.some((e) => e.toolsStarted), ...(earlier ? { earlier } : {}) };
}

/** The containers of this script on this machine: name and the id of the run. */
const containers = () => docker(['ps', '-a', '--filter', `label=${LABEL}`, '--format', `{{.Names}} {{.Label "${LABEL}"}}`]).stdout.split('\n').filter(Boolean).map((l) => l.split(' '));
/** Two starts on one DIR would clear each other's container away. The file of a start that was killed names no process of ours. */
function onlyStart(): void {
  const lock = at('host.pid'); const pid = fs.existsSync(lock) ? fs.readFileSync(lock, 'utf8') : '';
  if (/^\d+$/.test(pid) && Number(pid) !== process.pid && fs.existsSync(`/proc/${pid}/cmdline`) && fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('repro-host.ts')) throw new Stop(`another start (process ${pid}) is at work in ${root}`);
}

function main(): void {
  const record: RunRecord = resumed ? json(at('run.json')) : v!.settle !== undefined ? beginStep() : begin(); const { run } = record; const limit = run.limits;
  const differs = (what: string, is: string, was: string) => { if (is !== was) throw new Stop(`this run began with another ${what} (${was.slice(0, 19)}, now ${is.slice(0, 19)}): one run has one`); };
  differs('machine', machine, run.machine); differs('host script', hostScript, run.hostScript); differs('SPEC', SPEC_VERSION, run.spec);
  const corpusFile = path.join(qa, record.corpus.file); differs('corpus', sha(fs.readFileSync(corpusFile)), record.corpus.sha256);
  if (isHeldout(record)) {
    const now = rowsNow(corpusFile); const why = moved([...(record.earlier ?? []), { id: run.id, started: record.started, sha256: null, toolsStarted: record.toolsStarted!, repos: record.repos }], now, corpusFile);
    if (why || record.repos.join() !== now.join()) {
      if (why) usage(why);
      // its rows are the ones before a round of the record: they were settled after it began. Any other difference is one of this checkout, and the run is left as it is
      const rounds = settledRows(corpusFile)?.record.rounds ?? []; const over = rounds.some((_, k) => settle(lines(corpusFile), rounds.slice(0, k)).rows.map((x) => x.name).join() === record.repos.join());
      if (!over) throw new Stop(`this run has the rows ${record.repos.join()}, and this checkout gives ${now.join()}: go on with it from a checkout that has the record it began with`);
      // it goes no further, so a container that an interrupted start of it left would only be in the way of the next one
      if (resumed) { onlyStart(); for (const [name, id] of containers()) if (id === run.id) docker(['rm', '-f', name], true); }
      throw new Stop(`the rows were settled after this run began (${record.repos.join()}, now ${now.join()}): begin a new run, with --after ${root}`);
    }
  }
  // The image's own code makes the parts, and this checkout's says how each one counts: they have to be the same. The finish compares the stages' code.
  const kept = path.relative(qa, settledFile(corpusFile)); const has = fs.existsSync(settledFile(corpusFile));
  const same = [...loaded(SELF), record.corpus.file, path.relative(qa, PINS_FILE), ...(isHeldout(record) && has ? [kept] : [])];
  const inside = docker(['run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--entrypoint', 'sha256sum', run.image, ...[...same, ...(isHeldout(record) && !has ? [kept] : [])].map((f) => `${CODE}/${f}`)], true);
  if (inside.status > 1) throw new Stop(`the image ${run.image.slice(0, 19)} cannot be started: ${said(inside.stderr)}`);
  for (const f of same) if (!inside.stdout.split('\n').includes(`${sha(fs.readFileSync(path.join(qa, f)))}  ${CODE}/${f}`)) throw new Stop(`the image does not hold this ${f}: build it from this checkout`);
  if (isHeldout(record) && !has && inside.stdout.includes(`  ${CODE}/${kept}`)) throw new Stop(`the image holds a ${kept}, and this checkout has none: build it from this checkout`);
  const here = containers();
  const others = here.filter(([, id]) => id !== run.id);
  if (others.length) throw new Stop(`a container of another run is on this machine (${others[0][0]}): one index at a time (SPEC §7)`);
  if (!resumed) { for (const d of ['parts', 'fetched']) fs.mkdirSync(at(d), { recursive: true }); write(at('run.json'), record); }
  onlyStart(); write(at('host.pid'), String(process.pid)); process.on('exit', () => fs.rmSync(at('host.pid'), { force: true }));
  // a finish that an interrupted start left: it is made again, and must not go on writing to `out/`
  for (const [name] of here) if (name.startsWith(`graph-assay-${run.id}-finish-`)) docker(['rm', '-f', name], true);
  const corpusName = path.basename(record.corpus.file, '.txt'); const heldout = record.split !== 'dev'; const known: Row[] = heldout ? lines(corpusFile) : readRepos(corpusFile, record.split); const rows = record.repos.map((n) => known.find((r) => r.name === n)!);

  /** One piece of work. `mounts`: host path -> path inside, read-only. `take`: what the host takes once the container is gone. */
  interface Job { step: Step; repo?: { name: string; sha: string }; subject?: string; reference?: string; inputs: Record<string, string>; command: string[]; env?: Record<string, string>; mounts?: [string, string][];
    network?: boolean; into?: string; prepare?: (dir: string) => void; take: (dir: string, e: Ended) => Ending & { files: Record<string, Buffer>; trees?: Record<string, string> } }
  const keyOf = (p: { step: string; repo?: { name: string }; subject?: string }) => [p.step, p.repo?.name, p.subject].filter(Boolean).join(' ');
  const parts = new Map<string, { dir: string; part: Part }[]>();
  for (const d of fs.readdirSync(at('parts')).sort()) {
    if (d.endsWith('.tmp')) { fs.rmSync(at('parts', d), { recursive: true }); continue; }
    const part = json(at('parts', d, 'part.json')); const bad = validatePart(part); if (bad.length) throw new Stop(`parts/${d}: ${bad.join('; ')}`);
    parts.set(keyOf(part), [...(parts.get(keyOf(part)) ?? []), { dir: d, part }]);
  }
  const finished = (key: string) => parts.get(key)?.find((p) => p.part.outcome !== 'stopped');
  /** The bytes under a directory, or null when they cannot be counted in `ms`. A directory that its writer locked is opened first, while nothing can
   * write there: `still` sees to that. */
  function sizeOf(d: string, still: (look: () => void) => void, ms?: number): number | null {
    const du = () => spawnSync('du', ['-sk', '--', d], { encoding: 'utf8', maxBuffer: 1 << 28, timeout: ms, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
    let r = du(); if (/Permission denied/.test(r.stderr ?? '')) still(() => { spawnSync('find', [d, '-type', 'd', '!', '-perm', '-700', '-execdir', 'chmod', 'u+rwx', '--', '{}', ';'], { stdio: 'ignore', timeout: ms, env: { PATH: '/usr/bin:/bin' } }); r = du(); });
    const n = Number.parseInt(r.stdout ?? '', 10); if (Number.isFinite(n)) return n * 1024;
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return null;
    throw new Stop(`the size of ${d} cannot be read (${r.error?.message ?? r.stderr.trim().slice(0, 200)})`);
  }

  /** Starts a job's container, or finds the one that an interrupted run left, and waits until it is gone. */
  function contain(job: Job, key: string, attempt: number, dir: string): { ended: Ended; id: string; seconds: number } {
    const seconds = limit[`${job.step}Seconds`];
    const name = `graph-assay-${run.id}-${sha(key).slice(0, 12)}-${attempt}`; const old = fs.existsSync(RUNNING) ? json(RUNNING) : null;
    // only a container that is not there has no state: anything else is Docker's trouble, and the container stays for the next start
    const state = () => { const r = docker(['inspect', name, '--format', '{{.Id}} {{json .State}}'], true); if (r.status !== 0) { if (/no such (object|container)/i.test(r.stderr)) return null; throw new Stop(`docker inspect: ${said(r.stderr)}`); } const i = r.stdout.indexOf(' '); return { id: r.stdout.slice(0, i), ...JSON.parse(r.stdout.slice(i + 1)) }; };
    // one that was never made did not begin, so it is no attempt
    if (old?.name !== name || (!old.made && !state())) {
      if (freeAt(root) < (limit.diskGB + 2) * 1e9) throw new Stop(`less than ${limit.diskGB + 2} GB free at ${root}`);
      const memory = Number(/^MemAvailable:\s+(\d+)/m.exec(fs.readFileSync(process.env.CGQA_MEMINFO ?? '/proc/meminfo', 'utf8'))?.[1]) * 1024;
      if (memory < limit.memoryGB * 2 ** 30) throw new Stop(`less than ${limit.memoryGB} GB of memory available`);
      clear(NOW); clear(dir); for (const d of [dir, NONE, path.join(NOW, 'tmp/home'), path.join(NOW, 'tmp/cache')]) fs.mkdirSync(d, { recursive: true });
      job.prepare?.(dir);
      write(RUNNING, { name });
      // The first process is ours, and no signal from the container ends it: above 127 it would read as ended from outside (lib/part.ts).
      // Every process has the highest memory score from the start, and none can lower it, so that raising ours changes nothing.
      // It keeps the time too, so that no host has to be looking: 124 is its word for it.
      docker(['create', '--name', name, '--label', `${LABEL}=${run.id}`, '--user', `${process.getuid!()}:${process.getgid!()}`, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--security-opt', 'seccomp=unconfined',
        '--cpus', String(limit.cpus), '--memory', `${limit.memoryGB}g`, '--memory-swap', `${limit.memoryGB}g`, '--pids-limit', String(limit.processes), '--oom-score-adj', '1000', '--network', job.network ? 'bridge' : 'none',
        '-v', `${dir}:${OUT}`, '-v', `${path.join(NOW, 'tmp')}:/tmp`, ...(job.mounts ?? []).flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]),
        ...Object.entries({ ORACLE_REFERENCE_TIMEOUT_S: String(limit.referenceTrySeconds), ...job.env }).flatMap(([k, x]) => ['-e', `${k}=${x}`]),
        '--entrypoint', 'bash', run.image, '-c', `ulimit -c 0; timeout -k 30 ${seconds} "$@"; s=$?; [ $s -lt 128 ] || s=1; exit $s`, 'host', ...job.command]);
      write(RUNNING, { name, made: true }); docker(['start', name]);
    }
    const why = { time: false, size: false }; let s = state();
    // made, and the host was interrupted before it started it
    if (s?.Status === 'created') { docker(['start', name]); s = state(); }
    const began = s ? Date.parse(s.StartedAt) : 0;
    const most = limit.diskGB * 1e9;
    const low = () => (freeAt(root) < LOW ? `less than ${LOW / 1e9} GB free on this machine's disk` : '');
    // its clock ran on while it stood still, for as long as no host was there
    const stood = s?.Status === 'paused'; let unclear = stood ? 'a start that was killed left it paused' : '';
    // its directory is in `now/`, but for a fetch
    const size = (still: (look: () => void) => void, ms?: number) => (sizeOf(NOW, still, ms) ?? 0) + (job.into ? sizeOf(job.into, still, ms) ?? 0 : 0);
    const paused = (f: () => void) => { if (docker(['pause', name], true).status !== 0 && state()?.Running) return; try { f(); } finally { docker(['unpause', name], true); } };
    // A tool misses by a limit only when that limit is known to have been passed: a wrong guess would be a wrong score. The rest stops the run.
    while (s && s.Status !== 'exited' && s.Status !== 'dead') {
      if (s.Status === 'paused' && !unclear) docker(['unpause', name], true); // the last look could not
      if (!why.time && !why.size && !unclear) {
        // the free disk first: a tool can make its files slow to count, and another program may have filled the disk
        unclear = low();
        // a tool can freeze the first process's clock, so this one runs behind it
        if (!unclear) { if (Date.now() - began > (seconds + GRACE) * 1000) why.time = true; else if (size(paused, LOOK) > most) why.size = true; }
      }
      if (why.time || why.size || unclear) docker(['kill', name], true); // again at each look, until it has ended
      pause(POLL); s = state();
    }
    // It may have filled the disk between two looks: its files are still there, and there is time to count them all. When it ended is no evidence: after a power cut, that is when Docker came back.
    if (s && !stood) { if (s.ExitCode === 124) why.time = true; if (size((f) => f()) > most) why.size = true; unclear = why.size ? '' : unclear || low(); }
    // Nothing of it is used, and it may be what fills the disk, so it goes before anything is recorded. The container goes first: without it, a start that comes after an interruption here judges nothing.
    if (s && (why.size || unclear)) { docker(['rm', '-f', name]); clear(NOW); clear(dir); for (const d of [dir, NONE]) fs.mkdirSync(d, { recursive: true }); }
    if (!s) return { ended: { exit: null, memory: false, ...why }, id: 'none', seconds: 0 };
    return { ended: { exit: s.ExitCode, memory: s.OOMKilled, ...why, ...(unclear ? { unclear } : {}) }, id: s.Id ?? s.id, seconds: Math.max(0, Date.parse(s.FinishedAt) - began) / 1000 };
  }

  /** Does a piece of work, unless a finished part has it already. */
  function make(job: Job): { dir: string; part: Part } {
    const key = keyOf(job); const have = finished(key); if (have) return have;
    const attempt = (parts.get(key)?.length ?? 0) + 1; const dir = job.into ?? path.join(NOW, 'out'); const name = `${key.replaceAll(' ', '--')}--${attempt}`;
    const { ended, id, seconds } = contain(job, key, attempt, dir);
    const stopped = (why: string) => ({ outcome: 'stopped' as const, reason: why.replace(/[^\x20-\x7e]+/g, ' ').slice(0, 200), files: {} });
    const container = `graph-assay-${run.id}-${sha(key).slice(0, 12)}-${attempt}`;
    // The container has ended, so nothing can write to its directory any more. One that ended well and left something out gave nothing.
    let got: ReturnType<Job['take']>;
    // without a container its directory may be gone too
    try { got = ended.exit === null ? stopped('the container did not start, or an interrupted start had removed it') : job.take(dir, ended); } catch (e) {
      const why = (e as Error).message.replaceAll(`${dir}/`, ''); if (job.step === 'index') throw new Stop(`${key}: ${why}`);
      got = stopped(why);
    }
    const record = (): Part => ({ schema: PART_SCHEMA, run, step: job.step, attempt, ...(job.subject ? { subject: job.subject } : {}), ...(job.repo ? { repo: { name: job.repo.name, sha: job.repo.sha } } : {}), ...(job.reference ? { reference: job.reference } : {}),
      inputs: job.inputs, container: { ...ended, id, seconds }, outcome: got.outcome, ...(got.reason ? { reason: got.reason } : {}), files: hashes(got.files), ...(got.trees ? { trees: got.trees } : {}) });
    let part = record(); let bad = validatePart(part); if (bad.length && job.step !== 'index') { got = stopped(`left what cannot be recorded (${bad.join('; ')})`); part = record(); bad = validatePart(part); }
    if (bad.length) throw new Stop(`${key}: its record is not valid (${bad.join('; ')})`);
    const tmp = at('parts', `${name}.tmp`); fs.mkdirSync(path.join(tmp, 'files'), { recursive: true });
    for (const [f, d] of Object.entries(got.files)) fs.writeFileSync(path.join(tmp, 'files', f), d);
    write(path.join(tmp, 'part.json'), part); fs.renameSync(tmp, at('parts', name));
    const it = { dir: name, part }; parts.set(key, [...(parts.get(key) ?? []), it]);
    const log = got.outcome === 'stopped' && ended.exit !== null && !ended.size && !ended.unclear ? docker(['logs', '--tail', '15', container], true) : null;
    docker(['rm', '-f', container], true); fs.rmSync(RUNNING, { force: true }); clear(NOW);
    console.log(`repro-host: ${key}: ${got.outcome}${got.reason ? ` (${got.reason})` : ''}, ${Math.round(seconds)} s`);
    if (got.outcome === 'stopped') { if (job.into) clear(job.into); throw new Stop(`${key}: ${got.reason}${log ? `\n${`${log.stdout}\n${log.stderr}`.trim()}` : ''}`); }
    return it;
  }
  // a finished part whose container the host had no time to remove
  if (fs.existsSync(RUNNING)) {
    const { name } = json(RUNNING);
    for (const [key, its] of parts) if (its.some((p) => name === `graph-assay-${run.id}-${sha(key).slice(0, 12)}-${p.part.attempt}`)) { docker(['rm', '-f', name], true); fs.rmSync(RUNNING); clear(NOW); break; }
  }

  /** Files that a stage must have left. Without one of them the container did not do its work, whatever it says. */
  const take = (dir: string, names: Record<string, string>): Record<string, Buffer> => Object.fromEntries(Object.entries(names).map(([as, rel]) => {
    // no tool ran there, but a link in the way would still be followed: each directory on the way has to be one
    const p = path.join(dir, path.dirname(rel)); if (fs.realpathSync(p) !== path.join(fs.realpathSync(dir), path.dirname(rel))) throw new Stop(`${rel}: a link in its path`);
    const f = takeFile(p, path.basename(rel), GRAPH_LIMIT); if ('problem' in f) throw new Stop(f.problem); return [as, f.data];
  }));
  const stage = (step: Exclude<Step, 'index'>, dir: string, e: Ended, names: () => Record<string, string>) => { const end = ending(step, e); return { ...end, files: end.outcome === 'done' ? take(dir, names()) : {} }; };
  const repro = (name: Step, ...more: string[]) => ['node', 'tools/repro.ts', '--stage', name, '--corpus', corpusName, '--out', OUT, ...more];
  /** A row of another split than the stages' default. */
  const splitOf = (r: { split?: string }) => (r.split && r.split !== 'dev' ? ['--split', r.split] : []);
  const pass = (n: number, of: number, what: string) => console.log(`repro-host: ${what} (${n} of ${of})`);

  // 1. What needs a network, one repository at a time. No tool and no indexer runs there.
  const fetches = new Map<string, Part>();
  const fetchOne = (repo: { name: string; sha: string; split?: string }) => {
    const into = at('fetched', repo.name);
    const trees: Record<string, string> = repo.name === 'pycg' ? { pycg: 'pycg' } : { source: `repos/${repo.name}`, 'modules-reference': 'modules/reference', 'modules-cgr': 'modules/cgr' };
    fetches.set(repo.name, make({ step: 'fetch', repo, inputs: {}, network: true, into, command: repro('fetch', '--repo', repo.name, ...splitOf(repo)), take: (dir, e) => {
      const r = stage('fetch', dir, e, () => ({ 'manifest.json': 'manifest.json' })); if (r.outcome !== 'done') return r;
      const gone = 'gone' in JSON.parse(r.files['manifest.json'].toString('utf8')); // then only the empty directory for its modules is there
      return { ...r, trees: Object.fromEntries(Object.entries(trees).filter(([k, d]) => (k !== 'source' || !gone) && (k !== 'modules-cgr' || fs.existsSync(path.join(dir, d)))).map(([k, d]) => [k, treeHash(path.join(dir, d))])) };
    } }).part);
  };
  const source = (r: Row) => at('fetched', r.name, 'repos', r.name);

  // 2. The compiler reference on every repository, before any tool.
  const outcomes: Outcome[] = []; const index = new Map<string, string>(); const references = new Map<string, { dir: string; part: Part }>();
  const referTo = (r: Row): Outcome => {
    const { gone } = json(at('parts', finished(`fetch ${r.name}`)!.dir, 'files/manifest.json')); if (gone) return { name: r.name, sha: r.sha, language: r.language, exclude: r.exclude, attempts: [], outcome: 'failed', reason: gone.reason };
    const trees = fetches.get(r.name)!.trees!;
    const p = make({ step: 'reference', repo: r, inputs: { source: trees.source, 'modules-reference': trees['modules-reference'] }, mounts: [[at('fetched', r.name), FETCHED]], command: repro('reference', '--repo', r.name, '--fetched', FETCHED, ...splitOf(r)),
      take: (dir, e) => stage('reference', dir, e, () => ({ 'manifest.json': 'manifest.json', 'reference.json': 'reference.json', ...Object.fromEntries(fs.readdirSync(path.join(dir, 'scip')).filter((f) => f.endsWith('.scip')).map((f) => [f, `scip/${f}`])) })) });
    references.set(r.name, p);
    index.set(r.name, Object.keys(p.part.files).find((f) => f.startsWith(`${r.name}-${r.sha.slice(0, 12)}-`) && f.endsWith('.scip')) ?? '');
    return json(at('parts', p.dir, 'files/reference.json')).rows[0];
  };
  /** The step that settles rows: the rule names the reserve to try, until every row has one that passed or a language has none left. */
  const settleRows = (): void => {
    const { runs, rounds, failed } = record.settles!; const tried: Outcome[] = []; const file = at('settled.json'); const { cpus, memoryGB, referenceTrySeconds } = limit;
    const round = { run: runs[runs.length - 1].sha256!, image: run.image, limits: { cpus, memoryGB, referenceTrySeconds }, failed, tried };
    for (;;) {
      const { next, ranOut, replaced } = settle(known, [...rounds, round]);
      if (next) { console.log(`repro-host: try the reserve ${next.name}`); fetchOne(next); const o = referTo(next); tried.push(o); console.log(`repro-host: ${next.name}: ${o.outcome}${o.reason ? ` (${o.reason})` : ''}`); continue; }
      const done: Settled = { schema: SETTLED_SCHEMA, corpus: record.corpus, runs, rounds: [...rounds, round], ...(ranOut ? { ranOut } : {}) }; write(file, done);
      if (ranOut) throw new Stop(`no ${ranOut} reserve is left: nothing of this corpus version can be published (SPEC §8). The record says so — ${file}`);
      for (const r of replaced.filter((x) => failed.some((o) => o.name === x.row))) console.log(`repro-host: ${r.by} takes the place of ${r.row}`);
      console.log(`repro-host: settled — commit ${file} as ${path.relative(qa, settledFile(corpusFile))}, with an entry in corpus/ERRATA.md`); return;
    }
  };
  if (record.settles) { settleRows(); return; }
  for (const [i, repo] of [...rows, { name: 'pycg', sha: readPins().PYCG_COMMIT }].entries()) { pass(i + 1, rows.length + 1, `fetch ${repo.name}`); fetchOne(repo); }
  for (const [i, r] of rows.entries()) { pass(i + 1, rows.length, `reference ${r.name}`); outcomes.push(referTo(r)); }
  const reference = referenceText(run.spec, record.corpus, record.split, outcomes); write(at('reference.json'), reference); const referenceSha = sha(reference);
  const passed = rows.filter((_, i) => outcomes[i].outcome === 'passed');
  if (heldout) {
    const lost = outcomes.filter((o) => o.outcome !== 'passed').map((o) => `${o.name} (${o.reason})`).join('; ');
    if (lost) throw new Stop(`the reference failed on ${lost}: a held-out table needs every row, so no tool was started (SPEC §8). Rule out first that the image is at fault. Then ${record.toolsStarted ? `begin the run again, with --after ${root}: a tool had started in an earlier run, so the rows stay` : `settle the rows: node ${SELF} --settle ${root} --dir A NEW DIRECTORY`}`);
    throw new Stop('every reference passed, and no tool starts on a held-out repository here yet (#388)');
  }
  if (!passed.length) throw new Stop('the reference failed on every repository: no row is left');
  if (record.subjects.includes('code-graph-rag')) for (const r of passed) {
    const lost = (json(at('parts', finished(`fetch ${r.name}`)!.dir, 'files/manifest.json')).goModuleDownloadFailures ?? []).filter((m: any) => m.needed);
    if (lost.length) throw new Stop(`${r.name}: code-graph-rag needs Go modules that nobody can have (${lost.map((m: any) => m.module).join(', ')}), so no tool was started`);
  }

  // From here on a tool has started. It is written first, and outside every directory that a tool can write.
  if (!record.toolsStarted) { record.toolsStarted = true; write(at('run.json'), record); }
  // 3. The tools: first their versions, then every tool on every repository, one at a time.
  for (const s of record.subjects) make({ step: 'versions', subject: s, inputs: {}, command: repro('versions', '--subjects', s), take: (dir, e) => stage('versions', dir, e, () => ({ 'manifest.json': 'manifest.json' })) });
  const common = { ORACLE_WORK: `${OUT}/work`, ORACLE_SHOW: '0', CODEGRAPH_KERNEL: '0' };
  /** The paths a run in one container has: the source under /results, where a tool and the scorer have always read it. */
  const sourceAt = (r: Row): [string, string] => [source(r), `${OUT}/repos/${r.name}`];
  /** A mount's place is made here, or docker makes it as root. A list of excluded paths too long for a variable is a file, and one only. */
  const place = (r: Row) => (dir: string) => { for (const d of [`repos/${r.name}`, 'work', 'scip']) fs.mkdirSync(path.join(dir, d), { recursive: true }); };
  const excluded = (r: Row): { env: Record<string, string>; mounts: [string, string][] } => {
    const env = excludeEnv(root, r); const f = env.ORACLE_EXCLUDE_FILE; return f ? { env: { ...env, ORACLE_EXCLUDE_FILE: '/exclude.txt' }, mounts: [[f, '/exclude.txt']] } : { env, mounts: [] };
  };
  let n = 0;
  for (const r of passed) for (const s of record.subjects) {
    pass(++n, passed.length * record.subjects.length, `index ${r.name} with ${s}`); const trees = fetches.get(r.name)!.trees!; const x = excluded(r); const modules = s === 'code-graph-rag' && trees['modules-cgr'];
    make({ step: 'index', repo: r, subject: s, reference: referenceSha, inputs: { source: trees.source, ...(modules ? { 'modules-cgr': trees['modules-cgr'] } : {}) }, prepare: place(r),
      mounts: [sourceAt(r), ...x.mounts, ...(modules ? [[at('fetched', r.name, 'modules/cgr'), CGR_MODULES] as [string, string]] : [])],
      env: { ...common, ...x.env, ORACLE_STEP: 'index', GRAPH_ASSAY_ONE_CONTAINER: '1', CGQA_SUBJECT: s, ORACLE_SCIP_CACHE: `${OUT}/scip` }, command: ['bash', 'oracle/run.sh', r.name, `${OUT}/repos/${r.name}`, LANG[r.language]],
      take: (dir, e) => {
        // the tool could have put a link or a file where its work directory was: then an empty directory of the host's, which no container had
        const w = path.join(dir, 'work', `w-${r.name}${workSuffix(s)}`); let real = ''; try { real = fs.realpathSync(w); } catch { /* not there */ }
        return takeIndex(real === path.join(fs.realpathSync(dir), 'work', path.basename(w)) ? w : NONE, e, r.sha);
      } });
  }

  // 4. The fixture suites, one container for each tool. It hands over JSON only.
  const pycg = fetches.get('pycg')!.trees!.pycg;
  for (const s of record.subjects) { const t = TAG[s as keyof typeof TAG]; make({ step: 'fixtures', subject: s, inputs: { pycg }, mounts: [[at('fetched/pycg'), FETCHED]], command: repro('fixtures', '--subjects', s, '--fetched', FETCHED),
    take: (dir, e) => stage('fixtures', dir, e, () => ({ 'manifest.json': 'manifest.json', [`replay-${t}.json`]: `t1/replay-${t}.json`, [`pycg-${t}.json`]: `t1/pycg-${t}.json`, [`meta-${t}.json`]: `t3/meta-${t}.json` })) }); }

  // 5. Scoring, one container for each repository. No tool runs there, and each graph has processes of its own.
  for (const [i, r] of passed.entries()) {
    pass(i + 1, passed.length, `score ${r.name}`); const x = excluded(r); const scip = references.get(r.name)!; const file = index.get(r.name)!; const graphs = record.subjects.map((s) => ({ s, ...finished(`index ${r.name} ${s}`)!, names: scoreNames(s), work: `work/w-${r.name}${workSuffix(s)}` }));
    make({ step: 'score', repo: r, reference: referenceSha, inputs: { source: fetches.get(r.name)!.trees!.source, index: scip.part.files[file], ...Object.fromEntries(graphs.filter((g) => g.part.outcome === 'done').map((g) => [g.names.graph, g.part.files['snapshot.json']])) },
      prepare: (dir) => {
        place(r)(dir); fs.copyFileSync(at('parts', scip.dir, 'files', file), path.join(dir, 'scip', file));
        for (const g of graphs) {
          const w = path.join(dir, g.work); fs.mkdirSync(w);
          if (g.part.outcome === 'done') for (const f of ['snapshot.json', 'indexed-commit']) fs.copyFileSync(at('parts', g.dir, 'files', f), path.join(w, f));
          else { fs.writeFileSync(path.join(w, 'snapshot.json'), '{}'); fs.writeFileSync(path.join(w, 'indexed-commit'), `${r.sha}\n`); fs.writeFileSync(path.join(w, 'subject-failed'), `${g.part.reason}\n`); }
        }
      },
      mounts: [sourceAt(r), ...x.mounts], env: { ...common, ...x.env, ORACLE_STEP: 'score', ORACLE_SCIP_CACHE: `${OUT}/scip`, ORACLE_SCORE_SECONDS: String(limit.scorerSeconds), ORACLE_SCORE_HEAP: String(limit.scorerHeapMB) },
      command: ['bash', '-c', 'n=$1 d=$2 l=$3; shift 3; for s in "$@"; do CGQA_SUBJECT=$s bash oracle/run.sh "$n" "$d" "$l" || exit $?; done', 'score', r.name, `${OUT}/repos/${r.name}`, LANG[r.language], ...record.subjects],
      take: (dir, e) => stage('score', dir, e, () => ({ 'masked.txt': `${graphs[0].work}/masked.txt`, ...Object.fromEntries(graphs.flatMap((g) => [[g.names.out, `${g.work}/out.json`], [g.names.miss, `${g.work}/out-missing.json`],
        ...(fs.existsSync(path.join(dir, g.work, 'missing-failed.txt')) ? [[g.names.log, `${g.work}/missing-failed.txt`]] : [])])) })) });
  }

  // 6. The finish reads the parts and makes the tables. It is no part itself: its output names every part.
  const out = at('out'); clear(out); clear(NOW); for (const d of [out, path.join(NOW, 'tmp/home'), path.join(NOW, 'tmp/cache')]) fs.mkdirSync(d, { recursive: true });
  const finish = spawnSync('docker', ['run', '--rm', '--name', `graph-assay-${run.id}-finish-${randomBytes(3).toString('hex')}`, '--label', `${LABEL}=${run.id}`, '--user', `${process.getuid!()}:${process.getgid!()}`, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--security-opt', 'seccomp=unconfined',
    '--cpus', String(limit.cpus), '--memory', `${limit.memoryGB}g`, '--memory-swap', `${limit.memoryGB}g`, '--pids-limit', String(limit.processes), '--network', 'none', '-v', `${out}:${OUT}`, '-v', `${path.join(NOW, 'tmp')}:/tmp`,
    ...['run.json', 'parts', 'fetched'].flatMap((f) => ['-v', `${at(f)}:/run-parts/${f}:ro`]), '-e', `ORACLE_REFERENCE_TIMEOUT_S=${limit.referenceTrySeconds}`, run.image,
    '--parts', '/run-parts', '--corpus', corpusName, '--split', record.split, '--subjects', record.subjects.join(','), ...(record.repos.length === 1 ? ['--repo', record.repos[0]] : []), '--out', OUT], { stdio: 'inherit' });
  clear(NOW);
  // as after an ordinary run: the tables are there, without the rows whose reference failed, and another start would change nothing
  const failed = [...outcomes.filter((o) => o.outcome !== 'passed').map((o) => o.name), ...passed.filter((r) => finished(`score ${r.name}`)!.part.outcome === 'reference failed').map((r) => r.name)];
  if (failed.length && finish.status === 1 && json(path.join(out, 'manifest.json')).status === 'incomplete') { console.error(`repro-host: finished without ${failed.join(', ')}, where the reference failed — ${out}`); process.exitCode = 1; return; }
  if (finish.status !== 0) throw new Stop(`the finish ended with ${finish.status ?? finish.signal}: see ${out}/manifest.json`);
  console.log(`repro-host: complete — ${out}`);
}
try { main(); } catch (e) { if (!(e instanceof Stop)) throw e; console.error(`repro-host: stopped: ${e.message}`); process.exitCode = 1; }
