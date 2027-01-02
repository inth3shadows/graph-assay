// ORACLE_MODE=missing: the inverse check. For each SCIP reference at a call site (`name(`,
// `name<T>(`, `new name`) to a symbol the project defines, look for the codegraph edge that
// should carry it: calls/instantiates from that file and line to a node holding the definition.
// Causes, in order:
//   found                  a non-heuristic edge
//   found-heuristic-only   only a heuristic (synthesized) edge
//   found-other-line       a non-heuristic edge within 3 lines (a call written over several lines)
//   receiver-fallback      a same-line edge links the receiver instead (`db.insert()` -> `db`)
//   wrong-edge             a same-line edge for that name goes elsewhere (the forward oracle's domain)
//   file-not-indexed       codegraph has no nodes for the caller's file
//   target-file-not-indexed  ... or for the definition's file
//   target-not-a-node      no codegraph node holds the definition, as found reads it (name, constructor, overload set)
//   unresolved-ref         codegraph kept an unresolved reference for that name on that line
//   no-ref                 codegraph extracted nothing for it
// Bucket keys are missing|cause|language|SCIP symbol kind (+ @decl when the definition has no body:
// .d.ts, type literal or interface member; + >target node kind when one exists).
// Decorator sites go to `decorators` in out-missing.json, not the buckets (SPEC §4). Skipped: an
// object literal's method shorthand and (TS) a type without `new`.
import type { Context } from './context.ts';
import { pairTrack } from './pairs.ts';
import type { Tally } from './report.ts';
import { defName, reLit, scipKind, unctor } from './symbols.ts';

/** Whether a reference as the subject wrote it (`f`, `a.f`, `A::f`) names `name`. */
export const namesIt = (ref: string | null | undefined, name: string) => !!ref && (ref === name || ref.endsWith(`.${name}`) || ref.endsWith(`::${name}`));

/** Node ids in one total order (the last tie-break of a miss key's target node, #161): all-digit ids first, by
 * value and then by text (`01` before `1`), then every other id by text. */
export const byId = (a: unknown, b: unknown): number => {
  const [x, y] = [String(a), String(b)];
  const [dx, dy] = [/^\d+$/.test(x), /^\d+$/.test(y)];
  if (dx !== dy) return dx ? -1 : 1;
  if (dx) { const [p, q] = [BigInt(x), BigInt(y)]; if (p !== q) return p < q ? -1 : 1; }
  return x < y ? -1 : x > y ? 1 : 0;
};

