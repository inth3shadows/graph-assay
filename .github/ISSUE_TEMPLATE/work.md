---
name: Work item
about: A bug, a change or a new check that someone will build
---

## Build brief

<!-- Settled before anyone writes code (AGENTS.md, step 2). Reviewers check the work against it. -->

- **Done when:** checks anyone can observe: a command and what it prints, a verdict, a table cell.
- **Approach:** the chosen design, in a line or two. **Rejected:** each alternative and why, with links to attempts
  that were reverted.
- **Invariants:** what holds before and after the change. Reviewers check these; they are not new goals.
- **In scope / out of scope:** the inputs it must handle. Anything outside them is a known limit by the maintainer's
  ruling, so a review finding there is low.
- **Size:** one PR, or how the work splits into PRs.
- **Risk:** score, isolation, process (signals, files, containers) or wording. Isolation and process work starts
  with a probe that runs, before the design is fixed.
- **Ready:** yes, or `needs-design:` and the one question to settle first.

## What happens

Expected, actual, and a repro on `main` at a pinned commit. Say what SPEC.md says about it.

## Related
