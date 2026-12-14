#!/usr/bin/env node
// The sample behind the secondary precision estimate (#258; the method is labels/UNJUDGED.md): call edges
// the oracle has no answer for (unaligned, SPEC §5), drawn at random per subject and repository from one
// finished run. Each sampled edge points at a question: one call site and one called name, asked once
// however many subjects' edges need it. Nothing here labels or scores.
//
// Usage: node labels/sample-unjudged.ts <run dir> <out dir> [--seed 258] [--n 100] [--min 10]
// Writes <out dir>/items.jsonl (the questions; `repo` is relative to <run dir>/work, so label with
// ORACLE_WORK=<run dir>/work) and <out dir>/frame.json (stratum sizes, sample sizes, input hashes).
// The same run, seed and sizes give the same bytes. Refuses to overwrite a sample.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';
import * as sandbox from '../lib/sandbox.ts';
import { forward, forwardClass } from '../lib/scores.ts';
import { loadSnapshot } from '../lib/snapshot.ts';
import * as codegraph from '../lib/subjects/codegraph.ts';
import type { Snapshot, SnapshotNode } from '../lib/types.ts';
import { unstub } from './questions.ts';

/** Candidates per question: letters A..U, so that V is free for "no such call" (UNJUDGED.md §4). */
export const MAX_CANDIDATES = 21;
/** What a question calls a target whose name is not in the source. */
export const UNNAMED = 'a function without a name';
export const FORMS = ['named', 'constructor', 'unnamed', 'implicit', 'off-line'] as const;
export type Form = typeof FORMS[number];

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const CTOR = /^(__init__|constructor|__new__)$/;
const CLASS_KINDS = new Set(['class', 'struct', 'interface']);
const CALLABLE_KINDS = new Set(['function', 'method', ...CLASS_KINDS]);
const reLit = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const holds = (text: string, name: string) => new RegExp(`(?<![\\w$])${reLit(name)}(?![\\w$])`).test(text);
/** `Owner(...)`, `mod.Owner(...)`, `new Owner`, `Owner<T>(...)`. */
const constructs = (text: string, owner: string) => new RegExp(`(?<![\\w$])(?:new\\s+(?:[\\w$]+\\.)*${reLit(owner)}(?![\\w$])|${reLit(owner)}\\s*(?:<[^()]*>\\s*)?\\()`).test(text);

/** The name the question uses. `name` is the oracle's name for the site (the member the edge refers to, or the
 * target's own where the subject records no reference), `target` the linked definition's, `owner` the class when that
 * is a constructor, `coined` whether the subject made the target's name up (it is nowhere in the definition). */
export function shownName(text: string, name: string, target: string, { owner = null as string | null, coined = false } = {}): string {
  if (!CTOR.test(name) && holds(text, name)) return name;
  // `Foo()` linked to `Foo.__init__`: the call names the class. `super().__init__()` names the method; the line may
  // hold both (`super().__init__(Foo())`), and then Foo's edge is the call of Foo, as in oracle/forward.ts.
  if (owner && CTOR.test(target) && (constructs(text, owner) || (holds(text, owner) && !new RegExp(`\\b${reLit(target)}\\s*\\(`).test(text)))) return owner;
  return coined && name === target ? UNNAMED : name;
}
/** How that name shows at the site. A function of the question alone, so one question has one form. */
export function formOf(text: string, shown: string): Form {
  if (shown === UNNAMED) return 'unnamed';
  if (holds(text, shown)) return 'named';
  if (CTOR.test(shown)) return 'constructor';
  return /^__\w+__$/.test(shown) ? 'implicit' : 'off-line';
}

/** Sample sizes: `n` shared over the repositories in proportion to each one's unjudged share, which is its
 * weight in the macro average; at least `min` in each, at most every edge there. */
export function allocate(strata: { judged: number; frame: number }[], n: number, min: number): number[] {
  const w = strata.map((s) => (s.frame ? s.frame / (s.judged + s.frame) : 0));
  const total = w.reduce((a, b) => a + b, 0);
  return strata.map((s, i) => Math.min(s.frame, Math.max(min, total ? Math.ceil((n * w[i]) / total - 1e-9) : 0)));
}

