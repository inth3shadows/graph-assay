#!/usr/bin/env node
// Hermetic tests for sync-fleet.ts (#289): the memory plan, the docker wrapper that caps each container, the
// job queue and the out-of-memory count. A stub stands in for docker; no container or tool runs.
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sandbox from '../lib/sandbox.ts';
import { cgroupHeadroom, fleetExit, findDocker, gib, LABEL, memAvailable, memoryPlan, NODE_OVERHEAD, parseSize, runQueue, shimScript, watchOoms, type Job } from './sync-fleet.ts';

const FLEET = fileURLToPath(new URL('./sync-fleet.ts', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-fleet-test-'));
const GIB = 2 ** 30; const MIB = 2 ** 20;
let passed = 0, failed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => {
  try { await fn(); passed++; } catch (e) { failed++; console.log(`FAIL ${name}`); console.log(`  ${String(e?.stack ?? e).split('\n').slice(0, 6).join('\n  ')}`); }
};
const script = (dir: string, name: string, body: string) => {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return f;
};
// a stand-in for the real docker: prints each argument on its own line
const echoDocker = script(path.join(tmp, 'real'), 'docker', 'for a in "$@"; do printf "%s\\n" "$a"; done');

await check('sizes parse in bytes, and anything else is not a size', () => {
  assert.equal(parseSize('4g'), 4 * GIB);
  assert.equal(parseSize('512M'), 512 * MIB);
  assert.equal(parseSize('1.5g'), 1.5 * GIB);
  assert.equal(parseSize('1024'), 1024);
  for (const s of ['', 'g', '-1g', '4gb', '4 g', 'lots']) assert.ok(Number.isNaN(parseSize(s)), s);
  assert.equal(gib(24 * MIB), '24 MiB', 'a small cap is not shown as 0.0 GiB');
  assert.equal(gib(4 * GIB), '4.0 GiB');
});

await check('MemAvailable is read from /proc/meminfo, in bytes', () => {
  assert.equal(memAvailable('MemTotal:       32000000 kB\nMemFree:         5000000 kB\nMemAvailable:   22000000 kB\n'), 22000000 * 1024);
  assert.equal(memAvailable('MemTotal: 1 kB\n'), null);
});

await check('cgroup headroom is the least any limited ancestor still allows', () => {
  const root = path.join(tmp, 'cg');
  const set = (rel: string, max: string, cur: string) => {
    const d = path.join(root, rel); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'memory.max'), `${max}\n`); fs.writeFileSync(path.join(d, 'memory.current'), `${cur}\n`);
  };
  set('user.slice', 'max', '999');
  set('user.slice/pane.scope', String(12 * GIB), String(1 * GIB)); // 11 GiB left
  set('user.slice/pane.scope/tools', String(10 * GIB), String(GIB / 2)); // 9.5 GiB left
  assert.equal(cgroupHeadroom('0::/user.slice/pane.scope/tools\n', root), 9.5 * GIB);
  set('user.slice/pane.scope', String(12 * GIB), String(11.5 * GIB)); // the parent is now the tighter one
  assert.equal(cgroupHeadroom('0::/user.slice/pane.scope/tools\n', root), GIB / 2);
  assert.equal(cgroupHeadroom('0::/user.slice\n', root), null, 'no limit anywhere');
  assert.equal(cgroupHeadroom('12:memory:/x\n', root), null, 'cgroup v1 is not read');
});

