#!/usr/bin/env node
// Whether a Rust repository really built, so that rust-analyzer's index of it may be used (#368). rust-analyzer exits 0
// when a dependency is missing or a build script fails, and then answers fewer calls, or names another function as the
// target. oracle/scip-rust.sh gives this the exit code and error output of each build: its own two
// (`cargo check --keep-going` over everything), and the one that rust-analyzer starts, of build scripts and macros only.
//
// Exit 0: cargo built all it was asked for (it leaves out a program whose `required-features` are off). Exit 101:
// something failed, and cargo names each failure on an `error` line of its own. The tests, benchmarks and examples are
// only listed: they often need a nightly compiler, nothing else is built from them, and rust-analyzer reads the rest
// without them. Any other line, one this does not know included, refuses the index.
//
// The output comes from the repository's own build, which could print such a line of its own: a repository can forge
// its own reference, as its build scripts can through the index itself.
//
//   node oracle/rust-load.ts <cargo check's error output> <its exit code>
import * as fs from 'node:fs';
import { isMain } from '../lib/main.ts';

const UNUSED = /^error: could not compile `([^`]+)` \(((?:lib|bin "[^"]*"|example "[^"]*") test|(?:test|bench|example) "[^"]*")\)(?: due to \d+ previous errors?(?:; \d+ warnings? emitted)?)?$/;

/** Why the index may not be used (none: it may), and the tests, benchmarks and examples that did not compile. */
export function loadCheck(stderr: string, exit: number): { refused: string[]; listed: string[] } {
  if (exit === 0) return { refused: [], listed: [] };
  if (exit !== 101) return { refused: [`cargo check ended with exit ${exit}`], listed: [] };
  const refused: string[] = []; const listed: string[] = [];
  for (const line of stderr.split('\n')) {
    if (!/^error(\[\w+\])?: /.test(line)) continue; // not a macro's `errors so far: 0`
    const m = UNUSED.exec(line);
    if (m) listed.push(`${m[1]} (${m[2]})`); else refused.push(line);
  }
  if (refused.length + listed.length === 0) refused.push('cargo check failed and names no failure');
  return { refused, listed };
}

if (isMain(import.meta.url)) {
  const [stderr, exit] = process.argv.slice(2);
  if (!/^\d+$/.test(exit ?? '')) { console.error('usage: rust-load.ts <error output> <exit code>'); process.exit(2); }
  const { refused, listed } = loadCheck(fs.readFileSync(stderr, 'utf8'), Number(exit));
  for (const l of listed) console.error(`rust-load: did not compile, left as it is: ${l}`);
  for (const r of refused) console.error(`rust-load: ${r}`);
  process.exit(refused.length ? 1 : 0);
}
