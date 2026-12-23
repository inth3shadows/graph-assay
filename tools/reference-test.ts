#!/usr/bin/env node
// tools/reference.ts and the fetch it uses, on real git and real candidates (#108). The walk itself, the refusals and the order of
// the reference and the tools are tools/repro-test.ts's, through the entry point.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fetchRepos } from '../differential/builds.ts';
import { optionsFromEnv } from '../oracle/context.ts';
import { gitEnv } from './corpus-draw.ts';
import { checkRow, excludeEnv, timeLimit, type Outcome, type Row, type Run } from './reference.ts';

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
  // One reference run, scripted: what oracle/run.sh would leave behind and exit with. Control repositories answer by themselves.
  interface Turn { status: number; log?: string; missing?: boolean; ooms?: number }
  let runs = 0;
  const script = (turns: Turn[], over: { control?: Turn; free?: Run['free']; seconds?: number } = {}) => {
    const out = path.join(tmp, `run${++runs}`); const seen: Outcome[] = []; const steps: { label: string; extra: Record<string, string>; indexes: string[] }[] = []; let ooms = 0;
    const scip = path.join(out, 'scip'); fs.mkdirSync(path.join(out, 'logs'), { recursive: true }); fs.mkdirSync(scip);
    const run: Run = { out, caches: { scip, modules: path.join(out, 'modules') }, seconds: over.seconds ?? 600, record: (o) => seen.push(o), free: over.free ?? (() => 1e12), ooms: () => ooms,
      step: (_c, argv, label, o) => {
        const name = argv[5]; const t = name.startsWith('control-') ? over.control ?? { status: 0 } : turns.shift()!; assert(t, `${label}: one run too many`);
        steps.push({ label, extra: o.extra, indexes: fs.readdirSync(scip) });
        const w = path.join(out, 'work', `w-${name}-reference`); fs.rmSync(w, { recursive: true, force: true }); fs.mkdirSync(w, { recursive: true });
        fs.writeFileSync(path.join(out, 'logs', `${label}.log`), t.log ?? `${name}: scip-go FAILED\n  why\n`); ooms += t.ooms ?? 0;
        if (t.missing) fs.writeFileSync(path.join(w, 'modules-missing'), '');
        fs.writeFileSync(path.join(scip, `${name}-abcdefabcdef-1.scip`), 'x');
        for (const [f, buckets] of [['out.json', {}], ['out-missing.json', { 'missing|found|go': 1 }]] as const) fs.writeFileSync(path.join(w, f), JSON.stringify({ total: 1, buckets, groups: {}, sites: f === 'out.json' ? [] : [{ site: 'a.go:1', key: 'missing|found|go' }] }));
        if (!o.allowedExitCodes.includes(t.status)) throw new Error(`${label}: exit ${t.status}`);
        return t.status;
      } };
    return { run, seen, steps, go: (r: Partial<Row> = {}) => checkRow(run, row({ sha: 'abcdefabcdef0000', ...r }), tmp) };
  };
  const labels = (x: { steps: { label: string }[] }) => x.steps.map((s) => s.label.replace(/^reference-/, '').replace(/-\d+$/, ''));
  process.env.CGQA_FETCH_WAIT_MS = '1';

  check('a failure is the repository\'s once the reference finishes on a repository of our own, in each language', () => {
    for (const [language, lang] of [['python', 'python'], ['go', 'go'], ['typescript', 'ts'], ['javascript', 'ts']]) {
      const x = script([{ status: 3 }]); assert.equal(x.go({ language }), null); assert.deepEqual(labels(x), ['o__r', `control-${lang}`]);
      assert.equal(x.seen[0].outcome, 'failed'); assert.match(x.seen[0].reason!, /scip-go FAILED \| {3}why/);
    }
    const ok = script([{ status: 0 }]); assert.equal(ok.go()!.modules, true); assert.deepEqual(labels(ok), ['o__r'], 'a pass needs no control');
  });
  check('a failure on a machine where the reference does not work stops the run, and is no outcome', () => {
    for (const control of [{ status: 3 }, { status: 124 }, { status: 0, missing: true }]) {
      const x = script([{ status: 3 }], { control }); assert.throws(() => x.go(), /on a repository of our own too/); assert.deepEqual(x.seen.map((o) => o.outcome), ['stopped']);
    }
    const slow = script([{ status: 124 }, { status: 124 }], { control: { status: 124 } }); assert.throws(() => slow.go(), /of our own too/);
    assert.deepEqual(slow.seen[0].attempts.map((a) => a.outcome), ['timeout', 'timeout'], 'the attempts are kept');
  });
  check('Go modules that do not come are asked for three times, each time from the start, before the reference goes without', () => {
    const never = script([0, 1, 2].map(() => ({ status: 0, missing: true }))); assert.equal(never.go({ language: 'go' })!.modules, false);
    assert.deepEqual(never.seen[0].attempts.map((a) => a.modules), ['incomplete', 'incomplete', 'incomplete']); assert.equal(never.seen[0].outcome, 'passed');
    for (const s of never.steps.filter((s) => s.label.startsWith('reference-o__r'))) assert(!s.indexes.some((f) => f.startsWith('o__r-')), `${s.label} finds an index of the attempt before`);
    const late = script([{ status: 3, missing: true }, { status: 0 }]); assert.equal(late.go({ language: 'go' })!.modules, true); assert.equal(late.seen[0].outcome, 'passed');
    const down = script([{ status: 0, missing: true }], { control: { status: 0, missing: true } }); assert.throws(() => down.go({ language: 'go' }), /of our own too/); assert.equal(down.seen[0].outcome, 'stopped');
  });
  check('a second try after a time-out starts without the first one\'s index', () => {
    const x = script([{ status: 124 }, { status: 0 }]); assert(x.go()); assert.deepEqual(x.steps[1].indexes, []);
  });
  check('something killed is the repository\'s fault only when the container ran out of memory', () => {
    for (const log of ['o__r: scip-python FAILED\n/x/scip-python.sh: line 79:   260 Killed                  node x\n', '[graph-assay] the indexer was killed (SIGKILL)\no__r: scip-go FAILED\n']) {
      const x = script([{ status: 3, log }]); assert.throws(() => x.go(), /something was killed/); assert.equal(x.seen[0].outcome, 'stopped');
      const oom = script([{ status: 3, log, ooms: 1 }]); assert.equal(oom.go(), null); assert.equal(oom.seen[0].outcome, 'failed');
    }
  });
  check('a nearly full disk stops the run, wherever the reference writes', () => {
    for (const full of ['', 'scip', 'modules']) { const x = script([{ status: 0 }], { free: (d) => (d === path.join(x.run.out, full) || d === x.run.out + full ? 1e9 : 1e12) }); assert.throws(() => x.go(), /less than 2 GB free/, full); assert.deepEqual(x.steps, []); }
    const t = script([{ status: 0 }], { free: (d) => (d === os.tmpdir() ? 1e9 : 1e12) }); assert.throws(() => t.go(), /less than 2 GB free/);
    // it filled up during the run
    let asked = 0; const late = script([{ status: 3 }], { free: () => (++asked > 4 ? 1e9 : 1e12) }); assert.throws(() => late.go(), /less than 2 GB free/); assert.equal(late.seen[0].outcome, 'stopped');
  });
  check('a status that says nothing about the repository stops the run, and the attempts before it are kept', () => {
    const x = script([{ status: 124 }, { status: 1 }]); assert.throws(() => x.go(), /reference-o__r-again: exit 1/);
    assert.equal(x.seen[0].outcome, 'stopped'); assert.deepEqual(x.seen[0].attempts.map((a) => a.outcome), ['timeout']);
    // `timeout` gives 137 after its own limit; before it, the kill came from elsewhere
    const early = script([{ status: 137 }]); assert.throws(() => early.go(), /killed after \d+ seconds/); assert.equal(early.seen[0].outcome, 'stopped');
    const atLimit = script([{ status: 137 }, { status: 0 }], { seconds: 0 }); assert(atLimit.go()); assert.deepEqual(atLimit.seen[0].attempts.map((a) => a.outcome), ['timeout', 'finished']);
  });
  check('a list of excluded paths too long for the environment reaches the oracle whole', () => {
    const exclude = Array.from({ length: 2200 }, (_, i) => `internal/generated/client/models/operations/file_number_${i}.go`); const x = script([{ status: 0 }]); assert(x.go({ exclude }));
    const env = x.steps[0].extra; assert.equal(spawnSync('true', [], { env: { ...process.env, ...env } }).status, 0, 'a process can be started with it');
    assert.deepEqual(optionsFromEnv(['r', 's', 'o'], env).exclude.split(','), exclude);
    assert.deepEqual(excludeEnv(tmp, row({ exclude: ['a', 'b'] })), { ORACLE_EXCLUDE: 'a,b' }, 'a short one goes as it always did');
  });
  check('the time limit is whole seconds', () => {
    assert.equal(timeLimit({}), 600); assert.equal(timeLimit({ ORACLE_REFERENCE_TIMEOUT_S: '30' }), 30);
    for (const v of ['0', '1.5', '-1', '10m']) assert.throws(() => timeLimit({ ORACLE_REFERENCE_TIMEOUT_S: v }), /whole seconds/, v);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`${n}/${n} reference checks`);
