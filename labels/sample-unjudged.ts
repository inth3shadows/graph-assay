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
import { repoPath } from '../lib/scip.ts';
import { forward, forwardClass } from '../lib/scores.ts';
import { loadSnapshot } from '../lib/snapshot.ts';
import { SPEC_VERSION, sameMajor } from '../lib/spec.ts';
import * as codegraph from '../lib/subjects/codegraph.ts';
import { runDir as tabledRun, workSuffix } from '../lib/subjects/names.ts';
import type { Snapshot, SnapshotNode } from '../lib/types.ts';
import { graphSha256 } from '../oracle/graph-digest.ts';

/** Candidates per question: letters A..U, so that V is free for "no such call" (UNJUDGED.md §4). */
export const MAX_CANDIDATES = 21;
/** The draw the method fixes (UNJUDGED.md §3). */
export const DRAW = { schema: 'graph-assay/unjudged-frame@1', method: 'labels/UNJUDGED.md', seed: '258', n: 100, min: 10 };
/** What a question calls a target whose name is not in the source. */
export const UNNAMED = 'a function without a name';
export const FORMS = ['named', 'constructor', 'unnamed', 'implicit', 'off-line'] as const;
export type Form = typeof FORMS[number];

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const CTOR = /^(__init__|constructor|__new__)$/;
const CLASS_KINDS = new Set(['class', 'struct', 'interface']);
const CALLABLE_KINDS = new Set(['function', 'method', ...CLASS_KINDS]);
/** Kinds an answer naming a line could mean. */
const DEFINED_KINDS = new Set([...CALLABLE_KINDS, 'variable', 'constant', 'property', 'field']);
const TYPESCRIPT = /\.[mc]?tsx?$/;
const reLit = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const holds = (text: string, name: string) => new RegExp(`(?<![\\w$])${reLit(name)}(?![\\w$])`).test(text);
/** `Owner(...)`, `mod.Owner(...)`, `new Owner`, `Owner<T>(...)`, `Owner[T](...)`. */
const constructs = (text: string, owner: string) => new RegExp(`(?<![\\w$])(?:new\\s+(?:[\\w$]+\\.)*${reLit(owner)}(?![\\w$])|${reLit(owner)}\\s*(?:(?:<[^()]*>|\\[[^()]*\\])\\s*)?\\()`).test(text);

/** The name the question uses. `name` is the oracle's name for the site (the member the edge refers to, or the
 * target's own where the subject records no reference), `target` the linked definition's, `owner` the class when that
 * is a constructor, `twins` whether another class has the owner's name, `coined` whether the subject made the target's name
 * up (it is nowhere in the definition). */
export function shownName(text: string, name: string, target: string, { owner = null as string | null, twins = false, coined = false } = {}): string {
  // An edge to a constructor: the line and the class decide, not the name the subject recorded, so every subject's edge to it
  // gets the same question. `Foo()` linked to `Foo.__init__` is the call of Foo, also in `super().__init__(Foo())`, as in
  // oracle/forward.ts. Any other line is asked which constructor it runs: the class is not named (`cls()`, `Derived()` linked
  // to the one it inherits), only mentioned (`x: Foo = make()`), or `Foo` can be another class of that name. drawSample marks
  // every edge on a question about a constructor by its own name unread: which constructor a line runs has no answer one
  // question can pin down (`raise B from C()`, `B(C())`, `super().__init__()`).
  if (owner && CTOR.test(target)) return constructs(text, owner) && !twins ? owner : target;
  if (!CTOR.test(name) && holds(text, name)) return name;
  return coined && name === target ? UNNAMED : name;
}
/** How that name shows at the site. A function of the question alone, so one question has one form. */
export function formOf(text: string, shown: string): Form {
  if (shown === UNNAMED) return 'unnamed';
  if (holds(text, shown)) return 'named';
  if (CTOR.test(shown)) return 'constructor';
  return /^__\w+__$/.test(shown) ? 'implicit' : 'off-line';
}

/** Why no edge on a question about this name is ever read, whatever it links (UNJUDGED.md §4): no known-answer case qualifies a
 * labeller on a function without a name, nor on a constructor by its own name. Null for any other name. */
export const neverRead = (name: string) => (name === UNNAMED ? 'unnamed' as const : CTOR.test(name) ? 'constructor' as const : null);

