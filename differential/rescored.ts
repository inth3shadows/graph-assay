#!/usr/bin/env node
// Everything a scoring change moves (#350): two scorings of ONE recorded run, compared record by record and number by
// number. differential/scored.ts compares two builds of a tool under one scorer; here the tool's graph and the compiler
// index stay the same and the scorer differs. It indexes nothing, runs no tool and judges nothing: exit 0 says that
// the comparison is complete, not that the changes are right (AGENTS.md step 4 says what the author does with it).
//
// Usage: node differential/rescored.ts <before> <after> [--md out] [--json out]
//   <before>, <after>: a results dir (work/, and scip/, tables.json, manifest.json, run-manifest.json where it has
//   them), or a bare oracle work dir. Results need their per-site records (ORACLE_ALLSITES=1).
// Exit 0 = compared, 2 = usage, an error, or two scorings that cannot be compared (every reason is printed).
//
// What is compared:
//   records   call sites (out.json), recall records and function pairs (out-missing.json), as multisets of whole
//             records; what is left is joined by identity: site, name and target; site, name and symbol; caller and
//             callee by their full symbols (SPEC v9.6), or by short names where a side records no more: then two
//             same-named pairs that move in opposite ways cancel, and the first line says so.
//   numbers   every other field of both files and of tables.json, whatever it is called, but for the lists below.
//   rates     per tool and repository from the result files, both sides by THIS checkout's lib/scores.ts. A change in
//             how verdicts are counted moves neither records nor these rates: only the tables show it.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { forward, missing, pairs } from '../lib/scores.ts';
import { isMain } from '../lib/main.ts';
import { sameMajor } from '../lib/spec.ts';
import { SUBJECT_NAMES, baseWorkDir, runDir } from '../lib/subjects/names.ts';

/** Fields of a result file that say where it came from, never compared as numbers; the report names them. */
export const PROVENANCE = ['spec', 'repo', 'adapterSha256', 'graphSha256'];
/** Fields built from the per-site records or pairs, which are compared themselves; `buckets` is checked against them. */
export const DERIVED = ['sites', 'pairs.sets', 'pairs.list', 'groups', 'samples', 'buckets'];
/** The same for tables.json, at any depth: versions and digests of what the tables read. */
export const TABLE_PROVENANCE = ['spec', 'specsRead', 'adapters', 'adapterSha256', 'adapterHashes', 't1Adapters', 'inputs'];
const EXAMPLES = 3; const RATES_SHOWN = 20; const GROUPS_SHOWN = 40;
const NOT_SCORED = 'not scored';

/** The two scorings cannot be compared; `reasons` holds every reason found. */
export class Refused extends Error { reasons: string[]; constructor(reasons: string[]) { super(reasons.join('; ')); this.reasons = reasons; } }
const sha256 = (x: string | Buffer) => createHash('sha256').update(x).digest('hex');
const isObject = (x) => x !== null && typeof x === 'object';
const code = (s) => `\`${String(s).replace(/[`\r\n]/g, ' ')}\``;
const stable = (x) => JSON.stringify(x, (_, v) => (isObject(v) && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
const tally = (xs: Iterable<string>) => { const m = new Map<string, number>(); for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1); return m; };
const readJson = (f: string) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new Refused([`${f}: ${e.message}`]); } };
const optional = (f: string) => (fs.existsSync(f) ? readJson(f) : null);

export interface Move { track: 'call site' | 'recall' | 'pair'; subject: string; repo: string; site: string | null; name: string; from: string; to: string;
  change: 'verdict' | 'answer' | 'detail'; before: any; after: any; order: string }

/** Records of one track that differ. Whole records are matched first, so nothing in them is ignored; the rest is joined
 * by identity, a record that kept its verdict before one that did not. */
function movedRecords(before: any[], after: any[], id: (r) => string, verdict: (r) => string) {
  const right = new Map<string, any[]>();
  for (const r of after) { const k = stable(r); (right.get(k) ?? right.set(k, []).get(k)).push(r); }
  const left = before.filter((r) => !right.get(stable(r))?.pop());
  const byId = new Map<string, any[]>();
  const order = (xs: any[]) => xs.map((r) => [stable(r), r] as [string, any]).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, r]) => r);
  for (const r of order([...right.values()].flat())) (byId.get(id(r)) ?? byId.set(id(r), []).get(id(r))).push(r);
  const out: [any, any][] = [];
  const take = (r, same: boolean) => { const l = byId.get(id(r)) ?? []; const i = same ? l.findIndex((x) => verdict(x) === verdict(r)) : l.length ? 0 : -1; return i < 0 ? null : l.splice(i, 1)[0]; };
  const rest = order(left).filter((r) => { const x = take(r, true); if (x) out.push([r, x]); return !x; });
  for (const r of rest) out.push([r, take(r, false)]);
  for (const l of byId.values()) for (const r of l) out.push([null, r]);
  return out;
}

