import { describe, it, expect } from 'vitest';
import {
  validateQuery,
  listUnits,
  handleUnitsList,
  type UnitsRepo,
  type UnitRecord,
} from './importNormalizationCapture.units.list.handler.js';

function makeRepo(seed: UnitRecord[]): UnitsRepo {
  return {
    async listByTenantAndDate({ tenantId, bizDate, batchId, cursor, limit }) {
      let rows = seed.filter((r) => r.tenantId === tenantId && r.bizDate === bizDate);
      if (batchId) rows = rows.filter((r) => r.batchId === batchId);
      rows = rows.sort((a, b) => (a.unitCode < b.unitCode ? -1 : a.unitCode > b.unitCode ? 1 : 0));
      if (cursor) rows = rows.filter((r) => r.unitCode > cursor);
      return rows.slice(0, limit);
    },
  };
}

function rec(unitCode: string, over: Partial<UnitRecord> = {}): UnitRecord {
  return {
    tenantId: 'tenant-a',
    bizDate: '2024-05-01',
    unitCode,
    unitName: `name-${unitCode}`,
    normalizedName: `norm-${unitCode}`,
    batchId: '11111111-1111-1111-1111-111111111111',
    updatedAt: '2024-05-01T00:00:00.000Z',
    ...over,
  };
}

describe('importNormalizationCapture.units.list', () => {
  it('正常路径：按 tenant + bizDate 返回分页结果', async () => {
    const repo = makeRepo([rec('U001'), rec('U002'), rec('U003')]);
    const result = await handleUnitsList(repo, {
      tenantId: 'tenant-a',
      bizDate: '2024-05-01',
      limit: 2,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.items.map((i) => i.unitCode)).toEqual(['U001', 'U002']);
    expect(result.data.nextCursor).toBe('U002');
  });

  it('参数非法：缺少 tenant 或 bizDate 返回错误码', () => {
    const noTenant = validateQuery({ bizDate: '2024-05-01' });
    expect(noTenant.ok).toBe(false);
    if (!noTenant.ok) expect(noTenant.error.code).toBe('MISSING_TENANT');

    const noDate = validateQuery({ tenantId: 'tenant-a' });
    expect(noDate.ok).toBe(false);
    if (!noDate.ok) expect(noDate.error.code).toBe('MISSING_BIZ_DATE');

    const badDate = validateQuery({ tenantId: 'tenant-a', bizDate: '2024-13-40' });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.error.code).toBe('INVALID_BIZ_DATE');

    const badLimit = validateQuery({ tenantId: 'tenant-a', bizDate: '2024-05-01', limit: 0 });
    expect(badLimit.ok).toBe(false);
    if (!badLimit.ok) expect(badLimit.error.code).toBe('INVALID_LIMIT');
  });

  it('重复提交（幂等）：相同查询多次调用结果一致', async () => {
    const repo = makeRepo([rec('U001'), rec('U002')]);
    const q = { tenantId: 'tenant-a', bizDate: '2024-05-01', limit: 10 };
    const first = await handleUnitsList(repo, q);
    const second = await handleUnitsList(repo, q);
    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.data.items).toHaveLength(2);
  });

  it('租户隔离：不同 tenant 不返回彼此数据', async () => {
    const repo = makeRepo([rec('U001'), rec('U001', { tenantId: 'tenant-b' })]);
    const validated = validateQuery({ tenantId: 'tenant-a', bizDate: '2024-05-01' });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const result = await listUnits(repo, validated.data);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.items).toHaveLength(1);
      expect(result.data.items[0].tenantId).toBe('tenant-a');
    }
  });
});
