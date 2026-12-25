#!/usr/bin/env node
// tools/corpus-screen.ts: which candidates the name screen drops, what it refuses, and that it runs once (#108). No network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAIN, DRAW, LIST, firstRound, formatList, gitEnv, sha256, sideOf, type Candidate } from './corpus-draw.ts';
import {
  EARLIER, Matcher, SCHEMA, SCREEN, TEXTS, TOOLS, USED, codeOf, corpusNames, fetchTexts, formatScreen, headAt, messagesOf, parseEntries, parseUsed, refsOf, screen, summary, versions, type Api, type Sources,
} from './corpus-screen.ts';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'corpus-screen.ts');
const root = path.dirname(path.dirname(script));
// In a git hook GIT_DIR names the hook's repository, whatever `-C` says: these tests commit and push, so nothing here may see it.
const clean = gitEnv();
for (const k of Object.keys(process.env)) if (!(k in clean)) delete process.env[k];
let n = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); n++; console.log(`ok    ${name}`); };

const sha = (i: number) => i.toString(16).padStart(40, '0');
const cand = (id: number, name: string, over: Partial<Candidate> = {}): Candidate => ({ language: 'python', id, ownerId: id, name, commit: sha(id), license: 'MIT', stars: 300, kb: 500, ...over });
/** The rule that drops `name` when `text` is read, or null. */
const by = (name: string, text: string, names = true) => { const m = new Matcher([cand(1, name)]); m.text(text, 'here', names); return m.hits.get(1)?.rule ?? null; };

