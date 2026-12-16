#!/usr/bin/env node
// Hermetic check that the oracle's npm tools live in one tree per lock (#173): tools/setup-oracle-tools.sh installs
// docker/package-lock.json into $ORACLE_TOOLS/npm-<hash> (lib/npm-tree.ts), publishes it by a rename, and never
// writes into a tree that exists; oracle/run.sh, lib/manifest.ts and oracle/ts-ast.ts read that tree; the Docker
// image installs into the tree its checkout names. Each case copies the checkout (so a case can change its lock)
// and stubs npm: `npm ci` writes stand-ins for scip-typescript, scip-python and typescript, and records the lock it
// installed. Nothing reaches the network.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const real = path.resolve(here, '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-oracle-tools-')));
let n = 0; let failed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => {
  n++;
  try { await fn(); console.log(`ok    ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n${(e as Error).stack ?? e}`); }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const put = (p: string, t: string, mode = 0o644) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t, { mode }); return p; };
const pins = Object.fromEntries(fs.readFileSync(path.join(real, 'pins.env'), 'utf8').split('\n').filter((l) => /^[A-Z]/.test(l)).map((l) => l.split('=')));
const sha256 = (f: string) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// --- stand-ins
const bin = path.join(tmp, 'bin');
const indexerLog = path.join(tmp, 'indexer.log'); // each stand-in indexer run: the file that ran
const oracleLog = path.join(tmp, 'oracle.log'); // each `scip print` the oracle ran: the ORACLE_NPM_TREE it saw, and the index's maker
const npmLog = path.join(tmp, 'npm.log'); // each `npm ci`: the directory it installed into
// the index it writes names the indexer that made it, so a run that reads a cached index shows which tree built it
const INDEXER = `const fs=require('node:fs');const a=process.argv;fs.writeFileSync(a[a.indexOf('--output')+1],fs.realpathSync(__filename));
fs.appendFileSync(${JSON.stringify(indexerLog)},fs.realpathSync(__filename)+'\\n');\n`;
// npm ci: installs what ./package-lock.json pins; NPM_HANG (a file): writes part of the tree, says its pid there and
// waits to be killed; NPM_BARRIER (a directory): waits until two installs are under way
put(path.join(bin, 'npm'), `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
function main() {
  if (process.argv[2] !== 'ci') { console.error('stub npm: ci only'); process.exit(1); }
  const raw = fs.readFileSync('package-lock.json'); const lock = JSON.parse(raw);
  fs.appendFileSync(process.env.NPM_LOG, process.cwd() + '\\n');
  fs.rmSync('node_modules', { recursive: true, force: true });
  fs.mkdirSync('node_modules/.bin', { recursive: true }); fs.writeFileSync('node_modules/.partial', '');
  if (process.env.NPM_HANG) { fs.writeFileSync(process.env.NPM_HANG, String(process.pid)); setInterval(() => {}, 1000); return; }
  if (process.env.NPM_BARRIER) {
    const b = process.env.NPM_BARRIER; fs.writeFileSync(path.join(b, String(process.pid)), '');
    const until = Date.now() + 30000;
    while (fs.readdirSync(b).length < 2) { if (Date.now() > until) process.exit(3); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
  }
  for (const p of ['scip-typescript', 'scip-python']) {
    const d = 'node_modules/@sourcegraph/' + p; fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(d + '/package.json', JSON.stringify({ name: '@sourcegraph/' + p, version: lock.packages['node_modules/@sourcegraph/' + p].version }));
    fs.writeFileSync(d + '/main.js', ${JSON.stringify(INDEXER)});
    fs.symlinkSync('../@sourcegraph/' + p + '/main.js', 'node_modules/.bin/' + p);
  }
  fs.mkdirSync('node_modules/typescript');
  fs.writeFileSync('node_modules/typescript/package.json', '{"name":"typescript","version":"6.0.3","main":"index.js"}');
  fs.writeFileSync('node_modules/typescript/index.js', "module.exports={ScriptKind:{},ScriptTarget:{},createSourceFile(){throw new Error('stub typescript at '+__dirname)}};");
  fs.writeFileSync('node_modules/.lock-sha256', crypto.createHash('sha256').update(raw).digest('hex'));
  fs.rmSync('node_modules/.partial');
  // NPM_PUBLISH_FIRST=<dir>[:<scip-python version>]: the name appears while this install runs, empty or as an install
  if (process.env.NPM_PUBLISH_FIRST) {
    const [dir, py] = process.env.NPM_PUBLISH_FIRST.split(':');
    fs.mkdirSync(dir, { recursive: true });
    if (py) { const d = dir + '/node_modules/@sourcegraph/scip-python'; fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(d + '/package.json', JSON.stringify({ version: py })); }
  }
}
main();
`, 0o755);
const scip = put(path.join(tmp, 'scip'), `#!/bin/sh
if [ "$1" = --version ]; then echo "scip ${pins.SCIP_VERSION}"; exit 0; fi
printf '%s\\t%s\\n' "\${ORACLE_NPM_TREE:-}" "$(cat "$3")" >> ${JSON.stringify(oracleLog)}; echo '{"documents":[]}'
`, 0o755);
const build = put(path.join(tmp, 'codegraph.js'), 'process.exit(1);\n');
const src = path.join(tmp, 'src');
put(path.join(src, 'a.py'), 'def f(): pass\n');
for (const a of [['init', '-q'], ['add', 'a.py'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x']]) {
  assert.equal(spawnSync('git', ['-C', src, ...a]).status, 0, `git ${a.join(' ')}`);
}

// --- a checkout of its own (a worktree), and an oracle tools directory holding scip and scip-go already
let made = 0;
const checkout = (lockEdit?: (lock: any) => void) => {
  const dir = path.join(tmp, `qa${made++}`);
  for (const d of ['lib', 'oracle', 'tools', 'docker', 'schema']) {
    fs.cpSync(path.join(real, d), path.join(dir, d), { recursive: true, filter: (p) => !/(^|\/)(node_modules|\.git|\.review)$/.test(p) && p !== path.join(real, 'oracle/test') });
  }
  for (const f of ['pins.env', 'package.json']) fs.copyFileSync(path.join(real, f), path.join(dir, f));
  if (lockEdit) {
    const f = path.join(dir, 'docker/package-lock.json'); const lock = JSON.parse(fs.readFileSync(f, 'utf8'));
    lockEdit(lock); fs.writeFileSync(f, `${JSON.stringify(lock, null, 2)}\n`);
  }
  return dir;
};
// a lock change that moves no pin, as #172's glob override did
const moveGlob = (v: string) => (lock: any) => { lock.packages['node_modules/glob'].version = v; };
let toolsMade = 0;
const toolsDir = () => {
  const t = path.join(tmp, `tools${toolsMade++}`);
  put(path.join(t, 'scip-go'), `#!/bin/sh\necho "scip-go ${pins.SCIP_GO_VERSION}"\n`, 0o755);
  fs.copyFileSync(scip, path.join(t, 'scip')); fs.chmodSync(path.join(t, 'scip'), 0o755);
  return t;
};
const { ORACLE_NPM_TREE: _unset, ...outer } = process.env;
const env = (tools: string, more: Record<string, string> = {}) => ({ ...outer, PATH: `${bin}:${process.env.PATH}`, ORACLE_TOOLS: tools, SCIP_BIN: path.join(tools, 'scip'),
  NPM_LOG: npmLog, XDG_CONFIG_HOME: path.join(tmp, 'cfg'), NODE_NO_WARNINGS: '1', GRAPH_ASSAY_INDEX_ISOLATION: 'none', ...more });
const setup = (qa: string, tools: string, more: Record<string, string> = {}) => spawnSync('bash', [path.join(qa, 'tools/setup-oracle-tools.sh')], { encoding: 'utf8', env: env(tools, more) });
const setupOk = (qa: string, tools: string) => { const r = setup(qa, tools); assert.equal(r.status, 0, r.stdout + r.stderr); return r; };
const setupAsync = (qa: string, tools: string, more: Record<string, string>) => {
  const c = spawn('bash', [path.join(qa, 'tools/setup-oracle-tools.sh')], { env: env(tools, more) });
  let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
  // on exit, not close: an npm ci the setup left running would hold its output open
  return { child: c, done: new Promise<{ status: number | null; signal: string | null; out: string }>((r) => c.on('exit', (status, signal) => setImmediate(() => r({ status, signal, out })))) };
};
/** The tree the checkout's lock names (lib/npm-tree.ts --lock). */
const lockTree = (qa: string) => {
  const r = spawnSync(process.execPath, [path.join(qa, 'lib/npm-tree.ts'), '--lock'], { encoding: 'utf8', env: env('/nonexistent') });
  assert.equal(r.status, 0, `lib/npm-tree.ts --lock: ${r.stderr}`);
  return r.stdout.trim();
};
const trees = (tools: string) => fs.readdirSync(tools).filter((e) => e.startsWith('npm-')).sort();
/** What a setup left in the tools directory besides scip, scip-go, the trees and an old install's files. */
const leftovers = (tools: string) => fs.readdirSync(tools).filter((e) => !e.startsWith('npm-') && !['scip', 'scip-go', 'node_modules', 'package.json', 'package-lock.json'].includes(e));
const lines = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
let runs = 0;
/** oracle/run.sh on the Python repo: returns the ORACLE_NPM_TREE the oracle saw, the indexer that made the index it
 * scored (this run's or a cached one's), and the indexer that ran, if one did. */
const oracleRun = (qa: string, tools: string, cache: string) => {
  const before = lines(indexerLog).length;
  const r = spawnSync('bash', [path.join(qa, 'oracle/run.sh'), 't', src, 'python'], { encoding: 'utf8', env: env(tools, {
    CGQA_SUBJECT: '', CODEGRAPH_BUILD: build, ORACLE_WORK: path.join(tmp, `work${runs++}`), ORACLE_SCIP_CACHE: cache, ORACLE_REDACT: '' }) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const idx = lines(indexerLog);
  const [tree, madeBy] = (lines(oracleLog).at(-1) ?? '').split('\t');
  return { tree, madeBy, indexer: idx.length > before ? idx.at(-1) : null };
};
/** lib/manifest.ts tools(), what a reproduction's manifest records, from the checkout `qa`. */
const manifestTools = (qa: string, tools: string, more: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(path.join(qa, 'lib/manifest.ts')).href)}); console.log(JSON.stringify(m.tools()));`],
    { encoding: 'utf8', env: env(tools, more) });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
/** Where oracle/ts-ast.ts loads TypeScript from: the stand-in's error names its directory. */
const tsFrom = (qa: string, tools: string, more: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(path.join(qa, 'oracle/ts-ast.ts')).href)});
try { m.tsBindings(() => 'const x = 1;\\n')('a.ts', 1, 6); console.log('the repo\\'s own typescript'); } catch (e) { console.log(e.message); }`], { encoding: 'utf8', env: env(tools, more) });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const pinned = (t: Record<string, unknown>) => { assert.equal(t['scip-typescript'], pins.SCIP_TYPESCRIPT_VERSION); assert.equal(t['scip-python'], pins.SCIP_PYTHON_VERSION); };

