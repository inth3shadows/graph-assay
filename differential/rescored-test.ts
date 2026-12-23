#!/usr/bin/env node
// Hermetic checks for differential/rescored.ts (#350): each kind of change is listed, also when it is the only one, a
// comparison that could not be made says so, and two scorings that cannot be compared are refused (exit 2).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DERIVED, PROVENANCE, Refused, TABLE_PROVENANCE, compare, markdown, movedNumbers, pairStates, verdictLine } from './rescored.ts';

let n = 0;
const check = (name, fn) => { fn(); n++; console.log(`ok    ${name}`); };
const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rescored-test-'));
const sha = (x) => createHash('sha256').update(x).digest('hex');
const clone = (x) => JSON.parse(JSON.stringify(x));

const call = (site, name, verdict, target = `${name}.py:1`, scip = `sym ${name}.`) => ({ site, name, key: `${verdict}|calls|exact`, target, scip });
const rec = (site, name, cause, target = null) => ({ site, name, key: `missing|${cause}|py|method`, target, scip: `sym ${name}.` });
const count = (sites) => { const b = {}; for (const s of sites) if (!s.key.startsWith('decorator|')) b[s.key] = (b[s.key] ?? 0) + 1; return b; };
const SETS = { oracle: ['a -> b', 'a -> c'], subject: ['a -> b', 'a -> d'], matched: ['a -> b'], disagrees: ['a -> d'], silent: [], decorators: [] };
const pairsOf = (sets) => ({ oracle: sets.oracle.length, subject: sets.subject.length, matched: sets.matched.length, guessOnly: 0, subjectOnly: { oracleDisagrees: sets.disagrees.length, oracleSilent: sets.silent.length },
  skipped: 0, decorators: { total: sets.decorators.length, found: 0 }, unmappedEdges: { caller: 0, target: 0 }, callerRanges: { enclosing: 0, braces: 5 }, unitsAtFileLevel: 1, sets });

/** One side: `work` names each result's parts, everything else has a default that both sides share. */
const base = () => ({
  spec: 'SPEC v9.2',
  results: { 'w-r': { calls: [call('a.py:1', 'x', 'ok'), call('a.py:2', 'y', 'ok')], recalls: [rec('a.py:1', 'x', 'found'), rec('a.py:5', 'z', 'no-ref')], sets: clone(SETS), skipped: { 'no-site-line': 1 }, out: {}, miss: {} } } as Record<string, any>,
  manifest: { spec: 'SPEC v9.2', corpus: { sha256: 'c1' }, versions: { tools: { 'scip-python': '1' } }, repos: [{ name: 'r', sha: 'r1' }], files: { 'lib/scores.ts': 's1' } } as any,
  scip: { 'r-abc123-def456.scip': 'index' } as Record<string, string>,
  tables: { spec: 'SPEC v9.2', bootstrap: { seed: 1, resamples: 2000 }, averagedRepos: ['r'], subjects: { codegraph: { agg: { 'precision strict': { macro: 1, micro: 1 } }, rows: [{ repo: 'r', inputs: {}, tiers: { exact: { ok: 2 } } }] } },
    pairedDifferences: { 'precision strict': [{ a: 'codegraph', b: 'code-graph-rag', repos: ['r'], ci: [-0.02, 0.01], dropOne: [0.1, 0.2], crossesZero: false }] } } as any,
});
let made = 0;
function write(side) {
  const dir = path.join(tmp, `run${++made}`); const digests = {};
  for (const [w, r] of Object.entries<any>(side.results)) {
    const at = path.join(dir, 'work', w); fs.mkdirSync(at, { recursive: true });
    const common = { spec: side.spec, repo: at, adapterSha256: 'ad', graphSha256: 'g1' };
    const files = { 'out.json': { buckets: count(r.calls), skipped: r.skipped, sites: r.calls, ...common, ...r.out }, 'out-missing.json': { buckets: count(r.recalls), sites: r.recalls, pairs: pairsOf(r.sets), ...common, ...r.miss } };
    for (const [f, x] of Object.entries(files)) if (f !== r.without && r.without !== 'both') { fs.writeFileSync(path.join(at, f), JSON.stringify(x)); digests[`${w}/${f}`] = sha(JSON.stringify(x)); }
  }
  if (side.manifest) fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(side.manifest));
  if (side.first) fs.writeFileSync(path.join(dir, 'run-manifest.json'), JSON.stringify(side.first));
  if (side.scip) { fs.mkdirSync(path.join(dir, 'scip')); for (const [f, x] of Object.entries<string>(side.scip)) fs.writeFileSync(path.join(dir, 'scip', f), x); }
  if (side.tables) {
    const t = clone(side.tables);
    for (const row of t.subjects.codegraph.rows) if (row.inputs && !row.inputs.forward) row.inputs = { forward: digests['w-r/out.json'], missing: digests['w-r/out-missing.json'] };
    fs.writeFileSync(path.join(dir, 'tables.json'), JSON.stringify(t));
  }
  return dir;
}
/** Compares the default side with one that `change` edits (and `both` edits on both sides). */
const diff = (change: (s: any) => void, both: (s: any) => void = () => {}) => { const [b, a] = [base(), base()]; both(b); both(a); change(a); return compare(write(b), write(a)); };
const refused = (change, re: RegExp, both?) => assert.throws(() => diff(change, both), (e: any) => { assert.ok(e instanceof Refused, e.stack); assert.match(e.message, re); return true; });
const r0 = (s) => s.results['w-r'];
const shape = (r) => r.groups.map((g) => `${g.count} ${g.track} ${g.from} -> ${g.to} ${g.change}`);

