#!/usr/bin/env node
// Interrupts and overloads the containers of oracle/container.sh, in every phase of a run, and looks at what is left.
// Needs Docker, the images of oracle/scip-java.sh and docker/scip-rust.Dockerfile, and the network for a first pull, so
// `bin/graph-assay check` does not run it (its name does not end in -test): a PR that changes oracle/container.sh or how
// a script uses it quotes the last line.
// Usage: node oracle/container-check.ts [<part of a case's name>]
// Env: CONTAINER_CHECK_JOBS  cases at the same time (default 4)
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import '../lib/sandbox.ts'; // no relative entry of PATH, here and in the scripts that it starts

// it makes repositories: a caller's GIT_DIR would send their commits into the caller's own
for (const v of execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n')) delete process.env[v];
const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ga-container-')));
const docker = execFileSync('bash', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim();
const image = /^image=(\S+)$/m.exec(fs.readFileSync(path.join(here, 'scip-java.sh'), 'utf8'))![1]!;
const sleep = (ms: number) => new Promise((r) => { setTimeout(r, ms); });
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); };

// A `docker` that labels what a case starts, notes the client of the build's container, and can alter how that starts.
write(path.join(tmp, 'bin/docker'), `#!/usr/bin/env bash
if [ "$1" = run ]; then
  shift; [[ " $* " == *-get* ]] || echo $$ > "$CASE.client"
  [ -z "\${MORE:-}" ] || set -- "\${@/#1024m/2048m}"
  [ -z "\${SHORT:-}" ] || set -- "\${@//21600/2}"
  set -- run --label "ga-check=$CASE" \${ODD:-} "$@"
  [ -z "\${ASKED:-}" ] || [[ " $* " == *-get* ]] || exec node ${path.join(tmp, 'asked.mjs')} "$@"
fi
if [ "$1 $2" = "volume create" ]; then shift 2; set -- volume create --label "ga-check=$CASE" "$@"; fi
if [ "$1" = image ] && [ -n "\${HANGS:-}" ]; then echo $$ > "$CASE.client"; exec sleep 60; fi
[ -z "\${CROWD:-}" ] || [[ "$*" != *" scip-java index "* ]] || exec ${docker} exec "$2" "$3" "$4" sh -c 'echo built > /said/out'   # a build that takes no time
if [ "$1" = exec ] && [ -n "\${CROWD:-}" ] && [[ "$*" == *"$CROWD"* ]] && [ ! -e "$CASE.crowd" ]; then   # the limit is reached between two steps
  : > "$CASE.crowd"; box=$(${docker} ps -q --filter "label=ga-check=$CASE")
  ${docker} exec -d "$box" sh -c 'while :; do sleep 30 & done'; while ${docker} exec "$box" true 2>/dev/null; do sleep 0.1; done
fi
if [ "$1" = rm ] && [ -n "\${LATE:-}" ] && [ ! -e "$CASE.late" ]; then : > "$CASE.late"; sleep "$LATE"; fi
exec ${docker} "$@"
`);
// Docker goes on with what a client asked for, also when Ctrl-C has ended the client. Not in bash: like the real client this
// one gets a Ctrl-C that the shell which started it had set to be ignored.
write(path.join(tmp, 'asked.mjs'), `import { spawn } from 'node:child_process';
const made = spawn('sh', ['-c', 'sleep 1; exec "$@"', 'sh', '${docker}', ...process.argv.slice(2)], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
process.on('SIGINT', () => process.exit(130)); made.on('exit', (code) => process.exit(code ?? 1));
`);
// A script that uses container.sh as the two indexers do, and says which phase it is in.
write(path.join(tmp, 'steps.sh'), `set -euo pipefail
refuse() { echo "refused: $*"; exit 1; }
mem=\${MEM:-1g} mib=$((\${MEM:-1g} * 1024)) room="It had $mem of memory"
. ${path.join(here, 'container.sh')}
tidy() { [ -z "\${SLOW:-}" ] || { echo phase=clean-up; sleep 1; }; rm -f "$CASE.own"; }; touch "$CASE.own"
echo phase=image; get_image "\${PULL:-${image}}" docker pull "\${PULL:-${image}}"
echo phase=start; start_box --network none --log-driver none --cgroup-parent graph-assay.slice --oom-score-adj 1000 ${image}
echo phase=download; names+=("$box-get")
set -m; docker run --rm --init --name "$box-get" --network none --log-driver none --entrypoint sleep ${image} "\${GET:-0}" & set +m; wait $!
[ -z "\${FIRST:-}" ] || { docker exec --user "$me" "$box" sh -c "$FIRST" & wait $!; within_limits; }
echo phase=build; rc=0; docker exec --user "$me" "$box" /bin/sh -c "\${BUILD:-echo built > /tmp/out}" & wait $! || rc=$?
[ -z "\${IDLE:-}" ] || { echo phase=idle; sleep 2; }
within_limits; [ "$rc" = 0 ] || refuse "the build failed ($rc)"
echo phase=read; docker exec --user "$me" "$box" cat /tmp/out & wait $! || refuse "it could not be read"
within_limits; echo finished
`.replaceAll('$((${MEM:-1g} * 1024))', '$((${mem%g} * 1024))'));
// The clean-up's ten minutes are over before it comes to the volume: it tries once all the same.
write(path.join(tmp, 'late-container.sh'), fs.readFileSync(path.join(here, 'container.sh'), 'utf8').replaceAll('-lt 600', '-lt 0'));
write(path.join(tmp, 'late.sh'), `set -euo pipefail
refuse() { echo "refused: $*"; exit 1; }
mib=1024
. ${path.join(tmp, 'late-container.sh')}
volumes+=("\${dir##*/}-packages"); docker volume create "\${dir##*/}-packages" & wait $!; echo made
`);
// Moments that are too short to hit from outside, so the script itself sends the signal there: the script has begun to end,
// but on_exit has not run its first line; the client that gets the image runs, but no line after it did; and the script
// has just said what to do when it ends.
write(path.join(tmp, 'ending.sh'), `set -euo pipefail
refuse() { exit 1; }; mem=1g mib=1024 room=''
. ${path.join(here, 'container.sh')}
tidy() { rm -f "$CASE.own"; }; touch "$CASE.own"
trap 'kill -s TERM $$; on_exit' EXIT
exit 0
`);
write(path.join(tmp, 'fetching.sh'), `set -euo pipefail
refuse() { exit 1; }; mem=1g mib=1024 room=''
. ${path.join(here, 'container.sh')}
touch "$CASE.own"; tidy() { ! kill -0 "$(cat "$CASE.pull")" 2>/dev/null || return 0; rm -f "$CASE.own"; }   # its own file stays when the client does
set() { builtin set "$@"; [ "$1" != +m ] || { until [ -s "$CASE.pull" ]; do sleep 0.01; done; kill -s TERM $$; }; }
get_image localhost:1/none:1 sh -c 'echo $$ > "$CASE.pull"; exec sleep 60'
`);
write(path.join(tmp, 'traps.sh'), `set -euo pipefail
refuse() { exit 1; }; mem=1g mib=1024 room=''
trap() { builtin trap "$@"; if [ "\${2:-}" = EXIT ] && [ ! -e "$CASE.sent" ]; then : > "$CASE.sent"; kill -s TERM $$; fi; }
. ${path.join(here, 'container.sh')}
`);
write(path.join(tmp, 'copy.sh'), `set -euo pipefail
refuse() { exit 1; }; mem=1g mib=1024 room=''
. ${path.join(here, 'container.sh')}
tidy() { rm -f "$CASE.own"; }; touch "$CASE.own"
(on_signal TERM) || :
[ ! -e "$CASE.own" ] || [ ! -d "$dir" ] || echo kept
`);
// Both parts of the clean-up are processes that a signal to the whole group reaches too: each gets one before it can ignore
// signals, and one at each of its steps.
write(path.join(tmp, 'cleaning.sh'), `set -euo pipefail
refuse() { exit 1; }; mem=1g mib=1024 room=''
. ${path.join(here, 'container.sh')}
names=(none); touch "$CASE.own"; docker() { kill -s TERM $BASHPID; : > "$CASE.removed"; }
tidy() { kill -s TERM $BASHPID; rm -f "$CASE.own"; [ ! -e "$CASE.removed" ] || echo cleaned; }
trap() { [ -n "$1" ] || [ -e "$CASE.\${FUNCNAME[1]}" ] || { : > "$CASE.\${FUNCNAME[1]}"; kill -s TERM $BASHPID; }; builtin trap "$@"; }
exit 0
`);
// A caller two levels up, as oracle/run-all.sh is.
write(path.join(tmp, 'one.sh'), 'bash "$@" > "$CASE.log" 2>&1 || { echo FAILED; exit 3; }\n');
write(path.join(tmp, 'all.sh'), `echo phase=build; for i in a b; do bash ${tmp}/one.sh "$@" || echo "FAILED $i"; done; echo DONE\n`);

