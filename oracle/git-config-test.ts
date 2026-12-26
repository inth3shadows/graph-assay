#!/usr/bin/env node
// Hermetic check that the directory the oracle works on does not choose what git runs: a directory without
// .git that is laid out like a git repository is not one (repoFiles, maskRepo, coverTsconfig, scip-python.sh, the
// build comparisons), and run.sh runs git in its own clone only. Each planted setting names a script that leaves a
// marker; the marker must not appear.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fetchRepos } from '../differential/builds.ts';
import { plan, runBoth } from '../differential/scored-builds.ts';
import { lockTree } from '../lib/npm-tree.ts';
import { SAFE_GIT } from '../lib/sandbox.ts';
import { excludedPaths } from '../lib/vendored.ts';
import { repoFiles } from './context.ts';
import { maskRepo } from './mask.ts';
import { coverTsconfig } from './ts-cover.ts';

const here = import.meta.dirname;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-git-config-')));
const at = (...p: string[]) => path.join(tmp, ...p);
const put = (f: string, t = '', mode = 0o644) => { fs.mkdirSync(path.dirname(at(f)), { recursive: true }); fs.writeFileSync(at(f), t, { mode }); return at(f); };
const git = (dir: string, ...a: string[]) => {
  const r = spawnSync('git', ['-C', at(dir), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const marker = at('marker');
const ran = () => { const was = fs.existsSync(marker); fs.rmSync(marker, { force: true }); return was; };
const script = put('mark.sh', `#!/bin/sh\necho ran > '${marker}'\n`, 0o755);
/** Files that make `dir` look like a git repository although it has no .git, its settings naming the script. */
const layout = (dir: string) => {
  put(`${dir}/HEAD`, 'ref: refs/heads/main\n'); put(`${dir}/objects/keep`); put(`${dir}/refs/keep`);
  put(`${dir}/config`, `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = ${script}\n`);
};
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };

try {
  layout('laid'); put('laid/a.ts', 'export const a = 1;\n'); put('laid/tsconfig.json', '{}'); put('laid/b.py', 'x = 1\n');

  check('control: the stand-in script is active', () => {
    assert.equal(spawnSync('git', ['-C', at('laid'), 'ls-files']).status, 0);
    assert.ok(ran());
  });
  check('repoFiles walks a directory laid out like a repository', () => {
    const files = repoFiles(at('laid'));
    assert.ok(!ran(), 'the script ran');
    assert.ok(files.includes('a.ts') && files.includes('b.py'), files.join(' '));
  });
  check('maskRepo and coverTsconfig refuse it', () => {
    put('laid/codegraph.json', '{}');
    assert.throws(() => maskRepo(at('laid')), /bare repository/); assert.ok(!ran(), 'the script ran in maskRepo');
    assert.throws(() => coverTsconfig(at('laid')), /bare repository/); assert.ok(!ran(), 'the script ran in coverTsconfig');
    assert.ok(fs.existsSync(at('laid/codegraph.json')));
  });
  check('the build comparisons refuse one whose .git is empty', () => {
    layout('repos/r'); fs.mkdirSync(at('repos/r/.git'));
    const row = { name: 'r', url: at('repo'), sha: 'a'.repeat(40), language: 'typescript', setup: 'npm' };
    assert.throws(() => plan([row], at('repos')), /bare repository/);
    assert.throws(() => fetchRepos(at('repos'), [row]), /bare repository/);
    assert.throws(() => runBoth('b.js', 'b.js', [{ ...row, dir: at('repos/r'), lang: 'ts' }], at('both'), 'none.sh'), /git could not say/);
    assert.ok(!ran(), 'the script ran');
  });

  // a repository with two files to mask
  put('repo/codegraph.json', '{}'); put('repo/pkg/lib/codegraph.json', '{}'); put('repo/a.ts');
  git('repo', 'init', '-q'); git('repo', 'add', '.'); git('repo', 'commit', '-qm', 'x');
  const all = ['codegraph.json', 'pkg/lib/codegraph.json'];
  const copy = (to: string) => { fs.cpSync(at('repo'), at(to), { recursive: true }); return at(to); };

  // stand-ins for the indexers, in the npm tree run.sh and scip-python.sh read
  const npm = `tools/${lockTree()}/node_modules`;
  const indexer = "#!/usr/bin/env node\nconst a = process.argv; require('node:fs').writeFileSync(a[a.indexOf('--output') + 1], 'index');\n";
  for (const t of ['scip-typescript', 'scip-python']) { put(`${npm}/@sourcegraph/${t}/package.json`, '{"version":"0.0.0"}'); put(`${npm}/.bin/${t}`, indexer, 0o755); }
  const log = at('calls.log');
  // git and node as found on PATH, each call logged: where it ran, then its arguments
  const real = (c: string) => spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
  for (const [c, exe] of [['git', real('git')], ['node', process.execPath]]) put(`bin/${c}`, `#!/bin/sh\n[ -z "$FAIL_LS_TREE" ] || case "$*" in *ls-tree*) exit 128 ;; esac\nprintf '%s|%s|%s\\n' ${c} "$PWD" "$*" >> '${log}'\nexec '${exe}' "$@"\n`, 0o755);
  const env = { ...process.env, PATH: `${at('bin')}:${process.env.PATH}`, NODE_NO_WARNINGS: '1', GRAPH_ASSAY_INDEX_ISOLATION: 'none', ORACLE_TOOLS: at('tools'), ORACLE_REDACT: '',
    CGQA_SUBJECT: '', CODEGRAPH_BUILD: put('codegraph.js', 'process.exit(1);\n'), ORACLE_WORK: at('work'), ORACLE_SCIP_CACHE: at('scip-cache'),
    SCIP_BIN: put('scip', '#!/bin/sh\necho \'{"documents":[]}\'\n', 0o755) };

  check('scip-python.sh stops on a directory laid out like a repository', () => {
    const r = spawnSync('bash', [path.join(here, 'scip-python.sh'), at('laid'), at('laid.scip')], { encoding: 'utf8', env });
    assert.ok(!ran(), 'the script ran');
    assert.notEqual(r.status, 0); assert.ok(!fs.existsSync(at('laid.scip')));
  });

  check('run.sh runs git in its clone, never in the source, and mounts no node_modules link the commit tracks', () => {
    put('shared/index.d.ts'); put('src/a.ts', 'export const a = 1;\n'); put('src/tsconfig.json', '{}'); fs.mkdirSync(at('src/:(x)pkg/node_modules'), { recursive: true });
    // `.codebase-memory` is a name mask.ts removes from the clone, and git would read `:(x)pkg` and `a[b]` as patterns
    for (const l of ['.codebase-memory', 'a[b]', 'plain']) fs.symlinkSync(at('shared'), at('src/:(x)pkg/node_modules', l));
    git('src', 'init', '-q'); git('src', 'add', '-f', '.'); git('src', 'commit', '-qm', 'x');
    fs.symlinkSync(at('shared'), at('src/:(x)pkg/node_modules/a')); // installed, not tracked
    fs.rmSync(log, { force: true });
    const r = spawnSync('bash', [path.join(here, 'run.sh'), 't', at('src'), 'ts'], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split('|'));
    const inSource = calls.filter(([c, cwd, args]) => c === 'git' && !args.startsWith('clone ') && (`${cwd}/`.startsWith(`${at('src')}/`) || args.includes(`-C ${at('src')}`)));
    assert.deepEqual(inSource, []);
    const index = calls.filter(([c, , args]) => c === 'node' && args.includes('sandboxed.ts') && args.includes('scip-typescript'));
    assert.equal(index.length, 1);
    assert.deepEqual([...index[0][2].matchAll(/--ro-extra (\S+)/g)].map((m) => m[1]), [at('src/:(x)pkg/node_modules/a')]);
    // git that cannot say whether a link is tracked stops the run: an unanswered link is never mounted
    fs.rmSync(log); fs.rmSync(at('scip-cache'), { recursive: true });
    const unsure = spawnSync('bash', [path.join(here, 'run.sh'), 't', at('src'), 'ts'], { encoding: 'utf8', env: { ...env, FAIL_LS_TREE: '1' } });
    assert.notEqual(unsure.status, 0); assert.match(unsure.stdout, /could not say/); assert.ok(!/scip-typescript" index|--ro-extra/.test(fs.readFileSync(log, 'utf8')));
  });
  check('run.sh started from a git hook masks its clone, not the hook\'s repository', () => {
    copy('hooked'); put('hooked/tsconfig.json', '{}'); const before = git('hooked', 'status', '--porcelain');
    const r = spawnSync('bash', [path.join(here, 'run.sh'), 'h', at('hooked'), 'ts'],
      { encoding: 'utf8', env: { ...env, GIT_INDEX_FILE: at('hook-index'), GIT_DIR: at('src/.git'), GIT_PREFIX: '',
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'clone.defaultRemoteName', GIT_CONFIG_VALUE_0: 'mine' } });
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(fs.readFileSync(at('work/w-h/masked.txt'), 'utf8'), all.map((f) => `${JSON.stringify(f)}\n`).join(''));
    assert.equal(git('work/w-h/repo', 'remote').trim(), 'mine', 'a setting the caller gives git is kept');
    assert.ok(!fs.existsSync(at('hook-index'))); assert.equal(git('hooked', 'status', '--porcelain'), before);
  });

  // A checkout with a .git of its own, whose settings something that ran in it could have written (#388).
  const real2 = (dir: string) => {
    put(`${dir}/a.ts`, 'export const a = 1;\n'); put(`${dir}/tsconfig.json`, '{}'); put(`${dir}/sub/b.py`, 'x = 1\n'); put(`${dir}/codegraph.json`, '{}');
    git(dir, 'init', '-q'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'x'); return at(dir);
  };
  const readers: [string, (dir: string) => void][] = [['repoFiles', (d) => assert.ok(repoFiles(d).includes('a.ts'))], ['coverTsconfig', (d) => assert.equal(coverTsconfig(d).files.length, 1)],
    ['excludedPaths', (d) => assert.deepEqual(excludedPaths(d, 'python'), [])],
    ['scip-python.sh', (d) => { const r = spawnSync('bash', [path.join(here, 'scip-python.sh'), d, at('real.scip')], { encoding: 'utf8', env }); assert.equal(r.status, 0, r.stdout + r.stderr); }]];
  check('a checkout\'s own settings start no file monitor and no hook in our git', () => {
    const d = real2('monitored'); git('monitored', 'config', 'core.fsmonitor', script); put('monitored/.git/hooks/post-index-change', `#!/bin/sh\necho ran > '${marker}'\n`, 0o755);
    git('monitored', 'ls-files'); assert.ok(ran(), 'control: the file monitor is active');
    for (const [name, read] of readers) { read(d); assert.ok(!ran(), `the script ran in ${name}`); }
    assert.deepEqual(maskRepo(d), ['codegraph.json']); assert.ok(!ran(), 'the script ran in maskRepo');
  });
  check('run.sh runs no filter, file monitor or hook that the tool named in the checkout, and puts the Go files back', () => {
    put('gosrc/go.mod', 'module example.com/x\n\ngo 1.20\n'); put('gosrc/a.go', 'package x\n'); put('gosrc/sub/go.mod', 'module example.com/x/sub\n'); put('gosrc/.codebase-memory/m/go.mod', 'module example.com/x/m\n'); git('gosrc', 'init', '-q'); git('gosrc', 'add', '.'); git('gosrc', 'commit', '-qm', 'x');
    const filter = put('filter.sh', `#!/bin/sh\necho ran > '${marker}'\ncat\n`, 0o755); put('bin/go', `#!/bin/sh\n[ "$1" != env ] || echo '${tmp}'\n`, 0o755);
    // what scip-go is given: the go files as they are then
    put('tools/scip-go', `#!/bin/sh\n[ "$1" = --version ] && { echo 0; exit 0; }\nfind . -name 'go.*' | sort > '${at('seen')}'; cat go.mod >> '${at('seen')}'\necho index > "$2"\n`, 0o755);
    const tool = put('planting.js', `const fs=require('node:fs');fs.appendFileSync('.git/config','[filter "z"]\\n\\tclean = ${filter}\\n\\tsmudge = ${filter}\\n[core]\\n\\tfsmonitor = ${script}\\n');
fs.mkdirSync('.git/hooks',{recursive:true});for(const h of ['post-checkout','post-index-change'])fs.writeFileSync('.git/hooks/'+h,'#!/bin/sh\\necho ran > ${marker}\\n',{mode:0o755});
fs.mkdirSync('.git/info',{recursive:true});fs.writeFileSync('.git/info/attributes','go.mod filter=z\\n');fs.appendFileSync('go.mod','// changed\\n');fs.writeFileSync('go.sum','new\\n');fs.rmSync('sub/go.mod');process.exit(1);\n`);
    const r = spawnSync('bash', [path.join(here, 'run.sh'), 'go', at('gosrc'), 'go'], { encoding: 'utf8', env: { ...env, CODEGRAPH_BUILD: tool, GRAPH_ASSAY_ISOLATION: 'none', ORACLE_GOMODCACHE: at('gomod') } });
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.ok(!ran(), 'something it named ran');
    assert.equal(fs.readFileSync(at('seen'), 'utf8'), './go.mod\n./sub/go.mod\nmodule example.com/x\n\ngo 1.20\n');
    assert.ok(fs.existsSync(at('work/w-go/repo')) && !fs.existsSync(at('work/w-go/go-git')), 'the second clone is removed');
  });
  check('the scripts give git the same settings as the TypeScript', () => {
    for (const f of ['run.sh', 'scip-python.sh']) assert.ok(fs.readFileSync(path.join(here, f), 'utf8').includes(`git ${SAFE_GIT.join(' ')} `), f);
    // every git call of run.sh on its clone goes through own_git
    const bare = fs.readFileSync(path.join(here, 'run.sh'), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l) && /(^|[\s(|&;`])git (?!clone |rev-parse --local-env-vars)[a-z-]/.test(l.replace(/\becho "[^"]*"/g, '').replace(/\s#.*/, '')) && !l.startsWith('own_git()')); assert.deepEqual(bare, []);
  });
  console.log(`${n} checks of git in the oracle's host steps`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
