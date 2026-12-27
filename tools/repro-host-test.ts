#!/usr/bin/env node
// Hermetic check of tools/repro-host.ts (#388) with a stand-in `docker`: what each container is given, how a run stops and goes on, and
// that what it leaves is what tools/finish.ts accepts. What the containers keep apart for real is tried by hand in the image (TECHNICAL.md).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CORPUS, readRepos } from '../differential/builds.ts';
import { readPins } from '../lib/pins.ts';
import { remove } from '../lib/sandbox.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import { finishRun, scoreNames } from './finish.ts';
import { LANG } from './reference.ts';

const qa = path.join(import.meta.dirname, '..'); const HOST = path.join(qa, 'tools/repro-host.ts');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-host-'))); const at = (...p: string[]) => path.join(tmp, ...p);
const sha = (d: Buffer | string) => createHash('sha256').update(d).digest('hex'); const read = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));
const corpus = { file: path.relative(qa, CORPUS), sha256: sha(fs.readFileSync(CORPUS)) }; const rows = readRepos(CORPUS, 'dev'); const row = rows.find((r: any) => r.name === 'mux')!;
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
const flag=k=>a[a.indexOf(k)+1],SPEC=${JSON.stringify(SPEC_VERSION)},corpus=${JSON.stringify(corpus)},ROWS=${JSON.stringify(rows.map((r: any) => ({ name: r.name, sha: r.sha, language: r.language })))},LANGS=${JSON.stringify(LANG)},PYCG=${JSON.stringify(PYCG)};
if(a[0]==='image')say(a[2]==='img'?'sha256:'+'a'.repeat(64):no('No such image'));
if(a[0]==='run'){if(a.includes('sha256sum')){if(process.env.GONE){console.error('docker: Error response from daemon: No such image: x\\n\\nRun docker run --help for more information');process.exit(125);}say(a.filter(x=>x.startsWith('/opt/graph-assay/')).map(x=>(x.endsWith(process.env.OTHER_CODE??'?')?'0'.repeat(64):createHash('sha256').update(fs.readFileSync(x.replace('/opt/graph-assay',process.env.QA??${JSON.stringify(qa)}))).digest('hex'))+'  '+x).join('\\n'));}fs.writeFileSync(path.join(F,'finish'),JSON.stringify(a));const o=a.find(x=>x.endsWith(':/results')).split(':')[0];if(fs.readdirSync(o).length)no('out/ is not empty');put(path.join(o,'manifest.json'),{status:process.env.STATUS??'complete'});process.exit(Number(process.env.FINISH??0));}
if(a[0]==='ps')say(fs.readdirSync(F).filter(x=>x.startsWith('graph-assay-')).map(x=>x.slice(0,-5)+' '+read(path.join(F,x)).label).join('\\n'));
if(a[0]==='create'){const name=flag('--name');if(fs.existsSync(f(name)))no('name in use');put(f(name),{label:flag('--label').split('=')[1],args:a,state:{Status:'created',Running:false,OOMKilled:false,ExitCode:0,StartedAt:new Date().toISOString(),FinishedAt:new Date().toISOString()}});process.exit(0);}
const name=a.find(x=>x.startsWith('graph-assay-')),c=name&&fs.existsSync(f(name))?read(f(name)):null;if(!c)no('No such container');const save=()=>fs.writeFileSync(f(name),JSON.stringify(c));
if(a[0]==='logs')say('the last words');const once=x=>{const p=path.join(F,x);if(!fs.existsSync(p))return false;fs.rmSync(p);return true;};if(a[0]==='rm'){fs.rmSync(f(name));if(once('rm-kills')){process.kill(process.ppid,'SIGKILL');fs.rmSync(path.dirname(c.args[c.args.indexOf('-v')+1].split(':')[0]),{recursive:true});}process.exit(0);}
if(a[0]==='unpause'&&once('unpause-fails'))no('Cannot connect to the Docker daemon');if(a[0]==='pause'||a[0]==='unpause'){const L=path.join(c.args[c.args.indexOf('-v')+1].split(':')[0],'locked');if(fs.existsSync(L))fs.appendFileSync(path.join(F,'modes'),a[0]+' '+(fs.statSync(L).mode&0o700).toString(8)+'\\n');const [from,to]=a[0]==='pause'?['running','paused']:['paused','running'];if(c.state.Status!==from)no('Container is not '+from);c.state.Status=to;save();process.exit(0);}if(a[0]==='kill'&&once('kill-fails'))no('Cannot connect to the Docker daemon');if(a[0]==='inspect'&&once('down'))no('dial unix /var/run/docker.sock: connect: no such file or directory');
if(a[0]==='kill'){c.state={...c.state,Status:'exited',Running:false,ExitCode:137};save();process.exit(0);}
if(a[0]==='inspect'){if(c.state.Status!=='paused'&&c.after&&--c.after<=0){c.after=0;c.state.Status='exited';c.state.Running=false;}save();const t=a[a.length-1];say(t.includes('.State.Running')?String(c.state.Running):'cid '+JSON.stringify(c.state));}
if(a[0]!=='start')no('unknown '+a[0]);
const cmd=c.args.slice(c.args.indexOf('host')+1),env=Object.fromEntries(c.args.flatMap((x,i)=>x==='-e'?[[c.args[i+1].split('=')[0],c.args[i+1].slice(c.args[i+1].indexOf('=')+1)]]:[])),mounts=Object.fromEntries(c.args.flatMap((x,i)=>x==='-v'?[c.args[i+1].split(':').slice(0,2).reverse()]:[])),O=mounts['/results'];
const opt=k=>cmd[cmd.indexOf(k)+1],st=cmd.includes('--stage')?opt('--stage'):env.ORACLE_STEP,s=st==='index'?env.CGQA_SUBJECT:cmd.includes('--subjects')?opt('--subjects'):'',repo=st==='index'?cmd[2]:st==='score'?cmd[4]:cmd.includes('--repo')?opt('--repo'):'';
const row=ROWS.find(r=>r.name===repo),lang=row&&LANGS[row.language],given=st==='index'?cmd[4]:st==='score'?cmd[6]:lang;if(given!==lang)no('not the language of '+repo);
const key=[st,repo,s].filter(Boolean).join(' ');const H=read(path.join(F,'how.json')),how=H[key]??'ok';if(how!=='ok'&&!String(how).startsWith('always'))fs.writeFileSync(path.join(F,'how.json'),JSON.stringify({...H,[key]:'ok'}));if(how==='made'){process.kill(process.ppid,'SIGKILL');process.exit(0);}fs.appendFileSync(path.join(F,'order'),key+'\\n');
c.state={...c.state,Status:'exited',ExitCode:0};const TAG={codegraph:'cg','code-graph-rag':'cgr'};
const m=x=>put(path.join(O,'manifest.json'),{stage:st,status:'complete',spec:SPEC,corpus,files:{},...x});const empty=n=>({schema:'graph-assay/snapshot@1',subject:{name:n},capabilities:{siteLines:true,siteColumns:false,unresolved:true,provenance:true},files:[],nodes:[],edges:[],unresolved:[]});
if(st==='fetch'){const p=repo==='pycg';m({fetched:{name:repo,sha:p?PYCG:row.sha},...(p?{}:{masked:{[repo]:[]}}),...(how==='needed'||how==='not needed'?{goModuleDownloadFailures:[{repo,module:'.',needed:how==='needed'}]}:{})});if(p)put(path.join(O,'pycg/a.py'),'1');else{put(path.join(O,'repos',repo,'a.txt'),'a');fs.mkdirSync(path.join(O,'modules/reference'),{recursive:true});if(lang==='go')put(path.join(O,'modules/cgr/m'),'1');if(${JSON.stringify(rows.filter((r: any) => r.setup === 'npm').map((r: any) => r.name))}.includes(repo))fs.mkdirSync(path.join(O,'repos',repo,'node_modules'));}}
if(st==='reference'){const bad=how==='always bad';m({versions:{tools:'t'},masked:{[repo]:[]},referenceTimeoutMs:Number(env.ORACLE_REFERENCE_TIMEOUT_S)*1000});put(path.join(O,'reference.json'),{rows:[{...row,outcome:bad?'failed':'passed',...(bad?{reason:'x'}:{})}]});fs.mkdirSync(path.join(O,'scip'),{recursive:true});if(!bad)put(path.join(O,'scip',row.name+'-'+row.sha.slice(0,12)+'-'+lang+'.scip'),'index '+repo);}
if(st==='versions')m({versions:{tools:'t',[TAG[s]==='cg'?'codegraph':TAG[s]]:'1'}});
if(st==='fixtures'){m({});for(const [d,k] of [['t1','replay'],['t1','pycg'],['t3','meta']])put(path.join(O,d,k+'-'+TAG[s]+'.json'),{});}
if(st==='index'){const w=path.join(O,'work','w-'+repo+(s==='codegraph'?'':'-'+s));if(how==='elsewhere'){fs.mkdirSync(path.join(O,'else'));put(path.join(O,'else/snapshot.json'),empty(s));put(path.join(O,'else/indexed-commit'),row.sha);fs.rmSync(path.dirname(w),{recursive:true});fs.mkdirSync(path.dirname(w));fs.symlinkSync(path.join(O,'else'),w);}else{put(path.join(w,'snapshot.json'),empty(s));put(path.join(w,'indexed-commit'),row.sha+'\\n');put(path.join(w,'init.log'),'log');}
 if(how==='fills'||how==='always fills'||how==='fills on'){put(path.join(O,'big'),'');fs.truncateSync(path.join(O,'big'),0);fs.writeFileSync(path.join(O,'big'),Buffer.alloc(3e6,1));}
 if(how==='half')fs.writeFileSync(path.join(O,'big'),Buffer.alloc(13e5,1));if(how==='fills locked'){fs.mkdirSync(path.join(O,'locked'));fs.writeFileSync(path.join(O,'locked/big'),Buffer.alloc(3e6,1));fs.chmodSync(path.join(O,'locked'),0);}
 if(how==='borrows'){fs.renameSync(path.dirname(w),path.join(O,'work2'));fs.symlinkSync('work2',path.dirname(w));for(const n of ['nothing-here','none'])fs.symlinkSync('../../parts/index--mux--codegraph--1/files',path.join(mounts['/tmp'],n));}
 if(how==='a file'){fs.rmSync(w,{recursive:true});fs.writeFileSync(w,'x');}if(how==='wrong commit')put(path.join(w,'indexed-commit'),'wrong\\n');if(how==='spaced commit')put(path.join(w,'indexed-commit'),row.sha+' \\n');
 if(how==='deep'){process.chdir(O);try{for(let i=0;i<5000;i++){fs.mkdirSync('d');process.chdir('d');}}catch(e){if(e.code!=='ENAMETOOLONG')throw e;}process.chdir('/');}
 if(how.startsWith('locks')){fs.mkdirSync(path.join(O,'locked/in'),{recursive:true});fs.chmodSync(path.join(O,'locked'),0);}}
