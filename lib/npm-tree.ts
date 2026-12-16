// Which directory under the oracle tools (lib/config.ts `tools`) holds scip-typescript, scip-python and the
// TypeScript the oracle loads (#173): `npm-<hash>`, the hash of a checkout's docker/package.json and
// docker/package-lock.json as they are on disk (an uncommitted edit counts). One tree per lock, so worktrees on
// different locks each read their own, and a lock change that moves no pin still gets a new tree. The name is
// relative to the tools directory, so the directory mounted elsewhere (edgediff's /tools) still holds it.
// tools/setup-oracle-tools.sh installs it, the Dockerfile installs it into the image the same way, and every
// reader finds it here. No import from the repository: the Dockerfile copies this file alone.
//
//   node lib/npm-tree.ts            the tree a reader uses: ORACLE_NPM_TREE (oracle/run.sh exports it, so a
//                                   run reads one tree from start to end), else this checkout's lock's
//   node lib/npm-tree.ts --lock [root]   the tree root's lock names (default this checkout), whatever the environment
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const checkout = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NAME = /^npm-[0-9a-f]{16}$/;

/** `npm-<hash>` for the lock in `root`: sha256 over each file's name and sha256, first 16 hex digits. */
export function lockTree(root = checkout): string {
  const h = createHash('sha256');
  for (const f of ['package.json', 'package-lock.json']) {
    h.update(`${f}\0${createHash('sha256').update(fs.readFileSync(path.join(root, 'docker', f))).digest('hex')}\n`);
  }
  return `npm-${h.digest('hex').slice(0, 16)}`;
}

/** The tree a reader uses: ORACLE_NPM_TREE when set (a run's, resolved once), else this checkout's lock's. */
export function npmTree(): string {
  const set = process.env.ORACLE_NPM_TREE;
  if (set) {
    if (!NAME.test(set)) throw new Error(`ORACLE_NPM_TREE must be npm-<16 hex digits>; got ${JSON.stringify(set)}`);
    return set;
  }
  return lockTree();
}

// lib/main.ts's isMain, inlined (see above)
const isMain = () => { try { return !!process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]); } catch { return false; } };
if (isMain()) {
  const [flag, root] = process.argv.slice(2);
  try {
    if (flag === '--lock') console.log(lockTree(root ? path.resolve(root) : checkout));
    else if (flag === undefined) console.log(npmTree());
    else { console.error('usage: node lib/npm-tree.ts [--lock [root]]'); process.exit(2); }
  } catch (e) { console.error(`npm-tree: ${(e as Error).message}`); process.exit(1); }
}
