/**
 * shipment.page.test.ts —— 发货确认（真库）
 *
 * 验四件老系统容易错、新系统必须对的事：
 *   ① 累计是**增量**语义（老 sjfhsl = isnull(x,0)+新值），取消必须做减法回退
 *   ② 退货是**符号翻转**（@thbs='1' 减），不是另开负数单
 *   ③ 余量校验：超发必须 409（老系统靠过程里 if 判断，没有约束兜底）
 *   ④ 默认**不扣库存**（老系统 gydm='009' 是死代码）；显式 deductStock 才扣
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import { SHIPMENT_PAGES, KIND_SHIPMENT, createShipmentHandlers } from './shipment.page.js';
import { KIND_ORDER } from './legacy-write.page.js';
import { KIND_BALANCE, KIND_MOVEMENT } from './inventory.page.js';

const DB = process.env.MES_TEST_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '99999999-9999-4999-8999-99999999b002'; // 2026-12-14：独立租户，避免与其他测试文件共享 tenant 并行时互相清库

let pool: Pool;
let handlers: Map<string, (input: unknown) => Promise<unknown>>;
type Call = (key: string, params?: Record<string, string>, query?: Record<string, string>, body?: unknown) => Promise<unknown>;
const call: Call = (key, params, query, body) =>
  withRequestContext({ tenantId: TENANT, credentialId: 'ship-test' }, () =>
    handlers.get(key)!({ query: query ?? {}, body: body ?? {}, params: params ?? {} }));

/** 直接落一张已审批订单，避免依赖写通道 */
async function seedOrder(orderNo = 'SO-S-1', status: 'approved' | 'draft' = 'approved') {
  const store = createJsonStore({ db: pool, tenantId: TENANT, now: () => new Date() });
  await store.put(KIND_ORDER, orderNo, {
    orderNo, customerCode: 'C1', orderedOn: '2026-12-01',
    lines: [
      { lineNo: 1, itemCode: 'XD-01-0001', qty: 100, uom: 'PCS', unitPrice: 10, priceType: 1, shippedQty: 0, returnedQty: 0 },
      { lineNo: 2, itemCode: 'XD-01-0002', qty: 50, uom: 'PCS', unitPrice: 20, priceType: 1, shippedQty: 0, returnedQty: 0 },
    ],
    status, version: '1', totalQty: 150, totalAmount: 2000,
  });
}
const orderOf = async (orderNo: string) =>
  (await createJsonStore({ db: pool, tenantId: TENANT, now: () => new Date() }).get<{ lines: Array<{ lineNo: number; shippedQty?: number; returnedQty?: number }>; version: string }>(KIND_ORDER, orderNo))!.doc;

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 6 });
  await pool.query(`insert into auth.tenant (tenant_id,name,status) values ($1,'ship-test','active') on conflict do nothing`, [TENANT]);
  handlers = createShipmentHandlers(pool) as unknown as Map<string, (i: unknown) => Promise<unknown>>;
});
beforeEach(async () => {
  await pool.query('delete from records_data where tenant_id=$1 and kind = any($2)',
    [TENANT, [KIND_ORDER, KIND_SHIPMENT, KIND_BALANCE, KIND_MOVEMENT]]);
});
afterAll(async () => {
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
  await pool.query('delete from auth.tenant where tenant_id=$1', [TENANT]);
  await pool.end();
});

