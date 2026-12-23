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
import { checkRow, download, excludeEnv, timeLimit, type Outcome, type Row, type Run } from './reference.ts';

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
  // One reference run, scripted: what oracle/run.sh would leave behind and exit with. Our own repositories and downloads answer by themselves.
  interface Turn { status: number; log?: string; missing?: string; asking?: boolean }
  let runs = 0;
  const script = (turns: Turn[], over: { control?: number; download?: number; free?: Run['free']; seconds?: number } = {}) => {
    const out = path.join(tmp, `run${++runs}`); const seen: Outcome[] = []; const steps: { label: string; extra: Record<string, string>; indexes: string[]; files: string[] }[] = [];
    const scip = path.join(out, 'scip'); fs.mkdirSync(path.join(out, 'logs'), { recursive: true }); fs.mkdirSync(scip);
    const run: Run = { out, caches: { scip, modules: path.join(out, 'modules') }, seconds: over.seconds ?? 600, record: (o) => seen.push(o), free: over.free ?? (() => 1e12),
      step: (_c, argv, label, o) => {
        steps.push({ label, extra: o.extra, indexes: fs.readdirSync(scip), files: o.cwd ? fs.readdirSync(o.cwd) : [] });
        if (argv.includes('download')) { const status = over.download ?? 0; assert(o.allowedExitCodes.includes(status)); return status; }
        const name = argv[5]; const t = name.startsWith('control-') ? { status: over.control ?? 0 } as Turn : turns.shift()!; assert(t, `${label}: one run too many`);
        const w = path.join(out, 'work', `w-${name}-reference`); fs.rmSync(w, { recursive: true, force: true }); fs.mkdirSync(w, { recursive: true });
        fs.writeFileSync(path.join(out, 'logs', `${label}.log`), t.log ?? `${name}: scip-go FAILED\n  why\n`);
        if (t.missing) fs.writeFileSync(path.join(w, 'modules-missing'), `${t.missing}\n`); if (t.asking) fs.writeFileSync(path.join(w, 'modules-asking'), '');
        fs.writeFileSync(path.join(scip, `${name}-abcdefabcdef-1.scip`), 'x');
        for (const [f, buckets] of [['out.json', {}], ['out-missing.json', { 'missing|found|go': 1 }]] as const) fs.writeFileSync(path.join(w, f), JSON.stringify({ total: 1, buckets, groups: {}, sites: f === 'out.json' ? [] : [{ site: 'a.go:1', key: 'missing|found|go' }] }));
        if (!o.allowedExitCodes.includes(t.status)) throw new Error(`${label}: exit ${t.status}`);
        return t.status;
      } };
    return { run, seen, steps, go: (r: Partial<Row> = {}) => checkRow(run, row({ sha: 'abcdefabcdef0000', ...r }), tmp) };
  };
  const labels = (x: { steps: { label: string }[] }) => x.steps.map((s) => s.label.replace(/^reference-/, '').replace(/-\d+$/, ''));
  const tries = (x: { seen: Outcome[] }) => x.seen[0].attempts.map((a) => a.outcome);
  process.env.CGQA_FETCH_WAIT_MS = '1';

  check('a rejection takes two tries, and the reference finishing on a repository of our own in that language', () => {
    for (const [language, lang] of [['python', 'python'], ['go', 'go'], ['typescript', 'ts'], ['javascript', 'ts']]) {
      const x = script([{ status: 3 }, { status: 3 }]); assert.equal(x.go({ language }), null);
      assert.deepEqual(labels(x), ['o__r', 'o__r-again', ...(lang === 'go' ? ['control-download'] : []), `control-${lang}`]);
      assert.equal(x.seen[0].outcome, 'failed'); assert.match(x.seen[0].reason!, /scip-go FAILED \| {3}why/);
    }
    const slow = script([{ status: 124 }, { status: 124 }]); assert.equal(slow.go(), null); assert.match(slow.seen[0].reason!, /in 600 seconds, twice/);
    const mixed = script([{ status: 3 }, { status: 124 }]); assert.equal(mixed.go(), null); assert.match(mixed.seen[0].reason!, /second try; the first one failed/);
    const ok = script([{ status: 0 }]); assert(ok.go()); assert.deepEqual(labels(ok), ['o__r'], 'a pass needs no control');
  });
  check('what goes wrong once is no rejection: a kill, or one slow run', () => {
    for (const status of [3, 124]) { const x = script([{ status }, { status: 0 }]); assert(x.go()); assert.deepEqual(tries(x), [status === 3 ? 'failed' : 'timeout', 'finished']); assert.equal(x.seen[0].outcome, 'passed'); assert.deepEqual(x.steps[1].indexes, [], 'the second try finds no index of the first'); }
  });
  check('a failure on a machine where the reference does not work stops the run, and is no outcome', () => {
    for (const control of [3, 124]) { const x = script([{ status: 3 }, { status: 3 }], { control }); assert.throws(() => x.go(), /on a repository of our own too/); assert.deepEqual(x.seen.map((o) => o.outcome), ['stopped']); assert.deepEqual(tries(x), ['failed', 'failed'], 'the attempts are kept'); }
  });
  check('the control repository is committed whatever the user\'s git settings say', () => {
    const old = process.env.GIT_CONFIG_GLOBAL; const hooks = path.join(tmp, 'hooks'); fs.mkdirSync(hooks); fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(tmp, 'gitconfig'), `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /bin/false\n[core]\n\thooksPath = ${hooks}\n`); process.env.GIT_CONFIG_GLOBAL = path.join(tmp, 'gitconfig');
    try { const x = script([{ status: 3 }, { status: 3 }]); assert.equal(x.go(), null); assert.equal(x.seen[0].outcome, 'failed'); } finally { if (old === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = old; }
  });
  check('a Go module nobody can have does not stop the run; one the network kept back does', () => {
    const never = script([{ status: 0, missing: 'incomplete' }]); assert(never.go({ language: 'go' })); assert.deepEqual(labels(never), ['o__r', 'control-download']);
    assert.equal(never.seen[0].attempts[0].modules, 'incomplete');
    // nothing cached and no go.sum, so the proxy and the checksum database are both asked
    assert.deepEqual(never.steps[1].files, ['go.mod']); assert(never.steps[1].extra.GOMODCACHE.startsWith(never.run.out)); assert.match(never.steps[1].extra.GOFLAGS, /-modcacherw/);
    for (const download of [1, 124]) { const x = script([{ status: 0, missing: 'incomplete' }], { download }); assert.throws(() => x.go({ language: 'go' }), /cannot be downloaded either/); assert.equal(x.seen[0].outcome, 'stopped'); }
    const notAsked = script([{ status: 0, missing: 'not asked for' }]); assert(notAsked.go({ language: 'go' })); assert.deepEqual(labels(notAsked), ['o__r']); assert.equal(notAsked.seen[0].attempts[0].modules, 'not asked for');
  });
  check('time that ran out during the download of modules is not the repository\'s', () => {
    for (const turns of [[{ status: 124, asking: true }, { status: 124, asking: true }], [{ status: 124, asking: true }, { status: 3 }]]) { const x = script(turns); assert.throws(() => x.go({ language: 'go' }), /while its Go modules were being downloaded/); assert.equal(x.seen[0].outcome, 'stopped'); assert.equal(x.seen[0].attempts[0].modules, 'downloading'); }
    const late = script([{ status: 124, asking: true }, { status: 0 }]); assert(late.go({ language: 'go' }));
  });
  check('a tool\'s download is tried three times, and goes without only when one of our own works', () => {
    const calls = (fails: number, status: number) => { const x = script([], { download: status }); let n = 0; const go = () => { if (n++ < fails) throw new Error('exit 1'); }; return { x, go, count: () => n }; };
    const late = calls(2, 1); assert.equal(download(late.x.run, 'gomod-x', late.go), null); assert.equal(late.count(), 3); assert.deepEqual(late.x.steps, []);
    const never = calls(9, 0); assert.equal(download(never.x.run, 'gomod-x', never.go)!.message, 'exit 1'); assert.equal(never.count(), 3);
    const down = calls(9, 1); assert.throws(() => download(down.x.run, 'gomod-x', down.go), /gomod-x: a Go module of our own cannot be downloaded either/);
  });
  check('a nearly full disk stops the run, wherever the reference writes', () => {
    for (const full of ['', 'scip', 'modules']) { const x = script([{ status: 0 }], { free: (d) => (d === path.join(x.run.out, full) || d === x.run.out + full ? 1e9 : 1e12) }); assert.throws(() => x.go(), /less than 2 GB free/, full); assert.deepEqual(x.steps, []); }
    const t = script([{ status: 0 }], { free: (d) => (d === os.tmpdir() ? 1e9 : 1e12) }); assert.throws(() => t.go(), /less than 2 GB free/);
    // it filled up during the second try
    let asked = 0; const late = script([{ status: 3 }, { status: 3 }], { free: () => (++asked > 8 ? 1e9 : 1e12) }); assert.throws(() => late.go(), /less than 2 GB free/); assert.equal(late.seen[0].outcome, 'stopped');
  });
  check('a status that says nothing about the repository stops the run, and the attempts before it are kept', () => {
    const x = script([{ status: 124 }, { status: 1 }]); assert.throws(() => x.go(), /reference-o__r-again: exit 1/);
    assert.equal(x.seen[0].outcome, 'stopped'); assert.deepEqual(tries(x), ['timeout']);
    // `timeout` gives 137 after its own limit; before it, the kill came from elsewhere
    const early = script([{ status: 137 }]); assert.throws(() => early.go(), /killed after \d+ seconds/); assert.equal(early.seen[0].outcome, 'stopped');
    const atLimit = script([{ status: 137 }, { status: 0 }], { seconds: 0 }); assert(atLimit.go()); assert.deepEqual(tries(atLimit), ['timeout', 'finished']);
  });
  check('a list of excluded paths too long for the environment reaches the oracle whole', () => {
    const exclude = Array.from({ length: 2200 }, (_, i) => `internal/generated/client/models/operations/file_number_${i}.go`); const x = script([{ status: 0 }]); assert(x.go({ exclude }));
    const env = x.steps[0].extra; assert.equal(spawnSync('true', [], { env: { ...process.env, ...env } }).status, 0, 'a process can be started with it');
    assert.deepEqual(optionsFromEnv(['r', 's', 'o'], env).exclude.split(','), exclude);
    assert.deepEqual(excludeEnv(tmp, row({ exclude: ['a', 'b'] })), { ORACLE_EXCLUDE: 'a,b' }, 'a short one goes as it always did');
    assert.equal(optionsFromEnv(['r', 's', 'o'], { ORACLE_EXCLUDE: 'vendor', ORACLE_EXCLUDE_FILE: '/dev/null' }).exclude, 'vendor', 'a list given outright wins');
  });
  check('the time limit is whole seconds', () => {
    assert.equal(timeLimit({}), 600); assert.equal(timeLimit({ ORACLE_REFERENCE_TIMEOUT_S: '30' }), 30);
    for (const v of ['0', '1.5', '-1', '10m']) assert.throws(() => timeLimit({ ORACLE_REFERENCE_TIMEOUT_S: v }), /whole seconds/, v);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`${n}/${n} reference checks`);
