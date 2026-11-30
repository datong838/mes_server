import { describe, expect, it } from 'vitest';
import {
  TransportError,
  cancelUnstartedTrip,
  handleCancelUnstartedTrip,
  newIdempotencyKey,
  validateRequest,
  type CancelUnstartedResponse,
  type Clock,
  type HandlerDeps,
  type IdempotencyRepo,
  type TripRecord,
  type TripRepo,
} from './transport.trip.cancelUnstarted.handler.js';

interface StoredIdem {
  requestHash: string;
  response: CancelUnstartedResponse;
}

function makeDeps(seed: TripRecord[]): {
  deps: HandlerDeps;
  trips: Map<string, TripRecord>;
  idem: Map<string, StoredIdem>;
} {
  const trips = new Map<string, TripRecord>();
  for (const t of seed) {
    trips.set(`${t.tenantId}:${t.tripId}`, { ...t });
  }
  const idem = new Map<string, StoredIdem>();

  const tripRepo: TripRepo = {
    async findById(tenantId: string, tripId: string): Promise<TripRecord | null> {
      const found = trips.get(`${tenantId}:${tripId}`);
      return found ? { ...found } : null;
    },
    async save(record: TripRecord): Promise<void> {
      trips.set(`${record.tenantId}:${record.tripId}`, { ...record });
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(tenantId: string, key: string): Promise<StoredIdem | null> {
      const found = idem.get(`${tenantId}:${key}`);
      return found ? { requestHash: found.requestHash, response: { ...found.response } } : null;
    },
    async put(
      tenantId: string,
      key: string,
      requestHash: string,
      response: CancelUnstartedResponse,
    ): Promise<void> {
      idem.set(`${tenantId}:${key}`, { requestHash, response: { ...response } });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date('2024-05-01T10:00:00.000Z');
    },
  };

  return { deps: { tripRepo, idempotencyRepo, clock }, trips, idem };
}

function scheduledTrip(): TripRecord {
  return {
    tripId: 'trip-1',
    tenantId: 'tenant-1',
    status: 'SCHEDULED',
    startedAt: null,
    cancelledAt: null,
    cancelReason: null,
    version: 1,
  };
}

function validBody(): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    tripId: 'trip-1',
    reason: 'customer request',
    idempotencyKey: 'idem-1',
    operatorId: 'op-1',
  };
}

describe('transport.trip.cancelUnstarted', () => {
  it('cancels a scheduled trip (happy path)', async () => {
    const { deps, trips } = makeDeps([scheduledTrip()]);
    const res = await cancelUnstartedTrip(validBody(), deps);

    expect(res.tripId).toBe('trip-1');
    expect(res.status).toBe('CANCELLED');
    expect(res.cancelReason).toBe('customer request');
    expect(res.cancelledAt).toBe('2024-05-01T10:00:00.000Z');
    expect(res.idempotentReplay).toBe(false);

    const stored = trips.get('tenant-1:trip-1');
    expect(stored?.status).toBe('CANCELLED');
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid request payloads', async () => {
    const { deps } = makeDeps([scheduledTrip()]);

    await expect(cancelUnstartedTrip(null, deps)).rejects.toBeInstanceOf(TransportError);
    await expect(cancelUnstartedTrip({}, deps)).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      status: 400,
    });

    const missingReason = { ...validBody(), reason: '   ' };
    await expect(cancelUnstartedTrip(missingReason, deps)).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });

    expect(() => validateRequest(42)).toThrow(TransportError);
  });

  it('replays idempotently on duplicate submission', async () => {
    const { deps, trips } = makeDeps([scheduledTrip()]);
    const first = await cancelUnstartedTrip(validBody(), deps);
    const second = await cancelUnstartedTrip(validBody(), deps);

    expect(first.idempotentReplay).toBe(false);
    expect(second.idempotentReplay).toBe(true);
    expect(second.cancelledAt).toBe(first.cancelledAt);
    expect(trips.get('tenant-1:trip-1')?.version).toBe(2);
  });

  it('rejects idempotency key reuse with different payload', async () => {
    const { deps } = makeDeps([scheduledTrip()]);
    await cancelUnstartedTrip(validBody(), deps);

    const conflicting = { ...validBody(), reason: 'different reason' };
    await expect(cancelUnstartedTrip(conflicting, deps)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      status: 409,
    });
  });

  it('rejects already started trips and missing trips', async () => {
    const started: TripRecord = {
      ...scheduledTrip(),
      status: 'STARTED',
      startedAt: '2024-04-30T08:00:00.000Z',
    };
    const { deps } = makeDeps([started]);

    await expect(cancelUnstartedTrip(validBody(), deps)).rejects.toMatchObject({
      code: 'TRIP_ALREADY_STARTED',
      status: 409,
    });

    const missing = { ...validBody(), tripId: 'trip-unknown' };
    await expect(cancelUnstartedTrip(missing, deps)).rejects.toMatchObject({
      code: 'TRIP_NOT_FOUND',
      status: 404,
    });
  });

  it('maps errors to HTTP-like responses and accepts idempotency header', async () => {
    const { deps } = makeDeps([scheduledTrip()]);

    const ok = await handleCancelUnstartedTrip(
      {
        body: {
          tenantId: 'tenant-1',
          tripId: 'trip-1',
          reason: 'customer request',
          operatorId: 'op-1',
        },
        headers: { 'idempotency-key': 'hdr-key-1' },
      },
      deps,
    );
    expect(ok.status).toBe(200);
    const okBody = ok.body as CancelUnstartedResponse;
    expect(okBody.status).toBe('CANCELLED');

    const bad = await handleCancelUnstartedTrip({ body: {}, headers: {} }, deps);
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });

    expect(newIdempotencyKey().length).toBeGreaterThan(0);
  });
});
