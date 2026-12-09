// Synthetic fixtures only. No key here is an operator key, no run is a real
// review, and no attestation is an acceptance or publication event.
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { canonicalJson } from './canonical';
import {
  ReviewerService,
  ReviewerServiceError,
  loadReviewerServiceConfig,
  openReviewerService,
  runReviewerServiceCli,
  verifyReviewerServiceAttestation,
} from './reviewer-service';
import type {
  ReviewerServiceAuthorizeInput,
  ReviewerServiceConfig,
  ReviewerServiceRunInput,
} from './reviewer-service';

const now = '2026-06-01T12:00:00Z';
const datasetRevision = 'a'.repeat(40);
const CONFIG_BYTES = 'reviewed-config';
const sha256 = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');

interface Fixture {
  readonly directory: string;
  readonly configPath: string;
  readonly keyPath: string;
  readonly policyPath: string;
  readonly sqlitePath: string;
  readonly config: ReviewerServiceConfig;
  readonly publicKeyPem: string;
  cleanup(): void;
}

function writePrivateFile(path: string, content: string): void {
  writeFileSync(path, content, { encoding: 'utf8', mode: 0o600 });
  chmodSync(path, 0o600);
}

function enrollment(
  publicKeyPem: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: 'insights-reviewer-enrollment',
    version: 1,
    principal: 'reviewer-1',
    credentialId: 'credential-reviewer',
    keyId: 'key-1',
    role: 'reviewer',
    publicKeyPem,
    allowedModelIds: ['model-1'],
    allowedConfigSha256: [sha256(CONFIG_BYTES)],
    scopes: [{ datasetRevision, taskKeys: ['task-1'] }],
    notBefore: '2026-01-01T00:00:00Z',
    notAfter: '2027-01-01T00:00:00Z',
    approvedAt: '2025-12-01T00:00:00Z',
    approver: 'operator-1',
    rotation: null,
    revocation: null,
    ...overrides,
  };
}

function trustPolicy(publicKeyPem: string): Record<string, unknown> {
  return {
    kind: 'insights-reviewer-trust-policy',
    version: 1,
    enrollments: [enrollment(publicKeyPem)],
  };
}

interface FixtureOptions {
  readonly policy?: (publicKeyPem: string) => Record<string, unknown>;
}

