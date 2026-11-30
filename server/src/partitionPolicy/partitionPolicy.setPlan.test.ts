import { describe, expect, it } from 'vitest';
import {
  createSetPlanHandler,
  setPlan,
  validateInput,
  type AuthContext,
  type PartitionPolicyRecord,
  type PartitionPolicyRepo,
  type SetPlanDeps,
  type SetPlanInput,
  type TableMeta,
} from './partitionPolicy.setPlan.handler.js';

const TABLES: Record<string, TableMeta> = {
  orders: {
    table_name: 'orders',
    columns: [
      { name: 'id', nullable: false, generated: false },
      { name: 'created_at', nullable: false, generated: false },
      { name: 'gen_col', nullable: false, generated: true },
      { name: 'maybe', nullable: true, generated: false },
    ],
  },
};

function makeRepo(seed: PartitionPolicyRecord[] = []): PartitionPolicyRepo {
  const store: PartitionPolicyRecord[] = seed.map((r) => ({ ...r }));
  return {
    async getTableMeta(tableName: string): Promise<TableMeta | null> {
      return TABLES[tableName] ?? null;
    },
    async listByTenantAndTable(tenantId: string, tableName: string): Promise<PartitionPolicyRecord[]> {
      return store
        .filter((r) => r.tenant_id === tenantId && r.table_name === tableName)
        .map((r) => ({ ...r }));
    },
    async upsertDraft(record: PartitionPolicyRecord): Promise<PartitionPolicyRecord> {
      const idx = store.findIndex(
        (r) =>
          r.tenant_id === record.tenant_id &&
          r.table_name === record.table_name &&
          r.status === 'draft',
      );
      if (idx >= 0) {
        store[idx] = { ...record };
      } else {
        store.push({ ...record });
      }
      return { ...record };
    },
  };
}

const NOW = new Date('2025-03-15T00:00:00.000Z');

function deps(repo: PartitionPolicyRepo): SetPlanDeps {
  return { repo, now: () => NOW };
}

const AUTH_A: AuthContext = { tenant_id: 'tenant-a' };
const AUTH_B: AuthContext = { tenant_id: 'tenant-b' };

function baseInput(over: Partial<SetPlanInput> = {}): SetPlanInput {
  return {
    tenant_id: 'tenant-a',
    table_name: 'orders',
    mode: 'MONTH',
    effective_from: '2025-04',
    ...over,
  };
}

describe('partitionPolicy.setPlan', () => {
  it('正常路径：写入 draft 且不立即生效', async () => {
    const repo = makeRepo();
    const res = await setPlan(baseInput(), AUTH_A, deps(repo));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.status).toBe('draft');
    expect(res.data.route_key).toBe('created_at');
    expect(res.data.mode).toBe('MONTH');
    expect(res.data.tenant_id).toBe('tenant-a');
  });

  it('参数非法：mode 非法 / 生效年月早于当前月 / 跨租户', async () => {
    const repo = makeRepo();
    const badMode = await setPlan(
      baseInput({ mode: 'WEEK' as unknown as SetPlanInput['mode'] }),
      AUTH_A,
      deps(repo),
    );
    expect(badMode.ok).toBe(false);
    if (!badMode.ok) expect(badMode.code).toBe('INVALID_MODE');

    const tooEarly = await setPlan(baseInput({ effective_from: '2025-02' }), AUTH_A, deps(repo));
    expect(tooEarly.ok).toBe(false);
    if (!tooEarly.ok) expect(tooEarly.code).toBe('EFFECTIVE_FROM_TOO_EARLY');

    const crossTenant = await setPlan(baseInput({ tenant_id: 'tenant-b' }), AUTH_A, deps(repo));
    expect(crossTenant.ok).toBe(false);
    if (!crossTenant.ok) expect(crossTenant.code).toBe('TENANT_MISMATCH');

    const badKey = await setPlan(baseInput({ route_key: 'id' }), AUTH_A, deps(repo));
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.code).toBe('INVALID_ROUTE_KEY');

    const genKey = await setPlan(baseInput({ route_key: 'gen_col' }), AUTH_A, deps(repo));
    expect(genKey.ok).toBe(false);
    if (!genKey.ok) expect(genKey.code).toBe('INVALID_ROUTE_KEY');

    const nullableKey = await setPlan(baseInput({ route_key: 'maybe' }), AUTH_A, deps(repo));
    expect(nullableKey.ok).toBe(false);
    if (!nullableKey.ok) expect(nullableKey.code).toBe('INVALID_ROUTE_KEY');

    const missingTable = await setPlan(baseInput({ table_name: 'nope' }), AUTH_A, deps(repo));
    expect(missingTable.ok).toBe(false);
    if (!missingTable.ok) expect(missingTable.code).toBe('TABLE_NOT_FOUND');
  });

  it('重复提交（幂等）：相同 draft 返回同一份，不同内容冲突', async () => {
    const repo = makeRepo();
    const first = await setPlan(baseInput(), AUTH_A, deps(repo));
    expect(first.ok).toBe(true);
    const second = await setPlan(baseInput(), AUTH_A, deps(repo));
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
    const conflict = await setPlan(baseInput({ mode: 'YEAR' }), AUTH_A, deps(repo));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('DRAFT_CONFLICT');
  });

  it('跨租户隔离：双租户同表各一份 draft，改 A 不影响 B', async () => {
    const repo = makeRepo();
    const a1 = await setPlan(baseInput({ tenant_id: 'tenant-a', mode: 'MONTH' }), AUTH_A, deps(repo));
    const b1 = await setPlan(
      baseInput({ tenant_id: 'tenant-b', mode: 'YEAR', effective_from: '2025-06' }),
      AUTH_B,
      deps(repo),
    );
    expect(a1.ok).toBe(true);
    expect(b1.ok).toBe(true);
    if (!a1.ok || !b1.ok) return;

    const bSnapshot: PartitionPolicyRecord = { ...b1.data };

    const a2 = await setPlan(
      baseInput({ tenant_id: 'tenant-a', mode: 'YEAR', effective_from: '2025-05' }),
      AUTH_A,
      deps(repo),
    );
    expect(a2.ok).toBe(false);
    if (!a2.ok) expect(a2.code).toBe('DRAFT_CONFLICT');

    const bList = await repo.listByTenantAndTable('tenant-b', 'orders');
    expect(bList).toHaveLength(1);
    const bAfter = bList[0];
    expect(bAfter.tenant_id).toBe(bSnapshot.tenant_id);
    expect(bAfter.table_name).toBe(bSnapshot.table_name);
    expect(bAfter.mode).toBe(bSnapshot.mode);
    expect(bAfter.effective_from).toBe(bSnapshot.effective_from);
    expect(bAfter.route_key).toBe(bSnapshot.route_key);
    expect(bAfter.status).toBe(bSnapshot.status);
    expect(bAfter.updated_at).toBe(bSnapshot.updated_at);

    const aList = await repo.listByTenantAndTable('tenant-a', 'orders');
    expect(aList).toHaveLength(1);
    expect(aList[0].tenant_id).toBe('tenant-a');
    expect(aList[0].mode).toBe('MONTH');
  });

  it('validateInput 与 createSetPlanHandler 可用', async () => {
    const v = validateInput(baseInput(), AUTH_A);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.data.route_key).toBe('created_at');

    const handler = createSetPlanHandler(deps(makeRepo()));
    const res = await handler(baseInput(), AUTH_A);
    expect(res.ok).toBe(true);
  });
});
