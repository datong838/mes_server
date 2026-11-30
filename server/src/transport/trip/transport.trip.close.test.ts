import { describe, expect, it } from 'vitest';
import {
  createCloseTripHandler,
  createInMemoryTripRepo,
  isTransportError,
  type CloseTripRequest,
  type TripRecord,
} from './transport.trip.close.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function seedTrip(overrides: Partial<TripRecord> = {}): TripRecord {
  return {
    tripId: 'trip-1',
    tenantId: 'tenant-1',
    status: 'in_progress',
    closedAt: null,
    closeReason: null,
    version: 3,
    ...overrides,
  };
}

function buildHandler(seed: readonly TripRecord[] = [seedTrip()]) {
  const repo = createInMemoryTripRepo(seed);
  const handler = createCloseTripHandler({ repo, now: () => FIXED_NOW });
  return { repo, handler };
}

describe('transport.trip.close', () => {
  it('closes an in-progress trip (happy path)', async () => {
    const { handler, repo } = buildHandler();
    const req: CloseTripRequest = {
      tenantId: 'tenant-1',
      tripId: 'trip-1',
      closeReason: 'delivered',
      expectedVersion: 3,
    };

    const result = await handler.handle(req);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.data.status).toBe('closed');
    expect(result.data.closedAt).toBe(FIXED_NOW.toISOString());
    expect(result.data.closeReason).toBe('delivered');
    expect(result.data.version).toBe(4);
    expect(result.data.idempotentReplay).toBe(false);

    const persisted = await repo.findById('tenant-1', 'trip-1');
    expect(persisted).not.toBeNull();
    expect(persisted?.status).toBe('closed');
    expect(persisted?.version).toBe(4);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = buildHandler();

    const missingTrip = await handler.handle({ tenantId: 'tenant-1', tripId: '' });
    expect(missingTrip.ok).toBe(false);
    if (missingTrip.ok) {
      throw new Error('expected failure');
    }
    expect(missingTrip.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler.handle({
      tenantId: 'tenant-1',
      tripId: 'trip-1',
      expectedVersion: -1,
    });
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) {
      throw new Error('expected failure');
    }
    expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const badReason = await handler.handle({
      tenantId: 'tenant-1',
      tripId: 'trip-1',
      closeReason: 'x'.repeat(501),
    });
    expect(badReason.ok).toBe(false);
    if (badReason.ok) {
      throw new Error('expected failure');
    }
    expect(badReason.error.code).toBe('INVALID_ARGUMENT');
  });

  it('replays idempotently for a repeated submission with the same key', async () => {
    const { handler } = buildHandler();
    const req: CloseTripRequest = {
      tenantId: 'tenant-1',
      tripId: 'trip-1',
      closeReason: 'delivered',
      idempotencyKey: 'idem-abc',
    };

    const first = await handler.handle(req);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected success');
    }
    expect(first.data.idempotentReplay).toBe(false);

    const second = await handler.handle(req);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected success');
    }
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.closedAt).toBe(first.data.closedAt);
  });

  it('reports TRIP_NOT_FOUND and TRIP_ALREADY_CLOSED', async () => {
    const { handler } = buildHandler([
      seedTrip({ tripId: 'trip-closed', status: 'closed', closedAt: FIXED_NOW.toISOString(), version: 5 }),
    ]);

    const notFound = await handler.handle({ tenantId: 'tenant-1', tripId: 'missing' });
    expect(notFound.ok).toBe(false);
    if (notFound.ok) {
      throw new Error('expected failure');
    }
    expect(notFound.error.code).toBe('TRIP_NOT_FOUND');

    const alreadyClosed = await handler.handle({ tenantId: 'tenant-1', tripId: 'trip-closed' });
    expect(alreadyClosed.ok).toBe(false);
    if (alreadyClosed.ok) {
      throw new Error('expected failure');
    }
    expect(alreadyClosed.error.code).toBe('TRIP_ALREADY_CLOSED');
  });

  it('detects version conflicts and idempotency key reuse across trips', async () => {
    const { handler } = buildHandler([
      seedTrip({ tripId: 'trip-1', version: 3 }),
      seedTrip({ tripId: 'trip-2', version: 1 }),
    ]);

    const conflict = await handler.handle({
      tenantId: 'tenant-1',
      tripId: 'trip-1',
      expectedVersion: 99,
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) {
      throw new Error('expected failure');
    }
    expect(conflict.error.code).toBe('VERSION_CONFLICT');

    const first = await handler.handle({
      tenantId: 'tenant-1',
      tripId: 'trip-1',
      idempotencyKey: 'shared-key',
    });
    expect(first.ok).toBe(true);

    const reused = await handler.handle({
      tenantId: 'tenant-1',
      tripId: 'trip-2',
      idempotencyKey: 'shared-key',
    });
    expect(reused.ok).toBe(false);
    if (reused.ok) {
      throw new Error('expected failure');
    }
    expect(reused.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('isTransportError narrows error unions generically', () => {
    const err = { code: 'TRIP_NOT_FOUND', message: 'nope' } as const;
    const value: { ok: true } | typeof err = err;
    expect(isTransportError(value)).toBe(true);
    expect(isTransportError({ ok: true })).toBe(false);
  });
});
