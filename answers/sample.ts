#!/usr/bin/env node
// Answer track (#135 §4): draw the preregistered question sample from oracle pair dumps (oracle-dump.ts).
// Frozen before the corpus v4 held-out run (answers/PREREGISTRATION.md): the rule below, the seed and the
// per-stratum count are not changed once any held-out repository's oracle output exists.
//
// A question subject F is an oracle function or method definition (SCIP symbol ending in `().`, no local)
// with at least one oracle caller on the SPEC §3 function-pair track. Strata: language x oracle caller count
// (1, 2-5, 6-20, >20). Within a stratum, candidates are sorted by (repo, symbol) and shuffled with
// mulberry32(SEED) Fisher-Yates; the first PER_CELL are taken (all when fewer). Each F is asked both
// questions: "who calls F" and "what does F call". A repository's language is its corpus row's.
//
// Usage: node answers/sample.ts <corpus file> <oracle description> <out sample.json> <dump.json>...
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/main.ts';
import { SUBJECT_NAMES } from '../lib/subjects/names.ts';
import { readRepos } from '../differential/builds.ts';

export const SEED = 135; // the must-do epic's number; fixed before any answer was collected (dev spike, 2026-12-05)
export const PER_CELL = 6;
export const BINS = [['1', 1, 1], ['2-5', 2, 5], ['6-20', 6, 20], ['>20', 21, Infinity]] as const;
export const LANGS = ['python', 'go', 'typescript', 'javascript'];

function mulberry32(a: number) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** The corpus repository a dump is of: its oracle work dir, `w-<repo>` or `w-<repo>-<subject>`. */
export function repoOf(dumpRepo: string) {
  let r = path.basename(dumpRepo.replace(/\/repo\/?$/, '')).replace(/^w-/, '');
  for (const s of SUBJECT_NAMES) if (r.endsWith(`-${s}`)) r = r.slice(0, -(s.length + 1));
  return r;
}

/** Draws the sample from parsed dumps; `langOf` maps a repository to its corpus language. */
export function draw(dumps: any[], langOf: Record<string, string>, seed = SEED, perCell = PER_CELL) {
  const cands = new Map<string, any[]>();
  const inputs = [];
  for (const d of dumps) {
    const repo = repoOf(d.repo);
    const lang = langOf[repo];
    if (!LANGS.includes(lang)) throw new Error(`${repo}: no scored language in the corpus (${lang})`);
    inputs.push({ repo, oraclePairs: d.oracle.length });
    const callers = new Map<string, Set<string>>(); const callees = new Map<string, Set<string>>();
    for (const [c, dd] of d.oracle) {
      (callers.get(dd) ?? callers.set(dd, new Set()).get(dd)).add(c);
      (callees.get(c) ?? callees.set(c, new Set()).get(c)).add(dd);
    }
    for (const [sym, cs] of callers) {
      if (!sym.endsWith(').') || sym.includes('local ') || !d.where[sym]) continue;
      const n = cs.size;
      const bin = BINS.find(([, lo, hi]) => n >= lo && n <= hi)[0];
      const w = d.where[sym];
      const item = { repo, lang, bin, sym, name: w.name, file: w.file, line: w.line, callers: [...cs].sort(), callees: [...(callees.get(sym) ?? [])].sort() };
      const k = `${lang}|${bin}`;
      (cands.get(k) ?? cands.set(k, []).get(k)).push(item);
    }
  }
  const items = []; const strata = {};
  for (const lang of LANGS) for (const [bin] of BINS) {
    const list = (cands.get(`${lang}|${bin}`) ?? []).sort((a, b) => (a.repo + a.sym < b.repo + b.sym ? -1 : 1));
    const rnd = mulberry32(seed);
    for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
    const take = list.slice(0, perCell);
    strata[`${lang}|${bin}`] = { population: list.length, sampled: take.length };
    items.push(...take);
  }
  items.forEach((x, i) => { x.id = `q${String(i + 1).padStart(3, '0')}`; });
  return { inputs, strata, items };
}

if (isMain(import.meta.url)) {
  const [corpus, oracle, out, ...dumpFiles] = process.argv.slice(2);
  if (!out || !dumpFiles.length) { console.error('usage: sample.ts <corpus file> <oracle description> <out.json> <dump.json>...'); process.exit(2); }
  const langOf = Object.fromEntries(readRepos(corpus).map((r) => [r.name, r.language]));
  const { inputs, strata, items } = draw(dumpFiles.map((f) => JSON.parse(fs.readFileSync(f, 'utf8'))), langOf);
  const sampler = createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex');
  const doc = {
    what: 'graph-assay answer track: preregistered question sample (who calls F / what does F call)',
    rule: 'F = oracle function/method definition (SCIP `().`, no local) with >=1 oracle caller on the SPEC function-pair track; strata language x caller count (1, 2-5, 6-20, >20); per stratum sort by (repo, symbol), mulberry32(seed) Fisher-Yates, first perCell',
    seed: SEED, perCell: PER_CELL, sampler, corpus: path.basename(corpus), oracle,
    inputs, strata,
    items: items.map(({ id, repo, lang, bin, sym, name, file, line, callers, callees }) => ({ id, repo, lang, bin, sym, name, file, line, callers, callees })),
  };
  const text = `${JSON.stringify(doc, null, 1)}\n`;
  fs.writeFileSync(out, text);
  console.log(`items ${items.length}; sha256 ${createHash('sha256').update(text).digest('hex')}; sampler ${sampler}`);
  for (const [k, v] of Object.entries<any>(strata)) console.log(`  ${k.padEnd(16)} population ${v.population}, sampled ${v.sampled}`);
}
