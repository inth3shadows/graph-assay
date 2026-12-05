#!/usr/bin/env node
// Contract: SPEC_VERSION matches SPEC.md. A declared spec ("# ... (SPEC vN.M)") is the version
// results record; while the title says "draft", results stay labelled SPEC v0 (SPEC §12).
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SPEC_VERSION, sameMajor } from './spec.ts';

const qa = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const title = fs.readFileSync(path.join(qa, 'SPEC.md'), 'utf8').split('\n')[0];
const m = title.match(/\((SPEC v\d+(?:\.\d+)?)(, draft)?\)\s*$/);
assert.ok(m, `SPEC.md title has no "(SPEC vN.M[, draft])": ${title}`);
const [, declared, draft] = m;
if (draft && declared !== 'SPEC v0') assert.equal(SPEC_VERSION, 'SPEC v0', `${declared} is a draft: results must stay SPEC v0`);
else assert.equal(SPEC_VERSION, declared, `SPEC.md declares ${declared}; lib/spec.ts says ${SPEC_VERSION}`);
// SPEC §12: results are compared within one major, so a table accepts an earlier minor's results and refuses another major's.
assert.equal(sameMajor('SPEC v8.0', 'SPEC v8.1'), true);
assert.equal(sameMajor('SPEC v8.1', 'SPEC v8.1'), true);
assert.equal(sameMajor('SPEC v8', 'SPEC v8.1'), true);
assert.equal(sameMajor('SPEC v7.0', 'SPEC v8.1'), false);
assert.equal(sameMajor('SPEC v80.1', 'SPEC v8.1'), false);
for (const bad of [null, undefined, '', 'v8.1', 'SPEC v8.x', 'SPEC v8.1 ', 'spec v8.1', 'SPEC v8.1.2', 8.1]) assert.equal(sameMajor(bad as any, 'SPEC v8.1'), false, String(bad));
assert.equal(sameMajor('SPEC v8.1', 'SPEC vX'), false);
assert.equal(sameMajor(SPEC_VERSION, SPEC_VERSION), true, 'SPEC_VERSION parses');
console.log(`2/2 spec-version checks (${SPEC_VERSION}; SPEC.md: ${declared}${draft ?? ''})`);
