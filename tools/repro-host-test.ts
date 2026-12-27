#!/usr/bin/env node
// Hermetic check of tools/repro-host.ts (#388) with a stand-in `docker`: what each container is given, how a run stops and goes on, and
// that what it leaves is what tools/finish.ts accepts. What the containers keep apart for real is tried by hand in the image (TECHNICAL.md).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CORPUS, readRepos } from '../differential/builds.ts';
import { readPins } from '../lib/pins.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import { finishRun } from './finish.ts';

const qa = path.join(import.meta.dirname, '..'); const HOST = path.join(qa, 'tools/repro-host.ts');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-host-'))); const at = (...p: string[]) => path.join(tmp, ...p);
const sha = (d: Buffer | string) => createHash('sha256').update(d).digest('hex'); const read = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));
const corpus = { file: path.relative(qa, CORPUS), sha256: sha(fs.readFileSync(CORPUS)) }; const row = readRepos(CORPUS, 'dev').find((r: any) => r.name === 'mux')!;
const PYCG = readPins().PYCG_COMMIT;
let n = 0; const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
try {
  fs.mkdirSync(at('bin')); fs.writeFileSync(at('meminfo'), 'MemAvailable:   99999999 kB\n'); fs.writeFileSync(at('machine'), 'm\n');
  // Containers are files in $FAKE: <name>.json holds the arguments and the state. One does its work when it is started, by its command.
  // $FAKE/how.json: work ("index mux codegraph") -> how that container behaves, once unless `always`.
  fs.writeFileSync(at('bin/docker'), `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');const F=process.env.FAKE,a=process.argv.slice(2),f=n=>path.join(F,n+'.json'),read=x=>JSON.parse(fs.readFileSync(x,'utf8')),say=x=>{console.log(x);process.exit(0)};
const no=m=>{console.error(m);process.exit(1)};fs.appendFileSync(path.join(F,'calls'),JSON.stringify(a)+'\\n');
const put=(p,t)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,typeof t==='string'?t:JSON.stringify(t));};
const flag=k=>a[a.indexOf(k)+1],SPEC=${JSON.stringify(SPEC_VERSION)},corpus=${JSON.stringify(corpus)},row=${JSON.stringify({ name: row.name, sha: row.sha })},PYCG=${JSON.stringify(PYCG)};
if(a[0]==='image')say(a[2]==='img'?'sha256:'+'a'.repeat(64):no('No such image'));
if(a[0]==='run'){if(a.includes('sha256sum'))say((process.env.OTHER_CODE?'0'.repeat(64):createHash('sha256').update(fs.readFileSync(${JSON.stringify(HOST)})).digest('hex'))+'  x');fs.writeFileSync(path.join(F,'finish'),JSON.stringify(a));process.exit(Number(process.env.FINISH??0));}
if(a[0]==='ps')say(fs.readdirSync(F).filter(x=>x.startsWith('graph-assay-')).map(x=>x.slice(0,-5)+' '+read(path.join(F,x)).label).join('\\n'));
if(a[0]==='create'){const name=flag('--name');if(fs.existsSync(f(name)))no('name in use');put(f(name),{label:flag('--label').split('=')[1],args:a,state:{Status:'created',Running:false,OOMKilled:false,ExitCode:0,StartedAt:new Date().toISOString(),FinishedAt:new Date().toISOString()}});process.exit(0);}
const name=a.find(x=>x.startsWith('graph-assay-')),c=name&&fs.existsSync(f(name))?read(f(name)):null;if(!c)no('No such container');const save=()=>fs.writeFileSync(f(name),JSON.stringify(c));
if(a[0]==='logs')say('the last words');if(a[0]==='rm'){fs.rmSync(f(name));process.exit(0);}
if(a[0]==='kill'){c.state={...c.state,Status:'exited',Running:false,ExitCode:137};save();process.exit(0);}
if(a[0]==='inspect'){if(c.after&&--c.after<=0){c.after=0;c.state.Status='exited';c.state.Running=false;}save();const t=a[a.length-1];say(t.includes('.State.Running')?String(c.state.Running):'cid '+JSON.stringify(c.state));}
if(a[0]!=='start')no('unknown '+a[0]);
const cmd=c.args.slice(c.args.indexOf('host')+1),env=Object.fromEntries(c.args.flatMap((x,i)=>x==='-e'?[[c.args[i+1].split('=')[0],c.args[i+1].slice(c.args[i+1].indexOf('=')+1)]]:[])),mounts=Object.fromEntries(c.args.flatMap((x,i)=>x==='-v'?[c.args[i+1].split(':').slice(0,2).reverse()]:[])),O=mounts['/results'];
const opt=k=>cmd[cmd.indexOf(k)+1],st=cmd.includes('--stage')?opt('--stage'):env.ORACLE_STEP,s=st==='index'?env.CGQA_SUBJECT:cmd.includes('--subjects')?opt('--subjects'):'',repo=st==='index'||st==='score'?row.name:cmd.includes('--repo')?opt('--repo'):'';
const key=[st,repo,s].filter(Boolean).join(' ');const H=read(path.join(F,'how.json')),how=H[key]??'ok';if(how!=='ok'&&!String(how).startsWith('always'))fs.writeFileSync(path.join(F,'how.json'),JSON.stringify({...H,[key]:'ok'}));if(how==='made'){process.kill(process.ppid,'SIGKILL');process.exit(0);}fs.appendFileSync(path.join(F,'order'),key+'\\n');
c.state={...c.state,Status:'exited',ExitCode:0};const TAG={codegraph:'cg','code-graph-rag':'cgr'};
const m=x=>put(path.join(O,'manifest.json'),{stage:st,status:'complete',spec:SPEC,corpus,files:{},...x});const empty=n=>({schema:'graph-assay/snapshot@1',subject:{name:n},capabilities:{siteLines:true,siteColumns:false,unresolved:true,provenance:true},files:[],nodes:[],edges:[],unresolved:[]});
if(st==='fetch'){const p=repo==='pycg';m({fetched:{name:repo,sha:p?PYCG:row.sha},...(p?{}:{masked:{mux:[]}}),...(how==='needed'?{goModuleDownloadFailures:[{repo,module:'.',needed:true}]}:{})});if(p)put(path.join(O,'pycg/a.py'),'1');else{put(path.join(O,'repos/mux/a.go'),'package a');fs.mkdirSync(path.join(O,'modules/reference'),{recursive:true});put(path.join(O,'modules/cgr/m'),'1');}}
if(st==='reference'){const bad=how==='always bad';m({versions:{tools:'t'},masked:{mux:[]},referenceTimeoutMs:Number(env.ORACLE_REFERENCE_TIMEOUT_S)*1000});put(path.join(O,'reference.json'),{rows:[{...row,outcome:bad?'failed':'passed',...(bad?{reason:'x'}:{})}]});fs.mkdirSync(path.join(O,'scip'),{recursive:true});if(!bad)put(path.join(O,'scip',row.name+'-'+row.sha.slice(0,12)+'-go.scip'),'index');}
if(st==='versions')m({versions:{tools:'t',[TAG[s]==='cg'?'codegraph':TAG[s]]:'1'}});
if(st==='fixtures'){m({});for(const [d,k] of [['t1','replay'],['t1','pycg'],['t3','meta']])put(path.join(O,d,k+'-'+TAG[s]+'.json'),{});}
if(st==='index'){const w=path.join(O,'work','w-mux'+(s==='codegraph'?'':'-'+s));if(how==='elsewhere'){fs.mkdirSync(path.join(O,'else'));put(path.join(O,'else/snapshot.json'),empty(s));put(path.join(O,'else/indexed-commit'),row.sha);fs.rmSync(path.dirname(w),{recursive:true});fs.mkdirSync(path.dirname(w));fs.symlinkSync(path.join(O,'else'),w);}else{put(path.join(w,'snapshot.json'),empty(s));put(path.join(w,'indexed-commit'),row.sha+'\\n');put(path.join(w,'init.log'),'log');}
 if(how==='fills'||how==='fills on'){put(path.join(O,'big'),'');fs.truncateSync(path.join(O,'big'),0);fs.writeFileSync(path.join(O,'big'),Buffer.alloc(3e6,1));}
 if(how==='locks'){fs.mkdirSync(path.join(O,'locked/in'),{recursive:true});fs.chmodSync(path.join(O,'locked'),0);}}
if(st==='score'){const E=process.env.EMPTY;fs.writeFileSync(path.join(F,'given'),JSON.stringify(Object.fromEntries(fs.readdirSync(path.join(O,'work')).map(d=>[d,Object.fromEntries(fs.readdirSync(path.join(O,'work',d)).map(x=>[x,fs.readFileSync(path.join(O,'work',d,x),'utf8')]))]))));
 for(const t of cmd.slice(cmd.indexOf('go')+1)){const w=path.join(O,'work','w-mux'+(t==='codegraph'?'':'-'+t)),r=fs.existsSync(path.join(w,'subject-failed'))?{subjectFailed:fs.readFileSync(path.join(w,'subject-failed'),'utf8').trim()}:{};for(const x of ['out.json','out-missing.json'])put(path.join(w,x),{spec:SPEC,graphSha256:JSON.parse(E)[t],...r});put(path.join(w,'masked.txt'),'');}}
if(how==='leaves none')fs.rmSync(path.join(O,'t1'),{recursive:true});if(how==='links'){fs.renameSync(path.join(O,'t1'),path.join(O,'t2'));fs.symlinkSync('t2',path.join(O,'t1'));}if(/^\\d+$/.test(how))c.state.ExitCode=Number(how);if(how==='memory'){c.state.ExitCode=1;c.state.OOMKilled=true;}if(how==='slow'||how==='hangs'||how==='fills on'||how==='interrupted'){c.state.Status='running';c.state.Running=true;c.after=how==='slow'?3:how==='interrupted'?4:0;}if(how==='hangs')c.state.StartedAt='2020-01-01T00:00:00Z';save();if(how==='interrupted')process.kill(process.ppid,'SIGKILL');
`, { mode: 0o755 });
  const { emptyGraph } = await import('./finish.ts'); const { graphSha256 } = await import('../oracle/graph-digest.ts');
  const subjects = ['codegraph', 'code-graph-rag']; const EMPTY = JSON.stringify(Object.fromEntries(subjects.map((s) => [s, graphSha256(emptyGraph(s))])));
  let id = 0; interface Run { dir: string; fake: string; env: Record<string, string> }
  const fresh = (how: Record<string, string> = {}): Run => { const k = `r${++id}`; const fake = at(`${k}-fake`); fs.mkdirSync(fake); fs.writeFileSync(path.join(fake, 'how.json'), JSON.stringify(how)); fs.writeFileSync(path.join(fake, 'calls'), ''); fs.writeFileSync(path.join(fake, 'order'), '');
    return { dir: at(k), fake, env: { ...(process.env as any), PATH: `${at('bin')}:${process.env.PATH}`, FAKE: fake, EMPTY, NODE_NO_WARNINGS: '1', CGQA_HOST_POLL_MS: '20', CGQA_MEMINFO: at('meminfo'), CGQA_MACHINE_ID: at('machine'), ORACLE_REFERENCE_TIMEOUT_S: '' } }; };
  const host = (r: Run, args: string[], env = {}) => spawnSync('node', [HOST, '--dir', r.dir, ...args], { encoding: 'utf8', env: { ...r.env, ...env } });
  const FIRST = ['--image', 'img', '--repo', 'mux', '--subjects', subjects.join(',')];
  const good = (x: ReturnType<typeof host>) => { assert.equal(x.status, 0, x.stdout + x.stderr); return x; };
  const stops = (x: ReturnType<typeof host>, says: RegExp, status = 1) => { assert.equal(x.status, status, x.stdout + x.stderr); assert.match(x.stderr, says); };
  const order = (r: Run) => fs.readFileSync(path.join(r.fake, 'order'), 'utf8').trim().split('\n').filter(Boolean); const left = (r: Run) => fs.readdirSync(r.fake).filter((f) => f.startsWith('graph-assay-'));
  const part = (r: Run, d: string) => read(path.join(r.dir, 'parts', d, 'part.json')); const calls = (r: Run) => fs.readFileSync(path.join(r.fake, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  /** The parts are a run that tools/finish.ts takes. */
  const accepted = (r: Run) => { const run = read(path.join(r.dir, 'run.json')); return finishRun(r.dir, { spec: SPEC_VERSION, corpus, split: 'dev', publish: false, subjects, rows: [row], pycg: PYCG, referenceTimeoutMs: run.run.limits.referenceSeconds * 1000, files: {} }); };
  const ORDER = ['fetch mux', 'fetch pycg', 'reference mux', 'versions codegraph', 'versions code-graph-rag', 'index mux codegraph', 'index mux code-graph-rag', 'fixtures codegraph', 'fixtures code-graph-rag', 'score mux'];

  check('a whole run: every step in a container of its own, the references before any tool, and parts that the finish takes', () => {
    const r = fresh({ 'index mux codegraph': 'slow' }); good(host(r, FIRST)); assert.deepEqual(order(r), ORDER); assert.deepEqual(left(r), []); assert.equal(accepted(r).measured.length, 1); assert(!fs.existsSync(path.join(r.dir, 'now')));
    const made = calls(r).filter((c) => c[0] === 'create'); assert.equal(made.length, ORDER.length);
    // the first process, as it is started: no exit above 127 comes out of it, and every other one does
    const line = made[0][made[0].indexOf('-c') + 1]; for (const [cmd, status] of [['exit 3', 3], ['exit 127', 127], ['kill -9 $$', 1], ['exit 200', 1], [':', 0]] as const) assert.equal(spawnSync('bash', ['-c', line, 'host', 'sh', '-c', cmd]).status, status, cmd);
    for (const [i, c] of made.entries()) {
      assert.equal(c.includes('ORACLE_SCORE_SECONDS=1200') && c.includes('ORACLE_SCORE_HEAP=4096'), ORDER[i] === 'score mux');
      const all = c.join(' '); const has = (...x: string[]) => assert(all.includes(x.join(' ')), `${ORDER[i]}: ${x.join(' ')}`);
      has('--read-only'); has('--cap-drop', 'ALL'); has('--security-opt', 'no-new-privileges'); has('--memory', '6g'); has('--memory-swap', '6g'); has('--cpus', '3'); has('--pids-limit', '2048'); has('--user', `${process.getuid!()}:${process.getgid!()}`);
      has('--network', ORDER[i].startsWith('fetch') ? 'bridge' : 'none'); has(`sha256:${'a'.repeat(64)}`); assert(!/docker\.sock|--privileged|--init|--cap-add/.test(all));
      // two directories of its own can be written, and nothing else
      const v = c.flatMap((x, j) => (x === '-v' ? [c[j + 1]] : [])); assert.deepEqual(v.filter((x) => !x.endsWith(':ro')).map((x) => x.split(':')[1]), ['/results', '/tmp'], ORDER[i]);
      const ro = v.filter((x) => x.endsWith(':ro')).map((x) => x.split(':').slice(0, 2).map((p) => p.replace(`${r.dir}/`, '')));
      const src = ['fetched/mux/repos/mux', '/results/repos/mux'];
      assert.deepEqual(ro, { fetch: [], reference: [['fetched/mux', '/fetched']], versions: [], fixtures: [['fetched/pycg', '/fetched']], score: [src], index: ORDER[i].endsWith('rag') ? [src, ['fetched/mux/modules/cgr', '/opt/subjects/cgr/gomod']] : [src] }[ORDER[i].split(' ')[0]], ORDER[i]);
    }
    const f = read(path.join(r.fake, 'finish')).join(' '); assert.match(f, /--network none .*:\/run-parts\/parts:ro .*:\/run-parts\/fetched:ro .*--parts \/run-parts --corpus v1 --split dev --subjects codegraph,code-graph-rag --repo mux --out \/results$/);
  });
  check('what a tool did decides its own result only: an error, memory, time, disk, a link and a locked directory', () => {
    for (const [how, reason] of [['1', 'exit 1'], ['memory', 'out of memory'], ['hangs', 'out of time'], ['elsewhere', 'did not finish its index step']]) {
      const r = fresh({ 'index mux codegraph': how }); good(host(r, FIRST)); const p = part(r, 'index--mux--codegraph--1'); assert.deepEqual([p.outcome, p.reason], ['miss', reason]); assert.deepEqual(order(r), ORDER); assert.equal(accepted(r).measured.length, 1);
      const given = read(path.join(r.fake, 'given')); assert.deepEqual(given['w-mux'], { 'snapshot.json': '{}', 'indexed-commit': `${row.sha}\n`, 'subject-failed': `${reason}\n` }); assert.deepEqual(Object.keys(given['w-mux-code-graph-rag']).sort(), ['indexed-commit', 'snapshot.json']);
    }
    const r = fresh({ 'index mux codegraph': 'locks' }); good(host(r, FIRST)); assert.equal(part(r, 'index--mux--codegraph--1').outcome, 'done');
  });
  check('a disk limit is a miss too: the tool is stopped, or had ended between two looks', () => { for (const how of ['fills on', 'fills']) {
    const r = fresh({ 'versions codegraph': '125', 'index mux codegraph': how }); stops(host(r, FIRST), /versions/); const f = path.join(r.dir, 'run.json'); const run = read(f); run.run.limits.diskGB = 0.002;
    fs.writeFileSync(f, JSON.stringify(run)); for (const d of fs.readdirSync(path.join(r.dir, 'parts'))) { const p = path.join(r.dir, 'parts', d, 'part.json'); fs.writeFileSync(p, JSON.stringify({ ...read(p), run: run.run })); }
    good(host(r, [])); assert.equal(part(r, 'index--mux--codegraph--1').reason, 'wrote more than its limit'); assert.equal(accepted(r).measured.length, 1);
  } });
  check('a container that nothing explains stops the run; the next start goes on from there, and every attempt is kept', () => {
    const r = fresh({ 'index mux code-graph-rag': '137' }); stops(host(r, FIRST), /index mux code-graph-rag: the container was ended from outside \(exit 137\)\nthe last words/); assert.deepEqual(left(r), []); assert.equal(order(r).length, 7);
    good(host(r, [])); assert.deepEqual(order(r), [...ORDER.slice(0, 7), ...ORDER.slice(6)]); assert.deepEqual([1, 2].map((k) => part(r, `index--mux--code-graph-rag--${k}`).outcome), ['stopped', 'done']); assert.equal(accepted(r).parts.length, 11);
    // a fetch that stopped leaves nothing for the next one to find
    const f = fresh({ 'fetch mux': '1' }); stops(host(f, FIRST), /fetch: exit 1/); assert(!fs.existsSync(path.join(f.dir, 'fetched/mux'))); good(host(f, [])); assert.equal(accepted(f).measured.length, 1);
    // one that ended well without a file it owes, or with a link on the way to it, is an attempt that gave nothing
    for (const [how, say] of [['leaves none', /fixtures codegraph: ENOENT/], ['links', /fixtures codegraph: t1\/replay-cg\.json: a link in its path/]] as const) {
      const x = fresh({ 'fixtures codegraph': how }); stops(host(x, FIRST), say); assert.deepEqual(left(x), []); good(host(x, [])); assert.deepEqual([1, 2].map((k) => part(x, `fixtures--codegraph--${k}`).outcome), ['stopped', 'done']); assert.equal(accepted(x).parts.length, 11);
    }
  });
  check('what an interrupted host left half done is cleared away: a part not yet named, the container of one that is, and a finish', () => {
    const r = fresh({ 'fixtures codegraph': '137' }); stops(host(r, FIRST), /exit 137/); fs.mkdirSync(path.join(r.dir, 'parts/half.tmp')); const run = read(path.join(r.dir, 'run.json')).run.id;
    const name = `graph-assay-${run}-${sha('index mux codegraph').slice(0, 12)}-1`; fs.writeFileSync(path.join(r.fake, `${name}.json`), JSON.stringify({ label: run, state: {} })); fs.writeFileSync(path.join(r.dir, 'now.json'), JSON.stringify({ name }));
    fs.writeFileSync(path.join(r.fake, `graph-assay-${run}-finish-abc.json`), JSON.stringify({ label: run, state: {} }));
    good(host(r, [])); assert.deepEqual(left(r), []); assert.equal(accepted(r).parts.length, 11);
  });
  check('a host that was interrupted: its container is taken up again, not started twice', () => {
    // while it runs, and after it was made but before it was started
    for (const how of ['interrupted', 'made']) {
      const r = fresh({ 'index mux codegraph': how }); const x = host(r, FIRST); assert.equal(x.signal, 'SIGKILL'); assert.equal(left(r).length, 1);
      good(host(r, [])); assert.deepEqual(order(r), ORDER); assert.deepEqual(left(r), []); assert.deepEqual([part(r, 'index--mux--codegraph--1').outcome, accepted(r).parts.length], ['done', 10]);
    }
  });
  check('no tool starts when the reference failed on every row, or when code-graph-rag cannot have its Go modules', () => {
    const r = fresh({ 'reference mux': 'always bad' }); stops(host(r, FIRST), /the reference failed on every repository/); assert.deepEqual(order(r), ORDER.slice(0, 3));
    const g = fresh({ 'fetch mux': 'needed' }); stops(host(g, FIRST), /needs Go modules that nobody can have \(\.\), so no tool was started/); assert.deepEqual(order(g), ORDER.slice(0, 3));
  });
  check('one run has one image, machine, script and corpus, and is alone on its machine', () => {
    const r = fresh(); stops(host(r, FIRST, { OTHER_CODE: '1' }), /the image does not hold this tools\/repro-host\.ts/); assert(!fs.existsSync(path.join(r.dir, 'parts')));
    good(host(r, FIRST)); fs.writeFileSync(at('machine2'), 'other\n'); stops(host(r, [], { CGQA_MACHINE_ID: at('machine2') }), /another machine/); stops(host(r, FIRST), /give --dir alone/, 2);
    const f = path.join(r.dir, 'run.json'); const was = read(f);
    for (const [say, v] of [[/another host script/, { ...was, run: { ...was.run, hostScript: '1'.repeat(64) } }], [/another corpus/, { ...was, corpus: { ...was.corpus, sha256: '1'.repeat(64) } }], [/another SPEC/, { ...was, run: { ...was.run, spec: '1.0' } }]] as [RegExp, any][]) { fs.writeFileSync(f, JSON.stringify(v)); stops(host(r, []), say); }
    const o = fresh(); fs.writeFileSync(path.join(o.fake, 'graph-assay-x.json'), JSON.stringify({ label: 'other' })); stops(host(o, FIRST), /a container of another run is on this machine/);
  });
  check('too little memory, a failed finish and bad options say so', () => {
    const r = fresh(); fs.writeFileSync(at('low'), 'MemAvailable:   1000 kB\n'); stops(host(r, FIRST, { CGQA_MEMINFO: at('low') }), /less than 6 GB of memory available/); stops(host(r, [], { FINISH: '1' }), /the finish ended with 1/); good(host(r, [])); assert.deepEqual(order(r), ORDER);
    const b = fresh({ 'fetch mux': '137' }); stops(host(b, FIRST), /exit 137/); const f = path.join(b.dir, 'run.json'); const v = read(f); v.run.limits.diskGB = 1e6; fs.writeFileSync(f, JSON.stringify(v)); stops(host(b, []), /less than 1000002 GB free/);
    for (const [args, say] of [[['--repo', 'mux'], /--image IMAGE is required/], [[...FIRST, '--split', 'heldout'], /dev runs only so far/], [['--image', 'img', '--repo', 'nope'], /unknown dev repo: nope/], [['--image', 'img', '--subjects', 'codegraph'], /must include code-graph-rag/], [[...FIRST, '--corpus', 'v3'], /unknown v3/], [[...FIRST, '--cpus', 'x'], /--cpus takes a number/]] as [string[], RegExp][]) stops(host(fresh(), args), say, 2);
    const d = fresh(); fs.mkdirSync(d.dir); fs.writeFileSync(path.join(d.dir, 'x'), ''); stops(host(d, FIRST), /is not empty, and holds no run/, 2);
  });
  console.log(`${n} checks passed`);
} finally { spawnSync('chmod', ['-R', 'u+rwX', tmp]); fs.rmSync(tmp, { recursive: true, force: true }); }
