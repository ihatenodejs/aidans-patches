import { describe, expect, test } from 'bun:test';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import {
  PROMOTION_BASE_BRANCH,
  PROMOTION_CANDIDATE_BRANCH,
  PROMOTION_CHECK_NAME,
} from './promotion-github';
import type {
  GitHubCheckRun,
  GitHubCheckRunInput,
  GitHubIssueComment,
  GitHubPullRequest,
  GitHubRepositoryPermission,
} from './promotion-github';
import {
  PromotionApp,
  parsePromotionApprovalCommand,
  promotionApprovalCommand,
  type PromotionCurrentStateResolver,
  type PromotionPrerequisiteResolver,
  type PromotionPublicationWriter,
} from './promotion-app';
import {
  buildPromotionReport,
  signPromotionReport,
  type PromotionCurrentState,
  type PromotionReport,
  type PromotionReportEnvelope,
  type PromotionReportInput,
} from '../../tools/insights-review/src/promotion-report';
import {
  createPromotionStore,
  type PromotionSignerEnrollment,
  type PromotionStore,
} from '../../tools/insights-review/src/promotion-store';
import { sha256Hex } from '../../tools/insights-review/src/paths';

const REPOSITORY = 'owner/repo';
const BOT_USER_ID = 9001;
const DASHBOARD = 7;
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const CREATED = '2026-12-03T00:00:00.000Z';
const EXPIRES = '2026-12-04T00:00:00.000Z';
const WEBHOOK_SECRET = 'promotion-webhook-secret';
const CANDIDATE_A = 'a'.repeat(40);
const BASE_A = 'b'.repeat(40);
const CANDIDATE_B = 'c'.repeat(40);
const BASE_B = 'd'.repeat(40);

const TARGET = {
  repository: REPOSITORY,
  candidateBranch: PROMOTION_CANDIDATE_BRANCH,
  baseBranch: PROMOTION_BASE_BRANCH,
  channel: 'stable',
} as const;

const digest = (label: string): string => sha256Hex(`fixture:${label}`);

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const privateKeyPem = privateKey
  .export({ type: 'pkcs8', format: 'pem' })
  .toString();
const signerId = 'promotion-signer';

function enrollmentFor(): PromotionSignerEnrollment {
  return {
    signers: [
      {
        signerId,
        publicKeyPem: publicKey
          .export({ type: 'spki', format: 'pem' })
          .toString(),
        targets: [{ ...TARGET }],
      },
    ],
    revokedSignerIds: [],
  };
}

function reportInput(
  candidateRevision: string,
  baseRevision: string,
  overrides: Partial<PromotionReportInput> = {},
): PromotionReportInput {
  const relevantInputs = overrides.relevantInputs ?? [
    {
      path: 'patches-list.json',
      kind: 'compiled-metadata' as const,
      sha256: digest('metadata'),
    },
    {
      path: 'insights/methodology.md',
      kind: 'policy' as const,
      sha256: digest('methodology'),
    },
  ];
  return {
    target: { ...TARGET },
    candidateRevision,
    baseRevision,
    intendedUse: 'real-approval',
    reviewProvider: {
      kind: 'omp',
      production: true,
      identityDigest: digest('review-provider'),
    },
    relevantInputs,
    metadata: { path: 'patches-list.json', sha256: digest('metadata') },
    bundle: { version: '1.2.3', sha256: digest('bundle') },
    targetFingerprint: digest('target-fingerprint'),
    sourceClosure: {
      revision: candidateRevision,
      fingerprint: digest('source-closure'),
      completeness: 'unverified',
    },
    validation: {
      status: 'passed',
      validatorVersion: 'validator-1',
      validatorDigest: digest('validator'),
      resultDigest: digest('validation-result'),
    },
    evidenceDigest: digest('evidence'),
    engine: { version: 'engine-1', digest: digest('engine') },
    promptPolicyDigest: digest('prompt-policy'),
    schemaPolicyDigest: digest('schema-policy'),
    modelConfigDigest: digest('model-config'),
    enforcementPolicyDigest: digest('enforcement-policy'),
    research: {
      status: 'completed',
      agent: 'fixture-agent',
      result: 'advisory fixture research',
      verdictRefs: [],
    },
    createdAtIso: CREATED,
    expiresAtIso: EXPIRES,
    ...overrides,
  };
}

function signedReport(input: PromotionReportInput): {
  report: PromotionReport;
  envelope: PromotionReportEnvelope;
} {
  const report = buildPromotionReport(input);
  return {
    report,
    envelope: signPromotionReport({ report, signerId, privateKeyPem }),
  };
}

function stateFrom(report: PromotionReport): PromotionCurrentState {
  return {
    target: report.target,
    candidateRevision: report.candidateRevision,
    baseRevision: report.baseRevision,
    intendedUse: report.intendedUse,
    reviewProvider: report.reviewProvider,
    relevantInputFingerprint: report.relevantInputFingerprint,
    reviewedRelevantInputFingerprint: report.reviewedRelevantInputFingerprint,
    metadataSha256: report.metadata.sha256,
    bundleVersion: report.bundle.version,
    bundleSha256: report.bundle.sha256,
    targetFingerprint: report.targetFingerprint,
    sourceClosureFingerprint: report.sourceClosure.fingerprint,
  };
}

function maintainerPermission(
  id: number,
  login: string,
): GitHubRepositoryPermission {
  return {
    permission: 'write',
    roleName: 'maintain',
    user: { id, login, type: 'User' },
    userPermissions: {
      admin: false,
      maintain: true,
      push: true,
      triage: true,
      pull: true,
    },
    raw: {},
  };
}