await check('a bare name counts as a whole word, in any case and next to any punctuation', () => {
  for (const t of ['koa', 'Koa: dynamic routes', 'fixes koa.', '(koa)', '`koa`', '"koa",', 'koa.js', 'see foo/koa/lib', 'a\nkoa\nb', 'koa...', '-koa', 'github.com/koajs/koa', 'koa\u2019s']) assert.equal(by('koajs__koa', t) !== null, true, t);
  for (const t of ['koala', 'koa-router', 'koa_x', 'mykoa', 'ko a', 'koa2', '']) assert.equal(by('koajs__koa', t), null, t);
});
await check('a name with dots, dashes or underscores is one word', () => {
  assert.equal(by('o__socket.io', 'use Socket.IO.'), 'name'); assert.equal(by('o__socket.io', 'a socket'), null);
  assert.equal(by('o__go-redis', 'go-redis,'), 'name'); assert.equal(by('o__go-redis', 'redis'), null);
  for (const t of ['an __init__ file', '-__init__-']) assert.equal(by('o____init__', t), 'name', t); assert.equal(by('a__b__c', 'b__c'), 'name');
  assert.equal(by('o__-.-', 'a -.- b . -'), null, 'a name without a letter or digit is no word');
});
await check('owner/name counts where the bare name does not: in code', () => {
  assert.equal(by('labstack__echo', 'echo hello', false), null);
  for (const t of ['github.com/labstack/echo/v4', 'https://github.com/Labstack/Echo.git', 'git@github.com:labstack/echo.git', '"labstack/echo"', 'labstack/echo.', 'x/labstack/echo']) assert.equal(by('labstack__echo', t, false), 'owner/name', t);
  for (const t of ['labstack/echo-contrib', 'mylabstack/echo', 'labstack/x/echo', 'labstack echo']) assert.equal(by('labstack__echo', t, false), null, t);
});
await check('a dot, an underscore or an escape next to a name does not hide it', () => {
  for (const t of ['spf13/cast.ToString', '_spf13/cast_', '__spf13/cast__', 'https:\\/\\/github.com\\/spf13\\/cast', 'https%3A%2F%2Fgithub.com%2Fspf13%2Fcast', 'a:\\nspf13/cast\\tb', 'github.com/spf13/cast.wiki.git', 'spf13\\u002fcast']) assert.equal(by('spf13__cast', t, false), 'owner/name', t);
  for (const t of ['_cast_', '__cast__', 'a\\ncast', '\u001b[32mcast\u001b[0m', '\\x1b[1mcast', 'x%20cast', 'the_ _cast']) assert.equal(by('spf13__cast', t), 'name', t);
  for (const t of ['see my\\_repo', 'my\\\\_repo', '**my\\_repo**', 'my%5Frepo', 'my\\u005frepo', 'my\\x5frepo', 'my&#95;repo']) assert.equal(by('own__my_repo', t), 'name', t);
  for (const t of ['github.com/own/go\\.uuid', '/own\\/go\\.uuid/', 'own\\x2fgo.uuid', 'own&#x2F;go.uuid', 'own&#47;go.uuid', 'own%252Fgo.uuid', 'x%5Cown/go.uuid']) assert.equal(by('own__go.uuid', t, false), 'owner/name', t);
  for (const t of ['\u001b[Kcast', '^[[32mcast^[[0m', '\\033[1mcast', '\\u001b[1mcast', '[32mcast[0m', '\\u{1b}[32mcast', '\u001b[2Kcast', '^[[Kcast', '\\033[Kcast', '\\u{1b}[Kcast', '\u001b[?25hcast', `cast${'-'.repeat(400)}`, `${'_'.repeat(400)}cast`]) assert.equal(by('spf13__cast', t), 'name', t);
  // each reading of a backslash finds one the others miss
  assert.equal(by('own__my_repo', '\\nmy\\_repo'), 'name'); assert.equal(by('own__my_repo', 'src\\my\\_repo'), 'name'); assert.equal(by('spf13__cast', '\\ncast\\_0'), 'name');
  for (const t of ['100%25cast', '%20cast', '%63ast', '%43ast', '&#67;ast', '\\ufeffcast', 'file\\0cast', '\\012cast', '\\x1b[Kcast', '\\u001b[Kcast', '\\e[Kcast', 'src%5Ccast\\_0', 'x/.cast']) assert.equal(by('spf13__cast', t), 'name', t);
  assert.equal(by('own__go.uuid', 'own/.go.uuid', false), 'owner/name');
  // a sign written twice over in an address, next to a percent sign that is only that
  for (const c of ' !"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~\n\r\t') for (const n of [1, 2, 3]) {
    const e = `%${'25'.repeat(n)}${c.charCodeAt(0).toString(16).padStart(2, '0')}`;
    assert.equal(by('spf13__cast', `${e}cast${e} x`), 'name', e);
    if (!'-._'.includes(c)) assert.equal(by('spf13__cast', `repo${e}spf13%252Fcast`, false), 'owner/name', e);
  }
  assert.equal(by('spf13__cast', '%2563ast'), 'name'); assert.equal(by('o__3dcast', '100%253dcast'), 'name');
  // a backslash before a letter: both with the letter and without it, whichever way the backslash is written
  for (const e of ['\\', '\\\\', '%5C', '%255C', '\\x5c', '\\u005c', '&#92;', '&#x5C;']) for (const c of 'abcdefghijklmnopqrstvwyzABDSW') { // not u and x, which numbers follow
    assert.equal(by(`own__${c}ast`, `src${e}${c}ast`), 'name', `${e}${c}ast`); assert.equal(by('spf13__cast', `x${e}${c}cast`), 'name', `${e}${c}cast`);
    assert.equal(by(`${c}wn__cast`, `x${e}${c}wn/cast`, false), 'owner/name', `${e}${c}wn/cast`);
  }
  for (const t of ['https://api.deps.dev/v3', 'deps.dev.', 'deps.dev.js', '_deps.dev_']) assert.equal(by('google__deps.dev', t), 'name', t);
  for (const t of ['deps', 'dev', 'deps.devx', 'mydeps.dev', 'deps dev']) assert.equal(by('google__deps.dev', t), null, t);
  assert.equal(by('rr-__docstring_parser', 'https://github.com/rr-/docstring_parser', false), 'owner/name');
  assert.equal(by('o__.github', 'see o/.github/x', false), 'owner/name'); assert.equal(by('o__nodes', 'C:\\nodes'), 'name', 'the text as it is counts too');
  assert.equal(by('spf13__cast', 'spf13/my.cast', false), null);
});
await check('the strongest rule is kept, and the first place that shows it', () => {
  const m = new Matcher([cand(1, 'o__x'), cand(2, 'p__x'), cand(3, 'q__y')]);
  m.text('x', 'first', true); m.text('o/x', 'second', true); m.text('o/x', 'third', true);
  assert.deepEqual([...m.hits], [[1, { rule: 'owner/name', where: 'second' }], [2, { rule: 'name', where: 'first' }]]);
  m.id(1, 'corpus', 'v1'); m.id(2, 'maintainer', 'used'); m.id(9, 'corpus', 'v1'); m.text('o/x x', 'late', true);
  assert.deepEqual([m.hits.get(1)!.rule, m.hits.get(2)!.rule, m.hits.has(9), m.hits.has(3)], ['corpus', 'maintainer', false, false]);
});
await check('a very long line takes no longer than its length', () => {
  // processor time, since a busy machine makes everything late; a pattern that starts again at every character needs minutes
  const before = process.cpuUsage(), k = 3e5;
  by('o__x', `${'a.'.repeat(k)} ${'-/'.repeat(k)} ${'.'.repeat(k)} x${'-'.repeat(k)}x ${'\\'.repeat(k)} ${'_'.repeat(k)}/x ${'%25'.repeat(k)} ${'[0'.repeat(k)}`);
  const { user } = process.cpuUsage(before);
  assert.ok(user < 20e6, `${user / 1e6} s`);
});

