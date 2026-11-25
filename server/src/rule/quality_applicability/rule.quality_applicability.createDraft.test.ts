import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryRuleStore,
  createCreateDraftHandler,
  formatTimestamp,
  validateCreateDraftRequest,
  type CreateDraftResponse,
  type Result,
} from './rule.quality_applicability.createDraft.handler.js';

const DEFINITION_ID = '11111111-1111-4111-8111-111111111111';
const SITE_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_SITE_ID = '55555555-5555-4555-8555-555555555555';
const FIXED_NOW = new Date('2025-03-04T08:09:10.123Z');

type JsonObject = Record<string, unknown>;

function buildRequest(): JsonObject {
  return {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey: 'idem-quality-applicability-001',
    businessDate: '2025-03-04',
    reason: 'draft quality applicability policy',
    payload: {
      parameterFamily: 'quality_applicability',
      definition: { id: DEFINITION_ID, expectedVersion: '7' },
      profileAdoptionId: '22222222-2222-4222-8222-222222222222',
      engineManifestRevisionId: '33333333-3333-4333-8333-333333333333',
      parameters: {
        schemaVersion: 'quality.applicability-policy.1',
        unmatched: 'conflict',
        rules: [
          {
            ruleKey: 'national-site-applicability',
            standardOrigins: ['national', 'customer'],
            whenAll: [{ field: 'siteId', operator: 'eq', values: [SITE_ID] }],
            applicable: true,
            priority: 10,
            mandatory: true,
          },
          {
            ruleKey: 'partner-multi-applicability',
            standardOrigins: ['industry'],
            whenAll: [{ field: 'partnerId', operator: 'in', values: [SITE_ID, OTHER_SITE_ID] }],
            applicable: false,
            priority: 0,
            mandatory: false,
          },
        ],
      },
    },
  };
}

function makeHarness(seedVersion = '7') {
  const store = new InMemoryRuleStore();
  store.seedDefinition(DEFINITION_ID, seedVersion);
  let counter = 0;
  const handler = createCreateDraftHandler({
    store,
    now: () => FIXED_NOW,
    newId: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  });
  return { store, handler };
}

function unwrap(result: Result<CreateDraftResponse>): CreateDraftResponse {
  if (!result.ok) {
    throw new Error(`expected success, received ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

describe('rule.quality_applicability.createDraft', () => {
  it('creates a draft revision and advances the CAS version', async () => {
    const { store, handler } = makeHarness('7');

    const response = unwrap(await handler(buildRequest()));

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-quality-applicability-001');
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe(formatTimestamp(FIXED_NOW));
    expect(response.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

    expect(response.receipt.affectedObjects).toHaveLength(2);
    expect(response.receipt.affectedObjects.map((item) => item.objectType).sort()).toEqual([
      'business_rule_revision',
      'rule_revision_control',
    ]);
    expect(
      response.receipt.affectedObjects.every(
        (item) => item.revisionRef.kind === 'cas' && item.revisionRef.committedVersion === '8',
      ),
    ).toBe(true);

    expect(response.result.ruleVersion).toBe('8');
    expect(await store.getDefinitionVersion(DEFINITION_ID)).toBe('8');
  });

  it('rejects malformed requests with INVALID_ARGUMENT', async () => {
    const { store, handler } = makeHarness('7');
    const base = buildRequest();
    const payload = base.payload as JsonObject;
    const parameters = payload.parameters as JsonObject;
    const rules = parameters.rules as JsonObject[];
    const firstRule = rules[0] as JsonObject;

    const missingReason: JsonObject = { ...base };
    delete missingReason.reason;

    const unknownProperty: JsonObject = { ...base, unexpected: true };

    const badDefinition: JsonObject = {
      ...base,
      payload: { ...payload, definition: { id: 'not-a-uuid', expectedVersion: '7' } },
    };

    const eqWithTwoValues: JsonObject = {
      ...base,
      payload: {
        ...payload,
        parameters: {
          ...parameters,
          rules: [
            {
              ...firstRule,
              whenAll: [{ field: 'siteId', operator: 'eq', values: [SITE_ID, OTHER_SITE_ID] }],
            },
          ],
        },
      },
    };

    for (const request of [missingReason, unknownProperty, badDefinition, eqWithTwoValues]) {
      const result = await handler(request);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('INVALID_ARGUMENT');
        expect(Array.isArray(result.error.details)).toBe(true);
      }
    }

    expect(await store.getDefinitionVersion(DEFINITION_ID)).toBe('7');
  });

  it('replays the same idempotency key without writing twice', async () => {
    const { store, handler } = makeHarness('7');

    const first = unwrap(await handler(buildRequest()));
    const second = unwrap(await handler(buildRequest()));

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result.ruleRevisionId).toBe(first.result.ruleRevisionId);
    expect(second.result.ruleVersion).toBe(first.result.ruleVersion);
    expect(await store.getDefinitionVersion(DEFINITION_ID)).toBe('8');
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const { handler } = makeHarness('7');

    unwrap(await handler(buildRequest()));

    const changed: JsonObject = { ...buildRequest(), reason: 'a different reason' };
    const second = await handler(changed);

    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('returns NOT_FOUND when the target definition is unknown', async () => {
    const store = new InMemoryRuleStore();
    const handler = createCreateDraftHandler({ store, now: () => FIXED_NOW });

    const result = await handler(buildRequest());

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('returns VERSION_CONFLICT for stale and exhausted versions', async () => {
    const stale = makeHarness('9');
    const staleResult = await stale.handler(buildRequest());
    expect(staleResult.ok).toBe(false);
    if (!staleResult.ok) {
      expect(staleResult.error.code).toBe('VERSION_CONFLICT');
    }
    expect(await stale.store.getDefinitionVersion(DEFINITION_ID)).toBe('9');

    const exhausted = makeHarness('9223372036854775807');
    const exhaustedResult = await exhausted.handler(buildRequest());
    expect(exhaustedResult.ok).toBe(false);
    if (!exhaustedResult.ok) {
      expect(exhaustedResult.error.code).toBe('VERSION_CONFLICT');
    }
  });

  it('validateCreateDraftRequest reports unexpected properties', () => {
    const result = validateCreateDraftRequest({ ...buildRequest(), unexpected: true });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
      expect(Array.isArray(result.error.details)).toBe(true);
      const details = result.error.details as Array<{ path: string; message: string }>;
      expect(details.some((issue) => issue.path === '/unexpected')).toBe(true);
    }
  });
});
