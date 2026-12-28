# Precision on unjudged edges: the method

Status: written before any label exists (#258). Nothing here is in [SPEC.md](../SPEC.md) yet, and no table uses it.
It becomes a declared secondary analysis in SPEC §9 in the change that reports its first result.

## 1. The question

Headline precision (SPEC §5, §9) counts only the call edges the oracle has an answer for. The bounds beside it show how
far the rest could move it, and for some tools that is several points. This analysis replaces those two extremes with
an estimate: what share of **all** the call edges a tool asserts, at a line it names, are right?

It mixes two kinds of evidence, and every report of it says so. On judged edges "right" means the oracle agrees. On
unjudged edges it means blind labellers agree.

It never replaces the headline, and it changes no headline number. For the v4 held-out run it is **post hoc**: the
analysis was proposed after that run's results were known to us. Before this text was written we had also looked at how
many unjudged edges that run has and how their call names show in the source. No edge of it had been labelled.

## 2. What is sampled

- **Population.** For one subject and one repository: the unaligned call edges (SPEC §5: `no-scip-ref`, `outside-scip`,
  `scip-local-undefined`, `scip-name-mismatch`). Guessed edges and edges out of scope by a rule are not in it (SPEC §7),
  which is narrower than #258 proposed ("non-guess skips"). An edge with no line (`no-site-line`) has no call site to ask
  about, so it is not in it either; its count is shown beside the estimate (§5).
- **Subjects:** those with a call-site score. codebase-memory-mcp records no site lines, so it has none.
- **Repositories:** the ones the subject's headline precision averages. A repository of a diagnostic language, a failed
  run, or one with no judged edge is left out here too, and named. A TypeScript repository is refused: the method has no rule
  yet for overload signatures and declaration files (SPEC §4). TypeScript is diagnostic on the v4 dev corpus, and v4 holds out
  no TypeScript repository.
- **Strata:** subject × repository, because the headline is the unweighted mean over repositories. The oracle's reason and
  the way the name shows at the site (§4) are recorded and not used as strata: 100 labels cannot fill
  that many.

## 3. The draw

`node labels/sample-unjudged.ts <run dir> <out dir>` with its defaults: **seed `258`, n = 100, min = 10.**

- A subject's 100 edges are shared over its repositories in proportion to unaligned ÷ (judged + unaligned), the weight a
  repository's unjudged edges have in the macro average. Each repository gets at least 10, and at most all it has. Shares
  are rounded up, so a subject's total can pass 100.
- Within a stratum the draw is a simple random sample: edges are ordered by a sha256 over the seed and the question, and the
  first ones are taken. The order does not depend on the subject, so subjects that need the same question tend to draw
  it together, and it is labelled once.
- `frame.json` records every stratum's size and sample size, the repositories left out and why, the seed, and a sha256 of
  everything the draw read: the tables, each `out.json` and `out-missing.json`, each snapshot or codegraph database, and per repository the source
  files that decided a name, a form or a target. The sampler refuses a run whose per-site results do not give the counts in
  its `tables.json`, and writes nothing in the run.
- The sampler reads the directory the tables read for each subject (`w-pub-<repo>` before `w-<repo>`), and quotes the one
  repository copy beside them. It refuses what could be another run than the one the tables show: a half-finished directory,
  subjects from different directories, a source file that is not the one in a subject's own clone, tables or results of
  another SPEC major (rescore the run and cut its tables again), tables cut without the noise gate, and held-out tables
  that are not canonical (#339).
- It also checks the digests a run records (SPEC §10, v9.2): each `out.json` and `out-missing.json` has to be the file the
  tables were cut from, and the graph the draw reads has to be the one both were scored on. A digest that is missing is
  refused like one that differs. codegraph's graph is read from its database by today's adapter, so a change to what the
  adapter exports also refuses an intact run, until it is rescored.

**A run from before SPEC v9.2 has no digests, so it is rescored first.** Its tools are not run again. Tried on the whole dev
run of 2026-12-06 (SPEC v8.2): only the verdicts SPEC v9.0 changed moved, and the draw gave the same questions.

A held-out run is rescored in the pinned image, built from the commit that scores (TECHNICAL.md), since SPEC §10 takes
canonical tables from nowhere else. Steps 2 to 4 are then run in this shell, with `/old` and `/new` as the two directories:

`docker run --rm -it --network none --user "$(id -u):$(id -g)" -v <old>:/old:ro -v <new>:/new --entrypoint bash graph-assay-repro`

A dev run can be rescored on the host.

1. Copy its `work/`, `scip/` and `noise.json` to a new directory, and its `manifest.json` as `run-manifest.json`: it records
   the tools, the indexers and the corpus, which stay the old run's. The old run stays as it is.
2. For every `work/w-<repo>` and `work/w-<repo>-<tool>` there (and `w-pub-<repo>`, which the tables read first), score the
   stored graph with the current oracle, twice: as below into `out.json`, and with `ORACLE_MODE=missing` into
   `out-missing.json`. Set `ORACLE_LANG` to `python` or `go` for those languages, `ORACLE_SNAPSHOT` to the directory's
   `snapshot.json` where it has one, `ORACLE_EXCLUDE` to the repository's excluded paths in the corpus file, joined by
   commas, and `ORACLE_SUBJECT_FAILED` to the old result's `subjectFailed` where it has one.

   `ORACLE_ALLSITES=1 node oracle/oracle.ts <dir>/repo <new>/scip/<repo>-<...>.scip <dir>/out.json`
3. Cut one table of every canonical subject. T1 files of another SPEC major are refused, so `--t1` is left out:

   `ORACLE_WORK=<new>/work node bench/tables.ts --canonical --corpus <corpus file> --split <split> --noise <new>/noise.json --t3 <old>/t3 --json <new>/tables.json`

   For a held-out run of a corpus that registers reserves, `<corpus file>` is the run's own `<old>/corpus-<v>.txt`: the
   tables read the `run.json` beside it, and check its rows against the registered file and the settled record.

   On the host, `--strict --subjects codegraph,code-graph-rag,codebase-memory-mcp,code-review-graph` takes the place of
   `--canonical`: the table then says it is a development run's, and the sampler draws from it for the dev split only.
4. Record what scored it (the scorer's files and their hash, the spec and the platform), with the commit and the image's id:

   `node lib/manifest.ts <new>/manifest.json "" rescored=yes commit=<sha> image=<id>`

   `<sha>` is the full 40-character commit and `<id>` the image's `docker image inspect --format '{{.Id}}' graph-assay-repro`. Both
   are read outside the container. A rescore on the host leaves `image=` out.
5. For the held-out draw, compare that table with the published ones of the same SPEC major: the rows, `averagedRepos`,
   `diagnostic`, `noiseGate` and the averages. A difference in a score or in the repositories stops the draw. Interval
   ends can differ where the published table shows fewer tools, since the resampling runs over the tools of one table.

Seed and sizes are fixed here. A sample is not redrawn or enlarged after a label exists. If the script has to change after
a draw on a run that counts, the old sample is kept and the reason is published.

## 4. The question to the labellers

One question per call site and called name. `labels/questions.ts` builds it. The existing question asks which definition "the
call to `NAME`" on the line executes. Many unjudged edges have no such call, so an item with a `form` is asked differently in
six places. Its question reads "if the statement on this line calls `NAME`, which definition does that call execute?", which does
not say that there is a call. An item without one is asked as before, word for word.

1. A fixed answer **V: "No such call: nothing in the statement on this line calls it"**. Without it the labellers could only say
   "cannot tell", which never counts, and edges to calls that do not exist would drop out of the rate.
2. One neutral sentence, by how the name shows at the site (the item's `form`). None says that there is a call, and the question
   speaks of "the name asked about", not "the called name":

| `form` | When | What the question says |
|---|---|---|
| `named` | the name is on the line | nothing more |
| `constructor` | the question is about a constructor by its own name, not written on the line: the line does not construct the class by name (`x: Base = make()`), or another class has that name; always unread (below) | not on the line; if the statement runs a constructor, that is by making an object of a class or by `super(...)` |
| `unnamed` | the linked definition has no name in the source; always unread (below) | "a function without a name" instead of a name; a candidate line is where one starts |
| `implicit` | an operator method (`__getitem__`) whose name is not on the line | not on the line; if the statement calls it, that is through other syntax: an operator, an attribute, `with` or `for`, calling an object, or a built-in that stands for it (`len(x)` calls `__len__`) |
| `off-line` | any other name that is not on the line | not on the line; if the statement calls it, that is on a later line or through another name for it |

3. What counts as a call: one that the statement makes, on this line, on a later line of it, or in the body of a callback
   passed in it. The lines of a block under the statement (`with`, `if`, `def`) are not part of it. A call made inside another function that the statement runs does not count (`x: Base = make()`
   does not call `Base`), and passing a function along is no call. In Go a conversion (`T(x)`) or a composite literal (`T{}`)
   is no call (SPEC §1).
4. What a class in the list stands for, outside Go: its constructor. Where the question's name is a class, the answer is that
   class, also if it inherits its constructor. Where the question's name is a constructor and the class has none of its own,
   the answer is the class it inherits one from.
5. Y (a local binding) does not cover a local that can only be one listed definition. A parameter that callers give several
   functions is Y, also where one of them is listed, so an edge from such a call to one of them is wrong.

An edge to a constructor is asked about by the line and the class alone, never by the name a subject recorded there, so the same
edge gets the same question from every subject. Where the line constructs the class by name and no other class has that name, the
question uses the class's name and is `named`; that holds for `Helper` in `super().__init__(Helper())` too. Every other edge to a
constructor is asked about by the constructor's name and marked `constructor` (below): it counts as unresolved. An edge to the class itself is another definition and may get
another question. For an edge to anything but a constructor, the question uses the name the subject read at the site (an alias),
where it recorded one.

- **Candidates:** every definition any subject links for that name at that site, and definitions with the same name, at most 21,
  shuffled and unattributed. The linked definitions of sampled
  edges come first. Should one question have more than 21 of those, it is asked in parts, each with its own candidates.
- **One callee, one candidate** (SPEC §4). Edges and candidates are both listed as: a constructor, its class (the question
  says so); a Python `@overload` stub, its set's implementation, or the last stub where the set has none (a `Protocol`).
- **Protocol:** SPEC §9's. Two labellers from different families, a third where they disagree, truth is an answer two of them
  give, `cannot tell` never counts. The question is new, so this needs a new pinned protocol with its own qualification:
  known-answer items that include calls that do not exist, and sites whose only candidate is wrong (most questions
  list one candidate).

**An edge is right** when the agreed answer is the definition it links, after the mapping above. Every other agreed answer
makes it wrong.

**Some answers cannot be read.** The sampler marks those edges (`unread`) before any label, and they count as unresolved
whatever the answer is, so they cannot move the rate either way:

- `shared-line`: an answer is a line, and a subject starts several definitions on the linked one's
  (`a = bind(x), b = bind(y)`). The edge is still read when the question's name is the linked definition's and no other's
  there.
- `constructor`: the question is about a constructor by its own name (`__init__`, `constructor`, `__new__`), because the line
  does not construct the linked constructor's class by name, another class has that name, or the line writes the constructor's
  name (`Base.__init__(self)`). Which constructor such a line runs has no answer one question can pin down: an inherited one,
  `cls()`, `raise B from C()`, `B(C())` across lines, `super().__init__(...)`. Every edge on that question is marked, an edge to
  the class included, whichever subject made it. The question is still written to the sample: labelling it is wasted, and its
  answers do not count in the labellers' agreement (§6).

  Rules 3 to 5 of the question say what such an edge would need to be right, but it is not read: an edge to a constructor that
  the line never runs (`f(Base, "x")`), which would be wrong, is unresolved like the others. Every report shows how many edges
  this marks per subject and repository (`frame.json`, `unread`), and the estimate's range with all of them wrong or right.
- `unnamed`: the question is about a function without a name. No known-answer case has this form, so nobody is qualified on it.
  Like a `constructor` question it is still written to the sample, and its answers do not count.
- `typescript`: the linked definition is in a TypeScript file of a repository in another language, such as a declaration file
  beside the JavaScript that runs.

**Who may label: the pass bar.** Each labeller first answers the known-answer cases (`labels/unjudged/`): 60 whose answer is a listed
definition and 60 where none is. `labels/score-unjudged.ts` holds each half to the bar on its own, never the two pooled, since a
labeller who tends to say yes would be hidden by the half where yes is right:

| In a half of 60 | At most |
|---|---|
| wrong | 3 |
| wrong in one form (`named`, `off-line`, `implicit`) | 2 |
| wrong in JavaScript, and in Go | 2 each |
| wrong on one of the seven hard rules | 1 |
| without a usable answer | 6 |

*Wrong* is what the estimate would read wrongly: a definition judged right that is not, or the reverse. *Without a usable answer* is
"cannot tell", no valid answer in 3 tries, or, where no listed definition is right, another "none of these" answer than the right
one: three labellers who split over those leave the edge without a result. An answer that a gateway says another model served is a
failed try, and so is one whose row does not say which model served it. For the labellers asked through the Claude and Codex CLIs (opus, sol, astra) the row holds the model that was asked for, so another
one that answered would not show. A case is struck only for a documented conflict between its answer and the rules, for every
labeller at once, and the list is published.

**The result** (2026-12-22, `labels/unjudged/results.json`, every answer in `labels/unjudged/answers/cases/`). All three passed, so no spare
was asked. No case was struck, and every question had a valid answer on its first try.

| Labeller | A listed definition is right | None is | Verdict |
|---|---|---|---|
| opus | 60 of 60 | 58 of 60 | PASS |
| sol | 60 of 60 | 59 of 60 | PASS |
| astra | 60 of 60 | 59 of 60 | PASS |

Every wrong answer picked a listed definition where none is right, which makes a tool look better than it is. One case was answered
wrongly by all three, with the same definition: `sorted(words, key=by_length)`, asked about `by_length`. `sorted` does call that function
while the line runs. But the question says that a call made inside another function that the statement runs does not count, and that
passing a function along without calling it is no call (`passed-along`). The answer rests on those rules and on a second reading, since a
run cannot confirm it (`exceptions.json`). So all three can break a rule of the question in the same
way, and then neither their agreement nor the tie-breaker shows it.

Two labellers of different families that pass, and a third that passes as the tie-breaker, are needed; otherwise nothing more is
asked. The first two are asked every question of the draw, also the few with no edge that is read: their answers decide nothing, but
a file that has to hold every question shows when one is missing. The third is asked where the first two differ, also where one of them has no answer, but not on a question with no edge that is
read. **The pilot** on the dev draw
then has to leave every tool its own estimate by §5's rule. Its language cells are reported and decide nothing, since each rests on one or
two repositories, and its labels enter no published estimate. `labels/unjudged/results.json` records all of it, failures included; the pilot is not in it yet (§8). A pilot
on a draw with another seed or size than §3's, or for a tool with no repository in it, does not pass.

## 5. The estimate

For one subject, over its R repositories. In repository r: J judged edges, M of them strict matches, N unaligned edges, n
sampled and resolved, k of those right.

- Repository estimate: (M + N·k/n) ÷ (J + N). With N = 0 it is M ÷ J.
- **Estimate:** the mean over the R repositories. Per language: the same over the language's repositories.
- **95% interval,** for sampling error only. For repository r let w = N ÷ (J + N), u = w·√(1 − n/N) (0 when N = 0), and
  a = 2u ÷ (the sum of u over the estimate's repositories), or 0 when that sum is 0. Then q = (k + a) ÷ (n + 2a). The interval is
  centre ± 1.96·√variance, where the centre is the mean of (M + k + (N − n)·q) ÷ (J + N) and the variance is the sum of
  w²·(1 − n/N)·q(1 − q) ÷ (n + 2a), divided by R². It is cut at what the edges without a label allow: the means of
  (M + k) ÷ (J + N) and of (M + k + N − n) ÷ (J + N).

A per-language estimate does all of this, the shares a included, over that language's repositories only.

This is SPEC §9's stratified Agresti-Coull interval with one change. Its 4 pseudo-observations are shared over the strata, by
how much each adds to the uncertainty, instead of added to each. Added to each, they pull every small stratum toward one
half, the pulls add up, and the interval misses the truth when nearly all unjudged edges are right. Shared equally, they are
spent on strata that hardly matter when one repository has most of the unjudged edges.

Coverage was simulated with the script's own sample sizes, 20,000 draws a case. In the first 292 cases the repositories'
true rates are mostly alike: 44 on the dev repositories and six made-up ones, 48 with one repository that dominates, and 200
with random sizes and rates within 0.1 of a common one. In the other 336, one repository's rate differs from the rest, by
up to 1.

| Pseudo-observations | Alike: lowest | Alike: under 90% | One differs: lowest | One differs: under 90% |
|---|---|---|---|---|
| 4 in each stratum (SPEC §9) | 0.0% | 90 of 292 | 0.0% | 157 of 336 |
| 4 shared equally | 76.5% | 6 of 292 | 86.2% | 3 of 336 |
| 4 shared by uncertainty (this method) | 92.0% | 0 of 292 | 82.5% | 7 of 336 |

**Known weakness:** the interval can be too narrow when a repository with a small sample has a very different rate from the
others, whose unjudged edges are nearly all right. The report therefore shows k and n for every repository, and says so where
one repository's rate differs from the others' by more than 0.5. The simulation is not in the repository yet; it comes with
the estimator's code, as its test.

**Edges without an agreed answer,** and those marked `unread`, are left out of n and counted. Each estimate is also shown with all of them wrong and with
all of them right. If they are more than 20% of the sampled edges behind an estimate, the subject's or one language's, only
that range is shown, with no estimate. A stratum with N > 0 and no resolved edge has no rate, so then too only the range is
shown.

**Edges without a line** are outside the estimate. Their count is shown, with the estimate's range if all were wrong or right.

## 6. What is reported

Beside the headline and its bounds, never in their place, marked "secondary" and, for v4, "post hoc":

1. The estimate with its interval, per subject and per language.
2. Counts of right, wrong and unresolved edges by oracle reason and by form. No rate for a group is claimed. Forms are not
   compared between subjects: one that records the name it read at the site has `named` where another has `off-line` for the
   same aliased call.
3. The sample size, the resolved edges and the right ones, for every repository.
4. Labeller agreement, and how often the third one decided, over the questions with at least one edge that is read.

No rank is made from it, and no interval for the difference between two subjects.

All of it is published whatever it shows, whether or not it is near the headline.

## 7. What it does not cover

- The interval holds neither the oracle's error on judged edges nor the labellers' on unjudged ones.
- It covers these repositories, not others: no repository resampling.
- An edge on the first line of a statement whose call is on a later line counts as right. The oracle leaves such edges unjudged
  rather than wrong, and so this estimate says nothing about how exact a subject's lines are.
- A listed variable that only binds an import (`var Router = require('router')`) can be answered as that line or as something
  outside the repository. The question has no rule for it yet; the qualification shows whether labellers split on it.
- A question is about a line. `Derived(Base())` linked to `Base.__init__` is right for the `Base()` there, whichever of the two calls
  the subject meant.
- A line that calls the same name twice gets one question. An edge to the call the labellers did not pick reads as wrong.

## 8. Order of work

1. This text and the sampler (#258). Nothing labelled.
2. The question's changes and their tests (done), tried on the dev run only: its questions were built and read, none was asked.
   `labels/protocol.ts` counts a pinned `.jsonl` file holding such a question as a problem and will not pin one, so no answer to it
   exists under the first protocol, which does not pin its wording.
3. A protocol of its own (`labels/protocol-unjudged.json`, done), then the qualification of each labeller (done, §4) and a pilot on the dev run.
   The pilot's results hold new figures for each tool, so they are added only when the notice period for them is over. The protocol pins the question over every branch of its wording, the known-answer cases with their answers,
   the pilot's questions with the repositories they are about, the bar, the scorer's code, how a reply is read and what counts as a try, the spares' settings
   (`labels/harness_label.py`), the models, and the order of the spares.
   Its sha256 is in every answer row and in the results, and it holds no answer, so asking does not change it.
   `node labels/protocol-unjudged.ts` fails where any of that has changed, but it cannot look at the pilot: its questions, their frame
   and its repositories are not in the repository. The gate compares all three, and once the results hold a pilot, this script compares
   the hashes they record for its questions and frame. The options and the time limit that
   `labels/labellers.ts` gives a labeller are in no hash, nor is what the scorer imports, nor the harness checkout behind the spares: a
   change to any of them while answers are still being collected has to be stated with the results. `labels/run.ts` asks these questions only through its gate:
   - only the two item files the protocol pins, only in bubblewrap, and only after a check that the sandbox hides the answer key, the
     draw, the run it is from and the answers, with each labeller's own programs in it;
   - the cases first, of opus, sol and astra, and of a spare (kimi-k3, then glm-5.3) only where one of them failed;
   - the pilot only of labellers with a PASS in `labels/unjudged/results.json`, and the third only after the first two, where they differ. Neither is asked again once
     its verdict is recorded;
   - each question up to 3 times, counted in the answer directory: keep to one directory for the cases and one for the pilot, since a
     fresh one starts the count again. One run at a time asks a labeller there (`<labeller>.lock`). A reply that cannot be read, an empty one, one another model served, or 15 minutes without one is a
     try. A labeller that could not be asked (its CLI, login, quota or network failed) used up none, and
     neither did a question that was out when the run was stopped: both go to `failed-<labeller>.log` beside the answers
     (a run ended by `kill -9` logs nothing, and leaves its lock to be deleted by hand). The spares' gateway
     gives up on a call after 10 minutes, which is a failed network. A question that can never be asked leaves its labeller without a verdict.

   A row quotes a labeller without this machine's directories: its copy of the repository is written `<copy>`, the directory of the
   copies `<copies>` and a home directory `<home>`, after the reply was read. A path inside the repository stays as it is. Where
   it goes through a directory called `home`, `Users` or `root` below another, `labels/data-scan-test.ts` can take it for a home path, and the
   row has to be ruled on by hand; no path of the pilot does. `labels/export.ts` copies the questions, the frame and every row as they are: the scorer cannot see that a failed try before a valid
   answer is gone, nor an earlier valid answer, so the limit of 3 tries holds only where every row is kept.
4. After the v4 tables are published: the draw on the v4 held-out run, then the labels.
5. The estimate, in SPEC §9, the tables and the write-up.

Prior work: estimating a metric from a random sample of the unjudged results is inferred average precision (Yilmaz and
Aslam, CIKM 2006), applied here to a rate.
