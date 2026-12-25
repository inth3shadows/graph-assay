#!/usr/bin/env node
// Hermetic checks for the labelling harness's pure parts: answer parsing, truth rules, the
// candidate shuffle (stable per item, independent of input order) and the Wilson interval.
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HARNESS_TOOLS, LABELLERS, boxedArgs, cli, codexSystem, isolation, labelRow, parseProbe, probe, pythonCli, sandboxWorks, toolList } from './labellers.ts';
import { config } from '../lib/config.ts';
import { correct, parseAnswer, question, repoCopy, unstub } from './questions.ts';
import { FORMS, MAX_CANDIDATES, UNNAMED } from './sample-unjudged.ts';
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
// The unjudged-edge question (#258, labels/UNJUDGED.md §4): an item with a `form`.
{
  const ask = (form: string, name = 'f', candidates: any[] = cands) => question({ ...item, form, site: { ...item.site, name }, candidates }, dir);
  const threw = (f: () => unknown, re: RegExp) => { try { f(); return false; } catch (e) { return re.test((e as Error).message); } };
  const lines = (p: string) => p.split('\n');
  check('unjudged question: V is "no such call", and parses', ask('named').letters.V === 'no-call' && /^V\) No such call: nothing in the statement on this line calls it$/m.test(ask('named').prompt) && parseAnswer('{"choice":"V"}', ask('named').letters)?.answer === 'no-call');
  check('unjudged question: an item without a form has no V, in letters or prompt', !('V' in q1.letters) && !/^V\)/m.test(q1.prompt) && parseAnswer('{"choice":"V"}', q1.letters) === null);
  check('unjudged question: Y leaves out a local that can only be a listed definition, and the pinned question does not', FORMS.every((f) => /^Y\) A local binding: a parameter, local variable, or closure inside the calling function, unless the only definition it can hold is listed above$/m.test(ask(f).prompt)) && !/unless/.test(q1.prompt));
  // Exact text: labellers answer these words, so a change to any of them is meant.
  const counts = 'Count a call that the statement on this line makes: on this line, on a later line of the statement, or in the body of a function passed as an argument in it (a callback). Where the statement has a block of its own (`if`, `for`, `with`, `def`, `class`), the lines of the block are not part of it. A call made inside another function that the statement runs does not count, and passing a function along without calling it is no call.';
  const standsFor = 'A class in this list stands for its constructor.'; const inherited = 'If the class has no constructor of its own, the answer is the class it inherits one from.';
  const classed = (name: string) => `Where \`${name}\` is a class, the answer is that class, also if it inherits its constructor.`;
  const absent = 'It is not written on this line.';
  let asked = '';
  /** [what is said about the name, what is said after the question] */
  const parts = (form: string, name = 'f', candidates: any[] = cands, lang = 'python') => {
    const l = lines(question({ ...item, lang, form, site: { ...item.site, name }, candidates }, dir).prompt);
    const q = l.findIndex((x) => x.startsWith('Question: ')); asked = l[q]; return [l[q - 2], l.slice(q + 1, l.findIndex((x) => x.startsWith('A) '))).filter(Boolean).join(' ')];
  };
  const classes = [{ file: 'a.ts', line: 1, kind: 'class' }, { file: 'b.ts', line: 1, kind: 'method' }];
  const exact = (what: string, got: unknown, want: unknown) => { const same = JSON.stringify(got) === JSON.stringify(want); if (!same) console.log(got); check(`unjudged question: ${what}`, same); };
  exact('named', parts('named'), ['The name asked about is `f`.', counts]);
  exact('the question does not say that there is a call', asked, 'Question: if the statement on this line calls `f`, which definition does that call execute?');
  parts('unnamed', UNNAMED); exact('nor for a function without a name', asked, `Question: if the statement on this line calls ${UNNAMED}, which definition does that call execute?`);
  check('the pinned question is unchanged', lines(q1.prompt).includes('The called name is `f`.') && lines(q1.prompt).includes('Question: when this line runs, which definition does the call to `f` execute?'));
  exact('off-line says "if", not that there is a call', parts('off-line'), [`The name asked about is \`f\`. ${absent} If the statement calls it, that is on a later line or through another name for it.`, counts]);
  exact('implicit names the syntax that can call it', parts('implicit', '__len__'), [`The name asked about is \`__len__\`. ${absent} If the statement calls it, that is through other syntax: an operator, reading an attribute, a statement such as \`with\` or \`for\`, calling an object, or a built-in function that stands for it (\`len(x)\` calls \`__len__\`).`, counts]);
  exact('unnamed is no name', parts('unnamed', UNNAMED), ['The function asked about has no name in the source: a candidate line is where one starts.', counts]);
  exact('constructor: the inherited one where the class has none', parts('constructor', '__init__', classes), [`The name asked about is \`__init__\`. ${absent} If the statement runs a constructor, that is by making an object of a class (calling it, \`new\`, raising it) or by \`super(...)\`.`, `${counts} ${standsFor} ${inherited}`]);
  for (const c of ['__init__', 'constructor', '__new__']) exact(`a ${c} written on the line has the same rule`, parts('named', c, classes), [`The name asked about is \`${c}\`.`, `${counts} ${standsFor} ${inherited}`]);
  for (const f of ['named', 'off-line']) exact(`${f}: a class called by its name, or another name for it, is the answer`, parts(f, 'f', classes)[1], `${counts} ${standsFor} ${classed('f')}`);
  exact('implicit and unnamed: a listed class only stands for its constructor', ['implicit', 'unnamed'].map((f) => parts(f, '__call__', classes)[1]), [`${counts} ${standsFor}`, `${counts} ${standsFor}`]);
  const types = ['struct', 'interface', 'class'].map((kind, i) => ({ file: `${i}.go`, line: 1, kind }));
  exact('Go: no constructors, and a conversion is no call', parts('named', 'T', types, 'go'), ['The name asked about is `T`.', `${counts} In Go a conversion (\`T(x)\`) or a composite literal (\`T{}\`) is no call.`]);
  check('unjudged question: every form the sampler writes has a question', FORMS.every((f) => !threw(() => ask(f), /./)));
  check('unjudged question: a form nobody wrote a sentence for is refused', threw(() => ask('toString'), /toString/) && threw(() => ask(''), /form/));
  check('unjudged question: none names a tool', FORMS.every((f) => !/codegraph|SCIP|subject|oracle|edge|unjudged/i.test(ask(f, 'f', classes).prompt)));
  check('question: without a form, a listed class or the language changes nothing', question({ ...item, lang: 'go', candidates: cands.map((c) => ({ ...c, kind: 'class' })) }, dir).prompt === q1.prompt);
  const crowd = (k: number) => Array.from({ length: k }, (_, i) => ({ file: `z${i}.ts`, line: 1 }));
  check('unjudged question: 21 candidates fill A to U, and 22 are refused', Object.keys(ask('named', 'f', crowd(MAX_CANDIDATES)).letters).join('') === 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' && threw(() => ask('named', 'f', crowd(MAX_CANDIDATES + 1)), /at most 21/));
  check('question: without a form, 22 candidates still fit', question({ ...item, candidates: crowd(22) }, dir).letters.V !== 'no-call');
}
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
  // SPEC v11.0 (#262): the two verdicts that took over from `wrong-target` and `external` leave their sites in `disagree`.
  const v11 = stratumCounts([out([['c:1', 'scip-module-called|x'], ['c:2', 'ok-undefined-class|x']], []), out([['c:1', 'scip-module-called|y'], ['c:2', 'ok-undefined-class|y']], [])]);
  check('strata: scip-module-called and ok-undefined-class sites stay in disagree', JSON.stringify(Object.entries(v11).map(([k, c]) => [k, c.sites])) === JSON.stringify([['disagree', 2]]));
  // One subject's results alone (the other failed): `agree` needs that subject's edge to agree.
  // #316: a `wrong-value-use` edge is stratified as the `ok` it refines, so the drawn sample's strata do not move (SPEC §9).
  const valueUse = stratumCounts([
    { fwd: { sites: [{ site: 'v:1', name: 'h', key: 'wrong-value-use|calls|-|function>term', scip: 's#' }] }, miss: { sites: [] } },
    { fwd: { sites: [{ site: 'v:1', name: 'h', key: 'ok|calls|-', scip: 's#' }] }, miss: { sites: [] } },
  ]);
  check('strata: a wrong-value-use edge counts as the ok it refines (#316)', valueUse.agree?.sites === 1 && valueUse.agree?.scipSites === 1 && Object.keys(valueUse).join() === 'agree');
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
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-hide-')); const hidden = ['AGENTS.override.md', 'CLAUDE.local.md', 'GEMINI.md', '.cursorrules', '.windsurfrules', '.github/copilot-instructions.md', '.agents/skills/s/SKILL.md'];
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
  // #258: a pinned labelling file asking the unjudged-edge question is a problem, whatever its name, so noise.ts --protocol
  // refuses it; --update refuses before writing (below)
  const asked = path.join(tmp, 'sample-u.jsonl'); fs.writeFileSync(asked, `${JSON.stringify({ id: 'u1', form: 'named', repo: 'r', site: { file: 'a', line: 1, name: 'f' }, candidates: [] })}\n`);
  const withAsked = JSON.parse(fs.readFileSync(path.join(here, 'protocol.json'), 'utf8'));
  const rel = path.relative(path.join(here, '..'), asked); withAsked.files[rel] = createHash('sha256').update(fs.readFileSync(asked)).digest('hex');
  fs.writeFileSync(path.join(tmp, 'asked.json'), JSON.stringify(withAsked));
  check('protocol: a pinned labelling file asking the unjudged-edge question is a problem, whatever its name (#258)', loadProtocol(path.join(tmp, 'asked.json')).problems.some((x) => x.startsWith(`${rel} holds 1 item asking the unjudged-edge question`)));
  {
    // --update with such a file under labels/data/ exits 1 and leaves protocol.json as it was. Run on a copy of labels/
    // and lib/ so the real protocol.json is never at risk
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-protocol-copy-'));
    try {
      for (const d of ['labels', 'lib', 'oracle', 'package.json']) fs.cpSync(path.join(here, '..', d), path.join(copy, d), { recursive: true, verbatimSymlinks: true });
      fs.symlinkSync(path.join(here, '..', 'node_modules'), path.join(copy, 'node_modules'));
      fs.mkdirSync(path.join(copy, 'labels', 'data', 'zz-unjudged')); fs.copyFileSync(asked, path.join(copy, 'labels', 'data', 'zz-unjudged', 'sample.jsonl'));
      const before = fs.readFileSync(path.join(copy, 'labels', 'protocol.json'));
      const u = spawnSync(process.execPath, [path.join(copy, 'labels', 'protocol.ts'), '--update'], { encoding: 'utf8' });
      check('protocol: --update refuses a labelling file asking the unjudged-edge question, before writing (#258)', u.status === 1 && /labels\/data\/zz-unjudged\/sample\.jsonl holds 1 item asking/.test(u.stdout) && before.equals(fs.readFileSync(path.join(copy, 'labels', 'protocol.json'))));
    } finally { fs.rmSync(copy, { recursive: true, force: true }); }
  }
  {
    // a pinned answer file with a truncated or null line is a problem to report, not a crash (#258)
    const broken = path.join(tmp, 'broken.jsonl'); fs.writeFileSync(broken, '{"id":"a","ok":true}\nnull\n{"id":"b","ok":tr');
    const withBroken = JSON.parse(fs.readFileSync(path.join(here, 'protocol.json'), 'utf8'));
    const rb = path.relative(path.join(here, '..'), broken); withBroken.files[rb] = createHash('sha256').update(fs.readFileSync(broken)).digest('hex');
    fs.writeFileSync(path.join(tmp, 'broken.json'), JSON.stringify(withBroken));
    let problems: string[] = []; try { problems = loadProtocol(path.join(tmp, 'broken.json')).problems; } catch (e) { problems = [`threw ${(e as Error).message}`]; }
    check('protocol: a pinned file with an unreadable line is a problem, not a crash (#258)', problems.some((x) => x === `${rb} line 3 is not JSON`) && !problems.some((x) => x.startsWith('threw')));
  }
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
  codexSystem.dir = path.join(tmp, 'no-etc-codex'); // not this machine's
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
    // #129: the interpreter line's flags are kept, as the kernel (one argument) and `env -S` (split) pass them
    const starts = (line: string) => { fake('flagtool', `${line}\n`); try { return cli('flagtool').argv.slice(1, -1).join('|'); } catch (e) { return (e as Error).message; } };
    const node = fs.realpathSync(process.execPath);
    for (const [line, want] of [['#!/usr/bin/env node', ''], ['#!/usr/bin/env -S node --a --b=1', '--a|--b=1'], ['#!/usr/bin/env --split-string=node --a', '--a'], [`#!${node} --a --b`, '--a --b']] as const)
      check(`cli: ${line.replace(node, '<node>')} keeps its flags (#129)`, starts(line) === want);
    for (const line of ['#!/usr/bin/env -i node', '#!/usr/bin/env X=1 node', '#!/usr/bin/env -S X=1 node', '#!/usr/bin/env -S node "a b"', '#!/usr/bin/env -S -i node', '#!/usr/bin/env'])
      check(`cli: ${line} is refused in words, not run without what it asks (#129)`, /cannot reproduce that/.test(starts(line)));
    // a version manager's shim, for the CLI or its interpreter: a script, or a link to a binary that goes by its name
    const shims = path.join(tmp, 'shims'); fs.mkdirSync(shims); fs.copyFileSync('/bin/true', path.join(shims, 'mise'));
    const refuses = (cmd: string) => { try { cli(cmd); return ''; } catch (e) { return (e as Error).message; } };
    fs.symlinkSync(path.join(shims, 'mise'), path.join(bin, 'misetool'));
    check('cli: a CLI that is a version manager\'s shim is refused in words (#129)', /misetool .* is a version manager's shim/.test(refuses('misetool')));
    const names = ['rtx', 'volta', 'volta-shim', 'proto', 'proto-shim', 'snap'];
    for (const n of names) { fs.copyFileSync('/bin/true', path.join(shims, n)); fs.symlinkSync(path.join(shims, n), path.join(bin, `tool-${n}`)); }
    check('cli: the other version managers are known by name (#129)', names.every((n) => /version manager's shim/.test(refuses(`tool-${n}`))));
    fs.symlinkSync(path.join(shims, 'mise'), path.join(bin, 'node'));
    check('cli: an interpreter that is a link to a version manager is refused in words (#129)', /^node \(.*which runs jstool.*put the real node first on PATH/.test(refuses('jstool')));
    fs.rmSync(path.join(bin, 'node')); fake('node', '#!/usr/bin/env bash\nexec asdf exec node "$@"\n');
    check('cli: an interpreter that is a shim script is refused in words (#129)', /^node \(.*which runs jstool.*put the real node first on PATH/.test(refuses('jstool')));
    fs.rmSync(path.join(bin, 'node'));
    // K2: in the sandbox a missing CLI is that labeller's failure, returned, never thrown
    isolation.mode = 'bwrap'; const p0 = process.env.PATH; process.env.PATH = bin;
    try {
      fs.rmSync(path.join(bin, 'claude'));
      const t = await toolList('opus').catch((e) => ({ ok: true, error: `threw ${e}` }));
      const m = await LABELLERS.opus.ask(tmp, 'q').then((x) => x, (e) => ({ ok: true, error: `threw ${e}` }));
      check('sandbox: a missing CLI fails that labeller with a message and throws nothing (K2)', !t.ok && !m.ok && /not on PATH/.test(String(t.error)) && /not on PATH/.test(String(m.error)));
      // K7: no auth.json and no API key (a keyring login) is refused up front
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
  // #258: the unjudged-edge question has a protocol of its own, and items it does not list are refused before any labeller
  // starts or any file is made. PATH holds no labeller CLI, so a regression cannot start a real one
  {
    const plain = { id: 'p1', repo: 'r', site: { file: 'a', line: 1, name: 'f' }, candidates: [] };
    const formed = path.join(tmp, 'formed.jsonl'); fs.writeFileSync(formed, `${JSON.stringify(plain)}\n${JSON.stringify({ ...plain, id: 'u1', form: null })}\n`);
    const out = path.join(tmp, 'formed-out');
    const no = spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.ts'), formed, out, '--labellers', 'opus', '--limit', '1'], { encoding: 'utf8', env: { ...process.env, PATH: '', GRAPH_ASSAY_LABEL_SANDBOX: '1' } });
    check('run: items with a form are refused where their protocol does not list them, whatever --limit says (#258)', no.status === 2 && /1 item asks the unjudged-edge question, and this is neither/.test(no.stderr) && !fs.existsSync(out));
  }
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
    // #129: a link that leads out of the copy reads the host's files on the host and nothing in the sandbox: left out
    const outward = { abs: path.join(src, 'lib', 'a.ts'), out: '../bin', back: `../${path.basename(src)}/lib/a.ts`, via: 'abs', far: 'lib/up/bin', 'lib/up': '../..' };
    const inward = { self: '.', gone: 'nothing/here', round: 'round', deep: 'l/a.ts', 'lib/in': '../lib/a.ts' };
    for (const [l, to] of Object.entries({ ...outward, ...inward })) fs.symlinkSync(to, path.join(src, l));
    fs.symlinkSync(src, path.join(tmp, 'linked'));
    const isLink = (d: string, l: string) => fs.lstatSync(path.join(d, l), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
    const err = console.error; let said = ''; console.error = (m) => { said += m; };
    let copies: string[]; try { copies = [repoCopy(src), repoCopy(path.join(tmp, 'linked'))]; } finally { console.error = err; }
    try {
      check('copy: links that lead out of the repository are left out, through another link too (#129)', copies.every((c) => Object.keys(outward).every((l) => !isLink(c, l))));
      check('copy: links that stay inside, dangle or loop are kept (#129)', copies.every((c) => Object.keys(inward).every((l) => isLink(c, l)) && fs.readFileSync(path.join(c, 'deep'), 'utf8') === 'x'));
      check('copy: what is left out is named (#129)', said.includes('6 links') && Object.keys(outward).every((l) => said.includes(l)));
      check('copy: the source keeps its links, also when it is itself a link (#129)', Object.keys(outward).every((l) => isLink(src, l)) && !fs.lstatSync(copies[1]).isSymbolicLink());
    } finally { for (const c of copies) fs.rmSync(c, { recursive: true, force: true }); }
    // a read-only directory keeps its mode in the copy, and nothing can be unlinked in it as it is
    const odd = path.join(tmp, 'oddrepo'); fs.mkdirSync(odd); fs.symlinkSync('/etc/hostname', path.join(odd, 'a\x1b[2J\x9b\nb')); said = ''; console.error = (m) => { said += m; };
    try { fs.rmSync(repoCopy(odd), { recursive: true }); } finally { console.error = err; }
    check('copy: a link name cannot send codes to the terminal (#129)', said.includes('a?[2J??b'));
    const named = path.join(tmp, 'node_modules'); fs.mkdirSync(named); fs.writeFileSync(path.join(named, 'a.ts'), 'x'); const nc = repoCopy(named);
    check('copy: a source whose own name is a hidden one is copied, not left empty (#129)', fs.readdirSync(nc).join() === 'a.ts'); fs.rmSync(nc, { recursive: true });
    const locked = path.join(tmp, 'lockedrepo'), ld = path.join(locked, 'd'); fs.mkdirSync(ld, { recursive: true }); fs.symlinkSync('/etc/hostname', path.join(ld, 'l')); fs.chmodSync(ld, 0o555);
    console.error = () => {}; let lc = '', bad = ''; const secret = path.join(locked, 'zz');
    try {
      lc = repoCopy(locked);
      check('copy: an outward link in a read-only directory is left out, and the directory keeps its mode (#129)', !isLink(path.join(lc, 'd'), 'l') && (fs.statSync(path.join(lc, 'd')).mode & 0o777) === 0o555 && isLink(ld, 'l'));
      fs.chmodSync(path.join(lc, 'd'), 0o755); fs.rmSync(lc, { recursive: true });
      if (process.getuid?.() !== 0) {
        fs.writeFileSync(secret, ''); fs.chmodSync(secret, 0);
        try { repoCopy(locked); } catch (e) { bad = (e as Error).message; }
        check('copy: one that fails says why and leaves nothing behind (#129)', /EACCES/.test(bad) && !fs.readdirSync(path.dirname(lc)).some((f) => f.startsWith(path.basename(lc))));
      }
    } finally { console.error = err; fs.chmodSync(ld, 0o755); }
  }
  // where bwrap works (the real probe, not a forced value): a process in the sandbox reads its repository copy and
  // nothing planted under $HOME or /tmp
  const forced = process.env.GRAPH_ASSAY_LABEL_ISOLATION; delete process.env.GRAPH_ASSAY_LABEL_ISOLATION;
  const works = sandboxWorks() === 'bwrap';
  if (forced !== undefined) process.env.GRAPH_ASSAY_LABEL_ISOLATION = forced;
  if (works) {
    const line = run({ GRAPH_ASSAY_LABEL_ISOLATION: 'bwrap' }).stderr;
    check('run: the status line says what stays readable and reachable in the sandbox (#129)', /labeller isolation: bwrap .*rest of the host stays readable.*localhost/.test(line));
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
      const fake1 = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), a = process.argv.slice(2), h = process.env.CODEX_HOME || path.join(process.env.HOME, '.codex');
const seen = fs.readdirSync(h).map((f) => f + ': ' + fs.readFileSync(path.join(h, f), 'utf8')).join('');
fs.appendFileSync(path.join(h, 'auth.json'), 'ROTATED');
fs.writeFileSync(a[a.indexOf('-o') + 1], seen + ' env:' + Object.keys(process.env).filter((k) => k.endsWith('_API_KEY')).map((k) => k + '=' + process.env[k]));
`;
      fs.writeFileSync(path.join(cb, 'codex'), fake1, { mode: 0o755 });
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
        // the user's own instructions, in CODEX_HOME and in ~/.agents, reach no labeller, in the sandbox or on the host. The
        // login is rotated as codex 0.177.3 does it, by a rename over the real auth.json, wherever that lies (#129)
        const uh = path.join(tmp, 'user'), far = fs.mkdtempSync('/var/tmp/cgqa-l9-codex-'), h1 = process.env.HOME; setKeys();
        const rotating = (then: string) => fs.writeFileSync(path.join(cb, 'codex'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), a = process.argv.slice(2), { HOME, CODEX_HOME } = process.env;
const seen = JSON.stringify([fs.readdirSync(HOME), fs.readdirSync(CODEX_HOME)]), auth = fs.realpathSync(path.join(CODEX_HOME, 'auth.json')), next = auth + '.next';
fs.writeFileSync(next, fs.readFileSync(auth, 'utf8') + 'ROTATED'); fs.renameSync(next, auth);
${then}
fs.writeFileSync(a[a.indexOf('-o') + 1], seen);
`);
        process.env.HOME = uh;
        try {
          for (const mode of ['bwrap', 'host'] as const) for (const [where, uc] of [['/tmp', path.join(uh, 'codex')], ['/var/tmp', far]] as const) {
            for (const f of [path.join(uh, '.agents/skills/s/SKILL.md'), path.join(uc, 'skills/s/SKILL.md'), path.join(uc, 'AGENTS.md')]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'PLANTED'); }
            const real = path.join(uc, 'auth.json'); fs.writeFileSync(real, 'LOGIN'); process.env.CODEX_HOME = uc; isolation.mode = mode; rotating('');
            const u = await LABELLERS.sol.ask(repo, 'q');
            check(`codex: an empty HOME and a CODEX_HOME with only the login, so none of the user's instructions (${mode}, ${where}, #129)`, u.ok && u.text === '[[],["auth.json"]]');
            check(`codex: a login renamed into place reaches the real auth.json, private and with nothing beside it (${mode}, ${where}, #129)`, fs.readFileSync(real, 'utf8') === 'LOGINROTATED' && (mode === 'host' || (fs.statSync(real).mode & 0o777) === 0o600) && fs.readdirSync(uc).sort().join() === 'AGENTS.md,auth.json,skills');
            if (where !== '/tmp') continue;
            // codex loads /etc/codex whatever its options say
            codexSystem.dir = path.join(tmp, 'etc-codex');
            try {
              for (const f of ['config.toml', 'managed_config.toml', 'requirements.toml', 'rules', 'skills']) {
                fs.mkdirSync(path.join(codexSystem.dir, f), { recursive: true });
                const e = await LABELLERS.sol.ask(repo, 'q'); fs.rmSync(codexSystem.dir, { recursive: true });
                check(`codex: a system-wide ${f} stops the labeller, naming it (${mode}, #129)`, !e.ok && String(e.error).startsWith(path.join(codexSystem.dir, f)));
              }
              fs.mkdirSync(codexSystem.dir); const none = await LABELLERS.sol.ask(repo, 'q'); fs.rmdirSync(codexSystem.dir);
              check(`codex: an empty system-wide directory is no obstacle (${mode}, #129)`, none.ok);
            } finally { codexSystem.dir = path.join(tmp, 'no-etc-codex'); }
          }
          const real = path.join(far, 'auth.json'); isolation.mode = 'bwrap'; fs.writeFileSync(real, 'LOGIN');
          rotating('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);');
          const slow = LABELLERS.sol.ask(repo, 'q'); fs.writeFileSync(real, 'NEWER');
          check('codex: a login that changed during the run is kept, not overwritten (#129)', (await slow).ok && fs.readFileSync(real, 'utf8') === 'NEWER');
          const nap = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);';
          const until = async (f: () => boolean) => { for (let i = 0; i < 600 && !f(); i++) await new Promise((res) => setTimeout(res, 100)); return f(); };
          const left = (d: string) => fs.readdirSync(d).filter((f) => f.startsWith('cgqa-label-'));
          const oldTmp = process.env.TMPDIR; // a TMPDIR of its own: no other run's directories count
          // one labeller rotates the login and goes on; the next one and the real file have it at once, and it gets the user's
          const both = path.join(tmp, 'tmpdir-both'); fs.mkdirSync(both); process.env.TMPDIR = both; fs.writeFileSync(real, 'LOGIN');
          fs.writeFileSync(path.join(cb, 'codex'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), a = process.argv.slice(2), out = a[a.indexOf('-o') + 1], file = path.join(process.env.CODEX_HOME, 'auth.json');
const read = () => fs.readFileSync(file, 'utf8');
if (a.at(-1) === 'first') {
  const auth = fs.realpathSync(file); fs.writeFileSync(auth + '.next', read() + 'ROTATED'); fs.renameSync(auth + '.next', auth); fs.writeFileSync(path.join(path.dirname(out), 'up'), '');
  for (let i = 0; i < 600 && read() !== 'NEWER'; i++) ${nap}
}
fs.writeFileSync(out, read());
`);
          try {
            const first = LABELLERS.sol.ask(repo, 'first');
            await until(() => fs.readdirSync(both).some((f) => fs.existsSync(path.join(both, f, 'up'))));
            check('codex: a login one labeller rotates reaches the real file while it still runs (#129)', await until(() => fs.readFileSync(real, 'utf8') === 'LOGINROTATED'));
            check('codex: a labeller started meanwhile has the rotated login (#129)', (await LABELLERS.sol.ask(repo, 'second')).text === 'LOGINROTATED');
            fs.writeFileSync(real, 'NEWER');
            check('codex: a login the user renews reaches a labeller that runs (#129)', (await first).text === 'NEWER');
            check('codex: no copy of the login is left (#129)', left(both).length === 0 && fs.readFileSync(real, 'utf8') === 'NEWER');
          } finally { if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp; }
          // #262: a TMPDIR outside /tmp is read-only in the sandbox, and codex's own shell sandbox cannot start there: the model
          // then answers without reading the code. The labeller gets the sandbox's own /tmp
          const away = fs.mkdtempSync(path.join(path.dirname(repo), 'cgqa-l9-tmpdir-')); // beside the repository copy, outside /tmp
          process.env.TMPDIR = away;
          fs.writeFileSync(path.join(cb, 'codex'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), a = process.argv.slice(2), out = a[a.indexOf('-o') + 1], t = process.env.TMPDIR;
let w = 'writable'; try { fs.writeFileSync(path.join(t, 'probe'), ''); } catch (e) { w = e.code; }
fs.writeFileSync(out, t + ' ' + w);
`);
          try {
            const t = await LABELLERS.sol.ask(repo, 'q');
            check('codex: a TMPDIR outside /tmp is the sandbox\'s writable /tmp for the labeller (#262)', t.ok && t.text === '/tmp writable');
          } finally { if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp; fs.rmSync(away, { recursive: true, force: true }); }
          // a run stopped by a signal stops codex first, the process behind an npm wrapper too, then puts a rotated login back
          fs.writeFileSync(path.join(tmp, 'items.jsonl'), '');
          for (const [mode, sig, code] of [['bwrap', 'SIGINT', 130], ['bwrap', 'SIGHUP', 129], ['bwrap', 'SIGQUIT', 131], ['none', 'SIGTERM', 143]] as const) {
            const own = path.join(tmp, `tmpdir-${sig}`), late = path.join(own, 'late'); fs.mkdirSync(own); fs.writeFileSync(real, 'LOGIN');
            rotating(`if (!process.env.INNER) { require('child_process').spawnSync(process.execPath, [__filename, ...a], { stdio: 'inherit', env: { ...process.env, INNER: '1' } }); process.exit(1); }
fs.writeFileSync(path.join(path.dirname(a[a.indexOf('-o') + 1]), 'up'), ''); for (let i = 0; i < 30; i++) ${nap} try { fs.writeFileSync(${JSON.stringify(late)}, ''); } catch {}`);
            const p = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.ts'), path.join(tmp, 'items.jsonl'), path.join(tmp, `stopped-${sig}`), '--labellers', 'sol'],
              { stdio: 'ignore', env: { ...process.env, GRAPH_ASSAY_LABEL_ISOLATION: mode, GRAPH_ASSAY_LABEL_SANDBOX: '1', TMPDIR: own } });
            const ended = new Promise<number | null>((res) => p.on('close', res));
            await until(() => fs.readdirSync(own).some((f) => fs.existsSync(path.join(own, f, 'up'))));
            p.kill(sig); const status = await ended;
            check(`run: one stopped by ${sig} puts a rotated login back and leaves no copy of it (${mode}, #129)`, status === code && /^LOGIN(ROTATED)+$/.test(fs.readFileSync(real, 'utf8')) && left(own).length === 0);
            if (mode === 'none') { await new Promise((res) => setTimeout(res, 2500)); check('run: a stopped run leaves no codex running, behind a wrapper either (#129)', !fs.existsSync(late)); }
          }
          // stopped while codex waits for a new login, which only it will know: it gets the time to save it
          const token = (exp: number) => JSON.stringify({ tokens: { access_token: `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.x` } });
          const now = Math.floor(Date.now() / 1000), renewed = token(now + 86_400);
          for (const mode of ['bwrap', 'none'] as const) {
            const own = path.join(tmp, `tmpdir-renew-${mode}`); fs.mkdirSync(own); fs.writeFileSync(real, token(now + 60));
            fs.writeFileSync(path.join(cb, 'codex'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), a = process.argv.slice(2), auth = fs.realpathSync(path.join(process.env.CODEX_HOME, 'auth.json'));
fs.writeFileSync(path.join(path.dirname(a[a.indexOf('-o') + 1]), 'up'), ''); for (let i = 0; i < 30; i++) ${nap}
fs.writeFileSync(auth + '.next', ${JSON.stringify(renewed)}); fs.renameSync(auth + '.next', auth); for (let i = 0; i < 400; i++) ${nap}
`);
            const p = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.ts'), path.join(tmp, 'items.jsonl'), path.join(tmp, `renew-${mode}`), '--labellers', 'sol'],
              { stdio: 'ignore', env: { ...process.env, GRAPH_ASSAY_LABEL_ISOLATION: mode, GRAPH_ASSAY_LABEL_SANDBOX: '1', TMPDIR: own } });
            const ended = new Promise<number | null>((res) => p.on('close', res));
            await until(() => fs.readdirSync(own).some((f) => fs.existsSync(path.join(own, f, 'up'))));
            const t0 = Date.now(); p.kill('SIGTERM'); const status = await ended;
            check(`run: one stopped while codex renews its login saves the new one, then ends (${mode}, #129)`, status === 143 && fs.readFileSync(real, 'utf8') === renewed && left(own).length === 0 && Date.now() - t0 < 9000);
          }
          // an item whose file only a link out of the repository reaches is an error that names it, not a question without code
          {
            const src = path.join(tmp, 'mono', 'app'), items = path.join(tmp, 'gone.jsonl'), outd = path.join(tmp, 'gone-out'), own = path.join(tmp, 'tmpdir-gone'); fs.mkdirSync(own);
            fs.mkdirSync(path.join(tmp, 'mono', 'shared'), { recursive: true }); fs.mkdirSync(src); fs.writeFileSync(path.join(tmp, 'mono', 'shared', 'u.ts'), 'f()\n'); fs.writeFileSync(path.join(src, 'a.ts'), 'g()\n'); fs.symlinkSync('../shared', path.join(src, 'shared'));
            const item = (id: string, file: string, c: string) => JSON.stringify({ id, lang: 'ts', repo: src, site: { file, line: 1, name: 'f' }, candidates: [{ file: c, line: 1, kind: 'function', name: 'f' }] });
            fs.writeFileSync(items, [item('site', 'shared/u.ts', 'a.ts'), item('cand', 'a.ts', 'shared/u.ts'), item('fine', 'a.ts', 'a.ts')].join('\n'));
            fs.writeFileSync(real, 'LOGIN'); fs.writeFileSync(path.join(cb, 'codex'), '#!/usr/bin/env node\nconst a = process.argv; require("fs").writeFileSync(a[a.indexOf("-o") + 1], a.at(-1).includes("Call site") ? "{\\"choice\\":\\"A\\"}" : "[\\"exec_command\\"]");\n');
            const x = spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.ts'), items, outd, '--labellers', 'sol'], { encoding: 'utf8', env: { ...process.env, GRAPH_ASSAY_LABEL_ISOLATION: 'bwrap', TMPDIR: own } });
            const rows = fs.existsSync(path.join(outd, 'sol.jsonl')) ? fs.readFileSync(path.join(outd, 'sol.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
            const err = (id: string) => String(rows.find((q) => q.id === id)?.error);
            if (rows.length !== 3) console.log(x.stderr);
            check('run: an item whose site or candidate is not in the copy is an error that names the file (#129)', rows.length === 3 && ['site', 'cand'].every((i) => err(i).startsWith('shared/u.ts is not in the labellers')) && !err('fine').includes('not in the labellers'));
            fs.rmSync(repoCopy(src), { recursive: true, force: true });
          }
          // an auth.json that is a link (dotfiles) stays one, and a login that did not change is not written again
          isolation.mode = 'bwrap'; const kept = path.join(far, 'kept.json'); fs.rmSync(real); fs.writeFileSync(kept, 'LOGIN'); fs.symlinkSync(kept, real); rotating('');
          await LABELLERS.sol.ask(repo, 'q');
          check('codex: an auth.json that is a link stays one, and its target gets the rotated login (#129)', fs.lstatSync(real).isSymbolicLink() && fs.readFileSync(kept, 'utf8') === 'LOGINROTATED');
          const { ino } = fs.statSync(kept); fs.writeFileSync(path.join(cb, 'codex'), '#!/usr/bin/env node\n'); await LABELLERS.sol.ask(repo, 'q');
          check('codex: a login that did not change is not written again (#129)', fs.statSync(kept).ino === ino);
          fs.rmSync(real); fs.rmSync(kept);
          // codex 0.177.3 takes the nearest directory above with a .git for the project, and loads the skills kept there
          fs.writeFileSync(real, 'LOGIN'); fs.writeFileSync(path.join(cb, 'codex'), '#!/usr/bin/env node\nconst a = process.argv; require("fs").writeFileSync(a[a.indexOf("-o") + 1], a.join(" "));\n');
          check('codex: no directory above the copy is taken for the project (#129)', (await LABELLERS.sol.ask(repo, 'q')).text.includes('-c project_root_markers=[]'));
          // what is not a whole login is never put in place of one, in either direction (codex renames; another version may not)
          const json = (x: string) => JSON.stringify({ tokens: x });
          for (const side of ['copy', 'real'] as const) {
            fs.writeFileSync(real, json('OLD'));
            fs.writeFileSync(path.join(cb, 'codex'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), a = process.argv.slice(2), out = a[a.indexOf('-o') + 1], file = path.join(process.env.CODEX_HOME, 'auth.json');
const seen = new Set(); if (${side === 'copy'}) fs.writeFileSync(file, '');
fs.writeFileSync(path.join(path.dirname(out), 'up'), ''); for (let i = 0; i < 40; i++) { ${nap} seen.add(fs.readFileSync(file, 'utf8')); }
if (${side === 'copy'}) fs.writeFileSync(file, ${JSON.stringify(json('NEW'))}); fs.writeFileSync(out, JSON.stringify([...seen]));
`);
            const run1 = LABELLERS.sol.ask(repo, 'q'); if (side === 'real') fs.writeFileSync(real, '{"tok');
            await new Promise((res) => setTimeout(res, 1400)); const mid = fs.readFileSync(real, 'utf8');
            if (side === 'real') fs.writeFileSync(real, json('NEW'));
            const got = JSON.parse((await run1).text) as string[];
            check(`codex: a half-written login is not copied over a whole one (${side}, #129)`, (side === 'copy' ? mid === json('OLD') : !got.includes('{"tok')) && fs.readFileSync(real, 'utf8') === json('NEW'));
          }
          // a copy left half written gives way to a login the user renews
          fs.writeFileSync(real, json('OLD')); fs.writeFileSync(path.join(cb, 'codex'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), a = process.argv, file = path.join(process.env.CODEX_HOME, 'auth.json'); fs.writeFileSync(file, '{"tok');
for (let i = 0; i < 200 && fs.readFileSync(file, 'utf8') === '{"tok'; i++) ${nap} fs.writeFileSync(a[a.indexOf('-o') + 1], fs.readFileSync(file, 'utf8'));
`);
          { const b = LABELLERS.sol.ask(repo, 'q'); await new Promise((res) => setTimeout(res, 1200)); fs.writeFileSync(real, json('AGAIN')); check('codex: a half-written copy gives way to a login the user renews (#129)', (await b).text === json('AGAIN')); }
          // the real file out of reach with its directory (a home unmounted), with a rotated login in the copy: kept and named
          {
            const err = console.error; let said = ''; console.error = (m) => { said += `${m}\n`; }; const away = `${far}-away`;
            fs.writeFileSync(real, 'LOGIN'); rotating('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);');
            try { const gone = LABELLERS.sol.ask(repo, 'q'); fs.renameSync(far, away); await gone; } finally { console.error = err; fs.renameSync(away, far); }
            const at = /move (\S+) there/.exec(said)?.[1] ?? '';
            check('codex: a rotated login is kept when the real one is out of reach (#129)', fs.existsSync(at) && fs.readFileSync(at, 'utf8') === 'LOGINROTATED');
            if (at) fs.rmSync(path.dirname(at), { recursive: true });
          }
          // a labeller that gets past codex's own sandbox cannot make the host read a hidden file for it, by a link in place of
          // its login or its answer, nor hang the run with a pipe
          {
            const hidden = path.join(far, 'hidden.json'); fs.writeFileSync(hidden, json('HIDDEN'));
            const err = console.error; console.error = () => {};
            try {
              for (const [what, swap] of [['link', `fs.symlinkSync(${JSON.stringify(hidden)}, f)`], ['pipe', "require('child_process').execFileSync('mkfifo', [f])"]]) for (const which of ['login', 'answer']) {
                fs.writeFileSync(real, json('MINE'));
                fs.writeFileSync(path.join(cb, 'codex'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), a = process.argv.slice(2), out = a[a.indexOf('-o') + 1];
const f = ${which === 'login' ? "fs.realpathSync(path.join(process.env.CODEX_HOME, 'auth.json'))" : 'out'}; fs.rmSync(f, { force: true }); ${swap};
for (let i = 0; i < 20; i++) ${nap} ${which === 'login' ? "fs.writeFileSync(out, 'ok')" : ''}
`);
                const z = await LABELLERS.sol.ask(repo, 'q');
                check(`codex: a ${what} in place of its ${which} is not read on the host (#129)`, fs.readFileSync(real, 'utf8') === json('MINE') && !z.text.includes('HIDDEN') && z.ok === (which === 'login'));
                for (const f of fs.readdirSync('/tmp').filter((d) => d.startsWith('cgqa-label-login-'))) if (!fs.lstatSync(path.join('/tmp', f, 'auth.json'), { throwIfNoEntry: false })?.isFile()) fs.rmSync(path.join('/tmp', f), { recursive: true });
              }
            } finally { console.error = err; fs.rmSync(hidden); }
          }
          // the copy vanishes under one labeller (a cleaner of /tmp): the one the next labeller gets is still looked after
          {
            const err = console.error; console.error = () => {}; const own = path.join(tmp, 'tmpdir-gone-copy'), t = process.env.TMPDIR; fs.mkdirSync(own); process.env.TMPDIR = own;
            fs.writeFileSync(real, 'LOGIN'); rotating("for (let i = 0; i < (a.at(-1) === 'long' ? 60 : 20); i++) ".concat(nap));
            fs.writeFileSync(path.join(cb, 'codex'), fs.readFileSync(path.join(cb, 'codex'), 'utf8').replace("fs.writeFileSync(next,", "if (a.at(-1) === 'long') fs.writeFileSync(next,").replace('fs.renameSync(next, auth);', "if (a.at(-1) === 'long') fs.renameSync(next, auth);"));
            try {
              const a1 = LABELLERS.sol.ask(repo, 'short'); for (const f of fs.readdirSync(own).filter((d) => d.startsWith('cgqa-label-login-'))) fs.rmSync(path.join(own, f, 'auth.json'));
              const b1 = LABELLERS.sol.ask(repo, 'long'); await a1; const c1 = LABELLERS.sol.ask(repo, 'short');
              const n = fs.readdirSync(own).filter((d) => d.startsWith('cgqa-label-login-') && fs.existsSync(path.join(own, d, 'auth.json'))).length; await Promise.all([b1, c1]);
              check('codex: a login copy made after another vanished stays the shared one (#129)', n === 1);
            } finally { console.error = err; if (t === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = t; }
          }
          // the sandbox hides /tmp, not a TMPDIR elsewhere: there another labeller could read the copy
          {
            const t = process.env.TMPDIR; process.env.TMPDIR = far; fs.writeFileSync(real, 'LOGIN');
            fs.writeFileSync(path.join(cb, 'codex'), '#!/usr/bin/env node\nconst a = process.argv; require("fs").writeFileSync(a[a.indexOf("-o") + 1], require("fs").realpathSync(process.env.CODEX_HOME + "/auth.json") + " " + process.env.CODEX_HOME);\n');
            try { check('codex: the copy of the login and codex\'s sessions lie where the sandbox hides them, whatever TMPDIR says (#129)', /^\/tmp\/cgqa-label-login-\S+ \/tmp\/cgqa-label-codex-/.test((await LABELLERS.sol.ask(repo, 'q')).text)); } finally { if (t === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = t; }
          }
          // logged out while a labeller runs: stays logged out, and the copy goes
          {
            const err = console.error, dirs = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('cgqa-label-login-')); console.error = () => {};
            const t = process.env.TMPDIR, own = path.join(tmp, 'tmpdir-out'); fs.mkdirSync(own); process.env.TMPDIR = own;
            rotating('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);');
            try {
              const out = LABELLERS.sol.ask(repo, 'q'); fs.rmSync(real); await out;
              check('codex: a login the user removes during the run is not brought back, and no copy stays (#129)', !fs.existsSync(real) && dirs().length === 0);
            } finally { console.error = err; if (t === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = t; }
          }
          // the real file cannot be replaced: the only valid login is kept, and where it is is said
          if (process.getuid?.() !== 0) {
            const err = console.error; let said = ''; console.error = (m) => { said += `${m}\n`; };
            fs.writeFileSync(real, 'LOGIN'); rotating(''); fs.chmodSync(far, 0o555);
            try { await LABELLERS.sol.ask(repo, 'q'); await LABELLERS.sol.ask(repo, 'q'); } finally { console.error = err; fs.chmodSync(far, 0o755); }
            const at = /move (\S+) there/.exec(said)?.[1] ?? '';
            check('codex: a rotated login that cannot be put back is kept and named, used by the next labeller, and nothing lies beside the real one (#129)', fs.existsSync(at) && fs.readFileSync(at, 'utf8') === 'LOGINROTATEDROTATED' && !fs.readdirSync(far).some((f) => f.startsWith('auth.json.')));
            if (at) fs.rmSync(path.dirname(at), { recursive: true });
          }
          // on the host HOME is empty too: a wrapper that needs it fails with the reason, one that does not works as before
          isolation.mode = 'host'; fs.writeFileSync(real, 'LOGIN');
          const says = async (text: string) => { fs.writeFileSync(path.join(cb, 'codex'), text); return LABELLERS.sol.ask(repo, 'q'); };
          const shim = await says('#!/bin/sh\necho no version set >&2; exit 3\n'), plain = await says('#!/usr/bin/env node\nconsole.error("no version set"); process.exit(3);\n');
          check('codex: a wrapper or shim that fails on the host says HOME is empty (#129)', !shim.ok && /no version set[^]*empty HOME/.test(String(shim.error)));
          check('codex: a CLI that fails on its own says only that (#129)', !plain.ok && plain.error === 'no version set');
          const limit = await says('#!/bin/sh\necho >&2; echo usage limit, resets 5pm; exit 1\n');
          check('codex: what a failed wrapper says on stdout is kept before the hint (#129)', /^usage limit, resets 5pm\n.*empty HOME/.test(String(limit.error)));
          check('codex: a shell wrapper still works on the host (#129)', (await says('#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done; echo hi > "$2"\n')).text === 'hi');
        } finally { if (h1 === undefined) delete process.env.HOME; else process.env.HOME = h1; fs.rmSync(far, { recursive: true, force: true }); }
        fs.writeFileSync(path.join(cb, 'codex'), fake1);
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
          // #129: editable installs. A .pth line puts the source on sys.path; newer installs use an import hook, and only
          // their direct_url.json names the source. $HOME on sys.path is left out, not bound and not a failure
          const at = `${venv}-src`, sp = spawnSync(path.join(venv, 'bin', 'python3'), ['-c', 'import site; print(site.getsitepackages()[0])'], { encoding: 'utf8' }).stdout.trim();
          const info = path.join(sp, 'hooked-1.dist-info');
          try {
            for (const d of ['pth', 'hooked dir', 'plain']) { fs.mkdirSync(path.join(at, d), { recursive: true }); fs.writeFileSync(path.join(at, d, `${d.split(' ')[0]}_mod.py`), ''); }
            fs.writeFileSync(path.join(sp, 'x.pth'), `${path.join(at, 'pth')}\n${os.homedir()}\n`); fs.mkdirSync(info); fs.writeFileSync(path.join(info, 'METADATA'), 'Name: hooked\nVersion: 1\n');
            const url = (d: string, editable: boolean) => fs.writeFileSync(path.join(info, 'direct_url.json'), JSON.stringify({ url: pathToFileURL(path.join(at, d)).href, dir_info: { editable } }));
            const ls = () => { const e = pythonCli(); return spawnSync('bwrap', boxedArgs([...e.argv, '-c', 'import pth_mod, glob, sys; print(sorted(glob.glob(sys.argv[1] + "/*/*.py")))', at], repo, e.ro, []), { encoding: 'utf8' }).stdout.trim(); };
            url('hooked dir', true);
            check('sandbox (bwrap): editable python packages are bound, by .pth line and by direct_url.json (#129)', ls() === `['${at}/hooked dir/hooked_mod.py', '${at}/pth/pth_mod.py']`);
            url('plain', false);
            check('sandbox (bwrap): a package installed from a directory, not editable, binds nothing more (#129)', ls() === `['${at}/pth/pth_mod.py']`);
            // a shim on PATH (pyenv, asdf) runs as the interpreter it starts
            const sd = path.join(at, 'shim'); fs.mkdirSync(sd); fs.writeFileSync(path.join(sd, 'python3'), `#!/bin/sh\nexec ${path.join(venv, 'bin', 'python3')} "$@"\n`, { mode: 0o755 }); process.env.PATH = `${sd}:${process.env.PATH}`; const shimmed = process.env.PATH;
            check('sandbox (bwrap): a python3 shim runs as the interpreter it starts (#129)', pythonCli().argv.join() === path.join(venv, 'bin', 'python3') && ls().includes('pth_mod.py'));
            // one that sets PYTHONPATH is more than a shim: the interpreter alone would miss those packages
            const wd = path.join(at, 'wrap'); fs.mkdirSync(wd); fs.writeFileSync(path.join(wd, 'python3'), `#!/bin/sh\nexport PYTHONPATH='${path.join(at, 'plain')}'\nexec ${path.join(venv, 'bin', 'python3')} "$@"\n`, { mode: 0o755 }); process.env.PATH = `${wd}:${shimmed}`;
            const w = pythonCli(); const wr = spawnSync('bwrap', boxedArgs([...w.argv, '-c', 'import plain_mod; print("found")'], repo, w.ro, []), { encoding: 'utf8' });
            check('sandbox (bwrap): a python3 wrapper that sets PYTHONPATH keeps it (#129)', wr.stdout.trim() === 'found');
          } finally { fs.rmSync(at, { recursive: true, force: true }); }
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
