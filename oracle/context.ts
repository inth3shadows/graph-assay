// One oracle run's inputs and the state every track shares: the options (from argv and ORACLE_*), the
// SCIP index with its definitions and references, the subject's snapshot and joined edges, source
// lines, the rule switch, and the skip counts. Nothing here runs at import time: createContext does
// the loading, so a track can be driven in-process from a test.
import { loadScip, repoPath } from '../lib/scip.ts';
import { loadSnapshot, joinedEdges } from '../lib/snapshot.ts';
import { SAFE_GIT } from '../lib/sandbox.ts';
import * as codegraph from '../lib/subjects/codegraph.ts';
import { braces } from './braces.ts';
import { goTypes } from './go-types.ts';
import { certainAnswers } from './rust-index.ts';
import { plainPath, rustRules } from './rust-rules.ts';
import { TS_JS, tsBindings } from './ts-ast.ts';
import { SOURCES } from './sources.ts';
import { CTOR, defName, isLocal, rangeOf, reLit, scipKind, segs, unctor } from './symbols.ts';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** One reference of the oracle on a line: its columns and symbol. */
export interface OracleRef { start: number; end: number; symbol: string }

export interface Options {
  repo: string;
  scipFile: string;
  out?: string;
  /** ORACLE_LANG: python, go, jvm, rust, ts, or unset (TS/JS). */
  lang?: string;
  /** ORACLE_MODE=missing: the inverse check; anything else is the forward check. */
  missing: boolean;
  redact: boolean;
  allSites: boolean;
  /** ORACLE_SHOW: top groups to print per candidate bucket. */
  show: number;
  /** ORACLE_DISABLE: rule names (the strings passed to on()) switched off. */
  disabled: Set<string>;
  /** ORACLE_EXCLUDE, raw: comma-separated vendored/generated path prefixes. */
  exclude: string;
  /** ORACLE_SNAPSHOT: the subject's graph as a snapshot v1 file, instead of <repo>/.codegraph. */
  snapshot?: string;
  /** ORACLE_SUBJECT_FAILED, set by run.sh (SPEC §8). */
  subjectFailed?: string;
  /** What leads outside the checkout and stayed closed to the indexer, by its name in the checkout (ORACLE_NOT_OPENED, a file that run.sh sets). */
  notOpened?: string[];
}

export const LANG_VALUES = ['ts', 'python', 'go', 'jvm', 'rust'];
/** Why `lang` is refused, or null for a known one (or unset). */
export const langError = (lang?: string) => lang && !LANG_VALUES.includes(lang)
  ? `ORACLE_LANG=${lang}: expected ts (or unset) for TS/JS, python, go, jvm or rust` : null;

/** The options oracle.ts reads from its command line and environment. */
export function optionsFromEnv(argv: string[], env: typeof process.env): Options {
  const [repo, scipFile, out] = argv;
  const redact = env.ORACLE_REDACT === '1';
  return {
    repo, scipFile, out, lang: env.ORACLE_LANG, missing: env.ORACLE_MODE === 'missing', redact,
    // ORACLE_ALLSITES=1 (tests): out.json also lists every compared site with its bucket key, agreements included.
    allSites: env.ORACLE_ALLSITES === '1' && !redact,
    show: redact ? 0 : Number(env.ORACLE_SHOW ?? 0),
    disabled: new Set((env.ORACLE_DISABLE ?? '').split(',').filter(Boolean)),
    // a list too long for one environment variable comes in a file (tools/reference.ts)
    exclude: env.ORACLE_EXCLUDE || (env.ORACLE_EXCLUDE_FILE ? fs.readFileSync(env.ORACLE_EXCLUDE_FILE, 'utf8') : ''),
    snapshot: env.ORACLE_SNAPSHOT || undefined,
    subjectFailed: env.ORACLE_SUBJECT_FAILED || undefined,
    notOpened: env.ORACLE_NOT_OPENED ? JSON.parse(fs.readFileSync(env.ORACLE_NOT_OPENED, 'utf8')) : undefined,
  };
}

// SPEC §2: columns in different encodings are never compared. The oracle's encoding per document is
// its SCIP `position_encoding` when set, else the indexer's (scip-typescript and scip-python write
// UTF-16 code units, scip-go UTF-8 bytes); unknown otherwise. A subject's is its snapshot capability.
const TOOL_ENCODING = { 'scip-typescript': 'utf16', 'scip-python': 'utf16', 'scip-go': 'utf8' };

export type Context = ReturnType<typeof createContext>;

