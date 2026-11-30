# Taxonomy & Schema

The structural contract is `insights/schema/contract.schema.json` (JSON Schema draft 2020-12). `insights/schema/README.md` states ordering and semantic obligations; `scripts/insights/types.ts` describes wire shapes but is not the validator. Read the schema README and relevant ADRs before inventing a field, enum value or sort order.

## Document Kinds

| Kind                      | Path                                                          | Meaning                                                               |
| ------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------- |
| `provider-registry`       | `insights/registry/providers.json`                            | Global provider identities.                                           |
| `implementation-registry` | `insights/registry/implementations.json`                      | Global implementation identities, ownership, aliases.                 |
| `taxonomy`                | `insights/registry/taxonomy.json`                             | Closed enum values and descriptions.                                  |
| `observations`            | `insights/apps/<packageName>/<versionSlug>/observations.json` | Version-specific original-app observations and review decisions.      |
| `app-coverage`            | `insights/apps/<packageName>/coverage.json`                   | Release-bound patch coverage, bindings, carry-forwards and decisions. |
| `coverage-candidates`     | `insights/apps/<packageName>/coverage-candidates.json`        | Unresolved documented patch claims; never accepted coverage.          |

A document has exactly one `schemaVersion: 1` and one `documentType`. Registry and taxonomy files are global inventory; they do not assert per-app presence. `insights/historical/backfill-manifest.json` is a generated deterministic export, not a schema document kind, and is never hand-edited.

## Taxonomy Values

Use only these values; they are closed enums in the taxonomy document and schema.

| Axis           | Values                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Categories     | `advertising`, `analytics`, `attribution`, `consent`, `diagnostics`, `identifiers`, `integrity`, `marketing`, `other`                    |
| Presence       | `documented`, `static-detected`, `runtime-observed`, `not-detected-in-scope`, `unknown`                                                  |
| Coverage       | `not-addressed`, `partial`, `targeted`, `unknown`                                                                                        |
| Verification   | `documented`, `application-tested`, `scoped-behavior-tested`, `unknown`                                                                  |
| Evidence kinds | `artifact-dynamic`, `artifact-static`, `device-observation`, `documented-source`, `git-history`, `patch-verification`, `review-decision` |

`documented` is a source claim, not inspection. `static-detected` and `runtime-observed` require the corresponding original-artifact evidence. `not-detected-in-scope` is bounded to the examined scope. `unknown` is not absence.

An implementation is either provider-owned (`providerId` non-null, `ownership: provider`) or first-party (`providerId: null`, `ownership: first-party`). Registry ownership does not determine an observation's app-specific `party`, which may be `first-party`, `third-party` or `unknown`. Keep Firebase Analytics, Firebase Performance and Crashlytics as separate implementations; Android App Measurement is an alias of Analytics, not Performance.

## Identity, IDs and Unknowns

- Package directories use the exact Android package name. Package slugs lowercase and replace runs outside `[a-z0-9]` with hyphens, trimming edges.
- Version slugs preserve `[A-Za-z0-9._~-]`, replace other characters with hyphens, collapse/trim hyphens, and use `unknown` when empty. Prefix `~` when the normalized slug collides with `coverage.json` or `coverage-candidates.json`.
- Observation IDs: `obs-<packageSlug>-<versionSlug>-<seq3>`. Coverage IDs: `cov-<packageSlug>-<seq3>`. Candidate IDs: `cand-<packageSlug>-<seq3>`. Sequence numbers have at least three digits and are never reused. IDs are not evidence.
- Patch identity is exact package, case-sensitive compiled patch name, metadata SHA-256 and channel, joining exactly one entry in the bound snapshot.
- Unknown identity components stay null and appear in `unresolved` as ADR-0002 JSON Pointers. The base split's null `name` is structural.
- A version-level `versionCode` may come from cited documentation even when `artifact` is null; it is not artifact identity. An `artifact: null` observation may only be `documented` or `unknown`.
- Correction is append-only: the new observation/candidate cites `supersedes`. Coverage successors use `predecessor` and set the predecessor's `supersededBy` once in the same commit. Pending or rejected successors do not hide accepted predecessors.

## Storage and Fingerprints

Serialize with `canonicalJson`: UTF-8, LF, two-space indentation, trailing newline, object keys recursively sorted by unescaped UTF-8 bytes. Arrays keep their serializer order and must first be arranged in schema-defined order (observations by `recordedAt` then `id`, registries by `id`, decisions by `decidedAt` then `id`, coverage by `id`, and so on).

Observation `scopeFingerprint` covers the complete authored observation except the fingerprint itself, including provenance. Coverage, source, carry-forward and decision fingerprints have their own specified field sets. Hashes described as RFC 8785 canonical JSON are not the storage bytes; do not use one in place of the other.

Schema v1 has no migration path and rejects unknown schema versions. Required-field, enum, identity, key-order or semantic changes require a new version and a deterministic, offline, idempotent migration that preserves unknowns and history and fails closed on invalid input.
