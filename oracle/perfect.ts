#!/usr/bin/env node
// Scores a graph made from a Rust index itself (#368): every call with a certain answer is an edge, with its column and its
// full path, so the scorer must find each one and call each one right. What it does not is a fault of the scorer's rules.
// The graph also has an edge at each place that must stay unscored: a call without a certain answer, `Point { x }`, `m!(..)`.
//
// Usage: node oracle/perfect.ts <index.scip or .json> <repo> [--wrong N] [--no-columns]
//   --wrong N: the Nth right edge goes to another function; exactly that edge must be lost.
// Prints one line of counts per track. Exit 1 unless all is as it must be.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadScip } from '../lib/scip.ts';
import { SNAPSHOT_SCHEMA, writeSnapshot } from '../lib/snapshot.ts';
import { createContext, repoFiles } from './context.ts';
import { forward } from './forward.ts';
import { missing } from './missing.ts';
import { certainAnswers, codeOf, isCalled, NO_ANSWER } from './rust-index.ts';
import { defName, scipKind } from './symbols.ts';

type Node = { id: string; kind: string; language: string; name: string; qname: string; file: string; start: number; end: number };
type Options = { wrong?: number; columns?: boolean };

/** The path that a name ends, as the line has it: `x.f`, `<P as T>::f`, `Any::<i32>::f`, with the name's own type arguments (`f::<i32>`). */
function pathAt(line: string, start: number, end: number): string {
  const back = (i: number) => { while (i > 0 && /\s/.test(line[i - 1])) i--; return i; };
  let from = start;
  for (let i = start; ;) {
    if (line.slice(i - 2, i) === 'r#') { i -= 2; from = i; }
    i = back(i);
    if (line.slice(i - 2, i) === '::') i = back(i - 2); else if (line[i - 1] === '.') i = back(i - 1); else break;
    if (line[i - 1] === '>') { // up to its `<`, past the `>` of `->`
      let depth = 0;
      do { i--; if (line[i] === '>' && line[i - 1] !== '-') depth++; else if (line[i] === '<') depth--; } while (i > 0 && depth > 0);
      if (line.slice(i - 2, i) === '::') i -= 2;
      from = i;
    }
    const word = i; while (/[\w\x80-\xff]/.test(line[i - 1] ?? '')) i--;
    if (i < word) from = i; else if (from !== word) break;
  }
  const own = /^::<[^()]*?>(?=\()/.exec(line.slice(end))?.[0] ?? '';
  return line.slice(from, end) + own;
}

/** The graph, and how many of its edges are right and how many must stay unscored. */
export function perfectGraph(index: any, repo: string, { wrong = 0, columns = true }: Options = {}) {
  certainAnswers(index, repo, new Set(repoFiles(repo)));
  const nodes: Node[] = []; const edges: any[] = []; const files: any[] = [];
  const node = (kind: string, name: string, file: string, start: number, end: number): Node => {
    const n = { id: String(nodes.length), kind, language: 'rust', name, qname: name, file, start, end }; nodes.push(n); return n;
  };
  const at = (line: number, column: number) => line * 2 ** 26 + column;
  const span = (r: number[]) => [at(r[0], r[1]), r.length === 4 ? at(r[2], r[3]) : at(r[0], r[2])];
  const lastLine = (r: number[]) => (r.length === 4 ? r[2] : r[0]) + 1;
  const isDef = (o: any) => ((o.symbol_roles ?? 0) & 1) === 1;

  const read = new Map<string, { text: string[]; code: string[]; file: Node; callers: { from: number; to: number; node: Node }[]; off: Map<number, Node> }>();
  const defined = new Map<string, Node>(); const named = new Map<string, Node[]>();
  for (const d of index.documents) {
    const file = d.relative_path; const bytes = fs.readFileSync(path.join(repo, file));
    const text = bytes.toString('latin1').split('\n'); const code = codeOf(bytes).split('\n');
    files.push({ path: file, language: 'rust' });
    const here = { text, code, file: node('file', file, file, 1, text.length), callers: [], off: new Map() }; read.set(file, here);
    const parameters = new Set((d.symbols ?? []).filter((s) => s.kind === 37 || s.kind === 44).map((s) => s.symbol)); // SCIP's `Parameter` and `SelfParameter`
    for (const o of d.occurrences ?? []) {
      if (!isDef(o)) continue;
      const kind = scipKind(o.symbol); const [l, a] = o.range; const token = Buffer.from(text[l].slice(a, o.range.at(-1)), 'latin1').toString();
      const range = o.enclosing_range?.length ? o.enclosing_range : o.range;
      if (kind === 'local') { // a closure with a name: a tool can have a node for it, as a target and as a caller
        if (parameters.has(o.symbol)) continue;
        const [bound] = code.slice(l, l + 7).join(' ').slice(o.range.at(-1)).split(/\blet\b/);
        if (!/^\s*(?::.*)?=[\s&]*(?:mut\s+|async\s+|move\s+)*\|/.test(bound)) continue;
        const n = node('function', token, file, l + 1, l + 1); defined.set(`${file} ${o.symbol}`, n);
        const end = code[l].lastIndexOf(';'); if (end > 0) here.callers.push({ from: at(l, o.range.at(-1)), to: at(l, end), node: n });
        continue;
      }
      const is = kind === 'method' ? 'function' : kind === 'type' ? 'struct' : kind === 'term' ? 'constant' : /[!:]$/.test(o.symbol) ? 'macro' : null;
      if (!is) continue;
      const n = node(is, token, file, l + 1, lastLine(range)); defined.set(o.symbol, n);
      if (kind === 'method') (named.get(token) ?? named.set(token, []).get(token)).push(n);
      if (kind === 'method' || (kind === 'term' && /\b(?:const|static)\s+(?:mut\s+)?$/.test(code[l].slice(0, a)))) { const [from, to] = span(range); here.callers.push({ from, to, node: n }); }
    }
  }

  /** The function around a line that the index does not have, since a `#[cfg]` switched it off. */
  const switchedOff = (file: string, line: number): Node | null => {
    const { code, off } = read.get(file);
    for (let l = line; l >= 0 && l > line - 200; l--) {
      const m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:const|unsafe|async)\s+)*fn\s+(?:r#)?(\w+)/.exec(code[l]);
      if (m) return off.get(l) ?? off.set(l, node('function', m[1], file, l + 1, line + 3)).get(l);
    }
    return null;
  };
  let right = 0; let unscored = 0; let none = 0; let moved: string | null = null;
  for (const d of index.documents) {
    const file = d.relative_path; const { text, code, file: whole, callers } = read.get(file);
    for (const o of d.occurrences ?? []) {
      if (isDef(o)) continue;
      const [l, a] = o.range; const z = o.range.at(-1); const silent = o.symbol === NO_ANSWER; const kind = scipKind(o.symbol);
      const target = silent ? defined.get(o.was) ?? (named.get(defName(o.was)) ?? [])[0] : defined.get(kind === 'local' ? `${file} ${o.symbol}` : o.symbol);
      const called = isCalled(code, l, z); if (silent && called) none++;
      if (!target) continue;
      const isRight = !silent && called && (kind === 'method' || kind === 'local');
      const isNot = (silent && called) || (kind === 'type' && /^\s*[({]/.test(code[l].slice(z))) || /[!:]$/.test(o.symbol);
      if (!isRight && !isNot) continue;
      const here = callers.filter((c) => c.from <= at(l, a) && at(l, a) <= c.to).sort((x, y) => (x.to - x.from) - (y.to - y.from))[0]?.node
        ?? (called ? switchedOff(file, l) : null) ?? whole; // `impl Point {` names a type, and is in no function
      const ref = Buffer.from(pathAt(text[l], a, z), 'latin1').toString();
      let to = target;
      if (isRight && ++right === wrong) { to = nodes.find((n) => n.kind === 'function' && n.name !== target.name); moved = `${file}:${l + 1} ${target.name} -> ${to.name}`; }
      if (isNot) unscored++;
      edges.push({ src: here.id, dst: to.id, kind: kind === 'type' ? 'instantiates' : 'calls', line: l + 1, col: columns ? a : null, ref, provenance: null });
    }
  }
  const snapshot = { schema: SNAPSHOT_SCHEMA, subject: { name: 'perfect' }, files, nodes, edges, unresolved: [],
    capabilities: { siteLines: true, siteColumns: columns, columnEncoding: columns ? 'utf8' : null, unresolved: true, provenance: true } };
  // each call that the reader left without an answer is counted under one of its reasons
  if (none !== Object.values<number>(index.noAnswer).reduce((n, x) => n + x, 0)) throw new Error(`${none} calls have no answer, and the reader counted ${JSON.stringify(index.noAnswer)}`);
  return { snapshot, right, unscored, moved };
}

/** What the scorer says of a graph on both tracks, each edge and each call by itself. */
export function scoreGraph(snapshot: object, scipFile: string, repo: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-perfect-')); const log = console.log;
  try {
    const file = path.join(dir, 'snapshot.json'); writeSnapshot(file, snapshot as any);
    const context = (isMissing: boolean) => createContext({ repo, scipFile, lang: 'rust', missing: isMissing, redact: false, allSites: true, show: 0, disabled: new Set(), exclude: '', snapshot: file });
    console.log = () => {};
    const f = context(false); const of = forward(f); const m = context(true); const calls = missing(m); const pairs: any = calls.extra.pairs;
    return { edges: f.allSites, calls: m.allSites, pairs, edgeCounts: of.buckets, callCounts: calls.buckets, total: calls.total, skipped: { ...f.skipped, ...m.skipped }, notCalls: f.skipped['rust-not-a-call'] ?? 0, noAnswer: f.certain.noAnswer };
  } finally { console.log = log; fs.rmSync(dir, { recursive: true, force: true }); }
}

/** The scores of the perfect graph on both tracks, and what is not as it must be. */
export function scorePerfect(scipFile: string, repo: string, options: Options = {}) {
  const { snapshot, right, unscored, moved } = perfectGraph(loadScip(scipFile, repo), repo, options);
  const { edges, calls, pairs, edgeCounts, callCounts, total, skipped, notCalls, noAnswer } = scoreGraph(snapshot, scipFile, repo);
  const sum = (b: Record<string, number>, is: (key: string) => boolean) => Object.entries(b).reduce((n, [k, v]) => n + (is(k) ? v : 0), 0);
  // without columns, `mean: mean(x)` holds the name twice, and the edge can be either's
  const isOk = (k: string) => k.startsWith('ok|') || (options.columns === false && k.startsWith('ok-other-column|'));
  const ok = sum(edgeCounts, isOk); const unaligned = sum(edgeCounts, (k) => /^(?:no-scip-ref|scip-local-undefined|outside-scip)\b/.test(k));
  const found = sum(callCounts, (k) => k.startsWith('missing|found|'));
  const counts = { right, unscored, ok, wrong: sum(edgeCounts, () => true) - ok - unaligned, unaligned, notCalls,
    calls: total, found, pairs: pairs.oracle, matched: pairs.matched, disagrees: pairs.subjectOnly.oracleDisagrees, silent: pairs.subjectOnly.oracleSilent, callerUnknown: pairs.callerUnknown };
  const lost = moved ? 1 : 0;
  const good = counts.ok === right - lost && counts.wrong === lost && counts.unaligned + counts.notCalls === unscored
    && found === total - lost && total === right && pairs.oracle - pairs.matched <= lost && counts.disagrees <= lost;
  const odd = [...edges.filter((s) => !isOk(s.key) && !/^(?:no-scip-ref|scip-local-undefined|outside-scip)/.test(s.key)), ...calls.filter((s) => !s.key.startsWith('missing|found|'))];
  return { good, counts, moved, odd, skipped, noAnswer };
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2); const n = args.indexOf('--wrong'); const wrong = n >= 0 ? Number(args.splice(n, 2)[1]) : 0;
  const columns = !args.includes('--no-columns'); const [scipFile, repo] = args.filter((a) => a !== '--no-columns');
  if (!scipFile || !repo || !Number.isInteger(wrong)) { console.error('Usage: node oracle/perfect.ts <index> <repo> [--wrong N] [--no-columns]'); process.exit(2); }
  const { good, counts, moved, odd, skipped, noAnswer } = scorePerfect(scipFile, path.resolve(repo), { wrong, columns });
  if (moved) console.log(`moved: ${moved}`);
  console.log(JSON.stringify(counts)); console.log(`skipped ${JSON.stringify(skipped)} no answer ${JSON.stringify(noAnswer)}`);
  for (const s of odd.slice(0, 12)) console.log(`  ${s.site} ${s.name} ${s.key} ${s.target ?? ''}`);
  console.log(good ? 'ok' : 'NOT as it must be'); process.exit(good ? 0 : 1);
}
