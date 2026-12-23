#!/usr/bin/env node
// Hermetic tests for tools/repro-remote: a copy of the script runs in a scratch git repository with a docker shim
// first on PATH, so no Docker host is needed. The shim keeps each container's state in a file and fails on cue.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEPT = 75; // the tool's own "nothing lost, nothing finished" status

// SHIM_DIR holds: calls (one line per docker call, --context dropped), state-<name> (created|running|exited),
// nolabel-<name>, exit-code, and the switches cp-fails (no /tmp/results), cp-drops (a lost connection), cp-hang,
// logs-fail, logs-hang, wait-fails, start-fails, rm-fails, inspect-code-fails, build-fails, busy, busy-after-build,
// busy-after-create, ps-hang-after-create, ps-fails-after-create. A hang touches a marker file, then waits.
const SHIM = `#!/bin/bash
S=$SHIM_DIR
[ "$1" = --context ] && shift 2
echo "$*" >> "$S/calls"
cmd=$1; shift
case $cmd in
  build)
    [ -e "$S/build-fails" ] && { echo "build failed" >&2; exit 1; }
    while [ $# -gt 0 ]; do [ "$1" = --iidfile ] && printf 'sha256:img%s' "$(wc -l < "$S/calls")" > "$2"; shift; done
    [ -e "$S/busy-after-build" ] && touch "$S/busy"; exit 0;;
  ps)
    [ -e "$S/busy" ] && echo other-run
    if grep -q '^create ' "$S/calls"; then
      [ -e "$S/busy-after-create" ] && echo other-run
      [ -e "$S/ps-fails-after-create" ] && { echo "error during connect" >&2; exit 1; }
      [ -e "$S/ps-hang-after-create" ] && { touch "$S/checking"; sleep 2; }
    fi
    for f in "$S"/state-*; do [ -e "$f" ] && [ "$(cat "$f")" != exited ] && echo "\${f##*/state-}"; done; exit 0;;
  create) n=''; while [ $# -gt 0 ]; do [ "$1" = --name ] && n=$2; shift; done; echo created > "$S/state-$n"; echo id;;
  start) [ -e "$S/start-fails" ] && { echo "start failed" >&2; exit 1; }; echo exited > "$S/state-$1";;
  logs)
    if [ "$1" = -f ]; then [ -e "$S/logs-hang" ] && { touch "$S/streaming"; exec sleep 30; }; shift; fi
    [ -e "$S/logs-fail" ] && { echo "logs failed" >&2; exit 1; }; echo "a log line";;
  wait) [ -e "$S/wait-fails" ] && { echo "error during connect" >&2; exit 1; }; cat "$S/exit-code";;
  inspect)
    if [ "$1" = -f ]; then f=$2; n=$3; else f=''; n=$1; fi
    s=$(cat "$S/state-$n" 2>/dev/null) || { echo "Error: No such object: $n" >&2; exit 1; }
    case $f in
      *ExitCode*) [ -e "$S/inspect-code-fails" ] && { echo "error during connect" >&2; exit 1; }; cat "$S/exit-code";;
      *Labels*) echo "$s $([ -e "$S/nolabel-$n" ] || echo sha1)";;
      *Status*) echo "$s";;
      '') echo '[{"HostConfig":{"NanoCpus":3000000000,"Memory":6442450944}}]';;
    esac;;
  cp)
    [ -e "$S/cp-fails" ] && { echo "Error response from daemon: Could not find the file /tmp/results in container x" >&2; exit 1; }
    [ -e "$S/cp-drops" ] && { echo "error during connect: EOF" >&2; exit 1; }
    [ -e "$S/cp-hang" ] && { touch "$S/copying"; sleep 2; }
    mkdir -p "$2"; echo '{}' > "$2/tables.json";;
  rm) [ -e "$S/rm-fails" ] && { echo "rm failed" >&2; exit 1; }; rm -f "$S/state-$1";;
  *) echo "shim: unexpected docker $cmd" >&2; exit 99;;
esac
`;

