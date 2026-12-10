# Benchmark ground truth

This directory holds the documentary answer set for the three fixed benchmark
cases defined in `src/benchmark.ts`:

- `adobe-reader-documentation`
- `sidelineswap-transition`
- `fizz-multi-target`

`ground-truth.json` states what the pinned Git bytes say. It is documentation
evidence, not artifact evidence: no APK, APKM, XAPK, split, dex, native library,
device, or running application was inspected, and no provider or model call
produced it.

A named human must review and accept every finding before the set is used as a
benchmark answer key. Until then it supports development and fake-provider
dry runs only; it cannot unlock the unattended benchmark gate.

## What the ground truth contains

| Case                         | Scorable findings                | Excluded findings                |
| ---------------------------- | -------------------------------- | -------------------------------- |
| `adobe-reader-documentation` | 3 (`A-GT-1..3`)                  | none                             |
| `sidelineswap-transition`    | 3 (`S-GT-1`, `S-GT-3`, `S-GT-4`) | 3 (`S-GT-2`, `S-GT-5`, `S-GT-6`) |
| `fizz-multi-target`          | 5 (`F-GT-1..5`)                  | none                             |

Every finding carries:

- `requiredEvidenceIds`: only IDs from the frozen `BENCHMARK_CASES` catalogue,
- `citations`: exact commit, repository path, and line ranges.

A finding is scorable only when every byte it needs is reachable through one of
its case's evidence IDs. Each case's evidence list is frozen in
`src/benchmark.ts`; adding evidence means changing the case contract, not just
this file.

### Why SidelineSwap excludes three findings

`S-GT-2`, `S-GT-5`, and `S-GT-6` depend on `docs/sidelineswap/architecture.md`
bytes at `0f069c72c8dac311be8056005873c0d5d90d28a7`, and no fixed-case evidence
ID resolves to that revision. Citing `ev-sidelineswap-source-observations` proves
only what the 1.52.0 observation file asserts about those bytes, never that the
bytes say it. They are listed in `excludedFindingIds` with an
`exclusionReason` and must not be scored. Re-inclusion requires an explicit
evidence ID for that revision in the case catalogue plus verified bytes.

### Reviewer decision candidates

Each case carries a candidate `reviewerDecision` (`accept` for Adobe Reader and
SidelineSwap, `defer` for Fizz), a
`reviewerDecisionStatus: "PENDING-HUMAN-CONFIRMATION"`, and a rationale. The
accept candidates assume a reviewer fixture that is a fully supported
documentary delta citing exactly the case's required evidence IDs; the Fizz
fixture additionally asserts positive artifact descriptor presence, but the
packet provides no artifact evidence source to confirm or refute it, so its
candidate defers for the missing artifact evidence rather than rejecting a
contradiction. These are candidates, not attested human verdicts, and
reviewer-decision attestation remains unimplemented in the gate.

### Runner projection

`ground-truth.json` is a documentary superset, not the runner's closed input
type. `src/benchmark-runner.ts` accepts only `authoredBy`, `authoredAtIso`,
`method`, and `cases[].{caseId, findings[].{id, statement, requiredEvidenceIds},
reviewerDecision}`. The `citations`, `excludedFindingIds`, `exclusionReason`,
`reviewerDecisionStatus`, and `reviewerDecisionRationale` fields are review
extensions; a caller constructing runner input must project them out rather than
pass the file through unchanged.

## Scoring scope

Scoring asks whether a proposal is supported by the cited pinned bytes as a
documentary claim. The ground truth makes no artifact claim:

- Documentation assertions are `DOCUMENTED` or `DOCUMENTED-CLAIM`, never
  artifact verification.
- A committed observation with `presence: "documented"` is a source claim, not
  artifact evidence and not benchmark acceptance.
- No absence is inferred from a missing observation, a null `artifact`, or a
  null `versionCode`.

Accuracy is `supported / (findings + unexpected)`; the adjudication rules are in
the workspace `README.md`. No accuracy, token, wall-time, failure, or attempt
value belongs in this directory.

Each `BENCHMARK_CASES` entry now publishes the closed `focus` list rendered into
the worker prompt. A proposal outside that list is documentary context, not an
error: the adjudicator records its index in `ignoredProposalIndices`, never in
`unexpectedProposalIndices`. A proposal inside the focus list that asserts no
finding is unexpected and lowers accuracy. This keeps extra true observations
from being penalized while still measuring false or unsupported scoped claims.

## Manual baseline

A manual baseline is authored and measured separately from provider output and
is not stored here. For a non-model manual baseline, `totalTokens` and `timeMs`
may be `null`; do not invent a provider token count or wall time. Numeric
provider baselines remain supported. v2 collections carry their baseline in the
digest-bound collection input, so `benchmark finalize --baseline` is validated
but the stored baseline is authoritative. Finalize also writes the unsigned
`benchmark-review.json` reviewer manifest; `--reviewer-attestation` plus
`--reviewer-public-key` verify an offline Ed25519 signature over that exact
manifest before the run can report `gateEligible: true`.
