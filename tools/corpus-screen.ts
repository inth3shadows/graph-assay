#!/usr/bin/env node
// Which held-out candidates the makers or users of the measured tools may have worked with (#108):
//
//   node tools/corpus-screen.ts fetch <dir> --until <time> --at <tool>=<ref> ...   the four tools' public histories -> <dir> (needs `gh`)
//   node tools/corpus-screen.ts run <dir>                                          from <dir> alone -> corpus/draw/screen.tsv
//   node tools/corpus-screen.ts run <dir> --side discovery                         a trial: prints the counts, writes nothing
//
// A candidate is dropped, by the first of these that holds:
//   corpus      it is a row of an earlier corpus file, by GitHub id
//   maintainer  the maintainer used it with one of the tools (corpus/draw/used.txt), by GitHub id
//   owner/name  that is written in a tool's code, a commit message, an issue, a pull request or a comment on either
//   name        the bare name is a whole word in a commit message, an issue, a pull request or a comment. Not in code
// Upper and lower case are the same. A word goes on through letters, digits, "_" and "-": "koa.js" holds the word koa, and
// "koa-router" does not. Many repository names are plain English words, so the rule drops more than it must. That costs
// candidates, not blindness.
//
// The code is read at two commits: the version that will be measured (--at) and the default branch at --until. Commits are those
// of every branch and tag. Nothing written after --until counts. Not read: the summary text of a pull request review, discussions,
// commits that only a pull request holds, and a repository's former names.
//
// The held-out side is screened once, before the second random value, and the result is committed: `run` refuses when it is there
// or was on main. <dir> is not committed; the result names what was in it by commit, count and sha256.
// Exit 0 when done, 1 when something is missing or refused, 2 on a usage error.
import { execFile, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { isMain } from '../lib/main.ts';
import { checkHistory, fetchMain, gitEnv, LIST, loadDraw, sha256, sideOf, touches, writeNew, type Candidate, type Side } from './corpus-draw.ts';

export const SCREEN = 'corpus/draw/screen.tsv';
export const USED = 'corpus/draw/used.txt';
const PINS = 'pins.env';
export const SCHEMA = 'graph-assay/corpus-screen@1';
export const TOOLS: Record<string, string> = {
  codegraph: 'colbymchenry/codegraph', 'code-graph-rag': 'vitali87/code-graph-rag',
  'codebase-memory-mcp': 'DeusData/codebase-memory-mcp', 'code-review-graph': 'tirth8205/code-review-graph',
};
export const EARLIER = ['corpus/v1.txt', 'corpus/v2.txt', 'corpus/v3.txt', 'corpus/v4.txt'];
export const TEXTS = ['items', 'comments', 'reviews'] as const;
type Text = typeof TEXTS[number];

// --- the rule ---

export const RULES = ['corpus', 'maintainer', 'owner/name', 'name'] as const;
export type Rule = typeof RULES[number];
export interface Hit { rule: Rule; where: string }

/** Without the punctuation a sentence puts around a word. */
const bare = (s: string) => s.replace(/^[.-]+/, '').replace(/[.-]+$/, '');
const repoName = (s: string) => bare(s).replace(/\.git$/, '');

/** Collects why each candidate is dropped: the strongest rule, and the first place that shows it. */
export class Matcher {
  readonly hits = new Map<number, Hit>();
  private names = new Map<string, number[]>();
  private full = new Map<string, number[]>();
  private ids = new Set<number>();
  constructor(rows: Pick<Candidate, 'id' | 'name'>[]) {
    const add = (m: Map<string, number[]>, k: string, id: number) => { m.set(k, [...(m.get(k) ?? []), id]); };
    for (const r of rows) {
      const i = r.name.indexOf('__'), owner = r.name.slice(0, i).toLowerCase(), name = r.name.slice(i + 2).toLowerCase();
      add(this.names, bare(name), r.id); add(this.full, `${owner}/${repoName(name)}`, r.id); this.ids.add(r.id);
    }
  }
  private hit(ids: number[] | undefined, rule: Rule, where: string): void {
    for (const id of ids ?? []) {
      const had = this.hits.get(id);
      if (!had || RULES.indexOf(rule) < RULES.indexOf(had.rule)) this.hits.set(id, { rule, where });
    }
  }
  id(id: number, rule: Rule, where: string): void { if (this.ids.has(id)) this.hit([id], rule, where); }
  /** `names`: whether the bare name counts here. */
  text(text: string, where: string, names: boolean): void {
    // one class and no nesting: a line of code can be megabytes without a space
    for (const [run] of text.toLowerCase().matchAll(/[\w./-]+/g)) {
      if (!names && !run.includes('/')) continue;
      const parts = run.split('/');
      for (let i = 1; i < parts.length; i++) this.hit(this.full.get(`${bare(parts[i - 1])}/${repoName(parts[i])}`), 'owner/name', where);
      if (names) for (const p of parts) {
        const w = bare(p);
        if (!w) continue;
        this.hit(this.names.get(w), 'name', where);
        if (w.includes('.')) for (const x of w.split('.')) this.hit(this.names.get(bare(x)), 'name', where);
      }
    }
  }
}

// --- what was fetched ---

/** An issue or pull request, a comment on one, or a comment on a pull request's lines: its number, the comment's id (0 for the
 * issue or pull request itself), when, and the text. */
export type Entry = [number: number, id: number, at: string, text: string];
export interface Fetched { repo: string; head: string; at: string; refs: string; counts: Record<Text, number>; sha256: Record<Text, string> }
export interface Named { name: string; id: number }
export interface Sources {
  schema: string; until: string; list: string; pins: string; tools: Record<string, Fetched>;
  earlier: { files: Record<string, string>; rows: Named[] }; used: { file: string; rows: Named[] } | null;
}

const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
export function parseEntries(text: string, what: string): Entry[] {
  return text.split('\n').filter(Boolean).map((l, i) => {
    let e: unknown;
    try { e = JSON.parse(l); } catch { e = null; }
    if (!Array.isArray(e) || e.length !== 4 || !Number.isInteger(e[0]) || !Number.isInteger(e[1]) || !TIME.test(e[2]) || typeof e[3] !== 'string') {
      throw new Error(`${what} line ${i + 1} is not an entry: ${l.slice(0, 80)}`);
    }
    return e as Entry;
  });
}

/** `owner/name` lines. `none` alone says there are none, so a file nobody filled in is not read as that. */
export function parseUsed(text: string): string[] {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (lines.length === 1 && lines[0] === 'none') return [];
  if (!lines.length) throw new Error(`${USED} is empty: write "none" if there are none`);
  const bad = lines.find((l) => !/^[\w.-]+\/[\w.-]+$/.test(l));
  if (bad !== undefined) throw new Error(`${USED}: not owner/name: ${bad}`);
  return lines;
}
/** The GitHub repositories an earlier corpus file names. */
export function corpusNames(text: string, file: string): string[] {
  return text.split('\n').filter((l) => l.trim() && !l.startsWith('#')).map((l) => {
    const m = /^\S+\s+https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\s/.exec(l);
    if (!m) throw new Error(`${file}: no GitHub address in: ${l.slice(0, 80)}`);
    return m[1];
  });
}

const git = (dir: string, a: string[], input?: string): Buffer => {
  const r = spawnSync('git', ['--no-replace-objects', '-C', dir, ...a], { input, env: gitEnv(), maxBuffer: 2 ** 31 - 1 });
  if (r.status !== 0) throw new Error(`git ${a[0]} in ${dir}: ${r.error?.message ?? r.stderr.toString().trim().slice(0, 300)}`);
  return r.stdout;
};
/** The default branch's commit at a time. */
export function headAt(dir: string, until: string): string {
  const c = git(dir, ['rev-list', '-1', '--first-parent', `--before=${until}`, 'HEAD']).toString().trim();
  if (!c) throw new Error(`${dir}: no commit before ${until}`);
  return c;
}
export const refsOf = (dir: string) => sha256(git(dir, ['for-each-ref', '--format=%(objectname) %(refname)']));

const CHUNK = 64 * 1024 * 1024;
/** Every text file of some commits, each content once, with a path that holds it. */
export function* codeOf(dir: string, commits: string[]): Generator<{ path: string; commit: string; text: string }> {
  const blobs = new Map<string, { path: string; commit: string; size: number }>();
  for (const commit of new Set(commits)) {
    for (const l of git(dir, ['ls-tree', '-r', '-l', '-z', commit]).toString().split('\0')) {
      const m = /^\d+ blob ([0-9a-f]+) +(\d+)\t([\s\S]*)$/.exec(l); // a submodule is no blob
      if (m && !blobs.has(m[1])) blobs.set(m[1], { path: m[3], commit, size: Number(m[2]) });
    }
  }
  const all = [...blobs];
  for (let i = 0; i < all.length;) {
    let size = 0;
    const some: typeof all = [];
    do { some.push(all[i]); size += all[i][1].size; i++; } while (i < all.length && size + all[i][1].size < CHUNK);
    const out = git(dir, ['cat-file', '--batch'], `${some.map(([oid]) => oid).join('\n')}\n`);
    let at = 0;
    for (const [oid, b] of some) {
      const nl = out.indexOf(10, at), body = out.subarray(nl + 1, nl + 1 + b.size);
      if (out.subarray(at, nl).toString() !== `${oid} blob ${b.size}`) throw new Error(`${dir}: git did not give ${b.path} as it is listed`);
      at = nl + 1 + b.size + 1;
      if (!body.subarray(0, 8000).includes(0)) yield { path: b.path, commit: b.commit, text: body.toString('latin1') };
    }
  }
}

/** Reads everything in `dir` against the candidates. */
export function screen(dir: string, s: Sources, rows: Candidate[]): Map<number, Hit> {
  const m = new Matcher(rows), until = Date.parse(s.until);
  for (const r of s.earlier.rows) m.id(r.id, 'corpus', r.name);
  for (const r of s.used?.rows ?? []) m.id(r.id, 'maintainer', USED);
  for (const [tool, t] of Object.entries(s.tools)) {
    const repo = path.join(dir, `${tool}.git`);
    if (refsOf(repo) !== t.refs) throw new Error(`${repo} is not as it was fetched`);
    for (const f of codeOf(repo, [t.at, t.head])) m.text(f.text, `${tool}@${f.commit.slice(0, 12)}:${f.path}`, false);
    for (const c of git(repo, ['log', '--branches', '--tags', '--format=%H %ct %B%x00']).toString().split('\0')) {
      const x = /^\s*([0-9a-f]+) (\d+) ([\s\S]*)$/.exec(c);
      if (x && Number(x[2]) * 1000 <= until) m.text(x[3], `${tool}@${x[1].slice(0, 12)}`, true);
    }
    for (const k of TEXTS) {
      const file = path.join(dir, `${tool}.${k}.jsonl`), text = fs.readFileSync(file, 'utf8');
      if (sha256(text) !== t.sha256[k]) throw new Error(`${file} is not as it was fetched`);
      for (const [number, id, , body] of parseEntries(text, file)) m.text(body, `${tool}#${number}${k === 'items' ? '' : ` comment ${id}`}`, true);
    }
  }
  return m.hits;
}

// --- the result ---

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b), i = s.length >> 1;
  return !s.length ? '-' : String(s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2);
};
/** Kept and dropped side by side: an average speaks for the kept ones, so the difference is published with it. */
export function summary(rows: Candidate[], hits: Map<number, Hit>): string[] {
  return ['go', 'python'].flatMap((language) => {
    const all = rows.filter((r) => r.language === language), dropped = all.filter((r) => hits.has(r.id)), kept = all.filter((r) => !hits.has(r.id));
    const line = (what: string, x: Candidate[]) => `${language} ${what} ${x.length} (${(100 * x.length / Math.max(1, all.length)).toFixed(1)}%), median ${median(x.map((r) => r.stars))} stars and ${median(x.map((r) => r.kb))} KB`;
    return [line('kept', kept), `${line('dropped', dropped)}: ${RULES.map((rule) => `${rule} ${dropped.filter((r) => hits.get(r.id)!.rule === rule).length}`).join(', ')}`];
  });
}
/** A path in a tool's code can hold any character. */
const cell = (s: string) => s.replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
export function formatScreen(s: Sources, rows: Candidate[], hits: Map<number, Hit>): string {
  const head = [
    'The name screen of the held-out side, by tools/corpus-screen.ts (#108). Do not edit: it ran once, before the second random value.',
    `until ${s.until}; ${LIST} ${s.list}; ${PINS} ${s.pins}; ${USED} ${s.used?.file}`,
    ...Object.entries(s.tools).map(([tool, t]) => `${tool} ${t.repo}: code at ${t.at} and ${t.head}; refs ${t.refs}; ${TEXTS.map((k) => `${t.counts[k]} ${k} ${t.sha256[k]}`).join('; ')}`),
    ...summary(rows, hits),
  ];
  const body = rows.filter((r) => hits.has(r.id)).sort((a, b) => (a.language === b.language ? a.id - b.id : a.language < b.language ? -1 : 1))
    .map((r) => [r.language, r.id, r.name, hits.get(r.id)!.rule, cell(hits.get(r.id)!.where)].join('\t'));
  return `${[...head.map((h) => `# ${h}`), 'language\tid\tname\trule\twhere', ...body, `# end: ${body.length} rows`].join('\n')}\n`;
}