const temps: string[] = [];
function setup() {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'repro-remote-test-'));
  temps.push(t);
  const repo = path.join(t, 'repo');
  const bin = path.join(t, 'bin');
  const S = path.join(t, 'shim');
  for (const d of [path.join(repo, 'tools'), bin, S]) fs.mkdirSync(d, { recursive: true });
  fs.copyFileSync(path.join(root, 'tools/repro-remote'), path.join(repo, 'tools/repro-remote'));
  fs.writeFileSync(path.join(repo, 'tools/pins-args'), '#!/bin/sh\nexit 0\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '/runs/\n');
  fs.writeFileSync(path.join(bin, 'docker'), SHIM);
  for (const f of ['tools/repro-remote', 'tools/pins-args']) fs.chmodSync(path.join(repo, f), 0o755);
  fs.chmodSync(path.join(bin, 'docker'), 0o755);
  fs.writeFileSync(path.join(S, 'exit-code'), '3\n');
  const git = (...a: string[]) => assert.equal(spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t',
    '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: repo }).status, 0, a.join(' '));
  git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'init');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SHIM_DIR: S };
  const calls = () => (fs.existsSync(path.join(S, 'calls')) ? fs.readFileSync(path.join(S, 'calls'), 'utf8') : '');
  const run = (args: string[], cwd = repo) => {
    const r = spawnSync('bash', [path.join(repo, 'tools/repro-remote'), '--context', 'box', ...args], { cwd, encoding: 'utf8', env });
    return { status: r.status, err: r.stderr, calls: calls() };
  };
  // Signal the script once the shim says the log stream has started (so the trap is set), and wait for its exit.
  const interrupt = (args: string[], signal: 'SIGINT' | 'SIGTERM', marker = 'streaming') => new Promise<{ status: number | null; err: string; calls: string; ms: number }>((resolve) => {
    const child = spawn('bash', [path.join(repo, 'tools/repro-remote'), '--context', 'box', ...args], { cwd: repo, env });
    let err = '';
    child.stderr.on('data', (b) => { err += b; });
    const started = Date.now();
    const poll = setInterval(() => {
      if (fs.existsSync(path.join(S, marker)) || Date.now() - started > 60_000) { clearInterval(poll); sent = Date.now(); child.kill(signal); }
    }, 50);
    let sent = 0;
    child.on('close', (status) => { clearInterval(poll); resolve({ status, err, calls: calls(), ms: Date.now() - sent }); });
  });
  const on = (flag: string, body = '') => fs.writeFileSync(path.join(S, flag), body);
  return { t, repo, S, env, run, interrupt, on, calls };
}
const removed = (calls: string) => /^rm /m.test(calls);
// The one "collect it with:" command the tool printed.
const hint = (err: string) => {
  const m = err.match(/collect it with: (.*)$/m);
  assert.ok(m, `no hint in: ${err}`);
  return m[1];
};
let checks = 0;
const check = (name: string, fn: () => void) => { fn(); checks++; };

