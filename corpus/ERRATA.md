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

`v4.txt` was registered on 2026-12-04, before anything ran on its held-out rows. The published held-out run started on
2026-12-06 at 22:56 UTC. In between, the maintainer of graph-assay looked for codegraph bugs with it, and on 2026-12-05
and 2026-12-06 indexed all nine held-out repositories with a development build of codegraph (`2571b3d1`), compared them
with the compiler index and read the differences. Seven of the bug reports below were filed before the run. So these two
statements are wrong:

- the release notes of results-2026-12-v4 and results-2026-12-v4-new-tools: held-out repositories are "indexed only for
  published results". The first adds that this "holds fully for corpus v4".
- `answers/PREREGISTRATION.md`: "Frozen 2026-12-06, before any corpus v4 held-out repository was cloned, indexed or read".
  It was frozen before the published run, and after the bug hunt.

**No score changes.**
- The measured builds are older than the first report (2026-12-06, 04:36 UTC): codegraph v1.6.7 is of 2026-11-30,
  code-graph-rag 0.7.180 of 2026-12-01, codebase-memory-mcp 0.12.1 of 2026-10-16 and code-review-graph 2.4.0 of 2026-11-11.
- One scoring rule was merged between the first report and the run: SPEC v8.2, which removes a tool's own config files
  before indexing. It removed no file from any of the nine repositories (the run's manifest, `masked`).
- The answer track draws its questions from the oracle's output by a fixed seed, and no question was picked by hand.

**What it does change.** Later builds are not blind on the rows whose bugs were reported to their maintainers:

| Tool | Rows | Reports from these rows |
|---|---|---|
| codegraph | urllib3, falcon, typer, resty, urfave-cli, echo, find-my-way | colbymchenry/codegraph#3670, #3671, #3681, #3682, #3685, #3686, #3688, #3699, #3700, #3723, #3724, and pull requests #3804 and #3805 |
| code-graph-rag | urllib3, falcon, typer, resty, urfave-cli, echo | vitali87/code-graph-rag#3920, #3921, #3930, #3931 |
| codebase-memory-mcp | urllib3, falcon, typer | DeusData/codebase-memory-mcp#3288 |
| code-review-graph | urllib3, falcon, typer, resty, urfave-cli, echo | tirth8205/code-review-graph#1259 to #1262, #1292, #1294, #1296, #1297, #1302, #1303 |

The list holds the reports that name one of these repositories. No report came from superagent or restify, but both were
indexed and read. `corpus/errata.json` marks the rows in the table, so every later table that shows them says so. A blind
run of a newer build needs a new corpus (#108).
