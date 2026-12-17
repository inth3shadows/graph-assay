#!/usr/bin/env node
// Hermetic checks for oracle/site.ts's pure core: bucket meanings and the explanation's content.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { explainSite, meaningOf, MEANING, siteRuns } from './site.ts';

let n = 0; let failed = 0;
const check = (name, ok) => { n++; if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}`); };

check('meaning: forward key reads its first segment', meaningOf('wrong-target|calls|exact-match|function>term') === MEANING['wrong-target']);
check('meaning: missing key reads its cause', meaningOf('missing|no-ref|py|function') === MEANING['no-ref']);
check('meaning: any noise:* rule', meaningOf('noise:scip-unresolved-module|calls|-|function>module') === MEANING.noise);
check('meaning: unknown cause points at the oracle', /oracle\/forward\.ts/.test(meaningOf('brand-new|calls')));

const rec = { site: 'a.js:3', name: 'f', key: 'wrong-target|calls|exact-match|function>term', target: 'b.js:f:9', scip: 'npm x a.js/f.' };
const lines = explainSite({ subject: 'codegraph', site: 'a.js:3', name: 'f', records: { forward: [rec], missing: [] }, source: 'f(1)',
  edges: [{ kind: 'calls', tqname: 'f', tfile: 'b.js', tstart: 9, prov: null }], defs: [{ file: 'a.js', line: 1, text: 'var f = g.f' }], skipped: {} });
const text = lines.join('\n');
check('explain: key, meaning, target, SCIP symbol and definition, edges', text.includes(rec.key) && text.includes(MEANING['wrong-target'])
  && text.includes('subject target: b.js:f:9') && text.includes('SCIP symbol: npm x a.js/f.') && text.includes('a.js:1  var f = g.f') && text.includes('calls f b.js:9'));
const none = explainSite({ subject: 'codegraph', site: 'a.js:1', records: { forward: [], missing: [] }, source: null, edges: [], defs: null, skipped: { 'skip-decorator': 2, unused: 0 } }).join('\n');
check('explain: no record names the skip counts, not zero ones', /no oracle record/.test(none) && none.includes('skip-decorator 2') && !none.includes('unused'));
check('explain: --no-scip prints no SCIP definition line', !/SCIP definition/.test(none));
{
  // Which directories are read (#161). A name gets the run the tables and triage read; a path is taken as given.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-site-')); const at = (d: string) => path.join(work, d);
  const put = (d: string, files = ['out.json', 'out-missing.json']) => { fs.mkdirSync(at(d)); for (const f of files) fs.writeFileSync(path.join(at(d), f), JSON.stringify({ sites: [], skipped: {}, buckets: {} })); };
  const same = (got: any, runs: string[][], half: string[][] = []) => JSON.stringify(got) === JSON.stringify({ runs: runs.map(([subject, d]) => ({ subject, dir: at(d) })), halfFinished: half.map(([subject, d]) => ({ subject, dir: at(d) })) });
  // A run may hold only another subject's work dir: triage prints the base for it, which must resolve.
  put('w-pub-ky-code-review-graph'); put('w-mux'); const crg = [['code-review-graph', 'w-pub-ky-code-review-graph']];
  check('runs: a crg-only run from its base path', same(siteRuns(at('w-pub-ky'), work), crg));
  check('runs: a crg-only run from its subject dir', same(siteRuns(at('w-pub-ky-code-review-graph'), work), crg));
  check('runs: a crg-only run from its corpus name', same(siteRuns('ky', work), crg));
  check('runs: a crg-only run from its run name', same(siteRuns('pub-ky', work), crg));
  check('runs: a codegraph run from its run name', same(siteRuns('mux', work), [['codegraph', 'w-mux']]));
  check('runs: none for an unknown name', same(siteRuns('nope', work), []));
  // codegraph's run is in w-ky, code-review-graph's in w-pub-ky-...: each subject's own
  put('w-ky'); check('runs: each subject from its own directory', same(siteRuns('ky', work), [['codegraph', 'w-ky'], ...crg]));
  put('w-pub-mux', ['out.json']);
  check('runs: a half-finished w-pub is named, and the complete w- beside it is not read', same(siteRuns('mux', work), [], [['codegraph', 'w-pub-mux']]));
  check('runs: a path given is read as it is', same(siteRuns(at('w-mux'), work), [['codegraph', 'w-mux']]) && same(siteRuns(at('w-pub-mux'), work), [['codegraph', 'w-pub-mux']]));
  const cli = (...a: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, 'site.ts'), ...a, 'a.js:1', '--no-scip'], { encoding: 'utf8', env: { ...process.env, ORACLE_WORK: work, NODE_NO_WARNINGS: '1' } });
  const half = cli('mux'); check('cli: only a half-finished run exits 1 and names it', half.status === 1 && half.stderr.includes('codegraph: left out, w-pub-mux is half-finished'));
  put('w-mux-code-graph-rag'); const other = cli('mux');
  check('cli: the other subjects are shown, the half-finished one is named', other.status === 0 && other.stdout.includes('== code-graph-rag') && !other.stdout.includes('== codegraph ') && other.stderr.includes('w-pub-mux is half-finished'));
  const mixed = cli('ky'); check('cli: each re-run line names its own run', mixed.status === 0 && mixed.stdout.includes('CGQA_SUBJECT=codegraph ORACLE_ALLSITES=1 bash oracle/run.sh ky ') && mixed.stdout.includes('CGQA_SUBJECT=code-review-graph ORACLE_ALLSITES=1 bash oracle/run.sh pub-ky '));
  fs.rmSync(work, { recursive: true, force: true });
}

console.log(`${n - failed}/${n} site checks`);
process.exit(failed ? 1 : 0);
