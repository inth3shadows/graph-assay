#!/usr/bin/env node
// Hermetic tests for sync-fleet.ts (#289): the memory plan, the docker wrapper that caps each container, the
// job queue and the out-of-memory count. A stub stands in for docker; no container or tool runs.
import * as assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sandbox from '../lib/sandbox.ts';
import { cgroupHeadroom, descendants, DISTURB_HELPERS, parseTable, processTable, protectedPids, busyWith, envCache, nodeScript, reusedUnevaluated, settleLeftovers, stopFile, stopSet, stopTrees, survivors, STOP_SIGNALS, fleetExit, findDocker, gib, LABEL, makeJobs, memAvailable, memoryPlan, NODE_OVERHEAD, parseSize, PROBE, removeLeftovers, runQueue, shimScript, watchOoms, wrapperProblem, type Job } from './sync-fleet.ts';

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
const sleepFor = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Wait up to `ms` for `pid` to go; SIGKILL it if it has not (only pids these tests started), and say whether it went. */
const goneWithin = async (pid: number, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end && alive(pid);) await sleepFor(20);
  const gone = !alive(pid); if (!gone && pid > 1) process.kill(pid, 'SIGKILL'); return gone;
};
/** `p`, or null if it has not settled within `ms`: a stop that hangs is a failure, not a hung test run. */
const within = <T>(ms: number, p: Promise<T>) => Promise.race([p, sleepFor(ms).then(() => null)]);
/** Every job pid the tests start: killed if the run is cut short, so a failing stop test leaves nothing behind. */
const started = new Set<number>();
const track = (q: { pids: () => number[] }) => { for (const pid of q.pids()) started.add(pid); };
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.on(sig, () => { for (const pid of started) { if (pid > 1 && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } } process.exit(1); });
}
const readPid = async (f: string) => {
  for (let i = 0; i < 250 && !(fs.existsSync(f) && fs.readFileSync(f, 'utf8').trim()); i++) await sleepFor(20);
  const pid = Number(fs.readFileSync(f, 'utf8')); assert.ok(pid > 1, `pid file ${f}`); return pid;
};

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
  const base = { available: 22 * GIB, daemon: null, headroom: 9.5 * GIB, reserve: 4 * GIB, mem: 4 * GIB, heap: 1024 * MIB, containers: 1, helpers: 0, want: 3 };
  const per = 4 * GIB + 1024 * MIB + NODE_OVERHEAD;
  assert.equal(memoryPlan(base).jobs, Math.min(3, Math.floor(18 * GIB / per)));
  assert.equal(memoryPlan({ ...base, want: 10 }).jobs, Math.floor(18 * GIB / per), 'MemAvailable bounds it');
  assert.equal(memoryPlan({ ...base, containers: 2, want: 10 }).jobs, Math.floor(18 * GIB / (8 * GIB + 1024 * MIB + NODE_OVERHEAD)), 'concurrent updates count two containers');
  const small = { ...base, mem: 512 * MIB, heap: 256 * MIB, headroom: null, want: 100 }; // 1 GiB a job before helpers
  assert.equal(memoryPlan(small).jobs, 18);
  assert.equal(memoryPlan({ ...small, helpers: DISTURB_HELPERS }).jobs, 12, 'a disturbance\'s driver and supervisor count');
  assert.equal(memoryPlan({ ...base, headroom: 2 * GIB, want: 10 }).jobs, Math.floor(2 * GIB / (1024 * MIB + NODE_OVERHEAD)), 'the cgroup bounds the host side');
  assert.equal(memoryPlan({ ...base, available: 5 * GIB }).jobs, 0, 'nothing fits: refused');
  assert.equal(memoryPlan({ ...base, available: 2 * GIB }).jobs, 0, 'less than the reserve is never negative');
  assert.equal(memoryPlan({ ...base, headroom: null, want: 10 }).jobs, Math.floor(18 * GIB / per));
  assert.match(memoryPlan(base).why, /free 22\.0 GiB − reserve 4\.0 GiB/);
  // Docker in a VM: the jobs' processes fit this host's free memory, the containers the VM's
  const vm = { ...base, daemon: 12 * GIB, mem: 2 * GIB, headroom: null };
  assert.equal(memoryPlan({ ...vm, available: 3 * GIB }).jobs, 0, 'a host with 3 GiB free and a 4 GiB reserve runs nothing, however big the VM');
  assert.equal(memoryPlan({ ...vm, available: 3 * GIB, reserve: 0 }).jobs, 2, 'host side: 3 GiB / 1.25 GiB');
  assert.equal(memoryPlan({ ...vm, available: 30 * GIB, daemon: 4 * GIB, reserve: 0 }).jobs, 2, 'Docker side: 4 GiB / 2 GiB');
});

