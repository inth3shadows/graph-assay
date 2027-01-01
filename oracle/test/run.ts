#!/usr/bin/env node
// Oracle self-tests. Each case dir holds sources, case.json, and frozen inputs from regen.ts:
// snapshot.json (the subject's graph, snapshot v1) and index.scip.json (decoded SCIP; rust-regen.ts for Rust). The oracle
// runs on those, so these tests pin the oracle's rules, not codegraph's current behavior, and need
// neither codegraph nor the scip binary (hermetic: CI runs them).
//
// Usage: node oracle/test/run.ts [--mutate [--rule=NAME ...]] [--dump] [case ...]
//   case.json: { "lang": "python"|"ts"|"go"|"rust", "mode": "forward"|"missing", "exclude": [path prefixes], "waterfall": {...},
//                "expect": [{ "at": "file:line", "name": "called name", "key": "bucket key prefix" },
//                           { "at": "file:line", "name": "...", "absent": true }] }
//   `key` must prefix the bucket of the site with that name on that line (with "all": true, of every
//   record there, as when several edges share a line); `absent` means the oracle
//   must skip the site (no bucket at all). "times": N, exactly N records there have the key.
//   "skipped": { "<reason>": N } — what the oracle counted as skipped for that reason (a subset of out.json's `skipped`).
//   "pairs" (missing mode, SPEC §3): { "<set>": ["caller -> callee", ...] } — each pair must be in that
//   set of out-missing.json's pairs.sets (oracle, subject, matched, disagrees, silent, decorators); a
//   leading "!" means it must not be. "pairCounts": a subset of the pairs counts (oracle, matched, ...).
//   "recorded": { "file", "callees" }: the callers a real run of the case's program had, one `<file> <line> <qualified name>
//   <callee>` a line (tools/py-signature-check.py run). The oracle's pairs whose callee is one of "callees" must be exactly
//   those, once a frame that is no definition is read as the nearest named scope around it (SPEC §2). "not" names oracle
//   pairs left out of the comparison: files that no Python runs (an unread signature).
//   "dropLines": true runs the case on its snapshot with every edge's site line removed (a subject
//   without site lines, scored on the function-pair track only).
//   "inputs": "<case>" reuses that case's sources and frozen inputs (regen.ts skips such a case).
//   "patch": edits applied to the frozen snapshot at test time, to give the oracle a subject error no
//   real subject makes on the case: { "op": "drop", "at": "file:line", "kind" } removes call edges;
//   { "op": "retarget", "at", "to": NODE } points them at another node; { "op": "add", "from": NODE,
//   "to": NODE, "line", "col"?, "ref"?, "kind"?, "times"?, "provenance"? } adds a call edge, or "times" the same one (of kind `calls` unless
//   "kind", with no column unless "col", 0-based; the target's name stands for the call's text unless "ref"; a guessed one with "provenance");
//   { "op": "span", "node": NODE, "start"?, "end"?, "kind"?, "name"?, "id"? } moves a node's span or changes
//   its kind, name or id (its edges follow), as a subject that starts a decorated definition at its decorator does.
//   NODE is { "name", "kind"?, "start"?, "file"? } and must match exactly one snapshot node (as patched
//   so far); "kind", "start" and "file" narrow a name several nodes share, and an ambiguous NODE fails.
//   "shuffle": N also runs the case on N other orders of the snapshot's nodes (after "patch"): reversed, then
//   N-1 seeded shuffles, the same on every run so a failure reproduces. In the plain pass (also the one --mutate
//   starts with) every order must meet every expectation: a result that follows the snapshot's node order fails
//   (#161). With a rule disabled (--mutate) only the case's own order runs (orders.ts).
// --dump: print every site's bucket per case (for writing expectations), and before each order but the case's own
// its label ("nodes reversed", ...); without --mutate the run then ends.
// --mutate: re-run every case once per rule in the modules oracle.ts imports (each `on('<rule>')`, see rules.ts) with that rule
// disabled. A rule whose removal fails no expectation is untested; the run exits 1 if any is. --rule=NAME (repeatable)
// disables only the rules named (orders-test.ts uses it to count the orders a disabled-rule run tries).
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { forward, missing, pairs } from '../../lib/scores.ts';
import { loadSnapshot } from '../../lib/snapshot.ts';
import { graphSha256 } from '../graph-digest.ts';
import { oracleRules } from './rules.ts';
import { otherOrders, ordersToTry } from './orders.ts';
import * as sandbox from '../../lib/sandbox.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const oracle = path.join(here, '..', 'oracle.ts');
const args = process.argv.slice(2);
const mutate = args.includes('--mutate');
const dump = args.includes('--dump');
const only = args.filter((a) => !a.startsWith('--'));
const picked = args.filter((a) => a.startsWith('--rule=')).map((a) => a.slice('--rule='.length));
if (picked.length && !mutate) { console.error('--rule needs --mutate'); process.exit(2); }
const cases = (only.length ? only : fs.readdirSync(here).filter((n) => fs.existsSync(path.join(here, n, 'case.json')))).sort();
const FROZEN = new Set(['case.json', 'snapshot.json', 'index.scip.json']);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oracle-selftest-'));
// Copy each case's sources once (the oracle reads source lines from them).
const prepared = new Map();
function prepare(name) {
  if (prepared.has(name)) return prepared.get(name);
  const spec = JSON.parse(fs.readFileSync(path.join(here, name, 'case.json'), 'utf8'));
  // "inputs": another case whose sources and frozen inputs this one reuses (with its own patch/expect).
  const dir = path.join(here, spec.inputs ?? name);
  const repo = path.join(work, name);
  fs.cpSync(dir, repo, { recursive: true, filter: (p) => !FROZEN.has(path.basename(p)) });
  let snapshot = path.join(dir, 'snapshot.json');
  const snapshots = [{ label: '', file: snapshot }];
  if (spec.shuffle !== undefined && !(Number.isInteger(spec.shuffle) && spec.shuffle > 0)) throw new Error(`${name}: "shuffle" must be a positive integer`);
  if (spec.dropLines || spec.patch || spec.shuffle) {
    const snap = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
    const node = (q) => {
      const ns = snap.nodes.filter((x) => x.name === q.name && (!q.kind || x.kind === q.kind) && (q.start === undefined || x.start === q.start)
        && (!q.file || x.file === q.file));
      if (!ns.length) throw new Error(`${name}: patch: no node ${JSON.stringify(q)}`);
      if (ns.length > 1) throw new Error(`${name}: patch: ambiguous node ${JSON.stringify(q)} (${ns.length} matches: ${ns.map((x) => `${x.kind} ${x.file}:${x.start}`).join(', ')}; narrow it with "kind", "start" or "file")`);
      return ns[0];
    };
    const at = (e, where) => { const src = snap.nodes.find((x) => x.id === e.src); return `${src.file}:${e.line}` === where; };
    const CALLS = new Set(['calls', 'instantiates']);
    for (const p of spec.patch ?? []) {
      if (p.op === 'drop') snap.edges = snap.edges.filter((e) => !(CALLS.has(e.kind) && at(e, p.at) && (!p.kind || e.kind === p.kind)));
      else if (p.op === 'retarget') for (const e of snap.edges) { if (CALLS.has(e.kind) && at(e, p.at)) e.dst = node(p.to).id; }
      else if (p.op === 'span') {
        if (!p.node) throw new Error(`${name}: patch: span needs "node"`);
        const n = node(p.node);
        if (p.start === undefined && p.end === undefined && p.kind === undefined && p.name === undefined && p.id === undefined) throw new Error(`${name}: patch: span changes nothing`);
        for (const k of ['start', 'end']) if (p[k] !== undefined && !(Number.isInteger(p[k]) && p[k] > 0)) throw new Error(`${name}: patch: span ${k} must be a positive integer`);
        for (const k of ['kind', 'name', 'id']) if (p[k] !== undefined && (typeof p[k] !== 'string' || !p[k])) throw new Error(`${name}: patch: span ${k} must be a non-empty string`);
        if (p.id !== undefined && p.id !== n.id) {
          if (snap.nodes.some((x) => x.id === p.id)) throw new Error(`${name}: patch: span id ${p.id} is another node's`);
          for (const e of snap.edges) { if (e.src === n.id) e.src = p.id; if (e.dst === n.id) e.dst = p.id; }
          for (const u of snap.unresolved ?? []) if (u.src === n.id) u.src = p.id;
          n.id = p.id;
        }
        n.start = p.start ?? n.start; n.end = p.end ?? n.end; n.kind = p.kind ?? n.kind; n.name = p.name ?? n.name;
        if (n.start > n.end) throw new Error(`${name}: patch: span gives ${n.name} start ${n.start} > end ${n.end}`);
      }
      else if (p.op === 'add') for (let i = 0; i < (p.times ?? 1); i++) snap.edges.push({ kind: p.kind ?? 'calls', src: node(p.from).id, dst: node(p.to).id, line: p.line, col: p.col ?? null, provenance: p.provenance ?? null, ref: p.ref ?? p.to.name, resolvedBy: null });
      else throw new Error(`${name}: unknown patch op ${p.op}`);
    }
    if (spec.dropLines) {
      for (const e of snap.edges) { e.line = null; e.col = null; }
      snap.capabilities = { ...snap.capabilities, siteLines: false, siteColumns: false };
    }
    snapshot = path.join(work, `${name}.snapshot.json`);
    fs.writeFileSync(snapshot, JSON.stringify(snap));
    snapshots[0].file = snapshot;
    otherOrders(snap.nodes, spec.shuffle ?? 0).forEach(({ label, nodes }, i) => {
      const file = path.join(work, `${name}.order-${i + 1}.snapshot.json`);
      fs.writeFileSync(file, JSON.stringify({ ...snap, nodes }));
      snapshots.push({ label, file });
    });
  }
  const p = { spec, repo, scip: path.join(dir, 'index.scip.json'), snapshots };
  prepared.set(name, p);
  return p;
}

