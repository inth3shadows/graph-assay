# Usage Guide: graph-assay

## What This Does

graph-assay checks whether a code-graph tool tells the truth about your code. Such a tool says which
piece of code calls which, and AI coding agents rely on those answers. When an answer is wrong, the
agent is wrong too, and it has no way of knowing.

graph-assay compares the tool's answers with sources the tool can't influence: the compiler's own
understanding of the code, the same tool run a different way, or an older version of the tool.
Wherever they disagree, there may be a bug worth reporting. Confirmed bugs become small examples
anyone can re-run.

## How to Use It

**Check which known bugs a build still has.** Run the fixture replay against the build. Every
known bug has a small example in the fixtures folder. The replay rebuilds each example's graph and
prints one verdict per bug:
- BROKEN: the bug is still there.
- FIXED: the right answer appears and the wrong one is gone.
- GUESSED: the wrong answer is there, but the tool itself marks it as a guess.
- CHANGED: the wrong answer is gone, but something else moved: the right one doesn't appear either, the caller is
  gone from the graph, or (for a decoy) the caller guesses a renamed copy of the guessed-onto node. Look at it by hand.

Run this before a release, or after merging upstream changes. code-graph-rag's, codebase-memory-mcp's and code-review-graph's examples are
separate sets; the README in each folder (fixtures/cgr-candidates, fixtures/cbm-candidates, fixtures/crg-candidates)
gives the command that replays them.

**Find new bugs in a real project.** Pick a project you have checked out, preferably in a language
the tool changed recently, and run the compiler comparison on it.
1. The result is a short table of disagreement types and how often each occurred. Skip the
   agreement row and the types the Technical Reference lists as normal.
2. Run triage. It ranks the remaining types by how much each would improve the tool's score if it
   were fixed, and says which ones match a bug already on file.
3. For each new candidate, use the call-site explainer. It shows what the tool and the compiler each
   said at that exact call, and how to re-run the comparison.
4. Confirm by reading the code that the compiler is right. Then shrink the problem to the smallest
   example that still shows it, and check that example against the tool's latest version.
   `node tools/shrink.ts --check <candidate dir> <expect.json> <ts|python|go>` checks that the
   subject is still BROKEN, the compiler oracle confirms every right edge, and the code compiles
   (exit 0; exit 1 rejects a candidate, exit 2 reports usage or execution errors). It checks one
   candidate, reduced by hand or by `tools/reduce.ts` (below); `--build <codegraph.js>` selects a
   build and `--json <file>` records the conditions and wall time. Compilation requires the
   repository's offline sandbox.
   For TypeScript, `--against <input dir>` tolerates an unresolved single-line static package import
   already present in the input. It also catches a reduction that loses the input’s JSX type declarations. For Python, `--against <input dir>` names the fixture the
   candidate came from: the candidate then fails only on a name or import problem the input does not
   have, or on a name it still uses whose binding was deleted (without it, every problem fails,
   including a third-party import that is not installed).
   `node tools/reduce.ts <candidate dir> <expect.json> <ts|python|go> --out <dir>` does the
   shrinking: it computes the TypeScript or Python baseline automatically and removes files, then
   top-level blocks, then lines, keeping each removal the check still accepts, and writes the result
   (exactly the tree the check last accepted), the expectation it was checked against and a log of
   every step (`steps.jsonl`) to an empty `--out` outside the input. Each step re-runs the check
   (one `--check` took about 12 s for TypeScript and Go and 22 s for Python here), so it stops after
   `--max-steps` (default 200) with the smallest result so far (exit 1). A check error on a
   candidate counts as "not interesting" when another condition failed or the last accepted result
   still passes, and the summary counts those candidates; when the last accepted result fails too,
   the environment broke, and the reducer stops with that result written (exit 2). A count of
   candidates that made the check error in a run that still ends "done" can also mean the
   environment broke. If writing the result fails, `--out` keeps only `steps.jsonl` and the summary
   says why (exit 2). A candidate with symbolic links is refused where `--check` would copy them,
   and what the check never sees (`.git`, `.env*`, `AGENTS.md`, ...) is left out of the result. Read
   the result before committing it as a fixture.
5. Search the tool's existing issues, open and closed, before filing anything new.

**Review a change to the tool.** Index the same pinned projects with the build before the change
and the build after it, then compare. Edges that vanished but look correct point at a regression.
The build-diff workflow on GitHub does this for a pull request number (in codegraph's repository by
default; another repository can be named).
To see which changed edges are right, run the compiler comparison on the same pinned projects with
each build, then `graph-assay scored <before> <after>`: it marks each changed call site fixed,
regressed, still wrong or unverified (the compiler has no answer there), counts the ones that only moved,
gained or lost a correct edge, and groups the regressions by shape, each with two examples and the command that
explains one. `node differential/scored-builds.ts <before.js> <after.js> <repos dir> --out <dir>` does all of that
for the dev projects in one command, and the build-diff workflow runs it too, as a second job.