// --- commands ---

/** `gh api` with these arguments: gives its output, throws when it fails. */
export type Api = (args: string[]) => Promise<string>;
const execAsync = promisify(execFile);
const gh: Api = async (args) => (await execAsync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 2 ** 29 })).stdout;
const TRIES = 3;
/** Tries again, since GitHub refuses a busy caller for a while. What came with an error is thrown away. */
async function again<T>(what: string, wait: number, go: () => Promise<T>): Promise<T> {
  for (let t = 1; ; t++) {
    try { return await go(); } catch (e) {
      if (t === TRIES) throw new Error(`${what}: ${(e as Error).message.slice(0, 400)}`);
      await new Promise((r) => setTimeout(r, t * wait));
    }
  }
}
const WAIT = 5000;
const NUMBER = '(.issue_url // .pull_request_url | split("/") | last | tonumber)';
const LISTS: Record<Text, { url: string; jq: string }> = {
  items: { url: 'issues?state=all&per_page=100', jq: '[.number, 0, .created_at, (.title + "\\n" + (.body // ""))]' },
  comments: { url: 'issues/comments?per_page=100', jq: `[${NUMBER}, .id, .created_at, (.body // "")]` },
  reviews: { url: 'pulls/comments?per_page=50', jq: `[${NUMBER}, .id, .created_at, (.body // "")]` },
};
const PARTS = ['issues', 'pullRequests'];
const count = (part: string) => `query($o:String!,$n:String!,$endCursor:String){repository(owner:$o,name:$n){${part}(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{number comments{totalCount}}}}}`;
/** A tool's issues, pull requests and comments. A list can end early without an error, so each is held against GitHub's own count.
 * That count is GraphQL's: the `comments` number in the list of issues includes hidden comments, which no list gives. */
