// Production promotion report refresh (plan 12, Path A).
//
// Bridges the hourly push detection to the trusted report producer without
// adding inference to GitHub-hosted jobs. One refresh either observes an
// already stored current report for the exact candidate/base pair, produces a
// new signed envelope through the unmodified producer, or reports an honest
// blocked reason. It never writes GitHub state and never invents a review.

import { lstatSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { PromotionProducerError } from '../../tools/insights-review/src/promotion-producer';
import type { PromotionReportEnvelope } from '../../tools/insights-review/src/promotion-report';
import type { PromotionReportRecord } from '../../tools/insights-review/src/promotion-store';
import {
  producePromotionReport,
  readPromotionReportInput,
} from './promotion-report-producer';

const FULL_COMMIT = /^[0-9a-f]{40}$/;
const MAX_TEMPLATE_BYTES = 1024 * 1024;
let outputSequence = 0;

export type PromotionReportRefreshBlockedReason =
  | 'REPORT_EXISTS'
  | 'RESEARCH_REQUIRED'
  | 'COVERAGE_INCOMPLETE'
  | 'PROVIDER_UNAVAILABLE'
  | 'INPUT_UNAVAILABLE';

export interface PromotionReportRefreshRequest {
  readonly candidateRevision: string;
  readonly baseRevision: string;
}

export type PromotionReportRefreshResult =
  | {
      readonly status: 'produced';
      readonly reportId: string;
      readonly outputFile: string;
      readonly envelope: PromotionReportEnvelope;
      readonly createdAtIso: string;
      readonly expiresAtIso: string;
    }
  | {
      readonly status: 'exists';
      readonly reportId: string;
    }
  | {
      readonly status: 'blocked';
      readonly reason: PromotionReportRefreshBlockedReason;
      readonly message: string;
    };

export interface PromotionReportRefreshOptions {
  /** Owner-only producer template file; read through a no-follow descriptor. */
  readonly templatePath?: string;
  /** Already-loaded protected template; exactly one of this or the path. */
  readonly template?: unknown;
  readonly reportTtlMs: number;
  /**
   * Protected output directory. Defaults to the directory of the template's
   * `outputFile`, which is still checked for ownership and mode.
   */
  readonly outputDirectory?: string;
  readonly now?: () => number;
  /** Current durable reports; used to skip production for an exact pair. */
  readonly listReports: () => readonly PromotionReportRecord[];
  readonly produce?: typeof producePromotionReport;
}

export interface PromotionReportRefreshDependencies {
  readonly produce?: typeof producePromotionReport;
  readonly readTemplate?: (path: string, maximum: number) => Uint8Array;
}

export interface PromotionReportRefresh {
  refresh(
    request: PromotionReportRefreshRequest,
  ): Promise<PromotionReportRefreshResult>;
}

function templateFailure(message: string): never {
  throw new Error(`template: ${message}`);
}

function templateString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0)
    templateFailure(`${label} must be a non-empty string`);
  return value;
}

interface LoadedTemplate {
  readonly config: Record<string, unknown>;
  readonly outputFile: string;
}

function parseTemplate(parsed: unknown): LoadedTemplate {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    templateFailure('producer template must be an object');
  const config = parsed as Record<string, unknown>;
  const outputFile = templateString(config.outputFile, 'outputFile');
  if (!isAbsolute(outputFile) || resolve(outputFile) !== outputFile)
    templateFailure('outputFile must be a canonical absolute path');
  const target = config.target;
  if (typeof target !== 'object' || target === null || Array.isArray(target))
    templateFailure('target must be an object');
  for (const label of [
    'repository',
    'candidateBranch',
    'baseBranch',
    'channel',
  ] as const)
    templateString(
      (target as Record<string, unknown>)[label],
      `target.${label}`,
    );
  return { config, outputFile };
}

function loadTemplate(
  path: string,
  readTemplate: (path: string, maximum: number) => Uint8Array,
): LoadedTemplate {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        readTemplate(path, MAX_TEMPLATE_BYTES),
      ),
    );
  } catch (error) {
    templateFailure(
      `producer template is unreadable: ${
        error instanceof Error ? error.message : 'unknown error'
      }`,
    );
  }
  return parseTemplate(parsed);
}

function protectedOutputDirectory(path: string): string {
  if (!isAbsolute(path) || resolve(path) !== path)
    throw new Error(
      'protected output directory must be canonical and absolute',
    );
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error('protected output directory must not be a symlink');
  if ((info.mode & 0o022) !== 0)
    throw new Error(
      'protected output directory must not be group/world writable',
    );
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid)
    throw new Error('protected output directory must be owned by the service');
  return path;
}

export function findCurrentExactPairReport(
  reports: readonly PromotionReportRecord[],
  candidateRevision: string,
  baseRevision: string,
  nowMs: number,
  target: Record<string, unknown>,
): PromotionReportRecord | null {
  let latest: PromotionReportRecord | null = null;
  for (const report of reports) {
    if (
      report.candidateRevision !== candidateRevision ||
      report.baseRevision !== baseRevision ||
      report.status !== 'current' ||
      report.expiresAtMs <= nowMs ||
      report.target.repository !== target.repository ||
      report.target.candidateBranch !== target.candidateBranch ||
      report.target.baseBranch !== target.baseBranch ||
      report.target.channel !== target.channel
    )
      continue;
    if (
      latest === null ||
      report.createdAtMs > latest.createdAtMs ||
      (report.createdAtMs === latest.createdAtMs &&
        report.reportId > latest.reportId)
    )
      latest = report;
  }
  return latest;
}

