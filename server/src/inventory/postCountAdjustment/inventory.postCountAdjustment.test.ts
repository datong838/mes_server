import { describe, expect, it } from 'vitest';
import {
  InventoryError,
  postCountAdjustment,
  type AdjustmentRecord,
  type HandlerDeps,
  type InventoryRepo,
  type PostCountAdjustmentInput,
} from './inventory.postCountAdjustment.handler.js';

function makeRepo(seedCounts: Array<{ tenantId: string; warehouseId: string; countId: string; status: string }> = []): InventoryRepo {
  const byIdempotency = new Map<string, AdjustmentRecord>();
  const counts = new Map<string, { countId: string; status: string }>();
  for (const c of seedCounts) {
    counts.set(`${c.tenantId}::${c.warehouseId}::${c.countId}`, {
      countId: c.countId,
      status: c.status,
    });
  }
  return {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      return byIdempotency.get(`${tenantId}::${idempotencyKey}`) ?? null;
    },
    async findCount(tenantId, warehouseId, countId) {
      return counts.get(`${tenantId}::${warehouseId}::${countId}`) ?? null;
    },
    async saveAdjustment(record) {
      byIdempotency.set(`${record.tenantId}::${record.idempotencyKey}`, record);
      counts.set(`${record.tenantId}::${record.warehouseId}::${record.countId}`, {
        countId: record.countId,
        status: 'posted',
      });
    },
  };
}

function makeDeps(repo: InventoryRepo): HandlerDeps {
  let seq = 0;
  return {
    repo,
    newId: () => `adj-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

function baseInput(overrides: Partial<PostCountAdjustmentInput> = {}): PostCountAdjustmentInput {
  return {
    tenantId: 't1',
    warehouseId: 'w1',
    countId: 'c1',
    idempotencyKey: 'idem-1',
    operatorId: 'u1',
    lines: [
      { sku: 'sku-a', locationId: 'loc-1', countedQty: 10, systemQty: 7 },
      { sku: 'sku-b', locationId: 'loc-1', countedQty: 3, systemQty: 5 },
    ],
    ...overrides,
  };
}

const seeded = [{ tenantId: 't1', warehouseId: 'w1', countId: 'c1', status: 'counting' }];

describe('inventory.postCountAdjustment', () => {
  it('posts an adjustment and computes deltas', async () => {
    const repo = makeRepo(seeded);
    const deps = makeDeps(repo);
    const result = await postCountAdjustment(baseInput(), deps);

    expect(result.status).toBe('posted');
    expect(result.adjustmentId).toBe('adj-1');
    expect(result.replayed).toBe(false);
    expect(result.lines).toHaveLength(2);
    expect(result.lines[0]?.deltaQty).toBe(3);
    expect(result.lines[1]?.deltaQty).toBe(-2);
    expect(result.totalDeltaQty).toBe(1);
    expect(result.postedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const repo = makeRepo(seeded);
    const deps = makeDeps(repo);

    await expect(
      postCountAdjustment(baseInput({ lines: [] }), deps),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      postCountAdjustment(
        baseInput({ lines: [{ sku: 'sku-a', locationId: 'loc-1', countedQty: -1, systemQty: 0 }] }),
        deps,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      postCountAdjustment(baseInput({ idempotencyKey: '' }), deps),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      postCountAdjustment(
        baseInput({
          lines: [
            { sku: 'sku-a', locationId: 'loc-1', countedQty: 1, systemQty: 1 },
            { sku: 'sku-a', locationId: 'loc-1', countedQty: 2, systemQty: 2 },
          ],
        }),
        deps,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('is idempotent on repeated submission with same idempotency key', async () => {
    const repo = makeRepo(seeded);
    const deps = makeDeps(repo);

    const first = await postCountAdjustment(baseInput(), deps);
    const second = await postCountAdjustment(baseInput(), deps);

    expect(second.replayed).toBe(true);
    expect(second.adjustmentId).toBe(first.adjustmentId);
    expect(second.totalDeltaQty).toBe(first.totalDeltaQty);
    expect(second.postedAt).toBe(first.postedAt);
  });

  it('returns NOT_FOUND when count does not exist', async () => {
    const repo = makeRepo([]);
    const deps = makeDeps(repo);

    await expect(postCountAdjustment(baseInput(), deps)).rejects.toBeInstanceOf(InventoryError);
    await expect(postCountAdjustment(baseInput(), deps)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns CONFLICT when count already posted', async () => {
    const repo = makeRepo([{ tenantId: 't1', warehouseId: 'w1', countId: 'c1', status: 'posted' }]);
    const deps = makeDeps(repo);

    await expect(postCountAdjustment(baseInput(), deps)).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});
