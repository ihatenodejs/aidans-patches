# Insights review and promotion operator runbook

Status: **template and procedure only**. This runbook does not install, start,
enable, connect, provision, rotate, restore, approve, merge, publish or deploy
anything. The example units under [`../deploy/systemd/`](../deploy/systemd/)
and every command below require an explicitly approved host and operator
action. The repository does not establish that any host, webhook, timer,
credential, signing service or production activation exists.

Canonical behavior and configuration remain in
[`insights-promotion.md`](insights-promotion.md) and
[`deploy-insights-promotion.md`](deploy-insights-promotion.md). The deployment
objective is in [plan 17](../plans/17-review-engine-deployment.md). Reviewer
attestation policy is in
[`../insights/policy/reviewer-attestation.md`](../insights/policy/reviewer-attestation.md).

## What is and is not implemented

| Boundary                     | Current code and documentation                                                                                                                                                | Operational status                                                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Promotion webhook and gate   | `scripts/insights/promotion-service.ts` serves `POST /webhook`, `GET /healthz`, `revalidate` and local `ingest`/`submit`.                                                     | Code exists. Repository status text is not live-host evidence; this runbook does not assert a deployed service.           |
| Local report bridge          | `promotion-service.ts submit --socket <path> --report <path>` submits a signed envelope without service credentials.                                                          | Code exists. The group-restricted socket requires provisioning. Do not describe the bridge as a network daemon.           |
| Hourly no-inference recovery | `promotion-service.ts revalidate --config <path>` recomputes and republishes the current gate. The detection-level `PromotionDetectionScheduler.runRecovery` is library-only. | The CLI recovery path exists; detection-level missed-commit enqueue has no CLI and is not deployed.                       |
| Bounded research             | `scripts/insights/promotion-report-producer.ts --config <path>` produces one signed envelope from pinned inputs.                                                              | Code exists. Production OMP execution remains `OMP_EXECUTION_BLOCKED`; controlled-test and fake paths are not approvable. |
| Separate reviewer execution  | The reviewer is an internal second provider call in `run` and in the promotion producer. There is no reviewer-only production entrypoint.                                     | Not implemented as a separate deployable unit. The benchmark attended-smoke path is non-gateable and attended.            |
| Reviewer attestation signing | `verifyReviewerAttestation`, `issueReviewerAttestation`, trust-policy/Gate 2 primitives and the local `scripts/insights/reviewer-service.ts` operator CLI exist.              | No deployed service, independent key custody, authenticated execution store or activation is established by this runbook. |
| Promotion database backup    | `promotion-backup.ts` backup/restore and `promotion-backup-run.ts` scheduled runner exist with integrity checks and tests.                                                    | Templates exist; no schedule is installed. The manual stop-first backup remains the authoritative procedure.              |

Do not infer deployment, authorization, independent review or production
provider execution from the existence of a module. A signed report proves only
byte integrity and possession of an enrolled key; it is not a reviewer verdict,
an approval, or permission to merge.

## Host and identity contract

These are target values for a reviewed Debian/systemd host. Adjust every path
deliberately; there are no defaults.

| Role             | Unit                                  | Identity             | Writable state                | Protected configuration                               |
| ---------------- | ------------------------------------- | -------------------- | ----------------------------- | ----------------------------------------------------- |
| Webhook and gate | `insights-promotion.service`          | `insights-promotion` | `/var/lib/insights-promotion` | `/etc/insights-promotion/promotion-service.json`      |
| Local bridge     | `insights-promotion-bridge.service`   | `insights-bridge`    | `/var/lib/insights-bridge`    | none; it must not read the service config or database |
| Recovery         | `insights-promotion-recovery.service` | `insights-promotion` | `/var/lib/insights-promotion` | same service config and SQLite writer lock            |
| Bounded research | `insights-promotion-research.service` | `insights-research`  | `/var/lib/insights-research`  | `/etc/insights-review/research/producer.json`         |
| Reviewer         | `insights-review-reviewer.service`    | `insights-reviewer`  | `/var/lib/insights-reviewer`  | `/etc/insights-review/reviewer/` (blocked; see below) |

The recovery unit shares the service identity only because the current
`revalidate` command reads the same protected config and takes the same SQLite
writer lock. That is a documented limitation, not an independent recovery
boundary. A future detection-level recovery command must use its own config,
lock and identity before the two units can run concurrently.

The repository checkout is `/opt/aidans-patches-insights/current`, a
read-only release symlink. Build artifacts are
`/srv/insights-promotion/build-artifacts`. The webhook service binds
`127.0.0.1:8787`; a local reverse proxy is the only public listener.

No unit file may contain a provider key, GitHub token, private key, webhook
secret, password or model credential. The promotion service reads the webhook
secret from `/etc/insights-promotion/promotion.env`; the GitHub App private key
is read from `privateKeyPath`. Do not add either to a unit or an environment
dump. The research and reviewer units carry no GitHub or provider credential.

Each protected JSON config is owned by the identity that reads it and mode
`0600`, except the webhook environment file, which systemd reads as root before
dropping privileges. Parent directories must be root- or service-owned and must
not be group- or world-writable.

