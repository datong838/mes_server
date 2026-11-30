import { describe, it, expect, vi } from 'vitest';
import {
  listPartitionPolicies,
  validateListInput,
  assertTenantScope,
  type AuthContext,
  type PartitionPolicyRepo,
  type PartitionPolicyRow,
} from './partitionPolicy.list.handler.js';

function makeRepo(rows: PartitionPolicyRow[]): PartitionPolicyRepo {
  return {
    listByTenant: vi.fn(async (tenantId: string) =>
      rows.filter((r) => r.tenant_id === tenantId),
    ),
  };
}

const auth: AuthContext = { tenantId: 'tenant-a', shard: 'shard-01' };

const rows: PartitionPolicyRow[] = [
  { tenant_id: 'tenant-a', table_name: 'orders', mode: 'monthly', effective_from: '2024-01', status: 'active' },
  { tenant_id: 'tenant-a', table_name: 'payments', mode: 'yearly', effective_from: '2024-01', status: 'active' },
  { tenant_id: 'tenant-b', table_name: 'orders', mode: 'daily', effective_from: '2024-06', status: 'pending' },
];

describe('partitionPolicy.list', () => {
  it('正常路径：返回本租户全部表策略，跨租户同表互不影响', async () => {
    const repo = makeRepo(rows);
    const res = await listPartitionPolicies(repo, auth, { tenant_id: 'tenant-a' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.tenant_id).toBe('tenant-a');
    expect(res.data.total).toBe(2);
    expect(res.data.items.map((i) => i.table_name)).toEqual(['orders', 'payments']);
    expect(res.data.items.every((i) => i.tenant_id === 'tenant-a')).toBe(true);
    expect(repo.listByTenant).toHaveBeenCalledWith('tenant-a');
  });

  it('参数非法：缺少 tenant_id 或格式非法返回 INVALID_ARGUMENT', async () => {
    const repo = makeRepo(rows);
    const missing = await listPartitionPolicies(repo, auth, {});
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const bad = validateListInput({ tenant_id: 'bad tenant!' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('INVALID_ARGUMENT');

    const notObj = validateListInput(null);
    expect(notObj.ok).toBe(false);
    expect(repo.listByTenant).not.toHaveBeenCalled();
  });

  it('重复提交（幂等）：相同入参多次调用返回一致结果', async () => {
    const repo = makeRepo(rows);
    const first = await listPartitionPolicies(repo, auth, { tenant_id: 'tenant-a' });
    const second = await listPartitionPolicies(repo, auth, { tenant_id: 'tenant-a' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
    expect(repo.listByTenant).toHaveBeenCalledTimes(2);
  });

  it('租户作用域：跨租户查询被拒绝', async () => {
    const repo = makeRepo(rows);
    const res = await listPartitionPolicies(repo, auth, { tenant_id: 'tenant-b' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('FORBIDDEN_TENANT');
    expect(repo.listByTenant).not.toHaveBeenCalled();

    const noAuth = assertTenantScope(undefined, 'tenant-a');
    expect(noAuth?.code).toBe('UNAUTHENTICATED');
  });
});
