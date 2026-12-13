// Keep evaluation answers out of a subject's input; score original and anonymous canary copies alike.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { joinedEdges } from './snapshot.ts';
import { chainMatch, definedNames, present as hasEdge } from './expect.ts';
import { placeFixtureInstall } from './fixture-install.ts';
import type { Expectation, ExpectEdge, Snapshot, SnapshotNode } from './types.ts';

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
type Definitions = ReturnType<typeof definedNames>;

const GO_TYPES = new Set(['class', 'interface', 'struct', 'type', 'type_alias']);
const GO_CALLABLES = new Set(['function', 'method', 'test']);
const goSource = (node: SnapshotNode) => node.language === 'go' || node.file.endsWith('.go');
const goTest = (file: string) => file.endsWith('_test.go');

/** Cross-file receiver evidence comes from package-level Go types. The snapshot does not
 * record package names, so use the directory and keep test-only declarations out of regular files. */
function callerDefinitions(snapshot: Snapshot, defined: Definitions): Definitions {
  const goNodes = snapshot.nodes.filter(goSource);
  const goFiles = new Set(goNodes.map((n) => n.file));
  const callables = new Map<string, SnapshotNode[]>();
  for (const n of goNodes) if (GO_CALLABLES.has(n.kind))
    (callables.get(n.file) ?? callables.set(n.file, []).get(n.file)).push(n);
  const types = new Map<string, { regular: Set<string>; test: Set<string> }>();
  for (const n of goNodes) {
    if (!GO_TYPES.has(n.kind)) continue;
    const owner = (n.qname ?? n.name).split('::').slice(0, -1).join('::');
    const local = callables.get(n.file)?.some((p) => p.start <= n.start && n.end <= p.end
      && (p.start < n.start || n.end < p.end || owner === (p.qname ?? p.name)));
    if (local) continue;
    const dir = path.posix.dirname(n.file);
    const scope = types.get(dir) ?? { regular: new Set<string>(), test: new Set<string>() };
    (goTest(n.file) ? scope.test : scope.regular).add(n.name);
    types.set(dir, scope);
  }
  return (file) => {
    const local = defined(file);
    const nearby = goFiles.has(file) ? types.get(path.posix.dirname(file)) : undefined;
    if (!nearby) return local;
    return new Set([...local, ...nearby.regular, ...(goTest(file) ? nearby.test : [])]);
  };
}

function goReceiver(part: string | undefined): string | undefined {
  let name = part?.trim() ?? '';
  if (name.startsWith('(') && name.endsWith(')')) name = name.slice(1, -1).trim();
  name = name.replace(/^\*\s*/, '').replace(/(?:\[.*\]|\([^()]*\))$/, '').trim();
  return /^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(name) ? name : undefined;
}

type CallerMatch = (node: SnapshotNode, edge: ExpectEdge, strictPaths?: boolean) => boolean;

/** Go method caller evidence includes the receiver, even when its type is in another file. */
function callerMatcher(snapshot: Snapshot, defined: Definitions): CallerMatch {
  const definedInScope = callerDefinitions(snapshot, defined);
  const byId = new Map(snapshot.nodes.map((n) => [n.id, n]));
  const owners = new Map<string, Set<string>>();
  for (const edge of snapshot.edges) {
    if (edge.kind !== 'contains' || edge.provenance != null) continue;
    const owner = byId.get(edge.src);
    const method = byId.get(edge.dst);
    if (!owner || !method || method.kind !== 'method' || !GO_TYPES.has(owner.kind) || !goSource(method) || !goSource(owner)
      || path.posix.dirname(owner.file) !== path.posix.dirname(method.file)) continue;
    const receiver = goReceiver(owner.name);
    if (!receiver) continue;
    const names = owners.get(method.id) ?? new Set<string>();
    names.add(receiver);
    owners.set(method.id, names);
  }

  return (node, edge, strictPaths = true) => {
    if (edge.fromFile && node.file !== edge.fromFile) return false;
    const name = node.qname ?? node.name;
    const names = definedInScope(node.file);
    const options = { file: strictPaths ? node.file : undefined };
    if (node.kind !== 'method' || !goSource(node)) return chainMatch(name, edge.from, names, options);

    const actual = name.split('::');
    const expected = edge.from.split('::');
    const rawReceiver = actual.at(-2);
    const named = goReceiver(rawReceiver);
    const ownerNames = owners.get(node.id);
    const owned = ownerNames?.size === 1 ? [...ownerNames][0] : undefined;
    const receiver = named ?? owned;
    if (!receiver || goReceiver(expected.at(-2)) !== receiver) return false;
    actual.splice(actual.length - (named ? 2 : 1), named ? 1 : 0, receiver);
    expected[expected.length - 2] = receiver;
    return chainMatch(actual.join('::'), expected.join('::'), names, options);
  };
}

