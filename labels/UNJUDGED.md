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
  run, or one with no judged edge is left out here too, and named.
- **Strata:** subject × repository, because the headline is the unweighted mean over repositories. The oracle's reason and
  the way the name shows at the site (§4) are recorded for each edge and not used as strata: 100 labels cannot fill
  that many.

## 3. The draw

`node labels/sample-unjudged.ts <run dir> <out dir>` with its defaults: **seed `258`, n = 100, min = 10.**

- A subject's 100 edges are shared over its repositories in proportion to unaligned ÷ (judged + unaligned), the weight a
  repository's unjudged edges have in the macro average. Each repository gets at least 10, and at most all it has. Shares
  are rounded up, so a subject's total can pass 100.
- Within a stratum the draw is a simple random sample: edges are ordered by a sha256 over the seed and the question, and the
  first ones are taken. The order does not depend on the subject, so subjects that need the same question tend to draw
  it together, and it is labelled once.
- `frame.json` records every stratum's size and sample size, the seed and the sha256 of every input. The sampler refuses a run
  whose per-site results do not give the counts in its `tables.json`.

Seed and sizes are fixed here. A sample is not redrawn or enlarged after a label exists. If the script has to change after
a draw on a run that counts, the old sample is kept and the reason is published.

## 4. The question to the labellers

One question per call site and called name. The existing question (`labels/questions.ts`) asks which definition "the call to
`NAME`" on the line executes. Many unjudged edges have no such call, so it gets two changes, to be made and tested before
the first draw on a run that counts:

1. A fixed answer **V: "No such call: nothing in the statement on this line calls it"**. Without it the labellers could only say
   "cannot tell", which never counts, and edges to calls that do not exist would drop out of the rate.
2. One neutral sentence, by how the name shows at the site (the item's `form`):

| `form` | When | What the question says |
|---|---|---|
| `named` | the name is on the line | nothing more |
| `constructor` | the edge links a constructor, and the line names its class | asks about the class by name |
| `unnamed` | the target has no name in the source | "a function without a name" instead of a name |
| `implicit` | an operator method (`__getitem__`) whose name is not on the line | the call can be made by an operator or a statement such as `with` |
| `off-line` | any other name that is not on the line | the call can be on a later line of the same statement, or go through another name for it |

- **Candidates:** every definition any subject links for that name at that site, and definitions with the same name, at most 21,
  shuffled and unattributed. Y (a local binding) covers only a local that is not listed.
- **Protocol:** SPEC §9's. Two labellers from different families, a third where they disagree, truth is an answer two of them
  give, `cannot tell` never counts. The question is new, so this needs a new pinned protocol with its own qualification:
  known-answer items that include calls that do not exist, and sites whose only candidate is wrong (most questions
  list one candidate).

**An edge is right** when the agreed answer is the definition it links, after SPEC §4: a constructor and its class are
one callee, and so are an overload's stubs and implementation. Every other agreed answer makes it wrong.

## 5. The estimate

For one subject, over its R repositories. In repository r: J judged edges, M of them strict matches, N unaligned edges, n
sampled and resolved, k of those right.

- Repository estimate: (M + N·k/n) ÷ (J + N). With N = 0 it is M ÷ J.
- **Estimate:** the mean over the R repositories. Per language: the same over the language's repositories.
- **95% interval,** for sampling error only. Let H be the number of repositories with N > 0 and a = 2/H. In each,
  q = (k + a) ÷ (n + 2a). The interval is centre ± 1.96·√variance, where the centre is the mean of
  (M + k + (N − n)·q) ÷ (J + N) and the variance is the sum of (N ÷ (J + N))²·(1 − n/N)·q(1 − q) ÷ (n + 2a), divided by R².
  A stratum sampled whole adds no variance. The interval is cut at the subject's worst and best bounds.

This is SPEC §9's stratified Agresti-Coull interval with one change: its 4 pseudo-observations are shared over the strata
instead of added to each. Added to each, they pull every small stratum toward one half, the pulls add up, and the
interval misses the truth when nearly all unjudged edges are right. Simulated with the sample sizes the script draws on
the dev repositories, and on six made-up ones, over 11 patterns of true rates (20,000 draws each). The simulation is not in
the repository yet; it comes with the estimator's code, as its test.

| Interval | Lowest coverage | Cases under 90% |
|---|---|---|
| 4 in each stratum | 0.0% | 19 of 44 |
| 4 shared over the strata | 93.6% | 0 of 44 |

**Edges without an agreed answer** are left out of n and counted. The estimate is also shown with all of them wrong and with
all of them right. If they are more than 20% of a subject's sampled edges, only that range is shown, with no estimate. A
stratum with N > 0 and no resolved edge has no rate, so then too only the range is shown.

**Edges without a line** are outside the estimate. Their count is shown, with the estimate's range if all were wrong or right.

## 6. What is reported

Beside the headline and its bounds, never in their place, marked "secondary" and, for v4, "post hoc":

1. The estimate with its interval, per subject and per language.
2. The same with every `off-line` edge counted wrong, for a reader who holds that an edge must name the line its call is on.
   An aliased call counts as wrong there too, so it is a low reading.
3. Counts of right, wrong and unresolved edges by oracle reason and by form. No rate for a group is claimed.
4. Labeller agreement, and how often the third one decided.

No rank is made from it, and no interval for the difference between two subjects.

All of it is published whatever it shows, whether or not it is near the headline.

## 7. What it does not cover

- The interval holds neither the oracle's error on judged edges nor the labellers' on unjudged ones.
- It covers these repositories, not others: no repository resampling.
- A line that calls the same name twice gets one question. An edge to the call the labellers did not pick reads as wrong.

## 8. Order of work

1. This text and the sampler (#258). Nothing labelled.
2. The question's changes and their tests, tried on the dev run only.
3. A new labelling protocol and the qualification of each labeller.
4. After the v4 tables are published: the draw on the v4 held-out run, then the labels.
5. The estimate, in SPEC §9, the tables and the write-up.

Prior work: estimating a metric from a random sample of the unjudged results is inferred average precision (Yilmaz and
Aslam, CIKM 2006), applied here to a rate.
