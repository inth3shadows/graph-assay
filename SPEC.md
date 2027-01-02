# Code-graph accuracy: scoring semantics (SPEC v18.0)

This document defines the unit being compared, when a subject and the reference agree, how
failures count, and how scores are aggregated and versioned. Every scorer must follow it: the
SCIP oracle, fixture replay, PyCG, the metamorphic relations and the tables. Every adapter must
emit what it requires.

**Status: in force** from 2027-01-02. Results produced under it record `SPEC v18.0`. Results
produced under SPEC v17.0 (in force from 2027-01-01), v16.0 (in force from 2027-01-01), v15.0 (in force from 2027-01-01), v14.0 (in force from 2026-12-31), v13.0 (in force from 2026-12-30), v12.0 (in force from 2026-12-28), v11.3 (in force from 2026-12-28), v11.2 (in force from 2026-12-26), v11.1 (in force from 2026-12-26), v11.0 (in force from 2026-12-25), v10.3 (in force from 2026-12-25), v10.2 (in force from 2026-12-24), v10.1 (in force from 2026-12-24), v10.0 (in force from 2026-12-23), v9.6 (in force from 2026-12-23), v9.5 (in force from 2026-12-22), v9.4 (in force from 2026-12-22), v9.3 (in force from 2026-12-22), v9.2 (in force from 2026-12-22), v9.1 (in force from 2026-12-22), v9.0 (in force from 2026-12-21), v8.8 (in force from 2026-12-21), v8.7 (in force from 2026-12-13), v8.6 (in force from 2026-12-10), v8.5 (in force from 2026-12-09), v8.4 (in force from 2026-12-09), v8.3 (in force from 2026-12-09), v8.2 (in force from 2026-12-06), v8.1 (in force from 2026-12-05), v8.0 (in force from 2026-12-04), v7.0 (in force from 2026-12-01; the 2026-12 published results), v6.0 (in force from 2026-11-24), v5.0, v4.0, v3.0, v2.0 (all in force from 2026-11-16) and v1.0 (in force from
2026-11-11) keep their labels, and results from before v1.0 stay labelled SPEC v0 (§12). v2.0 added
`scip-name-mismatch` and v3.0 `skip-composite-literal` (§5), each prompted by a held-out result and
re-validated on the dev split (§9). v4.0 changes `skip-composite-literal`: signatures are read from
the source file itself, and a function-local type and any type in a literal's type expression count.
v5.0 changes the diagnostic-language rule (§9): the labelled sample's strata are weighted by their
share of the tabled run's sites, and a heavy stratum with too few labels makes a language diagnostic.
v6.0 narrows `DEF_SLACK` (§2) with rule `def-slack-own-node` (§5): the slack no longer applies when
another subject node of the callee's name, of a kind that can be a definition, holds `D`. A fixture prompted it (#78); on the dev
split it changed no verdict. v7.0 applies the Python overload equivalence (§4) in recall and on the function-pair track, as
precision already did; ties the implementation to its own stubs (`ok-overload-set`, §5), so another class's
method of the name no longer matches; and adds `skip-def-name` (§5), prompted by a dev result (click). It also sets Python property reads aside on both tracks
(`skip-property-read`, §5): the oracle's call sites hold no reads, so it does not say whether one is a call.
It reads a Go literal's type as a whole (`skip-composite-literal`, §5) and indexes Python against the source checkout's `.venv` when it has one.
Recall and the function-pair track count calls to a nested function, a function value bound to a local, and an object literal's
method (`nested-callable`, §5), as precision already did; Python's `@` is a decorator only at the start of a line
(`matmul-not-decorator`, §5); and `local-module-alias` needs the local's binding to be the import (`local-module-alias-binding`, §5).

