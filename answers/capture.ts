#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readRepos } from '../differential/builds.ts';
import { isMain } from '../lib/main.ts';
import { CANONICAL_SUBJECTS } from '../lib/subjects/names.ts';
import { loadScip, repoPath } from '../lib/scip.ts';
import { loadSnapshot } from '../lib/snapshot.ts';
import type { SnapshotNode } from '../lib/types.ts';
import { repoFiles } from '../oracle/context.ts';

export const CAPTURE_SCHEMA = 'graph-assay/answer-capture@1';
export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export const fileDigest = (file: string) => digest(fs.readFileSync(file));
export const snapshotPath = (scratch: string, subject: string, repo: string) => path.join(scratch, subject, repo, 'snapshot.json');

export type AnswerItem = { node: SnapshotNode | null; label?: string; relations?: string[] };
export type Answer = {
  id: string; repo: string; dirn: 'callers' | 'callees'; error: string | null; stable: boolean | null;
  ambiguous: boolean; truncated: boolean; targetNode: SnapshotNode | null; items: AnswerItem[];
  /** The rows the tool reports, and the start of each reply it gave (answers/ask.ts). */
  total?: number | null; raw?: string[];
};
type CollectorOutput = { tool: string; version: string | null; sample: string; results: Answer[] };
export type CapturedAnswers = CollectorOutput & {
  capture: { schema: typeof CAPTURE_SCHEMA; corpusSha256: string; sampleSha256: string; answersSha256: string; inputs: Record<string, RepoInputs> };
};
/** Everything scoring reads for one repository besides the answers. */
export type RepoInputs = { scipSha256: string; snapshotSha256: string; sourceSha256: string };

const indexed = new Map<string, string[]>();
/** The paths the SCIP index names: the oracle reads each of them from disk, tracked or not. */
function indexedFiles(scipFile: string, sha256: string): string[] {
  return indexed.get(sha256) ?? indexed.set(sha256, loadScip(scipFile).documents.map((doc) => doc.relative_path)).get(sha256);
}

/** The digest of the source files scoring can read: the repository's own files, and any other file the SCIP index or
 * the snapshot names. Contents are read through links, as the oracle reads them. A tool's store is none of these.
 * A name outside the repository, or a link that leads out of it, is not read (#325, SPEC §7): it digests as missing,
 * as the oracle reads it as empty. Best effort, as `repoPath` is: a link swapped between the check and the read is not
 * caught. */
function sourceDigest(dir: string, named: string[]) {
  const hash = createHash('sha256');
  for (const file of [...new Set([...repoFiles(dir), ...named])].sort()) {
    // A missing file, a directory or a link that cannot be followed reads as empty to the oracle.
    let content: string | null = null;
    const p = repoPath(dir, file);
    try { if (p) content = fileDigest(p); } catch {}
    hash.update(JSON.stringify([file, content]));
  }
  return hash.digest('hex');
}

export function scipPath(scipDir: string, repo: string, sha: string) {
  const matches = fs.readdirSync(scipDir).filter((file) => file.startsWith(`${repo}-${sha.slice(0, 12)}-`) && /\.scip(?:\.json)?$/.test(file));
  if (matches.length !== 1) throw new Error(`${repo}: expected one SCIP for the corpus pin, found ${matches.length}`);
  return path.join(scipDir, matches[0]);
}

export function repoInputs(scratch: string, subject: string, repo: string, scipFile: string): RepoInputs {
  const snapshot = fs.readFileSync(snapshotPath(scratch, subject, repo));
  const scipSha256 = fileDigest(scipFile);
  const nodes = (JSON.parse(snapshot.toString()) as { nodes: SnapshotNode[] }).nodes;
  return {
    scipSha256, snapshotSha256: digest(snapshot),
    sourceSha256: sourceDigest(path.join(scratch, subject, repo, 'repo'), [...indexedFiles(scipFile, scipSha256), ...nodes.map((n) => n.file)]),
  };
}

/** Names the input that differs, or returns null. */
export const changedInput = (a: RepoInputs | undefined, b: RepoInputs) => (
  a?.snapshotSha256 !== b.snapshotSha256 ? 'snapshot' : a.scipSha256 !== b.scipSha256 ? 'SCIP index'
    : a.sourceSha256 !== b.sourceSha256 ? 'source tree' : null);

export const answersDigest = ({ tool, version, results }: CollectorOutput) => digest(Buffer.from(JSON.stringify([tool, version, results])));

/** codegraph names a row's relations other than `calls`: `name (calls itself) [imports, references]`.
 * The frozen collector keeps the suffix in the name when it is a list or marks recursion, and then finds no
 * node for it. Read the relations, and resolve such a row as the collector does: by name, file and line. */
