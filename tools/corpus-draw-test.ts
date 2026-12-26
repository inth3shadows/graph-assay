#!/usr/bin/env node
// tools/corpus-draw.ts: the candidate list, the two sides and the drawn order (#108). No network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHAIN, LIST, DRAW, agreedBeacon, buildList, candidateOf, checkBeacon, checkHistory, firstRound, formatList, gitEnv, loadDraw, order, parseList, queryFor, relaysFor, roundTime,
  sha256, sideOf, signedByChain, sixMonthsBefore, type Beacon, type Candidate, type Page, type Node,
} from './corpus-draw.ts';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'corpus-draw.ts');
const root = path.dirname(path.dirname(script));
// In a git hook GIT_DIR names the hook's repository, whatever `-C` says: these tests commit and push, so nothing here may see it.
const clean = gitEnv();
for (const k of Object.keys(process.env)) if (!(k in clean)) delete process.env[k];
let n = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); n++; console.log(`ok    ${name}`); };

const sha = (i: number) => i.toString(16).padStart(40, '0');
const cand = (id: number, over: Partial<Candidate> = {}): Candidate =>
  ({ language: 'python', id, ownerId: id + 5000, name: `o${id}__r${id}`, commit: sha(id), license: 'MIT', stars: 300, kb: 500, ...over });
const node = (id: number, over: Partial<Node> = {}): Node => ({
  databaseId: id, nameWithOwner: `o${id}/r${id}`, stargazerCount: 300, diskUsage: 500, pushedAt: '2026-12-01T00:00:00Z',
  isFork: false, isArchived: false, isPrivate: false, licenseInfo: { spdxId: 'MIT' }, primaryLanguage: { name: 'Python' },
  owner: { databaseId: id + 5000 }, defaultBranchRef: { target: { oid: sha(id) } }, ...over,
});
/** A real round of the chain (api.drand.sh, round 1000), so the check is held to what the beacon serves. */
const R1000: Beacon = {
  round: 1000, randomness: 'fe290beca10872ef2fb164d2aa4442de4566183ec51c56ff3cd603d930e54fdd',
  signature: 'b44679b9a59af2ec876b1a6b1ad52ea9b1615fc3982b19576350f93447cb1125e342b73a8dd2bacbe47e4b6b63ed5e39',
};
/** The value the sides were drawn with, and a commit time that leads to its round. */
const DRAWN: Beacon = {
  round: 35085909, randomness: '58e7368c191191ab4d5f9bd835be88092940b8b8e220d2c5589f808c9d7eb8df',
  signature: 'aedbb26196dfa73249e8bb86a1fc9e25b7263b8768769d57ee8d453b2f896fa9e54518d090f425d47f7102a044647272',
};
const DRAWN_MERGED = '2026-12-22T21:24:50Z';
/** A value with the right hash that drand did not sign. */
const signed = (round: number, salt: string): Beacon => {
  const signature = sha256(salt).repeat(2).slice(0, 96);
  return { round, signature, randomness: sha256(Buffer.from(signature, 'hex')) };
};
const V1 = 'aa'.repeat(32), V2 = 'bb'.repeat(32);

