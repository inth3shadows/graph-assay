#!/usr/bin/env node
// SPEC §7: the TS/JS oracle covers every tracked TS/JS file, not only those the repo's tsconfig
// includes (ky's tsconfig.json covers source/, not test/ or test-d/). oracle/run.sh indexes a repo
// with a root tsconfig.json through the project this writes at the repo root (coverPath), extending
// that tsconfig (so its compiler options and paths apply) and listing every tracked TS/JS file, with
// allowJs and noEmit. scip-typescript takes a tsconfig file as a project. It must sit at the root:
// TypeScript looks up `types` and `@types` from the top config's directory, so a project elsewhere
// loses the repo's type packages (TS2688). The file is untracked; run.sh deletes it after indexing.
// A file or link the repo tracks under that name is replaced, never written through: this writes on the host.
// So give it a throwaway copy, as run.sh does.
//
// Usage: node oracle/ts-cover.ts <repo dir>   (writes coverPath(repo), prints its path)
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';
import { SAFE_GIT } from '../lib/sandbox.ts';

export const TS_JS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
/** Where the covering project goes: the repo root, under a name no repo uses. */
export const coverPath = (repo) => path.join(path.resolve(repo), 'tsconfig.graph-assay-oracle.json');

/** The covering project for `repo` (a Git checkout with a root tsconfig.json). */
export function coverTsconfig(repo) {
  const root = path.resolve(repo);
  const git = spawnSync('git', ['-C', root, ...SAFE_GIT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 << 20 });
  if (git.status !== 0) throw new Error(`git ls-files failed in ${root}: ${git.stderr.trim()}`);
  const files = git.stdout.split('\0').filter((f) => TS_JS.test(f)).sort().map((f) => `./${f}`);
  return { extends: './tsconfig.json', compilerOptions: { allowJs: true, noEmit: true }, files, include: [] };
}

/** Write the covering project for `repo` at coverPath(repo) and return it. */
export function writeCover(repo) {
  const cfg = coverTsconfig(repo);
  // unlink removes a link, not its target, and refuses a directory; rmSync follows links on some Node versions (seen
  // on 23.6.0, 24.0.0 and 24.13.0). 'wx' never follows a link that appears after it (as oracle/ts-infer.ts)
  try { fs.unlinkSync(coverPath(repo)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.writeFileSync(coverPath(repo), `${JSON.stringify(cfg, null, 1)}\n`, { flag: 'wx' });
  return cfg;
}

if (isMain(import.meta.url)) {
  const [repo] = process.argv.slice(2);
  if (!repo) { console.error('usage: ts-cover.ts <repo dir>'); process.exit(2); }
  try {
    console.error(`oracle project: ${writeCover(repo).files.length} tracked TS/JS files`);
    console.log(coverPath(repo));
  } catch (e) { console.error(`ts-cover: ${e.message}`); process.exit(1); }
}
