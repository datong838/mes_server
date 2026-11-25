import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  CreateDraftError,
  InMemoryCreateDraftRepo,
  createDraftOperationType,
  handleCreateDraftCommand,
  validateCreateDraftRequest,
  type CreateDraftRequest,
} from './dictionary.operationType.createDraft.handler.js';

const APPROVAL_REF = '3f2a1c9e-1b2d-4c3a-9f10-0a1b2c3d4e5f';
const DEPENDENCY_SNAPSHOT = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const INVENTORY_OPERATION_ID = 'b1a2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const CAPABILITY_REVISION_ID = 'c2b3a4d5-e6f7-4a8b-9c0d-1e2f3a4b5c6d';
const SOURCE_REVISION_ID = 'd3c4b5a6-f7a8-4b9c-8d1e-2f3a4b5c6d7e';
const FIXED_NOW = '2025-03-04T10:00:00.000Z';

function baseRequest(): CreateDraftRequest {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-operation-type-create-draft-0001',
    businessDate: '2025-03-04',
    reason: '新增返修线受控工序类型',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: DEPENDENCY_SNAPSHOT,
    payload: {
      code: 'OP-REWORK-001',
      name: '返修工序',
      categoryCode: 'CAT-REWORK',
      inventoryOperationType: {
        id: INVENTORY_OPERATION_ID,
        expectedVersion: 3,
      },
      capabilityPolicyRevisionId: CAPABILITY_REVISION_ID,
      sourcePolicyRevisionId: SOURCE_REVISION_ID,
    },
  };
}

function makeIdFactory(): () => string {
  let counter = 0;
  return (): string => {
    counter += 1;
    return `00000000-0000-4000-8000-${counter.toString().padStart(12, '0')}`;
  };
}

function fixedClock(): Date {
  return new Date(FIXED_NOW);
}

function captureError(fn: () => unknown): CreateDraftError {
  try {
    fn();
  } catch (error) {
    if (error instanceof CreateDraftError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected CreateDraftError but nothing was thrown');
}

describe('dictionary.operationType.createDraft', () => {
  it('creates a draft and returns a completed receipt', () => {
    const repo = new InMemoryCreateDraftRepo();
    const response = createDraftOperationType(baseRequest(), {
      repo,
      clock: fixedClock,
      idFactory: makeIdFactory(),
    });

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe('idem-operation-type-create-draft-0001');
    expect(response.receipt.completedAt).toBe(FIXED_NOW);
    expect(response.result.draftVersion).toBe(1);
    expect(response.receipt.affectedObjects).toEqual([
      {
        objectType: 'dictionary.operationType',
        objectId: response.result.draftId,
        version: response.result.draftVersion,
      },
    ]);
    expect(repo.findByIdempotencyKey('idem-operation-type-create-draft-0001')).toBeDefined();
  });

  it('rejects a payload missing the required code field', () => {
    const broken = baseRequest() as unknown as Record<string, unknown>;
    const payload = { ...(broken.payload as Record<string, unknown>) };
    delete payload.code;
    broken.payload = payload;

    const error = captureError(() => validateCreateDraftRequest(broken));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('payload.code');
  });

  it('rejects malformed businessDate, bad uuid and unknown properties', () => {
    const badDate = baseRequest() as unknown as Record<string, unknown>;
    badDate.businessDate = '2025-02-30';
    expect(captureError(() => validateCreateDraftRequest(badDate)).code).toBe('INVALID_ARGUMENT');

    const badUuid = baseRequest();
    badUuid.payload.sourcePolicyRevisionId = 'not-a-uuid';
    const uuidError = captureError(() => validateCreateDraftRequest(badUuid));
    expect(uuidError.code).toBe('INVALID_ARGUMENT');
    expect(uuidError.message).toContain('sourcePolicyRevisionId');

    const extraKey = baseRequest() as unknown as Record<string, unknown>;
    extraKey.unexpected = true;
    expect(captureError(() => validateCreateDraftRequest(extraKey)).code).toBe(
      'INVALID_ARGUMENT',
    );

    const badVersion = baseRequest();
    badVersion.schemaVersion = 'u21-core.0' as unknown as 'u21-core.1';
    expect(captureError(() => validateCreateDraftRequest(badVersion)).code).toBe(
      'UNSUPPORTED_SCHEMA_VERSION',
    );
  });

  it('replays the same receipt when the identical command is submitted twice', () => {
    const repo = new InMemoryCreateDraftRepo();
    const deps = { repo, clock: fixedClock, idFactory: makeIdFactory() };

    const first = createDraftOperationType(baseRequest(), deps);
    const second = createDraftOperationType(baseRequest(), deps);

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result).toEqual(first.result);
    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
  });

  it('rejects the same idempotency key with a different payload', () => {
    const repo = new InMemoryCreateDraftRepo();
    const deps = { repo, clock: fixedClock, idFactory: makeIdFactory() };

    createDraftOperationType(baseRequest(), deps);

    const conflicting = baseRequest();
    conflicting.payload.name = '另一种返修工序';

    const error = captureError(() => createDraftOperationType(conflicting, deps));
    expect(error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(error.details).toEqual({
      field: 'idempotencyKey',
      idempotencyKey: 'idem-operation-type-create-draft-0001',
    });
  });

  it('maps validation failures to structured error results', () => {
    const result = handleCreateDraftCommand({}, { repo: new InMemoryCreateDraftRepo() });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure result');
    }
    expect(result.error.code).toBe('UNSUPPORTED_SCHEMA_VERSION');

    const success = handleCreateDraftCommand(baseRequest(), {
      repo: new InMemoryCreateDraftRepo(),
      clock: fixedClock,
      idFactory: makeIdFactory(),
    });
    expect(success.ok).toBe(true);
    if (!success.ok) {
      throw new Error('expected success result');
    }
    expect(success.value.status).toBe('completed');
    expect(success.value.receipt.replayed).toBe(false);
  });
});
