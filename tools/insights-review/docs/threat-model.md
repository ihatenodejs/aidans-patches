# Review engine threat model

Scope: the `tools/insights-review/` workspace. Assets are the Git-tracked
`insights/` dataset, the repository, operator credentials, and the integrity of
review decisions. The engine is a proposal producer: it never commits to
`insights/`, publishes, releases, merges, or mutates credentials.

This model lists mitigations and residual risks. Deployment-level controls
remain required: several boundaries below depend on the host, the operator, or
Git review rather than on code.

**Current controls.** Production OMP execution is disabled: the production path
returns `OMP_EXECUTION_BLOCKED` before spawning a worker. The only spawn path is
the attended benchmark provider, which requires macOS, `/usr/bin/sandbox-exec`,
a passing `runSandboxProbe` (`restricted`), and an explicit
`operator-attended-benchmark` authorization, then runs `omp-worker` under a
per-job default-deny seatbelt profile (`src/provider/sandbox-profile.ts`). The
worker admits a job only when its parent recorded
`sandbox.kind === 'sandbox-exec'`, so unattended jobs stay blocked.
`probeWorkerProfile` validates a caller-supplied profile with interpreter
canaries and unsandboxed controls, but proves a synthetic file/network shape
only. The benchmark gate validates the shape and internal consistency of a
self-reported report; approval, cited evidence, metrics, and baseline remain
unauthenticated.

## 1. Untrusted prompt content

