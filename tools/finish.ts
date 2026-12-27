// The finish of a run whose parts were made in containers of their own (#388): `tools/repro.ts --parts DIR` takes its results from here
// instead of making them, and cuts the tables as for any run. This checks that the parts are one whole run, made from what the fetch
// left, and lays their files out as a run in one container leaves them. It starts nothing.
//
// DIR, written by the host alone:
//   run.json                    the run (RunRecord), fixed when it starts
//   parts/<any>/part.json       the record of one container (lib/part.ts), one directory for each attempt
//   parts/<any>/files/<name>    what was taken from it
//   fetched/<repository>/       what the fetch of that repository left (`--stage fetch`); fetched/pycg
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { takeFile, treeHash, validatePart, GRAPH_LIMIT, type Part } from '../lib/part.ts';
import { SNAPSHOT_SCHEMA, writeSnapshot } from '../lib/snapshot.ts';
import { TAG, workSuffix } from '../lib/subjects/names.ts';
import { graphSha256 } from '../oracle/graph-digest.ts';
import type { Outcome, Row } from './reference.ts';

export const RUN_SCHEMA = 'graph-assay/run@1';
export interface RunRecord { schema: typeof RUN_SCHEMA; run: Part['run']; corpus: { file: string; sha256: string }; split: string; publish: boolean; subjects: string[]; repos: string[]; started: string }
/** What the finishing run was asked for and is itself: the parts have to match it. `files`: the hashes of its own code. */
export interface Want { spec: string; corpus: { file: string; sha256: string }; split: string; publish: boolean; subjects: string[]; rows: Row[]; pycg: string; files: Record<string, string> }
export interface Finished {
  run: RunRecord; outcomes: Outcome[]; measured: Row[];
  /** Rows without a result although their reference passed: the scorer failed on an empty graph too (SPEC §8). */
  unscored: { repo: string; reason: string }[];
  versions: Record<string, any>; masked: Record<string, string[]>; goModuleDownloadFailures: any[];
  parts: { dir: string; sha256: string; step: string; attempt: number; subject?: string; repo?: string; outcome: string; reason?: string }[];
  layOut: (out: string) => void;
}
/** Everything wrong with the parts of a run, in one message. */
export class Unfinished extends Error {
  readonly problems: string[];
  constructor(dir: string, problems: string[]) { super(`${dir}: these parts are no finished run:\n  ${problems.join('\n  ')}`); this.problems = problems; }
}

/** The file that names every row's reference, made from the rows' own files, in the corpus's order. The host writes it before a tool starts. */
export const referenceText = (spec: string, corpus: Want['corpus'], split: string, rows: Outcome[]) => `${JSON.stringify({ schema: 'graph-assay/reference@1', spec, corpus, split, rows }, null, 1)}\n`;

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const stable = (v: any): string => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x)) ?? 'none';
const short = (v: unknown) => { const s = typeof v === 'string' ? v : stable(v); return s.length > 80 ? `${s.slice(0, 80)}…` : s; };
/** The work that a part is, as messages name it. */
const work = (step: string, repo?: string, subject?: string) => [step, repo, subject].filter(Boolean).join(' ');
/** The inputs and files of a scoring part, which has them for every tool. */
export const scoreNames = (subject: string) => { const t = TAG[subject as keyof typeof TAG]; return { graph: `graph-${t}`, out: `out-${t}.json`, miss: `out-missing-${t}.json`, log: `missing-failed-${t}.txt` }; };

/** `read` gives a file the record names, checked against its hash each time: a run's graphs together are too large to keep. */
interface Loaded { part: Part; dir: string; read: (name: string) => Buffer }

