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
import { readSettled, settledFile } from '../lib/settle.ts';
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
const flag=k=>a[a.indexOf(k)+1],SPEC=${JSON.stringify(SPEC_VERSION)},{corpus,ROWS}=process.env.LINES?read(process.env.LINES):{corpus:${JSON.stringify(corpus)},ROWS:${JSON.stringify(rows.map((r: any) => ({ name: r.name, sha: r.sha, language: r.language, split: r.split })))}},LANGS=${JSON.stringify(LANG)},PYCG=${JSON.stringify(PYCG)};
if(a[0]==='image')say(a[2]==='img'?'sha256:'+'a'.repeat(64):no('No such image'));
if(a[0]==='run'){if(a.includes('sha256sum')){if(process.env.GONE){console.error('docker: Error response from daemon: No such image: x\\n\\nRun docker run --help for more information');process.exit(125);}say(a.filter(x=>x.startsWith('/opt/graph-assay/')&&(x.endsWith(process.env.HOLDS??'?')||fs.existsSync(x.replace('/opt/graph-assay',process.env.QA??${JSON.stringify(qa)})))).map(x=>(x.endsWith(process.env.OTHER_CODE??'?')||x.endsWith(process.env.HOLDS??'?')?'0'.repeat(64):createHash('sha256').update(fs.readFileSync(x.replace('/opt/graph-assay',process.env.QA??${JSON.stringify(qa)}))).digest('hex'))+'  '+x).join('\\n'));}fs.writeFileSync(path.join(F,'finish'),JSON.stringify(a));const o=a.find(x=>x.endsWith(':/results')).split(':')[0];if(fs.readdirSync(o).length)no('out/ is not empty');put(path.join(o,'manifest.json'),{status:process.env.STATUS??'complete'});process.exit(Number(process.env.FINISH??0));}
if(a[0]==='ps')say(fs.readdirSync(F).filter(x=>x.startsWith('graph-assay-')).map(x=>x.slice(0,-5)+' '+read(path.join(F,x)).label).join('\\n'));
if(a[0]==='create'){const name=flag('--name');if(fs.existsSync(f(name)))no('name in use');put(f(name),{label:flag('--label').split('=')[1],args:a,state:{Status:'created',Running:false,OOMKilled:false,ExitCode:0,StartedAt:new Date().toISOString(),FinishedAt:new Date().toISOString()}});process.exit(0);}
const name=a.find(x=>x.startsWith('graph-assay-')),c=name&&fs.existsSync(f(name))?read(f(name)):null;if(!c)no('No such container');const save=()=>fs.writeFileSync(f(name),JSON.stringify(c));
if(a[0]==='logs')say('the last words');const once=x=>{const p=path.join(F,x);if(!fs.existsSync(p))return false;fs.rmSync(p);return true;};if(a[0]==='rm'){fs.rmSync(f(name));if(once('rm-kills')){fs.rmSync(path.dirname(c.args[c.args.indexOf('-v')+1].split(':')[0]),{recursive:true});process.kill(process.ppid,'SIGKILL');}process.exit(0);}
if(a[0]==='unpause'&&once('unpause-fails'))no('Cannot connect to the Docker daemon');if(a[0]==='pause'||a[0]==='unpause'){const L=path.join(c.args[c.args.indexOf('-v')+1].split(':')[0],'locked');if(fs.existsSync(L))fs.appendFileSync(path.join(F,'modes'),a[0]+' '+(fs.statSync(L).mode&0o700).toString(8)+'\\n');const [from,to]=a[0]==='pause'?['running','paused']:['paused','running'];if(c.state.Status!==from)no('Container is not '+from);c.state.Status=to;save();process.exit(0);}if(a[0]==='kill'&&once('kill-fails'))no('Cannot connect to the Docker daemon');if(a[0]==='inspect'&&once('down'))no('dial unix /var/run/docker.sock: connect: no such file or directory');
if(a[0]==='kill'){c.state={...c.state,Status:'exited',Running:false,ExitCode:137};save();process.exit(0);}
if(a[0]==='inspect'){if(c.state.Status!=='paused'&&c.after&&--c.after<=0){c.after=0;c.state.Status='exited';c.state.Running=false;}save();const t=a[a.length-1];say(t.includes('.State.Running')?String(c.state.Running):'cid '+JSON.stringify(c.state));}
if(a[0]!=='start')no('unknown '+a[0]);
const cmd=c.args.slice(c.args.indexOf('host')+1),env=Object.fromEntries(c.args.flatMap((x,i)=>x==='-e'?[[c.args[i+1].split('=')[0],c.args[i+1].slice(c.args[i+1].indexOf('=')+1)]]:[])),mounts=Object.fromEntries(c.args.flatMap((x,i)=>x==='-v'?[c.args[i+1].split(':').slice(0,2).reverse()]:[])),O=mounts['/results'];
const opt=k=>cmd[cmd.indexOf(k)+1],st=cmd.includes('--stage')?opt('--stage'):env.ORACLE_STEP,s=st==='index'?env.CGQA_SUBJECT:cmd.includes('--subjects')?opt('--subjects'):'',repo=st==='index'?cmd[2]:st==='score'?cmd[4]:cmd.includes('--repo')?opt('--repo'):'';
const row=ROWS.find(r=>r.name===repo),lang=row&&LANGS[row.language],given=st==='index'?cmd[4]:st==='score'?cmd[6]:lang;if(given!==lang)no('not the language of '+repo);if(row&&(st==='fetch'||st==='reference')&&(cmd.includes('--split')?opt('--split'):'dev')!==row.split)no('not the split of '+repo);
const key=[st,repo,s].filter(Boolean).join(' ');const H=read(path.join(F,'how.json')),how=H[key]??'ok';if(how!=='ok'&&!String(how).startsWith('always'))fs.writeFileSync(path.join(F,'how.json'),JSON.stringify({...H,[key]:'ok'}));if(how==='made'){process.kill(process.ppid,'SIGKILL');process.exit(0);}fs.appendFileSync(path.join(F,'order'),key+'\\n');
c.state={...c.state,Status:'exited',ExitCode:0};const TAG={codegraph:'cg','code-graph-rag':'cgr'};
const m=x=>put(path.join(O,'manifest.json'),{stage:st,status:'complete',spec:SPEC,corpus,files:{},...x});const empty=n=>({schema:'graph-assay/snapshot@1',subject:{name:n},capabilities:{siteLines:true,siteColumns:false,unresolved:true,provenance:true},files:[],nodes:[],edges:[],unresolved:[]});
if(st==='fetch'&&how==='always gone'){m({gone:{name:repo,sha:row.sha,reason:'it cannot be fetched: Repository not found.'}});fs.mkdirSync(path.join(O,'modules/reference'),{recursive:true});}
else if(st==='fetch'){const p=repo==='pycg';m({fetched:{name:repo,sha:p?PYCG:row.sha},...(p?{}:{masked:{[repo]:[]}}),...(how==='needed'||how==='not needed'?{goModuleDownloadFailures:[{repo,module:'.',needed:how==='needed'}]}:{})});if(p)put(path.join(O,'pycg/a.py'),'1');else{put(path.join(O,'repos',repo,'a.txt'),'a');fs.mkdirSync(path.join(O,'modules/reference'),{recursive:true});if(lang==='go')put(path.join(O,'modules/cgr/m'),'1');if(${JSON.stringify(rows.filter((r: any) => r.setup === 'npm').map((r: any) => r.name))}.includes(repo))fs.mkdirSync(path.join(O,'repos',repo,'node_modules'));}}
if(st==='reference'){const bad=how==='always bad';m({versions:{tools:'t'},masked:{[repo]:[]},referenceTimeoutMs:Number(env.ORACLE_REFERENCE_TIMEOUT_S)*1000});put(path.join(O,'reference.json'),{rows:[{...row,outcome:bad?'failed':'passed',...(bad?{reason:'x'}:{})}]});fs.mkdirSync(path.join(O,'scip'),{recursive:true});if(!bad)put(path.join(O,'scip',row.name+'-'+row.sha.slice(0,12)+'-'+lang+'.scip'),'index '+repo);}
if(st==='versions')m({versions:{tools:'t',[TAG[s]==='cg'?'codegraph':TAG[s]]:'1'}});
if(st==='fixtures'){m({});for(const [d,k] of [['t1','replay'],['t1','pycg'],['t3','meta']])put(path.join(O,d,k+'-'+TAG[s]+'.json'),{});}
if(st==='index'){const w=path.join(O,'work','w-'+repo+(s==='codegraph'?'':'-'+s));if(how==='elsewhere'){fs.mkdirSync(path.join(O,'else'));put(path.join(O,'else/snapshot.json'),empty(s));put(path.join(O,'else/indexed-commit'),row.sha);fs.rmSync(path.dirname(w),{recursive:true});fs.mkdirSync(path.dirname(w));fs.symlinkSync(path.join(O,'else'),w);}else{put(path.join(w,'snapshot.json'),empty(s));put(path.join(w,'indexed-commit'),row.sha+'\\n');put(path.join(w,'init.log'),'log');}
 if(how==='fills'||how==='always fills'||how==='fills on'){put(path.join(O,'big'),'');fs.truncateSync(path.join(O,'big'),0);fs.writeFileSync(path.join(O,'big'),Buffer.alloc(3e6,1));}
 if(how==='half')fs.writeFileSync(path.join(O,'big'),Buffer.alloc(13e5,1));if(how==='fills locked'){fs.mkdirSync(path.join(O,'locked'));fs.writeFileSync(path.join(O,'locked/big'),Buffer.alloc(3e6,1));fs.chmodSync(path.join(O,'locked'),0);}
 if(how==='borrows'){fs.renameSync(path.dirname(w),path.join(O,'work2'));fs.symlinkSync('work2',path.dirname(w));for(const n of ['nothing-here','none'])fs.symlinkSync('../../parts/index--mux--codegraph--1/files',path.join(mounts['/tmp'],n));}
 if(how==='a file'){fs.rmSync(w,{recursive:true});fs.writeFileSync(w,'x');}if(how==='wrong commit')put(path.join(w,'indexed-commit'),'wrong\\n');if(how==='spaced commit')put(path.join(w,'indexed-commit'),row.sha+' \\n');
 if(how==='deep'){process.chdir(O);for(let i=0;i<2500;i++){fs.mkdirSync('d');process.chdir('d');}process.chdir('/');}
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
      assert.deepEqual([env.ORACLE_WORK, env.ORACLE_SCIP_CACHE, env.CODEGRAPH_KERNEL, env.ORACLE_SHOW, env.GRAPH_ASSAY_ONE_CONTAINER], ['/results/work', '/results/scip', '0', '0', env.ORACLE_STEP === 'index' ? '1' : undefined], what);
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
    // `deep`: Node 22's rmSync cannot clear it, so remove() has to. No deeper: past AppArmor's 8,192 characters of path, rm in a container cannot either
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
    for (const [args, say] of [[['--repo', 'mux'], /--image IMAGE is required/], [[...FIRST, '--split', 'heldout'], /--split heldout and --publish go together/], [[...FIRST, '--publish'], /go together/], [['--image', 'img', '--split', 'heldout', '--publish'], /v1 registers no reserves/], [[...FIRST, '--split', 'x'], /unknown x/], [[...FIRST, '--first-run'], /are for a held-out run/], [[...FIRST, '--after', tmp], /are for a held-out run/], [['--image', 'img', '--repo', 'nope'], /unknown dev repo: nope/], [['--image', 'img', '--subjects', 'codegraph'], /must include code-graph-rag/], [[...FIRST, '--corpus', 'v3'], /unknown v3/], [[...FIRST, '--cpus', 'x'], /--cpus takes a number from/], [[...FIRST, '--cpus', '100000'], /--cpus takes a number from/], [[...FIRST, '--memory', '5'], /--memory takes a number from 6 to/], [['--image', 'img', '--repo', ''], /unknown dev repo: /], [['--image', 'img', '--subjects', 'codegraph,codegraph'], /unknown or repeated/], [['--image', 'img', '--subjects', 'codegraph,x'], /unknown or repeated/], [['--image', 'img', '--subjects', ''], /unknown or repeated/], [[...FIRST, '--memory', '100000'], /--memory takes a number/]] as [string[], RegExp][]) stops(host(fresh(), args), say, 2);
    assert.match(host(fresh(), ['--help']).stdout, /--image IMAGE --dir DIR/); stops(host({ ...fresh(), dir: at('a,b') }, FIRST), /no comma, quote, colon or line break/, 2);
    const four = fresh(); good(host(four, [...FIRST, '--corpus', 'v4'])); assert.equal(read(path.join(four.dir, 'run.json')).corpus.file, 'corpus/v4.txt');
    fs.writeFileSync(path.join(four.dir, 'parts/versions--codegraph--1/part.json'), '{}'); stops(host(four, []), /parts\/versions--codegraph--1: /);
    const d = fresh(); fs.mkdirSync(d.dir); fs.writeFileSync(path.join(d.dir, 'x'), ''); stops(host(d, FIRST), /is not empty, and holds no run/, 2);
  });
  // --- held-out runs of a corpus that registers reserves, and the step that settles their rows (#392) ---
  const theirs = at('qa-reserves'); fs.mkdirSync(path.join(theirs, 'corpus'), { recursive: true }); for (const f of fs.readdirSync(qa)) if (f !== 'corpus') fs.symlinkSync(path.join(qa, f), path.join(theirs, f));
  const file = path.join(theirs, 'corpus/v4.txt'); const record = settledFile(file);
  // p1 g1 p2 are the held-out rows
  fs.writeFileSync(file, [['d1', 'python', 'dev'], ['p1', 'python', 'heldout'], ['s1', 'python', 'reserve'], ['g1', 'go', 'heldout'], ['s2', 'go', 'reserve'], ['p2', 'python', 'heldout'], ['s3', 'python', 'reserve'], ['s4', 'python', 'reserve']].map(([k, lang, split]) => `${k} https://github.com/o/${k}.git ${sha(k).slice(0, 40)} ${lang} MIT ${split} x - -`).join('\n'));
  const known = readRepos(file, ['heldout', 'reserve']); fs.writeFileSync(at('lines.json'), JSON.stringify({ corpus: { file: 'corpus/v4.txt', sha256: sha(fs.readFileSync(file)) }, ROWS: known }));
  const spared = (how = {}): Run => { const r = fresh(how); return { ...r, qa: theirs, env: { ...r.env, QA: theirs, LINES: at('lines.json'), NODE_OPTIONS: '--preserve-symlinks --preserve-symlinks-main' } }; };
  const HELD = ['--image', 'img', '--corpus', 'v4', '--split', 'heldout', '--publish']; const run = (r: Run) => read(path.join(r.dir, 'run.json'));
  const edit = (r: Run, v: object) => fs.writeFileSync(path.join(r.dir, 'run.json'), JSON.stringify({ ...run(r), ...v }));
  const shaOf = (r: Run) => sha(fs.readFileSync(path.join(r.dir, 'run.json')));
  const FAILED = /the reference failed on .*: a held-out table needs every row, so no tool was started/; const NOT_YET = /every reference passed, and no tool starts on a held-out repository here yet/;
  /** A held-out run in which these references fail, up to the point where it stops. */
  const stopped = (bad: string[], args = ['--first-run'], more = {}) => { const r = spared({ ...Object.fromEntries(bad.map((b) => [`reference ${b}`, 'always bad'])), ...more }); stops(host(r, [...HELD, ...args]), FAILED); return r; };
  /** The step on that run, and the names in its record. */
  const step = (r: Run, how = {}) => { const s = spared(how); return { s, x: host(s, ['--settle', r.dir]) }; };
  const its = (s: Run) => { const v = read(path.join(s.dir, 'settled.json')); return { v, rounds: v.rounds.map((r: any) => [r.failed, r.tried].map((o) => o.map((y: any) => `${y.name}${y.outcome === 'failed' ? '!' : ''}`).join(' '))) }; };
  const commit = (s: Run) => { fs.mkdirSync(path.dirname(record), { recursive: true }); fs.copyFileSync(path.join(s.dir, 'settled.json'), record); return readSettled(file, known)!.rows.map((x: any) => x.name).join(' '); };

  check('a held-out run takes every held-out row and no reserve, says that no tool had started, and ends before one does', () => {
    const r = spared(); stops(host(r, [...HELD, '--first-run']), NOT_YET); assert.deepEqual(order(r), ['fetch p1', 'fetch g1', 'fetch p2', 'fetch pycg', 'reference p1', 'reference g1', 'reference p2']); assert(!fs.existsSync(path.join(r.dir, 'out')));
    const v = run(r); assert.deepEqual([v.split, v.publish, v.toolsStarted, v.earlier, v.repos, v.subjects.length], ['heldout', true, false, [], ['p1', 'g1', 'p2'], 4]); stops(host(r, []), NOT_YET); assert.equal(order(r).length, 7);
    // one failure does not keep the others from being tried, and the next command is named
    const f = stopped(['p1']); assert.equal(order(f).length, 7); const x = host(f, []); assert.match(x.stderr, new RegExp(`p1 \\(x\\).*Rule out first that the image is at fault\\. Then settle the rows: node tools/repro-host\\.ts --settle ${f.dir} --dir`)); assert.deepEqual(read(path.join(f.dir, 'reference.json')).rows.map((o: any) => o.outcome), ['failed', 'passed', 'passed']);
    const g = spared({ 'fetch g1': 'always gone' }); stops(host(g, [...HELD, '--first-run']), /g1 \(it cannot be fetched: Repository not found\.\)/); assert(!order(g).includes('reference g1')); assert(order(g).includes('reference p2'));
    // a dev run says it too: false until the first tool, and then true
    const d = fresh({ 'reference mux': 'always bad' }); stops(host(d, FIRST), /no row is left/); assert.equal(run(d).toolsStarted, false); const e = fresh({ 'versions codegraph': '137' }); stops(host(e, FIRST), /exit 137/); assert.equal(run(e).toolsStarted, true); assert(!('earlier' in run(e)));
  });
  check('a held-out run names the one before it, and takes no other rows, tools or limits', () => {
    const r = spared(); const dev = fresh({ 'reference mux': 'always bad' }); host(dev, FIRST);
    for (const [args, say] of [[HELD, /names the one before it/], [[...HELD, '--first-run', '--after', tmp], /names the one before it/], [[...HELD, '--first-run', '--repo', 'p1'], /--repo is not for a held-out run/], [[...HELD, '--first-run', '--subjects', subjects.join()], /--subjects is not for a held-out run/], [[...HELD, '--first-run', '--memory', '7'], /limits its rows were registered under: 3 CPUs, 6 GB and 600 seconds/],
      [[...HELD, '--first-run', '--cpus', '2'], /limits its rows were registered under/], [[...HELD, '--after', at('nowhere')], /no such directory/], [[...HELD, '--after', dev.dir], /no held-out run of this corpus/]] as [string[], RegExp][]) stops(host(r, args), say, 2);
    stops(host(r, [...HELD, '--first-run'], { ORACLE_REFERENCE_TIMEOUT_S: '601' }), /limits its rows were registered under/, 2); assert(!fs.existsSync(r.dir));
    const a = spared(); host(a, [...HELD, '--first-run']); const b = spared(); stops(host(b, [...HELD, '--after', a.dir]), NOT_YET); const c = spared(); stops(host(c, [...HELD, '--after', b.dir]), NOT_YET);
    assert.deepEqual(run(c).earlier, [a, b].map((x) => ({ id: run(x).run.id, started: run(x).started, sha256: shaOf(x), toolsStarted: false, repos: ['p1', 'g1', 'p2'] }))); assert.equal(run(c).toolsStarted, false);
    const other = spared(); host(other, [...HELD, '--first-run']); edit(other, { corpus: { file: 'corpus/v4.txt', sha256: '0'.repeat(64) } }); stops(host(spared(), [...HELD, '--after', other.dir]), /no held-out run of this corpus/, 2);
    // a tool had started, or nobody can tell: every later run says so
    const none = at('empty'); fs.mkdirSync(none); const torn = at('torn'); fs.mkdirSync(torn); fs.writeFileSync(path.join(torn, 'run.json'), '{'); const old = spared(); host(old, [...HELD, '--first-run']); edit(old, { toolsStarted: undefined }); edit(a, { toolsStarted: true });
    for (const [dir, hash] of [[none, null], [torn, sha('{')], [old.dir, shaOf(old)], [a.dir, shaOf(a)]] as const) { const y = spared({ 'reference p1': 'always bad' }); stops(host(y, [...HELD, '--after', dir]), /Then begin the run again, with --after .*: a tool had started in an earlier run, so the rows stay/); assert.equal(run(y).toolsStarted, true, dir); assert.deepEqual(run(y).earlier.map((e: any) => [e.sha256, e.toolsStarted]), [[hash, true]]);
      stops(step(y).x, /a tool had started in that run or in one before it, so its rows stay/, 2); }
  });
  check('the step tries the reserves in order, each like a row of the run, and starts no tool', () => {
    const r = stopped(['p1']); const { s, x } = step(r); good(x); assert.match(x.stdout, /s1 takes the place of p1\n.*settled — commit .*settled\.json as corpus\/settled\/v4\.json/); assert.deepEqual(order(s), ['fetch s1', 'reference s1']); assert.deepEqual(left(s), []);
    const { v, rounds } = its(s); assert.deepEqual(rounds, [['p1!', 's1']]); assert.deepEqual(v.runs, [{ id: run(r).run.id, started: run(r).started, sha256: shaOf(r), toolsStarted: false, repos: ['p1', 'g1', 'p2'] }]); assert.deepEqual([v.corpus, v.rounds[0].run, v.rounds[0].image, v.rounds[0].limits], [run(r).corpus, shaOf(r), run(r).run.image, { cpus: 3, memoryGB: 6, referenceTrySeconds: 600 }]);
    assert.deepEqual(v.rounds[0].failed, read(path.join(r.dir, 'reference.json')).rows.filter((o: any) => o.name === 'p1')); assert.equal(commit(s), 's1 g1 p2'); fs.rmSync(record);
    // the same container as in the run, but for what it is told to check
    const made = (y: Run, name: string) => calls(y).filter((c) => c[0] === 'create' && c.includes(name)).map((c) => c.slice(c.indexOf('--user')).join(' ').replaceAll(y.dir, 'DIR').replaceAll(name, 'NAME').replace(/--split \w+/, '--split S')); assert.deepEqual(made(s, 's1'), made(r, 'p1')); assert.equal(made(s, 's1').length, 2);
    // two in one language, the first reserve gone; and one in the other
    const both = step(stopped(['p1', 'g1', 'p2']), { 'fetch s1': 'always gone' }); good(both.x); assert.deepEqual(its(both.s).rounds, [['p1! g1! p2!', 's1! s3 s2 s4']]); assert.equal(commit(both.s), 's2 s3 s4'); fs.rmSync(record); assert.match(its(both.s).v.rounds[0].tried[0].reason, /cannot be fetched/);
    const lost = step(stopped([], undefined, { 'fetch g1': 'always gone' })); good(lost.x); assert.deepEqual(its(lost.s).rounds, [['g1!', 's2']]);
  });
  check('a language without a reserve left ends it, and the record says so', () => {
    const { s, x } = step(stopped(['g1', 'p2']), { 'reference s2': 'always bad' }); stops(x, /no go reserve is left: nothing of this corpus version can be published/); assert.deepEqual(order(s), ['fetch s2', 'reference s2']); assert.equal(its(s).v.ranOut, 'go'); assert.deepEqual(its(s).rounds, [['g1! p2!', 's2!']]);
    assert.throws(() => commit(s), /no go reserve is left/); stops(host(spared(), [...HELD, '--first-run']), /settled\/v4\.json: no go reserve is left/, 2); fs.rmSync(record); stops(host(s, []), /no go reserve is left/); assert.equal(order(s).length, 2);
  });
  check('a step that was cut off goes on where it was, and a network that is down uses up no reserve', () => {
    const { s, x } = step(stopped(['p1']), { 'reference s1': 'always bad', 'fetch s3': '1' }); stops(x, /fetch s3: fetch: exit 1/); assert(!fs.existsSync(path.join(s.dir, 'settled.json'))); stops(host(s, ['--settle', tmp]), /give --dir alone/, 2);
    good(host(s, [])); assert.deepEqual(order(s), ['fetch s1', 'reference s1', 'fetch s3', 'fetch s3', 'reference s3']); assert.deepEqual(its(s).rounds, [['p1!', 's1! s3']]); good(host(s, [])); assert.equal(order(s).length, 5);
    const k = step(stopped(['p1']), { 'reference s1': 'interrupted' }); assert.equal(k.x.signal, 'SIGKILL'); good(host(k.s, [])); assert.deepEqual(order(k.s), ['fetch s1', 'reference s1']);
  });
  check('the next run takes the settled rows, and a reserve that fails there is settled the same way', () => {
    const a = stopped(['p1']); const apart = spared(); stops(host(apart, [...HELD, '--first-run']), NOT_YET); const one = step(a); good(one.x); assert.equal(commit(one.s), 's1 g1 p2'); const elsewhere = spared();
    stops(host(elsewhere, [...HELD, '--first-run']), /--first-run: corpus\/settled\/v4\.json rests on earlier runs/, 2); stops(host(elsewhere, [...HELD, '--after', apart.dir]), /the rows were settled after run .*, which is not among/, 2);
    const b = stopped(['s1'], ['--after', a.dir]); assert.deepEqual(run(b).repos, ['s1', 'g1', 'p2']); assert.deepEqual(order(b).slice(0, 3), ['fetch s1', 'fetch g1', 'fetch p2']);
    // the run that was settled already is not settled again, nor one whose chain leaves it out
    stops(step(a).x, /the rows were settled after run .*, which is not among/, 2); const chain = run(b).earlier; edit(b, { earlier: [] }); stops(step(b).x, /the rows were settled after run .*, which is not among/, 2); edit(b, { earlier: chain });
    const two = step(b); good(two.x); assert.deepEqual(its(two.s).rounds, [['p1!', 's1'], ['s1!', 's3']]); assert.deepEqual(its(two.s).v.runs.map((e: any) => e.sha256), [shaOf(a), shaOf(b)]); assert.equal(commit(two.s), 'g1 p2 s3');
    // a first run that started a tool, then one that fails before any: the rows stay
    const c = spared(); stops(host(c, [...HELD, '--after', b.dir]), NOT_YET); edit(c, { toolsStarted: true }); const d = stopped(['g1'], ['--after', c.dir]); stops(step(d).x, /so its rows stay/, 2); fs.rmSync(record);
  });
  check('once a tool has started, no record made later changes the rows; and a run that began before a record does not go on with its old rows', () => {
    const a = stopped(['p1']); const waits = spared({ 'fetch g1': '1' }); stops(host(waits, [...HELD, '--after', a.dir]), /fetch g1/); const t = spared(); stops(host(t, [...HELD, '--after', a.dir]), NOT_YET); edit(t, { toolsStarted: true });
    // the stopped run knows nothing of the one after it, so the step works; its record came too late
    const late = step(a); good(late.x); assert.equal(commit(late.s), 's1 g1 p2'); const u = spared();
    stops(host(u, [...HELD, '--after', t.dir]), /a tool had started in run \S+ on p1,g1,p2, and corpus\/settled\/v4\.json now gives s1,g1,p2: those rows stay \(SPEC §8\)/, 2); assert(!fs.existsSync(u.dir));
    stops(host(t, []), /a tool had started in run \S+ on p1,g1,p2/, 2);
    // the same record is in time for a run in which no tool had started: that one is over
    const was = order(waits).length; stops(host(waits, []), /the rows were settled after this run began.*begin a new run, with --after /s); assert.equal(order(waits).length, was);
    fs.rmSync(record); stops(host(u, [...HELD, '--after', t.dir]), NOT_YET); assert.deepEqual(run(u).repos, ['p1', 'g1', 'p2']); assert.equal(run(u).toolsStarted, true); stops(host(waits, []), NOT_YET);
  });
  check('with a committed record, a run whose run.json is lost or damaged can still be named, and counts as one in which a tool had started', () => {
    const a = stopped(['p1']); const one = step(a); good(one.x); commit(one.s); const b = spared(); stops(host(b, [...HELD, '--after', a.dir]), NOT_YET); const text = fs.readFileSync(path.join(b.dir, 'run.json'), 'utf8'); const first = JSON.parse(text).earlier[0]; const { earlier: _, ...noChain } = JSON.parse(text); const { toolsStarted: __, ...noMark } = JSON.parse(text);
    for (const [left, id, repos] of [[null, null, null], ['{', null, null], ['null', null, null], [JSON.stringify(noMark), run(b).run.id, ['s1', 'g1', 'p2']], [JSON.stringify(noChain), run(b).run.id, ['s1', 'g1', 'p2']], [JSON.stringify({ ...noChain, earlier: [null] }), run(b).run.id, ['s1', 'g1', 'p2']], [JSON.stringify({ ...noChain, earlier: [{ ...first, repos: 'p1' }] }), run(b).run.id, ['s1', 'g1', 'p2']], [JSON.stringify({ ...run(b), toolsStarted: true, repos: 's1' }), run(b).run.id, null]] as const) {
      const f = path.join(b.dir, 'run.json'); if (left === null) fs.rmSync(f); else fs.writeFileSync(f, left); const c = spared({ 'reference s1': 'always bad' }); stops(host(c, [...HELD, '--after', b.dir]), /a tool had started in an earlier run, so the rows stay/);
      const v = run(c); assert.equal(v.toolsStarted, true); assert.deepEqual(v.repos, ['s1', 'g1', 'p2']); assert.deepEqual(v.earlier.map((e: any) => [e.id, e.sha256, e.toolsStarted, e.repos]), [[first.id, first.sha256, false, ['p1', 'g1', 'p2']], [id, left === null ? null : sha(left), true, repos]], String(left)); stops(step(c).x, /so its rows stay/, 2); }
    fs.rmSync(record);
  });
  check('a run whose rows are damaged counts as one in which a tool had started, so no reserve is tried for a record that nobody would take', () => {
    const a = stopped(['p1']); edit(a, { repos: 'p1,g1,p2' }); const b = stopped(['p1'], ['--after', a.dir]); assert.deepEqual(run(b).earlier.map((e: any) => [e.toolsStarted, e.repos]), [[true, null]]); assert.equal(run(b).toolsStarted, true); const s = step(b); stops(s.x, /a tool had started/, 2); assert.deepEqual(order(s.s), []);
  });
  check('a run that must not go on, as its rows changed, leaves no container in the way of the next one', () => {
    const a = stopped(['p1']); const w = spared({ 'reference g1': 'interrupted' }); assert.equal(host(w, [...HELD, '--after', a.dir]).signal, 'SIGKILL'); assert.equal(left(w).length, 1); const one = step(a); good(one.x); commit(one.s);
    // another start that is at work there keeps its container
    const pid = path.join(w.dir, 'host.pid'); const was = fs.readFileSync(pid, 'utf8'); const busy = spawn('node', ['-e', 'setTimeout(() => {}, 60000)', 'repro-host.ts'], { stdio: 'ignore' }); fs.writeFileSync(pid, String(busy.pid)); stops(host(w, []), /another start \(process \d+\) is at work/); assert.equal(left(w).length, 1); busy.kill(); fs.writeFileSync(pid, was);
    stops(host(w, []), /the rows were settled after this run began/); assert.deepEqual(left(w), []); const next = spared();
    // the run in the image takes its rows from the record there, so an image from before it does not do
    const old = spared(); stops(host(old, [...HELD, '--after', w.dir], { OTHER_CODE: 'settled/v4.json' }), /the image does not hold this corpus\/settled\/v4\.json: build it from this checkout/); assert.deepEqual(order(old), []);
    fs.renameSync(record, `${record}.away`); stops(host(spared(), [...HELD, '--first-run'], { HOLDS: 'settled/v4.json' }), /the image holds a corpus\/settled\/v4\.json, and this checkout has none/); fs.renameSync(`${record}.away`, record);
    stops(host({ ...next, fake: w.fake, env: { ...next.env, FAKE: w.fake } }, [...HELD, '--after', w.dir]), NOT_YET); fs.rmSync(record);
  });
  check('a run that a checkout with another record cannot go on with keeps its container', () => {
    const a = stopped(['p1']); const one = step(a); good(one.x); const text = commit(one.s); assert.equal(text, 's1 g1 p2'); const kept = fs.readFileSync(record, 'utf8');
    const w = spared({ 'reference g1': 'interrupted' }); assert.equal(host(w, [...HELD, '--after', a.dir]).signal, 'SIGKILL'); assert.equal(left(w).length, 1); const was = order(w).length;
    // a checkout from before the record was committed
    fs.rmSync(record); stops(host(w, []), /this run has the rows s1,g1,p2, and this checkout gives p1,g1,p2: go on with it from a checkout that has the record it began with/); assert.equal(left(w).length, 1); assert.equal(order(w).length, was);
    // a record that came after a tool had started is what is wrong, and not the run
    const t = spared({ 'reference g1': 'interrupted' }); assert.equal(host(t, [...HELD, '--first-run']).signal, 'SIGKILL'); edit(t, { toolsStarted: true }); fs.writeFileSync(record, kept); stops(host(t, []), /those rows stay \(SPEC §8\)/, 2); assert.equal(left(t).length, 1);
    fs.rmSync(record);
  });
  check('the step refuses a directory that is no complete held-out run stopped before any tool', () => {
    const r = stopped(['p1']); const was = fs.readFileSync(path.join(r.dir, 'run.json'), 'utf8'); const refs = path.join(r.dir, 'reference.json'); const given = fs.readFileSync(refs, 'utf8'); const says = (say: RegExp, args: string[] = []) => { const s = spared(); stops(host(s, ['--settle', r.dir, ...args]), say, 2); assert(!fs.existsSync(s.dir)); };
    const v = JSON.parse(was); for (const [more, say] of [[{ schema: 'x' }, /no held-out run made for publication/], [{ split: 'dev' }, /no held-out run made/], [{ publish: false }, /no held-out run made/], [{ toolsStarted: true }, /a tool had started/], [{ toolsStarted: undefined }, /a tool had started/], [{ earlier: undefined }, /a tool had started/], [{ earlier: [{ id: 'x', sha256: 'x', started: 'x' }] }, /a tool had started/],
      [{ run: { ...v.run, spec: 'SPEC v1.0' } }, /another version of this script/], [{ run: { ...v.run, hostScript: '0'.repeat(64) } }, /another version of this script/], [{ corpus: { ...v.corpus, sha256: '0'.repeat(64) } }, /this checkout has another corpus\/v4\.txt/], [{ corpus: { file: 'corpus/v9.txt', sha256: v.corpus.sha256 } }, /has another corpus\/v9\.txt/], [{ repos: ['p1'] }, /its rows are not the ones/], [{ repos: 'p1,g1,p2' }, /its rows are not the ones/], [{ earlier: [null] }, /a tool had started/]] as [object, RegExp][]) { edit(r, more); says(say); fs.writeFileSync(path.join(r.dir, 'run.json'), was); }
    for (const [text, say] of [[null, /did not all finish/], ['{', /did not all finish/], [given.replaceAll('"failed"', '"stopped"'), /one outcome for each row/], [given.replaceAll('"failed"', '"passed"'), /nothing to settle/], ['{}', /one outcome for each row/], ['null', /one outcome for each row/], ['{"rows":[null,null,null]}', /one outcome for each row/], [JSON.stringify({ rows: JSON.parse(given).rows.map((o: any) => (o.outcome === 'failed' ? { ...o, reason: '' } : o)) }), /one outcome for each row/], ...[{ reason: 5 }, { reason: {} }, { sha: 'x' }, { sha: undefined }].map((more) => [JSON.stringify({ rows: JSON.parse(given).rows.map((o: any) => (o.outcome === 'failed' ? { ...o, ...more } : o)) }), /its reference\.json: p1/] as [string, RegExp]), [JSON.stringify({ rows: JSON.parse(given).rows.slice(1) }), /one outcome for each row/]] as [string | null, RegExp][]) { if (text === null) fs.rmSync(refs); else fs.writeFileSync(refs, text); says(say); fs.writeFileSync(refs, given); }
    // every row that failed is read before the step is made, not only the first
    const two = stopped(['p1', 'g1']); const both = path.join(two.dir, 'reference.json'); const right = JSON.parse(fs.readFileSync(both, 'utf8'));
    for (const more of [{ reason: 5 }, { sha: 'x' }]) { fs.writeFileSync(both, JSON.stringify({ rows: right.rows.map((o: any) => (o.name === 'g1' ? { ...o, ...more } : o)) })); const s = spared(); stops(host(s, ['--settle', two.dir]), /its reference\.json: g1/, 2); assert(!fs.existsSync(s.dir)); }
    says(/--settle takes no --image/, ['--image', 'img']); says(/--settle takes no --first-run/, ['--first-run']); stops(host(spared(), ['--settle', at('nowhere')]), /no run\.json that can be read/, 2); good(step(r).x);
    // a step is no run: nothing follows it, and it has no parts for the tables
    const { s } = step(r); stops(host(spared(), [...HELD, '--after', s.dir]), /no held-out run of this corpus/, 2); stops(step(s).x, /no held-out run made/, 2);
  });
  console.log(`${n} checks passed`);
} finally { remove(tmp); }
