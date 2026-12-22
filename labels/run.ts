#!/usr/bin/env node
// Ask labellers about every item; resumable (an item already answered is skipped).
// Usage: GRAPH_ASSAY_LABEL_SANDBOX=1 node labels/run.ts <items.jsonl> <out dir> [--labellers opus,sol] [--jobs 4] [--limit N] [--tiebreak a,b] [--unsafe-host]
// --tiebreak a,b: ask only items where labellers a and b both answered and disagree (overload stubs
// read as their implementation), so a third labeller decides a 2-of-3 consensus without labelling all.
// Every labeller is probed first and refused if it could reach anything beyond its read-only
// repo tools. Output: <out dir>/<labeller>.jsonl, one {id, labeller, ok, choice, answer,
// evidence, confidence, served_by, error, ms} per item, plus <out dir>/probe-<labeller>.json.
// Items with a `form` (the unjudged-edge question, #258) are asked only as labels/protocol-unjudged.json allows (its gate). For them a
// row also carries `protocol` and `at`, a question without a valid answer is asked up to 3 times, and a labeller that could not be
// asked used up no try: that goes to <out dir>/failed-<labeller>.log. 5 times in a row without a valid answer stop the labeller until
// the next run, so that an outage which reads as a reply does not use up every question's tries.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LABELLERS, isolation, labelRow, probe, sandboxWorks, toolList } from './labellers.ts';
import { parseAnswer, question, repoCopy, repoOf, unstub } from './questions.ts';

/** After how many times in a row without a valid answer a labeller is given up for this run (unjudged-edge questions). */
const MAX_FAILURES = 5;
const args = process.argv.slice(2);
// Labellers read untrusted repository text with file-reading tools; a prompt injection there could
// steer them to read other local files. Where bubblewrap works each labeller runs in a sandbox where $HOME, /tmp and
// /run hold only its repository copy, its CLI and its own credentials (the rest of the host stays readable, #9). Elsewhere run them only where that cannot reach
// anything (a container or VM: GRAPH_ASSAY_LABEL_SANDBOX=1), or say explicitly that you accept the risk. SECURITY.md.
const unsafeAt = args.indexOf('--unsafe-host'); if (unsafeAt >= 0) args.splice(unsafeAt, 1);
try { isolation.mode = sandboxWorks(); } catch (e) { console.error(`labels/run.ts: ${(e as Error).message}`); process.exit(2); }
if (isolation.mode === 'host' && process.env.GRAPH_ASSAY_LABEL_SANDBOX !== '1' && unsafeAt < 0) {
  const why = process.env.GRAPH_ASSAY_LABEL_ISOLATION === 'none' ? 'GRAPH_ASSAY_LABEL_ISOLATION=none turns the labeller sandbox off' : 'bubblewrap does not work here';
  console.error(`labels/run.ts: refusing to run labellers on this host: ${why}. Run inside a container or VM with GRAPH_ASSAY_LABEL_SANDBOX=1, or pass --unsafe-host to accept the risk (see SECURITY.md).`);
  process.exit(2);
}
console.error(`labeller isolation: ${isolation.mode === 'bwrap' ? 'bwrap ($HOME, /tmp and /run hold only the repository copy, the CLI and its credentials; the rest of the host stays readable; network kept, localhost included)' : 'none (the caller\'s container, or --unsafe-host)'}`);
// a stopped run still clears up: a Codex login it rotated goes back, and no copy of one is left (labellers.ts)
for (const [sig, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGQUIT', 131], ['SIGTERM', 143]] as const) process.on(sig, () => process.exit(code));
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : d; };
const labellers = opt('--labellers', 'opus,sol').split(',');
const jobs = Number(opt('--jobs', '4'));
if (!Number.isInteger(jobs) || jobs < 1) { console.error('--jobs must be a positive integer'); process.exit(2); }
const wanted = opt('--limit', '0'); const limit = Number(wanted);
if (!/^\d+$/.test(wanted ?? '')) { console.error('--limit must be a whole number, 0 for none'); process.exit(2); }
const tiebreak = opt('--tiebreak', null)?.split(',');
const [itemsFile, outDir] = args;
if (!itemsFile || !outDir || labellers.some((l) => !LABELLERS[l])) {
  console.error(`usage: run.ts <items.jsonl> <out dir> [--labellers ${Object.keys(LABELLERS).join(',')}] [--jobs N] [--limit N] [--unsafe-host]`);
  process.exit(2);
}
let items = fs.readFileSync(itemsFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse as (s: string) => any);
// An item with a `form` asks the unjudged-edge question (labels/UNJUDGED.md §4), which labels/protocol.json does not pin: it is
// asked only through the gate of the protocol that does. All of the file is checked, whatever --limit says.
let asking: { sha256: string; items: any[]; root: string; unable: Record<string, string> } | null = null;
/** The questions out at a labeller now: a run that is stopped logs them, since they were asked and gave no row. */
const out = new Map<string, { file: string; id: string; at: string }>();
if (items.some((i) => i.form !== undefined)) {
  const { gate, lock } = await import('./protocol-unjudged.ts');
  process.on('exit', () => { for (const { file, id, at } of out.values()) fs.appendFileSync(file, `${JSON.stringify({ id, at, ms: Date.now() - Date.parse(at), error: 'the run was stopped' })}\n`); });
  try {
    asking = gate({ itemsFile, outDir, labellers, tiebreak: tiebreak ?? null, isolation: isolation.mode });
    for (const n of new Set<string>(labellers)) if (!asking.unable[n]) process.on('exit', lock(path.join(outDir, `${n}.lock`)));
  } catch (e) { console.error(`labels/run.ts: ${(e as Error).message}`); process.exit(2); }
  items = asking.items;
}
fs.mkdirSync(outDir, { recursive: true });
if (limit && !asking) items = items.slice(0, limit);
if (tiebreak && !asking) {
  const ans = (l) => new Map(fs.readFileSync(path.join(outDir, `${l}.jsonl`), 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x)).filter((r) => r.ok).map((r) => [r.id, r.answer]));
  const [a, b] = tiebreak.map(ans);
  items = items.filter((i) => a.has(i.id) && b.has(i.id) && unstub(i, a.get(i.id)) !== unstub(i, b.get(i.id)));
  console.error(`tiebreak ${tiebreak.join(' vs ')}: ${items.length} items disagree`);
}

