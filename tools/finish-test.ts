#!/usr/bin/env node
// Checks of tools/finish.ts (#388): parts that are one whole run are laid out as a run, and anything else is refused with its reason.
// A made-up run of two repositories and two tools; tools/repro-test.ts finishes one whose parts the stages themselves made.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { hashes, PART_SCHEMA, treeHash } from '../lib/part.ts';
import { remove } from '../lib/sandbox.ts';
import { SNAPSHOT_SCHEMA } from '../lib/snapshot.ts';
import { graphSha256 } from '../oracle/graph-digest.ts';
import { emptyGraph, finishRun, referenceText, RUN_SCHEMA, scoreNames, Unfinished, type Want } from './finish.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-finish-')); let n = 0; let made = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex'); const text = (v: unknown) => Buffer.from(JSON.stringify(v));
const row = (name: string, language: string, digit: string) => ({ name, url: `https://example.com/${name}.git`, sha: digit.repeat(40), language, license: 'MIT', split: 'dev', category: 'small', setup: '-', exclude: [] });
const want: Want = { spec: 'SPEC v0.0', corpus: { file: 'corpus/x.txt', sha256: sha('corpus') }, split: 'dev', publish: false, subjects: ['codegraph', 'code-graph-rag'], rows: [row('py', 'python', '1'), { ...row('goer', 'go', '2'), setup: 'npm' }], pycg: '3'.repeat(40), referenceTimeoutMs: 600_000, files: { 'lib/a.ts': sha('a'), 'lib/b.ts': sha('b') } };
const run = { id: 'run-1', image: 'sha256:image', machine: 'desktop', hostScript: sha('host'), spec: want.spec, limits: { cpus: 3, memory: 6e9 } };
const graph = (tool: string, repo: string) => ({ schema: SNAPSHOT_SCHEMA, subject: { name: tool }, capabilities: { siteLines: true, siteColumns: false, unresolved: true, provenance: true }, files: [], unresolved: [], edges: [],
  nodes: [{ id: 'n', kind: 'function', name: `${tool}-${repo}`, qname: 'f', file: 'a.py', start: 1, end: 2 }] }) as any;

