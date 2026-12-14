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
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';
import { forward, forwardClass } from '../lib/scores.ts';
import { loadSnapshot } from '../lib/snapshot.ts';
import * as codegraph from '../lib/subjects/codegraph.ts';
import type { Snapshot, SnapshotNode } from '../lib/types.ts';

/** Candidates per question: letters A..U, so that V is free for "no such call" (UNJUDGED.md §4). */
export const MAX_CANDIDATES = 21;
/** What a question calls a target that has no name in the source. */
export const UNNAMED = 'a function without a name';
export const FORMS = ['named', 'constructor', 'unnamed', 'implicit', 'off-line'] as const;
export type Form = typeof FORMS[number];

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const CTOR = /^(__init__|constructor|__new__)$/;
const CLASS_KINDS = new Set(['class', 'struct', 'interface']);
const CALLABLE_KINDS = new Set(['function', 'method', ...CLASS_KINDS]);
const reLit = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const holds = (text: string, name: string) => new RegExp(`(?<![\\w$])${reLit(name)}(?![\\w$])`).test(text);

/** How the called name shows at the site, and the name the question uses. `name` is the oracle's name for the
 * site (the member the edge refers to), `target` the linked definition's own, `owner` the class around it. */
export function shown(text: string, name: string, target: string, owner: string | null): { name: string; form: Form } {
  if (/^<?anonymous(_\d+)*>?$/.test(target)) return { name: UNNAMED, form: 'unnamed' };
  // `Foo()` linked to `Foo.__init__`: the call names the class. `super().__init__()` names the method.
  if (CTOR.test(target) && owner && holds(text, owner) && !new RegExp(`\\b${reLit(target)}\\s*\\(`).test(text)) return { name: owner, form: 'constructor' };
  if (holds(text, name)) return { name, form: 'named' };
  return { name, form: /^__\w+__$/.test(name) ? 'implicit' : 'off-line' };
}

/** Sample sizes: `n` shared over the repositories in proportion to each one's unjudged share, which is its
 * weight in the macro average; at least `min` in each, at most every edge there. */
export function allocate(strata: { judged: number; frame: number }[], n: number, min: number): number[] {
  const w = strata.map((s) => (s.frame ? s.frame / (s.judged + s.frame) : 0));
  const total = w.reduce((a, b) => a + b, 0);
  return strata.map((s, i) => Math.min(s.frame, Math.max(min, total ? Math.ceil((n * w[i]) / total - 1e-9) : 0)));
}

