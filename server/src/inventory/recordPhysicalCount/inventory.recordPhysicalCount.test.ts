import { describe, expect, it } from 'vitest';
import {
  InMemoryPhysicalCountRepo,
  recordPhysicalCount,
  type RecordPhysicalCountRequest,
  type StockSnapshot,
} from './inventory.recordPhysicalCount.handler.js';

function makeSnapshots(): StockSnapshot[] {
  return [
    { skuId: 'SKU-1', locationId: 'A-01', onHandQty: 10 },
    { skuId: 'SKU-2', locationId: 'DEFAULT', onHandQty: 5 },
  ];
}

function makeRequest(overrides: Partial<RecordPhysicalCountRequest> = {}): RecordPhysicalCountRequest {
  return {
    tenantId: 'T-1',
    warehouseId: 'W-1',
    countId: 'C-1',
    idempotencyKey: 'IDEM-1',
    countedBy: 'user-1',
    lines: [
      { skuId: 'SKU-1', locationId: 'A-01', countedQty: 8 },
      { skuId: 'SKU-2', countedQty: 7 },
    ],
    ...overrides,
  };
}

function makeDeps(): { repo: InMemoryPhysicalCountRepo; newId: () => string; now: () => Date } {
  let seq = 0;
  return {
    repo: new InMemoryPhysicalCountRepo({ snapshots: makeSnapshots() }),
    newId: () => `line-${(seq += 1)}`,
    now: () => new Date('2024-05-01T00:00:00.000Z'),
  };
}

describe('inventory.recordPhysicalCount', () => {
  it('records a physical count and computes variances', async () => {
    const deps = makeDeps();
    const result = await recordPhysicalCount(makeRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.status).toBe('RECORDED');
    expect(result.value.countId).toBe('C-1');
    expect(result.value.lines).toHaveLength(2);
    expect(result.value.lines[0]).toMatchObject({
      skuId: 'SKU-1',
      locationId: 'A-01',
      countedQty: 8,
      systemQty: 10,
      varianceQty: -2,
    });
    expect(result.value.lines[1]).toMatchObject({
      skuId: 'SKU-2',
      locationId: 'DEFAULT',
      countedQty: 7,
      systemQty: 5,
      varianceQty: 2,
    });
    expect(result.value.totalVarianceQty).toBe(0);
    expect(result.value.recordedAt).toBe('2024-05-01T00:00:00.000Z');
    expect(result.value.idempotentReplay).toBe(false);
    expect(deps.repo.saveCalls).toBe(1);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();

    const emptyLines = await recordPhysicalCount(makeRequest({ lines: [] }), deps);
    expect(emptyLines.ok).toBe(false);
    if (!emptyLines.ok) {
      expect(emptyLines.error.code).toBe('INVALID_ARGUMENT');
    }

    const badQty = await recordPhysicalCount(
      makeRequest({ lines: [{ skuId: 'SKU-1', countedQty: -1 }] }),
      deps,
    );
    expect(badQty.ok).toBe(false);
    if (!badQty.ok) {
      expect(badQty.error.code).toBe('INVALID_ARGUMENT');
    }

    const missingKey = await recordPhysicalCount(
      makeRequest({ idempotencyKey: '   ' }),
      deps,
    );
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('INVALID_ARGUMENT');
    }

    expect(deps.repo.saveCalls).toBe(0);
  });

  it('returns NOT_FOUND when a stock snapshot is missing', async () => {
    const deps = makeDeps();
    const result = await recordPhysicalCount(
      makeRequest({ lines: [{ skuId: 'SKU-UNKNOWN', countedQty: 1 }] }),
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
    expect(deps.repo.saveCalls).toBe(0);
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const first = await recordPhysicalCount(makeRequest(), deps);
    expect(first.ok).toBe(true);

    const second = await recordPhysicalCount(makeRequest(), deps);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.countId).toBe(first.value.countId);
    expect(second.value.lines).toEqual(first.value.lines);
    expect(deps.repo.saveCalls).toBe(1);
  });
});
