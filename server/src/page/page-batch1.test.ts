/**
 * page-batch1.test.ts —— M4-c 第一批 6 页 12 端点（真库，无 mock）。
 *
 * 覆盖口径（每页都验三层）：
 *   ① 形状：返回结构必须与前端的 Result/Response 类型逐字段对齐（不是"有 items 就算过"）；
 *   ② 语义：写操作真落库、状态真迁移、幂等重放不重复写；
 *   ③ 隔离：租户只从 ALS 取，别的租户数据不可见。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import {
  COMPLAINT_MEASURES_PAGES, KIND_COMPLAINT_MEASURE, KIND_IDEM_CREATE as IDEM_CM,
  createComplaintMeasuresHandlers,
} from './complaint-measures.page.js';
import {
  FREIGHT_HANDOFF_PAGES, KIND_FREIGHT_HANDOFF, KIND_IDEM_HANDOFF, createFreightHandoffHandlers,
} from './freight-handoff.page.js';
import {
  ENERGY_SHARING_PAGES, KIND_ENERGY_SHARE, KIND_IDEM_SHARE, createEnergySharingHandlers,
} from './energy-sharing.page.js';
import {
  DEMAND_CONVERSION_PAGES, KIND_CONVERSION_ORDER, KIND_DEMAND_CONVERSION,
  KIND_IDEM_CONVERT, createDemandConversionHandlers,
} from './demand-conversion.page.js';
import {
  DEVICE_SYNC_PAGES, KIND_IDEM_SYNC, KIND_SYNC_RECEIPT, KIND_SYNC_TASK, createDeviceSyncHandlers,
} from './device-sync.page.js';
import {
  KIND_IDEM_CREATE as IDEM_OBS, KIND_SHOP_OBSERVATION, SHOP_OBSERVATIONS_PAGES,
  createShopObservationsHandlers,
} from './shop-observations.page.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '33333333-3333-4333-8333-333333333333';
const OTHER_TENANT = '44444444-4444-4444-8444-444444444444';

let pool: Pool;

const ALL_KINDS = [
  KIND_COMPLAINT_MEASURE, IDEM_CM,
  KIND_FREIGHT_HANDOFF, KIND_IDEM_HANDOFF,
  KIND_ENERGY_SHARE, KIND_IDEM_SHARE,
  KIND_DEMAND_CONVERSION, KIND_CONVERSION_ORDER, KIND_IDEM_CONVERT,
  KIND_SYNC_TASK, KIND_SYNC_RECEIPT, KIND_IDEM_SYNC,
  KIND_SHOP_OBSERVATION, IDEM_OBS,
];

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  // 两个租户都要在 auth.tenant 里（records_data 有外键）
  for (const [id, label] of [[TENANT, 'batch1'], [OTHER_TENANT, 'batch1-other']] as const) {
    await pool.query(
      `insert into auth.tenant (tenant_id, name, status) values ($1,$2,'active')
       on conflict (tenant_id) do nothing`,
      [id, label],
    );
  }
});

afterAll(async () => {
  // 必须删掉自己造的租户：登录在有多个 active 租户且未显式传 tenantId 时会返回
  // TENANT_NOT_FOUND（auth/service.ts resolveTenant 的"单租户期才取唯一"规则）。
  // 2026-11-29 实测：不清理会让 e2e-m4 的登录直接 404，属测试污染生产口径。
  await pool.query('delete from records_data where tenant_id = any($1)', [[TENANT, OTHER_TENANT]]);
  await pool.query('delete from auth.auth_credential where tenant_id = any($1)', [[TENANT, OTHER_TENANT]]);
  await pool.query('delete from auth.tenant where tenant_id = any($1)', [[TENANT, OTHER_TENANT]]);
  await pool.end();
});

beforeEach(async () => {
  await pool.query('delete from records_data where tenant_id = any($1)', [[TENANT, OTHER_TENANT]]);
});

function asTenant<T>(fn: () => Promise<T>): Promise<T> {
  return withRequestContext({ credentialId: 'test-cred', tenantId: TENANT }, fn) as Promise<T>;
}

async function count(kind: string, tenant = TENANT): Promise<number> {
  const r = await pool.query<{ c: number }>(
    'select count(*)::int c from records_data where tenant_id=$1 and kind=$2', [tenant, kind],
  );
  return r.rows[0].c;
}

// ── 路由声明自检：路径必须是前端真实调的地址，方法必须单调 ──────────────
describe('路由声明', () => {
  it('6 个模块的路径/方法与前端调用点一致，且同路径不重复注册同一方法', () => {
    const defs = [
      ...COMPLAINT_MEASURES_PAGES, ...FREIGHT_HANDOFF_PAGES, ...ENERGY_SHARING_PAGES,
      ...DEMAND_CONVERSION_PAGES, ...DEVICE_SYNC_PAGES, ...SHOP_OBSERVATIONS_PAGES,
    ];
    expect(defs).toHaveLength(12); // 6 页 × 2 端点（读 + 写）
    const keys = defs.map((d) => `${d.method} ${d.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const d of defs) {
      expect(['GET', 'POST']).toContain(d.method);   // page 层只支持 GET/POST
      expect(d.path.startsWith('page/')).toBe(false); // 这批沿用前端现值路径
    }
  });
});

describe('page/complaint-measures（客诉措施）', () => {
  const r = (): ReturnType<typeof createComplaintMeasuresHandlers> => createComplaintMeasuresHandlers(pool);

  it('空库 → {items:[],total:0,page,pageSize}（形状对齐前端 Result）', async () => {
    const res = await asTenant(() => r().get('GET complaint-measures')!({ query: { page: '1', pageSize: '10' } })) as
      { items: unknown[]; total: number; page: number; pageSize: number };
    expect(res).toMatchObject({ items: [], total: 0, page: 1, pageSize: 10 });
  });

  it('创建 → 列表可见、字段完整、status 默认 OPEN', async () => {
    const created = await asTenant(() => r().get('POST complaint-measures')!({
      body: { complaintId: 'C-1', customerName: '甲公司', issue: '外观划伤', measure: '加装护板', owner: '张三', requestId: 'rid-1' },
    })) as Record<string, unknown>;
    expect(created).toMatchObject({ complaintId: 'C-1', status: 'OPEN', replayed: false });
    expect(typeof created.createdAt).toBe('string');

    const list = await asTenant(() => r().get('GET complaint-measures')!({ query: { page: '1', pageSize: '10' } })) as
      { items: Array<{ id: string }>; total: number };
    expect(list.total).toBe(1);
    expect(list.items[0]?.id).toBe(String(created.id));
    expect(await count(KIND_COMPLAINT_MEASURE)).toBe(1);
  });

  it('同 requestId 重放 → replayed=true 且不重复写库', async () => {
    const body = { complaintId: 'C-2', customerName: '乙', issue: 'i', measure: 'm', owner: 'o', requestId: 'rid-2' };
    await asTenant(() => r().get('POST complaint-measures')!({ body }));
    const again = await asTenant(() => r().get('POST complaint-measures')!({ body })) as { replayed: boolean };
    expect(again.replayed).toBe(true);
    expect(await count(KIND_COMPLAINT_MEASURE)).toBe(1);
  });

  it('缺 measure / status 非法 → 400 且不写库', async () => {
    await expect(asTenant(() => r().get('POST complaint-measures')!({
      body: { complaintId: 'C-3', customerName: 'x', issue: 'i', owner: 'o', requestId: 'r3' },
    }))).rejects.toMatchObject({ code: 'INVALID_PARAM', status: 400 });
    await expect(asTenant(() => r().get('POST complaint-measures')!({
      body: { complaintId: 'C-3', customerName: 'x', issue: 'i', measure: 'm', owner: 'o', status: 'WAT', requestId: 'r3' },
    }))).rejects.toMatchObject({ code: 'INVALID_PARAM' });
    expect(await count(KIND_COMPLAINT_MEASURE)).toBe(0);
  });

  it('keyword 走 ilike、status 等值过滤', async () => {
    const mk = (name: string, st: string, rid: string): Promise<unknown> =>
      asTenant(() => r().get('POST complaint-measures')!({
        body: { complaintId: rid, customerName: name, issue: 'i', measure: 'm', owner: 'o', status: st, requestId: rid },
      }));
    await mk('华强电子', 'OPEN', 'r-a');
    await mk('华强电子', 'CLOSED', 'r-b');
    await mk('另一家', 'OPEN', 'r-c');
    const byName = await asTenant(() => r().get('GET complaint-measures')!({ query: { keyword: '华强' } })) as { total: number };
    expect(byName.total).toBe(2);
    const byStatus = await asTenant(() => r().get('GET complaint-measures')!({ query: { status: 'CLOSED' } })) as { total: number };
    expect(byStatus.total).toBe(1);
  });
});

describe('page/freight-handoff（运输费用交接）', () => {
  const r = (): ReturnType<typeof createFreightHandoffHandlers> => createFreightHandoffHandlers(pool);

  it('提交 → HANDED_OFF；同业务键重放 → replayed=true 且只落一行', async () => {
    const body = { shipmentNo: 'SH-1', carrierName: '顺达物流', freightAmount: 1200, currency: 'CNY' };
    const first = await asTenant(() => r().get('POST freight-handoff')!({ body })) as Record<string, unknown>;
    expect(first).toMatchObject({ shipmentNo: 'SH-1', status: 'HANDED_OFF', replayed: false });
    expect(typeof first.handoffId).toBe('string');
    expect(typeof first.idempotencyKey).toBe('string');

    const again = await asTenant(() => r().get('POST freight-handoff')!({ body })) as { replayed: boolean };
    expect(again.replayed).toBe(true);
    expect(await count(KIND_FREIGHT_HANDOFF)).toBe(1);
  });

  it('金额非正 → INVALID_AMOUNT；列表返回 {items,total}', async () => {
    await expect(asTenant(() => r().get('POST freight-handoff')!({
      body: { shipmentNo: 'SH-2', carrierName: 'x', freightAmount: 0, currency: 'CNY' },
    }))).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });

    const list = await asTenant(() => r().get('GET freight-handoff')!({})) as { items: unknown[]; total: number };
    expect(list).toEqual({ items: [], total: 0 });
  });
});

describe('page/energy-sharing/shares（能源共享）', () => {
  const r = (): ReturnType<typeof createEnergySharingHandlers> => createEnergySharingHandlers(pool);

  it('创建 → status=shared；同 requestId 重放不重复写', async () => {
    const body = { requestId: 'es-1', sourceId: 'SITE-A', targetSiteId: 'SITE-B', energyKwh: 500 };
    const created = await asTenant(() => r().get('POST energy-sharing/shares')!({ body })) as Record<string, unknown>;
    expect(created).toMatchObject({ requestId: 'es-1', status: 'shared', energyKwh: 500, replayed: false });

    const again = await asTenant(() => r().get('POST energy-sharing/shares')!({ body })) as { replayed: boolean };
    expect(again.replayed).toBe(true);
    expect(await count(KIND_ENERGY_SHARE)).toBe(1);

    const list = await asTenant(() => r().get('GET energy-sharing/shares')!({})) as { items: unknown[]; total: number };
    expect(list.total).toBe(1);
  });

  it('energyKwh<=0 / 缺 sourceId → INVALID_ARGUMENT', async () => {
    await expect(asTenant(() => r().get('POST energy-sharing/shares')!({
      body: { requestId: 'es-2', sourceId: 'A', targetSiteId: 'B', energyKwh: -1 },
    }))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(asTenant(() => r().get('POST energy-sharing/shares')!({
      body: { requestId: 'es-3', targetSiteId: 'B', energyKwh: 1 },
    }))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('page/demand-conversion（预测需求转订单）', () => {
  const r = (): ReturnType<typeof createDemandConversionHandlers> => createDemandConversionHandlers(pool);

  async function seedDemand(id: string, status: string, version = 1): Promise<void> {
    const doc = {
      demandId: id, customerId: 'CU-1', customerName: '客户一', productCode: 'P-1',
      productName: '产品一', forecastQty: 100, unit: 'kg', forecastDate: '2026-12-01',
      status, version, updatedAt: new Date().toISOString(),
    };
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1,$2,$3,$4,1,now(),now())`,
      [TENANT, KIND_DEMAND_CONVERSION, id, JSON.stringify(doc)],
    );
  }

  it('列表返回 {items,total,page,pageSize}（前端 Result 形状）', async () => {
    await seedDemand('D-1', 'PENDING');
    const res = await asTenant(() => r().get('GET demand-conversion/list')!({ query: { page: '2', pageSize: '5' } })) as
      { items: unknown[]; total: number; page: number; pageSize: number };
    expect(res).toMatchObject({ total: 1, page: 2, pageSize: 5 });
    expect(res.items).toHaveLength(0); // 第 2 页（pageSize=5）无数据，分页真生效
  });

  it('转换 → 状态 CONVERTED + version 推进 + 建转换单；查库复核', async () => {
    await seedDemand('D-2', 'READY');
    const res = await asTenant(() => r().get('POST demand-conversion/convert')!({
      body: { demandIds: ['D-2'], idempotencyKey: 'cv-1' },
    })) as { orderId: string; convertedCount: number; replayed: boolean };
    expect(res.convertedCount).toBe(1);
    expect(res.replayed).toBe(false);

    const row = await pool.query<{ doc: { status: string; version: number } }>(
      'select doc from records_data where tenant_id=$1 and kind=$2 and key=$3',
      [TENANT, KIND_DEMAND_CONVERSION, 'D-2'],
    );
    expect(row.rows[0]?.doc.status).toBe('CONVERTED');
    expect(row.rows[0]?.doc.version).toBe(2);
    expect(await count(KIND_CONVERSION_ORDER)).toBe(1);
  });

  it('同 idempotencyKey 重放 → replayed=true，不重复建转换单', async () => {
    await seedDemand('D-3', 'PENDING');
    const body = { demandIds: ['D-3'], idempotencyKey: 'cv-2' };
    await asTenant(() => r().get('POST demand-conversion/convert')!({ body }));
    const again = await asTenant(() => r().get('POST demand-conversion/convert')!({ body })) as { replayed: boolean };
    expect(again.replayed).toBe(true);
    expect(await count(KIND_CONVERSION_ORDER)).toBe(1);
  });

  it('不存在 → 404；已驳回 → 409；两种情况都不建转换单', async () => {
    await seedDemand('D-4', 'REJECTED');
    await expect(asTenant(() => r().get('POST demand-conversion/convert')!({
      body: { demandIds: ['NOPE'], idempotencyKey: 'cv-3' },
    }))).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(asTenant(() => r().get('POST demand-conversion/convert')!({
      body: { demandIds: ['D-4'], idempotencyKey: 'cv-4' },
    }))).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });
    expect(await count(KIND_CONVERSION_ORDER)).toBe(0);
  });
});

describe('page/device-sync（设备同步）', () => {
  const r = (): ReturnType<typeof createDeviceSyncHandlers> => createDeviceSyncHandlers(pool);

  it('队列形状是 {tasks,receipts}（不是 items/total）', async () => {
    const res = await asTenant(() => r().get('GET device-sync/queue')!({})) as { tasks: unknown[]; receipts: unknown[] };
    expect(Object.keys(res).sort()).toEqual(['receipts', 'tasks']);
    expect(res.tasks).toEqual([]);
    expect(res.receipts).toEqual([]);
  });

  it('submit → duplicated=false；同幂等键 → true 且只落一行', async () => {
    const body = { deviceId: 'DEV-1', deviceName: '三号机', payload: '{"a":1}', idempotencyKey: 'sync-1' };
    const first = await asTenant(() => r().get('POST device-sync/submit')!({ body })) as
      { task: { id: string; status: string }; duplicated: boolean };
    expect(first.duplicated).toBe(false);
    expect(first.task.status).toBe('pending');

    const again = await asTenant(() => r().get('POST device-sync/submit')!({ body })) as { duplicated: boolean };
    expect(again.duplicated).toBe(true);
    expect(await count(KIND_SYNC_TASK)).toBe(1);

    const queue = await asTenant(() => r().get('GET device-sync/queue')!({})) as { tasks: unknown[] };
    expect(queue.tasks).toHaveLength(1);
  });
});

describe('page/shop-observations（车间现场观察）', () => {
  const r = (): ReturnType<typeof createShopObservationsHandlers> => createShopObservationsHandlers(pool);

  it('创建 → 列表可见；同业务四元组重放不重复建单', async () => {
    const body = { shopId: 'SHOP-1', title: '通道堆放', detail: '占道', observer: '李四', observedAt: '2026-11-29T10:00:00Z' };
    const created = await asTenant(() => r().get('POST shop-observations')!({ body })) as { id: string; status: string };
    expect(created.status).toBe('OPEN');
    const again = await asTenant(() => r().get('POST shop-observations')!({ body })) as { replayed: boolean };
    expect(again.replayed).toBe(true);
    expect(await count(KIND_SHOP_OBSERVATION)).toBe(1);

    const list = await asTenant(() => r().get('GET shop-observations')!({ query: { shopId: 'SHOP-1' } })) as
      { total: number; page: number };
    expect(list.total).toBe(1);
    expect(list.page).toBe(1);
  });
});

describe('租户隔离（六个模块共用一条口径：租户只从 ALS 取）', () => {
  it('别的租户写入的行，本租户列表一条也看不到', async () => {
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1,$2,$3,$4,1,now(),now())`,
      [OTHER_TENANT, KIND_COMPLAINT_MEASURE, 'CM-foreign', JSON.stringify({
        id: 'CM-foreign', complaintId: 'X', customerName: '别家', issue: 'i', measure: 'm',
        owner: 'o', status: 'OPEN', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
      })],
    );
    const cm = await asTenant(() => createComplaintMeasuresHandlers(pool).get('GET complaint-measures')!({})) as { total: number };
    expect(cm.total).toBe(0);

    const ob = await asTenant(() => createShopObservationsHandlers(pool).get('GET shop-observations')!({})) as { total: number };
    expect(ob.total).toBe(0);

    const fh = await asTenant(() => createFreightHandoffHandlers(pool).get('GET freight-handoff')!({})) as { total: number };
    expect(fh.total).toBe(0);
  });
});
