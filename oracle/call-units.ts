// SPEC §6 `one-unit-per-call`: one call is one unit of call-site precision, however many links a subject draws for it.
// forward.ts gives each link its verdict first. Then this groups the links that compete for the same calls on a line, and says
// how many of each group those calls can carry; the rest repeat them.
import type { Context } from './context.ts';
import { CTOR, segs, unctor } from './symbols.ts';

/** What a link stands for: the calls it competes for, how many of those the line has, and its own place among them. */
export interface CallUnit {
  group: string;
  /** How many links of the group are units: the line's calls of it. */
  room: number;
  /** The link's column when it tells which call the link stands at, else null: then only `room` limits it. */
  at: number | null;
  /** Which link stays: compared from the first value to the last, so the graph's order never decides. */
  order: (string | number)[];
}

const UNANSWERED = new Set(['no-scip-ref', 'outside-scip', 'scip-local-undefined', 'scip-name-mismatch']);
/** The verdicts of a link that holds what the compiler names: a match in either variant, or the right definition at a value. */
const HOLDS = new Set(['ok', 'ok-other-column', 'ok-overload-set', 'ok-undefined-class', 'local-module-alias', 'wrong-value-use']);

export function callUnits(ctx: Context) {
  const { on, rust, PY, defs, refsAt, lineOf, columnOf, classAround, inTarget, firstStub, valueUse, pyPassed, callAt, newAt, placesLink } = ctx;
  const defsOf = (r) => defs.get(unctor(r.symbol)) ?? defs.get(r.symbol);
  const isCall = (e, r) => (rust ? rust.calledAt(e.sfile, e.line, r) : callAt(e.sfile, e.line, r) || newAt(e.sfile, e.line, r.start));
  const isValue = (e, r) => (rust ? !rust.calledAt(e.sfile, e.line, r) : valueUse(e.sfile, e.line, r, defsOf(r)) || (PY && on('py-value-use') && pyPassed(e.sfile, e.line, r)));

  const rooms = new Map<string, number>();
  /** The unit of edge `e`, whose verdict was read at the reference `r`. `t` and `want` are the target and the name it was compared by.
   * `elsewhere`: its column is the name `r`, which does not hold the target, where another reference on the line does. Null when the
   * rule is off or the link has no oracle answer: such a link is never a repeat. */
  const unitOf = (e, { verdict, key, r, elsewhere, t, want }): CallUnit | null => {
    if (!on('one-unit-per-call') || !r || UNANSWERED.has(verdict)) return null;
    const text = lineOf(e.sfile, e.line); const word = text.slice(r.start, r.end);
    const onLine = refsAt.get(`${e.sfile}:${e.line}`) ?? [];
    const site = `${e.sfile}:${e.line}`; const col = columnOf(e);
    const asValue = verdict === 'wrong-value-use';
    let group: string; let refs; let room: number | undefined;
    // A link whose column is another call's name claims that other call: there it is a link to something else.
    if (HOLDS.has(verdict) && !elsewhere) {
      // One unit for each call of what the compiler names, whatever node the link ends at (a class or its constructor, a stub or
      // the implementation, `X.d.ts` or its `X.js`).
      const symbol = unctor(r.symbol);
      group = `holds|${site}|${symbol}|${asValue}`; room = rooms.get(group);
      refs = room === undefined ? onLine.filter((x) => unctor(x.symbol) === symbol) : [];
    } else {
      // One unit for each definition claimed, for each call of the name. A call that holds it counts too: a link at the start of
      // `put(q).put(1).put(2)` can be one to the method. Where a column places the link, that alone limits it. SPEC §4: a constructor is its class,
      // and a Python `@overload` set is one definition.
      const cls = !rust && CTOR.has(e.tname) ? classAround(e.tfile, e.tstart) : null;
      group = `claims|${site}|${word}|${e.tfile}:${cls ? `${cls.start}:${cls.name}` : `${firstStub(e)}:${e.tname}`}`;
      refs = onLine.filter((x) => text.slice(x.start, x.end) === word);
    }
    // The line's calls by recall's own test, or its mentions of the name when it has none. Several references at one place are one.
    const places = (list) => new Set(list.map((x) => x.start)).size;
    room ??= Math.max(1, places(refs.filter((x) => (asValue ? isValue(e, x) : isCall(e, x)))) || places(refs));
    if (group.startsWith('holds|')) rooms.set(group, room); // the same for every link of such a group
    const own = segs(e.ref ?? e.tname).at(-1) === word ? 0 : 1;
    return { group, room, at: col === r.start && placesLink(e.sfile, e.line, col) ? col : null,
      order: [own, verdict === 'ok' ? 0 : 1, key, `${e.tfile}:${e.tqname}:${e.tstart}`, col ?? Infinity] };
  };

  /** The indexes of the links that repeat another one of their group. */
  const repeats = (units: (CallUnit | null)[]): Set<number> => {
    const groups = new Map<string, number[]>();
    units.forEach((u, i) => { if (u) (groups.get(u.group) ?? groups.set(u.group, []).get(u.group)!).push(i); });
    const out = new Set<number>();
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      list.sort((i, j) => { const a = units[i]!.order; const b = units[j]!.order; const k = a.findIndex((v, n) => v !== b[n]); return k < 0 ? 0 : a[k] < b[k] ? -1 : 1; });
      const taken = new Set<number>(); let kept = 0;
      for (const i of list) {
        const { at, room } = units[i]!;
        if (kept >= room || (at !== null && taken.has(at))) { out.add(i); continue; }
        kept++; if (at !== null) taken.add(at);
      }
    }
    return out;
  };
  return { unitOf, repeats };
}
