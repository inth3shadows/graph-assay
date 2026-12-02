#!/usr/bin/env node
// No committed text file may carry a local home path or a credential. Labelling answers are the main
// risk (a labeller steered by a prompt injection could copy either into its answer; SECURITY.md), and
// frozen tool outputs are the next (an export records absolute paths). Part of `graph-assay check`.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const qa = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LEAKS: [string, RegExp][] = [
  ['home path', /(?:\/home\/[A-Za-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\\\?Users\\\\?[A-Za-z0-9._-]+|\/root\/)/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS key id', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  // an `sk-` key: 20+ body characters holding a random-looking stretch (16 letters and digits in a row, or 3 digits),
  // which a hyphenated slug (`sk-learn-compatible-estimator`) never has (G4)
  ['API key', /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-(?=[A-Za-z0-9_-]*?[A-Za-z0-9]{16}|(?:[A-Za-z_-]*\d){3})[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|xox[abprs]-[A-Za-z0-9-]{10,})\b/],
];
export const leaksIn = (text) => LEAKS.filter(([, re]) => re.test(text)).map(([name]) => name);

let n = 0;
const check = (name, ok, detail = '') => { n++; if (!ok) { console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`); process.exitCode = 1; } };

// The scanner itself.
check('scan: home path', leaksIn('see /home/alice/.codex/auth.json').includes('home path'));
check('scan: macOS path', leaksIn('{"evidence":"/Users/bob/src/x.ts:3"}').includes('home path'));
check('scan: key', leaksIn('-----BEGIN OPENSSH PRIVATE KEY-----').includes('private key'));
check('scan: token', leaksIn(`token ghp_${'a'.repeat(36)}`).includes('GitHub token'));
// Key shapes, each built from pieces so this file holds no key-shaped literal for a secret scanner to flag.
const body = (c, k) => c.repeat(k);
for (const [shape, key] of [['classic', ['sk', body('a', 48)]], ['project', ['sk', 'proj', `${body('A', 20)}_${body('b', 20)}-${body('9', 20)}`]], ['service account', ['sk', 'svcacct', body('c', 40)]],
  ['admin', ['sk', 'admin', body('d', 40)]], ['anthropic', ['sk', 'ant', 'api03', body('e', 30)]],
  // G4: an underscore or hyphen in the body, other prefixes, and a body whose letter runs are short but holds digits
  ['underscored', ['sk', `${body('f', 20)}_${body('g', 30)}`]], ['None-prefixed', ['sk', 'None', `${body('h', 20)}_${body('i', 30)}`]],
  ['OpenRouter', ['sk', 'or', 'v1', body('0', 64)]], ['other vendor', ['sk', 'kimi', body('k', 40)]], ['short-run project', ['sk', 'proj', body('ab3_', 40)]]] as [string, string[]][]) {
  check(`scan: ${shape} OpenAI-style key`, leaksIn(`OPENAI_API_KEY=${key.join('-')}`).includes('API key'));
}
check('scan: a short sk- word is not a key', leaksIn('use sk-learn and a task-queue-with-a-long-hyphenated-name-xxxxxxxxxxxx').length === 0);
for (const slug of ['sk-learn-compatible-estimator-wrapper-class', 'sk-learn-compatible-estimator-wrapper-class-with-extra-words-appended', 'sk-learn-compatible', 'sk-this-is-just-a-very-long-hyphenated-identifier-name',
  'sk-admin-panel-component-renderer-x', 'sk-proj-compatible-estimator-wrapper', 'sk-svcacct-rotation-helper-for-tests'])
  check(`scan: ${slug} is a slug, not a key`, leaksIn(`import ${slug} from 'x'`).length === 0);
{
  // the key pattern stays linear on a long hyphen-and-letter line (a nested quantifier once took 22 s on 100k chars)
  const t0 = Date.now(); leaksIn(`sk-${'a-'.repeat(50000)}! sk-${'ab_'.repeat(30000)}`);
  check('scan: a 190k-character sk- line scans in under a second', Date.now() - t0 < 1000);
}
check('scan: clean answer', leaksIn('{"choice":"B","evidence":"src/a.ts:12 calls b()"}').length === 0);

// Every committed labelling file.
const self = path.relative(qa, fileURLToPath(import.meta.url)).split(path.sep).join('/');
const files = (spawnSync('git', ['ls-files'], { cwd: qa, encoding: 'utf8' }).stdout ?? '').split('\n').filter((f) => f && f !== self);
check('labelling files are tracked', files.some((f) => f.startsWith('labels/data/')));
for (const f of files) {
  const text = fs.readFileSync(path.join(qa, f), 'utf8');
  if (text.includes('\u0000')) continue; // binary (the frozen codegraph DB is checked by its own golden test)
  const found = leaksIn(text);
  check(`no leak in ${f}`, !found.length, found.join(', '));
}
if (!process.exitCode) console.log(`${n}/${n} committed-file leak checks`);
