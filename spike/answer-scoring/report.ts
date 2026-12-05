#!/usr/bin/env node
// Spike: aggregate score.ts outputs into one table per tool: answer vs stored-edge metrics on the same
// questions, and what separates them.
//
// Usage: node spike/answer-scoring/report.ts <score.json>... [--json out.json]
import * as fs from 'node:fs';

const args = process.argv.slice(2);
const ji = args.indexOf('--json'); const jsonOut = ji >= 0 ? args.splice(ji, 2)[1] : null;
const pct = (a: number, b: number) => (b ? `${(100 * a / b).toFixed(1)}%` : '-');
const mean = (xs: (number | null)[]) => { const v = xs.filter((x) => x != null) as number[]; return v.length ? `${(100 * v.reduce((a, b) => a + b, 0) / v.length).toFixed(1)}%` : '-'; };
const out = {};
const TEST = /(^|\/)(tests?|testing)\/|_test\.go$|(^|\/)test_[^/]*\.py$|_test\.py$|\.test\.[jt]s$|(^|\/)test\/|example_[^/]*_test\.go$/;
for (const f of args) {
  const { tool, version, rows } = JSON.parse(fs.readFileSync(f, 'utf8'));
  const ok = rows.filter((r) => !r.error);
  const sum = (rs, g) => rs.reduce((a, r) => a + (g(r) ?? 0), 0);
  const line = (label, rs) => {
    const atp = sum(rs, (r) => r.answer.tp); const afp = sum(rs, (r) => r.answer.fp); const o = sum(rs, (r) => r.oracle);
    const stp = sum(rs, (r) => r.stored.tp); const sfp = sum(rs, (r) => r.stored.fp);
    const kden = sum(rs, (r) => (r.truncated ? Math.min(r.oracle, r.shown) : r.oracle));
    return `| ${tool} | ${label} | ${rs.length} | ${pct(atp, atp + afp)} | ${pct(atp, o)} | ${mean(rs.map((r) => r.answer.recall))} | ${pct(atp, kden)} | ${pct(stp, stp + sfp)} | ${pct(stp, o)} | ${mean(rs.map((r) => r.stored.recall))} |`;
  };
  // answer-vs-stored, per question: identical sets, and what the differing items are
  const same = rows.filter((r) => r.diff.answerOnly.length === 0 && r.diff.storedOnly.length === 0).length;
  const aOnly = rows.flatMap((r) => r.diff.answerOnly); const sOnly = rows.flatMap((r) => r.diff.storedOnly.map((x) => ({ ...x, truncated: r.truncated, error: r.error, targetOk: r.targetOk })));
  const cats = {
    questions: rows.length, errors: rows.filter((r) => r.error).length, notFound: rows.filter((r) => /not.?found/i.test(r.error ?? '')).length,
    unstable: rows.filter((r) => r.stable === false).length, stabilityChecked: rows.filter((r) => r.stable != null).length, ambiguous: ok.filter((r) => r.ambiguous).length, wrongTarget: ok.filter((r) => r.targetOk === false).length, targetUnknown: ok.filter((r) => r.targetOk == null).length,
    truncated: ok.filter((r) => r.truncated).length, extraCalls: sum(rows, (r) => r.calls - 1),
    sameAsStored: same,
    answerOnly: { total: aOnly.length, guessedRight: aOnly.filter((x) => x.guessedEdge && x.oracle).length, guessedWrongOrSilent: aOnly.filter((x) => x.guessedEdge && !x.oracle).length,
      notGuessedRight: aOnly.filter((x) => !x.guessedEdge && x.oracle).length, notGuessedOther: aOnly.filter((x) => !x.guessedEdge && !x.oracle).length },
    storedOnly: { total: sOnly.length, inOracle: sOnly.filter((x) => x.oracle).length, byTruncation: sOnly.filter((x) => x.truncated).length, byError: sOnly.filter((x) => x.error).length,
      byWrongTarget: sOnly.filter((x) => !x.error && x.targetOk === false).length,
      inTestFiles: sOnly.filter((x) => !x.truncated && !x.error && x.targetOk !== false && TEST.test(x.file ?? '')).length, other: sOnly.filter((x) => !x.truncated && !x.error && x.targetOk !== false && !TEST.test(x.file ?? '')).length },
    unmappedAnswerItems: sum(rows, (r) => r.answer.unmapped), nonCallAnswerItems: sum(rows, (r) => r.answer.nonCall), unalignedAnswerItems: sum(rows, (r) => r.answer.unaligned),
  };
  out[tool] = { version, cats };
  console.log(`\n## ${tool} (${version})\n`);
  console.log('| tool | slice | answers | answer P (micro) | answer R (micro) | answer R (macro) | answer R@k (micro) | stored P (micro) | stored R (micro) | stored R (macro) |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  console.log(line('all (errors count as empty)', rows));
  for (const d of ['callers', 'callees']) console.log(line(d, rows.filter((r) => r.dirn === d)));
  for (const b of ['1', '2-5', '6-20', '>20']) console.log(line(`callers, oracle ${b}`, rows.filter((r) => r.dirn === 'callers' && r.bin === b)));
  for (const l of ['python', 'go', 'typescript', 'javascript']) console.log(line(`lang ${l}`, rows.filter((r) => r.lang === l)));
  console.log(`\n${JSON.stringify(cats)}`);
}
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(out, null, 1));
