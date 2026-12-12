#!/usr/bin/env node
// tools/fixture-watch.ts: every change kind, the confirming reruns, what the stored state keeps, input
// validation, the report and its drafts, the command line end to end, and the workflow's hand-offs.
// Findings from the PR #81 reviews (F1-F9, R2-x, R3-x) are named where a check pins one.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scoreFixture } from '../lib/fixture.ts';
import { LIMIT, decoyHit, diff, draft, erroringOf, fixtureIssues, nextState, prRefs, prSection, prSelect, prState, prStateOf, report, rerunNames, reviewDraft, rows, signature, withIssues, type Change } from './fixture-watch.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
// A test fixture's expect.json carries the issue its rows claim (issue-N -> N; f-k -> 100 + k), as a real one does.
const expectFor = (name: string) => JSON.stringify({ issue: /^issue-(\d+)$/.test(name) ? Number(name.slice(6)) : /^f-(\d+)$/.test(name) ? 100 + Number(name.slice(2)) : null });
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
// #202, #253 G3: what in the fixture watch's build step would let a failed build through it: bash -e turned off, or
// anything that catches the sandbox call's exit (a list after it, an if around it). Quoted scripts are blanked first.
const buildSwallows = (wf: string): string[] => {
  const at = wf.indexOf('      - name: Build both commits (sandboxed)');
  if (at < 0) return ['no build step'];
  const step = wf.slice(at, wf.indexOf('\n      - ', at + 1)).replace(/\s*\\\n\s*/g, ' ').replace(/'[^']*'/g, "''");
  const bad: string[] = [];
  if (/\bset\b[^\n;]*\+[a-z]*e|errexit/.test(step)) bad.push('turns bash -e off');
  // #253 H4: nor for the whole step, and nothing around the loop catches its exit
  if (/^\s*(?:continue-on-error|shell):/m.test(step)) bad.push('changes how the step fails or which shell runs it');
  // the run block: its lines are indented past `run:`; the comments above the next step are not
  const lines = step.slice(step.indexOf('run: |\n') + 7).split('\n');
  const end = lines.findIndex((l) => l.trim() && !l.startsWith('          '));
  const script = lines.slice(0, end < 0 ? lines.length : end).map((l) => l.trim()).filter(Boolean);
  if (script[0] !== 'for side in new prev; do' || script.at(-1) !== 'done') bad.push(`the build loop is not the whole step: ${script[0]} ... ${script.at(-1)}`);
  const calls = step.split('\n').filter((l) => l.includes('tools/ci-sandbox.sh'));
  if (calls.length !== 1) bad.push(`expected one sandbox call, found ${calls.length}`);
  for (const l of calls) if (!/^\s*SHA=\$SHA tools\/ci-sandbox\.sh [^;&|]*''\s*$/.test(l)) bad.push(`catches the build's exit: ${l.trim()}`);
  return bad;
};
const r = (name: string, verdict: string, detail = '', issue: number | null = 1) => ({ name, issue, verdict, detail });
const A = 'a'.repeat(40); const B = 'b'.repeat(40); const C = 'd'.repeat(40); const G = 'c'.repeat(40);
const ctx = { prev: A, next: B, graphAssay: G, date: '2026-11-24', states: { 1: 'closed', 2: 'open' } as Record<string, string> };
const kinds = (cs: Change[]) => Object.fromEntries(cs.map((c) => [c.name, c.kind]));
/**
 * One run as the workflow does it: the reruns cover only the fixtures `flips` picks (the changes that need
 * confirming), never every row (round 3 found a test that confirmed everything hid a stall).
 */
const step = (prev: any[], next: any[], sha: string, stored?: { erroring: string[] }, reruns?: { prev: any[]; next: any[] }) => {
  const picked = new Set(rerunNames(prev, next));
  // As the workflow: no rerun files at all when nothing is picked (R4-5).
  const confirmPrev = reruns?.prev ?? (picked.size ? prev.filter((r) => picked.has(r.name)) : undefined);
  const confirmNext = reruns?.next ?? (picked.size ? next.filter((r) => picked.has(r.name)) : undefined);
  const changes = diff(prev, next, { erroring: stored ? erroringOf(stored) : undefined, confirmPrev, confirmNext });
  return { changes, state: nextState(next, { codegraph: sha, recordedAt: 'd', graphAssay: G }) };
};

