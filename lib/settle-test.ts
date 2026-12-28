#!/usr/bin/env node
// Which reserves stand in for held-out rows (SPEC §8, #392): the rule, and the records that a run must refuse.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readRepos } from '../differential/builds.ts';
import { chains, readSettled, registeredFile, settle, settledFile, settledText, SETTLED_SCHEMA, type Result } from './settle.ts';

let n = 0; const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
const sha = (d: Buffer | string) => createHash('sha256').update(d).digest('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-settle-'));
try {
  // p1 g1 p2 are the held-out rows; reserves stand between and after them, two languages mixed
  const LINES = [['d1', 'python', 'dev'], ['p1', 'python', 'heldout'], ['s1', 'python', 'reserve'], ['g1', 'go', 'heldout'], ['s2', 'go', 'reserve'], ['p2', 'python', 'heldout'], ['s3', 'python', 'reserve'], ['s4', 'python', 'reserve']];
  const commit = (name: string) => sha(name).slice(0, 40);
  const file = path.join(tmp, 'v9.txt'); fs.writeFileSync(file, LINES.map(([name, lang, split]) => `${name} https://github.com/o/${name}.git ${commit(name)} ${lang} MIT ${split} x - -`).join('\n'));
  const lines = readRepos(file, ['heldout', 'reserve']);
  const LANGS = Object.fromEntries(LINES);
  const row = (name: string, outcome: string, more = {}): Result => ({ name, sha: commit(name), language: LANGS[name], outcome, ...(outcome === 'failed' ? { reason: `${name} broke` } : {}), ...more });
  const bad = (...names: string[]) => names.map((x) => row(x, 'failed'));
  const ok = (...names: string[]) => names.map((x) => row(x, 'passed'));
  const names = (rows: { name: string }[]) => rows.map((r) => r.name).join(' ');
  /** What a round of these outcomes gives: the rows, or what is still missing. */
  const gives = (...rounds: [Result[], Result[]][]) => { const s = settle(lines, rounds.map(([failed, tried]) => ({ failed, tried }))); return s.next ? `next ${s.next.name}` : s.ranOut ? `no ${s.ranOut}` : names(s.rows); };

  check('the next unused reserve of the row\'s language takes its place, row by row in the file\'s order, and stands at its own line', () => {
    assert.equal(gives(), 'p1 g1 p2'); assert.equal(gives([bad('p1'), []]), 'next s1'); assert.equal(gives([bad('p1'), ok('s1')]), 's1 g1 p2'); assert.equal(gives([bad('g1'), ok('s2')]), 'p1 s2 p2');
    // the first reserve fails too, and a second row of the language gets the one after
    assert.equal(gives([bad('p1', 'p2'), bad('s1')]), 'next s3'); assert.equal(gives([bad('p1', 'p2'), [...bad('s1'), ...ok('s3')]]), 'next s4'); assert.equal(gives([bad('p1', 'p2'), [...bad('s1'), ...ok('s3', 's4')]]), 'g1 s3 s4');
    // both languages: the order of the rows decides, not that of the reserves
    assert.equal(gives([bad('p1', 'g1', 'p2'), ok('s1', 's2')]), 'next s3'); assert.equal(gives([bad('p1', 'g1', 'p2'), ok('s1', 's2', 's3')]), 's1 s2 s3');
    assert.deepEqual(settle(lines, [{ failed: bad('p1'), tried: [...bad('s1'), ...ok('s3')] }]).replaced, [{ row: 'p1', reason: 'p1 broke', failed: [{ name: 's1', reason: 's1 broke' }], by: 's3' }]);
  });
  check('every failed row is read before the first reserve is named', () => {
    const [p1] = bad('p1'); const [g1] = bad('g1');
    for (const [second, why] of [[{ ...g1, sha: 'x' }, /g1 at x is no row of that run/], [{ ...g1, reason: '' }, /g1: no failure with a reason/], [p1, /p1 is not in the corpus file's order/]] as [Result, RegExp][]) assert.throws(() => gives([[p1, second], []]), why);
  });
  check('a language that has no reserve left says so, and nothing is tried after it', () => {
    assert.equal(gives([bad('g1'), bad('s2')]), 'no go'); assert.equal(gives([bad('g1', 'p2'), bad('s2')]), 'no go'); assert.throws(() => gives([bad('g1', 'p2'), [...bad('s2'), ...ok('s1')]]), /s1 was tried, and no row needed it/);
    assert.throws(() => gives([bad('g1'), bad('s2')], [bad('p1'), ok('s1')]), /a round follows one that did not settle every row/);
  });
  check('a reserve in use can fail in a later run: the next one follows it, and a reserve is never used twice', () => {
    assert.equal(gives([bad('p1'), ok('s1')], [bad('s1'), []]), 'next s3'); assert.equal(gives([bad('p1'), ok('s1')], [bad('s1'), ok('s3')]), 'g1 p2 s3'); assert.throws(() => gives([bad('p1'), ok('s1')], [bad('p1'), ok('s3')]), /p1 at \w+ is no row of that run/);
    // its line decides its turn: s1 stands before p2
    assert.throws(() => gives([bad('p1'), ok('s1')], [bad('p2', 's1'), ok('s3', 's4')]), /s1 is not in the corpus file's order/); assert.equal(gives([bad('p1'), ok('s1')], [bad('s1', 'p2'), ok('s3', 's4')]), 'g1 s3 s4');
  });
  check('a round that does not follow the rule is refused', () => {
    for (const [round, why] of [[[bad('p1'), ok('s3')], /s3 was tried for p1, where s1 is the next unused python reserve/], [[bad('p1'), ok('s2')], /s2 was tried for p1, where s1/], [[ok('p1'), ok('s1')], /p1: no failure with a reason/], [[[row('p1', 'failed', { reason: '' })], ok('s1')], /p1: no failure with a reason/], [[[row('p1', 'failed', { reason: 5 })], ok('s1')], /p1: no failure with a reason/], [[[row('p1', 'passed', { reason: 'x' })], ok('s1')], /p1: no failure with a reason/], [[bad('p1'), [row('s3', 'passed', { sha: commit('s1') })]], /s3 was tried for p1/],
      [[bad('s1'), ok('s3')], /s1 at \w+ is no row/], [[bad('d1'), ok('s1')], /d1 at \w+ is no row/], [[[row('p1', 'failed', { sha: commit('x') })], ok('s1')], /p1 at \w+ is no row/], [[bad('p1'), [row('s1', 'passed', { sha: commit('x') })]], /s1 was tried for p1/], [[bad('p1', 'p1'), ok('s1', 's3')], /p1 is not in the corpus file's order/], [[bad('p1', 's1'), ok('s1', 's3')], /s1 at \w+ is no row/],
      [[bad('p2', 'p1'), ok('s1', 's3')], /p1 is not in the corpus file's order/], [[bad('p1'), ok('s1', 's3')], /s3 was tried, and no row needed it/], [[bad('p1'), [row('s1', 'stopped')]], /s1: no failure with a reason/], [[[], []], /a round in which no row failed/]] as [[Result[], Result[]], RegExp][]) assert.throws(() => gives(round), why);
  });

  const H = ['a', 'b', 'c'].map(sha); const run = (i: number, more = {}) => ({ id: `r${i}`, started: 't', sha256: H[i], toolsStarted: false, repos: ['p1', 'g1', 'p2'], ...more });
  const round = (i: number, failed: Result[], tried: Result[]) => ({ run: H[i], image: 'img', limits: { cpus: 3 }, failed, tried });
  const corpus = { file: 'corpus/v9.txt', sha256: sha(fs.readFileSync(file)) }; const at = settledFile(file);
  const GOOD = { schema: SETTLED_SCHEMA, corpus, runs: [run(0), run(1), run(2)], rounds: [round(0, bad('p1'), ok('s1')), round(2, bad('s1'), ok('s3'))] };
  const reads = (v: unknown) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, typeof v === 'string' ? v : JSON.stringify(v)); return readSettled(file, lines); };
  check('a record gives the rows of the next run; a corpus without one has none', () => {
    assert.equal(at, path.join(tmp, 'settled/v9.json')); assert.equal(readSettled(file, lines), null); const s = reads(GOOD)!; assert.equal(names(s.rows), 'g1 p2 s3'); assert.deepEqual(s.replaced.map((r) => [r.row, r.by]), [['p1', 's1'], ['s1', 's3']]);
  });
  check('a record that a run must not use is refused by name', () => {
    for (const [v, why] of [['{', /v9\.json: /], [{ ...GOOD, schema: 'x' }, /schema is "x"/], [{ ...GOOD, corpus: { ...corpus, sha256: H[0] } }, /another corpus file/], [{ ...GOOD, rounds: [] }, /holds no round/], [{ ...GOOD, runs: [run(0), run(1, { toolsStarted: true }), run(2)] }, /run r1: a tool had started/],
      [{ ...GOOD, runs: [run(0), { ...run(1), toolsStarted: undefined }, run(2)] }, /run r1: a tool had started, or nobody can tell/], [{ ...GOOD, runs: [run(0), run(1, { sha256: null }), run(2)] }, /run r1/], [{ ...GOOD, runs: [run(0), run(1, { repos: null }), run(2)] }, /run r1/], [{ ...GOOD, runs: [null, run(1), run(2)] }, /run unknown/], [{ ...GOOD, runs: [run(0), run(1)] }, /rounds and its runs do not agree/], [{ ...GOOD, runs: [run(2), run(1), run(0)] }, /do not agree/],
      [{ ...GOOD, rounds: [GOOD.rounds[0]] }, /do not agree/], [{ ...GOOD, rounds: [{ ...GOOD.rounds[0], run: sha('z') }, GOOD.rounds[1]] }, /do not agree/], [{ ...GOOD, rounds: [{ ...GOOD.rounds[0], run: H[2] }, GOOD.rounds[1]] }, /do not agree/], [{ ...GOOD, rounds: [round(0, bad('p1'), ok('s1')), { run: H[2] }] }, /a round without its outcomes/], [{ ...GOOD, rounds: [GOOD.rounds[0], round(2, bad('s1'), [])] }, /s3 was not tried/], [{ ...GOOD, rounds: [GOOD.rounds[0], round(2, bad('g1'), bad('s2'))], ranOut: 'go' }, /no go reserve is left/],
      [{ ...GOOD, rounds: [GOOD.rounds[0], round(2, bad('g1'), bad('s2'))] }, /no go reserve is left/], [{ ...GOOD, ranOut: 'go' }, /no go reserve is left/], [{ ...GOOD, rounds: [round(0, bad('p1'), ok('s3')), GOOD.rounds[1]] }, /s3 was tried for p1/]] as [unknown, RegExp][]) assert.throws(() => reads(v), (e: Error) => e.message.startsWith(at) && why.test(e.message), JSON.stringify(v));
  });
  check('the copy of a run names the registered file it stands for; the file for the answer track has the rows in use, marked heldout, and nothing else changed', () => {
    assert.equal(registeredFile('/out/corpus-v5.txt', '/qa/corpus'), '/qa/corpus/v5.txt'); for (const f of ['/out/corpus.txt', '/out/corpus-draw.txt', '/out/corpus-v5.txt.bak', '/qa/corpus/v5.txt', '/out/my-corpus-v5.txt']) assert.equal(registeredFile(f, '/qa/corpus'), null, f);
    const text = `# the rows\n\n${fs.readFileSync(file, 'utf8').replace('s3 https', '  s3\thttps')}\n# end reserve\n`; const of = (...rounds: [Result[], Result[]][]) => { const s = settle(lines, rounds.map(([failed, tried]) => ({ failed, tried }))); return settledText(text, s.rows, s.replaced); };
    const drop = (t: string, name: string) => t.split('\n').filter((l) => !l.trim().startsWith(`${name} `) && !l.trim().startsWith(`${name}\t`)).join('\n'); const use = (t: string, name: string) => t.split('\n').map((l) => (l.trim().split(/\s+/)[0] === name ? l.replace(' reserve ', ' heldout ') : l)).join('\n');
    // s1 failed at once and stays a reserve; s3 took the place
    assert.equal(of([bad('p1'), [...bad('s1'), ...ok('s3')]]), use(drop(text, 'p1'), 's3'));
    // s1 took the place of p1 and failed in the next run: it was a row, so it goes too
    const two = of([bad('p1'), ok('s1')], [bad('s1'), ok('s3')]); assert.equal(two, use(drop(drop(text, 'p1'), 's1'), 's3'));
    const f = path.join(tmp, 'answer.txt'); fs.writeFileSync(f, two); assert.equal(names(readRepos(f, 'heldout')), 'g1 p2 s3'); assert.equal(names(readRepos(f, 'reserve')), 's2 s4');
  });
  check('what the tables name is one entry for each registered row that left, with every repository that failed in its place', () => {
    const of = (...rounds: [Result[], Result[]][]) => chains(settle(lines, rounds.map(([failed, tried]) => ({ failed, tried }))).replaced); const why = (...x: string[]) => x.map((name) => ({ name, reason: `${name} broke` }));
    assert.deepEqual(of(), []);
    assert.deepEqual(of([bad('p1', 'g1'), [...bad('s1'), ...ok('s3', 's2')]]), [{ row: 'p1', reason: 'p1 broke', failed: why('s1'), by: 's3' }, { row: 'g1', reason: 'g1 broke', failed: [], by: 's2' }]);
    // the reserve that took the place of p1 failed in the next run, and p2 with it
    assert.deepEqual(of([bad('p1'), ok('s1')], [bad('s1', 'p2'), ok('s3', 's4')]), [{ row: 'p1', reason: 'p1 broke', failed: why('s1'), by: 's3' }, { row: 'p2', reason: 'p2 broke', failed: [], by: 's4' }]);
  });
  check('the command writes that file under the registered name and prints the sha256 of both; without a record, or over a file that is there, it writes nothing', () => {
    const cli = (...a: string[]) => spawnSync(process.execPath, [new URL('./settle.ts', import.meta.url).pathname, ...a], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } }); const out = path.join(tmp, 'answers'); fs.mkdirSync(out); const record = settledFile(file); fs.rmSync(record, { force: true });
    const none = cli(file, out); assert.equal(none.status, 1, none.stderr); assert.match(none.stderr, /no row was replaced: the answer track takes .*v9\.txt itself/); assert.deepEqual(fs.readdirSync(out), []);
    fs.mkdirSync(path.dirname(record), { recursive: true }); const H = sha('run'); const settled = { schema: SETTLED_SCHEMA, corpus: { file: 'corpus/v9.txt', sha256: sha(fs.readFileSync(file)) }, runs: [{ id: 'r', started: 't', sha256: H, toolsStarted: false, repos: ['p1', 'g1', 'p2'] }], rounds: [{ run: H, image: 'i', limits: {}, failed: bad('p1'), tried: ok('s1') }] };
    fs.writeFileSync(record, JSON.stringify(settled)); const x = cli(file, out); assert.equal(x.status, 0, x.stderr); const made = path.join(out, 'v9.txt'); assert.equal(names(readRepos(made, 'heldout')), 's1 g1 p2');
    assert.equal(x.stdout, `${sha(fs.readFileSync(file))}  ${file}\n${sha(fs.readFileSync(record))}  ${record}\n${sha(fs.readFileSync(made))}  ${made}\n`);
    const was = fs.readFileSync(file, 'utf8'); for (const dir of [out, path.dirname(file)]) { const y = cli(file, dir); assert.equal(y.status, 1); assert.match(y.stderr, /v9\.txt is there already/); } assert.equal(fs.readFileSync(file, 'utf8'), was);
    fs.writeFileSync(record, JSON.stringify({ ...settled, ranOut: 'go' })); assert.match(cli(file, path.join(tmp, 'other')).stderr, /no go reserve is left/); for (const a of [[], [file], [file, out, 'x']]) assert.equal(cli(...a).status, 2); fs.rmSync(record);
  });
  console.log(`${n} checks passed`);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
