# Answer track: preregistered question sample and questions

Frozen 2026-12-06, before any corpus v4 held-out repository was cloned, indexed or read (#135 §4). The decision:
the answer track scores the held-out repositories as well as the dev ones, asks each tool through its own CLI
only, and its question sample is fixed before the held-out run. The held-out repositories have no oracle output
until that run, so what is frozen here is the procedure, as code with its hashes; the draw runs on the run's
oracle output, unchanged.

## What is asked
For each sampled function F, two questions: "who calls F" and "what does F call", through the tool's CLI, as
`answers/ask.ts` asks them (defaults kept except depth 1 where the default is transitive):

| tool | command |
|---|---|
| codegraph | `callers` / `callees <name> --file <file>` (text; default limit 20) |
| code-graph-rag | `graph resolve <name>`, then `graph callers` / `callees <qualified name>` (JSON; depth 1) |
| codebase-memory-mcp | `cli trace_path --function-name <name> --direction inbound/outbound --depth 1` |
| code-review-graph | `query callers_of` / `callees_of <name>` (JSON) |

Where a CLI asks which of several candidates is meant, the one in F's file nearest F's line is taken. Each tool
asks from its own index of the repository, made by `answers/index.ts` through the tool's sandboxed adapter, from a
copy with the tools' own config files removed (SPEC §11).

## The sample
`answers/sample.ts`, unchanged after this date:
- F is an oracle function or method definition (SCIP symbol ending in `().`, not a local) with at least one oracle
  caller on the SPEC §3 function-pair track (`answers/oracle-dump.ts`, `answers/pairs-full.ts`).
- Strata: language (the corpus row's) x oracle caller count: 1, 2-5, 6-20, >20.
- In each stratum, candidates sorted by (repository, symbol), shuffled with mulberry32 seed 135 (Fisher-Yates),
  first 6 taken (all when fewer). Every stratum is recorded with its population, empty ones too.
- Held-out: the nine v4 held-out rows (Python, Go, JavaScript), at most 72 functions, 144 questions. The oracle
  input is the held-out run's SCIP indexes; any subject's snapshot gives the same oracle pairs.

Held-out answers are not scored before the SPEC defines the answer track on the dev split.

## Code the frozen files import
The six files below import code that keeps changing on `main`: `oracle/` (the pair track), `differential/builds.ts`
(`readRepos`: the corpus language column), `lib/` (the subject adapters, whose `index()` runs every CLI in its
sandbox, `copyRepo`, snapshots) and `pins.env` (the tool builds). The held-out draw and questions run from the tree
of the commit that merges this file into `main` (recorded in #135 when it merges), not from a later `main`, so all of
that is pinned by that commit. The tool builds are those of the held-out run's image.

## Held-out commands
Run from that commit, on the held-out run's output directory `<out>` (layout of `tools/repro.ts`):
- Dump, per repository: `ORACLE_EXCLUDE=<the corpus row's exclude column> node answers/oracle-dump.ts
  <out>/work/w-<repo>-code-graph-rag/repo <out>/scip/<repo>-*.scip <lang> <out>/work/w-<repo>-code-graph-rag/snapshot.json
  <dump>`. `<lang>` is `python`, `go`, or `ts` for both TypeScript and JavaScript (as `tools/repro.ts` passes it). Any
  non-codegraph subject's snapshot gives the same oracle pairs (checked on dev); codegraph's work dir has none.
- Draw: `node answers/sample.ts corpus/v4.txt "<run id and image>" <sample.json> <dump>...` over the nine dumps.
- Index and ask, per subject: `node answers/index.ts <subject> <repos dir> <scratch> urllib3 falcon typer resty
  urfave-cli echo superagent find-my-way restify` (the repository list is required: the default is the dev list),
  then `node answers/ask.ts <subject> <sample.json> <scratch> <answers.json>`.

## Check that the promotion changed nothing
The dev spike's draw (branch `spike/answer-scoring`, `sample.json`, 72 functions) is reproduced item for item by
these files from the dev run `dev4-ca5d6aa`'s SCIP indexes and code-graph-rag snapshots (2026-12-06). The only
behaviour change from the spike: `answers/index.ts` removes the tools' config files before indexing (SPEC §11);
no dev repository holds one.

## Deviations
- **2026-12-22, a correction to the first paragraph of this file.** It says the freeze came before any held-out repository
  was cloned, indexed or read, and that none had oracle output until the run. Both are wrong: all nine had been indexed
  with the compiler indexers and read earlier on 2026-12-06, in a search for codegraph bugs (`corpus/ERRATA.md`,
  2026-12-22). The freeze did come before the held-out run. The seed and the number of questions per stratum were
  committed on 2026-12-05, before that reading, and nothing in the procedure or the sample changes.
- **2026-12-07, `answers/ask.ts`, code-graph-rag only.** The frozen file asked code-graph-rag with
  `graph resolve <name> --repo-path .` and `graph callers|callees <qualified name> --repo-path .`. The adapter runs
  the CLI from the sandbox's HOME, and code-graph-rag 0.7.180 (the held-out image's; the dev spike used 0.5.0) resolves
  `.` there, so all 140 held-out questions failed with `No project is indexed for <scratch>/<repo>/home ... Indexed
  projects: repo__<hash>` (status 3) and no answer was returned. Both calls now pass the repository's own path, the
  directory `answers/index.ts` indexed. Nothing else changed; the fix depends on no answer (none existed), the sample
  (`sample.json` sha256 `7f8176d980608eaece444f6046433c11547171567c79a89d9ae506314ae7a889`) is unchanged, and only
  code-graph-rag is asked again. ask.ts before: `e4ddd42842383c5ab76fa9d755bcbf13346cd8be4b59e35cb3d80001bf9bf1b6`.
- **2026-12-13, all four tools: the held-out questions are asked again, and only the new answers are scored.** The
  answers collected on 2026-12-07 were recorded before `answers/capture.ts` existed. They carry no hashes of the
  snapshots, SCIP indexes and sources they came from, so SPEC v8.7 §3 has them refused. They were never scored. This entry
  was written before the new run started.
  - The same: the sample (`sample.json` sha256 `7f8176d980608eaece444f6046433c11547171567c79a89d9ae506314ae7a889`, not drawn again), the
    six files below, the corpus file, the repository copies and SCIP indexes of the canonical held-out run, the tool
    builds (image `graph-assay-repro:main-e31a6ec`), `lib/subjects/` and `pins.env`.
  - Different: the code runs from `main` at `90e7d053ecc1dfc4ad811a34baf6a17aae50d2f3`, not from the preregistration's
    commit, because capture and scoring are only there. Of the code that indexes and asks, this changes `lib/sandbox.ts` alone
    (#278, how a timeout ends a process). Each repository is indexed again before it is asked.
  - Fixed in advance: one collection per tool. A tool's collection is repeated only if it stops before it has an answer
    file, and the reason is recorded here. The scoring rules are SPEC v8.7's, fixed on dev. A rule change that these
    answers prompt is validated on dev first (SPEC §9). The 2026-12-07 answers are used only to count how many responses
    differ from the new ones.
- **2026-12-22, the oracle the answers are scored against reads only files inside the repository (#325, SPEC v9.1).**
  A held-out Go index names the files `go test` generated in its build cache, outside the repository; the oracle no
  longer reads them or counts their definitions. None of the frozen files changes. Measured before this entry merged,
  with `answers/oracle-dump.ts` on the canonical held-out run's repository copies, snapshots and SCIP indexes, on
  `main` at `69d1ffd` and with the change: the oracle pairs of all nine repositories are identical, and each still
  numbers what `sample.json` records (resty 5410, urfave-cli 2282, echo 4254). Only the dump's map of definition
  places loses the symbols those build-cache files define (resty 8, urfave-cli 8, echo 24), and no sampled question
  names one as its function, a caller or a callee. So no truth set moves.
- **2026-12-22, corpus v4 gets no canonical answer run; its sample is committed, and its held-out questions are asked again
  only to compare (#334).** This entry merges before any run it affects.
  - The answers collected on 2026-12-13 are corpus v4's answer result. They were asked by hand, so they stay a development
    result (SPEC §3, §10). No later collection on these repositories replaces them, is combined with them, or is called
    canonical. Their scores are already published, from the same tool builds, so a rule that picks a canonical run now
    could not be fixed before the results were known.
  - The rule for a canonical answer run is written in the preregistration of the next held-out corpus, before any of that
    corpus's questions is asked.
  - The sample is committed as `answers/heldout-v4-sample.json`, byte for byte the file named above (sha256 `7f8176d9...`).
    A reproduction over every held-out row of `corpus/v4.txt` draws the sample again, with the dumps given in the order of the
    repositories' names (the order of the file's `inputs`). The draw must equal this file in every field except `oracle`,
    the free text that names the run it was drawn from. The questions are then asked with this file. If any other field
    differs, or the reproduction covers only some of the held-out rows, no held-out question is asked.
  - Checked before this entry, from the recorded held-out run (`runs/heldout-v4-e31a6ec`) on `main` at
    `198dc1b`: the draw equals the file in every field except `oracle`.
  - Held-out questions are asked again only of the canonical held-out run's builds (SPEC §3): codegraph at
    `1dd70eb2f9987e2110f8962557f467f6107a94ae`, code-graph-rag 0.7.180 (with Go 1.27.2), codebase-memory-mcp 0.12.1 and
    code-review-graph 2.4.0. A reproduction with any other build of any of them asks no held-out question. Nothing but a
    reproduction over every held-out row, as above, asks one again.
  - The new answers are used only to count, per tool, how many of its questions get a different answer than on 2026-12-13. They
    are not scored. A question's answer differs when only one of the two has an error, when the definition answered for
    differs, or when the set of returned rows differs. Definitions are compared by file, name, and first and last line. A row
    that maps to no definition is compared by its label, without the project name code-graph-rag derives from the index
    directory's path (`repo__` and eight hex digits). Raw response text is not compared: it holds such paths, and only the
    first 3,000 characters of each response are kept. Both sides are `answers/capture.ts` output, whose rows were mapped to
    definitions by the same code; if that code has changed since 2026-12-13, the recorded rows are mapped again with it
    first, so that a change in our parser never counts as a change in a tool's answer. Checked before this entry on the
    collections of 2026-12-07, mapped that way, and 2026-12-13: 1 answer differs for codebase-memory-mcp and none for the
    other three. As first recorded, without that mapping, 5 of codegraph's differ too, on identical responses.
  - A comparison that is published names the adapters that changed since the canonical held-out run and any tool that did not
    index a sampled repository. It also gives the counts of every other such collection started since this entry, or says
    that it did not finish.
  - These steps run from the tree the reproduction's image was built from, not from the preregistration's commit. The six
    files frozen on 2026-12-06 are unchanged since the entries above.
- **2026-12-23, the answer track keeps the caller rule it was drawn with (#322, SPEC v10.0).** SPEC v10.0 changes who the
  caller of a call in a Python default value, class base or class keyword is, on the function-pair track. The sample's
  eligibility and strata are defined above by the oracle callers on that track; they stay as `answers/pairs-full.ts` counts
  them, which is the rule of SPEC v9. None of the frozen files and neither the sample nor its truth sets change. A result scored
  from now on names SPEC v10.0 and, as `callerRule`, the rule its oracle pairs use. The next corpus takes the new rule on both
  tracks. This entry merges before any run it affects.

- **2026-12-25, the answer track keeps the rule for unanswered pairs it was drawn with (#262, SPEC v11.0).** SPEC v11.0 says that a Python
  call that names a class the index does not define is no answer against the pair it could stand for. This
  corpus's answers are judged by the frozen `answers/pairs-full.ts`, which has no such rule: there such a pair stays wrong. None of the frozen
  files, the sample or its truth sets change, and no answer score moves. The next corpus takes the rule on both tracks. This entry
  merges before any run it affects.

- **2026-12-28, `answers/pairs-full.ts` and `answers/oracle-dump.ts`, through files they import (SPEC v12.0).** Both are unchanged, but
  SPEC v12.0 corrects `oracle/symbols.ts` and `oracle/context.ts`, so a package whose name ends in "local" no longer reads as local
  variables. `pairs-full.ts` reads symbols through both, and `oracle-dump.ts` builds its units, pairs and definition sites from
  `oracle/context.ts`, `oracle/missing.ts` and `pairs-full.ts`, so a dump of a repository with such a package changes. `answers/sample.ts` is
  left as frozen and still leaves out the functions of such a package, and `pairs-full.ts` still takes a symbol with `#local ` in a file or
  folder name for a local one. No index of corpus v4 holds either, so the sample, its truth sets and
  every answer score stay as they are. This entry merges before any run it affects.
- **2027-01-01, `answers/oracle-dump.ts` turns off two rules that are newer than the sample (SPEC v16.0, #414).**
  `go-type-arguments` reads `Conv[int](1)` as a call, and `skip-conversion` takes every form of a Go conversion out of the
  function pairs. With them, a dump of a Go repository would hold pairs that the sample was not drawn from, and a question
  could change its group or its right answers. So the dump switches both off by name, and `answers/score.ts` does the same for
  every sample that names `answers/sample.ts`'s rule. The switch follows the rule a sample was drawn by, not the corpus.
  Nothing else in the file changes, and the other rules of SPEC v16.0 do not reach the function pairs. oracle-dump.ts before:
  `c2175511be7b1c99db3b39533a7565948aebcdeaf5e21b713a3dcf44f800a88c`. Measured before this entry merged, on corpus v4's
  recorded runs, on `main` at `cb6b940` and with the change: the dumps of all 14 repositories are byte for byte the same, made from the
  graphs of code-graph-rag, codebase-memory-mcp and code-review-graph, and so is every score of the held-out answers of 2026-12-13, for all
  four tools.
  This entry merges before any run it affects.

## Frozen files (sha256)
`answers/sample-test.ts` checks each line below against the file.

526a0c494bda19b6a79b82c6169f93d7baaa7c57e952a0abbcf1d732f672f83c  answers/sample.ts
ba760f31d63b303388f555011e2bde55b0ea10ac0a1c2767b1f696f502dcf0c1  answers/oracle-dump.ts
1a142ea9fa018845915733a2d5ff90ca8c6ce2c1bb42dd40c158a1b91f32373d  answers/pairs-full.ts
553ba21a6d367a326997363ae215655f3368154c9ffc086088aa272e7c59fe48  answers/index.ts
9146c1668d10df20c6b3547ee5bfedb0a4e198889b2f1fb85a561cc842d68e96  answers/ask.ts
3ca9d4afd21425087cf31893b8f9f63c81b0b8408db5e343ca76e5f8aa26ab9a  answers/package.json

The held-out sample, drawn from the canonical held-out run by the files above and committed on 2026-12-22 (see Deviations):

7f8176d980608eaece444f6046433c11547171567c79a89d9ae506314ae7a889  answers/heldout-v4-sample.json
