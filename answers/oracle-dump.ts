#!/usr/bin/env node
// Answer track (#135 §4; frozen with answers/PREREGISTRATION.md): run the SPEC §3 function-pair track for one repo and one subject
// snapshot, and dump the full pair sets with oracle symbols (oracle/pairs.ts returns counts only).
//
// Usage: node answers/oracle-dump.ts <repo dir> <index.scip> <lang: python|go|ts> <snapshot.json> <out.json>
// The oracle side (units, containers) depends only on the repo and the SCIP index; the subject side on the snapshot.
// Skipped units (skip-* rules) are not exposed by missing.ts, so `skippedPairs` is empty here: a subject-only pair a
// skipped unit carries counts as subject-only (it is in the `skipped` column of the published table).
import * as fs from 'node:fs';
import { createContext } from '../oracle/context.ts';
import { missing } from '../oracle/missing.ts';
import { pairTrackFull } from './pairs-full.ts';

const [repo, scipFile, lang, snapshot, out] = process.argv.slice(2);
if (!out) { console.error('usage: oracle-dump.ts <repo> <index.scip> <python|go|ts> <snapshot.json> <out.json>'); process.exit(2); }
const opts = {
  repo, scipFile, out: undefined, lang: lang === 'ts' ? undefined : lang, missing: true, redact: false, allSites: true,
  // The sample was drawn before these two rules (SPEC v16.0), and is judged by the calls it was drawn from.
  show: 0, disabled: new Set(['go-type-arguments', 'skip-conversion']), exclude: process.env.ORACLE_EXCLUDE ?? '', snapshot, subjectFailed: undefined,
};
const ctx = createContext(opts);
const log = console.log; console.log = () => {};
try { missing(ctx); } finally { console.log = log; }
const units = ctx.allSites.map((s) => {
  const i = s.site.lastIndexOf(':');
  return { file: s.site.slice(0, i), line: Number(s.site.slice(i + 1)), sym: s.scip, decorator: s.key.startsWith('decorator|') };
});
const p = pairTrackFull(ctx, units, []);
// Where each oracle definition is (first site), for asking a tool by name and file.
const where = {};
for (const [sym, list] of ctx.defs) if (list.length) where[sym] = { file: list[0].file, line: list[0].line, name: p.name(sym) };
for (const [file, list] of p.containers) for (const c of list) if (!where[c.sym]) where[c.sym] = { file, line: c.line, name: p.name(c.sym) };
const pairs = (m) => [...m.values()];
fs.writeFileSync(out, JSON.stringify({
  repo, lang, snapshot,
  oracle: pairs(p.oracle), decoratorOnly: pairs(p.decoratorOnly), subject: pairs(p.subject),
  guessed: [...p.guessed].map((k: string) => k.split('\u0000')), voiced: [...p.voiced].map((k: string) => k.split('\u0000')),
  containers: Object.fromEntries([...p.rangesOf].map(([sym, r]) => [sym, r])),
  where,
}));
console.log(`${repo}: oracle pairs ${p.oracle.size}, subject pairs ${p.subject.size}, matched ${[...p.subject.keys()].filter((k) => p.oracle.has(k)).length}`);