describe('发货单', () => {
  it('注册 4 条路由', () => {
    expect(SHIPMENT_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'POST shipments/draft',
      'POST shipments/{}/confirm',
      'POST shipments/{}/cancel',
      'GET shipments/{}',
    ]);
  });

  it('订单未审批 → 不能建发货草稿', async () => {
    await seedOrder('SO-S-DRAFT', 'draft');
    await expect(call('POST shipments/draft', {}, {}, {
      shipmentNo: 'SH-1', orderNo: 'SO-S-DRAFT', shippedOn: '2026-12-02',
      lines: [{ orderLineNo: 1, qty: 10 }],
    })).rejects.toMatchObject({ code: 'ORDER_NOT_APPROVED', status: 409 });
  });

  it('超发 → 409（余量校验）', async () => {
    await seedOrder('SO-S-OVER');
    await expect(call('POST shipments/draft', {}, {}, {
      shipmentNo: 'SH-2', orderNo: 'SO-S-OVER', shippedOn: '2026-12-02',
      lines: [{ orderLineNo: 1, qty: 120 }],
    })).rejects.toMatchObject({ code: 'OVER_SHIPMENT', status: 409 });
  });

  it('确认后订单行 shippedQty 增量累加（老 sjfhsl 语义）', async () => {
    await seedOrder('SO-S-OK');
    await call('POST shipments/draft', {}, {}, {
      shipmentNo: 'SH-3', orderNo: 'SO-S-OK', shippedOn: '2026-12-02',
      lines: [{ orderLineNo: 1, qty: 30 }, { orderLineNo: 2, qty: 20 }],
    });
    const r = (await call('POST shipments/{}/confirm', { '0': 'SH-3' }, {}, {})) as {
      status: string; orderBumps: Array<{ line: number; shippedQty: number }>;
    };
    expect(r.status).toBe('confirmed');
    expect(r.orderBumps.find((x) => x.line === 1)!.shippedQty).toBe(30);
    const o = await orderOf('SO-S-OK');
    expect(o.lines[0].shippedQty).toBe(30);
    expect(o.lines[1].shippedQty).toBe(20);

    // 第二次发货继续累加
    await call('POST shipments/draft', {}, {}, {
      shipmentNo: 'SH-3b', orderNo: 'SO-S-OK', shippedOn: '2026-12-03',
      lines: [{ orderLineNo: 1, qty: 40 }],
    });
    await call('POST shipments/{}/confirm', { '0': 'SH-3b' }, {}, {});
    expect((await orderOf('SO-S-OK')).lines[0].shippedQty).toBe(70);
  });

  it('退货行 → 记 returnedQty（符号翻转，不占余量）', async () => {
    await seedOrder('SO-S-RET');
    await call('POST shipments/draft', {}, {}, {
      shipmentNo: 'SH-4', orderNo: 'SO-S-RET', shippedOn: '2026-12-02',
      lines: [{ orderLineNo: 1, qty: 100 }],
    });
    await call('POST shipments/{}/confirm', { '0': 'SH-4' }, {}, {});
    // 全量退货（余量已用满，退货本身不应被余量拦住）
    await call('POST shipments/draft', {}, {}, {
      shipmentNo: 'SH-4r', orderNo: 'SO-S-RET', shippedOn: '2026-12-05',
      lines: [{ orderLineNo: 1, qty: 20, returned: true }],
    });
    await call('POST shipments/{}/confirm', { '0': 'SH-4r' }, {}, {});
    const o = await orderOf('SO-S-RET');
    expect(o.lines[0].shippedQty).toBe(100);
    expect(o.lines[0].returnedQty).toBe(20);
  });

  it('取消 → 累计回退（减法），状态 cancelled', async () => {
    await seedOrder('SO-S-CXL');
    await call('POST shipments/draft', {}, {}, {
      shipmentNo: 'SH-5', orderNo: 'SO-S-CXL', shippedOn: '2026-12-02',
      lines: [{ orderLineNo: 1, qty: 25 }],
    });
    await call('POST shipments/{}/confirm', { '0': 'SH-5' }, {}, {});
    expect((await orderOf('SO-S-CXL')).lines[0].shippedQty).toBe(25);

    const r = (await call('POST shipments/{}/cancel', { '0': 'SH-5' }, {}, {})) as { status: string };
    expect(r.status).toBe('cancelled');
    expect((await orderOf('SO-S-CXL')).lines[0].shippedQty).toBe(0);
  });

  it('重复确认 → 409', async () => {
    await seedOrder('SO-S-DUP');
    await call('POST shipments/draft', {}, {}, {
      shipmentNo: 'SH-6', orderNo: 'SO-S-DUP', shippedOn: '2026-12-02',
      lines: [{ orderLineNo: 1, qty: 10 }],
    });
    await call('POST shipments/{}/confirm', { '0': 'SH-6' }, {}, {});
    await expect(call('POST shipments/{}/confirm', { '0': 'SH-6' }, {}, {}))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION', status: 409 });
  });

  it('默认不扣库存（老系统行为）', async () => {
    await seedOrder('SO-S-NOSTOCK');
    await call('POST shipments/draft', {}, {}, {
      shipmentNo: 'SH-7', orderNo: 'SO-S-NOSTOCK', shippedOn: '2026-12-02',
      lines: [{ orderLineNo: 1, qty: 10 }],
    });
    const r = (await call('POST shipments/{}/confirm', { '0': 'SH-7' }, {}, {})) as { inventoryMovements: number };
    expect(r.inventoryMovements).toBe(0);
    const bal = await pool.query(
      `select count(*)::int c from records_data where tenant_id=$1 and kind=$2`, [TENANT, KIND_BALANCE]);
    expect(bal.rows[0].c).toBe(0);
  });

  it('显式 deductStock → 扣成品库存，取消后回补', async () => {
    await seedOrder('SO-S-STOCK');
    await call('POST shipments/draft', {}, {}, {
      shipmentNo: 'SH-8', orderNo: 'SO-S-STOCK', shippedOn: '2026-12-02',
      lines: [{ orderLineNo: 1, qty: 15 }],
    });
    const r = (await call('POST shipments/{}/confirm', { '0': 'SH-8' }, {}, { deductStock: true })) as {
      inventoryMovements: number;
    };
    expect(r.inventoryMovements).toBe(1);
    const mid = await pool.query(
      `select (doc->>'quantity')::numeric q from records_data where tenant_id=$1 and kind=$2 and key like 'XD-01-0001#009#%'`,
      [TENANT, KIND_BALANCE]);
    expect(Number(mid.rows[0].q)).toBe(-15); // 发货扣减

    await call('POST shipments/{}/cancel', { '0': 'SH-8' }, {}, {});
    const after = await pool.query(
      `select (doc->>'quantity')::numeric q from records_data where tenant_id=$1 and kind=$2 and key like 'XD-01-0001#009#%'`,
      [TENANT, KIND_BALANCE]);
    expect(Number(after.rows[0].q)).toBe(0); // 回补
  });

  it('查发货单：带状态与历史', async () => {
    await seedOrder('SO-S-GET');
    await call('POST shipments/draft', {}, {}, {
      shipmentNo: 'SH-9', orderNo: 'SO-S-GET', shippedOn: '2026-12-02',
      lines: [{ orderLineNo: 1, qty: 5 }],
    });
    const r = (await call('GET shipments/{}', { '0': 'SH-9' }, {}, {})) as {
      item: { status: string; _history: unknown[] };
    };
    expect(r.item.status).toBe('draft');
    expect(r.item._history.length).toBe(1);
  });
});