interface Edge { reason: string; form: Form; name: string; site: string; target: string; rank: string; question: string }
const suffix = (subject: string) => (subject === 'codegraph' ? '' : `-${subject}`);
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
  const languageOf = new Map<string, string>(subjects.flatMap((s) => tables.subjects[s].rows.map((r) => [r.repo, r.language] as [string, string])));
  const repos = tables.averagedRepos.filter((r) => !tables.diagnostic[languageOf.get(r)]).sort();
  const questions = new Map<string, any>();
  const frame = {
    schema: 'graph-assay/unjudged-frame@1', method: 'labels/UNJUDGED.md', run: path.basename(path.resolve(runDir)), spec: tables.spec, corpus: tables.corpus,
    seed, n, min, repos, leftOut: {} as Record<string, string>, subjects: {} as Record<string, Record<string, any>>, items: 0, itemsSha256: '', inputs,
  };
  const strata = new Map<string, { repo: string; judged: number; edges: Edge[]; row: any }[]>(subjects.map((s) => [s, []]));
  for (const repo of repos) {
    const src = path.join(work, `w-${repo}`, 'repo');
    const texts = new Map<string, string[]>();
    const lineText = (file: string, line: number) => {
      if (!texts.has(file)) texts.set(file, fs.readFileSync(path.join(src, file), 'utf8').split('\n'));
      return texts.get(file)![line - 1] ?? '';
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
      const snap: Snapshot = fs.existsSync(snapFile) ? loadSnapshot(snapFile) : codegraph.snapshot(path.join(dir, 'repo'));
      return [{ subject, f, sites: out.sites, unjudged, nodes: snap.nodes.filter((x) => x.kind !== 'file') }];
    });
    // Every subject starts a definition at the same line, so `file:start` is one definition for all of them.
    const classes = new Map<string, SnapshotNode[]>(); const byName = new Map<string, SnapshotNode[]>();
    const push = (m: Map<string, SnapshotNode[]>, k: string, x: SnapshotNode) => { const l = m.get(k); if (l) l.push(x); else m.set(k, [x]); };
    for (const { nodes } of runs) for (const x of nodes) {
      if (CLASS_KINDS.has(x.kind)) push(classes, x.file, x);
      if (CALLABLE_KINDS.has(x.kind)) push(byName, x.name, x);
    }
    const classAt = (file: string, line: number) => (classes.get(file) ?? []).filter((c) => c.start <= line && line <= c.end)
      .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0] ?? null;
    /** A site record's question and the definition its edge claims there. */
    const claim = (nodeAt: Map<string, SnapshotNode>, s: { site: string; name: string; target: string }) => {
      const node = nodeAt.get(s.target);
      if (!node) throw new Error(`${repo}: the edge at ${s.site} links ${s.target}, which its subject's snapshot does not hold`);
      const cls = CTOR.test(node.name) ? classAt(node.file, node.start) : null;
      const [file, line] = splitAt(s.site);
      const q = shown(lineText(file, line), s.name, node.name, cls?.name ?? null);
      // SPEC §4: a constructor and its class are one callee; the question lists the class when it names one.
      const to = cls && !CTOR.test(q.name) ? cls : node;
      return { ...q, id: `u:${repo}:${s.site}:${q.name}`, file, line, target: `${to.file}:${to.start}`, node: to };
    };
    const claims = new Map<string, Map<string, SnapshotNode>>(); // question -> the definitions any subject links there
    const drawn = runs.map(({ subject, f, sites, unjudged, nodes }) => {
      const nodeAt = new Map(nodes.map((x) => [`${x.file}:${x.qname ?? x.name}:${x.start}`, x]));
      for (const s of sites) {
        const c = claim(nodeAt, s);
        if (!claims.has(c.id)) claims.set(c.id, new Map());
        claims.get(c.id)!.set(c.target, c.node);
      }
      const seen = new Map<string, number>();
      const edges = unjudged.map((s) => ({ s, c: claim(nodeAt, s) })).sort((a, b) => (`${a.c.id}|${a.s.target}` < `${b.c.id}|${b.s.target}` ? -1 : 1)).map(({ s, c }): Edge => {
        // The rank holds no subject, so subjects that need the same question tend to draw it together.
        const k = seen.get(c.id) ?? 0; seen.set(c.id, k + 1);
        return { reason: s.key.split('|')[0], form: c.form, name: c.name, site: s.site, target: c.target, question: c.id, rank: sha256(`${seed}|${c.id}|${k}`) };
      }).sort((a, b) => (a.rank < b.rank ? -1 : 1));
      return { subject, f, edges };
    });
    for (const d of drawn) {
      strata.get(d.subject)!.push({ repo, judged: d.f.strict[1], edges: d.edges, row: d.f });
      for (const e of d.edges) if (!questions.has(e.question)) {
        const [file, line] = splitAt(e.site);
        const linked = claims.get(e.question)!;
        const same = new Map((e.form === 'unnamed' ? [] : byName.get(e.name) ?? []).map((x) => [`${x.file}:${x.start}`, x]));
        const rest = [...same.keys()].filter((k) => !linked.has(k)).sort((a, b) => (sha256(`${seed}|${e.question}|${a}`) < sha256(`${seed}|${e.question}|${b}`) ? -1 : 1));
        const keys = [...[...linked.keys()].sort(), ...rest];
        if (linked.size > MAX_CANDIDATES) throw new Error(`${e.question}: ${linked.size} linked definitions, at most ${MAX_CANDIDATES}`);
        questions.set(e.question, {
          id: e.question, lang: languageOf.get(repo), repo: `w-${repo}/repo`, site: { file, line, name: e.name }, form: e.form,
          candidates: keys.slice(0, MAX_CANDIDATES).sort().map((k) => { const x = linked.get(k) ?? same.get(k)!; return { file: x.file, line: x.start, kind: x.kind, name: x.name }; }),
          meta: { target: repo, truncated: keys.length > MAX_CANDIDATES, edges: [] as any[] },
        });
      }
    }
  }
  const count = (edges: Edge[], k: 'reason' | 'form') => Object.fromEntries([...new Set(edges.map((e) => e[k]))].sort().map((v) => [v, edges.filter((e) => e[k] === v).length]));
  for (const [subject, list] of strata) {
    const sizes = allocate(list.map((s) => ({ judged: s.judged, frame: s.edges.length })), n, min);
    frame.subjects[subject] = {};
    list.forEach((s, i) => {
      const picked = s.edges.slice(0, sizes[i]);
      for (const e of picked) questions.get(e.question).meta.edges.push({ subject, target: e.target, reason: e.reason });
      frame.subjects[subject][s.repo] = {
        language: languageOf.get(s.repo), judged: s.judged, match: s.row.match, unaligned: s.edges.length, noSiteLine: s.row.unjudgeable - s.row.unaligned,
        sampled: picked.length, reason: count(s.edges, 'reason'), form: count(s.edges, 'form'),
      };
    });
  }
  // In an order that says nothing of the subject, the repository or the stratum.
  const items = [...questions.values()].filter((q) => q.meta.edges.length).map((q) => ({ q, r: sha256(`${seed}|${q.id}`) })).sort((a, b) => (a.r < b.r ? -1 : 1)).map(({ q }) => q);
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