function pullRequest(
  head: string,
  base: string,
  body: string,
): GitHubPullRequest {
  return {
    number: DASHBOARD,
    state: 'open',
    title: 'Promotion: dev → main',
    body,
    draft: false,
    merged: false,
    head: {
      ref: PROMOTION_CANDIDATE_BRANCH,
      sha: head,
      repository: REPOSITORY,
    },
    base: {
      ref: PROMOTION_BASE_BRANCH,
      sha: base,
      repository: REPOSITORY,
    },
    user: { id: BOT_USER_ID, login: 'promotion-bot', type: 'Bot' },
    htmlUrl: `https://github.com/${REPOSITORY}/pull/${DASHBOARD}`,
    updatedAt: CREATED,
  };
}

class FakeGitHub {
  heads: Record<string, string> = {
    [PROMOTION_CANDIDATE_BRANCH]: CANDIDATE_A,
    [PROMOTION_BASE_BRANCH]: BASE_A,
  };
  permissions = new Map<string, GitHubRepositoryPermission | Error>();
  reviewComments = new Map<number, GitHubIssueComment>();
  pullRequest: GitHubPullRequest | null = null;
  checks: GitHubCheckRun[] = [];
  checkInputs: GitHubCheckRunInput[] = [];
  comments: GitHubIssueComment[] = [];
  dashboardWrites = 0;
  getPermissionCalls = 0;
  checkFailuresRemaining = 0;
  checkPublishGate: (() => Promise<void>) | null = null;
  checkPublishStarted: (() => void) | null = null;
  headCallHook: ((branch: string, call: number) => void) | null = null;
  private devHeadCalls = 0;
  private baseHeadCalls = 0;
  private nextCheckId = 100;
  private nextCommentId = 200;

  async getBranchHead(branch: string) {
    const call =
      branch === PROMOTION_CANDIDATE_BRANCH
        ? (this.devHeadCalls += 1)
        : (this.baseHeadCalls += 1);
    this.headCallHook?.(branch, call);
    const sha = this.heads[branch];
    if (!sha) throw new Error(`unknown branch ${branch}`);
    return {
      ref: `refs/heads/${branch}`,
      nodeId: null,
      object: { type: 'commit', sha },
    };
  }

  async listPullRequests(query: {
    state?: 'open' | 'closed' | 'all';
    head?: string;
    base?: string;
  }) {
    if (
      this.pullRequest &&
      (query.head === undefined || query.head === PROMOTION_CANDIDATE_BRANCH) &&
      (query.base === undefined || query.base === PROMOTION_BASE_BRANCH)
    )
      return [this.pullRequest];
    return [];
  }

  async getRepositoryPermission(login: string) {
    this.getPermissionCalls += 1;
    const value = this.permissions.get(login);
    if (value instanceof Error) throw value;
    if (!value) throw new Error(`no permission configured for ${login}`);
    return value;
  }

  async getIssueComment(commentId: number) {
    const comment = this.reviewComments.get(commentId);
    if (!comment) throw new Error(`no comment ${commentId}`);
    return comment;
  }

  async ensurePromotionDashboard(input: {
    title: string;
    body: string;
    draft?: boolean;
  }) {
    this.dashboardWrites += 1;
    if (!this.pullRequest) {
      this.pullRequest = {
        ...pullRequest(
          this.heads[PROMOTION_CANDIDATE_BRANCH]!,
          this.heads[PROMOTION_BASE_BRANCH]!,
          input.body,
        ),
        title: input.title,
      };
      return { pullRequest: this.pullRequest, created: true, updated: false };
    }
    const updated =
      this.pullRequest.title !== input.title ||
      this.pullRequest.body !== input.body;
    this.pullRequest = {
      ...this.pullRequest,
      title: input.title,
      body: input.body,
      head: {
        ...this.pullRequest.head,
        sha: this.heads[PROMOTION_CANDIDATE_BRANCH]!,
      },
      base: {
        ...this.pullRequest.base,
        sha: this.heads[PROMOTION_BASE_BRANCH]!,
      },
    };
    return { pullRequest: this.pullRequest, created: false, updated };
  }

  async upsertPullRequestComment(
    number: number,
    marker: string,
    body: string,
    trustedBotUserId: number,
  ) {
    if (number !== DASHBOARD) throw new Error('unexpected pull request number');
    if (trustedBotUserId !== BOT_USER_ID)
      throw new Error('unexpected trusted bot user ID');
    const owned = this.comments.filter(
      (comment) =>
        comment.body.includes(marker) &&
        comment.user.id === trustedBotUserId &&
        comment.user.type === 'Bot',
    );
    if (owned.length > 1) throw new Error('multiple owned marker comments');
    const existing = owned[0];
    if (existing) {
      existing.body = body;
      existing.updatedAt = CREATED;
      return { comment: existing, created: false };
    }
    const comment: GitHubIssueComment = {
      id: this.nextCommentId++,
      body,
      user: { id: trustedBotUserId, login: 'promotion-bot', type: 'Bot' },
      createdAt: CREATED,
      updatedAt: CREATED,
      htmlUrl: `https://github.com/${REPOSITORY}/pull/${DASHBOARD}#issuecomment-1`,
    };
    this.comments.push(comment);
    return { comment, created: true };
  }

  async upsertCheckRun(input: GitHubCheckRunInput) {
    if (this.checkFailuresRemaining > 0) {
      this.checkFailuresRemaining -= 1;
      throw new Error('check API unavailable');
    }
    if (this.checkPublishGate) {
      const gate = this.checkPublishGate;
      this.checkPublishGate = null;
      this.checkPublishStarted?.();
      await gate();
    }
    this.checkInputs.push(input);
    const existing = this.checks.find(
      (check) => check.name === input.name && check.headSha === input.headSha,
    );
    if (existing) {
      existing.status = input.status;
      existing.conclusion = input.conclusion ?? null;
      existing.output = input.output ?? null;
      return { checkRun: existing, created: false };
    }
    const check: GitHubCheckRun = {
      id: this.nextCheckId++,
      name: input.name,
      headSha: input.headSha,
      status: input.status,
      conclusion: input.conclusion ?? null,
      htmlUrl: `https://github.com/${REPOSITORY}/runs/1`,
      appId: 42,
      output: input.output ?? null,
    };
    this.checks.push(check);
    return { checkRun: check, created: true };
  }
}

