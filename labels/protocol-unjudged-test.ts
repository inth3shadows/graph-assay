#!/usr/bin/env node
// Checks for the protocol of the unjudged-edge question and its gate (labels/protocol-unjudged.ts, #258): one changed character
// in what the protocol pins fails it, and labels/run.ts asks nothing the protocol does not allow. Asks nobody: a stand-in
// `claude` on PATH answers, and only where bubblewrap works.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-assay-protocol-unjudged-')));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
// read by lib/config.ts when it is loaded, so before the imports below
process.env.ORACLE_WORK = path.join(tmp, 'run', 'work'); process.env.ORACLE_CACHE = path.join(tmp, 'cache', 'oracle');
const { copySeed } = await import('../lib/fixture-install.ts');
const { LABELLERS, labelRow, sandboxWorks } = await import('./labellers.ts');
const { DIR, QA, load } = await import('./qualify-unjudged.ts');
const { question } = await import('./questions.ts');
const { recompute } = await import('./score-unjudged.ts');
const { PROTOCOL, asShown, cast, describe, gate, isTry } = await import('./protocol-unjudged.ts');

let n = 0;
const test = async (name: string, f: () => void | Promise<void>) => { await f(); n++; console.log(`ok    ${name}`); };
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const lines = (rows: object[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
const read = (file: string): any[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const run = (script: string, args: string[], env = process.env) => new Promise<{ status: number | null; out: string }>((resolve) => {
  const p = spawn(process.execPath, [script, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }); let out = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; }); p.on('close', (status) => resolve({ status, out }));
});
const set = load(); const SELF = sha(fs.readFileSync(PROTOCOL));

await test('the protocol file holds, and the published protocol is what it was', async () => {
  const [mine, first] = await Promise.all(['protocol-unjudged.ts', 'protocol.ts'].map((f) => run(path.join(QA, 'labels', f), [])));
  assert.equal(mine.status, 0, mine.out); assert.match(mine.out, new RegExp(`^unjudged-edge labelling protocol sha256 ${SELF}$`, 'm'));
  assert.equal(first.status, 0, first.out); assert.match(first.out, /2af1a0bd6244951b6b9be1993ea316b39ffb05d59694969884a79661f17a6434/);
});

// ---- one changed character

/** The checker's word on a copy of what the protocol is made of, with one text in one file replaced. */
let copies = 0;
async function changed(file: string, from: string, to: string) {
  const root = path.join(tmp, `copy${++copies}`); fs.mkdirSync(path.join(root, 'labels'), { recursive: true });
  for (const f of ['lib', 'oracle', 'node_modules', 'package.json', 'pins.env']) fs.symlinkSync(path.join(QA, f), path.join(root, f));
  for (const f of fs.readdirSync(path.join(QA, 'labels'))) if (/\.(ts|json)$/.test(f)) fs.copyFileSync(path.join(QA, 'labels', f), path.join(root, 'labels', f));
  copySeed(DIR, path.join(root, 'labels', 'unjudged'));
  const at = path.join(root, file); const text = fs.readFileSync(at, 'utf8'); assert.ok(text.includes(from), `${file} holds no "${from}"`);
  fs.writeFileSync(at, text.replace(from, () => to));
  const r = await run(path.join(root, 'labels', 'protocol-unjudged.ts'), []); fs.rmSync(root, { recursive: true }); return r;
}
const each = async <T>(all: T[], f: (x: T) => Promise<void>) => { let k = 0; await Promise.all([0, 1, 2, 3].map(async () => { while (k < all.length) await f(all[k++]); })); };

await test('one changed character fails it: a case, an answer, an item, an exception, the bar, the scorer, who is asked', async () => {
  const c = set.items[0]; const src = `labels/unjudged/cases/${c.id}/${c.site.file}`; const start = fs.readFileSync(path.join(QA, src), 'utf8').slice(0, 12);
  const same = await changed('labels/score-unjudged.ts', 'wrong: 3', 'wrong: 3'); assert.equal(same.status, 0, same.out);
  await each<[string, string, string, RegExp]>([
    [src, start, `${start} `, /its files hash to/],
    ['labels/unjudged/key.jsonl', '"half":"none"', '"half": "none"', /cases\.key is /],
    ['labels/unjudged/items.jsonl', '"lang":"python"', '"lang": "python"', /cases\.items is /],
    ['labels/unjudged/exceptions.json', 'once', 'Once', /cases\.exceptions is /],
    ['labels/score-unjudged.ts', 'unusable: 6', 'unusable: 7', /bar\.perHalfOf60\.unusable is 7 now, and the protocol pins 6/],
    ['labels/score-unjudged.ts', 'TRIES = 3', 'TRIES = 4', /bar\.triesPerQuestion is 4 now/],
    ['labels/score-unjudged.ts', 'Asks nobody.', 'Asks nobody', /scorer\.labels\/score-unjudged\.ts is /],
    ['labels/labellers.ts', "codexLabeller('gpt-6-astra')", "codexLabeller('gpt-6-astrb')", /labellers\.astra\.model is /],
    ['labels/protocol-unjudged.ts', "['kimi-k3', 'glm-5.3']", "['glm-5.3', 'kimi-k3']", /asking\.spares is /],
    ['labels/protocol-unjudged.json', '"questions": 270', '"questions": "270"', /the draw is not pinned/],
  ], async ([file, from, to, why]) => { const r = await changed(file, from, to); assert.equal(r.status, 1, `${file}: ${from}\n${r.out}`); assert.match(r.out, new RegExp(`^PROBLEM .*${why.source}`, 'm')); });
});

await test('one changed character fails it: every sentence of the question', async () => {
  const code = fs.readFileSync(path.join(QA, 'labels', 'questions.ts'), 'utf8'); const seen = new Set<string>();
  /** The longest run of a sentence's words that the code holds as it reads: a name or a condition can stand between two. */
  const inCode = (sentence: string) => {
    let best = ''; const words = sentence.split(' ');
    for (let i = 0; i < words.length; i++) for (let k = words.length; k > i; k--) { const s = words.slice(i, k).join(' '); if (s.length <= best.length) break; for (const t of [s, s.replaceAll('`', '\\`')]) if (code.includes(t)) best = t; }
    return best;
  };
  for (const form of ['named', 'constructor', 'unnamed', 'implicit', 'off-line']) for (const lang of ['python', 'go']) for (const name of ['NAME', '__init__']) {
    const { prompt } = question({ id: 'x', lang, form, site: { file: 'site.ext', line: 1, name }, candidates: [{ file: 'c.ext', line: 1, kind: 'class' }] }, '/nonexistent');
    for (const s of prompt.split(/\n|(?<=\.) /)) if (s.trim() && !s.startsWith('A) ')) seen.add(inCode(s.trim()));
  }
  assert.ok(seen.size === 24 && [...seen].every((s) => s.length > 9), JSON.stringify([...seen]));
  seen.add(', unless the only definition it can hold is listed above'); // the second half of Y, a text of its own
  await each([...seen], async (s) => { const r = await changed('labels/questions.ts', s, `${s.slice(0, 5)}~${s.slice(5)}`); assert.equal(r.status, 1, s); assert.match(r.out, /^PROBLEM question\.sha256 is /m, s); });
});

// ---- who is asked

await test('who is asked: a spare takes the seat of one that failed, in order, and nobody goes on without three', () => {
  const P = 'PASS' as const; const F = 'FAIL' as const; const [a, b, c, d, e] = ['opus', 'sol', 'astra', 'kimi-k3', 'glm-5.3'];
  assert.deepEqual(cast({}), { ask: [a, b, c], seats: null, none: null });
  assert.deepEqual(cast({ [a]: P, [b]: P, [c]: P }), { ask: [], seats: [a, b, c], none: null });
  assert.deepEqual(cast({ [a]: P, [b]: F, [c]: P }).ask, [d]); assert.deepEqual(cast({ [a]: P, [b]: F, [c]: P, [d]: P }).seats, [a, d, c]);
  assert.deepEqual(cast({ [a]: P, [b]: F, [c]: P, [d]: F }).ask, [e]); assert.deepEqual(cast({ [a]: P, [b]: F, [c]: P, [d]: F, [e]: P }).seats, [a, e, c]);
  assert.deepEqual(cast({ [a]: F, [b]: F, [c]: P, [d]: P, [e]: P }).seats, [d, e, c]);
  assert.deepEqual(cast({ [a]: P, [b]: F, [c]: F, [d]: F }), { ask: [], seats: null, none: 'too few labellers passed: sol, astra, kimi-k3 failed' });
  // the first two are of different families whoever failed
  const family = JSON.parse(fs.readFileSync(PROTOCOL, 'utf8')).labellers;
  for (let k = 0; k < 32; k++) { const { seats } = cast(Object.fromEntries([a, b, c, d, e].map((x, i) => [x, k & (1 << i) ? F : P]))); if (seats) assert.notEqual(family[seats[0]].family, family[seats[1]].family); }
});

await test('a try: a reply of any kind or the full time; a labeller that could not be asked used none up', () => {
  assert.deepEqual([isTry({ ok: true, error: null }, 5), isTry({ ok: false, error: null }, 5), isTry({ ok: false, error: '' }, 900_000), isTry({ ok: false, error: 'usage limit' }, 5), isTry({ ok: false, error: '' }, 898_000)], [true, true, true, false, false]);
});

// ---- the gate, with a made-up pilot, protocol file and results

const casesFile = path.join(DIR, 'items.jsonl');
const repo = path.join(process.env.ORACLE_WORK, 'w-app', 'repo'); put(path.join(repo, 'm.py'), 'def f():\n    pass\n\n\nf()\nf()\nf()\n');
const drawn = [5, 6, 7].map((line, k) => ({ id: `u:${k}`, lang: 'python', repo: 'w-app/repo', site: { file: 'm.py', line, name: 'f' }, form: 'named', candidates: [{ file: 'm.py', line: 1, kind: 'function' }], meta: { target: 'app', edges: [{ subject: 't', target: 'm.py:1', reason: 'no-scip-ref', ...(k === 2 ? { unread: 'typescript' } : {}) }] } }));
const pilotItems = put(path.join(tmp, 'draw', 'items.jsonl'), lines(drawn)); const itemsSha256 = sha(fs.readFileSync(pilotItems));
const frame = { schema: 'graph-assay/unjudged-frame@1', method: 'labels/UNJUDGED.md', run: 'dev', seed: '258', n: 100, min: 10, itemsSha256, subjects: { t: { app: { language: 'python', unaligned: 3, sampled: 3 } } } };
const protocol = put(path.join(tmp, 'protocol.json'), `${JSON.stringify(describe({ items: itemsSha256, frame: sha(JSON.stringify(frame)), questions: 3, ...asShown(drawn, process.env.ORACLE_WORK) }), null, 1)}\n`);
const P = sha(fs.readFileSync(protocol));
const row = (item: any, who: string, answer: string | null, of = P) => {
  const { letters } = question(item, ''); const choice = Object.keys(letters).find((l) => letters[l] === answer);
  return { ...labelRow(item, who, { ok: true, text: 'x', served_by: [LABELLERS[who].deployment] }, answer === null ? null : { choice, answer }, 1), protocol: of };
};
/** A results file in which each labeller named passed, or failed by leaving every question without an answer. */
let made = 0;
const results = (who: Record<string, 'PASS' | 'FAIL'>, of = P) => {
  const dir = path.join(tmp, `results${++made}`); const draft: any = { protocol: of, qualification: {} };
  for (const [w, v] of Object.entries(who)) { put(path.join(dir, `${w}.jsonl`), lines(set.key.map((k) => row(set.items.find((i) => i.id === k.id), w, v === 'PASS' ? k.truth : 'cannot-tell', of)))); draft.qualification[w] = { file: `${w}.jsonl` }; }
  const r = recompute(draft, dir, { draft: true }); assert.deepEqual(r.problems, []); assert.deepEqual(Object.fromEntries(Object.entries(r.results.qualification).map(([w, q]) => [w, q.verdict])), who);
  return put(path.join(dir, 'results.json'), JSON.stringify(r.results));
};
const all3 = results({ opus: 'PASS', sol: 'PASS', astra: 'PASS' }); const nobody = path.join(tmp, 'none.json');
let outs = 0;
const fresh = () => path.join(tmp, `out${++outs}`);
const ask = (o: Partial<Parameters<typeof gate>[0]>) => gate({ itemsFile: casesFile, outDir: fresh(), labellers: ['opus'], tiebreak: null, isolation: 'bwrap', protocol, results: nobody, canRead: () => false, ...o });
const no = (o: Partial<Parameters<typeof gate>[0]>, why: RegExp) => assert.throws(() => ask(o), why);

await test('the gate: only the two item files the protocol lists, only in bubblewrap, only under a protocol that holds', () => {
  assert.equal(ask({}).items.length, 123); assert.equal(ask({ labellers: ['opus', 'sol', 'astra'] }).sha256, P);
  const outDir = fresh();
  for (const text of [lines(set.items.slice(1)), `${fs.readFileSync(casesFile, 'utf8')}\n`, lines([{ ...set.items[0], form: null }])]) no({ outDir, itemsFile: put(path.join(tmp, 'other.jsonl'), text) }, /asks? the unjudged-edge question, and this is neither of the two item files/);
  no({ outDir, isolation: 'host' }, /only where bubblewrap works/); assert.ok(!fs.existsSync(outDir));
  const other = put(path.join(tmp, 'other.json'), fs.readFileSync(protocol, 'utf8').replace('"unusable": 6', '"unusable": 5')); no({ protocol: other }, /does not hold:\n  bar\.perHalfOf60\.unusable is 6 now, and the protocol pins 5/);
});

await test('the gate: the cases are asked of the seats, then of a spare that is needed, and never again after the verdict', () => {
  no({ labellers: ['opus', 'kimi-k3'] }, /^Error: kimi-k3: not needed while opus, sol, astra still have to answer the cases$/);
  no({ labellers: ['sol'], results: all3 }, /sol: the qualification is over/); no({ tiebreak: ['opus', 'sol'] }, /have no tie-breaker/);
  const solOut = results({ opus: 'PASS', sol: 'FAIL' }); assert.equal(ask({ labellers: ['kimi-k3', 'astra'], results: solOut }).items.length, 123); no({ labellers: ['glm-5.3'], results: solOut }, /not needed while kimi-k3, astra still have/); no({ labellers: ['sol'], results: solOut }, /the qualification is over/);
  no({ labellers: ['glm-5.3'], results: results({ opus: 'FAIL', sol: 'FAIL', astra: 'FAIL' }) }, /too few labellers passed: opus, sol, astra failed/);
  no({ results: results({ opus: 'PASS' }, 'a'.repeat(64)) }, /the results are of the protocol a{64}, and this one is/);
  const bad = path.join(path.dirname(all3), 'bad.json'); fs.writeFileSync(bad, fs.readFileSync(all3, 'utf8').replace('"PASS"', '"FAIL"')); no({ results: bad }, /^Error: the results: /);
});

await test('the gate: the pilot only of the labellers that passed, the third last and only where the first two differ', () => {
  const pilot = { itemsFile: pilotItems, results: all3 };
  no({ itemsFile: pilotItems }, /only of labellers that passed the qualification: opus, sol, astra have no verdict yet/); no({ ...pilot, results: results({ opus: 'PASS', sol: 'PASS', astra: 'FAIL' }) }, /kimi-k3 has no verdict yet/);
  assert.equal(ask({ ...pilot, labellers: ['opus', 'sol'] }).items.length, 3); assert.equal(ask({ ...pilot, labellers: ['sol'] }).items.length, 3);
  const order = /the pilot is labelled by opus and sol, and then by astra with --tiebreak opus,sol/;
  for (const o of [{ labellers: ['astra'] }, { labellers: ['opus', 'astra'] }, { labellers: ['opus'], tiebreak: ['opus', 'sol'] }, { labellers: ['astra'], tiebreak: ['opus', 'astra'] }, { labellers: ['astra', 'kimi-k3'], tiebreak: ['opus', 'sol'] }]) no({ ...pilot, ...o }, order);
  const outDir = fresh(); const third = { ...pilot, outDir, labellers: ['astra'], tiebreak: ['sol', 'opus'] }; const write = (who: string, a: (string | null)[]) => put(path.join(outDir, `${who}.jsonl`), lines(a.flatMap((x, k) => (x === null ? [0, 0, 0] : [0]).map(() => row(drawn[k], who, x)))));
  no(third, /the tie-breaker is asked last: sol or opus still has 3 questions to answer/);
  write('opus', ['m.py:1', 'm.py:1', 'm.py:1']); write('sol', ['m.py:1', 'external']); no(third, /still has 1 question to answer/);
  write('sol', ['m.py:1', 'external', 'external']); assert.deepEqual(ask(third).items.map((i) => i.id), ['u:1']); // u:2 differs too, and no edge of it is read
  write('sol', ['m.py:1', null, null]); assert.deepEqual(ask(third).items.map((i) => i.id), ['u:1']); // no valid answer in three tries
});

await test('the gate: not where a labeller could read an answer, nor over other repositories, nor into another protocol\'s answers', () => {
  const asked: string[] = []; no({ canRead: (f) => { asked.push(f); return false; }, itemsFile: pilotItems }, /no verdict yet/); assert.deepEqual(asked, []);
  const outDir = fresh(); ask({ canRead: (f) => { asked.push(f); return false; }, itemsFile: pilotItems, results: all3, outDir }); assert.deepEqual(asked.map((f) => path.basename(f)), ['key.jsonl', 'exceptions.json', '.hidden', 'items.jsonl', 'results.json']); assert.deepEqual(fs.readdirSync(outDir), []);
  no({ canRead: (f) => f.endsWith('key.jsonl') }, /the labellers' sandbox can read key\.jsonl/); no({ outDir, canRead: (f) => f.endsWith('.hidden') }, /can read the answers/); assert.deepEqual(fs.readdirSync(outDir), []);
  const other = (text: string, why: RegExp) => { put(path.join(outDir, 'opus.jsonl'), text); no({ outDir }, why); };
  other(lines([row(set.items[0], 'opus', 'external', 'b'.repeat(64))]), /cannot be added to:\n.*was asked under the protocol b{64}/); other(lines([row(set.items[0], 'sol', 'external')]), /is sol's/); other('{"id":', /opus\.jsonl cannot be added to: .*JSON/);
  put(path.join(outDir, 'opus.jsonl'), lines([row(set.items[0], 'opus', null), row(set.items[1], 'opus', 'external')])); assert.equal(ask({ outDir }).items.length, 123);
  const p = JSON.parse(fs.readFileSync(protocol, 'utf8')); p.pilot.repos['w-app/repo'] = 'c'.repeat(64); const moved = put(path.join(tmp, 'moved.json'), JSON.stringify(p));
  no({ itemsFile: pilotItems, protocol: moved, results: results({ opus: 'PASS', sol: 'PASS', astra: 'PASS' }, sha(fs.readFileSync(moved))) }, /are not the ones the pilot was drawn from.*pilot\.repos\.w-app\/repo is /s);
});

// ---- labels/run.ts and labels/export.ts

let ran = 'the run did not: bubblewrap does not work here';
if (sandboxWorks() === 'bwrap') await test('a run: rows under the protocol, three tries at most, a failed start is none, and no answer in reach', async () => {
  const bin = path.join(tmp, 'bin'); put(path.join(bin, 'package.json'), '{}'); const out = fresh(); const opus = path.join(out, 'opus.jsonl'); const secrets = [path.join(DIR, 'key.jsonl'), opus, PROTOCOL];
  /** A `claude` that passes the probe and does `code` with a question; it says so when it can read an answer. */
  const claude = (code: string) => {
    put(path.join(bin, 'claude'), `#!/usr/bin/env node
const a = process.argv.slice(2), fs = require('fs');
if (a.includes('stream-json')) console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read', 'Grep', 'Glob'], mcp_servers: [] }));
else if (a.at(-1).startsWith('List the exact')) console.log('Read, Grep, Glob');
else if (${JSON.stringify(secrets)}.some((f) => fs.existsSync(f))) console.log('{"choice":"W"}');
else { ${code} }
`); fs.chmodSync(path.join(bin, 'claude'), 0o755);
  };
  const go = (...args: string[]) => run(path.join(QA, 'labels', 'run.ts'), [casesFile, out, '--labellers', 'opus', '--jobs', '1', ...args], { ...process.env, PATH: `${bin}:${process.env.PATH}`, GRAPH_ASSAY_LABEL_ISOLATION: 'bwrap' });
  claude('console.log(\'{"choice":"A"}\')'); let r = await go('--limit', '3');
  assert.equal(r.status, 1, r.out); assert.match(r.out, /opus: 120 questions still open/); assert.deepEqual(read(opus).map((x) => [x.id, x.ok, x.choice, x.protocol, typeof x.at]), set.items.slice(0, 3).map((i) => [i.id, true, 'A', SELF, 'string']));
  claude('console.log("no idea")'); r = await go('--limit', '1'); assert.deepEqual(read(opus).slice(3).map((x) => [x.id, x.ok, x.protocol]), Array(3).fill([set.items[3].id, false, SELF]), r.out);
  // a reply that is none five times in a row stops the labeller: 3 tries of one question and 2 of the next
  r = await go(); assert.equal(read(opus).length, 11); assert.match(r.out, /stopped, no valid answer 5 times in a row/);
  claude('console.error("usage limit"); process.exit(1)'); r = await go(); assert.equal(r.status, 1); assert.equal(read(opus).length, 11); assert.match(r.out, /could not be asked, which is no try: usage limit/); assert.equal(read(path.join(out, 'failed-opus.log')).length, 5);
  const host = await run(path.join(QA, 'labels', 'run.ts'), [casesFile, out, '--labellers', 'opus', '--unsafe-host'], { ...process.env, PATH: `${bin}:${process.env.PATH}`, GRAPH_ASSAY_LABEL_ISOLATION: 'none', GRAPH_ASSAY_LABEL_SANDBOX: '1' });
  assert.equal(host.status, 2); assert.match(host.out, /only where bubblewrap works/); assert.equal(read(opus).length, 11);
  ran = 'the run did';
});

await test('the export keeps every try and the questions as drawn', async () => {
  const from = path.join(tmp, 'answers'); const dest = path.join(tmp, 'export'); put(path.join(tmp, 'draw', 'frame.json'), JSON.stringify(frame));
  put(path.join(from, 'opus.jsonl'), lines([row(drawn[0], 'opus', null), row(drawn[0], 'opus', 'm.py:1'), row(drawn[0], 'opus', 'external')])); put(path.join(from, 'kimi-k3.jsonl'), lines([row(drawn[0], 'kimi-k3', null)]));
  const r = await run(path.join(QA, 'labels', 'export.ts'), [pilotItems, from, dest, '--labellers', 'opus,sol,kimi-k3']); assert.equal(r.status, 0, r.out);
  assert.deepEqual(fs.readdirSync(dest).sort(), ['frame.json', 'items.jsonl', 'kimi-k3.jsonl', 'opus.jsonl']);
  for (const [f, was] of [['items.jsonl', pilotItems], ['frame.json', path.join(tmp, 'draw', 'frame.json')], ['opus.jsonl', path.join(from, 'opus.jsonl')], ['kimi-k3.jsonl', path.join(from, 'kimi-k3.jsonl')]]) assert.deepEqual(fs.readFileSync(path.join(dest, f)), fs.readFileSync(was));
});

console.log(`${n} unjudged-protocol checks passed (${ran})`);
