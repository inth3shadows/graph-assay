#!/usr/bin/env node
// The data-only subject list (names.ts) agrees with the adapter registry and with run.sh's work dirs.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SUBJECTS } from './index.ts';
import { SUBJECT_NAMES, TAG, workSuffix, baseWorkDir, CANONICAL_SUBJECTS, NOISE_SUBJECTS, SITE_LINES } from './names.ts';

assert.deepEqual(SUBJECT_NAMES, Object.keys(SUBJECTS), 'names.ts and index.ts list different subjects');
assert.deepEqual(Object.keys(TAG), SUBJECT_NAMES, 'every subject needs a tag');
assert.equal(new Set(Object.values(TAG)).size, SUBJECT_NAMES.length, 'tags must be unique');
assert.equal(workSuffix('codegraph'), '');
assert.equal(workSuffix('code-review-graph'), '-code-review-graph');
for (const s of SUBJECT_NAMES) assert.equal(baseWorkDir(`/w/w-pub-ky${workSuffix(s)}`), '/w/w-pub-ky', s);
assert.equal(baseWorkDir('/w/w-pub-graph'), '/w/w-pub-graph');
// SPEC §10 (v8.0): every subject is canonical; the noise gate's subjects are canonical ones (SPEC §9).
assert.deepEqual(CANONICAL_SUBJECTS, SUBJECT_NAMES, 'the canonical set is every subject (SPEC §10, v8.0); a new adapter joins it in a SPEC step');
assert.deepEqual(NOISE_SUBJECTS, ['codegraph', 'code-graph-rag'], 'the labelled sample was drawn from codegraph and code-graph-rag (SPEC §9)');
// SITE_LINES says what each adapter's snapshot declares (capabilities.siteLines, written as a literal).
for (const s of SUBJECT_NAMES) {
  const src = fs.readFileSync(fileURLToPath(new URL(`./${s}.ts`, import.meta.url)), 'utf8');
  const declared = [...src.matchAll(/\bsiteLines: (true|false)\b/g)].map((m) => m[1] === 'true');
  assert.deepEqual([...new Set(declared)], [SITE_LINES[s]], `${s}: names.ts SITE_LINES says ${SITE_LINES[s]}, the adapter declares siteLines ${declared.join(', ') || 'nowhere'}`);
}
console.log(`ok    names: ${SUBJECT_NAMES.length} subjects agree with the registry`);
