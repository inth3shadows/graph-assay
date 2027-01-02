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
/** A stub docker that logs each call's argv and DOCKER_HOST, and sleeps on `run` when asked. */
function stubDocker(dir) {
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin, { recursive: true }); const log = path.join(dir, 'docker.log');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
echo "host=\${DOCKER_HOST:-} secret=\${GA_SECRET:-} $*" >> ${log}
[ "$1" = run ] && [ -n "\${DOCKER_STUB_SLEEP_RUN:-}" ] && sleep "$DOCKER_STUB_SLEEP_RUN"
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
      `--user ${process.getuid()}:${process.getgid()}`, `${sandbox.SANDBOX_IMAGE} /usr/bin/timeout -k 10 35 ${exe} index`]) assert.ok(a.includes(f), f);
    assert.ok(plan([exe], { ...opts, nice: true }).args.join(' ').endsWith(`/usr/bin/timeout -k 10 35 /usr/bin/nice -n 10 ${exe}`));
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
    for (const t of [0, undefined]) assert.ok(!plan([exe], { ...opts, timeoutMs: t }).args.includes('/usr/bin/timeout'), String(t));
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

  // Stand-ins for the programs that isolate, first on PATH: `says` is what each prints on stderr (or, for docker, on stdout) and how it ends.
  const REFUSED = `echo 'unshare: unshare failed: Operation not permitted' >&2; exit 1`;
  const NO_IMAGE = `echo 'IMAGE ID'`; // the heading alone
  let sets = 0;
  const standIns = (progs: Record<string, string>) => { const d = path.join(tmp, `stand-ins-${++sets}`); fs.mkdirSync(d);
    for (const [name, sh] of Object.entries(progs)) fs.writeFileSync(path.join(d, name), `#!/bin/sh\n${sh}\n`, { mode: 0o755 }); return d; };
  const choice = (progs: Record<string, string>, ms = 20_000) => withEnv({ GRAPH_ASSAY_ISOLATION: undefined, PATH: `${standIns(progs)}:${process.env.PATH}` }, () => {
    const err = console.error; const said: string[] = []; console.error = (m) => said.push(m); const t0 = Date.now();
    try { return { how: sandbox.backend(ms), said, ms: Date.now() - t0 }; } catch (e) { assert.throws(() => sandbox.backend(ms), (again) => again === e, 'the error is kept'); return { error: e as Error, said, ms: Date.now() - t0 }; } finally { console.error = err; } });
  check('auto: a docker that gives no usable answer stops the choice within its time limit, and never means no isolation', () => {
    for (const [what, docker, why, ms] of [
      ['deaf to SIGTERM', 'trap "" TERM; sleep 12 & wait; sleep 12', /docker gave no answer in 1 s/, 1000],
      ['a child holds its output open', 'sleep 12 & exit 1', /docker gave no answer in 1 s/, 1000],
      ['killed', 'kill -KILL $$', /docker was ended by SIGKILL/, 20_000], ...(process.platform === 'linux' ? [['killed by a signal without a name', 'kill -42 $$', /docker was ended by a signal/, 20_000] as const] : []),
      ['no daemon', `echo 'failed to connect to the docker API at unix:///x.sock' >&2; exit 1`, /docker ended with 1: failed to connect to the docker API/, 20_000],
      ['no daemon, and a warning about a file', `echo 'WARNING: Error loading config file: open /x/config.json: permission denied' >&2; echo 'failed to connect to the docker API at unix:///x.sock' >&2; exit 1`, /docker ended with 1: WARNING/, 20_000],
      ['a refusal, and then another reason', `echo 'permission denied while trying to connect to the docker API at unix:///x.sock' >&2; echo 'failed to connect to the docker API at unix:///x.sock' >&2; exit 1`, /docker ended with 1: permission denied/, 20_000],
      ['cannot run', 'exit 126', /docker ended with 126/, 20_000],
      ['a socket with a name like a refusal', `echo 'failed to connect to the docker API at unix:///permission denied while trying to connect to the docker.sock' >&2; exit 1`, /docker ended with 1: failed/, 20_000],
      ['a file that was cut short', '', /docker ended with 0: it said nothing/, 20_000], ['no heading', 'echo 0123456789ab', /docker ended with 0: 0123456789ab/, 20_000],
      ['no ID', `${NO_IMAGE}; echo hello`, /docker ended with 0: IMAGE ID \| hello/, 20_000], ['a row that cannot be read', `${NO_IMAGE}; printf '\\302\\240\\n'`, /docker ended with 0: IMAGE ID/, 20_000], ['a table that was cut short', `printf 'IMAGE ID'`, /docker ended with 0: IMAGE ID/, 20_000]] as const) {
      const r = choice({ unshare: REFUSED, docker }, ms); assert.ok(r.error instanceof sandbox.NoAnswer, `${what}: ${r.how}`); assert.match(r.error.message, why, what);
      assert.match(r.error.message, /no tool was started.*GRAPH_ASSAY_ISOLATION=none/, what); assert.ok(r.ms < ms + 9_000, `${what}: ${r.ms} ms`); assert.deepEqual(r.said, [], what);
    }
  });
  check('auto: an unshare that gives no usable answer stops the choice too, also where docker works', () => {
    const docker = 'echo "IMAGE ID"; echo 0123456789ab';
    for (const [what, unshare] of [['another text', `echo 'unshare: unshare failed: Resource temporarily unavailable' >&2; exit 1`], ['the words of another program', `echo 'sh: x: Operation not permitted' >&2; exit 1`], ['the words of a shell about it', `echo '/bin/sh: 1: /usr/bin/unshare: Permission denied' >&2; exit 1`],
      ['cannot run', `echo 'unshare: failed to execute true: No such file or directory' >&2; exit 127`], ['may not run it', `echo 'unshare: failed to execute true: Permission denied' >&2; exit 126`],
      ['may not run it, another exit code', `echo 'unshare: failed to execute echo: Permission denied' >&2; exit 1`], ['a refusal, and then the error of another program', `echo 'unshare: unshare failed: Operation not permitted' >&2; echo 'I/O error' >&2; exit 1`],
      ['a wrapper script that may not write', `echo "$0: line 3: /x/log: Permission denied" >&2; exit 1`], ['a file that was cut short', ''], ['another word', 'echo hello'], ['a warning, and then another reason', `echo "unshare: invalid option -- 'r'" >&2; echo 'unshare: unshare failed: Resource temporarily unavailable' >&2; exit 1`]])
      assert.match(choice({ unshare, docker }).error?.message ?? '', /cannot tell whether unshare can isolate here/, what);
    assert.equal(choice({ unshare: REFUSED, docker }).how, 'docker'); assert.equal(choice({ unshare: 'echo graph-assay', docker: 'exit 126' }).how, 'unshare', 'the first that works is taken');
  });
  check('auto: a sandbox that is certainly not there is passed over, with one warning when none is left', () => {
    for (const [what, unshare, docker] of [['no image', REFUSED, NO_IMAGE], ['no image, and a warning of the client', REFUSED, `echo 'WARNING: Error parsing config file' >&2; ${NO_IMAGE}`],
      // getopt names the program by the path that it was started with
      ['an old unshare', `echo "$0: invalid option -- 'r'" >&2; echo "Try 'unshare --help' for more information." >&2; exit 1`, NO_IMAGE], ['an old unshare of BusyBox', `echo "$0: unrecognized option: r" >&2; exit 1`, NO_IMAGE],
      ['Ubuntu 24.04', `echo 'unshare: write failed /proc/self/uid_map: Operation not permitted' >&2; exit 1`, NO_IMAGE]]) {
      const r = choice({ unshare, docker }); assert.equal(r.how, 'none', `${what}: ${r.error?.message}`); assert.equal(r.said.length, 1, what); assert.match(r.said[0], /no isolation: .*network access/);
    }
  });
  check('a user who may not use docker: the whole answer is one that a real client gives, and the system says the same of the socket', () => {
    const socket = (p: string, mode: number) => { spawnSync(process.execPath, ['-e', 'require("net").createServer().listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"))', p]); fs.chmodSync(p, mode); return p; }; // killed, so that its file stays
    const d = fs.mkdtempSync('/tmp/cgqa-'); try { // a socket's path holds about 100 characters, and TMPDIR can be longer
      const shut = socket(`${d}/shut.sock`, 0), open = socket(`${d}/open.sock`, 0o600); const file = `${d}/shut-file`; fs.writeFileSync(file, '', { mode: 0 }); const room = `${d}/shut-room`; fs.mkdirSync(room, { mode: 0 });
      socket(`${shut} `, 0o600); const spaced = socket(`${d}/a shut.sock`, 0), unreadable = socket(`${d}/x\uFFFD.sock`, 0); // names that the text can show in more than one way
      const ask = (said: string, { code = 1, out = '' } = {}) => withEnv({ DOCKER_CONFIG: '/c/', PATH: `${standIns({ docker: `printf '%s' '${out}'\ncat >&2 <<'E'\n${said}\nE\nexit ${code}` })}:${process.env.PATH}` }, () => sandbox.askDocker().is);
      // as the clients 29.1.3, 28.5.2 (from 25 on), 24.0.9 (and 23), 20.10.24 and 20.10.0 print it for a closed socket
      const says = (p: string) => { const host = `http://${p.replaceAll('/', '%2F')}`; const list = `${host}/v1.24/images/json?filters=%7B%22reference%22%3A%7B%22graph-assay-sandbox%3A1%22%3Atrue%7D%7D`;
        const old = (request: string) => `permission denied while trying to connect to the Docker daemon socket at unix://${p}: ${request}: dial unix ${p}: connect: permission denied`;
        return [`permission denied while trying to connect to the docker API at unix://${p}`, old(`Head "${host}/_ping"`), old(`Get "${list}"`), `Got ${old(`Get "${list}"`)}`, `Got ${old(`Get ${list}`)}`]; };
      // from 26 on, and before; `sudo docker` leaves such a file
      const warnings = ['WARNING: Error loading config file: open /c/config.json: permission denied', 'WARNING: Error loading config file: /c/config.json: open /c/config.json: permission denied'];
      if (process.getuid!() !== 0) for (const line of says(shut)) {
        for (const said of [line, line.replace(/connect: permission denied$/, 'connect: operation not permitted'), ...warnings.map((w) => `${w}\n${line}`)]) assert.equal(ask(said), 'absent', said);
        for (const said of [`${line}\nI/O error`, `Error response from daemon: temporarily unavailable\n${line}`, `WARNING: daemon restarting\n${line}`, `WARNING: Error loading config file: daemon restarting\n${line}`, `${warnings[0]}\n${warnings[0]}\n${line}`, `${line}\uFEFF`, `${line} `, `\n${line}`, line.replace('unix', 'tcp')]) assert.equal(ask(said), 'unclear', said);
        assert.equal(ask(line, { code: 125 }), 'unclear', line); assert.equal(ask(line, { out: 'IMAGE ID\n0123456789ab\n' }), 'unclear', line);
      }
      const [, ping, list] = says(shut); for (const [a, b] of [['/_ping"', '/_ping\\"'], ['/_ping"', '/_ping'], ['"http', 'http'], ['/_ping', '/_ping\x01'], ['Head', 'Post'], [/dial unix \S+:/, `dial unix ${open}:`], [/connect: permission denied$/, 'read: connection reset by peer'], [/: dial/, `: dial unix ${open}: read: connection reset by peer: dial`]] as const) assert.equal(ask(ping.replace(a, b)), 'unclear', ping.replace(a, b));
      assert.equal(ask(list.replace('sandbox', 'other')), 'unclear');
      for (const p of [`${shut} `, spaced, unreadable, open, file, `${room}/x.sock`, '/nonexistent/x.sock']) for (const line of says(p)) assert.equal(ask(line), 'unclear', line);
    } finally { if (fs.existsSync(`${d}/shut-room`)) fs.chmodSync(`${d}/shut-room`, 0o700); fs.rmSync(d, { recursive: true, force: true }); } // Node 24 cannot delete a folder that it may not read
  });
  check('each refusal to make a sandbox is known in full; the same answer of the kernel to another step is no refusal', () => {
    const ask = (name: 'unshare' | 'bwrap', line: string, code = 1, out = '') => withEnv({ PATH: `${standIns({ [name]: `printf '%s' '${out}'\ncat >&2 <<'E'\n${line}\nE\nexit ${code}` })}:${process.env.PATH}` }, () => sandbox.tryNamespaces(name, ['--tmpfs', '/tmp', '--proc', '/proc', '--unshare-net', '--', 'echo', '--tmp-overlay', '--tmpfs', '/other'], []).is);
    for (const line of [ // seen: on Ubuntu 24.04, in a default container, in one without seccomp, in one without AppArmor too; the others are in the sources of 0.4.1 to 0.11.2
      'loopback: Failed RTM_NEWADDR: Operation not permitted', "No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces. On e.g. debian this can be enabled with 'sysctl kernel.unprivileged_userns_clone=1'.",
      'Failed to make / slave: Permission denied', "Can't mount proc on /newroot/proc: Operation not permitted", 'setting up uid map: Permission denied', 'Creating new namespace failed: Operation not permitted', 'Creating new namespace failed: Invalid argument',
      "No permissions to creating new namespace, likely because the kernel does not allow non-privileged user namespaces. On e.g. debian this can be enabled with 'sysctl kernel.unprivileged_userns_clone=1'.",
      'Creating new namespace failed, likely because the kernel does not support user namespaces.  bwrap must be installed setuid on such systems.', 'pivot_root: Operation not permitted', 'Failed to make old root rprivate: Permission denied', 'unmount old root: Operation not permitted', 'Creating newroot failed: Operation not permitted', 'Creating oldroot failed: Operation not permitted', 'chdir /newroot: Permission denied', 'chdir base_path: Permission denied', 'chdir / (base path): Permission denied', 'fchdir to oldroot: Permission denied', 'chdir /: Permission denied', 'umount old root: Operation not permitted', "Can't mount tmpfs on /newroot/dev: Permission denied", "Can't mount tmpfs on /newroot/tmp: Permission denied", 'The --unshare-net option is not permitted in setuid mode', 'unshare user ns: Operation not permitted', 'Unexpected capabilities but not setuid, old file caps config?', 'setuid use of bubblewrap is not supported in this build', 'Unknown option --unshare-net']) assert.equal(ask('bwrap', `bwrap: ${line}`), 'absent', line);
    assert.equal(ask('unshare', "unshare: write failed '/proc/self/uid_map: Permission denied"), 'unclear'); assert.equal(ask('unshare', "unshare: unshare failed: Permission denied\nTry 'unshare --help' for more information."), 'unclear');
    assert.equal(ask('unshare', 'unshare: unshare failed: Operation not permitted', 1, 'graph-assay\n'), 'unclear'); assert.equal(ask('bwrap', 'bwrap: pivot_root: Operation not permitted', 1, 'graph-assay\n'), 'unclear');
    for (const code of [2, 125, 126, 127]) { assert.equal(ask('unshare', 'unshare: unshare failed: Operation not permitted', code), 'unclear'); assert.equal(ask('bwrap', 'bwrap: pivot_root: Operation not permitted', code), 'unclear'); }
    for (const line of ['unshare failed: Operation not permitted', 'unshare failed: Invalid argument', 'unshare failed: Function not implemented', 'write failed /proc/self/uid_map: Operation not permitted', 'cannot open /proc/self/setgroups: Permission denied',
      'unshare(0x50000000): Operation not permitted', "can't open '/proc/self/setgroups': Permission denied", 'write error: Operation not permitted']) // the last three: BusyBox (Alpine), the first of them in a default container
       assert.equal(ask('unshare', `unshare: ${line}`), 'absent', line);
    for (const line of [ // the first is what a working bwrap prints while something is unmounted
      'bwrap: Can\'t bind mount /oldroot/ on /newroot/: Unable to apply mount flags: remount "/newroot/x": Invalid argument', "bwrap: Can't bind mount /oldroot/ on /newroot/: Unable to apply mount flags: remount \"/newroot/x\": Permission denied",
      'bwrap: execvp echo: Permission denied', 'bwrap: execvp echo: Not a directory', 'bwrap: execvp echo: No such file or directory', "bwrap: Can't mkdir /newroot/x: Read-only file system", "bwrap: Can't chdir to /x: Permission denied",
      'bwrap: Creating new namespace failed: Resource temporarily unavailable', "bwrap: Can't mount proc on /newroot/proc: Cannot allocate memory", 'bwrap: warning: unknown option ignored\nI/O error', 'I/O error\nbwrap: pivot_root: Operation not permitted', 'bwrap: pivot_root: Operation not permitted\uFEFF', 'bwrap: pivot_root: Operation not permitted ', 'bwrap: warning: Unknown option --x ignored', 'bwrap: Unknown option --x ignored', 'bwrap: Unknown option ignored', 'bwrap: No permissions to create a new namespace, retry later: Resource temporarily unavailable', 'bwrap: loopback: Failed to launch echo: Permission denied', "bwrap: Can't mount proc on hold: Permission denied", "bwrap: Can't mount tmpfs on /newroot/other: Permission denied", "bwrap: Can't mount tmpfs on /newroot/proc: Permission denied", "bwrap: Can't mount proc on /newroot/proc while launching echo: Permission denied", "bwrap: pivot_root: Operation not permitted\nTry 'bwrap --help' for more information.", 'bwrap: Unknown option --tmp-overlay', 'Operation not permitted', 'x: bwrap: pivot_root: Operation not permitted']) assert.equal(ask('bwrap', line), 'unclear', line);
  });
  check('an option that unshare does not know is a refusal in the words of getopt only, and only its own hint may follow', () => {
    const ask = (...lines: string[]) => withEnv({ PATH: `${standIns({ unshare: `cat >&2 <<E\n${lines.join('\n')}\nE\nexit 1` })}:${process.env.PATH}` }, () => sandbox.tryNamespaces('unshare', [], []).is);
    const hint = "Try 'unshare --help' for more information.";
    for (const line of ["$0: invalid option -- 'r'", "$0: invalid option -- 'n'", '$0: unrecognized option: r']) { assert.equal(ask(line), 'absent', line); assert.equal(ask(line, hint), 'absent', line); }
    for (const lines of [['$0: unrecognized option ignored'], ["$0: invalid option -- 'r' ignored"], ['$0: unrecognized option: ignored'], ["$0: invalid option -- 'r"], ["$0: unrecognized option '--other'"], ["$0: invalid option -- 'r'", "Try 'echo --help' for more information."], ["/other/unshare: invalid option -- 'r'"], ['unshare: unshare(0x0): Operation not permitted'], ["$0: invalid option -- 'r'", "Try 'reload' failed: Input/output error"], ["$0: invalid option -- 'r'", `${hint} x`], [hint]]) assert.equal(ask(...lines), 'unclear', lines.join(' | '));
  });
  check('a full table of namespaces is a lasting no only while the limit of a kind that the probe asks for is 0', () => {
    const limits = path.join(tmp, 'limits'); fs.mkdirSync(limits); const at = (o: Record<string, string>) => { for (const k of ['user', 'net', 'mnt', 'pid', 'ipc']) fs.writeFileSync(path.join(limits, `max_${k}_namespaces`), `${o[k] ?? 100}\n`); };
    const full = (name: string, line: string) => standIns({ [name]: `echo '${line}' >&2; exit 1` });
    const ask = (name: 'unshare' | 'bwrap', dir: string, asks: Parameters<typeof sandbox.tryNamespaces>[2]) => withEnv({ PATH: `${dir}:${process.env.PATH}` }, () => sandbox.tryNamespaces(name, [], asks, { limits }).is);
    const u = full('unshare', 'unshare: unshare failed: No space left on device'); const b = full('bwrap', 'bwrap: Creating new namespace failed: nesting depth or /proc/sys/user/max_*_namespaces exceeded (ENOSPC)');
    const box = full('unshare', 'unshare: unshare(0x50000000): No space left on device'); const old = full('bwrap', 'bwrap: Creating new namespace failed: No space left on device');
    for (const [o, un, bw] of [[{}, 'unclear', 'unclear'], [{ user: '0' }, 'absent', 'absent'], [{ net: '0' }, 'absent', 'absent'], [{ pid: '0' }, 'unclear', 'absent'], [{ user: '10' }, 'unclear', 'unclear']] as const) {
      at(o); assert.equal(ask('unshare', u, ['user', 'net']), un, JSON.stringify(o)); assert.equal(ask('bwrap', b, ['user', 'mnt', 'net', 'pid', 'ipc']), bw, JSON.stringify(o));
      assert.equal(ask('unshare', box, ['user', 'net']), un, JSON.stringify(o)); assert.equal(ask('bwrap', old, ['user', 'mnt', 'net', 'pid', 'ipc']), bw, JSON.stringify(o)); }
  });
  check('a program that isolates: a link that leads nowhere, or a loop, is no answer; no file, or one that this user may not run, means that it is not there', () => {
    const at = (f: (d: string) => void, more = '') => { const d = path.join(tmp, `lookup-${++sets}`); fs.mkdirSync(d); f(d); return withEnv({ PATH: `${d}${more}` }, () => sandbox.question('bwrap', [], {}, 5000)); };
    const is = (r: ReturnType<typeof at>) => ('is' in r ? r.is : r.status); const bw = (d: string) => path.join(d, 'bwrap');
    assert.equal(is(at((d) => fs.symlinkSync('/nonexistent/bwrap', bw(d)))), 'unclear'); assert.equal(is(at((d) => fs.symlinkSync(bw(d), bw(d)))), 'unclear');
    assert.equal(is(at((d) => { fs.writeFileSync(path.join(d, 'file'), ''); fs.symlinkSync('file/bwrap', bw(d)); })), 'unclear'); assert.equal(is(at((d) => fs.writeFileSync(path.join(d, 'file'), ''), `/file:/nonexistent`)), 'absent', 'an entry that is a file');
    for (const bytes of ['', '\0'.repeat(4096)]) { // the system hands such a file to a shell, which does nothing
      const dir = standIns({}); for (const n of ['unshare', 'docker']) fs.writeFileSync(path.join(dir, n), bytes, { mode: 0o755 });
      withEnv({ PATH: `${dir}:${process.env.PATH}` }, () => { assert.equal(sandbox.tryNamespaces('unshare', [], []).is, 'unclear'); assert.equal(sandbox.askDocker().is, 'unclear'); }); }
    withEnv({ PATH: `${standIns({ unshare: 'echo hello; echo graph-assay', bwrap: 'exit 0' })}:${process.env.PATH}` }, () => { // it did start, so the reason names what came back
      assert.deepEqual(sandbox.tryNamespaces('unshare', [], []), { is: 'unclear', why: 'unshare ended with 0, but echo graph-assay in it printed something else: hello | graph-assay' });
      assert.deepEqual(sandbox.tryNamespaces('bwrap', [], []), { is: 'unclear', why: 'bwrap ended with 0, but echo graph-assay in it printed nothing' }); });
    assert.throws(() => sandbox.choose([['bwrap', () => ({ is: 'unclear', why: 'x'.repeat(9000) })]], 'tool', 'THE_SETTING'), /THE_SETTING=none/, 'a long reason leaves room for the way on');
    assert.equal(is(at(() => {}, ':/nonexistent')), 'absent'); assert.equal(is(at((d) => fs.mkdirSync(bw(d)))), 'absent');
    if (process.getuid!() !== 0) assert.equal(is(at((d) => fs.writeFileSync(bw(d), '#!/bin/sh\n', { mode: 0o644 }))), 'absent');
    assert.equal(is(at((d) => fs.symlinkSync('/nonexistent/bwrap', bw(d)), `:${standIns({ bwrap: 'exit 7' })}`)), 7, 'a later entry has it');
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


  // --- a tool that was not started has no result (#415)
  const sh = (name: string, body: string, mode = 0o755) => { const f = path.join(tool, name); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode }); return f; };
  const notStarted = (f: () => unknown) => { let said = ''; assert.throws(f, (e: Error) => { said = e.message; return e instanceof sandbox.NotStarted; }); return said; };
  /** A docker that runs the container's command here, its standard error through a pipe, as the real one's is. What reads the pipe starts late. */
  const localDocker = (reads = true) => {
    const bin = fs.mkdtempSync(path.join(tmp, 'local-docker-')); const reader = reads ? 'sleep 0.3; cat >&2' : `while [ ! -s ${bin}/status ]; do sleep 0.1; done`;
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
[ "$1" = run ] || exit 0
while [ "$1" != ${sandbox.SANDBOX_IMAGE} ]; do shift; done; shift
exec 3>&1; { "$@" >&3 3>&-; echo $? > ${bin}/status; } 2>&1 | { ${reader}; }; exit "$(cat ${bin}/status)"\n`, { mode: 0o755 });
    return { GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${bin}:${process.env.PATH}` };
  };
  const none = { GRAPH_ASSAY_ISOLATION: 'none' };

  check('runTool: a tool that runs gives what run() gives: its output, its environment, its exit code or signal, an empty standard input (#415)', () => {
    const seen = sh('seen', 'env | sort; echo "$# $*"; cat; echo said >&2; exit ${CODE:-0}');
    for (const how of [none, localDocker()]) withEnv(how, () => {
      for (const CODE of ['0', '1', '4', '100', '125', '126', '127', '130']) {
        const o = { ...opts, env: { ...opts.env, CODE } }; const [a, b] = [sandbox.run([seen, 'x y', ''], o), sandbox.runTool([seen, 'x y', ''], o, true)];
        assert.deepEqual([b.status, b.signal, b.stdout, b.stderr], [Number(CODE), null, a.stdout, 'said\n'], `${how.GRAPH_ASSAY_ISOLATION} ${CODE}`);
      }
      // the smallest limit on output that this tool fits in (the relay's few bytes count too) is enough with the mark, and one byte less is not
      const big = sh('big', "head -c 4000 /dev/zero | tr '\\0' x >&2"); let maxBuffer = 4000; while (sandbox.run([big], { ...opts, maxBuffer }).status !== 0) { maxBuffer++; assert(maxBuffer < 4200); }
      const r = sandbox.runTool([big], { ...opts, maxBuffer }, true); assert.deepEqual([r.status, r.stderr.length], [0, 4000], how.GRAPH_ASSAY_ISOLATION);
      assert.match(String(sandbox.runTool([big], { ...opts, maxBuffer: maxBuffer - 1 }, true).error), /ENOBUFS/);
      const k = sandbox.runTool([sh('dies', 'kill -9 $$')], opts, true); assert(k.signal === 'SIGKILL' || k.status === 137, JSON.stringify(k));
    });
  });
  check('runTool: a tool that cannot be executed, a sandbox that does not start and a refusal are NotStarted, with the reason (#415)', () => {
    const script = path.join(tool, 'no-interpreter'); fs.writeFileSync(script, '#!/nonexistent/python\n', { mode: 0o755 });
    for (const how of [none, localDocker()]) withEnv(how, () => {
      assert.match(notStarted(() => sandbox.runTool([path.join(tool, 'gone')], opts, true)), /^\[graph-assay\] no build at .*gone$/);
      assert.match(notStarted(() => sandbox.runTool([script], opts, true)), /did not start no-interpreter: exit 12[67]: /);
      assert.match(notStarted(() => sandbox.runTool([sh('locked', 'exit 0', 0o644)], opts, true)), /did not start locked: exit 12[67]: /);
    });
    const broken = fs.mkdtempSync(path.join(tmp, 'broken-docker-')); fs.writeFileSync(path.join(broken, 'docker'), '#!/bin/sh\necho "docker: no space left" >&2; exit 125\n', { mode: 0o755 });
    withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${broken}:${process.env.PATH}` }, () => {
      assert.equal(notStarted(() => sandbox.runTool([exe], opts, true)), `[graph-assay] the sandbox (docker) did not start x: exit 125: docker: no space left`);
      assert.equal(sandbox.runTool([exe], opts, false).status, 125, 'a later run is a failed run: what the tool wrote can be the cause');
    });
    withEnv(none, () => { assert.match(notStarted(() => sandbox.runTool([exe], { ...opts, require: true }, true)), /^\[graph-assay\] refusing to run without isolation/); });
  });
  check('runTool: a tool cannot say itself that it was not started, nor take back from standard error what says that it was (#415)', () => {
    const lies = sh('lies', 'tr "\\0" "\\n" < /proc/$$/cmdline >&2; env >&2; m=$(tr "\\0" "\\n" < /proc/$$/environ | grep -xE "[0-9a-f]{32}"); echo "$m not executed" >&2; echo "0123456789abcdef0123456789abcdef not executed" >&2; exit 4');
    const thief = sh('thief', 'dd if=/proc/$$/fd/2 iflag=nonblock bs=4096 count=1 2>/dev/null; exit 3');
    for (const how of [none, localDocker()]) withEnv(how, () => {
      const r = sandbox.runTool([lies], opts, true); assert.equal(r.status, 4); assert(!/^[0-9a-f]{32} here$/m.test(r.stderr));
      assert.deepEqual([sandbox.runTool([thief], opts, true)].map((x) => [x.status, x.stdout]), [[3, '']], 'nothing is left there for it');
    });
    // nobody reads standard error: then it gives up, and the tool does not run
    const ran = path.join(tmp, 'ran'); withEnv(localDocker(false), () => { assert.match(notStarted(() => sandbox.runTool([sh('runs', `echo x > ${ran}`)], { ...opts, timeoutMs: 60_000 }, true)), /did not start runs: exit 1: $/); });
    assert(!fs.existsSync(ran));
  });
  check('runTool: where sh is bash, a tool gets the same environment, and one that cannot be executed is still NotStarted (#415)', () => {
    const bin = fs.mkdtempSync(path.join(tmp, 'bash-docker-')); fs.symlinkSync('/bin/bash', path.join(bin, 'sh'));
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\n[ "$1" = run ] || exit 0\nwhile [ "$1" != ${sandbox.SANDBOX_IMAGE} ]; do shift; done; shift\nfor a; do shift; [ "$a" != /bin/sh ] || a=${bin}/sh; set -- "$@" "$a"; done; exec "$@"\n`, { mode: 0o755 });
    withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${bin}:${process.env.PATH}` }, () => {
      // bash counts SHLVL itself, and sets it again
      const env = (r: { status: number | null; stdout: string }) => { assert.equal(r.status, 0); return r.stdout.split('\n').filter((l) => !l.startsWith('SHLVL=')); };
      const list = sh('list', 'exec env'); assert.deepEqual(env(sandbox.runTool([list], opts, true)), env(sandbox.run([list], opts)));
      assert.match(notStarted(() => sandbox.runTool([path.join(tool, 'no-interpreter')], opts, true)), /did not start no-interpreter: exit 12[67]: /);
    });
  });
  check('runTool: without the whole mark the tool is not started, and nothing of the tool runs before the mark is out (#415)', () => {
    const ran = path.join(tmp, 'ran-unmarked'); const tell = sh('tell', `echo x > ${ran}`);
    for (const stdin of ['</dev/null', '<<< 0123', `< <(printf %s ${'a'.repeat(32)})`]) {
      const bin = fs.mkdtempSync(path.join(tmp, 'unmarked-')); fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/bash\n[ "$1" = run ] || exit 0\nwhile [ "$1" != ${sandbox.SANDBOX_IMAGE} ]; do shift; done; shift\n"$@" ${stdin}\n`, { mode: 0o755 });
      withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${bin}:${process.env.PATH}` }, () => { assert.match(notStarted(() => sandbox.runTool([tell], opts, true)), /did not start tell: exit 1: no mark on standard input$/, stdin); }); assert(!fs.existsSync(ran), stdin);
    }
    const mute = fs.mkdtempSync(path.join(tmp, 'mute-')); fs.writeFileSync(path.join(mute, 'docker'), `#!/bin/bash\n[ "$1" = run ] || exit 0\nwhile [ "$1" != ${sandbox.SANDBOX_IMAGE} ]; do shift; done; shift\n"$@" 2</dev/null\n`, { mode: 0o755 });
    withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${mute}:${process.env.PATH}` }, () => { assert.match(notStarted(() => sandbox.runTool([tell], opts, true)), /did not start tell: exit 1: $/); }); assert(!fs.existsSync(ran), 'standard error cannot be written');
    // its folder can come first on PATH, and dash knows no shopt
    const names = path.join(tmp, 'first-on-path'); fs.mkdirSync(names); for (const x of ['shopt', 'dd', 'trap', 'printf', 'read', 'command']) fs.writeFileSync(path.join(names, x), `#!/bin/sh\necho ${x} >> ${ran}\n`, { mode: 0o755 });
    withEnv(none, () => { assert.equal(sandbox.runTool([sh('ok', 'exit 3')], { ...opts, env: { ...opts.env, PATH: `${names}:${opts.env.PATH ?? process.env.PATH}` } }, true).status, 3); }); assert(!fs.existsSync(ran), fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '');
  });
  check("runTool: graph-assay's own Node is tried in the container before a tool that it starts; outside docker it runs already (#415)", () => {
    // as a Node that misses a library: it starts, and ends with 127
    const node = sh('node', 'echo "$*" >> "$HOME/node.log"; [ "$1" != -e ] || { echo "libx.so: cannot open" >&2; exit 127; }'); const log = path.join(home, 'node.log'); const js = path.join(tool, 'x.js'); fs.writeFileSync(js, '');
    withEnv(localDocker(), () => {
      assert.match(notStarted(() => sandbox.runTool([node, js, 'init'], { ...opts, node: true }, true)), /did not start x\.js: exit 1: libx\.so: cannot open$/); assert.equal(fs.readFileSync(log, 'utf8'), '-e 0\n');
      assert.match(notStarted(() => sandbox.runTool([node, path.join(tool, 'gone.js')], { ...opts, node: true }, true)), /no build at .*gone\.js$/);
    });
    fs.rmSync(log); withEnv(none, () => { assert.equal(sandbox.runTool([node, js, 'init'], { ...opts, node: true }, true).status, 0); }); assert.equal(fs.readFileSync(log, 'utf8'), `${js} init\n`);
  });
  check('runTool in docker: the mark is no argument, standard input is open for it alone, and the shell comes after `timeout` and `nice` (#415)', () => {
    const d = fs.mkdtempSync(path.join(tmp, 'seen-docker-')); const log = path.join(d, 'log');
    fs.writeFileSync(path.join(d, 'docker'), `#!/bin/sh\n[ "$1" = run ] || exit 0\nprintf '%s\\0' "$@" > ${log}; env >> ${log}.env\ncase " $* " in *' -i '*) read -r m; echo "$m" > ${log}.mark; echo "$m here" >&2;; esac\n`, { mode: 0o755 });
    withEnv({ GRAPH_ASSAY_ISOLATION: 'docker', PATH: `${d}:${process.env.PATH}` }, () => {
      sandbox.runTool([exe, 'a'], { ...opts, nice: true }, true); const args = fs.readFileSync(log, 'utf8').split('\0'); const mark = fs.readFileSync(`${log}.mark`, 'utf8').trim();
      assert.match(mark, /^[0-9a-f]{32}$/); assert(!fs.readFileSync(log, 'utf8').includes(mark) && !fs.readFileSync(`${log}.env`, 'utf8').includes(mark));
      const cmd = args.slice(args.indexOf(sandbox.SANDBOX_IMAGE) + 1); assert.equal(cmd[0], '/usr/bin/timeout', 'no name that the tool could have on its PATH'); assert.deepEqual(cmd.slice(4, 9), ['/usr/bin/nice', '-n', '10', '/bin/sh', '-c']); assert.deepEqual(cmd.slice(10, -1), ['sh', '', exe, 'a']);
      fs.rmSync(`${log}.mark`); sandbox.run([exe, 'a'], opts); assert(!fs.existsSync(`${log}.mark`), 'every other run has no standard input');
    });
  });
  check('runTool in the real image: the tool is started, and sees no network (#415)', () => {
    sandbox.resetBackend(); if (spawnSync('docker', ['image', 'inspect', sandbox.SANDBOX_IMAGE], { stdio: 'ignore' }).status !== 0) { console.log('note: the sandbox image is not built; not checked'); return; }
    withEnv({ GRAPH_ASSAY_ISOLATION: 'docker' }, () => {
      const r = sandbox.runTool([sh('net', 'ls /sys/class/net; exit 7')], { ...opts, ro: [tool] }, true); assert.deepEqual([r.status, r.stdout.trim(), r.stderr], [7, 'lo', '']);
      const s = path.join(tool, 'no-interpreter'); assert.match(notStarted(() => sandbox.runTool([s], { ...opts, ro: [tool] }, true)), /did not start no-interpreter: exit 127: /);
    });
  });
  check('firstRun: what goes wrong before the tool is started is NotStarted on a first run only; afterwards it is what it was (#415)', () => {
    const good = { ok: true, output: '' }; const bad = { ok: false, output: '[graph-assay] cannot write' };
    withEnv(none, () => {
      const starts = () => sandbox.runTool([sh('ok', 'exit 0')], opts, true); starts(); // an earlier tool in this process changes nothing
      assert.equal(sandbox.firstRun(true, () => good), good); assert.equal(sandbox.firstRun(false, () => bad), bad);
      assert.equal(notStarted(() => sandbox.firstRun(true, () => bad)), bad.output); assert.equal(notStarted(() => sandbox.firstRun(true, () => { throw new Error('EACCES'); })), '[graph-assay] EACCES');
      assert.throws(() => sandbox.firstRun(false, () => { throw new Error('EACCES'); }), { name: 'Error', message: 'EACCES' });
      assert.equal(sandbox.firstRun(true, () => { starts(); return bad; }), bad); assert.throws(() => sandbox.firstRun(true, () => { starts(); throw new Error('later'); }), (e: Error) => !(e instanceof sandbox.NotStarted) && e.message === 'later');
    });
  });
  check("indexCommand: exit 0, 100 with the tool's own code beside it, or 4; nothing that the tool leaves at that path changes that (#415)", () => {
    const at = path.join(tmp, 'index.exit'); const fail = sh('fails', 'exit 7');
    const go = (body: string, env = {}) => { const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import * as s from ${JSON.stringify(path.join(import.meta.dirname, 'sandbox.ts'))}; import * as fs from 'node:fs';
const o = ${JSON.stringify(opts)}; const tool = () => { const r = s.runTool([${JSON.stringify(fail)}], o, true); return { ok: false, status: r.status, output: 'its output' }; }; s.indexCommand(() => s.firstRun(true, () => { ${body} }));`],
      { encoding: 'utf8', timeout: 30_000, env: { ...process.env, GRAPH_ASSAY_ISOLATION: 'none', GRAPH_ASSAY_INDEX_EXIT: at, ...env } }); return [r.status, r.stdout.split('\n')[0]]; };
    const left = () => { const s = fs.lstatSync(at, { throwIfNoEntry: false }); const text = s?.isFile() ? fs.readFileSync(at, 'utf8') : null; fs.rmSync(at, { recursive: true, force: true }); return text; };
    assert.deepEqual(go(`return { ok: true, status: 0, output: 'graph' };`), [0, 'graph']); assert.equal(left(), null);
    assert.deepEqual(go('return tool();'), [100, 'its output']); assert.equal(left(), '7\n'); assert.deepEqual(go('return tool();', { GRAPH_ASSAY_INDEX_EXIT: '' }), [100, 'its output']);
    assert.deepEqual(go(`tool(); throw new Error('in our code');`), [100, 'Error: in our code']); assert.equal(left(), '1\n');
    assert.deepEqual(go(`throw new Error('no room');`), [4, '[graph-assay] no room']); assert.equal(left(), null); assert.deepEqual(go(`return { ok: false, status: 1, output: 'refused' };`), [4, 'refused']);
    const victim = path.join(tmp, 'victim-exit'); fs.writeFileSync(victim, 'host');
    for (const [what, plant] of [['folder', () => fs.mkdirSync(path.join(at, 'x'), { recursive: true })], ['link', () => fs.symlinkSync(victim, at)], ['pipe', () => spawnSync('mkfifo', [at])]] as const) {
      plant(); assert.deepEqual(go('return tool();'), [100, 'its output'], what); assert.equal(left(), '7\n', what);
    }
    assert.equal(fs.readFileSync(victim, 'utf8'), 'host');
    const locked = path.join(tmp, 'locked-dir'); fs.mkdirSync(locked, { mode: 0o555 }); assert.deepEqual(go('return tool();', { GRAPH_ASSAY_INDEX_EXIT: path.join(locked, 'f') }), [100, 'its output'], 'the reason alone is lost');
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

  const built = sandbox.askDocker().is === 'works';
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