## Install and verify templates without activating

Only after host and secret placement are approved. These commands copy units;
they do not start or enable them.

```bash
sudo install -o root -g root -m 0644 \
  deploy/systemd/insights-promotion.service \
  deploy/systemd/insights-promotion-bridge.service \
  deploy/systemd/insights-promotion-recovery.service \
  deploy/systemd/insights-promotion-recovery.timer \
  deploy/systemd/insights-promotion-research.service \
  deploy/systemd/insights-promotion-backup.service \
  deploy/systemd/insights-promotion-backup.timer \
  /etc/systemd/system/
sudo systemctl daemon-reload
```

Do **not** copy `insights-review-reviewer.service` into
`/etc/systemd/system`. It is a blocked template with no reviewer-only
production entrypoint; it stays in the repository until that entrypoint,
a deployed attestation service, independent key custody and authenticated run
records exist and are verified. Verify it as a repository file only:

```bash
sudo systemd-analyze verify \
  deploy/systemd/insights-review-reviewer.service
```

Verify the installable unit syntax and dependency resolution on the target
host:

```bash
sudo systemd-analyze verify \
  /etc/systemd/system/insights-promotion.service \
  /etc/systemd/system/insights-promotion-bridge.service \
  /etc/systemd/system/insights-promotion-recovery.service \
  /etc/systemd/system/insights-promotion-recovery.timer \
  /etc/systemd/system/insights-promotion-research.service
systemctl cat insights-promotion.service
systemd-analyze security insights-promotion.service
```

Expected: `systemd-analyze verify` exits 0 and prints no missing dependency
warnings. `systemd-analyze security` reports the hardening directives present
in the unit; the score is not an authorization or a sandbox proof.

Check protected files and identity separation:

```bash
sudo -u insights-promotion test -r /etc/insights-promotion/promotion-service.json
sudo -u insights-promotion test -r /etc/insights-promotion/github-app-private-key.pem
sudo -u insights-promotion test ! -w /etc/insights-promotion/promotion-service.json
sudo -u insights-promotion test ! -w /opt/aidans-patches-insights/current
sudo -u insights-bridge test ! -r /etc/insights-promotion/promotion-service.json
sudo -u insights-bridge test ! -r /var/lib/insights-promotion/promotion.sqlite
sudo -u insights-research test ! -r /etc/insights-promotion/promotion-service.json
sudo -u insights-reviewer test ! -r /etc/insights-promotion/promotion-service.json
sudo -u insights-reviewer test ! -w /opt/aidans-patches-insights/current
namei -l /etc/insights-promotion/promotion-service.json
namei -l /var/lib/insights-promotion
jq empty /etc/insights-promotion/promotion-service.json
jq empty /etc/insights-promotion/enrollment.json
jq empty /etc/insights-promotion/build-enrollment.json
```

Expected: every `test` exits 0. Any failure means the unit boundary or file
ownership is wrong; do not start the service.

**Never** run `serve`, `revalidate`, `ingest`, `submit`, a research producer or
a reviewer command merely to test configuration. They can write state, contact
GitHub, publish a check/dashboard or consume provider budget.

## Start, pause, resume and stop

Only after the endpoint, TLS, secrets, build artifacts and activation approval
exist.

```bash
# Start the event-driven webhook and gate service.
sudo systemctl start insights-promotion.service
systemctl status insights-promotion.service --no-pager

# Local-only health check. Never publish or proxy /healthz.
curl --fail --silent --show-error http://127.0.0.1:8787/healthz
```

Expected: `systemctl status` shows `active (running)` and the health command
prints `{"status":"ok"}` with HTTP 200. A non-200 response, a connection
refusal, or a restart loop is a failure; inspect the journal before retrying.

```bash
# Follow logs. Treat logs as sensitive; never paste secrets into issues.
journalctl -u insights-promotion.service -f
journalctl -u insights-promotion.service -n 100 --no-pager
journalctl -u insights-promotion.service -p warning --since "1 hour ago"
```

Expected: startup configuration validation, the listening port, and gate
revalidation results. Logs must not contain the webhook secret, App private
key, report bodies, provider output or personal data. If a secret appears, stop
the service, rotate the exposed material and treat it as an incident.

Pause, resume, stop and clear a failed start limit:

```bash
sudo systemctl stop insights-promotion.service        # pause, keep enabled
sudo systemctl start insights-promotion.service       # resume
sudo systemctl disable --now insights-promotion.service  # stop and no boot start
sudo systemctl reset-failed insights-promotion.service
```

Expected: `stop` leaves the unit `inactive (dead)`. Do not use `kill -9`,
`systemctl kill`, or a manual restart loop. The unit restarts on failure at most
three times in five minutes; repeated failures require diagnosis, not more
restarts.

There is one service instance and one SQLite writer lock. Do not start a second
copy, including from another checkout, container or host mounting the same
database. There is no cross-host fencing.

## Health, logs and state inspection

