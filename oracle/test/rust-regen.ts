#!/usr/bin/env node
// Rebuild what oracle/rust-index-test.ts reads beside the sources in oracle/test/rust/, after a change to them or to the
// pinned rust-analyzer:
//   index.scip.json  the index that oracle/scip-rust.sh makes, decoded, without what no scorer reads
//   recorded.txt     what ran, `<call's file>:<line> <function's file>:<line>` per line, from a copy in which every function
//                    prints its stack: the nearest line of the programs below it made the call, also when the standard library
//                    or a pointer lies between. Not in it: calls to a `const fn`, to what `#[derive]` wrote, in `build.rs` and in
//                    `attributes`, which runs in the compiler.
// The record comes from running the programs, not from an index, so it can show a mistake of rust-analyzer.
//
// Usage: node oracle/test/rust-regen.ts      Needs Docker and the network (the index), and cargo (the record).
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { copySeed } from '../../lib/fixture-install.ts';
import { loadScip } from '../../lib/scip.ts';

const dir = import.meta.dirname; const sources = path.join(dir, 'rust'); const MADE = new Set(['index.scip.json', 'recorded.txt', 'target', 'written.rs']);
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-regen-'));
const run = (cmd: string, args: string[], cwd: string, env = {}) => {
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.error?.message ?? (r.stdout + r.stderr).trim().split('\n').slice(-12).join('\n')}`);
  return r.stdout;
};
const copy = (name: string) => { const to = path.join(work, name); copySeed(sources, to, (p) => !MADE.has(path.basename(p))); return to; };

/** Each function prints its stack when it starts, on its own line, so that no line number changes. */
const telling = (text: string) => text.replace(/(?<!const |#\[test\]\n)\bfn (?!main\b)[\w$#]+(?:<[^>]*>)?\((?:[^()]|\([^()]*\))*\)(?: -> [^{};]+)? \{(?! #!)/g,
  (item) => `${item} println!("ran {}:{} {}", file!(), line!(), std::backtrace::Backtrace::force_capture().to_string().replace("\\n", "|"));`);

try {
  const repo = copy('repo');
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit', '-qm', 'x']]) run('git', args, repo);
  const scip = path.join(work, 'index.scip');
  run('bash', [path.join(dir, '..', 'scip-rust.sh'), repo, scip], repo);
  const index = loadScip(scip);
  const documents = index.documents.map(({ language, relative_path, position_encoding, occurrences }) => ({ language, relative_path, position_encoding,
    occurrences: occurrences.map(({ symbol, symbol_roles, range, enclosing_range }) => ({ symbol, symbol_roles, range, enclosing_range: enclosing_range ?? undefined })) }))
    .sort((a, b) => (a.relative_path < b.relative_path ? -1 : 1));
  const { tool_info, text_document_encoding } = index.metadata;
  const decoded = `{"metadata":${JSON.stringify({ tool_info, text_document_encoding })},"documents":[\n${documents.map((d) => JSON.stringify(d)).join(',\n')}\n]}\n`;

  const told = copy('told');
  for (const f of fs.readdirSync(told, { recursive: true, encoding: 'utf8' })) if (f.endsWith('.rs') && !f.endsWith('build.rs') && !f.startsWith('attributes')) fs.writeFileSync(path.join(told, f), telling(fs.readFileSync(path.join(told, f), 'utf8')));
  const out = [['run', '-p', 'calls'], ['run', '-p', 'names'], ['test', '-p', 'names', '--tests', '--', '--nocapture', '--test-threads=1']].map((a) => run('cargo', [a[0], '-q', '--offline', ...a.slice(1)], told, { RUSTFLAGS: '-C collapse-macro-debuginfo=yes' })).join('\n'); // what a macro wrote has the line of its call
  const ran = new Set<string>();
  const here = (f: string) => ['', 'names'].map((d) => path.join(told, d, f)).find((p) => fs.existsSync(p)); // a test runs in its package's folder
  for (const [, place, stack] of out.matchAll(/ran (\S+) (.*)/g)) {
    const self = path.normalize(place); // `#[path]` can lead out of a package and back
    // the first line of the programs is the function itself, the second its caller
    const lines = stack.split('|').map((l) => /^\s+at (.+):(\d+):\d+$/.exec(l)).filter(Boolean).filter(([, f]) => f.startsWith('./')).map(([, f, n]) => `${path.relative(told, here(f))}:${n}`);
    if (lines[0]?.split(':')[0] !== self.split(':')[0] || !lines[1]) throw new Error(`no caller for ${self}: ${stack}`);
    ran.add(`${lines[1]} ${self}`);
  }
  const key = (l: string) => l.replace(/\d+/g, (d) => d.padStart(6, '0'));
  // both at the end: the lines of the one are those of the other
  fs.writeFileSync(path.join(sources, 'index.scip.json'), decoded);
  fs.writeFileSync(path.join(sources, 'recorded.txt'), `${[...ran].sort((a, b) => (key(a) < key(b) ? -1 : 1)).join('\n')}\n`);
  console.log(`rust-regen: ${documents.length} files, ${documents.reduce((n, d) => n + d.occurrences.length, 0)} occurrences, ${ran.size} recorded calls`);
} finally { fs.rmSync(work, { recursive: true, force: true }); }
