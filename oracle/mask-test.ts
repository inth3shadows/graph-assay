#!/usr/bin/env node
// Hermetic check for oracle/mask.ts (SPEC §11, #169): every tool-private config file a measured tool would read
// from the indexed repository is removed from the clone, at any depth, from the worktree and the index; source
// files and the repository's real setup (ecosystem manifests, .gitignore) stay; HEAD does not move.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isMasked, maskRepo } from './mask.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-mask-'));
try {
  const put = (f, t = 'x') => { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), t); };
  const git = (...a) => {
    const r = spawnSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const masked = ['codegraph.json', '.cgrignore', '.cgr.toml', '.cgr-hash-cache.json', '.cgr-parser-fingerprint',
    '.code-review-graphignore', '.code-review-graph.db', '.code-review-graph/languages.toml', '.cbmignore',
    '.codebase-memory.json', '.codebase-memory/graph.db.zst', 'pkg/sub/codegraph.json', 'pkg/.cgrignore',
    'pkg/.codebase-memory/artifact.json', 'name with space/.cbmignore',
    // review of ded5914: a case variant a case-insensitive filesystem would open as the tool's file (3; each in a directory of
    // its own, so the pair does not collapse on such a filesystem), and a path with a newline (1)
    'case/CodeGraph.json', 'case2/.CGRIGNORE', 'case3/.CGR-Hash-Cache.json', 'nl\n/.cbmignore',
    // code-review-graph's SQLite side files and managed-file record
    '.code-review-graph.db-wal', '.code-review-graph.db-shm', '.code-review-graph-managed.json',
    // CodeGraphContext (#373): its ignore list, also as a directory (which turns the tool's own ignore rules off), and its settings
    '.cgcignore', 'pkg/sub/.cgcignore', 'dir/.cgcignore/notes.txt', '.codegraphcontext/.env', 'pkg/.codegraphcontext/config.yaml'];
  const kept = ['src/index.ts', 'src/codegraph.ts', 'package.json', 'tsconfig.json', 'go.mod', 'pyproject.toml', '.gitignore',
    'docs/codegraph.json.md', 'cgr-notes.txt', 'src/.cgrignore.ts', 'jsconfig.json', 'codegraph.jsonc',
    'docs/.cgcignore.md', 'codegraphcontext/index.py', '.env'];
  for (const f of [...masked, ...kept]) put(f);
  // review of ded5914 (2): a tracked symlink named like a masked directory is masked itself, as a tool would follow it
  put('.codebase-memory-real/graph.db.zst'); fs.mkdirSync(path.join(tmp, 'linked'));
  fs.symlinkSync('../.codebase-memory-real', path.join(tmp, 'linked', '.codebase-memory'));
  fs.symlinkSync('../.codebase-memory-real', path.join(tmp, 'linked', '.code-review-graph'));
  for (const d of ['.codegraphcontext', '.cgcignore']) fs.symlinkSync('../.codebase-memory-real', path.join(tmp, 'linked', d));
  masked.push('linked/.codebase-memory', 'linked/.code-review-graph', 'linked/.codegraphcontext', 'linked/.cgcignore'); kept.push('.codebase-memory-real/graph.db.zst');
  git('init', '-q'); git('add', '-f', '.'); git('commit', '-qm', 'seed'); // -f: a user's global ignore list may name .env
  const head = git('rev-parse', 'HEAD').trim();

  // review of efa7825: a masked file the fresh clone shows as modified (an eol attribute, say) is still removed
  fs.writeFileSync(path.join(tmp, 'codegraph.json'), 'changed');
  for (const f of masked) assert.ok(isMasked(f), `${f} should be masked`);
  for (const f of kept) assert.ok(!isMasked(f), `${f} should be kept`);

  const removed = maskRepo(tmp);
  assert.deepEqual(removed, [...masked].sort());
  const onDisk = (f) => { try { fs.lstatSync(path.join(tmp, f)); return true; } catch { return false; } }; // a link itself, followed or not
  for (const f of masked) assert.ok(!onDisk(f), `${f} still on disk`);
  for (const f of kept) assert.ok(fs.existsSync(path.join(tmp, f)), `${f} removed`);
  const tracked = git('-c', 'core.quotePath=false', 'ls-files').trim().split('\n').sort();
  assert.deepEqual(tracked, [...kept].sort());
  assert.equal(git('rev-parse', 'HEAD').trim(), head, 'HEAD moved');
  assert.deepEqual(maskRepo(tmp), [], 'a second pass finds nothing');
  // (1) the CLI prints one JSON string per line, so a path holding a newline stays one entry in masked.txt
  git('reset', '-q', '--hard', head);
  const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, 'mask.ts'), tmp], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(cli.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)), [...masked].sort());
  console.log(`ok    mask: ${masked.length} tool-private files removed at any depth (worktree and index), ${kept.length} kept, HEAD unchanged`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
