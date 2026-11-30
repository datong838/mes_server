import { describe, it, expect, vi } from 'vitest';
import {
  createUsesListHandler,
  isUsesListError,
  type ExemptionBasisUseItem,
  type UsesRepo,
  type UsesListRequest,
} from './quality.exemptionBasis.uses.list.handler.js';

const TENANT = 'tenant-001';
const BASIS_ID = '11111111-2222-3333-4444-555555555555';
const BIZ_DATE = '2024-06-01';

function makeItem(over: Partial<ExemptionBasisUseItem> = {}): ExemptionBasisUseItem {
  return {
    useId: 'use-1',
    basisId: BASIS_ID,
    tenantId: TENANT,
    bizDate: BIZ_DATE,
    refType: 'inspection',
    refId: 'ref-1',
    status: 'active',
    createdAt: '2024-06-01T00:00:00.000Z',
    ...over,
  };
}

function makeRepo(over: Partial<UsesRepo> = {}): UsesRepo {
  return {
    basisExists: vi.fn(async () => true),
    listByBasis: vi.fn(async () => ({ total: 1, items: [makeItem()] })),
    ...over,
  };
}

function baseReq(over: Partial<UsesListRequest> = {}): UsesListRequest {
  return { tenantId: TENANT, basisId: BASIS_ID, bizDate: BIZ_DATE, ...over };
}

describe('quality.exemptionBasis.uses.list', () => {
  it('正常路径：带 tenant + 锚定位返回分页列表', async () => {
    const repo = makeRepo();
    const handler = createUsesListHandler({ repo, newId: () => 'receipt-1' });
    const resp = await handler(baseReq({ page: 1, pageSize: 10 }));

    expect(isUsesListError(resp)).toBe(false);
    if (isUsesListError(resp)) return;
    expect(resp.resultKind).toBe('ok');
    expect(resp.receiptId).toBe('receipt-1');
    expect(resp.tenantId).toBe(TENANT);
    expect(resp.basisId).toBe(BASIS_ID);
    expect(resp.bizDate).toBe(BIZ_DATE);
    expect(resp.total).toBe(1);
    expect(resp.items).toHaveLength(1);
    expect(repo.listByBasis).toHaveBeenCalledWith(
      TENANT,
      BASIS_ID,
      BIZ_DATE,
      1,
      10,
      undefined,
    );
  });

  it('参数非法：缺 tenant / 裸 UUID 无锚 / 非法分页均拒绝', async () => {
    const repo = makeRepo();
    const handler = createUsesListHandler({ repo });

    const noTenant = await handler(baseReq({ tenantId: '' }));
    expect(isUsesListError(noTenant)).toBe(true);
    if (isUsesListError(noTenant)) expect(noTenant.code).toBe('TENANT_REQUIRED');

    const badBasis = await handler(baseReq({ basisId: 'not-a-uuid' }));
    expect(isUsesListError(badBasis)).toBe(true);
    if (isUsesListError(badBasis)) expect(badBasis.code).toBe('ANCHOR_REQUIRED');

    const noDate = await handler(baseReq({ bizDate: '2024/06/01' }));
    expect(isUsesListError(noDate)).toBe(true);
    if (isUsesListError(noDate)) expect(noDate.code).toBe('ANCHOR_REQUIRED');

    const badPage = await handler(baseReq({ page: 0 }));
    expect(isUsesListError(badPage)).toBe(true);
    if (isUsesListError(badPage)) expect(badPage.code).toBe('INVALID_ARGUMENT');

    const badSize = await handler(baseReq({ pageSize: 999 }));
    expect(isUsesListError(badSize)).toBe(true);
    if (isUsesListError(badSize)) expect(badSize.code).toBe('INVALID_ARGUMENT');

    expect(repo.listByBasis).not.toHaveBeenCalled();
  });

  it('重复提交（幂等）：相同入参产生相同 idempotencyKey', async () => {
    const repo = makeRepo();
    let seq = 0;
    const handler = createUsesListHandler({
      repo,
      newId: () => `receipt-${++seq}`,
    });
    const req = baseReq({ page: 2, pageSize: 5, status: 'active' });

    const first = await handler(req);
    const second = await handler(req);

    expect(isUsesListError(first)).toBe(false);
    expect(isUsesListError(second)).toBe(false);
    if (isUsesListError(first) || isUsesListError(second)) return;

    expect(first.idempotencyKey).toBe(second.idempotencyKey);
    expect(first.receiptId).not.toBe(second.receiptId);
    expect(repo.listByBasis).toHaveBeenCalledTimes(2);
  });

  it('basis 不存在时返回 NOT_FOUND 且不查询列表', async () => {
    const repo = makeRepo({ basisExists: vi.fn(async () => false) });
    const handler = createUsesListHandler({ repo });
    const resp = await handler(baseReq());

    expect(isUsesListError(resp)).toBe(true);
    if (isUsesListError(resp)) expect(resp.code).toBe('NOT_FOUND');
    expect(repo.listByBasis).not.toHaveBeenCalled();
  });
});
