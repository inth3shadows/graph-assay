# Corpus errata

`corpus/v1.txt`, `corpus/v2.txt`, `corpus/v3.txt` and `corpus/v4.txt` are preregistered and stay unchanged; corrections to what they say go here.

## 2026-12-01: the held-out repositories were not all unseen

`v1.txt` says it was preregistered on 2026-11-05 "before any held-out repo was indexed or read". That is not true for
httpx and cobra. No score changes; what the `heldout` label means does, and for codegraph from v1.6.4 on it matters more
(see httpx below).

- **httpx** (`b5addb64f0161ff6bfe94c124ef76f6a1fba5254`): on 2026-10-27 the maintainer of graph-assay indexed it with
  codegraph, at this commit, and compared its call edges with go-to-definition from jedi, a Python analysis library.
  colbymchenry/codegraph#2957, filed 2026-10-28, came from that, and its fix shipped in codegraph 1.6.4. An earlier
  codegraph change by the same maintainer (colbymchenry/codegraph#1926) was also checked on httpx. Treat codegraph's
  httpx rows as development results. codegraph 147fe290 (the 2026-11-17 run) predates that fix; v1.6.4 and later,
  including the v1.6.7 the reproduction now pins, contain it, so their httpx rows come from a build tuned on httpx
  at this commit.
- **cobra**: codegraph's own agent evaluation lists it, in a file last changed in July 2026, so it was known to that
  project. The maintainer also ran another tool's agent evaluation on cobra in July 2026, where agents read its code.
  No case was found of codegraph or graph-assay being tuned on it before 2026-11-05.
- **got**: no earlier use found. It is TypeScript, which is diagnostic and left out of every average (SPEC §9).

No earlier use of any of the three with code-graph-rag was found. The search covered the maintainer's issues and pull
requests in both tools' repositories, planning notes, and codegraph's evaluation list; use that left no record there
would not show up.

Later held-out runs were not blind for the scorer either: results from earlier ones prompted `scip-name-mismatch`
(SPEC v2.0) and `skip-composite-literal` (SPEC v3.0), each re-validated on the dev split (SPEC §9).

Read `heldout` in v1 as "not used as a dev repository", not as a blind test. A blind run needs new repositories
(inth3shadows/graph-assay#108).

## 2026-12-04: corpus v3's koa is not blind for codegraph; v4 replaces it

`v3.txt` screened its held-out candidates by searching the measured tools' code and issues, not their commit
history. codegraph's own commits used koa to validate its JavaScript resolver between September and November 2026
(colbymchenry/codegraph#2189, #2433, #3162, #3380, #3386; one reports "koa 415 -> 503: 15 retargeted, all right,
96 added"). That is the use flask and gin were rejected for. Nothing had been run on v3's held-out rows when this
was found, so nothing was seen.

`v4.txt` is v3 with koa replaced by restify (JavaScript, web-framework, the same role), which no measured tool names
in code, issues, pull requests or commit messages. Every other row keeps v3's pin. The held-out run uses v4; v3 stays
as registered, `tools/repro.ts` refuses to publish it, and `corpus/errata.json` marks koa's codegraph rows if v3 is
ever tabled. From v4 on, candidates are also screened by commit messages and history.

## 2026-12-06: the first v4 held-out attempt stopped before indexing

The first `--corpus v4 --split heldout --publish` run (image built from `f0befb3`) fetched the nine held-out
repositories and stopped at urfave-cli's Go module download: its `go.mod` requires go >= 1.26 and the image's Go was
1.25.4 with `GOTOOLCHAIN=local`. No tool indexed anything, no oracle ran and nothing was scored; the only fact seen
about a held-out repository was that Go version requirement. The image's Go moved to 1.27.2 (mux, the dev Go
repository, gives identical oracle output under both), and the held-out run was started again from a new image.
The answer track's question sample was preregistered before either attempt (#182).

## 2026-12-22: corpus v4's held-out repositories were read before the published run

`v4.txt` was registered on 2026-12-05 at 02:21, before anything ran on its held-out rows. The published held-out run
started on 2026-12-06 at 22:56. Earlier that day the maintainer of graph-assay used it to look for codegraph bugs. From
04:12 to 15:15 all nine held-out repositories were indexed with a development build of codegraph (`2571b3d1`) and with the
compiler indexers, at the pinned commits. The differences were read until at least 18:50, when the last of seven bug
reports about them was filed. All times in this entry are UTC.

These statements are therefore wrong, or true only in part:

- The release notes of results-2026-12-v4 and results-2026-12-v4-new-tools: held-out repositories are "kept out of
  graph-assay's development and indexed only for published results". The first adds that this "holds fully for corpus v4".
- `v4.txt`: "`heldout` repos are indexed only for published tables".
- `answers/PREREGISTRATION.md`: frozen "before any corpus v4 held-out repository was cloned, indexed or read", and "the
  held-out repositories have no oracle output until that run". The comment at the top of `answers/sample.ts` and the
  CHANGELOG entry on the answer track's preregistration say the same.
- The entry of 2026-12-06 above: "the only fact seen about a held-out repository was that Go version requirement". That
  holds for the attempt it describes, not for the maintainer.

**The call-site, function-pair and answer scores are not affected.**
- The four measured builds were released before the first reading: codegraph v1.6.7 on 2026-11-30, code-graph-rag 0.7.180
  on 2026-12-01, codebase-memory-mcp 0.12.1 on 2026-10-16 and code-review-graph 2.4.0 on 2026-11-11.
- One scoring rule was merged between the first reading and the run: SPEC v8.2, which removes a tool's own config files
  before indexing. It removed no file from any of the nine repositories (`masked` in the run's manifest).
- Later rules were settled on the dev split. Only SPEC v9.0 moved held-out scores, code-graph-rag's, as
  results-2026-12-v4-spec9 shows. The maintainer had read the repositories by then, so a table under SPEC v8.3 or later is
  not blind for the scorer.
- The answer track's seed and number of questions per stratum were committed on 2026-12-05 at 13:18, for the dev spike,
  before the first reading.

**One published table is affected: the fixture replay (T1).** Nine of its 119 fixtures were made from those seven reports and
merged on the day of the run (`issue-3670`, `issue-3670-subclass`, `issue-3671`, `issue-3681`, `issue-3682`, `issue-3685`,
`issue-3686`, `issue-3688`, `issue-3688-same-file`). SPEC §9 then allowed fixtures from dev repositories only. They are
codegraph bugs, so they count against codegraph most. The table is a chosen set of bugs and enters no average.

| Tool | Published replay, 119 fixtures | The nine | Without the nine, 110 fixtures |
|---|---|---|---|
| codegraph | FIXED 77, BROKEN 38, CHANGED 4 | BROKEN 9 | FIXED 77, BROKEN 29, CHANGED 4 |
| code-graph-rag | FIXED 62, BROKEN 24, CHANGED 23, GUESSED 10 | FIXED 8, BROKEN 1 | FIXED 54, BROKEN 23, CHANGED 23, GUESSED 10 |
| codebase-memory-mcp | FIXED 41, BROKEN 36, CHANGED 32, GUESSED 10 | FIXED 3, BROKEN 6 | FIXED 38, BROKEN 30, CHANGED 32, GUESSED 10 |
| code-review-graph | FIXED 49, BROKEN 35, CHANGED 30, GUESSED 5 | FIXED 4, BROKEN 4, CHANGED 1 | FIXED 45, BROKEN 31, CHANGED 29, GUESSED 5 |

**Later builds are not blind on these rows.** The maintainer of graph-assay filed these reports that name them:

| Tool | Rows | Issues and pull requests |
|---|---|---|
| codegraph | urllib3, falcon, typer, resty, urfave-cli, echo, find-my-way | colbymchenry/codegraph#3670, #3671, #3681, #3682, #3685, #3686, #3688, #3699, #3700, #3723, #3724, pull requests #3804 and #3805, and a comment on #3643 |
| code-graph-rag | urllib3, falcon, typer, resty, urfave-cli, echo | vitali87/code-graph-rag#3920, #3921, #3930, #3931, and a comment on #3115 |
| codebase-memory-mcp | urllib3, falcon, typer | DeusData/codebase-memory-mcp#3288 |
| code-review-graph | urllib3, falcon, typer, resty, urfave-cli, echo | tirth8205/code-review-graph#1259 to #1262, #1292, #1294, #1296, #1297, #1302, #1303 |

No report names superagent or restify. `corpus/errata.json` marks all nine rows, so every held-out table made from now on
names them. A blind run of a newer build needs a new corpus (#108).

## 2026-12-22: a published held-out repository may be used for development

The headers of `v1.txt`, `v3.txt` and `v4.txt` say that `heldout` repositories are indexed only for published tables.
From SPEC v9.3 (§9) that holds until the results of every tool on the repository are published. After that it may be used
for a rule, a fixture or a sample, and each use gets an entry here and in `corpus/errata.json`. The corpus files stay as
registered.

## 2027-01-01: six published held-out repositories were used to settle counting rules

SPEC v16.0's rules (#414) were worked out on the recorded runs of corpus v4, both splits: dev, and the held-out rows urllib3, falcon, typer,
resty, urfave-cli and echo. The results of all four tools on them were published on 2026-12-21, so SPEC v9.3 (§9) allows it. The rules were
then run on dev again. One of them, `go-type-arguments`, changes nothing there: mux is the only Go repository of the split and has no call
with type arguments. So that rule rests on small programs and on resty, urfave-cli and echo, and it is the one that raises codegraph's
average pair precision, by 0.6 points. The maintainer accepted that on 2027-01-01, as for SPEC v10.0. `corpus/errata.json` marks the six rows for
every tool: a table made from them is not blind for the scorer.

## 2027-01-02: three published held-out repositories were used to settle a rule for Python

SPEC v18.0's rule `py-value-use` (#433) was worked out and checked on the recorded runs of corpus v4, both splits: on dev, and on the held-out rows
urllib3, falcon and typer, its Python repositories. Their results were published on 2026-12-21 (SPEC §9, v9.3). On dev the rule
moves 36 links of code-graph-rag (click 32, requests 4). On these rows it moves 217, and one more no longer counts as a repeat. It changes no other tool's. The maintainer accepted the rule and its limits on
2027-01-02. `corpus/errata.json` marks the three rows for every tool: a table made from them is not blind for the scorer.
