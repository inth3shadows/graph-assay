# Notes for coding agents

Read [README.md](README.md) for what graph-assay is and [TECHNICAL.md](TECHNICAL.md) for every file.
[SPEC.md](SPEC.md) defines what is scored; code follows the spec, not the other way round.

## Verify

- `node bin/graph-assay check` is what CI runs (after `npm ci --ignore-scripts`): syntax checks, `tsc` over the TypeScript scripts, fixture validation, oracle self-tests
  with the rule-mutation pass, and every hermetic test. It needs no tool build. Run it before
  every commit and quote its last line.
- A change to an oracle rule needs a self-test case under `oracle/test/` that fails without it.
  `--mutate` fails the check if any rule can be removed without breaking a test.

## Do not change without a deliberate version step

- `SPEC.md` semantics: bump `SPEC_VERSION` in `lib/spec.ts` and SPEC.md together (`lib/spec-test.ts`).
- `corpus/v3.txt`, `corpus/v4.txt`: preregistered (#108, #149); `tools/repro.ts --corpus v3|v4` reads them. v4 supersedes v3
  for the held-out run (`corpus/ERRATA.md`).
- `corpus/v1.txt`, `corpus/v2.txt`: preregistered; their sha256 is recorded in reproduction manifests.
- `labels/protocol.json` and the files it pins: `node labels/protocol.ts` must exit 0; `--update` makes
  a new protocol.
- `schema/*.json`: the snapshot and expectation contracts every scorer and adapter relies on.

## Conventions

- Scorers read snapshots only. Tool-specific code lives in one adapter per tool (`lib/subjects/`);
  adding a tool never changes a scorer.
- A fixture is a directory with sources and an `expect.json` (`schema/expect.v1.json`):
  `wrong` edges the bug produces, `right` edges a fix should produce. A decoy fixture (#186; unrelated to the
  metamorphic `decoy` relation) guards a heuristic-edge PR instead: `"decoy": true`, one `wrong` edge, the guess
  the PR's heuristic should not make, and `right: []`. It reads FIXED until a build links the decoy: GUESSED when
  the build marks that edge as a guess, BROKEN when it asserts it, and CHANGED when its caller guesses, by that edge
  kind, a node named like the target but not it, outside the caller's own span unless the caller is a file (a renamed
  or moved target, #217). Validate with
  `node bin/graph-assay expect`. codegraph fixtures go in `fixtures/oracle-candidates/`; other tools'
  in their own set (`fixtures/cgr-candidates/`).
- Linking fixtures upstream: after a codegraph fixture PR merges, run `node tools/fixture-links.ts`
  (exit 1 lists open upstream issues and PRs a fixture covers whose thread links no fixture) and link each
  by hand: our issue's body gets a dated `Edit` line, someone else's PR gets a comment. It posts nothing. It leaves
  decoys out: a decoy is never linked upstream by hand; it reaches the PR it guards only through a PR-watch draft
  when the PR's head makes the guess it guards against (#216).
- Every path comes from `lib/config.ts`; no hard-coded home paths.
- Review leftovers (findings a review leaves open after its PR merges) go into the open issue for their harm
  class, as items under a `From #<PR>` heading, never into a new issue per PR: `harm:score` #262, `harm:isolation`
  #263, `harm:robustness` #264, `harm:output` #265, `harm:code-health` #266. A finding gets its own issue only when
  it is one bug with a repro; give it its class's `harm:*` label and `.github/workflows/harm-routing.yml` makes it
  a sub-issue of that class's issue (changing it to another class's label moves it; removing it detaches it). A new
  kind of check or subject is an idea, not a finding: `idea` #261, the roadmap, routed the same way, so the roadmap
  lists only issues labelled `idea`. Label case does not matter. A class issue's sub-issues are exactly the issues
  carrying its label: any routing run on an issue with no class label detaches it, including one attached by hand.
  A run that cannot attach fails with GitHub's reason and the class issue's sub-issue count, and a closed class issue
  fails the run; when a class issue is closed or full (GitHub caps the sub-issues of one issue), open a new issue for
  that class and change its number here and in the workflow.
- Indexing runs in a sandbox (temp HOME, telemetry off); see [SECURITY.md](SECURITY.md) before
  running anything on an untrusted repository.
