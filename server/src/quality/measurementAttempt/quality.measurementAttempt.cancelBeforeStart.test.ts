import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  CommandError,
  InMemoryCancelBeforeStartStore,
  cancelBeforeStart,
  type CancelBeforeStartDeps,
  type CancelBeforeStartRequest,
  type InputRevisionRecord,
  type MeasurementAttemptRecord,
} from './quality.measurementAttempt.cancelBeforeStart.handler.js';

const ATTEMPT_ID = '11111111-1111-4111-8111-111111111111';
const CONTROL_ID = '22222222-2222-4222-8222-222222222222';
const PIECE_ID = '33333333-3333-4333-8333-333333333333';
const COLLECTION_ID = '44444444-4444-4444-8444-444444444444';
const BINDING_ID = '55555555-5555-4555-8555-555555555555';
const SOURCE_REV = '66666666-6666-4666-8666-666666666666';
const NOT_STARTED_REV = '77777777-7777-4777-8777-777777777777';
const FENCE_REV = '88888888-8888-4888-8888-888888888888';
const OPERATOR_ID = '99999999-9999-4999-8999-999999999999';

const FIXED_NOW = new Date('2025-03-04T05:06:07.089Z');
const FIXED_COMPLETED_AT = '2025-03-04T05:06:07.089000Z';

function createStore(
  options: { status?: MeasurementAttemptRecord['status']; version?: string } = {},
): InMemoryCancelBeforeStartStore {
  const store = new InMemoryCancelBeforeStartStore();
  store.seedAttempt({
    attemptId: ATTEMPT_ID,
    controlId: CONTROL_ID,
    version: options.version ?? '7',
    status: options.status ?? 'not_started',
    pieceControlId: PIECE_ID,
    collectionControlId: COLLECTION_ID,
    approvalBindingId: BINDING_ID,
  });
  const revisions: InputRevisionRecord[] = [
    { id: SOURCE_REV, kind: 'source_input', attemptId: ATTEMPT_ID },
    { id: NOT_STARTED_REV, kind: 'not_started_proof', attemptId: ATTEMPT_ID },
    { id: FENCE_REV, kind: 'dispatch_fence_proof', attemptId: ATTEMPT_ID },
  ];
  for (const revision of revisions) {
    store.seedInputRevision(revision);
  }
  return store;
}

function createDeps(store: InMemoryCancelBeforeStartStore): CancelBeforeStartDeps {
  let sequence = 0;
  return {
    store,
    now: () => new Date(FIXED_NOW.getTime()),
    newId: () => `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, '0')}`,
  };
}

function buildRequest(
  overrides: {
    idempotencyKey?: string;
    reason?: string;
    expectedVersion?: string;
    attemptId?: string;
  } = {},
): CancelBeforeStartRequest {
  return {
    schemaVersion: 'u21-physical-sampling.1',
    idempotencyKey: overrides.idempotencyKey ?? 'idem-cancel-0001',
    businessDate: '2025-03-04',
    reason: overrides.reason ?? '排产变更，测量开始前取消',
    payload: {
      attemptControl: {
        id: overrides.attemptId ?? ATTEMPT_ID,
        expectedVersion: overrides.expectedVersion ?? '7',
      },
      sourceInputRevisionId: SOURCE_REV,
      actualStateOperatorId: OPERATOR_ID,
      notStartedInputRevisionId: NOT_STARTED_REV,
      dispatchFenceProofInputRevisionId: FENCE_REV,
    },
  };
}

