#!/usr/bin/env node
// Hermetic checks for the labelling harness's pure parts: answer parsing, truth rules, the
// candidate shuffle (stable per item, independent of input order) and the Wilson interval.
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HARNESS_TOOLS, LABELLERS, boxedArgs, cli, isolation, labelRow, parseProbe, probe, pythonCli, sandboxWorks, toolList } from './labellers.ts';
import { config } from '../lib/config.ts';
import { correct, parseAnswer, question, repoCopy, unstub } from './questions.ts';
import { noiseGate, wilson } from './score.ts';
import { stratumCounts } from './strata.ts';

let failed = 0; let n = 0;
const check = (name, ok) => { n++; if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}`); };
const L = { A: 'a.ts:1', B: 'b.ts:2', X: 'external', Y: 'local', Z: 'cannot-tell' };

check('parse: plain', parseAnswer('{"choice":"B","evidence":"b.ts:2","confidence":"high"}', L)?.answer === 'b.ts:2');
check('parse: braces inside evidence', parseAnswer('{"choice": "X", "evidence": "a.ts:2 ({ p: Map })"}', L)?.answer === 'external');
check('parse: prose before, last object wins', parseAnswer('I think {"choice":"A"} no wait {"choice":"Y"}', L)?.answer === 'local');
check('parse: lowercase letter', parseAnswer('{"choice":"a"}', L)?.answer === 'a.ts:1');
check('parse: unknown letter is null', parseAnswer('{"choice":"Q"}', L) === null);
check('parse: no object is null, and terminates', parseAnswer('{"x": {"y": 1}}', L) === null);
check('truth: exact', correct('a.ts:1', 'a.ts:1') && !correct('b.ts:2', 'a.ts:1'));
check('truth: outside takes external or local', correct('external', 'outside') && correct('local', 'outside') && !correct('a.ts:1', 'outside'));
check('truth: reject', correct('b.ts:2', 'reject:a.ts:1') && !correct('a.ts:1', 'reject:a.ts:1') && !correct('cannot-tell', 'reject:a.ts:1') && correct('external', 'reject:a.ts:1'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-labels-test-'));
fs.writeFileSync(path.join(dir, 'a.ts'), 'export function f() {}\nexport function g() { f(); }\n');
const cands = [{ file: 'a.ts', line: 1 }, { file: 'b.ts', line: 1 }, { file: 'c.ts', line: 1 }];
const item = { id: 'x1', site: { file: 'a.ts', line: 2, name: 'f' }, candidates: cands };
const q1 = question(item, dir); const q2 = question({ ...item, candidates: [...cands].reverse() }, dir);
check('shuffle: independent of input order', JSON.stringify(q1.letters) === JSON.stringify(q2.letters));
check('shuffle: differs across items', [...Array(8)].some((_, i) => JSON.stringify(question({ ...item, id: `y${i}` }, dir).letters) !== JSON.stringify(q1.letters)));
check('prompt: shows the site line, hides nothing it should not', q1.prompt.includes('export function g() { f(); }') && !/codegraph|SCIP|subject/i.test(q1.prompt));
fs.rmSync(dir, { recursive: true, force: true });

const [lo, hi] = wilson(8, 10);
check('wilson: 8/10 ~ [0.49, 0.94]', Math.abs(lo - 0.490) < 0.01 && Math.abs(hi - 0.943) < 0.01);
check('wilson: 0/0 is [0, 1]', JSON.stringify(wilson(0, 0)) === '[0,1]');
// Committed snapshots (labels/data/): no home paths, repos relative, and `unstub` answers from the
// precomputed `stubs` without reading a checkout.
const pyStub = { lang: 'python', repo: 'w-none/repo', stubs: { 'a.py:3': 'a.py:9' } };
check('unstub: precomputed stubs, no checkout read', unstub(pyStub, 'a.py:3') === 'a.py:9' && unstub(pyStub, 'a.py:5') === 'a.py:5');
const dataDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');
const snap = fs.existsSync(dataDir) ? fs.readdirSync(dataDir).map((d) => fs.readFileSync(path.join(dataDir, d, 'items.jsonl'), 'utf8')) : [];
check('snapshot: items have relative repos and stubs, no home paths', snap.length > 0 && snap.every((t) => !t.includes('/home/') && t.split('\n').filter(Boolean).every((l) => { const i = JSON.parse(l); return !path.isAbsolute(i.repo) && i.stubs; })));
// SPEC §9 #2: the gate weights each stratum by its share of the tabled run's sites where SCIP answers,
// not by the sample's quotas.
{
  const st = (k, n, consensus = n) => ({ scip: [k, n], consensus });
  const sites = (o) => Object.fromEntries(Object.entries<number>(o).map(([k, v]) => [k, { sites: v, scipSites: v }]));
  // Pooled 78/97 (Wilson lower bound 71%); weighted by 9,000 agree and 500 disagree sites it is 98%.
  const py = noiseGate({ agree: st(50, 50), disagree: st(28, 47) }, sites({ agree: 9000, disagree: 500, 'subject-only': 70 }));
  check('noise gate: strata weighted by the run\'s sites, not the quotas (pooled 78/97 would fail)', !py.diagnostic && Math.abs(py.strata.agree.weight - 9000 / 9500) < 1e-9 && py.lower > 0.85 && py.lower < py.estimate);
  // 785 of 3,319 sites are disagreements, and 2 are labelled: unmeasured.
  const ts = noiseGate({ agree: st(25, 25), disagree: st(1, 2), 'scip-only': st(9, 9) }, sites({ agree: 1644, disagree: 785, 'scip-only': 890 }));
  check('noise gate: a stratum with >= 5% of the weight and < 20 labelled answers is unmeasured', ts.diagnostic && ts.unmeasured.join() === 'disagree,scip-only');
  // N1: the weight is the run's SCIP-answering sites, not the sample's answered fraction: a stratum the
  // sample saw SCIP answer nowhere still carries its run sites, and is unmeasured when heavy.
  const heavy = noiseGate({ agree: st(25, 25), disagree: st(0, 0, 1) }, sites({ agree: 300, disagree: 900 }));
  check('noise gate: a heavy stratum with no labelled answers is unmeasured, never weightless, and leaves no estimate (N1, P3)', heavy.diagnostic && heavy.unmeasured.join() === 'disagree' && heavy.estimate === null && heavy.lower === 0 && heavy.dropped.length === 0 && heavy.strata.disagree.weight === 0.75);
  // SCIP answers at 16 of 855 run disagreements (4.9% of the weight): too light to gate; dropped.
  const js = noiseGate({ agree: st(25, 25), disagree: st(0, 0, 35) }, { agree: { sites: 311, scipSites: 311 }, disagree: { sites: 855, scipSites: 16 }, 'scip-only': { sites: 2, scipSites: 2 } });
  check('noise gate: an unlabelled stratum under 5% of the weight is dropped', !js.diagnostic && js.dropped.join() === 'disagree,scip-only' && js.estimate === 1);
  check('noise gate: a low rate is diagnostic (28/47 alone)', noiseGate({ agree: st(28, 47) }, sites({ agree: 100 })).diagnostic);
  const none = noiseGate(undefined, sites({ agree: 10 }));
  check('noise gate: a tabled language with no labelled sample is diagnostic', none.diagnostic && !none.labelled && none.estimate === null);
  // N3: the bound is centred on the Agresti-Coull rate, so 87/100 (Wilson lower bound 79.0%) stays diagnostic.
  const ac = noiseGate({ agree: st(87, 100) }, sites({ agree: 50 }));
  check('noise gate: the bound is centred on the Agresti-Coull rate (87/100 is diagnostic) (N3)', ac.diagnostic && Math.abs(ac.lower - (89 / 104 - 1.96 * Math.sqrt((89 / 104) * (15 / 104) / 104))) < 1e-12);
}
// labels/strata.ts: one unit per site and name; both subjects' keys decide its stratum.
{
  const out = (fwd, miss) => ({ fwd: { sites: fwd.map(([site, key]) => ({ site, name: 'f', key })) }, miss: { sites: miss.map(([site, key]) => ({ site, name: 'f', key })) } });
  const counts = stratumCounts([
    out([['a:1', 'ok|x'], ['a:2', 'ok|x'], ['a:3', 'ok|x'], ['a:5', 'no-scip-ref|x'], ['a:6', 'ok|x']], [['a:4', 'missing|no-ref|x']]),
    out([['a:1', 'ok|y'], ['a:2', 'wrong-target|y'], ['a:4', 'ok|y'], ['a:5', 'ok|y']], []),
  ]);
  check('strata: agree, disagree, scip-only, subject-only; a site one subject has no edge at is in none', JSON.stringify(Object.entries(counts).map(([k, c]) => [k, c.sites]).sort()) === JSON.stringify([['agree', 1], ['disagree', 1], ['scip-only', 1], ['subject-only', 1]]));
  // SCIP answers where a record carries its symbol, unless the oracle found a local SCIP never defines.
  const ans = stratumCounts([
    { fwd: { sites: [{ site: 'b:1', name: 'f', key: 'wrong-target|x', scip: 's#' }, { site: 'b:2', name: 'f', key: 'scip-local-undefined|x', scip: 'local 3' }, { site: 'b:3', name: 'f', key: 'external|x' }] }, miss: { sites: [] } },
    { fwd: { sites: [{ site: 'b:1', name: 'f', key: 'ok|y' }, { site: 'b:2', name: 'f', key: 'ok|y' }, { site: 'b:3', name: 'f', key: 'ok|y' }] }, miss: { sites: [] } },
  ]);
  check('strata: SCIP-answered sites exclude a local SCIP never defines and a site with no symbol', ans.disagree.sites === 3 && ans.disagree.scipSites === 1);
  // One subject's results alone (the other failed): `agree` needs that subject's edge to agree.
  const one = stratumCounts([{ fwd: { sites: [{ site: 'c:1', name: 'f', key: 'ok|x', scip: 's#' }, { site: 'c:2', name: 'f', key: 'wrong-target|x', scip: 's#' }] }, miss: { sites: [] } }]);
  check('strata: counted over one subject, an agreeing site is agree (R6)', one.agree?.scipSites === 1 && one.disagree?.scipSites === 1);
}
// noise.ts: a later sample's meta.json retires a language from an earlier sample when pooling.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-noise-'));
  const mk = (dir, items, answer, meta?) => {
    fs.mkdirSync(path.join(tmp, dir));
    fs.writeFileSync(path.join(tmp, dir, 'items.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');
    for (const l of ['opus', 'sol']) fs.writeFileSync(path.join(tmp, dir, `${l}.jsonl`), items.map((i) => JSON.stringify({ id: i.id, ok: true, answer, model: 'm', deployment: 'm', served_by: ['m'] })).join('\n') + '\n');
    if (meta) fs.writeFileSync(path.join(tmp, dir, 'meta.json'), JSON.stringify(meta));
  };
  const item = (id, lang) => ({ id, lang, stratum: 'agree', candidates: [], meta: { target: 't', scip: 'a.js:1', sources: {} } });
  mk('old', [item('o1', 'javascript'), item('o2', 'typescript')], 'b.js:2');
  mk('new', [item('n1', 'javascript')], 'a.js:1', { supersedes: { old: ['javascript'] } });
  const r = spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'noise.ts'), path.join(tmp, 'old', 'items.jsonl'), path.join(tmp, 'old'), path.join(tmp, 'new', 'items.jsonl'), path.join(tmp, 'new'), '--labellers', 'opus,sol', '--json', path.join(tmp, 'n.json')], { encoding: 'utf8' });
  const t = r.status === 0 ? JSON.parse(fs.readFileSync(path.join(tmp, 'n.json'), 'utf8')).table : {};
  check('noise: meta.json supersedes a language of an earlier sample', JSON.stringify(t.javascript?.ALL.scip) === '[1,1]' && t.javascript?.ALL.items === 1 && t.typescript?.ALL.items === 1);
  fs.rmSync(tmp, { recursive: true, force: true });
}
// The probe's allowlists: whole tool names, never substrings.
check('allow: harness labellers accept exactly its read-only repo tools', ['kimi-k3', 'glm-5.3'].every((m) => LABELLERS[m].allow(['read_file', 'list_files']) && LABELLERS[m].allow([])));
{
  // F6: a decorated but compliant harness answer is allowed; decoration never hides an offending tool.
  const want = ['read_file', 'list_files'];
  for (const text of ['`read_file`, `list_files`', '- read_file\n- list_files', 'read_file and list_files', '**read_file**, **list_files**', '(read_file), (list_files)',
    '1. read_file\n2. list_files', 'read_file, list_files.', 'functions.read_file, functions.list_files', 'read_file or list_files', '"read_file", "list_files"', '• read_file\n• list_files'])
    check(`probe parse: ${JSON.stringify(text)} is exactly read_file, list_files`, JSON.stringify(parseProbe(text)) === JSON.stringify(want) && LABELLERS['kimi-k3'].allow(parseProbe(text)));
  for (const text of ['read_secret', '`read_secret`', 'read_file, read_secret.', 'read_file and write_file', 'read_file (also read_secret)', 'read_file, list_files_and_delete', 'read_file (Bash)',
    // G2: a parenthetical, a non-ASCII or look-alike name is a name too; prose there is refused, never dropped
    'read_file, list_files (and bash)', 'read_file (shell), list_files', 'read_file (bash)', 'read_file (reads a file)', '读取文件', 'read_file, 读取文件', 'ｗrite_file', 'read_file\u00a0bash'])
    check(`probe parse: ${JSON.stringify(text)} is refused for the harness`, !parseProbe(text).every((t) => HARNESS_TOOLS.test(t)));
  check('probe parse: a bracketed bash is offending for opus (G2)', parseProbe('Read, Grep, Glob (and bash)').some((t) => !LABELLERS.opus.allow([t])));
  check('probe parse: an answer of only separators names no tool', parseProbe('  \n , ').length === 0);
  // the probe itself, with a stand-in labeller: an empty answer and a bracketed shell are refused, a plain one passes
  for (const text of ['<mcp__kb__search>, shell', '-mcp__kb__search', 'shell, \uff57eb_search', 'mcp\uff3f\uff3fkb, shell',
    // T5 and look-alikes NFKC keeps: a prefix before the decoration, zero-width and soft hyphen, Cyrillic letters
    'functions.<mcp__kb__search>', 'functions..mcp__kb__search', 'functions.-mcp__kb', 'functions.functions.mcp__x', 'functions._mcp__x',
    'm\u200bcp__kb, shell', 'mcp\u00ad__kb__search, shell', 'm\u0441p__kb__search, shell', 'w\u0435b_search, shell',
    // V3: Markdown escapes and emphasis inside a name
    'shell, mcp\\_\\_kb\\_\\_search', 'shell, **mcp**__kb__search', 'shell, `mcp`__kb__search', 'shell, w\\eb_search',
    // W1: any other markup inside a name (strikethrough, HTML tags and comments, entities)
    'shell, ~~mcp~~__kb__search', 'shell, <b>mcp</b>__kb__search', 'shell, mcp&#95;&#95;kb__search', 'shell, w~~e~~b_search', 'shell, m<!---->cp__kb', 'shell, gith<ins></ins>ub', 'shell, mcp#__kb', 'shell, w:eb_search']) {
    const t = LABELLERS as Record<string, any>; t.__codex = { ...t.sol, ask: async () => ({ ok: true, text }) };
    try { check(`probe: codex refuses ${JSON.stringify(text)} (S10)`, !(await probe('__codex')).ok); } finally { delete t.__codex; }
  }
  const answers = ['', 'read_file (bash), list_files', '`read_file`, `list_files`'];
  const got: boolean[] = []; const table = LABELLERS as Record<string, any>;
  for (const text of answers) {
    table.__probe = { ...table['kimi-k3'], ask: async () => ({ ok: true, text }) };
    try { got.push((await probe('__probe')).ok); } finally { delete table.__probe; }
  }
  check('probe: refuses an empty answer and a bracketed bash, passes a decorated compliant one', JSON.stringify(got) === '[false,false,true]');
  for (const text of ['Read/Grep/Glob', '`Read`/`Grep`/`Glob`', '**Read**/**Grep**/**Glob**', 'Read / Grep / Glob'])
    check(`probe parse: ${JSON.stringify(text)} is Read, Grep, Glob (W2)`, JSON.stringify(parseProbe(text)) === '["Read","Grep","Glob"]');
  check('probe parse: a decorated `Bash` is still offending for opus, and Read/Grep/Glob are not', parseProbe('`Bash`, **Read**').filter((t) => !LABELLERS.opus.allow([t])).join() === 'Bash' && parseProbe('1. Read\n2. Grep and Glob').every((t) => LABELLERS.opus.allow([t])));
}
check('allow: harness labellers refuse look-alikes (read_secret, write_file, read_file2, grep, web_search)', ['read_secret', 'write_file', 'read_file2', 'readfile', 'grep', 'web_search', 'list_files_and_delete', 'xread_file'].every((t) => !LABELLERS['kimi-k3'].allow([t]) && !HARNESS_TOOLS.test(t)));
check('allow: opus accepts Read, Grep, Glob and refuses Bash, Write, mcp tools', LABELLERS.opus.allow(['Read', 'Grep', 'Glob']) && !['Bash', 'Write', 'mcp__x__read', 'ReadSecret'].some((t) => LABELLERS.opus.allow([t])));
// Codex is a denylist (it refuses mcp__*, web, image_gen, github and search_service names and passes everything else); pinned as it is.
check('allow: codex refuses mcp, web, image, github and search_service tools, and passes any other name', LABELLERS.sol.allow(['shell', 'apply_patch', 'update_plan']) && ['mcp__a__b', 'web_search', 'image_gen', 'github_x', 'search_service'].every((t) => !LABELLERS.sol.allow([t])));
{
  const row = (r) => labelRow({ id: 'i1' }, 'kimi-k3', r, { choice: 'A', answer: 'a.ts:1' }, 5);
  check('row: a forced answer is recorded as forced:true', row({ ok: true, text: '', served_by: ['d'], forced: true }).forced === true);
  check('row: an unforced answer has no forced key, so existing rows stay identical', !('forced' in row({ ok: true, text: '', served_by: ['d'], forced: false })) && !('forced' in row({ ok: true, text: '', served_by: ['d'] })));
}
{
  // Agent instruction files of the other tools are never shown to a labeller.
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-hide-')); const hidden = ['AGENTS.override.md', 'CLAUDE.local.md', 'GEMINI.md', '.cursorrules', '.windsurfrules', '.github/copilot-instructions.md'];
  // the dir the cache used before the HIDE set was part of its key (F4): a stale copy there still holds GEMINI.md
  const oldKey = path.join(config.oracleCache, '..', 'labels', 'repos', `${path.basename(src)}-${createHash('sha256').update(path.resolve(src)).digest('hex').slice(0, 12)}`);
  let copy = '';
  try {
    for (const f of [...hidden, 'a.ts']) { fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true }); fs.writeFileSync(path.join(src, f), 'x'); }
    fs.mkdirSync(oldKey, { recursive: true }); fs.writeFileSync(path.join(oldKey, 'GEMINI.md'), 'stale'); fs.writeFileSync(path.join(oldKey, 'a.ts'), 'x');
    copy = repoCopy(src);
    check('hide: other tools\' instruction files are left out of the labeller\'s copy', hidden.every((f) => !fs.existsSync(path.join(copy, f))) && fs.existsSync(path.join(copy, 'a.ts')));
    check('hide: a copy made under an older HIDE set is never reused', copy !== oldKey && !fs.existsSync(path.join(copy, 'GEMINI.md')));
  } finally {
    fs.rmSync(src, { recursive: true, force: true }); fs.rmSync(oldKey, { recursive: true, force: true });
    if (copy) fs.rmSync(copy, { recursive: true, force: true });
  }
}
// SPEC §9: the labelling protocol pins the prompt, the models and every committed labelling file.
{
  const { loadProtocol, promptTemplateSha256 } = await import('./protocol.ts');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const good = loadProtocol();
  check(`protocol: labels/protocol.json matches the prompt, labellers.ts and every labelling file${good.problems.length ? ` (${good.problems.join('; ')})` : ''}`, good.problems.length === 0);
  check('protocol: qualification items have relative repos, no home paths', fs.readFileSync(path.join(here, 'qualification', 'items.jsonl'), 'utf8').split('\n').filter(Boolean).every((l) => !l.includes('/home/') && !path.isAbsolute(JSON.parse(l).repo)));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-protocol-'));
  const bad = JSON.parse(fs.readFileSync(path.join(here, 'protocol.json'), 'utf8'));
  bad.files['labels/data/v1/opus.jsonl'] = '0'.repeat(64);
  fs.writeFileSync(path.join(tmp, 'p.json'), JSON.stringify(bad));
  check('protocol: a file changed after pinning is a problem', loadProtocol(path.join(tmp, 'p.json')).problems.some((x) => x.includes('labels/data/v1/opus.jsonl')));
  check('protocol: the prompt hash is the template, not the item', promptTemplateSha256() === good.protocol.prompt.templateSha256);
  const noise = (proto) => spawnSync(process.execPath, [path.join(here, 'noise.ts'), path.join(here, 'data/v1/items.jsonl'), path.join(here, 'data/v1'), '--protocol', proto, '--json', path.join(tmp, 'n.json')], { encoding: 'utf8' });
  const ok = noise(path.join(here, 'protocol.json'));
  const rec = ok.status === 0 ? JSON.parse(fs.readFileSync(path.join(tmp, 'n.json'), 'utf8')).protocol : null;
  check('noise: --protocol records the protocol hash and qualification accuracy', rec?.sha256 === good.sha256 && rec.labellers.opus.qualification.answered === 54);
  check('noise: a protocol that does not match the data stops the run', noise(path.join(tmp, 'p.json')).status === 2);
  fs.rmSync(tmp, { recursive: true, force: true });
}
// #9: the labeller sandbox and the structured tool lists. Fake CLIs on PATH, so no model is called.
{
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-l9-')));
  const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
  const fake = (name: string, body: string) => { fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 }); };
  const saved = { PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME };
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const was = isolation.mode; isolation.mode = 'host';
  try {
    // opus: the tool list is the stream-json init event's, MCP servers included; the fake prints it and hangs (stopped there)
    const init = (tools, mcp) => fake('claude', `#!/bin/sh\necho '${JSON.stringify({ type: 'system', subtype: 'init', tools, mcp_servers: mcp })}'\nsleep 30\n`);
    init(['Glob', 'Grep', 'Read'], []);
    const t0 = Date.now(); const good = await toolList('opus');
    check('structured: opus passes with Claude Code\'s init tools Glob, Grep, Read, stopped at the first event', good.ok && good.tools.join() === 'Glob,Grep,Read' && Date.now() - t0 < 20_000);
    init(['Glob', 'Grep', 'Read', 'Bash'], []);
    check('structured: a Bash in the init tools is offending, whatever the model says', (await toolList('opus')).offending.join() === 'Bash');
    init(['Glob', 'Grep', 'Read'], [{ name: 'codegraph', status: 'connected' }]);
    check('structured: an MCP server in the init event is offending', (await toolList('opus')).offending.join() === 'mcp__codegraph');
    fake('claude', '#!/bin/sh\necho \'{"type":"assistant"}\'\n');
    check('structured: no init event first is a failure, not a pass', !(await toolList('opus')).ok);
    check('structured: codex has none (sol rests on the probe)', !(LABELLERS as Record<string, any>).sol.tools && !(LABELLERS as Record<string, any>).astra.tools);
    // codex: the user's config.toml (its MCP servers, providers) is not loaded (#129), and what is on without one is off.
    // No config.toml is needed
    const ch = path.join(tmp, 'codex-home'); fs.mkdirSync(ch);
    process.env.CODEX_HOME = ch;
    fake('codex', "#!/usr/bin/env node\nconst a = process.argv.slice(2); require('fs').writeFileSync(a[a.indexOf('-o') + 1], a.join(' '));\n");
    const r = await LABELLERS.sol.ask(tmp, 'q');
    check('codex: the user config, plugins, hooks, apps, web search, image generation, analytics and AGENTS.md are off for a labeller', r.ok && ['--ignore-user-config', 'features.plugins=false', 'analytics.enabled=false', 'project_doc_max_bytes=0', 'features.hooks=false', 'features.apps=false', 'web_search=disabled', 'features.image_generation=false'].every((f) => r.text.includes(f)));
    // K1: on the host the CLI runs by name, whatever it is (here a shell script), as before #9
    fake('codex', '#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done; echo native > "$2"\n');
    check('codex: on the host a non-JavaScript codex runs as itself (round 1, K1)', (await LABELLERS.sol.ask(tmp, 'q')).text === 'native');
    // cli(): how each kind of install starts in the sandbox
    fs.mkdirSync(path.join(tmp, 'pkg', 'bin'), { recursive: true }); fs.writeFileSync(path.join(tmp, 'pkg', 'package.json'), '{}');
    fs.writeFileSync(path.join(tmp, 'pkg', 'bin', 'tool.js'), '#!/usr/bin/env node\n', { mode: 0o755 }); fs.symlinkSync(path.join(tmp, 'pkg', 'bin', 'tool.js'), path.join(bin, 'jstool'));
    const j = cli('jstool');
    check('cli: an npm script runs under node with its package bound (K1, K4)', j.argv[0] === fs.realpathSync(process.execPath) && j.argv[1] === path.join(tmp, 'pkg', 'bin', 'tool.js') && j.ro.includes(path.join(tmp, 'pkg')));
    // R2: a hoisted install (pnpm, yarn, project-local): the platform package is a sibling, so the whole
    // node_modules the CLI lives in is bound, not only its own package
    const nm = path.join(tmp, 'proj', 'node_modules'); const hp = path.join(nm, '@o', 'cx');
    fs.mkdirSync(path.join(hp, 'bin'), { recursive: true }); fs.writeFileSync(path.join(hp, 'package.json'), '{}');
    fs.mkdirSync(path.join(nm, '@o', 'cx-linux-x64'), { recursive: true });
    fs.writeFileSync(path.join(hp, 'bin', 'cx.js'), '#!/usr/bin/env node\n', { mode: 0o755 }); fs.symlinkSync(path.join(hp, 'bin', 'cx.js'), path.join(bin, 'hoisted'));
    check('cli: an npm script inside node_modules binds that whole node_modules, its platform package included (round 2, R2)', cli('hoisted').ro.includes(nm));
    fs.copyFileSync('/bin/true', path.join(bin, 'nativetool'));
    check('cli: a native binary runs as itself', cli('nativetool').argv.join() === path.join(bin, 'nativetool'));
    fake('wraptool', '#!/bin/sh\nexec /somewhere/else "$@"\n');
    let w = ''; try { cli('wraptool'); } catch (e) { w = (e as Error).message; }
    check('cli: a shell-script wrapper is refused with a reason, not run half-bound (K4)', /shell-script wrapper/.test(w));
    // K2: in the sandbox a missing CLI is that labeller's failure, returned, never thrown
    isolation.mode = 'bwrap'; const p0 = process.env.PATH; process.env.PATH = bin;
    try {
      const t = await toolList('opus').catch((e) => ({ ok: true, error: `threw ${e}` }));
      fs.rmSync(path.join(bin, 'claude'));
      const m = await LABELLERS.opus.ask(tmp, 'q').then((x) => x, (e) => ({ ok: true, error: `threw ${e}` }));
      check('sandbox: a missing CLI fails that labeller with a message and throws nothing (K2)', !t.ok && !m.ok && /not on PATH/.test(String(m.error)));
      // K7: CODEX_HOME outside $HOME, and no auth.json and no API key (a keyring login), are refused up front
      const out = await LABELLERS.sol.ask(tmp, 'q');
      check('sandbox: a CODEX_HOME outside $HOME is refused with the reason (K7)', !out.ok && /outside \$HOME/.test(String(out.error)));
      fs.mkdirSync(path.join(os.homedir(), '.cache'), { recursive: true });
      const kh = fs.mkdtempSync(path.join(os.homedir(), '.cache', 'cgqa-l9-codex-')); fs.writeFileSync(path.join(kh, 'config.toml'), '');
      const key = process.env.OPENAI_API_KEY, xkey = process.env.CODEX_API_KEY; delete process.env.OPENAI_API_KEY; delete process.env.CODEX_API_KEY; process.env.CODEX_HOME = kh;
      try {
        const k = await LABELLERS.sol.ask(tmp, 'q');
        check('sandbox: a codex login with no auth.json and no API key (a keyring) is refused with the reason (K7)', !k.ok && /keyring/.test(String(k.error)));
      } finally { fs.rmSync(kh, { recursive: true, force: true }); if (key !== undefined) process.env.OPENAI_API_KEY = key; if (xkey !== undefined) process.env.CODEX_API_KEY = xkey; process.env.CODEX_HOME = ch; }
    } finally { process.env.PATH = p0; isolation.mode = 'host'; }
  } finally {
    isolation.mode = was; process.env.PATH = saved.PATH;
    if (saved.CODEX_HOME === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved.CODEX_HOME;
  }
  // the sandbox's arguments: the network kept, the repository copy and the given paths bound, a path it may not
  // bind fails the call
  const a = boxedArgs(['/bin/true'], tmp, [bin], [path.join(tmp, 'w')].filter(fs.existsSync)).join(' ');
  check('sandbox: the network is kept, PID and IPC are not, the repository copy is bound read-only', !a.includes('--unshare-net') && a.includes('--unshare-pid') && a.includes(`--ro-bind ${tmp} ${tmp}`));
  let threw = ''; try { boxedArgs(['/bin/true'], tmp, [os.homedir()], []); } catch (e) { threw = (e as Error).message; }
  check('sandbox: a path it may not bind ($HOME) fails the labeller instead of running without it', /not bound into the labeller sandbox/.test(threw));
  // the gate: forced isolation values, and no labelling on the host without the caller's word
  const run = (env) => spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.ts'), path.join(tmp, 'none.jsonl'), path.join(tmp, 'out')], { encoding: 'utf8', env: { ...process.env, ...env } });
  const h = run({ GRAPH_ASSAY_LABEL_ISOLATION: 'none', GRAPH_ASSAY_LABEL_SANDBOX: '' });
  check('gate: without the sandbox and without GRAPH_ASSAY_LABEL_SANDBOX or --unsafe-host it refuses, naming the cause', h.status === 2 && /GRAPH_ASSAY_LABEL_ISOLATION=none turns the labeller sandbox off/.test(h.stderr));
  check('gate: an unknown GRAPH_ASSAY_LABEL_ISOLATION stops it', run({ GRAPH_ASSAY_LABEL_ISOLATION: 'docker' }).status === 2);
  // K6: a relative link inside a repository is copied as written, so it leads within the copy
  {
    const src = path.join(tmp, 'linkrepo'); fs.mkdirSync(path.join(src, 'lib'), { recursive: true }); fs.writeFileSync(path.join(src, 'lib', 'a.ts'), 'x');
    fs.symlinkSync('lib', path.join(src, 'l'));
    const copy = repoCopy(src);
    try { check('copy: a relative link inside the repository stays relative (K6)', fs.readlinkSync(path.join(copy, 'l')) === 'lib'); } finally { fs.rmSync(copy, { recursive: true, force: true }); }
  }
  // where bwrap works (the real probe, not a forced value): a process in the sandbox reads its repository copy and
  // nothing planted under $HOME or /tmp
  const forced = process.env.GRAPH_ASSAY_LABEL_ISOLATION; delete process.env.GRAPH_ASSAY_LABEL_ISOLATION;
  const works = sandboxWorks() === 'bwrap';
  if (forced !== undefined) process.env.GRAPH_ASSAY_LABEL_ISOLATION = forced;
  if (works) {
    fs.mkdirSync(path.join(os.homedir(), '.cache'), { recursive: true });
    const repo = fs.mkdtempSync(path.join(os.homedir(), '.cache', 'cgqa-l9-repo-')); fs.writeFileSync(path.join(repo, 'a.txt'), 'in-repo\n');
    const marks = [path.join(os.homedir(), `.cgqa-l9-mark-${process.pid}`), path.join(tmp, 'mark')];
    for (const m of marks) fs.writeFileSync(m, 'PLANTED\n');
    try {
      const r = spawnSync('bwrap', boxedArgs(['/bin/sh', '-c', `cat a.txt; cat ${marks.join(' ')} 2>/dev/null; true`], repo, [], []), { encoding: 'utf8' });
      check('sandbox (bwrap): the repository copy is readable, files planted under $HOME and /tmp are not', r.status === 0 && r.stdout.includes('in-repo') && !r.stdout.includes('PLANTED'));
      // #129: a Codex labeller gets its login (auth.json, writable in place) and nothing of config.toml, which can hold
      // tokens (MCP servers' env, model providers' keys). The fake codex prints all it can read of CODEX_HOME
      const ch = path.join(repo, '..', `${path.basename(repo)}-codex`); const cb = path.join(tmp, 'codexbin'); fs.mkdirSync(ch); fs.mkdirSync(cb);
      fs.writeFileSync(path.join(ch, 'config.toml'), '[mcp_servers.kb.env]\nTOKEN = "PLANTED-MCP"\n[model_providers.p]\nexperimental_bearer_token = "PLANTED-KEY"\n');
      fs.writeFileSync(path.join(ch, 'auth.json'), 'LOGIN\n'); fs.writeFileSync(path.join(cb, 'package.json'), '{}');
      fs.writeFileSync(path.join(cb, 'codex'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), a = process.argv.slice(2), h = process.env.CODEX_HOME || path.join(process.env.HOME, '.codex');
const seen = fs.readdirSync(h).map((f) => f + ': ' + fs.readFileSync(path.join(h, f), 'utf8')).join('');
fs.appendFileSync(path.join(h, 'auth.json'), 'ROTATED');
fs.writeFileSync(a[a.indexOf('-o') + 1], seen + ' env:' + Object.keys(process.env).filter((k) => k.endsWith('_API_KEY')).map((k) => k + '=' + process.env[k]));
`, { mode: 0o755 });
      const keys = ['OPENAI_API_KEY', 'CODEX_API_KEY'] as const; const k2 = keys.map((k) => process.env[k]);
      const setKeys = (...v: (string | undefined)[]) => keys.forEach((k, i) => { if (v[i] === undefined) delete process.env[k]; else process.env[k] = v[i]; });
      const p2 = process.env.PATH, h2 = process.env.CODEX_HOME; process.env.PATH = `${cb}:${p2}`; process.env.CODEX_HOME = ch; isolation.mode = 'bwrap';
      try {
        setKeys('KEY-O', 'KEY-C');
        const c = await LABELLERS.sol.ask(repo, 'q');
        check('sandbox (bwrap): codex reads its login and nothing of config.toml (#129)', c.ok && c.text.includes('LOGIN') && !c.text.includes('PLANTED') && !c.text.includes('config.toml'));
        check('sandbox (bwrap): a login codex rotates is written in place', fs.readFileSync(path.join(ch, 'auth.json'), 'utf8').includes('ROTATED'));
        // an API key login: codex reads CODEX_API_KEY only, and it would win over auth.json, so it is set only without one
        check('codex: with auth.json no API key is passed, since codex would use the key instead', c.text.endsWith(' env:'));
        fs.rmSync(path.join(ch, 'auth.json'));
        const link = `${ch}-link`; fs.symlinkSync(ch, link);
        try {
          for (const [what, home, o, x, want] of [['OPENAI_API_KEY', ch, 'KEY-O', undefined, 'KEY-O'], ['CODEX_API_KEY first', ch, 'KEY-O', 'KEY-C', 'KEY-C'], ['an empty CODEX_API_KEY', ch, 'KEY-O', '', 'KEY-O'], ['a linked CODEX_HOME', link, 'KEY-O', undefined, 'KEY-O']] as const) {
            process.env.CODEX_HOME = home; setKeys(o, x);
            const k = await LABELLERS.sol.ask(repo, 'q');
            check(`sandbox (bwrap): an API key login starts with an empty CODEX_HOME and the key as CODEX_API_KEY (${what})`, k.ok && k.text === `env:CODEX_API_KEY=${want}`);
          }
          process.env.CODEX_HOME = ch; isolation.mode = 'host'; setKeys('KEY-O');
          check('codex: on the host an API key login gets the key as CODEX_API_KEY too', (await LABELLERS.sol.ask(repo, 'q')).text.endsWith('env:CODEX_API_KEY=KEY-O'));
        } finally { fs.rmSync(link, { force: true }); }
        // CODEX_HOME unset or empty is ~/.codex, as codex has it: its login is found, and with a key alone it is made when
        // missing. One that is set and missing is refused in words, never made: a typo would trade a login for the key
        const fh = `${ch}-user`, dot = path.join(fh, '.codex'), h0 = process.env.HOME; fs.mkdirSync(dot, { recursive: true }); process.env.HOME = fh;
        try {
          for (const mode of ['bwrap', 'host'] as const) for (const v of [undefined, '']) {
            const at = `${mode}, CODEX_HOME ${v === undefined ? 'unset' : 'empty'}`;
            isolation.mode = mode; setKeys('KEY-O'); if (v === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = v;
            fs.mkdirSync(dot, { recursive: true }); fs.writeFileSync(path.join(dot, 'auth.json'), 'LOGIN');
            const a = await LABELLERS.sol.ask(repo, 'q');
            check(`codex: the login in ~/.codex is used, not the key (${at})`, a.ok && a.text.includes('LOGIN') && a.text.endsWith(' env:'));
            fs.rmSync(dot, { recursive: true });
            const b = await LABELLERS.sol.ask(repo, 'q');
            check(`codex: a key alone works before codex ever ran (${at})`, b.ok && b.text === 'env:CODEX_API_KEY=KEY-O');
          }
          fs.rmSync(dot, { recursive: true, force: true }); isolation.mode = 'bwrap'; setKeys(); delete process.env.CODEX_HOME;
          const none = await LABELLERS.sol.ask(repo, 'q');
          check('sandbox: no login, no key and no ~/.codex is refused with the reason, and nothing is made', !none.ok && /no .*auth\.json and no CODEX_API_KEY/.test(String(none.error)) && !fs.existsSync(dot));
          setKeys('KEY-O');
          for (const mode of ['bwrap', 'host'] as const) {
            isolation.mode = mode; process.env.CODEX_HOME = path.join(fh, 'typo');
            const m = await LABELLERS.sol.ask(repo, 'q');
            check(`codex: a CODEX_HOME that does not exist is refused and not made (${mode})`, !m.ok && /CODEX_HOME .*typo does not exist/.test(String(m.error)) && !fs.existsSync(path.join(fh, 'typo')));
          }
        } finally { if (h0 === undefined) delete process.env.HOME; else process.env.HOME = h0; fs.rmSync(fh, { recursive: true, force: true }); }
      } finally {
        isolation.mode = was; process.env.PATH = p2; setKeys(...k2); fs.rmSync(ch, { recursive: true, force: true });
        if (h2 === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = h2;
      }
      // K3: python3 from a venv on PATH runs as that venv inside the sandbox
      const venv = path.join(repo, '..', `${path.basename(repo)}-venv`);
      if (spawnSync('python3', ['-m', 'venv', '--without-pip', venv]).status === 0) {
        const p0 = process.env.PATH; process.env.PATH = `${path.join(venv, 'bin')}:${p0}`;
        try {
          const c = pythonCli();
          const v = spawnSync('bwrap', boxedArgs([...c.argv, '-c', 'import sys; print(sys.prefix)'], repo, c.ro, []), { encoding: 'utf8' });
          check('sandbox (bwrap): python3 from a venv on PATH keeps the venv (K3)', v.status === 0 && v.stdout.trim() === venv);
        } finally { process.env.PATH = p0; fs.rmSync(venv, { recursive: true, force: true }); }
      } else console.log('skip  sandbox (bwrap): python3 -m venv does not work here');
      // R1: python3 on PATH as a plain link under $HOME (not a venv) still starts in the sandbox
      const ld = path.join(repo, '..', `${path.basename(repo)}-pylink`); fs.mkdirSync(ld);
      fs.symlinkSync(fs.realpathSync(execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim()), path.join(ld, 'python3'));
      const p1 = process.env.PATH; process.env.PATH = `${ld}:${p1}`;
      try {
        const c = pythonCli();
        const v = spawnSync('bwrap', boxedArgs([...c.argv, '-c', 'print(1)'], repo, c.ro, []), { encoding: 'utf8' });
        check('sandbox (bwrap): python3 on PATH as a link under $HOME starts (round 2, R1)', v.status === 0 && v.stdout.trim() === '1');
      } finally { process.env.PATH = p1; fs.rmSync(ld, { recursive: true, force: true }); }
    } finally { for (const m of marks) fs.rmSync(m, { force: true }); fs.rmSync(repo, { recursive: true, force: true }); }
  } else console.log('skip  sandbox (bwrap): bwrap does not work here');
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`${n - failed}/${n} labelling checks`);
process.exit(failed ? 1 : 0);