check('each verdict change gets its kind; an unchanged fixture is not reported', () => {
  const prev = [r('fix', 'BROKEN', 'x'), r('reg', 'FIXED'), r('edg', 'BROKEN', 'x'), r('chg', 'BROKEN', 'x'), r('same', 'BROKEN', 'x'),
    r('err', 'BROKEN', 'x'), r('err2', 'ERROR', 'e'), r('g2f', 'GUESSED', 'x')];
  const next = [r('fix', 'FIXED'), r('reg', 'BROKEN', 'y'), r('edg', 'BROKEN', 'y'), r('chg', 'CHANGED'), r('same', 'BROKEN', 'x'),
    r('err', 'ERROR', 'boom'), r('err2', 'ERROR', 'e2'), r('new', 'BROKEN', 'z'), r('g2f', 'FIXED')];
  assert.deepEqual(kinds(diff(prev, next)), { fix: 'fixed', reg: 'regression', edg: 'edges', chg: 'changed', err: 'error', new: 'new', g2f: 'fixed' });
});
check('both confirming reruns must agree: either side disagreeing, or missing, makes the change unstable', () => {
  const prev = [r('a', 'BROKEN', 'x'), r('b', 'BROKEN', 'x'), r('c', 'BROKEN', 'x'), r('d', 'BROKEN', 'x')];
  const next = [r('a', 'FIXED'), r('b', 'FIXED'), r('c', 'FIXED'), r('d', 'FIXED')];
  const confirmNext = [r('a', 'FIXED'), r('b', 'BROKEN', 'x'), r('d', 'FIXED')]; // c missing
  const confirmPrev = [r('a', 'BROKEN', 'x'), r('b', 'BROKEN', 'x'), r('c', 'BROKEN', 'x'), r('d', 'FIXED')]; // d's previous side flaky
  assert.deepEqual(kinds(diff(prev, next, { confirmPrev, confirmNext })), { a: 'fixed', b: 'unstable', c: 'unstable', d: 'unstable' });
});
check('the stored state: the new commit, the fixtures erroring on it (sorted), and its verdicts as a record', () => {
  const next = [r('z', 'ERROR', 'boom'), r('f', 'FIXED'), r('a', 'ERROR', 'boom')];
  assert.deepEqual(nextState(next, { codegraph: B, recordedAt: 'd', graphAssay: G }),
    { codegraph: B, recordedAt: 'd', graphAssay: G, erroring: ['a', 'z'], results: next });
  assert.throws(() => erroringOf({ erroring: ['../x'] }), /bad erroring list/);
  assert.throws(() => erroringOf({ codegraph: A }), /bad erroring list/); // R4-6 (was: read as [])
});
check('F1: a fixture that keeps erroring is reported once, then quiet; R3-4: also when both commits error', () => {
  const s1 = step([r('a', 'BROKEN', 'w')], [r('a', 'ERROR', 'boom')], B, { erroring: [] });
  assert.deepEqual(kinds(s1.changes), { a: 'error' });
  assert.deepEqual(kinds(step([r('a', 'ERROR', 'boom')], [r('a', 'ERROR', 'boom')], C, s1.state).changes), {});
  // Both commits error under today's graph-assay, and the stored list (from an older run) does not have it.
  const both = step([r('b', 'ERROR', 'boom')], [r('b', 'ERROR', 'boom')], C, { erroring: [] });
  assert.deepEqual(kinds(both.changes), { b: 'error' });
  assert.match(report(both.changes, ctx), /errors on the new commit: check by hand/); // R5-4: no "reported once" promise
});
check('R3-1/F2/R4-4: recovery after errors is reported as recovered (no draft), and the run goes through', () => {
  const s1 = step([r('issue-1', 'BROKEN', 'w')], [r('issue-1', 'ERROR', 'boom')], B, { erroring: [] });
  const s2 = step([r('issue-1', 'ERROR', 'boom')], [r('issue-1', 'FIXED')], C, s1.state);
  assert.deepEqual(kinds(s2.changes), { 'issue-1': 'recovered' });
  assert.equal(draft(s2.changes[0], { ...ctx, prev: B, next: C }), null);
});
check('R5-1/R5-2: when the previous commit errors, nothing is rerun or drafted: listed or not, the change is for a person to check', () => {
  const prev = [r('issue-1', 'ERROR', 'timeout')]; const next = [r('issue-1', 'FIXED')];
  assert.deepEqual(rerunNames(prev, next), []);
  const unlisted = diff(prev, next, { erroring: new Set() });
  assert.deepEqual(kinds(unlisted), { 'issue-1': 'prev-error' });
  assert.equal(unlisted[0].issue, 1);
  assert.equal(draft(unlisted[0], ctx), null);
  assert.match(report(unlisted, ctx), /\| issue-1 \| `colbymchenry\/codegraph#1` \(closed\) \| - \| FIXED \| the previous commit errored when re-scored: check by hand \(no draft\) \|/);
  const listed = diff(prev, next, { erroring: new Set(['issue-1']) });
  assert.deepEqual(kinds(listed), { 'issue-1': 'recovered' });
  assert.equal(draft(listed[0], ctx), null);
  // A rerun of the previous commit, if one were passed, changes nothing: there is no flake-resolution path.
  assert.deepEqual(kinds(diff(prev, next, { erroring: new Set(), confirmPrev: [r('issue-1', 'BROKEN', 'w')], confirmNext: next })), { 'issue-1': 'prev-error' });
});
check('R4-2: an ERROR on the new commit is reported when the previous commit has a verdict today, whatever the stored list says', () => {
  assert.deepEqual(kinds(diff([r('x', 'BROKEN', 'w')], [r('x', 'ERROR', 'boom')], { erroring: new Set(['x']) })), { x: 'error' });
  assert.deepEqual(kinds(diff([r('x', 'ERROR', 'boom')], [r('x', 'ERROR', 'boom')], { erroring: new Set(['x']) })), {});
});
check('R4-4: a listed fixture whose error cleared on both commits is reported as recovered', () => {
  assert.deepEqual(kinds(diff([r('a', 'BROKEN', 'x')], [r('a', 'BROKEN', 'x')], { erroring: new Set(['a']) })), { a: 'recovered' });
});
check('R4-3: an unstable change says it will not be looked at again', () => {
  const u = diff([r('a', 'BROKEN', 'x')], [r('a', 'FIXED')], { confirmPrev: [r('a', 'BROKEN', 'x')], confirmNext: [r('a', 'BROKEN', 'x')] });
  assert.match(report(u, ctx), /unstable \(a rerun disagreed; not re-checked later: check by hand\)/);
});
check('F2: a draft names exactly the two commits both replays were made on', () => {
  const d = draft(diff([r('issue-1', 'BROKEN', 'w')], [r('issue-1', 'FIXED')])[0], ctx);
  assert.match(d, /goes from BROKEN on aaaaaaaa to FIXED on bbbbbbbb/);
  assert.match(d, new RegExp(`compare/${A}\\.\\.\\.${B}`));
});
check('F9: a brand-new fixture: reported once while it errors, then "first verdict" with no draft', () => {
  const s1 = step([], [r('a', 'ERROR', 'boom')], B, { erroring: [] });
  assert.deepEqual(kinds(s1.changes), { a: 'error' });
  assert.deepEqual(kinds(step([], [r('a', 'FIXED')], C, s1.state).changes), { a: 'new' });
});
check('F8: an ERROR row with no issue keeps the issue its previous row had', () => {
  assert.equal(diff([r('a', 'BROKEN', 'w', 5)], [r('a', 'ERROR', 'boom', null)])[0].issue, 5);
});
check('input is refused when its shape is wrong, never rendered; R2-4: a replay carries no other fields; R3-5: no unsafe issue numbers', () => {
  assert.throws(() => rows({}), /no results/);
  assert.throws(() => rows({ results: [r('a', 'MAYBE')] }), /bad verdict/);
  assert.throws(() => rows({ results: [r('../x', 'FIXED')] }), /bad fixture name/);
  assert.throws(() => rows({ results: [r('a', 'FIXED'), r('a', 'FIXED')] }), /duplicate/);
  assert.throws(() => rows({ results: [r('a', 'FIXED')] }, { fixtures: new Set(['b']) }), /unknown fixture/);
  assert.throws(() => rows({ results: [{ ...r('a', 'FIXED'), issue: '12' }] }), /bad issue/);
  assert.throws(() => rows({ results: [{ ...r('a', 'FIXED'), issue: 1e21 }] }), /bad issue/); // R3-5
  assert.deepEqual(rows({ results: [{ ...r('a', 'BROKEN'), erroringSince: A, seenAt: A }] }), [r('a', 'BROKEN')]);
  assert.deepEqual(rows({ results: [{ name: 'a', issue: 0, verdict: 'FIXED' }] }), [r('a', 'FIXED', '', null)]);
});
check('drafts: fixed (closed vs open), regression and edges; none for changed, new, error, unstable or an unfiled fixture', () => {
  const c = (kind: any, from: any, to: any, issue: number | null = 1): Change => ({ kind, name: 'issue-1', issue, from, to });
  const closed = draft(c('fixed', r('x', 'BROKEN', 'w'), r('x', 'FIXED')), ctx);
  assert.match(closed, /^Confirmed fixed on `main` at bbbbbbbb, thanks\./);
  assert.match(closed, new RegExp(`tree/${G}/fixtures/oracle-candidates/issue-1\\)`));
  assert.match(draft(c('fixed', r('x', 'BROKEN', 'w'), r('x', 'FIXED'), 2), ctx), /^This looks fixed on `main`/);
  assert.match(draft(c('regression', r('x', 'FIXED'), r('x', 'BROKEN', 'f -calls-> g')), ctx), /read FIXED on aaaaaaaa and reads BROKEN on bbbbbbbb: `f -calls-> g`/);
  assert.match(draft(c('edges', r('x', 'BROKEN', 'old'), r('x', 'BROKEN', 'new')), ctx), /^\*\*Edit \(2026-11-24\):\*\*.*On aaaaaaaa: `old`\. Now: `new`\./);
  for (const k of ['changed', 'new', 'error', 'unstable']) assert.equal(draft(c(k, r('x', 'BROKEN'), r('x', 'FIXED')), ctx), null, k);
  assert.equal(draft(c('fixed', r('x', 'BROKEN'), r('x', 'FIXED'), null), ctx), null);
});
check('a backtick or line break in detail text cannot break out of its code span', () => {
  const d = draft({ kind: 'regression', name: 'issue-1', issue: 1, from: r('x', 'FIXED'), to: r('x', 'BROKEN', 'a`b\nc') }, ctx);
  assert.match(d, /: `a b c`\./);
});
check('the report: empty with no changes, a table plus drafts otherwise, and a baseline line on the first run', () => {
  assert.equal(report([], ctx), '');
  const out = report(diff([r('issue-1', 'BROKEN', 'w')], [r('issue-1', 'FIXED')]), ctx);
  assert.match(out, /\| issue-1 \| `colbymchenry\/codegraph#1` \(closed\) \| BROKEN \| FIXED \| fixed \|/);
  assert.match(out, /<details><summary>Draft for <code>colbymchenry\/codegraph#1<\/code>:/);
  assert.match(out, /````markdown\nConfirmed fixed/);
  assert.doesNotMatch(out, /\/home\//);
  assert.match(report([], ctx, { baseline: { FIXED: 2, BROKEN: 1 } }), /baseline\n\nNo earlier state.*BROKEN 1, FIXED 2/);
});
check('F7/R2-5: the comment stays under the limit (drafts first, then rows); the uncapped report keeps everything', () => {
  const big: Change[] = Array.from({ length: 400 }, (_, i) => ({ kind: 'edges', name: `issue-${i}`, issue: i + 1,
    from: r(`issue-${i}`, 'BROKEN', 'x'.repeat(500)), to: r(`issue-${i}`, 'BROKEN', 'y'.repeat(500)) }));
  const capped = report(big, ctx);
  assert.ok(capped.length <= LIMIT, String(capped.length));
  assert.match(capped, /left out to stay under GitHub's comment limit: the report job's summary/);
  const full = report(big, ctx, { limit: Infinity });
  assert.equal(full.match(/^\| issue-/gm).length, 400);
  assert.equal(full.match(/<details>/g).length, 400);
});
check('the command line: baseline, a confirmed change, flips; F3: changes need both reruns; R2-2/R3-3: a stored state for another commit, or any for a baseline, is refused', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-watch-'));
  try {
    const fx = path.join(tmp, 'fixtures');
    for (const name of ['issue-1', 'issue-2']) { fs.mkdirSync(path.join(fx, name), { recursive: true }); fs.writeFileSync(path.join(fx, name, 'expect.json'), expectFor(name)); }
    const f = (name: string, v: any) => { const p = path.join(tmp, name); fs.writeFileSync(p, JSON.stringify(v)); return p; };
    const o = (name: string) => path.join(tmp, name);
    const cli = (...a: string[]) => spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), ...a, '--fixtures', fx], { encoding: 'utf8' });
    const r1 = f('r1.json', { results: [r('issue-1', 'BROKEN', 'w'), r('issue-2', 'FIXED', '', 2)] });
    const r2 = f('r2.json', { results: [r('issue-1', 'FIXED'), r('issue-2', 'FIXED', '', 2)] });
    let p = cli('run', '--next', r1, '--sha', A, '--graph-assay', G, '--state-out', o('s1.json'), '--report-out', o('m1.md'));
    assert.equal(p.status, 0, p.stderr);
    assert.match(fs.readFileSync(o('m1.md'), 'utf8'), /baseline/);
    assert.equal(cli('flips', '--prev', r1, '--next', r2).stdout, 'issue-1\n');
    assert.equal(cli('flips', '--prev', r1, '--next', r2, '--issues').stdout, '1\n');
    const run2 = (...extra: string[]) => cli('run', '--prev', r1, '--prev-sha', A, '--next', r2, '--sha', B, '--graph-assay', G,
      '--state-out', o('s2.json'), '--report-out', o('m2.md'), ...extra);
    p = run2('--state', o('s1.json'));
    assert.equal(p.status, 2); assert.match(p.stderr, /--confirm-prev and --confirm-next/);
    p = run2('--state', o('s1.json'), '--confirm-prev', r1, '--confirm-next', r2, '--issue-states', f('st.json', { 1: 'unknown' }));
    assert.equal(p.status, 0, p.stderr);
    const m = fs.readFileSync(o('m2.md'), 'utf8');
    assert.match(m, /#1` \(state unknown\) \| BROKEN \| FIXED/); // F6: an unreadable state never stops the run
    assert.doesNotMatch(m, /This looks fixed/); // ...and gets no issue draft, since it may be a PR (PR #93 review, W1)
    assert.equal(JSON.parse(fs.readFileSync(o('s2.json'), 'utf8')).codegraph, B);
    p = run2('--state', o('s2.json'), '--confirm-prev', r1, '--confirm-next', r2); // s2 is B's state, not A's
    assert.equal(p.status, 2); assert.match(p.stderr, /stored state is for bbbbbbbb, not the previous commit aaaaaaaa/);
    p = cli('run', '--prev', r2, '--prev-sha', B, '--next', r2, '--sha', C, '--graph-assay', G, '--state', o('s2.json'), '--state-out', o('s3.json'), '--report-out', o('m3.md'));
    assert.equal(p.status, 0, p.stderr); assert.equal(fs.readFileSync(o('m3.md'), 'utf8'), '');
    assert.equal(cli('run', '--next', f('bad.json', { results: [r('issue-1', 'NOPE')] }), '--sha', A, '--graph-assay', G, '--state-out', o('x'), '--report-out', o('y')).status, 2);
    assert.equal(cli('run', '--next', r2, '--sha', 'abc', '--graph-assay', G, '--state-out', o('x'), '--report-out', o('y')).status, 2);
    assert.equal(cli('run', '--next', r2, '--prev', r1, '--sha', B, '--graph-assay', G, '--state-out', o('x'), '--report-out', o('y')).status, 2); // --prev without --prev-sha
    assert.equal(cli('run', '--next', r2, '--sha', A, '--graph-assay', G, '--issue-states', f('bs.json', { 1: 'merged' }), '--state-out', o('x'), '--report-out', o('y')).status, 2);
    // R3-3: a baseline run (no --prev) refuses an existing stored state rather than overwrite it.
    p = cli('run', '--next', r2, '--sha', C, '--graph-assay', G, '--state', o('s2.json'), '--state-out', o('x'), '--report-out', o('y'));
    assert.equal(p.status, 2); assert.match(p.stderr, /not a baseline/);
    // R3-5: flips refuses a fixture the checkout does not have (job 2 looks up issues only for real fixtures).
    assert.equal(cli('flips', '--prev', r1, '--next', f('fake.json', { results: [r('made-up', 'FIXED', '', 9)] })).status, 2);
    // R3-6: --summary-out writes the uncapped report, with the issue states the comment has.
    p = run2('--state', o('s1.json'), '--confirm-prev', r1, '--confirm-next', r2, '--issue-states', f('st2.json', { 1: 'closed' }), '--summary-out', o('full.md'));
    assert.equal(p.status, 0, p.stderr);
    assert.match(fs.readFileSync(o('full.md'), 'utf8'), /#1` \(closed\)[\s\S]*Confirmed fixed/);
    // R3-1 end to end, reruns limited to what flips picks: baseline, error, recovery. Every run goes through.
    const r3 = f('r3.json', { results: [r('issue-1', 'ERROR', 'boom'), r('issue-2', 'FIXED', '', 2)] });
    assert.equal(cli('flips', '--prev', r1, '--next', r3).stdout, '');
    p = cli('run', '--prev', r1, '--prev-sha', A, '--next', r3, '--sha', B, '--graph-assay', G, '--state', o('s1.json'), '--state-out', o('e1.json'), '--report-out', o('e1.md'));
    assert.equal(p.status, 0, p.stderr); assert.match(fs.readFileSync(o('e1.md'), 'utf8'), /errors on the new commit/);
    assert.deepEqual(JSON.parse(fs.readFileSync(o('e1.json'), 'utf8')).erroring, ['issue-1']);
    // The previous commit errors: nothing to rerun (no flake resolution), and run needs no rerun files.
    assert.equal(cli('flips', '--prev', r3, '--next', r2).stdout, '');
    // #82: the issues to look up cover every change the report can list, not only the rerun ones.
    assert.equal(cli('issues', '--prev', r3, '--next', r2).stdout, '1\n');
    assert.equal(cli('issues', '--prev', r3, '--next', r3).stdout, '1\n'); // errors on both commits: may be listed
    assert.equal(cli('issues', '--prev', r2, '--next', r2).stdout, ''); // nothing changed, nothing errors
    p = cli('run', '--prev', r3, '--prev-sha', B, '--next', r2, '--sha', C, '--graph-assay', G, '--state', o('e1.json'), '--state-out', o('e2.json'), '--report-out', o('e2.md'));
    assert.equal(p.status, 0, p.stderr); assert.match(fs.readFileSync(o('e2.md'), 'utf8'), /\| issue-1 \| [^|]+ \| - \| FIXED \| has a verdict again after erroring: check by hand \(no draft\) \|/); // R4-5
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('the workflow: the previous commit is replayed with today\'s checkout; reruns are required; the report job takes only replay results and checks the state it diffs', () => {
  const wf = fs.readFileSync(path.join(here, '..', '.github/workflows/fixture-watch.yml'), 'utf8');
  // F5: the previous commit's build is replayed with this checkout's replay.mts (in the sandbox since #249).
  // #253 G2: each replay mounts only its own commit's build, read-only, and an output directory no other replay
  // mounts, so one commit's code cannot write the other's result; each result is taken from its own directory.
  const calls = [...wf.matchAll(/tools\/ci-sandbox\.sh --offline (.*?) -- \\\n\s*'node fixtures\/replay\.mts \/build\/dist\/bin\/codegraph\.js (?:"\$@" )?--json \/out\/([\w-]+)\.json'/g)];
  assert.deepEqual(calls.map((c) => c[2]).sort(), ['confirm-next', 'confirm-prev', 'next', 'prev']);
  for (const [, mounts, name] of calls) {
    assert.equal(mounts, `--ro "$RUNNER_TEMP/builds/${name.endsWith('prev') ? 'prev' : 'new'}:/build" --rw "$out/${name}:/out"`, name);
    assert.equal(wf.split(`tools/ci-sandbox.sh --take "$out/${name}" ${name}.json watch/${name}.json`).length, 2, `${name} is taken once, from its own directory`);
  }
  assert.equal(wf.match(/--rw "\$out[^"]*:\/out"/g)?.length, 4, 'an output directory is mounted by more than its replay');
  assert.match(wf, /test -s watch\/confirm-next\.json/); // F3
  assert.match(wf, /test -s watch\/confirm-prev\.json/);
  const dl = /uses: actions\/download-artifact@\S+[^\n]*\n(?: {8}.*\n)+/.exec(wf)?.[0] ?? '';
  assert.match(dl, /path: artifact\n/); // F4
  for (const file of ['next', 'prev', 'confirm-prev', 'confirm-next']) assert.match(wf, new RegExp(`artifact/${file}\\.json`));
  assert.match(wf, /--state watch\/stored\.json/); // R2-2: run checks it is the previous commit's
  assert.match(wf, /\|\| s=unknown/); // F6
  assert.match(wf, /for n in \$\(node tools\/fixture-watch\.ts issues --prev watch\/prev\.json --next watch\/next\.json --fixtures fixtures\/oracle-candidates\)/); // #82
  assert.doesNotMatch(wf, /A change is rerun on both commits before it counts/); // #82: errors are listed without a rerun
  assert.match(wf, /--summary-out watch\/full\.md/); // R2-5/R3-6: the report job's own uncapped summary
  assert.doesNotMatch(wf, /actions\/cache/i); // #202: builds are no longer cached (supersedes R3-2)
  // #202: a failed build fails the step. Both commits build in one loop (#249), each in a sandbox whose script ends in
  // `|| { ...; exit 1; }`: under bash -e a failing `&&` list does not stop a script, so the tail is pinned; the sandbox's
  // nonzero exit then stops the step's own bash -e.
  assert.match(wf, /for side in new prev; do\n[\s\S]*?tools\/ci-sandbox\.sh --rw "\$RUNNER_TEMP\/builds\/\$side:\/build"[^\n]*\n\s*'js=\$\(tools\/build-codegraph\.sh "\$SHA" \/build \| tail -1\) && [^']*\[ -f "\$js" \] \|\| \{ [^}']*exit 1; \}'\n\s*done/);
  assert.deepEqual(buildSwallows(wf), []); // the build loop runs under bash -e
  // #253 G3: each of these lets a failed build through the step
  const loop = 'for side in new prev; do\n';
  for (const bad of [
    wf.replace(loop, loop + '            set +e\n'),
    wf.replace(loop, loop + '            set +o errexit\n'),
    wf.replace(/(exit 1; \}')\n(\s*done)/, '$1 || true\n$2'),
    wf.replace(/(exit 1; \}')\n(\s*done)/, '$1; true\n$2'),
    wf.replace('SHA=$SHA tools/ci-sandbox.sh --rw', 'if SHA=$SHA tools/ci-sandbox.sh --rw').replace(/(exit 1; \}')\n(\s*done)/, '$1; then :; fi\n$2'),
    // #253 round 2, H4: the loop's own exit caught, or bash -e off for the whole step
    wf.replace(/(exit 1; \}'\n\s*done)\n/, '$1 || true\n'),
    wf.replace(/(exit 1; \}'\n\s*done)\n/, '$1 | cat\n'),
    wf.replace(loop, '( ' + loop).replace(/(exit 1; \}'\n\s*done)\n/, '$1 ) &\n'),
    wf.replace("      - name: Build both commits (sandboxed)\n", "      - name: Build both commits (sandboxed)\n        continue-on-error: true\n"),
    wf.replace("      - name: Build both commits (sandboxed)\n", "      - name: Build both commits (sandboxed)\n        shell: bash {0}\n"),
  ]) { assert.notEqual(bad, wf); assert.ok(buildSwallows(bad).length > 0, `not caught:\n${bad.slice(bad.indexOf(loop), bad.indexOf(loop) + 600)}`); }
  assert.equal(wf.match(/node-version: \$\{\{ env\.NODE_VERSION \}\}/g)?.length, 2);
  assert.equal(wf.match(/(?:flips|issues) --prev watch\/prev\.json --next watch\/next\.json [^\n]*--fixtures fixtures\/oracle-candidates/g)?.length, 2); // R3-5: both reads of replay names are checked
  assert.equal(wf.match(/if \[ -f watch\/stored\.json \]; then args\+=\(--state watch\/stored\.json\); fi/g)?.length, 2); // R3-3
});
if (process.platform === 'linux') check('the fixture-watch build, replay and confirmation steps respect the sandbox handoffs (#259)', () => {
  const wf = fs.readFileSync(path.join(here, '..', '.github/workflows/fixture-watch.yml'), 'utf8');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-watch-workflow-'));
  const runner = path.join(tmp, 'runner');
  const bin = path.join(tmp, 'bin');
  const trace = path.join(tmp, 'trace');
  const repo = 'https://example.invalid/codegraph.git';
  try {
    for (const dir of ['bin', 'tools', 'watch']) fs.mkdirSync(path.join(tmp, dir));
    const [bash, mkdir, cp] = execFileSync('bash', ['-ec', 'printf "%s\\n" "$BASH"; type -P mkdir; type -P cp'],
      { encoding: 'utf8' }).trimEnd().split('\n');
    fs.symlinkSync(mkdir, path.join(bin, 'mkdir'));
    fs.symlinkSync(cp, path.join(bin, 'cp'));
    // Observe the expanded arguments without running the container scripts or contacting upstream.
    fs.writeFileSync(path.join(tmp, 'tools/ci-sandbox.sh'), `#!/bin/sh
set -eu
case "$1" in
  --rw)
    [ "$#" -eq 8 ] && [ "$3 $4 $5 $6 $7" = '--env SHA --env CODEGRAPH_REPO --' ] && [ -n "$8" ] || exit 2
    printf 'build %s %s %s\n' "$SHA" "$CODEGRAPH_REPO" "$2" >> "$TRACE"
    ;;
  --offline)
    [ "$2 $4 $6" = '--ro --rw --' ] && [ -n "$7" ] || exit 2
    printf 'replay %s %s' "$3" "$5" >> "$TRACE"
    out=\${5%:/out}
    shift 7
    for fixture do printf ' <%s>' "$fixture" >> "$TRACE"; done
    printf '\n' >> "$TRACE"
    printf '%s\n' "\${out##*/}" > "$out/\${out##*/}.json"
    ;;
  --stop)
    printf 'stop\n' >> "$TRACE"
    ;;
  --take)
    printf 'take %s %s %s\n' "$2" "$3" "$4" >> "$TRACE"
    cp "$2/$3" "$4"
    ;;
  *)
    printf 'unexpected sandbox command %s\n' "$*" >> "$TRACE"
    exit 2
    ;;
esac
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh
set -eu
[ "$1" = tools/fixture-watch.ts ] && [ "$2" = flips ] || exit 2
printf 'flips\n' >> "$TRACE"
printf '%s\n' 'issue-1' 'issue-2'
`, { mode: 0o755 });
    const run = (name: string) => {
      const step = wf.split('\n      - ').find((item) => item.startsWith(`name: ${name}\n`));
      const script = step?.match(/\n {8}run: \|\n((?: {10}[^\n]*(?:\n|$)|\n)+)/)?.[1];
      assert.ok(script, `no run block for ${name}`);
      const result = spawnSync(bash, ['-e', '-o', 'pipefail', '-s'], {
        cwd: tmp, input: script.replace(/^ {10}/gm, ''), encoding: 'utf8', timeout: 10_000,
        env: { HOME: tmp, PATH: bin, RUNNER_TEMP: runner, TRACE: trace, NEW: B, PREV: A, CODEGRAPH_REPO: repo },
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    };
    run('Build both commits (sandboxed)');
    run('Replay both, rerun the changes on both (sandboxed, offline)');

    const replay = (side: string, name: string, fixtures = '') =>
      `replay ${runner}/builds/${side}:/build ${runner}/watch-out/${name}:/out${fixtures}`;
    const take = (name: string) => `take ${runner}/watch-out/${name} ${name}.json watch/${name}.json`;
    const selected = ' <issue-1> <issue-2>';
    assert.deepEqual(fs.readFileSync(trace, 'utf8').trimEnd().split('\n'), [
      `build ${B} ${repo} ${runner}/builds/new:/build`, `build ${A} ${repo} ${runner}/builds/prev:/build`,
      replay('new', 'next'), replay('prev', 'prev'), 'stop', take('next'), take('prev'), 'flips',
      replay('new', 'confirm-next', selected), replay('prev', 'confirm-prev', selected), 'stop',
      take('confirm-next'), take('confirm-prev'),
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
// ---- PR watch: open upstream PRs, before merge (plan graph-assay-pr-watch.md) ----
const pctx = { prev: A, next: B, graphAssay: G, date: '2026-11-24', states: { 3447: 'open' } as Record<string, string> };
check('PR watch: a review draft for a PR that fixes a fixture, in the review-comment shape, pinned and lint-shaped', () => {
  const ch = diff([r('issue-3447', 'BROKEN', 'fromNew -calls-> route.go:Route::Path', 3447)], [r('issue-3447', 'FIXED', '', 3447)]);
  const d = reviewDraft(3454, ch, pctx);
  assert.match(d, /^Checked against the fixtures in \[graph-assay\]\(https:\/\/github\.com\/inth3shadows\/graph-assay\), which I maintain: this PR fixes the issue-3447 fixture \(#3447\)\./);
  assert.match(d, /\*\*The issue-3447 fixture is fixed\.\*\* Verified on head `bbbbbbbb` vs base `aaaaaaaa`: on base it reads BROKEN \(`fromNew -calls-> route\.go:Route::Path`\); on head none of its wrong edges remain and every right edge is there \(\[fixture\]\(/);
  assert.match(d, new RegExp(`tree/${G}/fixtures/oracle-candidates/issue-3447\\)`));
  assert.match(d, /The other fixtures read the same on head and base\./);
  assert.doesNotMatch(d, /\/home\//);
});
check('PR watch: a PR that breaks a fixture gets the failing case; an error-only change gets no draft', () => {
  const ch = diff([r('issue-9', 'FIXED', '', 9)], [r('issue-9', 'BROKEN', 'a -calls-> b', 9)]);
  assert.match(reviewDraft(1, ch, pctx), /this PR breaks the issue-9 fixture \(#9\)[\s\S]*\*\*The issue-9 fixture breaks\.\*\* Failing case \(verified on head `bbbbbbbb` vs base `aaaaaaaa`\): it reads FIXED on base and BROKEN on head: `a -calls-> b` \(\[fixture\]\(/);
  assert.equal(reviewDraft(1, diff([r('x', 'BROKEN', 'w', 9)], [r('x', 'ERROR', 'boom', 9)]), pctx), null);
});
check('PR watch: the PR section names the PR by number only (no upstream-written title), with a table and the draft', () => {
  const ch = diff([r('issue-3447', 'BROKEN', 'w', 3447)], [r('issue-3447', 'FIXED', '', 3447)]);
  const sec = prSection(3454, ch, pctx);
  assert.match(sec, /^#### `colbymchenry\/codegraph#3454` at `bbbbbbbb` \(merge base `aaaaaaaa`\)/);
  assert.match(sec, /\| issue-3447 \| `colbymchenry\/codegraph#3447` \(open\) \| BROKEN \| FIXED \| fixed \|/);
  assert.match(sec, /<details><summary>Draft review comment for <code>colbymchenry\/codegraph#3454<\/code><\/summary>/);
  assert.equal(prSection(3454, [], pctx), '');
});
check('PR watch: select PRs whose head moved since the last check, newest first, capped; state keeps open PRs only', () => {
  const prs = [{ number: 5, head: B, base: A }, { number: 4, head: A, base: A }, { number: 3, head: C, base: A }, { number: 2, head: B, base: A }];
  const state = { prs: { 4: { head: A, sig: '' }, 2: { head: A, sig: 'x' }, 99: { head: A, sig: '' } } };
  assert.deepEqual(prSelect(prs, state, 2).map((p) => p.number), [5, 3]);
  assert.throws(() => prSelect([{ number: 1, head: 'zz', base: A }], { prs: {} }, 5), /bad pr/);
  const next = prState(state, [5, 4, 3, 2], [{ number: 5, head: B, sig: 'k' }]);
  assert.deepEqual(next, { prs: { 2: { head: A, sig: 'x' }, 4: { head: A, sig: '' }, 5: { head: B, sig: 'k' } } });
});
check('PR watch: a PR naming a fixture\'s issue is selected first, even as a draft; other drafts are skipped', () => {
  const prs = [{ number: 9, head: B, base: A, draft: false, refs: [] }, { number: 8, head: B, base: A, draft: true, refs: [3665] },
    { number: 7, head: B, base: A, draft: true, refs: [1] }, { number: 6, head: B, base: A, draft: false, refs: [3443, 2] },
    { number: 5, head: B, base: A }];
  const watched = new Set([3665, 3443]);
  assert.deepEqual(prSelect(prs, { prs: {} }, 10, '2026-12-06', watched).map((p) => p.number), [8, 6, 9, 5]);
  assert.deepEqual(prSelect(prs, { prs: {} }, 2, '2026-12-06', watched).map((p) => p.number), [8, 6]);
  assert.deepEqual(prSelect(prs, { prs: {} }, 10).map((p) => p.number), [9, 6, 5]); // no fixtures: no draft
  assert.deepEqual(prSelect(prs, { prs: { 8: { head: B, sig: '' } } }, 10, '2026-12-06', watched).map((p) => p.number), [6, 9, 5]); // checked head
  assert.deepEqual(prSelect(prs, { prs: {} }, 1, '2026-12-06', watched)[0], { number: 8, head: B, base: A }); // draft and refs not passed on
  // #177 F1: a ref upstream text can produce but no issue has (0, a non-integer) is dropped, never fatal for the run.
  assert.deepEqual(prSelect([{ number: 1, head: B, base: A, draft: true, refs: [0, -1, 1.5, 'x' as any, 3665] }], { prs: {} }, 5, '2026-12-06', watched).map((p) => p.number), [1]);
  assert.deepEqual(prSelect([{ number: 1, head: B, base: A, refs: [0] }], { prs: {} }, 5).map((p) => p.number), [1]);
  assert.throws(() => prSelect([{ number: 1, head: B, base: A, refs: 3612 as any }], { prs: {} }, 5), /bad pr/);
  // #177 F11/F12: refs come from the PR's text here, not from the workflow's jq.
  const refCases: Array<[string, number[]]> = [
    ['#0 #000 /pull/0 #00000001', []], ['#99999999', []], ['#9999999 #10000000', [9999999]], ['', []],
    ['colbymchenry/codegraph#3612', [3612]], ['codegraph#3612', [3612]], ['CodeGraph#3612', [3612]],
    ['other/repo#3612', []], ['other/codegraph#3612', []], ['a#3612', []], ['../#3612', []],
    ['https://github.com/other/repo/issues/3612', []], ['HTTPS://GitHub.com/ColbyMcHenry/CodeGraph/issues/3613', [3613]],
    ['https://github.com/colbymchenry/codegraph/pull/3612#issuecomment-1', [3612]],
    ['(#3612)', [3612]], ['Fixes #3612.', [3612]], ['closes:#3612', [3612]], ['[#3615](x)', [3615]], ['`#3612`', [3612]],
    ['#3612,#3613 #3612', [3612, 3613]], ['#3612a', []], ['fix\n#3665', [3665]],
    // #177 F16: a list written with / or - keeps its later refs; an HTML entity is not a ref.
    ['Fixes #3600/#3612', [3600, 3612]], ['#3612-#3615', [3612, 3615]], ['x/#3612', []], ['a-#3612', []], ['&#3612;', []],
  ];
  for (const [t, want] of refCases) assert.deepEqual(prRefs(t.replace('\\n', '\n')), want, t);
  assert.deepEqual(prSelect([{ number: 9, head: B, base: A }, { number: 8, head: B, base: A, draft: true, text: 'fix(py): x\nFixes #3665' },
    { number: 7, head: B, base: A, draft: true, text: 'see #1' }], { prs: {} }, 5, '2026-12-06', watched).map((p) => p.number), [8, 9]);
  assert.deepEqual(prSelect([{ number: 8, head: B, base: A, draft: true, text: 'Fixes #3665' }], { prs: {} }, 5, '2026-12-06', watched), [{ number: 8, head: B, base: A }]); // F19: no text passed on
  assert.throws(() => prSelect([{ number: 1, head: B, base: A, text: 5 as any }], { prs: {} }, 5), (e: Error) => /bad pr/.test(e.message));
  assert.throws(() => prSelect([{ number: 1, head: 'zz', base: A, text: 'SECRET-UPSTREAM-TEXT' }], { prs: {} }, 5), (e: Error) => /bad pr/.test(e.message) && !e.message.includes('SECRET'));
  // #177 F2: a draft that a fixture pins by its own number (a pr-NNNN fixture) is ours too.
  assert.deepEqual(prSelect([{ number: 9, head: B, base: A }, { number: 2754, head: B, base: A, draft: true, refs: [] }], { prs: {} }, 5, '2026-12-06', new Set([2754])).map((p) => p.number), [2754, 9]);
  assert.throws(() => prSelect([{ number: 1, head: B, base: A, draft: 'no' as any }], { prs: {} }, 5), /bad pr/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-fx-'));
  for (const [n, issue] of [['issue-1', 3665], ['b', null]] as const) { fs.mkdirSync(path.join(dir, n)); fs.writeFileSync(path.join(dir, n, 'expect.json'), JSON.stringify({ issue, wrong: [], right: [] })); }
  fs.mkdirSync(path.join(dir, 'no-expect'));
  fs.mkdirSync(path.join(dir, 'broken')); fs.writeFileSync(path.join(dir, 'broken', 'expect.json'), '{"issue": 1,');
  assert.deepEqual([...fixtureIssues(dir)], [3665]); // a malformed expect.json is skipped, not fatal
  fs.rmSync(dir, { recursive: true });
});
check('PR watch: the signature ignores order and detail-free noise, so a PR is re-reported only when its result changes', () => {
  const a = diff([r('x', 'BROKEN', 'w'), r('y', 'FIXED')], [r('x', 'FIXED'), r('y', 'BROKEN', 'z')]);
  assert.equal(signature(a), signature([...a].reverse()));
  assert.notEqual(signature(a), signature(a.slice(0, 1)));
  assert.equal(signature([]), '');
});
check('PR watch command line: select, issues, report once per changed result, missing results left for the next run', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-prwatch-'));
  try {
    const fx = path.join(tmp, 'fixtures');
    for (const name of ['issue-1', 'issue-2']) { fs.mkdirSync(path.join(fx, name), { recursive: true }); fs.writeFileSync(path.join(fx, name, 'expect.json'), expectFor(name)); }
    const f = (name: string, v: any) => { const p = path.join(tmp, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v)); return p; };
    const o = (name: string) => path.join(tmp, name);
    const cli = (...a: string[]) => spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), ...a, '--fixtures', fx], { encoding: 'utf8' });
    const before = { results: [r('issue-1', 'BROKEN', 'w'), r('issue-2', 'FIXED', '', 2)] };
    const after = { results: [r('issue-1', 'FIXED'), r('issue-2', 'FIXED', '', 2)] };
    for (const [k, v] of Object.entries({ prev: before, next: after, 'confirm-prev': { results: [before.results[0]] }, 'confirm-next': { results: [after.results[0]] } })) f(`artifact/pr-5/${k}.json`, v);
    const prs = f('prs.json', [{ number: 5, head: B, base: A }, { number: 6, head: C, base: A }]);
    let p = spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), 'pr-select', '--prs', prs, '--cap', '1'], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(p.stdout), [{ number: 5, head: B, base: A }]);
    assert.equal(cli('pr-issues', '--prs', prs, '--dir', o('artifact')).stdout, '1\n');
    const report = (...extra: string[]) => cli('pr-report', '--prs', prs, '--dir', o('artifact'), '--graph-assay', G, '--open', f('open.json', [5, 6]), '--report-out', o('c.md'), '--state-out', o('s.json'), ...extra);
    p = report('--issue-states', f('st.json', { 1: 'open' }));
    assert.equal(p.status, 0, p.stderr); assert.match(p.stderr, /no complete results for #6/);
    const c = fs.readFileSync(o('c.md'), 'utf8');
    assert.match(c, /^### PR watch: 1 open PR\(s\) checked, 1 with a changed result/);
    assert.match(c, /#### `colbymchenry\/codegraph#5` at `bbbbbbbb` \(merge base `aaaaaaaa`\)[\s\S]*this PR fixes the issue-1 fixture \(#1\)/);
    const st = JSON.parse(fs.readFileSync(o('s.json'), 'utf8'));
    assert.deepEqual(Object.keys(st.prs), ['5', '6']); assert.equal(st.prs['5'].head, B); assert.equal(st.prs['6'].failed, 1); // P5: a failed PR is recorded for one retry
    fs.copyFileSync(o('s.json'), o('s0.json'));
    p = report('--state', o('s0.json'));
    assert.equal(p.status, 0, p.stderr); assert.equal(fs.readFileSync(o('c.md'), 'utf8'), ''); // same result: not reported again
    fs.rmSync(path.join(tmp, 'artifact/pr-5/confirm-next.json'));
    p = report(); assert.equal(p.status, 0); assert.equal(JSON.parse(fs.readFileSync(o('s.json'), 'utf8')).prs['5'].failed, 1); // reruns missing: failed, retried once
    assert.equal(cli('pr-report', '--prs', f('bad.json', [{ number: 1, head: 'x', base: A }]), '--dir', o('artifact'), '--graph-assay', G, '--open', o('open.json'), '--report-out', o('x'), '--state-out', o('y')).status, 2);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('PR watch workflow: upstream code runs only in the read-only replay job; the report job reads four files per PR; its own state branch; no PR title rendered', () => {
  const wf = fs.readFileSync(path.join(here, '..', '.github/workflows/pr-watch.yml'), 'utf8');
  const jobs = wf.split(/\n  (?=select:|replay:|report:)/);
  const [select, replay, report] = ['select:', 'replay:', 'report:'].map((k) => jobs.find((j) => j.startsWith(k)) ?? '');
  assert.match(replay, /permissions:\n {6}contents: read\n/);
  assert.match(select, /permissions:\n {6}contents: read\n/);
  assert.match(report, /contents: write/);
  assert.doesNotMatch(report, /build-codegraph|replay\.mts/); // the write job never builds or runs upstream code
  assert.doesNotMatch(select, /build-codegraph|replay\.mts/);
  assert.match(wf, /pr-watch-state/); assert.doesNotMatch(wf, /watch-state\b(?<!pr-watch-state)/);
  // Upstream-written text never reaches our comment: the PR title and body are read only in `select`, into its own
  // sel/prs.json as `text`; pr-select reads numbers from it (prRefs) and passes on only {number, head, base}.
  // Any jq read of a title or body: `.title`, `.["body"]`, or the `{number, title}` shorthand (#177 F9).
  const readsText = /\.(title|body)\b|\[\s*"(title|body)"\s*\]|[{,]\s*(title|body)\s*[,}]/;
  for (const bad of ['{number, title}', '{title, number}', '.["body"]', '.title', 'x: .body']) assert.match(bad, readsText, bad);
  for (const ok of ['--body-file rep/report.md', '--title "PR watch"', 'title and body']) assert.doesNotMatch(ok, readsText, ok);
  const textLines = wf.split('\n').filter((l) => readsText.test(l));
  assert.equal(textLines.length, 1, textLines.join('\n'));
  assert.ok(select.includes(textLines[0]));
  assert.match(textLines[0], /, text: \(\(\.title \/\/ ""\) \+ "\\n" \+ \(\.body \/\/ ""\)\)\}' \| node -e '$/);
  assert.match(select, /pr-select --prs sel\/prs\.json [^\n]*--fixtures fixtures\/oracle-candidates[^\n]*> sel\/candidates\.json/);
  // #177 F19: the text never reaches the replay or report jobs, nor the merge-base loop's log lines.
  assert.doesNotMatch(replay + report, /\btext\b/);
  for (const l of select.split('\n').filter((x) => x.includes('console.error'))) assert.doesNotMatch(l, /\btext\b|p\.title|p\.body/, l);
  // #177 F15: errored merge-base lookups (up to 60 s each) are bounded by a fixed number, not by the cap, and the
  // select job's timeout covers them.
  assert.match(select, /const ERR_CAP=6;/);
  assert.match(select, /if \(errored\.length >= Math\.min\(cap, ERR_CAP\)\)/);
  assert.match(select, /^ {4}timeout-minutes: 25$/m);
  // gh's jq is gojq (Go RE2): no lookaround, so a regex in a --jq filter fails every run (#177 F11).
  assert.doesNotMatch(wf, /\(\?<?[!=]/);
  // P1: a job that runs PR code never saves a cache (a fork could plant a build the fixture watch then restores).
  assert.doesNotMatch(wf, /uses: actions\/cache@/);
  assert.match(select, /console\.error\(`skipping #\$\{p\.number\}: no merge base/); // P4: one PR's failed compare skips that PR only
  assert.match(report, /pr-watch-state changed since this run picked its PRs/); // P13
  // Q1/Q2: PR-head code runs only in a locked-down container; the runner itself only builds and runs the merge base.
  assert.match(replay, /docker run --rm --user "\$\(id -u\):\$\(id -g\)" --cap-drop ALL --security-opt no-new-privileges/);
  assert.match(replay, /-v "\$PWD:\/ga:ro"/);
  assert.doesNotMatch(wf, /--privileged|docker\.sock|--pid=host|--network[= ]host|--cap-add/);
  assert.doesNotMatch(replay, /HEAD_JS|BASE_JS/); // no host-side build or replay of either side
  // R1: the merge base is scored in the same container image and options as the head.
  assert.match(replay, /sandbox base '[^']*tools\/build-codegraph\.sh "\$SHA" \/build/);
  assert.match(replay, /sandbox head '[^']*tools\/build-codegraph\.sh "\$SHA" \/build/);
  // R2: a sandbox output is taken only if it is a regular file, not a symlink, and of sane size.
  assert.match(replay, /take\(\) \{ \[ -f "\$1" \] && \[ ! -L "\$1" \] && \[ "\$\(stat -c %s "\$1"\)" -lt 50000000 \]/);
  assert.doesNotMatch(replay, /\bcp "\$head_out|\bcp "\$base_out/);
  // R3: only a definite 404/422 counts as a failed check; any other API error stops the loop, unrecorded.
  assert.match(select, /if \(\/HTTP \(404\|422\)\/\.test\(msg\)\)/);
  // S3: an unclear API error leaves that PR for a later run and moves on; only several in a row stop the lookups.
  assert.match(select, /left for a later run/);
  assert.match(select, /if \(\+\+errs >= 3\)/);
  assert.match(select, /skip limit reached/); // S5
  // S2: every value the container needs is passed with its value, not forwarded from an unexported shell variable.
  assert.match(replay, /-e SHA="\$SHA"/);
  assert.doesNotMatch(replay, /-e SHA( |\\)/);
  // S4: no cache at all in the PR watch: both sides are built in the container, every run.
  assert.doesNotMatch(wf, /actions\/cache/);
  assert.match(replay, /sandbox head 'git clone -q --filter=blob:none "\$CODEGRAPH_REPO" \/build\n\s+git -C \/build fetch -q origin "pull\/\$N\/head"/); // fork heads, fetched in the sandbox
  assert.match(wf, /^defaults:\n  run:\n    shell: bash/m); // Q3: pipefail
  assert.match(report, /if: \$\{\{ !cancelled\(\) && /); // Q5
  assert.match(report, /pr-issues [^\n]* > rep\/issues\.txt/); // Q6
  assert.match(select, /dry run: no PR could be checked/); // Q7
  assert.match(report, /--skipped rep\/skipped\.json/); // Q4
});
// ---- PR #85 review round 1 (.review/pr-85.md) ----
check('P3: reports never write an upstream reference GitHub would turn into a cross-reference on the upstream timeline', () => {
  const ch = diff([r('issue-3447', 'BROKEN', 'w', 3447)], [r('issue-3447', 'FIXED', '', 3447)]);
  const outside = (md: string) => md.replace(/````markdown[\s\S]*?````/g, ''); // a fenced draft is inert until a person pastes it
  for (const md of [report(ch, pctx), prSection(3454, ch, pctx)]) {
    const bare = outside(md).replace(/`[^`]*`/g, '').replace(/<code>[\s\S]*?<\/code>/g, '');
    assert.doesNotMatch(bare, /colbymchenry\/codegraph#\d/, md);
    assert.doesNotMatch(bare, /github\.com\/colbymchenry\/codegraph\/(issues|pull)\//, md);
  }
});
check('P2: the PR draft claims nothing about fixtures it does not cover; the section names them for a person', () => {
  const ch = diff([r('issue-3447', 'BROKEN', 'w', 3447), r('b', 'FIXED', '', 3035)], [r('issue-3447', 'FIXED', '', 3447), r('b', 'ERROR', 'boom', 3035)]);
  const d = reviewDraft(1, ch, pctx);
  assert.doesNotMatch(d, /The other fixtures read the same/);
  assert.match(prSection(1, ch, pctx), /Not in the draft, check by hand before posting: b\./);
  const only = diff([r('issue-3447', 'BROKEN', 'w', 3447)], [r('issue-3447', 'FIXED', '', 3447)]);
  assert.match(reviewDraft(1, only, pctx), /The other fixtures read the same on head and base\./);
});
check('P9: an empty base detail adds no empty code span to the draft', () => {
  const d = reviewDraft(1, diff([r('issue-3447', 'CHANGED', '', 3447)], [r('issue-3447', 'FIXED', '', 3447)]), pctx);
  assert.doesNotMatch(d, /``/);
});
check('P5/P10/P11/P12: select retries a failed head once, dedupes, refuses a bad cap or a bad stored state', () => {
  const prs = [{ number: 5, head: B, base: A }, { number: 5, head: C, base: A }, { number: 4, head: B, base: A }];
  assert.deepEqual(prSelect(prs, { prs: {} }, 6).map((p) => p.number), [5, 4]);
  assert.deepEqual(prSelect([{ number: 4, head: B, base: A }], { prs: { 4: { head: B, sig: '', failed: 1 } } }, 6).length, 1);
  assert.deepEqual(prSelect([{ number: 4, head: B, base: A }], { prs: { 4: { head: B, sig: '', failed: 2 } } }, 6).length, 0);
  assert.throws(() => prSelect(prs, { prs: {} }, NaN), /bad cap/);
  assert.throws(() => prSelect(prs, { prs: [] } as any, 6), /bad pr state/);
  assert.throws(() => prSelect(prs, { prs: { 4: { head: 'main', sig: '' } } }, 6), /bad pr state/);
  const st = prState({ prs: { 4: { head: A, sig: 'old' } } }, [4, 5], [], [{ number: 4, head: B }, { number: 5, head: B }]);
  assert.deepEqual(st.prs['4'], { head: B, sig: 'old', failed: 1 });
  assert.deepEqual(prState(st, [4], [], [{ number: 4, head: B }]).prs['4'], { head: B, sig: 'old', failed: 2 });
});
check('P6/P7/P8: a bad artifact fails only its PR; a reverted result is reported once; a section cut for size is re-reported later', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-prwatch2-'));
  try {
    const fx = path.join(tmp, 'fixtures');
    for (const name of ['issue-1', 'issue-2']) { fs.mkdirSync(path.join(fx, name), { recursive: true }); fs.writeFileSync(path.join(fx, name, 'expect.json'), expectFor(name)); }
    const f = (name: string, v: any) => { const p = path.join(tmp, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v)); return p; };
    const o = (name: string) => path.join(tmp, name);
    const cli = (...a: string[]) => spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), ...a, '--fixtures', fx], { encoding: 'utf8' });
    const same = { results: [r('issue-1', 'BROKEN', 'w'), r('issue-2', 'FIXED', '', 2)] };
    f('artifact/pr-5/prev.json', same); f('artifact/pr-5/next.json', same);
    f('artifact/pr-6/prev.json', same); f('artifact/pr-6/next.json', { results: [r('issue-1', 'PWNED')] });
    const prs = f('prs.json', [{ number: 5, head: B, base: A }, { number: 6, head: C, base: A }]);
    const st = f('st.json', { prs: { 5: { head: A, sig: 'issue-1:fixed:FIXED:' } } });
    const p = cli('pr-report', '--prs', prs, '--dir', o('artifact'), '--graph-assay', G, '--open', f('open.json', [5, 6]), '--state', st, '--report-out', o('c.md'), '--state-out', o('s.json'));
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stderr, /#6/);
    const c = fs.readFileSync(o('c.md'), 'utf8');
    assert.match(c, /`colbymchenry\/codegraph#5` at `bbbbbbbb`[\s\S]*no longer changes any fixture/);
    const s2 = JSON.parse(fs.readFileSync(o('s.json'), 'utf8'));
    assert.deepEqual(s2.prs['5'], { head: B, sig: '' }); assert.equal(s2.prs['6'].failed, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  // P8: a PR section left out of the comment for size is not recorded, so the next run reports it.
  const t2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-prwatch3-'));
  try {
    const fx = path.join(t2, 'fixtures');
    const names = Array.from({ length: 40 }, (_, k) => `f-${k}`);
    for (const name of names) { fs.mkdirSync(path.join(fx, name), { recursive: true }); fs.writeFileSync(path.join(fx, name, 'expect.json'), expectFor(name)); }
    const w = (rel: string, v: any) => { const q = path.join(t2, rel); fs.mkdirSync(path.dirname(q), { recursive: true }); fs.writeFileSync(q, JSON.stringify(v)); return q; };
    const side = (d: string) => ({ results: names.map((nm, k) => r(nm, 'BROKEN', `${d}${k}`.padEnd(480, d), 100 + k)) });
    for (const n of [7, 8]) { w(`artifact/pr-${n}/prev.json`, side('x')); w(`artifact/pr-${n}/next.json`, side('y')); w(`artifact/pr-${n}/confirm-prev.json`, side('x')); w(`artifact/pr-${n}/confirm-next.json`, side('y')); }
    const q = spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), 'pr-report', '--prs', w('prs.json', [{ number: 7, head: B, base: A }, { number: 8, head: C, base: A }]),
      '--dir', path.join(t2, 'artifact'), '--graph-assay', G, '--open', w('open.json', [7, 8]), '--fixtures', fx, '--report-out', path.join(t2, 'c.md'), '--state-out', path.join(t2, 's.json')], { encoding: 'utf8' });
    assert.equal(q.status, 0, q.stderr);
    const c = fs.readFileSync(path.join(t2, 'c.md'), 'utf8');
    assert.ok(c.length <= LIMIT, String(c.length));
    assert.match(c, /1 more PR section\(s\) left for the next run/);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(t2, 's.json'), 'utf8')).prs), ['7']); // #8 not recorded: reported next run
  } finally { fs.rmSync(t2, { recursive: true, force: true }); }
});
// ---- PR #85 review round 2 ----
check('Q4/Q8/Q9: PRs skipped by select are recorded as failed; the header counts every changed PR; sections that fit are kept', () => {
  const t3 = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-prwatch4-'));
  try {
    const fx = path.join(t3, 'fixtures');
    const names = Array.from({ length: 70 }, (_, k) => `f-${k}`);
    for (const name of names) { fs.mkdirSync(path.join(fx, name), { recursive: true }); fs.writeFileSync(path.join(fx, name, 'expect.json'), expectFor(name)); }
    const w = (rel: string, v: any) => { const q = path.join(t3, rel); fs.mkdirSync(path.dirname(q), { recursive: true }); fs.writeFileSync(q, JSON.stringify(v)); return q; };
    const side = (d: string, n: number) => ({ results: names.map((nm, k) => r(nm, 'BROKEN', k < n ? `${d}${k}`.padEnd(480, d) : 'same', 100 + k)) });
    // #7: one section too large for any comment; #8: small; #9: small.
    const put = (pr: number, n: number) => { for (const [f, v] of [['prev', side('x', n)], ['next', side('y', n)], ['confirm-prev', side('x', n)], ['confirm-next', side('y', n)]] as const) w(`artifact/pr-${pr}/${f}.json`, v); };
    put(7, 70); put(8, 1); put(9, 1);
    const q = spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), 'pr-report', '--prs', w('prs.json', [{ number: 7, head: B, base: A }, { number: 8, head: C, base: A }, { number: 9, head: G, base: A }]),
      '--skipped', w('skipped.json', [{ number: 11, head: B }]),
      '--dir', path.join(t3, 'artifact'), '--graph-assay', G, '--open', w('open.json', [7, 8, 9, 11]), '--fixtures', fx, '--report-out', path.join(t3, 'c.md'), '--state-out', path.join(t3, 's.json')], { encoding: 'utf8' });
    assert.equal(q.status, 0, q.stderr);
    const c = fs.readFileSync(path.join(t3, 'c.md'), 'utf8');
    assert.ok(c.length <= LIMIT);
    assert.match(c, /^### PR watch: 3 open PR\(s\) checked, 3 with a changed result/); // Q8
    assert.match(c, /`colbymchenry\/codegraph#8` at/); assert.match(c, /`colbymchenry\/codegraph#9` at/); // Q9: small sections still shown
    assert.match(c, /Too large for a comment[^\n]*`colbymchenry\/codegraph#7`/);
    const st = JSON.parse(fs.readFileSync(path.join(t3, 's.json'), 'utf8')).prs;
    assert.deepEqual(Object.keys(st), ['7', '8', '9', '11']);
    assert.deepEqual(st['11'], { head: B, sig: '', failed: 1 }); // Q4
  } finally { fs.rmSync(t3, { recursive: true, force: true }); }
});
// A node -e or sandbox script ends early when an apostrophe inside it closes the quote. Bash can still parse the
// result when the apostrophes come in pairs (two scripts merge), so the check is on what follows the closing quote:
// only shell arguments (plain words or double-quoted strings) and shell operators may, never more script (PR #88
// review, T2, R2-7). Blind spot: an apostrophe followed by plain words to the end of its line, closed on a later
// line, still passes; bash -n below catches it unless the apostrophes pair up.
const earlyEnds = (wf: string) => [...wf.matchAll(/(?:node -e|sandbox(?: --offline)? (?:base|head)) '([^']*)'([^\n]*)/g)]
  .filter((m) => !/^(\s*(2>&1|&&|\|\||>>?|[|;)])|\s+("[^"'`]*"|[\w./$-]+))*\s*$/.test(m[2])).map((m) => `...${m[1].slice(-60)}'${m[2].slice(0, 40)}`);
check('every node -e and sandbox script in the workflows is one single-quoted shell word (an apostrophe inside would end it early)', () => {
  assert.equal(earlyEnds("sandbox --offline head 'echo the PRs' heads and the PRs' tails'\n").length, 1); // a pair: bash -n passes this
  assert.equal(earlyEnds("x=$(node -e 'a(); // don't\n b(); // won't\n')\n").length, 1);
  assert.equal(earlyEnds("node -e 'a()' rep/x.json \"$n\"\nsandbox base 'b' \"${flips[@]}\"\n").length, 0);
  assert.equal(earlyEnds("x=$(node -e 'a()')\nnode -e 'b()' > out.json 2>&1 && echo ok\nnode -e 'c()' | sort; true\n").length, 0); // R2-7
  assert.equal(earlyEnds("x=$(node -e 'a(); // don't')\n").length, 1);
  for (const name of ['fixture-watch', 'pr-watch']) {
    const wf = fs.readFileSync(path.join(here, '..', `.github/workflows/${name}.yml`), 'utf8');
    assert.ok(wf.match(/node -e '/g)!.length >= 1);
    assert.deepEqual(earlyEnds(wf), [], `${name}.yml: a script ends early (an apostrophe in it?)`);
  }
  assert.equal(fs.readFileSync(path.join(here, '..', '.github/workflows/pr-watch.yml'), 'utf8').match(/sandbox(?: --offline)? (?:base|head) '/g)?.length, 6);
});
// ---- #87: follow-ups from the PR watch's last review round ----
check('#87: issue numbers come from this checkout\'s expect.json, never from a replay row', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-87-'));
  try {
    fs.mkdirSync(path.join(tmp, 'issue-3447')); fs.writeFileSync(path.join(tmp, 'issue-3447', 'expect.json'), JSON.stringify({ issue: 3447 }));
    fs.mkdirSync(path.join(tmp, 'unfiled')); fs.writeFileSync(path.join(tmp, 'unfiled', 'expect.json'), JSON.stringify({ issue: null }));
    assert.deepEqual(withIssues([r('issue-3447', 'FIXED', '', 1234), r('unfiled', 'FIXED', '', 99)], tmp).map((x) => x.issue), [3447, null]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('#87: the signature ignores detail text except for wrong-edge changes', () => {
  const e1 = diff([r('a', 'BROKEN', 'w')], [r('a', 'ERROR', 'boom /tmp/cg-replay-AAA')]);
  const e2 = diff([r('a', 'BROKEN', 'w')], [r('a', 'ERROR', 'boom /tmp/cg-replay-BBB')]);
  assert.equal(signature(e1), signature(e2));
  const g1 = diff([r('a', 'BROKEN', 'x')], [r('a', 'BROKEN', 'y')]); const g2 = diff([r('a', 'BROKEN', 'x')], [r('a', 'BROKEN', 'z')]);
  assert.notEqual(signature(g1), signature(g2));
});
check('#87: "the other fixtures read the same" only when every fixture was scored on both sides', () => {
  const ch = diff([r('issue-3447', 'BROKEN', 'w', 3447)], [r('issue-3447', 'FIXED', '', 3447)]);
  assert.match(reviewDraft(1, ch, pctx, true), /The other fixtures read the same/);
  assert.doesNotMatch(reviewDraft(1, ch, pctx, false), /The other fixtures read the same/);
  assert.match(reviewDraft(1, ch, pctx, false), /Not every fixture could be scored on both sides/);
});
check('#87/R2-2: a PR whose merge-base lookup keeps failing with an unclear error is set aside after 3 runs on the same head, for 7 days after the last strike', () => {
  const E = [{ number: 4, head: B }];
  let st = prState({ prs: {} }, [4], [], [], E, '2026-11-01');
  assert.deepEqual(st.prs['4'], { head: B, sig: '', errored: 1, erroredAt: '2026-11-01' });
  assert.equal(prSelect([{ number: 4, head: B, base: A }], st, 6, '2026-11-02').length, 1); // retried while under 3
  st = prState(st, [4], [], [], E, '2026-11-02'); st = prState(st, [4], [], [], E, '2026-11-03');
  assert.deepEqual(st.prs['4'], { head: B, sig: '', errored: 3, erroredAt: '2026-11-03' });
  assert.equal(prSelect([{ number: 4, head: B, base: A }], st, 6, '2026-11-09').length, 0); // set aside
  assert.equal(prSelect([{ number: 4, head: C, base: A }], st, 6, '2026-11-09').length, 1); // a new head is tried again
  assert.equal(prSelect([{ number: 4, head: B, base: A }], st, 6, '2026-11-10').length, 1); // 7 days on: tried once more
  st = prState(st, [4], [], [], E, '2026-11-10');
  assert.deepEqual(st.prs['4'], { head: B, sig: '', errored: 4, erroredAt: '2026-11-10' });
  assert.equal(prSelect([{ number: 4, head: B, base: A }], st, 6, '2026-11-16').length, 0); // and set aside another 7 days
  // A strike carries its date; a bad or missing one is refused.
  assert.throws(() => prStateOf({ prs: { 4: { head: B, sig: '', errored: 1 } } }), /bad pr state entry 4/);
  assert.throws(() => prStateOf({ prs: { 4: { head: B, sig: '', errored: 1, erroredAt: '11/03/2026' } } }), /bad pr state entry 4/);
  assert.throws(() => prStateOf({ prs: { 4: { head: B, sig: '', erroredAt: '2026-11-03' } } }), /bad pr state entry 4/);
  assert.throws(() => prSelect([], { prs: {} }, 6, 'today'), /bad date/);
});
check('#87: every run: block in both watch workflows parses as bash (bash -n)', () => {
  for (const name of ['fixture-watch', 'pr-watch']) {
    const lines = fs.readFileSync(path.join(here, '..', `.github/workflows/${name}.yml`), 'utf8').split('\n');
    let blocks = 0;
    for (let i = 0; i < lines.length; i++) {
      // Every form of run: (block, chomped, after a list dash, one line) is checked; a folded one is refused (T2).
      const m = /^\s*(?:- )?run:(.*)$/.exec(lines[i]); if (!m) continue;
      const v = m[1].trim(); if (!v) continue; // defaults: run: (a mapping, not a script)
      assert.doesNotMatch(v, /^>/, `${name}.yml line ${i + 1}: write run blocks with |, so this check reads them as bash`);
      const body: string[] = []; let indent = -1;
      if (/^\|[-+]?$/.test(v)) for (let k = i + 1; k < lines.length; k++) {
        const l = lines[k]; if (!l.trim()) { body.push(''); continue; }
        const ind = l.length - l.trimStart().length; if (indent < 0) indent = ind; if (ind < indent) break; body.push(l.slice(indent));
      }
      else body.push(v);
      blocks++;
      const script = body.join('\n').replace(/\$\{\{[^}]*\}\}/g, 'X');
      try { execFileSync('bash', ['-n'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch (e: any) { assert.fail(`${name}.yml run block at line ${i + 1} does not parse: ${String(e.stderr)}`); }
    }
    assert.ok(blocks >= 7, `${name}.yml: only ${blocks} run blocks found`);
  }
});
// ---- PR #88 review round 1 ----
check('T1/T3: pr-report: an unclear-error strike counts once a day and is dated; issues come from expect.json; scored-on-both-sides is wired', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-88-'));
  try {
    const fx = path.join(tmp, 'fixtures');
    for (const name of ['issue-1', 'issue-2']) { fs.mkdirSync(path.join(fx, name), { recursive: true }); fs.writeFileSync(path.join(fx, name, 'expect.json'), expectFor(name)); }
    const f = (name: string, v: any) => { const p = path.join(tmp, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v)); return p; };
    const o = (name: string) => path.join(tmp, name);
    const report = (prs: any[], ...extra: string[]) => spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), 'pr-report', '--prs', f('prs.json', prs), '--dir', o('artifact'),
      '--graph-assay', G, '--open', f('open.json', [4, 5, 11]), '--fixtures', fx, '--report-out', o('c.md'), '--state-out', o('s.json'), ...extra], { encoding: 'utf8' });
    const prior = f('prior.json', { prs: { 4: { head: B, sig: '', errored: 2, erroredAt: '2026-11-20' } } });
    const errored = f('errored.json', [{ number: 4, head: B }]);
    // R2-2 (design A): an unclear error always strikes, also when it was the run's only lookup; the strike is dated.
    let p = report([], '--state', prior, '--errored', errored, '--skipped', f('none.json', []), '--date', '2026-11-24');
    assert.equal(p.status, 0, p.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(o('s.json'), 'utf8')).prs['4'], { head: B, sig: '', errored: 3, erroredAt: '2026-11-24' });
    // R2-3: a set-aside PR is named in the job summary too, not only the log.
    p = report([], '--state', prior, '--errored', errored, '--date', '2026-11-24', '--summary-out', o('sum.md'));
    assert.equal(p.status, 0, p.stderr);
    assert.match(fs.readFileSync(o('sum.md'), 'utf8'), /Set aside after 3 unclear merge-base lookup errors, one a day, on the same head; each is tried again on the day shown, or as soon as its head moves: `colbymchenry\/codegraph#4` \(2026-12-01\)/);
    // GitHub answered with a merge base: the strike counts, and the picked PR's rows are read.
    // The replay rows claim issue 999 (a forged head): the report names #1, from this checkout's expect.json.
    // issue-2 errors on both sides: the draft does not claim the other fixtures read the same.
    f('artifact/pr-5/prev.json', { results: [r('issue-1', 'BROKEN', 'w', 999), r('issue-2', 'ERROR', 'boom', 2)] });
    f('artifact/pr-5/next.json', { results: [r('issue-1', 'FIXED', '', 999), r('issue-2', 'ERROR', 'boom', 2)] });
    f('artifact/pr-5/confirm-prev.json', { results: [r('issue-1', 'BROKEN', 'w', 999)] });
    f('artifact/pr-5/confirm-next.json', { results: [r('issue-1', 'FIXED', '', 999)] });
    p = report([{ number: 5, head: C, base: A }], '--state', prior, '--errored', errored, '--date', '2026-11-24');
    assert.equal(p.status, 0, p.stderr);
    assert.equal(JSON.parse(fs.readFileSync(o('s.json'), 'utf8')).prs['4'].errored, 3);
    let c = fs.readFileSync(o('c.md'), 'utf8');
    assert.match(c, /this PR fixes the issue-1 fixture \(#1\)/); assert.doesNotMatch(c, /999/);
    assert.match(c, /Not every fixture could be scored on both sides/); assert.doesNotMatch(c, /The other fixtures read the same/);
    // A fixture missing from one side: also not "the other fixtures read the same".
    f('artifact/pr-5/prev.json', { results: [r('issue-1', 'BROKEN', 'w'), r('issue-2', 'FIXED', '', 2)] });
    f('artifact/pr-5/next.json', { results: [r('issue-1', 'FIXED')] });
    p = report([{ number: 5, head: C, base: A }], '--date', '2026-11-24');
    assert.equal(p.status, 0, p.stderr);
    c = fs.readFileSync(o('c.md'), 'utf8');
    assert.match(c, /Not every fixture could be scored on both sides/); assert.doesNotMatch(c, /The other fixtures read the same/);
    // The fixture watch's run takes issue numbers from expect.json too, never from the rows.
    const forged = (v: string, d = '') => f(`run-${v}.json`, { results: [r('issue-1', v, d, 999)] });
    p = spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), 'run', '--prev', forged('BROKEN', 'w'), '--prev-sha', A, '--next', forged('FIXED'), '--sha', B, '--graph-assay', G,
      '--confirm-prev', forged('BROKEN', 'w'), '--confirm-next', forged('FIXED'), '--fixtures', fx, '--state-out', o('rs.json'), '--report-out', o('rm.md')], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
    c = fs.readFileSync(o('rm.md'), 'utf8');
    assert.match(c, /`colbymchenry\/codegraph#1`/); assert.doesNotMatch(c, /999/);
    // T4: flips --issues and issues read expect.json as well.
    const cli = (...a: string[]) => spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), ...a, '--fixtures', fx], { encoding: 'utf8' });
    assert.equal(cli('flips', '--prev', forged('BROKEN', 'w'), '--next', forged('FIXED'), '--issues').stdout, '1\n');
    assert.equal(cli('issues', '--prev', forged('BROKEN', 'w'), '--next', forged('FIXED')).stdout, '1\n');
    // T6: a fixture of this checkout missing from both sides: not every fixture was scored.
    for (const k of ['prev', 'confirm-prev']) f(`artifact/pr-5/${k}.json`, { results: [r('issue-1', 'BROKEN', 'w')] });
    for (const k of ['next', 'confirm-next']) f(`artifact/pr-5/${k}.json`, { results: [r('issue-1', 'FIXED')] });
    p = report([{ number: 5, head: C, base: A }], '--date', '2026-11-24');
    assert.equal(p.status, 0, p.stderr);
    assert.match(fs.readFileSync(o('c.md'), 'utf8'), /Not every fixture could be scored on both sides/);
    // T5: a reverted result where not every fixture was scored says so; T8: the log names errored and set-aside PRs.
    f('artifact/pr-5/next.json', { results: [r('issue-1', 'BROKEN', 'w')] });
    p = report([{ number: 5, head: C, base: A }], '--state', f('was.json', { prs: { 4: { head: B, sig: '', errored: 2, erroredAt: '2026-11-20' }, 5: { head: A, sig: 'issue-1:fixed:FIXED' } } }), '--errored', errored, '--date', '2026-11-24');
    assert.equal(p.status, 0, p.stderr);
    assert.match(fs.readFileSync(o('c.md'), 'utf8'), /no longer changes any fixture that could be scored on both sides \(some could not/);
    assert.match(p.stdout, /1 errored; set aside until a new head or the day shown: #4 \(2026-12-01\)/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('R2-1/R2-6: the select job\'s merge-base lookups, run against a fake gh: only a rate limit stops a run without a strike; errored lookups are capped', () => {
  const wf = fs.readFileSync(path.join(here, '..', '.github/workflows/pr-watch.yml'), 'utf8');
  const m = /CAP_N="\$cap" node -e '([^']*)'\n/.exec(wf); assert.ok(m, 'select lookup script not found');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-select-'));
  try {
    const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin); fs.mkdirSync(path.join(tmp, 'sel'));
    // The fake answers by head sha: the behavior is the head's first character.
    fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh
h=\${2##*...}; case "\${h%%\\?*}" in
  o*) echo ${A}; exit 0;;
  n*) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
  f*) echo "gh: Repository access blocked (HTTP 403)" >&2; exit 1;;
  r*) echo "gh: API rate limit exceeded for user ID 1. (HTTP 403)" >&2; exit 1;;
  t*) echo "gh: Too Many Requests (HTTP 429)" >&2; exit 1;;
  *) echo "gh: Bad Gateway (HTTP 502)" >&2; exit 1;;
esac
`, { mode: 0o755 });
    const run = (kinds: string, cap = 6) => {
      const cands = [...kinds].map((k, i) => ({ number: i + 1, head: (k + String(i).padStart(2, '0')).padEnd(40, '0'), base: A }));
      fs.writeFileSync(path.join(tmp, 'sel', 'candidates.json'), JSON.stringify(cands));
      const q = spawnSync(process.execPath, ['-e', m[1]], { cwd: tmp, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, UPSTREAM: 'o/r', CAP_N: String(cap) } });
      assert.equal(q.status, 0, q.stderr);
      const out = (n: string) => JSON.parse(fs.readFileSync(path.join(tmp, 'sel', `${n}.json`), 'utf8')).map((x: any) => x.number);
      return { ok: out('picked'), skipped: out('skipped'), errored: out('errored') };
    };
    assert.deepEqual(run('foo'), { ok: [2, 3], skipped: [], errored: [1] }); // a blocked PR's 403: errored, the queue goes on
    assert.deepEqual(run('orxo'), { ok: [1], skipped: [], errored: [] }); // a rate limit: stop, no strike
    assert.deepEqual(run('otxo'), { ok: [1], skipped: [], errored: [] }); // 429 the same
    assert.deepEqual(run('xxxo'), { ok: [], skipped: [], errored: [1, 2, 3] }); // 3 in a row: stop
    assert.deepEqual(run('xnxnxnxno', 3), { ok: [], skipped: [2, 4], errored: [1, 3, 5] }); // errored capped per run: 404s between them reset the in-a-row count, not this
    assert.deepEqual(run('nxo'), { ok: [3], skipped: [1], errored: [2] });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('#87: workflow: replay containers have no network; isolation fallback is explicit; dry runs have their own concurrency group; links pin the PR head; image by digest; compare has a timeout; errors reset on a definite answer', () => {
  const wf = fs.readFileSync(path.join(here, '..', '.github/workflows/pr-watch.yml'), 'utf8');
  assert.match(wf, /--network none/);
  assert.match(wf, /GRAPH_ASSAY_ISOLATION=none/);
  assert.match(wf, /format\('dry-\{0\}', inputs\.pr\)/);
  assert.match(wf, /github\.event\.pull_request\.head\.sha \|\| github\.sha/);
  assert.match(wf, /SANDBOX_IMAGE: node:22\.23\.2-bookworm@sha256:[0-9a-f]{64}/);
  assert.match(wf, /timeout: 60000/);
  assert.match(wf, /errs=0; continue;/);
  assert.match(wf, /--errored rep\/errored\.json/);
  assert.doesNotMatch(wf, /tried again next run/);
  assert.doesNotMatch(fs.readFileSync(path.join(here, 'fixture-watch.ts'), 'utf8'), /left unchecked, so the next run tries it again/);
});
// ---- #89: follow-ups from PR #88's third review round ----
check('#89 L1: strikes count per day: a second strike on the same day keeps the count', () => {
  const E = [{ number: 4, head: B }];
  let st = prState({ prs: {} }, [4], [], [], E, '2026-11-01');
  st = prState(st, [4], [], [], E, '2026-11-01'); st = prState(st, [4], [], [], E, '2026-11-01');
  assert.deepEqual(st.prs['4'], { head: B, sig: '', errored: 1, erroredAt: '2026-11-01' });
  assert.equal(prSelect([{ number: 4, head: B, base: A }], st, 6, '2026-11-01').length, 1); // one outage day is not three strikes
  st = prState(st, [4], [], [], E, '2026-11-02');
  assert.deepEqual(st.prs['4'], { head: B, sig: '', errored: 2, erroredAt: '2026-11-02' });
});
check('#89 N1/N6: one date check everywhere: a date matching the pattern but not on the calendar is refused', () => {
  for (const d of ['2026-13-45', '2026-02-30']) {
    assert.throws(() => prState({ prs: {} }, [4], [], [], [{ number: 4, head: B }], d), /bad date/, d);
    assert.throws(() => prStateOf({ prs: { 4: { head: B, sig: '', errored: 1, erroredAt: d } } }), /bad pr state entry 4/, d);
    assert.throws(() => prSelect([], { prs: {} }, 6, d), /bad date/, d);
  }
});
check('#89 N2: the set-aside list gives the day each PR is tried again, and drops one whose 7 days have passed', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-89-'));
  try {
    const f = (name: string, v: any) => { const p = path.join(tmp, name); fs.writeFileSync(p, JSON.stringify(v)); return p; };
    const run = (date: string) => spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), 'pr-report', '--prs', f('prs.json', []), '--dir', tmp,
      '--graph-assay', G, '--open', f('open.json', [4]), '--state', f('st.json', { prs: { 4: { head: B, sig: '', errored: 3, erroredAt: '2026-11-01' } } }),
      '--date', date, '--report-out', path.join(tmp, 'c.md'), '--state-out', path.join(tmp, 's.json'), '--summary-out', path.join(tmp, 'sum.md')], { encoding: 'utf8' });
    let p = run('2026-11-07');
    assert.equal(p.status, 0, p.stderr);
    assert.match(fs.readFileSync(path.join(tmp, 'sum.md'), 'utf8'), /`colbymchenry\/codegraph#4` \(2026-11-08\)/); // W3: the day it is tried again
    p = run('2026-11-08'); // 7 days on: the next run tries it again
    assert.equal(p.status, 0, p.stderr);
    assert.doesNotMatch(fs.readFileSync(path.join(tmp, 'sum.md'), 'utf8'), /Set aside/);
    assert.doesNotMatch(p.stdout, /set aside/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('#89 N3: a `changed` result whose wrong edges move gets a new signature', () => {
  const c1 = diff([r('a', 'BROKEN', 'x')], [r('a', 'GUESSED', 'y')]); const c2 = diff([r('a', 'BROKEN', 'x')], [r('a', 'GUESSED', 'z')]);
  assert.equal(c1[0].kind, 'changed');
  assert.notEqual(signature(c1), signature(c2));
});
// ---- #91: a fixture's `issue` may be an upstream PR ----
check('#91: a PR-numbered fixture is shown as a PR with its merge state, and gets no upstream draft', () => {
  const pctx91 = { ...ctx, states: { 1: 'pr-merged', 2: 'pr-closed', 3: 'pr-open', 4: 'closed' } as Record<string, string> };
  const ch = (issue: number): Change => ({ kind: 'fixed', name: `issue-${issue}`, issue, from: r('x', 'BROKEN', 'w', issue), to: r('x', 'FIXED', '', issue) });
  for (const i of [1, 2, 3]) assert.equal(draft(ch(i), pctx91), null, `PR ${i}`);
  assert.match(draft(ch(4), pctx91), /^Confirmed fixed/); // an issue keeps its draft
  const out = report([ch(1), ch(2), ch(3), ch(4)], pctx91);
  assert.match(out, /`colbymchenry\/codegraph#1` \(PR, merged\)/);
  assert.match(out, /`colbymchenry\/codegraph#2` \(PR, closed unmerged\)/);
  assert.match(out, /`colbymchenry\/codegraph#3` \(PR, open\)/);
  assert.match(out, /`colbymchenry\/codegraph#4` \(closed\)/);
  assert.equal((out.match(/<details>/g) ?? []).length, 1);
  // The command line accepts the PR states and still refuses anything else.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-91-'));
  try {
    const f = (name: string, v: any) => { const p = path.join(tmp, name); fs.writeFileSync(p, JSON.stringify(v)); return p; };
    const run = (states: any) => spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), 'run', '--next', f('n.json', { results: [r('issue-1', 'FIXED')] }), '--sha', B,
      '--graph-assay', G, '--issue-states', f('is.json', states), '--state-out', path.join(tmp, 's.json'), '--report-out', path.join(tmp, 'r.md')], { encoding: 'utf8' });
    assert.equal(run({ 1: 'pr-merged', 2: 'pr-closed', 3: 'pr-open', 4: 'open', 5: 'unknown' }).status, 0);
    assert.equal(run({ 1: 'merged' }).status, 2);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  // Both workflows look the number up once and tell a PR (and whether it merged) from an issue.
  for (const name of ['fixture-watch', 'pr-watch']) {
    const wf = fs.readFileSync(path.join(here, '..', `.github/workflows/${name}.yml`), 'utf8');
    assert.doesNotMatch(wf, /--jq \.state\)/, name);
    assert.match(wf, /if \.pull_request then \(if \.pull_request\.merged_at then "pr-merged" elif \.state == "open" then "pr-open" else "pr-closed" end\) else \.state end/, name);
  }
});
// ---- PR #93 review round 1 (.review/pr-93.md) ----
check('W1: no issue draft for a number whose lookup failed (it may be a PR); open, closed and not looked up keep theirs', () => {
  const ch = (issue: number): Change => ({ kind: 'fixed', name: `issue-${issue}`, issue, from: r('x', 'BROKEN', 'w', issue), to: r('x', 'FIXED', '', issue) });
  const reg = (issue: number): Change => ({ kind: 'regression', name: `issue-${issue}`, issue, from: r('x', 'FIXED', '', issue), to: r('x', 'BROKEN', 'w', issue) });
  const c1 = { ...ctx, states: { 7: 'unknown', 1: 'closed', 2: 'open' } as Record<string, string> };
  for (const make of [ch, reg]) { assert.equal(draft(make(7), c1), null); assert.notEqual(draft(make(8), c1), null); }
  assert.match(draft(ch(1), c1), /^Confirmed fixed/); assert.match(draft(ch(2), c1), /^This looks fixed/);
  assert.match(report([ch(7)], c1), /`colbymchenry\/codegraph#7` \(state unknown\)/);
});
check('W4: run refuses a --date that is not a calendar day (it is stored and dates a draft)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-w4-'));
  try {
    const nx = path.join(tmp, 'n.json'); fs.writeFileSync(nx, JSON.stringify({ results: [r('issue-1', 'FIXED')] }));
    const run = (d: string) => spawnSync(process.execPath, [path.join(here, 'fixture-watch.ts'), 'run', '--next', nx, '--sha', B, '--graph-assay', G, '--date', d,
      '--state-out', path.join(tmp, 's.json'), '--report-out', path.join(tmp, 'r.md')], { encoding: 'utf8' });
    assert.equal(run('2026-11-24').status, 0);
    for (const d of ['2026-02-30', 'garbage']) { const p = run(d); assert.equal(p.status, 2, d); assert.match(p.stderr, /bad date/); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
// ---- #101: follow-ups from #93's verify rounds ----
check('#101 V1: a draftable change whose issue lookup failed is named as having no draft; others are not', () => {
  const ch = (issue: number, kind: Change['kind'] = 'fixed'): Change => ({ kind, name: `issue-${issue}`, issue, from: r('x', 'BROKEN', 'w', issue), to: r('x', kind === 'edges' ? 'BROKEN' : 'FIXED', kind === 'edges' ? 'v' : '', issue) });
  const c1 = { ...ctx, states: { 7: 'unknown', 9: 'unknown', 1: 'closed', 2: 'open', 3: 'pr-merged' } as Record<string, string> };
  const out = report([ch(7), ch(9, 'edges'), ch(1), ch(2), ch(3), ch(5)], c1);
  assert.match(out, /No draft for issue-7, issue-9: the state of the upstream issue could not be read \(it may be a PR\)\. Check by hand: a later run will not draft these changes\./);
  for (const k of [1, 2, 3, 5]) assert.doesNotMatch(out.match(/No draft for [^\n]*/)![0], new RegExp(`issue-${k}\\b`));
  assert.doesNotMatch(report([ch(1)], c1), /No draft for/);
  // A change that never gets a draft (new, changed, error) is not named: its row already says so.
  assert.doesNotMatch(report([{ ...ch(7), kind: 'changed' }], c1), /No draft for/);
  // The line survives capping (it is short and comes before the drafts).
  assert.match(report([ch(7), ch(1)], c1, { limit: 900 }), /No draft for issue-7/);
});
check('#101 footer: "Drafts are candidates" only when the report has a draft', () => {
  assert.doesNotMatch(report([{ kind: 'new', name: 'n', issue: 1, from: null, to: r('n', 'BROKEN') }], ctx), /Drafts are candidates/);
  assert.match(report([{ kind: 'fixed', name: 'f', issue: 1, from: r('f', 'BROKEN', 'w'), to: r('f', 'FIXED') }], ctx), /Drafts are candidates/);
  // The capped comment: no footer once the cap has left every draft out (PR #105 review, F1).
  const capped = report([{ kind: 'fixed', name: 'f', issue: 1, from: r('f', 'BROKEN', 'w'), to: r('f', 'FIXED') }], ctx, { limit: 500 });
  assert.match(capped, /1 draft\(s\) left out/); assert.doesNotMatch(capped, /Drafts are candidates/);
});
check('#101 V5: a failed replay keeps the head\'s strikes; a new head drops them; failed twice waits for a new head', () => {
  const E = [{ number: 4, head: B }];
  let st = prState({ prs: {} }, [4], [], [], E, '2026-11-01'); st = prState(st, [4], [], [], E, '2026-11-02');
  st = prState(st, [4], [], [{ number: 4, head: B }], [], '2026-11-03');
  assert.deepEqual(st.prs['4'], { head: B, sig: '', failed: 1, errored: 2, erroredAt: '2026-11-02' });
  assert.deepEqual(prState(st, [4], [], [{ number: 4, head: A }], [], '2026-11-03').prs['4'], { head: A, sig: '', failed: 1 });
  // Three strikes long past, and the replay then failed twice on that head: it waits for a new head.
  const old = { prs: { 4: { head: B, sig: '', failed: 2, errored: 3, erroredAt: '2026-10-01' } } };
  assert.deepEqual(prSelect([{ number: 4, head: B, base: A }], old, 6, '2026-11-20'), []);
  assert.equal(prSelect([{ number: 4, head: A, base: A }], old, 6, '2026-11-20').length, 1);
  // Unchanged: three strikes within their 7 days: set aside; past them, with no failure: tried again.
  const aside = { prs: { 4: { head: B, sig: '', errored: 3, erroredAt: '2026-11-15' } } };
  assert.equal(prSelect([{ number: 4, head: B, base: A }], aside, 6, '2026-11-20').length, 0);
  assert.equal(prSelect([{ number: 4, head: B, base: A }], aside, 6, '2026-11-22').length, 1);
});
check('#101 V4: the PR watch takes the date once, in select, and hands it to pr-select and both pr-report calls', () => {
  const wf = fs.readFileSync(path.join(here, '..', '.github/workflows/pr-watch.yml'), 'utf8');
  const jobs = wf.split(/\n  (?=select:|replay:|report:)/);
  const [select, replay, rep] = ['select:', 'replay:', 'report:'].map((k) => jobs.find((j) => j.startsWith(k)) ?? '');
  assert.match(select, /\n {6}date: \$\{\{ steps\.pick\.outputs\.date \}\}/);
  assert.match(select, /day=\$\(date -u \+%F\)/);
  assert.match(select, /pr-select --prs sel\/prs\.json --state sel\/state\.json --date "\$day"/);
  assert.match(select, /echo "date=\$day"/);
  for (const j of [replay, rep]) {
    assert.match(j, /DAY: \$\{\{ needs\.select\.outputs\.date \}\}/);
    assert.match(j, /pr-report /); assert.match(j, /--date "\$DAY"/);
  }
});
check('#216: a decoy that reads FIXED before and BROKEN, GUESSED or CHANGED now is a decoy hit, not a regression', () => {
  const d = (name: string, verdict: string, detail = '') => ({ ...r(name, verdict, detail, 3555), decoy: true, note: 'decoy: a local named like the prop' });
  const prev = [d('g', 'FIXED'), d('b', 'FIXED'), d('c', 'FIXED'), d('e', 'FIXED'), d('f', 'GUESSED', 'x'), r('plain', 'FIXED')];
  const next = [d('g', 'GUESSED', 'x'), d('b', 'BROKEN', 'x'), d('c', 'CHANGED', 'decoy relinked: y'), d('e', 'ERROR', 'boom'), d('f', 'FIXED'), r('plain', 'GUESSED', 'x')];
  assert.deepEqual(kinds(diff(prev, next)), { g: 'decoy', b: 'decoy', c: 'decoy', e: 'error', f: 'fixed', plain: 'regression' });
  // confirmed like a regression: a rerun that disagrees makes it unstable
  assert.deepEqual(kinds(diff([d('g', 'FIXED')], [d('g', 'GUESSED', 'x')], { confirmPrev: [d('g', 'FIXED')], confirmNext: [d('g', 'FIXED')] })), { g: 'unstable' });
  assert.match(signature(diff([d('g', 'FIXED')], [d('g', 'GUESSED', 'x')])), /^g:decoy:GUESSED:x$/);
});
check('#216: the decoy flag and note come from the checkout, never from the replay, and are not stored', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-decoy-'));
  try {
    fs.mkdirSync(path.join(tmp, 'dec')); fs.writeFileSync(path.join(tmp, 'dec', 'expect.json'), JSON.stringify({ issue: 3555, decoy: true, note: 'decoy: n', wrong: [], right: [] }));
    fs.mkdirSync(path.join(tmp, 'plain')); fs.writeFileSync(path.join(tmp, 'plain', 'expect.json'), JSON.stringify({ issue: 3447, note: 'n' }));
    const [dec, plain] = withIssues([r('dec', 'GUESSED', 'x', null), { ...r('plain', 'GUESSED', 'x', null), decoy: true, note: 'from the replay' }], tmp);
    assert.deepEqual([dec.decoy, dec.note, dec.issue], [true, 'decoy: n', 3555]);
    assert.deepEqual([plain.decoy, plain.note, plain.issue], [undefined, undefined, 3447]); // a replay row cannot make itself a decoy
    assert.deepEqual(nextState([dec], { codegraph: B, recordedAt: 'd', graphAssay: G }).results, [{ name: 'dec', issue: 3555, verdict: 'GUESSED', detail: 'x' }]);
    // fixture-links leaves decoys out; the PR watch's selection keeps them (it watches the PR a decoy guards)
    assert.deepEqual([...fixtureIssues(tmp)].sort(), [3447, 3555]);
    assert.deepEqual([...fixtureIssues(tmp, { decoys: false })], [3447]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
check('#216: a decoy hit is drafted on the PR as the guess the decoy guards against, with its note, never as a broken fix', () => {
  const d = (verdict: string, detail = '') => ({ ...r('pr-3555-decoy', verdict, detail, 3555), decoy: true, note: 'decoy: pageLabel declares its own local `title`' });
  const g = reviewDraft(3555, diff([d('FIXED')], [d('GUESSED', 'pageLabel -references-> a.php:Dashboard.title')]), pctx);
  assert.match(g, /this PR makes the wrong guess that the pr-3555-decoy fixture guards against\./);
  assert.match(g, /\*\*This PR makes the guess the pr-3555-decoy fixture guards against\.\*\* Verified on head `bbbbbbbb` vs base `aaaaaaaa`: it reads FIXED on base and GUESSED on head: `pageLabel -references-> a\.php:Dashboard\.title` \(\[fixture\]\([^)]+pr-3555-decoy\)\)\. The decoy: `pageLabel declares its own local title`$/m);
  assert.doesNotMatch(g, /breaks|#3555/);
  assert.match(reviewDraft(3555, diff([d('FIXED')], [d('BROKEN', 'e')]), pctx), /BROKEN on head, the edge asserted, not marked as a guess:/);
  assert.match(reviewDraft(3555, diff([d('FIXED')], [d('CHANGED', 'decoy relinked: e')]), pctx), /CHANGED on head, onto a renamed or moved copy of its target:/);
  // the issue draft (main watch) leaves a decoy hit to a person: its issue is the PR it guards
  assert.equal(draft(diff([d('FIXED')], [d('GUESSED', 'e')])[0], { ...ctx, states: { 3555: 'open' } }), null);
});
check('#216 review F1: a decoy CHANGED because its caller left the graph is not a decoy hit; only a relink is', () => {
  const d = (verdict: string, detail = '') => ({ ...r('pr-3555-decoy', verdict, detail, 3555), decoy: true, note: 'n' });
  assert.deepEqual(kinds(diff([d('FIXED')], [d('CHANGED', 'caller not in graph: pageLabel')])), { 'pr-3555-decoy': 'changed' });
  assert.deepEqual(kinds(diff([d('FIXED')], [d('CHANGED', 'decoy relinked: no edge to a.php:T.t, but the caller guesses a node named like it: x')])), { 'pr-3555-decoy': 'decoy' });
  assert.equal(reviewDraft(3555, diff([d('FIXED')], [d('CHANGED', 'caller not in graph: pageLabel')]), pctx), null);
});
check('#216 review F2: the decoy note reaches a draft as inline code: no line break, fence or live cross-reference', () => {
  const note = 'decoy: local `title`\n# heading @octocat colbymchenry/codegraph#1 ```` end';
  const d = (verdict: string, detail = '') => ({ ...r('pr-3555-decoy', verdict, detail, 3555), decoy: true, note });
  const g = reviewDraft(3555, diff([d('FIXED')], [d('GUESSED', 'e')]), pctx);
  const line = g.split('\n').find((l) => l.startsWith('**This PR makes the guess'));
  assert.match(line, /The decoy: `local title # heading @octocat colbymchenry\/codegraph#1 end`$/);
  assert.doesNotMatch(g, /````|\n# heading/);
});
check('#216 review F3: the fixture watch neither promises a decoy draft nor reports one as lost', () => {
  const d = (verdict: string, detail = '') => ({ ...r('pr-3555-decoy', verdict, detail, 3555), decoy: true, note: 'n' });
  const ch = diff([d('FIXED')], [d('GUESSED', 'e')]);
  const out = report(ch, { ...ctx, states: { 3555: 'unknown' } });
  assert.doesNotMatch(out, /No draft for pr-3555-decoy/);
  assert.match(out, /decoy hit: the build makes the guess the decoy guards against \(no issue draft: check by hand\)/);
});
check('#231 R2-1: in the PR watch a decoy row points at the draft below it; the fixture watch keeps its wording', () => {
  const d = (verdict: string, detail = '', issue: number | null = 3555) => ({ ...r('pr-3555-decoy', verdict, detail, issue), decoy: true, note: 'n' });
  const ch = diff([d('FIXED')], [d('GUESSED', 'e')]);
  const sec = prSection(3454, ch, pctx);
  assert.match(sec, /\| decoy hit: this PR makes the guess the decoy guards against \(in the draft review below\) \|/);
  assert.doesNotMatch(sec, /no issue draft/);
  // a decoy with no issue is not drafted: its row says so
  assert.match(prSection(3454, diff([d('FIXED', '', null)], [d('GUESSED', 'e', null)]), pctx), /decoy guards against \(not drafted: check by hand\) \|/);
  assert.match(report(ch, ctx), /\| decoy hit: the build makes the guess the decoy guards against \(no issue draft: check by hand\) \|/);
});
check("#231 R2-5: the scorer's relink detail is what decoyHit reads as a relink", () => {
  // lib/anti-gaming-test's #217 shape: pageLabel guesses a renamed copy of the decoy's target, Dashboard.title
  const page = 'p.tsx'; const php = 'a.php';
  const snapshot = { schema: 'graph-assay/snapshot@1', subject: { name: 'codegraph' },
    capabilities: { siteLines: true, siteColumns: true, unresolved: true, provenance: true },
    files: [{ path: page, language: 'tsx' }, { path: php, language: 'php' }],
    nodes: [{ id: 'fp', name: page, kind: 'file', file: page, start: 1, end: 8 }, { id: 'fx', name: php, kind: 'file', file: php, start: 1, end: 9 },
      { id: 'p', name: 'pageLabel', kind: 'function', file: page, start: 5, end: 8 },
      { id: 't', name: 'title', qname: 'Dashboard::title', kind: 'function', file: php, start: 7, end: 7 }],
    edges: [{ kind: 'references', src: 'p', dst: 't', line: 7, col: 9, provenance: 'heuristic' }], unresolved: [] };
  const s = scoreFixture(snapshot, { issue: 3555, decoy: true, wrong: [{ from: 'pageLabel', kind: 'references', to: `${php}:Dashboard.title` }], right: [] });
  assert.equal(s.verdict, 'CHANGED');
  const to = { name: 'pr-3555-decoy', issue: 3555, verdict: s.verdict, detail: s.detail, decoy: true, note: 'n' };
  assert.equal(decoyHit({ ...to, verdict: 'FIXED', detail: '' }, to), true);
});
console.log(`fixture-watch: ${n}/${n} checks`);
