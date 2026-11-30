import { describe, expect, it } from 'vitest';
import {
  createInMemoryIdempotencyStore,
  createInMemoryWarehouseRepo,
  createReviseDraftHandler,
  isHandlerError,
  type HandlerResult,
  type WarehouseDraft,
} from './master.warehouse.reviseDraft.handler.js';

function seedDraft(): WarehouseDraft {
  return {
    id: 'wh-1',
    code: 'WH001',
    name: 'Main Warehouse',
    address: 'Shanghai',
    status: 'draft',
    version: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function makeHandler(seed: WarehouseDraft[] = [seedDraft()]) {
  let seq = 0;
  return createReviseDraftHandler({
    repo: createInMemoryWarehouseRepo(seed),
    idempotency: createInMemoryIdempotencyStore(),
    newId: () => `receipt-${++seq}`,
    now: () => '2024-02-01T00:00:00.000Z',
  });
}

function expectOk(result: HandlerResult) {
  if (isHandlerError(result)) {
    throw new Error(`expected ok but got error ${result.code}: ${result.message}`);
  }
  return result.data;
}

describe('master.warehouse.reviseDraft', () => {
  it('revises a draft successfully (normal path)', async () => {
    const handler = makeHandler();
    const result = await handler({
      idempotencyKey: 'key-1',
      warehouseId: 'wh-1',
      expectedVersion: 1,
      patch: { name: 'Renamed Warehouse', status: 'active' },
    });
    const data = expectOk(result);
    expect(data.resultKind).toBe('revised');
    expect(data.idempotencyKey).toBe('key-1');
    expect(data.receiptId).toBe('receipt-1');
    expect(data.warehouse.name).toBe('Renamed Warehouse');
    expect(data.warehouse.status).toBe('active');
    expect(data.warehouse.address).toBe('Shanghai');
    expect(data.warehouse.version).toBe(2);
    expect(data.warehouse.updatedAt).toBe('2024-02-01T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const handler = makeHandler();

    const missingKey = await handler({
      warehouseId: 'wh-1',
      expectedVersion: 1,
      patch: { name: 'x' },
    });
    expect(isHandlerError(missingKey)).toBe(true);
    if (isHandlerError(missingKey)) {
      expect(missingKey.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler({
      idempotencyKey: 'key-2',
      warehouseId: 'wh-1',
      expectedVersion: -1,
      patch: { name: 'x' },
    });
    expect(isHandlerError(badVersion)).toBe(true);
    if (isHandlerError(badVersion)) {
      expect(badVersion.code).toBe('INVALID_ARGUMENT');
    }

    const emptyPatch = await handler({
      idempotencyKey: 'key-3',
      warehouseId: 'wh-1',
      expectedVersion: 1,
      patch: {},
    });
    expect(isHandlerError(emptyPatch)).toBe(true);
    if (isHandlerError(emptyPatch)) {
      expect(emptyPatch.code).toBe('INVALID_ARGUMENT');
    }

    const badStatus = await handler({
      idempotencyKey: 'key-4',
      warehouseId: 'wh-1',
      expectedVersion: 1,
      patch: { status: 'archived' },
    });
    expect(isHandlerError(badStatus)).toBe(true);
    if (isHandlerError(badStatus)) {
      expect(badStatus.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('replays the same idempotency key without double-applying', async () => {
    const handler = makeHandler();
    const req = {
      idempotencyKey: 'key-dup',
      warehouseId: 'wh-1',
      expectedVersion: 1,
      patch: { name: 'Once Only' },
    };

    const first = expectOk(await handler(req));
    expect(first.resultKind).toBe('revised');
    expect(first.warehouse.version).toBe(2);

    const second = expectOk(await handler(req));
    expect(second.resultKind).toBe('replayed');
    expect(second.warehouse.version).toBe(2);
    expect(second.warehouse.name).toBe('Once Only');
    expect(second.idempotencyKey).toBe('key-dup');

    const mismatch = await handler({ ...req, patch: { name: 'Different' } });
    expect(isHandlerError(mismatch)).toBe(true);
    if (isHandlerError(mismatch)) {
      expect(mismatch.code).toBe('IDEMPOTENCY_MISMATCH');
    }
  });

  it('returns NOT_FOUND and CONFLICT for missing draft / stale version', async () => {
    const handler = makeHandler();

    const notFound = await handler({
      idempotencyKey: 'key-nf',
      warehouseId: 'wh-missing',
      expectedVersion: 1,
      patch: { name: 'x' },
    });
    expect(isHandlerError(notFound)).toBe(true);
    if (isHandlerError(notFound)) {
      expect(notFound.code).toBe('NOT_FOUND');
    }

    const conflict = await handler({
      idempotencyKey: 'key-cf',
      warehouseId: 'wh-1',
      expectedVersion: 99,
      patch: { name: 'x' },
    });
    expect(isHandlerError(conflict)).toBe(true);
    if (isHandlerError(conflict)) {
      expect(conflict.code).toBe('CONFLICT');
    }
  });
});
