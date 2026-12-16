#!/usr/bin/env node
// Scored build diff (#190): two finished oracle runs of the same repos, one per build of a tool, joined call site by
// call site, so each change reads as fixed, regressed or unverified by the compiler oracle instead of as a raw edge
// diff. It reads the per-site records of out.json (forward) and out-missing.json (missing direction) in each
// w-<name>[-<subject>] dir and indexes nothing; the runs need ORACLE_ALLSITES=1, as the reproduction's have.
//
// Usage: node differential/scored.ts <base> <head> [--md out] [--json out] [--show N]
//   <base>, <head>: an oracle work dir (holding w-* dirs), or a reproduction results dir (holding work/ and
//   manifest.json). With both manifests, the pair is refused unless the SCIP tool versions, every shared repo's
//   pinned commit and the oracle's own code (manifest `files`: what oracle/run.sh runs and everything it imports) agree;
//   adapter files that differ are listed. Without manifests that check is not made, and the report says so.
//   --show N: list at most N shapes per class in the markdown (default 20); --json lists every site and group.
// Exit 0 = no regression, 1 = some regression, 2 = usage, a pair that cannot be compared, an incomplete comparison (a
// work dir where the subject failed on either side, left out of every count; a work dir or out-missing.json on one side
// only; a manifest whose status is not complete), or any other error.
//
// Classes follow the strict variant, SPEC's headline (§1, §5): per edge (lib/scores.ts forwardClass) a strict match
// is right; a tolerant-only match, noise or a mismatch is wrong (a strict non-match); an unaligned verdict is
// unverified (the oracle has no answer at the site). A forward site (subject edges at one call site and name):
//   regressed   more wrong edges on head than on base        fixed      fewer wrong edges on head
//   still-wrong as many wrong edges (more than none), changed
//   moved       the same classes, and every changed edge right (`ok` -> `ok-overload-set`, a resolution tier)
//   gained      more right edges, nothing wrong              lost       fewer right edges, nothing wrong
//   unverified  otherwise: only unaligned edges changed
// A missing-direction site (one oracle call site, SPEC §1) is right when `found` and wrong for any other cause
// (`found-other-line` is a strict miss): regressed, fixed and still-wrong as above; moved when only right records changed. Decorator sites
// (`decorator|...` keys) are out of the headline (SPEC §4) and only counted. A site in one run only is counted.
// The report marks the diff unscored when unverified changes outnumber fixed and regressed ones together.
// Changed sites are grouped by class, direction, subject and shape (the triage bucket key, bench/triage.ts, of the edge
// that made the change: an added wrong edge for regressed, a removed one for fixed), largest first, two examples each
// with the oracle/site.ts command that explains them (#191 step 2).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { forwardClass, missingCause } from '../lib/scores.ts';
import { isMain } from '../lib/main.ts';
import { describe } from '../bench/triage.ts';
import { baseWorkDir } from '../lib/subjects/names.ts';

export const FORWARD_CLASSES = ['regressed', 'fixed', 'still-wrong', 'moved', 'gained', 'lost', 'unverified'] as const;
export const MISSING_CLASSES = ['regressed', 'fixed', 'still-wrong', 'moved'] as const;

const family = (k: string) => { const c = forwardClass(k); return c === 'match' ? 'right' : c === 'unaligned' ? 'unverified' : 'wrong'; };
const missFamily = (k: string) => (missingCause(k) === 'found' ? 'right' : 'wrong');
const count = (xs: string[], v: string) => xs.filter((x) => x === v).length;
const verdict = (k: string) => k.split('|')[0];
const byCount = (wb: number, wh: number) => (wh > wb ? 'regressed' : wh < wb ? 'fixed' : wb ? 'still-wrong' : null);

