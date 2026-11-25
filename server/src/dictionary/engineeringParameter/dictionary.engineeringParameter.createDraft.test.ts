import { describe, it, expect } from 'vitest';
import {
  CommandError,
  InMemoryEngineeringParameterRepository,
  createDraftHandler,
} from './dictionary.engineeringParameter.createDraft.handler.js';

const UOM_ID = '11111111-1111-4111-8111-111111111111';
const APPROVAL_ID = '22222222-2222-4222-8222-222222222222';
const SNAPSHOT_ID = '33333333-3333-4333-8333-333333333333';
const VALIDATION_POLICY_ID = '44444444-4444-4444-8444-444444444444';
const SOURCE_POLICY_ID = '55555555-5555-4555-8555-555555555555';

function baseRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-engineering-parameter-001',
    businessDate: '2025-01-15',
    reason: 'create engineering parameter draft',
    approvalRef: APPROVAL_ID,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      code: 'EP-TEMP-001',
      valueType: 'numeric',
      uom: { id: UOM_ID, expectedVersion: 1 },
      scopeKind: 'spec',
      required: true,
      validationPolicyRevisionId: VALIDATION_POLICY_ID,
      sourcePolicyRevisionId: SOURCE_POLICY_ID,
    },
  };
}

function requestWithPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const request = baseRequest();
  request.payload = payload;
  return request;
}

function expectCommandError(fn: () => unknown, expectedCode: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CommandError);
  expect((caught as CommandError).code).toBe(expectedCode);
}

describe('dictionary.engineeringParameter.createDraft', () => {
  it('creates a draft and returns a completed receipt', () => {
    const repository = new InMemoryEngineeringParameterRepository();
    const handler = createDraftHandler(repository);

    const response = handler(baseRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('dictionary.engineeringParameter.createDraft');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.result.draftVersion).toBe(1);
    expect(response.receipt.affectedObjects).toHaveLength(1);
    expect(response.receipt.affectedObjects[0]).toMatchObject({
      objectType: 'engineering_parameter_definition',
      objectId: response.result.draftId,
      version: response.result.draftVersion,
    });
    expect(response.result.draftId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('rejects a numeric payload without uom', () => {
    const repository = new InMemoryEngineeringParameterRepository();
    const handler = createDraftHandler(repository);

    const request = requestWithPayload({
      code: 'EP-NUMERIC-001',
      valueType: 'numeric',
      scopeKind: 'spec',
      required: true,
      validationPolicyRevisionId: VALIDATION_POLICY_ID,
      sourcePolicyRevisionId: SOURCE_POLICY_ID,
    });

    expectCommandError(() => handler(request), 'INVALID_ARGUMENT');
  });

  it('rejects unknown top-level fields', () => {
    const repository = new InMemoryEngineeringParameterRepository();
    const handler = createDraftHandler(repository);
    const request = baseRequest();
    request.unexpectedField = true;

    expectCommandError(() => handler(request), 'INVALID_ARGUMENT');
  });

  it('replays the same response for a repeated idempotency key', () => {
    const repository = new InMemoryEngineeringParameterRepository();
    const handler = createDraftHandler(repository);
    const request = baseRequest();

    const first = handler(request);
    const second = handler(request);

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result).toEqual(first.result);
  });

  it('rejects reuse of an idempotency key with different content', () => {
    const repository = new InMemoryEngineeringParameterRepository();
    const handler = createDraftHandler(repository);
    handler(baseRequest());
    const changed = baseRequest();
    changed.reason = 'changed reason';

    expectCommandError(() => handler(changed), 'IDEMPOTENCY_CONFLICT');
  });

  it('rejects stale uom expectedVersion', () => {
    const repository = new InMemoryEngineeringParameterRepository();
    repository.registerUom(UOM_ID, 2);
    const handler = createDraftHandler(repository);

    expectCommandError(() => handler(baseRequest()), 'UOM_VERSION_CONFLICT');
  });
});
