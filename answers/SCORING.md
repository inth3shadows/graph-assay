# Answer-track scoring draft (#242)

This draft is evaluated on dev. The [preregistration](PREREGISTRATION.md) fixes which functions are sampled
and how each CLI is asked. The declared SPEC still governs the stored-edge tracks. Fix the answer scoring rules
on dev before scoring the frozen held-out answers.

## Question and evidence

A question is one sampled function and one direction (direct callers or direct callees). The oracle answer is
the set of matching endpoints in the frozen sample. Recompute those pairs from the pinned SCIP indexes and
refuse a sample whose pairs differ. Capture the sample and per-repo snapshot hashes before asking the questions
and verify them again after collection. The scorer requires these capture hashes and checks them against its
inputs. Reject a different subject build, mismatched node coordinates, duplicate responses and responses outside
the sample. Where the collector synthesized a file node, verify that its file appears in the snapshot.

Map answer nodes and stored edges with the existing function-pair definition mapping, including module-level
callers. Count explicitly labeled imports and references separately. These rows take a visible slot and earn
no call credit. Deduplicate the remaining items by mapped definition. For precision, a mapped endpoint in the oracle set is
correct. Another mapped endpoint is judged wrong when the oracle has a reference named like the callee in the
caller. An endpoint with only decorator calls, or with no such reference, is unaligned. Count rows that do not
map to a definition separately. The draft uses the frozen oracle dump's missing-site projection, which omits
skipped sites as direct evidence. A same-name reference can still make an absent pair judged.

An explicit query error, an absent response or a response to a confirmed different definition earns zero
recall on a question with an oracle answer. A tool that gives no mappable target identity can still receive
credit for correctly mapped endpoints. Report unknown target identities and confirmed wrong targets. Record
ambiguity and instability separately. Score the first response because the CLI collector saves its items.

## Measures

- Precision is correct divided by judged returned definitions. Unmapped rows and oracle-silent pairs have
  separate counts. Recall is correct divided by the size of the oracle answer.
- If the CLI reports truncation and shows at least one item, normalize cut-off recall by the smaller of the
  number of visible items and the oracle answer size. Use the full oracle answer size for every other response.
  Report full recall alongside it.
- Undefined ratios are shown as dashes in the table and null in JSON. Micro measures sum counts before dividing.
  Macro recall averages questions with a nonempty oracle answer. Include every planned question in coverage
  and recall denominators, even if it has no result.
- Report the same precision and recall for asserted stored pairs from the snapshot, including when the CLI
  returns an error. The sampled answer track and stored-edge tracks have separate scores.

## Dev commands

```sh
node answers/capture.ts <subject> <sample.json> <scratch-dir> <answers.json>
node answers/score.ts <sample.json> <answers.json> <scratch-dir> <scip-dir> <corpus-file> <score.json>
```

The sample comes from `answers/sample.ts`. Before capture, populate the scratch directory with
`<subject>/<repo>/repo` and `snapshot.json` from `answers/index.ts` for every sampled repository. The stored
baseline covers the full sample even if `ASK_REPOS` limits which queries the collector runs. Capture wraps the
frozen `answers/ask.ts` collector. Older raw answer files lack the capture hashes and are refused by the draft
scorer. Use the SCIP directory from the same corpus run. The scorer prints a table for both directions and writes
a draft result with per-question counts, coverage, and hashes of the corpus, sample, answers, SCIP indexes, and
subject snapshots.
