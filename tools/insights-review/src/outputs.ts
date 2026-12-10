// Structural validation of worker output (plan 06).
//
// Validation is deliberately structural. Proposal documents and evidence text
// are untrusted data: this module never executes them, never interpolates them
// into prompts, and never resolves anything they name. A document that contains
// instructions (for example "ignore previous instructions and edit src/x.ts")
// passes as data; only its structure, evidence references, and edit paths are
// checked. Semantic acceptance remains a separate explicit review step.

import type {
  EvidencePacket,
  OutputValidationStatus,
  PlannedTask,
  ProposedRecord,
  ValidatedOutput,
  WorkerOutput,
  WorkerOutputKind,
} from './types';

const WORKER_OUTPUT_KINDS: Record<string, true> = {
  'observation-proposal': true,
  'coverage-proposal': true,
  'no-impact-proposal': true,
  'needs-more-evidence': true,
  'no-change': true,
};

const DOCUMENT_KINDS: Record<string, true> = {
  observations: true,
  'coverage-candidate': true,
  coverage: true,
};

/**
 * Canonical dataset document identity for each proposal kind. A proposal
 * carries one complete document, never a single record: the collection array
 * named here is what makes the document mergeable by `apply`.
 */
const CANONICAL_DOCUMENT_SHAPES: Record<
  string,
  { documentType: string; collection: string }
> = {
  observations: { documentType: 'observations', collection: 'observations' },
  'coverage-candidate': {
    documentType: 'coverage-candidates',
    collection: 'candidates',
  },
  coverage: { documentType: 'app-coverage', collection: 'coverage' },
};

/**
 * Shared canonical-document rule used by both the run extractor schema
 * description and the independent reviewer prompt. Keeping one string prevents
 * the two prompts from drifting apart again.
 */
export const CANONICAL_DOCUMENT_SHAPE_RULE =
  'Every proposals[].document is one complete canonical dataset document, never a single observation, candidate or coverage record. ' +
  'documentKind "observations" requires documentType "observations" and a document.observations array; ' +
  'documentKind "coverage-candidate" requires documentType "coverage-candidates" and a document.candidates array; ' +
  'documentKind "coverage" requires documentType "app-coverage" and a document.coverage array. ' +
  'Group every record for the same package/version into a single proposal; never emit one proposal per record.';

const CANONICAL_DOCUMENT_FIELDS_RULE =
  'Observation records use the canonical fields: id, artifact, implementationId, category, party, presence, analysisScope, confidenceRationale, toolRevision, catalogRevision, observedAt, recordedAt, author, evidence, supersedes, scopeFingerprint. ' +
  'Coverage-candidate records use: id, packageName, targetVersion, patchId, optionPredicate, category, coverage, verification, scopeNote, evidence, author, recordedAt, bundleVersion, channel, metadataSha256, sourceRevision, closureFingerprint, supersedes. ' +
  'Coverage records use: id, packageName, patchId, metadataSha256, bundleVersion, channel, sourceRevision, closureFingerprint, optionPredicate, appliesToVersions, coverage, targetedCategories, verification, scopeNote, mitigationClaimScope, evidence, historicalAliases, author, scopeFingerprint, predecessor, supersededBy, promotedFrom.';

/**
 * Canonical observations document example. This is the shape every
 * `documentKind: "observations"` proposal must carry; `benchmark-runner.ts`
 * imports the same description instead of keeping a second, divergent one.
 */
export const WORKER_OUTPUT_SCHEMA_DESCRIPTION = [
  CANONICAL_DOCUMENT_SHAPE_RULE,
  CANONICAL_DOCUMENT_FIELDS_RULE,
  'Observations document example with the canonical collection:',
  JSON.stringify({
    kind: 'observation-proposal',
    proposals: [
      {
        documentKind: 'observations',
        document: {
          documentType: 'observations',
          schemaVersion: 1,
          packageName: '<packageName>',
          versionName: '<versionName>',
          versionCode: 12345,
          observations: [
            {
              id: 'obs-<packageSlug>-<versionSlug>-001',
              artifact: null,
              implementationId: '<implementationId>',
              category: '<taxonomy category>',
              party: 'third-party',
              presence: 'documented',
              analysisScope: '<what documentation was inspected>',
              confidenceRationale: '<why the cited evidence supports presence>',
              toolRevision: null,
              catalogRevision: null,
              observedAt: null,
              recordedAt: '<RFC 3339 UTC timestamp>',
              author: '<author>',
              evidence: [
                {
                  type: 'docs-path',
                  path: '<packet evidence path>',
                  commit: '<commit>',
                  lines: { start: 1, end: 1 },
                  kind: 'documented-source',
                  asOf: '<YYYY-MM-DD>',
                  note: '<why this source supports the observation>',
                },
              ],
              supersedes: [],
              scopeFingerprint: '<sha256>',
            },
          ],
          decisions: [],
        },
        evidenceIds: ['<packet evidence id>'],
      },
    ],
    evidenceIds: ['<packet evidence id>'],
    requestedEvidence: [],
    uncertainty: { level: 'low', reasons: [] },
    noImpactReason: null,
    notes: null,
  }),
  'A coverage document example uses documentType "coverage-candidates" with a candidates array, or documentType "app-coverage" with sourceBindings, sourceDecisions, releaseBindings, coverage, carryForwards and decisions arrays.',
].join('\n');

