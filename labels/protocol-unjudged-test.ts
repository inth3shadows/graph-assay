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
process.env.ORACLE_WORK = path.join(tmp, 'run', 'work'); process.env.ORACLE_CACHE = path.join(tmp, 'cache', 'oracle'); process.env.CGQA_HARNESS = path.join(tmp, 'harness');
const { copySeed } = await import('../lib/fixture-install.ts');
const { LABELLERS, labelRow, probe, sandboxWorks } = await import('./labellers.ts');
const { DIR, QA, load } = await import('./qualify-unjudged.ts');
const { question } = await import('./questions.ts');
const { recompute } = await import('./score-unjudged.ts');
const { PROTOCOL, asShown, cast, describe, gate, isTry, lock, pilotOf, publicReply, withoutPaths } = await import('./protocol-unjudged.ts');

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

/** A copy of what the protocol is made of; and the checker's word on one with one text in one file replaced. */
let copies = 0;
function tree(): string {
  const root = path.join(tmp, `copy${++copies}`); fs.mkdirSync(path.join(root, 'labels'), { recursive: true });
  for (const f of ['lib', 'oracle', 'node_modules', 'package.json', 'pins.env']) fs.symlinkSync(path.join(QA, f), path.join(root, f));
  for (const f of fs.readdirSync(path.join(QA, 'labels'))) if (/\.(ts|json)$/.test(f)) fs.copyFileSync(path.join(QA, 'labels', f), path.join(root, 'labels', f));
  fs.copyFileSync(path.join(QA, 'labels', 'harness_label.py'), path.join(root, 'labels', 'harness_label.py'));
  copySeed(DIR, path.join(root, 'labels', 'unjudged')); fs.rmSync(path.join(root, 'labels', 'unjudged', 'results.json'), { force: true }); // these tests are about a protocol nobody has answered under
  return root;
}
async function changed(file: string, from: string, to: string) {
  const root = tree();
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
    ['labels/unjudged/key.jsonl', '"half":"none"', '"half": "none"', /cases\.answers is /],
    ['labels/unjudged/items.jsonl', '"lang":"python"', '"lang": "python"', /cases\.items is /],
    ['labels/unjudged/exceptions.json', 'once', 'Once', /cases\.exceptions is /],
    ['labels/score-unjudged.ts', 'unusable: 6', 'unusable: 7', /bar\.perHalfOf60\.unusable is 7 now, and the protocol pins 6/],
    ['labels/score-unjudged.ts', 'TRIES = 3', 'TRIES = 4', /bar\.triesPerQuestion is 4 now/],
    ['labels/score-unjudged.ts', 'Asks nobody.', 'Asks nobody', /scorer\.labels\/score-unjudged\.ts is /],
    ['labels/labellers.ts', "codexLabeller('gpt-6-astra')", "codexLabeller('gpt-6-astrb')", /labellers\.astra\.model is /],
    ['labels/protocol-unjudged.ts', "['kimi-k3', 'glm-5.3']", "['glm-5.3', 'kimi-k3']", /asking\.spares is /],
    ['labels/harness_label.py', 'never guess when', 'Never guess when', /asking\.code\.labels\/harness_label\.py is /],
    ['labels/questions.ts', "String(j.choice ?? '').trim().toUpperCase()", "String(j.choice ?? '').trim()", /asking\.reading is /],
    ['labels/questions.ts', '/^\\{\\s*"choice"/', '/^\\{"choice"/', /asking\.reading is /],
    ['labels/protocol-unjudged.ts', 'TRY_MS = 899_000', 'TRY_MS = 60_000', /asking\.tries\.failedAfterMs is 60000 now/],
    ['labels/protocol-unjudged.ts', 'r.ok || r.error === null', 'r.ok', /asking\.tries\.emptyReply is false now/],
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

await test('a try, for the labellers behind the harness: an empty reply and one of another model are tries, a gateway that is down is none', async () => {
  const roles = (code: string) => { put(path.join(tmp, 'harness', 'harness', '__init__.py'), ''); put(path.join(tmp, 'harness', 'harness', 'roles.py'), `class RoleError(RuntimeError): pass\nclass FallbackError(RoleError): pass\ndef read_only_repo_tools(repo): return []\ndef call(*a, **k):\n    ${code}\n`); };
  const reply = async (code: string) => { roles(code); const r = await LABELLERS['kimi-k3'].ask(tmp, 'q'); return { tried: isTry(r, 5), row: labelRow(set.items[0], 'kimi-k3', r, null, 5) }; };
  const KIMI = LABELLERS['kimi-k3'].deployment;
  for (const [code, why, by] of [["raise RoleError(\"role 'scout' returned empty content from 'x'; no answer\")", /returned empty content/], [`raise FallbackError("role 'scout' asked for 'x' and was served by ['${KIMI}', '${KIMI}', 'openai/y'] across 3 turn(s), but every turn")`, /served by openai\/y/, 'openai/y'], [`raise FallbackError("role 'scout' asked for 'x' and was served by ['${KIMI}', ''] across 2 turn(s), but every turn")`, /served by an unnamed deployment: /, 'an unnamed deployment'], [`raise FallbackError("role 'scout' asked for 'x' and was served by ['${KIMI}', ' '] across 2 turn(s), but every turn")`, /served by an unnamed deployment: /, 'an unnamed deployment'], ['raise FallbackError("in other words")', /in other words/]] as const) {
    const { tried, row: r } = await reply(code); assert.equal(tried, true, code); assert.deepEqual([r.ok, r.choice, r.served_by.includes(KIMI)], [false, undefined, false]); if (by) assert.deepEqual(r.served_by, [by]); assert.match(r.error, why);
  }
  // the probe is no question: what went wrong is the reason, not a list of tools
  const p = await probe('kimi-k3'); assert.deepEqual([p.ok, p.offending], [false, []]); assert.match(p.error, /in other words/);
  const down = await reply("raise RoleError('gateway unreachable at x')"); assert.equal(down.tried, false); assert.match(down.row.error, /gateway unreachable/);
});

// in pieces, since labels/data-scan-test.ts refuses a home path in this file too
const [HOME, USERS, ROOT] = ['home', 'Users', 'root'].map((d) => `/${d}`);
await test('a row names no directory of this machine: the labellers\' copy, where the copies are, and a home directory are written as such', () => {
  const home = `${HOME}/alice`; const copies = `${home}/.cache/graph-assay/labels/repos`; const copy = `${copies}/repo-0123456789ab-01234567`; const t = (x: string, o = {}) => withoutPaths(x, copy, { home, ...o });
  const all = (cases: [string, string][], o = {}) => { for (const [x, want] of cases) assert.equal(t(x, o), want); };
  all([[`see ${copy}/m.py:3 and "${copy}"`, 'see <copy>/m.py:3 and "<copy>"'], [`in ${copies}, not ${copy}2/x`, 'in <copies>, not <copies>/repo-0123456789ab-012345672/x'], [`${home}/.codex/auth.json`, '<home>/.codex/auth.json'], [`cd ${home}.`, 'cd <home>.']]);
  // nothing beside a path is lost
  all([[`src/a.py:12|${copy}/b.py:4`, 'src/a.py:12|<copy>/b.py:4'], [`${copy}/m.py|${copy}/x.py`, '<copy>/m.py|<copy>/x.py'], [`a.py:3→${copy}/b.py:2`, 'a.py:3→<copy>/b.py:2'], ['src/home/index.js:12', 'src/home/index.js:12'], [`src${HOME}/views/index.js:12`, `src${HOME}/views/index.js:12`], [`app${ROOT}/index.js:3`, `app${ROOT}/index.js:3`], ['m.py:3', 'm.py:3'], ['', '']]);
  // somebody else's
  all([[`${HOME}/bob/x.py:1`, '<home>/x.py:1'], [`cd ${HOME}/bob`, 'cd <home>'], [`${HOME}/bob${HOME}/carol/x`, '<home>/x'], [`${USERS}/bob/x`, '<home>/x'], [['C:', 'Users', 'bob', 'x'].join('\\'), '<home>\\x'], [`${['C:', 'Users'].join('\\')}\nfoo`, '<home>\nfoo'], [`${ROOT}/x`, '<home>/x']]);
  // a repository's own directory of that name, quoted by its full path or after a bracket
  all([[`${copy}${HOME}/views/x.js:12`, `<copy>${HOME}/views/x.js:12`], [`${copy}${ROOT}/x.py:3`, `<copy>${ROOT}/x.py:3`], [`${copy}${USERS}/m.js:3`, `<copy>${USERS}/m.js:3`], [`app/(site)${HOME}/page.tsx:9`, `app/(site)${HOME}/page.tsx:9`], [`app/[id]${HOME}/p.tsx`, `app/[id]${HOME}/p.tsx`], [`\`src\`${HOME}/x.js`, `\`src\`${HOME}/x.js`], [`in \`${HOME}/bob/x\``, 'in `<home>/x`']]);
  // other ways to write one: Claude Code's directory names, letters outside ASCII, two slashes, after an escaped line break or a colour
  const dashed = (d: string) => d.replace(/[^A-Za-z0-9]/g, '-');
  all([[`/tmp/h/projects/${dashed(copy)}/a.txt`, '/tmp/h/projects/<copy>/a.txt'], [`/tmp/h/projects/${dashed(`${home}/.x/y`)}/a.txt`, '/tmp/h/projects/<home>--x-y/a.txt'], [`${dashed(home)}2`, `${dashed(home)}2`]]);
  all([[`${HOME}/Ævar/x`, '<home>/x'], [`${HOME}/josé/x`, '<home>/x'], [`src/é${HOME}/x`, `src/é${HOME}/x`], [`/${HOME}//bob/x`, '/<home>/x'], [`${copy.replaceAll('/', '//')}/m.py`, '/<copy>/m.py'], [`see\\n${HOME}/bob/x`, 'see\\n<home>/x'], [`\x1b[31m${HOME}/bob/x`, '\x1b[31m<home>/x']]);
  assert.equal(withoutPaths('/data/al/x /data/alé/x', copy, { home: '/data/al' }), '<home>/x /data/alé/x'); assert.equal(withoutPaths(`app${dashed(ROOT)}`, copy, { home: ROOT }), `app${dashed(ROOT)}`);
  // a home of one level is no part of a relative path
  assert.equal(withoutPaths(`${ROOT}/.codex app${ROOT}/x.js`, copy, { home: ROOT }), `<home>/.codex app${ROOT}/x.js`); assert.equal(withoutPaths('ls / in /a/b', copy, { home: '/' }), 'ls / in /a/b');
  // a home elsewhere, or behind a link
  assert.equal(withoutPaths('/data/alice/x /var/data/alice/y', copy, { home: '/data/alice' }), '<home>/x /var<home>/y');
  const real = path.join(tmp, 'real-home'); fs.mkdirSync(real); const link = path.join(tmp, 'link-home'); fs.symlinkSync(real, link); assert.equal(withoutPaths(`${real}/x ${link}/y`, copy, { home: link }), '<home>/x <home>/y');
  // labellers.ts cuts an error at its start
  for (const cut of [1, 5, 8, 20, copies.length + 5]) assert.equal(t(`${copy}/m.py`.slice(cut), { cut: true }), '<copy>/m.py');
  for (const cut of [1, 3, 6, 8]) assert.equal(t(`${home}/.codex/auth.json`.slice(cut), { cut: true }), '<home>/.codex/auth.json');
  for (const end of [': no', ' is not a directory', '"', '']) for (const cut of [1, 3, 6]) assert.equal(t(`${home}${end}`.slice(cut), { cut: true }), `<home>${end}`);
  assert.equal(t('ice: no', { cut: true }), 'ice: no'); for (const x of ['e2/x', 'me/alice2: no']) assert.equal(t(x, { cut: true }), x);
  assert.equal(t('ice/x'), 'ice/x'); assert.equal(t('usage limit', { cut: true }), 'usage limit');
  const t0 = Date.now(); t('a'.repeat(100_000)); t(`${HOME}/`.repeat(10_000)); t('/'.repeat(100_000)); t('-'.repeat(100_000)); t('\x1b[1'.repeat(25_000)); assert.ok(Date.now() - t0 < 5000);
});

await test('a row is cleaned after it was read: every text of it, and neither the answer nor the kind of a value', () => {
  const copy = `${HOME}/alice/copies/repo-1`; const reply = (o: object, a: any = null) => publicReply({ ok: true, text: '', error: null, served_by: ['m'], ...o }, a, copy);
  const a = { choice: 'A', answer: `src${HOME}/x/m.py:3`, evidence: [`${copy}/m.py:3`, 4, { [`${copy}/k`]: null }], confidence: 0.9 };
  assert.deepEqual(reply({}, a).read, { ...a, evidence: ['<copy>/m.py:3', 4, { '<copy>/k': null }] }); assert.deepEqual(reply({}, { choice: 'A', answer: 'external', evidence: null, confidence: true }).read, { choice: 'A', answer: 'external', evidence: null, confidence: true });
  assert.deepEqual(reply({}), { reply: { ok: true, text: '', error: null, served_by: ['m'] }, read: null }); assert.equal(reply({ text: `{"x":"${copy.replaceAll('/', '\\/')}\\/m.py"` }).reply.text, '{"x":"<copy>/m.py"');
  // labellers.ts keeps the last 300 characters of an error: a shorter one begins where it began
  const tail = ` and ${copy} ${'x'.repeat(300)}`;
  assert.deepEqual(reply({ ok: false, error: `ce/copies/repo-1/m.py${tail}`, served_by: [`${HOME}/bob/x`] }).reply, { ok: false, text: '', error: `<copy>/m.py and <copy> ${'x'.repeat(300)}`, served_by: ['<home>/x'] });
  for (const e of ['1/s limit reached', 's/foo.go:3 fails']) assert.equal(reply({ ok: false, error: e }).reply.error, e);
  // two keys that read the same afterwards are still two, and a value nested without end costs no run
  assert.deepEqual(reply({}, { choice: 'A', evidence: { [`${HOME}/a/x`]: 1, [`${HOME}/b/x`]: 2, [`${HOME}/c/x`]: 3 } }).read!.evidence, { '<home>/x': 1, '<home>/x (2)': 2, '<home>/x (3)': 3 });
  const deep = JSON.parse(`${'['.repeat(100_000)}${']'.repeat(100_000)}`); const keys = JSON.parse(`${'{"a":'.repeat(100_000)}1${'}'.repeat(100_000)}`); assert.match(JSON.stringify(reply({}, { choice: 'Z', evidence: keys }).read), /"<nested deeper>"\}+$/); assert.match(JSON.stringify(reply({}, { choice: 'Z', evidence: deep, confidence: [[['ok']]] }).read), /^\{"choice":"Z","evidence":\[+"<nested deeper>"\]+,"confidence":\[\[\["ok"\]\]\]\}$/);
});

