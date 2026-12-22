// Read a SCIP index: a binary .scip (decoded with `scip print --json`) or an already-decoded .json
// (what the hermetic self-tests freeze, so they need no scip binary).
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { config } from './config.ts';
import { within } from './sandbox.ts';

/**
 * The path to open for `rel`, a file that an index or a snapshot names relative to `repo`, or null when it is not a
 * file inside `repo` (SPEC §7, #325): an absolute name, one that climbs out (`..`, `../x`, `a/../../x`, also one that
 * climbs out and back in), or one that leads outside through a link. A name that only starts with two dots
 * (`..foo/a.go`) stays inside, and a missing file is judged by its nearest existing directory. A NUL byte or any
 * error counts as outside. Best effort against a repository that changes while it is read. `realRepo` is `repo` resolved,
 * when the caller has it already (`loadScip` checks every document against one resolution).
 */
export function repoPath(repo: string, rel: unknown, realRepo?: string): string | null {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel)) return null;
  const n = path.posix.normalize(rel);
  if (n === '..' || n.startsWith('../')) return null;
  const p = path.join(repo, rel);
  return within(repo, p, realRepo) ? p : null;
}

/**
 * The decoded index. With `repo`, its `documents` keep only those inside the repository (`repoPath`), in place, and
 * `outsideRepoDocuments` counts the rest: `go test` lists the files it generated in its build cache, outside the
 * repository (#325). `repo` must be an existing directory: a missing one would leave out every document, silently.
 * Without `repo`, every document is kept (the fixture tools and the answer capture read the index as it is).
 */
export function loadScip(file: string, repo?: string) {
  let index;
  if (file.endsWith('.json')) index = JSON.parse(fs.readFileSync(file, 'utf8'));
  else {
    const r = spawnSync(config.scipBin, ['print', '--json', file], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`scip print failed: ${r.error ? `${r.error.message} (is the scip CLI at ${config.scipBin}? tools/setup-oracle-tools.sh installs it)` : r.signal ? `killed by ${r.signal}` : (r.stderr ?? '').slice(-400)}`);
    index = JSON.parse(r.stdout);
  }
  if (repo === undefined) return index;
  if (!fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`[graph-assay] ${repo} is not a directory: an index's documents are read inside the repository it was made from`);
  const docs = index.documents ?? []; const r = fs.realpathSync(repo); // resolved once, not per document
  index.documents = docs.filter((d) => repoPath(repo, d.relative_path, r) !== null);
  index.outsideRepoDocuments = docs.length - index.documents.length;
  return index;
}
