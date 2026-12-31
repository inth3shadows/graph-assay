#!/usr/bin/env node
// Hermetic SPEC §8/§9 checks for bench/tables.ts on fabricated oracle outputs: a failed subject run
// is scored (recall 0, precision left out), averages are macro-first over the repos every subject
// ran, canonical tables refuse a missing run, and the function-pair track (SPEC §3) is scored.
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readRepos } from '../differential/builds.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import { CANONICAL_SUBJECTS, TAG, workSuffix } from '../lib/subjects/names.ts';
import { importClosure } from '../lib/manifest.ts';
import { RUN_SCHEMA, SETTLED_SCHEMA } from '../lib/settle.ts';

const qa = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-tables-'));
let n = 0;
const check = (name, fn) => { fn(); n++; console.log(`ok    ${name}`); };
const write = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)); };
const repos = readRepos(undefined, 'dev').map((r) => r.name);
// SPEC §10 (v8.0): a canonical run holds every canonical subject's run.
const FOUR = CANONICAL_SUBJECTS.map(workSuffix);
const CBM = repos.map((r) => `${r}-codebase-memory-mcp`); // codebase-memory-mcp records no site lines
// sha256 of every average and interval (agg, perLanguage) of the four-subject fixture in the last check, computed by
// bench/tables.ts at SPEC v8.3 (before the paired differences, #223): adding a reported column moves none of them.
const EXISTING_CELLS = '1df5b6092b686c2e160a75b22d9f24aacbe15b58255d23e3171719659c4e0b18';
// sha256 of every average, interval and paired difference of the heterogeneous four-subject fixture in the #257
// invariance check, computed by bench/tables.ts at SPEC v8.5 (main a496b17, before the judged share and sensitivity).
const EXISTING_V85 = '65e74ed56c358bc710b4be9076f9698cb376fa0dfde3f2fe9758b9c17ae69154';

const PAIRS = (o?) => ({ oracle: 10, subject: 9, matched: 8, guessOnly: 0, subjectOnly: { oracleDisagrees: 1, oracleSilent: 3 }, skipped: 0,
  decorators: { total: 0, found: 0 }, unmappedEdges: { caller: 2, target: 1 }, skippedEdges: { 'skip-framework-self-site': 4 }, callerRanges: { enclosing: 5, braces: 0 }, unitsAtFileLevel: 1, ...o });
function fabricate(work, { failed = null, missingDir = null, noPairs = null, spec = SPEC_VERSION, noScored = null, noLines = null, sfxs = ['', '-code-graph-rag'], tiered = null, sites = false, bareSites = null, noMissSites = null, noScip = null, missFailed = null } = {}) {
  fs.rmSync(work, { recursive: true, force: true });
  for (const r of repos) {
    for (const sfx of sfxs) {
      const dir = path.join(work, `w-pub-${r}${sfx}`);
      if (`${r}${sfx}` === missingDir) continue;
      if ([].concat(failed).includes(`${r}${sfx}`)) {
        write(path.join(dir, 'out.json'), { buckets: {}, skipped: {}, subjectFailed: 'index exited 1', spec });
        write(path.join(dir, 'out-missing.json'), { buckets: { 'missing|file-not-indexed|py|method': 10 }, subjectFailed: 'index exited 1', decorators: { total: 0, causes: {} },
          pairs: PAIRS({ subject: 0, matched: 0, subjectOnly: { oracleDisagrees: 0, oracleSilent: 0 } }), spec });
      } else {
        const lines = ![].concat(noLines).includes(`${r}${sfx}`);
        // With `sites`: per-site records (ORACLE_ALLSITES): one agree site, two disagree sites (one each
        // subject's), one scip-only site.
        const fwdSites = [{ site: 'a.x:1', name: 'f', key: 'ok|calls', scip: 's#' }, { site: 'a.x:2', name: 'f', key: sfx ? 'ok|calls' : 'wrong-target|calls', scip: 's#' },
          { site: 'a.x:4', name: 'f', key: sfx ? 'wrong-target|calls' : 'ok|calls', scip: 's#' }];
        const missSites = sfx ? [] : [{ site: 'a.x:3', name: 'f', key: 'missing|no-ref|x', scip: 's#' }];
        if (r === noScip) for (const x of [...fwdSites, ...missSites]) delete x.scip;
        write(path.join(dir, 'out.json'), { buckets: `${r}${sfx}` === noScored ? {} : `${r}${sfx}` === tiered ? { 'ok|calls|EXTRACTED': 6, 'ok|calls|INFERRED': 1, 'ok-other-column|calls|INFERRED': 1, 'wrong-target|calls|INFERRED|method>method': 2, 'no-scip-ref|calls|INFERRED|method>-': 4 } : { 'ok|calls': 9, 'wrong-target|calls|-|method>method': 1 }, skipped: {}, spec, siteLines: lines, ...(sites && `${r}${sfx}` !== bareSites ? { sites: fwdSites } : {}) });
        write(path.join(dir, 'out-missing.json'), { buckets: { 'missing|found|py|method': 8, 'missing|no-ref|py|method': 2 }, decorators: { total: 0, causes: {} },
          skipped: { 'corpus-exclude': 1 }, waterfall: { filesInCorpus: 7, excluded: 2, supportedLanguage: 5, indexedBySubject: 4, indexedByOracle: 5 },
          ...(`${r}${sfx}` === noPairs ? {} : { pairs: PAIRS() }), spec, siteLines: lines, ...(`${r}${sfx}` === missFailed ? { subjectFailed: 'timeout' } : {}), ...(sites && ![bareSites, noMissSites].includes(`${r}${sfx}`) ? { sites: missSites } : {}) });
      }
    }
  }
}
const tables = (work, extra = []) => {
  const out = path.join(tmp, 'out.json'); fs.rmSync(out, { force: true });
  const r = spawnSync(process.execPath, [path.join(qa, 'bench/tables.ts'), '--json', out, '--md', path.join(tmp, 'out.md'), ...extra],
    { encoding: 'utf8', env: { ...process.env, ORACLE_WORK: work, NODE_NO_WARNINGS: '1' } });
  return { status: r.status, stderr: r.stderr, stdout: r.stdout, json: r.status === 0 ? JSON.parse(fs.readFileSync(out, 'utf8')) : null, md: r.status === 0 ? fs.readFileSync(path.join(tmp, 'out.md'), 'utf8') : '' };
};

