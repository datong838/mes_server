import { describe, it, expect, beforeEach } from 'vitest';
import {
  createAllowanceHandler,
  InMemoryAllowanceRepo,
  type AllowanceResponse,
  type HandlerResult,
} from './quality.exemptionBasis.allowance.handler.js';

const BASIS_ID = 'basis-001';

function seedRepo(): InMemoryAllowanceRepo {
  return new InMemoryAllowanceRepo([
    { id: BASIS_ID, limitAmount: 100, usedAmount: 30 },
  ]);
}

function expectOk(
  res: HandlerResult<AllowanceResponse>,
): AllowanceResponse {
  if (!res.ok) {
    throw new Error(`expected ok, got error: ${res.error.code} ${res.error.message}`);
  }
  return res.data;
}

describe('quality.exemptionBasis.allowance', () => {
  let handler: (req: unknown) => Promise<HandlerResult<AllowanceResponse>>;

  beforeEach(() => {
    handler = createAllowanceHandler({ repo: seedRepo() });
  });

  it('正常路径：在可用额度内批准并返回回执', async () => {
    const res = await handler({
      exemptionBasisId: BASIS_ID,
      requestedAmount: 40,
      idempotencyKey: 'idem-ok-1',
      operatorId: 'user-1',
    });
    const data = expectOk(res);
    expect(data.resultKind).toBe('allowance');
    expect(data.exemptionBasisId).toBe(BASIS_ID);
    expect(data.limitAmount).toBe(100);
    expect(data.usedAmount).toBe(30);
    expect(data.grantedAmount).toBe(40);
    expect(data.remainingAmount).toBe(30);
    expect(data.truncated).toBe(false);
    expect(data.receiptId).toMatch(/[0-9a-f-]{36}/);
    expect(data.idempotencyKey).toBe('idem-ok-1');
  });

  it('正常路径：申请超过可用额度时截断', async () => {
    const res = await handler({
      exemptionBasisId: BASIS_ID,
      requestedAmount: 500,
      idempotencyKey: 'idem-trunc-1',
    });
    const data = expectOk(res);
    expect(data.grantedAmount).toBe(70);
    expect(data.remainingAmount).toBe(0);
    expect(data.truncated).toBe(true);
  });

  it('参数非法：缺少 exemptionBasisId / 金额非正 / 缺幂等键', async () => {
    const missingId = await handler({
      requestedAmount: 10,
      idempotencyKey: 'idem-bad-1',
    });
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) {
      expect(missingId.error.code).toBe('INVALID_ARGUMENT');
      expect(missingId.error.details?.['field']).toBe('exemptionBasisId');
    }

    const badAmount = await handler({
      exemptionBasisId: BASIS_ID,
      requestedAmount: -5,
      idempotencyKey: 'idem-bad-2',
    });
    expect(badAmount.ok).toBe(false);
    if (!badAmount.ok) {
      expect(badAmount.error.code).toBe('INVALID_ARGUMENT');
      expect(badAmount.error.details?.['field']).toBe('requestedAmount');
    }

    const missingKey = await handler({
      exemptionBasisId: BASIS_ID,
      requestedAmount: 10,
    });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('INVALID_ARGUMENT');
      expect(missingKey.error.details?.['field']).toBe('idempotencyKey');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('重复提交：同幂等键同载荷返回同一回执且不重复扣减', async () => {
    const req = {
      exemptionBasisId: BASIS_ID,
      requestedAmount: 20,
      idempotencyKey: 'idem-dup-1',
    };
    const first = expectOk(await handler(req));
    const second = expectOk(await handler(req));

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.grantedAmount).toBe(first.grantedAmount);
    expect(second.usedAmount).toBe(first.usedAmount);

    // 再次查询：usedAmount 只增加一次（30 -> 50）
    const third = expectOk(
      await handler({
        exemptionBasisId: BASIS_ID,
        requestedAmount: 1,
        idempotencyKey: 'idem-dup-2',
      }),
    );
    expect(third.usedAmount).toBe(50);
  });

  it('重复提交：同幂等键不同载荷返回 CONFLICT', async () => {
    expectOk(
      await handler({
        exemptionBasisId: BASIS_ID,
        requestedAmount: 10,
        idempotencyKey: 'idem-conflict-1',
      }),
    );
    const conflict = await handler({
      exemptionBasisId: BASIS_ID,
      requestedAmount: 99,
      idempotencyKey: 'idem-conflict-1',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('CONFLICT');
    }
  });

  it('依据不存在返回 NOT_FOUND', async () => {
    const res = await handler({
      exemptionBasisId: 'basis-missing',
      requestedAmount: 10,
      idempotencyKey: 'idem-nf-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('NOT_FOUND');
    }
  });
});
