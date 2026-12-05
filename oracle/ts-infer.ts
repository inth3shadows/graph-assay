#!/usr/bin/env node
// SPEC §7: the TS/JS oracle indexes a project with no tsconfig.json of its own through a project this writes.
// scip-typescript's own `--infer-tsconfig` writes `{"compilerOptions":{"allowJs":true}}` only when the
// directory holds no .ts/.tsx file, and `{}` as soon as it holds one (an `index.d.ts`, a `test/types/*.tst.ts`):
// then no .js file is indexed, every .js call site is outside-scip, and only the .ts sites are scored (#149).
// This is the same config with allowJs always on (no checkJs, no other option), written as the project's
// tsconfig.json, where scip-typescript would have written its own (untracked; oracle/run.sh removes it after
// indexing, as for oracle/ts-cover.ts's), so a JS-only project indexes byte for byte as before. Never written
// over or through an existing path, a dangling link included.
//
// Usage: node oracle/ts-infer.ts <project dir> [repository copy]   (writes inferPath(dir), prints its path)
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';

export const INFERRED_TSCONFIG = { compilerOptions: { allowJs: true } };
export const inferPath = (dir) => path.join(path.resolve(dir), 'tsconfig.json');

/**
 * Write the inferred project for `dir` (a directory with no tsconfig.json) and return its path. With `root` (the
 * repository copy) `dir` must be a real directory inside it: not a link, not under one that leads out, because
 * this writes on the host, outside the sandbox.
 */
export function writeInferred(dir, root?) {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a directory (a link or a file is not inferred for)`);
  if (root !== undefined) {
    const real = fs.realpathSync(dir);
    const base = fs.realpathSync(root);
    if (real !== base && !real.startsWith(base + path.sep)) throw new Error(`${dir} resolves to ${real}, outside ${base}`);
    dir = real;
  }
  const p = inferPath(dir);
  // 'wx' refuses an existing path, and never follows a link planted there
  fs.writeFileSync(p, `${JSON.stringify(INFERRED_TSCONFIG)}\n`, { flag: 'wx' });
  return p;
}

if (isMain(import.meta.url)) {
  const [dir, root] = process.argv.slice(2);
  if (!dir) { console.error('usage: ts-infer.ts <project dir> [repository copy]'); process.exit(2); }
  try { console.log(writeInferred(path.resolve(dir), root)); } catch (e) { console.error(`ts-infer: ${e.message}`); process.exit(1); }
}
