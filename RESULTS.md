# Published results

Every results release, newest first. Each is a GitHub release with notes and a tarball holding the inputs and outputs it
was scored from. A later release can replace some of an earlier one's tables; the Status column says which numbers are
current. Corrections to a corpus file are in [corpus/ERRATA.md](corpus/ERRATA.md), and departures from a
preregistration under "Deviations" in [answers/PREREGISTRATION.md](answers/PREREGISTRATION.md). The fixture replay table in the three corpus v4 releases with
tables includes nine fixtures made from held-out repositories (corpus/ERRATA.md, 2026-12-22).

| Release | Published | SPEC | What it holds | Status |
|---|---|---|---|---|
| [results-2026-12-v4-answers](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-answers) | 2026-12-22 | v9.1 | The answer track on corpus v4's held-out repositories: what each of the four tools' own commands returns for "who calls F?" and "what does F call?" | Current. Development results (SPEC §3, §10), and they stay so: corpus v4 gets no canonical answer run ([answers/PREREGISTRATION.md](answers/PREREGISTRATION.md), 2026-12-22, #334). |
| [results-2026-12-v4-spec9](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-spec9) | 2026-12-22 | v9.0 | The held-out call-site and function-pair tables of the two releases below, rescored: a function used as a value now counts as a wrong call | Current for the held-out tables of all four tools. |
| [results-2026-12-v4-new-tools](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4-new-tools) | 2026-12-21 | v8.7 | First results of codebase-memory-mcp 0.12.1 and code-review-graph 2.4.0 on corpus v4 | Its held-out tables are replaced by results-2026-12-v4-spec9 (their numbers did not change). |
| [results-2026-12-v4](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12-v4) | 2026-12-21 | v8.7 | codegraph v1.6.7 and code-graph-rag 0.7.180 on corpus v4 | Its held-out tables are replaced by results-2026-12-v4-spec9. |
| [results-2026-12](https://github.com/inth3shadows/graph-assay/releases/tag/results-2026-12) | 2026-12-03 | v7.0 | codegraph v1.6.7 and code-graph-rag 0.7.180 on the earlier corpus, two averaged held-out repositories | Superseded by the corpus v4 releases; kept as published. |

## Citing

[CITATION.cff](CITATION.cff) gives the citation for graph-assay. Name the release and its SPEC version with any number you
quote: a number moves between SPEC major versions (SPEC §12).
