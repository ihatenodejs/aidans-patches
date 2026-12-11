# Insights Artifact Reports: Static Detection, Evidence & Verification

`apk-lab insights` produces deterministic, artifact-scoped static reports for the `insights/` research dataset. It reads an original APK/APKM/XAPK/APKS container, evaluates exact selectors from the versioned static catalog, and can record or verify an evidence document. It never executes the target, observes traffic, exercises runtime behavior, or proves a patch works.

Use this reference for artifact evidence. Research acceptance, coverage and review rules live in the `privacy-insights` skill.

---

## 1. Command Surface

Run from the repository root. All five subcommands print human-readable text unless `--json [FILE|-]` is supplied; canonical JSON key order and sorted arrays are part of the output contract.

```bash
# Detect catalog selectors and emit the scan report
cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights scan \
  path/to/app.apkm --json /tmp/scan.json

# Assert an exact target identity and record a target-scoped evidence document
cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights evidence \
  path/to/app.apkm \
  --target geocaching-play \
  --package com.example.app \
  --version 1.2.3 \
  --variant config.arm64_v8a \
  --json insights-evidence/app/1.2.3.json

# Verify the document alone, then re-inspect the artifact bytes
cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights verify \
  insights-evidence/app/1.2.3.json --json
cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights verify \
  insights-evidence/app/1.2.3.json --artifact path/to/app.apkm

# Compare two records and aggregate records for one app
cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights compare older.json newer.json --json
cargo run --locked --quiet --manifest-path tools/apk-lab/Cargo.toml --bin apk-lab -- insights report evidence/*.json --app com.example.app --json
```

`--target` is required by `evidence`; `--package` and `--version` must equal the inspected artifact identity. `--variant` is optional but, when present, must equal the container format (`APK`, `APKM`, `XAPK`, `APKS`) or a split name. `--candidate-revision` is optional and, when present, must be exactly 40 lowercase hexadecimal characters; it is not required for verification.

Exit codes: `0` success; `2` usage, missing artifact/evidence file, or unavailable host tool; `3` invalid or tampered evidence, unsafe/unparseable artifact, catalog/registry integrity failure, digest mismatch, missing split, or target/variant mismatch; `4` filesystem failure. Domain failures print `Insights error: ...` and write no success output.

---

## 2. Evidence Document Shape

`insights evidence` writes exactly these top-level keys:

| Key              | Meaning                                                                                             |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| `schemaVersion`  | Evidence schema version.                                                                            |
| `kind`           | `apk-lab-insights-evidence`.                                                                        |
| `target`         | `targetId`, exact package, version, version code, variant, and `candidateRevision` or `null`.       |
| `artifact`       | Container format, artifact SHA-256, size, signer SHA-256 or `null`, and per-split name/digest/size. |
| `catalog`        | Catalog id, version, and canonical SHA-256.                                                         |
| `inspection`     | Tool version, evaluated surfaces (`scope`), and static-inspection `limitations`.                    |
| `findings`       | Matched implementations with category, party, presence label, and matched surfaces.                 |
| `notDetected`    | Reviewed implementations whose evaluated selectors did not match, with the scope actually examined. |
| `evidenceDigest` | Digest over the canonical document, recomputed by `verify`.                                         |
| `generatedAtIso` | `null` by default; no timestamp is retained unless explicitly generated.                            |

The document contains no filesystem paths, artifact bytes, credentials, or timestamps by default. Splits are exactly the inspected splits; a plain APK is one `base` row.

---

## 3. Labels and Absence Semantics

- `reviewed-static-presence` is emitted only for an implementation registered in `insights/registry/implementations.json`.
- Every other catalog hit is `candidate`; it is an unreviewed static match, not an accepted research claim.
- `party` is `first-party` or `third-party` from reviewed registry ownership; an unregistered candidate is `unknown`. Registry ownership is global inventory, not the app-specific observation party.
- `notDetected` is scoped: it lists only reviewed implementations whose selectors were evaluated on a fully inspected surface and did not match. It is never a global "not installed" claim.
- A registry implementation with no catalog signature produces no absence row.
- Selectors are exact matches. Generic strings such as `analytics` do not match a class descriptor or a specific SDK string.

Presence labels describe static evidence only. `reviewed-static-presence` does not mean runtime-observed, and `notDetected` does not mean the mechanism is inactive or absent from every version.

---

## 4. Limitations and Failure Modes

Every document states static inspection only: no traffic or runtime observation and no patch-effect evidence. A report cannot establish data transmission, consent behavior, mitigation, or patch success.

- **Incomplete DEX evaluation:** each `.dex` member is structurally checked before string/type/class tables are read. A truncated or malformed member records a limitation naming the split and member, suppresses `notDetected` claims for `dex-class` and `dex-string`, and narrows affected absence scopes. If DEX members exist but none parse, the command fails closed with exit `3`. An artifact with no DEX members is not malformed.
- **Incomplete manifest evaluation:** if any split manifest cannot be decoded for a manifest surface, the command records the split, removes `manifest-component` and `manifest-permission` from `inspection.scope`, and suppresses absence claims spanning those surfaces. Matches from decodable manifests are still reported.
- **Catalog/registry drift:** `verify` recomputes the evidence digest and joins catalog id, version, and canonical digest against the available catalog, then rechecks reviewed/candidate labels and selector scopes. Changed catalog bytes fail verification.
- **Artifact drift:** with `--artifact`, `verify` re-inspects bytes and recomputes artifact and per-split digests, then checks package, version name, version code, and variant. Missing splits or changed bytes fail closed.
- **Candidate-only scans:** `scan` and `evidence` results are static evidence inputs, not accepted observations. Do not copy a candidate label into research as reviewed presence.

A digest mismatch or a changed artifact is a stop condition. Re-acquire or re-inspect the exact original bytes; never edit the document or replace recorded digests to make verification pass.

---

## 5. Managed Workspace Rule

`apk-lab insights` is read-only over the artifact and creates no workspace. Do not unzip the artifact manually to "check" a selector or add ad hoc extraction directories: use `insights scan`, `inspect`, `analyze`, or `strings` as appropriate. All extraction and decompilation that does need a workspace must run through the managed `.apk-lab/<package>/...` manager and be cleaned with `apk-lab clean` (see `skill://apk-lab/references/toolchain.md`). Never `rm -rf` a workspace. Raw artifacts and extracted bytes stay out of Git; only sanitized evidence documents belong in the research evidence directory configured for the review engine.