function blocked(
  reason: PromotionReportRefreshBlockedReason,
  message: string,
): PromotionReportRefreshResult {
  return { status: 'blocked', reason, message };
}

/** Map one producer/template failure to the honest refresh outcome. */
export function classifyPromotionReportRefreshFailure(error: unknown): {
  readonly reason: PromotionReportRefreshBlockedReason;
  readonly message: string;
} {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : 'unknown report refresh failure';
  if (message === 'output file already exists')
    return { reason: 'REPORT_EXISTS', message };
  if (message.includes('tooling-only'))
    return { reason: 'RESEARCH_REQUIRED', message };
  if (message.includes('OMP_EXECUTION_BLOCKED'))
    return { reason: 'PROVIDER_UNAVAILABLE', message };
  if (message.includes('coverage'))
    return { reason: 'COVERAGE_INCOMPLETE', message };
  if (error instanceof PromotionProducerError) {
    switch (error.code) {
      case 'COVERAGE_INCOMPLETE':
        return message.includes('tooling-only')
          ? { reason: 'RESEARCH_REQUIRED', message }
          : { reason: 'COVERAGE_INCOMPLETE', message };
      case 'OMP_EXECUTION_BLOCKED':
      case 'FAKE_PROVIDER_FOR_REAL_APPROVAL':
        return { reason: 'PROVIDER_UNAVAILABLE', message };
      default:
        return { reason: 'INPUT_UNAVAILABLE', message };
    }
  }
  if (
    message.includes('OMP_EXECUTION_BLOCKED') ||
    message.includes('attended production provider') ||
    message.includes('OMP review provider') ||
    message.includes('provider configuration')
  )
    return { reason: 'PROVIDER_UNAVAILABLE', message };
  return { reason: 'INPUT_UNAVAILABLE', message };
}

/**
 * Create one refresh for a protected producer template.
 *
 * The returned refresh is safe to share across concurrent detections; output
 * paths include a process-wide counter so two runs in the same millisecond do
 * not contend for one name, and the producer still opens the file exclusively.
 */
export function createPromotionReportRefresh(
  options: PromotionReportRefreshOptions,
  dependencies: PromotionReportRefreshDependencies = {},
): PromotionReportRefresh {
  if (
    options.template === undefined &&
    (typeof options.templatePath !== 'string' ||
      options.templatePath.length === 0)
  )
    throw new TypeError(
      'report refresh requires a producer template or template path',
    );
  if (!Number.isSafeInteger(options.reportTtlMs) || options.reportTtlMs <= 0)
    throw new TypeError('report refresh requires a positive report TTL');
  if (typeof options.listReports !== 'function')
    throw new TypeError('report refresh requires a report listing seam');
  const now = options.now ?? Date.now;
  const readTemplate = dependencies.readTemplate ?? readPromotionReportInput;
  const produce =
    options.produce ?? dependencies.produce ?? producePromotionReport;

  return {
    async refresh(request) {
      if (
        !FULL_COMMIT.test(request.candidateRevision) ||
        !FULL_COMMIT.test(request.baseRevision) ||
        request.candidateRevision === request.baseRevision
      )
        return blocked(
          'INPUT_UNAVAILABLE',
          'candidate and base must be distinct full 40-hex commits',
        );

      const nowMs = now();
      let template: LoadedTemplate;
      try {
        template =
          options.template === undefined
            ? loadTemplate(options.templatePath!, readTemplate)
            : parseTemplate(options.template);
      } catch (error) {
        return {
          status: 'blocked',
          ...classifyPromotionReportRefreshFailure(error),
        };
      }
      const target = template.config.target as Record<string, unknown>;
      const stored = findCurrentExactPairReport(
        options.listReports(),
        request.candidateRevision,
        request.baseRevision,
        nowMs,
        target,
      );
      if (stored) return { status: 'exists', reportId: stored.reportId };

      let outputDirectory: string;
      try {
        outputDirectory = protectedOutputDirectory(
          options.outputDirectory ?? dirname(template.outputFile),
        );
      } catch (error) {
        return blocked(
          'INPUT_UNAVAILABLE',
          classifyPromotionReportRefreshFailure(error).message,
        );
      }

      outputSequence += 1;
      const outputBase = basename(template.outputFile).replace(/\.json$/i, '');
      const outputFile = join(
        outputDirectory,
        `${outputBase}.${request.candidateRevision}.${request.baseRevision}.${nowMs}.${process.pid}.${outputSequence}.json`,
      );
      const createdAtIso = new Date(nowMs).toISOString();
      const expiresAtIso = new Date(nowMs + options.reportTtlMs).toISOString();
      const config: Record<string, unknown> = {
        ...template.config,
        expectedCandidateRevision: request.candidateRevision,
        expectedBaseRevision: request.baseRevision,
        createdAtIso,
        expiresAtIso,
        outputFile,
      };

      try {
        const { envelope, outputFile: written } = await produce(config);
        if (written !== outputFile)
          return blocked(
            'INPUT_UNAVAILABLE',
            'producer wrote an unexpected output file',
          );
        return {
          status: 'produced',
          reportId: envelope.report.reportId,
          outputFile,
          envelope,
          createdAtIso,
          expiresAtIso,
        };
      } catch (error) {
        const failure = classifyPromotionReportRefreshFailure(error);
        return { status: 'blocked', ...failure };
      }
    },
  };
}