/** A run that finishes, as the host would write it; `edit` changes it before it is written. Parts are found by `step repo tool`. */
interface Model { record: any; parts: Record<string, any>; root: string }
function build(edit: (m: Model) => void = () => {}): string {
  const root = path.join(tmp, String(++made)); const parts: Record<string, any> = {};
  const manifest = (stage: string, more: any = {}) => text({ stage, status: 'complete', spec: want.spec, corpus: want.corpus, files: want.files, ...more });
  const add = (step: string, repo: { name: string; sha: string } | undefined, subject: string | undefined, files: Record<string, Buffer>, more: any = {}) => {
    parts[[step, repo?.name, subject].filter(Boolean).join(' ')] = { schema: PART_SCHEMA, run: { ...run }, step, attempt: 1, ...(subject ? { subject } : {}), ...(repo ? { repo: { name: repo.name, sha: repo.sha } } : {}), inputs: {},
      container: { id: `c-${step}`, seconds: 1, exit: 0, memory: false, time: false, size: false }, outcome: 'done', data: files, ...more };
  };
  const dir = (...p: string[]) => { const d = path.join(root, 'fetched', ...p); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'own'), p.join()); return treeHash(d); };
  const pycg = dir('pycg', 'pycg'); add('fetch', { name: 'pycg', sha: want.pycg }, undefined, { 'manifest.json': manifest('fetch', { fetched: { name: 'pycg', sha: want.pycg } }) }, { trees: { pycg } });
  const outcomes = want.rows.map((r) => ({ name: r.name, sha: r.sha, language: r.language, outcome: 'passed', exclude: [], calls: { all: 9, nonTest: 9 } })) as any[]; const reference = sha(referenceText(want.spec, want.corpus, want.split, outcomes));
  for (const s of want.subjects) {
    const t = s === 'codegraph' ? 'cg' : 'cgr';
    add('versions', undefined, s, { 'manifest.json': manifest('versions', { versions: { [s === 'codegraph' ? s : t]: '1.0', tools: { scip: '5' } } }) });
    add('fixtures', undefined, s, { 'manifest.json': manifest('fixtures'), [`replay-${t}.json`]: text(`replay ${t}`), [`pycg-${t}.json`]: text(`pycg ${t}`), [`meta-${t}.json`]: text(`meta ${t}`) }, { inputs: { pycg } });
  }
  for (const [i, r] of want.rows.entries()) {
    const src = path.join(root, 'fetched', r.name, 'repos', r.name); fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'a.py'), `def f(): pass  # ${r.name}\n`); fs.mkdirSync(path.join(src, 'node_modules/dep'), { recursive: true }); fs.writeFileSync(path.join(src, 'node_modules/dep/i.js'), '1'); fs.symlinkSync('a.py', path.join(src, 'link'));
    const trees: Record<string, string> = { source: treeHash(src), 'modules-reference': dir(r.name, 'modules', 'reference'), ...(r.language === 'go' ? { 'modules-cgr': dir(r.name, 'modules', 'cgr') } : {}) }; const masked = { [r.name]: ['tool.json'] };
    add('fetch', r, undefined, { 'manifest.json': manifest('fetch', { masked, fetched: { name: r.name, sha: r.sha } }) }, { trees });
    const scip = `${r.name}-${r.sha.slice(0, 12)}-0123456789abcdef.scip`;
    add('reference', r, undefined, { 'manifest.json': manifest('reference', { referenceTimeoutMs: 600_000, masked, versions: { tools: { scip: '5' } } }), 'reference.json': text({ rows: [outcomes[i]] }), [scip]: Buffer.from(`index ${r.name}`) }, { inputs: { source: trees.source, 'modules-reference': trees['modules-reference'] } });
    const inputs: Record<string, string> = { source: trees.source, index: sha(`index ${r.name}`) }; const files: Record<string, Buffer> = { 'masked.txt': Buffer.from('"tool.json"\n') };
    for (const s of want.subjects) {
      const g = graph(s, r.name); const names = scoreNames(s); inputs[names.graph] = sha(text(g));
      add('index', r, s, { 'snapshot.json': text(g), 'indexed-commit': Buffer.from(`${r.sha}\n`), 'index.time': Buffer.from('1.5 2048\n'), 'init.log': Buffer.from('init'), 'snapshot.log': Buffer.from('snap') }, { reference, inputs: { source: trees.source, ...(s === 'code-graph-rag' && trees['modules-cgr'] ? { 'modules-cgr': trees['modules-cgr'] } : {}) } });
      files[names.out] = text({ spec: want.spec, graphSha256: graphSha256(g), is: `out ${s} ${r.name}` }); files[names.miss] = text({ spec: want.spec, graphSha256: graphSha256(g), is: `miss ${s} ${r.name}` });
    }
    add('score', r, undefined, files, { reference, inputs });
  }
  const record = { schema: RUN_SCHEMA, run: { ...run }, corpus: want.corpus, split: want.split, publish: false, subjects: want.subjects, repos: want.rows.map((r) => r.name), started: '2026-12-26T00:00:00Z' };
  edit({ record, parts, root });
  fs.writeFileSync(path.join(root, 'run.json'), JSON.stringify(record));
  for (const [k, { data, files, ...p }] of Object.entries(parts)) {
    const d = path.join(root, 'parts', k.replaceAll(' ', '-')); fs.mkdirSync(path.join(d, 'files'), { recursive: true });
    for (const [f, b] of Object.entries(data as Record<string, Buffer>)) fs.writeFileSync(path.join(d, 'files', f), b);
    fs.writeFileSync(path.join(d, 'part.json'), JSON.stringify({ ...p, files: files ?? hashes(data) }));
  }
  return root;
}
const refused = (why: RegExp, edit: (m: Model) => void, w: Partial<Want> = {}) => {
  assert.throws(() => finishRun(build(edit), { ...want, ...w }), (e: Error) => { assert(e instanceof Unfinished, e.stack); assert.match(e.message, why); return true; });
};
const json = (b: Buffer) => JSON.parse(b.toString()); const change = (p: any, file: string, f: (v: any) => void) => { const v = json(p.data[file]); f(v); p.data[file] = text(v); };
/** The tool's container failed; the scorer then says so in both files. */
const miss = (m: Model, repo: string, tool: string) => {
  const g = m.parts[`index ${repo} ${tool}`]; Object.assign(g, { outcome: 'miss', reason: 'out of memory', data: { 'init.log': Buffer.from('log') } }); Object.assign(g.container, { exit: 1, memory: true });
  const c = m.parts[`score ${repo}`]; const names = scoreNames(tool); delete c.inputs[names.graph]; for (const f of [names.out, names.miss]) change(c, f, (v) => { v.subjectFailed = 'failed, and gave no reason that can be used'; v.graphSha256 = graphSha256(emptyGraph(tool)); });
};
/** The reference failed on a row, as the reference stage says it; `drop` takes away the parts such a row cannot have. */
const fail = (m: Model, repo = 'py') => {
  const p = m.parts[`reference ${repo}`]; change(p, 'reference.json', (v) => { v.rows[0] = { ...v.rows[0], outcome: 'failed', reason: 'scip-python FAILED' }; }); for (const f of Object.keys(p.data)) if (f.endsWith('.scip')) delete p.data[f];
  const rows = want.rows.map((r) => json(m.parts[`reference ${r.name}`].data['reference.json']).rows[0]); const h = sha(referenceText(want.spec, want.corpus, want.split, rows)); for (const x of Object.values(m.parts)) if (x.reference) x.reference = h;
};
const drop = (m: Model, repo = 'py') => { for (const k of Object.keys(m.parts)) if (new RegExp(`^(index|score) ${repo}`).test(k)) delete m.parts[k]; };
try {
  check('a whole run is taken, and laid out as a run in one container leaves it', () => {
    const root = build(); const r = finishRun(root, want); const out = path.join(tmp, 'out'); for (const d of ['work', 'scip', 't1', 't3']) fs.mkdirSync(path.join(out, d), { recursive: true });
    assert.deepEqual(r.outcomes.map((o) => o.name), ['py', 'goer']); assert.deepEqual(r.measured.map((x) => x.name), ['py', 'goer']); assert.deepEqual(r.unscored, []); assert.deepEqual(r.masked, { py: ['tool.json'], goer: ['tool.json'] });
    assert.deepEqual(r.versions, { codegraph: '1.0', cgr: '1.0', tools: { scip: '5' } }); assert.equal(r.parts.length, 15); assert.equal(r.parts.find((p) => p.dir === 'score-py')!.sha256, sha(fs.readFileSync(path.join(root, 'parts/score-py/part.json'))));
    r.layOut(out); const read = (f: string) => fs.readFileSync(path.join(out, f), 'utf8');
    for (const repo of ['py', 'goer']) for (const s of want.subjects) {
      const w = `work/w-${repo}${s === 'codegraph' ? '' : `-${s}`}`; assert.equal(json(Buffer.from(read(`${w}/out.json`))).is, `out ${s} ${repo}`); assert.equal(json(Buffer.from(read(`${w}/out-missing.json`))).is, `miss ${s} ${repo}`);
      assert.deepEqual(json(Buffer.from(read(`${w}/snapshot.json`))), graph(s, repo)); assert.equal(read(`${w}/index.time`), '1.5 2048\n'); assert.equal(read(`${w}/init.log`), 'init'); assert.equal(read(`${w}/snapshot.log`), 'snap'); assert.equal(read(`${w}/masked.txt`), '"tool.json"\n');
      assert.match(read(`${w}/repo/a.py`), new RegExp(repo)); assert.equal(fs.readlinkSync(path.join(out, w, 'repo/link')), 'a.py'); const npm = path.join(out, w, 'repo/node_modules');
      if (repo === 'goer') assert.equal(fs.readlinkSync(npm), path.join(out, 'repos/goer/node_modules')); else assert(fs.lstatSync(npm).isDirectory() && fs.existsSync(path.join(npm, 'dep/i.js')), 'a directory the repository holds itself is no link');
    }
    assert.deepEqual(fs.readdirSync(path.join(out, 'scip')).sort(), ['goer-222222222222-0123456789abcdef.scip', 'py-111111111111-0123456789abcdef.scip']);
    assert.deepEqual([...fs.readdirSync(path.join(out, 't1')), ...fs.readdirSync(path.join(out, 't3'))].sort(), ['meta-cg.json', 'meta-cgr.json', 'pycg-cg.json', 'pycg-cgr.json', 'replay-cg.json', 'replay-cgr.json']);
    assert.equal(read('parts/score-py.json'), fs.readFileSync(path.join(root, 'parts/score-py/part.json'), 'utf8')); assert(fs.existsSync(path.join(out, 'run.json')));
  });
  check('a missing part is named, and so are all the others at once', () => {
    for (const k of ['fetch pycg', 'fetch py', 'reference goer', 'versions codegraph', 'fixtures code-graph-rag', 'index py codegraph', 'score goer']) refused(new RegExp(`no finished part for ${k}(\\n|$)`), (m) => { delete m.parts[k]; });
    refused(/no finished part for versions codegraph\n(.|\n)*no finished part for score py/, (m) => { delete m.parts['versions codegraph']; delete m.parts['score py']; });
  });
  check('a stopped attempt counts for nothing: without another the part is missing, with one both are listed', () => {
    const stopped = (m: Model) => { const { data, trees, ...p } = m.parts['index py codegraph']; return { ...p, data: {}, outcome: 'stopped', reason: 'the container did not start', container: { ...p.container, exit: null } }; };
    refused(/no finished part for index py codegraph/, (m) => { m.parts['index py codegraph'] = stopped(m); });
    const r = finishRun(build((m) => { m.parts['first try'] = stopped(m); m.parts['index py codegraph'].attempt = 2; }), want);
    assert.deepEqual(r.parts.filter((p) => p.step === 'index' && p.repo === 'py' && p.subject === 'codegraph').map((p) => [p.attempt, p.outcome]), [[1, 'stopped'], [2, 'done']]);
    refused(/index py codegraph: its attempts are 2, not 1 to 1/, (m) => { m.parts['index py codegraph'].attempt = 2; });
    refused(/index py codegraph: its attempts are 1, 1, not 1 to 2/, (m) => { m.parts['first try'] = stopped(m); });
    refused(/index-py-codegraph: index py codegraph was tried again after it had finished/, (m) => { m.parts['next try'] = { ...stopped(m), attempt: 2 }; });
    refused(/old: commit is 9+, not 1+/, (m) => { m.parts.old = { ...stopped(m), repo: { name: 'py', sha: '9'.repeat(40) } }; m.parts['index py codegraph'].attempt = 2; });
    refused(/odd: index other codegraph is no part of this run/, (m) => { m.parts.odd = { ...stopped(m), repo: { name: 'other', sha: '1'.repeat(40) } }; });
  });
  check('two finished parts for the same work are refused, and so is one of other work', () => {
    refused(/two finished parts for score py: again and score-py/, (m) => { m.parts.again = { ...m.parts['score py'], attempt: 2 }; });
    refused(/index-other-codegraph: index other codegraph is no part of this run/, (m) => { m.parts['index other codegraph'] = { ...m.parts['index py codegraph'], repo: { name: 'other', sha: '1'.repeat(40) } }; });
    refused(/more: index py code-review-graph is no part of this run/, (m) => { m.parts.more = { ...m.parts['index py codegraph'], subject: 'code-review-graph' }; });
  });
  check('a part of another run, image, machine, host script, SPEC or limit is refused, naming which', () => {
    for (const [k, v] of Object.entries({ id: 'run-2', image: 'sha256:other', machine: 'laptop', hostScript: sha('other'), spec: 'SPEC v0.1', limits: { cpus: 2, memory: 6e9 } })) refused(new RegExp(`score-py: run\\.${k} is .*, not `), (m) => { m.parts['score py'].run[k] = v; });
    refused(/score-py: run\.limits is \{"cpus":3\}/, (m) => { m.parts['score py'].run.limits = { cpus: 3 }; });
    refused(/score-py: run: id, image, machine, hostScript or spec/, (m) => { delete m.parts['score py'].run.machine; });
  });
  check('a run made for something else than this finish is asked for is refused', () => {
    for (const [k, v] of Object.entries({ spec: 'SPEC v9.9', corpus: { ...want.corpus, sha256: sha('x') }, split: 'heldout', publish: true, subjects: ['codegraph'], rows: want.rows.slice(1) })) refused(new RegExp(`run\\.json: ${k === 'rows' ? 'repos' : k} is `), () => {}, { [k]: v });
    refused(/run\.json: schema is none, not graph-assay\/run@1/, (m) => { delete m.record.schema; });
    refused(/fetch-pycg: commit is 3+, not 4+/, () => {}, { pycg: '4'.repeat(40) }); refused(/fetch-py: commit is 1+, not 5+/, () => {}, { rows: [{ ...want.rows[0], sha: '5'.repeat(40) }, want.rows[1]] });
  });
  check('a part that was given another source, module cache, compiler index or graph is refused, and so is one given more', () => {
    for (const [k, i] of [['reference py', 'source'], ['reference goer', 'modules-reference'], ['index py codegraph', 'source'], ['index goer code-graph-rag', 'modules-cgr'], ['fixtures codegraph', 'pycg'], ['score py', 'source'], ['score py', 'index'], ['score goer', 'graph-cgr']])
      for (const v of [sha('other'), undefined]) refused(new RegExp(`${k.replaceAll(' ', '-')}: input ${i} is `), (m) => { if (v) m.parts[k].inputs[i] = v; else delete m.parts[k].inputs[i]; });
    refused(/index-goer-codegraph: input modules-cgr is .*, not none/, (m) => { m.parts['index goer codegraph'].inputs['modules-cgr'] = sha('cgr'); });
    for (const k of ['fetch pycg', 'fetch py', 'versions codegraph']) refused(new RegExp(`${k.replaceAll(' ', '-')}: input source is .*, not none`), (m) => { m.parts[k].inputs.source = sha('x'); });
    for (const k of ['index py codegraph', 'score py']) refused(new RegExp(`${k.replaceAll(' ', '-')}: reference\\.json is `), (m) => { m.parts[k].reference = sha('other'); });
  });
  check('files that are not the ones a record names are refused: changed, gone, or a link', () => {
    refused(/score-py: out-cg\.json is not the file its record names/, (m) => { const p = m.parts['score py']; p.files = { ...hashes(p.data), 'out-cg.json': sha('other') }; });
    for (const [why, put] of [[/score-py: left no masked\.txt/, () => {}], [/score-py: left a link as masked\.txt/, (f: string) => fs.symlinkSync('/etc/hostname', f)]] as [RegExp, (f: string) => void][]) {
      const root = build(); const f = path.join(root, 'parts/score-py/files/masked.txt'); fs.rmSync(f); put(f); assert.throws(() => finishRun(root, want), why);
    }
    const root = build(); fs.appendFileSync(path.join(root, 'fetched/py/repos/py/a.py'), '# more\n'); assert.throws(() => finishRun(root, want), /fetched\/py: the hash of source is /);
    const gone = build(); fs.rmSync(path.join(gone, 'fetched/goer'), { recursive: true }); assert.throws(() => finishRun(gone, want), /fetched\/goer: ENOENT/);
    const bare = build(); fs.rmSync(path.join(bare, 'parts/score-py/part.json')); assert.throws(() => finishRun(bare, want), /score-py: no readable part\.json/);
  });
  check('the hashes a fetch records are those of the directories it left, all of them', () => {
    for (const [k, name] of [['fetch py', 'source'], ['fetch py', 'modules-reference'], ['fetch goer', 'modules-cgr'], ['fetch pycg', 'pycg']]) {
      const repo = k.slice(6); const both = (f: (o: any, key: string) => void) => (m: Model) => { f(m.parts[k].trees, name); for (const p of Object.values(m.parts)) if (Object.hasOwn(p.inputs, name) && (repo === 'pycg' || p.repo?.name === repo)) f(p.inputs, name); };
      refused(new RegExp(`(fetched/${repo}: the hash of ${name} is [0-9a-f]+, not none|fetch-pycg: trees of a fetch part)`), both((o, x) => { delete o[x]; }));
      refused(new RegExp(`fetched/${repo}: the hash of ${name} is `), both((o, x) => { o[x] = sha('other'); }));
      refused(new RegExp(`fetched/${repo}: ENOENT`), (m) => { fs.rmSync(path.join(m.root, 'fetched', repo, name === 'source' ? `repos/${repo}` : name === 'pycg' ? name : name.replace('-', '/')), { recursive: true }); });
    }
    // neither recorded nor there: what every fetch leaves is asked for all the same
    refused(/fetched\/py: ENOENT/, (m) => { fs.rmSync(path.join(m.root, 'fetched/py/modules'), { recursive: true }); delete m.parts['fetch py'].trees['modules-reference']; delete m.parts['reference py'].inputs['modules-reference']; });
    refused(/fetched\/py: ENOENT.*repos\/py/, (m) => { fs.rmSync(path.join(m.root, 'fetched/py/repos'), { recursive: true }); for (const o of [m.parts['fetch py'].trees, ...Object.values(m.parts).filter((p) => p.repo?.name === 'py').map((p) => p.inputs)]) delete o.source; });
    refused(/fetched\/pycg: ENOENT.*pycg\/pycg'/, (m) => { fs.rmSync(path.join(m.root, 'fetched/pycg/pycg'), { recursive: true }); m.parts['fetch pycg'].trees = { other: sha('x') }; });
    if (process.getuid?.() !== 0) refused(/fetched\/py: EACCES/, (m) => { fs.mkdirSync(path.join(m.root, 'fetched/py/modules/cgr'), { mode: 0 }); });
    refused(/fetch-goer: manifest\.json: goModuleDownloadFailures is no list/, (m) => change(m.parts['fetch goer'], 'manifest.json', (v) => { v.goModuleDownloadFailures = {}; }));
    refused(/fetched\/py: ENOENT.*more/, (m) => { m.parts['fetch py'].trees.more = sha('x'); });
    refused(/fetched\/pycg: the hash of other is none|fetched\/pycg: ENOENT.*other/, (m) => { m.parts['fetch pycg'].trees = { other: sha('x') }; });
    refused(/fetch-py: manifest\.json: the repository is \{"name":"goer"/, (m) => { const d = m.parts['fetch py'].data; d['manifest.json'] = m.parts['fetch goer'].data['manifest.json']; });
    refused(/fetch-pycg: manifest\.json: the repository is /, (m) => change(m.parts['fetch pycg'], 'manifest.json', (v) => { v.fetched.sha = '8'.repeat(40); }));
  });
  check('a file that holds no JSON object is refused by name', () => {
    for (const [k, f] of [...['fetch pycg', 'fetch py', 'reference py', 'versions codegraph', 'fixtures codegraph'].map((k) => [k, 'manifest.json']), ['reference py', 'reference.json'], ['score py', 'out-cg.json'], ['score py', 'out-missing-cgr.json']])
      for (const v of ['null', 'false', '0', '[]', '"x"']) refused(new RegExp(`${k.replaceAll(' ', '-')}: ${f.replace('.', '\\.')} holds no object`), (m) => { m.parts[k].data[f] = Buffer.from(v); });
    refused(/score-py: out-cg\.json is not JSON/, (m) => { m.parts['score py'].data['out-cg.json'] = Buffer.from('{'); });
  });
  check('a copy that did not come whole stops the finish', () => {
    const out = path.join(tmp, 'out-cut'); for (const d of ['work', 'scip', 't1', 't3', 'repos']) fs.mkdirSync(path.join(out, d), { recursive: true }); fs.writeFileSync(path.join(out, 'repos/py'), 'in the way');
    const r = finishRun(build(), want); assert.throws(() => r.layOut(out), /cannot copy .*fetched\/py\/repos\/py: cp: /);
  });
  check('a source whose file names are no valid text is laid out as it is', () => {
    const odd = (d: string) => Buffer.concat([Buffer.from(`${d}/a`), Buffer.from([0xff])]);
    const root = build((m) => { const d = path.join(m.root, 'fetched/py/repos/py'); fs.writeFileSync(odd(d), 'odd'); const was = m.parts['fetch py'].trees.source; const h = treeHash(d); m.parts['fetch py'].trees.source = h; for (const p of Object.values(m.parts)) if (p.inputs.source === was) p.inputs.source = h; });
    const out = path.join(tmp, 'out-odd'); for (const d of ['work', 'scip', 't1', 't3']) fs.mkdirSync(path.join(out, d), { recursive: true }); finishRun(root, want).layOut(out); assert.equal(fs.readFileSync(odd(path.join(out, 'work/w-py/repo')), 'utf8'), 'odd');
    assert.equal(treeHash(path.join(out, 'repos/py')), treeHash(path.join(root, 'fetched/py/repos/py'))); assert.deepEqual(fs.readdirSync(path.join(out, 'repos')).sort(), ['goer', 'py']);
  });
  check('a stage that did not finish, ran other code, or has another version of the indexers is refused', () => {
    refused(/fetch-py: manifest\.json: status is failed, not complete/, (m) => change(m.parts['fetch py'], 'manifest.json', (v) => { v.status = 'failed'; }));
    for (const k of ['fetch pycg', 'fetch py', 'reference py', 'versions codegraph', 'fixtures codegraph']) {
      const d = k.replaceAll(' ', '-'); refused(new RegExp(`${d}: manifest\\.json: spec is SPEC v9`), (m) => change(m.parts[k], 'manifest.json', (v) => { v.spec = 'SPEC v9'; })); refused(new RegExp(`${d}: manifest\\.json: corpus is `), (m) => change(m.parts[k], 'manifest.json', (v) => { v.corpus.sha256 = sha('x'); }));
    }
    refused(/reference-py: the list of masked files is \["other"\]/, (m) => change(m.parts['reference py'], 'manifest.json', (v) => { v.masked.py = ['other']; }));
    refused(/reference-py: manifest\.json: stage is fetch, not reference/, (m) => change(m.parts['reference py'], 'manifest.json', (v) => { v.stage = 'fetch'; }));
    refused(/fixtures-codegraph: made by other code than this finish: lib\/a\.ts/, (m) => change(m.parts['fixtures codegraph'], 'manifest.json', (v) => { v.files['lib/a.ts'] = sha('x'); }));
    refused(/versions-codegraph: made by other code than this finish: lib\/c\.ts/, (m) => change(m.parts['versions codegraph'], 'manifest.json', (v) => { v.files['lib/c.ts'] = sha('x'); }));
    refused(/reference-goer: version of tools is \{"scip":"6"\}/, (m) => change(m.parts['reference goer'], 'manifest.json', (v) => { v.versions.tools.scip = '6'; }));
    refused(/reference-py: manifest\.json: the time limit of the reference is 60000, not 600000/, (m) => change(m.parts['reference py'], 'manifest.json', (v) => { v.referenceTimeoutMs = 60_000; }));
    assert.deepEqual(finishRun(build((m) => change(m.parts['versions code-graph-rag'], 'manifest.json', (v) => { v.versionNotes = { cgrGo: 'unused' }; })), want).versionNotes, { cgrGo: 'unused' });
    refused(/versions-code-graph-rag: version of tools is /, (m) => change(m.parts['versions code-graph-rag'], 'manifest.json', (v) => { v.versions.tools.scip = '6'; }));
    refused(/versions-code-graph-rag: no version for code-graph-rag/, (m) => change(m.parts['versions code-graph-rag'], 'manifest.json', (v) => { v.versions.cgr = null; }));
    for (const f of ['meta', 'replay', 'pycg']) refused(new RegExp(`fixtures-codegraph: its record names no ${f}-cg\\.json`), (m) => { delete m.parts['fixtures codegraph'].data[`${f}-cg.json`]; });
    refused(/versions-codegraph: made by other code than this finish: lib\/b\.ts/, (m) => change(m.parts['versions codegraph'], 'manifest.json', (v) => { delete v.files['lib/b.ts']; }));
  });
  check('a tool that failed is a miss: scored as failed, with an empty graph in its place', () => {
    const r = finishRun(build((m) => miss(m, 'py', 'code-graph-rag')), want); const out = path.join(tmp, 'out-miss'); for (const d of ['work', 'scip', 't1', 't3']) fs.mkdirSync(path.join(out, d), { recursive: true }); r.layOut(out);
    const g = JSON.parse(fs.readFileSync(path.join(out, 'work/w-py-code-graph-rag/snapshot.json'), 'utf8')); assert.equal(g.subject.name, 'code-graph-rag'); assert.deepEqual(g.nodes, []); assert(fs.existsSync(path.join(out, 'work/w-py-code-graph-rag/init.log')));
    assert.deepEqual(r.parts.filter((p) => p.outcome === 'miss').map((p) => [p.repo, p.subject, p.reason]), [['py', 'code-graph-rag', 'out of memory']]);
    refused(/score-py: code-graph-rag is scored, but index-py-code-graph-rag says it failed \(out of memory\)/, (m) => { miss(m, 'py', 'code-graph-rag'); for (const f of ['out-cgr.json', 'out-missing-cgr.json']) change(m.parts['score py'], f, (v) => { delete v.subjectFailed; }); });
    refused(/score-py: input graph-cgr is .*, not none/, (m) => { const g2 = m.parts['score py'].inputs['graph-cgr']; miss(m, 'py', 'code-graph-rag'); m.parts['score py'].inputs['graph-cgr'] = g2; });
  });
  check('a finished tool is scored on the graph it left, or failed by the scorer alone', () => {
    const both = (m: Model, f: (v: any) => void) => { for (const x of ['out-cg.json', 'out-missing-cg.json']) change(m.parts['score py'], x, f); };
    for (const f of ['out-cg.json', 'out-missing-cg.json']) refused(new RegExp(`score-py: ${f.replace('.', '\\.')}: the graph it was scored on is `), (m) => change(m.parts['score py'], f, (v) => { v.graphSha256 = sha('other'); }));
    const none = graphSha256(emptyGraph('codegraph'));
    for (const why of ['the oracle exited 134 on its graph', "the oracle's inverse check exited 1 on its graph"]) {
      assert.equal(finishRun(build((m) => both(m, (v) => { v.subjectFailed = why; v.graphSha256 = none; })), want).measured.length, 2); refused(/score-py: out-cg\.json: the graph it was scored on is /, (m) => both(m, (v) => { v.subjectFailed = why; }));
      const out = path.join(tmp, `out-${why.length}`); for (const d of ['work', 'scip', 't1', 't3']) fs.mkdirSync(path.join(out, d), { recursive: true });
      finishRun(build((m) => { both(m, (v) => { v.subjectFailed = why; v.graphSha256 = none; }); m.parts['score py'].data['missing-failed-cg.txt'] = Buffer.from(why); }), want).layOut(out);
      assert.equal(fs.readFileSync(path.join(out, 'work/w-py/missing-failed.txt'), 'utf8'), why); assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'work/w-py/snapshot.json'), 'utf8')).nodes.length, 1, 'the graph the scorer failed on stays');
    }
    refused(/score-py: out-missing-cgr\.json: the graph it was scored on is /, (m) => { miss(m, 'py', 'code-graph-rag'); change(m.parts['score py'], 'out-missing-cgr.json', (v) => { v.graphSha256 = sha('full'); }); });
    for (const f of ['out-cg.json', 'out-missing-cg.json']) refused(new RegExp(`score-py: ${f.replace('.', '\\.')}: spec is SPEC v9`), (m) => change(m.parts['score py'], f, (v) => { v.spec = 'SPEC v9'; }));
    refused(/index-py-codegraph: the commit its index step names is 9+, not 1+/, (m) => { m.parts['index py codegraph'].data['indexed-commit'] = Buffer.from(`${'9'.repeat(40)}\n`); });
    refused(/score-py: codegraph is scored as failed \(index exited 1\), but index-py-codegraph finished/, (m) => both(m, (v) => { v.subjectFailed = 'index exited 1'; }));
    refused(/score-py: the failure of codegraph in out-missing-cg\.json is none/, (m) => change(m.parts['score py'], 'out-cg.json', (v) => { v.subjectFailed = 'the oracle exited 1 on its graph'; }));
    refused(/score-py: the list of masked files is "other", not "tool\.json"/, (m) => { m.parts['score py'].data['masked.txt'] = Buffer.from('"other"\n'); });
  });
  check('a row whose reference failed has no other part, and one the scorer cannot score is named', () => {
    const r = finishRun(build((m) => { fail(m); drop(m); }), want); assert.deepEqual(r.outcomes.map((o) => o.outcome), ['failed', 'passed']); assert.deepEqual(r.measured.map((x) => x.name), ['goer']);
    refused(/index-py-codegraph: index py codegraph is no part of this run/, (m) => fail(m));
    const none = (m: Model) => { Object.assign(m.parts['score py'], { outcome: 'reference failed', reason: 'the scorer fails on an empty graph too', data: {} }); m.parts['score py'].container.exit = 3; };
    const u = finishRun(build(none), want); assert.deepEqual(u.unscored, [{ repo: 'py', reason: 'the scorer fails on an empty graph too' }]); assert.deepEqual(u.measured.map((x) => x.name), ['goer']);
    refused(/the reference failed on py after the tools ran .*: a held-out table needs every row/, (m) => { none(m); m.record.split = 'heldout'; for (const x of Object.values(m.parts)) if (x.reference) x.reference = sha(referenceText(want.spec, want.corpus, 'heldout', want.rows.map((r2) => json(m.parts[`reference ${r2.name}`].data['reference.json']).rows[0]))); }, { split: 'heldout' });
    for (const f of [(v: any) => { v.rows[0].outcome = 'stopped'; }, (v: any) => { v.rows[0].name = 'goer'; }, (v: any) => { v.rows[0].sha = '9'.repeat(40); }, (v: any) => { v.rows.push(v.rows[0]); }, (v: any) => { v.rows = []; }])
      refused(/reference-py: reference\.json holds no outcome of py/, (m) => change(m.parts['reference py'], 'reference.json', f));
    for (const other of [`goer-${'1'.repeat(12)}-0123456789abcdef.scip`, `py-${'2'.repeat(12)}-0123456789abcdef.scip`]) refused(/reference-py: 0 compiler indexes of py, not 1/, (m) => { const d = m.parts['reference py'].data; const own = Object.keys(d).find((f) => f.endsWith('.scip'))!; d[other] = d[own]; delete d[own]; });
    refused(/reference-py: 2 compiler indexes of py, not 1/, (m) => { m.parts['reference py'].data[`py-${'1'.repeat(12)}-fedcba9876543210.scip`] = Buffer.from('x'); });
    refused(/reference-py: 0 compiler indexes of py, not 1/, (m) => { const d = m.parts['reference py'].data; for (const f of Object.keys(d)) if (f.endsWith('.scip')) delete d[f]; });
  });
  check('a Go module that a run in one container stops for stops this one, where code-graph-rag runs', () => {
    const lack = (needed: boolean) => (m: Model) => change(m.parts['fetch goer'], 'manifest.json', (v) => { v.goModuleDownloadFailures = [{ repo: 'goer', module: needed ? '.' : 'docs', log: 'x', ...(needed ? { needed } : {}) }]; });
    refused(/fetch-goer: goer: code-graph-rag needs Go modules that nobody can have \(\.\)/, lack(true)); const one = { subjects: ['codegraph'] };
    const r = finishRun(build((m) => { lack(true)(m); m.record.subjects = one.subjects; for (const k of Object.keys(m.parts)) if (k.includes('code-graph-rag')) delete m.parts[k]; for (const x of want.rows) delete m.parts[`score ${x.name}`].inputs['graph-cgr']; }), { ...want, ...one }); assert.equal(r.measured.length, 2);
    assert.deepEqual(finishRun(build(lack(false)), want).goModuleDownloadFailures, [{ repo: 'goer', module: 'docs', part: 'fetch-goer' }]);
    // a row whose reference failed is not measured, so nothing stops for its modules, as in one run
    const f = finishRun(build((m) => { lack(true)(m); fail(m, 'goer'); drop(m, 'goer'); }), want); assert.deepEqual(f.measured.map((x) => x.name), ['py']); assert.deepEqual(f.goModuleDownloadFailures, []);
  });
} finally { remove(tmp); }
console.log(`${n} checks passed`);
