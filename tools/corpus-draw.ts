#!/usr/bin/env node
// Which repositories a corpus is drawn from, and in what order (#108, #137). Three steps, none with a choice in it:
//
//   node tools/corpus-draw.ts list                       GitHub search -> corpus/draw/candidates.tsv (needs `gh`)
//   node tools/corpus-draw.ts sides                      after the list is on main: the random value that splits it
//   node tools/corpus-draw.ts order [discovery|heldout]  each side in drawn order, from the committed files alone
//
// list   every public Python and Go repository in the population (POPULATION, below) on the day it runs.
// sides  the list's last commit on origin/main fixes a round of the drand beacon: the first at least 24 hours after it.
//        Nobody can know that value when the list is merged. An owner's side is a hash of the value and the owner's
//        GitHub id, so all of an owner's repositories share it.
// order  by a hash of a random value and the repository's GitHub id. The discovery side uses the sides' value. The
//        held-out side waits for a second, later value (`heldout` in draw.json): until then nobody knows its order.
//
// Hashes: sha256 of "graph-assay/side@1\n<value>\n<owner id>" (first hex digit below 8: held-out) and of
// "graph-assay/order@1\n<value>\n<repository id>" (ascending). The label keeps the two apart.
// The beacon is drand's quicknet chain. Its value is the sha256 of the round's signature, which is checked here, and two
// relays must agree. The signature itself is not checked against the chain's public key: Node has no BLS12-381.
// Exit 0 when done, 1 when something is missing, refused or too early, 2 on a usage error.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { isMain } from '../lib/main.ts';

export const LIST = 'corpus/draw/candidates.tsv';
export const DRAW = 'corpus/draw/draw.json';
const SCHEMA = 'graph-assay/corpus-draw@1';
/** drand quicknet: https://api.drand.sh/<hash>/info. `genesis` in seconds; round 1 is at genesis. */
export const CHAIN = { hash: '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971', genesis: 1692803367, period: 3 };
const RELAYS = ['https://api.drand.sh', 'https://drand.cloudflare.com'];
const WAIT_MS = 24 * 3600 * 1000;