export function codegraphRow(item: AnswerItem, nodes: SnapshotNode[]): AnswerItem {
  const row = /^(\S+) (.+) ([^\s:]+):(\d+)(?: \[(\w+)\])?$/.exec(item.label ?? '');
  if (!row) return { ...item, relations: [] };
  const [, kind, shown, file, at, single] = row;
  const line = Number(at);
  // A resolved node's own name may hold brackets; only a file row is resolved without its name.
  const list = item.node && item.node.kind !== 'file' ? null : /^(.+?) \[(\w+(?:, \w+)+)\]$/.exec(shown);
  const relations = single ? [single] : list ? list[2].split(', ') : [];
  const name = (list ? list[1] : shown).replace(/ \(calls itself\)$/, '');
  if (item.node || kind === 'file' || name === shown) return { ...item, relations };
  const bare = (text: string) => text.replace(/^#/, '');
  const named = nodes.filter((n) => n.kind !== 'file' && n.file === file && bare(n.name) === bare(name));
  const holding = named.filter((n) => n.start <= line && line <= n.end).sort((a, b) => (a.end - a.start) - (b.end - b.start));
  const found = holding[0] ?? named.sort((a, b) => Math.abs(a.start - line) - Math.abs(b.start - line))[0];
  const node = found ? { id: found.id, name: found.name, file: found.file, start: found.start, end: found.end, kind: found.kind } : null;
  return { ...item, node, relations };
}

export function captureAnswers(subject: string, sampleFile: string, scratch: string, scipDir: string, corpusFile: string, collect: () => CollectorOutput): CapturedAnswers {
  if (!CANONICAL_SUBJECTS.includes(subject)) throw new Error(`unknown subject ${subject}`);
  const sampleBytes = fs.readFileSync(sampleFile);
  const { items } = JSON.parse(sampleBytes.toString()) as { items: { repo: string }[] };
  const repos = [...new Set(items.map((item) => item.repo))];
  if (!repos.length || repos.some((repo) => !/^[\w-][\w.-]*$/.test(repo))) throw new Error('empty sample or invalid repository name');
  const sampleSha256 = digest(sampleBytes);
  const corpusSha256 = fileDigest(corpusFile);
  const pins = new Map(readRepos(corpusFile).map((row) => [row.name, row.sha]));
  const read = (repo: string) => {
    if (!pins.has(repo)) throw new Error(`unknown repository ${repo}`);
    return repoInputs(scratch, subject, repo, scipPath(scipDir, repo, pins.get(repo)));
  };
  const inputs = Object.fromEntries(repos.map((repo) => [repo, read(repo)]));
  const loaded = new Map<string, ReturnType<typeof loadSnapshot>>();
  const nodesOf = (repo: string) => {
    if (!repos.includes(repo)) throw new Error(`answer for a repository outside the sample: ${repo}`);
    return loaded.get(repo) ?? loaded.set(repo, loadSnapshot(snapshotPath(scratch, subject, repo))).get(repo);
  };
  const raw = collect();
  if (raw.tool !== subject || raw.sample !== path.basename(sampleFile)) throw new Error('collector returned a different subject or sample');
  if (fileDigest(sampleFile) !== sampleSha256) throw new Error('sample changed during collection');
  for (const repo of repos) {
    const changed = changedInput(inputs[repo], read(repo));
    if (changed) throw new Error(`${repo}: ${changed} changed during collection`);
  }
  // Only codegraph labels relations. Keep its display label and give the scorer a tool-independent list.
  const results = subject !== 'codegraph' ? raw.results : raw.results.map((row) => {
    const { nodes } = nodesOf(row.repo);
    return { ...row, items: row.items.map((item) => codegraphRow(item, nodes)) };
  });
  const answersSha256 = answersDigest({ ...raw, results });
  return { ...raw, results, capture: { schema: CAPTURE_SCHEMA, corpusSha256, sampleSha256, answersSha256, inputs } };
}

function main([subject, sampleFile, scratch, scipDir, corpusFile, out, ...extra]: string[]) {
  if (!out || extra.length) throw new Error('usage: node answers/capture.ts <subject> <sample.json> <scratch dir> <scip dir> <corpus file> <out.json>');
  const tmp = fs.mkdtempSync(path.join(path.dirname(path.resolve(out)), '.answer-capture-'));
  try {
    const rawFile = path.join(tmp, 'raw.json');
    const captured = captureAnswers(subject, sampleFile, scratch, scipDir, corpusFile, () => {
      const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'ask.ts'), subject, sampleFile, scratch, rawFile], { stdio: 'inherit' });
      if (r.error) throw r.error;
      if (r.status !== 0) throw new Error(`collector failed with ${r.signal ?? r.status}`);
      return JSON.parse(fs.readFileSync(rawFile, 'utf8'));
    });
    const output = path.join(tmp, 'captured.json');
    fs.writeFileSync(output, JSON.stringify(captured, null, 1) + '\n');
    fs.renameSync(output, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (e) { console.error(`answer capture: ${e.message}`); process.exitCode = 2; }
}
