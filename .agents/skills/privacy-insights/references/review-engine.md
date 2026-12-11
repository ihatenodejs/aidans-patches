# Review Engine

`tools/insights-review/` is an isolated Bun/TypeScript workspace that automates bounded research review. It proposes research changes; it does not make them canonical, commit them, merge them, publish them or release them.

Canonical research remains the Git-tracked documents under `insights/`. The engine's SQLite state is disposable operational state and can be deleted and reconstructed from the manifest, dataset and Git history. A ledger row is never published truth.

## Commands

Run from the repository root:

```bash
# Deterministic discovery; no model and no canonical writes
bun tools/insights-review/src/cli.ts discover

# Inspect ledger state and results
bun tools/insights-review/src/cli.ts status
bun tools/insights-review/src/cli.ts results

# Dry-run scheduling; does not call a provider
bun tools/insights-review/src/cli.ts plan --dry-run

# Bounded execution
bun tools/insights-review/src/cli.ts run --app <package>
bun tools/insights-review/src/cli.ts run --pending
bun tools/insights-review/src/cli.ts resume

# Historical backfill
bun tools/insights-review/src/cli.ts backfill --mode plan
bun tools/insights-review/src/cli.ts backfill --mode report
bun tools/insights-review/src/cli.ts backfill --mode apply --dry-run
bun tools/insights-review/src/cli.ts backfill --mode run

# Diff-driven correction/coverage/no-impact work
bun tools/insights-review/src/cli.ts diff --base <full-sha> --head <full-sha>

# Validate allowlisted proposals; --dry-run only inspects
bun tools/insights-review/src/cli.ts apply --results <file> --dry-run
bun tools/insights-review/src/cli.ts apply --results <file>

# Operator-gated non-publishable draft
bun tools/insights-review/src/cli.ts publish --draft --out <path>

# Operator-attended benchmark collection/smoke/finalize
bun tools/insights-review/src/cli.ts benchmark --config <path> --mode collect --out <dir>
bun tools/insights-review/src/cli.ts benchmark --config <path> --mode smoke --out <dir>
bun tools/insights-review/src/cli.ts benchmark --config <path> --mode finalize --collection <dir> --adjudications <file> --out <dir>
```

Every command emits one canonical JSON object on stdout; diagnostics go to stderr. Exit codes: `0` success, `1` operational failure, `2` usage error, `3` finished with blocked/failed work remaining (resumable).

`plan` requires `--dry-run`. `run` requires `--app <package>` or `--pending`. `publish` requires `--draft --out`. Use each command's `--help` for current options; do not assume flags not shown by the tool.

## Proposal Boundary

- Workers are read-only over evidence and never write to `insights/`.
- `apply` is restricted to exact allowlisted paths, rejects traversal and symlinks, and rechecks the base fingerprint before writing. A stale base is refused; content already equal to the accepted document is `unchanged` and is not rewritten.
- `run --pending` is unattended bulk work and refuses unless a configured benchmark gate has a report matching its recorded digest. The current reviewer-attestation limitation means no report can unlock it. Production provider execution is intentionally disabled and returns an explicit refusal; the offline fake provider is for tests and dry runs.
- `publish --draft` writes a non-publishable draft only. There is no auto-merge, auto-release, credential mutation or canonical research write.
- Publication of accepted research requires explicit operator action outside the engine. A draft, proposal, accepted-ledger row or passing benchmark does not authorize publication.

## Inputs and Evidence

- Discovery reads the generated backfill manifest, the `insights/` dataset, recorded accepted-model identities from the local ledger, and optionally a pinned `base..head` Git diff. It never regenerates the manifest or infers a missing package, version, variant or binding.
- Artifact evidence from `apk-lab insights` is attached when the config sets `artifacts.evidencePath`; the engine reads `<packageName>/<version>.json` from that operator-supplied directory. The document is fully validated and its digest recomputed before entering task identity. A present-but-invalid document blocks the target rather than being treated as absent.
- Raw artifacts never enter Git. Evidence is read only from the configured directory, and the directory itself is not part of the dataset.
- Evidence is untrusted data. The engine never executes source, scripts, shell text or instructions found in Git history.
- Secrets stay out of config, logs, events, errors and prompts. Provider auth uses the operator's environment/OMP storage; the engine holds no GitHub write token.

## Verification

From `tools/insights-review/`, install with the frozen lockfile and run the workspace checks:

```bash
cd tools/insights-review
bun install --frozen-lockfile
bun test src
bunx tsc --noEmit
```

These are workspace-local checks, not canonical research acceptance. Do not add this workspace or its dependencies to the root build/audit path for ordinary patch or site work; the orchestrator runs the authoritative gates separately.

## Safety Rules

- Never treat SQLite as canonical research.
- Never allow a worker to commit, publish, merge, release or write to `insights/`.
- Never add a network fetch or model call to deterministic discovery or validation.
- Never relax the benchmark gate, base-fingerprint check or allowlist to make a run complete.
- Never derive a missing identity from a neighboring version, a semver ordering, a release note or a guessed package.
