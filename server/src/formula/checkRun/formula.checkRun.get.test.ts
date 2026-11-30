import { describe, it, expect, vi } from 'vitest';
import {
  handler,
  validateRequest,
  type CheckRunRepo,
  type CheckRunRecord,
} from './formula.checkRun.get.handler.js';

const TENANT = 'tenant-001';
const RUN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const BIZ_DATE = '2024-06-01';

function makeRecord(overrides: Partial<CheckRunRecord> = {}): CheckRunRecord {
  return {
    tenantId: TENANT,
    runId: RUN_ID,
    businessDate: BIZ_DATE,
    formulaId: 'formula-abc',
    status: 'succeeded',
    checkedCount: 10,
    failedCount: 0,
    message: null,
    createdAt: '2024-06-01T00:00:00.000Z',
    updatedAt: '2024-06-01T00:01:00.000Z',
    ...overrides,
  };
}

function makeRepo(record: CheckRunRecord | null): CheckRunRepo {
  return {
    findByTenantAndRun: vi.fn(async () => record),
  };
}

describe('formula.checkRun.get', () => {
  it('正常路径：按 tenant + runId + businessDate 返回运行详情', async () => {
    const record = makeRecord();
    const repo = makeRepo(record);

    const res = await handler(repo, {
      tenantId: TENANT,
      runId: RUN_ID,
      businessDate: BIZ_DATE,
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.run).toEqual(record);
    }
    expect(repo.findByTenantAndRun).toHaveBeenCalledWith(
      TENANT,
      RUN_ID,
      BIZ_DATE,
    );
  });

  it('参数非法：缺少 tenantId / 非法 UUID / 非法日期均返回 INVALID_ARGUMENT', async () => {
    const repo = makeRepo(makeRecord());

    const missingTenant = await handler(repo, {
      runId: RUN_ID,
      businessDate: BIZ_DATE,
    });
    expect(missingTenant.ok).toBe(false);
    if (!missingTenant.ok) {
      expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');
    }

    const badUuid = await handler(repo, {
      tenantId: TENANT,
      runId: 'not-a-uuid',
      businessDate: BIZ_DATE,
    });
    expect(badUuid.ok).toBe(false);
    if (!badUuid.ok) {
      expect(badUuid.error.code).toBe('INVALID_ARGUMENT');
    }

    const badDate = await handler(repo, {
      tenantId: TENANT,
      runId: RUN_ID,
      businessDate: '2024-13-40',
    });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.error.code).toBe('INVALID_ARGUMENT');
    }

    expect(repo.findByTenantAndRun).not.toHaveBeenCalled();
  });

  it('重复提交（幂等）：相同入参多次调用返回一致结果且不产生副作用', async () => {
    const record = makeRecord();
    const repo = makeRepo(record);
    const req = { tenantId: TENANT, runId: RUN_ID, businessDate: BIZ_DATE };

    const first = await handler(repo, req);
    const second = await handler(repo, req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
    expect(repo.findByTenantAndRun).toHaveBeenCalledTimes(2);
  });

  it('未找到：repo 返回 null 时返回 NOT_FOUND', async () => {
    const repo = makeRepo(null);
    const res = await handler(repo, {
      tenantId: TENANT,
      runId: RUN_ID,
      businessDate: BIZ_DATE,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('NOT_FOUND');
    }
  });

  it('租户不一致：记录租户与请求租户不符时返回 TENANT_MISMATCH', async () => {
    const repo = makeRepo(makeRecord({ tenantId: 'tenant-999' }));
    const res = await handler(repo, {
      tenantId: TENANT,
      runId: RUN_ID,
      businessDate: BIZ_DATE,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('TENANT_MISMATCH');
    }
  });

  it('validateRequest 对合法入参返回规范化数据', () => {
    const res = validateRequest({
      tenantId: TENANT,
      runId: RUN_ID,
      businessDate: BIZ_DATE,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data).toEqual({
        tenantId: TENANT,
        runId: RUN_ID,
        businessDate: BIZ_DATE,
      });
    }
  });
});