await check('the memory plan fits jobs on both the Docker and the host side, or refuses', () => {
  const base = { available: 22 * GIB, headroom: 9.5 * GIB, reserve: 4 * GIB, mem: 4 * GIB, heap: 1024 * MIB, containers: 1, want: 3 };
  const per = 4 * GIB + 1024 * MIB + NODE_OVERHEAD;
  assert.equal(memoryPlan(base).jobs, Math.min(3, Math.floor(18 * GIB / per)));
  assert.equal(memoryPlan({ ...base, want: 10 }).jobs, Math.floor(18 * GIB / per), 'MemAvailable bounds it');
  assert.equal(memoryPlan({ ...base, containers: 2, want: 10 }).jobs, Math.floor(18 * GIB / (8 * GIB + 1024 * MIB + NODE_OVERHEAD)), 'concurrent updates count two containers');
  assert.equal(memoryPlan({ ...base, headroom: 2 * GIB, want: 10 }).jobs, Math.floor(2 * GIB / (1024 * MIB + NODE_OVERHEAD)), 'the cgroup bounds the host side');
  assert.equal(memoryPlan({ ...base, available: 5 * GIB }).jobs, 0, 'nothing fits: refused');
  assert.equal(memoryPlan({ ...base, available: 2 * GIB }).jobs, 0, 'less than the reserve is never negative');
  assert.equal(memoryPlan({ ...base, headroom: null, want: 10 }).jobs, Math.floor(18 * GIB / per));
  assert.match(memoryPlan(base).why, /MemAvailable 22\.0 GiB − reserve 4\.0 GiB/);
});

await check('the wrapper caps `docker run` with no swap and its label, and passes every other command through', () => {
  const bin = path.join(tmp, 'shim1');
  fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'docker'), shimScript(echoDocker, 4 * GIB, 'abc/codegraph'), { mode: 0o755 });
  const run = (...a: string[]) => spawnSync(path.join(bin, 'docker'), a, { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  assert.deepEqual(run('run', '--rm', 'img', 'a b', '$HOME'),
    ['run', '--memory', String(4 * GIB), '--memory-swap', String(4 * GIB), '--label', `${LABEL}=abc/codegraph`, '--rm', 'img', 'a b', '$HOME']);
  assert.deepEqual(run('ps', 'run'), ['ps', 'run'], 'only a leading run is changed');
  assert.deepEqual(run('rm', '-f', 'x'), ['rm', '-f', 'x']);
  assert.throws(() => shimScript('docker', GIB, 'a/b'), /not usable/);
  assert.throws(() => shimScript("/x/it's/docker", GIB, 'a/b'), /not usable/);
  assert.throws(() => shimScript(echoDocker, GIB, "a/b' ; rm -rf ~"), /label not usable/);
  assert.throws(() => shimScript(echoDocker, MIB, 'a/b'), /at least 6m/);
});

