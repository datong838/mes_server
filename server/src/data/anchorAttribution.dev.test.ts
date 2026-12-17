/**
 * anchorAttribution.dev.test.ts —— D02 锚点工时与收货补挂（真库 PG，无 mock）
 *
 * 覆盖：
 *   ① planned 收货核对：只有「老库 cgdh 唯一指向 + 采购行存在 + 物料一致 + 数量与老库一致」才进补挂；
 *      无 cgdh / 无老库行 / 无采购单 / 无采购行 / 物料不一致 / 数量不一致 / 非法 cgdh 全进欠账清单；
 *   ② 补挂：预演不落库；正式补挂写 data_carry_backup 原值/目标值，只改有据行，
 *      计数守恒（缺口 −N、已挂 +N），无据行与 unplanned 行一字不动；重跑幂等；
 *   ③ 中段故障整体回滚（备份与更新都不留）；
 *   ④ 锚点只读登记：锚点工单/空壳工单/锚点销售订单/悬空 legacy_anchor/零工时口径计数准确，且审计不写任何表。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。本文件在测试库自建最小夹具表（仅测试库）。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import {
  auditAnchorAttribution,
  backfillPlannedReceiptLinks,
  computePlannedReceiptLinkPlan,
  RECEIPT_LINK_CARRY_KEY,
} from './anchorAttribution.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '99999999-eeee-4eee-8eee-999999999999';

const DDL_0023 = readFileSync(
  new URL('../../db/migrations/0023_d01_data_carry_backup.sql', import.meta.url),
  'utf8',
);

let pool: Pool;

const U = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PO1 = U('31000000', 1);
const PO2 = U('31000000', 2);
const POL1 = U('32000000', 1);
const POL2 = U('32000000', 2);
const POL3 = U('32000000', 3);
const ITEM_A = U('33000000', 1);
const ITEM_B = U('33000000', 2);
const ITEM_C = U('33000000', 3);
const RECEIPT_P1 = U('34000000', 1);
const RECEIPT_P2 = U('34000000', 2);
const RECEIPT_U1 = U('34000000', 3);

const LINE_IDS = Array.from({ length: 12 }, (_, i) => U('35000000', i + 1));

const EMP1 = U('36000000', 1);
const EMP2 = U('36000000', 2);
const ANCHOR_ORDER = U('37000000', 1);
const EMPTY_ORDER = U('37000000', 2);
const ANCHOR_WO = U('38100000', 1);
const ANCHOR_SO = U('39000000', 1);
const SUBJ_OK = U('40000000', 1);
const SUBJ_BAD = U('40000000', 2);
const UA_ID = U('41000000', 1);

async function seedLine(n: number, opts: {
  receiptId: string;
  receiptNo?: string;
  ref: string;
  polId?: string | null;
  qty?: number;
  rowVersion?: number;
}) {
  await pool.query(
    `insert into goods_receipt_line (id, tenant_id, receipt_id, line_no, purchase_order_line_id,
       received_qty, item_id, supplier_delivery_ref, updated_at, row_version)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      LINE_IDS[n - 1], TENANT, opts.receiptId, n, opts.polId ?? null,
      opts.qty ?? 10, ITEM_A, opts.ref, opts.rowVersion && opts.rowVersion > 1 ? new Date() : new Date('2026-01-01T00:00:00Z'),
      opts.rowVersion ?? 1,
    ],
  );
}

async function seedLegacy(key: string, doc: Record<string, unknown>) {
  await pool.query(
    `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
     values ($1, 'legacy.full.clrkdnr', $2, $3::jsonb, 1, now(), now())`,
    [TENANT, key, JSON.stringify(doc)],
  );
}

async function seedFixtures() {
  // 采购单与采购行：PO-001 行1 ITEM-A×10、行2 ITEM-B×20；PO-002 行2 ITEM-C×45
  await pool.query(`insert into item (id, tenant_id, code) values ($1,$2,'050001'),($3,$2,'050002'),($4,$2,'050003')`,
    [ITEM_A, TENANT, ITEM_B, ITEM_C]);
  await pool.query(`insert into purchase_order (id, tenant_id, order_no) values ($1,$2,'2025010001'),($3,$2,'2025010002')`,
    [PO1, TENANT, PO2]);
  await pool.query(
    `insert into purchase_order_line (id, tenant_id, purchase_order_id, line_no, item_id, quantity)
     values ($1,$2,$3,1,$4,10),($5,$2,$3,2,$6,20),($7,$2,$8,2,$9,45)`,
    [POL1, TENANT, PO1, ITEM_A, POL2, ITEM_B, POL3, PO2, ITEM_C],
  );

  // 收货单：2 张 planned + 1 张带暂收例外的 unplanned
  await pool.query(
    `insert into goods_receipt (id, tenant_id, receipt_no, receipt_mode, exception_permission_id)
     values ($1,$2,'RK-P1','planned',null),($3,$2,'RK-P2','planned',null),($4,$2,'RK-U1','unplanned',$5)`,
    [RECEIPT_P1, TENANT, RECEIPT_P2, RECEIPT_U1, U('42000000', 1)],
  );

  // 老库入库明细（clrkdnr）
  await seedLegacy('2025010001#1', { cgdh: '<2025010001#10=1>', cldm: '050001', sl: 10, rkdh: '2025010001', cx: 1 });
  await seedLegacy('2025010001#2', { cgdh: '<2025010001#20=2>', cldm: '050002', sl: 20, rkdh: '2025010001', cx: 2 });
  await seedLegacy('2025010001#3', { cgdh: null, cldm: '050001', sl: 10, rkdh: '2025010001', cx: 3 });
  await seedLegacy('2025010001#4', { cgdh: '<2025019999#10=1>', cldm: '050001', sl: 10, rkdh: '2025010001', cx: 4 });
  await seedLegacy('2025010001#5', { cgdh: '<2025010001#10=9>', cldm: '050001', sl: 10, rkdh: '2025010001', cx: 5 });
  await seedLegacy('2025010001#6', { cgdh: '<2025010001#10=1>', cldm: '050002', sl: 10, rkdh: '2025010001', cx: 6 });
  await seedLegacy('2025010001#7', { cgdh: '<2025010001#99=1>', cldm: '050001', sl: 5, rkdh: '2025010001', cx: 7 });
  // #8 无老库行；#9 ref 非 LEGACY:clrkdnr 前缀
  await seedLegacy('2025010001#12', { cgdh: '<2025010002#50=2>', cldm: '050003', sl: 50, rkdh: '2025010001', cx: 12 });
  await seedLegacy('2025010001#10', { cgdh: '<2025010001#20=2>', cldm: '050002', sl: 20, rkdh: '2025010001', cx: 10 });

  // 11 条 planned 行（1 条已挂）+ 1 条 unplanned 缺来源带例外
  await seedLine(1, { receiptId: RECEIPT_P1, ref: 'LEGACY:clrkdnr:2025010001#1' });
  await seedLine(2, { receiptId: RECEIPT_P1, ref: 'LEGACY:clrkdnr:2025010001#2' });
  await seedLine(3, { receiptId: RECEIPT_P1, ref: 'LEGACY:clrkdnr:2025010001#3' });
  await seedLine(4, { receiptId: RECEIPT_P1, ref: 'LEGACY:clrkdnr:2025010001#4' });
  await seedLine(5, { receiptId: RECEIPT_P2, ref: 'LEGACY:clrkdnr:2025010001#5' });
  await seedLine(6, { receiptId: RECEIPT_P2, ref: 'LEGACY:clrkdnr:2025010001#6' });
  await seedLine(7, { receiptId: RECEIPT_P2, ref: 'LEGACY:clrkdnr:2025010001#7' });
  await seedLine(8, { receiptId: RECEIPT_P2, ref: 'LEGACY:clrkdnr:2025010001#8' });
  await seedLine(9, { receiptId: RECEIPT_P2, ref: 'NOT-LEGACY-REF' });
  await seedLine(10, { receiptId: RECEIPT_P2, ref: 'LEGACY:clrkdnr:2025010001#10', polId: POL2 });
  await seedLine(12, { receiptId: RECEIPT_P2, ref: 'LEGACY:clrkdnr:2025010001#12', qty: 50 });
  await pool.query(
    `insert into goods_receipt_line (id, tenant_id, receipt_id, line_no, purchase_order_line_id,
       received_qty, item_id, supplier_delivery_ref, updated_at, row_version)
     values ($1,$2,$3,1,null,5,$4,'LEGACY:clrkdnr:2025010001#99',now(),1)`,
    [LINE_IDS[10], TENANT, RECEIPT_U1, ITEM_A],
  );
}

async function seedAnchors() {
  await pool.query(
    `insert into production_order (id, tenant_id, order_no, status, planned_qty)
     values ($1,$2,'LEGACY_DEFAULT_production_order','draft',0),($3,$2,'2025041138R4','draft',0)`,
    [ANCHOR_ORDER, TENANT, EMPTY_ORDER],
  );
  await pool.query(
    `insert into work_operation (id, tenant_id, production_order_id, sequence_no)
     values ($1,$2,$3,1)`,
    [ANCHOR_WO, TENANT, ANCHOR_ORDER],
  );
  await pool.query(
    `insert into production_report (id, tenant_id, report_no, work_operation_id, origin_system)
     values ($1,$2,'1',$5,'1'),($3,$2,'2',$5,'2'),($4,$2,'LEGACY_DEFAULT_production_report',$5,'LEGACY_DEFAULT_production_report')`,
    [U('43000000', 1), TENANT, U('43000000', 2), U('43000000', 3), ANCHOR_WO],
  );
  const repDefault = U('43000000', 3);
  await pool.query(
    `insert into labor_entry (id, tenant_id, report_id, employee_id, starts_at)
     values ($1,$2,$4,$5,'2024-08-10 16:00:00+08'),($3,$2,$4,$6,'2026-11-26 02:00:00+08')`,
    [U('44000000', 1), TENANT, U('44000000', 2), repDefault, EMP1, EMP2],
  );
  await pool.query(
    `insert into labor_entry_data (id, tenant_id, actual_minutes)
     values ($1,$2,60),($3,$2,90)`,
    [U('44000000', 1), TENANT, U('44000000', 2)],
  );

  await pool.query(
    `insert into sales_order (id, tenant_id, order_no, status) values ($1,$2,'LEGACY_DEFAULT_sales_order','draft')`,
    [ANCHOR_SO, TENANT],
  );
  const sol1 = U('45000000', 1);
  const sol2 = U('45000000', 2);
  await pool.query(
    `insert into sales_order_line (id, tenant_id, order_id, ordered_qty) values ($1,$2,$4,0),($3,$2,$4,0)`,
    [sol1, TENANT, sol2, ANCHOR_SO],
  );
  await pool.query(
    `insert into delivery_line (id, tenant_id, delivery_id, sales_order_line_id, quantity)
     values ($1,$2,$4,$5,10),($3,$2,$4,$6,5)`,
    [U('46000000', 1), TENANT, U('46000000', 2), U('47000000', 1), sol1, sol2],
  );

  await pool.query(
    `insert into user_account (id) values ($1)`, [UA_ID],
  );
  await pool.query(
    `insert into business_subject (id, tenant_id, subject_kind, object_id)
     values ($1,$3,'legacy_anchor',$4),($2,$3,'legacy_anchor',$5)`,
    [SUBJ_OK, SUBJ_BAD, TENANT, UA_ID, U('41000000', 2)],
  );
  await pool.query(
    `insert into business_state_event (id, subject_id) values ($1,$2)`,
    [U('48000000', 1), SUBJ_OK],
  );

  // 零工时口径：3 条老库 produceWorkers，新库 labor_entry_data 仅 2 条（外加 1 条 0 工时样本）
  for (let i = 1; i <= 3; i += 1) {
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1,'legacy.full.produceWorkers',$2,'{}'::jsonb,1,now(),now())`,
      [TENANT, `W#${i}`],
    );
  }
}

beforeAll(async () => {
  pool = new Pool({ connectionString: DB });
  await pool.query(`
    drop table if exists goods_receipt_line cascade;
    drop table if exists goods_receipt cascade;
    drop table if exists purchase_order_line cascade;
    drop table if exists purchase_order cascade;
    drop table if exists item cascade;
    drop table if exists production_order cascade;
    drop table if exists work_operation cascade;
    drop table if exists production_report cascade;
    drop table if exists labor_entry cascade;
    drop table if exists labor_entry_data cascade;
    drop table if exists sales_order cascade;
    drop table if exists sales_order_line cascade;
    drop table if exists delivery_line cascade;
    drop table if exists business_subject cascade;
    drop table if exists business_state_event cascade;
    drop table if exists user_account cascade;
    create table goods_receipt (
      id uuid primary key,
      tenant_id uuid not null,
      receipt_no varchar(64) not null,
      receipt_mode varchar(16) not null,
      exception_permission_id uuid
    );
    create table goods_receipt_line (
      id uuid primary key,
      tenant_id uuid not null,
      receipt_id uuid not null,
      line_no integer not null,
      purchase_order_line_id uuid,
      received_qty numeric(20,6) not null,
      item_id uuid not null,
      supplier_delivery_ref text not null,
      updated_at timestamptz not null default now(),
      row_version bigint not null default 1
    );
    create table purchase_order (
      id uuid primary key,
      tenant_id uuid not null,
      order_no varchar(64) not null
    );
    create table purchase_order_line (
      id uuid primary key,
      tenant_id uuid not null,
      purchase_order_id uuid not null,
      line_no integer not null,
      item_id uuid not null,
      quantity numeric(20,6) not null
    );
    create table item (
      id uuid primary key,
      tenant_id uuid not null,
      code varchar(64) not null
    );
    create table production_order (
      id uuid primary key,
      tenant_id uuid not null,
      order_no varchar(64) not null,
      status varchar(32) not null,
      planned_qty numeric(20,6) not null
    );
    create table work_operation (
      id uuid primary key,
      tenant_id uuid not null,
      production_order_id uuid not null,
      sequence_no integer not null
    );
    create table production_report (
      id uuid primary key,
      tenant_id uuid not null,
      report_no varchar(64) not null,
      work_operation_id uuid not null,
      origin_system varchar(64)
    );
    create table labor_entry (
      id uuid primary key,
      tenant_id uuid not null,
      report_id uuid not null,
      employee_id uuid not null,
      starts_at timestamptz not null
    );
    create table labor_entry_data (
      id uuid primary key,
      tenant_id uuid not null,
      actual_minutes numeric
    );
    create table sales_order (
      id uuid primary key,
      tenant_id uuid not null,
      order_no varchar(64) not null,
      status varchar(32) not null
    );
    create table sales_order_line (
      id uuid primary key,
      tenant_id uuid not null,
      order_id uuid not null,
      ordered_qty numeric(20,6) not null
    );
    create table delivery_line (
      id uuid primary key,
      tenant_id uuid not null,
      delivery_id uuid not null,
      sales_order_line_id uuid not null,
      quantity numeric(20,6) not null
    );
    create table business_subject (
      id uuid primary key,
      tenant_id uuid not null,
      subject_kind varchar(64) not null,
      object_id uuid
    );
    create table business_state_event (
      id uuid primary key,
      subject_id uuid not null
    );
    create table user_account (
      id uuid primary key
    );
  `);
  await pool.query(DDL_0023);
  await pool.query(
    `insert into tenant (id, code, name) values ($1, 'D02TEST', 'D02 测试租户') on conflict (id) do nothing`,
    [TENANT],
  );
  await pool.query(
    `insert into auth.tenant (tenant_id, name) values ($1, 'D02 测试租户') on conflict (tenant_id) do nothing`,
    [TENANT],
  );
});

beforeEach(async () => {
  await pool.query(`delete from records_data where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from data_carry_backup where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from goods_receipt_line where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from goods_receipt where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from purchase_order_line where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from purchase_order where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from item where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from labor_entry_data where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from labor_entry where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from production_report where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from work_operation where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from production_order where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from delivery_line where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from sales_order_line where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from sales_order where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from business_state_event where id = $1`, [U('48000000', 1)]);
  await pool.query(`delete from business_subject where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from user_account where id = $1`, [UA_ID]);
  await seedFixtures();
});

afterAll(async () => {
  await pool.end();
});

describe('D02 planned 收货补挂', () => {
  it('按老库 cgdh 唯一指向核对：有据 matched、无据进欠账清单、unplanned 单列', async () => {
    const plan = await computePlannedReceiptLinkPlan(pool, TENANT);
    expect(plan.plannedTotal).toBe(11);
    expect(plan.plannedLinked).toBe(1);
    expect(plan.plannedMissing).toBe(10);
    expect(plan.unplannedMissing).toBe(1);
    expect(plan.unplannedWithException).toBe(1);
    expect(plan.matched).toHaveLength(3);
    expect(plan.matched.map((m) => m.receiptLineId).sort()).toEqual(
      [LINE_IDS[0], LINE_IDS[1], LINE_IDS[11]].sort(),
    );
    const m1 = plan.matched.find((m) => m.receiptLineId === LINE_IDS[0])!;
    expect(m1.purchaseOrderLineId).toBe(POL1);
    expect(m1.orderNo).toBe('2025010001');
    expect(m1.lineNo).toBe(1);
    expect(m1.qtyDiffers).toBe(false);
    const m12 = plan.matched.find((m) => m.receiptLineId === LINE_IDS[11])!;
    expect(m12.purchaseOrderLineId).toBe(POL3);
    expect(m12.legacyQty).toBe('50');
    expect(m12.newPoLineQty).toBe('45.000000');
    expect(m12.qtyDiffers).toBe(true);

    const byLine = new Map(plan.unmatched.map((u) => [u.receiptLineId, u.reason]));
    expect(byLine.get(LINE_IDS[2])).toBe('no_cgdh');
    expect(byLine.get(LINE_IDS[3])).toBe('no_po');
    expect(byLine.get(LINE_IDS[4])).toBe('no_line');
    expect(byLine.get(LINE_IDS[5])).toBe('item_diff');
    expect(byLine.get(LINE_IDS[6])).toBe('qty_ref_diff');
    expect(byLine.get(LINE_IDS[7])).toBe('no_legacy_doc');
    expect(byLine.get(LINE_IDS[8])).toBe('no_legacy_ref');
    expect(plan.reasonCounts).toEqual({
      no_cgdh: 1, no_po: 1, no_line: 1, item_diff: 1, qty_ref_diff: 1, no_legacy_doc: 1, no_legacy_ref: 1,
    });
  });

  it('预演不落库，正式补挂只改有据行并写备份，计数守恒', async () => {
    const dry = await backfillPlannedReceiptLinks(pool, { tenantId: TENANT, dryRun: true });
    expect(dry.matched).toBe(3);
    expect(dry.updated).toBe(0);
    expect(dry.backedUp).toBe(0);
    expect(dry.plannedMissingAfter).toBe(10);
    const stillNull = await pool.query<{ c: string }>(
      `select count(*)::text c from goods_receipt_line where tenant_id = $1 and purchase_order_line_id is null`,
      [TENANT],
    );
    expect(Number(stillNull.rows[0]?.c)).toBe(11);

    const res = await backfillPlannedReceiptLinks(pool, { tenantId: TENANT });
    expect(res.plannedMissingBefore).toBe(10);
    expect(res.matched).toBe(3);
    expect(res.updated).toBe(3);
    expect(res.backedUp).toBe(3);
    expect(res.plannedMissingAfter).toBe(7);
    expect(res.plannedLinkedBefore).toBe(1);
    expect(res.plannedLinkedAfter).toBe(4);
    expect(res.qtyDiffersFromPoLine).toBe(1);
    expect(res.unplannedMissing).toBe(1);

    const rows = await pool.query<{ id: string; pol: string | null; rv: string }>(
      `select id::text id, purchase_order_line_id::text pol, row_version::text rv
         from goods_receipt_line where tenant_id = $1 order by id`,
      [TENANT],
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r]));
    expect(byId.get(LINE_IDS[0])?.pol).toBe(POL1);
    expect(byId.get(LINE_IDS[0])?.rv).toBe('2');
    expect(byId.get(LINE_IDS[1])?.pol).toBe(POL2);
    expect(byId.get(LINE_IDS[11])?.pol).toBe(POL3);

    // 无据行与 unplanned 行：仍为空、row_version 不变
    for (const idx of [2, 3, 4, 5, 6, 7, 8, 10]) {
      const r = byId.get(LINE_IDS[idx]);
      expect(r?.pol).toBeNull();
      expect(r?.rv).toBe('1');
    }

    const backups = await pool.query<{ row_id: string; before_doc: Record<string, unknown>; after_doc: Record<string, unknown> }>(
      `select row_id, before_doc, after_doc from data_carry_backup
        where tenant_id = $1 and carry_key = $2 and table_name = 'goods_receipt_line' order by row_id`,
      [TENANT, RECEIPT_LINK_CARRY_KEY],
    );
    expect(backups.rows).toHaveLength(3);
    const b0 = backups.rows.find((b) => b.row_id === LINE_IDS[0])!;
    expect(b0.before_doc).toMatchObject({ purchase_order_line_id: null, legacy_ref: 'LEGACY:clrkdnr:2025010001#1' });
    expect(b0.after_doc).toMatchObject({ purchase_order_line_id: POL1, order_no: '2025010001', line_no: 1 });
  });

  it('重跑幂等：第二次补挂 0 行、0 备份，缺口不再变化', async () => {
    await backfillPlannedReceiptLinks(pool, { tenantId: TENANT });
    const second = await backfillPlannedReceiptLinks(pool, { tenantId: TENANT });
    expect(second.matched).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.backedUp).toBe(0);
    expect(second.plannedMissingBefore).toBe(7);
    expect(second.plannedMissingAfter).toBe(7);
    const b = await pool.query<{ c: string }>(
      `select count(*)::text c from data_carry_backup where tenant_id = $1 and carry_key = $2`,
      [TENANT, RECEIPT_LINK_CARRY_KEY],
    );
    expect(Number(b.rows[0]?.c)).toBe(3);
  });

  it('中段故障整体回滚：备份与更新都不留，恢复后重试成功', async () => {
    await pool.query(
      `alter table goods_receipt_line drop constraint if exists tmp_d02_fail;
       alter table goods_receipt_line add constraint tmp_d02_fail
         check (purchase_order_line_id <> '${POL2}') not valid`,
    );
    await expect(backfillPlannedReceiptLinks(pool, { tenantId: TENANT })).rejects.toThrow();
    const nulls = await pool.query<{ c: string }>(
      `select count(*)::text c from goods_receipt_line where tenant_id = $1 and purchase_order_line_id is null`,
      [TENANT],
    );
    expect(Number(nulls.rows[0]?.c)).toBe(11);
    const backups = await pool.query<{ c: string }>(
      `select count(*)::text c from data_carry_backup where tenant_id = $1 and carry_key = $2`,
      [TENANT, RECEIPT_LINK_CARRY_KEY],
    );
    expect(Number(backups.rows[0]?.c)).toBe(0);
    const rv = await pool.query<{ c: string }>(
      `select count(*)::text c from goods_receipt_line where tenant_id = $1 and row_version <> 1`,
      [TENANT],
    );
    expect(Number(rv.rows[0]?.c)).toBe(0);

    await pool.query(`alter table goods_receipt_line drop constraint tmp_d02_fail`);
    const ok = await backfillPlannedReceiptLinks(pool, { tenantId: TENANT });
    expect(ok.updated).toBe(3);
    expect(ok.plannedMissingAfter).toBe(7);
  });
});

describe('D02 锚点只读登记', () => {
  it('锚点工单/空壳工单/锚点销售订单/悬空主体/零工时口径计数准确', async () => {
    await seedAnchors();
    const a = await auditAnchorAttribution(pool, TENANT);
    expect(a.productionAnchor).toMatchObject({
      orderNo: 'LEGACY_DEFAULT_production_order',
      found: true,
      status: 'draft',
      plannedQty: '0.000000',
      workOperations: 1,
      reports: 3,
      numericShellReports: 2,
      reportsWithLabor: 1,
      reportsZeroLaborOther: 0,
      laborEntries: 2,
      employees: 2,
      totalMinutes: '150',
      totalHours: 2.5,
      zeroMinuteRows: 0,
      nullMinuteRows: 0,
    });
    expect(a.productionAnchor.minStartsAt).toContain('2024-08-10');
    expect(a.productionAnchor.maxStartsAt).toContain('2026-11-26');

    expect(a.emptyOrder).toMatchObject({
      orderNo: '2025041138R4', found: true, status: 'draft', workOperations: 0, reports: 0,
    });
    expect(a.salesAnchor).toMatchObject({
      orderNo: 'LEGACY_DEFAULT_sales_order',
      found: true,
      lines: 2,
      zeroOrderedQtyLines: 2,
      deliveryLines: 2,
      deliveries: 1,
      deliveryQty: '15.000000',
    });
    expect(a.legacyAnchors.total).toBe(2);
    expect(a.legacyAnchors.resolvable).toEqual([{ subjectId: SUBJ_OK, objectId: UA_ID, target: 'user_account' }]);
    expect(a.legacyAnchors.dangling).toEqual([{ subjectId: SUBJ_BAD, objectId: U('41000000', 2) }]);
    expect(a.legacyAnchors.events).toBe(1);
    expect(a.zeroHourRows).toMatchObject({
      legacyProduceWorkers: 3,
      laborEntryData: 2,
      diff: 1,
      zeroMinuteInData: 0,
    });
    for (const d of [a.productionAnchor.disposition, a.emptyOrder.disposition, a.salesAnchor.disposition, a.legacyAnchors.disposition]) {
      expect(d).toContain('只读登记');
    }
  });

  it('审计与收货补挂都不改锚点表任何行', async () => {
    await seedAnchors();
    const snapshot = async () => {
      const r = await pool.query<{ t: string; c: string; rv: string }>(`
        select 'production_order' t, count(*)::text c, coalesce(sum(row_version),0)::text rv from (select 1 row_version from production_order where tenant_id=$1) x
        union all select 'production_report', count(*)::text, '' from production_report where tenant_id=$1
        union all select 'labor_entry', count(*)::text, '' from labor_entry where tenant_id=$1
        union all select 'labor_entry_data', count(*)::text, coalesce(sum(actual_minutes),0)::text from labor_entry_data where tenant_id=$1
        union all select 'sales_order_line', count(*)::text, coalesce(sum(ordered_qty),0)::text from sales_order_line where tenant_id=$1
        union all select 'business_subject', count(*)::text, '' from business_subject where tenant_id=$1
      `, [TENANT]);
      return r.rows;
    };
    const before = await snapshot();
    await auditAnchorAttribution(pool, TENANT);
    await backfillPlannedReceiptLinks(pool, { tenantId: TENANT });
    const after = await snapshot();
    expect(after).toEqual(before);
    const links = await pool.query<{ c: string }>(
      `select count(*)::text c from goods_receipt_line where tenant_id = $1 and purchase_order_line_id is not null`,
      [TENANT],
    );
    expect(Number(links.rows[0]?.c)).toBe(4);
  });
});