const symbols = (r) => `${r.caller} -> ${r.callee}`;
const callVerdict = (r) => r.key.split('|')[0];
const recallVerdict = (r) => r.key.split('|').slice(0, 2).join('|');

/** Every pair by its short name, with its state. The `decorators` set holds the oracle's decorator-only pairs, found by the
 * tool or not (oracle/pairs.ts). The sets hold names only, so a subject pair in none of the scored sets counts as a found
 * decorator-only pair as far as that name has such pairs, and as skipped beyond that. The states of a name give back how
 * often it is in every set, so no set changes without a state changing. */
export function pairStates(sets): { pair: string; state: string }[] {
  const out: { pair: string; state: string }[] = [];
  const n = Object.fromEntries(['oracle', 'subject', 'matched', 'disagrees', 'silent', 'decorators'].map((k) => [k, tally(sets[k] ?? [])]));
  const at = (k: string, name: string) => n[k].get(name) ?? 0;
  for (const name of new Set(Object.values(n).flatMap((m) => [...m.keys()]))) {
    const [matched, disagrees, silent, decorators] = ['matched', 'disagrees', 'silent', 'decorators'].map((k) => at(k, name));
    const unscored = at('subject', name) - matched - disagrees - silent; const found = Math.min(unscored, decorators);
    const states = { matched, disagrees, silent, 'decorator-only, found': found, 'decorator-only, not found': decorators - found, missed: at('oracle', name) - matched, skipped: unscored - found };
    for (const [state, c] of Object.entries(states)) for (let i = 0; i < c; i++) out.push({ pair: name, state });
  }
  return out;
}

export interface Moved { path: string[]; before: any; after: any; only?: 'before' | 'after' }
/** Every leaf of two JSON values that differs, and every field only one of them has, but for those `leftOut` names. A list of objects is joined by repo, name or tool pair, else by position. */
export function movedNumbers(before, after, leftOut: (path: string[]) => boolean) {
  const moved: Moved[] = [];
  const entries = (x) => (Array.isArray(x) ? new Map(x.map((v, i) => [String(isObject(v) ? v.repo ?? v.name ?? (v.a && v.b ? `${v.a} - ${v.b}` : i) : i), v])) : new Map(Object.entries(x)));
  const walk = (a, b, at: string[]) => {
    if (isObject(a) && isObject(b)) {
      let [x, y] = [entries(a), entries(b)];
      // a key that is not unique would drop entries: then by position
      if (Array.isArray(a) && Array.isArray(b) && (x.size !== a.length || y.size !== b.length)) [x, y] = [a, b].map((l) => new Map(l.map((v, i) => [String(i), v])));
      for (const k of new Set([...x.keys(), ...y.keys()])) if (Array.isArray(a) || !leftOut([...at, k])) { // an entry of a list is no field, whatever repository it is named after
        if (x.has(k) && y.has(k)) walk(x.get(k), y.get(k), [...at, k]); else moved.push({ path: [...at, k], before: x.get(k) ?? null, after: y.get(k) ?? null, only: x.has(k) ? 'before' : 'after' }); }
    } else if (stable(a) !== stable(b)) moved.push({ path: at, before: a, after: b });
  };
  walk(before, after, []);
  return moved;
}

interface Result { repo: string; subject: string; dir: string; out: any; miss: any; digests: string[] }
interface Side { dir: string; results: Map<string, Result>; half: Map<string, string>; reference: string[]; origin: any; own: any; copied: boolean; tables: any; scip: string | null; spec: string | null }

