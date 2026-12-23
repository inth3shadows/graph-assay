#!/usr/bin/env node
// tools/reference.ts and the fetch it uses, on real git and real candidates (#108). The walk itself, the refusals and the order of
// the reference and the tools are tools/repro-test.ts's, through the entry point.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fetchRepos } from '../differential/builds.ts';
import { gitEnv } from './corpus-draw.ts';
import { checkRow, timeLimit, type Outcome, type Row, type Run } from './reference.ts';

const clean = gitEnv();
for (const k of Object.keys(process.env)) if (!(k in clean)) delete process.env[k];
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-reference-row-'));
const row = (over: Partial<Row>): Row => ({ name: 'o__r', url: '', sha: '', language: 'python', license: 'MIT', split: 'discovery', category: 'drawn', setup: '-', exclude: [], ...over });
try {
  check('a repository whose commits are SHA-256 is fetched at its pin, as one with SHA-1 is', () => {
    for (const format of ['sha1', 'sha256']) {
      const src = path.join(tmp, format); const git = (...a: string[]) => execFileSync('git', ['-C', src, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }).trim();
      fs.mkdirSync(src); git('init', '-q', `--object-format=${format}`); fs.writeFileSync(path.join(src, 'a.py'), 'x = 1\n'); git('add', 'a.py'); git('commit', '-qm', 'x');
      const sha = git('rev-parse', 'HEAD'); assert.equal(sha.length, format === 'sha1' ? 40 : 64);
      const [dir] = fetchRepos(path.join(tmp, 'dest'), [row({ name: `o__${format}`, url: `file://${src}`, sha })]);
      assert.equal(execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), sha); assert(fs.existsSync(path.join(dir, 'a.py')));
    }
  });
  check('a status that says nothing about the repository is not turned into an outcome', () => {
    fs.mkdirSync(path.join(tmp, 'logs')); const seen: Outcome[] = [];
    const run: Run = { out: tmp, seconds: 600, record: (o) => seen.push(o), step: (_c, _a, label, o) => { if (!o.allowedExitCodes.includes(1)) throw new Error(`${label}: exit 1`); return 1; } };
    assert.throws(() => checkRow(run, row({}), tmp), /reference-o__r: exit 1/); assert.deepEqual(seen, []);
  });
  check('a kill before the time was up is not a time-out', () => {
    const seen: Outcome[] = []; const run: Run = { out: tmp, seconds: 600, record: (o) => seen.push(o), step: () => 137 };
    assert.throws(() => checkRow(run, row({}), tmp), /killed after \d+ seconds/); assert.deepEqual(seen, []);
  });
  check('the time limit is whole seconds', () => {
    assert.equal(timeLimit({}), 600); assert.equal(timeLimit({ ORACLE_REFERENCE_TIMEOUT_S: '30' }), 30);
    for (const v of ['0', '1.5', '-1', '10m']) assert.throws(() => timeLimit({ ORACLE_REFERENCE_TIMEOUT_S: v }), /whole seconds/, v);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`${n}/${n} reference checks`);