export async function fetchTexts(repo: string, api: Api, wait = WAIT): Promise<Record<Text, Entry[]>> {
  const [owner, name] = repo.split('/');
  // counted first, so what is written meanwhile makes a list longer and never shorter
  const told = (await Promise.all(PARTS.map((part) => again(`${repo} ${part}`, wait, async () => (await api(['graphql', '--paginate', '-f', `query=${count(part)}`, '-f', `o=${owner}`, '-f', `n=${name}`,
    '--jq', `.data.repository.${part}.nodes[] | [.number, .comments.totalCount] | @json`])).split('\n').filter(Boolean).map((l) => JSON.parse(l) as [number, number]))))).flat();
  if (!told.length) throw new Error(`${repo}: GitHub counts no issue and no pull request`);
  const [items, comments, reviews] = await Promise.all(TEXTS.map((k) => again(`${repo} ${k}`, wait, async () => parseEntries(await api(['--paginate', `repos/${repo}/${LISTS[k].url}`, '--jq', `.[] | ${LISTS[k].jq} | @json`]), `${repo} ${k}`))));
  const numbers = new Set(items.map(([n]) => n)), got = new Map<number, Set<number>>();
  for (const [n, id] of comments) got.set(n, (got.get(n) ?? new Set()).add(id));
  for (const [n, c] of told) {
    if (!numbers.has(n)) throw new Error(`${repo}#${n} is missing from the list of issues`);
    if ((got.get(n)?.size ?? 0) < c) throw new Error(`${repo}#${n}: ${got.get(n)?.size ?? 0} comments came, and GitHub counts ${c}`);
  }
  return { items, comments, reviews };
}