function createFixture(options: FixtureOptions = {}): Fixture {
  const directory = mkdtempSync(join(tmpdir(), 'reviewer-service-'));
  chmodSync(directory, 0o700);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString();
  const keyPath = join(directory, 'reviewer-service-key.pem');
  writePrivateFile(
    keyPath,
    privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  );
  const policyPath = join(directory, 'trust-policy.json');
  writePrivateFile(
    policyPath,
    JSON.stringify((options.policy ?? trustPolicy)(publicKeyPem)),
  );
  const sqlitePath = join(directory, 'reviewer-service.sqlite');
  const configPath = join(directory, 'reviewer-service.json');
  const configInput = {
    kind: 'insights-reviewer-service-config',
    version: 1,
    serviceId: 'service-1',
    serviceCredentialId: 'credential-service',
    serviceNotBefore: '2026-01-01T00:00:00Z',
    serviceNotAfter: '2027-01-01T00:00:00Z',
    sqlitePath,
    stateDirectory: directory,
    privateKeyFile: keyPath,
    trustPolicyFile: policyPath,
    datasetRevision,
  };
  writePrivateFile(configPath, JSON.stringify(configInput));
  const config = loadReviewerServiceConfig(configPath);
  return {
    directory,
    configPath,
    keyPath,
    policyPath,
    sqlitePath,
    config,
    publicKeyPem,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

const fixtures: Fixture[] = [];
const services: ReviewerService[] = [];

afterEach(() => {
  for (const service of services.splice(0)) {
    try {
      service.close();
    } catch {
      // Already closed by the test.
    }
  }
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function fixture(options?: FixtureOptions): Fixture {
  const created = createFixture(options);
  fixtures.push(created);
  return created;
}

function service(created: Fixture): ReviewerService {
  const opened = openReviewerService(created.config);
  services.push(opened);
  return opened;
}

function authorizeInput(
  overrides: Partial<ReviewerServiceAuthorizeInput> = {},
): ReviewerServiceAuthorizeInput {
  return {
    authorizationId: 'authorization-1',
    reviewer: {
      principal: 'reviewer-1',
      credentialId: 'credential-reviewer',
      keyId: 'key-1',
    },
    taskKeys: ['task-1'],
    notBefore: '2026-01-01T00:00:00Z',
    notAfter: '2027-01-01T00:00:00Z',
    at: now,
    ...overrides,
  };
}

function runInput(
  overrides: Partial<ReviewerServiceRunInput> = {},
): ReviewerServiceRunInput {
  return {
    runId: 'run-1',
    invocationId: 'invocation-1',
    authorizationId: 'authorization-1',
    status: 'completed',
    reviewer: {
      principal: 'reviewer-1',
      credentialId: 'credential-reviewer',
      keyId: 'key-1',
    },
    author: { principal: 'author-1', credentialId: 'credential-author' },
    taskKey: 'task-1',
    recordId: 'record-1',
    scopeFingerprint: 'b'.repeat(64),
    evidenceIds: ['evidence-a', 'evidence-b'],
    modelId: 'model-1',
    providerId: 'provider-1',
    verdict: 'accept',
    startedAt: '2026-06-01T10:30:00Z',
    authenticatedAt: '2026-06-01T10:31:00Z',
    completedAt: '2026-06-01T10:50:00Z',
    now,
    reviewed: {
      packet: Buffer.from('packet-bytes'),
      proposal: Buffer.from('proposal-bytes'),
      config: Buffer.from(CONFIG_BYTES),
      promptPolicy: Buffer.from('prompt-policy'),
      schemaPolicy: Buffer.from('schema-policy'),
      toolPolicy: Buffer.from('tool-policy'),
    },
    ...overrides,
  };
}

function issueInput(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    runId: 'run-1',
    issuedAt: '2026-06-01T11:30:00Z',
    expiresAt: '2026-06-01T13:00:00Z',
    now,
    ...overrides,
  };
}

function countRows(sqlitePath: string, table: string): number {
  const db = new Database(sqlitePath, { readonly: true });
  try {
    return (
      db
        .query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM ${table}`)
        .get()?.count ?? 0
    );
  } finally {
    db.close();
  }
}

function expectServiceError(
  action: () => unknown,
  code: ReviewerServiceError['code'],
): ReviewerServiceError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ReviewerServiceError);
    expect((error as ReviewerServiceError).code).toBe(code);
    return error as ReviewerServiceError;
  }
  throw new Error('expected a reviewer service error');
}

describe('reviewer signing service', () => {
  test('authorizes, records, issues, exports and verifies the full flow', () => {
    const created = fixture();
    const signing = service(created);
    const authorization = signing.authorizeReviewer(authorizeInput());
    expect(authorization.datasetRevision).toBe(datasetRevision);
    expect(authorization.taskKeys).toEqual(['task-1']);

    const run = signing.recordRun(runInput());
    expect(run.packetSha256).toBe(sha256('packet-bytes'));
    expect(run.proposalSha256).toBe(sha256('proposal-bytes'));
    expect(run.evidenceIds).toEqual(['evidence-a', 'evidence-b']);
    expect(run.author.principal).toBe('author-1');

    const issued = signing.issueAttestation(issueInput());
    expect(issued.envelope.payload.verdict).toBe('accept');
    expect(issued.envelope.payload.principal).toBe('reviewer-1');
    expect(issued.envelopeSha256).toBe(sha256(canonicalJson(issued.envelope)));

    const output = join(created.directory, 'gate2.json');
    const exported = signing.exportGate2(output);
    expect(readFileSync(output, 'utf8')).toBe(canonicalJson(exported.records));
    expect(exported.sha256).toBe(sha256(canonicalJson(exported.records)));
    expect(exported.records.services).toHaveLength(1);
    expect(exported.records.authorizations).toHaveLength(1);
    expect(exported.records.runs).toHaveLength(1);

    const verification = verifyReviewerServiceAttestation({
      config: created.config,
      runId: 'run-1',
      envelope: issued.envelope,
      records: exported.records,
      now,
    });
    expect(verification.authorized).toBe(true);
    expect(verification.gate2.status).toBe('authorized');
    expect(verification.gate2.reviewerPrincipal).toBe('reviewer-1');
    expect(verification.gate2.authorPrincipal).toBe('author-1');

    const envelopePath = join(created.directory, 'envelope.json');
    writeFileSync(envelopePath, JSON.stringify(issued.envelope));
    let stdout = '';
    const exitCode = runReviewerServiceCli(
      [
        'verify',
        '--config',
        created.configPath,
        '--records',
        output,
        '--envelope',
        envelopePath,
        '--run-id',
        'run-1',
        '--now',
        now,
      ],
      { stdout: (message) => (stdout += message), stderr: () => undefined },
    );
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout).status).toBe('authorized');
  });

  test('exposes explicit CLI commands with no defaults', () => {
    const created = fixture();
    const reviewed = join(created.directory, 'reviewed-inputs');
    mkdirSync(reviewed, { mode: 0o700 });
    const paths = {
      packet: join(reviewed, 'packet.bin'),
      proposal: join(reviewed, 'proposal.bin'),
      config: join(reviewed, 'config.bin'),
      prompt: join(reviewed, 'prompt.bin'),
      schema: join(reviewed, 'schema.bin'),
      tool: join(reviewed, 'tool.bin'),
    };
    writeFileSync(paths.packet, 'packet-bytes');
    writeFileSync(paths.proposal, 'proposal-bytes');
    writeFileSync(paths.config, CONFIG_BYTES);
    writeFileSync(paths.prompt, 'prompt-policy');
    writeFileSync(paths.schema, 'schema-policy');
    writeFileSync(paths.tool, 'tool-policy');

    let stdout = '';
    let stderr = '';
    const run = (args: string[]) =>
      runReviewerServiceCli(args, {
        stdout: (message) => (stdout += message),
        stderr: (message) => (stderr += message),
      });

    expect(run(['authorize', '--config', created.configPath])).toBe(2);
    expect(stderr).toContain('Usage:');

    stdout = '';
    stderr = '';
    expect(
      run([
        'authorize',
        '--config',
        created.configPath,
        '--authorization-id',
        'authorization-1',
        '--reviewer-principal',
        'reviewer-1',
        '--reviewer-credential-id',
        'credential-reviewer',
        '--reviewer-key-id',
        'key-1',
        '--task-key',
        'task-1',
        '--not-before',
        '2026-01-01T00:00:00Z',
        '--not-after',
        '2027-01-01T00:00:00Z',
        '--at',
        now,
      ]),
    ).toBe(0);
    expect(JSON.parse(stdout).status).toBe('authorized');

    stdout = '';
    expect(
      run([
        'record-run',
        '--config',
        created.configPath,
        '--run-id',
        'run-1',
        '--invocation-id',
        'invocation-1',
        '--authorization-id',
        'authorization-1',
        '--status',
        'completed',
        '--reviewer-principal',
        'reviewer-1',
        '--reviewer-credential-id',
        'credential-reviewer',
        '--reviewer-key-id',
        'key-1',
        '--author-principal',
        'author-1',
        '--author-credential-id',
        'credential-author',
        '--task-key',
        'task-1',
        '--record-id',
        'record-1',
        '--scope-fingerprint',
        'b'.repeat(64),
        '--evidence-id',
        'evidence-b',
        '--evidence-id',
        'evidence-a',
        '--model-id',
        'model-1',
        '--provider-id',
        'provider-1',
        '--verdict',
        'accept',
        '--started-at',
        '2026-06-01T10:30:00Z',
        '--authenticated-at',
        '2026-06-01T10:31:00Z',
        '--completed-at',
        '2026-06-01T10:50:00Z',
        '--packet',
        paths.packet,
        '--proposal',
        paths.proposal,
        '--model-config',
        paths.config,
        '--prompt-policy',
        paths.prompt,
        '--schema-policy',
        paths.schema,
        '--tool-policy',
        paths.tool,
        '--now',
        now,
      ]),
    ).toBe(0);
    expect(JSON.parse(stdout).status).toBe('recorded');

    stdout = '';
    expect(
      run([
        'issue',
        '--config',
        created.configPath,
        '--run-id',
        'run-1',
        '--issued-at',
        '2026-06-01T11:30:00Z',
        '--expires-at',
        '2026-06-01T13:00:00Z',
        '--now',
        now,
      ]),
    ).toBe(0);
    const issued = JSON.parse(stdout) as { envelope: unknown };
    const output = join(created.directory, 'gate2-cli.json');
    stdout = '';
    expect(
      run(['export-gate2', '--config', created.configPath, '--output', output]),
    ).toBe(0);
    expect(JSON.parse(stdout).status).toBe('exported');

    const envelopePath = join(created.directory, 'envelope-cli.json');
    writeFileSync(envelopePath, JSON.stringify(issued.envelope));
    stdout = '';
    expect(
      run([
        'verify',
        '--config',
        created.configPath,
        '--records',
        output,
        '--envelope',
        envelopePath,
        '--run-id',
        'run-1',
        '--now',
        now,
      ]),
    ).toBe(0);
    expect(JSON.parse(stdout).status).toBe('authorized');
  });

  test('rejects duplicate IDs, replay and tampered evidence', () => {
    const created = fixture();
    const signing = service(created);
    signing.authorizeReviewer(authorizeInput());
    signing.recordRun(runInput());
    signing.issueAttestation(issueInput());

    expectServiceError(
      () => signing.authorizeReviewer(authorizeInput()),
      'conflict',
    );
    expectServiceError(() => signing.recordRun(runInput()), 'conflict');
    expectServiceError(
      () => signing.issueAttestation(issueInput()),
      'conflict',
    );
    expect(countRows(created.sqlitePath, 'reviewer_authorizations')).toBe(1);
    expect(countRows(created.sqlitePath, 'reviewer_runs')).toBe(1);
    expect(countRows(created.sqlitePath, 'reviewer_attestations')).toBe(1);

    const output = join(created.directory, 'gate2.json');
    const exported = signing.exportGate2(output);
    const stored = new Database(created.sqlitePath, { readonly: true });
    const envelopeJson = stored
      .query<{ envelope_json: string }, []>(
        'SELECT envelope_json FROM reviewer_attestations',
      )
      .get()!.envelope_json;
    stored.close();
    const envelope = JSON.parse(envelopeJson) as {
      payload: { verdict: string };
    };
    envelope.payload.verdict = 'reject';
    expectServiceError(
      () =>
        verifyReviewerServiceAttestation({
          config: created.config,
          runId: 'run-1',
          envelope,
          records: exported.records,
          now,
        }),
      'rejected',
    );

    const tamperedRecords = JSON.parse(JSON.stringify(exported.records)) as {
      runs: Array<{ packetSha256: string }>;
    };
    tamperedRecords.runs[0]!.packetSha256 = 'c'.repeat(64);
    expectServiceError(
      () =>
        verifyReviewerServiceAttestation({
          config: created.config,
          runId: 'run-1',
          envelope: JSON.parse(envelopeJson),
          records: tamperedRecords,
          now,
        }),
      'rejected',
    );

    const originalEnvelope = JSON.parse(envelopeJson) as {
      payload: { verdict: string };
    };
    originalEnvelope.payload.verdict = 'accept';

    signing.close();
    services.splice(services.indexOf(signing), 1);
    const db = new Database(created.sqlitePath);
    try {
      expect(() =>
        db.run(
          "UPDATE reviewer_runs SET record_json = '{}' WHERE run_id = 'run-1'",
        ),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  test('detects tampered stored reviewed bytes and issues nothing', () => {
    const created = fixture();
    const signing = service(created);
    signing.authorizeReviewer(authorizeInput());
    signing.recordRun(runInput());
    signing.close();
    services.splice(services.indexOf(signing), 1);

    const db = new Database(created.sqlitePath);
    try {
      db.run('DROP TRIGGER reviewer_run_inputs_append_only_update');
      db.run(
        "UPDATE reviewer_run_inputs SET bytes = ? WHERE run_id = 'run-1' AND input_kind = 'packet'",
        [Buffer.from('tampered-packet')],
      );
    } finally {
      db.close();
    }

    const reopened = service(created);
    expectServiceError(
      () => reopened.issueAttestation(issueInput()),
      'store-invalid',
    );
    expect(countRows(created.sqlitePath, 'reviewer_attestations')).toBe(0);
  });

  test('rejects shared author, reviewer and service identities', () => {
    const created = fixture();
    const signing = service(created);
    signing.authorizeReviewer(authorizeInput());
    expect(countRows(created.sqlitePath, 'reviewer_runs')).toBe(0);

    expectServiceError(
      () =>
        signing.recordRun(
          runInput({
            author: {
              principal: 'reviewer-1',
              credentialId: 'credential-author',
            },
          }),
        ),
      'rejected',
    );
    expectServiceError(
      () =>
        signing.recordRun(
          runInput({
            author: {
              principal: 'author-1',
              credentialId: 'credential-reviewer',
            },
          }),
        ),
      'rejected',
    );
    expectServiceError(
      () =>
        signing.recordRun(
          runInput({
            author: {
              principal: 'author-1',
              credentialId: 'credential-service',
            },
          }),
        ),
      'rejected',
    );
    expectServiceError(
      () => signing.recordRun(runInput({ taskKey: 'task-2' })),
      'rejected',
    );
    expect(countRows(created.sqlitePath, 'reviewer_runs')).toBe(0);
  });

  test('rejects an author who also holds reviewer authority for the scope', () => {
    const created = fixture({
      policy: (publicKeyPem) => ({
        kind: 'insights-reviewer-trust-policy',
        version: 1,
        enrollments: [
          enrollment(publicKeyPem),
          enrollment(
            generateKeyPairSync('ed25519')
              .publicKey.export({
                type: 'spki',
                format: 'pem',
              })
              .toString(),
            {
              principal: 'author-1',
              credentialId: 'credential-author',
              keyId: 'key-author',
            },
          ),
        ],
      }),
    });
    const signing = service(created);
    signing.authorizeReviewer(authorizeInput());
    expectServiceError(() => signing.recordRun(runInput()), 'rejected');
    expect(countRows(created.sqlitePath, 'reviewer_runs')).toBe(0);
  });

  test('rejects the service credential as a reviewer credential', () => {
    const created = fixture({
      policy: (publicKeyPem) => ({
        kind: 'insights-reviewer-trust-policy',
        version: 1,
        enrollments: [
          enrollment(publicKeyPem, { credentialId: 'credential-service' }),
        ],
      }),
    });
    const signing = service(created);
    expectServiceError(
      () =>
        signing.authorizeReviewer(
          authorizeInput({
            reviewer: {
              principal: 'reviewer-1',
              credentialId: 'credential-service',
              keyId: 'key-1',
            },
          }),
        ),
      'rejected',
    );
    expect(countRows(created.sqlitePath, 'reviewer_authorizations')).toBe(0);
  });

  test('defers issuance after revocation and expiry', () => {
    const created = fixture();
    const signing = service(created);
    signing.authorizeReviewer(authorizeInput());
    signing.recordRun(runInput());

    writePrivateFile(
      created.policyPath,
      JSON.stringify({
        kind: 'insights-reviewer-trust-policy',
        version: 1,
        enrollments: [
          enrollment(created.publicKeyPem, {
            revocation: {
              revokedAt: '2026-06-01T11:00:00Z',
              reason: 'synthetic revocation',
              approver: 'operator-2',
            },
          }),
        ],
      }),
    );
    expectServiceError(
      () => signing.issueAttestation(issueInput()),
      'rejected',
    );
    expect(countRows(created.sqlitePath, 'reviewer_attestations')).toBe(0);

    const expiring = fixture();
    const expiringService = service(expiring);
    expiringService.authorizeReviewer(
      authorizeInput({
        notAfter: '2026-06-01T11:59:00Z',
        at: '2026-06-01T11:00:00Z',
      }),
    );
    expectServiceError(
      () =>
        expiringService.recordRun(
          runInput({
            startedAt: '2026-06-01T11:00:00Z',
            authenticatedAt: '2026-06-01T11:10:00Z',
            completedAt: '2026-06-01T12:10:00Z',
            now: '2026-06-01T12:30:00Z',
          }),
        ),
      'rejected',
    );
    expect(countRows(expiring.sqlitePath, 'reviewer_runs')).toBe(0);

    const expiredEnrollment = fixture({
      policy: (publicKeyPem) => ({
        kind: 'insights-reviewer-trust-policy',
        version: 1,
        enrollments: [
          enrollment(publicKeyPem, {
            notAfter: '2026-06-01T11:59:00Z',
          }),
        ],
      }),
    });
    const expiredService = service(expiredEnrollment);
    expiredService.authorizeReviewer(
      authorizeInput({
        notAfter: '2026-06-01T11:59:00Z',
        at: '2026-06-01T11:00:00Z',
      }),
    );
    expiredService.recordRun(runInput({ now: '2026-06-01T11:00:00Z' }));
    expectServiceError(
      () =>
        expiredService.issueAttestation(
          issueInput({
            issuedAt: '2026-06-01T11:00:00Z',
            expiresAt: '2026-06-01T12:30:00Z',
            now: '2026-06-01T12:00:00Z',
          }),
        ),
      'rejected',
    );
    expect(
      countRows(expiredEnrollment.sqlitePath, 'reviewer_attestations'),
    ).toBe(0);
  });

  test('writes no file or record when an operation fails', () => {
    const created = fixture();
    const signing = service(created);

    expectServiceError(() => signing.recordRun(runInput()), 'rejected');
    expect(countRows(created.sqlitePath, 'reviewer_runs')).toBe(0);
    expect(countRows(created.sqlitePath, 'reviewer_run_inputs')).toBe(0);

    const directory = join(created.directory, 'not-a-file');
    mkdirSync(directory, { mode: 0o700 });
    expectServiceError(() => signing.exportGate2(directory), 'config-insecure');
    expect(existsSync(join(directory, 'gate2.json'))).toBe(false);
    expect(
      readdirSync(created.directory).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);

    const outside = fixture();
    expectServiceError(
      () => signing.exportGate2(join(outside.directory, 'gate2.json')),
      'config-insecure',
    );
    expect(existsSync(join(outside.directory, 'gate2.json'))).toBe(false);
  });
});

describe('reviewer signing service configuration protection', () => {
  function configInput(created: Fixture): Record<string, unknown> {
    return {
      kind: 'insights-reviewer-service-config',
      version: 1,
      serviceId: 'service-1',
      serviceCredentialId: 'credential-service',
      serviceNotBefore: '2026-01-01T00:00:00Z',
      serviceNotAfter: '2027-01-01T00:00:00Z',
      sqlitePath: created.sqlitePath,
      stateDirectory: created.directory,
      privateKeyFile: created.keyPath,
      trustPolicyFile: created.policyPath,
      datasetRevision,
    };
  }

  function rewriteConfig(
    created: Fixture,
    overrides: Record<string, unknown>,
  ): string {
    const path = join(created.directory, 'invalid-config.json');
    writePrivateFile(
      path,
      JSON.stringify({ ...configInput(created), ...overrides }),
    );
    return path;
  }

  test('requires owner-only non-symlink key and trust policy files', () => {
    const created = fixture();
    chmodSync(created.keyPath, 0o644);
    expectServiceError(
      () => loadReviewerServiceConfig(created.configPath),
      'config-insecure',
    );

    chmodSync(created.keyPath, 0o600);
    chmodSync(created.policyPath, 0o644);
    expectServiceError(
      () => loadReviewerServiceConfig(created.configPath),
      'config-insecure',
    );

    chmodSync(created.policyPath, 0o600);
    const link = join(created.directory, 'key-link.pem');
    symlinkSync(created.keyPath, link);
    const linked = rewriteConfig(created, { privateKeyFile: link });
    expectServiceError(
      () => loadReviewerServiceConfig(linked),
      'config-insecure',
    );

    chmodSync(created.keyPath, 0o644);
    let stderr = '';
    const exitCode = runReviewerServiceCli(
      [
        'issue',
        '--config',
        created.configPath,
        '--run-id',
        'run-1',
        '--issued-at',
        '2026-06-01T11:30:00Z',
        '--expires-at',
        '2026-06-01T13:00:00Z',
        '--now',
        now,
      ],
      { stdout: () => undefined, stderr: (message) => (stderr += message) },
    );
    expect(exitCode).toBe(2);
    expect(stderr).not.toContain('PRIVATE KEY');
  });

  test('rejects relative, shared and out-of-state paths', () => {
    const created = fixture();
    expectServiceError(
      () => loadReviewerServiceConfig('relative.json'),
      'config-insecure',
    );
    const shared = rewriteConfig(created, { stateDirectory: tmpdir() });
    expectServiceError(
      () => loadReviewerServiceConfig(shared),
      'config-insecure',
    );
    const outside = rewriteConfig(created, {
      sqlitePath: join(tmpdir(), 'outside.sqlite'),
    });
    expectServiceError(
      () => loadReviewerServiceConfig(outside),
      'config-insecure',
    );
    const relativeKey = rewriteConfig(created, {
      privateKeyFile: 'key.pem',
    });
    expectServiceError(
      () => loadReviewerServiceConfig(relativeKey),
      'config-invalid',
    );
  });

  test('rejects an unprotected config file and a mismatched store', () => {
    const created = fixture();
    chmodSync(created.configPath, 0o644);
    expectServiceError(
      () => loadReviewerServiceConfig(created.configPath),
      'config-insecure',
    );
    chmodSync(created.configPath, 0o600);

    const signing = service(created);
    signing.close();
    services.splice(services.indexOf(signing), 1);
    const changed = rewriteConfig(created, {
      serviceId: 'service-2',
      serviceCredentialId: 'credential-service-2',
    });
    const changedConfig = loadReviewerServiceConfig(changed);
    expectServiceError(() => openReviewerService(changedConfig), 'conflict');
  });
});
