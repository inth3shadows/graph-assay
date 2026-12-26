#!/usr/bin/env node
// Which repositories a corpus is drawn from, and in what order (#108, #137). Three steps, none with a choice in it:
//
//   node tools/corpus-draw.ts list                       GitHub search -> corpus/draw/candidates.tsv (needs `gh`)
//   node tools/corpus-draw.ts sides                      after the list is on main: the random value that splits it
//   node tools/corpus-draw.ts order [discovery|heldout]  each side in drawn order, from the committed files alone
//
// list   every public Python and Go repository in the population (POPULATION, below) on the day it runs.
// sides  the commit that put the list on origin/main fixes a round of the drand beacon: the first at least 24 hours after
//        it. Nobody can know that value when the list is merged. An owner's side is a hash of the value and the owner's
//        GitHub id, so all of an owner's repositories share it. The list may change on main once and the sides are drawn
//        once: after that, any change to either would be a second draw, and is refused.
// order  by a hash of a random value and the repository's GitHub id. The discovery side uses the sides' value. The
//        held-out side waits for a second, later value: until then nobody knows its order, and `heldout` in draw.json is null.
//        In a full clone the sides' commit and time are looked up again and must match; elsewhere it says they were not.
//
// Hashes: sha256 of "graph-assay/side@1\n<value>\n<owner id>" (first hex digit below 8: held-out) and of
// "graph-assay/order@1\n<value>\n<repository id>" (ascending). The label keeps the two apart.
// The beacon is drand's quicknet chain. Its value is the sha256 of the round's signature, which is checked here. Every relay
// is asked: at least two must give that value, and none a different valid one. A relay that is down or answers with nothing
// is named and left out. A value is taken only if its signature is valid under the chain's public key. Node has no BLS12-381,
// so that check needs a development dependency (@noble/curves). Reading a committed draw does not make it, since the
// reproduction image has no npm packages: tools/corpus-draw-test.ts makes it for every value in draw.json.
// Exit 0 when done, 1 when something is missing, refused or too early, 2 on a usage error.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { isMain } from '../lib/main.ts';

export const LIST = 'corpus/draw/candidates.tsv';
export const DRAW = 'corpus/draw/draw.json';
const SCHEMA = 'graph-assay/corpus-draw@1';
/** drand quicknet: https://api.drand.sh/<hash>/info. `genesis` in seconds; round 1 is at genesis. The hash is made from the
 * other fields, so it vouches for the public key (tools/corpus-draw-test.ts). */
export const CHAIN = {
  hash: '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971', genesis: 1692803367, period: 3, name: 'quicknet',
  publicKey: '83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a',
  groupHash: 'f477d5c89f21a17c863a7f937c6a6d15859414d2be09cd448d4279af331c5d3e',
};
const RELAYS = ['https://api.drand.sh', 'https://api2.drand.sh', 'https://api3.drand.sh', 'https://drand.cloudflare.com'];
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
export interface Reject { language: Language; what: string }
/** `after`: GitHub's count of the whole query once the ranges were read. A repository that changed range meanwhile can be missed. */
export interface Listing { rows: Candidate[]; slices: Slice[]; rejects: Reject[]; after: Partial<Record<Language, number>> }
export interface Beacon { round: number; randomness: string; signature: string }
/** A beacon value and the commit on main whose time chose its round. */
export interface Value extends Beacon { commit: string; merged: string }
export interface Draw { schema: string; chain: string; list: string; sides: Value; heldout: null }

export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

// --- the list ---

