import { describe, expect, it } from 'vitest';
import {
  createInMemoryMoldRecordUseStore,
  createMoldRecordUseHandler,
  type RecordUseResponse,
} from './mold.recordUse.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MOLD_ID = '11111111-1111-4111-8111-111111111111';
const WORK_OPERATION_ID = '22222222-2222-4222-8222-222222222222';
const REPORT_LINE_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_ID = '44444444-4444-4444-8444-444444444444';
const APPROVAL_ID = '55555555-5555-4555-8555-555555555555';
const SNAPSHOT_ID = '66666666-6666-4666-8666-666666666666';

function makeIdFactory(): () => string {
  let sequence = 0;
  return () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
}

type RequestOverrides = {
  idempotencyKey?: string;
  payload?: Record<string, unknown>;
};

function makeRequest(overrides: RequestOverrides = {}): Record<string, unknown> {
  const defaultPayload: Record<string, unknown> = {
    mold: { id: MOLD_ID, expectedVersion: 1 },
    workOperation: { id: WORK_OPERATION_ID, expectedVersion: 1 },
    reportLineId: REPORT_LINE_ID,
    useKind: 'production',
    startsAt: '2025-01-15T08:00:00Z',
    endsAt: '2025-01-15T10:00:00Z',
    outputWeightKg: '1250.500000',
    billetCount: 2,
    lifeWeightBasis: 'actual_weight',
    lifePolicyRevisionId: POLICY_ID,
    originEventKey: 'report-line:2025-01-15:001',
  };
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: overrides.idempotencyKey ?? 'idem-1',
    businessDate: '2025-01-15',
    reason: 'Production use recorded by MES',
    approvalRef: APPROVAL_ID,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: { ...defaultPayload, ...(overrides.payload ?? {}) },
  };
}

describe('mold.recordUse handler', () => {
  it('records a mold use and returns a completed receipt', async () => {
    const handler = createMoldRecordUseHandler({
      now: () => new Date('2025-01-15T10:05:00.000Z'),
      newId: makeIdFactory(),
    });
    const response: RecordUseResponse = await handler(makeRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('mold.recordUse');
    expect(response.receipt.resultKind).toBe('recorded');
    expect(response.receipt.idempotencyKey).toBe('idem-1');
    expect(response.receipt.completedAt).toBe('2025-01-15T10:05:00.000Z');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.receiptId).toMatch(UUID_PATTERN);
    expect(response.result.moldUseId).toMatch(UUID_PATTERN);
    expect(response.receipt.affectedObjects).toHaveLength(3);

    const mold = response.receipt.affectedObjects.find((item) => item.objectType === 'mold');
    expect(mold?.objectId).toBe(MOLD_ID);
    expect(mold?.version).toBe(2);

    const workOperation = response.receipt.affectedObjects.find(
      (item) => item.objectType === 'workOperation',
    );
    expect(workOperation?.objectId).toBe(WORK_OPERATION_ID);
    expect(workOperation?.version).toBe(2);

    const moldUse = response.receipt.affectedObjects.find(
      (item) => item.objectType === 'moldUse',
    );
    expect(moldUse?.objectId).toBe(response.result.moldUseId);
    expect(moldUse?.version).toBe(1);
  });

  it('replays the stored receipt for the same idempotency key and payload', async () => {
    const handler = createMoldRecordUseHandler({ newId: makeIdFactory() });
    const request = makeRequest({ idempotencyKey: 'idem-replay' });

    const first = await handler(request);
    const second = await handler(request);

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.moldUseId).toBe(first.result.moldUseId);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
  });

  it('rejects invalid parameters with INVALID_ARGUMENT', async () => {
    const handler = createMoldRecordUseHandler();

    await expect(
      handler(makeRequest({ payload: { mold: { id: 'not-a-uuid', expectedVersion: 1 } } })),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', status: 400 });

    await expect(
      handler({ schemaVersion: 'u21-core.1', idempotencyKey: 'idem-invalid' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      handler(makeRequest({ payload: { outputWeightKg: '12.1234567' } })),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const handler = createMoldRecordUseHandler();
    await handler(makeRequest({ idempotencyKey: 'idem-conflict' }));

    await expect(
      handler(makeRequest({ idempotencyKey: 'idem-conflict', payload: { useKind: 'trial' } })),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', status: 409 });
  });

  it('rejects stale expected versions with VERSION_CONFLICT', async () => {
    const store = createInMemoryMoldRecordUseStore();
    store.setObjectVersion('mold', MOLD_ID, 4);
    const handler = createMoldRecordUseHandler({ store });

    await expect(handler(makeRequest({ idempotencyKey: 'idem-version' }))).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
      status: 409,
    });
  });

  it('requires positive billet dimensions for billet_geometry basis', async () => {
    const handler = createMoldRecordUseHandler();

    await expect(
      handler(
        makeRequest({
          idempotencyKey: 'idem-geometry-missing',
          payload: { lifeWeightBasis: 'billet_geometry' },
        }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const response = await handler(
      makeRequest({
        idempotencyKey: 'idem-geometry-ok',
        payload: {
          lifeWeightBasis: 'billet_geometry',
          billetLengthMm: '1200.5',
          billetDiameterMm: '300.25',
        },
      }),
    );
    expect(response.status).toBe('completed');
  });
});
