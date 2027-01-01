// oracle/sandboxed.ts and the indexer scripts that use it (#8): option parsing, bubblewrap's mounts, the
// environment and exit status passed through (backend none, hermetic), every SCIP indexer in run.sh and
// scip-python.sh run through it, and scip-java's container hardened and pinned. Where bwrap works, a real
// run sees no network, no session bus and none of $HOME but what it was given.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { NoAnswer, PROBE_MS } from '../lib/sandbox.ts';
import { asks, backend, bindable, bwrapArgs, byRule, named, ruledArgs, openPath, opens, outside, parse, refusal, resetBackend, tell, walk } from './sandboxed.ts';
import { goOutside } from './go-outside.ts';

const here = import.meta.dirname;
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };

check('parse: mounts resolved, K=V environment, memory, the indexer after `--`', () => {
  const o = parse(['--ro', 'a', '--rw', '/w', '--env', 'GOFLAGS=', '--env', 'X=a=b', '--memory', '8g', '--nice', '--', '/bin/x', '--ro', 'y']);
  assert.deepEqual(o.ro, [path.resolve('a')]); assert.deepEqual(o.rw, ['/w']);
  assert.deepEqual(o.env, { GOFLAGS: '', X: 'a=b' }); assert.equal(o.memory, '8G'); assert.equal(o.nice, true);
  for (const [m, want] of [['16G', '16G'], ['16gb', '16G'], ['1t', '1T'], ['512M', '512M']]) assert.equal(parse(['--memory', m, '--', '/bin/x']).memory, want);
  assert.deepEqual(parse(['--ro-extra', 'b', '--', '/bin/x']).extra, [path.resolve('b')]);
  assert.deepEqual(parse(['--ro', '/a/l/../b', '--', '/bin/x']).ro, ['/a/l/../b'], '`..` kept for the kernel-style walk');
  assert.deepEqual(o.argv, ['/bin/x', '--ro', 'y']);
});

check('parse: refuses an unknown option, a missing value, `=V` and an indexer not given by absolute path', () => {
  assert.throws(() => parse(['--net', '--', '/bin/x']), /unknown option --net/);
  assert.throws(() => parse(['--ro']), /--ro needs a value/);
  assert.throws(() => parse(['--env', '=v', '--', '/bin/x']), /--env takes K=V/);
  assert.throws(() => parse(['--', 'x']), /absolute path/);
  assert.throws(() => parse(['--ro', '/a']), /absolute path/);
  for (const m of ['16x', '0', '16', '--privileged', '1.5g']) assert.throws(() => parse(['--memory', m, '--', '/bin/x']), /--memory takes a size/);
});