// Run one case on each of its snapshots (one unless "shuffle"); returns the failed expectations of the order that
// fails most, each prefixed with that order when it is not the snapshot's own. A mutation run tries only the
// snapshot's own order (orders.ts).
function check(name, disable = '') {
  let worst = [];
  for (const { label, file } of ordersToTry<{ label: string, file: string }>(prepare(name).snapshots, !!disable)) {
    if (dump && label) console.log(`  (${label})`);
    const fails = checkOne(name, file, disable).map((f) => (label ? `${label}: ${f}` : f));
    if (fails.length > worst.length) worst = fails;
    if (disable && worst.length) break;
  }
  return worst;
}

// The recorded list of pairs (SPEC §10, v9.6) must add up to every count and every set of short names beside it, in every case.
function pairListProblems(p) {
  if (!Array.isArray(p.list)) return ['pairs.list: not recorded'];
  const of = (...states) => p.list.filter((x) => states.includes(x.state)); const [found, not] = ['decorator-only, found', 'decorator-only, not found'];
  const parts = { oracle: of('matched', 'missed'), subject: of('matched', 'disagrees', 'silent', 'skipped', found), matched: of('matched'), disagrees: of('disagrees'), silent: of('silent'), decorators: of(found, not) };
  const counts = { oracle: p.oracle, subject: p.subject, matched: p.matched, disagrees: p.subjectOnly.oracleDisagrees, silent: p.subjectOnly.oracleSilent, decorators: p.decorators.total };
  const out = Object.keys(parts).filter((k) => parts[k].length !== counts[k] || p.sets[k].length !== counts[k]).map((k) => `pairs.list: ${parts[k].length} ${k}, counted ${counts[k]}`);
  if (of('skipped').length !== p.skipped || of(found).length !== p.decorators.found) out.push(`pairs.list: ${of('skipped').length} skipped and ${of(found).length} found decorator pairs, counted ${p.skipped} and ${p.decorators.found}`);
  if (new Set(p.list.map((x) => `${x.caller}\0${x.callee}`)).size !== p.list.length) out.push('pairs.list: a pair twice');
  if (p.list.some((x) => Object.keys(x).join() !== 'caller,callee,state' || !x.caller || !x.callee)) out.push('pairs.list: a pair without its symbols or state');
  // a full SCIP symbol has spaces between its scheme, package and descriptors; a short name has none
  if (p.list.some((x) => !(x.caller.startsWith('file:') || x.caller.includes(' ')) || !x.callee.includes(' '))) out.push('pairs.list: a short name in place of a symbol');
  const keys = p.list.map((x) => `${x.caller}\0${x.callee}`); if (keys.some((k, i) => i && keys[i - 1] >= k)) out.push('pairs.list: not in the order of its symbols');
  return out;
}