for (const name of labellers) {
  if (asking?.unable[name]) { console.error(`${name}: cannot start (${asking.unable[name]}); not labelling`); process.exitCode = 1; continue; }
  // the model's own answer (the protocol's probe), then the CLI's structured tool list (#9): both must pass
  // a labeller that cannot start fails alone; the run goes on to the next
  const p = await probe(name).catch((e) => ({ ok: false, tools: [] as string[], offending: [] as string[], error: (e as Error).message }));
  const s = p.ok && LABELLERS[name].tools ? await toolList(name) : null; // codex: no structured list (#9)
  fs.writeFileSync(path.join(outDir, `probe-${name}.json`), JSON.stringify({ ...p, isolation: isolation.mode, structured: s }, null, 1));
  if (!p.ok) { console.error(`${name}: probe FAILED (${p.error ?? `offending tools: ${p.offending.join(', ')}`}); not labelling`); process.exitCode = 1; continue; }
  if (s && !s.ok) { console.error(`${name}: structured tool list FAILED (${s.error ?? `offending tools: ${s.offending.join(', ')}`}); not labelling`); process.exitCode = 1; continue; }
  const file = path.join(outDir, `${name}.jsonl`);
  const rows = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  if (asking) { if (!(await askUnjudged(name, file, rows))) process.exitCode = 1; continue; }
  const done = new Set(rows.filter((r) => r.ok).map((r) => r.id));
  const todo = items.filter((i) => !done.has(i.id));
  console.error(`${name}: probe ok (${p.tools.length} tools; ${s ? `the CLI reports ${s.tools.join(', ')}` : 'no structured tool list for this CLI'}); ${todo.length} to ask, ${done.size} done`);
  let next = 0; let n = 0;
  const worker = async () => {
    while (next < todo.length) {
      const item = todo[next++];
      const src = repoOf(item); const repo = repoCopy(src);
      const { prompt, letters } = question(item, repo);
      const t0 = Date.now();
      // a file that only a link out of the repository reaches, or that is hidden, is not in the copy: no fair question
      const gone = [item.site, ...item.candidates].find((c) => fs.existsSync(path.join(src, c.file)) && !fs.existsSync(path.join(repo, c.file)));
      const r = gone ? { ok: false, text: '', error: `${gone.file} is not in the labellers' copy of the repository`, served_by: [] } : await LABELLERS[name].ask(repo, prompt).catch((e) => ({ ok: false, text: '', error: (e as Error).message, served_by: [] }));
      const a = r.ok ? parseAnswer(r.text, letters) : null;
      const row = labelRow(item, name, r, a, Date.now() - t0);
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
      n++;
      console.error(`${name} ${n}/${todo.length} ${row.ok ? row.choice : 'ERR'} ${item.id} ${(row.ms / 1000).toFixed(0)}s${row.error ? ` ${row.error.slice(0, 80)}` : ''}`);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
}

/** Ask one labeller the unjudged-edge questions it has not answered, by the rules labels/score-unjudged.ts holds the rows to.
 * Says whether each now has a valid answer or three tries. */
async function askUnjudged(name: string, file: string, rows: any[]): Promise<boolean> {
  const failedLog = path.join(outDir, `failed-${name}.log`); const { TRIES, isValid } = await import('./score-unjudged.ts'); const { isTry, withoutPaths } = await import('./protocol-unjudged.ts');
  const { deployment } = LABELLERS[name]; const mine = (id: string) => rows.filter((r) => r.id === id);
  const closed = (id: string) => { const r = mine(id); return r.length >= TRIES || r.some((x) => isValid(x, deployment)); };
  const left = items.filter((i) => !closed(i.id)); const todo = limit ? left.slice(0, limit) : left; let next = 0; let failures = 0;
  console.error(`${name}: probe ok; ${todo.length} of ${items.length} questions to ask, under protocol ${asking!.sha256.slice(0, 16)}`);
  const worker = async () => {
    while (next < todo.length && failures < MAX_FAILURES) {
      const item = todo[next++]; const repo = repoCopy(path.resolve(asking!.root, item.repo)); const { prompt, letters } = question(item, repo);
      while (!closed(item.id) && failures < MAX_FAILURES) {
        const t0 = Date.now(); const at = new Date(t0).toISOString(); out.set(`${name} ${item.id}`, { file: failedLog, id: item.id, at });
        const r = await LABELLERS[name].ask(repo, prompt).catch((e) => ({ ok: false, text: '', error: (e as Error).message, served_by: [] })); const ms = Date.now() - t0; out.delete(`${name} ${item.id}`);
        if (!isTry(r, ms)) {
          failures++; fs.appendFileSync(failedLog, `${JSON.stringify({ id: item.id, at, ms, error: r.error })}\n`);
          console.error(`${name}: ${item.id} could not be asked, which is no try: ${String(r.error).slice(0, 120)}`); break;
        }
        // read as it came, and written without this machine's paths: every row is published
        const tidy = (x: any) => (x == null ? x : withoutPaths(typeof x === 'string' ? x : JSON.stringify(x), repo)); const a = r.ok ? parseAnswer(r.text, letters) : null;
        const row = { ...labelRow(item, name, { ...r, text: tidy(r.text), error: tidy(r.error) }, a && { ...a, evidence: tidy(a.evidence), confidence: tidy(a.confidence) }, ms), protocol: asking!.sha256, at };
        failures = isValid(row, deployment) ? 0 : failures + 1; rows.push(row); fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
        console.error(`${name} ${row.ok ? row.choice : 'ERR'} ${item.id} ${(ms / 1000).toFixed(0)}s, try ${mine(item.id).length} of ${TRIES}`);
      }
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  const open = items.filter((i) => !closed(i.id)).length;
  if (failures >= MAX_FAILURES) console.error(`${name}: stopped, no valid answer ${failures} times in a row`);
  console.error(open ? `${name}: ${open} questions still open; run this again` : `${name}: every question is asked to the end`);
  return !open;
}