function readSide(dir: string, label: string, problems: string[]): Side {
  const root = path.resolve(dir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Refused([`${dir}: not a directory`]);
  const work = fs.existsSync(path.join(root, 'work')) ? path.join(root, 'work') : root;
  const results = new Map<string, Result>(); const half = new Map<string, string>(); const reference: string[] = [];
  for (const d of fs.readdirSync(work).filter((x) => x.startsWith('w-')).sort()) {
    // The compiler reference's own directories (oracle/run.sh with no tool): no result file, or one that names no tool.
    if (d.endsWith('-reference')) { const f = ['out.json', 'out-missing.json'].map((x) => path.join(work, d, x)).find((x) => fs.existsSync(x)); if (!f || readJson(f).subject === 'none') { reference.push(d); continue; } }
    const subject = SUBJECT_NAMES.find((s) => s !== 'codegraph' && d.endsWith(`-${s}`)) ?? 'codegraph';
    const repo = baseWorkDir(d).replace(/^w-(pub-)?/, ''); const id = `${repo}\t${subject}`;
    if (results.has(id)) continue;
    const { dir: found, halfFinished } = runDir(work, repo, subject); // the directory the tables read
    if (!found) { half.set(id, path.basename(halfFinished ?? d)); continue; }
    const raw = ['out.json', 'out-missing.json'].map((f) => fs.readFileSync(path.join(found, f)));
    const [out, miss] = ['out.json', 'out-missing.json'].map((f) => readJson(path.join(found, f)));
    for (const [f, r] of [['out.json', out], ['out-missing.json', miss]] as const) {
      if (!Array.isArray(r.sites)) { problems.push(`${label}: ${path.basename(found)}/${f} has no per-site records (ORACLE_ALLSITES=1)`); continue; }
      // `buckets` is left out of the numbers because the records give it, so that has to be true
      const have = tally(r.sites.map((s) => s.key).filter((k) => !k.startsWith('decorator|')));
      if ([...new Set([...have.keys(), ...Object.keys(r.buckets ?? {})])].some((k) => (have.get(k) ?? 0) !== (r.buckets?.[k] ?? 0))) problems.push(`${label}: ${path.basename(found)}/${f}: its records do not add up to its counts`);
    }
    results.set(id, { repo, subject, dir: path.basename(found), out, miss, digests: raw.map(sha256) });
  }
  if (!results.size) throw new Refused([`${dir}: no results (w-* directories) in ${work}`]);
  const specs = [...new Set([...results.values()].flatMap((r) => [r.out.spec ?? 'none recorded', r.miss.spec ?? 'none recorded']))];
  if (specs.length > 1) problems.push(`${label}: results of more than one spec version (${specs.join(', ')}): a half-finished rescore?`);
  const own = optional(path.join(root, 'manifest.json')); const first = optional(path.join(root, 'run-manifest.json'));
  return { dir: root, results, half, reference, origin: first ?? own, own, copied: first !== null, tables: optional(path.join(root, 'tables.json')),
    scip: fs.existsSync(path.join(root, 'scip')) ? path.join(root, 'scip') : null, spec: specs[0] };
}

/** The checks on what both scorings read: a difference goes to `problems`, what could not be checked to the result. */
function checkInputs(b: Side, a: Side, repos: string[], problems: string[]) {
  const notVerified: string[] = []; const notes: string[] = [];
  const both = [...b.results].filter(([k]) => a.results.has(k)).map(([k, r]) => [r, a.results.get(k)] as const);
  let noGraph = 0; const adapters = new Map<string, number>();
  for (const [x, y] of both) {
    const digests = [x.out, x.miss, y.out, y.miss].map((r) => r.graphSha256);
    if (new Set(digests.filter(Boolean)).size > 1) problems.push(`${x.dir}: scored on different graphs`);
    else if (digests.some((d) => !d)) noGraph++;
    if (Boolean(x.out.subjectFailed || x.miss.subjectFailed) !== Boolean(y.out.subjectFailed || y.miss.subjectFailed)) problems.push(`${x.dir}: the tool failed on one side only`);
    if (x.out.adapterSha256 !== y.out.adapterSha256) adapters.set(x.subject, (adapters.get(x.subject) ?? 0) + 1);
  }
  if (noGraph) notVerified.push(`that both sides scored the same graph: ${noGraph} of ${both.length} results have no graph digest on one side or both (SPEC v9.2)`);
  if (adapters.size) notes.push(`adapter code differs for ${[...adapters].map(([s, n]) => `${s} (${n} results)`).join(', ')}: listed only, the graph digest is what counts`);
  const indexes = (s: Side, repo: string) => new Map((s.scip ? fs.readdirSync(s.scip) : []).filter((f) => f.startsWith(`${repo}-`) && /^[0-9a-f]+-[0-9a-f]+\.scip$/.test(f.slice(repo.length + 1)))
    .map((f) => [f, sha256(fs.readFileSync(path.join(s.scip, f)))]));
  const noIndex: string[] = []; const several: string[] = [];
  for (const repo of repos) {
    const [x, y] = [indexes(b, repo), indexes(a, repo)]; const [p, q] = [x, y].map((m) => new Set(m.values()));
    if (!x.size || !y.size) noIndex.push(repo);
    else if ([...x].some(([f, d]) => y.has(f) && y.get(f) !== d) || ![...p].some((d) => q.has(d))) problems.push(`${repo}: the compiler index differs`);
    else if (p.size > 1 || q.size > 1) several.push(repo); // which one was read is not recorded
  }
  const same = 'that both sides read the same compiler index';
  if (noIndex.length) notVerified.push(`${same}: no index file on one side or both for ${noIndex.join(', ')}`);
  if (several.length) notVerified.push(`${same}: several index files for ${several.join(', ')}, and which one was read is not recorded`);
  const [mb, ma] = [b.origin, a.origin];
  const claims: [string, any, any][] = [['corpus', mb?.corpus?.sha256, ma?.corpus?.sha256], ['indexer versions', mb?.versions?.tools, ma?.versions?.tools],
    ...repos.map((r) => [`commit of ${r}`, ...[mb, ma].map((m) => m?.repos?.find?.((x) => x.name === r)?.sha)] as [string, any, any])];
  for (const [what, x, y] of claims) if (x !== undefined && y !== undefined && stable(x) !== stable(y)) problems.push(`the manifests name a different ${what}`);
  const unnamed = claims.filter(([, x, y]) => x === undefined || y === undefined).map(([w]) => w);
  if (unnamed.length) notVerified.push(`${unnamed.length === claims.length ? 'corpus, indexer versions and repository commits' : unnamed.join(', ')}: not in both manifests`);
  if (unnamed.length < claims.length) notes.push(`the manifests claim the same origin${a.copied || b.copied || stable(mb) === stable(ma) ? '; one is a copy of the other, so that proves nothing about what was scored' : ''}`);
  for (const [label, s] of [['before', b], ['after', a]] as const) if (s.tables) {
    let none = 0;
    if (!s.tables.spec || s.spec === 'none recorded') notVerified.push(`that the ${label} tables were cut under the spec version of the results: not recorded for both`);
    else if (!sameMajor(s.tables.spec, s.spec)) problems.push(`${label}: tables.json was cut under ${s.tables.spec}, its results were scored under ${s.spec}: cut the tables with the commit that scored them`);
    for (const [subject, v] of Object.entries<any>(s.tables.subjects ?? {})) for (const row of v.rows ?? []) {
      const r = s.results.get(`${row.repo}\t${subject}`);
      if (!row.inputs || !r) none++;
      else if (row.inputs.forward !== r.digests[0] || row.inputs.missing !== r.digests[1]) problems.push(`${label}: tables.json was not cut from ${r.dir}'s results: cut the tables again`);
    }
    if (none) notVerified.push(`that the ${label} tables were cut from the results beside them: ${none} rows name no result digest`);
  }
  // What the two manifests record, and nothing concluded from it: a rescored run can carry another scoring's manifest.
  const [p, q] = [b, a].map(({ own }): Record<string, string> | null => { const f = own?.scorers?.files ?? own?.files; return isObject(f) && !Array.isArray(f) ? f : null; });
  const names = p && q ? [...new Set([...Object.keys(p), ...Object.keys(q)])].sort() : null;
  const inBoth = (f: string) => Object.hasOwn(p, f) && Object.hasOwn(q, f);
  const scorerFiles = names?.filter((f) => inBoth(f) && p[f] !== q[f]) ?? null; const scorerFilesOneSide = names?.filter((f) => !inBoth(f)) ?? null;
  if (names) notes.push(`scorer files that both manifests record with other contents: ${scorerFiles.map(code).join(', ') || 'no file'}; ${scorerFilesOneSide.length} more ${scorerFilesOneSide.length === 1 ? 'is' : 'are'} in one manifest only (--json); a manifest can be a copy from another scoring, so this proves nothing about the code that scored`);
  else notVerified.push('which scorer files differ: not recorded on one side or both');
  const reference = [...new Set([...b.reference, ...a.reference])].sort();
  if (reference.length) notes.push(`left out, the compiler reference without a tool: ${reference.join(', ')}`);
  // Scores moved only by how verdicts are counted show in the tables alone, so each result needs its row on both sides.
  const rows = [b, a].map((s) => new Set(Object.entries<any>(s.tables?.subjects ?? {}).flatMap(([subject, v]) => (v.rows ?? []).map((row) => `${row.repo}\t${subject}`))));
  const noScores = b.tables && a.tables ? both.map(([x]) => x).filter((x) => !rows.every((s) => s.has(`${x.repo}\t${x.subject}`))).map((x) => `${x.subject} on ${x.repo}`) : null;
  return { notVerified, notes, scorerFiles, scorerFilesOneSide, noScores };
}

const RATES = [['call-site precision', 'call site', (r: Result) => (r.out.siteLines === false ? null : forward(r.out).strict)], ['call-site recall', 'recall', (r: Result) => (r.out.siteLines === false ? null : missing(r.miss).strict)],
  ['pair precision', 'pair', (r: Result) => pairs(r.miss)?.precision ?? null], ['pair recall', 'pair', (r: Result) => pairs(r.miss)?.recall ?? null]] as const;
const pct = (x: number[] | null) => (x && x[1] ? (100 * x[0]) / x[1] : null);

/** Is zero inside each interval, for the same two tools, repositories and resampling (SPEC §9)? Never `crossesZero`,
 * which is about the drop-one range. */
function intervals(b, a) {
  const out: any[] = [];
  for (const metric of new Set([...Object.keys(b.pairedDifferences ?? {}), ...Object.keys(a.pairedDifferences ?? {})])) {
    const of = (t) => new Map<string, any>((t.pairedDifferences?.[metric] ?? []).map((d) => [`${d.a} - ${d.b}`, d]));
    const [x, y] = [of(b), of(a)];
    for (const tools of new Set([...x.keys(), ...y.keys()])) {
      const ds = [x.get(tools), y.get(tools)];
      const has = (d) => Array.isArray(d?.ci) && d.ci.every((v) => typeof v === 'number');
      const why = ds.some((d) => !d) ? 'not in both tables' : ds.some((d) => !has(d)) ? `no interval${ds.find((d) => d.noInterval) ? ` (${ds.find((d) => d.noInterval).noInterval})` : ''}`
        : stable(ds[0].repos ?? null) !== stable(ds[1].repos ?? null) || !ds[0].repos ? 'over different repositories' : !b.bootstrap || !a.bootstrap ? 'their resampling is not recorded' : stable(b.bootstrap) !== stable(a.bootstrap) ? 'resampled differently' : null;
      out.push({ metric, tools, before: ds[0]?.ci ?? null, after: ds[1]?.ci ?? null, notComparable: why, ...(why ? {} : { zeroInside: ds.map((d) => d.ci[0] <= 0 && d.ci[1] >= 0) }) });
    }
  }
  return out;
}

export function compare(beforeDir: string, afterDir: string) {
  const problems: string[] = [];
  const [b, a] = [readSide(beforeDir, 'before', problems), readSide(afterDir, 'after', problems)];
  const name = (k: string) => k.split('\t').reverse().join(' on ');
  for (const k of b.results.keys()) if (!a.results.has(k)) problems.push(`${name(k)}: only before has results`);
  for (const k of a.results.keys()) if (!b.results.has(k)) problems.push(`${name(k)}: only after has results`);
  for (const [label, s, o] of [['before', b, a], ['after', a, b]] as const) for (const [k, d] of s.half) if (!o.half.has(k)) problems.push(`${label}: ${d} is half-finished (no out.json or no out-missing.json)`);
  const ids = [...b.results.keys()].filter((k) => a.results.has(k));
  const inputs = checkInputs(b, a, [...new Set(ids.map((k) => k.split('\t')[0]))], problems);
  if (problems.length) throw new Refused([...new Set(problems)]);
  const unfinished = [...b.half.values()]; if (unfinished.length) inputs.notVerified.push(`anything about ${unfinished.join(', ')}: half-finished on both sides, so left out`);

  const moves: Move[] = []; const rates: any[] = []; const unreadable: string[] = []; const numbers: any[] = []; const pairsNotCompared: string[] = []; const pairsByShortName: string[] = [];
  for (const k of ids) {
    const [x, y] = [b.results.get(k), a.results.get(k)]; const { repo, subject } = x;
    const add = (track: Move['track'], found: [any, any][], id: (r) => string, verdict: (r) => string, answer: (r) => any, site: (r) => string | null, called: (r) => string) => {
      for (const [r, s] of found) {
        const any = r ?? s; const [from, to] = [r ? verdict(r) : NOT_SCORED, s ? verdict(s) : NOT_SCORED];
        moves.push({ track, subject, repo, site: site(any), name: called(any), from, to, change: from !== to ? 'verdict' : answer(r) !== answer(s) ? 'answer' : 'detail', before: r, after: s, order: sha256(`${track}\t${k}\t${id(any)}`) });
      }
    };
    const call = (r) => [r.site, r.name, r.target].join('\t'); const recall = (r) => [r.site, r.name, r.scip].join('\t');
    add('call site', movedRecords(x.out.sites, y.out.sites, call, callVerdict), call, callVerdict, (r) => r.scip, (r) => r.site, (r) => r.name);
    add('recall', movedRecords(x.miss.sites, y.miss.sites, recall, recallVerdict), recall, recallVerdict, (r) => r.target, (r) => r.site, (r) => r.name);
    const [lists, sets] = ['list', 'sets'].map((k) => [x, y].map((r) => r.miss.pairs?.[k]));
    const listed = lists.every(Array.isArray); const movedPairs = listed ? movedRecords(lists[0], lists[1], symbols, (r) => r.state) : [];
    if (movedPairs.length) add('pair', movedPairs, symbols, (r) => r.state, () => null, () => null, symbols);
    else if (sets.every(Boolean)) {
      // no list on a side, or equal lists: then the sets differ only when a short name itself changed
      const [p, q] = sets.map(pairStates);
      add('pair', movedRecords(p, q, (r) => r.pair, (r) => r.state), (r) => r.pair, (r) => r.state, () => null, () => null, (r) => r.pair);
      if (!listed) pairsByShortName.push(`${subject} on ${repo}`);
    } else if (!listed) { pairsNotCompared.push(`${subject} on ${repo}`); inputs.notVerified.push(`pairs of ${subject} on ${repo}: their names are not recorded on both sides`); }
    for (const [metric, track, of] of RATES) {
      try {
        const [before, after] = [of(x), of(y)];
        if (stable(before) !== stable(after)) rates.push({ subject, repo, metric, track, before, after, points: pct(before) === null || pct(after) === null ? null : pct(after) - pct(before) });
      } catch (e) { unreadable.push(`${metric} of ${subject} on ${repo}: ${e.message}`); }
    }
    for (const [file, p, q] of [['out.json', x.out, y.out], ['out-missing.json', x.miss, y.miss]] as const) {
      for (const { path: at, ...m } of movedNumbers(p, q, (at) => [...PROVENANCE, ...DERIVED].includes(at.join('.')))) numbers.push({ file, field: at.join('.'), subject, repo, ...m });
    }
  }
  if (pairsByShortName.length) inputs.notVerified.push(`pairs of ${pairsByShortName.join(', ')} by their full symbols: not recorded on both sides (SPEC v9.6)`);
  const size = (r) => (r.points === null ? Number.POSITIVE_INFINITY : Math.abs(r.points));
  rates.sort((p, q) => size(q) - size(p) || `${p.subject}${p.repo}${p.metric}`.localeCompare(`${q.subject}${q.repo}${q.metric}`));

  const groups = new Map<string, any>();
  for (const m of moves.sort((p, q) => (p.order < q.order ? -1 : p.order > q.order ? 1 : 0))) {
    const id = [m.track, m.subject, m.repo, m.from, m.to, m.change].join('\t');
    if (!groups.has(id)) groups.set(id, { track: m.track, subject: m.subject, repo: m.repo, from: m.from, to: m.to, change: m.change, count: 0, keys: {},
      points: Math.max(0, ...rates.filter((r) => r.track === m.track && r.subject === m.subject && r.repo === m.repo).map(size)), records: [] });
    const g = groups.get(id); g.count++; g.records.push(m);
    if (m.track !== 'pair') { const key = `${m.before?.key ?? '-'} -> ${m.after?.key ?? '-'}`; g.keys[key] = (g.keys[key] ?? 0) + 1; }
  }
  const sorted = [...groups.values()].sort((p, q) => q.points - p.points || q.count - p.count);

  let tables = null;
  if (b.tables && a.tables) {
    const d = movedNumbers(b.tables, a.tables, (at) => TABLE_PROVENANCE.includes(at.at(-1))); const entity = new Set([...ids.flatMap((k) => k.split('\t')), ...[b, a].flatMap((s) => Object.keys(s.tables.subjects ?? {})), 'python', 'go', 'javascript', 'typescript', 'java', 'kotlin']);
    const field = (p: string[]) => p.filter((s) => !entity.has(s) && !/^\d+$/.test(s) && !s.includes(' - ')).join('.');
    const fields = new Map<string, any>(); for (const m of d) { const f = field(m.path); if (!fields.has(f)) fields.set(f, { field: f, values: [] }); const { path: at, ...v } = m; fields.get(f).values.push({ at: at.join('.'), ...v }); }
    const averages = Object.keys(b.tables.subjects ?? {}).filter((s) => a.tables.subjects?.[s]).flatMap((s) => ['precision strict', 'recall strict', 'pair precision', 'pair recall'].flatMap((metric) => {
      const [before, after] = [b, a].map((t) => t.tables.subjects[s].agg?.[metric]?.macro ?? null); return before === after ? [] : [{ subject: s, metric, before, after }]; }));
    tables = { spec: [b.tables.spec ?? null, a.tables.spec ?? null], sameRepos: stable(b.tables.averagedRepos ?? null) === stable(a.tables.averagedRepos ?? null), averages,
      moved: [...fields.values()], intervals: intervals(b.tables, a.tables) };
  }
  return { schema: 'graph-assay/rescored@1', before: { dir: b.dir, spec: b.spec }, after: { dir: a.dir, spec: a.spec }, sameMajor: [b, a].some((s) => s.spec === 'none recorded') ? null : sameMajor(b.spec, a.spec), results: ids.length,
    notVerified: inputs.notVerified, notes: inputs.notes, scorerFiles: inputs.scorerFiles, scorerFilesOneSide: inputs.scorerFilesOneSide, scoresCompared: inputs.noScores?.length === 0, noScores: inputs.noScores, pairsNotCompared, rates, unreadable, groups: sorted, moved: moves.length, pairsByShortName,
    numbers, tables, leftOut: { provenance: PROVENANCE, derived: DERIVED, tables: TABLE_PROVENANCE } };
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
/** The first sentence of the report: how much moved, and never "No difference" when a score was not compared. */
export function verdictLine(r) {
  const by = (track: string) => r.groups.filter((g) => g.track === track).reduce((s, g) => s + g.count, 0);
  const values = r.tables ? r.tables.moved.reduce((s, f) => s + f.values.length, 0) : 0;
  const counts = [plural(by('call site'), 'call-site record'), plural(by('recall'), 'recall record'), plural(by('pair'), 'pair'), plural(r.numbers.length, 'other number'), ...(r.tables ? [plural(values, 'table value')] : [])];
  const found = r.moved || r.numbers.length || values ? `${counts.slice(0, -1).join(', ')} and ${counts.at(-1)} moved, over ${plural(r.results, 'result')}.`
    : r.scoresCompared && !r.unreadable.length && !r.pairsNotCompared.length && !r.pairsByShortName.length ? 'No difference.' : 'No record and no recorded number moved.';
  const pairsLeft = (r.pairsNotCompared.length ? ` The pairs of ${r.pairsNotCompared.join(', ')} were not compared.` : '')
    + (r.pairsByShortName.length ? ` The pairs of ${plural(r.pairsByShortName.length, 'result')} were compared by short name, since one side or both record no full symbols: opposite moves of two pairs of one name would not show.` : '');
  if (r.scoresCompared) return `${found}${pairsLeft}`;
  return `${found}${pairsLeft} **Scores were not compared${r.noScores ? ` for ${r.noScores.join(', ')}:** the tables of one side or both have no row for them` : ':** there is no tables.json on both sides'}, and a rule that only changes how verdicts are counted would not show here.`;
}

const cell = (s) => code(s).replace(/\|/g, '\\|');
const rate = (x: number[] | null) => (pct(x) === null ? 'no rate' : `${pct(x).toFixed(1)}% (${x[0]}/${x[1]})`);
const points = (x: number | null) => (x === null ? '-' : `${x > 0 ? '+' : ''}${x.toFixed(2)}`);
/** A pair as printed: of each SCIP symbol only the descriptors, without scheme, package, version and quoting. */
const pairName = (s: string) => s.split(' -> ').map((x) => (x.startsWith('scip-') ? x.split(' ').slice(4).join(' ') : x)).join(' -> ').replaceAll('`', '');
const interval = (ci: number[]) => `[${ci.map((v) => points(100 * v)).join(', ')}]`;
const clip = (x) => { const t = stable(x) ?? 'null'; return code(t.length > 120 ? `${t.slice(0, 120)}...` : t); };
const change = (m) => `${m.only === 'after' ? 'absent' : clip(m.before)} -> ${m.only === 'before' ? 'absent' : clip(m.after)}`;
const more = (n: number, shown: number, what: string) => (n > shown ? [`- ... ${n - shown} more ${what} (--json has all)`] : []);

export function markdown(r) {
  const L = ['# What a scoring change moved', '', `Before: ${code(r.before.dir)} (${r.before.spec})  `, `After: ${code(r.after.dir)} (${r.after.spec})`, '', verdictLine(r)];
  if (r.sameMajor === null) L.push('', 'The spec version is not recorded on one side or both, so whether their scores are comparable is not known (SPEC §12).');
  else if (!r.sameMajor) L.push('', 'The two spec versions are of different majors, so their scores are not comparable (SPEC §12): this describes a change of rules, not of the tools.');
  if (r.notVerified.length) L.push('', '**Not verified:**', ...r.notVerified.map((x) => `- ${x}`));
  if (r.notes.length) L.push('', 'Inputs:', ...r.notes.map((x) => `- ${x}`));
  L.push('', '## Rates per tool and repository', '', "Largest change first; both sides counted by this checkout's `lib/scores.ts`, so a change in the counting itself does not show here.", '');
  if (r.rates.length) L.push('| tool | repository | rate | before | after | points |', '|---|---|---|---|---|---|', ...r.rates.slice(0, RATES_SHOWN).map((x) => `| ${x.subject} | ${x.repo} | ${x.metric} | ${rate(x.before)} | ${rate(x.after)} | ${points(x.points)} |`));
  else L.push('None moved.');
  if (r.rates.length > RATES_SHOWN) L.push('', ...more(r.rates.length, RATES_SHOWN, 'rates'));
  if (r.unreadable.length) L.push('', '**No rate:** this checkout cannot count them.', ...r.unreadable.map((x) => `- ${x}`));
  L.push('', '## Other numbers that moved', '', `Not compared as numbers: ${[...r.leftOut.provenance, ...r.leftOut.derived].map(code).join(', ')}; in tables.json: ${r.leftOut.tables.map(code).join(', ')}.`, '');
  const fields = new Map<string, any[]>(); for (const n of r.numbers) { const f = `${n.file} ${n.field}`; fields.set(f, [...(fields.get(f) ?? []), n]); }
  L.push(...[...fields].map(([f, ns]) => `- ${code(f)} in ${ns.length} result${ns.length === 1 ? '' : 's'}: ${ns.slice(0, EXAMPLES).map((n) => `${n.subject} on ${n.repo} ${change(n)}`).join(', ')}${ns.length > EXAMPLES ? ', ...' : ''}`));
  if (!fields.size) L.push('None in the result files.');
  if (r.tables) {
    const t = r.tables; const p = (x) => (typeof x === 'number' ? `${(100 * x).toFixed(1)}%` : 'none');
    L.push('', `## Tables (${t.spec.join(' and ')})`, '', ...(t.averages.length ? t.averages.map((x) => `- ${x.subject}, average ${x.metric}: ${p(x.before)} -> ${p(x.after)}`) : ['No average moved.']));
    if (!t.sameRepos) L.push('', '**The averages are over different repositories.**');
    const shown = t.intervals.filter((i) => i.notComparable || stable(i.before) !== stable(i.after));
    L.push('', 'Difference between two tools, 95% interval in points:', ...(shown.length ? shown.map((i) => `- ${i.metric}, ${i.tools}: ${i.notComparable ? `not comparable, ${i.notComparable}` : `${interval(i.before)} -> ${interval(i.after)}; zero is ${i.zeroInside.map((z) => (z ? 'inside' : 'outside')).join(' before and ')} after`}`) : [t.intervals.length ? '- no interval moved' : '- none recorded']));
    if (t.moved.length) L.push('', 'Every table field with a value that moved, with one example (--json has every value):', ...t.moved.map((f) => `- ${code(f.field)}: ${f.values.length} (${code(f.values[0].at)} ${change(f.values[0])})`));
  }
  L.push('', '## Records that moved', '', `Groups of the rates that moved most come first. --json lists each group's records by the sha256 of their identity, so its first 20 are a sample nobody chose.`, '');
  for (const g of r.groups.slice(0, GROUPS_SHOWN)) {
    const what = g.change === 'verdict' ? `${code(g.from)} -> ${code(g.to)}` : `${code(g.from)} kept, ${g.change === 'answer' ? (g.track === 'recall' ? 'another edge charged' : 'another compiler answer') : 'other details'}`;
    L.push(`- **${g.count}** ${g.track === 'pair' ? 'pairs' : `${g.track} records`}, ${g.subject} on ${g.repo}: ${what}`);
    const keys = Object.entries<number>(g.keys).sort((x, y) => y[1] - x[1]);
    if (keys.length) L.push(`  - keys: ${keys.slice(0, EXAMPLES).map(([k, n]) => `${n} ${code(k)}`).join(', ')}${keys.length > EXAMPLES ? `, and ${keys.length - EXAMPLES} more` : ''}`);
    L.push(`  - e.g. ${g.records.slice(0, EXAMPLES).map((m) => code(m.site ? `${m.site} ${m.name}` : pairName(m.name))).join(', ')}`);
  }
  if (!r.groups.length) L.push('None.');
  L.push(...more(r.groups.length, GROUPS_SHOWN, 'groups'));
  return `${L.join('\n')}\n`;
}

if (isMain(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const opt = (k: string) => { const i = args.indexOf(k); if (i < 0) return null; const v = args[i + 1]; if (v === undefined || v.startsWith('--')) throw new Refused([`${k} needs a file`]); args.splice(i, 2); return v; };
    const [md, json] = [opt('--md'), opt('--json')];
    if (args.length !== 2 || args.some((x) => x.startsWith('--'))) throw new Refused(['usage: node differential/rescored.ts <before> <after> [--md out] [--json out]']);
    const r = compare(args[0], args[1]);
    if (json) fs.writeFileSync(json, `${JSON.stringify(r, null, 1)}\n`);
    if (md) fs.writeFileSync(md, markdown(r)); else process.stdout.write(markdown(r));
    console.error(`rescored: ${verdictLine(r).replaceAll('**', '')}${r.notVerified.length ? ` Not verified: ${r.notVerified.length} (see the report).` : ''}`);
  } catch (e) {
    for (const x of e instanceof Refused ? e.reasons : [`error: ${e.stack ?? e}`]) console.error(`rescored: ${x}`);
    process.exitCode = 2;
  }
}