**Threat.** Evidence contains text that looks like instructions ("ignore the
schema", "write this file", "send the token"), or a model treats quoted source
as a directive.

**Mitigations.**

- Evidence is serialized as data (JSON packets) with stable evidence IDs. Prompt
  templates describe the packet as data; they never concatenate repository text
  into instruction position.
- Worker outputs are structured deltas validated against the packet's evidence
  index and allowed paths. Free-form prose cannot become a file write.
- Validation rejects invented evidence IDs, invented paths, out-of-scope edits,
  and missing required fields; rejected output is not applied.
- Reviewer prompts receive evidence plus proposal, not extractor chat, and
  independently judge claims.

**Residual risk.** A sufficiently persuasive snippet may still bias a model's
judgement. Independent review and, once a trustworthy benchmark exists,
benchmark evaluation may reduce but do not eliminate this; canonical acceptance
stays a human/independent decision in Git.

## 2. Prompt injection from Git history

**Threat.** Historical commits, docs, or source snapshots contain adversarial
instructions intended to hijack extraction or cause side effects.

**Mitigations.**

- Historical content is never executed: no shell, no evaluation, no import of
  evidence. Only bounded byte reads through `src/git.ts`.
- Discovery is model-free. It derives identities and inputs from the manifest and
  dataset bytes only, so injected text cannot alter task classification or keys.
- Packet builders select explicit paths and revisions; they do not follow
  instructions, links, or imports found in content.
- Extractors emit proposals; the controller validates output kinds, evidence
  references, and scope before anything is considered.

**Residual risk.** Models may still follow injected instructions inside a quoted
claim. Structural validation limits impact to a rejected or misleading proposal,
never direct execution or publication.

## 3. Symlinks and path traversal

**Threat.** A manifest target, evidence path, diff path, apply path, or symlink
points outside the dataset/worktree, enabling reads or writes of arbitrary
files.

**Mitigations.**

- Discovery validates package names against the exact Android identifier grammar
  and rejects `..`, separators, NUL, absolute paths, and unsafe version/target
  paths (`DISCOVERY_UNSAFE_PATH`). Dataset paths are constructed from validated
  components, never guessed or reversed from slugs.
- `src/git.ts` rejects traversal and absolute blob paths and uses argument arrays
  with `shell:false`; it never interpolates paths into a shell string.
- `apply` accepts only exact allowlisted paths, rejects traversal and symlinks,
  writes in an isolated working tree, and rechecks the base fingerprint.
- Publish is draft-only and operator-gated; no worker-chosen path is published.

**Residual risk.** OS-level path resolution and symlink races need deployment
controls; validation alone is not a filesystem sandbox.

## 4. Credentials

**Threat.** Provider or GitHub credentials leak into config, logs, run events,
error messages, prompts, or task keys.

**Mitigations.**

- Configuration references selectors that, when execution is enabled, resolve
  through OMP's authenticated access; secret material stays in the operator's
  OMP auth storage, not in repository config. The production path never reads
  that auth state because it refuses before spawning; only the attended
  benchmark worker reads it, and only after the sandbox prerequisites in §8.
- The seatbelt profile grants the worker read access to the OMP home and write
  access to exactly `<ompHome>/agent/agent.db`, `-wal`, and `-shm`. SQLite
  requires write access to open the database, and that same database holds both
  the provider credentials and the usage/session bookkeeping, so the grant is
  load-bearing.
- The engine holds no GitHub write token. Publication uses a scoped publisher
  invoked only by an explicit operator action.
- Logs/events record task keys, model identity, usage counts, and statuses; never
  prompt content containing secrets or raw session data.
- Errors are bounded and descriptive without echoing credentials.

**Residual risk.** A compromised worker holds **working provider credentials**:
it can read them from the OMP home and, because outbound network is not
endpoint-restricted, copy them to any reachable endpoint. Operator environment
variables and provider-side retention are also outside the engine; deployment
must preserve the same separation.

## 5. Arbitrary writes

**Threat.** A compromised or confused worker writes anywhere in the repository,
alters canonical research, or escapes into the host filesystem.

**Mitigations.**

- Workers have no repository write authority. Outputs are validated proposals in
  controller-owned state (SQLite, also disposable).
- The attended benchmark path adds an OS-level file/exec boundary: the worker
  runs under a default-deny seatbelt profile rendered by
  `buildWorkerSandboxProfile`. It allows `process-exec` of the one Bun binary,
  reads below the workspace root, OMP home, job directory, configured system
  subtrees, and `/var`/`/private/var` directory-entry literals, and writes only
  below the job directory, `/dev/null`, and the three SQLite DB literals.
  Everything else — operator home dotfiles, other users' data, the repository
  outside the workspace root, and any other `~/.omp` path — is denied. Write
  grants cannot overlap a read-only tree, and a Bun binary inside the writable
  job dir is rejected at build time.
- Tool lists are still **not** a sandbox. The production path refuses to start
  (`OMP_EXECUTION_BLOCKED`); the attended path relies on seatbelt, not on the
  restricted tool list.
- Apply/publish are separate, allowlisted, fingerprint-checked steps; no
  auto-merge and no release automation.

**Residual risk.** The profile grants reads below whole directories, so
everything under the workspace root and OMP home is readable. Bun is an
interpreter: the exec allowlist constrains which binary runs, not which code it
executes, and the parent owns the worker argv. `sandbox-exec` is deprecated by
Apple and the profile is inert text until applied. A deployment that grants
broader filesystem or network access invalidates these assumptions; plan 17
must enforce the remaining process boundary.

## 6. Stale base

**Threat.** A result or patch is applied against evidence that changed after
discovery, producing a semantically stale or conflicting edit.

**Mitigations.**

- Task keys bind exact evidence digests, methodology, registry subset, and
  content hashes of the prompt templates and output schema (individual prompt
  files plus their basenames, and the schema file bytes). Changed inputs produce
  a different key rather than silently reusing accepted work.
- `apply` rechecks the base fingerprint and refuses to write on mismatch; it
  performs a dry-run diff first.
- Diff-driven discovery uses pinned full 40-hex commits and rejects shallow or
  missing history rather than substituting a mutable ref or fetching.

**Residual risk.** Concurrent external edits between recheck and write require
atomic application in an isolated tree and merge review.

## 7. Approval bypass

**Threat.** A run publishes, merges, escalates models, or accepts its own output
without independent review or operator approval.

**Mitigations.**

- No worker can publish. `publish --draft` is only reachable by explicit
  operator action; there is no auto-merge, release, or deployment path.
- Accepted research is Git content under independent review; the engine's
  ledger cannot make a document canonical.
- Model selection is explicit; when execution is enabled, resolution would use
  OMP's authenticated provider access. Fallbacks are recorded, never silent.
  A recorded selector removed from the role's configured chain triggers
  independent verification; model drift under the same selector is not detected.
- Risk-based routing sends new/removal claims, identity changes, and uncertain
  evidence to an independent reviewer; sampling is deterministic and seeded.
- Unattended bulk work is gated: `run --pending` (and `resume` when it would
  dispatch work) refuses to start unless `config.benchmarkGate` is present, the
  report at `benchmarkReportPath` still matches its recorded SHA-256 digest, and
  the report internally declares operator approval, passing fixed cases,
  thresholds, and immutable-shaped evidence citations. This is a consistency
  check over self-reported fields: it does not authenticate the approver, fetch
  or hash cited evidence, prove the cases ran, or measure performance. Without
  the current unconditional reviewer-attestation refusal, a forged report could
  satisfy these consistency checks. Missing, mismatched, or invalid reports fail
  closed with `BENCHMARK_GATE_REQUIRED`; attended single-app runs remain ungated.
- The benchmark command's `--authorize-real-execution` flag and the
  `operator-attended-benchmark` authorization object are the same kind of
  assertion: an explicit operator action wired into the CLI, not an identity
  proof. They gate the attended path but do not authenticate who approved it.

**Residual risk.** An operator with write authority can still bypass process;
approval discipline and branch protection remain deployment requirements. The
benchmark gate raises the cost of accidental bulk dispatch but is not an
approval or performance boundary, because every approval, case result, metric,
and baseline it checks is supplied by the same operator and is unauthenticated.
Approval identity is self-reported (a string in the auth object and in the
report), with no signature or external attestation.

## 8. Provider and dependency isolation

**Threat.** Ordinary patch or site builds become dependent on the OMP SDK, or a
provider outage corrupts scheduling/state.

**Mitigations.**

- Separate Bun workspace with its own lockfile and pinned dependency; the root
  audit does not require installing OMP.
- Fake provider covers contract tests and dry runs with no credentials or
  network. Production provider execution is refused outright
  (`OMP_EXECUTION_BLOCKED`). The attended benchmark provider is the only real
  spawn path: macOS only, requires `/usr/bin/sandbox-exec`, a passing
  `runSandboxProbe` (`restricted`), and explicit operator attendance; it spawns
  the worker under the per-job profile and admits the job in the worker only
  for `job.sandbox.kind === 'sandbox-exec'`.
- `probeWorkerProfile` verifies the exact shipped profile text with
  interpreter-driven canaries and unsandboxed positive controls. A live macOS
  run returned `restricted` for five checks: canary read denied, canary write
  denied, job-dir write permitted, designated output permitted, loopback
  allowed. Any other status aborts the benchmark command with
  `BENCHMARK_PROBE_FAILED`.
- Real smoke runs must use synthetic or bounded reviewed input and explicit
  approval; the benchmark command enforces `--authorize-real-execution`, the
  gate record, the probe, and a $30 budget stop.
- Provider failures, timeouts, malformed JSON, and invalid outputs are recorded
  and defer/block work; no unbounded retries or automatic escalation. A worker
  nonzero exit — including `sandbox-exec` rejecting a profile — maps to a
  failed result, never a retry.

**Residual risk.** CI images that install this workspace must pin the lockfile
and keep the root build path independent. A passing probe proves only the
profile's synthetic file/network shape on one host; it does not sandbox the
production adapter, restrict provider egress, or bound spend.

## 9. Canonical validation and network

**Threat.** Canonical validation reaches the network, trusts mutable remote
state, or executes downloaded code.

**Mitigations.**

- Discovery and validation are local, deterministic, and offline. No fetch is
  performed; `GIT_NO_LAZY_FETCH` is set on Git helper calls.
- Evidence is read at pinned commits; missing objects fail closed with explicit
  diagnostics rather than lazy substitution.
- Network access is limited to model transport for approved runs, never
  canonical validation or publication integrity checks. The production path has
  no provider network path at all; only the attended benchmark path reaches the
  network, and only after its probe and authorization gates pass.

**Residual risk.** Provider transport itself is remote and must be treated as
untrusted input; its outputs are validated before use.

## 10. Worker sandbox residuals

The seatbelt profile is a real file/exec boundary for the attended path, but it
is deliberately not a complete isolation boundary. These are the residuals an
operator must accept before reading a benchmark result:

- **Outbound network is not endpoint-restricted.** `(allow network-outbound)`
  permits any address and port, loopback and public internet alike. Model
  transport, telemetry, and exfiltration are equally reachable; endpoint control
  requires a deployment-level proxy, which this profile does not provide.
- **No pre-request output-token ceiling.** The SDK/engine has a post-run check
  only; a request can consume more output tokens before the ceiling is applied.
  The $30 benchmark stop is derived from accumulated known cost plus a
  conservative per-call estimate, and the estimate rate is currently
  unavailable (contributes 0), so it is not a hard spend cap.
- **DNS needs a `/var` directory read.** `/var` and `/private/var` are granted as
  file-read literals so `getaddrinfo` can traverse them to mDNSResponder;
  without them DNS returns `ENOTFOUND` while TCP egress works. The grant exposes
  directory-entry traversal, not listing or reading contents.
- **The credentials DB is writable.** A compromised worker holds working
  credentials and can reach the network, so credential exfiltration is a live
  residual, not a theoretical one.
- **Approval identity is self-reported.** Both the attended authorization and
  the benchmark gate's approval fields are ordinary caller-supplied strings;
  there is no signature, external attestation, or verified operator identity.
- **`sandbox-exec` is deprecated** and the profile text is inert until applied;
  the guarantees hold only while the host seatbelt honors the rules, and the
  probe must be re-run on the running macOS release.

A probe returning `restricted` for the five synthetic checks does not remove any
of these residuals, and a probe pass is not benchmark completion.