try {
  const work = path.join(tmp, 'work');
  check('index seconds: the third number of index.time, graph-assay\'s own, is taken off; what is no such number is not (#264)', () => {
    fabricate(work); const f = path.join(work, `w-pub-${repos[0]}-code-graph-rag`, 'index.time');
    for (const [text, seconds] of [['5.28 89736\n', 5.28], ['5.28 89736 0.36\n', 4.92], ['Command exited with non-zero status 1\n5.28 89736 0.36\n', 4.92], ['5.28 89736 0.00\n', 5.28], ['5.28 89736 5.28\n', 0], ['0.30 89736 0.10\n', 0.2],
      ['5.28 89736 5.29\n', 5.28], ['5.28 89736 -1\n', 5.28], ['5.28 89736 1.2.3\n', 5.28], ['5.28 89736 \n', 5.28]] as const) {
      fs.writeFileSync(f, text); const row = tables(work).json.subjects['code-graph-rag'].rows.find((r) => r.repo === repos[0]); assert.equal(row.indexSeconds, seconds, text); assert.equal(row.peakMB, 88, text);
    }
  });
  check('each row records the sha256 of the two result files it was computed from (SPEC §10)', () => {
    fabricate(work, { failed: repos[0] });
    const sha = (r, f) => createHash('sha256').update(fs.readFileSync(path.join(work, `w-pub-${r}-code-graph-rag`, f))).digest('hex');
    const rows = () => tables(work).json.subjects['code-graph-rag'].rows;
    const before = rows();
    assert.equal(before.length, repos.length);
    for (const row of before) assert.deepEqual(row.inputs, { forward: sha(row.repo, 'out.json'), missing: sha(row.repo, 'out-missing.json') });
    // the same counts from another file: only the digest can tell
    const f = path.join(work, `w-pub-${repos[1]}-code-graph-rag`, 'out.json');
    write(f, { ...JSON.parse(fs.readFileSync(f, 'utf8')), samples: { other: [] } });
    const after = rows(); const { inputs: a, ...x } = before[1]; const { inputs: b, ...y } = after[1];
    assert.deepEqual(y, x); assert.notEqual(b.forward, a.forward); assert.equal(b.missing, a.missing);
  });
  check('a failed subject run scores recall 0 and leaves precision out (SPEC §8)', () => {
    fabricate(work, { failed: repos[0] });
    const { status, json, md } = tables(work);
    assert.equal(status, 0);
    const cg = json.subjects.codegraph;
    assert.equal(cg.agg['recall strict'].macro, (0.8 * (repos.length - 1)) / repos.length);
    assert.equal(cg.agg['precision strict'].macro, 0.9);
    assert.equal(cg.agg['recall strict'].micro, (8 * (repos.length - 1)) / (10 * repos.length));
    assert.deepEqual(cg.failed, [`${repos[0]} (index exited 1)`]);
    assert.deepEqual(json.subjects['code-graph-rag'].failed, []);
    assert.match(md, /codegraph failed \(scored as misses/);
    assert.match(md, /\(FAILED: scored as misses\)/);
  });
  check('a repo one subject never ran is left out of every subject (SPEC §8)', () => {
    fabricate(work, { missingDir: `${repos[1]}-code-graph-rag` });
    const { status, json } = tables(work);
    assert.equal(status, 0);
    assert.deepEqual(json.averagedRepos, repos.filter((r) => r !== repos[1]));
    assert.equal(json.subjects.codegraph.agg['recall strict'].macro, 0.8);
  });
  check('canonical tables refuse a missing run', () => {
    fabricate(work, { missingDir: `${repos[1]}-code-graph-rag` });
    const { status, stderr } = tables(work, ['--canonical']);
    assert.equal(status, 2); assert.match(stderr, /canonical tables need every run/);
  });
  check('the coverage waterfall shows file steps and skipped call sites (SPEC §7)', () => {
    fabricate(work);
    const { md } = tables(work);
    assert.match(md, new RegExp(`\\| codegraph \\| ${repos[0]} \\| 7 \\| 2 \\| 5 \\| 4 \\| 5 \\| corpus-exclude 1 \\| 10 \\|`));
  });
  check('the T2 headline is macro (SPEC §9)', () => {
    fabricate(work);
    const { md } = tables(work);
    assert.match(md, /\| subject \| precision strict \(macro\) \| precision strict \(micro\) \|/);
    // SPEC §12: a table names the spec version it was scored under
    assert.match(md, new RegExp(`^Scored under ${SPEC_VERSION.replace('.', '\\.')} `, 'm'));
  });
  check('the function-pair track scores matched pairs; a failed run is recall 0 (SPEC §3, §8)', () => {
    fabricate(work, { failed: repos[0] });
    const { status, json, md } = tables(work);
    assert.equal(status, 0);
    const cg = json.subjects.codegraph.agg; const cgr = json.subjects['code-graph-rag'].agg;
    const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);
    near(cgr['pair precision'].macro, 8 / 9); near(cgr['pair recall'].macro, 0.8);
    near(cg['pair recall'].macro, (0.8 * (repos.length - 1)) / repos.length);
    near(cg['pair precision'].macro, 8 / 9);
    assert.match(md, /## T2 compiler agreement \(function-pair track\)/);
    assert.match(md, new RegExp(`\\| code-graph-rag \\| ${repos[0]} \\| 10 \\| 9 \\| 8 \\| 1 \\| 3 \\| 0 \\| 88\\.9% \\| 80\\.0% \\| 0 \\| - \\| 3 / 4 \\|`));
  });
  check('results from before the function-pair track are listed and left out of its averages', () => {
    fabricate(work, { noPairs: repos[1] });
    const { status, json, md } = tables(work);
    assert.equal(status, 0);
    assert.deepEqual(json.subjects.codegraph.noPairs, [repos[1]]);
    assert.ok(Math.abs(json.subjects.codegraph.agg['pair recall'].macro - 0.8) < 1e-12);
    assert.match(md, /codegraph: no function-pair results/);
  });
  check('canonical tables refuse results from another spec version; development tables mark them (SPEC §12)', () => {
    fabricate(work, { sfxs: FOUR, spec: 'SPEC v0' === (SPEC_VERSION as string) ? 'SPEC v0.9' : 'SPEC v0' });
    const c = tables(work, ['--canonical']);
    assert.equal(c.status, 2); assert.match(c.stderr, /canonical tables need SPEC v/);
    const d = tables(work);
    assert.equal(d.status, 0); assert.match(d.md, /Inputs scored under another spec major/);
    assert.equal(d.json.spec, SPEC_VERSION); assert.equal(d.json.bootstrap.seed, 1);
  });
  check('a zero denominator leaves the repo out of that average and lists it (SPEC §9)', () => {
    fabricate(work, { noScored: repos[0] });
    const { json, md } = tables(work);
    assert.deepEqual(json.subjects.codegraph.agg['precision strict'].zeroDenominator, [repos[0]]);
    assert.equal(json.subjects.codegraph.agg['precision strict'].macro, 0.9);
    assert.match(md, new RegExp(`Left out for a zero denominator \\(SPEC §9\\): codegraph precision strict: ${repos[0]}`));
  });
  check('a subject without site lines has no call-site score but keeps its pairs (SPEC §3)', () => {
    fabricate(work, { noLines: `${repos[0]}-code-graph-rag` });
    const { json, md } = tables(work);
    const cgr = json.subjects['code-graph-rag'];
    assert.deepEqual(cgr.noSiteLines, [repos[0]]);
    assert.equal(cgr.agg['recall strict'].micro, 0.8);
    assert.ok(Math.abs(cgr.agg['pair recall'].micro - 0.8) < 1e-12);
    assert.match(md, /code-graph-rag records no site lines/);
  });
  check('a subject whose edges record a resolution tier gets a per-tier breakdown; others print nothing new (#109)', () => {
    fabricate(work, { tiered: `${repos[0]}-code-graph-rag` });
    const { json, md } = tables(work);
    assert.deepEqual(json.subjects['code-graph-rag'].rows[0].tiers, { EXTRACTED: { scored: 6, ok: 6, wrong: 0 }, INFERRED: { scored: 4, ok: 1, wrong: 2 } });
    assert.ok(json.subjects.codegraph.rows.every((x) => !('tiers' in x)));
    assert.ok(json.subjects['code-graph-rag'].rows.slice(1).every((x) => !('tiers' in x)));
    assert.match(md, /## Call-site precision by resolution tier/);
    assert.match(md, new RegExp(`\\| code-graph-rag \\| ${repos[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\| INFERRED \\| 4 \\| 1 \\| 2 \\| 25\\.0% \\|`));
    assert.equal((md.match(/^\| code-graph-rag \| \S+ \| (EXTRACTED|INFERRED) \|/gm) ?? []).length, 2);
    assert.equal(json.subjects['code-graph-rag'].agg['precision strict'].micro > 0, true);
    fabricate(work);
    assert.doesNotMatch(tables(work).md, /resolution tier/);
  });
  check('matched call edges are shown by verdict, zeros included, and each row sums to its strict matches (SPEC §7, v11.1, #262)', () => {
    fabricate(work);
    const f = path.join(work, `w-pub-${repos[0]}`, 'out.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    j.buckets = { 'ok|calls': 5, 'ok-overload-set|calls': 2, 'ok-undefined-class|calls|-|class>type': 3, 'external|calls': 1 };
    fs.writeFileSync(f, JSON.stringify(j));
    const { json, md } = tables(work); const row = json.subjects.codegraph.rows.find((x) => x.repo === repos[0]);
    assert.deepEqual(row.fwd.matchedBy, { ok: 5, 'ok-overload-set': 2, 'ok-undefined-class': 3 }); assert.deepEqual(row.fwd.strict, [10, 11]);
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); const block = md.split('## Matched call edges by verdict')[1].split('\n## ')[0];
    assert.match(block, /\| subject \| repo \| matched \| ok \| ok-overload-set \| ok-undefined-class \|/);
    assert.match(block, new RegExp(`^\\| codegraph \\| ${esc(repos[0])} \\| 10 \\| 5 \\| 2 \\| 3 \\|$`, 'm'));
    const lines = block.split('\n').filter((l) => /^\| (codegraph|code-graph-rag) \|/.test(l));
    assert.equal(lines.length, json.subjects.codegraph.rows.length + json.subjects['code-graph-rag'].rows.length);
    for (const l of lines) { const c = l.split('|').slice(3, 7).map((x) => Number(x.trim())); assert.equal(c[0], c[1] + c[2] + c[3], l); }
  });
  check('matched call edges: a subject without site lines shows n/a on every row, a failed one too, never 0 (SPEC §3, #262)', () => {
    fabricate(work, { sfxs: ['', '-code-graph-rag', '-codebase-memory-mcp'], noLines: CBM, failed: `${repos[0]}-codebase-memory-mcp` });
    const { status, stderr, md } = tables(work); assert.equal(status, 0, stderr);
    const block = md.split('## Matched call edges by verdict')[1].split('\n## ')[0];
    const cells = (s) => block.split('\n').filter((l) => l.startsWith(`| ${s} |`)).map((l) => l.split('|').slice(3, -1).map((x) => x.trim()));
    assert.equal(cells('codebase-memory-mcp').length, repos.length);
    for (const c of cells('codebase-memory-mcp')) assert.deepEqual(c, ['n/a: records no site lines (SPEC §3)', 'n/a', 'n/a', 'n/a']);
    assert.ok(cells('codegraph').length && cells('codegraph').flat().every((x) => /^\d+$/.test(x)), 'a subject with site lines keeps its counts');
  });
  check('unaligned call edges are shown by reason, zeros included, and each row sums to the per-repo column (SPEC §7, v8.5, #241)', () => {
    fabricate(work);
    const f = path.join(work, `w-pub-${repos[0]}`, 'out.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    j.buckets = { ...j.buckets, 'no-scip-ref|calls|-|method>-': 4, 'scip-local-undefined|calls': 2, 'scip-name-mismatch|calls|-|function>function': 3 };
    fs.writeFileSync(f, JSON.stringify(j));
    const { json, md } = tables(work);
    assert.deepEqual(json.subjects.codegraph.rows.find((x) => x.repo === repos[0]).fwd.unalignedBy,
      { 'no-scip-ref': 4, 'outside-scip': 0, 'scip-local-undefined': 2, 'scip-name-mismatch': 3 });
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(md, /## Unaligned call edges by reason/);
    assert.match(md, /\| subject \| repo \| unaligned \| no-scip-ref \| outside-scip \| scip-local-undefined \| scip-name-mismatch \|/);
    assert.match(md, new RegExp(`^\\| codegraph \\| ${esc(repos[0])} \\| 9 \\| 4 \\| 0 \\| 2 \\| 3 \\|$`, 'm'));
    assert.match(md, new RegExp(`^\\| code-graph-rag \\| ${esc(repos[0])} \\| 0 \\| 0 \\| 0 \\| 0 \\| 0 \\|$`, 'm'));
    const block = md.split('## Unaligned call edges by reason')[1].split('\n## ')[0];
    const lines = block.split('\n').filter((l) => /^\| (codegraph|code-graph-rag) \|/.test(l));
    assert.equal(lines.length, json.subjects.codegraph.rows.length + json.subjects['code-graph-rag'].rows.length);
    for (const l of lines) { const c = l.split('|').slice(3, 8).map((x) => Number(x.trim())); assert.equal(c[0], c[1] + c[2] + c[3] + c[4], l); }
    // The per-repo table's unaligned column is the same number.
    const perRepo = md.split('## Per repo, with the coverage waterfall')[1].split('\n## ')[0];
    assert.match(perRepo, new RegExp(`^\\| codegraph \\| ${esc(repos[0])} \\| [^|]+ \\| 19 \\| 0 / 0 \\| 9 \\| 10 \\|`, 'm'));
  });
  check('every subject with work dirs is tabled; --subjects narrows the set', () => {
    fabricate(work, { sfxs: ['', '-code-graph-rag', '-code-review-graph'] });
    const all = tables(work);
    assert.equal(all.status, 0, all.stderr);
    assert.deepEqual(Object.keys(all.json.subjects), ['codegraph', 'code-graph-rag', 'code-review-graph']);
    assert.equal(all.json.subjects['code-review-graph'].agg['recall strict'].macro, 0.8);
    assert.match(all.md, /Subjects: codegraph, code-graph-rag, code-review-graph \(every subject with a complete run\)/);
    assert.match(all.md, /\| code-review-graph \| 90\.0%/);
    const two = tables(work, ['--subjects', 'codegraph,code-review-graph']);
    assert.deepEqual(Object.keys(two.json.subjects), ['codegraph', 'code-review-graph']);
    assert.match(two.md, /Jedi enrichment off/); // #109: printed whenever code-review-graph is tabled
    const noCrg = tables(work, ['--subjects', 'codegraph,code-graph-rag']);
    assert.doesNotMatch(noCrg.md, /Jedi/);
    assert.match(all.md, /\| precision \| recall \| guess-only pairs \|/); // pair track counts pairs, call-site track sites (#109)
    assert.match(all.md, /\| recall strict \| guess-only sites \|/);
    const bad = tables(work, ['--subjects', 'codegraph,nope']);
    assert.equal(bad.status, 2); assert.match(bad.stderr, /unknown subject nope/);
  });
  check('a third subject missing a repo leaves it out of every subject unless that subject is dropped (SPEC §8)', () => {
    fabricate(work, { sfxs: ['', '-code-graph-rag', '-codebase-memory-mcp'], missingDir: `${repos[2]}-codebase-memory-mcp` });
    assert.deepEqual(tables(work).json.averagedRepos, repos.filter((r) => r !== repos[2]));
    assert.deepEqual(tables(work, ['--subjects', 'codegraph,code-graph-rag']).json.averagedRepos, repos);
  });
  check('a T1 or T3 file alone does not make a subject a table subject when others have work dirs', () => {
    fabricate(work);
    const t3 = path.join(tmp, 't3'); write(path.join(t3, 'meta-cbm.json'), []);
    const r = tables(work, ['--t3', t3]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(Object.keys(r.json.subjects), ['codegraph', 'code-graph-rag']);
    assert.deepEqual(r.json.averagedRepos, repos);
    assert.match(r.md, /Subjects: codegraph, code-graph-rag \(every subject with a complete run\)/);
  });
  check('canonical tables default to all four subjects and refuse a run that lacks one, shown or not (SPEC §10, v8.0)', () => {
    fabricate(work, { sfxs: [''] });
    const r = tables(work, ['--canonical']);
    assert.equal(r.status, 2); assert.match(r.stderr, /canonical tables need every run; missing: .*\(code-graph-rag\).*\(codebase-memory-mcp\).*\(code-review-graph\)/);
    // the published 2026-12 shape, a run of codegraph and code-graph-rag alone, is no SPEC v8 canonical run
    fabricate(work);
    for (const set of [null, 'codegraph,code-graph-rag', 'codegraph']) {
      const x = tables(work, ['--canonical', ...(set ? ['--subjects', set] : [])]);
      assert.equal(x.status, 2, String(set));
      assert.match(x.stderr, set ? /cut from a run of every canonical subject \(SPEC §10\); missing: .*\(codebase-memory-mcp\).*\(code-review-graph\)/ : /need every run; missing: .*\(codebase-memory-mcp\)/, String(set));
    }
  });
  check('an empty or valueless --subjects is an error, not the default', () => {
    fabricate(work);
    for (const extra of [['--subjects', ''], ['--subjects']]) { const r = tables(work, extra); assert.equal(r.status, 2, extra.join(' ')); assert.match(r.stderr, /unknown subject/); }
  });
  check('a default selection that narrows the averaged repos says so; no inputs is labelled as such', () => {
    fabricate(work, { sfxs: ['', '-code-graph-rag', '-codebase-memory-mcp'], missingDir: `${repos[2]}-codebase-memory-mcp` });
    assert.match(tables(work).stderr, /codebase-memory-mcp ran on fewer repos/);
    assert.doesNotMatch(tables(work, ['--subjects', 'codegraph,codebase-memory-mcp']).stderr, /ran on fewer repos/);
    assert.match(tables(path.join(tmp, 'absent')).md, /Subjects: codegraph, code-graph-rag, codebase-memory-mcp, code-review-graph \(no inputs: the canonical subjects\)/);
  });
  check('confidence bounds print to one decimal place (SPEC §9)', () => {
    fabricate(work);
    assert.match(tables(work).md, /\| codegraph \| 90\.0%( \[\d+\.\d-\d+\.\d\])? n=\d+ \|/);
  });
  // SPEC §9 #2: the noise gate weights the labelled strata by the run's sites where SCIP answers.
  const noise = path.join(tmp, 'noise.json');
  const st = (k, n) => ({ scip: [k, n], consensus: n });
  const good = { agree: st(50, 50), disagree: st(40, 40), 'scip-only': st(30, 30), ALL: { items: 120, ...st(120, 120) } };
  write(noise, { labellers: ['opus', 'sol'], protocol: null, sided: {}, table: { python: good, typescript: good, javascript: good, go: { ...good, disagree: st(1, 2) } } });
  check('the noise gate refuses outputs without per-site records (N2)', () => {
    fabricate(work);
    const { status, stderr } = tables(work, ['--noise', noise]);
    assert.equal(status, 2); assert.match(stderr, /needs per-site records/);
  });
  check('the noise gate weights strata by the run\'s sites and marks an unmeasured language (N10)', () => {
    fabricate(work, { sites: true });
    const { status, json, md, stderr } = tables(work, ['--noise', noise]);
    assert.equal(status, 0, stderr);
    assert.deepEqual(Object.keys(json.diagnostic), ['go']);
    assert.deepEqual(json.noiseGate.go.unmeasured, ['disagree']);
    assert.match(json.noiseGate.go.reason, /^unmeasured: disagree carries 50\.0% of the weight/); // R4: the reason is in the JSON too
    assert.ok(!('reason' in json.noiseGate.python)); // T6: only a diagnostic gate has one
    assert.equal(json.noiseGate.python.strata.agree.weight, 1 / 4);
    assert.equal(json.noiseGate.python.strata.agree.sites, 2); // requests and click
    assert.match(md, /\| go \| 25\.0%: 50\/50 \| 50\.0%: 1\/2 \| 25\.0%: 30\/30 \| .* \| yes \(unmeasured: disagree\) \|/);
    assert.match(md, /go \(unmeasured: disagree carries 50\.0% of the weight with 2 labelled answers\)/);
    assert.match(md, /\| mux \| go \(diagnostic\)/);
  });
  check('a language without a labelled sample is diagnostic: a Rust repository is shown and enters no average (SPEC §9, #368)', () => {
    fabricate(work, { sites: true });
    const out = path.join(work, 'w-pub-mux', 'out.json'); fs.writeFileSync(out, JSON.stringify({ ...JSON.parse(fs.readFileSync(out, 'utf8')), skipped: { 'rust-not-a-call': 7 } }));
    const dir = path.join(tmp, 'rust-corpus'); fs.mkdirSync(dir, { recursive: true }); const file = path.join(dir, 'corpus.txt');
    const rows = fs.readFileSync(path.join(qa, 'corpus/v1.txt'), 'utf8').split('\n').filter((l) => repos.includes(l.split(/\s+/)[0]));
    fs.writeFileSync(file, `${rows.map((l) => (l.startsWith('mux ') ? l.replace(/\bgo\b/, 'rust') : l)).join('\n')}\n`);
    const { status, json, md, stderr } = tables(work, ['--noise', noise, '--corpus', file]); assert.equal(status, 0, stderr);
    assert.equal(json.diagnostic.rust?.reason, 'no labelled sample'); assert.match(md, /\| mux \| rust \(diagnostic\)/); assert.match(md, /^\| codegraph \| mux[^|]*\| 7 \| - \| rust-not-a-call 7 \|$/m);
    fs.writeFileSync(file, `${rows.filter((l) => !l.startsWith('mux ')).join('\n')}\n`);
    const without = tables(work, ['--noise', noise, '--corpus', file]).json;
    for (const s of ['codegraph', 'code-graph-rag']) for (const m of ['recall strict', 'precision strict']) assert.equal(json.subjects[s].agg[m]?.macro, without.subjects[s].agg[m]?.macro, `${s}: ${m}`);
    assert.ok(json.subjects.codegraph.agg['recall strict'].macro > 0);
  });
  check('the noise gate counts strata over both sampled subjects, whatever --subjects picks (N4)', () => {
    fabricate(work, { sites: true });
    const both = tables(work, ['--noise', noise]).json.noiseGate;
    assert.equal(both.python.strata.disagree.sites, 4); // a.x:2 and a.x:4 in requests and click
    assert.deepEqual(tables(work, ['--noise', noise, '--subjects', 'codegraph']).json.noiseGate, both);
  });
  // Round 3 (Q1): a failure never decides whether a language is gated. Where one subject failed on a
  // repo, the repo's strata come from the other; only where both failed is there nothing to weigh.
  check('a repo where one subject failed is counted over the other; the failed repo stays in the averages (Q1)', () => {
    fabricate(work, { sites: true, failed: 'click' }); // python keeps requests (both) and click (code-graph-rag only)
    const { status, json, md } = tables(work, ['--noise', noise]);
    assert.equal(status, 0);
    assert.deepEqual(json.noiseOneSubject, ['click (codegraph failed)']);
    assert.ok(!('python' in json.diagnostic) && json.noisePopulationRepos.includes('click'));
    // SPEC §8: click stays in codegraph's recall average at 0 (mux is out: go is unmeasured in this fixture).
    assert.equal(json.subjects.codegraph.agg['recall strict'].macro, (0.8 * (repos.length - 2)) / (repos.length - 1));
    assert.match(md, /from one subject where the other failed: click \(codegraph failed\)/);
  });
  check('a failure on a language\'s only repo still gates it, on the surviving subject (Q1)', () => {
    fabricate(work, { sites: true, failed: 'mux' }); // mux is dev's only Go repo; go is unmeasured either way
    const { json } = tables(work, ['--noise', noise]);
    assert.deepEqual(json.noiseOneSubject, ['mux (codegraph failed)']);
    assert.deepEqual(json.noiseGate.go.unmeasured, ['disagree']); assert.ok('go' in json.diagnostic);
    fabricate(work, { sites: true, missFailed: 'mux-code-graph-rag' }); // a failure recorded in out-missing.json only
    assert.deepEqual(tables(work, ['--noise', noise]).json.noiseOneSubject, ['mux (code-graph-rag failed)']);
  });
  check('a language where every tabled subject failed on every repo is not gated, and stays in the averages at 0 (R2)', () => {
    fabricate(work, { sites: true, failed: ['mux', 'mux-code-graph-rag'] });
    const { json, md } = tables(work, ['--noise', noise]);
    assert.deepEqual(json.noiseUncounted, ['mux (both subjects failed)']);
    assert.deepEqual(json.noiseNotGated, [{ language: 'go', reason: 'every tabled subject failed on every repo' }]);
    assert.ok(!('go' in json.diagnostic) && !('go' in json.noiseGate));
    for (const s of ['codegraph', 'code-graph-rag']) assert.equal(json.subjects[s].agg['recall strict'].macro, (0.8 * (repos.length - 1)) / repos.length); // SPEC §8
    assert.match(md, /Not gated by the oracle-noise rule \(SPEC §9\), kept in the averages: go \(every tabled subject failed on every repo: recall 0, precision undefined\)/);
  });
  check('a language stays gated when a tabled subject ran though both sampled subjects failed (T1)', () => {
    fabricate(work, { sites: true, failed: ['mux', 'mux-code-graph-rag'], sfxs: ['', '-code-graph-rag', '-codebase-memory-mcp'] });
    const { status, json, md } = tables(work, ['--noise', noise, '--subjects', 'codegraph,code-graph-rag,codebase-memory-mcp']);
    assert.equal(status, 0);
    assert.deepEqual(json.noiseNotGated, []);
    assert.equal(json.diagnostic.go?.reason, 'codegraph and code-graph-rag failed on every repo, and another tabled subject ran');
    assert.match(md, /\| mux \| go \(diagnostic\)/);
  });
  check('a repo where both subjects failed adds no sites; the language is gated on its other repos (R3)', () => {
    fabricate(work, { sites: true, failed: ['click', 'click-code-graph-rag'] });
    const { json } = tables(work, ['--noise', noise]);
    assert.deepEqual(json.noiseUncounted, ['click (both subjects failed)']);
    assert.equal(json.noiseGate.python.strata.agree.sites, 1); // requests alone
    assert.ok(!('python' in json.diagnostic));
  });
  check('a gated language whose run has no site where SCIP answers is diagnostic, and says so', () => {
    fabricate(work, { sites: true, noScip: 'mux' });
    const { status, json, md } = tables(work, ['--noise', noise]);
    assert.equal(status, 0);
    assert.equal(json.noiseGate.go.estimate, null); assert.ok('go' in json.diagnostic);
    assert.match(md, /go \(no run sites where SCIP answers\)/);
  });
  check('an unmeasured heavy stratum is the reason given, even with no estimate (P2)', () => {
    const bare = path.join(tmp, 'noise-bare.json');
    write(bare, { labellers: ['opus', 'sol'], protocol: null, sided: {}, table: { python: good, typescript: good, javascript: good, go: { ...good, disagree: { scip: [0, 0], consensus: 3 } } } });
    fabricate(work, { sites: true });
    const { json, md } = tables(work, ['--noise', bare]);
    assert.equal(json.noiseGate.go.estimate, null);
    assert.match(md, /go \(unmeasured: disagree carries 50\.0% of the weight with 0 labelled answers\)/);
  });
  check('the noise gate refuses a missing canonical subject run, whatever --subjects picks (Q2)', () => {
    fabricate(work, { sites: true, missingDir: `${repos[0]}-code-graph-rag` });
    const { status, stderr } = tables(work, ['--noise', noise, '--subjects', 'codegraph']);
    assert.equal(status, 2); assert.match(stderr, new RegExp(`${repos[0]} has no code-graph-rag run`));
  });
  check('the per-site refusal covers either file of every counted subject, not a failed one (P5)', () => {
    fabricate(work, { sites: true, noMissSites: 'click' });
    const one = tables(work, ['--noise', noise]);
    assert.equal(one.status, 2); assert.match(one.stderr, /w-pub-click lacks them/);
    fabricate(work, { sites: true, failed: 'mux' }); // the failed run has no site records: ignored
    assert.equal(tables(work, ['--noise', noise]).status, 0);
    fabricate(work, { sites: true, failed: 'mux', bareSites: 'mux-code-graph-rag' }); // the survivor has none: refused
    assert.equal(tables(work, ['--noise', noise]).status, 2);
  });
  check('a noise file made without --protocol is refused under --strict, not only --canonical', () => {
    fabricate(work, { sites: true });
    const r = tables(work, ['--strict', '--noise', noise]);
    assert.equal(r.status, 2); assert.match(r.stderr, /strict tables need a noise file made with --protocol/);
  });
  // SPEC §9/§12: strict T1 evidence is complete, one spec version and error-free.
  const t1 = path.join(tmp, 't1');
  const writeT1 = ({ skip = null, pycgSpec = SPEC_VERSION, errors = 0, replay = {}, pycg = {} }: { skip?: string | null; pycgSpec?: string; errors?: number; replay?: any; pycg?: any } = {}) => {
    fs.rmSync(t1, { recursive: true, force: true });
    for (const tag of ['cg', 'cgr']) {
      if (skip !== `replay-${tag}`) write(path.join(t1, `replay-${tag}.json`), { spec: SPEC_VERSION, results: [{ verdict: 'FIXED' }], ...(tag === 'cg' ? { canaries: { x: { status: 'PASS' } } } : {}), ...replay });
      if (skip !== `pycg-${tag}`) write(path.join(t1, `pycg-${tag}.json`), { spec: pycgSpec, only: [], snippets: 1 + errors, categories: { x: { snippets: 1 + errors, pass: 1, expected: 1, hit: 1, extra: 0, guessOnly: 0, errors } }, results: [{ name: 'x/a', expected: 1, hit: 1, misses: [], guessOnly: [], extra: [] }, ...(errors ? [{ name: 'x/b', error: 'index failed' }] : [])], ...pycg });
    }
  };
  check('strict tables refuse a missing T1 replay or PyCG file, a PyCG file of another spec, and PyCG errors', () => {
    fabricate(work);
    writeT1();
    assert.doesNotMatch(tables(work, ['--strict', '--t1', t1]).stderr, /need T1/);
    writeT1({ skip: 'pycg-cgr' });
    let r = tables(work, ['--strict', '--t1', t1]);
    assert.equal(r.status, 2); assert.match(r.stderr, /strict tables need T1 results; missing: .*pycg-cgr\.json/);
    writeT1({ skip: 'replay-cg' }); fabricate(work, { sfxs: FOUR, noLines: CBM });
    r = tables(work, ['--canonical', '--t1', t1]);
    assert.equal(r.status, 2); assert.match(r.stderr, /canonical tables need T1 results; missing: .*replay-cg\.json/);
    fabricate(work);
    writeT1({ pycgSpec: 'v0' });
    r = tables(work, ['--strict', '--t1', t1]);
    assert.equal(r.status, 2); assert.match(r.stderr, /strict tables need T1 PyCG results scored under SPEC v/);
    writeT1({ errors: 1 });
    r = tables(work, ['--strict', '--t1', t1]);
    assert.equal(r.status, 2); assert.match(r.stderr, /strict tables need T1 PyCG results without ERROR snippets/);
    // development tables still show them
    assert.equal(tables(work, ['--t1', t1]).status, 0);
    writeT1({ skip: 'pycg-cgr' }); assert.equal(tables(work, ['--t1', t1]).status, 0);
  });
  check('strict T1 refuses a replay of another spec, empty or ERROR results, and an empty, filtered or unrecorded-filter PyCG file (F2, F3)', () => {
    fabricate(work);
    const cases: [string, any, RegExp][] = [
      ['replay spec', { replay: { spec: 'v0' } }, /replay-cg\.json.*SPEC v/],
      ['replay results empty', { replay: { results: [] } }, /replay-cg\.json.*(no results|empty)/],
      ['replay results missing', { replay: { results: undefined } }, /replay-cg\.json.*(no results|empty)/],
      ['replay ERROR verdict', { replay: { results: [{ verdict: 'ERROR' }] } }, /replay-cg\.json.*ERROR/],
      ['replay error field', { replay: { results: [{ verdict: 'FIXED', error: 'boom' }] } }, /replay-cg\.json.*ERROR/],
      // #114: codegraph's replay must have run with --canary, every canary PASS
      ['codegraph canary FAIL', { replay: { canaries: { x: { status: 'PASS' }, y: { status: 'FAIL' } } } }, /replay-cg\.json \(canary not PASS: y FAIL\)/],
      ['codegraph canaries null', { replay: { canaries: null } }, /replay-cg\.json \(no canaries/],
      ['codegraph canaries empty', { replay: { canaries: {} } }, /replay-cg\.json \(no canaries/],
      ['codegraph canary ERROR', { replay: { canaries: { x: { status: 'ERROR', error: 'boom' } } } }, /replay-cg\.json \(canary not PASS: x ERROR\)/],
      ['pycg results empty', { pycg: { results: [] } }, /no results in: .*pycg-cg\.json/],
      ['pycg results missing', { pycg: { results: undefined } }, /no results in: .*pycg-cg\.json/],
      ['pycg filtered', { pycg: { only: ['cat/clean'] } }, /category filter.*pycg-cg\.json/],
      ['pycg filter unrecorded', { pycg: { only: undefined } }, /category filter.*pycg-cg\.json/],
      ['pycg no snippets field', { pycg: { snippets: undefined } }, /category filter.*pycg-cg\.json/],
    ];
    for (const [name, o, re] of cases) {
      writeT1(o);
      const r = tables(work, ['--strict', '--t1', t1]);
      assert.equal(r.status, 2, `${name}: ${r.stderr}`); assert.match(r.stderr, re, name);
    }
    writeT1(); assert.doesNotMatch(tables(work, ['--strict', '--t1', t1]).stderr, /need T1/);
  });
  check('held-out tables name the rows the corpus errata mark, matched by repo and commit, per subject, changing no score (#124)', () => {
    fabricate(work, { missingDir: `${repos[2]}-code-graph-rag` });
    // the dev repos relabelled heldout, in a corpus.txt like the one tools/repro.ts writes, in a directory with no errata
    const dir = path.join(tmp, 'errata-corpus'); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
    const all = readRepos(path.join(qa, 'corpus/v1.txt'), 'dev').filter((r) => repos.includes(r.name));
    const sha = Object.fromEntries(all.map((r) => [r.name, r.sha]));
    const rows = fs.readFileSync(path.join(qa, 'corpus/v1.txt'), 'utf8').split('\n').filter((l) => repos.includes(l.split(/\s+/)[0])).map((l) => l.replace(/\sdev\s/, ' heldout '));
    const corpusTxt = path.join(dir, 'corpus.txt'); fs.writeFileSync(corpusTxt, rows.join('\n') + '\n');
    const errata = path.join(tmp, 'errata.json');
    const run = (entries, extra = []) => { write(errata, { entries }); return tables(work, ['--corpus', corpusTxt, '--split', 'heldout', '--errata', errata, ...extra]); };
    const r = run([
      { rows: [[repos[0], sha[repos[0]]]], subjects: ['codegraph'], label: 'a development result' },
      { rows: repos.slice(0, 3).map((n) => [n, sha[n]]), subjects: '*', label: 'not a blind test' },
      { rows: [[repos[1], '0'.repeat(40)]], subjects: '*', label: 'another commit' },
      { rows: [['not-in-corpus', sha[repos[0]]]], subjects: '*', label: 'no such row' }]);
    assert.equal(r.status, 0, r.stderr);
    // per subject, the rows it ran (code-graph-rag has no repos[2] run), with no claim about averaging
    assert.match(r.md, new RegExp(`Corpus errata[^\\n]*change no score\\):\\*\\*\\n- codegraph: ${repos[0]}: a development result\\.\\n- codegraph: ${repos.slice(0, 3).join(', ')}; code-graph-rag: ${repos.slice(0, 2).join(', ')}: not a blind test\\.\\n\\n`));
    assert.doesNotMatch(r.md, /stay in the averages|\(every subject\)/);
    assert.doesNotMatch(r.md, /another commit|no such row/);
    // a run left out (code-graph-rag on repos[2]) is not named as kept in the averages
    assert.deepEqual(r.json.errata[1].rows.filter(([s, n]) => n === repos[2]), [['codegraph', repos[2]]]);
    assert.match(r.json.errataFile.sha256, /^[0-9a-f]{64}$/);
    // the averages are the ones without errata
    write(path.join(tmp, 'empty-errata.json'), { entries: [] });
    const none = tables(work, ['--corpus', corpusTxt, '--split', 'heldout', '--errata', path.join(tmp, 'empty-errata.json')]);
    assert.doesNotMatch(none.md, /Corpus errata/); assert.deepEqual(none.json.errata, []);
    assert.deepEqual(none.json.subjects, r.json.subjects);
    // a malformed file is refused by name, not a stack trace
    for (const bad of [[{ rows: [[repos[0], sha[repos[0]]]], subjects: 'codegraph', label: 'x' }], [{ rows: [], subjects: '*', label: 'x' }], [{ rows: [[repos[0]]], subjects: '*', label: 'x' }], [{ rows: [[repos[0], sha[repos[0]]]], subjects: '*' }]]) {
      const b = run(bad); assert.equal(b.status, 2, JSON.stringify(bad)); assert.match(b.stderr, /errata\.json: entry 1 needs rows/);
    }
    // a file asked for that does not exist, and an unknown subject, are refused too
    { const m = tables(work, ['--corpus', corpusTxt, '--split', 'heldout', '--errata', path.join(tmp, 'no-such-errata.json')]); assert.equal(m.status, 2); assert.match(m.stderr, /no-such-errata\.json: not found/); }
    { const m = tables(work, ['--corpus', corpusTxt, '--split', 'heldout', '--errata']); assert.equal(m.status, 2); assert.match(m.stderr, /--errata needs a file/); }
    { const b = run([{ rows: [[repos[0], sha[repos[0]]]], subjects: ['code-graph-rg'], label: 'x' }]); assert.equal(b.status, 2); assert.match(b.stderr, /entry 1 needs/); }
    write(errata, { entries: {} }); assert.match(tables(work, ['--corpus', corpusTxt, '--split', 'heldout', '--errata', errata]).stderr, /needs an entries array/);
    fs.writeFileSync(errata, '{'); assert.match(tables(work, ['--corpus', corpusTxt, '--split', 'heldout', '--errata', errata]).stderr, /errata\.json: not JSON/);
  });
  // The held-out roles per language the v3 and v4 headers name.
  const ROLES: Record<string, string[]> = { python: ['cli-framework', 'http-client', 'web-framework'], go: ['cli-framework', 'http-client', 'web-framework'], javascript: ['http-client', 'router', 'web-framework'] };
  // Row lines as readRepos reads them: trimmed, blank and comment lines dropped.
  const rowLines = (f: string) => fs.readFileSync(path.join(qa, f), 'utf8').split('\n').map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
  check('a corpus file can register reserves, which a reader gets only when it asks for them, and an unknown split or a repeated repository is refused (#392)', () => {
    const line = (name: string, split: string, url = `https://github.com/o/${name}.git`) => `${name} ${url} ${'a'.repeat(40)} go MIT ${split} http-client - -`;
    const f = path.join(tmp, 'reserves.txt'); const names = (split?: string | string[]) => readRepos(f, split).map((r) => r.name);
    fs.writeFileSync(f, ['# rows', line('d', 'dev'), line('r2', 'reserve'), line('h', 'heldout'), line('r1', 'reserve'), line('g', 'regression'), line('c', 'discovery')].join('\n'));
    assert.deepEqual(names(), ['d', 'h', 'g', 'c']); assert.deepEqual(names('all'), ['d', 'h', 'g', 'c']); assert.deepEqual(names('heldout'), ['h']);
    assert.deepEqual(names('reserve'), ['r2', 'r1'], 'in the order of the file, which is the order of use');
    assert.deepEqual(names(['reserve', 'heldout']), ['r2', 'h', 'r1'], 'a list of splits: in the order of the file, not of the list'); assert.deepEqual(names(['dev']), ['d']);
    for (const [rows, why] of [[[line('d', 'dev'), line('x', 'reserved')], /x: unknown split reserved/], [[line('x', 'dev'), 'short https://github.com/o/s.git'], /short: unknown split undefined/],
      [[line('x', 'heldout'), line('x', 'reserve', 'https://github.com/o/y.git')], /x is listed twice/],
      [[line('x', 'heldout'), line('y', 'reserve', 'https://github.com/O/X')], /y: https:\/\/github\.com\/O\/X is listed twice/],
      [[line('x', 'heldout'), line('y', 'reserve', 'https://github.com/o/x/')], /y: https:\/\/github\.com\/o\/x\/ is listed twice/]] as [string[], RegExp][]) {
      fs.writeFileSync(f, rows.join('\n')); for (const split of [undefined, 'dev', 'reserve']) assert.throws(() => readRepos(f, split), why);
    }
  });
  check('corpus v3: v1\'s dev rows unchanged, nine new held-out repos, three per scored language and one per role (#108)', () => {
    const v1 = readRepos(path.join(qa, 'corpus/v1.txt')), v3 = readRepos(path.join(qa, 'corpus/v3.txt'));
    const key = (r: any) => [r.name, r.url, r.sha, r.language, r.license, r.split, r.category, r.setup, r.exclude.join()].join(' ');
    assert.deepEqual(v3.filter((r) => r.split === 'dev').map(key), v1.filter((r) => r.split === 'dev').map(key), 'v3 dev rows are v1\'s');
    const held = v3.filter((r) => r.split === 'heldout');
    assert.equal(held.length, 9); assert.deepEqual(held.filter((r) => v1.some((x) => x.name === r.name || x.url === r.url)), [], 'no v1 repo is held out again');
    for (const lang of ['python', 'go', 'javascript']) {
      const rows = held.filter((r) => r.language === lang); assert.equal(rows.length, 3, lang);
      assert.deepEqual(rows.map((r) => r.category).sort(), ROLES[lang], `${lang}: one repo per role, the roles the header names`);
      for (const r of rows) assert(new Set(v1.map((x) => x.category)).has(r.category), `${r.name}: ${r.category} is not a role v1 uses`);
    }
    for (const r of held) assert.match(r.sha, /^[0-9a-f]{40}$/);
    assert.equal(new Set(v3.map((r) => r.name)).size, v3.length, 'v3 names are unique');
    assert.equal(new Set(v3.map((r) => r.url)).size, v3.length, 'v3 urls are unique');
    for (const l of rowLines('corpus/v3.txt')) assert.equal(l.split(/\s+/).length, 9, l);
  });
  check('corpus v4: v3 with koa replaced by restify (same language and role), every other row and pin v3\'s (#149)', () => {
    const v1 = readRepos(path.join(qa, 'corpus/v1.txt')), v3 = readRepos(path.join(qa, 'corpus/v3.txt')), v4 = readRepos(path.join(qa, 'corpus/v4.txt'));
    const key = (r: any) => [r.name, r.url, r.sha, r.language, r.license, r.split, r.category, r.setup, r.exclude.join()].join(' ');
    assert.deepEqual(v4.filter((r) => r.name !== 'restify').map(key), v3.filter((r) => r.name !== 'koa').map(key), 'v4 is v3 but for koa');
    const [koa] = v3.filter((r) => r.name === 'koa'), [restify] = v4.filter((r) => r.name === 'restify');
    assert(koa && restify && !v4.some((r) => r.name === 'koa' || r.url === koa.url), 'koa is replaced');
    for (const f of ['language', 'split', 'category', 'setup'] as const) assert.equal(restify[f], koa[f], f);
    assert.equal(restify.url, 'https://github.com/restify/node-restify.git'); assert.equal(restify.sha, '71e09da528112619ec42b600a2bbab240e3eff60'); assert.equal(restify.license, 'MIT');
    // Preregistered: v3 and v4 are frozen byte for byte (a change needs a new corpus file, AGENTS.md).
    const sha = (f: string) => createHash('sha256').update(fs.readFileSync(path.join(qa, f))).digest('hex');
    assert.equal(sha('corpus/v3.txt'), '1191f42a2be387a18a80bf052d71441d8651e225ca58ec10c95856db7cab4026', 'corpus/v3.txt changed after preregistration');
    assert.equal(sha('corpus/v4.txt'), '1f5d04ca5b9fc29739ae7727d6b4828f7b6838838e613b2b1312219b98d48bcd', 'corpus/v4.txt changed after preregistration');
    assert(!v1.some((x) => x.name === restify.name || x.url === restify.url), 'restify is not a v1 repo');
    assert.equal(new Set(v4.map((r) => r.url)).size, v4.length, 'v4 urls are unique'); assert.equal(new Set(v4.map((r) => r.name)).size, v4.length);
    for (const lang of ['python', 'go', 'javascript']) assert.deepEqual(v4.filter((r) => r.split === 'heldout' && r.language === lang).map((r) => r.category).sort(), ROLES[lang], lang);
    for (const l of rowLines('corpus/v4.txt')) assert.equal(l.split(/\s+/).length, 9, l);
  });
  check('corpus/errata.json: every row is a preregistered corpus row or reserve (any corpus but v2, which only adds regression rows to v1) at its pinned commit (#124, #149, #392)', () => {
    const files = fs.readdirSync(path.join(qa, 'corpus')).filter((f) => /^v\d+\.txt$/.test(f) && f !== 'v2.txt'); assert(files.length >= 3);
    const rows = files.flatMap((f) => [undefined, 'reserve'].flatMap((split) => readRepos(path.join(qa, 'corpus', f), split)));
    const doc = JSON.parse(fs.readFileSync(path.join(qa, 'corpus/errata.json'), 'utf8'));
    for (const e of doc.entries) for (const [n, c] of e.rows) assert(rows.some((r) => r.name === n && r.sha === c), `corpus/errata.json: ${n} ${c} is not a preregistered corpus row`);
    assert(doc.entries.some((e: any) => e.rows.some(([n]: string[]) => n === 'koa') && JSON.stringify(e.subjects) === '["codegraph"]'), 'koa\'s erratum (corpus/ERRATA.md, 2026-12-04) is missing');
    // that it reaches the image and the published held-out tables is tools/repro-test.ts's held-out run
  });
  // SPEC v8.0: the four canonical subjects. Complete canonical evidence: T1 and T3 for every subject, a protocol-pinned noise file.
  const canonicalInputs = (t1Spec = SPEC_VERSION) => {
    const t1c = path.join(tmp, 't1-canonical'); const t3c = path.join(tmp, 't3-canonical'); const nz = path.join(tmp, 'noise-canonical.json');
    fs.rmSync(t1c, { recursive: true, force: true }); fs.rmSync(t3c, { recursive: true, force: true });
    for (const s of CANONICAL_SUBJECTS) {
      const tag = TAG[s];
      write(path.join(t1c, `replay-${tag}.json`), { spec: t1Spec, results: [{ verdict: 'FIXED' }], ...(s === 'codegraph' ? { canaries: { x: { status: 'PASS' } } } : {}) });
      write(path.join(t1c, `pycg-${tag}.json`), { spec: t1Spec, only: [], snippets: 1, categories: { x: { snippets: 1, pass: 1, expected: 1, hit: 1, extra: 0, guessOnly: 0, errors: 0 } }, results: [{ name: 'x/a', expected: 1, hit: 1 }] });
      write(path.join(t3c, `meta-${tag}.json`), ['decoy', 'shift', 'repeat'].map((relation) => ({ seed: 'f', relation, subject: s, adapterSha256: 'a'.repeat(64), challengeSha256: 'b'.repeat(64), diffs: {} })));
    }
    write(nz, { labellers: ['opus', 'sol'], sided: {}, protocol: { sha256: '0'.repeat(64), promptTemplateSha256: '0'.repeat(64), labellers: {} }, table: { python: good, typescript: good, javascript: good, go: good } });
    return ['--t1', t1c, '--t3', t3c, '--noise', nz];
  };
  check('a canonical table shows all four subjects, or any of them cut from the same four-subject run (SPEC §10, v8.0)', () => {
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM });
    const all = tables(work, ['--canonical', ...canonicalInputs()]);
    assert.equal(all.status, 0, all.stderr);
    assert.deepEqual(Object.keys(all.json.subjects), CANONICAL_SUBJECTS); assert.equal(all.json.canonical, true);
    assert.match(all.md, /Subjects: codegraph, code-graph-rag, codebase-memory-mcp, code-review-graph \(the canonical subjects\)/);
    assert.match(all.md, /Canonical: reproduced/); assert.match(all.md, new RegExp(`Scored under ${SPEC_VERSION.replace('.', '\\.')}`));
    for (const set of ['codebase-memory-mcp,code-review-graph', 'codegraph,code-graph-rag']) {
      const x = tables(work, ['--canonical', '--subjects', set, ...canonicalInputs()]);
      assert.equal(x.status, 0, `${set}: ${x.stderr}`); assert.deepEqual(Object.keys(x.json.subjects), set.split(','));
      // a cut shows the same numbers as the whole table
      for (const s of set.split(',')) assert.deepEqual(x.json.subjects[s].agg, all.json.subjects[s].agg, s);
    }
  });
  check('a held-out table of a corpus with reserves names each row that a reserve replaced and the runs before it; a canonical one is refused for any other rows (SPEC §8, #392)', () => {
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM }); const canonicalArgs = canonicalInputs();
    const digest = (d: Buffer | string) => createHash('sha256').update(d).digest('hex');
    // this checkout's code beside a corpus v9: in use are v1's dev repositories, two of them reserves
    const tree = path.join(tmp, 'tree'); for (const f of importClosure(['bench/tables.ts'], qa)) { fs.mkdirSync(path.dirname(path.join(tree, f)), { recursive: true }); fs.copyFileSync(path.join(qa, f), path.join(tree, f)); } fs.cpSync(path.join(qa, 'corpus'), path.join(tree, 'corpus'), { recursive: true });
    const dev = readRepos(path.join(qa, 'corpus/v1.txt'), 'dev'); const [x, y] = [dev[0], dev.find((r) => r.language !== dev[0].language)!]; const commit = (name: string) => digest(name).slice(0, 40);
    const line = (r: any, split: string) => [r.name, r.url, r.sha, r.language, r.license, split, r.category, r.setup, r.exclude.join() || '-'].join(' '); const other = (name: string, r: any, split: string) => `${name} https://github.com/o/${name}.git ${commit(name)} ${r.language} MIT ${split} x - -`;
    const file = path.join(tree, 'corpus/v9.txt'); fs.writeFileSync(file, [...dev.map((r) => (r === x ? other('gone', x, 'heldout') : r === y ? other('gone2', y, 'heldout') : line(r, 'heldout'))), other('bad', x, 'reserve'), line(x, 'reserve'), other('mid', y, 'reserve'), line(y, 'reserve')].join('\n') + '\n');
    const registeredText = fs.readFileSync(file, 'utf8');
    const all = readRepos(file, ['heldout', 'reserve']); const at = (name: string) => all.findIndex((r) => r.name === name); const used = [...dev].sort((a, b) => at(a.name) - at(b.name));
    const of = (name: string, reason?: string) => { const r = all[at(name)]; return { name, sha: r.sha, language: r.language, outcome: reason ? 'failed' : 'passed', ...(reason ? { reason } : {}) }; };
    const ODD = 'scip `x` |\n\n# <b>@someone</b>\u202e'; const names = all.filter((r) => r.split === 'heldout').map((r) => r.name);
    const runs = [{ id: 'run-a', started: '2027-01-01T00:00:00.000Z', sha256: digest('a'), toolsStarted: false, repos: names }, { id: 'run-b', started: '2027-01-02T00:00:00.000Z', sha256: digest('b'), toolsStarted: false, repos: names.map((n) => (n === 'gone' ? x.name : n === 'gone2' ? 'mid' : n)) }];
    const settled = { schema: SETTLED_SCHEMA, corpus: { file: 'corpus/v9.txt', sha256: digest(fs.readFileSync(file)) }, runs, rounds: [
      { run: runs[0].sha256, image: 'i', limits: {}, failed: [of('gone', ODD), of('gone2', 'timed out')].sort((a, b) => at(a.name) - at(b.name)), tried: [of('bad', 'no index'), of(x.name), of('mid')] }, { run: runs[1].sha256, image: 'i', limits: {}, failed: [of('mid', 'it is gone')], tried: [of(y.name)] }] };
    const record = path.join(tree, 'corpus/settled/v9.json'); const out = path.join(tmp, 'run-c'); const copy = path.join(out, 'corpus-v9.txt'); const run = { schema: RUN_SCHEMA, run: { id: 'run-c' }, corpus: settled.corpus, split: 'heldout', publish: true, toolsStarted: true, repos: used.map((r) => r.name), earlier: runs };
    const lay = ({ rows = used, given = run as any, kept = settled as any } = {}) => { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(copy, rows.map((r) => line(r, 'heldout')).join('\n') + '\n'); for (const [f, v] of [[path.join(out, 'run.json'), given], [record, kept]]) { fs.rmSync(f, { force: true }); if (v) write(f, v); } };
    const cut = (...extra: string[]) => { const [json, md] = ['c.json', 'c.md'].map((f) => path.join(tmp, f)); for (const f of [json, md]) fs.rmSync(f, { force: true });
      const r = spawnSync(process.execPath, [path.join(tree, 'bench/tables.ts'), '--json', json, '--md', md, ...(extra.includes('--corpus') ? [] : ['--corpus', copy]), ...(extra.includes('--split') ? [] : ['--split', 'heldout']), ...extra], { encoding: 'utf8', env: { ...process.env, ORACLE_WORK: work, NODE_NO_WARNINGS: '1' } });
      return { status: r.status, stderr: r.stderr, json: r.status === 0 ? JSON.parse(fs.readFileSync(json, 'utf8')) : null, md: r.status === 0 ? fs.readFileSync(md, 'utf8') : '' }; };
    lay(); const c = cut('--canonical', ...canonicalArgs); assert.equal(c.status, 0, c.stderr);
    const replaced = [{ row: 'gone', reason: ODD, failed: [{ name: 'bad', reason: 'no index' }], by: x.name }, { row: 'gone2', reason: 'timed out', failed: [{ name: 'mid', reason: 'it is gone' }], by: y.name }];
    assert.deepEqual(c.json.settled, { corpus: { ...settled.corpus, reserves: 4 }, record: { file: 'corpus/settled/v9.json', sha256: digest(fs.readFileSync(record)) }, replaced, run: { id: 'run-c', sha256: digest(fs.readFileSync(path.join(out, 'run.json'))) }, earlier: runs });
    assert(c.md.includes(`- gone → ${x.name}: the reference failed on gone (\`scip 'x' | # <b>@someone</b> \`), then on bad (\`no index\`)\n- gone2 → ${y.name}: the reference failed on gone2 (\`timed out\`), then on mid (\`it is gone\`)\n`), c.md.slice(0, 3000));
    assert.match(c.md, /\n- `run-a`, begun `2027-01-01T00:00:00\.000Z`: no tool started\. Its rows: gone, .*\n- `run-b`, begun /); assert(!c.md.includes('\u202e'));
    assert(c.md.includes(`before any tool had started (\`corpus/settled/v9.json\`, sha256 \`${digest(fs.readFileSync(record))}\`):`), c.md.slice(0, 3000));
    // the held-out rows are checked and explained under every name of the split that takes them
    for (const split of ['all', '']) { lay(); const every = cut('--canonical', '--split', split, ...canonicalArgs); assert.equal(every.status, 0, every.stderr); assert.deepEqual(every.json.settled, c.json.settled); assert(every.md.includes(`- gone → ${x.name}: `));
      lay({ rows: used.slice(1), given: null, kept: null }); for (const k of ['--canonical', '--strict']) { const bare = cut(k, '--split', split, ...canonicalArgs); assert.equal(bare.status, 2, bare.stderr); assert.match(bare.stderr, /tables need the rows and the runs of corpus\/v9\.txt: its rows are not those/); } }
    lay();
    // of a file with rows of several splits, only the held-out ones are checked
    const [first, ...rest] = used; const mixed = path.join(out, 'corpus-v9.txt'); lay(); fs.writeFileSync(mixed, [...used.map((r) => line(r, 'heldout')), other('tuned', x, 'dev'), other('kept', x, 'regression')].join('\n') + '\n');
    const both = cut('--split', 'all'); assert.equal(both.status, 0, both.stderr); assert.deepEqual(both.json.settled, c.json.settled); const reg = cut('--split', 'regression'); assert.equal(reg.status, 0, reg.stderr); assert(!('settled' in reg.json)); assert.doesNotMatch(reg.md, /These are not tables of/);
    fs.writeFileSync(mixed, [...rest.map((r) => line(r, 'heldout')), line(first, 'dev')].join('\n') + '\n'); assert.match(cut('--strict', '--split', 'all', ...canonicalArgs).stderr, new RegExp(`give: without ${first.name}`)); lay();
    // from a checkout without the record, rows that a reserve took over are not called the registered ones
    lay({ kept: null }); const bare = cut(); assert.equal(bare.status, 0, bare.stderr); assert.equal(bare.json.settled.replaced, null); assert.match(bare.md, /Which rows were replaced is not known\./); assert.doesNotMatch(bare.md, /No row was replaced/); lay();
    // a table for one tool, cut from the same run, says it too
    const one = cut('--canonical', '--subjects', 'code-graph-rag', ...canonicalArgs); assert.equal(one.status, 0, one.stderr); assert.deepEqual(one.json.settled, c.json.settled); assert.equal(one.md.split('\n- gone → ').length, 2);
    // every other set of rows is refused, and a development table says what is wrong
    const refused = (why: RegExp, how: Parameters<typeof lay>[0]) => { lay(how); for (const k of ['--canonical', '--strict']) { const r = cut(k, ...canonicalArgs); assert.equal(r.status, 2, `${why}: ${r.stderr}`); assert.match(r.stderr, why); assert(!r.stderr.includes('    at '), r.stderr); } const d = cut(); assert.equal(d.status, 0, d.stderr); assert(d.json.settled.problems.some((x: string) => why.test(x)), d.json.settled.problems.join()); assert.match(d.md, /\*\*These are not tables of corpus v9:\*\* /); };
    // a record that nobody can read does not mean that no row was replaced
    lay({ kept: { ...settled, corpus: { ...settled.corpus, sha256: digest('z') } } }); const unread = cut(); assert.equal(unread.status, 0, unread.stderr); assert.equal(unread.json.settled.replaced, null); assert.match(unread.md, /registers 4 reserves\. Which rows were replaced is not known\./); assert.doesNotMatch(unread.md, /No row was replaced/);
    const swapped = used.map((r) => (r === used[1] ? { ...r, sha: commit('else') } : r));
    refused(/without gone, gone2; not among them: /, { kept: null }); refused(/its rows are not those that corpus\/v9\.txt and corpus\/settled\/v9\.json give: without /, { rows: used.slice(1) }); refused(/: another line for /, { rows: swapped }); refused(/in another order/, { rows: [...used].reverse() });
    refused(/v9\.json: .*no row needed it/, { kept: { ...settled, rounds: [{ ...settled.rounds[0], tried: [...settled.rounds[0].tried, of(y.name)] }, settled.rounds[1]] } }); refused(/v9\.json: it is of another corpus file/, { kept: { ...settled, corpus: { ...settled.corpus, sha256: digest('z') } } });
    refused(/run\.json: .*ENOENT/, { given: null }); refused(/run\.json: it is no held-out run of corpus\/v9\.txt/, { given: { ...run, corpus: { ...run.corpus, sha256: digest('z') } } }); refused(/run\.json: it is no held-out run/, { given: { ...run, split: 'dev' } }); refused(/run\.json: it is no held-out run/, { given: { ...run, schema: 'x' } }); refused(/run\.json: it is no held-out run/, { given: { ...run, publish: false } }); refused(/run\.json: it is no held-out run/, { given: { ...run, run: {} } });
    refused(/run\.json: it does not name the held-out runs before it/, { given: { ...run, earlier: undefined } }); refused(/run\.json: it does not name the held-out runs before it/, { given: { ...run, earlier: [{ id: 'x' }] } }); refused(/run\.json: it does not name the held-out runs before it/, { given: { ...run, earlier: [...runs, { ...runs[0], repos: 'gone' }] } }); refused(/run\.json: it leaves out run run-b, after which the rows were settled/, { given: { ...run, earlier: runs.slice(0, 1) } }); refused(/run\.json: its rows are others/, { given: { ...run, repos: names } });
    // the reserves are for held-out rows only: a dev table of the same corpus has none of this
    fs.writeFileSync(copy, used.map((r) => line(r, 'dev')).join('\n') + '\n'); const devOut = path.join(tmp, 'dev.json'); const devRun = spawnSync(process.execPath, [path.join(tree, 'bench/tables.ts'), '--json', devOut, '--corpus', copy, '--split', 'dev', '--strict', '--subjects', 'code-graph-rag', ...canonicalArgs], { encoding: 'utf8', env: { ...process.env, ORACLE_WORK: work, NODE_NO_WARNINGS: '1' } });
    assert.doesNotMatch(devRun.stderr, /tables need the rows and the runs/); assert(!fs.existsSync(devOut) || !('settled' in JSON.parse(fs.readFileSync(devOut, 'utf8'))));
    // nothing was replaced, and an earlier run that nobody can tell anything of
    const plain = path.join(tree, 'corpus/v9.txt'); fs.writeFileSync(plain, [...used.map((r) => line(r, 'heldout')), other('spare', x, 'reserve')].join('\n') + '\n'); const now = { file: 'corpus/v9.txt', sha256: digest(fs.readFileSync(plain)) };
    lay({ kept: null, given: { ...run, corpus: now, earlier: [{ id: null, started: null, sha256: null, toolsStarted: true, repos: null }] } }); const p = cut('--canonical', ...canonicalArgs); assert.equal(p.status, 0, p.stderr); assert.equal(p.json.settled.record, null); assert.deepEqual(p.json.settled.replaced, []);
    assert.match(p.md, /1 reserve\. No row was replaced\./); assert.match(p.md, /\n- a run without a readable record, which counts as one in which a tool had started\n/); lay({ kept: null, given: { ...run, corpus: now, earlier: [] } }); assert.match(cut().md, /Held-out runs of this corpus before this one:\*\* none\./);
    // what an earlier run did is said as it was
    const told = [{ id: 'run-x', started: 'x', sha256: digest('x'), toolsStarted: false, repos: names }, { id: 'run-y', started: 'y', sha256: digest('y'), toolsStarted: true, repos: ['a', 'b'] }, { id: 'run-z', started: 'z', sha256: digest('z'), toolsStarted: true, repos: null }];
    lay({ kept: null, given: { ...run, corpus: now, earlier: told } }); assert.match(cut().md, /\n- `run-x`, begun `x`: no tool started\. Its rows: gone.*\n- `run-y`, begun `y`: a tool had started, or nobody can tell\. Its rows: a, b\n- `run-z`, begun `z`: a tool had started, or nobody can tell\. Its rows: not known\n/);
    // the registered file itself is checked in the same way, and a copy whose corpus file is not here is no canonical table
    write(record, { ...settled }); assert.match(cut('--canonical', ...canonicalArgs).stderr, /it is of another corpus file/); fs.rmSync(record); fs.rmSync(plain); assert.match(cut('--canonical', ...canonicalArgs).stderr, /corpus\/v9\.txt is not here/);
    const lone = cut(); assert.equal(lone.status, 0, lone.stderr); assert.match(lone.md, /\*\*These are not tables of corpus v9:\*\* `corpus\/v9\.txt is not here`/); assert.doesNotMatch(lone.md, /registers/);
    // a corpus that registers no reserves has none of this, and its canonical tables take its own rows only
    const eight = path.join(tree, 'corpus/v8.txt'); fs.writeFileSync(eight, used.map((r) => line(r, 'heldout')).join('\n') + '\n');
    const under = (name: string, rows: any[], ...extra: string[]) => { const f = path.join(out, name); fs.writeFileSync(f, rows.map((r) => line(r, 'heldout')).join('\n') + '\n'); return cut(...extra, '--corpus', f, ...canonicalArgs); };
    for (const rows of [used, used.slice(1)]) { const old = under('corpus-v8.txt', rows, '--canonical'); if (rows === used) assert.equal(old.status, 0, old.stderr); assert.doesNotMatch(old.stderr, /not among|need the rows/); if (old.json) assert(!('settled' in old.json)); assert.doesNotMatch(old.md, /reserve|before this one/); }
    assert.match(under('corpus-v8.txt', swapped, '--canonical').stderr, new RegExp(`canonical tables need the rows and the runs of corpus/v8\\.txt: not among its held-out rows: ${used[1].name}\n`));
    // the file's name says which corpus it is: under any other one a canonical table would show nothing of what was replaced
    lay(); fs.writeFileSync(plain, registeredText); for (const name of ['rows.txt', 'v9.txt', 'corpus-v9.txt.bak', 'corpus-V9.txt']) for (const split of ['heldout', 'all']) { const r = under(name, used, '--canonical', '--split', split); assert.equal(r.status, 2, `${name}: ${r.stderr}`); assert.match(r.stderr, /it is no corpus file of this checkout, nor a copy that a run names after one/); }
    for (const name of ['corpus-v8.txt', 'corpus.txt']) { fs.writeFileSync(eight, other('else', x, 'heldout') + '\n'); const r = under(name, used, '--canonical'); assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, name === 'corpus.txt' ? /of corpus\/v1\.txt: not among its held-out rows: / : /of corpus\/v8\.txt: not among its held-out rows: /); }
    // a file of someone's own claims no corpus here, so its other tables are as they were
    for (const k of [[], ['--strict']]) { const r = under('rows.txt', used, ...k); assert.equal(r.status, 0, r.stderr); assert(!('settled' in r.json)); }
  });
  check('a canonical cut refuses an unshown canonical subject\'s run of another spec version or without both outputs, as it refuses a shown one\'s (SPEC §10, §12)', () => {
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM });
    // codegraph and code-graph-rag scored under SPEC v7.0 (the published two-subject run), the cut showing the other two
    for (const r of repos) for (const sfx of ['', '-code-graph-rag']) for (const f of ['out.json', 'out-missing.json']) {
      const p = path.join(work, `w-pub-${r}${sfx}`, f); write(p, { ...JSON.parse(fs.readFileSync(p, 'utf8')), spec: 'SPEC v7.0' });
    }
    const cut = tables(work, ['--canonical', '--subjects', 'codebase-memory-mcp,code-review-graph', ...canonicalInputs()]);
    assert.equal(cut.status, 2, cut.stderr);
    assert.match(cut.stderr, new RegExp(`canonical tables need ${SPEC_VERSION.replace(/\.\d+$/, '')} results from every canonical subject, shown or not; got: ${repos[0]} \\(codegraph: SPEC v7\\.0\\)`));
    assert.equal(tables(work, ['--canonical', ...canonicalInputs()]).status, 2);
    // an unshown subject's run with no out-missing.json is a missing run
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM });
    fs.rmSync(path.join(work, `w-pub-${repos[0]}-code-graph-rag`, 'out-missing.json'));
    const bare = tables(work, ['--canonical', '--subjects', 'codebase-memory-mcp,code-review-graph', ...canonicalInputs()]);
    assert.equal(bare.status, 2, bare.stderr); assert.match(bare.stderr, new RegExp(`missing: ${repos[0]} \\(code-graph-rag: half-finished w-pub-${repos[0]}-code-graph-rag\\)`));
    // a shown one's too: refused the same way, not a crash
    const shown = tables(work, ['--canonical', '--subjects', 'code-graph-rag', ...canonicalInputs()]);
    assert.equal(shown.status, 2, shown.stderr); assert.match(shown.stderr, new RegExp(`missing: ${repos[0]} \\(code-graph-rag: half-finished w-pub-${repos[0]}-code-graph-rag\\)`));
  });
  check('a subject without site lines reads n/a on the call-site track, also where it failed, and keeps its pairs (SPEC §3, §8, v8.0)', () => {
    fabricate(work, { sfxs: ['', '-code-graph-rag', '-codebase-memory-mcp'], noLines: CBM, failed: `${repos[0]}-codebase-memory-mcp` });
    const { status, json, md, stderr } = tables(work);
    assert.equal(status, 0, stderr);
    const cbm = json.subjects['codebase-memory-mcp'];
    assert.equal(cbm.callSite, false);
    for (const k of ['precision strict', 'precision tolerant', 'recall strict', 'recall tolerant']) { assert.equal(cbm.agg[k].n, 0, k); assert.equal(cbm.agg[k].notApplicable, 'records no site lines (SPEC §3)', k); }
    // the failed repo is recall 0 on the function-pair track (SPEC §8), not a call-site recall of 0
    assert.ok(Math.abs(cbm.agg['pair recall'].macro - (0.8 * (repos.length - 1)) / repos.length) < 1e-12);
    assert.deepEqual(cbm.noSiteLines, repos);
    assert.match(md, /^\| codebase-memory-mcp \| n\/a: records no site lines \(SPEC §3\) \| n\/a \| n\/a \| n\/a \| n\/a \| n\/a \|$/m);
    assert.match(md, new RegExp(`^\\| codebase-memory-mcp \\| ${repos[0]} \\(FAILED: scored as misses\\) \\| [^|]+ \\| \\d+ \\| \\d+ / \\d+ \\| \\d+ \\| \\d+ \\| n/a \\| \\d+ \\| n/a \\|`, 'm'));
    assert.match(md, /codebase-memory-mcp records no site lines: its call-site cells are n\/a \(not applicable, which is neither not run nor failed\)/);
    assert.ok(json.subjects.codegraph.callSite && !('notApplicable' in json.subjects.codegraph.agg['recall strict']));
    // failed on every repo: still n/a, never a call-site recall of 0
    fabricate(work, { sfxs: ['', '-code-graph-rag', '-codebase-memory-mcp'], failed: CBM });
    const allFailed = tables(work).json.subjects['codebase-memory-mcp'];
    assert.equal(allFailed.agg['recall strict'].n, 0); assert.equal(allFailed.callSite, false); assert.equal(allFailed.agg['pair recall'].macro, 0);
  });
  check('a canonical table gates a language over every canonical subject, shown or not, so cuts of one run agree (SPEC §9, v8.0)', () => {
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM, failed: ['mux', 'mux-code-graph-rag'] });
    const all = tables(work, ['--canonical', ...canonicalInputs()]);
    assert.equal(all.status, 0, all.stderr);
    assert.equal(all.json.diagnostic.go?.reason, 'codegraph and code-graph-rag failed on every repo, and another canonical subject ran');
    const cut = tables(work, ['--canonical', '--subjects', 'codegraph,code-graph-rag', ...canonicalInputs()]);
    assert.equal(cut.status, 0, cut.stderr);
    assert.deepEqual(cut.json.noiseNotGated, []); assert.deepEqual(cut.json.diagnostic, all.json.diagnostic);
    // a development table of the same two still reads its own subjects only
    assert.deepEqual(tables(work, ['--subjects', 'codegraph,code-graph-rag', '--noise', canonicalInputs()[5]]).json.noiseNotGated, [{ language: 'go', reason: 'every tabled subject failed on every repo' }]);
    // every canonical subject failed on go: not gated, and the reason names the canonical set
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM, failed: FOUR.map((sfx) => `mux${sfx}`) });
    const none = tables(work, ['--canonical', '--subjects', 'codegraph,code-graph-rag', ...canonicalInputs()]);
    assert.equal(none.status, 0, none.stderr);
    assert.deepEqual(none.json.noiseNotGated, [{ language: 'go', reason: 'every canonical subject failed on every repo' }]);
  });
  check('T2 cells show the number of repos they average over, in the JSON as n (display only)', () => {
    fabricate(work);
    const { json, md } = tables(work);
    assert.equal(json.subjects.codegraph.agg['recall strict'].n, repos.length);
    assert.match(md, new RegExp(`80\\.0%( \\[[\\d.]+-[\\d.]+\\])? n=${repos.length} \\|`));
    assert.match(md, /CIs over few repos are wide and undercover/);
    assert.equal(json.subjects.codegraph.agg['recall strict'].macro, 0.8);
  });
  // #151: each track per language, by the averages' own rules.
  const row = (...cells: string[]) => new RegExp(`^\\| ${cells.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(' \\| ')} \\|$`, 'm');
  check('per-language tables: each subject\'s precision and recall per language, with n and the repos behind it (#151)', () => {
    fabricate(work);
    const { status, json, md, stderr } = tables(work);
    assert.equal(status, 0, stderr);
    assert.deepEqual(Object.keys(json.perLanguage), ['callSite', 'functionPair']);
    assert.deepEqual(Object.keys(json.perLanguage.callSite), ['python', 'go', 'typescript', 'javascript']);
    const py = json.perLanguage.callSite.python;
    assert.equal(py.status, 'scored'); assert.deepEqual(py.repos, ['requests', 'click']); assert.deepEqual(py.notRun, []);
    assert.equal(py.subjects.codegraph.precision.macro, 0.9); assert.equal(py.subjects.codegraph.precision.n, 2);
    assert.equal(py.subjects.codegraph.recall.macro, 0.8); assert.deepEqual(py.subjects.codegraph.recall.macroCI, [0.8, 0.8]);
    assert.ok(!('noInterval' in py.subjects.codegraph.recall));
    const fp = json.perLanguage.functionPair.python.subjects['code-graph-rag'];
    assert.ok(Math.abs(fp.precision.macro - 8 / 9) < 1e-12); assert.ok(Math.abs(fp.recall.macro - 0.8) < 1e-12);
    assert.match(md, /## T2 compiler agreement per language[\s\S]*### Call-site track[\s\S]*### Function-pair track[\s\S]*## Per repo, with the coverage waterfall/);
    assert.match(md, row('python', 'codegraph', '2: requests, click', '90.0% [90.0-90.0] n=2', '80.0% [80.0-80.0] n=2'));
    assert.match(md, row('python', 'code-graph-rag', '2: requests, click', '88.9% [88.9-88.9] n=2', '80.0% [80.0-80.0] n=2'));
  });
  check('a language with one repository says so and has no interval (#151)', () => {
    fabricate(work);
    const { json, md } = tables(work);
    const go = json.perLanguage.callSite.go.subjects.codegraph;
    assert.equal(go.recall.n, 1); assert.equal(go.recall.noInterval, 'one repository with a rate'); assert.deepEqual(go.recall.macroCI, [null, null]);
    assert.match(md, row('go', 'codegraph', '1: mux', '90.0% n=1 (one repository with a rate: no interval)', '80.0% n=1 (one repository with a rate: no interval)'));
    assert.match(md, /a cell over one repository with a rate \(n=1\) has no interval/);
    // the rule is the cell's: python has two repos, but where one failed its precision has one repo with a rate
    fabricate(work, { failed: 'click' });
    const py = tables(work).json.perLanguage.callSite.python.subjects.codegraph.precision;
    assert.deepEqual([py.n, py.noInterval], [1, 'one repository with a rate']);
  });
  check('per language, a failed run is scored: recall 0, precision left out and null, never 0 (SPEC §8, #151)', () => {
    fabricate(work, { failed: ['click', 'mux'] });
    const { json, md } = tables(work);
    const py = json.perLanguage.callSite.python.subjects.codegraph;
    assert.deepEqual(py.failed, ['click']); assert.equal(py.recall.macro, 0.4); assert.equal(py.recall.n, 2);
    assert.equal(py.precision.macro, 0.9); assert.equal(py.precision.n, 1); assert.deepEqual(py.precision.zeroDenominator, ['click']);
    assert.equal(json.perLanguage.functionPair.python.subjects.codegraph.recall.macro, 0.4);
    // its only repo failed: precision has no repo (null), recall is 0
    const go = json.perLanguage.callSite.go.subjects.codegraph;
    assert.equal(go.precision.macro, null); assert.equal(go.precision.n, 0); assert.equal(go.recall.macro, 0);
    assert.deepEqual(json.perLanguage.callSite.python.subjects['code-graph-rag'].failed, []);
    assert.match(md, row('python', 'codegraph', '2: requests, click; failed (scored as misses, SPEC §8): click', '90.0% n=1 (one repository with a rate: no interval)', '40.0% [0.0-80.0] n=2'));
    assert.match(md, row('go', 'codegraph', '1: mux; failed (scored as misses, SPEC §8): mux', '- n=0', '0.0% n=1 (one repository with a rate: no interval)'));
  });
  check('per language, a repo one subject never ran is left out for every subject; a language with none left is not run (SPEC §8, #151)', () => {
    fabricate(work, { missingDir: 'mux-code-graph-rag' });
    const { json, md } = tables(work);
    for (const track of ['callSite', 'functionPair']) {
      const go = json.perLanguage[track].go;
      assert.equal(go.status, 'not run'); assert.deepEqual(go.repos, []); assert.deepEqual(go.notRun, ['mux']);
      assert.deepEqual(go.subjects.codegraph, { precision: null, recall: null });
    }
    assert.match(md, row('go', 'every subject', '0 (not run: mux)', 'not run (SPEC §8)', 'not run (SPEC §8)'));
    fabricate(work, { missingDir: 'click-code-graph-rag' });
    const py = tables(work).json.perLanguage.callSite.python;
    assert.deepEqual([py.status, py.repos, py.notRun, py.subjects.codegraph.recall.n], ['scored', ['requests'], ['click'], 1]);
  });
  check('per language, codebase-memory-mcp\'s call-site cells are n/a (null), failed or not; its pairs are scored (SPEC §3, §8, #151)', () => {
    fabricate(work, { sfxs: ['', '-code-graph-rag', '-codebase-memory-mcp'], noLines: CBM, failed: `${repos[0]}-codebase-memory-mcp` });
    const { json, md } = tables(work);
    for (const l of ['python', 'go']) {
      const c = json.perLanguage.callSite[l].subjects['codebase-memory-mcp'];
      assert.equal(c.precision, null, l); assert.equal(c.recall, null, l); assert.equal(c.notApplicable, 'records no site lines (SPEC §3)', l);
    }
    // the call-site cell averages no row of it, so lists no failure; the function-pair cell does (SPEC §3, §8)
    assert.deepEqual(json.perLanguage.callSite.python.subjects['codebase-memory-mcp'].failed, []);
    const fp = json.perLanguage.functionPair.python.subjects['codebase-memory-mcp'];
    assert.ok(Math.abs(fp.recall.macro - 0.4) < 1e-12); assert.deepEqual(fp.failed, [repos[0]]);
    assert.match(md, row('python', 'codebase-memory-mcp', '2: requests, click', 'n/a: records no site lines (SPEC §3)', 'n/a'));
    assert.match(md, new RegExp(`^\\| python \\| codebase-memory-mcp \\| 2: requests, click; failed \\(scored as misses, SPEC §8\\): ${repos[0]} \\| [\\d.]+% `, 'm'));
    assert.match(md, row('go', 'codebase-memory-mcp', '1: mux', 'n/a: records no site lines (SPEC §3)', 'n/a'));
    // the JSON writes n/a as null, never 0
    assert.match(JSON.stringify(json.perLanguage.callSite.go.subjects['codebase-memory-mcp']), /^\{"precision":null,"recall":null,/);
  });
  check('the unaligned-by-reason rows carry the per-repo labels: failed, diagnostic, and no site lines (#244 review N1, N2, G1)', () => {
    fabricate(work, { sfxs: ['', '-code-graph-rag', '-codebase-memory-mcp'], noLines: CBM, failed: `${repos[0]}-codebase-memory-mcp`, sites: true });
    const { json, md } = tables(work, ['--noise', noise]);
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const block = md.split('## Unaligned call edges by reason')[1].split('\n## ')[0];
    const perRepo = md.split('## Per repo, with the coverage waterfall')[1].split('\n## ')[0];
    // N2: a failed row has the per-repo table's label.
    const failed = `${repos[0]} (FAILED: scored as misses)`;
    assert.match(perRepo, new RegExp(`^\\| codebase-memory-mcp \\| ${esc(failed)} \\|`, 'm'));
    assert.match(block, new RegExp(`^\\| codebase-memory-mcp \\| ${esc(failed)} \\| 0 \\| 0 \\| 0 \\| 0 \\| 0 \\|$`, 'm'));
    // N1: a repo in a diagnostic language is marked, as in the tier table.
    const go = json.subjects.codegraph.rows.find((x) => x.language === 'go').repo;
    assert.match(block, new RegExp(`^\\| codegraph \\| ${esc(go)} \\(diagnostic\\) \\|`, 'm'));
    assert.match(block, new RegExp(`^\\| codegraph \\| ${esc(repos.find((r) => r !== go))} \\|`, 'm'));
    // The matched-by-verdict table carries the same two labels (#262).
    const matched = md.split('## Matched call edges by verdict')[1].split('\n## ')[0];
    assert.ok(matched.includes(`\n| codebase-memory-mcp | ${failed} | n/a: `), 'failed label');
    assert.ok(matched.includes(`\n| codegraph | ${go} (diagnostic) | `), 'diagnostic label');
    // G1: every row of every subject is listed, codebase-memory-mcp (no site lines) included, and sums.
    const lines = block.split('\n').filter((l) => /^\| (codegraph|code-graph-rag|codebase-memory-mcp) \|/.test(l));
    assert.equal(lines.length, Object.values<any>(json.subjects).reduce((a, v) => a + v.rows.length, 0));
    assert.equal(lines.filter((l) => l.startsWith('| codebase-memory-mcp |')).length, repos.length);
    for (const l of lines) { const c = l.split('|').slice(3, 8).map((x) => Number(x.trim())); assert.equal(c[0], c[1] + c[2] + c[3] + c[4], l); }
  });
  check('forward skipped edges are shown by reason, guessed and other apart, summing to the per-repo cell (SPEC §7, #247)', () => {
    fabricate(work, { sfxs: ['', '-code-graph-rag', '-codebase-memory-mcp'], noLines: CBM, failed: `${repos[0]}-codebase-memory-mcp`, sites: true });
    const f = path.join(work, `w-pub-${repos[0]}-code-graph-rag`, 'out.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    j.skipped = { 'guessed:heuristic': 3, 'skip-framework-self-site': 5, 'guessed:ambiguous': 2, 'no-site-line': 1 };
    fs.writeFileSync(f, JSON.stringify(j));
    const { json, md } = tables(work, ['--noise', noise]);
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(md, /## Unaligned call edges by reason/); assert.doesNotMatch(md, /Unaligned call sites by reason/);
    assert.match(md, /## Skipped call edges by reason/);
    const block = md.split('## Skipped call edges by reason')[1].split('\n## ')[0];
    const perRepo = md.split('## Per repo, with the coverage waterfall')[1].split('\n## ')[0];
    assert.match(block, /^\| subject \| repo \| skipped \| guessed \(by provenance\) \| other \(by rule\) \|$/m);
    // reasons sorted, guessed apart from the rules, and the per-repo cell agrees
    assert.match(block, new RegExp(`^\\| code-graph-rag \\| ${esc(repos[0])} \\| 11 \\| guessed:ambiguous 2, guessed:heuristic 3 \\| no-site-line 1, skip-framework-self-site 5 \\|$`, 'm'));
    assert.match(perRepo, new RegExp(`^\\| code-graph-rag \\| ${esc(repos[0])} \\| [^|]+ \\| \\d+ \\| 5 / 6 \\|`, 'm'));
    // a row with nothing skipped shows '-', failed and diagnostic labels as in the unaligned section (#244)
    assert.match(block, new RegExp(`^\\| codebase-memory-mcp \\| ${esc(repos[0])} \\(FAILED: scored as misses\\) \\| 0 \\| - \\| - \\|$`, 'm'));
    const go = json.subjects.codegraph.rows.find((x) => x.language === 'go').repo;
    assert.match(block, new RegExp(`^\\| codegraph \\| ${esc(go)} \\(diagnostic\\) \\| 0 \\| - \\| - \\|$`, 'm'));
    // every row of every subject is listed, and each row's two cells sum to the per-repo "guessed / other"
    const sum = (cell) => cell.trim() === '-' ? 0 : cell.split(', ').reduce((a, x) => a + Number(x.slice(x.lastIndexOf(' ') + 1)), 0);
    const lines = block.split('\n').filter((l) => /^\| (codegraph|code-graph-rag|codebase-memory-mcp) \|/.test(l));
    assert.equal(lines.length, Object.values<any>(json.subjects).reduce((a, v) => a + v.rows.length, 0));
    for (const l of lines) {
      const [, subj, repo, total, g, o] = l.split('|').map((x) => x.trim());
      const pr = perRepo.split('\n').find((x) => x.startsWith(`| ${subj} | ${repo.replace(' (diagnostic)', '')} |`));
      assert.ok(pr, l);
      const [pg, po] = pr.split('|')[5].split('/').map((x) => Number(x.trim()));
      assert.deepEqual([sum(g), sum(o), Number(total)], [pg, po, pg + po], l);
    }
  });
  check('skipped reason keys are escaped for markdown and sorted by byte order (#250 review F1, F5)', () => {
    fabricate(work);
    const f = path.join(work, `w-pub-${repos[0]}-code-graph-rag`, 'out.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    // A provenance is the subject's own string: it may hold '|' or a newline, and case orders by byte, not locale.
    j.skipped = { 'guessed:a|b': 2, 'guessed:x\ny': 1, 'guessed:Zeta': 1, 'guessed:alpha': 1, 'skip-x': 1 };
    fs.writeFileSync(f, JSON.stringify(j));
    const { md } = tables(work);
    const block = md.split('## Skipped call edges by reason')[1].split('\n## ')[0];
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const want = `| code-graph-rag | ${repos[0]} | 6 | guessed:Zeta 1, guessed:alpha 1, guessed:a\\|b 2, guessed:x y 1 | skip-x 1 |`;
    assert.match(block, new RegExp(`^${esc(want)}$`, 'm'));
    // every row keeps exactly five cells: no unescaped '|' and no line split
    for (const l of block.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| subject'))) assert.equal((l.match(/(?<!\\)\|/g) ?? []).length, 6, l);
  });
  check('per language, a diagnostic language is left out on both tracks with its reason (SPEC §9, #151)', () => {
    fabricate(work, { sites: true });
    const { json, md } = tables(work, ['--noise', noise]);
    for (const track of ['callSite', 'functionPair']) {
      const go = json.perLanguage[track].go;
      assert.equal(go.status, 'diagnostic'); assert.match(go.reason, /^unmeasured: disagree/); assert.deepEqual(go.subjects.codegraph, { precision: null, recall: null });
      assert.equal(json.perLanguage[track].python.status, 'scored');
    }
    assert.match(md, row('go (diagnostic)', 'every subject', '1: mux', 'left out: diagnostic (SPEC §9)', 'left out: diagnostic (SPEC §9)'));
  });
  check('a canonical cut shows the per-language cells of the full four-subject table, gated over every canonical subject (SPEC §9, §10, #151)', () => {
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM, failed: ['mux', 'mux-code-graph-rag', 'click-code-review-graph'] });
    const all = tables(work, ['--canonical', ...canonicalInputs()]);
    assert.equal(all.status, 0, all.stderr);
    assert.deepEqual(Object.keys(all.json.perLanguage.callSite.python.subjects), CANONICAL_SUBJECTS);
    assert.equal(all.json.perLanguage.callSite.go.status, 'diagnostic'); // codegraph and code-graph-rag failed on mux, the others ran
    for (const set of ['codebase-memory-mcp,code-review-graph', 'code-review-graph']) {
      const cut = tables(work, ['--canonical', '--subjects', set, ...canonicalInputs()]);
      assert.equal(cut.status, 0, cut.stderr);
      for (const track of ['callSite', 'functionPair']) for (const [l, x] of Object.entries<any>(cut.json.perLanguage[track])) {
        assert.equal(x.status, all.json.perLanguage[track][l].status, `${set} ${track} ${l}`);
        for (const s of set.split(',')) assert.deepEqual(x.subjects[s], all.json.perLanguage[track][l].subjects[s], `${set} ${track} ${l} ${s}`);
      }
    }
    assert.match(all.md, row('python', 'code-review-graph', '2: requests, click; failed (scored as misses, SPEC §8): click', '90.0% n=1 (one repository with a rate: no interval)', '40.0% [0.0-80.0] n=2'));
  });
  check('per language, function-pair cells over results recorded before the track say so, null in the JSON (#151)', () => {
    fabricate(work, { noPairs: 'mux' });
    const { json, md } = tables(work);
    const go = json.perLanguage.functionPair.go.subjects.codegraph;
    assert.equal(go.precision, null); assert.equal(go.recall, null); assert.deepEqual(go.noPairs, ['mux']);
    assert.match(md, row('go', 'codegraph', '1: mux', 'no function-pair results (recorded before the track)', 'no function-pair results (recorded before the track)'));
    // the call-site track is unaffected
    assert.equal(json.perLanguage.callSite.go.subjects.codegraph.recall.macro, 0.8);
    fabricate(work, { noPairs: 'click' });
    const r = tables(work);
    assert.deepEqual(r.json.perLanguage.functionPair.python.subjects.codegraph.noPairs, ['click']);
    assert.equal(r.json.perLanguage.functionPair.python.subjects.codegraph.recall.n, 1);
    assert.match(r.md, row('python', 'codegraph', '2: requests, click; no function-pair results (recorded before the track): click', '88.9% n=1 (one repository with a rate: no interval)', '80.0% n=1 (one repository with a rate: no interval)'));
  });
  check('a half-finished w-pub-<repo> is refused or left out by name, never replaced by the complete w-<repo> beside it (#161)', () => {
    const r0 = repos[0]; const DIR = `w-pub-${r0}`;
    const cases: [string, string[]][] = [['nothing', ['out.json', 'out-missing.json']], ['out.json only', ['out-missing.json']], ['out-missing.json only', ['out.json']]];
    for (const [holds, gone] of cases) {
      fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM });
      fs.cpSync(path.join(work, DIR), path.join(work, `w-${r0}`), { recursive: true });
      for (const f of gone) fs.rmSync(path.join(work, DIR, f));
      const dev = tables(work); assert.equal(dev.status, 0, dev.stderr);
      assert.deepEqual(dev.json.missingRuns, [`${r0} (codegraph: half-finished ${DIR})`], holds);
      assert.ok(!dev.json.averagedRepos.includes(r0)); assert.match(dev.md, new RegExp(`Not run .*${r0} \\(codegraph: half-finished ${DIR}\\)`));
      // canonical tables refuse it, shown or not
      for (const set of ['codegraph', 'code-review-graph']) {
        const c = tables(work, ['--canonical', '--subjects', set, ...canonicalInputs()]);
        assert.equal(c.status, 2, `${holds}, ${set}`); assert.ok(c.stderr.includes(`missing: ${r0} (codegraph: half-finished ${DIR})`), c.stderr);
      }
    }
    // the other way round, a complete w-pub-<repo> is read whatever lies in w-<repo>
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM }); fs.mkdirSync(path.join(work, `w-${r0}`));
    assert.deepEqual(tables(work).json.missingRuns, []);
    // w-pub-<repo> holds only code-graph-rag's run and w-<repo> only codegraph's: both are read
    fabricate(work); fs.renameSync(path.join(work, DIR), path.join(work, `w-${r0}`));
    assert.deepEqual(tables(work).json.missingRuns, []);
  });
  check('a subject with only half-finished runs is not chosen by default, and is named (#161)', () => {
    fabricate(work); const stray = `w-pub-${repos[1]}-code-review-graph`;
    write(path.join(work, stray, 'out.json'), { buckets: {}, spec: SPEC_VERSION });
    const d = tables(work); assert.equal(d.status, 0, d.stderr);
    assert.deepEqual(Object.keys(d.json.subjects), ['codegraph', 'code-graph-rag']); assert.deepEqual(d.json.averagedRepos, repos);
    for (const text of [d.md, d.stderr]) assert.ok(text.includes(`Not chosen, only half-finished runs: code-review-graph (${stray})`), text.slice(0, 900));
    // named with --subjects, it is tabled, and its repos are left out as SPEC §8 says
    assert.deepEqual(tables(work, ['--subjects', 'codegraph,code-review-graph']).json.averagedRepos, []);
  });
  check('strict tables refuse a subject with only half-finished runs; one with no directory at all is no gap (#161)', () => {
    fabricate(work, { sites: true }); const clean = tables(work, ['--strict', ...canonicalInputs()]); assert.equal(clean.status, 0, clean.stderr);
    const stray = `w-pub-${repos[1]}-code-review-graph`; write(path.join(work, stray, 'out.json'), { buckets: {}, spec: SPEC_VERSION });
    const s = tables(work, ['--strict', ...canonicalInputs()]);
    assert.equal(s.status, 2); assert.ok(s.stderr.includes(`strict tables need every run; missing: ${repos[1]} (code-review-graph: half-finished ${stray})`), s.stderr);
    // naming the subjects is a choice: the stray directory is none of theirs
    assert.equal(tables(work, ['--strict', '--subjects', 'codegraph,code-graph-rag', ...canonicalInputs()]).status, 0);
  });
  check('the versions of the runs only the noise gate reads are named, and another major among them is marked or refused (SPEC §10, §12)', () => {
    const major = SPEC_VERSION.replace(/\.\d+$/, ''); const line = (md) => /^Oracle results read were recorded under: (.*)\.$/m.exec(md)?.[1];
    const respec = (d, spec) => { for (const f of ['out.json', 'out-missing.json']) { const p = path.join(work, d, f); write(p, { ...JSON.parse(fs.readFileSync(p, 'utf8')), spec }); } };
    // a minor that is never the current one
    fabricate(work, { sites: true }); respec(`w-pub-${repos[0]}`, `${major}.999`); const only = ['--subjects', 'code-graph-rag', '--noise', noise];
    const minor = tables(work, only); assert.equal(minor.status, 0, minor.stderr);
    assert.equal(line(minor.md), `${SPEC_VERSION}, ${major}.999`); assert.deepEqual(minor.json.otherSpec, []);
    assert.equal(line(tables(work, ['--subjects', 'code-graph-rag']).md), SPEC_VERSION, 'without the gate, codegraph is not read');
    respec(`w-pub-${repos[0]}`, 'SPEC v1.0');
    const dev = tables(work, only); assert.equal(line(dev.md), `SPEC v1.0, ${SPEC_VERSION}`);
    assert.deepEqual(dev.json.otherSpec, [`${repos[0]} (codegraph, noise gate only: SPEC v1.0)`]);
    const strict = tables(work, ['--strict', ...only, ...canonicalInputs()]);
    assert.equal(strict.status, 2); assert.match(strict.stderr, /strict tables need SPEC v\d+ results; got: .*codegraph, noise gate only: SPEC v1\.0/);
  });
  check('a spec that is not a string is listed as recorded and marked, not a crash', () => {
    fabricate(work); const p = path.join(work, `w-pub-${repos[0]}`, 'out.json'); write(p, { ...JSON.parse(fs.readFileSync(p, 'utf8')), spec: 8 });
    const d = tables(work); assert.equal(d.status, 0, d.stderr); assert.deepEqual(d.json.specsRead, [8, SPEC_VERSION]); assert.equal(d.json.otherSpec.length, 1);
  });
  check('the tables name the spec versions their oracle results were recorded under (SPEC §12, v8.8)', () => {
    const major = SPEC_VERSION.replace(/\.\d+$/, ''); const line = (md) => /^Oracle results read were recorded under: (.*)\.$/m.exec(md)?.[1];
    const respec = (d, spec) => { for (const f of ['out.json', 'out-missing.json']) { const p = path.join(work, d, f); write(p, { ...JSON.parse(fs.readFileSync(p, 'utf8')), spec }); } };
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM, spec: `${major}.0` }); respec(`w-pub-${repos[0]}`, `${major}.10`); respec(`w-pub-${repos[1]}`, `${major}.9`);
    // a canonical cut of earlier minors: accepted, and the runs of the subjects it does not show count too
    for (const set of [[], ['--subjects', 'code-review-graph']]) {
      const c = tables(work, ['--canonical', ...set, ...canonicalInputs(`${major}.0`)]); assert.equal(c.status, 0, c.stderr);
      assert.equal(line(c.md), `${major}.0, ${major}.9, ${major}.10`); assert.deepEqual(c.json.specsRead, [`${major}.0`, `${major}.9`, `${major}.10`]);
    }
    fabricate(work); respec(`w-pub-${repos[0]}`, undefined); assert.equal(line(tables(work).md), `${SPEC_VERSION}, unrecorded`);
  });
  check('the call-site repos column says which repos a subject\'s cell leaves out for want of site lines (SPEC §3)', () => {
    fabricate(work, { noLines: 'click' }); const { md, json } = tables(work);
    const callSite = md.slice(md.indexOf('### Call-site track'), md.indexOf('### Function-pair track')); const pairs = md.slice(md.indexOf('### Function-pair track'));
    const py = json.perLanguage.callSite.python.repos; assert.ok(py.includes('click') && py.length > 1);
    assert.match(callSite, new RegExp(`^\\| python \\| codegraph \\| ${py.length}: ${py.join(', ')}; left out, no site lines \\(SPEC §3\\): click \\|`, 'm'));
    assert.match(callSite, new RegExp(`^\\| python \\| code-graph-rag \\| ${py.length}: ${py.join(', ')} \\|`, 'm')); assert.doesNotMatch(pairs, /left out, no site lines/);
  });
  check('results of an earlier minor of this spec major are accepted by strict and canonical tables; another major is refused (SPEC §12)', () => {
    const [, major, minor] = SPEC_VERSION.match(/^SPEC v(\d+)\.(\d+)$/) ?? [];
    assert.ok(major, SPEC_VERSION);
    const otherMinor = `SPEC v${major}.${minor === '0' ? 1 : 0}`; const otherMajor = `SPEC v${Number(major) - 1}.0`;
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM, spec: otherMinor });
    const strictRun = tables(work, ['--strict', ...canonicalInputs(otherMinor)]);
    assert.equal(strictRun.status, 0, strictRun.stderr);
    assert.deepEqual(strictRun.json.otherSpec, []); assert.doesNotMatch(strictRun.md, /Inputs scored under another spec major/);
    const canon = tables(work, ['--canonical', ...canonicalInputs(otherMinor)]);
    assert.equal(canon.status, 0, canon.stderr);
    // the tables still name the version they apply
    assert.equal(canon.json.spec, SPEC_VERSION); assert.match(canon.md, new RegExp(`Scored under ${SPEC_VERSION.replace('.', '\\.')} `));
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM, spec: otherMajor });
    const refused = tables(work, ['--canonical', ...canonicalInputs()]);
    assert.equal(refused.status, 2); assert.match(refused.stderr, /canonical tables need SPEC v\d+ results; got: /);
    assert.match(tables(work).md, /Inputs scored under another spec major/);
    fabricate(work, { sfxs: FOUR, sites: true, noLines: CBM });
    const t1 = tables(work, ['--canonical', ...canonicalInputs(otherMajor)]);
    assert.equal(t1.status, 2); assert.match(t1.stderr, /need T1 PyCG results scored under SPEC v\d+/);
  });
  // SPEC §9 (v8.4, #223): the paired difference between two subjects, over the repos where both have a rate.
  const setRecall = (r: string, sfx: string, found: number, noRef: number) => {
    const f = path.join(work, `w-pub-${r}${sfx}`, 'out-missing.json'); const o = JSON.parse(fs.readFileSync(f, 'utf8'));
    o.buckets = { 'missing|found|py|method': found, 'missing|no-ref|py|method': noRef }; fs.writeFileSync(f, JSON.stringify(o));
  };
  const pair = (json, metric, a = 'codegraph', b = 'code-graph-rag') => json.pairedDifferences[metric].find((x) => x.a === a && x.b === b);
  // SPEC §9: an interval from 5 repos, a drop-one range from 3. The checks below need a dev split of at least 5.
  const MIN_INTERVAL = 5; const MIN_DROP = 3; const m = repos.length;
  assert.ok(m >= MIN_INTERVAL, `the paired-difference checks need ${MIN_INTERVAL} dev repos, got ${m}`);
  check('identical per-repo rates give a paired difference of 0 with interval [0, 0] (SPEC §9, #223)', () => {
    fabricate(work);
    const { status, json, md } = tables(work);
    assert.equal(status, 0);
    assert.deepEqual(Object.keys(json.pairedDifferences), ['precision strict', 'recall strict', 'pair precision', 'pair recall']);
    for (const metric of Object.keys(json.pairedDifferences)) {
      const d = pair(json, metric);
      assert.deepEqual([d.n, d.diff, d.ci, d.dropOne, d.crossesZero], [m, 0, [0, 0], [0, 0], true], metric);
    }
    const at = (h: string) => md.indexOf(h);
    assert.ok(at('## T2 compiler agreement per language') < at('## T2 differences between subjects (paired)') && at('## T2 differences between subjects (paired)') < at('## Per repo'));
    assert.ok(md.includes(`| codegraph − code-graph-rag | +0.0 pts [+0.0, +0.0] n=${m}; drop-one +0.0 to +0.0 (reaches or crosses zero) |`));
  });
  check('a constant per-repo offset gives that offset with a zero-width interval (SPEC §9, #223)', () => {
    fabricate(work);
    for (const r of repos) { setRecall(r, '', 3, 1); setRecall(r, '-code-graph-rag', 1, 1); }
    const d = pair(tables(work).json, 'recall strict');
    assert.deepEqual([d.n, d.diff, d.ci, d.dropOne, d.crossesZero], [repos.length, 0.25, [0.25, 0.25], [0.25, 0.25], false]);
  });
  check('a paired difference over fewer than 5 repos has no interval, under 3 no drop-one range; a range reaching zero is named (SPEC §9, #223)', () => {
    // a failed run has no precision (0/0): failing m - 4 repos leaves the pair 4 repos with a rate, m - 2 leaves 2
    fabricate(work, { failed: repos.slice(0, m - (MIN_INTERVAL - 1)) });
    let d = pair(tables(work).json, 'precision strict');
    assert.equal(d.n, MIN_INTERVAL - 1); assert.deepEqual(d.ci, [null, null]); assert.match(d.noInterval, /under 5 repositories/); assert.deepEqual(d.dropOne, [0, 0]);
    fabricate(work, { failed: repos.slice(0, m - (MIN_DROP - 1)) });
    d = pair(tables(work).json, 'precision strict');
    assert.equal(d.n, MIN_DROP - 1); assert.deepEqual(d.dropOne, [null, null]); assert.equal(d.crossesZero, null, 'no drop-one range: no claim either way (review F5)');
    // one repo 25 points apart, the rest equal: the drop-one range reaches zero
    fabricate(work);
    repos.forEach((r, i) => { setRecall(r, '', i ? 1 : 3, 1); setRecall(r, '-code-graph-rag', 1, 1); });
    let out = tables(work);
    d = pair(out.json, 'recall strict');
    assert.deepEqual([d.dropOne[0], d.dropOne[1], d.crossesZero], [0, 0.25 / (m - 1), true]);
    assert.ok(out.md.includes(`drop-one +0.0 to +${(25 / (m - 1)).toFixed(1)} (reaches or crosses zero)`));
    // a mean of exactly 0 whose drop-one range crosses zero is named too (review F1)
    fabricate(work);
    repos.forEach((r, i) => { setRecall(r, '', i === 0 ? 3 : 1, 1); setRecall(r, '-code-graph-rag', i === 1 ? 3 : 1, 1); });
    out = tables(work);
    d = pair(out.json, 'recall strict');
    assert.deepEqual([d.diff, d.dropOne[0] < 0, d.dropOne[1] > 0, d.crossesZero], [0, true, true, true]);
    // a leave-one-out mean that is 0 exactly, which floating point computes as +1.4e-17, still reaches zero (review F4)
    fabricate(work);
    const counts = [[[9, 1], [7, 3]], [[2, 8], [5, 5]], [[5, 5], [8, 2]], [[5, 5], [1, 9]], [[9, 1], [1, 9]]];
    repos.forEach((r, i) => { const [cg, cgr] = counts[i] ?? [[1, 1], [1, 1]]; setRecall(r, '', ...cg as [number, number]); setRecall(r, '-code-graph-rag', ...cgr as [number, number]); });
    out = tables(work);
    d = pair(out.json, 'recall strict');
    assert.deepEqual([d.dropOne[0], d.crossesZero], [0, true]);
    assert.doesNotMatch(out.md, /−0\.0/);
  });
  check('a pair with a subject that records no site lines has no call-site difference; a third subject moves no pair (SPEC §9, #223)', () => {
    fabricate(work, { sfxs: FOUR });
    repos.forEach((r, i) => { setRecall(r, '', 3 + i, 1); setRecall(r, '-code-graph-rag', 1, 1 + i); });
    const four = tables(work).json;
    const cbm = pair(four, 'recall strict', 'codegraph', 'codebase-memory-mcp');
    assert.match(cbm.notApplicable, /records no site lines/); assert.equal(cbm.n, 0); assert.equal(cbm.crossesZero, null);
    assert.equal(pair(four, 'pair recall', 'codegraph', 'codebase-memory-mcp').n, repos.length);
    const two = tables(work, ['--subjects', 'codegraph,code-graph-rag']).json;
    assert.deepEqual(pair(two, 'recall strict'), pair(four, 'recall strict'));
    assert.deepEqual(two.pairedDifferences['recall strict'].map((x) => `${x.a}-${x.b}`), ['codegraph-code-graph-rag']);
    assert.deepEqual(four.pairedDifferences['recall strict'].map((x) => `${x.a}-${x.b}`).slice(0, 3), ['codegraph-code-graph-rag', 'codegraph-codebase-memory-mcp', 'codegraph-code-review-graph']);
  });
  // SPEC §7, §9 (v8.6, #257): the judged share and bounds beside headline precision, and each call-site pair's sensitivity.
  const setForward = (r: string, sfx: string, buckets: Record<string, number>, skipped: Record<string, number> = {}) => {
    const f = path.join(work, `w-pub-${r}${sfx}`, 'out.json'); const o = JSON.parse(fs.readFileSync(f, 'utf8'));
    o.buckets = buckets; o.skipped = skipped; fs.writeFileSync(f, JSON.stringify(o));
  };
  const SKIPS = { 'guessed:heuristic': 3, 'no-site-line': 1, 'skip-composite-literal': 5, 'corpus-exclude': 1 };
  check('headline precision shows the judged share and its bounds; guessed and out-of-scope edges stay out of both (SPEC §7, v8.6, #257)', () => {
    fabricate(work);
    // codegraph: judged 10 (9 ok, 1 wrong), unjudgeable 3 (2 unaligned + 1 no-site-line); 3 guessed and 6 out of scope apart
    for (const r of repos) { setForward(r, '', { 'ok|calls': 9, 'wrong-target|calls|-|method>method': 1, 'no-scip-ref|calls|-|method>-': 2 }, SKIPS); setForward(r, '-code-graph-rag', { 'ok|calls': 8, 'wrong-target|calls|-|method>method': 2 }); }
    const { status, json, md } = tables(work);
    assert.equal(status, 0);
    const j = json.subjects.codegraph.judged;
    assert.equal(j.n, m); assert.deepEqual(j.noJudged, []);
    for (const k of ['macro', 'micro']) { assert.equal(j.share[k], 10 / 13); assert.equal(j.worst[k], 9 / 13); assert.equal(j.best[k], 12 / 13); }
    assert.equal(json.subjects['code-graph-rag'].judged.share.macro, 1);
    const row = json.subjects.codegraph.rows[0].fwd;
    assert.deepEqual([row.judgedShare, row.worst, row.best, row.unjudgeable, row.outOfScope], [[10, 13], [9, 13], [12, 13], 3, 6]);
    assert.ok(md.includes('| subject | precision strict (macro) | judged share (macro) | bounds (macro) |'));
    assert.match(md, new RegExp(`^\\| codegraph \\| 90\\.0% \\[90\\.0-90\\.0\\] n=${m} \\| 76\\.9% n=${m} \\| 69\\.2%–92\\.3% \\|$`, 'm'));
    assert.match(md, /judged share is judged ÷ \(judged \+ unjudgeable\)/);
  });
  check('a subject without site lines has no judged share; a repo with no judged edge is listed; a failed run is left out (SPEC §3, §8, v8.6, #257)', () => {
    fabricate(work, { sfxs: FOUR, failed: `${repos[1]}` });
    setForward(repos[0], '', { 'no-scip-ref|calls|-|method>-': 4 });
    const { json, md } = tables(work);
    const j = json.subjects.codegraph.judged;
    assert.deepEqual(j.noJudged, [repos[0]]); assert.equal(j.n, m - 2);
    // #267 review F2: the cell says how many repos were left out for having no judged edge
    assert.match(md, new RegExp(`^\\| codegraph \\| [^|]+ \\| [0-9.]+% n=${m - 2} \\(1 with no judged edge, left out\\) \\| [0-9.]+%–[0-9.]+% \\|$`, 'm'));
    // #267 review F8: no repo with a rate prints '-' for the bounds, not '-–-'
    for (const r of repos) setForward(r, '', { 'no-scip-ref|calls|-|method>-': 4 });
    const none = tables(work).md;
    assert.match(none, new RegExp(`^\\| codegraph \\| - n=0 \\| - n=0 \\(${m} with no judged edge, left out\\) \\| - \\|$`, 'm'));
    assert.match(json.subjects['codebase-memory-mcp'].judged.notApplicable, /records no site lines/);
    assert.match(md, /^\| codebase-memory-mcp \| n\/a: records no site lines \(SPEC §3\) \| n\/a \| n\/a \|$/m);
  });
  check('each call-site pair carries its range under the bounds, the sensitivity line and the one-arm slice (SPEC §9, v8.6, #257)', () => {
    fabricate(work, { sfxs: FOUR });
    for (const r of repos) { setForward(r, '', { 'ok|calls': 9, 'wrong-target|calls|-|method>method': 1, 'no-scip-ref|calls|-|method>-': 2 }, SKIPS); setForward(r, '-code-graph-rag', { 'ok|calls': 8, 'wrong-target|calls|-|method>method': 2 }); }
    const { json, md } = tables(work);
    const d = pair(json, 'precision strict');
    const sv = d.sensitivity;
    assert.equal(sv.state, 'slice'); assert.equal(sv.lead, 'codegraph');
    assert.ok(Math.abs(sv.range[0] - (9 / 13 - 0.8)) < 1e-12 && Math.abs(sv.range[1] - (12 / 13 - 0.8)) < 1e-12);
    assert.deepEqual(Object.keys(sv.line), ['L_A', 's_A', 'L_B', 's_B']);
    // the closed form agrees with a scan of the leader's rate over q, the other subject at its judged rate
    const rows = json.subjects.codegraph.rows.map((x) => x.fwd);
    const rate = (q) => rows.reduce((a, f) => a + (f.worst[0] + q * f.unjudgeable) / f.worst[1], 0) / rows.length;
    let scan = NaN; for (let q = 0; q <= 1; q += 1e-5) if (rate(q) >= 0.8) { scan = q; break; }
    assert.ok(Math.abs(sv.q - scan) < 1e-4, `${sv.q} vs ${scan}`); assert.ok(Math.abs(sv.q - (0.8 - 9 / 13) / (3 / 13)) < 1e-12);
    assert.ok(md.includes('| subjects (A − B) | precision strict | recall strict | precision strict under the bounds |'));
    assert.equal(sv.qOther, null); // code-graph-rag has no unjudgeable edge, so only codegraph's side can turn the sign
    // #267 round 2 G2: each slice is a condition with the other subject at its judged rate, not the only way the sign turns
    assert.ok(md.includes("range −10.8 to +12.3 pts; with code-graph-rag's at its judged rate, the sign turns if codegraph's unjudgeable edges agree under 46.7% |"));
    // a subject without site lines: no call-site pair, so no sensitivity; other metrics carry none
    assert.equal(pair(json, 'precision strict', 'codegraph', 'codebase-memory-mcp').sensitivity, null);
    assert.equal('sensitivity' in pair(json, 'recall strict'), false);
  });
  check('the sensitivity states: holds in every case, holds in the slice, a tie (SPEC §9, v8.6, #257)', () => {
    fabricate(work);
    for (const r of repos) { setForward(r, '', { 'ok|calls': 9, 'wrong-target|calls|-|method>method': 1 }); setForward(r, '-code-graph-rag', { 'ok|calls': 8, 'wrong-target|calls|-|method>method': 2, 'no-scip-ref|calls|-|method>-': 5 }); }
    let out = tables(work);
    assert.deepEqual([pair(out.json, 'precision strict').sensitivity.state, pair(out.json, 'precision strict').sensitivity.q], ['holds', null]);
    assert.ok(out.md.includes('range +3.3 to +36.7 pts: the sign holds in every case'));
    for (const r of repos) setForward(r, '-code-graph-rag', { 'ok|calls': 8, 'wrong-target|calls|-|method>method': 2, 'no-scip-ref|calls|-|method>-': 20 });
    out = tables(work);
    // #267 review F5: the trailing subject's side, codegraph at its judged rate: (0.9 − 8/30) / (20/30) = 95%
    const sv = pair(out.json, 'precision strict').sensitivity;
    assert.deepEqual([sv.state, sv.lead, sv.q], ['slice', 'codegraph', null]); assert.ok(Math.abs(sv.qOther - 0.95) < 1e-12);
    assert.ok(out.md.includes("range −3.3 to +63.3 pts; with codegraph's at its judged rate, the sign turns if code-graph-rag's unjudgeable edges agree over 95.0% |"));
    // #267 review F3, F4: a threshold of exactly 0 (a tie, not a turn), reached exactly or with float noise, turns no sign
    for (const r of repos) { setForward(r, '', { 'ok|calls': 8, 'no-scip-ref|calls|-|method>-': 2 }); setForward(r, '-code-graph-rag', { 'ok|calls': 8, 'wrong-target|calls|-|method>method': 2 }); }
    let x = tables(work); let t = pair(x.json, 'precision strict').sensitivity;
    // #267 round 2 G1: a range that reaches zero only at its end holds the sign; its worst corner ties
    assert.deepEqual([t.state, t.q, t.qOther], ['holds', null, null]);
    assert.ok(x.md.includes('range +0.0 to +20.0 pts: the sign holds in every case, at worst a tie |'));
    const oks = [8, 6, 2, 5, 4];
    repos.forEach((r, i) => { const ok = oks[i % 5]; setForward(r, '', { 'ok|calls': ok, 'no-scip-ref|calls|-|method>-': 10 - ok }); setForward(r, '-code-graph-rag', { 'ok|calls': 5, 'wrong-target|calls|-|method>method': 5 }); });
    x = tables(work); t = pair(x.json, 'precision strict').sensitivity;
    assert.equal(t.q, null); assert.doesNotMatch(x.md, /agree under 0\.0%/);
    // a range that crosses zero although neither subject's unjudgeable edges alone turn the sign: only both together can
    for (const r of repos) { setForward(r, '', { 'ok|calls': 88, 'wrong-target|calls|-|method>method': 2, 'no-scip-ref|calls|-|method>-': 10 }); setForward(r, '-code-graph-rag', { 'ok|calls': 7, 'wrong-target|calls|-|method>method': 1, 'no-scip-ref|calls|-|method>-': 2 }); }
    x = tables(work); t = pair(x.json, 'precision strict').sensitivity;
    assert.deepEqual([t.state, t.lead, t.q, t.qOther], ['slice', 'codegraph', null, null]);
    assert.ok(x.md.includes("range −2.0 to +28.0 pts; with either subject's at its judged rate, the other's alone cannot turn the sign; both together can |"));
    fabricate(work);
    out = tables(work);
    assert.deepEqual([pair(out.json, 'precision strict').sensitivity.state, pair(out.json, 'precision strict').sensitivity.lead], ['tie', null]);
    assert.ok(out.md.includes('range +0.0 to +0.0 pts; no difference'));
  });
  check('the judged share and sensitivity move no existing number: averages, intervals and paired differences match v8.5 (SPEC §9, v8.6, #257)', () => {
    fabricate(work, { sfxs: FOUR });
    // heterogeneous per-repo rates and counts, so a shifted bootstrap draw would change an interval
    FOUR.forEach((sfx, k) => repos.forEach((r, i) => {
      setForward(r, sfx, { 'ok|calls': 5 + 3 * i + k, 'wrong-target|calls|-|method>method': 1 + ((i + k) % 4), 'no-scip-ref|calls|-|method>-': (i * k) % 3 },
        { 'guessed:heuristic': i, 'no-site-line': (i + k) % 2, 'skip-composite-literal': k });
      setRecall(r, sfx, 4 + i + 2 * k, 1 + ((i * 3 + k) % 5));
    }));
    const { json } = tables(work);
    const paired = Object.fromEntries(Object.entries<any>(json.pairedDifferences).map(([k, xs]) => [k, xs.map(({ sensitivity, ...x }) => x)]));
    const cells = JSON.stringify({ subjects: Object.fromEntries(Object.entries<any>(json.subjects).map(([s, v]) => [s, v.agg])), perLanguage: json.perLanguage, paired });
    assert.equal(createHash('sha256').update(cells).digest('hex'), EXISTING_V85);
  });
  // SPEC §9 (v9.4, #108). Per repo and subject: non-test and test call sites and pairs, `hit` of 10 found in each part.
  const pairCounts = (oracle, matched, wrong) => ({ oracle, subject: matched + wrong, matched, subjectOnly: { oracleDisagrees: wrong, oracleSilent: 0 } });
  const sliced = (work, { subjects, hits, failed = [], old = [], bare = [], noPairs = [], noTest = [] }: { subjects: string[]; hits: (s: string, i: number) => { nonTest: number; test: number }; failed?: string[]; old?: string[]; bare?: string[]; noPairs?: string[]; noTest?: string[] }) => {
    fs.rmSync(work, { recursive: true, force: true });
    repos.forEach((r, i) => subjects.forEach((s) => {
      const dir = path.join(work, `w-pub-${r}${workSuffix(s)}`); const dead = failed.includes(`${r}/${s}`); const h = dead ? { nonTest: 0, test: 0 } : hits(s, i);
      const part = (slice, file) => Array.from({ length: 10 }, (_, k) => ({ site: `${file}:${k + 1}`, name: 'f', key: k < h[slice] ? 'missing|found|py|method' : 'missing|no-ref|py|method' }));
      const none = noTest.includes(r); const isBare = bare.includes(`${r}/${s}`);
      const missSites = [...part('nonTest', 'pkg/a.py'), ...part('test', none ? 'pkg/b.py' : 'tests/test_a.py')];
      const fwdSites = dead ? [] : (['nonTest', 'test'] as const).flatMap((slice) => Array.from({ length: h[slice] + 1 }, (_, k) => ({ site: `${slice === 'test' ? (none ? 'pkg/b.py' : 'tests/test_a.py') : 'pkg/a.py'}:${k + 1}`, name: 'f', key: k < h[slice] ? 'ok|calls' : 'wrong-target|calls' })));
      const tally = (xs) => xs.reduce((t, x) => ({ ...t, [x.key]: (t[x.key] ?? 0) + 1 }), {});
      const stub = dead ? { subjectFailed: 'timeout' } : {}; const lines = s !== 'codebase-memory-mcp'; const wrong = dead ? 0 : 1;
      write(path.join(dir, 'out.json'), { buckets: tally(fwdSites), skipped: {}, ...(isBare ? {} : { sites: fwdSites }), siteLines: lines, spec: SPEC_VERSION, ...stub });
      write(path.join(dir, 'out-missing.json'), { buckets: tally(missSites), sites: missSites, siteLines: lines, spec: SPEC_VERSION, ...stub, decorators: { total: 0, causes: {} },
        ...(noPairs.includes(`${r}/${s}`) ? {} : { pairs: PAIRS({ ...pairCounts(20, h.nonTest + h.test, 2 * wrong), ...(old.includes(`${r}/${s}`) ? {} : { slices: { nonTest: pairCounts(10, h.nonTest, wrong), test: pairCounts(10, h.test, wrong) } }) }) }) });
    }));
  };
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);
  const TWO = ['codegraph', 'code-graph-rag'];
  check('each track is scored on test and on non-test code, over the repos the headline uses (SPEC §9, v9.4, #108)', () => {
    sliced(work, { subjects: TWO, hits: (s) => (s === 'codegraph' ? { nonTest: 9, test: 4 } : { nonTest: 6, test: 8 }) });
    const { status, json, md, stderr } = tables(work); assert.equal(status, 0, stderr);
    for (const track of ['callSite', 'functionPair']) {
      const x = json.subjects.codegraph.slices[track];
      close(x.nonTest.recall.macro, 0.9); close(x.test.recall.macro, 0.4); close(x.nonTest.precision.macro, 9 / 10); close(x.test.precision.macro, 4 / 5);
      assert.equal(x.nonTest.recall.n, repos.length);
    }
    close(json.subjects.codegraph.agg['pair recall'].macro, 13 / 20);
    assert.match(md, /## T2 on test and non-test code/);
    assert.match(md, /\| codegraph \| 90\.0% \[90\.0-90\.0\] n=5 \| 80\.0% \[80\.0-80\.0\] n=5 \| 90\.0% \[90\.0-90\.0\] n=5 \| 40\.0% \[40\.0-40\.0\] n=5 \|/);
    assert.match(md, new RegExp(`\\| codegraph \\| ${repos[0]} \\| 10 / 10 \\| 90\\.0% / 80\\.0% \\| 90\\.0% / 40\\.0% \\| 10 / 10 \\| 90\\.0% / 80\\.0% \\| 90\\.0% / 40\\.0% \\|`));
    // the gap on non-test code has the other sign than the one on test code
    const gap = (slice) => json.bothRan['pair recall'][slice][0]; close(gap('nonTest').diff, 0.3); close(gap('test').diff, -0.4); close(gap('all').diff, -0.05);
  });
  check('the difference where both ran leaves out a failed run, which the paired difference counts as recall 0 (SPEC §8, §9, v9.4, #108)', () => {
    sliced(work, { subjects: TWO, hits: (s) => (s === 'codegraph' ? { nonTest: 8, test: 8 } : { nonTest: 6, test: 6 }), failed: [`${repos[0]}/codegraph`] });
    const { json, md } = tables(work); const paired = json.pairedDifferences['pair recall'][0]; const ran = json.bothRan['pair recall'].all[0];
    assert.equal(paired.n, repos.length); close(paired.diff, (0.2 * (repos.length - 1) - 0.6) / repos.length);
    close(ran.diff, 0.2); assert.deepEqual(ran.repos, repos.slice(1)); assert.equal(ran.diffs.length, ran.n); ran.diffs.forEach((d) => close(d, 0.2));
    assert.match(md, /\| codegraph − code-graph-rag \| 1 of 5, 0 of 5 \| .*\+20\.0 pts \(n=4: no interval, under 5 repositories\)/);
  });
  check('with no failed run the difference on all code is the paired one, interval included; one that reaches zero says so (SPEC §9, v9.4, #108)', () => {
    sliced(work, { subjects: TWO, hits: (s, i) => (s === 'codegraph' ? { nonTest: 5 + (i % 3), test: 6 } : { nonTest: 6, test: 6 }) });
    const { json, md } = tables(work);
    for (const metric of ['precision strict', 'recall strict', 'pair precision', 'pair recall']) { const a = json.pairedDifferences[metric][0]; const b = json.bothRan[metric].all[0]; assert.deepEqual([b.diff, b.ci, b.repos], [a.diff, a.ci, a.repos], metric); }
    const ci = json.bothRan['pair recall'].nonTest[0].ci; assert.ok(ci[0] <= 0 && ci[1] >= 0); assert.match(md, /n=5 \(reaches zero: does not show which is ahead\)/);
  });
  check('a track is split only when every averaged repo\'s result can be, and says which cannot; no site lines is n/a (SPEC §3, §9, v9.4, #108)', () => {
    sliced(work, { subjects: ['codegraph', 'codebase-memory-mcp'], hits: () => ({ nonTest: 8, test: 6 }), old: [`${repos[1]}/codegraph`] });
    const { json, md } = tables(work); const x = json.subjects;
    assert.deepEqual(x.codegraph.slices.functionPair, { notRecorded: [{ repo: repos[1], reason: 'recorded before SPEC v9.4' }] });
    close(x.codegraph.slices.callSite.nonTest.recall.macro, 0.8); close(x['codebase-memory-mcp'].slices.functionPair.test.recall.macro, 0.6);
    assert.match(x['codebase-memory-mcp'].slices.callSite.notApplicable, /no site lines/); assert.equal(json.bothRan['pair recall'].nonTest[0].n, 0); assert.deepEqual(json.bothRan['pair recall'].nonTest[0].notRecorded, ['codegraph']);
    assert.match(md, new RegExp(`\\| codegraph \\| not split: recorded before SPEC v9\\.4 \\(${repos[1]}\\) \\|`));
    // the per-repo row says why too: a diagnostic repo is in no list above it
    assert.match(md, new RegExp(`\\| codegraph \\| ${repos[1]} \\| 10 / 10 \\| .* \\| not split: recorded before SPEC v9\\.4 \\| - \\| - \\|`)); assert.match(md, /\| codebase-memory-mcp \| n\/a: records no site lines/);
  });
  check('each new interval is drawn from a stream of its own, so equal rates on all code and on both parts get different intervals (SPEC §9, v9.4, #108)', () => {
    const at = [1, 3, 4, 8, 9];
    sliced(work, { subjects: TWO, hits: (s, i) => { const h = s === 'codegraph' ? at[i] : at[(3 * i + 1) % 5]; return { nonTest: h, test: h }; } });
    const { json } = tables(work);
    const ends = (xs) => new Set(xs.map((x) => JSON.stringify(x))).size;
    for (const [track, metric] of [['callSite', 'recall strict'], ['functionPair', 'pair recall']]) {
      const v = json.subjects.codegraph; const x = v.slices[track]; const g = json.bothRan[metric];
      close(x.nonTest.recall.macro, x.test.recall.macro); assert.equal(ends([v.agg[metric].macroCI, x.nonTest.recall.macroCI, x.test.recall.macroCI]), 3, metric);
      close(g.nonTest[0].diff, g.all[0].diff); assert.equal(ends([g.all[0].ci, g.nonTest[0].ci, g.test[0].ci]), 3, metric);
    }
    // nor do two metrics share one: here both tracks have the same rates
    const [cs, fp] = ['recall strict', 'pair recall'].map((m) => json.bothRan[m].nonTest[0]); assert.deepEqual(cs.diffs, fp.diffs); assert.notDeepEqual(cs.ci, fp.ci);
  });
  check('an interval that ends exactly at zero, at either end, reaches zero (SPEC §9, v9.4, #108)', () => {
    for (const [one, end] of [[9, 0], [3, 1]]) {
      sliced(work, { subjects: TWO, hits: (s, i) => ({ nonTest: s === 'codegraph' && i === 0 ? one : 6, test: 6 }) });
      const { json, md } = tables(work); const d = json.bothRan['pair recall'].nonTest[0]; assert.equal(d.ci[end], 0); assert.ok(end ? d.ci[0] < 0 : d.ci[1] > 0);
      const row = md.split('### Function-pair track, both ran')[1].split('\n').find((l) => l.startsWith('| codegraph − code-graph-rag |')); assert.match(row.split(' | ')[5], /reaches zero: does not show which is ahead/);
    }
  });
  check('a repo the headline leaves out does not stop the split, and one with nothing in a part is listed (SPEC §9, v9.4, #108)', () => {
    sliced(work, { subjects: TWO, hits: () => ({ nonTest: 8, test: 6 }), noPairs: [`${repos[1]}/codegraph`], noTest: [repos[2]], bare: [`${repos[3]}/codegraph`] });
    const { json, md } = tables(work); const v = json.subjects.codegraph;
    assert.equal(v.agg['pair recall'].n, repos.length - 1); assert.equal(v.slices.functionPair.nonTest.recall.n, repos.length - 1); close(v.slices.functionPair.nonTest.recall.macro, 0.8);
    assert.deepEqual(json.subjects['code-graph-rag'].slices.callSite.test.recall.zeroDenominator, [repos[2]]);
    assert.match(md, new RegExp(`Nothing to score in a part, so left out of its average: .*code-graph-rag recall strict, test: ${repos[2]}`));
    // the call-site track says why too, per repo and in its averages
    assert.match(md, new RegExp(`\\| codegraph \\| ${repos[3]} \\| not split: no per-site records \\| - \\| - \\|`)); assert.match(md, new RegExp(`\\| codegraph \\| not split: no per-site records \\(${repos[3]}\\) \\|`));
    // the table shows the difference on each part
    assert.match(md, /\| subjects \(A − B\) \| failed runs, A and B \| pair precision \| pair recall \| pair precision, non-test \| pair recall, non-test \| pair precision, test \| pair recall, test \|/);
  });
  check('the paired differences move no existing number: every average and interval matches v8.3 byte for byte (SPEC §9, #223)', () => {
    fabricate(work, { sfxs: FOUR });
    repos.forEach((r, i) => { setRecall(r, '', 3 + i, 1); setRecall(r, '-code-graph-rag', 1, 1 + i); });
    const { json } = tables(work);
    const cells = JSON.stringify({ subjects: Object.fromEntries(Object.entries<any>(json.subjects).map(([s, v]) => [s, v.agg])), perLanguage: json.perLanguage });
    assert.equal(createHash('sha256').update(cells).digest('hex'), EXISTING_CELLS);
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`${n}/${n} table checks`);
