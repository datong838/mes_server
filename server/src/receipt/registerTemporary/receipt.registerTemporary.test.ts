import { describe, expect, it } from 'vitest';
import {
  InMemoryReceiptTemporaryRepo,
  RegisterTemporaryHandler,
  RegisterTemporaryService,
  createRegisterTemporaryHandler,
  validateRequest,
  type RegisterTemporaryRequest,
} from './receipt.registerTemporary.handler.js';

function makeRequest(overrides: Partial<RegisterTemporaryRequest> = {}): RegisterTemporaryRequest {
  return {
    requestId: 'req-00000001',
    bizNo: 'RCV-20240101-0001',
    warehouseCode: 'WH-SH-01',
    supplierCode: 'SUP-0001',
    quantity: 10,
    operator: 'alice',
    remark: 'temporary receipt',
    ...overrides,
  };
}

function makeHandler(): RegisterTemporaryHandler {
  const repo = new InMemoryReceiptTemporaryRepo();
  const service = new RegisterTemporaryService(
    repo,
    () => new Date('2024-01-01T00:00:00.000Z'),
    () => 'receipt-fixed-id',
  );
  return new RegisterTemporaryHandler(service);
}

describe('receipt.registerTemporary handler', () => {
  it('正常路径：注册临时收货单成功', async () => {
    const handler = makeHandler();
    const result = await handler.handle(makeRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.receiptId).toBe('receipt-fixed-id');
    expect(result.data.requestId).toBe('req-00000001');
    expect(result.data.status).toBe('TEMPORARY');
    expect(result.data.quantity).toBe(10);
    expect(result.data.remark).toBe('temporary receipt');
    expect(result.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.data.replayed).toBe(false);
  });

  it('参数非法：quantity 非正整数返回 INVALID_ARGUMENT', async () => {
    const handler = makeHandler();
    const result = await handler.handle(makeRequest({ quantity: 0 }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details).toEqual({ field: 'quantity' });
  });

  it('参数非法：requestId 格式不合法', async () => {
    const handler = makeHandler();
    const result = await handler.handle(makeRequest({ requestId: 'bad id!' }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details).toEqual({ field: 'requestId' });
  });

  it('参数非法：非对象入参', async () => {
    const handler = makeHandler();
    const result = await handler.handle(null);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交（幂等）：相同 requestId 返回同一记录且 replayed=true', async () => {
    const handler = makeHandler();
    const first = await handler.handle(makeRequest());
    const second = await handler.handle(makeRequest({ quantity: 99 }));

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.quantity).toBe(first.data.quantity);
    expect(second.data.replayed).toBe(true);
    expect(first.data.replayed).toBe(false);
  });

  it('validateRequest 对合法入参返回 null', () => {
    expect(validateRequest(makeRequest())).toBeNull();
  });

  it('createRegisterTemporaryHandler 默认装配可用', async () => {
    const handler = createRegisterTemporaryHandler();
    const result = await handler.handle(makeRequest({ remark: undefined }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.remark).toBeNull();
    expect(result.data.receiptId.length).toBeGreaterThan(0);
  });
});