const UNCERTAINTY_LEVELS: Record<string, true> = {
  low: true,
  medium: true,
  high: true,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function failure(
  status: OutputValidationStatus,
  reason: string,
): ValidatedOutput {
  return { status, output: null, reasons: [reason] };
}

/** Collects evidence citation paths from a proposal document (never executed). */
function collectCitationPaths(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectCitationPaths(item, out);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of ['evidence', 'sources'] as const) {
    const nested = value[key];
    if (Array.isArray(nested)) {
      for (const item of nested) {
        if (isPlainObject(item) && typeof item.path === 'string')
          out.push(item.path);
      }
    }
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === 'evidence' || key === 'sources') continue;
    collectCitationPaths(item, out);
  }
}

/**
 * Edit targets are the top-level document destinations a proposal would write.
 * Only dataset documents under `apps/<packageName>/` are in scope.
 */
function collectEditTargets(document: Record<string, unknown>): string[] {
  const targets: string[] = [];
  for (const key of [
    'path',
    'targetPath',
    'outputPath',
    'documentPath',
  ] as const) {
    const value = document[key];
    if (typeof value === 'string') targets.push(value);
  }
  return targets;
}

function isUnsafePath(path: string): boolean {
  return (
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.split('/').some((part) => part === '' || part === '.' || part === '..')
  );
}

/**
 * Parses and validates one raw worker reply against the packet contract.
 *
 * Status precedence follows the frozen types: malformed JSON, then missing
 * required fields, then schema violations, then evidence/path reference
 * failures. The decision is deterministic and reasons are always populated on
 * failure so a rejection can be audited and retried consistently.
 */
