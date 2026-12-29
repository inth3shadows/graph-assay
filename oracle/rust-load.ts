#!/usr/bin/env node
// Whether a Rust repository really built, so that rust-analyzer's index of it may be used (#368). rust-analyzer exits 0
// when a dependency is missing or a build script fails, and then answers fewer calls, or names another function as the
// target. oracle/scip-rust.sh runs `cargo metadata` and `cargo check` first and gives this their output.
//
// Refused: a library, program, build script or macro of the repository's own packages that was not built, and any
// other package that failed. Tests, benchmarks and examples that do not compile are only listed: they often need a
// nightly compiler, and rust-analyzer reads the rest without them.
//
// The output comes from the repository's own build, which could print a cargo message of its own: a repository can
// forge its own reference, as its build scripts can through the index itself.
//
//   node oracle/rust-load.ts <metadata.json> <messages.json> <stderr> <cargo check's exit code>
import * as fs from 'node:fs';
import { isMain } from '../lib/main.ts';

type Target = { kind: string[]; name: string; 'required-features'?: string[] };
type Metadata = { workspace_members: string[]; packages: { id: string; name: string; targets: Target[] }[]; resolve: { nodes: { id: string; features: string[] }[] } };
type Message = { reason?: string; package_id?: string; target?: Target; profile?: { test?: boolean }; filenames?: string[]; message?: { level?: string } };

const LIB = new Set(['lib', 'rlib', 'dylib', 'cdylib', 'staticlib']);
/** What the check asks of a target; null for a test, benchmark or example. */
const role = (t: Target): 'lib' | 'bin' | 'macro' | 'build script' | null => t.kind.includes('custom-build') ? 'build script'
  : t.kind.includes('proc-macro') ? 'macro' : t.kind.includes('bin') ? 'bin' : t.kind.some((k) => LIB.has(k)) ? 'lib' : null;

/** Why the index may not be used (none: it may), and the tests, benchmarks and examples that did not compile. */
export function loadCheck(metadataJson: string, messages: string, stderr: string, exit: number): { refused: string[]; listed: string[] } {
  const meta = JSON.parse(metadataJson) as Metadata;
  const refused: string[] = [];
  // 101 is cargo's own "something did not compile"; what that was is read below
  if (exit !== 0 && exit !== 101) refused.push(`cargo check ended with exit ${exit}`);
  const own = new Set(meta.workspace_members);
  if (own.size === 0) refused.push('cargo metadata names no package of the repository');
  const names = new Map(meta.packages.map((p) => [p.id, p.name]));

  const built = new Set<string>(); const linked = new Set<string>(); const failed = new Set<string>(); const otherFailed = new Set<string>();
  const key = (pkg: string, r: string, name: string) => `${pkg}\0${r}\0${name}`;
  for (const line of messages.split('\n')) {
    let m: Message | null;
    try { m = JSON.parse(line) as Message | null; } catch { continue; } // a line a macro or build script printed
    if (!m || typeof m.package_id !== 'string') continue;
    if (m.reason === 'build-script-executed') built.add(key(m.package_id, 'build script', ''));
    const r = m.target ? role(m.target) : null;
    if (m.reason === 'compiler-artifact' && r && r !== 'build script' && !m.profile?.test) {
      built.add(key(m.package_id, r, m.target!.name));
      if (m.filenames?.some((f) => /\.(so|dylib|dll)$/.test(f))) linked.add(key(m.package_id, r, m.target!.name));
    }
    if (m.reason === 'compiler-message' && m.message?.level === 'error') {
      if (!own.has(m.package_id)) otherFailed.add(names.get(m.package_id) ?? m.package_id);
      else if (r) failed.add(key(m.package_id, r, m.target!.name));
    }
  }

  const features = new Map(meta.resolve.nodes.map((n) => [n.id, new Set(n.features)]));
  for (const p of meta.packages) {
    if (!own.has(p.id)) continue;
    for (const t of p.targets) {
      const r = role(t);
      if (!r) continue;
      if (r === 'build script') { if (!built.has(key(p.id, r, ''))) refused.push(`${p.name}: its build script did not run`); continue; }
      const k = key(p.id, r, t.name);
      // cargo passes over a program whose `required-features` are off, without a message
      const off = (t['required-features'] ?? []).some((f) => !features.get(p.id)?.has(f));
      if (off && !failed.has(k)) continue;
      // a macro that nothing uses is compiled and never linked; one that fails to link was compiled all the same
      if (!built.has(k) || (r === 'macro' && failed.has(k) && !linked.has(k))) refused.push(`${p.name}: ${r} ${t.name} was not built`);
    }
  }

  // Another package's build script that fails is in cargo's own output only.
  const ownNames = new Set([...own].map((i) => names.get(i)));
  const listed: string[] = [];
  for (const [, name, what] of stderr.matchAll(/could not compile `([^`]+)`(?: \((.*?)\)(?= due to |$))?/gm)) {
    if (!ownNames.has(name)) otherFailed.add(name);
    else if (what && /^(test|bench|example) |test$/.test(what)) listed.push(`${name} (${what})`);
  }
  for (const [, name] of stderr.matchAll(/failed to run custom build command for `([^` ]+)/g)) if (!ownNames.has(name)) otherFailed.add(name);
  for (const name of [...otherFailed].sort()) refused.push(`${name}, a package it depends on, was not built`);
  return { refused, listed };
}

if (isMain(import.meta.url)) {
  const [metadata, messages, stderr, exit] = process.argv.slice(2);
  if (!/^\d+$/.test(exit ?? '')) { console.error('usage: rust-load.ts <metadata.json> <messages.json> <stderr> <exit code>'); process.exit(2); }
  const read = (f: string) => fs.readFileSync(f, 'utf8');
  const { refused, listed } = loadCheck(read(metadata), read(messages), read(stderr), Number(exit));
  for (const l of listed) console.error(`rust-load: did not compile, left as it is: ${l}`);
  for (const r of refused) console.error(`rust-load: ${r}`);
  process.exit(refused.length ? 1 : 0);
}
