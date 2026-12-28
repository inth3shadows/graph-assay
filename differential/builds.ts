#!/usr/bin/env node
// Build edge diff: index each repo with two codegraph builds and diff the graphs canonically
// (multisets of files, nodes, joined edges with every column, unresolved refs; see modes.ts).
// Repeated edges count and every column is compared.
//
// Usage: node differential/builds.ts <old codegraph.js> <new codegraph.js> <dir ...> [--json out] [--md out] [--show N]
//        node differential/builds.ts --fetch <dest dir> [corpus file] [split]   clone the corpus (corpus/v1.txt,
//          split dev by default; `all` for every repo) at its pins
// Exit 0 = every repo the same graph, 1 = some differ or failed, 2 = usage.
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { adapterHash } from '../lib/provenance.ts';
import { copyRepo } from '../lib/fixture-install.ts';
import * as os from 'node:os';
import * as path from 'node:path';
import * as codegraph from '../lib/subjects/codegraph.ts';
import * as sandbox from '../lib/sandbox.ts';
import { canonical, diffCanonical, errLine } from './modes.ts';
import { isMain } from '../lib/main.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

export const CORPUS = path.join(here, '..', 'corpus', 'v1.txt');
/** What the split column of a corpus file can say; `discovery` is in the copy of a drawn corpus that tools/repro.ts writes. */
const SPLITS = ['dev', 'heldout', 'regression', 'discovery', 'reserve'];
/** The corpus file's repos: {name, url, sha, language, license, split, category, setup, exclude}, optionally
 * one split. `exclude` is the list of vendored/generated path prefixes (SPEC §1); a missing or `-` column is [].
 * A reserve (SPEC §8) is no row yet, and closed to the tools (§9): only `reserve` gives them, in their order of use; no split and `all` leave them out.
 * A list of splits gives the lines of each, in the file's order. */
export function readRepos(file = CORPUS, split: string | string[] | null = null) {
  const rows = fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => { const [name, url, sha, language, license, sp, category, setup, ex] = l.split(/\s+/);
      return { name, url, sha, language, license, split: sp, category, setup, exclude: !ex || ex === '-' ? [] : ex.split(',').filter(Boolean) }; });
  const seen = new Set();
  for (const r of rows) {
    if (!SPLITS.includes(r.split)) throw new Error(`${file}: ${r.name}: unknown split ${r.split} (${SPLITS.join(', ')})`);
    // GitHub takes an address in any case, with or without .git
    for (const [what, key] of [[r.name, `name ${r.name}`], [r.url, `url ${r.url.toLowerCase().replace(/\/?(\.git)?\/?$/, '')}`]]) {
      if (seen.has(key)) throw new Error(`${file}: ${r.name}: ${what} is listed twice`);
      seen.add(key);
    }
  }
  return rows.filter((r) => (!split || split === 'all' ? r.split !== 'reserve' : [split].flat().includes(r.split)));
}

