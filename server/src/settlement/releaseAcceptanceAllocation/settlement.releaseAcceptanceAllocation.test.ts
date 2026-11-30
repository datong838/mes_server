import { describe, expect, it } from 'vitest';
import {
  releaseAcceptanceAllocationHandler,
  type ReleaseAcceptanceAllocationRecord,
  type ReleaseAcceptanceAllocationRepo,
} from './settlement.releaseAcceptanceAllocation.handler.js';

interface AcceptanceRow {
  acceptanceNo: string;
  settlementEntityId: string;
  releasableCents: number;
  currency: string;
}

class InMemoryRepo implements ReleaseAcceptanceAllocationRepo {
  private readonly byKey = new Map<string, ReleaseAcceptanceAllocationRecord>();
  private readonly acceptances = new Map<string, AcceptanceRow>();
  public insertCalls = 0;

  constructor(rows: AcceptanceRow[]) {
    for (const row of rows) {
      this.acceptances.set(row.acceptanceNo, row);
    }
  }

  async findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<ReleaseAcceptanceAllocationRecord | null> {
    return this.byKey.get(idempotencyKey) ?? null;
  }

  async findAcceptance(acceptanceNo: string): Promise<AcceptanceRow | null> {
    return this.acceptances.get(acceptanceNo) ?? null;
  }

  async insert(
    idempotencyKey: string,
    record: ReleaseAcceptanceAllocationRecord,
  ): Promise<ReleaseAcceptanceAllocationRecord> {
    this.insertCalls += 1;
    const existing = this.byKey.get(idempotencyKey);
    if (existing) {
      return existing;
    }
    this.byKey.set(idempotencyKey, record);
    return record;
  }
}

const fixedNow = () => new Date('2024-06-01T00:00:00.000Z');

function makeRepo(): InMemoryRepo {
  return new InMemoryRepo([
    {
      acceptanceNo: 'ACC-2024-0001',
      settlementEntityId: 'ENT-001',
      releasableCents: 100000,
      currency: 'CNY',
    },
  ]);
}

const validRequest = {
  idempotencyKey: 'idem-key-0001',
  acceptanceNo: 'ACC-2024-0001',
  settlementEntityId: 'ENT-001',
  releaseAmountCents: 50000,
  currency: 'CNY',
  operatorId: 'user-42',
  remark: 'release on acceptance',
};

describe('settlement.releaseAcceptanceAllocation', () => {
  it('正常路径：释放验收分配成功', async () => {
    const repo = makeRepo();
    const result = await releaseAcceptanceAllocationHandler(repo, validRequest, fixedNow);

    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.data).toBeDefined();
    expect(result.data?.acceptanceNo).toBe('ACC-2024-0001');
    expect(result.data?.releaseAmountCents).toBe(50000);
    expect(result.data?.status).toBe('RELEASED');
    expect(result.data?.idempotentReplay).toBe(false);
    expect(result.data?.createdAt).toBe('2024-06-01T00:00:00.000Z');
    expect(repo.insertCalls).toBe(1);
  });

  it('参数非法：金额非正整数被拒绝', async () => {
    const repo = makeRepo();
    const result = await releaseAcceptanceAllocationHandler(
      repo,
      { ...validRequest, releaseAmountCents: -1 },
      fixedNow,
    );

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INVALID_ARGUMENT');
    expect(repo.insertCalls).toBe(0);
  });

  it('参数非法：缺少幂等键被拒绝', async () => {
    const repo = makeRepo();
    const { idempotencyKey: _omit, ...rest } = validRequest;
    const result = await releaseAcceptanceAllocationHandler(repo, rest, fixedNow);

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INVALID_ARGUMENT');
    expect(repo.insertCalls).toBe(0);
  });

  it('重复提交：相同幂等键返回首次结果且不重复落库', async () => {
    const repo = makeRepo();
    const first = await releaseAcceptanceAllocationHandler(repo, validRequest, fixedNow);
    const second = await releaseAcceptanceAllocationHandler(repo, validRequest, fixedNow);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.data?.allocationId).toBe(first.data?.allocationId);
    expect(second.data?.idempotentReplay).toBe(true);
    expect(repo.insertCalls).toBe(1);
  });

  it('业务冲突：释放金额超过可释放额度', async () => {
    const repo = makeRepo();
    const result = await releaseAcceptanceAllocationHandler(
      repo,
      { ...validRequest, releaseAmountCents: 200000 },
      fixedNow,
    );

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('CONFLICT');
    expect(repo.insertCalls).toBe(0);
  });

  it('不存在：验收单不存在返回 NOT_FOUND', async () => {
    const repo = makeRepo();
    const result = await releaseAcceptanceAllocationHandler(
      repo,
      { ...validRequest, acceptanceNo: 'ACC-UNKNOWN-9999' },
      fixedNow,
    );

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('NOT_FOUND');
  });
});
