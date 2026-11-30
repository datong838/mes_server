import { describe, expect, it } from 'vitest';
import {
  ClaimService,
  InMemoryClaimRepo,
  createRecordClaimHandler,
  type Clock,
  type IdGenerator,
  type RecordClaimInput,
} from './customerAuthority.recordClaim.handler.js';

function fixedClock(iso: string): Clock {
  return { now: () => new Date(iso) };
}

function seqIds(prefix: string): IdGenerator {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `${prefix}-${n}`;
    },
  };
}

function makeHandler() {
  const repo = new InMemoryClaimRepo();
  const service = new ClaimService(
    repo,
    fixedClock('2024-01-01T00:00:00.000Z'),
    seqIds('claim'),
  );
  return { repo, service, handler: createRecordClaimHandler({ service }) };
}

const validInput: RecordClaimInput = {
  idempotencyKey: 'idem-001',
  customerId: 'cust-1',
  authorityId: 'auth-1',
  claimantId: 'user-1',
  remark: 'first claim',
};

describe('customerAuthority.recordClaim', () => {
  it('正常路径：首次提交创建 PENDING 认领记录', async () => {
    const { handler } = makeHandler();
    const res = await handler(validInput);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.claimId).toBe('claim-1');
    expect(res.data.status).toBe('PENDING');
    expect(res.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.data.replayed).toBe(false);
  });

  it('参数非法：缺少必填字段返回 INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();
    const res = await handler({ idempotencyKey: 'idem-x', customerId: '' });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
    expect(res.error.details?.field).toBe('customerId');
  });

  it('参数非法：非对象 payload 返回 INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();
    const res = await handler(null);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同幂等键返回首次结果且 replayed=true', async () => {
    const { handler } = makeHandler();
    const first = await handler(validInput);
    const second = await handler(validInput);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.claimId).toBe(first.data.claimId);
    expect(second.data.replayed).toBe(true);
    expect(second.data.status).toBe(first.data.status);
  });
});
