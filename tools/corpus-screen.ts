#!/usr/bin/env node
// Which held-out candidates the makers or users of the measured tools may have worked with (#108):
//
//   node tools/corpus-screen.ts fetch <dir> --until <time>      the four tools' public histories -> <dir> (needs `gh`)
//   node tools/corpus-screen.ts run <dir>                       from <dir> alone -> corpus/draw/screen.tsv
//   node tools/corpus-screen.ts run <dir> --side discovery      a trial: prints the counts, writes nothing
//
// A candidate is dropped, by the first of these that holds:
//   corpus      it is a row of an earlier corpus file, by GitHub id
//   maintainer  the maintainer used it with one of the tools (corpus/draw/used.txt), by GitHub id
//   owner/name  that is written in a tool's code, a commit message, an issue, a pull request or a comment on either
//   name        the bare name is a whole word in a commit message, an issue, a pull request or a comment. Not in code
// Upper and lower case are the same. A word goes on through letters, digits, "_" and "-": "koa.js", "_koa_" and "\\nkoa" with the
// escape written out hold the word koa, and "koa-router" does not. Many repository names are plain English words, so the rule drops
// more than it must. That costs candidates, not blindness.
//
// The code is read at two commits: the version that will be measured (pins.env and docker/crg-requirements.lock) and the default
// branch at --until. Commits are those of every branch and tag, by their committer date. An issue, a pull request or a comment
// counts when it was opened by --until, with the text it has at the fetch: GitHub does not list older texts, so fetch soon after
// --until. Not read: the summary text of a pull request review, discussions, commits that only a pull request holds,
// binary files, and a repository's former names.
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
export const SCHEMA = 'graph-assay/corpus-screen@1';
export const TOOLS: Record<string, string> = {
  codegraph: 'colbymchenry/codegraph', 'code-graph-rag': 'vitali87/code-graph-rag',
  'codebase-memory-mcp': 'DeusData/codebase-memory-mcp', 'code-review-graph': 'tirth8205/code-review-graph',
};
/** The version of each tool that will be measured, as its repository names it. */
export function versions(root: string): Record<string, string> {
  const pin = (tool: string, file: string, re: RegExp, tag = 'v') => {
    const m = re.exec(fs.readFileSync(path.join(root, file), 'utf8'));
    if (!m) throw new Error(`${file} pins no ${tool}`);
    return [tool, tag + m[1]];
  };
  return Object.fromEntries([
    pin('codegraph', 'pins.env', /^CODEGRAPH_COMMIT=(\S+)$/m, ''), pin('code-graph-rag', 'pins.env', /^CGR_VERSION=(\S+)$/m),
    pin('codebase-memory-mcp', 'pins.env', /^CBM_VERSION=(\S+)$/m), pin('code-review-graph', 'docker/crg-requirements.lock', /^code-review-graph==(\S+)/m),
  ]);
}
export const EARLIER = ['corpus/v1.txt', 'corpus/v2.txt', 'corpus/v3.txt', 'corpus/v4.txt'];
export const TEXTS = ['items', 'comments', 'reviews'] as const;
type Text = typeof TEXTS[number];

// --- the rule ---

export const RULES = ['corpus', 'maintainer', 'owner/name', 'name'] as const;
export type Rule = typeof RULES[number];
export interface Hit { rule: Rule; where: string }

/** Without these characters at either end. A loop, since a pattern takes very long on a long run of them. */
function trim(s: string, chars: string): string {
  let i = 0, j = s.length;
  while (i < j && chars.includes(s[i])) i++;
  while (j > i && chars.includes(s[j - 1])) j--;
  return s.slice(i, j);
}
/** A piece of text as it is, and without the punctuation or emphasis around it. */
const forms = (s: string) => new Set([s, trim(s, '.-'), trim(s, '._-')]);
/** The text without what addresses, code, JSON, Markdown and terminal logs do to a name: colour codes (a pasted one can lose its
 * start), characters written as numbers, and backslashes. Two of these have more than one meaning, and nobody can say which is meant
 * here, so there is a reading for each. "%25" starts a character written twice over ("%253Dcast"), or is a percent sign ("100%25cast"), so
 * a text is read with none to three of its layers undone.
 * A backslash takes the letter after it along ("\necho"), is not there ("my\_repo", "\/"), or stands between two words ("src\echo"). */
