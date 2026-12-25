# Scoring the answer track (#242)

[SPEC §3](../SPEC.md#answer-track) defines the track: its units, verdicts, measures and averages. The
[preregistration](PREREGISTRATION.md) fixes which functions are sampled and how each CLI is asked. This file holds
the commands, what the scorer reads, and what it refuses.

## Commands

```sh
node answers/capture.ts <subject> <sample.json> <scratch-dir> <scip-dir> <corpus-file> <answers.json>
node answers/score.ts <sample.json> <answers.json> <scratch-dir> <scip-dir> <corpus-file> <tables.json> <score.json>
```

1. Draw the sample with `answers/sample.ts`.
2. Fill the scratch directory with `answers/index.ts`: `<subject>/<repo>/repo` and `snapshot.json` for every sampled
   repository. A repository a subject failed to index has no snapshot, and capture and scoring then refuse the subject's
   whole run rather than score it.
3. Capture. It wraps the frozen `answers/ask.ts`, which asks each question twice and saves the first response.
4. Score. Use the SCIP directory and the `tables.json` of one corpus run: they must share a run directory
   (`<run>/scip`, `<run>/tables.json`). The tables say which languages are diagnostic (SPEC §9).

`tools/repro.ts --corpus v4` ends with this step. `node answers/stage.ts <run> <subject>...` does all four over a finished `tools/repro.ts --corpus v4` run directory, inside
the reproduction image, started with `--security-opt seccomp=unconfined` as the reproduction is (TECHNICAL.md). The run must be
complete, and a dev run's tables of this SPEC major. Without `--questions v5` (below) it writes only under `<run>/answers/`, which must not exist yet:

- `stage.json`: the status of the stage and of each subject, with the sha256 of the sample, the captures and the scores.
- `captures/` and `scores/`: what steps 3 and 4 write. `dumps/`, `drawn-sample.json`, `logs/` and `scratch/` are what they were made from.
- A subject that failed to index a sampled repository is `not-indexed`: it is not asked and has no score (SPEC §3). It is the
  subject's failure only when the run recorded the same one, for the same tool and repository. Any other failed index may be
  the machine's (killed, timed out, a full disk, a missing program), so the subject is `failed` and so is the stage.
- Every tool must be the build the run used, with the same Go and type-checker setting for code-graph-rag. Switches in the
  environment that change the questions, a tool or the oracle do not reach the steps.
- Go modules missing from `CGQA_CGR_GOMODCACHE` stop the stage before any index: code-graph-rag would otherwise index without
  its Go type checker. The reproduction downloads them into its own container, so a stage in a new container needs that cache
  filled first, unless the repositories have no dependencies.
- A held-out run is asked with the committed sample and never scored. The stage refuses one with a repository missing or with
  other builds than the canonical held-out run's, and stops when its own draw differs from that sample. `--recorded <dir>`, a directory of
  `<subject>.json` captures, counts the questions answered otherwise than there (the preregistration's entry of 2026-12-22, #334).
  The reproduction does not pass it, and the stage does not run again over its `answers/`: compare those captures with `differentAnswers` (`answers/stage.ts`).
- `--questions v5` asks a dev run the next corpus's kind of questions (`answers/PREREGISTRATION-v5.md`, #224) instead of corpus v4's, and writes only to `<run>/answers-v5/`,
  which must not exist yet, so a run the reproduction made keeps its `answers/`.
  `answers/sample-v5.ts` draws them over the run's Python and Go rows, with the code of the tree the stage runs from. `v4.txt` there holds the
  run's rows, those of other languages too; there are no `dumps/`, and `stage.json` has `questions: "v5"`. Such answers are exploratory. The list of declining texts is completed from them.
  Any held-out run is refused: no held-out question is asked before the preregistration holds that list and the rule for a canonical run (#334).
  The draw needs a checkout of each repository from a subject other than codegraph, which every full run has.

The scorer prints one table (each cell is the mean over its questions, then the pooled rate), a second one for a sample with groups (below), and writes the per-question
rows, the counts and the hashes. The stored baseline covers the full sample even if `ASK_REPOS` limits which questions
the collector asks.

Every result is a development result, whichever split it comes from, also when the reproduction made it: no rule of this SPEC
version makes one canonical (SPEC §3, §10), and corpus v4 gets no canonical answer run (`PREREGISTRATION.md`, 2026-12-22, #334). The table's first line and the JSON's `split` name the split.

## How rows are read

- Nodes map to definitions as the function-pair track maps them, including module-level callers. The unit is the pair
  of definitions, not the row: a row that only references F counts when another node of the same definition (a nested
  function, a constant in a file) calls F.
- **Caller rule:** the sample decides it, by the `rule` it records. A sample of `answers/sample.ts` (corpus v4) is scored with the
  frozen `answers/pairs-full.ts`, the rule of SPEC v9; one of `answers/sample-v5.ts` with the pairs of `oracle/pairs.ts`, the rule of
  SPEC v10. A sample that names neither is refused. The result's `callerRule` and the table's first line name the rule used.
- **Groups and outcomes** (SPEC §3, v10.3): a sample of `answers/sample-v5.ts` marks each question `called` or `nobody`. Every row then names its
  `group`, and each "who calls F" row its `outcome`; `unread` marks a failure where the tool reported callers and no row could be read. The
  JSON's `outcomes` and the second table hold the counts and rates. "What does F call" of the "nobody" group is checked against the
  sample and left out of the rows. A result of corpus v4's sample has none of these fields.
- **Declined** is read from the last reply only, by the texts `answers/PREREGISTRATION-v5.md` lists for that tool (`DECLINES` in `answers/score.ts`).
- **Target not shown** means the reply gave no node for its target. One that maps to no oracle definition but has F's name, file and
  line does show it, though it also counts as an unknown target.
- A wrong pair needs an oracle reference named like the callee in the caller. A pair only decorators carry is unaligned.
- **Skipped** covers a Go composite literal, a read of a Python property, a framework edge at its target's declaration,
  a pair only skipped oracle sites carry (a Go conversion `T(x)`, a JavaScript alias of a required module's member), and
  a path the corpus row excludes. The frozen oracle dump lists no skipped pairs; the oracle pairs, and so the sample,
  do not depend on them.
- **Wrong target:** a target node that maps to another definition, or to none and does not have F's name and a
  span that holds F's definition line.
- **Not a call:** codegraph's label lists relations besides `calls` (`[imports, references]`, `[navigates]`), so a label
  on a pair the snapshot does call changes nothing. Capture reads that list and the `(calls itself)` mark, which the
  frozen collector leaves in the name, and finds the node such a row names.
- **Guessed by name:** code-review-graph's `callers_of` also returns calls it stored with only a bare name, and marks
  each such row `target_resolution: unresolved`. The frozen collector does not keep the mark, so the scorer reads the same fact
  from the snapshot's unresolved calls. On the 2026-12-13 dev run the two agreed on all 506 returned definitions in answered questions. Its
  `callees_of` returns bare names with no definition behind them, which are unmapped. code-graph-rag and
  codebase-memory-mcp export no unresolved calls, so this rule cannot find a name match of theirs.

## What the scorer refuses

- A sample whose oracle pairs differ from the pinned SCIP indexes.
- A question whose group is missing, unknown or does not match its callers or stratum, and a corpus v4 sample with groups.
- Any changed input. Capture records hashes of the corpus file, the sample, and each repository's snapshot, SCIP index
  and source files (tracked files and every file the index or snapshot names inside the repository; a name outside it,
  or a link that leads out, hashes as missing, as the oracle reads it as empty: #325), and checks the sample and the repository
  inputs again after collection. It also records a hash of the answers. That hash sits in the same file, so it catches
  an accidental edit, not a deliberate one; the result records the hash of the whole answer file.
- Answers without capture hashes, from another subject build, with node coordinates the snapshot does not hold, given
  twice, or for a question outside the sample. Where the collector made up a file node, its file must be in the snapshot.
- Tables outside the SCIP indexes' run directory, of another corpus file or spec major, or that do not cover a sampled repository or gate a sampled language.
- Tables for another split than the one the corpus file puts a sampled repository in, or that name none.
  `bench/tables.ts --split all` tables are refused too: one result never mixes splits.
