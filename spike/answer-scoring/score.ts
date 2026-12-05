#!/usr/bin/env node
// Spike: score one subject's answers (ask.ts) against the oracle's callers/callees of each sampled F,
// and against the same subject's stored edges for F (function-pair track, same index), with the
// pair track's own mappers: an answer item (a subject node) maps as an edge endpoint would.
//
// Usage: node spike/answer-scoring/score.ts <answers.json> <sample.json> <scratch dir> <scip dir> <out.json>
//   <scip dir> holds <repo>-*.scip (runs/dev4-ca5d6aa/scip, read-only).
// Per question: TP = answer items whose pair is an oracle pair; FP = items whose pair the oracle answers
// for (a reference named like the callee inside the caller) but lacks; unaligned = the oracle is silent;
// unmapped = no subject node, or no oracle definition for it. precision = TP/(TP+FP); recall = TP/|oracle|;
// recall@k = TP/min(|oracle|, k) with k = items shown when the answer says it was cut, else = recall.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createContext } from '../../oracle/context.ts';
import { missing } from '../../oracle/missing.ts';
import { pairTrackFull } from './pairs-full.ts';

const [answersFile, sampleFile, scratch, scipDir, outFile] = process.argv.slice(2);
if (!outFile) { console.error('usage: score.ts <answers.json> <sample.json> <scratch dir> <scip dir> <out.json>'); process.exit(2); }
const ans = JSON.parse(fs.readFileSync(answersFile, 'utf8'));
const sample = JSON.parse(fs.readFileSync(sampleFile, 'utf8'));
const LANG = { requests: 'python', click: 'python', mux: 'go', ky: undefined, express: undefined };
const tool = ans.tool;
const qById = new Map(sample.items.map((q) => [q.id, q]));
const rows = [];
for (const repo of [...new Set(ans.results.map((r) => r.repo))] as string[]) {
  const base = path.join(scratch, tool, repo);
  const scip = path.join(scipDir, fs.readdirSync(scipDir).find((f) => f.startsWith(`${repo}-`) && f.endsWith('.scip')));
  const ctx = createContext({ repo: path.join(base, 'repo'), scipFile: scip, out: undefined, lang: LANG[repo], missing: true, redact: false, allSites: true,
    show: 0, disabled: new Set<string>(), exclude: '', snapshot: path.join(base, 'snapshot.json'), subjectFailed: undefined });
  const log = console.log; console.log = () => {};
  try { missing(ctx); } finally { console.log = log; }
  const units = ctx.allSites.map((s) => { const i = s.site.lastIndexOf(':'); return { file: s.site.slice(0, i), line: Number(s.site.slice(i + 1)), sym: s.scip, decorator: s.key.startsWith('decorator|') }; });
  const p = pairTrackFull(ctx, units, []);
  const asSrc = (n) => ({ sfile: n.file, ssimple: n.name, skind: n.kind, sstart: n.start, send: n.end });
  const asDst = (n) => ({ tfile: n.file, tname: n.name, tstart: n.start, tend: n.end });
  for (const r of ans.results.filter((x) => x.repo === repo)) {
    const q: any = qById.get(r.id);
    const F = q.sym; const callers = r.dirn === 'callers';
    const pair = (x) => (callers ? p.key(x, F) : p.key(F, x));
    const oracleSet = new Set<string>(); for (const [c, d] of p.oracle.values()) { if (callers && d === F) oracleSet.add(c); if (!callers && c === F) oracleSet.add(d); }
    const stored = new Set<string>(); for (const [c, d] of p.subject.values()) { if (callers && d === F) stored.add(c); if (!callers && c === F) stored.add(d); }
    const guessedSet = new Set<string>(); for (const k of p.guessed) { const [c, d] = k.split('\u0000'); if (callers && d === F) guessedSet.add(c); if (!callers && c === F) guessedSet.add(d); }
    const sampleSet = new Set<string>(callers ? q.callers : q.callees);
    const oracleDrift = oracleSet.size !== sampleSet.size || [...oracleSet].some((x) => !sampleSet.has(x));
    // the answer, as oracle definitions
    const answer = new Set<string>(); let unmapped = 0;
    let nonCall = 0;
    for (const it of r.items) {
      // codegraph answers of runs before ask.ts mapped file-level callers: `file <name> <path>:<line>`
      const fl = !it.node && /^file \S+ (\S+):\d+/.exec(it.label ?? '');
      if (fl) it.node = { id: `file:${fl[1]}`, kind: 'file', name: fl[1], file: fl[1], start: 1, end: 1 };
      // codegraph's callees list non-call relations too (`[references]`: a type named in the body)
      if (/\[references\]$/.test(it.label ?? '')) nonCall++;
      if (!it.node) { unmapped++; continue; }
      const m = callers ? p.mapCaller(asSrc(it.node)) : (it.node.kind === 'file' ? null : p.mapTarget(asDst(it.node)));
      if (!m) { unmapped++; continue; }
      answer.add(m);
    }
    const targetOk = r.targetNode ? (callers ? p.mapTarget(asDst(r.targetNode)) === F : p.mapCaller(asSrc(r.targetNode)) === F) : null;
    const judge = (set: Set<string>, voicedFn) => {
      let tp = 0; let fp = 0; let un = 0;
      for (const x of set) { if (oracleSet.has(x)) tp++; else if (voicedFn(x)) fp++; else un++; }
      return { tp, fp, unaligned: un };
    };
    const nameOf = (x) => (x.startsWith('file:') ? x : p.name(x));
    const fileOf = (x) => (x.startsWith('file:') ? x.slice(5) : p.rangesOf.get(x)?.[0]?.file ?? ctx.defs.get(x)?.[0]?.file ?? null);
    const voicedAnswer = (x) => (callers ? p.answers(x, F, q.name.replace(/^#/, '')) : p.answers(F, x, nameOf(x)));
    const voicedStored = (x) => p.voiced.has(pair(x));
    const A = judge(answer, voicedAnswer); const S = judge(stored, voicedStored);
    const k = r.truncated ? r.items.length : null;
    const recall = (j) => (oracleSet.size ? j.tp / oracleSet.size : null);
    const prec = (j) => (j.tp + j.fp ? j.tp / (j.tp + j.fp) : null);
    const onlyA = [...answer].filter((x) => !stored.has(x)); const onlyS = [...stored].filter((x) => !answer.has(x));
    rows.push({
      id: r.id, repo, lang: q.lang, bin: q.bin, dirn: r.dirn, name: q.name, oracle: oracleSet.size, oracleDrift,
      error: r.error, stable: r.stable, calls: r.calls, ambiguous: r.ambiguous, truncated: r.truncated, rows: r.rows, shown: r.items.length, total: r.total, targetOk,
      answer: { size: answer.size, unmapped, nonCall, ...A, precision: prec(A), recall: recall(A), recallAtK: k == null ? recall(A) : (oracleSet.size ? A.tp / Math.min(oracleSet.size, k) : null) },
      stored: { size: stored.size, ...S, precision: prec(S), recall: recall(S) },
      diff: {
        answerOnly: onlyA.map((x) => ({ sym: nameOf(x), file: fileOf(x), oracle: oracleSet.has(x), guessedEdge: guessedSet.has(x) })),
        storedOnly: onlyS.map((x) => ({ sym: nameOf(x), file: fileOf(x), oracle: oracleSet.has(x) })),
      },
    });
  }
}
fs.writeFileSync(outFile, JSON.stringify({ tool, version: ans.version, rows }, null, 1));
const n = rows.length; const errs = rows.filter((r) => r.error).length;
const sum = (f) => rows.reduce((a, r) => a + (f(r) ?? 0), 0);
console.log(`${tool}: ${n} answers, ${errs} errors, oracle drift ${rows.filter((r) => r.oracleDrift).length}`);
const micro = (side) => { const tp = sum((r) => r[side].tp); const fp = sum((r) => r[side].fp); const o = sum((r) => r.oracle); return `P ${(100 * tp / (tp + fp)).toFixed(1)} R ${(100 * tp / o).toFixed(1)}`; };
console.log(`  answer micro ${micro('answer')}; stored micro ${micro('stored')}`);
