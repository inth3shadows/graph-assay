# code-graph-rag fixtures

Minimal repros of code-graph-rag's top `graph-assay triage` shapes and function-pair disagreements on a
SPEC v1.0 run over the dev corpus, and of bugs found later (`cgr5` to `cgr7`, not replayed on the versions below). They stay out of `fixtures/oracle-candidates/`, which is
codegraph's regression set and the input of the canonical replay.

    node fixtures/replay.mts --subject code-graph-rag --root fixtures/cgr-candidates default

The 0.7.180 column ran with code-graph-rag's Go type checker on, as the reproduction image runs it: on the host, set
`CGQA_CGR_GO` (a Go install) and `CGQA_CGR_GOMODCACHE` (a module cache) too, or `g1-go-new-receiver` replays as
CHANGED instead of FIXED (TECHNICAL.md, code-graph-rag adapter). The earlier columns ran with the checker off.

| fixture | triage shape | sites | 0.5.0 | main cbbef181 | 0.7.1 | 0.7.180, Go checker on | upstream |
|---|---|---|---|---|---|---|---|
| `cgr1-ts-type-member-node` | #1 `missing\|target-not-a-node\|ts\|term@decl` (ky) | 881 | GUESSED | GUESSED | GUESSED | GUESSED | vitali87/code-graph-rag#3603 |
| `cgr2-ts-factory-const-by-name` | #2 `missing\|wrong-edge\|ts\|term` (ky) | 697 | GUESSED | GUESSED | GUESSED | GUESSED | vitali87/code-graph-rag#3604 |
| `../oracle-candidates/g1-go-new-receiver` | #3 `missing\|no-ref\|go\|method>method` (mux) | 232 | CHANGED | CHANGED | CHANGED | FIXED | vitali87/code-graph-rag#2893 |
| `cgr3-py-nested-call-duplicated` | pair track: click `version_option -> echo` | - | BROKEN | BROKEN | BROKEN | BROKEN | vitali87/code-graph-rag#2688 |
| `cgr4-py-function-arg-as-call` | pair track: click `test_* -> cli` (184 pairs) | - | BROKEN | BROKEN | BROKEN | BROKEN | vitali87/code-graph-rag#2689 |
| `cgr5-py-star-import-class` | found in a bug search, 2026-12: after `from pkg.trace import *`, a method call links to the same-named class of a module nothing imports | - | - | - | - | - | vitali87/code-graph-rag#4292 |
| `cgr6-py-local-class-same-name` | found in a bug search, 2026-12: when functions each define a class of the same name, a method call in the second links to the first one's class | - | - | - | - | - | vitali87/code-graph-rag#4349 |
| `cgr7-java-inherited-overload` | the same search: a call that only an inherited overload fits links to the subclass's method | - | - | - | - | - | vitali87/code-graph-rag#4348 |

Most of ky's 697 #2 sites are the case where cgr's edge reaches the right body: `createInstance` returns an inner function that happens to be named `ky`. The fixture pins the case where the name match picks the wrong function.

#3 reuses the codegraph fixture. code-graph-rag 0.7.1 and 0.7.180 produce its `right` edge only with their Go type
checker on (CHANGED without it, FIXED with it); 0.5.0 and cbbef181 were not run with the checker. The 0.7.180 column was
replayed in the reproduction image with the checker on; the earlier columns ran without it, and 0.7.1 replayed with the
checker on (in its own image at `fd05dcd`) is FIXED too, so the move is the checker's, not the build's.
GUESSED means the wrong edge is present, but only as an edge that code-graph-rag labels `heuristic`. The
canonical ky edges are heuristic as well.
