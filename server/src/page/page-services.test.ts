/**
 * page-services.test.ts —— 第 5 步：前端已声明接口的真实现（真库 + 夹具）
 *
 * 这四个模块的共同要求：**返回结构必须与前端 interface 逐字一致**，
 * 否则前端注入后仍然跑不起来（"接口有了但字段名不对"= 假完成）。
 * 所以这里逐字段断言结构。
 *
 * 夹具用测试租户自建 legacy.* 数据，不依赖生产导入的那 139 万行。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { SHIPPING_NOTICE_PAGES, createShippingNoticeHandlers } from './shipping-notice.page.js';
import { ACCOUNT_PAGES, ACCOUNT_ROLES, PERMISSION_KEYS, createAccountHandlers, inferRole } from './account.page.js';
import { PROCUREMENT_RFQ_PAGES, createProcurementRfqHandlers } from './procurement-rfq.page.js';
import { DRAWING_SPEC_PAGES, createDrawingSpecHandlers, extractSpecParams } from './drawing-spec.page.js';

const DB = process.env.MES_TEST_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7';

let pool: Pool;
type H = Map<string, (input: unknown) => Promise<unknown>>;
let ship: H; let acc: H; let proc: H; let draw: H;

const mk = (h: H) => (key: string, params: Record<string, string> = {}, body: unknown = {}, query: Record<string, string> = {}) =>
  withRequestContext({ tenantId: TENANT, credentialId: 'svc-test' }, () => h.get(key)!({ query, body, params }));

/** 落一条 legacy 记录（模拟老库快照） */
const legacy = async (kind: string, key: string, doc: Record<string, unknown>) => {
  await pool.query(
    `insert into records_data (tenant_id,kind,key,doc,version,created_at,updated_at)
     values ($1,$2,$3,$4,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
     on conflict (tenant_id,kind,key) do update set doc=$4`,
    [TENANT, kind, key, doc]);
};

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 6 });
  await pool.query(`insert into auth.tenant (tenant_id,name,status) values ($1,'svc-test','active') on conflict do nothing`, [TENANT]);
  ship = createShippingNoticeHandlers(pool) as unknown as H;
  acc = createAccountHandlers(pool) as unknown as H;
  proc = createProcurementRfqHandlers(pool) as unknown as H;
  draw = createDrawingSpecHandlers(pool) as unknown as H;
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
describe('ShippingApi（发货通知）', () => {
  const seed = async () => {
    await legacy('legacy.full.fhdml', 'm1', { fhdh: 'FH-1', fhrq: '2026-11-01', khdm: 'C1', bmdm: '007' });
    await legacy('legacy.full.fhdnr', 'm1#1', { fhdh: 'FH-1', cx: 1, wldm: 'W-1', pmno: 'P-1', fhsl: 100, sjfhsl: 80, hssl: 200, sjfhhssl: 160, ddbh: 'SO-1', fhdzt: 1 });
    await legacy('legacy.full.fhdnr', 'm1#2', { fhdh: 'FH-1', cx: 2, wldm: 'W-2', fhsl: 50, sjfhsl: 0 });
    await legacy('legacy.full.pubkhxx', 'k1', { khdm: 'C1', khjc: '皇田' });
    await legacy('legacy.full.pubclxx', 'c1', { cldm: 'W-1', clmc: '纸箱' });
  };

  it('注册 3 条路由', () => {
    expect(SHIPPING_NOTICE_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'GET shipping/notices',
      'GET shipping/notices/{}',
      'POST shipping/notices/{}/confirm',
    ]);
  });

  it('列表结构逐字匹配 ShipmentNotice（noticeNo/orderNo/customerName/status/lines）', async () => {
    await seed();
    const r = await mk(ship)('GET shipping/notices') as {
      items: Array<{ id: string; noticeNo: string; orderNo: string; customerName: string; status: string; createdAt: string;
        lines: Array<{ sku: string; name: string; plannedQty: number; shippedQty: number }> }>;
      total: number;
    };
    expect(r.total).toBe(1);
    const n = r.items[0]!;
    expect(n.id).toBe('FH-1');
    expect(n.noticeNo).toBe('FH-1');
    expect(n.orderNo).toBe('SO-1');           // 单头无订单号，取明细第一行
    expect(n.customerName).toBe('皇田');       // khdm → pubkhxx.khjc
    expect(n.status).toBe('SHIPPED');          // 有实发量（sjfhsl>0）
    expect(n.createdAt).toBe('2026-11-01');
    expect(n.lines).toHaveLength(2);
    // fhdnr 天然有通知量 fhsl 与实发量 sjfhsl，正好对应前端的 planned/shipped
    expect(n.lines[0]).toEqual({ sku: 'W-1', name: '纸箱', plannedQty: 100, shippedQty: 80, uomQty: 160 });
    expect(n.lines[1]).toEqual({ sku: 'W-2', name: 'W-2', plannedQty: 50, shippedQty: 0, uomQty: 0 });
  });

  it('单张 + 不存在 404', async () => {
    await seed();
    const r = await mk(ship)('GET shipping/notices/{}', { 0: 'FH-1' }) as { item: { noticeNo: string } };
    expect(r.item.noticeNo).toBe('FH-1');
    await expect(mk(ship)('GET shipping/notices/{}', { 0: 'NOPE' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('确认发货：超发 409、不在通知里的 SKU 409、正常通过返回 SHIPPED', async () => {
    await seed();
    await expect(mk(ship)('POST shipping/notices/{}/confirm', { 0: 'FH-1' }, {
      lines: [{ sku: 'W-1', shippedQty: 150 }],
    })).rejects.toMatchObject({ code: 'OVER_SHIPMENT' });

    await expect(mk(ship)('POST shipping/notices/{}/confirm', { 0: 'FH-1' }, {
      lines: [{ sku: 'W-9', shippedQty: 1 }],
    })).rejects.toMatchObject({ code: 'SKU_NOT_IN_NOTICE' });

    const ok = await mk(ship)('POST shipping/notices/{}/confirm', { 0: 'FH-1' }, {
      lines: [{ sku: 'W-1', shippedQty: 100 }],
    }) as { status: string; accepted: unknown[] };
    expect(ok.status).toBe('SHIPPED');
    expect(ok.accepted).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────
describe('AccountAccessApi（账号权限）', () => {
  const seed = async () => {
    await legacy('legacy.full.sys_czy', 'u1', { userid: '140101001', usename: '刘海峰', useqx: '1,2,3', stopFlag: '0' });
    await legacy('legacy.full.sys_czy', 'u2', { userid: '140101002', usename: '张三', useqx: '', stopFlag: '1' });
  };

  it('注册 4 条路由', () => {
    expect(ACCOUNT_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'GET accounts',
      'GET accounts/{}',
      'POST accounts/{}/role',
      'POST accounts/{}/permissions',
    ]);
  });

  it('角色枚举与前端一致（admin/operator/viewer）；权限键 6 个', () => {
    expect(ACCOUNT_ROLES).toEqual(['admin', 'operator', 'viewer']);
    expect(PERMISSION_KEYS).toHaveLength(6);
  });

  it('老权限串无法映射角色时兜底 operator；停用 → viewer + inactive', async () => {
    // useqx 实测是 168 位 0/1 掩码：位数决定角色
    expect(inferRole('0'.repeat(168), false)).toBe('viewer');
    expect(inferRole('1'.repeat(10) + '0'.repeat(158), false)).toBe('operator');
    expect(inferRole('1'.repeat(130) + '0'.repeat(38), false)).toBe('admin');
    expect(inferRole('1'.repeat(168), true)).toBe('viewer');
    await seed();
    const r = await mk(acc)('GET accounts') as {
      items: Array<{ id: string; username: string; displayName: string; role: string; permissions: string[]; active: boolean }>;
    };
    expect(r.items).toHaveLength(2);
    // id 是行 key（实测 sys_czy.userid 只有 11 个唯一值，435 行会塌）；username 才是 userid
    const u1 = r.items.find((x) => x.id === 'u1')!;
    expect(u1.username).toBe('140101001');
    expect(u1.displayName).toBe('刘海峰');
    expect(u1.role).toBe('operator');
    expect(u1.active).toBe(true);
    const u2 = r.items.find((x) => x.id === 'u2')!;
    expect(u2.active).toBe(false);
    expect(u2.role).toBe('viewer');
  });

  it('改角色写 override，不动老表；非法角色 400', async () => {
    await seed();
    const r = await mk(acc)('POST accounts/{}/role', { 0: 'u1' }, { role: 'admin' }) as {
      item: { role: string };
    };
    expect(r.item.role).toBe('admin');
    // 老表未被修改
    const raw = await pool.query(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.sys_czy' and key='u1'`, [TENANT]);
    expect(raw.rows[0].doc.useqx).toBe('1,2,3');
    // 再读仍返回 admin（以 override 为准）
    const again = await mk(acc)('GET accounts/{}', { 0: 'u1' }) as { item: { role: string } };
    expect(again.item.role).toBe('admin');

    await expect(mk(acc)('POST accounts/{}/role', { 0: 'u1' }, { role: 'superuser' }))
      .rejects.toMatchObject({ code: 'INVALID_ROLE' });
  });

  it('改权限：非法键 400、去重、空数组合法', async () => {
    await seed();
    const r = await mk(acc)('POST accounts/{}/permissions', { 0: 'u1' }, {
      permissions: ['account.read', 'account.write', 'account.read'],
    }) as { item: { permissions: string[] } };
    expect(r.item.permissions).toEqual(['account.read', 'account.write']);

    await expect(mk(acc)('POST accounts/{}/permissions', { 0: 'u1' }, {
      permissions: ['account.delete'],
    })).rejects.toMatchObject({ code: 'INVALID_PERMISSION' });

    const empty = await mk(acc)('POST accounts/{}/permissions', { 0: 'u1' }, { permissions: [] }) as {
      item: { permissions: string[] };
    };
    expect(empty.item.permissions).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────
describe('ProcurementApi（采购需求与报价）', () => {
  const seed = async () => {
    await legacy('legacy.full.materialNeedCata', 'n1', { sqdh: 'SQ-1', sqrq: '2026-11-01', sqbm: '020101' });
    await legacy('legacy.full.materialNeedDetails', 'n1#1', {
      sqdh: 'SQ-1', cx: 1, cldm: 'C-1', needQuantity: 100, auditQuantity: 100, needReason: '日常消耗', iState: '05',
    });
    await legacy('legacy.full.materialNeedDetails', 'n1#2', {
      sqdh: 'SQ-1', cx: 2, cldm: 'C-2', needQuantity: 50, auditQuantity: 50, iState: '05',
    });
    await legacy('legacy.full.sailprice', 'q1', {
      bjdh: 'BJ-1', cx: 1, wldm: 'C-1', khdm: 'SUP-1', materialPrice: 10, pressFee: 5, bjsj: '2026-10-01',
    });
  };

  it('注册 4 条路由', () => {
    expect(PROCUREMENT_RFQ_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'GET procurement/requirements',
      'GET procurement/requirements/{}',
      'GET procurement/requirements/{}/quotations',
      'POST procurement/quotations/{}/adopt',
    ]);
  });

  it('需求列表：数量和状态按明细批复推断', async () => {
    await seed();
    const r = await mk(proc)('GET procurement/requirements') as {
      items: Array<{ id: string; title: string; quantity: number; unit: string; status: string; createdAt: string }>;
      total: number;
    };
    expect(r.total).toBe(1);
    const q = r.items[0]!;
    expect(q.id).toBe('SQ-1');
    expect(q.quantity).toBe(150);
    expect(q.unit).toBe('PCS');
    expect(q.status).toBe('quoted');   // 全部行有批复
    expect(q.createdAt).toBe('2026-11-01');
  });

  it('报价按物料代码桥接；采纳后写 adoption 且状态变 adopted', async () => {
    await seed();
    const qs = await mk(proc)('GET procurement/requirements/{}/quotations', { 0: 'SQ-1' }) as {
      items: Array<{ id: string; requirementId: string; supplierName: string; unitPrice: number; currency: string; adopted: boolean }>;
    };
    expect(qs.items).toHaveLength(1);
    expect(qs.items[0]!.id).toBe('BJ-1#1');
    expect(qs.items[0]!.unitPrice).toBe(15);   // materialPrice 10 + pressFee 5
    expect(qs.items[0]!.currency).toBe('CNY');
    expect(qs.items[0]!.adopted).toBe(false);

    const ad = await mk(proc)('POST procurement/quotations/{}/adopt', { 0: 'BJ-1#1' }) as {
      item: { adopted: boolean }; adoptedFor: string;
    };
    expect(ad.item.adopted).toBe(true);
    expect(ad.adoptedFor).toBe('SQ-1');

    const again = await mk(proc)('GET procurement/requirements') as { items: Array<{ status: string }> };
    expect(again.items[0]!.status).toBe('adopted');
  });

  it('需求详情含明细行；报价不存在 404', async () => {
    await seed();
    const d = await mk(proc)('GET procurement/requirements/{}', { 0: 'SQ-1' }) as {
      item: { lines: Array<{ lineNo: number; itemCode: string; qty: number; approvedQty: number | null }> };
    };
    expect(d.item.lines).toHaveLength(2);
    expect(d.item.lines[0]).toMatchObject({ lineNo: 1, itemCode: 'C-1', qty: 100, approvedQty: 100 });
    await expect(mk(proc)('POST procurement/quotations/{}/adopt', { 0: 'NOPE#1' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// ─────────────────────────────────────────────────────────────
describe('DrawingSpecApi（图纸规格）', () => {
  const seed = async () => {
    await legacy('legacy.full.wlmz', 'w1', {
      wlxh: 'XD-01-0001', wlmc: '边框', productWeight: 0.324, fixLength: 1140, fixLengthError: 0.2,
      mz: 60, iColor: '白', hjzt: '风冷', ageing: 'T6', endupdate: '2026-06-01',
    });
    await legacy('legacy.full.wlmz', 'w2', { wlxh: 'XD-01-0002', wlmc: '立柱', fixLength: 900 });
    await legacy('legacy.full.wlPmNo', 'p1', { wlxh: 'XD-01-0001', pmNO: 'PM-A', khcpbm: 'CUS-1', ydyq: 'HW≥13°' });
  };

  it('注册 2 条路由', () => {
    expect(DRAWING_SPEC_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'GET drawing-specs',
      'GET drawing-specs/{}',
    ]);
  });

  it('specParams 只放有值的列（不塞空字符串凑数）', () => {
    const p = extractSpecParams({ wlxh: 'X', productWeight: 0.324, fixLength: 1140, mz: 0, iColor: '白' }, null);
    expect(p.pieceMassKg).toBe(0.324);
    expect(p.lengthMm).toBe(1140);
    expect(p.colorCode).toBe('白');
    expect(p.coatingUm).toBeUndefined();  // mz=0 不放入
    expect(Object.keys(p).every((k) => p[k] !== '')).toBe(true);
  });

  it('列表：分页 + 关键字 + revision 来自 wlPmNo', async () => {
    await seed();
    const r = await mk(draw)('GET drawing-specs', {}, {}, { page: '1', pageSize: '10' }) as {
      items: Array<{ id: string; drawingNo: string; name: string; revision: string; specParams: Record<string, unknown> }>;
      total: number; page: number; pageSize: number;
    };
    expect(r.total).toBe(2);
    expect(r.page).toBe(1);
    const d1 = r.items.find((x) => x.id === 'XD-01-0001')!;
    expect(d1.name).toBe('边框');
    expect(d1.revision).toBe('PM-A');
    expect(d1.specParams.pieceMassKg).toBe(0.324);
    expect(d1.specParams.aging).toBe('T6');
    const d2 = r.items.find((x) => x.id === 'XD-01-0002')!;
    expect(d2.revision).toBe('A');   // 无 wlPmNo → 默认 A

    const kw = await mk(draw)('GET drawing-specs', {}, {}, { keyword: '立柱' }) as { total: number };
    expect(kw.total).toBe(1);
  });

  it('单条带原始行；不存在 404', async () => {
    await seed();
    const r = await mk(draw)('GET drawing-specs/{}', { 0: 'XD-01-0001' }) as {
      item: { revision: string; specParams: Record<string, unknown> }; raw: { wlmz: unknown; wlPmNo: unknown };
    };
    expect(r.item.revision).toBe('PM-A');
    expect(r.item.specParams.hardnessRequirement).toBe('HW≥13°');
    expect(r.raw.wlPmNo).toBeTruthy();
    await expect(mk(draw)('GET drawing-specs/{}', { 0: 'NOPE' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
