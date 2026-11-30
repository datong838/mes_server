import { describe, expect, it } from 'vitest';
import {
  InMemoryPieceShipmentRepo,
  PostPieceShipmentService,
  postPieceShipmentHandler,
  type PostPieceShipmentResponse,
} from './delivery.postPieceShipment.handler.js';

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    shipmentId: 'SHP-1001',
    orderId: 'ORD-2001',
    carrierCode: 'SF',
    idempotencyKey: 'idem-abc-001',
    lines: [
      { pieceId: 'P-1', quantity: 2, weightKg: 1.5 },
      { pieceId: 'P-2', quantity: 3, weightKg: 2.5 },
    ],
    postedAt: '2024-05-01T10:00:00.000Z',
    ...overrides,
  };
}

describe('delivery.postPieceShipment handler', () => {
  it('posts a piece shipment successfully (happy path)', async () => {
    const repo = new InMemoryPieceShipmentRepo();
    const out = await postPieceShipmentHandler(validRequest(), { repo, requestId: 'req-1' });

    expect(out.status).toBe(200);
    const body = out.body as PostPieceShipmentResponse;
    expect(body.status).toBe('posted');
    expect(body.shipmentId).toBe('SHP-1001');
    expect(body.orderId).toBe('ORD-2001');
    expect(body.carrierCode).toBe('SF');
    expect(body.totalQuantity).toBe(5);
    expect(body.totalWeightKg).toBe(4);
    expect(body.postedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(body.idempotencyKey).toBe('idem-abc-001');
  });

  it('rejects invalid arguments with 400 and a typed error code', async () => {
    const repo = new InMemoryPieceShipmentRepo();

    const missing = await postPieceShipmentHandler(validRequest({ orderId: '' }), { repo });
    expect(missing.status).toBe(400);
    expect((missing.body as { error: { code: string } }).error.code).toBe('MISSING_FIELD');

    const emptyLines = await postPieceShipmentHandler(validRequest({ lines: [] }), { repo });
    expect(emptyLines.status).toBe(400);
    expect((emptyLines.body as { error: { code: string } }).error.code).toBe('EMPTY_LINES');

    const badLine = await postPieceShipmentHandler(
      validRequest({ lines: [{ pieceId: 'P-1', quantity: -1 }] }),
      { repo },
    );
    expect(badLine.status).toBe(400);
    expect((badLine.body as { error: { code: string } }).error.code).toBe('INVALID_LINE');

    const notObject = await postPieceShipmentHandler('nope', { repo });
    expect(notObject.status).toBe(400);
    expect((notObject.body as { error: { code: string } }).error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission with the same idempotencyKey', async () => {
    const repo = new InMemoryPieceShipmentRepo();
    const service = new PostPieceShipmentService(repo);

    const first = await service.execute(validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.status).toBe('posted');

    const second = await service.execute(validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.status).toBe('duplicate');
    expect(second.value.shipmentId).toBe(first.value.shipmentId);
    expect(second.value.totalQuantity).toBe(first.value.totalQuantity);
    expect(second.value.postedAt).toBe(first.value.postedAt);
  });

  it('returns 409 when the same idempotencyKey is reused for a different payload', async () => {
    const repo = new InMemoryPieceShipmentRepo();
    const service = new PostPieceShipmentService(repo);

    const first = await service.execute(validRequest());
    expect(first.ok).toBe(true);

    const conflict = await service.execute(validRequest({ shipmentId: 'SHP-9999' }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('CONFLICT_IDEMPOTENCY');

    const out = await postPieceShipmentHandler(validRequest({ shipmentId: 'SHP-9999' }), { repo });
    expect(out.status).toBe(409);
  });
});