class FakeWriter implements PromotionPublicationWriter {
  active = 0;
  maxActive = 0;
  private tail: Promise<unknown> = Promise.resolve();

  serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(
      async () => {
        this.active += 1;
        this.maxActive = Math.max(this.maxActive, this.active);
        try {
          return await task();
        } finally {
          this.active -= 1;
        }
      },
      async () => {
        this.active += 1;
        this.maxActive = Math.max(this.maxActive, this.active);
        try {
          return await task();
        } finally {
          this.active -= 1;
        }
      },
    );
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

interface Harness {
  app: PromotionApp;
  github: FakeGitHub;
  store: PromotionStore;
  writer: FakeWriter;
  clock: { nowMs: number };
  setCurrent(report: PromotionReport): void;
}

function harness(
  options: {
    current?: PromotionReport;
    resolveCurrentState?: PromotionCurrentStateResolver | null;
    resolvePrerequisites?: PromotionPrerequisiteResolver | null;
    permissions?: Map<string, GitHubRepositoryPermission | Error>;
    leaseHolderId?: string | null;
    publicationWriter?: PromotionPublicationWriter | null;
  } = {},
): Harness {
  const clock = { nowMs: NOW };
  const github = new FakeGitHub();
  github.permissions =
    options.permissions ??
    new Map<string, GitHubRepositoryPermission | Error>([
      ['maintainer', maintainerPermission(1001, 'maintainer')],
      ['admin', maintainerPermission(1002, 'admin')],
    ]);
  const store = createPromotionStore(':memory:', {
    enrollment: enrollmentFor(),
    migrationNowMs: NOW,
  });
  let current = options.current ?? null;
  const resolver: PromotionCurrentStateResolver | null =
    options.resolveCurrentState === undefined
      ? () => (current ? stateFrom(current) : null)
      : options.resolveCurrentState;
  const prerequisites: PromotionPrerequisiteResolver | null =
    options.resolvePrerequisites === undefined
      ? () => [
          { name: 'insights-verification', status: 'success' },
          { name: 'compatibility', status: 'success' },
        ]
      : options.resolvePrerequisites;
  const writer = new FakeWriter();
  const app = new PromotionApp({
    github,
    store,
    repository: REPOSITORY,
    webhookSecret: WEBHOOK_SECRET,
    trustedBotUserId: BOT_USER_ID,
    resolveCurrentState: resolver,
    resolvePrerequisites: prerequisites,
    leaseHolderId:
      options.leaseHolderId === undefined
        ? 'reconciler-test'
        : options.leaseHolderId,
    publicationWriter:
      options.publicationWriter === undefined
        ? writer
        : options.publicationWriter,
    now: () => clock.nowMs,
  });
  return {
    app,
    github,
    store,
    writer,
    clock,
    setCurrent(report: PromotionReport) {
      current = report;
    },
  };
}

function signedBody(body: unknown): string {
  return JSON.stringify(body);
}

function webhookHeaders(
  event: string,
  body: string,
  deliveryId: string,
  secret = WEBHOOK_SECRET,
) {
  return {
    'x-github-delivery': deliveryId,
    'x-github-event': event,
    'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
  };
}

function issueCommentBody(options: {
  number?: number;
  body: string;
  userId?: number;
  login?: string;
  type?: string;
  action?: string;
  commentId?: number;
  senderId?: number;
  senderLogin?: string;
  senderType?: string;
}) {
  const user = {
    id: options.userId ?? 1001,
    login: options.login ?? 'maintainer',
    type: options.type ?? 'User',
  };
  return {
    action: options.action ?? 'created',
    issue: { number: options.number ?? DASHBOARD, pull_request: {} },
    comment: {
      id: options.commentId ?? 555,
      body: options.body,
      user,
      author_association: 'MEMBER',
    },
    repository: { full_name: REPOSITORY },
    sender: {
      id: options.senderId ?? user.id,
      login: options.senderLogin ?? user.login,
      type: options.senderType ?? 'User',
    },
  };
}

function pushBody(after: string, ref = 'refs/heads/dev') {
  return {
    ref,
    before: '0'.repeat(40),
    after,
    created: false,
    deleted: false,
    forced: false,
    repository: { full_name: REPOSITORY },
    sender: { id: 1, login: 'sender', type: 'User' },
  };
}

async function approve(
  h: Harness,
  report: PromotionReport,
  options: {
    fingerprint?: string;
    login?: string;
    userId?: number;
    type?: string;
    number?: number;
    body?: string;
    commentId?: number;
    action?: string;
    senderId?: number;
    senderLogin?: string;
    senderType?: string;
  } = {},
) {
  const payload = issueCommentBody({
    body:
      options.body ??
      promotionApprovalCommand(
        report.reportId,
        options.fingerprint ?? report.reviewedRelevantInputFingerprint,
      ),
    login: options.login,
    userId: options.userId,
    type: options.type,
    number: options.number,
    commentId: options.commentId,
    action: options.action,
    senderId: options.senderId,
    senderLogin: options.senderLogin,
    senderType: options.senderType,
  });
  if (payload.action === 'deleted') {
    h.github.reviewComments.delete(payload.comment.id);
  } else {
    h.github.reviewComments.set(payload.comment.id, {
      id: payload.comment.id,
      body: payload.comment.body,
      user: payload.comment.user,
      createdAt: CREATED,
      updatedAt: CREATED,
      htmlUrl: `https://github.com/${REPOSITORY}/pull/${DASHBOARD}#issuecomment-${payload.comment.id}`,
    });
  }
  const body = signedBody(payload);
  return h.app.handleWebhook({
    headers: webhookHeaders(
      'issue_comment',
      body,
      '01234567-89ab-4cde-8f01-23456789abcd',
    ),
    rawBody: body,
  });
}

describe('promotion approval command', () => {
  test('accepts only the exact report and fingerprint command', () => {
    const reportId = `rpt-${'a'.repeat(64)}`;
    const fingerprint = 'b'.repeat(64);
    expect(
      parsePromotionApprovalCommand(
        promotionApprovalCommand(reportId, fingerprint),
      ),
    ).toEqual({
      reportId,
      fingerprint,
      text: `/insights-approve report=${reportId} fingerprint=${fingerprint}`,
    });
    expect(
      parsePromotionApprovalCommand(
        `${promotionApprovalCommand(reportId, fingerprint)} extra`,
      ),
    ).toBeNull();
    expect(
      parsePromotionApprovalCommand(
        `/insights-approve report=${reportId} fingerprint=${fingerprint} dry-run`,
      ),
    ).toBeNull();
    expect(
      parsePromotionApprovalCommand(
        `/insights-approve report=${reportId} fingerprint=${'B'.repeat(64)}`,
      ),
    ).toBeNull();
    expect(
      parsePromotionApprovalCommand(
        `/insights-approve report=${reportId.replace('rpt-', '')} fingerprint=${fingerprint}`,
      ),
    ).toBeNull();
  });
});

describe('promotion webhook authentication', () => {
  test('rejects tampered event bytes before touching GitHub or the store', async () => {
    const h = harness();
    const body = signedBody(pushBody(CANDIDATE_A));
    const result = await h.app.handleWebhook({
      headers: webhookHeaders(
        'push',
        body,
        '01234567-89ab-4cde-8f01-23456789abcd',
        'wrong-secret',
      ),
      rawBody: body,
    });
    expect(result.status).toBe('rejected');
    expect(result.reason).toBe('WEBHOOK_INVALID_SIGNATURE');
    expect(h.github.dashboardWrites).toBe(0);
    expect(h.github.checkInputs).toEqual([]);
    expect(h.store.listEventDeliveries()).toEqual([]);
  });

  test('records an authenticated dev push once and coalesces replays', async () => {
    const report = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: report.report });
    const body = signedBody(pushBody(CANDIDATE_A));
    const deliveryId = '11111111-2222-4333-8444-555555555555';
    const first = await h.app.handleWebhook({
      headers: webhookHeaders('push', body, deliveryId),
      rawBody: body,
    });
    expect(first.status).toBe('processed');
    expect(first.gate?.candidateRevision).toBe(CANDIDATE_A);
    expect(h.store.listEventDeliveries()).toHaveLength(1);

    const replay = await h.app.handleWebhook({
      headers: webhookHeaders('push', body, deliveryId),
      rawBody: body,
    });
    expect(replay.status).toBe('duplicate');
    expect(replay.reason).toBe('delivery-id');
    expect(replay.gate).not.toBeNull();
    expect(h.github.checks).toHaveLength(1);
    expect(h.github.comments).toHaveLength(1);
    expect(h.store.listEventDeliveries()).toHaveLength(1);

    const otherDelivery = await h.app.handleWebhook({
      headers: webhookHeaders(
        'push',
        body,
        '99999999-2222-4333-8444-555555555555',
      ),
      rawBody: body,
    });
    expect(otherDelivery.status).toBe('duplicate');
    expect(otherDelivery.reason).toBe('coalescing-key');
    expect(otherDelivery.gate).not.toBeNull();
    expect(h.github.checks).toHaveLength(1);
  });