/** Sample sizes: `n` shared over the repositories in proportion to each one's unjudged share, which is its
 * weight in the macro average; at least `min` in each, at most every edge there. */
export function allocate(strata: { judged: number; frame: number }[], n: number, min: number): number[] {
  const w = strata.map((s) => (s.frame ? s.frame / (s.judged + s.frame) : 0));
  const total = w.reduce((a, b) => a + b, 0);
  return strata.map((s, i) => Math.min(s.frame, Math.max(min, total ? Math.ceil((n * w[i]) / total - 1e-9) : 0)));
}

/** Where Python's `@overload` set of the definition at `start` ends, by the oracle's rule (oracle/context.ts, SPEC §4): its
 * implementation's `def`, the first one of the name after the stub at its indentation and in its block that is no stub; the
 * last stub where there is none (a Protocol). Null for a definition that is no stub. Lines count from 1. */
export function overloadEnd(lines: string[], start: number, name: string): number | null {
  const isDef = new RegExp(`^(\\s*)(?:async\\s+)?def\\s+${reLit(name)}\\b`);
  const indent = (t: string) => /^\s*/.exec(t)![0].length;
  const isStub = (l: number) => {
    const at = indent(lines[l - 1]);
    for (let i = l - 2; i >= 0; i--) {
      const t = lines[i];
      if (!t.trim() || /^\s*#/.test(t) || indent(t) > at) continue;
      if (indent(t) < at || !/^\s*[@)\]}]/.test(t)) return false;
      if (/^\s*@(?:[\w.]+\.)?overload\b/.test(t)) return true;
    }
    return false;
  };
  let l = start; // a span may start at a decorator
  while (l <= lines.length && !isDef.test(lines[l - 1])) { if (/^\s*(?:async\s+)?(?:def|class)\b/.test(lines[l - 1])) return null; l++; }
  if (l > lines.length || !isStub(l)) return null;
  const at = indent(lines[l - 1]); let last = l;
  for (let i = l + 1; i <= lines.length; i++) {
    const t = lines[i - 1];
    if (!t.trim() || /^\s*#/.test(t)) continue;
    if (indent(t) < at) break;
    if (indent(t) === at && isDef.test(t)) { if (!isStub(i)) return i; last = i; }
  }
  return last;
}

/** Why an edge's answer cannot be read, known before any label (UNJUDGED.md §4). */
export const UNREAD = ['shared-line', 'constructor', 'unnamed', 'typescript'] as const;
type Unread = typeof UNREAD[number];
interface Edge { reason: string; form: Form; target: string; unread: Unread | null; rank: string; question: string }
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
const RESCORE = 'rescore the run, then cut its tables again (labels/UNJUDGED.md §3)';
const splitAt = (s: string) => { const i = s.lastIndexOf(':'); return [s.slice(0, i), Number(s.slice(i + 1))] as const; };

/** Draw the sample from a finished run. Reads tables.json for which repositories the headline averages, and each
 * subject's out.json and snapshot from the directory the tables read; throws when out.json does not give the counts
 * the tables show, or when a digest or anything else says the run is not the one behind them (UNJUDGED.md §3). */