try {
  await check('a lock change that moves no pin installs a new tree, and the next oracle run and the manifest use it', () => {
    const qa = checkout(); const tools = toolsDir(); const cache = path.join(tmp, 'scip-cache-lock-change');
    setupOk(qa, tools);
    const first = oracleRun(qa, tools, cache);
    const f = path.join(qa, 'docker/package-lock.json'); const lock = JSON.parse(fs.readFileSync(f, 'utf8')); moveGlob('99.0.0')(lock);
    fs.writeFileSync(f, `${JSON.stringify(lock, null, 2)}\n`);
    const installs = lines(npmLog).length;
    setupOk(qa, tools);
    assert.equal(lines(npmLog).length, installs + 1, 'the next setup installs');
    const after = oracleRun(qa, tools, cache); const m = manifestTools(qa, tools);
    assert.match(m.npmTree ?? '', /^npm-[0-9a-f]{16}$/, 'the manifest names a tree');
    const t2 = lockTree(qa); const t1 = lockTree(real); // the copy's lock was this checkout's
    assert.notEqual(t2, t1, 'the changed lock names another tree');
    assert.deepEqual(trees(tools), [t1, t2].sort(), 'a new tree, the old one left as it was');
    assert.equal(first.tree, t1, 'the first oracle run read the first tree');
    assert.ok(first.indexer?.startsWith(path.join(tools, t1, 'node_modules')), `its indexer ran from that tree: ${first.indexer}`);
    // the installed files changed, not only a name
    assert.equal(fs.readFileSync(path.join(tools, t2, 'node_modules/.lock-sha256'), 'utf8'), sha256(f), 'the new tree holds the changed lock\'s install');
    assert.notEqual(fs.readFileSync(path.join(tools, t1, 'node_modules/.lock-sha256'), 'utf8'), sha256(f));
    assert.equal(after.tree, t2, 'the next oracle run reads the new tree');
    // the same SCIP cache: the index the old tree made is not reused (the tree is in the cache key)
    assert.ok(after.indexer?.startsWith(path.join(tools, t2, 'node_modules')), `the next run's indexer ran from the new tree: ${after.indexer}`);
    assert.ok(after.madeBy.startsWith(path.join(tools, t2, 'node_modules')), `the index it scored was made by the new tree: ${after.madeBy}`);
    assert.equal(m.npmTree, t2, 'the manifest names the new tree'); pinned(m);
  });

  await check('two worktrees on different locks: setup and an oracle run twice each, no reinstall, each manifest names its own tree', () => {
    const tools = toolsDir(); const a = checkout(); const b = checkout(moveGlob('98.0.0'));
    const installs = lines(npmLog).length;
    const cache = path.join(tmp, 'scip-cache-worktrees'); // one SCIP cache, as on a host
    const seen: Record<string, ReturnType<typeof oracleRun>[]> = { [a]: [], [b]: [] };
    for (let round = 0; round < 2; round++) {
      for (const qa of [a, b]) { setupOk(qa, tools); seen[qa].push(oracleRun(qa, tools, cache)); }
    }
    const ma = manifestTools(a, tools); const mb = manifestTools(b, tools);
    assert.ok(ma.npmTree && mb.npmTree && ma.npmTree !== mb.npmTree, `each manifest names its own checkout's tree: ${ma.npmTree}, ${mb.npmTree}`);
    assert.equal(lines(npmLog).length, installs + 2, 'one install per lock, none after');
    const ta = lockTree(a); const tb = lockTree(b);
    assert.equal(ma.npmTree, ta); assert.equal(mb.npmTree, tb); pinned(ma); pinned(mb);
    for (const [qa, t] of [[a, ta], [b, tb]]) {
      const w = qa === a ? 'a' : 'b';
      assert.deepEqual(seen[qa].map((r) => r.tree), [t, t], `every run in ${w} reads ${w}'s tree`);
      // the first run indexes with its own tree (no reuse of the other worktree's index); the second reuses its own
      assert.ok(seen[qa][0].indexer?.startsWith(path.join(tools, t, 'node_modules')), `${w}'s first run indexed with ${w}'s tree: ${seen[qa][0].indexer}`);
      for (const r of seen[qa]) assert.ok(r.madeBy.startsWith(path.join(tools, t, 'node_modules')), `every run in ${w} scored an index ${w}'s tree made: ${r.madeBy}`);
    }
    assert.deepEqual(trees(tools), [ta, tb].sort());
  });

  await check('a setup killed (SIGTERM) during npm ci leaves no tree under a hash name and nothing else; the next setup installs a complete one', async () => {
    const qa = checkout(); const tools = toolsDir(); const hang = path.join(tmp, 'hang.pid');
    const s = setupAsync(qa, tools, { NPM_HANG: hang });
    for (let i = 0; i < 400 && !fs.existsSync(hang); i++) await sleep(50);
    assert.ok(fs.existsSync(hang), 'npm ci never started');
    const npmPid = Number(fs.readFileSync(hang, 'utf8'));
    s.child.kill('SIGTERM');
    const r = await s.done;
    assert.notEqual(r.status, 0, 'a killed setup does not succeed');
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) { try { process.kill(npmPid, 0); await sleep(50); } catch { alive = false; } }
    if (alive) process.kill(npmPid, 'SIGKILL');
    assert.ok(!alive, 'npm ci is stopped with the setup');
    assert.deepEqual(trees(tools), [], 'no tree under a hash name');
    assert.deepEqual(leftovers(tools), [], 'and no temporary directory');
    setupOk(qa, tools);
    const t = lockTree(qa);
    assert.deepEqual(trees(tools), [t]);
    assert.ok(!fs.existsSync(path.join(tools, t, 'node_modules/.partial')) && fs.existsSync(path.join(tools, t, 'node_modules/.lock-sha256')), 'the tree is complete');
  });

  await check('two setups on the same lock at once leave one complete tree, no nested copy and no temporary directory', async () => {
    const qa = checkout(); const tools = toolsDir(); const barrier = path.join(tmp, 'barrier'); fs.mkdirSync(barrier);
    const installs = lines(npmLog).length;
    const [r1, r2] = await Promise.all([setupAsync(qa, tools, { NPM_BARRIER: barrier }).done, setupAsync(qa, tools, { NPM_BARRIER: barrier }).done]);
    assert.equal(r1.status, 0, r1.out); assert.equal(r2.status, 0, r2.out);
    assert.equal(lines(npmLog).length, installs + 2, 'both installed at once');
    assert.equal([r1, r2].filter((r) => /was installed meanwhile; keeping it/.test(r.out)).length, 1, 'one found the other\'s tree published first');
    const t = lockTree(qa);
    assert.deepEqual(trees(tools), [t], 'one tree');
    assert.deepEqual(fs.readdirSync(path.join(tools, t)).sort(), ['node_modules', 'package-lock.json', 'package.json'], 'no copy nested inside it');
    assert.ok(!fs.existsSync(path.join(tools, t, 'node_modules/.partial')) && fs.existsSync(path.join(tools, t, 'node_modules/.lock-sha256')), 'the tree is complete');
    assert.deepEqual(leftovers(tools), [], 'the losing copy is removed');
  });

  await check('a lock whose versions disagree with pins.env is an error; a tree under the name is never reinstalled', () => {
    const tools = toolsDir();
    const off = checkout((lock) => { lock.packages['node_modules/@sourcegraph/scip-python'].version = '0.0.1'; });
    const r = setup(off, tools);
    assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stderr, /the lock and the pins disagree/);
    assert.deepEqual(trees(tools), [], 'nothing is published'); assert.deepEqual(leftovers(tools), []);
    // a tree under this checkout's name whose versions disagree (as if the pins moved without the lock): left alone
    const qa = checkout(); const t = lockTree(qa);
    const held = put(path.join(tools, t, 'node_modules/@sourcegraph/scip-python/package.json'), '{"version":"0.0.1"}');
    put(path.join(tools, t, 'node_modules/@sourcegraph/scip-typescript/package.json'), `{"version":"${pins.SCIP_TYPESCRIPT_VERSION}"}`);
    const installs = lines(npmLog).length;
    const r2 = setup(qa, tools);
    assert.equal(r2.status, 1, r2.stdout + r2.stderr); assert.match(r2.stderr, /the lock and the pins disagree/);
    assert.equal(lines(npmLog).length, installs, 'no install'); assert.equal(fs.readFileSync(held, 'utf8'), '{"version":"0.0.1"}', 'the tree is untouched');
  });

  await check('the Docker image installs into the tree its checkout names, and the run there finds it', () => {
    // The Dockerfile's steps up to its first `npm ci`, from the ENV that sets ORACLE_TOOLS, run under a stand-in root.
    const steps = fs.readFileSync(path.join(real, 'Dockerfile'), 'utf8').replace(/\\\n/g, ' ').split('\n').map((l) => l.trim());
    const envAt = steps.findIndex((l) => /^ENV .*ORACLE_TOOLS=/.test(l)); const runAt = steps.findIndex((l) => /^RUN .*npm ci/.test(l));
    assert.ok(envAt >= 0 && runAt > envAt, 'the Dockerfile sets ORACLE_TOOLS, then installs the npm tools');
    const root = path.join(tmp, 'image'); const at = (p: string) => p.replace(/(^|[\s='"])\/opt\//g, `$1${root}/opt/`);
    const imageTools = at(/ORACLE_TOOLS=(\S+)/.exec(steps[envAt])![1]);
    for (const l of steps.slice(envAt + 1, runAt + 1)) {
      const [op, ...args] = l.split(/\s+/);
      if (op === 'COPY') {
        const dst = at(args.pop()!); fs.mkdirSync(dst, { recursive: true });
        for (const s of args) {
          const dir = path.join(real, path.dirname(s)); const re = new RegExp(`^${path.basename(s).replace(/[.]/g, '\\.').replace(/\*/g, '.*')}$`);
          for (const e of fs.readdirSync(dir).filter((x) => re.test(x))) fs.copyFileSync(path.join(dir, e), path.join(dst, e));
        }
      } else if (op === 'RUN') {
        const r = spawnSync('bash', ['-c', at(l.slice(4))], { encoding: 'utf8', env: env(imageTools) });
        assert.equal(r.status, 0, `${l}\n${r.stdout}${r.stderr}`);
      } else if (op !== 'ARG' && op !== '#' && op !== '' && !op.startsWith('#')) assert.fail(`unexpected step: ${l}`);
    }
    assert.equal(trees(imageTools).length, 1, `the image installs into one npm-<hash> tree; ${imageTools} holds ${fs.readdirSync(imageTools).join(', ')}`);
    // the image's checkout is this one (COPY . .): its lock's tree is there, and every reader finds it
    const t = lockTree(real);
    assert.ok(fs.existsSync(path.join(imageTools, t, 'node_modules/.lock-sha256')), `no tree ${t} in the image's ${imageTools}: ${fs.readdirSync(imageTools).join(', ')}`);
    const m = manifestTools(real, imageTools); assert.equal(m.npmTree, t); pinned(m);
    assert.equal(tsFrom(real, imageTools), `stub typescript at ${path.join(imageTools, t, 'node_modules/typescript')}`);
  });

  await check('the tools directory mounted elsewhere (edgediff\'s /tools) still holds the tree; ts-ast loads TypeScript from it, not an old install', () => {
    const qa = checkout(); const host = toolsDir();
    setupOk(qa, host);
    // an old install left in place, unused
    put(path.join(host, 'node_modules/typescript/package.json'), '{"name":"typescript","main":"index.js"}');
    put(path.join(host, 'node_modules/typescript/index.js'), "throw new Error('the old install');\n");
    const mounted = path.join(tmp, 'mnt', 'tools'); fs.mkdirSync(path.dirname(mounted)); fs.renameSync(host, mounted);
    assert.match(tsFrom(qa, mounted), new RegExp(`^stub typescript at ${mounted}/npm-[0-9a-f]{16}/node_modules/typescript$`), 'ts-ast loads the tree\'s TypeScript');
    const t = lockTree(qa);
    const m = manifestTools(qa, mounted); assert.equal(m.npmTree, t); pinned(m);
    assert.ok(fs.realpathSync(path.join(mounted, t, 'node_modules/.bin/scip-typescript')).startsWith(`${mounted}/`), 'the tree\'s links are relative');
    assert.equal(tsFrom(qa, mounted), `stub typescript at ${path.join(mounted, t, 'node_modules/typescript')}`);
    const run = oracleRun(qa, mounted, path.join(tmp, 'scip-cache-mounted'));
    assert.equal(run.tree, t); assert.ok(run.indexer?.startsWith(path.join(mounted, t)), `the indexer runs from the mounted tree: ${run.indexer}`);
  });
  await check('a name that appears during npm ci is never renamed over: an install is checked against the pins, anything else is not an install', () => {
    const qa = checkout(); const t = lockTree(qa);
    // empty, as a stray directory would be: rename(2) would replace it
    const tools = toolsDir(); const r = setup(qa, tools, { NPM_PUBLISH_FIRST: path.join(tools, t) });
    assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stderr, /is not an install/);
    assert.deepEqual(fs.readdirSync(path.join(tools, t)), [], 'the directory is left as it was'); assert.deepEqual(leftovers(tools), []);
    // an install published meanwhile whose versions disagree: the pins error, not "keeping it"
    const tools2 = toolsDir(); const r2 = setup(qa, tools2, { NPM_PUBLISH_FIRST: `${path.join(tools2, t)}:0.0.1` });
    assert.equal(r2.status, 1, r2.stdout + r2.stderr); assert.match(r2.stderr, /the lock and the pins disagree/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tools2, t, 'node_modules/@sourcegraph/scip-python/package.json'), 'utf8')).version, '0.0.1', 'and is left as it was');
    assert.deepEqual(leftovers(tools2), []);
  });

  await check('outside a run, the manifest and ts-ast name the lock\'s tree; a missing tree is recorded as absent; a bad ORACLE_NPM_TREE is an error', () => {
    const qa = checkout(); const tools = toolsDir(); const t = lockTree(qa);
    assert.deepEqual(manifestTools(qa, tools).npmTree, null, 'no tree installed: recorded as absent, not by name');
    setupOk(qa, tools);
    const other = `npm-${'0'.repeat(16)}`; fs.mkdirSync(path.join(tools, other));
    const m = manifestTools(qa, tools, { ORACLE_NPM_TREE: other });
    assert.equal(m.npmTree, t, 'the manifest names the lock\'s tree, whatever the caller\'s ORACLE_NPM_TREE'); pinned(m);
    assert.match(tsFrom(qa, tools, { ORACLE_NPM_TREE: '../elsewhere' }), /ORACLE_NPM_TREE must be npm-<16 hex digits>/, 'ts-ast refuses a bad value rather than fall back');
  });

  await check('a relative ORACLE_TOOLS reaches the oracle run as the same directory', () => {
    const qa = checkout(); const tools = toolsDir(); setupOk(qa, tools); const t = lockTree(qa);
    const r = spawnSync('bash', [path.join(qa, 'oracle/run.sh'), 't', src, 'python'], { encoding: 'utf8', cwd: path.dirname(tools), env: env(path.basename(tools), {
      SCIP_BIN: path.join(tools, 'scip'), CGQA_SUBJECT: '', CODEGRAPH_BUILD: build, ORACLE_WORK: path.join(tmp, 'work-rel'), ORACLE_SCIP_CACHE: path.join(tmp, 'scip-cache-rel'), ORACLE_REDACT: '' }) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(lines(indexerLog).at(-1)?.startsWith(path.join(tools, t, 'node_modules')), `the indexer ran from the tree: ${lines(indexerLog).at(-1)}`);
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`${n - failed}/${n} oracle tools checks`);
if (failed) process.exit(1);
