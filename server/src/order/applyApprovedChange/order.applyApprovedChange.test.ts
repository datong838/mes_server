import { describe, it, expect, beforeEach } from 'vitest';
import {
  applyApprovedChangeHandler,
  createApplyApprovedChangeHandler,
  InMemoryOrderRepo,
  InMemoryChangeRepo,
  InMemoryIdempotencyRepo,
  isHandlerError,
  type HandlerDeps,
  type OrderRecord,
  type ChangeRecord,
} from './order.applyApprovedChange.handler.js';

const TENANT = 't-1';
const ORDER_ID = 'o-1';
const CHANGE_ID = 'c-1';

function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    orderId: ORDER_ID,
    tenantId: TENANT,
    status: 'approved',
    version: 1,
    amount: 100,
    currency: 'CNY',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeChange(overrides: Partial<ChangeRecord> = {}): ChangeRecord {
  return {
    changeId: CHANGE_ID,
    orderId: ORDER_ID,
    tenantId: TENANT,
    approved: true,
    applied: false,
    nextAmount: 250,
    nextCurrency: 'USD',
    createdAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(order: OrderRecord | null, change: ChangeRecord | null): HandlerDeps {
  const orderRepo = new InMemoryOrderRepo();
  const changeRepo = new InMemoryChangeRepo();
  if (order) orderRepo.seed(order);
  if (change) changeRepo.seed(change);
  return {
    orderRepo,
    changeRepo,
    idempotencyRepo: new InMemoryIdempotencyRepo(),
    now: () => '2024-02-01T00:00:00.000Z',
  };
}

function validBody() {
  return {
    tenantId: TENANT,
    orderId: ORDER_ID,
    changeId: CHANGE_ID,
    idempotencyKey: 'idem-1',
  };
}

describe('order.applyApprovedChange', () => {
  let deps: HandlerDeps;

  beforeEach(() => {
    deps = makeDeps(makeOrder(), makeChange());
  });

  it('正常路径：应用已审批变更并返回新版本', async () => {
    const result = await applyApprovedChangeHandler(validBody(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.orderId).toBe(ORDER_ID);
    expect(result.data.changeId).toBe(CHANGE_ID);
    expect(result.data.amount).toBe(250);
    expect(result.data.currency).toBe('USD');
    expect(result.data.version).toBe(2);
    expect(result.data.replayed).toBe(false);

    const saved = await deps.orderRepo.findOrder(TENANT, ORDER_ID);
    expect(saved?.amount).toBe(250);
    expect(saved?.version).toBe(2);
  });

  it('参数非法：缺少 idempotencyKey 返回 INVALID_ARGUMENT', async () => {
    const body = { ...validBody(), idempotencyKey: '' };
    const result = await applyApprovedChangeHandler(body, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：非对象入参返回 INVALID_ARGUMENT', async () => {
    const result = await applyApprovedChangeHandler(null, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交（幂等）：相同 idempotencyKey 返回 replayed=true 且不重复加版本', async () => {
    const handler = createApplyApprovedChangeHandler(deps);
    const first = await handler(validBody());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validBody());
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.replayed).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.amount).toBe(first.data.amount);

    const saved = await deps.orderRepo.findOrder(TENANT, ORDER_ID);
    expect(saved?.version).toBe(2);
  });

  it('业务错误：变更未审批返回 CHANGE_NOT_APPROVED', async () => {
    const localDeps = makeDeps(makeOrder(), makeChange({ approved: false }));
    const result = await applyApprovedChangeHandler(validBody(), localDeps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CHANGE_NOT_APPROVED');
  });

  it('业务错误：订单不存在返回 ORDER_NOT_FOUND', async () => {
    const localDeps = makeDeps(null, makeChange());
    const result = await applyApprovedChangeHandler(validBody(), localDeps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ORDER_NOT_FOUND');
  });

  it('isHandlerError 能正确识别错误对象', () => {
    const err = { code: 'INVALID_ARGUMENT', message: 'x' } as const;
    expect(isHandlerError(err)).toBe(true);
    expect(isHandlerError({ foo: 1 })).toBe(false);
  });
});