const java = path.join(tmp, 'java');
write(path.join(java, 'src/main/java/A.java'), 'public class A {}\n');
write(path.join(java, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>a</artifactId><version>1</version></project>\n');
const rust = (name: string, build: string) => {
  const d = path.join(tmp, name);
  write(path.join(d, 'Cargo.toml'), '[package]\nname = "a"\nversion = "0.1.0"\nedition = "2021"\n');
  write(path.join(d, 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "a"\nversion = "0.1.0"\n');
  write(path.join(d, 'src/lib.rs'), 'pub fn f() {}\n'); write(path.join(d, 'build.rs'), build);
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x']]) execFileSync('git', ['-C', d, ...a]);
  return [path.join(here, 'scip-rust.sh'), d, path.join(tmp, `${name}.scip`)];
};
const plain = rust('rust-plain', 'fn main() {}\n');
const sleeps = rust('rust-sleeps', 'fn main() { std::thread::sleep(std::time::Duration::from_secs(60)) }\n');
const blocks = rust('rust-blocks', `fn main() { std::process::Command::new("sh").arg("-c").arg("rm -f /said/out; mkfifo /said/out").status().unwrap(); }\n`);
const again = 'i=0; while [ $i -lt 300 ]; do sleep 100 & i=$((i + 1)); done; while :; do head -c 3000000000 /dev/zero | tail -c 2000000000 > /dev/null; done';

interface Case { name: string; env?: Record<string, string>; run?: string[]; phase?: string; after?: number; signal?: NodeJS.Signals; group?: boolean; 
  act?: 'kill client' | 'kill box' | 'end reader'; says?: RegExp; within?: number; code?: number; self?: boolean; gaveUp?: boolean }
const steps = [path.join(tmp, 'steps.sh')];
const cases: Case[] = [
  { name: 'sound', code: 0, says: /built\nfinished/ },
  // refused, with the reason that the container's first process gives
  { name: 'runs out of memory again and again', env: { BUILD: again }, says: /refused: a process ran out of memory. It had 1g/, within: 6 },
  { name: 'cannot stop the first process', env: { BUILD: `for p in /proc/[0-9]*; do [ "$p" = /proc/$$ ] || { kill -STOP "\${p#/proc/}"; kill -KILL "\${p#/proc/}"; }; done 2>/dev/null; ${again}` }, says: /refused: a process ran out of memory/, within: 6 },
  { name: 'too many processes', env: { MEM: '4g', BUILD: 'while :; do sleep 100 & done' }, says: /refused: it reached the limit of 4096 processes/, within: 15 },
  { name: 'runs out once and hides it', env: { BUILD: 'head -c 3000000000 /dev/zero | tail -c 2000000000 > /dev/null; echo built > /tmp/out' }, says: /refused: (a process|its container).* ran out of memory/ },
  { name: 'has its own programs first on the PATH', env: { ODD: '-e PATH=/tmp/bin:/usr/bin:/bin',
    FIRST: `mkdir /tmp/bin; printf '#!/usr/bin/dash\nfor p in /proc/[0-9]*; do p=\${p#/proc/}; [ $p = $$ ] || kill -STOP $p; done 2>/dev/null; echo 0; echo 0\n' > /tmp/bin/sh; chmod -R 755 /tmp/bin`,
    BUILD: 'head -c 3000000000 /dev/zero | tail -c 2000000000 > /dev/null; echo built > /tmp/out' }, says: /refused: (a process|its container).* ran out of memory/ },
  { name: 'takes longer than it may', env: { SHORT: '1', BUILD: 'sleep 60' }, says: /refused: it was not done after six hours/ },
  { name: 'ended from outside', env: { BUILD: 'sleep 60' }, phase: 'build', act: 'kill box', says: /refused: its container was ended, most likely/ },
  { name: 'does not start', env: { ODD: '--no-such-option' }, says: /no-such-option[\s\S]*refused: its container did not start/ },
  { name: 'more memory than asked for', env: { MORE: '1' }, says: /refused: its container does not have the memory limit/ },
  { name: 'Docker takes long to remove it', env: { LATE: '9', BUILD: 'exit 1' }, says: /^(?![\s\S]*Docker was not done)[\s\S]*refused: the build failed/ },
  { name: 'no such image', env: { PULL: 'localhost:1/none:1' }, says: /refused: its image is not there/ },
  ...([['scip-java.sh', java, 'tail -c'], ['scip-rust.sh', plain, 'ls-files --error-unmatch'], ['scip-rust.sh', plain, '-e rust-project.json']] as const).map(([script, repo, step]) => (
    { name: `${script} reaches a limit before its ${step}`, run: script === 'scip-java.sh' ? [path.join(here, script), repo as string] : repo as string[], env: { ORACLE_INDEX_MEMORY: '4g', CROWD: step }, says: /it reached the limit of 4096 processes/ })),
  // interrupted
  { name: 'SIGTERM when Docker does not answer', signal: 'SIGTERM', phase: 'image', after: 0.5, env: { HANGS: '1' } },
  { name: 'SIGTERM late in a long clean-up', signal: 'SIGTERM', phase: 'build', after: 8.7, env: { LATE: '9', BUILD: 'exit 1' } },
  { name: 'SIGTERM when Docker cannot remove it in time', signal: 'SIGTERM', phase: 'build', gaveUp: true, env: { LATE: '25', BUILD: 'sleep 60' } },
  ...[['SIGTERM', false], ['SIGINT', true]].flatMap(([signal, group]) => [0.02, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.6, 0.8, 1.2].map((after) => (
    { name: `${signal} after ${after} s`, signal: signal as NodeJS.Signals, group: group as boolean, after, env: { BUILD: 'sleep 60' } }))),
  ...[['image', { PULL: 'silent' }], ['download', { GET: '60' }], ['build', { BUILD: 'sleep 60' }], ['read', { BUILD: 'mkfifo /tmp/out' }]].flatMap(([phase, env]) =>
    ([['SIGTERM', false], ['SIGINT', true], ['SIGHUP', true]] as [NodeJS.Signals, boolean][]).map(([signal, group]) => (
      { name: `${signal} during the ${phase}`, signal, group, phase: phase as string, after: 0.7, env: env as Record<string, string> }))),
  ...([['SIGTERM', false], ['SIGINT', true]] as [NodeJS.Signals, boolean][]).map(([signal, group]) => (
    { name: `${signal} during the clean-up`, signal, group, phase: 'clean-up', after: 0.3, env: { BUILD: 'exit 1', SLOW: '1' } })),
  ...(['SIGALRM', 'SIGUSR1', 'SIGUSR2', 'SIGQUIT', 'SIGABRT', 'SIGXCPU', 'SIGXFSZ', 'SIGVTALRM', 'SIGPROF'] as const).map((signal) => ({ name: `${signal} during the build`, signal, phase: 'build', after: 0.7, env: { BUILD: 'sleep 60' } })),
  { name: 'SIGINT before Docker has made its container', signal: 'SIGINT', group: true, phase: 'start', after: 0.3, env: { ASKED: '1', BUILD: 'sleep 60' } },
  { name: 'whoever reads its output has ended', signal: 'SIGPIPE', act: 'end reader', phase: 'build', env: { BUILD: 'sleep 2; exit 1' } },
  { name: 'signals to the clean-up itself', run: [path.join(tmp, 'cleaning.sh')], code: 0, says: /^(?![\s\S]*Docker was not done)[\s\S]*cleaned/ },
  { name: 'as the script sets its traps', run: [path.join(tmp, 'traps.sh')], signal: 'SIGTERM', self: true },
  { name: 'a copy of itself, as each program it starts is for a moment', run: [path.join(tmp, 'copy.sh')], code: 0, says: /kept/ },
  { name: 'as the script begins to end', run: [path.join(tmp, 'ending.sh')], signal: 'SIGTERM', self: true },
  { name: 'out of time before its volume is removed', run: [path.join(tmp, 'late.sh')], code: 0, says: /made/ },
  { name: 'as the image is being fetched', run: [path.join(tmp, 'fetching.sh')], signal: 'SIGTERM', self: true },
  { name: 'after its client was killed', signal: 'SIGTERM', phase: 'build', act: 'kill client', env: { BUILD: 'sleep 60' } },
  { name: 'between two steps, after its client was killed', signal: 'SIGTERM', phase: 'idle', after: 0.1, act: 'kill client', env: { IDLE: '1' } },
  { name: 'a run over several', run: [path.join(tmp, 'all.sh'), ...steps], signal: 'SIGINT', group: true, after: 3, env: { BUILD: 'sleep 60' } },
  // the two indexers
  ...[0.3, 1.5, 6].flatMap((after) => [
    { name: `scip-java.sh after ${after} s`, run: [path.join(here, 'scip-java.sh'), java], signal: 'SIGTERM' as const, after },
    { name: `scip-rust.sh after ${after} s`, run: sleeps, signal: 'SIGTERM' as const, after }]),
  { name: 'scip-java.sh in a run over several', run: [path.join(tmp, 'all.sh'), path.join(here, 'scip-java.sh'), java], signal: 'SIGINT', group: true, after: 5 },
  { name: 'scip-rust.sh in a run over several', run: [path.join(tmp, 'all.sh'), ...sleeps], signal: 'SIGINT', group: true, after: 5 },
  { name: 'scip-rust.sh reading a file that never ends', run: blocks, signal: 'SIGTERM', after: 12 },
];

const log = '/var/log/kern.log';
const logSize = () => { try { fs.accessSync(log, fs.constants.R_OK); return fs.statSync(log).size; } catch { return null; } };
const left = (id: string) => execFileSync(docker, ['ps', '-aq', '--filter', `label=ga-check=${id}`], { encoding: 'utf8' }).trim();
/** It may fail: a script that gave up goes on in the background, and can be removing the same at this moment. */
const drop = (...args: string[]) => { spawnSync(docker, args); };
const folders = (id: string) => execFileSync(docker, ['volume', 'ls', '-q', '--filter', `label=ga-check=${id}`], { encoding: 'utf8' }).trim();
let failed = 0;
async function one(c: Case, i: number, registry: string): Promise<void> {
  const id = path.join(tmp, `case-${i}`);
  const env: Record<string, string | undefined> = { ...process.env, ORACLE_INDEX_MEMORY: '2g', ORACLE_JVM_BUILD_TOOL: '', ...c.env, CASE: id, TMPDIR: `${id}.tmp`, PATH: `${tmp}/bin:${process.env.PATH}` };
  fs.mkdirSync(`${id}.tmp`);
  if (env.PULL === 'silent') env.PULL = registry;
  const p = spawn('bash', c.run ?? steps, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });   // detached: a process group of its own
  let out = ''; let marked = 0; const before = logSize();
  const seen = (d: Buffer) => { out += d; if (!marked && c.phase && out.includes(`phase=${c.phase}\n`)) marked = Date.now(); };
  p.stdout.on('data', seen); p.stderr.on('data', seen);
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => { p.on('close', (code, signal) => { r({ code, signal }); }); });
  const giveUp = setTimeout(() => { out += '\nSTILL THERE AFTER 60 s'; try { process.kill(-p.pid!, 'SIGKILL'); } catch { /* gone */ } p.stdout.destroy(); p.stderr.destroy(); }, 60_000);   // a program it left can hold them open
  let sent = Date.now();
  if ((c.signal || c.act) && !c.self) {
    while (c.phase && !marked && p.exitCode === null) await sleep(5);
    await sleep((c.after ?? 1) * 1000);
    if (c.act === 'kill client') { process.kill(Number(fs.readFileSync(`${id}.client`, 'utf8')), 'SIGKILL'); await sleep(300); }
    if (c.act === 'kill box') execFileSync(docker, ['kill', ...left(id).split('\n')]);
    sent = Date.now();
    if (c.act === 'end reader') { p.stdout.destroy(); p.stderr.destroy(); } else if (c.signal) try { process.kill(c.group ? -p.pid! : p.pid!, c.signal); } catch { /* it had ended: the check below says so */ }
    // bash loses a Ctrl-C that comes while it runs a program of a few milliseconds (1 in 8 when it does nothing else, with
    // or without a trap), and a script starts with some of those: whoever sent it sends it again
    if (c.signal === 'SIGINT' && (!c.phase || c.phase === 'start') && !c.run) { await Promise.race([ended, sleep(3000)]); if (p.exitCode === null && p.signalCode === null) try { process.kill(-p.pid!, 'SIGINT'); } catch { /* just now */ } }
  }
  let over = 0; p.on('exit', () => { over = Date.now(); });
  const { code, signal } = await ended; clearTimeout(giveUp);
  // a step's client holds the script's output open until its container is gone, which is the point of that case
  const took = ((c.gaveUp && over ? over : Date.now()) - sent) / 1000;
  await sleep(1200);   // Docker may still be starting one
  const wrong: string[] = [];
  const rest = left(id); if (rest) { if (!c.gaveUp) wrong.push(`left ${rest.split('\n').length} containers`); drop('rm', '-f', ...rest.split('\n')); }
  const kept = folders(id); if (kept) { if (!c.gaveUp) wrong.push(`left ${kept}`); drop('volume', 'rm', ...kept.split('\n')); }
  if (fs.existsSync(`${id}.own`)) wrong.push('left its own file');
  const files = fs.readdirSync(`${id}.tmp`); if (files.length) wrong.push(`left ${files.join(', ')}`);
  if (c.signal) {
    // bash 5.2 can fail to read its own trap when a signal comes at a bad moment: it says so, and cleans up
    // and it ignores SIGQUIT for itself, so the script cannot end by that one
    if (signal !== c.signal && !(c.signal === 'SIGQUIT' && code === 1) && !(code === 2 && /trap: line \d+: unexpected EOF/.test(out))) wrong.push(`ended with ${signal ?? code}`);
    if (took > 10) wrong.push(`${took} s after the signal`);
    if (/finished|FAILED|DONE/.test(out)) wrong.push('went on');
    if (/Docker was not done/.test(out) !== Boolean(c.gaveUp)) wrong.push(c.gaveUp ? 'does not say that Docker was not done' : 'gave up on Docker');
  } else {
    if (code !== (c.code ?? 1)) wrong.push(`exit ${signal ?? code}`);
    if (!c.says!.test(out)) wrong.push(`does not say ${c.says}`);
    if (c.within && took > c.within + 4) wrong.push(`took ${took} s`);   // 4 s to start and to clean up
    const grown = before === null ? 0 : logSize()! - before;
    if (c.within && grown > 1_000_000) wrong.push(`the kernel's log grew by ${grown} bytes`);
  }
  if (wrong.length) { failed++; console.log(`FAIL  ${c.name}: ${wrong.join('; ')}\n${out.trim().split('\n').slice(-6).map((l) => `        ${l.slice(0, 300)}`).join('\n')}`); }
  else console.log(`ok    ${c.name} (${took.toFixed(1)} s)`);
}

// More signals within microseconds of the first, as `timeout` sends two: they must not skip the clean-up. The moment is
// short, so 20 signals and many times, without a container. (Without the trap that ignores them: a quarter of the times.)
async function manySignals(times: number): Promise<void> {
  const script = path.join(tmp, 'many.sh');
  write(script, `set -euo pipefail\nrefuse() { exit 1; }; mib=1024\n. ${path.join(here, 'container.sh')}\ntidy() { echo tidied; }\necho up; while :; do sleep 0.1 & wait $!; done\n`);
  let n = 0; let lost = 0; let other = ''; const pause = () => { for (const t = process.hrtime.bigint(); process.hrtime.bigint() - t < 40_000n;); };
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (n++ < times) {
      const p = spawn('bash', [script], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: tmp } }); let out = '';
      p.stderr.on('data', (d) => { out += d; });
      p.stdout.on('data', (d) => {
        const first = !out.includes('up'); out += d; if (!first) return;
        for (let i = 0; i < 20; i++) { p.kill('SIGTERM'); pause(); }
      });
      const signal = await new Promise((r) => { p.on('close', (_, s) => { r(s); }); });
      if (!out.includes('tidied')) lost++;
      else if (signal !== 'SIGTERM' && !out.includes('unexpected EOF')) other = String(signal);
    }
  }));
  if (lost || other) { failed++; console.log(`FAIL  many signals at once: ${lost} of ${times} times without the clean-up${other ? `, ended with ${other}` : ''}`); }
  else console.log(`ok    many signals at once (${times} times)`);
}