/** Group per-site records by `id`, each group a sorted list of `entry` strings (a multiset: repeated edges count). */
function group(sites, id: (s) => string, entry: (s) => string) {
  const m = new Map<string, string[]>();
  for (const s of sites) { const k = id(s); if (!m.has(k)) m.set(k, []); m.get(k).push(entry(s)); }
  for (const v of m.values()) v.sort();
  return m;
}
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
/** Multiset difference a - b. */
const minus = (a: string[], b: string[]) => { const left = [...b]; return a.filter((x) => { const i = left.indexOf(x); if (i < 0) return true; left.splice(i, 1); return false; }); };
// A changed site's shape (step 2, #191): the triage bucket key (bench/triage.ts, SPEC §5) of the edge that made the
// change, on the side and of the family its class names; the first such key in sorted order when there are several.
const SHAPE_SIDE = { regressed: ['head', 'wrong'], 'still-wrong': ['head', 'wrong'], fixed: ['base', 'wrong'], gained: ['head', 'right'],
  lost: ['base', 'right'], moved: ['head', 'right'], unverified: ['either', 'unverified'] };
function forwardShape(cls: string, kb: string[], kh: string[]) {
  const [sideOf, fam] = SHAPE_SIDE[cls];
  const added = minus(kh, kb); const removed = minus(kb, kh);
  const pool = sideOf === 'head' ? added : sideOf === 'base' ? removed : [...added, ...removed];
  // A changed edge of the class's family first, then any edge of that family on the class's side (still-wrong keeps its
  // wrong edge when only a right one changed), then any changed edge.
  const own = sideOf === 'base' ? kb : sideOf === 'head' ? kh : [...kh, ...kb];
  return pool.filter((k) => family(k) === fam).sort()[0] ?? own.filter((k) => family(k) === fam).sort()[0] ?? pool.sort()[0] ?? null;
}

/** Forward: per (site, name), the subject's edges as `key\ttarget`. Returns changed sites with their class. Every
 * record's verdict is checked, changed or not: one the spec does not list throws (SPEC §5). */
export function classifyForward(baseSites, headSites) {
  for (const s of [...baseSites, ...headSites]) family(s.key);
  const id = (s) => `${s.site}\t${s.name}`; const entry = (s) => `${s.key}\t${s.target ?? ''}`;
  const b = group(baseSites, id, entry); const h = group(headSites, id, entry);
  const out = [];
  for (const k of [...new Set([...b.keys(), ...h.keys()])].sort()) {
    const eb = b.get(k) ?? []; const eh = h.get(k) ?? [];
    if (same(eb, eh)) continue;
    const keysOf = (es: string[]) => es.map((e) => e.split('\t')[0]);
    const fb = keysOf(eb).map(family); const fh = keysOf(eh).map(family);
    const [rb, rh] = [count(fb, 'right'), count(fh, 'right')];
    const cls = byCount(count(fb, 'wrong'), count(fh, 'wrong'))
      ?? (same([...fb].sort(), [...fh].sort())
        ? (keysOf([...minus(eh, eb), ...minus(eb, eh)]).every((k) => family(k) === 'right') ? 'moved' : 'unverified')
        : rh > rb ? 'gained' : rh < rb ? 'lost' : 'unverified');
    const [site, name] = k.split('\t');
    const edges = (es: string[]) => es.map((e) => { const [key, target] = e.split('\t'); return { verdict: verdict(key), key, target: target || null }; });
    const keys = (es: string[]) => es.map((e) => e.split('\t')[0]);
    out.push({ site, name, class: cls, shape: forwardShape(cls, keys(eb), keys(eh)), base: edges(eb), head: edges(eh) });
  }
  return out;
}

/** Missing direction: per oracle call site (site, name, oracle symbol), its causes. Decorator sites are counted
 * apart (`decorators`: changed decorator sites), never classed. */