```bash
systemctl show insights-promotion.service \
  -p ActiveState -p SubState -p Result -p ExecMainStatus -p NRestarts
journalctl -u insights-promotion.service --since "today" -o short-iso
```

Expected: `ActiveState=active`, `SubState=running`, `Result=success`. A
`Result=exit-code` or repeated `NRestarts` increase requires the journal
reason. `Result=success` does not mean the gate passed; inspect the latest
`revalidate` result.

Local state is operational, not research truth:

```bash
sudo -u insights-promotion ls -la /var/lib/insights-promotion
sudo -u insights-promotion du -h /var/lib/insights-promotion/promotion.sqlite
```

Do not edit the SQLite database by hand, delete delivery rows, or remove the
writer-lock directory to force progress. The research record remains Git under
`insights/`.

## Webhook and replay checks

The service accepts only `POST /webhook` with:

- `X-Hub-Signature-256` over the exact raw request body;
- a UUID `X-GitHub-Delivery` used as the replay key;
- `X-GitHub-Event: push` for detection; other verified events are handled by
  the gate app, and pull requests/comments/forks are not work triggers;
- the configured repository and exactly `refs/heads/dev` for detection. The
  payload SHA is ignored; the service resolves the current `dev` head through
  GitHub.

Expected detection responses are HTTP 202 with a JSON body:

| Body status  | Meaning                                                               | Operator action                                                      |
| ------------ | --------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `dispatched` | Work was accepted for the resolved head. `completed:false` is normal. | Wait for the next revalidation; do not assume a check was published. |
| `deferred`   | The same detection was already requested without durable completion.  | Let hourly recovery/revalidation proceed; do not resend repeatedly.  |
| `duplicate`  | The delivery ID or detection is already complete.                     | None. Do not delete the delivery row.                                |
| `superseded` | A newer head exists; older work was marked superseded.                | Let the newest detection complete.                                   |

Rejections use HTTP 400/401/403/404/413/503 with a reason such as
`invalid_signature`, `delivery-conflict`, `candidate-head-unresolved`,
`REFS_UNAVAILABLE`, `payload_too_large` or `webhook_capacity`. A verified push
to a non-`dev` ref or a deleted ref is handed to the gate app rather than
creating detection work; it is not a success. A rejected delivery creates no
report, check or comment.

Replay verification:

1. In the GitHub App delivery page, inspect the failed or accepted delivery.
2. Confirm the endpoint URL, secret, event and repository match the protected
   configuration.
3. Use GitHub's **Redeliver** action for the same delivery ID.
4. Expected: the second response is `duplicate` or a no-op, and no second
   check/comment is created. Never delete a delivery row to force a rerun.

A body rewritten, decompressed or buffered differently by the reverse proxy
produces `invalid_signature`. Fix the proxy; do not bypass signature
verification. Do not hand-craft a production delivery with the real webhook
secret. If a local end-to-end test is required, use a disposable fixture
secret, a non-production port and a local fixture repository.

Burst behavior: five rapid pushes to `dev` may coalesce to the newest head;
older detections are marked `superseded` with `newer-detection` or
`stale-head`. Expected: one current detection proceeds, older work is
observable and is never reported as success.

## Local report bridge

The bridge is a one-shot, operator-invoked submission of an already-signed
envelope. It does not generate, approve or publish anything, and it must not
read the service configuration or database. Provision the handoff group and
directory before starting it:

```bash
sudo groupadd --system insights-handoff 2>/dev/null || true
sudo install -d -o insights-promotion -g insights-handoff -m 0710 \
  /var/lib/insights-promotion-handoff
sudo install -d -o insights-bridge -g insights-bridge -m 0700 \
  /var/lib/insights-bridge /var/lib/insights-bridge/inbox
```

The service configuration must set `handoffDirectory` to exactly
`/var/lib/insights-promotion-handoff` and `handoffGroupId` to the numeric
`insights-handoff` GID. Uncomment and provision the corresponding
`SupplementaryGroups=insights-handoff` and `ReadWritePaths` lines in
`insights-promotion.service`. The bridge identity must be a member of
`insights-handoff` and must not be a member of the service's primary group.

Stage one owner-only regular report file, then run the unit:

```bash
sudo install -o insights-bridge -g insights-bridge -m 0600 \
  <signed-envelope.json> /var/lib/insights-bridge/inbox/report.json
sudo systemctl start insights-promotion-bridge.service
systemctl show insights-promotion-bridge.service \
  -p ActiveState -p Result -p ExecMainStatus
journalctl -u insights-promotion-bridge.service -n 50 --no-pager
```

Expected: the one-shot ends `inactive (dead)` with `Result=success` and exit
status 0; the bridge journal contains
`{"status":"ingested","reportId":"rpt-..."}`. The service revalidates on its
periodic cycle; do not expect a separate successful-ingestion log line.
Ingestion is not approval and does not publish success.

Expected failure: exit status 2 and `promotion report submission failed`. Check,
in order, that the service is running, the socket exists and is owned by the
service with the handoff group, every ancestor is traversable by
`insights-bridge`, the report is an owner-only regular file with no symlink,
and `--queue-ref` is used only for an exact synthetic merge-group report. Do
not print the report body or a secret. Do not add an HTTP ingestion path.