function unescape(s: string): string[] {
  const char = (code: number) => String.fromCharCode(code).toLowerCase();
  const bare = s.replace(/(?:\x1b|\^\[|\\{1,8}(?:x1b|u001b|u\{1b\}|033|e))\[[0-9;?]*[a-z]|\[\d[\d;]*m/g, ' ');
  const layers = new Set([bare]);
  for (let i = 0, t = bare; i < 3; i++) layers.add(t = t.replace(/%25/g, '%'));
  return [...layers].flatMap((t) => {
    const plain = t.replace(/(?:%|\\{1,8}(?:x|u00)|&#x0*)([0-9a-f]{2});?/g, (_, hex) => char(parseInt(hex, 16))).replace(/&#0*(\d{2,3});/g, (_, n) => char(Number(n)));
    const ends = plain.replace(/\\{1,8}(?:u[0-9a-f]{4}|[a-z]|[0-7]{1,3})/g, ' ');
    return [ends.replace(/\\/g, ''), plain.replace(/\\{1,8}(?=[a-z\d])/g, ' ').replace(/\\/g, ''), ends, plain];
  });
}

/** Collects why each candidate is dropped: the strongest rule, and the first place that shows it. */
export class Matcher {
  readonly hits = new Map<number, Hit>();
  private names = new Map<string, number[]>();
  private full = new Map<string, number[]>();
  private ids = new Set<number>();
  /** The most dots a name has. */
  private dots = 0;
  constructor(rows: Pick<Candidate, 'id' | 'name'>[]) {
    const add = (m: Map<string, number[]>, k: string, id: number) => { m.set(k, [...(m.get(k) ?? []), id]); };
    for (const r of rows) {
      const i = r.name.indexOf('__'), owner = r.name.slice(0, i).toLowerCase(), name = r.name.slice(i + 2).toLowerCase();
      if (/[a-z0-9]/.test(name)) add(this.names, name, r.id);
      add(this.full, `${owner}/${name}`, r.id); this.ids.add(r.id);
      this.dots = Math.max(this.dots, name.split('.').length - 1);
    }
  }
  private hit(ids: number[] | undefined, rule: Rule, where: string): void {
    for (const id of ids ?? []) {
      const had = this.hits.get(id);
      if (!had || RULES.indexOf(rule) < RULES.indexOf(had.rule)) this.hits.set(id, { rule, where });
    }
  }
  id(id: number, rule: Rule, where: string): void { if (this.ids.has(id)) this.hit([id], rule, where); }
  /** Every piece between dots, and every row of such pieces a name could be. `first`: only those `s` starts with. */
  private pieces(s: string, first: boolean): string[] {
    const p = s.split('.'), out: string[] = [];
    const from = first ? p.findIndex(Boolean) + 1 : p.length; // ".x" starts with x too
    for (let i = 0; i < from; i++) for (let j = i + 1; j <= Math.min(p.length, i + 1 + this.dots); j++) out.push(p.slice(i, j).join('.'));
    return out;
  }
  /** `names`: whether the bare name counts here. */
  text(text: string, where: string, names: boolean): void {
    const low = text.toLowerCase();
    this.read(low, where, names);
    if (/[\\%\x1b]|&#|\^\[|\[\d[\d;]*m/.test(low)) for (const t of new Set(unescape(low))) this.read(t, where, names);
  }
  private read(text: string, where: string, names: boolean): void {
    // one class and no nesting: a line of code can be megabytes without a space
    for (const [run] of text.matchAll(/[\w./-]+/g)) {
      const parts = run.split('/');
      for (let i = 1; i < parts.length; i++) {
        const owners = [...forms(parts[i - 1])].filter(Boolean);
        if (owners.length) for (const x of this.pieces(parts[i], true)) for (const name of forms(x)) for (const o of owners) this.hit(this.full.get(`${o}/${name}`), 'owner/name', where);
      }
      if (names) for (const p of parts) for (const x of this.pieces(p, false)) for (const name of forms(x)) this.hit(this.names.get(name), 'name', where);
    }
  }
}

// --- what was fetched ---

/** An issue or pull request, a comment on one, or a comment on a pull request's lines: its number, the comment's id (0 for the
 * issue or pull request itself), when, and the text. */
export type Entry = [number: number, id: number, at: string, text: string];
export interface Fetched { repo: string; version: string; head: string; at: string; refs: string; counts: Record<Text, number>; sha256: Record<Text, string> }
export interface Named { name: string; id: number }
export interface Sources {
  schema: string; until: string; list: string; tools: Record<string, Fetched>;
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

/** Some objects of a repository, in the order asked for. Plumbing, since `git log` leaves out or recodes what the user's settings say. */
function* objects(dir: string, oids: string[]): Generator<Buffer> {
  const out = git(dir, ['cat-file', '--batch'], `${oids.join('\n')}\n`);
  let at = 0;
  for (const oid of oids) {
    const nl = out.indexOf(10, at), m = /^([0-9a-f]+) (?:blob|commit) (\d+)$/.exec(out.subarray(at, nl).toString());
    if (m?.[1] !== oid) throw new Error(`${dir}: git gives no ${oid}`);
    yield out.subarray(nl + 1, nl + 1 + Number(m[2]));
    at = nl + 1 + Number(m[2]) + 1;
  }
}
const CHUNK = 64 * 1024 * 1024;
/** A file as text, or null for a binary one. Names are plain ASCII, so any other encoding that holds ASCII as it is will do. */
function textOf(b: Buffer): string | null {
  if (b[0] === 0xff && b[1] === 0xfe) return b.toString('utf16le');
  if (b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(0, b.length & ~1)).swap16().toString('utf16le');
  return b.subarray(0, 8000).includes(0) ? null : b.toString('latin1');
}
/** Every text file of some commits, each content once, with the first path and commit that hold it. */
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
    const some: typeof all = [];
    for (let size = 0; i < all.length && (!some.length || size + all[i][1].size < CHUNK); i++) { some.push(all[i]); size += all[i][1].size; }
    let k = 0;
    for (const body of objects(dir, some.map(([oid]) => oid))) {
      const { path: file, commit } = some[k++][1], text = textOf(body);
      if (text !== null) yield { path: file, commit, text };
    }
  }
}
/** Every commit message of the branches and tags. A commit whose date cannot be read counts as old: it is read. */
export function* messagesOf(dir: string, until: number): Generator<{ commit: string; text: string }> {
  const all = git(dir, ['rev-list', '--branches', '--tags']).toString().split('\n').filter(Boolean);
  let k = 0;
  for (const body of objects(dir, all)) {
    const commit = all[k++], raw = body.toString('latin1'), end = raw.indexOf('\n\n');
    const time = /^committer .* (\d+) [+-]\d+$/m.exec(raw.slice(0, end < 0 ? raw.length : end));
    if (end >= 0 && !(time && Number(time[1]) * 1000 > until)) yield { commit, text: raw.slice(end + 2) };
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
    for (const c of messagesOf(repo, until)) m.text(c.text, `${tool}@${c.commit.slice(0, 12)}`, true);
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
    `until ${s.until}; ${LIST} ${s.list}; ${USED} ${s.used?.file}`,
    ...Object.entries(s.tools).map(([tool, t]) => `${tool} ${t.repo} at ${t.version}: code at ${t.at} and ${t.head}; refs ${t.refs}; ${TEXTS.map((k) => `${t.counts[k]} ${k} ${t.sha256[k]}`).join('; ')}`),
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
async function again<T>(what: string, wait: number, go: () => Promise<T>, worth: (e: unknown) => boolean = () => true): Promise<T> {
  for (let t = 1; ; t++) {
    try { return await go(); } catch (e) {
      if (!worth(e)) throw e;
      // the message of a failed command starts with the command, which can fill it
      const why = ((e as { stderr?: string }).stderr?.trim() || (e as Error).message).slice(0, 400);
      if (t === TRIES) throw new Error(`${what}: ${why}`);
      console.error(`${what}, try ${t}: ${why}`);
      await new Promise((r) => setTimeout(r, t * wait));
    }
  }
}
const WAIT = 5000;
class ShortList extends Error {}
const NUMBER = '(.issue_url // .pull_request_url | split("/") | last | tonumber)';
const LISTS: Record<Text, { url: string; jq: string }> = {
  items: { url: 'issues?state=all&per_page=100', jq: '[.number, 0, .created_at, (.title + "\\n" + (.body // ""))]' },
  comments: { url: 'issues/comments?per_page=100', jq: `[${NUMBER}, .id, .created_at, (.body // "")]` },
  reviews: { url: 'pulls/comments?per_page=50', jq: `[${NUMBER}, .id, .created_at, (.body // "")]` },
};
const PARTS = ['issues', 'pullRequests'];
const count = (part: string) => `query($o:String!,$n:String!,$endCursor:String){repository(owner:$o,name:$n){${part}(first:50,after:$endCursor){totalCount pageInfo{hasNextPage endCursor} nodes{number comments{totalCount}${
  part === 'issues' ? '' : ' reviewThreads(first:100){nodes{comments{totalCount}}}'}}}}}`;
/** How many comments and review comments each issue or pull request has. Review comments of a pull request's first 100 threads. */
function parseCounts(text: string): [number: number, comments: number, reviews: number][] {
  const pages = text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as [number, [number, number, number][]]);
  if (!pages.length || !Number.isInteger(pages[0][0])) throw new Error('GitHub gives no count');
  const rows = pages.flatMap(([, r]) => r), n = new Set(rows.map(([x]) => x)).size;
  if (n < pages[0][0]) throw new Error(`the count holds ${n} of ${pages[0][0]}`);
  return rows;
}
/** A tool's issues, pull requests and comments. A list can end early without an error, so each is held against GitHub's own count.
 * That count is GraphQL's: the `comments` number in the list of issues includes hidden comments, which no list gives. A list that is
 * short is read again: a comment deleted between two pages moves another one out of it. */
export const fetchTexts = (repo: string, api: Api, wait = WAIT) => again(repo, wait, () => listTexts(repo, api, wait), (e) => e instanceof ShortList);
async function listTexts(repo: string, api: Api, wait: number): Promise<Record<Text, Entry[]>> {
  const [owner, name] = repo.split('/');
  // counted first, so what is written meanwhile makes a list longer and never shorter
  const told = (await Promise.all(PARTS.map((part) => again(`${repo} ${part}`, wait, async () => parseCounts(await api(['graphql', '--paginate', '-f', `query=${count(part)}`, '-f', `o=${owner}`, '-f', `n=${name}`,
    '--jq', `.data.repository.${part} | [.totalCount, [.nodes[] | [.number, .comments.totalCount, ([.reviewThreads.nodes[]?.comments.totalCount] | add // 0)]]] | @json`])))))).flat();
  if (!told.length) throw new Error(`${repo}: GitHub counts no issue and no pull request`);
  const [items, comments, reviews] = await Promise.all(TEXTS.map((k) => again(`${repo} ${k}`, wait, async () => parseEntries(await api(['--paginate', `repos/${repo}/${LISTS[k].url}`, '--jq', `.[] | ${LISTS[k].jq} | @json`]), `${repo} ${k}`))));
  const numbers = new Set(items.map(([n]) => n));
  const per = (list: Entry[]) => { const m = new Map<number, Set<number>>(); for (const [n, id] of list) m.set(n, (m.get(n) ?? new Set()).add(id)); return m; };
  const got = { comments: per(comments), reviews: per(reviews) };
  for (const [n, c, r] of told) {
    if (!numbers.has(n)) throw new ShortList(`${repo}#${n} is missing from the list of issues`);
    for (const [what, there] of [['comments', c], ['reviews', r]] as const) {
      const here = got[what].get(n)?.size ?? 0;
      if (here < there) throw new ShortList(`${repo}#${n}: ${here} ${what} came, and GitHub counts ${there}`);
    }
  }
  return { items, comments, reviews };
}

async function fetchAll(root: string, dir: string, until: string): Promise<void> {
  if (!TIME.test(until) || !(Date.parse(until) <= Date.now())) throw new Error('--until takes a past time such as 2026-12-24T00:00:00Z');
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
  const { draw } = loadDraw(root), pinned = versions(root);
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
    const version = pinned[tool], at = git(to, ['rev-parse', '--verify', `${version}^{commit}`]).toString().trim();
    const [when] = git(to, ['rev-list', '--timestamp', '-1', at]).toString().split(' ');
    if (Number(when) * 1000 > Date.parse(until)) throw new Error(`${tool} ${version} is of ${new Date(Number(when) * 1000).toISOString()}, after ${until}`);
    const counts = {} as Fetched['counts'], hashes = {} as Fetched['sha256'];
    for (const k of TEXTS) {
      const kept = texts[k].filter(([, , when]) => when <= until), text = kept.map((e) => `${JSON.stringify(e)}\n`).join('');
      fs.writeFileSync(path.join(dir, `${tool}.${k}.jsonl`), text);
      counts[k] = kept.length; hashes[k] = sha256(text);
    }
    console.log(`${tool}: ${TEXTS.map((k) => `${counts[k]} ${k}`).join(', ')}`);
    return { repo, version, head: headAt(to, until), at, refs: refsOf(to), counts, sha256: hashes };
  };
  const tools = Object.fromEntries(await Promise.all(Object.entries(TOOLS).map(async ([tool, repo]) => [tool, await one(tool, repo)] as const)));
  const s: Sources = {
    schema: SCHEMA, until, list: draw.list, tools,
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
  for (const [tool, v] of Object.entries(versions(root))) if (s.tools[tool].version !== v) throw new Error(`${tool} is pinned at ${v}, and ${s.tools[tool].version} was read: the versions are fixed before the screen`);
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
  const usage = 'usage: corpus-screen.ts fetch <dir> --until <time> | run <dir> [--side heldout|discovery]   [--root <checkout>]';
  let cmd: string, dir: string, rest: string[], root: string, until: string | undefined, side: string | undefined;
  try {
    const a = parseArgs({ allowPositionals: true, options: {
      until: { type: 'string' }, side: { type: 'string' },
      root: { type: 'string', default: path.dirname(path.dirname(fileURLToPath(import.meta.url))) },
    } });
    [cmd, dir, ...rest] = a.positionals;
    ({ until, side } = a.values); root = path.resolve(a.values.root);
    const fits = cmd === 'fetch' ? until !== undefined && side === undefined : cmd === 'run' && until === undefined && ['heldout', 'discovery', undefined].includes(side);
    if (!dir || rest.length || !fits) throw new Error('unknown command or argument');
  } catch (e) {
    console.error(`${(e as Error).message}\n${usage}`);
    process.exit(2);
  }
  try {
    if (cmd === 'fetch') await fetchAll(root, path.resolve(dir), until!);
    else runScreen(root, path.resolve(dir), (side ?? 'heldout') as Side);
  } catch (e) {
    console.error(`corpus-screen: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
