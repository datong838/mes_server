import { describe, expect, it } from 'vitest';
import {
  InMemoryIdempotencyStore,
  InMemoryStockSnapshotRepo,
  createReconcileDimensionAvailabilityHandler,
  type StockSnapshotRecord,
} from './inventory.reconcileDimensionAvailability.handler.js';

const TENANT = 'tenant-001';

function buildHandler(records: readonly StockSnapshotRecord[] = []) {
  return createReconcileDimensionAvailabilityHandler({
    repo: new InMemoryStockSnapshotRepo(records),
    idempotency: new InMemoryIdempotencyStore(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  });
}

const SAMPLE_RECORDS: readonly StockSnapshotRecord[] = [
  { tenantId: TENANT, dimension: 'warehouse', dimensionValue: 'WH-1', onHand: 100, reserved: 30 },
  { tenantId: TENANT, dimension: 'warehouse', dimensionValue: 'WH-1', onHand: 20, reserved: 5 },
  { tenantId: TENANT, dimension: 'warehouse', dimensionValue: 'WH-2', onHand: 50, reserved: 50 },
  { tenantId: 'other-tenant', dimension: 'warehouse', dimensionValue: 'WH-1', onHand: 999, reserved: 0 },
];

describe('inventory.reconcileDimensionAvailability', () => {
  it('reconciles availability for requested dimension values (happy path)', async () => {
    const handler = buildHandler(SAMPLE_RECORDS);
    const result = await handler.handle({
      tenantId: TENANT,
      dimension: 'warehouse',
      dimensionValues: ['WH-1', 'WH-2', 'WH-3'],
      idempotencyKey: 'idem-happy-1',
    });

    expect(result.status).toBe(200);
    if (!('rows' in result.body)) {
      throw new Error('expected success body');
    }
    const body = result.body;
    expect(body.tenantId).toBe(TENANT);
    expect(body.dimension).toBe('warehouse');
    expect(body.idempotentReplay).toBe(false);
    expect(body.reconciledAt).toBe('2024-01-01T00:00:00.000Z');

    const wh1 = body.rows.find((r) => r.dimensionValue === 'WH-1');
    const wh2 = body.rows.find((r) => r.dimensionValue === 'WH-2');
    const wh3 = body.rows.find((r) => r.dimensionValue === 'WH-3');
    expect(wh1).toBeDefined();
    expect(wh1?.onHand).toBe(120);
    expect(wh1?.reserved).toBe(35);
    expect(wh1?.available).toBe(85);
    expect(wh2?.available).toBe(0);
    expect(wh3?.onHand).toBe(0);
    expect(wh3?.available).toBe(0);
    expect(body.totalAvailable).toBe(85);
  });

  it('rejects invalid arguments with proper error codes', async () => {
    const handler = buildHandler(SAMPLE_RECORDS);

    const missingTenant = await handler.handle({
      dimension: 'warehouse',
      dimensionValues: ['WH-1'],
      idempotencyKey: 'idem-bad-1',
    });
    expect(missingTenant.status).toBe(400);
    expect('error' in missingTenant.body && missingTenant.body.error).toBe('MISSING_TENANT');

    const badDimension = await handler.handle({
      tenantId: TENANT,
      dimension: 'planet',
      dimensionValues: ['WH-1'],
      idempotencyKey: 'idem-bad-2',
    });
    expect(badDimension.status).toBe(400);
    expect('error' in badDimension.body && badDimension.body.error).toBe('UNSUPPORTED_DIMENSION');

    const emptyValues = await handler.handle({
      tenantId: TENANT,
      dimension: 'warehouse',
      dimensionValues: [],
      idempotencyKey: 'idem-bad-3',
    });
    expect(emptyValues.status).toBe(400);
    expect('error' in emptyValues.body && emptyValues.body.error).toBe('EMPTY_DIMENSION_VALUES');

    const missingIdem = await handler.handle({
      tenantId: TENANT,
      dimension: 'warehouse',
      dimensionValues: ['WH-1'],
    });
    expect(missingIdem.status).toBe(400);
    expect('error' in missingIdem.body && missingIdem.body.error).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  it('replays identical request idempotently and conflicts on payload change', async () => {
    const handler = buildHandler(SAMPLE_RECORDS);
    const request = {
      tenantId: TENANT,
      dimension: 'warehouse' as const,
      dimensionValues: ['WH-1', 'WH-2'],
      idempotencyKey: 'idem-dup-1',
    };

    const first = await handler.handle(request);
    expect(first.status).toBe(200);
    if (!('rows' in first.body)) {
      throw new Error('expected success body');
    }
    expect(first.body.idempotentReplay).toBe(false);

    const second = await handler.handle(request);
    expect(second.status).toBe(200);
    if (!('rows' in second.body)) {
      throw new Error('expected success body');
    }
    expect(second.body.idempotentReplay).toBe(true);
    expect(second.body.totalAvailable).toBe(first.body.totalAvailable);
    expect(second.body.reconciledAt).toBe(first.body.reconciledAt);

    const conflicting = await handler.handle({
      ...request,
      dimensionValues: ['WH-2'],
    });
    expect(conflicting.status).toBe(409);
    expect('error' in conflicting.body && conflicting.body.error).toBe('IDEMPOTENCY_CONFLICT');
  });
});