  test('ignores pushes to refs other than the trusted dev branch', async () => {
    const h = harness();
    const body = signedBody(pushBody('e'.repeat(40), 'refs/heads/feature'));
    const result = await h.app.handleWebhook({
      headers: webhookHeaders(
        'push',
        body,
        '22222222-2222-4333-8444-555555555555',
      ),
      rawBody: body,
    });
    expect(result.status).toBe('ignored');
    expect(result.reason).toBe('UNTRUSTED_PUSH_REF');
    expect(h.store.listEventDeliveries()).toEqual([]);
  });
});

describe('promotion approval authorization', () => {
  async function approvedHarness() {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    return { h, ...fixture };
  }

  test('records a human maintainer approval with exact attribution', async () => {
    const { h, report, envelope } = await approvedHarness();
    const result = await approve(h, report);
    expect(result.status).toBe('processed');
    expect(result.approval?.created).toBe(true);
    expect(result.gate?.ok).toBe(true);
    expect(result.gate?.gateStatus).toBe('success');
    expect(result.gate?.decision?.mode).toBe('direct');
    expect(result.gate?.decision?.actor).toMatchObject({
      numericId: 1001,
      login: 'maintainer',
      permission: 'maintain',
      kind: 'user',
    });
    const approval = h.store.listApprovals(report.reportId)[0]!;
    expect(approval.reportDigest).toBe(
      h.store.getReport(report.reportId)!.reportDigest,
    );
    expect(approval.reviewedRelevantInputFingerprint).toBe(
      report.reviewedRelevantInputFingerprint,
    );
    expect(approval.attribution).toContain('did not independently verify');
    expect(approval.attribution).toContain('not a GitHub code review');
    const comment = h.github.comments[0]!;
    expect(comment.body).toContain('Approved by @maintainer');
    expect(comment.body).toContain(
      `report ${report.reportId} fingerprint ${report.reviewedRelevantInputFingerprint}`,
    );
    const check = h.github.checkInputs.at(-1)!;
    expect(check.name).toBe(PROMOTION_CHECK_NAME);
    expect(check.headSha).toBe(CANDIDATE_A);
    expect(check.conclusion).toBe('success');
    expect(check.output?.text).toContain('did not independently verify');
    expect(JSON.stringify(envelope)).toContain('signatureBase64');
  });

  test('rejects bot actors', async () => {
    const { h, report } = await approvedHarness();
    const result = await approve(h, report, { type: 'Bot' });
    expect(result.status).toBe('rejected');
    expect(result.reason).toBe('APPROVER_NOT_HUMAN');
    expect(h.store.listApprovals()).toEqual([]);
  });

  test('rejects a non-maintainer even with a valid command', async () => {
    const { h, report } = await approvedHarness();
    h.github.permissions.set('contributor', {
      ...maintainerPermission(2001, 'contributor'),
      roleName: 'write',
      userPermissions: {
        admin: false,
        maintain: false,
        push: true,
        triage: true,
        pull: true,
      },
    });
    const result = await approve(h, report, {
      login: 'contributor',
      userId: 2001,
    });
    expect(result.status).toBe('rejected');
    expect(result.reason).toBe('APPROVER_NOT_MAINTAINER');
    expect(h.store.listApprovals()).toEqual([]);
  });

  test('fails closed when the permission API is unavailable', async () => {
    const { h, report } = await approvedHarness();
    h.github.permissions.set('maintainer', new Error('503'));
    const result = await approve(h, report);
    expect(result.status).toBe('rejected');
    expect(result.reason).toBe('PERMISSION_LOOKUP_FAILED');
    expect(h.store.listApprovals()).toEqual([]);
  });

  test('rejects an approval comment on a PR other than the canonical dashboard', async () => {
    const { h, report } = await approvedHarness();
    const result = await approve(h, report, { number: 8 });
    expect(result.status).toBe('rejected');
    expect(result.reason).toBe('NOT_DASHBOARD_PULL_REQUEST');
    expect(h.store.listApprovals()).toEqual([]);
  });

  test('rejects unknown reports, fingerprint mismatches and extra arguments', async () => {
    const { h, report } = await approvedHarness();
    const unknown = await approve(h, report, {
      body: promotionApprovalCommand(
        `rpt-${'f'.repeat(64)}`,
        report.reviewedRelevantInputFingerprint,
      ),
    });
    expect(unknown.status).toBe('rejected');
    expect(unknown.reason).toBe('REPORT_UNKNOWN');

    const fingerprint = await approve(h, report, {
      fingerprint: 'f'.repeat(64),
    });
    expect(fingerprint.status).toBe('rejected');
    expect(fingerprint.reason).toBe('FINGERPRINT_MISMATCH');

    const extra = await approve(h, report, {
      body: `${promotionApprovalCommand(report.reportId, report.reviewedRelevantInputFingerprint)} --force`,
    });
    expect(extra.status).toBe('rejected');
    expect(extra.reason).toBe('INVALID_APPROVAL_COMMAND');
    expect(h.store.listApprovals()).toEqual([]);
  });

  test('is idempotent for a replayed approval comment and does not create a second approval', async () => {
    const { h, report } = await approvedHarness();
    const first = await approve(h, report);
    expect(first.gate?.ok).toBe(true);
    const commentId = 555;
    const replay = await approve(h, report, { commentId });
    expect(replay.status).toBe('processed');
    expect(replay.approval?.created).toBe(false);
    expect(h.store.listApprovals()).toEqual(
      h.store.listApprovals(report.reportId),
    );
    expect(h.store.listApprovals(report.reportId)).toHaveLength(1);
  });
});

