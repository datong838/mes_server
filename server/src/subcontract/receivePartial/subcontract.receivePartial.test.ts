import { describe, it, expect } from 'vitest';
import {
  InMemorySubcontractRepo,
  SubcontractReceivePartialService,
  createReceivePartialHandler,
  newReceiptId,
  HandlerError,
  type SubcontractRecord,
} from './subcontract.receivePartial.handler.js';

function seedRepo(overrides?: Partial<SubcontractRecord>): InMemorySubcontractRepo {
  const subcontract: SubcontractRecord = {
    subcontractId: 'SC-1',
    orderedQty: 100,
    receivedQty: 0,
    status: 'OPEN',
    ...overrides,
  };
  return new InMemorySubcontractRepo({ subcontracts: [subcontract] });
}

describe('subcontract.receivePartial', () => {
  it('正常路径：部分收货成功并累计数量', async () => {
    const repo = seedRepo();
    const service = new SubcontractReceivePartialService(repo);

    const res = await service.receivePartial({
      subcontractId: 'SC-1',
      receiptId: 'R-1',
      receivedQty: 40,
      receivedAt: '2024-01-01T00:00:00.000Z',
      operatorId: 'U-1',
      remark: 'first batch',
    });

    expect(res.subcontractId).toBe('SC-1');
    expect(res.receiptId).toBe('R-1');
    expect(res.receivedQty).toBe(40);
    expect(res.cumulativeReceivedQty).toBe(40);
    expect(res.remainingQty).toBe(60);
    expect(res.status).toBe('PARTIAL');
    expect(res.receivedAt).toBe('2024-01-01T00:00:00.000Z');

    const second = await service.receivePartial({
      subcontractId: 'SC-1',
      receiptId: 'R-2',
      receivedQty: 60,
      operatorId: 'U-1',
    });
    expect(second.cumulativeReceivedQty).toBe(100);
    expect(second.remainingQty).toBe(0);
    expect(second.status).toBe('COMPLETED');
  });

  it('参数非法：缺少必填字段或数量非正数返回 INVALID_ARGUMENT', async () => {
    const repo = seedRepo();
    const handler = createReceivePartialHandler(repo);

    const missing = await handler({ subcontractId: 'SC-1', receiptId: 'R-1', operatorId: 'U-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const badQty = await handler({
      subcontractId: 'SC-1',
      receiptId: 'R-1',
      receivedQty: -5,
      operatorId: 'U-1',
    });
    expect(badQty.ok).toBe(false);
    if (!badQty.ok) {
      expect(badQty.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('重复提交：相同 receiptId 幂等冲突返回 RECEIPT_CONFLICT', async () => {
    const repo = seedRepo();
    const handler = createReceivePartialHandler(repo);

    const payload = {
      subcontractId: 'SC-1',
      receiptId: 'R-DUP',
      receivedQty: 10,
      operatorId: 'U-1',
    };

    const first = await handler(payload);
    expect(first.ok).toBe(true);

    const second = await handler(payload);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('RECEIPT_CONFLICT');
    }

    const sub = await repo.findSubcontract('SC-1');
    expect(sub?.receivedQty).toBe(10);
  });

  it('业务校验：超量收货与不存在合同返回对应错误码', async () => {
    const repo = seedRepo({ receivedQty: 90, status: 'PARTIAL' });
    const service = new SubcontractReceivePartialService(repo);

    await expect(
      service.receivePartial({
        subcontractId: 'SC-1',
        receiptId: 'R-OVER',
        receivedQty: 20,
        operatorId: 'U-1',
      }),
    ).rejects.toBeInstanceOf(HandlerError);

    await expect(
      service.receivePartial({
        subcontractId: 'SC-MISSING',
        receiptId: 'R-X',
        receivedQty: 1,
        operatorId: 'U-1',
      }),
    ).rejects.toMatchObject({ code: 'SUBCONTRACT_NOT_FOUND' });
  });

  it('newReceiptId 生成唯一非空 id', () => {
    const a = newReceiptId();
    const b = newReceiptId();
    expect(a.length).toBeGreaterThan(0);
    expect(a).not.toBe(b);
  });
});
