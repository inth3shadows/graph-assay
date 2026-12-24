#!/usr/bin/env node
// SPEC §11 (#169): a measured tool reads its own config files from the repository it indexes (an ignore list,
// a resolution config, a committed state cache), so a repository holding one would be measured as that tool
// configured it. oracle/run.sh removes every tool's files from the throwaway clone before any subject or the
// SCIP oracle indexes it, for every subject alike, and records what it removed. Only tool-private files are
// listed: ecosystem manifests (package.json, tsconfig.json, go.mod, pyproject.toml, ...) and .gitignore are
// the repository's real setup, which the SCIP oracle reads too, and stay.
//
// Names match case-insensitively: on a case-insensitive filesystem a tool opening `codegraph.json` reads `CodeGraph.json`.
//
// Usage: node oracle/mask.ts <repo dir>   (removes the files from the worktree and the index, no commit;
//                                          prints each removed path as a JSON string, one per line)
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';
import { SAFE_GIT } from '../lib/sandbox.ts';

/** Tool-private files, by basename, at any depth. */
export const MASKED_FILES = new Set([
  'codegraph.json', // codegraph: extensions, include/exclude, webRoot (src/project-config.ts)
  '.cgrignore', '.cgr.toml', // code-graph-rag: excludes and `!` rescues; [[string_calls]] edges
  '.code-review-graphignore', '.code-review-graph.db', '.code-review-graph.db-wal', '.code-review-graph.db-shm',
  '.code-review-graph-managed.json', // code-review-graph
  '.cbmignore', '.codebase-memory.json', // codebase-memory-mcp
  '.cgcignore', // CodeGraphContext: its ignore list
]);
/** Tool-private directories: every file under one is removed, and a symlink of that name (a tool would follow it).
 * `.cgcignore` is here too: CodeGraphContext cannot read a directory of that name and then drops all its ignore rules. */
export const MASKED_DIRS = new Set(['.code-review-graph', '.codebase-memory', '.codegraphcontext', '.cgcignore']);
/** code-graph-rag's state files (CGR_STATE_FILENAMES: .cgr-hash-cache.json, .cgr-parser-fingerprint, ...), adopted by `start`. */
const CGR_STATE = /^\.cgr-/;

/** Whether a repository-relative path (forward slashes) is a tool-private file. */
export function isMasked(file: string) {
  const parts = file.toLowerCase().split('/');
  const base = parts[parts.length - 1];
  return MASKED_FILES.has(base) || CGR_STATE.test(base) || parts.some((d) => MASKED_DIRS.has(d));
}

function git(repo: string, args: string[], input?: string) {
  const r = spawnSync('git', ['-C', repo, ...SAFE_GIT, '-c', 'core.quotePath=false', ...args],
    { encoding: 'utf8', input, maxBuffer: 256 << 20, env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${repo}: ${(r.stderr || '').trim()}`);
  return r.stdout;
}

/** Removes every tracked tool-private file of `repo` (worktree and index; HEAD is not moved). Returns them, sorted. */
export function maskRepo(repo: string) {
  const root = path.resolve(repo);
  const hits = git(root, ['ls-files', '-z']).split('\0').filter(Boolean).filter(isMasked).sort();
  // -f: the clone is throwaway, and a file it already shows as modified (an eol attribute, say) must go too
  if (hits.length) git(root, ['rm', '-q', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], `${hits.join('\0')}\0`);
  return hits;
}

if (isMain(import.meta.url)) {
  const [repo] = process.argv.slice(2);
  if (!repo) { console.error('usage: mask.ts <repo dir>'); process.exit(2); }
  for (const f of maskRepo(repo)) console.log(JSON.stringify(f));
}
