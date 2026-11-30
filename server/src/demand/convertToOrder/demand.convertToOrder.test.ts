import { describe, it, expect, beforeEach } from 'vitest';
import {
  createHandler,
  createDefaultDeps,
  demandConvertToOrder,
  type ConvertDeps,
  type DemandRecord,
  type HandlerContext,
} from './demand.convertToOrder.handler.js';

function seedDemand(deps: ConvertDeps, demand: DemandRecord): void {
  // 通过 repo 接口注入种子数据（内存实现）
  const repo = deps.repos.demand as unknown as {
    findById: (t: string, d: string) => Promise<DemandRecord | null>;
  };
  const original = repo.findById.bind(repo);
  repo.findById = async (tenantId: string, demandId: string) => {
    if (tenantId === demand.tenantId && demandId === demand.id) return demand;
    return original(tenantId, demandId);
  };
}

function makeDemand(overrides: Partial<DemandRecord> = {}): DemandRecord {
  return {
    id: 'demand-1',
    tenantId: 'tenant-1',
    status: 'approved',
    customerId: 'cust-1',
    items: [
      { skuId: 'sku-a', quantity: 2, unitPrice: 10 },
      { skuId: 'sku-b', quantity: 1, unitPrice: 5 },
    ],
    orderId: null,
    ...overrides,
  };
}

let deps: ConvertDeps;
let ctx: HandlerContext;

beforeEach(() => {
  deps = createDefaultDeps();
  ctx = createHandler(deps);
});

describe('demand.convertToOrder', () => {
  it('正常路径：approved 需求转换为订单并计算总额', async () => {
    seedDemand(deps, makeDemand());

    const res = await demandConvertToOrder(
      { tenantId: 'tenant-1', demandId: 'demand-1', idempotencyKey: 'idem-1', operatorId: 'op-1' },
      ctx,
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.demandId).toBe('demand-1');
    expect(res.value.totalAmount).toBe(25);
    expect(res.value.idempotentReplay).toBe(false);
    expect(res.value.orderId.length).toBeGreaterThan(0);
  });

  it('参数非法：缺少字段返回 INVALID_ARGUMENT', async () => {
    const res = await demandConvertToOrder({ tenantId: 'tenant-1' }, ctx);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
    expect(res.error.details?.fields).toEqual(
      expect.arrayContaining(['demandId', 'idempotencyKey', 'operatorId']),
    );
  });

  it('参数非法：需求不存在返回 DEMAND_NOT_FOUND', async () => {
    const res = await demandConvertToOrder(
      { tenantId: 'tenant-1', demandId: 'missing', idempotencyKey: 'idem-x', operatorId: 'op-1' },
      ctx,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('DEMAND_NOT_FOUND');
  });

  it('重复提交：相同 idempotencyKey 幂等回放同一订单', async () => {
    seedDemand(deps, makeDemand());
    const req = {
      tenantId: 'tenant-1',
      demandId: 'demand-1',
      idempotencyKey: 'idem-dup',
      operatorId: 'op-1',
    };

    const first = await demandConvertToOrder(req, ctx);
    const second = await demandConvertToOrder(req, ctx);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.orderId).toBe(first.value.orderId);
    expect(second.value.idempotentReplay).toBe(true);
  });

  it('状态非法：非 approved 需求返回 DEMAND_STATUS_INVALID', async () => {
    seedDemand(deps, makeDemand({ status: 'draft' }));
    const res = await demandConvertToOrder(
      { tenantId: 'tenant-1', demandId: 'demand-1', idempotencyKey: 'idem-2', operatorId: 'op-1' },
      ctx,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('DEMAND_STATUS_INVALID');
  });
});