// SPEC §2: the caller a recorded frame stands for. `<lambda>`, `<genexpr>` and `<generic parameters of X>` are no
// definitions, so each stands for the nearest named scope around it, and the module for its file.
function recordedPairs(file: string): string[] {
  return fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => {
    const m = /^(\S+) \d+ (.+) (\S+)$/.exec(l); if (!m) throw new Error(`${file}: not a recorded call: ${l}`);
    const scopes = m[2].replace(/<generic parameters of [^>]*>/g, '<generic>').split('.').filter((s) => !s.startsWith('<'));
    return `${scopes.at(-1) ?? `file:${m[1]}`} -> ${m[3]}`;
  });
}

// Run one case on one snapshot; returns the list of failed expectations.
function checkOne(name, snapshot, disable) {
  const { spec, repo, scip } = prepare(name);
  const out = path.join(work, `${name}.out.json`);
  const r = spawnSync(process.execPath, [oracle, repo, scip, out], {
    encoding: 'utf8', maxBuffer: 64 << 20,
    env: { ...process.env, NODE_NO_WARNINGS: '1', ORACLE_ALLSITES: '1', ORACLE_SHOW: '0', ORACLE_REDACT: '',
      ORACLE_LANG: ['python', 'go', 'rust'].includes(spec.lang) ? spec.lang : '', ORACLE_MODE: spec.mode === 'missing' ? 'missing' : '', ORACLE_DISABLE: disable, ORACLE_SNAPSHOT: snapshot, ORACLE_EXCLUDE_FILE: '', ORACLE_EXCLUDE: (spec.exclude ?? []).join(',') },
  });
  if (r.status !== 0) return [`oracle exited ${r.status}: ${r.stderr.trim().split('\n').slice(-2).join(' | ')}`];
  const result = JSON.parse(fs.readFileSync(out, 'utf8'));
  const sites = result.sites;
  if (dump) for (const s of sites) console.log(`  ${s.site.padEnd(22)} ${s.name.padEnd(16)} ${s.key}`);
  if (dump && result.pairs) { const { sets, list, ...counts } = result.pairs; console.log(`  pairs ${JSON.stringify(counts)}`); for (const [k, v] of Object.entries<string[]>(sets ?? {})) console.log(`  pairs.${k}: ${v.join(' | ')}`); }
  const fails = [];
  // SPEC §10: the hash is of the snapshot as it was given, whatever a rule reads differently in it
  if (result.graphSha256 !== graphSha256(loadSnapshot(snapshot))) fails.push('graphSha256: not the hash of the snapshot');
  // `waterfall`: expected SPEC §7 file counts (a subset of out.json's waterfall)
  for (const [k, v] of Object.entries(spec.waterfall ?? {})) if (result.waterfall?.[k] !== v) fails.push(`waterfall.${k}: expected ${v}, got ${result.waterfall?.[k]}`);
  for (const [k, v] of Object.entries(spec.skipped ?? {})) if ((result.skipped?.[k] ?? 0) !== v) fails.push(`skipped.${k}: expected ${v}, got ${result.skipped?.[k] ?? 0}`);
  if (result.pairs) fails.push(...pairListProblems(result.pairs));
  // what the tables read a result with: it throws on a reason that it has no class for
  if (!disable) try { if (spec.mode === 'missing') { missing(result); pairs(result); } else forward(result); } catch (e) { fails.push(`lib/scores.ts: ${e.message}`); }
  for (const [set, want] of Object.entries<string[]>(spec.pairs ?? {})) {
    const have = new Set(result.pairs?.sets?.[set] ?? []);
    for (const w of want) {
      const neg = w.startsWith('!'); const p = neg ? w.slice(1) : w;
      if (have.has(p) === neg) fails.push(`pairs.${set}: ${neg ? 'unexpected' : 'missing'} ${p}`);
    }
  }
  if (spec.recorded) {
    const want = new Set(recordedPairs(path.join(here, name, spec.recorded.file)));
    const have = new Set<string>((result.pairs?.sets?.oracle ?? []).filter((p: string) => spec.recorded.callees.includes(p.split(' -> ')[1]) && !(spec.recorded.not ?? []).includes(p)));
    for (const p of want) if (!have.has(p)) fails.push(`recorded: ${p} is not an oracle pair`);
    for (const p of have) if (!want.has(p)) fails.push(`recorded: the oracle has ${p}, the run did not`);
  }
  for (const [k, v] of Object.entries(spec.pairCounts ?? {})) if (JSON.stringify(result.pairs?.[k]) !== JSON.stringify(v)) fails.push(`pairs.${k}: expected ${JSON.stringify(v)}, got ${JSON.stringify(result.pairs?.[k])}`);
  for (const x of spec.expect) {
    const hits = sites.filter((s) => s.site === x.at && s.name === x.name);
    if (x.absent) { if (hits.length) fails.push(`${x.at} ${x.name}: expected skipped, got ${hits.map((h) => h.key).join(', ')}`); continue; }
    // "all": every record at that site and name must have the key (several edges can share a line).
    const matches = (h) => h.key.startsWith(x.key) && (!x.scip || h.scip === x.scip);
    if (x.times !== undefined) {
      const found = hits.filter(matches).length;
      if (found !== x.times) fails.push(`${x.at} ${x.name}: expected ${x.times} of ${x.key}, got ${found} (${hits.map((h) => h.key).join(', ') || 'nothing'})`);
      continue;
    }
    if (x.all ? !hits.length || !hits.every(matches) : !hits.some(matches)) {
      const got = hits.map((h) => x.scip ? `${h.key} (${h.scip})` : h.key).join(', ');
      fails.push(`${x.at} ${x.name}: expected ${x.key}${x.scip ? ` (${x.scip})` : ''}, got ${got || 'nothing'}`);
    }
  }
  return fails;
}

