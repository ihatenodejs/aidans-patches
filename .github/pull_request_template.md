## Summary

<!-- What changes, and why. Link the plan, issue, or prior discussion. -->

## Checklist

This template records information; it does not enforce, approve, publish, or replace required CI. `Test & Build Gate` remains the merge gate.

- [ ] Scope is stated (files, app, feature, or module), with unrelated changes excluded.
- [ ] Target and variant identity is recorded, or explicitly not applicable.
- [ ] Evidence is cited with exact pinned identity and a digest/path where applicable; no proprietary artifact is attached.
- [ ] Review status is stated (pending, independently accepted, no research change required, or not applicable) and is not described as automatic.
- [ ] Compatibility claims and privacy claims are stated separately, each with its actual proof and limitations.
- [ ] Commands run are listed verbatim, including any failing or unresolved check.

## Target and variant

<!-- Package, version name and code, split/variant, signer or catalog identity. Write "not applicable" for non-target changes. -->

## Evidence

<!-- Original-artifact evidence document path/digest, catalog id/version, evaluated scope, and `apk-lab insights verify` result. Raw APKs and extracted code stay outside Git. -->

## Review status

<!-- Bounded review proposal status, or the source-bound no-impact rationale for an unrelated change. Publication still requires explicit operator action. -->

## Claims

Compatibility:

<!-- What build/check/deploy proves. A successful patch check is compatibility evidence only. -->

Privacy:

<!-- What static presence, observations, or coverage prove, and what remains unverified. A scan or successful patch does not prove runtime traffic or patch effect. -->

## Commands run

```bash
# Paste the exact commands and outcomes. Do not omit a failing check.
```

## Limitations and uncertainty

<!-- Unresolved identity, missing evidence, blocked gates, and known gaps. -->