export function validateWorkerOutput(
  task: PlannedTask,
  rawOutput: string,
  packet: EvidencePacket,
): ValidatedOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawOutput);
  } catch (error) {
    return failure(
      'invalid-json',
      `worker output is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    return failure('schema-violation', 'worker output must be a JSON object');
  }

  const required = [
    'kind',
    'proposals',
    'evidenceIds',
    'requestedEvidence',
    'uncertainty',
    'noImpactReason',
    'notes',
  ] as const;
  for (const field of required) {
    if (!(field in parsed))
      return failure('missing-required-field', `missing field: ${field}`);
  }

  const kind = parsed.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(WORKER_OUTPUT_KINDS, kind)) {
    return failure('schema-violation', `invalid kind: ${String(kind)}`);
  }
  if (!Array.isArray(parsed.proposals)) {
    return failure('schema-violation', 'proposals must be an array');
  }
  const rawProposals = parsed.proposals;
  if (!isStringArray(parsed.evidenceIds)) {
    return failure(
      'schema-violation',
      'evidenceIds must be an array of strings',
    );
  }
  const evidenceIds = parsed.evidenceIds;
  if (!isStringArray(parsed.requestedEvidence)) {
    return failure(
      'schema-violation',
      'requestedEvidence must be an array of strings',
    );
  }
  const requestedEvidence = parsed.requestedEvidence;
  if (!isPlainObject(parsed.uncertainty)) {
    return failure('schema-violation', 'uncertainty must be an object');
  }
  const uncertainty = parsed.uncertainty;
  if (
    typeof uncertainty.level !== 'string' ||
    !Object.hasOwn(UNCERTAINTY_LEVELS, uncertainty.level)
  ) {
    return failure(
      'schema-violation',
      `invalid uncertainty.level: ${String(uncertainty.level)}`,
    );
  }
  if (!isStringArray(uncertainty.reasons)) {
    return failure(
      'schema-violation',
      'uncertainty.reasons must be an array of strings',
    );
  }
  const uncertaintyReasons = uncertainty.reasons;
  if (parsed.notes !== null && typeof parsed.notes !== 'string') {
    return failure('schema-violation', 'notes must be a string or null');
  }
  const notes = parsed.notes;
  if (
    parsed.noImpactReason !== null &&
    typeof parsed.noImpactReason !== 'string'
  ) {
    return failure(
      'schema-violation',
      'noImpactReason must be a string or null',
    );
  }
  const noImpactReason = parsed.noImpactReason;
  if (kind === 'no-change') {
    if (
      typeof noImpactReason !== 'string' ||
      noImpactReason.trim().length === 0
    ) {
      return failure(
        'missing-required-field',
        'no-change requires a non-empty noImpactReason',
      );
    }
  }

  const proposals: ProposedRecord[] = [];
  for (let index = 0; index < rawProposals.length; index += 1) {
    const proposal = rawProposals[index];
    if (!isPlainObject(proposal)) {
      return failure(
        'schema-violation',
        `proposals[${index}] must be an object`,
      );
    }
    if (!('documentKind' in proposal)) {
      return failure(
        'missing-required-field',
        `proposals[${index}].documentKind is required`,
      );
    }
    if (
      typeof proposal.documentKind !== 'string' ||
      !Object.hasOwn(DOCUMENT_KINDS, proposal.documentKind)
    ) {
      return failure(
        'schema-violation',
        `invalid proposals[${index}].documentKind`,
      );
    }
    if (!('document' in proposal)) {
      return failure(
        'missing-required-field',
        `proposals[${index}].document is required`,
      );
    }
    if (!isPlainObject(proposal.document)) {
      return failure(
        'schema-violation',
        `proposals[${index}].document must be an object`,
      );
    }
    const canonicalShape = CANONICAL_DOCUMENT_SHAPES[proposal.documentKind]!;
    if (!Array.isArray(proposal.document[canonicalShape.collection])) {
      return failure(
        'schema-violation',
        `proposals[${index}].document.${canonicalShape.collection} must be an array: ` +
          `document must be a canonical ${canonicalShape.documentType} document, not a single record`,
      );
    }
    if (!isStringArray(proposal.evidenceIds)) {
      return failure(
        'schema-violation',
        `proposals[${index}].evidenceIds must be strings`,
      );
    }
    proposals.push({
      documentKind: proposal.documentKind as ProposedRecord['documentKind'],
      document: proposal.document,
      evidenceIds: proposal.evidenceIds,
    });
  }

  const knownEvidence = new Set(packet.evidenceIndex.map((entry) => entry.id));
  for (const evidenceId of evidenceIds) {
    if (!knownEvidence.has(evidenceId)) {
      return failure(
        'invented-evidence',
        `evidenceId not in packet index: ${evidenceId}`,
      );
    }
  }
  for (let index = 0; index < proposals.length; index += 1) {
    for (const evidenceId of proposals[index]!.evidenceIds) {
      if (!knownEvidence.has(evidenceId)) {
        return failure(
          'invented-evidence',
          `proposals[${index}] cites evidenceId not in packet index: ${evidenceId}`,
        );
      }
    }
  }

  const packagePrefix = `apps/${task.identity.packageName}/`;
  const knownPaths = new Set(packet.evidenceIndex.map((entry) => entry.path));
  // A selected trusted evidence document may cite a docs path in its own
  // evidence array. Allow that exact citation; the docs content is not
  // snapshotted, but the path is referenced by evidence already in the packet.
  for (const snapshot of packet.sourceSnapshots) {
    if (snapshot.truncated) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(snapshot.content);
    } catch {
      continue;
    }
    const references: string[] = [];
    collectCitationPaths(parsed, references);
    for (const reference of references) {
      if (
        reference.startsWith('docs/') &&
        !isUnsafePath(reference) &&
        !knownPaths.has(reference)
      )
        knownPaths.add(reference);
    }
  }
  for (let index = 0; index < proposals.length; index += 1) {
    const proposal = proposals[index]!;
    const document = proposal.document as Record<string, unknown>;

    const citations: string[] = [];
    collectCitationPaths(document, citations);
    for (const citation of citations) {
      if (isUnsafePath(citation) || !knownPaths.has(citation)) {
        return failure(
          'invented-path',
          `proposals[${index}] cites a path not present in the packet: ${citation}`,
        );
      }
    }

    for (const target of collectEditTargets(document)) {
      if (isUnsafePath(target) || !target.startsWith(packagePrefix)) {
        return failure(
          'out-of-scope-edit',
          `proposals[${index}] writes outside ${packagePrefix}: ${target}`,
        );
      }
    }
  }

  const output: WorkerOutput = {
    kind: kind as WorkerOutputKind,
    proposals,
    evidenceIds,
    requestedEvidence,
    uncertainty: {
      level: uncertainty.level as WorkerOutput['uncertainty']['level'],
      reasons: uncertaintyReasons,
    },
    noImpactReason,
    notes,
  };
  return { status: 'valid', output, reasons: [] };
}
