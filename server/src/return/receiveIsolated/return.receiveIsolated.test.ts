import { describe, expect, it } from 'vitest';
import {
  ReturnReceiveIsolatedService,
  handleReturnReceiveIsolated,
  validateRequest,
  type ReturnIsolatedRecord,
  type ReturnOrderRecord,
  type ReturnReceiveIsolatedRepo,
} from './return.receiveIsolated.handler.js';

class InMemoryRepo implements ReturnReceiveIsolatedRepo {
  readonly orders = new Map<string, ReturnOrderRecord>();
  readonly isolated = new Map<string, ReturnIsolatedRecord>();
  insertCalls = 0;

  async findReturnOrder(returnNo: string): Promise<ReturnOrderRecord | null> {
    return this.orders.get(returnNo) ?? null;
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<ReturnIsolatedRecord | null> {
    return this.isolated.get(idempotencyKey) ?? null;
  }

  async insertIsolated(record: ReturnIsolatedRecord): Promise<void> {
    this.insertCalls += 1;
    this.isolated.set(record.idempotencyKey, record);
  }
}

function makeRepo(): InMemoryRepo {
  const repo = new InMemoryRepo();
  repo.orders.set('R-1001', { returnNo: 'R-1001', receivedQuantity: 2, totalQuantity: 10 });
  return repo;
}

const validInput = {
  idempotencyKey: 'idem-001',
  returnNo: 'R-1001',
  isolatedReasonCode: 'DAMAGED',
  quantity: 3,
  operatorId: 'op-9',
  remark: '外包装破损',
};

describe('return.receiveIsolated handler', () => {
  it('正常路径：成功接收隔离并返回记录', async () => {
    const repo = makeRepo();
    const result = await handleReturnReceiveIsolated(repo, validInput);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.returnNo).toBe('R-1001');
    expect(result.data.status).toBe('RECEIVED');
    expect(result.data.quantity).toBe(3);
    expect(result.data.isolatedReasonCode).toBe('DAMAGED');
    expect(result.data.idempotentReplay).toBe(false);
    expect(repo.insertCalls).toBe(1);
  });

  it('参数非法：quantity 非正整数返回 INVALID_ARGUMENT', async () => {
    const repo = makeRepo();
    const result = await handleReturnReceiveIsolated(repo, { ...validInput, quantity: 0 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details?.field).toBe('quantity');
    expect(repo.insertCalls).toBe(0);
  });

  it('参数非法：缺少 idempotencyKey 被拒绝', () => {
    const { idempotencyKey: _omit, ...rest } = validInput;
    const validated = validateRequest(rest);
    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.error.code).toBe('INVALID_ARGUMENT');
    expect(validated.error.details?.field).toBe('idempotencyKey');
  });

  it('重复提交：相同幂等键返回首次结果且不重复写入', async () => {
    const repo = makeRepo();
    const service = new ReturnReceiveIsolatedService(repo);
    const first = await service.execute(validInput);
    const second = await service.execute(validInput);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.isolatedId).toBe(first.data.isolatedId);
    expect(second.data.idempotentReplay).toBe(true);
    expect(repo.insertCalls).toBe(1);
  });

  it('业务校验：退货单不存在返回 RETURN_NOT_FOUND', async () => {
    const repo = makeRepo();
    const result = await handleReturnReceiveIsolated(repo, { ...validInput, returnNo: 'R-404' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('RETURN_NOT_FOUND');
  });

  it('业务校验：超出可退数量返回 QUANTITY_EXCEEDED', async () => {
    const repo = makeRepo();
    const result = await handleReturnReceiveIsolated(repo, { ...validInput, quantity: 9 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('QUANTITY_EXCEEDED');
    expect(repo.insertCalls).toBe(0);
  });
});
