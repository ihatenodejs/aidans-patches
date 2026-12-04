# Insights promotion gate: implementation and configuration

Status: **offline control plane, trusted input derivation and a runnable
single-instance service entrypoint implemented; not deployed or enforced**. This document
describes the promotion-gate modules that exist in the repository, the exact
inputs a deployment must supply, and what remains disabled. It does not describe
applied repository settings. No live service, run, required check or production
provider currently exists: no host, credential, workflow or GitHub App
installation executes this code, and no merge or approval has been performed
through it.

Canonical policy is in [`../insights/AGENTS.md`](../insights/AGENTS.md) and
[`../.github/AGENTS.md`](../.github/AGENTS.md); proposed repository protections
are in [`insights-ci-governance.md`](insights-ci-governance.md). Plans
[07](../plans/07-review-engine-scheduler.md),
[12](../plans/12-ci-and-release-integration.md) and
[17](../plans/17-review-engine-deployment.md) define the intended behavior.

## Implemented modules

Modules below the service take dependencies as constructor or function options.
`scripts/insights/promotion-service.ts` is the entrypoint that loads strict JSON
and secret files, constructs the store, GitHub client, gate app and detection
scheduler, and serves the webhook. A deployment must provide the values in the
next section.

| Module                                            | Exports                                                                                                                                                          | Responsibility and boundary                                                                                                                                              |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tools/insights-review/src/promotion-report.ts`   | `buildPromotionReport`, `signPromotionReport`, `verifyPromotionReportIntegrity`, `verifyPromotionReportEnvelope`, fingerprint helpers                            | Canonical signed report bytes, Ed25519 envelope verification and target-scoped signer enrollment. Never authorizes promotion by itself.                                  |
| `tools/insights-review/src/promotion-producer.ts` | `producePromotionReportEnvelope`, `PromotionProducerError`                                                                                                       | Derives report bytes from pinned candidate inputs through injected read-only resolver, validator and review adapters, then signs with a dedicated producer key.          |
| `tools/insights-review/src/promotion-store.ts`    | `createPromotionStore`, `promotionApprovalAttribution`, store types                                                                                              | SQLite ledger for reports, approvals, carry-forward comparisons, event deliveries and target leases. Append-only report/approval/revocation records.                     |
| `scripts/insights/promotion-inputs.ts`            | `derivePromotionCandidateInputs`, `createGitPromotionProducerResolver`, `createPromotionValidatorAdapter`, `derivePromotionCurrentState`, `PromotionInputsError` | Trusted offline Git/input derivation: protected refs, ancestry, changed paths, byte-pinned relevant inputs, deterministic validation and exact current-state derivation. |
| `scripts/insights/promotion-service.ts`           | `loadPromotionServiceConfig`, `createPromotionRuntime`, `runPromotionServiceCli`                                                                                 | Strict config and secret loading, real composition, `POST /webhook` and `GET /healthz`, `serve`/`revalidate` CLI, single-instance publication writer.                    |
| `scripts/insights/promotion-detection.ts`         | `PromotionDetectionScheduler`, `createPromotionDetectionScheduler`                                                                                               | HMAC push, operator dispatch and hourly recovery detection; independent `dev`/`main` resolution; replay deduplication, burst coalescing and superseded records.          |
| `scripts/insights/promotion-github.ts`            | `GitHubPromotionClient`, `createAppJwt`, `verifyWebhookSignature`, `parseWebhookDelivery`, `isMaintainerPermission`                                              | Fixed-origin GitHub App transport: App JWT, repository-scoped installation token, webhook parsing, permission lookup, dashboard, comments, check runs.                   |
| `scripts/insights/promotion-app.ts`               | `PromotionApp`, `parsePromotionApprovalCommand`, `promotionApprovalCommand`                                                                                      | Gate evaluation, idempotent dashboard and check publication, exact approval command parsing, live approver revalidation, failure reasons.                                |
| `scripts/insights/reviewer-attestation.ts`        | `verifyReviewerAttestation`                                                                                                                                      | Offline v1 reviewer-attestation signature check. It does not make a report an independent review or an approval.                                                         |

Trust boundaries:

- The report builder, producer and store perform no GitHub write or network
  request of their own. The producer delegates provider work to an injected
  review adapter and refuses to fabricate a report when that adapter reports
  `OMP_EXECUTION_BLOCKED`.
- Only `PromotionApp` publishes the dashboard and `Insights Promotion Gate`
  check, and only through an injected `PromotionGitHub` transport. The GitHub
  App cannot merge, approve or deploy.
- A signed report proves byte integrity and possession of an enrolled,
  target-scoped key. It does not prove the claims inside it, reviewer
  independence or promotion authorization.

### Trusted input derivation

`scripts/insights/promotion-inputs.ts` is the offline bridge between a real
checkout and the pure promotion contract. It exports:

- `derivePromotionCandidateInputs` — resolves the exact candidate/base
  revisions from local Git, requires the candidate to descend from the base,
  rejects an identical pair, enumerates the diff, pins the fixed metadata,
  bundle, target binding, prompt/schema/model/policy and registry inputs plus
  the affected source closure from immutable Git objects, and fails closed on
  missing, deleted, moved or mismatched relevant inputs.
- `createGitPromotionProducerResolver` — read-only `PromotionProducerResolver`
  over local Git objects (`resolveBranch`, `readBlob`).
- `createPromotionValidatorAdapter` — synchronous producer validator that
  recomputes its implementation identity from trusted local tool source bytes
  and derives validation status through the canonical metadata parser, dataset
  loader, document validator, target bindings and enforcement policy. A caller
  cannot assert a passing result or an arbitrary validator identity.
- `derivePromotionCurrentState` — builds the exact `PromotionCurrentState` the
  report verifier compares against, computing both fingerprints through the
  report contract so the helper cannot drift from verification.

It performs no network, GitHub API, provider or GitHub App call. The service
entrypoint wires this derivation, the validator adapter and a GitHub check
prerequisite resolver into `PromotionApp`.

```bash
bun run promotion:serve --config <protected-config.json>
bun run promotion:revalidate --config <protected-config.json>
```

`serve` requires exactly one running instance and a drained previous instance;
the in-process publication writer is not cross-process fencing. See
"Required configuration" for every field and external protection.

## Required configuration

### GitHub App and transport

`GitHubPromotionClient` requires:

| Requirement              | Exact input / value                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| GitHub App ID            | `appId`, positive integer or decimal string                                                                                    |
| App installation ID      | `installationId`, positive integer or decimal string; exactly one installation, scoped to the one repository                   |
| App private key          | `privateKeyPem`, PKCS#8 or PKCS#1 RSA PEM; never committed                                                                     |
| Repository               | `repository`, exact canonical `owner/name`                                                                                     |
| Installation permissions | `checks: write`, `contents: read`, `issues: write`, `metadata: read`, `pull_requests: write`; the client rejects extras/misses |
| API origin               | fixed `https://api.github.com`, API version `2022-11-28`; not configurable                                                     |

