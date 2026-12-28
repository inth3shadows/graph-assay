// Which reserves stand in for the held-out rows whose compiler reference failed (SPEC §8, #392). `tools/repro-host.ts --settle` tries the
// reserves and writes a record, which is committed as corpus/settled/<corpus>.json. The rows of a run are never written down beside it: they
// are worked out here, from the registered corpus file and the record, each time.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const SETTLED_SCHEMA = 'graph-assay/settled@1';
/** A line of the corpus file, as differential/builds.ts reads it. */
interface Line { name: string; sha: string; language: string; split: string }
/** What the reference gave on one repository (`Outcome` of tools/reference.ts). */
export interface Result { name: string; sha: string; language: string; outcome: string; reason?: string }
/** A held-out run that came before. `sha256` is that of its run.json, null when there was none. `toolsStarted`: in it or in a run before it, also when nobody can tell.
 * `repos` are its rows, null when nobody can tell: once a tool has started, every later run has the same ones. */
export interface Earlier { id: string | null; started: string | null; sha256: string | null; toolsStarted: boolean; repos: string[] | null }
/** The settling of one stopped run: the rows that failed there, and every reserve that was tried for them, in order. `run` is the sha256 of its run.json. */
export interface Round { run: string; image: string; limits: Record<string, number>; failed: Result[]; tried: Result[] }
export interface Settled {
  schema: typeof SETTLED_SCHEMA; corpus: { file: string; sha256: string };
  /** The held-out runs up to the last one that was settled, the oldest first. No tool had started in any of them. */
  runs: Earlier[]; rounds: Round[];
  /** The language that has no reserve left: no run takes such a record. */
  ranOut?: string;
}
/** A row that left the run, the reserves that failed in its place, and the one that took it. That one can leave in a later round. */
export interface Replaced { row: string; reason: string; failed: { name: string; reason: string }[]; by: string }

const HASH = /^[0-9a-f]{64}$/;
const sha = (d: Buffer | string) => createHash('sha256').update(d).digest('hex');

/** The rows after these rounds, in the corpus file's order, a reserve among them still marked `reserve`. `next` is the reserve that the last round has
 * to try now, and `ranOut` the language that has none left for it; the rows are settled when both are null. Throws when a round does not follow the rule. */
export function settle<L extends Line>(lines: L[], rounds: Pick<Round, 'failed' | 'tried'>[]): { rows: L[]; replaced: Replaced[]; next: L | null; ranOut: string | null } {
  const at = (name: string) => lines.findIndex((l) => l.name === name);
  let rows = lines.filter((l) => l.split === 'heldout'); const unused = lines.filter((l) => l.split === 'reserve'); const replaced: Replaced[] = [];
  let next: L | null = null; let ranOut: string | null = null;
  const reasonOf = (r: Result) => { if (r.outcome !== 'failed' || typeof r.reason !== 'string' || !r.reason) throw new Error(`${r.name}: no failure with a reason is recorded`); return r.reason; };
  for (const { failed, tried } of rounds) {
    if (next || ranOut) throw new Error('a round follows one that did not settle every row');
    if (!failed.length) throw new Error('a round in which no row failed');
    let left = 0; let last = -1; const before = rows; // the rows of the run that stopped: a reserve put in now is none of them
    for (const f of failed) {
      const row = before.find((r) => r.name === f.name); const reason = reasonOf(f);
      if (!row || row.sha !== f.sha) throw new Error(`${f.name} at ${f.sha} is no row of that run`);
      if (at(f.name) <= last) throw new Error(`${f.name} is not in the corpus file's order`);
      last = at(f.name); const gone: Replaced['failed'] = [];
      for (;;) {
        const i = unused.findIndex((r) => r.language === row.language); if (i < 0) { ranOut = row.language; break; }
        const t = tried[left]; if (!t) { next = unused[i]; break; }
        if (t.name !== unused[i].name || t.sha !== unused[i].sha) throw new Error(`${t.name} was tried for ${f.name}, where ${unused[i].name} is the next unused ${row.language} reserve`);
        left++; const [reserve] = unused.splice(i, 1);
        if (t.outcome !== 'passed') { gone.push({ name: t.name, reason: reasonOf(t) }); continue; }
        rows = rows.map((r) => (r === row ? reserve : r)); replaced.push({ row: f.name, reason, failed: gone, by: t.name }); break;
      }
      if (next || ranOut) break;
    }
    if (left < tried.length) throw new Error(`${tried[left].name} was tried, and no row needed it`);
  }
  return { rows: rows.sort((a, b) => at(a.name) - at(b.name)), replaced, next, ranOut };
}

/** Where the record of a corpus file is committed. */
export const settledFile = (corpusFile: string) => path.join(path.dirname(corpusFile), 'settled', `${path.basename(corpusFile, '.txt')}.json`);

/** The record of a corpus file with the rows it gives, or null when there is none. Throws, naming the file, on one that a run must not use. `lines`: its held-out rows and reserves. */
export function readSettled<L extends Line>(corpusFile: string, lines: L[]): { record: Settled; rows: L[]; replaced: Replaced[] } | null {
  const file = settledFile(corpusFile); if (!fs.existsSync(file)) return null;
  try {
    const v: Settled = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (v?.schema !== SETTLED_SCHEMA) throw new Error(`schema is ${JSON.stringify(v?.schema)}, not ${SETTLED_SCHEMA}`);
    if (v.corpus?.sha256 !== sha(fs.readFileSync(corpusFile))) throw new Error('it is of another corpus file');
    if (!Array.isArray(v.runs) || !Array.isArray(v.rounds) || !v.rounds.length) throw new Error('it holds no round');
    for (const r of v.runs) if (r?.toolsStarted !== false || !HASH.test(r.sha256 ?? '') || !Array.isArray(r.repos)) throw new Error(`run ${r?.id ?? 'unknown'}: a tool had started, or nobody can tell`);
    const order = v.rounds.map((r) => v.runs.findIndex((x) => x.sha256 === r.run));
    if (order.some((n, i) => n < 0 || (i > 0 && n <= order[i - 1])) || order[order.length - 1] !== v.runs.length - 1) throw new Error('its rounds and its runs do not agree');
    if (v.rounds.some((r) => !Array.isArray(r.failed) || !Array.isArray(r.tried))) throw new Error('a round without its outcomes');
    const { rows, replaced, next, ranOut } = settle(lines, v.rounds);
    if (ranOut || v.ranOut) throw new Error(`no ${ranOut ?? v.ranOut} reserve is left, so nothing of this corpus version can be published (SPEC §8)`);
    if (next) throw new Error(`${next.name} was not tried: a row is not settled`);
    return { record: v, rows, replaced };
  } catch (e) { throw new Error(`${file}: ${(e as Error).message}`); }
}
