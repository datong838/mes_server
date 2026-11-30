import { describe, expect, it } from 'vitest';
import {
  InMemoryIdempotencyRepo,
  InMemoryReservationRepo,
  createReleaseDimensionReservationHandler,
  type ReservationRecord,
} from './inventory.releaseDimensionReservation.handler.js';

function seedReservation(overrides: Partial<ReservationRecord> = {}): ReservationRecord {
  return {
    reservationId: 'res-001',
    dimension: 'warehouse:WH1',
    reservedQuantity: 10,
    releasedQuantity: 0,
    status: 'ACTIVE',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler(seed: ReservationRecord[] = [seedReservation()]) {
  const reservationRepo = new InMemoryReservationRepo(seed);
  const idempotencyRepo = new InMemoryIdempotencyRepo();
  const handler = createReleaseDimensionReservationHandler({
    reservationRepo,
    idempotencyRepo,
    now: () => new Date('2024-02-01T12:00:00.000Z'),
  });
  return { handler, reservationRepo, idempotencyRepo };
}

describe('inventory.releaseDimensionReservation', () => {
  it('releases a partial quantity successfully', async () => {
    const { handler, reservationRepo } = buildHandler();
    const result = await handler({
      reservationId: 'res-001',
      dimension: 'warehouse:WH1',
      quantity: 4,
      reason: 'order cancelled',
      idempotencyKey: 'idem-1',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.releasedQuantity).toBe(4);
      expect(result.data.remainingQuantity).toBe(6);
      expect(result.data.status).toBe('PARTIALLY_RELEASED');
      expect(result.data.releasedAt).toBe('2024-02-01T12:00:00.000Z');
    }
    const stored = await reservationRepo.findById('res-001');
    expect(stored?.releasedQuantity).toBe(4);
    expect(stored?.status).toBe('PARTIALLY_RELEASED');
  });

  it('rejects invalid arguments', async () => {
    const { handler } = buildHandler();

    const missingId = await handler({ dimension: 'warehouse:WH1', quantity: 1, idempotencyKey: 'k' });
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) expect(missingId.code).toBe('INVALID_ARGUMENT');

    const badQuantity = await handler({
      reservationId: 'res-001',
      dimension: 'warehouse:WH1',
      quantity: -3,
      idempotencyKey: 'k2',
    });
    expect(badQuantity.ok).toBe(false);
    if (!badQuantity.ok) expect(badQuantity.code).toBe('INVALID_ARGUMENT');

    const badDimension = await handler({
      reservationId: 'res-001',
      dimension: '1invalid dimension!',
      quantity: 1,
      idempotencyKey: 'k3',
    });
    expect(badDimension.ok).toBe(false);
    if (!badDimension.ok) expect(badDimension.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { handler, reservationRepo } = buildHandler();
    const payload = {
      reservationId: 'res-001',
      dimension: 'warehouse:WH1',
      quantity: 3,
      idempotencyKey: 'idem-dup',
    };

    const first = await handler(payload);
    const second = await handler(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
    const stored = await reservationRepo.findById('res-001');
    expect(stored?.releasedQuantity).toBe(3);

    const conflicting = await handler({ ...payload, quantity: 5 });
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) expect(conflicting.code).toBe('INVALID_ARGUMENT');
  });

  it('returns RESERVATION_NOT_FOUND for unknown reservation', async () => {
    const { handler } = buildHandler();
    const result = await handler({
      reservationId: 'missing',
      dimension: 'warehouse:WH1',
      quantity: 1,
      idempotencyKey: 'idem-missing',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('RESERVATION_NOT_FOUND');
  });

  it('fully releases and rejects further release', async () => {
    const { handler } = buildHandler();
    const full = await handler({
      reservationId: 'res-001',
      dimension: 'warehouse:WH1',
      quantity: 10,
      idempotencyKey: 'idem-full',
    });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.data.remainingQuantity).toBe(0);
      expect(full.data.status).toBe('RELEASED');
    }

    const again = await handler({
      reservationId: 'res-001',
      dimension: 'warehouse:WH1',
      quantity: 1,
      idempotencyKey: 'idem-full-2',
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe('RESERVATION_ALREADY_RELEASED');
  });
});