export function createContext(opts: Options) {
  const { repo, lang } = opts;
  // An unknown language would otherwise read as TS/JS and filter every edge out (#30 review F5).
  if (langError(lang)) throw new Error(langError(lang));
  const on = (rule: string) => !opts.disabled.has(rule);
  // The SCIP index: binary .scip, or decoded .json. The subject's graph: a snapshot v1 file
  // (ORACLE_SNAPSHOT), or else exported from <repo>/.codegraph by the codegraph adapter.
  // Only the documents inside the repository (#325): `go test` lists build-cache files outside it.
  const index = loadScip(opts.scipFile, repo);
  // Rust: only the certain answers of the index, and only of files at the commit (rust-index.ts)
  const certain = lang === 'rust' ? certainAnswers(index, repo, new Set(repoFiles(repo))) : null;
  const loaded = opts.snapshot ? loadSnapshot(opts.snapshot) : codegraph.snapshot(repo);
  // SPEC §5, Rust: `r#async` is the name `async`, as the index has it, and `<P as T>::f` the path `P::f`, however the subject writes it.
  const snap = !certain || !on('rust-raw-name') ? loaded : { ...loaded,
    nodes: loaded.nodes.map((n) => ({ ...n, name: plainPath(n.name) })),
    edges: loaded.edges.map((e) => ({ ...e, ref: e.ref && plainPath(e.ref) })),
    unresolved: loaded.unresolved.map((u) => ({ ...u, name: plainPath(u.name) })) };
  const allEdges = joinedEdges(snap);
  // The innermost class whose span holds `line` in `file` (from spans, not qualified names).
  const classAround = (file, line) => snap.nodes.filter((n) => n.kind === 'class' && n.file === file && n.start <= line && line <= n.end)
    .sort((a, b) => b.start - a.start)[0] ?? null;

  // A byte order mark as the file's indexer counts it: scip-typescript drops it, so TS/JS line-1 columns do
  // not count it (Y1); scip-python and scip-go count it (review round 5, Z1), so their lines keep it.
  const noBom = (file: string, text: string) => (TS_JS.test(file) ? text.replace(/^\uFEFF/, '') : text);
  const fileTexts = new Map<string, string>();
  const fileText = (file: string) => {
    if (!fileTexts.has(file)) {
      // a file outside the repository (a snapshot can name one too) reads as empty, never opened (#325)
      const p = repoPath(repo, file);
      try { fileTexts.set(file, p ? noBom(file, fs.readFileSync(p, 'utf8')) : ''); } catch { fileTexts.set(file, ''); }
    }
    return fileTexts.get(file);
  };
  const sources = new Map<string, string[]>();
  const lineOf = (file: string, line: number) => {
    if (!sources.has(file)) {
      const p = repoPath(repo, file);
      try { sources.set(file, p ? noBom(file, fs.readFileSync(p, 'utf8')).split(/\r?\n/) : []); } catch { sources.set(file, []); }
    }
    return sources.get(file)[line - 1] ?? '';
  };

  // symbol -> definition sites, and file:line -> references on that line
  const defs = new Map<string, { file: string; line: number }[]>();
  const refsAt = new Map<string, OracleRef[]>();
  // a local's or an object literal property's (`count0:`) name, read at its definition
  const localNames = new Map<string, string>();
  // a local's definition sites with the name's column, for the syntax tree (`ts-ast.ts`)
  const localDefs = new Map<string, { file: string; line: number; col: number }[]>();
  const scipFiles = new Set<string>();
  const docEncoding = new Map<string, string>();
  const subjectEncoding = snap.capabilities?.columnEncoding ?? 'unknown';
  const ASCII = /^[\x00-\x7f]*$/;
  // Every column the oracle uses is in UTF-16 code units, as its source lines are: a SCIP document's are
  // converted when it records UTF-8 or UTF-32 ones (scip-go, scip-java), so a token after non-ASCII text
  // is read where it is (#3). An ASCII line needs no conversion, and an unknown encoding has none.
  const utf16 = (file: string, line: number, n: number, encoding: string | undefined): number => {
    if (encoding !== 'utf8' && encoding !== 'utf32') return n;
    const text = lineOf(file, line);
    if (ASCII.test(text)) return n;
    return encoding === 'utf8' ? Buffer.from(text, 'utf8').subarray(0, n).toString('utf8').length : [...text].slice(0, n).join('').length;
  };
  const range16 = (file: string, o): number[] => {
    const r = rangeOf(o); const enc = docEncoding.get(file);
    return r.length === 4 ? [r[0], utf16(file, r[0] + 1, r[1], enc), r[2], utf16(file, r[2] + 1, r[3], enc)]
      : [r[0], utf16(file, r[0] + 1, r[1], enc), utf16(file, r[0] + 1, r[2], enc)];
  };
  // SPEC §2: a subject edge's column, in UTF-16 code units, or null when it cannot be compared: an
  // ASCII line reads the same in every encoding, any other needs the subject's and the document's known (#73).
  const columnOf = (e): number | null => {
    if (e.col == null) return null;
    if (ASCII.test(lineOf(e.sfile, e.line))) return e.col;
    if (!['utf8', 'utf16', 'utf32'].includes(docEncoding.get(e.sfile) ?? '')) return null;
    if (subjectEncoding === 'utf16') return e.col;
    if (subjectEncoding === 'utf8') return utf16(e.sfile, e.line, e.col, 'utf8');
    return subjectEncoding === 'codepoint' ? utf16(e.sfile, e.line, e.col, 'utf32') : null;
  };
  // SPEC §4 declaration sibling (`dts-sibling-impl`): a definition in a declaration file `X.d.ts` (`.d.mts`,
  // `.d.cts`) and the definition at the same descriptor path in its sibling `X.js` (`.mjs`, `.cjs`) of the same
  // directory are one callee, when SCIP indexes both: `require('../')` in a JS file resolves to the package's
  // index.d.ts, while the code that runs is index.js. References to the declaration are read as references to
  // the implementation (so every track, forward, missing and pairs, reads one target), and the declaration's
  // sites join the implementation's (below), so an edge to either holds it. Without a sibling definition
  // nothing changes, and the declaration keeps its `@decl` tag.
  const siblingOf = new Map<string, string>();
  if (on('dts-sibling-impl')) {
    const defined = new Set<string>();
    for (const doc of index.documents) for (const o of doc.occurrences ?? []) if ((o.symbol_roles ?? 0) & 1) defined.add(o.symbol);
    for (const sym of defined) {
      // `<pkg> <dirs>/\`X.d.ts\`/<descriptors>`: a symbol inside the file, not the file's own (`.../\`X.d.ts\`/`)
      const m = /`([^`/]+)\.d\.(m|c)?ts`\/(?=.)/.exec(sym);
      if (!m || sym.indexOf(m[0]) !== sym.lastIndexOf(m[0])) continue;
      const impl = sym.replace(m[0], `\`${m[1]}.${m[2] ?? ''}js\`/`);
      if (defined.has(impl)) siblingOf.set(sym, impl);
    }
    // A constructor the declaration declares and the implementation does not (`new X()` to
    // `X.d.ts/X#`<constructor>`().`) is read through its class, as every track unctors it to the class: the
    // reference moves to the implementation's class, keeping the constructor suffix. (Not by keeping the
    // declaration's class key as an alias of the merged sites: pairs.ts walks `defs` and would see it twice.)
    if (siblingOf.size) for (const doc of index.documents) for (const o of doc.occurrences ?? []) {
      if ((o.symbol_roles ?? 0) & 1) continue;
      const cls = unctor(o.symbol);
      if (siblingOf.has(o.symbol)) o.symbol = siblingOf.get(o.symbol);
      else if (cls !== o.symbol && siblingOf.has(cls)) o.symbol = siblingOf.get(cls) + o.symbol.slice(cls.length);
    }
  }
  for (const doc of index.documents) {
    const file = doc.relative_path;
    scipFiles.add(file);
    docEncoding.set(file, { 1: 'utf8', 2: 'utf16', 3: 'utf32' }[doc.position_encoding] ?? TOOL_ENCODING[index.metadata?.tool_info?.name] ?? 'unknown');
    for (const o of doc.occurrences ?? []) {
      const [line, start, a, b] = range16(file, o);
      const end = b === undefined ? a : b;
      if ((o.symbol_roles ?? 0) & 1) {
        // `local N` symbols are numbered per document
        const sym = o.symbol.startsWith('local ') ? `${file}#${o.symbol}` : o.symbol;
        const list = defs.get(sym) ?? [];
        list.push({ file, line: line + 1 });
        defs.set(sym, list);
        if (b === undefined && (isLocal(sym) || sym.endsWith(':'))) {
          // a quoted property name (`'q': () => 1`) is its text without the quotes
          localNames.set(sym, lineOf(file, line + 1).slice(start, a).replace(/^(['"`])(.*)\1$/s, '$2'));
          localDefs.set(sym, [...(localDefs.get(sym) ?? []), { file, line: line + 1, col: start }]);
        }
      } else {
        const key = `${file}:${line + 1}`;
        const list = refsAt.get(key) ?? [];
        list.push({ start, end, symbol: o.symbol.startsWith('local ') ? `${file}#${o.symbol}` : o.symbol });
        refsAt.set(key, list);
      }
    }
  }

  const rust = certain ? rustRules({ index, fileText, lineOf, range16 }) : null;

  // `dts-sibling-impl` (above): the declaration's sites are the implementation's too, after the implementation's
  // own (so a missing-direction unit is not tagged `@decl`), and the declaration symbol no longer stands alone.
  for (const [decl, impl] of siblingOf) { defs.set(impl, [...(defs.get(impl) ?? []), ...(defs.get(decl) ?? [])]); defs.delete(decl); }
  // A constructor only the declaration declares moves with its class, as its references did, so pairs.ts canons an
  // edge to the declared constructor node to the implementation's class, the oracle's pair (as before the rule).
  if (siblingOf.size) for (const sym of [...defs.keys()]) {
    const cls = unctor(sym);
    if (cls === sym || !siblingOf.has(cls)) continue;
    const impl = siblingOf.get(cls) + sym.slice(cls.length);
    defs.set(impl, [...(defs.get(impl) ?? []), ...defs.get(sym)]); defs.delete(sym);
  }

  // ORACLE_LANG=python / go / jvm / rust for a scip-python / scip-go / scip-java / rust-analyzer index; TS/JS otherwise.
  const LANGS = new Set({ python: ['python'], jvm: ['java', 'kotlin'], go: ['go'], rust: ['rust'] }[lang] ?? ['typescript', 'tsx', 'javascript', 'jsx']);
  const PY = lang === 'python';
  const GO_LIKE = lang === 'go' || lang === 'jvm';
  const CALL_KINDS = new Set(['calls', 'instantiates']);
  // SPEC §1, §7: the corpus entry's vendored/generated path prefixes (ORACLE_EXCLUDE, comma-separated)
  // are not project code: a call from or to them leaves every denominator, and the waterfall counts them.
  const EXCLUDE = on('corpus-exclude') ? opts.exclude.split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean) : [];
  const excluded = (file: string) => EXCLUDE.some((p) => file === p || file.startsWith(`${p}/`));
  // SPEC §7 file steps: files in corpus (minus exclusions) -> in a supported language -> indexed by the
  // subject -> indexed by the oracle. A Git checkout lists tracked files; any other directory is walked
  // (dot entries, node_modules and symlinks left out).
  const SUPPORTED = ({ python: SOURCES.python, go: SOURCES.go, jvm: SOURCES.jvm, rust: SOURCES.rust } as Record<string, RegExp>)[lang] ?? SOURCES.ts;
  const waterfall = () => {
    const all = repoFiles(repo); const kept = all.filter((f) => !excluded(f)); const supported = kept.filter((f) => SUPPORTED.test(f));
    const bySubject = new Set(snap.nodes.filter((n) => LANGS.has(n.language)).map((n) => n.file));
    return { filesInCorpus: kept.length, excluded: all.length - kept.length, supportedLanguage: supported.length,
      indexedBySubject: supported.filter((f) => bySubject.has(f)).length, indexedByOracle: supported.filter((f) => scipFiles.has(f)).length };
  };

  // Everything left out of the buckets, by reason, so the coverage waterfall (SPEC §7) is published
  // next to them: `skipped` in out.json. Bucket keys never include these.
  const skipped: Record<string, number> = {};
  const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; return true; };
  // Every compared site, with its bucket key (ORACLE_ALLSITES).
  const allSites = [];
  /** Reference sites the missing check skipped by a rule (`skip-*`): the pair track leaves out pairs only they carry. */
  const skippedUnits = [];

  // SPEC §2: the target node holds the callee only if it is named like it, not merely if its span
  // contains the definition (a class edge on `Req().prepare()` is not an edge to `prepare`). Either
  // name counts: the definition's (an aliased import, `import { a as b }`) or the one called at the
  // site (scip-typescript's `attendance0:` for property `attendance`, `<get>x`, Java `<init>`).
  // SPEC §4 constructor: a constructor node stands for its class, and a class node for a constructor.
  const sameCallee = (e, name, sym) => {
    const callee = defName(sym);
    return e.tname === name || e.tname === callee || (!rust && (CTOR.has(e.tname) || (CTOR.has(callee) && e.tkind === 'class')));
  };
  // codegraph starts `const x =\n  (...) =>` at the arrow's line; SCIP at the declaration's.
  // So a same-named definition up to two lines above the target's start is the same symbol
  // (SPEC §2 DEF_SLACK), unless another subject node of that name holds the definition: then the
  // definition is that node, not the target (`def-slack-own-node`, SPEC §5). Without the check, a
  // wrong edge to a one-line method declared right below a same-named one scores `ok` (#78).
  // Only a node that can itself be a call's definition counts: a value node (`const W = wrap(\n
  // function W…)`'s constant) shares the name of the function it holds and must not take the slack
  // away. A node holds the definition when it starts on or below its line, above the target, or spans
  // it from above (a decorated definition started at its decorator). A node that encloses the target
  // holds nothing, whatever its kind (`forwardRef(function W…)` given a function node of its own).
  // Not `type` / `type_alias`: a type alias names no callable.
  const DEF_KINDS = new Set(['function', 'method', 'class', 'struct', 'interface', 'trait', 'protocol', 'enum',
    'union', 'test', 'component', 'constructor']);
  const defNodes = new Map<string, Array<{ start: number; end: number }>>();
  for (const n of snap.nodes) {
    if (!DEF_KINDS.has(n.kind)) continue;
    const key = `${n.file}\0${n.name}`;
    const list = defNodes.get(key);
    if (list) list.push({ start: n.start, end: n.end }); else defNodes.set(key, [{ start: n.start, end: n.end }]);
  }
  const slackHeldElsewhere = (file: string, name: string, def: number, start: number, end: number) =>
    on('def-slack-own-node') && (defNodes.get(`${file}\0${name}`) ?? []).some((n) => !(n.start <= start && end <= n.end)
      && ((n.start >= def && n.start < start) || (n.start < def && def <= n.end)));
  const inSlack = (x, e, name) => name === e.tname && x.line >= e.tstart - 2
    && !slackHeldElsewhere(e.tfile, e.tname, x.line, e.tstart, e.tend);
  const inTarget = (d, e, name, sym) => d && (!on('callee-name') || sameCallee(e, name, sym))
    && d.some((x) => x.file === e.tfile && x.line <= e.tend && (x.line >= e.tstart || inSlack(x, e, name)));
  // SPEC §4 overload set, Python: scip-python defines an `@overload`ed function at its first stub, and
  // a subject may keep only the implementation. From a stub's line, the line of its implementation: the
  // first `def` of that name at the stub's indentation with no `@overload` above it, before the
  // enclosing block ends (so never another class's method of the name). Null when there is none.
  // The decorators right above line `l`, each by its first line. A decorator may span lines
  // (`@deprecated(\n  "m",\n)`): walking up, a line that closes more brackets than it opens belongs to
  // the decorator that opened them.
  // A Python file's lines with string literals and `#` comments blanked (line breaks kept), so a bracket in
  // `"smile :)"`, `# see f)` or a triple-quoted message spanning lines is not counted.
  const pyBlanked = new Map<string, string[]>();
  const pyLine = (file: string, l: number): string => {
    let lines = pyBlanked.get(file);
    if (!lines) {
      const t = fileText(file); let out = ''; let i = 0;
      while (i < t.length) {
        const c = t[i];
        if (c === '#') { while (i < t.length && t[i] !== '\n') { out += ' '; i++; } continue; }
        if (c === '"' || c === "'") {
          const q = t.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
          out += ' '.repeat(q.length); i += q.length;
          while (i < t.length && !t.startsWith(q, i)) {
            if (t[i] === '\\') { out += ' ' + (t[i + 1] === '\n' ? '\n' : ' '); i += 2; continue; }
            if (q.length === 1 && t[i] === '\n') break;
            out += t[i] === '\n' ? '\n' : ' '; i++;
          }
          if (t.startsWith(q, i)) { out += ' '.repeat(q.length); i += q.length; }
          continue;
        }
        out += c; i++;
      }
      pyBlanked.set(file, lines = out.split('\n'));
    }
    return lines[l - 1] ?? '';
  };
  const decoratorsAbove = (file: string, l: number): string[] => {
    const out: string[] = [];
    let open = 0;
    for (let k = l - 1; k > 0; k--) {
      const t = lineOf(file, k);
      const c = pyLine(file, k);
      open += (c.match(/[)\]}]/g) ?? []).length - (c.match(/[([{]/g) ?? []).length;
      if (open > 0) continue;
      // a comment or blank line may sit between decorators and the def (review round 7, C4)
      if (!c.trim()) continue;
      // on the blanked line: an `@` inside a string or docstring is no decorator (Y4)
      if (!/^\s*@/.test(c)) break;
      out.push(t); open = 0;
    }
    return out;
  };
  // the later `@overload` stubs of the set whose first stub is at a line, found on the walk to the implementation
  const laterStubs = new Map<string, number[]>();
  const overloads = new Map<string, number | null>();
  const overloadImpl = (file: string, line: number, name: string): number | null => {
    const key = `${file}\0${line}\0${name}`;
    const known = overloads.get(key);
    if (known !== undefined) return known;
    const stubs: number[] = [];
    const isDef = new RegExp(`^(\\s*)(?:async\\s+)?def\\s+${reLit(name)}\\b`);
    // the decorators right above a def, one per line
    const decorated = (l: number) => decoratorsAbove(file, l).some((t) => /^\s*@(?:[\w.]+\.)?overload\b/.test(t));
    const m = isDef.exec(lineOf(file, line));
    let impl: number | null = null;
    if (m && decorated(line)) {
      const last = fileText(file).split('\n').length;
      for (let l = line + 1; l <= last; l++) {
        const t = lineOf(file, l);
        if (/^\s*(#|$)/.test(t)) continue;
        if (/^\s*/.exec(t)![0].length < m[1].length) break;
        const n = isDef.exec(t);
        if (n && n[1] === m[1]) { if (!decorated(l)) { impl = l; break; } stubs.push(l); }
      }
    }
    overloads.set(key, impl);
    laterStubs.set(key, stubs);
    return impl;
  };
  /** The lines of an `@overload` set whose first stub SCIP defines at `line`: the later stubs and the
   * implementation, each of which a subject edge may name (SPEC §4; review rounds 7, 8: C1). A set with no
   * implementation (a Protocol, a `.pyi` stub) has its later stubs only. Empty for no set. */
  const overloadSet = (file: string, line: number, name: string): number[] => {
    const impl = overloadImpl(file, line, name);
    const stubs = laterStubs.get(`${file}\0${line}\0${name}`)!;
    return impl === null ? stubs : [...stubs, impl];
  };
  const defLines = new Map<string, Map<string, number[]>>();
  /** The line of a target's own definition; in Python the first `@overload` stub of its set, which stands for all of it (SPEC §4). */
  const firstStub = (e: { tfile: string; tstart: number; tend: number; tname: string; tkind?: string }): number => {
    if (!PY || (e.tkind !== 'function' && e.tkind !== 'method')) return e.tstart;
    let byName = defLines.get(e.tfile);
    if (!byName) {
      defLines.set(e.tfile, byName = new Map());
      for (const [i, t] of fileText(e.tfile).split('\n').entries()) {
        const name = /^\s*(?:async\s+)?def\s+([\p{L}_][\p{L}\p{N}_]*)/u.exec(t)?.[1];
        if (name) (byName.get(name) ?? byName.set(name, []).get(name)!).push(i + 1);
      }
    }
    const lines = byName.get(e.tname) ?? [];
    const own = lines.find((l) => l >= e.tstart && l <= e.tend); // a subject may start the definition at its decorators
    return own === undefined ? e.tstart : lines.find((l) => l < own && overloadSet(e.tfile, l, e.tname).includes(own)) ?? own;
  };
  // SPEC §5 `skip-property-read`, Python: an edge to a property (`@property`, `@cached_property`, or a
  // `.getter` / `.setter` / `.deleter` of one) at a line that never calls its name. The oracle's call
  // sites hold no reads, so it does not say whether a read is a call. Without a site line, every such edge.
  const propertyDefs = new Map<string, boolean>();
  const isProperty = (file: string, start: number, name: string): boolean => {
    const key = `${file}\0${start}\0${name}`;
    const known = propertyDefs.get(key);
    if (known !== undefined) return known;
    const isDef = new RegExp(`^\\s*(?:async\\s+)?def\\s+${reLit(name)}\\b`);
    // a subject may start the definition at its decorators: the first `def` of the name from there
    // (a decorator's continuation lines included, while its brackets are open)
    let l = start;
    for (let open = 0; l < start + 20; l++) {
      const t = lineOf(file, l);
      if (open <= 0 && !/^\s*(@|#|$)/.test(t)) break;
      const c = pyLine(file, l);
      open += (c.match(/[([{]/g) ?? []).length - (c.match(/[)\]}]/g) ?? []).length;
    }
    const found = isDef.test(lineOf(file, l))
      && decoratorsAbove(file, l).some((t) => /^\s*@(?:[\w.]+\.)?(?:property|cached_property|getter|setter|deleter)\b/.test(t));
    propertyDefs.set(key, found);
    return found;
  };
  const propertyRead = (e) => on('skip-property-read') && PY && isProperty(e.tfile, e.tstart, e.tname)
    && (e.line == null || !new RegExp(`(?<![\\w])${reLit(e.tname)}\\s*\\(`).test(lineOf(e.sfile, e.line)));
  /** Whether target `e` holds a later stub or the implementation of every definition in `d`, all first `@overload` stubs (rule `ok-overload-set`). */
  const holdsOverloadImpl = (d, e, name) => on('ok-overload-set') && PY && !!d?.length && name === e.tname && d.every((x) => {
    const set = x.file === e.tfile ? overloadSet(x.file, x.line, name) : [];
    return set.some((l) => l >= e.tstart && l <= e.tend);
  });

  // SPEC §5 `scip-name-mismatch`, Python: the oracle's symbol for a function, method or class the
  // project defines names another definition than the identifier it sits on, so it gives no answer
  // there. scip-python 0.6.8 resolves a name a package re-exports with a star import to another
  // definition of the module (`httpx.Response` -> `_models/Request#`). Not a mismatch: a name imported
  // under another (`from m import A as B`, through any chain of such renames). scip-python keeps an
  // assignment alias's own name (`B = A` -> `B.`) and gives an instantiation the class symbol (`Foo#`),
  // so neither needs an exemption. Go and TS/JS names legitimately differ from their symbols
  // (scip-typescript's `<get>x`, a default export), so the rule is Python's.
  let renamedFrom: Map<string, Set<string>> | null = null;
  const aliased = (name: string, token: string) => {
    if (!renamedFrom) {
      renamedFrom = new Map();
      for (const doc of index.documents) {
        for (const m of fileText(doc.relative_path).matchAll(/\b([\p{L}_][\p{L}\p{N}_]*)\s+as\s+([\p{L}_][\p{L}\p{N}_]*)\b/gu)) {
          (renamedFrom.get(m[2]) ?? renamedFrom.set(m[2], new Set()).get(m[2])).add(m[1]);
        }
      }
    }
    // Every name `token` was renamed from, transitively (`A as B`, then `B as C`: C comes from A).
    const seen = new Set([token]); const todo = [token];
    while (todo.length) for (const from of renamedFrom.get(todo.pop()) ?? []) if (!seen.has(from)) { if (from === name) return true; seen.add(from); todo.push(from); }
    return false;
  };
  const nameMismatch = (token: string, symbol: string) => {
    if (!PY || !on('scip-name-mismatch') || !symbol || isLocal(symbol)) return false;
    // An identifier only: scip-python also writes a reference over a whole `real as r1` import clause.
    if (!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(token)) return false;
    // A function, method or class the project defines (a module symbol is an unresolved import,
    // `noise:scip-unresolved-module`; a library symbol is never a unit of the missing direction).
    if (!['method', 'type'].includes(scipKind(symbol)) || !defs.has(symbol)) return false;
    const n = defName(symbol);
    return !!n && n !== token && !aliased(n, token);
  };

  // SPEC §5 `ok-undefined-class`: the oracle's symbol names a class the index does not define.
  const calledAt = (file: string, line: number, r: OracleRef) => /^\s*\(/.test(lineOf(file, line).slice(r.end));
  /** Whether the first definition within the target's own lines (a node can start at its decorators) is an unindented class `name`. */
  const topLevelClass = (t, name: string) => {
    for (let l = t.tstart; l <= t.tend; l++) {
      if (/^\s*(class|def|async\s+def)\b/.test(lineOf(t.tfile, l))) return new RegExp(`^class\\s+${reLit(name)}(?![\\p{L}\\p{N}_])`, 'u').test(lineOf(t.tfile, l));
    }
    return false;
  };
  /** `ok-undefined-class`: the oracle names class N of a module it defines, but defines no N; target `t` is the top-level N of that module's file. */
  const undefinedClass = (file: string, line: number, r: OracleRef, t) => {
    const m = /^(scip-python (?:\S+ ){3}(?:`[^`]+`|[^\s/`]+)\/)`?([\p{L}\p{N}_]+)`?#$/u.exec(r.symbol);
    if (!on('ok-undefined-class') || !PY || !m || defs.has(r.symbol) || t.tname !== m[2] || !calledAt(file, line, r)) return false;
    const token = lineOf(file, line).slice(r.start, r.end);
    return (token === m[2] || aliased(m[2], token)) && !!defs.get(`${m[1]}__init__:`)?.some((d) => d.file === t.tfile) && topLevelClass(t, m[2]);
  };
  /** The rule on the pair track: the call at `r` names `callee` itself, a class without a definition. */
  const namesUndefined = (file: string, line: number, r: OracleRef, callee: string) =>
    on('ok-undefined-class') && PY && r.symbol === callee && callee.endsWith('#') && !defs.has(callee) && calledAt(file, line, r);
  // SPEC §1 `nested-callable`: a function nested in another (scip-typescript `local N`) or an object
  // literal's function property (`count0:`) is a definition in the project. Its name when every
  // definition line of the symbol defines a callable of that name (a function, class or method
  // declaration, or a function or arrow bound to it); null for any other symbol, and for a local that
  // only binds another value (`const max = Math.max`), which defines nothing callable of its own.
  const bindingAt = tsBindings(fileText);
  // SPEC §5 `local-module-alias-binding`, TS/JS: the local's own binding is (or wraps) a require or dynamic import
  const bindsModule = (sym: string): boolean => {
    const ds = localDefs.get(sym) ?? [];
    return ds.length > 0 && ds.every((d) => bindingAt(d.file, d.line, d.col) === 'module');
  };
  // Go: what the local named at (line, col) is bound to, read from its own assignment (`a, b := x, y`,
  // `var a, b = x, y`): 'callable' for a func literal, 'value' for anything else, including a func literal
  // called on the spot (`h := func() T {...}()` binds its result). Each name takes the expression at its
  // position; with one expression on the right, every name takes it (`n, get := func() (int, F) {...}()`).
  // null when the local is not on the left of `=` / `:=` on its own line, or the right side cannot be read:
  // the caller then keeps the plain pattern. Review rounds 7-9 (C2, D2, E1).
  const goLex = braces(fileText, true);
  const NAME = '[\\p{L}\\p{N}_]+';
  const goBinding = (file: string, line: number, col: number): 'callable' | 'value' | null => {
    const t = fileText(file); const starts = goLex.lineStarts(file);
    if (!(line >= 1 && line <= starts.length)) return null;
    const pos = starts[line - 1] + col;
    const idx = (new RegExp(`(?:${NAME}\\s*,\\s*)*$`, 'u').exec(t.slice(starts[line - 1], pos))![0].match(/,/g) ?? []).length;
    const lhs = new RegExp(`^${NAME}(?:\\s*,\\s*${NAME})*\\s*(?::=|=(?!=))`, 'u').exec(t.slice(pos, pos + 400));
    if (!lhs) return null;
    // the right side's top-level expressions, up to the statement's end (a newline or `;` outside brackets;
    // a newline after a top-level `,` continues the list)
    const exprs: [number, number][] = [];
    let i = pos + lhs[0].length; let from = i; let depth = 0;
    while (i < t.length) {
      const k = goLex.skipLex(t, i, 'x'); if (k !== i) { i = k; continue; }
      const c = t[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
      else if (depth === 0 && c === ',') { exprs.push([from, i]); i++; while (i < t.length && /\s/.test(t[i])) i++; from = i; continue; }
      else if (depth === 0 && (c === '\n' || c === ';')) break;
      i++;
    }
    exprs.push([from, i]);
    const own = exprs.length === 1 ? exprs[0] : exprs[idx];
    if (!own) return null;
    const [s0, end] = own;
    let j = s0; while (j < end && /\s/.test(t[j])) j++;
    const fn = /^func\s*/.exec(t.slice(j, j + 10));
    if (!fn) return 'value';
    j += fn[0].length;
    if (t[j] !== '(') return null;
    j = goLex.skipGroup(t, j);
    // the results, up to the body's `{` (a `{` right after interface or struct is a type)
    for (let n = 0; j >= 0 && j < end && n < 400; n++) {
      if (t[j] === '(') { j = goLex.skipGroup(t, j); continue; }
      if (t[j] === '{') {
        if (/\b(?:interface|struct)\s*$/.test(t.slice(Math.max(s0, j - 20), j))) { j = goLex.skipBlock(t, j); continue; }
        const close = goLex.skipBlock(t, j);
        if (close < 0) return null;
        let q = close; while (t[q] === ' ' || t[q] === '\t') q++;
        return t[q] === '(' ? 'value' : 'callable';
      }
      j++;
    }
    return null;
  };
  const callableDef = new Map<string, string | null>();
  const nestedCallable = (sym: string): string | null => {
    if (!isLocal(sym) && !sym.endsWith(':')) return null;
    const known = callableDef.get(sym);
    if (known !== undefined) return known;
    const name = localNames.get(sym);
    const n = name ? reLit(name) : null;
    const value = `(?:async\\s+)?(?:${GO_LIKE ? 'func' : 'function'}\\b|(?:<[^>]*>)?\\([^)]*\\)[^=]*=>|[\\w$]+\\s*=>)`;
    const re = !n ? null : PY ? new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${n}\\b`)
      : new RegExp([
        `\\b${GO_LIKE ? 'func' : 'function\\s*\\*?'}\\s*${n}\\s*[<(]`,
        `\\bclass\\s+${n}\\b`,
        `^\\s*(?:(?:async|static|get|set|public|private|protected)\\s+|\\*\\s*)*${n}\\s*(?:<[^>]*>)?\\(`,
        // bound with `=` (Go `:=`), after an optional type annotation that may hold arrows (`f: () => T = ...`);
        // a `:` alone is a type annotation (an arrow's parameter `fn: () => T`, `let f: () => T;`), not a binding
        `(?:^|[\\s,{;(])${n}\\s*(?::(?:[^=]|=>)*?)?(?::=|=(?![=>]))\\s*${value}`,
        // an object literal's property (`count0:`) is bound by its `:`
        ...(sym.endsWith(':') ? [`(?:^|[\\s,{;(])${n}\\s*:\\s*${value}`] : []),
      ].join('|'));
    // TS/JS definitions are read from the syntax tree; Go and Python ones by the patterns above
    const ds = localDefs.get(sym) ?? [];
    const v = re && ds.length > 0 && ds.every((d) => rust ? rust.bindsClosure(sym, d.file, d.line, d.col, name) : TS_JS.test(d.file) ? bindingAt(d.file, d.line, d.col) === 'callable'
      : /\.go$/.test(d.file) ? (goBinding(d.file, d.line, d.col) ?? (re.test(lineOf(d.file, d.line)) ? 'callable' : 'value')) === 'callable'
      : re.test(lineOf(d.file, d.line))) ? name : null;
    callableDef.set(sym, v);
    return v;
  };

  // SPEC §5 `skip-composite-literal`, Go: a composite literal (`T{...}`, `&T{...}`, `pkg.T{...}`,
  // `G[map[K]V]{...}`, and of a slice, array or map type: `[]T{...}`, `map[T]struct{}{...}`,
  // `map[string]func(T) error{...}`) builds a value; it is not a call, as a conversion `T(x)` is not
  // (`skip-type-without-new`). The edge must be an `instantiates` edge to a type, and the SCIP reference
  // it sits on (nearest its column where the columns compare, as forward.ts picks) must be a type (or a
  // function-local type) whose type expression reaches `{`. A reference in a signature is not a
  // literal: it lies between a declaration's or a func literal's `func` and its body's `{`
  // (`func f(\n\ta int,\n) T {`, `fn := func(v interface{}) T {`). A func type inside another type
  // (`[]func() T{...}`, `map[K]func() T{}`, `chan func() T`) has no body. Signatures are read from the
  // file's own source, lexed whole (comments, strings, raw strings), never from the subject's caller.
  const lex = braces(fileText, GO_LIKE);
  const go = goTypes(fileText, lex);
  const siteRefs = new Map<string, { start: number; end: number; symbol: string; s: number; t: number }[]>();
  const refsOn = (file: string, line: number) => {
    const key = `${file}:${line}`;
    let list = siteRefs.get(key);
    if (!list) {
      list = (refsAt.get(key) ?? []).map((r) => ({ ...r, s: r.start, t: r.end }));
      siteRefs.set(key, list);
    }
    return list;
  };
  const localType = new Map<string, boolean>();
  const typeSymbol = (r: { symbol: string }, name: string) => {
    if (scipKind(r.symbol) === 'type') return true;
    if (!isLocal(r.symbol)) return false;
    let v = localType.get(r.symbol);
    if (v == null) localType.set(r.symbol, v = (defs.get(r.symbol) ?? []).some((d) => go.declaresType(d.file, d.line, name)));
    return v;
  };
  const compositeLiteral = (e: { kind: string; sfile: string; line?: number | null; col?: number | null; ref?: string | null; tname: string; tkind?: string }) => {
    if (opts.lang !== 'go' || !on('skip-composite-literal') || e.line == null) return false;
    // An `instantiates` edge to a type: a `calls` edge is a call even where a literal sits on the line.
    if (e.kind !== 'instantiates' || e.tkind === 'function' || e.tkind === 'method') return false;
    const parts = segs(e.ref ?? e.tname);
    const name = parts[parts.length - 1];
    const text = lineOf(e.sfile, e.line);
    let refs = refsOn(e.sfile, e.line).filter((r) => text.slice(r.s, r.t) === name);
    const col = columnOf(e);
    if (col != null && refs.length > 1) {
      refs = [refs.sort((x, y) => Math.abs(x.start - col) - Math.abs(y.start - col))[0]];
    }
    return refs.some((r) => typeSymbol(r, name) && go.inLiteralType(e.sfile, e.line, r.s) && !go.inSignature(e.sfile, e.line, r.s));
  };

  /** SPEC §1: whether the name at `r` is called there, that is followed by `(`, in Go also after the type arguments of a function
   * (`go-type-arguments`): `Conv[int](1)`, where `table[i](1)` calls what the variable `table` holds. */
  const callAt = (file: string, line: number, r: { start: number; end: number; symbol: string }) => {
    const text = lineOf(file, line);
    if (PY ? /^\s*\(/.test(text.slice(r.end)) : /^\s*!?\s*(?:\?\.)?\s*(?:<[^()]*>)?\s*\(/.test(text.slice(r.end))) return true;
    const past = pastTypeArguments(file, line, r);
    return past !== null && /^\s*\(/.test(text.slice(past));
  };
  /** SPEC §6: whether the name that starts at `start` is constructed there: `new C(1)`, or `new ns.C`, which is a call without parentheses. */
  const newAt = (file: string, line: number, start: number) => !PY && /\bnew\s+(?:[\w$]+\s*\.\s*)*$/.test(lineOf(file, line).slice(0, start));
  /** SPEC §6: whether a link whose column is the name that starts at `start` stands at that name. A tool may give every link of a chain
   * the column where the chain starts, so the column of a name that starts an expression says nothing when the line has the name again
   * behind a `.` (`add(1).add(2)`). What else stands between them is not read. SPEC §6 names the two forms that this misses: Kotlin's
   * infix calls, and a Python slice step, whose `::` reads as member access. Worked out once for each line, from its last reference to
   * its first. */
  const placed = new Map<string, Set<number>>();
  const placesLink = (file: string, line: number, start: number) => {
    const key = `${file}:${line}`; let names = placed.get(key);
    if (!names) {
      placed.set(key, names = new Set());
      const text = lineOf(file, line); const last = new Map<string, number>(); // where the line has each name, and each symbol, last
      for (const r of [...(refsAt.get(key) ?? [])].sort((x, y) => y.start - x.start)) {
        let at = r.start; while (at > 0 && /\s/.test(text[at - 1])) at--;
        const member = text[at - 1] === '.' ? text[at - 2] !== '.' : text.slice(Math.max(0, at - 2), at) === '::'; // the last dot of `...` is no access
        const is = [`name ${text.slice(r.start, r.end)}`, unctor(r.symbol)]; // an import can give one of the two another name
        const again = Math.max(-1, ...is.map((n) => last.get(n) ?? -1)); const dot = again < 0 ? -1 : text.indexOf('.', r.end);
        if (member || dot < 0 || dot > again) names.add(r.start);
        for (const n of is) if (!last.has(n)) last.set(n, r.start);
      }
    }
    return names.has(start);
  };
  const pastTypeArguments = (file: string, line: number, r: { end: number; symbol: string }) =>
    (opts.lang === 'go' && on('go-type-arguments') && scipKind(r.symbol) === 'method' ? go.pastTypeArgs(file, line, r.end) : null);
  /** SPEC §4: whether the name that starts at `start` is applied as a decorator (`@d`, `@d(...)`). Python's `@` opens one only at the
   * start of a line; elsewhere it is matrix multiplication (`w @ proj(x)`: `proj(x)` is an ordinary call). TS/JS decorators may sit
   * inline (`(@Inject(X) x`). */
  const decoratorAt = (file: string, line: number, start: number) => (PY && on('matmul-not-decorator') ? /^\s*@\s*(?:[\w$]+\s*\.\s*)*$/ : /@\s*(?:[\w$]+\s*\.\s*)*$/)
    .test(lineOf(file, line).slice(0, start));
  /** SPEC §5 `skip-conversion`, Go: whether the type at `r` converts a value: `T(x)`, `T[int](x)`, `(T)(x)`, `(*pkg.T)(x)`. A
   * parenthesis that closes a call, an assertion (`v.(T)(x)` calls the value) or a parameter list (`func(T) (int)`) does not. */
  const conversionAt = (file: string, line: number, r: { start: number; end: number; symbol: string }) => {
    const text = lineOf(file, line);
    if (opts.lang !== 'go' || !on('skip-conversion') || !typeSymbol(r, text.slice(r.start, r.end)) || go.inSignature(file, line, r.start)) return false;
    const rest = text.slice(go.pastTypeArgs(file, line, r.end) ?? r.end);
    return /^\s*\(/.test(rest) || (/^\s*\)\s*\(/.test(rest) && /(?<![\w.)\]])\(\s*\**\s*(?:\w+\s*\.\s*)?$/.test(text.slice(0, r.start)));
  };
  /** Whether a Go edge to a type stands at a conversion. Its text chooses the reference first (`u.ID` in `ID(u.ID())` is the method),
   * then its column; without one, a single conversion among those left is enough. */
  const conversionEdge = (e: { sfile: string; line?: number | null; col?: number | null; ref?: string | null; tname: string; tkind?: string }) => {
    if (opts.lang !== 'go' || e.line == null || e.tkind === 'function' || e.tkind === 'method') return false;
    const parts = segs(e.ref ?? e.tname); const name = parts.at(-1); const text = lineOf(e.sfile, e.line); const col = columnOf(e);
    let refs = (refsAt.get(`${e.sfile}:${e.line}`) ?? []).filter((r) => text.slice(r.start, r.end) === name);
    if (parts.length > 1) {
      const dotted = refs.filter((r) => /\.\s*$/.test(text.slice(0, r.start)));
      refs = dotted.length > 0 || text.includes(`.${name}`) ? dotted : refs;
    }
    if (col != null && refs.length > 1) refs = [refs.reduce((x, y) => (Math.abs(y.start - col) < Math.abs(x.start - col) ? y : x))];
    return refs.some((r) => conversionAt(e.sfile, e.line!, r));
  };

  /** The references on its line that a Rust edge can mean, whether its own path chose them, and whether it stands where no call is: then it is in neither track. */
  const rustPlace = (e: { sfile: string; line: number; col?: number | null; ref?: string | null; tname: string }) => {
    const text = lineOf(e.sfile, e.line); const onLine = refsAt.get(`${e.sfile}:${e.line}`) ?? [];
    const named = (name: string) => onLine.filter((r) => text.slice(r.start, r.end) === name);
    let refs = named(segs(e.ref ?? e.tname).at(-1)); if (refs.length === 0) refs = named(e.tname);
    // SPEC §5: a field, a variable or a module of the name beside the call is not what the edge means (`depth: opts.depth()`).
    if (on('rust-callable')) refs = rust.callable(e.sfile, e.line, refs);
    // SPEC §4: after `::` the name is matched by its own path (`h.parse(P::parse(1))`).
    const byPath = on('rust-path') ? rust.ofPath(refs, text, e.ref) : null; refs = byPath ?? refs;
    // SPEC §1: `Some(x)`, `Point { x }` and `m!(..)` are no calls. The column says which one is meant when a function has that name too.
    let noCall = false;
    if (on('rust-not-a-call') && refs.length > 0) {
      const at = columnOf(e);
      noCall = at == null ? refs.every(rust.notCalled) : rust.notCalled(refs.reduce((x, y) => (Math.abs(y.start - at) < Math.abs(x.start - at) ? y : x)));
      refs = refs.filter((r) => !rust.notCalled(r));
    }
    return { refs, byPath: !!byPath, noCall };
  };

  // SPEC §5 `wrong-value-use`: the reference at `start`..`end` of `file`'s `line` is plainly a value, not a call:
  // a function passed, listed, stored, assigned or returned (`invoke(handler)`, `[f, g]`, `{ fetch: f }`,
  // `cb = f`, `return f`). The test is narrow and two-sided on the raw line, and every case it does not
  // recognise keeps its verdict: a reference inside a string, comment, f-string or template literal is never
  // tested; a name after `@`, `new`, `raise`, `throw`, `<`, an operator or a keyword is not a value position;
  // nor is one followed by `(`, `<`, `[`, a backtick, `.`, `!` or `?.`, here or (after only `)`s, spaces or a
  // comment) at the start of the next line that holds code; after any `)`s, only `,` `]` `}` `;`, a comment or the
  // line's end may follow (so `if isinstance(x, C):` keeps its verdict, the safe direction); and a read of a TS/JS getter (`get name(`) is left alone,
  // as Python property reads are (`skip-property-read`).
  const lexedMask = new Map<string, Uint8Array>();
  const lexed = (file: string) => {
    let m = lexedMask.get(file);
    if (!m) {
      const s = fileText(file); m = new Uint8Array(s.length); let prev = '';
      for (let i = 0; i < s.length;) {
        const k = lex.skipLex(s, i, prev); if (k !== i) { m.fill(s[i] === '/' && (s[i + 1] === '/' || s[i + 1] === '*') ? 2 : 1, i, k); i = k; prev = 'x'; continue; }
        if (s[i] === '\n') prev = '\n'; else if (!/\s/.test(s[i])) prev = s[i];
        i++;
      }
      lexedMask.set(file, m);
    }
    return m;
  };
  // a line with its comments (strings, regexes and templates stay) blanked: 1 marks a lexed string, 2 a comment
  const codeOf = (file: string, line: number) => {
    const text = lineOf(file, line);
    if (PY) return text;
    const m = lexed(file), at = lex.lineStarts(file)[line - 1];
    let out = '';
    for (let i = 0; i < text.length; i++) out += m[at + i] === 2 ? ' ' : text[i];
    return out;
  };
  // Python's keywords that an expression can follow: a `(` there is no call's
  const PY_WORDS = new Set('and assert await elif else except from if in is not or raise return while with yield'.split(' '));
  const COMMENT = PY ? '#' : '\\/\\/|\\/\\*';
  const ENDS = new RegExp(`^\\s*(?:$|[,\\]};]|${COMMENT})`);
  const valueUse = (file: string, line: number, r: { start: number; end: number; symbol: string }, defsOf: { file: string; line: number }[] | undefined) => {
    const text = lineOf(file, line); const { start } = r;
    const name = text.slice(start, r.end);
    // 1. outside strings and comments
    if (PY ? pyLine(file, line).slice(start, r.end) !== name : lexed(file)[lex.lineStarts(file)[line - 1] + start] !== 0) return false;
    // 2. a value position on the left, after an optional dotted chain (`self.`, `a.b.`)
    const left = text.slice(0, start).replace(/(?:[\p{L}\p{N}_$]+\s*(?:\?\.|\.)\s*)*$/u, '').replace(/\s+$/, '');
    if (!(left === '' || /[([{,:]$/.test(left) || /(?:^|[^=!<>])=$/.test(left) || /(?:^|[^\w$])(?:return|yield)$/.test(left))) return false;
    if (!PY && /(?:^|[^\w$])new\s*\($/.test(left)) return false; // `new (Foo)` constructs (review F4)
    const end = pastTypeArguments(file, line, r) ?? r.end; // `Map(xs, Conv[int])` passes the function
    // 3. the value ends on the right: `,` `]` `}` `;`, a comment, the end of the line, or `)`s not followed by `(`
    // Outside Python, comments are blanked first with the lexer's own spans, so a comment between the name and its `(`,
    // on this line or across lines, is passed over: `handler /* c */ (x)` is a call (review F3, R2-1)
    const rest = codeOf(file, line).slice(end).replace(/^(?:\s*\))*/, '');
    if (!ENDS.test(rest)) return false;
    // 4. not continued as a call on the next line that holds code (blank and comment-only lines are passed over)
    if (new RegExp(`^\\s*(?:$|${COMMENT})`).test(rest)) {
      for (let l = line + 1; l <= lex.lineStarts(file).length; l++) {
        const next = codeOf(file, l);
        if (!next.trim() || (PY && /^\s*#/.test(next))) continue;
        if (/^(?:\s*\))*\s*(?:\(|\.|\?\.|`|<)/.test(next)) return false;
        break;
      }
    }
    // 5. not a TS/JS getter read
    if (!PY && (defsOf ?? []).some((x) => new RegExp(`\\bget\\s+${reLit(name)}\\s*\\(`).test(lineOf(x.file, x.line)))) return false;
    return true;
  };

  /** SPEC §5 `py-value-use`: the brackets that are open behind `left` on its line, read from ten lines above, outermost first: true for one that
   * only groups, false for a call's, an index's, a list's or a dict's. `made`: what stands there is called without a `(` of its own, as the value
   * behind `raise`, `from`, `@` or `metaclass=`, in no bracket but those that group. */
  const pyPlace = (file: string, line: number, left: string) => {
    let text = ''; for (let l = Math.max(1, line - 10); l < line; l++) text += `${pyLine(file, l)}\n`;
    const open: boolean[] = [], calls: number[] = []; let prev = '\n'; // calls: how many brackets were open at each of those words
    for (const [t] of (text + left).replace(/\\[^\S\n]*\n/g, ' ').matchAll(/[\p{L}\p{N}_]+|\n|\S/gu)) {
      if ('([{'.includes(t)) open.push(t === '(' && (PY_WORDS.has(prev) || !/[\p{L}\p{N}_)\]]/u.test(prev)));
      else if (')]}'.includes(t)) { open.pop(); if (calls.at(-1)! > open.length) calls.pop(); }
      else if (t === 'raise' || t === 'from' || (t === '@' && prev === '\n') || (t === '=' && prev === 'metaclass')) calls.push(open.length);
      else if (t === ';' || (t === '\n' && !open.length)) calls.length = 0;
      else if (t === ',' && calls.at(-1) === open.length) calls.pop();
      prev = t;
    }
    return { open, made: calls.at(-1)! > open.lastIndexOf(false) };
  };
  /** SPEC §5 `py-value-use`: whether Python plainly does not call the name at `r`. Only a `(` calls the name before it, past `)`s, line ends, a
   * backslash and comments. What can be a call in another form is none of this rule's: `Box[int](1)`, `Base.__init__(self)`, `(f or g)(1)`. */
  const pyPassed = (file: string, line: number, r: { start: number; end: number }) => {
    const code = pyLine(file, line);
    if (code.slice(r.start, r.end) !== lineOf(file, line).slice(r.start, r.end)) return false; // in a string or a comment
    const { open, made } = pyPlace(file, line, code.slice(0, r.start));
    if (made) return false;
    for (let l = line, rest = code.slice(r.end), passed = false; ; rest = pyLine(file, l)) {
      const past = /^[\s)]*(?:\\\s*$)?/.exec(rest)![0]; rest = rest.slice(past.length);
      for (const c of past) if (c === ')' && open.pop() === false) passed = true;
      if (rest) return rest[0] !== '(' && (passed || !/^(?:[[.]|(?:if|and|or)(?![\p{L}\p{N}_]))/u.test(rest));
      if (++l > lex.lineStarts(file).length) return true;
    }
  };
  return {
    opts, on, rust, certain, range16, columnOf, index, outsideRepoDocuments: index.outsideRepoDocuments as number, loaded, snap, allEdges, classAround, defs, refsAt, scipFiles, docEncoding, subjectEncoding,
    fileText, lineOf, LANGS, PY, GO_LIKE, CALL_KINDS, DEF_KINDS, excluded, waterfall, skipped, skip, allSites, skippedUnits, inTarget, holdsOverloadImpl, overloadSet, firstStub, propertyRead, slackHeldElsewhere, nameMismatch, undefinedClass, namesUndefined, nestedCallable, bindsModule, rustPlace, compositeLiteral, callAt, newAt, placesLink, decoratorAt, conversionAt, conversionEdge, lex, valueUse, pyPassed,
  };
}

export function repoFiles(dir: string): string[] {
  const git = spawnSync('git', ['-C', dir, ...SAFE_GIT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 << 20 });
  if (git.status === 0 && git.stdout) return git.stdout.split('\0').filter(Boolean);
  const out = [];
  const walk = (rel) => {
    for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.isSymbolicLink()) continue;
      const p = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(p); else if (ent.isFile()) out.push(p);
    }
  };
  walk('');
  return out;
}
