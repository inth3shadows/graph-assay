#!/usr/bin/env node
// Hermetic check of the next corpus's answer-track sampler (answers/sample-v5.ts, #224): who may be asked about, each exclusion
// of the "nobody calls F" group with a case that fails without it, the draw, and the hashes answers/PREREGISTRATION-v5.md records.
// The indexes are written here the way scip-python 0.6.8 and scip-go 0.2.8 write these programs: the misleading ones (one symbol for a name
// that two modules define, no relation for a generic interface) were first seen in real indexes of the same sources.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALLED, NOBODY, PER_STRATUM, SEED, drawRepo, pick, population, type Lang, type Population, type Subject } from './sample-v5.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-sample-v5-')));
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };

/** An occurrence: file, 1-based line, the word there, its symbol; a definition also has its first and last line. */
type Ref = [file: string, line: number, word: string, symbol: string];
type Def = [...Ref, from?: number, to?: number];
interface Case { files: Record<string, string>; defs: Def[]; refs?: Ref[]; related?: [string, string][]; exclude?: string[]; indexed?: string[] }

const git = (dir: string, ...args: string[]) => assert.equal(spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).status, 0, `git ${args[0]}`);
let made = 0;
/** Writes a case as a checkout and an index, and returns both paths. */
function build(c: Case, lang: Lang, dir = path.join(tmp, `c${made++}`)) {
  const repo = path.join(dir, 'repo');
  for (const [f, text] of Object.entries(c.files)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); }
  git(tmp, 'init', '-q', repo); git(repo, 'add', '-A');
  const at = (file: string, line: number, word: string) => {
    const col = c.files[file].split('\n')[line - 1].search(new RegExp(`(?<!\\w)${word}(?!\\w)`));
    assert.ok(col >= 0, `${file}:${line} has no ${word}`); return [line - 1, col, col + word.length];
  };
  const documents = (c.indexed ?? [...new Set([...c.defs, ...c.refs ?? []].map(([f]) => f))]).map((file) => ({
    relative_path: file, language: lang,
    symbols: c.defs.filter(([f]) => f === file).map(([, , , symbol]) => ({ symbol, relationships: (c.related ?? []).filter(([a]) => a === symbol).map(([, b]) => ({ symbol: b, is_implementation: true })) })),
    occurrences: [
      ...c.defs.filter(([f]) => f === file).map(([f, line, word, symbol, from, to]) => ({ range: at(f, line, word), symbol, symbol_roles: 1, ...(lang === 'python' ? { enclosing_range: [(from ?? line) - 1, 0, (to ?? line + 1) - 1, 80] } : {}) })),
      ...(c.refs ?? []).filter(([f]) => f === file).map(([f, line, word, symbol]) => ({ range: at(f, line, word), symbol, symbol_roles: 0 })),
    ],
  }));
  const scip = path.join(dir, 'index.scip.json'); fs.writeFileSync(scip, JSON.stringify({ documents }));
  return { repo, scip };
}
const read = (c: Case, lang: Lang) => { const { repo, scip } = build(c, lang); return population(repo, scip, lang, c.exclude ?? []); };
const names = (p: Population, ...strata: string[]) => strata.flatMap((k) => p.strata[k].map((f) => f.name)).sort();
const nobody = (c: Case, lang: Lang) => Object.fromEntries(NOBODY.map((k) => [k, names(read(c, lang), k)]));

const PY = (mod: string, d: string) => `scip-python python t 0 ${mod}/${d}().`;
const GO = (d: string, mod = 't') => `scip-go gomod ${mod} 0 ${mod}/${d}().`;
const NONE = { 'nobody-shared': [], 'nobody-own': [] };
const OWN = (name: string) => ({ 'nobody-shared': [], 'nobody-own': [name] });
const SHARED = (name: string) => ({ 'nobody-shared': [name], 'nobody-own': [] });

