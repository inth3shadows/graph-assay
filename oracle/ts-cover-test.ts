#!/usr/bin/env node
// Hermetic check for oracle/ts-cover.ts (SPEC §7 oracle coverage): the covering project lists every
// tracked TS/JS file, including those the repo's own tsconfig leaves out, and nothing untracked.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { coverPath, coverTsconfig } from './ts-cover.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-ts-cover-'));
try {
  const put = (f, t = '') => { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), t); };
  put('tsconfig.json', JSON.stringify({ include: ['source'] }));
  for (const f of ['source/index.ts', 'test/main.ts', 'test-d/types.ts', 'scripts/build.mjs', 'README.md']) put(f);
  const git = (...a) => assert.equal(spawnSync('git', ['-C', tmp, ...a], { encoding: 'utf8' }).status, 0, `git ${a.join(' ')}`);
  git('init', '-q'); git('add', '.');
  put('untracked.ts');
  const cfg = coverTsconfig(tmp);
  // F3 (review 2026-11-12): the project sits at the repo root, so TypeScript resolves `types` and
  // `@types` from the repo as the repo's own tsconfig does; outside it they were lost (TS2688).
  assert.equal(path.dirname(coverPath(tmp)), tmp);
  assert.equal(cfg.extends, './tsconfig.json');
  assert.deepEqual(cfg.include, []);
  assert.deepEqual(cfg.compilerOptions, { allowJs: true, noEmit: true });
  assert.deepEqual(cfg.files, ['scripts/build.mjs', 'source/index.ts', 'test-d/types.ts', 'test/main.ts'].map((f) => `./${f}`));
  // It is written on the host, so a file or link the repo tracks there is replaced, never written through; a directory is refused.
  const write = () => spawnSync(process.execPath, [fileURLToPath(new URL('./ts-cover.ts', import.meta.url)), tmp], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  const outside = path.join(tmp, 'outside.txt');
  const cases: [string, () => void, string | null][] = [
    ['nothing', () => {}, null],
    ['a file', () => fs.writeFileSync(coverPath(tmp), 'tracked'), null],
    ['a link to a file', () => { fs.writeFileSync(outside, 'kept'); fs.symlinkSync(outside, coverPath(tmp)); }, 'kept'],
    ['a dangling link', () => fs.symlinkSync(outside, coverPath(tmp)), null],
    ['a link to a directory', () => fs.symlinkSync(path.join(tmp, 'source'), coverPath(tmp)), null],
  ];
  for (const [what, plant, kept] of cases) {
    if (fs.lstatSync(coverPath(tmp), { throwIfNoEntry: false })) fs.unlinkSync(coverPath(tmp));
    fs.rmSync(outside, { force: true });
    plant();
    const r = write();
    assert.equal(fs.existsSync(outside) ? fs.readFileSync(outside, 'utf8') : null, kept, `${what}: nothing is written outside the repo`);
    assert.deepEqual([r.status, r.stdout], [0, `${coverPath(tmp)}\n`], `${what}: ${r.stderr}`);
    assert.ok(fs.lstatSync(coverPath(tmp)).isFile(), `${what} is replaced by a regular file`);
    assert.deepEqual(JSON.parse(fs.readFileSync(coverPath(tmp), 'utf8')), cfg, what);
  }
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'source')), ['index.ts'], 'the linked directory is left as it was');
  fs.unlinkSync(coverPath(tmp)); fs.mkdirSync(coverPath(tmp)); fs.writeFileSync(path.join(coverPath(tmp), 'kept'), '');
  const dir = write();
  assert.deepEqual([dir.status, dir.stdout], [1, ''], 'a directory is refused');
  assert.match(dir.stderr, /^ts-cover: (EISDIR|EPERM)/); // macOS says EPERM
  assert.deepEqual(fs.readdirSync(coverPath(tmp)), ['kept'], 'the refused directory is left as it was');
  console.log('ok    ts-cover: every tracked TS/JS file, outside the tsconfig include too; untracked and non-TS/JS left out');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
