# Technical Reference: graph-assay

## Architecture

```
            ┌──────────────── a checkout of some repo ───────────────┐
            │                                                        │
   subject tool (lib/subjects/<tool>.ts)                    SCIP indexer (tsc, pyright, go, javac)
            │                                                        │
   snapshot v1 (schema/snapshot.v1.json)                        index.scip
            │                                                        │
            └──────────── oracle.ts: join per call site ────────────┘
                                         │
                        buckets + samples (out.json)  →  minimal repro  →  upstream issue
```

The differentials follow the same shape without a compiler: one tool's graph against itself under a change that must not matter (execution mode, a decoy file, shifted lines), or build A against build B on the same tree.

The rule throughout is that a tool is never scored against itself, only compared with itself.

Design decisions:
- **Scorers read snapshots, never a tool's store.** `lib/subjects/codegraph.ts` is the only code
  that knows codegraph's SQLite schema: it indexes in a sandboxed HOME and exports a snapshot v1
  (nodes, files, edges with site line/column and the reference as written, unresolved references,
  capabilities). A second tool needs one more adapter, not changes to the scorers:
  `lib/subjects/code-graph-rag.ts` is that adapter for code-graph-rag 0.7.180 (0.5.0's and 0.7.1's exports have the same shape; `cgr start
  --update-graph -o`, isolated (`lib/sandbox.ts`; it refuses to run without isolation), sandboxed HOME, run from that HOME with
  `--repo-path <repo>` because code-graph-rag reads a `.env` in its working directory (#168; the export's paths are unchanged); its `exact` / `heuristic` /
  `overload` resolution becomes `resolvedBy`, and anything but `exact` becomes provenance; Module
  nodes become file nodes; nodes without a path in the repo are dropped).
  `lib/subjects/codebase-memory-mcp.ts` does the same for codebase-memory-mcp 0.12.1 (`cli
  index_repository`, HOME and `CBM_CACHE_DIR` in a temp dir, `CBM_ALLOWED_ROOT` = the repo, network
  isolated by `lib/sandbox.ts`; its store's `nodes` and `edges` are copied to `.graph-assay/cbm.db`).
  Its `strategy` becomes `resolvedBy`, and the strategies cbm itself calls weak name-only matches
  (`unique_name`, `suffix_match`, `field_type_hint`, `fuzzy`) become provenance. cbm keeps one edge
  per caller and callee with one site's line, so it declares no site lines and is scored on the
  function-pair track (SPEC §3).
  A file is its `Module` node. cbm 0.12.1 writes only a `File` node for Go and Java files and for a
  file whose extensionless path another file's Module took; for such a code file the `File` node is
  the file. Its definitions' qnames are named from the directory (Java, and Go types, fields and
  functions) or from the directory and the file's stem (Python, Kotlin beside a same-stem file), and
  are complete except for Go methods, which cbm writes flat (below): the adapter strips the
  shorter of the two under which every definition sits and every container left names a definition
  of the file, else none (bare names) (#49). A method's owner is the type its `parent_class` names,
  not cbm's DEFINES_METHOD edges: cbm folds same-named Go methods of different receivers into one
  node (gorilla/mux's eight `Match` are one), whose span and `parent_class` are one method's while its
  owner edges come from all of them, or only from one it absorbed. Go writes a method flat
  (`<dir>.<name>` in cbm's own qname): in a File-only file it becomes `<owner>::<name>`
  (`Router::Match`). A `Function` has no owner (cbm also folds a function with a same-named method
  into a Function node that keeps the method's owner edge). An owner edge is kept only from the
  `parent_class` type, and crosses files only for such a flat method (a Go receiver type in another
  file); a File's DEFINES of another file, and a class folded across `a.js`/`a.ts` "defining" the
  other file's method, are dropped. An owner in another directory or language is a type cbm folded
  into a same-qname one: the method stays bare. Edges are filtered, never added, so a method named
  from `parent_class` can lack an owner edge when cbm wrote it only from an absorbed type; and in a Go
  file where no prefix holds, a struct field keeps its bare name (only methods are named by owner).
  `lib/subjects/code-review-graph.ts` does the same for code-review-graph 2.4.0 (`build`, core
  install, Jedi enrichment forced off, HOME, `CRG_HOME` and `CRG_DATA_DIR` in a temp dir, network
  isolated by `lib/sandbox.ts`; `nodes` and `edges` copied to `.graph-assay/crg.db` with every absolute
  path made relative to the repo). Its confidence tier becomes `resolvedBy`, and `AMBIGUOUS` becomes
  provenance: crg stores an ambiguous call with a bare target and its candidates in
  `extra.ambiguous_targets`, and the adapter links it to each candidate as a guessed edge. Other
  calls to a bare name become unresolved references. The repo root is pinned (`--repo`,
  `CRG_REPO_ROOT`; `update` honours only `--repo`); crg otherwise walks up to the nearest `.git`.
  Container chains come first from crg's symbol, which names a member's owner: Go receiver methods
  (`Router::Host`), nested classes (`Main::N::b`), members of one-line classes (`K::m`), C++
  namespaces with no node (`ns::I::m`). A definition nested deeper under that owner by crg's spans is
  the tighter container (`C::m::helper`, Rust `Foo::t::helper`). A bare name (a function, a nested
  function) takes the innermost span that holds it (`scanD::skipString`). A dotted crg name
  (`Foo.prototype.bar`, `module.exports`) is one segment. Two bare definitions on one line stay
  unnested.
  `lib/subjects/index.ts` (and `lib/subjects/version.ts`, the shared reader behind each adapter's `versionInfo`, hashed into every adapter's `adapterSha256`)
  is the registry scorers take `--subject` from. `SPEC.md` says
  what the scorers compare. `bin/graph-assay conformance [--subject <name>] <build>` checks that an adapter exports the
  subject's output faithfully (a valid snapshot, counts against the subject's own output where
  conformance reads it and, for code-graph-rag, each edge's endpoints, line and column; site lines;
  the declared column encoding; a definition in every corpus file) and reports how the subject handles the awkward
  cases. For codegraph f72c9d2e, 147fe290 and v1.6.7, columns are UTF-16 code units in TS and Python, and two
  calls of one callee on a line are two edges. For code-graph-rag 0.7.1 and 0.7.180 the counts match its export and
  columns are UTF-8 bytes, which its adapter declares (`columnEncoding: 'utf8'`, SPEC v7.0). v1.6.7 and 0.7.180 were
  checked in the reproduction image on 2026-12-03. codebase-memory-mcp and code-review-graph run the generic checks and
  report no columns (no count check: conformance does not read their stores).
- **Join by call site, not by symbol.** A codegraph edge carries the call's line and column. SCIP
  carries every reference occurrence with its range. Joining on file, line and called name, at the
  nearest column, ties each edge to the compiler's answer for that exact call. A symbol-level join
  would blur overloads and same-named methods.
- **Bucket, don't count.** The oracle sorts each disagreement into a cause bucket. Most
  disagreements are codegraph conventions, not bugs, so a raw mismatch count is useless.
- **Index Python from a copy.** `scip-python.sh` indexes a copy of the tracked files with a
  `pyrightconfig.json` that puts `src/` on the path and points at the repo's `.venv`. Without it, a
  src-layout package's imports resolve to nothing and every project call looks unresolved. `run.sh` indexes a
  clone, which has no `.venv`, so it names the source checkout's; the SCIP cache key covers what that holds.
  With no `.venv`, scip-python reads the packages of the Python it finds on `PATH`, which the key does not cover.
  A path file naming a directory outside the checkout (an editable sibling), or an untracked one inside it (a VCS
  editable in `.venv/src`), adds that directory's `.py`/`.pyi` sources to the key (virtualenvs, `.git` and caches skipped); one naming a directory of the checkout itself (an editable install of the project) is resolved
  to the indexed copy's same directory, first in `extraPaths`. An unreadable path file or directory is a warning, noted in the key.

## Adding a subject

A tool under test is one module in `lib/subjects/`, registered in `lib/subjects/index.ts` and named in
`lib/subjects/names.ts` (the data-only list the scorers use: name, work-dir suffix `-<subject>`, T1/T3 tag
`cg`/`cgr`/`cbm`/`crg`; `names-test.ts` checks the two agree). It exports:

| Export | Contract |
|---|---|
| `name` | The subject name scorers take with `--subject` |
| `defaultBuild()` | The build used when a command is given `default` (a path under the configured `subjects` dir) |
| `index(dir, build, opts)` | Index `dir` in a sandbox (temp HOME, no network where the tool allows it); returns `{ok, status, signal, output, stdout, ms}` |
| `snapshot(dir, {build})` | Export the graph as snapshot v1 (`schema/snapshot.v1.json`, typed as `Snapshot` in `lib/types.ts`): nodes, files, edges with the call site's line and column and the reference as written, unresolved references, capabilities. Guessed edges carry `provenance` (SPEC §4) |
| `version(build)` | The tool's version string (or null), recorded in every manifest |
| `versionInfo(build)` | The same read as `{version, error?}`: when there is no version, `error` says why (the command, its exit status or signal and its stderr tail, or stdout's when stderr is empty; that its `#!` interpreter is missing (or a link to a missing file) when the spawn fails ENOENT on a file that exists and the interpreter does not; or that its output held no version; `lib/subjects/version.ts`). `version()` is `versionInfo().version`; `tools/repro.ts` reads `versionInfo` (#138) |

Then replay the fixtures with `--subject <name>`, run the oracle with `CGQA_SUBJECT=<name>`, and check
that the adapter's hash appears in results (`lib/provenance.ts`). Run `bin/graph-assay conformance --subject <name> <build>`:
the generic checks run for any subject. A count check against the subject's own output is a `STORE`
entry in `lib/conformance.ts`; codegraph and code-graph-rag have one.

## File Descriptions

| File | What it does |
|---|---|
| `tools/shrink.ts` | Phase A of #189: `--check <candidate dir> <expect.json> <ts\|python\|go>` (optional `--build <codegraph.js>`, `--json <file>`) checks three independent conditions on temporary copies: replay's BROKEN verdict, every right edge (calls/instantiates only; other kinds are an error) confirmed by a compiler symbol at a site whose innermost callable on that line is exactly the caller (sites are line-granular, so a nested or same-line function rejects), and valid code (`tsc --noEmit --noCheck false` from the pinned TypeScript (every candidate TS source, overriding file selection, and `skipLibCheck` when the candidate has its own `.d.ts`, while preserving project options; with no TS sources the check config's `files` is empty, so a config that reads no input passes) plus a parse of every JS file whatever the config says (every extension codegraph indexes as JS, any case, nested `node_modules.fixture/` included; acorn 8.19.0 with acorn-jsx 5.3.2, in-process: `.mjs` as a module, `.cjs` as CommonJS, which may not lexically redeclare its wrapper's names, `.js`/`.jsx` as either; tsc runs with `--pretty false` and the check config always sets `files`; Flow, TypeScript syntax in JS, decorators and top-level `new.target` in CommonJS are rejected), `go build ./...` plus `go test -vet=off -run '^$' -exec true ./...` in the root and every nested module (`GOWORK=off`; a module with no packages passes), and `gofmt -e` over every .go file, including ones the go tool ignores (type errors in tag-excluded files stay unchecked), or, for Python, `python3 -I tools/py-check.py` then pinned pyright 1.1.414, where a candidate fails only on a problem the input does not have: optional `--against <input dir>`, without which every problem rejects). Uses `copyFixture`/`scoreFixture` and the codegraph adapter, then `oracle/run.sh` on a committed source copy with fresh work/SCIP/module caches and inherited oracle switches removed. Target files come from SCIP definition documents (Go symbols name packages); chains come from SCIP descriptors. Caller spans come from subject nodes; unknown/local target symbols remain unconfirmed. `right: []` skips the oracle. Compilation also uses `lib/sandbox.ts`, with a temporary HOME. Prints one line per condition; JSON records conditions, total wall milliseconds and exit code. Exit 0 interesting, 1 a condition failed, 2 usage or execution error. Reduction is `tools/reduce.ts`; JVM is refused. TypeScript dependencies must already be supplied in the fixture's install seed; no npm installation is performed. Go module downloads follow `oracle/run.sh`. |
| `tools/reduce.ts` | Phase B of #189: `<input dir> <expect.json> <ts\|python\|go> --out <dir>` (optional `--build <codegraph.js>`, `--max-steps <n>`, default 200) shrinks a candidate while `tools/shrink.ts`'s `checkCandidate` returns exit 0 (for Python, `pythonOptions`: the input's problems, so a candidate is rejected only for a problem the input does not have, and the input itself for the deleted-binding rule; computed at the first check, after the refusals and the log). Refuses an input with a symbolic link where `copyFixture` would copy it (links under what it hides, such as `.git` or a root `node_modules`, are ignored as it ignores them) and an `--out` inside the input (compared as real paths) or not empty. The input must pass first (else exit 2, with only `steps.jsonl` written). Each pass runs ddmin over complements on files (sources not named by the expectation; `expect.json`, module/project files and anything under `node_modules`/`node_modules.fixture` are never removed), then top-level blocks per file (a column-0 line that does not close a bracket starts one; comments, including a column-0 block comment's indented body, blank lines and decorators join the next block, indented and closing lines the previous one; no parser), then single lines, largest file first; passes repeat until one removes nothing. Every candidate is a fresh copy of the input with the state's sources written over it, and the result is written the same way, so `--out` holds exactly the tree the check last accepted, plus `expect.json` (the expectation given) and `steps.jsonl` (step, phase, what, lines, files, exit code, first failing condition, ms); a previous run's root `steps.jsonl` is not copied. A content hash caches verdicts. A check error (exit 2) on a candidate triggers a recheck of the last accepted state (a logged step): if that still passes, the candidate broke the subject or oracle and counts as not interesting; if not, the run stops. What `copyFixture` hides (`fixtureHides`: `.git`, `.env*`, `.codegraph*`, `AGENTS.md`, a root `node_modules`, ...) is left out of candidates and the result. Exit 0 done, 1 step cap hit, 2 usage, refused input (only `steps.jsonl` written, also for any error before the input is accepted), a failed recheck or any other error after the precheck (the best result so far is still written). |
| `tools/py-check.py` | The first half of the Python compile condition of `tools/shrink.ts --check` (#221), run with `-I` by the sandbox's interpreter (the image's 3.12 under docker, the host's `python3` otherwise; 3.12 or later, the version pyright checks, else exit 125, an execution error). Per file `compile()`, the call py_compile makes (any failure, including source too deep to parse, exits 1 and rejects). Then two import-time failures pyright accepts, one `<file>:<line>: <problem>` line each, exit 0: a name bound only inside functions through `global` that module-level code reads or another candidate module imports, and `from . import x` in a package's `__init__.py` (or by the package's own name) when x is no submodule (source, stub, native module or directory) and nothing else binds it. With `--input <dir>` (the fixture the candidate was reduced from, copied into the work dir), also every binding the reduction deleted that the candidate still references (`deleted_bindings`): a read in that scope or a nested one; for module and class names an import of it (a bare relative `from . import x` included), a read in a file that star-imports the module, an attribute of that name or an identical string; a deleted module still imported; a deleted star import or special-name binding (`__getattr__`, `__all__`). The reducer only deletes, so this holds whatever pyright cannot see: an unreachable `TYPE_CHECKING` or version branch, an ignore comment, a stub beside the module, a `__getattr__`, an import pyright cannot resolve. A reassignment deleted while the name is still read is rejected though valid (less reduction). Not seen: a deleted class attribute whose name another class or module still binds (an attribute read is not tied to its class), a deleted call that binds names at run time, two modules with the same last name. Files under `node_modules`, `node_modules.fixture`, `.git` and `.codegraph`, and files that do not parse, are not scanned. The second half is pyright (`tools/shrink.ts`): Python 3.12 on Linux with an empty environment, so the host's site-packages never decide an import; rules `reportUndefinedVariable`, `reportPossiblyUnboundVariable`, `reportUnboundVariable`, `reportMissingImports`, `reportUnsupportedDunderAll`, and of `reportAttributeAccessIssue` only unknown import names, unknown module attributes and attributes a class does not define. Problems are keyed by file and message without line numbers and compared as a multiset against `CheckOptions.pyBaseline` (`pythonBaseline` of the input, from `tools/reduce.ts` or `--against`, which also set `pyInput`). Valid code pyright still reports (names under `except NameError`, a `PY2` flag, paths from the project's own pyright or pytest config) passes when the input has the same problem. |
| `tools/reduce-test.ts` | Hermetic reducer tests with an injected check: ddmin, block splitting for Go, Python and JSDoc, pinned files, a padded TS candidate reduced to its interesting lines, the input left untouched, cache hits, the step cap, refusal of an uninteresting input (only the log written), a non-empty `--out`, an `--out` inside the input and inputs with symbolic links, a check error stopping the run with the best result written, a candidate-caused check error counted as not interesting after a recheck, a check error on the input writing only the log, any other error writing the best result, hidden files kept out of candidates and output, links under hidden paths ignored, a `..x` or linked `--out` refused, nested installs kept in the output, a previous `steps.jsonl` not copied over the new log, a file removed whole once a later pass frees it, and the CLI. |
| `tools/shrink-test.ts` | Hermetic shrinker gate tests with injected subject/oracle/compile runners: each condition failing alone, GUESSED, caller boundaries and file, exact compiler target chain/file/line, inverse and forward records, all right edges, empty-right skip, tool errors, measured TS/Python/Go symbol formats, CLI usage, output and JSON. Pinned-compiler regression cases also reject invalid TypeScript hidden by files/include/exclude or inherited noCheck, and preserve inherited target options; same-line and nested callers, unsupported right-edge kinds, invalid JavaScript (syntax and early errors, ESM `.js` with no package type, errors beside JSX) beside the valid forms the review found (`@ts-check`, legacy octal, ESM under `"type": "commonjs"`, top-level `return` in CommonJS), (with `go` on PATH) invalid Go test, external-test and tag-excluded files, and Python candidates (on the image's and the host's interpreter) whose deletions broke a name or import, each checked against its input's baseline, beside valid code pyright reports only without one. Discovered by `graph-assay check`; real indexer runs stay outside it. |
| `oracle/oracle.ts` | Reads `scip print --json` output and codegraph's DB (non-heuristic `calls`/`instantiates` edges). It joins them per call site and prints bucket counts, with every disagreement (grouped by cause) in an optional JSON file. The file is the command line only: it turns argv and `ORACLE_*` into options and runs one of the tracks below (#7). |
| `oracle/context.ts` | `optionsFromEnv` (argv and `ORACLE_*` as typed options) and `createContext`: loads the SCIP index and the subject's snapshot and holds what every track shares (definitions and references, source lines, the `on(rule)` switch, skip counts, the coverage waterfall). Nothing runs at import time. |
| `oracle/forward.ts`, `oracle/missing.ts` | The forward check (verdicts and refinements, per subject edge) and the missing check (`ORACLE_MODE=missing`, per SCIP call-site reference). Each returns a tally for `report.ts`; `missing.ts` also runs the function-pair track. |
| `oracle/go-types.ts` | Go types read from source for `skip-composite-literal`: the type expressions of composite literals, the signatures' spans, and where named types are declared. |
| `oracle/ts-ast.ts`, `oracle/ts-ast-test.ts` | What a TS/JS local's definition binds (a callable, a `require`/dynamic `import`, or other), read from the file's syntax tree with the `typescript` package scip-typescript runs on: the oracle tools install's copy, else the repo's pinned dev copy (the same version). Used by `nested-callable` and `local-module-alias-binding`; Go and Python definitions keep their line patterns. It keeps the 16 most recently used trees. `ts-ast-test.ts` checks it on in-memory sources: quoted, private and `.bind` names, `module.require`, a byte order mark, and positions the source does not hold. |
| `oracle/pairs.ts`, `oracle/braces.ts` | The SPEC §3 function-pair track, and the brace matching that gives it caller ranges where SCIP records no `enclosing_range` (Go/JVM methods, TS/JS `function` expressions). |
| `oracle/report.ts`, `oracle/symbols.ts` | `out.json` and stdout from a tally (grouping, `ORACLE_REDACT`, `ORACLE_SHOW`), and the pure SCIP symbol helpers (`scipKind`, `defName`, `rangeOf`, ...). |
| `oracle/tracks-test.ts` | Drives self-test cases through `createContext` and the tracks in-process, with no child process, and switches a rule off through the options. Part of `graph-assay check`. |
| `oracle/scip-python.sh` | Indexes a Python repo with scip-python (see above). Needs `--project-version`, without which scip-python crashes on some modules. The indexer runs sandboxed (`oracle/sandboxed.ts`), reading the copy, the `.venv`, the directories its path files name (and their real paths), and the first `pip3`/`pip` and `python3`/`python` on PATH, which scip-python asks for the installed packages, with their interpreter's `sys.prefix`, `sys.base_prefix` and user site-packages as it reports them. |
| `oracle/sandboxed.ts`, `oracle/sandboxed-test.ts` | `[--ro P]... [--ro-extra P]... [--rw P]... [--overlay P]... [--env K=V]... [--memory 16g] [--nice] -- /abs/exe args`: runs one SCIP indexer isolated (#8): bubblewrap over the host filesystem read-only with `$HOME`, `/tmp` and `/run` empty but for the given paths, no network, own PID and IPC namespaces; else `unshare -rn`; else none, with a warning (`GRAPH_ASSAY_INDEX_ISOLATION`). The pattern is modelbench's `bench/review/sandbox.py`. A path that is, or leads through a link to, `$HOME`, `/tmp` or one of their ancestors, or lies under `/run`, `/proc`, `/dev` or `/sys`, is never bound back; `--ro-extra` (what a `node_modules` link or a path file names) is also refused in a dot-dir directly under `$HOME`; each path left out is logged. A link is bound at its real path; each given path is walked as the kernel walks it, and every hidden link met on the way (links inside link targets too) is made again as a link (`--symlink`), so the path, and `..` through a link, resolve as on the host. The bwrap probe runs the real sandbox's flags. `--memory` runs it in a `systemd-run --user` scope (MemoryMax, no swap) where that works; the indexer does not get the session bus address. The indexer sees PATH, HOME, locale and TZ plus each `--env`; it exits with the indexer's status, and the backend used goes to stderr, so `scip.log` records it. `oracle/run.sh` prints the isolation line to the terminal and runs scip-typescript (reading the source checkout and every hop of the untracked `node_modules` links that lead outside it, so workspace, `file:` and `npm link` packages resolve; which writes nothing into the copy: a project with no tsconfig gets `oracle/ts-infer.ts`'s from the host, removed after indexing) and scip-go through it into a fresh `$w/scip-out` and takes only a plain file from there; scip-go runs after `go mod download` has filled `ORACLE_GOMODCACHE` on the host with the toolchain go.mod asks for (skipped for a vendored repo or a go file tracked as a link; a failure only warns), the go files put back as committed (`GOPROXY=off`, `GOTOOLCHAIN=local` and that toolchain inside); scip-java's build output passes the same plain-file check;  The test pins the parsing, the bwrap mounts, the environment and status passed through, that each indexer invocation goes through it, scip-java's hardening flags and digest pin, and, where bwrap runs, that a real run sees no network, no bus and an empty `$HOME` and `/run`. |
| `oracle/go-outside.ts` | `node oracle/go-outside.ts <repo>` prints the first directory outside the repository a Go workspace would read: a go.work `use`, or a local `replace` in go.work, the root go.mod or a used module's go.mod. It reads the files as text and strictly: only plain one-line directives and blocks (no quotes, backslashes or control characters before a comment, `=>` standing alone, use and replace words in `[A-Za-z0-9._~+-/@:]`); any other line, a link loop or an unreadable path counts as outside, so a spelling go might read differently fails closed. It runs no go command, so no toolchain a go.mod names is fetched, and resolves each path once. What it prints is printable ASCII. `oracle/run.sh` downloads no modules on the host when it prints one, and sets `GOWORK` for the host go commands and scip-go: empty when the repository has a go.work (go finds that one), `off` otherwise (#122). Tested in `oracle/sandboxed-test.ts`. |
| `oracle/oracle.ts` (`ORACLE_MODE=missing`) | The inverse check: every SCIP reference at a call site (`name(`, `new name`) to a project symbol needs a `calls`/`instantiates` edge from that line to a node holding the definition. Buckets are `missing\|cause\|language\|SCIP kind[@decl][>target node kind]`; see "Missing-edge causes". |
| `oracle/site.ts` (`graph-assay site`) | `<name \| work dir> <file:line> [called name] [--subject s\|all] [--no-scip]`: one call site from a finished work dir (`ORACLE_ALLSITES=1`), per subject: the forward and missing records with each bucket's meaning (`MEANING`), the subject's `calls`/`instantiates` edges on the line, SCIP's definition(s) with their source lines (from the cached index), the skip counts when there is no record, and the `run.sh` command that re-runs the repo. Runs nothing. `oracle/site-test.ts` pins the core (part of `graph-assay check`). |
| `package.json`, `package-lock.json`, `tsconfig.json` | Development tooling only (the runtime has no npm dependencies): `typescript` and `@types/node`, pinned exactly. `tsconfig.json` type-checks the TypeScript scripts: `lib/**/*.ts`, oracle/'s own (`oracle/*.ts`, `oracle/test/*.ts`; never a case's sources), `bench/`, `metamorphic/`, `benchmarks/`, `differential/`, `labels/`, `tools/` (with `tools/triage/`) and `fixtures/replay.mts` (`noEmit`, not yet `strict`; `erasableSyntaxOnly`, so nothing Node's type stripping cannot run, such as `enum`; `verbatimModuleSyntax`, so type-only imports say `import type`). `graph-assay check` runs it through `lib/typecheck.ts` and fails when `node_modules` is missing or does not match the lockfile. Not part of the Docker context. `lib/`, `oracle/`, `bench/`, `metamorphic/`, `benchmarks/`, `differential/`, `labels/` and `tools/` run as TypeScript with no build step: Node strips the types (#14), and a `package.json` in each marks it as ES modules. `fixtures/replay.mts` takes the `.mts` extension instead, so no marker sits over the fixture sources. |
| `lib/types.ts`, `lib/package.json` | The snapshot and expectation contracts (`schema/snapshot.v1.json`, `schema/expect.v1.json`) as TypeScript types, written once; `lib/snapshot.ts`, `lib/expect.ts` and both adapters import them, and the validators check the same shapes at runtime. `lib/package.json` marks `lib/` as ES modules for Node and tsc, scoped to `lib/` so `.js` test sources elsewhere keep their module type. |
| `lib/typecheck.ts`, `lib/typecheck-test.ts` | The type check `check` runs last: takes only strictness options and `--pretty false` as extra tsc flags (case-insensitive, enforced in `runTsc`), refuses a missing or stale install (versions against `package-lock.json`), runs `tsc -p . --noEmit` and prints every diagnostic, then one verdict line (type and config errors counted apart; a failure with no diagnostics, or a run cut short, says so). `npm run typecheck` runs it alone, guards included. |
| `lib/main.ts` | `isMain(import.meta.url)`: the main-module check every CLI uses, robust to spaces, `%` and symlinks in the checkout path. |
| `lib/adapter-test.ts`, `lib/test/adapters/` | Adapter mapping against frozen indexes (a codegraph DB, a code-graph-rag export and codebase-memory-mcp and code-review-graph nodes-and-edges extracts of one small Python file; for codebase-memory-mcp also `codebase-memory-mcp-file-only/{go,java,py}`, stores cbm 0.12.1 wrote for files with only a File node, `go-fold` (a Go function folded with a method), `go-parent` (a folded method whose only owner edge is the absorbed one's), `go-buildtags` (a type declared in two build-tagged files), `poly-fold` (a Go struct cbm folded into a same-qname Python class), `ts-fold` (a class folded across same-stem `.js`/`.ts` and `.ts`/`.tsx`) and `ts-ns` (TypeScript namespaces, which cbm stores as Modules not named by their file's path); `tsconfig.json` leaves these inputs out of the type-check) and committed golden snapshots (`--update` rewrites them after a deliberate change), plus sandbox probes for codegraph, codebase-memory-mcp and code-review-graph: an index process sees no caller variables, a private HOME (and, for cbm, a private cache and a root confined to the repo) and, where `unshare` works, no network interface. |
| `lib/snapshot-test.ts`, `benchmarks/pycg-test.ts` | The validator enforces every field the snapshot schema requires (mutation: delete each, expect a problem); the PyCG scorer against fabricated snippets and a stub subject (hits, guess-only, extras, failed index). |
| `lib/cli-test.ts`, `metamorphic/relations-test.ts`, `labels/data-scan-test.ts` | CLI regressions (spaced paths, exit codes on bad input, empty-graph verdicts, the gate's `incomplete` flag, the labelling gate); the relations' source transforms; and the leak scan of committed labelling files. `check` runs every tracked `*-test.mjs` and every `*-test.ts` among the TypeScript scripts (`tsconfig.json`'s `include`: `lib/` apart from the frozen adapter inputs in `lib/test/adapters/`, oracle/'s own, `bench/`, `metamorphic/`, `benchmarks/`, `differential/`, `labels/`, `tools/` with `tools/triage/`; elsewhere a `.ts` is an indexed test source, not a script). An `sk-` key is 20 or more body characters with a run of 16 or more letters and digits holding both, whatever its prefix (`proj`, `None`, `or-v1`), so a hyphenated, camelCase or dated name is not a key; candidates are matched once per line and judged in code, so a long line scans in linear time. |
| `oracle/baseline.ts` | `save` collects one build's results (oracle forward + missing buckets and group signatures per repo, fixture verdicts, PyCG, metamorphic) into `baseline.json`; `diff` prints every change and an effect-size verdict (SPEC §9). `--fail-on-regression` exits 1 for regression, 2 on diff errors; `--fail-on-incomplete` also exits 1 when something measured on the old build errored or is missing on the new one (`incomplete` in the gate result); `--json gate.json` saves the gate result. |
| `lib/scores.ts`, `lib/scores-test.ts` | Shared T2 bucket counts, the per-key SPEC §5 classes `forwardClass` and `missingCause` (`differential/scored.ts`), and pure `gate(old, next)`; hermetic threshold and baseline CLI tests in `graph-assay check`. |
| `lib/sandbox.ts`, `lib/sandbox-test.ts`, `docker/sandbox.Dockerfile` | How every adapter's index process is isolated. `unshare -rn` (no network) where unprivileged user namespaces work; else, once `tools/setup.sh` has built `graph-assay-sandbox:1` (Ubuntu 24.04 by digest, python3.12, git and coreutils from snapshot.ubuntu.com at one date), a throwaway container: `--network none`, `--cap-drop ALL`, `no-new-privileges`, read-only root, the caller's uid, an inner `timeout` so it ends even if the caller dies, and bind mounts (`--mount`, which refuses a missing source) of the indexed dir and the subject's install and executable read-only, and the sandbox HOME and the subject's own output dir (codegraph `.codegraph`, code-graph-rag `.graph-assay`, code-review-graph `.code-review-graph`, the marker it makes in a repo with no `.git`; codebase-memory-mcp writes only under HOME; the host writes the cbm and crg `.graph-assay` extracts) read-write, made on the host first by `outputDir()` (a link or file the repository tracks there is removed, never its target; emptied for an index; only where the run will be isolated) and mounted after the repo; a rw dir whose real parent lies inside a ro mount must be a plain directory, and one place mounted both ro and rw is refused, each at the given path and at its real path; `--pull never`, so a missing image is never fetched by name; else none (network access), with a warning. The subject's environment goes by name (`--env K`), not on the docker command line; a TMPDIR outside the mounts moves under the sandbox HOME; every docker call uses the caller's `DOCKER_*` settings. Every hop of a venv's `bin/python3` link chain must exist in the image: inside the venv, `/usr/bin/python3.12` itself, or under a `GRAPH_ASSAY_SANDBOX_RO` prefix (`/usr/bin/python3` resolves on the host but is missing in the image). After the run each adapter `vet()`s the trees the tool could write (its output dir, its store under the sandbox HOME): any link, FIFO, socket or device fails the index before the host opens anything there (SQLite would also open `-wal`/`-shm`/`-journal` files beside a database), and `confined()` still refuses a path out of the repo. `require` (code-graph-rag) fails instead of running unisolated. The test stubs `docker` for the plan, the daemon settings and the timeout cleanup, and, where the image is built, runs real containers: only loopback, no host file outside the mounts, a repo reached through a symlink, a read-only repo and `.git` with a writable output dir inside. A tree `vet()` cannot read (too deep, mode 000) is a failed index, and `remove()` (also used by every caller that deletes a work copy, and `chmod -R` before `oracle/run.sh`'s `rm -rf`) clears a tree the tool left unreadable or too deep. `lib/adapter-test.ts` checks each adapter's mounts against a stub docker and, under docker, that a stand-in tool cannot plant `core.fsmonitor` or a link in the repo. Under `unshare` and `none` a Node relay (`lib/sandbox-relay.ts`) in the caller's process group runs the command in its own group and bounds it (SIGTERM to the group at the deadline, SIGKILL 10 s later); it passes INT, TERM, HUP and QUIT on as SIGTERM (one arriving before the command starts is held), so a terminal Ctrl-C reaches the tool and not only node, and returns the command's exact exit code or signal on fd 3 (a timeout as the signal it sent; a missing executable as a spawn error; a run spawnSync stops, past `maxBuffer` or its backstop, as a signal, never status 0). When the command's leader exits, the rest of its process group gets SIGKILL. The relay runs without the command's `NODE_*` variables and passes the command its environment unchanged. `nice` applies with or without a bound. Known limits: the command runs in its own session, so it has no controlling terminal; a worker that leaves the process group (`setsid`) outlives it, and with no bound (`timeoutMs` 0) the relay is not used, so a worker the leader leaves behind is not killed (the adapters always set a bound); the relay's few-byte result counts toward `maxBuffer`; Node cannot name a real-time signal (34-64), so a command killed by one reads as exit 0. |
| `lib/provenance.ts` | `adapterHash` hashes adapter/shared implementation bytes without Git or installation paths. `recordedAdapterHash` preserves legacy unknown provenance. Snapshots, measurement JSON and manifests carry `adapterSha256`; baseline/table inputs retain their original hashes. |
| `lib/fixture-install.ts`, `lib/fixture-install-test.ts` | A fixture whose bug depends on installed packages commits them as `node_modules.fixture/` at its root (no ignore file or copy filter drops that name). `copySeed` is how every script copies a fixture or seed for a subject to index: for a fixture (a dir holding `expect.json`) it skips a stray `node_modules/` and renames `node_modules.fixture/` to `node_modules/`; any other tree is copied as it is. `copyRepo` is the differs' copy (`differential/builds.ts`, `shadow.ts`, `modes.ts`): `copySeed` minus `.codegraph/`, with `node_modules/` kept (codegraph resolves imports against installed packages) and links copied as written, so an install's relative links lead into the copy, which is all the container sandbox mounts. The labeller's copy (`labels/questions.ts`) hides both, as `labels/protocol.json` says. The test fails if a script (any `.mjs`, and the TypeScript scripts in `tsconfig.json`'s `include` apart from `fixtures/`) copies with `fs.cpSync` outside a short exempt list. |
| `lib/readme-counts-test.ts` | README's Status fixture counts match `fixtures/`: codegraph repros in `oracle-candidates/`, how many name an upstream issue or PR (`expect.json` `issue`) and how many distinct, the code-graph-rag and codebase-memory-mcp counts, and code-review-graph's "none yet". A fixture is a committed `fixtures/<set>/<name>/expect.json` (`git ls-files`; one level, as `fixtures/replay.mts` reads them); `issue` 0 or null names none. Fails when README's sentence changes form. Part of `graph-assay check` (discovered as a `-test.ts`). |
| `lib/fixture.ts`, `lib/anti-gaming-test.ts` | Isolated source copies (`fixtureHides` says what a copy leaves out; `tools/reduce.ts` uses it too), unchanged fixture scoring and marker-leak detection. `scoreFixture` turns FIXED into CHANGED when a fixture's caller is not in the graph, and, for a decoy (`"decoy": true`), when no edge matches its `wrong` edge but its caller (hasCaller's rule) has a guessed edge of that kind to a node whose name ends like the target's (`title` for `Dashboard.title`), outside the caller's span unless the caller is a file: a renamed or moved target (#217, SPEC §9 T1). Only guesses count, so a correct asserted edge to a same-named node never trips it. One caller rule (#34): a node in `fromFile` when set whose name matches `from` as an edge source would (`chainMatch`), in its guard mode (`file`): a segment holding a `/` keeps its parentheses and drops only when it is the node's own file. A file node counts only when its file produced a definition or an edge. Replay `--canary` repeats under an anonymous directory with appended marker comments; `canaries` records PASS/FAIL/ERROR separately. Hermetic hash, isolation, CLI and propagation checks run in `graph-assay check` (SPEC §11). |
| `oracle/test/run.ts` | Oracle self-tests: each case under `oracle/test/` holds sources, `case.json` (per-site expected bucket, or `absent` for a skipped site; `pairs` / `pairCounts` for the function-pair track) and frozen inputs (`snapshot.json` = the subject's graph as snapshot v1, `index.scip.json` = decoded SCIP), so the tests pin the oracle rather than codegraph's current behavior. `--mutate` disables each `on('<rule>')` in the modules `oracle.ts` imports (found by `oracle/test/rules.ts`) in turn and fails if any rule's removal breaks no test; `--dump` prints every site's bucket. `ORACLE_DISABLE` and `ORACLE_ALLSITES=1` are the oracle switches it uses. |
| `oracle/ts-cover.ts` | Writes the TS/JS oracle's covering project for a repo with a root `tsconfig.json`: it sits at the repo root (so the repo's `types` resolve), extends that tsconfig and lists every tracked TS/JS file, so the oracle indexes test folders the repo's include leaves out (SPEC §7). `oracle/ts-cover-test.ts` pins it. |
| `oracle/ts-infer.ts`, `oracle/ts-infer-test.ts` | Writes the `tsconfig.json` the TS/JS oracle indexes a repo (or project dir) with no tsconfig / jsconfig through: `{"compilerOptions":{"allowJs":true}}`, no `checkJs`, no other option, created exclusively (`wx`, so never over or through an existing path or link; given the repository copy it refuses a project dir that is a link or resolves outside it, since it writes on the host) and removed by `oracle/run.sh` after indexing, which infers only for directory projects and names the inferred config in the SCIP cache key (`inferred-allowjs-1`). It replaces scip-typescript's `--infer-tsconfig`, which writes that same config only when the directory holds no `.ts`/`.tsx` file and `{}` as soon as it holds one (an `index.d.ts`, a `test/types/*.tst.ts`): then no `.js` file was indexed, every `.js` call site was `outside-scip` and only the `.ts` sites were scored (#149). A JS-only project gets byte for byte the index it had. `oracle/test/ts-infer-allowjs` (no tsconfig, a `.d.ts` and two `.js` files) is a regression pin on a frozen index: `regen.ts` made it through this project, and it fails if that index is regenerated with `--infer-tsconfig` (every `.js` site `outside-scip`); it does not run the indexer, so it passes on a tree without the fix. `oracle/ts-infer-test.ts` pins the config, the refusals and that `run.sh` calls `ts-infer.ts` and no longer passes `--infer-tsconfig`. |
| `oracle/mask.ts`, `oracle/mask-test.ts` | `node oracle/mask.ts <repo>` (SPEC §11, #169): removes every measured tool's private config files from a clone, at any depth, from the worktree and the index with `git rm` (no commit, so HEAD and the recorded sha stay): `codegraph.json`; `.cgrignore`, `.cgr.toml` and code-graph-rag's `.cgr-*` state files; `.code-review-graphignore`, `.code-review-graph.db` (and `-wal`, `-shm`), `.code-review-graph-managed.json`, `.code-review-graph/`; `.cbmignore`, `.codebase-memory.json`, `.codebase-memory/`; names match case-insensitively, and a symlink named like a listed directory goes too. Prints each removed path as a JSON string per line. `oracle/run.sh` runs it after the clone and before any index, for every subject, writes the list to the work dir's `masked.txt`, logs `masked: N tool config file(s)`, and adds `masked-<hash of the list>` to the SCIP cache key when it is not empty. The Python venv check lists the commit's files with `ls-tree HEAD`, so a removed file is not taken for one the commit lacks. Ecosystem manifests and `.gitignore` stay. |
| `answers/` | The answer track's preregistered procedure (#135 §4), frozen by sha256 in `answers/PREREGISTRATION.md` before the v4 held-out run: `oracle-dump.ts` + `pairs-full.ts` dump a repo's full SPEC §3 oracle pair sets; `sample.ts <corpus> <oracle description> <out> <dump>...` draws the question sample (language x oracle caller count, seed 135, 6 per stratum; records its own sha256); `index.ts` indexes repos per subject through the sandboxed adapters from a masked copy (SPEC §11); `ask.ts` asks who-calls / what-calls through each tool's CLI. `sample-test.ts` pins the rule and the hashes. Not run by the reproduction. |
| `oracle/test/regen.ts` | Rebuilds a case's `snapshot.json` and `index.scip.json` from its sources with a given codegraph build and the SCIP tools. Run it after editing a case, then re-check the expectations. |
| `metamorphic/run.ts`, `metamorphic/relations.ts` | Runs shared source-derived `decoy`, `shift` and full-snapshot `repeat` checks for either subject; every result records a challenge fingerprint and validated applicability. Decoy/shift compare edge multisets by spans; repeat uses modes' canonical graph and raw payload hash. Exit 1 on differences, 2 on execution errors. `fixtures` selects every oracle-candidate seed; `META_SHOW=N` limits details. |
| `differential/modes.ts` | Copies each dir once per mode (`copyRepo`), indexes it through the adapter with that mode's switches, and compares the snapshot with `base` (WASM, codegraph defaults): `IDENTICAL` (same bytes, ids and row order included), `SAME-GRAPH` (same multisets of files, nodes by kind, file and span, node names, edges keyed by their endpoints' spans with every other column, and unresolved refs, so a rename is one `names` difference rather than moved edges, SPEC §2; ids or order differ), `DIFFER` (prints up to 5 differing entries per category), `FAILED` (the run failed; a failure, never missing data). Modes: `repeat`, `native` (`CODEGRAPH_KERNEL=1`), `parse1`/`parse4` (`CODEGRAPH_PARSE_WORKERS`), `resolve-pool` (`CODEGRAPH_PARALLEL_RESOLVE_MIN=0`, `CODEGRAPH_RESOLVE_WORKERS=4`; below 150k refs the pool is otherwise off, so `no-parallel-resolve` equals `base` on small repos), `no-parallel-resolve`, `no-store-worker`, `no-fast-init`, `reindex` (`init` then `index`), `sync-from-empty` (`init` an empty dir, copy the files in, `sync`). `--modes a,b` picks some; `--json out` keeps every result. Exit 1 on any `DIFFER` or `FAILED`. |
| `differential/builds.ts` | `--fetch <dest> [corpus] [split]` clones the corpus (`corpus/v1.txt`, dev split unless `all`) at its pins (shallow, reused when already there). Otherwise indexes a fresh copy of each dir (`copyRepo`, `lib/fixture-install.ts`; `--fetch` installs nothing) with two builds and compares them the way `modes.ts` does (canonical multisets): `SAME`, `DIFFER` (−/+ counts per category, `--show N` entries each), `FAILED`. `--md` writes the summary table; `--json` keeps everything. It counts repeated edges and compares every column. Exit 1 on any `DIFFER` or `FAILED`. |
| `.github/workflows/edgediff.yml` | `workflow_dispatch` with a `repo` (default `colbymchenry/codegraph`) and a PR number there (merge base vs head), or two full commits. Builds both with `tools/build-codegraph.sh`, in each diff job and not cached (a cached build could hold what code that ran unsandboxed after it wrote, and a later run would trust it, #200; `lib/manifest-test.ts` allows only the oracle tools' cache, saved before any step that builds or runs a subject), runs `builds.ts` on the pinned repos, appends the table to the job summary and uploads `edgediff.md` / `.json`. `DIFFER` passes; a repo that failed to index fails the job. A PR touching this pipeline runs it once on 60b0d7a9 → f72c9d2e as a self-test. A PR whose head lives in another fork is not fetched (`build-codegraph.sh` fetches origin's branches only). A `commits` job resolves the pair once for both jobs. The `scored` job (#191 step 3) installs the pinned oracle tools (`tools/setup-oracle-tools.sh`, Go 1.27.2) and runs `differential/scored-builds.ts` on the same pair and repos: one SCIP index per repo pin, shared by the two builds within the run, so the head side indexes only codegraph. Nothing is saved to a cache after upstream code has run (a codegraph commit's npm scripts and its unsandboxed index): the oracle tools are restored, installed and saved first, the builds are not cached, and the SCIP indexes are not kept across runs. A status of 0 or 1 without a report (Node failing before the script ran) fails the job. The scored markdown goes to the summary; the JSON, per-repo logs, `times.json` and both manifests to the artifact. Exit 1 (a regression) passes, exit 2 (incomplete, refused or an error) fails the job. The path filter covers both jobs' files (`lib/manifest-test.ts`). |
| `differential/scored-builds.ts`, `differential/scored-builds-test.ts` | The scored job's runner: for each corpus row of a split (default v1 dev), clones from `builds.ts --fetch`, npm rows set up from `docker/<name>-package-lock.json` (`npm ci --ignore-scripts`), then `oracle/run.sh` once per build (`CODEGRAPH_BUILD`) into `<out>/base/work` and `<out>/head/work` with one `ORACLE_SCIP_CACHE` (`--scip-cache` for a lasting one) and the oracle switches tools/repro.ts drops, plus `ORACLE_SUBJECT_FAILED`, removed from the environment. For an npm row it refuses a lock the clone tracks (or a git that cannot say), and removes the untracked lock and `node_modules` afterwards, even ones an interrupted run left. A step's exit code, signal or spawn error is named in the failure and the log; no step has a limit of its own (the workflow step's `timeout-minutes: 60` ends a hang, and `times.json`, written after each repo, names it). Each side gets a manifest: `status` `complete` only when `run.sh` exited 0 on every repo (else `failed` with the repos), SCIP tool versions (`lib/manifest.ts` `tools()`), repo pins and the oracle code's hashes (`oracleCode()`), so `scored.ts`'s checks apply. Then it compares the two sides and prints the scored markdown with the oracle's wall time per side and repo; exit codes are `scored.ts`'s. Refuses before running: a missing clone, a clone not at its corpus pin, a language or setup it has no runner for, an npm row without its lock, a non-empty `--out`. |
| `.github/workflows/fixture-watch.yml`, `tools/fixture-watch.ts` | Daily (and `workflow_dispatch`): when upstream codegraph `main` has moved past the commit recorded on the `watch-state` branch, builds both commits and replays every oracle-candidate fixture on each with the current checkout, so both sides are scored by the same graph-assay code (fixtures, scoring, build script, Node) and a graph-assay change never passes for an upstream one. Changed fixtures are rerun on both commits; a change a rerun does not repeat is `unstable`. It comments on this repo's open issue labelled `fixture-watch` with a table and a ready-to-paste draft per upstream issue (fixed: a confirmation; regression; wrong edges changed: a dated body edit line). No change, no comment; the first run records a baseline. The stored state is the commit to compare with next time and the fixtures erroring on it: a change where either commit errored is never rerun or drafted, only listed (issue, new verdict) for a person to check: an ERROR on the new commit is listed unless the fixture is on the list and errors on the previous commit too, and a verdict after an ERROR is listed as "has a verdict again" or "the previous commit errored when re-scored". An unstable change is listed once and not re-checked later. There is no build cache: both commits are built in the job (about 40 s each), so nothing is saved to a cache after upstream code has run (#202; `lib/manifest-test.ts` pins zero caches across `fixture-watch.yml` and `pr-watch.yml`). The comment stays under GitHub's size limit (drafts, then rows, are left out with a note); the report job's summary has the whole report. An upstream issue that cannot be read shows as `state unknown` and gets no draft, since it may be a PR; a line under the table names each such change, since a later run will not draft it. A fixture may name an upstream PR instead of an issue (for example `m1-py-super` or `pr-2754`): its row says `PR, open`, `PR, merged` or `PR, closed unmerged`, and it gets no draft, since a draft is a comment for an issue thread (#91). Two jobs: `replay` runs upstream code with a read-only token and must produce both reruns whenever something changed; `report` runs only this repo's code with the write token, takes only the replay results from the artifact, re-reads the stored state and refuses it unless it is the one recorded for the commit the replay compared against (a baseline refuses any). Nothing is posted to codegraph; drafts are posted by hand. A PR touching the watch (path list pinned by `lib/manifest-test.ts`) dry-runs 461a5d87 → 73c6cff6 into the job summary; so does a dispatch with `old`. `tools/fixture-watch-test.ts` pins the diff, the state, the drafts and the workflow's hand-offs. GitHub disables a scheduled workflow after 60 days without repository activity. |
| `action.yml`, `tools/maintainer-action.ts`, `tools/maintainer-action-test.ts` | The maintainer Action (a composite action, not yet tagged or listed). Inputs `build` and `base-build` (built entry points; the caller's workflow builds them), `subject`, `fixture-set` (a name under `fixtures/`, default the subject's own: `oracle-candidates`, `cgr-candidates`, `cbm-candidates`), `fail-on` (`none` default, or a comma list of `regressions` and `decoys`, checked by `failOnClasses`). It sets up no Node and uses no other action: it runs on the caller's `node` (the one that built both sides, so a native addon loads), and its one step exits 2 before replaying when that Node is outside package.json's engines (`>=22.18.0 <23 \|\| >=23.6.0 <25`). The script replays the whole set on the merge base and on the PR build with `fixtures/replay.mts` (no scorer of its own), refuses a set with no fixture and any replay (initial or rerun) that did not score every requested fixture, and exits 2 ("could not compare") when either build still errors on every fixture after error reruns. A fixture erroring on both builds is rerun on both, and one erroring only on the merge base is rerun there; the rerun's verdicts are used, so one that indexes again is compared as usual (a merge base that timed out once cannot hide a regression), and one that errors on both again is listed as not compared and fails nothing. It then reruns the fixtures whose verdict or wrong edges changed on both builds (`rerunNames`, as the PR watch does) and the fixtures the merge base scored that error on the PR build on the PR build (unless already rerun as both-error), classifies with the fixture watch's `diff`, and appends a table (every fixture, verdict on both builds, changed first; PR-build detail as inline code) and the totals to `$GITHUB_STEP_SUMMARY`, writing as it goes so a job timeout leaves what finished. When either build still errors on every fixture after those reruns, `fail-on` reads `not compared`, no row is called a regression, and the step exits 2; every exit-2 path writes its reason to the summary once. A regression (`isRegression`): FIXED on the merge base and BROKEN, GUESSED, CHANGED or ERROR on the PR build unless its rerun there is FIXED (so an unstable change counts), or any merge-base verdict and ERROR on the PR build twice; a decoy hit is not one. A decoy hit (`isDecoyHit`, #216): a decoy fixture (its checkout expect.json has `"decoy": true`) FIXED on the merge base and BROKEN, GUESSED, or CHANGED by a relink (detail `DECOY_RELINKED` from `lib/fixture.ts`; a decoy whose caller left the graph is a regression; when the two replays of the PR build split between a hit and a lost caller it counts as both, #231) on the PR build unless its rerun there is FIXED; labelled `decoy hit` (`DECOY HIT` when it fails the run) and counted on its own in the totals. Exit 1 when a change of a class `fail-on` names is found. No token is read (the job needs `contents: read`) and nothing is posted; the replay's environment is an allow-list (`PATH`, `HOME`, locale, `TZ`, `TMPDIR`, `TERM`, `NODE_OPTIONS`, `XDG_CACHE_HOME`/`XDG_CONFIG_HOME`, `DOCKER_*` (as `lib/sandbox.ts` forwards it), and `GRAPH_ASSAY_*`, `CODEGRAPH_*`, `CGQA_*`, `CBM_*`, `CRG_*`), less any name like a token, secret, pass(word), `PW`, credential, auth or key and any value carrying URL credentials (any userinfo on a non-`ssh` scheme, or a password on `ssh://`; `ssh://user@host` is kept), whose name is printed to stderr. A failed replay's output (the PR build's) reaches the summary as inline code only. Without `GITHUB_STEP_SUMMARY` the step prints the summary. The script runs `main` when its real path is the one Node loaded, so a symlinked action path runs it too. There is no container, unlike the PR watch: the builds are the caller's own, already run by the caller's workflow, and a fork's pull request runs with a read-only token under `pull_request`; the replay keeps its per-index isolation (`lib/sandbox.ts`, `GRAPH_ASSAY_ISOLATION`). `tools/maintainer-action-test.ts` runs the script in a copy of the checkout on stub builds, one regressing a fixture, and in a second copy whose `fixtures/replay.mts` is a stub reading planned verdicts per replay (health, reruns, the environment the replay gets), and runs the action's step under fake `node` versions. |
| `tools/fixture-links.ts` | By hand, after a codegraph fixture PR merges: reads every `fixtures/oracle-candidates/*/expect.json` issue except a decoy's (#216: its issue is the PR it guards), the open upstream PRs and each fixture issue's thread with `gh api`, and lists the open issues and PRs (a PR counts when it names a fixture's issue in its title or body, or is a `pr-N` fixture) whose body and comments hold no link to a graph-assay fixture. Exit 1 when it lists any, 2 on an error. It posts nothing; each thread is linked by hand. `tools/fixture-links-test.ts` pins which threads count. |
| `.github/workflows/pr-watch.yml`, `tools/fixture-watch.ts pr-*` | Daily (and `workflow_dispatch` with `pr` for one PR, dry): for each open upstream codegraph PR whose head moved since it was last checked (first those a fixture pins, or whose title or body names an issue or PR a fixture pins (read by `pr-select` from the text, which never leaves the `select` job: a bare, `codegraph#N` or `colbymchenry/codegraph#N` reference, or an upstream issue or pull URL; a number that can't be an issue is ignored), drafts included; then other non-draft PRs, newest-updated first; at most 16 per run; the title and body are read only for the numbers they name), builds its merge base and its head (a fork head through the PR ref), replays every oracle-candidate fixture on both with this checkout, and reruns the changed ones on both, by the same rules as the fixture watch. It comments on this repo's open issue labelled `pr-watch` with one section per PR whose confirmed result changed since it was last reported: a table and a ready-to-paste review comment saying which fixtures the PR fixes or breaks, posted on the PR by hand. A decoy fixture (`"decoy": true` in this checkout's expect.json, never the replay's) that goes from FIXED to BROKEN, GUESSED, or CHANGED by a relink, is a `decoy` change, not a regression: the draft says the PR makes the guess the decoy guards against, with the decoy's note as inline code (#216); the fixture watch's issue drafts give none, since a decoy's issue is the PR it guards. The PR's title or any other upstream-written text is never rendered. A PR reported before whose head no longer changes any fixture is reported once more, saying so. State (head and result per open PR) is `pr-state.json` on the `pr-watch-state` branch; a PR whose replay failed, or whose merge base cannot be read, is retried once on the same head and then waits for a new one (its strikes, below, stay with that head); the `select` job takes the day once and hands it to `report`, so both agree on the day even when a run crosses midnight UTC; the report job refuses a state that changed since the PR list was picked. Both sides are built and replayed in the same container image with the same options (so only the codegraph commit differs between them): no docker socket, all capabilities dropped, no new privileges, no host namespaces, no runner environment, this checkout mounted read-only. The PR head's code (anyone's, often a fork's) therefore can't reach the runner's cache or artifact tokens; a container's output file is taken only if it is a regular file (not a symlink) of sane size. There is no build cache in this workflow: both sides are built in the container every run. Only a definite 404/422 on a PR's merge-base lookup counts as a failed check; a rate limit (429, or a 403 that says so) stops the lookups for that run and counts against no PR; any other GitHub API error (5xx, timeout, any other 403) is a strike on that PR's head (at most one a day, so one outage day is one strike): after 3 it is set aside, and tried again 7 days after the last strike or as soon as the head moves, so an outage costs a PR a delay, never its checks (a head whose replay has also failed twice still waits for a new head) (the report job's log and summary name the set-aside PRs, each with the day it is tried again); three errors in a row, or as many errors as the cap, stop the lookups for that run. Replays run with no network; inside the container the per-index isolation is stated as `none`, since the container is the isolation. An upstream issue number always comes from this checkout's expect.json, never from a replay, and a draft says the other fixtures read the same only when every fixture was scored on both sides. Residual risks: a container escape; the build containers' outbound network (fetching and building reach what the runner reaches, such as the cloud metadata address); and a PR misreporting its own result (a person re-checks a draft before posting it). Upstream issues and PRs are written as code (`owner/repo#N`), never as links GitHub would turn into a cross-reference on the upstream timeline; this applies to the fixture watch's report too. Three jobs: `select` (no upstream code) picks the PRs and their merge bases; `replay` (one per PR, read-only token) builds and runs upstream code, only inside the container; `report` (write token) runs only this repo's code on each PR's four result files. A PR touching the watch dry-runs upstream PR 3454 (which fixed issue-3447) into the job summary. |
| `differential/scored.ts`, `differential/scored-test.ts` | Scored build diff (#190): joins two finished oracle runs of the same repos (one per build; an oracle work dir, or a results dir with `work/` and `manifest.json`) call site by call site and classes each changed one by SPEC §5's strict variant, the headline (`lib/scores.ts` `forwardClass`, `missingCause`): a strict match is right, a tolerant-only match, noise or mismatch wrong, an unaligned verdict unverified. Forward, per (site, called name): `regressed` / `fixed` (more / fewer wrong edges), `still-wrong` (as many, changed), `moved` (same classes and every changed edge right: `ok` -> `ok-overload-set` is no regression), `gained`, `lost`, `unverified` (otherwise). Missing direction, per oracle call site (`found` right, any other cause wrong): `regressed`, `fixed`, `still-wrong`, `moved` (only right records changed); decorator sites (`decorator|` keys) are out of the headline (SPEC §4) and only counted, as are sites in one run only. Indexes nothing. Refuses (exit 2) runs under another spec or subject (either direction), runs without per-site records, a pair with no work dir in common, and, when both sides have a manifest, other SCIP tool versions, repo pins or oracle code (manifest `files` for what `oracle/run.sh` runs and every file it imports, read from the checkout by `oracleCode()`, plus `oracle/*.sh`; `lib/scores.ts` is not one); differing adapter files are listed, and without a manifest it says the check was not made. A results dir is any dir holding `work/`. A work dir where the subject failed on either side is left out of every count and listed; that, a work dir or `out-missing.json` on one side only, or a manifest whose `status` is not `complete` makes the comparison incomplete (exit 2). Marks the diff unscored when unverified changes outnumber fixed and regressed ones. Groups the regressed, fixed, still-wrong and unverified sites by class, direction, subject and shape (the triage bucket key, `bench/triage.ts` `describe`, of the edge that made the change: an added wrong edge for regressed, a removed one for fixed), largest first, each with two examples showing only the changed edges and the `oracle/site.ts` command for the head's work dir (#191 step 2). `--md`, `--json` (every site and group), `--show N` (shapes per class); exit 1 on any regression, 2 on an incomplete comparison or any error. `scored-test.ts` is hermetic and part of `graph-assay check`. |
| `differential/shadow.ts` | For each repo in `questions.json` (a name in the targets file, `ORACLE_TARGETS` or `oracle/targets.txt`, or a path under the repo root), indexes one fresh copy per build (`copyRepo`) and runs every question twice on each (`CODEGRAPH_NO_DAEMON=1`, `NO_COLOR=1`; the work dir in an answer becomes `<ROOT>`). `SAME`, `CHANGED` (line diff with 2 lines of context; `--show N` lines, default 40), `UNSTABLE` (the two asks on one build differ; never diffed), `FAILED`. Exit 0 only when every answer is `SAME`. |
| `differential/test.ts` | Hermetic: a frozen self-test snapshot compares equal to itself renumbered and reordered, and each single-field mutation (edge line, duplicate, target, drop, provenance; node span; unresolved; file language) shows up in the right category; `shadow.ts`'s line diff reproduces both texts; `copyRepo` keeps `node_modules/`, drops `.codegraph/`, copies links as written, and places a fixture's install with its links and read-only dirs. Part of `graph-assay check`. |
| `labels/labellers.ts` | The labellers and their isolation. `opus`: `claude -p --model claude-opus-5-5 --effort high --tools Read,Grep,Glob` with HOME an empty temp dir (no CLAUDE.md, hooks, plugins, MCP; needs `CLAUDE_CODE_OAUTH_TOKEN`). `sol`: `codex exec -m gpt-6.1-sol` reasoning high, `-s read-only`, every MCP server in `~/.codex/config.toml` disabled per run (`mcp_servers.<name>.enabled=false`; `mcp_servers={}` does not strip them), apps / web search / image generation and the user's codex hooks off, AGENTS.md not loaded. `kimi-k3`, `glm-5.3`: the harness runtime (`labels/harness_label.py`, `roles.call` with `read_only_repo_tools`) on the LiteLLM gateway, `expect_deployment` pinned to the Synthetic deployment so a fallback is an error. `probe()` asks for the tool list and refuses a labeller with anything else: the harness labellers accept exactly the whole names `read_file` and `list_files` (`HARNESS_TOOLS`), opus an exact set, and `sol`/`astra` are a denylist (`mcp__*`, web, image generation, github, search_service). `labelRow` builds each answer row and records `forced: true` when the harness forced the answer (omitted otherwise). `probe` reads the labeller's tool list through `parseProbe`, which drops list decoration (backticks, bold, quotes, brackets, a leading bullet or number, a trailing dot, "and") and keeps every other token (punctuation around it stripped), a parenthetical's words and non-ASCII names included; a name and its NFKC form must both pass, so a full-width look-alike is refused by the codex denylist; the allow-lists match exact names, so prose in an answer is refused, and an answer naming no tool fails the probe. `toolList()` reads the list from the CLI instead (#9): opus from Claude Code's `--output-format stream-json` init event (its `tools` and `mcp_servers`, the process stopped there, before the model answers), the harness labellers from `harness_label.py --tools`; Codex prints none, so `sol`/`astra` have no `tools()`. With `isolation.mode` `bwrap` every labeller process runs in `oracle/sandboxed.ts`'s sandbox with the network kept (`boxedArgs`): its repository copy, its CLI and its credentials bound, a path the sandbox would leave out failing the call. `cli()` starts a native binary as itself and a script under its `#!` interpreter with its package bound (the outermost `node_modules` it lies in, so a hoisted platform package is included; else the nearest package.json), and refuses a shell-script wrapper; `pythonCli()` keeps python3 as found on PATH (a venv stays the venv, a link is remade) and binds its prefix, base prefix and user site. A CLI that cannot start fails that labeller, never the run. In the sandbox `CODEX_HOME` must lie under `$HOME` and the Codex login must be `auth.json` or `OPENAI_API_KEY` (no keyring). `sandboxWorks()` decides, or `GRAPH_ASSAY_LABEL_ISOLATION=bwrap|none`. |
| `labels/questions.ts` | Builds the question: the site line, a candidate list shuffled per item (sha256 of id and candidate) with no attribution, plus W (a repo definition not listed), X (outside the repo), Y (local binding), Z (cannot tell). The labeller's repo copy drops `expect.json`, subject outputs and agent configs (`CLAUDE.md`, `AGENTS.md`, `.mcp.json`, ...). `unstub` reads a Python `@overload` stub as its implementation (SPEC §4). The repo copy's cache dir name includes a hash of the hidden-names set, so a copy made under an older set is never reused. |
| `labels/run.ts` | `<items.jsonl> <out dir> --labellers a,b [--jobs N] [--tiebreak a,b]`: runs the labellers sandboxed where bubblewrap works (else only with `GRAPH_ASSAY_LABEL_SANDBOX=1` or `--unsafe-host`), probes each labeller and checks its structured tool list where its CLI has one (`probe-<labeller>.json` records both and the isolation), then asks every item not yet answered (resumable). `--tiebreak` asks only where two labellers both answered and disagree. Pace `--jobs` to the plans: 6 parallel tool loops spent a ChatGPT plan's and a Synthetic subscription's limits within ~20 minutes. |
| `labels/protocol.ts`, `labels/protocol.json`, `labels/qualification/` | The pinned labelling protocol (SPEC §9): each labeller's model, effort, runtime and role, the labelling dates (answer files' UTC write times; answers carry no timestamp), the consensus and blinding rules, the prompt template's sha256 (the prompt rendered for a fixed item, so it moves only with the template) and the sha256 of every committed labelling file: the qualification set (54 known-answer items, answers from all five labellers) and each sample under `labels/data/`. The protocol's identity is the sha256 of `protocol.json`. `node labels/protocol.ts` verifies it; `--update` rewrites the hashes after a deliberate change, which makes a new protocol. `noise.ts --protocol` fails on any mismatch or unpinned sample file and records the hash and qualification accuracies; the tables print both, and canonical tables refuse a noise file without it. `labels/test.ts` checks the committed protocol in `graph-assay check`. |
| `labels/qualify-items.ts` | Known-answer items from the fixtures: `right` edges are truth, `wrong` targets and same-named definitions the distractors; a fixture with `right: []` gives a `reject:` truth (anything but the wrong targets). |
| `labels/sample.ts`, `labels/strata.ts`, `labels/noise.ts`, `labels/score.ts` | The strata (`strata.ts`, shared with the tables' noise gate); the stratified sample from the oracle's per-site results (candidates canonicalized to the innermost definition span); the 2-of-3 consensus (v1: opus and sol, astra only where they disagree) and how often SCIP and each subject match it, per stratum, with Wilson intervals; the stratum-weighted diagnostic gate (`score.ts` `noiseGate`); labeller accuracy on known-answer items. |
| `labels/export.ts`, `labels/data/` | `export.ts <sample.jsonl> <answers dir> <dest>` freezes a labelled sample: `items.jsonl` with `repo` relative to the oracle work dir and `stubs` (each Python `@overload` stub answer mapped to its implementation, so `unstub` needs no checkout), plus the last ok answer per item for each labeller. `labels/data/v1` (Python, Go), `labels/data/v2-tsjs` (TypeScript ky, JavaScript express) and `labels/data/v3-js` (express after `skip-module-member-alias`; its `meta.json` retires v2's JavaScript items) are committed; `noise.ts` takes any number of `<items.jsonl> <dir>` pairs and pools them. |
| `bench/triage.ts` (`graph-assay triage`) | Bug triage from finished oracle work dirs (no model, runs nothing). With `--tables <tables.json>` (the tables' JSON for the same split) it ranks only the rows those tables average on the call-site track (the call-site filter in `bench/tables.ts`, which `bench/triage-test.ts` pins): repos every subject ran, no diagnostic language, site lines; each subject lists what it left out and why, and says so when the tables do not cover it (#6). A `--tables` file for another split or corpus, or not a tables JSON, is refused. Without it every work dir is ranked, which says so. For each subject with a work dir in the split or a `--t3` file (or those named by `--subjects`; with none found, every subject, each listing its repos as not run), every strict non-match bucket is a shape, clustered across repositories and ranked by headline points at stake: the macro strict precision or recall gain if every unit of the shape were right (an upper bound). Shapes sharing at least half their call sites are linked as the same calls, since one cause shows once per direction. Noise verdicts are counted, not ranked. Each top shape lists its largest groups (subject target vs compiler definition, code, a `oracle/site.ts` command), and `--t3` adds decoy captures. With `fixtures/known-shapes.json` (default `--known`), each codegraph shape lists the filed fixtures whose bug produces it in the same language, with their replay verdict from `--t1`: a candidate match, since one shape key can hold several bugs. `bench/triage-test.ts` pins it. |
| `tools/triage/tag-fixtures.ts`, `tools/triage/lang.ts`, `fixtures/known-shapes.json` | `tag-fixtures.ts <codegraph.js>` indexes every oracle-candidate fixture with that build and its SCIP indexer, runs the oracle in both directions, and records the fixture's strict non-match shapes in `fixtures/known-shapes.json`. Re-run it when fixtures are added or the reference build moves. A fixture that fails to tag leaves the file unchanged and exits 1, unless `--allow-failures` records it untagged. A fixture is tagged only when every source is one the oracle reads (`oracle/sources.ts`), all TS/JS, all Python or all Go (`lang.ts`, each committed fixture pinned by `lang-test.ts`); manifests, docs, scripts, schemas, web assets, `node_modules`, `__pycache__` and dot entries don't count. Any other file (a `.java`, a `.vue`, a `Makefile`, a `.pyw`) or a second oracle language leaves it untagged, so a stray script doesn't send a C# or Swift fixture to the TypeScript indexer. Naming fixtures updates only their entries and keeps the file's `generated` date, which is the full run's. At f72c9d2e, 40 fixtures produce shapes and 9 produce none (fixed at that build, or outside what the oracle sees). |
| `bench/tables.ts`, `bench/robustness.ts` | Tables v1 from oracle work dirs (T2 call-site and function-pair tracks side by side), T1 (`--t1`; strict and canonical tables refuse a codegraph replay made without `--canary` or with a canary not `PASS`, #114), noise (`--noise`: the SPEC §9 gate; it needs codegraph and code-graph-rag runs with per-site records, counts a repo where one failed over the other alone, does not count a repo where both failed in the strata (it stays in the averages), and does not gate a language where every tabled subject failed on every repo; it lists all of these, and a diagnostic gate's `reason` is in the JSON) and T3 (`--t3`: meta-<tag>.json). `--subjects a,b` picks the subjects; the default is every subject with a work dir (with none, every subject with a T1 or T3 file), or the four canonical subjects (`lib/subjects/names.ts` `CANONICAL_SUBJECTS`, SPEC §10) under `--canonical`, which shows any of them but refuses a run missing any canonical subject's run (or its `out-missing.json`) on any repo, or holding one scored under another spec version, shown or not, so each tool's table can be cut from the one run; in a canonical table the noise gate's every-subject-failed exception reads every canonical subject. A subject that records no site lines (`SITE_LINES`, codebase-memory-mcp) shows `n/a: records no site lines (SPEC §3)` in its call-site cells (`notApplicable` in `agg`, `callSite: false`), on a failed repo too. The tables name their spec version (`Scored under SPEC vN.M`) and record `canonical` in the JSON. The averages cover the repos every chosen subject ran (SPEC §8); a default selection that narrows them warns on stderr. T3 compares the challenges of every subject with a T3 run against the first such subject's. T3 counts errors in eligible denominators; excludes N/A and unverified legacy rows; missing data is NOT RUN. Canonical T3 requires complete shared challenge evidence. `--strict` (and `--canonical`, which implies it) also refuses a `--t1` directory with a missing replay or PyCG file for a tabled subject, a PyCG file scored under another spec version, or one with ERROR snippets (exit 2). Where a subject's snapshot edges record a resolution tier (`resolvedBy`), a "Call-site precision by resolution tier" table (and `rows[].tiers` in the JSON: `{tier: {scored, ok, wrong}}`) breaks strict call-site precision down per repo, read from the third segment of the oracle's forward bucket keys (`lib/scores.ts` `forwardTiers`); a reported breakdown only (#109), no average or rule uses it, and a subject recording no tier prints nothing. An "Unaligned call sites by reason" section (#241, SPEC §7 v8.5) splits each row's unaligned call sites by §5 reason (`no-scip-ref`, `outside-scip`, `scip-local-undefined`, `scip-name-mismatch`), every row and reason shown with zeros, summing to the per-repo unaligned column; the JSON's `rows[].fwd.unalignedBy` holds the same counts (`lib/scores.ts` `forward`, from the reason list `UNALIGNED_REASONS` that also maps a bucket to unaligned). Each T2 headline cell shows `n=`, the number of repos it averages over (`agg.<metric>.n` in the JSON); CIs over few repos are wide and undercover. A "T2 differences between subjects (paired)" section (#223, SPEC §9 v8.4) gives each pair of subjects the mean per-repo difference A − B of each headline metric over the repos where both have a rate, with `n`, a 95% interval that resamples the same repos for both (from 5 repos) and the drop-one range (from 3); the JSON's `pairedDifferences.<metric>` lists `{ a, b, n, repos, diff, ci, dropOne, crossesZero }`, plus `noInterval` (n under 5) and `notApplicable` (a subject without site lines, call-site track), with `null` for a number that does not exist (and `crossesZero: null` without a drop-one range); each pair and metric draws on a stream of its own. A "T2 compiler agreement per language" section (#151, SPEC §9 v8.1) splits each track by language: each subject's macro strict precision and recall (call-site) and pair precision and recall (function-pair), with the language's averaged repos, the subject's failed ones and `n`; the JSON's `perLanguage.<callSite|functionPair>.<language>` holds `status` (`scored`, `diagnostic` with its `reason`, or `not run` when every repo of the language was left out), `repos`, `notRun` and per subject `precision` and `recall` (the `agg` shape, micro included) and `failed`, or `null` cells with `notApplicable` for a subject without site lines. The cells use the averages' own filtered rows (`average()`), so no existing average moves; each cell's bootstrap draws from its own stream (`cellDraw`: sha256 of the seed, metric, subject and language), leaving the shared stream the existing intervals draw from untouched and making a canonical cut's cells equal the full table's. A cell over one repository with a rate (`n` 1) has no interval (`noInterval: "one repository with a rate"`; the bootstrap would otherwise resample a zero-denominator repo beside it and print a degenerate one); over two the interval spans their two rates. A call-site cell's `failed` lists the rows it averages (those with site lines); a function-pair cell names results recorded before the track (`noPairs`), and is `null` when it has no other repo. The tables compare a result's recorded spec by major (`lib/spec.ts` `sameMajor`, SPEC §12): an earlier minor's work dirs, T1 replays and PyCG files are accepted by strict and canonical tables and not marked in development ones; another major's are refused or marked, and refusals name the major (`need SPEC v8`). `bench/robustness-test.ts` pins accounting and actual runner/table integration. Strict and canonical tables also refuse a T1 replay file of another spec, with no results or an ERROR result, and a PyCG file with no results or from a category-filtered run (its JSON records `only`). |
| `corpus/v1.txt` | The preregistered corpus: name, clone URL, pinned SHA, language, license, split (dev / heldout), category, setup (`npm` = `npm install --ignore-scripts`). `differential/builds.ts` and the edgediff workflow read its dev split. |
| `corpus/ERRATA.md`, `corpus/errata.json` | Corrections to the preregistered corpus's claims (the files themselves never change): httpx and cobra were not unseen when v1 was registered; v3's koa was not blind for codegraph, so v4 replaces it. `errata.json` is the same in machine-readable form: each entry's rows (`[repo, pinned commit]`), subjects (`*` or a list) and label. `bench/tables.ts` reads it from this directory (`--errata` for another file), not next to `--corpus`, so the reproduction's corpus copy (`corpus.txt`, or `corpus-v3.txt` / `corpus-v4.txt`) and corpus v2 (v1's rows) match too; it lists, per tabled subject, the marked rows that subject ran, in `tables.md` and in the JSON as `errata` with the file's path and sha256 (`errataFile`). It refuses a malformed file, an unknown subject, and a missing file that was asked for with `--errata` or is needed by `--canonical`. The note changes no score, and says nothing about averaging, which the usual rules decide (#124). |
| `corpus/v2.txt` | v1's rows unchanged plus a `regression` split (effect, vscode at pinned commits): large TypeScript code bases for build-vs-build graph diffs only (`builds.ts --fetch <dest> corpus/v2.txt regression`). Never in the tables: they break v1's size rule and would dominate a micro average. |
| `corpus/v3.txt` | Preregistered 2026-12-04 (#108): v1's dev rows unchanged and nine new held-out repos, three per scored language (Python, Go, JavaScript) and one per role, chosen by v1's rule after screening for licence, size and use by a measured tool. v1's held-out rows are not repeated (not a blind test, `corpus/ERRATA.md`). Running no subject on its held-out rows before the published run is a protocol rule, not enforced by code; `tools/repro.ts --corpus v3` reads it for dev runs only (publishing v3 is refused; the default stays v1, the published 2026-12 run's corpus, #149; that run, SPEC v7.0 over codegraph and code-graph-rag, reproduces from the `results-2026-12` tag, not from this SPEC v8 tree). `bench/tables-test.ts` pins its shape. Superseded for the held-out run by v4: its koa row is not blind for codegraph (`corpus/ERRATA.md`). |
| `corpus/v4.txt` | Preregistered 2026-12-04 (#149): v3 with koa replaced by restify (same language and role), screened also by the measured tools' commit history; every other row keeps v3's pin. The held-out run uses it (`tools/repro.ts --corpus v4 --split heldout --publish`). `bench/tables-test.ts` pins that it differs from v3 only in that row. |
| `benchmarks/pycg.ts` | Indexes each PyCG micro-benchmark snippet and reports per-category recall (expected project edges present) and extra edges. `--subject` picks the tool; names map through definition spans, not qname format. Guessed edges (any provenance) never count as hits or extras; expected edges only a guess would satisfy are counted per category as `guessOnly` (SPEC §4). `PYCG_VERBOSE=1` also lists passing snippets. Fails closed: a category that matches no snippet, or an empty snippet set, exits 2 (naming the unknown categories); a snippet whose indexing failed (`ERROR`) exits 1 after writing the JSON; a snippet that scores below full recall (`FAIL`) is a measurement and exits 0. The JSON records `snippets`, the number run, so a partial run is visible. The JSON records the category filter as `only` (`[]` for a full run). |
| `tools/fetch-benchmarks.sh` | Clones the third-party benchmarks at pinned commits into `~/.cache/graph-assay/oracle/bench/`. |
| `pins.env`, `tools/pins-args`, `lib/pins.ts` | The reproduction's pins in one file (#10): base image digests, the Debian snapshot date, SCIP tool versions and checksums, the codegraph and PyCG commits, the code-graph-rag and codebase-memory-mcp versions and checksums. `KEY=value` lines only. The Dockerfile reads them as build args (`tools/pins-args` prints them, and `--check` makes the build refuse an arg that differs from the file); `tools/setup.sh`, `tools/setup-oracle-tools.sh` and `tools/fetch-benchmarks.sh` read single pins with `tools/pins-args --get KEY`, so no shell sources the file (it must be printable ASCII, every line `KEY=value` with a plain value); `tools/repro.ts` reads it with `lib/pins.ts` and hashes it into the manifest. `tools/repro-test.ts` fails when a commit or sha256, a pin's value or the start of a commit is written in any of those readers, when one names a pin other than to read it, when one sources the file, when a Dockerfile `ARG` is not a pin, when a pin is read by nothing, and when the npm and code-graph-rag locks disagree with it. |

### Oracle buckets

| Bucket | Meaning | Usually |
|---|---|---|
| `ok` | SCIP's definition lies inside codegraph's target | agreement |
| `wrong-target` | SCIP resolves to a different project definition | **bug candidate** |
| `external` | SCIP resolves outside the project (a library, `lib.d.ts`, the stdlib), but codegraph linked a project node | **bug candidate** (fabricated edge) |
| `local-shadow` | SCIP says the name is a local binding, but codegraph linked a project global | **bug candidate** |
| `receiver-fallback` | codegraph linked the receiver object for a member it couldn't find (`db.insert()` → `db`) | codegraph convention |
| `local-module-alias` | a local whose own binding is `import()` or `require()` (`local-module-alias-binding`); codegraph followed it into the module | fine |
| `scip-local-undefined` | SCIP has a local with no definition (usually an indexing gap) | check the indexing |
| `skip-composite-literal` | Go: the subject linked a composite literal (`T{...}`, `&T{...}`, `pkg.T{...}`, `[]T{...}`, `map[T]V{...}`, `map[T]struct{}{...}`, `G[map[K]V]{...}`) with an `instantiates` edge to the type (a function-local type included), and the SCIP reference it sits on (nearest its column) is that type inside a type expression reaching `{`, outside any signature (from a declaration's or func literal's `func` to its body's `{`, read from the source file); a literal is no call, as a conversion is not, so forward skips the edge and the pair track makes no pair from it (a guessed edge stays guessed) | oracle scope, not scored |
| `scip-name-mismatch` | Python: SCIP's symbol for a function, method or class the project defines names another definition than the identifier it sits on, and no `import A as B` rename explains it (scip-python 0.6.8 misresolves a name re-exported by a star import, `httpx.Response` → `Request#`); the recall side skips the site | oracle error, not scored |
| `no-scip-ref` | no SCIP reference with that name on that line | alignment gap |
| `outside-scip` | the source file isn't in the SCIP index (outside the tsconfig `include`) | excluded |
| `cross-file-unimported` | Python: a bare-name call linked into another file that the caller never imports (checked by import text, including function-local imports and packages) | **bug candidate**; the shape of #3230–#3232 and #2958 |
| `ok-other-column` | the name appears twice on the line and the other occurrence agrees | agreement (column alignment) |
| `ok-overload-set` | Python: the target is the implementation of the `@overload` stub SCIP defines the symbol at (the first later `def` of the name in the stub's block, with no `@overload`); applied in precision, recall (`found`) and on the pair track (scip-python defines at the first stub; code-graph-rag keeps only the implementation) | agreement (SPEC §4 overload set) |
| `skip-property-read` | Python, precision and pairs: the edge's target is a property and its line never calls that name, so it is a read (code-graph-rag links them, codegraph does not) | skipped |
| `skip-def-name` | Python, recall: the name sits right after `def`, so it is a definition (scip-python references the first stub from each later `def` of an overloaded function) | skipped, no unit of either track |
| `noise:pytest-fixture-param` | Python: SCIP sees a parameter, codegraph links the `@pytest.fixture` it receives | deliberate (`isFixtureInReach`) |
| `noise:scip-unresolved-module` | SCIP points at a module symbol (`pkg.mod/__init__:`) because pyright couldn't resolve the import | SCIP gap |
| `noise:scip-shorthand-property` | SCIP defines the name at an object literal's shorthand property (`return { buildMember }`); codegraph links the function itself | SCIP artifact |
| `noise:scip-builtin-shadowed` | Python: SCIP says builtin, but the caller's own file defines the name at module level (`class ReferenceError(ValueError)`) and codegraph links that | SCIP gap |
| `noise:external-target-outside-scip` | SCIP says external, but it never indexed codegraph's target file (`.mjs`, allowJs) | SCIP gap |

Two alignment rules apply before any verdict: a same-named SCIP definition up to two lines above
codegraph's target start counts as the target (codegraph starts `const x =\n  (…) =>` at the arrow),
and a member call whose member SCIP left unresolved is `no-scip-ref`, never compared against a
same-named argument. A receiver fallback through an aliased import (`x as y`, then `y.forEach()`)
counts as `receiver-fallback`.

A disagreement's bucket key is `verdict|kind|resolvedBy|<codegraph target kind>><SCIP symbol kind>`.
`out.json` keeps every disagreement under `samples`, and under `groups` the same edges grouped by
(codegraph target, SCIP definition), largest first; one group is usually one cause. `ORACLE_SHOW=N`
prints the top N groups per candidate bucket. `skipped` counts what never reached a bucket, by
reason (`guessed:<provenance>`, `no-site-line`, and each `skip-*` rule), for the coverage waterfall
(SPEC §7). Only edges with no provenance are bucketed: codegraph `heuristic` and code-graph-rag
`heuristic` / `overload` edges are guesses (SPEC §4). code-graph-rag links a call to the anonymous
callback passed at that site (`main().catch((err) => ...)` -> `anonymous_21_13`); those edges land in
`skipped.skip-framework-self-site`. Python edges to `__init__` (code-graph-rag
links `Foo()` there, codegraph to the class) are compared at the class name against the enclosing
class's span (rule `ctor-init`, SPEC §4 constructor). `oracle/test/py-overload` is frozen from
code-graph-rag (`"subject"` in its case.json; `regen.ts` honours it).

An edge counts for a call only when its target node is named like the callee (the last descriptor of
the SCIP symbol), not merely when the node's span contains the definition: an `instantiates` edge to
class `Req` on `pkg.Req().prepare()` does not carry `prepare` (rule `callee-name`, SPEC §2; a
constructor node stands for its class). A node named like the callee may start up to `DEF_SLACK` = 2
lines below the definition (`const x =\n (…) =>`), unless another node of that name and a definition kind holds
the definition: it starts there, as with two one-line same-named methods on adjacent lines, or spans it
from a decorator above (rule `def-slack-own-node`, SPEC v6.0, #78). A value node does not count
(`const W = wrap(\n function W…)`), nor a type alias, nor a node that encloses the target. The pair
track's node mapping applies the same rule to callers and targets, and leaves either unmapped when
every nearby same-named definition belongs to another node. Self-tests: `go-def-slack`,
`go-def-slack-missing`, `go-def-slack-pairs`, `go-def-slack-caller`, `py-def-slack-decorated` (the
rule's side); `ts-def-slack-arrow`, `ts-def-slack-wrapper`, `ts-def-slack-enclosing`,
`ts-def-slack-value`, `ts-def-slack-type` (the slack's side). A node in an `oracle/test/run.ts` patch
must match exactly one snapshot node (`kind`, `start` and `file` narrow a shared name), and a validated `span` op moves a node's lines or changes its
kind or name. In missing-edge mode each edge carries at most one call site:
same-line edges are assigned first in SCIP document order, then edges within 3 lines, nearest first
(rule `one-edge-per-unit`, SPEC §6), so `r.name("a").name("b")` with one edge has one `found` site.
`oracle/test/py-multiplicity` pins both.

### Missing-edge causes

| Cause | Meaning | Usually |
|---|---|---|
| `found` | a non-heuristic edge carries the call | agreement |
| `found-heuristic-only` / `found-other-line` | only a synthesized edge, or an edge within 3 lines (a call written over several lines) | fine |
| `receiver-fallback` / `wrong-edge` | a same-line edge links the receiver, or goes to another definition | the forward oracle's domain |
| `unresolved-ref` | codegraph kept an unresolved reference for that name on that line | **bug candidate** (missing edge) |
| `no-ref` | codegraph extracted nothing for the call | **bug candidate** (extraction gap) |
| `target-not-a-node` | codegraph has no node that holds the definition by `found`'s own test (`holds`: SPEC §2 at any of its sites, a declaration sibling's too, the callee-name and constructor clauses and DEF_SLACK, so `import { a as b }; b()` is held by node `a`, a Python `__init__` by its class's node and an attribute `__init__` assigns by the `__init__` node), counting the SPEC §4 overload set (attributes set outside a constructor, nested type literals; a node holding an `@overload`ed function's implementation holds it, so that miss is `no-ref`) | usually by design |
| `file-not-indexed` / `target-file-not-indexed` | codegraph has no nodes for one side's file (the target's: none of the definition's files) | a miss (SPEC §5: the denominator never depends on the subject) |

`@decl` marks a definition with no body (a `.d.ts`, `.d.mts` or `.d.cts` file, a type literal or interface member). A `.d.ts`
definition whose sibling `.js` (same directory and stem; `.d.mts`/`.mjs`, `.d.cts`/`.cjs`) defines the same
descriptor path is not one: rule `dts-sibling-impl` (`oracle/context.ts`, SPEC §4 declaration sibling) reads
every reference to it as a reference to the implementation, whose sites include the declaration's, so an edge to
either holds the callee on every track (a JS file's `require('../')` resolves to `index.d.ts`; cases
`oracle/test/ts-dts-sibling-js*`). A constructor only the declaration declares (`new Calc(1)` to
`index.d.ts`'s `Calc#<constructor>`) moves to the implementation's class (cases `ts-dts-sibling-ctor*`). Those
are calls through an interface-typed receiver; they count in the headline and are also shown alone (the
tables' `@decl found` column). Decorator sites (`@d`, `@d(...)`) never enter the buckets: rule
`decorator-column` scores them into `decorators` in `out-missing.json`, matched by a same-line call
edge or a `decorates` edge from either end (SPEC §4), and the tables show `decorators found`. Skipped
before counting: an object literal's method shorthand (`register(on) {`), and (TS) a type used
without `new`. A Python `@` decorates only at the start of a line (`matmul-not-decorator`). Calls to a nested
function, a function value bound to a local, or an object literal's method are units (`nested-callable`, buckets `…|local`,
`…|meta`); a local bound to another value is not.

### Function-pair track

Missing-edge mode also scores the function-pair track (SPEC §3) into `pairs` in `out-missing.json`.
A unit is a (caller, callee) pair, counted once however many calls carry it.

- **Callee** `D`: the call site's SCIP symbol; a constructor (`X#__init__().`, TS `` `<constructor>` ``)
  stands for its class on both sides.
- **Caller** `C`: the innermost oracle definition around the site (a SCIP function, class, method or
  function-valued variable or property), else the file. A definition's range is its SCIP
  `enclosing_range`, starting at the definition's own line, because decorators run in the enclosing
  scope (scip-python's range includes them). Where the indexer writes no range, in brace languages
  only, the body is found by brace matching from the definition's name: a Go/Java method followed by
  `(` or `[`, or a TS/JS variable or property assigned a `function` or `=>` with a block body.
  `callerRanges` records how many ranges came from each source. Measured on the recorded indexes:
  scip-python 0.6.8 writes ranges for every function and class; scip-typescript 0.5.2 for functions,
  classes, methods and function-valued variables, but not property functions
  (`View.prototype.lookup = function lookup`); scip-go 0.2.8 none. SCIP locals are never callers, so a
  call in a nested local function belongs to the function around it. A call in an anonymous callback
  belongs to the innermost named definition, else the file (`unitsAtFileLevel`; express has 286 of 291).
- **Subject pairs**: every non-guessed call or instantiation edge, with or without a site line. The
  source node maps to the caller definition it holds (same name; span as SPEC §2), else to the one
  around its start, else the file. The target node maps to the definition it holds, the one nearest
  its start. An edge with an endpoint the oracle never indexed is counted in `unmappedEdges`, as is a
  caller or target whose every nearby same-named definition belongs to another subject node
  (def-slack-own-node).
- **Scoring**: recall = matched ÷ oracle pairs. A subject pair the oracle lacks is judged only where
  the oracle answers for it: some SCIP reference named like the callee lies inside the caller (a
  project, library or defined local symbol). Otherwise the pair is `oracleSilent`, unaligned, like a
  call-site edge with no SCIP reference. Precision = matched ÷ (matched + `oracleDisagrees`).
  A pair only decorator sites carry goes to `decorators`; a pair only skipped call sites carry is
  `skipped`; a pair only guessed edges carry, and the subject lacks, is `guessOnly` (the tables' "guess-only
  pairs"). It is not the call-site track's `found-heuristic-only` count ("guess-only sites"): several sites can
  form one pair, and a guessed edge whose caller node maps to another definition (or the file) forms another pair (#109:
  codebase-memory-mcp on click, 451 sites in 450 pairs, 37 of them guessed from the file's Module node
  where the call sits in a nested definition (a nested function, or a method of a class defined inside one), so 413 guess-only pairs). Neither variant
  of the call-site track's noise and line-window rules applies, so the track has one score.

Self-test cases may reuse another case's inputs (`"inputs"`), drop every site line (`"dropLines"`) and
patch the frozen snapshot (`"patch"`: drop, retarget or add a call edge; an added edge names the call `ref` as written, its target's name by default) to give the oracle a subject
error no real subject makes on the case. `py-pairs`, `py-pairs-nolines`, `py-pairs-cgr` and `js-pairs`
pin the track.

### Metamorphic relations

| Relation | Change | Must hold | Diffs |
|---|---|---|---|
| `decoy` | `zz_cg_decoy/` defines names from a lexical source call/class inventory as unimported functions, classes and methods for Python/TS/JS; both subjects receive identical bytes | nothing links into decoys; no original edge is lost; zero names is N/A | `CAPTURED`, `LOST`, `GAINED` |
| `shift` | 3 blank lines at the top of every Python / TS / JS file (after a shebang or coding line) | the same edges, lines +3 | `MOVED`, `LOST` (a line-based rule changed its answer) |

Known noise on the candidate buckets, which you should rule out before filing:
- module-level aliases (`_mac = _linux`);
- a name defined twice in one scope (codegraph takes the later definition, which is what runs);
- parameters whose default is the module function;
- untyped parameters, where codegraph's name-based guess is deliberate.

## API Integrations

None. Everything runs locally; every subject indexes isolated where it can (`lib/sandbox.ts`: `unshare -rn`, else a no-network container), and code-graph-rag only isolated. `gh` is used by hand, outside these scripts, to file issues.

## Configuration

| Variable | Read by | Purpose | Default |
|---|---|---|---|
| (all paths) | `lib/config.ts` | Every path below resolves there: environment variable, then `~/.config/graph-assay/config.json` (same key names as `bin/graph-assay config` prints), then the defaults below | |
| `CGQA_SUBJECT` | `oracle/run.sh` | Subject to index with, any name in `lib/subjects/names.ts` (a subject other than codegraph uses work dir `w-<name>-<subject>` and hands the oracle a snapshot; SCIP indexes are shared) | `codegraph` |
| `ORACLE_SNAPSHOT` | `oracle/oracle.ts` | Read the subject's graph from this snapshot file instead of exporting one from `<repo>/.codegraph` | unset |
| `ORACLE_ALLSITES=1` | `oracle/oracle.ts` | List every compared site, with its bucket and target, in `out.json` (`run.sh` sets it; baselines keep them) | unset |
| `ORACLE_DISABLE` | `oracle/oracle.ts` | Comma-separated rule names (`on('<rule>')`) to switch off; the self-test `--mutate` pass uses it | unset |
| `SCIP_BIN` | `oracle/oracle.ts` | Path to the `scip` CLI (a decoded `.json` index needs none) | `~/.local/share/graph-assay/tools/scip` |
| `ORACLE_LANG` | `oracle/oracle.ts` | Source languages to check: `python`, `jvm` (Java and Kotlin), or unset for TS/JS | TS/JS |
| `CODEGRAPH_BUILD` | `oracle/run.sh` | The codegraph.js to test | `~/.cache/graph-assay/subjects/codegraph/dist/bin/codegraph.js` (build one with `tools/build-codegraph.sh`) |
| `ORACLE_WORK`, `ORACLE_SCIP_CACHE` | `oracle/run.sh` | Work dirs (`w-<name>/`); cached SCIP indexes, keyed by repo HEAD sha, language, project dirs, SCIP tool version, the TS coverage mode and, for JVM repos, the build tool and Maven arguments `oracle/scip-java.sh` passes | `~/.cache/graph-assay/oracle/{work,scip}` |
| `ORACLE_GOMODCACHE` | `oracle/run.sh` | Go modules scip-go reads offline, filled by `go mod download` on the host first (#8) | `~/.cache/graph-assay/oracle/gomod` |
| `ORACLE_INDEX_MEMORY` | `oracle/run.sh`, `oracle/scip-python.sh`, `oracle/scip-java.sh` | Each SCIP indexer's memory limit (a `systemd-run --user` scope; scip-java: `docker --memory`), swap included | `16g` |
| `ORACLE_JVM_BUILD_TOOL` | `oracle/scip-java.sh`, `oracle/run.sh` | scip-java's `--build-tool` (`maven`, `gradle`, ..., any case; a name with anything but letters stops the run); part of the SCIP cache key when set | scip-java's own pick; `maven` for a repo with a `pom.xml` and another build scip-java detects (Gradle, sbt, Mill, Bazel) |
| `GRAPH_ASSAY_INDEX_ISOLATION` | `oracle/sandboxed.ts` | `bwrap`, `unshare` or `none` for the SCIP indexers; otherwise the first that works | auto |
| `ORACLE_TOOLS` | `oracle/run.sh` | The scip-typescript / scip-python / scip-go install (`tools/setup-oracle-tools.sh`) | `~/.local/share/graph-assay/tools` |
| `ORACLE_SHOW` | `oracle/oracle.ts` | Top groups to print per candidate bucket (`run.sh` sets 3) | 0 |
| `ORACLE_EXCLUDE` | `oracle/oracle.ts` | Comma-separated path prefixes of vendored or generated code (the corpus `exclude` column; `tools/repro.ts` passes it): calls from or to them are skipped as `corpus-exclude`, and `waterfall.excluded` counts their files (SPEC §1, §7) | unset |
| `ORACLE_SUBJECT_FAILED` | `oracle/oracle.ts` | Set by `run.sh` when the subject timed out, crashed, exited non-zero or wrote an invalid snapshot; the oracle then runs against an empty snapshot (every SCIP site a miss) and records `subjectFailed` in both outputs, which the tables score as misses and list (SPEC §8) | unset |
| `ORACLE_TARGETS` | `differential/shadow.ts` | Targets file for repo names in `questions.json` | `oracle/targets.txt` (git-ignored; see `oracle/targets.example.txt`) |
| `GRAPH_ASSAY_ISOLATION` | `lib/sandbox.ts` | How subjects index: `unshare`, `docker` or `none` | the first that works, in that order |
| `GRAPH_ASSAY_SANDBOX_RO` | `lib/sandbox.ts` | Extra read-only mounts (`:`-separated) for the docker backend, e.g. the prefix of a venv's Python | none |
| `GRAPH_ASSAY_SETUP_PYTHON` | `tools/setup.sh` | The Python the code-graph-rag and code-review-graph venvs are made from (the test uses a stand-in) | `/usr/bin/python3.12` if present, else `python3` |
| `GRAPH_ASSAY_LABEL_SANDBOX=1` | `labels/run.ts` | Declares that labellers run in a container or VM; needed only where bubblewrap does not work: without it (or `--unsafe-host`) the run then refuses to start (SECURITY.md) | unset |
| `GRAPH_ASSAY_LABEL_ISOLATION` | `labels/labellers.ts` | `bwrap` or `none` forces the labellers' isolation; unset, bubblewrap is used where it works | unset |
| `CGQA_HARNESS` | `labels/labellers.ts` | Checkout of the harness runtime the `kimi-k3` / `glm-5.3` labellers run in; only labelling needs it | unset |
| `CODEGRAPH_KERNEL=0` | codegraph itself | Force the WASM extraction path; also check the native kernel before filing | native when present |

## Deployment

Nothing deploys. The oracle tools live outside the repo: `tools/setup-oracle-tools.sh` installs the pinned SCIP indexers, the Docker reproduction pins all of them, and scip-java runs as the `sourcegraph/scip-java` Docker image.

## Docker reproduction

`Dockerfile` and `tools/repro.ts` reproduce the v1 call-site tables, **dev** split by default. `--corpus v1|v3|v4` (default v1) picks the preregistered corpus file: its rows drive fetch, index and tables, its sha256 is the manifest's `corpus.sha256`, and the copy the tables read holds the rows of that corpus this run indexed (`corpus.txt` for v1, `corpus-v3.txt` or `corpus-v4.txt` otherwise, so the tables name their corpus); `--corpus` given twice is refused; `--split heldout --publish --corpus v4` runs v4's nine held-out repos (v3's are the same but for koa, which v4 replaces). It uses
the existing oracle, replay, PyCG and `bench/tables.ts`. The image supports
Linux amd64; Python wheel hashes and SCIP binary checksums deliberately target
that platform. No new harness runtime dependencies are added. `rsync` is needed by
the Python oracle wrapper, GNU `time` supplies resource columns, and `util-linux`
supplies the adapter's existing `unshare` isolation. The run reads every measured subject's version before it fetches or indexes anything (`versionInfo`, #138): a canonical or `--publish` run fails there when a measured subject's `versions` entry (and `cgrGo`, only when `CGQA_CGR_GO` is set and `CGQA_CGR_GO_FRONTEND` is not exactly `treesitter`; unset, it stays null with no error) would be null or empty; codegraph's build is `lib/config.ts`'s `codegraphBuild`, as `oracle/run.sh` reads it; the others' is their default build, which T1 and T3 read too, and the run drops `CGQA_BUILD` from its environment, with a warning, so `oracle/run.sh` indexes that build (#162). Only the step's stdout is parsed (`logs/versions.json`); its stderr, such as Node 22's SQLite ExperimentalWarning on a host, goes to `logs/versions.log`. If the step fails, both files' tails are printed and both are named. code-graph-rag's Go settings (#165): code-graph-rag reads `GO_FRONTEND` exactly, so only `treesitter` turns its Go type checker off (`TreeSitter` is its default, auto). With `treesitter` the adapter puts no Go on PATH and mounts none, so `versions.cgrGo` is null and the toolchain's version, or why it could not be read, is recorded as `versionNotes.cgrGo`. The adapter always passes `GO_FRONTEND` (`auto` when the variable is unset), so the recorded setting is the one code-graph-rag was given (#167); a `.env` in the indexed repository no longer reaches it (#168). `versions.cgrGoFrontend` is the setting code-graph-rag reads (`auto`, `treesitter` or `gotypes`; any other value is `auto`), and `cgrGoFrontendEnv` is the raw variable. A run that measures code-graph-rag with only one of `CGQA_CGR_GO` and `CGQA_CGR_GOMODCACHE` set fails at the versions step, development runs included, since the adapter refuses that. The reason keeps the first line of the error text and its last two (`status: failed`, the subject and the adapter's reason, such as git's stderr, in `manifest.error` and on stderr); a development run (another subject set) warns on stderr, records `versionErrors.<key>` (keyed like `versions`) in the manifest and goes on. Every npm repo is set up before any repo is
indexed, and a frozen lock that is not a valid package-lock is refused before anything runs. The
labelled sample is all dev repos, so a held-out run's `tables.md`, manifest and log say its oracle-noise rates come from it.

| Component | Pin | Source / rationale |
|---|---|---|
| Node | `22.23.2-bookworm`, digest `sha256:dd5847a04b0deee391fa145f1f4c6d214196668b6bcc7988ebed67249f226844` | Version is one of the Node versions `.github/workflows/ci.yml` runs `check` on (22.18.0, the engines floor; 22.23.2; 24.22.1); digest queried from Docker Hub Registry v2 for `library/node`. npm is fixed by this image. |
| Python | `3.12.12-bookworm`, digest `sha256:c0abd0758831ad99b7a29e0c1a875da9c4abb9a2e3f21e2eeb585dbcadfb6cd0` | Docker Hub `library/python`; 3.12 matches the benchmark subject venv. pip is fixed by this image. |
| Go | `1.27.2-bookworm`, digest `sha256:5cf287a799e6b94384bad13d16b14904c531f51ba65792237e122ce42b392f61` | Docker Hub `library/golang`; explicit Go runtime for scip-go and module downloads (1.25.4 until 2026-12-06; corpus v4's urfave-cli requires go >= 1.26). `GOTOOLCHAIN=local` prevents automatic toolchain upgrades. |
| Go for code-graph-rag | `1.27.2-bookworm`, digest `sha256:5cf287a799e6b94384bad13d16b14904c531f51ba65792237e122ce42b392f61` | Docker Hub `library/golang`, at `/opt/subjects/cgr/go`. code-graph-rag's Go type checker (`GO_FRONTEND=auto`, its default) needs Go 1.27.2 or newer on PATH and otherwise falls back to tree-sitter silently. Its modules are downloaded at build time against the go.sum in the wheel; `tools/repro.ts` downloads each Go repository's modules from a copy of its go.mod and go.sum. The adapter puts this Go on PATH with `GOPROXY=off`, so indexing stays offline. `CGQA_CGR_GO_FRONTEND=treesitter` reproduces the earlier runs, which had no Go on code-graph-rag's PATH. The checker and scip-go both use `go/types`, so with it on the Go rows are not independent of the oracle. |
| Debian additions | `20251118T000000Z`, bookworm/main | [Debian snapshot](https://snapshot.debian.org/archive/debian/20251118T000000Z/) freezes the apt index and complete dependency resolution; other OS files are fixed by image digests. |
| scip-python / scip-typescript | `0.6.8` / `0.5.2` | Versions and transitive tree from the machine's existing oracle npm lock; `docker/package-lock.json` retains registry integrity hashes, with exact root versions in `docker/package.json`. One `overrides` entry lifts scip-python's unused `glob` dependency from 7.2.3 to 14.0.6 (GHSA-c6wh-w8c3-cv3g; glob, minimatch, minipass, path-scurry, lru-cache and @isaacs/nonrecursive-glob-match are BlueOak-1.0.0, balanced-match and brace-expansion MIT); its shipped code never requires glob. Installed with `npm ci --ignore-scripts`. |
| scip-go | `0.2.8`; archive SHA256 `22d6d55b85341c650e92fc278a62cc4c57dc5800c386e199c2b999f8605dd32a` | Existing benchmark version; checksum from the [public release asset API](https://api.github.com/repos/scip-code/scip-go/releases/tags/v0.2.8), verified before extraction. |
| SCIP decoder | `0.10.0`; archive SHA256 `eeb28ebbff443c01609fb1691809958f3f0c7a8651af689a5bc8560061cd8ab0` | Existing machine's `scip --version`; checksum from the [public release asset API](https://api.github.com/repos/scip-code/scip/releases/tags/v0.10.0). Required by `lib/scip.ts` for `scip print --json`. |
| codegraph | `v1.6.7`, commit `1dd70eb2f9987e2110f8962557f467f6107a94ae` | [colbymchenry/codegraph](https://github.com/colbymchenry/codegraph/commit/1dd70eb2f9987e2110f8962557f467f6107a94ae), the latest release on 2026-12-01 (tagged 2026-11-30). The previous pin was `147fe290` (2026-11-17), before that `f72c9d2e`, which stays edgediff's known build pair. `npm ci` uses that commit's lock, then `npm run build`; WASM extraction (`CODEGRAPH_KERNEL=0`). |
| code-graph-rag | `0.7.180`, `treesitter-full` | [PyPI release](https://pypi.org/project/code-graph-rag/0.7.180/), the latest release on 2026-12-01 (previously `0.7.1`, and `0.5.0` in SPEC's subject spike). `docker/requirements.lock` holds the transitive versions and PyPI wheel SHA256s that `pip install --dry-run --only-binary=:all: --report` resolved in the Python image above (CPython 3.12/amd64) on 2026-12-01. `--require-hashes --only-binary=:all:` rejects drift and source builds. Provider SDKs are upstream dependencies; the runner invokes no model. `tools/setup.sh` installs each lock into a fresh `$subjects/cgr/venv-<first 12 hex of the sha256 of the lock plus the interpreter path and version>` (an `--unlocked` install keys on the version instead), the same scheme as code-review-graph, and `cgr/venv` (what `lib/subjects/code-graph-rag.ts` runs) links to it only after pip succeeds (#125). A venv is reused only if its interpreter still runs; once a new one is linked, the venvs of earlier locks and a pre-scheme plain `venv` are removed, as for code-review-graph. The Docker image has one lock and installs it at `/opt/subjects/cgr/venv` directly. `tools/setup-test.ts` checks the scheme. |
| codebase-memory-mcp | `0.12.1`; archive SHA256 `8453015145f072c1b9b019cbdd02cea8cc6f18cc5e116036dd20992631c638c7` (portable build, in the image: `8c3d0341064301e78ecc84cf7348d4e2c6562a0f57448243ea560aaa34de36c1`) | [Release v0.12.1](https://github.com/DeusData/codebase-memory-mcp/releases/tag/v0.12.1) linux-amd64 asset; checksum from the release's `checksums.txt`. `tools/setup.sh` checks it before extraction (`--no-cbm` skips; other platforms are not pinned). In the Docker image (the release's `-portable` asset, SHA256 `8c3d0341064301e78ecc84cf7348d4e2c6562a0f57448243ea560aaa34de36c1`, as the plain one needs glibc 2.38); a canonical subject since SPEC v8.0. |
| code-review-graph | `2.4.0`, core (no extras) | [PyPI release](https://pypi.org/project/code-review-graph/2.4.0/). `docker/crg-requirements.lock` pins every dependency with all of its PyPI wheel hashes (`uv pip compile --generate-hashes`, resolved for CPython 3.12 x86_64); `tools/setup.sh` installs it with `--require-hashes --only-binary=:all:` (`--no-crg` skips; needs Python 3.11+ on Linux or macOS). Each lock installs into a fresh `venv-<first 12 hex of the lock's sha256>`, `venv` links to it only after pip succeeds, and venvs of earlier locks are then removed. `setup.sh` checks every part's platform before installing anything. No embeddings, and no Jedi enrichment: the `enrichment` extra (jedi) is not in the lock, and the adapter sets `CRG_DISABLE_ENRICHMENT=1` besides, so it cannot run. Jedi (opt-in, `build --enrich`) re-resolves `receiver.method()` calls on a lowercase receiver other than `self`, `cls` or `super` in non-test Python files, refining a bare target or adding a CALLS edge, stored at the `EXTRACTED` tier. Measured on dev (#109; 2.4.0 with jedi 0.19.2 in a scratch venv): requests +15 resolved calls, call-site recall 59.1% to 59.5%, function-pair recall 59.9% to 60.2%; click +46, call-site recall 44.2% to 45.2%, function-pair recall 45.2% to 46.4%, index 6 s to 19 s; precision within 0.1 point; about 10 edges per repo move from `INFERRED` to `EXTRACTED`. The tables carry a note. In the Docker image; a canonical subject since SPEC v8.0. |
| Corpus | SHAs in `corpus/v1.txt` | Preregistered inputs, unchanged. Ky's and got's upstreams have no lock: `docker/ky-package-lock.json` freezes the dev benchmark's installed tree (npm's hidden lock plus the pinned repo's root package metadata); `docker/got-package-lock.json` was resolved from got's `package.json` at the pinned commit with `npm install --package-lock-only --ignore-scripts --before=2026-10-30T08:45:40Z` (that commit's date), so the held-out entry was never indexed to make it. Installed with `npm ci --ignore-scripts`; no corpus build scripts run. Every other entry needs no setup; `tools/repro.ts` refuses an `npm` entry without a lock before fetching anything. |
| PyCG | `8d5dc40837803beef1d8d379fbf2cdad6cd94641` | Same public source pin as `tools/fetch-benchmarks.sh`; snippets are input data. |
| Bootstrap | seed `1`, 2000 resamples | Existing `bench/tables.ts` defaults; the runner passes the seed explicitly. |

The values above are set in `pins.env`, the one place to change them; this table records where each came from.
codebase-memory-mcp's image build uses its portable linux-amd64 asset (`CBM_PORTABLE_SHA256`), since the image's glibc is 2.36; `tools/setup.sh` uses the plain one (`CBM_SHA256`).

All three image digests were resolved from Docker Hub on 2026-11-06. Immutable
digests, release checksums and committed dependency locks govern rebuilds; tags
and version ranges alone do not. npm/PyPI registries, GitHub and the Debian archive
must remain reachable. The build context is allowlisted by `.dockerignore` and
excludes host Git metadata, configuration and caches, but ships every tracked file the manifest fingerprints (`oracle/test/*.ts`, `lib/test/adapters/**`), so the image's no-git fingerprint equals git's (`tools/repro-test.ts` checks it).

The runner configures `/opt` tools and `/results` outputs through existing config
environment overrides. It requires a fresh output directory, stops on an indexing
failure, and retains logs and a failed manifest instead of emitting a success
table. A subset run writes a selected corpus so the table does not claim to cover
the whole split. The manifest hashes scorer/input files directly because the
image has no harness `.git` directory. Scoring rules and historical results remain
unchanged. Time, memory and generated dates are observations, not reproducible
constants; the host kernel also remains visible in the platform record.

T3 provenance also includes `differential/modes.ts`, the repeat comparator, and `differential/package.json`, which makes it load as an ES module; the manifest also hashes `differential/builds.ts` (the corpus reader the tables use) and `tools/package.json`, the marker for the entry point `tools/repro.ts`. `lib/manifest.ts` `scorers()` hashes the scorer code, the tables, the labels scorers and the oracle's shell steps included; where git cannot list files (no `.git`, as in the Docker image, or git off PATH) it lists the same pathspecs from the filesystem so the fingerprint still covers what is present, and records `head` and `dirty` as `null` (unknown), also `dirty: null` when `git status` fails; `lib/manifest-test.ts` walks the imports of every scoring entry point (`SCORING_ENTRIES`) and requires each file and its nearest `package.json` in that list (a dangling import fails), and `tools/repro-test.ts` requires them in the repro manifest. `lib/manifest-test.ts` also pins edgediff's path filter to the build differ's imports. `tools/repro-test.ts`
checks runtime imports against the Docker allowlist, read with Docker's own matching (a rule on a parent
directory covers its children; `**` covers dot-paths), checks that the image's last three instructions
are `WORKDIR /opt/graph-assay`, `COPY . .` and the ENTRYPOINT, and runs the real canonical
orchestrator/table code with offline subject shims, including expected differences and failed-index
manifests.

Oracle noise is recomputed from the committed labels snapshot (`labels/data/`,
every sample pooled) with `labels/noise.ts`; no labeller or credentials belong in
this path. It covers the whole labelled sample whatever `--repo` selects. `--split heldout` runs only with `--publish`, and `--publish` only with it: held-out repos are indexed only for published tables (SPEC §9), and the manifest records `split` and `publish`. JVM targets are outside this entry point's scope.

Run it from a clean clone (Linux amd64):

```sh
tools/pins-args > /dev/null && docker build --platform linux/amd64 $(tools/pins-args) -t graph-assay-repro .
mkdir -p repro-results
docker run --rm --user "$(id -u):$(id -g)" --security-opt seccomp=unconfined \
  -v "$PWD/repro-results:/results" graph-assay-repro --split dev
```

Add `--repo mux` (or `--repo requests`) for a smoke run: T1 replay, PyCG and T3 still run in full;
T2 covers only that repo. The run indexes all four canonical subjects (SPEC v8.0, §10). `--subjects` with fewer (a set must
include codegraph and code-graph-rag, whose runs the noise gate reads) gives development tables (`--strict`, which refuses the incomplete evidence `--canonical` refuses), the manifest records
`canonical: false`, and `--split heldout` is refused for any set but all four. The held-out publication run replaces `--split dev` with `--split heldout --publish`.
Each run needs an empty output directory. Results land under `/results`:
`tables.md`, `tables.json`, `t1/`, `t3/`, the oracle `work/`, `logs/` and `manifest.json`.
For a Go repository with nested modules, code-graph-rag's offline module cache is filled once per module; a nested
module whose download fails is listed in `manifest.json` under `goModuleDownloadFailures`
(repo, module, log) and the run goes on; a root module's failure, or any failure in a repo with a root go.work, stops it (#149).
`manifest.json`'s `masked` maps each repository to the tool config files `oracle/run.sh` removed from its clone (SPEC §11, #169;
usually `[]`); subjects that removed different files fail the run.
code-graph-rag's adapter isolates indexing with `unshare -rn`, which Docker's default seccomp
policy blocks; hence `seccomp=unconfined`. No host credentials or Docker socket are mounted.
The image runs as uid 1000, not root; `--user "$(id -u):$(id -g)"` runs it as you, so `/results`
is written as your user. `HOME` and the caches are under `/tmp` in the container, writable by any uid;
the tools and the checkout under `/opt` are root-owned and read-only to the run. A build without
the pins fails at its first `FROM`, and the build checks that every pin it took equals `pins.env`
(`tools/pins-args --check`), so the `pins.env` a manifest hashes is the one the image was built from.
Mount a host directory at `/results` (a bind mount, as above: a new named volume is root-owned and the run cannot write it); it must be writable by the run's uid, and the run says so up front if not.

## Maintenance Commands

- Type check: `npm ci --ignore-scripts` once per checkout (dev dependencies only), then `node bin/graph-assay check` includes `tsc -p .` over the TypeScript scripts (`tsconfig.json`'s `include`, less its `exclude`); `npm run typecheck` runs it alone. Keep both at zero errors; fix with TypeScript annotations that leave runtime behaviour unchanged (erasable syntax only: Node strips the types, it does not compile them). `node --check` parses a `.ts` file as plain JavaScript, so `check` syntax-checks `.mjs` files with it and leaves the `.ts` scripts to tsc.
- Oracle on every repo in a targets file (copy `oracle/targets.example.txt` to `oracle/targets.txt`; clone, subject index, cached SCIP index, oracle):
  `CODEGRAPH_BUILD=<codegraph.js> oracle/run-all.sh [targets file]`; one repo: `oracle/run.sh <name> <src> <ts|python|go|jvm> [ts project dirs...]`. `go` runs scip-go at the repo root (needs `go.mod` there and `go` on PATH); `jvm` runs `oracle/scip-java.sh`, which builds the project with Maven/Gradle inside Docker.
- Filed-bug fixtures against a build: `node fixtures/replay.mts <codegraph.js>`; another subject: `node fixtures/replay.mts --subject code-graph-rag default` (`default` = the subject's configured build). Endpoints match tool-neutrally (`lib/expect.ts` `present`): same last name, and container chains equal after dropping, from the longer one, leading segments that name no definition in that file (so `p::App::run` matches `App::run`, but `a::helper` never matches a top-level `helper`). `GUESSED` = a wrong edge is present only as edges the subject marks guessed (SPEC §4).
  Add `CODEGRAPH_KERNEL=1` to replay on the native kernel.
  Add `--canary --json replay.json` to compare each fixture with an anonymous copy carrying fresh
  marker comments; exit nonzero on changed verdicts, graph-identifier leaks or index errors.
  The Docker reproduction enables this for codegraph; peers can opt in explicitly.
  code-graph-rag's own findings are a separate set: `--root fixtures/cgr-candidates`; codebase-memory-mcp's:
  `--subject codebase-memory-mcp --root fixtures/cbm-candidates`. code-review-graph has no set of its own yet;
  replay the others with `--subject code-review-graph`.
- Native kernel without cargo: `tools/build-kernel-docker.sh <codegraph checkout>` (Docker, about 2 minutes;
  stages `codegraph-kernel/prebuilds/linux-x64/codegraph-kernel.node` and checks it loads).
- Oracle on a TS repo by hand:
  `scip-typescript index --output x.scip`, then `node oracle/oracle.ts <repo> x.scip out.json`.
- Oracle on a Python repo:
  `oracle/scip-python.sh <repo> x.scip`, then `ORACLE_LANG=python node oracle/oracle.ts <repo> x.scip out.json`.
Indexing large repos is memory-hungry. Run one index at a time; `oracle/run.sh` already runs SCIP under `nice -n 10`.

## Known Limitations

- **scip-typescript only indexes what a tsconfig `include`s.** `oracle/run.sh` therefore indexes a repo
  with a root `tsconfig.json` through `oracle/ts-cover.ts`'s project, which extends it and lists every
  tracked TS/JS file (`allowJs`, `noEmit`). The project is written at the repo root
  (`tsconfig.graph-assay-oracle.json`, untracked, removed after indexing), because TypeScript resolves `types`
  and `@types` from the top config's directory. Files the repo's own config leaves out, such as ky's `test/`
  and `test-d/`, are compiled with the root config's options. A repo without a root tsconfig or jsconfig is indexed through
  `oracle/ts-infer.ts`'s `allowJs` config (`.js` and `.ts` alike, even when a `.d.ts` is present, #149); a repo
  without a root tsconfig still needs its nested tsconfigs passed in, and project dirs given on the command line
  are indexed as given.
- **f-string and template-literal calls often land in `no-scip-ref`,** because the columns don't line up.
- **Adapter conformance counts codegraph and code-graph-rag only.** codebase-memory-mcp and code-review-graph get the
  generic checks, with no count against their own stores.
- **`tag-fixtures` untags a fixture with a stray file of another language.** A file with no extension (a
  `Makefile`, PHP's `artisan`) or a small helper in a second oracle language (a `.py` generator beside Go
  sources) leaves the whole fixture untagged; `.sh` and `.sql` count as neutral, so a Bash or SQL fixture with a
  `.py` helper would be tagged Python. No committed fixture is affected (`tools/triage/lang-test.ts` pins them).
- **`scip-java` builds the project.** That runs the project's own build plugins, so it only runs inside
  the pinned container. It picks the build tool itself and refuses a repo with two (spring-petclinic has Maven
  and Gradle): `oracle/scip-java.sh` then passes `--build-tool=maven`, or whatever `ORACLE_JVM_BUILD_TOOL` names, and the
  tool joins the SCIP cache key. Its Maven route swaps in its own `javac` through `-Dmaven.compiler.fork` and
  `-Dmaven.compiler.executable`; a POM that sets the compiler's `<fork>`, `<executable>` or `<compilerId>`
  itself wins, and the build succeeds with no index. Apache `commons-parent` does this from
  `commons.compiler.fork` / `commons.compiler.javac`, which the script points at scip-java's `javac` when the
  POM's own `<parent>` is `commons-parent` (a grandparent is not followed). Arguments after `--` replace scip-java's
  Maven goals, so the script passes them too (`--batch-mode clean verify -DskipTests`); these arguments also join
  the cache key. Anything else (javapoet's errorprone `compilerId`, say) still writes no index: the script then
  fails (exit 1), and its message, on whether Maven's compile lines show `forked`, is in the log run.sh prints.

## Scoring operations and history (moved from SPEC v0)

SPEC v1 keeps only scoring semantics. These operational details and history notes were in SPEC v0 and are kept here verbatim; section references inside them are to SPEC v0.

### T3 mechanics

**T3 robustness:** `bench/tables.ts --t3 <dir>` reads each chosen subject's `meta-<tag>.json` independently
of T1/T2 accuracy. The unit is one seed/relation run: `clean / eligible`, changed graphs, execution
errors, not-applicable transformations and unverified legacy evidence are reported separately.
Errors remain in the eligible denominator; N/A and unverified rows are excluded. Missing evidence
is `NOT RUN`, never a passing rate. Fixture seeds are a selected defect corpus, not a representative
sample of all projects or a general tool ranking.

`metamorphic/relations.ts` constructs identical decoy bytes from a deterministic lexical source
call/class-token inventory, not a subject's extracted nodes or unresolved names. Comments/strings
may contribute candidates; this is not a semantic parser. Valid ASCII identifiers and language-specific reserved-word/type-name
filters keep generated Python/TS/JS definitions syntactically usable. Empty inventories and
unsupported shift languages are N/A. Each run records `challengeSha256` over supported source bytes,
transformed bytes and the transformation implementation, independent of installation path.

The default relations are `decoy`, `shift`, `repeat`. Decoy/shift retain span-based edge multiset
comparison; repeat compares the full canonical graph using the execution-mode comparator. A repeat
may be graph-stable while raw ids or row order differ: `byteIdentical` hashes the capabilities/files/
nodes/edges/unresolved payload, excluding run metadata, and is reported separately. Setup failures
produce errors for every requested relation. A legacy run without a challenge fingerprint is
unverified; an empty legacy decoy challenge is N/A.

Tables preserve input adapter/challenge hashes and compare paired fingerprints. `--canonical` requires T3 inputs even if `--t3` was omitted. Canonical T3
requires a complete seed-by-relation matrix for every tabled subject, no execution errors or unverified
rows, and no unknown, mismatched or unpaired challenges. Canonical reproduction runs T3 for every
subject: metamorphic exit 1 is recorded graph differences, while exit 2 fails reproduction with
logs and a failed manifest. These measurements do not change T1/T2 scores or effect-size thresholds.

### Build-vs-build effect-size gate

**Build-vs-build effect-size gate** (`oracle/baseline.ts diff`, codegraph only):

| Metric | Material drop (REGRESSION); gains use the same thresholds |
|---|---|
| T2 strict precision or recall, per repo | At least 1.0 percentage point **and** at least 3 sites |
| T2 strict precision or recall, micro over comparable repos | At least 0.5 percentage point |
| T1 fixture verdict | Any `FIXED` -> `BROKEN`, `CHANGED` or `GUESSED`; the reverse is an improvement |
| T1 PyCG micro recall | At least 0.5 percentage point |

Thresholds are inclusive. For precision, whose denominator can change with the subject, the
site count for a drop is the larger of lost matches and added mismatches (reversed for a gain).
This counts a match becoming a mismatch once and also catches newly added wrong edges. Recall's
denominator is fixed by SCIP, so its site count is simply the change in `found`.

A repo whose missing-mode total changed is `INCOMPARABLE` and excluded from both micro pools
and per-repo gating: its oracle inputs changed. Missing repos or modes are also incomparable;
an undefined rate (zero denominator) is left out of that metric on both sides. Missing or errored
fixtures, absent PyCG runs, and changed PyCG expected totals are reported as incomparable too.

Overall: `REGRESSION` if any drop triggers, otherwise `IMPROVEMENT` if any gain triggers,
otherwise `NO MATERIAL CHANGE`. Every raw change is still printed. `--fail-on-regression` exits
1 only for a regression (diff errors exit 2); `--json gate.json` saves the verdict, triggers and
incomparables. a caller can use the flag and record the result in its manifest
under `gate`, separately from `stages`; a completed diff has stage status 0 even on a regression.
Without an earlier baseline the manifest gate is `NOT COMPARED`.

These are owner-selected alert sizes, not statistical significance: codegraph's repeat runs were
identical (P1b), so the floor controls materiality rather than sampling noise. The per-repo rule
keeps a small repo's break visible when large repos dominate micro averages; three sites suppress
single-site per-repo alerts. The micro rule catches smaller shifts spread across repos. Inputs
are assumed pinned as in the upstream loop; full corpus/scorer identity gating and peer-subject
gating are deferred. `lib/scores-test.ts` pins the boundaries and CLI behavior in `graph-assay check`.

### Oracle-noise labelling and history

**Oracle noise (§5, measured):** a stratified sample of call sites (agree, disagree, SCIP-only,
subject-only) is labelled blind by two models from different families (Claude Opus, GPT Sol), each
with read-only access to the repository and a shuffled, unattributed multiple choice (`labels/`).
Where both answer and disagree, a third model (GPT Astra) is asked; truth is a 2-of-3 consensus
(`cannot tell` never counts), and a site with none is `no-consensus`, reported with its rate and
never imputed. Astra shares Sol's family, so the tables report how often it sides with each.
Labellers are qualified first on known-answer fixture items, and their accuracies are published with
the noise rates (including the two candidates not used, Kimi and GLM).

**Diagnostic languages:** a language whose oracle is too noisy to score against is diagnostic: its
repos are shown per repo, marked, and left out of the T2 averages. The rule is mechanical: each
stratum of the labelled sample where SCIP answers is weighted by its share of the tabled run's sites
where SCIP answers (`labels/strata.ts` counts them from codegraph's and code-graph-rag's per-site
results; where one failed on a repo, from the other's alone, an approximation that shifts sites toward
agree; a language with no counted repo is not gated only when every tabled subject failed on all its
repos, in a canonical table every canonical subject, shown or not, so tables cut from one run agree
(`reason`: every canonical subject failed on every repo), where recall is 0 and precision undefined; tables without per-site results or missing a
codegraph or a code-graph-rag run are refused), and the language is
diagnostic when the 95% lower bound of the weighted "SCIP right where it answers" is under 80%, or a
stratum with at least 5% of the weight has under 20 labelled answers (`labels/score.ts` `noiseGate`). The tables list each language's weights, rate and bound. A rule change that lifts a language back needs a fresh
sample, never the one that found the noise: the new sample's `meta.json` retires that language's
items from the earlier one when samples are pooled.

History: on samples v1+v2 JavaScript was diagnostic (28/47, lower bound 45%): in missing-edge mode
SCIP stops at CommonJS member aliases (`Router = express.Router`, `var basename = path.basename`),
where no subject should link. The oracle now skips those sites in missing-edge mode only
(`skip-module-member-alias`; forward mode still scores them, since a subject linking such a call to
an unrelated same-named function is a real error). Fresh sample v3 (express, seed 2, no v2 site):
SCIP right 25/25 where it answers, lower bound 87%, so JavaScript is scored again. Those 25 are all
`agree` sites: the sample has no JavaScript site where SCIP answers and a subject disagrees, so it
says little about SCIP on wrong-target sites. Python 89%, Go 92%, TypeScript 86% (pooled lower
bounds, SPEC v4.0 and earlier).

SPEC v5.0 (#2) gates on the strata weighted by the tabled run's sites instead. On the v3.0 canonical
outputs TypeScript becomes diagnostic on both splits: its disagree and scip-only strata each carry
about a quarter of the weight with 2 and 9 labelled answers. Python, Go and JavaScript stay scored.
JavaScript stays by one site: SCIP answers at 16 of express's 329 SCIP-answering sites in the
disagree stratum (4.9%, under the 5% line), 13 of them from code-graph-rag-only records, and that
subject is not deterministic across runs. One more such site would make the unlabelled stratum
unmeasured and JavaScript diagnostic; a fresh sample of JavaScript disagreements removes the margin.

### Adapter provenance, canonical runs and determinism

**Adapter provenance:** fresh snapshots record `subject.adapterSha256`; fixture, PyCG, metamorphic,
oracle and differential JSON results record `adapterSha256`. `lib/provenance.ts` hashes the subject
adapter and shared registry, configuration implementation, snapshot implementation/schema and hash
helper, using relative paths and file bytes. The hash is independent of installation path and Git
metadata; a local edit changes it. It identifies adapter code, not the subject build or runtime
configuration, which remain separate inputs. Run/reproduction manifests record it too.

The oracle preserves the loaded snapshot's hash; baseline summaries and tables preserve their
inputs' hashes. Legacy inputs have unknown provenance (`null`), never today's hash. Tables retain
both forward/missing hashes and show mixed/unknown inputs; T1 hashes are recorded separately.
Frozen snapshot v1 inputs without the optional field remain valid.

**Canonical tables** come only from `tools/repro.ts` in the Docker image (`bench/tables.ts
--canonical`); any other run is a development run and says so. Measured 2026-11-07 on the dev split,
host vs image: T1 and oracle noise identical, codegraph identical except one click site where
scip-python 0.6.8 resolves a standard-library call on the host and not in the image (the Python
environment is an input), and code-graph-rag within its own run-to-run variation.

**Determinism:** code-graph-rag's guessed edges varied between runs of one build in one
environment for 0.5.0 and 0.7.1 (on the host); 0.7.180, measured in the reproduction image on the dev repos, did not
vary, and 0.7.1 has not been repeated in the image. 0.5.0, three fresh indexes: ky 72,050 / 72,043 / 72,042 edges, requests 156 / 156 / 155
guessed. 0.7.1 (2026-11-17, host, three fresh indexes of the dev work copies): ky 71,506 / 71,498 /
71,505 exported relationships (3,637 / 3,629 / 3,636 guessed call edges), requests 3,498 every time
(170 guessed). 0.7.180 (2026-12-01, in the image, three fresh indexes of each dev repo): identical every time, ky 71,595
exported relationships (3,697 guessed call edges), requests 3,501 (118 guessed), click 9,914 (924), mux 1,704 (194),
express 12,987 (1,957). Guessed edges are not scored, but one can move a site in or out of the guess-only sites; on
0.5.0 the effect was about 0.1 point, under the tables' precision, so a single run is reported and
the variation is noted. codegraph's repeat runs were identical in the P1b execution-mode differential (`graph-assay modes`).

### Canary mechanics

Fixture replay reads expectations outside the indexed copy. Copies exclude `expect.json`, stale
subject outputs, Git and agent-control files; symlinks are rejected rather than allowed to expose
evaluation answers. Ordinary fixture verdict and guessed-edge rules are unchanged.

`fixtures/replay.mts --canary` also indexes an anonymous directory copy with a fresh marker in
comments appended to supported source files. Existing source coordinates, filenames and symbol
names stay intact. It compares the original and canary fixture verdicts and checks that the marker
does not appear in graph node names/qualified names, edge references or unresolved names. JSON
records `canaries` separately from fixture verdicts: `PASS`, `FAIL` (changed verdict or marker leak),
or `ERROR` (including indexing failure or no supported source files). Any failed/errored canary or
empty fixture selection makes replay exit nonzero, even when the original fixture is `FIXED`.
PHP supports a single open block or a trailing closing tag (a fresh block holds the marker);
ambiguous mixed PHP/HTML templates fail explicitly rather than guessing the comment's lexical state.

Canonical reproduction runs codegraph canaries.
Peer canaries remain opt-in. code-graph-rag's guessed edges varied between runs of 0.5.0 and 0.7.1; the pinned 0.7.180
did not vary, but only the dev repos were repeated (three runs, in the image), and running them in the canonical
run would change what the reproduction refuses. SPEC v8.0 (four canonical subjects) left this unchanged: canaries stay
codegraph's only, an open decision (#135). Baselines
retain canary results, and a `PASS` -> `FAIL`/`ERROR` transition regresses (the reverse improves);
a missing canary run is incomparable. Fresh markers and anonymous directory names probe accidental
leakage and fixture-directory dependence; they do not prove freedom from benchmark memorization.
Held-out rotation and source-file/symbol renaming remain future work.

### Decided 2026-11-04 (SPEC v0)

1. Decorator applications count as calls in v0 (PyCG does too).
2. Columns stay in each oracle's own position encoding; the encoding is recorded per run.
3. Calls in test code are scored with the rest and also reported as a separate slice.
4. The 3-line tolerance is provisional until measured on the corpus (P3).

### P0 subject spike (SPEC v0 Appendix A)

GO. Installed with `code-graph-rag[treesitter-full]==0.5.0` (without `treesitter-full`, TS and Go
files become File nodes with no definitions). Indexed offline (`lib/sandbox.ts`, empty environment),
about 0.3 s per fixture; export via `cgr export -o g.json --repo-path <repo>`.

- Every CALLS / INSTANTIATES edge carries `line`, `col`, `end_line`, `end_col` (col = the callee
  name token, matching §2) and a `resolution` of `exact` or `heuristic`; both endpoints carry
  `path` and `start_line`. 12/12 edges across three fixtures; all map to {file, line, qname}.
- Python fixture: 9/9 edges agree with scip-python, including two codegraph misses
  (upstream codegraph 3240).
- TS fixture: links `parseInt(...)` and `new Response(...)` to an unimported export, as codegraph
  does (upstream 3238), but marks both `heuristic`: §4's synthesized-edge rule keeps them out of
  the main tables, so the rule must map each subject's own provenance flag.
- Go fixture: no edge for `new(Route).Host()`; `r := new(Route); r.Host()` links `Router.Host`
  (`heuristic`). The two subjects fail differently, which is what a benchmark needs.

<!-- docvet:anchors
--canary -> fixtures/replay.mts
--root -> fixtures/replay.mts
--t3 -> bench/tables.ts
CGQA_HARNESS -> labels/labellers.ts
GRAPH_ASSAY_LABEL_ISOLATION -> labels/labellers.ts
CODEGRAPH_BUILD -> oracle/run.sh
ORACLE_LANG -> oracle/context.ts
ORACLE_SCIP_CACHE -> oracle/run.sh
ORACLE_SHOW -> oracle/context.ts
ORACLE_TARGETS -> differential/shadow.ts
SCIP_BIN -> lib/config.ts
adapterSha256 -> lib/provenance.ts
challengeSha256 -> metamorphic/relations.ts
outside-scip -> oracle/forward.ts
receiver-fallback -> oracle/forward.ts
-->