function decoyRelinked(snapshot: Snapshot, x: ExpectEdge, callerMatches: CallerMatch): string[] {
  const want = tail(x.to.slice(x.to.indexOf(':') + 1));
  const byId = new Map<string, SnapshotNode>(snapshot.nodes.map((n) => [n.id, n]));
  // A file caller spans its whole file: every node there would read as its own, so no span is excluded for it.
  const inside = (t: SnapshotNode, s: SnapshotNode) => s.kind !== 'file' && t.file === s.file && t.start >= s.start && t.end <= s.end;
  return snapshot.edges.flatMap((e) => {
    const s = byId.get(e.src); const t = byId.get(e.dst);
    if (!e.provenance || e.kind !== x.kind || !s || !t || inside(t, s) || !want || tail(t.qname ?? t.name) !== want) return [];
    if (!callerMatches(s, x)) return [];
    return [`${s.qname ?? s.name} -${e.kind} (guessed)-> ${t.file}:${t.qname ?? t.name}`];
  });
}

/** How a decoy's CHANGED detail starts when its caller guesses a renamed or moved copy of its target (#217). The
 *  fixture and PR watches and the maintainer Action read it to tell a decoy hit from a lost caller (#216, #231). */
export const DECOY_RELINKED = 'decoy relinked:';

/** FIXED needs evidence that the subject indexed the caller. Imports and guessed edges can
 * survive an incomplete parse, so a file node needs a definition or an asserted body edge. */
function absentCallers(snapshot: Snapshot, expect: Expectation, asserted: ReturnType<typeof joinedEdges>, defined: Definitions, callerMatches: CallerMatch): string[] {
  const definitions = new Set(snapshot.nodes.filter((n) => n.kind !== 'file' && n.kind !== 'import').map((n) => n.file));
  const outgoing = new Set(asserted.filter((h) => h.skind === 'file' && h.kind !== 'imports' && h.kind !== 'contains').map((h) => h.sfile));
  const imports = new Set(asserted.filter((h) => h.skind === 'file' && h.kind === 'imports').map((h) => h.sfile));
  const rightSources = asserted.filter((h) => expect.right.some((right) => hasEdge(right, [h], defined)));
  const paths = new Set([...snapshot.files.map((f) => f.path), ...snapshot.nodes.map((n) => n.file)]);

  const hasCaller = (x: ExpectEdge) => snapshot.nodes.some((node) => {
    const file = node.file;
    if (node.kind === 'file') {
      return (definitions.has(file) || outgoing.has(file) || (x.kind === 'imports' && imports.has(file)))
        && callerMatches(node, x);
    }
    if (callerMatches(node, x)) return true;
    // Let an asserted right edge prove a package-qualified caller or a slash operator, using
    // the same name normalization as present(). Keep route patterns and file prefixes literal.
    const qname = node.qname ?? node.name;
    if (node.kind === 'route' || !(qname.includes('/') || x.from.includes('/'))) return false;
    const ext = path.posix.extname(file);
    const literalPath = (part: string, fromExpectation: boolean) => {
      if (part.startsWith('route:')) return true;
      if (!part.includes('/') || part === file) return false;
      if (paths.has(part) || /^(?:\.{1,2})?\//.test(part)) return true;
      // A path explicitly named by the fixture can be missing from the snapshot. Treat it
      // literally, except for the name of a C++ slash operator.
      if (fromExpectation) return !/^operator\/(?:=)?(?:\(|$)/.test(part);
      // A domain-qualified package in a subject's Go symbol can itself end in .go.
      const goPackage = goSource(node) && /^[\w-]+(?:\.[\w-]+)+\//.test(part);
      return !goPackage && !!ext && part.endsWith(ext);
    };
    const strict = qname.split('::').some((part) => literalPath(part, false))
      || x.from.split('::').some((part) => literalPath(part, true));
    return !strict && callerMatches(node, x, false) && rightSources.some((h) =>
      h.sfile === file && h.sname === qname && h.skind === node.kind && h.sstart === node.start && h.send === node.end);
  });
  return [...new Set([...expect.wrong, ...expect.right].filter((x) => !hasCaller(x)).map((x) => x.from))];
}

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
  let verdict = wrong.length || (!expect.wrong.length && missing.length) ? 'BROKEN' : guessed.length ? 'GUESSED' : missing.length ? 'CHANGED' : 'FIXED';
  // A real relink is more specific evidence than a lost caller. A file can have a top-level
  // decoy guess even if the subject found no definitions or asserted outgoing edges there.
  let relinked: string[] = [];
  let absent: string[] = [];
  if (verdict === 'FIXED') {
    const callerMatches = callerMatcher(snapshot, defined);
    if (expect.decoy) relinked = decoyRelinked(snapshot, expect.wrong[0], callerMatches);
    if (!relinked.length) absent = absentCallers(snapshot, expect, asserted, defined, callerMatches);
    if (relinked.length || absent.length) verdict = 'CHANGED';
  }
  const detail = relinked.length ? `${DECOY_RELINKED} no edge to ${expect.wrong[0].to}, but the caller guesses a node named like it: ${relinked.join('; ')}`
    : verdict === 'CHANGED' && !missing.length ? `caller not in graph: ${absent.join(', ')}` : wrong.length ? wrong.map(show).join('; ') : guessed.length ? `guessed ${guessed.map(show).join('; ')}` : missing.length ? `missing ${missing.map(show).join('; ')}${guessOnly.length ? ` (only guessed: ${guessOnly.map(show).join('; ')})` : ''}` : '';
  return { verdict, detail, guessOnly: guessOnly.map(show) };
}