export function classifyMissing(baseSites, headSites) {
  for (const s of [...baseSites, ...headSites]) {
    if (!/^(missing|decorator)\|/.test(s.key)) throw new Error(`unknown missing-direction record ${s.key} (SPEC §5)`);
    missingCause(s.key);
  }
  const id = (s) => `${s.site}\t${s.name}\t${s.scip ?? ''}`; const entry = (s) => s.key;
  const head = (s) => s.key.startsWith('missing|');
  const out = []; let onlyBase = 0; let onlyHead = 0;
  const b = group(baseSites.filter(head), id, entry); const h = group(headSites.filter(head), id, entry);
  for (const k of [...new Set([...b.keys(), ...h.keys()])].sort()) {
    const eb = b.get(k); const eh = h.get(k);
    if (!eb || !eh) { if (eb) onlyBase++; else onlyHead++; continue; }
    if (same(eb, eh)) continue;
    // as many wrong causes on both sides: still-wrong when there are some, moved when only right records changed
    const wb = count(eb.map(missFamily), 'wrong');
    const cls = byCount(wb, count(eh.map(missFamily), 'wrong')) ?? 'moved';
    const [site, name, scip] = k.split('\t');
    // the wrong cause that changed (removed for fixed, added otherwise), else the side's wrong cause (still-wrong)
    const wrong = (ks: string[]) => ks.filter((k) => missFamily(k) === 'wrong').sort()[0];
    const shape = (cls === 'fixed' ? wrong(minus(eb, eh)) ?? wrong(eb) : cls === 'moved' ? minus(eh, eb).sort()[0] ?? minus(eb, eh).sort()[0] : wrong(minus(eh, eb)) ?? wrong(eh)) ?? null;
    out.push({ site, name, scip: scip || null, class: cls, shape, base: eb.map(missingCause), head: eh.map(missingCause), baseKeys: eb, headKeys: eh });
  }
  const db = group(baseSites.filter((s) => !head(s)), id, entry); const dh = group(headSites.filter((s) => !head(s)), id, entry);
  const decorators = [...new Set([...db.keys(), ...dh.keys()])].filter((k) => !same(db.get(k) ?? [], dh.get(k) ?? [])).length;
  return { sites: out, onlyBase, onlyHead, decorators };
}

export class Refused extends Error {}
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new Refused(`${f}: ${e.message}`); } };

/** A side: its work dir and its manifest, if the dir is a reproduction results dir. */
export function side(dir: string) {
  const d = path.resolve(dir);
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) throw new Refused(`${dir}: not a directory`);
  // a results dir holds work/; its manifest is read when present (checkManifests says when it is not)
  if (fs.existsSync(path.join(d, 'work')) && fs.statSync(path.join(d, 'work')).isDirectory())
    return { dir: d, work: path.join(d, 'work'), manifest: fs.existsSync(path.join(d, 'manifest.json')) ? readJson(path.join(d, 'manifest.json')) : null };
  return { dir: d, work: d, manifest: null };
}

// The oracle's own code, whose change would pass for a change in the tool: what oracle/run.sh runs (the oracle and its
// helpers), every file those import, and the oracle's shell steps, read from this checkout. Adapter files
// (lib/subjects/) are the tool's side: listed, never refused. lib/scores.ts is not here: the oracle never imports it,
// and this script classes with the checkout's own copy.
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ORACLE_ENTRIES = ['oracle/oracle.ts', 'oracle/mask.ts', 'oracle/sandboxed.ts', 'oracle/ts-cover.ts', 'oracle/ts-infer.ts', 'oracle/go-outside.ts'];
export function oracleCode(root = ROOT) {
  const seen = new Set<string>(); const queue = [...ORACLE_ENTRIES];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f) || !fs.existsSync(path.join(root, f))) continue;
    seen.add(f);
    for (const m of fs.readFileSync(path.join(root, f), 'utf8').matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g)) queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1])));
  }
  for (const f of fs.readdirSync(path.join(root, 'oracle'))) if (f.endsWith('.sh')) seen.add(`oracle/${f}`);
  return new Set([...seen].filter((f) => !f.startsWith('lib/subjects/')));
}
let oracleFiles: Set<string> | null = null;
const ORACLE_CODE = (f: string) => (oracleFiles ??= oracleCode()).has(f);