The installation token must be scoped to exactly the configured repository.
The App is a write transport, not an approver: it writes check runs, issues and
pull request comments/branches only. Do not give it merge, release, deploy or
protected-branch write authority.

### Promotion app (dashboard and gate)

`PromotionApp` requires:

- `repository` — the same canonical `owner/name`.
- `webhookSecret` — same secret GitHub uses for the webhook; non-empty.
- `trustedBotUserId` — the immutable numeric user ID of this App's bot account.
  Only comments authored by this bot, with the promotion marker, are updated in
  place; multiple matching bot comments fail closed.
- `store` — the promotion store below.
- `github` — the App client above.
- `leaseHolderId` — stable non-empty identity (≤200 chars) for the durable
  target lease. Missing means no GitHub writes and gate failure
  `LEASE_UNAVAILABLE`.
- `resolveCurrentState` — trusted resolver rebuilt from repository/tooling, not
  from the report. Missing fails closed with
  `CURRENT_STATE_RESOLVER_MISSING`. `derivePromotionCurrentState` and the Git
  and validator adapters in `promotion-inputs` supply the derivation from
  trusted inputs; wiring them as this resolver belongs to the service
  entrypoint being added. Until that wiring runs, the gate still fails closed.
- `resolvePrerequisites` — trusted per-candidate prerequisite check state.
  Missing or failed fails closed.
