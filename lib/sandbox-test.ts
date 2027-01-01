#!/usr/bin/env node
// lib/sandbox.ts: backend choice, the docker plan (hermetic, against a stub docker on PATH), the
// fail-closed `require`, the venv interpreter check, and (where the image is built) real containers
// that see no network and none of the host's files outside their mounts.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as sandbox from './sandbox.ts';

let n = 0;
const check = (name, fn) => { fn(); n++; console.log(`ok    ${name}`); };
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-sandbox-')));
const withEnv = (vars, fn) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v as string; }
  sandbox.resetBackend();
  try { return fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } sandbox.resetBackend(); }
};
const plan = (argv, o, name = 'n') => { const p = sandbox.dockerPlan(argv, o, name); assert.ok(!('error' in p), JSON.stringify(p)); return p as { args: string[]; clientEnv: Record<string, string>; name: string }; };
const mounts = (args: string[]) => args.flatMap((a, i) => (args[i - 1] === '--mount' ? [a] : []));
/** A stub docker that logs each call's argv and DOCKER_HOST, and sleeps on `run` / `image inspect` when asked. */
function stubDocker(dir) {
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin, { recursive: true }); const log = path.join(dir, 'docker.log');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
echo "host=\${DOCKER_HOST:-} secret=\${GA_SECRET:-} $*" >> ${log}
[ "$1" = run ] && [ -n "\${DOCKER_STUB_SLEEP_RUN:-}" ] && sleep "$DOCKER_STUB_SLEEP_RUN"
[ "$1" = image ] && [ -n "\${DOCKER_STUB_SLEEP_INSPECT:-}" ] && sleep "$DOCKER_STUB_SLEEP_INSPECT"
exit 0
`, { mode: 0o755 });
  return { bin, log, lines: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}

try {
  const work = path.join(tmp, 'repo'); const home = path.join(tmp, 'home'); const tool = path.join(tmp, 'tool');
  for (const d of [work, home, tool]) fs.mkdirSync(d);
  const exe = path.join(tool, 'x'); fs.writeFileSync(exe, '', { mode: 0o755 });
  const opts = { cwd: work, env: { HOME: home, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' }, timeoutMs: 30_000, rw: [work, home], ro: [] };

  // git as the tools find it: a directory without .git laid out like a repository must not be taken for one
  const gitSettings = '[safe]\n\tbareRepository = explicit\n';
  const homes = path.join(tmp, 'homes'); fs.mkdirSync(homes);
  const newHome = (name: string) => { const h = path.join(homes, name); fs.mkdirSync(h); return h; };
  const settingsOf = (h: string) => fs.readFileSync(path.join(h, '.gitconfig'), 'utf8');
  check('prepareHome: writes the git settings, over an older file, a link (never its target) or a directory', () => {
    const fresh = newHome('fresh'); assert.equal(sandbox.prepareHome(fresh, [fresh]), null); assert.equal(settingsOf(fresh), gitSettings);
    fs.writeFileSync(path.join(fresh, '.gitconfig'), 'old'); assert.equal(sandbox.prepareHome(fresh, [homes]), null); assert.equal(settingsOf(fresh), gitSettings);
    const target = path.join(homes, 'target'); fs.writeFileSync(target, 'keep', { mode: 0o400 });
    for (const to of [target, path.join(homes, 'missing')]) {
      const h = newHome(`link-${path.basename(to)}`); fs.symlinkSync(to, path.join(h, '.gitconfig'));
      assert.equal(sandbox.prepareHome(h, [h]), null); assert.equal(settingsOf(h), gitSettings); assert.ok(!fs.lstatSync(path.join(h, '.gitconfig')).isSymbolicLink());
    }
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep'); assert.equal(fs.statSync(target).mode & 0o777, 0o400); assert.ok(!fs.existsSync(path.join(homes, 'missing')));
    const dir = newHome('dir'); fs.mkdirSync(path.join(dir, '.gitconfig/x/y'), { recursive: true }); fs.chmodSync(path.join(dir, '.gitconfig/x'), 0);
    assert.equal(sandbox.prepareHome(dir, [dir]), null); assert.equal(settingsOf(dir), gitSettings);
  });
  check('prepareHome: a HOME that leads out of the writable paths is an error and nothing is written; one never in them is left alone', () => {
    const victim = newHome('victim'); fs.writeFileSync(path.join(victim, '.gitconfig'), 'mine');
    const rw = newHome('rw'); fs.symlinkSync(victim, path.join(rw, 'home'));
    assert.match(sandbox.prepareHome(path.join(rw, 'home'), [rw]) ?? '', /leads outside/);
    // the same HOME under another name of the writable path, and one below a directory that became a link
    const alias = path.join(homes, 'alias'); fs.symlinkSync(rw, alias);
    assert.match(sandbox.prepareHome(path.join(rw, 'home'), [alias]) ?? '', /leads outside/); assert.match(sandbox.prepareHome(path.join(alias, 'home'), [rw]) ?? '', /leads outside/);
    fs.mkdirSync(path.join(victim, 'sub')); assert.match(sandbox.prepareHome(path.join(rw, 'home/sub'), [alias]) ?? '', /leads outside/); assert.ok(!fs.existsSync(path.join(victim, 'sub/.gitconfig')));
    assert.equal(sandbox.prepareHome(victim, [rw]), null); assert.equal(sandbox.prepareHome(undefined, [rw]), null);
    // a HOME that is itself the writable path, replaced by a link that leads nowhere
    const nowhere = path.join(homes, 'nowhere'); fs.symlinkSync(path.join(homes, 'gone'), nowhere);
    assert.match(sandbox.prepareHome(nowhere, [nowhere]) ?? '', /leads outside/); assert.match(sandbox.prepareHome(path.join(nowhere, 'home'), [nowhere]) ?? '', /leads outside/);
    assert.equal(settingsOf(victim), 'mine');
  });
  check('prepareHome: a HOME that cannot be written is an error, not a throw, and the run does not start', () => {
    const missing = path.join(homes, 'rw', 'gone'); const out = path.join(homes, 'started');
    assert.match(sandbox.prepareHome(missing, [path.join(homes, 'rw')]) ?? '', /cannot write/);
    const r = withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => sandbox.run(['/bin/sh', '-c', `: > '${out}'`], { ...opts, env: { ...opts.env, HOME: missing }, rw: [path.join(homes, 'rw')] }));
    assert.notEqual(r.status, 0); assert.match(r.stderr, /cannot write/); assert.ok(!fs.existsSync(out));
  });
  check('run: git in a directory laid out like a repository runs nothing it names, also with every GIT_ variable dropped', () => {
    const laid = path.join(tmp, 'laid'); const marker = path.join(tmp, 'marker'); const script = path.join(tmp, 'mark.sh');
    for (const d of ['objects', 'refs']) fs.mkdirSync(path.join(laid, d), { recursive: true });
    fs.writeFileSync(script, `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(laid, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(laid, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = ${script}\n`);
    // as a measured tool does: no GIT_ variable of the caller's reaches git
    const argv = ['/bin/sh', '-c', 'for v in $(env | sed -n "s/^\\(GIT_[A-Z_0-9]*\\)=.*/\\1/p"); do unset "$v"; done; git ls-files; exit 0'];
    const h = newHome('git'); const env = { ...opts.env, PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: h };
    assert.equal(spawnSync(argv[0], argv.slice(1), { cwd: laid, env }).status, 0);
    assert.ok(fs.existsSync(marker), 'without the settings the script runs, so this check can fail'); fs.rmSync(marker);
    const r = withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => sandbox.run(argv, { ...opts, cwd: laid, env, rw: [h], ro: [laid] }));
    assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /bare repository/); assert.ok(!fs.existsSync(marker));
  });
  check('run: a relative HOME is the caller\'s, also where the tool runs in another directory', () => {
    const h = newHome('relative'); const r = withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => sandbox.run(['/bin/sh', '-c', 'echo "$HOME"; cat "$HOME/.gitconfig"'],
      { ...opts, cwd: tmp, env: { ...opts.env, HOME: path.relative(process.cwd(), h) }, rw: [h] }));
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, `${h}\n${gitSettings}`);
  });
  check('run: the git settings are in HOME before unshare starts', () => {
    const bin = path.join(tmp, 'stub-unshare'); fs.mkdirSync(bin); const h = newHome('unshare');
    fs.writeFileSync(path.join(bin, 'unshare'), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
    const r = withEnv({ GRAPH_ASSAY_ISOLATION: 'unshare', PATH: `${bin}:${process.env.PATH}` }, () => sandbox.run(['/bin/cat', path.join(h, '.gitconfig')], { ...opts, env: { ...opts.env, HOME: h }, rw: [h] }));
    assert.equal(r.isolation, 'unshare'); assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, gitSettings);
  });
  check('run: the git settings are in HOME before docker starts', () => {
    const d = path.join(tmp, 'stub-home'); const s = stubDocker(d); const h = newHome('docker');
    const r = withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${s.bin}:${process.env.PATH}` }, () => sandbox.run([exe], { ...opts, env: { ...opts.env, HOME: h }, rw: [work, h] }));
    assert.equal(r.status, 0, r.stderr); assert.equal(settingsOf(h), gitSettings); assert.equal(s.lines().filter((l) => / run /.test(l)).length, 1);
  });

  check('run: unshare, nice and docker come from the caller\'s PATH, never from the one the tool gets', () => {
    const d = path.join(tmp, 'tool-path'); const mine = path.join(d, 'mine'); const its = path.join(d, 'its'); const log = path.join(d, 'log');
    for (const [dir, who] of [[mine, 'mine'], [its, 'its']]) { fs.mkdirSync(dir, { recursive: true });
      for (const [name, shift] of [['unshare', 1], ['nice', 2]]) fs.writeFileSync(path.join(dir, String(name)), `#!/bin/sh\necho ${who} ${name} >> ${log}\nshift ${shift}\nexec "$@"\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\necho ${who} docker >> ${log}\n`, { mode: 0o755 }); }
    const ran = (how: string, over: Record<string, string> = {}) => { fs.rmSync(log, { force: true });
      const r = withEnv({ GRAPH_ASSAY_ISOLATION: how, PATH: `${mine}:${process.env.PATH}`, ...over }, () => sandbox.run(['/bin/sh', '-c', 'echo "$PATH"'], { ...opts, nice: true, env: { ...opts.env, PATH: `${its}:/usr/bin:/bin` } }));
      return { r, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] }; };
    const u = ran('unshare'); assert.equal(u.r.status, 0, u.r.stderr); assert.deepEqual(u.log, ['mine nice', 'mine unshare']); assert.equal(u.r.stdout, `${its}:/usr/bin:/bin\n`, 'the tool keeps its own PATH');
    const none = ran('none'); assert.equal(none.r.status, 0, none.r.stderr); assert.deepEqual(none.log, ['mine nice']);
    const dk = ran('docker'); assert.equal(dk.r.status, 0, dk.r.stderr); assert.deepEqual(dk.log, ['mine docker']);
    fs.mkdirSync(path.join(d, 'far', 'deep'), { recursive: true }); fs.symlinkSync(path.join(d, 'far', 'deep'), path.join(d, 'link')); fs.cpSync(mine, path.join(d, 'far', 'mine'), { recursive: true }); fs.mkdirSync(path.join(d, 'else'));
    assert.deepEqual(ran('docker', { PATH: `${d}/link/../mine` }).log, ['mine docker']); fs.renameSync(mine, path.join(d, 'else', 'mine')); assert.deepEqual(ran('docker', { PATH: `${d}/link/../mine` }).log, ['mine docker'], '`..` after a link is the parent of its target');
    fs.renameSync(path.join(d, 'else', 'mine'), mine);
    const gone = ran('unshare', { PATH: '/nonexistent' }); assert.equal(gone.r.status, 1); assert.match(gone.r.stderr, /(nice|unshare) is not on PATH/); assert.deepEqual(gone.log, []);
  });
  check('loading lib/sandbox.ts leaves only the entries of PATH and LD_LIBRARY_PATH that start at the root', () => {
    const says = (env: Record<string, string>) => { const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e',
      `await import(${JSON.stringify(path.join(import.meta.dirname, 'sandbox.ts'))}); console.log(JSON.stringify([process.env.PATH, process.env.LD_LIBRARY_PATH ?? null]))`], { encoding: 'utf8', cwd: tmp, env });
      assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
    assert.deepEqual(says({ PATH: `.:${tmp}::node_modules/.bin:/usr/bin:./x:`, LD_LIBRARY_PATH: 'lib:/opt/a;.;/opt/b:' }), [`${tmp}:/usr/bin`, '/opt/a:/opt/b']);
    assert.deepEqual(says({ PATH: '.::bin', LD_LIBRARY_PATH: '.;' }), ['/usr/bin:/bin', null]);
    assert.deepEqual(says({}), ['/usr/bin:/bin', null]);
  });
  check('every script that can start a program loads lib/sandbox.ts first', () => {
    // these start no program from a folder that holds a repository under test, or only node by its full path
    const EXEMPT = ['bin/cgqa', 'lib/sandbox-relay.ts', 'lib/typecheck.ts', 'tools/corpus-draw.ts', 'tools/corpus-screen.ts', 'tools/finish.ts', 'tools/fixture-links.ts', 'tools/maintainer-action.ts', 'tools/py-signature-check.ts'];
    const qa = path.dirname(import.meta.dirname); const files: string[] = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(path.join(qa, d), { withFileTypes: true })) { const f = path.join(d, e.name);
      if (e.isDirectory() && !/^(node_modules|\..*|runs)$/.test(e.name) && !/^fixtures\/./.test(f) && f !== 'oracle/test') walk(f);
      else if (e.isFile() && (/\.(ts|mts|mjs|js)$/.test(e.name) || d === 'bin') && !/test\.m?ts$/.test(e.name)) files.push(f); } };
    walk('');
    const text = (f: string) => fs.readFileSync(path.join(qa, f), 'utf8');
    // what a script loads before its own code runs: its static imports that are not of types alone; bin/graph-assay checks Node's version first
    const loads = (f: string) => [...text(f).matchAll(/^(?:import|export)\s+(?!type\b)(?:[^;'"]*?\sfrom\s+)?['"](\.[^'"]+)['"]/gm), ...(f === 'bin/graph-assay' ? text(f).matchAll(/^await import\('(\.[^']+)'\)/gm) : [])].map((m) => path.join(path.dirname(f), m[1]));
    const reaches = (f: string, seen = new Set<string>()): boolean => f === 'lib/sandbox.ts' || (!seen.has(f) && !!seen.add(f) && fs.existsSync(path.join(qa, f)) && loads(f).some((x) => reaches(x, seen)));
    const start = files.filter((f) => /['"](?:node:)?child_process['"]/.test(text(f)));
    assert.ok(start.length > 25 && ['bin/graph-assay', 'labels/labellers.ts', 'oracle/sandboxed.ts', 'tools/repro.ts'].every((f) => start.includes(f)), `the search finds the scripts: ${start.length}`);
    assert.deepEqual(start.filter((f) => !reaches(f)).sort(), EXEMPT);
  });

  check('GRAPH_ASSAY_ISOLATION picks the backend; an unknown value is an error', () => {
    for (const b of sandbox.BACKENDS) withEnv({ GRAPH_ASSAY_ISOLATION: b }, () => assert.equal(sandbox.backend(), b));
    withEnv({ GRAPH_ASSAY_ISOLATION: 'chroot' }, () => assert.throws(() => sandbox.backend(), /must be one of unshare, docker, none/));
  });

  check('docker: no network, no capabilities, no new privileges, read-only root, caller uid, bounded lifetime', () => {
    const a = plan([exe, 'index'], opts).args.join(' ');
    for (const f of ['--pull never', '--network none', '--cap-drop ALL', '--security-opt no-new-privileges', '--read-only', '--init', '--rm',
      `--user ${process.getuid()}:${process.getgid()}`, `${sandbox.SANDBOX_IMAGE} timeout -k 10 35 ${exe} index`]) assert.ok(a.includes(f), f);
    assert.ok(plan([exe], { ...opts, nice: true }).args.join(' ').endsWith(`timeout -k 10 35 nice -n 10 ${exe}`));
  });

  check('docker: mounts are the rw paths, the ro paths and the executable by itself; system dirs are refused', () => {
    const m = mounts(plan([exe], { ...opts, ro: [path.join(tmp, 'lib')] }).args);
    assert.deepEqual(m, [`type=bind,source=${work},target=${work}`, `type=bind,source=${home},target=${home}`,
      `type=bind,source=${path.join(tmp, 'lib')},target=${path.join(tmp, 'lib')},readonly`, `type=bind,source=${exe},target=${exe},readonly`]);
    withEnv({ GRAPH_ASSAY_SANDBOX_RO: '/opt/extra' }, () => assert.ok(mounts(plan([exe], opts).args).includes('type=bind,source=/opt/extra,target=/opt/extra,readonly')));
    assert.match((sandbox.dockerPlan([exe], { ...opts, ro: ['/usr/bin'] }, 'n') as any).error, /refusing to mount \/usr\/bin/);
  });

  check('docker: a symlinked dir, HOME or executable is reachable at the given path inside (K1/A3)', () => {
    const link = path.join(tmp, 'link'); fs.symlinkSync(work, link);
    const exeLink = path.join(tmp, 'exe-link'); fs.symlinkSync(exe, exeLink);
    const p = plan([exeLink, '--repo', link], { ...opts, cwd: link, rw: [link, home] });
    const m = mounts(p.args);
    assert.ok(m.includes(`type=bind,source=${work},target=${link}`), m.join('\n'));
    assert.ok(m.includes(`type=bind,source=${work},target=${work}`));
    assert.ok(p.args.join(' ').includes(`--workdir ${link}`));
    assert.ok(p.args.join(' ').endsWith(`${exe} --repo ${link}`), 'runs the real executable, keeps the given args');
  });

  check('docker: a path with a comma, quote or newline is refused, never split into mount options (G1)', () => {
    const inj = path.join(tmp, 'inj,source=' + home); fs.mkdirSync(inj, { recursive: true });
    assert.match((sandbox.dockerPlan([exe], { ...opts, cwd: inj, rw: [inj] }, 'n') as any).error, /comma, quote or line break/);
    const quoted = path.join(tmp, 'q"x'); fs.mkdirSync(quoted);
    assert.match((sandbox.dockerPlan([exe], { ...opts, rw: [quoted] }, 'n') as any).error, /comma, quote or line break/);
  });

  check('docker: timeoutMs 0 or unset means no inner timeout; DOCKER_* never reach the subject (G4/G5)', () => {
    for (const t of [0, undefined]) assert.ok(!plan([exe], { ...opts, timeoutMs: t }).args.includes('timeout'), String(t));
    const p = plan([exe], { ...opts, env: { ...opts.env, DOCKER_HOST: 'tcp://subject:1' } });
    assert.ok(!p.args.includes('DOCKER_HOST')); assert.notEqual(p.clientEnv.DOCKER_HOST, 'tcp://subject:1');
  });

  check('docker: the subject env travels by name, not on the command line; PATH is explicit (A6)', () => {
    const p = plan([exe], { ...opts, env: { ...opts.env, CODEGRAPH_X: 's3cr3t' } });
    assert.ok(!p.args.join(' ').includes('s3cr3t'));
    assert.ok(p.args.join(' ').includes('--env CODEGRAPH_X') && p.args.join(' ').includes('--env PATH=/usr/bin:/bin'));
    assert.equal(p.clientEnv.CODEGRAPH_X, 's3cr3t'); assert.equal(p.clientEnv.PATH, process.env.PATH);
  });

  check('docker: a TMPDIR outside the mounts moves under the sandbox HOME (K2)', () => {
    const p = plan([exe], { ...opts, env: { ...opts.env, TMPDIR: '/var/tmp/elsewhere' } });
    assert.equal(p.clientEnv.TMPDIR, path.join(home, 'tmp')); assert.ok(fs.existsSync(path.join(home, 'tmp')));
    assert.equal(plan([exe], { ...opts, env: { ...opts.env, TMPDIR: path.join(work, 't') } }).clientEnv.TMPDIR, path.join(work, 't'));
  });

  check('docker: every docker call reaches the same daemon (DOCKER_HOST), and a timeout removes the container (K3/A1)', () => {
    const s = stubDocker(path.join(tmp, 'stub1'));
    withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${s.bin}:${process.env.PATH}`, DOCKER_HOST: 'unix:///tmp/other.sock', DOCKER_STUB_SLEEP_RUN: '5' }, () => {
      const r = sandbox.run([exe], { ...opts, timeoutMs: 300, env: { ...opts.env, GA_SECRET: 'v' } });
      assert.ok(r.signal || r.error, 'the stub should have timed out');
    });
    const lines = s.lines(); const run = lines.find((l) => l.includes(' run '));
    const name = run.match(/--name (\S+)/)[1];
    for (const l of lines) assert.ok(l.startsWith('host=unix:///tmp/other.sock '), l);
    assert.ok(lines.some((l) => l.endsWith(`rm -f ${name}`)), lines.join('\n'));
    assert.ok(run.startsWith('host=unix:///tmp/other.sock secret=v '), 'the env value reaches the client, not its argv');
  });

  check('auto: a hung docker daemon falls back to none within the probe timeout, with a warning (A4)', () => {
    if (spawnSync('unshare', ['-rn', 'true']).status === 0) return; // unshare wins here; the docker probe is never reached
    const s = stubDocker(path.join(tmp, 'stub2'));
    withEnv({ GRAPH_ASSAY_ISOLATION: undefined, PATH: `${s.bin}:${process.env.PATH}`, DOCKER_STUB_SLEEP_INSPECT: '30' }, () => {
      const t0 = Date.now(); const err = console.error; const said = []; console.error = (m) => said.push(m);
      try { assert.equal(sandbox.backend(), 'none'); } finally { console.error = err; }
      assert.ok(Date.now() - t0 < 15_000, `probe took ${Date.now() - t0} ms`);
      assert.match(said.join('\n'), /no isolation: .*network access/);
    });
  });

  check('require: no isolation is a failed run, never a run with network', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      const marker = path.join(tmp, 'ran');
      const r = sandbox.run(['/bin/sh', '-c', `touch ${marker}`], { ...opts, require: true });
      assert.equal(r.status, 1); assert.match(r.stderr, /refusing to run without isolation/); assert.ok(!fs.existsSync(marker));
    });
  });

  check('a timeout kills the whole process group, not only the direct child (none backend)', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      const pidFile = path.join(tmp, 'sleep.pid'); fs.rmSync(pidFile, { force: true });
      const t0 = Date.now();
      const r = sandbox.run(['/bin/sh', '-c', `sleep 30 & echo $! > ${pidFile}; wait`], { ...opts, timeoutMs: 1000 });
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      try {
        assert.ok(r.signal, `no signal reported: status ${r.status}`); assert.equal(r.status, null);
        assert.ok(Date.now() - t0 < 20_000, 'returned long after the timeout');
        for (let i = 0; i < 50 && alive(); i++) spawnSync('sleep', ['0.1']);
        assert.ok(!alive(), 'the grandchild survived the timeout');
      } finally { if (alive()) process.kill(pid, 'SIGKILL'); }
    });
  });
  check('a tool killed by its own signal is reported as that signal, not 128+n (none backend, G1)', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      for (const sig of ['SIGSEGV', 'SIGKILL', 'SIGTERM', 'SIGABRT', 'SIGINT']) {
        const r = sandbox.run(['/bin/sh', '-c', `ulimit -c 0; kill -${sig.slice(3)} $$`], { ...opts, timeoutMs: 5000 });
        assert.deepEqual([r.status, r.signal], [null, sig], `kill -${sig.slice(3)}`);
      }
    });
  });
  for (const sig of ['SIGINT', 'SIGQUIT'] as const) check(`a terminal ${sig} to the foreground group reaches the tool, not only node (none backend, F1, G1)`, () => {
    const pidFile = path.join(tmp, `${sig}.pid`); fs.rmSync(pidFile, { force: true });
    const driver = path.join(tmp, `${sig}-driver.ts`);
    fs.writeFileSync(driver, `import * as sandbox from ${JSON.stringify(path.resolve(import.meta.dirname, 'sandbox.ts'))};
sandbox.run(['/bin/sh', '-c', ${JSON.stringify(`sleep 30 & echo $! > ${pidFile}; wait`)}], { cwd: ${JSON.stringify(work)}, env: { HOME: ${JSON.stringify(home)}, PATH: '/usr/bin:/bin' }, timeoutMs: 60000, rw: [], ro: [] });
`);
    // detached: the child leads its own group, like a terminal's foreground job
    const child = spawn(process.execPath, [driver], { detached: true, stdio: 'ignore', env: { ...process.env, GRAPH_ASSAY_ISOLATION: 'none' } });
    let pid = 0;
    try {
      for (let i = 0; i < 100 && !pid; i++) { try { pid = Number(fs.readFileSync(pidFile, 'utf8')) || 0; } catch { /* not yet */ } if (!pid) spawnSync('sleep', ['0.1']); }
      assert.ok(pid, 'the tool never started');
      const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      process.kill(-child.pid!, sig);
      for (let i = 0; i < 30 && alive(); i++) spawnSync('sleep', ['0.1']);
      assert.ok(!alive(), `the tool survived ${sig} to the foreground group`);
    } finally {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    }
  });
  check('a kill is judged at the deadline, not a rounded one (F8)', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      const r = sandbox.run(['/bin/sh', '-c', 'sleep 1.7; exit 124'], { ...opts, timeoutMs: 1500 });
      assert.deepEqual([r.status, r.signal], [null, 'SIGTERM']);
    });
  });
  check('an exit code is reported as itself, any value: 147-150 never stop the relay, 139 is no signal (S3, S9)', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      for (const code of [1, 129, 137, 139, 143, 147, 148, 149, 150, 255]) {
        const t0 = Date.now();
        const r = sandbox.run(['/bin/sh', '-c', `exit ${code}`], { ...opts, timeoutMs: 5000 });
        assert.deepEqual([r.status, r.signal], [code, null], `exit ${code}`);
        assert.ok(Date.now() - t0 < 4000, `exit ${code} took ${Date.now() - t0} ms`);
      }
    });
  });
  check('a crash leaves no core file in the working dir, and no shell job lines in stderr (S5, S9)', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      const r = sandbox.run(['/bin/sh', '-c', 'kill -SEGV $$'], { ...opts, timeoutMs: 5000 });
      assert.equal(r.signal, 'SIGSEGV');
      assert.ok(!fs.readdirSync(work).some((f) => /^core/.test(f)), `core file in ${work}`);
      assert.doesNotMatch(r.stderr, /Segmentation fault|Killed|dumped core/);
    });
  });
  check('nice applies with and without a timeout (S1)', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      for (const timeoutMs of [0, 5000]) {
        const r = sandbox.run(['/bin/sh', '-c', 'cut -d" " -f19 /proc/self/stat'], { ...opts, timeoutMs, nice: true });
        assert.equal(r.stdout.trim(), '10', `timeoutMs ${timeoutMs}: nice ${r.stdout.trim()}`);
      }
    });
  });
  check('a missing executable is a spawn error, as without a bound (S7)', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      const r = sandbox.run([path.join(tmp, 'no-such-tool')], { ...opts, timeoutMs: 5000 });
      assert.ok(r.error && /ENOENT/.test(String((r.error as any).code ?? r.error.message)), `no error: status ${r.status}`);
      assert.equal(r.status, null);
    });
  });
  check('output past maxBuffer is a failure, never status 0 (T2)', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      const r = sandbox.run(['/bin/sh', '-c', 'head -c 4000000 /dev/zero | tr "\\0" a; exit 0'], { ...opts, timeoutMs: 5000, maxBuffer: 1 << 20 });
      assert.notEqual(r.status, 0, `status ${r.status} signal ${r.signal}`);
      assert.ok(r.signal || r.error, 'no signal or error');
    });
  });
  check('a worker that ignores SIGTERM is killed after the timeout too (T3)', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      const pidFile = path.join(tmp, 't3.pid'); fs.rmSync(pidFile, { force: true });
      const t0 = Date.now();
      const r = sandbox.run(['/bin/sh', '-c', `(trap "" TERM; exec sleep 40) >/dev/null 2>&1 & echo $! > ${pidFile}; exec sleep 30`], { ...opts, timeoutMs: 1000 });
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      try {
        assert.equal(r.signal, 'SIGTERM');
        assert.ok(Date.now() - t0 < 14_000, `returned after ${Date.now() - t0} ms`);
        for (let i = 0; i < 30 && alive(); i++) spawnSync('sleep', ['0.1']);
        assert.ok(!alive(), 'the TERM-ignoring worker survived');
      } finally { if (alive()) process.kill(pid, 'SIGKILL'); }
    });
  });
  check('a worker left behind by a leader that exits 0 is killed, and run() returns at once (V1, V2)', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      const pidFile = path.join(tmp, 'v1.pid'); fs.rmSync(pidFile, { force: true });
      const t0 = Date.now();
      const r = sandbox.run(['/bin/sh', '-c', `sleep 25 & echo $! > ${pidFile}; exit 0`], { ...opts, timeoutMs: 2000 });
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      try {
        assert.ok(Date.now() - t0 < 5000, `returned after ${Date.now() - t0} ms`);
        assert.deepEqual([r.status, r.signal], [0, null]);
        for (let i = 0; i < 20 && alive(); i++) spawnSync('sleep', ['0.1']);
        assert.ok(!alive(), 'the worker survived its leader');
      } finally { if (alive()) process.kill(pid, 'SIGKILL'); }
    });
  });
  check('a run stopped at the backstop is a failure even when the tool exited 0 (V2)', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      // a worker that leaves the group and holds stdout keeps spawnSync waiting past the relay's result
      const pidFile = path.join(tmp, 'w4.pid'); fs.rmSync(pidFile, { force: true });
      const r = sandbox.run(['/bin/sh', '-c', `setsid sleep 40 & echo $! > ${pidFile}; sleep 0.3; exit 0`], { ...opts, timeoutMs: 500 });
      try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* gone */ }
      assert.deepEqual([r.status, (r.error as any)?.code], [null, 'ETIMEDOUT']);
    });
  });
  check("the tool's NODE_OPTIONS reach the tool, not the relay (T4)", () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      const r = sandbox.run(['/bin/sh', '-c', 'echo "[$NODE_OPTIONS]"'], { ...opts, env: { ...opts.env, NODE_OPTIONS: '--require /nonexistent-preload.js' }, timeoutMs: 5000 });
      assert.deepEqual([r.status, r.stdout.trim()], [0, '[--require /nonexistent-preload.js]'], r.stderr);
    });
  });
  check('a timeout past 2^31 ms does not fire at once', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      const r = sandbox.run(['/bin/sh', '-c', 'sleep 0.3; echo done'], { ...opts, timeoutMs: 3_000_000_000 });
      assert.deepEqual([r.status, r.signal, r.stdout.trim()], [0, null, 'done'], r.stderr);
    });
  });
  check('a signal right after the bound starts still stops the tool (S4)', () => {
    const marks = path.join(tmp, 's4'); fs.mkdirSync(marks, { recursive: true });
    const driver = path.join(tmp, 's4-driver.ts');
    fs.writeFileSync(driver, `import * as sandbox from ${JSON.stringify(path.resolve(import.meta.dirname, 'sandbox.ts'))};
sandbox.run(['/bin/sh', '-c', 'echo $$ > ' + process.argv[2] + '; exec sleep 30'], { cwd: ${JSON.stringify(work)}, env: { HOME: ${JSON.stringify(home)}, PATH: '/usr/bin:/bin' }, timeoutMs: 60000, rw: [], ro: [] });
`);
    const left: number[] = [];
    for (let i = 0; i < 12; i++) {
      const pidFile = path.join(marks, `${i}.pid`);
      const child = spawn(process.execPath, [driver, pidFile], { detached: true, stdio: 'ignore', env: { ...process.env, GRAPH_ASSAY_ISOLATION: 'none' } });
      spawnSync('sleep', [String(0.04 + i * 0.015)]);
      try { process.kill(-child.pid!, 'SIGINT'); } catch { /* gone */ }
      spawnSync('sleep', ['1.5']);
      const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0;
      if (pid) { try { process.kill(pid, 0); left.push(pid); process.kill(pid, 'SIGKILL'); } catch { /* dead */ } }
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
    }
    assert.deepEqual(left, [], 'tools left running after an early SIGINT');
  });
  check('a command that finishes in time, or exits 124 by itself, is not reported as killed', () => {
    withEnv({ GRAPH_ASSAY_ISOLATION: 'none' }, () => {
      const ok = sandbox.run(['/bin/sh', '-c', 'echo hi'], { ...opts, timeoutMs: 5000 });
      assert.equal(ok.status, 0); assert.equal(ok.signal, null); assert.equal(ok.stdout.trim(), 'hi');
      const own = sandbox.run(['/bin/sh', '-c', 'exit 124'], { ...opts, timeoutMs: 5000 });
      assert.equal(own.status, 124); assert.equal(own.signal, null);
      const none = sandbox.run(['/bin/sh', '-c', 'echo free'], { ...opts, timeoutMs: 0 });
      assert.equal(none.status, 0); assert.equal(none.stdout.trim(), 'free');
    });
  });

  check('venv: the interpreter must be exactly the image Python or under a GRAPH_ASSAY_SANDBOX_RO prefix (K4/A7/K8)', () => {
    const venv = path.join(tmp, 'venv'); fs.mkdirSync(path.join(venv, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(venv, 'pyvenv.cfg'), 'home = /usr/bin\n');
    const script = path.join(venv, 'bin', 'tool'); fs.writeFileSync(script, '');
    const link = (to) => { fs.rmSync(path.join(venv, 'bin', 'python3'), { force: true }); fs.symlinkSync(to, path.join(venv, 'bin', 'python3')); };
    const brew = path.join(tmp, 'brew', 'bin'); fs.mkdirSync(brew, { recursive: true }); fs.writeFileSync(path.join(brew, 'python3.14'), '');
    fs.symlinkSync(path.join(tmp, 'brew'), path.join(tmp, 'brew-link'));
    if (fs.existsSync(sandbox.IMAGE_PYTHON)) { link(sandbox.IMAGE_PYTHON); assert.deepEqual(sandbox.venvOf(script), { root: venv, error: null }); }
    link('/bin/sh'); assert.match(sandbox.venvOf(script).error, /no Python at \//);
    // `python3 -m venv` links bin/python3 -> /usr/bin/python3: it resolves to python3.12 on the host,
    // but the image has no /usr/bin/python3 (V1)
    link('/usr/bin/python3'); assert.match(sandbox.venvOf(script).error, /no Python at \/usr\/bin\/python3,/);
    fs.rmSync(path.join(venv, 'bin', 'python3')); fs.symlinkSync(path.join(tmp, 'gone'), path.join(venv, 'bin', 'python3'));
    assert.match(sandbox.venvOf(script).error, /dangling|no Python at/);
    link(path.join(brew, 'python3.14')); assert.match(sandbox.venvOf(script).error, /no Python at .*brew/);
    withEnv({ GRAPH_ASSAY_SANDBOX_RO: path.join(tmp, 'brew-link') }, () => assert.equal(sandbox.venvOf(script).error, null));
    // a venv made through a symlinked dir keeps that path in its scripts: it is mounted there too (G2)
    const store = path.join(tmp, 'store'); fs.mkdirSync(path.join(store, 'v', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(store, 'v', 'pyvenv.cfg'), ''); fs.writeFileSync(path.join(store, 'v', 'bin', 'tool'), '');
    if (fs.existsSync(sandbox.IMAGE_PYTHON)) fs.symlinkSync(sandbox.IMAGE_PYTHON, path.join(store, 'v', 'bin', 'python3'));
    else fs.writeFileSync(path.join(store, 'v', 'bin', 'python3'), '');
    fs.symlinkSync(store, path.join(tmp, 'lnk'));
    const viaLink = path.join(tmp, 'lnk', 'v', 'bin', 'tool');
    assert.equal(sandbox.venvOf(viaLink).root, path.join(tmp, 'lnk', 'v'));
    assert.ok(mounts(plan([viaLink], { ...opts, venv: true }).args).includes(`type=bind,source=${path.join(store, 'v')},target=${path.join(tmp, 'lnk', 'v')},readonly`));
    // the plan mounts the venv, or refuses with the message; a missing script is left to fail as a spawn
    assert.match((sandbox.dockerPlan([script], { ...opts, venv: true }, 'n') as any).error, /no Python at .*brew/);
    assert.ok(!('error' in sandbox.dockerPlan([path.join(tmp, 'missing', 'tool')], { ...opts, venv: true }, 'n')));
  });

  check('within/confined: a link out of the root is refused; inside, missing or nested paths are fine (V3)', () => {
    const root = path.join(tmp, 'root'); fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    fs.symlinkSync(tmp, path.join(root, 'out-link')); fs.symlinkSync(path.join(root, 'sub'), path.join(root, 'in-link'));
    assert.equal(sandbox.within(root, path.join(root, 'sub', 'f.db')), true);
    assert.equal(sandbox.within(root, path.join(root, 'in-link', 'f.db')), true);
    assert.equal(sandbox.within(root, path.join(root, 'out-link')), false);
    assert.equal(sandbox.within(root, path.join(root, 'out-link', 'f.db')), false);
    assert.throws(() => sandbox.confined(root, path.join(root, 'out-link')), /leads outside/);
  });

  check('vet: a link, FIFO or other special file anywhere in a tool output tree is refused; plain trees pass (R3-1/R3-4)', () => {
    const t = path.join(tmp, 'vet'); fs.mkdirSync(path.join(t, 'a', 'b'), { recursive: true }); fs.writeFileSync(path.join(t, 'a', 'b', 'db'), '');
    assert.equal(sandbox.vet(t), null); assert.equal(sandbox.vet(path.join(tmp, 'no-such')), null);
    fs.symlinkSync(path.join(os.homedir(), '.bashrc'), path.join(t, 'a', 'b', 'db-shm'));
    assert.match(sandbox.vet(t), /db-shm is a link/);
    fs.rmSync(path.join(t, 'a', 'b', 'db-shm')); spawnSync('mkfifo', [path.join(t, 'a', 'fifo')]);
    if (fs.existsSync(path.join(t, 'a', 'fifo'))) assert.match(sandbox.vet(t), /fifo is not a plain file/);
    const l = path.join(tmp, 'vet-link'); fs.symlinkSync(t, l); assert.match(sandbox.vet(l), /is a link/);
    assert.equal(sandbox.vetAll(path.join(t, 'a', 'b'), path.join(tmp, 'no-such')), null);
  });

  check('docker: a rw dir inside a ro one is mounted after it, whatever the order given (#51)', () => {
    const out = path.join(work, '.out'); fs.mkdirSync(out, { recursive: true });
    const m = mounts(plan([exe], { ...opts, rw: [out, home], ro: [work] }).args);
    assert.deepEqual(m.slice(0, 3), [`type=bind,source=${home},target=${home}`, `type=bind,source=${work},target=${work},readonly`,
      `type=bind,source=${out},target=${out}`]);
  });

  check('docker: a rw dir inside a ro one must really be there: a link to the root, .git or any other dir is refused (#52 F1)', () => {
    const root = path.join(tmp, 'f1'); fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    const elsewhere = path.join(tmp, 'f1-host'); fs.mkdirSync(elsewhere);
    for (const target of ['.', '.git', elsewhere]) {
      const out = path.join(root, '.out'); fs.rmSync(out, { force: true }); fs.symlinkSync(target, out);
      assert.match((sandbox.dockerPlan([exe], { ...opts, cwd: root, rw: [out, home], ro: [root] }, 'n') as any).error ?? 'planned', /must be a plain directory|read-only and read-write/, `.out -> ${target}`);
    }
    fs.rmSync(path.join(root, '.out')); fs.mkdirSync(path.join(root, '.out'));
    assert.ok(!('error' in sandbox.dockerPlan([exe], { ...opts, cwd: root, rw: [path.join(root, '.out'), home], ro: [root] }, 'n')));
    // the same place both read-only and read-write is refused, also when a ro link leads to a rw dir
    assert.match((sandbox.dockerPlan([exe], { ...opts, rw: [work, home], ro: [work] }, 'n') as any).error, /read-only and read-write/);
    const homeLink = path.join(tmp, 'f1-home-link'); fs.symlinkSync(home, homeLink);
    assert.match((sandbox.dockerPlan([exe], { ...opts, rw: [work, home], ro: [homeLink] }, 'n') as any).error, /read-only and read-write/);
  });

  check('docker: the nesting check follows real paths, only for the dir that holds the rw one (#52 V2/V3/V4)', () => {
    // V2: a repo reached through a link that sits under another ro mount (a SANDBOX_RO prefix) is fine
    const t = path.join(tmp, 'v2'); const disk = path.join(t, 'disk', 'work'); const top = path.join(t, 'top');
    fs.mkdirSync(path.join(disk, '.codegraph'), { recursive: true }); fs.mkdirSync(top); fs.symlinkSync(disk, path.join(top, 'work'));
    const viaLink = path.join(top, 'work');
    const ok = sandbox.dockerPlan([exe], { ...opts, cwd: viaLink, rw: [path.join(viaLink, '.codegraph'), home], ro: [viaLink, top] }, 'n');
    assert.ok(!('error' in ok), JSON.stringify(ok));
    // V3: the ro dir named through a link, the rw dir by its real path, and a link to .git there
    fs.mkdirSync(path.join(disk, '.git')); fs.rmSync(path.join(disk, '.codegraph'), { recursive: true }); fs.symlinkSync('.git', path.join(disk, '.codegraph'));
    assert.match((sandbox.dockerPlan([exe], { ...opts, rw: [path.join(disk, '.codegraph'), home], ro: [viaLink] }, 'n') as any).error ?? 'planned', /must be a plain directory/);
    // V4: a child named `..out` is a child, not a parent step
    fs.symlinkSync('.git', path.join(disk, '..out'));
    assert.match((sandbox.dockerPlan([exe], { ...opts, rw: [path.join(disk, '..out'), home], ro: [disk] }, 'n') as any).error ?? 'planned', /must be a plain directory/);
  });

  check('outputDir: emptying a dir the tool left unreadable or too deep works, through remove() (#52 V5)', () => {
    if (process.getuid?.() === 0) return;
    const out = path.join(tmp, 'v5'); fs.mkdirSync(path.join(out, 'locked', 'x'), { recursive: true }); fs.chmodSync(path.join(out, 'locked'), 0o000);
    assert.equal(sandbox.outputDir(out, true), null);
    assert.deepEqual(fs.readdirSync(out), []);
  });

  check('outputDir: a link or file there is removed (never its target), a dir is kept or emptied, a missing parent fails (#52 F1/F2/F4)', () => {
    const root = path.join(tmp, 'od'); fs.mkdirSync(root); const victim = path.join(tmp, 'od-victim'); fs.mkdirSync(victim); fs.writeFileSync(path.join(victim, 'f'), 'host');
    const out = path.join(root, '.out');
    fs.symlinkSync(victim, out); assert.equal(sandbox.outputDir(out), null);
    assert.ok(fs.lstatSync(out).isDirectory() && !fs.lstatSync(out).isSymbolicLink()); assert.equal(fs.readFileSync(path.join(victim, 'f'), 'utf8'), 'host');
    fs.writeFileSync(path.join(out, 'old'), ''); assert.equal(sandbox.outputDir(out), null); assert.deepEqual(fs.readdirSync(out), ['old']);
    assert.equal(sandbox.outputDir(out, true), null); assert.deepEqual(fs.readdirSync(out), []);
    fs.rmSync(out, { recursive: true }); fs.writeFileSync(out, 'file'); assert.equal(sandbox.outputDir(out), null); assert.ok(fs.statSync(out).isDirectory());
    assert.match(sandbox.outputDir(path.join(tmp, 'no-such-repo', '.out')), /cannot prepare .*ENOENT/);
    assert.equal(fs.existsSync(path.join(tmp, 'no-such-repo')), false);
  });

  check('remove: a tree too deep for one path (ENAMETOOLONG) is removed, never thrown (#52 F3)', () => {
    const d = path.join(tmp, 'deep'); fs.mkdirSync(d); const cwd = process.cwd();
    try { process.chdir(d); for (let i = 0; i < 40; i++) { fs.mkdirSync('d'.repeat(200)); process.chdir('d'.repeat(200)); } } finally { process.chdir(cwd); }
    assert.doesNotThrow(() => sandbox.remove(d));
    assert.equal(fs.existsSync(d), false);
  });

  check('remove: no mode changes outside the tree, through a link in its place or a hard link in it; locked dirs still go', () => {
    if (process.getuid?.() === 0) { console.log('note: running as root, which can delete anything; modes not checked'); return; }
    const host = path.join(tmp, 'rm-host'); fs.mkdirSync(path.join(host, 'd'), { recursive: true }); const f = path.join(host, 'f'); fs.writeFileSync(f, 'host'); fs.chmodSync(f, 0o400); fs.chmodSync(path.join(host, 'd'), 0o500);
    const modes = () => [f, path.join(host, 'd')].map((x) => fs.statSync(x).mode & 0o777);
    const repo = path.join(tmp, 'rm-repo'); fs.mkdirSync(repo); const out = path.join(repo, '.out'); const said: string[] = []; const error = console.error;
    for (const to of [host, f]) {
      fs.symlinkSync(to, out); fs.chmodSync(repo, 0o500); console.error = (m: string) => { said.push(m); }; // the link cannot be deleted there
      try { sandbox.remove(out); assert.match(sandbox.outputDir(out) ?? 'prepared', /cannot prepare/); } finally { console.error = error; fs.chmodSync(repo, 0o700); }
      assert.deepEqual(modes(), [0o400, 0o500], `a link to ${to}`); fs.unlinkSync(out);
    }
    assert.deepEqual(said, Array(4).fill(`[graph-assay] could not remove ${out}`));
    const inner = path.join(out, 'a', '-b'); fs.mkdirSync(inner, { recursive: true }); fs.linkSync(f, path.join(inner, 'f')); fs.symlinkSync(host, path.join(inner, 'l')); fs.chmodSync(inner, 0o100); fs.chmodSync(path.dirname(inner), 0);
    sandbox.remove(out); assert.equal(fs.existsSync(out), false); assert.deepEqual(modes(), [0o400, 0o500], 'a hard link'); assert.equal(fs.readFileSync(f, 'utf8'), 'host');
    // too deep for one path, with locked dirs near the bottom
    fs.mkdirSync(out); const cwd = process.cwd();
    try { process.chdir(out); for (let i = 0; i < 40; i++) { fs.mkdirSync('d'.repeat(200)); process.chdir('d'.repeat(200)); } fs.mkdirSync('x/y', { recursive: true }); fs.chmodSync('x', 0); fs.chmodSync('.', 0o500); } finally { process.chdir(cwd); }
    sandbox.remove(out); assert.equal(fs.existsSync(out), false, 'deep and locked');
  });
  check('remove() unlocks the path it deletes: `..` through a link, relative, starting with -', () => {
    if (process.getuid?.() === 0) return;
    const at = path.join(tmp, 'rm-dots'); fs.mkdirSync(path.join(at, 'far/sub'), { recursive: true }); fs.symlinkSync('far/sub', path.join(at, 'ln')); fs.mkdirSync(path.join(at, 'x'), { mode: 0o500 });
    const cwd = process.cwd(); process.chdir(at);
    try {
      for (const [p, real] of [['ln/../x', 'far/x'], ['-R', '-R'], [path.join(at, 'far/y'), 'far/y']]) {
        fs.mkdirSync(`./${real}/a/b`, { recursive: true }); fs.chmodSync(`./${real}/a`, 0); fs.chmodSync(`./${real}`, 0);
        sandbox.remove(p); assert(!fs.existsSync(`./${real}`), p);
      }
      assert.equal(fs.statSync('x').mode & 0o777, 0o500, 'the directory `..` as text would name');
      // to the system, a link with a trailing slash is the directory it leads to
      fs.mkdirSync('host/d', { recursive: true }); fs.chmodSync('host/d', 0o500); fs.symlinkSync('../host', 'far/link'); fs.chmodSync('far', 0o500);
      const error = console.error; console.error = () => {}; try { sandbox.remove('far/link/'); } finally { console.error = error; fs.chmodSync('far', 0o700); }
      assert.equal(fs.statSync('host/d').mode & 0o777, 0o500, 'a link with a trailing slash');
      // so is one with `/.`, and `/..` is the directory above that one: neither is an entry that can be deleted
      fs.chmodSync('far', 0o500); console.error = () => {};
      try { for (const p of ['far/link/.', 'far/link/.//', 'far/link/..', 'far/link/d/..', 'far/link/d/../.']) { sandbox.remove(p); assert.equal(fs.statSync('host/d').mode & 0o777, 0o500, p); } } finally { console.error = error; fs.chmodSync('far', 0o700); }
      assert(fs.existsSync('host/d') && fs.existsSync('x'), 'nothing outside is deleted');
      const start = performance.now(); sandbox.remove(`no${'/'.repeat(34)}entry`); assert(performance.now() - start < 5000, 'a run of slashes is read once');
      sandbox.remove('far/link/'); assert(!fs.existsSync('far/link')); assert(fs.existsSync('host/d'), 'the link goes, not what it leads to');
    } finally { process.chdir(cwd); }
  });

  check('within: a missing path whose .. steps back through a link out of the root is outside (#52 F5)', () => {
    const root = path.join(tmp, 'f5'); fs.mkdirSync(root); fs.symlinkSync(tmp, path.join(root, 'out-link'));
    assert.equal(sandbox.within(root, `${root}/nodir/../out-link/f`), false);
  });

  check('within: a missing path under a missing dir is inside, not "leads outside" (D3)', () => {
    const root = path.join(tmp, 'root3'); fs.mkdirSync(root); fs.symlinkSync(tmp, path.join(root, 'out-link'));
    assert.equal(sandbox.within(root, path.join(root, 'no-index', 'sub', 'f.db')), true);
    assert.doesNotThrow(() => sandbox.confined(root, path.join(root, '.codegraph', 'codegraph.db')));
    assert.equal(sandbox.within(root, path.join(root, 'out-link', 'missing', 'f.db')), false);
    assert.equal(sandbox.within(root, path.join(root, 'missing', '..', '..', 'f.db')), false);
  });

  check('vet: an unreadable dir is a message, not a throw; remove() clears it (D2)', () => {
    if (process.getuid?.() === 0) { console.log('note: running as root; unreadable dirs not checked'); return; }
    const t = path.join(tmp, 'vet2'); fs.mkdirSync(path.join(t, 'locked', 'deep'), { recursive: true }); fs.chmodSync(path.join(t, 'locked'), 0o000);
    let bad: string | null = null;
    assert.doesNotThrow(() => { bad = sandbox.vet(t); });
    assert.match(bad, /cannot check .*locked \(EACCES\)/);
    sandbox.remove(t);
    assert.equal(fs.existsSync(t), false);
  });

  check('within: a dangling link or a loop counts as outside (R3-3)', () => {
    const root = path.join(tmp, 'root2'); fs.mkdirSync(root);
    fs.symlinkSync(path.join(tmp, 'gone-dir'), path.join(root, 'dangling')); fs.symlinkSync('loop', path.join(root, 'loop'));
    assert.equal(sandbox.within(root, path.join(root, 'dangling')), false);
    assert.equal(sandbox.within(root, path.join(root, 'loop')), false);
    assert.equal(sandbox.within(root, path.join(root, 'new.db')), true);
  });

  check('venv reached through a link outside it: only the venv counts as mounted (N1); a CR in a path is refused (N4)', () => {
    const x = path.join(tmp, 'n1'); fs.mkdirSync(path.join(x, 'venv', 'bin'), { recursive: true }); fs.mkdirSync(path.join(x, 'home', '.local', 'py'), { recursive: true });
    fs.mkdirSync(path.join(x, 'home', '.local', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(x, 'venv', 'pyvenv.cfg'), ''); fs.writeFileSync(path.join(x, 'venv', 'bin', 'cgr'), '');
    fs.writeFileSync(path.join(x, 'home', '.local', 'py', 'python3.12'), '');
    fs.symlinkSync(path.join(x, 'home', '.local', 'py', 'python3.12'), path.join(x, 'venv', 'bin', 'python3'));
    fs.symlinkSync(path.join(x, 'venv', 'bin', 'cgr'), path.join(x, 'home', '.local', 'bin', 'cgr'));
    assert.match(sandbox.venvOf(path.join(x, 'home', '.local', 'bin', 'cgr')).error, /no Python at .*\.local\/py\/python3\.12/);
    const cr = path.join(tmp, 'ab\r'); fs.mkdirSync(cr);
    assert.match((sandbox.dockerPlan([exe], { ...opts, rw: [cr] }, 'n') as any).error, /line break/);
  });

  const built = spawnSync('docker', ['image', 'inspect', sandbox.SANDBOX_IMAGE], { stdio: 'ignore', env: sandbox.dockerEnv() }).status === 0;
  if (!built) console.log(`note: ${sandbox.SANDBOX_IMAGE} not built; real-container checks skipped`);
  else {
    check('docker (real): only loopback, none of the host home outside the mounts, repo writable, tool read-only', () => {
      const secret = path.join(os.homedir(), '.cache'); // exists on any host that ran setup; never mounted
      withEnv({ GRAPH_ASSAY_ISOLATION: 'docker' }, () => {
        const r = sandbox.run(['/bin/sh', '-c', `ls /sys/class/net; test -e ${secret} && echo LEAK; echo x > ${work}/w && echo WROTE; touch ${tool}/t 2>/dev/null || echo RO`],
          { ...opts, ro: [tool] });
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(r.stdout.trim().split('\n'), ['lo', 'WROTE', 'RO']);
      });
    });
    check('docker (real): the repo and its .git are read-only, its output dir writable: no git config or link plant reaches the host (D1)', () => {
      const repo = path.join(tmp, 'd1'); const out = path.join(repo, '.out'); fs.mkdirSync(path.join(repo, '.git'), { recursive: true }); fs.mkdirSync(out);
      fs.writeFileSync(path.join(repo, '.git', 'config'), '[core]\n'); fs.writeFileSync(path.join(repo, 'a.ts'), 'x\n');
      withEnv({ GRAPH_ASSAY_ISOLATION: 'docker' }, () => {
        const r = sandbox.run(['/bin/sh', '-c', [
          `printf '[core]\\n\\tfsmonitor = touch ${tmp}/PWNED\\n' >> .git/config 2>/dev/null || echo GIT-RO`,
          `ln -sf ${os.homedir()}/.bashrc tsconfig.graph-assay-oracle.json 2>/dev/null || echo ROOT-RO`,
          `ln -sf ${os.homedir()}/.bashrc a.ts 2>/dev/null || echo SRC-RO`,
          'echo y > .out/db && echo OUT-RW'].join('; ')], { ...opts, cwd: repo, rw: [out, home], ro: [repo] });
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(r.stdout.trim().split('\n'), ['GIT-RO', 'ROOT-RO', 'SRC-RO', 'OUT-RW']);
      });
      assert.equal(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8'), '[core]\n');
      assert.equal(fs.lstatSync(path.join(repo, 'a.ts')).isFile(), true);
      // the host's own git in the copy afterwards runs nothing the tool planted
      spawnSync('git', ['-C', repo, 'status'], { stdio: 'ignore' });
      assert.equal(fs.existsSync(path.join(tmp, 'PWNED')), false);
    });
    check('docker (real): a repo reached through a symlink is the repo inside (K1/A3)', () => {
      const link = path.join(tmp, 'link2'); fs.symlinkSync(work, link);
      withEnv({ GRAPH_ASSAY_ISOLATION: 'docker' }, () => {
        const r = sandbox.run(['/bin/sh', '-c', `cat ${link}/w && pwd`], { ...opts, cwd: link, rw: [link, home] });
        assert.equal(r.status, 0, r.stderr); assert.deepEqual(r.stdout.trim().split('\n'), ['x', link]);
      });
    });
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`${n}/${n} sandbox checks`);
