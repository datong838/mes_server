import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryQualityExemptionScopeDraftRepo,
  SCHEMA_VERSION,
  createCreateDraftHandler,
  formatMicroUtc,
  type CreateDraftRequest,
  type CreateDraftHandler,
} from './rule.qualityExemptionScope.createDraft.handler.js';

const DEFINITION_ID = 'a1b2c3d4-1111-4222-8333-444455556666';
const PROFILE_REVISION_ID = 'b1b2c3d4-1111-4222-8333-444455556666';
const ENGINE_MANIFEST_REVISION_ID = 'c1b2c3d4-1111-4222-8333-444455556666';
const UOM_ID = 'd1b2c3d4-1111-4222-8333-444455556666';
const FIXED_NOW = new Date('2024-05-06T01:02:03.456Z');
const FIXED_COMPLETED_AT = '2024-05-06T01:02:03.456000Z';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MICRO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function validRequest(): CreateDraftRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-quality-exemption-scope-0001',
    businessDate: '2024-05-06',
    reason: 'create draft of quality exemption scope rule',
    payload: {
      definition: { id: DEFINITION_ID, expectedVersion: '17' },
      profileRevisionId: PROFILE_REVISION_ID,
      engineManifestRevisionId: ENGINE_MANIFEST_REVISION_ID,
      ruleKind: 'quality_exemption_scope',
      parameters: {
        algorithm: 'mes.quality.exemption-scope.1',
        coverageMode: 'require_all_applicable_members',
        nonwaivableMode: 'deny_nonwaivable',
        allowedBasisModes: ['quality_set_scope', 'item_policy_scope'],
        allowedPurposes: ['production', 'specified_customer'],
        maxValiditySeconds: 604800,
        restoreLimitOnReversal: true,
        restoreCondition: 'actual_return_to_original_lot_balance_entity_uom_scope',
        maximumAuthorizedQuantity: { value: '12.500000', uomId: UOM_ID },
        independentApproval: 'required',
        parameterProfile: 'quality_exemption_scope.parameters.v2',
        issuedStockUseLifetime: 'until_consumed',
      },
    },
  };
}

function cloneRaw(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(validRequest())) as Record<string, unknown>;
}

function payloadOf(raw: Record<string, unknown>): Record<string, unknown> {
  return raw['payload'] as Record<string, unknown>;
}

function definitionOf(raw: Record<string, unknown>): Record<string, unknown> {
  return payloadOf(raw)['definition'] as Record<string, unknown>;
}

function parametersOf(raw: Record<string, unknown>): Record<string, unknown> {
  return payloadOf(raw)['parameters'] as Record<string, unknown>;
}

function fixedIdGenerator(): () => string {
  let seq = 0;
  return () => {
    seq += 1;
    return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  };
}

interface TestHarness {
  handler: CreateDraftHandler;
  repo: InMemoryQualityExemptionScopeDraftRepo;
}

function newHarness(): TestHarness {
  const repo = new InMemoryQualityExemptionScopeDraftRepo();
  const handler = createCreateDraftHandler({ repo, now: () => FIXED_NOW, newId: fixedIdGenerator() });
  return { handler, repo };
}

