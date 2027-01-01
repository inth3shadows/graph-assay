#!/usr/bin/env node
// Hermetic check of oracle/run.sh with CGQA_SUBJECT=none (#108): the reference alone, scored against an empty snapshot, with
// no measured tool looked up or run; and of its exit statuses, which tools/repro.ts tells a failed reference by.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockTree } from '../lib/npm-tree.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-reference-')));
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
try {
  const put = (f: string, t = '', mode = 0o644) => { const p = path.join(tmp, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t, { mode }); return p; };
  const tree = `tools/${lockTree()}/node_modules`;
  put(`${tree}/@sourcegraph/scip-python/package.json`, '{"version":"0.0.0"}');
  // STANDIN: ok writes an index; lock also leaves a locked dir that holds a hard link to host/py; fail exits 1; none writes nothing
  put(`${tree}/.bin/scip-python`, `#!/usr/bin/env node
const fs=require('node:fs');const path=require('node:path');const how=fs.readFileSync(${JSON.stringify(path.join(tmp, 'how'))},'utf8');const a=process.argv;
if(how==='fail'){console.error('cannot index');process.exit(1);}const out=a[a.indexOf('--output')+1];if(how==='ok'||how==='lock')fs.writeFileSync(out,'index');
if(how==='lock'){const d=path.join(path.dirname(out),'left/x');fs.mkdirSync(d,{recursive:true});fs.linkSync(${JSON.stringify(path.join(tmp, 'host/py'))},d+'/f');fs.chmodSync(d,0o100);fs.chmodSync(path.dirname(d),0);}
`, 0o755);
  // one call of a.f, at line 4, in a file the reference indexed
  const occ = (line: number, a: number, b: number, symbol: string, roles = 0) => ({ range: [line, a, b], symbol, symbol_roles: roles });
  const F = 'scip-python python t 0 a/f().'; const G = 'scip-python python t 0 a/g().';
  put('index.json', JSON.stringify({ documents: [{ relative_path: 'a.py', language: 'python', symbols: [{ symbol: F }, { symbol: G }],
    occurrences: [{ ...occ(0, 4, 5, F, 1), enclosing_range: [0, 0, 1, 8] }, { ...occ(3, 4, 5, G, 1), enclosing_range: [3, 0, 4, 14] }, occ(4, 11, 12, F)] }] }));
  const scip = put('scip', `#!/bin/sh\ncat ${path.join(tmp, 'index.json')}\n`, 0o755);
  const src = path.join(tmp, 'src');
  put('src/a.py', 'def f():\n    pass\n\ndef g():\n    return f()\n');
  const git = (...a: string[]) => assert.equal(spawnSync('git', ['-C', src, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }).status, 0, `git ${a.join(' ')}`);
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'x');
  const run = (how: string, subject: string, extra: Record<string, string> = {}) => {
    put('how', how); fs.rmSync(path.join(tmp, 'scip-cache'), { recursive: true, force: true });
    return spawnSync('bash', [path.join(here, 'run.sh'), 't', src, 'python'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', GRAPH_ASSAY_INDEX_ISOLATION: 'none',
      CGQA_SUBJECT: subject, CODEGRAPH_BUILD: '/nonexistent/codegraph.js', CGQA_SUBJECTS: '/nonexistent', ORACLE_WORK: path.join(tmp, 'work'),
      ORACLE_SCIP_CACHE: path.join(tmp, 'scip-cache'), ORACLE_TOOLS: path.join(tmp, 'tools'), SCIP_BIN: scip, ORACLE_REDACT: '', ORACLE_SHOW: '0', ...extra } });
  };
  const w = path.join(tmp, 'work', 'w-t-reference');

  check('the reference runs with no tool installed, and every call it knows is in the denominator', () => {
    const r = run('ok', 'none'); assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(fs.readdirSync(path.join(tmp, 'work')), ['w-t-reference'], 'its own work dir, never a tool\'s');
    const missing = JSON.parse(fs.readFileSync(path.join(w, 'out-missing.json'), 'utf8'));
    assert.equal(missing.total, 1, JSON.stringify(missing.buckets)); assert.equal(missing.sites.length, 1); assert.equal(missing.sites[0].site, 'a.py:5');
    assert.equal(missing.subject, 'none');
    assert.equal('subjectFailed' in missing, false, 'no tool ran, so none failed');
    assert(!fs.existsSync(path.join(w, 'index.time')) && !fs.existsSync(path.join(w, 'init.log')), 'no tool was timed or logged');
    assert(!fs.existsSync(path.join(w, 'repo', '.codegraph')));
    assert(fs.existsSync(path.join(w, 'masked.txt')));
  });
  check('an earlier run\'s work dir is cleared, locked dirs too, and no mode changes outside it', () => {
    if (process.getuid?.() === 0) { console.log('note: running as root; modes not checked'); return; }
    const host = put('host/f', 'host', 0o400); const mode = () => fs.statSync(host).mode & 0o777;
    const inner = path.join(w, 'left', 'x'); fs.mkdirSync(inner, { recursive: true }); fs.linkSync(host, path.join(inner, 'f')); fs.chmodSync(inner, 0o100); fs.chmodSync(path.dirname(inner), 0);
    const r = run('ok', 'none'); assert.equal(r.status, 0, r.stdout + r.stderr); assert(!fs.existsSync(path.join(w, 'left'))); assert.equal(mode(), 0o400, 'a hard link in it');
    fs.rmSync(w, { recursive: true }); fs.symlinkSync(path.dirname(host), w);
    const l = run('ok', 'none'); assert.equal(l.status, 0, l.stdout + l.stderr); assert(fs.lstatSync(w).isDirectory()); assert.equal(mode(), 0o400, 'a link in its place'); assert.equal(fs.readFileSync(host, 'utf8'), 'host');
  });
  check('what the Python indexer wrote is cleared, locked dirs too, and no mode changes outside it', () => {
    if (process.getuid?.() === 0) { console.log('note: running as root; modes not checked'); return; }
    const host = put('host/py', 'host', 0o400); const boxes = path.join(tmp, 'boxes'); fs.mkdirSync(boxes);
    const r = run('lock', 'none', { TMPDIR: boxes }); assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(fs.readdirSync(boxes).filter((x) => x.startsWith('scip-py')), []); assert.equal(fs.statSync(host).mode & 0o777, 0o400);
  });
  check('a tool without a build still stops the script, with another status than a failed reference', () => {
    const r = run('ok', ''); assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stderr, /no build at/);
  });
  check('a reference that fails, or writes no index, exits 3 and says so', () => {
    for (const how of ['fail', 'none']) { const r = run(how, 'none'); assert.equal(r.status, 3, `${how}: ${r.stdout}${r.stderr}`); assert.match(r.stdout, /t: scip-python FAILED/, how); }
  });
  check('a Rust repository is indexed by oracle/scip-rust.sh, and what its index does not say for certain is counted, not scored', () => {
    // this checkout, but for the script that needs Docker: STANDIN writes an index or refuses
    const qa = path.join(tmp, 'qa'); fs.mkdirSync(path.join(qa, 'oracle'), { recursive: true });
    for (const f of ['bin', 'docker', 'lib', 'package.json']) fs.symlinkSync(path.join(here, '..', f), path.join(qa, f));
    for (const f of fs.readdirSync(here)) if (f !== 'scip-rust.sh') fs.symlinkSync(path.join(here, f), path.join(qa, 'oracle', f));
    const crate = path.join(here, 'test', 'rust-forward'); const rust = path.join(tmp, 'crate');
    fs.cpSync(crate, rust, { recursive: true, filter: (p) => !p.endsWith('.json') });
    const g = (...a: string[]) => assert.equal(spawnSync('git', ['-C', rust, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a]).status, 0);
    g('init', '-q'); g('add', '-A'); g('commit', '-qm', 'x');
    const print = put('scip-rust', `#!/bin/sh\ncat ${path.join(crate, 'index.scip.json')}\n`, 0o755); const cache = path.join(tmp, 'rust-cache');
    const of = (standin: string, extra: Record<string, string> = {}) => {
      put('qa/oracle/scip-rust.sh', standin);
      return spawnSync('bash', [path.join(tmp, 'qa', 'oracle', 'run.sh'), 'r', rust, 'rust'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', CGQA_SUBJECT: 'none', ORACLE_WORK: path.join(tmp, 'work'),
        ORACLE_SCIP_CACHE: cache, ORACLE_TOOLS: path.join(tmp, 'tools'), SCIP_BIN: print, ORACLE_REDACT: '', ORACLE_SHOW: '0', ...extra } });
    };
    const refused = of('echo "no index: it did not build" >&2; exit 1\n');
    assert.equal(refused.status, 3, refused.stdout + refused.stderr); assert.match(refused.stdout, /r: rust-analyzer FAILED\n.*did not build/); assert.deepEqual(fs.readdirSync(cache), []);
    const r = of('[ -d "$1/.git" ] && [ -f "$1/Cargo.toml" ] && echo index > "$2"\n'); assert.equal(r.status, 0, r.stdout + r.stderr);
    const missing = JSON.parse(fs.readFileSync(path.join(tmp, 'work', 'w-r-reference', 'out-missing.json'), 'utf8'));
    assert.deepEqual([missing.total, missing.buckets, missing.noAnswer.cfg, missing.noAnswer['no-caller'], missing.pairs.callerUnknown], [80, { 'missing|file-not-indexed|rs|method': 54, 'missing|file-not-indexed|rs|method@decl': 4, 'missing|file-not-indexed|rs|local': 22 }, 4, 2, 2]);
    // the script is part of the index's name in the cache; an index of the same script is taken from there
    assert.match(of('[ -d "$1/.git" ] && [ -f "$1/Cargo.toml" ] && echo index > "$2"\n').stdout, /r: SCIP cache hit \([0-9a-f]{12}, rust rust:[0-9.]+-[0-9a-f]{12}\)/);
    assert.equal(of('echo index > "$2" # another script\n').status, 0); assert.equal(fs.readdirSync(cache).length, 2);
    // a tool that ran before the reference has no say in it: neither its store nor what it changed or added is there
    const build = put('tool/codegraph.js', `const fs=require('node:fs');fs.mkdirSync('.codegraph',{recursive:true});if(!fs.existsSync('.codegraph/store'))fs.writeFileSync('.codegraph/store','x',{mode:0});fs.writeFileSync('rust-project.json','{}');fs.appendFileSync('src/lib.rs','//');fs.writeFileSync(${JSON.stringify(path.join(tmp, 'tool-ran'))},'');process.exit(1);\n`);
    const after = of('left=$(git -C "$1" status --porcelain --ignored) && [ -z "$left" ] && [ -f "$1/src/lib.rs" ] && echo index > "$2" || { echo "left: $left" | tr "\\n" " " >&2; exit 1; }\n', { CGQA_SUBJECT: 'codegraph', CODEGRAPH_BUILD: build, GRAPH_ASSAY_ISOLATION: 'none' });
    assert(fs.existsSync(path.join(tmp, 'tool-ran')), after.stdout + after.stderr); assert.equal(after.status, 0, after.stdout + after.stderr); assert.match(after.stdout, /r: codegraph FAILED/);
  });
  check('an oracle that cannot read the index exits 3', () => {
    const r = run('ok', 'none', { SCIP_BIN: put('bad-scip', '#!/bin/sh\necho not json\n', 0o755) }); assert.equal(r.status, 3, r.stdout + r.stderr); assert.match(r.stdout, /t: the oracle FAILED/);
  });
  check('a Go repository\'s modules are fetched by themselves, and the reference then reads the cache and asks nobody', () => {
    const go = path.join(tmp, 'gosrc'); fs.mkdirSync(go); fs.writeFileSync(path.join(go, 'go.mod'), 'module example.com/x\n\ngo 1.20\n'); fs.writeFileSync(path.join(go, 'a.go'), 'package x\n');
    const g = (...a: string[]) => assert.equal(spawnSync('git', ['-C', go, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a]).status, 0); g('init', '-q'); g('add', '-A'); g('commit', '-qm', 'x');
    put('bin/go', `#!/bin/sh\necho "$1 $GOPROXY" >> ${path.join(tmp, 'asked')}\ncase "$1" in env) [ "$GOFAKE" = noroot ] && exit 1; echo ${tmp};; mod) [ "$GOFAKE" = ok ];; esac\n`, 0o755);
    put('tools/scip-go', '#!/bin/sh\n[ "$1" = --version ] && { echo 0; exit 0; }\nexit 1\n', 0o755);
    // what go was asked, with the proxy it was given; status 3 of a fetch is its own, of the others scip-go's
    for (const [fake, modules, status, calls, says] of [['ok', 'fetch', 0, 'env p\nmod p\n', ''], ['nodownload', 'fetch', 3, 'env p\nmod p\n', 'go mod download FAILED'], ['noroot', 'fetch', 3, 'env p\n', 'go env GOROOT'], ['ok', 'cached', 3, 'env off\n', 'scip-go FAILED'], ['nodownload', '', 3, 'env p\nmod p\n', 'scip-go FAILED'], ['outside', 'fetch', 0, 'env p\n', 'modules not downloaded']] as const) {
      put('asked'); if (fake === 'outside') { fs.writeFileSync(path.join(go, 'go.mod'), 'module example.com/x\n\ngo 1.20\n\nreplace example.com/y => "../x y"\n'); g('commit', '-qam', 'y'); }
      const r = spawnSync('bash', [path.join(here, 'run.sh'), 'g', go, 'go'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', GRAPH_ASSAY_INDEX_ISOLATION: 'none', PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, GOFAKE: fake, GOPROXY: 'p', CGQA_GO_MODULES: modules, CGQA_SUBJECT: 'none',
        ORACLE_WORK: path.join(tmp, 'work'), ORACLE_SCIP_CACHE: path.join(tmp, 'scip-cache'), ORACLE_GOMODCACHE: path.join(tmp, 'gomod'), ORACLE_TOOLS: path.join(tmp, 'tools'), SCIP_BIN: scip, ORACLE_REDACT: '' } });
      const what = `${fake} ${modules}: ${r.stdout}${r.stderr}`; assert.equal(r.status, status, what); assert(r.stdout.includes(says), what); assert.equal(fs.readFileSync(path.join(tmp, 'asked'), 'utf8'), calls, what);
      assert.equal(fs.existsSync(path.join(tmp, 'work', 'w-g-reference', 'modules-not-asked-for')), fake === 'outside', what);
    }
  });
  check('what is no fault of the repository does not exit 3: a language nobody knows, a source that is no repository', () => {
    put('how', 'ok'); const bare = path.join(tmp, 'not-a-repo'); fs.mkdirSync(bare);
    const env = { ...process.env, CGQA_SUBJECT: 'none', ORACLE_WORK: path.join(tmp, 'work'), ORACLE_TOOLS: path.join(tmp, 'tools'), ORACLE_SCIP_CACHE: path.join(tmp, 'scip-cache') };
    assert.equal(spawnSync('bash', [path.join(here, 'run.sh'), 't', src, 'cobol'], { env }).status, 2);
    const r = spawnSync('bash', [path.join(here, 'run.sh'), 't', bare, 'python'], { env, encoding: 'utf8' }); assert(![0, 3].includes(r.status!), `${r.status}: ${r.stderr}`);
  });
  check('nor does a machine that cannot tell whether bubblewrap works: exit 1 for each language, unless the reference is in the cache or only Go modules are fetched', () => {
    const asked = path.join(tmp, 'bwrap-asked'); put('no-answer/bwrap', `#!/bin/sh\necho x >> '${asked}'\necho 'bwrap: Creating new namespace failed: Resource temporarily unavailable' >&2\nexit 1\n`, 0o755); put('no-answer/unshare', '#!/bin/sh\nshift\nexec "$@"\n', 0o755);
    put('no-answer/go', `#!/bin/sh\necho ${tmp}\n`, 0o755); put(`${tree}/@sourcegraph/scip-typescript/package.json`, '{"version":"0.0.0"}');
    const go = (repo: string, lang: string, extra: Record<string, string> = {}) => { fs.rmSync(asked, { force: true }); return spawnSync('bash', [path.join(here, 'run.sh'), 'n', repo, lang], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', GRAPH_ASSAY_INDEX_ISOLATION: '', PATH: `${path.join(tmp, 'no-answer')}:${process.env.PATH}`,
      CGQA_SUBJECT: 'none', CGQA_GO_MODULES: 'cached', ORACLE_WORK: path.join(tmp, 'work'), ORACLE_SCIP_CACHE: path.join(tmp, 'cache-n'), ORACLE_GOMODCACHE: path.join(tmp, 'gomod'), ORACLE_TOOLS: path.join(tmp, 'tools'), SCIP_BIN: scip, ORACLE_REDACT: '', ORACLE_SHOW: '0', ...extra } }); };
    put('how', 'ok'); const goRepo = path.join(tmp, 'gosrc');
    for (const [repo, lang, modules] of [[src, 'python', 'cached'], [src, 'ts', 'cached'], [src, 'ts', 'fetch'], [goRepo, 'go', 'cached']]) { const r = go(repo, lang, { CGQA_GO_MODULES: modules });
      assert.equal(r.status, 1, `${lang} ${modules}: ${r.stdout}${r.stderr}`); assert.match(r.stderr, /n: no reference: cannot tell whether bwrap can isolate here/); assert.equal(fs.readFileSync(asked, 'utf8'), 'x\n', 'asked once'); assert(!/FAILED/.test(r.stdout), r.stdout); }
    const fetched = go(goRepo, 'go', { CGQA_GO_MODULES: 'fetch' }); assert.equal(fetched.status, 0, fetched.stdout + fetched.stderr); assert.equal(fs.readFileSync(asked, 'utf8'), 'x\n', 'asked for the key alone: fetching needs no indexer');
    const told = go(src, 'python', { ORACLE_NO_INDEX_ISOLATION: 'the caller asked' }); assert.equal(told.status, 1); assert.match(told.stderr, /n: no reference: the caller asked/); assert(!fs.existsSync(asked), 'the caller asked already');
    assert.equal(go(src, 'python', { GRAPH_ASSAY_INDEX_ISOLATION: 'none' }).status, 0); const cached = go(src, 'python'); assert.equal(cached.status, 0, cached.stdout + cached.stderr); assert.match(cached.stdout, /SCIP cache hit/);
    assert.equal(go(src, 'python', { GRAPH_ASSAY_INDEX_ISOLATION: 'chroot' }).status, 1, 'a setting that names no kind ends the run, also with the reference in the cache');
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`${n}/${n} reference-only checks`);
