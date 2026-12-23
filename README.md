# graph-assay

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) ![Node 22.18–24](https://img.shields.io/badge/node-22.18%E2%80%9324-339933.svg) [![ci](https://github.com/inth3shadows/graph-assay/actions/workflows/ci.yml/badge.svg)](https://github.com/inth3shadows/graph-assay/actions/workflows/ci.yml)

**Accuracy testing for the code graphs AI agents query.** A code-graph tool (an MCP server or CLI that answers "who calls
this?" or "what breaks if I change this?") is only as good as its edges. graph-assay checks those edges against the
compiler, turns confirmed mistakes into small repros, and scores tools under a [published spec](SPEC.md).

[Results](#results) · [Start here](#start-here) · [How it works](#how-it-works) · [Quick start](#quick-start) · [Documentation](#documentation)

## Results

Averages over six held-out repositories (three Python, three Go), in percent, with 95% intervals. Corpus v4, SPEC v9.0, from
[results-2026-12-v4-spec9](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-spec9). Tools are in
alphabetical order. **This is not a ranking.**

| Tool, measured version | Call-site precision | Call-site recall | Pair precision | Pair recall |
|---|---|---|---|---|
| [code-graph-rag](https://github.com/vitali87/code-graph-rag) 0.7.180 | 96.7 [94.7–98.5] | 85.1 [72.6–94.7] | 91.6 [85.4–97.2] | 84.5 [70.3–94.8] |
| [code-review-graph](https://github.com/tirth8205/code-review-graph) 2.4.0 | 78.8 [60.8–94.7] | 43.1 [19.5–67.0] | 78.7 [60.8–94.3] | 43.8 [20.4–68.0] |
| [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) 0.12.1 | n/a | n/a | 84.6 [77.2–92.2] | 71.6 [62.7–79.8] |
| [codegraph](https://github.com/colbymchenry/codegraph) v1.6.7 | 97.0 [94.6–99.2] | 87.5 [85.0–90.4] | 96.7 [94.4–98.8] | 91.2 [87.2–95.2] |

**Precision** is how many of the calls a tool links are right. **Recall** is how many of the compiler's calls it finds. A
**call site** is one call at one line. A **pair** is one caller and one callee, however many calls link them.
codebase-memory-mcp records no call-site lines, so only pairs apply to it.

Before you quote a number:

- **The intervals are wide.** Between codegraph and code-graph-rag, only the difference in pair precision has an interval
  that excludes zero.
- **An average can hide a split.** code-review-graph's call-site precision is 98.0 on Python and 59.6 on Go.
- **Conflict of interest.** graph-assay's maintainer also contributes to codegraph (17 merged pull requests as of 2026-12-21).
- **The held-out repositories were not fully unseen.** They were read in a search for codegraph bugs earlier on the day of the
  run. The measured builds were already released, so these scores are not affected ([errata](corpus/ERRATA.md)).
- **The compiler reference is not perfect.** On a sample from the development repositories, labelled blind by AI models, it
  was right on 94.5% of Python calls and 96.2% of Go calls.
- **Most of the scored calls are in tests,** about 79%.
- **These are the measured versions,** not always the latest. Three JavaScript repositories were also measured but are left out
  of the averages, because the check on the compiler reference does not cover them well enough ([SPEC §9](SPEC.md)).

[RESULTS.md](RESULTS.md) lists every release and says which numbers are current.

## What a wrong edge looks like

```ts
// use.ts
const writer = DatabaseConnection.initialize('x');   // returns a DatabaseConnection
writer.close();                                      // calls DatabaseConnection.close
```

An older codegraph build linked that call to `StoreWriter.close`, a method of an unrelated class. An agent that asks what
`run` calls is then sent to the wrong file, with nothing to show that the answer is wrong. graph-assay keeps the case as a
[fixture](fixtures/oracle-candidates/issue-2946) and replays it on any build:

```console
$ node bin/graph-assay replay default issue-2580 issue-2946
FIXED    #2580   issue-2580
BROKEN   #2946   issue-2946             run -calls-> writer.ts:StoreWriter::close
```

That output is from a codegraph development build, version 1.6.2. The bug was reported as
[colbymchenry/codegraph#2946](https://github.com/colbymchenry/codegraph/issues/2946), and the fixture reads FIXED on v1.6.7.

## Start here

- **You maintain a code-graph tool.** Replay the known bugs on each pull request with the
  [GitHub Action](action.yml). It compares the pull request's build with its merge base, needs no token and posts nothing.
  It has fixture sets for codegraph, code-graph-rag and codebase-memory-mcp. The workflow to copy is in the
  [Usage Guide](USAGE.md), under "Gate your own pull requests on the known bugs".
- **You are choosing a tool.** Read the results for your language in the release notes, not only the averages above. Then run
  the check on your own repository (step 4 below), because scores differ a lot between repositories.
- **You think a score or a rule is wrong.** [Open an issue](https://github.com/inth3shadows/graph-assay/issues) with the
  call site. The rules are versioned, and corrections are published.

## How it works

Every check compares a tool's graph with something independent and reports where they disagree.

| Check | Compares the graph with |
|---|---|
| **Compiler oracle** (`oracle/`) | A SCIP index of the same checkout, which resolves each call with a real type checker: `scip-typescript` (also JavaScript), `scip-python`, `scip-go`, `scip-java` (also Kotlin). It finds wrong and missing edges, call site by call site |
| **Fixtures** (`fixtures/`) | The wrong and right edges recorded for each confirmed bug. A person confirms the bug first; `tools/reduce.ts` can then shrink the TypeScript, Python or Go example |
| **Metamorphic checks** (`metamorphic/`) | The same repository after a change that must not alter its graph, such as shifting every line down |
| **Differentials** (`differential/`) | Another build, another execution mode, or a fresh index after an incremental update |
| **Benchmarks** (`benchmarks/`, `bench/`) | Third-party call graphs: PyCG for Python, Jelly's for JavaScript (diagnostic only) |

Each tool plugs in through one adapter (`lib/subjects/`) that exports a graph snapshot. The scorers read only snapshots, so
every tool is scored by the same code, and a new tool needs a new adapter, not new scorers
([Adding a subject](TECHNICAL.md#adding-a-subject)).

## Quick start

You need:

- `git` 2.38 or newer
- Node 22.18 to 24, but not 23.0–23.5
- Python 3 for code-graph-rag and code-review-graph (3.12 on x86_64 gets the hash-locked install)
- Go, to check Go repositories
- Docker, for Java and Kotlin, for the isolated sandbox on Ubuntu 24.04, and for the full reproduction

graph-assay runs other tools on code it did not write. Read [SECURITY.md](SECURITY.md) before you use it on a repository you do
not trust.

1. Get graph-assay and check it. This needs no tool build and is what CI runs:

   ```sh
   git clone https://github.com/inth3shadows/graph-assay && cd graph-assay
   npm ci --ignore-scripts
   node bin/graph-assay check
   ```

2. Install the compiler indexers and the measured tools at their pinned versions. `--dry-run` prints the steps first, and
   flags such as `--no-cgr` skip a part:

   ```sh
   node bin/graph-assay setup
   ```

3. Replay the codegraph fixtures. Each one reads BROKEN, FIXED, GUESSED or CHANGED:

   ```sh
   node bin/graph-assay replay default
   ```

4. Check codegraph on a repository you have checked out, then rank its bugs by how many points each one costs the score:

   ```sh
   node bin/graph-assay oracle <name> <path to repo> <ts|python|go|jvm>
   node bin/graph-assay triage
   ```

   Set `CGQA_SUBJECT=code-graph-rag` (or another tool's name) to measure a different tool. To explain one call site, run
   `node bin/graph-assay site <name> <file:line>`.

`node bin/graph-assay help` lists every command, and `node bin/graph-assay config` prints every path it uses.

## Project status

SPEC v9.5 is in force. Its changes since v9.0 move no published number. The fixture corpus holds 147 codegraph
repros (144 name the upstream issue or PR they reproduce, 128 distinct), plus 4 for code-graph-rag.
codebase-memory-mcp also has 2 repros of its own; code-review-graph 8 repros. One codegraph fixture is a decoy: it guards
against a wrong guess instead of reproducing a bug.

**Neutrality.** No tool is scored against itself, every tool goes through the same adapter contract, and scoring rules are
versioned. A tool's maintainers get its first scored results two weeks before they are published. Results of later runs are
sent to them a shorter time ahead.

## Documentation

- [Usage Guide](USAGE.md): what each workflow is for and how to read the results
- [Technical Reference](TECHNICAL.md): architecture, every file, configuration, Docker reproduction, limits
- [SPEC.md](SPEC.md): what is scored and how
- [RESULTS.md](RESULTS.md): every results release, and how to cite one ([CITATION.cff](CITATION.cff))
- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md), [AGENTS.md](AGENTS.md) (for coding agents)

<!-- docvet:anchors
--dry-run -> tools/setup.sh
--no-cgr -> tools/setup.sh
CGQA_SUBJECT -> oracle/run.sh
-->
