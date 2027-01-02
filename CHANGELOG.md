# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Scoring rules are versioned separately in
[SPEC.md](SPEC.md).

## [Unreleased]

### Published
- **Correction: corpus v4's held-out repositories were read before the published run** (`corpus/ERRATA.md`, 2026-12-22).
  They were indexed and read in a search for codegraph bugs earlier on the day of the run, 2026-12-06. The call-site,
  function-pair and answer scores are not affected: the measured builds were released before that. The fixture replay table is:
  nine of its 119 fixtures came from those repositories, and all nine count as BROKEN for codegraph. Later builds are not blind
  on the rows reported to their maintainers, and held-out tables made from now on name them.
- **Held-out results on corpus v4 for all four tools** (#109), from the 2026-12-06 run, tabled under SPEC v8.7 with every
  score unchanged; some interval ends in the new tools' tables moved, because those two tools are tabled apart.
  `results-2026-12-v4` has codegraph v1.6.7 and code-graph-rag 0.7.180. Its averages are not comparable with those of
  `results-2026-12`, which used other repositories and SPEC v7.0 (§12). `results-2026-12-v4-new-tools` has the first
  results for codebase-memory-mcp 0.12.1 and code-review-graph 2.4.0. The release notes state two known limits of the
  scoring rules where they apply (#316): a function passed as a value can count as a correct call on the call-site track,
  and a call in a Python signature is credited to the function. No rule changes here.

### Changed
- **A Python class or function that is only passed along is no right call any more, wherever its line ends** (SPEC v18.0, a major step, #433). A link to
  `A` in `return isinstance(x, A)` was wrong already, but in `if isinstance(x, A):` or `with pytest.raises(A):` it counted as right. SPEC §5
  (`py-value-use`) lists the forms that keep their verdict.
  - On corpus v4's recorded runs only code-graph-rag changes: 253 links, and one more that no longer counts as a repeat. Its call-site precision falls from 95.8 to 94.7 on the held-out repositories
    and from 90.2 to 89.8 on the development split. The published table says 96.7, from SPEC v9.0.
  - graph-assay's maintainer contributes to codegraph, which gains: its lead over code-graph-rag in that column grows from 1.1 points, with an interval
    that holds zero (-1.1 to 3.1), to 2.2 points, with one that does not (0.1 to 4.4). code-graph-rag's lead over code-review-graph falls from
    17.2 to 16.0 points. On Python alone, where the published call-site precision of the two is level (code-graph-rag 94.9, codegraph 94.8), it would be
    90.9 against 94.6.
  - The rule reaches only links whose column says which name they mean. Without its columns code-graph-rag would keep 95.8, and nothing in
    graph-assay notices a tool that stops giving them. Today it gives one on 74,423 of its 74,459 recorded call links.
  - Published tables are unchanged, and canonical tables refuse v17.x results until they are scored again.
- **A tool gets 0% on a repository only when it was started and then failed** (SPEC v17.0, a major step, #415, #420). Each of these used to count as
  the tool's failure and now gives no result, and the run says why: a sandbox that does not start, a file or an interpreter of the tool that is
  missing, and a tool that graph-assay refuses to start without isolation. `oracle/run.sh` exits 1 then, or 4 with `ORACLE_STEP=index`. The
  benchmark, fixture, robustness and sync runners end without a result instead of writing a failed row.
- **Ctrl-C while a tool indexes stops `oracle/run-all.sh`** (#420), also when it was started with `nohup` or `&`. It used to score that tool 0% and go on
  with the next repository. In the reproduction a signal still counts against the tool, which could send it there.
- **The reproduction refuses to start as `docker run -t` without `--init`** (#420): Ctrl-C would end the tool there, and not the run.
- No published number moves: the published results of codegraph and code-graph-rag list no failed repository. Canonical tables refuse v16.x results
  until they are scored again.
- **Five counting errors of the scorer are corrected** (SPEC v16.0, a major step, #414). Averages over corpus v4's held-out repositories move by
  less than one point, most for code-graph-rag's call-site precision (96.7 to 95.8) and codegraph's pair precision (96.7 to 97.3); on the
  development split, code-graph-rag's call-site precision falls from 92.5 to 90.2.
  graph-assay's maintainer contributes to codegraph, which gains the most. Published tables are unchanged, and canonical tables refuse
  v15.x results until they are scored again.
  - One call counts once in call-site precision, however many links a tool stores for it. A constructor call linked to the class and to its
    `__init__` counted as two right answers, and so did a link stored twice. The extra links are counted as `skip-repeated-link`.
  - A Go call with type arguments (`Conv[int](1)`) is a call for recall and for the caller-callee pairs, as it was for call-site precision.
  - A link at a decorator is out of call-site precision (`skip-decorator`), as decorators are out of recall.
  - A link at a Go conversion (`ID(1)`, `(*T)(x)`) is out of both tracks (`skip-conversion`).
  - In the robustness table, a run where the tool drew no link and the change added none has its own column, `no links`, and is out of the rate.
    All four tools had such runs, and they counted as clean.
  - Not changed: a wrong link without the call's text can go unjudged. SPEC §5 states the limit, and why judging it by its column is no cure.
- **A build is bounded in what it writes, by its memory limit** (`oracle/scip-java.sh`, `oracle/scip-rust.sh`). The container's folders are in
  memory now and count towards `ORACLE_INDEX_MEMORY`; the repository is mounted read-only and built as a copy. A build that reached the limit
  gives no index and says why, also when the build hides it: before, scip-java could go on with an older Java. The index itself is the same, so no
  score changes. Very large repositories may need a higher `ORACLE_INDEX_MEMORY`, which must be 1g or more for these two.
- **A Rust repository whose macro program ended early gives no index** (`oracle/scip-rust.sh`): rust-analyzer goes on without its macros then, and
  says nothing.
- **The containers that build Java and Rust repositories end when they should** (`oracle/container.sh`). A container ends within about a second
  when a process runs out of memory or the limit on processes is reached, instead of letting the build go on, and the message says which. Ctrl-C and `kill` leave no
  container behind, at any moment, and Ctrl-C during such a build stops `oracle/run-all.sh`, which used to report a failure and go on with the
  next repository.
  A Rust build that ran out of memory and hid it gives no index now. Indexes are the same as before, so no score changes.
- **Under bubblewrap the indexers read a folder outside the checkout only when you name it** (SPEC v15.0, a major step, #263). Before, they also read what a
  `.venv`, a path file in it, an untracked link in `node_modules` or the checkout's entry on PATH led to. A run now names each such folder and prints
  the setting that opens it, `GRAPH_ASSAY_INDEX_RO`; until then imports from there stay unresolved, and `out.json` lists it in `notOpened`. An
  install inside the checkout gives the same index from the same cache. A `.venv` that is committed but missing from the working tree is no longer read
  from the clone. `GRAPH_ASSAY_INDEX_ISOLATION=unshare` and `none` work as before. No recorded number moves, because no checkout of a recorded
  run has an install that leads outside. Canonical tables refuse v14.x results until they are scored again.
- **A Rust repository no longer asks about bubblewrap** (#263): Docker builds it, so a `bwrap` without an answer does not stop it.
- **A sandbox that gives no usable answer stops the run** (#263). Without an answer about the tools' sandbox no tool starts; without one about the
  indexers' no indexer does, and a reference in the cache needs none, unless the checkout leads to a folder outside it or lacks a `.venv` that its commit holds. It is no result about a tool or a repository. A sandbox that is certainly
  not there is passed over, with a warning when none is left, as before. A Docker that is installed but not running now stops the run where `unshare`
  does not work; `GRAPH_ASSAY_ISOLATION=none` runs without isolation. `oracle/run.sh` prints how the tool is isolated.
- **The version of a tool is asked in the sandbox** (#263), as its index is, from a new empty HOME. Without isolation there is no version
  of code-graph-rag and CodeGraphContext, which are never indexed that way either. With Docker, each tool's first version takes 1 to 3 s.
- **Relative entries of `PATH` and `LD_LIBRARY_PATH` are not used** (#263), by graph-assay or by anything it starts. A relative
  build or scip program, by a variable (`CGQA_BUILD`, `CODEGRAPH_BUILD`, `SCIP_BIN`) or by the settings file, names a file from the folder
  that `oracle/run.sh` was started in. `SCIP_BIN=scip`, a name alone, is still looked up on `PATH`.
- **A graph that the scorer fails on is a failure of that tool** (SPEC v11.2, §8, #388), when the scorer finishes on an empty graph with
  the same reference: the repository's calls are then misses, and the reason says how the scorer ended. Before, the run stopped there and
  blamed the reference. A scorer that was killed from outside gives no result. No published number moves.
- **The stores of codebase-memory-mcp and code-review-graph are read in a process of their own, in the sandbox** (SPEC v13.0, a major
  step, §8, #264). A name of 600 million letters in a store ended graph-assay's own process, and a store that claimed 2,000 MB got a
  copy of that size. Both are now a failed index, as is a codebase-memory-mcp store or a copied graph over 1 GiB, one that takes more than 2 GB of heap to read, and one that is not read in 120 s.
  The same graphs come out as before. Each index of these two tools takes 0.3 to 0.9 s longer; `index.time` records that as a third number and
  the tables take it off, so `index s` stays the tool and the copying of its graph, as before. With Docker, Node must now start in the sandbox
  image for these two tools too, as for codegraph. Every scorer tries that process before the tool runs, and stops without a result where it
  does not work; a scored run then takes the snapshot within the same time and heap. No published number moves. Canonical tables
  refuse v12.0 results until they are scored again.

### Added
- **Rust repositories can be scored** (SPEC v14.0, a major step, #368): `oracle/run.sh <name> <repo> rust`. The reference is rust-analyzer, in the
  container below, and only its certain answers count. `Some(x)`, `Point { x }` and `m!(…)` are no calls; a call through a trait is one of the trait's
  declaration; a call in a `const` or `static` belongs to the function around it, else to the file (SPEC §1, §2). There is no labelled sample for
  Rust yet, so the tables show it as diagnostic and it enters no average. A graph made from the reference's own calls scores 100% on fd, ripgrep,
  hyperfine and just (`oracle/perfect.ts`). Nothing changes for Python, Go, TypeScript and JavaScript: a recorded run scored before and after
  differs in the version only. Canonical tables refuse v13.x results until they are scored again.
- **A container that indexes a Rust repository with rust-analyzer** (`oracle/scip-rust.sh`, #368). The packages are downloaded where none of
  the repository's code runs. The build scripts and macros run without a network, on a copy that goes away with the container.
  rust-analyzer exits 0 on a repository that did not build and then answers less, or something else. So cargo builds it
  before and after, rust-analyzer's own build is recorded, and `oracle/rust-load.ts` refuses the index when anything but a test, a benchmark
  or an example failed in one of them.
  `oracle/rust-index.ts` reads only the certain answers from such an index: where several functions share a name, or a macro wrote the one
  that is called, the index can name another function than the one that runs, so that call gets no answer and is counted. The same goes
  for a call that one of the project's own macros gets, one that a `#[cfg]` may have switched off, and one out of a file that two programs share.
  A call of a function that an `extern` block declares has none either: the one that runs is written somewhere else.
- **`sync`, `sync-history` and `sync-fleet` run codebase-memory-mcp** (#405). They skipped it, for a reason that was wrong: the pinned 0.12.1
  keeps its old graph when only a definition's body changed. The tool does not say how an update ran, so the check reads it from the result and
  the node ids. Those signs were measured on 0.12.1, so with a build of any other version a step can read DRIFT but never SAME, and
  every step reads FAILED if that version does not number a fresh index's nodes 1 to n.
  Exit status 3 (skipped) is gone. The tool has no concurrent mode here, and `sync-fleet` runs it only when `--subjects` names it.
- **Rows whose reference failed in a held-out run can be settled** (`tools/repro-host.ts --settle`, SPEC v11.3, #392). The step tries the
  corpus file's reserves in order, starts no tool, and writes the record that a later run takes its rows from (`lib/settle.ts`). It refuses
  a run in which a tool had started, or one that follows such a run. `tools/repro-host.ts` also takes a held-out run now, only for a corpus
  that registers reserves, and it ends before the first tool. No corpus registers reserves yet, and no score changes.
- **Runs and tables use the settled rows** (#392). For a corpus that registers reserves, `tools/repro.ts` takes its held-out rows from the
  corpus file and the committed record, and names the replacements in its manifest. The tables name each replaced row, each reserve that
  failed with the reason, the reserve in use, and the held-out runs before; `--canonical` and `--strict` refuse any other rows.
  For every corpus, a canonical table of held-out rows takes a corpus file of this repository, or a run's copy that is named after one, and
  refuses a row that is not in it.
  `node lib/settle.ts` writes the corpus file that the answer track draws from. Tables of the corpora so far do not change.
- **Six fixtures for cases reported upstream on 2026-12-27**: `cgr6-py-local-class-same-name` (vitali87/code-graph-rag#4349),
  `cgr7-java-inherited-overload` (vitali87/code-graph-rag#4348), `cbm4-local-name-call` (DeusData/codebase-memory-mcp#3694),
  `cbm5-java-inherited-overload` (DeusData/codebase-memory-mcp#3695), `crg11-py-ts-local-name-call`
  (tirth8205/code-review-graph#1355) and `crg12-java-inherited-overload` (tirth8205/code-review-graph#1356).
- **A reproduction can give every step a container of its own** (`tools/repro-host.ts`, #388). A tool then sees one repository, with the fetched
  source read-only, and no other tool's result; scoring happens where no tool ran. A run that stopped goes on where it was. Dev runs only so far.
  `oracle/run.sh` takes a time and a heap limit for the scorer (`ORACLE_SCORE_SECONDS`, `ORACLE_SCORE_HEAP`), unset in an ordinary run.
- **`tools/repro.ts --parts` makes the tables of a run whose parts had a container each** (`tools/finish.ts`, #388). It starts no tool.
  It refuses parts that are not one whole run, and names the reasons: one that is missing or made twice, one of another run, image,
  machine, host script, SPEC or limit, and one that was given another source, module cache, compiler index or graph than the others.
  Nothing makes such parts yet, held-out runs are refused, and a run without `--parts` is as before: no score changes.
- **`tools/repro.ts --stage` runs one part of a reproduction on its own** (#388): `fetch` (one repository, the only part with a network),
  `reference`, `versions` or `fixtures`, so that each can have its own container. Nothing uses it yet, and a run without `--stage` is as
  before: no score changes.
- **A record for what one container of a run leaves** (`lib/part.ts`, #388), with one outcome for every way a container can end. Nothing
  starts such containers yet.
- **A corpus file can register reserves** (split `reserve`, SPEC §8, #392): repositories that may take the place of a held-out row whose
  compiler reference fails. Nothing replaces a row yet, so such a corpus cannot be published yet, and no corpus registers any. A corpus
  file with an unknown split, or with a repository listed twice, is refused. No score changes.
- **`oracle/run.sh` can index and score in two calls** (`ORACLE_STEP=index` and `score`, #388), so that a tool can run in one
  container and be scored in another, on a fresh clone. The first step towards a published run in which no repository's code can
  reach another result. Nothing uses it yet, and a run without `ORACLE_STEP` is as before: no score changes.
- **The tables show how many matches a rule adds** (SPEC v11.1, #262): "Matched call edges by verdict" splits each repository's strict
  matches into `ok`, those by the overload rule and those by `ok-undefined-class`. The SPEC also says now when a repository on the
  discovery side of a drawn corpus may prompt a rule. No score changes.
- **CodeGraphContext is a subject** (`--subject codegraphcontext`, #373), outside the canonical set: no table, reproduction or published
  number changes. Its adapter runs the tool and the reader of its store in the sandbox, and refuses to run without one. It exports
  the tool's call edges, with the ones it marks as guesses marked so, and its inheritance links as `extends`. SPEC v10.2 (minor) names the tool in the Terms. The reproduction
  and the answer track take the canonical subjects only and refuse it.
- **The question sample of the next held-out corpus, with functions that nobody calls** (`answers/sample-v5.ts`,
  `answers/PREREGISTRATION-v5.md`, #224). It draws per repository: up to 2 functions for each count of callers, and up to 2 that no code
  in the repository calls, where every other place the name is written is accounted for. The preregistration also fixes how a reply such
  as "no callers" is read. No question has been asked yet, and no score changes: the published answers keep the first sample.
- **The answer scorer takes the caller rule from the sample** (`answers/score.ts`, #224). Corpus v4's sample keeps the rule of SPEC v9
  and its scores are byte-identical; the next corpus's sample is scored by the rule of SPEC v10, as SPEC §3 says. `callerRule` in the
  result names the one used, and a sample that records neither sampling rule is refused.
- **SPEC v10.3** (minor, §3, #224): how the answer track reads a reply such as "no callers". For a sample with functions nobody calls,
  `answers/score.ts` gives each reply to "who calls F" one of six outcomes, and a second table shows three rates: how often a tool
  says "nobody" of a function that has a caller, how often it is right to, and how often it names a caller where there is none. Those
  functions stay out of the precision and recall averages. Corpus v4's scores and tables do not change.
- **The answer stage can ask the next corpus's questions** (`answers/stage.ts --questions v5`, #224), over a dev run only. It draws them with
  `answers/sample-v5.ts`, asks every tool and scores the replies with their outcomes, in `<run>/answers-v5/`. Every held-out run is refused until
  `answers/PREREGISTRATION-v5.md` holds the complete list of declining texts and the rule for a canonical run (#334). Without the option
  nothing changes, and the reproduction does not pass it.
- **`tools/setup.sh --cgc` installs CodeGraphContext 0.6.16 and its parsers at fixed checksums** (#373).
  Python packages come from a hash lock, and the parser file, which the tool would download on first use, is checked by sha256.
  Nothing is installed without the flag, and no score, subject or reproduction pin changes.
- **A screen for held-out candidates the tools' makers or users may have worked with** (`tools/corpus-screen.ts`, #108). It looks for
  each candidate's name in the four tools' code, commits, issues, pull requests and comments, in the earlier corpora and in the
  maintainer's own list, and writes what it dropped and why. It runs once, before the held-out order is drawn, and has not run yet.
  No score changes.
- **A reproduction runs the compiler reference on every repository before any tool** (`tools/repro.ts`, `tools/reference.ts`, #108).
  Each repository gets ten minutes, and a second try when the reference does not finish; `reference.json` holds every outcome. A failure
  counts only when the reference then finishes on a small repository of our own; otherwise the machine or the network is at fault, and
  the run stops. Go modules are downloaded before the ten minutes start, in up to three tries. Where the reference
  fails on a dev repository, the run records it, measures the rest, writes development tables that name it, and ends as `incomplete`
  with exit 1. A held-out run ends before any tool starts. Before, the first failure stopped either run. `--reference-only` runs no tool at all.
- **A reproduction can take its repositories from the draw** (`--corpus draw --split discovery --passes N`, #108): the candidates in drawn
  order, until N Python and N Go repositories pass the reference check, with vendored and generated files left out by fixed patterns
  (`lib/vendored.ts`). No tool runs on the held-out side. No score of an existing corpus changes.
- **An oracle result lists every function pair with both full symbols and its state** (SPEC v9.6, `pairs.list` in `out-missing.json`,
  #350). `graph-assay rescored` joins pairs by it, so two same-named pairs that move in opposite directions are both listed; where a
  side was scored before v9.6 it joins by short names, and its first line says what that can hide. No existing field and no score changes. The dev run's result
  files grow from 24.9 to 29.4 MB. A redacted result has no list.
- **A report of everything a scoring change moves** (`graph-assay rescored <before> <after>`, #350). It compares two scorings of one
  recorded run: precision and recall per tool and repository, largest change first, then every call site, recall record and
  function pair that moved, and every other number in the results and the tables. It refuses two scorings of different graphs,
  compiler indexes, corpora or commits, and names what it could not check. It judges nothing: `AGENTS.md` step 4 now asks
  the author to name the expected changes before the rescore and to check what moved. No score changes.
- **Three labellers qualified for the unjudged-edge question** (`labels/unjudged/results.json`, #258). opus, sol and astra answered
  the 123 known-answer cases and passed the bar: 118, 119 and 119 of the 120 scored cases right. Every wrong answer picked a listed
  definition where none is right. All three got the same case wrong, a function passed to `sorted`, which the question's rules do
  not count as a call (`labels/UNJUDGED.md` §4). Every answer is in the repository. No unjudged edge's label is published yet, and no score changes.
- **The size of the next corpus comes from a rule fixed before its trial** (#108). `node tools/corpus-size.ts <tables.json>`
  reads the trial's tables and prints how many Python and Go repositories are needed to put a 95% interval of 5 points either
  side on the gap between codegraph and code-graph-rag, or that the corpus should not be built. It gives neither when the
  trial is incomplete, mixes SPEC majors or shows too little of one language. No score changes.
- **A reproduction over corpus v4 also asks the answer track's questions** (`tools/repro.ts`, #334). `--corpus v4` runs
  `answers/stage.ts` once its call-site run is saved as complete, and the manifest's `answers` records how that ended. A failed
  answer stage makes the command exit 1, and the call-site status and tables stay as they are. A held-out run of one repository
  (`--repo`), or with other tool builds than the canonical held-out run's, ends this way: it asks no held-out question. Runs over other corpora are unchanged.
  Answer results stay development results; SPEC v9.5 (§3) says so without the old reason, that the reproduction does not run the track.
- **The answer track runs as one step inside the reproduction image** (`answers/stage.ts`, #334). Over a finished corpus v4 run it
  draws the sample, indexes, asks and scores each tool, and records what it did in `answers/stage.json`. A held-out run is asked
  with the committed sample and not scored, and is refused with other tool builds or with a repository missing. A failed
  index counts against a tool only when the run recorded the same failure; any other one fails the step. No published score changes.
- **Scores on test and non-test code, and differences where both tools ran** (SPEC v9.4, §9, #108). The tables show each
  headline precision and recall on test code and on the rest, per tool and per repository. A file is test code by its path
  (`lib/test-path.ts`). For each pair of tools they also show the difference over the repositories where neither failed,
  beside the one that counts a failed run as recall 0. Only columns are added, and no score changes. A run recorded before
  v9.4 has to be scored again to split its function pairs; its call sites can be split as they are.
- **Rules for a corpus drawn at random** (SPEC v9.3, §8 to §10, #108). Such a corpus has a preregistration that fixes every
  choice before the draw, and it is blind only for the tools as fixed there. Candidates are checked in drawn order, by
  the compiler reference and with no tool, and the first that pass are registered. A registered reserve replaces a row whose
  reference failed before any tool ran, and the tables name both. A held-out repository may be used as development evidence
  once every tool's results on it are published, and each use is marked. No registered corpus has reserves yet, so no score
  or table changes. The runner does not apply the reserve rule yet.
- **The repositories the maintainer may have used a measured tool on** (`corpus/draw/used.txt`, #108): 1,344 public ones, 876 of
  them Python and 284 Go. A Python or Go repository with 100 stars or more is listed when the maintainer's work with the tools names it,
  so most were never measured; the file says what is left out. The name screen drops them from the held-out side. The screen itself has not run.
- **The two sides of the next corpus are drawn** (`corpus/draw/draw.json`, #108), by drand quicknet round 35085909. Held-out: 3,776
  Python and 1,519 Go repositories. Discovery: 3,485 and 1,546, and their order is fixed too. The held-out order waits for a
  second, later random value. Nothing is measured yet, and no score changes.
- **The candidate list for the next held-out corpus** (`corpus/draw/candidates.tsv`, #108): the 7,261 Python and 3,065 Go
  repositories on GitHub that met the rules on 2026-12-22, and the nine search results rejected for their size. The commit that
  puts it on `main` fixes the random value that splits it, so the file must not change after that. No score changes.
- **A protocol for the unjudged-edge question, and the gate that enforces it** (`labels/protocol-unjudged.ts`, #258). It pins the
  question, the known-answer cases, the pilot's questions, the pass bar and the scorer in a file of its own; the published
  labelling protocol keeps its hash. `labels/run.ts` now asks this question, but only what that file lists, only in
  bubblewrap, and the pilot only of labellers that passed. `labels/export.ts` keeps every try of such a sample. For every
  sample, `labels/run.ts` now refuses a `--limit` that is not a whole number instead of asking everything, and an empty or
  rerouted reply from kimi-k3 or glm-5.3 is recorded as an unreadable reply. The pilot is pinned from
  the dev run rescored under SPEC v9.2, and its 270 questions are the same. In a row that answers one of these questions, the
  labellers' copy and home directories are replaced by `<copy>` and `<home>`. No score changes.
- **Results say which graph and which files they came from** (#339, SPEC v9.2). An oracle result records the sha256 of the
  graph it scored (`graphSha256`; a redacted result leaves it out), and each row of the tables' JSON the sha256 of its two
  result files (`inputs`). Two runs with equal counts and different edges can now be told apart. The sampler of unjudged
  edges refuses a run where a digest is missing or differs, and `labels/UNJUDGED.md` §3 says how to rescore an older run.
  No verdict or score changes.
- **A script that draws the repositories for the next held-out corpus** (`tools/corpus-draw.ts`, #108). It lists every public
  Python and Go repository that meets fixed rules, puts each owner on the held-out or the bug-finding side with a public random
  value nobody can know when the list is merged, and prints each side in drawn order from committed files. The held-out order
  waits for a second, later value. It asks four relays for the value and needs two that agree, so one that is down does not stop
  the draw. No score changes.
- **A scorer for the labellers of unjudged edges** (`labels/score-unjudged.ts`, #258). It holds each labeller to a pass bar over
  the known-answer cases, counted apart for the 60 with a right definition in the list and the 60 without, and then applies
  the pilot's rule: a tool gets an estimate only while at most 20% of its sampled edges have no result. A results file whose
  answer files, hashes or verdicts do not match is refused, and a labeller or a pilot not yet asked to the end gets no verdict.
  The sampler (`labels/sample-unjudged.ts`) now marks edges to a
  function without a name as never read, since no known-answer case covers them. No score changes.
- **Known-answer cases for the unjudged-edge question** (`labels/qualify-unjudged.ts`, #258): 123 small programs whose answer
  follows from the question's own rules, half of them with no right definition in the list. `--check` runs each one in a
  sandbox and compares the answer with what the program called. They qualify the labellers before any unjudged edge
  is labelled. No score changes.
- **Two Python fixtures for calls the compiler index cannot name** (#238): `m3-py-callback-parameter`, a call through a
  parameter that holds a function, and `m4-py-class-attribute-constructor`, a constructor call through a class attribute
  that holds a class. Both are reduced from click, where a run of its tests recorded the calls. The compiler index names
  no definition at either call, so those two edges rest on the run, and `tools/shrink.ts --check` reports them as
  unconfirmed. No score changes.
- **A check of which definitions a tool extracts** (`benchmarks/definitions.ts`, #142). It lists the functions, methods
  and types universal-ctags finds that a tool lacks, for C, C++, C#, Ruby, Rust, PHP and Kotlin, which have no compiler
  oracle, and for Java and Go as controls. Each row is a candidate for a person to check before writing a fixture, not a
  score: no table reads it and SPEC does not change. You run ctags yourself (TECHNICAL.md has the command).
- **A JavaScript benchmark graph-assay did not write** (`benchmarks/jelly.ts`, #237). It scores a tool's recall against
  the call graphs Jelly's authors recorded by running small programs: 277 expected caller and callee pairs, split by how
  the function was called. `tools/fetch-benchmarks.sh` now also fetches Jelly (BSD-3-Clause) at `JELLY_COMMIT` in
  `pins.env`. It is a diagnostic: no table reads it, no published number moves, and SPEC does not change. Later
  reproduction manifests record other hashes for `pins.env` and the scorers. TypeScript is not covered.
- **Four fixtures for cases reported upstream on 2026-12-24**: `cgr5-py-star-import-class` (vitali87/code-graph-rag#4292),
  `cbm3-py-src-layout-reexport` (DeusData/codebase-memory-mcp#3549), `crg9-go-bare-call-imported-package`
  (tirth8205/code-review-graph#1259) and `crg10-py-bare-call-own-method` (tirth8205/code-review-graph#1333).
- **`fixtures/crg-candidates/`, code-review-graph's own fixture set** (#298): eight repros of bugs filed upstream on
  2026-12-15 and 2026-12-16 (tirth8205/code-review-graph#1290, #1292, #1294, #1296, #1297, #1302, #1303 and #1304),
  one directory each with the issue's sources and an `expect.json`. Replay with `--subject code-review-graph --root
  fixtures/crg-candidates`. README's status counts them, and the canary check covers the set. Verdicts are added
  after the notice period ends on 2026-12-21.
- **Sync seed `fx-js-cb`** (#297): a test passes `tmpl`, bound from a module whose export is function `renderFile`,
  to `app.engine()`; step 1 deletes an unused `require` line from `lib/application.js`. A fresh index of code-graph-rag
  0.7.180 records a `calls` edge from the test's `createApp` to `renderFile` at that argument; the update loses it
  (DRIFT). It needs three things at once: the test reads a free variable `count`, another file declares a function
  `count`, and `lib/application.js` defines a getter with `Object.defineProperty`. A control seed drops each one
  (`fx-js-cb-read`, `fx-js-cb-name`, `fx-js-cb-getter`) or deletes a blank line in place of the `require`, which puts the
  same functions on the same lines (`fx-js-cb-comment`); all four read SAME, and codegraph v1.6.7 (`1dd70eb`) and
  code-review-graph 2.4.0 read SAME on all five. Reduced from express `e162764`..`8cb53ea`, where the 2026-12-15
  `sync-fleet` dev run found the same edge lost in 59 of 63 steps.
- **Sync seed `fx-js-dep`** (#296): a JavaScript file binds `setPrototypeOf` from `require('setprototypeof')` and calls
  it; step 1 removes that package from `package.json` and changes no source file. On codegraph v1.6.7 (`1dd70eb`, the
  pinned build) and on `f72c9d2` the update leaves the call unresolved where a fresh index links it to the binding
  (DRIFT). On v1.6.7 a version bump of the same dependency (control seed `fx-js-dep-bump`) reads UNCHANGED and a new
  unrelated file (`fx-js-dep-file`) SAME. code-review-graph 2.4.0 and code-graph-rag 0.7.180 read SAME on all three.
  Found on `f72c9d2` by the 2026-12-15 `sync-fleet` dev run: express `8cb53ea` drops the `setprototypeof` polyfill, and
  the file-by-file lane drifts at the step that applies only its `package.json` change, while `lib/application.js` still
  binds and calls `setPrototypeOf`.
- **The sync differential on several tools at once** (`graph-assay sync-fleet`, #289). It runs `sync-history` for
  each tool side by side, as many as fit in memory, and refuses when none fits. Every container it starts is capped
  at `--mem` with no swap, so an index that grows too large is killed in its container rather than the machine. Each
  tool gets its own history cache. The summary counts out-of-memory kills per tool, and any kill makes the exit 2.
  Ctrl-C, SIGTERM or a hangup stops every tool, starts no further container and removes the run's containers. The
  same `--out` again resumes each tool's log, and with `--retry` also reruns the windows not evaluated; the summary
  names each tool that kept one. A fleet refuses to start while a `sync-history` still runs with one of its tools' history caches.

### Changed
- **A correct link to a Python project class named like a builtin is no longer scored as wrong** (SPEC v11.0, #262). scip-python leaves out
  the definition of such a class, for example requests' `ConnectionError`. A link to that very class now counts as right
  (`ok-undefined-class`); links to anything else are scored as before. On requests, call-site precision goes from 84.62% to 84.98% for
  codegraph, 97.55% to 97.87% for code-graph-rag and 97.58% to 98.23% for code-review-graph; recall does not change. Published tables
  keep their SPEC version. Still scored as wrong: some correct links to a name from `from m import *`, and to a method named like a
  builtin (`backend.map(...)`), which #262 keeps open.
- **SPEC v10.1** (minor, §11, #373): `.cgcignore` (a file or a directory) and `.codegraphcontext/`, the private files of
  CodeGraphContext, are removed from every clone before any index, as the other tools' are since v8.2. The tool has no adapter
  yet. No existing number moves: none of the 20 repositories of corpus v1 to v4 holds either name at its pin.
- **SPEC v10.0: a call in a Python default value, class base or class keyword belongs to the scope around the statement** (#322), on
  the function-pair track. Python runs it there; the oracle credited the function or class, so a tool that named the right scope got
  a wrong pair and a missed one, and one that named the function was right. The call-site track does not change. The dev split has no such call and
  moves nothing. Published function-pair scores of Python repositories can move; they stay as published, under SPEC v9.0. A result
  scored under v9 has to be scored again before a v10 table takes it. The answer track keeps the earlier rule on corpus v4,
  and its results now say which one they use (`callerRule`). Results of Python repositories have a new count,
  `pairs.unreadSignatures`: the signatures with no readable end, in broken code, that keep the function as the caller.
- **The held-out question sample is committed, and corpus v4 gets no canonical answer run** (#334).
  `answers/heldout-v4-sample.json` is the file `results-2026-12-v4-answers` published, now pinned with the frozen files. A new
  Deviations entry in `answers/PREREGISTRATION.md` says that the answers of 2026-12-13 stay corpus v4's result, as a
  development result, and that asking the held-out questions again only counts how many answers differ. The next held-out
  corpus's preregistration will hold the rule for a canonical run. No code runs the sample yet, and no score changes.
- **The reproduction image holds the answer track's code, and every run records its hashes** (#334). `answers/*.ts`, the
  preregistration and the scoring notes now ship in the image, and both the run manifest and `scorers.sha256` cover them, so
  `scorers.sha256` differs from that of every earlier run. The reproduction still does not run the track, and no score changes.
- **SPEC v9.0: a function used as a value is no call on the call-site track** (#316). An edge that holds the oracle's
  callee where the code passes, lists, stores, assigns or returns the name, without calling it, is the new verdict
  `wrong-value-use`, a non-match in both variants; it was `ok`. The test reads the site's line and fires only where the
  name is plainly a value, so a call, a construction, a decorator, a tagged template, a getter read and a name inside a
  string keep their verdict. Recall, the function-pair and answer tracks, and the oracle-noise strata are unchanged.
  On the dev split's recorded inputs, 661 of code-graph-rag's edges change verdict and no other subject's does. A call
  in a Python signature, the other rule #316 first named, moved to #322.
- **SPEC v8.8** (minor, §12, #161): every table names the spec versions its oracle results were recorded under (`specsRead`
  in the JSON), those of runs only the noise gate reads included, and §10 says a canonical table's results share its spec major, not its exact version. No rule and no number
  changes: SPEC v8.x results are scored as before. The development marker reads "another spec major", and the per-language
  call-site table says which repositories a subject's cell leaves out because they have no site lines.
- **Development tables and triage no longer choose a tool that has only half-finished runs** (#161). One stray directory could
  leave every repository out of every tool's averages. The tool is named in the report instead; `--subjects` still asks for it, and
  strict tables still refuse such a run.

### Security
- CI's advisory scan leaves out glob 15.0.5 and four of the packages that only it brings in: minimatch 11.0.25, path-scurry 4.1.2, brace-expansion
  5.1.6 and balanced-match 4.0.4 (`docker/osv-scanner.toml`). scip-python lists glob and never loads the installed package: its indexes are the same
  without the five folders. In December 2026 new advisories for them failed the scan of every pull request three times in a row, the last one
  GHSA-w4g8-mp59-hhc3. Any other version of the five is scanned, and so is every other package. No package changes, so indexes and scores stay
  the same.
- `docker/package.json` overrides glob to 15.0.5 instead of 14.0.6 (GHSA-c2rc-mfgr-7g6v, GHSA-hp5p-9wvv-f553, GHSA-ph72-6qx5-m2gq: ignore patterns
  that miss, or hide too much; osv-scanner fails CI's security scan on them), the first version without all three. In the lock, path-scurry goes from 3.0.3 to 4.1.2, and
  minipass and lru-cache are gone. Unreachable before and after: scip-python asks for glob and does not load it. Licenses are unchanged, and so are
  indexes and scores. A host gets a new tool tree for this lock from `tools/setup-oracle-tools.sh`.
- `docker/package-lock.json` moves minimatch from 11.0.10 to 11.0.25 (GHSA-p9q2-3w37-w9wr, slow compilation of crafted patterns; osv-scanner
  fails CI's security scan on it), with the brace-expansion 5.1.6 and @isaacs/nonrecursive-glob-match 1.1.13 that it asks for. Unreachable before
  and after: only scip-python's unused glob loads it. Licenses are unchanged, and so are indexes and scores. A host gets a new tool tree for
  this lock from `tools/setup-oracle-tools.sh`.
- **The oracle's own git starts no file monitor, hook or filter that an indexed checkout's `.git` names** (#388). A tool that a repository took over could,
  under `unshare`, write settings there that the scorer's git then obeyed. No repository is known to do this. No score changes.
- **Clearing old output changes no file's permissions outside it.** To delete a folder a tool had locked, graph-assay ran
  `chmod -R u+rwx` on it. Where that output was a link or held a hard link, the command could give the owner's read, write and run
  permission on files elsewhere; it read and deleted none of them. Now only folders inside the output change mode, and no link is
  followed (`lib/sandbox.ts`, `oracle/run.sh`, `oracle/scip-python.sh`).
  Every cached SCIP index is re-made once, since `scip-python.sh` is part of the cache key.
- **The oracle reads only files inside the repository it scores** (#325, SPEC v9.1). An index that names a file outside
  it, as `go test`'s build-cache files are named (`../../../<cache>/go-build/...`), had that file read, its
  functions counted and its lines compared; a file a subject's snapshot names outside the repository was read too, and
  `graph-assay site` printed lines of it; the unjudged-edge sampler read and hashed one a snapshot named. Such a document is now left out before any rule reads the index and counted
  as `outsideRepoDocuments` in `out.json`, and every reader opens only a path that stays inside the repository, links
  followed. No verdict or score changes; the Go caller-range counts drop by the functions those files define.
  The answer capture's source digest reads none of them either: a name outside the repository, or a link that leads
  out, digests as missing, as the oracle reads it as empty. Every recorded capture (36 held-out, 20 dev) keeps its digest.
- **Git settings in an indexed directory are ignored.** A directory without `.git` that git would take for a repository
  is no longer one, for the measured tools' git and for graph-assay's own. code-review-graph runs from its sandbox HOME,
  no longer from the indexed directory, so its Python imports nothing from there. `oracle/run.sh` runs git in its clone
  only, and started from a git hook it ignores the hook's repository. graph-assay now needs git 2.38 or newer.
  A relative HOME given to an adapter is the caller's, for every tool. `tools/shrink.ts` reports a sandbox that could
  not start as an error, not as a compiler's verdict. SECURITY.md says what stays trusted. No published number moves.
  Every adapter's hash and the oracle's code hashes change: `graph-assay scored` refuses to compare a run from before
  with one after, and each cached SCIP index is built once more.
- **A sandboxed Codex labeller can no longer read your `config.toml`** (#129). The labeller sandbox bound the whole
  file, which can hold tokens for MCP servers and model providers, and SECURITY.md said it did not. Codex now runs with
  `--ignore-user-config` and the sandbox binds only its `auth.json`. Outside the sandbox (`--unsafe-host`, or your own
  container) the file is not loaded but stays readable. No setting in it (a model provider, a keyring login, a disabled
  skill) applies to a labelling run any more. An API key login needs no `config.toml`: without an `auth.json`,
  `CODEX_API_KEY`, else `OPENAI_API_KEY`, is passed to Codex.
- **Your own and the machine's Codex instructions no longer reach a labeller** (#129). Outside the sandbox the `AGENTS.md`
  and skills in `CODEX_HOME`, and the skills in `~/.agents`, did. Codex now gets an empty `HOME` and a temporary
  `CODEX_HOME` with only the login. A labeller refuses to start where `/etc/codex` holds anything: Codex loads the
  settings, rules and skills there whatever its options say. Skills in a directory above the copy that is a git repository
  no longer reach it either. The labelled repository's own `.agents` is left out of the labellers' copy.
- **Codex plugins are off for a labeller** (#129). One installed on your account could give it an MCP server.

### Fixed
- **A package whose name ends in "local" is no longer scored as local variables** (SPEC v12.0, a major step). The oracle took
  any SCIP symbol with the text `local ` in it for a document-local one, so in or against a package like `passport-local` the
  missing and function-pair tracks dropped its calls, and forward could read a right edge as `wrong-target`, with exit 0 and
  no warning. `isLocal` in `oracle/symbols.ts` now matches only `local N` and the oracle's own `<file>#local N`, each also with
  the suffix an indexer can add (``local 2`<constructor>`().``, `local 3(arg)`). The same holds for a file or folder with
  `#local ` in its name, on all three tracks. New self-tests `ts-package-local`, `py-package-local`, `ts-local-file`,
  `ts-local-file-forward`, `ts-local-file-undefined` and `py-local-file`, and `oracle/symbols-test.ts`. The frozen `answers/pairs-full.ts` and
  `answers/oracle-dump.ts` read symbols through the same code (logged in `answers/PREREGISTRATION.md`). No index kept from a
  recorded run holds such a symbol. Canonical tables refuse v11.x results until they are scored again.
- **The oracle creates the project files it writes afresh.** `oracle/ts-cover.ts` and `oracle/scip-python.sh` replace a
  tracked `tsconfig.graph-assay-oracle.json` or `pyrightconfig.json` in their copy instead of writing to it, and
  `oracle/run.sh` says so when the first cannot be written. No scoring rule changes. Every cached SCIP index is re-made
  once, since `scip-python.sh` is part of the cache key.
- **The codebase-memory-mcp adapter only reads the tool's store**, as the code-review-graph one does. Before, the connection that copied the
  graph could also write to it. It now has a copy of the file, which took about as long on three recorded stores (57 to 83 ms, before
  46 to 70 ms). A store left with a journal that still has to be rolled back is now a failed index: its last write was cut off. Every value copied from the
  stores of the published answer runs is the same as before. `adapterSha256` for codebase-memory-mcp changes; no score does.
- **The corpus draw refuses a random value that drand did not sign** (#389). It checked only that the value was the hash of its signature
  and that two relays gave the same one, so a made-up value from two relays was accepted. It now verifies the signature against the
  chain's public key, which the chain hash in the code vouches for, with a new development dependency (`@noble/curves`). The value the
  sides were drawn with on 2026-12-23 is genuine: nothing in the draw changes.
- **The fixture `issue-3686` expects a call in a Python default on the file, not on the function** (#322). Python runs a default in
  the scope around the `def`, and the upstream report (colbymchenry/codegraph#3686) asks for that. The default now calls a function
  nothing else calls, so no other call can satisfy it. The report's other half, a call in `Annotated[...]`, moved to a fixture of its
  own with its expectation unchanged (`issue-3686-annotated`, on the function), so that a fix for one half shows. With the versions measured
  in 2026-12: codegraph reads BROKEN on both; code-graph-rag FIXED and BROKEN; codebase-memory-mcp and code-review-graph BROKEN and FIXED. A
  graph that credits the default to both the file and the function, as code-graph-rag's does, is not caught. The published replay tables
  keep the old verdicts, one per tool for both halves.
- `graph-assay check` stops before its first step when `node_modules` is missing, a link, or not what `package-lock.json` names, and
  says what to run. A missing or old install used to show only in the last step, and a linked one as a test that did not find `tsc`.
- `graph-assay sync-fleet` gives one reason when its out-of-memory watch stops by itself: docker's own message where there is one. The
  message could arrive after the exit and was then joined to the fallback, `docker events exited 1cannot connect`. The race also
  made `differential/sync-fleet-test.ts` fail in CI now and then (#329).
- **The unjudged-edge sampler reads the run its tables show** (`labels/sample-unjudged.ts`, #339). It always read `w-<repo>`,
  while the tables prefer `w-pub-<repo>`, and it compared only counts, so it could draw from another run without a message. It
  now picks the directory as the tables do, and refuses a half-finished run, subjects from different directories, a source
  file that is not the one in a subject's own clone, results of another SPEC major, tables cut without the noise gate, and
  held-out tables that are not canonical. No sample that counts had been drawn, and no published number changes. A run scored
  under SPEC v8 has to be rescored before a draw.
- **Results of another spec major that only the noise gate reads are marked, and strict tables refuse them** (#161). With
  `--subjects` leaving out codegraph or code-graph-rag, the gate read those runs without checking their spec version.
- **A half-finished `w-pub-<repo>` is named, and `w-<repo>` is never read in its place** (#161). The tables, triage and the site
  inspector each chose a run's directory their own way. When `w-pub-<repo>` lacked `out.json`, the tables and triage read
  `w-<repo>` without saying so, which can be a run of another commit; when it lacked only `out-missing.json`, triage crashed and
  the site inspector showed it as finished. All three now use `runDir` (`lib/subjects/names.ts`): canonical and strict tables
  refuse the half-finished run by name, and the others leave that repository out for that tool and name the directory.
- **The pins check catches more honest mistakes** (#131). `tools/repro-test.ts` now fails when the Dockerfile's check of its
  pins shares a `RUN` with other commands (a later `|| true` hid its result), when a setup script or `tools/repro.ts`
  reads a pin from the environment, when a version is written without its pin's `v`, when a `FROM`'s `ARG` sits below
  the first `FROM`, and when a pin's own row in TECHNICAL.md is stale. The Dockerfile runs the check as its own step, and
  `tools/pins-args` refuses an extra argument instead of ignoring it. No pin changed.
- **`baseline diff --fail-on-incomplete` fails when a repository was left out because its total changed.** `gate()` left a
  repository with a changed missing-mode total, or a PyCG run with a changed expected total, out of the comparison and still
  called it complete, so a drop there passed with exit 0 and both fail flags on. It now sets `incomplete` (and `lost` on the
  entry in `--json`). Verdicts and thresholds do not change: a changed total is still not a regression, and
  `--fail-on-regression` alone still exits 0.
- **A host's oracle tools follow the lock, even when no pin moves** (#173). `tools/setup-oracle-tools.sh` reinstalled
  scip-typescript and scip-python only when a version in `pins.env` changed, so a `docker/package-lock.json` change
  that moved no pin (#172's glob override) never reached a host that had already run setup, while the image got it.
  Each lock now gets its own tree, `$ORACLE_TOOLS/npm-<hash>`, the hash of `docker/package.json` and
  `docker/package-lock.json` (`lib/npm-tree.ts`). Worktrees on different locks each use their own tree and never
  reinstall over each other. Setup installs into a temporary directory and publishes it with one rename, so a tree
  under a hash name is always complete: a setup stopped during `npm ci` leaves nothing, and two at once leave one tree.
  `oracle/run.sh` names the tree once per run and exports it (`ORACLE_NPM_TREE`), so scip-python and the
  TypeScript the oracle loads come from the same one, and a TS or Python SCIP index is cached per tree, so a run never
  scores an index another tree made. The manifest's `tools` records it as `npmTree`. The scored build diff refuses
  two runs whose npm trees differ; against a manifest from before this change, which has no tree, it compares the
  versions without it and notes "npm tree not recorded". The image installs
  into the same tree. A lock whose scip versions disagree with `pins.env` is now an error. An old
  `$ORACLE_TOOLS/node_modules` is left in place, unused; run `tools/setup-oracle-tools.sh` once after updating.
- **`shrink --check` no longer rejects a valid Python reduction because of a comprehension or lambda variable**
  (`tools/py-check.py`, #230). Each comprehension and each lambda is now its own scope: its targets and parameters (of
  every kind) no longer count as bindings of the function or module around it, and reads of them are not reads of that
  scope. Deleting an unrelated `x = 1` beside `lambda x: x`, or one of two lambdas with the same parameter, passes. A
  comprehension's first iterable and a lambda's defaults are read in the scope around it, which may be an outer
  comprehension; a comprehension in a class body reads past the class; a walrus binds in the nearest lambda, else the
  function or module. A deletion whose name a comprehension target used to keep "bound" is now rejected when the name is
  still used. A Python file under a path part starting with `.` (`.hid.py`, `.d/x.py`) no longer makes the check
  report an error: pyright 1.1.414 skips such files, so they leave its file count, and its errors in them are not seen.
- **A miss key's `>kind` suffix no longer depends on the snapshot's node order** (#161). When several subject nodes
  held a missed call's definition, the suffix came from the first in snapshot order unless one was named like the call,
  so `>class` or `>constructor`, `>method` or `>function` could swap between two exports of one graph. The oracle now
  picks one node by a fixed order: named like the call, then like the definition, then any holder; then a node in the
  definition's own file, one that holds it without the definition slack, the innermost span, the kind's place in
  `DEF_KINDS`, and the node id: all-digit ids first by value, then by text, then other ids by text (`oracle/missing.ts`
  `byId`, checked by `oracle/missing-test.ts`). Only the suffix, a triage label, can move: no found or missed status,
  cause, pair or total. The `ts-tnode-order*` self-tests pin each step of that order and run on reversed and shuffled
  node orders (the new `case.json` `"shuffle"`, now also on `ts-alias-tnode` and `py-ctor-class-tnode`; a `span` patch
  can now set a node's id; with a rule disabled, `--mutate` runs only a case's own order, to keep CI's
  time); `ts-tnode-order` fails on `main`. Rescored on the dev run (`runs/dev4-e31a6ec`, its 20 runs
  in missing mode, 37,804 sites, 8,152 with a suffix): no key changes. The 23 fixtures with a suffixed miss shape in
  `fixtures/known-shapes.json`, tagged again with its build before and after this change: the same shapes, so this
  change adds no difference to the file. The file is already out of date against `main`'s oracle in other keys
  (logged in #266).
  Known limit, until earlier runs are scored again: their recorded outputs and new ones can split one miss bucket by
  suffix (`>method` beside `>class`) in the same table; no number moves.
- **The maintainer Action fails a decoy guess that came with an indexing error, whatever `fail-on` names** (#262).
  When the two replays of a pull request's build split between the guess and an ERROR, the change counted as only
  one class. ERROR first and the guess on the rerun was no decoy hit, so `fail-on: decoys` passed a build that made
  the guess; the reverse was no regression, so `fail-on: regressions` passed a build that failed to index. It now
  counts as both, as a split with a lost caller already did.
- **A sandboxed Codex labeller reads the code when your `TMPDIR` is outside `/tmp`** (#262). The sandbox leaves such a
  directory read-only, Codex's own shell sandbox could not start in it, and the model answered from the question alone
  while its row still read `ok`. Labellers in the sandbox now get `TMPDIR=/tmp`, the sandbox's own writable directory.
- **The fixture reducer reports crashes and failed writes, and keeps every byte** (`tools/reduce.ts`, #220). The summary
  counts candidates that made the check error, so a run where every candidate errored no longer reads as a plain "done".
  A candidate that errors and also fails a normal condition is not interesting without a recheck of the last accepted
  state, which saves a step. A result that cannot be written leaves `--out` with only `steps.jsonl` and names the write
  error, also after a step cap, where the error used to escape. An empty source no longer costs a step. `__init__.py`
  and `setup.py` now lose blocks and lines like other sources (they are still never removed whole), and sources that are
  not valid UTF-8 keep their bytes.
- **A sandboxed Codex labeller no longer loses your login** (#129). Codex saves a rotated login by renaming a new file over
  `auth.json`. In the sandbox that failed, so the run spent your refresh token and left the old one on disk. Codex now
  works on a copy there that is kept in step with your `auth.json`, so parallel labellers and your own Codex get a rotated
  login at once. When you stop a run while the access token is about to expire, Codex gets up to 10 seconds to save the new
  login.
- **Labellers start on more installs, or say why not** (#129). In the sandbox: packages installed with `pip install -e` are
  found; a pyenv or asdf `python3` works; the flags in a CLI's `#!` line are kept; a version manager's shim for a CLI or
  for `node` is refused with the reason; and `CODEX_HOME` may lie anywhere. The status line of `labels/run.ts` says that
  the rest of the host stays readable and localhost reachable.
- **A stopped or timed-out labeller ends for good** (#129). Only the npm wrapper was killed, and the CLI behind it went on.
- **Links that lead out of a repository are left out of the labellers' copy** (#129), and named on stderr. They led to the
  host's files outside the sandbox and nowhere inside it, so the answers could differ. An item whose code is in a file the
  copy lacks is now an error that names the file, not a question without code.
- **Answer-track scores name their split** (#242). A held-out run printed only "development result", which reads as the
  dev split. It means "not canonical" (SPEC §3, §10), and the line now says so beside the split. The JSON has a `split`
  field, and tables for another split than the sample's are refused. No score changes.
- **Replay checks caller evidence before reporting FIXED** (#69). A Go method cannot stand in for a missing top-level
  function of the same name. An asserted right edge can establish a path-qualified caller. For call fixtures, a file's
  import-only graph or guessed edges alone no longer establish the caller.
- **`shrink --check` bounds the oracle run and requires offline compilation** (#208). An
  unavailable Go module is an execution error, and a read-only module cache is cleaned up after
  the verdict. TypeScript resolves project-local types and can check TSX without a tsconfig.
  The reducer can also carry forward unresolved bare package imports present in its input.
- **`shrink --check` confirms two kinds of right edge it wrongly rejected** (#208): a member of a TypeScript type alias
  (`type Client = { get(): void }`) and a function inside another function, declared with `function` (TypeScript only)
  or as a `const` arrow (TypeScript and JavaScript). Same-named definitions are still told apart by line. On the 112
  TypeScript, Python and Go fixtures, 91 now pass the oracle and compile conditions, up from 85.

### Added
- **A method and a sampler for precision on the edges the oracle cannot judge** (#258). `labels/UNJUDGED.md` fixes, before
  any label exists, how a labelled random sample of them would give a secondary precision estimate beside the headline.
  `labels/sample-unjudged.ts` draws that sample from a finished run. Nothing has been labelled and no number changes.
- **The labelling question for those edges** (#258): a fixed answer "no such call", one neutral sentence by how the
  called name shows on the line, and rules for what counts as a call, a listed class and a local. The sampler asks about an
  edge to a constructor the same way whichever name the tool recorded, and leaves one unresolved where the line does not construct its class by name or another class shares that name. The question the pinned protocol covers is unchanged, word for word.
- **The answer track: what each tool's CLI answers, scored** (SPEC v8.7, #242, a minor step that moves no number).
  `answers/capture.ts` records each CLI's answers to "who calls F" and "what does F call", with hashes of everything
  scoring reads, and `answers/score.ts` compares them and the tool's stored edges with the sampled compiler pairs under
  the same rules. The headline is the mean over questions, with the pooled rate beside it. Each CLI is asked with its
  defaults. A pair the CLI joined by name alone, which no stored call edge holds, counts as a guess. No result is
  published yet; `answers/SCORING.md` has the commands.
- **The maintainer Action's summary names its isolation** (#243). A new `isolation` line says whether the fixtures were
  indexed without network (`unshare`, `docker`) or with it (`none`, as on GitHub's Ubuntu 24.04 runners). Before, a
  replay without isolation left no trace in the log or the summary. `fixtures/replay.mts --json` records it too.
- **`tools/repro-remote`: the Docker reproduction on another Docker host** (#239). Given a `docker context`, it
  builds and runs the image there, streams the log, and copies the results, the log and the container's settings
  back; a failed copy keeps the container for `fetch`. One run per context at a time.
- **Review leftovers go into one issue per harm class.** AGENTS.md now says where a review's open findings go: the
  issue for their class (#262 score integrity, #263 isolation, #264 hang or crash, #265 misleading output, #266 code
  health), not a new issue per PR. A new `harm-routing` workflow makes any issue given a `harm:*` label a sub-issue of
  its class's issue, and moves it when that label changes to another class's.
- **Harm routing: ideas, label case, removed labels and closed class issues** (follow-up to #268). An `idea` label
  routes the issue under the roadmap (#261) the same way; labels match in any letter case; removing an issue's last
  class label detaches it from its class issue; a closed class issue fails the run instead of taking new items.

### Security
- **CI: the edgediff workflow no longer runs the code under test on the runner** (#199). On GitHub's runners bwrap and `unshare -rn` are
  blocked and the runner user has passwordless sudo, so the edgediff workflow's codegraph builds (their npm scripts),
  indexes and SCIP runs had no isolation and ran as effective root on the VM. They now run only in
  `tools/ci-sandbox.sh`'s container (no capabilities, no new privileges, no docker socket, no runner environment, the
  checkout read-only), each commit's build in its own; outputs leave it as regular files only, copied after every
  sandbox container is removed (a timed-out step leaves its container running). Builds keep the network
  and the edgediff index runs offline; the scored comparison keeps the network, since each repository's setup runs
  inside it. Each job probes those limits on the runner first, and `lib/manifest-test.ts` fails if a build, index or
  comparison runs outside the sandbox. The container's image (`docker/ci-sandbox.Dockerfile`) is the Docker
  reproduction's toolchain (Node 22.23.2, Python 3.12.12, Go 1.27.2, rsync, pinned in `pins.env`), so CI now builds
  and indexes in that environment rather than the runner image's.
- **CI: the fixture watch no longer runs upstream codegraph on the runner** (#249). Its replay job built both commits
  and replayed every fixture on them on the runner, next to the runner process, and the report job (write token) trusts
  its results. Each build now runs in its own `tools/ci-sandbox.sh` container, and each replay runs offline in its own,
  with only its own commit's build (read-only) and its own output directory, so one commit cannot write the other's
  result; the results reach `watch/` only through `--stop` and `--take`. The job probes the sandbox first, and the
  guard test in `lib/manifest-test.ts` covers it too. The guard now also fails a host line that touches a directory
  under `RUNNER_TEMP` (in either spelling, or through a variable assigned from it) other than to make it, mount it,
  `--take` from it, fetch the corpus into it first, or keep it in a lower-case shell variable: `git -C` in a build
  directory runs that build's own `.git/config`, and `PATH`, `HOME`, `BASH_ENV` or `NODE_OPTIONS` pointed at a
  sandbox's output runs what it planted. This tightens edgediff's jobs too.

### Added
- **Call-site precision beside its judged share** (`bench/tables.ts`, `lib/scores.ts`, SPEC v8.6, #257, a minor step that
  moves no number): a new table under the call-site headline gives each subject's judged share, the share of its in-scope
  asserted call edges the oracle could judge (unaligned edges and edges without a site line are unjudgeable; guessed and
  out-of-scope rule skips are in neither), and the bounds of its strict precision if every unjudgeable edge disagreed or
  agreed with the oracle. The paired call-site table gains a column with each precision difference's range under the bounds
  and, when that range crosses zero, each subject's one-arm condition (with the other subject's at its judged rate) for turning the sign;
  `tables.json` keeps the full sensitivity line. No resampling: every existing average, interval and paired difference is
  byte-identical, checked against a frozen v8.5 hash and on the held-out and dev re-tables.
- **Skipped call edges by reason** (`bench/tables.ts`, #247, no SPEC step: SPEC §7 already requires it): `tables.md` lists
  each subject and repository's skipped call edges by reason, guessed edges by provenance apart from the other rules
  (`no-site-line`, `corpus-exclude`, each `skip-*` rule). Before, `tables.md` showed only "skipped (guessed / other)" and the
  per-rule counts were only in `tables.json` (`rows[].fwd.skippedBy`), so a rule that starts firing on a held-out
  repository was hidden in a larger "other" count (#109). Reason keys are escaped for markdown and sorted by code unit.
  The #241 section is renamed from "Unaligned call sites by reason" to "Unaligned call edges by reason", as SPEC §7 words
  it. No number moves.
- **Unaligned call edges by reason** (`bench/tables.ts`, SPEC v8.5, #241, a minor step that moves no number): the tables
  split each subject and repository's unaligned call edges by the SPEC §5 reason the oracle has no answer
  (`no-scip-ref`, `outside-scip`, `scip-local-undefined`, `scip-name-mismatch`), every reason shown with zeros, so a
  reason that starts firing on a held-out repository is visible (#109, #58). The split sums to the per-repo unaligned
  column; `tables.json` carries it as `rows[].fwd.unalignedBy`. SPEC §7 now requires it.
- **Paired differences between tools** (`bench/tables.ts`, SPEC v8.4, #223, a minor step that moves no number): the T2
  tables now report, for each pair of subjects and each headline metric (strict precision and recall on the call-site
  track, precision and recall on the function-pair track), the mean per-repository difference A − B over the repos
  where both have a rate, with n. From 5 repos it carries a 95% interval that resamples the same repos for both
  subjects, and from 3 the drop-one range (the smallest and largest difference with any one repo left out), named when
  it reaches or crosses zero. Per-tool intervals resample different repos for each tool, so their overlap said little:
  on the published 2026-12 dev tables codegraph's and code-graph-rag's strict-precision intervals overlap, yet every
  drop-one difference is negative. Each pair and metric draws from a stream of its own, so every existing average and
  interval is unchanged (pinned by a hash of every cell in `bench/tables-test.ts`). Reported only: never a ranking.
- **Sync differential** (`graph-assay sync`, `differential/sync.ts`, #235 step 1): replays an edit sequence (a
  seed in `differential/sync-seeds/`) through a tool's incremental update and compares the graph after each step
  with two fresh indexes of the same tree: SAME, DRIFT, INCOMPLETE, NONDETERMINISTIC, INCONCLUSIVE or FAILED. Exit 0
  never hides an unfinished index (codegraph's `status --json` is checked), an edge moved between two nodes with the
  same span is a difference (`canonical()` takes `names: true`), and edits that would leave the tree, touch `.git`
  or the tool's output dir, or pass through a link are refused. Docker isolation only. codegraph only, with ten seeds
  (#235 step 2; `differential/sync-seeds/index.json` says what each does and names the upstream issue it was made for,
  and `graph-assay check` fails when a seed does not load or the index and the seeds differ). On codegraph v1.6.7,
  3 of 17 steps drift, in 3 of 10 seeds: `fx-py` (after a package `__init__.py` starts re-exporting `b`, `sync`
  leaves the call `sub.b()` unresolved where a fresh index links it), `fx-go` step 2 (once `openT` exists and
  returns `*os.File`, `sync` keeps the earlier guess that `f.Close()` calls `db.DB::Close`, where a fresh index
  leaves it unresolved) and `fx-dup` (the fresh index records the unresolved type reference `TW` twice, `sync`
  once; no edge differs). code-review-graph too (#235 step 3, `--subject code-review-graph`): an index counts as
  finished when `status --json` says `build_incomplete` false and the run that made it reported no unfinished work
  (files that failed to parse, `Errors: N` from a build or a warning from an update, or any line crg logs at WARNING or
  above, such as a resolver or change discovery that failed; none is logged on the committed seeds), and its incremental signal is a line `Incremental: N files updated`. On code-review-graph 2.4.0 all 17 steps read SAME, each with
  the incremental signal, and each a step that changes a fresh index's graph. `.graph-assay`, where adapters extract
  a snapshot, is now refused in a seed for every subject, and `--json` records `differentialSha256`, a hash of the
  runner and the subjects' rules, beside the adapter's. code-graph-rag too (#235 step 4, `--subject code-graph-rag`):
  it runs with its adapter's own arguments but without `-q`, which logs errors only and so hid both its incremental
  count and its warnings; an index counts as finished when its run's log was visible (a line at INFO), it reported no
  unfinished work (anything at WARNING or above, files skipped as unreadable, a Python warning or traceback) and its
  state under the kept home owes no work (no `.cgr-...pending` marker), and its incremental signal is its log line
  `Skipped N unchanged files`. On code-graph-rag 0.7.180, the pinned version, all 17 steps read SAME, each with the
  incremental signal, and each a step that changes a fresh index's graph. codebase-memory-mcp was skipped at first and
  runs since #405 (above).
- **Sync differential on real history** (`graph-assay sync-history`, #235 step 7a): a window of consecutive commits
  before a dev repository's pin, replayed as a seed, so each commit's update is compared with fresh indexes of that
  commit. Repositories are read from git objects only, never checked out; held-out repositories are refused. A seed
  step now applies its deletions before its files and removes any directory a deletion empties, so a step can turn a
  file into a directory of the same name (as `foo.py` to `foo/__init__.py` histories do) and every tree is exactly
  its commit's; no committed seed step writes and deletes the same path.
- **Longer history runs** (`graph-assay sync-history --windows W --budget MIN --log file --resume`, #235 step 7c):
  several windows per repository, interleaved so a time budget reaches each; a JSON-lines log of finished windows,
  synced as it goes, and a resume that runs only the windows the log does not hold, plus with `--retry` those that
  did not finish evaluating (a log from another tool, build, version, hash, `--steps` or `--depth` is refused).
- **Sync differential re-update and UNCHANGED** (#235 step 7b): after each step the tool updates again with nothing
  changed; a graph that moves reads UNSTABLE (a finding). A step that changes no file the tool indexes, and leaves its
  graph as it was, now reads UNCHANGED, which passes, instead of INCONCLUSIVE, which exited 2: on codegraph's first real-history run (50 steps),
  all 14 inconclusive steps were commits touching only docs, a readme, `package.json` or a Makefile.
- **Filewise history lane** (`graph-assay sync-history --lanes filewise`, #235 step 9). This lane replays each commit of a window one change at a time: a file written or deleted is one change. The order is shuffled by the seed. A commit with more than 8 changes is split into 8 steps. Every step is a mid-commit tree, checked against fresh indexes. A deletion that clashes with a write in the same commit runs first, so no step builds a tree a filesystem cannot hold.
- **Reverse and jump history lanes** (`graph-assay sync-history --lanes forward,reverse,jumps`, #235 step 8).
  Replay the same window in chronological, reverse, or seeded shuffled order. Lanes with the same initial Git commit share fresh-index
  comparisons within a window. The report counts evaluated steps per lane, and resume matches the lane and its replay order.
- **Interrupted and concurrent sync updates** (`sync` and `sync-history --disturb crash|concurrent`, #235 step 11).
  Recover after a confirmed Docker SIGKILL, or run two updates against a shared index before the usual
  comparison. The report counts confirmed kills and observed overlaps.
- **Fixture reducer** (`tools/reduce.ts`, #189 phase B): shrinks a fixture candidate while `tools/shrink.ts --check`
  still accepts it: ddmin over files, then top-level blocks, then lines, until a pass removes nothing. Files the
  expectation names are never removed whole, and project files (`go.mod`, `__init__.py`, ...) are kept as they are; the
  output is exactly the tree the check last accepted, less what the check never sees (`.git`, `.env*`, ...);
  repeated candidates come from a cache; a step cap (default 200) bounds the run, and every step is logged to `steps.jsonl`.

### Fixed
- **Decoy hit follow-ups** (#231, review of #229): in the maintainer Action, a decoy whose two replays of the pull
  request's build split between a decoy hit and a lost caller counts as both a regression and a decoy hit, so
  neither `fail-on` class lets it pass (before, the first replay alone decided); its row shows the rerun's detail. The
  fixture and PR watches show such a split as `unstable`, with no draft. The scorer's relink detail
  prefix is one exported constant, `DECOY_RELINKED` in `lib/fixture.ts`, read by the watches and the Action, with a
  test that feeds the scorer's own detail to `decoyHit`. The PR watch's row for a decoy hit points at the draft review
  below it; the Action's log line says "CHANGED by a relink", and its summary prints `fail-on` normalized (a YAML block
  value no longer splits the line).
- **A decoy hit is no longer reported as a broken fix** (#216): a decoy fixture (`"decoy": true`) that reads FIXED on
  the base and BROKEN, GUESSED, or CHANGED by a relink (not by a lost caller, which stays a regression) on the head
  means the change makes the wrong guess the decoy guards against.
  The PR watch drafts it as "This PR makes the guess the X fixture guards against", with the decoy's note as inline code, instead of
  "The X fixture breaks"; the maintainer Action labels it `decoy hit` and counts it on its own; `tools/fixture-links.ts`
  no longer lists the PR a decoy guards as a thread missing a fixture link. Whether a fixture is a decoy is read from
  the checkout's expect.json, never from a replay. The stored watch state keeps only the replay's own fields.
- **The maintainer Action's `fail-on` takes a list of classes** (#216): `none`, or a comma list of `regressions` and
  `decoys` (`fail-on: regressions,decoys`). `regressions` no longer fails on a decoy hit. The baseline gate
  (`oracle/baseline.ts`) is unchanged: on our own build-vs-build runs a new wrong guess is a regression of the graph.
- **A decoy fixture whose target was renamed no longer reads FIXED** (#217, SPEC v8.3, a minor step that moves no
  number): `pr-3555-decoy` names its target as colbymchenry/codegraph#3555 names the prop node today, so a later push
  that renamed the node and still linked `pageLabel` to it matched no `wrong` edge and read FIXED, hiding the guess the
  decoy exists to catch. A decoy now reads CHANGED when its caller guesses, by the decoy's edge kind, a node whose
  name ends like the target's but that is not the target, outside the caller's own span unless the caller is a file.
  Only guesses count, so a correct asserted edge to a
  same-named node (`Bar::run` beside a `Foo::run` decoy) is no relink, and a build without the heuristic stays FIXED
  (measured on codegraph f72c9d2 and 60b0d7a9). The texts that explain
  CHANGED (USAGE.md, the replay header, the maintainer Action's summary) now name all three causes, and so does SPEC §9's
  T1 verdict list, which had left out the caller-not-in-graph cause the scorer already applied (#34). Decoys are marked with `"decoy": true` in `expect.json` (new optional field in `schema/expect.v1.json`,
  checked: one `wrong` edge, no `right` edges). Known limits: not caught are a renamed copy the build asserts instead of
  guessing, a relink by another edge kind, a rename of the last segment (`title` to `heading`) or one adding generic
  parameters (`title<T>`); a decoy whose target is a file at the repository root (`a.ts`) compares only its extension.
  The rule also misreads a signature that holds `::` (`Foo::run(std::string)`), reads CHANGED for a guess by another
  heuristic to a different node with the target's last name, or a file caller's guess to its own function of that
  name, and treats `provenance: ""` as asserted. No decoy today is affected; the redesign is #226.
  SPEC §12 now names the exception this step relies on: a new optional expectation field that no fixture of a
  recorded result uses is a minor step, recorded with a replay of every fixture set before and after it (review
  finding F3; #227's call-site line uses the same rule).
- **Fixture interestingness check: Python must bind the names it reads** (`tools/shrink.ts --check`, #221): the compile
  condition was `py_compile`, which checks syntax only, so the reducer could delete an import the remaining code still
  read (the #189 metric run dropped `from typing import Annotated` from issue-3686). The condition now runs
  `tools/py-check.py` (`compile()` as before, plus two import-time failures pyright accepts) and then pyright 1.1.414
  (new exact-pinned dev dependency, MIT) for undefined, unbound and possibly unbound names, unresolved imports, names a
  module does not define and `__all__` entries, with Python 3.12 and an empty environment. A candidate fails only on a
  problem the fixture it was reduced from does not have: `tools/reduce.ts` computes that baseline from its input, and
  `shrink --check` takes `--against <input dir>` (without it every problem fails). Given the input, py-check.py also
  rejects a deleted binding the candidate still reads, imports or names, which covers what pyright does not check
  (an unreachable `TYPE_CHECKING` or version branch, ignore comments, a stub beside its module, a `__getattr__`, an
  import it cannot resolve). Python 3.12 or later is required. Of the 41 tracked Python fixtures
  40 have no problem; issue-3470 imports through its own pyright `extraPaths`. py-check.py runs by path with `-I`, so a
  candidate's own `py_compile.py` can no longer replace the stdlib module (`python -m py_compile` searched the
  candidate dir first).
- **Fixture interestingness check: JavaScript must parse** (`tools/shrink.ts --check`, #208 A8 (b)): a syntax or early
  error in a JavaScript file (`const x;`, a redeclaration, `import` in `.cjs`) passed the compile condition unless the
  project type-checked JS. Every `.js`/`.jsx`/`.mjs`/`.cjs` file is now parsed by one pinned parser, acorn 8.19.0 with
  acorn-jsx 5.3.2 (new exact-pinned dev dependencies, both MIT): `.mjs` as a module, `.cjs` as CommonJS, `.js`/`.jsx`
  as either, and CommonJS code may not redeclare its wrapper's names (`let exports`). Every extension codegraph indexes
  as JavaScript is parsed, in any case (`.JS`, `.xsjs`, `.xsjslib`), including files in a nested `node_modules.fixture/`.
  A JavaScript-only candidate with no tsconfig is now checked (it was refused with exit 2); with a tsconfig that does not
  read JS, the config step now passes (it failed with "No inputs were found"). The tsc steps run with `--pretty false`, and the
  check config always sets `files`, so a project's own list is never inherited.
- **JVM oracle: repos with both Maven and Gradle builds, and Apache Commons projects, now index**: scip-java refuses
  to choose between two build tools, so `oracle/scip-java.sh` passes `--build-tool=maven` there (or
  `ORACLE_JVM_BUILD_TOOL`, any case); and a POM whose parent is `commons-parent` set the compiler's fork and executable
  itself, so the build succeeded with no SCIP index (commons-cli and commons-lang now index). A build that still
  writes none fails and says why.
- **Fixture interestingness check: two more false accepts closed** (`tools/shrink.ts --check`, #208): a type error in
  a nested Go module (`./...` stops at its `go.mod`; each module is now built and test-compiled, and a module with no
  buildable package passes), and an error in the candidate's own declaration files (`.d.ts`, or `.d.<ext>.ts`) hidden by
  an inherited `skipLibCheck: true` (forced off when the candidate has such files).
- **Fixture watch workflow: codegraph builds are no longer cached** (`fixture-watch.yml`, #202): the `replay` job saved
  both builds at its end with plain `actions/cache`, after both commits' build scripts and unsandboxed replays had run.
  The job now builds both commits without caching (about 40 s each), and `lib/manifest-test.ts` pins zero caches in
  both `fixture-watch.yml` and `pr-watch.yml`.
- **Build diff workflow: codegraph builds are no longer cached** (`edgediff.yml`, #200): the `edgediff` job saved both
  builds at its end, after the other commit's build scripts and the unsandboxed index had run, and later runs trusted
  them. Each diff job now builds both commits itself (about 40 s each); the oracle tools' cache, saved before any build,
  is the only one left.
- **Answer track: code-graph-rag questions** (`answers/ask.ts`, a logged deviation in `answers/PREREGISTRATION.md`):
  code-graph-rag 0.7.180 resolved `--repo-path .` against the sandbox's HOME, so every held-out question failed with
  "No project is indexed"; both calls now pass the indexed repository's path. Only code-graph-rag is asked again.

### Fixed
- **Go 1.27.2 for scip-go and module downloads** (`pins.env` `GO_IMAGE`, was 1.25.4): corpus v4's held-out urfave-cli
  requires go >= 1.26, and the image runs with `GOTOOLCHAIN=local`, so the first v4 held-out attempt stopped at its
  module download, before any tool or oracle ran. mux (the dev Go repository) gives the same oracle output and
  snapshots under both versions (11 of 11 files byte-identical; the SCIP index bytes differ).

### Added
- **Fixture interestingness check** (`tools/shrink.ts --check`, #189 phase A): checks replay's BROKEN
  verdict, compiler confirmation of every right edge, and compilation for TypeScript, Python and Go.
  TypeScript checks cover every candidate source and enforce semantic checking even when its config
  excludes files or enables `noCheck`. A site confirms a right edge only when the caller is the one
  innermost function on that line; right edges other than calls/instantiates are an error (exit 2),
  and Go checks also compile test files and syntax-check files a build tag excludes.
  Runs on temporary copies, supports `--build` and `--json`, and distinguishes rejected candidates
  (exit 1) from usage or tool errors (exit 2). The reducer, phase B, is listed above.
- **Scored build diff** (`graph-assay scored <base> <head>`, `differential/scored.ts`, #190): joins two finished oracle
  runs of the same repos, one per build of a tool, and classes each changed call site by SPEC §5's strict variant as
  fixed, regressed, still wrong or unverified (plus moved, gained and lost for subject edges), regressions listed first.
  It refuses a pair whose spec, subject, SCIP versions, repo pins or oracle code differ. On the published
  `results-2026-12` dev runs it reduces 1,028 changed forward and 421 changed missing-direction call sites to 17 and 63 regressions, most
  of them two shapes. Indexes nothing; exit 1 on a regression, 2 on an incomplete comparison or an error. Changed sites are grouped by
  triage shape, two examples each with the `oracle/site.ts` command (#191 step 2): on that pair the 80 regressions are
  3 shapes.
- **Scored build diff in CI** (`differential/scored-builds.ts`, the edgediff workflow's `scored` job, #191 step 3): runs
  the oracle on the dev repos with each build, one SCIP index per repo pin shared by both, and posts the scored diff
  to the job summary. Nothing is cached after upstream code has run. A regression passes the job; an incomplete comparison fails it.
- **Fixtures for open codegraph call-edge issues and PRs, from anyone** (a triage of 142 open items): #750 (TypeScript, Java
  and Luau rows of the chained-factory tracking issue), #1258 (C++ operators called as `a + b` / `a[i]`), #3492 (a Drupal
  event subscriber's handler), and PRs #3199-#3203 (Swift and Rust). Each reads BROKEN on codegraph `main` (2571b3d1);
  the eight with a PR read FIXED on its head. `issue-3614-regression` is the reverse: FIXED on `main` and BROKEN on #3620's
  head, the cases its review found. Left out: #3585, #2076 and #3555 (the fix is a guessed edge, which replay never scores
  FIXED; #186; #3555 later got a decoy fixture, below), and items already right on `main`, about a call's line, explore output or sync only.
- **Second round of open-item fixtures**, from an independent audit of the 135 items the first round excluded or
  dropped: #3490 (a Drupal hook implementation that references itself; fixed by #3583), #3088 (Symfony route to
  controller), #3135 (Vue component to its handlers) and #3420 (a Flow function type that hides `Handler`). Each reads
  BROKEN on codegraph `main` (2571b3d1) and FIXED on its PR's head, with no other fixture changed. #2651 and #3437 were
  checked again and left out: `main` already stores the edges they name. The anonymous canary now annotates Drupal's
  `.module`, `.install`, `.theme` and `.inc` files as PHP, and `.vue` files with an HTML comment after the last block,
  so these fixtures replay under it.
- **`tools/fixture-links.ts`**: lists the open upstream codegraph issues and PRs a fixture covers whose thread links no fixture (exit 1 when any), so a merged fixture batch is linked on every open thread it covers; AGENTS.md names the step. Five fixture batches had shipped without it, leaving 17 open threads unlinked.
- **Answer track, preregistered** (#135 §4, `answers/`): the dev spike's sampler, oracle pair dump, index and CLI
  question steps, frozen with their sha256 in `answers/PREREGISTRATION.md` before the corpus v4 held-out run, so the
  held-out question sample is drawn by a rule fixed before any held-out data exists (seed 135; language x oracle
  caller count, 6 per stratum; who calls F / what does F call through each tool's CLI). Reproduces the spike's 72-item
  dev draw item for item. `answers/sample-test.ts` pins the rule and the hashes. Not wired into the run.
- Regression fixtures for 25 closed colbymchenry/codegraph issues (28 fixtures): #1124, #1125, #1355, #1681, #1683
  (Python and JavaScript), #1684, #1961, #2577, #2580 (two shapes), #2581 (three shapes), #2582, #2583, #2584, #2585,
  #2586, #2588, #2589, #2594, #2596, #2761, #2945, #2968, #3272 and #3293. Each reads FIXED on codegraph `main`
  (2571b3d1) and BROKEN, GUESSED or CHANGED on a build from before its fix, so a regression shows. Left out: #1348 (route
  nodes renamed since, and the edge the issue called wrong is now made on purpose), #1358 and #2587 (the right edge is
  only ever a synthesized guess), #1522 (the fix only warns) and #3276 (the reconstructed repro already passes before the fix).
- Canary replay annotates Lua and Luau sources (`--` comments), so the Luau fixture issue-1124 can be canaried like the rest.
- Fixtures for seven Python issues filed from compiler-oracle runs: colbymchenry/codegraph#3665 (an instance of a class
  named with a leading underscore gets no type), #3666 (`get()` on a module-level instance of a project class), #3667
  (`import mod as m` of a module on `sys.path` above a script), #3668 (`x = self.helper()` ignores the return type and
  links a class the variable is named like), #3669 (`import pkg.sub` binds only `sub`), #3670 (two classes of one name:
  the first indexed wins; also a same-named subclass variant) and #3671 (four `with` targets left untyped). All eight read
  BROKEN on codegraph `main`.
- Fixtures for two Go issues from the same runs: colbymchenry/codegraph#3681 (a method call on a `range` variable,
  or on a local copied from a field, gets no edge) and #3682 (a call through a variable that holds a function is untyped,
  so the method is guessed by name). Both read BROKEN on codegraph `main`.
- Fixtures for colbymchenry/codegraph#3685 (Go: a method call on a value whose type is a type parameter gets no edge)
  and #3686 (Python: a call in a parameter's default value or `Annotated[...]` gets no edge). Both read BROKEN on
  codegraph `main`.
- Fixtures for colbymchenry/codegraph#3729 (Java: a call on a factory's result links another class's same-named
  nested type) and #3730 (Java: a call to an inherited method links a same-named class in another package). Both
  read BROKEN on codegraph `main`.
- Fixture for colbymchenry/codegraph#3700 (Python: a local built from a class alias, in the calling file, the
  class's module or a package `__init__.py`, has no type, so its method call gets no edge). Reads BROKEN on
  codegraph `main`.
- Fixtures for colbymchenry/codegraph#3723 (Python: calls inside a function miss the class that function defines
  locally; an import of the same name wins the instantiation, and a sibling function's local class of the same name
  wins the method call) and #3724 (Go: a call through an embedded field written by its type name gets no edge). Both
  read BROKEN on codegraph `main`.
- A decoy fixture for colbymchenry/codegraph#3555 (`pr-3555-decoy`, #186). It has one `wrong` edge, a guess the PR's
  heuristic should not make, and no `right` edge. The Inertia prop heuristic links a page function that declares its
  own local `title` to the server prop `title`. Reads FIXED on codegraph `main` (726b2b4, no Inertia support) and
  GUESSED on the PR head (391e240). Decoys tried for #3585 (PHP interfaces in two namespaces) and #2076 (Python bases
  with the same name in two modules) found no wrong guess on their heads, so neither has one.
- Fixtures for colbymchenry/codegraph#3719 (Java and PHP: a call on a variable named `parent`, `self` or `cls` loses
  its receiver; two fixtures, one per language), #3720 (Java: a `(` inside a string or char argument makes a call link
  the wrong overload), #3721 (Java: a call that only an inherited overload fits links the subclass's method) and #3722
  (Java: `new Outer.Inner(...)` links another class named `Inner`). All five read BROKEN on codegraph `main`.
- Fixtures for colbymchenry/codegraph#3687 (Python: after any star import, a builtin like `TimeoutError` links an
  unrelated project class) and #3688 (JavaScript: an old-style constructor imported under another name, or called
  without `new`, types nothing; two fixtures, one in the defining file). All three read BROKEN on codegraph `main`.
- **Maintainer Action** (`action.yml`, `tools/maintainer-action.ts`): replays the whole fixture set on a pull request's build and on its merge base
  with the existing replay and writes BROKEN/FIXED/GUESSED/CHANGED per fixture and totals to the job summary; `fail-on: regressions` fails
  when a fixture FIXED on the merge base is not FIXED on the PR build (unless a rerun there is FIXED), or a fixture the merge base scored
  fails to index on the PR build twice. Exit 2 ("could not compare", reason in the summary) when the set holds no fixture or either build errors
  on every fixture; a fixture erroring on both builds is rerun on both (one erroring only on the merge base, there), and one erroring on both again is listed, not compared. Runs on the caller's Node (no setup-node; checked against engines). No token, no comments. Not tagged or listed
  on the Marketplace yet. Example workflow in USAGE.md.
- **6 codegraph fixtures** for open upstream issues that had none: `issue-3612`, `-3613`, `-3615`, `-3642`, `-3643`, `-3649`, from
  each issue's own repro; every one replays BROKEN on codegraph main `2571b3d1` (#3665-#3671 are in #175). Not pinned: #3614 (a call-site
  line, which expect.v1 cannot state) and #3631, #3638, #3641 (indexing time).
- **`issue-3684`, `issue-3684-no-package-json`**: codegraph#3684, filed today: a JS/TS import of a package that is neither declared nor
  installed links a same-named project function (the case #3271's fix left out; `issue-3271` is the installed case). BROKEN on main `2571b3d1`.

### Changed
- **SPEC v8.2** (minor, §11, #169): every subject indexes a clone without any measured tool's private config files
  (`codegraph.json`; `.cgrignore`, `.cgr.toml`, code-graph-rag's `.cgr-*` state files; `.code-review-graphignore`,
  `.code-review-graph.db` with its `-wal` and `-shm`, `.code-review-graph-managed.json`, `.code-review-graph/`;
  `.cbmignore`, `.codebase-memory.json`, `.codebase-memory/`), removed at any depth, case-insensitively, by
  `oracle/mask.ts` before any index, for every subject alike; a symlink named like a listed directory goes too. A
  masked clone gets a SCIP cache key of its own. The reproduction manifest records the removed paths per repository (`masked`), and subjects
  that removed different files fail the run. No existing number moves: none of the readable corpus repositories holds
  any of these files at its pin.
- **PR watch selection**: a PR whose title or body names an issue or PR a fixture pins is checked first, drafts included (fixes for our
  issues were opened as drafts or crowded out: none of the 14 such open PRs had ever been replayed); other drafts are still skipped. The
  title and body stay in the `select` job's own file; `pr-select` reads only the issue numbers they name and passes none of the text on. Cap 6 -> 16 PRs per run; the `select` job's timeout 10 -> 25 minutes, and at most 6 unclear merge-base errors per run (each can take 60 s).
- **SPEC v8.1** (minor, §12: a new reported table; no existing number moves). Results scored from now on, the tables and the reproduction
  manifest record `SPEC v8.1`. Minor, not major: the per-language averages below are computed over the rows the existing averages already use
  and change none of them (checked: on the four-subject dev bundle `runs/dev4-ca5d6aa`, and on every `bench/tables-test.ts` fixture, the
  tables' markdown without the new section and the banner's spec line, and their JSON without `perLanguage`, are byte-identical before and after the change, under one spec version). SPEC §8 and §9 say so.
  What a minor step means for earlier results (§12): the tables compare a result's spec by major (`lib/spec.ts` `sameMajor`), so strict and
  canonical tables accept SPEC v8.0 oracle, T1 replay and PyCG results under v8.1 and refuse another major's (v7.0), naming the major they need;
  a development table marks only another major's inputs. The banner says so; it still names the version applied (`Scored under SPEC v8.1`).
- **SPEC v8.0** (major: it can move a number; on the published 2026-12 evidence no score moves, only waterfall miss causes). Results scored from now on, the tables and the
  reproduction manifest record `SPEC v8.0`; the 2026-12 results stay `SPEC v7.0` and reproduce from the `results-2026-12` tag. Decisions:
  - **Major, not minor.** Widening the canonical set changes which subjects a canonical table's noise gate reads when every subject failed on a
    language (§9), the new `dts-sibling-impl` rule changes verdicts, and the `target-not-a-node` fix moves waterfall miss causes: each can move
    a published number (§12). Checked on the 2026-12 bundle: no subject failed in its eight runs, and none of its 188,741 per-site records has
    an oracle target in a project declaration file (the only `.d.ts` targets are installed packages', playwright-core in ky and tough-cookie in
    got, which have no indexed sibling). What moves: waterfall miss causes only, for both published subjects. code-graph-rag: 117 click sites and 1 requests site from
    `target-not-a-node` to another cause through the overload set (measured in the #109 investigation); codegraph and code-graph-rag: the
    sites the node check below moves (measured on the dev bundle, not re-measured on the published one); no precision, recall or
    function-pair number. The node check
    using `found`'s own test (PR #160 review) moves, on the dev bundle (`runs/dev4-ca5d6aa`, its 20 runs re-scored with e48feed's oracle
    and this one), 19 sites' miss key and no found or missed status. 16 leave `target-not-a-node`: express code-graph-rag 2 and
    codebase-memory-mcp 2 (to `no-ref`), code-review-graph 2 (to `unresolved-ref`); requests codebase-memory-mcp 3 (to `no-ref`),
    codegraph 1 and code-review-graph 1 (to `unresolved-ref`); click codebase-memory-mcp 2 (to `no-ref`), codegraph 1 and
    code-review-graph 2 (to `unresolved-ref`). 3 `wrong-edge` keys gain the holding node's kind (requests code-graph-rag, click codegraph
    and code-graph-rag). Pairs and every total are unchanged.
  - **`target-not-a-node` counts the overload set** (§5): the miss-cause check now asks whether a node holds `D` the way `found` does,
    including the §4 overload set, so a subject that keeps only an `@overload`ed function's implementation has its miss labelled `no-ref`, not
    `target-not-a-node` (`oracle/missing.ts`; self-test `py-overload-missing-cause` fails without it). It uses `found`'s own holding test (§2
    `inTarget` with its callee-name and constructor clauses and DEF_SLACK, plus the overload set) at every site of `D` (a declaration
    sibling's too): `import { a as b }; b()` is held by node `a` (self-test `ts-alias-tnode`), a Python `super().__init__()` by the class
    node (`py-ctor-class-tnode`), and an attribute `__init__` assigns by the `__init__` node (`py-missing` now expects `unresolved-ref`); and `target-file-not-indexed` asks for none of `D`'s files indexed. `@decl` also tags `.d.mts` and `.d.cts` definitions. Scores were already right: `found`, forward
    and pairs applied the set. Conditional redefinitions (`if: def f` / `else: def f`, where scip-python picks a reachable branch) stay as they
    are, recorded as a SPEC §4 known limit, not a rule.
  - **All four subjects are canonical** (§10): codebase-memory-mcp and code-review-graph join codegraph and code-graph-rag (#109), so one blind
    held-out run measures them all. `tools/repro.ts` defaults `--subjects` to the four and refuses `--split heldout` with any other set, the
    published two included; a dev run of fewer (still with codegraph and code-graph-rag) gives development tables. `bench/tables.ts --canonical`
    defaults to the four and accepts any of them, cut from a run that holds all four on every repo (a missing run of a subject it does not
    show is refused too, as is one scored under another spec version or, shown or not, without `out-missing.json`), so each tool's maintainers can get
    their own table from the one run. The held-out refusal names the `results-2026-12` tag, where the SPEC v7.0 two-subject run reproduces.
  - **The noise strata stay over codegraph and code-graph-rag** (§9): the labelled sample was drawn from their per-site results, so counting
    the other two would weight strata the sample never drew (and changing the sample is a new labelling protocol). In a canonical table a
    language where every subject failed is judged over every canonical subject, shown or not, so tables cut from one run agree.
  - **No site lines reads `n/a`** (§3, §8): codebase-memory-mcp keeps one line per caller and callee, so it has no call-site score. Its
    call-site cells read `n/a: records no site lines (SPEC §3)` (`notApplicable` in the JSON), on every repo, including one where it failed
    (the failure stub records no adapter capability, so a failed run read as a call-site recall of 0 before); a failed run is recall 0 on
    the function-pair track only. Not applicable is neither not run nor failed. `lib/subjects/names.ts` `SITE_LINES` declares it, checked
    against each adapter.
  - **Guessed edges named per subject** (Terms), as the adapters mark them: codebase-memory-mcp `unique_name`, `suffix_match`,
    `field_type_hint`, `fuzzy`; code-review-graph `AMBIGUOUS`. code-review-graph's `INFERRED` stays scored, as decided on #109.
  - **Declaration sibling** (§4, rule `dts-sibling-impl`): a call the oracle resolves into `X.d.ts` (`.d.mts`, `.d.cts`) holds the
    definition at the same descriptor path in the indexed sibling `X.js` (`.mjs`, `.cjs`): a JS file's `require('../')` resolves to the
    package's `index.d.ts`, while `index.js` runs, so codegraph's correct edge scored `wrong-target`. An edge to the declaration still holds
    it; without a sibling definition nothing changes. A constructor only the declaration declares (`new Calc(1)`) reads as the implementation's
    class. Its definition moves with the class too, so an edge to the declared `constructor`
    node pairs as before the rule (forward and missing do not credit that node, as before the rule either). Self-test cases
    `ts-dts-sibling-js` (forward), `-missing`, `-wrong`, `-decl-pairs`, `ts-dts-sibling-ctor`, `-ctor-missing` and `-ctor-pairs`.
  - Tables name the spec version they were scored under (§12) and record `canonical` in the JSON.

### Added
- Tables: each T2 track per language (#151): a "T2 compiler agreement per language" section with a call-site and a function-pair table,
  each subject's macro precision and recall (strict on the call-site track) per language, with the repos behind it and `n`, and
  `perLanguage` in the JSON (micro too). Same rules as the averages (SPEC §8, §9): a failed run is recall 0 with precision left out, a repo
  one subject never ran is left out for every subject (a language with none left reads `not run`), a diagnostic language is left out with
  its reason, and codebase-memory-mcp's call-site cells are `n/a` (`null` in the JSON, never 0). Intervals are the existing repo-cluster
  bootstrap within the language, each cell on its own stream seeded from `--seed`, the metric, the subject and the language, so the
  existing averages' intervals do not move and a canonical cut shows the cells of the full table; a cell over one repository with a rate
  has no interval and says so. A call-site cell's failed list counts the rows it averages (site lines); function-pair cells over results
  recorded before the track name them, and a cell with no other repo reads so (`null`, `noPairs` in the JSON).
- `corpus/v4.txt` (#149): corpus v3 with its held-out koa row replaced by restify, because codegraph's commits
  validated its JavaScript resolver on koa (`corpus/ERRATA.md`). `tools/repro.ts --corpus v4` runs it; v3 stays as
  registered. Candidates are now also screened by the measured tools' commit history.
- Tables: call-site precision by resolution tier (`resolvedBy`, e.g. code-review-graph's EXTRACTED / INFERRED) per subject and repo, with scored, ok and wrong counts, in `tables.md` and `tables.json` (#109). A reported breakdown only: no average, score or rule changes, and subjects that record no tier print nothing new. Every subject that records `resolvedBy` gets rows, including codegraph's and code-graph-rag's resolution strategies; diagnostic-language repos are marked.
- `tools/repro.ts --corpus v1|v3|v4` (default v1) (#149). `--split heldout --publish --corpus v4` indexes corpus v4's nine
  held-out repositories and records v4's sha256 in the manifest; v3 runs for dev only (publishing it is refused, since v4
  supersedes it); without the option the run reads v1 as before.

### Fixed
- CI's `check` job may run for 20 minutes instead of 10: it takes 8 to 10 minutes on a hosted runner, and at 10 about a
  fifth of jobs (26 of 120 since 2026-12-04) were cancelled before it finished, none of them on a failed step.
- A reproduction run that cannot read a measured subject's version no longer exits 0 with `versions.<subject>: null` (#138).
  A canonical or `--publish` run fails before fetching or indexing, naming the subject and the underlying error (for
  example git's `detected dubious ownership`) in `manifest.error`; a development run records the reason as
  `versionErrors.<subject>` and warns. Each adapter has a `versionInfo()` that reports why; `version()` still returns a
  string or null. The same holds for `cgrGo` when `CGQA_CGR_GO` is set and its `go version` cannot be read (unset stays
  null with no error).
- Reproduction version check follow-ups (#162). On a host, the versions step's JSON is read from its stdout alone
  (`logs/versions.json`; stderr stays in `logs/versions.log`), so Node 22's SQLite ExperimentalWarning no longer turns
  `manifest.error` into a JSON parse error. The run drops `CGQA_BUILD` from its environment, with a warning, so
  `oracle/run.sh` indexes the default build whose version the manifest records and which T1 and T3 measure. With
  `CGQA_CGR_GO_FRONTEND=treesitter` (exactly: code-graph-rag reads `TreeSitter` as its default, auto, and so does the
  run now, for the version check and the go-mod download) an unreadable `CGQA_CGR_GO` no longer fails a canonical run:
  the adapter puts no Go on PATH and mounts none, and the reason is recorded as `versionNotes.cgrGo`. A version read that exits non-zero with an empty stderr gives stdout's tail as the reason, and a
  script whose `#!` interpreter is missing (a removed venv) is reported as that, not as the script ENOENT. Since
  `lib/subjects/version.ts` is hashed into every adapter's `adapterSha256`, every adapter hash changes; no score does.
- code-graph-rag's Go settings in a reproduction run (#165). A run that measures code-graph-rag with only one of
  `CGQA_CGR_GO` and `CGQA_CGR_GOMODCACHE` set fails before fetching, development runs included, instead of at its
  first index; with `CGQA_CGR_GO_FRONTEND=treesitter` neither is used, so a half-set pair is accepted. The manifest's
  `versions.cgrGoFrontend` is now the setting code-graph-rag reads (`auto`, `treesitter` or `gotypes`; it reads any
  other value, such as `TreeSitter`, as `auto`), and `cgrGoFrontendEnv` the raw variable. Under `treesitter`,
  `versions.cgrGo` is null and a readable toolchain's version is recorded in `versionNotes.cgrGo` as unused. A failed
  versions step prints and names its stdout file too. The code-graph-rag adapter no longer leaves its temporary HOME
  behind when it refuses the Go settings. The adapter always passes `GO_FRONTEND` (`auto` when
  `CGQA_CGR_GO_FRONTEND` is unset), so the setting the manifest records is the one code-graph-rag was given, not its own
  default. (A `.env` in the indexed repository no longer reaches code-graph-rag at all: #168.) code-graph-rag's `adapterSha256` changes; no score does.
- `tools/setup.sh` installs code-graph-rag's lock into a venv named for the lock's hash (`$subjects/cgr/venv-<hash>`, `cgr/venv` linking to it after pip succeeds), as it already did for code-review-graph (#125). A lock change used to reinstall over `cgr/venv`, so a package the new lock dropped stayed installed and a host that had run setup differed from a fresh host or the image. As for code-review-graph, a venv is reused only if its interpreter still runs, a failed install keeps the working venv linked, and once the new venv is linked the venvs of earlier locks and a plain pre-scheme `cgr/venv` are removed. Nothing that is published moves: the current lock installs the same packages, no manifest or adapter hash records the venv path, and every reader (`lib/subjects/code-graph-rag.ts`) goes through the `cgr/venv` link. `GRAPH_ASSAY_SETUP_PYTHON` overrides the venv interpreter (for the test's stand-in). Test: `tools/setup-test.ts`.
- The TS/JS oracle indexes the `.js` files of a JavaScript repo that has no tsconfig / jsconfig and any `.ts` file (an `index.d.ts`, a `test/types/*.tst.ts`) (#149). scip-typescript's `--infer-tsconfig` wrote `{}` (no `allowJs`) as soon as one `.ts` file existed, so no `.js` file was indexed: every `.js` call site became `outside-scip` (unscored) and only the `.ts` sites were scored. `oracle/ts-infer.ts` now writes `{"compilerOptions":{"allowJs":true}}` for such a project (written by the host, untracked, removed after indexing), so run.sh no longer passes `--infer-tsconfig` or needs the bwrap overlay. A JS-only repo indexes as before (same config); repos with a tsconfig / jsconfig are untouched; express (no `.ts` file at its pinned commit) and ky and got (own tsconfig) keep their scores. No SPEC change (§7 already says every tracked file is indexed; no rule or published number moves). The SCIP cache key names an inferred config, so an index made before is not reused; `ts-infer.ts` refuses a project dir that is a link or leads outside the copy, and a non-directory project argument passes through. Tests: `oracle/ts-infer-test.ts` (config, refusals, run.sh wiring) and the case `ts-infer-allowjs`, a frozen-index regression pin (it fails if its index is regenerated with `--infer-tsconfig`; it does not run the indexer).

### Security
- `docker/package-lock.json` no longer carries glob 7.2.3 (GHSA-c6wh-w8c3-cv3g, ignore patterns bypassed by brace
  paths; osv-scanner failed CI's security scan on it). `docker/package.json` overrides glob to 14.0.6, the fixed release,
  and the lock was regenerated: only glob's own dependency subtree changes (the added glob, minimatch, minipass,
  path-scurry, lru-cache and @isaacs/nonrecursive-glob-match are BlueOak-1.0.0, a permissive license; the removed packages were
  ISC or MIT; balanced-match and brace-expansion stay MIT), and the lock's root entry drops a `license` field that `docker/package.json`
  never had. The Docker image gets the new tree; a host's tools dir (`tools/setup-oracle-tools.sh`) reinstalls only when
  a scip version changes, so an existing host keeps glob 7.2.3 (unused) until the `node_modules` there is removed and setup
  is rerun. Unreachable before and after: glob is declared by
  `@sourcegraph/scip-python@0.6.8` (`^7.2.0`), but none of its shipped JavaScript requires it. Checked: scip-python's index
  of a small project is byte-identical under the old and the new lock.
- code-graph-rag no longer runs from the indexed repository (#168). It reads a `.env` in its working directory
  (pydantic-settings `env_file` and python-dotenv, release 0.7.180), so a `.env` committed in a measured repository could
  set any setting the adapter does not pass, such as `CGR_CAPTURE_LOCAL_DEFINITIONS`, unrecorded. The adapter now runs it
  from its sandbox HOME with `--repo-path <repo>`. Checked with the real tool on the dev repos: mux's snapshot is
  byte-identical before and after; requests' node set is identical and its edges differ only in the three call edges
  that already vary between runs of the old adapter; a copy of requests with `CGR_CAPTURE_LOCAL_DEFINITIONS=false` in
  `.env` lost 35 nodes before and matches the plain repository after. code-graph-rag's `adapterSha256` changes; no score does.
- The Docker reproduction runs as uid 1000, not root (#10). `docker run --user "$(id -u):$(id -g)"`
  writes the results as your user; the image's tools stay root-owned and read-only to the run.
- Labellers run sandboxed (#9). Where bubblewrap works, each labeller process sees `$HOME`, `/tmp`
  and `/run` empty except its repository copy, its CLI and its own credentials (`oracle/sandboxed.ts`,
  network kept; the rest of the host filesystem stays readable), so a prompt injection in a corpus file
  can no longer steer one to your other repositories or credentials; elsewhere the old refusal stands.
  The labeller's repository copy now keeps links as written, so a relative link inside the repository
  leads within the copy. Opus's and the harness labellers' tool lists are also read from the CLI's structured output,
  not only the model's answer; Codex prints none, so sol and astra keep the probe alone. Codex
  labellers no longer run the user's codex hooks.
- The indexer sandbox's round-5 follow-ups (#122). The overlay check (bwrap 0.11) applies only to
  scip-typescript's run, so with an older bwrap scip-go and scip-python keep bubblewrap. A path is walked
  as the kernel walks it, and every hidden link on the way is made again inside the sandbox, so a
  `node_modules` link or path file through a symlinked directory resolves as on the host. Go modules are
  not downloaded on the host when a go.work `use` or a local `replace` (in go.work, go.mod or a used module) points outside the repository, read strictly from the files as text (`oracle/go-outside.ts`; a line not in a plain form counts as outside). scip-typescript gets the overlay only when it writes a tsconfig.
  `$HOME` reached through a symlink is hidden at its real path. scip-python's temp dirs fall back to
  `/tmp` when TMPDIR is relative or (through links too) under `/run`, `/proc`, `/dev` or `/sys`. The host
  go commands and scip-go read only the repository's own go.work (`GOWORK`).
- The SCIP indexers run isolated (#8). scip-typescript, scip-go and scip-python go through
  `oracle/sandboxed.ts`: bubblewrap over the host filesystem read-only, with `$HOME`, `/tmp` and `/run`
  empty but for the paths each needs, no network, and a memory limit (`ORACLE_INDEX_MEMORY`, default 16g)
  in a systemd user scope; else `unshare -rn`; else unisolated with a warning. scip-go reads Go modules
  offline from `ORACLE_GOMODCACHE`, filled by `go mod download` on the host with the toolchain go.mod asks
  for. scip-typescript writes a plain-JS project's inferred tsconfig into a throwaway overlay of the copy;
  the copy itself is never writable. Nothing that is or leads to `$HOME`, `/tmp`, `/run`, `/proc`, `/dev` or
  `/sys` is ever bound into the sandbox, and nothing in a dot-dir of `$HOME` that a `node_modules` link or a
  path file names. scip-java's container drops all
  capabilities, sets no-new-privileges, bounds processes and memory, and its image is pinned by digest.
  The indexes are unchanged: on fourteen test repositories (TS with a typed dependency, workspace links in
  `node_modules`, a `file:` dependency and an `npm link` chain from outside the checkout, plain JS; Python
  with and without a `.venv`, a path file, a path file through a link; Go with a module dependency, cgo, an
  empty go.sum, a vendored private module and a go.mod newer than the installed Go) and a Maven project,
  every document, occurrence and symbol matches the unsandboxed run. A first version on the subjects' docker image changed four of them (no gcc,
  no host Python, dangling workspace links, a read-only repo for the inferred tsconfig) and was dropped.
  Every cached SCIP index is re-made once, since `scip-python.sh` is part of the cache key.

### Added
- Corpus v3 (`corpus/v3.txt`, #108), preregistered before any of its held-out repositories was cloned or
  indexed: v1's dev rows, and nine new held-out repositories (Python: urllib3, falcon, typer; Go: resty, urfave/cli,
  echo; JavaScript: superagent, find-my-way, koa). The header records the screening and the rejects.
- `pins.env`: the reproduction's pins in one file (#10). The Dockerfile reads them as build args
  (`tools/pins-args > /dev/null && docker build --platform linux/amd64 $(tools/pins-args) …`; a build without them, or with one that differs from the file, fails), the setup
  scripts read single pins from it with `tools/pins-args --get` (nothing sources it), and every manifest records its sha256. `tools/repro-test.ts` fails on a pin written
  anywhere else. No pin changed.
- A fixture for colbymchenry/codegraph#3572: a local set by a method call on a const imported from another
  file (`const parent = client.create({})`) takes no type, so `parent.extend({})` links nothing; the same
  call on a parameter links (the issue's control). On codegraph `main` it reads BROKEN.
- Fixtures for colbymchenry/codegraph#3607 (five calls on DOM values the project extends that #3524 stopped
  linking: a global augmentation, an extended interface, a custom element, a reassigned JS local, a
  type-alias factory) and #3608 (a canvas context chained onto a same-file factory still takes the
  one-method guess). On codegraph `main` all six read BROKEN.
- code-graph-rag runs with its Go type checker. Its default (`GO_FRONTEND=auto`) adds `go/types` call
  facts when Go 1.27.2 or newer is on PATH; the adapter's PATH had no Go and the image's Go was 1.25.4,
  so every earlier run used its tree-sitter fallback. The image adds Go 1.27.2 for code-graph-rag
  (`CGQA_CGR_GO`) and an offline module cache (`CGQA_CGR_GOMODCACHE`) that `tools/repro.ts` fills for
  each Go repository; `CGQA_CGR_GO_FRONTEND=treesitter` reproduces the earlier runs, and the manifest's
  versions record both. code-graph-rag's Go rows (mux, cobra) change, and fixture `g1-go-new-receiver`
  replays as FIXED instead of CHANGED. scip-go uses `go/types` too, so with the checker on those rows are
  not independent of the oracle. With `CGQA_CGR_GO_FRONTEND=treesitter` nothing reads that cache, so
  `tools/repro.ts` skips filling it.
- The Docker image installs codebase-memory-mcp 0.12.1 and code-review-graph 2.4.0 at `tools/setup.sh`'s pins, and
  `tools/repro.ts --subjects` adds them to a dev run (#109, wiring). The default and every canonical table stay
  codegraph and code-graph-rag. A set must include both; with others added it gives development tables, and the
  held-out split refuses it. `bench/tables.ts --strict` holds those tables to the evidence canonical ones need.
- Four more fixtures from open colbymchenry/codegraph PRs with a wrong or missing edge, each BROKEN on main
  73c6cff6 and FIXED on the PR's head: `issue-3473` (Express routes on a custom receiver name are not
  indexed; #3479), `pr-3132` (a Kotlin call lands on an overload its argument count rules out), `pr-3206`
  (a Swift static `Type.member()` call links another type's member) and `pr-3262` (C# member calls split
  across lines are lost). `issue-3470` adds the PR test's `from helpers import check` case beside the
  issue's attribute import. `known-shapes.json` adds the four at f72c9d2e; every other entry is unchanged.
- Six fixtures for open colbymchenry/codegraph issues and PRs with a wrong or missing call edge and no
  fixture yet, each BROKEN on main 73c6cff6 and FIXED on the head of the PR that addresses it:
  `issue-3422` (a TypeScript local set from an instance method's result gets no type; #3427),
  `issue-3429` (a value named like a class links its calls to that class's static method; #3438),
  `issue-3430` (a Python parameter named like an imported function links to it when read; #3435),
  `issue-3470` (Python import roots declared in pyproject.toml, pytest `pythonpath` and pyright
  `extraPaths`, are ignored; #3480), and two from
  PR tests with no issue: `pr-2754` (an import of a module that hands on an import or an expression
  default lands on a namesake or the first export; four of the test's cases, one directory each) and
  `pr-2800` (a default import of a barrel that `export *`s reaches the forwarded module's first function).
  Issue fixtures are the issue's repro; PR fixtures are the files the PR's test writes. `pr-<n>` names a
  fixture whose `issue` field is a PR number. `known-shapes.json` adds the six at f72c9d2e; every existing
  entry is unchanged.
- Six fixtures for colbymchenry/codegraph issues filed 2026-11-21, each the issue's own repro, all BROKEN
  on 461a5d87 (v1.6.4): `issue-3443` (a parameter typed only by its callback type links another class's
  method), `issue-3444` (a canvas context held in a local still takes the one-method guess), `issue-3445`
  (Python loop variables and decorated functions typed by their name), `issue-3446` (a Python `with`
  tuple target or loop variable holding a stdlib object links the only project method), `issue-3447` (a Go
  local initialized by a chain starting with `new(T)` is typed `T`) and `issue-3448` (a Go local takes a
  same-named closure parameter's type). Where the issue names the right target (`issue-3443`, `issue-3447`),
  `right` pins it; a variant with the bug removed scores FIXED. The Go fixtures keep `Router` and `Route` in
  separate files: with both in one file, the oracle before SPEC v6.0 read the wrong `Route.Path` edge as
  `ok`, because `Router.Path` is declared on the line above (see the SPEC v6.0 entry below). `known-shapes.json` adds the six, tagged at f72c9d2e like the
  rest; every existing entry is unchanged.
- `.runechoguardignore` lists the DOM types `CanvasRenderingContext2D` and `HTMLCanvasElement`, so the
  runecho-guard pre-commit check doesn't flag them as unresolved in fixtures.
- `bench/triage.ts --tables <tables.json>` (#6): triage ranks shapes over the rows the tables average on the
  call-site track (repos every subject ran, no diagnostic language, site lines), so points at stake agree
  with the headline; each subject lists what it left out and why. Results under another SPEC version stay
  in, as the tables average them (they refuse them only when canonical). On the canonical held-out
  run it leaves out got (TypeScript is diagnostic under SPEC v5.0). Without it triage ranks every work dir,
  and its report says so. `bench/tables.ts` is unchanged.
- Adapter conformance for every subject (#11): `bin/graph-assay conformance --subject <name> <build>`
  runs the generic checks (valid snapshot, site lines when claimed, the declared column encoding, a
  definition in every corpus file) for any adapter, counts against the subject's own output for codegraph
  (its SQLite store) and code-graph-rag (its JSON export), and compares code-graph-rag's edges with its
  export by endpoints, line and column. A subject with no count check says so in its verdict. Reports now list the corpus definitions each subject extracted.
  code-graph-rag 0.7.1 is conformant; its columns are UTF-8 bytes (its adapter then declared `unknown`, so the
  oracle used them only on ASCII lines; it declares `utf8` since SPEC v7.0). `lib/conformance.ts` is a
  scorer file, so `manifest.scorers.sha256` changes.
- `tools/repro.ts --split heldout --publish`: the reproduction image can run the held-out split, which it
  refuses without `--publish` (SPEC §9), and refuses `--publish` on dev; the manifest records the split and
  the flag. `docker/got-package-lock.json` freezes got's install; an `npm` corpus entry without a lock fails
  before anything is fetched.
- Subject isolation where unprivileged user namespaces are blocked (Ubuntu 24.04's AppArmor default):
  `lib/sandbox.ts` runs every adapter's index process under `unshare -rn` where it works, else in a
  throwaway container (`docker/sandbox.Dockerfile`, built by `tools/setup.sh`; `--no-sandbox` skips)
  with no network, no capabilities, no new privileges, a read-only root, a lifetime bounded inside
  the container, and only the indexed dir, the sandbox HOME and the tool's install mounted; the host
  then refuses the tool's output if it holds anything but plain files and directories. The image's packages come from
  snapshot.ubuntu.com at one date. `GRAPH_ASSAY_ISOLATION` picks the backend, `GRAPH_ASSAY_SANDBOX_RO` adds read-only mounts.
  code-graph-rag still refuses to run unisolated. `tools/setup.sh` makes the Python venvs from
  `/usr/bin/python3.12` where it exists, so they run in the container; the code-review-graph venv is
  keyed by its interpreter as well as its lock. `lib/sandbox.ts` is part of every adapter hash.
- Tables, triage and the site inspector read every registered subject, not just codegraph and
  code-graph-rag. `lib/subjects/names.ts` is the data-only subject list the scorers use (work-dir
  suffix `-<subject>`, T1/T3 tags `cg`/`cgr`/`cbm`/`crg`); `names-test.ts` checks it against the
  adapter registry. `bench/tables.ts` and `bench/triage.ts` take `--subjects a,b`, defaulting to every
  subject with a work dir (canonical tables: codegraph and code-graph-rag); averages still cover only
  the repos every chosen subject ran (SPEC §8), and a default selection that narrows them warns. T3
  compares the challenge fingerprints of every subject with a T3 run against the first such subject's.
- A fourth subject, code-review-graph 2.4.0 (`lib/subjects/code-review-graph.ts`): builds in a
  sandboxed HOME and data dir with Jedi enrichment off, and maps the graph's nodes and edges (paths
  made relative) to a snapshot v1 with site lines and unresolved calls; an ambiguous call becomes a
  guessed edge to each of crg's candidates. The repo root is pinned to the indexed dir. Members take
  their containers from crg's symbols (`Router.Host`, `Main.N.b`), and a definition nested deeper
  under that owner (by crg's spans) holds them more tightly; a bare name takes its innermost span. `tools/setup.sh` installs
  it from `docker/crg-requirements.lock` with `--require-hashes` into a fresh per-lock venv that
  replaces the old one only once installed (Python 3.11+, Linux or macOS; `--no-crg` skips). Setup
  now checks every part's platform before installing anything. `lib/adapter-test.ts` gains a golden mapping test, a sandbox
  probe, and hermetic checks of path stripping and container chains.
- A third subject, codebase-memory-mcp 0.12.1 (`lib/subjects/codebase-memory-mcp.ts`): indexes in a
  sandboxed HOME and cache with the repo as the allowed root, and maps the graph's nodes and edges to
  a snapshot v1. It declares no site lines (cbm keeps one edge per caller and callee), so it is
  scored on the function-pair track. Edges resolved by a strategy cbm itself calls a weak name-only
  match are guessed. `tools/setup.sh` installs the linux-amd64 release, sha256-pinned (`--no-cbm`
  skips). A golden mapping test and a sandbox probe join `lib/adapter-test.ts`.
- `fixtures/cbm-candidates/`, two unfiled codebase-memory-mcp repros, both BROKEN on 0.12.1:
  `cbm1-js-ts-same-stem` (`client.js` next to `client.ts`: a function defined in both becomes one node, and the TS file's call lands on the JS one)
  and `cbm2-py-nested-call-lifted` (a call inside a nested function is recorded on the module).
- Five fixtures for forms next to colbymchenry/codegraph#2976 and #2975 that neither issue lists and
  that no open fix covers (all BROKEN on f72c9d2e and on PRs #3138, #3139 and #3140):
  `java-fq-static-receiver` (`com.x.b.Util.log(...)` in a file that imports `com.x.a.*`, so only
  honouring the qualifier gives `com.x.b`), `java-typed-var-wildcard` (`Util u = new Util(); u.run();`
  under `import com.x.b.*`; `right` also pins the `new` to `com.x.b`), and three Laravel route forms
  that still link the top-level controller: `laravel-route-group-use`, `laravel-route-namespace-use`
  and `laravel-route-fq-class`. Their sources copy the parent fixture (`issue-2976` or `issue-2975`)
  except the caller file; each `expect.json` names the upstream issue it was filed as (#3290,
  #3291, and #3292 for the three Laravel forms), a note, and only the edges of its own form.
  `known-shapes.json` lists them untagged (no oracle indexer for Java or PHP).
- Fixture `issue-3271` for colbymchenry/codegraph#3271: an import of a package that `package.json`
  doesn't list but `node_modules` holds links to an unrelated project export of the same name.
- A fixture whose bug depends on installed packages keeps them in `node_modules.fixture/`. Every copy
  a subject indexes (replay, metamorphic, `builds`, `modes`, `shadow`, labeller qualification,
  tag-fixtures) puts it in place as `node_modules`, so ignore files and copy filters that drop
  `node_modules` leave it alone. The labeller's own copy still hides installed packages.
- Type checking of `lib/` as JavaScript (`tsc --noEmit` with `allowJs` + `checkJs`), run by
  `graph-assay check`, which now needs `npm ci --ignore-scripts` first and fails without it. Dev
  dependencies only, pinned: `typescript` 6.0.3 (Apache-2.0) and `@types/node` 22.20.5 (MIT); the
  runtime still has no npm dependencies. First phase of the TypeScript migration (#14). The type
  check runs last and prints every diagnostic, then one verdict line: it counts type and config errors
  separately and says when tsc failed with no diagnostics or was cut short. It refuses a missing or
  stale install, or an unreadable lockfile, with a FAIL line. It passes `--noEmit` on the command line,
  so even an unparseable `tsconfig.json` writes no `.js`. `npm run typecheck` runs the same check,
  install guards included, and passes extra arguments on to tsc.
- `check` step labels print flags as given, also when `check` runs from another directory. A failing
  step shows its last 40 lines, not 8, and says how many earlier lines it left out.

### Changed
- The results are published as release `results-2026-12`; it was tagged on a branch, and main now carries its
  pins, errata and notes, and the README says so (it still said the tables were unpublished).
- `corpus/ERRATA.md`: corpus v1's claim that no held-out repository was indexed or read before 2026-11-05 is wrong for
  httpx and cobra. No score changes, and the corpus files are unchanged. From codegraph v1.6.4 on (so the v1.6.7 pin),
  codegraph's httpx rows come from a build that contains a fix made on httpx at the pinned commit.
- The reproduction measures codegraph `v1.6.7` (`1dd70eb2`, was `147fe290`) and code-graph-rag 0.7.180 (was 0.7.1),
  now set in `pins.env` (on the `results-2026-12` tag, in `Dockerfile` and `tools/setup.sh`); on that tag everything else is as on `main` at `fd05dcd` (SPEC v7.0), so the Nov 17 builds
  and these are scored by the same scorer and image recipe.
  `docker/requirements.lock` is re-resolved for 0.7.180 in the image's Python (wheels only, PyPI SHA256s; its
  `tree-sitter` moves 0.26.0 to 0.27.0, and grammars move too: `tree-sitter-c` 0.24.2 to 0.24.1, and
  `tree-sitter-c-sharp`, `-php` and `-scala`). The code-graph-rag adapter's logic needed no change: same `cgr start` flags,
  same export shape (new edge property `import_scope` and node property `object_binding`, not read); its install comment
  names 0.7.180, so its `adapterSha256` changes. The tables' determinism note carries 0.7.180's spread (none seen).
  `graph-assay conformance` in the image passes for both new builds (`adapter conformant`): codegraph v1.6.7's columns
  are UTF-16 and code-graph-rag 0.7.180's UTF-8, as each adapter declares. Fixture verdicts, in the image (Go checker on):
  code-graph-rag's own set gives the same verdicts on 0.7.180 as on 0.7.1 with the Go checker on for both, each in its own image built at `fd05dcd`
  (`g1-go-new-receiver` is FIXED on both with the checker on; `fixtures/cgr-candidates/README.md` gains a
  0.7.180 column); on codegraph's
  set, codegraph v1.6.7 moves 49 of the 61 fixtures at `fd05dcd` (BROKEN 55 to 8, FIXED 4 to 49, CHANGED 0 to 4) and code-graph-rag 0.7.180 moves
  `issue-2951` from CHANGED to FIXED and `n5-ts-barrel-member` from GUESSED to CHANGED.
- SPEC v6.0 (#78): the `DEF_SLACK` exception (a node may start up to 2 lines below the definition, for
  `const x =\n (…) =>`) no longer applies when another subject node of the callee's name and a definition
  kind holds the definition: it starts there, or spans it from a decorator above (rule
  `def-slack-own-node`, on the call-site and function-pair tracks). Before, a wrong edge to a one-line
  method declared right below a same-named one scored `ok` forward and `found` missing, in any language.
  A value node (`const W = wrap(\n function W…)`'s constant) does not count, nor does a node that
  encloses the target, so those stay `ok`. A type alias does not count either, and on
  the pair track a caller whose only nearby same-named definitions belong to other nodes is left
  unmapped. Self-tests `go-def-slack`, `go-def-slack-missing`, `go-def-slack-pairs`,
  `go-def-slack-caller` and `py-def-slack-decorated` fail with the rule off; `ts-def-slack-arrow`,
  `ts-def-slack-wrapper`, `ts-def-slack-enclosing`, `ts-def-slack-value` and `ts-def-slack-type` keep
  the slack's cases `ok`. `oracle/test/run.ts` patches can pick a node by `start`, and move, retype or
  rename one with a validated `span` op. On the dev split it changes no verdict and no function pair: no site flips in 58 comparisons and
  identical pair sets in all 29 runs (23 cached work dirs across the four subjects, plus codegraph
  461a5d87's runs of mux, ky, express, click, requests and excalidraw; the two cached mux dirs predate
  the current oracle and were skipped).
- For the 2026-11-17 run, the reproduction measured codegraph `147fe290` (upstream `main` on 2026-11-17, was
  `f72c9d2e`) and code-graph-rag 0.7.1 (was 0.5.0; both since replaced by the v1.6.7 / 0.7.180 pins above), in `Dockerfile` and `tools/setup.sh`.
  `docker/requirements.lock` is re-resolved for 0.7.1 in the image's Python (wheels only, PyPI
  SHA256s). The code-graph-rag adapter's logic needed no change: 0.7.1 takes the same `cgr start`
  flags, its export has the same shape, and the adapter test's source maps to the same snapshot; its
  install comment names 0.7.1 now, so its `adapterSha256` changes. Each tool's verdicts on its own
  fixture set are unchanged (`fixtures/cgr-candidates/README.md` gains a 0.7.1 column); on codegraph's
  set, code-graph-rag 0.7.1 moves `n4-py-builtin` from GUESSED to FIXED. 0.7.1 was
  not deterministic on ky (TECHNICAL, Determinism). Edgediff's
  self-test pair stays `60b0d7a9 -> f72c9d2e`.
- **SPEC v5.0** (major: it moves published numbers). The diagnostic-language gate (§9) weights the
  labelled sample's strata by their share of the tabled run's sites where SCIP answers instead of
  pooling the sample, whose quotas over-represent disagreements by design; the bound is a stratified
  Agresti-Coull interval, and a stratum carrying at least 5% of the weight with fewer than 20
  labelled answers makes the language diagnostic. The strata are counted over both canonical
  subjects (where one failed on a repo, over the other alone, an approximation; a language is left
  ungated only when every tabled subject failed on all its repos, where recall is 0 and precision
  undefined); tables without per-site results or missing a codegraph or a code-graph-rag run are
  refused. TypeScript becomes diagnostic
  on both splits: 2 labelled disagreements and 9 labelled oracle-only sites stand for about a quarter
  of the sites each; JavaScript stays scored by one site (TECHNICAL.md). The strata rule moves to `labels/strata.ts`, shared by the sampler and the
  tables, which report each language's weights, weighted rate and bound. Issue #2.
- **SPEC v4.0** (major: it moves a published number). `skip-composite-literal` reads every signature
  from the file's own source (from a declaration's or func literal's `func` to its body's `{`, the
  whole file lexed: comments, strings, raw strings), whatever its layout and never from the subject's
  caller, instead of matching line shapes. So a signature over several lines, a closure's, and one
  taking `interface{}` are signatures, and a literal after a leading `)` or after a multi-line raw
  string holding a brace is a literal. A function-local type (in a `type (` group too) and any type in
  a literal's type expression (`map[T]V{}`, `map[T]struct{}{}`, `[]func() T{}`,
  `map[string]func(T) error{}`) count; a conversion `T(x)` before a block's `{` does not. On the corpus only
  code-graph-rag's held-out cobra changes: eight literals of a function-local struct type are skipped.
  Follow-ups from the #57 review.
- **SPEC v3.0** (major: it moves published numbers). New rule `skip-composite-literal` (Go, call-site
  and function-pair tracks): a composite literal `T{...}`, `&T{...}`, `pkg.T{...}` or `G[int]{...}` is not a call, as a
  Go conversion `T(x)` is not. codegraph links the literal's type with an `instantiates` edge; the
  call-site track scored it `ok` (SCIP resolves the type name), while the function-pair track, which
  builds oracle units from call sites only, had no oracle pair for it and counted the subject's pair
  as an oracle disagreement. Now the edge is skipped forward (counted in the waterfall) and makes no
  pair. The edge must be an `instantiates` edge to a type and sit on the literal itself, so a
  same-named method call on the line (`s.Options(Options{})`) and a function's result type stay
  scored. Prompted by the held-out run (cobra); on dev only the Go repository mux changes, and every
  unit that leaves is a literal. Self-tests
  `go-composite-literal`, `go-composite-literal-pairs`. Results under v2.0 and v1.0 keep their labels.
- **SPEC v2.0** (major: it moves published numbers). New rule `scip-name-mismatch` (Python, both
  directions): where scip-python's symbol for a function, method or class the project defines names
  another definition than the identifier it sits on (and no `import A as B` rename explains it), the
  oracle has no answer there. Forward the site is unaligned, missing it is
  skipped (counted in the waterfall), and on the function-pair track the reference no longer makes a
  subject pair an oracle disagreement. scip-python 0.6.8 resolves names a package re-exports with
  `from ._m import *` to another definition of the module: in held-out httpx `httpx.Response` ->
  `Request#`, `httpx.MockTransport` -> `ASGITransport#` (595 call sites), which v1.0 scored as the
  subjects' wrong targets. Prompted by the first held-out run; on dev it touches no scored unit (the
  57 mismatches in requests and click are standard-library targets). Self-tests `py-star-import`,
  `py-star-import-missing`. Results under v1.0 keep that label.
- `replay` prints `unfiled` for a fixture with no upstream issue (`issue` null or 0), as `bench/triage.ts`
  does, and sizes the name column to the longest fixture name. `fixtures/replay.mts` is a scorer file, so
  this changed `manifest.scorers.sha256`.
- `lib/` is TypeScript: every `lib/**/*.mjs` is now `.ts`, run by Node's type stripping with no build
  step, so the Node floor is 22.18 (`engines.node`: `>=22.18.0 <25`). `lib/types.ts` types the
  snapshot and expectation schemas once, and the scorers and adapters import it. Callers outside
  `lib/` stay `.mjs` and import the `.ts` paths. Behaviour is unchanged: fixture replay gives the same
  per-site results, and the adapter goldens are byte-identical. Second phase of #14.
- `adapterSha256` changes for both adapters, because the hashed files are renamed to `.ts` and
  retyped. Results recorded before this change carry the old hashes.
- `oracle/` is TypeScript too. Its scripts (`oracle/*.ts`, `oracle/test/run.ts`, `regen.ts`) run
  through Node's type stripping, and `tsc` checks them along with `lib/`. `oracle/package.json` marks
  them as ES modules. Self-test cases are copied to a temp dir before anything indexes them, so the
  marker never reaches a case's sources. Oracle output is byte-identical: the same results on every
  self-test case, with each rule disabled in turn, and on a cached excalidraw run in both modes. Third
  phase of #14.
- `oracle/oracle.ts` is now only the command line (#7). The work moves to modules that do nothing at
  import time:
  - `context.ts`: options and loading;
  - `forward.ts`, `missing.ts`, `pairs.ts`: the checks;
  - `braces.ts`: caller ranges;
  - `report.ts`: output;
  - `symbols.ts`: shared helpers.

  `oracle/tracks-test.ts` drives them in-process. `--mutate` finds rules in every module that
  `oracle.ts` imports. `createContext` refuses an unknown `ORACLE_LANG`, as the command line does. Output is
  byte-identical, with one exception: missing mode no longer calls `process.exit(0)`, so Node's SQLite
  warning now reaches stderr, as it already did in forward mode.
- The scorer manifest (`manifest.scorers`) hashes oracle/'s `.ts` scripts and `oracle/package.json`,
  so its `sha256` changes. It no longer hashes `oracle/test/ts-forward/helper.mjs`, a self-test case
  source that git's `oracle/*.mjs` pathspec matched across directories.
- `bench/`, `metamorphic/`, `benchmarks/` and `differential/` are TypeScript too. Each has a
  `package.json` marking its scripts as ES modules, and `tsc` checks them. The replay script is
  `fixtures/replay.mts`: the `.mts` extension makes it an ES module without a `fixtures/package.json`,
  which would also cover the fixture sources there. Type fixes are annotations only. The bench tables
  and triage give byte-identical JSON on the cached oracle runs. Their Markdown differs only in the
  script name they print. The scripts that need a codegraph build were checked through their hermetic
  tests and their usage paths. The scorer manifest `sha256` changes again, for the renamed paths and
  the `package.json` markers it now hashes: `differential/package.json` by name, and the `metamorphic/` and `benchmarks/` ones through their directories. `corpus/v2.txt` is preregistered and keeps its comment
  naming `differential/builds.mjs`. Third phase of #14, second PR.
- `labels/` is TypeScript too: its scripts are `.ts`, and `labels/package.json` marks them as ES
  modules. Type fixes are annotations only. `labels/protocol.json` is unchanged, so the labelling
  protocol keeps its identity: `node labels/protocol.ts` prints the same sha256, and the noise tables
  and qualification scores are byte-identical. The protocol still names the old `.mjs` files in three
  places: `prompt.source` (`labels/questions.mjs`), `probe` (`labels/run.mjs`) and
  `qualification.items` (`labels/qualify-items.mjs`). Changing them would make a new protocol, so the
  next deliberate `--update` should fix all three. Third phase of #14,
  third PR.
- `tools/` is TypeScript too: `tools/repro.ts` (the Docker image's entry point, now
  `ENTRYPOINT ["node", "tools/repro.ts"]`), `tools/repro-test.ts` and `tools/triage/tag-fixtures.ts`.
  `tools/package.json` marks them as ES modules, and the repro manifest hashes it. Type fixes are
  annotations only. Every script outside `bin/` now runs as TypeScript. `bin/graph-assay` stays an
  extensionless JavaScript entry point. Third phase of #14, last PR.
- The type check asks tsc itself for the chain of configs `tsconfig.json` extends: relative, absolute
  and package `extends`, JSONC, and past a recoverable syntax error. Errors in any of those configs
  count as config errors, not type errors. It looks up the chain only when tsc fails (#26).
- When the type check crashes on a module that does not parse, the crash line names that file and
  line, not a Node-internal frame. `check` sets the exit code instead of calling `process.exit()`, so
  piped output is not cut off (#26).
- `adapterSha256` for the codegraph adapter changes: a JSDoc annotation in
  `lib/subjects/codegraph.mjs` changes the hashed bytes, not the behaviour. Fixture replay output is
  identical apart from the hash.

### Security
- The oracle self-test case `oracle/test/ts-forward` names Next.js 15.5.29, not 15.5.28, which three
  Dependabot advisories cover. The case is only indexed, never installed or run; nothing else reads the version.

### Fixed
- The reproduction fills code-graph-rag's offline Go module cache for every module in a Go repository, not only the
  root `go.mod` (#149): a nested module (corpus v3's urfave/cli has `docs/go.mod`) kept its own path and `replace`
  targets, so `go mod download all` runs once per module. Every go.mod is copied (a `replace` target may sit
  anywhere); modules under vendor/, testdata/, node_modules/ or a directory starting with `.` or `_` are not
  downloaded, as go skips them. The root module's download must succeed; any other module's failure is
  recorded in the manifest (`goModuleDownloadFailures`) and the run goes on. With a root go.work (the oracle may
  then index any module) every module is downloaded and every failure stops the run.
- Strict and canonical tables refuse a codegraph fixture replay made without `--canary`, or with a canary that is not
  `PASS`, as the reproduction does (#114).
- Held-out tables name the rows the corpus errata mark (`corpus/errata.json`, the machine-readable `corpus/ERRATA.md`,
  matched by repository and pinned commit): every held-out row of corpus v1 is not a blind test, codegraph's httpx row is
  a development result, and cobra was known to the codegraph project before registration. The reproduction's published
  held-out tables carry the note, per subject, and the tables' JSON records the errata file's sha256. The note changes
  no score (#124).
- The tables' code-graph-rag determinism note says 0.7.180 was repeated on the dev repos only; the code-graph-rag fixture
  README says its 0.7.180 column needs the Go checker; TECHNICAL gives the current reason peer canaries stay opt-in (#134).
- A non-root run of the Docker reproduction recorded `versions.codegraph: null` in its manifest: git refused the
  root-owned `/opt/codegraph` checkout ("dubious ownership"). The image now trusts that checkout for every uid, and
  `tools/repro-test.ts` checks it (#133).
- The canary annotates Kotlin and Swift sources. The reproduction's codegraph replay failed on `pr-3132` and `pr-3206`,
  which hold nothing else. A test now checks that every committed fixture can be annotated.
- **SPEC v7.0** (major: it moves published numbers). Recall and the function-pair track count an edge to the
  implementation or any later stub of a Python `@overload`ed function (a set with no implementation, such as a Protocol's, has its stubs), as SPEC §4 says and precision already did (precision had accepted a later stub too; the first v7 draft did not). The implementation is now
  the one of the stub's own block: precision accepted another class's method of the name below the stub. Each later `def` of
  an overloaded function is no longer a missed call (`skip-def-name`). On the dev split (codegraph v1.6.7, code-graph-rag
  0.7.180): recall strict 92.2% to 94.9% and 84.6% to 87.1%; pair recall 93.7% to 95.8% and 85.3% to 87.2%; call-site
  precision unchanged at one decimal. Only requests and click move: 68 `def` lines leave the denominator, no found site is lost, and
  two requests edges to `_encode_params` (`@overload` above `@staticmethod`) and one wrong click edge (`Option.get_default`) change verdict.
  Python property reads are set aside on both tracks (`skip-property-read`): precision counted code-graph-rag's as matches and the pair
  track as disagreements. Dev: 27 edges in requests and 130 in click, code-graph-rag only; its pair precision goes 84.9% to 86.1%
  by this rule alone, its call-site precision is unchanged at one decimal. (Corrected 2026-12-23, #350: over the whole of v7.0
  code-graph-rag's average pair precision on dev went down, which this entry did not say: 84.8% to 81.5% over requests, click, mux and
  express, when one recorded run is scored with the commit before v7.0 and with v7.0. Express went from 82.2% to 64.1%, click from
  65.6% to 68.4%, requests from 93.2% to 95.5%; ky, which is in no average (§9), from 95.6% to 93.5%. The published v7.0 tables
  come from other runs: after the change, results-2026-12 has 81.9% in its rerun and 81.7% in its baseline.)
  `ok-other-column` judges a Python constructor's other candidates against the class, as the first comparison does (#42; dev
  unchanged). PyCG resolves a name to its exact path only, so `m.f` is no longer credited to `m.C.f` (#5; both tools' hits unchanged).
  SCIP columns recorded in UTF-8 or UTF-32 (scip-go, scip-java) are converted to UTF-16 before a line is read, so a call after
  non-ASCII text is no longer dropped as `no-scip-ref` (#3). The code-graph-rag adapter declares its columns as UTF-8, which
  0.7.180 still writes, and a subject's columns are converted too, so they pick between calls on a non-ASCII line (#73).
  `skip-composite-literal` reads a literal's type as a Go type (`oracle/go-types.ts`), so a type spread over several lines, inside a
  struct, interface or parenthesised element, or after `chan<-` is in the literal, and a local type after a multi-line
  group member is a type (#59; dev outputs identical). Checked against Go's own parser: no disagreement on 99,941 type references.
  `oracle/run.sh` indexes a Python repo against the source checkout's `.venv`, which its clone never holds, and keys the SCIP cache
  on it (#4). The reproduction's checkouts have no `.venv`, so its numbers do not move; with one, requests is unchanged and one
  codegraph edge in click becomes `external` (was unaligned).
  Recall and the pair track count calls to nested functions, function values bound to locals and object literal methods
  (`nested-callable`): forward already scored their edges, but recall and the pairs dropped every `local N` and `name0:`
  callee, so the two rates were over different calls. Only a function bound to the name counts, read from the TS/JS syntax tree: a local
  that binds another value (`const max = Math.max`), any parameter, a `let f: () => T;` with no initializer and a Go local bound to a func literal called on the spot (`h := func() T {...}()`) are no units. A Go name in a tuple assignment takes the expression at its own position, or the only one (`n, get := func() (int, F) {...}()`).
  Dev (rerun indexes): call-site precision unchanged; Python unchanged. Recall strict, codegraph / code-graph-rag: express
  100.0% to 100.0% (+27 units, all found) and 97.6% to 97.8%; ky 74.2% to 74.4% (+24, all found) and 51.0% to 51.4%; mux 96.0%
  to 92.7% and 72.1% to 69.6% (+46 Go closures bound with `:=`, which neither tool makes a node for: `target-not-a-node`). Pair
  recall: ky 84.0% to 84.4%, mux 98.7% to 97.5%. Python's `@` is a decorator only at the start of a line
  (`matmul-not-decorator`), so `w @ proj(x)` is a headline call (dev unchanged). `local-module-alias` needs the local's own declaration, read
  from the syntax tree, to be or wrap the import (`local-module-alias-binding`): a nested function whose body calls `require()` scored as a tolerant match
  (dev unchanged); a quoted or private name, a function bound with `.bind(...)` and `module.require(...)` are read too, and a
  quoted name is paired without its quotes. The overload set and property reads see `@overload` and `@property` above a decorator spanning lines
  (a triple-quoted argument included) or a comment or blank line, and ignore brackets and `@` in strings, comments and docstrings (dev unchanged). TS/JS source lines are
  read without a byte order mark, as scip-typescript reads them, so a line-1 name is not read one character off (scip-python and
  scip-go count the mark, so Python and Go lines keep it). `oracle/run.sh` keys the SCIP cache on the sources of an editable package the `.venv` names (a sibling, an untracked
  directory such as `.venv/src`, or the files a tracked one lacks in the commit, such as a generated `_version.py`), and
  scip-python resolves an editable install of the project itself to the indexed copy, not the source checkout.
- Reproduction (#58): `tools/repro.ts` sets up every npm repo before it indexes any, so a failed `npm ci`
  no longer stops a run after earlier repos were indexed. An empty, truncated or otherwise invalid frozen
  lock is refused before anything runs. `--publish` is read in place, so `--split --publish heldout` is
  refused instead of passing as a held-out publish run. `--help` groups the repos by split. A held-out
  run's `tables.md`, manifest and log say the oracle-noise rates come from the dev-labelled sample.
- `tag-fixtures` (#95): a fixture is tagged only when every source is one the oracle reads, all in one of TS/JS,
  Python or Go. A source in any other language (C#, Swift, a `.vue`, ...) or a second oracle language leaves it
  untagged, instead of tagged from a `.js`, `.ts` or `.py` file it also ships. Manifests, docs, scripts, schemas,
  web assets, `node_modules`, `__pycache__` and dot entries don't count.
- `tag-fixtures`: naming fixtures no longer restamps `known-shapes.json`'s `generated` date (back to 2026-11-21,
  the full run at f72c9d2e).
- `pr-3262` also checks the test's three one-line calls, which must stay linked.
- `tag-fixtures` no longer sends a fixture with no TS/JS, Python or Go source (C#, Swift) to the TypeScript
  indexer, which failed it; such a fixture is listed untagged, like a Java one.
- Fixture and PR watch (#101): the fixture watch report names each change left without a draft because its
  issue lookup failed, since a later run will not draft it, and ends with the note on drafts only when it has
  one. A failed replay no longer wipes the strikes on the same head. The PR watch takes the day once, in its
  `select` job, so a run that crosses midnight UTC no longer selects by one day and reports by the next.
- Fixture and PR watch (#91): a fixture whose `issue` is an upstream PR number is looked up as a PR. Its row
  says `PR, open`, `PR, merged` or `PR, closed unmerged` instead of `closed` (which an abandoned PR also
  reads as), and the fixture watch gives it no "Confirmed fixed" draft, which is meant for an issue thread.
  A number whose lookup failed (`state unknown`) gets no draft either, since it may be a PR. The PR watch
  still names such a fixture in its review comment, which is posted on the watched PR.
- PR watch (#89): a strike counts at most once a day, so three runs in one outage day no longer set a PR
  aside; one date check (a real calendar day) for every stored and given date, `run --date` included; the
  set-aside list drops PRs whose 7 days have passed and gives the day each listed one is tried again; a
  `changed` result whose edges move is reported again (a PR whose stored result is `changed` is reported
  once more after this change; no PR state has been stored yet); a test title, a duplicate import, and a
  test for a date `Date.parse` accepts but no calendar has.
- codebase-memory-mcp adapter (#97, #100): a file is the Module named by its path. A TypeScript `namespace`,
  which cbm 0.12.1 also stores as a Module, is now a `namespace` definition in its file (`NS::inner`), not a
  second file node; a file whose only Module is a namespace gets #49's prefix rule (`Q::run`, `Z::zz`). A code
  file's Module whose qname prefixes none of its definitions (`models#py` beside a `models/` directory) takes
  the directory and stem candidates (`User::save`, not `save`); so does a TypeScript file cbm names from its
  directory (`src/models/index.ts`: `Other::go`, not `go`). A second Module named by the same path is folded
  into the first, and a non-code file none of whose Modules is named by its path still takes one as its file. Snapshots of click, mux, express, requests and
  ky, and every fixture verdict replayed with cbm, are unchanged. No published number moves (cbm has had no
  oracle run).
- codebase-memory-mcp adapter (#49): definitions in a file with only a File node (Go and Java files, and a
  file beside a same-stem file that took the Module) get their containers: `A::Inner::run`, not `run`;
  `Config::read_config` beside a top-level `read_config`; Go methods take the type their `parent_class`
  names (`Router::Match`, `Router::Use`), also across files, while a function cbm folded with a method
  keeps its bare name. Replaying the codegraph fixtures with cbm: `java-fq-static-receiver` and `kmp-22`
  go from CHANGED to FIXED; `issue-3448` (FIXED), `issue-3447` and `g1-go-new-receiver` (CHANGED) now read
  BROKEN, because cbm folds `Router.Path` and `Route.Path` into one node and the bare names had hidden
  the call that lands on it. `cbm1-js-ts-same-stem` now names its wrong edge. No published number moves
  (cbm has had no oracle run).
- `bin/graph-assay` refuses a Node without unflagged type stripping, or 25+, with a message, instead of
  every TypeScript script failing with `ERR_UNKNOWN_FILE_EXTENSION` (#28). The range, also `engines`, is
  now `>=22.18.0 <23 || >=23.6.0 <25`: 23.0 to 23.5 had type stripping behind a flag. Every step and
  forwarded command, shell scripts included, runs with the CLI's node first on PATH. CI runs `check` on
  Node 22.18.0, 22.23.2 and 24.22.1.
- The type check takes only strictness options (and `--pretty false`) as extra tsc flags, matched
  case-insensitively as tsc does; anything else (`--help`, `--init`, `--watch`, `--listFilesOnly`,
  `--noCheck`, `--noEmit false`, a response file, ...) is refused, where it read as `0 errors`, hung or
  wrote files. A malformed root lockfile entry is named `(root project)` (#26).
- Replay and fixture follow-ups from the #31 review (#36): a fixture whose `expect.json` is unreadable or
  invalid prints `-` for its issue (was `unfiled`) and has no `issue` in `--json`; the issue column sizes itself; replay and `bench/triage.ts`
  share `issueLabel` (`lib/expect.ts`); `java-typed-var-wildcard` also lists the wrong `new` target
  (`instantiates -> com.x.a::Util`), so a graph with both targets and the fixed call no longer scores
  FIXED. Replayed on codegraph f72c9d2e and 147fe290, code-graph-rag 0.7.1, codebase-memory-mcp and
  code-review-graph: its verdicts are unchanged. `fixtures/replay.mts` and `lib/expect.ts` are scorer files,
  so `manifest.scorers.sha256` changes (fixture expectations themselves are not hashed there).
- Replay's caller guard (#34): one rule decides whether a fixture's caller is in the graph. It honours
  `fromFile` and matches the caller's name as an edge source would (`chainMatch`), with one stricter
  rule: a path segment (a file, a route pattern) keeps its parentheses and drops only when it is the
  node's own file. A file caller counts only when its file produced a definition or an edge, so a
  root-level file with nothing parsed no longer reads as FIXED and a nested file caller (`lib/hooks.js`)
  can. `chainMatch` takes the guard's `file` option; edge matching is unchanged. Replayed on codegraph f72c9d2e and 147fe290, code-graph-rag 0.7.1,
  codebase-memory-mcp and code-review-graph: one verdict moves, code-review-graph's issue-2966 FIXED ->
  CHANGED (its caller is named `Model.init`; the old tail match found `Cast::init` in another file).
  `lib/fixture.ts` is a scorer file, so `manifest.scorers.sha256` changes.
- README's fixture counts (#63): 45 codegraph repros, 44 naming the upstream issue or PR they reproduce
  (42 distinct). `lib/readme-counts-test.ts` keeps them matched to `fixtures/`.
- The differs (`differential/builds.ts`, `shadow.ts`, `modes.ts`) keep a repo's `node_modules/` when they
  copy it to index (#15), through one `copyRepo` in `lib/fixture-install.ts`. codegraph resolves imports
  against installed packages (since upstream df20853 an installed but undeclared package is the package's),
  so a diff of a local dir with an install missed any change that depends on one. Links are copied as
  written, so an install's relative links lead into the copy, which is all the container sandbox mounts.
  Corpus repos from `--fetch` (and the edgediff workflow) are not installed, so nothing changes there.
  A failed copy is a `FAILED` row in all three (and a failed snapshot read in `builds.ts`), never an
  aborted run; `builds.ts` cleans up with `sandbox.remove`, and `modes.ts` removes a failed mode's copy.
  A repo named through a link is copied from the dir it names.
- Provenance gaps (#41): `scorers()` now hashes the tables and T3 (`bench/tables.ts`,
  `bench/robustness.ts`, `bench/package.json`), `differential/builds.ts`, the labels scorers with
  `labels/package.json`, and the oracle's shell steps (`oracle/*.sh`); the repro manifest hashes
  `differential/builds.ts`. A test walks every scoring entry point's literal imports (and each file's
  nearest `package.json`), so a new scorer file reached that way cannot go unhashed; a file loaded by
  path or by a computed import must still be listed by hand. Data inputs (corpus,
  labels, fixtures) stay with the repro manifest, which hashes them by directory. The edgediff
  workflow's path filter covers every file the build differ loads, pinned the same way. The
  Docker-context check reads `.dockerignore` as Docker does for the pattern forms the file uses, and
  refuses any other form (it left out 166 of the 479 files a real build sends and kept 10 Docker drops;
  it now matches all 479) and requires `docker/package*.json` and a fixture under
  `fixtures/oracle-candidates/`. The ENTRYPOINT check requires the final stage to end with
  `WORKDIR /opt/graph-assay`, `COPY . .` and the ENTRYPOINT, and rejects a `..` script path. The cpSync
  scan reads `fixtures/replay.mts`.
- The docker sandbox mounts the indexed copy read-only, `.git` included (#51). Only the sandbox HOME
  and the tool's own output dir (codegraph `.codegraph`, code-graph-rag `.graph-assay`, code-review-graph's
  `.code-review-graph` marker) are writable,
  so an exploited tool can no longer plant a git setting such as `core.fsmonitor`, or a link, in the
  copy where the host later runs `git` and the oracle. A link or file the repository itself tracks at
  an output dir is removed before the run, never followed into a read-write mount, and a committed
  code-graph-rag export is never taken for the tool's. `docker run --pull never` never fetches a
  missing image by name. An output tree the host cannot read (too deep, or made unreadable) is a
  failed index instead of a crash, and a missing index no longer reads as "leads outside".
- The codebase-memory-mcp adapter dropped every definition in a file cbm writes without a `Module`
  node: Go and Java files, and a file whose extensionless path another file's Module took
  (`client.ts` next to `client.js`). The File node of such a code file (a known extension) is now
  the file; its definitions keep cbm's bare names. cbm's DEFINES edges that cross files (a File node
  "defining" another file's functions) are dropped. On corpus v1's dev split, gorilla/mux goes from
  0 to 17 Go files and from no function pairs to 624 subject pairs (469 of the oracle's 620 matched);
  click gains 6 files and 23 nodes, requests 1 file. Every node and edge the adapter produced before
  is unchanged, and the other repos' pair counts are the same.
- Fixture replay no longer scores a fixed route-caller fixture `CHANGED` (#29). The check that a
  fixture's caller is in the graph compared the last part of `from` with node names only, and a
  codegraph route node is named `GET /api/...`; only its qualified name is the fixture's `from`. A
  caller now also counts when a node that is not a file has exactly `from` as its qualified name (its
  name when it has none), in `fromFile` when the fixture names one. The older name check is
  unchanged; its gaps are tracked in #34. On a codegraph build with the #2975 fix
  (colbymchenry/codegraph#3140), `issue-2975` now scores `FIXED`; no other fixture verdict changes on
  that build or on f72c9d2e.

## [0.1.0] - 2026-11-12

First public release of graph-assay, previously developed privately as codegraph-qa.

### Added
- Compiler oracle (forward and missing-edge modes) for TypeScript/JavaScript, Python, Go and the
  JVM, with self-tests and a rule-mutation pass.
- Subject adapters for codegraph and code-graph-rag behind the snapshot v1 contract.
- Fixture corpora of confirmed bugs (`fixtures/oracle-candidates`, `fixtures/cgr-candidates`) and
  their replay, with anonymous canary repeats.
- Metamorphic checks (decoy, line shift, repeat), execution-mode and build-vs-build differentials,
  and the agent-facing answer diff.
- SPEC v1.0 scoring: call-site and function-pair tracks, the PyCG micro-benchmark, robustness (T3),
  oracle-noise labelling protocol, tables and triage.
- Pinned Docker reproduction of the dev tables.
- `graph-assay setup`: the SCIP tools and a pinned build of each subject in one command (`--dry-run` to preview). The npm tools install from the reproduction's lockfile; code-graph-rag needs the hash-locked install unless `--unlocked` is passed.
- `baseline diff --fail-on-incomplete`; hermetic adapter, CLI, relation and labelling-leak tests; shellcheck in `check`.
- `SECURITY.md` (threat model for indexing untrusted code), `AGENTS.md` and `llms.txt`.

### Security
- codegraph indexes with an allowlisted environment and, where `unshare -rn` works, without network,
  as code-graph-rag already did.
- Labellers refuse to run outside a declared sandbox (`GRAPH_ASSAY_LABEL_SANDBOX=1` or
  `--unsafe-host`), get a minimal environment, and `check` scans committed labelling files for home
  paths and credentials.
- CI actions are pinned to commit SHAs, with checkout credentials not persisted.

### Fixed
- Every CLI works from a checkout path with spaces or symlinks (it used to exit 0 doing nothing).
- A fixture whose caller is missing from the graph reads CHANGED, not FIXED.
- code-graph-rag's adapter wrote its export to the wrong place when given a relative directory.
- `oracle/run-all.sh` exits 2 on a missing targets file and runs a last line without a newline.
- `replay` and `tag-fixtures` reject unknown fixture names; `tag-fixtures` no longer overwrites good
  tags with failed ones; `check` refuses to run outside a git checkout instead of skipping checks.
- Unknown `ORACLE_LANG` values, missing option values and malformed `config.json` are reported,
  not silently ignored. Spawn failures name their cause.
- The metamorphic line shift keeps a byte-order mark first; the oracle escapes names it puts in
  regular expressions (a `$`-prefixed member such as `$http` can now match its noise rule).
- Bootstrap intervals ignore draws without a rate; `modes` reports dangling edges and failed
  snapshots per mode instead of crashing.

### Changed
- Renamed from codegraph-qa: the command is `graph-assay` (`cgqa` remains as a deprecated alias),
  schema ids are `graph-assay/*@1`, and caches and config live under `graph-assay`.
- The build-diff workflow builds from `colbymchenry/codegraph` by default, with the repository as
  an input.

[Unreleased]: https://github.com/inth3shadows/graph-assay/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/inth3shadows/graph-assay/releases/tag/v0.1.0
