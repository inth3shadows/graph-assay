#!/usr/bin/env node
// tools/corpus-screen.ts: which candidates the name screen drops, what it refuses, and that it runs once (#108). No network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAIN, DRAW, LIST, firstRound, formatList, gitEnv, sha256, sideOf, type Candidate } from './corpus-draw.ts';
import { EARLIER, Matcher, SCHEMA, SCREEN, TEXTS, TOOLS, USED, codeOf, corpusNames, fetchTexts, formatScreen, headAt, parseEntries, parseUsed, refsOf, screen, summary, type Api, type Sources } from './corpus-screen.ts';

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
  assert.equal(by('o____init__', 'an __init__ file'), 'name'); assert.equal(by('a__b__c', 'b__c'), 'name');
  assert.equal(by('o__-.-', 'a -.- b . -'), null);
});
await check('owner/name counts where the bare name does not: in code', () => {
  assert.equal(by('labstack__echo', 'echo hello', false), null);
  for (const t of ['github.com/labstack/echo/v4', 'https://github.com/Labstack/Echo.git', 'git@github.com:labstack/echo.git', '"labstack/echo"', 'labstack/echo.', 'x/labstack/echo']) assert.equal(by('labstack__echo', t, false), 'owner/name', t);
  for (const t of ['labstack/echo-contrib', 'mylabstack/echo', 'labstack/x/echo', 'labstack echo']) assert.equal(by('labstack__echo', t, false), null, t);
});
await check('the strongest rule is kept, and the first place that shows it', () => {
  const m = new Matcher([cand(1, 'o__x'), cand(2, 'p__x'), cand(3, 'q__y')]);
  m.text('x', 'first', true); m.text('o/x', 'second', true); m.text('o/x', 'third', true);
  assert.deepEqual([...m.hits], [[1, { rule: 'owner/name', where: 'second' }], [2, { rule: 'name', where: 'first' }]]);
  m.id(1, 'corpus', 'v1'); m.id(2, 'maintainer', 'used'); m.id(9, 'corpus', 'v1'); m.text('o/x x', 'late', true);
  assert.deepEqual([m.hits.get(1)!.rule, m.hits.get(2)!.rule, m.hits.has(9), m.hits.has(3)], ['corpus', 'maintainer', false, false]);
});
await check('a line of megabytes is read in a moment', () => {
  const t = Date.now(); by('o__x', `${'a.'.repeat(2e6)} ${'-/'.repeat(1e6)} ${'.'.repeat(2e6)}`);
  assert.ok(Date.now() - t < 20_000, `${Date.now() - t} ms`);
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

await check('a list that ends early, or an error in place of a page, stops the fetch', async () => {
  const T = '2026-01-01T00:00:00Z';
  const api = (over: Record<string, string> = {}): Api => async (args) => {
    const a = args.join(' ');
    const key = a.includes('.issues.nodes') ? 'issues' : a.includes('.pullRequests.nodes') ? 'pulls' : a.includes('/issues?') ? 'items' : a.includes('/issues/comments?') ? 'comments' : 'reviews';
    return { issues: '[1,2]\n', pulls: '[2,0]\n', items: `[2,0,"${T}","b"]\n[1,0,"${T}","a"]\n`, comments: `[1,10,"${T}","c"]\n[1,11,"${T}","d"]\n`, reviews: `[2,12,"${T}","e"]\n`, ...over }[key]!;
  };
  const got = await fetchTexts('o/r', api(), 0);
  assert.deepEqual(TEXTS.map((k) => got[k].length), [2, 2, 1]);
  await assert.rejects(fetchTexts('o/r', api({ items: `[1,0,"${T}","a"]\n` }), 0), /o\/r#2 is missing/);
  await assert.rejects(fetchTexts('o/r', api({ comments: `[1,10,"${T}","c"]\n[1,10,"${T}","c"]\n` }), 0), /o\/r#1: 1 comments came, and GitHub counts 2/);
  await assert.rejects(fetchTexts('o/r', api({ reviews: '{\n "message": "Server Error"\n}' }), 0), /o\/r reviews: .*not an entry/);
  await assert.rejects(fetchTexts('o/r', api({ issues: '', pulls: '' }), 0), /counts no issue/);
  let calls = 0;
  const flaky: Api = async (args) => { if (args.join(' ').includes('/issues?') && ++calls < 3) throw new Error('502'); return api()(args); };
  assert.equal((await fetchTexts('o/r', flaky, 0)).items.length, 2);
  await assert.rejects(fetchTexts('o/r', async () => { throw new Error('502'); }, 0), /502/);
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

  // A tool's repository: what an old version held, what a branch says, what came after the cut-off.
  const tool = path.join(tmp, 'tool');
  spawnSync('git', ['init', '-q', '-b', 'main', tool], { env });
  const commit = (when: string, msg: string, files: Record<string, string | Buffer> = {}) => { write(tool, files); git(tool, when, 'add', '-A'); git(tool, when, 'commit', '-q', '--allow-empty', '-m', msg); return git(tool, when, 'rev-parse', 'HEAD'); };
  const v1 = commit('2026-11-01T00:00:00Z', 'first: like inmessage', { 'old.py': '# from own/oldcode\nbareincode', 'bin.dat': Buffer.from('\0own/inbinary'), 'é "q"\n.txt': 'own/oddpath', 'big.txt': `${'x '.repeat(100_000)}own/atend` });
  git(tool, UNTIL, 'checkout', '-q', '-b', 'side'); commit('2026-11-02T00:00:00Z', 'on a branch\n\nbody has inbranch');
  git(tool, UNTIL, 'checkout', '-q', 'main'); fs.rmSync(path.join(tool, 'old.py'));
  const v2 = commit('2026-11-03T00:00:00Z', 'second', { 'new.py': 'own/newcode' });
  commit('2026-12-11T00:00:00Z', 'after: toolate', { 'late.py': 'own/latecode' });

  await check('the code is read at the given commits, whole, and each file once', () => {
    assert.equal(headAt(tool, UNTIL), v2);
    assert.throws(() => headAt(tool, '2026-01-01T00:00:00Z'), /no commit before/);
    const files = [...codeOf(tool, [v1, v2])];
    assert.deepEqual(files.map((f) => f.path).sort(), ['big.txt', 'new.py', 'old.py', 'é "q"\n.txt']);
    assert.equal(files.find((f) => f.path === 'big.txt')!.text.length, 200_009);
    assert.deepEqual(['big.txt', 'new.py'].map((p) => files.find((f) => f.path === p)!.commit), [v1, v2], 'the first commit that holds it');
  });

  // Names, one per place they are written in. `bareincode` is only a word in code; `nowhere` is in no place.
  const NAMES = ['oldcode', 'newcode', 'inmessage', 'inbranch', 'initem', 'incomment', 'inreview', 'oddpath', 'atend', 'incorpus', 'used', 'bareincode', 'inbinary', 'toolate', 'latecode', 'nowhere'];
  const DROPPED = NAMES.slice(0, 11);
  const src = path.join(tmp, 'src');
  const texts = { items: [[1, 0, '2026-11-01T00:00:00Z', 'the initem title']], comments: [[1, 7, '2026-11-01T00:00:00Z', 'incomment']], reviews: [[2, 8, '2026-11-01T00:00:00Z', 'inreview']] };
  /** Sources as a fetch leaves them, for candidates whose id `idOf` gives. */
  const sources = (dir: string, idOf: (name: string) => number, over: Partial<Sources> = {}): Sources => {
    fs.mkdirSync(dir, { recursive: true });
    const tools = Object.fromEntries(Object.keys(TOOLS).map((t, i) => {
      fs.cpSync(path.join(tool, '.git'), path.join(dir, `${t}.git`), { recursive: true });
      const text = (k: typeof TEXTS[number]) => (i ? '' : texts[k].map((e) => `${JSON.stringify(e)}\n`).join(''));
      for (const k of TEXTS) fs.writeFileSync(path.join(dir, `${t}.${k}.jsonl`), text(k));
      return [t, { repo: TOOLS[t], head: v2, at: v1, refs: refsOf(path.join(dir, `${t}.git`)), counts: { items: 1, comments: 1, reviews: 1 }, sha256: Object.fromEntries(TEXTS.map((k) => [k, sha256(text(k))])) as Sources['tools'][string]['sha256'] }];
    }));
    const s: Sources = { schema: SCHEMA, until: UNTIL, list: '', pins: '', tools, earlier: { files: {}, rows: [{ name: 'renamed/since', id: idOf('incorpus') }] }, used: { file: '', rows: [{ name: 'own/used', id: idOf('used') }] }, ...over };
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
    const hits = screen(src, s, rows), text = formatScreen(s, rows, hits), lines = text.trimEnd().split('\n');
    assert.deepEqual(summary(rows, hits), [
      'go kept 3 (37.5%), median 1400 stars and 500 KB', 'go dropped 5 (62.5%), median 600 stars and 500 KB: corpus 1, maintainer 0, owner/name 2, name 2',
      'python kept 2 (25.0%), median 1400 stars and 500 KB', 'python dropped 6 (75.0%), median 600 stars and 500 KB: corpus 0, maintainer 1, owner/name 2, name 3',
    ]);
    for (const l of summary(rows, hits)) assert.ok(lines.includes(`# ${l}`));
    for (const t of Object.values(s.tools)) assert.ok(text.includes(`code at ${t.at} and ${t.head}; refs ${t.refs}; 1 items ${t.sha256.items}`));
    const body = lines.filter((l) => !l.startsWith('#'));
    assert.equal(body.length, 12); assert.ok(body.every((l) => l.split('\t').length === 5), 'a file name with a newline breaks no row');
    assert.equal(lines.at(-1), '# end: 11 rows'); assert.match(text, /own__oddpath\towner\/name\tcodegraph@[0-9a-f]{12}:\? "q"\?\.txt/);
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
  const list = formatList('2026-12-01', pool), pins = 'X=1\n', used = 'own/used\n';
  const checkout = (name: string, over: Record<string, string | null> = {}) => {
    const origin = path.join(tmp, `${name}.origin`), dir = path.join(tmp, name);
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env }); spawnSync('git', ['clone', '-q', origin, dir], { env });
    git(dir, MERGED, 'checkout', '-q', '-B', 'main');
    write(dir, { [LIST]: list }); git(dir, MERGED, 'add', '-A'); git(dir, MERGED, 'commit', '-q', '-m', 'list');
    const sides = { commit: git(dir, MERGED, 'rev-parse', 'HEAD'), merged: MERGED, round, signature, randomness };
    write(dir, { [DRAW]: JSON.stringify({ schema: 'graph-assay/corpus-draw@1', chain: CHAIN.hash, list: sha256(list), sides, heldout: null }), 'pins.env': pins, [USED]: used, ...Object.fromEntries(EARLIER.map((f) => [f, `${f}\n`])) });
    for (const [f, t] of Object.entries(over)) if (t === null) fs.rmSync(path.join(dir, f)); else write(dir, { [f]: t });
    git(dir, MERGED, 'add', '-A'); git(dir, MERGED, 'commit', '-q', '-m', 'draw'); git(dir, MERGED, 'push', '-q', 'origin', 'HEAD:main');
    return dir;
  };
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
  const held = path.join(tmp, 'held'), good = { list: sha256(list), pins: sha256(pins), earlier: { files: Object.fromEntries(EARLIER.map((f) => [f, sha256(`${f}\n`)])), rows: [{ name: 'own/incorpus', id: NAMES.indexOf('incorpus') + 1 }] }, used: { file: sha256(used), rows: [{ name: 'own/used', id: NAMES.indexOf('used') + 1 }] } };
  const g = sources(held, () => 0, good);
  const other = (name: string, over: Partial<Sources>) => { const dir = path.join(tmp, name); fs.cpSync(held, dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'sources.json'), JSON.stringify({ ...g, ...over })); return dir; };

  await check('run screens the held-out side alone, writes the same bytes each time, and only once', () => {
    const a = checkout('a'), b = checkout('b');
    const r = run('run', held, '--root', a); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /python dropped 6 \(75\.0%\)/);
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
    refused(other('r1', { list: 'x' }), /another corpus\/draw\/candidates\.tsv/); refused(other('r2', { pins: 'x' }), /pins\.env changed/);
    refused(other('r3', { used: { file: 'x', rows: [] } }), /used\.txt changed/); refused(other('r4', { schema: 'x' }), /schema/);
    refused(other('r5', { earlier: { files: { ...good.earlier.files, [EARLIER[1]]: 'x' }, rows: [] } }), /earlier corpus file changed/);
    refused(other('r6', { tools: { codegraph: g.tools.codegraph } }), /four tools/); refused(path.join(tmp, 'none'), /sources\.json/);
    const shallow = path.join(tmp, 'shallow'); spawnSync('git', ['clone', '-q', '--depth', '1', `file://${path.join(tmp, 'refuse.origin')}`, shallow], { env });
    const r = run('run', held, '--root', shallow); assert.equal(r.status, 1); assert.match(r.stderr, /no full clone/);
  });
  await check('wrong arguments are a usage error', () => {
    for (const a of [[], ['run'], ['fetch', 'x'], ['run', 'x', '--side', 'both'], ['run', 'x', '--until', UNTIL], ['run', 'x', 'y'], ['fetch', 'x', '--until', UNTIL, '--at', 'nope=1'], ['fetch', 'x', '--until', UNTIL, '--at', 'codegraph'], ['fetch', 'x', '--until', UNTIL, '--at', 'codegraph=1', '--at', 'codegraph=2'], ['fetch', 'x', '--until', UNTIL, '--side', 'heldout']]) assert.equal(run(...a).status, 2, a.join(' '));
    const f = (...a: string[]) => { const r = run('fetch', ...a); assert.equal(r.status, 1); return r.stderr; };
    assert.match(f(path.join(tmp, 'n1'), '--until', UNTIL, '--at', 'codegraph=v1'), /--at is missing for code-graph-rag/);
    assert.match(f(path.join(tmp, 'n1'), '--until', '2999-01-01T00:00:00Z'), /a past time/);
    assert.match(f(held, '--until', UNTIL, ...Object.keys(TOOLS).flatMap((t) => ['--at', `${t}=v1`])), /is not empty/);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }

await check('the committed list of used repositories, once there is one, is valid', () => {
  if (fs.existsSync(path.join(root, USED))) parseUsed(fs.readFileSync(path.join(root, USED), 'utf8'));
});
console.log(`${n} checks passed`);