export function drawSample(runDir: string, { seed = DRAW.seed, n = DRAW.n, min = DRAW.min } = {}) {
  if (!Number.isInteger(n) || n < 1 || !Number.isInteger(min) || min < 1) throw new Error(`--n and --min must be whole numbers of at least 1, got ${n} and ${min}`);
  const work = path.join(runDir, 'work');
  const inputs: Record<string, string> = {};
  const read = (rel: string) => { const b = fs.readFileSync(path.join(runDir, rel)); inputs[rel] = sha256(b); return JSON.parse(b.toString('utf8')); };
  const tables = read('tables.json');
  if (!sameMajor(tables.spec, SPEC_VERSION)) throw new Error(`tables.json is scored under ${tables.spec ?? 'no recorded spec'}, not ${SPEC_VERSION}'s major: rescore the run, then cut its tables again`);
  if (tables.split === 'heldout' && !tables.canonical) throw new Error('held-out tables that are not canonical (SPEC §10) are not drawn from');
  const subjects = Object.keys(tables.subjects).filter((s) => tables.subjects[s].callSite).sort();
  if (!subjects.length) throw new Error(`${runDir}/tables.json names no subject with a call-site score`);
  const hash = (file: string) => { inputs[path.relative(runDir, file)] = sha256(fs.readFileSync(file)); };
  const languageOf = new Map<string, string>(subjects.flatMap((s) => tables.subjects[s].rows.map((r) => [r.repo, r.language] as [string, string])));
  const repos = tables.averagedRepos.filter((r) => !tables.diagnostic[languageOf.get(r)]).sort();
  const ts = repos.find((r) => languageOf.get(r) === 'typescript');
  if (ts) throw new Error(`${ts}: the method has no rule yet for TypeScript's overload signatures and declaration files (labels/UNJUDGED.md §2)`);
  const sourceHashes: (() => void)[] = []; // written once the questions are built: building them reads sources too
  const frame = {
    schema: DRAW.schema, method: DRAW.method, run: path.basename(path.resolve(runDir)), spec: tables.spec, corpus: tables.corpus,
    seed, n, min, repos, leftOut: {} as Record<string, string>, subjects: {} as Record<string, Record<string, any>>, items: 0, itemsSha256: '', inputs,
  };
  for (const s of subjects) for (const r of [...languageOf.keys()].sort()) if (!repos.includes(r)) {
    frame.leftOut[`${s} ${r}`] = tables.diagnostic[languageOf.get(r)] ? `diagnostic language (${languageOf.get(r)})` : 'not averaged in the tables';
  }
  interface Question { repo: string; site: string; name: string; form: Form; linked: Map<string, SnapshotNode>; same: () => Map<string, SnapshotNode> }
  const questions = new Map<string, Question>();
  const copyOf = new Map<string, string>(); // repository -> the copy its questions quote, relative to the work dir
  const strata = new Map<string, { repo: string; edges: Edge[]; f: ReturnType<typeof forward> }[]>(subjects.map((s) => [s, []]));
  for (const repo of repos) {
    const runs = subjects.flatMap((subject) => {
      const row = tables.subjects[subject].rows.find((r) => r.repo === repo);
      // the headline has no precision here, so neither has the estimate
      const why = !row ? 'no row in the tables' : row.failed ? 'the run failed' : row.siteLines === false ? 'no site lines' : !row.fwd.strict[1] ? 'no judged edge' : null;
      if (why) { frame.leftOut[`${subject} ${repo}`] = why; return []; }
      const other = row.spec?.find((s) => !sameMajor(s, SPEC_VERSION));
      if (!row.spec || other !== undefined) throw new Error(`${repo}: ${subject}'s results are scored under ${other ?? 'no recorded spec'}, not ${SPEC_VERSION}'s major: rescore the run, then cut its tables again`);
      const { dir: found, halfFinished } = tabledRun(work, repo, subject);
      if (!found) throw new Error(halfFinished ? `${repo}: ${subject}'s run is half-finished: ${path.basename(halfFinished)}` : `${repo}: no run of ${subject} in ${work}`);
      const rel = path.join('work', path.basename(found));
      const results = [['out.json', row.inputs?.forward], ['out-missing.json', row.inputs?.missing]].map(([f, tabled]) => {
        const file = path.join(rel, f); const json = read(file);
        if (!tabled) throw new Error(`${repo}: the tables do not record which ${f} of ${subject} they were cut from: ${RESCORE}`);
        if (inputs[file] !== tabled) throw new Error(`${file} is not the file the tables were cut from: ${RESCORE}`);
        if (!json.graphSha256) throw new Error(`${file} does not record the graph it was scored on: ${RESCORE}`);
        return { file, json };
      });
      const out = results[0].json;
      const f = forward(out);
      if (f.strict.join() !== row.fwd.strict.join() || f.unaligned !== row.fwd.unaligned) throw new Error(`${rel}/out.json gives ${f.strict} strict and ${f.unaligned} unaligned, the tables ${row.fwd.strict} and ${row.fwd.unaligned}: not the run the tables show`);
      const unjudged = (out.sites ?? []).filter((s) => forwardClass(s.key) === 'unaligned');
      if (unjudged.length !== f.unaligned) throw new Error(`${rel}/out.json lists ${unjudged.length} of its ${f.unaligned} unaligned edges: run the oracle with ORACLE_ALLSITES`);
      const dir = path.join(runDir, rel); const snapFile = path.join(dir, 'snapshot.json');
      let snap: Snapshot;
      if (fs.existsSync(snapFile)) { hash(snapFile); snap = loadSnapshot(snapFile); } else snap = codegraphSnapshot(dir, hash);
      const graph = graphSha256(snap);
      for (const { file, json } of results) if (json.graphSha256 !== graph) throw new Error(`${file} was not scored on the graph beside it: ${RESCORE}`);
      return [{ subject, dir, f, sites: out.sites, unjudged, nodes: snap.nodes.filter((x) => x.kind !== 'file') }];
    });
    if (!runs.length) continue;
    if (!tables.noiseGate?.[languageOf.get(repo)!]) throw new Error(`the tables do not gate ${languageOf.get(repo)} for oracle noise (SPEC §9): cut them with --noise`);
    // One repository copy, codegraph's, is quoted for every subject. Each ran on its own clone: the text has to be the same there.
    const bases = [...new Set(runs.map(({ subject, dir }) => path.basename(dir).slice(0, -workSuffix(subject).length || undefined)))];
    if (bases.length > 1) throw new Error(`${repo}: the tables' runs are from different directories: ${bases.join(', ')}`);
    const base = path.join(bases[0], 'repo'); const src = path.resolve(work, base); copyOf.set(repo, base);
    if (!fs.existsSync(src)) throw new Error(`${repo}: no repository copy at ${base}`);
    const texts = new Map<string, string[]>(); const sourceHash = new Map<string, string>();
    const linesOf = (file: string) => {
      if (!texts.has(file)) {
        // a file a snapshot names outside the repository is never read: it has no text and no hash (#325)
        const p = repoPath(src, file);
        if (!p) texts.set(file, []);
        else {
          const b = fs.readFileSync(p);
          for (const { dir } of runs) {
            const own = repoPath(path.resolve(dir, 'repo'), file);
            if (!own || !fs.existsSync(own) || !fs.readFileSync(own).equals(b)) throw new Error(`${repo}: ${file} in ${base} is not the file in ${path.basename(dir)}/repo, which the run was made on`);
          }
          sourceHash.set(file, sha256(b)); texts.set(file, b.toString('utf8').split('\n'));
        }
      }
      return texts.get(file)!;
    };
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
    const isTwin = (name: string) => new Set((byName.get(name) ?? []).filter((c) => CLASS_KINDS.has(c.kind)).map(at)).size > 1;
    const textOf = (x: SnapshotNode) => linesOf(x.file).slice(x.start - 1, x.end).join('\n');
    /** The one definition SPEC §4 makes of it: a constructor's class, a Python overload set's implementation. */
    const canon = (x: SnapshotNode): SnapshotNode => {
      const owner = ownerOf(x); if (owner) return owner;
      const end = /\.pyi?$/.test(x.file) && CALLABLE_KINDS.has(x.kind) ? overloadEnd(linesOf(x.file), x.start, x.name) : null;
      if (end === null) return x;
      return (inFile.get(`${x.file}|${x.name}`) ?? []).filter((c) => c.start <= end && end <= c.end).sort((a, b) => b.start - a.start)[0] ?? { ...x, start: end };
    };
    const coined = (x: SnapshotNode) => !holds(textOf(x), x.name);
    const startsAt = runs.map(({ nodes }) => {
      const m = new Map<string, SnapshotNode[]>();
      for (const x of nodes) if (DEFINED_KINDS.has(x.kind) && !ownerOf(x) && !(m.get(at(x)) ?? []).some((c) => full(c) === full(x))) push(m, at(x), x);
      return m;
    });
    /** An answer is a line. Where a subject starts several definitions on the target's, it says which only if the
     * question's name is the target's and no other definition's there. */
    const unread = (to: SnapshotNode, name: string): Unread | null => {
      if (TYPESCRIPT.test(to.file)) return 'typescript';
      const why = neverRead(name); if (why === 'unnamed') return why;
      const picks = (x: SnapshotNode) => name === to.name && x.name === name;
      return startsAt.map((m) => m.get(at(to)) ?? []).some((there) => there.length > 1 && there.filter(picks).length !== 1) ? 'shared-line' : why;
    };
    for (const { subject, f, sites, unjudged, nodes } of runs) {
      const nodeAt = new Map(nodes.map((x) => [`${x.file}:${full(x)}:${x.start}`, x]));
      /** A site record's question, and the definition its edge claims there. */
      const claim = (s: { site: string; name: string; target: string }) => {
        const node = nodeAt.get(s.target);
        if (!node) throw new Error(`${repo}: the edge at ${s.site} links ${s.target}, which its subject's snapshot does not hold`);
        const [file, line] = splitAt(s.site); const text = linesOf(file)[line - 1] ?? '';
        const owner = ownerOf(node); const name = shownName(text, s.name, node.name, { owner: owner?.name ?? null, twins: !!owner && isTwin(owner.name), coined: coined(node) });
        const id = `u:${repo}:${s.site}:${name}`; const to = canon(node);
        if (!questions.has(id)) {
          questions.set(id, { repo, site: s.site, name, form: formOf(text, name), linked: new Map(), same: () => new Map((name === UNNAMED ? [] : byName.get(name) ?? []).map(canon).map((x) => [at(x), x])) });
        }
        const q = questions.get(id)!; if (!q.linked.has(at(to))) q.linked.set(at(to), to);
        return { id, form: q.form, target: at(to), unread: unread(to, name) };
      };
      for (const s of sites) claim(s); // judged edges too: what they link is a candidate
      const seen = new Map<string, number>();
      const edges = unjudged.map((s) => ({ s, c: claim(s) })).sort((a, b) => (`${a.c.id}|${a.s.target}` < `${b.c.id}|${b.s.target}` ? -1 : 1)).map(({ s, c }): Edge => {
        // The rank holds no subject, so subjects that need the same question tend to draw it together.
        const k = seen.get(c.id) ?? 0; seen.set(c.id, k + 1);
        return { reason: s.key.split('|')[0], form: c.form, target: c.target, unread: c.unread, question: c.id, rank: sha256(`${seed}|${c.id}|${k}`) };
      }).sort((a, b) => (a.rank < b.rank ? -1 : 1));
      strata.get(subject)!.push({ repo, edges, f });
    }
    // one hash over the source files that decided a name, a form, a target or a candidate
    sourceHashes.push(() => { inputs[path.join('work', base)] = sha256([...sourceHash].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([f, h]) => `${h}  ${f}\n`).join('')); });
  }
  const count = (edges: Edge[], k: 'reason' | 'form') => Object.fromEntries([...new Set(edges.map((e) => e[k]))].sort().map((v) => [v, edges.filter((e) => e[k] === v).length]));
  const drawn = new Map<string, { subject: string; target: string; reason: string; unread?: Unread }[]>();
  for (const [subject, list] of strata) {
    const sizes = allocate(list.map((s) => ({ judged: s.f.strict[1], frame: s.edges.length })), n, min);
    frame.subjects[subject] = {};
    list.forEach((s, i) => {
      const picked = s.edges.slice(0, sizes[i]);
      for (const e of picked) {
        if (!drawn.has(e.question)) drawn.set(e.question, []);
        drawn.get(e.question)!.push({ subject, target: e.target, reason: e.reason, ...(e.unread ? { unread: e.unread } : {}) });
      }
      frame.subjects[subject][s.repo] = {
        language: languageOf.get(s.repo), judged: s.f.strict[1], match: s.f.match, unaligned: s.edges.length, noSiteLine: s.f.unjudgeable - s.f.unaligned,
        sampled: picked.length, unread: s.edges.filter((e) => e.unread).length, reason: count(s.edges, 'reason'), form: count(s.edges, 'form'),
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
        id: p ? `${id}#${p + 1}` : id, lang: languageOf.get(q.repo), repo: copyOf.get(q.repo)!, site: { file, line, name: q.name }, form: q.form,
        candidates: [...keys].sort().map((k) => { const x = q.linked.get(k) ?? same.get(k)!; return { file: x.file, line: x.start, kind: x.kind }; }),
        meta: { target: q.repo, truncated: keys.length < targets.length + others.length, edges: edges.filter((e) => own.includes(e.target)) },
      };
    });
  }).map((q) => ({ q, r: sha256(`${seed}|${q.id}`) })).sort((a, b) => (a.r < b.r ? -1 : 1)).map(({ q }) => q); // an order that says nothing of subject, repository or stratum
  for (const write of sourceHashes) write();
  const jsonl = items.map((i) => `${JSON.stringify(i)}\n`).join('');
  frame.items = items.length; frame.itemsSha256 = sha256(jsonl);
  return { items, jsonl, frame };
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k: string, d: string) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] ?? '' : d; };
  const seed = opt('--seed', DRAW.seed); const n = Number(opt('--n', `${DRAW.n}`)); const min = Number(opt('--min', `${DRAW.min}`));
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
