# Historical Backfill

Historical work reconstructs what the repository declared and what research is still missing. It does not establish that an APK was released, acquired, inspected or verified, and it never invents a target.

## Discovery

`insights:discover` enumerates the reachable commit graph, release commits and tags, historical generated metadata snapshots, Kotlin compatibility declarations, documentation and scoped commits. It reads local Git objects read-only and never fetches.

```bash
# Write the deterministic manifest atomically to insights/historical/backfill-manifest.json
bun run insights:discover --write

# Emit discovery JSON to stdout without writing
bun run insights:discover

# Pin an explicit repository/head/metadata input
bun run insights:discover --repository-root . --head-revision <full-lowercase-commit-oid> \
  --discovery-metadata patches-list.json --write
```

The manifest is a generated export, not a research document or schema kind. Never hand-edit it; regenerate it after the repository history changes and commit it only with a pinned source reference when the repository policy requires that.

Discovery treats historical metadata and source as untrusted bytes and parses them conservatively. Missing objects, shallow history, unparseable snapshots, unresolved declarations and ambiguous renames are reported as diagnostics, not repaired or guessed:

- `DISCOVERY_SHALLOW_HISTORY`
- `DISCOVERY_MISSING_BLOBS`
- `DISCOVERY_METADATA_UNPARSEABLE`
- `DISCOVERY_DECLARATION_UNRESOLVED`
- `DISCOVERY_RENAME_AMBIGUOUS`
- `DISCOVERY_VERSION_CODE_UNRESOLVED`

A target no longer declared at the discovery head has a closed declaration interval; that is declaration history, not proof that support ended in an artifact or an APK release date. Chronology, semantic version order and actual APK release dates are three different facts. An equivalent metadata blob is deduplicated by blob identity while its support intervals and channel provenance are retained.

## Planning

`insights:plan` joins the manifest to accepted research in the local dataset and reports each target as `missing`, `stale`, `up-to-date` or `unresolved`, with reviewed/unreviewed counts, predecessor dependencies and independent branches.

```bash
bun run insights:plan
bun run insights:plan --manifest insights/historical/backfill-manifest.json
```

Planning is always a dry run with no model calls. Its estimated work units are heuristic; it does not fabricate token costs or claim that a target was accepted. `reviewed` means an independently accepted decision exists; planning does not create one.

## Review-Engine Backfill

The review engine reads the same manifest and dataset but keeps its operational state disposable.

```bash
# Deterministic review-task discovery
bun tools/insights-review/src/cli.ts discover

# Inspect the ladder
bun tools/insights-review/src/cli.ts plan --dry-run
bun tools/insights-review/src/cli.ts backfill --mode plan
bun tools/insights-review/src/cli.ts backfill --mode report

# Dry-run the accepted-delta write plan; writes nothing
bun tools/insights-review/src/cli.ts backfill --mode apply --dry-run

# Execute batch work under the same controller; exits 3 while work remains
bun tools/insights-review/src/cli.ts backfill --mode run
```

`backfill --mode plan` orders current/supported work before transitions and excludes unresolved/terminal work from the dispatch cap, reporting every skipped task with its reason. `report` shows per-app discovered, accepted, stale, blocked, failed, unresolved and skipped counts plus remaining gaps and a resume command. `apply` writes only `completed-accepted` proposals to allowlisted observation, coverage or candidate paths; conflicting documents fail before any write, the base fingerprint is rechecked, and a moved dataset is refused as `stale-base`. Equal content is `unchanged` and never rewritten. `--dry-run` reports the plan without writing.

A missing or unparseable manifest, unsafe path or unpinned revision blocks affected tasks with explicit reasons. Never fill a gap from a neighboring version, a semver ordering or a release-note claim.

## Backfill Rules

1. Backfill one identified gap at a time; retain the exact source citation or artifact evidence.
2. Unknown release/source bindings stay null; unresolved claims belong in `coverage-candidates.json`.
3. Do not convert a historical declaration into proof of artifact support, release provenance or accepted mitigation.
4. Do not delete or rewrite historical records to make planning look complete.
5. Accepted proposals still require the applicable independent review; a successful backfill command is not acceptance or publication.
