import { describe, it, expect, beforeEach } from 'vitest';
import {
  activatePartitionPolicy,
  partitionPolicyActivateHandler,
  ActivateError,
  type ActivateDeps,
  type KeyGuard,
  type KeyGuardResult,
  type PartitionPolicy,
  type PartitionPolicyRepo,
} from './partitionPolicy.activate.handler.js';
import { routeWrite, RouteError } from './route-policy.js';

class InMemoryRepo implements PartitionPolicyRepo {
  rows: PartitionPolicy[] = [];
  async findByTenantAndTable(tenantId: string, tableName: string): Promise<PartitionPolicy[]> {
    return this.rows.filter((r) => r.tenantId === tenantId && r.tableName === tableName);
  }
  async save(policy: PartitionPolicy): Promise<void> {
    // 唯一键是 (tenant, table, effectiveFrom)：状态迁移（draft→active、active→superseded）
    // 必须**替换原行**。旧实现把 status 也塞进匹配键，状态一变就匹配不到 → 变成"追加
    // 新行"，原 draft 行永远留在数组里 —— 「重复提交幂等」那条用例因此永远拿不到
    // DRAFT_NOT_FOUND（2026-11-30 全量跑出来的唯一真失败）。
    const idx = this.rows.findIndex(
      (r) => r.tenantId === policy.tenantId
        && r.tableName === policy.tableName
        && r.effectiveFrom === policy.effectiveFrom,
    );
    if (idx >= 0) {
      this.rows[idx] = policy;
    } else {
      this.rows.push(policy);
    }
  }
}

class StubGuard implements KeyGuard {
  constructor(private readonly result: KeyGuardResult) {}
  async check(): Promise<KeyGuardResult> {
    return this.result;
  }
}

const PASS_GUARD: KeyGuardResult = {
  hasTenantKey: true,
  hasRoutingKey: true,
  passed: true,
  failures: [],
};

const FIXED_NOW = new Date('2025-03-15T00:00:00.000Z');

function makeDeps(repo: PartitionPolicyRepo, guard: KeyGuardResult = PASS_GUARD): ActivateDeps {
  return {
    repo,
    keyGuard: new StubGuard(guard),
    now: () => FIXED_NOW,
    newId: () => 'fixed-id',
  };
}

const TENANT_A = 'tenant-xude';
const TENANT_B = 'tenant-other';
const TABLE = 'orders';