await check('the wrapper caps `docker run` with no swap and its label, and passes every other command through', () => {
  const bin = path.join(tmp, 'shim1');
  const stop = path.join(tmp, 'shim1-STOP');
  fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'docker'), shimScript(echoDocker, 4 * GIB, 'abc/codegraph', stop), { mode: 0o755 });
  const run = (...a: string[]) => spawnSync(path.join(bin, 'docker'), a, { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  assert.deepEqual(run('run', '--rm', 'img', 'a b', '$HOME'),
    ['run', '--memory', String(4 * GIB), '--memory-swap', String(4 * GIB), '--label', `${LABEL}=abc/codegraph`, '--rm', 'img', 'a b', '$HOME']);
  assert.deepEqual(run('ps', 'run'), ['ps', 'run'], 'only a leading run is changed');
  assert.deepEqual(run(PROBE), ['abc/codegraph'], 'the probe is answered by the wrapper, never passed on');
  fs.writeFileSync(stop, '');
  const refused = spawnSync(path.join(bin, 'docker'), ['run', 'img'], { encoding: 'utf8' });
  assert.equal(refused.status, 125, 'after a stop, no container starts, whoever asks');
  assert.equal(refused.stdout, ''); assert.match(refused.stderr, /stopped, no new container/);
  assert.deepEqual(run('rm', '-f', 'x'), ['rm', '-f', 'x'], 'removal still works after a stop');
  assert.throws(() => shimScript(echoDocker, GIB, 'a/b', 'STOP'), /stop file not usable/);
  assert.throws(() => shimScript('docker', GIB, 'a/b', '/s'), /not usable/);
  assert.throws(() => shimScript("/x/it's/docker", GIB, 'a/b', '/s'), /not usable/);
  assert.throws(() => shimScript(echoDocker, GIB, "a/b' ; rm -rf ~", '/s'), /label not usable/);
  assert.throws(() => shimScript(echoDocker, MIB, 'a/b', '/s'), /at least 6m/);
});

