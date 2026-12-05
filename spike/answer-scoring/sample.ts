#!/usr/bin/env node
// Spike: draw the preregistered question sample for agent-answer scoring from oracle dumps
// (oracle-dump.ts). A question subject F is an oracle function or method definition (SCIP symbol
// ending in `().`, no local) with at least one oracle caller on the function-pair track. Strata:
// language x oracle caller count (1, 2-5, 6-20, >20). Within a stratum, candidates are sorted by
// (repo, symbol) and shuffled with mulberry32(SEED); the first PER_CELL are taken (all when fewer).
// Each F is asked both questions: "who calls F" and "what does F call".
//
// Usage: node spike/answer-scoring/sample.ts <out sample.json> <dump.json>...
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

export const SEED = 135; // the must-do epic's number; fixed before any answer was collected
export const PER_CELL = 6;
const BINS = [['1', 1, 1], ['2-5', 2, 5], ['6-20', 6, 20], ['>20', 21, Infinity]] as const;
const LANG = { requests: 'python', click: 'python', mux: 'go', ky: 'typescript', express: 'javascript' };

function mulberry32(a: number) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const [out, ...dumps] = process.argv.slice(2);
if (!out || !dumps.length) { console.error('usage: sample.ts <out.json> <dump.json>...'); process.exit(2); }
const cands = new Map<string, any[]>();
const inputs = [];
for (const f of dumps) {
  const buf = fs.readFileSync(f);
  const d = JSON.parse(buf.toString());
  const repo = path.basename(d.repo.replace(/\/repo$/, '')).replace(/^w-/, '').replace(/-code-graph-rag$/, '');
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
    const lang = LANG[repo];
    const w = d.where[sym];
    const item = { repo, lang, bin, sym, name: w.name, file: w.file, line: w.line, callers: [...cs].sort(), callees: [...(callees.get(sym) ?? [])].sort() };
    const k = `${lang}|${bin}`;
    (cands.get(k) ?? cands.set(k, []).get(k)).push(item);
  }
}
const items = []; const strata = {};
for (const lang of ['python', 'go', 'typescript', 'javascript']) for (const [bin] of BINS) {
  const list = (cands.get(`${lang}|${bin}`) ?? []).sort((a, b) => (a.repo + a.sym < b.repo + b.sym ? -1 : 1));
  const rnd = mulberry32(SEED);
  for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  const take = list.slice(0, PER_CELL);
  strata[`${lang}|${bin}`] = { population: list.length, sampled: take.length };
  items.push(...take);
}
items.forEach((x, i) => { x.id = `q${String(i + 1).padStart(3, '0')}`; });
const doc = {
  what: 'graph-assay answer-scoring spike: preregistered question sample (who calls F / what does F call)',
  rule: 'F = oracle function/method definition (SCIP `().`, no local) with >=1 oracle caller on the SPEC v8 function-pair track; strata language x caller count (1, 2-5, 6-20, >20); per stratum sort by (repo, symbol), mulberry32(seed) Fisher-Yates, first perCell',
  seed: SEED, perCell: PER_CELL, corpus: 'corpus/v1.txt dev split (requests, click, mux, ky, express)',
  oracle: 'SCIP indexes of runs/dev4-ca5d6aa (scip-python 0.6.8, scip-go 0.2.8, scip-typescript 0.5.2), pair track of oracle/pairs.ts at main e4ab38d',
  inputs, strata,
  items: items.map(({ id, repo, lang, bin, sym, name, file, line, callers, callees }) => ({ id, repo, lang, bin, sym, name, file, line, callers, callees })),
};
const text = `${JSON.stringify(doc, null, 1)}\n`;
fs.writeFileSync(out, text);
console.log(`items ${items.length}; sha256 ${createHash('sha256').update(text).digest('hex')}`);
for (const [k, v] of Object.entries<any>(strata)) console.log(`  ${k.padEnd(16)} population ${v.population}, sampled ${v.sampled}`);
