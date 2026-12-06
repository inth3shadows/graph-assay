#!/usr/bin/env node
// Answer track (#135 §4; frozen with answers/PREREGISTRATION.md): ask one subject every question of the preregistered sample through its own scriptable
// surface (no LLM, no network: the adapter's sandbox), twice, and record what came back mapped to
// the subject's own snapshot nodes (made from the same index by index.ts).
//
// Usage: node answers/ask.ts <subject> <sample.json> <scratch dir> <out.json>
//
// Surfaces (installed builds, defaults kept except depth 1 where the default is transitive):
//   codegraph            `callers|callees <name> --file <file>` (text, as the MCP tool returns; default limit 20)
//   code-graph-rag       `graph resolve <name>`, then `graph callers|callees <qualified name>` (JSON, depth 1 default)
//   codebase-memory-mcp  `cli trace_path --function-name <name> --direction inbound|outbound --depth 1` (tree text;
//                        default depth is 3, include-tests false, limit 100, max-output-tokens 3200)
//   code-review-graph    `query callers_of|callees_of <name>` (JSON)
// Ambiguity: where the surface asks to disambiguate, the candidate in F's file nearest F's line is
// taken (else the first), as an agent with the file open would; the extra call is counted.
// A private TS name (`#x`) the surface does not find is asked again without the `#`.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SUBJECTS } from '../lib/subjects/index.ts';
import { loadSnapshot } from '../lib/snapshot.ts';

const [tool, sampleFile, scratch, outFile] = process.argv.slice(2);
const s = SUBJECTS[tool];
if (!s || !outFile) { console.error('usage: ask.ts <subject> <sample.json> <scratch dir> <out.json>'); process.exit(2); }
const build = s.defaultBuild();
const sample = JSON.parse(fs.readFileSync(sampleFile, 'utf8'));
const ENV = tool === 'codegraph' ? { CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_WATCH: '1', NO_COLOR: '1' } : {};

