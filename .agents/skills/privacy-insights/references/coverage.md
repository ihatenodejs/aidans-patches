# Coverage

Coverage answers a different question from observations: what does an exact patch configuration target, partially address, not address, or leave unknown for an app release? It is not evidence that the original app contained a component, and it is not proof that network traffic stopped.

## Coverage Levels

| Level           | Meaning                                                  |
| --------------- | -------------------------------------------------------- |
| `targeted`      | The specified surface is targeted by this configuration. |
| `partial`       | Part of the specified surface is addressed.              |
| `not-addressed` | The specified surface is not addressed.                  |
| `unknown`       | Coverage is unknown.                                     |

`targeted` does not mean complete mitigation. A removed option does not prove an SDK disappeared. A successful patch application is separate verification, not coverage by itself.

## Release-Bound Coverage

An accepted coverage record binds the exact facts needed to interpret the claim:

- package name;
- exact compiled patch name and metadata SHA-256;
- bundle version and channel;
- source revision and source-closure fingerprint;
- typed option predicate (or `null` for the compiled default);
- applicable versions (`all-declared` or an explicit list);
- coverage level, targeted categories, verification level and scope note;
- mitigation-claim scope and evidence;
- author, predecessor/successor links and promotion provenance.

`optionPredicate: null` means the compiled default; a nonempty predicate is an AND of exact typed selections. `all-declared` is limited to the targets declared in that exact metadata snapshot. Stable and dev channels are distinct bindings.

Release-bound coverage must use the metadata snapshot for its published release, not the current worktree, and must retain its exact historical bindings. A historical claim does not silently expand to a later release because the repository moved.

## Coverage Candidates

Documented claims whose release or source facts are not established belong in `insights/apps/<packageName>/coverage-candidates.json`.

- A candidate records the exact package, target version, patch name, configuration, claim and cited immutable documentation.
- Unknown release/source bindings remain null; verification is `documented` or `unknown`.
- Candidates are unresolved proposals, not accepted coverage. They cannot receive coverage acceptance, enter a public coverage view, or be carried forward even if a binding is later populated.
- When the facts are established, create a separate fully bound coverage record with its own independent source and claim decisions. Do not overwrite the candidate.

## Carry-Forward and No-Impact Review

Moving a claim to another published release requires an independently accepted target-bound carry-forward or a new claim.

- If the source revision or closure differs, the carry-forward must explain why the change has no impact on that record and target, supported by source comparison and independently accepted. Equal closure hashes across different revisions do not imply no impact.
- Evidence and rationale must establish metadata compatibility and unchanged applicability without expanding the original version set.
- If the change affects the claim, create a new independently reviewed record.
- A `no-impact` review is a specific, recorded, reviewable judgement. It is not a blanket exemption, not a reason to skip discovery, and not a substitute for the claim's evidence.

The review engine derives no-impact work during diff-driven discovery:

```bash
bun tools/insights-review/src/cli.ts diff --base <full-sha> --head <full-sha>
```

Discovery never infers a package, version, variant or binding for a no-impact task; unresolved input stays blocked.

## Review and Acceptance

A source decision and a claim decision are separate named, dated events by reviewers independent of the record author. Observation acceptance is separate again. No decision means pending; a merge, automated run or release does not imply acceptance. Conflicting accepted terminal corrections require reconciliation, not a timestamp tie-break.

Coverage content and decisions are immutable. A same-channel successor appends with `predecessor` and sets the predecessor's `supersededBy` once in the same commit. Accepted successors replace accepted predecessors in the effective view; pending or rejected successors do not. Retain historical evidence and released snapshot bindings. Roll back with a Git revert, never by rewriting history.

## Validation

```bash
bun run insights:check
```

The local validator checks structure, ordering, fingerprints, in-document links, decision chains and metadata joins. It does not establish that a source supports the claim, that a release existed, or that a reviewer was independent. A passing check is not coverage acceptance or publication eligibility.

If a coverage claim cannot be bound to an exact release/source/config, leave it as a candidate or unresolved. Never fill an unknown binding with the current HEAD, a guessed version, or a copied closure.