- `publicationWriter` — deployment-enforced single-writer `serialize` boundary.
  Without it the gate fails with `PUBLICATION_RACE_UNRESOLVED` and publishes no
  dashboard or check; it never claims serialized publication.
- `channel` — optional, default `stable`.
- `dashboardTitle` — optional, default `Promotion: dev → main`.
- `dashboardDraft` — optional, default `false`.

Branches are fixed: candidate `dev`, base `main`.

### Signer enrollment and report producer

The producer requires `signer: { signerId, privateKeyPem }` where the key is a
**dedicated Ed25519 producer key**, not a GitHub App or installation token.
Missing signer fails with `SIGNER_UNAVAILABLE`.

The store and envelope verifier require a protected `PromotionSignerEnrollment`
loaded from an operator-custodied file outside Git. The modules do not define or
read that path; choose a private path with deployment-only access. Its exact
shape is:

```json
{
  "signers": [
    {
      "signerId": "<stable signer id>",
      "publicKeyPem": "-----BEGIN PUBLIC KEY-----...",
      "targets": [
        {
          "repository": "owner/name",
          "candidateBranch": "dev",
          "baseBranch": "main",
          "channel": "stable"
        }
      ]
    }
  ],
  "revokedSignerIds": [],
  "revokedPublicKeySha256": []
}
```

`publicKeyPem` is an SPKI Ed25519 public key. Each key is limited to the exact
target scopes listed; a report for another repository, branch pair or channel
fails verification. Duplicate signer IDs or public keys, a private key in the
enrollment, unknown signer IDs and revoked keys/digests fail closed.

### SQLite store

`createPromotionStore(sqlitePath, { enrollment })` requires a non-empty SQLite
path and the protected enrollment above. The path is operator-selected
(deployment state directory), not committed and not inside a report. The store
enables foreign keys, a 5 s busy timeout and best-effort WAL, and applies
versioned migrations. Treat it as durable operational state, not research
source: the research record remains Git-tracked under `insights/`.

### Detection and recovery

`PromotionDetectionScheduler` requires:

- `repository`, `webhookSecret`, `github` (scoped to the same repository),
  `store` (delivery/lease API), `enqueue` callback, and `holderId`
  (stable lease-holder identity, same character rules as above).
- Optional `detectorVersion` (default `"1"`, bound into detection keys),
  `channel` (default `stable`), `leaseTtlMs` (default 60 s, maximum 1 h) and an
  injected clock.

Entry points are `handlePush` (HMAC-verified `push` only, exact
`refs/heads/dev`, payload SHA ignored), `handleOperator` (trusted scheduler
dispatch with a stable operator identity) and `runRecovery` (deterministic,
credential-free hourly sweep). Pull requests, comments, forks and other refs are
rejected or ignored.

### Webhook endpoint

The code verifies a request but does not serve HTTP. The deployment must
provision an HTTPS endpoint URL and forward to `handlePush`/`handleWebhook`:

- GitHub webhook secret must equal `webhookSecret`; `X-Hub-Signature-256` is
  checked over the **exact raw request body** before JSON parsing.
- `X-GitHub-Delivery` is required (UUID) and is the replay key.
- `X-GitHub-Event` must be the expected event; detection accepts only `push`.
- The payload repository must match the configured repository.
- The endpoint must not be publicly invokable by other parties and must not run
  inference or provider work. GitHub is the only intended source; keep the URL
  and secret in the deployment secret store.

