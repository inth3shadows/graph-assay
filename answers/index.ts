#!/usr/bin/env node
// Answer track (#135 §4; frozen with answers/PREREGISTRATION.md): index the sample's repos with one subject in a scratch dir, through the subject's own
// sandboxed adapter index(), keeping HOME (the tool's store) for the questions, and write the
// snapshot of that same index for the stored-edge comparison.
//
// Usage: node answers/index.ts <subject> <repos dir (holds <repo>/)> <scratch dir> [repo...]
// Leaves <scratch>/<subject>/<repo>/{repo,home,snapshot.json,index.json}.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SUBJECTS } from '../lib/subjects/index.ts';
import { copyRepo } from '../lib/fixture-install.ts';
import { writeSnapshot } from '../lib/snapshot.ts';
import { maskRepo } from '../oracle/mask.ts';

const [name, reposDir, scratch, ...only] = process.argv.slice(2);
const s = SUBJECTS[name];
if (!s || !reposDir || !scratch) { console.error('usage: index.ts <subject> <repos dir> <scratch dir> [repo...]'); process.exit(2); }
const build = s.defaultBuild();
const repos = only.length ? only : ['requests', 'click', 'mux', 'ky', 'express'];
for (const repo of repos) {
  const base = path.join(scratch, name, repo);
  const dir = path.join(base, 'repo'); const home = path.join(base, 'home');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(base, { recursive: true });
  copyRepo(path.join(reposDir, repo), dir);
  // SPEC §11 (v8.2): the tools' own config files leave the copy before it is indexed, as in oracle/run.sh
  const masked = maskRepo(dir);
  // codegraph: no daemon or watcher, so every answer comes from this index (shadow.ts QUERY_ENV)
  const env = name === 'codegraph' ? { CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_WATCH: '1', NO_COLOR: '1' } : {};
  const r = s.index(dir, build, { home, env });
  fs.writeFileSync(path.join(base, 'index.json'), JSON.stringify({ masked, ok: r.ok, status: r.status, ms: r.ms, output: r.output.slice(-4000), version: s.version?.(build) ?? null }, null, 1));
  if (!r.ok) { console.log(`${name} ${repo}: index FAILED (status ${r.status})\n${r.output.slice(-1500)}`); continue; }
  writeSnapshot(path.join(base, 'snapshot.json'), s.snapshot(dir, { build }));
  console.log(`${name} ${repo}: indexed in ${(r.ms / 1000).toFixed(1)} s`);
}
