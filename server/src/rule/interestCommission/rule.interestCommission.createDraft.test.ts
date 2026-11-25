import { describe, expect, it } from 'vitest';

import {
  InMemoryCreateDraftRepo,
  createInterestCommissionDraftHandler,
} from './rule.interestCommission.createDraft.handler.js';
import type {
  CreateDraftError,
  CreateDraftOutcome,
  CreateDraftResponse,
} from './rule.interestCommission.createDraft.handler.js';

const RULE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_RULE_ID = '99999999-9999-4999-8999-999999999999';
const CONTROL_ID = '22222222-2222-4222-8222-222222222222';
const ROUNDING_ID = '33333333-3333-4333-8333-333333333333';
const PROFILE_ID = '44444444-4444-4444-8444-444444444444';
const MANIFEST_ID = '55555555-5555-4555-8555-555555555555';
const FIXED_NOW = new Date('2025-02-03T04:05:06.789Z');
const COMPLETED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

interface TestRequest {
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
      calculationKind: string;
      interest?: Record<string, unknown>;
      commission?: { basis: string; tiers: Array<Record<string, unknown>> };
    };
  };
}

function uuidFactory(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    const suffix = counter.toString(16).padStart(12, '0');
    return `00000000-0000-4000-8000-${suffix}`;
  };
}

function baseRequest(): TestRequest {
  return {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey: 'idem-0001',
    businessDate: '2025-01-31',
    reason: 'author interest/commission native rule draft for 2025 Q1',
    payload: {
      parameterFamily: 'interestCommission',
      definition: { id: RULE_ID, expectedVersion: '7' },
      profileAdoptionId: PROFILE_ID,
      engineManifestRevisionId: MANIFEST_ID,
      parameters: {
        calculationKind: 'interest',
        interest: {
          dayBasis: '365',
          annualRate: '4.350000',
          graceDays: 3,
          settlementDayIncluded: true,
          roundingPolicyRevision: { id: ROUNDING_ID, expectedVersion: 2 },
        },
      },
    },
  };
}

function commissionRequest(): TestRequest {
  const request = baseRequest();
  request.idempotencyKey = 'idem-0002';
  request.payload.parameters = {
    calculationKind: 'commission',
    commission: {
      basis: 'shipment',
      tiers: [
        { fromAmount: '0.000000', toAmount: '100000.000000', rate: '0.015000' },
        { fromAmount: '100000.000001', rate: '0.010000' },
      ],
    },
  };
  return request;
}

function setup(overrides: { version?: string; seedRuleId?: string } = {}) {
  const version = overrides.version ?? '7';
  const seedRuleId = overrides.seedRuleId ?? RULE_ID;
  const repo = new InMemoryCreateDraftRepo([
    { ruleId: seedRuleId, controlObjectId: CONTROL_ID, version },
  ]);
  const handler = createInterestCommissionDraftHandler({
    repo,
    clock: () => FIXED_NOW,
    newId: uuidFactory(),
  });
  return { repo, handler };
}

function expectOk(outcome: CreateDraftOutcome): CreateDraftResponse {
  if (!outcome.ok) {
    throw new Error(`expected success but got ${outcome.error.code}: ${outcome.error.message}`);
  }
  return outcome.response;
}

function expectError(outcome: CreateDraftOutcome): CreateDraftError {
  if (outcome.ok) {
    throw new Error('expected failure but handler succeeded');
  }
  return outcome.error;
}