After success, move the staged report to the approved private archive or delete
it under the retention policy; do not leave it in the inbox. A rejected bridge
run performs no approval and no publication.

When the service is stopped, the offline form
`promotion-service.ts ingest --config <path> --report <path>` can store one
signed envelope under the same SQLite writer lock. It is not the bridge, it does
not approve, and it must not run concurrently with the service. Prefer the
bridge while the service is running.

## Event recovery and missed events

The running service revalidates the gate on startup and roughly every 60
seconds. It does not invoke provider inference.

### Degraded one-pass recovery

Use only while `insights-promotion.service` is stopped, because both commands
take the same SQLite writer lock:

```bash
sudo systemctl stop insights-promotion.service
sudo systemctl start insights-promotion-recovery.service
systemctl show insights-promotion-recovery.service \
  -p ActiveState -p Result -p ExecMainStatus
journalctl -u insights-promotion-recovery.service -n 100 --no-pager
```

Expected: the one-shot ends `inactive (dead)` with `Result=success`. A gate
failure exits 1 and publishes the failure reasons; a usage/configuration
error exits 2. Do not reinterpret either as success.

### Degraded hourly timer

```bash
sudo systemctl disable --now insights-promotion.service
sudo systemctl enable --now insights-promotion-recovery.timer
systemctl list-timers --all insights-promotion-recovery.timer
journalctl -u insights-promotion-recovery.service
```

Expected: the timer lists the next hourly run with jitter. Return to
event-driven mode with:

```bash
sudo systemctl disable --now insights-promotion-recovery.timer
sudo systemctl start insights-promotion.service
```

Do not enable the timer and the service together. The current `revalidate`
command recomputes and republishes the current candidate/base gate; it does
**not** call the detection-level `runRecovery` sweep that enqueues a missed
commit. If a missed `dev` commit still has no work, the supported action is to
redeliver the GitHub event or restart the service and let detection resolve the
current head. Do not insert a fake push, hand-edit the delivery table, or
fabricate a report.

An unresolvable revision (`candidate-head-unresolved`,
`head-resolution-failed`, `REFS_UNAVAILABLE`) leaves work blocked. Restore
GitHub access or the branch first. Recovery must never turn an unresolved
revision into a report or a success.

## Bounded research run

The research unit runs one `promotion-report-producer.ts --config` invocation
for one pinned candidate/base. It is not a timer and has no automatic retry.
Before starting it:

- The producer config exists at `/etc/insights-review/research/producer.json`,
  is owned by `insights-research`, mode `0600`, and names finite limits, the
  pinned revisions, the signer key, the dispatch log and a new output file.
- The report-signer private key is readable only by `insights-research` and is
  never readable by the webhook service, bridge or reviewer. The build-authority
  private key is not on this host; the service may read the build enrollment
  public-key file. Never put a private key in an enrollment file.
- The review config's provider is authorized for the intended use. Under the
  current unit, `NoNewPrivileges=yes` limits it to controlled-test/fake work;
  production OMP is `OMP_EXECUTION_BLOCKED`, and the sudo-based Linux handoff
  is not usable.
- The output file does not exist. Its parent directory exists under
  `/var/lib/insights-research` and is writable only by that identity; the
  dispatch log directory is likewise private and writable.

```bash
sudo systemctl start insights-promotion-research.service
systemctl show insights-promotion-research.service \
  -p ActiveState -p Result -p ExecMainStatus
journalctl -u insights-promotion-research.service -n 100 --no-pager
```

Expected: the one-shot ends with `Result=success` and exit status 0; the journal
contains one JSON summary with `ok:true`, `reportId` and `outputFile`. The
envelope is private and mode `0600`; it is not an approval, a publication or an
accepted review. Submit it separately through the local bridge only when the
report is intended for the service.

Expected failure: exit status 1 and `Promotion report rejected: <reason>`, or a
startup/usage error with exit status 2. Common reasons are
`OMP_EXECUTION_BLOCKED`, `SIGNER_UNAVAILABLE`, `REVIEW_FAILED`,
`INVALID_OPTIONS`, a missing/moved revision, or a build-package verification
failure. No output file is written on failure. Do not relax limits, add a
provider key or retry with a different model to make it pass. A timeout is a
hard stop; inspect the journal and require operator resolution.

A controlled-test or fake-provider envelope is not approvable. Do not describe
it as a real review or ingest it as a real-approval report.

## Separate reviewer execution (blocked)

`insights-review-reviewer.service` is a template only. The repository has no
reviewer-only production entrypoint: the reviewer is currently an internal
second call inside `run` and the promotion producer. The only separate
reviewer-role invocation exposed by the CLI is
`benchmark --mode attended-smoke`, which is attended, non-gateable and not a
production review.

Do not install, start or enable the reviewer unit. Before it can exist:

- a reviewer-only entrypoint with its own config, cwd, identity and logs;
- read-only evidence and submit-verdict only, with no repo write, publication,
  approval, budget or enrollment authority;
- a provider boundary that gives the reviewer only a private broker socket,
  never the proposer's OMP home, session, credential or mutable drafts;
- reviewer attestation issuance from an implemented, independently verified
  signing service with key custody and authenticated run records;
- Gate 2 and trust-policy verification against those records, with failures
  deferring;
- recorded sandbox, benchmark, provider and budget authorizations, then human
  activation approval.

Until those exist, no reviewer verdict is authenticated or independent, and no
agent decision is accepted. Do not claim otherwise.

## Budget and provider refusal

The promotion webhook, bridge and recovery units are no-inference by
construction. They must not receive `OMP_*`, provider keys or model flags. If a
provider request appears in their journal, stop the unit and investigate the
environment.

Bounded research and reviewer work are different:

- The current production OMP path refuses with `OMP_EXECUTION_BLOCKED` before
  spawning a worker. Do not work around it, supply a worker path, or treat a
  fake/controlled-test result as a real review.
- `run --pending` refuses without an approved benchmark gate with
  `BENCHMARK_GATE_REQUIRED`.
- `benchmark --mode attended-smoke` refuses without
  `--authorize-real-execution` with `BENCHMARK_AUTH_REQUIRED`; the flag is an
  operator assertion, not an authenticated authorization.
- The benchmark stops at the approved $30 ceiling with
  `BENCHMARK_BUDGET_STOP`. A budget stop is a successful safety action:
  preserve the evidence, do not raise the cap or add credit to make the run
  pass.
- A report with a non-production provider, a missing signer, or an incapable
  review path fails closed with codes such as `NON_PRODUCTION_REPORT`,
  `SIGNER_UNAVAILABLE`, `INVALID_OPTIONS`, `REVIEW_FAILED` or
  `REPORT_VERIFICATION_FAILED`.

Provider timeouts, rate limits, unavailable evidence and malformed output are
deferrals, not approvals. There is no proposer fallback, no cached approval and
no silent model substitution. Record the observed usage, stop, and require
human resolution before retrying. Never put raw model output, private
unredacted artifacts or provider credentials in Git, an issue, a PR or a log
excerpt.

## Backup

The backup primitive is operator-only and performs no network, provider,
service or GitHub action:

```text
scripts/insights/promotion-backup.ts backup --source <sqlite> --output <sqlite>
```

### Scheduled template

`deploy/systemd/insights-promotion-backup.service` and `.timer` provide a
daily 03:30 UTC best-effort snapshot through `promotion-backup-run.ts`. The
protected `/etc/insights-promotion/backup.json` must be owner-only and name the
live database, backup directory and retention days. The runner uses
`VACUUM INTO`; a live writer can still return `SQLITE_BUSY`. Treat that as a
failed backup and use the stop-first procedure below when a quiet backup is
required. Do not install or enable the timer without the same host and secret
approval as the service.

### Stop-first manual backup

Stop the service first for a quiet, reviewable backup:

```bash
sudo systemctl stop insights-promotion.service
sudo pgrep -a -f 'promotion-service\.ts serve' || true
sudo install -d -o root -g root -m 0700 /var/backups/insights-promotion

BACKUP="/var/backups/insights-promotion/promotion-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
sudo /usr/local/bin/bun \
  /opt/aidans-patches-insights/current/scripts/insights/promotion-backup.ts \
  backup \
  --source /var/lib/insights-promotion/promotion.sqlite \
  --output "$BACKUP"
```

Expected JSON includes `sourcePath`, `outputPath`, `sha256`, `bytes`,
`schemaVersion` and `tables`. Record the output path, SHA-256, byte size and
schema version in the operator record. The command creates a new mode-`0600`
file; it refuses an existing output, a symlink, a non-regular source, or a
database that fails `PRAGMA integrity_check` or lacks
`promotion_schema_version`.

The primitive uses `VACUUM INTO`. A live attempt can fail with a SQLite lock
error while a writer is active, and the command has no retry loop. The
supported procedure is to stop the service first. If you run it live, treat
`SQLITE_BUSY` or a lock error as a failed backup and repeat after stopping the
service; do not claim an unverified live snapshot. Do not run `sqlite3 .backup`
against a live writer without the same coordination, and do not copy only
`promotion.sqlite` while WAL sidecars contain committed data.

Retention and protection:

- Keep backups outside `/var/lib/insights-promotion`, outside Git and outside
  the research dataset.
- Backups contain report and approval state; treat them as private operational
  data with mode `0600` and a root-owned parent.
- Do not include the writer-lock directory, the handoff socket, raw evidence,
  provider output or credentials in a backup.
- Verify a backup by its recorded SHA-256 and by running the restore command
  against a disposable target, not by opening it in place.

## Restore

Restore is destructive and requires explicit operator approval for the state
loss. The primitive refuses to run against a live database or with `-wal` or
`-shm` sidecars present. It also requires `--replace` for an existing target.
If the current database must be retained for audit, take a backup with the
backup command before step 1, record its SHA-256, and keep it outside the
service state directory.

