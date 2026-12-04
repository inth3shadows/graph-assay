#!/usr/bin/env node
// Hermetic check for oracle/ts-infer.ts (SPEC §7, #149): the inferred project always allows JS, and only that.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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
  console.log('ok    ts-infer: the inferred project has allowJs only; it refuses an existing path or link');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
