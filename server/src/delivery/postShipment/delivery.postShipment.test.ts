import { describe, expect, it } from 'vitest';
import {
  InMemoryShipmentRepo,
  createPostShipmentHandler,
  type PostShipmentRequest,
} from './delivery.postShipment.handler.js';

function makeHandler() {
  const repo = new InMemoryShipmentRepo();
  let seq = 0;
  const handler = createPostShipmentHandler({
    repo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `shipment-${(seq += 1)}`,
  });
  return { handler, repo };
}

function validRequest(overrides: Partial<PostShipmentRequest> = {}): PostShipmentRequest {
  return {
    orderId: 'order-1001',
    carrier: 'SF-Express',
    trackingNo: 'SF1234567890',
    lines: [{ sku: 'SKU-A', quantity: 2 }],
    idempotencyKey: 'idem-abc-001',
    ...overrides,
  };
}

describe('delivery.postShipment handler', () => {
  it('creates a shipment on the happy path', async () => {
    const { handler } = makeHandler();
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.shipmentId).toBe('shipment-1');
    expect(result.value.orderId).toBe('order-1001');
    expect(result.value.status).toBe('CREATED');
    expect(result.value.trackingNo).toBe('SF1234567890');
    expect(result.value.createdAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.value.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments with MISSING_FIELD / INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();

    const missing = await handler.handle({ orderId: 'order-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('MISSING_FIELD');
      expect(missing.error.details?.fields).toEqual(
        expect.arrayContaining(['carrier', 'trackingNo', 'idempotencyKey', 'lines']),
      );
    }

    const badQty = await handler.handle(
      validRequest({ lines: [{ sku: 'SKU-A', quantity: 0 }] }),
    );
    expect(badQty.ok).toBe(false);
    if (!badQty.ok) {
      expect(badQty.error.code).toBe('INVALID_ARGUMENT');
      expect(badQty.error.details).toMatchObject({ index: 0, field: 'quantity' });
    }

    const notObject = await handler.handle('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('replays idempotently for the same idempotencyKey', async () => {
    const { handler } = makeHandler();
    const first = await handler.handle(validRequest());
    const second = await handler.handle(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.shipmentId).toBe(first.value.shipmentId);
    expect(second.value.idempotentReplay).toBe(true);
  });

  it('rejects a second shipment for the same order with DUPLICATE_SHIPMENT', async () => {
    const { handler } = makeHandler();
    const first = await handler.handle(validRequest());
    expect(first.ok).toBe(true);

    const dup = await handler.handle(validRequest({ idempotencyKey: 'idem-abc-002' }));
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.error.code).toBe('DUPLICATE_SHIPMENT');
      expect(dup.error.details?.orderId).toBe('order-1001');
    }
  });
});