**Gate your own pull requests on the known bugs (for a tool's maintainers).** The repository's
`action.yml` replays the whole fixture set on a pull request's build and on its merge base, and writes
each fixture's verdict on both, plus the totals, to the job summary. With `fail-on: regressions,decoys` the
job also fails on a regression or a decoy hit; the default only reports. It needs no token (give the job `contents: read`),
posts no comment and reads no corpus. Your workflow builds both sides first (the merge base into its own
directory); use the `pull_request` event, never `pull_request_target`, so a fork's pull request runs with a
read-only token. The action runs the builds you hand it with the runner's own permissions, the way your
workflow already ran them to build them, so it adds no container; the replay itself indexes each fixture
in a throwaway HOME with telemetry off, an environment with nothing of the runner's but `PATH`, `HOME`,
locale, `TZ`, `TMPDIR`, `TERM`, `NODE_OPTIONS`, `NODE_NO_WARNINGS`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `DOCKER_*`
and graph-assay's or the tool's own variables, less any name like a token, password, key or credential and any
value with URL credentials (any userinfo on a non-`ssh` scheme, or a password on `ssh://`; `ssh://user@host` is kept; `NODE_OPTIONS` reaches the build's Node). Where the runner allows `unshare -rn`
there is no network; GitHub's Ubuntu 24.04 runners refuse it, so there the fixtures are indexed with network
access, and the job summary's `isolation` line says which you got. Pin to a full commit sha, not a tag or branch, as for any action:

```yaml
name: graph-assay
on: pull_request
permissions:
  contents: read
jobs:
  fixtures:
    runs-on: ubuntu-24.04
    timeout-minutes: 60   # each index is capped at 10 minutes; a hanging build ends here, the summary shows how far it got
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with: { fetch-depth: 0, persist-credentials: false }
      - uses: actions/setup-node@39370e3970a6d050c480ffad4ff0ed4d3fdee5af # v4.1.0; the Node that builds both sides also runs graph-assay
        with: { node-version: 22 }
      - name: Build the merge base and the pull request
        env:
          BASE_REF: ${{ github.base_ref }}
        run: |
          git worktree add ../base "$(git merge-base "origin/$BASE_REF" HEAD)"
          (cd ../base && npm ci && npm run build)
          npm ci && npm run build
      - uses: inth3shadows/graph-assay@<full commit sha>
        with:
          subject: codegraph
          build: dist/bin/codegraph.js
          base-build: ../base/dist/bin/codegraph.js
          fail-on: regressions,decoys   # none (default) only reports; or just one of the two
```

Inputs: `build` and `base-build` (the built entry point of each side), `subject` (codegraph by default;
code-graph-rag and codebase-memory-mcp have their own sets), `fixture-set` (a set under graph-assay's
`fixtures/`; the subject's own by default; the whole set is always replayed, there is no way to pick
fixtures), `fail-on` (`none`, or a comma list of `regressions` and `decoys`, spaces allowed). The action installs no Node and leaves `PATH` alone: it runs on the `node` your
workflow set up and built with (so a native addon built for it loads), which must be in graph-assay's
`engines` range, `>=22.18.0 <23 || >=23.6.0 <25`; any other exits 2 before replaying anything.

A change is confirmed by a rerun, as in the fixture watch. A **regression** (what `fail-on: regressions`
fails on) is either a fixture FIXED on the merge base that is not FIXED on the pull request's build
(BROKEN, GUESSED, CHANGED or ERROR), other than a decoy hit, unless its rerun on that build is FIXED, so a change whose reruns
disagree still counts; or a fixture the merge base scored (any verdict) that fails to index on the pull
request's build and fails again on the rerun, so a build that crashes cannot pass by scoring nothing, and
one timeout alone fails nothing. FIXED to CHANGED is a regression: FIXED means no wrong edge and every
right edge, so CHANGED means a right edge was lost or the caller left the graph. A **decoy hit** (what
`fail-on: decoys` fails on) is a decoy fixture, which marks a guess a change should not make, FIXED on the merge
base and BROKEN, GUESSED or CHANGED on the pull request's build (CHANGED only when its caller guesses a renamed copy
of its target; a decoy whose caller left the graph is a regression), unless its rerun there is FIXED. It is labelled as a decoy hit, not as a regression: the change makes a
wrong guess, it does not undo a fix. When the two replays of the pull request's build disagree, one making the guess
and the other losing the caller or failing to index, the change counts as both a decoy hit and a regression, in
either order, so no `fail-on` choice lets it pass. The step exits 2, "could not compare", with the reason
in the job summary, when an input is bad, the fixture set holds no fixture, a replay did not score the
whole set, or either build fails to index every fixture even after error reruns (a broken build or a Node it cannot load in);
under `fail-on: none` too, since nothing was compared. A fixture that fails to index on both builds is
rerun on both, and one that fails only on the merge base is rerun there, so a merge base that timed out
once cannot hide a regression (and a small set where every fixture timed out once can still recover on rerun); one failing on both again is listed as not compared and fails nothing. The summary is written as the run goes, so
a job that times out still shows the replays that finished.

**Check that the tool's switches really don't matter.** The execution-mode comparison indexes the
same code under each mode the tool documents as equivalent (native or WASM parsing, worker counts,
incremental sync) and reports every difference.

**Check that an updated index matches a fresh one.** `graph-assay sync [--subject <tool>] <build | default> seeds`
replays each seed in `differential/sync-seeds/` (a starting tree, then edit steps): after every step the
tool updates its index, and the result is compared with two fresh indexes of the same tree. DRIFT means the
update ended somewhere a fresh index does not; NONDETERMINISTIC means two fresh indexes already disagree. After each
step the tool updates once more with nothing changed, and UNSTABLE means that moved the graph. UNCHANGED means the step
changed no file the tool indexes (a commit to the readme, say) and the tool rightly did nothing; it passes, as SAME does.
It runs only in the Docker sandbox (`GRAPH_ASSAY_ISOLATION=docker`), because the host edits the tree between
steps. codegraph (the default), code-review-graph, code-graph-rag and codebase-memory-mcp (#235, #405); `differential/sync-seeds/index.json` says what each seed exercises.
codebase-memory-mcp keeps its old graph only when a change leaves every file and definition in place, such as an edit to a function's body.
After any other change it builds the whole graph again. Such a step reads INCONCLUSIVE, and the command exits 2, or UNCHANGED when no file in
its graph changed and the graph stayed the same: for this tool, UNCHANGED can also be a rebuild. DRIFT is a finding either way.
How an update ran is known for the pinned version only: with any other build, a step that would read SAME reads INCONCLUSIVE. Every step
reads FAILED, with the reason, when a build does not number a fresh index's nodes 1 to n.

**The same on a real repository's history.** `graph-assay sync-history [--subject <tool>] <build | default> <repo ... | dev> [--steps N] [--seed S]`
fetches each dev repository of `corpus/v1.txt` with its history (into the oracle cache), picks `N` + 1 consecutive
commits ending at or before its pin (the same `--seed`, `--steps`, `--depth` and repository always pick the same ones), and replays them as a seed: after each commit
the tool updates its index and the result is compared with two fresh indexes of that commit's files. Held-out
repositories are refused. Symlinks and submodules are left out of every tree, and a commit that changes no other file
is dropped; both are counted. A path that is not valid UTF-8, or two paths that differ only in case, refuse the
window. `--lanes forward,reverse,jumps,filewise`: the first three replay each window oldest first, newest first, and in a seeded shuffle.
The default is `forward`. With four or more commits, every planned jump spans multiple commits. A three-commit
window has one nonadjacent move, and a two-commit window only has a single adjacent move.
`filewise` replays the window forward, one changed or deleted file per step, in an order the seed shuffles. A commit with more than 8
changes takes 8 steps. Every step compares a mid-commit tree with fresh indexes.
The report gives evaluated and total replay steps for each lane, with separate counts for windows deferred by the
budget or failed before replay. Lanes of the same window can reuse completed fresh comparisons when the initial
Git commit and tree match. Fresh-index failures stay within the lane that encountered them.

For a longer run, `--windows W` takes W windows from each repository and `--budget MIN` starts no lane after MIN
minutes. `--log run.jsonl` records each finished lane. After a stop, the same command with `--resume` runs any lane
the log lacks for that window and commit order. Add `--retry` to rerun lanes with an unevaluated step. Run one
history command at a time to avoid git locks in the shared cache, or use `sync-fleet` below.

**Several tools at once.** `graph-assay sync-fleet [--subjects codegraph,code-review-graph,code-graph-rag] <repo ... | dev> [sync-history options]`
runs `sync-history` for each tool side by side (#289). codebase-memory-mcp runs only when `--subjects` names it: it rebuilds after
most commits, so nearly every run would exit 2. Before it starts, it works out how many fit in memory: each
needs `--mem` (default 4g) per container, twice that under `--disturb concurrent`, plus `--heap` MiB (default 1024)
for its own process and an estimate for the two helper processes `--disturb` adds, all within the memory available less `--reserve` (default 4g) and within the limit of the
cgroup it runs in. If none fits it refuses and prints the numbers; `--jobs N` lowers the count. Every container is
capped at `--mem` with no swap, so a tool that needs more is killed inside its container, not the machine. The
cap comes from a `docker` wrapper put first on each tool's PATH, and the fleet refuses to start if `docker` does not
resolve to it (an `--out` on a `noexec` mount, say). Each tool gets its own history cache. Output goes to `--out`
(default under the oracle cache): `<tool>.json`, `<tool>.jsonl` and `<tool>.log` per tool, and `fleet.json`. The
same `--out` again resumes each tool's log. It keeps the windows with a step not evaluated (FAILED, INCONCLUSIVE),
as a stop leaves them, unless you add `--retry`; the summary names each tool that kept one. The summary counts
out-of-memory kills per tool. Any kill, or a count that could not be kept, makes the exit 2: raise `--mem` and rerun
with the same `--out` and `--retry`. Ctrl-C, SIGTERM, a hangup or SIGQUIT stops the run: no
new container starts after that, every process of every tool gets SIGTERM once (SIGKILL after 30 seconds for one still
running as the same process, and for what a tool started while stopping, such as `--disturb`'s cleanup), the run's
containers are removed once none has been created for 5 seconds, and the
run exits 2. If the fleet itself is killed outright (SIGKILL), nothing is cleaned up: its tools run on to their end,
every container still capped. A fleet refuses to start while a `sync-history` runs with the history cache one of its
tools would use (`<oracle cache>/fleet/<tool>`), whatever its `--out`. On Docker Desktop the plan uses this machine's total memory and
the Docker VM's, not free memory, which neither reports in a form the fleet can use.

**Test interrupted or overlapping updates.** Both `sync` and `sync-history` take
`--disturb crash` or `--disturb concurrent`. Crash mode starts an update, waits a seeded fraction of the previous
update's duration, sends SIGKILL to its Docker container, then runs the recovery update with the same state.
Concurrent mode starts two updates against the same tree and index; codebase-memory-mcp has no such mode here, and the command exits 2. The report and JSON count confirmed kills
and observed overlaps. If Docker did not confirm the kill or observe both containers running at once, the step is INCONCLUSIVE unless an update or comparison failed. The record keeps the graph comparison when available. Very short updates can finish between observations. Keep separate history
logs for each disturbance mode.

**Reproduce the benchmark tables.** The Docker reproduction builds a sealed environment, fetches the
public corpus at its pinned commits, measures both tools, and writes the tables with a manifest of
every input. The exact commands are in the Technical Reference under "Docker reproduction".

## What to Do When Something Breaks

- **"Almost every result says there was no match on that line"**: the comparison couldn't line the
  two sources up. Usually the compiler's index left out the project's test or source folders.
  Rebuild it with the right project settings.
- **"Every call in a Python project looks unresolved"**: the project keeps its code in a `src`
  folder that the indexer couldn't find. Use the Python wrapper, which handles that.
- **"The run stopped partway with no message"**: the machine probably ran out of memory. Run one
  project at a time.
- **"The Java indexer failed or was refused"**: it builds the project, which runs that project's own
  code, so it only runs inside its Docker container. Check that Docker is installed and running.
- **"The check itself fails"**: run the self-check. It needs no tool build, only the type checker
  (`npm ci --ignore-scripts` once per checkout), and it names the failing test.

## FAQ

**Is every disagreement a bug?** No. Many are deliberate shortcuts in the tool, and some are
compiler limits. The Technical Reference lists which types are normal. The noise estimate measures
how often the compiler itself is wrong.

**Why not trust the tool's own tests?** They test what the authors thought of. The compiler knows the
code better than any hand-written test.

**Can I use it on my own projects?** Yes. The comparison runs on any TypeScript, JavaScript, Python,
Go or Java/Kotlin project you have checked out. It finds bugs in the code-graph tool, not in your
project.

**Can I add another tool?** Yes, by writing one adapter that indexes a folder and exports the
graph in the shared format. The Technical Reference describes the contract.

**Where are the scores?** In [results-2026-12-v4](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4) (codegraph and code-graph-rag) and [results-2026-12-v4-new-tools](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-new-tools) (codebase-memory-mcp and code-review-graph), rescored under SPEC v9.0 in [results-2026-12-v4-spec9](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-spec9). What each tool's own command answers (the answer track) is in [results-2026-12-v4-answers](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-answers). A tool's maintainers see their results before its tables are published.

**What do "dev" and "held-out" mean?** They are two groups of public repositories the tools are scored on. graph-assay's
own scoring rules are written and tuned on the dev group. The held-out group is kept out of that work and indexed only
for published results until those are out, and a rule change that one of those results prompts must first hold up on dev. Corpus v4's held-out repositories were also read in a bug search on the day of its run; `corpus/ERRATA.md` says what that affects. Read the held-out numbers first. Both words describe
graph-assay's use of a repository, not a tool's: a tool's authors may still have seen one, and known cases are listed
in the corpus files and in [corpus/ERRATA.md](corpus/ERRATA.md).

See the [README](README.md) for an overview and the [Technical Reference](TECHNICAL.md) for details.
