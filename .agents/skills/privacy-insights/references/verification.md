# Verification

Research verification is layered. Passing one layer does not imply the next.

| Layer                       | What it checks                                                                                                                                                                | What it does not establish                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `contract.schema.json`      | Structural shape, enums, required fields                                                                                                                                      | Semantics, external facts, history                                    |
| `validateDocument`          | Schema plus deterministic single-document semantics: ordering, evidence/type-kind compatibility, identity, unknown pointers, fingerprints, in-document links, decision chains | External evidence, cross-document joins, publication                  |
| `loadDataset`               | Canonical bytes, paths, slug/ID collisions, registry references, certain cross-document conflicts                                                                             | Trusted Git history or release provenance                             |
| `writeDatasetDocument`      | Append-only change against the current local document, then atomic write                                                                                                      | Trusted base/head comparison or approval                              |
| `insights:check` / `status` | The above plus compiled-metadata joins and optional analyses                                                                                                                  | Artifact authenticity, reviewer independence, publication eligibility |
| `apk-lab insights verify`   | Evidence digest, catalog digest, labels/scopes; artifact and split digests with `--artifact`                                                                                  | Traffic, runtime behavior, patch effect or claim acceptance           |

## Local Commands

```bash
bun run insights:check
bun run insights:status
bun run insights:generate --channel stable
bun run insights:check --help
```

`check` and `status` return the same validation report labelled with their command name. `generate` additionally returns a diagnostic metadata inventory as JSON and CSV with `publicationEligible: false`; it is not a research or release export and is omitted when metadata or dataset loading fails.

Default inputs are repository `patches-list.json` and `insights/`. `--metadata` and `--dataset` override them. `--metadata-kind committed-snapshot|fresh-compiled` is a caller-supplied label, not proof of a fresh compile. `--base-metadata` and `--base-dataset` are local comparisons, not a trusted base. `--historical-metadata <sha256>=<path>` supplies exact historical bytes; the digest establishes byte identity, not release provenance.

## Workflow

1. Run `bun run insights:check`.
2. Read errors before warnings. An error blocks; warnings alone do not set a failing exit status.
3. Fix the research document, not the diagnostic. Regenerate derived manifests with `bun run insights:discover --write`; never hand-edit generated metadata or manifests.
4. Re-run the narrow check. Do not claim success from a partial or interrupted output.
5. If a required input or tool is unavailable, report the blocker and mark the research unverified. Do not weaken the check.

Use `apk-lab insights verify <evidence.json> --artifact <artifact>` whenever the claim depends on artifact evidence. That verifies the recorded static report against the exact bytes; it does not verify any research decision.

## Enforcement and Diagnostics

The dataset may carry an approved enforcement policy record at `insights/policy/enforcement.json`. Local commands load it automatically. Verification rehashes the exact compiled metadata and every baseline-listed document; any digest mismatch or missing file fails closed.

- When no record verifies, the global `INS014` authorization error remains blocking.
- When the record verifies, baseline documents whose bytes match their recorded digests stay historical-stage and keep their existing gaps as warnings.
- New or changed research documents are enforced at the error stage: missing or non-accepted version-specific evidence, missing independent accepted decision chains, and unsupported version-code or variant claims are errors with remediation guidance.
- Exceptions must bind exact scope, expiry and approver; expired or over-broad exceptions fail closed rather than being skipped.

A present record that fails verification is itself a blocking approved-policy error. Byte verification is local and deterministic; it does not prove artifact provenance, release authenticity, reviewer independence or publication authorization.

The Android CI inventory is an offline pre-baseline warning stage. It preserves `INS014` but counts that limitation as a warning for its own exit status; other errors still fail. A passing warning stage is not research approval.

## Candidate-Only Analyses

Some optional analyses are explicitly candidate-only and `publicationEligible: false`:

- `--rollout-input <path>` evaluates a caller-supplied baseline, targets, evidence, reviews, exceptions and date. It checks digest bindings and relationships but authenticates none of them, and it does not suppress `INS014`.
- `--base-revision <full-oid> --head-revision <full-oid> --repository-root <path>` runs conservative source-closure/freshness analysis over Git objects. The caller selects inputs; completeness is unverified.
- For `generate`, `--release-binding <path>` and `--dataset-revision <full-oid>` produce a local projection with separate JSON/CSV digests. The supplied revision does not prove the local dataset matches it, and the binding does not prove a release exists.

A candidate-only pass is advisory. It never authorizes publication, release or a mitigation claim.

## Boundaries

Validation and aggregation in required CI must be deterministic, offline and model-free. They must not require network access, private credentials or model inference. Trusted base/head history, authenticated compiled metadata, provenance, reviewer independence, complete source closure, redaction review and a protected publication boundary are separate controls; do not claim they exist unless they are implemented and verified.

`validateDocument` validates one parsed document. Do not describe its success as artifact verification, dataset acceptance or release approval.
