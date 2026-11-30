import { describe, expect, it } from 'vitest';
import {
  createInMemoryRepo,
  handler,
  isReviseDraftError,
  ReviseDraftError,
  type ReviseDraftDeps,
  type ReviseDraftRequest,
  type StoredOrderDraft,
} from './purchase.order.reviseDraft.handler.js';

function seedDraft(): StoredOrderDraft {
  return {
    orderId: 'PO-1001',
    version: 1,
    lines: [{ lineId: 'L1', skuId: 'SKU-A', quantity: 2, unitPrice: 10 }],
    totalAmount: 20,
  };
}

function makeDeps(seed?: StoredOrderDraft[]): ReviseDraftDeps {
  let counter = 0;
  return {
    repo: createInMemoryRepo(seed),
    newId: () => `receipt-${++counter}`,
  };
}

function validRequest(overrides?: Partial<ReviseDraftRequest>): ReviseDraftRequest {
  return {
    orderId: 'PO-1001',
    expectedVersion: 1,
    idempotencyKey: 'idem-1',
    lines: [
      { lineId: 'L1', skuId: 'SKU-A', quantity: 3, unitPrice: 12.5 },
      { lineId: 'L2', skuId: 'SKU-B', quantity: 1, unitPrice: 5 },
    ],
    remark: '修订备注',
    ...overrides,
  };
}

async function expectReviseError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (err) {
    expect(isReviseDraftError(err)).toBe(true);
    if (isReviseDraftError(err)) {
      expect(err.code).toBe(code);
    }
    return;
  }
  throw new Error(`期望抛出错误 ${code}，但未抛出`);
}

describe('purchase.order.reviseDraft', () => {
  it('正常路径：修订草稿成功并返回新版本与总额', async () => {
    const deps = makeDeps([seedDraft()]);
    const resp = await handler(validRequest(), deps);
    expect(resp.resultKind).toBe('revised');
    expect(resp.orderId).toBe('PO-1001');
    expect(resp.version).toBe(2);
    expect(resp.totalAmount).toBe(42.5);
    expect(resp.receiptId).toBe('receipt-1');
    expect(resp.idempotencyKey).toBe('idem-1');

    const stored = await deps.repo.findDraft('PO-1001');
    expect(stored?.version).toBe(2);
    expect(stored?.lines).toHaveLength(2);
  });

  it('参数非法：缺少 orderId / lines 为空 / 数量非法均报 INVALID_ARGUMENT', async () => {
    const deps = makeDeps([seedDraft()]);

    await expectReviseError(
      handler({ ...validRequest(), orderId: '' }, deps),
      'INVALID_ARGUMENT',
    );
    await expectReviseError(
      handler({ ...validRequest(), lines: [] }, deps),
      'INVALID_ARGUMENT',
    );
    await expectReviseError(
      handler(
        {
          ...validRequest(),
          lines: [{ lineId: 'L1', skuId: 'SKU-A', quantity: -1, unitPrice: 10 }],
        },
        deps,
      ),
      'INVALID_ARGUMENT',
    );
    await expectReviseError(handler(null, deps), 'INVALID_ARGUMENT');
  });

  it('重复提交：相同幂等键返回 replayed 且不重复改版本', async () => {
    const deps = makeDeps([seedDraft()]);
    const first = await handler(validRequest(), deps);
    const second = await handler(validRequest(), deps);

    expect(first.resultKind).toBe('revised');
    expect(second.resultKind).toBe('replayed');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(first.version);

    const stored = await deps.repo.findDraft('PO-1001');
    expect(stored?.version).toBe(2);
  });

  it('版本冲突与订单不存在分别返回 VERSION_CONFLICT / ORDER_NOT_FOUND', async () => {
    const deps = makeDeps([seedDraft()]);
    await expectReviseError(
      handler(validRequest({ expectedVersion: 9 }), deps),
      'VERSION_CONFLICT',
    );
    await expectReviseError(
      handler(validRequest({ orderId: 'PO-404' }), deps),
      'ORDER_NOT_FOUND',
    );
  });

  it('幂等键被其他订单占用时报 IDEMPOTENCY_CONFLICT', async () => {
    const deps = makeDeps([seedDraft()]);
    await handler(validRequest(), deps);
    await expectReviseError(
      handler(validRequest({ orderId: 'PO-2002' }), deps),
      'IDEMPOTENCY_CONFLICT',
    );
  });

  it('错误类型守卫可识别 ReviseDraftError', () => {
    const err = new ReviseDraftError('INVALID_ARGUMENT', 'bad');
    expect(isReviseDraftError(err)).toBe(true);
    expect(isReviseDraftError(new Error('x'))).toBe(false);
  });
});
