/**
 * subcontract.page.test.ts —— 委外外发/收回（真库）
 *
 * 验四条从 `edit_outDoCkd` / `edit_outDoRkd` 读出、并用数据验证过的语义：
 *   ① `isMaterialFlag` 区分材料行与产品行（6,961 行全有值），非材料行必须有产品码
 *   ② 外发确认扣采购行收货数（老 `shsl = isnull(shsl,0) - qty / lenMulti`，实测 lenMulti 全 0 → 不做除法）
 *   ③ 收回必须能对上已确认外发（老系统完全没有这个校验）
 *   ④ 报废收回不入库存（老 scrapFlag）
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import {
  SUBCONTRACT_PAGES, KIND_SUBCONTRACT_DISPATCH, KIND_SUBCONTRACT_RECEIPT, createSubcontractHandlers,
} from './subcontract.page.js';
import { KIND_PURCHASE_ORDER, createPurchaseOrderHandlers } from './purchase-order.page.js';

const DB = process.env.MES_TEST_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = 'f4f4f4f4-f4f4-4f4f-8f4f-f4f4f4f4f4f4';

let pool: Pool;
type H = Map<string, (input: unknown) => Promise<unknown>>;
let sc: H; let po: H;

const callSc = (key: string, params: Record<string, string> = {}, body: unknown = {}) =>
  withRequestContext({ tenantId: TENANT, credentialId: 'sc-test' }, () => sc.get(key)!({ query: {}, body, params }));
const callPo = (key: string, params: Record<string, string> = {}, body: unknown = {}) =>
  withRequestContext({ tenantId: TENANT, credentialId: 'sc-test' }, () => po.get(key)!({ query: {}, body, params }));

const store = () => createJsonStore({ db: pool, tenantId: TENANT, now: () => new Date() });

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(`insert into auth.tenant (tenant_id,name,status) values ($1,'sc-test','active') on conflict do nothing`, [TENANT]);
  sc = createSubcontractHandlers(pool) as unknown as H;
  po = createPurchaseOrderHandlers(pool) as unknown as H;
});
beforeEach(async () => {
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
});
afterAll(async () => {
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
  await pool.query('delete from auth.tenant where tenant_id=$1', [TENANT]);
  await pool.end();
});

describe('委外', () => {
  it('注册 6 条路由', () => {
    expect(SUBCONTRACT_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'POST subcontracts/dispatch/draft',
      'POST subcontracts/dispatch/{}/confirm',
      'POST subcontracts/receipt/draft',
      'POST subcontracts/receipt/{}/confirm',
      'GET subcontracts/dispatch/{}',
      'GET subcontracts/receipt/{}',
    ]);
  });

  it('非材料行必须有产品码（isMaterialFlag 语义）', async () => {
    await expect(callSc('POST subcontracts/dispatch/draft', {}, {
      docNo: 'WX-E', supplierCode: 'S1', occurredOn: '2026-12-01',
      lines: [{ qty: 1, isMaterial: false }],
    })).rejects.toMatchObject({ code: 'MISSING_PRODUCT_CODE' });
    // 材料行可以只给材料码
    const r = await callSc('POST subcontracts/dispatch/draft', {}, {
      docNo: 'WX-M', supplierCode: 'S1', occurredOn: '2026-12-01',
      lines: [{ qty: 1, isMaterial: true, materialCode: 'C-1' }],
    }) as { lineCount: number };
    expect(r.lineCount).toBe(1);
  });

  it('外发确认扣采购行收货数', async () => {
    await callPo('POST purchases/orders/draft', {}, {
      orderNo: 'PO-S', supplierCode: 'S1', orderedOn: '2026-12-01',
      lines: [{ itemCode: 'C-1', qty: 100, unitPrice: 1, priceType: 1 }],
    });
    await callPo('POST purchases/orders/{}/submit', { 0: 'PO-S' });
    await callPo('POST purchases/orders/{}/approve', { 0: 'PO-S' });
    // 先收 80
    const { createMaterialInboundHandlers } = await import('./material-inbound.page.js');
    const inb = createMaterialInboundHandlers(pool) as unknown as H;
    await withRequestContext({ tenantId: TENANT, credentialId: 'x' }, async () => {
      await inb.get('POST materials/inbound/draft')!({
        query: {}, params: {}, body: {
          receiptNo: 'RK-S', receivedOn: '2026-12-02', supplierCode: 'S1',
          lines: [{ itemCode: 'C-1', qty: 80, unitPrice: 1, poLineRef: { poNo: 'PO-S', lineNo: 1 } }],
        },
      });
      await inb.get('POST materials/inbound/{}/confirm')!({ query: {}, params: { 0: 'RK-S' }, body: {} });
    });

    await callSc('POST subcontracts/dispatch/draft', {}, {
      docNo: 'WX-1', supplierCode: 'S1', occurredOn: '2026-12-03',
      lines: [{ qty: 30, isMaterial: true, materialCode: 'C-1', poLineRef: { poNo: 'PO-S', lineNo: 1 } }],
    });
    const r = await callSc('POST subcontracts/dispatch/{}/confirm', { 0: 'WX-1' }) as {
      poEffects: Array<{ receivedQty: number }>;
    };
    expect(r.poEffects[0]!.receivedQty).toBe(50); // 80 - 30
    const poDoc = await store().get<{ lines: Array<{ receivedQty: number }> }>(KIND_PURCHASE_ORDER, 'PO-S');
    expect(poDoc!.doc.lines[0]!.receivedQty).toBe(50);
  });

  it('收回必须先有外发，且不能超收', async () => {
    await callSc('POST subcontracts/dispatch/draft', {}, {
      docNo: 'WX-2', supplierCode: 'S1', occurredOn: '2026-12-01',
      lines: [{ qty: 100, productCode: 'P-1', isMaterial: false }],
    });

    // 外发还没确认 → 收回应拒绝（没有已确认外发）
    await callSc('POST subcontracts/receipt/draft', {}, {
      docNo: 'SR-1', supplierCode: 'S1', occurredOn: '2026-12-05',
      lines: [{ qty: 50, productCode: 'P-1', isMaterial: false }],
    });
    await expect(callSc('POST subcontracts/receipt/{}/confirm', { 0: 'SR-1' }))
      .rejects.toMatchObject({ code: 'NO_DISPATCH' });

    await callSc('POST subcontracts/dispatch/{}/confirm', { 0: 'WX-2' });
    const ok = await callSc('POST subcontracts/receipt/{}/confirm', { 0: 'SR-1' }) as { status: string };
    expect(ok.status).toBe('confirmed');

    // 再收 60 → 110 > 100
    await callSc('POST subcontracts/receipt/draft', {}, {
      docNo: 'SR-2', supplierCode: 'S1', occurredOn: '2026-12-06',
      lines: [{ qty: 60, productCode: 'P-1', isMaterial: false }],
    });
    await expect(callSc('POST subcontracts/receipt/{}/confirm', { 0: 'SR-2' }))
      .rejects.toMatchObject({ code: 'OVER_RECEIPT' });
    // allowOverReceive 放开
    const over = await callSc('POST subcontracts/receipt/{}/confirm', { 0: 'SR-2' }, { allowOverReceive: true }) as { status: string };
    expect(over.status).toBe('confirmed');
  });

  it('收回入库存；报废行不入库存', async () => {
    await callSc('POST subcontracts/dispatch/draft', {}, {
      docNo: 'WX-3', supplierCode: 'S1', occurredOn: '2026-12-01', stockEffect: true,
      lines: [{ qty: 20, productCode: 'P-3', isMaterial: false, operationCode: '15' }],
    });
    await callSc('POST subcontracts/dispatch/{}/confirm', { 0: 'WX-3' });
    const bal1 = await pool.query(
      `select (doc->>'quantity')::numeric q from records_data where tenant_id=$1 and kind='inventoryBalance' and key='P-3#15#default#'`,
      [TENANT]);
    expect(Number(bal1.rows[0].q)).toBe(-20); // 外发扣减

    await callSc('POST subcontracts/receipt/draft', {}, {
      docNo: 'SR-3', supplierCode: 'S1', occurredOn: '2026-12-05', stockEffect: true,
      lines: [
        { qty: 15, productCode: 'P-3', isMaterial: false, operationCode: '15' },
        { qty: 5, productCode: 'P-3', isMaterial: false, operationCode: '15', scrap: true },
      ],
    });
    const r = await callSc('POST subcontracts/receipt/{}/confirm', { 0: 'SR-3' }) as {
      inventoryMovements: number; scrapLines: number;
    };
    expect(r.scrapLines).toBe(1);
    expect(r.inventoryMovements).toBe(1); // 只有非报废行进库存
    const bal2 = await pool.query(
      `select (doc->>'quantity')::numeric q from records_data where tenant_id=$1 and kind='inventoryBalance' and key='P-3#15#default#'`,
      [TENANT]);
    expect(Number(bal2.rows[0].q)).toBe(-5); // -20 + 15
  });

  it('重复单号 409 / 重复确认 409', async () => {
    await callSc('POST subcontracts/dispatch/draft', {}, {
      docNo: 'WX-4', supplierCode: 'S1', occurredOn: '2026-12-01',
      lines: [{ qty: 1, productCode: 'P-4' }],
    });
    await expect(callSc('POST subcontracts/dispatch/draft', {}, {
      docNo: 'WX-4', supplierCode: 'S1', occurredOn: '2026-12-01',
      lines: [{ qty: 1, productCode: 'P-4' }],
    })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });

    await callSc('POST subcontracts/dispatch/{}/confirm', { 0: 'WX-4' });
    await expect(callSc('POST subcontracts/dispatch/{}/confirm', { 0: 'WX-4' }))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
  });
});
