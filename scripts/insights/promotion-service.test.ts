import { describe, expect, test } from 'bun:test';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PROMOTION_APP_PRIVATE_KEY_ENV,
  PromotionServiceConfigError,
  PROMOTION_REQUIRED_CHECK_NAME,
  PROMOTION_VERIFICATION_CHECK_NAME,
  createPromotionCurrentStateResolver,
  createPromotionPrerequisiteResolver,
  createPromotionRuntime,
  createPromotionService,
  createSingleProcessPublicationWriter,
  loadPromotionServiceConfig,
  runPromotionServiceCli,
  type PromotionServerHandle,
  type PromotionServiceApp,
  type PromotionServiceConfig,
  type PromotionServiceDetection,
  type PromotionServiceRuntime,
} from './promotion-service';
import { WebhookVerificationError } from './promotion-github';
import { PromotionDetectionError } from './promotion-detection';
import type {
  PromotionGateResult,
  PromotionWebhookRequest,
  PromotionWebhookResult,
} from './promotion-app';
import type { PromotionDetectionOutcome } from './promotion-detection';
import type {
  PromotionReportRecord,
  PromotionStore,
} from '../../tools/insights-review/src/promotion-store';
import type { GitHubFetch, GitHubPromotionClient } from './promotion-github';
import type { GitHubCheckRun } from './promotion-github';
import type { SynchronousPromotionValidatorAdapter } from './promotion-inputs';
import type { DerivedPromotionCandidateInputs } from './promotion-inputs';
import {
  buildPromotionReport,
  type PromotionInput,
  type PromotionValidationResult,
} from '../../tools/insights-review/src/promotion-report';
import { sha256Hex } from '../../tools/insights-review/src/paths';

const REPOSITORY = 'owner/repo';
const WEBHOOK_SECRET = 'promotion-webhook-secret';
const DELIVERY_ID = '11111111-1111-4111-8111-111111111111';
const SIGNATURE = `sha256=${'a'.repeat(64)}`;
const ENROLLMENT = {
  signers: [
    {
      signerId: 'signer-1',
      publicKeyPem:
        '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----',
      targets: [
        {
          repository: REPOSITORY,
          candidateBranch: 'dev',
          baseBranch: 'main',
          channel: 'stable',
        },
      ],
    },
  ],
  revokedSignerIds: [],
};

interface Fixture {
  readonly directory: string;
  readonly configPath: string;
  readonly config: Record<string, unknown>;
  readonly keyPath: string;
  readonly secretPath: string;
  readonly signerPath: string;
  readonly enrollmentPath: string;
  cleanup(): void;
}

function derivationFixture(directory: string): Record<string, unknown> {
  return {
    repositoryRoot: directory,
    metadataPath: 'patches-list.json',
    bundlePath: 'patches-bundle.json',
    targetBindingPath: 'tools/insights-review/target-binding.json',
    bundleVersion: '1.2.3',
    promptPath: 'prompts/analyst.md',
    schemaPath: 'insights/schema/contract.schema.json',
    modelConfigPath: 'tools/insights-review/config/model.json',
    policyPath: 'insights/policy/enforcement.json',
    sourceRequiredPaths: ['patches/src/main/kotlin/App.kt'],
    sourceSharedDirectories: ['patches/src/main/kotlin/shared'],
    validatorSourcePaths: [join(import.meta.dir, 'promotion-inputs.ts')],
  };
}

function writeFixture(overrides: Record<string, unknown> = {}): Fixture {
  const directory = mkdtempSync(join(tmpdir(), 'promotion-service-'));
  const keyPath = join(directory, 'app-private-key.pem');
  const secretPath = join(directory, 'webhook-secret');
  const enrollmentPath = join(directory, 'enrollment.json');
  const signerPath = join(directory, 'producer-signer.pem');
  const configPath = join(directory, 'service.json');
  writeFileSync(
    keyPath,
    '-----BEGIN PRIVATE KEY-----\nplaceholder\n-----END PRIVATE KEY-----\n',
  );
  chmodSync(keyPath, 0o600);
  writeFileSync(secretPath, `${WEBHOOK_SECRET}\n`);
  chmodSync(secretPath, 0o600);
  writeFileSync(enrollmentPath, JSON.stringify(ENROLLMENT));
  chmodSync(enrollmentPath, 0o600);
  writeFileSync(
    signerPath,
    '-----BEGIN PRIVATE KEY-----\nproducer\n-----END PRIVATE KEY-----\n',
  );
  chmodSync(signerPath, 0o600);
  const config: Record<string, unknown> = {
    repository: REPOSITORY,
    appId: 12345,
    installationId: 67890,
    privateKeyPath: keyPath,
    webhookSecretPath: secretPath,
    trustedBotUserId: 9001,
    sqlitePath: join(directory, 'promotion.sqlite'),
    holderId: 'detector-1',
    leaseHolderId: 'gate-1',
    reportTtlMs: 24 * 60 * 60 * 1000,
    port: 8080,
    enrollmentPath,
    producerSignerPath: signerPath,
    derivation: derivationFixture(directory),
    reviewProviderIdentityDigest: 'e'.repeat(64),
    deploymentMode: 'single-instance',
    ...overrides,
  };
  writeFileSync(configPath, JSON.stringify(config));
  return {
    directory,
    configPath,
    config,
    keyPath,
    secretPath,
    signerPath,
    enrollmentPath,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function expectConfigError(
  action: () => unknown,
  code: PromotionServiceConfigError['code'],
): PromotionServiceConfigError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(PromotionServiceConfigError);
    expect((error as PromotionServiceConfigError).code).toBe(code);
    return error as PromotionServiceConfigError;
  }
  throw new Error('expected a configuration error');
}