export function missing(ctx: Context): Tally {
  const { on, rust, callAt, newAt, placesLink, refsAt, decoratorAt, conversionAt, columnOf, range16, index, snap, allEdges, defs, fileText, lineOf, LANGS, PY, CALL_KINDS, DEF_KINDS, excluded, skip, allSites, skippedUnits, inTarget, holdsOverloadImpl, nameMismatch, nestedCallable } = ctx;
  const ALLSITES = ctx.opts.allSites;
  const nodesByFile = new Map();
  for (const n of snap.nodes) {
    if (!LANGS.has(n.language) || n.kind === 'file') continue;
    (nodesByFile.get(n.file) ?? nodesByFile.set(n.file, []).get(n.file)).push({ id: n.id, kind: n.kind, name: n.name, file: n.file, s: n.start, e: n.end });
  }
  const indexed = new Set(snap.nodes.filter((n) => LANGS.has(n.language)).map((n) => n.file));
  const edgesAt = new Map();
  for (const e of allEdges) {
    if (!CALL_KINDS.has(e.kind) || e.line == null || !LANGS.has(e.slang)) continue;
    const k = `${e.sfile}:${e.line}`;
    (edgesAt.get(k) ?? edgesAt.set(k, []).get(k)).push(e);
  }
  // `decorates` edges by line, for decorator sites (SPEC §4 decorator).
  const decoratesAt = new Map();
  for (const e of allEdges) {
    if (e.kind !== 'decorates' || e.line == null || !LANGS.has(e.slang)) continue;
    const k = `${e.sfile}:${e.line}`;
    (decoratesAt.get(k) ?? decoratesAt.set(k, []).get(k)).push(e);
  }
  const unresolvedAt = new Map();
  for (const u of snap.unresolved) {
    if (!CALL_KINDS.has(u.kind)) continue;
    const k = `${u.file}:${u.line}`;
    (unresolvedAt.get(k) ?? unresolvedAt.set(k, []).get(k)).push(u.name);
  }

  // The definition is a declaration with no body: a .d.ts (.d.mts, .d.cts) file, a type literal's member, or a
  // member of an interface / type alias. Tagged `@decl` in the bucket key.
  const isDecl = (sym, d) => /\.d\.(m|c)?ts$/.test(d[0].file) || sym.includes('typeLiteral')
    || (nodesByFile.get(d[0].file) ?? []).some((n) => (n.kind === 'interface' || n.kind === 'type_alias')
      && n.s <= d[0].line && d[0].line <= n.e && n.s !== d[0].line);
  // `register(on) {` / `get(...params: any[]): Row {` opening an object literal's method: SCIP records
  // only a reference to the interface member it implements, no definition.
  const isMethodShorthand = (before, after) => {
    if (!/^\s*(?:(?:async|get|set|static)\s+|\*\s*)*$/.test(before)) return false;
    const open = after.indexOf('(');
    let depth = 0;
    for (let i = open; i < after.length; i++) {
      if (after[i] === '(') depth++;
      else if (after[i] === ')' && --depth === 0) return /^\s*(?::[^=]*)?\{\s*$/.test(after.slice(i + 1));
    }
    return false;
  };
  // The node a miss key's `>kind` names, when several hold the definition: a fixed order, never the snapshot's (#161).
  // Named like the call, then like the definition, then any holder; within that, a node in the definition's own file,
  // one that holds a site of it without the definition slack, the innermost span, the kind's place in DEF_KINDS (other
  // kinds after), then the id (`byId`).
  const kindRank = (k) => { const i = [...DEF_KINDS].indexOf(k); return i < 0 ? DEF_KINDS.size : i; };
  const targetNode = (cands, call, sym, d) => {
    const callee = defName(sym);
    const rank = (n) => [n.name === call ? 0 : n.name === callee ? 1 : 2, n.file === d[0].file ? 0 : 1,
      d.some((x) => x.file === n.file && n.s <= x.line && x.line <= n.e) ? 0 : 1, n.e - n.s, kindRank(n.kind)];
    let best = null; let bestRank = null;
    for (const n of cands) {
      const r = rank(n);
      const c = best ? r.findIndex((v, i) => v !== bestRank[i]) : -1;
      if (!best || (c >= 0 ? r[c] < bestRank[c] : byId(n.id, best.id) < 0)) { best = n; bestRank = r; }
    }
    return best;
  };
  const langOf = (f) => (f.match(/\.(\w+)$/)?.[1] ?? '-').replace(/^(m|c)(js|ts)$/, '$2');
  const buckets: Record<string, number> = {};
  const samples: Record<string, any[]> = {};
  let considered = 0;
  const units = [];
  for (const doc of index.documents) {
    const file = doc.relative_path;
    for (const o of doc.occurrences ?? []) {
      if ((o.symbol_roles ?? 0) & 1) continue;
      // `local N` symbols are numbered per document (context.ts)
      const sym = o.symbol.startsWith('local ') ? `${file}#${o.symbol}` : unctor(o.symbol);
      const kind = scipKind(sym);
      // SPEC §1: a nested function or an object literal's method is a project definition (`nested-callable`).
      if (kind !== 'method' && kind !== 'term' && kind !== 'type' && !(on('nested-callable') && nestedCallable(sym))) continue;
      const d = defs.get(sym);
      if (!d) continue;
      const [l0, start, a, b] = range16(file, o);
      if (b !== undefined) continue; // a reference spanning lines is not a call name
      const line = l0 + 1;
      const text = lineOf(file, line);
      const name = text.slice(start, a);
      const before = text.slice(0, start);
      const after = text.slice(a);
      const isNew = newAt(file, line, start);
      // A Go conversion in any form (`(*T)(x)`) is read as one here, so that `skip-type-without-new` takes it out of both tracks.
      const at = { start, end: a, symbol: sym };
      const isCall = rust ? rust.called(file, o) : callAt(file, line, at) || conversionAt(file, line, at);
      // SPEC §4: a decorator application (`@d`, `@d(...)`) is scored in its own column, never the headline.
      const decorator = !rust && on('decorator-column') && decoratorAt(file, line, start);
      if (!isNew && !isCall && !decorator) continue;
      // SPEC §5: scip-python gives each later `def` of an `@overload`ed function as a reference to its first
      // stub. `def get(` names a definition, so it is no call and no unit of either track.
      if (on('skip-def-name') && PY && /\bdef\s+$/.test(before)) { skip('skip-def-name'); continue; }
      // A skipped call is out of both tracks: its function pair is skipped too, not judged (SPEC §3).
      const skipUnit = (why) => { skippedUnits.push({ file, line, start, sym }); return skip(why); };
      if (on('skip-type-without-new') && !PY && kind === 'type' && !isNew && skipUnit('skip-type-without-new')) continue; // `Matcher<Args<P>>(`: a type position, not a call
      // SPEC §1, Rust: what a `const` or `static` holds is called through a pointer, so there is no call to find.
      if (rust && on('rust-fn-pointer') && kind === 'term' && skipUnit('rust-fn-pointer')) continue;
      if (on('skip-method-shorthand') && !PY && !rust && isMethodShorthand(before, after) && skipUnit('skip-method-shorthand')) continue;
      // `var request = require('supertest')`: SCIP's definition is the binding line, but the callee is
      // an installed package's export, so the call never had a project target (cf. local-module-alias).
      if (on('skip-external-module-binding') && !PY && d.every((x) => /=\s*require\(\s*['"](?![./])/.test(lineOf(x.file, x.line))) && skipUnit('skip-external-module-binding')) continue;
      // `var basename = path.basename`, `, Router = express.Router`: SCIP's definition is a binding to a
      // member of a required module. SCIP stops at the binding, and no subject should link a call to
      // that line, so whether the subject has the edge is unanswerable here (#15). Forward mode still
      // scores these sites: a subject linking `resolve(...)` to an unrelated `resolve` is a real error.
      const memberAlias = (x) => {
        const m = new RegExp(`(?:^|[\\s,;])${reLit(name)}\\s*=\\s*(?:(require\\([^)]*\\))|([\\w$]+))\\s*\\.\\s*[\\w$]+\\s*[;,]?\\s*$`).exec(lineOf(x.file, x.line));
        return !!m && (!!m[1] || new RegExp(`\\b${reLit(m[2])}\\s*=\\s*require\\(`).test(fileText(x.file)));
      };
      if (on('skip-module-member-alias') && !PY && d.every(memberAlias) && skipUnit('skip-module-member-alias')) continue;
      if ((excluded(file) || d.every((x) => excluded(x.file))) && skipUnit('corpus-exclude')) continue;
      // SPEC §5: the oracle's symbol names another definition than the token (`httpx.Response` -> `Request#`):
      // the oracle has no answer for this call, so it is no unit of either track.
      if (nameMismatch(name, o.symbol) && skipUnit('scip-name-mismatch')) continue;
      if (!decorator) considered++;
      units.push({ file, line, start, sym, kind, d, name, text, decorator });
    }
  }
  // SPEC §6: a subject edge carries at most one unit, so one edge can't be credited for two calls
  // (`r.name("a").name("b")`), nor a neighbouring call's edge for this one. Same-line edges are
  // assigned first, in SCIP document order, then edges up to 3 lines away, nearest first. Guessed
  // edges are never assigned: they only mark a unit found-heuristic-only.
  const used = new Set();
  // A `decorates` edge holds the decorator from either end.
  const asSource = (e) => ({ ...e, tname: e.ssimple, tkind: e.skind, tfile: e.sfile, tstart: e.sstart, tend: e.send });
  // SPEC §4: an edge to an overloaded function's implementation holds its definition too.
  const holds = (u, e) => inTarget(u.d, e, u.name, u.sym) || holdsOverloadImpl(u.d, e, u.name);
  const hits = (u, k) => [
    ...(edgesAt.get(`${u.file}:${u.line + k}`) ?? []).filter((e) => holds(u, e)),
    ...(u.decorator ? (decoratesAt.get(`${u.file}:${u.line + k}`) ?? []).filter((e) => holds(u, e) || holds(u, asSource(e))) : []),
  ];
  const take = (u, k) => {
    const all = hits(u, k); const e = all.find((x) => x.prov == null && !used.has(x));
    if (e && on('one-edge-per-unit')) used.add(e);
    // SPEC §6: links at one name of one call are one link, so the others carry no second call (`A(), A()`), whichever call this is.
    const at = e && on('one-unit-per-call') ? columnOf(e) : null;
    if (e && at != null && placesLink(u.file, e.line, at) && refsAt.get(`${u.file}:${e.line}`)!.some((r) => r.start === at && unctor(r.symbol) === u.sym)) {
      for (const x of all) if (x.prov == null && x.col === e.col) used.add(x);
    }
    return e;
  };
  for (const u of units) u.found = take(u, 0);
  for (const u of units) {
    if (u.found) continue;
    u.heuristic = hits(u, 0).some((e) => e.prov != null);
    if (!u.heuristic && on('found-other-line')) for (const k of [-1, 1, -2, 2, -3, 3]) if ((u.other = take(u, k))) break;
  }
  const decorators = { total: 0, causes: {} };
  for (const u of units) {
    const { file, line, start, sym, kind, d, name, text } = u;
    const site = { file, line };
    let cause;
    let tkind = null;
    let cg = null;
    if (u.found) cause = 'found';
    else if (u.heuristic) cause = 'found-heuristic-only';
    else if (u.other) cause = 'found-other-line';
    else {
      // An edge already credited to another call is not this call's wrong edge.
      const same = (edgesAt.get(`${file}:${line}`) ?? []).filter((e) => !used.has(e) && (namesIt(e.ref, name) || e.tname === name));
      const segsOf = (r) => (r ?? '').split(/\.|::/);
      const recv = same.find((e) => e.tname !== name && segsOf(e.ref).length > 1 && segsOf(e.ref).includes(e.tname));
      const wrong = same.find((e) => e !== recv);
      // SPEC §5 `target-not-a-node`: no node holds `D` (§2), counting the §4 overload set as `found` does, so a
      // subject that keeps only an `@overload`ed function's implementation has the node (its miss is `no-ref`).
      // A node holds `D` by `found`'s own test (`holds`: §2 inTarget with its callee names, constructor clauses and
      // DEF_SLACK, and the §4 overload set), at any site of `D` (a §4 declaration sibling's too): `import { a as b };
      // b()` is held by node `a`, a Python `__init__` by its class's node. Of several holders, `targetNode` picks one.
      const asEdge = (n) => ({ tname: n.name, tkind: n.kind, tfile: n.file, tstart: n.s, tend: n.e });
      const cands = [...new Set(d.map((x) => x.file))].flatMap((f) => nodesByFile.get(f) ?? []).filter((n) => holds(u, asEdge(n)));
      const tnode = targetNode(cands, name, sym, d);
      if (recv) { cause = 'receiver-fallback'; cg = recv; }
      else if (wrong) { cause = 'wrong-edge'; cg = wrong; }
      else if (!indexed.has(file)) cause = 'file-not-indexed';
      else if (!d.some((x) => indexed.has(x.file))) cause = 'target-file-not-indexed';
      else if (!tnode) cause = 'target-not-a-node';
      else if ((unresolvedAt.get(`${file}:${line}`) ?? []).some((r) => namesIt(r, name))) cause = 'unresolved-ref';
      else cause = 'no-ref';
      tkind = tnode?.kind ?? null;
    }
    if (u.decorator) {
      decorators.total++; decorators.causes[cause] = (decorators.causes[cause] ?? 0) + 1;
      if (ALLSITES) allSites.push({ site: `${file}:${line}`, name, key: `decorator|${cause}|${langOf(file)}|${kind}`, target: cg ? `${cg.tfile}:${cg.tqname}:${cg.tstart}` : null, scip: sym });
      continue;
    }
    const key = `missing|${cause}|${langOf(file)}|${kind}${on('decl-tag') && (rust ? rust.declared(sym) : isDecl(sym, d)) ? '@decl' : ''}${tkind ? `>${tkind}` : ''}`;
    buckets[key] = (buckets[key] ?? 0) + 1;
    if (ALLSITES) allSites.push({ site: `${file}:${line}`, name, key, target: cg ? `${cg.tfile}:${cg.tqname}:${cg.tstart}` : null, scip: sym });
    if (cause === 'found') continue;
    (samples[key] ??= []).push({
      site: `${site.file}:${site.line}:${start}`, code: text.trim().slice(0, 140), ref: name,
      codegraph: cg ? `${cg.tkind} ${cg.tfile}:${cg.tqname}:${cg.tstart}` : cause, scip: sym, scipDef: d[0],
    });
  }
  console.log(`call-site references considered: ${considered}`);
  const { maps, ...pairs } = pairTrack(ctx, units, skippedUnits);
  console.log(`function pairs: oracle ${pairs.oracle}, subject ${pairs.subject}, matched ${pairs.matched}`);
  return { buckets, samples, total: considered, unit: 'call sites', extra: { decorators, waterfall: ctx.waterfall(), pairs }, pairMaps: maps };
}
