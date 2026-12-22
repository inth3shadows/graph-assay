#!/usr/bin/env node
// #325: the oracle opens no file outside the repository it scores. An index can name one (`go test` lists the
// files it generated in its build cache as `../../../<cache>/go-build/...`), and so can a subject's
// snapshot. Hermetic: a Go case's frozen inputs, a temporary repository beside a file outside it, and a
// recorder on fs.readFileSync.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadScip, repoPath } from '../lib/scip.ts';
import { createContext } from './context.ts';
import { forward } from './forward.ts';
import { missing } from './missing.ts';

let n = 0; let failed = 0;
const check = (name: string, ok: boolean, detail = '') => { n++; if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${ok || !detail ? '' : `: ${detail}`}`); };

const here = import.meta.dirname;
const caseDir = path.join(here, 'test', 'go-invoked-literal');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ga-outside-')));
const repo = path.join(tmp, 'repo');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
fs.mkdirSync(repo);
for (const f of ['main.go', 'go.mod']) fs.copyFileSync(path.join(caseDir, f), path.join(repo, f));
const MARK = 'OOB_MARKER_7f3a';
// line 3 holds a composite literal: a snapshot `instantiates` edge there makes `skip-composite-literal` read the line
fs.writeFileSync(path.join(tmp, 'outside.go'), `package goiife\n\nfunc init() { _ = T{}; ${MARK}() }\n`);
fs.mkdirSync(path.join(repo, '..foo'));
fs.writeFileSync(path.join(repo, '..foo', 'a.go'), 'package foo\n');
fs.symlinkSync('main.go', path.join(repo, 'link-in.go'));
fs.symlinkSync('../outside.go', path.join(repo, 'link-out.go'));

{
  // repoPath: the path to open, or null for a name that is not a file inside the repository
  const inside = (rel: string) => repoPath(repo, rel) === path.join(repo, rel);
  const outside = (rel: string) => repoPath(repo, rel) === null;
  check('repoPath: ../x, .., ../ and a/../../x climb out', outside('../x') && outside('..') && outside('../') && outside('a/../../x'));
  check('repoPath: an absolute path is dropped', outside('/etc/hostname') && outside(path.join(repo, 'main.go')));
  check('repoPath: a NUL byte or an empty name is dropped', outside('main\0.go') && outside(''));
  check('repoPath: a name that climbs out and back in is dropped', outside(`../${path.basename(repo)}/main.go`));
  check('repoPath: a name that only starts with two dots stays inside', inside('..foo/a.go'));
  check('repoPath: a/../b.go stays inside', repoPath(repo, 'a/../main.go') === path.join(repo, 'main.go'));
  check('repoPath: a link out is dropped, a link in is kept', outside('link-out.go') && inside('link-in.go'));
  check('repoPath: a missing file inside is kept', inside('nope/x.go'));
}

// The case's frozen index and snapshot, with documents and a subject function outside the repository.
const index = JSON.parse(fs.readFileSync(path.join(caseDir, 'index.scip.json'), 'utf8'));
const runSym = index.documents[0].occurrences.find((o) => /\/Run\(\)\.$/.test(o.symbol ?? '')).symbol;
const initSym = 'scip-go gomod example.com/goiife . `example.com/goiife`/init().';
const outsideDoc = (rel: string) => ({ ...index.documents[0], relative_path: rel, occurrences: [
  { TypedRange: { SingleLineRange: { line: 2, start_character: 5, end_character: 9 } }, symbol: initSym, symbol_roles: 1, TypedEnclosingRange: null },
  { TypedRange: { SingleLineRange: { line: 2, start_character: 23, end_character: 23 + MARK.length } }, symbol: runSym, symbol_roles: 0, TypedEnclosingRange: null },
] });
index.documents.push(outsideDoc('../outside.go'), outsideDoc('link-out.go'), outsideDoc('/etc/hostname'), { ...outsideDoc('..foo/a.go'), occurrences: [] });
const indexFile = path.join(tmp, 'index.json');
fs.writeFileSync(indexFile, JSON.stringify(index));
const snap = JSON.parse(fs.readFileSync(path.join(caseDir, 'snapshot.json'), 'utf8'));
const run = snap.nodes.find((x) => x.name === 'Run');
snap.nodes.push({ ...run, id: 'file:../outside.go', kind: 'file', name: 'outside.go', file: '../outside.go', start: 1, end: 3 },
  { ...run, id: 'function:outside-init', name: 'init', file: '../outside.go', start: 3, end: 3 },
  { ...run, id: 'struct:T', kind: 'struct', name: 'T', file: 'main.go', start: 1, end: 1 });
snap.edges.push({ kind: 'contains', src: 'file:../outside.go', dst: 'function:outside-init', line: null, col: null },
  { kind: 'calls', src: 'function:outside-init', dst: run.id, line: 3, col: 23 },
  // read before the oracle checks that the caller's file is indexed (forward.ts: compositeLiteral, then scipFiles)
  { kind: 'instantiates', src: 'function:outside-init', dst: 'struct:T', line: 3, col: 19 });
const snapFile = path.join(tmp, 'snapshot.json');
fs.writeFileSync(snapFile, JSON.stringify(snap));

{
  // loadScip with the repository keeps only the documents inside it, and counts the rest
  const all = loadScip(indexFile);
  check('loadScip: without a repository, every document is kept', all.documents.length === index.documents.length && all.outsideRepoDocuments === undefined);
  const kept = loadScip(indexFile, repo);
  const names = kept.documents.map((d) => d.relative_path);
  check('loadScip: with the repository, the three outside documents are dropped and counted',
    kept.outsideRepoDocuments === 3 && JSON.stringify(names) === JSON.stringify(['main.go', '..foo/a.go']), `${kept.outsideRepoDocuments} ${JSON.stringify(names)}`);
  let threw = '';
  try { loadScip(indexFile, path.join(tmp, 'missing')); } catch (e) { threw = String(e); }
  check('loadScip: a missing repository is an error, not an empty index', /not a directory/.test(threw), threw || 'no error');
}

{
  // Every file the oracle opens while it scores, in both modes, is inside the repository (or is an input it was given).
  const fsc = createRequire(import.meta.url)('node:fs');
  const orig = fsc.readFileSync;
  const opened: string[] = [];
  fsc.readFileSync = (p, ...a) => { if (typeof p === 'string') opened.push(p); return orig.call(fsc, p, ...a); };
  syncBuiltinESMExports();
  const results = [];
  try {
    for (const missingMode of [false, true]) {
      const ctx = createContext({ repo, scipFile: indexFile, out: undefined, lang: 'go', missing: missingMode, redact: false, allSites: true, show: 0,
        disabled: new Set(), exclude: '', snapshot: snapFile, subjectFailed: undefined });
      results.push({ ctx, tally: missingMode ? missing(ctx) : forward(ctx) });
    }
  } finally { fsc.readFileSync = orig; syncBuiltinESMExports(); }
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const strays = [...new Set(opened.map((p) => path.resolve(repo, p)))]
    .filter((p) => p !== indexFile && p !== snapFile && p.startsWith(`${tmp}/`) && !real(p).startsWith(`${repo}/`));
  check('oracle: no file outside the repository is opened, directly or through a link', strays.length === 0, strays.join(', '));
  check('oracle: the in-repository files are still read', opened.some((p) => path.resolve(repo, p) === path.join(repo, 'main.go')));
  // the readers themselves, for a name no index document gives (a snapshot's): empty, never opened
  const { ctx } = results[0];
  check('oracle: fileText and lineOf read nothing outside the repository', ctx.fileText('../outside.go') === '' && ctx.lineOf('../outside.go', 3) === ''
    && ctx.fileText('link-out.go') === '' && ctx.lineOf('link-out.go', 3) === '' && ctx.lineOf('main.go', 3) !== '');
  check('oracle: the outside documents are counted', results.every(({ ctx }) => ctx.outsideRepoDocuments === 3), results.map(({ ctx }) => ctx.outsideRepoDocuments).join(','));
}

{
  // The command line: out.json counts the documents left out, and caller ranges come from the repository's files only.
  const out = path.join(tmp, 'out-missing.json');
  const r = spawnSync(process.execPath, [path.join(here, 'oracle.ts'), repo, indexFile, out], { encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1', ORACLE_LANG: 'go', ORACLE_MODE: 'missing', ORACLE_SHOW: '0', ORACLE_SNAPSHOT: snapFile } });
  const res = r.status === 0 ? JSON.parse(fs.readFileSync(out, 'utf8')) : {};
  check('oracle.ts: out.json counts the outside documents', res.outsideRepoDocuments === 3, `${r.status} ${res.outsideRepoDocuments}`);
  check('oracle.ts: caller ranges come from the repository only', JSON.stringify(res.pairs?.callerRanges) === JSON.stringify({ enclosing: 0, braces: 1 }), JSON.stringify(res.pairs?.callerRanges));
}

{
  // A missing repository is an error on the command line, not a run on an empty index.
  const r = spawnSync(process.execPath, [path.join(here, 'oracle.ts'), path.join(tmp, 'no-such-repo'), indexFile, path.join(tmp, 'none.json')], { encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1', ORACLE_LANG: 'go', ORACLE_SHOW: '0', ORACLE_SNAPSHOT: snapFile } });
  check('oracle.ts: a missing repository exits non-zero and says so', r.status !== 0 && /is not a directory/.test(r.stderr) && !fs.existsSync(path.join(tmp, 'none.json')), `${r.status} ${r.stderr.trim().split('\n')[0]}`);
}

{
  // site.ts prints the source line of each SCIP definition of a site's symbol: never one outside the repository.
  const work = path.join(tmp, 'work'); const cache = path.join(tmp, 'scip');
  fs.mkdirSync(path.join(work, 'w-oob'), { recursive: true }); fs.mkdirSync(cache);
  fs.symlinkSync(repo, path.join(work, 'w-oob', 'repo'));
  // `..` from the work dir's link to the repository is the work dir itself, so the file outside is there too
  fs.copyFileSync(path.join(tmp, 'outside.go'), path.join(work, 'w-oob', 'outside.go'));
  const rec = { site: 'main.go:12', name: 'g', key: 'missing|no-ref|go|function', scip: initSym };
  for (const f of ['out.json', 'out-missing.json']) fs.writeFileSync(path.join(work, 'w-oob', f), JSON.stringify({ sites: f === 'out.json' ? [rec] : [], skipped: {}, buckets: {} }));
  fs.writeFileSync(path.join(cache, 'oob-1.scip'), '');
  const fake = path.join(tmp, 'fake-scip');
  fs.writeFileSync(fake, `#!/bin/sh\nexec cat ${JSON.stringify(indexFile)}\n`); fs.chmodSync(fake, 0o755);
  const r = spawnSync(process.execPath, [path.join(here, 'site.ts'), 'oob', 'main.go:12', 'g', '--subject', 'codegraph'], { encoding: 'utf8',
    env: { ...process.env, ORACLE_WORK: work, ORACLE_SCIP_CACHE: cache, SCIP_BIN: fake, NODE_NO_WARNINGS: '1' } });
  check('site: it runs', r.status === 0, `${r.status} ${r.stderr.trim().split('\n').slice(-2).join(' | ')}`);
  const at = spawnSync(process.execPath, [path.join(here, 'site.ts'), 'oob', '../outside.go:3', '--subject', 'codegraph'], { encoding: 'utf8',
    env: { ...process.env, ORACLE_WORK: work, ORACLE_SCIP_CACHE: cache, SCIP_BIN: fake, NODE_NO_WARNINGS: '1' } });
  check('site: a site outside the repository prints none of its source', at.status === 0 && !at.stdout.includes(MARK), `${at.status} ${at.stdout.split('\n').filter((l) => l.includes(MARK)).join(' | ')}`);
  check('site: no line of a file outside the repository is printed', !r.stdout.includes(MARK) && !r.stdout.includes('outside.go'), r.stdout.split('\n').filter((l) => l.includes('outside')).join(' | '));
}

console.log(`${n - failed}/${n} outside-repository checks`);
process.exit(failed ? 1 : 0);