describe('promotion decision current state', () => {
  test('fails closed when the trusted current-state resolver is missing', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ resolveCurrentState: null });
    const result = await h.app.reconcile({
      reportEnvelope: fixture.envelope,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('CURRENT_STATE_RESOLVER_MISSING');
    expect(result.check?.conclusion).toBe('failure');
  });

  test('rejects a tampered signed report before recording an approval', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    await approve(h, fixture.report);

    const tampered: PromotionReportEnvelope = {
      ...fixture.envelope,
      report: {
        ...fixture.envelope.report,
        candidateRevision: CANDIDATE_B,
        sourceClosure: {
          ...fixture.envelope.report.sourceClosure,
          revision: CANDIDATE_B,
        },
      },
    };
    const result = await h.app.reconcile({ reportEnvelope: tampered });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('REPORT_VERIFICATION_FAILED');
    expect(result.reasons.join(' ')).toContain('PROMOTION_REPORT');
    expect(h.store.listReports()).toHaveLength(1);
  });

  test('fails closed on a missing report', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    const result = await h.app.reconcile();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('REPORT_MISSING');
    expect(result.check?.conclusion).toBe('failure');
    expect(h.github.dashboardWrites).toBe(1);
  });

  test('fails when dev and main are identical', async () => {
    const h = harness();
    h.github.heads[PROMOTION_BASE_BRANCH] = CANDIDATE_A;
    const result = await h.app.reconcile();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('NO_PROMOTION_DELTA');
    expect(result.check).toBeNull();
    expect(result.dashboard).toBeNull();
  });

  test('rejects a report whose exact candidate/base moved', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const moved = signedReport(reportInput(CANDIDATE_B, BASE_B));
    const h = harness({ current: fixture.report });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    h.github.heads[PROMOTION_CANDIDATE_BRANCH] = CANDIDATE_B;
    h.github.heads[PROMOTION_BASE_BRANCH] = BASE_B;
    h.setCurrent(moved.report);
    const result = await h.app.reconcile({ reportId: fixture.report.reportId });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('REPORT_VERIFICATION_FAILED');
    expect(result.reasons.join(' ')).toContain('CANDIDATE');
    expect(result.check?.conclusion).toBe('failure');
  });

  test('fails an expired report', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    h.clock.nowMs = Date.parse(EXPIRES) + 1;
    const result = await h.app.reconcile({ reportId: fixture.report.reportId });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('REPORT_VERIFICATION_FAILED');
    expect(result.reasons.join(' ')).toContain('PROMOTION_REPORT_EXPIRED');
    expect(result.check?.conclusion).toBe('failure');
  });

  test('re-checks actor permission on every use and fails closed on revocation', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    expect((await approve(h, fixture.report)).gate?.ok).toBe(true);
    h.github.permissions.set('maintainer', new Error('revoked'));
    const result = await h.app.reconcile({ reportId: fixture.report.reportId });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('PERMISSION_LOOKUP_FAILED');
    expect(result.check?.conclusion).toBe('failure');
  });

  test('treats pending prerequisites as in-progress, not success', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({
      current: fixture.report,
      resolvePrerequisites: () => [
        { name: 'insights-verification', status: 'success' },
        { name: 'compatibility', status: 'pending' },
      ],
    });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    await approve(h, fixture.report);
    const result = await h.app.reconcile({ reportId: fixture.report.reportId });
    expect(result.ok).toBe(false);
    expect(result.gateStatus).toBe('in_progress');
    expect(result.reason).toBe('PREREQUISITES_PENDING');
    expect(result.check?.status).toBe('in_progress');
    expect(result.check?.conclusion).toBeNull();
  });

  test('fails when a prerequisite fails and when its resolver throws', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const failed = harness({
      current: fixture.report,
      resolvePrerequisites: () => [
        { name: 'insights-verification', status: 'failure' },
      ],
    });
    failed.github.permissions = new Map([
      ['maintainer', maintainerPermission(1001, 'maintainer')],
    ]);
    await failed.app.reconcile({ reportEnvelope: fixture.envelope });
    await approve(failed, fixture.report);
    const failedResult = await failed.app.reconcile({
      reportId: fixture.report.reportId,
    });
    expect(failedResult.ok).toBe(false);
    expect(failedResult.reason).toBe('PREREQUISITES_FAILED');

    const broken = harness({
      current: fixture.report,
      resolvePrerequisites: () => {
        throw new Error('unavailable');
      },
    });
    await broken.app.reconcile({ reportEnvelope: fixture.envelope });
    await approve(broken, fixture.report);
    const brokenResult = await broken.app.reconcile({
      reportId: fixture.report.reportId,
    });
    expect(brokenResult.ok).toBe(false);
    expect(brokenResult.reason).toBe('PREREQUISITES_UNAVAILABLE');
  });
});