describe('rule.qualityExemptionScope.createDraft', () => {
  it('creates a quality exemption scope draft and returns a completed receipt', () => {
    const { handler, repo } = newHarness();

    const outcome = handler(validRequest());
    if (!outcome.ok) {
      throw new Error(`expected success, got ${outcome.error.code}: ${outcome.error.message}`);
    }

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body.status).toBe('completed');

    const { receipt, result } = outcome.body;
    expect(receipt.commandCode).toBe(COMMAND_CODE);
    expect(receipt.idempotencyKey).toBe('idem-quality-exemption-scope-0001');
    expect(receipt.replayed).toBe(false);
    expect(receipt.resultKind).toBe('quality_policy_draft');
    expect(receipt.completedAt).toBe(FIXED_COMPLETED_AT);
    expect(receipt.completedAt).toMatch(MICRO_TIMESTAMP_PATTERN);
    expect(receipt.receiptId).toMatch(UUID_PATTERN);

    expect(receipt.affectedObjects).toHaveLength(1);
    expect(receipt.affectedObjects[0]?.objectType).toBe('domain_draft');
    expect(receipt.affectedObjects[0]?.objectId).toBe(result.draftId);
    expect(receipt.affectedObjects[0]?.committedVersion).toBe('1');

    expect(result.ruleKind).toBe('quality_exemption_scope');
    expect(result.definitionId).toBe(DEFINITION_ID);
    expect(result.version).toBe('1');
    expect(result.draftId).toMatch(UUID_PATTERN);
    expect(result.draftRevisionId).toMatch(UUID_PATTERN);
    expect(result.schemaRevisionId).toMatch(UUID_PATTERN);
    expect(result.profileAdoptionId).toMatch(UUID_PATTERN);
    expect(result.contentDigest).toMatch(/^[0-9a-f]{64}$/);

    expect(repo.countDrafts()).toBe(1);
    expect(repo.findDraft(result.draftId)?.contentDigest).toBe(result.contentDigest);
  });

  it('rejects malformed requests with INVALID_ARGUMENT and a field path', () => {
    const cases: Array<{
      name: string;
      mutate: (raw: Record<string, unknown>) => void;
      path: string;
    }> = [
      {
        name: 'wrong schemaVersion',
        mutate: (raw) => {
          raw['schemaVersion'] = 'u21-quality-policy.2';
        },
        path: '$.schemaVersion',
      },
      {
        name: 'empty idempotencyKey',
        mutate: (raw) => {
          raw['idempotencyKey'] = '';
        },
        path: '$.idempotencyKey',
      },
      {
        name: 'impossible businessDate',
        mutate: (raw) => {
          raw['businessDate'] = '2024-02-31';
        },
        path: '$.businessDate',
      },
      {
        name: 'non-string reason',
        mutate: (raw) => {
          raw['reason'] = 42;
        },
        path: '$.reason',
      },
      {
        name: 'unknown root property',
        mutate: (raw) => {
          raw['unexpectedField'] = 'x';
        },
        path: '$.unexpectedField',
      },
      {
        name: 'non uuid definition id',
        mutate: (raw) => {
          definitionOf(raw)['id'] = 'not-a-uuid';
        },
        path: '$.payload.definition.id',
      },
      {
        name: 'expectedVersion with leading zero',
        mutate: (raw) => {
          definitionOf(raw)['expectedVersion'] = '007';
        },
        path: '$.payload.definition.expectedVersion',
      },
      {
        name: 'maxValiditySeconds below minimum',
        mutate: (raw) => {
          parametersOf(raw)['maxValiditySeconds'] = 0;
        },
        path: '$.payload.parameters.maxValiditySeconds',
      },
      {
        name: 'empty allowedBasisModes',
        mutate: (raw) => {
          parametersOf(raw)['allowedBasisModes'] = [];
        },
        path: '$.payload.parameters.allowedBasisModes',
      },
      {
        name: 'zero maximumAuthorizedQuantity',
        mutate: (raw) => {
          (parametersOf(raw)['maximumAuthorizedQuantity'] as Record<string, unknown>)['value'] =
            '0.000000';
        },
        path: '$.payload.parameters.maximumAuthorizedQuantity.value',
      },
    ];

    for (const testCase of cases) {
      const { handler, repo } = newHarness();
      const raw = cloneRaw();
      testCase.mutate(raw);

      const outcome = handler(raw);
      expect(outcome.ok, testCase.name).toBe(false);
      if (outcome.ok) {
        continue;
      }
      expect(outcome.httpStatus, testCase.name).toBe(400);
      expect(outcome.error.code, testCase.name).toBe('INVALID_ARGUMENT');
      expect(outcome.error.path, testCase.name).toBe(testCase.path);
      expect(repo.countDrafts(), testCase.name).toBe(0);
    }
  });

  it('replays the original receipt when the same idempotencyKey is submitted again', () => {
    const { handler, repo } = newHarness();
    const request = validRequest();

    const first = handler(request);
    if (!first.ok) {
      throw new Error(`expected first call to succeed, got ${first.error.code}`);
    }

    const second = handler(JSON.parse(JSON.stringify(request)) as unknown);
    if (!second.ok) {
      throw new Error(`expected replay to succeed, got ${second.error.code}`);
    }

    expect(second.body.receipt.replayed).toBe(true);
    expect(second.body.receipt.receiptId).toBe(first.body.receipt.receiptId);
    expect(second.body.receipt.completedAt).toBe(first.body.receipt.completedAt);
    expect(second.body.result.draftId).toBe(first.body.result.draftId);
    expect(second.body.result.contentDigest).toBe(first.body.result.contentDigest);
    expect(repo.countDrafts()).toBe(1);
  });

  it('rejects reuse of an idempotencyKey with a different request body', () => {
    const { handler, repo } = newHarness();

    const first = handler(validRequest());
    expect(first.ok).toBe(true);

    const conflicting = cloneRaw();
    conflicting['reason'] = 'a completely different reason';

    const outcome = handler(conflicting);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) {
      return;
    }
    expect(outcome.httpStatus).toBe(409);
    expect(outcome.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(outcome.error.path).toBe('idempotencyKey');
    expect(repo.countDrafts()).toBe(1);
  });

  it('produces a stable content digest regardless of property order', () => {
    const base = validRequest();
    const reordered = {
      payload: {
        parameters: base.payload.parameters,
        ruleKind: base.payload.ruleKind,
        engineManifestRevisionId: base.payload.engineManifestRevisionId,
        profileRevisionId: base.payload.profileRevisionId,
        definition: base.payload.definition,
      },
      reason: base.reason,
      businessDate: base.businessDate,
      idempotencyKey: base.idempotencyKey,
      schemaVersion: base.schemaVersion,
    };

    const firstHarness = newHarness();
    const secondHarness = newHarness();

    const first = firstHarness.handler(base);
    const second = secondHarness.handler(reordered);
    if (!first.ok || !second.ok) {
      throw new Error('expected both submissions to succeed');
    }

    expect(second.body.result.contentDigest).toBe(first.body.result.contentDigest);
    expect(second.body.result.draftId).toBe(first.body.result.draftId);
  });

  it('formats completedAt with microsecond precision (6 fractional digits)', () => {
    expect(formatMicroUtc(new Date('2024-05-06T01:02:03.456Z'))).toBe(FIXED_COMPLETED_AT);
    expect(formatMicroUtc(new Date('1999-12-31T23:59:59.000Z'))).toBe(
      '1999-12-31T23:59:59.000000Z',
    );
    expect(formatMicroUtc(new Date('2024-05-06T01:02:03.456Z'))).toMatch(MICRO_TIMESTAMP_PATTERN);
  });
});