await check('the sandbox\'s docker client resolves the wrapper from PATH, so every container it starts is capped', () => {
  const bin = path.join(tmp, 'shim2');
  fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'docker'), shimScript(echoDocker, GIB, 'abc/x', path.join(tmp, 'no-stop')), { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved}`;
  try {
    // the docker that lib/sandbox.ts starts: the first on this PATH, with dockerEnv() as the environment
    const r = spawnSync('docker', ['run', 'img'], { env: sandbox.dockerEnv(), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.split('\n').slice(0, 3), ['run', '--memory', String(GIB)]);
  } finally { process.env.PATH = saved; }
});

await check('the real docker is found by the path it is called by, never the wrapper', () => {
  const shimDir = path.join(tmp, 'shim3'); script(shimDir, 'docker', 'exit 9');
  const linkDir = path.join(tmp, 'link'); fs.mkdirSync(linkDir); fs.symlinkSync(echoDocker, path.join(linkDir, 'docker'));
  // the link itself, not its target: a snap's docker link runs `snap`, which reads the name it was called by
  assert.equal(findDocker([shimDir, linkDir].join(path.delimiter), shimDir), path.join(linkDir, 'docker'));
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

await check('jobs stay in the fleet\'s process group, so a terminal\'s hangup or a `timeout` reaches them too', async () => {
  const pidFile = path.join(tmp, 'job.pgid');
  const job: Job = { subject: 'g', log: path.join(tmp, 'g.log'), env: process.env, argv: ['/bin/sh', '-c', `ps -o pgid= -p $$ > ${pidFile}`] };
  await runQueue([job], 1).done;
  const ours = spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim();
  assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), ours);
  assert.deepEqual([...STOP_SIGNALS].sort(), ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM']);
});

await check('the stop set: descendants first, never pid 1, the fleet or its ancestors, and only the same process', () => {
  const t = parseTable([
    '  1     0 Mon Dec 14 10:00:00 2026', ' 50     1 Mon Dec 14 10:00:01 2026', ' 60    50 Mon Dec 14 10:00:02 2026',
    ' 10    60 Mon Dec 14 10:00:03 2026', ' 11    10 Mon Dec 14 10:00:04 2026', ' 12    11 Mon Dec 14 10:00:05 2026',
    ' 13    10 Mon Dec 14 10:00:06 2026', ' 20     1 Mon Dec 14 10:00:07 2026', 'garbage',
  ].join('\n'));
  assert.deepEqual(descendants(10, t), [12, 11, 13]);
  assert.deepEqual(descendants(99, t), []);
  assert.deepEqual([...protectedPids(t, 60)].sort((a, b) => a - b), [0, 1, 50, 60], 'pid 1, the fleet and every ancestor');
  // the fleet is 60: a root that is pid 1, the fleet or an ancestor is never in the set, nor are their other trees
  assert.deepEqual(stopSet([1, 60, 50, 10], t, 60).map((p) => p.pid), [12, 11, 13, 10]);
  assert.deepEqual(stopSet([1], t, 99), [], 'pid 1 is never walked, whoever the fleet is');
  assert.deepEqual(stopSet([10], t, 60)[0], { pid: 12, start: 'Mon Dec 14 10:00:05 2026' });
  const later = parseTable([' 12    11 Mon Dec 14 11:30:00 2026', ' 11    10 Mon Dec 14 10:00:04 2026'].join('\n'));
  assert.deepEqual(survivors(stopSet([10], t, 60), later).map((p) => p.pid), [11], 'pid 12 is another process now: never signalled');
});

await check('start times read the same whatever time zone the fleet runs in', () => {
  const saved = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Tokyo'; const tokyo = processTable()?.get(process.pid)?.start;
    process.env.TZ = 'America/Chicago'; const chicago = processTable()?.get(process.pid)?.start;
    assert.ok(tokyo); assert.equal(tokyo, chicago);
  } finally { if (saved == null) delete process.env.TZ; else process.env.TZ = saved; }
});

await check('a stop reaches every process of a job, also those a dying parent would leave behind', async () => {
  const pidFile = path.join(tmp, 'tree.pid');
  // sync-history's shape: a node process whose child (`docker run`) does not die with it
  const job: Job = { subject: 't', log: path.join(tmp, 't.log'), env: process.env,
    argv: ['/bin/sh', '-c', `sh -c 'echo $$ > ${pidFile}; exec sleep 30' & wait`] };
  const q = runQueue([job], 1);
  track(q);
  const grandchild = await readPid(pidFile);
  q.stop();
  const r = await stopTrees(() => q.pids(), 60_000);
  await q.done;
  assert.ok(await goneWithin(grandchild, 2000), 'the job\'s child outlived the stop');
  assert.deepEqual(r, { killed: 0 }, 'all went on the first signal');
  assert.deepEqual(await stopTrees(() => [], 100, 10), { killed: 0 }, 'nothing to do is not an error');
});

await check('a job that ignores the stop is killed after the grace period and reads stopped, never clean', async () => {
  const job: Job = { subject: 'deaf', log: path.join(tmp, 'deaf.log'), env: process.env, argv: ['/bin/sh', '-c', 'trap "" TERM INT; exec sleep 20'] };
  const q = runQueue([job], 1);
  track(q);
  await sleepFor(200);
  const t0 = Date.now();
  q.stop();
  const r = await stopTrees(() => q.pids(), 300, 20);
  const [res] = await q.done;
  assert.ok(Date.now() - t0 >= 300, 'SIGKILL waits for the grace period');
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  assert.equal(r.killed, 1);
  assert.equal(res.signal, 'SIGKILL'); assert.equal(res.stopped, true);
  assert.equal(fleetExit([{ ...res, status: 0, signal: null, oomKills: 0 }]), 2, 'a stopped job that exits 0 is still not clean');
});

await check('a process that ignores the stop is killed after the grace even when its parent has died', async () => {
  const pidFile = path.join(tmp, 'orphan.pid');
  const job: Job = { subject: 'orph', log: path.join(tmp, 'orph.log'), env: process.env,
    argv: ['/bin/sh', '-c', `sh -c 'trap "" TERM; echo $$ > ${pidFile}; exec sleep 30' & wait`] };
  const q = runQueue([job], 1);
  track(q);
  const deaf = await readPid(pidFile);
  q.stop();
  const r = await stopTrees(() => q.pids(), 400, 20);
  await q.done;
  assert.equal(r.killed, 1);
  assert.ok(await goneWithin(deaf, 2000), 'an orphan that ignored SIGTERM outlived the grace');
});

await check('what a stopping job starts after the signal is stopped too', async () => {
  const pidFile = path.join(tmp, 'born.pid');
  // a job that answers SIGTERM by starting another process, and keeps running
  const job: Job = { subject: 'born', log: path.join(tmp, 'born.log'), env: process.env,
    argv: ['/bin/sh', '-c', `trap 'sleep 30 >/dev/null 2>&1 & echo $! > ${pidFile}' TERM; while :; do sleep 0.05; done`] };
  const q = runQueue([job], 1);
  track(q);
  await sleepFor(200);
  q.stop();
  const stopping = stopTrees(() => q.pids(), 1500, 20);
  const born = await readPid(pidFile);
  await stopping; await q.done;
  assert.ok(await goneWithin(born, 2000), 'a process born during the stop outlived it');
});

await check('a stop sends SIGTERM once, never the signal the fleet got, and nothing to what starts during it but SIGKILL at the grace', async () => {
  const seen = path.join(tmp, 'seen.txt'); const pidFile = path.join(tmp, 'clean.pid'); const cleaned = path.join(tmp, 'cleaned.txt');
  // a supervisor that records each signal, and on SIGTERM starts its cleanup: a process that a second signal would cut short
  const cleanup = path.join(tmp, 'cleanup.sh');
  fs.writeFileSync(cleanup, `trap 'echo signalled > ${cleaned}' TERM INT HUP\necho $$ > ${pidFile}\nwhile :; do sleep 0.05; done\n`);
  const job: Job = { subject: 'once', log: path.join(tmp, 'once.log'), env: process.env,
    argv: ['/bin/sh', '-c', `trap 'echo INT >> ${seen}' INT; trap 'echo HUP >> ${seen}' HUP; trap 'echo TERM >> ${seen}; /bin/sh ${cleanup} &' TERM; while :; do sleep 0.05; done`] };
  const q = runQueue([job], 1);
  track(q);
  await sleepFor(200);
  q.stop();
  const t0 = Date.now();
  const stopping = stopTrees(() => q.pids(), 800, 20);
  const clean = await readPid(pidFile);
  const r = await stopping; await q.done;
  assert.ok(Date.now() - t0 >= 700, 'the grace ran its course');
  assert.equal(fs.readFileSync(seen, 'utf8'), 'TERM\n', 'the job got SIGTERM once and nothing else');
  assert.ok(!fs.existsSync(cleaned), 'the cleanup started during the stop was signalled before the grace');
  assert.ok(await goneWithin(clean, 2000), 'the cleanup outlived the grace');
  assert.ok(r.killed >= 2, `the job and its cleanup were killed at the grace: ${r.killed}`);
});

await check('a stop starts no more jobs, and the running ones read stopped', async () => {
  const long = (subject: string): Job => ({ subject, log: path.join(tmp, `${subject}.log`), env: process.env, argv: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'] });
  const q = runQueue([long('s1'), long('s2'), long('s3')], 2);
  track(q);
  await sleepFor(200);
  const t0 = Date.now();
  q.stop();
  await stopTrees(() => q.pids(), 10_000, 20);
  const res = await q.done;
  assert.ok(Date.now() - t0 < 10_000, 'the running jobs ended');
  assert.deepEqual(res.map((r) => r.signal), ['SIGTERM', 'SIGTERM', null]);
  assert.deepEqual(res.map((r) => r.stopped ?? false), [true, true, false]);
  assert.match(res[2].error, /not started/);
});

await check('what an orphan of a stopped job starts during the stop is stopped too', async () => {
  const pidFile = path.join(tmp, 'born2.pid'); const orphanFile = path.join(tmp, 'orph2.pid');
  // the job's root dies on SIGTERM; its child ignores it and answers by starting another process
  const inner = `trap "sleep 30 >/dev/null 2>&1 & echo \\$! > ${pidFile}" TERM; echo $$ > ${orphanFile}; while :; do sleep 0.05; done`;
  const job: Job = { subject: 'orph2', log: path.join(tmp, 'orph2.log'), env: process.env, argv: ['/bin/sh', '-c', `sh -c '${inner}' & wait`] };
  const q = runQueue([job], 1);
  track(q);
  const orphan = await readPid(orphanFile);
  q.stop();
  const stopping = stopTrees(() => q.pids(), 1500, 20);
  const born = await readPid(pidFile);
  await stopping; await q.done;
  assert.ok(await goneWithin(orphan, 2000), 'the orphan outlived the grace');
  assert.ok(await goneWithin(born, 2000), 'what the orphan started during the stop outlived it');
});

/** Run `fn` with a `ps` first on PATH that works `works` times (counted in `dir`), then fails. */
const withFailingPs = async <T>(dir: string, works: number, fn: () => Promise<T>) => {
  const real = spawnSync('/bin/sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim();
  const n = path.join(dir, 'n');
  script(dir, 'ps', `c=$(cat ${n} 2>/dev/null || echo 0); echo $((c+1)) > ${n}; [ $c -lt ${works} ] && exec ${real} "$@"; echo "ps: broken" >&2; exit 1`);
  const saved = process.env.PATH; process.env.PATH = `${dir}${path.delimiter}${saved}`;
  try { return await fn(); } finally { process.env.PATH = saved; }
};

await check('without ps, a stop still signals the jobs it started, and kills them after the grace', async () => {
  const job: Job = { subject: 'nops', log: path.join(tmp, 'nops.log'), env: process.env, argv: ['/bin/sh', '-c', 'trap "" TERM INT; exec sleep 20'] };
  const q = runQueue([job], 1);
  track(q);
  await sleepFor(200);
  track(q); const [pid] = q.pids();
  q.stop();
  const r = await withFailingPs(path.join(tmp, 'ps-never'), 0, () => within(5000, stopTrees(() => q.pids(), 300, 20)));
  const done = await within(3000, q.done);
  if (alive(pid)) process.kill(pid, 'SIGKILL');
  assert.ok(r, 'the stop never ended'); assert.ok(done, 'the job outlived the stop');
  assert.equal(done[0].signal, 'SIGKILL'); assert.match(r.error, /ps failed/);
});

await check('a stop whose ps fails part way still ends, and kills the jobs after the grace', async () => {
  const job: Job = { subject: 'psgone', log: path.join(tmp, 'psgone.log'), env: process.env, argv: ['/bin/sh', '-c', 'trap "" TERM INT; exec sleep 20'] };
  const q = runQueue([job], 1);
  track(q);
  await sleepFor(200);
  track(q); const [pid] = q.pids();
  q.stop();
  const r = await withFailingPs(path.join(tmp, 'ps-once'), 1, () => within(5000, stopTrees(() => q.pids(), 300, 20)));
  const done = await within(3000, q.done);
  if (alive(pid)) process.kill(pid, 'SIGKILL');
  assert.ok(r, 'the stop never ended'); assert.ok(done, 'the job outlived the stop');
  assert.equal(done[0].signal, 'SIGKILL'); assert.match(r.error, /ps failed during the stop/);
});

await check('a fleet refuses to start only beside a sync-history with one of its jobs\' history caches, whatever its --out', () => {
  const listing = [
    '  101 /usr/bin/node --max-old-space-size=1024 /r/differential/sync-history.ts --subject codegraph default ky --log /o/codegraph.jsonl',
    '  102 node /r/differential/sync-history.ts --subject code-graph-rag default ky --log /elsewhere/code-graph-rag.jsonl',
    '  103 node differential/sync-history.ts default ky',
    '  104 vim differential/sync-history.ts',
    '  105 git log -- differential/sync-history.ts',
    '  106 node /r/differential/sync-history.ts.bak --subject codegraph',
    '  107 node -e x /r/differential/sync-history.ts --subject codegraph --log /o/codegraph.jsonl',
    '  108 node /r/differential/sync-history.ts --subject code-review-graph default ky --log /o/code-review-graph.jsonl',
    '  109 node /r/differential/sync-history.ts --subject codegraph default ky --log /o/codegraph.jsonl',
    '  110 node /r/differential/sync-history.ts --subject codegraph default ky --log /o/mine.jsonl',
  ].join('\n');
  const ids = (l: string[]) => l.map((x) => x.split(' ')[0]);
  // read environments: only the fleet's own cache for one of the run's subjects counts
  const env = new Map<number, string | null>([[101, '/c/fleet/codegraph'], [102, '/c/fleet/code-graph-rag/'], [103, null], [104, '/c/fleet/codegraph'],
    [105, '/c/fleet/codegraph'], [106, '/c/fleet/codegraph'], [107, '/c/fleet/codegraph'], [108, '/c/fleet/code-review-graph'], [109, '/c/sync-history'], [110, null]]);
  assert.deepEqual(ids(busyWith(['codegraph', 'code-graph-rag'], listing, '/c', (pid) => env.get(pid))), ['101', '102']);
  assert.deepEqual(ids(busyWith(['code-review-graph'], listing, '/c', (pid) => env.get(pid))), ['108']);
  // unreadable environments: a fleet job's own command line counts
  assert.deepEqual(ids(busyWith(['codegraph', 'code-graph-rag'], listing, '/c', () => undefined)), ['101', '102', '109']);
  assert.deepEqual(busyWith(['codegraph'], '', '/c'), []);
  assert.equal(nodeScript(['/usr/bin/node', '--max-old-space-size=1024', '/r/s.ts', '--x']), '/r/s.ts');
  assert.equal(nodeScript(['vim', '/r/s.ts']), null);
  assert.equal(envCache(process.pid), process.env.ORACLE_CACHE ?? null, 'this process\'s own environment reads back');
});

await check('a resume that reused windows not evaluated is found in the part of the job log this run wrote', () => {
  const log = path.join(tmp, 'reused.log');
  const line = `${log}: 2 logged window(s) with a step not evaluated, reused: --retry runs them again\n`;
  fs.writeFileSync(log, line);
  const from = fs.statSync(log).size;
  assert.equal(reusedUnevaluated(log, from), false, 'an earlier run\'s warning is not this run\'s');
  fs.appendFileSync(log, `${'other output '.repeat(40)}\n`); // longer than the earlier warning
  assert.equal(reusedUnevaluated(log, from), false);
  fs.appendFileSync(log, line);
  assert.equal(reusedUnevaluated(log, from), true);
  assert.equal(reusedUnevaluated(path.join(tmp, 'no-such.log'), 0), false);
});

await check('the run exit is the worst job\'s: 0, 1 for drift, else 2; a cap kill or an unknown count is 2', () => {
  const r = (status: number | null, oomKills: number | null = 0) => ({ subject: 's', status, signal: null, minutes: 0, oomKills });
  assert.equal(fleetExit([r(0), r(0)]), 0);
  assert.equal(fleetExit([r(0), r(1)]), 1);
  assert.equal(fleetExit([r(1), r(2)]), 2);
  assert.equal(fleetExit([r(0), r(null)]), 2, 'a job killed by a signal is not clean');
  assert.equal(fleetExit([r(0), r(0, 1)]), 2, 'a tool that survived its child\'s kill still exited 0');
  assert.equal(fleetExit([r(0, null), r(0, null)]), 2, 'an unknown count is not a clean run');
});

await check('out-of-memory events count for this run\'s subjects only, and a watch that stops reads unknown', async () => {
  const events = script(path.join(tmp, 'events'), 'docker', 'printf "oom run1/codegraph\\noom other/codegraph\\ncreate other/x\\noom run1/code-graph-rag\\noom run1/codegraph\\n"; exec sleep 30');
  const w = watchOoms('run1', events);
  for (let i = 0; i < 50 && (w.counts.get('codegraph') ?? 0) < 2; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(Object.fromEntries(w.counts), { codegraph: 2, 'code-graph-rag': 1 });
  assert.equal(w.lastCreate, 0, 'another run\'s create is not this run\'s');
  w.stop();
  await new Promise((r) => w.child.once('exit', r));
  assert.equal(w.alive, true, 'stopped by us, so the counts are complete');
  const created = script(path.join(tmp, 'events-create'), 'docker', 'printf "create run1/codegraph\\n"; exec sleep 30');
  const c = watchOoms('run1', created);
  for (let i = 0; i < 100 && !c.lastCreate; i++) await sleepFor(20);
  assert.ok(c.lastCreate > 0, 'a create of this run is seen'); assert.equal(c.counts.size, 0);
  c.stop();
  const quits = script(path.join(tmp, 'quits'), 'docker', 'echo "cannot connect" >&2; exit 1');
  const q = watchOoms('run1', quits);
  await new Promise((r) => q.child.once('close', r));
  assert.equal(q.alive, false); assert.equal(q.why, 'cannot connect');
});

await check('a watch that stops has one reason: how it exited, until what docker said arrives (#329)', async () => {
  // each stub holds back until the test creates its file, or is gone, so no step depends on how fast the machine is
  const held = (name: string) => `until [ -e '${path.join(tmp, name)}' ] || ! kill -0 ${process.pid} 2>/dev/null; do sleep 0.02; done`;
  const go = (name: string) => fs.writeFileSync(path.join(tmp, name), '');
  const late = watchOoms('run1', script(path.join(tmp, 'late'), 'docker', `(${held('late-go')}; echo "cannot connect" >&2) &\nexit 1`));
  const closed = new Promise((r) => late.child.once('close', r));
  await new Promise((r) => late.child.once('exit', r));
  assert.equal(late.alive, false); assert.equal(late.why, 'docker events exited 1');
  go('late-go'); await closed; assert.equal(late.why, 'cannot connect');
  const silent = watchOoms('run1', script(path.join(tmp, 'silent'), 'docker', 'exit 3'));
  await new Promise((r) => silent.child.once('close', r)); assert.equal(silent.why, 'docker events exited 3');
  const killed = watchOoms('run1', script(path.join(tmp, 'killed'), 'docker', held('killed-go')));
  killed.child.kill('SIGKILL');
  await new Promise((r) => killed.child.once('exit', r)); go('killed-go');
  assert.equal(killed.alive, false); assert.equal(killed.why, 'docker events exited SIGKILL');
});

await check('the out-of-memory watch runs in its own process group, out of reach of a Ctrl-C meant for the jobs', async () => {
  const events = script(path.join(tmp, 'events2'), 'docker', 'exec sleep 30');
  const w = watchOoms('r', events);
  await new Promise((r) => setTimeout(r, 100));
  const pgid = spawnSync('ps', ['-o', 'pgid=', '-p', String(w.child.pid)], { encoding: 'utf8' }).stdout.trim();
  assert.equal(pgid, String(w.child.pid));
  w.stop();
});

await check('the out-of-memory watch ends when the fleet dies, even by SIGKILL', async () => {
  const pidFile = path.join(tmp, 'events.pid');
  const events = script(path.join(tmp, 'events3'), 'docker', `echo $$ > ${pidFile}; exec sleep 30`);
  const lib = new URL('./sync-fleet.ts', import.meta.url).href;
  const fleet = spawnSync('/bin/sh', ['-c', `"$0" -e 'import(process.argv[1]).then((m) => { m.watchOoms("r", process.argv[2]); setTimeout(() => {}, 60000); })' '${lib}' '${events}' >/dev/null 2>&1 & echo $!`, process.execPath], { encoding: 'utf8' });
  const fleetPid = Number(fleet.stdout.trim());
  for (let i = 0; i < 200 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 25));
  const watcher = Number(fs.readFileSync(pidFile, 'utf8'));
  process.kill(fleetPid, 'SIGKILL');
  let gone = false;
  for (let i = 0; i < 200 && !gone; i++) { try { process.kill(watcher, 0); await new Promise((r) => setTimeout(r, 25)); } catch { gone = true; } }
  if (!gone) process.kill(watcher, 'SIGKILL');
  assert.ok(gone, 'docker events outlived the fleet');
});

await check('containers this run left behind are removed, and no other run\'s', () => {
  const dir = path.join(tmp, 'leftovers'); const rmLog = path.join(dir, 'rm.txt');
  const docker = script(dir, 'docker', `case "$1" in
  ps) printf "c1 run1/codegraph\\nc2 other/codegraph\\nc3 run1/code-graph-rag\\nc4\\n";;
  rm) shift; echo "$@" > ${rmLog};;