/** A repository as GitHub's GraphQL search returns it. */
export interface Node {
  databaseId: number; nameWithOwner: string; stargazerCount: number; diskUsage: number; pushedAt: string | null; isFork: boolean; isArchived: boolean; isPrivate: boolean;
  licenseInfo: { spdxId: string } | null; primaryLanguage: { name: string } | null; owner: { databaseId?: number } | null; defaultBranchRef: { target: { oid: string } } | null;
}
export interface Page { repositoryCount: number; nodes: (Node | null)[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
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
/** The row for a search result, or why the repository itself does not meet the query: the search index can lag. */
export function candidateOf(x: Node, language: Language, since: string): Candidate | string {
  const p = POPULATION, license = x.licenseInfo?.spdxId ?? 'none', commit = x.defaultBranchRef?.target?.oid, ownerId = x.owner?.databaseId;
  const spoken = x.primaryLanguage?.name ?? 'none', pushed = x.pushedAt?.slice(0, 10) ?? 'never';
  if (x.isPrivate) return 'private';
  if (x.isFork) return 'a fork';
  if (x.isArchived) return 'archived';
  if (spoken !== LANGUAGES[language]) return `language ${spoken}`;
  if (!p.licenses.includes(license)) return `license ${license}`;
  if (x.stargazerCount < p.minStars) return `${x.stargazerCount} stars`;
  if (x.diskUsage < p.minKb || x.diskUsage > p.maxKb) return `${x.diskUsage} KB`;
  if (pushed === 'never' || pushed < since) return `pushed ${pushed}`;
  if (!commit) return 'no commit';
  if (!ownerId) return 'no owner';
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
 * while counts move, so a short range is read again. What is still missing, and every result rejected, is recorded. */
export async function buildList(date: string, search: Search): Promise<Listing> {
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

  const rows = new Map<number, Candidate>(), rejects = new Map<number, Reject>();
  const read = async (s: Slice): Promise<void> => {
    const q = queryFor(s.language, since, s.from, s.to), seen = new Set<number>();
    for (let t = 1; t <= TRIES; t++) {
      for (let after: string | null = null; ;) {
        const page = await search(q, after, 100);
        s.reported = page.repositoryCount;
        if (s.reported > CAP) throw over(s.language, `${s.from}..${s.to}`);
        for (const x of page.nodes) {
          if (!x) continue; // GitHub could not read it: it shows as reported and not found
          seen.add(x.databaseId);
          const c = candidateOf(x, s.language, since);
          if (typeof c === 'string') rejects.set(x.databaseId, { language: s.language, what: x.isPrivate ? '(private)' : `${x.databaseId} ${x.nameWithOwner}: ${c}` });
          else if (!isRow(c)) throw new Error(`GitHub returned a repository the list cannot hold: ${JSON.stringify(c)}`);
          else rows.set(c.id, c);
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
  const after: Listing['after'] = {};
  for (const language of Object.keys(LANGUAGES) as Language[]) after[language] = (await search(queryFor(language, since, POPULATION.minStars, TOP), null, 1)).repositoryCount;
  // Read twice while it changed, a repository can be both: the row stands.
  return { rows: [...rows.values()], slices: plan, rejects: [...rejects].filter(([id]) => !rows.has(id)).map(([, r]) => r), after };
}

const COLUMNS = ['language', 'id', 'owner_id', 'name', 'commit', 'license', 'stars', 'kb'];
const byLanguage = (a: Candidate, b: Candidate) => (a.language === b.language ? 0 : a.language < b.language ? -1 : 1);

export function formatList(date: string, rows: Candidate[], { slices, rejects, after }: Omit<Listing, 'rows'> = { slices: [], rejects: [], after: {} }): string {
  const head = [
    `Candidate repositories, listed ${date} by tools/corpus-draw.ts (#108). Do not edit: the draw is bound to these bytes.`,
    ...(Object.keys(LANGUAGES) as Language[]).map((l) => `${queryFor(l, sixMonthsBefore(date), POPULATION.minStars, TOP)}`),
    'Read in star ranges; reported = GitHub\'s count, found = distinct repositories its pages held.',
    ...slices.map((s) => `${s.language} ${s.from}..${s.to} reported ${s.reported} found ${s.found}`),
    ...Object.entries(after).map(([l, n]) => `${l}: GitHub counts ${n} after the read`),
    ...rejects.map((r) => `rejected ${r.language} ${r.what}`),
  ];
  const body = [...rows].sort((a, b) => byLanguage(a, b) || a.id - b.id)
    .map((r) => [r.language, r.id, r.ownerId, r.name, r.commit, r.license, r.stars, r.kb].join('\t'));
  return `${[...head.map((h) => `# ${h}`), COLUMNS.join('\t'), ...body, `# end: ${rows.length} rows`].join('\n')}\n`;
}
const listedOn = (text: string) => /^# Candidate repositories, listed (\d{4}-\d\d-\d\d) by /.exec(text)?.[1] ?? '';
export function parseList(text: string): Candidate[] {
  const rows: Candidate[] = [], ids = new Set<number>(), names = new Set<string>();
  const end = /\n# end: (\d+) rows\n$/.exec(text);
  if (!end) throw new Error(`${LIST} does not end with its row count: it was cut or edited`);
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
  if (rows.length !== Number(end[1])) throw new Error(`${LIST} holds ${rows.length} rows, not the ${end[1]} it ends with`);
  if (!rows.length) throw new Error(`${LIST} holds no candidates`);
  return rows;
}

// --- the draw ---

export const sideOf = (ownerId: number, value: string): Side => (parseInt(sha256(`graph-assay/side@1\n${value}\n${ownerId}`)[0], 16) < 8 ? 'heldout' : 'discovery');

/** One side in drawn order, ranked within each language. */
export function order(rows: Candidate[], side: Side, sides: string, heldout: string | null): Ranked[] {
  const value = side === 'discovery' ? sides : heldout;
  if (!value) throw new Error('the held-out order is not drawn yet: it needs the second random value');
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
  if (typeof b.signature !== 'string' || !/^[0-9a-f]{96}$/.test(b.signature) || sha256(Buffer.from(b.signature, 'hex')) !== b.randomness) throw new Error(`round ${round}: the value is not the hash of its signature`);
  return { round, randomness: b.randomness, signature: b.signature };
}
/** Loaded on first use: a development dependency, which the reproduction image does not have. */
function curve(): typeof import('@noble/curves/bls12-381.js').bls12_381 {
  try { return (createRequire(import.meta.url)('@noble/curves/bls12-381.js') as typeof import('@noble/curves/bls12-381.js')).bls12_381; } catch (e) {
    throw new Error(`cannot check drand's signature without @noble/curves: run \`npm ci --ignore-scripts\` (${(e as Error).message.split('\n')[0]})`);
  }
}
/** Whether the chain signed this round: drand's scheme bls-unchained-g1-rfc9380, whose message is the sha256 of the round as
 * eight bytes, big-endian. */
export function signedByChain({ round, signature }: Beacon, publicKey: string = CHAIN.publicKey): boolean {
  const { shortSignatures } = curve();
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(round));
  const point = shortSignatures.hash(createHash('sha256').update(message).digest(), 'BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_');
  return shortSignatures.verify(Buffer.from(signature, 'hex'), point, Buffer.from(publicKey, 'hex'));
}
function checkValue(v: Value): void {
  const merged = Date.parse(v?.merged);
  if (!Number.isFinite(merged) || !/^[0-9a-f]{40}$/.test(v.commit ?? '')) throw new Error(`${DRAW}: merged or commit is missing or malformed`);
  checkBeacon(v, firstRound(merged));
}

/** A relay's own words can end up in an error: short, and nothing a terminal would act on. */
const plain = (s: string) => s.slice(0, 200).replace(/[^\x20-\x7e]/g, '?');
export interface Relay { name: string; get: () => Promise<Beacon> }
/** The value for a round once at least two relays gave it, and who gave it. A relay without a valid answer only counts as
 * missing; two valid answers that differ are refused, however many agree. What they agree on must be signed by the chain. */
export async function agreedBeacon(round: number, relays: Relay[]): Promise<{ value: Beacon; from: string[]; failed: string[] }> {
  curve(); // without it no answer could be used, so nobody is asked
  const asked = await Promise.all(relays.map(async ({ name, get }) => {
    try { return { name, value: checkBeacon(await get(), round) }; } catch (e) { return { name, error: plain((e as Error).message) }; }
  }));
  const given = asked.flatMap((a) => (a.value ? [{ name: a.name, value: a.value }] : []));
  const failed = asked.flatMap((a) => (a.value ? [] : [`${a.name}: ${a.error}`]));
  const missing = failed.map((f) => `\n  ${f}`).join('');
  if (given.some((g) => g.value.signature !== given[0].value.signature)) throw new Error(`round ${round}: the relays disagree (${given.map((g) => `${g.name} ${g.value.signature.slice(0, 12)}`).join(', ')})${missing}`);
  if (given.length < 2) throw new Error(`round ${round}: two relays must agree on a value, and ${given.length} of ${relays.length} gave one. Try again later: the value stays the same.${missing}`);
  if (!signedByChain(given[0].value)) throw new Error(`round ${round}: the value from ${given.map((g) => g.name).join(', ')} is not signed by drand${missing}`);
  return { value: given[0].value, from: given.map((g) => g.name), failed };
}
/** The relays, asked for one round of the chain. */
export const relaysFor = (round: number, ask: typeof fetch = fetch): Relay[] => RELAYS.map((name) => ({
  name,
  get: async () => {
    const res = await ask(`${name}/${CHAIN.hash}/public/${round}`, { signal: AbortSignal.timeout(30_000), redirect: 'error' }); // a redirect could make one source count twice
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.text();
    if (!body) throw new Error('an empty answer');
    return JSON.parse(body) as Beacon;
  },
}));

/** The environment without what ties git to one repository. A hook sets GIT_DIR, and it beats `-C` (oracle/run.sh does the
 * same). Settings given through the environment (GIT_CONFIG_COUNT and the like) are the caller's own, and stay. */
export function gitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const local = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n').filter((v) => v && !v.startsWith('GIT_CONFIG'));
  return Object.fromEntries(Object.entries(env).filter(([k]) => !local.includes(k)));
}
const git = (root: string, ...a: string[]) => execFileSync('git', ['--no-replace-objects', '-C', root, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv() });
const isShallow = (root: string) => git(root, 'rev-parse', '--is-shallow-repository').trim() !== 'false';
const MAIN = 'refs/remotes/origin/main';
/** Takes origin/main as it is now, so nothing is judged by an old copy of it. */
export const fetchMain = (root: string) => git(root, 'fetch', '--quiet', 'origin', `+refs/heads/main:${MAIN}`);
/** origin/main's own commits that touch a file, newest first: a merge counts, the branch it merged does not. Plumbing, since
 * `git log` also prints or follows what the user's log.* settings say. */
export const touches = (root: string, file: string) => git(root, 'rev-list', '--first-parent', '--timestamp', MAIN, '--', file).split('\n').filter(Boolean)
  .map((l) => l.split(' ')).map(([time, commit]) => ({ commit, merged: new Date(Number(time) * 1000).toISOString() }));

/** The one commit that put the list on origin/main, its time, and the list as it is there. A second one would choose another
 * random value, so it is refused, whatever it changed. */
function listCommit(root: string): { commit: string; merged: string; text: string } {
  if (isShallow(root)) throw new Error('this is a shallow clone: git cannot tell which commit put the list on main');
  const all = touches(root, LIST);
  if (!all.length) throw new Error(`${LIST} is not on origin/main yet`);
  if (all.length > 1) throw new Error(`${LIST} changed on origin/main ${all.length} times: a changed list is a second draw (corpus/ERRATA.md)`);
  return { ...all[0], text: git(root, 'cat-file', 'blob', `${all[0].commit}:./${LIST}`) };
}
function checkListed(text: string, merged: string): void {
  if (!(Date.parse(merged) >= Date.parse(listedOn(text)))) throw new Error(`${LIST} was merged at ${merged}, before it was listed (${listedOn(text) || 'no date'})`);
}
/** Whether the sides' commit and time are the ones git has. False when this checkout cannot tell. */
export function checkHistory(root: string, draw: Draw): boolean {
  try { if (isShallow(root)) return false; git(root, 'rev-parse', '--verify', '--quiet', MAIN); } catch { return false; }
  const { commit, merged, text } = listCommit(root);
  if (draw.sides.commit !== commit || Date.parse(draw.sides.merged) !== Date.parse(merged) || draw.list !== sha256(text)) {
    throw new Error(`${DRAW} does not match the history: ${LIST} was merged in ${commit} at ${merged}`);
  }
  return true;
}

/** The committed list and draw under `root`, refused unless they fit each other and the beacon. The merge time is the
 * record's own claim here: checkHistory holds it to git. */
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
  checkValue(draw.sides);
  checkListed(text, draw.sides.merged);
  // The PR that draws the held-out value also says which commit chooses its round. Until then no value can be checked.
  if (draw.heldout !== null) throw new Error(`${DRAW} holds a held-out value, which nothing can check yet`);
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
/** All of the file or none of it. */
export function writeNew(root: string, file: string, text: string): void {
  const to = path.join(root, file), part = `${to}.part`;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(part, text);
  fs.renameSync(part, to);
}

async function list(root: string): Promise<void> {
  if (fs.existsSync(path.join(root, LIST))) throw new Error(`${LIST} exists: a new list is a new draw`);
  const date = new Date().toISOString().slice(0, 10);
  const listing = await buildList(date, searchGitHub), { rows, slices, rejects } = listing;
  const text = formatList(date, rows, listing);
  parseList(text);
  writeNew(root, LIST, text);
  const short = slices.reduce((a, s) => a + Math.max(0, s.reported - s.found), 0);
  console.log(`${LIST}: ${(Object.keys(LANGUAGES) as Language[]).map((l) => `${rows.filter((r) => r.language === l).length} ${l}`).join(', ')}; ${rejects.length} rejected (named in the file); ${short} reported by GitHub but never returned`);
}

async function sides(root: string): Promise<void> {
  const once = `${DRAW} exists or was on main before: the sides are drawn once`;
  if (fs.existsSync(path.join(root, DRAW))) throw new Error(once);
  fetchMain(root);
  // The commit is looked up, not given: a choice of commit would be a choice of random value.
  const { commit, merged, text } = listCommit(root);
  if (touches(root, DRAW).length) throw new Error(once);
  if (fs.readFileSync(path.join(root, LIST), 'utf8') !== text) throw new Error(`${LIST} differs from the one on origin/main`);
  parseList(text);
  checkListed(text, merged);
  const round = firstRound(Date.parse(merged));
  if (Date.now() < roundTime(round)) throw new Error(`too early: round ${round} is published at ${new Date(roundTime(round)).toISOString()}`);
  const { value, from, failed } = await agreedBeacon(round, relaysFor(round));
  const draw: Draw = { schema: SCHEMA, chain: CHAIN.hash, list: sha256(text), sides: { commit, merged, ...value }, heldout: null };
  writeNew(root, DRAW, `${JSON.stringify(draw, null, 1)}\n`);
  console.log(`${DRAW}: round ${round}, for ${LIST} as merged in ${commit.slice(0, 12)} at ${merged}; the value is from ${from.join(', ')}`);
  for (const f of failed) console.error(`no value from ${f}`);
}

function printOrder(root: string, only: Side | undefined): void {
  const { rows, draw } = loadDraw(root);
  if (!checkHistory(root, draw)) console.error(`${DRAW} was not checked against the history: this is no full clone with origin/main`);
  const out = ['side\tlanguage\trank\tname\tid\tcommit'];
  for (const side of (only ? [only] : ['discovery', 'heldout']) as Side[]) {
    if (side === 'heldout' && !only) {
      console.error(`held-out side: ${rows.filter((r) => sideOf(r.ownerId, draw.sides.randomness) === side).length} candidates, order not drawn yet`);
      continue;
    }
    for (const r of order(rows, side, draw.sides.randomness, null)) out.push([r.side, r.language, r.rank, r.name, r.id, r.commit].join('\t'));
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
