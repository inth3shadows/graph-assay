#!/usr/bin/env node
// Hermetic check of which folders outside a checkout oracle/run.sh opens to an indexer under bwrap (#263): none that the repository, an install or PATH
// leads to, unless GRAPH_ASSAY_INDEX_RO names it. A stand-in bwrap writes its arguments down and starts the indexer, a stand-in too; where the real bwrap
// works, it starts that with the same arguments, and the indexer says what it could read. The rule itself, without a run, is in oracle/sandboxed-test.ts.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { lockTree } from '../lib/npm-tree.ts';
import { own } from '../lib/sandbox.ts';
import { backend } from './sandboxed.ts';

const tmp = fs.realpathSync(fs.mkdtempSync('/tmp/cgqa-outside-')); // not TMPDIR: bwrap hides /tmp, and the rule is about what it hides
const at = (...p: string[]) => path.join(tmp, ...p);
const put = (f: string, t = '', mode = 0o644) => { fs.mkdirSync(path.dirname(at(f)), { recursive: true }); fs.writeFileSync(at(f), t, { mode }); return at(f); };
const link = (to: string, f: string) => { fs.mkdirSync(path.dirname(at(f)), { recursive: true }); fs.symlinkSync(to, at(f)); };
const git = (dir: string, ...a: string[]) => { const r = spawnSync('git', ['-C', at(dir), '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); };
const commit = (dir: string) => { if (!fs.existsSync(at(dir, '.git'))) git(dir, 'init', '-q'); git(dir, 'add', '-Af'); git(dir, 'commit', '-qm', 'x', '--allow-empty'); };

delete process.env.GRAPH_ASSAY_INDEX_ISOLATION; const kind = (() => { try { return backend(); } catch { return 'none'; } })(); const real = kind === 'bwrap' ? own('bwrap').at : undefined;
if (!real) console.log('note: no real bwrap here, so its arguments are checked, and not what an indexer can read');

const modules = `tools/${lockTree()}/node_modules`;
for (const tool of ['scip-python', 'scip-typescript']) {
  put(`${modules}/@sourcegraph/${tool}/package.json`, '{"version":"0.0.0"}');
  put(`${modules}/.bin/${tool}`, `#!/usr/bin/env node\nconst fs=require('node:fs');const a=process.argv;const c='pyrightconfig.json';fs.writeFileSync(a[a.indexOf('--output')+1],'index');console.log('config '+(fs.existsSync(c)?fs.readFileSync(c,'utf8').replaceAll('\\n',' '):''));
for(let i=0;i<99;i++)for(const s of ['','pkg/'])try{fs.readFileSync(${JSON.stringify(at('case-'))}+i+'/outside/'+s+'marker');console.log('reads '+i);}catch{}\n`, 0o755);
}
const scip = put('scip', '#!/bin/sh\necho \'{"documents":[]}\'\n', 0o755);

type Run = { status: number | null; out: string; err: string; args: string[] | null; results: any; venv: string | undefined; reads: string[] };
let runs = 0;
/** One run of the reference alone. `args`: what bwrap got for the indexer, null when none started (the index was in the cache). `first` comes before all else on PATH, `rest`
 * is what follows the stand-in, which is written anew for each run, because a sandbox gets almost none of the environment, but in one folder per repository, because PATH can
 * count in the key; `mute`: it gives no answer. */
function run(dir: string, lang: 'python' | 'ts' | 'rust' | 'jvm', over: Record<string, string> = {}, { first = '', rest = process.env.PATH!, mute = false } = {}): Promise<Run> {
  const args = at(`args-${++runs}`); const work = at('work', dir); const bin = at('bin', dir);
  put(`bin/${dir}/bwrap`, mute ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\nfor a; do last=$a; done\n[ "$last" = graph-assay ] || printf '%s\\n' "$@" > '${args}'\n${real ? `exec '${real}' "$@"` : 'while [ "$1" != -- ]; do shift; done\nshift\nexec "$@"'}\n`, 0o755);
  const env = { ...process.env, NODE_NO_WARNINGS: '1', PATH: `${first && `${first}:`}${bin}:${rest}`, TMPDIR: tmp, CGQA_SUBJECT: 'none', GRAPH_ASSAY_INDEX_ISOLATION: '', GRAPH_ASSAY_INDEX_RO: '', ORACLE_WORK: work,
    ORACLE_SCIP_CACHE: at('cache', dir), ORACLE_TOOLS: at('tools'), SCIP_BIN: scip, ORACLE_REDACT: '', ORACLE_STEP: '', ORACLE_SHOW: '0', ...over };
  return new Promise((done) => {
    const p = spawn('bash', [path.join(import.meta.dirname, 'run.sh'), 't', at(dir), lang], { env }); let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (status) => {
      const w = path.join(work, 'w-t-reference'); const result = path.join(w, 'out.json'); const log = path.join(w, 'scip.log');
      const config = fs.existsSync(log) && /^config \{(?: "venvPath": "(.*?)", "venv": "(.*?)",)?/m.exec(fs.readFileSync(log, 'utf8'));
      done({ status, out, err, args: fs.existsSync(args) ? fs.readFileSync(args, 'utf8').split('\n') : null, results: fs.existsSync(result) ? JSON.parse(fs.readFileSync(result, 'utf8')) : null,
        venv: config && config[1] ? path.join(config[1], config[2]) : undefined, reads: fs.existsSync(log) ? [...fs.readFileSync(log, 'utf8').matchAll(/^reads (\d+)$/gm)].map((m) => m[1]) : [] });
    });
  });
}
const good = (r: Run) => { assert.equal(r.status, 0, r.out + r.err); return r; };
/** The paths that bwrap got for the indexer and that lie in the folder `out`. */
const opened = (r: Run, out: string) => { assert(r.args, `no indexer started: ${r.out}${r.err}`); return r.args.filter((a, i) => (a === out || a.startsWith(`${out}/`)) && /^--(ro-)?bind$/.test(r.args![i - 1])); };
const setting = (r: Run) => /GRAPH_ASSAY_INDEX_RO='(.*)'$/m.exec(r.err)?.[1];

let n = 0;
const checks: [string, () => Promise<void>][] = [];
const check = (name: string, fn: () => Promise<void>) => checks.push([name, fn]);
const SITE = 'lib/python3.12/site-packages';
const venvAt = (d: string) => { put(`${d}/pyvenv.cfg`, 'version = 3.12.1\n'); put(`${d}/${SITE}/dep/__init__.py`); put(`${d}/bin/python3`, '#!/bin/sh\nexit 0\n', 0o755); };

/** A repository whose install leads to the folder `out`: closed and named without the setting, which the run prints; open with it, from another index. */
const CASES: [string, 'python' | 'ts', string, string, (d: string, out: string) => void, { PATH?: (d: string, out: string) => string; venv?: boolean; also?: string[] }?][] = [
  ['a committed .venv link', 'python', '.venv', '', (d, out) => { venvAt(out); link(at(out), `${d}/.venv`); commit(d); }, { venv: true }],
  ['a committed .venv folder with a path file', 'python', `.venv/${SITE}/a.pth`, '', (d, out) => { put(`${out}/m.py`); venvAt(`${d}/.venv`); put(`${d}/.venv/${SITE}/a.pth`, `${at(out)}\n`); commit(d); }],
  ['an untracked .venv whose path file crosses a committed link', 'python', `.venv/${SITE}/a.pth`, '/pkg', (d, out) => { put(`${out}/pkg/m.py`); link(at(out), `${d}/vendor`); commit(d); venvAt(`${d}/.venv`); put(`${d}/.venv/${SITE}/a.pth`, '../../../../vendor/pkg\n'); }],
  ['a path file that crosses a link in a submodule', 'python', `.venv/${SITE}/a.pth`, '', (d, out) => { put(`${out}/m.py`); put(`${d}-mod/a.py`); link(at(out), `${d}-mod/to`); commit(`${d}-mod`); put(`${d}/b.py`); commit(d); git(d, 'submodule', 'add', '-q', at(`${d}-mod`), 'sub'); commit(d);
    venvAt(`${d}/.venv`); put(`${d}/.venv/${SITE}/a.pth`, `${at(d)}/sub/to\n`); }],
  ['a committed npm link', 'ts', 'node_modules/dep', '', (d, out) => { put(`${out}/index.d.ts`); link(at(out), `${d}/node_modules/dep`); commit(d); }],
  ['an npm link in a submodule', 'ts', 'sub/node_modules/@s/dep', '', (d, out) => { put(`${out}/index.d.ts`); put(`${d}-mod/a.ts`); link(at(out), `${d}-mod/node_modules/@s/dep`); commit(`${d}-mod`); put(`${d}/b.ts`); commit(d); git(d, 'submodule', 'add', '-q', at(`${d}-mod`), 'sub'); commit(d); }],
  ['a link that npm makes from a committed lockfile', 'ts', 'node_modules/dep', '', (d, out) => {
    put(`${out}/index.d.ts`); put(`${out}/cli.js`, '', 0o755); const dep = { name: 'dep', version: '1.0.0', bin: { dep: 'cli.js' } }; put(`${out}/package.json`, JSON.stringify(dep)); const root = { name: 'r', version: '1.0.0', dependencies: { dep: 'file:../outside' } }; put(`${d}/package.json`, JSON.stringify(root));
    put(`${d}/package-lock.json`, JSON.stringify({ name: 'r', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': root, '../outside': dep, 'node_modules/dep': { resolved: '../outside', link: true } } })); commit(d);
    const r = spawnSync('npm', ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: at(d), encoding: 'utf8', env: { ...process.env, npm_config_cache: at('npm-cache') } }); assert.equal(r.status, 0, r.stdout + r.stderr); assert(fs.lstatSync(at(d, 'node_modules/dep')).isSymbolicLink());
  }, { also: ['node_modules/.bin/dep'] }],
  ['an npm link below folders with odd names', 'ts', ':(x)pkg/node_modules/.codebase-memory', '', (d, out) => { put(`${out}/index.d.ts`); link(at(out), `${d}/:(x)pkg/node_modules/.codebase-memory`); commit(d); }],
  ['a committed .venv link whose bin is first on PATH', 'python', '.venv', '', (d, out) => { venvAt(out); link(at(out), `${d}/.venv`); commit(d); }, { venv: true, PATH: (d) => at(d, '.venv/bin') }],
  ['the same, with PATH naming the folder itself', 'python', '.venv', '', (d, out) => { venvAt(out); link(at(out), `${d}/.venv`); commit(d); }, { venv: true, PATH: (_, out) => at(out, 'bin') }],
  ['a committed link named venv whose bin is first on PATH', 'python', 'venv/bin', '', (d, out) => { venvAt(out); link(at(out), `${d}/venv`); commit(d); }, { PATH: (d) => at(d, 'venv/bin') }],
];
CASES.forEach(([what, lang, name, sub, make, how = {}], i) => check(`${what} opens nothing outside the checkout unless the user names it`, async () => {
  const d = `case-${i}/repo`, out = `case-${i}/outside`; put(`${d}/a.${lang === 'ts' ? 'ts' : 'py'}`, 'x = 1\n'); if (lang === 'ts') put(`${d}/tsconfig.json`, '{}'); make(d, out); put(`${out}${sub}/marker`);
  const path1 = { first: how.PATH?.(d, out) };
  const shut = good(await run(d, lang, {}, path1)); assert.deepEqual(opened(shut, at(out)), [], what); if (real) assert.deepEqual(shut.reads, [], what); assert.equal(shut.venv, how.venv || !fs.existsSync(at(d, '.venv')) ? undefined : at(d, '.venv'), what);
  const names = [...how.also ?? [], name]; assert.deepEqual(shut.results.notOpened, names, what); assert.match(shut.err, /^t: 1 folder outside the checkout was not opened to the indexer:$/m); assert(shut.err.includes(`t:   ${name} -> ${at(out)}${sub}\n`), shut.err);
  assert.equal(setting(shut), at(out) + sub, shut.err);
  const again = good(await run(d, lang, {}, path1)); assert.equal(again.args, null, 'the index is in the cache'); assert.equal(again.err, shut.err, 'the run says the same'); assert.deepEqual(again.results.notOpened, names);
  const open = good(await run(d, lang, { GRAPH_ASSAY_INDEX_RO: setting(shut)! }, path1)); assert(opened(open, at(out)).includes(at(out) + sub + (how.PATH && !how.venv ? '/bin' : '')), `${what}: a new index, with the folder: ${open.args}`); assert.equal(open.results.notOpened, undefined); assert.doesNotMatch(open.err, /not opened/); if (real && !(how.PATH && !how.venv)) assert.deepEqual(open.reads, [String(i)], what); // of a folder on PATH only the programs are opened
  if (how.venv) assert.equal(open.venv, at(d, '.venv'));
}));

check('a .venv that only the clone has is not read, and the index is another than before', async () => {
  // dangling where the user has it, and there in the clone; and deleted from the working tree
  for (const [i, gone] of [false, true].entries()) {
    const d = `clone-${i}/repo`; put(`${d}/a.py`, 'x = 1\n'); const clone = at('work', d, 'w-t-reference/repo');
    venvAt(`clone-${i}/outside`); link(gone ? at(`clone-${i}/outside`) : path.relative(clone, at(`clone-${i}/outside`)), `${d}/.venv`); commit(d); if (gone) fs.rmSync(at(d, '.venv')); assert(!fs.existsSync(at(d, '.venv')));
    const r = good(await run(d, 'python')); assert(fs.existsSync(path.join(clone, '.venv/pyvenv.cfg')), 'the clone has one'); assert.equal(r.venv, undefined); assert.deepEqual(opened(r, at(`clone-${i}/outside`)), []);
    const bare = good(await run(d, 'python', { GRAPH_ASSAY_INDEX_ISOLATION: 'none' })); assert.doesNotMatch(bare.out, /cache hit/, 'not the key of an index that read it'); assert.equal(bare.venv, path.join(clone, '.venv'), 'without bwrap, as before');
  }
});
check('an install inside the checkout: the same index as without the rule, nothing said, nothing recorded', async () => {
  for (const [lang, d] of [['python', 'in-py/repo'], ['ts', 'in-ts/repo']] as const) {
    if (lang === 'python') { put(`${d}/a.py`, 'x = 1\n'); put(`${d}/pkg/m.py`); commit(d); venvAt(`${d}/.venv`); put(`${d}/.venv/${SITE}/a.pth`, `${at(d)}/pkg\n`); } else { put(`${d}/a.ts`); put(`${d}/tsconfig.json`, '{}'); put(`${d}/packages/b/index.ts`); commit(d); link('../packages/b', `${d}/node_modules/b`); }
    const r = good(await run(d, lang, {}, { first: `${at(d)}/.venv/bin` })); assert(r.args); assert.doesNotMatch(r.err, /outside/); assert.equal(r.results.notOpened, undefined); if (lang === 'python') { assert.equal(r.venv, at(d, '.venv')); assert(r.args.includes(at(d, '.venv/bin')), 'the python of the PATH is still its own'); }
    for (const kind of ['none', 'bwrap']) assert.match(good(await run(d, lang, { GRAPH_ASSAY_INDEX_ISOLATION: kind })).out, /cache hit/, `the key is the one of ${kind}`);
  }
});
check('of two folders in one path file, naming the one or the other gives two indexes', async () => {
  const d = 'two/repo'; put(`${d}/a.py`, 'x = 1\n'); commit(d); venvAt(`${d}/.venv`); for (const x of ['one', 'two']) put(`two/${x}/m.py`); put(`${d}/.venv/${SITE}/a.pth`, `${at('two/one')}\n${at('two/two')}\n`);
  for (const [x, y] of [['one', 'two'], ['two', 'one']]) { const r = good(await run(d, 'python', { GRAPH_ASSAY_INDEX_RO: at('two', x) })); assert.deepEqual([opened(r, at('two', x)).length > 0, opened(r, at('two', y))], [true, []]); assert.equal(setting(r), `${at('two', x)}:${at('two', y)}`); assert.deepEqual(r.results.notOpened, [`.venv/${SITE}/a.pth`]); }
});
check('a setting that cannot be meant stops the run before anything starts', async () => {
  const d = 'bad/repo'; put(`${d}/a.py`); commit(d); link(at(d), 'bad/link');
  for (const [v, why] of [['rel', 'is not an absolute path'], [at('bad/none'), 'is no folder'], [at('bad/link'), `is not its real path: give ${at(d)}`], ['/tmp/', 'is \\$HOME, /tmp, a folder above']]) {
    const r = await run(d, 'python', { GRAPH_ASSAY_INDEX_RO: v }); assert.equal(r.status, 1, v); assert.match(r.err, new RegExp(`GRAPH_ASSAY_INDEX_RO: ${v.replace(/(.)\/$/, '$1')} ${why}`)); assert.equal(r.args, null); assert(!fs.existsSync(at('work', d)), 'nothing was made');
  }
  good(await run(d, 'python', { GRAPH_ASSAY_INDEX_RO: 'rel', GRAPH_ASSAY_INDEX_ISOLATION: 'none' })); // the setting is for bwrap alone
});
check('a .venv that leads nowhere when the rule is asked, and out of the checkout once the clone is there, is not read', async () => {
  const d = 'late/repo'; put(`${d}/a.py`, 'x = 1\n'); venvAt('late/outside'); link(at('late/outside'), `${d}/env`); commit(d); link(at('work', d, 'w-t-reference/repo/env'), `${d}/.venv`);
  const r = good(await run(d, 'python')); assert(fs.existsSync(at(d, '.venv/pyvenv.cfg')), 'it is there now'); assert.equal(r.venv, undefined); assert.deepEqual(opened(r, at('late/outside')), []);
});
check('of two environments on PATH that the user named, the one and the other give two indexes, and so does their order', async () => {
  const d = 'envs/repo'; put(`${d}/a.py`, 'x = 1\n'); commit(d); for (const x of ['one', 'two']) venvAt(`envs/${x}`);
  for (const x of ['one', 'two']) { fs.rmSync(at(d, 'venv'), { force: true }); link(at('envs', x), `${d}/venv`); const r = good(await run(d, 'python', { GRAPH_ASSAY_INDEX_RO: `${at('envs/one')}:${at('envs/two')}` }, { first: at(d, 'venv/bin') })); assert(opened(r, at('envs', x)).length, `${x}: an index of its own`); assert.equal(r.results.notOpened, undefined); }
  for (const x of ['one', 'two']) link(at('envs', x), `${d}/${x}`);
  for (const order of [[at(d, 'one/bin'), at(d, 'two/bin')], [at(d, 'two/bin'), at(d, 'one/bin')], ['/usr/bin', at(d, 'one/bin')], [at(d, 'one/bin')], [`${at(d, 'one/bin')}/none/..`]]) {
    const again = () => run(d, 'python', { GRAPH_ASSAY_INDEX_RO: `${at('envs/one')}:${at('envs/two')}`, ORACLE_SCIP_CACHE: at('envs/cache') }, { first: order.join(':') });
    assert(good(await again()).args, `${order}: an index of its own`); assert.match(good(await again()).out, /cache hit/, `${order}: the same again`);
  }
});
check('a program that only a closed folder on PATH has stops the run, which names the folder', async () => {
  const d = 'prog/repo'; put(`${d}/a.py`); put('prog/outside/node', '#!/bin/sh\n', 0o755); link(at('prog/outside'), `${d}/tools`); commit(d);
  fs.rmSync(at('prog/outside/node')); fs.symlinkSync(process.execPath, at('prog/outside/node'));
  // a PATH with all that the run needs, and node in the closed folder alone
  fs.mkdirSync(at('prog/bin')); for (const dir of ['/usr/bin', '/bin']) for (const f of fs.readdirSync(dir)) if (!/^(node|nodejs|bwrap)$/.test(f) && !fs.existsSync(at('prog/bin', f))) fs.symlinkSync(path.join(dir, f), at('prog/bin', f));
  const r = await run(d, 'python', {}, { first: `${at(d)}/tools`, rest: at('prog/bin') }); assert.equal(r.status, 1, r.out + r.err); assert.match(r.err, new RegExp(`node is only in ${at(d)}/tools, which leads outside the checkout`)); assert.equal(r.args, null);
  const q = await run(d, 'python', { ORACLE_REDACT: '1' }, { first: `${at(d)}/tools`, rest: at('prog/bin') }); assert.equal(q.status, 1); assert.match(q.err, /node is only in a folder on PATH, which leads outside/); assert(!(q.out + q.err).includes('tools'), q.err);
});
check('without an answer about bwrap, what leads outside stops the run also when an index is in the cache; without any, the cache is used', async () => {
  for (const out of [true, false]) {
    const d = `mute-${out}/repo`; put(`${d}/a.ts`); put(`${d}/tsconfig.json`, '{}'); commit(d); if (out) { put(`mute-${out}/outside/index.d.ts`); link(at(`mute-${out}/outside`), `${d}/node_modules/dep`); }
    good(await run(d, 'ts')); const r = await run(d, 'ts', {}, { mute: true }); assert.equal(r.status, out ? 1 : 0, r.out + r.err); if (out) assert.match(r.err, /no reference: cannot tell whether bwrap/); else assert.match(r.out, /cache hit/);
  }
  // also when the folder is named, and on PATH alone
  const d = 'mute-named/repo'; put(`${d}/a.py`, 'x = 1\n'); venvAt('mute-named/outside'); link(at('mute-named/outside'), `${d}/venv`); commit(d); const env = { GRAPH_ASSAY_INDEX_RO: at('mute-named/outside') }, first = at(d, 'venv/bin');
  good(await run(d, 'python', env, { first })); assert.match(good(await run(d, 'python', env, { first })).out, /cache hit/); const r = await run(d, 'python', env, { first, mute: true }); assert.equal(r.status, 1, r.out + r.err); assert.match(r.err, /no reference: cannot tell whether bwrap/);
});
check('a language that Docker builds does not ask about bwrap', async () => {
  const d = 'built/repo'; put(`${d}/Cargo.toml`); put(`${d}/pom.xml`); commit(d); const stub = put('built/bin/docker', `#!/bin/sh\necho x >> '${at('built/docker-ran')}'\nexit 1\n`, 0o755);
  for (const lang of ['rust', 'jvm'] as const) { const r = await run(d, lang, { GRAPH_ASSAY_INDEX_RO: 'rel' }, { first: path.dirname(stub), mute: true }); assert.equal(r.status, 3, r.out + r.err); assert.match(r.out, /FAILED/); assert.doesNotMatch(r.out + r.err, /cannot tell whether bwrap/); }
});
check('what the caller has set about the checkout, or about what is not opened, does not count', async () => {
  const env = { ORACLE_CHECKOUT: '/', ORACLE_NOT_OPENED: put('told/list.json', '["a"]') };
  for (const out of [true, false]) {
    const d = `told/repo-${out}`; put(`${d}/a.ts`); put(`${d}/tsconfig.json`, '{}'); commit(d); put('told/outside/index.d.ts'); if (out) link(at('told/outside'), `${d}/node_modules/dep`);
    const r = good(await run(d, 'ts', env)); assert.deepEqual(opened(r, at('told/outside')), []); assert.deepEqual(r.results.notOpened, out ? ['node_modules/dep'] : undefined);
  }
});
check('with ORACLE_REDACT the run and the results give a count alone', async () => {
  const d = 'secret/repo'; put(`${d}/a.ts`); put(`${d}/tsconfig.json`, '{}'); commit(d); put('secret/outside/index.d.ts'); for (const x of ['dep', 'dep2']) link(at('secret/outside'), `${d}/node_modules/${x}`);
  const r = good(await run(d, 'ts', { ORACLE_REDACT: '1' })); assert.equal(r.results.notOpened, 2); assert.match(r.err, /^t: 2 paths lead outside the checkout, to what was not opened to the indexer$/m); assert.doesNotMatch(r.err + r.out, /node_modules|outside\//);
});

try {
  const left = [...checks]; const failed: string[] = []; // each has folders of its own, and most of its time is the start of processes
  await Promise.all(Array.from({ length: 4 }, async () => { for (let c = left.shift(); c; c = left.shift()) try { await c[1](); n++; console.log(`ok    ${c[0]}`); } catch (e) { failed.push(c[0]); console.log(`FAIL  ${c[0]}\n${(e as Error).stack}`); } }));
  if (failed.length) process.exitCode = 1;
  console.log(`${n}/${checks.length} checks of the folders outside a checkout`);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
