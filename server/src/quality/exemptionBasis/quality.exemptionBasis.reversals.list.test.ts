import { describe, it, expect, beforeEach } from 'vitest';
import handler, {
  __seedReversals,
  __resetReversals,
  type ReversalRecord,
  type ReversalsListRequest,
} from './quality.exemptionBasis.reversals.list.handler.js';

function makeRecord(overrides: Partial<ReversalRecord> = {}): ReversalRecord {
  return {
    reversalId: 'rev-1',
    exemptionBasisId: 'eb-1',
    tenantId: 'tenant-a',
    businessDate: '2024-05-01',
    reason: 'over-claim',
    amount: 100,
    createdAt: '2024-05-01T10:00:00.000Z',
    ...overrides,
  };
}

function baseRequest(overrides: Partial<ReversalsListRequest> = {}): ReversalsListRequest {
  return {
    tenantId: 'tenant-a',
    exemptionBasisId: 'eb-1',
    businessDateFrom: '2024-05-01',
    businessDateTo: '2024-05-31',
    ...overrides,
  };
}

beforeEach(() => {
  __resetReversals();
});

describe('quality.exemptionBasis.reversals.list', () => {
  it('正常路径：按 tenant + 锚定位 + 业务日期区间返回记录', () => {
    __seedReversals([
      makeRecord({ reversalId: 'rev-1', businessDate: '2024-05-02' }),
      makeRecord({ reversalId: 'rev-2', businessDate: '2024-05-03' }),
      makeRecord({ reversalId: 'rev-3', tenantId: 'tenant-b' }),
      makeRecord({ reversalId: 'rev-4', exemptionBasisId: 'eb-2' }),
      makeRecord({ reversalId: 'rev-5', businessDate: '2024-06-01' }),
    ]);

    const resp = handler(baseRequest());

    expect(resp.resultKind).toBe('ok');
    expect(resp.total).toBe(2);
    expect(resp.items.map((r) => r.reversalId)).toEqual(['rev-1', 'rev-2']);
    expect(resp.nextCursor).toBeNull();
    expect(resp.receiptId.length).toBeGreaterThan(0);
  });

  it('分页：pageSize + cursor 正确翻页', () => {
    __seedReversals([
      makeRecord({ reversalId: 'rev-1', businessDate: '2024-05-01' }),
      makeRecord({ reversalId: 'rev-2', businessDate: '2024-05-02' }),
      makeRecord({ reversalId: 'rev-3', businessDate: '2024-05-03' }),
    ]);

    const first = handler(baseRequest({ pageSize: 2 }));
    expect(first.resultKind).toBe('ok');
    expect(first.items.map((r) => r.reversalId)).toEqual(['rev-1', 'rev-2']);
    expect(first.nextCursor).not.toBeNull();

    const cursor = first.nextCursor;
    if (cursor === null) throw new Error('expected cursor');

    const second = handler(baseRequest({ pageSize: 2, cursor }));
    expect(second.resultKind).toBe('ok');
    expect(second.items.map((r) => r.reversalId)).toEqual(['rev-3']);
    expect(second.nextCursor).toBeNull();
  });

  it('参数非法：缺 tenant / 日期格式错 / 日期区间倒置 / pageSize 非法', () => {
    const noTenant = handler(baseRequest({ tenantId: '' }));
    expect(noTenant.resultKind).toBe('invalid_argument');
    expect(noTenant.errorCode).toBe('INVALID_TENANT');

    const badDate = handler(baseRequest({ businessDateFrom: '2024/05/01' }));
    expect(badDate.resultKind).toBe('invalid_argument');
    expect(badDate.errorCode).toBe('INVALID_BUSINESS_DATE_FROM');

    const reversed = handler(
      baseRequest({ businessDateFrom: '2024-05-31', businessDateTo: '2024-05-01' }),
    );
    expect(reversed.resultKind).toBe('invalid_argument');
    expect(reversed.errorCode).toBe('INVALID_DATE_RANGE');

    const badPageSize = handler(baseRequest({ pageSize: 0 }));
    expect(badPageSize.resultKind).toBe('invalid_argument');
    expect(badPageSize.errorCode).toBe('INVALID_PAGE_SIZE');

    const badCursor = handler(baseRequest({ cursor: 'not-a-cursor' }));
    expect(badCursor.resultKind).toBe('invalid_argument');
    expect(badCursor.errorCode).toBe('INVALID_CURSOR');
  });

  it('幂等：相同 idempotencyKey 重复提交返回一致结果集', () => {
    __seedReversals([
      makeRecord({ reversalId: 'rev-1', businessDate: '2024-05-01' }),
      makeRecord({ reversalId: 'rev-2', businessDate: '2024-05-02' }),
    ]);

    const req = baseRequest({ idempotencyKey: 'idem-123' });
    const first = handler(req);
    const second = handler(req);

    expect(first.resultKind).toBe('ok');
    expect(second.resultKind).toBe('ok');
    expect(first.idempotencyKey).toBe('idem-123');
    expect(second.idempotencyKey).toBe('idem-123');
    expect(second.items).toEqual(first.items);
    expect(second.total).toBe(first.total);
    expect(second.nextCursor).toBe(first.nextCursor);
  });
});
