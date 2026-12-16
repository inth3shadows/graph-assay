---
name: Work item
about: A bug, a change or a new check that someone will build
---

## Build brief

<!-- Settled before anyone writes code, with the maintainer's go on record (AGENTS.md, step 2). Reviewers check the
     work against it as it stood when building began. Results of a tool inside its notice period stay out (step 7). -->

- **Done when:** checks anyone can observe: a command and what it prints, a verdict, a table cell.
- **Approach:** the chosen design, in a line or two. **Rejected:** each alternative and why, with links to attempts
  that were reverted. **Prior art:** who solved this before (a project, paper or tool) and what is taken or left, or
  "none found" with what was searched.
- **Invariants:** what holds before and after the change. Reviewers check these; they are not new goals.
- **In scope / out of scope:** the inputs it must handle. Each out-of-scope line cites the maintainer's ruling (date or
  link); a review finding there is low, unless it is a vulnerability or breaks isolation.
- **Size:** one PR, or how the work splits into PRs.
- **Risk:** score, isolation, process (signals, files, containers) or output. Isolation and process work starts
  with a probe that runs, before the design is fixed.
- **Round 0:** a link to the issue comment with the design review's findings and how each closed (AGENTS.md step 2),
  or "skipped:" and why no item needs a design choice.
- **Ready:** yes, with a link to the maintainer's go; or `needs-design:` and the one question to settle first (the
  issue then carries the `needs-design` label, removed with the go).

## What happens

Expected, actual, and a repro on `main` at a pinned commit. Say what SPEC.md says about it.

## Related
