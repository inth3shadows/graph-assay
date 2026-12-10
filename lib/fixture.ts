// Keep evaluation answers out of a subject's input; score original and anonymous canary copies alike.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { joinedEdges } from './snapshot.ts';
import { chainMatch, definedNames, present as hasEdge } from './expect.ts';
import { placeFixtureInstall } from './fixture-install.ts';
import type { ExpectEdge, Snapshot, SnapshotNode } from './types.ts';

export { FIXTURE_INSTALL, placeFixtureInstall } from './fixture-install.ts';

const HIDDEN = new Set(['expect.json', '.git', '.claude', '.codex', '.agents', 'AGENTS.md', 'CLAUDE.md', '.mcp.json']);
// Drupal writes PHP in .module/.install/.theme/.inc files; they get the PHP rules below.
const PHP = /\.(?:php|module|install|theme|inc)$/;
const comment = (file) => /\.pyi?$/.test(file) ? '#' : /\.luau?$/.test(file) ? '--' : /\.vue$/.test(file) ? '<!--'
  : PHP.test(file) || /\.(?:[cm]?[jt]sx?|go|java|rs|c|h|cpp|hpp|cs|kts?|swift)$/.test(file) ? '//' : null;

/** Whether copyFixture leaves `file` (a path under `source`) out of a subject's copy. */
export function fixtureHides(source: string, file: string): boolean {
  const name = path.basename(file);
  return HIDDEN.has(name) || name.startsWith('.codegraph') || /^\.env(?:\.|$)/.test(name)
    || file === path.join(source, 'node_modules'); // stray: the install is node_modules.fixture/
}

/** Copies source only. Canary comments append after the original source, preserving its coordinates. */
export function copyFixture(source, target, { canary = false } = {}) {
  fs.cpSync(source, target, { recursive: true, filter: (file) => {
    if (fixtureHides(source, file)) return false;
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('fixture input contains a symlink');
    return true;
  } });
  placeFixtureInstall(target);
  if (!canary) return null;
  const marker = `CGQA_CANARY_${randomBytes(16).toString('hex')}`;
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && comment(file)) {
        let suffix = `\n${comment(file)} ${marker}\n`;
        // A Vue file's top level is HTML: a comment after the last block is outside every block.
        if (file.endsWith('.vue')) suffix = `\n<!-- ${marker} -->\n`;
        if (PHP.test(file)) {
          const text = fs.readFileSync(file, 'utf8');
          const opens = text.match(/<\?php\b/g) ?? []; const closes = text.match(/\?>/g) ?? [];
          // Support a single PHP block, open at EOF or ending in ?>. Do not guess the state of
          // mixed templates or tag-like strings: an explicit error is safer than injecting text.
          if (opens.length !== 1 || !/^(?:#![^\n]*\n)?\s*<\?php\b/.test(text) || closes.length > 1
            || (closes.length && !/\?>\s*$/.test(text))) throw new Error('canary cannot safely annotate mixed PHP templates');
          if (closes.length) suffix = `\n<?php /* ${marker} */ ?>\n`;
        }
        fs.appendFileSync(file, suffix);
        files.push(path.relative(target, file).split(path.sep).join('/'));
      }
    }
  };
  visit(target);
  if (!files.length) throw new Error('canary has no supported source files');
  return { marker, files: files.sort() };
}

export function markerLeaks(snapshot, marker) {
  return [...snapshot.nodes.flatMap((n) => [n.name, n.qname]), ...snapshot.edges.map((e) => e.ref),
    ...snapshot.unresolved.map((u) => u.name)].filter((value) => typeof value === 'string' && value.includes(marker));
}

const show = (e) => `${e.from} -${e.kind}-> ${e.to}${e.toLine ? `@${e.toLine}` : ''}`;
/**
 * #217: a decoy (#186) names its target as the guarded PR's build names that node. A later build that renames or moves
 * the node and still links the caller to it matches no `wrong` edge, so the decoy would read FIXED and hide the guess.
 * This returns the caller's GUESSED edges of the decoy's kind to a node whose name ends like the target's (`title` for
 * `Dashboard.title`, `Dashboard::title` or `Dashboard.props.title`), outside the caller's own span unless the caller
 * is a file; the caller rule is hasCaller's (#34). Called only when no edge matched the target itself (the verdict is
 * still FIXED), so any edge it returns reaches a renamed, moved or re-lined copy and makes the decoy CHANGED.
 * A decoy guards a guessing rule, so only guesses count: a correct resolution is asserted and often shares the
 * target's last name (`Bar::run` beside a `Foo::run` decoy), and an edge to the caller's own local is no relink either;
 * a build without the PR's heuristic stays FIXED. A renamed copy the build asserts is not caught (known limit).
 */
