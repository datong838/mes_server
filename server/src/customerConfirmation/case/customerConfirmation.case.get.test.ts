import { describe, it, expect, vi } from 'vitest';
import {
  createCaseService,
  createGetCaseHandler,
  ERROR_CODES,
  type CaseRepo,
  type CustomerConfirmationCase,
} from './customerConfirmation.case.get.handler.js';

const TENANT = 'tenant-001';
const CASE_ID = '11111111-2222-3333-4444-555555555555';
const BIZ_DATE = '2024-06-01';

function makeRow(overrides: Partial<CustomerConfirmationCase> = {}): CustomerConfirmationCase {
  return {
    tenantId: TENANT,
    caseId: CASE_ID,
    bizDate: BIZ_DATE,
    caseNo: 'CC-20240601-0001',
    customerId: 'cust-001',
    status: 'PENDING',
    confirmedAt: null,
    updatedAt: '2024-06-01T08:00:00.000Z',
    ...overrides,
  };
}

function makeRepo(row: CustomerConfirmationCase | null): CaseRepo {
  return {
    findByTenantAndAnchor: vi.fn(async () => row),
  };
}

describe('customerConfirmation.case.get', () => {
  it('正常路径：携带 tenant + 分区锚定位返回案件', async () => {
    const repo = makeRepo(makeRow());
    const handler = createGetCaseHandler(createCaseService(repo));

    const res = await handler({ tenantId: TENANT, caseId: CASE_ID, bizDate: BIZ_DATE });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.caseId).toBe(CASE_ID);
      expect(res.data.tenantId).toBe(TENANT);
      expect(res.data.bizDate).toBe(BIZ_DATE);
    }
    expect(repo.findByTenantAndAnchor).toHaveBeenCalledTimes(1);
    expect(repo.findByTenantAndAnchor).toHaveBeenCalledWith({
      tenantId: TENANT,
      caseId: CASE_ID,
      bizDate: BIZ_DATE,
    });
  });

  it('参数非法：缺少 tenantId 返回 TENANT_REQUIRED，且不触达 repo', async () => {
    const repo = makeRepo(makeRow());
    const handler = createGetCaseHandler(createCaseService(repo));

    const res = await handler({ caseId: CASE_ID, bizDate: BIZ_DATE });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe(ERROR_CODES.TENANT_REQUIRED);
    }
    expect(repo.findByTenantAndAnchor).not.toHaveBeenCalled();
  });

  it('参数非法：缺少分区锚点 bizDate 返回 ANCHOR_REQUIRED', async () => {
    const repo = makeRepo(makeRow());
    const handler = createGetCaseHandler(createCaseService(repo));

    const res = await handler({ tenantId: TENANT, caseId: CASE_ID });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe(ERROR_CODES.ANCHOR_REQUIRED);
    }
    expect(repo.findByTenantAndAnchor).not.toHaveBeenCalled();
  });

  it('参数非法：caseId 非 UUID 返回 ANCHOR_REQUIRED', async () => {
    const repo = makeRepo(makeRow());
    const handler = createGetCaseHandler(createCaseService(repo));

    const res = await handler({ tenantId: TENANT, caseId: 'not-a-uuid', bizDate: BIZ_DATE });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe(ERROR_CODES.ANCHOR_REQUIRED);
    }
    expect(repo.findByTenantAndAnchor).not.toHaveBeenCalled();
  });

  it('重复提交（幂等）：相同入参多次调用返回一致结果', async () => {
    const repo = makeRepo(makeRow());
    const handler = createGetCaseHandler(createCaseService(repo));
    const input = { tenantId: TENANT, caseId: CASE_ID, bizDate: BIZ_DATE };

    const first = await handler(input);
    const second = await handler(input);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
    expect(repo.findByTenantAndAnchor).toHaveBeenCalledTimes(2);
  });

  it('未命中：返回 NOT_FOUND 错误码', async () => {
    const repo = makeRepo(null);
    const handler = createGetCaseHandler(createCaseService(repo));

    const res = await handler({ tenantId: TENANT, caseId: CASE_ID, bizDate: BIZ_DATE });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe(ERROR_CODES.NOT_FOUND);
    }
  });
});