await check('the query names the whole population, public repositories only', () => {
  assert.equal(queryFor('go', '2026-06-22', 200, 320),
    'is:public language:Go stars:200..320 size:100..15000 license:mit license:apache-2.0 license:bsd-2-clause license:bsd-3-clause license:isc pushed:>=2026-06-22 fork:false archived:false sort:stars-asc');
});
await check('six months before a date, clamped to the end of a shorter month', () => {
  assert.equal(sixMonthsBefore('2026-12-22'), '2026-06-22');
  assert.equal(sixMonthsBefore('2027-03-15'), '2026-09-15');
  assert.equal(sixMonthsBefore('2026-08-31'), '2026-02-28');
});
await check('a search result outside the population is rejected with the reason, whatever the search index said', () => {
  const of = (over: Partial<Node>) => candidateOf(node(1, over), 'python', '2026-06-22');
  assert.deepEqual(of({}), cand(1));
  const bad: [Partial<Node>, RegExp][] = [[{ stargazerCount: 199 }, /199 stars/], [{ diskUsage: 99 }, /99 KB/], [{ diskUsage: 15001 }, /15001 KB/], [{ isFork: true }, /fork/],
    [{ isArchived: true }, /archived/], [{ isPrivate: true }, /private/], [{ licenseInfo: { spdxId: 'GPL-3.0' } }, /license GPL-3.0/], [{ licenseInfo: null }, /license none/],
    [{ primaryLanguage: { name: 'Go' } }, /language Go/], [{ primaryLanguage: null }, /language none/], [{ pushedAt: '2026-06-21T23:59:59Z' }, /pushed 2026-06-21/],
    [{ pushedAt: null }, /pushed never/], [{ defaultBranchRef: null }, /no commit/], [{ owner: null }, /no owner/]];
  for (const [b, why] of bad) assert.match(String(of(b)), why, JSON.stringify(b));
});
await check('the list names every result it rejected, and GitHub\'s count at the end', async () => {
  const go = { primaryLanguage: { name: 'Go' } };
  const found = [node(1, go), node(2, { ...go, owner: null }), null, node(3, { ...go, diskUsage: 16000 })];
  const search = async (q: string): Promise<Page> => ({ repositoryCount: q.includes('language:Go') ? 4 : 0, nodes: q.includes('language:Go') ? found : [], pageInfo: { hasNextPage: false, endCursor: null } });
  const listing = await buildList('2026-12-22', search);
  assert.deepEqual(listing.rows.map((r) => r.id), [1]);
  const text = formatList('2026-12-22', listing.rows, listing);
  assert.match(text, /^# go 200\.\.10000000 reported 4 found 3$/m); // the null result has no id: it shows as missing
  assert.match(text, /^# rejected go 2 o2\/r2: no owner$/m);
  assert.match(text, /^# rejected go 3 o3\/r3: 16000 KB$/m);
  assert.match(text, /^# go: GitHub counts 4 after the read$/m);
  assert.doesNotMatch(text, /private/);
});
await check('a private repository is rejected without its name', async () => {
  const go = { primaryLanguage: { name: 'Go' } };
  const search = async (q: string): Promise<Page> => ({ repositoryCount: 2, nodes: q.includes('language:Go') ? [node(1, { ...go, isPrivate: true, nameWithOwner: 'me/secret' }), node(2, go)] : [], pageInfo: { hasNextPage: false, endCursor: null } });
  const listing = await buildList('2026-12-22', search);
  const text = formatList('2026-12-22', listing.rows, listing);
  assert.doesNotMatch(text, /secret/);
  assert.match(text, /^# rejected go \(private\)$/m);
});
await check('the builder splits a range over the result cap, reads every page, and keeps a repository seen twice once', async () => {
  // 1,500 Python repositories over stars 200..349, ten a star; the search refuses to page past 1,000.
  const all = Array.from({ length: 1500 }, (_, i) => node(i + 1, { stargazerCount: 200 + Math.floor(i / 10) }));
  const asked: string[] = [];
  const search = async (q: string, after: string | null, first: number): Promise<Page> => {
    asked.push(q);
    const [, lo, hi] = /stars:(\d+)\.\.(\d+)/.exec(q)!.map(Number);
    const hit = q.includes('language:Python') ? all.filter((x) => x.stargazerCount >= lo && x.stargazerCount <= hi) : [];
    const from = Number(after ?? 0);
    const nodes = hit.slice(from, Math.min(from + first, 1000));
    if (from === 0 && nodes.length) nodes.push(nodes[0]); // the same repository on two pages
    return { repositoryCount: hit.length, nodes, pageInfo: { hasNextPage: from + first < Math.min(hit.length, 1000), endCursor: String(from + first) } };
  };
  const { rows, slices } = await buildList('2026-12-22', search);
  assert.equal(rows.length, 1500);
  assert.equal(new Set(rows.map((r) => r.id)).size, 1500);
  assert.equal(slices.filter((s) => s.language === 'python').reduce((a, s) => a + s.found, 0), 1500);
  assert.ok(asked.every((q) => q.includes('pushed:>=2026-06-22')));
});
await check('the builder asks again when pages came up short, and records what is still missing', async () => {
  let calls = 0;
  const search = async (q: string, _: string | null, first: number): Promise<Page> => {
    if (!q.includes('language:Go')) return { repositoryCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    if (first > 1) calls++;
    const go = (i: number) => node(i, { primaryLanguage: { name: 'Go' } });
    return { repositoryCount: 3, nodes: calls === 1 ? [go(1)] : [go(1), go(2)], pageInfo: { hasNextPage: false, endCursor: null } };
  };
  const { rows, slices } = await buildList('2026-12-22', search);
  assert.deepEqual(rows.map((r) => r.id), [1, 2]);
  const go = slices.filter((s) => s.language === 'go');
  assert.deepEqual([go[0].reported, go[0].found], [3, 2]);
  assert.ok(calls > 1);
});
await check('a single star count over the cap is an error, not a cut list', async () => {
  const search = async (): Promise<Page> => ({ repositoryCount: 5000, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } });
  await assert.rejects(buildList('2026-12-22', search), /more than 1000/);
  // A range that grew past the cap after it was counted.
  const grew = async (q: string, _: string | null, first: number): Promise<Page> => ({ ...await search(), repositoryCount: first > 1 ? 1001 : 5 });
  await assert.rejects(buildList('2026-12-22', grew), /more than 1000/);
});
await check('a repository with SHA-256 commit ids is a candidate; a row the file cannot hold stops the listing at once', async () => {
  const long = 'ab'.repeat(32); // oswarld/muse-korea has one (2026-12-22)
  assert.equal(parseList(formatList('2026-12-22', [cand(1, { commit: long })]))[0].commit, long);
  let pages = 0;
  const search = async (q: string, _: string | null, first: number): Promise<Page> => {
    if (first > 1) pages++;
    return { repositoryCount: 1, nodes: [node(1, { nameWithOwner: 'o/a b', primaryLanguage: { name: q.includes('language:Go') ? 'Go' : 'Python' } })], pageInfo: { hasNextPage: pages < 50, endCursor: 'x' } };
  };
  await assert.rejects(buildList('2026-12-22', search), /o__a b/);
  assert.ok(pages <= 4, String(pages));
});
await check('the list file reads back as written, in one order whatever order it was found in', () => {
  const rows = [cand(3), cand(1, { language: 'go' }), cand(2, { name: 'a-b___x.y' })];
  const text = formatList('2026-12-22', rows);
  assert.equal(formatList('2026-12-22', [...rows].reverse()), text);
  assert.deepEqual(parseList(text), [rows[1], rows[2], rows[0]]);
});
await check('a list cut anywhere is refused', () => {
  const text = formatList('2026-12-22', [cand(1), cand(2), cand(3)]);
  assert.equal(parseList(text).length, 3);
  for (let i = 0; i < text.length; i++) assert.throws(() => parseList(text.slice(0, i)), Error, String(i));
  assert.throws(() => parseList(text.replace(/^python\t2\t.*\n/m, '')), /2 rows, not the 3/);
});
await check('a list with a bad, repeated or out-of-population row is refused', () => {
  const t = (r: Candidate[]) => () => parseList(formatList('2026-12-22', r));
  assert.throws(t([cand(1), cand(1, { name: 'x__y' })]), /id 1 .*twice/);
  assert.throws(t([cand(1), cand(2, { name: 'O1__R1' })]), /O1__R1 .*twice/);
  for (const bad of [{ stars: 199 }, { kb: 15001 }, { license: 'GPL-3.0' }, { commit: 'main' }, { commit: 'ab'.repeat(24) }, { name: 'a/b' }, { name: 'a__b c' }, { ownerId: 0 }, { language: 'rust' as any }])
    assert.throws(t([cand(1, bad)]), /line/, JSON.stringify(bad));
  assert.throws(() => parseList(''), /end/);
  assert.throws(() => parseList(formatList('2026-12-22', [])), /no candidates/);
  assert.throws(() => parseList(formatList('2026-12-22', [cand(1)]).replace('\t500\n', '\n')), /line/);
});

await check('sides and order are the documented hashes (values from sha256sum)', () => {
  // printf 'graph-assay/side@1\n<aa x32>\n<owner id>' | sha256sum, and the same with order@1 and a repository id.
  const sum = (s: string) => spawnSync('sha256sum', { input: s, encoding: 'utf8' }).stdout.slice(0, 64);
  for (const id of [1, 2, 3, 77, 123456789]) {
    const h = sum(`graph-assay/side@1\n${V1}\n${id}`);
    assert.equal(h.length, 64);
    assert.equal(sideOf(id, V1), parseInt(h[0], 16) < 8 ? 'heldout' : 'discovery');
  }
  const rows = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => cand(i));
  const want = rows.filter((r) => sideOf(r.ownerId, V1) === 'discovery').map((r) => r.id)
    .sort((a, b) => (sum(`graph-assay/order@1\n${V1}\n${a}`) < sum(`graph-assay/order@1\n${V1}\n${b}`) ? -1 : 1));
  assert.deepEqual(order(rows, 'discovery', V1, null).map((r) => r.id), want);
});
await check('an owner has one side for all their repositories and languages, and about half are on each', () => {
  const rows = Array.from({ length: 4000 }, (_, i) => cand(i + 1, { ownerId: 1 + Math.floor(i / 2), language: i % 2 ? 'go' : 'python' }));
  const held = order(rows, 'heldout', V1, V2), disc = order(rows, 'discovery', V1, V2);
  assert.equal(held.length + disc.length, 4000);
  const owners = new Set(held.map((r) => r.ownerId));
  assert.ok(disc.every((r) => !owners.has(r.ownerId)));
  assert.ok(Math.abs(held.length - 2000) < 200, String(held.length));
});
await check('the order is ranked within each language and does not depend on the rows before it', () => {
  const rows = Array.from({ length: 200 }, (_, i) => cand(i + 1, { language: i % 2 ? 'go' : 'python' }));
  const a = order(rows, 'discovery', V1, null);
  assert.deepEqual(order([...rows].reverse(), 'discovery', V1, null), a);
  for (const l of ['go', 'python']) assert.deepEqual(a.filter((r) => r.language === l).map((r) => r.rank), a.filter((r) => r.language === l).map((_, i) => i + 1));
  assert.deepEqual(a.map((r) => r.language), a.map((r) => r.language).sort());
  const fewer = order(rows.filter((r) => r.id !== a[0].id), 'discovery', V1, null);
  assert.deepEqual(fewer.map((r) => r.id), a.slice(1).map((r) => r.id));
});
await check('the held-out order needs the second value; a new second value moves nobody to the other side', () => {
  const rows = Array.from({ length: 60 }, (_, i) => cand(i + 1));
  assert.throws(() => order(rows, 'heldout', V1, null), /second random value/);
  const one = order(rows, 'heldout', V1, V1).map((r) => r.id), two = order(rows, 'heldout', V1, V2).map((r) => r.id);
  assert.notDeepEqual(one, two);
  assert.deepEqual([...one].sort(), [...two].sort());
  assert.deepEqual(order(rows, 'discovery', V1, V2), order(rows, 'discovery', V1, null));
});

await check('the round is the first one at least 24 hours after the merge', () => {
  const merged = Date.parse('2026-12-23T10:00:01Z');
  const r = firstRound(merged);
  assert.ok(roundTime(r) >= merged + 86_400_000);
  assert.ok(roundTime(r - 1) < merged + 86_400_000);
  assert.equal(roundTime(1), CHAIN.genesis * 1000);
  // Exactly on a round's time: that round, not the one after.
  assert.equal(firstRound(roundTime(5000) - 86_400_000), 5000);
});
const answers = (...v: (Beacon | Error)[]) => v.map((b, i) => ({ name: `relay${i}`, get: async () => { if (b instanceof Error) throw b; return b; } }));
await check('two relays that agree give the value, and one that is down is named', async () => {
  assert.deepEqual(await agreedBeacon(1000, answers(R1000, R1000)), { value: R1000, from: ['relay0', 'relay1'], failed: [] });
  assert.deepEqual(await agreedBeacon(1000, answers(new Error('timed out'), R1000, R1000)), { value: R1000, from: ['relay1', 'relay2'], failed: ['relay0: timed out'] });
});
await check('one valid answer is not enough, whatever is wrong with the others', async () => {
  await assert.rejects(agreedBeacon(1000, answers(R1000)), /two relays .* 1 of 1 gave one/);
  await assert.rejects(agreedBeacon(1000, answers(R1000, new Error('timed out'))), /1 of 2 gave one[^]*relay1: timed out/);
  await assert.rejects(agreedBeacon(1000, answers(R1000, { ...R1000, randomness: V1 })), /1 of 2 gave one[^]*relay1: .*signature/);
  await assert.rejects(agreedBeacon(1000, answers(R1000, signed(1001, 'next'))), /1 of 2 gave one[^]*relay1: .*round 1001/);
});
await check('a value that drand did not sign is refused, however many relays give it', async () => {
  const zeros = '00'.repeat(48), made = { round: 1000, signature: zeros, randomness: sha256(Buffer.from(zeros, 'hex')) };
  for (const b of [signed(1000, 'made up'), made, { ...DRAWN, round: 1000 }]) {
    assert.deepEqual(checkBeacon(b, 1000), b); // the hash alone does not tell
    await assert.rejects(agreedBeacon(1000, answers(b, b, b, b)), /round 1000: .*not signed by drand/);
  }
  const forged = signed(1000, 'made up');
  await assert.rejects(agreedBeacon(1000, answers(forged, new Error('timed out'), forged)), /from relay0, relay2 is not signed by drand\n  relay1: timed out/);
  assert.deepEqual((await agreedBeacon(DRAWN.round, answers(DRAWN, DRAWN))).value, DRAWN);
});
await check('a signature counts for its own round and the chain\'s own key only', () => {
  assert.equal(signedByChain(DRAWN), true);
  assert.equal(signedByChain(R1000), true);
  assert.equal(signedByChain({ ...DRAWN, round: DRAWN.round + 1 }), false);
  // A valid key that is not the chain's: the curve's own base point, so the refusal comes from the pairing, not from a malformed key.
  const { bls12_381 }: typeof import('@noble/curves/bls12-381.js') = createRequire(import.meta.url)('@noble/curves/bls12-381.js');
  assert.equal(signedByChain(DRAWN, bls12_381.G2.Point.BASE.toHex(true)), false);
});
await check('the public key is the chain\'s: the chain hash is made from it', () => {
  const period = Buffer.alloc(4), genesis = Buffer.alloc(8);
  period.writeUInt32BE(CHAIN.period);
  genesis.writeBigInt64BE(BigInt(CHAIN.genesis));
  assert.equal(sha256(Buffer.concat([period, genesis, Buffer.from(CHAIN.publicKey, 'hex'), Buffer.from(CHAIN.groupHash, 'hex'), Buffer.from(CHAIN.name)])), CHAIN.hash);
});
/** Refuses a draw.json in which any value is not drand's: `sides`, and `heldout` once it is drawn. */
const allSigned = (raw: Record<string, unknown>) => {
  assert.ok(raw.sides && 'heldout' in raw);
  for (const [name, v] of Object.entries(raw)) if (v !== null && typeof v === 'object') assert.ok(signedByChain(checkBeacon(v as Beacon, (v as Beacon).round)), `${DRAW}: ${name} was not signed by drand`);
};
await check('every value in the committed draw was signed by drand', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(root, DRAW), 'utf8'));
  allSigned(raw);
  allSigned({ ...raw, heldout: R1000 });
  assert.throws(() => allSigned({ ...raw, heldout: signed(35100000, 'forged') }), /heldout was not signed/);
  assert.throws(() => allSigned({ ...raw, sides: signed(DRAWN.round, 'forged') }), /sides was not signed/);
});
await check('two valid answers that differ are refused, also when most relays agree', async () => {
  await assert.rejects(agreedBeacon(1000, answers(R1000, signed(1000, 'other'))), /disagree/);
  await assert.rejects(agreedBeacon(1000, answers(R1000, R1000, R1000, signed(1000, 'other'))), /disagree/);
  await assert.rejects(agreedBeacon(1000, answers(R1000, new Error('timed out'), signed(1000, 'other'))), /disagree[^]*relay1: timed out/);
});
await check('what a relay sends beyond the value goes nowhere: not into the value, not raw into a message', async () => {
  const extra = { ...R1000, commit: sha(1), merged: 'never' } as Beacon;
  assert.deepEqual((await agreedBeacon(1000, answers(extra, extra))).value, R1000);
  const listed = { round: 1000, signature: [R1000.signature], randomness: sha256(Buffer.from([0])) } as unknown as Beacon; // an array reads as its text
  assert.deepEqual((await agreedBeacon(1000, answers(listed, R1000, R1000))).from, ['relay1', 'relay2']);
  const loud = `\u001b[2J\u009b\n${'x'.repeat(5000)}`;
  const { failed } = await agreedBeacon(1000, answers(R1000, R1000, new Error(loud), { ...R1000, round: loud as unknown as number }));
  assert.equal(failed.length, 2);
  for (const f of failed) assert.match(f, /^[\x20-\x7e]{10,220}$/);
});
await check('each relay is asked for the round of our chain, and an empty 200 is no answer', async () => {
  const asked: string[] = [];
  const ask = (async (url: string, init: { redirect: string; signal: unknown }) => {
    asked.push(url);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal, 'a relay that hangs is given up');
    return url.startsWith('https://api.') ? new Response('') : url.includes('cloudflare') ? new Response('busy', { status: 502 }) : Response.json(R1000);
  }) as unknown as typeof fetch;
  const got = await agreedBeacon(1000, relaysFor(1000, ask));
  assert.deepEqual(got.from, ['https://api2.drand.sh', 'https://api3.drand.sh']);
  assert.deepEqual(got.failed, ['https://api.drand.sh: an empty answer', 'https://drand.cloudflare.com: HTTP 502']);
  assert.equal(new Set(asked).size, 4);
  assert.ok(asked.every((u) => u.endsWith(`/${CHAIN.hash}/public/1000`)), asked.join(' '));
});
await check('a beacon value is taken only when it is the hash of its signature', () => {
  assert.equal(checkBeacon(R1000, 1000).randomness, R1000.randomness);
  assert.throws(() => checkBeacon({ ...R1000, randomness: V1 }, 1000), /signature/);
  assert.throws(() => checkBeacon(R1000, 1001), /round/);
  assert.throws(() => checkBeacon({ round: 1000 } as Beacon, 1000), /round|signature/);
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-draw-'));
try {
  const rows = Array.from({ length: 40 }, (_, i) => cand(i + 1, { language: i % 2 ? 'go' : 'python' }));
  const text = formatList('2026-12-22', rows);
  const merged = '2026-12-23T10:00:01Z';
  const value = (salt: string, at = merged) => ({ commit: sha(9), merged: at, ...signed(firstRound(Date.parse(at)), salt) });
  const draw = (over: object = {}) => ({ schema: 'graph-assay/corpus-draw@1', chain: CHAIN.hash, list: sha256(text), sides: value('one'), heldout: null, ...over });
  const at = (dir: string, d: object | null, list: string | null = text) => {
    const to = path.join(tmp, dir);
    fs.mkdirSync(path.join(to, path.dirname(LIST)), { recursive: true });
    if (list !== null) fs.writeFileSync(path.join(to, LIST), list);
    if (d) fs.writeFileSync(path.join(to, DRAW), JSON.stringify(d));
    return to;
  };
  const run = (dir: string, ...args: string[]) => spawnSync(process.execPath, [script, 'order', ...args, '--root', dir], { encoding: 'utf8' });

  await check('a draw record that does not fit its list, its merge time or its beacon is refused', () => {
    assert.equal(loadDraw(at('ok', draw())).rows.length, 40);
    assert.throws(() => loadDraw(at('list', draw({ list: V1 }))), /list/);
    assert.throws(() => loadDraw(at('chain', draw({ chain: V1 }))), /chain/);
    assert.throws(() => loadDraw(at('round', draw({ sides: { ...value('one'), round: 5 } }))), /round/);
    assert.throws(() => loadDraw(at('value', draw({ sides: { ...value('one'), randomness: V1 } }))), /signature/);
    assert.throws(() => loadDraw(at('time', draw({ sides: { ...value('one'), merged: 'soon' } }))), /merged/);
    assert.throws(() => loadDraw(at('schema', draw({ schema: 'x' }))), /schema/);
    // No held-out value is taken yet, not even a well-formed one: nothing here can say which commit it must come from.
    assert.throws(() => loadDraw(at('heldout', draw({ heldout: value('two', '2027-02-01T00:00:00Z') }))), /held-out value/);
    assert.throws(() => loadDraw(at('before', draw({ sides: value('one', '2026-12-21T23:59:59Z') }))), /before it was listed/);
  });
  await check('order prints the same bytes each time; the held-out side waits for its value', () => {
    const dir = at('cli', draw());
    const a = run(dir), b = run(dir);
    assert.equal(a.status, 0, a.stderr);
    assert.equal(a.stdout, b.stdout);
    assert.match(a.stdout, /^side\tlanguage\trank\tname\tid\tcommit\n/);
    assert.ok(!/^heldout\t/m.test(a.stdout));
    assert.match(a.stderr, /held-out side: \d+ candidates, order not drawn yet/);
    assert.equal(run(dir, 'heldout').status, 1);
    assert.match(run(dir, 'heldout').stderr, /second random value/);
  });
  await check('without the signature package a draw stops before any relay is asked; a committed draw is still read', () => {
    const bare = path.join(tmp, 'no-packages');
    for (const f of ['tools/corpus-draw.ts', 'tools/package.json', 'lib/main.ts']) {
      fs.mkdirSync(path.dirname(path.join(bare, f)), { recursive: true });
      fs.copyFileSync(path.join(root, f), path.join(bare, f));
    }
    const code = `import { agreedBeacon } from './tools/corpus-draw.ts'; const get = async () => { console.log('asked'); return {}; };
      await agreedBeacon(1000, [{ name: 'a', get }, { name: 'b', get }]).catch((e) => console.log(e.message));`;
    const env = { ...process.env, NODE_PATH: '' }; // the caller's own could hold the package
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', cwd: bare, env });
    assert.match(r.stdout, /^cannot check drand's signature.*npm ci --ignore-scripts/, r.stderr);
    assert.doesNotMatch(r.stdout, /asked/);
    const read = spawnSync(process.execPath, ['tools/corpus-draw.ts', 'order', '--root', at('bare-read', draw())], { encoding: 'utf8', cwd: bare, env });
    assert.equal(read.status, 0, read.stderr);
  });
  // A bare origin and a clone of it. Dates are set, so a round is known; a merge in the future stops `sides` before the beacon.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z' };
  const start = Math.floor(Date.now() / 1000) * 1000; // read once: a round lasts three seconds
  const hours = (h: number) => new Date(start + h * 3600_000).toISOString();
  const git = (dir: string, when: string, ...a: string[]) => {
    const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...env, GIT_COMMITTER_DATE: when } });
    assert.equal(r.status, 0, `${a.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const sides = (dir: string) => { const r = spawnSync(process.execPath, [script, 'sides', '--root', dir], { encoding: 'utf8' }); assert.equal(r.status, 1, r.stdout); return r.stderr; };
  const commit = (dir: string, when: string, msg: string, ...files: string[]) => { if (files.length) git(dir, when, 'add', '-f', ...files); git(dir, when, 'commit', '-q', '--allow-empty', '-m', msg); git(dir, when, 'push', '-q', 'origin', 'HEAD:main'); };
  /** A clone whose main got the list at `when`. */
  const repo = (name: string, when: string) => {
    const origin = path.join(tmp, `${name}.git`), dir = path.join(tmp, name);
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
    spawnSync('git', ['clone', '-q', origin, dir], { env });
    const real = fs.realpathSync(tmp) + path.sep;
    for (const d of [git(dir, when, 'rev-parse', '--absolute-git-dir'), fs.realpathSync(git(dir, when, 'remote', 'get-url', 'origin'))]) assert.ok(d.startsWith(real), `not a throwaway repository: ${d}`);
    git(dir, when, 'checkout', '-q', '-B', 'main');
    commit(dir, hours(-900), 'start');
    at(name, null);
    commit(dir, when, 'list', LIST);
    return { dir, origin };
  };
  const early = (when: string) => new RegExp(`too early: round ${firstRound(Date.parse(when))} `);

  await check('sides takes its round from the commit that put the list on main, not from a later one', () => {
    const { dir } = repo('plain', hours(1));
    assert.match(sides(dir), early(hours(1)));
    commit(dir, hours(2), 'something else');
    assert.match(sides(dir), early(hours(1)));
    fs.appendFileSync(path.join(dir, LIST), '# edited\n');
    assert.match(sides(dir), /differs from the one on origin\/main/);
  });
  await check('a list merged by a merge commit counts from the merge, not from the branch', () => {
    const { dir } = repo('other', hours(1));
    git(dir, hours(1), 'rm', '-q', LIST);
    git(dir, hours(1), 'commit', '-q', '--amend', '--allow-empty', '-m', 'no list');
    git(dir, hours(1), 'push', '-q', '-f', 'origin', 'HEAD:main');
    git(dir, hours(1), 'checkout', '-q', '-b', 'topic');
    at('other', null);
    git(dir, hours(1), 'add', '-f', LIST);
    git(dir, hours(1), 'commit', '-q', '-m', 'list');
    git(dir, hours(1), 'checkout', '-q', 'main');
    git(dir, hours(5), 'merge', '-q', '--no-ff', '-m', 'merge', 'topic');
    git(dir, hours(5), 'push', '-q', 'origin', 'HEAD:main');
    assert.match(sides(dir), early(hours(5)));
  });
  await check('sides writes the value two relays agree on, says who gave it and names the others; a failure writes nothing', () => {
    const when = DRAWN_MERGED, round = firstRound(Date.parse(when)); // a day later is past, so the beacon is read
    assert.equal(round, DRAWN.round);
    const { dir } = repo('drawn', when);
    const good = DRAWN;
    const file = path.join(dir, DRAW);
    const drawn = (...bodies: string[]) => {
      const stub = `const b = ${JSON.stringify(bodies)}; let i = 0; globalThis.fetch = async () => new Response(b[i++]);`;
      return spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(stub)}`, script, 'sides', '--root', dir], { encoding: 'utf8' });
    };
    const body = JSON.stringify({ ...good, commit: 'not ours', merged: 'not ours' });
    const none = drawn(body, '', '', '');
    assert.equal(none.status, 1);
    assert.match(none.stderr, /1 of 4 gave one/);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(LIST)]);
    const forged = JSON.stringify(signed(round, 'forged')), no = drawn(forged, forged, forged, forged);
    assert.equal(no.status, 1);
    assert.match(no.stderr, /not signed by drand/);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(LIST)]);
    const r = drawn('', body, body, 'busy');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /the value is from https:\/\/api2\.drand\.sh, https:\/\/api3\.drand\.sh\n/);
    assert.match(r.stderr, /no value from https:\/\/api\.drand\.sh: an empty answer\nno value from https:\/\/drand\.cloudflare\.com: /);
    const { sides: got } = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual({ ...got, merged: Date.parse(got.merged) }, { commit: git(dir, when, 'rev-parse', 'HEAD'), merged: Date.parse(when), ...good });
    assert.equal(run(dir).status, 0);
  });
  await check('the list may change on main once: any later touch is refused, not a new draw', () => {
    const a = repo('note', hours(1)).dir;
    fs.writeFileSync(path.join(a, LIST), text.replace('\n', '\n# another note\n'));
    commit(a, hours(3), 'note', LIST);
    assert.match(sides(a), /changed on origin\/main 2 times/);
    const b = repo('mode', hours(1)).dir;
    git(b, hours(3), 'update-index', '--chmod=+x', LIST);
    commit(b, hours(3), 'mode');
    assert.match(sides(b), /changed on origin\/main 2 times/);
    const c = repo('revert', hours(1)).dir;
    git(c, hours(3), 'revert', '--no-edit', 'HEAD');
    at('revert', null);
    commit(c, hours(4), 'again', LIST);
    assert.match(sides(c), /changed on origin\/main 3 times/);
  });
  await check('a draw once on main is not made again, also after draw.json is deleted', () => {
    const { dir } = repo('drawn', hours(1));
    fs.writeFileSync(path.join(dir, DRAW), '{}');
    assert.match(sides(dir), /drawn once/);
    commit(dir, hours(2), 'draw', DRAW);
    git(dir, hours(3), 'rm', '-q', DRAW);
    commit(dir, hours(3), 'gone');
    assert.match(sides(dir), /drawn once/);
  });
  await check('sides fetches main itself, and refuses a shallow clone', () => {
    const { dir, origin } = repo('fetch', hours(1));
    const stale = path.join(tmp, 'stale'), shallow = path.join(tmp, 'shallow');
    spawnSync('git', ['clone', '-q', origin, stale], { env });
    fs.writeFileSync(path.join(dir, LIST), text.replace('\n', '\n# another note\n'));
    commit(dir, hours(3), 'note', LIST);
    assert.match(sides(stale), /changed on origin\/main 2 times/);
    commit(dir, hours(4), 'something else');
    spawnSync('git', ['clone', '-q', '--depth', '1', `file://${origin}`, shallow], { env });
    assert.match(sides(shallow), /shallow/);
  });
  await check('a merge dated before the list was made is refused', () => {
    assert.match(sides(repo('past', '2024-01-01T00:00:00Z').dir), /before it was listed/);
  });
  await check('a forged draw is refused by order when the clone has the history, and flagged when it has not', () => {
    const { dir, origin } = repo('forged', '2026-12-23T10:00:01Z');
    const real = git(dir, merged, 'rev-parse', 'HEAD');
    const put = (d: object) => fs.writeFileSync(path.join(dir, DRAW), JSON.stringify(d));
    put(draw({ sides: { ...value('one'), commit: real } }));
    assert.equal(checkHistory(dir, loadDraw(dir).draw), true);
    const good = run(dir);
    assert.equal(good.status, 0, good.stderr);
    assert.doesNotMatch(good.stderr, /not checked/);
    put(draw());
    assert.match(run(dir).stderr, /does not match/);
    put(draw({ sides: { ...value('one', '2026-12-24T00:00:00Z'), commit: real } }));
    assert.equal(run(dir).status, 1);
    // A list edited here, with a record made for the edit: the commit and time are right, the list on main is another.
    const edited = formatList('2026-12-22', rows.slice(1));
    fs.writeFileSync(path.join(dir, LIST), edited);
    put(draw({ list: sha256(edited), sides: { ...value('one'), commit: real } }));
    assert.match(run(dir).stderr, /does not match/);
    fs.writeFileSync(path.join(dir, LIST), text);
    const shallow = path.join(tmp, 'forged-shallow');
    commit(dir, hours(1), 'later');
    spawnSync('git', ['clone', '-q', '--depth', '1', `file://${origin}`, shallow], { env });
    at('forged-shallow', draw());
    const flagged = run(shallow);
    assert.equal(flagged.status, 0, flagged.stderr);
    assert.match(flagged.stderr, /not checked against the history/);
  });
  await check('a hook\'s GIT_DIR, git settings and refs of the user\'s own do not change what the history says', () => {
    assert.deepEqual(gitEnv({ GIT_DIR: 'x', GIT_INDEX_FILE: 'x', GIT_WORK_TREE: 'x', GIT_CONFIG_COUNT: '0', GIT_SSH_COMMAND: 's', PATH: process.env.PATH }), { GIT_CONFIG_COUNT: '0', GIT_SSH_COMMAND: 's', PATH: process.env.PATH });
    // Signed as GitHub signs its merges, with a stand-in for gpg that also "verifies" it.
    const gpg = path.join(tmp, 'gpg.sh');
    fs.writeFileSync(gpg, '#!/bin/sh\ncase "$*" in *--verify*) echo "gpg: Good signature" >&2; echo "[GNUPG:] GOODSIG 1 t";; *) cat >/dev/null; echo "[GNUPG:] SIG_CREATED " >&2; printf -- "-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n";; esac\n', { mode: 0o755 });
    const { dir } = repo('settings', hours(1));
    const other = repo('elsewhere', hours(7)).dir;
    for (const [k, v] of [['gpg.program', gpg], ['user.signingkey', '1'], ['log.showSignature', 'true'], ['log.follow', 'true']]) git(dir, hours(1), 'config', k, v);
    git(dir, hours(2), 'commit', '-q', '--amend', '--allow-empty', '-S', '-m', 'list, signed');
    git(dir, hours(2), 'push', '-q', '-f', 'origin', 'HEAD:main');
    assert.match(git(dir, hours(2), 'log', '-1', '--format=%H'), /gpg: Good signature/); // the setting does what it does for a user
    assert.match(sides(dir), early(hours(2)));
    git(dir, hours(2), 'update-ref', 'refs/heads/origin/main', 'HEAD~1');
    assert.match(sides(dir), early(hours(2)));
    git(dir, hours(2), 'config', 'log.showSignature', 'false');
    const later = git(dir, hours(6), 'commit-tree', '-p', 'HEAD~1', '-m', 'replaced', 'HEAD^{tree}');
    git(dir, hours(2), 'replace', 'HEAD', later);
    assert.match(sides(dir), early(hours(2)));
    const hook = spawnSync(process.execPath, [script, 'sides', '--root', dir], { encoding: 'utf8', env: { ...process.env, GIT_DIR: path.join(other, '.git') } });
    assert.match(hook.stderr, early(hours(2)));
  });
  await check('list does not replace a list', () => {
    const r = spawnSync(process.execPath, [script, 'list', '--root', at('again', null)], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /a new list is a new draw/);
  });
  await check('order without a list or a draw says what is missing', () => {
    const none = run(at('none', null, null));
    assert.equal(none.status, 1);
    assert.match(none.stderr, /no candidate list/);
    const early = run(at('early', null));
    assert.equal(early.status, 1);
    assert.match(early.stderr, /not drawn yet/);
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }

await check('the committed list and draw, once there are any, are valid', () => {
  if (fs.existsSync(path.join(root, LIST))) parseList(fs.readFileSync(path.join(root, LIST), 'utf8'));
  // Against the history too, so CI checks out all of it (.github/workflows/ci.yml).
  if (fs.existsSync(path.join(root, DRAW))) assert.equal(checkHistory(root, loadDraw(root).draw), true, 'the draw needs a full clone to be checked');
});
console.log(`${n} checks passed`);