check('bwrap: the host read-only, /tmp, /run and $HOME empty, given paths (and their real paths) bound back, parents first', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ga-bwrap-')));
  try {
    fs.mkdirSync(path.join(tmp, 'repo', 'out'), { recursive: true }); fs.symlinkSync(path.join(tmp, 'repo'), path.join(tmp, 'link'));
    const a = bwrapArgs({ ro: [path.join(tmp, 'link'), '/', path.dirname(os.homedir()), os.homedir(), '/missing'], rw: [path.join(tmp, 'repo', 'out')], cwd: tmp }, ['/bin/x']);
    const s = a.join(' ');
    assert.ok(s.startsWith(`--ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --tmpfs /run --tmpfs ${fs.realpathSync(os.homedir())} `), s);
    for (const f of ['--unshare-net', '--unshare-ipc', '--unshare-pid', '--die-with-parent', '--new-session', `--chdir ${tmp} -- /bin/x`]) assert.ok(s.includes(f), f);
    // the link's target read-only, the output dir inside it writable, after it; $HOME, its
    // parents and a missing path never bound (they would undo the hiding, or fail)
    const binds = a.flatMap((x, i) => (x === '--ro-bind' || x === '--bind') && i > 2 ? [`${x} ${a[i + 1]}`] : []);
    assert.deepEqual(binds, [`--ro-bind ${path.join(tmp, 'repo')}`, `--bind ${path.join(tmp, 'repo', 'out')}`]);
    // the hidden link is made again as a link, so `..` through it resolves as on the host (round 4, R4-2)
    assert.ok(s.includes(`--symlink ${path.join(tmp, 'repo')} ${path.join(tmp, 'link')} --unshare-net`), s);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('bwrap: nothing that is, or leads through a link to, $HOME, /tmp, an ancestor, /run, /proc, /dev or /sys is bound (round 2, D1)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.ga-bind-')));
  try {
    for (const [name, target] of [['home', os.homedir()], ['up', path.dirname(os.homedir())], ['tmp', '/tmp'], ['proc', '/proc']]) fs.symlinkSync(target, path.join(tmp, name));
    for (const p of ['home', 'up', 'tmp', 'proc'].map((x) => path.join(tmp, x))) assert.equal(bindable(p), false, p);
    for (const p of ['/run', `/run/user/${process.getuid?.()}`, '/var/run', '/proc', '/proc/self', '/dev', '/sys', '/', '/tmp', os.homedir()]) assert.equal(bindable(p), false, p);
    assert.equal(bindable(tmp), true);
    const b = bwrapArgs({ ro: [path.join(tmp, 'home'), '/run/user'], rw: [], cwd: tmp }, ['/bin/x']);
    assert.ok(!b.some((x, i) => /^--(ro-)?bind$/.test(b[i - 1] ?? '') && (x === os.homedir() || x.startsWith('/run') || x.startsWith(tmp))), b.join(' '));
    // a link inside a bound dir is not bound again at its own path (bwrap cannot mount onto it); its target is (D4)
    fs.mkdirSync(path.join(tmp, 'real')); fs.symlinkSync(path.join(tmp, 'real'), path.join(tmp, 'abs'));
    const a = bwrapArgs({ ro: [tmp, path.join(tmp, 'abs')], rw: [], cwd: tmp }, ['/bin/x']);
    assert.ok(!a.includes(path.join(tmp, 'abs')) && a.includes(path.join(tmp, 'real')));
    // a link inside another hidden link: bound once, whichever order they come in (round 3, R3-4)
    fs.mkdirSync(path.join(tmp, 'data', 'sub'), { recursive: true }); fs.mkdirSync(path.join(tmp, 'x'));
    fs.symlinkSync(path.join(tmp, 'x'), path.join(tmp, 'data', 'sub', 'l')); fs.symlinkSync(path.join(tmp, 'data'), path.join(tmp, 'lnkA'));
    const both = [path.join(tmp, 'lnkA', 'sub', 'l'), path.join(tmp, 'lnkA')];
    const one = bwrapArgs({ ro: both, rw: [], cwd: tmp }, ['/bin/x']), two = bwrapArgs({ ro: [...both].reverse(), rw: [], cwd: tmp }, ['/bin/x']);
    assert.deepEqual(one, two); assert.ok(!one.includes(path.join(tmp, 'lnkA', 'sub', 'l')));
    // what the repository names (--ro-extra) never brings in a dot-dir of $HOME, ~/.ssh or ~/.config (R3-1)
    assert.match(refusal(tmp, true) ?? '', /dot-dir of \$HOME/); assert.equal(refusal(tmp), undefined);
    const dd = fs.mkdtempSync(path.join(os.homedir(), '..ga-'));
    try { assert.match(refusal(dd, true) ?? '', /dot-dir/); } finally { fs.rmSync(dd, { recursive: true, force: true }); }
    // --overlay: a throwaway overlay, after the read-only bind of the same path it overrides
    const ov = bwrapArgs({ ro: [tmp], rw: [], overlay: [tmp], cwd: tmp }, ['/bin/x']).join(' ');
    assert.ok(ov.includes(`--overlay-src ${tmp} --tmp-overlay ${tmp}`) && !ov.includes(`--ro-bind ${tmp} `), ov);
    const dropped: string[] = [];
    const e = bwrapArgs({ ro: [], extra: [path.join(tmp, 'real')], rw: [], cwd: tmp }, ['/bin/x'], dropped);
    assert.ok(!e.includes(path.join(tmp, 'real')) && dropped.length === 1, dropped.join());
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('bwrap: a path through links (links inside link targets, `..` after a link) resolves as on the host (#122)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ga-walk-')));
  try {
    // proj/node_modules/dep -> ../../ws/dep, ws -> hop/shared (a link beside the project), and a `..` after a link
    fs.mkdirSync(path.join(tmp, 'proj', 'node_modules'), { recursive: true }); fs.mkdirSync(path.join(tmp, 'hop', 'shared', 'dep'), { recursive: true });
    fs.symlinkSync('hop/shared', path.join(tmp, 'ws')); fs.symlinkSync('../../ws/dep', path.join(tmp, 'proj', 'node_modules', 'dep'));
    fs.mkdirSync(path.join(tmp, 'deep', 'a'), { recursive: true }); fs.symlinkSync(path.join(tmp, 'deep', 'a'), path.join(tmp, 'up'));
    fs.mkdirSync(path.join(tmp, 'deep', 'x'));
    const dep = path.join(tmp, 'proj', 'node_modules', 'dep');
    assert.deepEqual(walk(dep), { real: path.join(tmp, 'hop', 'shared', 'dep'), links: [[path.join(tmp, 'ws'), path.join(tmp, 'hop', 'shared')], [dep, path.join(tmp, 'hop', 'shared', 'dep')]] });
    assert.equal(walk(`${tmp}/up/../x`).real, path.join(tmp, 'deep', 'x'), '`..` after a link is the target\'s parent');
    const a = bwrapArgs({ ro: [path.join(tmp, 'proj')], extra: [dep], rw: [], cwd: tmp }, ['/bin/x']).join(' ');
    // the target bound; the hidden link the repository walks through (ws) made again; dep itself sits in a bound dir
    assert.ok(a.includes(`--ro-bind ${path.join(tmp, 'hop', 'shared', 'dep')} `) && a.includes(`--symlink ${path.join(tmp, 'hop', 'shared')} ${path.join(tmp, 'ws')}`), a);
    assert.ok(!a.includes(`--symlink ${path.join(tmp, 'hop', 'shared', 'dep')} ${dep}`), a);
    // a loop is refused, not followed forever
    fs.symlinkSync('l2', path.join(tmp, 'l1')); fs.symlinkSync('l1', path.join(tmp, 'l2'));
    const dropped: string[] = []; bwrapArgs({ ro: [], extra: [path.join(tmp, 'l1')], rw: [], cwd: tmp }, ['/bin/x'], dropped);
    assert.equal(dropped.length, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('go-outside: a go.work use, or a local replace in go.work, go.mod or a used module, outside the repository (#122)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ga-goout-')));
  try {
    const repo = path.join(tmp, 'repo'), out = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(repo, 'sub', 'inner'), { recursive: true }); fs.mkdirSync(out);
    const w = (f: string, t: string) => fs.writeFileSync(path.join(repo, f), t);
    w('go.mod', 'module r\n\ngo 1.99\n\nrequire x v1.0.0 // a go line newer than any Go: nothing is run to read it\n');
    assert.equal(goOutside(repo), undefined);
    w('go.mod', 'module r\nreplace (\n\tx => ./sub/inner // inside\n\ty v1 => y v2\n)\n'); assert.equal(goOutside(repo), undefined);
    w('go.mod', `module r\nreplace x => ${out}\n`); assert.equal(goOutside(repo), out);
    w('go.mod', 'module r\n');
    w('go.work', `go 1.22\nuse (\n\t.\n\t${out}\n)\n`); assert.equal(goOutside(repo), out);
    w('go.work', 'go 1.22\nuse ./sub\nuse ./missing\n'); assert.equal(goOutside(repo), undefined);
    w('go.work', `go 1.22\nuse .\nreplace x => ${out}\n`); assert.equal(goOutside(repo), out);
    w('go.work', 'go 1.22\nuse ./sub\n'); w('sub/go.mod', 'module s\nreplace x => ../../outside\n'); assert.equal(goOutside(repo), '../../outside');
    fs.rmSync(path.join(repo, 'sub', 'go.mod')); fs.symlinkSync(out, path.join(repo, 'lnk')); w('go.work', 'use ./lnk\n'); assert.equal(goOutside(repo), './lnk');
    // strict (rounds 2-3): anything but the plain forms counts as outside, named by file and line
    const odd = (t: string, f = 'go.work') => { w(f, t); const r = goOutside(repo); w(f, f === 'go.mod' ? 'module r\n' : 'go 1.22\nuse .\n'); return r; };
    for (const t of [`use .\nuse "${out}//"`, 'use .\nreplace "x" => "../out side" // a comment', 'use .\nreplace x => `../outside`',
      'use "\\x2fetc"', 'use "../o\\x75tside"', 'replace x => "\\x2fetc"', 'use "../outside',
      'use .\nreplace a=>b => ../outside', 'use .\nreplace a => b=>../outside', 'use (\n\t./sub )\n', 'use (\n\t.\n', 'use ./a b',
      'use ./sé', 'use ./a\x1b[31m', 'use .\nreplace x v1 v2 => ../outside', 'use .\nreplace x => ../outside v1 v2'])
      assert.match(odd(`go 1.22\n${t}\n`) ?? '', /^go\.work (line \d+|\(a block not closed\))$/, t);
    assert.equal(odd('go 1.22\nuse ()\nuse ./sub\nuse ../outside\n'), '../outside', 'an empty block closes');
    assert.equal(odd('go 1.22\nuse .\nuse (\n\t"/"//c\n)\n'), '/', 'a quoted word then a comment (round 4)');
    // a replace target without a version is a directory to go, `C:x` included (go joins it to the module dir)
    for (const t of ['replace x => C:../../../outside', 'replace x => C:../../../outside v1.0.0', 'replace x => example.com/y'])
      assert.ok(odd(`module r\n${t}\n`, 'go.mod') !== undefined || t.endsWith('/y'), t);
    assert.match(odd('module r\ngo 1.16\nrequire a=>b v1.0.0\nreplace a=>b => ../outside\n', 'go.mod') ?? '', /^go\.mod line 3$/);
    // plain spellings still read: comments (quotes in them too), CRLF, empty blocks, other verbs' blocks
    assert.equal(odd('go 1.22\r\nuse (\r\n\t. // "here"\r\n\t./sub\r\n)\r\nuse ( )\r\ngodebug (\r\n\tdefault=go1.21\r\n)\r\nreplace (\r\n\tx => y v1\r\n)\r\nuse "./sub"\r\n'), undefined);
    assert.equal(odd('module "r"\nrequire (\n\tx v1.0.0 // indirect\n)\nretract [v1.0.0, v1.0.1] // "oops"\nreplace x v1.0.0 => ./sub v1\n', 'go.mod'), undefined);
    // what it prints is printable ASCII only (the CLI)
    w('go.work', 'use ./a\x1b]0;t\x07\n');
    const cli = spawnSync(process.execPath, [path.join(here, 'go-outside.ts'), repo], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr); assert.match(cli.stdout, /^[\x20-\x7e]*\n$/);
    w('go.work', `use /${'a'.repeat(5000)}\n`);
    assert.ok(spawnSync(process.execPath, [path.join(here, 'go-outside.ts'), repo], { encoding: 'utf8' }).stdout.length < 300, 'output bounded'); w('go.work', 'go 1.22\nuse .\n');
    // a link loop is not proven inside: it counts as outside
    fs.symlinkSync('loop2', path.join(repo, 'loop1')); fs.symlinkSync('loop1', path.join(repo, 'loop2'));
    w('go.work', 'use ./loop1\n'); assert.equal(goOutside(repo), './loop1');
    // linear in the file: a long run of `/` before a CR (quadratic for a `//.*$` regex), and many entries (one realpath each)
    for (const t of [`go 1.22\n${'/'.repeat(200000)}\rx\n`, `go 1.22\n${'use ./sub\n'.repeat(200000)}`]) {
      w('go.work', t); const t0 = Date.now(); goOutside(repo); assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// (in a dir the sandbox shows, /var/tmp: a $HOME link under /tmp is hidden with /tmp and is made again)
check('bwrap: $HOME that is a link (relative too) is hidden at its real path and never made again (#123 F1)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir(), 'ga-homelink-')));
  try {
    fs.mkdirSync(path.join(tmp, 'data', 'u', 'proj'), { recursive: true }); fs.symlinkSync('data/u', path.join(tmp, 'home'));
    const home = path.join(tmp, 'home');
    const r = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { bwrapArgs } from ${JSON.stringify(path.join(here, 'sandboxed.ts'))}; console.log(JSON.stringify(bwrapArgs({ ro: [${JSON.stringify(path.join(home, 'proj'))}], rw: [], cwd: '/' }, ['/bin/x'])))`],
      { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.equal(r.status, 0, r.stderr);
    const a = (JSON.parse(r.stdout) as string[]).join(' ');
    assert.ok(a.includes(`--tmpfs ${path.join(tmp, 'data', 'u')} `) && !a.includes(`--symlink ${path.join(tmp, 'data', 'u')} ${home}`), a);
    assert.ok(a.includes(`--ro-bind ${path.join(tmp, 'data', 'u', 'proj')} `), a);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

check('bwrap: net (the labellers, #9) keeps the network and binds the resolver /etc/resolv.conf leads to under /run; indexers never get it', () => {
  const off = bwrapArgs({ ro: [], rw: [], cwd: '/' }, ['/bin/x']), on = bwrapArgs({ ro: [], rw: [], cwd: '/', net: true }, ['/bin/x']);
  assert.ok(off.includes('--unshare-net') && !on.includes('--unshare-net'));
  let r = ''; try { r = fs.realpathSync('/etc/resolv.conf'); } catch { /* none */ }
  const bound = on.join(' ').includes(`--ro-bind ${r} ${r}`);
  assert.equal(bound, r.startsWith('/run/'), r);
  assert.ok(!off.join(' ').includes(`--ro-bind ${r} ${r}`) || !r.startsWith('/run/'));
});

check('the indexer gets PATH, locale and the given --env only, and its exit status; stderr names the isolation', () => {
  const r = spawnSync(process.execPath, [path.join(here, 'sandboxed.ts'), '--env', 'GIVEN=1', '--', '/bin/sh', '-c', 'echo "$GIVEN:${GA_SECRET:-none}:${PATH:+path}"; exit 3'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, GA_SECRET: 'x', GRAPH_ASSAY_INDEX_ISOLATION: 'none' } });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(r.stdout.trim(), '1:none:path');
  assert.match(r.stderr, /indexer isolation: none/);
});

check('bubblewrap asks for a user namespace only as a plain user: no such namespace is no reason for root, or where it is setuid', () => {
  assert.deepEqual(asks(1000, 0o755), ['mnt', 'net', 'pid', 'ipc', 'user']); for (const [uid, mode] of [[0, 0o755], [1000, 0o4755]]) assert.deepEqual(asks(uid, mode), ['mnt', 'net', 'pid', 'ipc']);
});

check('the choice: bwrap, then unshare, then none; one without a usable answer ends it, and one that is certainly not there is passed over', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-choice-')); const old = { PATH: process.env.PATH, GRAPH_ASSAY_INDEX_ISOLATION: process.env.GRAPH_ASSAY_INDEX_ISOLATION };
  const NO = { bwrap: `echo 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted' >&2; exit 1`, unshare: `echo 'unshare: unshare failed: Operation not permitted' >&2; exit 1` };
  const busy = `echo 'bwrap: Creating new namespace failed: Resource temporarily unavailable' >&2; exit 1`; const ran = path.join(tmp, 'ran'); const OK = 'echo graph-assay';
  const set = (progs: { bwrap: string; unshare: string }, forced = '') => { fs.rmSync(ran, { force: true }); for (const [name, sh] of Object.entries(progs)) fs.writeFileSync(path.join(tmp, name), `#!/bin/sh\necho ${name} >> '${ran}'\n${sh}\n`, { mode: 0o755 });
    process.env.PATH = `${tmp}:${old.PATH}`; process.env.GRAPH_ASSAY_INDEX_ISOLATION = forced; resetBackend(); };
  const cli = (...a: string[]) => spawnSync(process.execPath, ['--no-warnings', path.join(here, 'sandboxed.ts'), ...a], { encoding: 'utf8', env: process.env }); const asked = () => fs.readFileSync(ran, 'utf8').trim().split('\n');
  try {
    for (const [progs, how] of [[{ bwrap: OK, unshare: OK }, 'bwrap'], [{ bwrap: NO.bwrap, unshare: OK }, 'unshare'], [NO, 'none'],
      [{ ...NO, bwrap: "echo 'bwrap: Unknown option --unshare-pid' >&2; exit 1" }, 'none']] as const) {
      set(progs); assert.equal(backend(), how); const n = asked().length; assert.equal(backend(), how); assert.equal(asked().length, n, 'asked once'); backend(true); assert.ok(asked().length > n, 'an overlay is a question of its own');
      const r = cli('--isolation'); assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, `${how}\n`);
    }
    for (const bwrap of [busy, '', 'kill -KILL $$', 'exit 127', "echo 'bwrap: x: No such file or directory' >&2; exit 1", ...['No such file or directory', 'Permission denied', 'Not a directory'].map((e) => `echo 'bwrap: execvp echo: ${e}' >&2; exit 1`)]) {
      set({ bwrap, unshare: OK }); assert.throws(() => backend(), (e) => e instanceof NoAnswer && /cannot tell whether bwrap can isolate here, so no indexer was started/.test(e.message) && /GRAPH_ASSAY_INDEX_ISOLATION=none/.test(e.message)); assert.deepEqual(asked(), ['bwrap']);
      const r = cli('--isolation'); assert.equal(r.status, 4, r.stderr); assert.match(r.stdout, /^cannot tell whether bwrap/);
      const x = cli('--', '/bin/sh', '-c', 'echo started'); assert.notEqual(x.status, 0); assert.equal(x.stdout, '', 'no indexer starts');
    }
    set({ ...NO, bwrap: "echo 'bwrap: Unknown option --tmp-overlay' >&2; exit 1" }); assert.equal(backend(true), 'none'); assert.throws(() => backend(), NoAnswer, 'an option that it was not given');
    // the run starts the program that was asked: not a link that leads nowhere before it, nor one on the PATH that the indexer gets
    const odd = path.join(tmp, 'odd'), its = path.join(tmp, 'its'); fs.mkdirSync(odd); fs.mkdirSync(its);
    for (const name of ['nice', 'systemd-run', 'env']) fs.writeFileSync(path.join(its, name), '#!/bin/sh\necho another\n', { mode: 0o755 });
    for (const kind of ['bwrap', 'unshare'] as const) {
      fs.symlinkSync(kind, path.join(odd, kind)); fs.writeFileSync(path.join(its, kind), '#!/bin/sh\necho another\n', { mode: 0o755 });
      set({ ...NO, [kind]: OK }); process.env.PATH = `${odd}:${process.env.PATH}`; assert.equal(backend(), kind);
      const x = cli('--nice', '--memory', '4g', '--env', `PATH=${its}:${process.env.PATH}`, '--', '/bin/true'); assert.equal(x.status, 0, x.stderr); assert.equal(x.stdout, 'graph-assay\n'); assert.equal(asked().at(-1), kind);
    }
    set({ ...NO, bwrap: OK }, 'bwrap'); process.env.PATH = its.replace(/its$/, 'nothing'); { const x = cli('--env', `PATH=${its}`, '--', '/bin/true'); assert.equal(x.status, 1); assert.equal(x.stdout, ''); assert.match(x.stderr, /bwrap is not on PATH/); }
    set({ ...NO, bwrap: OK }, 'bwrap'); process.env.PATH = tmp; fs.writeFileSync(path.join(tmp, 'systemd-run'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    for (const [lost, ...more] of [['nice', '--nice'], ['env', '--memory', '4g']]) { const x = cli(...more, '--env', `PATH=${its}`, '--', '/bin/true'); assert.equal(x.status, 1); assert.equal(x.stdout, ''); assert.match(x.stderr, new RegExp(`: ${lost} is not on PATH`)); }
    set({ bwrap: busy, unshare: busy }, 'none'); assert.equal(backend(), 'none'); assert.ok(!fs.existsSync(ran), 'a kind that is named is not asked about'); set(NO, 'chroot'); assert.equal(cli('--isolation').status, 2);
  } finally { for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v; resetBackend(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

/** A home of its own in /tmp with a checkout in it, for the rule about folders outside the checkout (GRAPH_ASSAY_INDEX_RO). */
const withHome = (fn: (home: string, co: string, mk: (p: string) => string, ln: (to: string, p: string) => string) => void) => {
  const home = fs.realpathSync(fs.mkdtempSync('/tmp/cgqa-rule-')); const old = Object.fromEntries(['HOME', 'ORACLE_CHECKOUT', 'GRAPH_ASSAY_INDEX_RO'].map((k) => [k, process.env[k]])); const co = path.join(home, 'work/co');
  const mk = (p: string) => { fs.mkdirSync(path.join(home, p), { recursive: true }); return path.join(home, p); }; const ln = (to: string, p: string) => { mk(path.dirname(p)); fs.symlinkSync(to, path.join(home, p)); return path.join(home, p); };
  mk('work/co'); process.env.HOME = home; process.env.ORACLE_CHECKOUT = co; delete process.env.GRAPH_ASSAY_INDEX_RO;
  try { fn(home, co, mk, ln); } finally { for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v; fs.rmSync(home, { recursive: true, force: true }); }
};
check('GRAPH_ASSAY_INDEX_RO: real folders by their absolute path; any other entry is an error that names it', () => withHome((home, co, mk, ln) => {
  const a = mk('a'), b = mk('.b/c d'); ln(a, 'l'); fs.writeFileSync(path.join(home, 'f'), '');
  const set = (v?: string) => { if (v === undefined) delete process.env.GRAPH_ASSAY_INDEX_RO; else process.env.GRAPH_ASSAY_INDEX_RO = v; return named(); };
  assert.deepEqual(set(), []); assert.deepEqual(set(''), []); assert.deepEqual(set(`${a}//:${b}:`), [a, b]); assert.deepEqual(set('/opt'), fs.existsSync('/opt') ? ['/opt'] : []);
  for (const [v, why] of [['a', /: a is not an absolute path/], [`${home}/no`, /no is no folder/], [`${home}/f`, /f is no folder/], [`${home}/l`, /l is not its real path: give .*\/a$/], [`${a}/../a`, /not its real path/], [`${home}/l/`, /l is not its real path/],
    ...['/', '//', '/tmp', '/tmp/', home, path.dirname(home), '/run', '/proc', '/proc/self/fd', '/dev', '/sys'].map((p) => [p, /: \/\S* is (\$HOME, \/tmp, a folder above|not its real path)/] as const)] as const) assert.throws(() => set(`${a}:${v}`), (e: Error) => e.message.startsWith('GRAPH_ASSAY_INDEX_RO: ') && why.test(e.message), v);
}));
check('the rule: what the sandbox hides outside the checkout is closed unless the user named it, and a link decides nothing', () => withHome((home, co, mk, ln) => {
  const a = mk('a/sub'), names = [path.join(home, 'a')];
  for (const [p, how] of [['/opt/venv', 'shown'], ['/usr', 'shown'], [co, 'checkout'], [`${co}/x`, 'checkout'], [`${co}-2`, 'closed'], [path.join(home, 'work'), 'closed'], [home, 'closed'], ['/tmp/x', 'closed'], ['/run/user/1', 'closed'], ['/dev/shm/x', 'closed'], [a, 'named'], [path.join(home, 'a'), 'named'], [path.join(home, 'ab'), 'closed']]) assert.equal(opens(p, names), how, p);
  assert.equal(opens(`${co}/x`, [co]), 'checkout', 'named or not');
  // a checkout that holds all that the sandbox hides opens nothing, and without one only what is named is open
  for (const c of [home, path.dirname(home), '/', undefined]) { if (c) process.env.ORACLE_CHECKOUT = c; else delete process.env.ORACLE_CHECKOUT; assert.equal(opens(`${co}/x`, []), 'closed', c); assert.equal(opens(a, names), 'named'); }
  process.env.ORACLE_CHECKOUT = co; mk('.cfg/dep'); mk('work/co/in'); const to = (t: string, l: string) => ln(t, `work/co/${l}`);
  const inside = to('in', 'inside'), out = to(a, 'out'), dot = to(path.join(home, '.cfg/dep'), 'dot'), shut = to(mk('b'), 'shut'), loop = to('loop', 'loop'), none = to(path.join(home, 'none'), 'none'), usr = to('/usr', 'usr');
  const extra = [inside, out, dot, shut, loop, none, usr], dep = path.join(home, '.cfg/dep'), given = [co, `${co}/in`, inside, out, shut, usr, loop, mk('b'), ln(mk('b'), 'own')];
  assert.deepEqual(byRule({ ro: [], extra }, [...names, dep]), { ro: [out, dot], extra: [inside, loop, usr], closed: [shut, none] });
  // an --ro is the user's or this program's own choice, unless the checkout leads it out
  assert.deepEqual(byRule({ ro: given, extra: [] }, names), { ro: given.filter((p) => p !== shut), extra: [], closed: [shut] }); process.env.ORACLE_CHECKOUT = home; assert.deepEqual(byRule({ ro: [dep, `${home}/b`, dot], extra: [] }, []).closed, [], 'a checkout that is $HOME holds what this program uses'); process.env.ORACLE_CHECKOUT = co;
  // looked up once: a link that leads to an open folder when it is judged, and to a closed one later, or nowhere and then to one, is bound where it was judged, or not at all
  for (const list of ['ro', 'extra']) for (const first of [a, undefined]) {
    let asked = 0; const look = (p: string) => { asked++; if (asked > 1) return { real: mk('b'), links: [[p, mk('b')]] as [string, string][] }; if (!first) throw new Error('a loop'); return { real: first, links: [[p, first]] as [string, string][] }; };
    const r = ruledArgs({ ro: [], rw: [], cwd: '/', [list]: [out] }, ['/bin/x'], names, [], look); assert.equal(asked, 1); assert(!r.args.includes(`${home}/b`), list); assert.equal(r.args.includes(a), !!first);
  }
  const args = ruledArgs({ ro: [], extra: [dot], rw: [], cwd: '/' }, ['/bin/x'], [path.join(home, '.cfg')]).args.join(' '); assert(args.includes(`--ro-bind ${home}/.cfg/dep ${home}/.cfg/dep`), 'a folder that the user named is open in a dot-dir too');
}));
check('PATH: an entry that the checkout leads to a closed folder goes, and so does the bin of a closed .venv however it is written', () => withHome((home, co, mk, ln) => {
  const venv = mk('envs/v'); mk('envs/v/bin'); fs.writeFileSync(path.join(venv, 'pyvenv.cfg'), ''); const own = mk('.local/bin'); mk('work/co/tools'); const other = mk('other/bin');
  ln(venv, 'work/co/.venv'); ln(venv, 'work/co/venv'); ln(other, 'work/co/b'); ln(co, 'short'); ln(path.join(co, 'b'), 'mine'); ln(other, 'ours'); ln('loop', 'work/co/loop'); ln('loop', 'loop');
  const entries = ['/usr/bin', own, `${co}/tools`, `${co}/.venv/bin`, `${venv}/bin`, `${co}/venv/bin`, `${co}/b`, `${home}/short/b`, `${home}/mine`, `${home}/ours`, `${co}/loop`, `${home}/loop`, `${co}/none`];
  const o = openPath(entries, [], undefined); assert.deepEqual(o.path, ['/usr/bin', own, `${co}/tools`, `${venv}/bin`, `${home}/ours`, `${co}/none`]);
  assert.deepEqual(o.out, [['.venv/bin', venv], ['venv/bin', venv], ['b', other], ['b', other], ['b', other], ['loop', `${co}/loop`]]);
  const shut = openPath(entries, [], venv); assert.deepEqual(shut.path, ['/usr/bin', own, `${co}/tools`, `${home}/ours`, `${co}/none`]); assert(!shut.out.some(([name]) => name.includes('venv')), 'the .venv is said once, by its own name');
  const open = openPath(entries, [venv, `${home}/other`]); assert.deepEqual(open.path, entries.filter((e) => !e.endsWith('loop')));
  assert.deepEqual(open.out, [['loop', `${co}/loop`]]);
  // the order of all that stays, when one of them is named: a program there can start another that it finds on PATH
  const [v, b] = [`${co}/venv/bin`, `${co}/b`]; const order = (...p: string[]) => openPath(p, [venv, other]).order;
  assert.deepEqual(order(v, b, '/usr/bin'), [`${venv}/bin`, other, '/usr/bin']); assert.deepEqual(order(b, '/usr/bin', v), [other, '/usr/bin', `${venv}/bin`]);
  assert.deepEqual(order('/usr/bin', `${co}/loop`, b), ['/usr/bin', other], 'without what is taken out'); assert.deepEqual(order(`${co}/b/none/..`, '/usr/bin', b), ['/usr/bin', other], 'and without what the system cannot open'); assert.deepEqual(order(`${co}/b/none/..`, '/usr/bin'), []); assert.deepEqual(order('/usr/bin', own, `${co}/tools`), [], 'nothing that is named: the key stays as it was');
  // a venv whose bin is a link
  const two = mk('envs/w'), real = mk('else/bin'); ln(real, 'envs/w/bin'); assert.deepEqual(openPath([`${two}/bin`, real, '/usr/bin'], [], two).path, ['/usr/bin']); ln('/usr/bin', 'envs/y/bin'); assert.deepEqual(openPath([`${home}/envs/y/bin`, '/usr/bin'], [], `${home}/envs/y`).path, [`${home}/envs/y/bin`, '/usr/bin'], 'one that leads to what is shown anyway'); ln('loop', 'envs/x/loop'); ln('bin', 'envs/x/bin'); assert.deepEqual(openPath(['/usr/bin'], [], `${home}/envs/x`).path, ['/usr/bin']);
}));
check('what a run says: each folder that is not open once, and one line that opens those that a user can mean', () => withHome((home, co, mk, ln) => {
  const a = mk('a'), q = mk("it's"), colon = mk('x:y'), odd = mk('\u00e9'), dot = mk('.ssh'), env = mk('.virtualenvs/v'); fs.writeFileSync(path.join(env, 'pyvenv.cfg'), ''); fs.writeFileSync(path.join(home, 'file'), '');
  const found: [string, string][] = [['z', a], ['z', a], ['y', q], ['in', `${co}/x`], ['usr', '/usr'], ['colon', colon], ['odd', odd], ['dot', dot], ['env', env], ['up', path.join(home, 'work')], ['co-up', home], ['file', path.join(home, 'file')], ['none', path.join(home, 'none')], ['run', '/run/user']];
  const all = outside(found, [a]); assert.deepEqual(all.map((x) => x.name), ['co-up', 'colon', 'dot', 'env', 'file', 'none', 'odd', 'run', 'up', 'y', 'z']); assert.deepEqual(all.filter((x) => x.open), [{ name: 'z', at: a, open: true }]);
  const closed = all.filter((x) => !x.open); const said = tell('t', closed, [a]); assert.equal(said[0], 't: 9 folders outside the checkout were not opened to the indexer:'); assert(said.includes(`t:   odd -> ${home}/?`)); assert(said.includes(`t:   none -> ${home}/none (does not exist)`)); assert.equal(said.length, 11, 'one that leads to $HOME hides no other folder');
  assert.equal(said.at(-1), `t: if an import needs one of these, and only if you trust this repository (leave out what you do not need): GRAPH_ASSAY_INDEX_RO='${a}:${env}:${home}/it'\\''s'`);
  assert.equal(spawnSync('bash', ['-c', `${said.at(-1)!.slice(said.at(-1)!.indexOf('GRAPH_ASSAY'))}; printf %s "$GRAPH_ASSAY_INDEX_RO"`], { encoding: 'utf8' }).stdout, `${a}:${env}:${q}`, 'a shell reads it back');
  assert.deepEqual(tell('t', [], [a]), []); assert.deepEqual(tell('t', [{ name: 'dot', at: dot }], []).length, 2, 'no line when it would open nothing'); assert.deepEqual(tell('t', closed, [], true), ['t: 10 paths lead outside the checkout, to what was not opened to the indexer']);
  const two = tell('t', [{ name: 'lib/a.pth', at: a }, { name: 'lib64/a.pth', at: a }], []); assert.deepEqual(two.slice(0, 2), ['t: 1 folder outside the checkout was not opened to the indexer:', `t:   lib/a.pth -> ${a}`]); assert.equal(two.length, 3, 'two ways to one folder');
  assert.deepEqual(tell('t', [{ name: '.bin/dep', at: path.join(a, 'cli.js') }, { name: 'dep', at: a }], []), ['t: 1 folder outside the checkout was not opened to the indexer:', `t:   dep -> ${a}`, two[2]], 'and not what lies in another');
  fs.writeFileSync(path.join(dot, 'cli.js'), ''); assert.deepEqual(tell('t', [{ name: '.bin/dep', at: path.join(dot, 'cli.js') }, { name: 'dep', at: dot }], []), ['t: 1 folder outside the checkout was not opened to the indexer:', `t:   dep -> ${dot}`], 'nor a file in one that the line does not offer');
  process.env.GRAPH_ASSAY_INDEX_RO = `${a}:${a}/`; assert.deepEqual(named(), [a]); assert.equal(tell('t', [{ name: 'y', at: q }], named()).length, 3, 'the line is there when a folder is named twice');
  assert.deepEqual([[['a.pth', a], ['a.pth', q]], [['lib/a.pth', a], ['lib64/a.pth', a]]].map((c) => tell('t', c.map(([name, at]) => ({ name, at })), [], true)[0].slice(0, 12)), ['t: 1 path le', 't: 2 paths l'], 'the number that the results give');
  const many = Array.from({ length: 23 }, (_, i) => ({ name: `n${i}`, at: mk(`m/${i}`) })); const long = tell('t', many, []); assert.equal(long.length, 23); assert.equal(long[21], 't:   and 3 more'); assert(!long[22].includes(`${home}/m/20`) && long[22].includes(`${home}/m/19`), 'the line opens what is shown');
}));

// A shell command with its continuation lines joined.
const commands = (file: string) => fs.readFileSync(path.join(here, file), 'utf8').replace(/\\\n\s*/g, ' ').split('\n');
check('run.sh and scip-python.sh run scip-typescript, scip-go and scip-python through sandboxed.ts, writing a fresh dir', () => {
  const lines = [...commands('run.sh'), ...commands('scip-python.sh')];
  for (const re of [/scip-typescript" index/, /"\$tools\/scip-go" --output/, /scip-python" index/]) {
    const hits = lines.filter((l) => re.test(l) && !/^\s*#/.test(l));
    assert.equal(hits.length, 1, `${re}: ${hits.length} invocations`);
    assert.match(hits[0], /sandboxed(\.ts"?|\[@\]})/, `${re} runs outside the sandbox`);
    assert.match(hits[0], /--output "\$(w\/scip-out|box\/out)\/index\.scip"/, `${re} writes outside its own output dir`);
  }
  // the host never moves what an indexer left unless it is a plain file (a planted link would be followed),
  // scip-java's build output included, and never writes an inferred tsconfig through a tracked link (D2)
  assert.equal(lines.filter((l) => /\[ ! -L "\$(2|box\/out\/index\.scip)" \]/.test(l)).length, 2);
  assert.ok(lines.some((l) => /take_scip scip-java "\$w\/jvm-build\/index\.scip"/.test(l)));
  assert.ok(lines.some((l) => /take_scip rust-analyzer "\$w\/scip-out\/index\.scip"/.test(l)));
  // scip-typescript writes nothing into the copy: a project with no tsconfig gets oracle/ts-infer.ts's (allowJs, #149),
  // written exclusively by the host and removed after indexing; scip-typescript's own --infer-tsconfig (`{}` next to a
  // .ts file, so no .js indexed) and the overlay it needed are gone
  assert.ok(lines.some((l) => /node "\$qa\/oracle\/ts-infer\.ts" "\$d"/.test(l)), 'the inferred tsconfig comes from ts-infer.ts');
  assert.ok(lines.some((l) => /rm -f "\$\{inferred\[@\]\}"/.test(l)), 'and is removed after indexing');
  assert.ok(!lines.some((l) => /infer-tsconfig"?\s|\$\{infer\[@\]|overlay=\(|--overlay/.test(l.replace(/^\s*#.*/, ''))), 'no scip-typescript inference, no overlay');
  // under pipefail, the go-link check reads all of git's output (stopping early SIGPIPEs git; set -e then ends the run)
  const linked = lines.filter((l) => /^\s*linked=\$\(own_git ls-files/.test(l));
  assert.equal(linked.length, 1); assert.ok(!/\|\s*head\b|\bexit\b/.test(linked[0]), linked[0]);
  assert.ok(!lines.some((l) => /--rw "\$w\/repo"/.test(l)), 'the copy is never writable on the host');
  // what node_modules links and path files name goes through --ro-extra; the interpreter probe runs no site code
  assert.ok(lines.some((l) => /links\+=\(--ro-extra "\$l"\)/.test(l)) && lines.some((l) => /ro\+=\(--ro-extra "\$p"\)/.test(l)));
  assert.ok(lines.some((l) => /"\$interp" -I -S -c/.test(l)));
});

// A real run, where bubblewrap works (not in CI): no network, no session bus, nothing of $HOME but the given.
if (spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-net', 'true'], { timeout: PROBE_MS, killSignal: 'SIGKILL' }).status === 0) {
  check('bwrap (real): no network, no session bus, an empty $HOME and /run, a given dir readable', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.ga-bwrap-')));
    try {
      fs.writeFileSync(path.join(tmp, 'given'), 'ok');
      const script = 'cat given; echo; ls -A /run | wc -l; ls -A ~ | wc -l; echo "${DBUS_SESSION_BUS_ADDRESS:-nobus}"; (exec 3<>/dev/tcp/1.1.1.1/443) 2>/dev/null && echo net || echo nonet';
      const r = spawnSync(process.execPath, [path.join(here, 'sandboxed.ts'), '--ro', tmp, '--', '/bin/bash', '-c', script],
        { cwd: tmp, encoding: 'utf8', env: { ...process.env, GRAPH_ASSAY_INDEX_ISOLATION: 'bwrap' } });
      assert.equal(r.status, 0, r.stderr);
      // $HOME holds only the bound dir's mount point
      assert.deepEqual(r.stdout.trim().split('\n').map((x) => x.trim()), ['ok', '0', '1', 'nobus', 'nonet']);
      // an --overlay dir is writable inside, and the host's never changes (round 4: .git/config); bwrap >= 0.11 only
      if (spawnSync('bwrap', ['--ro-bind', '/', '/', '--overlay-src', '/usr', '--tmp-overlay', '/usr', 'true'], { timeout: PROBE_MS, killSignal: 'SIGKILL' }).status !== 0) { console.log('skip  bwrap (real) overlay: this bwrap has no --tmp-overlay'); return; }
      fs.mkdirSync(path.join(tmp, 'clone', '.git'), { recursive: true });
      const o = spawnSync(process.execPath, [path.join(here, 'sandboxed.ts'), '--ro', tmp, '--overlay', path.join(tmp, 'clone'), '--', '/bin/bash', '-c',
        'echo x > tsconfig.json && echo "[core] fsmonitor = x" >> .git/config && cat tsconfig.json'],
        { cwd: path.join(tmp, 'clone'), encoding: 'utf8', env: { ...process.env, GRAPH_ASSAY_INDEX_ISOLATION: 'bwrap' } });
      assert.equal(o.status, 0, o.stderr); assert.equal(o.stdout.trim(), 'x');
      assert.deepEqual(fs.readdirSync(path.join(tmp, 'clone')), ['.git']); assert.deepEqual(fs.readdirSync(path.join(tmp, 'clone', '.git')), []);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
} else console.log('skip  bwrap (real): bubblewrap does not run here');

check('the containers that build a repository run without capabilities or new privileges, with bounded processes and memory, and write to no disk; scip-java from a digest-pinned image', () => {
  const s = commands('container.sh').join('\n'); const java = commands('scip-java.sh').join('\n'); const rust = commands('scip-rust.sh').join('\n');
  for (const f of ['--cap-drop ALL', '--security-opt no-new-privileges', '--pids-limit 4096', '--memory "${mib}m" --memory-swap "${mib}m"',
    '--read-only', '--log-driver none', '--ulimit core=1', '--cgroup-parent graph-assay.slice', "'--tmpfs=%s:size=%sm,nr_inodes=0,%s' \"$1\" $((mib * 64)) \"$2\"",
    '--name "$box" --user "$other" "${confined[@]}" "$(in_memory /tmp ', '"$(in_memory /dev/shm ', 'look() { docker exec -e PATH=/usr/bin:/bin -w / --user "$other" "$box" "$@"; }', "local first='PATH=/usr/bin:/bin; "]) assert.ok(s.includes(f), f);
  for (const f of ['"$repo":/src:ro', '"$(in_memory /sources ', '"$(in_memory /said ']) assert.ok(java.includes(f), f);
  for (const f of ['"$repo":/src:ro', '"$(in_memory /work ', '"$(in_memory /said ', '"$packages":/packages:ro', '--network none']) assert.ok(rust.includes(f), f);
  assert.equal(s.split('docker run ').length, 2, 'one container, so one place for these');
  assert.ok(!java.includes('docker run ') && rust.split('docker run ').length === 2 && rust.includes('--user "$me" "${confined[@]}"'), 'and one for the download');
  assert.match(java, /^image=sourcegraph\/scip-java:[0-9.]+@sha256:[0-9a-f]{64}$/m);
});

check('scip-rust.sh runs every step of a build in one place, and takes nothing that the step prints from docker', () => {
  const steps = commands('scip-rust.sh').filter((l) => !/^\s*#/.test(l) && l.includes('docker exec'));
  assert.equal(steps.length, 1, steps.join('\n')); assert.match(steps[0], / sh "\$@" > \/dev\/null 2>&1 & wait \$! \|\| rc=\$\?$/);
});

check('scip-java gets --build-tool from ORACLE_JVM_BUILD_TOOL, maven for a repo with both builds, none otherwise; commons-parent POMs get its javac', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ga-jvm-')));
  try {
    const repo = (name: string, files: Record<string, string>) => {
      const d = path.join(tmp, name); fs.mkdirSync(d);
      for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(d, f), body);
      return d;
    };
    const run = (flag: string, d: string, env: Record<string, string> = {}) =>
      spawnSync('bash', [path.join(here, 'scip-java.sh'), flag, d], { encoding: 'utf8', env: { ...process.env, ORACLE_JVM_BUILD_TOOL: '', ...env } });
    const pom = '<project><artifactId>x</artifactId></project>';
    const mavenOnly = repo('maven', { 'pom.xml': pom });
    const both = repo('both', { 'pom.xml': pom, 'build.gradle': '' });
    const kts = repo('kts', { 'pom.xml': pom, 'settings.gradle.kts': '' });
    const gradleOnly = repo('gradle', { 'build.gradle': '' });
    const commons = repo('commons', { 'pom.xml': '<project><parent><artifactId>commons-parent</artifactId></parent></project>' });
    // PR #214 review: every build-tool marker scip-java 0.12.3 counts, case-insensitive names, commons-parent only as the parent.
    const markers = ['gradlew', 'build.sbt', 'build.sc', 'WORKSPACE', 'scip-java.json', 'lsif-java.json'].map((m) => repo(`marker-${m}`, { 'pom.xml': pom, [m]: '' }));
    const sbtProps = repo('sbt-props', { 'pom.xml': pom }); fs.mkdirSync(path.join(sbtProps, 'project')); fs.writeFileSync(path.join(sbtProps, 'project/build.properties'), 'sbt.version=1.9.0\n');
    const commonsComment = repo('commons-comment', { 'pom.xml': '<project><!-- was <parent><artifactId>commons-parent</artifactId></parent> --><artifactId>x</artifactId></project>' });
    const commonsDep = repo('commons-dep', { 'pom.xml': '<project><parent><artifactId>other-parent</artifactId></parent><dependencies><dependency><artifactId>commons-parent</artifactId></dependency></dependencies></project>' });
    const commonsMultiline = repo('commons-multiline', { 'pom.xml': '<project>\n  <parent>\n    <groupId>org.apache.commons</groupId>\n    <artifactId>\n      commons-parent\n    </artifactId>\n  </parent>\n</project>' });
    const commonsArgs = '--batch-mode\nclean\nverify\n-DskipTests\n-Dcommons.compiler.fork=true\n-Dcommons.compiler.javac=${maven.compiler.executable}\n';
    for (const m of [...markers, sbtProps]) assert.equal(run('--build-tool-of', m).stdout, 'maven\n', `pom.xml with ${path.basename(m)}`);
    assert.equal(run('--build-tool-of', both, { ORACLE_JVM_BUILD_TOOL: 'Gradle' }).stdout, 'gradle\n', 'build tool names are case-insensitive');
    assert.equal(run('--maven-args-of', commonsComment).stdout, '', 'commons-parent in a comment is not the parent');
    assert.equal(run('--maven-args-of', commonsDep).stdout, '', 'commons-parent as a dependency is not the parent');
    assert.equal(run('--maven-args-of', commonsMultiline).stdout, commonsArgs, 'a parent written over several lines');
    assert.equal(run('--maven-args-of', commons, { ORACLE_JVM_BUILD_TOOL: 'sbt' }).stdout, '', 'Maven arguments only for Maven');
    assert.equal(run('--maven-args-of', commons, { ORACLE_JVM_BUILD_TOOL: 'maven' }).stdout, commonsArgs);
    // No index written: the script fails, so run.sh prints its log (a docker that writes nothing).
    const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const none = spawnSync('bash', [path.join(here, 'scip-java.sh'), mavenOnly], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ORACLE_JVM_BUILD_TOOL: '' } });
    assert.equal(none.status, 1, 'no index is a failure'); assert.match(none.stderr, /no index written/);
    assert.equal(run('--build-tool-of', mavenOnly).stdout, '');
    assert.equal(run('--build-tool-of', gradleOnly).stdout, '');
    assert.equal(run('--build-tool-of', both).stdout, 'maven\n');
    assert.equal(run('--build-tool-of', kts).stdout, 'maven\n');
    assert.equal(run('--build-tool-of', both, { ORACLE_JVM_BUILD_TOOL: 'gradle' }).stdout, 'gradle\n');
    const bad = run('--build-tool-of', both, { ORACLE_JVM_BUILD_TOOL: 'maven --evil' });
    assert.equal(bad.status, 2); assert.equal(bad.stdout, '');
    assert.equal(run('--maven-args-of', mavenOnly).stdout, '');
    // after `--`, scip-java runs only what it is given, so its default goals come first (PR #214 review, B1)
    assert.equal(run('--maven-args-of', commons).stdout, commonsArgs);
    assert.equal(run('--maven-args-of', commons, { ORACLE_JVM_BUILD_TOOL: 'gradle' }).stdout, '');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  const s = commands('scip-java.sh').join('\n');
  assert.ok(s.includes('${tool:+--build-tool="$tool"} ${extra[@]+-- "${extra[@]}"}'), 'the docker run passes the build tool and the Maven arguments');
  const run = commands('run.sh').join('\n');
  assert.match(run, /--build-tool-of "\$w\/repo"\) \|\| exit 2$/m, 'a bad ORACLE_JVM_BUILD_TOOL stops the run');
  assert.match(run, /--maven-args-of "\$w\/repo"\) \|\| exit 2$/m);
  assert.match(run, /cut -c1-12\)" \$jvm_tag \$jvm_args_tag \$cover /, 'the build tool and the Maven arguments are in the cache key');
});

console.log(`${n}/${n} sandboxed checks`);
