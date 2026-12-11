# Review engine threat model

Scope: the `tools/insights-review/` workspace. Assets are the Git-tracked
`insights/` dataset, the repository, operator credentials, and the integrity of
review decisions. The engine is a proposal producer: it never commits to
`insights/`, publishes, releases, merges, or mutates credentials.

This model lists mitigations and residual risks. Deployment-level controls
remain required: several boundaries below depend on the host, the operator, or
Git review rather than on code.

**Current controls.** Production OMP execution is disabled: the production path
returns `OMP_EXECUTION_BLOCKED` before spawning a worker. One attended OMP path
exists: `benchmark --mode attended-smoke`, which starts a credential-holding
broker and runs the pinned SDK worker under a default-deny Seatbelt profile on
macOS, or through the separately provisioned Linux guard and handoff. The
worker has no OMP home, auth database, provider credential, TCP, UDP or DNS
access; its only outbound destination is the broker's private Unix socket. The
broker pins exactly one of two fixed policies: Mistral Vibe
(`openai-completions`, Vibe markers) or OpenAI Codex
(`openai-codex-responses`, ChatGPT OAuth). For Codex the broker alone holds the
access token and account id, accepts only the worker's `Bearer N/A` sentinel,
rejects redirects and every worker-supplied destination/identity header,
forwards only the SDK's turn-state response headers, and is the only process
that can reach `chatgpt.com`. The job model is an explicit worker-safe
whitelist; `accountAccess`, `headers`, `baseUrl`, `compat.extraBody` and
credential fields never cross the boundary. The broker also enforces the
per-job validated-request budget. The benchmark gate still validates only
self-reported report consistency; a smoke artifact is not a gateable
benchmark.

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

- Configuration references explicit OMP selectors and does not contain
  provider secrets. Production OMP execution is refused before spawning a
  worker; the attended worker has no OMP home or auth database.
- The broker owns the only provider credential. The worker receives a fixed
  socket path and a model job file built from an explicit worker-safe field
  whitelist: no `accountAccess` (ChatGPT account id), headers, base URL,
  `compat.extraBody`, transport/compaction override, or credential field.
- The broker injects the credential only for its fixed upstream, overwrites
  every identity header, enforces a validated-request budget, hides upstream
  error bodies, and forwards only allowlisted response headers.
- The engine holds no GitHub write token. Publication uses a scoped publisher
  invoked only by an explicit operator action.
- Logs/events record task keys, model identity, usage counts, and statuses; never
  prompt content containing secrets or raw session data.
- Errors are bounded and descriptive without echoing credentials.

**Residual risk.** A compromised worker can spend operator quota through the
broker up to the enforced request budget; the broker itself has unrestricted
upstream egress by design. On macOS the worker and broker share the invoking
UID, so same-UID process inspection is outside the profile. If `discoverAuthStorage`
is configured with a remote auth broker, credential resolution leaves the host.
Operator environment variables and provider-side retention are also outside the
engine; deployment must preserve the same separation.

## 5. Arbitrary writes

**Threat.** A compromised or confused worker writes anywhere in the repository,
alters canonical research, or escapes into the host filesystem.

**Mitigations.**

- Workers have no repository write authority. Outputs are validated proposals in
  controller-owned state (SQLite, also disposable).
- The attended path uses an OS-level file/exec boundary rendered by
  `buildBrokerSandboxProfile`: a default-deny profile that permits
  `process-exec` of one Bun binary, reads below the workspace root, job
  directory and fixed system subtrees, and exactly one outbound Unix socket to
  the broker. It grants no OMP home, credential database, general network,
  Signal, or DNS access. The Linux handoff uses a separate worker UID/GID,
  mount/network/PID namespaces, Landlock, seccomp and the private socket.
- Tool lists are still **not** a sandbox. Production OMP execution is refused;
  attended execution is operator-gated.
- Apply/publish are separate, allowlisted, fingerprint-checked steps; no
  auto-merge and no release automation.

**Residual risk.** The profile grants reads below whole directories, so
everything under the workspace root and the job directory is readable. Bun is
an interpreter: the exec allowlist constrains which binary runs, not which code it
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
  closed with `BENCHMARK_GATE_REQUIRED`; OMP execution is separately blocked.
- The benchmark authorization flag and attendance object are caller
  assertions, not identity proof. They cannot enable the currently blocked
  attended path.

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
- Fake provider covers contract tests and dry runs without credentials or
  network. Production and attended OMP execution both refuse before spawn;
  the worker also refuses before importing the SDK.
- `probeWorkerProfile` verifies the exact shipped profile text with
  interpreter-driven canaries and unsandboxed positive controls. A live macOS
  run returned `restricted` for five checks: canary read denied, canary write
  denied, job-dir write permitted, designated output permitted, loopback
  allowed. Any other status aborts the benchmark command with
  `BENCHMARK_PROBE_FAILED`.
- A future real smoke must use bounded reviewed input, explicit approval and
  verified request controls. Unknown pricing prevents a hard spend guarantee.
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
- Canonical validation and publication integrity checks remain offline.
  Provider execution is blocked, including attended benchmark execution.

**Residual risk.** Provider transport itself is remote and must be treated as
untrusted input; its outputs are validated before use.

## 10. Worker sandbox residuals

The broker worker profile is a real file/exec boundary for the attended path,
but it is deliberately not a complete isolation boundary. These are the
residuals an operator must accept before reading a benchmark result:

- **The broker has unrestricted upstream egress.** Only the worker is confined
  to one Unix socket; the broker must reach the fixed provider endpoint and can
  reach other destinations if the broker process is compromised. The broker is
  not a general proxy for the worker, but it is a credential-holding process.
- **The broker is in-process with the parent.** The broker closure, credentials
  and upstream fetch live in the attended parent process. A parent compromise
  exposes the credential; the worker boundary does not protect the parent.
- **macOS shares the invoking UID.** Worker and broker run as the same user, so
  same-UID process inspection or `ptrace` remains outside the profile. The Linux
  handoff is the separate-identity path; this host does not exercise it.
- **The worker can spend through the broker.** The broker enforces the job's
  validated-request budget and refuses output caps, but the attended experiment
  is deliberately uncapped and there is no pre-request output-token ceiling on
  the provider response itself.
- **The worker can read whole allowed trees.** The profile grants reads below
  the workspace root and job directory; the job file is intentionally readable
  and now contains only worker-safe model metadata.
- **Approval identity is self-reported.** Both the attended authorization and
  the benchmark gate's approval fields are ordinary caller-supplied strings;
  there is no signature, external attestation, or verified operator identity.
- **`sandbox-exec` is deprecated** and the profile text is inert until applied;
  the guarantees hold only while the host seatbelt honors the rules, and the
  probe must be re-run on the running macOS release. The real sandbox launch and
  Linux guard are not exercised by this workspace's tests on every host.
- **Remote auth broker and attestation.** If `discoverAuthStorage` points at a
  remote auth broker, token resolution leaves the host. Codex host attestation
  is not injected by the broker; backend tolerance is unverified.

A probe returning `restricted` for the synthetic checks does not remove any of
these residuals, and a probe pass is not benchmark completion.