esac`);
  assert.deepEqual(removeLeftovers('run1', docker), { removed: 2 });
  const pg = path.join(dir, 'pgid.txt');
  const own = script(path.join(tmp, 'leftovers6'), 'docker', `ps -o pgid= -p $$ > ${pg}; case "$1" in ps) printf "c1 run1/x\\n";; esac`);
  removeLeftovers('run1', own);
  const ours = spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim();
  assert.notEqual(fs.readFileSync(pg, 'utf8').trim(), ours, 'the removal runs out of reach of a second Ctrl-C');
  assert.equal(fs.readFileSync(rmLog, 'utf8').trim(), '-f -- c1 c3');
  const none = script(path.join(tmp, 'leftovers2'), 'docker', 'case "$1" in ps) printf "c2 other/x\\n";; rm) exit 7;; esac');
  assert.deepEqual(removeLeftovers('run1', none), { removed: 0 });
  const racing = script(path.join(tmp, 'leftovers4'), 'docker', `case "$1" in
  ps) printf "c1 run1/codegraph\\nc3 run1/x\\n";;
  rm) echo "Error response from daemon: removal of container c1 is already in progress" >&2; echo "Error response from daemon: No such container: c3" >&2; exit 1;;
esac`);
  assert.deepEqual(removeLeftovers('run1', racing), { removed: 2 }, 'a container its own --rm is already removing is not an error');
  const rmFails = script(path.join(tmp, 'leftovers5'), 'docker', `case "$1" in ps) printf "c1 run1/codegraph\\n";; rm) echo "permission denied" >&2; exit 1;; esac`);
  assert.match(removeLeftovers('run1', rmFails).error, /permission denied/);
  const broken = script(path.join(tmp, 'leftovers3'), 'docker', 'echo "daemon down" >&2; exit 1');
  assert.match(removeLeftovers('run1', broken).error, /daemon down/);
});

await check('after the jobs end, removal goes on until two listings in a row are empty, or reports what is left', async () => {
  const dir = path.join(tmp, 'settle'); const count = path.join(dir, 'n');
  // the first listing finds nothing, a container appears on the second (it was still being created), then none
  const docker = script(dir, 'docker', `n=$(cat ${count} 2>/dev/null || echo 0); case "$1" in
  ps) n=$((n+1)); echo $n > ${count}; [ $n -eq 2 ] && echo "c9 run1/codegraph"; true;;
  rm) ;;
