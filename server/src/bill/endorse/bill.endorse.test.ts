import { describe, expect, it } from 'vitest';

import {
  BillEndorseErrorCode,
  InMemoryBillEndorseRepo,
  createBillEndorseHandler,
  type BillRecord,
  type EndorseBillRequest,
} from './bill.endorse.handler.js';

function seedBill(overrides: Partial<BillRecord> = {}): BillRecord {
  return {
    billId: 'bill-001',
    billNo: 'BN-2024-0001',
    tenantId: 'tenant-a',
    drawerId: 'drawer-1',
    holderId: 'holder-1',
    amountCents: 100_000,
    currency: 'CNY',
    status: 'ISSUED',
    dueDate: '2025-01-01',
    version: 1,
    ...overrides,
  };
}

function validRequest(overrides: Partial<EndorseBillRequest> = {}): EndorseBillRequest {
  return {
    tenantId: 'tenant-a',
    billId: 'bill-001',
    endorseeId: 'holder-2',
    amountCents: 100_000,
    requestId: 'req-001',
    ...overrides,
  };
}

function makeHandler(seed: readonly BillRecord[] = [seedBill()]) {
  let seq = 0;
  const repo = new InMemoryBillEndorseRepo(seed);
  const handler = createBillEndorseHandler({
    repo,
    newId: () => `endorsement-${++seq}`,
    now: () => new Date('2024-06-01T00:00:00.000Z'),
  });
  return { handler, repo };
}

describe('bill.endorse handler', () => {
  it('正常路径：背书成功并返回新持有人与版本号', async () => {
    const { handler } = makeHandler();
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.data).toBeDefined();
    const data = result.data;
    if (data === undefined) {
      throw new Error('expected data');
    }
    expect(data.endorsementId).toBe('endorsement-1');
    expect(data.billId).toBe('bill-001');
    expect(data.billNo).toBe('BN-2024-0001');
    expect(data.status).toBe('ENDORSED');
    expect(data.fromHolderId).toBe('holder-1');
    expect(data.toHolderId).toBe('holder-2');
    expect(data.amountCents).toBe(100_000);
    expect(data.currency).toBe('CNY');
    expect(data.version).toBe(2);
  });

  it('参数非法：缺少 billId 返回 400 与 INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();
    const bad = { ...validRequest(), billId: '' };
    const result = await handler.handle(bad);

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error?.code).toBe(BillEndorseErrorCode.INVALID_ARGUMENT);
  });

  it('参数非法：amountCents 非正整数返回 400', async () => {
    const { handler } = makeHandler();
    const result = await handler.handle(validRequest({ amountCents: -5 }));

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error?.code).toBe(BillEndorseErrorCode.INVALID_ARGUMENT);
  });

  it('重复提交（幂等）：同一 requestId 返回相同背书结果且不重复变更', async () => {
    const { handler, repo } = makeHandler();
    const req = validRequest();

    const first = await handler.handle(req);
    const second = await handler.handle(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.data?.endorsementId).toBe(first.data?.endorsementId);
    expect(second.data?.toHolderId).toBe('holder-2');

    const bill = await repo.findBill('tenant-a', 'bill-001');
    expect(bill?.version).toBe(2);
    expect(bill?.holderId).toBe('holder-2');
  });

  it('业务规则：票据不存在返回 404', async () => {
    const { handler } = makeHandler();
    const result = await handler.handle(validRequest({ billId: 'bill-missing' }));

    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect(result.error?.code).toBe(BillEndorseErrorCode.BILL_NOT_FOUND);
  });

  it('业务规则：受让人与当前持有人相同返回 422', async () => {
    const { handler } = makeHandler();
    const result = await handler.handle(validRequest({ endorseeId: 'holder-1' }));

    expect(result.ok).toBe(false);
    expect(result.status).toBe(422);
    expect(result.error?.code).toBe(BillEndorseErrorCode.ENDORSEE_INVALID);
  });
});