// ---- the gate, with a made-up pilot, protocol file and results

const casesFile = path.join(DIR, 'items.jsonl');
const repo = path.join(process.env.ORACLE_WORK, 'w-app', 'repo'); put(path.join(repo, 'm.py'), 'def f():\n    pass\n\n\nf()\nf()\nf()\n');
const drawn = [5, 6, 7].map((line, k) => ({ id: `u:${k}`, lang: 'python', repo: 'w-app/repo', site: { file: 'm.py', line, name: 'f' }, form: 'named', candidates: [{ file: 'm.py', line: 1, kind: 'function' }], meta: { target: 'app', edges: [{ subject: 't', target: 'm.py:1', reason: 'no-scip-ref', ...(k === 2 ? { unread: 'typescript' } : {}) }] } }));
const pilotItems = put(path.join(tmp, 'draw', 'items.jsonl'), lines(drawn)); const itemsSha256 = sha(fs.readFileSync(pilotItems));
const frame = { schema: 'graph-assay/unjudged-frame@1', method: 'labels/UNJUDGED.md', run: 'dev', seed: '258', n: 100, min: 10, itemsSha256, subjects: { t: { app: { language: 'python', unaligned: 3, sampled: 3 } } } };
const frameFile = put(path.join(tmp, 'draw', 'frame.json'), JSON.stringify(frame));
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
const ask = (o: Partial<Parameters<typeof gate>[0]>) => gate({ itemsFile: casesFile, outDir: fresh(), labellers: ['opus'], tiebreak: null, isolation: 'bwrap', protocol, results: nobody, canRead: () => false, programs: () => [], ...o });
const no = (o: Partial<Parameters<typeof gate>[0]>, why: RegExp) => assert.throws(() => ask(o), why);