await check('the sandbox\'s docker client resolves the wrapper from PATH, so every container it starts is capped', () => {
  const bin = path.join(tmp, 'shim2');
  fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'docker'), shimScript(echoDocker, GIB, 'abc/x'), { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved}`;
  try {
    // the same call lib/sandbox.ts makes: 'docker' by name, with dockerEnv() as the environment
    const r = spawnSync('docker', ['run', 'img'], { env: sandbox.dockerEnv(), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.split('\n').slice(0, 3), ['run', '--memory', String(GIB)]);
  } finally { process.env.PATH = saved; }
});

await check('the real docker is found by its real path, never the wrapper', () => {
  const shimDir = path.join(tmp, 'shim3'); script(shimDir, 'docker', 'exit 9');
  const linkDir = path.join(tmp, 'link'); fs.mkdirSync(linkDir); fs.symlinkSync(echoDocker, path.join(linkDir, 'docker'));
  assert.equal(findDocker([shimDir, linkDir].join(path.delimiter), shimDir), fs.realpathSync(echoDocker));
  assert.equal(findDocker([path.join(tmp, 'none'), shimDir].join(path.delimiter), shimDir), null);
});

await check('the queue never runs more than its jobs at once, starts them in order and keeps every result', async () => {
  const job = (subject: string, code: number): Job => ({
    subject, log: path.join(tmp, `${subject}.log`), env: process.env,
    argv: [process.execPath, '-e', `console.log('ran ${subject}'); setTimeout(() => process.exit(${code}), 150)`],
  });
  const seen: number[] = [];
  const res = await runQueue([job('a', 0), job('b', 1), job('c', 0), job('d', 2), job('e', 0)], 2, (n) => seen.push(n)).done;
  assert.equal(Math.max(...seen), 2, `running counts ${seen}`);
  assert.deepEqual(res.map((r) => [r.subject, r.status]), [['a', 0], ['b', 1], ['c', 0], ['d', 2], ['e', 0]]);
  assert.equal(fs.readFileSync(path.join(tmp, 'c.log'), 'utf8'), 'ran c\n');
  const bad = await runQueue([{ subject: 'z', log: path.join(tmp, 'z.log'), env: process.env, argv: [path.join(tmp, 'no-such-binary')] }, job('y', 0)], 1).done;
  assert.equal(bad[0].status, null); assert.match(bad[0].error, /ENOENT/);
  assert.equal(bad[1].status, 0, 'a job that cannot start does not stop the rest');
  const noLog = await runQueue([{ ...job('w', 0), log: path.join(tmp, 'missing-dir', 'w.log') }], 1).done;
  assert.match(noLog[0].error, /^log:/);
  assert.throws(() => runQueue([], 0), /at least 1/);
});

await check('a stop starts no more jobs and passes the signal to the running ones', async () => {
  const long = (subject: string): Job => ({ subject, log: path.join(tmp, `${subject}.log`), env: process.env, argv: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'] });
  const q = runQueue([long('s1'), long('s2'), long('s3')], 2);
  await new Promise((r) => setTimeout(r, 200));
  const t0 = Date.now();
  q.stop('SIGTERM');
  const res = await q.done;
  assert.ok(Date.now() - t0 < 10_000, 'the running jobs ended');
  assert.deepEqual(res.map((r) => r.signal), ['SIGTERM', 'SIGTERM', null]);
  assert.match(res[2].error, /not started/);
});

await check('the run exit is the worst job\'s: 0, 1 for drift, else 2', () => {
  const r = (status: number | null) => ({ subject: 's', status, signal: null, minutes: 0 });
  assert.equal(fleetExit([r(0), r(0)]), 0);
  assert.equal(fleetExit([r(0), r(1)]), 1);
  assert.equal(fleetExit([r(1), r(2)]), 2);
  assert.equal(fleetExit([r(0), r(null)]), 2, 'a job killed by a signal is not clean');
});

await check('out-of-memory events count for this run\'s subjects only, and a watch that stops reads unknown', async () => {
  const events = script(path.join(tmp, 'events'), 'docker', 'printf "run1/codegraph\\nother/codegraph\\nrun1/code-graph-rag\\nrun1/codegraph\\n"; exec sleep 30');
  const w = watchOoms('run1', events);
  for (let i = 0; i < 50 && (w.counts.get('codegraph') ?? 0) < 2; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(Object.fromEntries(w.counts), { codegraph: 2, 'code-graph-rag': 1 });
  w.stop();
  await new Promise((r) => w.child.once('exit', r));
  assert.equal(w.alive, true, 'stopped by us, so the counts are complete');
  const quits = script(path.join(tmp, 'quits'), 'docker', 'echo "cannot connect" >&2; exit 1');
  const q = watchOoms('run1', quits);
  await new Promise((r) => q.child.once('exit', r));
  await new Promise((r) => setImmediate(r));
  assert.equal(q.alive, false); assert.match(q.why, /cannot connect/);
});

await check('arguments the fleet owns, unknown subjects and a missing repository list are refused before anything runs', () => {
  const cli = (...a: string[]) => spawnSync(process.execPath, [FLEET, ...a], { encoding: 'utf8', env: { ...process.env, PATH: path.join(tmp, 'no-docker-here') } });
  for (const [a, re] of [
    [['dev', '--json', 'x.json'], /the fleet sets --json/],
    [['dev', '--subject', 'codegraph'], /the fleet sets --subject/],
    [['dev', '--resume'], /the fleet sets --resume/],
    [['--subjects', 'codegraph,nope', 'dev'], /not nope/],
    [['--subjects', 'codegraph,codegraph', 'dev'], /distinct/],
    [['--mem', '1m', 'dev'], /--mem/],
    [['--jobs', '0', 'dev'], /--jobs/],
    [[], /no sync-history arguments/],
  ] as [string[], RegExp][]) {
    const r = cli(...a);
    assert.equal(r.status, 2, `${a.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, re);
  }
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`sync-fleet: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
