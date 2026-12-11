---
name: privacy-insights
description: Evidence-based privacy research for the Git-tracked insights/ dataset: recording original-app observations, release-bound patch coverage, historical backfill, verification and the insights review engine. Use before or alongside app version upgrades, patch coverage claims, or any change under insights/.
---

# Privacy Insights: Evidence, Coverage & Review

This skill governs research under `insights/`: what an app contains, what a patch configuration claims to address, how that claim was verified, and how the deterministic tools validate or propose changes. Read `insights/AGENTS.md` and `tools/insights-review/AGENTS.md` for module-local boundaries. The research contract lives in `insights/README.md`, `methodology.md`, `architecture.md`, `schema/README.md` and the ADRs; this skill is a navigation and workflow layer, not a substitute for those documents.

Research is separate from patch authoring. A patch can apply successfully while its privacy claim remains unproven; an observation about the original app is not evidence that a patch changed traffic.

## Hard Rules

1. **Exact identity only.** Every observation and coverage claim binds an exact package, version, variant and, where applicable, metadata/channel/configuration. Never interpolate between versions, variants or signer digests.
2. **Separate the three questions:** original-app presence (observation), patch coverage (what a configuration addresses), and verification (what was actually tested). One does not imply another.
3. **No copied evidence, no weakened checks.** Prior evidence does not transfer to a new version. Do not relax a schema, fingerprint, digest or compatibility check to make research pass. If evidence cannot be obtained, retain the uncertainty and stop that claim.
4. **Static is not runtime.** `apk-lab insights` reports static detection only. `not-detected-in-scope` never means globally absent, and a successful patch application is not proof of mitigation.
5. **Retain history.** Observations, candidates and coverage are append-only; correct with `supersedes` and the schema's one-time `supersededBy` link, never by rewriting history.
6. **Proposals are not publication.** The review engine writes allowlisted proposals. Publication requires explicit operator action; no command auto-commits, auto-merges or auto-releases.
7. **A no-impact review is not a bypass.** It is an evidence-backed judgement about a specific claim and source change, recorded and independently reviewed. It does not excuse missing research or skipped checks.

## Workflow

1. **Discover stale work** before editing an app or coverage claim:

   ```bash
   bun run insights:discover --write
   bun run insights:plan
   ```

2. **Collect exact evidence** from the original artifact:

   ```bash
   cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights scan path/to/app.apkm --json /tmp/scan.json
   cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights evidence path/to/app.apkm \
     --target <target-id> --package <package> --version <version-name> --json <evidence-dir>/<package>/<version-name>.json
   cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights verify \
     <evidence-dir>/<package>/<version-name>.json --artifact path/to/app.apkm
   ```

3. **Record or correct** the version-specific observation and, when established, release-bound coverage. Put unresolved documented claims in `coverage-candidates.json`, not accepted coverage.
4. **Validate offline** before committing:

   ```bash
   bun run insights:check
   bun run insights:status
   ```

5. **Use the review engine only as a proposal path.** Inspect with `discover`, `plan --dry-run`, `backfill --mode plan|report`, then `apply --dry-run`; explicit operator publication is separate.

## Reference Map

Read only the reference needed for the task:

| Task                                                        | Reference                                                |
| ----------------------------------------------------------- | -------------------------------------------------------- |
| Document kinds, taxonomy values, IDs, ordering              | [Taxonomy & schema](references/taxonomy-schema.md)       |
| Evidence kinds, provenance, artifact reports, redaction     | [Evidence rules](references/evidence.md)                 |
| Discovery manifest, stale work, review-engine backfill      | [Historical backfill](references/historical-backfill.md) |
| Upgrading a supported app version                           | [Version updates](references/version-updates.md)         |
| Coverage claims, candidates, release binding, carry-forward | [Coverage](references/coverage.md)                       |
| Validation boundaries, diagnostics, enforcement             | [Verification](references/verification.md)               |
| Review engine commands, proposals, publication gate         | [Review engine](references/review-engine.md)             |

## Boundary

The local research commands are deterministic and offline. `bun run insights:check`, `status`, `generate`, `discover` and `plan`, and the review engine's discovery, planning, backfill reporting and dry-run paths do not require network access or credentials. Some review-engine execution paths are intentionally disabled or operator-attended; they never become a prerequisite for validating ordinary research. Do not add model inference, network calls or private credentials to the required research checks.