describe('partitionPolicy.activate', () => {
  let repo: InMemoryRepo;

  beforeEach(() => {
    repo = new InMemoryRepo();
  });

  it('正常路径：发布 draft 为 active 并 supersede 本租户本表旧策略', async () => {
    repo.rows.push(
      { tenantId: TENANT_A, tableName: TABLE, mode: 'YEAR', effectiveFrom: '2024-01', status: 'active', updatedAt: '2024-01-01T00:00:00.000Z' },
      { tenantId: TENANT_A, tableName: TABLE, mode: 'MONTH', effectiveFrom: '2025-04', status: 'draft', updatedAt: '2025-03-01T00:00:00.000Z' },
    );

    const result = await activatePartitionPolicy(
      { tenantId: TENANT_A, authTenantId: TENANT_A, tableName: TABLE },
      makeDeps(repo),
    );

    expect(result.activated.status).toBe('active');
    expect(result.activated.mode).toBe('MONTH');
    expect(result.activated.effectiveFrom).toBe('2025-04');
    expect(result.superseded).toHaveLength(1);
    expect(result.superseded[0]?.status).toBe('superseded');

    const activeRows = repo.rows.filter((r) => r.tenantId === TENANT_A && r.status === 'active');
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0]?.mode).toBe('MONTH');
  });

  it('参数非法：tenantId 缺失或与认证租户不一致时拒绝', async () => {
    await expect(
      activatePartitionPolicy(
        { tenantId: '', authTenantId: TENANT_A, tableName: TABLE },
        makeDeps(repo),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    await expect(
      activatePartitionPolicy(
        { tenantId: TENANT_B, authTenantId: TENANT_A, tableName: TABLE },
        makeDeps(repo),
      ),
    ).rejects.toMatchObject({ code: 'TENANT_MISMATCH' });

    const resp = await partitionPolicyActivateHandler(
      { tenantId: TENANT_A, authTenantId: TENANT_A, tableName: '' },
      makeDeps(repo),
    );
    expect(resp.ok).toBe(false);
    expect(resp.code).toBe('INVALID_INPUT');
  });

  it('重复提交（幂等）：无 draft 时再次发布返回 DRAFT_NOT_FOUND 且不改变状态', async () => {
    repo.rows.push(
      { tenantId: TENANT_A, tableName: TABLE, mode: 'MONTH', effectiveFrom: '2025-04', status: 'draft', updatedAt: '2025-03-01T00:00:00.000Z' },
    );
    const deps = makeDeps(repo);
    const first = await activatePartitionPolicy(
      { tenantId: TENANT_A, authTenantId: TENANT_A, tableName: TABLE },
      deps,
    );
    expect(first.activated.status).toBe('active');

    const snapshot = repo.rows.map((r) => ({ ...r }));
    await expect(
      activatePartitionPolicy(
        { tenantId: TENANT_A, authTenantId: TENANT_A, tableName: TABLE },
        deps,
      ),
    ).rejects.toBeInstanceOf(ActivateError);
    expect(repo.rows).toEqual(snapshot);
  });

  it('带键门禁未通过时拒绝发布', async () => {
    repo.rows.push(
      { tenantId: TENANT_A, tableName: TABLE, mode: 'MONTH', effectiveFrom: '2025-04', status: 'draft', updatedAt: '2025-03-01T00:00:00.000Z' },
    );
    const failing: KeyGuardResult = {
      hasTenantKey: true,
      hasRoutingKey: false,
      passed: false,
      failures: ['P03: missing routing key'],
    };
    await expect(
      activatePartitionPolicy(
        { tenantId: TENANT_A, authTenantId: TENANT_A, tableName: TABLE },
        makeDeps(repo, failing),
      ),
    ).rejects.toMatchObject({ code: 'KEY_GUARD_FAILED' });
  });

  it('跨租户隔离：A 发布并 supersede 后，B 同表策略逐字段保持不变', async () => {
    const bPolicy: PartitionPolicy = {
      tenantId: TENANT_B,
      tableName: TABLE,
      mode: 'YEAR',
      effectiveFrom: '2024-06',
      status: 'active',
      updatedAt: '2024-06-01T00:00:00.000Z',
    };
    repo.rows.push(
      { tenantId: TENANT_A, tableName: TABLE, mode: 'YEAR', effectiveFrom: '2024-01', status: 'active', updatedAt: '2024-01-01T00:00:00.000Z' },
      { tenantId: TENANT_A, tableName: TABLE, mode: 'MONTH', effectiveFrom: '2025-04', status: 'draft', updatedAt: '2025-03-01T00:00:00.000Z' },
      { ...bPolicy },
    );

    await activatePartitionPolicy(
      { tenantId: TENANT_A, authTenantId: TENANT_A, tableName: TABLE },
      makeDeps(repo),
    );

    const bRows = repo.rows.filter((r) => r.tenantId === TENANT_B && r.tableName === TABLE);
    expect(bRows).toHaveLength(1);
    const b = bRows[0];
    expect(b).toBeDefined();
    if (b == null) throw new Error('B policy missing');
    expect(b.tenantId).toBe(bPolicy.tenantId);
    expect(b.tableName).toBe(bPolicy.tableName);
    expect(b.mode).toBe(bPolicy.mode);
    expect(b.effectiveFrom).toBe(bPolicy.effectiveFrom);
    expect(b.status).toBe(bPolicy.status);
    expect(b.updatedAt).toBe(bPolicy.updatedAt);
  });
});

describe('route-policy', () => {
  const activeMonth: PartitionPolicy = {
    tenantId: TENANT_A,
    tableName: TABLE,
    mode: 'MONTH',
    effectiveFrom: '2025-04',
    status: 'active',
    updatedAt: '2025-03-15T00:00:00.000Z',
  };

  it('正常路径：到达生效年月后按 MONTH 写新分区', () => {
    const r = routeWrite(
      { tenantId: TENANT_A, tableName: TABLE, createdAt: '2025-04-10T00:00:00.000Z' },
      [activeMonth],
    );
    expect(r.mode).toBe('MONTH');
    expect(r.partition).toBe('p_2025_04');
  });

  it('生效年月前写旧分区（NONE 固定分区）', () => {
    const r = routeWrite(
      { tenantId: TENANT_A, tableName: TABLE, createdAt: '2025-03-10T00:00:00.000Z' },
      [activeMonth],
    );
    expect(r.mode).toBe('NONE');
    expect(r.partition).toBe('p_default');
  });

  it('参数非法：缺少 createdAt 或租户不匹配时拒绝', () => {
    expect(() =>
      routeWrite(
        { tenantId: TENANT_A, tableName: TABLE, createdAt: '' },
        [activeMonth],
      ),
    ).toThrow(RouteError);

    expect(() =>
      routeWrite(
        { tenantId: TENANT_B, tableName: TABLE, createdAt: '2025-04-10T00:00:00.000Z' },
        [activeMonth],
      ),
    ).toThrow(RouteError);
  });

  it('重复提交（幂等）：同一输入多次路由结果一致', () => {
    const input = { tenantId: TENANT_A, tableName: TABLE, createdAt: '2025-05-01T00:00:00.000Z' };
    const a = routeWrite(input, [activeMonth]);
    const b = routeWrite(input, [activeMonth]);
    expect(a).toEqual(b);
    expect(a.partition).toBe('p_2025_05');
  });
});