/** Refuse a pair whose oracle inputs differ (SCIP tool versions, a shared repo's pin, the oracle's code); returns
 * what was checked. */
export function checkManifests(base, head) {
  if (!base || !head) return `not checked: ${!base && !head ? 'no manifest.json on either side' : `no manifest.json on the ${!base ? 'base' : 'head'} side`}`;
  const notes = [];
  // The npm tree (#173: the lock the TS and Python indexers came from) is compared when both sides record it; a
  // manifest from before it has none, and the versions are then compared without it.
  const tb = base.versions?.tools; const th = head.versions?.tools;
  if (!tb || !th) notes.push('SCIP tool versions not recorded');
  else {
    const hasTree = (t) => Object.hasOwn(t, 'npmTree');
    const both = hasTree(tb) && hasTree(th);
    const json = (t) => { const { npmTree: _tree, ...rest } = t; return JSON.stringify(rest); };
    if (json(tb) !== json(th)) throw new Refused(`the SCIP tool versions differ: base ${json(tb)}, head ${json(th)}`);
    if (both && tb.npmTree !== th.npmTree) throw new Refused(`the npm trees differ: base ${tb.npmTree ?? 'none'}, head ${th.npmTree ?? 'none'}`);
    if (hasTree(tb) !== hasTree(th)) notes.push(`npm tree not recorded on the ${hasTree(tb) ? 'head' : 'base'} side`);
  }
  const pins = new Map((base.repos ?? []).map((r) => [r.name, r.sha]));
  const shared = (head.repos ?? []).filter((r) => pins.has(r.name));
  const moved = shared.filter((r) => pins.get(r.name) !== r.sha).map((r) => r.name);
  if (moved.length) throw new Refused(`repos pinned at different commits: ${moved.join(', ')}`);
  if (!shared.length) notes.push('no repo pinned on both sides');
  const fb = base.files ?? {}; const fh = head.files ?? {};
  const differ = [...new Set([...Object.keys(fb), ...Object.keys(fh)])].filter((f) => fb[f] !== fh[f]).sort();
  const oracle = differ.filter(ORACLE_CODE);
  if (oracle.length) throw new Refused(`the oracle's code differs between the runs: ${oracle.join(', ')}`);
  if (!Object.keys(fb).length || !Object.keys(fh).length) notes.push('oracle code hashes not recorded');
  const adapters = differ.filter((f) => f.startsWith('lib/subjects/'));
  if (adapters.length) notes.push(`adapter files differ: ${adapters.join(', ')}`);
  const same = [!notes.includes('SCIP tool versions not recorded') && 'SCIP tool versions', !notes.includes('no repo pinned on both sides') && 'repo pins',
    !notes.includes('oracle code hashes not recorded') && 'oracle code'].filter(Boolean);
  const list = same.length > 1 ? `${same.slice(0, -1).join(', ')} and ${same.at(-1)}` : same[0];
  return `${list ? `checked: same ${list}` : 'not checked'}${notes.length ? `; ${notes.join('; ')}` : ''}`;
}

const records = (f) => {
  const j = readJson(f);
  if (!Array.isArray(j.sites)) throw new Refused(`${f}: no per-site records (run the oracle with ORACLE_ALLSITES=1)`);
  return j;
};
const sameMeta = (d, what, b, h) => {
  for (const k of ['spec', 'subject']) {
    if ((b[k] ?? null) !== (h[k] ?? null)) throw new Refused(`${d}: the ${what} runs differ in ${k} (base ${b[k]}, head ${h[k]}): verdicts are not comparable`);
  }
};

