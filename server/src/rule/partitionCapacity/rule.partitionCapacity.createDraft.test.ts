import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryCreateDraftRepo,
  SCHEMA_VERSION,
  createDraftHandler,
  type ApiResult,
  type ApiSuccess,
  type CreateDraftDeps,
  type CreateDraftRequest,
} from './rule.partitionCapacity.createDraft.handler.js';

const DEFINITION_ID = '11111111-1111-4111-8111-111111111111';
const FIXED_NOW = '2024-05-06T07:08:09.123Z';

interface Harness {
  deps: CreateDraftDeps;
  repo: InMemoryCreateDraftRepo;
}

function createHarness(seedVersion = '7'): Harness {
  const repo = new InMemoryCreateDraftRepo([{ id: DEFINITION_ID, version: seedVersion }]);
  let sequence = 0;
  const newId = (): string => {
    sequence += 1;
    return `00000000-0000-4000-8000-${sequence.toString().padStart(12, '0')}`;
  };
  return { repo, deps: { repo, clock: () => new Date(FIXED_NOW), newId } };
}

function buildRequest(): CreateDraftRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-partition-capacity-0001',
    businessDate: '2024-05-06',
    reason: 'Pre-create monthly partitions for the capacity rollout window',
    payload: {
      parameterFamily: 'partitionCapacity',
      definition: { id: DEFINITION_ID, expectedVersion: '7' },
      profileAdoptionId: '22222222-2222-4222-8222-222222222222',
      engineManifestRevisionId: '33333333-3333-4333-8333-333333333333',
      parameters: {
        precreateDays: 30,
        hotRetentionMonths: 12,
        maximumActivePartitions: 64,
        planningMemoryBudgetMb: 512,
        missingPartition: 'block_and_alert',
        referencedHistoryHandling: 'retain_attached',
        maintenancePolicyRevision: {
          id: '44444444-4444-4444-8444-444444444444',
          expectedVersion: 3,
        },
      },
      scope: {
        legalEntityIds: ['55555555-5555-4555-8555-555555555555'],
        siteIds: ['66666666-6666-4666-8666-666666666666'],
      },
    },
  };
}

interface MutableDraft {
  schemaVersion: string;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    parameterFamily: string;
    definition: { id: string; expectedVersion: string };
    profileAdoptionId?: string;
    engineManifestRevisionId?: string;
    parameters: {
      precreateDays: number;
      hotRetentionMonths: number;
      maximumActivePartitions: number;
      planningMemoryBudgetMb: number;
      missingPartition: string;
      referencedHistoryHandling: string;
      maintenancePolicyRevision: { id: string; expectedVersion: number };
    };
    scope: { legalEntityIds: string[]; siteIds: string[] };
  };
}

function editableRequest(): MutableDraft {
  return JSON.parse(JSON.stringify(buildRequest())) as MutableDraft;
}

function expectSuccess(result: ApiResult): ApiSuccess {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  }
  return result;
}

describe('rule.partitionCapacity.createDraft', () => {
  it('creates a native rule draft and returns a completed receipt', async () => {
    const harness = createHarness();
    const result = expectSuccess(await createDraftHandler(buildRequest(), harness.deps));

    expect(result.value.status).toBe('completed');
    expect(result.value.receipt.commandCode).toBe(COMMAND_CODE);
    expect(result.value.receipt.idempotencyKey).toBe('idem-partition-capacity-0001');
    expect(result.value.receipt.replayed).toBe(false);
    expect(result.value.receipt.resultKind).toBe('native_rule_authored');
    expect(result.value.receipt.completedAt).toBe('2024-05-06T07:08:09.123000Z');
    expect(result.value.receipt.completedAt).toHaveLength(27);

    const objectTypes = result.value.receipt.affectedObjects.map((object) => object.objectType).sort();
    expect(objectTypes).toEqual(['business_rule_revision', 'rule_revision_control']);
    for (const object of result.value.receipt.affectedObjects) {
      expect(object.revisionRef.kind).toBe('cas');
      expect(object.objectId).toHaveLength(36);
    }

    expect(result.value.result.ruleVersion).toBe('8');
    expect(result.value.result.ruleRevisionId).toHaveLength(36);
    expect(harness.repo.peekVersion(DEFINITION_ID)).toBe('8');
  });

  it('rejects an out-of-range numeric parameter with INVALID_ARGUMENT', async () => {
    const harness = createHarness();
    const request = editableRequest();
    request.payload.parameters.precreateDays = 0;
    request.payload.parameters.maximumActivePartitions = 2.5;

    const result = await createDraftHandler(request, harness.deps);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    const issues = JSON.stringify(result.error.details);
    expect(issues).toContain('precreateDays');
    expect(issues).toContain('maximumActivePartitions');
    expect(harness.repo.peekVersion(DEFINITION_ID)).toBe('7');
  });

  it('rejects a malformed definition id and missing reason', async () => {
    const harness = createHarness();
    const badId = editableRequest();
    badId.payload.definition.id = 'not-a-uuid';
    const first = await createDraftHandler(badId, harness.deps);
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error.code).toBe('INVALID_ARGUMENT');
      expect(JSON.stringify(first.error.details)).toContain('payload.definition.id');
    }

    const missingReason = editableRequest();
    delete (missingReason as { reason?: string }).reason;
    const second = await createDraftHandler(missingReason, harness.deps);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('INVALID_ARGUMENT');
      expect(JSON.stringify(second.error.details)).toContain('reason');
    }
    expect(harness.repo.peekVersion(DEFINITION_ID)).toBe('7');
  });

  it('replays the same idempotency key without bumping the version twice', async () => {
    const harness = createHarness();
    const request = buildRequest();

    const first = expectSuccess(await createDraftHandler(request, harness.deps));
    const second = expectSuccess(await createDraftHandler(buildRequest(), harness.deps));

    expect(second.value.receipt.replayed).toBe(true);
    expect(second.value.receipt.receiptId).toBe(first.value.receipt.receiptId);
    expect(second.value.receipt.completedAt).toBe(first.value.receipt.completedAt);
    expect(second.value.result.ruleRevisionId).toBe(first.value.result.ruleRevisionId);
    expect(second.value.result.ruleVersion).toBe(first.value.result.ruleVersion);
    expect(harness.repo.peekVersion(DEFINITION_ID)).toBe('8');
  });

  it('rejects a reused idempotency key with a different payload', async () => {
    const harness = createHarness();
    expectSuccess(await createDraftHandler(buildRequest(), harness.deps));

    const conflicting = editableRequest();
    conflicting.reason = 'A different reason with the very same idempotency key';
    const result = await createDraftHandler(conflicting, harness.deps);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    }
    expect(harness.repo.peekVersion(DEFINITION_ID)).toBe('8');
  });

  it('reports VERSION_CONFLICT when expectedVersion is stale', async () => {
    const harness = createHarness('9');
    const result = await createDraftHandler(buildRequest(), harness.deps);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('VERSION_CONFLICT');
      expect(result.error.details?.['actualVersion']).toBe('9');
    }
    expect(harness.repo.peekVersion(DEFINITION_ID)).toBe('9');
  });

  it('reports NOT_FOUND for an unknown rule definition', async () => {
    const harness = createHarness();
    const request = editableRequest();
    request.payload.definition.id = '99999999-9999-4999-8999-999999999999';

    const result = await createDraftHandler(request, harness.deps);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
    expect(harness.repo.peekVersion(DEFINITION_ID)).toBe('7');
  });
});
