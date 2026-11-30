import { describe, expect, it } from 'vitest';
import {
  registerUnplannedHandler,
  type Clock,
  type IdGenerator,
  type ReceiptRecord,
  type ReceiptRepo,
} from './receipt.registerUnplanned.handler.js';

class InMemoryReceiptRepo implements ReceiptRepo {
  readonly receipts = new Map<string, ReceiptRecord>();
  readonly warehouses = new Set<string>(['WH-001']);
  insertCalls = 0;

  async findWarehouseById(warehouseId: string): Promise<{ id: string } | null> {
    return this.warehouses.has(warehouseId) ? { id: warehouseId } : null;
  }

  async findReceiptByRequestId(requestId: string): Promise<ReceiptRecord | null> {
    for (const record of this.receipts.values()) {
      if (record.requestId === requestId) {
        return record;
      }
    }
    return null;
  }

  async insertReceipt(record: ReceiptRecord): Promise<void> {
    this.insertCalls += 1;
    this.receipts.set(record.receiptId, record);
  }
}

const fixedClock: Clock = { now: () => new Date('2024-05-01T10:00:00.000Z') };

function makeIds(): IdGenerator {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `RCPT-${String(n).padStart(4, '0')}`;
    },
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: 'REQ-0001',
    warehouseId: 'WH-001',
    supplierId: 'SUP-01',
    receiptType: 'UNPLANNED',
    receivedAt: '2024-05-01T09:30:00.000Z',
    lines: [
      { sku: 'SKU-A', quantity: 5, uom: 'EA', lotNo: 'LOT-1' },
      { sku: 'SKU-B', quantity: 2.5, uom: 'KG' },
    ],
    ...overrides,
  };
}

describe('receipt.registerUnplanned handler', () => {
  it('registers an unplanned receipt on the happy path', async () => {
    const repo = new InMemoryReceiptRepo();
    const result = await registerUnplannedHandler(validRequest(), repo, fixedClock, makeIds());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.receiptId).toBe('RCPT-0001');
    expect(result.value.requestId).toBe('REQ-0001');
    expect(result.value.status).toBe('REGISTERED');
    expect(result.value.lineCount).toBe(2);
    expect(result.value.totalQuantity).toBe(7.5);
    expect(result.value.createdAt).toBe('2024-05-01T10:00:00.000Z');
    expect(repo.insertCalls).toBe(1);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = new InMemoryReceiptRepo();

    const missingLines = await registerUnplannedHandler(
      validRequest({ lines: [] }),
      repo,
      fixedClock,
      makeIds(),
    );
    expect(missingLines.ok).toBe(false);
    if (!missingLines.ok) {
      expect(missingLines.code).toBe('INVALID_ARGUMENT');
    }

    const badQuantity = await registerUnplannedHandler(
      validRequest({ lines: [{ sku: 'SKU-A', quantity: -1, uom: 'EA' }] }),
      repo,
      fixedClock,
      makeIds(),
    );
    expect(badQuantity.ok).toBe(false);
    if (!badQuantity.ok) {
      expect(badQuantity.code).toBe('INVALID_ARGUMENT');
    }

    const badDate = await registerUnplannedHandler(
      validRequest({ receivedAt: 'not-a-date' }),
      repo,
      fixedClock,
      makeIds(),
    );
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.code).toBe('INVALID_ARGUMENT');
    }

    expect(repo.insertCalls).toBe(0);
  });

  it('is idempotent for duplicate requestId submissions', async () => {
    const repo = new InMemoryReceiptRepo();
    const ids = makeIds();

    const first = await registerUnplannedHandler(validRequest(), repo, fixedClock, ids);
    const second = await registerUnplannedHandler(validRequest(), repo, fixedClock, ids);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.createdAt).toBe(first.value.createdAt);
    expect(repo.insertCalls).toBe(1);
    expect(repo.receipts.size).toBe(1);
  });

  it('returns WAREHOUSE_NOT_FOUND when warehouse does not exist', async () => {
    const repo = new InMemoryReceiptRepo();
    const result = await registerUnplannedHandler(
      validRequest({ warehouseId: 'WH-404' }),
      repo,
      fixedClock,
      makeIds(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('WAREHOUSE_NOT_FOUND');
    }
    expect(repo.insertCalls).toBe(0);
  });
});
