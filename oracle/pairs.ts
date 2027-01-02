// SPEC §3 function-pair track: units are (C, D) sets. D is the unit's callee symbol; C is the
// innermost oracle definition whose range contains the site, else the file (SPEC §2).
// Oracle definition ranges ("containers"): a SCIP definition's `enclosing_range`; where the indexer
// gives none, in brace languages only, the body found by brace matching from the definition's name
// (braces.ts; scip-go 0.2.8 writes no ranges; scip-typescript 0.5.2 none for property functions such
// as `app.handle = function handle() {`). Locals are never containers, so a nested local function's
// calls belong to the function around it, on both sides. A range starts at the definition's own
// line: decorators and the lines above run in the enclosing scope (scip-python's enclosing_range
// includes a function's decorators). `callerRanges` records which source each range came from.
// A Python default value, class base or class keyword runs in the scope around its own statement, so a site there passes
// that definition by (`py-signature-scope`, py-signature.ts). The definition's range stays as it is, for a subject's nodes
// and for the question whether the oracle answers for a pair.
// A subject edge (any site line or none; guessed edges only for the guess-only count) is mapped by
// its endpoints: the caller node to the container it holds (by name, span as §2), else to the
// container around the node's start, else the file; the target node to the definition it holds
// (by name and span, nearest its start). A caller or target is left unmapped when every same-named
// definition near it belongs to another subject node (def-slack-own-node); `unmappedEdges` counts it.
// A constructor stands for its class (§4) on both sides.
import type { Context } from './context.ts';
import { CTOR, defName, isLocal, scipKind, unctor } from './symbols.ts';
import { isTestFile } from '../lib/test-path.ts';
import { inSpans, pythonCode, signatureSpans } from './py-signature.ts';

/** A call-site reference the missing check considered (or skipped), as the pair track reads it. `start` is its column. */
export interface Unit { file: string; line: number; start: number; sym: string; decorator?: boolean }

/** The pairs themselves and the mappers that made them, beside the counts a result carries. */
export type PairMaps = ReturnType<typeof pairTrack>['maps'];

