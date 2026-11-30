# Version Updates

Use this when a supported app version changes or when an app update may affect privacy observations or coverage. Patch authoring and compatibility are covered by the `morphe-patches` skill and its app-upgrade playbook; this reference covers the research delta.

## 1. Discover Before Editing

```bash
bun run insights:discover --write
bun run insights:plan
```

Read the plan result per target:

- `missing`: no accepted research for that target; it needs evidence and a reviewed record, not a copied record.
- `stale`: existing research no longer matches the current source/config; determine which claim changed.
- `up-to-date`: research exists for that target; still verify that the new artifact does not change an observation.
- `unresolved`: evidence or identity is incomplete; retain the reason and do not guess.

A newly supported version is not automatically researched just because a patch applies to it.

## 2. Pin the Exact Artifact

Record the exact package, version name, version code, variant and artifact bytes. `apk-lab insights evidence` asserts the target and rejects a mismatch with the artifact.

```bash
cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- inspect path/to/new-version.apkm
cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights scan path/to/new-version.apkm
cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights evidence \
  path/to/new-version.apkm \
  --target <target-id> \
  --package <package> \
  --version <version-name> \
  --variant <split-or-container> \
  --json <evidence-dir>/<package>/<version-name>.json
cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights verify \
  <evidence-dir>/<package>/<version-name>.json --artifact path/to/new-version.apkm
```

Do not infer presence from Play release notes, an SDK name, a class name alone, an older scan, or a patch's existence. A scan finding labelled `candidate` is not accepted presence. A `notDetected` entry means the reviewed selectors did not match the evaluated surface for that artifact, not that the mechanism is absent globally.

## 3. Decide the Research Delta

Compare the verified evidence with the current research for that app:

- **New implementation or category:** add a version-scoped observation with the exact evidence, scope, party and confidence rationale. Register the implementation only if it is genuinely a new global identity.
- **No longer detected on an examined surface:** record `not-detected-in-scope` with the bounded surface and evidence, or retain `unknown` if the surface was not fully evaluated. Do not claim global removal.
- **Changed coverage:** if a patch's options, targets or mitigation scope changed, add a new release-bound coverage record or candidate as appropriate. A patch removal does not prove the underlying SDK disappeared.
- **No research-impacting change:** record why the source change does not affect the claim, with the comparison and evidence. This is a no-impact decision, not a bypass.

If the evidence is insufficient, leave the version unresolved with an explicit limitation. Never interpolate across versions or variants and never copy a prior evidence document into the new version.

## 4. Record Observations and Coverage

Write version-specific observations under `insights/apps/<packageName>/<versionSlug>/observations.json` using the schema and canonical serialization. Keep original-app observations separate from coverage:

- Observations answer what the original app contains for that version.
- `coverage-candidates.json` holds documented, unresolved patch claims with null bindings.
- `coverage.json` holds release-bound coverage with exact metadata, source, closure and configuration bindings.

Append corrections with `supersedes`; never rewrite an accepted observation in place. Retain full history, including records for versions that are no longer supported. For coverage succession, use the schema's `predecessor`/one-time `supersededBy` mechanism only with a successor.

## 5. Validate Before Commit

```bash
bun run insights:check
bun run insights:status
```

Both are offline and deterministic. `insights:check` validates the local dataset and metadata join; `status` returns the same report labelled for status. Reports distinguish errors from warnings and include limitations such as an unverified enforcement policy, candidate-only analyses or missing trusted-boundary controls.

If a check reports missing or stale research, fix the research or report the blocker. Do not lower the check, suppress the diagnostic or mark a candidate as accepted to get a passing exit. A passing local check does not authenticate artifact provenance, approve a claim or make the research publishable.

## 6. Commit

- Use `bump(<app>): ...` for a supported target version bump; never `fix` or `chore`.
- Include the exact artifact evidence reference, the research delta (or the recorded no-impact reason), and the commands run in the change description.
- Keep raw artifacts, extracted code, private paths and credentials out of the commit.
- The review engine may produce allowlisted proposals; explicit operator action is still required to apply/publish them. Never describe a proposal or draft as published research.

## When Not to Add a Record

Do not add an observation merely because a patch exists, an app uses a known SDK, or a newer version is presumed to behave like the previous one. Do not create coverage from a candidate without release/source bindings. Do not treat a documented source claim as artifact verification. Absence of evidence remains `unknown`, not `not-detected`.
