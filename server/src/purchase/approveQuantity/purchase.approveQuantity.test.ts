import { describe, expect, it } from 'vitest';
import {
  approveQuantity,
  isHandlerError,
  type ApprovalRecord,
  type HandlerDeps,
  type PurchaseOrderItemRecord,
  type PurchaseOrderRecord,
  type PurchaseRepo,
} from './purchase.approveQuantity.handler.js';

interface FakeState {
  orders: Map<string, PurchaseOrderRecord>;
  items: Map<string, PurchaseOrderItemRecord>;
  approvals: ApprovalRecord[];
  itemUpdates: Array<{ orderId: string; itemId: string; approvedQuantity: number }>;
  statusUpdates: Array<{ orderId: string; status: PurchaseOrderRecord['status'] }>;
}

function createFakeRepo(state: FakeState): PurchaseRepo {
  return {
    async findOrder(orderId: string): Promise<PurchaseOrderRecord | null> {
      return state.orders.get(orderId) ?? null;
    },
    async findItem(orderId: string, itemId: string): Promise<PurchaseOrderItemRecord | null> {
      return state.items.get(`${orderId}:${itemId}`) ?? null;
    },
    async findApprovalByIdempotencyKey(key: string): Promise<ApprovalRecord | null> {
      return state.approvals.find((a) => a.idempotencyKey === key) ?? null;
    },
    async saveApproval(record: ApprovalRecord): Promise<void> {
      state.approvals.push(record);
    },
    async updateItemApprovedQuantity(orderId: string, itemId: string, approvedQuantity: number): Promise<void> {
      state.itemUpdates.push({ orderId, itemId, approvedQuantity });
      const existing = state.items.get(`${orderId}:${itemId}`);
      if (existing !== undefined) {
        state.items.set(`${orderId}:${itemId}`, { ...existing, approvedQuantity });
      }
    },
    async updateOrderStatus(orderId: string, status: PurchaseOrderRecord['status']): Promise<void> {
      state.statusUpdates.push({ orderId, status });
      const existing = state.orders.get(orderId);
      if (existing !== undefined) {
        state.orders.set(orderId, { ...existing, status });
      }
    },
  };
}

function createState(): FakeState {
  const state: FakeState = {
    orders: new Map<string, PurchaseOrderRecord>(),
    items: new Map<string, PurchaseOrderItemRecord>(),
    approvals: [],
    itemUpdates: [],
    statusUpdates: [],
  };
  state.orders.set('PO-1', { orderId: 'PO-1', status: 'pending' });
  state.items.set('PO-1:ITEM-1', {
    orderId: 'PO-1',
    itemId: 'ITEM-1',
    orderedQuantity: 100,
    approvedQuantity: 0,
  });
  return state;
}

function createDeps(state: FakeState): HandlerDeps {
  let counter = 0;
  return {
    repo: createFakeRepo(state),
    newId: () => {
      counter += 1;
      return `APR-${counter}`;
    },
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

describe('purchase.approveQuantity', () => {
  it('approves quantity on the happy path', async () => {
    const state = createState();
    const deps = createDeps(state);

    const result = await approveQuantity(deps, {
      orderId: 'PO-1',
      itemId: 'ITEM-1',
      approvedQuantity: 40,
      operatorId: 'USER-1',
      remark: 'partial approval',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.data.approvalId).toBe('APR-1');
    expect(result.data.approvedQuantity).toBe(40);
    expect(result.data.orderStatus).toBe('approved');
    expect(result.data.approvedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(state.approvals).toHaveLength(1);
    expect(state.itemUpdates).toEqual([{ orderId: 'PO-1', itemId: 'ITEM-1', approvedQuantity: 40 }]);
    expect(state.statusUpdates).toEqual([{ orderId: 'PO-1', status: 'approved' }]);
  });

  it('rejects invalid arguments', async () => {
    const state = createState();
    const deps = createDeps(state);

    const missing = await approveQuantity(deps, { orderId: 'PO-1', itemId: 'ITEM-1', operatorId: 'USER-1' });
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      throw new Error('expected failure');
    }
    expect(isHandlerError(missing.error)).toBe(true);
    expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const negative = await approveQuantity(deps, {
      orderId: 'PO-1',
      itemId: 'ITEM-1',
      approvedQuantity: -5,
      operatorId: 'USER-1',
    });
    expect(negative.ok).toBe(false);
    if (negative.ok) {
      throw new Error('expected failure');
    }
    expect(negative.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await approveQuantity(deps, 'not-an-object');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) {
      throw new Error('expected failure');
    }
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    expect(state.approvals).toHaveLength(0);
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const state = createState();
    const deps = createDeps(state);
    const payload = {
      orderId: 'PO-1',
      itemId: 'ITEM-1',
      approvedQuantity: 25,
      operatorId: 'USER-1',
      idempotencyKey: 'IDEM-1',
    };

    const first = await approveQuantity(deps, payload);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected success');
    }

    const second = await approveQuantity(deps, payload);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected success');
    }

    expect(second.data.approvalId).toBe(first.data.approvalId);
    expect(state.approvals).toHaveLength(1);
    expect(state.itemUpdates).toHaveLength(1);
    expect(state.statusUpdates).toHaveLength(1);
  });

  it('rejects quantity exceeding ordered quantity', async () => {
    const state = createState();
    const deps = createDeps(state);

    const result = await approveQuantity(deps, {
      orderId: 'PO-1',
      itemId: 'ITEM-1',
      approvedQuantity: 500,
      operatorId: 'USER-1',
    });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('QUANTITY_EXCEEDS_ORDERED');
    expect(state.approvals).toHaveLength(0);
  });
});