v8.0 makes all four subjects canonical (§10): codebase-memory-mcp and code-review-graph join codegraph and
code-graph-rag, so one held-out run measures them all. A canonical table may show any of the four, cut from a
run of all four. The oracle-noise strata stay counted over codegraph and code-graph-rag, the subjects the
labelled sample was drawn from (§9), and a language where every subject failed is judged over every canonical
subject (§9), so tables cut from one run agree. A subject without site lines reads `n/a` on the call-site track,
which is neither not run nor failed (§3, §8). The Terms name each subject's guessed edges. It adds the
declaration-sibling equivalence (§4, `dts-sibling-impl`, §5): a call SCIP resolves into `X.d.ts` holds the
definition at the same path in the sibling `X.js`. A miss is `target-not-a-node` only when no node holds the
callee counting the §4 overload set, as `found` already counted it (§5). It is a major step because the canonical
set decides which subjects a canonical table's gate reads, the new rule changes verdicts, and the miss cause moves
waterfall counts: each can move a published number. On the 2026-12 evidence no score moves: no subject failed
there, none of the 188,741 per-site records of its eight runs has an oracle target in a project declaration file
(the only `.d.ts` targets are installed packages', which have no indexed sibling), and the miss-cause change
moves only waterfall reason counts (code-graph-rag: 117 click sites and 1 requests site go from
`target-not-a-node` to another cause; no precision, recall or function-pair number changes). Those results stay
labelled v7.0 and reproduce from their tag.

v8.1 is a minor step (§12): the tables also report each T2 track per language (§8, §9), a new reported table
over the repositories and by the rules the averages already use. It moves no existing number: every average,
interval and per-repository rate is unchanged, and v8.0 results are scored with v8.1 ones (§12).

v8.2 is a minor step (§12): every subject indexes a clone without any measured tool's private config files (§11), so a
repository cannot configure one tool's index and not another's. It moves no existing number: none of the corpus
repositories that may be read (v4's dev rows, v1/v2's regression rows and their published held-out rows) holds any of
those files at its pin, so on each of them the indexed tree is unchanged, and v8.0 and v8.1 results are scored with
v8.2 ones (§12).

v8.3 is a minor step, under §12's exception for a new optional expectation field (`decoy`): a decoy fixture (§9 T1)
whose caller guesses, by the decoy's edge kind, a node named like the target but not it reads `CHANGED` instead of
`FIXED`, so a build that renames or moves the guessed-onto node cannot hide the guess. It moves no existing number:
the first decoy fixture was added on 2026-12-08, after the 2026-12 published results and the corpus v4 held-out run
(2026-12-06), so no recorded T1 result holds a decoy, and v8.0 to v8.2 results are scored with v8.3 ones (§12). A
replay of every fixture set on 2026-12-09 (codegraph f72c9d2, code-graph-rag and codebase-memory-mcp at their default
builds), before and after the change, changed no verdict.

v8.4 is a minor step (§12): the tables also report, for each pair of subjects, the paired difference of each T2
headline metric (§9 Aggregation), a new reported column. It moves no existing number: the differences draw their
resamples from streams of their own, so every average, interval and per-repository rate is unchanged, and v8.0 to
v8.3 results are scored with v8.4 ones (§12).

v8.5 is a minor step (§12): the coverage waterfall (§7) also reports the unaligned forward units by §5 reason
(`no-scip-ref`, `outside-scip`, `scip-local-undefined`, `scip-name-mismatch`), a new reported table, so a reason that
starts firing on a repository is visible. The stored results already record each reason; the split sums to the
unaligned count, moves no existing number, and v8.0 to v8.4 results are scored with v8.5 ones (§12).

v8.6 is a minor step (§12): beside headline precision, the tables also report the share of each subject's in-scope
asserted call edges the oracle judged and the bounds of its strict precision if every unjudgeable edge disagreed or
agreed with the oracle (§7), and, for each pair of subjects, how far the call-site precision difference rests on those
edges (§9). These are new reported columns computed from the stored counts with no resampling: every existing average,
interval, paired difference and per-repository rate is unchanged, and v8.0 to v8.5 results are scored with v8.6 ones (§12).

v8.7 is a minor step (§12): it defines the **answer track** (§3), which scores what a subject's CLI answers to "who
calls F" and "what does F call" for a preregistered sample of functions. It is a new reported table with its own
averages. No existing track reads it, so it moves no existing number, and v8.0 to v8.6 results are scored with v8.7
ones (§12). Its rules were fixed on the corpus v4 dev split, before any held-out answer was scored.

v8.8 is a minor step (§12): every table names the spec versions the oracle results it read were recorded under (§10),
and §10 says what §12 already did, that a canonical table's results share the table's spec major, not its exact
version. It changes no rule and no number, and v8.0 to v8.7 results are scored with v8.8 ones (§12).

v9.0 adds the forward verdict `wrong-value-use` (§1, §5, #316): an edge that holds the oracle's callee at a name
the code only uses as a value there (passed, listed, stored, assigned or returned, not called) is a non-match,
where it was `ok`. The function-pair track already counted such a pair as a disagreement; recall, the
function-pair and answer tracks, and the oracle-noise strata (§9) are unchanged. It is a major step because
call-site precision moves. Scored again from the dev split's recorded inputs (corpus v4, run of e31a6ec), 661
of code-graph-rag's edges go from `ok` to `wrong-value-use` (click 491, ky 106, express 42, requests 21, mux 1),
every one of 270 read by hand (all of them outside click, a seeded 100 in click) a function or class used as a
value; no other subject's verdict changes, and each repository's strata counts are identical. v8 results keep
their labels and are not compared with v9 ones (§12).

v9.1 (§7, #325): the oracle reads only files inside the repository. A document its index names outside it (an
absolute path, one that climbs out with `..`, or a link that leads out) is left out before any rule reads the index,
and counted. `go test` lists the files it generates in its build cache that way. It changes no verdict and no score: in
the corpus v4 runs (dev and held-out) no scored site lies in such a file. It moves the diagnostic count of caller
ranges (§3) on the Go repositories whose index names them, by the functions those files define, which
results-2026-12-v4-spec9 already shows. That count is a diagnostic, not a score, so this is a minor step by the
maintainer's ruling of 2026-12-22, and v9.0 results are scored with v9.1 ones (§12).

v9.2 (§10, #339): an oracle result records the sha256 of the graph it scored, and the tables record the sha256 of the
two result files behind each row. Two runs can agree on every count and differ in their edges; the digests tell them
apart. Only recorded fields are new: no verdict, count, score or interval changes, so this is a minor step (§12).

v9.3 (§8, §9, §10, #108): rules for a corpus whose repositories are drawn with a public random value. A preregistration
fixes its choices before the draw, and it is blind only for the subjects as fixed there. A registered reserve takes the
place of a row whose oracle failed before any subject ran. The oracle may be run alone on a candidate, and a held-out
repository may be used as development evidence once its results are published. The failure policy is a major matter in §12,
but the reserve rule applies only to a corpus file that registers reserves, and none of v1 to v4 does. No verdict, score
or table changes, so this is a minor step (#108, approved by the maintainer on 2026-12-22), and earlier v9 results are
scored with v9.3 ones.

v9.4 (§9, #108): the tables also report each T2 headline rate on test code and on non-test code, and for each pair of
subjects the paired difference over the repositories where neither failed. The oracle records each function pair's part.
Only recorded fields and reported columns are new: no verdict, count, score or interval changes, so this is a minor step
(§12). A result recorded before v9.4 has no split on the function-pair track until it is scored again.

v9.5 (§3, #334): the reproduction now runs the answer track on corpus v4, so §3 "Identity" no longer gives its absence as the
reason answer results are development results. They still are: this version has no rule that makes one canonical. Only wording
changes, so this is a minor step (§12).

v9.6 (§10, #350): an oracle result also lists every function pair with both full symbols and the state it is counted in.
Before, it held short names, which several pairs can share, so two scorings of one run could not be compared pair by pair.
Only a recorded field is new: no verdict, count, score or interval changes, so this is a minor step (§12).

v10.0 (§2, §3, §5, #322): on the function-pair track, a call in a Python parameter's default value, or in a class's bases
or keywords, belongs to the scope around the `def` or `class` statement, which is where Python runs it
(`py-signature-scope`). Before, the caller was picked by line, so the call went to the function or class itself: a
subject that named the right scope got a wrong pair and a missed one. No dev repository has such a call, so by the
maintainer's ruling of 2026-12-23 the rule rests on small programs whose callers were recorded on Python 3.11 to 3.14,
those with newer syntax from 3.12 on (`py-pairs-signature`), and a scoring of the dev split moves nothing. It can move
published function-pair numbers of Python repositories, so it is a major step (§12). The call-site track is unchanged.
The answer track keeps the earlier rule until the next corpus (§3), because the code that drew corpus v4's sample is
frozen. Annotations are left as they were: whether and when they run depends on the Python version.

v10.1 (§11, #373): CodeGraphContext's private files, `.cgcignore` and `.codegraphcontext/`, join the files removed from every
clone, ahead of an adapter for that tool. It is no subject in this version. No existing number moves, so this is a minor step
(§12): none of the 20 repositories of corpus v1 to v4 holds either name at its pin, so each indexed tree is unchanged.

v10.2 (Terms, #373): CodeGraphContext is a subject. It is not a canonical one, so no canonical run or table changes and no existing
number moves: a minor step (§12). "Canonical subjects" now names its four.

v10.3 (§3, #224): on the answer track, a sample may also hold functions that nobody in the repository calls. §3 "Functions nobody
calls" says how a reply to "who calls F" is read for them, and gives three rates. No existing sample holds such functions and no answer score
moves, so this is a minor step (§12). §3 "Unit" now says that the sample decides the caller rule, not the corpus.

v11.0 (§3, §5, §9, #262): scip-python 0.6.8 gives a project class named like a builtin (requests' `ConnectionError`) the right symbol, but
its index holds no definition of it, so a correct edge to the class was scored wrong. An edge to that very class now matches
(`ok-undefined-class`); an edge to anything else keeps its verdict. Precision can only rise by it, on the function-pair track because a pair
of such a class is unaligned where it was wrong. On the dev corpus call-site precision rises on requests, by 0.3 to 0.7 points for the three
subjects with site lines, and nothing else moves. Recall, the oracle's and the matched function pairs and the oracle-noise strata (§9) do
not change. It is a major step because it moves published precision numbers (§12). A second case stays as it was: a name from
`from m import *` gets the symbol of a module, and a correct edge there stays `wrong-target` (#262).

v11.1 (§7, §9, #262): the tables show each repository's strict matches by §5 verdict, so the matches of a rule with a verdict of its own
(`ok-overload-set`, `ok-undefined-class`) can be counted; every other match is `ok`. §9 now
says that a repository on the discovery side of a drawn corpus may prompt a rule, and what the change must then say. No verdict and no
number moves, so this is a minor step (§12).

v11.2 (§8, #388): a scorer that fails on one subject's graph, but not on an empty graph with the same oracle index, is that subject's
failure; before, it was an oracle failure. The reproduction, which makes every published table, stopped at an oracle failure and published
nothing. So no published number rests on such a case, none moves, and this is a minor step (§12).

v11.3 (§8, §10, #392): how a registered reserve takes a row's place. The replacement is a step of its own between two held-out runs,
never part of a run, and it is recorded. A repository that can no longer be fetched counts as an oracle failure for it. A held-out run may
be repeated before the rows are settled, and names the runs before it. This applies only to a corpus file that registers reserves, and
none of v1 to v4 does. No verdict, score or table changes, so this is a minor step (§12), as v9.3 was.

v12.0 (§3, §5): which oracle symbols count as document-local. Only SCIP's `local N` is one, also when the oracle prefixes its file
(`<file>#local N`) or an indexer adds a suffix (``local 2`<constructor>`().``, `local 3(arg)`). Before, any symbol with the text `local ` in
it counted as one, so every symbol of a package whose name ends in "local" (npm's `passport-local`, a Go module `example.com/x/local`), or
whose version does (npm's `0.0.0-local`), lost its name and kind: its calls left recall and the function-pair track, `scip-name-mismatch`
(§5) could not fire on it, and its bucket keys ended in `>local`. The same went for a file or folder with `#local ` in its name; there,
forward also gave `scip-local-undefined` for `external` and `local-shadow` for `wrong-target`. No rule is added, removed or renamed. No
index kept from a recorded run holds such a symbol, so none of those runs has a number that is wrong by it. It is a major step because it
can move a number wherever such a symbol is indexed or called (§12).

v13.0 (§8, #264): a tool's store that graph-assay cannot read within fixed limits is a subject failure. Before, such a store was read
without limits by the process that also ran the adapter, and could end it or fill the disk; a scored run counted the first as the subject's
failure too. No recorded number moves: the 206 graph files kept from recorded runs are at most 13.3 MB, and read through the new process they
give the same snapshots. A run does not keep codebase-memory-mcp's own store, which is larger than the graph file made from it; made again for
the four repositories with that tool's largest graph files, it is at most 36.1 MB, against a limit of 1 GiB. It is a major step because it
changes the failure policy and adds time limits, which can move a number wherever a store reaches a limit (§12).

v14.0 (§1, §2, §4, §5, §7, #368): Rust, read from a rust-analyzer index. Only what the index answers for certain is scored; every other call is
counted by reason and is in no score (§5). §1, §2 and §4 say what a call, a caller and a declaration is in Rust, and nine rules (§5,
`rust-*`) apply to it alone. It has no labelled sample yet, so a Rust repository is diagnostic: shown, and in no average (§9). Nothing changes
for another language: the recorded dev run of 2026-12-06 (Python, Go, TypeScript and JavaScript), scored before and after, differs in the
version only. It is a major step because it adds rules (§5, §12).

v15.0 (§7, #263): where the oracle's indexer runs in a sandbox that hides folders, it reads a folder outside the checkout only when the user named
it. Before, it also read what a Python environment, a path file in one or a link in `node_modules` led to. No recorded number moves: of the 1,137
checkouts kept from recorded runs, 26 have a `node_modules`, none has a `.venv`, and no install leads outside its checkout. It is a major step because
the reference can lose types, and so move a number, wherever an install does (§12).

v16.0 (§1, §3, §4, §5, §6, §9, #414): five counting errors of the scorer. One call is one unit of call-site precision, however many links a
subject draws for it (`one-unit-per-call`): before, a constructor call linked to the class and to its `__init__` counted as two right
answers. A Go call with type arguments, `Conv[int](1)`, is a call for recall and for the function pairs, as it was for precision
(`go-type-arguments`). A link at a decorator is out of headline precision, as the decorator is out of recall (`skip-decorator`), and a link
at a Go conversion is out of both tracks (`skip-conversion`). In T3, a run whose graph has no links and gets none is shown apart, outside
the rate. A wrong link that a subject records without the call's text can still go unjudged; §5 states that limit. On corpus v4's held-out
repositories the averages move by less than one point; on dev, code-graph-rag's call-site precision falls from 92.5 to 90.2. The answer track keeps the earlier calls for corpus v4, whose questions were drawn from them
(§3). `go-type-arguments` has no case on the dev split, so by the maintainer's ruling of 2027-01-01 it rests on small programs and on
held-out repositories whose results are published (`corpus/ERRATA.md`). It is a major step because it adds rules and moves published
numbers (§12).

v17.0 (§8, #415, #420): a subject gets 0 on a repository only when graph-assay's sandbox shows that it was started and then failed. Before, a sandbox
that could not start, a missing file of the subject, a run that graph-assay refused, or Ctrl-C while the subject indexed counted as the subject's
failure. Now such a repository has no result. No published number comes from this: the published results of codegraph and code-graph-rag list no failed
repository. It is a major step because it changes the failure policy (§12).

v18.0 (§1, §5, #433): a right link to a Python class or function that is only passed along is `wrong-value-use` in more places (`py-value-use`). Before, a
link to `A` was that in `return isinstance(x, A)`, and `ok` in `if isinstance(x, A):`. The rule reads only links whose column is the name's, so a
subject without columns is not reached. On corpus v4's recorded runs 253 of code-graph-rag's links change, one more is no repeat any longer, and no other subject's change: its held-out
call-site precision falls from 95.8 to 94.7, and on dev from 90.2 to 89.8. It was checked on dev, on held-out repositories whose results are
published (`corpus/ERRATA.md`), and on recorded graphs of discovery repositories, which are not public (§9). It is a major step because it adds a rule
and moves published numbers (§12).

"Must" marks a requirement. A result conforms to this version only if every "must" holds for it. Operational
details (command-line flags, file names, exit codes, the build-vs-build gate, history) are in
TECHNICAL.md and are not part of this specification.

## Terms

- **Subject:** the code-graph tool being scored: codegraph, code-graph-rag, codebase-memory-mcp or
  code-review-graph, and CodeGraphContext (v10.2).
- **Canonical subjects:** the subjects a canonical run indexes (§10): codegraph, code-graph-rag, codebase-memory-mcp and
  code-review-graph in this version.
- **Oracle:** the reference a subject is compared with: a SCIP index (T2), hand-verified fixtures
  or PyCG expectations (T1).
- **Definition:** a function, method, class or other callable the project defines.
- **Call edge:** a subject edge of kind `calls` or `instantiates`. Other kinds (`imports`,
  `references`, `contains`, `decorates`, inheritance) are not call edges, except where §4 says so.
- **Guessed edge:** a call edge with any non-null `provenance` in the snapshot. A subject's own marking
  decides this, through its adapter:
  - codegraph: `heuristic`;
  - code-graph-rag: any resolution other than `exact` (`heuristic`, `overload`);
  - codebase-memory-mcp: its weak short-name strategies, a match on a name alone (`unique_name`,
    `suffix_match`, `field_type_hint`, `fuzzy`);
  - code-review-graph: the `AMBIGUOUS` tier (`ambiguous`), linked to each candidate. Its `INFERRED` tier is a
    resolver's choice from other evidence, a resolved claim, and is scored with `EXTRACTED`; the tables break
    call-site precision down by such tiers, as a report only;
  - CodeGraphContext: its `HEURISTIC_CALLS` table (`heuristic`). A call it links to a function's parameter (`fn()`, where `fn`
    is an argument) is a claimed edge, with the tier `parameter`.
    Where the function is written on one line, the call is on its target's own line, and `skip-framework-self-site` (§5) skips it.

  The answer track (§3) also has guessed pairs that no call edge holds: the subject's CLI joins a caller and a
  callee by name alone when it is asked.
- **Unit:** one thing that is counted (§3).
- **Strict / tolerant:** two variants of every T2 score (§5). Strict is the headline.
- **Unaligned:** a unit that has no oracle answer. It is never scored, and is always shown.

## 1. What is scored

- **In scope:** call relations between definitions in the project. These are a function or method
  call, a constructor call (`new X()`, Python `X()`), and a call through a member (`a.b.m()`).
  In Go the type arguments of a function may stand before the `(` (`Conv[int](1)`; §5, `go-type-arguments`).
  A Go composite literal (`T{...}`, `&T{...}`, `pkg.T{...}`, `G[int]{...}`) is not a call, and a Go
  conversion (`T(x)`, `(*T)(x)`, `T[int](x)`) is not either: both are in neither track (§5, `skip-composite-literal`, `skip-conversion`). A function or
  class used as a value (`invoke(handler)`, `[f, g]`, `{ fetch: f }`, `cb = f`) is not a call
  either: an edge there is a non-match on the call-site track (§5, `wrong-value-use`), as its pair is a
  disagreement on the function-pair track. §5 says which places each rule reads (`wrong-value-use`, and for Python `py-value-use`): elsewhere such an edge
  keeps `ok`. In Python `raise A` and `class C(metaclass=A)` call `A` without a `(`. An edge there keeps `ok`, and recall and the function pairs count no call.
- **In Rust** (v14.0) a call is a function's name followed by `(`, after its type arguments if it has any (`f(x)`, `x.m()`, `T::f(x)`,
  `f::<T>(x)`, `r#async()`), also when the `(` is on a later line.
  - The name of a type, a variant or a macro is none, as a Go conversion or literal is none: `Some(x)`, `Self(x)`, `Point { x }`, a pattern,
    `m!(…)`, `#[m]`. An edge there is in neither track (`rust-not-a-call`), but for a pair that the caller has by a call elsewhere. A call written in a macro's arguments is a call.
  - A function's name that no `(` follows hands the function over, whatever comes next (`map(f)?`): an edge there is `wrong-value-use` (§5).
  - `constructor` is a name like any other: §4's constructor equivalence is not for Rust.
  - What a parameter, a `const` or a `static` holds is called through a pointer: there is no call to find (`rust-fn-pointer`).
  - A call through a trait (`dyn Trait`, `impl Trait`, a generic bound) is a call of the trait's declaration of the method.
- **Reported separately, not in the headline:** decorator applications (`@d`) (§4) and guessed
  edges (§4). Edges to bodiless declarations (`@decl`, §4) count in the headline and are also
  reported in their own column.
- **Out of scope in this version** (reported, not scored): imports, type references, `contains`,
  inheritance, and calls into libraries or the standard library. An edge to a library can still be
  *wrong* (§5, `external`).
- **Project** means the files of the repository at the pinned commit, minus the vendored and
  generated paths listed in its corpus entry (§7).

## 2. Units and coordinates

- **Lines** are 1-based. A node's span `[start, end]` is inclusive at both ends.
- **Site `S`**: the file and line of the callee's name token at the call (`m` in `a.b.m(1)`, `X`
  in `new X()`). For a subject edge, the site is the edge's own `line`.
- **Column**: 0-based, compared in UTF-16 code units (scip-typescript and scip-python record those,
  scip-go and rust-analyzer UTF-8 bytes; each run records the encodings). Columns only tell apart
  several calls on one line (§6). The oracle's columns are converted to UTF-16 code units when its index records UTF-8 or
  UTF-32 ones, so the token is read where it is. A subject's columns are converted to UTF-16
  code units in the same way when it declares UTF-8 or code points. When the subject's or the oracle's encoding is unknown,
  columns are used only on a line of ASCII text, where every encoding agrees, and otherwise the oracle's document order decides.
- **Callee `D`**: the definition the call reaches, given by its file, the line of its name token and
  its oracle symbol.
- **Target match.** A subject's target node holds `D` when both of these are true:
  1. **Span:** the node's file is `D`'s file and the node's span contains `D`'s line. There is one
     exception. A node named like the callee may start up to `DEF_SLACK` = 2 lines *below* `D`'s
     line, because a subject may start `const x =\n (…) =>` at the arrow while the oracle starts at
     the declaration. The exception does not apply when another subject node of that name in the same
     file holds `D` (rule `def-slack-own-node`): one that starts at or below `D`'s line and above the
     node's start, or that spans `D`'s line from above (a definition started at its decorator or
     annotation); a node that encloses the target node never counts. `D` is then that other node, as
     with two one-line methods of one name on adjacent lines. Only a node of a kind that can be a
     definition counts (function, method, class, struct, interface, trait, protocol, enum, union,
     test, component, constructor), never a type alias (`type`, `type_alias`, which names no
     callable) or a value node: `const W = wrap(\n function W…)` keeps the slack for its inner
     function. The function-pair track (§3) maps nodes to definitions by the same rule; a caller node
     whose only same-named definitions nearby belong to other nodes is left unmapped. Known limit: a
     wrong edge to a function nested one or two lines inside a same-named function that is the
     callee is indistinguishable from the wrapper case and keeps the slack.
  2. **Name:** the node's name equals either the definition's name (the last descriptor of the
     oracle symbol, so an aliased import `import { a as b }` still matches `a`) or the name called
     at the site (which covers suffixed or decorated symbol names such as scip-typescript's
     `attendance0:`, `<get>x` or Java's `<init>`). §4's constructor rule also counts as a name
     match.

  A node that only *contains* `D` does not hold it. A class edge on `Req().prepare()` does not
  carry `prepare`.
- **Caller `C`**: the innermost oracle definition whose range contains `S`: a function, method,
  class, or a variable or property whose value is a function. Locals are never callers. A range
  starts at the definition's own line, because decorators above it run in the enclosing scope. In Python, a parameter's
  default value and a class's bases and keywords stand inside that range and still run in the enclosing scope, so for a
  site there `C` is the innermost definition around the `def` or `class` statement (`py-signature-scope`, §5; the function-pair
  track only). All code in a default belongs to it, the body of a lambda too: a lambda, a generator expression and the
  scope of a generic class's type parameters are no definitions, so their code belongs to the nearest one around them. A
  signature with no readable end keeps the function as the caller, and the run counts it (`unreadSignatures`); only code
  that Python 3.12 and later cannot parse has one. Known limit: other such code, broken or valid only on Python 3.11 and
  earlier, can be read wrongly and is not counted. Known limit:
  in TypeScript and JavaScript a class's `extends` expression and computed member names also run around the class, and are
  credited to it (#366). For module-level code, and for code inside an anonymous function with no named
  definition around it, `C` is the file itself, including a top-level variable whose initializer
  makes the call. Where the oracle writes no range for a definition, a brace language's range is
  the body found by brace matching from the definition's name. Each run records how many ranges came
  from each source.
- **Caller in Rust** (v14.0): the innermost function or method around the site, by line and column (`rust-caller-column`, §5). A `const` or
  `static` is no caller: a call in one belongs to the function around it, else to the file. Functions that one macro call makes share one
  range, so a call there has no known caller: it is scored on the call-site track, forms no pair and is counted (`callerUnknown`,
  `rust-shared-range`). A subject's node for a function that the index does not have, such as one that a `#[cfg]` switches off, is
  no caller either (`rust-inactive-caller`). Nor is one whose name is not in the text, on a line where two functions start (`rust-caller-column`).
- **Node identity across runs** (metamorphic relations, build and mode diffs): file, kind and line
  span, never a qualified or simple name. Subjects encode position in names (code-graph-rag 0.5.0
  calls a second `setup` in a file `setup@26`), so a diff keyed on names would report a renamed
  node as a moved edge.

## 3. Tracks

| Track | Unit | Needs from the subject |
|---|---|---|
| **Call-site** | `(S, D)` | the site line of every call edge |
| **Function-pair** | `(C, D)`, deduplicated by caller and callee identity | caller and callee only |

- Both tracks are part of this version. They are reported side by side and never combined.
- A subject without site lines is scored on the function-pair track only. On the call-site track
  its edges are `skipped: no-site-line`, and a table shows its call-site cells as `n/a` with that reason, on
  every repository, a failed one included (§8): not applicable is neither not run nor failed, and never 0.
  Whether a subject records site lines is its adapter's property (codebase-memory-mcp records none: it keeps
  one edge per caller and callee with the line of one of its sites).
- A subject pair comes from a non-guessed call edge whose endpoints map to oracle definitions. The
  source node maps to the caller definition it holds (§2), else to the one around its start, else
  the file. The target node maps to the definition it holds.
- Function-pair precision is the number of subject pairs that match an oracle pair, divided by that
  number plus the subject pairs the oracle answers for but does not have. The oracle answers for a
  pair when an oracle reference named like the callee lies inside `C` (anywhere in the file when
  `C` is the file); a definition's own signature counts as inside it here, so a subject that names the function for a
  call in its default is wrong, not unaligned. Where it does not (dynamic
  dispatch, an unresolved import, a local it never defines), the pair is unaligned, as a call-site
  edge with no oracle reference is (§5), and it is shown but never scored.
- Function-pair recall is the number of oracle pairs that some non-guessed subject edge maps to
  (source mapped to `C`, target holding `D`), divided by the number of oracle pairs.
- An edge recorded at its target's own declaration (`skip-framework-self-site`) forms no pair, as
  on the call-site track, and so do a Go composite literal (`skip-composite-literal`), a Go conversion (`skip-conversion`), a Python property read (`skip-property-read`) and, in Rust, an edge at or to what is no
  function (`rust-not-a-call`), as §5 says. Edges with an endpoint the oracle never indexed form no pair. Both are
  counted and shown.
- Pairs carried only by decorator sites go to the decorators column (§4), pairs carried only by
  skipped sites are skipped (§7), and oracle pairs that only guessed edges carry are counted as
  guess-only.
- The track has one variant. Noise rules and the line window `W` are call-site rules, so there is
  no tolerant function-pair score.
- T1 fixtures and PyCG are function-pair by construction: their expectations name a caller and a
  callee, with no site.

### Answer track

The two tracks above score a subject's stored graph. The answer track scores what its CLI returns from that graph. It
is reported in its own tables and never combined with them.

- **Questions.** There are two for each sampled function `F`: its direct callers and its direct callees. The sample, the
  command per subject and how an ambiguous name is settled are preregistered for each corpus
  (`answers/PREREGISTRATION.md`; `answers/PREREGISTRATION-v5.md` for the next one). Each CLI is asked with its defaults, except depth 1 where its default is transitive.
  A default row limit, or a default that leaves out test code, is part of the answer and is never corrected for.
- **Unit.** A question's oracle answer is the set of definitions on the other end of `F`'s oracle function pairs. For
  the sample drawn for corpus v4 those pairs are made without `py-signature-scope` (§2, v10.0), by the frozen code that drew it. A
  sample drawn by the next preregistration takes the rule, whichever corpus it is drawn from. The same goes for `go-type-arguments` and
  `skip-conversion` (§5, v16.0). Every result scored from v10.0 on names its rule (`callerRule`). The
  subject's answer is the set of definitions its rows map to, by the function-pair mapping. Several rows for one
  definition are one unit.
- **Verdicts.** A returned definition in the oracle answer is correct. Any other is wrong when the oracle answers for
  the pair, and unaligned when it does not, by the function-pair rule. For the sample drawn for corpus v4, whose pairs the frozen code
  makes, that is the rule without `ok-undefined-class` (§5, v11.0); a sample drawn by the next preregistration takes it. A pair only decorator sites carry is unaligned.
- **Set aside.** A returned definition is always scored when its pair is a subject pair of the function-pair track that
  the track does not skip. Otherwise the first of these that applies sets it aside: it earns no credit, is not wrong,
  is counted by reason, and its rows still use up the rows a limit leaves. Guesses are counted as definitions, the
  others as rows.
  - *Unmapped*: the row maps to no oracle definition. *Skipped* comes before it when the corpus entry excludes the
    returned file.
  - *Guessed* (§4): the snapshot holds the pair only as a guessed edge.
  - *Skipped*: the function-pair track skips the pair, for its edge or for the oracle sites that carry it.
  - *Not a call*: the CLI labels every row of the definition with another relation.
  - *Guessed by name* (also in the guessed count): the snapshot holds no call edge for the pair, and keeps an
    unresolved call from the caller that names the callee, so the CLI matched the two by name alone.
- **Failures.** A question with no response, with an error, or answered for a definition other than `F` has recall 0 and
  no precision. It stays in the recall averages and is counted by kind. When the CLI does not say which definition it
  answered for, or names one that maps to no oracle definition but has `F`'s name and a span that holds the line of `F`'s
  definition, the answer is scored and the question is counted as having an unknown target. One exception to §8: a subject that failed to index a sampled
  repository gets no score on this track in this version, and the tables must name the failure in its place.
- **Measures.** Per question, precision is correct ÷ (correct + wrong) and recall is correct ÷ the size of the oracle
  answer. A question where a measure has a zero denominator is left out of that measure's average.
  - **The headline is the mean over questions**, so that one much-called function cannot decide a score. Beside it the
    tables must show the pooled rate (counts summed over the questions), which a row limit on a much-called function
    lowers far more than it lowers the mean. Each mean is shown with its number of questions.
  - Cut-off recall is shown beside recall. Where the CLI says it left rows out and shows at least one, it divides by
    the smaller of the rows shown and the oracle answer's size. Known limit: rows are counted, so it corrects little
    for a CLI that spends a row on each call site.
  - The same precision and recall are shown for the pairs the snapshot asserts, over the same questions. The gap
    between the two recalls is what the CLI adds or loses. The two precision means can cover different questions, as
    their numbers of questions show, so their gap is not.
- **Functions nobody calls** (v10.3). A sample may have two groups: functions with an oracle caller (*called*) and functions with none
  (*nobody*), chosen as its preregistration says. "Nobody" means no caller the compiler oracle resolves inside the repository. It
  does not mean dead code.
  - The measures above cover the called group only. For the "nobody" group, "what does F call" is asked and not scored.
  - Each reply to "who calls F" has one outcome, the first that fits:
    1. *Failed*: a failure as above, an empty reply, or a reported total above 0 with no row that could be read. The last kind is also counted apart. The
       counts of *Failures* above do not change for the last two: there the question stays answered, with recall 0 for a called function.
    2. *Names a caller*: at least one row that is not set aside as guessed, guessed by name or not a call. An unmapped or skipped row
       counts: it still claims a caller.
    3. *Guess only*: rows, all set aside for those three reasons.
    4. *Declined*: no rows, and the reply says the lookup was not done. The preregistration lists the texts that say so.
    5. *Target not shown*: no rows, and the reply does not show which definition it is about.
    6. *Nobody*: no rows, about `F`.
  - A question is *answered* when its outcome is 2, 3 or 6. The **false "nobody" rate** is outcome 6 among the answered questions of the called group. The
    **right "nobody" rate** is outcome 6 among all questions of the "nobody" group. The **invented caller rate** is outcome 2 among that group's
    answered questions. A rate with nothing to divide by is blank, never 0.
  - The tables must show the rates per language and over all languages, a diagnostic language left out of the latter. Beside them stand each
    group's number of questions, its answered share and all six counts, in the "nobody" group also for shared and own names apart. No rate is ever a rank.
- **Reporting.** Scores are given over both directions, per direction, and per language and direction. A diagnostic
  language (§9), as the tables of the same corpus run decide it, is shown and left out of the averages over languages.
  The sample takes the same number of functions from each stratum of language and caller count, where a stratum has
  that many. An average therefore describes the sample, not a typical function. It carries no interval and is never a rank.
- **Identity.** An answer result must be tied by hash to the corpus file, the sample, the answers, and each repository's
  snapshot, SCIP index and sources. One that is not must be refused. This version has no rule that makes an
  answer result canonical, so every one is a development result (§10), also one the reproduction made. Held-out answers are asked only of the canonical held-out
  run's pinned builds and scored against its SCIP indexes.

## 4. Equivalences (applied before comparison)

| Case | Rule |
|---|---|
| Constructor | An edge to class `X` carries a constructor call `X()` / `new X()`. A node named `constructor`, `__init__` or `__new__` satisfies the §2 name condition for any definition its span holds, and a class node satisfies it for its own constructor. In precision, a Python edge to `__init__` is compared at the class name against the class's span (rule `ctor-init`), unless the site calls `__init__` by name (`super().__init__()`); whether a call is qualified is read from the site's text, never from the subject's reference. On the function-pair track a constructor stands for its class. Inherited constructors are not in this version for the oracle (§13); PyCG's matching is in §9. |
| Overloads | When the oracle defines a callee at several places (TypeScript overload signatures, Python `@overload` stubs), an edge to any of them, or to the implementation, matches (`ok-overload-set` for the Python stub case). In Python the implementation is the first `def` of the name after the stub, at the stub's indentation and in its block, with no `@overload` decorator; a stub with none (a `Protocol`) has no implementation. On the function-pair track it is the same definition as its stubs. Known limit: a function defined in several branches of a conditional (`if ...: def f` / `else: def f`) is no overload set; the oracle's callee is the definition scip-python picks (a reachable branch), and an edge to another branch's is not credited. |
| Declaration sibling | When the oracle resolves a call into a declaration file `X.d.ts` (`X.d.mts`, `X.d.cts`) and indexes, in the same directory, `X.js` (`X.mjs`, `X.cjs`) with a definition at the same descriptor path (`add()` for `add()`, `Calc#sum()` for `Calc#sum()`), the callee is that implementation, on every track (rule `dts-sibling-impl`): an edge to it, or to the declaration, holds it, and the unit is not tagged `@decl`. A JS file's `require('../')` resolves to the package's `index.d.ts`, while the code that runs is `index.js`. A constructor the declaration declares and the implementation does not (`new X()`) is the implementation's class. Without such a sibling definition nothing changes. |
| Declaration target | An edge that resolves to a bodiless declaration (a `.d.ts` file, a type-literal or interface member; in Rust a trait's method whose definition ends in `;`) is tagged `@decl`. It counts in the headline and is also reported in its own column. |
| Decorator | A decorator application `@d` matches an edge from `C` (the definition or file enclosing the decorator line) to `d`, or a `decorates` edge in either direction between `d` and the decorated definition. Decorator sites are scored only in their own **decorators** column, never in the headline: recall leaves them out (`decorator-column`), and precision skips an edge there (`skip-decorator`). On the function-pair track an edge that names another definition there is still a disagreement. |
| Multi-line call | Strict: the site line must match. Tolerant: in recall, a subject edge to `D` within `W` = 3 lines of `S` matches (`found-other-line`). In precision, another occurrence of the callee on the same line agrees (`ok-other-column`). |
| Receiver fallback | An edge to the receiver (`db.insert()` → `db`) is **not** a match. It is its own verdict (§5). |
| Guessed edges | Guessed edges never count toward a headline score in any tier. They are reported in their own **guessed** column: how many there are, the units found only by a guess (`found-heuristic-only`), and for T1 the expectations satisfied only by a guess. |

## 5. Verdicts per unit

Each unit receives exactly one verdict. An implementation that produces a verdict not in these
tables is in error, and must fail the run rather than leave the unit out.

**Precedence.** Where several verdicts could apply, the first in this order wins.
- Forward: `scip-name-mismatch`, `ok` (then `wrong-value-use`, which refines it), `receiver-fallback`, then `scip-local-undefined` or
  `external` (no oracle definition), `local-module-alias` or `local-shadow` (an oracle local),
  `wrong-target`. A disagreement other than `receiver-fallback`, `local-module-alias`,
  `scip-local-undefined` or `scip-name-mismatch` is
  then refined by the first that applies of `ok-other-column` (or `wrong-value-use` when every other occurrence of
  the callee on the line is a value use), `ok-overload-set`, the noise rules
  in table order, `cross-file-unimported`, and last `ok-undefined-class` (of an `external`).
- Missing: `found`, `found-heuristic-only`, `found-other-line`, `receiver-fallback`,
  `wrong-edge`, `file-not-indexed`, `target-file-not-indexed`, `target-not-a-node`,
  `unresolved-ref`, `no-ref`. A guessed edge on the site's own line therefore makes the unit
  `found-heuristic-only` even when a non-guessed edge lies within `W` lines.

**Forward direction (precision)**, one verdict per non-guessed subject call edge with a site line:

| Verdict | Meaning | Strict | Tolerant |
|---|---|---|---|
| `ok`, `ok-overload-set`, `ok-undefined-class` | the edge holds the oracle's callee (§2, §4) | match | match |
| `ok-other-column` | another occurrence of the callee on the line agrees | non-match | match |
| `local-module-alias` | the oracle stops at a local binding of a dynamic import or require | non-match | match |
| `wrong-target` | the oracle resolves to another project definition | non-match | non-match |
| `external` | the oracle resolves to a library: the subject fabricated a project edge | non-match | non-match |
| `local-shadow` | the oracle resolves to a local binding that shadows the name | non-match | non-match |
| `cross-file-unimported` | Python: an unqualified call linked to a file the caller never imports | non-match | non-match |
| `receiver-fallback` | the edge links the receiver, not the member | non-match | non-match |
| `wrong-value-use` | the edge holds the oracle's callee, but the name there is a value, not a call | non-match | non-match |
| `noise:<rule>` | a documented oracle artifact (rule table below) | non-match | excluded |
| `no-scip-ref`, `outside-scip`, `scip-local-undefined`, `scip-name-mismatch` | no oracle answer at the site | unaligned | unaligned |

Headline precision = match ÷ (match + non-match). Unaligned units, guessed edges and `skipped` edges are never
in either count, but are always shown.

Known limit: where a subject records no text for a call (code-graph-rag), the name is taken from the edge's target. A wrong edge whose
target's name is not on the line is then `no-scip-ref`, unaligned, where the same edge with its text would be `wrong-target`. Judging it by
its column instead would make right edges wrong, such as `B()` linked to the constructor that `B` inherits. The judged share (§7) shows how
many edges have no answer.

**Missing direction (recall)**, one verdict per oracle call site (§1), with the denominator fixed by
the oracle:

| Verdict | Meaning | Strict | Tolerant |
|---|---|---|---|
| `found` | a non-guessed edge at the site holds `D` | carried | carried |
| `found-other-line` | such an edge within `W` lines | miss | carried |
| `found-heuristic-only` | only a guessed edge holds `D` | miss (guessed column) | miss (guessed column) |
| `receiver-fallback` | a same-line edge links the receiver | miss | miss |
| `wrong-edge` | a same-line edge for that name goes elsewhere | miss | miss |
| `unresolved-ref` | the subject kept an unresolved reference for the name | miss | miss |
| `no-ref` | the subject extracted nothing for the call | miss | miss |
| `target-not-a-node` | the subject has no node that holds `D` as `found` reads it (§2, at any of `D`'s sites), counting the §4 overload set | miss | miss |
| `file-not-indexed`, `target-file-not-indexed` | the subject has no nodes for the caller's or the definition's file | miss | miss |

Recall = carried ÷ oracle call sites. A unit in a file the subject did not index is a miss: the
denominator never comes from what the subject happened to emit.

**Certain answers, Rust** (v14.0). A rust-analyzer index names a function by its path alone, so several functions can share a name, and a
reference to one that a macro wrote can carry the name of another. A reference to a function of the project therefore counts only when one
definition can be meant:
- in the definition's own file, where the index writes the range of the definition beside the reference: the one with that name and that range;
- from another file: the only one with that name, unless it lies in anything but modules and traits (a function, a constant's value, a macro's call).

Every other reference has no answer. It keeps its place, reads `scip-local-undefined`, is no unit of recall and no oracle pair, and is counted
by the first reason that applies (`noAnswer`):

| Reason | The reference |
|---|---|
| `no-definition` | names a function that the index does not define (`#[derive]` or a macro wrote it), or that an `extern` block only declares |
| `other-crate` | goes into a file that two programs include, by the name that the other one gives it, or out of such a file |
| `ambiguous` | has a name that none, or more than one, of its definitions can be known to answer for |
| `no-caller` | lies in no function, `const` or `static` of the index, and in no `use` |
| `cfg` | stands in a body, where a `#[cfg]`, or an attribute that is not built into Rust, may have switched it off |
| `macro` | stands in what a macro of the project gets, in its call or behind its attribute |
| `attribute` | stands in an attribute in front of the function around it (`#[case(f())]`) |

Known limits. A macro of another package counts as if it left its arguments alone. rust-analyzer indexes with `cfg(test)`, `cfg(miri)` and
`cfg(rust_analyzer)` on, so a function that has a double for tests is answered with the double. Of two definitions under opposite `#[cfg]`s
the index has the one that is on, and an edge to the other is `wrong-target`. Operators and `?` have no answer. Calls without
an answer are mostly in tests, so a Rust score says little about shared test helpers.

**Rules.** Each rule is named, has a self-test that fails when the rule is removed, and belongs to
the spec version. Adding, removing or changing a rule is a major change (§12).

| Rule | Mode | Effect |
|---|---|---|
| `callee-name` | both | §2 name condition |
| `def-slack-own-node` | both | §2 `DEF_SLACK`: no slack when another subject node of the callee's name and a definition kind holds `D` (starts at or below `D`'s line above the target, or spans it from above); also on the function-pair track |
| `one-edge-per-unit` | missing | §6 assignment |
| `one-unit-per-call` | both | §6: one call is one unit. Forward, an edge that repeats another one's unit is skipped and counted as `skip-repeated-link`. Missing, other edges to the callee at the same name of the same line are used up with the one that is assigned |
| `go-type-arguments` | both and function pairs, Go | §1: a function or method is called when its `(` follows its type arguments (`Conv[int](1)`, `arg[[]string](x)`), and is a value when they end in a value position (`Map(xs, Conv[int])`, `wrong-value-use`). `table[i](1)`, the index of a variable, is none. Known limits: type arguments over several lines, and `(Conv[int])(1)`, keep the verdict they had: such an edge is `ok`, and the call is no unit of recall |
| `nested-callable` | missing and function pairs | §1: a call to a function nested in another or bound to a local (scip-typescript and scip-go `local N`), or to an object literal's function property (`name0:`), is a unit and a pair target, as forward scores it. Every definition line of the symbol must define a callable of its name: a function, class or method declaration, or a variable, object literal property or class field (a quoted or private name too) initialised with a function, func literal or arrow (Go `:=`), or with one bound by `.bind(...)`; in Rust with a closure (`|x| …`, `move |x| …`, `&|x| …`), also one that starts up to six lines below the name. In TS/JS this is read from the file's syntax tree. A type annotation binds nothing, and a parameter is never a unit: a function-typed or defaulted parameter (`(fn: () => T, cb = () => 1) =>`), a `let f: () => T;` with no initializer, a local that binds another value (`const max = Math.max`), and a Go local bound to a func literal called on the spot (`h := func() T {...}()`, which binds its result) are no units. On the function-pair track the target's name is its source token, without quotes (`sha256`, not the symbol's `sha2560`; `q` for `'q': () => 1`) |
| `matmul-not-decorator` | missing, Python | §4 decorator: `@` opens a decorator only at the start of a line; elsewhere (`w @ proj(x)`) it is matrix multiplication and the call after it is in the headline. An `@` inside a string, comment or docstring opens none |
| `py-signature-scope` | function pairs, Python | §2 caller: a call in a parameter's default value, a class's base or a class keyword's value belongs to the innermost definition around the `def` or `class` statement, else the file. Found by line and column; annotations and type parameters are not covered. The range of the definition itself stays as it is, for a subject's nodes and for whether the oracle answers |
| `local-module-alias-binding` | forward | `local-module-alias` needs the local's own binding to be the import: read from the file's syntax tree, the local is a variable (destructured or not) whose initializer is not a function and holds a `require(...)`, `module.require(...)` or dynamic `import(...)` call outside any nested function (`(await import('m')).f`, `__importDefault(require('m'))`, `c ? require('a') : g` are aliases). A local function, a parameter, and a variable bound to anything else are `local-shadow`, whatever the lines after it hold |
| `ctor-init` | forward | §4 constructor: a Python `__init__` target is compared as its class |
| `dts-sibling-impl` | both and function pairs, TS/JS | §4 declaration sibling: a reference into `X.d.ts` is read as one to the definition at the same path in the indexed sibling `X.js`, whose sites include the declaration's |
| `ok-overload-set`, `ok-other-column`, `local-module-alias`, `cross-file-unimported`, `found-other-line`, `decl-tag` | as in the verdict tables | produce the verdict or tag of the same name |
| `receiver-fallback` | forward | produces the forward verdict; the missing-direction cause of that name is a plain verdict, not a rule |
| `wrong-value-use` | forward | an `ok` edge whose name is plainly a value is `wrong-value-use`. The test reads the site's raw line and fires only when all hold: the name is outside strings, comments, f-strings and template literals; after an optional dotted chain, the text before it ends with `(` `[` `{` `,` `:`, an assignment `=`, `return` or `yield`, or is empty; it is not `new (X)`; after it, past any `)`s and comments (outside Python, also a block comment that runs over lines), come only `,` `]` `}` `;`, a comment or the line's end (so `if isinstance(x, C):` keeps its verdict here; in Python `py-value-use` decides it); when nothing but those `)`s, spaces or a comment follow, the next line that holds code (blank and comment-only lines are passed over) does not start with `(`, `.`, `?.`, `<` or a backtick (after any `)`s); and the target is not a TS/JS getter (`get name(`). With no column (§2), every reference to the target on the line must pass. An edge that would be `ok-other-column` is `wrong-value-use` when every other reference to its target on the line passes. Anything else keeps its verdict. In Rust a name is a value when no `(` follows it, after its type arguments if it has any, and in Go the test reads on after a function's type arguments (`go-type-arguments`) |
| `py-value-use` | forward, Python | an `ok` edge that `wrong-value-use` leaves is `wrong-value-use` too when its column says which name it means and Python does not call that name. The column is the first character of the name, or of a dotted name that ends in it (`errors.A`). An edge with another column, or none, can be one to a call further on, also by another name (`made: A = factory(x)`), and keeps its verdict. Only a `(` calls the name before it, so the name is a value unless one of these holds: the next code after it is `(`, past `)`s, line ends, a backslash and comments; the next code is `[`, `.`, `if`, `and` or `or`, and none of the `)`s before it closes a call (`Box[int](1)`, `A.__init__(self)`, `((x or f) if c else g)(1)`); it is what stands behind `raise`, `from`, `@` or `metaclass=`, in no bracket but those that only group (`raise (x if c else A)`); it is in a string, an f-string or a comment. A `(` is a call's when a name, a `)` or a `]` stands before it on its line, and groups otherwise, also behind a keyword such as `return`. Brackets and those words are looked for from ten lines above. No edge becomes `ok` by this rule. Known limits that keep a match: a value directly before one of those words or signs, also where it starts the next statement, or before a statement that starts with `(`; `yield from A`; `wraps(A)(g)`; a class pattern (`case A(x=1):`); an edge to the implementation of an `@overload` set (`ok-overload-set`); and an edge that is `ok-other-column` because another definition of the same name stands nearer to its column (`except (b.A, a.A):`). Calls that count as values: an `A` whose `raise` or `@` stands more than ten lines above, or whose class bracket does when `metaclass=` is on an earlier line; a group right behind `match`, `del`, `for` or `as` that a `[` or a `.` follows (`del (x or A)[0](1).y`); an element that is called (`[x or A][0](1)`); a method that a descriptor the scorer does not know runs on a read (`@hybrid_property`); and, by `wrong-value-use` as before, `raise (A)`, an `A` alone on its line behind `raise (` or a backslash, `(A`, with `if c else g)(1)` on the next line, and `class C(metaclass=A, x=1)`, also with `metaclass=A` alone on its line. Where only this rule takes a name, two edges at it, one with its column and one without, get different verdicts and are two units |
| `corpus-exclude` | both | a unit from or to a path the corpus entry excludes (§1) is skipped |
| `scip-name-mismatch` | both, Python | the oracle's symbol for a function, method or class the project defines names another definition than the identifier it sits on, and no `import A as B` rename (directly or through a chain of them) explains it: the oracle has no answer there. Forward, the verdict is unaligned; missing, the site is skipped; on the function-pair track the reference does not count as an oracle answer for the pair |
| `ok-undefined-class` | forward and function-pair, Python | the oracle's symbol at a called name is a class `N` of a module `M` that the index defines, and the index defines no `N`: an edge to the unindented `class N` in the file of `M` (or to its `__init__`, by `ctor-init`) holds the oracle's callee. An edge to anything else stays `external`: scip-python also files library classes under the project's package (`asyncio.locks/Event#`), whose module the index does not define. On the function-pair track the oracle has no such pair: where the caller itself makes a call that names the class, its pair with the class is unaligned, whatever else its lines hold. A call of a nested function, or in a default value, belongs to another caller (§3) and leaves the pair of the function around it as it was. Known limits. A correct edge keeps the verdict it had before the rule in these cases: a class inside `if`, `try` or another class, or on the first line of a file with a byte order mark, stays `external`; so does a call on a line that also names the class otherwise (`e: N = N()`) where the subject records no columns; a class reached through another file's import stays `cross-file-unimported`; and where scip-python gives the builtin's symbol, as at a call through the module (`errs.N()`), the edge stays `external` and its pair a disagreement. A wrong edge matches where the caller's file, or `M` itself, binds the name twice and the oracle names the class Python does not use, as for every other class |
| `noise:scip-shorthand-property` | forward | the oracle defines the name at an object literal's shorthand property |
| `noise:scip-builtin-shadowed` | forward, Python | the oracle says builtin, but the caller's own file defines the name at module level |
| `noise:pytest-fixture-param` | forward, Python | the oracle sees a parameter, and the subject links the `@pytest.fixture` it receives |
| `noise:scip-unresolved-module` | forward | the oracle points at a module symbol because it could not resolve the import |
| `noise:external-target-outside-scip` | forward | the oracle says external, but never indexed the subject's target file |
| `skip-framework-self-site` | forward, not Rust | an edge recorded at its target's own declaration (a framework route) is skipped. Rust has no such edges, and a function on one line can call itself there |
| `skip-def-name` | missing, Python | a name right after `def` is a definition, not a call (scip-python gives each later `def` of an overloaded function as a reference to its first stub) |
| `skip-property-read` | forward and pairs, Python | an edge to a property (`@property`, `@cached_property`, or a `.getter` / `.setter` / `.deleter`) at a line that never calls its name is skipped; without a site line, an edge to a property forms a pair only where the oracle has that pair |
| `skip-type-without-new` | missing, not Python | a type followed by `(` without `new` is not a call (a TS type position, a Go conversion `T(x)`; with `skip-conversion`, in every form of one) |
| `skip-conversion` | both and function pairs, Go | a Go conversion is no call: `T(x)`, `T[int](x)`, `(T)(x)`, `(*pkg.T)(x)`, where the oracle's reference is to a type, a function-local one included. Not one: a type assertion (`v.(T)(x)` calls the value), a parameter list (`func(T) (int)`) and a type in a signature. An edge to what is no function or method is skipped when the reference it means is at a conversion. Its text chooses that reference (`u.ID` in `ID(u.ID())` is the method, so an edge from it to the type `ID` is wrong), then its column; without one, a single conversion among those left is enough. On the function-pair track such an edge forms no pair, unless the oracle has the pair from a call elsewhere |
| `skip-composite-literal` | forward and function pairs, Go | a Go composite literal is no call: a subject `instantiates` edge to a type (not a function or method) whose own site reference, nearest its column where columns compare, is a type (a function-local type included) inside the type expression of a literal, read as a Go type over as many lines as it spans and followed by the literal's `{` (`T{`, `&T{`, `pkg.T{`, `G[map[K]V]{`, `[]T{`, `map[T]struct{}{`, `[]func() T{`, `map[string]func(T) error{`, `[]struct{ a T }{`, `[](func() T){`; an array length is not part of it; a conversion `T(x)` is not one), and is not in a signature: between a function declaration's or func literal's `func` and its body's `{`, read from the source file, lexed whole, never from the subject's caller. A func type inside another type (`[]func() T`, `chan func() T`, `chan<- func() T`) and one without a body (`var f func() T = g`) have no signature span. Forward, the edge is skipped (counted in the waterfall); on the function-pair track it makes no pair, so it is neither subject-only nor an oracle disagreement. A guessed edge stays counted as guessed. The missing direction takes only `name(` sites and needs no rule |
| `skip-method-shorthand` | missing, not Python or Rust | an object literal's method shorthand opening is not a call (the pattern occurs only in TS/JS) |
| `skip-external-module-binding` | missing, not Python | the definition is a binding of an installed package's `require` (TS/JS only in practice) |
| `skip-module-member-alias` | missing, not Python | the definition is a binding to a member of a required module, where the oracle stops (TS/JS only in practice) |
| `decorator-column` | missing, not Rust | decorator sites are scored in the decorators column (§4), out of the headline |
| `skip-decorator` | forward, not Rust | §4: an edge at a decorator is skipped, whether it is right or wrong; with no column, only when every reference of its name on the line is a decorator. An edge without an oracle answer there stays unaligned |
| `rust-not-a-call` | forward and function pairs, Rust | §1: an edge is skipped when the reference of its name nearest to its column is to a type, a variant or a macro, or, where the column does not compare, when all of them on the line are. On the function-pair track such an edge forms no pair where the oracle lacks that pair; where the oracle has it, the caller calls the function elsewhere, and a subject can keep one edge for both. An edge whose target is neither a function nor a closure with a name forms no pair; where the target's node holds a function and something else of its name (a field), it is the function |
| `rust-raw-name` | every track, Rust | names and paths are compared as plain names, however the subject writes them: `r#async` is `async`, as the index has it, and `P::<i32>::f`, `P::f::<i32>`, `<P>::f` and `<P as T>::f` are `P::f` |
| `rust-callable` | forward, Rust | a field, a variable, a parameter or a module that is not itself called is left out of the references of the name on the line, unless it is all there is: in `depth: opts.depth()` the edge is compared with the method |
| `rust-path` | forward, Rust | after `::` the name is matched by its own path: of the references of the name on the line, only those behind the last path segment that the subject's own reference names (`P::parse` in `h.parse(P::parse(1))` is the second `parse`), or all of them when none is |
| `rust-no-answer` | forward and function pairs, Rust | an edge whose column does not compare, on a line where a reference of its name has no answer, is `ok` or `scip-local-undefined`, never a disagreement. On the function-pair track the oracle does not answer for a pair when a reference inside `C`, or in an attribute of `C`, has no answer and is to a function of the callee's name, whatever name an import gives it there |
| `rust-fn-pointer` | missing, Rust | §1: a call of what a `const` or `static` holds is no unit |
| `rust-caller-column` | function pairs, Rust | §2 caller: found by line and column, since several functions can stand on one line. A subject's node has no column, so the first place of its name on its first line stands for it, or that line when the name is not there (`anonymous_3_20`); where two functions start on that line, such a node is no known caller |
| `rust-shared-range` | function pairs, Rust | §2 caller: functions with one range (one macro call made them) are no known caller |
| `rust-inactive-caller` | function pairs, Rust | §2 caller: a subject's node that the source writes with `fn`, and that holds no definition of the index, is no known caller. A node for a closure, a `const` or a `static` goes by its place |

Skip rules remove a unit from both variants and are counted in the waterfall (§7). Noise rules apply
only to the tolerant variant. The labelled oracle-noise sample (§9) measures how often each is right.

## 6. Multiplicity

- Units are multisets. Two calls to the same callee on one line are two units if the oracle's
  columns separate them, and one unit otherwise.
- A subject edge can satisfy at most one oracle unit. Same-line edges are assigned first, in the
  oracle's document order, then edges within `W` lines, nearest first. The assignment is greedy,
  not a maximum matching.
- Guessed edges are never assigned. One guessed edge can therefore mark several units
  `found-heuristic-only`.
- In the forward direction one call is one unit, however many edges a subject draws for it (`one-unit-per-call`, v16.0). Each edge gets its
  verdict first. Then the edges on a line are put in groups, and a group holds no more units than the line has calls for it:
  - Edges that hold what the oracle names (every match of §5 in either variant, and `wrong-value-use`): one unit for each call of that
    definition on the line, whatever nodes the edges end at. A class and its constructor are one, and so are the definitions of an overload.
  - Edges to something else: one unit for each definition claimed, for each call of that name on the line. A class and its constructor are
    one definition here too, and so is a Python `@overload` set. One right edge and four wrong ones at one call are five units.
  - A call is one by recall's test, which takes `new X` without parentheses too. Where the line has none, the mentions of the name count,
    and for `wrong-value-use` the values do. There is always at least one unit.
  - Edges of one group whose column is the same name's first character are one unit. A column anywhere else says nothing, such as the
    start of a chain. So neither does the column of a name that starts an expression, where the line has the name again behind a `.`
    (`add(1).add(2)`). An edge whose column is another call's name claims that other call, also where its verdict is
    `ok-other-column`.
  - Which edge stays does not depend on the order of the graph: the one recorded under the name in the source, then `ok`, then the
    smallest bucket key, target and column. The others are skipped as `skip-repeated-link`. An unaligned edge is never one of them.
  - Known limits. A call over several lines whose edges all carry its first line counts as the calls of the name on that line. Without
    columns, two edges for the first of two equal calls on a line count as both. So do two whose column is that first call's name, where
    the line has the name again behind a `.`.
  - Known limits at the start of a chain. In `put(q).put(1)`, where the first `put` is another definition, edges to the second one can
    count both by that first name and by their own: two at the start of the chain and one at the call itself are three units on two calls.
    And where a subject gives every edge of a chain the column of its start, a right edge is skipped as a repeat in two forms: Kotlin's
    infix calls of one name, which have no `.` between them (`add(1) add (2)`), and a chain that is the step of a Python slice
    (`xs[::put(1).put(2).put(3)]`), where the `::` reads as member access.
- Function-pair units are sets: a pair is counted once, however many edges or sites carry it.

## 7. Coverage waterfall (published with every score)

Per subject and repository, the count at each step and the reason every unit dropped:

`files in corpus` (after the corpus entry's vendored/generated exclusions) → `in a supported
language` → `indexed by the subject` → `indexed by the oracle` → `units aligned` → `units scored`

Each step must also be published:
- Forward: call edges, `skipped` by reason (`guessed:<provenance>`, `no-site-line`,
  `corpus-exclude`, each `skip-*` rule, `rust-not-a-call`) and unaligned edges by §5 reason, every reason shown, zeros included. The strict matches
  by §5 verdict (v11.1), every verdict shown, zeros included, and `n/a` for a subject without site lines (§3).
  The subject's call edges fall into four classes: judged (match or non-match), **unjudgeable** (in scope with no oracle
  answer: unaligned, or `no-site-line`), out of scope by a rule (`corpus-exclude`, each `skip-*`, `rust-not-a-call`) and guessed (§4).
  The **judged share** is judged ÷ (judged + unjudgeable), per repository and averaged like headline precision (§9:
  macro and micro, but with no interval),
  over the repositories where headline precision has a rate; a repository with unjudgeable edges and no judged one is
  listed.
- Missing: oracle call sites by verdict, skipped sites by rule, and decorator sites.
- Function pairs: oracle and subject pairs, matched, disagreeing, silent, skipped, decorator-only and
  guess-only pairs, and the edges that formed no pair (unmapped or skipped).
- Index wall time and peak memory sit beside them.

A unit lost at any step must be named in the waterfall, never silently dropped from a denominator.

The oracle reads only files inside the repository (v9.1, #325). A document its index names outside it (an absolute
path, a path that climbs out with `..`, or one that leads out through a link) is left out before any rule reads the
index and counted as `outsideRepoDocuments` in the oracle's output; a file a snapshot names outside it reads as empty.
Such a document is no file of the repository, so it leaves no unit out of the waterfall, with one exception: a tracked
link that leads out of the repository is not `indexed by the oracle`.

An install belongs to the reference as far as the checkout holds it (v15.0): a `.venv` of the source checkout, the folders its path files name and
the targets of links in `node_modules`. A folder outside the checkout is read only when the user named it for the run, whoever made the link
or the line that leads there; an import that needs another one stays unresolved. The oracle's output names what led outside and was not opened (`notOpened`); what the user's own PATH opens is readable even there. This holds
where the indexer's sandbox hides folders. Without such a sandbox the indexer reads what the user can read, and the output says nothing. A `.venv` that the
commit holds and the working tree lacks is not read from the oracle's own copy in that sandbox.

The oracle indexes every tracked file in a supported language, not only those a build
configuration includes. A repository whose TypeScript config leaves files out, such as test
folders, is indexed through an extra project that extends that config and lists every tracked file.

Rust is the exception (v14.0): the oracle indexes what the workspace of the repository's root `Cargo.toml` builds, with default features, on
Linux x86_64. A file of a package outside that workspace, or one that no module names, is not `indexed by the oracle`. A repository without a root
`Cargo.toml` or a tracked `Cargo.lock`, or one that does not build, has no index (§8). A document of a file that is not
tracked at the pinned commit (a build script can write one) is left out before any rule reads the index and counted as `untrackedDocuments`. The
calls without a certain answer are published by reason (`noAnswer`, §5).

## 8. Failure policy

- **A subject failure fails that repository.** A subject fails when it times out (600 s wall clock
  per repository by default; the effective value is recorded), crashes, exits non-zero, or writes a
  snapshot that fails schema validation. On a failed repository:
  - recall is 0 on both tracks (on the function-pair track only for a subject without site lines, whose
    call-site cells stay `n/a`, §3);
  - precision is undefined and left out of precision averages;
  - the repository stays in the recall averages at 0;
  - the failure is listed with the averages it affects.
- **A subject that was not started has no result** (v17.0). graph-assay starts a program of its own in the sandbox, which says that it is there
  and then turns into the subject. An index counts as a failure of the subject when this shows that it was started. Otherwise the repository,
  fixture or snippet has no result for that subject, and its run ends with an error. That covers a sandbox that did not start, a file or a named
  interpreter of the subject that is missing, and a run that graph-assay refused or could not prepare. Two cases stay failures, because the
  subject can be their cause: a later run of it on the same repository that does not start, such as a question, and an end of graph-assay's own
  process by a kill, a crash or a lack of memory.
- **A run that is stopped from outside has no result** (v17.0). This applies when SIGINT, SIGQUIT, SIGTERM or SIGHUP ends graph-assay's own process
  while the subject indexes or its snapshot is taken. A subject that ends with such an exit code by itself has failed. In the reproduction such
  an end stays a failure, because there the subject runs beside graph-assay's processes and could send the signal.
- **A graph the scorer fails on is a subject failure** (v11.2), when the scorer finishes on an empty graph with the same oracle
  index. If it fails there too, that is an oracle failure. A scorer that was stopped from outside (by a signal such as KILL or
  TERM, whoever sent it) is neither: it gives no result. One that ends itself, also because its own heap is full, has failed. The
  recorded reason says that it was the scorer, and how it ended.
- **A store that graph-assay cannot read within its limits is a subject failure** (v13.0). This applies to the subjects whose store
  graph-assay reads in a process of its own after the subject has finished (codebase-memory-mcp and code-review-graph). The limits are the
  same on every machine: 120 s, 2 GB of heap and 1 GiB for each file that the process writes. A codebase-memory-mcp store is copied first, so
  it is held to the 1 GiB too. A snapshot that is then taken in a process of its own from what was read has the same 120 s and 2 GB of heap.
  The limits are fixed in the adapter, whose sha256 every result records. The process that reads is first tried on a store of graph-assay's
  own, before the subject starts, whichever track asks. If it fails there, the subject is not run, and that is not a failure of the subject.
  Once the subject has run, a reading process that ends in any other way fails the subject too (codegraphcontext as well), also when something
  outside stopped only that process: the two cannot be told apart, and a subject could otherwise turn its failure into no result.
- **An oracle failure stops that repository's run.** No subject is scored on it, it is listed as
  not run, and every subject's averages leave it out, so subjects are always averaged over the same
  repositories. A canonical table with an oracle failure is invalid, as for any run not made, unless a registered
  reserve took the row's place (next rule).
- **A registered reserve replaces a row whose oracle failed** (v9.3), only for a corpus file that registers reserves: an
  ordered list for each language, marked apart from the rows of both splits. It applies to held-out rows only; a dev row is
  never replaced.
  - In a held-out run, the oracle is tried on every row before any subject starts. A repository that its host says is no longer
    there counts as an oracle failure here; one that could not be asked for does not. If any row fails, the others are still
    tried, and the run ends before any subject starts. A run itself never replaces a row (v11.3).
  - The rows are then settled in a step of its own, in which no subject runs (v11.3). Each row that failed in that run, in the
    corpus file's order, is replaced by the next unused reserve of its language on which the oracle finishes, under the same
    limits and by the same image as in the run. A failed row is not tried again. The replaced row is then no part of a later
    run, and the reserve is scored like any other row.
  - The step's record is committed before the next run: the held-out runs so far, the failures, and every reserve that was
    tried, in order, with its outcome. A run takes its rows from the corpus file and that record, and must refuse a record that
    does not follow this rule.
  - If a language runs out of reserves, nothing of that corpus version is published.
  - Every held-out run names the held-out runs of its corpus before it, and says whether a subject had started in one of them
    (v11.3); where nobody can tell, one counts as started. As long as none had, a run may be repeated without settling, for instance
    because the image was at fault, and a reserve that took a place can itself fail and be replaced.
  - Once a subject has started in a held-out run, the held-out rows are settled for that corpus version, and every later run uses
    them. Nothing else brings in a reserve: a subject failure keeps its row and is scored by the first rule. So a run refuses a
    record that gives other rows than an earlier run in which a subject had started, also one made from a run before that.
  - Every table names each replaced row and each reserve that failed, with the reason, and the reserve that took each
    row's place.
- **Not run is not the same as failed.** A missing run that was never attempted makes a canonical
  table invalid. It is never scored as a pass or as zero. A canonical table is invalid when any canonical
  subject's run is missing on any repository of its run, whether the table shows that subject or not (§10).
- **Not applicable is neither.** A track a subject cannot be scored on (the call-site track without site
  lines, §3) is shown as `n/a` with its reason; it does not make a table invalid and is never 0.
- **Per language too.** The per-language averages (§9) follow this policy within each language: a failed
  repository's recall is 0 and its precision is left out, a repository not run is left out for every subject (a
  language with none left is shown as not run), and `n/a` stays `n/a`, never 0. Adding them was a minor step
  (v8.1, §12): a new reported table, and no existing number moves.
- **One run per subject and repository is scored.** Run-to-run stability is measured by the T3
  `repeat` relation, not by re-running and choosing a run.

## 9. Tiers, aggregation and lead

| Tier | Evidence | Tracks | Headline |
|---|---|---|---|
| T1 ground truth | hand-verified fixtures; PyCG | function-pair | PyCG recall; fixture pass/fail |
| T2 compiler agreement | SCIP, strict and tolerant | both | strict precision and recall |
| T3 robustness | metamorphic relations, repeat runs | both | clean ÷ eligible per relation |

**T1.**
- Fixture expectations name `wrong` edges, which must be absent, and `right` edges, which must be
  present. Each fixture gets one verdict:
  - `BROKEN`: a `wrong` edge is asserted by a non-guessed edge. A fixture with no `wrong` edges is
    also `BROKEN` while any `right` edge is missing.
  - `GUESSED`: a `wrong` edge is present only as a guessed edge.
  - `CHANGED`: a `right` edge is missing, the fixture's caller is not in the graph, or a decoy's caller guesses a
    renamed or moved copy of its target (below).
  - `FIXED`: none of the above.
  - `ERROR`: the fixture could not be indexed. It is listed, and is never a pass.
  The first that applies wins, in the order listed: a fixture with a guessed `wrong` edge and a
  missing `right` edge is `GUESSED`.
- A **decoy** fixture (`"decoy": true`) guards a change that adds guessed edges: exactly one `wrong` edge, the guess
  the change must not make, and no `right` edges. Its `wrong` edge names the target as the guarded build names that
  node, so a build that renames or moves the node would match no `wrong` edge. A decoy that would read `FIXED` reads
  `CHANGED` when its caller has a guessed edge of the decoy's kind to a node whose name ends like the target's (its
  last `::` segment without a signature, after its last `.`: `title` in `Dashboard.title`), outside the caller's own
  span unless the caller is a file. Only guesses count, since a decoy guards a guessing rule and a correct resolution
  is asserted; an edge to the caller's own local is no relink either, so a build without the guessing rule stays
  `FIXED`.
- Regression fixtures (one per upstream issue) are a selected defect corpus. They are reported as
  pass/fail per fixture, never as a recall rate.
- PyCG recall is the number of expected project edges hit by a non-guessed edge, divided by the
  number of expected project edges. The expected set comes from PyCG's call graphs alone. Builtins,
  externals and lambdas are left out, and an expected edge into a module the subject did not index
  is a miss, never dropped.
- A PyCG snippet whose indexing failed counts all its expected edges as misses and is listed.
- PyCG's expectations include decorator calls and constructor runs, so a PyCG hit is a `calls` or
  `instantiates` edge, or a `decorates` edge in either direction for an expected decorator call. An
  expected `A.__init__` is also hit by an edge to `A` or to a class that inherits from it (PyCG
  records `B()` as running the inherited `A.__init__`).

**T2.**
- Precision and recall per §5, on both tracks, strict and tolerant.
- **Diagnostic languages.** A language whose oracle is too noisy is diagnostic: its repositories are
  shown and marked, and left out of the T2 averages. The rule is mechanical, per tabled language:
  - The sample's quotas over-represent some strata by design, so its pooled rate is never the gate.
    Each stratum where the oracle answers (agree, disagree, oracle-only) is weighted by its share of
    the tabled run's sites where the oracle answers. A `wrong-value-use` edge counts as the `ok` it refines (v9.0), and an
    `ok-undefined-class` edge as the disagreement it was before v11.0, so no site changes stratum. The strata are counted as the sample drew them:
    over codegraph's and code-graph-rag's per-site results (the subjects the sample was drawn from), whatever
    subjects a table shows and however many subjects are canonical, over the averaged repositories. Where one of them failed on a repository, that repository's strata come from the
    other's results alone. That is an approximation: sites shift between strata, mostly toward agree
    (a site the failed subject would have missed or got wrong can count as agree). Where both failed,
    the repository adds no sites. A language with no counted repository is not gated only when every
    subject the table shows (in a canonical table, every canonical subject, shown or not, so that tables
    cut from one run agree) failed on all its repositories: their recall there is 0 and their
    precision undefined (§8), whatever the oracle says, so they stay in the averages; the oracle still
    sets how many sites those repositories add to a micro average. Otherwise such a language is
    diagnostic. A table without per-site results, or missing a codegraph or a code-graph-rag run, is
    refused.
  - "Oracle right where it answers" is the weighted mean of the strata's labelled rates. Its 95% lower
    bound is a stratified normal interval on Agresti-Coull rates ((k+2)/(n+4) per stratum), centred
    on their weighted mean.
  - The language is diagnostic when that bound is under 80%, or when a stratum carrying at least 5%
    of the weight has fewer than 20 labelled oracle answers (unmeasured; with none at all there is no
    estimate). A stratum with no labelled oracle answers and less weight is left out and the other
    weights renormalised. A gated language with no labelled sample, or with no run sites where the
    oracle answers, is diagnostic.
  - Sites cluster by repository, and the sample draws from one or two dev repositories per language,
    so a repository-cluster interval cannot be estimated; the interval treats sites as independent.
- A rule change that brings a language back needs a fresh sample, never the sample that found the
  noise.

**Oracle-noise sample.**
- A stratified sample of call sites (agree, disagree, oracle-only, subject-only; the sample files
  call the oracle-only stratum `scip-only`) is labelled blind.
  Two labelling models from different families each get read-only repository access and a shuffled,
  unattributed multiple choice. A third model is asked only where the first two disagree.
- Truth is a 2-of-3 consensus. `cannot tell` never counts. A site with no consensus is reported
  with its rate and never imputed.
- The labelling protocol (model identifiers and dates, prompt hash, qualification items and each
  labeller's accuracy) is pinned in the published sample and identified by its hash in every table
  that uses it.

**T3.**
- The unit is one seed × relation run. It is reported as clean ÷ eligible, with changed graphs,
  execution errors, runs without links, not-applicable transformations and unverified evidence shown separately.
- Errors stay in the eligible denominator. Not-applicable and unverified runs are excluded, and so is a run without links (v16.0): the
  subject's graph of the seed has no links and the transformation added none, so there was nothing it could have moved.
- Missing evidence is `NOT RUN`, never a passing rate.
- T3 is a **reference-implementation tier.** The transformations (`decoy`, `shift`, `repeat`) are
  defined by the pinned implementation, identified by its hash and by each run's challenge
  fingerprint (`challengeSha256`). T3 results are comparable only between runs with the same
  implementation hash.
- Fixture seeds are a selected defect corpus, not a sample of projects or a general tool ranking.

**Aggregation.**
- Per-repository rates come first.
- **The headline average is macro**: the unweighted mean of per-repository rates, so each
  repository (one user's codebase) weighs the same.
- The micro average (pooled units) is shown beside it.
- Each average carries a 95% repository-cluster bootstrap interval (2,000 resamples; the seed is
  recorded).
- A repository whose denominator is zero for a metric is left out of that metric's averages and
  listed.
- Each T2 track is also reported per language: each subject's macro precision and recall (strict on the
  call-site track) over the language's averaged repositories, by the rules above (a diagnostic language is
  left out, §8 applies), with the same bootstrap interval computed within the language and the number of
  repositories behind each average. An average over one repository with a rate has no interval (a failed
  repository's precision and a zero denominator have no rate). These averages are
  reported only: no other average is computed from them.
- Each pair of subjects in a table also gets a **paired difference** for each T2 headline metric (strict
  precision and recall on the call-site track, precision and recall on the function-pair track): the mean,
  over the averaged repositories where both subjects have a rate, of the per-repository difference A − B (the
  subjects in their canonical order), with the number of repositories n behind it. Per-subject intervals
  resample different repositories for each subject, so whether they overlap says little about a gap; the
  paired difference resamples the same repositories for both. From 5 repositories it carries a 95% bootstrap
  interval (2,000 resamples, a stream of its own seeded from the recorded seed, the metric and the pair); from
  3, the drop-one range, the smallest and largest difference with any one repository left out, and a range
  that reaches or crosses zero is named. A pair where either subject has no call-site score (§3) has no
  call-site difference. These differences are reported only: never a rank, and no other average is computed
  from them.
- Each T2 headline rate is also reported on **test code and non-test code** (v9.4), by the rules above.
  - A file is test code by its path alone: a directory in it is named exactly `test` or `tests`, or the file is named
    `*_test.go`, `test_*.py`, `*_test.py` or `conftest.py`. Every other file is non-test code, a library's own testing
    helpers included (`falcon/testing/`).
  - A call site belongs to its own file. A function pair belongs to its caller's file, and is non-test if any file that
    defines the caller is. Each unit is in exactly one part, so the two parts sum to the score.
  - A track is split for a subject only if the result of every repository in its averages records what the split needs.
    Otherwise the table names the repositories that lack it and gives no number.
- Each paired difference also stands beside the **difference where both ran** (v9.4): the same mean over the repositories
  where neither subject failed, on all code and on each part, by the same interval rule. The paired difference counts a
  failed subject's recall as 0 (§8), so it mixes how often a subject fails with what it finds where it runs. The tables show
  each subject's failed runs beside the two. An interval that reaches zero is said not to show which subject is ahead.
- The columns of these two rules are reported only: never a rank, and no other average is computed from them.
- Beside each subject's headline call-site precision, its **bounds**: the strict precision if every unjudgeable edge
  (§7) disagreed with the oracle (worst: match ÷ (judged + unjudgeable)) or agreed with it (best: (match + unjudgeable) ÷
  (judged + unjudgeable)), averaged like it. They bound agreement with the oracle, not correctness, and carry no interval.
- Each call-site precision difference also gets its **sensitivity** over the same repositories: with q_A and q_B the
  rates at which each subject's unjudgeable edges agree with the oracle (one rate for all of a subject's repositories),
  the difference is L_A − L_B + s_A·q_A − s_B·q_B, L a subject's mean worst-case rate and s its mean unjudgeable share.
  Its range under the bounds is [L_A − (L_B + s_B), (L_A + s_A) − L_B]. A range that does not cross zero holds the sign;
  one that reaches zero only at its end at worst ties. When the range crosses zero, the tables give two slices of it,
  each with the other subject's unjudgeable edges at its judged rate (which leaves its headline unchanged): the rate
  below which the leading subject's unjudgeable edges would turn the sign, and the rate above which the trailing
  subject's would. Each is a condition within its slice, not the only way the sign can turn. A slice whose threshold
  lies at or outside [0, 1] turns no sign alone (at 0 or 1 exactly the difference only ties) and is not shown; when
  neither slice turns it, only both subjects' unjudgeable edges together can. A difference of exactly zero has no
  leading subject. These are reported only: never a rank, no interval, and no other average is computed from them.
- Rates are computed from exact counts and shown to one decimal place.

**Lead.**
- The published table leads with T2 strict, then T1, then T3.
- Tables never blend tiers or tracks into one score.

**Corpus.**
- A preregistered public corpus file pins each repository's commit, license, category and split
  (`dev`: rules, fixtures and samples may be tuned on it; `heldout`: indexed only for published
  tables, with the two exceptions below).
- It must list each repository's vendored and generated path exclusions.
- A rule change prompted by a held-out result is re-validated on dev.
- **Discovery repositories as evidence** (v11.1). A drawn corpus has a held-out side and a discovery side, and no repository on the
  discovery side is held out in the same draw. One of those may prompt a rule too. The rule is re-validated on dev, and every part of it has a
  self-test. The change must say which part moves no dev record, and which evidence is not public.
- **A drawn corpus has a preregistration** (v9.3): a file on `main` that fixes, before the public random value that orders
  the held-out candidates exists, what a person could otherwise choose after seeing an order, a check or a result:
  - how repositories are chosen: the random value and how it orders the candidates, the candidate list, the sample size,
    the number of reserves, the screens with their results, and the checks made in drawn order with their pass rules. The
    screens must remove every repository of an earlier corpus;
  - how they are measured: each subject's version, configuration and adapter, the version and image of the oracle, the time
    and memory limits of both, the setup of a repository, the path patterns, the labelled sample and protocol behind the
    noise gate, and the major version of the spec;
  - how trouble is handled: what is an oracle failure and what is not, how many attempts there are, and how a run that
    stopped goes on, with any results it already had.
- **When a drawn corpus is blind** (v9.3). It is blind for the subjects as its preregistration fixes them. A subject in
  another version, configuration or adapter is not blind, and a table that shows it must say so; the other subjects are not
  affected. Any other departure between the random value and the publication of the held-out results ends blindness for the
  whole corpus, with one exception: a change to how the oracle runs (its version, image, limits or the setup of a
  repository) before any subject has started on a held-out row. The checks then start again from the first candidate, in the
  same order, or, if the corpus is registered, its rows stay.
- **Nothing happens unseen** (v9.3). A departure, a held-out run that stopped or was set aside, and every replaced row are
  recorded in `corpus/ERRATA.md` before the next run or table of the corpus. The entry says what happened and why, never a result that is still private. A new draw
  makes a new corpus version, whose preregistration and tables name the earlier draws. Corpora v1 to v4 were chosen by hand
  and have no preregistration of this kind.
- **Oracle-only check** (v9.3). The oracle may be run on a held-out candidate with no subject. Candidates are checked in
  drawn order, in each language. The first that pass every check are registered as rows, and the next as reserves. Every
  attempt is committed with its outcome.
- **Published repositories as development evidence** (v9.3). A held-out repository is closed until the results of every
  subject in a held-out run of it are published, and while the results of any later held-out run of it are private. While it
  is closed, a subject may index it only in a held-out run, or for the answer track's questions on that run (§3). A
  candidate, reserve or replaced row without published results is closed too.
  Once it is open, rules, fixtures and samples may be tuned on it. A rule settled on it is still re-validated on dev, and
  its row in the corpus file does not change.
- **A held-out row that is used is marked** (v9.3), whether it was open or not. `corpus/ERRATA.md` and `corpus/errata.json`
  record it before the next table that shows the row, and say for whom it is no longer blind: the scorer, when a rule or a
  sample was settled on it; a subject, when a fixture or a report from it reached that subject's maintainers. The notice of
  its results is not such a report. While naming the subject would give away a private result, the entry says only that the
  row was used.

## 10. Run identity

Every result file must record the spec version, the subject's name and adapter hash, and, for an
oracle result, the subject's and the oracle's position encodings. Every reproduction must record,
in its manifest or its result files:
- the scorer's content hash, and the snapshot and expectation schema versions;
- the subject's name, version, configuration and adapter hash;
- the oracle tools and their versions;
- the corpus version and entry (repository and commit), each row a reserve replaced, with that reserve, and, where the corpus
  registers reserves, the held-out runs before it (§8);
- the platform, the effective timeout, and the labelling-protocol hash where oracle noise is used.

An oracle result also records the graph it scored, as `graphSha256` (v9.2): the sha256 of the snapshot without its
`subject`, so the subject's name, configuration and adapter hash, recorded above, are not part of it. A redacted result
leaves it out. Each row of the tables' JSON records the sha256 of the two result files it was computed from (`inputs`:
`forward` for `out.json`, `missing` for `out-missing.json`).

An oracle result that records its per-site results also lists every function pair (§3) once, as `pairs.list` (v9.6): the
caller, the callee and one state. A symbol is written in full, and a caller that is a file as `file:<path>`. The states are
`matched`, `missed`, `disagrees`, `silent`, `skipped`, `decorator-only, found` and `decorator-only, not found`, and they must
add up to the counts recorded beside them. A redacted result leaves the list out.

Results without a field have unknown provenance (`null`), never a value filled in from today's code.

**Canonical tables** come only from the pinned reproduction image. Any other run is a development
run and must say so. A canonical run indexes every canonical subject (codegraph, code-graph-rag,
codebase-memory-mcp, code-review-graph) on every repository of its split, and a held-out run is always
canonical. Where the corpus registers reserves, a held-out run's repositories are its rows after §8's replacements: a
replaced row and an unused reserve are not among them. Indexing a held-out repository as development evidence (§9) is a
development run, not a held-out run. A canonical table shows all of them, or any of them cut from such a run (each tool's table can be
published on its own date), every one of them with results of the table's spec major (§12); a run of fewer subjects gives development tables. Every table names the spec
version it applies and the versions its oracle results were recorded under.

## 11. Evaluation isolation

- Expectations and answers are never visible to a subject. Fixture expectations live outside the
  indexed copy, and any path that could expose them, such as a symlink, is rejected.
- A canary replay indexes an anonymous copy marked with a fresh comment marker. It checks two
  things: the verdicts are unchanged, and the marker appears in no node, edge reference or
  unresolved name.
- Canaries probe accidental leakage and dependence on the fixture directory. They do not prove
  freedom from benchmark memorization.
- A measured tool's own config files in the repository do not reach any index (v8.2). Before any subject or the
  oracle indexes a corpus repository, every tool-private file is removed from the clone, at any depth, for every
  subject alike: `codegraph.json`; `.cgrignore`, `.cgr.toml` and code-graph-rag's `.cgr-*` state files;
  `.code-review-graphignore`, `.code-review-graph.db` (with its `-wal` and `-shm`), `.code-review-graph-managed.json`
  and `.code-review-graph/`; `.cbmignore`,
  `.codebase-memory.json` and `.codebase-memory/`; `.cgcignore` (a file or a directory) and `.codegraphcontext/` (v10.1).
  Names match case-insensitively, and a symlink named like a listed directory is removed too. Ecosystem manifests and `.gitignore` are the repository's own
  setup and stay. The removed paths are recorded per repository with the run, every subject must have had the
  same files removed, and the oracle's index of a clone with files removed is never one of the unmasked commit.

## 12. Versioning and change control

- The spec is versioned **vN.M**.
  - **N, major:** bumps for any change that can move a published number. That includes units,
    matching, equivalences, verdict roles, the rule set, parameters (`W`, `DEF_SLACK`, timeout,
    diagnostic floor), denominators, aggregation, the failure policy, and the T3 reference
    implementation.
  - **M, minor:** bumps for editorial changes, clarifications, and new reported columns that
    leave existing numbers unchanged. A minor step moves no number, so a table of vN.M scores results
    recorded under any vN.m with theirs and names the version it applies (vN.M); results of another major
    are refused in canonical tables and marked in development ones.
- Corpus versions are separate files. A table names the spec version and the corpus version.
  Results are compared only within one spec major and one corpus version.
- Results keep the version they were produced under. Results published under SPEC v0 stay labelled
  v0. They are never silently re-scored, and never mixed with results of another major in one table.
- The snapshot (`snapshot@1`) and expectation (`expect@1`) schemas are versioned on their own. This version
  reads `@1`, and a schema change that alters what a scorer can see requires a spec major. The one exception is a
  new optional expectation field that no fixture of a recorded result uses: it can move no recorded verdict, so it is
  a minor step. The step records a replay of every fixture set before and after it, with the same builds, in which
  only fixtures that use the field may change verdict.
- Section numbers §1–§13 are stable within a major. Other documents cite them.

## 13. Not in this version

These are not scored in this version and carry no published numbers:
- **T0, question accuracy** (oracle-verified answers to flow and impact questions; the answer track (§3) asks only
  for direct callers and callees). It is
  experimental until an agent-centric study shows that edge accuracy tracks agent answers.
- Any-member matching for dispatch sets (`agree-in-set`): the SCIP oracle gives one symbol per
  site.
- Inherited constructors for the constructor equivalence.
- Held-out rotation and source-file/symbol renaming.

<!-- docvet:anchors
challengeSha256 -> metamorphic/relations.ts
-->