describe('rule.interestCommission.createDraft', () => {
  it('commits an interest draft and returns a completed receipt with two affected objects', async () => {
    const { handler, repo } = setup();

    const response = expectOk(await handler(baseRequest()));

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('rule.interestCommission.createDraft');
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-02-03T04:05:06.789000Z');
    expect(response.receipt.completedAt).toMatch(COMPLETED_AT_PATTERN);

    expect(response.receipt.affectedObjects).toHaveLength(2);
    const revision = response.receipt.affectedObjects.find(
      (item) => item.objectType === 'business_rule_revision',
    );
    const control = response.receipt.affectedObjects.find(
      (item) => item.objectType === 'rule_revision_control',
    );
    expect(revision).toBeDefined();
    expect(control).toBeDefined();
    expect(revision?.objectId).toBe(response.result.ruleRevisionId);
    expect(revision?.revisionRef.kind).toBe('cas');
    expect(control?.objectId).toBe(CONTROL_ID);
    expect(control?.revisionRef.committedVersion).toBe('8');

    expect(response.result.ruleVersion).toBe('8');
    expect(response.result.ruleRevisionId).toMatch(/^[0-9a-f-]{36}$/);

    const stored = await repo.getRuleControl(RULE_ID);
    expect(stored?.version).toBe('8');
  });

  it('is idempotent: replaying the same idempotencyKey returns the stored receipt with replayed=true', async () => {
    const { handler, repo } = setup();

    const first = expectOk(await handler(baseRequest()));
    const second = expectOk(await handler(baseRequest()));

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result).toEqual(first.result);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);

    const stored = await repo.getRuleControl(RULE_ID);
    expect(stored?.version).toBe('8');
  });

  it('rejects a reused idempotencyKey carrying a different body with IDEMPOTENCY_CONFLICT', async () => {
    const { handler } = setup();
    expectOk(await handler(baseRequest()));

    const conflicting = baseRequest();
    conflicting.reason = 'a completely different justification text';

    const error = expectError(await handler(conflicting));
    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.message).toContain('idem-0001');
  });

  it('rejects malformed requests with INVALID_ARGUMENT and lists the offending paths', async () => {
    const { handler, repo } = setup();

    const notAnObject = expectError(await handler('not-an-object'));
    expect(notAnObject.code).toBe('INVALID_ARGUMENT');
    expect(notAnObject.details?.length).toBeGreaterThan(0);

    const missingSchemaVersion = baseRequest() as unknown as Record<string, unknown>;
    delete missingSchemaVersion.schemaVersion;
    const missing = expectError(await handler(missingSchemaVersion));
    expect(missing.code).toBe('INVALID_ARGUMENT');
    expect(missing.details ?? []).toContain('$.schemaVersion: must equal "u21-native-rule-authoring.2"');

    const badDate = baseRequest();
    badDate.businessDate = '2025-02-30';
    const dateError = expectError(await handler(badDate));
    expect((dateError.details ?? []).some((item) => item.startsWith('$.businessDate'))).toBe(true);

    const badVersion = baseRequest();
    badVersion.payload.definition.expectedVersion = '0';
    const versionError = expectError(await handler(badVersion));
    expect(versionError.code).toBe('INVALID_ARGUMENT');
    expect(
      (versionError.details ?? []).some((item) => item.startsWith('$.payload.definition.expectedVersion')),
    ).toBe(true);

    const extraProperty = { ...baseRequest(), unexpected: true };
    const extraError = expectError(await handler(extraProperty));
    expect((extraError.details ?? []).some((item) => item.includes('unexpected'))).toBe(true);

    const stored = await repo.getRuleControl(RULE_ID);
    expect(stored?.version).toBe('7');
  });

  it('rejects a stale expectedVersion with VERSION_CONFLICT and keeps the control version untouched', async () => {
    const { handler, repo } = setup({ version: '6' });

    const error = expectError(await handler(baseRequest()));
    expect(error.code).toBe('VERSION_CONFLICT');

    const stored = await repo.getRuleControl(RULE_ID);
    expect(stored?.version).toBe('6');
  });

  it('reports NOT_FOUND when the rule revision control record does not exist', async () => {
    const { handler } = setup({ seedRuleId: OTHER_RULE_ID });

    const error = expectError(await handler(baseRequest()));
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toContain(RULE_ID);
  });

  it('accepts a commission parameter family with ordered tiers', async () => {
    const { handler } = setup();

    const response = expectOk(await handler(commissionRequest()));

    expect(response.status).toBe('completed');
    expect(response.result.ruleVersion).toBe('8');
    const control = response.receipt.affectedObjects.find(
      (item) => item.objectType === 'rule_revision_control',
    );
    expect(control?.objectId).toBe(CONTROL_ID);
    expect(control?.revisionRef.committedVersion).toBe('8');
  });

  it('rejects commission parameters with an empty tier list', async () => {
    const { handler } = setup();
    const request = commissionRequest();
    const commission = request.payload.parameters.commission;
    if (commission === undefined) {
      throw new Error('fixture is missing the commission block');
    }
    commission.tiers = [];

    const error = expectError(await handler(request));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(
      (error.details ?? []).some((item) => item.startsWith('$.payload.parameters.commission.tiers')),
    ).toBe(true);
  });

  it('rejects interest parameters that omit the day basis', async () => {
    const { handler } = setup();
    const request = baseRequest();
    const interest = request.payload.parameters.interest;
    if (interest === undefined) {
      throw new Error('fixture is missing the interest block');
    }
    delete interest.dayBasis;

    const error = expectError(await handler(request));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details ?? []).toContain(
      '$.payload.parameters.interest.dayBasis: must be one of "360","365","actual_year"',
    );
  });
});
