#!/usr/bin/env node
// Which open upstream codegraph issues and PRs a fixture in fixtures/oracle-candidates covers, but whose thread
// (body or any comment) never links a graph-assay fixture. Run after a fixture PR merges, and link each one it
// lists by hand (AGENTS.md: "Linking fixtures upstream"). Reads with `gh api`; posts nothing. A decoy fixture is left
// out (#216): its issue is a PR it guards, not a bug it reproduces, and it reaches that PR only through a PR-watch
// draft when the PR's head makes the guess it guards against.
//   node tools/fixture-links.ts [--json]
// Exit 0 when nothing is unlinked, 1 when something is, 2 on an error.
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UPSTREAM, fixtureIssues, prRefs } from './fixture-watch.ts';

export interface Thread { number: number; kind: 'issue' | 'pr'; state: string; title: string; body: string; comments: string[] }
export interface Gap { number: number; kind: 'issue' | 'pr'; title: string; fixtureIssues: number[] }

/** A link to a fixture, not just the project's name: "graph-assay will get a fixture" does not cover a thread. */
const FIXTURE_LINK = /github\.com\/inth3shadows\/graph-assay\/(?:tree|blob)\/[^\s)]*fixtures\//;

/** Open threads a fixture covers (an issue with a fixture; a PR that names one, or is one) that link none. */
export function gaps(issues: Set<number>, threads: Thread[]): Gap[] {
  const out: Gap[] = [];
  for (const t of threads) {
    if (t.state !== 'open') continue;
    const covers = t.kind === 'issue'
      ? (issues.has(t.number) ? [t.number] : [])
      : [...new Set([...(issues.has(t.number) ? [t.number] : []), ...prRefs(`${t.title}\n${t.body}`).filter((n) => issues.has(n))])].sort((a, b) => a - b);
    if (!covers.length || [t.body, ...t.comments].some((s) => FIXTURE_LINK.test(s ?? ''))) continue;
    out.push({ number: t.number, kind: t.kind, title: t.title, fixtureIssues: covers });
  }
  return out.sort((a, b) => a.number - b.number);
}

const gh = (route: string): any[] => {
  const raw = execFileSync('gh', ['api', '--paginate', '--slurp', route], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return (JSON.parse(raw) as any[]).flat();
};
const comments = (n: number) => gh(`repos/${UPSTREAM}/issues/${n}/comments?per_page=100`).map((c) => c.body ?? '');

function threads(issues: Set<number>): Thread[] {
  const out: Thread[] = [];
  const seen = new Set<number>();
  for (const p of gh(`repos/${UPSTREAM}/pulls?state=open&per_page=100`)) {
    const t: Thread = { number: p.number, kind: 'pr', state: 'open', title: p.title ?? '', body: p.body ?? '', comments: [] };
    seen.add(p.number);
    // Comments only for a PR that a fixture covers: the rest can't be a gap.
    if (gaps(issues, [t]).length) { t.comments = comments(p.number); out.push(t); }
  }
  for (const n of issues) {
    if (seen.has(n)) continue;
    const i = JSON.parse(execFileSync('gh', ['api', `repos/${UPSTREAM}/issues/${n}`], { encoding: 'utf8' }));
    if (i.state !== 'open' || i.pull_request) continue; // an open PR was listed above
    out.push({ number: n, kind: 'issue', state: 'open', title: i.title ?? '', body: i.body ?? '', comments: comments(n) });
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'oracle-candidates');
    const issues = fixtureIssues(dir, { decoys: false });
    const found = gaps(issues, threads(issues));
    if (process.argv.includes('--json')) console.log(JSON.stringify(found, null, 1));
    else {
      for (const g of found) console.log(`${g.kind === 'pr' ? 'PR   ' : 'issue'} #${g.number}  fixtures for ${g.fixtureIssues.map((n) => `#${n}`).join(' ')}  ${g.title}`);
      console.log(`${found.length} open thread(s) with a fixture and no link to it (${issues.size} fixture issues)`);
    }
    process.exit(found.length ? 1 : 0);
  } catch (err) {
    console.error(`fixture-links: ${(err as Error).message}`);
    process.exit(2);
  }
}
