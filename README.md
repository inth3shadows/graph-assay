# graph-assay

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) ![Node 22.18–24](https://img.shields.io/badge/node-22.18%E2%80%9324-339933.svg) [![ci](https://github.com/inth3shadows/graph-assay/actions/workflows/ci.yml/badge.svg)](https://github.com/inth3shadows/graph-assay/actions/workflows/ci.yml)

**Accuracy testing for the code graphs AI agents query.** A code-graph tool (an MCP server or CLI that answers "who calls
this?" or "what breaks if I change this?") is only as good as its edges. graph-assay checks those edges against the
compiler, turns confirmed mistakes into small repros, and scores tools under a [published spec](SPEC.md).

[Results](#results) · [Languages](#languages) · [Start here](#start-here) · [How it works](#how-it-works) · [Quick start](#quick-start) · [Get involved](#get-involved) · [Documentation](#documentation)

## Results

Averages over six held-out repositories (three Python, three Go), in percent, with 95% intervals. Corpus v4, SPEC v9.0, from
[results-2026-12-v4-spec9](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-spec9). Tools are in
alphabetical order. **This is not a ranking.**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/results-dark.svg">
  <img src="assets/results-light.svg" width="880" alt="Average precision and recall of the four tools with 95% intervals, on call sites and on pairs. The table below has the same numbers.">
</picture>

| Tool, measured version | Call-site precision | Call-site recall | Pair precision | Pair recall |
|---|---|---|---|---|
| [code-graph-rag](https://github.com/vitali87/code-graph-rag) 0.7.180 | 96.7 [94.7–98.5] | 85.1 [72.6–94.7] | 91.6 [85.4–97.2] | 84.5 [70.3–94.8] |
| [code-review-graph](https://github.com/tirth8205/code-review-graph) 2.4.0 | 78.8 [60.8–94.7] | 43.1 [19.5–67.0] | 78.7 [60.8–94.3] | 43.8 [20.4–68.0] |
| [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) 0.12.1 | n/a | n/a | 84.6 [77.2–92.2] | 71.6 [62.7–79.8] |
| [codegraph](https://github.com/colbymchenry/codegraph) v1.6.7 | 97.0 [94.6–99.2] | 87.5 [85.0–90.4] | 96.7 [94.4–98.8] | 91.2 [87.2–95.2] |

**Precision** is how many of the calls a tool states as fact are right, among those the compiler can judge. Calls a tool marks as guesses are left out and earn
no recall. **Recall** is how many of the compiler's calls it finds. A **call site** is one call at one line. A **pair** is one
caller and one callee, however many calls link them. codebase-memory-mcp records no call-site lines, so only pairs apply to
it. **Held-out** repositories are kept out of the work on graph-assay's own rules until their results are published; **development** repositories are the ones
the rules are written on.

<details>
<summary><b>Python and Go separately</b> (three repositories each, so the intervals are wide)</summary>

| Language | Tool | Call-site precision | Call-site recall | Pair precision | Pair recall |
|---|---|---|---|---|---|
| Python | code-graph-rag | 94.9 [92.2–96.2] | 73.7 [59.0–81.5] | 84.9 [78.9–89.3] | 72.0 [53.8–81.6] |
| Python | code-review-graph | 98.0 [95.1–99.7] | 72.7 [64.6–84.8] | 96.9 [93.0–99.6] | 73.1 [65.1–83.9] |
| Python | codebase-memory-mcp | n/a | n/a | 93.4 [85.0–97.8] | 69.9 [60.9–83.2] |
| Python | codegraph | 94.8 [92.1–98.3] | 85.3 [84.0–87.3] | 94.8 [92.0–98.6] | 86.7 [84.6–88.4] |
| Go | code-graph-rag | 98.5 [96.4–99.8] | 96.6 [94.6–98.7] | 98.3 [96.3–99.6] | 96.9 [95.0–98.8] |
| Go | code-review-graph | 59.6 [39.7–75.1] | 13.6 [6.5–26.1] | 60.6 [41.6–78.8] | 14.4 [7.0–26.7] |
| Go | codebase-memory-mcp | n/a | n/a | 75.9 [73.5–77.6] | 73.3 [56.5–83.3] |
| Go | codegraph | 99.2 [98.2–99.8] | 89.6 [85.2–93.7] | 98.6 [97.0–99.8] | 95.6 [91.9–98.9] |

</details>

Before you quote a number:

- **Conflict of interest.** graph-assay's maintainer also contributes to codegraph (17 merged pull requests as of 2026-12-21).
- **The averages hide differences.** The order of the tools changes with the language and the column. Between codegraph and
  code-graph-rag, only the difference in average pair precision has an interval that excludes zero.
- **The run was not fully blind.** The held-out repositories were read in a search for codegraph bugs earlier on the day of the
  run. The measured builds were released before that reading, so it could not have changed them. graph-assay's
  own rules were not blind: SPEC v9.0 came after that reading and was checked on development repositories. It lowered
  code-graph-rag's call-site precision from 98.8 to 96.7 and changed no other score in the first table
  ([errata](corpus/ERRATA.md)).
- **Newer versions of the scoring rules would move these averages,** code-graph-rag's call-site precision by two points. SPEC v16.0 (2027-01-01) corrects five counting
  errors. SPEC v18.0 (2027-01-02) no longer counts a link to a Python class that is only passed along as a right call. On the same recorded run,
  code-graph-rag's call-site precision would fall from 96.7 to 95.8 by the first and to 94.7 by the second. codegraph's pair precision would
  rise from 96.7 to 97.3, the largest gain of the four tools. The intervals of two more differences between these two would then
  exclude zero, both in codegraph's favour: pair recall and call-site precision. That of the difference in call-site precision between
  code-graph-rag and code-review-graph would no longer exclude it. On Python alone, where the two are level in the published call-site precision (94.9 for code-graph-rag,
  94.8 for codegraph), it would be 90.9 against 94.6. The second change reaches only tools that give columns ([changelog](CHANGELOG.md)).
  The table keeps the published values.
- **The compiler reference is not perfect.** On a sample from the development repositories, labelled blind by AI models, it
  was right on 94.5% of Python calls and 96.2% of Go calls. code-graph-rag uses the same Go type checker as the reference, so
  the two are not independent on Go.
- **Only Python and Go count.** A tool can do better or worse on other [languages](#languages).
- **These scores cover the graph a tool stores, not the answer an agent gets.** A tool's own command can return less than its
  graph holds. The [answer track](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-answers)
  measures that (development results).
- **Most of the scored calls are in tests,** about 79%.
- **These are the measured versions,** not always the latest.

[RESULTS.md](RESULTS.md) lists every release and says which numbers are current.

## Languages

A language counts in the held-out averages only once a blind labelled sample shows that the compiler reference is reliable
enough for it ([SPEC §9](SPEC.md)).

| Language | Compare a tool with the compiler | In the held-out averages above |
|---|---|---|
| Python, Go | yes | yes |
| JavaScript | yes | no: three held-out repositories were measured, but the labelled sample does not cover them well enough |
| TypeScript | yes | no: the labelled sample does not cover it well enough, and corpus v4 holds out no TypeScript repository |
| Java, Kotlin | yes, with Docker | no: no labelled sample and no held-out repositories yet |
| Rust | yes, with Docker, for a repository with a root `Cargo.toml` and a tracked `Cargo.lock` | no: no labelled sample and no held-out repositories yet |
| C#, C, C++ | not yet | no: [proposed](https://github.com/inth3shadows/graph-assay/issues/368) for after the next corpus |
| Ruby, PHP | not yet | no: the same proposal first tries whether a good enough reference exists |

The next corpus is Python and Go again, with repositories
[drawn at random](https://github.com/inth3shadows/graph-assay/issues/108) from a GitHub search with fixed criteria, not chosen by hand.

## What a wrong edge looks like

```ts
// writer.ts
export class StoreWriter { close(): void {} }

// use.ts
export function run() {
  const writer = DatabaseConnection.initialize('x');   // returns a DatabaseConnection
  writer.close();                                      // calls DatabaseConnection.close
}
```

An older codegraph build linked `writer.close()` to `StoreWriter.close`, a method of an unrelated class. An agent that asks
what `run` calls is then sent to the wrong file, with nothing to show that the answer is wrong. graph-assay keeps the case as
a [fixture](fixtures/oracle-candidates/issue-2946) and replays it on any build:

```console
$ node bin/graph-assay replay <old build>/dist/bin/codegraph.js issue-2946
BROKEN   #2946   issue-2946             run -calls-> writer.ts:StoreWriter::close
BROKEN 1
```

That build is codegraph at commit `f72c9d2e` (version 1.6.2). The bug was reported as
[colbymchenry/codegraph#2946](https://github.com/colbymchenry/codegraph/issues/2946), and the fixture reads FIXED on v1.6.7,
the version `setup` installs.

## Start here

- **You maintain a tool and came from a bug report.** Clone graph-assay (step 1 of the [quick start](#quick-start)) and replay
  the fixture your report names on your own build:

  ```sh
  # codegraph
  node bin/graph-assay replay <your build>/dist/bin/codegraph.js issue-2946
  # another tool: its name, its fixture folder, its executable
  node bin/graph-assay replay --subject <tool> --root fixtures/<folder> <your executable> <fixture>
  ```

  The folders are [cgr-candidates](fixtures/cgr-candidates/README.md) (code-graph-rag),
  [cbm-candidates](fixtures/cbm-candidates/README.md) (codebase-memory-mcp) and
  [crg-candidates](fixtures/crg-candidates/README.md) (code-review-graph).

  Where the system refuses `unshare` (Ubuntu 24.04 does), code-graph-rag also needs the Docker sandbox image that `setup`
  builds on Linux. In that sandbox, a Python tool's virtual environment must be made from `/usr/bin/python3.12`. If your build
  runs from a source checkout, also set `GRAPH_ASSAY_SANDBOX_RO=<checkout>`.
- **You maintain a tool and want to catch known bugs before a merge.** The [GitHub Action](action.yml) replays the fixtures on
  a pull request's build and on its merge base. It needs no token and posts no comment. It supports codegraph, code-graph-rag
  and codebase-memory-mcp, not yet code-review-graph. The [Usage Guide](USAGE.md) has a workflow for codegraph under "Gate
  your own pull requests on the known bugs". The other two need their own build steps, and code-graph-rag the sandbox image.
- **You are choosing a tool.** Open "Python and Go separately" above, then run step 4 of the quick start on your own
  repository. It shows where the tool and the compiler disagree. It does not print a score.
- **You think a score or a rule is wrong.** [Open an issue](https://github.com/inth3shadows/graph-assay/issues) with the
  call site. The rules are versioned, and corrections are published.

## How it works

Every check compares a tool's graph with a second source and reports where they disagree.

| Check | Compares the graph with |
|---|---|
| **Compiler oracle** (`oracle/`) | A SCIP index of the same checkout, which resolves each call with a real type checker: `scip-typescript` (also JavaScript), `scip-python`, `scip-go`, `scip-java` (also Kotlin). It finds wrong and missing edges at each call site and sorts them by cause |
| **Fixtures** (`fixtures/`) | The wrong and right edges recorded for each confirmed bug. A person confirms the bug first; `tools/reduce.ts` can then shrink the TypeScript, Python or Go example |
| **Metamorphic checks** (`metamorphic/`) | The same repository after a change that must not alter its graph, such as shifting every line down |
| **Differentials** (`differential/`) | Another build, another execution mode, or a fresh index after an incremental update |
| **Benchmarks** (`benchmarks/`) | The PyCG call graphs for Python. As diagnostics only: Jelly's call graphs for JavaScript, and the definitions ctags finds in nine languages |

Each tool plugs in through one adapter (`lib/subjects/`) that exports a graph snapshot. The scorers read only snapshots, so
every tool is scored by the same code, and a new tool needs a new adapter, not new scorers
([Adding a subject](TECHNICAL.md#adding-a-subject)).

## Quick start

You need:

- `git` 2.38 or newer
- Node 22.18 to 24, but not 23.0–23.5
- Linux on x86_64 with Python 3.12, to set up all four tools. Elsewhere `setup` stops at a tool it cannot install and names the
  flag that skips it, such as `--no-cbm` or `--no-cgr`
- Go, to check Go repositories
- Docker, for Java and Kotlin, for the sandbox on Ubuntu 24.04, and for the full reproduction

graph-assay runs other tools on code it did not write. Read [SECURITY.md](SECURITY.md) before you use it on a repository you do
not trust.

1. Get graph-assay and check it. This needs no tool build and is what CI runs:

   ```sh
   git clone https://github.com/inth3shadows/graph-assay && cd graph-assay
   npm ci --ignore-scripts
   node bin/graph-assay check
   ```

2. Install the compiler indexers and the measured tools at their pinned versions. `--dry-run` only prints the
   steps, and `--codegraph <commit>` builds another codegraph commit:

   ```sh
   node bin/graph-assay setup
   ```

3. Replay the codegraph fixtures. Each one reads BROKEN, FIXED, GUESSED or CHANGED:

   ```sh
   node bin/graph-assay replay default
   ```

4. Compare codegraph with the compiler on a repository you have checked out. It prints the wrong edges by cause and
   names the file that lists the missed calls:

   ```sh
   node bin/graph-assay oracle <name> <path to repo> <ts|python|go|jvm|rust>
   ```

   To explain one call site, run `node bin/graph-assay site <name> <file:line>`. To measure another tool, set `CGQA_SUBJECT`
   to its name, for example `CGQA_SUBJECT=code-graph-rag` (the prefix comes from the project's old name, codegraph-qa).
   On a Go repository, code-graph-rag's Go type checker is off by default, and nothing says so. It needs `CGQA_CGR_GO` (an
   install of Go 1.27.2 or newer) and `CGQA_CGR_GOMODCACHE` (a module cache that already holds the checker's modules and the
   repository's, because the run is offline). Without all of that, its result is not comparable with the table above.

**Packages outside the repository.** With bubblewrap, the reference reads an installed package, a `.venv` or an editable install only when it lies in the
checkout. If one leads to another folder, the run names it and prints the setting that opens it: `GRAPH_ASSAY_INDEX_RO=/abs/folder[:/abs/other]`. Set it
only for a repository you trust. Without it, imports from there stay unresolved, and the results record that (`notOpened`). [SECURITY.md](SECURITY.md) has the
exceptions.

`node bin/graph-assay help` lists every command, and `node bin/graph-assay config` prints every path it uses.

## Project status

SPEC v18.0 is in force. v10.0 changed who the caller is for a call in a Python default value or class base, so it can move the
function-pair scores of Python repositories. v11.0 no longer scores a correct link to a class named like a Python
builtin as wrong, so it can raise their precision. v12.0 no longer reads a package whose name ends in "local" as local
variables; no index kept from a measured repository has one. v13.0 counts a store that cannot be read within fixed
limits as that tool's failure; no store we measured comes near one. v14.0 adds Rust as a diagnostic language, shown and in no
average, and changes nothing for the others. v15.0 keeps folders outside a checkout closed to the reference's indexers unless you name
them; no checkout of a recorded run has an install that leads outside. v16.0 corrects five counting errors and by itself would move the averages above
by less than one point (see "Before you quote a number"). v17.0 gives a tool no result, instead of 0%, where graph-assay could not
start it or the run was stopped; no published score comes from such a case. v18.0 no longer counts a Python class or function that is only passed
along as a right call; it would lower code-graph-rag's call-site precision by another 1.1 points and change no other tool's. The published scores stand under SPEC v9.0 until a rescore is published. The fixture corpus holds 148 codegraph
repros (145 name the upstream issue or PR they reproduce, 128 distinct), plus 7 for code-graph-rag.
codebase-memory-mcp also has 5 repros of its own; code-review-graph 12 repros. One codegraph fixture is a decoy: it guards
against a wrong guess instead of reproducing a bug.

**Neutrality.** No tool is scored against itself, every tool goes through the same adapter contract, and scoring rules are
versioned. Nothing about a tool is published until two weeks after its maintainers are sent its first results, except
ordinary bug reports on its own tracker, which carry none of its results. Results of later runs are sent to them a
shorter time before they are published.

## Get involved

- **Report a wrong score or rule:** [open an issue](https://github.com/inth3shadows/graph-assay/issues) with the call site and
  what the compiler says.
- **Add a tool:** write one adapter ([Adding a subject](TECHNICAL.md#adding-a-subject)). No scorer changes.
- **Change the code:** start from an issue, and see the standard procedure in [AGENTS.md](AGENTS.md).
  `node bin/graph-assay check` must pass.
- **See what is next:** [all open work, by priority](https://github.com/inth3shadows/graph-assay/issues/71).
- **Report a vulnerability** in private, as [SECURITY.md](SECURITY.md) says.

## Documentation

- [Usage Guide](USAGE.md): what each workflow is for and how to read the results
- [Technical Reference](TECHNICAL.md): architecture, every file, configuration, Docker reproduction, limits
- [SPEC.md](SPEC.md): what is scored and how
- [RESULTS.md](RESULTS.md): every results release, and how to cite one ([CITATION.cff](CITATION.cff))
- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md), [AGENTS.md](AGENTS.md) (for coding agents)

<!-- docvet:anchors
--dry-run -> tools/setup.sh
--codegraph -> tools/setup.sh
--no-cbm -> tools/setup.sh
--no-cgr -> tools/setup.sh
CGQA_CGR_GO -> lib/subjects/code-graph-rag.ts
CGQA_CGR_GOMODCACHE -> lib/subjects/code-graph-rag.ts
CGQA_SUBJECT -> oracle/run.sh
GRAPH_ASSAY_SANDBOX_RO -> lib/sandbox.ts
-->