describe('quality.measurementAttempt.cancelBeforeStart', () => {
  it('未开始状态下取消成功，返回 completed 回执并推进 CAS 版本', async () => {
    const store = createStore();
    const response = await cancelBeforeStart(buildRequest(), createDeps(store));

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('measurement_cancel_recorded');
    expect(response.receipt.idempotencyKey).toBe('idem-cancel-0001');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe(FIXED_COMPLETED_AT);
    expect(response.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(response.result.attempt).toEqual({
      attemptId: ATTEMPT_ID,
      controlId: CONTROL_ID,
      version: '8',
    });

    const objectTypes = response.receipt.affectedObjects.map((item) => item.objectType);
    expect(objectTypes.filter((type) => type === 'quality_measurement_attempt_control')).toHaveLength(1);
    expect(objectTypes).toContain('quality_sample_piece_control');
    expect(objectTypes).toContain('quality_sampling_collection_control');
    expect(objectTypes).toContain('approval_command_binding');
    const uniqueKeys = new Set(
      response.receipt.affectedObjects.map((item) => `${item.objectType}:${item.objectId}`),
    );
    expect(uniqueKeys.size).toBe(response.receipt.affectedObjects.length);
    for (const item of response.receipt.affectedObjects) {
      expect(item.revisionRef.kind).toBe('cas');
      expect(item.revisionRef.committedVersion).toBe('8');
    }

    const persisted = await store.getAttempt(ATTEMPT_ID);
    expect(persisted?.status).toBe('cancelled');
    expect(persisted?.version).toBe('8');
    expect(store.receiptCount()).toBe(1);
  });

  it('参数非法时抛出 INVALID_REQUEST 且不落回执、不改状态', async () => {
    const store = createStore();
    const deps = createDeps(store);

    await expect(cancelBeforeStart(null, deps)).rejects.toBeInstanceOf(CommandError);
    await expect(cancelBeforeStart(null, deps)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(cancelBeforeStart({ ...buildRequest(), reason: '' }, deps)).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    await expect(cancelBeforeStart({ ...buildRequest(), unexpected: true }, deps)).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    await expect(
      cancelBeforeStart({ ...buildRequest(), businessDate: '2025-02-30' }, deps),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      cancelBeforeStart(
        {
          ...buildRequest(),
          payload: {
            ...buildRequest().payload,
            attemptControl: { id: 'not-a-uuid', expectedVersion: '7' },
          },
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    expect(store.receiptCount()).toBe(0);
    expect((await store.getAttempt(ATTEMPT_ID))?.status).toBe('not_started');
    expect((await store.getAttempt(ATTEMPT_ID))?.version).toBe('7');
  });

  it('相同幂等键重复提交返回同一回执并标记 replayed', async () => {
    const store = createStore();
    const deps = createDeps(store);
    const request = buildRequest();

    const first = await cancelBeforeStart(request, deps);
    const second = await cancelBeforeStart(request, deps);
    const third = await cancelBeforeStart(request, deps);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(third.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(third.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);

    expect(store.receiptCount()).toBe(1);
    const persisted = await store.getAttempt(ATTEMPT_ID);
    expect(persisted?.version).toBe('8');
    expect(persisted?.status).toBe('cancelled');
  });

  it('同一幂等键但请求内容不同则抛出 IDEMPOTENCY_CONFLICT', async () => {
    const store = createStore();
    const deps = createDeps(store);

    await cancelBeforeStart(buildRequest(), deps);

    await expect(
      cancelBeforeStart(buildRequest({ reason: '换了一个理由' }), deps),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    expect(store.receiptCount()).toBe(1);
  });

  it('版本不一致或测量已开始/已取消时拒绝取消', async () => {
    const staleStore = createStore({ version: '9' });
    await expect(
      cancelBeforeStart(buildRequest({ expectedVersion: '7' }), createDeps(staleStore)),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(staleStore.receiptCount()).toBe(0);
    expect((await staleStore.getAttempt(ATTEMPT_ID))?.status).toBe('not_started');

    const startedStore = createStore({ status: 'started' });
    await expect(cancelBeforeStart(buildRequest(), createDeps(startedStore))).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
    });
    expect(startedStore.receiptCount()).toBe(0);

    const cancelledStore = createStore({ status: 'cancelled', version: '8' });
    await expect(
      cancelBeforeStart(buildRequest({ idempotencyKey: 'idem-cancel-0002', expectedVersion: '8' }), createDeps(cancelledStore)),
    ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    expect(cancelledStore.receiptCount()).toBe(0);
  });

  it('目标不存在或缺少未开始证据修订时拒绝取消', async () => {
    const emptyStore = createStore();
    await expect(
      cancelBeforeStart(
        buildRequest({ attemptId: '00000000-0000-4000-8000-0000000000ff' }),
        createDeps(emptyStore),
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(emptyStore.receiptCount()).toBe(0);

    const missingEvidenceStore = createStore();
    missingEvidenceStore.dropInputRevision(NOT_STARTED_REV);
    await expect(
      cancelBeforeStart(buildRequest(), createDeps(missingEvidenceStore)),
    ).rejects.toMatchObject({ code: 'EVIDENCE_MISSING' });
    expect(missingEvidenceStore.receiptCount()).toBe(0);
    expect((await missingEvidenceStore.getAttempt(ATTEMPT_ID))?.status).toBe('not_started');
  });
});
