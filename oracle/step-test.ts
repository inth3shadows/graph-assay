#!/usr/bin/env node
// Hermetic check of oracle/run.sh's two halves (ORACLE_STEP, #388): a tool indexed by one call and scored by another gets the
// results of a run in one go, whatever it left behind; and the second half refuses what the first did not finish.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { lockTree } from '../lib/npm-tree.ts';
import { GRAPH_LIMIT, takeIndex } from '../lib/part.ts';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-step-')));
const at = (...p: string[]) => path.join(tmp, ...p);
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
try {
  const put = (f: string, t = '', mode = 0o644) => { fs.mkdirSync(path.dirname(at(f)), { recursive: true }); fs.writeFileSync(at(f), t, { mode }); return at(f); };
  const tree = `tools/${lockTree()}/node_modules`;
  put(`${tree}/@sourcegraph/scip-python/package.json`, '{"version":"0.0.0"}');
  put(`${tree}/.bin/scip-python`, `#!/usr/bin/env node
const fs=require('node:fs');const a=process.argv;fs.appendFileSync(${JSON.stringify(at('indexer-ran'))},'x');fs.writeFileSync(a[a.indexOf('--output')+1],'index');
`, 0o755);
  // two calls of a.f, at lines 5 and 8; the stand-in tool finds the first alone
  const occ = (line: number, a: number, b: number, symbol: string, roles = 0) => ({ range: [line, a, b], symbol, symbol_roles: roles });
  const [F, G, H] = ['f', 'g', 'h'].map((x) => `scip-python python t 0 a/${x}().`);
  put('index.json', JSON.stringify({ documents: [{ relative_path: 'a.py', language: 'python', symbols: [F, G, H].map((symbol) => ({ symbol })),
    occurrences: [{ ...occ(0, 4, 5, F, 1), enclosing_range: [0, 0, 1, 8] }, { ...occ(3, 4, 5, G, 1), enclosing_range: [3, 0, 4, 14] }, occ(4, 11, 12, F),
      { ...occ(6, 4, 5, H, 1), enclosing_range: [6, 0, 7, 14] }, occ(7, 11, 12, F)] }] }));
  const scip = put('scip', `#!/bin/sh\ncat ${at('index.json')}\n`, 0o755);
  // HOW: ok; fail exits 1; invalid leaves an edge to a node there is not; plant and plant-fail leave links where the index step
  // writes; lock leaves a locked directory there; time writes a reader's time of its own; exit-N ends with N; code-link, code-lines,
  // code-gap, code-nul, code-end, code-x and code-none keep the adapter from writing that exit code, and leave something else in its place or nothing; no-log removes the log of the index; signal-X ends the process of ours that
  // started it with that signal, as Ctrl-C or a kill from outside does
  const build = put('codegraph/codegraph.js', `const fs=require('node:fs');const {DatabaseSync}=require('node:sqlite');
const how=fs.readFileSync(${JSON.stringify(at('how'))},'utf8');fs.appendFileSync(${JSON.stringify(at('tool-ran'))},'x');if(how.startsWith('code-')){if(how==='code-link')fs.symlinkSync(${JSON.stringify(at('host'))},'../index.exit');const left={'code-lines':'2\\n3\\n','code-gap':'123\\n\\n9\\n','code-nul':'2\\0003\\n','code-end':'77\\0','code-x':'77x'}[how];if(left)fs.writeFileSync('../index.exit',left);fs.chmodSync('..',0o555);process.exit(9);}
if(how==='no-log'){fs.rmSync('../init.log');process.exit(7);}
if(how.startsWith('exit-'))process.exit(Number(how.slice(5)));
if(how.startsWith('signal-')){const up=(p)=>Number(require('node:child_process').execFileSync('ps',['-o','ppid=','-p',String(p)],{encoding:'utf8'}));process.kill(up(process.ppid),'SIG'+how.slice(7));Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000);process.exit(1);}
if(how.startsWith('plant'))for(const f of ['snapshot.json','snapshot.log','subject-failed','indexed-commit','not-opened.json'])fs.symlinkSync(${JSON.stringify(at('host'))},'../'+f);if(how==='time')fs.writeFileSync('../reader.time','0.01');if(how==='lock'){fs.mkdirSync('../snapshot.json/x',{recursive:true});fs.chmodSync('../snapshot.json',0o500);fs.mkdirSync('../reader.time/x',{recursive:true});fs.writeFileSync('../reader.time/x/f','');fs.chmodSync('../reader.time/x',0);}if(how.endsWith('fail')){console.error('cannot index');process.exit(1);}
fs.mkdirSync('.codegraph',{recursive:true});const db=new DatabaseSync('.codegraph/codegraph.db');
db.exec(\`CREATE TABLE nodes (id,kind,name,qualified_name,file_path,language,start_line,end_line);CREATE TABLE edges (kind,source,target,line,col,provenance,metadata);
CREATE TABLE unresolved_refs (from_node_id,file_path,line,col,reference_name,reference_kind);
INSERT INTO nodes VALUES ('file','file','a.py','a.py','a.py','python',1,8),('f','function','f','f','a.py','python',1,2),('g','function','g','g','a.py','python',4,5),('h','function','h','h','a.py','python',7,8);
INSERT INTO edges VALUES ('calls','g','\${how==='invalid'?'gone':'f'}',5,11,NULL,'{"refName":"f"}');\`);db.close();
`);
  const src = at('src');
  put('src/a.py', 'def f():\n    pass\n\ndef g():\n    return f()\n\ndef h():\n    return f()\n');
  const git = (...a: string[]) => assert.equal(spawnSync('git', ['-C', src, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }).status, 0, `git ${a.join(' ')}`);
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'x');
  const run = (work: string, extra: Record<string, string | undefined> = {}, repo = src) => spawnSync('bash', [path.join(import.meta.dirname, 'run.sh'), 't', repo, 'python'], { encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1', GRAPH_ASSAY_INDEX_ISOLATION: 'none', GRAPH_ASSAY_ISOLATION: 'none', CGQA_SUBJECT: 'codegraph', CODEGRAPH_BUILD: build, ORACLE_WORK: at(work),
      ORACLE_SCIP_CACHE: at('scip-cache'), ORACLE_TOOLS: at('tools'), SCIP_BIN: scip, ORACLE_REDACT: '', ORACLE_SHOW: '0', ORACLE_STEP: '', ORACLE_SNAPSHOT: '', ORACLE_SUBJECT_FAILED: '', ...extra } });
  const good = (r: ReturnType<typeof run>) => { assert.equal(r.status, 0, r.stdout + r.stderr); return r; };
  const refused = (r: ReturnType<typeof run>, status: number, says: RegExp) => { assert.equal(r.status, status, r.stdout + r.stderr); assert.match(r.stderr, says); };
  const index = (work: string, how = 'ok') => { put('how', how); return good(run(work, { ORACLE_STEP: 'index' })); };
  // the scoring half gets no build: it must not need the tool
  const score = (work: string, extra = {}) => run(work, { ORACLE_STEP: 'score', CODEGRAPH_BUILD: '/nonexistent/codegraph.js', ...extra });
  const W = (work: string, ...p: string[]) => at(work, 'w-t', ...p);
  const cause = (x: any) => x.sites.map((v: any) => `${v.site} ${v.key.split('|')[1]}`);
  /** Both result files, without the one field that names the work dir. */
  const results = (work: string) => ['out.json', 'out-missing.json'].map((f) => { const { repo, ...o } = JSON.parse(fs.readFileSync(W(work, f), 'utf8')); assert.equal(repo, W(work, 'repo')); return o; });
  const count = (f: string) => (fs.existsSync(at(f)) ? fs.readFileSync(at(f), 'utf8').length : 0);

  check('the index step runs the tool alone: no reference is looked at, nothing is scored', () => {
    index('split'); assert.equal(count('tool-ran'), 1); assert.equal(count('indexer-ran'), 0); assert.deepEqual(fs.readdirSync(at('scip-cache')), []);
    assert(fs.existsSync(W('split', 'snapshot.json')) && !fs.existsSync(W('split', 'out.json')) && !fs.existsSync(W('split', 'subject-failed')));
    // an error before the tool was started has an exit code of its own; in one go it is 1, as before
    const NO = { CODEGRAPH_BUILD: '/nonexistent/codegraph.js' }; refused(run('no-build', { ORACLE_STEP: 'index', ...NO }), 4, /no build/); refused(run('no-build', NO), 1, /no build/);
    assert.equal(fs.readFileSync(W('split', 'indexed-commit'), 'utf8').trim(), spawnSync('git', ['-C', src, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim());
  });
  check('the score step starts no indexer: without the reference\'s index in the cache it stops, not as a failed reference', () => {
    refused(score('split'), 1, /the reference's index is not in/); assert.equal(count('indexer-ran'), 0); assert(!fs.existsSync(W('split', 'out.json')));
  });
  check('index, then score: the results of a run in one go, with the tool run once', () => {
    put('how', 'ok'); good(run('whole')); const [fwd, miss] = results('whole'); const before = [count('tool-ran'), count('indexer-ran')];
    assert(!['snapshot.json', 'indexed-commit', 'subject-failed'].some((f) => fs.existsSync(W('whole', f))), 'a run in one go writes none of the split\'s files');
    assert.equal(fwd.sites.length, 1, 'the call the tool found'); assert.deepEqual(cause(miss), ['a.py:5 found', 'a.py:8 no-ref']);
    fs.writeFileSync(W('split', 'index.time'), '1.5 2048\n'); // as GNU time writes it
    good(score('split')); assert.equal(fs.readFileSync(W('split', 'index.time'), 'utf8'), '1.5 2048\n', 'kept for the tables'); assert.deepEqual(results('split'), [fwd, miss]); assert.deepEqual([count('tool-ran'), count('indexer-ran')], before);
    good(score('split')); assert.deepEqual(results('split'), [fwd, miss], 'and again, from the same graph');
  });
  check('index, then score, with a folder that is not opened (#263): the same index, the same results, and bwrap asked about once', () => {
    const PATH = `${path.dirname(put('bwrap-bin/bwrap', `#!/bin/sh\nfor a; do last=$a; done\n[ "$last" != graph-assay ] || echo x >> '${at('bwrap-asked')}'\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`, 0o755))}:${process.env.PATH}`;
    const env = { PATH, GRAPH_ASSAY_INDEX_ISOLATION: '', TMPDIR: tmp }; const repo = at('linked'); fs.cpSync(src, repo, { recursive: true }); const dep = path.dirname(put('outside/dep.py'));
    put('linked/.venv/pyvenv.cfg'); put('linked/.venv/lib/python3.12/site-packages/dep.pth', `${dep}\n`); put('how', 'ok');
    const asked = () => { const c = count('bwrap-asked'); fs.rmSync(at('bwrap-asked'), { force: true }); return c / 2; }; const ran = count('indexer-ran'); const kept = fs.readdirSync(at('scip-cache')).length;
    const says = /^t: 1 folder outside the checkout was not opened to the indexer:$/m; asked();
    assert.match(good(run('closed', env, repo)).stderr, says); assert.equal(asked(), 1);
    assert.doesNotMatch(good(run('closed-split', { ...env, ORACLE_STEP: 'index' }, repo)).stderr, says); assert.equal(asked(), 0, 'the index step starts no indexer');
    assert.match(good(run('closed-split', { ...env, ORACLE_STEP: 'score', CODEGRAPH_BUILD: '/nonexistent/codegraph.js' }, repo)).stderr, says); assert.equal(asked(), 1);
    assert.deepEqual(results('closed-split'), results('closed')); for (const o of results('closed')) assert.deepEqual(o.notOpened, ['.venv/lib/python3.12/site-packages/dep.pth']);
    put('host', '["a"]'); put('how', 'plant'); good(run('closed-plant', env, repo)); assert.deepEqual(results('closed-plant'), results('closed')); assert.equal(fs.readFileSync(at('host'), 'utf8'), '["a"]', 'a link that the tool left there is neither read nor written through');
    assert.deepEqual([count('indexer-ran'), fs.readdirSync(at('scip-cache')).length], [ran + 1, kept + 1], 'one index, found by its key');
  });
  check('how the tool and the indexer are isolated is asked once, before anything starts; without a usable answer there is no result', () => {
    // each stand-in answers the first time only, and says that it was asked
    const NO = { unshare: `echo 'unshare: unshare failed: Operation not permitted' >&2; exit 1`, docker: `echo 'IMAGE ID'`, bwrap: `echo 'bwrap: setting up uid map: Permission denied' >&2; exit 1` };
    const bin = (dir: string, over: Partial<typeof NO>, times = 9) => { for (const [name, sh] of Object.entries({ ...NO, ...over })) put(`${dir}/${name}`, `#!/bin/sh\necho x >> '${at(dir, `${name}-asked`)}'\n[ "$(wc -l < '${at(dir, `${name}-asked`)}')" -le ${times} ] || exit 126\n${sh}\n`, 0o755);
      return { PATH: `${at(dir)}:${process.env.PATH}`, GRAPH_ASSAY_ISOLATION: undefined, GRAPH_ASSAY_INDEX_ISOLATION: undefined }; }; // unset: a shell passes on a variable that it was given
    const asked = (dir: string) => Object.keys(NO).map((name) => count(`${dir}/${name}-asked`) / 2);
    put('how', 'ok'); const kept = results('whole'); const ran = count('tool-ran'); const only = { ORACLE_SCIP_CACHE: at('cache-of-its-own') };
    const busy = bin('busy', { docker: `echo 'failed to connect to the docker API' >&2; exit 1` });
    refused(run('whole', busy), 1, /cannot tell whether docker can isolate here, so no tool was started.*failed to connect.*\n.*t: codegraph was not run/); refused(run('whole', { ...busy, ORACLE_STEP: 'index' }), 4, /cannot tell whether docker/);
    refused(run('whole', { ...busy, GRAPH_ASSAY_ISOLATION: 'chroot' }), 1, /must be one of/); refused(run('whole', { ...busy, GRAPH_ASSAY_ISOLATION: 'none', GRAPH_ASSAY_INDEX_ISOLATION: 'chroot' }), 1, /must be one of/);
    assert.equal(count('tool-ran'), ran, 'the tool did not run'); assert.deepEqual(results('whole'), kept, 'and the earlier results are still there');
    const once = bin('once', {}, 1); fs.rmSync(at('once', 'unshare')); put('once/unshare', `#!/bin/sh\necho x >> '${at('once/unshare-asked')}'\n${NO.unshare}\n`, 0o755); // asked by both sides
    const r = good(run('asked-once', { ...once, ...only })); assert.deepEqual(asked('once'), [2, 1, 1]); assert.match(r.stdout, /t: codegraph isolation: none/); assert.match(r.stdout, /t: indexer isolation: none/); assert.equal(r.stderr.match(/no isolation: /g)?.length, 1, 'one warning');
    // the indexer's side matters only where an indexer is needed
    const noBwrap = { ...bin('no-bwrap', { bwrap: 'exit 126' }), GRAPH_ASSAY_ISOLATION: 'none' }; const inCache = count('indexer-ran'); good(run('whole', noBwrap)); assert.equal(count('indexer-ran'), inCache, 'the reference was in the cache');
    refused(run('no-indexer', { ...noBwrap, ORACLE_SCIP_CACHE: at('empty-cache') }), 1, /t: no reference: cannot tell whether bwrap/); assert.equal(count('indexer-ran'), inCache); assert(!fs.existsSync(W('no-indexer', 'out.json')));
  });
  // --- a repository has no result where its tool was not started, or a signal from outside stopped the run (SPEC §8; #415, #420)
  /** Nothing is left that a table could take for a result. */
  const noResult = (work: string, dir = 'w-t') => { for (const f of ['out.json', 'out-missing.json', 'subject-failed', 'indexed-commit']) assert(!fs.existsSync(at(work, dir, f)), f); };
  const SWITCH = { GRAPH_ASSAY_ONE_CONTAINER: '1' };
  check('a tool that ended by itself is scored as misses, with the exit code that it chose', () => {
    for (const c of [4, 130]) { put('how', `exit-${c}`); assert.match(good(run('by-itself')).stdout, new RegExp(`codegraph FAILED \\(index exited ${c}\\)`)); assert.equal(results('by-itself')[1].subjectFailed, `index exited ${c}`); }
    for (const c of [1, 100, 125, 143]) { index('by-itself-split', `exit-${c}`); assert.equal(fs.readFileSync(W('by-itself-split', 'subject-failed'), 'utf8'), `index exited ${c}\n`); }
    // where the adapter could not write the code, it is 1: not what the tool left there
    put('host', '77\n'); for (const how of ['code-link', 'code-lines', 'code-gap', 'code-nul', 'code-end', 'code-x', 'code-none']) { index('by-itself-split', how); assert.equal(fs.readFileSync(W('by-itself-split', 'subject-failed'), 'utf8'), 'index exited 1\n', how); }
    // a log that is gone keeps nothing from being scored
    put('how', 'no-log'); assert.match(good(run('by-itself')).stdout, /\(index exited 7\)[^]*no log: /); assert.equal(results('by-itself')[1].subjectFailed, 'index exited 7');
  });
  check('a tool that was not started has no result: exit 4 from the index step, 1 in one go', () => {
    const refusing = { CGQA_SUBJECT: 'code-graph-rag', CGQA_BUILD: put('cgr', '', 0o755) }; const says = /was not started: no result/;
    const r = run('refused', refusing); refused(r, 1, says); assert.match(r.stdout + r.stderr, /refusing to run without isolation/); refused(run('refused', { ...refusing, ORACLE_STEP: 'index' }), 4, says); noResult('refused', 'w-t-code-graph-rag');
    // the adapter itself does not start, so nothing says anything
    const ran = count('tool-ran'); const PATH = `${path.dirname(put('no-adapter/node', `#!/bin/sh\ncase "$*" in *'index.ts codegraph index '*) echo 'node: cannot allocate memory' >&2; exit 1;; esac\nexec '${process.execPath}' "$@"\n`, 0o755))}:${process.env.PATH}`;
    put('how', 'ok'); refused(run('no-adapter', { PATH }), 1, says); refused(run('no-adapter', { PATH, ORACLE_STEP: 'index' }), 4, says); noResult('no-adapter'); assert.equal(count('tool-ran'), ran);
    // nor does its log, or the work directory can no longer be written
    for (const [dir, sh] of [['no-log', `*'index.ts codegraph index '*) rm -f "$ORACLE_WORK"/w-t/init.log; exit 1;;`], ['full', `*/mask.ts*) '${process.execPath}' "$@" || exit; chmod 555 "$ORACLE_WORK"/w-t; exit 0;;`]]) {
      const PATH = `${path.dirname(put(`${dir}-bin/node`, `#!/bin/sh\ncase "$*" in ${sh} esac\nexec '${process.execPath}' "$@"\n`, 0o755))}:${process.env.PATH}`;
      for (const step of ['index', '']) { const r = run(dir, { PATH, ORACLE_STEP: step }); assert.equal(r.status, step ? 4 : 1, `${dir} ${step}: ${r.stdout}${r.stderr}`); noResult(dir); fs.chmodSync(W(dir), 0o755); }
    }
    assert.equal(count('tool-ran'), ran);
  });
  check('a signal from outside while the tool indexes gives no result; in the reproduction, where the tool can send it, it is a failure as before', () => {
    for (const [s, code] of [['INT', 130], ['QUIT', 131], ['HUP', 129], ['TERM', 143]] as const) {
      const step = { ORACLE_STEP: s === 'INT' ? '' : 'index' }; put('how', `signal-${s}`);
      refused(run('stopped', step), code, new RegExp(`t: stopped from outside \\(exit ${code}\\) while codegraph was indexing: no result`)); noResult('stopped');
      if (s === 'QUIT') refused(run('stopped', { ...step, GRAPH_ASSAY_ONE_CONTAINER: '0' }), code, /stopped from outside/);
      assert.match(good(run('stopped-one', { ...step, ...SWITCH })).stdout, new RegExp(`codegraph FAILED \\(index exited ${code}\\)`));
    }
    // a tool can cause any other end of that process everywhere
    for (const [s, code] of [['USR2', 140], ['KILL', 137]] as const) { index('killed', `signal-${s}`); assert.equal(fs.readFileSync(W('killed', 'subject-failed'), 'utf8'), `index exited ${code}\n`); }
  });
  check('the same while the snapshot is taken', () => {
    const PATH = `${path.dirname(put('no-snapshot/node', `#!/bin/sh\ncase "$*" in *'index.ts codegraph snapshot '*) kill -"$(cat '${at('how-snapshot')}')" $$;; esac\nexec '${process.execPath}' "$@"\n`, 0o755))}:${process.env.PATH}`; put('how', 'ok');
    const go = (s: string, extra = {}) => { put('how-snapshot', s); return run('at-snapshot', { PATH, ORACLE_STEP: 'index', ...extra }); };
    for (const [s, code] of [['INT', 130], ['TERM', 143]] as const) { refused(go(s), code, /stopped from outside/); noResult('at-snapshot'); }
    for (const r of [() => go('INT', SWITCH), () => go('KILL')]) { good(r()); assert.equal(fs.readFileSync(W('at-snapshot', 'subject-failed'), 'utf8'), 'snapshot failed\n'); }
  });
  check('a loop that was started with the signal ignored, as nohup and & do, is stopped too', () => {
    put('how', 'signal-INT'); const targets = put('targets.txt', `t ${src} python\nt ${src} python\n`); const ran = count('tool-ran');
    const r = spawnSync('sh', ['-c', `trap '' INT; exec bash '${path.join(import.meta.dirname, 'run-all.sh')}' '${targets}'`], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', GRAPH_ASSAY_ISOLATION: 'none', CGQA_SUBJECT: 'codegraph', CODEGRAPH_BUILD: build, ORACLE_TOOLS: at('tools'), ORACLE_WORK: at('loop'), ORACLE_STEP: 'index', ORACLE_LOG_DIR: '' } });
    refused(r, 130, /stopped from outside[^]*stopped at t/); assert.equal(count('tool-ran'), ran + 1, 'the second repository is not run'); noResult('loop');
  });
  check('what the tool left beside its graph is not scored on: its checkout, a link where a result goes', () => {
    index('left'); const host = put('host', 'host');
    fs.writeFileSync(W('left', 'repo/a.py'), 'changed\n'); fs.writeFileSync(W('left', 'repo/.git/config'), 'broken');
    for (const f of ['out.json', 'masked.txt', 'index.time', 'missing.txt']) { fs.rmSync(W('left', f), { force: true }); fs.symlinkSync(host, W('left', f)); }
    good(score('left')); assert.deepEqual(results('left'), results('whole')); assert.equal(fs.readFileSync(host, 'utf8'), 'host');
    assert(!fs.existsSync(W('left', 'index.time')), 'a link is not taken for the index time');
  });
  for (const [how, why] of [['fail', 'index exited 1'], ['invalid', 'snapshot failed']]) check(`a tool that failed (${how}) is scored as misses, with the reason`, () => {
    index(how, how); good(score(how)); const [fwd, miss] = results(how);
    assert.equal(fwd.subjectFailed, why); assert.equal(miss.subjectFailed, why); assert.equal(fwd.sites.length, 0); assert.deepEqual(cause(miss), ['a.py:5 file-not-indexed', 'a.py:8 file-not-indexed']);
    if (how === 'fail') { good(run('whole-fail')); assert.deepEqual(results('whole-fail'), [fwd, miss]); }
    // the mark decides, not the graph beside it
    fs.copyFileSync(W('split', 'snapshot.json'), W(how, 'snapshot.json')); good(score(how)); assert.deepEqual(results(how), [fwd, miss]);
    // a hard link in the graph's place is not written through; the index's log is not needed
    const host = put('host', 'host'); fs.rmSync(W(how, 'snapshot.json')); fs.linkSync(host, W(how, 'snapshot.json')); fs.rmSync(W(how, 'init.log'));
    good(score(how)); assert.equal(fs.readFileSync(host, 'utf8'), 'host'); assert.deepEqual(results(how), [fwd, miss]);
  });
  check('a graph the scorer fails on, though not on an empty one, is that tool\'s failure; a reference it cannot read, and a scorer that was killed, are not', () => {
    index('unread'); fs.writeFileSync(W('unread', 'snapshot.json'), '{"schema":'); const r = good(score('unread')); assert.match(r.stdout, /codegraph FAILED \(the oracle exited 1 on its graph\)/);
    const [fwd, miss] = results('unread'); assert.equal(fwd.subjectFailed, 'the oracle exited 1 on its graph'); assert.equal(miss.subjectFailed, fwd.subjectFailed);
    assert.equal(fwd.sites.length, 0); assert.deepEqual(cause(miss), ['a.py:5 file-not-indexed', 'a.py:8 file-not-indexed']);
    good(score('unread')); assert.deepEqual(results('unread'), [fwd, miss], 'scored again: the same, with the reason'); assert.equal(fs.readFileSync(W('unread', 'snapshot.json'), 'utf8'), '{"schema":', 'the tool\'s graph stays');
    // a stand-in for node that ends the oracle as KILL_ORACLE says, on the inverse check alone with ONLY=missing
    const bin = put('bin/node', `#!/bin/sh\ncase "$1" in */oracle/oracle.ts) if [ -n "$KILL_ORACLE" ] && [ "$ONLY" = "$ORACLE_MODE" ]; then [ "$KILL_ORACLE" = exit ] && [ -z "$ORACLE_SUBJECT_FAILED" ] && exit 1; [ "$KILL_ORACLE" = ABRT ] && [ -n "$ORACLE_SUBJECT_FAILED" ] || [ "$KILL_ORACLE" = exit ] || kill -"$KILL_ORACLE" $$; fi;; esac\nexec '${process.execPath}' "$@"\n`, 0o755);
    const PATH = `${path.dirname(bin)}:${process.env.PATH}`; index('killed');
    for (const sig of ['KILL', 'TERM', 'INT', 'HUP', 'QUIT', 'PIPE', 'ALRM']) { const k = score('killed', { PATH, KILL_ORACLE: sig }); assert.equal(k.status, 1, sig + k.stdout + k.stderr); assert.match(k.stderr, /was killed/); assert(!fs.existsSync(W('killed', 'out.json'))); }
    good(score('killed', { PATH, KILL_ORACLE: 'exit', ONLY: 'missing' })); assert.deepEqual(results('killed').map((x) => x.subjectFailed), ['the oracle\'s inverse check exited 1 on its graph', 'the oracle\'s inverse check exited 1 on its graph']);
    assert(fs.existsSync(W('killed', 'missing-failed.txt')), 'the log of the pass that failed is kept');
    // a full heap: node ends itself with ABRT, which is the scorer's own failure
    good(score('killed', { PATH, KILL_ORACLE: 'ABRT' })); assert.equal(results('killed')[0].subjectFailed, 'the oracle exited 134 on its graph');
    // killed in the second pass, on the empty graph: no result, and the next score step starts from the tool's graph
    index('second'); fs.writeFileSync(W('second', 'snapshot.json'), '{"schema":'); const k2 = score('second', { PATH, KILL_ORACLE: 'KILL', ONLY: 'missing' }); assert.equal(k2.status, 1, k2.stdout + k2.stderr); assert.match(k2.stderr, /inverse check was killed/);
    good(score('second')); assert.deepEqual(results('second'), [fwd, miss]);
    // in one go too
    put('how', 'ok'); good(run('killed-whole', { PATH, KILL_ORACLE: 'exit' })); assert.equal(results('killed-whole')[0].subjectFailed, 'the oracle exited 1 on its graph'); assert.equal(results('killed-whole')[0].sites.length, 0);
    const bad = put('bad-scip', '#!/bin/sh\nexit 1\n', 0o755); const none = score('split', { SCIP_BIN: bad }); assert.equal(none.status, 3, none.stdout + none.stderr); assert.match(none.stdout, /the oracle FAILED/);
    good(score('split'));
  });
  check('the scorer\'s own limits (ORACLE_SCORE_SECONDS, ORACLE_SCORE_HEAP): a graph that passes one is that tool\'s failure, and without them there are none', () => {
    // a stand-in for node that notes what it was given, and with SLOW waits on the tool's graph, on the inverse check alone with ONLY=missing
    const bin = put('bin-slow/node', `#!/bin/sh\nfor a; do case "$a" in */oracle/oracle.ts) echo "$1" >> ${at('given')}; [ -n "$SLOW" ] && [ -z "$ORACLE_SUBJECT_FAILED" ] && [ "$ONLY" = "$ORACLE_MODE" ] && exec sleep 20;; esac; done\nexec ${process.execPath} "$@"\n`, 0o755);
    const PATH = `${path.dirname(bin)}:${process.env.PATH}`; index('slow');
    good(score('slow', { PATH, SLOW: '1', ORACLE_SCORE_SECONDS: '4' })); assert.deepEqual(results('slow').map((x) => x.subjectFailed), Array(2).fill('the oracle exited 124 on its graph')); assert.equal(results('slow')[0].sites.length, 0);
    good(score('slow', { PATH, SLOW: '1', ONLY: 'missing', ORACLE_SCORE_SECONDS: '4' })); assert.equal(results('slow')[0].subjectFailed, 'the oracle\'s inverse check exited 124 on its graph');
    fs.rmSync(at('given')); good(score('slow', { PATH, ORACLE_SCORE_SECONDS: '60', ORACLE_SCORE_HEAP: '1024' })); assert.deepEqual(fs.readFileSync(at('given'), 'utf8').trim().split('\n'), Array(2).fill('--max-old-space-size=1024')); const [fwd] = results('slow'); assert.equal(fwd.subjectFailed, undefined);
    fs.rmSync(at('given')); good(score('slow', { PATH })); assert(fs.readFileSync(at('given'), 'utf8').trim().split('\n').every((x) => x.endsWith('/oracle/oracle.ts'))); assert.deepEqual(results('slow')[0], fwd, 'the limits change no score');
  });
  check('index.time: the seconds of the process that reads a tool\'s store are a third number, in one go, in two steps and when it fails; other tools have none (#264)', () => {
    if (spawnSync('/usr/bin/time', ['-f', '', 'true']).status !== 0) { assert(!process.env.CI, 'CI must have GNU time'); console.log('note: no GNU time here, so no index.time; not checked'); return; }
    // a stand-in for code-review-graph, whose adapter starts such a process, and one for unshare in which that process waits
    const crg = put('crg.mjs', `#!${process.execPath}
import * as fs from 'node:fs'; import { DatabaseSync } from 'node:sqlite'; const d = process.env.CRG_DATA_DIR; fs.mkdirSync(d, { recursive: true });
if (!process.env.PATH.includes('no-store')) { const db = new DatabaseSync(d + '/graph.db'); db.exec('CREATE TABLE nodes (kind, name, qualified_name, file_path, line_start, line_end, language); CREATE TABLE edges (id, kind, source_qualified, target_qualified, file_path, line, extra, confidence_tier);'); db.close(); } else fs.writeFileSync(d + '/graph.db', 'no store');
if (fs.existsSync(${JSON.stringify(at('own'))})) { const w = process.argv[process.argv.indexOf('--repo') + 1] + '/..'; fs.writeFileSync(w + '/reader.time', '0.01'); fs.chmodSync(w, 0o555); const e = Number(fs.readFileSync(${JSON.stringify(at('own'))}, 'utf8')); if (e) process.exit(e); }
if (fs.existsSync(${JSON.stringify(at('plant'))})) { const w = process.argv[process.argv.indexOf('--repo') + 1] + '/..'; for (const f of ['index.time.new', 'reader.time']) fs.symlinkSync(${JSON.stringify(at('plant'))}, w + '/' + f); }
`, 0o755);
    const slow = path.dirname(put('slow-reader/unshare', `#!/bin/sh\nshift\ncase "$*" in *'code-review-graph.ts read '*) sleep 2;; esac\nexec "$@"\n`, 0o755)); fs.mkdirSync(at('no-store'));
    const as = (work: string, extra = {}) => { const r = good(run(work, { CGQA_SUBJECT: 'code-review-graph', CGQA_BUILD: crg, GRAPH_ASSAY_ISOLATION: 'unshare', PATH: `${slow}:${process.env.PATH}`, ...extra })); const w = at(work, 'w-t-code-review-graph');
      assert(!fs.existsSync(path.join(w, 'reader.time'))); return { r, lines: fs.readFileSync(path.join(w, 'index.time'), 'utf8').trim().split('\n') }; };
    const three = (line: string) => { const x = line.split(' ').map(Number); assert.equal(x.length, 3, line); assert(x[2] >= 2 && x[2] <= x[0] && x[1] > 1000, line); };
    for (const step of ['', 'index']) { const { lines } = as(`timed${step}`, { ORACLE_STEP: step }); assert.equal(lines.length, 1); three(lines[0]); }
    put('plant', 'host'); three(as('timed-links').lines[0]); assert.equal(fs.readFileSync(at('plant'), 'utf8'), 'host', 'a link the tool left there is not written through'); fs.rmSync(at('plant'));
    const bad = as('timed-bad', { PATH: `${slow}:${at('no-store')}:${process.env.PATH}` }); assert.match(bad.r.stdout, /code-review-graph FAILED \(index exited 1\)/);
    assert.equal(bad.lines.length, 2); assert.match(bad.lines[0], /non-zero status 100$/); three(bad.lines[1]);
    assert.match(fs.readFileSync(W('whole', 'index.time'), 'utf8'), /^[\d.]+ \d+\n$/, 'codegraph starts none');
    // one that the tool wrote is not taken off its time: from a tool whose adapter writes none, and from one that then failed
    index('own-time', 'time'); assert.match(fs.readFileSync(W('own-time', 'index.time'), 'utf8'), /^[\d.]+ \d+\n$/); assert(!fs.existsSync(W('own-time', 'reader.time')));
    // the tool locks the directory too, so that its file stays
    put('own', '0'); three(as('timed-own-ok').lines[0]); put('own', '3'); const own = as('timed-own'); assert.match(own.r.stdout, /code-review-graph FAILED \(index exited 3\)/); assert.match(own.lines.at(-1)!, /^[\d.]+ \d+$/); fs.rmSync(at('own'));
  });
  for (const tool of ['codebase-memory-mcp', 'code-review-graph']) check(`${tool}: a process for reading stores that does not start here is no failure of the tool: the tool does not run, and there is no result (#264)`, () => {
    const ran = at(`ran-${tool}`); const stub = put(`ran-${tool}.mjs`, `#!${process.execPath}\nimport * as fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(ran)}, '');\n`, 0o755);
    const broken = path.dirname(put('no-reader/unshare', "#!/bin/sh\nshift\ncase \"$*\" in *'.ts read '*) echo cannot start >&2; exit 127;; esac\nexec \"$@\"\n", 0o755));
    for (const [step, status] of [['', 1], ['index', 4]] as const) {
      refused(run(`unread${step}`, { ORACLE_STEP: step, CGQA_SUBJECT: tool, CGQA_BUILD: stub, GRAPH_ASSAY_ISOLATION: 'unshare', PATH: `${broken}:${process.env.PATH}` }), status, new RegExp(`cannot read a store of ${tool} here, so it was not run`));
      assert(!fs.existsSync(ran), 'the tool ran'); assert(!fs.existsSync(at(`unread${step}`, `w-t-${tool}`, 'out.json')));
    }
  });
  // a tool that writes an empty store, after `also`
  const plain = (tool: string, also = '') => put(`plain-${tool}.mjs`, `#!${process.execPath}
import * as fs from 'node:fs'; import { DatabaseSync } from 'node:sqlite'; const e = process.env; const d = e.CRG_DATA_DIR ?? e.CBM_CACHE_DIR; fs.mkdirSync(d, { recursive: true });
const time = (e.CBM_ALLOWED_ROOT ?? process.argv[process.argv.indexOf('--repo') + 1]) + '/../index.time';
${also}const db = new DatabaseSync(d + (e.CRG_DATA_DIR ? '/graph.db' : '/graph-assay.db')); db.exec(e.CRG_DATA_DIR
  ? 'CREATE TABLE nodes (kind, name, qualified_name, file_path, line_start, line_end, language); CREATE TABLE edges (id, kind, source_qualified, target_qualified, file_path, line, extra, confidence_tier)'
  : 'CREATE TABLE nodes (id, label, name, qualified_name, file_path, start_line, end_line, properties); CREATE TABLE edges (id, source_id, target_id, type, properties)'); db.close();
console.log('{"status":"indexed"}');
`, 0o755);
  check('the snapshot of a tool whose store graph-assay reads is taken by its adapter, within limits; of another tool as before (#264)', () => {
    const bin = put('bin-notes/node', `#!/bin/sh\ncase "$*" in *snapshot*) echo "$*" >> ${at('asked')};; esac\nexec ${process.execPath} "$@"\n`, 0o755); const PATH = `${path.dirname(bin)}:${process.env.PATH}`;
    const asked = () => { const t = fs.readFileSync(at('asked'), 'utf8').trim(); fs.rmSync(at('asked')); return t; };
    for (const tool of ['codebase-memory-mcp', 'code-review-graph']) {
      good(run('taken', { CGQA_SUBJECT: tool, CGQA_BUILD: plain(tool), PATH, ORACLE_STEP: 'index' }));
      const w = at('taken', `w-t-${tool}`); assert.match(asked(), new RegExp(`/${tool}\\.ts limited-snapshot \\. \\S+/snapshot\\.json \\S+plain-${tool}\\.mjs$`));
      assert(!fs.existsSync(path.join(w, 'subject-failed'))); assert.equal(JSON.parse(fs.readFileSync(path.join(w, 'snapshot.json'), 'utf8')).subject.name, tool);
      if (fs.existsSync(path.join(w, 'index.time'))) assert.match(fs.readFileSync(path.join(w, 'index.time'), 'utf8'), /^[\d.]+ \d+ [\d.]+\n$/); // no GNU time, no file
    }
    put('how', 'ok'); good(run('taken-cg', { PATH, ORACLE_STEP: 'index' })); assert.match(asked(), /\/index\.ts codegraph snapshot \. /);
  });
  check('a tool that makes the file with its own time unreadable, or huge, is scored without that time (#264)', () => {
    if (process.getuid?.() === 0) { console.log('note: running as root; modes not checked'); return; }
    // GNU time has the file open before the tool starts; where there is no GNU time, there is no file
    for (const [how, also] of [['shut', "if (fs.existsSync(time)) fs.chmodSync(time, 0);\n"], ['huge', "if (fs.existsSync(time)) fs.truncateSync(time, 2 ** 26);\n"]]) {
      for (const tool of ['codebase-memory-mcp', 'code-review-graph']) {
        const r = good(run(how, { CGQA_SUBJECT: tool, CGQA_BUILD: plain(tool, also) })); const w = at(how, `w-t-${tool}`);
        assert.doesNotMatch(r.stdout, /FAILED/); assert(fs.existsSync(path.join(w, 'out.json')));
        const f = path.join(w, 'index.time'); if (fs.existsSync(f)) assert(fs.statSync(f).size < 300, `${how}: ${fs.statSync(f).size} bytes`); if (how === 'shut') assert(!fs.existsSync(f));
      }
    }
  });
  check('a reason that the index step does not write is not quoted', () => {
    index('reason', 'fail');
    const none = 'failed, and gave no reason that can be used';
    // every reason that the host can give a tool whose container left no graph
    const d = at('taken'); const E = { exit: 0, memory: false, time: false, size: false }; const reason = (e = {}, make = () => {}) => { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); put('taken/indexed-commit', 'x\n'); make(); const r = takeIndex(d, { ...E, ...e }, 'x'); assert.equal(r.outcome, 'miss'); return r.reason!; };
    const HOST = [reason({ exit: 1 }), reason({ time: true }), reason({ size: true }), reason({ exit: 1, memory: true }), reason({}, () => fs.rmSync(at('taken/indexed-commit'))), reason({}, () => put('taken/indexed-commit', 'y')), reason({}, () => put('taken/subject-failed', 'see x')), reason(),
      reason({}, () => fs.symlinkSync('x', at('taken/snapshot.json'))), reason({}, () => fs.mkdirSync(at('taken/snapshot.json'))), reason({}, () => fs.truncateSync(put('taken/snapshot.json'), GRAPH_LIMIT + 1)), ...(process.getuid?.() === 0 ? [] : [reason({}, () => put('taken/snapshot.json', '', 0))])];
    assert.equal(new Set(HOST).size, HOST.length);
    for (const [text, want] of [['see https://example.com\n', none], ['index exited 1\nx\n', none], ['', none], ['xsnapshot failed\n', none], ['index exited 124\n', 'index exited 124'],
      ['out of time or so\n', none], ['left a snapshot.json that is no file, see x\n', none], ...HOST.map((x) => [`${x}\n`, x])]) { fs.writeFileSync(W('reason', 'subject-failed'), text); good(score('reason')); assert.equal(results('reason')[0].subjectFailed, want); }
  });
  check('a locked directory the tool left where the index step writes does not stop it', () => {
    if (process.getuid?.() === 0) { console.log('note: running as root; modes not checked'); return; }
    try { index('lock', 'lock'); good(score('lock')); assert.deepEqual(results('lock'), results('whole')); }
    finally { const left = W('lock', 'snapshot.json'); if (fs.existsSync(left)) fs.chmodSync(left, 0o700); const x = W('lock', 'reader.time/x'); if (fs.existsSync(path.dirname(x))) fs.chmodSync(x, 0o700); }
  });
  check('a link the tool left where the index step writes is not written through', () => {
    for (const how of ['plant', 'plant-fail']) {
      const host = put('host', 'host'); index(how, how); assert.equal(fs.readFileSync(host, 'utf8'), 'host', how);
      good(score(how)); assert.deepEqual(results(how), results(how === 'plant' ? 'whole' : 'fail'));
    }
  });
  check('the score step refuses a directory no index step finished, and leaves what is there', () => {
    const none = /no finished index step/; const kept = fs.readFileSync(W('whole', 'out.json'), 'utf8');
    refused(score('whole'), 1, none); assert.equal(fs.readFileSync(W('whole', 'out.json'), 'utf8'), kept); refused(score('nowhere'), 1, none);
    index('unfinished'); fs.rmSync(W('unfinished', 'indexed-commit')); refused(score('unfinished'), 1, none); assert(fs.existsSync(W('unfinished', 'init.log')) && fs.existsSync(W('unfinished', 'home')));
    index('link'); fs.renameSync(W('link', 'snapshot.json'), at('elsewhere.json')); refused(score('link'), 1, none);
    fs.symlinkSync(at('elsewhere.json'), W('link', 'snapshot.json')); refused(score('link'), 1, none);
    fs.symlinkSync(W('split'), (fs.mkdirSync(at('dirlink')), W('dirlink'))); refused(score('dirlink'), 1, none);
  });
  check('the score step refuses a graph of another commit', () => {
    index('old'); put('src/b.py', ''); git('add', '-A'); git('commit', '-qm', 'y'); refused(score('old'), 1, /not of this commit/);
  });
  check('an unknown step, and a step with no tool, are usage errors', () => {
    refused(run('usage', { ORACLE_STEP: 'both' }), 2, /must be index or score/); refused(run('usage', { ORACLE_STEP: 'score', CGQA_SUBJECT: 'none' }), 2, /needs a tool/); refused(run('usage', { ORACLE_STEP: 'index', CGQA_SUBJECT: 'none' }), 4, /needs a tool/); assert(!fs.existsSync(at('usage')));
  });
  check('no program is taken from the folder run.sh is started in or from the repository, whatever PATH says', () => {
    const NAMES = ['scip', 'git', 'node', 'dirname', 'readlink', 'grep', 'sed', 'cut', 'python3', 'pip3', 'docker', 'unshare', 'nice', 'bwrap', 'env', 'mkdir', 'rm', 'cat'];
    const plant = (dir: string) => { for (const x of NAMES) put(path.join(dir, x), `#!/bin/sh\necho ${x} >> ${at('planted-ran')}\nexit 9\n`, 0o755); };
    const none = () => assert.equal(fs.existsSync(at('planted-ran')) ? fs.readFileSync(at('planted-ran'), 'utf8') : '', '', 'a planted program ran');
    plant('planted');
    for (const first of ['.', '', '../planted']) {
      const r = spawnSync('/bin/bash', [path.join(import.meta.dirname, 'run.sh'), 't', src, 'python'], { encoding: 'utf8', cwd: at('planted'), env: { ...process.env, NODE_NO_WARNINGS: '1', ORACLE_STEP: 'neither', PATH: `${first}:${process.env.PATH}` } });
      none(); refused(r, 2, /ORACLE_STEP must be index or score/);
    }
    // a whole run, from a folder that is not the repository, over one that commits them where the entries lead; the build is named from that folder
    const repo = at('src-planted'); fs.cpSync(src, repo, { recursive: true }); plant('src-planted'); plant('src-planted/node_modules/.bin');
    for (const a of [['add', '-A', '-f'], ['commit', '-qm', 'planted']]) assert.equal(spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a]).status, 0);
    put('how', 'ok'); const cwd = process.cwd(); process.chdir(tmp);
    // a git that notes the loader's list it got, by an absolute entry; the scip program by the settings file, and by a name alone
    put('seen/git', `#!/bin/sh\necho "\${LD_LIBRARY_PATH-unset}" >> ${at('libs')}\nexec ${spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()} "$@"\n`, 0o755);
    put('names/scip', `#!/bin/sh\necho x >> ${at('by-name')}\nexec ${scip} "$@"\n`, 0o755); // and not the one in the folder run.sh is started in
    put('settings/graph-assay/config.json', JSON.stringify({ scipBin: './scip' }));
    const whole = (work: string, libs: string, seen: string, extra: Record<string, string>) => {
      fs.rmSync(at('libs'), { force: true }); const r = run(work, { PATH: `node_modules/.bin:.::${at('seen')}:${at('names')}:${process.env.PATH}`, LD_LIBRARY_PATH: libs, CODEGRAPH_BUILD: 'codegraph/codegraph.js', ...extra }, repo);
      none(); good(r); assert.doesNotMatch(r.stdout, /FAILED/, 'the build is found'); assert(fs.existsSync(W(work, 'out-missing.json')), 'the run is scored');
      assert.deepEqual([...new Set(fs.readFileSync(at('libs'), 'utf8').trim().split('\n'))], [seen]);
    };
    try {
      whole('planted-run', '.;:', 'unset', { SCIP_BIN: './scip' });
      whole('planted-settings', 'lib:/nonexistent/lib;.', '/nonexistent/lib', { SCIP_BIN: '', XDG_CONFIG_HOME: at('settings') });
      assert.equal(count('by-name'), 0); whole('planted-name', '', 'unset', { SCIP_BIN: 'scip' }); assert.notEqual(count('by-name'), 0, 'a name alone is looked up on PATH');
    } finally { process.chdir(cwd); }
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`${n}/${n} step checks`);