try {
  check('a run copies results, log and the container settings back, removes it, and exits with its code', () => {
    const { t, run } = setup();
    const out = path.join(t, 'out');
    const r = run(['--out', out, '--', '--split', 'dev']);
    assert.equal(r.status, 3, r.err);
    for (const f of ['tables.json', 'run.log', 'container.json']) assert.ok(fs.existsSync(path.join(out, f)), f);
    // The container runs the image this build made (its ID), not a tag another run's build can move.
    assert.match(r.calls, /^create .* sha256:img\d+ --out \/tmp\/results --split dev$/m); assert.match(r.calls, /^create .*--memory 6g --memory-swap 6g /m, 'no swap beside the limit (#108)');
    assert.ok(removed(r.calls), r.calls);
  });

  check('a failed copy of a finished run keeps the container; a failed run with no results is collected', () => {
    for (const flag of ['cp-fails', 'logs-fail']) {
      const { t, run, on } = setup();
      on('exit-code', '0\n');
      on(flag);
      const r = run(['--out', path.join(t, 'out')]);
      assert.equal(r.status, KEPT, `${flag}: ${r.err}`);
      assert.ok(!removed(r.calls), `${flag}: removed after a failed copy`);
      assert.match(hint(r.err), /fetch repro-\S+ --out NEW_DIR$/, flag);
    }
    // A run that failed before writing /tmp/results: its log and settings are its result, and nothing is lost.
    const { t, run, on } = setup();
    on('exit-code', '2\n');
    on('cp-fails');
    const r = run(['--out', path.join(t, 'out')]);
    assert.equal(r.status, 2, r.err);
    assert.ok(removed(r.calls) && fs.existsSync(path.join(t, 'out/run.log')), r.err);
    assert.match(r.err, /exited 2; log and settings in /);
    // The same failed run whose copy broke for another reason keeps its container: its partial results are there.
    const d = setup();
    d.on('exit-code', '2\n');
    d.on('cp-drops');
    const k = d.run(['--out', path.join(d.t, 'out')]);
    assert.equal(k.status, KEPT, k.err);
    assert.ok(!removed(k.calls), k.err);
  });

  check('the printed fetch command, pasted into a shell, collects the run', () => {
    const { t, S, env, run } = setup();
    const out = path.join(t, 'sp ace', 'o');
    const r = run(['--out', out, '--detach']);
    assert.equal(r.status, 0, r.err);
    const cmd = hint(r.err);
    assert.equal(cmd.split('sp\\ ace').length, 2, `the --out path once: ${cmd}`);
    const name = cmd.match(/fetch (repro-\S+)/)![1];
    fs.writeFileSync(path.join(S, `state-${name}`), 'exited');
    const f = spawnSync('bash', ['-c', cmd], { cwd: t, encoding: 'utf8', env });
    assert.equal(f.status, 3, f.stderr);
    assert.ok(fs.existsSync(path.join(out, 'tables.json')));
  });

  check('collect never exits without saying what is left', () => {
    const a = setup();
    a.on('inspect-code-fails');
    const r = a.run(['--out', path.join(a.t, 'o')]);
    assert.equal(r.status, KEPT, r.err);
    assert.match(hint(r.err), /--out \S+\/o$/);
    const b = setup();
    b.on('rm-fails');
    const m = b.run(['--out', path.join(b.t, 'o')]);
    assert.equal(m.status, 3, m.err);
    assert.match(m.err, /could not remove repro-\S+ on box; its results are copied/);
  });

  check('a relative --out is the caller\'s; a non-empty, symlinked or uncreatable one is refused before the build', () => {
    const { t, run } = setup();
    const here = path.join(t, 'elsewhere');
    fs.mkdirSync(here);
    assert.equal(run(['--out', 'res'], here).status, 3);
    assert.ok(fs.existsSync(path.join(here, 'res/tables.json')));
    fs.mkdirSync(path.join(t, 'empty'));
    fs.symlinkSync(path.join(t, 'empty'), path.join(t, 'link'));
    fs.symlinkSync(path.join(t, 'nowhere'), path.join(t, 'dangling'));
    fs.writeFileSync(path.join(t, 'file'), '');
    for (const o of [path.join(here, 'res'), path.join(t, 'link'), `${path.join(t, 'link')}/`, path.join(t, 'dangling'), path.join(t, 'file', 'o')]) {
      const r = run(['--out', o], here);
      assert.equal(r.status, 2, `${o}: ${r.err}`);
      assert.equal(r.calls.match(/^build /gm)?.length, 1, `${o}: built again for a refused --out`);
    }
  });

  check('--out among the reproduction\'s arguments, or an option as a value, is refused', () => {
    const { t, run, calls } = setup();
    assert.equal(run(['--out', path.join(t, 'o'), '--', '--out', '/x']).status, 2);
    assert.equal(run(['--out', '--detach']).status, 2);
    assert.doesNotMatch(calls(), /^build /m);
  });

  check('a tree with uncommitted or untracked files is named -dirty', () => {
    const { t, repo, run } = setup();
    assert.doesNotMatch(run(['--out', path.join(t, 'a')]).calls, /--name repro-\w+-dirty-/);
    fs.writeFileSync(path.join(repo, 'tools/new.ts'), '');
    assert.match(run(['--out', path.join(t, 'b')]).calls, /--name repro-\w+-dirty-/);
  });

  check('another run, started before or during this one\'s build or create, stops this one', () => {
    const a = setup();
    a.on('busy-after-build');
    const r = a.run(['--out', path.join(a.t, 'o')]);
    assert.equal(r.status, KEPT, r.err);
    assert.doesNotMatch(r.calls, /^create /m);
    const b = setup();
    b.on('busy-after-create');
    const c = b.run(['--out', path.join(b.t, 'o')]);
    assert.equal(c.status, KEPT, c.err);
    assert.match(c.calls, /^rm repro-/m);
    assert.doesNotMatch(c.calls, /^start /m);
  });

  check('a container that fails to start is removed; a lost wait says how to collect the run', () => {
    const a = setup();
    a.on('start-fails');
    const r = a.run(['--out', path.join(a.t, 'o')]);
    assert.equal(r.status, 1, r.err);
    assert.ok(removed(r.calls), r.calls);
    const b = setup();
    b.on('wait-fails');
    const w = b.run(['--out', path.join(b.t, 'o')]);
    assert.equal(w.status, KEPT, w.err);
    assert.match(hint(w.err), /--out \S+\/o$/);
    assert.ok(!removed(w.calls));
  });

  for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    const { t, interrupt, on } = setup();
    on('logs-hang');
    const r = await interrupt(['--out', path.join(t, 'o')], signal);
    check(`${signal} during the log stream leaves the run going, with ${status}, at once`, () => {
      assert.ok(r.ms < 10_000, `${signal} took ${r.ms} ms: held until the stream ended`);
      assert.equal(r.status, status, `${signal}: ${r.err}`);
      assert.match(hint(r.err), /--out \S+\/o$/, signal);
      assert.ok(!removed(r.calls), signal);
    });
  }

  {
    // A signal during the copy: the hint reaches the terminal, not the file being written.
    const { t, interrupt, on } = setup();
    on('cp-hang');
    const r = await interrupt(['--out', path.join(t, 'o')], 'SIGINT', 'copying');
    check('a signal during the copy prints the hint on stderr', () => {
      assert.equal(r.status, 130, r.err);
      assert.match(hint(r.err), /--out NEW_DIR$/);
      for (const f of ['cp.err', 'run.log', 'container.json']) {
        const p = path.join(t, 'o', f);
        assert.ok(!fs.existsSync(p) || !/collect it with/.test(fs.readFileSync(p, 'utf8')), f);
      }
    });
  }
  {
    // Between create and start: a signal or a failed check removes the container, so it cannot block later runs.
    const a = setup();
    a.on('ps-hang-after-create');
    const r = await a.interrupt(['--out', path.join(a.t, 'o')], 'SIGINT', 'checking');
    check('a signal or a failed check between create and start removes the created container', () => {
      assert.equal(r.status, 130, r.err);
      assert.match(r.calls, /^rm repro-/m);
      assert.doesNotMatch(r.calls, /^start /m);
      const b = setup();
      b.on('ps-fails-after-create');
      const f = b.run(['--out', path.join(b.t, 'o')]);
      assert.equal(f.status, KEPT, f.err);
      assert.match(f.calls, /^rm repro-/m);
      assert.doesNotMatch(f.calls, /^start /m);
    });
  }

  check('a failed build leaves no empty default directory; bad limits and --help are caught up front', () => {
    const { repo, run, on, calls } = setup();
    on('build-fails');
    assert.notEqual(run([]).status, 0);
    assert.deepEqual(fs.existsSync(path.join(repo, 'runs')) ? fs.readdirSync(path.join(repo, 'runs')) : [], []);
    fs.rmSync(path.join(repo, '..', 'shim', 'build-fails'));
    const builds = () => calls().match(/^build /gm)?.length ?? 0;
    const before = builds();
    for (const a of [['--memory', '6gb'], ['--cpus', 'three']]) assert.equal(run(a).status, 2, a.join(' '));
    assert.equal(builds(), before, 'built for a bad limit');
    const h = spawnSync('bash', ['./repro-remote', '--help'], { cwd: path.join(repo, 'tools'), encoding: 'utf8' });
    assert.equal(h.status, 2);
    assert.match(h.stderr, /fetch CONTAINER/);
  });

  check('fetch collects only an exited repro-remote container, and takes only --out', () => {
    const { t, S, run } = setup();
    assert.match(run(['fetch', 'gone']).err, /no container gone/);
    fs.writeFileSync(path.join(S, 'state-other'), 'exited');
    fs.writeFileSync(path.join(S, 'nolabel-other'), '');
    const other = run(['fetch', 'other', '--out', path.join(t, 'other')]);
    assert.equal(other.status, 1, other.err);
    assert.match(other.err, /not a repro-remote run/);
    assert.ok(!removed(other.calls));
    for (const [state, says, status] of [['created', /never ran/, 1], ['running', /still running/, KEPT]] as const) {
      fs.writeFileSync(path.join(S, `state-${state}x`), state);
      const r = run(['fetch', `${state}x`, '--out', path.join(t, state)]);
      assert.equal(r.status, status, r.err);
      assert.match(r.err, says);
      assert.ok(!removed(r.calls), state);
    }
    fs.writeFileSync(path.join(S, 'state-donex'), 'exited');
    assert.equal(run(['fetch', 'donex', '--detach']).status, 2);
    assert.equal(run(['fetch', 'donex', '--', '--split', 'dev']).status, 2);
    const ok = run(['fetch', 'donex', '--out', path.join(t, 'done')]);
    assert.equal(ok.status, 3, ok.err);
    assert.ok(fs.existsSync(path.join(t, 'done/tables.json')) && removed(ok.calls));
  });

  check('an option with no value is a usage error', () => {
    const { run } = setup();
    for (const a of [['--cpus'], ['--out'], ['fetch']]) assert.equal(run(a).status, 2, a.join(' '));
  });
} finally {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
}

console.log(`${checks}/${checks} repro-remote checks`);