interface Edge { reason: string; form: Form; target: string; sharedLine: boolean; rank: string; question: string }
const suffix = (subject: string) => (subject === 'codegraph' ? '' : `-${subject}`);
/** codegraph keeps no snapshot file in a run: read its database from a copy, since opening it in place writes beside it. */
function codegraphSnapshot(dir: string, hash: (file: string) => void): Snapshot {
  const store = path.join(dir, 'repo', '.codegraph');
  const bad = sandbox.vet(store); if (bad) throw new Error(bad);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-unjudged-db-'));
  try {
    fs.mkdirSync(path.join(tmp, '.codegraph'));
    for (const f of ['codegraph.db', 'codegraph.db-wal']) {
      const from = path.join(store, f);
      if (f.endsWith('-wal') && !(fs.existsSync(from) && fs.statSync(from).size)) continue;
      hash(from);
      fs.writeFileSync(path.join(tmp, '.codegraph', f), fs.readFileSync(from));
    }
    return codegraph.snapshot(tmp);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
const splitAt = (s: string) => { const i = s.lastIndexOf(':'); return [s.slice(0, i), Number(s.slice(i + 1))] as const; };

/** Draw the sample from a finished run. Reads tables.json for which repositories the headline averages, and each
 * subject's out.json and snapshot; throws when out.json does not give the counts the tables show. */
export function drawSample(runDir: string, { seed = '258', n = 100, min = 10 } = {}) {
  if (!Number.isInteger(n) || n < 1 || !Number.isInteger(min) || min < 1) throw new Error(`--n and --min must be whole numbers of at least 1, got ${n} and ${min}`);
  const work = path.join(runDir, 'work');
  const inputs: Record<string, string> = {};
  const read = (rel: string) => { const b = fs.readFileSync(path.join(runDir, rel)); inputs[rel] = sha256(b); return JSON.parse(b.toString('utf8')); };
  const tables = read('tables.json');
  const subjects = Object.keys(tables.subjects).filter((s) => tables.subjects[s].callSite).sort();
  if (!subjects.length) throw new Error(`${runDir}/tables.json names no subject with a call-site score`);
  const hash = (file: string) => { inputs[path.relative(runDir, file)] = sha256(fs.readFileSync(file)); };
  const languageOf = new Map<string, string>(subjects.flatMap((s) => tables.subjects[s].rows.map((r) => [r.repo, r.language] as [string, string])));
  const repos = tables.averagedRepos.filter((r) => !tables.diagnostic[languageOf.get(r)]).sort();
  const frame = {
    schema: 'graph-assay/unjudged-frame@1', method: 'labels/UNJUDGED.md', run: path.basename(path.resolve(runDir)), spec: tables.spec, corpus: tables.corpus,
    seed, n, min, repos, leftOut: {} as Record<string, string>, subjects: {} as Record<string, Record<string, any>>, items: 0, itemsSha256: '', inputs,
  };
  for (const s of subjects) for (const r of [...languageOf.keys()].sort()) if (!repos.includes(r)) {
    frame.leftOut[`${s} ${r}`] = tables.diagnostic[languageOf.get(r)] ? `diagnostic language (${languageOf.get(r)})` : 'not averaged in the tables';
  }
  interface Question { repo: string; site: string; name: string; form: Form; linked: Map<string, SnapshotNode>; same: () => Map<string, SnapshotNode> }
  const questions = new Map<string, Question>();
  const strata = new Map<string, { repo: string; edges: Edge[]; f: ReturnType<typeof forward> }[]>(subjects.map((s) => [s, []]));
  for (const repo of repos) {
    const src = path.resolve(work, `w-${repo}`, 'repo');
    const texts = new Map<string, string[]>(); const sourceHash = new Map<string, string>();
    const linesOf = (file: string) => {
      if (!texts.has(file)) { const b = fs.readFileSync(path.join(src, file)); sourceHash.set(file, sha256(b)); texts.set(file, b.toString('utf8').split('\n')); }
      return texts.get(file)!;
    };
    const runs = subjects.flatMap((subject) => {
      const row = tables.subjects[subject].rows.find((r) => r.repo === repo);
      // the headline has no precision here, so neither has the estimate
      const why = !row ? 'no row in the tables' : row.failed ? 'the run failed' : row.siteLines === false ? 'no site lines' : !row.fwd.strict[1] ? 'no judged edge' : null;
      if (why) { frame.leftOut[`${subject} ${repo}`] = why; return []; }
      const rel = path.join('work', `w-${repo}${suffix(subject)}`);
      const out = read(path.join(rel, 'out.json'));
      const f = forward(out);
      if (f.strict.join() !== row.fwd.strict.join() || f.unaligned !== row.fwd.unaligned) throw new Error(`${rel}/out.json gives ${f.strict} strict and ${f.unaligned} unaligned, the tables ${row.fwd.strict} and ${row.fwd.unaligned}: not the run the tables show`);
      const unjudged = (out.sites ?? []).filter((s) => forwardClass(s.key) === 'unaligned');
      if (unjudged.length !== f.unaligned) throw new Error(`${rel}/out.json lists ${unjudged.length} of its ${f.unaligned} unaligned edges: run the oracle with ORACLE_ALLSITES`);
      const dir = path.join(runDir, rel); const snapFile = path.join(dir, 'snapshot.json');
      let snap: Snapshot;
      if (fs.existsSync(snapFile)) { hash(snapFile); snap = loadSnapshot(snapFile); } else snap = codegraphSnapshot(dir, hash);
      return [{ subject, f, sites: out.sites, unjudged, nodes: snap.nodes.filter((x) => x.kind !== 'file') }];
    });
    // Every subject starts a definition at the same line, so `file:start` is one definition for all of them.
    const at = (x: SnapshotNode) => `${x.file}:${x.start}`;
    const full = (x: SnapshotNode) => x.qname ?? x.name;
    const classes = new Map<string, SnapshotNode[]>(); const byName = new Map<string, SnapshotNode[]>(); const inFile = new Map<string, SnapshotNode[]>();
    const push = (m: Map<string, SnapshotNode[]>, k: string, x: SnapshotNode) => { const l = m.get(k); if (l) l.push(x); else m.set(k, [x]); };
    for (const { nodes } of runs) for (const x of nodes) if (CALLABLE_KINDS.has(x.kind)) {
      if (CLASS_KINDS.has(x.kind)) push(classes, x.file, x);
      push(byName, x.name, x); push(inFile, `${x.file}|${x.name}`, x);
    }
    const ownerOf = (x: SnapshotNode) => (CTOR.test(x.name) ? (classes.get(x.file) ?? []).filter((c) => c.start <= x.start && x.start <= c.end)
      .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0] ?? null : null);
    const textOf = (x: SnapshotNode) => linesOf(x.file).slice(x.start - 1, x.end).join('\n');
    const SIGNATURE = (x: SnapshotNode) => { const t = textOf(x); return new RegExp(`^\\s*(?:(?:export|default|declare|async|public|private|protected|static|abstract|override)\\s+)*(?:function\\s*)?${reLit(x.name)}\\s*[<(]`).test(t) && !/\}\s*;?\s*$/.test(t); };
    /** The one definition SPEC §4 makes of it: a constructor's class, the implementation of an overload's stub, the
     * implementation beside a declaration file. */
    const canon = (x: SnapshotNode): SnapshotNode => {
      const owner = ownerOf(x); if (owner) return canon(owner);
      const named = inFile.get(`${x.file}|${x.name}`) ?? [];
      if (x.file.endsWith('.py')) {
        const impl = unstub({ lang: 'python', repo: src, candidates: named.map((c) => ({ file: c.file, line: c.start })) }, at(x));
        return impl === at(x) ? x : named.find((c) => at(c) === impl) ?? { ...x, start: splitAt(impl)[1] };
      }
      const decl = /^(.*)\.d\.([mc]?)ts$/.exec(x.file);
      if (decl) return (inFile.get(`${decl[1]}.${decl[2]}js|${x.name}`) ?? []).find((c) => full(c) === full(x)) ?? x;
      if (/\.[mc]?tsx?$/.test(x.file) && SIGNATURE(x)) return named.filter((c) => full(c) === full(x) && c.start > x.start).sort((a, b) => a.start - b.start).find((c) => !SIGNATURE(c)) ?? x;
      return x;
    };
    // Lines where one subject starts several definitions: an answer is a line, so it cannot say which of them.
    const shared = new Set<string>();
    for (const { nodes } of runs) {
      const first = new Map<string, string>();
      for (const x of nodes) if (CALLABLE_KINDS.has(x.kind) && !ownerOf(x)) { if ((first.get(at(x)) ?? x.name) !== x.name) shared.add(at(x)); else first.set(at(x), x.name); }
    }
    for (const { subject, f, sites, unjudged, nodes } of runs) {
      const nodeAt = new Map(nodes.map((x) => [`${x.file}:${full(x)}:${x.start}`, x]));
      /** A site record's question, and the definition its edge claims there. */
      const claim = (s: { site: string; name: string; target: string }) => {
        const node = nodeAt.get(s.target);
        if (!node) throw new Error(`${repo}: the edge at ${s.site} links ${s.target}, which its subject's snapshot does not hold`);
        const [file, line] = splitAt(s.site); const text = linesOf(file)[line - 1] ?? '';
        const name = shownName(text, s.name, node.name, { owner: ownerOf(node)?.name ?? null, coined: !holds(textOf(node), node.name) });
        const id = `u:${repo}:${s.site}:${name}`; const to = canon(node);
        if (!questions.has(id)) {
          questions.set(id, { repo, site: s.site, name, form: formOf(text, name), linked: new Map(), same: () => new Map((name === UNNAMED ? [] : byName.get(name) ?? []).map(canon).map((x) => [at(x), x])) });
        }
        const q = questions.get(id)!; if (!q.linked.has(at(to))) q.linked.set(at(to), to);
        return { id, form: q.form, target: at(to) };
      };
      for (const s of sites) claim(s); // judged edges too: what they link is a candidate
      const seen = new Map<string, number>();
      const edges = unjudged.map((s) => ({ s, c: claim(s) })).sort((a, b) => (`${a.c.id}|${a.s.target}` < `${b.c.id}|${b.s.target}` ? -1 : 1)).map(({ s, c }): Edge => {
        // The rank holds no subject, so subjects that need the same question tend to draw it together.
        const k = seen.get(c.id) ?? 0; seen.set(c.id, k + 1);
        return { reason: s.key.split('|')[0], form: c.form, target: c.target, sharedLine: shared.has(c.target), question: c.id, rank: sha256(`${seed}|${c.id}|${k}`) };
      }).sort((a, b) => (a.rank < b.rank ? -1 : 1));
      strata.get(subject)!.push({ repo, edges, f });
    }
    // one hash over the source files that decided a name, a form or a target
    inputs[path.join('work', `w-${repo}`, 'repo')] = sha256([...sourceHash].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([f, h]) => `${h}  ${f}\n`).join(''));
  }
  const count = (edges: Edge[], k: 'reason' | 'form') => Object.fromEntries([...new Set(edges.map((e) => e[k]))].sort().map((v) => [v, edges.filter((e) => e[k] === v).length]));
  const drawn = new Map<string, { subject: string; target: string; reason: string; sharedLine?: true }[]>();
  for (const [subject, list] of strata) {
    const sizes = allocate(list.map((s) => ({ judged: s.f.strict[1], frame: s.edges.length })), n, min);
    frame.subjects[subject] = {};
    list.forEach((s, i) => {
      const picked = s.edges.slice(0, sizes[i]);
      for (const e of picked) {
        if (!drawn.has(e.question)) drawn.set(e.question, []);
        drawn.get(e.question)!.push({ subject, target: e.target, reason: e.reason, ...(e.sharedLine ? { sharedLine: true as const } : {}) });
      }
      frame.subjects[subject][s.repo] = {
        language: languageOf.get(s.repo), judged: s.f.strict[1], match: s.f.match, unaligned: s.edges.length, noSiteLine: s.f.unjudgeable - s.f.unaligned,
        sampled: picked.length, sharedLine: s.edges.filter((e) => e.sharedLine).length, reason: count(s.edges, 'reason'), form: count(s.edges, 'form'),
      };
    });
  }
  const items = [...drawn].flatMap(([id, edges]) => {
    const q = questions.get(id)!; const [file, line] = splitAt(q.site);
    const byHash = (keys: string[]) => keys.map((k) => ({ k, h: sha256(`${seed}|${id}|${k}`) })).sort((a, b) => (a.h < b.h ? -1 : 1)).map(({ k }) => k);
    const targets = [...new Set(edges.map((e) => e.target))].sort(); const same = q.same();
    const others = [...byHash([...q.linked.keys()].filter((k) => !targets.includes(k))), ...byHash([...same.keys()].filter((k) => !q.linked.has(k)))];
    // A drawn edge's target is always a candidate: with more of them than letters, the question is asked in parts.
    return Array.from({ length: Math.ceil(targets.length / MAX_CANDIDATES) }, (_, p) => {
      const own = targets.slice(p * MAX_CANDIDATES, (p + 1) * MAX_CANDIDATES); const keys = [...own, ...others].slice(0, MAX_CANDIDATES);
      return {
        id: p ? `${id}#${p + 1}` : id, lang: languageOf.get(q.repo), repo: `w-${q.repo}/repo`, site: { file, line, name: q.name }, form: q.form,
        candidates: [...keys].sort().map((k) => { const x = q.linked.get(k) ?? same.get(k)!; return { file: x.file, line: x.start, kind: x.kind }; }),
        meta: { target: q.repo, truncated: keys.length < targets.length + others.length, edges: edges.filter((e) => own.includes(e.target)) },
      };
    });
  }).map((q) => ({ q, r: sha256(`${seed}|${q.id}`) })).sort((a, b) => (a.r < b.r ? -1 : 1)).map(({ q }) => q); // an order that says nothing of subject, repository or stratum
  const jsonl = items.map((i) => `${JSON.stringify(i)}\n`).join('');
  frame.items = items.length; frame.itemsSha256 = sha256(jsonl);
  return { items, jsonl, frame };
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k: string, d: string) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] ?? '' : d; };
  const seed = opt('--seed', '258'); const n = Number(opt('--n', '100')); const min = Number(opt('--min', '10'));
  const [runDir, outDir] = args;
  if (args.length !== 2 || !seed || args.some((a) => a.startsWith('--'))) { console.error('usage: sample-unjudged.ts <run dir> <out dir> [--seed 258] [--n 100] [--min 10]'); process.exit(2); }
  const [itemsFile, frameFile] = ['items.jsonl', 'frame.json'].map((f) => path.join(outDir, f));
  const there = [itemsFile, frameFile].find((f) => fs.existsSync(f));
  if (there) { console.error(`${there} exists: a drawn sample is never replaced`); process.exit(2); }
  const { jsonl, frame } = drawSample(runDir, { seed, n, min });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(itemsFile, jsonl);
  fs.writeFileSync(frameFile, `${JSON.stringify(frame, null, 2)}\n`);
  for (const [s, repos] of Object.entries(frame.subjects)) for (const [r, c] of Object.entries(repos)) console.error(`${s} ${r}: ${c.sampled} of ${c.unaligned} unaligned edges${c.noSiteLine ? ` (${c.noSiteLine} more without a line)` : ''}`);
  for (const [k, why] of Object.entries(frame.leftOut)) console.error(`${k}: left out, ${why}`);
  console.error(`${frame.items} questions -> ${itemsFile}`);
}