### 1. Stop every writer and confirm

```bash
sudo systemctl stop insights-promotion.service
sudo systemctl stop insights-promotion-recovery.service 2>/dev/null || true
sudo systemctl disable --now insights-promotion-recovery.timer 2>/dev/null || true
sudo systemctl status insights-promotion.service --no-pager
sudo pgrep -a -f 'promotion-service\.ts'
sudo lsof /var/lib/insights-promotion/promotion.sqlite 2>/dev/null || true
```

Expected: the service is `inactive (dead)`, no `promotion-service.ts` process
remains, and no process holds the database. If either check fails, stop and
find the writer. Never delete another holder's lock or a running process's
files.

### 2. Inspect and resolve SQLite sidecars

```bash
sudo ls -la /var/lib/insights-promotion/promotion.sqlite*
```

If `promotion.sqlite-wal` or `promotion.sqlite-shm` exists, the restore
primitive will reject the target with `live-sidecars`. Resolve them only after
the service is stopped and a final backup attempt has succeeded:

```bash
# Optional: checkpoint committed WAL pages first if sqlite3 is installed.
sudo -u insights-promotion sqlite3 \
  /var/lib/insights-promotion/promotion.sqlite \
  'PRAGMA wal_checkpoint(TRUNCATE);' || true

QUARANTINE="/var/backups/insights-promotion/quarantine-$(date -u +%Y%m%dT%H%M%SZ)"
sudo install -d -o root -g root -m 0700 "$QUARANTINE"
sudo mv /var/lib/insights-promotion/promotion.sqlite-wal "$QUARANTINE/" 2>/dev/null || true
sudo mv /var/lib/insights-promotion/promotion.sqlite-shm "$QUARANTINE/" 2>/dev/null || true
```

Expected: the target directory contains only `promotion.sqlite` (and unrelated
files), and the quarantined sidecars remain available for inspection. Moving
sidecars without a successful checkpoint discards their uncheckpointed state;
only do this with approval for that loss. Never delete sidecars recursively or
restore from a directory whose owner or mode is unexpected.

### 3. Resolve a stale writer lock

The service uses `<sqlitePath>.promotion-writer-lock` as an exclusive writer
lock. An unclean stop can leave it behind. Inspect it only after confirming no
writer remains:

```bash
LOCK=/var/lib/insights-promotion/promotion.sqlite.promotion-writer-lock
sudo ls -ld "$LOCK"
sudo find "$LOCK" -maxdepth 1 -mindepth 1 -ls
```

Expected for an empty lock: a real directory (not a symlink), owned by
`insights-promotion`, mode `0700`, containing no files. If a verified Unix
socket named `report.sock` is the only entry, unlink that socket and then
remove the empty directory; never remove recursively:

```bash
sudo test -S "$LOCK/report.sock" && sudo rm -f "$LOCK/report.sock"
sudo rmdir "$LOCK"
```

Do not remove a lock whose owner, mode or type is unexpected, and do not remove
another holder's lock or a running process's socket. If `rmdir` fails because
the directory is non-empty, stop and inspect instead of forcing removal.

### 4. Restore the verified backup

```bash
sudo /usr/local/bin/bun \
  /opt/aidans-patches-insights/current/scripts/insights/promotion-backup.ts \
  restore \
  --backup /var/backups/insights-promotion/<BACKUP>.sqlite \
  --target /var/lib/insights-promotion/promotion.sqlite \
  --replace
sudo chown insights-promotion:insights-promotion \
  /var/lib/insights-promotion/promotion.sqlite
sudo chmod 0600 /var/lib/insights-promotion/promotion.sqlite
```

Expected JSON includes `backupPath`, `targetPath`, `sha256`, `bytes` and
`schemaVersion`. The command verifies the backup is a promotion database,
checks its integrity, rejects `-wal`/`-shm` at the target, atomically replaces
the target and re-verifies the restored schema version. Running it as root is
required to read a root-owned backup; the follow-up `chown`/`chmod` restore the
service-owned target expected by the service identity. If the backup was
created under a different ownership scheme, adjust these two commands
deliberately and verify with `namei -l`.

### 5. Start and verify

```bash
sudo systemctl start insights-promotion.service
curl --fail --silent --show-error http://127.0.0.1:8787/healthz
journalctl -u insights-promotion.service -n 100 --no-pager
```

Expected: health returns `{"status":"ok"}`, startup succeeds, and the gate
reports its actual result. A restored older database may trigger migrations; a
schema newer than the code is unsupported for rollback. If the gate fails,
report the failure; do not edit the database or fake a check. Keep the
quarantined sidecars until the restored state is verified and the incident
record is complete.

## Signer enrollment, rotation and revocation

### Promotion report signer

The service loads `enrollmentPath` at startup and rechecks it during ingestion
and revalidation. A detected change or unreadable file blocks verification
until the service is restarted with the updated protected configuration.

1. Prepare a new protected enrollment JSON outside Git, owned by the service
   identity and mode `0600`. Add the new public key with its exact target scope.