async function fetchAll(root: string, dir: string, until: string, at: Record<string, string>): Promise<void> {
  if (!TIME.test(until) || !(Date.parse(until) <= Date.now())) throw new Error('--until takes a past time such as 2026-12-24T00:00:00Z');
  const missing = Object.keys(TOOLS).filter((t) => !at[t]);
  if (missing.length) throw new Error(`--at is missing for ${missing.join(', ')}`);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
  const { draw } = loadDraw(root);
  const used = fs.existsSync(path.join(root, USED)) ? parseUsed(read(USED)) : null;
  const earlier = EARLIER.flatMap((f) => corpusNames(read(f), f));
  fs.mkdirSync(dir, { recursive: true });
  const ids = async (names: string[]): Promise<Named[]> => {
    const out: Named[] = [];
    for (const name of new Set(names)) {
      const id = Number(await again(name, WAIT, () => gh([`repos/${name}`, '--jq', '.id'])));
      if (!(id > 0)) throw new Error(`${name}: GitHub gives no id`);
      out.push({ name, id });
    }
    return out;
  };
  const one = async (tool: string, repo: string): Promise<Fetched> => {
    const to = path.join(dir, `${tool}.git`);
    const [texts] = await Promise.all([fetchTexts(repo, gh), again(`${repo} clone`, WAIT, async () => {
      fs.rmSync(to, { recursive: true, force: true });
      await execAsync('git', ['clone', '--quiet', '--bare', `https://github.com/${repo}.git`, to], { env: gitEnv() });
    })]);
    const measured = git(to, ['rev-parse', '--verify', `${at[tool]}^{commit}`]).toString().trim();
    const counts = {} as Fetched['counts'], hashes = {} as Fetched['sha256'];
    for (const k of TEXTS) {
      const kept = texts[k].filter(([, , when]) => when <= until), text = kept.map((e) => `${JSON.stringify(e)}\n`).join('');
      fs.writeFileSync(path.join(dir, `${tool}.${k}.jsonl`), text);
      counts[k] = kept.length; hashes[k] = sha256(text);
    }
    console.log(`${tool}: ${TEXTS.map((k) => `${counts[k]} ${k}`).join(', ')}`);
    return { repo, head: headAt(to, until), at: measured, refs: refsOf(to), counts, sha256: hashes };
  };
  const tools = Object.fromEntries(await Promise.all(Object.entries(TOOLS).map(async ([tool, repo]) => [tool, await one(tool, repo)] as const)));
  const s: Sources = {
    schema: SCHEMA, until, list: draw.list, pins: sha256(read(PINS)), tools,
    earlier: { files: Object.fromEntries(EARLIER.map((f) => [f, sha256(read(f))])), rows: await ids(earlier) },
    used: used && { file: sha256(read(USED)), rows: await ids(used) },
  };
  writeNew(dir, 'sources.json', `${JSON.stringify(s, null, 1)}\n`);
}