No endpoint URL or route is implemented in this repository.

### Report validity window

Report expiry is explicit: the producer requires `createdAtIso` and
`expiresAtIso` (ISO-8601 UTC), with expiry after creation and the current time
inside the window. There is **no default TTL**. A stored report at or past
`expiresAtMs` is treated as `invalid` with `REPORT_EXPIRED` and blocks the gate.
The store API supports an optional approval `expiresAtMs`; `PromotionApp`
records approvals with no expiry, so invalidation there comes from fingerprint,
target, authorization or explicit revocation changes. Choose a report TTL long
enough for review but short enough to bound stale evidence; a fresh report and
carry-forward comparison are required after expiry.

## Gate behavior

- The check name is fixed: `Insights Promotion Gate`, published on the current
  candidate head. A repeat/retry updates the same check by repository, head SHA
  and name; it does not stack duplicates.
- One open canonical `dev` → `main` dashboard PR is reused by lookup; the body
  and one marker-delimited bot comment are updated in place. Multiple matching
  PRs or bot comments fail closed.
- `success` requires a current unexpired report, trusted current state and
  prerequisites, a valid approval (direct or recorded carry-forward) matching
  the reviewed relevant-input fingerprint, target/evidence/policy binding and
  live approver authorization. Missing, stale, invalid, errored, non-production
  or unapproved states publish `failure` with explicit reasons. Work in flight
  publishes `in_progress`.
- Only a signed `real-approval` report from a production `omp` provider is
  approvable. `controlled-test` or fake-provider reports fail with
  `NON_PRODUCTION_REPORT`.
- The only accepted command is exactly
  `/insights-approve report=rpt-<64 hex> fingerprint=<64 hex>` on the dashboard
  PR. The actor must be a human `User` whose freshly read repository permission
  is `maintain` or `admin`. Bots, Apps, workflow tokens, wildcards, extra
  arguments, wrong IDs/fingerprints and expired reports fail closed.
- Every approval and rendered surface states that the approver relied on the
  agent report, did not independently verify each claim, and that this is not a
  code review or independent second review.

## Required external protections

These are **not applied** by this code and cannot be verified from a checkout:

- A strict up-to-date branch protection rule or ruleset on `main` that requires
  the exact check `Insights Promotion Gate`, including merge-queue/merge-group
  SHAs where used. The dashboard renders this requirement because periodic
  revalidation and the controller do not replace it.
- The App permissions above and an installation limited to the one repository.
- Secret custody for the App private key, webhook secret, producer private key
  and enrollment file; environment protection with required reviewers for any
  deployment that could publish or deploy.
- Separation of identities: producer, approver and deployer differ from the
  worker; no agent or workflow token can satisfy the approval.

A maintainer with admin access must apply and evidence those settings. Until
then, the gate is not enforcing, even if the offline controller reports a green
result.

## Failure modes and recovery