await check('entries, the list of used repositories and the corpus files are refused when they are not what they should be', () => {
  assert.deepEqual(parseEntries('[1,0,"2026-01-01T00:00:00Z","a\\nb"]\n', 'x'), [[1, 0, '2026-01-01T00:00:00Z', 'a\nb']]);
  for (const bad of ['{', '{"message":"Bad gateway"}', '[1,2]', '[1,2,"yesterday","t"]', '[1,2,"2026-01-01T00:00:00Z",null]', '["1",2,"2026-01-01T00:00:00Z","t"]', '[1,2,"2026-01-01T00:00:00Z","t","more"]']) assert.throws(() => parseEntries(bad, 'x'), /x line 1 is not an entry/, bad);
  assert.deepEqual(parseUsed('# mine\n o/a \n\np/b.c\n'), ['o/a', 'p/b.c']); assert.deepEqual(parseUsed('# mine\nnone\n'), []);
  for (const bad of ['', '# only a comment\n']) assert.throws(() => parseUsed(bad), /is empty/);
  for (const bad of ['a', 'https://github.com/o/a', 'none\no/a']) assert.throws(() => parseUsed(bad), /not owner\/name/, bad);
  assert.deepEqual(corpusNames('# x\nclick   https://github.com/pallets/click.git   abc python\nq https://github.com/o/a.b c\n', 'v'), ['pallets/click', 'o/a.b']);
  assert.throws(() => corpusNames('click https://gitlab.com/a/b c\n', 'v'), /no GitHub address/);
});
await check('every row of the earlier corpus files names a GitHub repository', () => {
  for (const f of EARLIER) assert.ok(corpusNames(fs.readFileSync(path.join(root, f), 'utf8'), f).length > 0, f);
  assert.deepEqual(EARLIER, fs.readdirSync(path.join(root, 'corpus')).filter((f) => /^v\d+\.txt$/.test(f)).map((f) => `corpus/${f}`).filter((f) => f !== 'corpus/v5.txt').sort());
});