await test('the gate: only the two item files the protocol lists, only in bubblewrap, only under a protocol that holds', () => {
  // one that cannot start is left out with the reason, and the others are asked
  const some = ask({ labellers: ['opus', 'sol'], programs: (n) => { if (n === 'sol') throw new Error('codex is not on PATH'); return []; } }); assert.deepEqual([some.items.length, some.unable], [123, { sol: 'codex is not on PATH' }]);
  const gone = ask({ labellers: ['opus', 'sol'], programs: (n) => (n === 'sol' ? [path.join(tmp, 'moved-away')] : []) }); assert.deepEqual([gone.items.length, Object.keys(gone.unable)], [123, ['sol']]); assert.match(gone.unable.sol, /not bound into the labeller sandbox: .*moved-away/);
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
  // the same questions of another draw
  put(frameFile, JSON.stringify({ ...frame, run: 'an older run' })); no(pilot, /frame\.json is not the frame that labels\/protocol-unjudged\.json pins: another draw/); fs.rmSync(frameFile); no(pilot, /frame\.json is not there/); put(frameFile, JSON.stringify(frame));
  assert.equal(ask({ ...pilot, labellers: ['opus', 'sol'] }).items.length, 3); assert.equal(ask({ ...pilot, labellers: ['sol'] }).items.length, 3);
  const order = /the pilot is labelled by opus and sol, and then by astra with --tiebreak opus,sol/;
  for (const o of [{ labellers: ['astra'] }, { labellers: ['opus', 'astra'] }, { labellers: ['opus'], tiebreak: ['opus', 'sol'] }, { labellers: ['astra'], tiebreak: ['opus', 'astra'] }, { labellers: ['astra', 'kimi-k3'], tiebreak: ['opus', 'sol'] }]) no({ ...pilot, ...o }, order);
  const over = JSON.parse(fs.readFileSync(all3, 'utf8')); const dir = path.dirname(all3); put(path.join(dir, 'p.items'), fs.readFileSync(pilotItems, 'utf8')); put(path.join(dir, 'p.frame'), JSON.stringify(frame)); for (const w of ['opus', 'sol']) put(path.join(dir, `p.${w}`), lines(drawn.map((i) => row(i, w, 'm.py:1'))));
  over.pilot = { items: { file: 'p.items' }, frame: { file: 'p.frame' }, labellers: ['opus', 'sol'], tiebreak: 'astra', answers: { opus: { file: 'p.opus' }, sol: { file: 'p.sol' } } };
  const r = recompute(over, dir, { draft: true }); assert.deepEqual(r.problems, []); assert.ok(r.results.pilot); no({ ...pilot, results: put(path.join(dir, 'over.json'), JSON.stringify(r.results)) }, /^Error: the pilot is over \((PASS|FAIL)\), and is not asked again$/);
  const outDir = fresh(); const third = { ...pilot, outDir, labellers: ['astra'], tiebreak: ['sol', 'opus'] }; const write = (who: string, a: (string | null)[]) => put(path.join(outDir, `${who}.jsonl`), lines(a.flatMap((x, k) => (x === null ? [0, 0, 0] : [0]).map(() => row(drawn[k], who, x)))));
  no(third, /the tie-breaker is asked last: sol or opus still has 3 questions to answer/);
  write('opus', ['m.py:1', 'm.py:1', 'm.py:1']); write('sol', ['m.py:1', 'external']); no(third, /still has 1 question to answer/);
  write('sol', ['m.py:1', 'external', 'external']); assert.deepEqual(ask(third).items.map((i) => i.id), ['u:1']); // u:2 differs too, and no edge of it is read
  write('sol', ['m.py:1', null, null]); assert.deepEqual(ask(third).items.map((i) => i.id), ['u:1']); // no valid answer in three tries
});