if(st==='score'){const E=process.env.EMPTY;if(!fs.readFileSync(path.join(O,'scip',row.name+'-'+row.sha.slice(0,12)+'-'+lang+'.scip'),'utf8').endsWith(repo))no('not its index');fs.writeFileSync(path.join(F,'given'),JSON.stringify(Object.fromEntries(fs.readdirSync(path.join(O,'work')).map(d=>[d,Object.fromEntries(fs.readdirSync(path.join(O,'work',d)).map(x=>[x,fs.readFileSync(path.join(O,'work',d,x),'utf8')]))]))));
 for(const t of cmd.slice(7)){const w=path.join(O,'work','w-'+repo+(t==='codegraph'?'':'-'+t)),r=fs.existsSync(path.join(w,'subject-failed'))?{subjectFailed:fs.readFileSync(path.join(w,'subject-failed'),'utf8').trim()}:{};for(const x of ['out.json','out-missing.json'])put(path.join(w,x),{spec:SPEC,graphSha256:JSON.parse(E)[t],...r});put(path.join(w,'masked.txt'),'');if(how==='logs')put(path.join(w,'missing-failed.txt'),'why');}}
if(how==='fills'&&st==='fetch')fs.writeFileSync(path.join(O,'big'),Buffer.alloc(3e6,1));if(how==='odd name')put(path.join(O,'scip',row.name+'-'+row.sha.slice(0,12)+'-a b.scip'),'x');if(how==='down'){fs.writeFileSync(path.join(F,'down'),'');c.after=2;c.state.Status='running';c.state.Running=true;}if(how==='hangs hard')fs.writeFileSync(path.join(F,'kill-fails'),'');
if(how==='leaves none')fs.rmSync(path.join(O,'t1'),{recursive:true});if(how==='links'){fs.renameSync(path.join(O,'t1'),path.join(O,'t2'));fs.symlinkSync('t2',path.join(O,'t1'));}if(/^\\d+$/.test(how))c.state.ExitCode=Number(how);if(how==='memory'){c.state.ExitCode=1;c.state.OOMKilled=true;}if(how==='killed after memory'){c.state.ExitCode=137;c.state.OOMKilled=true;}if(how==='slow'||how==='locks slow'||how.startsWith('hangs')||how==='fills on'||how==='interrupted'){c.state.Status='running';c.state.Running=true;c.after=how.endsWith('slow')?3:how==='interrupted'?4:how==='fills on'&&once('ends')?3:0;}if(how.startsWith('hangs')||how==='late'||how==='power cut')c.state.StartedAt='2020-01-01T00:00:00Z';if(how==='power cut')c.state.ExitCode=255;if(how==='left paused'){c.state.Status='paused';c.state.Running=true;c.after=2;}save();if(how==='interrupted')process.kill(process.ppid,'SIGKILL');
`, { mode: 0o755 });
  const { emptyGraph } = await import('./finish.ts'); const { graphSha256 } = await import('../oracle/graph-digest.ts');
  const subjects = ['codegraph', 'code-graph-rag']; const EMPTY = JSON.stringify(Object.fromEntries(subjects.map((s) => [s, graphSha256(emptyGraph(s))])));
  let id = 0;
  interface Run { qa?: string; dir: string; fake: string; env: Record<string, string> }
  const fresh = (how: Record<string, string> = {}): Run => { const k = `r${++id}`; const fake = at(`${k}-fake`); fs.mkdirSync(fake); fs.writeFileSync(path.join(fake, 'how.json'), JSON.stringify(how)); fs.writeFileSync(path.join(fake, 'calls'), ''); fs.writeFileSync(path.join(fake, 'order'), '');
    return { dir: at(k), fake, env: { ...(process.env as any), PATH: `${at('bin')}:${process.env.PATH}`, FAKE: fake, EMPTY, NODE_NO_WARNINGS: '1', CGQA_HOST_POLL_MS: '20', CGQA_MEMINFO: at('meminfo'), CGQA_MACHINE_ID: at('machine'), ORACLE_REFERENCE_TIMEOUT_S: '' } }; };
  const host = (r: Run, args: string[], env = {}) => spawnSync('node', [r.qa ? path.join(r.qa, 'tools/repro-host.ts') : HOST, '--dir', r.dir, ...args], { encoding: 'utf8', env: { ...r.env, ...env } });
  const FIRST = ['--image', 'img', '--repo', 'mux', '--subjects', subjects.join(',')];
  const good = (x: ReturnType<typeof host>) => { assert.equal(x.status, 0, x.stdout + x.stderr); return x; };
  const stops = (x: ReturnType<typeof host>, says: RegExp, status = 1) => { assert.equal(x.status, status, x.stdout + x.stderr); assert.match(x.stderr, says); };
  const order = (r: Run) => fs.readFileSync(path.join(r.fake, 'order'), 'utf8').trim().split('\n').filter(Boolean); const left = (r: Run) => fs.readdirSync(r.fake).filter((f) => f.startsWith('graph-assay-'));
  const part = (r: Run, d: string) => read(path.join(r.dir, 'parts', d, 'part.json')); const calls = (r: Run) => fs.readFileSync(path.join(r.fake, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  /** The parts are a run that tools/finish.ts takes. */
  const accepted = (r: Run, its = [row]) => { const run = read(path.join(r.dir, 'run.json')); return finishRun(r.dir, { spec: SPEC_VERSION, corpus, split: 'dev', publish: false, subjects, rows: its, pycg: PYCG, referenceTimeoutMs: 600_000, files: {} }); };
  const ORDER = ['fetch mux', 'fetch pycg', 'reference mux', 'versions codegraph', 'versions code-graph-rag', 'index mux codegraph', 'index mux code-graph-rag', 'fixtures codegraph', 'fixtures code-graph-rag', 'score mux'];

  check('a whole run: every step in a container of its own, the references before any tool, and parts that the finish takes', () => {
    const r = fresh({ 'index mux codegraph': 'slow' }); good(host(r, FIRST)); assert.deepEqual(order(r), ORDER); assert.deepEqual(left(r), []); assert.equal(accepted(r).measured.length, 1); assert(!fs.existsSync(path.join(r.dir, 'now')));
    const made = calls(r).filter((c) => c[0] === 'create'); assert.equal(made.length, ORDER.length);
    // the first process, as it is started: no exit above 127 comes out of it, and every other one does
    const lines = made.map((c) => c[c.indexOf('-c') + 1]); const line = lines[0].replace('7200', '1');
    assert.deepEqual(lines.map((l) => Number(/timeout -k 30 (\d+) /.exec(l)![1])), [7200, 7200, 1800 + 3 * 600, 600, 600, 1800, 1800, 14400, 14400, 1800 + 2 * 4 * 1200]); for (const [cmd, status] of [['exit 3', 3], ['sleep 5', 124], ['exit 127', 127], ['kill -9 $$', 1], ['exit 200', 1], [':', 0]] as const) assert.equal(spawnSync('bash', ['-c', line, 'host', 'sh', '-c', cmd]).status, status, cmd);
    for (const [i, c] of made.entries()) {
      assert.equal(c.includes('ORACLE_SCORE_SECONDS=1200') && c.includes('ORACLE_SCORE_HEAP=4096'), ORDER[i] === 'score mux');
      const all = c.join(' '); const has = (...x: string[]) => assert(all.includes(x.join(' ')), `${ORDER[i]}: ${x.join(' ')}`);
      has('--read-only'); has('--cap-drop', 'ALL'); has('--security-opt', 'no-new-privileges'); has('--memory', '6g'); has('--memory-swap', '6g'); has('--cpus', '3'); has('--pids-limit', '2048'); has('--oom-score-adj', '1000'); has('--user', `${process.getuid!()}:${process.getgid!()}`);
      has('-e', 'ORACLE_REFERENCE_TIMEOUT_S=600'); has('--network', ORDER[i].startsWith('fetch') ? 'bridge' : 'none'); has(`sha256:${'a'.repeat(64)}`); assert(!/docker\.sock|--privileged|--init|--cap-add/.test(all));
      // two directories of its own can be written, and nothing else
      const v = c.flatMap((x, j) => (x === '-v' ? [c[j + 1]] : [])); assert.deepEqual(v.filter((x) => !x.endsWith(':ro')).map((x) => x.split(':')[1]), ['/results', '/tmp'], ORDER[i]);
      const ro = v.filter((x) => x.endsWith(':ro')).map((x) => x.split(':').slice(0, 2).map((p) => p.replace(`${r.dir}/`, '')));
      const src = ['fetched/mux/repos/mux', '/results/repos/mux'];
      assert.deepEqual(ro, { fetch: [], reference: [['fetched/mux', '/fetched']], versions: [], fixtures: [['fetched/pycg', '/fetched']], score: [src], index: ORDER[i].endsWith('rag') ? [src, ['fetched/mux/modules/cgr', '/opt/subjects/cgr/gomod']] : [src] }[ORDER[i].split(' ')[0]], ORDER[i]);
    }
    const f = read(path.join(r.fake, 'finish')).join(' '); assert.match(f, /-e ORACLE_REFERENCE_TIMEOUT_S=600 /); assert.match(f, /--network none .*:\/run-parts\/parts:ro .*:\/run-parts\/fetched:ro .*--parts \/run-parts --corpus v1 --split dev --subjects codegraph,code-graph-rag --repo mux --out \/results$/);
  });
  check('every row is indexed and scored in its own language, without its excluded paths, with the settings of an ordinary run', () => {
    const r = fresh({ 'score ky': 'logs' }); good(host(r, ['--image', 'img', '--subjects', subjects.join(',')])); assert.deepEqual(accepted(r, rows).measured.map((x: any) => x.name ?? x.repo), rows.map((x: any) => x.name)); for (const s of subjects) assert(scoreNames(s).log in part(r, 'score--ky--1').files);
    assert(!fs.existsSync(path.join(r.dir, 'fetched/ky/modules/cgr'))); assert(!read(path.join(r.fake, 'finish')).includes('--repo')); let files = 0;
    // no dev row has excluded paths, so this checkout has a corpus of its own: one short list, and one too long for a variable
    const mine = at('qa'); fs.mkdirSync(path.join(mine, 'corpus'), { recursive: true }); for (const f of fs.readdirSync(qa)) if (f !== 'corpus') fs.symlinkSync(path.join(qa, f), path.join(mine, f));
    const lists: Record<string, string> = { click: 'a,b/c', ky: Array.from({ length: 9000 }, (_, k) => `generated/${k}`).join(',') };
    fs.writeFileSync(path.join(mine, 'corpus/v1.txt'), fs.readFileSync(CORPUS, 'utf8').split('\n').map((l) => { const c = l.split(/\s+/); return lists[c[0]] ? [...c.slice(0, 8), lists[c[0]]].join(' ') : l; }).join('\n')); const listed = readRepos(path.join(mine, 'corpus/v1.txt'), 'dev'); assert.equal(listed.find((x: any) => x.name === 'ky').exclude.length, 9000);
    const long = fresh(); good(host({ ...long, qa: mine }, ['--image', 'img', '--subjects', subjects.join(',')], { QA: mine, NODE_OPTIONS: '--preserve-symlinks --preserve-symlinks-main' }));
    for (const [from, c] of [...calls(r).map((x) => [rows, x] as const), ...calls(long).map((x) => [listed, x] as const)].filter(([, x]) => x[0] === 'create' && x.some((y) => /^ORACLE_STEP=/.test(y)))) {
      const env = Object.fromEntries(c.flatMap((x, j) => (x === '-e' ? [[c[j + 1].slice(0, c[j + 1].indexOf('=')), c[j + 1].slice(c[j + 1].indexOf('=') + 1)]] : []))); const its = from.find((x: any) => c.includes(`/results/repos/${x.name}`))!; const what = `${its.name} ${env.ORACLE_STEP}`;
      assert.deepEqual([env.ORACLE_WORK, env.ORACLE_SCIP_CACHE, env.CODEGRAPH_KERNEL, env.ORACLE_SHOW], ['/results/work', '/results/scip', '0', '0'], what);
      const m = c.find((x) => x.endsWith(':/exclude.txt:ro')); if (env.ORACLE_EXCLUDE_FILE) files++; assert.equal(env.ORACLE_EXCLUDE_FILE, m && '/exclude.txt', what); assert.equal(m ? fs.readFileSync(m.split(':')[0], 'utf8') : env.ORACLE_EXCLUDE, its.exclude.join(','), what);
    }
    assert.equal(files, 3, 'two tools and the scoring of one row read the list from a file');
    // the scoring of a second tool does not hide that the first one's failed
    const c = calls(r).find((x) => x[0] === 'create' && x.includes('ORACLE_STEP=score'))!; const d = at('loop'); fs.mkdirSync(path.join(d, 'oracle'), { recursive: true }); fs.writeFileSync(path.join(d, 'oracle/run.sh'), 'echo "$CGQA_SUBJECT $*" >> log; [ $CGQA_SUBJECT != codegraph ] || exit 3\n');
    const x = spawnSync('bash', c.slice(c.indexOf('host') + 2), { cwd: d }); assert.equal(x.status, 3); assert.equal(fs.readFileSync(path.join(d, 'log'), 'utf8'), `codegraph ${c.slice(c.indexOf('score') + 1).slice(0, 3).join(' ')}\n`);
  });
  check('the reference has the time of an ordinary run, and its container the time for all its tries', () => {
    const r = fresh(); good(host(r, FIRST, { ORACLE_REFERENCE_TIMEOUT_S: '9000' })); const { limits } = read(path.join(r.dir, 'run.json')).run; assert.deepEqual([limits.referenceTrySeconds, limits.referenceSeconds, limits.scoreSeconds], [9000, 1800 + 3 * 9000, 1800 + 2 * 4 * 1200]);
    // later starts keep it
    good(host(r, [])); assert(read(path.join(r.fake, 'finish')).includes('ORACLE_REFERENCE_TIMEOUT_S=9000')); stops(host(fresh(), FIRST, { ORACLE_REFERENCE_TIMEOUT_S: 'x' }), /takes whole seconds; got x/, 2);
  });
  check('what a tool did decides its own result only: an error, memory, time, disk, a link and a locked directory', () => {
    for (const [how, reason] of [['1', 'exit 1'], ['memory', 'out of memory'], ['hangs', 'out of time'], ['hangs hard', 'out of time'], ['124', 'out of time'], ['elsewhere', 'did not finish its index step'], ['a file', 'did not finish its index step'], ['wrong commit', 'named another commit than the one it was given'], ['spaced commit', 'named another commit than the one it was given']]) {
      const r = fresh({ 'index mux codegraph': how }); good(host(r, FIRST)); const p = part(r, 'index--mux--codegraph--1'); assert.deepEqual([p.outcome, p.reason], ['miss', reason]); assert.deepEqual(order(r), ORDER); assert.equal(accepted(r).measured.length, 1);
      const given = read(path.join(r.fake, 'given')); assert.deepEqual(given['w-mux'], { 'snapshot.json': '{}', 'indexed-commit': `${row.sha}\n`, 'subject-failed': `${reason}\n` }); assert.deepEqual(Object.keys(given['w-mux-code-graph-rag']).sort(), ['indexed-commit', 'snapshot.json']);
    }
    for (const how of ['locks', 'deep']) { const r = fresh({ 'index mux codegraph': how }); good(host(r, FIRST)); assert.equal(part(r, 'index--mux--codegraph--1').outcome, 'done'); assert(!fs.existsSync(path.join(r.dir, 'now'))); }
    // links that lead from its own directories to another tool's graph
    const b = fresh({ 'index mux code-graph-rag': 'borrows' }); good(host(b, FIRST)); const p = part(b, 'index--mux--code-graph-rag--1'); assert.deepEqual([p.outcome, p.reason, p.files], ['miss', 'did not finish its index step', {}]);
  });
  check('a time that nobody saw is no evidence: a power cut stops the run, a tool that ended well before a late start has ended well, and one left paused is made again', () => {
    // after a power cut, Docker says 255 and gives the time of its own start as the end
    const r = fresh({ 'index mux codegraph': 'power cut' }); stops(host(r, FIRST), /ended from outside \(exit 255\)/); good(host(r, [])); assert.deepEqual([1, 2].map((k) => part(r, `index--mux--codegraph--${k}`).outcome), ['stopped', 'done']);
    const x = fresh({ 'index mux codegraph': 'late' }); good(host(x, FIRST)); assert.equal(part(x, 'index--mux--codegraph--1').outcome, 'done');
    // one of its processes once ran out of memory, and something else ended it; a host that was killed left it paused, while its clock ran on
    for (const [how, why] of [['killed after memory', /ended from outside \(exit 137\)/], ['left paused', /a start that was killed left it paused/]] as const) { const y = fresh({ 'index mux codegraph': how }); stops(host(y, FIRST), why); assert.deepEqual(left(y), []); good(host(y, [])); assert.deepEqual([1, 2].map((k) => part(y, `index--mux--codegraph--${k}`).outcome), ['stopped', 'done'], how); assert.equal(accepted(y).measured.length, 1); }
    // a locked directory is opened only while nothing can write there, and an unpause that failed is made up for
    const z = fresh({ 'index mux codegraph': 'locks slow' }); fs.writeFileSync(path.join(z.fake, 'unpause-fails'), ''); good(host(z, FIRST)); assert.equal(part(z, 'index--mux--codegraph--1').outcome, 'done'); assert.deepEqual(fs.readFileSync(path.join(z.fake, 'modes'), 'utf8').split('\n').slice(0, 2), ['pause 0', 'unpause 700']);
  });
  /** Gives a run that has begun a disk limit of 2 MB. */
  const small = (r: Run) => { const f = path.join(r.dir, 'run.json'); const run = read(f); run.run.limits.diskGB = 0.002; fs.writeFileSync(f, JSON.stringify(run)); for (const d of fs.readdirSync(path.join(r.dir, 'parts'))) { const p = path.join(r.dir, 'parts', d, 'part.json'); fs.writeFileSync(p, JSON.stringify({ ...read(p), run: run.run })); } };
  check('a disk limit is a miss too: the tool is stopped, or had ended between two looks', () => { for (const [how, reason] of [['fills on', 'wrote more than its limit'], ['fills', 'wrote more than its limit'], ['fills locked', 'wrote more than its limit'], ['half', undefined]] as const) {
    const r = fresh({ 'versions codegraph': '125', 'index mux codegraph': how }); stops(host(r, FIRST), /versions/); small(r);
    good(host(r, [])); assert.equal(part(r, 'index--mux--codegraph--1').reason, reason, how); assert.equal(accepted(r).measured.length, 1);
  }
    // a fetch writes to a directory elsewhere, and a look that takes too long decides nothing: the files are counted at the end
    const e = fresh({ 'fetch mux': '125' }); stops(host(e, FIRST), /fetch/); const g = path.join(e.dir, 'run.json'); const v = read(g); v.run.limits.diskGB = 0.002; fs.writeFileSync(g, JSON.stringify(v)); const old = path.join(e.dir, 'parts/fetch--mux--1/part.json'); fs.writeFileSync(old, JSON.stringify({ ...read(old), run: v.run }));
    const how = (h: Record<string, string>) => fs.writeFileSync(path.join(e.fake, 'how.json'), JSON.stringify(h)); how({ 'fetch mux': 'fills' }); stops(host(e, []), /fetch: wrote more than its limit/);
    how({ 'index mux codegraph': 'slow', 'index mux code-graph-rag': 'fills on' }); fs.writeFileSync(path.join(e.fake, 'ends'), ''); good(host(e, [], { CGQA_HOST_LOOK_MS: '1' })); assert.deepEqual(subjects.map((s) => part(e, `index--mux--${s}--1`).reason), [undefined, 'wrote more than its limit']);
    // a tool that filled the disk misses, also when the disk is nearly full for it; and a host killed while it removes the files goes on
    const u = fresh({ 'index mux codegraph': '125' }); stops(host(u, FIRST), /before its work began/); small(u); fs.writeFileSync(path.join(u.fake, 'how.json'), JSON.stringify({ 'index mux codegraph': 'always fills' })); fs.writeFileSync(path.join(u.fake, 'rm-kills'), '');
    assert.equal(host(u, []).signal, 'SIGKILL'); assert(!fs.existsSync(path.join(u.dir, 'now'))); stops(host(u, []), /an interrupted start had removed it/); stops(host(u, [], { CGQA_HOST_LOW_DISK: '1e18' }), /index mux code-graph-rag: less than .* GB free/);
    assert.deepEqual([1, 2, 3].map((k) => { const p = part(u, `index--mux--codegraph--${k}`); return [p.outcome, p.container.exit, p.reason.slice(0, 26)]; }), [['stopped', 125, 'the container ended before'], ['stopped', null, 'the container did not start'.slice(0, 26)], ['miss', 0, 'wrote more than its limit']]);
    // a disk that is nearly full ends whatever is running, and a tool that ended with an error there may have met just that
    const l = fresh({ 'index mux codegraph': '125' }); stops(host(l, FIRST), /before its work began/); const low = { CGQA_HOST_LOW_DISK: '1e18' }; const full = /GB free on this machine's disk/;
    const next = (h: string) => fs.writeFileSync(path.join(l.fake, 'how.json'), JSON.stringify({ 'index mux codegraph': h })); const its = (k: number) => { const p = part(l, `index--mux--codegraph--${k}`); return [p.outcome, p.container.exit]; };
    next('slow'); stops(host(l, [], low), full); assert.deepEqual(its(2), ['stopped', 137]); next('1'); stops(host(l, [], low), full); assert.deepEqual(its(3), ['stopped', 1]);
    // its files go before the record is written, which a full disk would not take; the next start judges nothing of it
    const parts = path.join(l.dir, 'parts'); next('half'); fs.chmodSync(parts, 0o500); stops(host(l, [], low), /EACCES/); fs.chmodSync(parts, 0o700); assert(fs.existsSync(path.join(l.dir, 'now/out'))); assert(!fs.existsSync(path.join(l.dir, 'now/out/big'))); assert.deepEqual(left(l), []);
    stops(host(l, []), /did not start/); good(host(l, [])); assert.deepEqual(its(5), ['done', 0]);
  });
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
  check('Docker that does not answer is no ending, a container that was never made is no attempt, and a name that cannot be recorded is one', () => {
    const r = fresh({ 'index mux codegraph': 'down' }); stops(host(r, FIRST), /docker inspect: dial unix/); assert.equal(left(r).length, 1); assert.equal(read(path.join(r.dir, 'now.json')).made, true); good(host(r, [])); assert.deepEqual(order(r), ORDER); assert.equal(accepted(r).parts.length, 10);
    const m = fresh({ 'versions codegraph': '137' }); stops(host(m, FIRST), /exit 137/); fs.writeFileSync(path.join(m.dir, 'now.json'), JSON.stringify({ name: `graph-assay-${read(path.join(m.dir, 'run.json')).run.id}-${sha('versions codegraph').slice(0, 12)}-2` })); good(host(m, [])); assert.equal(accepted(m).parts.length, 11);
    // one that was made and is gone may have begun: that is an attempt
    const g = fresh({ 'versions codegraph': '137' }); stops(host(g, FIRST), /exit 137/); fs.writeFileSync(path.join(g.dir, 'now.json'), JSON.stringify({ name: `graph-assay-${read(path.join(g.dir, 'run.json')).run.id}-${sha('versions codegraph').slice(0, 12)}-2`, made: true })); stops(host(g, []), /versions codegraph: the container did not start/); good(host(g, [])); assert.deepEqual([1, 2, 3].map((k) => part(g, `versions--codegraph--${k}`).outcome), ['stopped', 'stopped', 'done']);
    const o = fresh({ 'reference mux': 'odd name' }); stops(host(o, FIRST), /left what cannot be recorded/); good(host(o, [])); assert.deepEqual([1, 2].map((k) => part(o, `reference--mux--${k}`).outcome), ['stopped', 'done']); assert.equal(accepted(o).parts.length, 11);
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
    const n = fresh({ 'fetch mux': 'not needed' }); good(host(n, FIRST));
    // on one row only: the others are measured, and the end says which is not there, as an ordinary run does
    const o = fresh({ 'reference click': 'always bad' }); const x = host(o, ['--image', 'img', '--subjects', subjects.join(',')], { FINISH: '1', STATUS: 'incomplete' }); stops(x, /finished without click, where the reference failed/); assert(!order(o).some((k) => /^(index|score) click/.test(k))); assert(order(o).includes('score ky'));
    // the scorer can say so too
    const e = fresh({ 'score mux': '3' }); stops(host(e, FIRST, { FINISH: '1', STATUS: 'incomplete' }), /finished without mux, where the reference failed/); stops(host(e, [], { FINISH: '1', STATUS: 'failed' }), /the finish ended with 1/);
    const g = fresh({ 'fetch mux': 'needed' }); stops(host(g, FIRST), /needs Go modules that nobody can have \(\.\), so no tool was started/); assert.deepEqual(order(g), ORDER.slice(0, 3));
  });
  check('one run has one image, machine, script and corpus, and is alone on its machine', () => {
    const r = fresh(); stops(host(r, FIRST, { OTHER_CODE: 'repro-host.ts' }), /the image does not hold this tools\/repro-host\.ts/); stops(host(r, FIRST, { OTHER_CODE: 'v1.txt' }), /does not hold this corpus\/v1\.txt/); stops(host(r, FIRST, { OTHER_CODE: 'pins.env' }), /does not hold this pins\.env/); for (const f of ['lib/part.ts', 'lib/sandbox.ts', 'tools/finish.ts', 'tools/reference.ts', 'oracle/graph-digest.ts']) stops(host(r, FIRST, { OTHER_CODE: f }), new RegExp(`does not hold this ${f.replace('.', '\\.')}`)); stops(host(r, FIRST, { GONE: '1' }), /cannot be started: docker: Error response from daemon: No such image: x/); assert(!fs.existsSync(path.join(r.dir, 'parts')));
    good(host(r, FIRST)); fs.writeFileSync(at('machine2'), 'other\n'); stops(host(r, [], { CGQA_MACHINE_ID: at('machine2') }), /another machine/); stops(host(r, FIRST), /give --dir alone/, 2);
    const f = path.join(r.dir, 'run.json'); const was = read(f);
    for (const [say, v] of [[/another host script/, { ...was, run: { ...was.run, hostScript: '1'.repeat(64) } }], [/another corpus/, { ...was, corpus: { ...was.corpus, sha256: '1'.repeat(64) } }], [/another SPEC/, { ...was, run: { ...was.run, spec: '1.0' } }]] as [RegExp, any][]) { fs.writeFileSync(f, JSON.stringify(v)); stops(host(r, []), say); }
    const two = spawn('sleep', ['60'], { argv0: 'repro-host.ts', stdio: 'ignore' }); try { fs.writeFileSync(path.join(r.dir, 'host.pid'), String(two.pid)); fs.writeFileSync(f, JSON.stringify(was)); stops(host(r, []), /another start \(process \d+\) is at work/); } finally { two.kill(); }
    fs.writeFileSync(path.join(r.dir, 'host.pid'), '999999999'); good(host(r, []));
    // the number of a start that was killed can be another program's by now
    fs.writeFileSync(path.join(r.dir, 'host.pid'), String(process.pid)); good(host(r, []));
    const o = fresh(); fs.writeFileSync(path.join(o.fake, 'graph-assay-x.json'), JSON.stringify({ label: 'other' })); stops(host(o, FIRST), /a container of another run is on this machine/);
  });
  check('too little memory, a failed finish and bad options say so', () => {
    const r = fresh(); fs.writeFileSync(at('low'), 'MemAvailable:   1000 kB\n'); stops(host(r, FIRST, { CGQA_MEMINFO: at('low') }), /less than 6 GB of memory available/); stops(host(r, [], { FINISH: '1' }), /the finish ended with 1/); good(host(r, [])); assert.deepEqual(order(r), ORDER);
    const b = fresh({ 'fetch mux': '137' }); stops(host(b, FIRST), /exit 137/); const f = path.join(b.dir, 'run.json'); const v = read(f); v.run.limits.diskGB = 1e6; fs.writeFileSync(f, JSON.stringify(v)); stops(host(b, []), /less than 1000002 GB free/);
    for (const [args, say] of [[['--repo', 'mux'], /--image IMAGE is required/], [[...FIRST, '--split', 'heldout'], /dev runs only so far/], [['--image', 'img', '--repo', 'nope'], /unknown dev repo: nope/], [['--image', 'img', '--subjects', 'codegraph'], /must include code-graph-rag/], [[...FIRST, '--corpus', 'v3'], /unknown v3/], [[...FIRST, '--cpus', 'x'], /--cpus takes a number from/], [[...FIRST, '--cpus', '100000'], /--cpus takes a number from/], [[...FIRST, '--memory', '5'], /--memory takes a number from 6 to/], [['--image', 'img', '--repo', ''], /unknown dev repo: /], [['--image', 'img', '--subjects', 'codegraph,codegraph'], /unknown or repeated/], [['--image', 'img', '--subjects', 'codegraph,x'], /unknown or repeated/], [['--image', 'img', '--subjects', ''], /unknown or repeated/], [[...FIRST, '--memory', '100000'], /--memory takes a number/]] as [string[], RegExp][]) stops(host(fresh(), args), say, 2);
    assert.match(host(fresh(), ['--help']).stdout, /--image IMAGE --dir DIR/); stops(host({ ...fresh(), dir: at('a,b') }, FIRST), /no comma, quote, colon or line break/, 2);
    const four = fresh(); good(host(four, [...FIRST, '--corpus', 'v4'])); assert.equal(read(path.join(four.dir, 'run.json')).corpus.file, 'corpus/v4.txt');
    fs.writeFileSync(path.join(four.dir, 'parts/versions--codegraph--1/part.json'), '{}'); stops(host(four, []), /parts\/versions--codegraph--1: /);
    const d = fresh(); fs.mkdirSync(d.dir); fs.writeFileSync(path.join(d.dir, 'x'), ''); stops(host(d, FIRST), /is not empty, and holds no run/, 2);
  });
  console.log(`${n} checks passed`);
} finally { remove(tmp); }
