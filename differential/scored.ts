#!/usr/bin/env node
// Scored build diff (#190): two finished oracle runs of the same repos, one per build of a tool, joined call site by
// call site, so each change reads as fixed, regressed or unverified by the compiler oracle instead of as a raw edge
// diff. It reads the per-site records of out.json (forward) and out-missing.json (missing direction) in each
// w-<name>[-<subject>] dir and indexes nothing; the runs need ORACLE_ALLSITES=1, as the reproduction's have.
//
// Usage: node differential/scored.ts <base> <head> [--md out] [--json out] [--show N]
//   <base>, <head>: an oracle work dir (holding w-* dirs), or a reproduction results dir (holding work/ and
//   manifest.json). With both manifests, the pair is refused unless the SCIP tool versions, every shared repo's
//   pinned commit and the oracle's own code (manifest `files` under oracle/, lib/scores.ts, lib/spec.ts) agree;
//   adapter files that differ are listed. Without manifests that check is not made, and the report says so.
//   --show N: list at most N items per class in the markdown (default 20); --json lists every item.
// Exit 0 = no regression, 1 = some regression, 2 = usage, a pair that cannot be compared, a work dir where the subject
// failed on either side (left out of every count, and listed), or any other error.
//
// Classes follow the strict variant, SPEC's headline (§1, §5): per edge (lib/scores.ts forwardClass) a strict match
// is right; a tolerant-only match, noise or a mismatch is wrong (a strict non-match); an unaligned verdict is
// unverified (the oracle has no answer at the site). A forward site (subject edges at one call site and name):
//   regressed   more wrong edges on head than on base        fixed      fewer wrong edges on head
//   still-wrong as many wrong edges (more than none), changed
//   moved       the same classes, other targets or keys (`ok` -> `ok-overload-set`, a resolution tier)
//   gained      more right edges, nothing wrong              lost       fewer right edges, nothing wrong
//   unverified  only unaligned edges changed
// A missing-direction site (one oracle call site, SPEC §1) is right when `found` and wrong for any other cause
// (`found-other-line` is a strict miss): regressed, fixed and still-wrong as above. Decorator sites
// (`decorator|...` keys) are out of the headline (SPEC §4) and only counted. A site in one run only is counted.
// The report marks the diff unscored when unverified changes outnumber fixed and regressed ones together.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { forwardClass, missingCause } from '../lib/scores.ts';
import { isMain } from '../lib/main.ts';

export const FORWARD_CLASSES = ['regressed', 'fixed', 'still-wrong', 'moved', 'gained', 'lost', 'unverified'] as const;
export const MISSING_CLASSES = ['regressed', 'fixed', 'still-wrong'] as const;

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
    const fb = eb.map((e) => family(e.split('\t')[0])); const fh = eh.map((e) => family(e.split('\t')[0]));
    const [rb, rh] = [count(fb, 'right'), count(fh, 'right')];
    const cls = byCount(count(fb, 'wrong'), count(fh, 'wrong'))
      ?? (same([...fb].sort(), [...fh].sort()) ? 'moved' : rh > rb ? 'gained' : rh < rb ? 'lost' : 'unverified');
    const [site, name] = k.split('\t');
    const edges = (es: string[]) => es.map((e) => { const [key, target] = e.split('\t'); return { verdict: verdict(key), target: target || null }; });
    out.push({ site, name, class: cls, base: edges(eb), head: edges(eh) });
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
    const cls = byCount(count(eb.map(missFamily), 'wrong'), count(eh.map(missFamily), 'wrong')) ?? 'still-wrong';
    const [site, name, scip] = k.split('\t');
    out.push({ site, name, scip: scip || null, class: cls, base: eb.map(missingCause), head: eh.map(missingCause) });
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
  if (fs.existsSync(path.join(d, 'work')) && fs.existsSync(path.join(d, 'manifest.json')))
    return { dir: d, work: path.join(d, 'work'), manifest: readJson(path.join(d, 'manifest.json')) };
  return { dir: d, work: d, manifest: null };
}

// The oracle's own code: a difference here would pass for a change in the tool.
const ORACLE_CODE = (f: string) => f.startsWith('oracle/') || f === 'lib/scores.ts' || f === 'lib/spec.ts';

/** Refuse a pair whose oracle inputs differ (SCIP tool versions, a shared repo's pin, the oracle's code); returns
 * what was checked. */
