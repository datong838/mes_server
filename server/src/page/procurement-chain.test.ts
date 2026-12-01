/**
 * procurement-chain.test.ts —— 采购→入库→出库→模具 四条链（真库）
 *
 * 每条断言都对应一条从老过程读出来、并用真实数据验证过的语义：
 *   ① 采购金额只算 priceType<>0（对齐老 cgzje 汇总口径）
 *   ② 入库回写采购行 receivedQty 是**增量**；退货记 returnedQty 不占余量；超收 409
 *   ③ 出库单据键是（单号, 部门）复合键（老 clckdnr 全靠 rtrim 两列匹配）
 *   ④ 出库类型必须落在真实字典内（pubdmxx lb='cklx' 6 种）
 *   ⑤ 入库/出库默认**不动库存**（老过程全文没有 update 库存表），显式开启才动
 *   ⑥ 模具"使用中"唯一（老系统靠 mjzt='08' 手工判断），收尾是批量置 03
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import {
  PURCHASE_ORDER_PAGES, KIND_PURCHASE_ORDER, createPurchaseOrderHandlers, purchaseTotals,
} from './purchase-order.page.js';
import {
  MATERIAL_INBOUND_PAGES, KIND_MATERIAL_INBOUND, createMaterialInboundHandlers,
} from './material-inbound.page.js';
import {
  MATERIAL_OUTBOUND_PAGES, KIND_MATERIAL_OUTBOUND, createMaterialOutboundHandlers, outboundKey, OUTBOUND_KINDS,
} from './material-outbound.page.js';
import {
  MOLD_PAGES, KIND_MOLD_USAGE, KIND_MOLD_REPAIR, KIND_MOLD_POLICY, createMoldHandlers,
} from './mold.page.js';

const DB = process.env.MES_TEST_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
const BAL = 'inventoryBalance';
const MOV = 'inventoryMovement';

let pool: Pool;
type H = Map<string, (input: unknown) => Promise<unknown>>;
let po: H; let inbound: H; let outbound: H; let mold: H;

function caller(h: H) {
  return (key: string, params: Record<string, string> = {}, body: unknown = {}) =>
    withRequestContext({ tenantId: TENANT, credentialId: 'chain-test' }, () =>
      h.get(key)!({ query: {}, body, params }));
}

const store = () => createJsonStore({ db: pool, tenantId: TENANT, now: () => new Date() });

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 6 });
  await pool.query(
    `insert into auth.tenant (tenant_id,name,status) values ($1,'chain-test','active') on conflict do nothing`,
    [TENANT]);
  po = createPurchaseOrderHandlers(pool) as unknown as H;
  inbound = createMaterialInboundHandlers(pool) as unknown as H;
  outbound = createMaterialOutboundHandlers(pool) as unknown as H;
  mold = createMoldHandlers(pool) as unknown as H;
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
describe('采购订单', () => {
  const C = () => caller(po);

  it('注册 5 条路由', () => {
    expect(PURCHASE_ORDER_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'POST purchases/orders/draft',
      'POST purchases/orders/{}/submit',
      'POST purchases/orders/{}/approve',
      'POST purchases/orders/{}/close',
      'GET purchases/orders/{}',
    ]);
  });

  it('金额只算 priceType<>0（对齐老 cgzje）', () => {
    const lines = [
      { lineNo: 1, itemCode: 'A', qty: 10, priceType: 1, unitPrice: 5 },
      { lineNo: 2, itemCode: 'B', qty: 100, priceType: 0, unitPrice: 99 },
    ];
    const t = purchaseTotals(lines);
    expect(t.totalQty).toBe(10);
    expect(t.totalAmount).toBe(50);
  });

  it('建单→提交→审批；金额排除参考价行；重复提交 409', async () => {
    const r = await C()('POST purchases/orders/draft', {}, {
      orderNo: 'PO-1', supplierCode: 'SUP1', orderedOn: '2026-12-01',
      lines: [
        { itemCode: 'XD-01-0001', qty: 10, unitPrice: 5, priceType: 1 },
        { itemCode: 'XD-01-0002', qty: 100, unitPrice: 99, priceType: 0 },
      ],
    }) as { totalQty: number; totalAmount: number; status: string };
    expect(r.status).toBe('draft');
    expect(r.totalQty).toBe(10);
    expect(r.totalAmount).toBe(50);

    expect((await C()('POST purchases/orders/{}/submit', { 0: 'PO-1' }) as { status: string }).status).toBe('submitted');
    await expect(C()('POST purchases/orders/{}/submit', { 0: 'PO-1' })).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
    expect((await C()('POST purchases/orders/{}/approve', { 0: 'PO-1' }) as { status: string }).status).toBe('approved');
  });

  it('空行 / 数量<=0 拒绝', async () => {
    await expect(C()('POST purchases/orders/draft', {}, {
      orderNo: 'PO-E', supplierCode: 'S', orderedOn: '2026-12-01', lines: [],
    })).rejects.toMatchObject({ code: 'EMPTY_LINES' });
    await expect(C()('POST purchases/orders/draft', {}, {
      orderNo: 'PO-E2', supplierCode: 'S', orderedOn: '2026-12-01',
      lines: [{ itemCode: 'A', qty: 0, unitPrice: 1 }],
    })).rejects.toMatchObject({ code: 'INVALID_QTY' });
  });
});

// ─────────────────────────────────────────────────────────────
describe('材料入库 → 采购行收货回写', () => {
  const CP = () => caller(po);
  const CI = () => caller(inbound);

  async function approvedPo(qty1 = 100, qty2 = 50) {
    await CP()('POST purchases/orders/draft', {}, {
      orderNo: 'PO-IN', supplierCode: 'SUP1', orderedOn: '2026-12-01',
      lines: [
        { itemCode: 'M-1', qty: qty1, unitPrice: 2, priceType: 1 },
        { itemCode: 'M-2', qty: qty2, unitPrice: 3, priceType: 1 },
      ],
    });
    await CP()('POST purchases/orders/{}/submit', { 0: 'PO-IN' });
    await CP()('POST purchases/orders/{}/approve', { 0: 'PO-IN' });
  }
  const poLine = async (lineNo: number) =>
    (await store().get<{ lines: Array<{ lineNo: number; receivedQty?: number; returnedQty?: number }> }>(KIND_PURCHASE_ORDER, 'PO-IN'))!
      .doc.lines.find((l) => l.lineNo === lineNo)!;

  it('注册 4 条路由', () => {
    expect(MATERIAL_INBOUND_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'POST materials/inbound/draft',
      'POST materials/inbound/{}/confirm',
      'POST materials/inbound/{}/cancel',
      'GET materials/inbound/{}',
    ]);
  });

  it('确认后采购行 receivedQty 增量累加；再收一次继续加', async () => {
    await approvedPo();
    await CI()('POST materials/inbound/draft', {}, {
      receiptNo: 'RK-1', receivedOn: '2026-12-02', supplierCode: 'SUP1',
      lines: [{ itemCode: 'M-1', qty: 30, unitPrice: 2, poLineRef: { poNo: 'PO-IN', lineNo: 1 } }],
    });
    const c1 = await CI()('POST materials/inbound/{}/confirm', { 0: 'RK-1' }) as { poBumps: Array<{ receivedQty: number }> };
    expect(c1.poBumps[0]!.receivedQty).toBe(30);
    expect((await poLine(1)).receivedQty).toBe(30);

    await CI()('POST materials/inbound/draft', {}, {
      receiptNo: 'RK-2', receivedOn: '2026-12-03', supplierCode: 'SUP1',
      lines: [{ itemCode: 'M-1', qty: 20, unitPrice: 2, poLineRef: { poNo: 'PO-IN', lineNo: 1 } }],
    });
    await CI()('POST materials/inbound/{}/confirm', { 0: 'RK-2' });
    expect((await poLine(1)).receivedQty).toBe(50); // 增量，不是覆盖
  });

  it('超收 409；allowOverReceive 可跳过回写', async () => {
    await approvedPo();
    await CI()('POST materials/inbound/draft', {}, {
      receiptNo: 'RK-OVER', receivedOn: '2026-12-02', supplierCode: 'SUP1',
      lines: [{ itemCode: 'M-1', qty: 120, unitPrice: 2, poLineRef: { poNo: 'PO-IN', lineNo: 1 } }],
    });
    await expect(CI()('POST materials/inbound/{}/confirm', { 0: 'RK-OVER' }))
      .rejects.toMatchObject({ code: 'OVER_RECEIVE' });
    const ok = await CI()('POST materials/inbound/{}/confirm', { 0: 'RK-OVER' }, { allowOverReceive: true }) as { poBumps: Array<{ skipped?: string }> };
    expect(ok.poBumps[0]!.skipped).toContain('超收');
  });

  it('退货单记 returnedQty、不占余量；退货超已收 409', async () => {
    await approvedPo();
    await CI()('POST materials/inbound/draft', {}, {
      receiptNo: 'RK-N', receivedOn: '2026-12-02', supplierCode: 'SUP1',
      lines: [{ itemCode: 'M-1', qty: 40, unitPrice: 2, poLineRef: { poNo: 'PO-IN', lineNo: 1 } }],
    });
    await CI()('POST materials/inbound/{}/confirm', { 0: 'RK-N' });
    expect((await poLine(1)).receivedQty).toBe(40);

    await CI()('POST materials/inbound/draft', {}, {
      receiptNo: 'RK-R', receivedOn: '2026-12-03', supplierCode: 'SUP1', isReturn: true,
      lines: [{ itemCode: 'M-1', qty: 10, unitPrice: 2, poLineRef: { poNo: 'PO-IN', lineNo: 1 } }],
    });
    await CI()('POST materials/inbound/{}/confirm', { 0: 'RK-R' });
    expect((await poLine(1)).returnedQty).toBe(10);
    expect((await poLine(1)).receivedQty).toBe(40); // 余量不被退货吃掉

    await CI()('POST materials/inbound/draft', {}, {
      receiptNo: 'RK-R2', receivedOn: '2026-12-04', supplierCode: 'SUP1', isReturn: true,
      lines: [{ itemCode: 'M-1', qty: 99, unitPrice: 2, poLineRef: { poNo: 'PO-IN', lineNo: 1 } }],
    });
    await expect(CI()('POST materials/inbound/{}/confirm', { 0: 'RK-R2' }))
      .rejects.toMatchObject({ code: 'OVER_RETURN' });
  });

  it('取消已确认入库：采购行反向回写', async () => {
    await approvedPo();
    await CI()('POST materials/inbound/draft', {}, {
      receiptNo: 'RK-C', receivedOn: '2026-12-02', supplierCode: 'SUP1',
      lines: [{ itemCode: 'M-1', qty: 60, unitPrice: 2, poLineRef: { poNo: 'PO-IN', lineNo: 1 } }],
    });
    await CI()('POST materials/inbound/{}/confirm', { 0: 'RK-C' });
    expect((await poLine(1)).receivedQty).toBe(60);
    const r = await CI()('POST materials/inbound/{}/cancel', { 0: 'RK-C' }) as { status: string };
    expect(r.status).toBe('cancelled');
    expect((await poLine(1)).receivedQty).toBe(0);
  });

  it('默认不动库存；stockEffect:true 才入库并可在取消时冲销', async () => {
    await approvedPo();
    await CI()('POST materials/inbound/draft', {}, {
      receiptNo: 'RK-S', receivedOn: '2026-12-02', supplierCode: 'SUP1',
      lines: [{ itemCode: 'M-1', qty: 15, unitPrice: 2, poLineRef: { poNo: 'PO-IN', lineNo: 1 } }],
    });
    const c = await CI()('POST materials/inbound/{}/confirm', { 0: 'RK-S' }) as { inventoryMovements: number };
    expect(c.inventoryMovements).toBe(0);

    await CI()('POST materials/inbound/draft', {}, {
      receiptNo: 'RK-S2', receivedOn: '2026-12-02', supplierCode: 'SUP1', stockEffect: true,
      lines: [{ itemCode: 'M-1', qty: 15, unitPrice: 2, poLineRef: { poNo: 'PO-IN', lineNo: 1 } }],
    });
    const c2 = await CI()('POST materials/inbound/{}/confirm', { 0: 'RK-S2' }) as { inventoryMovements: number; stockEffect: boolean };
    expect(c2.inventoryMovements).toBe(1);
    expect(c2.stockEffect).toBe(true);
    const bal = await pool.query(
      `select (doc->>'quantity')::numeric q from records_data where tenant_id=$1 and kind='inventoryBalance' and key='M-1#WH#default'`,
      [TENANT]);
    expect(Number(bal.rows[0].q)).toBe(15);

    await CI()('POST materials/inbound/{}/cancel', { 0: 'RK-S2' });
    const bal2 = await pool.query(
      `select (doc->>'quantity')::numeric q from records_data where tenant_id=$1 and kind='inventoryBalance' and key='M-1#WH#default'`,
      [TENANT]);
    expect(Number(bal2.rows[0].q)).toBe(0);
  });

  it('未审批的采购单不许收货；入库方式只收字典内的 01/02', async () => {
    await CP()('POST purchases/orders/draft', {}, {
      orderNo: 'PO-D', supplierCode: 'S', orderedOn: '2026-12-01',
      lines: [{ itemCode: 'M-1', qty: 10, unitPrice: 1, priceType: 1 }],
    });
    await CI()('POST materials/inbound/draft', {}, {
      receiptNo: 'RK-D', receivedOn: '2026-12-02', supplierCode: 'S',
      lines: [{ itemCode: 'M-1', qty: 5, unitPrice: 1, poLineRef: { poNo: 'PO-D', lineNo: 1 } }],
    });
    await expect(CI()('POST materials/inbound/{}/confirm', { 0: 'RK-D' }))
      .rejects.toMatchObject({ code: 'PO_NOT_APPROVED' });

    await expect(CI()('POST materials/inbound/draft', {}, {
      receiptNo: 'RK-X', receivedOn: '2026-12-02', supplierCode: 'S', receiptMode: '99',
      lines: [{ itemCode: 'M-1', qty: 1, unitPrice: 1 }],
    })).rejects.toMatchObject({ code: 'INVALID_RECEIPT_MODE' });
  });
});

// ─────────────────────────────────────────────────────────────
describe('材料出库', () => {
  const CO = () => caller(outbound);

  it('注册 4 条路由', () => {
    expect(MATERIAL_OUTBOUND_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'POST materials/outbound/draft',
      'POST materials/outbound/{}/confirm',
      'POST materials/outbound/{}/cancel',
      'GET materials/outbound/{}',
    ]);
  });

  it('同单号不同部门是两张单（承接老复合键 ckdh+ckbmdm）', async () => {
    expect(outboundKey('CK-1', '020101')).toBe('CK-1@020101');
    for (const dept of ['020101', '020102']) {
      await CO()('POST materials/outbound/draft', {}, {
        outboundNo: 'CK-1', departmentCode: dept, issuedOn: '2026-12-02', outboundKind: '01',
        lines: [{ itemCode: 'M-1', qty: 5 }],
      });
    }
    const a = await CO()('GET materials/outbound/{}', { 0: 'CK-1@020101' }) as { item: { departmentCode: string } };
    const b = await CO()('GET materials/outbound/{}', { 0: 'CK-1@020102' }) as { item: { departmentCode: string } };
    expect(a.item.departmentCode).toBe('020101');
    expect(b.item.departmentCode).toBe('020102');
    // 同号同部门重复建 409
    await expect(CO()('POST materials/outbound/draft', {}, {
      outboundNo: 'CK-1', departmentCode: '020101', issuedOn: '2026-12-02',
      lines: [{ itemCode: 'M-1', qty: 1 }],
    })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
  });

  it('出库类型必须在真实字典内（6 种），非法 400', async () => {
    expect(Object.keys(OUTBOUND_KINDS)).toEqual(['01', '02', '03', '04', '05', '06']);
    await expect(CO()('POST materials/outbound/draft', {}, {
      outboundNo: 'CK-B', departmentCode: 'D1', issuedOn: '2026-12-02', outboundKind: '09',
      lines: [{ itemCode: 'M-1', qty: 1 }],
    })).rejects.toMatchObject({ code: 'INVALID_OUTBOUND_KIND' });
    const r = await CO()('POST materials/outbound/draft', {}, {
      outboundNo: 'CK-B2', departmentCode: 'D1', issuedOn: '2026-12-02', outboundKind: '03',
      lines: [{ itemCode: 'M-1', qty: 1 }],
    }) as { outboundKind: string };
    expect(r.outboundKind).toBe('03');
  });

  it('默认不动库存；stockEffect 扣库存，库存不足 409，allowNegative 放开', async () => {
    await CO()('POST materials/outbound/draft', {}, {
      outboundNo: 'CK-N', departmentCode: 'D1', issuedOn: '2026-12-02',
      lines: [{ itemCode: 'M-9', qty: 3 }],
    });
    expect((await CO()('POST materials/outbound/{}/confirm', { 0: 'CK-N@D1' }) as { inventoryMovements: number }).inventoryMovements).toBe(0);

    await CO()('POST materials/outbound/draft', {}, {
      outboundNo: 'CK-S', departmentCode: 'D1', issuedOn: '2026-12-02', stockEffect: true,
      lines: [{ itemCode: 'M-9', qty: 3 }],
    });
    await expect(CO()('POST materials/outbound/{}/confirm', { 0: 'CK-S@D1' }))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
    const ok = await CO()('POST materials/outbound/{}/confirm', { 0: 'CK-S@D1' }, { allowNegative: true }) as { inventoryMovements: number };
    expect(ok.inventoryMovements).toBe(1);
    const bal = await pool.query(
      `select (doc->>'quantity')::numeric q from records_data where tenant_id=$1 and kind='inventoryBalance' and key='M-9#WH#default'`,
      [TENANT]);
    expect(Number(bal.rows[0].q)).toBe(-3); // 负库存允许（在制结存常态，实测 50.6% 为负）
  });

  it('取消回补库存', async () => {
    await pool.query(
      `insert into records_data (tenant_id,kind,key,doc,version,created_at,updated_at) values ($1,$2,'M-7#WH#default',
        jsonb_build_object('quantity',10,'wldm','M-7','gydm','领用','bmdm','D1','pmno',''),1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [TENANT, BAL]);
    await CO()('POST materials/outbound/draft', {}, {
      outboundNo: 'CK-C', departmentCode: 'D1', issuedOn: '2026-12-02', stockEffect: true,
      lines: [{ itemCode: 'M-7', qty: 4 }],
    });
    await CO()('POST materials/outbound/{}/confirm', { 0: 'CK-C@D1' });
    let q = await pool.query(`select (doc->>'quantity')::numeric q from records_data where tenant_id=$1 and kind='inventoryBalance' and key='M-7#WH#default'`, [TENANT]);
    expect(Number(q.rows[0].q)).toBe(6);
    await CO()('POST materials/outbound/{}/cancel', { 0: 'CK-C@D1' });
    q = await pool.query(`select (doc->>'quantity')::numeric q from records_data where tenant_id=$1 and kind='inventoryBalance' and key='M-7#WH#default'`, [TENANT]);
    expect(Number(q.rows[0].q)).toBe(10);
  });
});

// ─────────────────────────────────────────────────────────────
describe('模具使用与寿命', () => {
  const CM = () => caller(mold);

  it('注册 6 条路由（含同路径双方法）', () => {
    expect(MOLD_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'POST molds/{}/usage/start',
      'POST molds/{}/usage/end',
      'GET molds/{}/usage',
      'POST molds/{}/repairs',
      'GET molds/{}/repairs',
      'POST molds/{}/life-policy',
    ]);
  });

  it('使用中唯一（老系统靠 mjzt=08 手工判断，无数约束）', async () => {
    const s1 = await CM()('POST molds/{}/usage/start', { 0: 'MJ-1' }, { startedAt: '2026-12-01T08:00:00Z' }) as { batchNo: number };
    expect(s1.batchNo).toBe(1);
    await expect(CM()('POST molds/{}/usage/start', { 0: 'MJ-1' }))
      .rejects.toMatchObject({ code: 'ALREADY_IN_USE' });
  });

  it('批次收尾置 03 并累计产出重量；下一批 batchNo 自增', async () => {
    await CM()('POST molds/{}/usage/start', { 0: 'MJ-2' }, { outputWeightKg: 120 });
    const e = await CM()('POST molds/{}/usage/end', { 0: 'MJ-2' }, { outputWeightKg: 80 }) as { addedWeightKg: number };
    expect(e.addedWeightKg).toBe(80);
    const g = await CM()('GET molds/{}/usage', { 0: 'MJ-2' }) as {
      batchCount: number; totalOutputWeightKg: number; inUseBatch: number | null;
      items: Array<{ state: string; outputWeightKg: number }>;
    };
    expect(g.batchCount).toBe(1);
    expect(g.inUseBatch).toBeNull();
    expect(g.items[0]!.state).toBe('03');
    expect(g.items[0]!.outputWeightKg).toBe(200);
    expect(g.totalOutputWeightKg).toBe(200);

    const s2 = await CM()('POST molds/{}/usage/start', { 0: 'MJ-2' }) as { batchNo: number };
    expect(s2.batchNo).toBe(2);
  });

  it('寿命策略 → 使用率与剩余量（新能力：老 produceWeight 从不汇总）', async () => {
    await CM()('POST molds/{}/usage/start', { 0: 'MJ-3' }, { outputWeightKg: 250 });
    await CM()('POST molds/{}/usage/end', { 0: 'MJ-3' });
    await CM()('POST molds/{}/life-policy', { 0: 'MJ-3' }, { maxOutputWeightKg: 1000 });
    const g = await CM()('GET molds/{}/usage', { 0: 'MJ-3' }) as {
      totalOutputWeightKg: number; lifeLimitKg: number; remainingKg: number; lifeUsedRatio: number;
    };
    expect(g.totalOutputWeightKg).toBe(250);
    expect(g.lifeLimitKg).toBe(1000);
    expect(g.remainingKg).toBe(750);
    expect(g.lifeUsedRatio).toBe(0.25);
    // 更新阈值走 CAS
    const u = await CM()('POST molds/{}/life-policy', { 0: 'MJ-3' }, { maxOutputWeightKg: 500 }) as { version: number };
    expect(u.version).toBe(2);
  });

  it('返修台账汇总金额', async () => {
    await CM()('POST molds/{}/repairs', { 0: 'MJ-4' }, { repairNo: 'R1', occurredOn: '2026-11-01', amount: 200, reason: '改模' });
    await CM()('POST molds/{}/repairs', { 0: 'MJ-4' }, { repairNo: 'R2', occurredOn: '2026-11-20', amount: 350.5 });
    const g = await CM()('GET molds/{}/repairs', { 0: 'MJ-4' }) as { count: number; totalAmount: number; items: Array<{ repairNo: string }> };
    expect(g.count).toBe(2);
    expect(g.totalAmount).toBe(550.5);
    expect(g.items[0]!.repairNo).toBe('R2'); // 按发生日倒序
    await expect(CM()('POST molds/{}/repairs', { 0: 'MJ-4' }, { repairNo: 'R1', occurredOn: '2026-12-01' }))
      .rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
  });

  it('没有使用中批次时收尾 409', async () => {
    await expect(CM()('POST molds/{}/usage/end', { 0: 'MJ-NONE' }))
      .rejects.toMatchObject({ code: 'NOT_IN_USE' });
  });
});