esac`);
  assert.deepEqual(await settleLeftovers('run1', docker, { deadlineMs: 5000, pauseMs: 10, quietMs: 0 }), { removed: 1 });
  assert.equal(fs.readFileSync(count, 'utf8').trim(), '4', 'empty, found, then two empty listings');
  const stuck = script(path.join(tmp, 'settle2'), 'docker', 'case "$1" in ps) echo "c1 run1/x";; rm) ;; esac');
  const r = await settleLeftovers('run1', stuck, { deadlineMs: 100, pauseMs: 10 });
  assert.match(r.error, /still listed/);
  const empty = script(path.join(tmp, 'settle3'), 'docker', 'true');
  let t0 = Date.now();
  assert.deepEqual(await settleLeftovers('run1', empty, { pauseMs: 10, quietMs: 300, since: t0 }), { removed: 0 });
  assert.ok(Date.now() - t0 >= 300, 'not over before the gate has been closed for the quiet time');
  // a create seen inside the quiet time after the gate closed (a killed client's request still reaching the daemon)
  t0 = Date.now(); const created = t0 + 150;
  await settleLeftovers('run1', empty, { pauseMs: 10, quietMs: 300, since: t0, lastCreate: () => (Date.now() >= created ? created : 0) });
  assert.ok(Date.now() - t0 >= 450, 'a container created late keeps the settle going for the quiet time after it');
  const row = { subject: 's', status: 0, signal: null, minutes: 0, oomKills: 0 };
  assert.equal(fleetExit([row], false), 2, 'containers that could not be removed are not a clean run');
  assert.equal(fleetExit([row], true), 0);
});

await check('each job gets its wrapper first on PATH, its own history cache, Docker isolation, --resume only over a log and --retry only when asked', () => {
  const out = path.join(tmp, 'jobs-out'); fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'codegraph.jsonl'), '');
  const spec = { subjects: ['codegraph', 'code-graph-rag'], args: ['ky', '--steps', '1'], out, runId: 'r1', mem: GIB, heapMiB: 512, realDocker: echoDocker, pathVar: '/usr/bin:/bin', cacheRoot: '/cache', retry: true };
  const [cg, cgr] = makeJobs(spec);
  assert.equal(cg.env.PATH, `${path.join(out, '.bin', 'r1', 'codegraph')}${path.delimiter}/usr/bin:/bin`);
  assert.equal(cg.env.ORACLE_CACHE, path.join('/cache', 'fleet', 'codegraph'));
  assert.equal(cgr.env.ORACLE_CACHE, path.join('/cache', 'fleet', 'code-graph-rag'));
  assert.equal(cg.env.GRAPH_ASSAY_ISOLATION, 'docker');
  assert.deepEqual(cg.argv.slice(1, 2), ['--max-old-space-size=512']);
  assert.deepEqual(cg.argv.slice(3), ['--subject', 'codegraph', 'default', 'ky', '--steps', '1', '--json', path.join(out, 'codegraph.json'), '--log', path.join(out, 'codegraph.jsonl'), '--resume', '--retry']);
  assert.ok(!cgr.argv.includes('--resume') && !cgr.argv.includes('--retry'), 'no log yet: sync-history refuses --retry without --resume');
  const [plain] = makeJobs({ ...spec, runId: 'r2', retry: false });
  assert.deepEqual(plain.argv.slice(-2), [path.join(out, 'codegraph.jsonl'), '--resume'], 'without --retry a resume keeps the windows not evaluated');
  assert.equal(wrapperProblem(cg), null, 'docker resolves to the wrapper');
  assert.match(fs.readFileSync(path.join(out, '.bin', 'r1', 'codegraph', 'docker'), 'utf8'), new RegExp(`-e '${stopFile(out, 'r1')}'`), 'the wrapper watches the run\'s stop file');
});

await check('a wrapper that cannot run, or a PATH entry a delimiter split, is caught before any job starts', () => {
  const out = path.join(tmp, 'noexec-out'); fs.mkdirSync(out);
  const real = path.dirname(echoDocker);
  const [job] = makeJobs({ subjects: ['codegraph'], args: ['ky'], out, runId: 'r3', mem: GIB, heapMiB: 512, realDocker: echoDocker, pathVar: real, cacheRoot: '/cache' });
  assert.equal(wrapperProblem(job), null);
  fs.chmodSync(path.join(out, '.bin', 'r3', 'codegraph', 'docker'), 0o644); // as on a noexec mount: the lookup skips it
  assert.match(wrapperProblem(job), /does not resolve to the fleet's wrapper/);
  const split = { ...job, env: { ...job.env, PATH: `${path.join(tmp, 'a')}:b/.bin${path.delimiter}${real}` } };
  assert.match(wrapperProblem(split), /does not resolve/);
});

await check('arguments the fleet owns, unknown subjects and a missing repository list are refused before anything runs', () => {
  const cli = (...a: string[]) => spawnSync(process.execPath, [FLEET, ...a], { encoding: 'utf8', env: { ...process.env, PATH: path.join(tmp, 'no-docker-here') } });
  for (const [a, re] of [
    [['dev', '--json', 'x.json'], /the fleet sets --json/],
    [['dev', '--subject', 'codegraph'], /the fleet sets --subject/],
    [['dev', '--resume'], /the fleet sets --resume/],
    [['--retry'], /no sync-history arguments/],
    [['--subjects', 'codegraph,nope', 'dev'], /not nope/],
    [['--subjects', 'codegraph,codegraph', 'dev'], /distinct/],
    [['--mem', '1m', 'dev'], /--mem/],
    [['--jobs', '0', 'dev'], /--jobs/],
    [[], /no sync-history arguments/],
    [['--subjects', 'codegraph,codebase-memory-mcp', 'dev', '--disturb', 'concurrent'], /^codebase-memory-mcp has no concurrent mode here: /m],
  ] as [string[], RegExp][]) {
    const r = cli(...a);
    assert.equal(r.status, 2, `${a.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, re);
  }
});

