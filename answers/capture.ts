#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';
import { SUBJECT_NAMES } from '../lib/subjects/names.ts';
import type { SnapshotNode } from '../lib/types.ts';

export const CAPTURE_SCHEMA = 'graph-assay/answer-capture@1';
export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export const fileDigest = (file: string) => digest(fs.readFileSync(file));
export const snapshotPath = (scratch: string, subject: string, repo: string) => path.join(scratch, subject, repo, 'snapshot.json');

export type AnswerItem = { node: SnapshotNode | null; label?: string; nonCall?: boolean };
export type Answer = {
  id: string; repo: string; dirn: 'callers' | 'callees'; error: string | null; stable: boolean | null;
  ambiguous: boolean; truncated: boolean; targetNode: SnapshotNode | null; items: AnswerItem[];
};
type CollectorOutput = { tool: string; version: string | null; sample: string; results: Answer[] };
export type CapturedAnswers = CollectorOutput & {
  capture: { schema: typeof CAPTURE_SCHEMA; sampleSha256: string; snapshotSha256: Record<string, string> };
};

export function captureAnswers(subject: string, sampleFile: string, scratch: string, collect: () => CollectorOutput): CapturedAnswers {
  if (!SUBJECT_NAMES.includes(subject)) throw new Error(`unknown subject ${subject}`);
  const sampleBytes = fs.readFileSync(sampleFile);
  const { items } = JSON.parse(sampleBytes.toString()) as { items: { repo: string }[] };
  const repos = [...new Set(items.map((item) => item.repo))];
  if (!repos.length || repos.some((repo) => !/^[\w-][\w.-]*$/.test(repo))) throw new Error('empty sample or invalid repository name');
  const sampleSha256 = digest(sampleBytes);
  const snapshotSha256 = Object.fromEntries(repos.map((repo) => [repo, fileDigest(snapshotPath(scratch, subject, repo))]));
  const raw = collect();
  if (raw.tool !== subject || raw.sample !== path.basename(sampleFile)) throw new Error('collector returned a different subject or sample');
  if (fileDigest(sampleFile) !== sampleSha256) throw new Error('sample changed during collection');
  for (const repo of repos) {
    if (fileDigest(snapshotPath(scratch, subject, repo)) !== snapshotSha256[repo]) throw new Error(`${repo}: snapshot changed during collection`);
  }
  // The frozen codegraph collector puts explicit relations after each item's file and line.
  // Preserve the display label and give the scorer a tool-independent flag.
  const results = raw.results.map((row) => ({
    ...row,
    items: row.items.map((item) => ({
      ...item, nonCall: subject === 'codegraph' && /:\d+ \[(?:imports|references)\]$/.test(item.label ?? ''),
    })),
  }));
  return { ...raw, results, capture: { schema: CAPTURE_SCHEMA, sampleSha256, snapshotSha256 } };
}

function main([subject, sampleFile, scratch, out, ...extra]: string[]) {
  if (!out || extra.length) throw new Error('usage: node answers/capture.ts <subject> <sample.json> <scratch dir> <out.json>');
  const tmp = fs.mkdtempSync(path.join(path.dirname(path.resolve(out)), '.answer-capture-'));
  try {
    const rawFile = path.join(tmp, 'raw.json');
    const captured = captureAnswers(subject, sampleFile, scratch, () => {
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
