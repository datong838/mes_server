import { describe, expect, it } from 'vitest';
import {
  ErrorCodes,
  HandlerError,
  InMemoryIdempotencyRepo,
  InMemoryOrderRepo,
  createReviseDraftHandler,
  type DraftOrder,
} from './subcontract.order.reviseDraft.handler.js';

const FIXED_NOW = new Date('2024-05-06T07:08:09.123Z');
const ORDER_ID = 'order-1';

/**
 * 2026-11-30 重写：原测试引用的是另一套符号（reviseDraft/validateReviseDraftRequest/
 * ReviseDraftError/SubcontractOrderDraft/DraftStore/createInMemoryDraftStore），
 * 而实现里是 createReviseDraftHandler + OrderRepo/IdempotencyRepo + HandlerError，
 * 且错误是 **throw** 而不是返回 {ok:false}——类型 21 处报错、运行也不通。
 * 现按真实契约重写。
 */
function seedOrder(overrides: Partial<DraftOrder> = {}): DraftOrder {
  return {
    orderId: ORDER_ID,
    title: '原始标题',
    supplierId: 'SUP-1',
    currency: 'CNY',
    totalAmount: 1000,
    remark: '',
    status: 'draft',
    version: 1,
    updatedAt: '2024-05-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeHandler(seed?: DraftOrder) {
  const orderRepo = new InMemoryOrderRepo();
  const idempotencyRepo = new InMemoryIdempotencyRepo();
  let seq = 0;
  const handler = createReviseDraftHandler({
    orderRepo,
    idempotencyRepo,
    now: () => FIXED_NOW,
    generateReceiptId: () => `rcpt_${(seq += 1)}`,
  });
  if (seed) void orderRepo.save(seed);
  return { handler, orderRepo };
}

function req(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    idempotencyKey: 'idem-1',
    orderId: ORDER_ID,
    expectedVersion: 1,
    patch: { title: '新标题' },
    ...overrides,
  };
}

/** 断言抛出指定错误码的 HandlerError */
async function expectError(fn: () => Promise<unknown>, code: string): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(HandlerError);
  expect((caught as HandlerError).code).toBe(code);
}

describe('subcontract.order.reviseDraft', () => {
  it('修订成功：version +1、resultKind=revised、字段被 patch', async () => {
    const { handler, orderRepo } = makeHandler(seedOrder());
    const res = await handler(req({ patch: { title: '新标题', totalAmount: 2000 } }));

    expect(res.resultKind).toBe('revised');
    expect(res.orderId).toBe(ORDER_ID);
    expect(res.version).toBe(2);

    const stored = await orderRepo.get(ORDER_ID);
    expect(stored?.version).toBe(2);
    expect(stored?.title).toBe('新标题');
    expect(stored?.totalAmount).toBe(2000);
    // 没 patch 的字段保持
    expect(stored?.supplierId).toBe('SUP-1');
    expect(stored?.updatedAt).toBe(FIXED_NOW.toISOString());
  });

  it('patch 与现值相同：resultKind=noop、version 不变', async () => {
    const { handler, orderRepo } = makeHandler(seedOrder());
    const res = await handler(req({ patch: { title: '原始标题' } }));

    expect(res.resultKind).toBe('noop');
    expect(res.version).toBe(1);
    expect((await orderRepo.get(ORDER_ID))?.version).toBe(1);
  });

  it('参数非法：缺 orderId → INVALID_REQUEST', async () => {
    const { handler } = makeHandler(seedOrder());
    await expectError(() => handler({ idempotencyKey: 'idem-1', expectedVersion: 1, patch: {} }),
      ErrorCodes.INVALID_REQUEST);
  });

  it('订单不存在 → ORDER_NOT_FOUND', async () => {
    const { handler } = makeHandler();
    await expectError(() => handler(req()), ErrorCodes.ORDER_NOT_FOUND);
  });

  it('版本冲突：expectedVersion 与当前不符 → VERSION_CONFLICT', async () => {
    const { handler } = makeHandler(seedOrder({ version: 3 }));
    await expectError(() => handler(req({ expectedVersion: 1 })), ErrorCodes.VERSION_CONFLICT);
  });

  it('幂等重放：同 key 同 payload → 返回首次结果，不再 +1', async () => {
    const { handler, orderRepo } = makeHandler(seedOrder());

    const first = await handler(req());
    expect(first.version).toBe(2);

    const second = await handler(req());
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(2);
    expect((await orderRepo.get(ORDER_ID))?.version).toBe(2);
  });

  it('幂等冲突：同 key 不同 payload → IDEMPOTENCY_CONFLICT', async () => {
    const { handler } = makeHandler(seedOrder());

    await handler(req());
    await expectError(
      () => handler(req({ patch: { title: '完全不同的标题' } })),
      ErrorCodes.IDEMPOTENCY_CONFLICT,
    );
  });
});