describe('promotion carry-forward and idempotence', () => {
  test('carries an approval across an unrelated head move and records the comparison', async () => {
    const first = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const next = signedReport(reportInput(CANDIDATE_B, BASE_B));
    expect(next.report.reviewedRelevantInputFingerprint).toBe(
      first.report.reviewedRelevantInputFingerprint,
    );
    const h = harness({ current: first.report });
    await h.app.reconcile({ reportEnvelope: first.envelope });
    const approval = await approve(h, first.report);
    expect(approval.gate?.ok).toBe(true);

    h.github.heads[PROMOTION_CANDIDATE_BRANCH] = CANDIDATE_B;
    h.github.heads[PROMOTION_BASE_BRANCH] = BASE_B;
    h.setCurrent(next.report);
    const result = await h.app.reconcile({ reportEnvelope: next.envelope });
    expect(result.ok).toBe(true);
    expect(result.decision?.mode).toBe('carried-forward');
    expect(result.decision?.comparisonId).toBeTruthy();
    expect(result.check?.headSha).toBe(CANDIDATE_B);
    expect(result.report?.candidateRevision).toBe(CANDIDATE_B);
    const comparison = h.store.getCarryForward(result.decision!.comparisonId!);
    expect(comparison?.result).toBe('match');
    expect(comparison?.approvalId).toBe(result.decision?.approvalId ?? '');
    expect(comparison?.targetReportId).toBe(next.report.reportId);
  });

  test('invalidates carry-forward when a relevant input changes', async () => {
    const first = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: first.report });
    await h.app.reconcile({ reportEnvelope: first.envelope });
    await approve(h, first.report);

    const changedInputs = [
      {
        path: 'patches-list.json',
        kind: 'compiled-metadata' as const,
        sha256: digest('metadata-changed'),
      },
      {
        path: 'insights/methodology.md',
        kind: 'policy' as const,
        sha256: digest('methodology'),
      },
    ];
    const changed = signedReport(
      reportInput(CANDIDATE_B, BASE_B, {
        relevantInputs: changedInputs,
        metadata: {
          path: 'patches-list.json',
          sha256: digest('metadata-changed'),
        },
      }),
    );
    expect(changed.report.reviewedRelevantInputFingerprint).not.toBe(
      first.report.reviewedRelevantInputFingerprint,
    );
    h.github.heads[PROMOTION_CANDIDATE_BRANCH] = CANDIDATE_B;
    h.github.heads[PROMOTION_BASE_BRANCH] = BASE_B;
    h.setCurrent(changed.report);
    const result = await h.app.reconcile({ reportEnvelope: changed.envelope });
    expect(result.ok).toBe(false);
    expect(result.decision?.mode).toBeNull();
    expect(result.reason).toBe('NO_APPROVAL');
    expect(result.check?.headSha).toBe(CANDIDATE_B);
    const comparisons = h.store.listCarryForwards(changed.report.reportId);
    expect(comparisons).toHaveLength(1);
    expect(comparisons[0]!.result).toBe('mismatch');
    expect(comparisons[0]!.reasons.join(' ')).toContain('FINGERPRINT_MISMATCH');
  });

  test('updates one check run and one bot comment across identical reconciliations', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    const first = await h.app.reconcile({ reportEnvelope: fixture.envelope });
    await approve(h, fixture.report);
    const second = await h.app.reconcile({
      reportId: fixture.report.reportId,
    });
    const third = await h.app.reconcile({
      reportId: fixture.report.reportId,
    });
    expect(second.ok).toBe(true);
    expect(third.ok).toBe(true);
    expect(first.check?.created).toBe(true);
    expect(second.check?.created).toBe(false);
    expect(third.check?.created).toBe(false);
    expect(second.check?.checkRunId).toBe(third.check?.checkRunId);
    expect(
      h.github.checkInputs.filter((input) => input.headSha === CANDIDATE_A)
        .length,
    ).toBeGreaterThan(0);
    expect(h.github.comments).toHaveLength(1);
    expect(second.dashboard?.commentId).toBe(third.dashboard?.commentId);
    expect(third.dashboard?.commentCreated).toBe(false);
  });
});

