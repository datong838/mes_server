import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  InMemoryDraftStore,
  RuleCommandError,
  handleCreateSharedAllocationDraft,
  type HandlerContext,
  type RuleErrorCode,
} from './rule.sharedAllocation.createDraft.handler.js';

const DEFINITION_ID = '22222222-2222-4222-8222-222222222222';
const LEGAL_ENTITY_ID = '11111111-1111-4111-8111-111111111111';
const LEGAL_ENTITY_ID_2 = '11111111-1111-4111-8111-111111111112';
const UOM_ID = '33333333-3333-4333-8333-333333333333';
const WEIGHT_DEFINITION_ID = '44444444-4444-4444-8444-444444444444';
const PROFILE_ADOPTION_ID = '55555555-5555-4555-8555-555555555555';
const ENGINE_MANIFEST_ID = '66666666-6666-4666-8666-666666666666';

const COMPLETED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

interface TestContext {
  ctx: HandlerContext;
  store: InMemoryDraftStore;
}

function makeContext(nowIso = '2025-03-04T05:06:07.890Z'): TestContext {
  const store = new InMemoryDraftStore();
  let sequence = 0;
  const ctx: HandlerContext = {
    now: () => new Date(nowIso),
    newId: () => {
      sequence += 1;
      return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, '0')}`;
    },
    store,
  };
  return { ctx, store };
}

function validRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey: 'idem-shared-allocation-0001',
    businessDate: '2025-03-04',
    reason: 'author shared allocation draft for the Q1 rebalance',
    payload: {
      parameterFamily: 'sharedAllocation',
      definition: { id: DEFINITION_ID, expectedVersion: '1' },
      profileAdoptionId: PROFILE_ADOPTION_ID,
      engineManifestRevisionId: ENGINE_MANIFEST_ID,
      parameters: {
        method: 'proportional',
        minimumUnit: { value: '0.5', uomId: UOM_ID },
        weightDefinitionRevision: { id: WEIGHT_DEFINITION_ID, expectedVersion: 1 },
        remainder: 'largest_remainder',
        orderTieBreak: 'stable_source_id',
      },
      scope: { legalEntityIds: [LEGAL_ENTITY_ID] },
    },
  };
}

function requestWith(mutate: (request: Record<string, unknown>) => void): Record<string, unknown> {
  const request = validRequest();
  mutate(request);
  return request;
}

function payloadOf(request: Record<string, unknown>): Record<string, unknown> {
  return request.payload as Record<string, unknown>;
}

function parametersOf(request: Record<string, unknown>): Record<string, unknown> {
  return payloadOf(request).parameters as Record<string, unknown>;
}

/** handler 自 M3 起异步：同步抛错与异步 reject 都要能捕获。 */
async function expectRuleError(fn: () => unknown, code: RuleErrorCode): Promise<RuleCommandError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RuleCommandError);
    const ruleError = error as RuleCommandError;
    expect(ruleError.code).toBe(code);
    expect(ruleError.message.length).toBeGreaterThan(0);
    return ruleError;
  }
  throw new Error(`expected RuleCommandError with code ${code}, but nothing was thrown`);
}

describe('rule.sharedAllocation.createDraft — happy path', () => {
  it('authors a native rule revision and returns a completed receipt', async () => {
    const { ctx, store } = makeContext();

    const response = await handleCreateSharedAllocationDraft(validRequest(), ctx);

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-shared-allocation-0001');
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.receiptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(response.receipt.completedAt).toMatch(COMPLETED_AT_RE);

    expect(response.receipt.affectedObjects).toHaveLength(2);
    const objectTypes = response.receipt.affectedObjects.map((object) => object.objectType);
    expect(objectTypes).toContain('business_rule_revision');
    expect(objectTypes).toContain('rule_revision_control');
    for (const object of response.receipt.affectedObjects) {
      expect(object.revisionRef.kind).toBe('cas');
      expect(object.revisionRef.committedVersion).toBe('2');
    }

    expect(response.result.ruleRevisionId).toBe(
      response.receipt.affectedObjects.find(
        (object) => object.objectType === 'business_rule_revision',
      )?.objectId,
    );
    expect(response.result.ruleVersion).toBe('2');

    const revisions = store.listRuleRevisions();
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.definitionId).toBe(DEFINITION_ID);
    expect(revisions[0]?.ruleVersion).toBe('2');
    expect(revisions[0]?.method).toBe('proportional');
    expect(store.listControls()).toHaveLength(1);
    expect(store.listControls()[0]?.version).toBe('2');
  });

  it('accepts an explicit method with several legal entities and no optional ids', async () => {
    const { ctx } = makeContext();
    const request = validRequest();
    const payload = payloadOf(request);
    delete payload.profileAdoptionId;
    delete payload.engineManifestRevisionId;
    const parameters = parametersOf(request);
    parameters.method = 'explicit';
    parameters.remainder = 'explicit_residual';
    parameters.orderTieBreak = 'explicit_priority';
    parameters.minimumUnit = { value: '1.000001', uomId: UOM_ID };
    payload.scope = { legalEntityIds: [LEGAL_ENTITY_ID, LEGAL_ENTITY_ID_2] };

    const response = await handleCreateSharedAllocationDraft(request, ctx);

    expect(response.status).toBe('completed');
    expect(response.result.ruleVersion).toBe('2');
  });
});

describe('rule.sharedAllocation.createDraft — invalid input', () => {
  it('rejects a request that violates the frozen request contract', async () => {
    const { ctx } = makeContext();

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        r.schemaVersion = 'u21-native-rule-authoring.1';
      }), ctx),
      'E_INPUT_INVALID',
    );

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        r.reason = '';
      }), ctx),
      'E_INPUT_INVALID',
    );

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        r.businessDate = '2025-02-30';
      }), ctx),
      'E_INPUT_INVALID',
    );

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        r.idempotencyKey = 'x'.repeat(129);
      }), ctx),
      'E_INPUT_INVALID',
    );
  });

  it('rejects malformed payload fields (uuid, bigint, quantity, extra keys)', async () => {
    const { ctx } = makeContext();

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        (payloadOf(r).definition as Record<string, unknown>).id = 'not-a-uuid';
      }), ctx),
      'E_INPUT_INVALID',
    );

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        (payloadOf(r).definition as Record<string, unknown>).expectedVersion = '9223372036854775808';
      }), ctx),
      'E_INPUT_INVALID',
    );

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        (payloadOf(r).definition as Record<string, unknown>).expectedVersion = 1;
      }), ctx),
      'E_INPUT_INVALID',
    );

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        parametersOf(r).minimumUnit = { value: '0.000000', uomId: UOM_ID };
      }), ctx),
      'E_INPUT_INVALID',
    );

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        parametersOf(r).method = 'waterfall';
      }), ctx),
      'E_INPUT_INVALID',
    );

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        payloadOf(r).scope = { legalEntityIds: [] };
      }), ctx),
      'E_INPUT_INVALID',
    );

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        payloadOf(r).scope = { legalEntityIds: [LEGAL_ENTITY_ID, LEGAL_ENTITY_ID] };
      }), ctx),
      'E_INPUT_INVALID',
    );

    const error = await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        payloadOf(r).unexpected = true;
      }), ctx),
      'E_INPUT_INVALID',
    );
    expect(error.path).toBe('$.payload.unexpected');

    await expectRuleError(
      () => handleCreateSharedAllocationDraft('not-an-object', ctx),
      'E_INPUT_INVALID',
    );
  });

  it('does not persist anything when validation fails', async () => {
    const { ctx, store } = makeContext();

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        r.reason = '';
      }), ctx),
      'E_INPUT_INVALID',
    );

    expect(store.listRuleRevisions()).toHaveLength(0);
    expect(store.listControls()).toHaveLength(0);
    expect(await store.findCommand('idem-shared-allocation-0001')).toBeUndefined();
  });
});

describe('rule.sharedAllocation.createDraft — idempotency', () => {
  it('replays the recorded receipt for a duplicate submission', async () => {
    const { ctx, store } = makeContext();

    const first = await handleCreateSharedAllocationDraft(validRequest(), ctx);
    const second = await handleCreateSharedAllocationDraft(validRequest(), ctx);

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result).toEqual(first.result);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);

    expect(store.listRuleRevisions()).toHaveLength(1);
    expect(store.listControls()).toHaveLength(1);
  });

  it('rejects reuse of an idempotency key with a different body', async () => {
    const { ctx } = makeContext();

    await handleCreateSharedAllocationDraft(validRequest(), ctx);

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        r.reason = 'a completely different reason for the same key';
      }), ctx),
      'E_IDEMPOTENCY_CONFLICT',
    );
  });

  it('rejects a stale definition version for a new idempotency key (CAS)', async () => {
    const { ctx, store } = makeContext();

    await handleCreateSharedAllocationDraft(validRequest(), ctx);

    await expectRuleError(
      () => handleCreateSharedAllocationDraft(requestWith((r) => {
        r.idempotencyKey = 'idem-shared-allocation-0002';
      }), ctx),
      'E_VERSION_CONFLICT',
    );

    expect(store.listRuleRevisions()).toHaveLength(1);
  });
});
