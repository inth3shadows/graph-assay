#!/usr/bin/env node
// No committed text file may carry a local home path or a credential. Labelling answers are the main
// risk (a labeller steered by a prompt injection could copy either into its answer; SECURITY.md), and
// frozen tool outputs are the next (an export records absolute paths). Part of `graph-assay check`.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const qa = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// An `sk-` key (OpenAI, OpenRouter, other vendors; `sk-ant-` is matched on its own): a body of 20+ key
// characters with a random-looking stretch, 16 or more letters and digits in a row holding both, which a
// hyphenated slug (`sk-learn-compatible-estimator`, `sk-internationalization-helper`, `sk-v1-2-3-shim`) has
// not (G4, S8). Candidates are found with one greedy pattern and judged in code, so a line of many `sk-`
// starts is scanned once (S2).
function isSkKey(text: string): boolean {
  for (const m of text.matchAll(/(?<![A-Za-z0-9])sk-(?!ant-)([A-Za-z0-9_-]{20,})/g))
    if (m[1].split(/[_-]/).some((run) => run.length >= 16 && /\d/.test(run) && /[A-Za-z]/.test(run))) return true;
  return false;
}
const skKey = { test: isSkKey };
export const LEAKS: [string, { test: (text: string) => boolean }][] = [
  ['home path', /(?:\/home\/[A-Za-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\\\?Users\\\\?[A-Za-z0-9._-]+|\/root\/)/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS key id', /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/],
  ['GitHub token', /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})(?![A-Za-z0-9])/],
  ['API key', /(?<![A-Za-z0-9])(?:sk-ant-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|xox[abprs]-[A-Za-z0-9-]{10,})(?![A-Za-z0-9])/],
  ['API key', skKey],
];
// A key starts and ends next to anything but a letter or digit (`MY_sk-…`, `AKIA…_old` too). The committed
// files are raw JSON text, where a key can follow an escape that ends in a letter or digit (`\n`, `\u001b`): the
// text is scanned as it is and with every escape read as a space, in one left-to-right pass so `\\` stays a pair.
// Scanning both keeps what the raw text shows (a `C:\Users\tom` home path). URL-encoded text is not decoded.
// An ANSI colour or cursor sequence (`\u001b[32m`, frozen tool output) goes whole: its final letter would hide a key.
const unescaped = (raw: string) => raw.replace(/(?:\\u001[bB]|\x1b)\[[0-9;?]*[A-Za-z]/g, ' ').replace(/\\(?:u[0-9A-Fa-f]{4}|.)/gs, ' ');
export const leaksIn = (raw) => [...new Set([raw, unescaped(raw)].flatMap((text) => LEAKS.filter(([, re]) => re.test(text)).map(([name]) => name)))];

let n = 0;
const check = (name, ok, detail = '') => { n++; if (!ok) { console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`); process.exitCode = 1; } };

// The scanner itself.
check('scan: home path', leaksIn('see /home/alice/.codex/auth.json').includes('home path'));
check('scan: macOS path', leaksIn('{"evidence":"/Users/bob/src/x.ts:3"}').includes('home path'));
check('scan: key', leaksIn('-----BEGIN OPENSSH PRIVATE KEY-----').includes('private key'));
check('scan: token', leaksIn(`token ghp_${'a'.repeat(36)}`).includes('GitHub token'));
// Key shapes, each built from pieces so this file holds no key-shaped literal for a secret scanner to flag.
const body = (c, k) => c.repeat(k).slice(0, k);
for (const [shape, key] of [['classic', ['sk', body('aB3', 48)]], ['project', ['sk', 'proj', `${body('A7', 20)}_${body('b2', 20)}-${body('9z', 20)}`]], ['service account', ['sk', 'svcacct', body('c4', 40)]],
  ['admin', ['sk', 'admin', body('d5', 40)]], ['anthropic', ['sk', 'ant', 'api03', body('e', 30)]],
  // G4: an underscore or hyphen in the body, and other prefixes
  ['underscored', ['sk', `${body('f6', 20)}_${body('g7', 30)}`]], ['None-prefixed', ['sk', 'None', `${body('h8', 20)}_${body('i9', 30)}`]],
  ['OpenRouter', ['sk', 'or', 'v1', body('0a', 64)]], ['other vendor', ['sk', 'kimi', body('k1', 40)]]] as [string, string[]][]) {
  check(`scan: ${shape} OpenAI-style key`, leaksIn(`OPENAI_API_KEY=${key.join('-')}`).includes('API key'));
}
{
  // Realistic project keys: 200 bodies of 150 base64url characters from a seeded generator, all caught (S11).
  let seed = 7;
  function rnd(): number { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
  const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const missed = Array.from({ length: 200 }, () => ['sk', 'proj', Array.from({ length: 150 }, () => b64[Math.floor(rnd() * 64)]).join('')].join('-')).filter((k) => !leaksIn(k).includes('API key'));
  check('scan: 200 realistic project keys are all caught', missed.length === 0);
}
// a key right after a JSON string's escaped newline or tab, or glued to a name with `_`, is still a key
{
  const keys: [string, string][] = [['API key', ['sk', 'proj', `${body('A7', 20)}_${body('b2', 20)}`].join('-')], ['API key', ['sk', 'ant', 'api03', body('e', 30)].join('-')],
    ['AWS key id', `AKIA${body('Q7', 16)}`], ['GitHub token', `ghp_${body('a1', 36)}`], ['API key', `AIza${body('x9', 35)}`]];
  keys.push(['GitHub token', `github_pat_${body('c3', 40)}`], ['API key', `xoxb-${body('d4', 30)}`]);
  // A2: any JSON escape before a key (an ANSI colour, a form feed, an escaped non-ASCII letter)
  for (const [kind, key] of keys) for (const before of ['\\n', '\\t', '\\r', 'MY_', '\\u001b[32m', '\\f', '\\b', 'caf\\u00e9', '\\u000a'])
    check(`scan: ${kind} after ${before}`, leaksIn(JSON.stringify({ evidence: `export KEY` }).slice(0, -2) + before + key + '"}').includes(kind));
}
// A3: a key glued to a name after it
for (const [kind, key] of [['AWS key id', `AKIA${body('Q7', 16)}_old`], ['GitHub token', `ghp_${body('a1', 36)}_backup`], ['API key', `AIza${body('x9', 35)}_x`]] as [string, string][])
  check(`scan: ${kind} glued to _ after it`, leaksIn(`KEY=${key}`).includes(kind));
// A1: a Windows home path whose user name starts with n, r or t, as plain text and inside a JSON string
for (const p of ['C:\\Users\\tom\\x.ts', 'C:\\Users\\nancy\\x.ts', 'C:\\Users\\rob\\x.ts'])
  check(`scan: home path ${p}`, leaksIn(p).includes('home path') && leaksIn(JSON.stringify({ e: p })).includes('home path'));
check('scan: a short sk- word is not a key', leaksIn('use sk-learn and a task-queue-with-a-long-hyphenated-name-xxxxxxxxxxxx').length === 0);
for (const slug of ['sk-learn-compatible-estimator-wrapper-class', 'sk-learn-compatible-estimator-wrapper-class-with-extra-words-appended', 'sk-learn-compatible', 'sk-this-is-just-a-very-long-hyphenated-identifier-name',
  'sk-admin-panel-component-renderer-x', 'sk-proj-compatible-estimator-wrapper', 'sk-svcacct-rotation-helper-for-tests',
  // S8: a long word, camelCase, dates and versions are not random
  'sk-internationalization-helper', 'sk-learnCompatibleEstimatorWrapper', 'sk-learn-2024-12-02-release-notes', 'sk-v1-2-3-compat-wrapper', 'sk-ui-component-library-v2-3-4'])
  check(`scan: ${slug} is a slug, not a key`, leaksIn(`import ${slug} from 'x'`).length === 0);
{
  // the key pattern stays linear on a long hyphen-and-letter line (a nested quantifier once took 22 s on 100k chars)
  const t0 = Date.now(); leaksIn(`sk-${'a-'.repeat(50000)}! sk-${'ab_'.repeat(30000)} ${'sk-'.repeat(40000)}! ${'sk-a-'.repeat(20000)}`);
  check('scan: long sk- lines, one start or 60000 of them, scan in under a second (S2)', Date.now() - t0 < 1000);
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
