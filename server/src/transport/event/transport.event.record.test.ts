import { describe, expect, it } from 'vitest';

import {
  TRANSPORT_EVENT_RECORD_SCHEMA_VERSION,
  TransportEventRecordError,
  createInMemoryTransportEventRecordStore,
  createTransportEventRecordHandler,
} from './transport.event.record.handler.js';
import type { TransportEventRecordStore } from './transport.event.record.handler.js';

const FIXED_NOW = new Date('2024-03-05T10:00:00.000Z');

const TRIP_ID = '11111111-1111-4111-8111-111111111111';
const ROUTE_REVISION_ID = '22222222-2222-4222-8222-222222222222';
const STOP_ID = '33333333-3333-4333-8333-333333333333';
const UOM_ID = '44444444-4444-4444-8444-444444444444';

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function line(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceLineKey: 'L1',
    legAllocationId: null,
    consignmentLineId: null,
    uomId: UOM_ID,
    quantityKind: 'load',
    quantity: '12.5',
    measuredKg: '12500.000',
    weightEvidence: null,
    predecessorLineId: null,
    predecessorKind: null,
    reasonCode: null,
    ...overrides,
  };
}

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: TRANSPORT_EVENT_RECORD_SCHEMA_VERSION,
    idempotencyKey: 'idem-0001',
    businessDate: '2024-03-05',
    reason: 'driver reported loading at dock 3',
    sourceContext: { documentId: 'ctx-driver-app', documentType: 'mobile-app', revision: '42' },
    tripId: TRIP_ID,
    routeRevisionId: ROUTE_REVISION_ID,
    stopId: STOP_ID,
    kind: 'load',
    sourceNamespace: 'driver-app',
    sourceEventKey: 'evt-0001',
    sourceDocument: { documentId: 'doc-0001', documentType: 'proof-of-load', revision: null },
    time: { state: 'known', occurredAt: '2024-03-05T09:55:00.000Z' },
    actorRole: 'driver',
    signerEvidence: null,
    previousEventId: null,
    lines: [line()],
    ...overrides,
  };
}

interface Harness {
  readonly handler: ReturnType<typeof createTransportEventRecordHandler>;
  readonly store: TransportEventRecordStore;
}

function makeHarness(): Harness {
  const store = createInMemoryTransportEventRecordStore();
  const handler = createTransportEventRecordHandler({ now: () => FIXED_NOW, store });
  return { handler, store };
}

async function captureError(run: () => Promise<unknown>): Promise<TransportEventRecordError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof TransportEventRecordError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the handler to reject, but it resolved');
}

describe('transport.event.record — 正常路径', () => {
  it('登记 load 事件并返回契约响应（回执/快照/行映射）', async () => {
    const { handler, store } = makeHarness();

    const response = await handler.handle(
      baseRequest({
        lines: [line(), line({ sourceLineKey: 'L2', quantity: '7', measuredKg: null })],
      }),
    );

    expect(response.schemaVersion).toBe(TRANSPORT_EVENT_RECORD_SCHEMA_VERSION);
    expect(isUuid(response.receiptId)).toBe(true);
    expect(isUuid(response.snapshotId)).toBe(true);
    expect(response.completedAt).toBe('2024-03-05T10:00:00.000Z');
    expect(response.replayed).toBe(false);
    expect(isUuid(response.result.eventId)).toBe(true);
    expect(response.result.interpretation).toBe('unadmitted');
    expect(response.result.inventoryEffect).toBe('none');
    expect(response.result.eventLineMappings).toHaveLength(2);
    expect(response.result.eventLineMappings[0]?.sourceLineKey).toBe('L1');
    expect(response.result.eventLineMappings[1]?.sourceLineKey).toBe('L2');
    expect(isUuid(response.result.eventLineMappings[0]?.eventLineId ?? '')).toBe(true);

    const stored = await store.findByIdempotencyKey('idem-0001');
    expect(stored?.response.receiptId).toBe(response.receiptId);
    expect(stored?.response.result.eventId).toBe(response.result.eventId);
  });

  it('登记 depart 事件且时间未知、无行时也成功', async () => {
    const { handler } = makeHarness();

    const response = await handler.handle(
      baseRequest({
        idempotencyKey: 'idem-depart-1',
        sourceEventKey: 'evt-depart-1',
        kind: 'depart',
        time: { state: 'unknown', reason: 'onboard clock was reset, no sync yet' },
        lines: [],
      }),
    );

    expect(isUuid(response.receiptId)).toBe(true);
    expect(response.result.eventLineMappings).toHaveLength(0);
    expect(response.completedAt).toBe('2024-03-05T10:00:00.000Z');
  });
});

