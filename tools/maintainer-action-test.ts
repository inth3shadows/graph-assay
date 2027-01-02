#!/usr/bin/env node
// tools/maintainer-action.ts and action.yml (part of `graph-assay check`): the script run on two stub codegraph
// builds, one of which regresses a fixture, in a copy of this checkout that holds a small fixture set. It pins
// the summary text, the exit code for fail-on none and regressions, that a fix alone never fails, that a replay
// which dropped a fixture is refused, that no token reaches the build, and the action's own inputs. A second
// copy swaps fixtures/replay.mts for a stub that reads each fixture's verdicts, one per replay, from a plan
// beside the build: it pins which changes fail (#171 review: F1-F4, F11-F16) without indexing anything.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { failOnClasses, hasUrlCredentials, isDecoyHit, isRegression, summarize } from './maintainer-action.ts';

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
  // A fixture listed in errors.txt fails to index (exit 3).
  const stub = (dir: string, broken: string[], errors: string[] = []) => {
    const f = path.join(dir, 'build.js');
    write(path.join(dir, 'broken.txt'), broken.join('\n'));
    write(path.join(dir, 'errors.txt'), errors.join('\n'));
    write(path.join(dir, 'package.json'), '{}');
    write(f, `const fs=require('node:fs'),path=require('node:path');const {DatabaseSync}=require('node:sqlite');
const broken=fs.readFileSync(path.join(__dirname,'broken.txt'),'utf8').split('\\n');
if(fs.readFileSync(path.join(__dirname,'errors.txt'),'utf8').split('\\n').includes(path.basename(process.cwd())))process.exit(3);
if(process.env.GITHUB_TOKEN||process.env.GH_TOKEN||process.env.ACTIONS_RUNTIME_TOKEN){console.error('token leaked');process.exit(9);}
fs.mkdirSync('.codegraph',{recursive:true});
const db=new DatabaseSync('.codegraph/codegraph.db');
db.exec("CREATE TABLE nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line); CREATE TABLE edges (kind, source, target, line, col, provenance, metadata); CREATE TABLE unresolved_refs (from_node_id, file_path, line, col, reference_name, reference_kind)");
db.exec("INSERT INTO nodes VALUES (1,'function','target','target','a.ts','typescript',1,1),(2,'function','caller','caller','a.ts','typescript',2,2)");
if(broken.includes(path.basename(process.cwd())))db.exec("INSERT INTO edges VALUES ('calls',2,1,2,30,NULL,NULL)");
db.close();`);
    return f;
  };
  let runs = 0;
  const go = (base: string, head: string, failOn: string, extra: string[] = [], env: Record<string, string> = {}, root = fake, set = 'tiny') => {
    const summary = path.join(tmp, `summary-${runs++}-${failOn}.md`);
    const r = spawnSync(process.execPath, [path.join(root, 'tools/maintainer-action.ts'), '--build', head, '--base-build', base, '--fixture-set', set, '--fail-on', failOn, '--summary', summary, ...extra],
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
    assert.match(r.md, /- replayed the merge base \(first replay\): BROKEN 2, FIXED 2\n/);
    assert.match(r.md, /- replayed this build \(first replay\): BROKEN 2, FIXED 2\n/);
    assert.match(r.md, /- merge base \(table\): BROKEN 2, FIXED 2/);
    assert.match(r.md, /- this build \(table\): BROKEN 2, FIXED 2/);
    assert.match(r.md, /- changed: 2 \(1 regression\(s\), 1 fixed\)/);
    assert.match(r.md, /\| reg \| #7001 \| FIXED \| BROKEN \| REGRESSION: `caller -calls-> a\.ts:target` \|/);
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
    assert.match(r.md, /fail-on: regressions \(failing: a regression\)/);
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
  check('isRegression: FIXED to anything else unless the rerun on this build is FIXED; a scored fixture that errors twice', () => {
    const row = (verdict: string) => ({ name: 'x', issue: null, verdict, detail: '' });
    const c = (kind: string, from: string, to: string) => ({ kind, name: 'x', issue: null, from: row(from), to: row(to) }) as any;
    assert.equal(isRegression(c('regression', 'FIXED', 'BROKEN'), row('BROKEN')), true);
    assert.equal(isRegression(c('regression', 'FIXED', 'GUESSED'), row('GUESSED')), true);
    assert.equal(isRegression(c('error', 'FIXED', 'ERROR'), row('ERROR')), true);
    assert.equal(isRegression(c('error', 'FIXED', 'ERROR'), row('FIXED')), false, 'F4: an ERROR the rerun does not repeat');
    assert.equal(isRegression(c('error', 'BROKEN', 'ERROR'), row('ERROR')), true, 'F12: any scored fixture that errors twice');
    assert.equal(isRegression(c('error', 'BROKEN', 'ERROR'), row('BROKEN')), false);
    assert.equal(isRegression(c('changed', 'FIXED', 'CHANGED'), row('CHANGED')), true, 'F13: FIXED means every right edge is there');
    assert.equal(isRegression(c('unstable', 'FIXED', 'BROKEN'), row('ERROR')), true, 'F3: unstable, and the rerun is not FIXED');
    assert.equal(isRegression(c('unstable', 'FIXED', 'BROKEN'), row('FIXED')), false);
    assert.equal(isRegression(c('unstable', 'FIXED', 'BROKEN'), undefined), true, 'no rerun: counted');
    assert.equal(isRegression(c('changed', 'BROKEN', 'CHANGED'), row('CHANGED')), false);
    assert.equal(isRegression(c('fixed', 'BROKEN', 'FIXED'), row('FIXED')), false);
    assert.equal(isRegression({ kind: 'prev-error', name: 'x', issue: null, from: null, to: row('FIXED') }, row('FIXED')), false);
  });
  check('a replay that fails to index the PR build is not hidden: FIXED to ERROR fails fail-on regressions', () => {
    // Only `ok` fails to index (a build failing on every fixture is exit 2, below), and it fails again on the rerun.
    const bad = stub(path.join(tmp, 'bad'), ['fix', 'same'], ['ok']);
    const r = go(baseB, bad, 'regressions');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.md, /\| ok \| #7004 \| FIXED \| ERROR \| REGRESSION \(ERROR\)/);
  });
  check('no token or runner variable reaches the build', () => {
    const r = go(baseB, headB, 'none', [], { GITHUB_TOKEN: 'x', GH_TOKEN: 'x', ACTIONS_RUNTIME_TOKEN: 'x' });
    assert.equal(r.status, 0, r.stderr + r.md); // a leaking build exits 9 and every fixture would be ERROR
    assert.match(r.md, /- this build \(table\): BROKEN 2, FIXED 2/);
  });
  check('#216: a decoy hit is its own class: labelled, counted, and failing only under fail-on decoys', () => {
    // fixtures/decoys: a decoy (dec) and a plain fixture (reg), both FIXED on the base; the head links both.
    for (const [name, x] of [['dec', { issue: 7005, decoy: true, note: 'decoy: n' }], ['reg', { issue: 7006 }], ['ok', { issue: 7007 }]] as const) {
      write(path.join(fake, 'fixtures/decoys', name, 'expect.json'), JSON.stringify({ ...x, wrong: [edge], right: [] }));
      write(path.join(fake, 'fixtures/decoys', name, 'a.ts'), 'export function target() {}\nexport function caller() { target(); }\n');
    }
    const clean = stub(path.join(tmp, 'dbase'), []); const both = stub(path.join(tmp, 'dhead'), ['dec', 'reg']); const decOnly = stub(path.join(tmp, 'ddec'), ['dec']);
    const reg = go(clean, decOnly, 'regressions', [], {}, fake, 'decoys');
    assert.equal(reg.status, 0, reg.stderr);
    assert.match(reg.md, /- changed: 1 \(0 regression\(s\), 1 decoy hit\(s\), 0 fixed\)/);
    assert.match(reg.md, /\| dec \| #7005 \| FIXED \| BROKEN \| decoy hit: `caller -calls-> a\.ts:target` \|/);
    assert.match(reg.md, /fail-on: regressions \(passing\)/);
    const dec = go(clean, decOnly, 'decoys', [], {}, fake, 'decoys');
    assert.equal(dec.status, 1); assert.match(dec.stderr, /decoy hits .*: dec/); assert.doesNotMatch(dec.stderr, /regressions \(/);
    assert.match(dec.stderr, /reads BROKEN, GUESSED, or CHANGED by a relink, now/); // #231 R2-2: the log line says what a decoy hit is
    assert.match(dec.md, /\| dec \| #7005 \| FIXED \| BROKEN \| DECOY HIT: /); assert.match(dec.md, /fail-on: decoys \(failing: a decoy hit\)/);
    const all = go(clean, both, 'regressions,decoys', [], {}, fake, 'decoys');
    assert.equal(all.status, 1); assert.match(all.md, /fail-on: regressions,decoys \(failing: a regression and a decoy hit\)/);
    assert.match(all.md, /\| reg \| #7006 \| FIXED \| BROKEN \| REGRESSION: /);
    assert.equal(go(clean, both, 'none', [], {}, fake, 'decoys').status, 0);
    assert.deepEqual([...failOnClasses('regressions,decoys')], ['regressions', 'decoys']);
    for (const bad of ['none,decoys', 'decoys,decoys', 'regression', '']) assert.throws(() => failOnClasses(bad), /--fail-on must be none or a comma list/);
    const row = (verdict: string) => ({ name: 'd', issue: 1, verdict, detail: '', decoy: true });
    const c = { kind: 'decoy' as const, name: 'd', issue: 1, from: row('FIXED'), to: row('GUESSED') };
    assert.equal(isRegression(c, undefined), false); assert.equal(isDecoyHit(c, undefined), true);
    assert.equal(isDecoyHit(c, row('FIXED')), false); // a rerun here reading FIXED clears it, as for a regression
    // review F1: a decoy whose caller left the graph is a regression, as on main, not a decoy hit
    const lost = { ...c, kind: 'changed' as const, to: { ...row('CHANGED'), detail: 'caller not in graph: caller' } };
    assert.equal(isDecoyHit(lost, undefined), false); assert.equal(isRegression(lost, undefined), true);
    // review F4: spaces around the classes are allowed, as YAML users write them
    assert.deepEqual([...failOnClasses('regressions, decoys')], ['regressions', 'decoys']); assert.deepEqual([...failOnClasses(' none ')], []);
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
      const summary = path.join(tmp, `bad-input-${runs++}.md`);
      const r = spawnSync(process.execPath, [path.join(fake, 'tools/maintainer-action.ts'), ...args, '--summary', summary], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`); assert.match(r.stderr, re);
      // F14: an exit-2 path leaves its reason in the job summary too.
      assert.match(fs.readFileSync(summary, 'utf8'), new RegExp(`could not compare: .*${re.source}`), args.join(' '));
    }
  });
  check('the default fixture set of codegraph is the full oracle set, and there is no option to pick fixtures', () => {
    const src = fs.readFileSync(path.join(qa, 'tools/maintainer-action.ts'), 'utf8');
    assert.match(src, /codegraph: 'oracle-candidates'/);
    assert.doesNotMatch(src, /opt\(args, '--(fixture|only|skip|exclude)(?!-set)/);
  });
  check('action.yml: composite, no setup-node (the caller\'s Node), no token input, every input reaches the script through env', () => {
    const y = fs.readFileSync(path.join(qa, 'action.yml'), 'utf8');
    assert.match(y, /using: composite/);
    // F1/F5/F17: no step of its own changes the caller's Node or reads a token (setup-node did both).
    assert.doesNotMatch(y, /uses:/, 'no action of its own');
    assert.doesNotMatch(y, /node-version/);
    for (const i of ['build', 'base-build', 'subject', 'fixture-set', 'fail-on']) assert.match(y, new RegExp(`\\n  ${i}:\\n`), `input ${i}`);
    assert.doesNotMatch(y, /secrets\.|github\.token|GITHUB_TOKEN/, 'no token');
    assert.match(y, /default: none/);
    // No input is interpolated into the shell text: each goes through env (a ${{ }} in run: is injection).
    const run = /run: \|\n((?:        .*\n?)+)/.exec(y)?.[1] ?? '';
    assert.ok(run && !run.includes('${{'), 'run: holds no ${{ }}');
  });
  check('action.yml: the caller\'s Node must be in package.json engines, or exit 2 before the script runs (F1, F10)', () => {
    const y = fs.readFileSync(path.join(qa, 'action.yml'), 'utf8');
    const engines = JSON.parse(fs.readFileSync(path.join(qa, 'package.json'), 'utf8')).engines.node;
    assert.ok(y.includes(engines), `action.yml states the engines range ${engines} exactly`);
    const run = (/run: \|\n((?:        .*\n?)+)/.exec(y)?.[1] ?? '').replace(/^        /gm, '');
    const bin = path.join(tmp, 'fakenode'); write(path.join(bin, 'node'), '#!/bin/sh\nif [ "$1" = -p ]; then echo "$FAKE_V"; else echo ran "$@"; fi\n'); fs.chmodSync(path.join(bin, 'node'), 0o755);
    for (const [v, ok] of [['20.11.0', false], ['22.17.1', false], ['22.18.0', true], ['23.5.0', false], ['23.6.0', true], ['24.11.1', true], ['25.0.0', false]] as const) {
      const summary = path.join(tmp, `node-${v}.md`);
      const r = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', run], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, FAKE_V: v, GA_ACTION: fake, GA_BUILD: 'b', GA_BASE: 'a', GA_SUBJECT: 'codegraph', GA_SET: '', GA_FAIL_ON: 'none', GITHUB_STEP_SUMMARY: summary } });
      if (ok) { assert.equal(r.status, 0, `${v}: ${r.stderr}`); assert.match(r.stdout, /ran .* --summary /); }
      else {
        assert.equal(r.status, 2, `${v}: ${r.stdout}${r.stderr}`); assert.doesNotMatch(r.stdout, /ran/);
        assert.match(r.stderr, new RegExp(`needs Node .*; this is v${v.replace(/\./g, '\\.')}\\. Set it up`), 'the version once (R3)');
        assert.match(fs.readFileSync(summary, 'utf8'), /could not compare: .*needs Node/);
      }
    }
  });
  check('action.yml: with no GITHUB_STEP_SUMMARY the script gets no --summary and prints the summary (S6)', () => {
    const y = fs.readFileSync(path.join(qa, 'action.yml'), 'utf8');
    const run = (/run: \|\n((?:        .*\n?)+)/.exec(y)?.[1] ?? '').replace(/^        /gm, '');
    const bin = path.join(tmp, 'fakenode');
    const r = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', run], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, FAKE_V: '22.18.0', GA_ACTION: fake, GA_BUILD: 'b', GA_BASE: 'a', GA_SUBJECT: 'codegraph', GA_SET: '', GA_FAIL_ON: 'none' } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ran /); assert.doesNotMatch(r.stdout, /--summary/);
  });
  check('USAGE.md: the example passes base_ref through env, sets a job timeout and its own Node (F9, F14)', () => {
    const u = fs.readFileSync(path.join(qa, 'USAGE.md'), 'utf8');
    const ex = /```yaml\nname: graph-assay\n[\s\S]*?```/.exec(u)?.[0] ?? '';
    assert.ok(ex, 'the example workflow');
    for (const m of ex.matchAll(/run: \|\n((?:          .*\n)+)/g)) assert.ok(!m[1].includes('${{'), `run: holds no \${{ }}: ${m[1]}`);
    assert.match(ex, /BASE_REF: \$\{\{ github\.base_ref \}\}/);
    assert.match(ex, /timeout-minutes: \d+/);
    assert.match(ex, /actions\/setup-node@/);
  });

  check('#243: the summary says which isolation the replays ran under, once', () => {
    const none = go(baseB, headB, 'none'); // go() forces GRAPH_ASSAY_ISOLATION=none
    assert.equal(none.status, 0, none.stderr);
    assert.equal((none.md.match(/^- isolation: /gm) ?? []).length, 1, none.md);
    assert.match(none.md, /^- isolation: none, the fixtures were indexed with network access/m);
    assert.ok(none.md.indexOf('- isolation:') < none.md.indexOf('- replayed the merge base'), 'written once the first replay ends, so a later timeout leaves it');
  });

  check('a bad GRAPH_ASSAY_ISOLATION is no error of the fixtures: the summary says why nothing was compared (#243, #415)', () => {
    const r = go(baseB, headB, 'none', [], { GRAPH_ASSAY_ISOLATION: 'bogus' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.md, /\*\*graph-assay: could not compare: replay of .* failed \(exit 2\): .*GRAPH_ASSAY_ISOLATION must be one of/);
    assert.doesNotMatch(r.md, /^- isolation: |failed to index/m);
    const out = path.join(tmp, 'bogus.json');
    const p = spawnSync(process.execPath, [path.join(fake, 'fixtures/replay.mts'), '--root', path.join(fake, 'fixtures/tiny'), baseB, 'ok', '--json', out], { encoding: 'utf8', env: { ...process.env, GRAPH_ASSAY_ISOLATION: 'bogus' } });
    assert.equal(p.status, 2, p.stderr); assert.match(p.stderr, /GRAPH_ASSAY_ISOLATION must be one of/); assert(!fs.existsSync(out), 'no result');
  });

  // The stub replay: a copy of the checkout whose fixtures/replay.mts reads plan.json beside the build. A plan
  // maps a fixture to its verdicts, one letter per replay of that build (F FIXED, B BROKEN, G GUESSED, C CHANGED,
  // E ERROR; the last repeats; unlisted: F), or to { seq, detail }; `drop` leaves a fixture out, `exit` exits.
  const stubbed = path.join(tmp, 'ga-stub');
  fs.cpSync(fake, stubbed, { recursive: true });
  write(path.join(stubbed, 'fixtures/replay.mts'), `import * as fs from 'node:fs'; import * as path from 'node:path';
const a = process.argv.slice(2);
const take = (k) => { const i = a.indexOf(k); return i < 0 ? null : a.splice(i, 2)[1]; };
const out = take('--json'); take('--subject'); const root = take('--root');
const [build, ...only] = a;
const dir = path.dirname(build);
const plan = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
if (process.env.GRAPH_ASSAY_TEST_ENVOUT) fs.writeFileSync(process.env.GRAPH_ASSAY_TEST_ENVOUT, JSON.stringify(Object.keys(process.env)));
if (plan.exit) { console.error(plan.stderr ?? 'stub replay failed'); process.exit(plan.exit); }
const dropForOut = new Set((plan.dropOn && plan.dropOn[path.basename(out)]) || []);
const names = (only.length ? only : fs.readdirSync(root).filter((n) => fs.existsSync(path.join(root, n, 'expect.json')))).sort().filter((n) => n !== plan.drop && !dropForOut.has(n));
const countFile = path.join(dir, 'count.json');
const count = fs.existsSync(countFile) ? JSON.parse(fs.readFileSync(countFile, 'utf8')) : {};
const V = { F: 'FIXED', B: 'BROKEN', G: 'GUESSED', C: 'CHANGED', E: 'ERROR' };
const results = names.map((name) => {
  const p = plan[name] ?? 'F'; const seq = typeof p === 'string' ? p : p.seq;
  const i = count[name] = (count[name] ?? -1) + 1;
  const verdict = V[seq[Math.min(i, seq.length - 1)]];
  const detail = typeof p === 'object' && p.detail ? p.detail : verdict === 'BROKEN' ? 'caller -calls-> a.ts:target' : verdict === 'ERROR' ? 'index failed' : '';
  return { name, verdict, detail };
});
fs.writeFileSync(countFile, JSON.stringify(count));
fs.writeFileSync(out, JSON.stringify({ results, isolation: plan.isolation }));
console.log('stub replay');
process.exit(results.some((r) => r.verdict === 'ERROR') ? 1 : 0);
`);
  let plans = 0;
  const planned = (plan: Record<string, unknown>) => { const d = path.join(tmp, `plan-${plans++}`); write(path.join(d, 'plan.json'), JSON.stringify(plan)); write(path.join(d, 'build.js'), ''); return path.join(d, 'build.js'); };
  const sgo = (base: Record<string, unknown>, head: Record<string, unknown>, failOn: string, env: Record<string, string> = {}) => {
    const bp = planned(base), hp = planned(head);
    const r = go(bp, hp, failOn, [], env, stubbed);
    const counts = (p: string): Record<string, number> => { const f = path.join(path.dirname(p), 'count.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {}; };
    return { ...r, baseCounts: counts(bp), headCounts: counts(hp) };
  };
  const ALL_E = { reg: 'E', fix: 'E', same: 'E', ok: 'E' };
  const ALL_EF = { reg: 'EF', fix: 'EF', same: 'EF', ok: 'EF' };

  check('#243: an isolation that differs between replays, or that a replay did not name, is shown as such', () => {
    const r = sgo({ isolation: 'docker' }, { isolation: 'none' }, 'none');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.md, /^- isolation: docker, no network$[\s\S]*^- isolation: none, /m);
    const same = sgo({ isolation: 'unshare' }, { isolation: 'unshare' }, 'none');
    assert.deepEqual(same.md.match(/^- isolation: .*$/gm), ['- isolation: unshare, no network']);
    const odd = sgo({ isolation: '<b>x</b>' }, { isolation: 'toString' }, 'none');
    assert.deepEqual(odd.md.match(/^- isolation: .*$/gm), ['- isolation: not recorded']);
  });

  check('F11/F2: a merge base that errors on every fixture twice is exit 2 (could not compare), reason printed once', () => {
    for (const failOn of ['none', 'regressions']) {
      const r = sgo(ALL_E, {}, failOn);
      assert.equal(r.status, 2, failOn + r.stderr + r.md);
      assert.match(r.md, new RegExp(`- fail-on: ${failOn} \\(not compared\\)\\n`));
      assert.equal((r.md.match(/could not compare/g) ?? []).length, 1, 'phrase once in summary (#174)');
      assert.equal((r.md.match(/the merge base failed to index every fixture/g) ?? []).length, 1, 'reason once in summary (#174)');
      assert.match(r.stderr, /could not compare/);
      assert.deepEqual(r.baseCounts, { fix: 1, ok: 1, reg: 1, same: 1 });
    }
  });
  check('F11/F1: this build erroring on every fixture twice is exit 2, reason printed once, table still written', () => {
    for (const failOn of ['none', 'regressions']) {
      const r = sgo({ reg: 'B' }, ALL_E, failOn);
      assert.equal(r.status, 2, failOn + r.stderr + r.md);
      assert.match(r.md, new RegExp(`- fail-on: ${failOn} \\(not compared\\)\\n`));
      assert.equal((r.md.match(/could not compare/g) ?? []).length, 1, 'phrase once in summary (#174)');
      assert.equal((r.md.match(/this build failed to index every fixture/g) ?? []).length, 1, 'reason once in summary (#174)');
      assert.match(r.md, /\| reg \| #7001 \| BROKEN \| ERROR \|/, 'the table is still written');
      assert.deepEqual(r.headCounts, { fix: 1, ok: 1, reg: 1, same: 1 });
    }
  });
  check('#174: all-ERROR first pass recovers after error reruns (merge base, both builds, this build, partial, mixed)', () => {
    // Merge base times out once on every fixture, then recovers on rerun: regression on reg is caught.
    const baseRec = sgo(ALL_EF, { reg: 'B' }, 'regressions');
    assert.equal(baseRec.status, 1, baseRec.stderr + baseRec.md);
    assert.doesNotMatch(baseRec.md, /could not compare/);
    assert.match(baseRec.md, /- replayed the merge base \(first replay\): ERROR 4\n/);
    assert.match(baseRec.md, /- merge base \(table\): FIXED 4\n/);
    assert.match(baseRec.md, /\| reg \| #7001 \| FIXED \| BROKEN \| REGRESSION/);
    assert.deepEqual(baseRec.baseCounts, { fix: 1, ok: 1, reg: 2, same: 1 }); // 0-indexed: 2 runs for unchanged, 3 for confirmed reg
    // Both builds time out once on every fixture, then recover on rerun.
    const bothRec = sgo(ALL_EF, ALL_EF, 'regressions');
    assert.equal(bothRec.status, 0, bothRec.stderr + bothRec.md);
    assert.doesNotMatch(bothRec.md, /could not compare/);
    assert.deepEqual(bothRec.baseCounts, { fix: 1, ok: 1, reg: 1, same: 1 });
    assert.deepEqual(bothRec.headCounts, { fix: 1, ok: 1, reg: 1, same: 1 });
    // Both builds error on pass 1; base recovers while head stays ERROR: exits 2 without a 3rd head replay or REGRESSION rows.
    const bothHeadDead = sgo(ALL_EF, ALL_E, 'regressions');
    assert.equal(bothHeadDead.status, 2, bothHeadDead.stderr + bothHeadDead.md);
    assert.doesNotMatch(bothHeadDead.md, /REGRESSION/);
    assert.equal((bothHeadDead.md.match(/this build failed to index every fixture/g) ?? []).length, 1);
    assert.deepEqual(bothHeadDead.headCounts, { fix: 1, ok: 1, reg: 1, same: 1 }); // 2 runs, not 3
    // This build times out once on every fixture, then all recover to FIXED: exit 0 with F4 table notes.
    const headRec = sgo({}, ALL_EF, 'regressions');
    assert.equal(headRec.status, 0, headRec.stderr + headRec.md);
    assert.doesNotMatch(headRec.md, /could not compare/);
    assert.match(headRec.md, /\| ok \| #7004 \| FIXED \| ERROR \| ERROR; rerun on this build: FIXED: `index failed` \|/);
    assert.deepEqual(headRec.headCounts, { fix: 1, ok: 1, reg: 1, same: 1 });
    // This build partially recovers (3 FIXED, 1 repeated ERROR): compared, F12 fails on the repeated ERROR.
    const headPartial = sgo({}, { reg: 'EF', fix: 'EF', same: 'EF', ok: 'EE' }, 'regressions');
    assert.equal(headPartial.status, 1, headPartial.stderr + headPartial.md);
    assert.doesNotMatch(headPartial.md, /could not compare/);
    assert.match(headPartial.md, /\| ok \| #7004 \| FIXED \| ERROR \| REGRESSION \(ERROR\): `index failed` \|/);
    // This build recovers to BROKEN on a baseline FIXED fixture: compared, regression caught.
    const headBroken = sgo({}, { reg: 'EB', fix: 'EF', same: 'EF', ok: 'EF' }, 'regressions');
    assert.equal(headBroken.status, 1, headBroken.stderr + headBroken.md);
    assert.doesNotMatch(headBroken.md, /could not compare/);
    assert.match(headBroken.md, /\| reg \| #7001 \| FIXED \| ERROR \| REGRESSION \(ERROR; rerun on this build: BROKEN\): `index failed` \|/);
    // Mixed: one fixture errors twice on both builds while the rest recover on this build -> compared, exit 0.
    const mixedOk = sgo({ same: 'E' }, { reg: 'EF', fix: 'EF', same: 'E', ok: 'EF' }, 'regressions');
    assert.equal(mixedOk.status, 0, mixedOk.stderr + mixedOk.md);
    assert.doesNotMatch(mixedOk.md, /could not compare/);
    assert.match(mixedOk.md, /\| same \| #7003 \| ERROR \| ERROR \| errors on both builds \(not compared\) \|/);
    // Mixed: one fixture errors twice on both builds and the rest error twice on this build -> exit 2.
    const mixedDead = sgo({ same: 'E' }, ALL_E, 'regressions');
    assert.equal(mixedDead.status, 2, mixedDead.stderr + mixedDead.md);
    assert.equal((mixedDead.md.match(/this build failed to index every fixture/g) ?? []).length, 1);
  });
  check('R2: a fixture that errors on both builds is rerun on both; erroring again, it is listed and not failed on', () => {
    for (const failOn of ['none', 'regressions']) {
      const r = sgo({ same: 'E' }, { same: 'E', fix: 'B' }, failOn);
      assert.equal(r.status, failOn === 'none' ? 0 : 1, failOn + r.stderr + r.md); // fix: FIXED to BROKEN
      assert.match(r.md, /- reran 1 fixture\(s\) erroring on both builds on both\n/);
      assert.match(r.md, /- erroring on both builds, rerun on both and erroring again \(not compared\): 1 \(same\)/);
      assert.match(r.md, /\| same \| #7003 \| ERROR \| ERROR \| errors on both builds \(not compared\) \|/);
      assert.doesNotMatch(r.md, /could not compare/);
    }
    assert.equal(sgo({ same: 'E' }, { same: 'E' }, 'regressions').status, 0, 'only both-error: passing');
  });
  check('R2: a both-error fixture whose rerun scores on the merge base is compared on the rerun without a 3rd head replay', () => {
    const r = sgo({ same: 'EF' }, { same: 'EEF' }, 'regressions');
    assert.equal(r.status, 1, r.stderr + r.md);
    assert.match(r.md, /\| same \| #7003 \| FIXED \| ERROR \| REGRESSION \(ERROR\)/);
    assert.equal(r.headCounts.same, 1, '2 runs on head, not a 3rd chance (#174)');
    const s = sgo({ same: 'EF' }, { same: 'EF' }, 'regressions');
    assert.equal(s.status, 0, s.stderr + s.md);
    assert.match(s.md, /\| same \| #7003 \| FIXED \| FIXED \|  \|/);
  });
  check('R4: a fixture set with no fixture is exit 2, not a pass over nothing', () => {
    fs.mkdirSync(path.join(stubbed, 'fixtures/empty/notafixture'), { recursive: true });
    const summary = path.join(tmp, 'empty.md');
    const r = spawnSync(process.execPath, [path.join(stubbed, 'tools/maintainer-action.ts'), '--build', planned({}), '--base-build', planned({}), '--fixture-set', 'empty', '--fail-on', 'regressions', '--summary', summary],
      { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', GRAPH_ASSAY_ISOLATION: 'none' } });
    assert.equal(r.status, 2, r.stderr);
    assert.match(fs.readFileSync(summary, 'utf8'), /could not compare: fixture set empty holds no fixture/);
  });
  check('R1: run through a symlinked action path, the script still runs (no silent exit 0)', () => {
    const link = path.join(tmp, 'ga-link'); fs.symlinkSync(stubbed, link);
    const r = go(planned({}), planned({ ok: 'C' }), 'regressions', [], {}, link);
    assert.equal(r.status, 1, r.stderr + r.md);
    assert.match(r.md, /REGRESSION \(changed\)/);
  });
  check('S1: a fixture erroring only on the merge base is rerun there: a FIXED rerun makes BROKEN here a regression', () => {
    const r = sgo({ ok: 'EF' }, { ok: 'B' }, 'regressions');
    assert.equal(r.status, 1, r.stderr + r.md);
    assert.match(r.md, /- replayed the merge base \(first replay\): ERROR 1, FIXED 3\n/);
    assert.match(r.md, /- reran 1 fixture\(s\) erroring only on the merge base there\n/);
    assert.match(r.md, /- merge base \(table\): FIXED 4\n/);
    assert.match(r.md, /\| ok \| #7004 \| FIXED \| BROKEN \| REGRESSION/);
    const s = sgo({ ok: 'E' }, { ok: 'B' }, 'regressions');
    assert.equal(s.status, 0, 'erroring on the merge base twice: nothing to compare against');
    assert.match(s.md, /\| ok \| #7004 \| ERROR \| BROKEN \| errored on the merge base/, 'not "indexes again" (T3)');
  });
  check('S2: a failed replay\'s output reaches the summary as inline code only', () => {
    const r = sgo({}, { exit: 2, stderr: 'x\n![x](https://e.example/p.png) [c](https://e.example) <img src=x>' }, 'none');
    assert.equal(r.status, 2, r.stderr + r.md);
    assert.match(r.md, /failed \(exit 2\): `x \| !\[x\]\(https:\/\/e\.example\/p\.png\) \[c\]\(https:\/\/e\.example\) <img src=x>`\*\*/);
  });
  check('S4: when nothing could be compared, no row is called a regression', () => {
    const r = sgo({}, ALL_E, 'regressions');
    assert.equal(r.status, 2, r.stderr + r.md);
    assert.doesNotMatch(r.md, /REGRESSION/);
    assert.match(r.md, /- changed: 4 \(0 regression\(s\), 0 fixed\)/);
  });
  check('S7: importing the module with an argv[1] that is no file does not throw', () => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(path.join(fake, 'tools/maintainer-action.ts'))}); console.log('imported')`, 'no-such-file'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /imported/);
  });
  check('S10: a both-error fixture that indexes again only on this build errored on the merge base; recovering differently, compared', () => {
    for (const failOn of ['none', 'regressions']) {
      const r = sgo({ same: 'E' }, { same: 'EB' }, failOn);
      assert.equal(r.status, 0, failOn + r.stderr + r.md);
      assert.match(r.md, /\| same \| #7003 \| ERROR \| BROKEN \| errored on the merge base/);
    }
    const r = sgo({ same: 'EB' }, { same: 'EF' }, 'regressions');
    assert.equal(r.status, 0, r.stderr + r.md);
    assert.match(r.md, /\| same \| #7003 \| BROKEN \| FIXED \| fixed/);
  });
  check('F12: under fail-on regressions a fixture the merge base scored BROKEN that errors (twice) on this build fails', () => {
    const r = sgo({ reg: 'B' }, { reg: 'E' }, 'regressions');
    assert.equal(r.status, 1, r.stderr + r.md);
    assert.match(r.md, /\| reg \| #7001 \| BROKEN \| ERROR \| REGRESSION \(ERROR\): `index failed` \|/);
    assert.equal(sgo({ reg: 'B' }, { reg: 'E' }, 'none').status, 0);
  });
  check('F4: an ERROR on this build that the rerun does not repeat is listed, not failed on', () => {
    const r = sgo({}, { ok: 'EF' }, 'regressions');
    assert.equal(r.status, 0, r.stderr + r.md);
    assert.match(r.md, /\| ok \| #7004 \| FIXED \| ERROR \| ERROR; rerun on this build: FIXED: `index failed` \|/);
    assert.match(r.md, /- changed: 1 \(0 regression\(s\), 0 fixed\)/);
    assert.equal(sgo({}, { ok: 'EE' }, 'regressions').status, 1);
  });
  check('F3: FIXED to BROKEN whose rerun on this build errors is a regression; one whose rerun is FIXED is not', () => {
    const r = sgo({}, { ok: 'BE' }, 'regressions');
    assert.equal(r.status, 1, r.stderr + r.md);
    assert.match(r.md, /\| ok \| #7004 \| FIXED \| BROKEN \| REGRESSION \(unstable \(reruns disagree\); rerun on this build: ERROR\)/);
    const s = sgo({}, { ok: 'BF' }, 'regressions');
    assert.equal(s.status, 0, s.stderr + s.md);
    assert.match(s.md, /\| ok \| #7004 \| FIXED \| BROKEN \| unstable \(reruns disagree\); rerun on this build: FIXED/);
  });
  check('F13: FIXED to CHANGED (a right edge lost) is a regression', () => {
    const r = sgo({}, { ok: 'C' }, 'regressions');
    assert.equal(r.status, 1, r.stderr + r.md);
    assert.match(r.md, /\| ok \| #7004 \| FIXED \| CHANGED \| REGRESSION \(changed\)/);
  });
  check('F14: a replay that fails part way leaves what it got in the summary, then the reason', () => {
    const r = sgo({ reg: 'B' }, { exit: 2 }, 'regressions');
    assert.equal(r.status, 2, r.stderr + r.md);
    assert.match(r.md, /### graph-assay: codegraph, fixture set tiny \(4 fixtures\)/);
    assert.match(r.md, /- replayed the merge base \(first replay\): BROKEN 1, FIXED 3\n/);
    assert.match(r.md, /could not compare: replay of .* failed \(exit 2\)/);
  });
  check('F16: a replay (initial or rerun) that dropped a fixture is refused (exit 2) and says which', () => {
    const r = sgo({}, { drop: 'same' }, 'none');
    assert.equal(r.status, 2, r.stderr + r.md);
    assert.match(r.stderr, /the replay of this build did not score the whole set \(missing: same\)/);
    assert.equal(sgo({ drop: 'ok' }, {}, 'none').status, 2);
    // Rerun completeness: eprev, enext, cprev, cnext (picked, errored, and all-ERROR head) all refuse dropped fixtures.
    for (const [label, base, head, want] of [
      ['eprev', { ok: 'EF', dropOn: { 'eprev.json': ['ok'] } }, { ok: 'B' }, /merge base \(error rerun\).*missing: ok/],
      ['enext', { same: 'EF' }, { same: 'EF', dropOn: { 'enext.json': ['same'] } }, /this build \(error rerun\).*missing: same/],
      ['cprev', { fix: 'B', dropOn: { 'cprev.json': ['fix'] } }, { fix: 'F' }, /merge base \(confirmation rerun\).*missing: fix/],
      ['cnext-picked', { fix: 'B' }, { fix: 'F', dropOn: { 'cnext.json': ['fix'] } }, /this build \(confirmation rerun\).*missing: fix/],
      ['cnext-errored', {}, { ok: 'EF', dropOn: { 'cnext.json': ['ok'] } }, /this build \(confirmation rerun\).*missing: ok/],
      ['cnext-all-error', {}, { ...ALL_EF, dropOn: { 'cnext.json': ['reg', 'fix', 'same', 'ok'] } }, /this build \(confirmation rerun\).*missing: fix, ok, reg, same/],
    ] as [string, Record<string, unknown>, Record<string, unknown>, RegExp][]) {
      const rr = sgo(base, head, 'regressions');
      assert.equal(rr.status, 2, `${label}: ${rr.stderr}${rr.md}`);
      assert.match(rr.stderr, want, label);
    }
  });
  check('F7/F15/#174: URL credential filter drops non-ssh userinfo (incl. WHATWG variants) and ssh passwords in linear time, keeps ssh user and path/query @', () => {
    for (const bad of [
      'https://TOKEN@host', 'HTTPS://TOKEN@host/path', 'tcp://user:pass@docker.example:2376',
      "https://user:pa'ss@host", 'https://user:pa"ss@host', 'https://tok\nen@host', 'https://tok\ten@host',
      'https://tok\ren@host', 'ht\ntps://TOKEN@host', 'file://u@h/x.mjs',
      'https:/TOKEN@host', 'https:///TOKEN@host', 'https:\\\\TOKEN@host', 'https:/\\TOKEN@host', 'https:TOKEN@host',
      'ws:///user:pass@host', 'tcp://DOMAIN\\user:pass@host:2376', 'ssh://user:pa\\ss@host',
      '--flag=tcp://DOMAIN\\user:pass@host', '--flag=ssh://user:pa\\ss@host',
      'https://user\x0b:pass@host', 'https://user\x0c:pass@host', 'https://user\u00a0:pass@host',
      'https://user name:pass@host', 'ssh://user:pa ss@host',
      'ssh://ci:pass@build-host', 'ssh://:pass@build-host', 'ssh://a@b:pass@build-host',
      'ssh://ci@build-host https://TOKEN@other',
      '--foo\nhttps://TOKEN@host', '--foo\thttps://TOKEN@host', '--flag=4096\thttps://TOKEN@evil',
      '--flag=1\ntcp://user:pass@host', '--flag=1\nssh://user:pass@host', '1\nhttps://TOKEN@host',
      'foo\nhttps:/TOKEN@evil', 'foo\nhttps:\\\\TOKEN@evil', 'foo\nhttps:TOKEN@evil',
      '-https://TOKEN@host', '--https://TOKEN@host', '-xhttp://user:pass@proxy', '-uhttps://TOKEN@host',
      '-ssh://user:pass@host', '-tcp://user:pass@host', '.https://TOKEN@host', '0https://TOKEN@host',
      'ssh://ci@host:2222,https://TOKEN@other', 'https://example.com/redirect?url=https://TOKEN@evil',
      'https://tok\nen@host/p\nhttps://other', 'https://user name:pass@host/p\nhttps://other', 'ssh://ci:pa\nss@host\nssh://ci@host',
    ]) assert.equal(hasUrlCredentials(bad), true, `should drop: ${JSON.stringify(bad)}`);
    for (const ok of [
      'ssh://ci@build-host', 'SSH://ci@build-host:2222', 'ssh://ci@host/path/with:colon/@foo',
      'https://example.com/@scope/pkg', 'https://host\\@scope/pkg', 'https://example.com?email=a@b.com',
      'https://example.com#a@b', '--import=https://example.com/a.mjs --other=foo@bar',
      'file:///path/with\\@foo', 'file:///home@work/a.mjs', '--import=file:///node@22/a.mjs', 'file://\\a@b/c',
      'file://host\\@scope', 'file:u@h/x', 'file:/u@h/x',
      'ssh://ci@build-host https://host\\@scope/pkg', 'foo\nssh://ci@host', 'foo\nhttps://host\\@scope/pkg',
      'ssh://ci@host:2222,ssh://ci@host2', 'aws:user@domain',
      '/home/inth3shadows:/node@22/bin', '/usr/local/bin:/opt/aws:/node@22/bin', '/usr/local/bin:/opt/http:/node@22/bin',
    ]) assert.equal(hasUrlCredentials(ok), false, `should keep: ${JSON.stringify(ok)}`);
    const t0 = performance.now();
    assert.equal(hasUrlCredentials('a'.repeat(50000)), false);
    assert.equal(hasUrlCredentials('a'.repeat(50000) + '@'), false);
    assert.equal(hasUrlCredentials('\t'.repeat(50000) + '@'), false);
    assert.equal(hasUrlCredentials('\n'.repeat(50000) + 'a@b'), false);
    assert.equal(hasUrlCredentials('--flag=https://' + 'a'.repeat(50000) + ' x@y'), false);
    assert.equal(hasUrlCredentials('https://' + 'a'.repeat(50000) + '/p x@y'), false);
    assert.equal(hasUrlCredentials('http:' + '/'.repeat(50000) + 'a@b'), true);
    assert.equal(hasUrlCredentials('ws:'.repeat(16000) + '/@'), false);
    assert.equal(hasUrlCredentials('http:'.repeat(15000) + ' @'), false);
    assert.ok(performance.now() - t0 < 500, 'linear time on 50k inputs (no quadratic backtracking)');
  });
  check('F7/F15: the replay process gets an allow-listed environment: no token, key or URL with credentials', () => {
    const envOut = path.join(tmp, 'replay-env.json');
    const leak = { DOCKER_PASS: 'x', DOCKER_PW: 'x', DOCKER_REGISTRY_PASS: 'x', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'x', ACTIONS_ID_TOKEN_REQUEST_URL: 'x', SSH_PRIVATE_KEY: 'x', DATABASE_URL: 'x', GITHUB_TOKEN: 'x', NPM_AUTH: 'x', MY_PAT: 'x', AWS_SECRET_ACCESS_KEY: 'x', CODEGRAPH_API_TOKEN: 'x' };
    const r = sgo({}, {}, 'none', { ...leak, DOCKER_HOST: 'tcp://user:pass@docker.example:2376', DOCKER_CONTEXT: 'ssh://ci@build-host', DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: '/certs', GRAPH_ASSAY_PROXY: 'https://TOKEN@proxy.example', CODEGRAPH_TEST_URL: 'file://u@h/x.mjs', CODEGRAPH_SCOPED_URL: 'https://example.com/@scope/pkg', GRAPH_ASSAY_TEST_ENVOUT: envOut, CODEGRAPH_KERNEL: '0', LC_ALL: 'C' });
    assert.match(r.stderr, /not passed to the replay \(a URL with credentials in its value\): CODEGRAPH_TEST_URL, DOCKER_HOST, GRAPH_ASSAY_PROXY\n/, 'named (S3, #174)');
    assert.doesNotMatch(r.stderr + r.md, /user:pass|TOKEN/, 'never the value');
    assert.equal(r.status, 0, r.stderr + r.md);
    const keys: string[] = JSON.parse(fs.readFileSync(envOut, 'utf8'));
    for (const k of [...Object.keys(leak), 'DOCKER_HOST', 'GRAPH_ASSAY_PROXY', 'CODEGRAPH_TEST_URL']) assert.ok(!keys.includes(k), `${k} reached the replay`);
    for (const k of ['PATH', 'HOME', 'GRAPH_ASSAY_TEST_ENVOUT', 'GRAPH_ASSAY_ISOLATION', 'CODEGRAPH_KERNEL', 'LC_ALL', 'DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'CODEGRAPH_SCOPED_URL']) assert.ok(keys.includes(k), `${k} kept (S3, S5, #174)`);
  });
  check('F8: a detail from the PR build is rendered as inline code (no link, image or table break)', () => {
    const r = sgo({}, { ok: { seq: 'B', detail: '[x](https://e.example) ![i](https://e.example/i.png) a|b <img src=x>' } }, 'none');
    assert.equal(r.status, 0, r.stderr + r.md);
    assert.ok(r.md.includes('| REGRESSION: `[x](https://e.example) ![i](https://e.example/i.png) a\\|b <img src=x>` |'), r.md);
  });
  check('#231 R2-4 + #233 G1/G2: a split between a decoy hit and a lost caller on the two replays of this build counts as both; the row shows the rerun detail', () => {
    const dec = (verdict: string, detail = '') => ({ name: 'dec', issue: 3555, verdict, detail, decoy: true, note: 'n' });
    const relink = dec('CHANGED', 'decoy relinked: no edge to a.php:T.t, but the caller guesses a node named like it: x');
    const lost = dec('CHANGED', 'caller not in graph: caller'); const guessed = dec('GUESSED', 'caller -references-> t');
    const un = (to: any) => ({ name: 'dec', issue: 3555, kind: 'unstable' as const, from: dec('FIXED'), to });
    const both = (to: any, again: any) => [isRegression(un(to), again), isDecoyHit(un(to), again)];
    assert.deepEqual(both(relink, lost), [true, true]); assert.deepEqual(both(lost, relink), [true, true]);
    assert.deepEqual(both(guessed, lost), [true, true]); assert.deepEqual(both(lost, guessed), [true, true]); // G1: GUESSED first, too
    // agreeing replays keep one class; a rerun reading FIXED clears both
    const hit = (to: any) => ({ ...un(to), kind: 'decoy' as const });
    assert.deepEqual([isRegression(hit(relink), relink), isDecoyHit(hit(relink), relink)], [false, true]);
    assert.deepEqual([isRegression(hit(guessed), undefined), isDecoyHit(hit(guessed), undefined)], [false, true]);
    assert.deepEqual(both(lost, undefined), [true, false]); assert.deepEqual(both(lost, dec('FIXED')), [false, false]); assert.deepEqual(both(guessed, dec('FIXED')), [false, false]);
    // a fixture that is no decoy is untouched: a guess on its rerun is no decoy hit
    const plain = (verdict: string, detail = '') => ({ name: 'p', issue: 1, verdict, detail });
    const pc = { name: 'p', issue: 1, kind: 'unstable' as const, from: plain('FIXED'), to: plain('CHANGED', 'caller not in graph: c') };
    assert.deepEqual([isRegression(pc, plain('GUESSED', 'e')), isDecoyHit(pc, plain('GUESSED', 'e'))], [true, false]);
    // the summary: labels by the classes that fail, counts the split in both, and shows the rerun's detail (G2)
    const sum = (failOn: string) => summarize({ prev: [dec('FIXED')], next: [relink], changes: [un(relink)], again: new Map([['dec', lost]]), failOn });
    const note = 'unstable \\(reruns disagree\\); rerun on this build: CHANGED: `caller not in graph: caller`\\): `decoy relinked: ';
    assert.match(sum('regressions'), new RegExp(`\\| REGRESSION \\(${note}`)); assert.match(sum('decoys'), new RegExp(`\\| DECOY HIT \\(${note}`));
    assert.match(sum('regressions,decoys'), new RegExp(`\\| REGRESSION and DECOY HIT \\(${note}`));
    assert.match(sum('regressions,decoys'), /- changed: 1 \(1 regression\(s\), 1 decoy hit\(s\), 0 fixed\)/);
    assert.match(sum('regressions,decoys'), /- fail-on: regressions,decoys \(failing: a regression and a decoy hit\)/);
    assert.match(sum('none'), /\| unstable \(reruns disagree\); rerun on this build: CHANGED: `caller not in graph: caller`: `decoy relinked: /);
  });
  check('#262: a split between a decoy hit and an ERROR on the two replays of this build counts as both, in either order', () => {
    const dec = (verdict: string, detail = '') => ({ name: 'dec', issue: 3555, verdict, detail, decoy: true, note: 'n' });
    const err = dec('ERROR', 'index failed: exit 1'); const guessed = dec('GUESSED', 'caller -references-> t');
    const relink = dec('CHANGED', 'decoy relinked: no edge to a.php:T.t, but the caller guesses a node named like it: x');
    const un = (to: any) => ({ name: 'dec', issue: 3555, kind: 'unstable' as const, from: dec('FIXED'), to });
    const both = (to: any, again: any) => [isRegression(un(to), again), isDecoyHit(un(to), again)];
    assert.deepEqual(both(err, guessed), [true, true], 'ERROR first, GUESSED on the rerun');
    assert.deepEqual(both(guessed, err), [true, true], 'GUESSED first, ERROR on the rerun');
    assert.deepEqual(both(err, relink), [true, true]); assert.deepEqual(both(relink, err), [true, true]);
    // unchanged: an ERROR on both replays is a regression and no hit; a rerun reading FIXED clears both
    assert.deepEqual(both(err, err), [true, false]); assert.deepEqual(both(err, dec('FIXED')), [false, false]);
    // under each fail-on value the summary names the split by the classes that fail
    const sum = (failOn: string, to: any, again: any) => summarize({ prev: [dec('FIXED')], next: [to], changes: [un(to)], again: new Map([['dec', again]]), failOn });
    for (const [to, again] of [[err, guessed], [guessed, err]]) {
      assert.match(sum('regressions', to, again), /\| REGRESSION \(unstable/);
      assert.match(sum('decoys', to, again), /\| DECOY HIT \(unstable/);
      assert.match(sum('regressions,decoys', to, again), /\| REGRESSION and DECOY HIT \(unstable/);
      assert.doesNotMatch(sum('none', to, again), /failing:/);
    }
  });
  check('#231 R2-3: the summary prints fail-on normalized', () => {
    const dec = (verdict: string) => ({ name: 'dec', issue: 3555, verdict, detail: '', decoy: true, note: 'n' });
    const md = (failOn: string) => summarize({ prev: [dec('FIXED')], next: [dec('FIXED')], changes: [], again: new Map(), failOn });
    assert.match(md('regressions\n'), /^- fail-on: regressions \(passing\)$/m);
    assert.match(md(' decoys , regressions '), /^- fail-on: regressions,decoys \(passing\)$/m);
    assert.match(md(' none '), /^- fail-on: none$/m);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`${n} checks passed`);