const T = '2026-01-01T00:00:00Z';
/** What GitHub gives for one tool: a page of counts per kind (number, comments, review comments), then the lists. */
const DATA = { issues: '[1,[[1,2,0]]]\n', pulls: '[1,[[2,0,1]]]\n', items: `[2,0,"${T}","b"]\n[1,0,"${T}","a"]\n`, comments: `[1,10,"${T}","c"]\n[1,11,"${T}","d"]\n`, reviews: `[2,12,"${T}","e"]\n` };
const kind = (args: string[]) => {
  const a = args.join(' '), last = args.at(-1)!;
  if (!args.includes('--paginate')) return 'one page only';
  return last.includes('.issues ') ? 'issues' : last.includes('.pullRequests ') ? 'pulls' : a.includes('/issues?state=all&') && last.includes('.title') && last.includes('.body') ? 'items' : a.includes('/issues/comments?') ? 'comments' : a.includes('/pulls/comments?') ? 'reviews' : 'unknown';
};
await check('a list that ends early, or an error in place of a page, stops the fetch', async () => {
  const api = (over: Partial<typeof DATA> = {}): Api => async (args) => ({ ...DATA, ...over } as Record<string, string>)[kind(args)];
  const got = await fetchTexts('o/r', api(), 0);
  assert.deepEqual(TEXTS.map((k) => got[k].length), [2, 2, 1]);
  await assert.rejects(fetchTexts('o/r', api({ items: `[1,0,"${T}","a"]\n` }), 0), /o\/r#2 is missing/);
  await assert.rejects(fetchTexts('o/r', api({ comments: `[1,10,"${T}","c"]\n[1,10,"${T}","c"]\n` }), 0), /o\/r#1: 1 comments came, and GitHub counts 2/);
  await assert.rejects(fetchTexts('o/r', api({ reviews: '' }), 0), /o\/r#2: 0 reviews came, and GitHub counts 1/);
  await assert.rejects(fetchTexts('o/r', api({ reviews: '{\n "message": "Server Error"\n}' }), 0), /o\/r reviews: .*not an entry/);
  // the counts themselves can be cut short
  await assert.rejects(fetchTexts('o/r', api({ pulls: '' }), 0), /o\/r pullRequests: .*no count/);
  await assert.rejects(fetchTexts('o/r', api({ issues: '[2,[[1,2,0]]]\n' }), 0), /o\/r issues: .*1 of 2/);
  await assert.rejects(fetchTexts('o/r', api({ issues: '[0,[]]\n', pulls: '[0,[]]\n', items: '', comments: '', reviews: '' }), 0), /no issue and no pull request/);
  let calls = 0;
  const flaky: Api = async (args) => { if (kind(args) === 'items' && ++calls < 3) throw new Error('502'); return api()(args); };
  assert.equal((await fetchTexts('o/r', flaky, 0)).items.length, 2);
  // a comment deleted between two pages moves another one out of the list, once
  let lists = 0;
  const shifted: Api = async (args) => (kind(args) === 'comments' && ++lists === 1 ? `[1,10,"${T}","c"]\n` : api()(args));
  assert.equal((await fetchTexts('o/r', shifted, 0)).comments.length, 2);
  lists = 0;
  const shiftedItems: Api = async (args) => (kind(args) === 'items' && ++lists === 1 ? `[1,0,"${T}","a"]\n` : api()(args));
  assert.equal((await fetchTexts('o/r', shiftedItems, 0)).items.length, 2);
  // what `gh` says is what the reader needs, and a refused call is made three times, not nine
  let refused = 0;
  const failed = Object.assign(new Error(`Command failed: gh api ${'x'.repeat(900)}\nHTTP 403: API rate limit exceeded`), { stderr: 'HTTP 403: API rate limit exceeded\n' });
  await assert.rejects(fetchTexts('o/r', async (args) => { if (kind(args) === 'issues') refused++; throw failed; }, 0), /o\/r issues: HTTP 403: API rate limit exceeded/);
  assert.equal(refused, 3);
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-screen-'));
try {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  const git = (dir: string, when: string, ...a: string[]) => {
    const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } });
    assert.equal(r.status, 0, `${a.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (dir: string, files: Record<string, string | Buffer>) => { for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); } };
  const UNTIL = '2026-12-10T00:00:00Z';
  const VERSIONS: Record<string, string> = { codegraph: 'v0.0.9', 'code-graph-rag': 'v0.7.180', 'codebase-memory-mcp': 'v0.12.1', 'code-review-graph': 'v2.4.0' };
  const PINS = { 'pins.env': 'A=1\nCODEGRAPH_COMMIT=v0.0.9\nCGR_VERSION=0.7.180\nCBM_VERSION=0.12.1\n', 'docker/crg-requirements.lock': '# code-review-graph 9.9.9\ncode-review-graph==2.4.0 \\\n    --hash=sha256:x\n' };

  // A tool's repository: what an old version held, what a branch says, what came after the cut-off.
  const tool = path.join(tmp, 'tool');
  spawnSync('git', ['init', '-q', '-b', 'main', tool], { env });
  const commit = (when: string, msg: string, files: Record<string, string | Buffer> = {}) => { write(tool, files); git(tool, when, 'add', '-A'); git(tool, when, 'commit', '-q', '--allow-empty', '-m', msg); return git(tool, when, 'rev-parse', 'HEAD'); };
  const v1 = commit('2026-11-01T00:00:00Z', 'first: like inmessage', { 'utf16.txt': Buffer.from('\ufeffown/inutf16', 'utf16le'), 'utf16be.txt': Buffer.from('\ufeffown/inutf16be', 'utf16le').swap16(), 'old.py': '# from own/oldcode\nbareincode', 'bin.dat': Buffer.from('\0own/inbinary'), 'é "q"\n.txt': 'own/oddpath', 'big.txt': `${'x '.repeat(100_000)}own/atend` });
  git(tool, UNTIL, 'checkout', '-q', '-b', 'side'); commit('2026-11-02T00:00:00Z', 'on a branch\n\nbody has inbranch');
  git(tool, UNTIL, 'checkout', '-q', '--detach', v1); commit('2026-11-02T00:00:00Z', 'only a tag has intag'); git(tool, UNTIL, 'tag', 'v0.0.1');
  git(tool, UNTIL, 'checkout', '-q', 'main'); fs.rmSync(path.join(tool, 'old.py'));
  const v2 = commit('2026-11-03T00:00:00Z', 'second', { 'new.py': 'own/newcode' });
  commit('2026-12-11T00:00:00Z', 'after: toolate', { 'late.py': 'own/latecode' });
  // written before the cut-off and merged after it: the default branch did not have it yet
  git(tool, UNTIL, 'checkout', '-q', '-b', 'pending', v2); const pending = commit('2026-11-05T00:00:00Z', 'pending');
  git(tool, UNTIL, 'checkout', '-q', 'main'); git(tool, '2026-12-12T00:00:00Z', 'merge', '-q', '--no-ff', '-m', 'merge', 'pending');

  await check('the code is read at the given commits, whole, and each file once', () => {
    assert.equal(headAt(tool, UNTIL), v2);
    assert.throws(() => headAt(tool, '2026-01-01T00:00:00Z'), /no commit before/);
    const odd = path.join(tmp, 'odd'); fs.cpSync(tool, odd, { recursive: true });
    const raw = spawnSync('git', ['-C', odd, 'cat-file', 'commit', v2], { encoding: 'utf8', env }).stdout.replace(/^(committer .*>) .*$/m, '$1 never').replace('second', 'undated');
    const made = spawnSync('git', ['-C', odd, 'hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], { input: raw, encoding: 'utf8', env }).stdout.trim();
    fs.writeFileSync(path.join(odd, '.git/refs/tags/odd'), `${made}\n`);
    assert.ok([...messagesOf(odd, Date.parse(UNTIL))].some((m) => m.text === 'undated\n'), 'a commit without a readable date is read');
    const messages = new Map([...messagesOf(tool, Date.parse(UNTIL))].map((m) => [m.commit, m.text]));
    assert.deepEqual([messages.get(v2), messages.get(pending), messages.size], ['second\n', 'pending\n', 5]);
    const files = [...codeOf(tool, [v1, v2])];
    assert.deepEqual(files.map((f) => f.path).sort(), ['big.txt', 'new.py', 'old.py', 'utf16.txt', 'utf16be.txt', 'é "q"\n.txt']);
    assert.equal(files.find((f) => f.path === 'utf16be.txt')!.text, '\ufeffown/inutf16be');
    assert.equal(files.find((f) => f.path === 'big.txt')!.text.length, 200_009);
    assert.deepEqual(['big.txt', 'new.py'].map((p) => files.find((f) => f.path === p)!.commit), [v1, v2], 'the first commit that holds it');
  });

  // Names, one per place they are written in. `bareincode` is only a word in code; `nowhere` is in no place.
  const NAMES = ['oldcode', 'newcode', 'inmessage', 'inbranch', 'initem', 'incomment', 'inreview', 'oddpath', 'atend', 'intag', 'inutf16', 'incorpus', 'used', 'bareincode', 'inbinary', 'toolate', 'latecode', 'nowhere'];
  const DROPPED = NAMES.slice(0, 13);
  const src = path.join(tmp, 'src');
  const texts = { items: [[1, 0, '2026-11-01T00:00:00Z', 'the initem title']], comments: [[1, 7, '2026-11-01T00:00:00Z', 'incomment']], reviews: [[2, 8, '2026-11-01T00:00:00Z', 'inreview']] };
  /** Sources as a fetch leaves them, for candidates whose id `idOf` gives. */
  const sources = (dir: string, idOf: (name: string) => number, over: Partial<Sources> = {}): Sources => {
    fs.mkdirSync(dir, { recursive: true });
    const tools = Object.fromEntries(Object.keys(TOOLS).map((t, i) => {
      fs.cpSync(path.join(tool, '.git'), path.join(dir, `${t}.git`), { recursive: true });
      const text = (k: typeof TEXTS[number]) => (i ? '' : texts[k].map((e) => `${JSON.stringify(e)}\n`).join(''));
      for (const k of TEXTS) fs.writeFileSync(path.join(dir, `${t}.${k}.jsonl`), text(k));
      return [t, { repo: TOOLS[t], version: VERSIONS[t], head: v2, at: v1, refs: refsOf(path.join(dir, `${t}.git`)), counts: { items: 1, comments: 1, reviews: 1 }, sha256: Object.fromEntries(TEXTS.map((k) => [k, sha256(text(k))])) as Sources['tools'][string]['sha256'] }];
    }));
    const s: Sources = { schema: SCHEMA, until: UNTIL, list: '', tools, earlier: { files: {}, rows: [{ name: 'renamed/since', id: idOf('incorpus') }] }, used: { file: '', rows: [{ name: 'own/used', id: idOf('used') }] }, ...over };
    fs.writeFileSync(path.join(dir, 'sources.json'), JSON.stringify(s));
    return s;
  };
  const rows = NAMES.map((name, i) => cand(i + 1, `own__${name}`, { language: i % 2 ? 'go' : 'python', stars: 100 * (i + 1) }));
  const s = sources(src, (name) => NAMES.indexOf(name) + 1);

  await check('every place is read, and nothing after the cut-off, in a binary file or as a bare word in code', () => {
    const hits = screen(src, s, rows);
    assert.deepEqual(rows.filter((r) => hits.has(r.id)).map((r) => r.name.slice(5)), DROPPED);
    const of = (name: string) => hits.get(NAMES.indexOf(name) + 1);
    assert.deepEqual(of('incorpus'), { rule: 'corpus', where: 'renamed/since' }); assert.deepEqual(of('used'), { rule: 'maintainer', where: USED });
    assert.deepEqual(of('oldcode'), { rule: 'owner/name', where: `codegraph@${v1.slice(0, 12)}:old.py` });
    assert.deepEqual(of('initem'), { rule: 'name', where: 'codegraph#1' }); assert.deepEqual(of('inreview'), { rule: 'name', where: 'codegraph#2 comment 8' });
  });
  await check('sources that changed after the fetch are refused', () => {
    const dir = path.join(tmp, 'changed'), t = sources(dir, () => 1);
    fs.appendFileSync(path.join(dir, 'code-graph-rag.comments.jsonl'), '\n');
    assert.throws(() => screen(dir, t, rows), /code-graph-rag\.comments\.jsonl is not as it was fetched/);
    git(path.join(dir, 'codegraph.git'), UNTIL, 'tag', 'moved', v1);
    assert.throws(() => screen(dir, t, rows), /codegraph\.git is not as it was fetched/);
  });
  await check('the result names every dropped repository, where it was found, and how the kept ones differ', () => {
    const hits = screen(src, s, rows), text = formatScreen(s, [...rows].reverse(), hits), lines = text.trimEnd().split('\n');
    assert.deepEqual(summary(rows, hits), [
      'go kept 3 (33.3%), median 1600 stars and 500 KB', 'go dropped 6 (66.7%), median 700 stars and 500 KB: corpus 1, maintainer 0, owner/name 2, name 3',
      'python kept 2 (22.2%), median 1600 stars and 500 KB', 'python dropped 7 (77.8%), median 700 stars and 500 KB: corpus 0, maintainer 1, owner/name 3, name 3',
    ]);
    assert.deepEqual(lines.filter((l) => /^(go|python)\t/.test(l)).map((l) => l.split('\t').slice(0, 2).join(' ')), [2, 4, 6, 8, 10, 12].map((i) => `go ${i}`).concat([1, 3, 5, 7, 9, 11, 13].map((i) => `python ${i}`)));
    for (const l of summary(rows, hits)) assert.ok(lines.includes(`# ${l}`));
    for (const t of Object.values(s.tools)) assert.ok(text.includes(`at ${t.version}: code at ${t.at} and ${t.head}; refs ${t.refs}; 1 items ${t.sha256.items}`));
    const body = lines.filter((l) => !l.startsWith('#'));
    assert.equal(body.length, 14); assert.ok(body.every((l) => l.split('\t').length === 5), 'a file name with a newline breaks no row');
    assert.equal(lines.at(-1), '# end: 13 rows'); assert.match(text, /own__oddpath\towner\/name\tcodegraph@[0-9a-f]{12}:\? "q"\?\.txt/);
    assert.deepEqual(summary([], new Map())[0], 'go kept 0 (0.0%), median - stars and - KB');
  });

  // --- the command, in a checkout with an origin ---
  const MERGED = '2026-12-01T10:00:01Z', round = firstRound(Date.parse(MERGED)), signature = sha256('one').repeat(2).slice(0, 96), randomness = sha256(Buffer.from(signature, 'hex'));
  // Owners are numbered until both sides hold every name.
  const pool: Candidate[] = [];
  for (const side of ['heldout', 'discovery']) for (const [i, name] of NAMES.entries()) {
    let owner = 1 + pool.length * 1000;
    while (sideOf(owner, randomness) !== side) owner++;
    pool.push(cand(pool.length + 1, `own${side === 'heldout' ? '' : 'd'}__${name}`, { ownerId: owner, language: i % 2 ? 'go' : 'python' }));
  }
  const list = formatList('2026-12-01', pool), used = 'own/used\n';
  const checkout = (name: string, over: Record<string, string | null> = {}) => {
    const origin = path.join(tmp, `${name}.origin`), dir = path.join(tmp, name);
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env }); spawnSync('git', ['clone', '-q', origin, dir], { env });
    git(dir, MERGED, 'checkout', '-q', '-B', 'main');
    write(dir, { [LIST]: list }); git(dir, MERGED, 'add', '-A'); git(dir, MERGED, 'commit', '-q', '-m', 'list');
    const sides = { commit: git(dir, MERGED, 'rev-parse', 'HEAD'), merged: MERGED, round, signature, randomness };
    write(dir, { [DRAW]: JSON.stringify({ schema: 'graph-assay/corpus-draw@1', chain: CHAIN.hash, list: sha256(list), sides, heldout: null }), ...PINS, [USED]: used, ...Object.fromEntries(EARLIER.map((f) => [f, `${f}\n`])) });
    for (const [f, t] of Object.entries(over)) if (t === null) fs.rmSync(path.join(dir, f)); else write(dir, { [f]: t });
    git(dir, MERGED, 'add', '-A'); git(dir, MERGED, 'commit', '-q', '-m', 'draw'); git(dir, MERGED, 'push', '-q', 'origin', 'HEAD:main');
    return dir;
  };
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
  const held = path.join(tmp, 'held'), good = { list: sha256(list), earlier: { files: Object.fromEntries(EARLIER.map((f) => [f, sha256(`${f}\n`)])), rows: [{ name: 'own/incorpus', id: NAMES.indexOf('incorpus') + 1 }] }, used: { file: sha256(used), rows: [{ name: 'own/used', id: NAMES.indexOf('used') + 1 }] } };
  const g = sources(held, () => 0, good);
  const other = (name: string, over: Partial<Sources>) => { const dir = path.join(tmp, name); fs.cpSync(held, dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'sources.json'), JSON.stringify({ ...g, ...over })); return dir; };

  await check('run screens the held-out side alone, writes the same bytes each time, and only once', () => {
    const a = checkout('a'), b = checkout('b');
    const r = run('run', held, '--root', a); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /python dropped 7 \(77\.8%\)/);
    const text = fs.readFileSync(path.join(a, SCREEN), 'utf8');
    assert.deepEqual(text.split('\n').filter((l) => l && !l.startsWith('#')).slice(1).map((l) => l.split('\t')[2].split('__')).map(([o, name]) => (assert.equal(o, 'own'), name)).sort(), [...DROPPED].sort());
    assert.equal(run('run', held, '--root', b).status, 0); assert.equal(fs.readFileSync(path.join(b, SCREEN), 'utf8'), text);
    const again = run('run', held, '--root', a); assert.equal(again.status, 1); assert.match(again.stderr, /screened once/);
    // on main and taken off again, by someone else: this checkout has not seen either commit
    const c = path.join(tmp, 'c'); spawnSync('git', ['clone', '-q', path.join(tmp, 'a.origin'), c], { env });
    git(a, UNTIL, 'add', '-f', SCREEN); git(a, UNTIL, 'commit', '-q', '-m', 'screen'); git(a, UNTIL, 'rm', '-q', SCREEN); git(a, UNTIL, 'commit', '-q', '-m', 'off'); git(a, UNTIL, 'push', '-q', 'origin', 'HEAD:main');
    const later = run('run', held, '--root', c); assert.equal(later.status, 1); assert.match(later.stderr, /screened once/);
  });
  await check('a trial on the discovery side writes nothing and needs no list of used repositories', () => {
    const dir = checkout('trial', { [USED]: null });
    const r = run('run', other('unused', { used: null }), '--side', 'discovery', '--root', dir);
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /^discovery side, nothing written\ngo kept/);
    assert.equal(fs.existsSync(path.join(dir, SCREEN)), false);
    const no = run('run', other('unused2', { used: null }), '--root', dir); assert.equal(no.status, 1); assert.match(no.stderr, /needs the maintainer's list/);
  });
  await check('sources made for another list, corpus, set of versions or list of used repositories are refused', () => {
    const dir = checkout('refuse');
    const refused = (d: string, why: RegExp) => { const r = run('run', d, '--root', dir); assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, why); assert.equal(fs.existsSync(path.join(dir, SCREEN)), false); };
    refused(other('r1', { list: 'x' }), /another corpus\/draw\/candidates\.tsv/); refused(other('r2', { tools: { ...g.tools, 'code-review-graph': { ...g.tools['code-review-graph'], version: 'v2.3.0' } } }), /code-review-graph is pinned at v2\.4\.0, and v2\.3\.0 was read/);
    refused(other('r3', { used: { file: 'x', rows: [] } }), /used\.txt changed/); refused(other('r4', { schema: 'x' }), /schema/);
    refused(other('r5', { earlier: { files: { ...good.earlier.files, [EARLIER[1]]: 'x' }, rows: [] } }), /earlier corpus file changed/);
    refused(other('r6', { tools: { codegraph: g.tools.codegraph } }), /four tools/); refused(path.join(tmp, 'none'), /sources\.json/);
    const shallow = path.join(tmp, 'shallow'); spawnSync('git', ['clone', '-q', '--depth', '1', `file://${path.join(tmp, 'refuse.origin')}`, shallow], { env });
    const r = run('run', held, '--root', shallow); assert.equal(r.status, 1); assert.match(r.stderr, /no full clone/);
  });
  await check('wrong arguments are a usage error', () => {
    for (const a of [[], ['run'], ['fetch', 'x'], ['run', 'x', '--side', 'both'], ['run', 'x', '--until', UNTIL], ['run', 'x', 'y'], ['fetch', 'x', '--until', UNTIL, '--side', 'heldout'], ['fetch', 'x', '--until', UNTIL, '--at', 'codegraph=v1']]) assert.equal(run(...a).status, 2, a.join(' '));
  });
  await check('the versions come from the pinned files', () => {
    const dir = path.join(tmp, 'pins'); write(dir, PINS);
    assert.deepEqual(versions(dir), VERSIONS); assert.deepEqual(Object.keys(versions(root)), Object.keys(TOOLS));
    write(dir, { 'pins.env': 'CODEGRAPH_COMMIT=\n' }); assert.throws(() => versions(dir), /pins\.env pins no codegraph/);
  });

  // `gh` and GitHub's repositories stand in as files: a script on PATH, and git told to look here for github.com.
  const bin = path.join(tmp, 'bin'), hub = path.join(tmp, 'hub');
  const late = `[1,13,"2026-12-10T00:00:01Z","own/latecomment"]\n`;
  const answers = { ...DATA, comments: DATA.comments + late, reviews: DATA.reviews };
  write(bin, { gh: `#!/usr/bin/env node\nconst kind = ${kind.toString()};\nconst a = process.argv.slice(3), d = ${JSON.stringify(answers)}, k = kind(a);\nif (/^repos\\/[^/]+\\/[^/]+$/.test(a[0])) console.log(a[0].length); else if (d[k] === undefined) process.exit(1); else process.stdout.write(d[k]);\n` });
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  write(tmp, { hubconfig: `[url "${hub}/"]\n\tinsteadOf = https://github.com/\n[log]\n\tshowSignature = true\n[i18n]\n\tlogOutputEncoding = UTF-16\n` });
  git(tool, UNTIL, 'tag', 'v0.0.9', v1); git(tool, UNTIL, 'tag', 'v0.7.180', v1); git(tool, UNTIL, 'tag', 'v0.12.1', v1); git(tool, UNTIL, 'tag', 'v2.4.0', v2);
  for (const repo of Object.values(TOOLS)) { fs.mkdirSync(path.dirname(path.join(hub, repo)), { recursive: true }); fs.cpSync(path.join(tool, '.git'), path.join(hub, `${repo}.git`), { recursive: true }); }
  const net = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...env, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: path.join(tmp, 'hubconfig') } });
  await check('fetch stores what was there at the cut-off, at the pinned versions, and run reads it', () => {
    const rowsOf = Object.fromEntries(EARLIER.map((f) => [f, `x https://github.com/own/x${f.length}.git abc\n`]));
    const dir = checkout('fetch', rowsOf), to = path.join(tmp, 'fetched');
    const r = net('fetch', to, '--until', UNTIL, '--root', dir); assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(fs.readFileSync(path.join(to, 'sources.json'), 'utf8')) as Sources;
    assert.deepEqual(Object.values(got.tools).map((t) => [t.version, t.at, t.head]), Object.values(VERSIONS).map((v) => [v, v === 'v2.4.0' ? v2 : v1, v2]));
    assert.deepEqual(got.tools.codegraph.counts, { items: 2, comments: 2, reviews: 1 }, 'the comment after the cut-off is left out');
    assert.deepEqual(got.used!.rows, [{ name: 'own/used', id: 'repos/own/used'.length }]); assert.equal(got.earlier.rows.length, 1);
    const a = net('run', to, '--side', 'discovery', '--root', dir), b = run('run', to, '--side', 'discovery', '--root', dir);
    assert.equal(a.status, 0, a.stderr); assert.equal(a.stdout, b.stdout, 'the user\'s git settings change nothing');
    assert.match(a.stdout, /go dropped [1-9]/);
    assert.match(net('fetch', to, '--until', UNTIL, '--root', dir).stderr, /is not empty/);
    const no = (until: string, why: RegExp) => { const x = net('fetch', path.join(tmp, `no${until}`), '--until', until, '--root', dir); assert.equal(x.status, 1); assert.match(x.stderr, why); };
    no('2999-01-01T00:00:00Z', /a past time/); no('soon', /a past time/); no('2026-11-01T12:00:00Z', /code-review-graph v2\.4\.0 is of .* after/);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }

await check('the committed list of used repositories, once there is one, is valid', () => {
  if (fs.existsSync(path.join(root, USED))) parseUsed(fs.readFileSync(path.join(root, USED), 'utf8'));
});
console.log(`${n} checks passed`);