// ============================================================================
// Configuration
// ============================================================================

describe('loadPromotionServiceConfig', () => {
  test('loads a valid config and trims secret line endings', () => {
    const fixture = writeFixture();
    try {
      const config = loadPromotionServiceConfig(fixture.configPath, {
        env: {},
      });
      expect(config.repository).toBe(REPOSITORY);
      expect(config.webhookSecret).toBe(WEBHOOK_SECRET);
      expect(config.privateKeyPem).toContain('BEGIN PRIVATE KEY');
      expect(config.candidateBranch).toBe('dev');
      expect(config.baseBranch).toBe('main');
      expect(config.channel).toBe('stable');
      expect(config.producerSignerPath).toContain('producer-signer.pem');
      expect(config.enrollment.signers).toHaveLength(1);
      expect(config.port).toBe(8080);
      expect(config.intendedUse).toBe('real-approval');
      expect(config.reviewProvider).toEqual({
        kind: 'omp',
        production: true,
        identityDigest: 'e'.repeat(64),
      });
      expect(config.deploymentMode).toBe('single-instance');
      expect(config.derivation.sourceRequiredPaths).toHaveLength(1);
    } finally {
      fixture.cleanup();
    }
  });

  test('accepts the private key from the documented environment variable', () => {
    const fixture = writeFixture({
      privateKeyPath: undefined,
      webhookSecretPath: undefined,
    });
    try {
      const config = loadPromotionServiceConfig(fixture.configPath, {
        env: {
          [PROMOTION_APP_PRIVATE_KEY_ENV]:
            '-----BEGIN PRIVATE KEY-----\nfrom-env\n-----END PRIVATE KEY-----',
          PROMOTION_WEBHOOK_SECRET: 'env-webhook-secret',
        },
      });
      expect(config.privateKeyPem).toContain('from-env');
      expect(config.webhookSecret).toBe('env-webhook-secret');
    } finally {
      fixture.cleanup();
    }
  });

  test('accepts a named webhook secret environment variable', () => {
    const fixture = writeFixture({
      webhookSecretPath: undefined,
      webhookSecretEnv: 'CUSTOM_WEBHOOK_SECRET',
    });
    try {
      const config = loadPromotionServiceConfig(fixture.configPath, {
        env: { CUSTOM_WEBHOOK_SECRET: 'custom-secret' },
      });
      expect(config.webhookSecret).toBe('custom-secret');
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects unknown fields', () => {
    const fixture = writeFixture({ unexpected: true });
    try {
      const error = expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-invalid',
      );
      expect(error.message).toContain('unexpected');
    } finally {
      fixture.cleanup();
    }
  });

  test.each([0, -1, 65536, 1.5])('rejects an invalid port %p', (port) => {
    const fixture = writeFixture({ port });
    try {
      expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-invalid',
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects a non-single-instance deployment mode', () => {
    const fixture = writeFixture({ deploymentMode: 'multi-instance' });
    try {
      expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-invalid',
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects a missing or malformed provider identity digest', () => {
    const fixture = writeFixture({ reviewProviderIdentityDigest: undefined });
    try {
      expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-invalid',
      );
    } finally {
      fixture.cleanup();
    }
    const malformed = writeFixture({
      reviewProviderIdentityDigest: 'not-a-digest',
    });
    try {
      expectConfigError(
        () => loadPromotionServiceConfig(malformed.configPath, { env: {} }),
        'config-invalid',
      );
    } finally {
      malformed.cleanup();
    }
  });

  test('rejects a non-production approval use', () => {
    const fixture = writeFixture({ intendedUse: 'controlled-test' });
    try {
      expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-invalid',
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects unknown or incomplete derivation fields', () => {
    const fixture = writeFixture();
    try {
      const derivation = derivationFixture(fixture.directory);
      derivation.unexpected = true;
      const path = join(fixture.directory, 'unknown-derivation.json');
      writeFileSync(path, JSON.stringify({ ...fixture.config, derivation }));
      expectConfigError(
        () => loadPromotionServiceConfig(path, { env: {} }),
        'config-invalid',
      );
    } finally {
      fixture.cleanup();
    }

    const incomplete = writeFixture();
    try {
      const derivation = derivationFixture(incomplete.directory);
      delete derivation.sourceRequiredPaths;
      const path = join(incomplete.directory, 'incomplete-derivation.json');
      writeFileSync(path, JSON.stringify({ ...incomplete.config, derivation }));
      expectConfigError(
        () => loadPromotionServiceConfig(path, { env: {} }),
        'config-invalid',
      );
    } finally {
      incomplete.cleanup();
    }
  });

  test('rejects a group/world-accessible private key file', () => {
    const fixture = writeFixture();
    try {
      chmodSync(fixture.keyPath, 0o644);
      const error = expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-insecure-mode',
      );
      expect(error.message).toContain('privateKeyPath');
      expect(error.message).not.toContain('BEGIN PRIVATE KEY');
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects a group/world-accessible enrollment file', () => {
    const fixture = writeFixture();
    try {
      chmodSync(fixture.enrollmentPath, 0o640);
      expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-insecure-mode',
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects a missing webhook secret', () => {
    const fixture = writeFixture({ webhookSecretPath: undefined });
    try {
      const error = expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-missing-secret',
      );
      expect(error.message).toContain('PROMOTION_WEBHOOK_SECRET');
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects an empty environment webhook secret without echoing it', () => {
    const fixture = writeFixture({ webhookSecretPath: undefined });
    try {
      const error = expectConfigError(
        () =>
          loadPromotionServiceConfig(fixture.configPath, {
            env: { PROMOTION_WEBHOOK_SECRET: '\n' },
          }),
        'config-missing-secret',
      );
      expect(error.message).not.toContain('\n');
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects setting both key path and key environment variable', () => {
    const fixture = writeFixture();
    try {
      expectConfigError(
        () =>
          loadPromotionServiceConfig(fixture.configPath, {
            env: { [PROMOTION_APP_PRIVATE_KEY_ENV]: 'anything' },
          }),
        'config-invalid',
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects a missing private key entirely', () => {
    const fixture = writeFixture({
      privateKeyPath: undefined,
      webhookSecretPath: undefined,
    });
    try {
      expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-missing-secret',
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects fixed-identity changes', () => {
    const fixture = writeFixture({ candidateBranch: 'release' });
    try {
      expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-invalid',
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects a missing producer signer path', () => {
    const fixture = writeFixture({
      producerSignerPath: join(tmpdir(), 'does-not-exist-signer.pem'),
    });
    try {
      expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-unreadable',
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects a missing sqlite parent directory', () => {
    const fixture = writeFixture({
      sqlitePath: join(tmpdir(), 'missing-promotion-dir', 'store.sqlite'),
    });
    try {
      expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-unreadable',
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects malformed enrollment JSON without echoing contents', () => {
    const fixture = writeFixture();
    const sentinel = 'super-secret-enrollment-material';
    try {
      writeFileSync(fixture.enrollmentPath, `{"broken": "${sentinel}"`);
      chmodSync(fixture.enrollmentPath, 0o600);
      const error = expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-invalid',
      );
      expect(error.message).not.toContain(sentinel);
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects enrollment with a duplicate signer ID', () => {
    const fixture = writeFixture();
    try {
      writeFileSync(
        fixture.enrollmentPath,
        JSON.stringify({
          ...ENROLLMENT,
          signers: [ENROLLMENT.signers[0], ENROLLMENT.signers[0]],
        }),
      );
      chmodSync(fixture.enrollmentPath, 0o600);
      expectConfigError(
        () => loadPromotionServiceConfig(fixture.configPath, { env: {} }),
        'config-invalid',
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects an unreadable configuration file', () => {
    const error = expectConfigError(
      () =>
        loadPromotionServiceConfig(join(tmpdir(), 'missing-service.json'), {
          env: {},
        }),
      'config-unreadable',
    );
    expect(error.message).not.toContain(tmpdir());
  });
});

// ============================================================================
// HTTP surface
// ============================================================================

interface FakeCalls {
  webhook: PromotionWebhookRequest[];
  push: PromotionWebhookRequest[];
  reconciles: number;
}

function gateResult(
  overrides: Partial<PromotionGateResult> = {},
): PromotionGateResult {
  return {
    ok: false,
    reason: 'TEST',
    reasons: ['TEST'],
    nowMs: 0,
    candidateRevision: null,
    baseRevision: null,
    report: null,
    verificationStatus: null,
    decision: null,
    actor: null,
    prerequisites: [],
    dashboard: null,
    check: null,
    gateStatus: 'failure',
    publicationSerialization: 'unresolved',
    ...overrides,
  } as PromotionGateResult;
}

function webhookResult(
  overrides: Partial<PromotionWebhookResult> = {},
): PromotionWebhookResult {
  return {
    status: 'processed',
    deliveryId: DELIVERY_ID,
    event: 'push',
    reason: null,
    approval: null,
    gate: null,
    ...overrides,
  };
}

function detectionOutcome(
  overrides: Partial<PromotionDetectionOutcome> = {},
): PromotionDetectionOutcome {
  return {
    status: 'dispatched',
    completed: false,
    repository: REPOSITORY,
    ref: 'refs/heads/dev',
    baseRef: 'refs/heads/main',
    deliveryId: DELIVERY_ID,
    detectionKey: 'key',
    resolvedRevision: 'a'.repeat(40),
    baseRevision: 'b'.repeat(40),
    channel: 'stable',
    detectorVersion: '1',
    delivery: {} as PromotionDetectionOutcome['delivery'],
    lease: null,
    leaseReleaseError: null,
    reason: 'DISPATCHED',
    superseded: [],
    ...overrides,
  };
}

function fakes(
  overrides: {
    app?: Partial<PromotionServiceApp>;
    detection?: Partial<PromotionServiceDetection>;
  } = {},
): {
  app: PromotionServiceApp;
  detection: PromotionServiceDetection;
  calls: FakeCalls;
} {
  const calls: FakeCalls = { webhook: [], push: [], reconciles: 0 };
  const app: PromotionServiceApp = {
    async handleWebhook(request) {
      calls.webhook.push(request);
      return webhookResult();
    },
    async reconcile() {
      calls.reconciles += 1;
      return gateResult();
    },
    async revalidate() {
      return gateResult();
    },
    ...overrides.app,
  };
  const detection: PromotionServiceDetection = {
    async handlePush(request) {
      calls.push.push(request);
      return detectionOutcome();
    },
    ...overrides.detection,
  };
  return { app, detection, calls };
}

function makeService(
  options: {
    maxBodyBytes?: number;
    overrides?: Parameters<typeof fakes>[0];
  } = {},
) {
  const { app, detection, calls } = fakes(options.overrides);
  const service = createPromotionService(
    {
      port: 8080,
      ...(options.maxBodyBytes ? { maxBodyBytes: options.maxBodyBytes } : {}),
    },
    { app, detection },
  );
  return { service, calls };
}

function webhookRequest(
  body: string | Uint8Array = '{"ref":"refs/heads/dev"}',
  headers: Record<string, string> = {},
  event = 'push',
): Request {
  return new Request('http://127.0.0.1/webhook', {
    method: 'POST',
    headers: {
      'x-hub-signature-256': SIGNATURE,
      'x-github-delivery': DELIVERY_ID,
      'x-github-event': event,
      'content-type': 'application/json',
      ...headers,
    },
    body,
  });
}

describe('PromotionService HTTP surface', () => {
  test('GET /healthz is minimal and cache-free', async () => {
    const { service } = makeService();
    const response = await service.fetch(
      new Request('http://127.0.0.1/healthz'),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('unknown routes return 404', async () => {
    const { service } = makeService();
    const response = await service.fetch(
      new Request('http://127.0.0.1/metrics'),
    );
    expect(response.status).toBe(404);
  });

  test('wrong methods are rejected with an Allow header', async () => {
    const { service } = makeService();
    const getWebhook = await service.fetch(
      new Request('http://127.0.0.1/webhook'),
    );
    expect(getWebhook.status).toBe(405);
    expect(getWebhook.headers.get('allow')).toBe('POST');
    const postHealth = await service.fetch(
      new Request('http://127.0.0.1/healthz', { method: 'POST' }),
    );
    expect(postHealth.status).toBe(405);
    expect(postHealth.headers.get('allow')).toBe('GET');
  });

  test('missing signature is 401 and missing delivery is 400', async () => {
    const { service, calls } = makeService();
    const unsigned = await service.fetch(
      new Request('http://127.0.0.1/webhook', {
        method: 'POST',
        headers: {
          'x-github-event': 'push',
          'x-github-delivery': DELIVERY_ID,
        },
        body: '{}',
      }),
    );
    expect(unsigned.status).toBe(401);
    expect(calls.push).toHaveLength(0);

    const noDelivery = await service.fetch(
      new Request('http://127.0.0.1/webhook', {
        method: 'POST',
        headers: { 'x-hub-signature-256': SIGNATURE, 'x-github-event': 'push' },
        body: '{}',
      }),
    );
    expect(noDelivery.status).toBe(400);
  });

  test('push events delegate the exact raw body and GitHub headers', async () => {
    const { service, calls } = makeService();
    const body = '{"ref":"refs/heads/dev","after":"' + 'c'.repeat(40) + '"}';
    const response = await service.fetch(webhookRequest(body));
    expect(response.status).toBe(202);
    expect(calls.push).toHaveLength(1);
    expect(calls.webhook).toHaveLength(0);
    const forwarded = calls.push[0]!;
    expect(Buffer.from(forwarded.rawBody as Uint8Array).toString('utf8')).toBe(
      body,
    );
    expect((forwarded.headers as Headers).get('x-hub-signature-256')).toBe(
      SIGNATURE,
    );
    expect((forwarded.headers as Headers).get('x-github-event')).toBe('push');
  });

  test('non-push events delegate to the gate app', async () => {
    const { service, calls } = makeService();
    const response = await service.fetch(
      webhookRequest('{}', {}, 'issue_comment'),
    );
    expect(response.status).toBe(202);
    expect(calls.webhook).toHaveLength(1);
    expect(calls.push).toHaveLength(0);
  });

  test('invalid signatures map to 401 from either verifier', async () => {
    const detection = makeService({
      overrides: {
        detection: {
          async handlePush() {
            throw new WebhookVerificationError(
              'invalid-signature',
              'signature does not match',
            );
          },
        },
      },
    });
    expect((await detection.service.fetch(webhookRequest())).status).toBe(401);

    const app = makeService({
      overrides: {
        app: {
          async handleWebhook() {
            return webhookResult({
              status: 'rejected',
              reason: 'WEBHOOK_INVALID_SIGNATURE',
            });
          },
        },
      },
    });
    expect(
      (await app.service.fetch(webhookRequest('{}', {}, 'issue_comment')))
        .status,
    ).toBe(401);
  });

  test('verifier and payload failures map to 400', async () => {
    const malformed = makeService({
      overrides: {
        detection: {
          async handlePush() {
            throw new WebhookVerificationError(
              'malformed-payload',
              'payload is not JSON',
            );
          },
        },
      },
    });
    expect(
      (await malformed.service.fetch(webhookRequest('not-json'))).status,
    ).toBe(400);

    const rejectedApp = makeService({
      overrides: {
        app: {
          async handleWebhook() {
            return webhookResult({
              status: 'rejected',
              reason: 'WEBHOOK_MALFORMED_PAYLOAD',
            });
          },
        },
      },
    });
    expect(
      (
        await rejectedApp.service.fetch(
          webhookRequest('{}', {}, 'issue_comment'),
        )
      ).status,
    ).toBe(400);
  });

  test('verified pushes to other refs fall back to the gate app', async () => {
    const untrustedRef = makeService({
      overrides: {
        detection: {
          async handlePush() {
            throw new PromotionDetectionError('untrusted-ref', 'untrusted ref');
          },
        },
      },
    });
    const response = await untrustedRef.service.fetch(webhookRequest());
    expect(response.status).toBe(202);
    expect(untrustedRef.calls.webhook).toHaveLength(1);
  });

  test('accepted and deferred outcomes return 202', async () => {
    const processed = makeService();
    const response = await processed.service.fetch(webhookRequest());
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      status: 'dispatched',
      completed: false,
    });

    const ignored = makeService({
      overrides: {
        app: {
          async handleWebhook() {
            return webhookResult({ status: 'ignored', reason: 'UNTRUSTED' });
          },
        },
      },
    });
    const ignoredResponse = await ignored.service.fetch(
      webhookRequest('{}', {}, 'pull_request'),
    );
    expect(ignoredResponse.status).toBe(202);
    expect(await ignoredResponse.json()).toMatchObject({
      status: 'ignored',
    });
  });

  test('internal failures return 500 without leaking the message', async () => {
    const { service } = makeService({
      overrides: {
        detection: {
          async handlePush() {
            throw new Error('database path /secret/location failed');
          },
        },
      },
    });
    const response = await service.fetch(webhookRequest());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('/secret/location');
  });

  test('empty bodies return 400', async () => {
    const { service } = makeService();
    const response = await service.fetch(webhookRequest(new Uint8Array()));
    expect(response.status).toBe(400);
  });

  test('declared and actual bodies over the cap return 413', async () => {
    const { service } = makeService({ maxBodyBytes: 8 });
    const declared = {
      url: 'http://127.0.0.1/webhook',
      method: 'POST',
      headers: new Headers({
        'x-hub-signature-256': SIGNATURE,
        'x-github-delivery': DELIVERY_ID,
        'x-github-event': 'push',
        'content-length': '999999',
      }),
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Request;
    expect((await service.fetch(declared)).status).toBe(413);

    expect((await service.fetch(webhookRequest('0123456789'))).status).toBe(
      413,
    );
  });

  test('close is idempotent', () => {
    let closed = 0;
    const { app, detection } = fakes();
    const service = createPromotionService(
      { port: 8080 },
      { app, detection, close: () => (closed += 1) },
    );
    service.close();
    service.close();
    expect(closed).toBe(1);
  });
});

// ============================================================================
// Runtime composition
// ============================================================================

function runtimeConfig(
  overrides: Partial<PromotionServiceConfig> = {},
): PromotionServiceConfig {
  return {
    repository: REPOSITORY,
    appId: 12345,
    installationId: 67890,
    privateKeyPem: 'not-a-key',
    webhookSecret: WEBHOOK_SECRET,
    trustedBotUserId: 9001,
    sqlitePath: ':memory:',
    holderId: 'detector-1',
    leaseHolderId: 'gate-1',
    reportTtlMs: 60_000,
    port: 8080,
    candidateBranch: 'dev',
    baseBranch: 'main',
    channel: 'stable',
    producerSignerPath: null,
    enrollmentPath: '/tmp/enrollment.json',
    enrollment: ENROLLMENT,
    derivation: {
      repositoryRoot: process.cwd(),
      metadataPath: 'patches-list.json',
      bundlePath: 'patches-bundle.json',
      targetBindingPath: 'tools/insights-review/target-binding.json',
      bundleVersion: '1.2.3',
      promptPath: 'prompts/analyst.md',
      schemaPath: 'insights/schema/contract.schema.json',
      modelConfigPath: 'tools/insights-review/config/model.json',
      policyPath: 'insights/policy/enforcement.json',
      sourceRequiredPaths: ['patches/src/main/kotlin/App.kt'],
      sourceSharedDirectories: ['patches/src/main/kotlin/shared'],
      validatorSourcePaths: [join(import.meta.dir, 'promotion-inputs.ts')],
    },
    intendedUse: 'real-approval',
    reviewProvider: {
      kind: 'omp',
      production: true,
      identityDigest: 'e'.repeat(64),
    },
    deploymentMode: 'single-instance',
    ...overrides,
  };
}

describe('createPromotionRuntime', () => {
  test('fails startup on an invalid App private key', () => {
    expect(() => createPromotionRuntime(runtimeConfig())).toThrow(
      /private key/i,
    );
  });

  test('detection dispatch queues gate reconciliation', async () => {
    const nowMs = Date.parse('2026-12-04T00:00:00.000Z');
    const dev = 'a'.repeat(40);
    const main = 'b'.repeat(40);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const json = (
      value: unknown,
    ): { status: number; headers: Headers; text(): Promise<string> } => ({
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify(value),
    });
    const githubFetch: GitHubFetch = async (url) => {
      if (url.endsWith('/access_tokens'))
        return json({
          token: 'ghs_test_token_value',
          expires_at: new Date(nowMs + 3_600_000).toISOString(),
          repositories: [{ full_name: REPOSITORY }],
          permissions: {
            checks: 'write',
            contents: 'read',
            issues: 'write',
            metadata: 'read',
            pull_requests: 'write',
          },
        });
      if (url.includes('/git/ref/heads/dev'))
        return json({
          ref: 'refs/heads/dev',
          node_id: null,
          object: { type: 'commit', sha: dev },
        });
      if (url.includes('/git/ref/heads/main'))
        return json({
          ref: 'refs/heads/main',
          node_id: null,
          object: { type: 'commit', sha: main },
        });
      if (url.includes(`/commits/${dev}`))
        return json({
          sha: dev,
          commit: { message: 'candidate', tree: { sha: 'c'.repeat(40) } },
          parents: [],
        });
      throw new Error(`unexpected GitHub request ${url}`);
    };

    let reconciles = 0;
    const { app } = fakes({
      app: {
        async reconcile() {
          reconciles += 1;
          return gateResult();
        },
      },
    });
    const runtime = createPromotionRuntime(
      runtimeConfig({ privateKeyPem: pem }),
      { githubFetch, now: () => nowMs, app },
    );
    try {
      const body = JSON.stringify({
        ref: 'refs/heads/dev',
        before: dev,
        after: dev,
        created: false,
        deleted: false,
        forced: false,
        repository: { full_name: REPOSITORY },
        sender: { id: 1, login: 'developer', type: 'User' },
      });
      const signature = createHmac('sha256', WEBHOOK_SECRET)
        .update(body)
        .digest('hex');
      const outcome = await runtime.detection.handlePush({
        headers: {
          'x-github-delivery': DELIVERY_ID,
          'x-github-event': 'push',
          'x-hub-signature-256': `sha256=${signature}`,
        },
        rawBody: body,
      });
      expect(outcome.status).toBe('dispatched');
      await Bun.sleep(10);
      expect(reconciles).toBe(1);
    } finally {
      runtime.close();
    }
  });

  test('constructs the real client, store, app and detection scheduler', () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const runtime = createPromotionRuntime(
      runtimeConfig({ privateKeyPem: pem }),
      { now: () => 0 },
    );
    try {
      expect(runtime.github.repository).toBe(REPOSITORY);
      expect(runtime.app).toBeDefined();
      expect(runtime.detection).toBeDefined();
    } finally {
      runtime.close();
    }
  });
});

// ============================================================================
// Prerequisites, publication serialization and current state
// ============================================================================

const CHECK_SHA = 'a'.repeat(40);

function checkRun(overrides: Partial<GitHubCheckRun> = {}): GitHubCheckRun {
  return {
    id: 1,
    name: PROMOTION_REQUIRED_CHECK_NAME,
    headSha: CHECK_SHA,
    status: 'completed',
    conclusion: 'success',
    htmlUrl: 'https://example.test/check',
    appId: 1,
    output: null,
    ...overrides,
  };
}

function prerequisiteInput() {
  return {
    repository: REPOSITORY,
    candidateBranch: 'dev',
    candidateRevision: CHECK_SHA,
    baseBranch: 'main',
    baseRevision: 'b'.repeat(40),
    reportId: null,
  } as const;
}

describe('createPromotionPrerequisiteResolver', () => {
  test('requires a completed successful Test & Build Gate', async () => {
    const resolver = createPromotionPrerequisiteResolver({
      async listCheckRuns() {
        return [checkRun()];
      },
    });
    const values = await resolver(prerequisiteInput());
    expect(values).toEqual([
      { name: PROMOTION_REQUIRED_CHECK_NAME, status: 'success' },
    ]);
  });

  test('includes Insights Verification only when present and successful', async () => {
    const resolver = createPromotionPrerequisiteResolver({
      async listCheckRuns() {
        return [
          checkRun(),
          checkRun({
            id: 2,
            name: PROMOTION_VERIFICATION_CHECK_NAME,
            conclusion: 'success',
          }),
        ];
      },
    });
    const values = await resolver(prerequisiteInput());
    expect(values.map((entry) => entry.name)).toEqual([
      PROMOTION_REQUIRED_CHECK_NAME,
      PROMOTION_VERIFICATION_CHECK_NAME,
    ]);
    expect(values.every((entry) => entry.status === 'success')).toBe(true);
  });

  test('fails closed on missing, pending, failed, wrong-SHA or API error', async () => {
    const cases = [
      {
        runs: [] as GitHubCheckRun[],
        expected: 'failure',
      },
      {
        runs: [checkRun({ status: 'in_progress', conclusion: null })],
        expected: 'pending',
      },
      {
        runs: [checkRun({ conclusion: 'failure' })],
        expected: 'failure',
      },
      {
        runs: [checkRun({ headSha: 'c'.repeat(40) })],
        expected: 'failure',
      },
    ] as const;
    for (const entry of cases) {
      const resolver = createPromotionPrerequisiteResolver({
        async listCheckRuns() {
          return entry.runs;
        },
      });
      const values = await resolver(prerequisiteInput());
      expect(values[0]?.status).toBe(entry.expected);
    }
    const failing = createPromotionPrerequisiteResolver({
      async listCheckRuns() {
        throw new Error('API unavailable');
      },
    });
    expect((await failing(prerequisiteInput()))[0]?.status).toBe('failure');
  });

  test('uses the newest check run for a repeated name', async () => {
    const resolver = createPromotionPrerequisiteResolver({
      async listCheckRuns() {
        return [
          checkRun({ id: 1, conclusion: 'failure' }),
          checkRun({ id: 9, conclusion: 'success' }),
        ];
      },
    });
    expect((await resolver(prerequisiteInput()))[0]?.status).toBe('success');
  });
});

describe('createSingleProcessPublicationWriter', () => {
  test('serializes overlapping publications in call order', async () => {
    const writer = createSingleProcessPublicationWriter();
    const events: string[] = [];
    const held = Promise.withResolvers<void>();
    const first = writer.serialize(async () => {
      events.push('first-start');
      await held.promise;
      events.push('first-end');
    });
    const second = writer.serialize(async () => {
      events.push('second-start');
      events.push('second-end');
    });
    await Bun.sleep(1);
    expect(events).toEqual(['first-start']);
    held.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual([
      'first-start',
      'first-end',
      'second-start',
      'second-end',
    ]);
  });

  test('continues the queue after a failed publication', async () => {
    const writer = createSingleProcessPublicationWriter();
    await expect(
      writer.serialize(async () => {
        throw new Error('publication failed');
      }),
    ).rejects.toThrow('publication failed');
    await expect(writer.serialize(async () => 'next')).resolves.toBe('next');
  });
});

describe('createPromotionCurrentStateResolver', () => {
  const digest = (label: string): string => sha256Hex(`fixture:${label}`);
  const DEV = 'a'.repeat(40);
  const MAIN = 'b'.repeat(40);
  const target = {
    repository: REPOSITORY,
    candidateBranch: 'dev',
    baseBranch: 'main',
    channel: 'stable',
  } as const;
  const inputs: PromotionInput[] = [
    { path: 'prompt.md', kind: 'prompt', sha256: digest('prompt') },
    { path: 'schema.json', kind: 'schema', sha256: digest('schema') },
    {
      path: 'model.json',
      kind: 'model-config',
      sha256: digest('model'),
    },
    { path: 'policy.json', kind: 'policy', sha256: digest('policy') },
    { path: 'App.kt', kind: 'source', sha256: digest('source') },
  ];
  const validation: PromotionValidationResult = {
    status: 'passed',
    validatorVersion: 'validator-1',
    validatorDigest: digest('validator'),
    resultDigest: digest('result'),
  };
  const validator: SynchronousPromotionValidatorAdapter = {
    version: 'validator-1',
    digest: digest('validator'),
    validate: () => validation,
  };
  const derived = {
    target,
    candidateRevision: DEV,
    baseRevision: MAIN,
    inputs,
    metadata: {
      path: 'patches-list.json',
      sha256: digest('metadata'),
      version: '1.2.3',
    },
    bundle: {
      path: 'patches-bundle.json',
      version: '1.2.3',
      sha256: digest('bundle'),
    },
    targetBinding: { path: 'binding.json', sha256: digest('binding') },
    sourceClosure: {
      paths: [],
      fingerprint: digest('closure'),
      provenance: 'trusted-read-only-resolver',
      completeness: 'unverified',
    },
  } as unknown as DerivedPromotionCandidateInputs;
  const config = runtimeConfig();

  function reportFor(overrides: Record<string, unknown> = {}) {
    return buildPromotionReport({
      target,
      candidateRevision: DEV,
      baseRevision: MAIN,
      intendedUse: 'real-approval',
      reviewProvider: config.reviewProvider,
      relevantInputs: inputs,
      metadata: {
        path: derived.metadata.path,
        sha256: derived.metadata.sha256,
      },
      bundle: {
        version: derived.bundle.version,
        sha256: derived.bundle.sha256,
      },
      targetFingerprint: derived.targetBinding.sha256,
      sourceClosure: {
        revision: DEV,
        fingerprint: derived.sourceClosure.fingerprint,
        completeness: 'unverified',
      },
      validation,
      evidenceDigest: digest('evidence'),
      engine: { version: 'engine-1', digest: digest('engine') },
      promptPolicyDigest: digest('prompt'),
      schemaPolicyDigest: digest('schema'),
      modelConfigDigest: digest('model'),
      enforcementPolicyDigest: digest('policy'),
      research: {
        status: 'completed',
        agent: 'fixture',
        result: 'Fixture research.',
        verdictRefs: [],
      },
      createdAtIso: '2026-12-03T00:00:00Z',
      expiresAtIso: '2026-12-04T00:00:00Z',
      ...overrides,
    });
  }

  function recordFor(
    report: ReturnType<typeof reportFor>,
  ): PromotionReportRecord {
    return {
      reportId: report.reportId,
      reportDigest: digest('report'),
      envelopeDigest: digest('envelope'),
      reviewedRelevantInputFingerprint: report.reviewedRelevantInputFingerprint,
      target: report.target,
      candidateRevision: report.candidateRevision,
      baseRevision: report.baseRevision,
      status: 'current',
      statusReason: 'CURRENT',
      createdAtIso: report.createdAtIso,
      expiresAtIso: report.expiresAtIso,
      createdAtMs: 1,
      expiresAtMs: 2,
      envelope: {} as PromotionReportRecord['envelope'],
      report,
    };
  }

  function resolverFor(record: PromotionReportRecord) {
    return createPromotionCurrentStateResolver(config, {
      validator,
      getReport: (reportId) => (reportId === record.reportId ? record : null),
      listReports: () => [record],
      deriveInputs: () => derived,
    });
  }

  test('derives the pinned current state from trusted inputs', async () => {
    const record = recordFor(reportFor());
    const resolver = resolverFor(record);
    const current = await resolver({
      repository: REPOSITORY,
      candidateBranch: 'dev',
      candidateRevision: DEV,
      baseBranch: 'main',
      baseRevision: MAIN,
      reportId: record.reportId,
    });
    expect(current.target).toEqual(target);
    expect(current.intendedUse).toBe('real-approval');
    expect(current.reviewProvider).toEqual(config.reviewProvider);
    expect(current.relevantInputFingerprint).toBe(
      record.report.relevantInputFingerprint,
    );
    expect(current.reviewedRelevantInputFingerprint).toBe(
      record.report.reviewedRelevantInputFingerprint,
    );
  });

  test('rejects a report whose provider or derived inputs differ', async () => {
    const providerMismatch = recordFor(
      reportFor({
        reviewProvider: {
          kind: 'omp',
          production: true,
          identityDigest: digest('other-provider'),
        },
      }),
    );
    await expect(
      resolverFor(providerMismatch)({
        repository: REPOSITORY,
        candidateBranch: 'dev',
        candidateRevision: DEV,
        baseBranch: 'main',
        baseRevision: MAIN,
        reportId: providerMismatch.reportId,
      }),
    ).rejects.toThrow('PROMOTION_REVIEW_PROVIDER_MISMATCH');

    const inputMismatch = recordFor(
      reportFor({
        metadata: {
          path: derived.metadata.path,
          sha256: digest('different-metadata'),
        },
      }),
    );
    await expect(
      resolverFor(inputMismatch)({
        repository: REPOSITORY,
        candidateBranch: 'dev',
        candidateRevision: DEV,
        baseBranch: 'main',
        baseRevision: MAIN,
        reportId: inputMismatch.reportId,
      }),
    ).rejects.toThrow();
  });

  test('rejects a missing report instead of inventing state', async () => {
    const resolver = createPromotionCurrentStateResolver(config, {
      validator,
      getReport: () => null,
      listReports: () => [],
      deriveInputs: () => derived,
    });
    await expect(
      resolver({
        repository: REPOSITORY,
        candidateBranch: 'dev',
        candidateRevision: DEV,
        baseBranch: 'main',
        baseRevision: MAIN,
        reportId: null,
      }),
    ).rejects.toThrow('PROMOTION_REPORT_MISSING');
  });
});

// ============================================================================
// CLI
// ============================================================================

function fakeRuntime(
  result: PromotionGateResult = gateResult({ ok: true, gateStatus: 'success' }),
): {
  runtime: PromotionServiceRuntime;
  closes: () => number;
} {
  let closes = 0;
  const { app, detection } = fakes({
    app: {
      async revalidate() {
        return result;
      },
    },
  });
  const service = createPromotionService(
    { port: 8080 },
    { app, detection, close: () => (closes += 1) },
  );
  const runtime: PromotionServiceRuntime = {
    config: runtimeConfig(),
    store: {} as PromotionStore,
    github: {} as GitHubPromotionClient,
    app,
    detection,
    service,
    close: () => service.close(),
  };
  return { runtime, closes: () => closes };
}

describe('runPromotionServiceCli', () => {
  test('prints usage for help and returns 0', async () => {
    let out = '';
    const code = await runPromotionServiceCli(['--help'], {
      stdout: (message) => (out += message),
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(out).toContain('Usage:');
  });

  test('rejects missing and unknown commands', async () => {
    for (const argv of [
      [],
      ['run', '--config', 'x'],
      ['serve'],
      ['serve', '--bad'],
    ]) {
      const code = await runPromotionServiceCli(argv, {
        stdout: () => {},
        stderr: () => {},
      });
      expect(code).toBe(2);
    }
  });

  test('maps startup failures to exit code 2', async () => {
    let error = '';
    const code = await runPromotionServiceCli(
      ['revalidate', '--config', 'config.json'],
      {
        stdout: () => {},
        stderr: (message) => (error += message),
        loadConfig() {
          throw new Error('bad mode');
        },
      },
    );
    expect(code).toBe(2);
    expect(error).toContain('bad mode');
  });

  test('revalidate returns 0 when the gate succeeds', async () => {
    const { runtime, closes } = fakeRuntime();
    let out = '';
    const code = await runPromotionServiceCli(
      ['revalidate', '--config', 'config.json'],
      {
        stdout: (message) => (out += message),
        stderr: () => {},
        loadConfig: () => runtime.config,
        createRuntime: () => runtime,
      },
    );
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ ok: true, status: 'success' });
    expect(closes()).toBe(1);
  });

  test('revalidate returns 1 when the gate fails closed', async () => {
    const { runtime } = fakeRuntime(gateResult({ reason: 'REPORT_MISSING' }));
    const code = await runPromotionServiceCli(
      ['revalidate', '--config', 'config.json'],
      {
        stdout: () => {},
        stderr: () => {},
        loadConfig: () => runtime.config,
        createRuntime: () => runtime,
      },
    );
    expect(code).toBe(1);
  });

  test('serve starts, waits for shutdown and stops cleanly', async () => {
    const { runtime, closes } = fakeRuntime();
    let stopped = 0;
    const handle: PromotionServerHandle = {
      port: 8080,
      stop: () => {
        stopped += 1;
      },
    };
    let listening = false;
    const code = await runPromotionServiceCli(
      ['serve', '--config', 'config.json'],
      {
        stdout: (message) => {
          if (message.includes('listening')) listening = true;
        },
        stderr: () => {},
        loadConfig: () => runtime.config,
        createRuntime: () => runtime,
        serve: () => handle,
        waitForShutdown: async () => {},
      },
    );
    expect(code).toBe(0);
    expect(listening).toBe(true);
    expect(stopped).toBe(1);
    expect(closes()).toBe(1);
  });

  test('serve returns 2 when the server cannot start and closes the runtime', async () => {
    const { runtime, closes } = fakeRuntime();
    const code = await runPromotionServiceCli(
      ['serve', '--config', 'config.json'],
      {
        stdout: () => {},
        stderr: () => {},
        loadConfig: () => runtime.config,
        createRuntime: () => runtime,
        serve: () => {
          throw new Error('address in use');
        },
      },
    );
    expect(code).toBe(2);
    expect(closes()).toBe(1);
  });
});