export const GROUPED = ['regressed', 'fixed', 'still-wrong', 'unverified'] as const;
/** A word as a POSIX shell reads it: bare when safe, else single-quoted. */
export const shellWord = (w: string) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);
/** triage's plain words for a shape, when the key has all four parts (`verdict|kind|by|node>scip`, `missing|cause|lang|kinds`);
 * a verdict whose key carries no kinds (`ok|calls|exact`, as the oracle writes some) is shown as it is. */
export const describeShape = (k: string | null) => (!k ? 'no shape' : k.split('|').length >= 4 ? describe(k) : `\`${k}\` (no kinds in this key)`);
/** Changed sites grouped by class, direction, subject and shape across work dirs, largest first; each group keeps two
 * examples with the oracle/site.ts command that explains one (run where the head's work dirs are). */
export function groupShapes(dirs, headWork: string) {
  const groups = new Map<string, any>();
  for (const [d, x] of Object.entries<any>(dirs)) {
    for (const [direction, items] of [['forward', x.forward], ['missing', x.missing ?? []]] as const) {
      for (const s of items) {
        if (!GROUPED.includes(s.class)) continue;
        const id = [s.class, direction, x.subject, s.shape].join('\n');
        const g = groups.get(id) ?? { class: s.class, direction, subject: x.subject, shape: s.shape, description: describeShape(s.shape), sites: 0, dirs: {}, examples: [] };
        g.sites++; g.dirs[d] = (g.dirs[d] ?? 0) + 1;
        if (g.examples.length < 2) {
          // by full key, so a change of resolution tier alone shows (it can be what makes the shape)
          const str = (es) => es.map((e) => (typeof e === 'string' ? e : `${e.key} ${e.target ?? '-'}`));
          const [b, hh] = s.baseKeys ? [s.baseKeys, s.headKeys] : [str(s.base), str(s.head)];
          g.examples.push({ dir: d, site: s.site, name: s.name, removed: minus(b, hh), added: minus(hh, b), unchanged: b.length - minus(b, hh).length,
            inspect: ['node', 'oracle/site.ts', path.join(headWork, baseWorkDir(d)), s.site, s.name, ...(x.subject ? ['--subject', x.subject] : [])].map(shellWord).join(' ') });
        }
        groups.set(id, g);
      }
    }
  }
  return [...groups.values()].sort((a, b) => GROUPED.indexOf(a.class) - GROUPED.indexOf(b.class) || b.sites - a.sites || String(a.shape).localeCompare(String(b.shape)));
}