try {
  // --- nobody calls F, Python: its name is written nowhere else
  const lone = (more: Partial<Case> = {}, name = 'lone'): Case => ({
    ...more, files: { 'm.py': `def ${name}(x):\n    return x\n`, ...more.files }, defs: more.defs ?? [['m.py', 1, name, PY('m', name)]] });
  check('python: a function whose name is written nowhere else', () => assert.deepEqual(nobody(lone(), 'python'), OWN('lone')));
  for (const [what, files] of Object.entries<Record<string, string>>({
    'a whole-line comment': { 'n.py': '# lone is old\n   # lone(1)\n' },
    documentation: { 'README.md': 'lone()\n', 'docs/a.rst': 'lone\n', 'docs/b.adoc': 'lone\n', 'c.markdown': 'lone\n', 'd.txt': 'lone\n', LICENSE: 'lone\n', COPYING: 'lone\n', NOTICE: 'lone\n', AUTHORS: 'lone\n', README: 'lone\n', CHANGELOG: 'lone\n', 'lib/CHANGES': 'lone\n' },
    'a binary file': { 'a.bin': 'lone\0lone' },
    'a UTF-16 file (it counts as binary)': { 'run.ps1': [...'m.lone(1)'].map((c) => `${c}\0`).join('') },
    'a longer word before a %, or on another line': { 'n.py': 'alone = 5 % 2\nalone\n', 'n.sh': 'echo 5%\nalone\n' },
    'a longer word': { 'n.py': 'lonely = alone = lone_1 = 1\n' },
    'a comment after a string with a quote or a # in it': { 'n.py': 'x = "#\\""\n# lone\ny = """\n"# """\n# lone\nz = \'"""\'\n# it\'s\n# lone\n' },
  })) check(`python: ${what} is no use of the name`, () => assert.deepEqual(nobody(lone({ files }), 'python'), OWN('lone')));
  for (const [what, files] of Object.entries<Record<string, string>>({
    'a string': { 'n.py': 'getattr(m, "lone")\n' },
    'a trailing comment': { 'n.py': 'x = 1  # lone\n' },
    'a second definition the index does not have': { 'n.py': 'def lone():\n    pass\n' },
    'a stub': { 'm.pyi': 'def lone(x): ...\n' },
    'a compatibility form of the letters': { 'n.py': 'm.\uff4cone(1)\n' },
    'a template': { 't.html': '{{ lone(1) }}\n' },
    Cython: { 'n.pyx': 'from m import lone\n' },
    'an entry point': { 'pyproject.toml': 'run = "m:lone"\n' },
    'a line of a string that looks like a comment': { 'n.py': 'T = f"""\n# {m.lone(1)}\n"""\n' },
    'a name right after an escape': { 'n.py': 'exec("from m import *\\nlone(1)")\n' },
    'a name whose first letter an escape could take': { 'n.py': 'PATTERN = r"\\lone"\n' },
    'a name after an escaped code point': { 'n.py': 'exec("\\x0alone(1)")\n' },
    'a template named like a document': { 'templates/authors.html': '{{ lone(1) }}\n' },
    'a name after a long escaped code point': { 'n.py': 'exec("\\U0000000alone(1)")\n' },
    'a name after a hexadecimal verb': { 'n.py': 'exec("0x%xlone(1)" % 1)\n' },
    'a name after a verb with a width': { 'n.py': 'exec("%-5slone(1)" % "m.")\n' },
    'a name after a verb with a key': { 'n.py': 'exec("%(mod)slone(1)" % {"mod": "m."})\n' },
    'a name after a verb with a space': { 'n.py': 'exec("% slone(1)" % "m.")\n' },
    'a name after a verb with brackets in its key': { 'n.py': 'exec("%(a(b))slone(1)" % {"a(b)": "m."})\n' },
    'a name after a verb whose width is filled in': { 'n.py': 'exec(f"%{width}slone(1)" % "m.")\n' },
    'a name after a verb in another file': { 'run.sh': 'x=1\nprintf "% slone(1)" m.\n' },
    'a name far behind a %': { 'n.py': `exec("%s" + "${'x = 1; '.repeat(40)}nlone(1)")\n` },
    'a name after a percent-encoded line end': { 'n.py': 'URL = "x?q=%0Alone"\n' },
    'a name right after a format verb': { 'n.py': 'exec("%slone(1)" % "m.")\n' },
    'an escape in another file': { 'job.json': '{"run": "import m\\nlone(1)"}\n' },
    'code after a carriage return': { 'n.py': '# x\rfrom m import lone\r' },
    'a script named like a document': { 'license_check.sh': 'python -c "import m; m.lone(1)"\n' },
  })) check(`python: ${what} is a use of the name`, () => assert.deepEqual(nobody(lone({ files }), 'python'), NONE));
  check('python: a fallback import is a use, whichever module the index names', () => {
    const slow = PY('slow', 'dumps'); const fast = PY('fast', 'dumps');
    const files = { 'fast.py': 'def dumps(x):\n    return x\n', 'slow.py': 'def dumps(x):\n    return x\n',
      'use.py': 'try:\n    from fast import dumps\nexcept ImportError:\n    from slow import dumps\n\ndef run():\n    return dumps(1)\n' };
    const c: Case = { files, defs: [['fast.py', 1, 'dumps', fast], ['slow.py', 1, 'dumps', slow], ['use.py', 6, 'run', PY('use', 'run'), 6, 7]],
      refs: [['use.py', 2, 'dumps', fast], ['use.py', 4, 'dumps', fast], ['use.py', 7, 'dumps', fast]] };
    assert.deepEqual(nobody(c, 'python'), OWN('run'));
  });
  check('python: a decorated function is left out', () => assert.deepEqual(nobody({
    files: { 'm.py': '@app.route("/")\ndef lone(x):\n    return x\n' }, defs: [['m.py', 2, 'lone', PY('m', 'lone'), 1, 3]] }, 'python'), NONE));
  check('python: a name that starts with two underscores is left out', () => {
    for (const name of ['__lone', '__call__', '__init__']) assert.deepEqual(nobody(lone({}, name), 'python'), NONE, name);
  });
  check('a function the index relates to another is left out, from either end', () => {
    const [f, g] = [PY('m', 'lone'), PY('m', 'other')];
    assert.deepEqual(nobody(lone({ related: [[f, g]] }), 'python'), NONE);
    assert.deepEqual(nobody(lone({ files: { 'n.py': 'def other():\n    pass\n' }, defs: [['m.py', 1, 'lone', f], ['n.py', 1, 'other', g]], related: [[g, f]] }), 'python'), NONE);
  });
  check('a function that a definition outside the repository is related to is left out', () => {
    const { repo, scip } = build(lone(), 'python'); const doc = JSON.parse(fs.readFileSync(scip, 'utf8'));
    fs.writeFileSync(scip, JSON.stringify({ ...doc, external_symbols: [{ symbol: PY('dep', 'other'), relationships: [{ symbol: PY('m', 'lone'), is_implementation: true }] }] }));
    assert.deepEqual(names(population(repo, scip, 'python', []), ...NOBODY), []);
  });
  check('a class, a variable and a constructor are no functions, called or not', () => {
    const [C, D] = ['scip-python python t 0 m/C#', 'scip-python python t 0 m/D#'];
    const p = read({ files: { 'm.py': 'class C:\n    def __init__(self):\n        pass\n\nclass D:\n    pass\n\nV = 1\n\ndef run():\n    return C()\n' },
      defs: [['m.py', 1, 'C', C, 1, 3], ['m.py', 2, '__init__', `${C}__init__().`, 2, 3], ['m.py', 5, 'D', D, 5, 6], ['m.py', 8, 'V', 'scip-python python t 0 m/V.', 8, 8], ['m.py', 10, 'run', PY('m', 'run'), 10, 11]],
      refs: [['m.py', 11, 'C', C]] }, 'python');
    assert.equal(p.oraclePairs, 1); assert.deepEqual(names(p, ...Object.keys(p.strata)), ['run']);
  });
  check('a function in a test file or an excluded path is left out', () => {
    const c = (file: string, exclude: string[] = []): Case => ({ files: { [file]: 'def lone(x):\n    return x\n' }, defs: [[file, 1, 'lone', PY('m', 'lone')]], exclude });
    assert.deepEqual(nobody(c('pkg/m.py'), 'python'), OWN('lone'));
    assert.deepEqual(nobody(c('tests/m.py'), 'python'), NONE);
    assert.deepEqual(nobody(c('pkg/m.py', ['pkg']), 'python'), NONE);
  });
  check('a link is not read through', () => {
    const { repo, scip } = build(lone(), 'python');
    fs.writeFileSync(path.join(tmp, 'outside.py'), 'lone(1)\n'); fs.symlinkSync(path.join(tmp, 'outside.py'), path.join(repo, 'link.py')); git(repo, 'add', '-A');
    assert.deepEqual(names(population(repo, scip, 'python', []), ...NOBODY), ['lone']);
  });
  check('a function indexed through a link, or in a file that is gone, is no question', () => {
    const { repo, scip } = build(lone({ files: { 'k.py': 'def lone(x):\n    return x\n', 'a.py': 'def run():\n    return lone(1)\n' }, defs: [['k.py', 1, 'lone', PY('k', 'lone')], ['a.py', 1, 'run', PY('a', 'run')]], refs: [['a.py', 2, 'lone', PY('k', 'lone')]] }), 'python');
    fs.rmSync(path.join(repo, 'k.py')); fs.symlinkSync('m.py', path.join(repo, 'k.py')); git(repo, 'add', '-A');
    const p = population(repo, scip, 'python', []); assert.deepEqual(names(p, ...Object.keys(p.strata)), ['run']);
  });
  check('a directory that is a link is not followed either', () => {
    const { repo, scip } = build(lone({ files: { 'link/m.py': 'def lone(x):\n    return x\n', 'a.py': 'def run():\n    return lone(1)\n' }, defs: [['link/m.py', 1, 'lone', PY('link', 'lone')], ['a.py', 1, 'run', PY('a', 'run')]], refs: [['a.py', 2, 'lone', PY('link', 'lone')]] }), 'python');
    fs.rmSync(path.join(repo, 'link'), { recursive: true }); fs.mkdirSync(path.join(repo, 'pkg')); fs.writeFileSync(path.join(repo, 'pkg', 'm.py'), 'def lone(x):\n    return x\n');
    fs.symlinkSync('pkg', path.join(repo, 'link')); git(repo, 'add', '-A');
    const p = population(repo, scip, 'python', []); assert.deepEqual(names(p, ...Object.keys(p.strata)), ['run']);
  });
  check('a submodule is no file, and the checkout may itself be reached through a link', () => {
    const { repo, scip } = build(lone(), 'python'); fs.mkdirSync(path.join(repo, 'sub')); fs.symlinkSync(repo, `${repo}-link`);
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},sub`);
    for (const at of [repo, `${repo}-link`]) assert.deepEqual(names(population(at, scip, 'python', []), ...NOBODY), ['lone'], at);
  });
  check('a file whose name is not UTF-8 is read', () => {
    const { repo, scip } = build(lone(), 'python');
    for (const [byte, text] of [[0xe8, 'm.lone(1)'], [0xe9, 'true']] as const) fs.writeFileSync(Buffer.concat([Buffer.from(`${repo}/caf`), Buffer.from([byte]), Buffer.from('.sh')]), text);
    git(repo, 'add', '-A');
    assert.deepEqual(names(population(repo, scip, 'python', []), ...NOBODY), []);
  });
  check('python: the one place must be the definition itself', () => {
    const { repo, scip } = build(lone({ files: { 'n.py': 'x = 1\n' } }), 'python');
    fs.writeFileSync(path.join(repo, 'm.py'), 'def other(x):\n    return x\n'); fs.writeFileSync(path.join(repo, 'n.py'), 'getattr(m, "lone")\n');
    assert.deepEqual(names(population(repo, scip, 'python', []), ...NOBODY), []);
  });
  check('an indexed file counts although git does not track it; another untracked file does not', () => {
    const { repo, scip } = build(lone({ files: { 'n.py': 'x = 1\n' }, indexed: ['m.py', 'n.py'] }), 'python');
    fs.writeFileSync(path.join(repo, 'o.py'), 'lone(1)\n');
    assert.deepEqual(names(population(repo, scip, 'python', []), ...NOBODY), ['lone']);
    git(repo, 'rm', '-q', '--cached', 'n.py'); fs.writeFileSync(path.join(repo, 'n.py'), 'lone(1)\n');
    assert.deepEqual(names(population(repo, scip, 'python', []), ...NOBODY), []);
  });
  check('a directory that is no checkout is refused', () => {
    const { repo, scip } = build(lone(), 'python'); fs.rmSync(path.join(repo, '.git'), { recursive: true });
    assert.throws(() => population(repo, scip, 'python', []), /is no git checkout/);
  });

  // --- nobody calls F, Go: every other use is the oracle's reference to something else
  const T = GO('T#Put'); const U = GO('U#Put'); const USE = GO('Use');
  const head = 'package t\n\ntype T struct{}\n\nfunc (T) Put(v int) int { return v }\n'; // T.Put on line 5
  const goCase = (more: string, refs: Ref[] = [], extra: Partial<Case> = {}): Case => ({ ...extra, files: { 'a.go': head + more, ...extra.files }, defs: [['a.go', 5, 'Put', T], ...extra.defs ?? []], refs });
  check('go: a method whose name is written nowhere else', () => assert.deepEqual(nobody(goCase(''), 'go'), OWN('Put')));
  check('go: a method whose name is only called as another type\'s method', () => assert.deepEqual(
    nobody(goCase('type U struct{}\nfunc (U) Put(v int) int { return v }\nvar x = U{}.Put(1)\n', [['a.go', 8, 'Put', U]], { defs: [['a.go', 7, 'Put', U]] }), 'go'), SHARED('Put')));
  check('go: another definition of the name alone leaves it an own name', () => assert.deepEqual(
    nobody(goCase('', [], { files: { 'b_windows.go': 'package t\n\nfunc (W) Put(v int) int { return v }\n' } }), 'go'), OWN('Put')));
  check('a file named in UTF-8 is read beside one whose Latin-1 name looks the same', () => {
    const { repo, scip } = build(lone({ files: { 'caf\u00e9.py': 'import m\nm.lone(1)\n' } }), 'python');
    fs.writeFileSync(Buffer.concat([Buffer.from(`${repo}/caf`), Buffer.from([0xe9]), Buffer.from('.py')]), 'x = 1\n'); git(repo, 'add', '-A');
    assert.deepEqual(names(population(repo, scip, 'python', []), ...NOBODY), []);
  });
  check('go: a use the index has in a linked file is a use', () => {
    const { repo, scip } = build(goCase('', [['x/b.go', 3, 'Put', T]], { files: { 'x/b.go': 'package t\n\nvar f = reg(Put)\n' } }), 'go');
    fs.rmSync(path.join(repo, 'x/b.go')); fs.symlinkSync('../a.go', path.join(repo, 'x/b.go')); git(repo, 'add', '-A');
    assert.deepEqual(names(population(repo, scip, 'go', []), ...NOBODY), []);
  });
  check('go: a doc comment is no use, a directive is', () => {
    assert.deepEqual(nobody(goCase('// Put is old\n'), 'go'), OWN('Put'));
    assert.deepEqual(nobody(goCase('//export Put\n'), 'go'), NONE);
    assert.deepEqual(nobody(goCase('//go:linkname Put x.Put\n'), 'go'), NONE);
  });
  check('go: a remainder is no format: the oracle knows the longer name behind it', () => {
    const [F, S] = [GO('Put'), GO('sizePut')];
    for (const line of ['var x = i%sizePut(1) + 1', 'var x = i % sizePut(1)']) assert.deepEqual(
      nobody({ files: { 'a.go': `package t\n\nfunc Put() {}\n\nfunc sizePut(v int) int { return v }\n\n${line}\n` }, defs: [['a.go', 3, 'Put', F], ['a.go', 5, 'sizePut', S]], refs: [['a.go', 7, 'sizePut', S]] }, 'go'), OWN('Put'), line);
    assert.deepEqual(nobody(goCase('var s = fmt.Sprintf("% xPut", b)\n'), 'go'), NONE);
  });
  check('go: brackets that go on for millions of characters are read', () => {
    assert.deepEqual(nobody(goCase('', [], { files: { 'data.go': `package t\n\nvar d = "Put[${'1,'.repeat(6_000_000)}"\n` } }), 'go'), NONE);
  });
  check('go: a string with millions of escapes is read', () => {
    assert.deepEqual(nobody(goCase('', [], { files: { 'data.go': `package t\n\nvar d = "${'\\x1f'.repeat(4_000_000)}"\n\n// Put is old\n` } }), 'go'), OWN('Put'));
  });
  check('go: a string, or a file the index does not have, is a use', () => {
    assert.deepEqual(nobody(goCase('var s = "Put"\n'), 'go'), NONE);
    assert.deepEqual(nobody(goCase('var s = "\\nPut"\n'), 'go'), NONE);
    assert.deepEqual(nobody(goCase('var s = `\n// {{ .Put 1 }}\n`\n'), 'go'), NONE);
    assert.deepEqual(nobody(goCase('var q = \'`\'\n\n// Put is old, `\n'), 'go'), OWN('Put'));
    for (const quoted of ['"`"', '"a" + "`"', '"\\"`"']) assert.deepEqual(nobody(goCase(`var q = ${quoted}\n\n// Put is old, \`\n`), 'go'), OWN('Put'), quoted);
    assert.deepEqual(nobody(goCase('/* a ` b */\n\n// Put is old, `\n'), 'go'), OWN('Put'));
    assert.deepEqual(nobody(goCase('', [], { files: { 'b_windows.go': 'package t\n\nvar y = T{}.Put(1)\n' } }), 'go'), NONE);
    assert.deepEqual(nobody(goCase('', [], { files: { 'page.tmpl': '{{ .Put 1 }}\n' } }), 'go'), NONE);
  });
  check('go: another method\'s call accounts for its own place only, not for the rest of the line', () => {
    for (const line of ['var x = run("Put", U{}.Put(1))', 'var x = run(U{}.Put(1), "Put")']) {
      const c = goCase(`type U struct{}\nfunc (U) Put(v int) int { return v }\n${line}\n`, [], { defs: [['a.go', 7, 'Put', U]] });
      const { repo, scip } = build(c, 'go'); const doc = JSON.parse(fs.readFileSync(scip, 'utf8')); const col = line.indexOf('.Put') + 1;
      doc.documents[0].occurrences.push({ range: [7, col, col + 3], symbol: U, symbol_roles: 0 }); fs.writeFileSync(scip, JSON.stringify(doc));
      assert.deepEqual(names(population(repo, scip, 'go', []), ...NOBODY), [], line);
    }
  });
  check('go: a place where the index has the method and something else is a use', () => assert.deepEqual(
    nobody(goCase('type U struct{}\nfunc (U) Put(v int) int { return v }\nvar x = U{}.Put\n', [['a.go', 8, 'Put', U], ['a.go', 8, 'Put', T]], { defs: [['a.go', 7, 'Put', U]] }), 'go'), NONE));
  check('go: a method passed as a value is a use', () => assert.deepEqual(nobody(goCase('var f = T{}.Put\n', [['a.go', 6, 'Put', T]]), 'go'), NONE));
  check('go: a generic interface of the repository, which the index relates to nothing', () => {
    const S = 'scip-go gomod t 0 t/Store#Put.';
    const iface = 'type Store[V any] interface {\n\tPut(v V) int\n}\n';
    assert.deepEqual(nobody(goCase(`${iface}func Use(s Store[int]) int { return s.Put(1) }\n`, [['a.go', 9, 'Put', S]], { defs: [['a.go', 7, 'Put', S], ['a.go', 9, 'Use', USE]] }), 'go'), OWN('Use'));
  });
  check('go: a generic interface of a dependency, called or as a value', () => {
    const S = GO('Store#Put', 'dep'); const use = (body: string): Case => goCase(`func Use(s dep.Store[int]) int { ${body} }\n`, [['a.go', 6, 'Put', S]], { defs: [['a.go', 6, 'Use', USE]] });
    assert.deepEqual(nobody(use('return s.Put(1)'), 'go'), OWN('Use'));
    assert.deepEqual(nobody(use('return run(s.Put)'), 'go'), OWN('Use'));
  });
  check('go: a function is no method, so a dependency\'s method of its name does not matter', () => {
    const F = GO('Close'); const D = GO('File#Close', 'dep');
    const c = (line: string): Case => ({ files: { 'a.go': `package t\n\nfunc Close() {}\n\n${line}\n` }, defs: [['a.go', 3, 'Close', F]], refs: [['a.go', 5, 'Close', D]] });
    assert.deepEqual(nobody(c('var x = f.Close()'), 'go'), SHARED('Close'));
    assert.deepEqual(nobody(c('var x = f.Close[int](1)'), 'go'), SHARED('Close'));
    assert.deepEqual(nobody(c('var x = f.Close[map[string][]int, int](1)'), 'go'), SHARED('Close'));
    assert.deepEqual(nobody(c('var x = f.Close[map[[2]int]int](1)'), 'go'), SHARED('Close'));
    assert.deepEqual(nobody(c('var x = f.Close [map[[2][3]map[int]int]int] (1)'), 'go'), SHARED('Close'));
    assert.deepEqual(nobody(c('var x = f.Close'), 'go'), OWN('Close'));
  });
  check('go: a conversion to a type of that name is no call', () => {
    const F = GO('Span'); const c: Case = { files: { 'a.go': 'package t\n\nfunc Span() {}\n\nvar x = dep.Span(5)\n' }, defs: [['a.go', 3, 'Span', F]], refs: [['a.go', 5, 'Span', 'scip-go gomod dep 0 dep/Span#']] };
    assert.deepEqual(nobody(c, 'go'), OWN('Span'));
  });
  check('go: a call of a local by that name is a use, reading the local is not', () => {
    const F = GO('Close');
    const c = (line: string): Case => ({ files: { 'a.go': `package t\n\nfunc Close() {}\n\n${line}\n` }, defs: [['a.go', 3, 'Close', F]], refs: [['a.go', 5, 'Close', 'local 1']] });
    assert.deepEqual(nobody(c('var x = Close()'), 'go'), NONE);
    assert.deepEqual(nobody(c('var x = Close[map[string]int]()'), 'go'), NONE);
    assert.deepEqual(nobody(c('var x = Close'), 'go'), OWN('Close'));
  });
  check('go: main and init are left out', () => {
    for (const name of ['main', 'init']) assert.deepEqual(nobody({ files: { 'a.go': `package t\n\nfunc ${name}() {}\n` }, defs: [['a.go', 3, name, GO(name)]] }, 'go'), NONE);
  });

  // --- somebody calls F: strata by all callers but F itself, and one of them outside tests
  const called = (callers: [file: string, name: string][]) => {
    const files: Record<string, string> = { 'm.py': 'def f():\n    return 1\n' }; const defs: Def[] = [['m.py', 1, 'f', PY('m', 'f')]]; const refs: Ref[] = [];
    for (const [file, name] of callers) {
      if (name === 'f') { files['m.py'] = 'def f():\n    return f()\n'; refs.push(['m.py', 2, 'f', PY('m', 'f')]); continue; }
      const line = (files[file] ?? '').split('\n').length; files[file] = `${files[file] ?? ''}def ${name}():\n    return f()\n`;
      defs.push([file, line, name, PY(file, name)]); refs.push([file, line + 1, 'f', PY('m', 'f')]);
    }
    const p = read({ files, defs, refs }, 'python');
    return CALLED.map(([bin]) => bin).filter((bin) => names(p, bin).includes('f'));
  };
  const many = (k: number, file = 'a.py') => Array.from({ length: k }, (_, i): [string, string] => [file, `c${i}`]);
  check('the bins: 1, 2-5, 6-20, >20 callers', () => {
    for (const [k, bin] of [[1, '1'], [2, '2-5'], [5, '2-5'], [6, '6-20'], [20, '6-20'], [21, '>20']] as const) assert.deepEqual(called(many(k)), [bin], `${k} callers`);
  });
  check('a caller in a test counts, but never alone', () => {
    assert.deepEqual(called(many(3, 'tests/a.py')), []);
    assert.deepEqual(called([['a.py', 'g'], ['test_a.py', 'h']]), ['2-5']);
  });
  check('a use as a decorator is no caller (SPEC §4)', () => {
    const f = PY('m', 'f');
    const p = read({ files: { 'm.py': 'def f(g):\n    return g\n', 'a.py': 'def g():\n    return f(1)\n\n@f\ndef h():\n    pass\n' },
      defs: [['m.py', 1, 'f', f], ['a.py', 1, 'g', PY('a', 'g')], ['a.py', 5, 'h', PY('a', 'h'), 4, 6]], refs: [['a.py', 2, 'f', f], ['a.py', 4, 'f', f]] }, 'python');
    assert.deepEqual(p.strata['1'].map((x) => [x.name, x.callers]), [['f', [PY('a', 'g')]]]);
  });
  check('a function that calls itself is not its own caller', () => {
    assert.deepEqual(called([['m.py', 'f']]), []);
    assert.deepEqual(called([['m.py', 'f'], ['a.py', 'g']]), ['1']);
  });
  check('a function in a test file is no question, whoever calls it', () => {
    const f = PY('tests.m', 'f');
    const p = read({ files: { 'tests/m.py': 'def f():\n    return 1\n', 'a.py': 'def g():\n    return f()\n' }, defs: [['tests/m.py', 1, 'f', f], ['a.py', 1, 'g', PY('a', 'g')]], refs: [['a.py', 2, 'f', f]] }, 'python');
    assert.equal(p.oraclePairs, 1); assert.deepEqual(names(p, ...CALLED.map(([bin]) => bin)), []);
  });
  check('a question keeps every caller and callee, the function itself and tests included', () => {
    const [f, g, h] = [PY('m', 'f'), PY('z', 'g'), PY('b', 'h')]; // symbols sort unlike their files
    const p = read({ files: { 'm.py': 'def f():\n    return f()\n', 'a.py': 'def g():\n    return f()\n', 'test_a.py': 'def h():\n    return f()\n' },
      defs: [['m.py', 1, 'f', f], ['a.py', 1, 'g', g], ['test_a.py', 1, 'h', h]], refs: [['m.py', 2, 'f', f], ['a.py', 2, 'f', f], ['test_a.py', 2, 'f', f]] }, 'python');
    assert.deepEqual(p.strata['2-5'], [{ sym: f, name: 'f', file: 'm.py', line: 1, callers: [h, f, g], callees: [f] }]);
  });

  // --- the draw
  const subject = (name: string): Subject => ({ sym: `s ${name}`, name, file: 'm.py', line: 1, callers: [], callees: [] });
  const ten = Array.from({ length: 10 }, (_, i) => subject(`g${i}`));
  check('the draw is fixed by the seed, the repository and the stratum, not by the order of its input', () => {
    assert.equal(SEED, 224); assert.equal(PER_STRATUM, 2);
    const a = pick('r', '1', ten, 10).map((x) => x.name);
    assert.deepEqual(a, ['g0', 'g9', 'g3', 'g6', 'g2', 'g5', 'g4', 'g8', 'g7', 'g1']); // the same from a second implementation, in Python
    assert.deepEqual(pick('r', '1', [...ten].reverse(), 10).map((x) => x.name), a);
    assert.notDeepEqual(pick('r2', '1', ten, 10).map((x) => x.name), a);
    assert.notDeepEqual(pick('r', '2-5', ten, 10).map((x) => x.name), a);
  });
  const strata = (sizes: Record<string, number>): Population => ({ oraclePairs: 0, strata: Object.fromEntries([...CALLED.map(([bin]) => bin as string), ...NOBODY].map((k) => [k, ten.slice(0, sizes[k] ?? 0)])) });
  const drawn = (sizes: Record<string, number>) => drawRepo('r', 'go', strata(sizes)).map((x) => `${x.group} ${x.bin}`);
  check('two per count of callers; a short stratum is not filled from another', () => {
    assert.deepEqual(drawn({ 1: 9, '2-5': 1, '>20': 3 }), ['called 1', 'called 1', 'called 2-5', 'called >20', 'called >20']);
  });
  check('two that nobody calls: shared names first, own names fill the rest', () => {
    const [s, o] = ['nobody nobody-shared', 'nobody nobody-own'];
    assert.deepEqual(drawn({ 'nobody-shared': 5, 'nobody-own': 5 }), [s, s]);
    assert.deepEqual(drawn({ 'nobody-shared': 1, 'nobody-own': 5 }), [s, o]);
    assert.deepEqual(drawn({ 'nobody-own': 5 }), [o, o]);
    assert.deepEqual(drawn({}), []);
  });

  // --- the command
  check('the command: the same bytes twice, and a repository\'s questions stay when another is added', () => {
    const [work, scips] = [path.join(tmp, 'run', 'work'), path.join(tmp, 'run', 'scip')]; fs.mkdirSync(scips, { recursive: true });
    const sha = (c: string) => c.repeat(40);
    const place = (name: string, c: string) => {
      const b = build(lone({ files: { 'n.py': 'def two():\n    pass\n\ndef three():\n    pass\n' }, defs: [['m.py', 1, 'lone', PY('m', 'lone')], ['n.py', 1, 'two', PY('n', 'two')], ['n.py', 4, 'three', PY('n', 'three')]] }), 'python', path.join(work, `w-${name}-reference`));
      fs.renameSync(b.scip, path.join(scips, `${name}-${sha(c).slice(0, 12)}-0.scip.json`));
    };
    // `b-codegraph` ends like a subject's work directory
    place('b-codegraph', 'b'); place('a', 'a');
    const row = (name: string, c: string, lang = 'python', split = 'heldout') => `${name} https://example.com/${name} ${sha(c)} ${lang} MIT ${split} lib - -\n`;
    const run = (rows: string, out: string, split = 'heldout') => {
      fs.writeFileSync(path.join(tmp, 'corpus.txt'), rows);
      const r = spawnSync(process.execPath, [path.join(here, 'sample-v5.ts'), path.join(tmp, 'corpus.txt'), split, scips, work, path.join(tmp, out)], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
      return { status: r.status, err: r.stderr, doc: r.status === 0 ? JSON.parse(fs.readFileSync(path.join(tmp, out), 'utf8')) : null };
    };
    const one = run(row('b-codegraph', 'b'), '1.json'); assert.equal(one.status, 0, one.err);
    const both = run(row('b-codegraph', 'b') + row('a', 'a') + row('js', 'c', 'javascript') + row('other', 'd', 'go', 'dev'), '2.json'); assert.equal(both.status, 0, both.err);
    run(row('b-codegraph', 'b') + row('a', 'a') + row('js', 'c', 'javascript') + row('other', 'd', 'go', 'dev'), '3.json');
    assert.equal(fs.readFileSync(path.join(tmp, '2.json'), 'utf8'), fs.readFileSync(path.join(tmp, '3.json'), 'utf8'));
    const of = (doc, repo: string) => doc.items.filter((x) => x.repo === repo).map((x) => x.name);
    assert.equal(of(one.doc, 'b-codegraph').length, 2); assert.deepEqual(of(both.doc, 'b-codegraph'), of(one.doc, 'b-codegraph'));
    assert.deepEqual(both.doc.items.map((x) => x.id), ['q001', 'q002', 'q003', 'q004']);
    assert.deepEqual(both.doc.inputs.map((x) => [x.repo, x.population['nobody-own'], x.population['1']]), [['a', 3, 0], ['b-codegraph', 3, 0]]);
    assert.deepEqual(both.doc.leftOut, [{ repo: 'js', lang: 'javascript' }]);
    assert.match(run(row('js', 'c', 'javascript'), '4.json').err, /no Python or Go repository/);
    const gone = run(row('missing', 'b'), '5.json'); assert.notEqual(gone.status, 0);
  });

  check('the frozen files are as PREREGISTRATION-v5.md records them', () => {
    const pinned = [...fs.readFileSync(path.join(here, 'PREREGISTRATION-v5.md'), 'utf8').matchAll(/^([0-9a-f]{64})  (answers\/[\w.-]+)$/gm)];
    assert.deepEqual(pinned.map(([, , f]) => f), ['answers/sample-v5.ts', 'answers/ask.ts', 'answers/index.ts']);
    for (const [, sha, file] of pinned) assert.equal(createHash('sha256').update(fs.readFileSync(path.join(here, '..', file))).digest('hex'), sha, `${file} changed after the freeze: add an entry under Deviations`);
  });
  console.log(`${n} checks passed`);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