2. Validate the JSON with `jq empty` and confirm the private key is not present.
3. Stop the service, atomically replace the enrollment, and start it again.
4. Produce a fresh report signed by the new key, then revoke the old signer by
   adding its ID or public-key SHA-256 to `revokedSignerIds` /
   `revokedPublicKeySha256`.
5. Restart and verify that an old report now fails verification. Old reports
   are not retroactively re-signed.

Expected: after revocation, verification fails closed with a report/reason
such as `REPORT_VERIFICATION_FAILED`; produce a new report and require a new
approval when the fingerprint changes. Never edit an enrollment in place to
make an old signature pass, and never put a private key in an enrollment file.

### Build authority

Use a different Ed25519 key from every report signer. Rotate
`buildEnrollmentPath` by replacing its single public key with the new key and
rotate `buildArtifactDirectory` with that key; there is no separate revocation
list in the build enrollment. Verify the new signed packages for both candidate
and base before treating the replacement as active. Never reuse a build key as
a report signer.

### Reviewer attestation trust policy

The trust-policy primitives exist in
`scripts/insights/reviewer-attestation-trust.ts`:

- `rotateReviewerEnrollment(policy, { enrollment, at })`;
- `revokeReviewerEnrollment(policy, { principal, keyId, revokedAt, reason, approver })`.

There is a local `scripts/insights/reviewer-service.ts` operator CLI with an
append-only SQLite run store, but **no deployed signing service, independent key
custody, or independently verified execution store**. Do not claim that a
trust-policy update issues an attestation or activates agent acceptance. Any
rotation/revocation is a staged, reviewed data change; the local service must
be independently verified and activated before it can use the new key.

Revocation example, run as the operator identity against a staged file:

```bash
sudo install -d -o insights-reviewer -g insights-reviewer -m 0700 \
  /var/lib/insights-reviewer
sudo /usr/local/bin/bun -e '
import { readFileSync, writeFileSync } from "node:fs";
import { revokeReviewerEnrollment } from "/opt/aidans-patches-insights/current/scripts/insights/reviewer-attestation-trust.ts";
const policy = JSON.parse(readFileSync("/etc/insights-review/trust-policy.json", "utf8"));
const next = revokeReviewerEnrollment(policy, {
  principal: "<principal>",
  keyId: "<key-id>",
  revokedAt: "<YYYY-MM-DDTHH:MM:SSZ>",
  reason: "<reason>",
  approver: "<approver>",
});
writeFileSync("/var/lib/insights-reviewer/trust-policy.next.json", `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
'
```

Expected: a new policy file is written under the reviewer state directory; the
input is unchanged. Revocation requires an approver different from the
principal and any non-null `revocation` invalidates every attestation under
that key immediately, including a revocation scheduled for a future time.
Review the new file and replace the policy only through the approved change
process. For rotation, prepare the new enrollment as a separate protected JSON
file and call `rotateReviewerEnrollment(policy, { enrollment, at })` through
the same reviewed one-off process; do not construct the key, scope or approver
inside the research dataset.

Rotation order: enroll the new public key with overlap, bind the previous key
and approver/time, stop issuing under the old key, then revoke the old key.
Rotation never re-signs earlier statements; a decision that must remain valid
is re-issued. Missing, expired, revoked or unavailable trust material defers;
it never defaults to valid. There is no in-place edit of history.

## Blocked GitHub approval-required runs

A pull request opened or updated by `GITHUB_TOKEN` may produce workflow runs
that GitHub requires a human to approve. The host and its agents cannot approve
them. Surface the condition as **blocked**, not as a missing dashboard or a
silent success.

1. Open the PR's checks and identify the run held for approval.
2. Record the PR, workflow, run ID and the exact "approval required" state.
3. A human maintainer with repository write access approves the run in GitHub.
   The host must not use a token, App installation or script to approve it.
4. Do not add `pull_request_target`, disable fork protections, or weaken the
   approval rule to make the run start.
5. After approval, the normal check and gate path runs. If the gate check is
   absent, inspect the webhook delivery and service journal; never create a
   check manually to turn the PR green.

The promotion approval is separate from workflow-run approval. The only
accepted dashboard command is exactly:

```text
/insights-approve report=rpt-<64 hex> fingerprint=<64 hex>
```

The actor must be a human `User` with freshly read `maintain` or `admin`
permission. Bots, Apps, workflow tokens, wildcard or extra arguments, wrong
IDs/fingerprints and expired reports fail closed. Do not automate this comment,
and do not describe it as an independent code review or a reviewer verdict.

Merge-queue or synthetic-group approvals are not an activation path while the
approvable synthetic build/report path is unavailable. They fail closed; do
not mark them successful manually.

## Rollback

### Code rollback

```bash
sudo systemctl stop insights-promotion.service
sudo systemctl stop insights-promotion-recovery.service 2>/dev/null || true
sudo systemctl disable --now insights-promotion-recovery.timer 2>/dev/null || true
sudo ln -sfn /opt/aidans-patches-insights/releases/<PREVIOUS-RELEASE> \
  /opt/aidans-patches-insights/current