export function pairTrack(ctx: Context, units: Unit[], skippedUnits: Unit[]) {
  const { on, rust, range16, index, defs, refsAt, scipFiles, fileText, lineOf, LANGS, PY, GO_LIKE, CALL_KINDS, excluded, allEdges, nameMismatch, namesUndefined, conversionEdge, compositeLiteral, rustPlace, slackHeldElsewhere, overloadSet, propertyRead, nestedCallable } = ctx;
  const ALLSITES = ctx.opts.allSites;
  const name = (sym) => {
    // a nested callable's name is its source token (`sha256` for `sha2560:`), never the symbol's with digits cut
    const own = on('nested-callable') ? nestedCallable(sym) : null;
    if (own) return own;
    let n = defName(sym);
    if (!n) return null;
    n = n.replace(/^<(?:get|set)>/, '').replace(/^<(?:constructor|init)>$/, 'constructor');
    return sym.endsWith(':') ? n.replace(/\d+$/, '') : n;
  };
  const isCtor = (n) => !rust && CTOR.has(n); // in Rust `constructor` is a name like any other
  const nameOk = (sym, n) => { const d = name(sym); return d === n || (isCtor(d) && isCtor(n)); };
  // A constructor's symbol (`X#__init__().`, TS `X#`<constructor>`().` before unctor) becomes its class's.
  const canon = (sym) => { const s = unctor(sym); if (!isCtor(name(s))) return s; const c = s.replace(/[^#]+$/, ''); return c.endsWith('#') ? c : s; };
  const { braceRange, lineStarts } = ctx.lex;
  const containers = new Map();
  const callerRanges = { enclosing: 0, braces: 0 };
  let unreadSignatures = 0;
  const pyFiles = new Map<string, string[]>();
  const pyCode = (file: string) => { let lines = pyFiles.get(file); if (!lines) pyFiles.set(file, lines = pythonCode(fileText(file))); return lines; };
  for (const doc of index.documents) {
    const file = doc.relative_path;
    for (const o of doc.occurrences ?? []) {
      if (!((o.symbol_roles ?? 0) & 1) || o.symbol.startsWith('local ')) continue;
      const kind = scipKind(o.symbol);
      // SPEC §2, Rust: a function is a caller; a `const` or `static` is not, so a call in one is the function's around it, or the file's.
      if (!(rust ? ['method'] : ['method', 'type', 'term', 'meta']).includes(kind)) continue;
      const [l0, , a, b] = range16(file, o);
      const er = o.enclosing_range;
      let range = null; let src = 'enclosing';
      if (er?.length) range = [er[0] + 1, (er.length === 4 ? er[2] : er[0]) + 1];
      else if (!PY) {
        const col = b === undefined ? a : b;
        const after = lineOf(file, l0 + 1).slice(col);
        const base = (lineStarts(file)[l0] ?? 0) + col;
        let from = -1;
        if (GO_LIKE ? kind === 'method' && /^\s*[([]/.test(after) : kind === 'term' || kind === 'meta') {
          const m = GO_LIKE ? [''] : /^\s*[=:]\s*(?:async\s+)?function\b\s*\*?/.exec(after);
          if (m) from = base + m[0].length;
        }
        if (from >= 0) { range = braceRange(file, from); src = 'braces'; }
      }
      if (!range) continue;
      callerRanges[src]++;
      const around = on('py-signature-scope') && PY && (kind === 'method' || kind === 'type') ? signatureSpans(pyCode(file), range[1], l0 + 1, b === undefined ? a : b, kind === 'type') : [];
      if (!around) unreadSignatures++;
      (containers.get(file) ?? containers.set(file, []).get(file)).push({ sym: o.symbol, line: l0 + 1, s: rust ? range[0] : l0 + 1, e: range[1], around: around ?? [], span: rust ? rust.span(file, er) : null });
    }
  }
  const fileId = (f) => `file:${f}`;
  // `start` is a call site's column. A subject's node has none: its line alone places it.
  const callerAt = (file, line, start = null) => {
    let best = null;
    // SPEC §2, Rust: by line and column, since several functions can stand on one line
    if (rust && start !== null && on('rust-caller-column')) {
      const at = rust.place(line - 1, start);
      for (const c of containers.get(file) ?? []) if (c.span[0] <= at && at <= c.span[1] && (!best || c.span[1] - c.span[0] < best.span[1] - best.span[0])) best = c;
      return best ? best.sym : fileId(file);
    }
    for (const c of containers.get(file) ?? []) if (c.s <= line && line <= c.e && !(start !== null && inSpans(c.around, [line, start])) && (!best || c.e - c.s < best.e - best.s || (c.e - c.s === best.e - best.s && c.s > best.s))) best = c;
    return best ? best.sym : fileId(file);
  };
  // SPEC §2 as on the call-site track, for callers and targets alike: a definition inside the node's
  // span, or up to DEF_SLACK = 2 lines above its start unless another node holds it (def-slack-own-node).
  const inWindow = (line, file, nm, start, end) => line <= end && line >= start - 2
    && (line >= start || !slackHeldElsewhere(file, nm, line, start, end));
  const nearest = (list, start) => list.sort((x, y) => Math.abs(x.line - start) - Math.abs(y.line - start))[0];
  // SPEC §2, Rust: functions that one macro call made share a range, so a call in it has no known caller.
  const unknownCaller = (sym: string) => !!rust && on('rust-shared-range') && rust.shared(sym);
  const mapCaller = (e) => { const c = callerOf(e); return c && unknownCaller(c) ? null : c; };
  const callerOf = (e) => {
    if (!scipFiles.has(e.sfile)) return null;
    if (e.skind === 'file' || e.skind === 'module') return fileId(e.sfile);
    const named = (containers.get(e.sfile) ?? []).filter((c) => c.line <= e.send && c.line >= e.sstart - 2 && nameOk(c.sym, e.ssimple));
    const held = named.filter((c) => inWindow(c.line, e.sfile, e.ssimple, e.sstart, e.send));
    if (held.length) return nearest(held, e.sstart).sym;
    // Every same-named definition near the node belongs to another node (def-slack-own-node): the
    // caller has no definition of its own here, so it is unmapped, not charged to whatever holds its line.
    // Rust: a function that the index does not have is switched off.
    if (named.length || (rust && on('rust-inactive-caller') && rust.isFunction(e))) return null;
    const column = rust?.columnOfName(e);
    // Rust: a name that is not in the text (`anonymous_3_20`) does not say which of two functions that start on its line is meant.
    if (column === null && (containers.get(e.sfile) ?? []).filter((c) => c.line === e.sstart).length > 1) return null;
    return callerAt(e.sfile, e.sstart, column);
  };
  const defsIn = new Map();
  for (const [sym, list] of defs) {
    // SPEC §1: a nested function or an object literal's method is a target too (`nested-callable`, as missing.ts).
    if (!(on('nested-callable') && nestedCallable(sym)) && (isLocal(sym) || !['method', 'type', 'term'].includes(scipKind(sym)))) continue;
    for (const x of list) {
      const here = defsIn.get(x.file) ?? defsIn.set(x.file, []).get(x.file);
      here.push({ sym, line: x.line });
      // SPEC §4: the later stubs and the implementation of an `@overload`ed function are that function too (C1).
      const nm = name(sym);
      if (on('ok-overload-set') && PY && nm) for (const l of overloadSet(x.file, x.line, nm)) here.push({ sym, line: l });
    }
  }
  const isFunction = (sym: string) => scipKind(sym) === 'method' || !!nestedCallable(sym);
  const mapTarget = (e) => {
    if (!scipFiles.has(e.tfile)) return null;
    const held = (defsIn.get(e.tfile) ?? []).filter((x) => inWindow(x.line, e.tfile, e.tname, e.tstart, e.tend) && nameOk(x.sym, e.tname));
    // SPEC §1, Rust: only a function is called, so one goes before a field of its name that stands nearer to the node's first line.
    const functions = rust ? held.filter((x) => isFunction(x.sym)) : [];
    return held.length ? canon(nearest(functions.length ? functions : held, e.tstart).sym) : null;
  };
  const key = (c, d) => `${c}\u0000${d}`;
  // SPEC §4: a pair only decorator sites carry is scored in the decorators column, never the headline.
  const oracle = new Map(); const decoratorOnly = new Map();
  let atFile = 0; let callerUnknown = 0;
  for (const u of units) {
    const c = callerAt(u.file, u.line, u.start);
    if (unknownCaller(c)) { callerUnknown++; rust.silence(u.file, u.line, name(u.sym)); continue; }
    if (!u.decorator && c.startsWith('file:')) atFile++;
    (u.decorator ? decoratorOnly : oracle).set(key(c, canon(u.sym)), [c, canon(u.sym)]);
  }
  for (const k of oracle.keys()) decoratorOnly.delete(k);
  const skippedPairs = new Set(skippedUnits.map((u) => key(callerAt(u.file, u.line, u.start), canon(u.sym))));
  const subject = new Map(); const guessed = new Set();
  const unmappedEdges = { caller: 0, target: 0 };
  // A subject pair the oracle lacks is judged only where the oracle answers for it: some oracle
  // reference (a project, library or defined local symbol) named like the callee lies inside C. Where
  // none does, the oracle is silent (dynamic dispatch, an unresolved import): the pair is unaligned,
  // as a call-site edge with no oracle reference is (SPEC §5). This needs no site line.
  const refNames = new Map();
  for (const [k, list] of refsAt) {
    const i = k.lastIndexOf(':'); const file = k.slice(0, i); const line = Number(k.slice(i + 1)); const text = lineOf(file, line);
    // A local the oracle never defines is no answer (forward `scip-local-undefined`, SPEC §5), nor is a
    // symbol named otherwise than its token (`scip-name-mismatch`).
    for (const r of list) if ((!isLocal(r.symbol) || defs.has(r.symbol)) && !nameMismatch(text.slice(r.start, r.end), r.symbol)) (refNames.get(file) ?? refNames.set(file, []).get(file)).push({ line, name: text.slice(r.start, r.end), ref: r });
  }
  const rangesOf = new Map();
  for (const [file, list] of containers) for (const c of list) (rangesOf.get(c.sym) ?? rangesOf.set(c.sym, []).get(c.sym)).push({ file, s: c.s, e: c.e });
  const answers = (c, d, tname) => {
    const names = new Set([name(d), tname]);
    const where = c.startsWith('file:') ? [{ file: c.slice(5), s: 1, e: Number.POSITIVE_INFINITY }] : rangesOf.get(c) ?? [];
    const inside = where.flatMap((w) => (refNames.get(w.file) ?? []).filter((r) => r.line >= w.s && r.line <= w.e).map((r) => ({ ...r, file: w.file })));
    // SPEC §5, Rust: a call of that name without an answer in C can be the pair's.
    if (rust && on('rust-no-answer') && where.some((w) => rust.silentAt(w.file, w.s, w.e, names))) return false;
    // SPEC §5 `ok-undefined-class`: where C itself calls this very callee, the oracle has the call and lacks only the pair, so nothing here is an answer against it.
    return inside.some((r) => names.has(r.name)) && !inside.some((r) => namesUndefined(r.file, r.line, r.ref, d) && callerAt(r.file, r.line, r.ref.start) === c);
  };
  const voiced = new Set();
  const skippedEdges = {};
  for (const e of allEdges) {
    if (!CALL_KINDS.has(e.kind) || !LANGS.has(e.slang) || excluded(e.sfile) || excluded(e.tfile)) continue;
    // As on the call-site track: a framework edge at its target's own declaration is no call.
    if (!rust && on('skip-framework-self-site') && e.line != null && e.sfile === e.tfile && e.line === e.tstart) { skippedEdges['skip-framework-self-site'] = (skippedEdges['skip-framework-self-site'] ?? 0) + 1; continue; }
    // A Go composite literal `T{...}` is no call, so it is no pair (SPEC §5 `skip-composite-literal`).
    // Guessed edges are counted as guessed below, as on the call-site track.
    if (e.prov == null && compositeLiteral(e)) { skippedEdges['skip-composite-literal'] = (skippedEdges['skip-composite-literal'] ?? 0) + 1; continue; }
    const c = mapCaller(e); const d = c && mapTarget(e);
    if (!c) { unmappedEdges.caller++; continue; }
    if (!d) { unmappedEdges.target++; continue; }
    if (e.prov != null) { guessed.add(key(c, d)); continue; }
    // SPEC §1, Rust: only a function, or a closure with a name, is called, and not where the edge stands at a type's, a variant's or a macro's name.
    // That place only excuses a pair the oracle lacks: the caller can call the function on another line, and a subject can keep one edge for both.
    if (rust && on('rust-not-a-call') && (!isFunction(d) || (!oracle.has(key(c, d)) && rustPlace(e).noCall))) { skippedEdges['rust-not-a-call'] = (skippedEdges['rust-not-a-call'] ?? 0) + 1; continue; }
    // SPEC §5: a read of a Python property is no pair. Without a site line, a pair the oracle has is a call.
    if (propertyRead(e) && (e.line != null || !oracle.has(key(c, d)))) { skippedEdges['skip-property-read'] = (skippedEdges['skip-property-read'] ?? 0) + 1; continue; }
    // SPEC §5: a Go conversion is no call. Where the oracle has the pair, the caller calls it elsewhere.
    if (conversionEdge(e) && !oracle.has(key(c, d))) { skippedEdges['skip-conversion'] = (skippedEdges['skip-conversion'] ?? 0) + 1; continue; }
    subject.set(key(c, d), [c, d]);
    if (!voiced.has(key(c, d)) && answers(c, d, e.tname)) voiced.add(key(c, d));
  }
  const matched = [...subject.keys()].filter((k) => oracle.has(k));
  const decorators = { total: decoratorOnly.size, found: [...decoratorOnly.keys()].filter((k) => subject.has(k)).length };
  const guessOnly = [...oracle.keys()].filter((k) => !subject.has(k) && guessed.has(k)).length;
  const only = [...subject.keys()].filter((k) => !oracle.has(k) && !decoratorOnly.has(k) && !skippedPairs.has(k));
  const skippedSubject = [...subject.keys()].filter((k) => !oracle.has(k) && !decoratorOnly.has(k) && skippedPairs.has(k)).length;
  const subjectOnly = { oracleDisagrees: only.filter((k) => voiced.has(k)).length, oracleSilent: only.filter((k) => !voiced.has(k)).length };
  // SPEC §9 (v9.4): the same counts over the pairs whose caller is test code and over the others. A caller with a
  // definition in several files is non-test code if any of them is. The two sum to the counts above.
  const testCaller = (k) => { const c = k.slice(0, k.indexOf('\u0000')); return c.startsWith('file:') ? isTestFile(c.slice(5)) : (rangesOf.get(c) ?? []).every((r) => isTestFile(r.file)); };
  const slice = (inSlice) => { const count = (ks) => [...ks].filter(inSlice).length;
    return { oracle: count(oracle.keys()), subject: count(subject.keys()), matched: count(matched),
      subjectOnly: { oracleDisagrees: count(only.filter((k) => voiced.has(k))), oracleSilent: count(only.filter((k) => !voiced.has(k))) } }; };
  const slices = { nonTest: slice((k) => !testCaller(k)), test: slice(testCaller) };
  // SPEC §10 (v9.6): every pair with both full symbols and the state it is counted in, so that two scorings can be compared
  // pair by pair: `sets` holds short names, which several pairs can share. Never in a redacted result (allSites is off).
  const state = (k) => (oracle.has(k) ? (subject.has(k) ? 'matched' : 'missed') : decoratorOnly.has(k) ? (subject.has(k) ? 'decorator-only, found' : 'decorator-only, not found')
    : skippedPairs.has(k) ? 'skipped' : voiced.has(k) ? 'disagrees' : 'silent');
  const list = () => [...new Map([...oracle, ...decoratorOnly, ...subject])].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, [caller, callee]]) => ({ caller, callee, state: state(k) }));
  const show = ([c, d]) => `${c.startsWith('file:') ? c : name(c)} -> ${name(d)}`;
  const maps = { oracle, decoratorOnly, skippedPairs, subject, guessed, voiced, key, mapCaller, mapTarget, name, answers };
  return { maps, oracle: oracle.size, subject: subject.size, matched: matched.length, guessOnly, subjectOnly, skipped: skippedSubject, decorators, unmappedEdges, skippedEdges, callerRanges, ...(PY ? { unreadSignatures } : {}), ...(rust ? { callerUnknown } : {}), unitsAtFileLevel: atFile, slices,
    ...(ALLSITES ? { sets: { oracle: [...oracle.values()].map(show).sort(), subject: [...subject.values()].map(show).sort(), matched: matched.map((k) => show(subject.get(k))).sort(),
      disagrees: only.filter((k) => voiced.has(k)).map((k) => show(subject.get(k))).sort(), silent: only.filter((k) => !voiced.has(k)).map((k) => show(subject.get(k))).sort(),
      decorators: [...decoratorOnly.values()].map(show).sort() }, list: list() } : {}) };
}
