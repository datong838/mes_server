import { describe, it, expect, beforeEach } from 'vitest';
import {
  bindApprovedPurchaseSource,
  isHandlerError,
  validateRequest,
  type ApprovedPurchaseSourceRecord,
  type HandlerDeps,
  type ReceiptPurchaseBindingRecord,
  type ReceiptRecord,
  type ReceiptRepo,
} from './receipt.bindApprovedPurchaseSource.handler.js';

interface FakeState {
  receipts: Map<string, ReceiptRecord>;
  sources: Map<string, ApprovedPurchaseSourceRecord>;
  bindings: ReceiptPurchaseBindingRecord[];
}

function sourceKey(orderId: string, lineId: string): string {
  return `${orderId}::${lineId}`;
}

function createRepo(state: FakeState): ReceiptRepo {
  return {
    async getReceipt(receiptId: string): Promise<ReceiptRecord | null> {
      return state.receipts.get(receiptId) ?? null;
    },
    async getApprovedPurchaseSource(
      purchaseOrderId: string,
      purchaseLineId: string,
    ): Promise<ApprovedPurchaseSourceRecord | null> {
      return state.sources.get(sourceKey(purchaseOrderId, purchaseLineId)) ?? null;
    },
    async findBindingByIdempotencyKey(
      idempotencyKey: string,
    ): Promise<ReceiptPurchaseBindingRecord | null> {
      return (
        state.bindings.find((b) => b.idempotencyKey === idempotencyKey) ?? null
      );
    },
    async findBindingByReceipt(
      receiptId: string,
    ): Promise<ReceiptPurchaseBindingRecord | null> {
      return state.bindings.find((b) => b.receiptId === receiptId) ?? null;
    },
    async insertBinding(
      record: ReceiptPurchaseBindingRecord,
    ): Promise<ReceiptPurchaseBindingRecord> {
      state.bindings.push(record);
      return record;
    },
  };
}

function makeDeps(state: FakeState): HandlerDeps {
  let counter = 0;
  return {
    repo: createRepo(state),
    newId: () => `binding-${++counter}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

function seed(state: FakeState): void {
  state.receipts.set('rcpt-1', { receiptId: 'rcpt-1', status: 'DRAFT' });
  state.sources.set(sourceKey('po-1', 'line-1'), {
    purchaseOrderId: 'po-1',
    purchaseLineId: 'line-1',
    status: 'APPROVED',
    approvedAt: '2023-12-31T00:00:00.000Z',
  });
}

const validInput = {
  receiptId: 'rcpt-1',
  purchaseOrderId: 'po-1',
  purchaseLineId: 'line-1',
  boundBy: 'user-1',
  idempotencyKey: 'idem-1',
};

let state: FakeState;

beforeEach(() => {
  state = {
    receipts: new Map<string, ReceiptRecord>(),
    sources: new Map<string, ApprovedPurchaseSourceRecord>(),
    bindings: [],
  };
  seed(state);
});

describe('receipt.bindApprovedPurchaseSource', () => {
  it('正常路径：绑定已审批采购来源成功', async () => {
    const deps = makeDeps(state);
    const result = await bindApprovedPurchaseSource(deps, validInput);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.bindingId).toBe('binding-1');
      expect(result.value.receiptId).toBe('rcpt-1');
      expect(result.value.purchaseOrderId).toBe('po-1');
      expect(result.value.purchaseLineId).toBe('line-1');
      expect(result.value.boundBy).toBe('user-1');
      expect(result.value.boundAt).toBe('2024-01-01T00:00:00.000Z');
      expect(result.value.idempotent).toBe(false);
    }
    expect(state.bindings).toHaveLength(1);
  });

  it('参数非法：缺少必填字段返回 INVALID_ARGUMENT', async () => {
    const deps = makeDeps(state);
    const result = await bindApprovedPurchaseSource(deps, {
      receiptId: 'rcpt-1',
      purchaseOrderId: '',
      purchaseLineId: 'line-1',
      boundBy: 'user-1',
      idempotencyKey: 'idem-1',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
      expect(isHandlerError(result.error)).toBe(true);
    }
    expect(state.bindings).toHaveLength(0);
  });

  it('参数非法：非对象入参被拒绝', () => {
    const validated = validateRequest(null);
    expect(validated.ok).toBe(false);
    if (!validated.ok) {
      expect(validated.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('重复提交：相同 idempotencyKey 幂等返回同一绑定', async () => {
    const deps = makeDeps(state);
    const first = await bindApprovedPurchaseSource(deps, validInput);
    const second = await bindApprovedPurchaseSource(deps, validInput);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.bindingId).toBe(first.value.bindingId);
      expect(second.value.idempotent).toBe(true);
    }
    expect(state.bindings).toHaveLength(1);
  });

  it('重复提交：idempotencyKey 复用于不同绑定返回 CONFLICT', async () => {
    const deps = makeDeps(state);
    state.receipts.set('rcpt-2', { receiptId: 'rcpt-2', status: 'DRAFT' });
    const first = await bindApprovedPurchaseSource(deps, validInput);
    expect(first.ok).toBe(true);
    const second = await bindApprovedPurchaseSource(deps, {
      ...validInput,
      receiptId: 'rcpt-2',
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('CONFLICT');
    }
  });

  it('业务校验：采购来源未审批返回 CONFLICT', async () => {
    state.sources.set(sourceKey('po-1', 'line-1'), {
      purchaseOrderId: 'po-1',
      purchaseLineId: 'line-1',
      status: 'PENDING',
      approvedAt: null,
    });
    const deps = makeDeps(state);
    const result = await bindApprovedPurchaseSource(deps, validInput);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CONFLICT');
    }
  });

  it('业务校验：收货单不存在返回 NOT_FOUND', async () => {
    const deps = makeDeps(state);
    const result = await bindApprovedPurchaseSource(deps, {
      ...validInput,
      receiptId: 'rcpt-missing',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });
});
