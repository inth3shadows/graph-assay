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
    'pkg/.codebase-memory/artifact.json', 'name with space/.cbmignore'];
  const kept = ['src/index.ts', 'src/codegraph.ts', 'package.json', 'tsconfig.json', 'go.mod', 'pyproject.toml', '.gitignore',
    'docs/codegraph.json.md', 'cgr-notes.txt', 'src/.cgrignore.ts', 'jsconfig.json', 'codegraph.jsonc'];
  for (const f of [...masked, ...kept]) put(f);
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'seed');
  const head = git('rev-parse', 'HEAD').trim();

  for (const f of masked) assert.ok(isMasked(f), `${f} should be masked`);
  for (const f of kept) assert.ok(!isMasked(f), `${f} should be kept`);

  const removed = maskRepo(tmp);
  assert.deepEqual(removed, [...masked].sort());
  for (const f of masked) assert.ok(!fs.existsSync(path.join(tmp, f)), `${f} still on disk`);
  for (const f of kept) assert.ok(fs.existsSync(path.join(tmp, f)), `${f} removed`);
  const tracked = git('-c', 'core.quotePath=false', 'ls-files').trim().split('\n').sort();
  assert.deepEqual(tracked, [...kept].sort());
  assert.equal(git('rev-parse', 'HEAD').trim(), head, 'HEAD moved');
  assert.deepEqual(maskRepo(tmp), [], 'a second pass finds nothing');
  console.log(`ok    mask: ${masked.length} tool-private files removed at any depth (worktree and index), ${kept.length} kept, HEAD unchanged`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