describe('promotion publication safety boundary', () => {
  test('fails closed without a durable lease or without a serialized writer', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));

    const noLease = harness({
      current: fixture.report,
      leaseHolderId: null,
    });
    const leaseResult = await noLease.app.reconcile({
      reportEnvelope: fixture.envelope,
    });
    expect(leaseResult.ok).toBe(false);
    expect(leaseResult.reason).toBe('LEASE_UNAVAILABLE');
    expect(noLease.github.dashboardWrites).toBe(0);
    expect(noLease.github.checkInputs).toEqual([]);

    const noWriter = harness({
      current: fixture.report,
      publicationWriter: null,
    });
    const writerResult = await noWriter.app.reconcile({
      reportEnvelope: fixture.envelope,
    });
    expect(writerResult.ok).toBe(false);
    expect(writerResult.reason).toBe('PUBLICATION_RACE_UNRESOLVED');
    expect(writerResult.publicationSerialization).toBe('unresolved');
    expect(noWriter.github.dashboardWrites).toBe(0);
    expect(noWriter.github.checkInputs).toEqual([]);
  });

  test('does not publish when another holder owns the target lease', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    h.store.acquireTargetLease({
      target: { ...TARGET },
      holderId: 'other-reconciler',
      leaseMs: 60_000,
      nowMs: NOW,
    });
    const result = await h.app.reconcile({
      reportEnvelope: fixture.envelope,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('LEASE_UNAVAILABLE');
    expect(result.dashboard).toBeNull();
    expect(result.check).toBeNull();
    expect(h.github.dashboardWrites).toBe(0);
    expect(h.github.checkInputs).toEqual([]);
  });

  test('does not let a recorded delivery suppress a retry after publication failure', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    await approve(h, fixture.report);
    const body = signedBody(pushBody(CANDIDATE_A));
    const deliveryId = '44444444-2222-4333-8444-555555555555';
    h.github.checkFailuresRemaining = 1;
    const first = await h.app.handleWebhook({
      headers: webhookHeaders('push', body, deliveryId),
      rawBody: body,
    });
    expect(first.status).toBe('processed');
    expect(first.gate?.reason).toBe('CHECK_PUBLICATION_FAILED');
    expect(first.gate?.check).toBeNull();
    const retried = await h.app.handleWebhook({
      headers: webhookHeaders('push', body, deliveryId),
      rawBody: body,
    });
    expect(retried.status).toBe('duplicate');
    expect(retried.gate?.ok).toBe(true);
    expect(retried.gate?.check?.conclusion).toBe('success');
  });

  test('retries a failed check publication instead of treating it as complete', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    await approve(h, fixture.report);
    h.github.checkFailuresRemaining = 1;
    const failed = await h.app.reconcile({
      reportId: fixture.report.reportId,
    });
    expect(failed.ok).toBe(false);
    expect(failed.reason).toBe('CHECK_PUBLICATION_FAILED');
    expect(failed.check).toBeNull();
    const retried = await h.app.retry();
    expect(retried.ok).toBe(true);
    expect(retried.check?.conclusion).toBe('success');
  });

  test('serializes delayed publications so a stale success cannot overwrite a fresh failure', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    const approved = await approve(h, fixture.report);
    expect(approved.gate?.ok).toBe(true);

    const delay = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    h.github.checkPublishGate = () => delay.promise;
    h.github.checkPublishStarted = () => started.resolve();

    const first = h.app.reconcile({ reportId: fixture.report.reportId });
    await started.promise;
    const live = h.store.getTargetLease({ ...TARGET })!;
    h.store.releaseTargetLease({
      target: { ...TARGET },
      holderId: 'reconciler-test',
      fencingToken: live.fencingToken,
      nowMs: NOW,
    });
    const approval = h.store.listApprovals(fixture.report.reportId)[0]!;
    h.store.revokeApproval({
      revocationId: 'rv-race',
      approvalId: approval.approvalId,
      reason: 'revoked during in-flight publication',
      revokedAtMs: NOW,
      actor: { numericId: 1001, login: 'maintainer', kind: 'user' },
    });
    const second = h.app.reconcile({ reportId: fixture.report.reportId });
    delay.resolve();
    const firstResult = await first;
    const secondResult = await second;

    expect(firstResult.gateStatus).toBe('failure');
    expect(firstResult.reason).toBe('LEASE_LOST');
    expect(secondResult.ok).toBe(false);
    expect(secondResult.reason).toBe('APPROVAL_REVOKED');
    expect(h.writer.maxActive).toBe(1);
    expect(h.github.checks).toHaveLength(1);
    expect(h.github.checks[0]!.conclusion).toBe('failure');
    expect(h.github.comments).toHaveLength(1);
    expect(h.github.comments[0]!.body).not.toContain('Approved by @maintainer');
  });
});

