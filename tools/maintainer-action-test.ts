#!/usr/bin/env node
// tools/maintainer-action.ts and action.yml (part of `graph-assay check`): the script run on two stub codegraph
// builds, one of which regresses a fixture, in a copy of this checkout that holds a small fixture set. It pins
// the summary text, the exit code for fail-on none and regressions, that a fix alone never fails, that a replay
// which dropped a fixture is refused, that no token reaches the build, and the action's own inputs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRegression } from './maintainer-action.ts';

const qa = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-action-test-'));
const write = (f: string, s: string) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };

try {
  // A checkout with the scripts the action runs and a four-fixture set (fixtures/tiny).
  const fake = path.join(tmp, 'ga');
  fs.cpSync(path.join(qa, 'lib'), path.join(fake, 'lib'), { recursive: true, filter: (f) => path.basename(f) !== 'test' });
  for (const f of ['tools/maintainer-action.ts', 'tools/fixture-watch.ts', 'tools/package.json', 'fixtures/replay.mts', 'package.json']) {
    fs.mkdirSync(path.dirname(path.join(fake, f)), { recursive: true }); fs.copyFileSync(path.join(qa, f), path.join(fake, f));
  }
  fs.cpSync(path.join(qa, 'schema'), path.join(fake, 'schema'), { recursive: true });
  const edge = { from: 'caller', kind: 'calls', to: 'a.ts:target' };
  const names = { reg: 7001, fix: 7002, same: 7003, ok: 7004 };
  for (const [name, issue] of Object.entries(names)) {
    write(path.join(fake, 'fixtures/tiny', name, 'expect.json'), JSON.stringify({ issue, wrong: [edge], right: [] }));
    write(path.join(fake, 'fixtures/tiny', name, 'a.ts'), 'export function target() {}\nexport function caller() { target(); }\n');
  }
  // A stub build: its "index" writes a store holding the wrong edge when the fixture is listed in broken.txt beside it.
  const stub = (dir: string, broken: string[]) => {
    const f = path.join(dir, 'build.js');
    write(path.join(dir, 'broken.txt'), broken.join('\n'));
    write(path.join(dir, 'package.json'), '{}');
    write(f, `const fs=require('node:fs'),path=require('node:path');const {DatabaseSync}=require('node:sqlite');
const broken=fs.readFileSync(path.join(__dirname,'broken.txt'),'utf8').split('\\n');
if(process.env.GITHUB_TOKEN||process.env.GH_TOKEN||process.env.ACTIONS_RUNTIME_TOKEN){console.error('token leaked');process.exit(9);}
fs.mkdirSync('.codegraph',{recursive:true});
const db=new DatabaseSync('.codegraph/codegraph.db');
db.exec("CREATE TABLE nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line); CREATE TABLE edges (kind, source, target, line, col, provenance, metadata); CREATE TABLE unresolved_refs (from_node_id, file_path, line, col, reference_name, reference_kind)");
db.exec("INSERT INTO nodes VALUES (1,'function','target','target','a.ts','typescript',1,1),(2,'function','caller','caller','a.ts','typescript',2,2)");
if(broken.includes(path.basename(process.cwd())))db.exec("INSERT INTO edges VALUES ('calls',2,1,2,30,NULL,NULL)");
db.close();`);
    return f;
  };
  const go = (base: string, head: string, failOn: string, extra: string[] = [], env: Record<string, string> = {}) => {
    const summary = path.join(tmp, `summary-${n}-${failOn}.md`);
    const r = spawnSync(process.execPath, [path.join(fake, 'tools/maintainer-action.ts'), '--build', head, '--base-build', base, '--fixture-set', 'tiny', '--fail-on', failOn, '--summary', summary, ...extra],
      { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', GRAPH_ASSAY_ISOLATION: 'none', ...env } });
    return { ...r, md: fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : '' };
  };
  const baseB = stub(path.join(tmp, 'base'), ['fix', 'same']);          // base: fix and same are broken
  const headB = stub(path.join(tmp, 'head'), ['reg', 'same']);           // head: reg regresses, fix is fixed
  const fixOnly = stub(path.join(tmp, 'headfix'), ['same']);             // head: only a fix

  check('a regression is written to the summary with every fixture and the totals', () => {
    const r = go(baseB, headB, 'none');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.md, /fixture set tiny \(4 fixtures\)/);
    assert.match(r.md, /- merge base: BROKEN 2, FIXED 2/);
    assert.match(r.md, /- this build: BROKEN 2, FIXED 2/);
    assert.match(r.md, /- changed: 2 \(1 regression\(s\), 1 fixed\)/);
    assert.match(r.md, /\| reg \| #7001 \| FIXED \| BROKEN \| REGRESSION: caller -calls-> a\.ts:target \|/);
    assert.match(r.md, /\| fix \| #7002 \| BROKEN \| FIXED \| fixed \|/);
    assert.match(r.md, /\| same \| #7003 \| BROKEN \| BROKEN \|  \|/);
    assert.match(r.md, /\| ok \| #7004 \| FIXED \| FIXED \|  \|/);
    assert.ok(r.md.indexOf('| reg |') < r.md.indexOf('| ok |') && r.md.indexOf('| fix |') < r.md.indexOf('| same |'), 'changed fixtures first');
    assert.match(r.md, /fail-on: none\n/);
  });
  check('fail-on regressions exits 1 on a fixture that went from FIXED to BROKEN, and names it', () => {
    const r = go(baseB, headB, 'regressions');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /regressions .*: reg/);
    assert.match(r.md, /fail-on: regressions \(failing: a fixture went from FIXED to broken\)/);
  });
  check('fail-on regressions passes when the build only fixes fixtures', () => {
    const r = go(baseB, fixOnly, 'regressions');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.md, /- changed: 1 \(0 regression\(s\), 1 fixed\)/);
    assert.match(r.md, /fail-on: regressions \(passing\)/);
  });
  check('a regression is exit 0 when fail-on is none', () => {
    assert.equal(go(baseB, headB, 'none').status, 0);
  });
  check('isRegression: FIXED to BROKEN, GUESSED or ERROR; not CHANGED, not an unstable change', () => {
    const row = (verdict: string) => ({ name: 'x', issue: null, verdict, detail: '' });
    const c = (kind: string, from: string, to: string) => ({ kind, name: 'x', issue: null, from: row(from), to: row(to) }) as any;
    assert.equal(isRegression(c('regression', 'FIXED', 'BROKEN')), true);
    assert.equal(isRegression(c('regression', 'FIXED', 'GUESSED')), true);
    assert.equal(isRegression(c('error', 'FIXED', 'ERROR')), true);
    assert.equal(isRegression(c('error', 'BROKEN', 'ERROR')), false);
    assert.equal(isRegression(c('changed', 'FIXED', 'CHANGED')), false);
    assert.equal(isRegression(c('unstable', 'FIXED', 'BROKEN')), false);
  });
  check('a replay that fails to index the PR build is not hidden: FIXED to ERROR fails fail-on regressions', () => {
    const bad = path.join(tmp, 'bad'); write(path.join(bad, 'build.js'), 'process.exit(3);'); write(path.join(bad, 'package.json'), '{}');
    const r = go(baseB, path.join(bad, 'build.js'), 'regressions');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.md, /\| ok \| #7004 \| FIXED \| ERROR \| ERROR/);
  });
  check('no token or runner variable reaches the build', () => {
    const r = go(baseB, headB, 'none', [], { GITHUB_TOKEN: 'x', GH_TOKEN: 'x', ACTIONS_RUNTIME_TOKEN: 'x' });
    assert.equal(r.status, 0, r.stderr + r.md); // a leaking build exits 9 and every fixture would be ERROR
    assert.match(r.md, /- this build: BROKEN 2, FIXED 2/);
  });
  check('bad inputs exit 2 with a message: same build twice, a missing build, an unknown set, a bad fail-on', () => {
    for (const [args, re] of [
      [['--build', baseB, '--base-build', baseB, '--fixture-set', 'tiny'], /same file/],
      [['--build', path.join(tmp, 'nope.js'), '--base-build', baseB, '--fixture-set', 'tiny'], /no such build/],
      [['--build', headB, '--base-build', baseB, '--fixture-set', 'nope'], /no fixture set nope/],
      [['--build', headB, '--base-build', baseB, '--fixture-set', '../tiny'], /bad --fixture-set/],
      [['--build', headB, '--base-build', baseB, '--fixture-set', 'tiny', '--fail-on', 'always'], /--fail-on must be/],
      [['--build', headB], /both needed/],
    ] as [string[], RegExp][]) {
      const r = spawnSync(process.execPath, [path.join(fake, 'tools/maintainer-action.ts'), ...args], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`); assert.match(r.stderr, re);
    }
  });
  check('the default fixture set of codegraph is the full oracle set, and there is no option to pick fixtures', () => {
    const src = fs.readFileSync(path.join(qa, 'tools/maintainer-action.ts'), 'utf8');
    assert.match(src, /codegraph: 'oracle-candidates'/);
    assert.doesNotMatch(src, /opt\(args, '--(fixture|only|skip|exclude)(?!-set)/);
  });
  check('action.yml: composite, pinned setup-node, no token input, every input reaches the script through env', () => {
    const y = fs.readFileSync(path.join(qa, 'action.yml'), 'utf8');
    assert.match(y, /using: composite/);
    assert.match(y, /uses: actions\/setup-node@[0-9a-f]{40} /);
    for (const i of ['build', 'base-build', 'subject', 'fixture-set', 'fail-on']) assert.match(y, new RegExp(`\\n  ${i}:\\n`), `input ${i}`);
    assert.doesNotMatch(y, /secrets\.|github\.token|GITHUB_TOKEN/, 'no token');
    assert.match(y, /default: none/);
    // No input is interpolated into the shell text: each goes through env (a ${{ }} in run: is injection).
    const run = /run: \|\n((?:        .*\n?)+)/.exec(y)?.[1] ?? '';
    assert.ok(run && !run.includes('${{'), 'run: holds no ${{ }}');
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`${n} checks passed`);
