import { describe, expect, it, beforeEach } from 'vitest';
import {
  createRequestChangeHandler,
  OrderError,
  validateRequestChangeInput,
  type ChangeRequestRecord,
  type ChangeRequestRepo,
  type OrderRecord,
  type OrderRepo,
  type OrderStatus,
} from './order.requestChange.handler.js';

class InMemoryOrderRepo implements OrderRepo {
  private readonly orders = new Map<string, OrderRecord>();

  seed(order: OrderRecord): void {
    this.orders.set(`${order.tenantId}:${order.orderId}`, { ...order });
  }

  async findById(tenantId: string, orderId: string): Promise<OrderRecord | null> {
    const found = this.orders.get(`${tenantId}:${orderId}`);
    return found ? { ...found } : null;
  }

  async updateStatus(
    tenantId: string,
    orderId: string,
    expectedVersion: number,
    nextStatus: OrderStatus,
  ): Promise<OrderRecord> {
    const key = `${tenantId}:${orderId}`;
    const current = this.orders.get(key);
    if (!current) {
      throw new OrderError('ORDER_NOT_FOUND', 'order not found');
    }
    if (current.version !== expectedVersion) {
      throw new OrderError('ORDER_STATE_CONFLICT', 'version mismatch');
    }
    const updated: OrderRecord = {
      ...current,
      status: nextStatus,
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    this.orders.set(key, updated);
    return { ...updated };
  }
}

class InMemoryChangeRequestRepo implements ChangeRequestRepo {
  private readonly byKey = new Map<string, ChangeRequestRecord>();

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ChangeRequestRecord | null> {
    const found = this.byKey.get(`${tenantId}:${idempotencyKey}`);
    return found ? { ...found } : null;
  }

  async insert(record: ChangeRequestRecord): Promise<ChangeRequestRecord> {
    const key = `${record.tenantId}:${record.idempotencyKey}`;
    const existing = this.byKey.get(key);
    if (existing) {
      return { ...existing };
    }
    this.byKey.set(key, { ...record });
    return { ...record };
  }
}

const TENANT = 'tenant-001';
const ORDER = 'order-001';

function baseOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    orderId: ORDER,
    tenantId: TENANT,
    status: 'CONFIRMED',
    version: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: TENANT,
    orderId: ORDER,
    reason: 'customer changed delivery address',
    requestedBy: 'user-42',
    idempotencyKey: 'idem-abc-123',
    ...overrides,
  };
}

let orderRepo: InMemoryOrderRepo;
let changeRepo: InMemoryChangeRequestRepo;
let seq: number;

beforeEach(() => {
  orderRepo = new InMemoryOrderRepo();
  changeRepo = new InMemoryChangeRequestRepo();
  seq = 0;
});

function buildHandler() {
  return createRequestChangeHandler({
    orderRepo,
    changeRequestRepo: changeRepo,
    clock: { now: () => new Date('2024-05-01T10:00:00.000Z') },
    idGenerator: { next: () => `cr-${++seq}` },
  });
}

describe('order.requestChange handler', () => {
  it('正常路径：创建变更申请并推进订单状态', async () => {
    orderRepo.seed(baseOrder());
    const handler = buildHandler();

    const resp = await handler(validPayload());

    expect(resp.ok).toBe(true);
    expect(resp.data).toBeDefined();
    expect(resp.data?.changeRequestId).toBe('cr-1');
    expect(resp.data?.orderId).toBe(ORDER);
    expect(resp.data?.status).toBe('CHANGE_REQUESTED');
    expect(resp.data?.idempotentReplay).toBe(false);
    expect(resp.data?.createdAt).toBe('2024-05-01T10:00:00.000Z');

    const order = await orderRepo.findById(TENANT, ORDER);
    expect(order?.status).toBe('CHANGE_REQUESTED');
    expect(order?.version).toBe(2);
  });

  it('参数非法：缺少 reason 返回 INVALID_ARGUMENT', async () => {
    orderRepo.seed(baseOrder());
    const handler = buildHandler();

    const resp = await handler(validPayload({ reason: '   ' }));

    expect(resp.ok).toBe(false);
    expect(resp.error?.code).toBe('INVALID_ARGUMENT');
    expect(resp.error?.details?.field).toBe('reason');
  });

  it('参数非法：orderId 格式错误被拒绝', () => {
    expect(() => validateRequestChangeInput(validPayload({ orderId: 'bad id!' }))).toThrowError(
      OrderError,
    );
  });

  it('重复提交：相同幂等键返回同一变更申请且不重复推进状态', async () => {
    orderRepo.seed(baseOrder());
    const handler = buildHandler();

    const first = await handler(validPayload());
    const second = await handler(validPayload());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.data?.changeRequestId).toBe(first.data?.changeRequestId);
    expect(second.data?.idempotentReplay).toBe(true);

    const order = await orderRepo.findById(TENANT, ORDER);
    expect(order?.version).toBe(2);
  });

  it('订单不存在返回 ORDER_NOT_FOUND', async () => {
    const handler = buildHandler();
    const resp = await handler(validPayload());
    expect(resp.ok).toBe(false);
    expect(resp.error?.code).toBe('ORDER_NOT_FOUND');
  });

  it('订单状态不允许变更返回 ORDER_STATE_CONFLICT', async () => {
    orderRepo.seed(baseOrder({ status: 'CANCELLED' }));
    const handler = buildHandler();
    const resp = await handler(validPayload());
    expect(resp.ok).toBe(false);
    expect(resp.error?.code).toBe('ORDER_STATE_CONFLICT');
  });
});
