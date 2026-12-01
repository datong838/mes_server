/**
 * page-services2.test.ts —— 第 5 步第二批（库位 / 人事异动 / 资金交接）
 *
 * 三个模块的共同点：**老数据只读 + 新写入落独立实体 + 读取时合并**。
 * 所以每个模块都验三件事：读老数据对不对、写新实体不动老表、合并后视图正确。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { LOCATION_PAGES, KIND_LOCATION, createLocationHandlers } from './location.page.js';
import { PERSONNEL_PAGES, KIND_PERSONNEL_CHANGE, createPersonnelHandlers } from './personnel.page.js';
import { CASH_HANDOFF_PAGES, KIND_CASH_HANDOFF_SUBMISSION, createCashHandoffHandlers, computeDifference } from './cash-handoff.page.js';

const DB = process.env.MES_TEST_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = 'b8b8b8b8-b8b8-4b8b-8b8b-b8b8b8b8b8b8';

let pool: Pool;
type H = Map<string, (input: unknown) => Promise<unknown>>;
let loc: H; let pers: H; let cash: H;

const mk = (h: H) => (key: string, params: Record<string, string> = {}, body: unknown = {}, query: Record<string, string> = {}) =>
  withRequestContext({ tenantId: TENANT, credentialId: 'svc2-test' }, () => h.get(key)!({ query, body, params }));

const legacy = async (kind: string, key: string, doc: Record<string, unknown>) => {
  await pool.query(
    `insert into records_data (tenant_id,kind,key,doc,version,created_at,updated_at)
     values ($1,$2,$3,$4,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
     on conflict (tenant_id,kind,key) do update set doc=$4`,
    [TENANT, kind, key, doc]);
};

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 6 });
  await pool.query(`insert into auth.tenant (tenant_id,name,status) values ($1,'svc2-test','active') on conflict do nothing`, [TENANT]);
  loc = createLocationHandlers(pool) as unknown as H;
  pers = createPersonnelHandlers(pool) as unknown as H;
  cash = createCashHandoffHandlers(pool) as unknown as H;
});
beforeEach(async () => {
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
});
afterAll(async () => {
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
  await pool.query('delete from auth.tenant where tenant_id=$1', [TENANT]);
  await pool.end();
});

// ─────────────────────────────────────────────────────────────
describe('LocationService（库位）', () => {
  const seed = async () => {
    await legacy('legacy.full.pubStorePosition', 'p1', { positionName: 'A1', storeName: '仓库1', startCol: 2, startRow: 2, endCol: 4, endRow: 4 });
    await legacy('legacy.full.pubStorePosition', 'p2', { positionName: 'B1', storeName: '仓库1' });
    await legacy('legacy.full.pubStorePosition', 'p3', { positionName: 'C9', storeName: '仓库2' });
  };

  it('注册 4 条路由（含 PUT / DELETE）', () => {
    expect(LOCATION_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'GET locations', 'POST locations', 'PUT locations/{}', 'DELETE locations/{}',
    ]);
  });

  it('列表：老库 3 行 + 坐标；关键字与状态过滤', async () => {
    await seed();
    const r = await mk(loc)('GET locations', {}, {}, { page: '1', pageSize: '10' }) as {
      items: Array<{ id: string; code: string; warehouseCode: string; status: string; capacity: number;
        coordinates: { startCol: number } | null }>;
      total: number; page: number; pageSize: number;
    };
    expect(r.total).toBe(3);
    const a1 = r.items.find((x) => x.code === 'A1')!;
    expect(a1.warehouseCode).toBe('仓库1');
    expect(a1.status).toBe('ACTIVE');
    expect(a1.coordinates!.startCol).toBe(2);

    const kw = await mk(loc)('GET locations', {}, {}, { keyword: '仓库2' }) as { total: number };
    expect(kw.total).toBe(1);
    const st = await mk(loc)('GET locations', {}, {}, { status: 'INACTIVE' }) as { total: number };
    expect(st.total).toBe(0);
  });

  it('新建：重名 409、非法状态 400、新建后立即可见', async () => {
    await seed();
    await expect(mk(loc)('POST locations', {}, {
      code: 'A1', name: 'A1', warehouseCode: '仓库1',
    })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });

    await expect(mk(loc)('POST locations', {}, {
      code: 'Z9', name: 'Z9', warehouseCode: 'W', status: 'BROKEN',
    })).rejects.toMatchObject({ code: 'INVALID_STATUS' });

    const r = await mk(loc)('POST locations', {}, {
      code: 'Z9', name: 'Z9 区', warehouseCode: '仓库1', zoneCode: 'Z', capacity: 30,
    }) as { item: { code: string; capacity: number } };
    expect(r.item.capacity).toBe(30);

    const list = await mk(loc)('GET locations', {}, {}, { pageSize: '50' }) as { total: number };
    expect(list.total).toBe(4);
  });

  it('改老库位：首次改落新实体、不动老表；再改走 CAS', async () => {
    await seed();
    const r = await mk(loc)('PUT locations/{}', { 0: 'A1' }, { name: 'A1 主库位', capacity: 50 }) as {
      item: { name: string; capacity: number; warehouseCode: string }; version: number;
    };
    expect(r.item.name).toBe('A1 主库位');
    expect(r.item.capacity).toBe(50);
    expect(r.item.warehouseCode).toBe('仓库1');   // 继承老值
    expect(r.version).toBe(1);

    // 老表未变
    const raw = await pool.query(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubStorePosition' and key='p1'`, [TENANT]);
    expect(raw.rows[0].doc.positionName).toBe('A1');

    const r2 = await mk(loc)('PUT locations/{}', { 0: 'A1' }, { capacity: 80 }) as { version: number };
    expect(r2.version).toBe(2);

    await expect(mk(loc)('PUT locations/{}', { 0: 'NOPE' }, { name: 'x' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('删除：软删后从列表消失', async () => {
    await seed();
    const d = await mk(loc)('DELETE locations/{}', { 0: 'B1' }) as { deleted: boolean };
    expect(d.deleted).toBe(true);
    const list = await mk(loc)('GET locations', {}, {}, { pageSize: '50' }) as { total: number };
    expect(list.total).toBe(2);
    await expect(mk(loc)('DELETE locations/{}', { 0: 'NOPE' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// ─────────────────────────────────────────────────────────────
describe('PersonnelChangeApi（人事异动）', () => {
  const seed = async () => {
    await legacy('legacy.full.pubygxx', 'e1', { ygdm: '140201003', ygxm: '王小明' });
    await legacy('legacy.full.employeeTrans', 't1', {
      ygdm: '140201003', oldBmdm: '020103', transBmdm: '0199', transDate: '2025-04-18', zdrdm: '210219003', zdrq: '2025-04-18',
    });
  };

  it('注册 2 条路由', () => {
    expect(PERSONNEL_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'GET personnel-changes', 'POST personnel-changes',
    ]);
  });

  it('列表：老异动带姓名、历史状态 approved', async () => {
    await seed();
    const r = await mk(pers)('GET personnel-changes', {}, {}, { page: '1', pageSize: '10' }) as {
      items: Array<{ id: string; employeeId: string; employeeName: string; fromPosition: string; toPosition: string;
        effectiveDate: string; status: string }>;
      total: number;
    };
    expect(r.total).toBe(1);
    const x = r.items[0]!;
    expect(x.employeeId).toBe('140201003');
    expect(x.employeeName).toBe('王小明');
    expect(x.fromPosition).toBe('020103');
    expect(x.toPosition).toBe('0199');
    expect(x.effectiveDate).toBe('2025-04-18');
    expect(x.status).toBe('approved');
  });

  it('新建：员工不存在 404、同岗 400、成功落新实体且列表置顶', async () => {
    await seed();
    await expect(mk(pers)('POST personnel-changes', {}, {
      employeeId: 'NOPE', fromPosition: 'A', toPosition: 'B', effectiveDate: '2026-12-01',
    })).rejects.toMatchObject({ code: 'EMPLOYEE_NOT_FOUND' });

    await expect(mk(pers)('POST personnel-changes', {}, {
      employeeId: '140201003', fromPosition: 'A', toPosition: 'A', effectiveDate: '2026-12-01',
    })).rejects.toMatchObject({ code: 'SAME_POSITION' });

    const r = await mk(pers)('POST personnel-changes', {}, {
      employeeId: '140201003', fromPosition: '0199', toPosition: '0201',
      effectiveDate: '2026-12-01', reason: '组织调整',
    }) as { item: { id: string; status: string; employeeName: string } };
    expect(r.item.status).toBe('draft');
    expect(r.item.employeeName).toBe('王小明');

    const list = await mk(pers)('GET personnel-changes', {}, {}, { pageSize: '10' }) as {
      total: number; items: Array<{ id: string }>;
    };
    expect(list.total).toBe(2);
    expect(list.items[0]!.id).toBe(r.item.id);   // 新单在前
  });
});

// ─────────────────────────────────────────────────────────────
describe('CashHandoffService（资金交接）', () => {
  const seed = async () => {
    await legacy('legacy.full.pubygxx', 'e1', { ygdm: '240424011', ygxm: '李会计' });
    await legacy('legacy.full.hkhl', 'h1', {
      pjid: '10', khdm: 'XD044', je: 30000, initNoCancelAmt: 30000, fsrq: '2025-05-30',
      jsr: '240424011', auditState: '00',
    });
    await legacy('legacy.full.hkhl', 'h2', {
      pjid: '11', khdm: 'XD044', je: 5000, initNoCancelAmt: 5000, fsrq: '2025-05-31',
      jsr: '240424011', auditState: '01',   // 已审核，不应出现在待办
    });
  };

  it('注册 2 条路由', () => {
    expect(CASH_HANDOFF_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'GET cash-handoffs/pending', 'POST cash-handoffs/{}/submit',
    ]);
  });

  it('待交接：只出 auditState<>01 的批次，带经手人姓名', async () => {
    await seed();
    const r = await mk(cash)('GET cash-handoffs/pending') as {
      items: Array<{ batchId: string; cashierId: string; cashierName: string; currency: string;
        expectedAmount: number; countedAmount: number | null; status: string }>;
      total: number;
    };
    expect(r.total).toBe(1);
    const b = r.items[0]!;
    expect(b.batchId).toBe('10');
    expect(b.cashierName).toBe('李会计');
    expect(b.currency).toBe('CNY');
    expect(b.expectedAmount).toBe(30000);
    expect(b.countedAmount).toBeNull();
    expect(b.status).toBe('PENDING');
  });

  it('差额算法与前端 computeDifference 同口径', () => {
    expect(computeDifference(30000, 29950)).toBe(-50);
    expect(computeDifference(30000, 30000)).toBe(0);
    expect(computeDifference(0.1 + 0.2, 0.3)).toBe(0);   // 浮点不要炸
  });

  it('提交：算差额、幂等重放、提交后从待办消失', async () => {
    await seed();
    const r = await mk(cash)('POST cash-handoffs/{}/submit', { 0: '10' }, {
      countedAmount: 29950, requestId: 'req-1', remark: '少 50',
    }) as { status: string; difference: number; idempotentReplay: boolean };
    expect(r.status).toBe('CONFIRMED');
    expect(r.difference).toBe(-50);
    expect(r.idempotentReplay).toBe(false);

    // 同 requestId 重放
    const again = await mk(cash)('POST cash-handoffs/{}/submit', { 0: '10' }, {
      countedAmount: 99999, requestId: 'req-1',
    }) as { difference: number; idempotentReplay: boolean };
    expect(again.idempotentReplay).toBe(true);
    expect(again.difference).toBe(-50);   // 回放的是首次结果，不是 99999

    const list = await mk(cash)('GET cash-handoffs/pending') as { total: number };
    expect(list.total).toBe(0);
  });

  it('批次不存在 404、负数金额 400', async () => {
    await seed();
    await expect(mk(cash)('POST cash-handoffs/{}/submit', { 0: 'NOPE' }, {
      countedAmount: 1, requestId: 'r',
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(mk(cash)('POST cash-handoffs/{}/submit', { 0: '10' }, {
      countedAmount: -1, requestId: 'r2',
    })).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });
  });
});
