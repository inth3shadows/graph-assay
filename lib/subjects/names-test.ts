#!/usr/bin/env node
// The data-only subject list (names.ts) agrees with the adapter registry and with run.sh's work dirs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUBJECTS } from './index.ts';
import { SUBJECT_NAMES, TAG, workSuffix, baseWorkDir, CANONICAL_SUBJECTS, NOISE_SUBJECTS, SITE_LINES, runDir } from './names.ts';

assert.deepEqual(SUBJECT_NAMES, Object.keys(SUBJECTS), 'names.ts and index.ts list different subjects');
assert.deepEqual(Object.keys(TAG), SUBJECT_NAMES, 'every subject needs a tag');
assert.equal(new Set(Object.values(TAG)).size, SUBJECT_NAMES.length, 'tags must be unique');
assert.equal(workSuffix('codegraph'), '');
assert.equal(workSuffix('code-review-graph'), '-code-review-graph');
for (const s of SUBJECT_NAMES) assert.equal(baseWorkDir(`/w/w-pub-ky${workSuffix(s)}`), '/w/w-pub-ky', s);
assert.equal(baseWorkDir('/w/w-pub-graph'), '/w/w-pub-graph');
// SPEC §10 (v8.0): the canonical set is the four subjects it names, not every adapter (codegraphcontext, #373, is outside it).
assert.deepEqual(CANONICAL_SUBJECTS, ['codegraph', 'code-graph-rag', 'codebase-memory-mcp', 'code-review-graph'], 'the canonical set is the four of SPEC §10; a new adapter joins it in a SPEC step');
for (const s of CANONICAL_SUBJECTS) assert(SUBJECT_NAMES.includes(s), `${s} is canonical but has no adapter`);
assert.deepEqual(NOISE_SUBJECTS, ['codegraph', 'code-graph-rag'], 'the labelled sample was drawn from codegraph and code-graph-rag (SPEC §9)');
// SITE_LINES says what each adapter's snapshot declares (capabilities.siteLines, written as a literal).
for (const s of SUBJECT_NAMES) {
  const src = fs.readFileSync(fileURLToPath(new URL(`./${s}.ts`, import.meta.url)), 'utf8');
  const declared = [...src.matchAll(/\bsiteLines: (true|false)\b/g)].map((m) => m[1] === 'true');
  assert.deepEqual([...new Set(declared)], [SITE_LINES[s]], `${s}: names.ts SITE_LINES says ${SITE_LINES[s]}, the adapter declares siteLines ${declared.join(', ') || 'nowhere'}`);
}
// runDir (#161): the first of w-pub-<repo> and w-<repo> that exists decides, and has a run only with both outputs.
{
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-names-')); const BOTH = ['out.json', 'out-missing.json'];
  const at = (d: string) => path.join(work, d); const none = { dir: null, halfFinished: null };
  const put = (d: string, files: string[]) => { fs.rmSync(at(d), { recursive: true, force: true }); fs.mkdirSync(at(d)); for (const f of files) fs.writeFileSync(path.join(at(d), f), '{}'); };
  try {
    assert.deepEqual(runDir(work, 'ky', 'codegraph'), none, 'no directory');
    put('w-ky', BOTH); assert.deepEqual(runDir(work, 'ky', 'codegraph'), { dir: at('w-ky'), halfFinished: null });
    for (const files of [[], ['out.json'], ['out-missing.json']]) {
      put('w-pub-ky', files); assert.deepEqual(runDir(work, 'ky', 'codegraph'), { dir: null, halfFinished: at('w-pub-ky') }, `w-pub-ky holds ${files.join() || 'nothing'}`);
    }
    put('w-pub-ky', BOTH); put('w-ky', ['out.json']);
    assert.deepEqual(runDir(work, 'ky', 'codegraph'), { dir: at('w-pub-ky'), halfFinished: null }, 'a complete w-pub beside a half-finished w-');
    // a half-finished run of one subject says nothing about another's
    put('w-pub-ky-code-review-graph', ['out.json']);
    assert.deepEqual(runDir(work, 'ky', 'codegraph'), { dir: at('w-pub-ky'), halfFinished: null });
    assert.deepEqual(runDir(work, 'ky', 'code-review-graph'), { dir: null, halfFinished: at('w-pub-ky-code-review-graph') });
    // w-pub-mux holds only code-graph-rag, w-mux only codegraph: each subject has its own
    put('w-mux', BOTH); put('w-pub-mux-code-graph-rag', BOTH);
    assert.equal(runDir(work, 'mux', 'codegraph').dir, at('w-mux')); assert.equal(runDir(work, 'mux', 'code-graph-rag').dir, at('w-pub-mux-code-graph-rag'));
    fs.symlinkSync(at('gone'), at('w-pub-mux')); assert.deepEqual(runDir(work, 'mux', 'codegraph'), { dir: null, halfFinished: at('w-pub-mux') }, 'a dangling link is there');
    put('w-click', ['out.json']); assert.deepEqual(runDir(work, 'click', 'codegraph'), { dir: null, halfFinished: at('w-click') }, 'a half-finished w- is named too');
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}
// The answer track asks the canonical subjects only: it has no question written for another, whose empty answers would score as wrong (#373).
{
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../../answers/capture.ts', import.meta.url)), 'codegraphcontext', ...Array(4).fill('/nonexistent'), path.join(os.tmpdir(), 'cgqa-no-answers.json')], { encoding: 'utf8' });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /unknown subject codegraphcontext/);
}
console.log(`ok    names: ${SUBJECT_NAMES.length} subjects agree with the registry`);
