import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  CommandError,
  createDraft,
  createInMemoryCreateDraftStore,
  validateCreateDraftRequest,
  type CreateDraftStore,
} from './dictionary.qualityCharacteristic.createDraft.handler.js';

const APPROVAL_REF = '11111111-1111-4111-8111-111111111111';
const SNAPSHOT_ID = '22222222-2222-4222-8222-222222222222';
const UOM_ID = '33333333-3333-4333-8333-333333333333';
const EVIDENCE_ID = '44444444-4444-4444-8444-444444444444';
const POLICY_ID = '55555555-5555-4555-8555-555555555555';

const FIXED_NOW = '2025-03-04T08:00:00.000Z';

function sequentialIds(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
  };
}

function fixedClock(): () => Date {
  return () => new Date(FIXED_NOW);
}

function numericPayload(): Record<string, unknown> {
  return {
    code: 'QC-0001',
    name: '外径',
    valueKind: 'numeric',
    uom: { id: UOM_ID, expectedVersion: 1 },
    testMethod: '卡尺测量',
    methodEvidenceRevisionIds: [EVIDENCE_ID],
    sourcePolicyRevisionId: POLICY_ID,
  };
}

function numericPayloadWithoutUom(): Record<string, unknown> {
  return {
    code: 'QC-0001',
    name: '外径',
    valueKind: 'numeric',
    testMethod: '卡尺测量',
    methodEvidenceRevisionIds: [EVIDENCE_ID],
    sourcePolicyRevisionId: POLICY_ID,
  };
}

function textPayload(): Record<string, unknown> {
  return {
    code: 'QC-TEXT-01',
    name: '外观判定',
    valueKind: 'text',
    testMethod: '目视检查',
    methodEvidenceRevisionIds: [EVIDENCE_ID],
    sourcePolicyRevisionId: POLICY_ID,
  };
}

function requestBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-qc-create-draft-0001',
    businessDate: '2025-03-04',
    reason: '新增质量特性草稿',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: numericPayload(),
    ...overrides,
  };
}

async function captureError(promise: Promise<unknown>): Promise<CommandError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CommandError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the handler to reject, but it resolved');
}

function freshStore(): CreateDraftStore {
  return createInMemoryCreateDraftStore();
}

describe('dictionary.qualityCharacteristic.createDraft', () => {
  it('creates a numeric draft and returns a completed receipt', async () => {
    const store = freshStore();
    const nextId = sequentialIds();

    const response = await createDraft(requestBody(), {
      store,
      now: fixedClock(),
      nextId,
    });

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.idempotencyKey).toBe('idem-qc-create-draft-0001');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe(FIXED_NOW);
    expect(response.receipt.affectedObjects).toHaveLength(1);
    expect(response.receipt.affectedObjects[0]?.objectId).toBe(response.result.draftId);
    expect(response.receipt.affectedObjects[0]?.version).toBe(1);
    expect(response.result.draftVersion).toBe(1);
    expect(response.receipt.receiptId).not.toBe(response.result.draftId);
  });

  it('creates a text characteristic draft without a uom reference', async () => {
    const store = freshStore();
    const body = requestBody({ payload: textPayload() });

    const parsed = validateCreateDraftRequest(body);
    expect(parsed.payload.valueKind).toBe('text');
    expect(parsed.payload.uom).toBeUndefined();

    const response = await createDraft(body, { store, now: fixedClock(), nextId: sequentialIds() });
    expect(response.status).toBe('completed');
    expect(response.result.draftVersion).toBe(1);
  });

  it('rejects requests that violate the frozen schema', async () => {
    const store = freshStore();
    const cases: ReadonlyArray<{ label: string; body: Record<string, unknown>; path: string }> = [
      {
        label: 'missing reason',
        body: requestBody({ reason: undefined }),
        path: '$.reason',
      },
      {
        label: 'unknown top-level property',
        body: requestBody({ unexpected: true }),
        path: '$.unexpected',
      },
      {
        label: 'numeric valueKind without uom',
        body: requestBody({ payload: numericPayloadWithoutUom() }),
        path: '$.payload.uom',
      },
      {
        label: 'text valueKind with uom',
        body: requestBody({ payload: { ...numericPayload(), valueKind: 'text' } }),
        path: '$.payload.uom',
      },
      {
        label: 'malformed uuid',
        body: requestBody({
          payload: { ...numericPayload(), sourcePolicyRevisionId: 'not-a-uuid' },
        }),
        path: '$.payload.sourcePolicyRevisionId',
      },
      {
        label: 'empty evidence revisions',
        body: requestBody({ payload: { ...numericPayload(), methodEvidenceRevisionIds: [] } }),
        path: '$.payload.methodEvidenceRevisionIds',
      },
      {
        label: 'invalid business date',
        body: requestBody({ businessDate: '2025-02-30' }),
        path: '$.businessDate',
      },
    ];

    for (const testCase of cases) {
      const error = await captureError(createDraft(testCase.body, { store }));
      expect(error.code, testCase.label).toBe('INVALID_ARGUMENT');
      expect(error.httpStatus, testCase.label).toBe(400);
      expect(error.details.map((issue) => issue.path), testCase.label).toContain(testCase.path);
    }
  });

  it('replays the stored receipt for a repeated idempotent submission', async () => {
    const store = freshStore();
    const nextId = sequentialIds();
    const deps = { store, now: fixedClock(), nextId };

    const first = await createDraft(requestBody(), deps);
    const second = await createDraft(requestBody(), deps);

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.replayed).toBe(true);
    expect(first.receipt.replayed).toBe(false);
    expect(second.result).toEqual(first.result);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
  });

  it('rejects reuse of an idempotency key with a different body', async () => {
    const store = freshStore();
    const deps = { store, now: fixedClock(), nextId: sequentialIds() };

    await createDraft(requestBody(), deps);

    const conflicting = requestBody({
      reason: '重复提交但内容不同',
      payload: { ...numericPayload(), name: '内径' },
    });
    const error = await captureError(createDraft(conflicting, deps));

    expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(error.httpStatus).toBe(409);
    expect(error.details[0]?.path).toBe('$.idempotencyKey');
  });

  it('rejects a duplicate code on the same business date with a new key', async () => {
    const store = freshStore();
    const deps = { store, now: fixedClock(), nextId: sequentialIds() };

    await createDraft(requestBody(), deps);

    const duplicate = requestBody({ idempotencyKey: 'idem-qc-create-draft-0002' });
    const error = await captureError(createDraft(duplicate, deps));

    expect(error.code).toBe('DUPLICATE_CODE');
    expect(error.httpStatus).toBe(409);
    expect(error.details[0]?.path).toBe('$.payload.code');
  });
});