await test('the gate: not where a labeller could read an answer, nor over other repositories, nor into another protocol\'s answers', () => {
  const asked: string[] = []; no({ canRead: (f) => { asked.push(f); return false; }, itemsFile: pilotItems }, /no verdict yet/); assert.deepEqual(asked, []);
  const outDir = fresh(); ask({ canRead: (f) => { asked.push(f); return false; }, itemsFile: pilotItems, results: all3, outDir }); assert.deepEqual(asked.map((f) => path.basename(f)), ['key.jsonl', 'exceptions.json', `.hidden-${process.pid}`, 'items.jsonl', 'work', 'results.json']); assert.deepEqual(fs.readdirSync(outDir), []);
  no({ canRead: (f) => f.endsWith('key.jsonl') }, /the labellers' sandbox can read key\.jsonl/); no({ outDir, canRead: (f) => f.includes('.hidden') }, /can read the answers/); no({ itemsFile: pilotItems, results: all3, canRead: (f) => f === fs.realpathSync(process.env.ORACLE_WORK!) }, /can read work: keep/); assert.deepEqual(fs.readdirSync(outDir), []);
  const other = (text: string, why: RegExp) => { put(path.join(outDir, 'opus.jsonl'), text); no({ outDir }, why); };
  other(lines([row(set.items[0], 'opus', 'external', 'b'.repeat(64))]), /cannot be added to:\n.*was asked under the protocol b{64}/); other(lines([row(set.items[0], 'sol', 'external')]), /is sol's/); other('{"id":', /opus\.jsonl cannot be added to: .*JSON/);
  put(path.join(outDir, 'opus.jsonl'), lines([row(set.items[0], 'opus', 'external', 'b'.repeat(64))])); no({ outDir, labellers: ['sol'] }, /opus\.jsonl cannot be added to:\n.*was asked under the protocol b{64}/);
  put(path.join(outDir, 'opus.jsonl'), lines([row(set.items[0], 'opus', null), row(set.items[1], 'opus', 'external')])); assert.equal(ask({ outDir }).items.length, 123);
  const p = JSON.parse(fs.readFileSync(protocol, 'utf8')); p.pilot.repos['w-app/repo'] = 'c'.repeat(64); const moved = put(path.join(tmp, 'moved.json'), JSON.stringify(p));
  no({ itemsFile: pilotItems, protocol: moved, results: results({ opus: 'PASS', sol: 'PASS', astra: 'PASS' }, sha(fs.readFileSync(moved))) }, /are not the ones the pilot was drawn from.*pilot\.repos\.w-app\/repo is /s);
});

// ---- labels/run.ts and labels/export.ts

let ran = 'the run did not: bubblewrap does not work here';
if (sandboxWorks() === 'bwrap') await test('a run: rows under the protocol, three tries at most, a failed start is none, and no answer in reach', async () => {
  const bin = path.join(tmp, 'bin'); put(path.join(bin, 'package.json'), '{}'); const out = fresh(); const opus = path.join(out, 'opus.jsonl');
  const root = tree(); const own = path.join(root, 'labels', 'unjudged'); const secrets = [path.join(own, 'key.jsonl'), opus, PROTOCOL, path.join(root, 'labels', 'protocol-unjudged.json')]; const script = path.join(root, 'labels', 'run.ts'); const items = path.join(own, 'items.jsonl');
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
  const go = (...args: string[]) => run(script, [items, out, '--labellers', 'opus', '--jobs', '1', ...args], { ...process.env, PATH: `${bin}:${process.env.PATH}`, GRAPH_ASSAY_LABEL_ISOLATION: 'bwrap' });
  claude('console.log(\'{"choice":"A"}\')'); let r = await go('--limit', '3');
  assert.equal(r.status, 1, r.out); assert.match(r.out, /opus: 120 questions still open/); assert.deepEqual(read(opus).map((x) => [x.id, x.ok, x.choice, x.protocol, typeof x.at]), set.items.slice(0, 3).map((i) => [i.id, true, 'A', SELF, 'string']));
  claude('console.log("no idea")'); r = await go('--limit', '1'); assert.deepEqual(read(opus).slice(3).map((x) => [x.id, x.ok, x.protocol]), Array(3).fill([set.items[3].id, false, SELF]), r.out);
  // a reply that is none five times in a row stops the labeller: 3 tries of one question and 2 of the next
  r = await go(); assert.equal(read(opus).length, 11); assert.match(r.out, /stopped, no valid answer 5 times in a row/);
  claude('console.error("usage limit"); process.exit(1)'); r = await go(); assert.equal(r.status, 1); assert.equal(read(opus).length, 11); assert.match(r.out, /could not be asked, which is no try: usage limit/); assert.equal(read(path.join(out, 'failed-opus.log')).length, 5);
  const host = await run(script, [items, out, '--labellers', 'opus', '--unsafe-host'], { ...process.env, PATH: `${bin}:${process.env.PATH}`, GRAPH_ASSAY_LABEL_ISOLATION: 'none', GRAPH_ASSAY_LABEL_SANDBOX: '1' });
  assert.equal(host.status, 2); assert.match(host.out, /only where bubblewrap works/); assert.equal(read(opus).length, 11);
  for (const bad of ['3x', '-1', '1.5', '']) { const l = await go('--limit', bad); assert.equal(l.status, 2); assert.match(l.out, /--limit must be a whole number/); }
  // what a labeller says of its copy or a home directory, in an answer and in a reply that is none
  const said = fresh(); const say = (x: string) => { claude(x); return run(script, [items, said, '--labellers', 'opus', '--jobs', '1', '--limit', '1'], { ...process.env, PATH: `${bin}:${process.env.PATH}`, GRAPH_ASSAY_LABEL_ISOLATION: 'bwrap' }); };
  await say('console.log(process.cwd() + "/m.py is all I see, and " + ["", "home", "alice", "x"].join("/"))'); await say('console.log(JSON.stringify({ choice: "A", evidence: process.cwd() + "/m.py:1, not " + ["", "home", "alice", "x"].join("/"), confidence: { why: process.cwd() } }))');
  const rows = read(path.join(said, 'opus.jsonl')); assert.equal(rows.length, 4); assert.equal(rows[0].error, 'unparsable: <copy>/m.py is all I see, and <home>/x'); assert.deepEqual([rows[3].choice, rows[3].evidence, rows[3].confidence], ['A', '<copy>/m.py:1, not <home>/x', { why: '<copy>' }]);
  // the same labeller twice at once: the second is refused, and the file stays one that can be added to
  const twice = fresh(); const both = (who: string) => run(script, [items, twice, '--labellers', who, '--jobs', '1', '--limit', '2'], { ...process.env, PATH: `${bin}:${process.env.PATH}`, GRAPH_ASSAY_LABEL_ISOLATION: 'bwrap' });
  claude('setTimeout(() => console.log(\'{"choice":"A"}\'), 1500)'); const two = await Promise.all([both('opus'), both('opus')]);
  assert.deepEqual(two.map((x) => x.status).sort(), [1, 2], two.map((x) => x.out).join('\n')); assert.match(two.find((x) => x.status === 2)!.out, /opus\.lock/); assert.equal(read(path.join(twice, 'opus.jsonl')).length, 2); assert.deepEqual(fs.readdirSync(twice).sort(), ['opus.jsonl', 'probe-opus.json']);
  // one stopped while a question is out says so
  const p = spawn(process.execPath, [script, items, twice, '--labellers', 'opus', '--jobs', '1'], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GRAPH_ASSAY_LABEL_ISOLATION: 'bwrap' }, stdio: 'ignore' }); const ended = new Promise((res) => p.on('close', res));
  let over = false; void ended.then(() => { over = true; });
  while (read(path.join(twice, 'opus.jsonl')).length < 3) { assert.ok(!over, 'the run ended before it was stopped'); await new Promise((res) => setTimeout(res, 50)); }
  await new Promise((res) => setTimeout(res, 300)); p.kill('SIGTERM'); assert.equal(await ended, 143);
  const cut = read(path.join(twice, 'failed-opus.log')); assert.deepEqual(cut.map((x) => [x.id, x.error]), [[set.items[read(path.join(twice, 'opus.jsonl')).length].id, 'the run was stopped']]); assert.ok(!fs.existsSync(path.join(twice, 'opus.lock')));
  // an output directory that the labeller's own programs lie around is in its sandbox: the harness checkout is bound whole
  const kimi = { labellers: ['kimi-k3'], results: results({ opus: 'PASS', sol: 'FAIL' }), canRead: undefined, programs: undefined }; assert.equal(ask(kimi).items.length, 123); no({ ...kimi, outDir: path.join(tmp, 'harness', 'out') }, /the labellers' sandbox can read the answers: keep .* out of the directories of the labellers' own programs/);
  ran = 'the run did';
});

await test('a lock is held by one, and one left behind says what to do', () => {
  const f = path.join(tmp, 'x.lock');
  const free = lock(f); assert.throws(() => lock(f), new RegExp(`x\\.lock: process ${process.pid} is asking this labeller`)); free(); lock(f)();
  fs.writeFileSync(f, ''); assert.throws(() => lock(f), /\(unknown\).*delete the file if no labels\/run\.ts is running/);
  fs.writeFileSync(f, '999999999'); assert.throws(() => lock(f), /x\.lock was left by process 999999999, which is gone: delete it and run again/); assert.ok(fs.existsSync(f));
});

await test('a new pilot is pinned only from the sampler\'s own draw, over copies that are what the repositories are', () => {
  // a temporary directory of its own: another check on this machine may be making some too
  const shared = process.env.TMPDIR; process.env.TMPDIR = path.join(tmp, 'temp'); fs.mkdirSync(process.env.TMPDIR);
  const dir = path.join(tmp, 'draw'); const to = (f: object) => put(path.join(dir, 'frame.json'), JSON.stringify(f)); const jsonl = lines(drawn);
  const pin = (again: any = { jsonl, frame }) => pilotOf(dir, () => again); const why = (again?: any) => pin(again).problems.join('\n');
  for (const [f, re] of [[{ ...frame, seed: '1' }, /seed is "1", not "258"$/m], [{ ...frame, n: 50 }, /n is 50, not 100/], [{ ...frame, itemsSha256: 'x' }, /the frame is of the questions x/], [{ ...frame, subjects: { t: { app: { language: 'python', unaligned: 3, sampled: 2 } } } }, /the questions hold 3 sampled edges, the frame 2/]] as const) { to(f); assert.match(why({ jsonl, frame: f }), re); }
  to(frame); assert.deepEqual(pin().problems, []); assert.deepEqual(pin().pilot, JSON.parse(fs.readFileSync(protocol, 'utf8')).pilot);
  // what the draw read has changed since: other questions, or the same ones over other sources
  assert.match(why({ jsonl: lines(drawn.slice(1)), frame }), /^the sampler draws other questions from .* now$/m); assert.match(why({ jsonl, frame: { ...frame, inputs: { 'work/w-app/repo': 'y' } } }), /^the run is not what the questions were drawn from: the frame differs$/m);
  assert.deepEqual(pin({ jsonl, frame: { ...frame, run: 'a copy of the run' } }).problems, []);
  put(path.join(repo, 'm.py'), 'def f():\n    pass\n\n\nf()\nf()\nf()  # newer\n'); assert.match(why(), /^w-app\/repo: the labellers' copy \(.*\) is not what the repository holds now: delete it$/m);
  const temp = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('graph-assay-pilot-')).length; const before = temp(); fs.renameSync(repo, `${repo}-gone`); assert.match(why(), /^w-app\/repo: ENOENT/m); assert.equal(temp(), before); fs.renameSync(`${repo}-gone`, repo);
  put(path.join(repo, 'm.py'), 'def f():\n    pass\n\n\nf()\nf()\nf()\n'); const copies = fs.readdirSync(path.join(tmp, 'cache', 'labels', 'repos')).length; assert.deepEqual(pin().problems, []); assert.equal(fs.readdirSync(path.join(tmp, 'cache', 'labels', 'repos')).length, copies);
  // a run, a repository or a draw that is not there is a reason, not a crash
  assert.match(pilotOf(dir).problems.join('\n'), /^the pilot cannot be drawn again from .*run: ENOENT.*tables\.json/); assert.match(pilotOf(path.join(tmp, 'nodraw')).problems.join('\n'), /^ENOENT.*nodraw/);
  // a run whose work directory is a link is the run the link lies in
  const work = process.env.ORACLE_WORK!; const far = path.join(tmp, 'far', 'store'); fs.mkdirSync(path.dirname(far)); fs.renameSync(work, far); fs.symlinkSync(far, work); put(path.join(path.dirname(work), 'tables.json'), '{}'); let from = '';
  assert.deepEqual(pilotOf(dir, (d) => { from = d; return { jsonl, frame }; }).problems, []); assert.equal(from, path.dirname(work));
  const asked: string[] = []; ask({ itemsFile: pilotItems, results: all3, canRead: (f) => { asked.push(f); return false; } }); assert.ok(asked.includes(path.join(path.dirname(work), 'tables.json')), asked.join());
  // and one asked for through a link from elsewhere is where its work directory is
  fs.rmSync(path.join(path.dirname(work), 'tables.json')); put(path.join(path.dirname(far), 'tables.json'), '{}'); assert.deepEqual(pilotOf(dir, (d) => { from = d; return { jsonl, frame }; }).problems, []); assert.equal(from, path.dirname(far));
  asked.length = 0; ask({ itemsFile: pilotItems, results: all3, canRead: (f) => { asked.push(f); return false; } }); assert.ok(asked.includes(path.join(path.dirname(far), 'tables.json')), asked.join());
  // a run in the middle of a chain of links
  const mid = path.join(tmp, 'deep', 'mid', 'work'); fs.mkdirSync(path.dirname(mid), { recursive: true }); fs.symlinkSync(path.relative(path.dirname(mid), far), mid); fs.rmSync(work); fs.symlinkSync(mid, work); put(path.join(path.dirname(mid), 'tables.json'), '{}');
  assert.deepEqual(pilotOf(dir, (d) => { from = d; return { jsonl, frame }; }).problems, []); assert.equal(from, path.dirname(mid));
  // and the links are followed from where they lie, a linked directory included
  fs.rmSync(path.join(path.dirname(mid), 'tables.json')); fs.symlinkSync(path.dirname(mid), path.join(tmp, 'alias')); fs.rmSync(work); fs.symlinkSync(path.join(tmp, 'alias', 'work'), work);
  assert.deepEqual(pilotOf(dir, (d) => { from = d; return { jsonl, frame }; }).problems, []); assert.equal(from, path.dirname(far));
  fs.rmSync(work); fs.renameSync(far, work);
  // a file that cannot be read, where the labellers' copy is there already
  const shut = put(path.join(repo, 'shut'), 'x'); fs.chmodSync(shut, 0o000); if (process.getuid?.() !== 0) assert.match(why(), /^w-app\/repo: EACCES/m); fs.rmSync(shut, { force: true }); assert.deepEqual(fs.readdirSync(process.env.TMPDIR!), []);
  if (shared === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = shared;
});

await test('the export keeps every try and the questions as drawn', async () => {
  const from = path.join(tmp, 'answers'); const dest = path.join(tmp, 'export'); put(path.join(tmp, 'draw', 'frame.json'), JSON.stringify(frame));
  put(path.join(from, 'opus.jsonl'), lines([row(drawn[0], 'opus', null), row(drawn[0], 'opus', 'm.py:1'), row(drawn[0], 'opus', 'external')])); put(path.join(from, 'kimi-k3.jsonl'), lines([row(drawn[0], 'kimi-k3', null)]));
  const r = await run(path.join(QA, 'labels', 'export.ts'), [pilotItems, from, dest]); assert.equal(r.status, 0, r.out);
  assert.deepEqual(fs.readdirSync(dest).sort(), ['frame.json', 'items.jsonl', 'kimi-k3.jsonl', 'opus.jsonl']);
  for (const [f, was] of [['items.jsonl', pilotItems], ['frame.json', path.join(tmp, 'draw', 'frame.json')], ['opus.jsonl', path.join(from, 'opus.jsonl')], ['kimi-k3.jsonl', path.join(from, 'kimi-k3.jsonl')]]) assert.deepEqual(fs.readFileSync(path.join(dest, f)), fs.readFileSync(was));
  const named = await run(path.join(QA, 'labels', 'export.ts'), [pilotItems, from, path.join(tmp, 'export2'), '--labellers', 'opus,sol']); assert.equal(named.status, 1); assert.match(named.out, /sol\.jsonl/);
  const none = await run(path.join(QA, 'labels', 'export.ts'), [pilotItems, path.join(tmp, 'nosuchdir'), path.join(tmp, 'export4')]); assert.equal(none.status, 1); assert.match(none.out, /no labeller's answers in/); assert.ok(!fs.existsSync(path.join(tmp, 'export4')));
  fs.rmSync(path.join(tmp, 'draw', 'frame.json')); const bare = await run(path.join(QA, 'labels', 'export.ts'), [pilotItems, from, path.join(tmp, 'export3')]); assert.equal(bare.status, 1); assert.match(bare.out, /frame\.json/); assert.ok(!fs.existsSync(path.join(tmp, 'export3')));
});

console.log(`${n} unjudged-protocol checks passed (${ran})`);