function git(args, cwd) {
  const r = spawnSync('git', [...sandbox.SAFE_GIT, ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** Clone each repo at its pin into dest/<name> (reused when already at the pin). */
export function fetchRepos(dest, repos) {
  fs.mkdirSync(dest, { recursive: true });
  return repos.map((r) => {
    const dir = path.join(dest, r.name);
    if (!fs.existsSync(path.join(dir, '.git'))) { fs.mkdirSync(dir, { recursive: true }); git(['init', '-q', ...(r.sha.length === 64 ? ['--object-format=sha256'] : [])], dir); git(['remote', 'add', 'origin', r.url], dir); }
    if (spawnSync('git', [...sandbox.SAFE_GIT, 'rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim() !== r.sha) {
      git(['fetch', '-q', '--depth', '1', 'origin', r.sha], dir);
      git(['checkout', '-q', '--detach', 'FETCH_HEAD'], dir);
    }
    return dir;
  });
}

function graph(build, src) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-builds-'));
  try {
    try { copyRepo(src, work); } catch (e) { return { error: `copy failed: ${errLine(e)}` }; }
    const r = codegraph.index(work, build);
    if (!r.ok) return { error: `status ${r.status}${r.signal ? ` ${r.signal}` : ''}: ${r.output.trim().split('\n').slice(-2).join(' | ')}`, ms: r.ms };
    let s;
    try { s = codegraph.snapshot(work); } catch (e) { return { error: `snapshot failed: ${errLine(e)}`, ms: r.ms }; }
    return { canon: canonical(s), ms: r.ms, size: { nodes: s.nodes.length, edges: s.edges.length, unresolved: s.unresolved.length } };
  } finally {
    sandbox.remove(work); // a copied install can hold read-only dirs; cleanup never replaces the result
  }
}

const lost = (d) => d.reduce((n, x) => n + Math.max(0, x.a - x.b), 0);
const gained = (d) => d.reduce((n, x) => n + Math.max(0, x.b - x.a), 0);

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === '--fetch') {
    if (!args[1]) { console.error('usage: builds.ts --fetch <dest dir> [corpus file] [split]'); process.exit(2); }
    for (const d of fetchRepos(args[1], readRepos(args[2] || CORPUS, args[3] ?? 'dev'))) console.log(d);
    process.exit(0);
  }
  const opt = (k) => {
    const i = args.indexOf(k); if (i < 0) return null; const v = args[i + 1];
    if (v == null || v.startsWith('--')) { console.error(`${k} needs a value`); process.exit(2); }
    args.splice(i, 2); return v;
  };
  const jsonOut = opt('--json'); const mdOut = opt('--md'); const show = Number(opt('--show') ?? 10);
  const [oldB, newB, ...dirs] = args;
  if (!oldB || !newB || !dirs.length) { console.error('usage: builds.ts <old codegraph.js> <new codegraph.js> <dir ...> [--json out] [--md out] [--show N]'); process.exit(2); }

  const results = [];
  for (const dir of dirs) {
    const a = graph(oldB, dir); const b = graph(newB, dir);
    const row: Record<string, any> = { repo: path.basename(path.resolve(dir)), old: a.size ?? null, new: b.size ?? null, ms: [a.ms, b.ms] };
    if (a.error || b.error) { row.verdict = 'FAILED'; row.error = a.error ? `old: ${a.error}` : `new: ${b.error}`; } else {
      row.diff = diffCanonical(a.canon, b.canon);
      row.verdict = Object.keys(row.diff).length ? 'DIFFER' : 'SAME';
    }
    results.push(row);
    const counts = Object.entries<any>(row.diff ?? {}).map(([c, d]) => `${c} -${lost(d)} +${gained(d)}`).join(', ');
    console.log(`${row.verdict.padEnd(7)} ${row.repo.padEnd(12)} ${row.old ? `${row.old.edges} -> ${row.new.edges} edges` : ''}  ${counts}${row.error ? row.error : ''}`);
    for (const [c, d] of Object.entries<any>(row.diff ?? {})) for (const x of d.slice(0, show)) console.log(`          ${c} ${x.a} -> ${x.b}  ${x.key}`);
  }

  if (mdOut) {
    const md = ['## codegraph build edge diff', '', `old \`${codegraph.version(oldB) ?? oldB}\` → new \`${codegraph.version(newB) ?? newB}\``, '',
      '| repo | verdict | edges old → new | edges −/+ | nodes −/+ | unresolved −/+ |', '|---|---|---|---|---|---|'];
    const pm = (r, c) => (r.diff?.[c] ? `−${lost(r.diff[c])} / +${gained(r.diff[c])}` : '0');
    for (const r of results) md.push(`| ${r.repo} | ${r.verdict}${r.error ? `: ${r.error.replaceAll('|', '/')}` : ''} | ${r.old ? `${r.old.edges} → ${r.new.edges}` : ''} | ${pm(r, 'edges')} | ${pm(r, 'nodes')} | ${pm(r, 'unresolved')} |`);
    for (const r of results.filter((x) => x.diff?.edges)) {
      md.push('', `<details><summary>${r.repo}: first ${Math.min(show, r.diff.edges.length)} of ${r.diff.edges.length} differing edges (old count → new count)</summary>`, '', '```');
      // joined edge columns: kind, line, col, ref, resolvedBy, provenance, src file/name/lang/kind, dst kind/name/qname/file/start/end
      for (const x of r.diff.edges.slice(0, show)) md.push(`${x.a} -> ${x.b}  ${x.key}`);
      md.push('```', '', '</details>');
    }
    fs.writeFileSync(mdOut, `${md.join('\n')}\n`);
  }
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ old: oldB, new: newB, adapterSha256: adapterHash('codegraph'), results }, null, 1));
  process.exit(results.every((r) => r.verdict === 'SAME') ? 0 : 1);
}