const LANGUAGES = { go: 'Go', python: 'Python' } as const;
export type Language = keyof typeof LANGUAGES;
export type Side = 'heldout' | 'discovery';
/** Sizes are GitHub's, in KB. */
const POPULATION = { minStars: 200, minKb: 100, maxKb: 15000, licenses: ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC'] };

/** `name` is owner__repo; an owner's name never holds two underscores in a row, so the first pair splits it. */
export interface Candidate { language: Language; id: number; ownerId: number; name: string; commit: string; license: string; stars: number; kb: number }
export interface Ranked extends Candidate { side: Side; rank: number }
export interface Slice { language: Language; from: number; to: number; reported: number; found: number }
export interface Beacon { round: number; randomness: string; signature: string }
/** A beacon value and the commit on main whose time chose its round. */
export interface Value extends Beacon { commit: string; merged: string }
export interface Draw { schema: string; chain: string; list: string; sides: Value; heldout: Value | null }

export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

// --- the list ---

/** A repository as GitHub's GraphQL search returns it. */
export interface Node {
  databaseId: number; nameWithOwner: string; stargazerCount: number; diskUsage: number; pushedAt: string; isFork: boolean; isArchived: boolean; isPrivate: boolean;
  licenseInfo: { spdxId: string } | null; primaryLanguage: { name: string } | null; owner: { databaseId?: number } | null; defaultBranchRef: { target: { oid: string } } | null;
}
export interface Page { repositoryCount: number; nodes: Node[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
export type Search = (query: string, after: string | null, first: number) => Promise<Page>;

/** The same day six months earlier, or that month's last day when it is shorter. */
export function sixMonthsBefore(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 6, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 7, Math.min(d, last))).toISOString().slice(0, 10);
}
export function queryFor(language: Language, since: string, from: number, to: number): string {
  const p = POPULATION;
  return `is:public language:${LANGUAGES[language]} stars:${from}..${to} size:${p.minKb}..${p.maxKb} ${p.licenses.map((l) => `license:${l.toLowerCase()}`).join(' ')} pushed:>=${since} fork:false archived:false sort:stars-asc`;
}
/** The row for a search result, or null when the repository itself does not meet the query: the search index can lag. */
export function candidateOf(x: Node, language: Language, since: string): Candidate | null {
  const p = POPULATION, license = x.licenseInfo?.spdxId, commit = x.defaultBranchRef?.target?.oid, ownerId = x.owner?.databaseId;
  if (x.isPrivate || x.isFork || x.isArchived || x.primaryLanguage?.name !== LANGUAGES[language] || !p.licenses.includes(license)
    || x.stargazerCount < p.minStars || x.diskUsage < p.minKb || x.diskUsage > p.maxKb || x.pushedAt.slice(0, 10) < since || !commit || !ownerId) return null;
  return { language, id: x.databaseId, ownerId, name: x.nameWithOwner.replace('/', '__'), commit, license, stars: x.stargazerCount, kb: x.diskUsage };
}

const CAP = 1000; // GitHub returns no result past this one
const SPLIT = 900; // counts move between the count and the read, so ranges stay below the cap
const TOP = 10_000_000; // more stars than any repository has
const TRIES = 3;
const READERS = 4;

/** Whether a row is one the list file can hold and the population admits. A commit id is SHA-1 or SHA-256. */
const isRow = (r: Candidate) => {
  const p = POPULATION;
  return Object.hasOwn(LANGUAGES, r.language) && r.id > 0 && r.ownerId > 0 && /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*__[\w.-]+$/.test(r.name)
    && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(r.commit) && p.licenses.includes(r.license) && r.stars >= p.minStars && r.kb >= p.minKb && r.kb <= p.maxKb;
};

/** Every candidate on `date`, by star range so that no search passes the cap. GitHub's pages can repeat or skip a result
 * while counts move, so a short range is read again, and what is still missing is recorded. */
export async function buildList(date: string, search: Search): Promise<{ rows: Candidate[]; slices: Slice[] }> {
  const since = sixMonthsBefore(date);
  const over = (language: Language, stars: string) => new Error(`more than ${CAP} ${language} repositories with ${stars} stars: the search cannot list them`);
  const plan: Slice[] = [];
  const split = async (language: Language, from: number, to: number): Promise<void> => {
    const { repositoryCount } = await search(queryFor(language, since, from, to), null, 1);
    if (repositoryCount <= SPLIT || (from === to && repositoryCount <= CAP)) { plan.push({ language, from, to, reported: repositoryCount, found: 0 }); return; }
    if (from === to) throw over(language, String(from));
    // Stars fall off fast: a middle by ratio halves the count better than one by difference.
    const mid = Math.min(to - 1, Math.max(from, Math.floor(Math.sqrt(from * to))));
    await split(language, from, mid);
    await split(language, mid + 1, to);
  };
  for (const language of Object.keys(LANGUAGES) as Language[]) await split(language, POPULATION.minStars, TOP);

  const rows = new Map<number, Candidate>();
  const read = async (s: Slice): Promise<void> => {
    const q = queryFor(s.language, since, s.from, s.to), seen = new Set<number>();
    for (let t = 1; t <= TRIES; t++) {
      for (let after: string | null = null; ;) {
        const page = await search(q, after, 100);
        s.reported = page.repositoryCount;
        if (s.reported > CAP) throw over(s.language, `${s.from}..${s.to}`);
        for (const x of page.nodes) {
          seen.add(x.databaseId);
          const c = candidateOf(x, s.language, since);
          if (c && !isRow(c)) throw new Error(`GitHub returned a repository the list cannot hold: ${JSON.stringify(c)}`);
          if (c) rows.set(c.id, c);
        }
        if (!page.pageInfo.hasNextPage) break;
        after = page.pageInfo.endCursor;
      }
      if (seen.size >= s.reported) break;
    }
    s.found = seen.size;
  };
  const queue = [...plan];
  let failed = false; // one reader's error stops the others at their next range
  await Promise.all(Array.from({ length: READERS }, async () => {
    for (let s = queue.shift(); s && !failed; s = queue.shift()) await read(s).catch((e) => { failed = true; throw e; });
  }));
  return { rows: [...rows.values()], slices: plan };
}

const COLUMNS = ['language', 'id', 'owner_id', 'name', 'commit', 'license', 'stars', 'kb'];
const byLanguage = (a: Candidate, b: Candidate) => (a.language === b.language ? 0 : a.language < b.language ? -1 : 1);

export function formatList(date: string, rows: Candidate[], slices: Slice[]): string {
  const head = [
    `Candidate repositories, listed ${date} by tools/corpus-draw.ts (#108). Do not edit: the draw is bound to these bytes.`,
    ...(Object.keys(LANGUAGES) as Language[]).map((l) => `${queryFor(l, sixMonthsBefore(date), POPULATION.minStars, TOP)}`),
    'Read in star ranges; reported = GitHub\'s count, found = distinct repositories its pages held.',
    ...slices.map((s) => `${s.language} ${s.from}..${s.to} reported ${s.reported} found ${s.found}`),
  ];
  const body = [...rows].sort((a, b) => byLanguage(a, b) || a.id - b.id)
    .map((r) => [r.language, r.id, r.ownerId, r.name, r.commit, r.license, r.stars, r.kb].join('\t'));
  return `${[...head.map((h) => `# ${h}`), COLUMNS.join('\t'), ...body].join('\n')}\n`;
}
export function parseList(text: string): Candidate[] {
  const rows: Candidate[] = [], ids = new Set<number>(), names = new Set<string>();
  let columns = false;
  for (const [i, line] of text.split('\n').entries()) {
    if (!line || line.startsWith('#')) continue;
    if (!columns) {
      if (line !== COLUMNS.join('\t')) throw new Error(`${LIST} line ${i + 1}: expected the column names`);
      columns = true;
      continue;
    }
    const f = line.split('\t');
    const [language, id, ownerId, name, commit, license, stars, kb] = f;
    const num = (s: string) => (/^[1-9]\d*$/.test(s ?? '') ? Number(s) : NaN);
    const r = { language, id: num(id), ownerId: num(ownerId), name, commit, license, stars: num(stars), kb: num(kb) } as Candidate;
    if (f.length !== COLUMNS.length || !isRow(r)) throw new Error(`${LIST} line ${i + 1}: not a candidate row: ${line}`);
    if (ids.has(r.id)) throw new Error(`${LIST} line ${i + 1}: id ${r.id} is listed twice`);
    if (names.has(name.toLowerCase())) throw new Error(`${LIST} line ${i + 1}: ${name} is listed twice`);
    ids.add(r.id); names.add(name.toLowerCase()); rows.push(r);
  }
  if (!rows.length) throw new Error(`${LIST} holds no candidates`);
  return rows;
}

// --- the draw ---

export const sideOf = (ownerId: number, value: string): Side => (parseInt(sha256(`graph-assay/side@1\n${value}\n${ownerId}`)[0], 16) < 8 ? 'heldout' : 'discovery');

/** One side in drawn order, ranked within each language. */
export function order(rows: Candidate[], side: Side, sides: string, heldout: string | null): Ranked[] {
  const value = side === 'discovery' ? sides : heldout;
  if (!value) throw new Error('the held-out order is not drawn yet: it needs the second random value (heldout in draw.json)');
  const rank: Record<string, number> = {};
  return rows.filter((r) => sideOf(r.ownerId, sides) === side)
    .map((r) => ({ r, key: sha256(`graph-assay/order@1\n${value}\n${r.id}`) }))
    .sort((a, b) => byLanguage(a.r, b.r) || (a.key < b.key ? -1 : 1))
    .map(({ r }) => ({ ...r, side, rank: (rank[r.language] = (rank[r.language] ?? 0) + 1) }));
}

/** When a round is published, in ms. */
export const roundTime = (round: number) => (CHAIN.genesis + (round - 1) * CHAIN.period) * 1000;
/** The first round at least 24 hours after `merged` (ms). */
export const firstRound = (merged: number) => Math.ceil((merged + WAIT_MS - CHAIN.genesis * 1000) / (CHAIN.period * 1000)) + 1;

export function checkBeacon(b: Beacon, round: number): Beacon {
  if (b?.round !== round) throw new Error(`the beacon value is for round ${b?.round}, not round ${round}`);
  if (!/^[0-9a-f]{96}$/.test(b.signature ?? '') || sha256(Buffer.from(b.signature, 'hex')) !== b.randomness) throw new Error(`round ${round}: the value is not the hash of its signature`);
  return { round, randomness: b.randomness, signature: b.signature };
}
function checkValue(v: Value, what: string): void {
  const merged = Date.parse(v?.merged);
  if (!Number.isFinite(merged) || !/^[0-9a-f]{40}$/.test(v.commit ?? '')) throw new Error(`${DRAW} ${what}: merged or commit is missing or malformed`);
  checkBeacon(v, firstRound(merged));
}

/** The committed list and draw under `root`, refused unless they fit each other, the merge times and the beacon. */
export function loadDraw(root: string): { rows: Candidate[]; draw: Draw } {
  const list = path.join(root, LIST), file = path.join(root, DRAW);
  if (!fs.existsSync(list)) throw new Error(`no candidate list yet (${LIST})`);
  const text = fs.readFileSync(list, 'utf8');
  const rows = parseList(text);
  if (!fs.existsSync(file)) throw new Error(`the sides are not drawn yet (${DRAW}): run \`sides\` a day after the list is merged`);
  const draw = JSON.parse(fs.readFileSync(file, 'utf8')) as Draw;
  if (draw.schema !== SCHEMA) throw new Error(`${DRAW}: schema is not ${SCHEMA}`);
  if (draw.chain !== CHAIN.hash) throw new Error(`${DRAW}: another beacon chain`);
  if (draw.list !== sha256(text)) throw new Error(`${DRAW} was drawn for another list: ${LIST} has changed since`);
  checkValue(draw.sides, 'sides');
  if (draw.heldout) {
    checkValue(draw.heldout, 'heldout');
    if (draw.heldout.round <= draw.sides.round) throw new Error(`${DRAW}: the held-out value must come from a later round than the sides'`);
  }
  return { rows, draw };
}

// --- commands ---

const QUERY = `query($q:String!,$first:Int!,$after:String){search(type:REPOSITORY,query:$q,first:$first,after:$after){repositoryCount pageInfo{hasNextPage endCursor}
nodes{...on Repository{databaseId nameWithOwner stargazerCount diskUsage pushedAt isFork isArchived isPrivate licenseInfo{spdxId} primaryLanguage{name}
owner{...on User{databaseId} ...on Organization{databaseId}} defaultBranchRef{target{oid}}}}}}`;
const run = promisify(execFile);
async function searchGitHub(q: string, after: string | null, first: number): Promise<Page> {
  const args = ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `q=${q}`, '-F', `first=${first}`, ...(after ? ['-f', `after=${after}`] : [])];
  for (let t = 1; ; t++) {
    try { return JSON.parse((await run('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout).data.search; } catch (e) {
      if (t === 4) throw e;
      await new Promise((r) => setTimeout(r, t * 5000)); // GitHub answers a busy search with a 502 or a secondary limit
    }
  }
}
function writeNew(root: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text, { flag: 'wx' });
}

async function list(root: string): Promise<void> {
  if (fs.existsSync(path.join(root, LIST))) throw new Error(`${LIST} exists: a new list is a new draw`);
  const date = new Date().toISOString().slice(0, 10);
  const { rows, slices } = await buildList(date, searchGitHub);
  const text = formatList(date, rows, slices);
  parseList(text);
  writeNew(root, LIST, text);
  const short = slices.reduce((a, s) => a + Math.max(0, s.reported - s.found), 0);
  console.log(`${LIST}: ${(Object.keys(LANGUAGES) as Language[]).map((l) => `${rows.filter((r) => r.language === l).length} ${l}`).join(', ')}; ${short} reported by GitHub but never returned`);
}

async function sides(root: string): Promise<void> {
  if (fs.existsSync(path.join(root, DRAW))) throw new Error(`${DRAW} exists: the sides are drawn once`);
  const git = (...a: string[]) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  // The commit is looked up, not given: a choice of commit would be a choice of random value.
  const commit = git('log', '-1', '--first-parent', '--format=%H', 'origin/main', '--', LIST).trim();
  if (!commit) throw new Error(`${LIST} is not on origin/main yet (git fetch first)`);
  const text = fs.readFileSync(path.join(root, LIST), 'utf8');
  if (git('show', `${commit}:${LIST}`) !== text) throw new Error(`${LIST} differs from the one on origin/main`);
  parseList(text);
  const merged = new Date(git('show', '-s', '--format=%cI', commit).trim()).toISOString();
  const round = firstRound(Date.parse(merged));
  if (Date.now() < roundTime(round)) throw new Error(`too early: round ${round} is published at ${new Date(roundTime(round)).toISOString()}`);
  const values = await Promise.all(RELAYS.map(async (r) => {
    const res = await fetch(`${r}/${CHAIN.hash}/public/${round}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`${r}: HTTP ${res.status} for round ${round}`);
    return checkBeacon(await res.json() as Beacon, round);
  }));
  if (values.some((v) => v.signature !== values[0].signature)) throw new Error(`round ${round}: the relays disagree`);
  const draw: Draw = { schema: SCHEMA, chain: CHAIN.hash, list: sha256(text), sides: { commit, merged, ...values[0] }, heldout: null };
  writeNew(root, DRAW, `${JSON.stringify(draw, null, 1)}\n`);
  console.log(`${DRAW}: round ${round}, for ${LIST} as merged in ${commit.slice(0, 12)} at ${merged}`);
}

function printOrder(root: string, only: Side | undefined): void {
  const { rows, draw } = loadDraw(root);
  const out = ['side\tlanguage\trank\tname\tid\tcommit'];
  for (const side of (only ? [only] : ['discovery', 'heldout']) as Side[]) {
    if (side === 'heldout' && !draw.heldout && !only) {
      console.error(`held-out side: ${rows.filter((r) => sideOf(r.ownerId, draw.sides.randomness) === side).length} candidates, order not drawn yet`);
      continue;
    }
    for (const r of order(rows, side, draw.sides.randomness, draw.heldout?.randomness ?? null)) out.push([r.side, r.language, r.rank, r.name, r.id, r.commit].join('\t'));
  }
  // `| head` closes the pipe early; that is no error.
  process.stdout.on('error', (e: NodeJS.ErrnoException) => { if (e.code !== 'EPIPE') throw e; });
  process.stdout.write(`${out.join('\n')}\n`);
}

if (isMain(import.meta.url)) {
  const usage = 'usage: corpus-draw.ts list | sides | order [discovery|heldout]   [--root <checkout>]';
  let cmd: string, side: string | undefined, rest: string[], root: string;
  try {
    const a = parseArgs({ allowPositionals: true, options: { root: { type: 'string', default: path.dirname(path.dirname(fileURLToPath(import.meta.url))) } } });
    [cmd, side, ...rest] = a.positionals;
    root = path.resolve(a.values.root);
    if (!['list', 'sides', 'order'].includes(cmd) || rest.length || (side !== undefined && (cmd !== 'order' || !['discovery', 'heldout'].includes(side)))) throw new Error('unknown command or argument');
  } catch (e) {
    console.error(`${(e as Error).message}\n${usage}`);
    process.exit(2);
  }
  try {
    if (cmd === 'list') await list(root);
    else if (cmd === 'sides') await sides(root);
    else printOrder(root, side as Side | undefined);
  } catch (e) {
    console.error(`corpus-draw: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
