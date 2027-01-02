#!/usr/bin/env node
// Execute Docker-context imports and the actual canonical orchestrator with offline subject shims.
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { PINS_FILE, readPins } from '../lib/pins.ts';
import { SPEC_VERSION } from '../lib/spec.ts';
import { CHAIN, DRAW, LIST, firstRound, formatList, order, sha256, sideOf } from './corpus-draw.ts';
import { CORPUS, readRepos } from '../differential/builds.ts';
import { SCORING_ENTRIES, importClosure, scorers } from '../lib/manifest.ts';
import { versionOf } from '../lib/subjects/version.ts';
import { hashes, PART_SCHEMA, treeHash } from '../lib/part.ts';
import { SNAPSHOT_SCHEMA } from '../lib/snapshot.ts';
import { graphSha256 } from '../oracle/graph-digest.ts';
import { RUN_SCHEMA, referenceText, scoreNames } from './finish.ts';
import { SETTLED_SCHEMA } from '../lib/settle.ts';
import { goSetup, goFrontendSetting, index as cgrIndex } from '../lib/subjects/code-graph-rag.ts';
const qa=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cgqa-repro-test-'));let n=0;
const check=(name,fn)=>{fn();n++;console.log(`ok    ${name}`);};
// The image's entry point (#39 review L1; strict since round 3; #41: pinned to the final three instructions).
// The final build stage must end with exactly `WORKDIR /opt/graph-assay`, `COPY . .` and one ENTRYPOINT of
// the form ["node", "<relative script>"], so the context lands where the script runs. Instructions are read as
// Docker reads them: continuation lines joined, comments dropped, keywords in any case. Any other shape
// fails with a reason, so changing the ENTRYPOINT means changing this check too.
function entrypointScript(dockerfile){
  // Docker drops comment lines (and blank ones) before joining a line that ends in `\\` to the next.
  const ins=[];let cur='';
  for(const raw of dockerfile.split(/\r?\n/)){const t=raw.trim();if(!t||t.startsWith('#'))continue;
    if(/\\$/.test(t)){cur+=t.slice(0,-1)+' ';continue;}ins.push((cur+t).trim());cur='';}
  if(cur.trim())ins.push(cur.trim());
  // Keywords in any case; arguments as written.
  const I={kw:(x)=>(/^(\S+)/.exec(x)?.[1]??'').toUpperCase(),arg:(x)=>x.replace(/^\S+\s*/,'')};
  const stage=ins.slice(ins.map((x)=>I.kw(x)==='FROM').lastIndexOf(true)+1);
  const eps=stage.filter((x)=>I.kw(x)==='ENTRYPOINT');
  if(eps.length!==1)return{error:`the final stage needs exactly one ENTRYPOINT, found ${eps.length}`};
  const [w,c,e]=stage.slice(-3);
  if(!w||I.kw(w)!=='WORKDIR'||I.arg(w)!=='/opt/graph-assay'||!c||I.kw(c)!=='COPY'||!/^\.\s+\.$/.test(I.arg(c))||e!==eps[0])
    return{error:'the final stage must end with WORKDIR /opt/graph-assay, COPY . . and the ENTRYPOINT, in that order'};
  const m=/^\["node", "([^"]+)"\]$/.exec(I.arg(e));
  if(!m||m[1].startsWith('/')||m[1].startsWith('-')||m[1].split('/').includes('..'))return{error:`ENTRYPOINT must be ["node", "<relative script>"]: ${I.arg(e)}`};
  return{script:m[1]};
}
// #41: the context as Docker builds it (moby/patternmatcher): `**` matches any path, dot-paths too; `*` and
// `?` stay within a segment; `[...]` is a character class and `\\` escapes; a rule that matches a parent
// directory applies to everything under it; the last matching rule wins. Docker skips an excluded
// directory unless an exception rule could match something under it. Checked against a real context
// export (all 479 files) when it was written.
// The pattern forms dockerMatcher is checked against Docker on: path characters, `*`, `?`, `**` as a whole
// segment, a leading `!` or `/`, a trailing `/`. Anything else (character classes, escapes, regexp
// characters moby passes through, `**` inside a segment, `..`, leading spaces) is refused, so a new
// .dockerignore rule outside the subset fails here instead of being emulated wrongly.
function unsupportedRule(raw){
  if(/^\s|\s$/.test(raw))return'leading or trailing whitespace';
  const g=raw.replace(/^!/,'').replace(/^\//,'').replace(/\/$/,'');
  if(!/^[A-Za-z0-9_.\-/*?]+$/.test(g))return'a character outside [A-Za-z0-9_.-/*?]';
  if(g.split('/').some((seg)=>seg.includes('**')&&seg!=='**'))return'** inside a path segment';
  if(g.split('/').includes('..'))return'a .. segment';
  return null;
}
function dockerMatcher(rules){
  const re=(g)=>{let r='';for(let i=0;i<g.length;i++){const ch=g[i];
    if(ch==='*'&&g[i+1]==='*'){i++;if(g[i+1]==='/')i++;r+=i+1>=g.length?'.*':'(?:.*/)?';}
    else if(ch==='*')r+='[^/]*';else if(ch==='?')r+='[^/]';
    else if(ch==='\\'&&i+1<g.length){i++;r+=g[i].replace(/[.*+?^${}()|[\]\\/]/g,'\\$&');}
    else r+='.+()|{}$'.includes(ch)?`\\${ch}`:ch;}
    return new RegExp(`^${r}$`);};
  const parsed=rules.map((raw)=>{const allow=raw.startsWith('!');const g=path.posix.normalize((allow?raw.slice(1):raw).replace(/^\//,'')).replace(/\/$/,'');
    return{allow,re:re(g),g};});
  const allowed=(rel)=>{const parts=rel.split('/');let inc=true;for(const p of parsed)if(parts.some((_,i)=>p.re.test(parts.slice(0,i+1).join('/'))))inc=p.allow;return inc;};
  // Docker's walk enters an excluded directory only when an exception pattern's text starts with it
  // (moby pkg/archive: strings.HasPrefix(pattern+"/", dir+"/")); a ** in the pattern does not widen that.
  allowed.mayEnter=(dir)=>parsed.some((p)=>p.allow&&`${p.g}/`.startsWith(`${dir}/`));
  return allowed;
}
const esc=(x)=>x.replace(/[.*+?^${}()|[\]\\/]/g,'\\$&');
// The row of TECHNICAL.md's pin table that records each pin, and a pin's value as a row writes it.
const PIN_ROWS:Record<string,string[]>={Node:['NODE_IMAGE'],Python:['PYTHON_IMAGE'],Go:['GO_IMAGE'],'Go for code-graph-rag':['CGR_GO_IMAGE'],'Debian additions':['DEBIAN_SNAPSHOT'],
 'scip-python / scip-typescript':['SCIP_PYTHON_VERSION','SCIP_TYPESCRIPT_VERSION'],'scip-go':['SCIP_GO_VERSION','SCIP_GO_SHA256'],'SCIP decoder':['SCIP_VERSION','SCIP_SHA256'],
 codegraph:['CODEGRAPH_COMMIT'],'code-graph-rag':['CGR_VERSION'],'codebase-memory-mcp':['CBM_VERSION','CBM_SHA256','CBM_PORTABLE_SHA256'],PyCG:['PYCG_COMMIT'],Jelly:['JELLY_COMMIT']};
const pinParts=(v:string)=>v.split('@').map((p)=>p.replace(/^[a-z]+:(?!.*sha256)/,'').replace(/^v(?=\d)/,''));
// The pin rules that read text only: each file through `file`, so a check can also give them an edited copy and see them fail (#131).
function pinRules(file:(f:string)=>string,pins:Record<string,string>){
 const ls=file('Dockerfile').split('\n');
 const readers=['Dockerfile','tools/setup.sh','tools/setup-oracle-tools.sh','tools/fetch-benchmarks.sh','tools/repro.ts'];
 const code=(f)=>file(f).split('\n').filter((l)=>!/^\s*(#|\/\/)/.test(l)).join('\n'); // whole-line comments aside
 // A pin's value written in code, in any case: bounded by digits and dots only, so `v0.6.8`, `cbm_0.6.8` and
 // `rev_147fe29` count and `20.6.8` does not; so does any run of 7 or more leading characters of a commit or
 // checksum (round 3, D1). A version pinned as `v0.2.8` counts without its v too (#131).
 const written=(c,v)=>new RegExp(`(?<![0-9.])${esc(v.replace(/^v(?=\d)/,''))}(?![0-9])`,'i').test(c)||(v.match(/[0-9a-f]{40,64}/g)??[]).some((h)=>new RegExp(`(?<![0-9a-f])${h.slice(0,7)}`,'i').test(c));
 // A pin's name appears only where it is read, and each file has its own way (#131): `ARG K`, `$K` or `${K}` in the
 // Dockerfile, `pin K` or `--get K` in the scripts (`$K` there is the caller's environment), `readPins().K` in repro.ts.
 // Any other mention, an assignment in any form or a `${K:-…}` default, fails (round 3, D5).
 const reads=(f,k)=>new RegExp(f==='Dockerfile'?`\\$\\{${k}\\}|\\$${k}(?![\\w{])|^ARG ${k}$`:f.endsWith('.ts')?`\\breadPins\\(\\)\\.${k}\\b`:`\\bpin ${k}\\b|--get ${k}\\b`,'gm');
 for(const f of readers){const c=code(f);
  assert.deepEqual(c.match(/(?<![0-9a-f])[0-9a-f]{40}(?:[0-9a-f]{24})?(?![0-9a-f])/gi)??[],[],`${f} writes a commit or checksum itself; put it in pins.env`);
  // nothing sources pins.env: the scripts read single pins with tools/pins-args --get (round 3, D2)
  assert(!/(^|[\s;&|])(\.|source)\s+\S*pins\.env/m.test(c),`${f} sources pins.env; read single pins with tools/pins-args --get`);
  for(const [k,v] of Object.entries(pins)){assert(!written(c,v),`${f} writes ${k}'s value itself; read it from pins.env`);
   assert(!new RegExp(`\\b${k}\\b`).test(c.replace(reads(f,k),'')),`${f} names ${k} other than to read it; only pins.env sets it`);}}
 // every pin is read somewhere
 for(const k of Object.keys(pins))assert(readers.flatMap((f)=>[...code(f).matchAll(reads(f,k))]).some((m)=>!m[0].startsWith('ARG ')),`pins.env ${k} is read by nothing`);
 // The Dockerfile: every FROM takes its image from an ARG; every ARG is a pin, declared before each use in its
 // stage (a FROM's before the first FROM), and used.
 const froms=ls.flatMap((l,i)=>/^FROM\s/i.test(l)?[i]:[]);const last=froms[froms.length-1];
 for(const i of froms)assert.match(ls[i],/^FROM --platform=linux\/amd64 \$\{[A-Z0-9_]+\}( AS \w+)?$/,`Dockerfile: ${ls[i]}`);
 const args=ls.flatMap((l)=>/^ARG [A-Z0-9_]+$/.test(l)?[l.slice(4)]:[]);assert(args.length>10,'Dockerfile declares its pins as ARGs');
 for(const a of args)assert(a in pins,`Dockerfile ARG ${a} is not in pins.env`);
 ls.forEach((l,i)=>{if(/^ARG /.test(l))return;for(const k of Object.keys(pins)){if(!new RegExp(`\\$\\{?${k}\\b`).test(l))continue;
  const from=froms.filter((x)=>x<=i).pop()??-1;
  assert((i===from?ls.slice(0,froms[0]):ls.slice(from+1,i)).includes(`ARG ${k}`),`Dockerfile line ${i+1} uses ${k} without declaring ARG ${k} before ${i===from?'the first FROM':'it in its stage'}`);}});
 // The build checks its pins: COPY of both files, then exactly this RUN, an instruction of its own so no later line
 // can discard its status, right below the COPY so no earlier line can continue into it (#131), every ARG before it, and every FROM's ARG redeclared in the final stage so the check compares it (round 2, C1; round 3, D3).
 const cp=ls.indexOf('COPY pins.env tools/pins-args /opt/pins/');const ck=ls.indexOf('RUN /opt/pins/pins-args --check /opt/pins/pins.env');
 assert(cp>last&&ck===cp+1&&ls.filter((l)=>!l.startsWith('#')&&l.includes('pins-args --check')).length===1,'Dockerfile: the pins check is `COPY pins.env tools/pins-args /opt/pins/` and, on the very next line, `RUN /opt/pins/pins-args --check /opt/pins/pins.env`, once, in the final stage');
 ls.forEach((l,i)=>{if(/^ARG /.test(l))assert(i<ck,`Dockerfile: ${l} comes after the pins check, which then cannot see it`);});
 for(const i of froms){const a=/\$\{([A-Z0-9_]+)\}/.exec(ls[i])[1];assert(ls.slice(last+1,ck).includes(`ARG ${a}`),`Dockerfile: the final stage does not redeclare ARG ${a}, so the pins check never compares it`);}
 // TECHNICAL.md's pin table: each pin's value (a version without its v, an image's tag and digest) is in the Pin cell
 // of its own row (PIN_ROWS, #131), bounded as above, and every commit or checksum in a row is one of its pins'
 // (round 1, P6; round 3, D4)
 {const t=file('TECHNICAL.md');const i=t.indexOf('| Component | Pin |');assert(i>0,'TECHNICAL.md pin table');
  const rows=t.slice(i,t.indexOf('\n\n',i)).split('\n').slice(2).map((r)=>r.split('|').map((c)=>c.trim()));
  for(const c of Object.keys(PIN_ROWS))assert.equal(rows.filter((r)=>r[1]===c).length,1,`TECHNICAL.md's pin table needs one ${c} row`);
  assert.deepEqual(Object.values(PIN_ROWS).flat().sort(),Object.keys(pins).sort(),'PIN_ROWS names each pin once');
  for(const [,c,cell] of rows){const own=PIN_ROWS[c]??[];
   for(const k of own)for(const part of pinParts(pins[k]))assert(new RegExp(`(?<![0-9.])${esc(part)}(?![0-9])`).test(cell),`TECHNICAL.md's pin table: the ${c} row does not name ${k} (${part})`);
   const vals=own.map((k)=>pins[k]).join(' ');for(const h of cell.match(/(?<![0-9a-f])[0-9a-f]{40}(?:[0-9a-f]{24})?(?![0-9a-f])/g)??[])assert(vals.includes(h),`TECHNICAL.md's pin table: the ${c} row has ${h}, which none of its pins in pins.env is`);}}
}
const write=(f,s)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,s);};
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
// The caller's own code-graph-rag Go settings, CGQA_BUILD and choice of isolation never reach a check, in this process or a run under test (PR #167 G5): each check sets what it needs.
for(const k of ['CGQA_CGR_GO','CGQA_CGR_GOMODCACHE','CGQA_CGR_GO_FRONTEND','CGQA_BUILD','GRAPH_ASSAY_ISOLATION'])delete process.env[k];
const baseEnv: Record<string, string | undefined>={...process.env,XDG_CONFIG_HOME:tmp,XDG_CACHE_HOME:tmp,NODE_NO_WARNINGS:'1',CGQA_TEST_SPEC:SPEC_VERSION};
try{
 const rules=fs.readFileSync(path.join(qa,'.dockerignore'),'utf8').split('\n').filter(s=>s.trim()&&!s.startsWith('#'));
 {const bad=rules.map((r)=>[r,unsupportedRule(r)]).filter(([,why])=>why);
  assert.deepEqual(bad,[],`.dockerignore uses pattern forms repro-test does not emulate (verify them against a real docker build, then extend dockerMatcher): ${bad.map(([r,why])=>`'${r}' (${why})`).join(', ')}`);}
 const allowed=dockerMatcher(rules);
 const context=path.join(tmp,'context');fs.mkdirSync(context);
 const copy=(rel='')=>{for(const e of fs.readdirSync(path.join(qa,rel),{withFileTypes:true})){const f=path.posix.join(rel,e.name);if(e.isDirectory()){if(allowed(f)||allowed.mayEnter(f))copy(f);}else if(e.isFile()&&allowed(f)){const target=path.join(context,f);fs.mkdirSync(path.dirname(target),{recursive:true});fs.copyFileSync(path.join(qa,f),target);}}};copy();
 check('the context emulation follows Docker\'s matcher (#41)',()=>{
  const m=dockerMatcher(['**','!tools/','!a/*.ts','**/.env*','!keep/**']);
  assert.ok(m('tools/x.sh')&&m('tools/sub/y.sh'),'a rule on a parent directory applies to its children');
  assert.ok(!m('.env')&&!m('a/.env.local'),'** matches dot-paths');
  assert.ok(m('a/b.ts')&&!m('a/b/c.ts')&&!m('a/b.js'),'* stays within a segment');
  assert.ok(!m('.docvet.json')&&!m('.github/x.yml'),'root dotfiles stay excluded');
  assert.ok(m('keep/.x/y'),'a later ! rule re-includes under an excluded dot-directory');
  const k=dockerMatcher(['**','!a/**.map','!b/[a-c]*.ts','!lit\\[x\\].txt']);
  // Checked against a real build: of a/x.map, a/.map, a/d/.map and a/d/y.map, Docker sends only a/.map.
  assert.ok(k('a/.map')&&!k('a/x.map'),'** before more pattern is (.*/)?, as moby compiles it (so a/**.map needs a segment named .map)');
  assert.ok(k.mayEnter('a')&&!k.mayEnter('a/d'),'the walk never enters a/d for a/**.map');
  // The repo's .dockerignore stays inside the verified subset; forms outside it are refused by name.
  for(const r of ['**','!lib/**','**/.env*','!oracle/*.sh','!x?.ts','/abs/','!dir/'])assert.equal(unsupportedRule(r),null,r);
  for(const [r,why] of [['!b/[a-c]*.ts','character'],['a\\[x\\]','character'],['**.map','inside a path segment'],['a/**x','inside a path segment'],['p/a^b','character'],['!p/a|b','character'],['../x','..'],['  #x','whitespace'],['! lib/x','character']])
   assert.match(unsupportedRule(r)??'',new RegExp(why),r);
  assert.ok(k('b/a1.ts')&&!k('b/z1.ts'),'[...] is a character class');
  assert.ok(k('lit[x].txt'),'a backslash escapes');
  assert.ok(m.mayEnter('tools')&&m.mayEnter('keep')&&!m.mayEnter('z'),'an excluded directory is entered only when an exception rule leads into it');
 });
 check('as process 1 of a container with a terminal the run refuses to start: Ctrl-C would end the tool there, and not the run (#420)',()=>{
  const image='graph-assay-sandbox:1';if(spawnSync('docker',['image','inspect',image],{stdio:'ignore'}).status!==0){console.log('note: no sandbox image here; not checked');return;}
  const go=(...flags:string[])=>{const r=spawnSync('docker',['run','--rm','--network','none',...flags,'-v',`${fs.realpathSync(process.execPath)}:/node:ro`,'-v',`${path.join(import.meta.dirname,'..')}:/qa:ro`,'-w','/qa',image,'/node','tools/repro.ts','--stage','x'],{encoding:'utf8'});return r.stdout+r.stderr;};
  assert.match(go('-t'),/Error: process 1 of a container with a terminal.*docker run --init/);for(const f of [['-t','--init'],[]])assert.match(go(...f),/Error: --stage: unknown x/,f.join(' '));
 });
 check('no .env file is ever sent, wherever it sits (a re-include never brings one back)',()=>{
  const sent=['.env','.env.local','lib/.env','lib/test/adapters/code-graph-rag/.env','lib/test/adapters/x/sub/.env.test','oracle/test/c/.env','labels/data/.env'].filter((f)=>allowed(f));
  assert.deepEqual(sent,[],`.dockerignore sends ${sent.join(', ')}`);
 });
 check('the record of a corpus\'s settled rows is sent, as a run in the image takes its rows from it (#392)',()=>{
  assert(allowed('corpus/settled/v5.json')&&['corpus','corpus/settled'].every((d)=>allowed(d)||allowed.mayEnter(d)));
 });
 check('only the answer track\'s code and documents are sent from answers/, never a sample, capture or score left there (#334)',()=>{
  const sent=['answers/sample.json','answers/scores/codegraph.json','answers/scratch/x.ts','answers/NOTES.md'].filter((f)=>allowed(f));
  assert.deepEqual(sent,[],`.dockerignore sends ${sent.join(', ')}`);
 });
 check('every tracked file the manifest fingerprints ships in the image, so the no-git fingerprint equals git\'s (F5)',()=>{
  const viaGit=scorers(qa);
  // #334: the answer track's code and the documents its hash check reads; ask.ts, index.ts and the draw run by path, so no import reaches them.
  for(const f of ['answers/ask.ts','answers/capture.ts','answers/index.ts','answers/oracle-dump.ts','answers/pairs-full.ts','answers/sample.ts','answers/sample-v5.ts','answers/score.ts','answers/package.json','answers/PREREGISTRATION.md','answers/PREREGISTRATION-v5.md'])assert(f in viaGit.files,`the scorer fingerprint leaves out ${f}`);
  // Docker sends a file when its rules allow it and each parent directory is allowed or may be entered.
  const shipped=(f)=>{const parts=f.split('/');return allowed(f)&&parts.slice(0,-1).every((_,i)=>{const d=parts.slice(0,i+1).join('/');return allowed(d)||allowed.mayEnter(d);});};
  const dropped=Object.keys(viaGit.files).filter((f)=>!shipped(f));
  assert.deepEqual(dropped,[],`.dockerignore drops tracked files the fingerprint covers: ${dropped.slice(0,5).join(', ')}${dropped.length>5?` (+${dropped.length-5})`:''}`);
  const only=path.join(tmp,'fingerprint-ctx');
  for(const f of Object.keys(viaGit.files)){fs.mkdirSync(path.dirname(path.join(only,f)),{recursive:true});fs.copyFileSync(path.join(qa,f),path.join(only,f));}
  const viaFs=scorers(only);
  assert.equal(viaFs.head,null);
  assert.deepEqual(Object.keys(viaFs.files),Object.keys(viaGit.files));
  assert.equal(viaFs.sha256,viaGit.sha256);
 });
 check('the ENTRYPOINT check accepts only a final stage ending WORKDIR, COPY . ., ["node", "<script>"]',()=>{
  const W='WORKDIR /opt/graph-assay\nCOPY . .\n';
  assert.deepEqual(entrypointScript(`FROM a\n${W}ENTRYPOINT ["node", "tools/repro.ts"]\n`),{script:'tools/repro.ts'});
  // An earlier stage's ENTRYPOINT or COPY never counts (round 3 F1).
  assert.match(entrypointScript(`FROM a AS b\n${W}ENTRYPOINT ["node", "tools/repro.ts"]\nFROM c\nCOPY . /srv\n`).error,/found 0/);
  assert.match(entrypointScript(`FROM a AS b\nENTRYPOINT ["node", "early.ts"]\nFROM c\n${W}`).error,/found 0/);
  assert.match(entrypointScript(`FROM a\n${W}ENTRYPOINT ["node", "a.ts"]\nENTRYPOINT ["node", "b.ts"]\n`).error,/found 2/);
  for(const ep of ['node tools/repro.ts','["node", "/opt/graph-assay/tools/repro.ts"]','["node", "--import", "x.ts", "tools/repro.ts"]','["python3", "x.py"]','["node"]','["node", 1]','["node", "../x.ts"]','["node", "tools/../../x.ts"]'])
   assert.match(entrypointScript(`FROM a\n${W}ENTRYPOINT ${ep}\n`).error,/must be \["node"/,ep);
  // #41: the order of the last three instructions decides where the context lands relative to the script.
  for(const tail of ['COPY . .\nWORKDIR /opt/graph-assay\n','WORKDIR /opt/graph-assay\nCOPY . .\nWORKDIR /elsewhere\n','WORKDIR /srv\nCOPY . .\n','COPY . .\n'])
   assert.match(entrypointScript(`FROM a\n${tail}ENTRYPOINT ["node", "tools/repro.ts"]\n`).error,/must end with WORKDIR/,tail);
  assert.match(entrypointScript(`FROM a\n${W}ENTRYPOINT ["node", "tools/repro.ts"]\nUSER nobody\n`).error,/must end with WORKDIR/);
  // Arguments are matched as written: only keywords are case-insensitive.
  assert.match(entrypointScript(`FROM a\nWORKDIR /OPT/GRAPH-ASSAY\nCOPY . .\nENTRYPOINT ["node", "tools/repro.ts"]\n`).error,/must end with WORKDIR/);
  assert.match(entrypointScript(`FROM a\n${W}ENTRYPOINT ["NODE", "tools/repro.ts"]\n`).error,/must be \["node"/);
  // A comment line never continues, and one inside a continuation is dropped.
  assert.deepEqual(entrypointScript(`FROM a\n# note \\\n${W}ENTRYPOINT ["node", "tools/repro.ts"]\n`),{script:'tools/repro.ts'});
  assert.match(entrypointScript(`FROM a AS b\n${W}ENTRYPOINT ["node", "tools/repro.ts"]\n# x \\\nFROM c\nRUN true\n`).error,/found 0/);
  assert.deepEqual(entrypointScript(`FROM a\nRUN a && \\\n# note\n  b\n${W}ENTRYPOINT ["node", "tools/repro.ts"]\n`),{script:'tools/repro.ts'});
  // Instructions are read as Docker reads them: a continuation line starting `from` is not a stage, keywords in any case.
  assert.deepEqual(entrypointScript(`FROM a\nRUN echo \\\n  from b\nworkdir /opt/graph-assay\ncopy . .\nentrypoint ["node", "tools/repro.ts"]\n`),{script:'tools/repro.ts'});
 });
 check('pins: every pin lives in pins.env; the Dockerfile and the scripts read it and write none themselves (#10)',()=>{
  const pins=readPins();pinRules((f)=>fs.readFileSync(path.join(qa,f),'utf8'),pins);
  // tools/pins-args hands the build exactly pins.env, and --get each value
  const pa=path.join(qa,'tools','pins-args');const run=(a,env={})=>spawnSync(pa,a,{encoding:'utf8',env:{PATH:process.env.PATH,...env}});
  {const r=run([]);assert.equal(r.status,0,r.stderr);assert.deepEqual(r.stdout.trim().split('\n'),Object.entries(pins).map(([k,v])=>`--build-arg ${k}=${v}`));}
  for(const [k,v] of Object.entries(pins))assert.equal(run(['--get',k]).stdout,`${v}\n`);
  assert.match(run(['--get','NO_SUCH_PIN']).stderr,/no pin NO_SUCH_PIN/);
  for(const a of [['--get','PYCG_COMMIT',PINS_FILE,'extra'],['--check',PINS_FILE,'extra'],[PINS_FILE,'extra']]){const r=run(a);assert.equal(r.status,2,a.join(' '));assert.equal(r.stdout,'');assert.match(r.stderr,/usage: pins-args/);}
  // the npm tools and code-graph-rag are locked elsewhere: their versions there agree with pins.env
  const lock=JSON.parse(fs.readFileSync(path.join(qa,'docker','package-lock.json'),'utf8')).packages;
  assert.equal(lock['node_modules/@sourcegraph/scip-typescript'].version,pins.SCIP_TYPESCRIPT_VERSION);assert.equal(lock['node_modules/@sourcegraph/scip-python'].version,pins.SCIP_PYTHON_VERSION);
  assert.match(fs.readFileSync(path.join(qa,'docker','requirements.lock'),'utf8'),new RegExp(`^code-graph-rag\\[treesitter-full\\]==${esc(pins.CGR_VERSION)} `,'m'));
  // the build refuses a build arg that differs from pins.env; every mode refuses a duplicate key, a malformed
  // line, a CR, and a NUL or non-ASCII byte before anything reads the file (round 1, P2, P3; round 2, B1)
  assert.equal(run(['--check',PINS_FILE],{CODEGRAPH_COMMIT:pins.CODEGRAPH_COMMIT}).status,0);
  {const d=run(['--check',PINS_FILE],{CODEGRAPH_COMMIT:'0'.repeat(40)});assert.notEqual(d.status,0);assert.match(d.stderr,/build arg CODEGRAPH_COMMIT/);}
  for(const [n,b,why] of [['dup','A=1\nA=2\n',/set twice/],['sp','A=1\nB=x y\n',/not KEY=value/],['sub','A=1\nB=$(id)\n',/not KEY=value/],['cr','A=1\r\n',/not printable ASCII/],
   ['nul','A=1\n$(id)\0\nB=2\n',/not printable ASCII/],['ff','A=1\nB=$(id) # caf\xff\n',/not printable ASCII/]] as [string,string,RegExp][]){
   const f=path.join(tmp,`${n}-pins.env`);fs.writeFileSync(f,Buffer.from(b,'latin1'));
   for(const a of [[f],['--check',f],['--get','A',f]]){const r=spawnSync(pa,a,{encoding:'utf8',env:{PATH:process.env.PATH,LC_ALL:'C.UTF-8'}});assert.notEqual(r.status,0,`${n} ${a[0]}: ${r.stdout}`);assert.match(r.stderr,why,n);}
   assert.throws(()=>readPins(f),why,n);}
  // the context the image is built from carries pins.env (repro.ts reads it there)
  assert(fs.existsSync(path.join(context,'pins.env')),'Docker context missing pins.env');
 });
 check('pins: each edit that writes or reads a pin around pins.env fails the rules (#131)',()=>{
  const real=(f:string)=>fs.readFileSync(path.join(qa,f),'utf8');const pins=readPins();
  const ck=/^RUN \/opt\/pins\/pins-args --check .*$/m;const run='RUN /opt/pins/pins-args --check /opt/pins/pins.env';
  const edits:[string,string,RegExp,string,RegExp][]=[
   ['the pins check, `|| true` on a continuation line','Dockerfile',ck,`${run} && \\\n    true || true`,/the pins check/],
   ['the pins check, `; true` on a continuation line','Dockerfile',ck,`${run} && \\\n    true; true`,/the pins check/],
   ...([['',''],[' after a blank',' '],[' past a comment','\n# note'],[' past an empty line','\n']].map(([n,gap])=>[`the pins check as another instruction's continuation line${n}`,'Dockerfile',ck,`RUN echo \\${gap}\n${run}`,/the pins check/]) as [string,string,RegExp,string,RegExp][]),
   ['a FROM\'s ARG in the stage before it','Dockerfile',/^ARG CGR_GO_IMAGE\n([^]*?)(?=^FROM .*AS cgrgo$)/m,'$1ARG CGR_GO_IMAGE\n',/uses CGR_GO_IMAGE without declaring ARG CGR_GO_IMAGE before the first FROM/],
   ['a script reading ${K}, the caller\'s environment','tools/fetch-benchmarks.sh',/\$\("\$qa\/tools\/pins-args" --get PYCG_COMMIT\)/,'${PYCG_COMMIT}',/fetch-benchmarks\.sh names PYCG_COMMIT other than to read it/],
   ['a script reading $K','tools/setup.sh',/\$\(pin CGR_VERSION\)/,'$CGR_VERSION',/setup\.sh names CGR_VERSION other than to read it/],
   ['repro.ts reading K from the environment','tools/repro.ts',/readPins\(\)\.PYCG_COMMIT/,'process.env.PYCG_COMMIT',/repro\.ts names PYCG_COMMIT other than to read it/],
   ...(['SCIP_GO_VERSION','SCIP_VERSION'].map((k)=>[`${k} without its v`,'tools/setup-oracle-tools.sh',new RegExp(`\\$\\(pin ${k}\\)`),pins[k].slice(1),new RegExp(`writes ${k}'s value itself`)]) as [string,string,RegExp,string,RegExp][]),
   ...(Object.entries(PIN_ROWS).flatMap(([c,ks])=>ks.map((k)=>[`a stale ${k} in the ${c} row`,'TECHNICAL.md',new RegExp(`^(\\| ${esc(c)} \\| .*?)${esc(pinParts(pins[k])[0])}`,'m'),'$1stale',new RegExp(`the ${esc(c)} row does not name ${k} `)])) as [string,string,RegExp,string,RegExp][]),
  ];
  const passed:string[]=[];
  for(const [name,f,from,to,why] of edits){const edited=real(f).replace(from,to);assert.notEqual(edited,real(f),`${name}: the edit no longer applies`);
   try{pinRules((x)=>x===f?edited:real(x),pins);passed.push(name);}catch(e){if(!why.test(e.message))passed.push(`${name} (failed for another reason: ${e.message})`);}}
  assert.deepEqual(passed,[],'edits the pin rules accept');
 });
 check('Docker: the image runs as uid 1000 and git trusts its codegraph checkout, so the manifest names the commit (#10, #133)',()=>{
  const ls=fs.readFileSync(path.join(qa,'Dockerfile'),'utf8').split('\n').filter((l)=>!l.startsWith('#'));
  const last=ls.findLastIndex((l)=>/^FROM\s/i.test(l));const user=ls.indexOf('USER 1000:1000');
  assert(user>last,'Dockerfile: the final stage runs as USER 1000:1000');
  // the checkout stays root-owned, and git refuses another user's repository: without this, a non-root run
  // records versions.codegraph null (lib/subjects/codegraph.ts version())
  const safe=ls.findIndex((l)=>/^\s*(RUN\s+)?git config --system --add safe\.directory \/opt\/codegraph\s*(&&|$)/.test(l));
  assert(safe>last&&safe<user,'Dockerfile: the final stage runs `git config --system --add safe.directory /opt/codegraph` before USER');
  assert(ls.some((l)=>l.includes('git init -q /opt/codegraph')),'Dockerfile: codegraph is checked out at /opt/codegraph');
  // and the build the adapter asks git about lies in that checkout (lib/subjects/codegraph.ts version())
  assert(ls.some((l)=>/^\s*(ENV\s+)?CODEGRAPH_BUILD=\/opt\/codegraph\//.test(l)),'Dockerfile: CODEGRAPH_BUILD lies under /opt/codegraph/, the directory git trusts');
 });
 check('Docker runtime context includes T3 imports and executes the actual tables CLI',()=>{
  // Every script tools/repro.ts runs in the image, and the package.json markers that make its .ts load as ES modules (#35 review G2).
  for(const f of ['bench/robustness.ts','bench/tables.ts','metamorphic/run.ts','metamorphic/relations.ts','fixtures/replay.mts','benchmarks/pycg.ts','differential/builds.ts','differential/modes.ts','oracle/oracle.ts','oracle/run.sh','oracle/mask.ts',
    'labels/noise.ts','labels/questions.ts','labels/score.ts','labels/strata.ts','labels/protocol.ts','labels/labellers.ts','lib/package.json','oracle/package.json','bench/package.json','metamorphic/package.json','benchmarks/package.json','differential/package.json','labels/package.json','tools/package.json',
    // #41: what the image needs beyond scripts: the Dockerfile's COPY docker/package*.json, and the fixtures replay and T3 read.
    'docker/package.json','docker/package-lock.json'])assert(fs.existsSync(path.join(context,f)),`Docker context missing ${f}`);
  assert(fs.existsSync(path.join(context,'fixtures','oracle-candidates'))&&fs.readdirSync(path.join(context,'fixtures','oracle-candidates')).some((d)=>fs.existsSync(path.join(context,'fixtures','oracle-candidates',d,'expect.json'))),'Docker context has no fixture under fixtures/oracle-candidates/');
  // The image's entry point names a script the context holds (#39 review L1).
  {const ep=entrypointScript(fs.readFileSync(path.join(qa,'Dockerfile'),'utf8'));assert(!ep.error,ep.error);
   // A file, not a directory (round 3 F2).
   assert(fs.statSync(path.join(context,ep.script),{throwIfNoEntry:false})?.isFile(),`Docker ENTRYPOINT script ${ep.script} missing from the context`);}
  // The real noise step verifies the pinned labelling protocol inside the image's file set (SPEC §9).
  {const d=path.join(context,'labels','data');const samples=fs.readdirSync(d).sort().flatMap(x=>[path.join(d,x,'items.jsonl'),path.join(d,x)]);
   const r=spawnSync(process.execPath,[path.join(context,'labels','noise.ts'),...samples,'--protocol',path.join(context,'labels','protocol.json'),'--json',path.join(tmp,'noise-context.json')],{encoding:'utf8'});
   assert.equal(r.status,0,`noise --protocol in the Docker context: ${r.stderr}`);}
  // The answer track's draw and its frozen files, checked with only what the image holds (#334).
  {const r=spawnSync(process.execPath,[path.join(context,'answers','sample-test.ts')],{cwd:context,encoding:'utf8',env:baseEnv});
   assert.equal(r.status,0,`answers/sample-test.ts in the Docker context: ${r.stderr}`);assert.match(r.stdout,/\d+ frozen files match their sha256/);
   assert(fs.existsSync(path.join(context,'answers','SCORING.md')),'Docker context missing answers/SCORING.md');}
  const r=spawnSync(process.execPath,[path.join(context,'bench/tables.ts')],{encoding:'utf8',env:{...baseEnv,ORACLE_WORK:path.join(tmp,'no-oracle')}});
  assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/T3 robustness/);
 });
 const bin=path.join(tmp,'bin');fs.mkdirSync(bin);
 const shim=(name,code)=>{const f=path.join(bin,name);write(f,`#!${process.execPath}\n${code}\n`);fs.chmodSync(f,0o755);};
 shim('unshare','process.exit(17);');
 const run=(root,out,extra={})=>spawnSync(process.execPath,[path.join(root,'tools/repro.ts'),'--repo','mux','--out',out],{cwd:root,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,...extra}});
 check('manifest fingerprints the real repeat comparator before any external command',()=>{
  const out=path.join(tmp,'init');const r=run(qa,out);assert.equal(r.status,1);const m=read(path.join(out,'manifest.json'));
  const expected=createHash('sha256').update(fs.readFileSync(path.join(qa,'differential/modes.ts'))).digest('hex');
  assert.equal(m.files['differential/modes.ts'],expected,'repeat comparator missing from scorer provenance');
  // Its package.json decides how it loads, as lib/manifest.ts's scorer hash already records (#35 review G1).
  assert.equal(m.files['differential/package.json'],createHash('sha256').update(fs.readFileSync(path.join(qa,'differential/package.json'))).digest('hex'),'differential/package.json missing from scorer provenance');
  // tools/package.json decides how the entry point loads (#39 review L2).
  assert.equal(m.files['tools/package.json'],createHash('sha256').update(fs.readFileSync(path.join(qa,'tools/package.json'))).digest('hex'),'tools/package.json (the entry point\'s module marker) missing from the repro manifest');
  assert.equal(m.files['tools/repro-host.ts'],createHash('sha256').update(fs.readFileSync(path.join(qa,'tools/repro-host.ts'))).digest('hex'),'the host script (#388) missing from the hashes the finish compares');
  // Every file a scoring script or the entry point loads, with its package.json (#41: differential/builds.ts was missing).
  {const missing=importClosure([...SCORING_ENTRIES,'tools/repro.ts']).filter(f=>!(f in m.files));assert.deepEqual(missing,[],`repro manifest leaves out: ${missing.join(', ')}`);}assert.equal(m.status,'failed');assert.match(m.error,/namespace-check/);
 });
 check('an output directory the run cannot write fails before anything runs, with the mount and --user to use (#131)',()=>{
  if(process.getuid?.()===0){console.log('note: running as root, which writes anywhere; the output hint is not checked');return;}
  const ro=path.join(tmp,'read-only');fs.mkdirSync(ro,{mode:0o555});
  for(const out of [ro,path.join(ro,'new')]){const r=run(qa,out);assert.equal(r.status,1,r.stdout);
   assert(r.stderr.includes(`Output ${out} is not writable by uid ${process.getuid?.()} (EACCES)`)&&r.stderr.includes('--user "$(id -u):$(id -g)"'),r.stderr);}
  assert.deepEqual(fs.readdirSync(ro),[]);
 });
 check('--split heldout needs --publish; the usage names every corpus repo; the split is recorded',()=>{
  const go=(argv)=>spawnSync(process.execPath,[path.join(qa,'tools/repro.ts'),...argv],{cwd:qa,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`}});
  const refused=go(['--split','heldout','--repo','httpx','--out',path.join(tmp,'held-refused')]);
  assert.notEqual(refused.status,0);assert.match(refused.stderr,/reserved for publication.*--publish/s);assert(!fs.existsSync(path.join(tmp,'held-refused')),'a refused run must not create its output');
  // With --publish it passes parsing and reaches the (shimmed, failing) namespace check; no reproduction runs.
  const out=path.join(tmp,'held-ok');const ok=go(['--split','heldout','--publish','--repo','httpx','--out',out]);
  assert.equal(ok.status,1,ok.stdout+ok.stderr);const m=read(path.join(out,'manifest.json'));
  assert.match(m.error,/namespace-check/);assert.equal(m.split,'heldout');assert.equal(m.publish,true);assert.deepEqual(m.repos.map(r=>r.name),['httpx']);
  // A dev repo is not in the held-out split; --publish does not change the dev split.
  assert.match(go(['--split','heldout','--publish','--repo','mux','--out',path.join(tmp,'h2')]).stderr,/Unknown heldout repo: mux/);
  // --publish without --split heldout is refused, so a dev manifest never claims a publication run (#53 review L1).
  for(const argv of [['--split','dev','--repo','mux','--publish'],['--publish','--repo','mux']]){const o=path.join(tmp,'dev-pub');const r=go([...argv,'--out',o]);
   assert.notEqual(r.status,0);assert.match(r.stderr,/--publish applies only to --split heldout/,argv.join(' '));assert(!fs.existsSync(o),'a refused run must not create its output');}
  const devPlain=path.join(tmp,'dev-plain');const dp=go(['--repo','mux','--out',devPlain]);assert.equal(dp.status,1,dp.stdout+dp.stderr);const dm=read(path.join(devPlain,'manifest.json'));assert.equal(dm.split,'dev');assert.equal(dm.publish,false);
  {const b=go(['--split','bogus']);assert.notEqual(b.status,0);assert.match(b.stderr,/Unknown split/);}
  // #58: a bare flag never stands in for a value, so `--split --publish heldout` is refused, not read as a held-out publish run.
  {const o=path.join(tmp,'flag-as-value');const r=go(['--split','--publish','heldout','--repo','httpx','--out',o]);
   assert.notEqual(r.status,0);assert.match(r.stderr,/usage: tools\/repro\.ts/);assert(!fs.existsSync(o),'a refused run must not create its output');}
  // #109, SPEC v8.0: --subjects defaults to the four canonical subjects; held-out takes no other set (the published 2026-12 pair
  // included: one blind run measures all four), and a bad set is refused before anything is created.
  for(const [argv,why]of [[['--split','heldout','--publish','--repo','httpx','--subjects','codegraph,code-graph-rag,codebase-memory-mcp'],/canonical subjects only, all of them/],[['--split','heldout','--publish','--subjects','codegraph'],/canonical subjects only/],
   [['--split','heldout','--publish','--repo','httpx','--subjects','codegraph,code-graph-rag'],/canonical subjects only, all of them \(codegraph, code-graph-rag, codebase-memory-mcp, code-review-graph\); got: codegraph, code-graph-rag \(the published SPEC v7\.0 run of codegraph and code-graph-rag reproduces from the results-2026-12 tag\)/],
   [['--repo','mux','--subjects','codegraph,nope'],/unknown nope/],[['--repo','mux','--subjects','codegraph,code-graph-rag,codegraphcontext'],/unknown codegraphcontext/],[['--repo','mux','--subjects','codegraph,codegraph'],/empty or repeated/],[['--repo','mux','--subjects',','],/empty or repeated/],
   // the tables' noise gate reads both canonical runs, so a set without them would fail only after every index
   [['--repo','mux','--subjects','codebase-memory-mcp,code-review-graph'],/must include codegraph, code-graph-rag/],[['--repo','mux','--subjects','codegraph'],/must include code-graph-rag/]] as [string[],RegExp][]){
   const o=path.join(tmp,'subj-refused');const r=go([...argv,'--out',o]);assert.notEqual(r.status,0,argv.join(' '));assert.match(r.stderr,why,argv.join(' '));assert(!fs.existsSync(o),'a refused run must not create its output');}
  assert.deepEqual(Object.keys(dm.adapters),['codegraph','code-graph-rag','codebase-memory-mcp','code-review-graph']);assert.equal(dm.canonical,true);for(const h of Object.values(dm.adapters))assert.match(String(h),/^[0-9a-f]{64}$/);
  assert.equal(dm.spec,SPEC_VERSION);
  // fewer subjects on dev: a development run (the noise gate's two are still required)
  {const o=path.join(tmp,'two');go(['--repo','mux','--subjects','codegraph,code-graph-rag','--out',o]);const m2=read(path.join(o,'manifest.json'));
   assert.equal(m2.canonical,false);assert.deepEqual(Object.keys(m2.adapters),['codegraph','code-graph-rag']);}
  // Every npm corpus entry has the frozen lock the image installs from, and a missing one fails before anything is fetched (#53 review H1).
  for(const r of readRepos(CORPUS).filter(r=>r.setup==='npm'))assert(fs.existsSync(path.join(qa,'docker',`${r.name}-package-lock.json`)),`docker/${r.name}-package-lock.json missing`);
    const help=go(['--help']);assert.equal(help.status,0);for(const name of ['mux','requests','httpx','cobra','got'])assert.match(help.stdout,new RegExp(name),`usage lacks ${name}`);
  // #58: --help says which split each repo is in.
  for(const sp of ['dev','heldout']){const line=new RegExp(`${sp}: ([^;\\]\\n]*)`).exec(help.stdout)?.[1]??'';
   assert.deepEqual(line.split('|').sort(),readRepos(CORPUS,sp).map(r=>r.name).sort(),`--help ${sp} list`);}
 });
 // the isolation of the real adapters' version reads: it runs what it is given
 shim('unshare',`const r=require('node:child_process').spawnSync(process.argv[3],process.argv.slice(4),{stdio:'inherit'});process.exit(r.status??1);`);
 // CGQA_TEST_GOMODS (JSON path -> text): the files a shimmed `git init` leaves in the repo, so a Go repo has go.mod files (#149).
 // CGQA_TEST_GIT_FAIL: \`git -C <dir> rev-parse\` (the codegraph adapter's version read) fails with that text, exit 128 (#138).
 shim('git',`const fs=require('node:fs'),path=require('node:path');if(process.env.CGQA_TEST_GIT_FAIL&&process.argv.includes('rev-parse')){console.error(process.env.CGQA_TEST_GIT_FAIL);process.exit(128);}if(process.argv.includes('rev-parse'))console.log('a'.repeat(40));
 // CGQA_TEST_GIT_FETCH (JSON: directory name -> what git says): that repository's fetch fails, each try logged to CGQA_TEST_GITLOG. CGQA_TEST_TRACKED (JSON: directory name -> path -> text): the files a checkout holds and ls-files lists (#108).
 {const C=process.argv.indexOf('-C'),at=C<0?process.cwd():process.argv[C+1],here=path.basename(at),why=JSON.parse(process.env.CGQA_TEST_GIT_FETCH||'{}')[here],tracked=JSON.parse(process.env.CGQA_TEST_TRACKED||'{}')[here]??{};
  if(process.argv.includes('fetch')&&why){fs.appendFileSync(process.env.CGQA_TEST_GITLOG,here+'\\n');console.error(why);process.exit(128);}
  if(process.argv.includes('checkout'))for(const [p,c] of Object.entries(tracked)){fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,c);}
  if(process.argv.includes('rm'))for(const f of fs.readFileSync(0,'utf8').split('\\0').filter(Boolean))fs.rmSync(path.join(at,f));
  if(process.argv.includes('ls-files'))process.stdout.write(Object.keys(tracked).map(f=>f+'\\0').join(''));}
 if(process.argv.includes('init')){fs.mkdirSync('.git',{recursive:true});
 for(const [p,c] of Object.entries(JSON.parse(process.env.CGQA_TEST_GOMODS||'{}'))){fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,c);}}`);
 // go: records each call (CGQA_TEST_GOLOG) with the cwd's go.mod and whether the parent directory holds one (a \`replace x => ../\` target), then succeeds.
 shim('go',`const fs=require('node:fs');if(process.env.CGQA_TEST_GOLOG)fs.appendFileSync(process.env.CGQA_TEST_GOLOG,JSON.stringify({argv:process.argv.slice(2),mod:fs.existsSync('go.mod')?fs.readFileSync('go.mod','utf8'):null,sum:fs.existsSync('go.sum'),parentMod:fs.existsSync('../go.mod'),cache:process.env.GOMODCACHE,work:process.env.GOWORK,flags:process.env.GOFLAGS})+'\\n');if(fs.existsSync('go.mod')){const m=fs.readFileSync('go.mod','utf8');if(m.includes('FAIL')||(process.env.CGQA_TEST_GONET==='down'&&process.argv.includes('download')))process.exit(1);for(const x of m.matchAll(/=>\\s*(\\.\\S*)/g))if(!fs.existsSync(require('node:path').join(x[1],'go.mod')))process.exit(1);}`);
 // bash (oracle/run.sh): CGQA_TEST_BUILDLOG records the CGQA_BUILD, ORACLE_STEP, scorer's limit or folder for the indexers each run.sh call sees (#162, #388, #263).
 shim('bash',`const fs=require('node:fs'),path=require('node:path');const args=process.argv.slice(2);if(args[0]!=='oracle/run.sh')process.exit(9);
 // the fetch of a repository's Go modules, before the reference; 'nomodules': one never comes, and the reference finds 150 calls without it
 const given=JSON.parse(process.env.CGQA_TEST_REFERENCE||'{}')[args[1]];if(process.env.CGQA_GO_MODULES==='fetch')process.exit(given==='nomodules'?3:0);
 const subject=process.env.CGQA_SUBJECT;if(process.env.CGQA_TEST_BUILDLOG)fs.appendFileSync(process.env.CGQA_TEST_BUILDLOG,JSON.stringify({subject,one:process.env.GRAPH_ASSAY_ONE_CONTAINER,build:process.env.CGQA_BUILD??process.env.ORACLE_STEP??process.env.ORACLE_SCORE_SECONDS??process.env.ORACLE_SCORE_HEAP??process.env.GRAPH_ASSAY_INDEX_RO??null})+'\\n');const work=path.join(process.env.ORACLE_WORK,'w-'+args[1]+(subject==='codegraph'?'':subject==='none'?'-reference':'-'+subject));
 // CGQA_TEST_RUNLOG: each run.sh call, in order. CGQA_TEST_REFERENCE (JSON: repo -> what the reference does): 'fail' exits 3, 'hang' never ends, 'hang-once' only the first time, 'disk' exits 1, a number is how many calls outside tests it finds (#108).
 if(process.env.CGQA_TEST_RUNLOG)fs.appendFileSync(process.env.CGQA_TEST_RUNLOG,JSON.stringify({repo:args[1],subject,lang:args[3],exclude:process.env.ORACLE_EXCLUDE,modules:process.env.ORACLE_GOMODCACHE})+'\\n');
 let how=subject==='none'?given:undefined;if(how==='nomodules')how=150;const again=fs.existsSync(work);fs.mkdirSync(work,{recursive:true});
 if(how==='fail'){console.log(args[1]+': scip-go FAILED');console.log('  no packages');process.exit(3);}if(how==='disk'){console.error('No space left on device');process.exit(1);}
 if(how==='stubborn'){process.on('SIGTERM',()=>{});require('node:child_process').spawnSync('/bin/sh',['-c','trap "kill -9 0" TERM; while :; do sleep 0.1; done']);process.exit(9);}
 if(how==='hang'||(how==='hang-once'&&!again)){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000);process.exit(9);}
 // CGQA_TEST_MASKED: the paths (|-separated) run.sh's masking step removed (#169); CGQA_TEST_MASKED_ONLY: only that subject removed them.
 const masked=(process.env.CGQA_TEST_MASKED&&(!process.env.CGQA_TEST_MASKED_ONLY||process.env.CGQA_TEST_MASKED_ONLY===subject))?process.env.CGQA_TEST_MASKED.split('|'):[];fs.writeFileSync(path.join(work,'masked.txt'),masked.map(f=>JSON.stringify(f)+'\\n').join(''));
 for(const [name,buckets]of[['out.json',{'ok|calls':1}],['out-missing.json',{'missing|found|go':1}]]){const calls=typeof how==='number'&&name==='out-missing.json'?how:0;
  fs.writeFileSync(path.join(work,name),JSON.stringify({total:1,buckets:calls?{'missing|found|go':calls+7}:typeof how==='number'?{}:buckets,groups:{},sites:Array.from({length:calls?calls+7:0},(_,i)=>({site:(i<calls?'a.go:':'a_test.go:')+(i+1),key:'missing|found|go'})),adapterSha256:'a'.repeat(64),spec:process.env.CGQA_TEST_SPEC}));}`);
 shim('node',`const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');const a=process.argv.slice(2),script=a[0];
 // CGQA_TEST_VERSIONS_STDERR: the versions step writes this to stderr first, as Node's ExperimentalWarning does on a host (#162).
 if(script==='-e'&&process.env.CGQA_TEST_VERSIONS_STDERR)console.error(process.env.CGQA_TEST_VERSIONS_STDERR);
 // CGQA_TEST_VERSIONS_FAIL: the versions step prints that to stdout and exits 3 (#165: a failure points at the step's stdout file).
 if(script==='-e'&&process.env.CGQA_TEST_VERSIONS_FAIL){console.log(process.env.CGQA_TEST_VERSIONS_FAIL);process.exit(3);}
 if(script==='-e'&&process.env.CGQA_TEST_REAL_VERSIONS){const r=cp.spawnSync(process.execPath,a,{stdio:'inherit',env:process.env});process.exit(r.status??1);}
 if(script==='-e'){console.log(JSON.stringify({codegraph:'test',cgr:'test',cbm:'test',crg:'test',tools:{}}));process.exit(0);}
 if(script==='bench/tables.ts'){const r=cp.spawnSync(process.execPath,[path.resolve(script),...a.slice(1)],{stdio:'inherit',env:process.env});process.exit(r.status??1);}
 // The answer stage (#334): CGQA_TEST_STAGELOG gets its arguments and the manifest as the stage finds it. CGQA_TEST_STAGE: 'real' runs the real one; 'failed' ends as a
 // failed stage does; 'killed' dies midway; 'none' exits 0 and writes no stage.json; 'blocked' leaves the manifest unwritable, as a full disk does.
 if(script==='answers/stage.ts'){const how=process.env.CGQA_TEST_STAGE??'complete';if(process.env.CGQA_TEST_STAGELOG)fs.appendFileSync(process.env.CGQA_TEST_STAGELOG,JSON.stringify({args:a.slice(1),manifest:JSON.parse(fs.readFileSync(path.join(a[1],'manifest.json'),'utf8'))})+'\\n');
  if(how==='real'){const r=cp.spawnSync(process.execPath,[path.resolve(script),...a.slice(1)],{stdio:'inherit',env:process.env});process.exit(r.status??1);}
  if(how==='none')process.exit(0);if(how==='blocked')fs.mkdirSync(path.join(a[1],'manifest.json.tmp'));
  const f=path.join(a[1],'answers','stage.json');fs.mkdirSync(path.dirname(f));fs.writeFileSync(f,JSON.stringify(how==='failed'?{status:'failed',error:'index-codegraph-mux: no index.json'}:{status:how==='killed'?'running':'complete'}));
  if(how==='killed')process.kill(process.pid,'SIGKILL');process.exit(how==='failed'?1:0);}
 const output=a[a.indexOf('--json')+1],subject=a.includes('--subject')?a[a.indexOf('--subject')+1]:'codegraph';let data;
 if(script==='fixtures/replay.mts')data={spec:process.env.CGQA_TEST_SPEC,subject,adapterSha256:'a'.repeat(64),results:[{name:'f',verdict:'FIXED'}],canaries:a.includes('--canary')?{f:{status:'PASS'}}:null};
 else if(script==='benchmarks/pycg.ts'&&process.env.CGQA_TEST_PYCGLOG&&fs.appendFileSync(process.env.CGQA_TEST_PYCGLOG,process.env.PYCG_DIR)===null)process.exit(9);
 else if(script==='benchmarks/pycg.ts')data={spec:process.env.CGQA_TEST_SPEC,subject,adapterSha256:'a'.repeat(64),snippets:1,only:[],results:[{name:'x',hit:1}],categories:{x:{expected:1,hit:1,extra:0}}};
 else if(script==='metamorphic/run.ts'){const status=Number(process.env.CGQA_T3_REPRO_STATUS??1);data=['decoy','shift','repeat'].map(relation=>({seed:'f',relation,subject,adapterSha256:'a'.repeat(64),challengeSha256:'b'.repeat(64),byteIdentical:relation==='repeat'?true:undefined,diffs:{LOST:status===1&&relation==='decoy'?['changed']:[]},...(status===2?{error:'synthetic index failure'}:{})}));const bad=process.env.CGQA_T3_BAD;if(bad==='drop:'+subject)data.pop();if(bad==='challenge:'+subject)data[0].challengeSha256='c'.repeat(64);fs.writeFileSync(output,JSON.stringify(data));process.exit(status);}
 else if(script==='labels/noise.ts')data={table:{},labellers:[],protocol:a.includes('--protocol')?{sha256:'0'.repeat(64),name:'test',promptTemplateSha256:'0'.repeat(64),labellers:{}}:null};else process.exit(9);
 fs.writeFileSync(output,JSON.stringify(data));`);
 // #58: npm ci gets exactly the frozen lock for its repo; CGQA_NPM_FAIL makes it fail.
 baseEnv.CGQA_TEST_LOCKS=path.join(context,'docker');
 shim('npm',`const fs=require('node:fs'),path=require('node:path');if(process.env.CGQA_NPM_FAIL)process.exit(1);
 const frozen=path.join(process.env.CGQA_TEST_LOCKS,path.basename(process.cwd())+'-package-lock.json');
 // --git=git: the repository's .npmrc can name another program
 if(process.argv[2]!=='ci'||!process.argv.includes('--git=git')||!fs.existsSync('package-lock.json')||!fs.readFileSync('package-lock.json').equals(fs.readFileSync(frozen)))process.exit(9);`);
 check('#138: a subject whose version cannot be read fails a canonical or publish run before indexing, with the reason; a development run records it and goes on',()=>{
  // The real adapters read the versions here (CGQA_TEST_REAL_VERSIONS): codegraph through the shimmed failing git, code-graph-rag through a stub build.
  const subj=path.join(tmp,'subjects138');const cgr=path.join(subj,'cgr/venv/bin/cgr');write(cgr,`#!${process.execPath}\nconsole.log('cgr 0.7.180');`);fs.chmodSync(cgr,0o755);
  // stubs for the other two canonical subjects (SPEC v8): each prints a version unless a `<stub>.broken` file sits beside it (the adapters give the tool a minimal env, so a marker file, not an env var)
  const stub=(rel:string,v:string)=>{const f=path.join(subj,rel);write(f,`#!${process.execPath}\nif(require('node:fs').existsSync(__filename+'.broken')){console.error('stub: cannot run');process.exit(3);}console.log('${v}');`);fs.chmodSync(f,0o755);return f;};
  const cbmStub=stub('codebase-memory-mcp/codebase-memory-mcp','codebase-memory-mcp 0.6.8'),crgStub=stub('code-review-graph/venv/bin/code-review-graph','code-review-graph 2.4.0');
  const dubious=['fatal: detected dubious ownership in repository at \'/opt/codegraph\'','','To add an exception for this directory, call:','','\tgit config --global --add safe.directory /opt/codegraph'].join('\n');
  const env={...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0',CGQA_TEST_REAL_VERSIONS:'1',CGQA_SUBJECTS:subj,CODEGRAPH_BUILD:'/opt/codegraph/dist/bin/codegraph.js',CGQA_TEST_GIT_FAIL:dubious};
  const go=(argv,out,e=env)=>spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),...argv,'--out',out],{cwd:context,encoding:'utf8',env:e});
  for(const [argv,name]of [[['--repo','mux'],'v138-canonical'],[['--split','heldout','--publish','--repo','httpx'],'v138-publish']] as [string[],string][]){
   const out=path.join(tmp,name);const r=go(argv,out);assert.notEqual(r.status,0,`${name}: ${r.stdout}${r.stderr}`);const m=read(path.join(out,'manifest.json'));
   assert.equal(m.status,'failed');assert.match(m.error,/codegraph/);assert.match(m.error,/exit 128/);assert.match(m.error,/detected dubious ownership/,name);assert.doesNotMatch(m.error,/code-graph-rag|cgr \(/,'the subject that read fine is not blamed');
   assert.match(r.stderr,/detected dubious ownership/);assert.equal(m.versions?.codegraph??null,null,'the unreadable subject is not recorded as having a version');
   assert(!fs.existsSync(path.join(out,'repos'))||!fs.readdirSync(path.join(out,'repos')).length,`${name}: nothing is fetched or indexed once a version is missing`);}
  // N2: with cbm's or crg's version unreadable a canonical run fails naming that subject (and only it); the stub's exit and stderr are in the reason
  for(const [bad,stubFile,other]of [['cbm',cbmStub,'crg'],['crg',crgStub,'cbm']]){
   fs.writeFileSync(stubFile+'.broken','');const out=path.join(tmp,`v138-${bad}`);const r=go(['--repo','mux'],out,{...env,CGQA_TEST_GIT_FAIL:''});
   assert.notEqual(r.status,0,r.stdout+r.stderr);const m=read(path.join(out,'manifest.json'));assert.equal(m.status,'failed');
   assert.match(m.error,new RegExp(`no version for ${bad} \\(.*--version: exit 3: stub: cannot run`),bad);assert.doesNotMatch(m.error,new RegExp(`\\b${other} \\(`),`${other} read fine`);
   fs.rmSync(stubFile+'.broken');}
  // N1: git's real message is five lines; the headline survives the tail, with the hint's last lines
  {const m=read(path.join(tmp,'v138-canonical/manifest.json'));assert.match(m.error,/fatal: detected dubious ownership/);assert.match(m.error,/safe\.directory \/opt\/codegraph/);assert.doesNotMatch(m.error,/\n\n/);}
  // N4: with CODEGRAPH_BUILD unset, the build is lib/config.ts's codegraphBuild, the source oracle/run.sh reads, and the message names its directory
  {const out=path.join(tmp,'v138-config');const r=go(['--repo','mux'],out,{...env,CODEGRAPH_BUILD:undefined});assert.notEqual(r.status,0,r.stdout+r.stderr);
   assert.match(read(path.join(out,'manifest.json')).error,/git -C \S*subjects\/codegraph\/dist\/bin rev-parse HEAD.*detected dubious ownership/s);}
  // N5: CGQA_CGR_GO set to a toolchain whose go cannot run fails a canonical run with the reason, records it in a dev run; unset stays null with no error
  // (#165: CGQA_CGR_GOMODCACHE is set too: CGQA_CGR_GO alone cannot index, and the run now refuses it before fetching)
  {const bad=path.join(tmp,'nogo');fs.mkdirSync(bad,{recursive:true});const e5={...env,CGQA_TEST_GIT_FAIL:'',CGQA_CGR_GO:bad,CGQA_CGR_GOMODCACHE:path.join(tmp,'gomod138')};
   const out=path.join(tmp,'v138-go');const r=go(['--repo','mux'],out,e5);assert.notEqual(r.status,0,r.stdout+r.stderr);const m=read(path.join(out,'manifest.json'));
   assert.equal(m.status,'failed');assert.match(m.error,/cgrGo \(.*bin\/go version: .*ENOENT/);
   const o2=path.join(tmp,'v138-go-dev');const d=go(['--repo','mux','--subjects','codegraph,code-graph-rag,code-review-graph'],o2,e5);assert.equal(d.status,0,d.stdout+d.stderr);
   assert.match(read(path.join(o2,'manifest.json')).versionErrors.cgrGo,/ENOENT/);}
  // a healthy git still completes the canonical run, so the failure above is the version check and nothing else
  {const out=path.join(tmp,'v138-ok');const r=go(['--repo','mux'],out,{...env,CGQA_TEST_GIT_FAIL:''});assert.equal(r.status,0,r.stdout+r.stderr);assert.equal(read(path.join(out,"manifest.json")).versionErrors,undefined);}
  // A development run (another subject added) records the reason, warns and completes.
  {const out=path.join(tmp,'v138-dev');const r=go(['--repo','mux','--subjects','codegraph,code-graph-rag,code-review-graph'],out);assert.equal(r.status,0,r.stdout+r.stderr);
   const m=read(path.join(out,'manifest.json'));assert.equal(m.status,'complete');assert.equal(m.canonical,false);assert.equal(m.versions.codegraph,null);assert.equal(m.versions.cgr,'0.7.180');
   assert.match(m.versionErrors.codegraph,/exit 128.*detected dubious ownership/);assert(!('cgr' in m.versionErrors));assert.match(r.stderr,/warning: no version for codegraph .*detected dubious ownership/);}
 });
 check('#162: the versions step parses stdout only, and the version read is of the build run.sh indexes',()=>{
  const subj=path.join(tmp,'subjects162');const cgr=path.join(subj,'cgr/venv/bin/cgr');write(cgr,`#!${process.execPath}\nconsole.log('cgr 0.7.180');`);fs.chmodSync(cgr,0o755);
  for(const [rel,v] of [['codebase-memory-mcp/codebase-memory-mcp','codebase-memory-mcp 0.6.8'],['code-review-graph/venv/bin/code-review-graph','code-review-graph 2.4.0']]){const f=path.join(subj,rel);write(f,`#!${process.execPath}\nconsole.log('${v}');`);fs.chmodSync(f,0o755);}
  const buildLog=path.join(tmp,'builds162.jsonl');
  // A host run: no NODE_NO_WARNINGS (the real adapters' import warns on Node 22), a warning on stderr, and CGQA_BUILD left in the environment.
  const env={...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0',CGQA_TEST_REAL_VERSIONS:'1',CGQA_SUBJECTS:subj,CODEGRAPH_BUILD:'/opt/codegraph/dist/bin/codegraph.js',
   NODE_NO_WARNINGS:undefined,CGQA_TEST_VERSIONS_STDERR:'(node:1) ExperimentalWarning: SQLite is an experimental feature and might change at any time',
   CGQA_BUILD:path.join(tmp,'some-other-build'),ORACLE_STEP:'score',ORACLE_SCORE_SECONDS:'1',ORACLE_SCORE_HEAP:'1',GRAPH_ASSAY_INDEX_RO:'/opt/shared',GRAPH_ASSAY_ONE_CONTAINER:'',CGQA_TEST_BUILDLOG:buildLog};
  const out=path.join(tmp,'v162');const r=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--repo','mux','--out',out],{cwd:context,encoding:'utf8',env});
  const m=read(path.join(out,'manifest.json'));
  assert.equal(r.status,0,`${m.error}\n${r.stdout}${r.stderr}`);assert.equal(m.status,'complete');
  assert.deepEqual([m.versions.codegraph,m.versions.cgr,m.versions.cbm,m.versions.crg],['a'.repeat(40),'0.7.180','0.6.8','2.4.0']);
  assert.match(fs.readFileSync(path.join(out,'logs/versions.log'),'utf8'),/ExperimentalWarning/,'stderr is kept in the step\'s log');
  // PR #164 F5: the step's echoed line is its output (the versions JSON), not stderr's last line; F4: the dropped CGQA_BUILD is named.
  assert.match(r.stdout,/repro: versions\n\{.*"cgr":"0\.7\.180"/);assert.doesNotMatch(r.stdout,/ExperimentalWarning/);
  assert.match(r.stderr,/warning: CGQA_BUILD \(\S*some-other-build\) is ignored/);
  // run.sh indexes ${CGQA_BUILD:-default}; versions, T1 and T3 read the default build, so the run never hands run.sh another one.
  const seen=fs.readFileSync(buildLog,'utf8').trim().split('\n').map((l)=>JSON.parse(l));
  assert.deepEqual(seen.map((x)=>x.subject),['none','codegraph','code-graph-rag','codebase-memory-mcp','code-review-graph'],'one run.sh call for the reference (#108), then one per canonical subject');assert.deepEqual(seen.filter((x)=>x.build!==null),[],'run.sh is given no CGQA_BUILD, no ORACLE_STEP and no folder outside the checkout');assert(seen.every((x)=>x.one==='1'),'and is told that the tool runs beside it, whatever the caller has set (#420)');
  // #169: the manifest records, per repo, the tool config files run.sh removed from the clone (none here); every subject must
  // see the same tree, so subjects that removed different files fail the run.
  assert.deepEqual(m.masked,{mux:[]});
  {const masked=(name:string,e:Record<string,string>)=>{const o=path.join(tmp,name);const t=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--repo','mux','--out',o],{cwd:context,encoding:'utf8',env:{...env,CGQA_TEST_BUILDLOG:undefined,...e}});return{t,m:read(path.join(o,'manifest.json'))};};
   {const {t,m}=masked('v169',{CGQA_TEST_MASKED:'codegraph.json|pkg/.cgrignore|nl\n/.cbmignore'});assert.equal(t.status,0,`${m.error}\n${t.stdout}${t.stderr}`);assert.deepEqual(m.masked,{mux:['codegraph.json','pkg/.cgrignore','nl\n/.cbmignore']});}
   {const {t,m}=masked('v169-differ',{CGQA_TEST_MASKED:'codegraph.json',CGQA_TEST_MASKED_ONLY:'code-graph-rag'});assert.notEqual(t.status,0);assert.equal(m.status,'failed');assert.match(m.error,/mux: subjects masked different files/);}}
  // CGQA_CGR_GO_FRONTEND=treesitter: code-graph-rag runs no Go toolchain, so an unreadable CGQA_CGR_GO does not fail a canonical run; the reason is kept as a note (PR #164 F3).
  // Exactly `treesitter`, as code-graph-rag matches it: `TreeSitter` is its default (auto, which runs Go), so that still fails (PR #164 F1).
  // (#165: both Go variables are set, so the version gate is what is tested, not the half-set pair refusal)
  const nogo=path.join(tmp,'nogo162');fs.mkdirSync(nogo,{recursive:true});
  const ts=(frontend:string,name:string)=>{const o=path.join(tmp,name);const t=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--repo','mux','--out',o],{cwd:context,encoding:'utf8',env:{...env,CGQA_TEST_BUILDLOG:undefined,CGQA_CGR_GO:nogo,CGQA_CGR_GOMODCACHE:path.join(tmp,'gomod162'),CGQA_CGR_GO_FRONTEND:frontend}});return{t,m:read(path.join(o,'manifest.json'))};};
  {const {t,m}=ts('treesitter','v162-ts');assert.equal(t.status,0,`${m.error}\n${t.stdout}${t.stderr}`);assert.equal(m.versionErrors,undefined);assert.equal(m.versions.cgrGoFrontend,'treesitter');
   assert.match(m.versionNotes?.cgrGo??'',/bin\/go version: .*ENOENT.*unused: CGQA_CGR_GO_FRONTEND=treesitter/);}
  {const {t,m}=ts('TreeSitter','v162-ts-case');assert.notEqual(t.status,0,t.stdout+t.stderr);assert.match(m.error,/no version for cgrGo \(.*ENOENT/);}
  // PR #164 F2: with exactly `treesitter`, the adapter puts no Go on PATH and mounts none, so a missing CGQA_CGR_GO cannot fail the index either.
  {const saved={go:process.env.CGQA_CGR_GO,cache:process.env.CGQA_CGR_GOMODCACHE,fe:process.env.CGQA_CGR_GO_FRONTEND};
   try{process.env.CGQA_CGR_GO='/nonexistent-162/go';process.env.CGQA_CGR_GOMODCACHE='/nonexistent-162/mod';
    process.env.CGQA_CGR_GO_FRONTEND='treesitter';assert.deepEqual(goSetup('/h'),{path:'',env:{GO_FRONTEND:'treesitter'},ro:[]});
    process.env.CGQA_CGR_GO_FRONTEND='TreeSitter';const g=goSetup('/h');assert.equal(g.path,'/nonexistent-162/go/bin:');assert.deepEqual(g.ro,['/nonexistent-162/go','/nonexistent-162/mod']);
   }finally{for(const [k,v] of [['CGQA_CGR_GO',saved.go],['CGQA_CGR_GOMODCACHE',saved.cache],['CGQA_CGR_GO_FRONTEND',saved.fe]] as [string,string|undefined][]){if(v===undefined)delete process.env[k];else process.env[k]=v;}}}
 });
 check('#165: code-graph-rag\'s Go settings: a half-set pair fails before fetching, the manifest records the frontend cgr reads and no unused toolchain',()=>{
  const subj=path.join(tmp,'subjects165');const cgr=path.join(subj,'cgr/venv/bin/cgr');write(cgr,`#!${process.execPath}\nconsole.log('cgr 0.7.180');`);fs.chmodSync(cgr,0o755);
  for(const [rel,v] of [['codebase-memory-mcp/codebase-memory-mcp','codebase-memory-mcp 0.6.8'],['code-review-graph/venv/bin/code-review-graph','code-review-graph 2.4.0']]){const f=path.join(subj,rel);write(f,`#!${process.execPath}\nconsole.log('${v}');`);fs.chmodSync(f,0o755);}
  // a readable Go toolchain: bin/go prints its version
  const goodGo=path.join(tmp,'go165');write(path.join(goodGo,'bin/go'),`#!${process.execPath}\nconsole.log('go version go1.27.2 linux/amd64');`);fs.chmodSync(path.join(goodGo,'bin/go'),0o755);
  const cache=path.join(tmp,'gomod165');fs.mkdirSync(cache,{recursive:true});
  const env={...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0',CGQA_TEST_REAL_VERSIONS:'1',CGQA_SUBJECTS:subj,CODEGRAPH_BUILD:'/opt/codegraph/dist/bin/codegraph.js',
   CGQA_CGR_GO:undefined,CGQA_CGR_GOMODCACHE:undefined,CGQA_CGR_GO_FRONTEND:undefined};
  const go=(name:string,e:Record<string,string|undefined>,argv:string[]=['--repo','mux'])=>{const o=path.join(tmp,name);const r=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),...argv,'--out',o],{cwd:context,encoding:'utf8',env:{...env,...e}});return{r,m:read(path.join(o,'manifest.json')),o};};
  // 1. CGQA_CGR_GO without CGQA_CGR_GOMODCACHE (or the other way) cannot index (goSetup refuses it): the run fails before fetching, a dev run too.
  for(const [name,e,argv] of [['v165-half',{CGQA_CGR_GO:goodGo},['--repo','mux']],['v165-half-cache',{CGQA_CGR_GOMODCACHE:cache},['--repo','mux']],
    ['v165-half-dev',{CGQA_CGR_GO:goodGo},['--repo','mux','--subjects','codegraph,code-graph-rag']]] as [string,Record<string,string>,string[]][]){
   const {r,m,o}=go(name,e,argv);assert.notEqual(r.status,0,`${name}: ${r.stdout}${r.stderr}`);assert.match(m.error,/code-graph-rag: set both CGQA_CGR_GO and CGQA_CGR_GOMODCACHE, or neither/,name);
   // PR #167 G4: the refused run's manifest still records what the versions step read
   assert.equal(m.versions?.cgr,'0.7.180',name);assert.equal(m.versions?.cgrGoFrontend,'auto',name);
   assert(!fs.existsSync(path.join(o,'repos'))||!fs.readdirSync(path.join(o,'repos')).length,`${name}: nothing is fetched`);}
  //    under exactly treesitter no Go is used, so a half-set pair is no reason to stop (goSetup returns before the pair check);
  // 2. and a readable toolchain is not the run's: versions.cgrGo is null, its version a note marked unused (one run checks both: each run costs CI time).
  {const {r,m}=go('v165-half-ts',{CGQA_CGR_GO:goodGo,CGQA_CGR_GO_FRONTEND:'treesitter'});assert.equal(r.status,0,`${m.error}\n${r.stdout}${r.stderr}`);
   assert.equal(m.versions.cgrGo,null);assert.match(m.versionNotes?.cgrGo??'',/go1\.27\.2.*unused: CGQA_CGR_GO_FRONTEND=treesitter/);
   assert.equal(m.versions.cgrGoFrontend,'treesitter');assert.equal(m.versions.cgrGoFrontendEnv,'treesitter');}
  {const saved={go:process.env.CGQA_CGR_GO,cache:process.env.CGQA_CGR_GOMODCACHE,fe:process.env.CGQA_CGR_GO_FRONTEND};
   try{process.env.CGQA_CGR_GO='/x/go';delete process.env.CGQA_CGR_GOMODCACHE;process.env.CGQA_CGR_GO_FRONTEND='treesitter';
    assert.deepEqual(goSetup('/h'),{path:'',env:{GO_FRONTEND:'treesitter'},ro:[]});
    // 6. index() made its own HOME: a goSetup refusal removes it (TMPDIR is read at each os.tmpdir() call)
    delete process.env.CGQA_CGR_GO_FRONTEND;const td=path.join(tmp,'tmpdir165');fs.mkdirSync(td);const savedTmp=process.env.TMPDIR;process.env.TMPDIR=td;
    try{assert.throws(()=>cgrIndex(path.join(tmp,'nowhere165'),cgr),/set both CGQA_CGR_GO and CGQA_CGR_GOMODCACHE/);}finally{if(savedTmp===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=savedTmp;}
    assert.deepEqual(fs.readdirSync(td),[],'the temporary HOME is removed');
   }finally{for(const [k,v] of [['CGQA_CGR_GO',saved.go],['CGQA_CGR_GOMODCACHE',saved.cache],['CGQA_CGR_GO_FRONTEND',saved.fe]] as [string,string|undefined][]){if(v===undefined)delete process.env[k];else process.env[k]=v;}}}
  // 3. The frontend recorded is the one code-graph-rag reads (it matches exactly: anything but auto, treesitter or gotypes is auto); the raw value beside it.
  //    the mapping, as code-graph-rag 0.7.180 reads GO_FRONTEND (checked in its venv); one end to end: TreeSitter, which reads as auto and keeps the toolchain
  //    (with the variable deleted, so `undefined` is unset and not the caller's own CGQA_CGR_GO_FRONTEND: PR #167 G5)
  {const fe=process.env.CGQA_CGR_GO_FRONTEND;delete process.env.CGQA_CGR_GO_FRONTEND;
   try{for(const [raw,setting] of [['treesitter','treesitter'],['gotypes','gotypes'],['auto','auto'],['TreeSitter','auto'],['GOTYPES','auto'],['bogus','auto'],['','auto'],[undefined,'auto']] as [string|undefined,string][])
    assert.equal(goFrontendSetting(raw),setting,String(raw));
    // PR #167 G1: GO_FRONTEND is always passed, so a .env in the indexed repo (code-graph-rag reads one from its cwd) cannot set it
    for(const raw of [undefined,'']){if(raw===undefined)delete process.env.CGQA_CGR_GO_FRONTEND;else process.env.CGQA_CGR_GO_FRONTEND=raw;assert.equal(goSetup('/h').env.GO_FRONTEND,'auto',String(raw));}
    process.env.CGQA_CGR_GO_FRONTEND='TreeSitter';assert.equal(goSetup('/h').env.GO_FRONTEND,'TreeSitter','the raw value is passed: code-graph-rag reads it as auto');
   }finally{if(fe===undefined)delete process.env.CGQA_CGR_GO_FRONTEND;else process.env.CGQA_CGR_GO_FRONTEND=fe;}}
  for(const [raw,setting] of [['TreeSitter','auto']] as [string,string][]){
   const {r,m}=go(`v165-fe-${raw??'unset'}`,{CGQA_CGR_GO:goodGo,CGQA_CGR_GOMODCACHE:cache,CGQA_CGR_GO_FRONTEND:raw});assert.equal(r.status,0,`${m.error}\n${r.stdout}${r.stderr}`);
   assert.equal(m.versions.cgrGoFrontend,setting,String(raw));assert.equal(m.versions.cgrGoFrontendEnv,raw??null,String(raw));assert.equal(m.versions.cgrGo,'go version go1.27.2 linux/amd64',String(raw));}
  // 5. A failed versions step points at its stdout file and prints its tail, not only the stderr log.
  {const o=path.join(tmp,'v165-vfail');const r=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--repo','mux','--out',o],{cwd:context,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_TEST_VERSIONS_FAIL:'diagnostic-on-stdout-165'}});
   assert.notEqual(r.status,0);const m=read(path.join(o,'manifest.json'));assert.match(m.error,/versions: exit 3.*logs\/versions\.json/);assert.match(r.stderr,/diagnostic-on-stdout-165/);}
 });
 check('#162: versionOf keeps a long message\'s headline and last two lines, falls back to stdout, and names a missing interpreter',()=>{
  // more than three non-blank lines: the first and the last two, not the last three
  assert.equal(versionOf({status:1,stderr:'fatal: first\n\nsecond\nthird\nfourth\nfifth\n'},'t').error,'t: exit 1: fatal: first | fourth | fifth');
  assert.equal(versionOf({status:1,stderr:'a\nb\nc'},'t').error,'t: exit 1: a | b | c');
  // the error on stdout only (stderr empty or blank); stderr wins when it has one
  assert.equal(versionOf({status:2,stdout:'Usage: x\nError: no such option --version\n',stderr:' \n'},'t').error,'t: exit 2: Usage: x | Error: no such option --version');
  assert.equal(versionOf({status:2,stdout:'out',stderr:'err'},'t').error,'t: exit 2: err');
  assert.equal(versionOf({status:2,stdout:'',stderr:''},'t').error,'t: exit 2');
  // a script whose interpreter is gone (a removed venv): ENOENT names the interpreter, not the script that exists
  const script=path.join(tmp,'novenv/bin/tool');write(script,'#!/nonexistent-162/venv/bin/python3 -u\nprint(1)\n');fs.chmodSync(script,0o755);
  assert.match(versionOf(spawnSync(script,['--version'],{encoding:'utf8'}),`${script} --version`).error??'',/--version: its interpreter \/nonexistent-162\/venv\/bin\/python3 is missing \(.*ENOENT\)/);
  const gone=path.join(tmp,'novenv/bin/absent');
  assert.doesNotMatch(versionOf(spawnSync(gone,['--version'],{encoding:'utf8'}),`${gone} --version`).error??'',/interpreter/,'a script that does not exist is still reported as itself');
  // PR #164 F6: an interpreter that is a link to a removed file is named as such; an interpreter that exists is never blamed (here the ENOENT is a missing cwd)
  const link=path.join(tmp,'novenv/bin/python3');fs.symlinkSync('/nonexistent-162/python3.12',link);const viaLink=path.join(tmp,'novenv/bin/tool2');write(viaLink,`#!${link}\nprint(1)\n`);fs.chmodSync(viaLink,0o755);
  assert.match(versionOf(spawnSync(viaLink,['--version'],{encoding:'utf8'}),'t').error??'',/its interpreter \S*novenv\/bin\/python3 is a link to a missing file \(.*ENOENT\)/);
  const ok=path.join(tmp,'novenv/bin/ok');write(ok,`#!${process.execPath}\nconsole.log(1)\n`);fs.chmodSync(ok,0o755);
  const r6=spawnSync(ok,['--version'],{encoding:'utf8',cwd:path.join(tmp,'no-such-cwd')});assert.equal((r6.error as NodeJS.ErrnoException)?.code,'ENOENT');
  assert.doesNotMatch(versionOf(r6,'t').error??'',/interpreter/,'an interpreter that exists is not blamed');
 });
 check('a held-out publish run fetches, sets up and tables the held-out split, never dev',()=>{
  // The split reaches the fetch, the npm setup (got's lock) and bench/tables.ts --split (#53 review M2, H1).
  const out=path.join(tmp,'heldout');const held=readRepos(CORPUS,'heldout').map(r=>r.name).sort();
  const r=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--split','heldout','--publish','--out',out],{cwd:context,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0'}});
  assert.equal(r.status,0,r.stdout+r.stderr);assert.equal(read(path.join(out,'manifest.json')).status,'complete');
  assert.deepEqual(fs.readdirSync(path.join(out,'repos')).sort(),held,'fetched repos are not the held-out split');
  for(const n of held.filter(n=>readRepos(CORPUS,'heldout').find(r=>r.name===n).setup==='npm'))assert(fs.existsSync(path.join(out,'logs',`setup-${n}.log`)),`no npm setup for ${n}`);
  const t=read(path.join(out,'tables.json'));assert.equal(t.corpus,'corpus.txt','a v1 run keeps the corpus.txt name');assert.equal(t.split,'heldout');assert.deepEqual([...t.repos].sort(),held,'tables do not cover the held-out split');
  // #124: the published held-out tables name the corpus errata rows (read from the image's corpus/errata.json, matched
  // by repo and commit in the run's corpus.txt), and record which errata file they read
  {const md=fs.readFileSync(path.join(out,'tables.md'),'utf8');assert.match(md,/Corpus errata/);assert.match(md,/- codegraph: httpx: a development result/);
   assert.match(md,/- codegraph: httpx, cobra, got; code-graph-rag: httpx, cobra, got; codebase-memory-mcp: httpx, cobra, got; code-review-graph: httpx, cobra, got: not a blind test/);
   // SPEC v8.0: the held-out publish run indexes and tables all four subjects
   assert.deepEqual(Object.keys(t.subjects),['codegraph','code-graph-rag','codebase-memory-mcp','code-review-graph']);assert.equal(read(path.join(out,'manifest.json')).canonical,true);assert.match(md,/Canonical: reproduced/);assert.doesNotMatch(md,/stay in the averages/);assert.equal(t.errata.length,3);assert.match(t.errataFile.sha256,/^[0-9a-f]{64}$/);}
  // #58: a held-out table says its oracle-noise rates come from the dev-labelled sample.
  for(const txt of [fs.readFileSync(path.join(out,'tables.md'),'utf8'),read(path.join(out,'manifest.json')).noise,r.stdout])assert.match(txt,/labelled sample is drawn from the dev split only/);
  // PR #107 review F5: the sentence is true only while every labelled item is from a dev repo; this fails when one is not.
  {const dev=new Set(readRepos(CORPUS,'dev').map(x=>x.name));const d=path.join(qa,'labels','data');
   const labelled=new Set(fs.readdirSync(d).flatMap(x=>fs.readFileSync(path.join(d,x,'items.jsonl'),'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l).repo)));
   const name=(rp)=>/^w-(?:pub-)?([^/]+)\//.exec(rp)?.[1];
   assert(labelled.size>0);for(const rp of labelled)assert(dev.has(name(rp)),`labelled repo ${rp} is not a dev repo: tools/repro.ts's held-out noise note says the sample is all dev`);}
 });
 check('#149: a Go repo\'s nested modules (not under vendor/, testdata/, . or _ dirs) get their own offline module download, in a tree that keeps every go.mod\'s path',()=>{
  const mods={'go.mod':'module example.com/top\nreplace example.com/gen => ./_tools/gen\n','_tools/gen/go.mod':'module example.com/gen\n','docs/go.mod':'module example.com/top/docs\nreplace example.com/top => ../\n','docs/go.sum':'x\n',
   'vendor/v/go.mod':'module example.com/vendored\n','testdata/t/go.mod':'module example.com/testdatamod\n','a/vendor/go.mod':'module example.com/nestedvendor\n',
   '_examples/go.mod':'module example.com/underscore\n','.hid/go.mod':'module example.com/hidden\n','tools/go.mod':'module example.com/top/tools FAIL\n','x/y/go.mod':'module example.com/xy\n','x--y/go.mod':'module example.com/xdashy\n'};
  const log=path.join(tmp,'go-calls.jsonl');const out=path.join(tmp,'nested-go');
  const r=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--repo','mux','--out',out],{cwd:context,encoding:'utf8',
   env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0',CGQA_CGR_GO_FRONTEND:'',CGQA_CGR_GOMODCACHE:path.join(tmp,'gocache'),CGQA_TEST_GOMODS:JSON.stringify(mods),CGQA_TEST_GOLOG:log}});
  assert(fs.existsSync(log),`go was never run: ${r.stdout}${r.stderr}`);
  const calls=fs.readFileSync(log,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
  assert.equal(r.status,0,'a nested module\'s failed download stops the run (or a replace target under _tools/ was not copied): '+r.stdout+r.stderr);assert.match(r.stderr,/gomod-mux--tools: nested module download failed/);
  assert.deepEqual(read(path.join(out,'manifest.json')).goModuleDownloadFailures,[{repo:'mux',module:'tools',log:'logs/gomod-mux--tools.log'}],'a nested failure is recorded in the manifest');
  assert.deepEqual(calls.map(c=>c.mod.split('\n')[0]).sort(),['module example.com/top','module example.com/top/docs','module example.com/top/tools FAIL','module example.com/xdashy','module example.com/xy'],'one download per module, none for vendor/, testdata/, _ or . directories');
  for(const c of calls){assert.deepEqual(c.argv,['mod','download','all']);assert.equal(c.cache,path.join(tmp,'gocache'));assert.equal(c.flags,'-mod=mod');assert.equal(c.work,'off');}
  const docs=calls.find(c=>c.mod.startsWith('module example.com/top/docs'));assert(docs.parentMod,'the nested module\'s replace => ../ target (the root go.mod) is missing from the copy');assert(docs.sum,'the nested go.sum is not copied');
  assert(fs.existsSync(path.join(out,'logs','gomod-mux.log'))&&fs.existsSync(path.join(out,'logs','gomod-mux--docs.log'))&&fs.existsSync(path.join(out,'logs','gomod-mux--x%2Fy.log'))&&fs.existsSync(path.join(out,'logs','gomod-mux--x--y.log')),'one log per module');
  // no root go.mod: only the nested modules are downloaded, and the run does not fail on a missing root
  {const log2=path.join(tmp,'go-calls2.jsonl');const out2=path.join(tmp,'nested-go-noroot');
   const r2=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--repo','mux','--out',out2],{cwd:context,encoding:'utf8',
    env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0',CGQA_CGR_GO_FRONTEND:'',CGQA_CGR_GOMODCACHE:path.join(tmp,'gocache'),CGQA_TEST_GOMODS:JSON.stringify({'cmd/go.mod':'module example.com/cmd\n'}),CGQA_TEST_GOLOG:log2}});
   assert.equal(r2.status,0,r2.stdout+r2.stderr);assert.deepEqual(fs.readFileSync(log2,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l).mod),['module example.com/cmd\n']);}
  // a root failure, or a failure of a nested module a root go.work lists (the oracle indexes it), still stops the run
  const fatal:[string,Record<string,string>][]=[['root',{'go.mod':'module example.com/top FAIL\n'}],['work',{'go.mod':'module example.com/top\n','go.work':'go 1.22\nuse (\n\t.\n\t"./tools/" // the cli\n)\n','tools/go.mod':'module example.com/top/tools FAIL\n'}],
   ['work-underscore',{'go.mod':'module example.com/top\n','go.work':'go 1.22\nuse ( . )\nuse ./_tools\n','_tools/go.mod':'module example.com/top/tools FAIL\n'}]];
  for(const [name,gm] of fatal){
   const o=path.join(tmp,'nested-go-fatal-'+name);
   const x=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--repo','mux','--out',o],{cwd:context,encoding:'utf8',
    env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0',CGQA_CGR_GO_FRONTEND:'',CGQA_CGR_GOMODCACHE:path.join(tmp,'gocache'),CGQA_TEST_GOMODS:JSON.stringify(gm)}});
   assert.notEqual(x.status,0,name+': the run went on');const mf=read(path.join(o,'manifest.json'));assert.equal(mf.status,'failed',name);
   assert.match(mf.error,name==='root'?/^gomod-mux: /:/^gomod-mux--(tools|_tools): /,name+': failed for another reason: '+mf.error);}
 });
 check('#392: a held-out run of a corpus with reserves is refused before anything is fetched, as only the host script keeps count of the runs; a corpus file with an unknown split is refused too',()=>{
  const ctx=path.join(tmp,'context-reserves');fs.cpSync(context,ctx,{recursive:true});const f=path.join(ctx,'corpus','v4.txt');const good=fs.readFileSync(f,'utf8');
  const go=(split)=>{fs.writeFileSync(f,`${good.trimEnd()}\nspare https://github.com/o/spare.git ${'a'.repeat(40)} go MIT ${split} http-client - -\n`);const out=path.join(tmp,`heldout-${split}`);
   const r=spawnSync(process.execPath,[path.join(ctx,'tools/repro.ts'),'--corpus','v4','--split','heldout','--publish','--out',out],{cwd:ctx,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0'}});
   assert.notEqual(r.status,0);assert(!fs.existsSync(path.join(out,'repos')),'something was fetched');return r.stderr;};
  assert.match(go('reserve'),/registers reserves: its held-out run is one of tools\/repro-host\.ts/);assert.match(go('spare'),/spare: unknown split spare/);
 });
 check('#149: --corpus v4 runs v4\'s held-out rows, records v4\'s sha256 and copies v4 for the tables; v3 is not published; the default stays v1',()=>{
  const V4=path.join(qa,'corpus','v4.txt');const held=readRepos(V4,'heldout').map(r=>r.name).sort();
  assert.equal(held.length,9);for(const old of ['httpx','cobra','got','koa'])assert(!held.includes(old));
  const sh=(f)=>createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const out=path.join(tmp,'heldout-v4');
  const r=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--corpus','v4','--split','heldout','--publish','--out',out],{cwd:context,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0'}});
  assert.equal(r.status,0,r.stdout+r.stderr);const m=read(path.join(out,'manifest.json'));
  assert.equal(m.status,'complete');assert.deepEqual(fs.readdirSync(path.join(out,'repos')).sort(),held,'fetched repos are not v4\'s held-out rows');
  assert.deepEqual(m.repos.map(x=>x.name).sort(),held);assert.deepEqual(m.corpus,{file:path.join('corpus','v4.txt'),sha256:sh(V4)});
  assert.notEqual(m.corpus.sha256,sh(CORPUS));assert.equal(sh(V4),sh(path.join(context,'corpus','v4.txt')));
  assert.deepEqual(readRepos(path.join(out,'corpus-v4.txt')).map(x=>x.name).sort(),held,'the tables\' corpus copy is not v4\'s');
  assert.equal(read(path.join(out,'tables.json')).corpus,'corpus-v4.txt','the tables do not name corpus v4');assert.match(fs.readFileSync(path.join(out,'tables.md'),'utf8'),/corpus corpus-v4\.txt/);
  assert.deepEqual([...read(path.join(out,'tables.json')).repos].sort(),held);
  // the default is v1, and an unknown corpus is refused before anything is created
  assert.equal(read(path.join(tmp,'heldout','manifest.json')).corpus.sha256,sh(CORPUS));
  const bad=spawnSync(process.execPath,[path.join(qa,'tools/repro.ts'),'--corpus','v9','--out',path.join(tmp,'bad-corpus')],{cwd:qa,encoding:'utf8'});
  assert.notEqual(bad.status,0);assert.match(bad.stderr,/--corpus: unknown v9/);assert(!fs.existsSync(path.join(tmp,'bad-corpus')));
  // given twice, either order, it is refused; without a value it says so
  {const x=spawnSync(process.execPath,[path.join(qa,'tools/repro.ts'),'--out',path.join(tmp,'bad-corpus3'),'--corpus'],{cwd:qa,encoding:'utf8'});assert.match(x.stderr,/--corpus needs a value/);}
  for(const argv of [['--corpus','v1','--corpus','v3'],['--corpus','v3','--split','heldout','--corpus','v1'],['--corpus'],['--corpus','--help']]){
   const x=spawnSync(process.execPath,[path.join(qa,'tools/repro.ts'),...argv,'--out',path.join(tmp,'bad-corpus2')],{cwd:qa,encoding:'utf8'});
   assert.notEqual(x.status,0,argv.join(' '));assert.match(x.stderr,/--corpus (given more than once|needs a value)/,argv.join(' '));assert(!fs.existsSync(path.join(tmp,'bad-corpus2')));}
  // v3's held-out set is never published (superseded by v4); v4 keeps the canonical-subjects-only refusal; its default run measures all four (SPEC v8.0)
  {const x=spawnSync(process.execPath,[path.join(qa,'tools/repro.ts'),'--corpus','v3','--split','heldout','--publish','--out',path.join(tmp,'v3-pub')],{cwd:qa,encoding:'utf8'});
   assert.notEqual(x.status,0);assert.match(x.stderr,/--corpus v3 is not published.*corpus\/ERRATA\.md/);assert(!fs.existsSync(path.join(tmp,'v3-pub')));}
  assert.match(spawnSync(process.execPath,[path.join(qa,'tools/repro.ts'),'--corpus','v4','--split','heldout','--publish','--subjects','codegraph,code-graph-rag,codebase-memory-mcp','--out',path.join(tmp,'v4-nc')],{cwd:qa,encoding:'utf8'}).stderr,/canonical subjects only/);
  assert.deepEqual(Object.keys(m.adapters),['codegraph','code-graph-rag','codebase-memory-mcp','code-review-graph']);assert.equal(m.canonical,true);
  assert.match(spawnSync(process.execPath,[path.join(qa,'tools/repro.ts'),'--corpus','v3','--help'],{cwd:qa,encoding:'utf8'}).stdout,/heldout: urllib3\|falcon\|typer/);
  {const h=spawnSync(process.execPath,[path.join(qa,'tools/repro.ts'),'--corpus','v4','--help'],{cwd:qa,encoding:'utf8'}).stdout;assert.match(h,/restify/,'v4 lists restify');assert.doesNotMatch(h,/\bkoa\b/,'v4 lists koa');}
 });
 const stageRun=(name,argv,extra={})=>{const out=path.join(tmp,name),log=path.join(tmp,`${name}.jsonl`);
  const r=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),...argv,'--out',out],{cwd:context,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0',CGQA_TEST_STAGELOG:log,...extra}});
  return {r,out,m:read(path.join(out,'manifest.json')),seen:fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').map(l=>JSON.parse(l)):[]};};
 const V4DEV=['--corpus','v4','--repo','mux'];
 check('#334: a v4 run asks every subject it ran, after the call-site run is saved as complete',()=>{
  for(const [name,argv,subjects] of [['ans-all',V4DEV,['codegraph','code-graph-rag','codebase-memory-mcp','code-review-graph']],['ans-two',[...V4DEV,'--subjects','codegraph,code-graph-rag'],['codegraph','code-graph-rag']]] as [string,string[],string[]][]){
   const {r,out,m,seen}=stageRun(name,argv);assert.equal(r.status,0,r.stdout+r.stderr);
   assert.equal(seen.length,1);assert.deepEqual(seen[0].args,[out,...subjects]);
   assert.deepEqual([seen[0].manifest.status,seen[0].manifest.answers],['complete',{status:'running'}],'the manifest as the stage starts');
   assert.equal(m.status,'complete');
   assert.deepEqual(m.answers,{status:'complete',stage:{file:'answers/stage.json',sha256:createHash('sha256').update(fs.readFileSync(path.join(out,'answers','stage.json'))).digest('hex')}});}
  // The manifest names the answer track's code and its rules, so the run says what asked (#345 review F1).
  for(const f of ['answers/ask.ts','answers/stage.ts','answers/PREREGISTRATION.md'])assert.equal(read(path.join(tmp,'ans-all','manifest.json')).files[f],createHash('sha256').update(fs.readFileSync(path.join(qa,f))).digest('hex'),f);
 });
 check('#334: a failed, killed or refused answer stage is recorded with its reason and exits 1; the call-site run stays complete',()=>{
  for(const [how,argv,why,file] of [['failed',V4DEV,/^index-codegraph-mux: no index\.json \(answers: exit 1, /,true],['killed',V4DEV,/signal SIGKILL/,true],['none',V4DEV,/stage\.json/,false],
   ['real',['--corpus','v4','--split','heldout','--publish','--repo','falcon'],/a held-out run without .*: no held-out question is asked/,false]] as [string,string[],RegExp,boolean][]){
   const {r,out,m}=stageRun(`ans-${how}`,argv,{CGQA_TEST_STAGE:how});
   assert.equal(r.status,1,how);assert.equal(m.status,'complete',how);assert.equal(m.error,undefined,how);assert.equal(m.answers.status,'failed',how);assert.match(m.answers.error,why,how);
   assert.equal(Boolean(m.answers.stage),file,how);assert.match(r.stderr,/the call-site run is complete; its answer stage failed/,how);assert(fs.existsSync(path.join(out,'tables.md')),how);}
 });
 check('#334: a manifest that cannot be written after the answer stage keeps the call-site status, and never says the stage is complete',()=>{
  const {r,m}=stageRun('ans-blocked',V4DEV,{CGQA_TEST_STAGE:'blocked'});
  assert.notEqual(r.status,0);assert.equal(m.status,'complete');assert.deepEqual(m.answers,{status:'running'});
 });
 check('#334: only a complete v4 run is asked; v1, v3 and a failed run have no answers entry',()=>{
  for(const [name,argv,extra,status] of [['ans-v1',['--repo','mux'],{},'complete'],['ans-v3',['--corpus','v3','--repo','mux'],{},'complete'],['ans-bad',V4DEV,{CGQA_T3_REPRO_STATUS:'2'},'failed']] as [string,string[],object,string][]){
   const {m,seen}=stageRun(name,argv,extra);assert.equal(m.status,status,name);assert.equal(seen.length,0,name);assert.equal('answers' in m,false,name);}
 });
 check('#58: every npm repo is set up before any repo is indexed; a failed npm ci indexes nothing',()=>{
  const out=path.join(tmp,'npm-fails');const r=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--out',out],{cwd:context,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_NPM_FAIL:'1'}});
  assert.equal(r.status,1,r.stdout+r.stderr);const m=read(path.join(out,'manifest.json'));assert.equal(m.status,'failed');assert.match(m.error,/^setup-ky:/);
  assert.deepEqual(fs.readdirSync(path.join(out,'logs')).filter(f=>f.startsWith('oracle-')),[],'a repo was indexed before every setup passed');
 });
 check('#58: an empty, truncated or non-lock frozen lock is refused before anything is created',()=>{
  const ctx2=path.join(tmp,'context-badlock');fs.cpSync(context,ctx2,{recursive:true});const lock=path.join(ctx2,'docker','ky-package-lock.json');const good=fs.readFileSync(lock,'utf8');
  const go2=(o)=>spawnSync(process.execPath,[path.join(ctx2,'tools/repro.ts'),'--repo','ky','--out',o],{cwd:ctx2,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`}});
  // PR #107 review: F1 an empty packages map, F4 a v1 lock (named versions), F3 the reason in the message.
  for(const [why,body,msg] of [['empty','',/is not JSON/],['truncated',good.slice(0,good.length>>1),/is not JSON/],['not a lock','{"name":"x"}',/not a valid package-lock: it needs lockfileVersion 2 or 3 and a non-empty packages map/],
    ['empty packages','{"lockfileVersion":3,"packages":{}}',/non-empty packages map/],['v1','{"lockfileVersion":1,"dependencies":{"a":{}}}',/lockfileVersion 2 or 3/],['packages array','{"lockfileVersion":3,"packages":[1]}',/non-empty packages map/],['root entry only','{"lockfileVersion":3,"packages":{"":{"name":"ky"}}}',/non-empty packages map/]] as [string,string,RegExp][]){
   fs.rmSync(lock,{recursive:true,force:true});fs.writeFileSync(lock,body);const o=path.join(tmp,`badlock-out`);const r=go2(o);
   assert.notEqual(r.status,0,why);assert.match(r.stderr,/frozen npm lock for ky /,why);assert.match(r.stderr,msg,why);assert(!fs.existsSync(o),`${why}: a refused run must not create its output`);}
  {fs.rmSync(lock,{force:true});fs.mkdirSync(lock);const o=path.join(tmp,'badlock-dir');const r=go2(o);assert.match(r.stderr,/frozen npm lock for ky cannot be read/);assert(!fs.existsSync(o));fs.rmSync(lock,{recursive:true});}
  // F2: a byte-order mark before a good lock passes the check (npm ci then gets it; the shim refuses any lock that is not the frozen bytes).
  {fs.writeFileSync(lock,'\uFEFF'+good);const o=path.join(tmp,'bom');const r=go2(o);assert.doesNotMatch(r.stderr,/frozen npm lock for ky/);assert.match(read(path.join(o,'manifest.json')).error,/^setup-ky:/);}
 });
 check('canonical orchestrator records exit1 findings and runs actual T1/T2/T3 table code',()=>{
  const out=path.join(tmp,'findings');const r=run(context,out,{CGQA_T3_REPRO_STATUS:'1'});assert.equal(r.status,0,r.stdout+r.stderr);
  const m=read(path.join(out,'manifest.json'));assert.equal(m.status,'complete');assert(m.files['differential/modes.ts']);
  assert.doesNotMatch(m.noise,/drawn from the dev split/);assert.doesNotMatch(fs.readFileSync(path.join(out,'tables.md'),'utf8'),/drawn from the dev split/); // #58: only a held-out run says it
  const t=read(path.join(out,'tables.json'));assert.equal(t.t3Comparison.matched.length,3);assert.equal(t.subjects.codegraph.robustness.relations.decoy.changed,1);assert.equal(t.missingRuns.length,0);
 });
 check('#109, SPEC v8.0: the default run indexes and scores all four subjects, and its tables are canonical; a two-subject dev run is not',()=>{
  const four=['codegraph','code-graph-rag','codebase-memory-mcp','code-review-graph'];const out=path.join(tmp,'four-run');
  const r=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--repo','mux','--out',out],{cwd:context,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0'}});
  assert.equal(r.status,0,r.stdout+r.stderr);const m=read(path.join(out,'manifest.json'));assert.equal(m.status,'complete');assert.equal(m.canonical,true);assert.equal(m.spec,SPEC_VERSION);
  for(const tag of ['cg','cgr','cbm','crg'])for(const f of [`t1/replay-${tag}.json`,`t1/pycg-${tag}.json`,`t3/meta-${tag}.json`])assert(fs.existsSync(path.join(out,f)),f);
  const t=read(path.join(out,'tables.json'));assert.deepEqual(Object.keys(t.subjects),four);assert.equal(t.missingRuns.length,0);assert.equal(t.canonical,true);assert.equal(t.spec,SPEC_VERSION);
  const md=fs.readFileSync(path.join(out,'tables.md'),'utf8');assert.match(md,/Canonical: reproduced/);assert.match(md,new RegExp(`Scored under ${SPEC_VERSION.replace('.','\\.')}`));
  const two=path.join(tmp,'two-run');
  const r2=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--repo','mux','--subjects','codegraph,code-graph-rag','--out',two],{cwd:context,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0'}});
  assert.equal(r2.status,0,r2.stdout+r2.stderr);assert.equal(read(path.join(two,'manifest.json')).canonical,false);assert.equal(read(path.join(two,'tables.json')).canonical,false);
  assert.doesNotMatch(fs.readFileSync(path.join(two,'tables.md'),'utf8'),/Canonical: reproduced/);
 });
 check('#109: a four-subject (canonical) run with incomplete or mismatched T3 evidence is failed, without tables',()=>{
  const four='codegraph,code-graph-rag,codebase-memory-mcp,code-review-graph';
  for(const bad of ['drop:code-review-graph','challenge:codebase-memory-mcp']){const out=path.join(tmp,'t3-'+bad.replace(':','-'));
   const r=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--repo','mux','--subjects',four,'--out',out],{cwd:context,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0',CGQA_T3_BAD:bad}});
   const m=read(path.join(out,'manifest.json'));assert.equal(m.status,'failed',bad);assert.match(m.error,/^tables: exit 1/);assert.equal(r.status,1,bad);
   assert.match(fs.readFileSync(path.join(out,'logs/tables.log'),'utf8'),/incomplete or mismatched canonical T3 evidence/);assert(!fs.existsSync(path.join(out,'tables.json')),bad);}
 });
 check('canonical index error exit2 retains failed manifest and logs, without success table',()=>{
  const out=path.join(tmp,'error');const r=run(context,out,{CGQA_T3_REPRO_STATUS:'2'});assert.equal(r.status,1,r.stdout+r.stderr);
  const m=read(path.join(out,'manifest.json'));assert.equal(m.status,'failed');assert.match(m.error,/t3-cg/);assert(fs.existsSync(path.join(out,'logs/t3-cg.log')));assert(!fs.existsSync(path.join(out,'tables.json')));
 });
 // --- the reference first (#108) ---
 const FOUR=['codegraph','code-graph-rag','codebase-memory-mcp','code-review-graph'];
 const refRun=(name,argv,extra={},root=context)=>{const out=path.join(tmp,name),log=path.join(tmp,`${name}.runs`);
  const r=spawnSync(process.execPath,[path.join(root,'tools/repro.ts'),...argv,'--out',out],{cwd:root,encoding:'utf8',env:{...baseEnv,PATH:`${bin}:${process.env.PATH}`,CGQA_T3_REPRO_STATUS:'0',CGQA_TEST_RUNLOG:log,...extra}});
  const every=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').map(l=>JSON.parse(l)):[];
  // `controls`: the reference on repositories of our own, run before a failure is recorded
  return {r,out,controls:every.filter(x=>x.repo.startsWith('control-')),m:fs.existsSync(path.join(out,'manifest.json'))?read(path.join(out,'manifest.json')):null,ref:fs.existsSync(path.join(out,'reference.json'))?read(path.join(out,'reference.json')):null,
   runs:every.filter(x=>!x.repo.startsWith('control-'))};};
 const tools=(runs)=>runs.filter(x=>x.subject!=='none');
 check('#108: the reference runs on every row before any tool starts on one',()=>{
  const {r,m,ref,runs}=refRun('ref-first',[]);assert.equal(r.status,0,r.stdout+r.stderr);
  const dev=readRepos(CORPUS,'dev').map(x=>x.name);
  assert.deepEqual(runs.slice(0,dev.length).map(x=>[x.repo,x.subject]),dev.map(d=>[d,'none']));
  assert.deepEqual(tools(runs).map(x=>x.repo+' '+x.subject),dev.flatMap(d=>FOUR.map(f=>d+' '+f)));assert.equal(runs.length,dev.length*5);
  assert.deepEqual(ref.rows.map(x=>[x.name,x.outcome]),dev.map(d=>[d,'passed']));assert.equal(m.status,'complete');assert.equal(m.canonical,true);
  assert.equal(m.reference.sha256,createHash('sha256').update(fs.readFileSync(path.join(tmp,'ref-first','reference.json'))).digest('hex'));
 });
 check('#392: a corpus with reserves still runs without --publish, and no reserve is among its rows',()=>{
  const ctx=path.join(tmp,'context-reserves-ref');fs.cpSync(context,ctx,{recursive:true});fs.appendFileSync(path.join(ctx,'corpus','v4.txt'),`\nspare https://github.com/o/spare.git ${'a'.repeat(40)} go MIT reserve http-client - -\n`);
  const {r,ref,runs}=refRun('ref-reserves',['--split','heldout','--corpus','v4','--reference-only'],{},ctx);assert.equal(r.status,0,r.stdout+r.stderr);
  assert.equal(ref.rows.length,9);assert(![...ref.rows.map(x=>x.name),...runs.map(x=>x.repo)].includes('spare'));
 });
 check('#392: once rows are settled, a run on the held-out split takes the reserves in use as rows, copies the record and names what was replaced; a stage still takes a reserve as one',()=>{
  const ctx=path.join(tmp,'context-settled');fs.cpSync(context,ctx,{recursive:true});const file=path.join(ctx,'corpus','v4.txt');const row=(name)=>`${name} https://github.com/o/${name}.git ${sha256(name).slice(0,40)} go MIT reserve http-client - -`;
  fs.appendFileSync(file,`\n${['spare','stand-in','unused'].map(row).join('\n')}\n`);const held=readRepos(file,'heldout');const gone=held.find(x=>x.language==='go');const H=sha256('run');
  const of=(name,sha,reason='')=>({name,sha,language:'go',outcome:reason?'failed':'passed',...(reason?{reason}:{})});const at=(name)=>sha256(name).slice(0,40);
  const record=path.join(ctx,'corpus','settled','v4.json');fs.mkdirSync(path.dirname(record));const text=JSON.stringify({schema:SETTLED_SCHEMA,corpus:{file:'corpus/v4.txt',sha256:sha256(fs.readFileSync(file,'utf8'))},runs:[{id:'a',started:'t',sha256:H,toolsStarted:false,repos:held.map(x=>x.name)}],rounds:[{run:H,image:'i',limits:{},failed:[of(gone.name,gone.sha,'timed out')],tried:[of('spare',at('spare'),'no index'),of('stand-in',at('stand-in'))]}]});fs.writeFileSync(record,text);
  const {r,m,ref,out}=refRun('ref-settled',['--split','heldout','--corpus','v4','--reference-only'],{},ctx);assert.equal(r.status,0,r.stdout+r.stderr);
  const want=[...held.filter(x=>x!==gone).map(x=>x.name),'stand-in'];assert.deepEqual(ref.rows.map(x=>x.name),want);assert.deepEqual(m.repos.map(x=>[x.name,x.split]),want.map(n=>[n,'heldout']));
  assert.deepEqual(m.settled,{record:{file:'corpus/settled/v4.json',sha256:sha256(text)},replaced:[{row:gone.name,reason:'timed out',failed:[{name:'spare',reason:'no index'}],by:'stand-in'}]});assert.equal(fs.readFileSync(path.join(out,'settled-v4.json'),'utf8'),text);
  assert.equal(refRun('ref-settled-gone',['--split','heldout','--corpus','v4','--reference-only','--repo',gone.name],{},ctx).r.status,1);
  // the stages go by the registered file: the host script asks for a reserve as one, in use or not
  const s=refRun('st-settled',['--split','reserve','--corpus','v4','--repo','stand-in','--stage','fetch'],{},ctx);assert.equal(s.r.status,0,s.r.stdout+s.r.stderr);assert(!('settled' in s.m));
  const row0=refRun('st-settled-row',['--split','heldout','--corpus','v4','--repo',gone.name,'--stage','fetch'],{},ctx);assert.equal(row0.r.status,0,row0.r.stdout+row0.r.stderr);assert(!('settled' in row0.m));
  // no other split has settled rows, and a record that breaks the rule stops the run before anything is made
  const dev=refRun('ref-settled-dev',['--corpus','v4','--reference-only'],{},ctx);assert.equal(dev.r.status,0,dev.r.stdout+dev.r.stderr);assert(!('settled' in dev.m));
  fs.writeFileSync(record,text.replace('"stand-in"','"unused"'));const bad=refRun('ref-settled-bad',['--split','heldout','--corpus','v4','--reference-only'],{},ctx);assert.equal(bad.r.status,1);assert.match(bad.r.stderr,/settled\/v4\.json: unused was tried for .*, where stand-in is the next unused go reserve/);assert(!fs.existsSync(bad.out));
 });
 check('#392: the fetch and reference stages take a reserve that is asked for as one; a held-out row or reserve that is gone is its outcome, and one the network could not reach is none',()=>{
  const ctx=path.join(tmp,'context-reserves-stage');fs.cpSync(context,ctx,{recursive:true});const sha='b'.repeat(40);fs.appendFileSync(path.join(ctx,'corpus','v4.txt'),`\nspare https://github.com/o/spare.git ${sha} python MIT reserve http-client - -\n`);
  const stage=(name,s,argv,extra={})=>refRun(name,['--stage',s,'--corpus','v4',...argv],{CGQA_FETCH_WAIT_MS:'1',CGQA_TEST_GITLOG:path.join(tmp,'spare-git.log'),...extra},ctx);
  const f=stage('st-spare','fetch',['--split','reserve','--repo','spare']);assert.equal(f.r.status,0,f.r.stdout+f.r.stderr);assert.deepEqual(f.m.fetched,{name:'spare',sha});assert.equal(f.m.split,'reserve');assert(!('gone' in f.m));
  const ref=stage('st-spare-ref','reference',['--split','reserve','--repo','spare','--fetched',f.out]);assert.equal(ref.r.status,0,ref.r.stdout+ref.r.stderr);assert.deepEqual(ref.ref.rows.map(x=>[x.name,x.outcome]),[['spare','passed']]);assert.deepEqual(tools(ref.runs),[]);
  // only when it is asked for by its split, and only by these two stages
  for(const [argv,say] of [[['--stage','fetch','--repo','spare'],/Unknown dev repo: spare/],[['--stage','fetch','--split','heldout','--repo','spare'],/Unknown heldout repo: spare/],[['--stage','fetch','--split','reserve','--repo','falcon'],/Unknown reserve repo: falcon/],[['--split','reserve'],/Unknown split: reserve/],[['--split','reserve','--reference-only'],/Unknown split: reserve/]] as [string[],RegExp][]){
   const x=refRun('st-spare-bad',['--corpus','v4',...argv],{},ctx);assert.notEqual(x.r.status,0,argv.join());assert.match(x.r.stderr,say);assert.equal(x.m,null);}
  const lost='remote: Repository not found.\nfatal: repository not found';
  for(const [split,repo] of [['reserve','spare'],['heldout','falcon']]){const g=stage(`st-gone-${repo}`,'fetch',['--split',split,'--repo',repo],{CGQA_TEST_GIT_FETCH:JSON.stringify({[repo]:lost})});assert.equal(g.r.status,0,g.r.stdout+g.r.stderr);assert.equal(g.m.status,'complete');
   assert.equal(g.m.gone.name,repo);assert.match(g.m.gone.reason,/^it cannot be fetched: .*Repository not found/s);assert(!('fetched' in g.m));assert.deepEqual(fs.readdirSync(path.join(g.out,'modules/reference')),[]);
   // no reference is made on what is not there
   const n=stage(`st-gone-ref-${repo}`,'reference',['--split',split,'--repo',repo,'--fetched',g.out]);assert.equal(n.r.status,1);assert.match(n.m.error,/not a finished fetch/);}
  const dev=stage('st-gone-dev','fetch',['--repo','click'],{CGQA_TEST_GIT_FETCH:JSON.stringify({click:lost})});assert.equal(dev.r.status,1,'a dev row that is gone is a fault of the run');assert.equal(dev.m.status,'failed');
  const net=stage('st-net','fetch',['--split','reserve','--repo','spare'],{CGQA_TEST_GIT_FETCH:JSON.stringify({spare:'fatal: unable to access: Could not resolve host: github.com'})});assert.equal(net.r.status,1);assert.equal(net.m.status,'failed');assert(!('gone' in net.m));
 });
 check('#108: --reference-only runs no tool, asks for no tool\'s version and makes no table; a held-out split needs no --publish for it',()=>{
  // CGQA_TEST_VERSIONS_FAIL would stop the run at the tools' versions
  const {r,out,m,ref,runs}=refRun('ref-only',['--split','heldout','--corpus','v4','--reference-only'],{CGQA_TEST_REFERENCE:JSON.stringify({falcon:'fail',echo:250})});
  assert.equal(r.status,0,r.stdout+r.stderr);assert.equal(new Set(runs.map(x=>x.repo)).size,9);assert.equal(runs.length,10,'the one that fails is tried again');assert.deepEqual(tools(runs),[]);
  assert.equal(m.status,'complete');assert.equal(m.canonical,false);assert.deepEqual(m.adapters,{});assert.equal('answers' in m,false);assert.deepEqual(Object.keys(m.versions),['tools']);
  for(const f of ['tables.md','tables.json','noise.json','pycg'])assert(!fs.existsSync(path.join(out,f)),f);assert.deepEqual(m.masked.echo,[]);
  const row=(n)=>ref.rows.find(x=>x.name===n);assert.equal(row('falcon').outcome,'failed');assert.match(row('falcon').reason,/^falcon: scip-go FAILED/);assert.equal(row('falcon').attempts.length,2);
  assert.equal(row('echo').calls.nonTest,250);assert.equal(row('echo').calls.all,257);assert.equal(ref.rows.length,9);
  for(const argv of [['--publish'],['--subjects','codegraph,code-graph-rag']]){const x=refRun('ref-only-bad',['--split','heldout','--reference-only',...argv]);assert.notEqual(x.r.status,0);assert.match(x.r.stderr,/--reference-only (runs|takes)/,argv.join());assert.equal(x.m,null);}
 });
 check('#108: a dev row whose reference fails is recorded, the rest are measured, and the run says it is not complete',()=>{
  const {r,out,m,ref,runs}=refRun('ref-dev-fails',[],{CGQA_TEST_REFERENCE:JSON.stringify({click:'fail'})});
  assert.equal(r.status,1,r.stdout+r.stderr);assert.equal(m.status,'incomplete');assert.equal(m.canonical,false);assert.deepEqual(m.notRun.map(x=>x.repo),['click']);assert.match(m.notRun[0].reason,/scip-go FAILED/);
  assert(!tools(runs).some(x=>x.repo==='click'));assert.equal(tools(runs).length,(readRepos(CORPUS,'dev').length-1)*4);
  const t=read(path.join(out,'tables.json'));assert.equal(t.canonical,false);assert.deepEqual([...new Set(t.missingRuns.map(x=>x.split('/')[0].split(' ')[0]))].length>0,true);assert(t.missingRuns.every(x=>x.includes('click')));
  assert.match(fs.readFileSync(path.join(out,'tables.md'),'utf8'),/Not run \(left out of every subject's averages\):\*\* .*click/);assert.doesNotMatch(fs.readFileSync(path.join(out,'tables.md'),'utf8'),/Canonical: reproduced/);
  assert.equal(ref.rows.length,readRepos(CORPUS,'dev').length);assert.match(r.stderr,/click/);
  // nothing left to measure
  const none=refRun('ref-none-left',['--repo','mux'],{CGQA_TEST_REFERENCE:JSON.stringify({mux:'fail'})});assert.equal(none.r.status,1);assert.equal(none.m.status,'failed');assert.match(none.m.error,/no row is left/);assert.deepEqual(tools(none.runs),[]);
 });
 check('#108: a held-out row whose reference fails stops the run before any tool starts',()=>{
  const {r,m,ref,runs}=refRun('ref-held-fails',['--corpus','v4','--split','heldout','--publish'],{CGQA_TEST_REFERENCE:JSON.stringify({falcon:'fail'})});
  assert.equal(r.status,1);assert.equal(m.status,'failed');assert.match(m.error,/falcon.*no tool was started/s);assert.deepEqual(tools(runs),[]);assert.equal(ref.rows.length,9,'every row is tried, so all failures are known at once');
  assert.equal('answers' in m,false);
 });
 check('#108: a time-out is tried once more; anything that is no fault of the repository stops the run',()=>{
  const slow={ORACLE_REFERENCE_TIMEOUT_S:'1'};
  const once=refRun('ref-hang-once',['--repo','mux'],{...slow,CGQA_TEST_REFERENCE:JSON.stringify({mux:'hang-once'})});assert.equal(once.r.status,0,once.r.stdout+once.r.stderr);
  assert.deepEqual(once.ref.rows[0].attempts.map(a=>a.outcome),['timeout','finished']);assert.equal(once.ref.rows[0].outcome,'passed');assert.equal(once.m.referenceTimeoutMs,1000);
  for(const a of once.ref.rows[0].attempts){assert(a.seconds>=0);assert.equal(typeof a.load,'number');}
  const twice=refRun('ref-hang',['--repo','mux','--reference-only'],{...slow,CGQA_TEST_REFERENCE:JSON.stringify({mux:'hang'})});assert.equal(twice.r.status,0,twice.r.stderr);
  assert.deepEqual(twice.ref.rows[0].attempts.map(a=>a.outcome),['timeout','timeout']);assert.equal(twice.ref.rows[0].outcome,'failed');assert.match(twice.ref.rows[0].reason,/1 seconds, twice/);
  const disk=refRun('ref-disk',['--reference-only'],{CGQA_TEST_REFERENCE:JSON.stringify({click:'disk'})});assert.equal(disk.r.status,1);assert.equal(disk.m.status,'failed');assert.match(disk.m.error,/^reference-click: exit 1/);
  assert.deepEqual(disk.ref.rows.map(x=>[x.name,x.outcome]),[['requests','passed'],['click','stopped']],'a row without an answer has no outcome');
  // a fault of ours: the control repository fails too
  const ours=refRun('ref-ours',['--reference-only'],{CGQA_TEST_REFERENCE:JSON.stringify({click:'fail','control-python-1':'fail'})});assert.equal(ours.r.status,1);assert.match(ours.m.error,/click: the reference fails on a repository of our own too/);assert.deepEqual(ours.controls.map(x=>x.repo),['control-python-1']);
  // `timeout -k` kills itself with a step that ignores TERM: a time-out like any other
  const stubborn=refRun('ref-stubborn',['--repo','mux','--reference-only'],{...slow,CGQA_TEST_REFERENCE:JSON.stringify({mux:'stubborn'})});assert.equal(stubborn.r.status,0,stubborn.r.stderr);assert.deepEqual(stubborn.ref.rows[0].attempts.map(a=>a.outcome),['timeout','timeout']);
 });
 check('#388: a run in stages, each on what the fetch left, does what one run does',()=>{
  const nets=path.join(tmp,'nets.jsonl');const base={CGQA_CGR_GO_FRONTEND:'',CGQA_CGR_GOMODCACHE:path.join(tmp,'baked'),CGQA_TEST_GOLOG:nets,CGQA_TEST_GOMODS:JSON.stringify({'go.mod':'module example.com/top\n'}),CGQA_TEST_TRACKED:JSON.stringify({mux:{'codegraph.json':'{}','a.go':''}}),CGQA_TEST_MASKED:'codegraph.json',ORACLE_GOMODCACHE:path.join(tmp,'never')};
  write(path.join(tmp,'baked','own.mod'),'the checker\'s own');
  const files=(d)=>fs.readdirSync(d,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>path.relative(d,path.join(e.parentPath,e.name))).sort();
  const stage=(name,s,argv,extra={},root=context)=>refRun(name,['--stage',s,...argv],{...base,...extra},root);
  const good=(x)=>{assert.equal(x.r.status,0,x.r.stdout+x.r.stderr);assert.equal(x.m.status,'complete');assert.equal(x.m.canonical,false);return x;};
  // fetch: the source without the tools' config files, and both module caches; nothing is indexed
  const f=good(stage('st-fetch','fetch',['--repo','mux']));const sha=readRepos(CORPUS).find(r=>r.name==='mux').sha;
  assert.deepEqual(f.m.fetched,{name:'mux',sha});assert.equal(f.m.stage,'fetch');assert.deepEqual(f.m.masked,{mux:['codegraph.json']});assert(!fs.existsSync(path.join(f.out,'repos/mux/codegraph.json'))&&fs.existsSync(path.join(f.out,'repos/mux/a.go')));
  assert.deepEqual(f.runs,[]);assert.equal(f.ref,null);assert.equal(f.m.split,'dev');assert(!fs.existsSync(path.join(f.out,'work')),'the clone the modules were read from is not handed on');assert.deepEqual(f.m.adapters,{});assert(!('versions' in f.m));
  assert.deepEqual(fs.readFileSync(nets,'utf8').trim().split('\n').map(l=>JSON.parse(l).cache),[path.join(f.out,'modules/cgr')]);assert.equal(fs.readFileSync(path.join(f.out,'modules/cgr/own.mod'),'utf8'),'the checker\'s own');assert(fs.existsSync(path.join(f.out,'modules/reference')));
  assert.deepEqual(files(path.join(tmp,'baked')),['own.mod'],'the image\'s cache stays as it is');
  assert(fs.existsSync(path.join(good(stage('st-python','fetch',['--repo','click'])).out,'modules/reference')),'a stage that only reads the directory cannot make it');
  // reference: on that source alone; a `git` or `go` that is started would fail
  const offline={CGQA_TEST_GIT_FETCH:JSON.stringify({mux:'no network'}),CGQA_TEST_GITLOG:path.join(tmp,'st-git.log'),CGQA_TEST_GONET:'down'};const before=files(f.out);
  const ref=good(stage('st-ref','reference',['--repo','mux','--fetched',f.out],{...offline,CGQA_TEST_REFERENCE:JSON.stringify({mux:150})}));
  assert.deepEqual(ref.runs.map(x=>[x.repo,x.subject]),[['mux','none']]);assert.deepEqual(ref.ref.rows.map(x=>[x.name,x.outcome,x.calls.nonTest]),[['mux','passed',150]]);assert.deepEqual(ref.m.masked,{mux:['codegraph.json']});assert.deepEqual(Object.keys(ref.m.versions),['tools']);
  assert(!fs.existsSync(path.join(ref.out,'repos'))&&!fs.existsSync(offline.CGQA_TEST_GITLOG));assert.deepEqual(files(f.out),before,'nothing is written to what the fetch left');
  assert.equal(ref.runs[0].modules,path.join(f.out,'modules/reference'));assert(!fs.existsSync(base.ORACLE_GOMODCACHE),'this machine\'s own cache is not touched');
  const whole=refRun('st-whole',['--repo','mux'],{...base,CGQA_TEST_REFERENCE:JSON.stringify({mux:150})});assert.equal(whole.r.status,0,whole.r.stdout+whole.r.stderr);
  const plain=(rows)=>rows.map(({attempts,...x})=>x);assert.deepEqual(plain(ref.ref.rows),plain(whole.ref.rows));assert.deepEqual(ref.m.files,whole.m.files);assert.deepEqual(ref.m.corpus,whole.m.corpus);
  // a reference that fails is an outcome, not a failure of the stage
  const bad=good(stage('st-ref-fails','reference',['--repo','mux','--fetched',f.out],{CGQA_TEST_REFERENCE:JSON.stringify({mux:'fail'})}));assert.equal(bad.ref.rows[0].outcome,'failed');assert.match(bad.ref.rows[0].reason,/scip-go FAILED/);
  // versions and fixtures: one tool, no repository
  const v=good(stage('st-versions','versions',['--subjects','code-graph-rag']));assert.deepEqual(v.runs,[]);assert.equal(v.m.versions.cgr,'test');assert.deepEqual(Object.keys(v.m.adapters),['code-graph-rag']);assert.deepEqual(v.m.repos,[]);assert.equal(v.m.split,null);
  const p=good(stage('st-pycg','fetch',['--repo','pycg']));assert.deepEqual(p.m.fetched,{name:'pycg',sha:whole.m.pycg});assert(fs.existsSync(path.join(p.out,'pycg/.git')));
  const t=good(stage('st-fixtures','fixtures',['--subjects','code-graph-rag','--fetched',p.out],{...offline,CGQA_TEST_PYCGLOG:path.join(tmp,'st-pycg.log')}));assert.equal(fs.readFileSync(path.join(tmp,'st-pycg.log'),'utf8'),path.join(p.out,'pycg'));assert.deepEqual(t.runs,[]);assert(!fs.existsSync(path.join(t.out,'pycg')));
  for(const x of ['t1/replay-cgr.json','t1/pycg-cgr.json','t3/meta-cgr.json'])assert.equal(fs.readFileSync(path.join(t.out,x),'utf8'),fs.readFileSync(path.join(whole.out,x),'utf8'),x);
  assert.deepEqual([...files(path.join(t.out,'t1')),...files(path.join(t.out,'t3'))],['pycg-cgr.json','replay-cgr.json','meta-cgr.json']);
  // a root module nobody can have for code-graph-rag is recorded too, so the row still gets its reference; an outage is no answer
  const top={CGQA_FETCH_WAIT_MS:'0',CGQA_TEST_GOMODS:JSON.stringify({'go.mod':'module example.com/top\n// FAIL\n'})};
  const root=good(stage('st-root','fetch',['--repo','mux'],top));assert.deepEqual(root.m.goModuleDownloadFailures.map(x=>[x.repo,x.module]),[['mux','.']]);assert(!('modules' in root.m.fetched));
  assert.equal(good(stage('st-ref-root','reference',['--repo','mux','--fetched',root.out])).ref.rows[0].outcome,'passed');
  const down=stage('st-down','fetch',['--repo','mux'],{...top,CGQA_TEST_GONET:'down'});assert.equal(down.m.status,'failed');assert.match(down.m.error,/a Go module of our own cannot be downloaded either/);assert(!('fetched' in down.m));
  // a module cache that is not there yet, as on a host, is an empty one
  good(stage('st-nocache','fetch',['--repo','mux'],{CGQA_CGR_GOMODCACHE:path.join(tmp,'no-such-cache')}));
  fs.symlinkSync(path.join(tmp,'baked'),path.join(tmp,'baked-link'));assert(fs.lstatSync(path.join(good(stage('st-link','fetch',['--repo','mux'],{CGQA_CGR_GOMODCACHE:path.join(tmp,'baked-link')})).out,'modules/cgr')).isDirectory(),'a copy, not the link');
  assert.equal(good(stage('st-relative','reference',['--repo','mux','--fetched',path.relative(context,f.out)])).runs[0].modules,path.join(f.out,'modules/reference'));
  // held-out: the stages without a tool need no --publish, as --reference-only
  const held=good(stage('st-held','fetch',['--split','heldout','--corpus','v4','--repo','echo']));
  for(const x of [f,ref,v,p,t,held])for(const no of ['tables.md','noise.json','answers'])assert(!fs.existsSync(path.join(x.out,no)),no);
  // Go modules nobody can have are known from the fetch: the reference goes without them, and the row says so
  const lack=good(stage('st-nomod','fetch',['--repo','mux'],{CGQA_FETCH_WAIT_MS:'0',CGQA_TEST_REFERENCE:JSON.stringify({mux:'nomodules'})}));assert.equal(lack.m.fetched.modules,'incomplete');
  assert.equal(good(stage('st-ref-nomod','reference',['--repo','mux','--fetched',lack.out],{CGQA_TEST_REFERENCE:JSON.stringify({mux:150})})).ref.rows[0].modules,'incomplete');
  // what is not that repository's finished fetch, of this corpus, is refused before anything runs
  const edit=(name,change)=>{const d=path.join(tmp,name);fs.cpSync(f.out,d,{recursive:true});const m=read(path.join(d,'manifest.json'));change(m);write(path.join(d,'manifest.json'),JSON.stringify(m));return d;};
  for(const [name,dir] of [['st-none',bin],['st-other',held.out],['st-pycg-as-row',p.out],['st-not-fetch',ref.out],['st-half',edit('fetch-half',m=>{m.status='failed';})],['st-name',edit('fetch-name',m=>{m.fetched.name='click';})],['st-sha',edit('fetch-sha',m=>{m.fetched.sha='b'.repeat(40);})],['st-corpus',edit('fetch-corpus',m=>{m.corpus.sha256='b'.repeat(64);})],['st-spec',edit('fetch-spec',m=>{m.spec='SPEC v1.0';})]]){
   const x=stage(name,'reference',['--repo','mux','--fetched',dir]);assert.equal(x.r.status,1,name);assert.match(x.m.error,/not a finished fetch of mux/,name);assert.deepEqual(x.runs,[]);}
  assert.match(stage('st-fix-row','fixtures',['--subjects','codegraph','--fetched',f.out]).m.error,/not a finished fetch of pycg/);
  // a missing version ends the stage, also for one tool; a failed fixture stage is a failure
  const none=stage('st-noversion','versions',['--subjects','codegraph'],{CGQA_TEST_REAL_VERSIONS:'1',CGQA_TEST_GIT_FAIL:'fatal: not here'});assert.equal(none.r.status,1);assert.match(none.m.error,/no version for codegraph/);
  assert.equal(stage('st-t3','fixtures',['--subjects','codegraph','--fetched',p.out],{CGQA_T3_REPRO_STATUS:'2'}).m.status,'failed');
  for(const [argv,why] of [[['--stage','score'],/--stage: unknown score/],[['--stage','fetch'],/--stage fetch takes one repository/],[['--stage','reference','--repo','mux'],/--stage reference needs --fetched/],[['--stage','reference','--repo','pycg','--fetched',p.out],/Unknown dev repo: pycg/],
   [['--stage','fetch','--repo','mux','--fetched',f.out],/--stage fetch takes no --fetched/],[['--fetched',f.out],/--fetched is for --stage/],[['--stage','fetch','--repo','pycg','--split','heldout'],/takes no --split/],[['--stage','reference','--repo','mux','--fetched',tmp],/--out is inside --fetched/],[['--stage','fetch','--repo','mux','--subjects','codegraph'],/starts no tool: it takes no --subjects/],[['--stage','versions'],/--stage versions takes one tool/],[['--stage','fixtures','--subjects','codegraph,code-graph-rag','--fetched',p.out],/takes one tool/],
   [['--stage','versions','--subjects','codegraph','--repo','mux'],/reads no repository/],[['--stage','versions','--subjects','codegraph','--split','heldout'],/reads no repository/],[['--stage','fetch','--repo','echo','--split','heldout','--corpus','v4','--publish'],/one stage of a run publishes nothing/],[['--stage','fetch','--repo','mux','--reference-only'],/--reference-only/],[['--stage','fetch','--corpus','draw','--split','discovery','--passes','1'],/--stage is for a registered corpus/]] as [string[],RegExp][]){
   const x=refRun('st-refused',argv);assert.notEqual(x.r.status,0,argv.join(' '));assert.match(x.r.stderr,why,argv.join(' '));assert.equal(x.m,null,'a refused run must not create its output');}
 });
 check('#388: a run finished from its parts gives the tables of one run, and starts nothing',()=>{
  const base={CGQA_CGR_GO_FRONTEND:'',CGQA_CGR_GOMODCACHE:path.join(tmp,'no-cache'),CGQA_FETCH_WAIT_MS:'0',CGQA_TEST_GOMODS:JSON.stringify({'go.mod':'module example.com/top\n','docs/go.mod':'module example.com/docs\n// FAIL\n'}),CGQA_TEST_REFERENCE:JSON.stringify({mux:150}),
   CGQA_TEST_TRACKED:JSON.stringify({mux:{'codegraph.json':'{}','a.go':''}}),CGQA_TEST_MASKED:'codegraph.json'};
  const row=readRepos(CORPUS).find(r=>r.name==='mux');const repo={name:'mux',sha:row.sha};const digest=(b)=>createHash('sha256').update(b).digest('hex');
  const good=(x)=>{assert.equal(x.r.status,0,x.r.stdout+x.r.stderr);assert.equal(x.m.status,'complete');return x;};
  const whole=good(refRun('fin-whole',['--repo','mux'],base));
  /** The parts as the host writes them: the stages run here, and what the tools' and the scorer's containers leave is taken from the run in one go. */
  const parts=(name,extra={},corpus=[])=>{const dir=path.join(tmp,name),run={id:'r1',image:'sha256:1',machine:'m1',hostScript:'a'.repeat(64),spec:SPEC_VERSION,limits:{cpus:3}};
   const part=(id,step,files,more)=>{for(const [f,b] of Object.entries(files))write(path.join(dir,'parts',id,'files',f),b);
    write(path.join(dir,'parts',id,'part.json'),JSON.stringify({schema:PART_SCHEMA,run,step,attempt:1,inputs:{},container:{id,seconds:1,exit:0,memory:false,time:false,size:false},outcome:'done',files:hashes(files as any),...more}));};
   const stage=(id,argv,names)=>{const x=good(refRun(`${name}-${id}`,['--stage',...argv,...corpus],{...base,...extra}));return {out:x.out,files:Object.fromEntries(['manifest.json',...names(x.out)].map(f=>[path.basename(f),fs.readFileSync(path.join(x.out,f))]))};};
   const pycg=stage('pycg',['fetch','--repo','pycg'],()=>[]);const pt={pycg:treeHash(path.join(pycg.out,'pycg'))};part('pycg','fetch',pycg.files,{repo:{name:'pycg',sha:whole.m.pycg},trees:pt});
   const f=stage('fetch',['fetch','--repo','mux'],()=>[]);for(const [n,from] of [['mux',f.out],['pycg',pycg.out]])fs.cpSync(from,path.join(dir,'fetched',n),{recursive:true,verbatimSymlinks:true});
   const trees={source:treeHash(path.join(f.out,'repos/mux')),'modules-reference':treeHash(path.join(f.out,'modules/reference')),'modules-cgr':treeHash(path.join(f.out,'modules/cgr'))};part('fetch','fetch',f.files,{repo,trees});
   const r=stage('ref',['reference','--repo','mux','--fetched',f.out],()=>['reference.json']);const scip=`mux-${row.sha.slice(0,12)}-0123456789abcdef.scip`;(r.files as any)[scip]=Buffer.from('index');part('ref','reference',r.files,{repo,inputs:{source:trees.source,'modules-reference':trees['modules-reference']}});
   const reference=digest(referenceText(SPEC_VERSION,JSON.parse(String(f.files['manifest.json'])).corpus,'dev',JSON.parse(String(r.files['reference.json'])).rows));
   const score:any={'masked.txt':Buffer.from('"codegraph.json"\n')},inputs:any={source:trees.source,index:digest('index')};
   for(const s of FOUR){const t=scoreNames(s).graph.slice(6),g={schema:SNAPSHOT_SCHEMA,subject:{name:s},capabilities:{siteLines:true,siteColumns:false,unresolved:true,provenance:true},files:[],nodes:[],edges:[],unresolved:[]} as any;
    part(`v-${t}`,'versions',stage(`v-${t}`,['versions','--subjects',s],()=>[]).files,{subject:s});
    part(`x-${t}`,'fixtures',stage(`x-${t}`,['fixtures','--subjects',s,'--fetched',pycg.out],()=>[`t1/replay-${t}.json`,`t1/pycg-${t}.json`,`t3/meta-${t}.json`]).files,{subject:s,inputs:pt});
    const graph=Buffer.from(JSON.stringify(g));part(`i-${t}`,'index',{'snapshot.json':graph,'indexed-commit':Buffer.from(row.sha)},{subject:s,repo,reference,inputs:{source:trees.source,...(s==='code-graph-rag'?{'modules-cgr':trees['modules-cgr']}:{})}});
    inputs[`graph-${t}`]=digest(graph);const w=path.join(whole.out,'work',s==='codegraph'?'w-mux':`w-mux-${s}`);
    for(const [from,to] of [['out.json',scoreNames(s).out],['out-missing.json',scoreNames(s).miss]])score[to]=Buffer.from(JSON.stringify({...read(path.join(w,from)),graphSha256:graphSha256(g)}));}
   part('score','score',score,{repo,reference,inputs});
   write(path.join(dir,'run.json'),JSON.stringify({schema:RUN_SCHEMA,run,corpus:JSON.parse(String(f.files['manifest.json'])).corpus,split:'dev',publish:false,subjects:FOUR,repos:['mux'],started:'2026-12-26T00:00:00Z'}));return dir;};
  // anything the finish starts beside the noise and table steps ends with 9, and a namespace check with 17
  const only=path.join(tmp,'bin-finish');fs.cpSync(bin,only,{recursive:true});for(const x of ['bash','git','go','npm','unshare'])write(path.join(only,x),'#!/bin/sh\nexit 9\n');
  const finish=(name,dir,extra={},argv=['--repo','mux'])=>refRun(name,[...argv,'--parts',dir],{...base,PATH:`${only}:${process.env.PATH}`,CGQA_TEST_VERSIONS_FAIL:'the finish reads no version itself',CGQA_TEST_STAGELOG:path.join(tmp,'fin-answers'),...extra});
  const dir=parts('fin-parts');const x=good(finish('fin-done',dir));assert.deepEqual(x.runs,[]);assert.equal(x.m.canonical,true);
  // `inputs`: the hashes of the result files, which name their graph here and not in the stand-in's run in one go
  const table=(o)=>JSON.stringify(read(path.join(o,'tables.json')),(k,v)=>(k==='inputs'?undefined:v)).replaceAll(o,'OUT');
  assert.equal(table(x.out),table(whole.out));const md=(o)=>fs.readFileSync(path.join(o,'tables.md'),'utf8');assert.equal(md(x.out),md(whole.out));
  assert.deepEqual(x.m.versions,whole.m.versions);assert.deepEqual(x.m.files,whole.m.files);assert.deepEqual(x.m.adapters,whole.m.adapters);assert.deepEqual(x.ref.rows.map(o=>o.calls),whole.ref.rows.map(o=>o.calls));
  assert.deepEqual(x.m.masked,{mux:['codegraph.json']});assert.deepEqual(x.m.masked,whole.m.masked);assert.deepEqual(whole.m.goModuleDownloadFailures,[{repo:'mux',module:'docs',log:'logs/gomod-mux--docs.log'}]);assert.deepEqual(x.m.goModuleDownloadFailures,[{repo:'mux',module:'docs',part:'fetch'}]);
  assert.equal(x.m.parts.run.id,'r1');assert.equal(x.m.parts.made.length,16);assert.equal(x.m.reference.sha256,read(path.join(dir,'parts/score/part.json')).reference,'the file the containers were given is the one the run ends with');
  assert(fs.existsSync(path.join(x.out,'work/w-mux/repo/go.mod')));
  // v4's answer questions start tools, so a finish asks none
  const v4=['--corpus','v4'];const limit={ORACLE_REFERENCE_TIMEOUT_S:'700'},d4=parts('fin-v4-parts',limit,v4);
  {const p=path.join(d4,'parts/v-cgr'),m=read(path.join(p,'files/manifest.json'));m.versionNotes={cgrGo:'unused'};const b=Buffer.from(JSON.stringify(m));write(path.join(p,'files/manifest.json'),b);const s=read(path.join(p,'part.json'));s.files['manifest.json']=digest(b);write(path.join(p,'part.json'),JSON.stringify(s));}
  assert.deepEqual(good(finish('fin-v4',d4,limit,['--repo','mux',...v4])).m.versionNotes,{cgrGo:'unused'});assert.match(finish('fin-limit',d4,{},['--repo','mux',...v4]).m.error,/the time limit of the reference is 700000, not 600000/);assert(!fs.existsSync(path.join(tmp,'fin-answers')));
  // a row the scorer fails on with an empty graph too is not run, as one whose reference failed
  {const p=path.join(dir,'parts/score/part.json'),was=fs.readFileSync(p,'utf8'),s=JSON.parse(was);write(p,JSON.stringify({...s,container:{...s.container,exit:3},outcome:'reference failed',reason:'the scorer fails on an empty graph too',files:{}}));
   const y=finish('fin-unscored',dir);assert.equal(y.r.status,1);assert.match(y.m.error,/the reference failed on mux \(the scorer fails on an empty graph too\): no row is left/);assert.equal(y.m.canonical,false);write(p,was);}
  // parts that are no whole run: refused with the reason, and no table
  fs.rmSync(path.join(dir,'parts/score'),{recursive:true});const lack=finish('fin-lack',dir);assert.equal(lack.r.status,1);assert.equal(lack.m.status,'failed');assert.match(lack.m.error,/no finished part for score mux/);assert(!fs.existsSync(path.join(lack.out,'tables.json')));
  // with a root go.work a whole run stops for any module, so the fetch marks it
  for(const [n,more,needed] of [['fin-work',{'go.work':'go 1.20\n'},true],['fin-nested',{},undefined]] as [string,any,any][])assert.deepEqual(good(refRun(n,['--stage','fetch','--repo','mux'],{...base,CGQA_TEST_GOMODS:JSON.stringify({...JSON.parse(base.CGQA_TEST_GOMODS),...more})})).m.goModuleDownloadFailures.map(z=>[z.module,z.needed]),[['docs',needed]]);
  // a root module nobody can have for code-graph-rag: the fetch says so, and the finish stops as one run does
  const top={CGQA_TEST_GOMODS:JSON.stringify({'go.mod':'module example.com/top\n// FAIL\n'})};assert.equal(refRun('fin-root-whole',['--repo','mux'],{...base,...top}).m.status,'failed');
  assert.match(finish('fin-root',parts('fin-root-parts',top)).m.error,/code-graph-rag needs Go modules that nobody can have \(\.\)/);
  for(const [argv,why] of [[['--stage','versions','--subjects','codegraph'],/--parts takes no --stage/],[['--repo','mux','--reference-only'],/--parts takes no --reference-only/],[['--corpus','draw','--split','discovery','--passes','1'],/--parts is for a registered corpus/],
   [['--split','heldout','--publish'],/--parts takes no held-out run yet/]] as [string[],RegExp][]){const y=finish('fin-refused',dir,{},argv);assert.notEqual(y.r.status,0);assert.match(y.r.stderr,why);assert.equal(y.m,null);}
  const inside=spawnSync(process.execPath,[path.join(context,'tools/repro.ts'),'--repo','mux','--parts',dir,'--out',path.join(dir,'out')],{cwd:context,encoding:'utf8',env:{...baseEnv}});assert.match(inside.stderr,/--out is inside --parts/);assert(!fs.existsSync(path.join(dir,'out')));
 });
 // A made-up list and draw, so no real candidate is touched here.
 const drawn=path.join(tmp,'context-draw');fs.cpSync(context,drawn,{recursive:true});
 const cands=Array.from({length:60},(_,i)=>({language:i%2?'go':'python',id:i+1,ownerId:i+901,name:`o${i+1}__r_${i+1}`,commit:(i+1).toString(16).padStart(40,'0'),license:'MIT',stars:300,kb:500})) as any[];
 cands[0].commit='f'.repeat(64);
 const listText=formatList('2026-01-01',cands);write(path.join(drawn,LIST),listText);
 const merged='2026-01-02T00:00:00.000Z',signature='ab'.repeat(48),randomness=sha256(Buffer.from(signature,'hex'));
 write(path.join(drawn,DRAW),JSON.stringify({schema:'graph-assay/corpus-draw@1',chain:CHAIN.hash,list:sha256(listText),sides:{commit:'c'.repeat(40),merged,round:firstRound(Date.parse(merged)),randomness,signature},heldout:null}));
 const cgroup=path.join(tmp,'cgroup');write(path.join(cgroup,'cpu.max'),'300000 100000\n');write(path.join(cgroup,'memory.max'),'6442450944\n');
 const discovery=(l)=>order(cands,'discovery',randomness,null).filter(x=>x.language===l).map(x=>x.name);
 const drawRun=(name,argv,extra={})=>refRun(name,['--corpus','draw','--split','discovery',...argv],{CGQA_CGROUP:cgroup,...extra},drawn);
 const plenty=(...except)=>Object.fromEntries(cands.map(c=>[c.name,150]).filter(([k])=>!except.includes(k)));
 check('#108: --corpus draw walks the drawn order until N of each language pass, and the tools run on those alone',()=>{
  const py=discovery('python'),go=discovery('go');assert(py.length>5&&go.length>5);
  const {r,out,m,ref,runs}=drawRun('draw',['--passes','2'],{CGQA_TEST_REFERENCE:JSON.stringify({...plenty(),[py[0]]:'fail',[py[1]]:99,[go[1]]:100})});
  assert.equal(r.status,0,r.stdout+r.stderr);
  assert.deepEqual(ref.rows.map(x=>[x.name,x.rank,x.outcome]),[[py[0],1,'failed'],[py[1],2,'failed'],[py[2],3,'passed'],[py[3],4,'passed'],[go[0],1,'passed'],[go[1],2,'passed']]);
  assert.match(ref.rows[1].reason,/99 calls/);const kept=[py[2],py[3],go[0],go[1]];
  assert.deepEqual(tools(runs).map(x=>x.repo+' '+x.subject),kept.flatMap(k=>FOUR.map(f=>k+' '+f)));
  assert.equal(m.status,'complete');assert.equal(m.canonical,false,'canonical tables come from a registered corpus');assert.deepEqual(m.repos.map(x=>x.name),kept);assert.equal(m.passes,2);assert.equal(m.limits.cgroup,cgroup,'limits read elsewhere than the container\'s say so');
  assert.deepEqual(m.corpus,{file:LIST,sha256:sha256(listText),draw:{file:DRAW,sha256:sha256(fs.readFileSync(path.join(drawn,DRAW)))}});
  const t=read(path.join(out,'tables.json'));assert.deepEqual(t.repos,kept);assert.equal(t.split,'discovery');assert.equal(t.corpus,'corpus-draw.txt');assert.deepEqual(t.missingRuns,[]);assert.deepEqual(Object.keys(t.subjects),FOUR);
  const c=cands.find(x=>x.name===py[2]);const row=readRepos(path.join(out,'corpus-draw.txt')).find(x=>x.name===py[2]);assert.equal(row.url,`https://github.com/${py[2].replace('__','/')}.git`);assert.equal(row.sha,c.commit);
  assert.equal('answers' in m,false);
 });
 check('#108: no tool may start on the held-out side of the draw, and its order must exist',()=>{
  const go=(argv)=>refRun('draw-held',['--corpus','draw','--split','heldout',...argv],{CGQA_CGROUP:cgroup},drawn);
  for(const argv of [['--passes','2'],['--passes','2','--publish']]){const x=go(argv);assert.notEqual(x.r.status,0);assert.match(x.r.stderr,/held-out side.*--reference-only/s,argv.join());assert.deepEqual(x.runs,[]);}
  {const x=go(['--passes','2','--reference-only']);assert.notEqual(x.r.status,0);assert.match(x.r.stderr,/held-out order is not drawn yet/);assert.deepEqual(x.runs,[]);}
  for(const [argv,why] of [[['--split','discovery'],/--passes/],[['--split','discovery','--passes','0'],/--passes/],[['--split','discovery','--passes','2x'],/--passes/],[['--passes','2'],/Unknown split: dev/],[['--split','discovery','--passes','2','--repo','x'],/--repo/],[['--split','discovery','--passes','2','--subjects','codegraph,code-graph-rag'],/canonical subjects/]] as [string[],RegExp][]){
   const x=refRun('draw-bad',['--corpus','draw',...argv],{CGQA_CGROUP:cgroup},drawn);assert.notEqual(x.r.status,0,argv.join(' '));assert.match(x.r.stderr,why,argv.join(' '));assert.equal(x.m,null,argv.join(' '));}
  {const x=refRun('draw-passes-v1',['--passes','2']);assert.match(x.r.stderr,/--passes/);assert.equal(x.m,null);}
  // without a draw nothing says which side a repository is on (the repository has both files: a copy without them)
  const undrawn=path.join(tmp,'context-undrawn');fs.cpSync(context,undrawn,{recursive:true});
  for(const [file,why] of [[DRAW,/not drawn yet/],[LIST,/no candidate list/]] as const){fs.rmSync(path.join(undrawn,file));
   const x=refRun('draw-none',['--corpus','draw','--split','discovery','--passes','2'],{CGQA_CGROUP:cgroup},undrawn);assert.notEqual(x.r.status,0);assert.match(x.r.stderr,why);assert.deepEqual(x.runs,[]);}
 });
 check('#108: a drawn candidate is checked under the limits its rule names, or not at all',()=>{
  const cg=(name,cpu,mem)=>{const d=path.join(tmp,name);write(path.join(d,'cpu.max'),cpu);write(path.join(d,'memory.max'),mem);return d;};
  const swap=cg('cg-swap','300000 100000\n','6442450944\n');write(path.join(swap,'memory.swap.max'),'max\n');
  for(const d of [swap,cg('cg-cpu','max 100000\n','6442450944\n'),cg('cg-mem','300000 100000\n','max\n'),path.join(tmp,'cg-absent')]){const x=drawRun('draw-limits',['--passes','1'],{CGQA_CGROUP:d});assert.notEqual(x.r.status,0);assert.match(x.r.stderr,/--cpus 3 --memory 6g --memory-swap 6g/);assert.equal(x.m,null);}
  {const x=drawRun('draw-timeout',['--passes','1'],{ORACLE_REFERENCE_TIMEOUT_S:'5'});assert.match(x.r.stderr,/ORACLE_REFERENCE_TIMEOUT_S/);assert.equal(x.m,null);}
 });
 check('#108: a candidate that is gone fails; one the network could not reach stops the walk',()=>{
  const py=discovery('python');const log=path.join(tmp,'fetches');const wait={CGQA_TEST_GITLOG:log,CGQA_FETCH_WAIT_MS:'1'};
  const gone=drawRun('draw-gone',['--passes','1','--reference-only'],{...wait,CGQA_TEST_REFERENCE:JSON.stringify(plenty()),CGQA_TEST_GIT_FETCH:JSON.stringify({[py[0]]:'remote: Repository not found.\nfatal: repository not found'})});
  assert.equal(gone.r.status,0,gone.r.stdout+gone.r.stderr);assert.deepEqual(gone.ref.rows.map(x=>x.outcome),['failed','passed','passed']);assert.match(gone.ref.rows[0].reason,/cannot be fetched.*Repository not found/s);
  assert.equal(fs.readFileSync(log,'utf8').trim().split('\n').length,3);assert(!gone.runs.some(x=>x.repo===py[0]));
  const net=drawRun('draw-net',['--passes','1','--reference-only'],{...wait,CGQA_TEST_REFERENCE:JSON.stringify(plenty()),CGQA_TEST_GIT_FETCH:JSON.stringify({[py[0]]:'fatal: unable to access: Could not resolve host: github.com'})});
  assert.equal(net.r.status,1);assert.equal(net.m.status,'failed');assert.match(net.m.error,/Could not resolve host/);assert.deepEqual(net.ref.rows,[]);assert.deepEqual(net.runs,[]);
 });
 check('#108: vendored and generated paths leave the count; one the corpus format cannot hold fails the candidate',()=>{
  const go=discovery('go');const pb='// Code generated by x. DO NOT EDIT.\npackage a\n';
  const {r,ref,runs,out}=drawRun('draw-exclude',['--passes','1'],{CGQA_TEST_REFERENCE:JSON.stringify(plenty()),CGQA_TEST_TRACKED:JSON.stringify({[go[0]]:{'a b/vendor/x.go':'package x\n'},[go[1]]:{'vendor/x.go':'package x\n','a.pb.go':pb,'a.go':'package a\n'}})});
  assert.equal(r.status,0,r.stdout+r.stderr);const g=ref.rows.filter(x=>x.language==='go');assert.deepEqual(g.map(x=>x.outcome),['failed','passed']);assert.match(g[0].reason,/cannot hold the path "a b\/vendor"/);
  assert.deepEqual(g[1].exclude,['a.pb.go','vendor']);assert.deepEqual([...new Set(runs.filter(x=>x.repo===go[1]).map(x=>x.exclude))],['a.pb.go,vendor'],'the tools are scored without them too');
  assert.deepEqual(readRepos(path.join(out,'corpus-draw.txt')).find(x=>x.name===go[1]).exclude,['a.pb.go','vendor']);
 });
 check('#108: a drawn candidate\'s tool goes without a Go module nobody can have, whatever the reference had; an outage stops the run',()=>{
  const go=discovery('go');
  const run1=(name,how,extra={})=>drawRun(name,['--passes','1'],{CGQA_FETCH_WAIT_MS:'1',CGQA_CGR_GO_FRONTEND:'',CGQA_CGR_GOMODCACHE:path.join(tmp,'gocache-draw'),CGQA_TEST_GOMODS:JSON.stringify({'go.mod':'module example.com/x\n// FAIL\n'}),CGQA_TEST_REFERENCE:JSON.stringify({...plenty(),[go[0]]:how}),...extra});
  for(const how of [150,'nomodules']){const x=run1(`draw-mods-${how}`,how);assert.equal(x.r.status,0,x.r.stdout+x.r.stderr);assert.equal(x.m.status,'complete');
   assert.deepEqual(x.m.goModuleDownloadFailures.map(f=>[f.repo,f.module]),[[go[0],'.']]);assert(!('needed' in x.m.goModuleDownloadFailures[0]),'only a fetch stage marks one');assert.match(x.r.stderr,/root module download failed/);assert.equal(tools(x.runs).filter(t=>t.repo===go[0]).length,4);
   assert.equal(x.ref.rows.find(r=>r.name===go[0]).modules,how===150?undefined:'incomplete');}
  const down=run1('draw-mods-down',150,{CGQA_TEST_GONET:'down'});assert.equal(down.r.status,1);assert.equal(down.m.status,'failed');assert.match(down.m.error,/^gomod-.*a Go module of our own cannot be downloaded either/);assert.deepEqual(tools(down.runs),[]);
 });
 check('#108: a side with too few candidates that pass ends without tables, and says so',()=>{
  const py=discovery('python');const x=drawRun('draw-short',['--passes',String(py.length+1)],{CGQA_TEST_REFERENCE:JSON.stringify(plenty())});
  assert.equal(x.r.status,1);assert.equal(x.m.status,'failed');assert.match(x.m.error,new RegExp(`only ${py.length} python`));assert.equal(x.ref.rows.length,py.length);assert.deepEqual(tools(x.runs),[]);
 });
}finally{fs.rmSync(tmp,{recursive:true,force:true});}
console.log(`${n}/${n} reproduction checks`);