export function compareRuns(baseDir: string, headDir: string) {
  const b = side(baseDir); const h = side(headDir);
  const manifests = checkManifests(b.manifest, h.manifest);
  const dirs = (w) => fs.readdirSync(w).filter((d) => d.startsWith('w-') && fs.existsSync(path.join(w, d, 'out.json'))).sort();
  const bd = dirs(b.work); const hd = dirs(h.work);
  const common = bd.filter((x) => hd.includes(x));
  if (!common.length) throw new Refused(`no work dir with an out.json on both sides (base ${bd.length}, head ${hd.length}): nothing to compare`);
  const result = { base: b.dir, head: h.dir, manifests, notCompared: [...bd.filter((d) => !hd.includes(d)).map((d) => `${d} (base only)`),
    ...hd.filter((d) => !bd.includes(d)).map((d) => `${d} (head only)`)], failed: [], incomplete: [], dirs: {}, total: null, groups: [], unscored: false };
  // A comparison is incomplete when a side holds what the other lacks (a work dir, or one direction's output), or a
  // run did not finish: what is missing could hold the regressions. Both sides lacking out-missing.json is a choice.
  result.incomplete.push(...result.notCompared);
  for (const [name, m] of [['base', b.manifest], ['head', h.manifest]] as const) {
    if (m && m.status !== 'complete') result.incomplete.push(`the ${name} run's manifest says ${m.status === undefined ? 'no status' : `status ${m.status}`}, not complete`);
  }
  const zero = (): { forward: Record<string, number>; missing: Record<string, number> } => ({ forward: Object.fromEntries(FORWARD_CLASSES.map((c) => [c, 0])),
    missing: { ...Object.fromEntries(MISSING_CLASSES.map((c) => [c, 0])), onlyBase: 0, onlyHead: 0, decorators: 0 } });
  const total = zero();
  for (const d of common) {
    const [fb, fh] = [records(path.join(b.work, d, 'out.json')), records(path.join(h.work, d, 'out.json'))];
    sameMeta(d, 'forward', fb, fh);
    const counts = zero();
    const forward = classifyForward(fb.sites, fh.sites);
    for (const x of forward) counts.forward[x.class]++;
    const mf = [path.join(b.work, d, 'out-missing.json'), path.join(h.work, d, 'out-missing.json')];
    let missing = null; let failed = [fb.subjectFailed && 'base', fh.subjectFailed && 'head'];
    if (mf.every((f) => fs.existsSync(f))) {
      const [mb, mh] = mf.map(records);
      sameMeta(d, 'missing-direction', mb, mh);
      failed = [failed[0] || (mb.subjectFailed && 'base'), failed[1] || (mh.subjectFailed && 'head')];
      missing = classifyMissing(mb.sites, mh.sites);
      for (const x of missing.sites) counts.missing[x.class]++;
      for (const k of ['onlyBase', 'onlyHead', 'decorators']) counts.missing[k] = missing[k];
    } else {
      const both = mf.every((f) => !fs.existsSync(f));
      const why = `${d} (missing direction: out-missing.json absent on ${both ? 'both sides' : !fs.existsSync(mf[0]) ? 'the base side' : 'the head side'})`;
      result.notCompared.push(why); if (!both) result.incomplete.push(why);
    }
    // A failed run has no graph: classing it against the other side would read as fixes or regressions (SPEC §8
    // scores a failure, but a diff of a failure against a graph says nothing about the change). Left out, listed.
    if (failed.some(Boolean)) { result.failed.push(`${d} (the subject failed on ${failed.filter(Boolean).join(' and ')})`); continue; }
    for (const dir of ['forward', 'missing']) for (const [c, v] of Object.entries<number>(counts[dir])) total[dir][c] += v;
    result.dirs[d] = { subject: fb.subject ?? null, spec: fb.spec ?? null, counts, forward, missing: missing?.sites ?? null };
  }
  result.total = total;
  result.groups = groupShapes(result.dirs, h.work);
  const decided = total.forward.fixed + total.forward.regressed + total.missing.fixed + total.missing.regressed;
  result.unscored = total.forward.unverified > decided;
  return result;
}

export const regressions = (r) => Object.values<any>(r.dirs).reduce((a, d) => a + d.counts.forward.regressed + d.counts.missing.regressed, 0);