// SPEC §10: a redacted result carries counts only, so it has no list of pairs and no set of names, whatever else is asked for.
function redactedPairs(name) {
  const { spec, repo, scip, snapshots } = prepare(name); const out = path.join(work, `${name}.redacted.json`);
  const r = spawnSync(process.execPath, [oracle, repo, scip, out], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', ORACLE_ALLSITES: '1', ORACLE_SHOW: '0',
    ORACLE_REDACT: '1', ORACLE_LANG: spec.lang, ORACLE_MODE: 'missing', ORACLE_DISABLE: '', ORACLE_SNAPSHOT: snapshots[0].file, ORACLE_EXCLUDE_FILE: '', ORACLE_EXCLUDE: '' } });
  if (r.status !== 0) return [`redacted: oracle exited ${r.status}`];
  const { pairs } = JSON.parse(fs.readFileSync(out, 'utf8'));
  return [...(pairs?.oracle > 0 ? [] : ['redacted: no pair counts']), ...['list', 'sets'].filter((k) => k in (pairs ?? {})).map((k) => `redacted: pairs.${k} is recorded`)];
}

let failed = 0;
try {
  for (const name of cases) {
    const fails = check(name);
    const sp = prepare(name).spec;
    const n = sp.expect.length + Object.keys(sp.skipped ?? {}).length + Object.values(sp.pairs ?? {}).flat().length + Object.keys(sp.pairCounts ?? {}).length + (sp.recorded ? new Set(recordedPairs(path.join(here, name, sp.recorded.file))).size : 0);
    console.log(`${fails.length ? 'FAIL' : 'ok  '}  ${name.padEnd(12)} ${n - fails.length}/${n}`);
    for (const f of fails) console.log(`        ${f}`);
    failed += fails.length;
  }
  if (cases.includes('py-pairs')) {
    const fails = redactedPairs('py-pairs'); failed += fails.length;
    console.log(`${fails.length ? 'FAIL' : 'ok  '}  py-pairs, redacted`); for (const f of fails) console.log(`        ${f}`);
  }
  if (mutate && failed === 0) {
    // Rules live in the modules oracle.ts imports (it is only the command line): rules.ts follows them.
    const all = oracleRules(oracle);
    const unknown = picked.filter((r) => !all.includes(r));
    if (unknown.length) throw new Error(`--rule: no rule ${unknown.join(', ')} (rules: ${all.join(', ')})`);
    const rules = picked.length ? all.filter((r) => picked.includes(r)) : all;
    console.log(`\nmutation: ${rules.length} rules, each disabled in turn`);
    const survivors = [];
    for (const rule of rules) {
      const killedBy = cases.filter((c) => check(c, rule).length > 0);
      console.log(`${killedBy.length ? 'killed  ' : 'SURVIVED'}  ${rule.padEnd(36)} ${killedBy.join(', ')}`);
      if (!killedBy.length) survivors.push(rule);
    }
    if (survivors.length) { console.log(`\n${survivors.length} rule(s) no test pins: ${survivors.join(', ')}`); failed += survivors.length; }
  }
} finally {
  sandbox.remove(work);
}
process.exit(failed ? 1 : 0);