describe('transport.event.record — 参数非法', () => {
  it('缺少 idempotencyKey 时返回 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const { handler } = makeHarness();
    const payload = baseRequest();
    delete payload.idempotencyKey;

    const error = await captureError(() => handler.handle(payload));
    expect(error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(error.status).toBe(400);
  });

  it('schemaVersion 不匹配时拒绝', async () => {
    const { handler } = makeHarness();
    const error = await captureError(() => handler.handle(baseRequest({ schemaVersion: 'u20-legacy.9' })));
    expect(error.code).toBe('UNSUPPORTED_SCHEMA_VERSION');
  });

  it('未定义字段、非法 uuid、非法数量格式均被拒绝', async () => {
    const { handler } = makeHarness();

    const unknownKey = await captureError(() =>
      handler.handle(baseRequest({ extraField: 'not-in-schema' })),
    );
    expect(unknownKey.code).toBe('INVALID_REQUEST');

    const badUuid = await captureError(() => handler.handle(baseRequest({ tripId: 'trip-1' })));
    expect(badUuid.code).toBe('INVALID_REQUEST');

    const badQuantity = await captureError(() =>
      handler.handle(baseRequest({ lines: [line({ quantity: '01.500' })] })),
    );
    expect(badQuantity.code).toBe('INVALID_REQUEST');
  });

  it('arrive 事件不允许携带行，时间落后容差之外视为非法', async () => {
    const { handler } = makeHarness();

    const linesOnArrive = await captureError(() => handler.handle(baseRequest({ kind: 'arrive' })));
    expect(linesOnArrive.code).toBe('INVALID_REQUEST');

    const futureTime = await captureError(() =>
      handler.handle(
        baseRequest({ time: { state: 'known', occurredAt: '2024-03-05T12:00:00.000Z' } }),
      ),
    );
    expect(futureTime.code).toBe('INVALID_REQUEST');
  });
});

describe('transport.event.record — 幂等与重复提交', () => {
  it('同一 idempotencyKey 重复提交返回同一回执且不新增事件', async () => {
    const { handler, store } = makeHarness();

    const first = await handler.handle(baseRequest());
    const second = await handler.handle(baseRequest());

    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.result.eventId).toBe(first.result.eventId);
    expect(second.result.eventLineMappings).toEqual(first.result.eventLineMappings);
    expect((await store.findByIdempotencyKey('idem-0001'))?.response.receiptId).toBe(first.receiptId);
  });

  it('同一 idempotencyKey 携带不同载荷时返回 IDEMPOTENCY_KEY_CONFLICT', async () => {
    const { handler } = makeHarness();

    await handler.handle(baseRequest());
    const error = await captureError(() =>
      handler.handle(baseRequest({ reason: 'different reason for the same idempotency key' })),
    );

    expect(error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(error.status).toBe(409);
  });

  it('同一 sourceEventKey 换 idempotencyKey 重新提交时返回 DUPLICATE_SOURCE_EVENT', async () => {
    const { handler } = makeHarness();

    const first = await handler.handle(baseRequest());
    const error = await captureError(() =>
      handler.handle(baseRequest({ idempotencyKey: 'idem-0002', reason: 'retry from another device' })),
    );

    expect(error.code).toBe('DUPLICATE_SOURCE_EVENT');
    expect(error.status).toBe(409);
    expect(error.details?.eventId).toBe(first.result.eventId);
  });
});