/** Refuses sources that were fetched for something else than what `root` holds now. */
export function checkSources(root: string, s: Sources, list: string, side: Side): void {
  const now = (f: string) => { const p = path.join(root, f); return fs.existsSync(p) ? sha256(fs.readFileSync(p)) : null; };
  if (s.schema !== SCHEMA) throw new Error(`sources.json: schema is not ${SCHEMA}`);
  if (Object.keys(TOOLS).join() !== Object.keys(s.tools).join()) throw new Error('sources.json does not hold the four tools');
  if (s.list !== list) throw new Error(`sources.json was made for another ${LIST}`);
  if (EARLIER.some((f) => s.earlier.files[f] !== now(f))) throw new Error('an earlier corpus file changed since the fetch');
  if (side === 'discovery') return;
  if (!s.used) throw new Error(`${USED} was not there at the fetch: the held-out side needs the maintainer's list`);
  if (s.used.file !== now(USED)) throw new Error(`${USED} changed since the fetch`);
  if (s.pins !== now(PINS)) throw new Error(`${PINS} changed since the fetch: the versions are fixed before the screen`);
}

function runScreen(root: string, dir: string, side: Side): void {
  const { rows, draw } = loadDraw(root);
  if (side === 'heldout') {
    const once = `${SCREEN} exists or was on main before: the held-out side is screened once`;
    if (fs.existsSync(path.join(root, SCREEN))) throw new Error(once);
    fetchMain(root);
    if (!checkHistory(root, draw)) throw new Error('this is no full clone with origin/main, so git cannot tell whether the screen ran before');
    if (touches(root, SCREEN).length) throw new Error(once);
  }
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'sources.json'), 'utf8')) as Sources;
  checkSources(root, s, draw.list, side);
  const pool = rows.filter((r) => sideOf(r.ownerId, draw.sides.randomness) === side), hits = screen(dir, s, pool);
  if (side === 'heldout') writeNew(root, SCREEN, formatScreen(s, pool, hits));
  console.log([side === 'heldout' ? SCREEN : 'discovery side, nothing written', ...summary(pool, hits)].join('\n'));
}