const results = [];
// ASK_REPOS=a,b limits the run to those repos (runs split per repo, merged by score.ts); ASK_ONCE=1 asks each
// question once (no stability check), for the slower surfaces on a loaded host.
const only = (process.env.ASK_REPOS ?? '').split(',').filter(Boolean);
const ONCE = process.env.ASK_ONCE === '1';
const repos = [...new Set<string>(sample.items.map((q) => q.repo))].filter((r) => !only.length || only.includes(r));
for (const repo of repos) {
  const base = path.join(scratch, tool, repo);
  const dir = path.join(base, 'repo'); const home = path.join(base, 'home');
  const snap = loadSnapshot(path.join(base, 'snapshot.json'));
  const nodes = snap.nodes.filter((n) => n.kind !== 'file');
  const byId = new Map(snap.nodes.map((n) => [n.id, n]));
  const byFile = new Map<string, any[]>();
  for (const n of nodes) (byFile.get(n.file) ?? byFile.set(n.file, []).get(n.file)).push(n);
  const bare = (nm: string) => nm.replace(/^#/, '');
  /** the node named `name` in `file` whose span holds `line` (smallest), else the one starting nearest it */
  const nodeAt = (file: string, name: string, line: number) => {
    const list = (byFile.get(file) ?? []).filter((n) => bare(n.name) === bare(name));
    const holding = list.filter((n) => n.start <= line && line <= n.end).sort((a, b) => (a.end - a.start) - (b.end - b.start));
    return holding[0] ?? list.sort((a, b) => Math.abs(a.start - line) - Math.abs(b.start - line))[0] ?? null;
  };
  // qualified name -> snapshot id, for surfaces that answer with their own qualified names
  const qnToId = new Map<string, string>();
  if (tool === 'code-graph-rag') {
    const ex = JSON.parse(fs.readFileSync(path.join(dir, '.graph-assay/export.json'), 'utf8'));
    for (const n of ex.nodes) if (n.properties?.qualified_name) qnToId.set(n.properties.qualified_name, String(n.node_id));
  } else if (tool === 'codebase-memory-mcp') {
    const db = new DatabaseSync(path.join(dir, '.graph-assay/cbm.db'), { readOnly: true });
    for (const r of db.prepare('SELECT id, label, qualified_name, file_path FROM nodes').all() as any[]) qnToId.set(r.qualified_name, r.label === 'File' || r.label === 'Module' ? `file:${r.file_path}` : String(r.id));
    db.close();
  }
  const run = (args: string[]) => {
    const r = s.index(dir, build, { home, args, env: ENV, timeoutMs: 120_000 });
    return { status: r.status, out: (r.stdout ?? '').split(dir).join('<ROOT>'), err: r.status === 0 ? '' : r.output.split(dir).join('<ROOT>').slice(-600), ms: r.ms };
  };
  const pick = <T>(cands: T[], file: (c: T) => string, line: (c: T) => number, q) => {
    const here = cands.filter((c) => file(c) === q.file).sort((a, b) => Math.abs(line(a) - q.line) - Math.abs(line(b) - q.line));
    return here[0] ?? cands[0];
  };
  const asNode = (id: string | null | undefined) => (id == null ? null : id.startsWith('file:') ? { id, file: id.slice(5), kind: 'file', name: path.basename(id.slice(5)), start: 1, end: 1 } : byId.get(id) ?? null);

  // One ask: {calls, ms, raw, target (snapshot node the answer is about), items [{node, label}], rows, total, truncated, ambiguous, error}
  function ask(q, dirn: 'callers' | 'callees') {
    const a: any = { calls: 0, ms: 0, raw: [], items: [], rows: 0, total: null, truncated: false, ambiguous: false, error: null, target: null };
    const call = (args: string[]) => { const r = run(args); a.calls++; a.ms += r.ms; a.raw.push(r.out || r.err); return r; };
    const names = q.name.startsWith('#') ? [q.name, bare(q.name)] : [q.name];
    if (tool === 'codegraph') {
      let r; let text = '';
      for (const nm of names) { r = call([dirn, nm, '--file', q.file]); text = r.out; if (!/not found/.test(text)) break; }
      if (r.status !== 0 || /Symbol ".*" not found/.test(text)) { a.error = r.status !== 0 ? `status ${r.status}` : 'not found'; return a; }
      a.ambiguous = /distinct definitions/.test(text);
      // blocks: a header per definition, then `kind  name [rel]` / `  file:line` pairs
      const lines = text.split('\n'); const blocks = []; let cur = null; let pending = null;
      const top = /\((\d+)(?: of (\d+))?\):?\s*$/.exec(lines.find((l) => /^(Callers|Callees) of/.test(l)) ?? '');
      for (const l of lines) {
        const h = /^(\S+) (.+?) \((\w+)\) — (.+):(\d+)(?: \((\d+)(?: of (\d+))?\))?:?\s*$/.exec(l);
        if (h) { cur = { name: h[2].split('::').pop(), file: h[4], line: Number(h[5]), shown: h[6] ? Number(h[6]) : null, total: h[7] ? Number(h[7]) : null, items: [] }; blocks.push(cur); continue; }
        const it = /^(\S+)\s{2,}(.+?)(?: \[(\w+)\])?\s*$/.exec(l);
        if (it && cur) { pending = { kind: it[1], name: it[2], rel: it[3] ?? null }; continue; }
        // `  file:line` or `  file:l1, l2, +N more` (one caller, several sites)
        const loc = /^ {2}([^\s:]+):(\d+)(?:, .*)?\s*$/.exec(l);
        if (loc && pending && cur) { cur.items.push({ ...pending, file: loc[1], line: Number(loc[2]) }); pending = null; }
      }
      const b = pick(blocks, (x) => x.file, (x) => x.line, q);
      if (!b) { a.error = 'no definition block'; return a; }
      a.target = nodeAt(b.file, b.name, b.line)?.id ?? null;
      a.rows = b.items.length;
      a.total = b.total ?? (blocks.length === 1 && top ? Number(top[2] ?? top[1]) : b.shown ?? b.items.length);
      a.truncated = a.total > a.rows;
      for (const x of b.items) a.items.push({ node: x.kind === 'file' ? `file:${x.file}` : nodeAt(x.file, x.name, x.line)?.id ?? null, label: `${x.kind} ${x.name} ${x.file}:${x.line}${x.rel ? ` [${x.rel}]` : ''}` });
    } else if (tool === 'codebase-memory-mcp') {
      const dir1 = dirn === 'callers' ? 'inbound' : 'outbound';
      const tp = (fn: string) => call(['cli', 'trace_path', '--function-name', fn, '--project', 'graph-assay', '--direction', dir1, '--depth', '1']);
      let r; let fn = null;
      for (const nm of names) { r = tp(nm); fn = nm; if (!/function not found/.test(r.out + r.err)) break; }
      let text = r.out.trim();
      if (text.startsWith('{')) {
        let j; try { j = JSON.parse(text); } catch { a.error = 'unparsed JSON'; return a; }
        if (j.status === 'ambiguous') {
          a.ambiguous = true;
          const c = pick(j.suggestions, (x: any) => x.file_path, (x: any) => byId.get(qnToId.get(x.qualified_name))?.start ?? 0, q);
          fn = c.qualified_name; r = tp(fn); text = r.out.trim();
        }
      }
      if (r.status !== 0 || text.startsWith('{')) { a.error = /function not found/.test(r.out + r.err) ? 'not found' : `status ${r.status}: ${text.slice(0, 200)}`; return a; }
      const head = /^function: (.+)$/m.exec(text)?.[1];
      const tid = qnToId.get(head) ?? null;
      // a bare name cbm resolved itself: the one node of that name it has, if unique
      a.target = tid ?? (() => { const c = nodes.filter((n) => bare(n.name) === bare(head ?? '')); return c.length === 1 ? c[0].id : null; })();
      a.total = Number(/_total: (\d+)/.exec(text)?.[1] ?? NaN);
      let prefix = ''; let inRows = false;
      for (const l of text.split('\n')) {
        if (/^(callers|callees): \d+/.test(l)) { inRows = true; continue; }
        if (!inRows) continue;
        const g = /^(\S.*):$/.exec(l);
        if (g) { prefix = g[1] === '""' ? '' : g[1]; continue; }
        const row = /^ {2}(\S+) (\d+)$/.exec(l);
        if (row) { const qn = prefix ? `${prefix}.${row[1]}` : row[1]; a.items.push({ node: qnToId.get(qn) ?? null, label: `${qn} hop ${row[2]}` }); }
      }
      a.rows = a.items.length;
      a.truncated = Number.isFinite(a.total) && a.total > a.rows;
    } else if (tool === 'code-review-graph') {
      const pat = dirn === 'callers' ? 'callers_of' : 'callees_of';
      let r; let j;
      for (const nm of names) { r = call(['query', pat, nm, '--repo', dir]); try { j = JSON.parse(r.out); } catch { j = null; } if (j?.status !== 'not_found' && j?.status !== 'error') break; }
      if (j?.status === 'ambiguous') {
        a.ambiguous = true;
        const rel = (p: string) => p.replace(/^<ROOT>\//, '');
        const c = pick(j.disambiguation ?? j.candidates, (x: any) => rel(x.file_path), (x: any) => x.line_start, q);
        r = call(['query', pat, c.qualified_name.replace('<ROOT>', dir), '--repo', dir]);
        try { j = JSON.parse(r.out); } catch { j = null; }
      }
      if (!j || j.status !== 'ok') { a.error = j ? `${j.status}: ${(j.summary ?? j.error ?? '').slice(0, 160)}` : `status ${r.status}: unparsed`; return a; }
      const relq = (x: string) => x.replace(/^<ROOT>\//, '');
      a.target = byId.has(relq(j.target)) ? relq(j.target) : null;
      a.total = (j.result_count ?? 0) + (j.results_omitted ?? 0);
      for (const x of j.results ?? []) {
        const id = relq(x.qualified_name);
        a.items.push({ node: byId.has(id) ? id : (x.kind === 'File' ? `file:${relq(x.file_path)}` : null), label: `${x.kind} ${id}${x.call_site ? ` @${x.call_site.line}` : ''}` });
      }
      a.rows = a.items.length; a.truncated = (j.results_omitted ?? 0) > 0;
    } else if (tool === 'code-graph-rag') {
      let r; let list = [];
      for (const nm of names) { r = call(['graph', 'resolve', nm, '--repo-path', '.']); try { list = JSON.parse(r.out); } catch { list = []; } if (list.length) break; }
      if (!list.length) { a.error = `not found (status ${r.status})`; return a; }
      a.ambiguous = list.length > 1;
      const fnRows = list.filter((x) => x.label === 'Function' || x.label === 'Method');
      const c = pick(fnRows.length ? fnRows : list, (x: any) => x.path, (x: any) => x.start_line, q);
      a.target = qnToId.get(c.qualified_name) ?? null;
      r = call(['graph', dirn, c.qualified_name, '--repo-path', '.']);
      let rows; try { rows = JSON.parse(r.out); } catch { a.error = `status ${r.status}: unparsed`; return a; }
      a.rows = rows.length;
      // one row per call site: the distinct definitions are the answer
      const seen = new Set();
      for (const x of rows) {
        if (seen.has(x.qualified_name)) continue; seen.add(x.qualified_name);
        a.items.push({ node: qnToId.get(x.qualified_name) ?? null, label: `${x.label} ${x.qualified_name} (${x.resolution})`, resolution: x.resolution });
      }
      a.total = a.items.length;
    }
    a.items = a.items.map((x) => ({ ...x, n: asNode(x.node) }));
    return a;
  }

  for (const q of sample.items.filter((x) => x.repo === repo)) {
    for (const dirn of ['callers', 'callees'] as const) {
      const a1 = ask(q, dirn); const a2 = ONCE ? null : ask(q, dirn);
      const stable = a2 ? JSON.stringify(a1.raw) === JSON.stringify(a2.raw) : null;
      const tn = asNode(a1.target);
      results.push({ id: q.id, repo, dirn, stable, ...a1, raw: a1.raw.map((t) => t.slice(0, 3000)), targetNode: tn ? { id: tn.id, name: tn.name, file: tn.file, start: tn.start, end: tn.end, kind: tn.kind } : null,
        items: a1.items.map((x) => ({ label: x.label, resolution: x.resolution, node: x.n ? { id: x.n.id, name: x.n.name, file: x.n.file, start: x.n.start, end: x.n.end, kind: x.n.kind } : null })) });
      console.log(`${tool} ${q.id} ${dirn}: rows ${a1.rows}, items ${a1.items.length}, total ${a1.total}${a1.truncated ? ' TRUNC' : ''}${a1.ambiguous ? ' AMBIG' : ''}${a1.error ? ` ERROR ${a1.error}` : ''}${stable === false ? ' UNSTABLE' : ''}`);
    }
  }
}
fs.writeFileSync(outFile, JSON.stringify({ tool, version: s.version?.(build) ?? null, sample: path.basename(sampleFile), results }, null, 1));