const FULL = [['s a.py/a().', 's a.py/f().', 'matched'], ['s b.py/a().', 's b.py/f().', 'missed']];
const listed = (rows) => (s) => { const [states, sets] = [rows.map((x) => x[2]), { oracle: [], subject: [], matched: [], disagrees: [], silent: [], decorators: [] }];
  for (const st of states) for (const k of { matched: ['oracle', 'subject', 'matched'], missed: ['oracle'], disagrees: ['subject', 'disagrees'], silent: ['subject', 'silent'] }[st]) sets[k].push('a -> f');
  r0(s).sets = sets; r0(s).miss = { pairs: { ...pairsOf(sets), list: rows.map(([caller, callee, state]) => ({ caller, callee, state })) } }; };

check('a scoring against itself: no difference, and nothing that was not verified', () => {
  const r = diff(() => {}, listed(FULL));
  assert.equal(verdictLine(r), 'No difference.'); assert.deepEqual([r.groups, r.numbers, r.rates, r.tables.moved, r.notVerified], [[], [], [], [], []]);
});
check('a call-site record that moves is listed with its keys, and moves its rate', () => {
  const r = diff((s) => { r0(s).calls[1].key = 'wrong-value-use|calls|exact|function>local'; });
  assert.deepEqual(shape(r), ['1 call site ok -> wrong-value-use verdict']);
  assert.deepEqual(r.groups[0].keys, { 'ok|calls|exact -> wrong-value-use|calls|exact|function>local': 1 });
  assert.deepEqual([r.rates[0].metric, r.rates[0].before, r.rates[0].after, r.rates[0].points], ['call-site precision', [2, 2], [1, 2], -50]);
});
check('a recall record that moves is listed', () => {
  assert.deepEqual(shape(diff((s) => { r0(s).recalls[1].key = 'missing|found|py|method'; })), ['1 recall missing|no-ref -> missing|found verdict']);
});
check('a function pair that moves is listed', () => {
  const r = diff((s) => { r0(s).sets.disagrees = []; r0(s).sets.silent = ['a -> d']; });
  assert.deepEqual(shape(r), ['1 pair disagrees -> silent verdict']); assert.equal(r.groups[0].records[0].name, 'a -> d');
});
check('pair states: every pair in one state, those only a decorator explains apart from the skipped ones', () => {
  const s = pairStates({ oracle: ['m', 'x', 'm'], subject: ['m', 'd', 's', 'k', 'q'], matched: ['m'], disagrees: ['d'], silent: ['s'], decorators: ['k'] });
  assert.deepEqual(s.map((x) => `${x.pair} ${x.state}`).sort(), ['d disagrees', 'k decorator-only, found', 'm matched', 'm missed', 'q skipped', 's silent', 'x missed']);
});
check('a pair only a decorator explains is listed when the tool gains or loses it, also when the totals stay the same', () => {
  const dec = (s) => { r0(s).sets.decorators = ['k1 -> d', 'k2 -> d']; r0(s).sets.subject.push('k1 -> d'); };
  const r = diff((s) => { r0(s).sets.subject = r0(s).sets.subject.map((x) => (x === 'k1 -> d' ? 'k2 -> d' : x)); }, dec);
  assert.deepEqual(shape(r).sort(), ['1 pair decorator-only, found -> decorator-only, not found verdict', '1 pair decorator-only, not found -> decorator-only, found verdict']);
});
check('pair states: no change of any set goes without a change of state', () => {
  // the states of a name give back how often it is in each set, whatever the sets hold
  const names = ['a', 'b']; let seed = 7; const pick = (k) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % k; };
  for (let i = 0; i < 200; i++) {
    const s = { oracle: [], subject: [], matched: [], disagrees: [], silent: [], decorators: [] }; const put = (x, ...sets) => { for (const k of sets) s[k].push(x); };
    for (let j = 0; j < 8; j++) [['oracle', 'subject', 'matched'], ['oracle'], ['subject', 'disagrees'], ['subject', 'silent'], ['subject', 'decorators'], ['decorators'], ['subject']][pick(7)].forEach((k, _, sets) => { if (k === sets[0]) put(names[pick(2)], ...sets); });
    const n = (name, ...states) => pairStates(s).filter((x) => x.pair === name && states.some((t) => x.state === t)).length; const size = (k, name) => s[k].filter((x) => x === name).length;
    const [found, not] = ['decorator-only, found', 'decorator-only, not found'];
    for (const name of names) assert.deepEqual([n(name, 'matched', 'missed'), n(name, 'matched', 'disagrees', 'silent', 'skipped', found), n(name, 'matched'), n(name, 'disagrees'), n(name, 'silent'), n(name, found, not)],
      ['oracle', 'subject', 'matched', 'disagrees', 'silent', 'decorators'].map((k) => size(k, name)));
  }
});
check('a record on one side only is listed, on either side', () => {
  assert.deepEqual(shape(diff((s) => { r0(s).calls.push(call('a.py:9', 'q', 'external')); })), ['1 call site not scored -> external verdict']);
  assert.deepEqual(shape(diff((s) => { r0(s).recalls.pop(); })), ['1 recall missing|no-ref -> not scored verdict']);
});
check('two records of one identity where one moves: one move, not two and not none', () => {
  const twice = (s) => { r0(s).calls = [call('a.py:1', 'x', 'ok'), call('a.py:1', 'x', 'ok')]; };
  assert.deepEqual(shape(diff((s) => { r0(s).calls[0].key = 'wrong-target|calls|exact'; }, twice)), ['1 call site ok -> wrong-target verdict']);
});
check('of two records of one identity, the one that kept its verdict is not joined to the one that moved', () => {
  const two = (s) => { r0(s).calls = [call('a.py:1', 'x', 'ok', 't', 'one'), call('a.py:1', 'x', 'external', 't', 'two')]; };
  const r = diff((s) => { r0(s).calls = [call('a.py:1', 'x', 'external', 't', 'three'), call('a.py:1', 'x', 'cross-file-unimported', 't', 'one')]; }, two);
  assert.deepEqual(shape(r).sort(), ['1 call site external -> external answer', '1 call site ok -> cross-file-unimported verdict']);
});
check('the same verdict with another compiler answer, another charged edge or another detail is listed', () => {
  assert.deepEqual(shape(diff((s) => { r0(s).calls[0].scip = 'sym other.'; })), ['1 call site ok -> ok answer']);
  assert.deepEqual(shape(diff((s) => { r0(s).recalls[1].target = 'b.py:z:4'; })), ['1 recall missing|no-ref -> missing|no-ref answer']);
  assert.deepEqual(shape(diff((s) => { r0(s).calls[0].key = 'ok|calls|import'; })), ['1 call site ok -> ok detail']);
});
check('a skip count that moves alone is listed, and so is a field with a name nobody listed', () => {
  const r = diff((s) => { r0(s).skipped = { 'no-site-line': 3 }; r0(s).miss = { brandNew: { count: 2 } }; }, (s) => { r0(s).miss = { brandNew: { count: 1 } }; });
  assert.equal(r.moved, 0); assert.deepEqual(r.numbers.map((x) => `${x.file} ${x.field} ${x.before} ${x.after}`), ['out.json skipped.no-site-line 1 3', 'out-missing.json brandNew.count 1 2']);
  assert.match(verdictLine(r), /^0 call-site records.* moved/);
});
check('a field on one side only is a change, with its side, value, tool and repository', () => {
  const r = diff((s) => { r0(s).skipped = { 'skip-property-read': 130 }; }, (s) => { r0(s).skipped = { guessed: 500 }; });
  assert.deepEqual(r.numbers, [{ file: 'out.json', field: 'skipped.guessed', subject: 'codegraph', repo: 'r', before: 500, after: null, only: 'before' },
    { file: 'out.json', field: 'skipped.skip-property-read', subject: 'codegraph', repo: 'r', before: null, after: 130, only: 'after' }]);
  assert.match(verdictLine(r), /^0 call-site records, 0 recall records, 0 pairs, 2 other numbers/); assert.match(markdown(r), /skipped\.skip-property-read` in 1 result: codegraph on r absent -> `130`/); assert.match(markdown(r), /codegraph on r `500` -> absent/);
});
check('a table field on one side only is a change, with the tool it belongs to', () => {
  const r = diff((s) => { delete s.tables.subjects['code-graph-rag']; }, (s) => { s.tables.subjects['code-graph-rag'] = { agg: {}, rows: [] }; });
  assert.notEqual(verdictLine(r), 'No difference.'); assert.match(markdown(r), /subjects\.code-graph-rag/);
});
check('only the listed fields are left out, and only where they stand', () => {
  const left = (at) => [...PROVENANCE, ...DERIVED].includes(at.join('.')); const all = Object.fromEntries([...PROVENANCE, ...DERIVED].filter((k) => !k.includes('.')).map((k) => [k, 1]));
  assert.deepEqual(movedNumbers(all, Object.fromEntries(Object.keys(all).map((k) => [k, 2])), left), []);
  assert.deepEqual(movedNumbers({ deep: { buckets: 1, sets: 1 } }, { deep: { buckets: 2, sets: 2 } }, left).map((m) => m.path.join('.')), ['deep.buckets', 'deep.sets']);
  assert.deepEqual([PROVENANCE, DERIVED, TABLE_PROVENANCE], [['spec', 'repo', 'adapterSha256', 'graphSha256'], ['sites', 'pairs.sets', 'pairs.list', 'groups', 'samples', 'buckets'],
    ['spec', 'specsRead', 'adapters', 'adapterSha256', 'adapterHashes', 't1Adapters', 'inputs']], 'a field added to a list is no longer compared: say why in the change');
  // entries of a list that share a name are compared by position, none dropped
  assert.equal(movedNumbers([{ name: 'a', v: 1 }, { name: 'a', v: 1 }], [{ name: 'a', v: 2 }, { name: 'a', v: 1 }], left).length, 1);
});
check('a repository or tool named like a field that is left out keeps its table rows', () => {
  for (const repo of ['spec', 'inputs']) assert.match(verdictLine(diff((s) => { s.tables.subjects.codegraph.rows[1].n = 2; }, (s) => { s.tables.subjects.codegraph.rows.push({ repo, n: 1 }); })), /1 table value moved/);
});
check('a verdict this checkout cannot read on either side: no clean first line', () => {
  assert.equal(verdictLine(diff(() => {}, (s) => { listed(FULL)(s); r0(s).calls[0].key = 'retired-verdict|calls'; })), 'No record and no recorded number moved.');
});
check('a table average that moves alone is listed', () => {
  const r = diff((s) => { s.tables.subjects.codegraph.agg['precision strict'].macro = 0.9; }, listed(FULL));
  assert.deepEqual([r.moved, r.numbers.length, r.rates.length], [0, 0, 0]); assert.equal(verdictLine(r), '0 call-site records, 0 recall records, 0 pairs, 0 other numbers and 1 table value moved, over 1 result.');
  assert.deepEqual(r.tables.averages, [{ subject: 'codegraph', metric: 'precision strict', before: 1, after: 0.9 }]); assert.match(markdown(r), /codegraph, average precision strict: 100\.0% -> 90\.0%/);
});
check('a table value outside the headline averages that moves alone is listed, and --json has every one', () => {
  const agg = (s, x) => { for (const k of ['codegraph', 'code-graph-rag']) (s.tables.subjects[k] ??= { rows: [] }).agg = { 'precision tolerant': { micro: x } }; };
  const r = diff((s) => agg(s, 0.8), (s) => agg(s, 0.9));
  assert.deepEqual([r.tables.averages, r.tables.moved.map((f) => [f.field, f.values.map((v) => [v.at, v.before, v.after])])],
    [[], [['subjects.agg.precision tolerant.micro', [['subjects.codegraph.agg.precision tolerant.micro', 0.9, 0.8], ['subjects.code-graph-rag.agg.precision tolerant.micro', 0.9, 0.8]]]]]);
  assert.match(verdictLine(r), /2 table values moved/);
});
check('tables without a row for a result: its scores were not compared, and the report says whose', () => {
  const r = diff(() => {}, (s) => { s.results['w-r-code-graph-rag'] = clone(r0(s)); });
  assert.notEqual(verdictLine(r), 'No difference.'); assert.match(verdictLine(r), /Scores were not compared.*code-graph-rag on r/); assert.equal(r.scoresCompared, false);
  assert.deepEqual(diff((s) => { s.tables.subjects.codegraph.rows = []; }).noScores, ['codegraph on r'], 'a row on one side only');
});
check('without tables on both sides, no clean result: a change in the counting alone would not show', () => {
  const r = diff((s) => { s.manifest.files['lib/scores.ts'] = 's2'; s.tables = null; }, listed(FULL));
  assert.equal(r.scoresCompared, false); assert.match(verdictLine(r), /Scores were not compared/); assert.match(verdictLine(diff((x) => { x.tables = null; r0(x).calls[0].key = 'external|calls'; })), /^1 call-site record, 0 recall records, 0 pairs and 0 other numbers moved, over 1 result\. /); assert.doesNotMatch(markdown(r), /No difference/);
  assert.match(markdown(r), /record with other contents: `lib\/scores\.ts`/); assert.match(markdown(r), /both sides counted by this checkout's `lib\/scores\.ts`/);
});
check('a verdict this checkout cannot read costs the rate, never the record', () => {
  const r = diff((s) => { r0(s).calls[0].key = 'retired-verdict|calls|exact'; });
  assert.deepEqual(shape(r), ['1 call site ok -> retired-verdict verdict']); assert.equal(r.unreadable.length, 1); assert.match(r.unreadable[0], /^call-site precision of codegraph on r: unknown forward verdict/);
});
check('the rate that moved most comes first, and so do its records, however few they are', () => {
  const two = (s) => { s.tables = null; s.results['w-r-code-graph-rag'] = clone(r0(s)); r0(s).calls = Array.from({ length: 100 }, (_, i) => call(`a.py:${i}`, 'x', 'ok')); };
  const r = diff((s) => { for (let i = 0; i < 10; i++) r0(s).calls[i].key = 'external|calls|exact'; s.results['w-r-code-graph-rag'].calls[0].key = 'external|calls|exact'; }, two);
  assert.deepEqual(r.rates.map((x) => [x.subject, x.points]), [['code-graph-rag', -50], ['codegraph', -10]]); assert.deepEqual(r.groups.map((g) => [g.subject, g.count]), [['code-graph-rag', 1], ['codegraph', 10]]);
});
check('intervals: zero is read from the interval, not from crossesZero, and only over the same repositories and resampling', () => {
  const d = (s) => s.tables.pairedDifferences['precision strict'][0];
  const moved = diff((s) => { d(s).ci = [0.01, 0.03]; }).tables.intervals[0];
  assert.deepEqual([moved.notComparable, moved.zeroInside], [null, [true, false]]);
  assert.equal(diff((s) => { d(s).repos = ['r', 'q']; }).tables.intervals[0].notComparable, 'over different repositories');
  assert.equal(diff((s) => { s.tables.bootstrap.seed = 2; }).tables.intervals[0].notComparable, 'resampled differently');
  assert.equal(diff((s) => { delete s.tables.bootstrap; }).tables.intervals[0].notComparable, 'their resampling is not recorded');
  assert.equal(diff((s) => { d(s).ci = [null, null]; d(s).noInterval = 'under 5 repositories'; }).tables.intervals[0].notComparable, 'no interval (under 5 repositories)');
});

check('refused: different graph, compiler index, corpus, commit or indexer version', () => {
  refused((s) => { r0(s).out = { graphSha256: 'g2' }; }, /w-r: scored on different graphs/);
  refused((s) => { r0(s).miss = { graphSha256: 'g2' }; }, /w-r: scored on different graphs/);
  refused((s) => { s.scip['r-abc123-def456.scip'] = 'other'; }, /r: the compiler index differs/);
  refused((s) => { s.scip = { 'r-abc123-0000.scip': 'other' }; }, /r: the compiler index differs/);
  refused((s) => { s.scip['r-abc123-def456.scip'] = 'other'; }, /r: the compiler index differs/, (s) => { s.scip['r-abc123-0000.scip'] = 'second'; });
  refused((s) => { s.manifest.corpus.sha256 = 'c2'; }, /a different corpus/);
  refused((s) => { s.manifest.repos[0].sha = 'r2'; }, /a different commit of r/);
  refused((s) => { s.manifest.versions.tools['scip-python'] = '2'; }, /a different indexer versions/);
});
check('refused: a result, one of its files or a failure on one side only', () => {
  refused((s) => { s.results['w-r-code-graph-rag'] = clone(r0(s)); }, /code-graph-rag on r: only after has results/);
  refused((s) => { delete s.results['w-q']; }, /codegraph on q: only before has results/, (s) => { s.results['w-q'] = clone(r0(s)); });
  refused((s) => { r0(s).without = 'out-missing.json'; }, /after: w-r is half-finished/, (s) => { s.results['w-q'] = clone(r0(s)); s.tables = null; });
  refused((s) => { r0(s).out = { subjectFailed: true }; }, /w-r: the tool failed on one side only/);
  refused((s) => { r0(s).miss = { subjectFailed: true }; }, /w-r: the tool failed on one side only/);
  { const b = base(); r0(b).miss = { subjectFailed: true }; assert.throws(() => compare(write(b), write(base())), /w-r: the tool failed on one side only/); }
});
check('refused: one side under two spec versions, no per-site records, records that do not add up', () => {
  refused((s) => { r0(s).miss = { spec: 'SPEC v9.1' }; }, /after: results of more than one spec version/);
  refused((s) => { r0(s).out = { sites: undefined }; }, /out\.json has no per-site records/);
  refused((s) => { r0(s).miss = { sites: undefined }; }, /out-missing\.json has no per-site records/);
  refused((s) => { r0(s).out = { buckets: { 'ok|calls|exact': 7 } }; }, /out\.json: its records do not add up to its counts/);
});
check('refused: tables that were not cut from the results beside them', () => {
  refused((s) => { s.tables.spec = 'SPEC v8.2'; }, /after: tables\.json was cut under SPEC v8\.2, its results were scored under SPEC v9\.2/);
  for (const file of ['forward', 'missing']) {
    const [b, a] = [write(base()), write(base())]; const f = path.join(a, 'tables.json'); const t = JSON.parse(fs.readFileSync(f, 'utf8')); t.subjects.codegraph.rows[0].inputs[file] = 'old'; fs.writeFileSync(f, JSON.stringify(t));
    assert.throws(() => compare(b, a), /was not cut from w-r's results/);
  }
  refused((s) => { s.tables.subjects.codegraph.rows[0].inputs = { forward: 'old', missing: 'old' }; }, /after: tables\.json was not cut from w-r's results/);
});
check('what could not be checked is named, not passed over', () => {
  const r = diff(() => {}, (s) => { s.manifest = null; s.scip = null; r0(s).out = { graphSha256: undefined }; s.tables.subjects.codegraph.rows[0].inputs = null; });
  const text = r.notVerified.join('\n'); for (const re of [/same graph: 1 of 1/, /same compiler index: no index file on one side or both for r/, /corpus, indexer versions and repository commits/, /the before tables were cut/, /the after tables were cut/]) assert.match(text, re);
  assert.match(markdown(r), /\*\*Not verified:\*\*/);
});

check('the origin compared is the first run that both sides come from, not the rescore that wrote manifest.json', () => {
  refused((s) => { s.first = clone(s.manifest); s.first.corpus.sha256 = 'c2'; }, /a different corpus/);
  assert.equal(diff((s) => { s.first = clone(s.manifest); s.manifest = { spec: 'SPEC v9.2', files: {} }; }, listed(FULL)).notVerified.length, 0);
});
check('scorer files: every one that both manifests record with other contents, whatever its directory, and never a conclusion', () => {
  const line = (r) => markdown(r).split('\n').filter((l) => /scorer files/.test(l)).join('\n'); const files = (s, x) => { s.manifest.files = x; };
  const caveat = /a manifest can be a copy from another scoring, so this proves nothing/;
  // a rescore's manifest nests its files, and records fewer than a reproduction's
  const r = diff((s) => { s.manifest = { spec: 'SPEC v9.2', scorers: { files: { 'lib/scores.ts': 's1', 'labels/score.ts': 'l2' } } }; }, (s) => files(s, { 'lib/scores.ts': 's1', 'labels/score.ts': 'l1', 'oracle/test/x/case.json': 'c' }));
  assert.deepEqual([r.scorerFiles, r.scorerFilesOneSide], [['labels/score.ts'], ['oracle/test/x/case.json']]);
  assert.match(line(r), /record with other contents: `labels\/score\.ts`; 1 more is in one manifest only/); assert.match(line(r), caveat);
  // the same sentence whether something moved, was not compared, or not
  for (const change of [() => {}, (s) => { r0(s).calls[0].key = 'external|calls|exact'; }, (s) => { s.tables = null; }, (s) => { s.manifest.spec = 'SPEC v9.1'; }]) {
    const x = diff(change); assert.deepEqual(x.scorerFiles, []); assert.match(x.notes.join(), caveat, 'in --json too'); assert.match(line(x), /record with other contents: no file; 0 more are in one manifest only/); assert.match(line(x), caveat);
  }
  // no manifest on either side, or one whose files are no list of files: not verified, never a crash
  for (const bad of [null, { spec: 'SPEC v9.2' }, { files: 'abc' }, { files: 7 }, { scorers: { files: ['x'] } }]) for (const side of [0, 1]) {
    const two = [base(), base()]; two[side].manifest = bad; const z = compare(write(two[0]), write(two[1]));
    assert.equal(z.scorerFiles, null); assert.match(z.notVerified.join(), /which scorer files differ: not recorded on one side or both/); assert.equal(line(z), '- which scorer files differ: not recorded on one side or both');
  }
  assert.deepEqual(diff((s) => files(s, { constructor: 'x' })).scorerFilesOneSide, ['constructor', 'lib/scores.ts']);
});
check('index files: compared by their bytes, and several of them are named as such', () => {
  assert.deepEqual(diff((s) => { s.scip = { 'r-abc123-0000.scip': 'index' }; }, listed(FULL)).notVerified, []);
  assert.match(diff(() => {}, (s) => { s.scip['r-abc123-0000.scip'] = 'second'; }).notVerified.join(), /same compiler index: several index files for r/);
  for (const [x, y] of [[base(), base()], [base(), base()].reverse()].map(([p, q], i) => { (i ? p : q).scip['r-abc123-0000.scip'] = 'second'; return [p, q]; })) assert.match(compare(write(x), write(y)).notVerified.join(), /several index files for r/);
});
const swapped = FULL.map(([c, d], i) => [c, d, FULL[1 - i][2]]);
check('two same-named pairs that move in opposite directions are both listed, by their full symbols', () => {
  const r = diff(listed(swapped), listed(FULL));
  assert.deepEqual(shape(r).sort(), ['1 pair matched -> missed verdict', '1 pair missed -> matched verdict']); assert.deepEqual(r.pairsByShortName, []);
  assert.deepEqual(r.groups.flatMap((g) => g.records.map((m) => m.name)).sort(), ['s a.py/a(). -> s a.py/f().', 's b.py/a(). -> s b.py/f().']);
  assert.notEqual(verdictLine(r), 'No difference.'); assert.deepEqual(r.numbers, []); assert.doesNotMatch(markdown(r), /short name/);
  // printed without the scheme, package and version that every symbol of a repository shares; --json keeps them
  const scip = (st) => listed([['file:a.py', 'scip-python python r 1.0 `a`/f().', st]]); const m = diff(scip('missed'), scip('matched'));
  assert.match(markdown(m), /`file:a\.py -> a\/f\(\)\.`/); assert.doesNotMatch(markdown(m), /scip-python/); assert.equal(m.groups[0].records[0].name, 'file:a.py -> scip-python python r 1.0 `a`/f().');
});
check('a side without the list: pairs are compared by short names, and the first line says what that hides', () => {
  const noList = (rows) => (s) => { listed(rows)(s); delete r0(s).miss.pairs.list; };
  const swap = (p, q) => [[[...FULL[0].slice(0, 2), p], [...FULL[1].slice(0, 2), q]], [[...FULL[0].slice(0, 2), q], [...FULL[1].slice(0, 2), p]]];
  // two same-named pairs that swap states, whatever the states, and a pair that goes in one file while its namesake comes in another
  for (const [p, q] of [swap('matched', 'missed'), swap('disagrees', 'silent'), swap('matched', 'disagrees'), [[FULL[0]], [[...FULL[1].slice(0, 2), 'matched']]]]) {
    assert.ok(diff(listed(q), listed(p)).moved > 0, 'by full symbols it is seen');
    for (const [b, a] of [[noList(p), listed(q)], [listed(p), noList(q)], [noList(p), noList(q)]]) { const [x, y] = [base(), base()]; b(x); a(y); const r = compare(write(x), write(y));
      assert.deepEqual([r.moved, r.numbers, r.pairsByShortName], [0, [], ['codegraph on r']]);
      assert.match(verdictLine(r), /^No record and no recorded number moved\. The pairs of 1 result were compared by short name, .*opposite moves of two pairs of one name would not show\./);
      assert.match(r.notVerified.join(), /pairs of codegraph on r by their full symbols/); }
  }
  // the warning stands beside a move that short names do show
  const [x, y] = [base(), base()]; noList([FULL[0]])(x); noList([[...FULL[0].slice(0, 2), 'missed']])(y); const r = compare(write(x), write(y));
  assert.equal(r.moved, 1); assert.match(verdictLine(r), / 1 pair, .* moved, over 1 result\. The pairs of 1 result were compared by short name/);
});
check('a set of short names that changes while the listed pairs do not is still shown', () => {
  const r = diff((s) => { for (const k of ['oracle', 'subject', 'matched']) r0(s).miss.pairs.sets[k] = ['a -> renamed']; }, listed([FULL[0]]));
  assert.deepEqual(shape(r).sort(), ['1 pair matched -> not scored verdict', '1 pair not scored -> matched verdict']); assert.notEqual(verdictLine(r), 'No difference.');
});
check('pairs whose names one side did not record are named, and leave no clean first line', () => {
  { const r = diff((s) => { r0(s).miss = { pairs: { ...pairsOf(r0(s).sets), sets: undefined } }; }); assert.doesNotMatch(verdictLine(r), /No difference/); assert.match(verdictLine(r), /pairs of codegraph on r were not compared/);
    assert.match(verdictLine(diff((s) => { s.tables = null; r0(s).miss = { pairs: null }; })), /pairs of codegraph on r were not compared\. \*\*Scores were not compared/); }
  assert.match(diff((s) => { r0(s).miss = { pairs: { ...pairsOf(r0(s).sets), sets: undefined } }; }).notVerified.join(), /pairs of codegraph on r: their names are not recorded on both sides/);
});
check("the compiler reference's own directories are no tool's results; one half-finished on both sides is left out by name", () => {
  const extra = (s) => { s.results['w-r-reference'] = { ...clone(r0(s)), out: { subject: 'none', spec: 'SPEC v9.1' } }; s.results['w-q-reference'] = { ...clone(r0(s)), without: 'both' }; s.results['w-p-reference'] = { ...clone(r0(s)), out: { subject: 'none' }, without: 'out-missing.json' }; s.results['w-h'] = { ...clone(r0(s)), without: 'out-missing.json' }; };
  const r = diff(() => {}, extra);
  assert.equal(r.results, 1); assert.match(r.notes.join(), /w-p-reference, w-q-reference, w-r-reference/); assert.match(r.notVerified.join(), /w-h.*half-finished on both sides/);
  // a repository of that name is measured like any other, and named when it is half-finished
  assert.match(diff(() => {}, (s) => { s.results['w-x-reference'] = { ...clone(r0(s)), without: 'out.json' }; }).notVerified.join(), /w-x-reference: half-finished/);
  assert.equal(diff(() => {}, (s) => { s.results['w-x-reference'] = clone(r0(s)); }).results, 2);
});
check('scorings that record no spec version are not said to be of different majors', () => {
  const text = markdown(diff(() => {}, (s) => { s.spec = undefined; s.tables = null; })); assert.doesNotMatch(text, /different majors/); assert.match(text, /spec version is not recorded/);
  for (const missing of [(s) => { s.spec = undefined; }, (s) => { delete s.tables.spec; }]) assert.match(diff(() => {}, missing).notVerified.join(), /tables were cut under the spec version of the results/);
  assert.equal(diff((s) => { s.spec = undefined; s.tables = null; }).sameMajor, null, 'one side only');
});

check('the report says when scores are not comparable, averages are over other repositories, or adapter code differs', () => {
  assert.doesNotMatch(markdown(diff(() => {})), /different majors|different repositories|adapter code differs/);
  assert.match(markdown(diff((s) => { s.spec = 'SPEC v10.0'; s.tables.spec = 'SPEC v10.0'; })), /of different majors/);
  assert.match(markdown(diff((s) => { s.tables.averagedRepos = ['q']; })), /averages are over different repositories/);
  assert.match(markdown(diff((s) => { r0(s).out = { adapterSha256: 'other' }; })), /adapter code differs for codegraph \(1 results\)/);
});
check('a list that is cut says how much is missing', () => {
  const many = (s) => { s.tables = null; r0(s).calls = Array.from({ length: 50 }, (_, i) => call(`a.py:${i}`, 'x', 'ok')); for (let i = 0; i < 25; i++) s.results[`w-q${i}`] = clone(r0(s)); };
  const text = markdown(diff((s) => { for (const [i, x] of Object.values<any>(s.results).entries()) { x.calls[0].key = 'external|calls'; if (i < 20) x.calls[1].key = 'wrong-target|calls'; } }, many));
  assert.match(text, /\.\.\. 6 more rates/); assert.match(text, /\.\.\. 6 more groups/);
});
check('rates: none for a tool without site lines, no points where one side has none, and w-pub- directories count', () => {
  const lines = diff((s) => { r0(s).calls[0].key = 'external|calls|exact'; }, (s) => { r0(s).out = { siteLines: false }; });
  assert.deepEqual([lines.rates, lines.moved], [[], 1]);
  const none = diff((s) => { r0(s).calls = []; }); assert.deepEqual(none.rates.map((x) => [x.metric, x.points]), [['call-site precision', null]]); assert.match(markdown(none), /\| no rate \| - \|/);
  assert.deepEqual(diff((s) => { s.results['w-pub-q'].calls[0].key = 'external|calls|exact'; }, (s) => { s.results['w-pub-q'] = clone(r0(s)); }).groups.map((g) => g.repo), ['q']);
});

check('CLI: exit 0 with both files written, whatever moved; exit 2 with every reason', () => {
  const cli = (...args) => spawnSync(process.execPath, [path.join(here, 'rescored.ts'), ...args], { encoding: 'utf8' });
  const moved = base(); r0(moved).calls[0].key = 'external|calls|exact'; const [b, a] = [write(base()), write(moved)]; const [md, json] = ['r.md', 'r.json'].map((f) => path.join(tmp, f));
  let p = cli(b, a, '--md', md, '--json', json); assert.equal(p.status, 0, p.stderr); assert.match(fs.readFileSync(md, 'utf8'), /\| codegraph \| r \| call-site precision \| 100\.0% \(2\/2\) \| 50\.0% \(1\/2\) \| -50\.00 \|/);
  assert.equal(JSON.parse(fs.readFileSync(json, 'utf8')).moved, 1);
  const bad = base(); bad.manifest.corpus.sha256 = 'c2'; r0(bad).out = { graphSha256: 'g2' };
  p = cli(b, write(bad)); assert.equal(p.status, 2); assert.match(p.stderr, /different graphs[\s\S]*different corpus/); assert.equal(p.stdout, '');
  for (const args of [[], [b], [b, a, '--md'], [b, a, '--wat'], [b, path.join(tmp, 'none')]]) assert.equal(cli(...args).status, 2, args.join(' '));
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`rescored-test: ${n} checks passed`);
