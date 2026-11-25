import { beforeEach, describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  DEFAULT_CUSTOMER_ID,
  DEFAULT_CUSTOMER_VERSION,
  DEFAULT_EVIDENCE_REVISION_ID,
  DEFAULT_ITEM_ID,
  DEFAULT_ITEM_VERSION,
  DEFAULT_POLICY_REVISION_ID,
  DEFAULT_TARGET_ID,
  DEFAULT_TARGET_VERSION,
  createProductSpecCreateDraftHandler,
  type CreateDraftRequest,
  type CreateDraftResponse,
  type HandlerResult,
} from './master.productSpec.createDraft.handler.js';

function baseRequest(idempotencyKey: string): CreateDraftRequest {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey,
    businessDate: '2025-03-04',
    reason: '客户产品规格建档：新产品型号需要独立规格身份',
    approvalRef: '9f1d2a4e-6b3c-4d5e-8f70-1a2b3c4d5e6f',
    dependencySnapshotId: '7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f',
    payload: {
      fields: {
        itemId: { id: DEFAULT_ITEM_ID, expectedVersion: DEFAULT_ITEM_VERSION },
        customerId: { id: DEFAULT_CUSTOMER_ID, expectedVersion: DEFAULT_CUSTOMER_VERSION },
        code: 'SPEC-0001',
        customerItemCode: 'CUST-ITEM-0001',
      },
      sourceEvidenceRevisionIds: [DEFAULT_EVIDENCE_REVISION_ID],
      policyRevisionId: DEFAULT_POLICY_REVISION_ID,
    },
  };
}

function cloneRequest(request: CreateDraftRequest): CreateDraftRequest {
  return JSON.parse(JSON.stringify(request)) as CreateDraftRequest;
}

function bodyOf(result: HandlerResult): CreateDraftResponse {
  if (!result.ok) {
    throw new Error(`expected success but got ${result.statusCode} ${result.error.code}: ${result.error.message}`);
  }
  return result.body;
}

function failureOf(result: HandlerResult): { statusCode: number; code: string; field?: string } {
  if (result.ok) {
    throw new Error('expected failure but got success');
  }
  return { statusCode: result.statusCode, code: result.error.code, field: result.error.field };
}

