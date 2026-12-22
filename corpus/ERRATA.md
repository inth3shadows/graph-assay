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

## 2026-12-22: a published held-out repository may be used for development

The headers of `v1.txt`, `v3.txt` and `v4.txt` say that `heldout` repositories are indexed only for published tables.
From SPEC v9.3 (§9) that holds until the results of every tool in the held-out run are published. After that, the run's
repositories may be used to settle a rule, a fixture or a sample. None has been used under this rule yet. Each one that
is gets an entry here and in `corpus/errata.json`. The corpus files stay as registered.
