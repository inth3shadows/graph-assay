#!/usr/bin/env node
// Hermetic tests for tools/repro-remote: a copy of the script runs in a scratch git repository with a docker shim
// first on PATH, so no Docker host is needed. The shim keeps each container's state in a file and fails on cue.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// SHIM_DIR holds: calls (one line per docker call, --context dropped), state-<name> (created|running|exited),
// exit-code, and the switches cp-fails, logs-fail, wait-fails, start-fails, busy, busy-after-build.
const SHIM = `#!/bin/bash
S=$SHIM_DIR
[ "$1" = --context ] && shift 2
echo "$*" >> "$S/calls"
cmd=$1; shift
case $cmd in
  build)
    while [ $# -gt 0 ]; do [ "$1" = --iidfile ] && printf 'sha256:img%s' "$(wc -l < "$S/calls")" > "$2"; shift; done
    [ -e "$S/busy-after-build" ] && touch "$S/busy"; exit 0;;
  ps) [ -e "$S/busy" ] && echo abc123; exit 0;;
  create) n=''; while [ $# -gt 0 ]; do [ "$1" = --name ] && n=$2; shift; done; echo created > "$S/state-$n"; echo id;;
  start) [ -e "$S/start-fails" ] && { echo "start failed" >&2; exit 1; }; echo exited > "$S/state-$1";;
  logs) [ -e "$S/logs-fail" ] && { echo "logs failed" >&2; exit 1; }; echo "a log line";;
  wait) [ -e "$S/wait-fails" ] && { echo "error during connect" >&2; exit 1; }; cat "$S/exit-code";;
  inspect)
    if [ "$1" = -f ]; then f=$2; n=$3; else f=''; n=$1; fi
    s=$(cat "$S/state-$n" 2>/dev/null) || { echo "Error: No such object: $n" >&2; exit 1; }
    case $f in
      *ExitCode*) cat "$S/exit-code";;
      *Status*) echo "$s $([ -e "$S/nolabel-$n" ] || echo sha1)";;
      *Running*) [ "$s" = running ] && echo true || echo false;;
      '') echo '[{"HostConfig":{"NanoCpus":3000000000,"Memory":6442450944}}]';;
    esac;;
  cp) [ -e "$S/cp-fails" ] && { echo "connection lost" >&2; exit 1; }; mkdir -p "$2"; echo '{}' > "$2/tables.json";;
  rm) rm -f "$S/state-$1";;
  *) echo "shim: unexpected docker $cmd" >&2; exit 99;;
esac
`;

function setup() {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'repro-remote-test-'));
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
  const run = (args: string[], cwd = repo) => {
    const r = spawnSync('bash', [path.join(repo, 'tools/repro-remote'), '--context', 'box', ...args],
      { cwd, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SHIM_DIR: S } });
    const calls = fs.existsSync(path.join(S, 'calls')) ? fs.readFileSync(path.join(S, 'calls'), 'utf8') : '';
    return { status: r.status, err: r.stderr, calls };
  };
  const on = (flag: string, body = '') => fs.writeFileSync(path.join(S, flag), body);
  return { t, repo, S, run, on };
}
const removed = (calls: string) => /^rm /m.test(calls);
let checks = 0;
const check = (name: string, fn: () => void) => { fn(); checks++; };

check('a run copies results, log and the container settings back, removes it, and exits with its code', () => {
  const { t, run } = setup();
  const out = path.join(t, 'out');
  const r = run(['--out', out, '--', '--split', 'dev']);
  assert.equal(r.status, 3, r.err);
  for (const f of ['tables.json', 'run.log', 'container.json']) assert.ok(fs.existsSync(path.join(out, f)), f);
  // The container runs the image this build made (its ID), not a tag another run's build can move.
  assert.match(r.calls, /^create .* sha256:img\d+ --out \/tmp\/results --split dev$/m);
  assert.ok(removed(r.calls), r.calls);
});

check('a failed copy keeps the container and says how to collect it', () => {
  for (const flag of ['cp-fails', 'logs-fail']) {
    const { t, run, on } = setup();
    on(flag);
    const r = run(['--out', path.join(t, 'out')]);
    assert.equal(r.status, 1, `${flag}: ${r.err}`);
    assert.ok(!removed(r.calls), `${flag}: removed after a failed copy`);
    assert.match(r.err, /fetch repro-/, flag);
  }
});

check('a relative --out is the caller\'s, and a non-empty one is refused before the build', () => {
  const { t, run } = setup();
  const here = path.join(t, 'elsewhere');
  fs.mkdirSync(here);
  assert.equal(run(['--out', 'res'], here).status, 3);
  assert.ok(fs.existsSync(path.join(here, 'res/tables.json')));
  const again = run(['--out', 'res'], here);
  assert.equal(again.status, 2, again.err);
  assert.match(again.err, /not empty/);
  assert.equal(again.calls.match(/^build /gm)?.length, 1, 'built again for a refused --out');
});

check('--out among the reproduction\'s arguments is refused', () => {
  const { t, run } = setup();
  const r = run(['--out', path.join(t, 'o'), '--', '--out', '/x']);
  assert.equal(r.status, 2, r.err);
  assert.doesNotMatch(r.calls, /^build /m);
});

check('a tree with uncommitted or untracked files is named -dirty', () => {
  const { t, repo, run } = setup();
  assert.doesNotMatch(run(['--out', path.join(t, 'a')]).calls, /--name repro-\w+-dirty-/);
  fs.writeFileSync(path.join(repo, 'tools/new.ts'), '');
  assert.match(run(['--out', path.join(t, 'b')]).calls, /--name repro-\w+-dirty-/);
});

check('a run started on the context during the build stops this one', () => {
  const { t, run, on } = setup();
  on('busy-after-build');
  const r = run(['--out', path.join(t, 'o')]);
  assert.equal(r.status, 1, r.err);
  assert.doesNotMatch(r.calls, /^create /m);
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
  assert.equal(w.status, 1, w.err);
  assert.match(w.err, /fetch repro-/);
  assert.ok(!removed(w.calls));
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
  for (const [state, says] of [['created', /never ran/], ['running', /still running/]] as const) {
    fs.writeFileSync(path.join(S, `state-${state}x`), state);
    const r = run(['fetch', `${state}x`, '--out', path.join(t, state)]);
    assert.equal(r.status, 1, r.err);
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

console.log(`${checks}/${checks} repro-remote checks`);