/** Reads and checks a run's parts. Throws `Unfinished` with every problem found. */
export function finishRun(root: string, want: Want): Finished {
  const problems: string[] = []; const bad = (what: string) => { problems.push(what); };
  const stop = () => { if (problems.length) throw new Unfinished(root, problems); };
  const json = (data: Buffer, what: string): any => { try { return JSON.parse(data.toString('utf8')); } catch (e) { bad(`${what} is not JSON (${(e as Error).message})`); return null; } };
  const differs = (who: string, what: string, is: unknown, should: unknown) => { if (stable(is) === stable(should)) return false; bad(`${who}: ${what} is ${short(is ?? 'none')}, not ${short(should ?? 'none')}`); return true; };

  // The run itself: what was asked for when it started, and what this finish is asked for.
  let record: RunRecord; try { record = JSON.parse(fs.readFileSync(path.join(root, 'run.json'), 'utf8')); } catch (e) { throw new Unfinished(root, [`run.json: ${(e as Error).message}`]); }
  if (record?.schema !== RUN_SCHEMA || !record.run) throw new Unfinished(root, [`run.json: schema is ${short(record?.schema ?? 'none')}, not ${RUN_SCHEMA}`]);
  for (const [what, is, should] of [['spec', record.run.spec, want.spec], ['corpus', record.corpus, want.corpus], ['split', record.split, want.split], ['publish', record.publish, want.publish],
    ['subjects', record.subjects, want.subjects], ['repos', record.repos, want.rows.map((r) => r.name)]] as const) differs('run.json', what, is, should);
  stop();

  // Every part: a valid record of this run, whose files are the ones it names.
  const all: Loaded[] = []; const done = new Map<string, Loaded>(); const listed: Finished['parts'] = [];
  for (const dir of fs.readdirSync(path.join(root, 'parts')).sort()) {
    let text: Buffer; let part: Part;
    try { text = fs.readFileSync(path.join(root, 'parts', dir, 'part.json')); part = JSON.parse(text.toString('utf8')); } catch (e) { bad(`${dir}: no readable part.json (${(e as Error).message})`); continue; }
    const wrong = validatePart(part); if (wrong.length) { bad(`${dir}: ${wrong.join('; ')}`); continue; }
    if (Object.keys({ ...record.run, ...part.run }).filter((k) => differs(dir, `run.${k}`, (part.run as any)[k], (record.run as any)[k])).length) continue;
    const read = (name: string) => {
      const f = takeFile(path.join(root, 'parts', dir, 'files'), name, GRAPH_LIMIT); if ('problem' in f) throw new Error(`${dir}: ${f.problem}`);
      if (sha(f.data) !== part.files[name]) throw new Error(`${dir}: ${name} is not the file its record names`); return f.data;
    };
    for (const name of Object.keys(part.files)) try { read(name); } catch (e) { bad((e as Error).message); }
    const it = { part, dir, read }; all.push(it);
    listed.push({ dir, sha256: sha(text), step: part.step, attempt: part.attempt, ...(part.subject ? { subject: part.subject } : {}), ...(part.repo ? { repo: part.repo.name } : {}), outcome: part.outcome, ...(part.reason ? { reason: part.reason } : {}) });
    if (part.outcome === 'stopped') continue; // an attempt that gave nothing
    const k = work(part.step, part.repo?.name, part.subject); const other = done.get(k);
    if (other) bad(`two finished parts for ${k}: ${other.dir} and ${dir}`); else done.set(k, it);
  }
  stop();

  // Every piece of work once, and nothing else.
  const used = new Set<string>();
  const get = (step: string, repo?: { name: string; sha: string }, subject?: string): Loaded | null => {
    const k = work(step, repo?.name, subject); used.add(k); const p = done.get(k); if (!p) { bad(`no finished part for ${k}`); return null; }
    if (repo) differs(p.dir, 'commit', p.part.repo!.sha, repo.sha); return p;
  };
  const inputs = (p: Loaded | null, should: Record<string, string | undefined>) => { if (p) for (const k of Object.keys({ ...should, ...p.part.inputs }).sort()) differs(p.dir, `input ${k}`, p.part.inputs[k], should[k]); };
  const file = (p: Loaded | null, name: string): Buffer | null => { if (!p) return null; if (!Object.hasOwn(p.part.files, name)) { bad(`${p.dir}: its record names no ${name}`); return null; } return p.read(name); };
  /** The manifest that tools/repro.ts wrote in a stage: finished, by this very code. */
  const manifest = (p: Loaded | null, stage: string): any => {
    const f = file(p, 'manifest.json'); const m = f && json(f, `${p!.dir}: manifest.json`); if (!m) return null;
    for (const [what, is, should] of [['stage', m.stage, stage], ['status', m.status, 'complete'], ['spec', m.spec, want.spec], ['corpus', m.corpus, want.corpus]]) differs(`${p!.dir}: manifest.json`, what, is, should);
    const other = Object.keys({ ...want.files, ...m.files }).filter((k) => m.files?.[k] !== want.files[k]); if (other.length) bad(`${p!.dir}: made by other code than this finish: ${other.slice(0, 3).join(', ')}${other.length > 3 ? ` and ${other.length - 3} more` : ''}`);
    return m;
  };

  const pycg = get('fetch', { name: 'pycg', sha: want.pycg }); manifest(pycg, 'fetch'); inputs(pycg, {});
  const fetches = new Map<string, Loaded>(); const masked: Record<string, string[]> = {}; const goModuleDownloadFailures: any[] = [];
  const outcomes: Outcome[] = []; const indexes = new Map<string, string>(); // repository -> the name of the compiler's index file
  const references = new Map<string, Loaded>(); const indexers = new Map<string, unknown>(); // the reference's directory -> its indexers' versions
  for (const row of want.rows) {
    const f = get('fetch', row); const m = manifest(f, 'fetch'); inputs(f, {});
    if (f && m) {
      fetches.set(row.name, f); masked[row.name] = m.masked?.[row.name] ?? [];
      goModuleDownloadFailures.push(...(m.goModuleDownloadFailures ?? []));
      const needed = (m.goModuleDownloadFailures ?? []).filter((x: any) => x.needed).map((x: any) => x.module);
      if (needed.length && want.subjects.includes('code-graph-rag')) bad(`${f.dir}: ${row.name}: code-graph-rag needs Go modules that nobody can have (${needed.join(', ')}), and a run stops there`);
      const src = path.join(root, 'fetched', row.name, 'repos', row.name);
      try { differs(`fetched/${row.name}`, 'the source', treeHash(src), f.part.trees!.source); } catch (e) { bad(`fetched/${row.name}: ${(e as Error).message}`); }
    }
    const r = get('reference', row); const rm = manifest(r, 'reference'); if (f) inputs(r, { source: f.part.trees!.source, 'modules-reference': f.part.trees!['modules-reference'] });
    const own = file(r, 'reference.json'); const doc = own && json(own, `${r!.dir}: reference.json`); const o: Outcome | undefined = doc?.rows?.[0];
    if (!r || !doc) continue;
    if (doc.rows?.length !== 1 || o!.name !== row.name || o!.sha !== row.sha || !['passed', 'failed'].includes(o!.outcome)) { bad(`${r.dir}: reference.json holds no outcome of ${row.name}`); continue; }
    outcomes.push(o!); references.set(row.name, r); if (rm) indexers.set(r.dir, rm.versions?.tools);
    if (o!.outcome === 'failed') continue;
    if (rm && masked[row.name]) differs(r.dir, 'the list of masked files', rm.masked?.[row.name], masked[row.name]);
    const scip = Object.keys(r.part.files).filter((n) => n.startsWith(`${row.name}-${row.sha.slice(0, 12)}-`) && n.endsWith('.scip'));
    if (scip.length === 1) indexes.set(row.name, scip[0]); else bad(`${r.dir}: ${scip.length} compiler indexes of ${row.name}, not 1`);
  }
  stop(); // what follows is about the rows that passed

  const reference = sha(referenceText(want.spec, want.corpus, want.split, outcomes));
  const passed = want.rows.filter((_, i) => outcomes[i].outcome === 'passed'); const unscored: Finished['unscored'] = [];
  let versions: Record<string, any> = {};
  for (const s of want.subjects) {
    const v = get('versions', undefined, s); const m = manifest(v, 'versions'); inputs(v, {});
    if (m) {
      const key = s === 'codegraph' ? s : TAG[s as keyof typeof TAG]; if (!m.versions?.[key]) bad(`${v!.dir}: no version for ${s}`);
      for (const [k, x] of Object.entries(m.versions ?? {})) if (k in versions) differs(v!.dir, `version of ${k}`, x, versions[k]);
      versions = { ...versions, ...m.versions };
    }
    const x = get('fixtures', undefined, s); manifest(x, 'fixtures'); if (pycg) inputs(x, { pycg: pycg.part.trees!.pycg });
    for (const kind of ['replay', 'pycg', 'meta']) file(x, `${kind}-${TAG[s as keyof typeof TAG]}.json`);
  }
  for (const [dir, tools] of indexers) differs(dir, 'version of tools', tools, versions.tools);
  const graphs = new Map<string, Loaded>(); const scores = new Map<string, Loaded>();
  for (const row of passed) {
    const trees = fetches.get(row.name)!.part.trees!; const r = references.get(row.name)!;
    const given: Record<string, string> = { source: trees.source, index: r.part.files[indexes.get(row.name)!] };
    for (const s of want.subjects) {
      const g = get('index', row, s); if (!g) continue;
      graphs.set(work('', row.name, s), g); differs(g.dir, 'reference.json', g.part.reference, reference);
      inputs(g, { source: trees.source, ...(s === 'code-graph-rag' && trees['modules-cgr'] ? { 'modules-cgr': trees['modules-cgr'] } : {}) });
      if (g.part.outcome === 'done') given[scoreNames(s).graph] = g.part.files['snapshot.json'];
    }
    const c = get('score', row); if (!c) continue;
    differs(c.dir, 'reference.json', c.part.reference, reference); inputs(c, given);
    if (c.part.outcome === 'reference failed') { unscored.push({ repo: row.name, reason: c.part.reason! }); continue; }
    scores.set(row.name, c);
    const list = file(c, 'masked.txt'); if (list) differs(c.dir, 'the list of masked files', list.toString('utf8').split('\n').filter(Boolean).map((l) => json(Buffer.from(l), `${c.dir}: masked.txt`)), masked[row.name]);
    for (const s of want.subjects) {
      const g = graphs.get(work('', row.name, s)); const n = scoreNames(s); const [out, miss] = [n.out, n.miss].map((f) => { const d = file(c, f); return d && json(d, `${c.dir}: ${f}`); });
      if (!g || !out || !miss) continue;
      differs(c.dir, `the failure of ${s} in ${n.miss}`, miss.subjectFailed, out.subjectFailed);
      const failed: string | undefined = out.subjectFailed;
      if (g.part.outcome === 'miss') { if (!failed) bad(`${c.dir}: ${s} is scored, but ${g.dir} says it failed (${g.part.reason})`); continue; }
      // the scorer failed on that graph and finished on an empty one (SPEC §8): only it can say so
      if (failed) { if (!/^the oracle exited \d{1,3} on its graph$/.test(failed)) bad(`${c.dir}: ${s} is scored as failed (${short(failed)}), but ${g.dir} finished`); continue; }
      let digest: string; try { digest = graphSha256(JSON.parse(g.read('snapshot.json').toString('utf8'))); } catch (e) { bad(`${g.dir}: snapshot.json: ${(e as Error).message}`); continue; }
      for (const [f, x] of [[n.out, out], [n.miss, miss]]) differs(`${c.dir}: ${f}`, 'the graph it was scored on', x.graphSha256, digest);
    }
  }
  for (const [k, p] of done) if (!used.has(k)) bad(`${p.dir}: ${k} is no part of this run`);
  // The canonical table is invalid then, and no reserve comes in once a tool has started (SPEC §8).
  if (want.split === 'heldout') for (const u of unscored) bad(`the reference failed on ${u.repo} after the tools ran (${u.reason}): a held-out table needs every row (SPEC §8)`);
  stop();

  const layOut = (out: string) => {
    const put = (dir: string, name: string, p: Loaded, from = name) => { if (Object.hasOwn(p.part.files, from)) fs.writeFileSync(path.join(dir, name), p.read(from)); };
    for (const s of want.subjects) {
      const x = done.get(work('fixtures', undefined, s))!; const t = TAG[s as keyof typeof TAG];
      for (const [dir, kind] of [['t1', 'replay'], ['t1', 'pycg'], ['t3', 'meta']]) put(path.join(out, dir), `${kind}-${t}.json`, x);
    }
    for (const row of passed) {
      put(path.join(out, 'scip'), indexes.get(row.name)!, references.get(row.name)!);
      const c = scores.get(row.name); if (!c) continue;
      const source = path.join(out, 'repos', row.name); fs.cpSync(path.join(root, 'fetched', row.name, 'repos', row.name), source, { recursive: true, verbatimSymlinks: true });
      for (const s of want.subjects) {
        const g = graphs.get(work('', row.name, s))!; const n = scoreNames(s); const w = path.join(out, 'work', `w-${row.name}${workSuffix(s)}`); fs.mkdirSync(w);
        for (const f of ['snapshot.json', 'index.time', 'init.log', 'snapshot.log']) put(w, f, g);
        // a tool that failed is scored on an empty graph, and scoring this run again reads it here
        if (g.part.outcome === 'miss') writeSnapshot(path.join(w, 'snapshot.json'), { schema: SNAPSHOT_SCHEMA, subject: { name: s }, capabilities: { siteLines: true, siteColumns: false, unresolved: true, provenance: true }, files: [], nodes: [], edges: [], unresolved: [] });
        put(w, 'out.json', c, n.out); put(w, 'out-missing.json', c, n.miss); put(w, 'masked.txt', c); put(w, 'missing-failed.txt', c, n.log);
        // as oracle/run.sh leaves it: a copy of its own, with the npm packages of the source as a link
        const packages = path.join(source, 'node_modules'); fs.cpSync(source, path.join(w, 'repo'), { recursive: true, verbatimSymlinks: true, filter: (f) => f !== packages });
        if (fs.existsSync(packages)) fs.symlinkSync(packages, path.join(w, 'repo', 'node_modules'));
      }
    }
    fs.mkdirSync(path.join(out, 'parts')); fs.copyFileSync(path.join(root, 'run.json'), path.join(out, 'run.json'));
    for (const p of all) fs.copyFileSync(path.join(root, 'parts', p.dir, 'part.json'), path.join(out, 'parts', `${p.dir}.json`));
  };
  return { run: record, outcomes, measured: passed.filter((r) => scores.has(r.name)), unscored, versions, masked, goModuleDownloadFailures, parts: listed, layOut };
}
