import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PromotionProducerError } from '../../tools/insights-review/src/promotion-producer';
import type { PromotionReportEnvelope } from '../../tools/insights-review/src/promotion-report';
import type { PromotionReportRecord } from '../../tools/insights-review/src/promotion-store';
import {
  classifyPromotionReportRefreshFailure,
  createPromotionReportRefresh,
} from './promotion-report-refresh';

const CANDIDATE = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const REPOSITORY = 'owner/repo';
const TARGET = {
  repository: REPOSITORY,
  candidateBranch: 'dev',
  baseBranch: 'main',
  channel: 'stable',
};
const TTL = 60 * 60 * 1000;

function envelope(reportId = `rpt-${'c'.repeat(64)}`): PromotionReportEnvelope {
  return { report: { reportId } } as unknown as PromotionReportEnvelope;
}

function fixture(template: Record<string, unknown> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'promotion-refresh-'));
  chmodSync(directory, 0o700);
  const outputDirectory = join(directory, 'reports');
  mkdirSync(outputDirectory, { mode: 0o700 });
  const templatePath = join(directory, 'producer-template.json');
  const templateValue = {
    target: TARGET,
    outputFile: join(directory, 'output.json'),
    expectedCandidateRevision: '1'.repeat(40),
    expectedBaseRevision: '2'.repeat(40),
    createdAtIso: '2000-01-01T00:00:00.000Z',
    expiresAtIso: '2000-01-01T01:00:00.000Z',
    ...template,
  };
  writeFileSync(templatePath, JSON.stringify(templateValue), { mode: 0o600 });
  return {
    directory,
    outputDirectory,
    templatePath,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

describe('promotion report refresh', () => {
  test('produces an exact-pair report with computed TTL and a unique output file', async () => {
    const value = fixture();
    try {
      const nowMs = Date.parse('2026-12-10T12:34:56.000Z');
      const configs: Array<Record<string, unknown>> = [];
      const refresh = createPromotionReportRefresh(
        {
          templatePath: value.templatePath,
          reportTtlMs: TTL,
          outputDirectory: value.outputDirectory,
          now: () => nowMs,
          listReports: () => [],
        },
        {
          produce: async (config) => {
            configs.push(config as Record<string, unknown>);
            return {
              envelope: envelope(),
              outputFile: (config as Record<string, unknown>)
                .outputFile as string,
            };
          },
        },
      );
      const first = await refresh.refresh({
        candidateRevision: CANDIDATE,
        baseRevision: BASE,
      });
      const second = await refresh.refresh({
        candidateRevision: CANDIDATE,
        baseRevision: BASE,
      });
      expect(first.status).toBe('produced');
      expect(second.status).toBe('produced');
      if (first.status !== 'produced' || second.status !== 'produced')
        throw new Error('expected produced reports');
      expect(first.outputFile.startsWith(`${value.outputDirectory}/`)).toBe(
        true,
      );
      expect(first.outputFile).not.toBe(second.outputFile);
      expect(first.createdAtIso).toBe('2026-12-10T12:34:56.000Z');
      expect(first.expiresAtIso).toBe('2026-12-10T13:34:56.000Z');
      expect(configs).toHaveLength(2);
      for (const config of configs) {
        expect(config.expectedCandidateRevision).toBe(CANDIDATE);
        expect(config.expectedBaseRevision).toBe(BASE);
        expect(config.createdAtIso).toBe('2026-12-10T12:34:56.000Z');
        expect(config.expiresAtIso).toBe('2026-12-10T13:34:56.000Z');
      }
      expect(configs[0]!.outputFile).not.toBe(configs[1]!.outputFile);
    } finally {
      value.cleanup();
    }
  });

  test('exists when a current unexpired exact-pair report is stored', async () => {
    const value = fixture();
    try {
      const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
      let produced = 0;
      const stored = {
        reportId: `rpt-${'d'.repeat(64)}`,
        candidateRevision: CANDIDATE,
        baseRevision: BASE,
        status: 'current',
        createdAtMs: nowMs - 1000,
        expiresAtMs: nowMs + 1000,
        target: TARGET,
      } as PromotionReportRecord;
      const refresh = createPromotionReportRefresh(
        {
          templatePath: value.templatePath,
          reportTtlMs: TTL,
          outputDirectory: value.outputDirectory,
          now: () => nowMs,
          listReports: () => [stored],
        },
        {
          produce: async () => {
            produced += 1;
            throw new Error('must not produce');
          },
        },
      );
      const result = await refresh.refresh({
        candidateRevision: CANDIDATE,
        baseRevision: BASE,
      });
      expect(result).toEqual({ status: 'exists', reportId: stored.reportId });
      expect(produced).toBe(0);
    } finally {
      value.cleanup();
    }
  });

  test('ignores expired, stale or mismatched stored reports', async () => {
    const value = fixture();
    try {
      const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
      const stored = {
        reportId: `rpt-${'d'.repeat(64)}`,
        candidateRevision: CANDIDATE,
        baseRevision: BASE,
        status: 'current',
        createdAtMs: nowMs - 2000,
        expiresAtMs: nowMs,
        target: TARGET,
      } as PromotionReportRecord;
      let produced = 0;
      const refresh = createPromotionReportRefresh(
        {
          templatePath: value.templatePath,
          reportTtlMs: TTL,
          outputDirectory: value.outputDirectory,
          now: () => nowMs,
          listReports: () => [stored],
        },
        {
          produce: async (config) => {
            produced += 1;
            return {
              envelope: envelope(),
              outputFile: (config as Record<string, unknown>)
                .outputFile as string,
            };
          },
        },
      );
      const result = await refresh.refresh({
        candidateRevision: CANDIDATE,
        baseRevision: BASE,
      });
      expect(result.status).toBe('produced');
      expect(produced).toBe(1);
    } finally {
      value.cleanup();
    }
  });

  test('reports REPORT_EXISTS without falling back to a second file', async () => {
    const value = fixture();
    try {
      const refresh = createPromotionReportRefresh(
        {
          templatePath: value.templatePath,
          reportTtlMs: TTL,
          outputDirectory: value.outputDirectory,
          now: () => 1_000,
          listReports: () => [],
        },
        {
          produce: async () => {
            throw new Error('output file already exists');
          },
        },
      );
      const result = await refresh.refresh({
        candidateRevision: CANDIDATE,
        baseRevision: BASE,
      });
      expect(result).toMatchObject({
        status: 'blocked',
        reason: 'REPORT_EXISTS',
      });
    } finally {
      value.cleanup();
    }
  });

  test('blocks a research delta as RESEARCH_REQUIRED', async () => {
    const value = fixture();
    try {
      const refresh = createPromotionReportRefresh(
        {
          templatePath: value.templatePath,
          reportTtlMs: TTL,
          outputDirectory: value.outputDirectory,
          now: () => 1_000,
          listReports: () => [],
        },
        {
          produce: async () => {
            throw new PromotionProducerError(
              'COVERAGE_INCOMPLETE',
              'no-impact reports require tooling-only changed inputs',
            );
          },
        },
      );
      const result = await refresh.refresh({
        candidateRevision: CANDIDATE,
        baseRevision: BASE,
      });
      expect(result).toMatchObject({
        status: 'blocked',
        reason: 'RESEARCH_REQUIRED',
      });
    } finally {
      value.cleanup();
    }
  });

  test('blocks provider and unavailable-input failures honestly', async () => {
    const value = fixture();
    try {
      const run = async (error: Error) => {
        const refresh = createPromotionReportRefresh(
          {
            templatePath: value.templatePath,
            reportTtlMs: TTL,
            outputDirectory: value.outputDirectory,
            now: () => 1_000,
            listReports: () => [],
          },
          { produce: async () => Promise.reject(error) },
        );
        return refresh.refresh({
          candidateRevision: CANDIDATE,
          baseRevision: BASE,
        });
      };
      expect(
        await run(
          new PromotionProducerError(
            'OMP_EXECUTION_BLOCKED',
            'OMP execution is blocked',
          ),
        ),
      ).toMatchObject({ status: 'blocked', reason: 'PROVIDER_UNAVAILABLE' });
      expect(
        await run(
          new PromotionProducerError(
            'MISSING_INPUT',
            'candidate input missing',
          ),
        ),
      ).toMatchObject({ status: 'blocked', reason: 'INPUT_UNAVAILABLE' });
    } finally {
      value.cleanup();
    }
  });

  test('blocks an unreadable protected template as INPUT_UNAVAILABLE', async () => {
    const value = fixture();
    try {
      const refresh = createPromotionReportRefresh({
        templatePath: join(value.directory, 'missing.json'),
        reportTtlMs: TTL,
        outputDirectory: value.outputDirectory,
        now: () => 1_000,
        listReports: () => [],
      });
      const result = await refresh.refresh({
        candidateRevision: CANDIDATE,
        baseRevision: BASE,
      });
      expect(result).toMatchObject({
        status: 'blocked',
        reason: 'INPUT_UNAVAILABLE',
      });
    } finally {
      value.cleanup();
    }
  });

  test('passes a tooling-only no-impact envelope through unchanged', async () => {
    const value = fixture();
    try {
      const noImpact = envelope(`rpt-${'e'.repeat(64)}`);
      const refresh = createPromotionReportRefresh(
        {
          templatePath: value.templatePath,
          reportTtlMs: TTL,
          outputDirectory: value.outputDirectory,
          now: () => 1_000,
          listReports: () => [],
        },
        {
          produce: async (config) => ({
            envelope: noImpact,
            outputFile: (config as Record<string, unknown>)
              .outputFile as string,
          }),
        },
      );
      const result = await refresh.refresh({
        candidateRevision: CANDIDATE,
        baseRevision: BASE,
      });
      expect(result.status).toBe('produced');
      if (result.status !== 'produced') throw new Error('expected produced');
      expect(result.envelope).toBe(noImpact);
      expect(result.reportId).toBe(noImpact.report.reportId);
    } finally {
      value.cleanup();
    }
  });

  test('classifies known producer failure codes', () => {
    expect(
      classifyPromotionReportRefreshFailure(
        new PromotionProducerError(
          'COVERAGE_INCOMPLETE',
          'coverage targets are empty',
        ),
      ),
    ).toEqual({
      reason: 'COVERAGE_INCOMPLETE',
      message: 'coverage targets are empty',
    });
  });
});