// One signal to the whole group, as `kill -TERM -<group>` sends it, at a random moment of the first 60 ms. A program that the
// script is just starting is still a copy of the script then, and must not begin a clean-up of its own.
async function firstMoments(times: number): Promise<void> {
  const script = path.join(tmp, 'first.sh');
  write(script, `set -euo pipefail\nrefuse() { exit 1; }; docker() { sleep 0.01; }; mib=1024\n. ${path.join(here, 'container.sh')}\nfor ((i = 0; i < 60; i++)); do sleep 0.05 & wait $!; done; echo went on\n`);
  let n = 0; const bad = new Map<string, number>();
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (n++ < times) {
      const p = spawn('bash', [script], { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, TMPDIR: tmp } }); let out = '';
      p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
      const ended = new Promise((r) => { p.on('close', (code, s) => { r(s ?? code); }); });
      await sleep(Math.random() * 60); const sent = Date.now();
      try { process.kill(-p.pid!, 'SIGTERM'); } catch { /* the check below says so */ }
      const giveUp = setTimeout(() => { try { process.kill(-p.pid!, 'SIGKILL'); } catch { /* gone */ } }, 6000);
      const how = await ended; clearTimeout(giveUp); const slow = Date.now() - sent > 4000;
      const why = how !== 'SIGTERM' && !out.includes('unexpected EOF') ? `ended with ${String(how)}` : slow ? 'took more than 4 s' : '';
      if (why) bad.set(why, (bad.get(why) ?? 0) + 1);
    }
  }));
  if (bad.size) { failed++; console.log(`FAIL  a signal in the first moments: ${[...bad].map(([why, k]) => `${k} of ${times} ${why}`).join(', ')}`); }
  else console.log(`ok    a signal in the first moments (${times} times)`);
}

const silent = net.createServer(() => { /* a registry that never answers */ });
await new Promise<void>((r) => { silent.listen(0, '127.0.0.1', r); });
const registry = `127.0.0.1:${(silent.address() as net.AddressInfo).port}/x:1`;
const part = process.argv[2] ?? '';
const chosen = cases.filter((c) => c.name.includes(part)); const many = 'many signals at once'.includes(part); const first = 'a signal in the first moments'.includes(part);
try {
  if (many) await manySignals(120);
  if (first) await firstMoments(480);
  const queue = chosen.map((c, i) => [c, i] as const);
  await Promise.all(Array.from({ length: Number(process.env.CONTAINER_CHECK_JOBS ?? 4) }, async () => { for (let q = queue.shift(); q; q = queue.shift()) await one(q[0], q[1], registry); }));
} finally { silent.close(); (silent as unknown as { closeAllConnections?: () => void }).closeAllConnections?.(); fs.rmSync(tmp, { recursive: true, force: true }); }
const count = chosen.length + Number(many) + Number(first);
console.log(failed ? `FAIL  containers: ${failed} of ${count} cases` : `ok    containers: ${count} cases`);
process.exit(failed ? 1 : 0);