export function checkManifests(base, head) {
  if (!base || !head) return `not checked: ${!base && !head ? 'no manifest.json on either side' : `no manifest.json on the ${!base ? 'base' : 'head'} side`}`;
  const notes = [];
  const tools = (m) => (m.versions?.tools ? JSON.stringify(m.versions.tools) : null);
  if (tools(base) === null || tools(head) === null) notes.push('SCIP tool versions not recorded');
  else if (tools(base) !== tools(head)) throw new Refused(`the SCIP tool versions differ: base ${tools(base)}, head ${tools(head)}`);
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

export function compareRuns(baseDir: string, headDir: string) {
  const b = side(baseDir); const h = side(headDir);
  const manifests = checkManifests(b.manifest, h.manifest);
  const dirs = (w) => fs.readdirSync(w).filter((d) => d.startsWith('w-') && fs.existsSync(path.join(w, d, 'out.json'))).sort();
  const bd = dirs(b.work); const hd = dirs(h.work);
  const common = bd.filter((x) => hd.includes(x));
  if (!common.length) throw new Refused(`no work dir with an out.json on both sides (base ${bd.length}, head ${hd.length}): nothing to compare`);
  const result = { base: b.dir, head: h.dir, manifests, notCompared: [...bd.filter((d) => !hd.includes(d)).map((d) => `${d} (base only)`),
    ...hd.filter((d) => !bd.includes(d)).map((d) => `${d} (head only)`)], failed: [], dirs: {}, total: null, unscored: false };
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
    } else result.notCompared.push(`${d} (missing direction: out-missing.json absent on ${mf.filter((f) => !fs.existsSync(f)).length === 2 ? 'both sides' : 'one side'})`);
    // A failed run has no graph: classing it against the other side would read as fixes or regressions (SPEC §8
    // scores a failure, but a diff of a failure against a graph says nothing about the change). Left out, listed.
    if (failed.some(Boolean)) { result.failed.push(`${d} (the subject failed on ${failed.filter(Boolean).join(' and ')})`); continue; }
    for (const dir of ['forward', 'missing']) for (const [c, v] of Object.entries<number>(counts[dir])) total[dir][c] += v;
    result.dirs[d] = { subject: fb.subject ?? null, spec: fb.spec ?? null, counts, forward, missing: missing?.sites ?? null };
  }
  result.total = total;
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
    `${t.missing['still-wrong']} still wrong; ${t.missing.onlyBase + t.missing.onlyHead} oracle sites in one run only; ${t.missing.decorators} decorator sites changed (not scored, SPEC §4).`);
  if (r.unscored) L.push('', '**Unscored:** unverified changes outnumber fixed and regressed ones; the oracle cannot judge most of this diff.');
  L.push('', '| work dir | fwd fixed | fwd regressed | fwd still wrong | fwd unverified | moved | gained | lost | miss fixed | miss regressed | miss still wrong | one run only | decorators |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [d, x] of Object.entries<any>(r.dirs)) {
    const f = x.counts.forward; const m = x.counts.missing;
    L.push(`| ${d} | ${f.fixed} | ${f.regressed} | ${f['still-wrong']} | ${f.unverified} | ${f.moved} | ${f.gained} | ${f.lost} | ${m.fixed} | ${m.regressed} | ${m['still-wrong']} | ${m.onlyBase + m.onlyHead} | ${m.decorators} |`);
  }
  if (r.failed.length) L.push('', `**Incomplete:** the subject failed, so these work dirs are left out of every count: ${r.failed.join('; ')}.`);
  if (r.notCompared.length) L.push('', `Not compared: ${r.notCompared.join('; ')}.`);
  for (const cls of ['regressed', 'fixed', 'still-wrong', 'unverified']) {
    const fw = Object.entries<any>(r.dirs).flatMap(([d, x]) => x.forward.filter((s) => s.class === cls).map((s) => ({ d, ...s })));
    const ms = Object.entries<any>(r.dirs).flatMap(([d, x]) => (x.missing ?? []).filter((s) => s.class === cls).map((s) => ({ d, ...s })));
    if (!fw.length && !ms.length) continue;
    L.push('', `## ${cls}`, '');
    for (const s of fw.slice(0, show)) L.push(`- forward ${s.d} \`${s.site}\` ${s.name}: ${edgeList(s.base)} -> ${edgeList(s.head)}`);
    if (fw.length > show) L.push(`- ... ${fw.length - show} more forward sites (--json lists every one)`);
    for (const s of ms.slice(0, show)) L.push(`- missing ${s.d} \`${s.site}\` ${s.name}: ${s.base.join(', ')} -> ${s.head.join(', ')}`);
    if (ms.length > show) L.push(`- ... ${ms.length - show} more oracle sites (--json lists every one)`);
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
    // A work dir left out because the subject failed makes the comparison incomplete: 2, whatever else was found.
    process.exitCode = r.failed.length ? 2 : n ? 1 : 0;
  } catch (e) {
    // Exit 1 means a regression was found; anything that stops the comparison is 2, so a crash never reads as one.
    console.error(`scored: ${e instanceof Refused ? '' : 'error: '}${e.message}`); process.exitCode = 2;
  }
}
