import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  InMemoryDraftStore,
  createCreateDraftHandler,
} from './rule.route_required.createDraft.handler.js';

const LEGAL_ENTITY_ID = '11111111-1111-4111-8111-111111111111';
const SITE_ID = '22222222-2222-4222-8222-222222222222';
const RULE_ID = '33333333-3333-4333-8333-333333333333';
const PROFILE_ID = '44444444-4444-4444-8444-444444444444';
const MANIFEST_ID = '55555555-5555-4555-8555-555555555555';

function uuidFromSequence(sequence: number): string {
  return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
}

function makeRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey: 'idem-route-required-1',
    businessDate: '2026-02-01',
    reason: 'author route required policy draft',
    payload: {
      parameterFamily: 'route_required',
      definition: { id: RULE_ID, expectedVersion: '7' },
      profileAdoptionId: PROFILE_ID,
      engineManifestRevisionId: MANIFEST_ID,
      parameters: {
        schemaVersion: 'route.required-policy.1',
        scopeKind: 'route_step',
        defaultMode: 'inherit_definition',
        optionalOverride: 'forbid',
        extraDefinitions: 'reject',
      },
      scope: {
        legalEntityIds: [LEGAL_ENTITY_ID],
        siteIds: [SITE_ID],
        itemIds: [],
        partnerIds: [],
        specRevisionIds: [],
        operationTypeIds: [],
      },
    },
  };
}

describe('rule.route_required.createDraft handler', () => {
  it('creates a draft and returns a completed receipt with both affected objects', () => {
    const handler = createCreateDraftHandler({
      now: () => new Date('2026-02-01T10:00:00.000Z'),
      newId: (() => {
        let next = 0;
        return () => {
          next += 1;
          return uuidFromSequence(next);
        };
      })(),
    });

    const result = handler(makeRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.value.status).toBe('completed');
    expect(result.value.receipt.commandCode).toBe(COMMAND_CODE);
    expect(result.value.receipt.idempotencyKey).toBe('idem-route-required-1');
    expect(result.value.receipt.resultKind).toBe('native_rule_authored');
    expect(result.value.receipt.replayed).toBe(false);
    expect(result.value.receipt.completedAt).toBe('2026-02-01T10:00:00.000000Z');
    expect(result.value.receipt.affectedObjects.map((item) => item.objectType).sort()).toEqual([
      'business_rule_revision',
      'rule_revision_control',
    ]);
    expect(result.value.result.ruleVersion).toBe('8');
  });

  it('rejects invalid parameters with INVALID_REQUEST', () => {
    const handler = createCreateDraftHandler();
    const invalidReason = makeRequest();
    invalidReason.reason = '';
    const reasonResult = handler(invalidReason);
    expect(reasonResult.ok).toBe(false);
    if (reasonResult.ok) {
      return;
    }
    expect(reasonResult.error.code).toBe('INVALID_REQUEST');
    expect(reasonResult.error.status).toBe(400);

    const invalidVersion = makeRequest();
    const payload = invalidVersion.payload as Record<string, unknown>;
    payload.definition = { id: RULE_ID, expectedVersion: '9223372036854775807' };
    const versionResult = handler(invalidVersion);
    expect(versionResult.ok).toBe(false);
    if (versionResult.ok) {
      return;
    }
    expect(versionResult.error.code).toBe('INVALID_REQUEST');
  });

  it('replays the stored receipt when the same idempotency key and payload are submitted twice', () => {
    let generated = 0;
    const store = new InMemoryDraftStore();
    const handler = createCreateDraftHandler({
      store,
      now: () => new Date('2026-02-01T10:00:00.000Z'),
      newId: () => {
        generated += 1;
        return uuidFromSequence(generated);
      },
    });

    const first = handler(makeRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    const generatedAfterFirst = generated;

    const second = handler(makeRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }

    expect(second.value.receipt.replayed).toBe(true);
    expect(second.value.receipt.receiptId).toBe(first.value.receipt.receiptId);
    expect(second.value.result.ruleRevisionId).toBe(first.value.result.ruleRevisionId);
    expect(generated).toBe(generatedAfterFirst);
  });

  it('rejects reuse of an idempotency key with a different payload', () => {
    const handler = createCreateDraftHandler();
    const first = handler(makeRequest());
    expect(first.ok).toBe(true);

    const conflicting = makeRequest();
    conflicting.reason = 'different reason for the same key';
    const second = handler(conflicting);
    expect(second.ok).toBe(false);
    if (second.ok) {
      return;
    }
    expect(second.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(second.error.status).toBe(409);
  });
});
