#!/usr/bin/env node
// Hermetic check for oracle/ts-infer.ts (SPEC §7, #149): the inferred project always allows JS, and only that.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INFERRED_TSCONFIG, inferPath, writeInferred } from './ts-infer.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-ts-infer-'));
try {
  assert.deepEqual(INFERRED_TSCONFIG, { compilerOptions: { allowJs: true } }, 'allowJs and nothing else: no checkJs, no module resolution');
  const p = writeInferred(tmp);
  assert.equal(p, inferPath(tmp));
  assert.equal(p, path.join(tmp, 'tsconfig.json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(p, 'utf8')), { compilerOptions: { allowJs: true } });
  assert.throws(() => writeInferred(tmp), /EEXIST/, 'never overwrites');
  fs.rmSync(p);
  fs.symlinkSync(path.join(tmp, 'elsewhere.json'), p);
  assert.throws(() => writeInferred(tmp), /EEXIST/, 'never writes through a planted link');
  assert.ok(!fs.existsSync(path.join(tmp, 'elsewhere.json')));
  // J2: this writes on the host, so a project dir that is a link, or under one leading out of the repository copy, is refused
  const repo = path.join(tmp, 'repo'); const outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(repo, 'pkg'), { recursive: true }); fs.mkdirSync(path.join(outside, 'sub'), { recursive: true });
  fs.symlinkSync(outside, path.join(repo, 'link')); fs.symlinkSync(path.join(repo, 'pkg'), path.join(repo, 'inlink'));
  for (const d of ['link', 'link/sub', 'inlink']) {
    assert.throws(() => writeInferred(path.join(repo, d), repo), /outside|not a directory/, d);
  }
  assert.ok(!fs.existsSync(path.join(outside, 'tsconfig.json')) && !fs.existsSync(path.join(outside, 'sub', 'tsconfig.json')) && !fs.existsSync(path.join(repo, 'pkg', 'tsconfig.json')));
  assert.equal(writeInferred(path.join(repo, 'pkg'), repo), path.join(fs.realpathSync(repo), 'pkg', 'tsconfig.json'));
  assert.equal(writeInferred(repo, repo), path.join(fs.realpathSync(repo), 'tsconfig.json'), 'the repository root itself is allowed');
  // J4: a file (a tsconfig named as the project) is no directory
  fs.writeFileSync(path.join(repo, 'tsconfig.app.json'), '{}');
  assert.throws(() => writeInferred(path.join(repo, 'tsconfig.app.json'), repo), /not a directory/);
  // J1, J4, J6: how run.sh uses it (it is bash, so pinned by its text)
  const sh = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.sh'), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.ok(!/--infer-tsconfig/.test(sh), 'run.sh no longer asks scip-typescript to infer (it writes `{}` next to a .ts file)');
  assert.ok(/ts-infer\.ts" "\$d" "\$w\/repo"/.test(sh), 'run.sh calls ts-infer.ts for the project dir, inside the repository copy');
  assert.ok(/infer_tag="inferred-allowjs-1"/.test(sh) && /\$cover \$infer_tag \$venv_state/.test(sh), 'the SCIP cache key names an inferred config');
  assert.ok(/\[ -d "\$d" \] \|\| continue/.test(sh), 'only a directory project is inferred for');
  console.log('ok    ts-infer: the inferred project has allowJs only; it refuses an existing path or link');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