describe('promotion approval withdrawal and base movement', () => {
  async function approved() {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    const result = await approve(h, fixture.report);
    expect(result.gate?.ok).toBe(true);
    return { h, ...fixture };
  }

  test('rejects a comment whose signed sender is not the comment author', async () => {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    const result = await approve(h, fixture.report, {
      senderId: 1002,
      senderLogin: 'admin',
    });
    expect(result.status).toBe('rejected');
    expect(result.reason).toBe('COMMENT_SENDER_MISMATCH');
    expect(h.store.listApprovals()).toEqual([]);
  });

  test('rejects an alternate editor of an existing approval comment', async () => {
    const { h, report } = await approved();
    const result = await approve(h, report, {
      action: 'edited',
      body: 'withdrawn',
      senderId: 1002,
      senderLogin: 'admin',
    });
    expect(result.status).toBe('rejected');
    expect(result.reason).toBe('ALTERNATE_COMMENT_EDITOR');
    expect(h.store.listApprovals(report.reportId)).toHaveLength(1);
  });

  test('revoking through an edited-away command invalidates the check immediately', async () => {
    const { h, report } = await approved();
    const approval = h.store.listApprovals(report.reportId)[0]!;
    const result = await approve(h, report, {
      action: 'edited',
      body: 'approval withdrawn',
    });
    expect(result.status).toBe('processed');
    expect(result.reason).toBe('APPROVAL_COMMAND_WITHDRAWN');
    expect(h.store.getRevocation(approval.approvalId)).not.toBeNull();
    expect(result.gate?.ok).toBe(false);
    expect(result.gate?.reason).toBe('APPROVAL_REVOKED');
    expect(result.gate?.check?.conclusion).toBe('failure');
  });

  test('deleting the approval comment revokes authorization', async () => {
    const { h, report } = await approved();
    const approval = h.store.listApprovals(report.reportId)[0]!;
    const result = await approve(h, report, {
      action: 'deleted',
      body: promotionApprovalCommand(
        report.reportId,
        report.reviewedRelevantInputFingerprint,
      ),
    });
    expect(result.status).toBe('processed');
    expect(result.reason).toBe('APPROVAL_COMMENT_DELETED');
    expect(h.store.getRevocation(approval.approvalId)).not.toBeNull();
    expect(result.gate?.reason).toBe('APPROVAL_REVOKED');
    expect(result.gate?.check?.conclusion).toBe('failure');
  });

  test('an authenticated main push re-reconciles and invalidates without new research', async () => {
    const { h, report } = await approved();
    const reportsBefore = h.store.listReports().length;
    const movedBase = signedReport(reportInput(CANDIDATE_A, BASE_B));
    h.github.heads[PROMOTION_BASE_BRANCH] = BASE_B;
    h.setCurrent(movedBase.report);
    const body = signedBody(pushBody(BASE_B, 'refs/heads/main'));
    const result = await h.app.handleWebhook({
      headers: webhookHeaders(
        'push',
        body,
        '33333333-2222-4333-8444-555555555555',
      ),
      rawBody: body,
    });
    expect(result.status).toBe('processed');
    expect(result.reason).toBe('BASE_REF_CHANGED');
    expect(result.gate?.ok).toBe(false);
    expect(result.gate?.candidateRevision).toBe(CANDIDATE_A);
    expect(result.gate?.check?.conclusion).toBe('failure');
    expect(h.store.listReports()).toHaveLength(reportsBefore);
    expect(h.store.getReport(report.reportId)?.baseRevision).toBe(BASE_A);
  });

  test('revalidate expires an old approval and republishes failure', async () => {
    const { h, report } = await approved();
    h.clock.nowMs = Date.parse(EXPIRES) + 1;
    const result = await h.app.revalidate();
    expect(result.ok).toBe(false);
    expect(result.check?.conclusion).toBe('failure');
    expect(result.reasons.join(' ')).toContain('PROMOTION_REPORT_EXPIRED');
    expect(h.store.getReport(report.reportId)).not.toBeNull();
  });
});

describe('promotion production report and live approval comment', () => {
  async function approvedFixture() {
    const fixture = signedReport(reportInput(CANDIDATE_A, BASE_A));
    const h = harness({ current: fixture.report });
    await h.app.reconcile({ reportEnvelope: fixture.envelope });
    const result = await approve(h, fixture.report);
    expect(result.gate?.ok).toBe(true);
    return { h, ...fixture };
  }

  test('rejects controlled-test reports with NON_PRODUCTION_REPORT before approval', async () => {
    const fixture = signedReport(
      reportInput(CANDIDATE_A, BASE_A, { intendedUse: 'controlled-test' }),
    );
    const h = harness({ current: fixture.report });
    const result = await h.app.reconcile({
      reportEnvelope: fixture.envelope,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('NON_PRODUCTION_REPORT');
    expect(result.check?.conclusion).toBe('failure');
    expect(h.store.listReports()).toEqual([]);
  });

  test('rejects fake/non-production providers with NON_PRODUCTION_REPORT', async () => {
    const fakeProvider = {
      kind: 'fake' as const,
      production: false,
      identityDigest: digest('fake-provider'),
    };
    expect(() =>
      buildPromotionReport(
        reportInput(CANDIDATE_A, BASE_A, {
          reviewProvider: fakeProvider,
        }),
      ),
    ).toThrow();

    const fixture = signedReport(
      reportInput(CANDIDATE_A, BASE_A, {
        intendedUse: 'controlled-test',
        reviewProvider: fakeProvider,
      }),
    );
    const h = harness({ current: fixture.report });
    const result = await h.app.reconcile({
      reportEnvelope: fixture.envelope,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('NON_PRODUCTION_REPORT');
    expect(result.check?.conclusion).toBe('failure');
    expect(h.store.listReports()).toEqual([]);
  });

  test('invalidates authorization when the live approval comment was withdrawn without a delivery', async () => {
    const { h, report } = await approvedFixture();
    h.github.reviewComments.set(555, {
      ...h.github.reviewComments.get(555)!,
      body: 'withdrawn quietly',
    });
    const result = await h.app.reconcile({
      reportId: report.reportId,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('APPROVAL_COMMENT_WITHDRAWN');
    expect(result.check?.conclusion).toBe('failure');
  });

  test('invalidates authorization when the live comment author no longer matches', async () => {
    const { h, report } = await approvedFixture();
    h.github.reviewComments.set(555, {
      ...h.github.reviewComments.get(555)!,
      user: { id: 9999, login: 'impostor', type: 'User' },
    });
    const result = await h.app.reconcile({
      reportId: report.reportId,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('APPROVAL_COMMENT_AUTHOR_MISMATCH');
    expect(result.check?.conclusion).toBe('failure');
  });

  test('invalidates authorization when the live approval comment is gone', async () => {
    const { h, report } = await approvedFixture();
    h.github.reviewComments.delete(555);
    const result = await h.app.reconcile({
      reportId: report.reportId,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('APPROVAL_COMMENT_UNAVAILABLE');
    expect(result.check?.conclusion).toBe('failure');
  });
});