| Failure                                              | Result                                                                                                             | Recovery                                                                                                                    |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Bad/missing webhook signature, delivery ID or repo   | `rejected`/`ignored`; no work, check or comment                                                                    | Correct the secret/endpoint configuration; redeliver from GitHub.                                                           |
| Replayed delivery or retried workflow                | `duplicate`; recorded delivery is not reprocessed                                                                  | None needed. Do not delete delivery rows to force a rerun.                                                                  |
| Five rapid pushes / newer head                       | Older pending detections marked superseded (`newer-detection`/`stale-head`)                                        | Let the newest detection complete; recovery will enqueue a missed current head.                                             |
| Deleted, unknown or non-`dev` ref, unavailable refs  | Rejected (`untrusted-ref`, `deleted-ref`, `REFS_UNAVAILABLE`)                                                      | Restore branch/API access; do not trust payload SHAs.                                                                       |
| Store lease held or expired                          | Gate `LEASE_UNAVAILABLE`/`STALE_LEASE`; no write claimed                                                           | Wait for lease expiry or restart the single holder; never release another holder's lease.                                   |
| Missing current-state or prerequisite resolver       | `CURRENT_STATE_RESOLVER_MISSING`, `PREREQUISITES_RESOLVER_MISSING`/`UNAVAILABLE`                                   | Wire the trusted resolver; `promotion-inputs` supplies current-state derivation, but service/deployment wiring is not live. |
| Missing/expired/invalid report                       | `REPORT_MISSING`, `REPORT_EXPIRED`, `REPORT_UNKNOWN`, or report status/reasons                                     | Produce and ingest a fresh signed report; re-approve if the fingerprint changed.                                            |
| Non-production provider                              | `NON_PRODUCTION_REPORT`                                                                                            | Only after production authorization can a real-approval report be created; do not fake the provider.                        |
| Approval from bot/non-maintainer or permission error | `APPROVER_NOT_HUMAN`, `APPROVER_NOT_MAINTAINER`, `PERMISSION_LOOKUP_FAILED`                                        | Use a human maintainer/admin; retry when the permission API is available.                                                   |
| Approval comment edited/deleted or author changed    | Live revalidation returns `APPROVAL_COMMENT_*` and the gate fails                                                  | Re-issue the exact command as the recorded approver; do not edit an existing approval comment.                              |
| Relevant input or target binding changed             | Prior approval invalidated; new fingerprint required                                                               | Produce a fresh report and approve the new report/fingerprint.                                                              |
| Unrelated `dev`/`main` revision moved                | Fresh report/check bound to exact candidate/base; approval carries forward only on an exact fingerprint comparison | No new command if comparison matches; otherwise re-approve.                                                                 |
| Signer lost/compromised                              | Producer `SIGNER_UNAVAILABLE`; verification fails                                                                  | Rotate the producer key, enroll the new public key, revoke the old signer/digest, reissue the report.                       |
| GitHub rate limit or transport failure               | Typed `github_rate_limit`/`github_transport`; fail closed                                                          | Wait for reset/retry after the outage; no cached success is used.                                                           |
| Two open dashboards or duplicate bot comments        | Configuration error; no ambiguous update                                                                           | Close/merge all but the canonical PR and delete duplicate bot comments, then reconcile.                                     |
| Publication serialization unresolved                 | Gate cannot claim serialized publication                                                                           | Supply a real deployment-enforced single-writer boundary; an in-process mutex is insufficient.                              |

The durable ledger is append-only for reports, approvals, revocations and
carry-forward comparisons. Failures are superseded by new records, never edited
into success. Recovery is a new detection (`runRecovery`), a `retry`/`reconcile`,
or a fresh report plus approval, depending on the failure; it is never a direct
protected-branch write.

## Disabled today

- **Production OMP execution:** `OMP_EXECUTION_BLOCKED`. No production provider
  credential, sandbox/OS-isolation verification or benchmark authorization
  exists, so no real-approval report can be produced. Only offline fixture and
  controlled-test paths are exercisable, and those reports are not approvable.
- **Service execution:** the service can be run locally, but no host, webhook
  URL, App installation, secret or systemd unit is configured, and it has not
  been executed against GitHub. Publication is serialized only in-process and
  requires a deployment-enforced single instance with overlap drain.
- **Live workflow:** no workflow calls these modules, no webhook endpoint is
  publicly served, and no live GitHub Actions or runner execution has occurred.
- **Repository protections:** no ruleset, required check, merge queue,
  strict-up-to-date setting, App installation, environment or secret has been
  applied by this work.
- **Merge/approval:** no merge, approval or promotion has been performed.
- **Stable publication and deployment:** unimplemented and separately gated;
  a successful promotion would not release, publish or deploy anything.
- **Reviewer attestation:** the v1 verifier exists, but the signing service,
  independent authentication and agent acceptance path do not. An agent report
  is advisory, not an authenticated independent review.