// The last segment of a qualified name, as chainMatch reads segments: split on `::` first, then drop that segment's
// signature, then take what follows its last `.` (a segment holding `/`, a path or route, is kept whole).
const tail = (q: string) => {
  const last = q.split('::').pop() ?? '';
  return last.includes('/') ? last : last.replace(/\(.*\)$/, '').split('.').pop() ?? '';
};
function decoyRelinked(snapshot: Snapshot, x: ExpectEdge, defined: (file: string) => Set<string>): string[] {
  const want = tail(x.to.slice(x.to.indexOf(':') + 1));
  const byId = new Map<string, SnapshotNode>(snapshot.nodes.map((n) => [n.id, n]));
  // A file caller spans its whole file: every node there would read as its own, so no span is excluded for it.
  const inside = (t: SnapshotNode, s: SnapshotNode) => s.kind !== 'file' && t.file === s.file && t.start >= s.start && t.end <= s.end;
  return snapshot.edges.flatMap((e) => {
    const s = byId.get(e.src); const t = byId.get(e.dst);
    if (!e.provenance || e.kind !== x.kind || !s || !t || inside(t, s) || !want || tail(t.qname ?? t.name) !== want) return [];
    if ((x.fromFile && s.file !== x.fromFile) || !chainMatch(s.qname ?? s.name, x.from, defined(s.file), { file: s.file })) return [];
    return [`${s.qname ?? s.name} -${e.kind} (guessed)-> ${t.file}:${t.qname ?? t.name}`];
  });
}

/** How a decoy's CHANGED detail starts when its caller guesses a renamed or moved copy of its target (#217). The
 *  fixture and PR watches and the maintainer Action read it to tell a decoy hit from a lost caller (#216, #231). */
export const DECOY_RELINKED = 'decoy relinked:';

/** Same endpoint/provenance rules for ordinary replay and its canary, with no subject-specific names. */
export function scoreFixture(snapshot, expect) {
  const have = joinedEdges(snapshot); const defined = definedNames(snapshot);
  const present = (x) => hasEdge(x, have, defined);
  const asserted = have.filter((h) => h.prov === null);
  const wrong = expect.wrong.filter((x) => hasEdge(x, asserted, defined));
  const guessed = expect.wrong.filter((x) => !wrong.includes(x) && present(x));
  // SPEC §4: a guess never satisfies a `right` edge; one only a guess holds is missing, listed in guessOnly.
  const missing = expect.right.filter((x) => !hasEdge(x, asserted, defined));
  const guessOnly = missing.filter((x) => present(x));
  // FIXED means the wrong edge is gone from a graph that holds its caller: an empty or partial index
  // (a failed parse, a subject missing a language) must not read as a fix.
  // One caller rule (#34): a node in `fromFile` (when set) whose name chain matches `from` as an edge source
  // would (chainMatch), with the guard's path rule (see chainMatch's `file`). A file node's name is its path;
  // it counts only when its file was read: a definition, or an edge from it (a script of top-level calls).
  const read = new Set(have.map((h) => h.sfile));
  const hasCaller = (x) => snapshot.nodes.some((n) => (!x.fromFile || n.file === x.fromFile)
    && (n.kind !== 'file' || defined(n.file).size > 0 || read.has(n.file))
    && chainMatch(n.qname ?? n.name, x.from, defined(n.file), { file: n.file }));
  const absent = [...new Set([...expect.wrong, ...expect.right].filter((x) => !hasCaller(x)).map((x) => x.from))];
  let verdict = wrong.length || (!expect.wrong.length && missing.length) ? 'BROKEN' : guessed.length ? 'GUESSED' : missing.length ? 'CHANGED' : 'FIXED';
  if (verdict === 'FIXED' && absent.length) verdict = 'CHANGED';
  const relinked = verdict === 'FIXED' && expect.decoy ? decoyRelinked(snapshot, expect.wrong[0], defined) : [];
  if (relinked.length) verdict = 'CHANGED';
  const detail = relinked.length ? `${DECOY_RELINKED} no edge to ${expect.wrong[0].to}, but the caller guesses a node named like it: ${relinked.join('; ')}`
    : verdict === 'CHANGED' && !missing.length ? `caller not in graph: ${absent.join(', ')}` : wrong.length ? wrong.map(show).join('; ') : guessed.length ? `guessed ${guessed.map(show).join('; ')}` : missing.length ? `missing ${missing.map(show).join('; ')}${guessOnly.length ? ` (only guessed: ${guessOnly.map(show).join('; ')})` : ''}` : '';
  return { verdict, detail, guessOnly: guessOnly.map(show) };
}
