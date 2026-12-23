# graph-assay

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) ![Node 22.18–24](https://img.shields.io/badge/node-22.18%E2%80%9324-339933.svg) [![ci](https://github.com/inth3shadows/graph-assay/actions/workflows/ci.yml/badge.svg)](https://github.com/inth3shadows/graph-assay/actions/workflows/ci.yml)

Accuracy testing for the code graphs AI agents query. graph-assay finds wrong and missing edges in a
code-graph tool by checking its graph against the compiler, helps turn each confirmed finding into a
minimal repro for an upstream issue (a person confirms the finding, then `tools/reduce.ts` shrinks the
candidate fixture for TypeScript, Python and Go), and scores tools on a published spec ([SPEC.md](SPEC.md)).

A code-graph tool (an MCP server or CLI that answers "who calls this?", "what breaks if I change
this?") is only as good as its edges. A call linked to the wrong definition makes every answer
built on it confidently wrong, and these defects rarely show up in the tool's own test suite.

**Status.** SPEC v9.4 is in force: all four tools below are canonical subjects, measured together in
the reproduction, and all four have published results on corpus v4. The public repositories they are scored on come
in two groups. **Dev** repositories are the ones graph-assay's own rules are written and tuned on, so scores on them can
look better than they would on unseen code. **Held-out** repositories are kept out of that work and indexed only for published results until those are out (corpus v4's were also read in a bug search on the day of its run, see [corpus/ERRATA.md](corpus/ERRATA.md)), so
they are the fairer test and the headline. Corpus v4 has nine held-out repositories; six count in the averages (three
Python, three Go). The three JavaScript ones are shown but not averaged: the sample that checks the compiler
oracle (labelled blind by AI models) has no labels for two large groups of their call sites, and [SPEC §9](SPEC.md) then leaves a language
out by a fixed rule. The results:
[codegraph](https://github.com/colbymchenry/codegraph) v1.6.7 and
[code-graph-rag](https://github.com/vitali87/code-graph-rag) 0.7.180 in
[results-2026-12-v4](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4), and
[codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) 0.12.1 and
[code-review-graph](https://github.com/tirth8205/code-review-graph) 2.4.0 in
[results-2026-12-v4-new-tools](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-new-tools). These are the pins here, not always
each tool's latest release. [results-2026-12-v4-spec9](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-spec9)
rescores both under SPEC v9.0, which counts a function used as a value as a wrong call, and
[results-2026-12-v4-answers](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-answers) scores what each
tool's own command answers for "who calls F?" and "what does F call?" (the answer track, development results). The earlier release, [results-2026-12](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12) (SPEC v7.0, two averaged
held-out repositories), stays as published; corrections to the corpus are in [corpus/ERRATA.md](corpus/ERRATA.md). The compiler oracle covers
TypeScript/JavaScript, Python, Go and the JVM (Java and Kotlin). The fixture corpus holds 147 codegraph
repros (144 name the upstream issue or PR they reproduce, 128 distinct), plus 4 for code-graph-rag. One of them (`pr-3555-decoy`) is a decoy: the pull request it names is one whose
guessed edge it guards, not a bug it reproduces (#186). The adapters for
codebase-memory-mcp and code-review-graph replay the fixtures too
(codebase-memory-mcp also has 2 repros of its own; code-review-graph 8 repros). codebase-memory-mcp records no call-site
lines, so it is scored on function pairs only (one caller and one callee, however many calls link them). Nothing about a tool is published until two
weeks after its maintainers are sent its first results. Later results are sent to them a shorter time before they are published.

**Intent.** graph-assay is built for tool maintainers first. Run it on a pull request, replay the
fixtures before a release, and file what it finds. The tables are the reporting layer, not the
product. It stays neutral: no tool is scored against itself, every subject goes through the same
adapter contract, and the scoring rules are versioned.

## How It Works

Every check compares a tool's graph with something independent and reports where they disagree:

- **Compiler oracle** (`oracle/`): the tool's call edges against a SCIP index of the same checkout,
  produced by the language's real type checker (scip-typescript, scip-python, scip-go, scip-java).
  Each disagreement is joined at the exact call site and sorted by cause, for example "linked a
  project method where the compiler resolves a library method". Missing-edge mode runs it the
  other way: calls the compiler resolves that the tool never links.
- **Fixtures** (`fixtures/`): minimal repros of confirmed bugs, each with an `expect.json` naming the
  wrong edge and the right one. Replaying them against a build says which bugs it still has.
- **Metamorphic checks** (`metamorphic/`): change a repo in a way that must not change its graph
  (add decoy files nothing imports, shift every line down, index twice) and diff the graphs.
- **Differentials** (`differential/`): the same source under each execution mode a tool documents
  as equivalent (native vs WASM, worker counts, incremental sync), two builds of a tool on a pinned
  corpus, the agent-facing answers (`callers`, `explore`) of two builds, and the tool's incremental
  update after each step of an edit sequence against a fresh index of the same tree.
- **Benchmarks and tables** (`benchmarks/`, `bench/`): the PyCG micro-benchmark (Python), a
  diagnostic on Jelly's recorded JavaScript call graphs, a list of the definitions a tool lacks
  that ctags finds (nine languages), plus tables that
  score call sites and (caller, callee) pairs with confidence intervals and an oracle-noise
  estimate from a blind-labelled sample (`labels/`).
- **Triage** (`bench/triage.ts`): ranks a tool's bug shapes by how many headline points they
  cost, and matches them to fixtures already filed.

Tools plug in through one adapter per subject (`lib/subjects/`). The adapter indexes a directory in
a sandbox and exports a graph snapshot (`schema/snapshot.v1.json`). The scorers read only
snapshots, so a new tool needs a new adapter, not new scorers.

## Prerequisites

- Node 22.18 to 24, not 23.0–23.5 (`lib/` is TypeScript run by Node's type stripping, unflagged from 22.18 and 23.6; the codegraph adapter uses `node:sqlite`; codegraph does not build on Node 25+) and `git` 2.38 or newer (an older one ignores a setting graph-assay relies on, see [SECURITY.md](SECURITY.md)).
- Python 3 for code-graph-rag (3.12 on x86_64 gets the hash-locked install), Go on PATH for Go repos,
  Docker for `scip-java`. `node bin/graph-assay setup` installs the rest.
- Docker, for the pinned end-to-end reproduction (`Dockerfile`, `tools/repro.ts`).

## Quick Start

Everything runs through `bin/graph-assay` (`bin/graph-assay help` lists the commands; `bin/cgqa` is a
deprecated alias).

1. Check graph-assay itself (what CI runs; no tool build needed): `npm ci --ignore-scripts` (the type checker, a dev dependency), then `node bin/graph-assay check`.
2. Install the SCIP indexers and build both tools at their pinned versions, where graph-assay looks
   for them: `node bin/graph-assay setup` (`--dry-run` shows the steps; `--codegraph <commit>` builds
   another commit; `--no-cgr` and friends skip parts).
3. Replay the fixtures: `node bin/graph-assay replay default`. Each fixture prints
   BROKEN, FIXED, GUESSED or CHANGED next to its upstream issue number.
4. Run the oracle on any repo you have checked out:
   `node bin/graph-assay oracle <name> <path to repo> <ts|python|go|jvm>`. Add
   `CGQA_SUBJECT=code-graph-rag` to measure the other tool (environment variables keep the prefix
   from the project's old name, codegraph-qa).
5. Rank what it found: `node bin/graph-assay triage`. To explain one call site, use
   `node bin/graph-assay site <name> <file:line>`.

`node bin/graph-assay config` prints every resolved path. Each can be overridden by an environment
variable or `~/.config/graph-assay/config.json`.

## Project Structure

| Path | Purpose |
|---|---|
| `bin/graph-assay` | The command-line entry point |
| `SPEC.md` | Scoring semantics: units, tracks, equivalences, verdicts, failure policy |
| `lib/` | Shared code: paths (`config.ts`), the snapshot contract, one adapter per tool (`subjects/`), SCIP reading, fixture expectations, run manifests, adapter conformance |
| `schema/` | JSON Schemas for snapshots and fixture expectations |
| `oracle/` | The compiler oracle, per-language SCIP wrappers, and self-tests with a mutation pass (`oracle/test/`) |
| `fixtures/` | Bug repros: `oracle-candidates/` (codegraph), `cgr-candidates/` (code-graph-rag), `cbm-candidates/` (codebase-memory-mcp), `crg-candidates/` (code-review-graph) |
| `metamorphic/`, `differential/` | Graph-must-not-change checks, execution-mode and build-vs-build diffs |
| `corpus/` | The preregistered public corpus: pinned commits, licenses, dev / held-out split |
| `benchmarks/`, `bench/` | Third-party benchmark scorers, tables, robustness and triage |
| `labels/` | Blind labelling of call sites for the oracle-noise estimate |
| `conformance/` | Awkward-case sources for the adapter conformance check |
| `docker/`, `Dockerfile`, `tools/` | Pinned reproduction, and build/setup scripts |

## Related Documentation

- [Usage Guide](USAGE.md): what each workflow is for and how to read the results
- [Technical Reference](TECHNICAL.md): architecture, every file, configuration, reproduction, limits
- [SPEC.md](SPEC.md): what is scored and how
- [RESULTS.md](RESULTS.md): every published results release, which numbers are current, and how to cite them ([CITATION.cff](CITATION.cff))
- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md) (graph-assay indexes untrusted code; read before running it on a repo), [AGENTS.md](AGENTS.md) (for coding agents)

<!-- docvet:anchors
CGQA_SUBJECT -> oracle/run.sh
--dry-run -> tools/setup.sh
cgr-candidates -> fixtures/replay.mts
cbm-candidates -> fixtures/replay.mts
crg-candidates -> fixtures/replay.mts
node:sqlite -> lib/subjects/codegraph.ts
-->