if (isMain(import.meta.url)) {
  const usage = `usage: corpus-screen.ts fetch <dir> --until <time> --at <tool>=<ref> (for each of ${Object.keys(TOOLS).join(', ')}) | run <dir> [--side heldout|discovery]   [--root <checkout>]`;
  const at: Record<string, string> = {};
  let cmd: string, dir: string, rest: string[], root: string, until: string | undefined, side: string | undefined;
  try {
    const a = parseArgs({ allowPositionals: true, options: {
      until: { type: 'string' }, at: { type: 'string', multiple: true }, side: { type: 'string' },
      root: { type: 'string', default: path.dirname(path.dirname(fileURLToPath(import.meta.url))) },
    } });
    [cmd, dir, ...rest] = a.positionals;
    ({ until, side } = a.values); root = path.resolve(a.values.root);
    for (const x of a.values.at ?? []) {
      const [tool, ref] = [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)];
      if (!Object.hasOwn(TOOLS, tool) || !ref || ref.startsWith('-') || at[tool]) throw new Error(`--at takes each tool once, as <tool>=<ref>: ${x}`);
      at[tool] = ref;
    }
    const fits = cmd === 'fetch' ? until !== undefined && side === undefined : cmd === 'run' && until === undefined && !a.values.at && ['heldout', 'discovery', undefined].includes(side);
    if (!dir || rest.length || !fits) throw new Error('unknown command or argument');
  } catch (e) {
    console.error(`${(e as Error).message}\n${usage}`);
    process.exit(2);
  }
  try {
    if (cmd === 'fetch') await fetchAll(root, path.resolve(dir), until!, at);
    else runScreen(root, path.resolve(dir), (side ?? 'heldout') as Side);
  } catch (e) {
    console.error(`corpus-screen: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
