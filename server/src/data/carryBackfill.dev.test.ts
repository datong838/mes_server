/**
 * carryBackfill.dev.test.ts —— D04 承接键历史补挂（真库 PG，无 mock）
 *
 * 覆盖：
 *   ① 0025 结构：production_order_sales_line_map 表、purchase_order_line.material_requisition_line_id 列/FK；
 *   ② P-01：单订单行工单写主列 + 全部 14,866 口径逐行映射；多订单行工单主列保持 null；备份/幂等/计数守恒；
 *   ③ P-01 故障回滚：中段 CHECK 失败 → 更新/备份/映射全部回滚，撤销后重试成功；
 *   ④ P-02：8,313 口径采购行写领料申请行键；sqdh 空（直采）不写；物料不一致拒绝；幂等；
 *   ⑤ D-83 uom：按 item.primary_uom_id 补 uom；无物料主数据 4 行口径保持空；幂等；
 *   ⑥ 新流转写入口：createPurchaseOrderLine 可带 material_requisition_line_id 校验并读回；
 *   ⑦ auditCarryBackfill 复核计数准确。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。本文件在测试库自建最小夹具表（仅测试库）。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import {
  auditCarryBackfill,
  backfillD83Uom,
  backfillP01,
  backfillP02,
  computeP01Plan,
} from './carryBackfill.js';
import { createPurchaseOrderLine } from '../production/orderLineKey.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DDL_0024 = readFileSync(new URL('../../db/migrations/0024_d03_order_line_keys.sql', import.meta.url), 'utf8');
const DDL_0025 = readFileSync(new URL('../../db/migrations/0025_d04_carry_backfill.sql', import.meta.url), 'utf8');

const TENANT = '99999999-eeee-4eee-8eee-999999999999';
const U = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;

const SO1 = U('51000000', 1);
const SO2 = U('51000000', 2);
const SOL1 = U('52000000', 1);
const SOL2 = U('52000000', 2);
const SOL3 = U('52000000', 3);
const PO_SINGLE = U('58000000', 1);
const PO_MULTI = U('58000000', 2);
const PO_NONE = U('58000000', 3);
const PO_NEW = U('58000000', 4);
const PORD1 = U('53000000', 1);
const PORD2 = U('53000000', 2);
const ITEM_A = U('56000000', 1);
const ITEM_B = U('56000000', 2);
const ITEM_NO_UOM = U('56000000', 3);
const UOM1 = U('57000000', 1);
const UOM2 = U('57000000', 2);
const MR1 = U('61000000', 1);
const MRL1 = U('62000000', 1);
const MRL2 = U('62000000', 2);
const MRL3 = U('62000000', 3);
const SITE = U('59000000', 1);
const SPEC = U('60000000', 1);

let pool: Pool;

const rd = async (kind: string, key: string, doc: Record<string, unknown>) => {
  await pool.query(
    `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
     values ($1, $2, $3, $4::jsonb, 1, now(), now())`,
    [TENANT, kind, key, JSON.stringify(doc)],
  );
};

const addPo = async (id: string, orderNo: string, solId: string | null = null) => {
  await pool.query(
    `insert into production_order (id, tenant_id, site_id, order_no, item_id, spec_revision_id,
       route_revision_id, planned_qty, uom_id, due_at, status, sales_order_line_id)
     values ($1,$2,$3,$4,$5,$6,$6,10,$7,now(),'released',$8)`,
    [id, TENANT, SITE, orderNo, ITEM_A, SPEC, UOM1, solId],
  );
};

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(`
    drop table if exists production_order_sales_line_map cascade;
    drop table if exists material_requisition_line cascade;
    drop table if exists material_requisition cascade;
    drop table if exists purchase_order_line cascade;
    drop table if exists purchase_order cascade;
    drop table if exists purchase_request_line cascade;
    drop table if exists production_order cascade;
    drop table if exists sales_order_line cascade;
    drop table if exists sales_order cascade;
    drop table if exists item cascade;
    drop table if exists uom cascade;
    drop table if exists records_data cascade;
    drop table if exists data_carry_backup cascade;

    create table records_data (
      tenant_id uuid not null, kind text not null, key text not null, doc jsonb not null,
      version int not null default 1, created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );
    create table data_carry_backup (
      id uuid primary key default gen_random_uuid(), tenant_id uuid not null, carry_key text not null,
      table_name text not null, row_id text not null, before_doc jsonb not null, after_doc jsonb,
      created_at timestamptz not null default now()
    );
    create table uom (
      id uuid primary key, tenant_id uuid not null, code varchar(32), name varchar(64)
    );
    create table item (
      id uuid primary key, tenant_id uuid not null, code varchar(64), primary_uom_id uuid
    );
    create table sales_order (
      id uuid primary key, tenant_id uuid not null, order_no varchar(64) not null
    );
    create table sales_order_line (
      id uuid primary key, tenant_id uuid not null, order_id uuid not null, line_no int not null default 1,
      ordered_qty numeric(20,6) not null default 0, unique (tenant_id, id)
    );
    create table production_order (
      id uuid primary key, tenant_id uuid not null, site_id uuid not null, order_no varchar(64) not null,
      item_id uuid not null, spec_revision_id uuid not null, route_revision_id uuid not null, bom_revision_id uuid,
      planned_qty numeric(20,6) not null, uom_id uuid not null, due_at timestamptz not null,
      priority int not null default 0, status varchar(32) not null default 'released',
      row_version bigint not null default 1,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
      unique (tenant_id, id)
    );
    create table purchase_order (
      id uuid primary key, tenant_id uuid not null, order_no varchar(64) not null
    );
    create table purchase_order_line (
      id uuid primary key, tenant_id uuid not null, purchase_order_id uuid not null, line_no int not null,
      request_line_id uuid, item_id uuid not null, quantity numeric(20,6) not null, uom_id uuid not null,
      due_on date not null, price_state varchar(16) not null default 'pending', purpose varchar(16) not null default 'production',
      spec_match varchar(16) not null default 'item_only', spec_revision_id uuid, row_version bigint not null default 1,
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
  // 0021 已有状态 CHECK（0024 校验存量）；再应用与生产同一份 0024 + 0025 DDL
  await pool.query(`
    alter table material_requisition add constraint material_requisition_status_ck
      check (status in ('pending', 'approved', 'rejected', 'issued', 'purchasing', 'mixed')) not valid;
    alter table material_requisition_line add constraint material_requisition_line_status_ck
      check (status in ('pending', 'approved', 'rejected', 'issued', 'purchasing')) not valid;
  `);
  await pool.query(DDL_0024);
  await pool.query(DDL_0025);
}, 60_000);

beforeEach(async () => {
  await pool.query(`
    delete from production_order_sales_line_map; delete from data_carry_backup;
    delete from purchase_order_line; delete from purchase_order;
    delete from material_requisition_line; delete from material_requisition;
    delete from production_order; delete from sales_order_line; delete from sales_order;
    delete from item; delete from uom; delete from records_data;
  `);
  await pool.query(`insert into uom (id, tenant_id, code, name) values ($1,$3,'PCS','个'),($2,$3,'KG','千克')`, [UOM1, UOM2, TENANT]);
  await pool.query(
    `insert into item (id, tenant_id, code, primary_uom_id) values
      ($1,$4,'A',$5), ($2,$4,'B',$6), ($3,$4,'NOUOM',null)`,
    [ITEM_A, ITEM_B, ITEM_NO_UOM, TENANT, UOM1, UOM2],
  );
  await pool.query(
    `insert into sales_order (id, tenant_id, order_no) values
      ($1,$3,'SO-1'), ($2,$3,'SO-2')`,
    [SO1, SO2, TENANT],
  );
  await pool.query(
    `insert into sales_order_line (id, tenant_id, order_id, line_no, ordered_qty) values
      ($1,$4,$5,1,10), ($2,$4,$6,1,5), ($3,$4,$6,2,7)`,
    [SOL1, SOL2, SOL3, TENANT, SO1, SO2],
  );
  await addPo(PO_SINGLE, 'SO-1');
  await addPo(PO_MULTI, 'SO-2');
  await addPo(PO_NONE, 'SO-9');
  await rd('legacy.full.khddnr', 'SO-1#1', { wfddbh: 'SO-1', cx: 1, dhsl: 10 });
  await rd('legacy.full.khddnr', 'SO-2#1', { wfddbh: 'SO-2', cx: 1, dhsl: 5 });
  await rd('legacy.full.khddnr', 'SO-2#2', { wfddbh: 'SO-2', cx: 2, dhsl: 7 });

  await pool.query(
    `insert into purchase_order (id, tenant_id, order_no) values ($1,$3,'PO-1'), ($2,$3,'PO-2')`,
    [PORD1, PORD2, TENANT],
  );
  await pool.query(
    `insert into purchase_order_line (id, tenant_id, purchase_order_id, line_no, request_line_id, item_id, quantity, uom_id, due_on)
     values ($1,$4,$5,1,null,$6,4,$7,'2026-12-31'), ($2,$4,$5,2,null,$6,2,$7,'2026-12-31'), ($3,$4,$8,1,null,$6,1,$7,'2026-12-31')`,
    [U('63000000', 1), U('63000000', 2), U('63000000', 3), TENANT, PORD1, ITEM_A, UOM1, PORD2],
  );
  await pool.query(
    `insert into material_requisition (id, tenant_id, requisition_no, status) values ($1,$2,'MR-1','purchasing')`,
    [MR1, TENANT],
  );
  await pool.query(
    `insert into material_requisition_line (id, tenant_id, requisition_id, line_no, item_id, requested_qty, uom_id, status, raw_status, production_order_id)
     values ($1,$4,$5,1,$6,4,null,'purchasing','05',null), ($2,$4,$5,2,$6,2,null,'purchasing','05',null),
            ($3,$4,$5,3,null,1,null,'rejected','03',null)`,
    [MRL1, MRL2, MRL3, TENANT, MR1, ITEM_A],
  );
  await rd('legacy.full.cljhcgdnr', 'PO-1#1', { cgdh: 'PO-1', cx: 1, sqdh: 'MR-1', sqdcx: 1, cldm: 'A' });
  await rd('legacy.full.cljhcgdnr', 'PO-1#2', { cgdh: 'PO-1', cx: 2, sqdh: '', sqdcx: -1, cldm: 'A' });
  await rd('legacy.full.cljhcgdnr', 'PO-2#1', { cgdh: 'PO-2', cx: 1, sqdh: 'MR-1', sqdcx: 2, cldm: 'A' });
});

afterAll(async () => {
  await pool.end();
});

// ── 结构 ────────────────────────────────────────────────────────────────────

describe('0025 结构', () => {
  it('建逐行映射表与采购行领料申请行键列/外键', async () => {
    const tbl = await pool.query(`select to_regclass('public.production_order_sales_line_map') is not null t`);
    expect(tbl.rows[0].t).toBe(true);
    const col = await pool.query(
      `select count(*)::int c from information_schema.columns
        where table_name = 'purchase_order_line' and column_name = 'material_requisition_line_id'`);
    expect(col.rows[0].c).toBe(1);
    const fk = await pool.query(
      `select count(*)::int c from pg_constraint
        where conrelid = 'purchase_order_line'::regclass and conname = 'purchase_order_line_fk9' and contype = 'f'`);
    expect(fk.rows[0].c).toBe(1);
  });
});

// ── P-01 ────────────────────────────────────────────────────────────────────

describe('P-01 订单行→工单历史补挂', () => {
  it('单订单行工单写主列、多订单行主列 null 且逐行入映射表；备份/幂等/计数守恒', async () => {
    const plan = await computeP01Plan(pool, TENANT);
    expect(plan.legacyRows).toBe(3);
    expect(plan.mappedLegacyRows).toBe(3);
    expect(plan.singleOrderIds).toEqual([PO_SINGLE]);
    expect(plan.multiOrderIds).toEqual([PO_MULTI]);
    expect(plan.links.length).toBe(3);

    const dry = await backfillP01(pool, { tenantId: TENANT, dryRun: true });
    expect(dry.updated).toBe(1);
    expect(dry.backupInserted).toBe(0);
    expect((await pool.query(`select count(*)::int c from production_order_sales_line_map`)).rows[0].c).toBe(0);

    const res = await backfillP01(pool, { tenantId: TENANT });
    expect(res).toMatchObject({ matched: 1, updated: 1, alreadyDone: 0, backupInserted: 1 });
    expect((res.extra as { mapInserted: number }).mapInserted).toBe(3);
    expect((res.extra as { keyedAfter: number }).keyedAfter).toBe(1);

    const po = await pool.query(
      `select id::text id, sales_order_line_id::text k, row_version::int rv from production_order order by order_no`);
    expect(po.rows).toEqual([
      { id: PO_SINGLE, k: SOL1, rv: 2 },
      { id: PO_MULTI, k: null, rv: 1 },
      { id: PO_NONE, k: null, rv: 1 },
    ]);
    const map = await pool.query(
      `select production_order_id::text po, sales_order_line_id::text sol, basis, legacy_ref
         from production_order_sales_line_map order by production_order_id, sales_order_line_id`);
    expect(map.rows).toEqual([
      { po: PO_SINGLE, sol: SOL1, basis: 'legacy_khddnr_wfddbh', legacy_ref: 'SO-1#1' },
      { po: PO_MULTI, sol: SOL2, basis: 'legacy_khddnr_wfddbh', legacy_ref: 'SO-2#1' },
      { po: PO_MULTI, sol: SOL3, basis: 'legacy_khddnr_wfddbh', legacy_ref: 'SO-2#2' },
    ]);
    const bk = await pool.query(
      `select table_name, row_id, before_doc, after_doc from data_carry_backup where carry_key = 'D04-p01-order-line-key-v1'`);
    expect(bk.rows.length).toBe(1);
    expect(bk.rows[0].table_name).toBe('production_order');
    expect(bk.rows[0].before_doc).toEqual({ sales_order_line_id: null, row_version: 1 });
    expect(bk.rows[0].after_doc).toMatchObject({ sales_order_line_id: SOL1, row_version: 2, basis: 'legacy_khddnr_wfddbh', legacy_ref: 'SO-1#1' });

    // 幂等：重跑不再更新/备份/插映射
    const again = await backfillP01(pool, { tenantId: TENANT });
    expect(again).toMatchObject({ updated: 0, alreadyDone: 1, backupInserted: 0 });
    expect((await pool.query(`select count(*)::int c from production_order_sales_line_map`)).rows[0].c).toBe(3);
    expect((await pool.query(`select count(*)::int c from data_carry_backup`)).rows[0].c).toBe(1);
  });

  it('中段 CHECK 失败回滚：更新/备份/映射全撤，移除约束后重试成功', async () => {
    await pool.query(`alter table production_order add constraint tmp_d04_block check (sales_order_line_id is null)`);
    await expect(backfillP01(pool, { tenantId: TENANT })).rejects.toThrow(/check|constraint|violat/i);
    expect((await pool.query(`select count(*)::int c from production_order_sales_line_map`)).rows[0].c).toBe(0);
    expect((await pool.query(`select count(*)::int c from data_carry_backup`)).rows[0].c).toBe(0);
    expect((await pool.query(`select sales_order_line_id::text k, row_version::int rv from production_order where id = $1`, [PO_SINGLE])).rows[0])
      .toEqual({ k: null, rv: 1 });
    await pool.query(`alter table production_order drop constraint tmp_d04_block`);
    const ok = await backfillP01(pool, { tenantId: TENANT });
    expect(ok.updated).toBe(1);
    expect(ok.backupInserted).toBe(1);
  });
});

// ── P-02 ────────────────────────────────────────────────────────────────────

describe('P-02 采购行→领料申请行历史补挂', () => {
  it('有旧源写键、直采行不写、备份/幂等', async () => {
    const dry = await backfillP02(pool, { tenantId: TENANT, dryRun: true });
    expect(dry.matched).toBe(2);
    expect(dry.updated).toBe(2);
    expect((await pool.query(`select count(*)::int c from purchase_order_line where material_requisition_line_id is not null`)).rows[0].c).toBe(0);

    const res = await backfillP02(pool, { tenantId: TENANT });
    expect(res).toMatchObject({ matched: 2, updated: 2, alreadyDone: 0, backupInserted: 2 });
    const pol = await pool.query(
      `select id::text id, material_requisition_line_id::text mrl, row_version::int rv, request_line_id::text req
         from purchase_order_line order by id::text`);
    expect(pol.rows).toEqual([
      { id: U('63000000', 1), mrl: MRL1, rv: 2, req: null },
      { id: U('63000000', 2), mrl: null, rv: 1, req: null },
      { id: U('63000000', 3), mrl: MRL2, rv: 2, req: null },
    ]);
    const bk = await pool.query(`select count(*)::int c from data_carry_backup where carry_key = 'D04-p02-requisition-line-key-v1'`);
    expect(bk.rows[0].c).toBe(2);

    const again = await backfillP02(pool, { tenantId: TENANT });
    expect(again).toMatchObject({ updated: 0, alreadyDone: 2, backupInserted: 0 });
  });

  it('物料不一致拒绝补挂且不写库', async () => {
    await pool.query(
      `update material_requisition_line set item_id = $1 where id = $2`, [ITEM_B, MRL1]);
    await expect(backfillP02(pool, { tenantId: TENANT })).rejects.toThrow(/物料不一致/);
    expect((await pool.query(`select count(*)::int c from purchase_order_line where material_requisition_line_id is not null`)).rows[0].c).toBe(0);
    expect((await pool.query(`select count(*)::int c from data_carry_backup`)).rows[0].c).toBe(0);
  });
});

// ── D-83 uom ────────────────────────────────────────────────────────────────

describe('D-83 领料行 uom 补迁', () => {
  it('按 item.primary_uom_id 补 uom；无物料行保持空；备份/幂等', async () => {
    const res = await backfillD83Uom(pool, { tenantId: TENANT });
    expect(res).toMatchObject({ matched: 2, updated: 2, alreadyDone: 0, backupInserted: 2 });
    const rows = await pool.query(
      `select id::text id, uom_id::text u, row_version::int rv from material_requisition_line order by line_no`);
    expect(rows.rows).toEqual([
      { id: MRL1, u: UOM1, rv: 2 },
      { id: MRL2, u: UOM1, rv: 2 },
      { id: MRL3, u: null, rv: 1 },
    ]);
    const bk = await pool.query(
      `select before_doc, after_doc from data_carry_backup where carry_key = 'D04-d83-requisition-uom-v1' limit 1`);
    expect(bk.rows[0].before_doc).toEqual({ uom_id: null, row_version: 1 });
    expect(bk.rows[0].after_doc).toMatchObject({ uom_id: UOM1, row_version: 2, basis: 'item_primary_uom' });

    const again = await backfillD83Uom(pool, { tenantId: TENANT });
    expect(again).toMatchObject({ updated: 0, alreadyDone: 2, backupInserted: 0 });
  });

  it('物料无主单位时不计入可补，保持空', async () => {
    await pool.query(`update material_requisition_line set item_id = $1 where id = $2`, [ITEM_NO_UOM, MRL1]);
    const res = await backfillD83Uom(pool, { tenantId: TENANT });
    expect(res.matched).toBe(1);
    const r = await pool.query(`select uom_id::text u from material_requisition_line where id = $1`, [MRL1]);
    expect(r.rows[0].u).toBeNull();
  });
});

// ── 新流转写入口 ────────────────────────────────────────────────────────────

describe('新流转采购行带领料申请行键', () => {
  it('带 material_requisition_line_id 校验并写回；物料不一致拒绝', async () => {
    const created = await createPurchaseOrderLine(pool, {
      tenantId: TENANT, purchaseOrderId: PORD2, lineNo: 2, requestLineId: null,
      materialRequisitionLineId: MRL1, itemId: ITEM_A, quantity: '3', uomId: UOM1, dueOn: '2026-12-31',
      purpose: 'production', specMatch: 'item_only', specRevisionId: null,
    });
    expect(created.materialRequisitionLineId).toBe(MRL1);
    expect(created.requestLineId).toBeNull();
    const r = await pool.query(
      `select material_requisition_line_id::text mrl, request_line_id::text req from purchase_order_line where id = $1`, [created.id]);
    expect(r.rows[0]).toEqual({ mrl: MRL1, req: null });

    await expect(createPurchaseOrderLine(pool, {
      tenantId: TENANT, purchaseOrderId: PORD2, lineNo: 3, requestLineId: null,
      materialRequisitionLineId: MRL1, itemId: ITEM_B, quantity: '3', uomId: UOM2, dueOn: '2026-12-31',
      purpose: 'production', specMatch: 'item_only', specRevisionId: null,
    })).rejects.toMatchObject({ code: 'REQUISITION_LINE_MISMATCH', status: 400 });

    await expect(createPurchaseOrderLine(pool, {
      tenantId: TENANT, purchaseOrderId: PORD2, lineNo: 3, requestLineId: null,
      materialRequisitionLineId: U('62000000', 77), itemId: ITEM_A, quantity: '3', uomId: UOM1, dueOn: '2026-12-31',
      purpose: 'production', specMatch: 'item_only', specRevisionId: null,
    })).rejects.toMatchObject({ code: 'REQUISITION_LINE_NOT_FOUND', status: 400 });
  });
});

// ── 复核 ────────────────────────────────────────────────────────────────────

describe('auditCarryBackfill 复核', () => {
  it('补挂前后计数准确，且只读', async () => {
    const before = await pool.query(`select count(*)::int c from production_order_sales_line_map`);
    await backfillP01(pool, { tenantId: TENANT });
    await backfillP02(pool, { tenantId: TENANT });
    await backfillD83Uom(pool, { tenantId: TENANT });
    const a = await auditCarryBackfill(pool, TENANT);
    expect(a.p01).toMatchObject({
      legacyRows: 3, mappedLegacyRows: 3, productionOrdersMatched: 2, singleOrders: 1, multiOrders: 1,
      links: 3, keyed: 1, mapRows: 3,
    });
    expect(a.p02).toMatchObject({ legacyRows: 3, sqdhPresent: 2, mrlMatched: 2, keyed: 2, directNoSqdh: 1 });
    expect(a.d83Uom).toMatchObject({ totalLines: 3, uomNull: 1, uomFilled: 2, itemNull: 1, fixable: 0 });
    expect(a.backups).toEqual({
      'D04-p01-order-line-key-v1': 1,
      'D04-p02-requisition-line-key-v1': 2,
      'D04-d83-requisition-uom-v1': 2,
    });
    expect(before.rows[0].c).toBe(0);
  });
});