const edgeList = (es) => (es.length ? es.map((e) => `${e.verdict} ${e.target ?? '-'}`).join(', ') : 'no edge');
export function markdown(r, show = 20) {
  const L = [`# Scored build diff`, '', `Base: \`${r.base}\`  `, `Head: \`${r.head}\`  `, `Oracle inputs: ${r.manifests}`, ''];
  const t = r.total;
  L.push(`**Totals** (strict, SPEC §1). Forward: ${t.forward.fixed} fixed, ${t.forward.regressed} regressed, ${t.forward['still-wrong']} still wrong, ${t.forward.unverified} unverified; ` +
    `${t.forward.moved} moved, ${t.forward.gained} gained, ${t.forward.lost} lost. Missing direction: ${t.missing.fixed} fixed, ${t.missing.regressed} regressed, ` +
    `${t.missing['still-wrong']} still wrong; ${t.missing.moved} moved; ${t.missing.onlyBase + t.missing.onlyHead} oracle sites in one run only; ${t.missing.decorators} decorator sites changed (not scored, SPEC §4).`);
  if (r.unscored) L.push('', '**Unscored:** unverified changes outnumber fixed and regressed ones; the oracle cannot judge most of this diff.');
  L.push('', '| work dir | fwd fixed | fwd regressed | fwd still wrong | fwd unverified | moved | gained | lost | miss fixed | miss regressed | miss still wrong | one run only | decorators |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [d, x] of Object.entries<any>(r.dirs)) {
    const f = x.counts.forward; const m = x.counts.missing;
    L.push(`| ${d} | ${f.fixed} | ${f.regressed} | ${f['still-wrong']} | ${f.unverified} | ${f.moved} | ${f.gained} | ${f.lost} | ${m.fixed} | ${m.regressed} | ${m['still-wrong']} | ${m.onlyBase + m.onlyHead} | ${m.decorators} |`);
  }
  if (r.failed.length) L.push('', `**Incomplete:** the subject failed, so these work dirs are left out of every count: ${r.failed.join('; ')}.`);
  if (r.incomplete.length) L.push('', `**Incomplete:** ${r.incomplete.join('; ')}.`);
  const alsoNot = r.notCompared.filter((x) => !r.incomplete.includes(x));
  if (alsoNot.length) L.push('', `Not compared: ${alsoNot.join('; ')}.`);
  for (const cls of GROUPED) {
    const gs = r.groups.filter((g) => g.class === cls);
    if (!gs.length) continue;
    L.push('', `## ${cls}: ${gs.reduce((a, g) => a + g.sites, 0)} sites in ${gs.length} shape${gs.length === 1 ? '' : 's'}`, '');
    for (const g of gs.slice(0, show)) {
      L.push(`- **${g.sites}** ${g.direction}, ${g.subject ?? 'subject unrecorded'}: ${g.description}  `,
        `  \`${g.shape ?? '-'}\` in ${Object.entries(g.dirs).map(([d, n]) => `${d} ${n}`).join(', ')}`);
      for (const e of g.examples) {
        const change = [...e.removed.map((x) => `-${x}`), ...e.added.map((x) => `+${x}`)].join(', ');
        L.push(`  - \`${e.site}\` ${e.name}: ${change}${e.unchanged ? ` (${e.unchanged} unchanged)` : ''}`, `    - inspect: \`${e.inspect}\``);
      }
    }
    if (gs.length > show) L.push(`- ... ${gs.length - show} more shapes (--json lists every site)`);
  }
  return L.join('\n') + '\n';
}

if (isMain(import.meta.url)) {
  const usage = 'usage: node differential/scored.ts <base> <head> [--md out] [--json out] [--show N]';
  try {
    const args = process.argv.slice(2);
    const opt = (k) => { const i = args.indexOf(k); if (i < 0) return null; const v = args[i + 1]; if (v === undefined || v.startsWith('--')) throw new Refused(`${k} needs a value`); args.splice(i, 2); return v; };
    const md = opt('--md'); const json = opt('--json'); const showArg = opt('--show');
    const show = showArg === null ? 20 : Number(showArg);
    if (args.length !== 2 || args.some((a) => a.startsWith('--')) || !Number.isInteger(show) || show < 0) throw new Refused(usage);
    const r = compareRuns(args[0], args[1]);
    const text = markdown(r, show);
    if (md) fs.writeFileSync(md, text); else process.stdout.write(text);
    if (json) fs.writeFileSync(json, JSON.stringify(r, null, 1));
    const n = regressions(r);
    console.error(`scored: ${n} regressed site(s) across ${Object.keys(r.dirs).length} work dir(s)${r.unscored ? '; unscored' : ''}`);
    // An incomplete comparison (a failed subject, a one-sided work dir or output, an unfinished run) is 2, whatever else was found.
    process.exitCode = r.failed.length || r.incomplete.length ? 2 : n ? 1 : 0;
  } catch (e) {
    // Exit 1 means a regression was found; anything that stops the comparison is 2, so a crash never reads as one.
    console.error(`scored: ${e instanceof Refused ? '' : 'error: '}${e.message}`); process.exitCode = 2;
  }
}
