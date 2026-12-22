#!/usr/bin/env node
// Freeze a labelled sample into a committed snapshot (labels/data/<name>/) so the oracle-noise
// numbers can be recomputed without the labellers or the repo checkouts:
//   items.jsonl     the sample; `repo` relative to the oracle work dir (no home paths), plus
//                   `stubs`: each Python `@overload` stub answer mapped to its implementation
//                   (SPEC §4), precomputed here because `unstub` otherwise reads the checkout
//   <labeller>.jsonl  the last ok answer per item, for each labeller that answered
// A sample of the unjudged-edge question (items with a `form`, #258) is copied byte for byte instead, every try included, with
// its frame.json, and by default of every labeller there: labels/score-unjudged.ts holds the files to their hashes and counts the tries.
// Usage: node labels/export.ts <sample.jsonl> <answers dir> <dest dir> [--labellers opus,sol,astra]
import * as fs from 'node:fs';
import * as path from 'node:path';
import { config } from '../lib/config.ts';
import { LABELLERS } from './labellers.ts';
import { repoOf, unstub } from './questions.ts';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : d; };
const named = opt('--labellers', null)?.split(','); const labellers = named ?? ['opus', 'sol', 'astra'];
const [sampleFile, answersDir, dest] = args;
if (!sampleFile || !answersDir || !dest) { console.error('usage: export.ts <sample.jsonl> <answers dir> <dest dir> [--labellers a,b,c]'); process.exit(2); }
const readJsonl = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

const drawn = readJsonl(sampleFile);
if (drawn.some((i) => i.form !== undefined)) {
  // the known-answer cases are no draw and have no frame
  const files = [[sampleFile, 'items.jsonl'], ...(drawn.some((i) => i.meta) ? [[path.join(path.dirname(sampleFile), 'frame.json'), 'frame.json']] : []),
    ...(named ?? Object.keys(LABELLERS).filter((l) => fs.existsSync(path.join(answersDir, `${l}.jsonl`)))).map((l) => [path.join(answersDir, `${l}.jsonl`), `${l}.jsonl`])];
  if (!files.some(([, to]) => to.endsWith('.jsonl') && to !== 'items.jsonl')) { console.error(`nothing exported: no labeller's answers in ${answersDir}`); process.exit(1); }
  const gone = files.filter(([from]) => !fs.existsSync(from)).map(([from]) => from);
  if (gone.length) { console.error(`nothing exported, not there: ${gone.join(', ')}`); process.exit(1); }
  fs.mkdirSync(dest, { recursive: true });
  for (const [from, to] of files) fs.copyFileSync(from, path.join(dest, to));
  console.log(`${drawn.length} items as drawn; copied ${files.map(([, to]) => to).join(', ')} -> ${dest}`);
  process.exit(0);
}
fs.mkdirSync(dest, { recursive: true });
const items = drawn.map((item) => {
  const answers = new Set([...item.candidates.map((c) => `${c.file}:${c.line}`), item.meta.scip, ...Object.keys(item.meta.sources ?? {})].filter(Boolean));
  const stubs: Record<string, any> = {};
  for (const a of answers) { const u = unstub(item, a); if (u !== a) stubs[a] = u; }
  const repo = path.relative(config.work, repoOf(item)); // an absolute path, or one already relative to the work dir
  if (repo.startsWith('..')) throw new Error(`${item.id}: repo ${item.repo} is outside the oracle work dir ${config.work}`);
  return { ...item, repo, stubs };
});
fs.writeFileSync(path.join(dest, 'items.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');
const ids = new Set(items.map((i) => i.id));
const counts: Record<string, any> = {};
for (const l of labellers) {
  const file = path.join(answersDir, `${l}.jsonl`);
  if (!fs.existsSync(file)) continue;
  const last = new Map();
  for (const r of readJsonl(file)) if (r.ok && ids.has(r.id)) last.set(r.id, r);
  fs.writeFileSync(path.join(dest, `${l}.jsonl`), [...last.values()].map((r) => JSON.stringify(r)).join('\n') + '\n');
  counts[l] = last.size;
}
console.log(`${items.length} items, ${items.filter((i) => Object.keys(i.stubs).length).length} with overload stubs; answers ${JSON.stringify(counts)} -> ${dest}`);
