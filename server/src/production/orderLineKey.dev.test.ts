/**
 * orderLineKey.dev.test.ts —— D03 承接键断点补挂（真库 PG，无 mock）
 *
 * 覆盖：
 *   ① P-01 订单行→工单：0024 给 production_order 补 sales_order_line_id + FK；单订单行来源写键并读回，
 *      多订单行/纯备库不伪造单一来源（null），缺 key 的 sales_order 来源拒绝；历史无键行保留可写 null；
 *   ② P-02 请购行→采购行：新采购行缺 request_line_id → REQUEST_LINE_REQUIRED；请购行不存在 →
 *      REQUEST_LINE_NOT_FOUND；物料/单位不一致 → REQUEST_LINE_MISMATCH；合法写入读回 request_line_id；
 *   ③ D-83 领料单值域与工单键：越界头/行状态、raw_status 越界或与 status 不一致被 CHECK 拒绝；
 *      头状态由行组成推导（全同行=该值/多值=mixed/空行拒绝）；新领料行缺工单键拒绝、带合法工单键写入读回；
 *   ④ 键补齐率复核 auditOrderLineKeys 计数准确（只读不改表）。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。本文件在测试库自建最小夹具表（仅测试库）。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import {
  assertPurchaseLineRequestKey,
  auditOrderLineKeys,
  createMaterialRequisitionLine,
  createPurchaseOrderLine,
  deriveMaterialRequisitionHeadStatus,
  resolveMaterialRequisitionLineStatus,
  resolveProductionOrderSalesLineKey,
  type CreateMaterialRequisitionLineInput,
  type CreatePurchaseOrderLineInput,
} from './orderLineKey.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DDL_0024 = readFileSync(new URL('../../db/migrations/0024_d03_order_line_keys.sql', import.meta.url), 'utf8');

const TENANT = '99999999-eeee-4eee-8eee-999999999999';
const OTHER_TENANT = '99999999-eeee-4eee-8eee-999999999998';
const U = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;

const SO1 = U('51000000', 1);
const SOL1 = U('52000000', 1);
const SOL2 = U('52000000', 2);
const POL_ORDER = U('53000000', 1);
const PR1 = U('54000000', 1);
const PRL1 = U('55000000', 1);
const PRL2 = U('55000000', 2);
const ITEM_A = U('56000000', 1);
const ITEM_B = U('56000000', 2);
const UOM1 = U('57000000', 1);
const UOM2 = U('57000000', 2);
const PO_HISTORY = U('58000000', 1);
const PO_NEW_SINGLE = U('58000000', 2);
const PO_NEW_MULTI = U('58000000', 3);
const PO_NEW_STOCK = U('58000000', 4);

let pool: Pool;

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(`
    drop table if exists material_requisition_line cascade;
    drop table if exists material_requisition cascade;
    drop table if exists purchase_order_line cascade;
    drop table if exists purchase_request_line cascade;
    drop table if exists purchase_request cascade;
    drop table if exists production_order cascade;
    drop table if exists sales_order_line cascade;
    drop table if exists sales_order cascade;

    create table sales_order (
      id uuid primary key, tenant_id uuid not null, order_no varchar(64) not null
    );
    create table sales_order_line (
      id uuid primary key, tenant_id uuid not null, order_id uuid not null,
      ordered_qty numeric(20,6) not null, unique (tenant_id, id)
    );
    create table production_order (
      id uuid primary key, tenant_id uuid not null, site_id uuid not null, order_no varchar(64) not null,
      item_id uuid not null, spec_revision_id uuid not null, route_revision_id uuid not null, bom_revision_id uuid,
      planned_qty numeric(20,6) not null, uom_id uuid not null, due_at timestamptz not null,
      priority int not null default 0, status varchar(32) not null default 'released',
      row_version bigint not null default 1,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );
    create table purchase_request (
      id uuid primary key, tenant_id uuid not null, request_no varchar(64) not null, status varchar(32) not null
    );
    create table purchase_request_line (
      id uuid primary key, tenant_id uuid not null, request_id uuid not null, line_no int not null,
      item_id uuid not null, quantity numeric(20,6) not null, uom_id uuid not null,
      production_order_id uuid, unique (tenant_id, id)
    );
    create table purchase_order_line (
      id uuid primary key, tenant_id uuid not null, purchase_order_id uuid not null, line_no int not null,
      request_line_id uuid, item_id uuid not null, quantity numeric(20,6) not null, uom_id uuid not null,
      due_on date not null, price_state varchar(16) not null default 'pending', purpose varchar(16) not null,
      spec_match varchar(16) not null, spec_revision_id uuid, row_version bigint not null default 1,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );
    create table material_requisition (
      id uuid primary key, tenant_id uuid not null, requisition_no varchar(64) not null,
      status varchar(16) not null, row_version bigint not null default 1,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );
    create table material_requisition_line (
      id uuid primary key, tenant_id uuid not null,
      requisition_id uuid not null references material_requisition(id) on delete cascade,
      line_no int not null, item_id uuid, requested_qty numeric(20,6), uom_id uuid,
      status varchar(16), raw_status varchar(8), production_order_id uuid, purpose varchar(64),
      row_version bigint not null default 1,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );
  `);
  // 0021 已有的领料单状态 CHECK（本轮 0024 负责校验存量 + 补 raw_status 映射）
  await pool.query(`
    alter table material_requisition add constraint material_requisition_status_ck
      check (status in ('pending', 'approved', 'rejected', 'issued', 'purchasing', 'mixed')) not valid;
    alter table material_requisition_line add constraint material_requisition_line_status_ck
      check (status in ('pending', 'approved', 'rejected', 'issued', 'purchasing')) not valid;
  `);
  // 应用 0024 迁移（与生产库同一份 DDL）
  await pool.query(DDL_0024);
}, 60_000);

beforeEach(async () => {
  await pool.query(`
    delete from material_requisition_line; delete from material_requisition;
    delete from purchase_order_line; delete from purchase_request_line; delete from purchase_request;
    delete from production_order; delete from sales_order_line; delete from sales_order;
  `);
  await pool.query(`insert into sales_order (id, tenant_id, order_no) values ($1, $2, 'SO-2026-0001')`, [SO1, TENANT]);
  await pool.query(
    `insert into sales_order_line (id, tenant_id, order_id, ordered_qty) values ($1,$3,$4,100),($2,$3,$4,50)`,
    [SOL1, SOL2, TENANT, SO1],
  );
  await pool.query(
    `insert into purchase_request (id, tenant_id, request_no, status) values ($1,$2,'PR-2026-0001','approved')`,
    [PR1, TENANT],
  );
  await pool.query(
    `insert into purchase_request_line (id, tenant_id, request_id, line_no, item_id, quantity, uom_id, production_order_id)
     values ($1,$3,$4,1,$5,30,$6,null),($2,$3,$4,2,$7,20,$6,null)`,
    [PRL1, PRL2, TENANT, PR1, ITEM_A, UOM1, ITEM_B],
  );
});

afterAll(async () => {
  await pool.end();
});

// ── P-01 ───────────────────────────────────────────────────────────────────

describe('P-01 订单行→工单承接键', () => {
  it('0024 给 production_order 补 sales_order_line_id 列与外键（历史无键行保留 null）', async () => {
    const col = await pool.query(
      `select count(*)::int c from information_schema.columns
        where table_name = 'production_order' and column_name = 'sales_order_line_id'`, []);
    expect(col.rows[0].c).toBe(1);
    const fk = await pool.query(
      `select count(*)::int c from pg_constraint
        where conrelid = 'production_order'::regclass and conname = 'production_order_fk8' and contype = 'f'`, []);
    expect(fk.rows[0].c).toBe(1);
    // 历史行（同号弱关联、无键）可写 null，不被回填/不被拒绝
    await pool.query(
      `insert into production_order (id, tenant_id, site_id, order_no, item_id, spec_revision_id,
         route_revision_id, planned_qty, uom_id, due_at, status)
       values ($1,$2,$3,'SO-2026-0001',$4,$5,$5,10,$6,now(),'released')`,
      [PO_HISTORY, TENANT, U('59000000', 1), ITEM_A, U('60000000', 1), UOM1]);
    const hist = await pool.query(`select sales_order_line_id::text k from production_order where id = $1`, [PO_HISTORY]);
    expect(hist.rows[0].k).toBeNull();
  });

  it('来源键解析：单订单行写键、多订单行/纯备库不伪造、缺 key 拒绝', () => {
    const single = resolveProductionOrderSalesLineKey([
      { sourceKind: 'sales_order', salesOrderLineId: SOL1 },
      { sourceKind: 'stock', salesOrderLineId: null },
    ]);
    expect(single).toEqual({ salesOrderLineId: SOL1, basis: 'sales_order_single', distinctSalesOrderLineIds: [SOL1] });

    const multi = resolveProductionOrderSalesLineKey([
      { sourceKind: 'sales_order', salesOrderLineId: SOL1 },
      { sourceKind: 'sales_order', salesOrderLineId: SOL2 },
      { sourceKind: 'sales_order', salesOrderLineId: SOL1 },
    ]);
    expect(multi.salesOrderLineId).toBeNull();
    expect(multi.basis).toBe('sales_order_multi');
    expect(multi.distinctSalesOrderLineIds).toEqual([SOL1, SOL2]);

    const stock = resolveProductionOrderSalesLineKey([{ sourceKind: 'stock', salesOrderLineId: null }]);
    expect(stock).toEqual({ salesOrderLineId: null, basis: 'stock_only', distinctSalesOrderLineIds: [] });

    expect(() => resolveProductionOrderSalesLineKey([{ sourceKind: 'sales_order', salesOrderLineId: '' }]))
      .toThrowError(/salesOrderLineId|承接键/);
  });

  it('带键写入可读回；跨租户/不存在订单行被外键拒绝', async () => {
    await pool.query(
      `insert into production_order (id, tenant_id, site_id, order_no, item_id, spec_revision_id,
         route_revision_id, planned_qty, uom_id, due_at, status, sales_order_line_id)
       values ($1,$2,$3,'PSO-20261217-001',$4,$5,$5,100,$6,now(),'released',$7)`,
      [PO_NEW_SINGLE, TENANT, U('59000000', 1), ITEM_A, U('60000000', 1), UOM1, SOL1]);
    const r = await pool.query(`select sales_order_line_id::text k from production_order where id = $1`, [PO_NEW_SINGLE]);
    expect(r.rows[0].k).toBe(SOL1);

    // 指向其他租户的订单行：复合外键 (tenant_id, sales_order_line_id) 拒绝
    await expect(pool.query(
      `insert into production_order (id, tenant_id, site_id, order_no, item_id, spec_revision_id,
         route_revision_id, planned_qty, uom_id, due_at, status, sales_order_line_id)
       values ($1,$2,$3,'PSO-20261217-999',$4,$5,$5,1,$6,now(),'released',$7)`,
      [U('58000000', 9), OTHER_TENANT, U('59000000', 1), ITEM_A, U('60000000', 1), UOM1, SOL1]))
      .rejects.toMatchObject({ code: '23503' });
    // 不存在的订单行
    await expect(pool.query(
      `insert into production_order (id, tenant_id, site_id, order_no, item_id, spec_revision_id,
         route_revision_id, planned_qty, uom_id, due_at, status, sales_order_line_id)
       values ($1,$2,$3,'PSO-20261217-998',$4,$5,$5,1,$6,now(),'released',$7)`,
      [U('58000000', 8), TENANT, U('59000000', 1), ITEM_A, U('60000000', 1), UOM1, U('52000000', 99)]))
      .rejects.toMatchObject({ code: '23503' });
    expect(PO_NEW_MULTI).not.toBe(PO_NEW_SINGLE);
  });
});

// ── P-02 ───────────────────────────────────────────────────────────────────

describe('P-02 请购行→采购行承接键', () => {
  const baseInput = (over: Partial<CreatePurchaseOrderLineInput> = {}): CreatePurchaseOrderLineInput => ({
    tenantId: TENANT, purchaseOrderId: POL_ORDER, lineNo: 1, requestLineId: PRL1,
    itemId: ITEM_A, quantity: '30', uomId: UOM1, dueOn: '2026-12-31', purpose: 'production',
    specMatch: 'item_only', specRevisionId: null, ...over,
  });

  it('缺失 request_line_id / 请购行不存在 均拒绝', async () => {
    await expect(createPurchaseOrderLine(pool, baseInput({ requestLineId: null })))
      .rejects.toMatchObject({ code: 'REQUEST_LINE_REQUIRED', status: 400 });
    await expect(createPurchaseOrderLine(pool, baseInput({ requestLineId: '   ' })))
      .rejects.toMatchObject({ code: 'REQUEST_LINE_REQUIRED' });
    await expect(assertPurchaseLineRequestKey(pool, TENANT, U('55000000', 99)))
      .rejects.toMatchObject({ code: 'REQUEST_LINE_NOT_FOUND' });
    // 其他租户的请购行不可见
    await expect(assertPurchaseLineRequestKey(pool, OTHER_TENANT, PRL1))
      .rejects.toMatchObject({ code: 'REQUEST_LINE_NOT_FOUND' });
    const c = await pool.query(`select count(*)::int c from purchase_order_line`);
    expect(c.rows[0].c).toBe(0);
  });

  it('物料/单位/规格不符拒绝；合法写入读回 request_line_id', async () => {
    await expect(createPurchaseOrderLine(pool, baseInput({ itemId: ITEM_B })))
      .rejects.toMatchObject({ code: 'REQUEST_LINE_MISMATCH' });
    await expect(createPurchaseOrderLine(pool, baseInput({ uomId: UOM2 })))
      .rejects.toMatchObject({ code: 'REQUEST_LINE_MISMATCH' });
    await expect(createPurchaseOrderLine(pool, baseInput({ specMatch: 'exact_revision', specRevisionId: null })))
      .rejects.toMatchObject({ code: 'INVALID_FIELD' });
    await expect(createPurchaseOrderLine(pool, baseInput({ quantity: '0' })))
      .rejects.toMatchObject({ code: 'INVALID_FIELD' });

    const created = await createPurchaseOrderLine(pool, baseInput());
    expect(created.requestLineId).toBe(PRL1);
    const r = await pool.query(`select request_line_id::text rl, price_state from purchase_order_line where id = $1`, [created.id]);
    expect(r.rows[0]).toMatchObject({ rl: PRL1, price_state: 'pending' });
  });
});

// ── D-83 ───────────────────────────────────────────────────────────────────

describe('D-83 领料单值域与工单键', () => {
  async function seedOrder(id: string, no: string) {
    await pool.query(
      `insert into production_order (id, tenant_id, site_id, order_no, item_id, spec_revision_id,
         route_revision_id, planned_qty, uom_id, due_at, status)
       values ($1,$2,$3,$4,$5,$6,$6,10,$7,now(),'released')`,
      [id, TENANT, U('59000000', 1), no, ITEM_A, U('60000000', 1), UOM1]);
  }

  it('0024 校验存量后，越界头/行状态与 raw_status 越界/错配被 CHECK 拒绝', async () => {
    await pool.query(`insert into material_requisition (id, tenant_id, requisition_no, status) values ($1,$2,'ML-001','pending')`,
      [U('61000000', 1), TENANT]);
    await expect(pool.query(`insert into material_requisition (id, tenant_id, requisition_no, status) values ($1,$2,'ML-BAD','draft')`,
      [U('61000000', 2), TENANT])).rejects.toMatchObject({ code: '23514' });

    const insLine = (id: string, status: string | null, raw: string | null) => pool.query(
      `insert into material_requisition_line (id, tenant_id, requisition_id, line_no, item_id, requested_qty, status, raw_status)
       values ($1,$2,$3,1,$4,5,$5,$6)`,
      [id, TENANT, U('61000000', 1), ITEM_A, status, raw]);
    await expect(insLine(U('62000000', 1), 'unknown', null)).rejects.toMatchObject({ code: '23514' });
    await expect(insLine(U('62000000', 2), 'pending', '06')).rejects.toMatchObject({ code: '23514' });
    await expect(insLine(U('62000000', 3), 'approved', '01')).rejects.toMatchObject({ code: '23514' });
    // 合法映射可写入
    await insLine(U('62000000', 4), 'purchasing', '05');
    const ok = await pool.query(`select status, raw_status from material_requisition_line where id = $1`, [U('62000000', 4)]);
    expect(ok.rows[0]).toEqual({ status: 'purchasing', raw_status: '05' });
  });

  it('头状态由行组成推导：全同=该值、多值=mixed、越界/空行拒绝', () => {
    expect(deriveMaterialRequisitionHeadStatus(['purchasing', 'purchasing'])).toBe('purchasing');
    expect(deriveMaterialRequisitionHeadStatus(['pending'])).toBe('pending');
    expect(deriveMaterialRequisitionHeadStatus(['rejected', 'purchasing', 'purchasing'])).toBe('mixed');
    expect(() => deriveMaterialRequisitionHeadStatus([])).toThrowError(/空|没有行|EMPTY/);
    expect(() => deriveMaterialRequisitionHeadStatus(['draft'])).toThrowError(/越界/);
    expect(resolveMaterialRequisitionLineStatus('05')).toEqual({ status: 'purchasing', rawStatus: '05' });
    expect(() => resolveMaterialRequisitionLineStatus('06')).toThrowError(/越界/);
    expect(() => resolveMaterialRequisitionLineStatus('01', 'approved')).toThrowError(/不一致/);
    expect(() => resolveMaterialRequisitionLineStatus(null, 'draft')).toThrowError(/越界/);
  });

  it('新领料行缺工单键拒绝、工单不存在拒绝、带合法键写入读回', async () => {
    await seedOrder(PO_NEW_SINGLE, 'PSO-20261217-K1');
    await pool.query(`insert into material_requisition (id, tenant_id, requisition_no, status) values ($1,$2,'ML-002','pending')`,
      [U('61000000', 3), TENANT]);
    const base: CreateMaterialRequisitionLineInput = {
      tenantId: TENANT, requisitionId: U('61000000', 3), lineNo: 1, itemId: ITEM_A,
      requestedQty: '8', uomId: UOM1, productionOrderId: PO_NEW_SINGLE, rawStatus: '01', purpose: '生产领用',
    };
    await expect(createMaterialRequisitionLine(pool, { ...base, productionOrderId: null }))
      .rejects.toMatchObject({ code: 'REQUISITION_ORDER_KEY_REQUIRED', status: 400 });
    await expect(createMaterialRequisitionLine(pool, { ...base, productionOrderId: '  ' }))
      .rejects.toMatchObject({ code: 'REQUISITION_ORDER_KEY_REQUIRED' });
    await expect(createMaterialRequisitionLine(pool, { ...base, productionOrderId: U('58000000', 77) }))
      .rejects.toMatchObject({ code: 'REQUISITION_ORDER_NOT_FOUND' });
    await expect(createMaterialRequisitionLine(pool, { ...base, rawStatus: '05', status: 'approved' }))
      .rejects.toMatchObject({ code: 'RAW_STATUS_MISMATCH' });

    const created = await createMaterialRequisitionLine(pool, base);
    expect(created).toMatchObject({ productionOrderId: PO_NEW_SINGLE, status: 'pending', rawStatus: '01' });
    const r = await pool.query(
      `select production_order_id::text po, status, raw_status from material_requisition_line where id = $1`, [created.id]);
    expect(r.rows[0]).toEqual({ po: PO_NEW_SINGLE, status: 'pending', raw_status: '01' });
  });
});

// ── 键补齐率复核 ────────────────────────────────────────────────────────────

describe('auditOrderLineKeys 键补齐率复核', () => {
  it('统计生产工单/采购行/领料行的有键、无键与同号弱关联，且只读不改表', async () => {
    await pool.query(
      `insert into production_order (id, tenant_id, site_id, order_no, item_id, spec_revision_id,
         route_revision_id, planned_qty, uom_id, due_at, status, sales_order_line_id)
       values ($1,$2,$3,'PSO-20261217-A1',$4,$5,$5,10,$6,now(),'released',$7),
              ($8,$2,$3,'SO-2026-0001',$4,$5,$5,5,$6,now(),'released',null),
              ($9,$2,$3,'PSO-20261217-A3',$4,$5,$5,5,$6,now(),'released',null)`,
      [PO_NEW_SINGLE, TENANT, U('59000000', 1), ITEM_A, U('60000000', 1), UOM1, SOL1,
        PO_NEW_MULTI, PO_NEW_STOCK]);
    await createPurchaseOrderLine(pool, {
      tenantId: TENANT, purchaseOrderId: POL_ORDER, lineNo: 1, requestLineId: PRL1,
      itemId: ITEM_A, quantity: '30', uomId: UOM1, dueOn: '2026-12-31', purpose: 'production',
      specMatch: 'item_only', specRevisionId: null,
    });
    await pool.query(`insert into purchase_order_line (id, tenant_id, purchase_order_id, line_no, item_id, quantity, uom_id, due_on, purpose, spec_match)
      values ($1,$2,$3,2,$4,5,$5,'2026-12-31','production','item_only')`,
      [U('63000000', 1), TENANT, POL_ORDER, ITEM_A, UOM1]);

    await pool.query(`insert into material_requisition (id, tenant_id, requisition_no, status) values
      ($1,$3,'ML-A','purchasing'),($2,$3,'ML-B','mixed')`, [U('61000000', 4), U('61000000', 5), TENANT]);
    await pool.query(`insert into material_requisition_line (id, tenant_id, requisition_id, line_no, item_id, requested_qty, status, raw_status, production_order_id) values
      ($1,$5,$6,1,$7,5,'purchasing','05',null),
      ($2,$5,$8,1,$7,5,'rejected','03',null),
      ($3,$5,$8,2,$7,5,'purchasing','05',null),
      ($4,$5,$8,3,$7,5,'pending','01',$9)`,
      [U('62000000', 11), U('62000000', 12), U('62000000', 13), U('62000000', 14), TENANT,
        U('61000000', 4), ITEM_A, U('61000000', 5), PO_NEW_SINGLE]);

    const before = await pool.query(`select count(*)::int c from production_order`);
    const a = await auditOrderLineKeys(pool, TENANT);
    expect(a.productionOrder).toEqual({ total: 3, keyed: 1, weakSameOrderNo: 1, unkeyed: 2 });
    expect(a.purchaseOrderLine).toEqual({ total: 2, keyed: 1, unkeyed: 1 });
    expect(a.requisitionLine).toEqual({ total: 4, keyed: 1, unkeyed: 3 });
    expect(a.requisitionHead).toEqual({ total: 2, mixed: 1, compositionExceptions: 0 });
    const after = await pool.query(`select count(*)::int c from production_order`);
    expect(after.rows[0].c).toBe(before.rows[0].c);
  });
});