describe('master.productSpec.createDraft', () => {
  let handler: ReturnType<typeof createProductSpecCreateDraftHandler>;
  let seq: number;

  const nextKey = (): string => {
    seq += 1;
    return `idem-key-${seq}`;
  };

  beforeEach(() => {
    handler = createProductSpecCreateDraftHandler();
    seq = 0;
  });

  it('creates a create-kind draft on the happy path', () => {
    const body = bodyOf(handler(baseRequest(nextKey())));

    expect(body.status).toBe('completed');
    expect(body.receipt.commandCode).toBe(COMMAND_CODE);
    expect(body.receipt.resultKind).toBe('draft');
    expect(body.receipt.replayed).toBe(false);
    expect(body.receipt.idempotencyKey).toBe('idem-key-1');
    expect(body.receipt.completedAt.endsWith('Z')).toBe(true);
    expect(Number.isNaN(Date.parse(body.receipt.completedAt))).toBe(false);
    expect(body.receipt.affectedObjects.length).toBeGreaterThanOrEqual(1);
    for (const affected of body.receipt.affectedObjects) {
      expect(affected.objectType.length).toBeGreaterThan(0);
      expect(affected.version).toBeGreaterThanOrEqual(1);
    }
    expect(body.result.changeKind).toBe('create');
    expect(body.result.draftVersion).toBe(1);

    expect(Object.keys(body).sort()).toEqual(['receipt', 'result', 'status']);
    expect(Object.keys(body.result).sort()).toEqual(['changeKind', 'draftId', 'draftVersion']);
    expect(Object.keys(body.receipt).sort()).toEqual([
      'affectedObjects',
      'commandCode',
      'completedAt',
      'idempotencyKey',
      'receiptId',
      'replayed',
      'resultKind',
    ]);
  });

  it('interprets payload.target as an amend draft', () => {
    const request = cloneRequest(baseRequest(nextKey()));
    request.payload.target = { id: DEFAULT_TARGET_ID, expectedVersion: DEFAULT_TARGET_VERSION };

    const body = bodyOf(handler(request));
    expect(body.result.changeKind).toBe('amend');
    expect(body.result.draftVersion).toBe(1);
  });

  it('rejects invalid parameters with stable error codes', () => {
    expect(failureOf(handler(null))).toMatchObject({ statusCode: 400, code: 'INVALID_REQUEST' });
    expect(failureOf(handler('not-an-object'))).toMatchObject({ statusCode: 400, code: 'INVALID_REQUEST' });

    const missingReason = cloneRequest(baseRequest(nextKey())) as unknown as Record<string, unknown>;
    delete missingReason.reason;
    expect(failureOf(handler(missingReason))).toMatchObject({
      statusCode: 400,
      code: 'INVALID_REQUEST',
      field: 'reason',
    });

    const wrongSchemaVersion = cloneRequest(baseRequest(nextKey())) as unknown as Record<string, unknown>;
    wrongSchemaVersion.schemaVersion = 'u21-core.2';
    expect(failureOf(handler(wrongSchemaVersion))).toMatchObject({
      statusCode: 400,
      code: 'UNSUPPORTED_SCHEMA_VERSION',
      field: 'schemaVersion',
    });

    const extraTopLevel = cloneRequest(baseRequest(nextKey())) as unknown as Record<string, unknown>;
    extraTopLevel.tenantId = 'tenant-should-not-be-trusted';
    expect(failureOf(handler(extraTopLevel))).toMatchObject({
      statusCode: 400,
      code: 'INVALID_REQUEST',
      field: 'tenantId',
    });

    const badUuid = cloneRequest(baseRequest(nextKey()));
    badUuid.payload.fields.itemId.id = 'not-a-uuid';
    expect(failureOf(handler(badUuid))).toMatchObject({
      statusCode: 400,
      code: 'INVALID_REQUEST',
      field: 'payload.fields.itemId.id',
    });

    const badVersion = cloneRequest(baseRequest(nextKey()));
    badVersion.payload.fields.customerId.expectedVersion = 0;
    expect(failureOf(handler(badVersion))).toMatchObject({
      statusCode: 400,
      code: 'INVALID_REQUEST',
      field: 'payload.fields.customerId.expectedVersion',
    });

    const emptyEvidence = cloneRequest(baseRequest(nextKey()));
    emptyEvidence.payload.sourceEvidenceRevisionIds = [];
    expect(failureOf(handler(emptyEvidence))).toMatchObject({
      statusCode: 400,
      code: 'INVALID_REQUEST',
      field: 'payload.sourceEvidenceRevisionIds',
    });

    const badDate = cloneRequest(baseRequest(nextKey()));
    badDate.businessDate = '2025-02-30';
    expect(failureOf(handler(badDate))).toMatchObject({
      statusCode: 400,
      code: 'INVALID_REQUEST',
      field: 'businessDate',
    });
  });

  it('returns the cached receipt for a duplicate submission (idempotent replay)', () => {
    const request = baseRequest(nextKey());

    const first = bodyOf(handler(request));
    const second = bodyOf(handler(cloneRequest(request)));

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftVersion).toBe(first.result.draftVersion);

    const other = bodyOf(handler(baseRequest(nextKey())));
    expect(other.result.draftId).not.toBe(first.result.draftId);
    expect(other.receipt.receiptId).not.toBe(first.receipt.receiptId);
  });

  it('rejects a reused idempotencyKey with a different payload', () => {
    const key = nextKey();
    bodyOf(handler(baseRequest(key)));

    const conflicting = baseRequest(key);
    conflicting.payload.fields.code = 'SPEC-9999';

    expect(failureOf(handler(conflicting))).toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_CONFLICT',
      field: 'idempotencyKey',
    });
  });

  it('rejects stale optimistic versions and unknown references', () => {
    const stale = cloneRequest(baseRequest(nextKey()));
    stale.payload.fields.itemId.expectedVersion = 1;
    expect(failureOf(handler(stale))).toMatchObject({
      statusCode: 409,
      code: 'STALE_VERSION',
      field: 'payload.fields.itemId',
    });

    const unknownCustomer = cloneRequest(baseRequest(nextKey()));
    unknownCustomer.payload.fields.customerId = {
      id: '99999999-9999-4999-8999-999999999999',
      expectedVersion: 1,
    };
    expect(failureOf(handler(unknownCustomer))).toMatchObject({
      statusCode: 404,
      code: 'REFERENCE_NOT_FOUND',
      field: 'payload.fields.customerId',
    });

    const unknownPolicy = cloneRequest(baseRequest(nextKey()));
    unknownPolicy.payload.policyRevisionId = '88888888-8888-4888-8888-888888888888';
    expect(failureOf(handler(unknownPolicy))).toMatchObject({
      statusCode: 404,
      code: 'POLICY_NOT_FOUND',
      field: 'payload.policyRevisionId',
    });

    const unknownEvidence = cloneRequest(baseRequest(nextKey()));
    unknownEvidence.payload.sourceEvidenceRevisionIds = ['77777777-7777-4777-8777-777777777777'];
    expect(failureOf(handler(unknownEvidence))).toMatchObject({
      statusCode: 404,
      code: 'EVIDENCE_NOT_FOUND',
      field: 'payload.sourceEvidenceRevisionIds[0]',
    });
  });

  it('does not persist a draft when validation fails', () => {
    const key = nextKey();
    const invalid = baseRequest(key);
    invalid.reason = '';
    expect(failureOf(handler(invalid))).toMatchObject({ statusCode: 400, code: 'INVALID_REQUEST' });

    // 失败请求未占用幂等键：同一 key 的合法请求仍可成功建档。
    const body = bodyOf(handler(baseRequest(key)));
    expect(body.receipt.replayed).toBe(false);
    expect(body.result.changeKind).toBe('create');
  });
});