sudo systemctl daemon-reload
sudo systemctl start insights-promotion.service
curl --fail --silent http://127.0.0.1:8787/healthz
```

Expected: the previous release starts and health returns `ok`. SQLite
migrations are forward-only in practice: a database migrated by a newer release
may be incompatible with older code. If startup fails on schema, stop and
restore a pre-update backup only with approval; do not delete migration rows.

### Configuration or unit rollback

Restore the previous protected config or unit files, run
`sudo systemctl daemon-reload`, restart, and re-run the health and journal
checks. Keep the previous files until the rollback is verified. Do not delete
the state directory, database, backups, handoff directory or evidence.

### Promotion rollback

A failed gate is not rolled back by editing a check, deleting a delivery row or
forcing a status. Revert the candidate through a reviewed Git change, produce a
fresh report for the new candidate/base, and require a new approval unless the
GitHub-side exact reviewed-input fingerprint comparison carries the prior
approval forward. Never force-push a protected branch, merge through an admin
bypass, or publish/deploy as part of rollback.

## Incident response

### Suspected key or signing compromise

For the promotion and build signer keys, and for any future signing service:
stop the affected units, suspend issuance, revoke the affected key or trust
root, invalidate dependent reports/approvals/attestations, rotate, require
independent re-review, and record the incident in append-only audit history.
A compromised signing service can issue internally consistent forgeries;
invalidate every affected decision. Publication remains blocked until re-review
passes under the restored trust policy. Person-signed decision events are not
invalidated by a signing-service compromise.

### Suspected host compromise

```bash
sudo systemctl stop insights-promotion.service
sudo systemctl stop insights-promotion-recovery.service 2>/dev/null || true
sudo systemctl disable --now insights-promotion-recovery.timer 2>/dev/null || true
sudo systemctl stop insights-promotion-research.service 2>/dev/null || true
sudo systemctl stop insights-review-reviewer.service 2>/dev/null || true
```

Isolate the host, preserve logs and the database (including sidecars) with
checksums, rotate every secret and key, revoke the GitHub App installation and
signer enrollments, and notify maintainers. Do not delete evidence, rewrite
history, or “clean up” the database before forensic capture.

### Webhook forgery or secret exposure

Rotate the webhook secret in GitHub and `/etc/insights-promotion/promotion.env`
through the approved secret process, restart the service, and inspect delivery
records. An invalid signature must produce no work. Do not disable signature
verification to recover.

### Duplicate dashboards or comments

Close or merge all but the canonical `dev` → `main` dashboard PR and delete
duplicate bot comments only after recording them. Then reconcile. Never let
two dashboards or two matching bot comments produce an ambiguous update.

### GitHub outage or rate limit

Typed transport errors mean the gate cannot establish a fresh result. Restore
access and reconcile. An earlier published success may remain until updated;
do not claim it is current, and do not bypass the gate or publish manually.

## What must never be automated

- Approving, merging or writing a protected branch.
- Publishing, releasing, deploying, activating timers or connecting a webhook
  without human approval.
- Creating, rotating or exporting keys, secrets or App installations.
- Deleting delivery rows, leases, writer locks, handoff directories, evidence
  or audit history to force a retry.
- Fabricating a report, reviewer attestation, signature, approval, check or
  benchmark result.
- Treating a fake, controlled-test or synthetic report as approvable.
- Substituting a model, adding a fallback or raising a budget to defeat a
  refusal.
- Approving an approval-required GitHub workflow run with a token or App.
- Re-signing old decisions, editing trust policy in place, or backdating
  rotation/revocation.
- Restoring a database while the service is running or deleting `-wal`/`-shm`
  without confirming writers and accepting state loss.
- Exposing `/healthz` or the service port publicly.
- Putting secrets, raw evidence, private model output or personal data in Git,
  logs, units, issues or PRs.

## Verification limits

The templates and this runbook were added without a host, GitHub, credential or
deployment action. The following remain **unverified** in this change and must
be run on a reviewed target host before activation:

- `systemd-analyze verify` and `systemd-analyze security` for every unit.
- A Linux start, health check, stop and restart-recovery exercise.
- TLS certificate issuance, DNS resolution, reverse-proxy body preservation and
  firewall rules.
- A real GitHub webhook delivery, replay and burst test with a non-production
  fixture.
- Backup and restore with a real promotion database, including `-wal`/`-shm`
  handling.
- The deployed signing service, independent key custody, authenticated Gate 2
  run-record store, reviewer attestation issuance, and any unattended provider
  execution. The local `reviewer-service.ts` CLI is not a deployed or
  independently verified service.
- Separate reviewer execution: no reviewer-only production entrypoint exists,
  so `insights-review-reviewer.service` is a blocked template and must not be
  installed or enabled.

Repository-side checks for this documentation are the applicable
`bun run format:check` and `bun run lint` scopes. Unit files are not covered by
Prettier or Oxlint; use `systemd-analyze verify` on the target host. Do not
claim any target-host check as completed from a checkout-only review.