await check('setup refusals exit 2 and start nothing: a Docker that cannot cap, no job fitting, an --out with a delimiter or that cannot be made', () => {
  const capable = path.join(tmp, 'docker-ok'); script(capable, 'docker', `case "$1" in info) echo "true true ${64 * GIB}";; *) exit 1;; esac`);
  const unable = path.join(tmp, 'docker-no'); script(unable, 'docker', 'case "$1" in info) echo "false true 0";; *) exit 1;; esac');
  // its own history cache root, so no real run on this machine, nor another checkout's tests, is ever in the way
  const cacheRoot = path.join(tmp, 'cache');
  const cli = (dir: string, ...a: string[]) => spawnSync(process.execPath, [FLEET, ...a], { encoding: 'utf8', env: { ...process.env, ORACLE_CACHE: cacheRoot, PATH: `${dir}${path.delimiter}/usr/bin:/bin` } });
  const fresh = path.join(tmp, 'never-made');
  let r = cli(unable, '--out', fresh, 'ky');
  assert.equal(r.status, 2); assert.match(r.stderr, /cannot cap memory/);
  // a sync-history of a fleet killed outright, with this run's codegraph cache, writing to another run's --out:
  // one process with no child, so nothing outlives the test
  const busy = path.join(tmp, 'busy-out');
  const fake = path.join(tmp, 'fake', 'sync-history.ts'); fs.mkdirSync(path.dirname(fake), { recursive: true });
  fs.writeFileSync(fake, 'setTimeout(() => {}, 30000);\n');
  const writer = spawn(process.execPath, [fake, '--subject', 'codegraph', 'default', 'ky', '--log', path.join(tmp, 'other-run', 'x.jsonl')],
    { stdio: 'ignore', env: { ...process.env, ORACLE_CACHE: path.join(cacheRoot, 'fleet', 'codegraph') } });
  try {
    const t0 = Date.now(); // until the writer shows in ps
    while (!busyWith(['codegraph'], spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout, cacheRoot).length && Date.now() - t0 < 5000) spawnSync('sleep', ['0.05']);
    // past the check, an --out that is a file stops the run before any job starts
    const blocker = path.join(tmp, 'a-blocker'); fs.writeFileSync(blocker, '');
    r = cli(capable, '--out', blocker, '--subjects', 'code-graph-rag', '--mem', '64m', 'ky');
    assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /cannot set up/, 'another subject\'s cache is no reason to refuse');
    r = cli(capable, '--out', busy, '--subjects', 'codegraph', '--mem', '64m', 'ky');
    assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /still running with this run's history cache/);
    assert.ok(!fs.existsSync(busy), 'nothing written beside a running job');
  } finally { writer.kill('SIGKILL'); }
  r = cli(capable, '--out', fresh, '--mem', '100000g', '--disturb', 'concurrent', 'ky');
  assert.equal(r.status, 2); assert.match(r.stderr, /no job fits/); assert.match(r.stderr, /; 3 wanted/, 'codebase-memory-mcp runs only by name (#405)');
  assert.match(cli(capable).stderr, /--subjects code-graph-rag,code-review-graph,codegraph\]/);
  r = cli(capable, '--out', fresh, '--mem', '100000g', '--subjects', 'codebase-memory-mcp', 'ky'); assert.match(r.stderr, /; 1 wanted/);
  assert.ok(!fs.existsSync(fresh), 'nothing written before the plan fits');
  r = cli(capable, '--out', path.join(tmp, 'a:b'), 'ky');
  assert.equal(r.status, 2); assert.match(r.stderr, /may not contain ':'/);
  const file = path.join(tmp, 'a-file'); fs.writeFileSync(file, '');
  r = cli(capable, '--out', file, '--mem', '64m', 'ky');
  assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /cannot set up/);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`sync-fleet: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
