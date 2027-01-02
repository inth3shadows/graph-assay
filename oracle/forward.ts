// The forward check: each subject call edge compared with SCIP at its call site (the verdicts and
// refinements are listed in oracle.ts's header).
import type { Context } from './context.ts';
import type { Tally } from './report.ts';
import { callUnits, type CallUnit } from './call-units.ts';
import { isLocal, reLit, scipKind, segs, unctor } from './symbols.ts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { repoPath } from '../lib/scip.ts';

export function forward(ctx: Context): Tally {
  const { on, rust, allEdges, classAround, defs, refsAt, scipFiles, columnOf, fileText, lineOf, LANGS, PY,
    CALL_KINDS, excluded, skip, allSites, inTarget, holdsOverloadImpl, propertyRead, nameMismatch, undefinedClass, compositeLiteral, conversionEdge, decoratorAt, rustPlace, bindsModule, valueUse, pyPassed } = ctx;
  const ALLSITES = ctx.opts.allSites;
  for (const e of allEdges) {
    if (!CALL_KINDS.has(e.kind) || !LANGS.has(e.slang)) continue;
    if (e.prov != null) skip(`guessed:${e.prov}`);
    else if (e.line == null) skip('no-site-line');
  }
  // Only edges the subject asserts: any provenance (codegraph `heuristic`; code-graph-rag `heuristic`,
  // `overload`) marks a guess, which SPEC §4 scores outside the main tables.
  const edges = allEdges.filter((e) => CALL_KINDS.has(e.kind) && e.prov == null && e.line != null && LANGS.has(e.slang));
  const { pyImportsFile, isPytestFixture } = python(ctx);
  const { unitOf, repeats } = callUnits(ctx);

  const buckets: Record<string, number> = {};
  const samples: Record<string, any[]> = {};
  const compared: { site: any; sample: any; unit: CallUnit | null }[] = [];
  for (const e of edges) {
    if ((excluded(e.sfile) || excluded(e.tfile)) && skip('corpus-exclude')) continue;
    // A framework edge recorded at the target's own declaration (Next.js route -> page).
    if (!rust && on('skip-framework-self-site') && e.sfile === e.tfile && e.line === e.tstart && skip('skip-framework-self-site')) continue;
    // SPEC §5: a Go composite literal `T{...}` is not a call.
    if (compositeLiteral(e) && skip('skip-composite-literal')) continue;
    // SPEC §5: nor is a Go conversion `T(x)`.
    if (conversionEdge(e) && skip('skip-conversion')) continue;
    // SPEC §5: a read of a Python property is no call site of the oracle's.
    if (propertyRead(e) && skip('skip-property-read')) continue;
    // A file the SCIP index didn't cover (outside the tsconfig's include).
    if (!scipFiles.has(e.sfile)) {
      compared.push({ site: { site: `${e.sfile}:${e.line}`, name: e.tname, key: 'outside-scip', target: `${e.tfile}:${e.tqname}:${e.tstart}` }, sample: null, unit: null });
      continue;
    }
    const parts = segs(e.ref ?? e.tname);
    const member = parts[parts.length - 1];
    // SPEC §4 constructor: an edge to a Python `__init__` (code-graph-rag links `Foo()` there) is an
    // edge to its class, so the site is compared at the class name against the class's span.
    // An explicit `__init__(...)` call (`super().__init__()`) is a call to the method itself. Read from the
    // site's text, never the subject's `ref`, which a subject may leave empty (code-graph-rag 0.5.0).
    const text = lineOf(e.sfile, e.line);
    // The line may hold both: `super().__init__(Helper())` is an explicit call to the base's `__init__`
    // and a constructor call of Helper. The class's name called on the line makes this edge the latter.
    const around = on('ctor-init') && PY && e.tname === '__init__' ? classAround(e.tfile, e.tstart) : null;
    const cls = around && (!/\b__init__\s*\(/.test(text) || new RegExp(`(?:^|[^\\w.])${reLit(around.name)}\\s*\\(`).test(text)) ? around : null;
    const t = cls ? { ...e, tname: cls.name, tstart: cls.start, tend: cls.end } : e;
    const want = cls ? cls.name : member;
    // codegraph's convention for a member it can't find: link the call to the
    // receiver object itself (`db.insert()` -> `db`, `fn.bind()` -> `fn`).
    // Also through an aliased import (`import { targetCounties as seeds }`, then `seeds.forEach()`).
    const receiverFallback = parts.length > 1 && e.tname !== member && (e.tname === parts[0]
      || (e.tkind !== 'function' && e.tkind !== 'method' && fileText(e.sfile).includes(`${e.tname} as ${parts[0]}`)));
    const onLine = refsAt.get(`${e.sfile}:${e.line}`) ?? [];
    // The called name, or (a chain broken over lines) the target's own name.
    let cands = onLine.filter((r) => text.slice(r.start, r.end) === want);
    if (cands.length === 0) cands = onLine.filter((r) => text.slice(r.start, r.end) === t.tname);
    const place = rust ? rustPlace(e) : null;
    if (place?.noCall) { skip('rust-not-a-call'); continue; }
    if (place) cands = place.refs;
    // A member call: the occurrence right after a `.` (not a receiver of the same name).
    if (!place?.byPath && parts.length > 1 && cands.length > 0) {
      const dotted = cands.filter((r) => (rust ? /[.?]\s*(?:r#)?$/ : /[.?]\s*$/).test(text.slice(0, r.start)));
      if (dotted.length > 0) cands = dotted;
      // The member is on this line but SCIP left it unresolved: don't compare against a
      // same-named argument (`idx.lexical.query(query)`).
      else if (text.includes(`.${member}`)) cands = [];
    }
    let verdict;
    let scip = null;
    let meant = null; // the reference the verdict was read at
    let elsewhere = false; // the edge's column is the name of a reference that does not hold the target, and another one does
    if (cands.length === 0) {
      verdict = 'no-scip-ref';
    } else {
      // Nearest column, when the subject's columns are in the oracle's encoding (or the line is ASCII, where
      // every encoding agrees); otherwise the oracle's document order.
      const col = columnOf(e);
      if (col != null) {
        cands = cands.sort((x, y) => Math.abs(x.start - col) - Math.abs(y.start - col));
      }
      const r = meant = cands[0];
      scip = unctor(r.symbol);
      const d = defs.get(scip) ?? defs.get(r.symbol);
      // SPEC §5: the oracle's symbol names another definition than the token it sits on: no answer.
      if (nameMismatch(text.slice(r.start, r.end), r.symbol)) verdict = 'scip-name-mismatch';
      else if (inTarget(d, t, want, scip)) verdict = 'ok';
      else if (on('receiver-fallback') && receiverFallback) verdict = 'receiver-fallback';
      else if (!d) verdict = isLocal(r.symbol) ? 'scip-local-undefined' : 'external';
      else if (isLocal(r.symbol)) {
        // A local binding: an alias of a module's export when bound from a dynamic import or require;
        // otherwise the subject linked a name the code shadows locally. With `local-module-alias-binding` the
        // local's own declaration is read from the syntax tree (ts-ast.ts): its initializer holds the import and
        // is no function. Without it, the v6 reading: an import or require before the first `;` of the 9 lines.
        const bound = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((k) => lineOf(d[0].file, d[0].line + k)).join(' ');
        verdict = on('local-module-alias') && (on('local-module-alias-binding') ? bindsModule(r.symbol) : /^[^;]*\b(import|require)\(/.test(bound)) ? 'local-module-alias' : 'local-shadow';
      } else verdict = 'wrong-target';
      // SPEC §4: a decorator application is no call of the headline. With no column, only when the line has the name nowhere else.
      // A link without an oracle answer stays unaligned there, as anywhere.
      if (!rust && on('skip-decorator') && verdict !== 'scip-name-mismatch' && verdict !== 'scip-local-undefined'
        && (col != null ? [r] : cands).every((c) => decoratorAt(e.sfile, e.line, c.start)) && skip('skip-decorator')) continue;
      // SPEC §5 `wrong-value-use`: the edge holds the right definition, but the name there is plainly a value,
      // not a call. With no column, only when every reference to the target on the line is one
      // (`apply(double, 2), double(2)` keeps `ok`).
      const target = (c) => inTarget(defs.get(unctor(c.symbol)) ?? defs.get(c.symbol), t, want, unctor(c.symbol));
      const asValue = (c) => on('wrong-value-use') && (rust ? !rust.calledAt(e.sfile, e.line, c) : valueUse(e.sfile, e.line, c, defs.get(unctor(c.symbol)) ?? defs.get(c.symbol)));
      // SPEC §5 `py-value-use`: only a link that stands at a name says which one it means: its column is the first character of the name, or of
      // the dotted name that ends in it (`errors.A`). Any other can be one to a call further on, also by another name (`made: A = factory(x)`).
      const meantAt = !PY || col == null || !on('py-value-use') || /[\p{L}\p{N}_]$/u.test(text.slice(0, col)) ? undefined
        : cands.find((c) => target(c) && col <= c.start && /^(?:[\p{L}\p{N}_]+\s*\.\s*)*$/u.test(text.slice(col, c.start)));
      if (verdict === 'ok' && ((meantAt && pyPassed(e.sfile, e.line, meantAt)) || (col != null ? [r] : cands.filter(target)).every(asValue))) verdict = 'wrong-value-use';
      // SPEC §5, Rust: with no column, a call of that name without an answer on the line can be the edge's.
      if (rust && on('rust-no-answer') && verdict !== 'ok' && col == null && cands.some(rust.noAnswer)) verdict = 'scip-local-undefined';
      // SPEC §5: `scip-local-undefined` and `scip-name-mismatch` are unaligned (no oracle answer), so no refinement applies.
      if (verdict !== 'ok' && verdict !== 'wrong-value-use' && verdict !== 'receiver-fallback' && verdict !== 'local-module-alias' && verdict !== 'scip-local-undefined' && verdict !== 'scip-name-mismatch') {
        // the same target as the first comparison: the class, after `ctor-init` (#42)
        // Another reference on the line holds the target. When every such reference is a value use, the edge is
        // `wrong-value-use` (it refines what would be `ok-other-column`, so the site keeps its stratum, SPEC §9; review F1).
        const others = on('ok-other-column') ? cands.slice(1).filter(target) : [];
        const other = others.find((c) => !asValue(c)) ?? others[0];
        if (other) {
          verdict = asValue(other) ? 'wrong-value-use' : 'ok-other-column'; scip = unctor(other.symbol);
          elsewhere = col === r.start; if (!elsewhere) meant = other;
        }
        // SPEC §4 overload set, Python: the target is a later stub or the implementation of the `@overload` stubs SCIP defines.
        else if (holdsOverloadImpl(d, e, member)) verdict = 'ok-overload-set';
        else if (on('noise:scip-shorthand-property') && scipKind(scip) === 'meta' && d && d.some((x) => new RegExp(`^\\s*[{,]?\\s*${reLit(member)}\\s*[,}]?\\s*$`).test(lineOf(x.file, x.line)))) verdict = 'noise:scip-shorthand-property';
        else if (on('noise:scip-builtin-shadowed') && PY && verdict === 'external' && /python-stdlib .*builtins\//.test(scip) && e.tfile === e.sfile
          // a byte order mark stays in Python's text for its columns, not for this search (round 6, B1)
          && new RegExp(`^(class|def)\\s+${reLit(member)}\\b`, 'm').test(fileText(e.sfile).replace(/^\uFEFF/, ''))) verdict = 'noise:scip-builtin-shadowed';
        else if (on('noise:pytest-fixture-param') && PY && scipKind(scip) === 'parameter' && isPytestFixture(e.tfile, e.tstart)) verdict = 'noise:pytest-fixture-param';
        else if (on('noise:scip-unresolved-module') && verdict === 'external' && /\/__init__:$/.test(scip)) verdict = 'noise:scip-unresolved-module';
        else if (on('noise:external-target-outside-scip') && verdict === 'external' && !scipFiles.has(e.tfile)) verdict = 'noise:external-target-outside-scip';
        else if (on('cross-file-unimported') && PY && !/\.\s*$/.test(text.slice(0, r.start)) && e.tfile !== e.sfile && !pyImportsFile(e.sfile, e.tfile)) verdict = 'cross-file-unimported';
        else if (verdict === 'external' && undefinedClass(e.sfile, e.line, r, t)) verdict = 'ok-undefined-class';
      }
    }
    const plain = verdict === 'ok' || verdict === 'ok-other-column' || verdict === 'outside-scip';
    const key = plain ? `${verdict}|${e.kind}|${e.by ?? '-'}` : `${verdict}|${e.kind}|${e.by ?? '-'}|${e.tkind}>${scipKind(scip)}`;
    compared.push({
      site: { site: `${e.sfile}:${e.line}`, name: member, key, target: `${e.tfile}:${e.tqname}:${e.tstart}`, scip },
      sample: plain ? null : {
        site: `${e.sfile}:${e.line}:${e.col}`, code: text.trim().slice(0, 140), ref: e.ref,
        codegraph: `${e.tkind} ${e.tfile}:${e.tqname}:${e.tstart}`, scip, scipDef: scip ? defs.get(scip)?.[0] ?? null : null,
      },
      unit: unitOf(e, { verdict, key, r: meant, elsewhere, t, want }),
    });
  }
  // SPEC §6: one call is one unit, so a link that repeats another one's is skipped, whatever its verdict.
  const repeated = repeats(compared.map((x) => x.unit));
  for (const [i, { site, sample }] of compared.entries()) {
    if (repeated.has(i) && skip('skip-repeated-link')) continue;
    buckets[site.key] = (buckets[site.key] ?? 0) + 1;
    if (ALLSITES) allSites.push(site);
    if (sample) (samples[site.key] ??= []).push(sample);
  }
  return { buckets, samples, total: edges.length, unit: 'edges', extra: { waterfall: ctx.waterfall() } };
}

// Python's import and fixture helpers for the forward refinements.
function python(ctx: Context) {
  const { opts: { repo }, lineOf } = ctx;
  // Every module path a file imports (anywhere in the file, relative ones resolved), as path
  // segments. `from a.b import c` yields a/b and a/b/c (c may be a submodule).
  const pyImportCache = new Map<string, string[][]>();
  const pyImports = (file: string) => {
    if (pyImportCache.has(file)) return pyImportCache.get(file);
    let text = '';
    // without a byte order mark, so an import on line 1 is seen (round 6, B2)
    const p = repoPath(repo, file);
    try { if (p) text = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''); } catch {}
    const here = path.dirname(file).split('/').filter((x) => x && x !== '.');
    const mod = (spec: string) => {
      const dots = spec.match(/^\.*/)[0].length;
      const rest = spec.slice(dots).split('.').filter(Boolean);
      return dots ? [...here.slice(0, here.length - (dots - 1)), ...rest] : rest;
    };
    const out = [];
    for (const m of text.matchAll(/^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n#]*)/gm)) {
      const base = mod(m[1]);
      if (base.length) out.push(base);
      for (const n of m[2].replace(/[()\\]/g, ' ').split(',')) {
        const name = n.trim().split(/\s+/)[0];
        if (name && name !== '*') out.push([...base, name]);
      }
    }
    for (const m of text.matchAll(/^[ \t]*import[ \t]+([^\n#]+)/gm)) {
      for (const n of m[1].split(',')) {
        const name = n.trim().split(/\s+/)[0];
        if (name) out.push(mod(name));
      }
    }
    pyImportCache.set(file, out);
    return out;
  };
  // Does `file` import the module `tfile` (or a package containing it)?
  const pyImportsFile = (file: string, tfile: string) => {
    const t = tfile.replace(/\.pyi?$/, '').split('/');
    if (t[t.length - 1] === '__init__') t.pop();
    return pyImports(file).some((imp) => {
      for (let i = 0; i + imp.length <= t.length; i++) if (imp.every((x, k) => t[i + k] === x)) return true;
      return false;
    });
  };
  const isPytestFixture = (file: string, start: number) => [start - 3, start - 2, start - 1, start]
    .some((l) => l > 0 && /^\s*@(pytest\.)?fixture\b/.test(lineOf(file, l)));
  return { pyImportsFile, isPytestFixture };
}
