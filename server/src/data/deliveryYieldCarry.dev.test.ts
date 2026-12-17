/**
 * deliveryYieldCarry.dev.test.ts —— D01 交付与良率数据承接（真库 PG，无 mock）
 *
 * 覆盖：
 *   ① 良率承接：只写 wlmz.qcRate 非零有效值；0/NULL/非法/重复冲突不写默认；
 *      预演不落库、正式承接后重跑幂等（不涨 row_version）、既有人工标准不覆盖；
 *   ② 采购行价格回填（D-85）：只回填各行唯一修订且 confirmed 的行；
 *      pending 修订保持空；备份原值/目标值；复核前后计数；重跑幂等；异常整体回滚；
 *   ③ 分批交付两层只读审计：头部并集/缺号、行按（单号+数量）匹配差异、xsfhdFlow 未承接计数；
 *      审计不修改 delivery/delivery_line 任何字段。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。本文件在测试库自建最小夹具表（仅测试库）。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import {
  auditDeliveryCarry,
  backfillPurchaseLinePrices,
  carryYieldStandards,
  PURCHASE_CARRY_KEY,
  YIELD_CARRY_NOTE_PREFIX,
} from './deliveryYieldCarry.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '99999999-dddd-4ddd-8ddd-999999999999';
const CARRY_DATE = '2026-12-17';

const DDL_0023 = readFileSync(
  new URL('../../db/migrations/0023_d01_data_carry_backup.sql', import.meta.url),
  'utf8',
);

let pool: Pool;

const L = (n: string) => `11000000-0000-4000-8000-00000000000${n}`;
const R = (n: string) => `22000000-0000-4000-8000-00000000000${n}`;

async function seedWlmz(rows: Array<{ key: string; qc: unknown; name?: string; wlxh?: string | null }>) {
  for (const r of rows) {
    const doc = {
      wlxh: r.wlxh === undefined ? r.key : r.wlxh,
      wlmc: r.name ?? '物料',
      qcRate: r.qc,
    };
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1, 'legacy.full.wlmz', $2, $3::jsonb, 1, now(), now())`,
      [TENANT, r.key, JSON.stringify(doc)],
    );
  }
}

beforeAll(async () => {
  pool = new Pool({ connectionString: DB });
  await pool.query(`
    drop table if exists delivery_line cascade;
    drop table if exists delivery cascade;
    drop table if exists purchase_commercial_revision cascade;
    drop table if exists purchase_order_line cascade;
    drop table if exists product_yield_standard cascade;
    drop table if exists data_carry_backup cascade;
    create table product_yield_standard (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      product_code varchar(64) not null,
      standard_rate numeric(6,3) not null check (standard_rate > 0 and standard_rate <= 100),
      tolerance_pp numeric(6,3),
      effective_from date not null,
      status varchar(16) not null default 'active',
      note varchar(200),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      row_version bigint not null default 1,
      unique (tenant_id, product_code, effective_from)
    );
    create table purchase_order_line (
      id uuid primary key,
      tenant_id uuid not null,
      price_state varchar(16) not null,
      unit_price numeric(20,4),
      tax_rate numeric(12,6),
      current_commercial_revision_id uuid,
      row_version bigint not null default 1,
      updated_at timestamptz not null default now(),
      check (
        (price_state = 'pending' and unit_price is null and tax_rate is null)
        or (price_state = 'confirmed' and unit_price is not null and unit_price >= 0
            and tax_rate is not null and tax_rate >= 0 and tax_rate <= 1)
      )
    );
    create table purchase_commercial_revision (
      id uuid primary key,
      tenant_id uuid not null,
      purchase_order_line_id uuid not null,
      price_state varchar(16) not null,
      unit_price numeric(20,4),
      tax_rate numeric(12,6)
    );
    create table delivery (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      delivery_no varchar(64) not null,
      shipment_kind varchar(16) not null default 'notice',
      status varchar(16) not null default 'draft'
    );
    create table delivery_line (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      delivery_id uuid not null,
      quantity numeric(20,6)
    );
  `);
  await pool.query(DDL_0023);
  await pool.query(
    `insert into tenant (id, code, name) values ($1, 'D01TEST', 'D01 测试租户') on conflict (id) do nothing`,
    [TENANT],
  );
  await pool.query(
    `insert into auth.tenant (tenant_id, name) values ($1, 'D01 测试租户') on conflict (tenant_id) do nothing`,
    [TENANT],
  );
});

beforeEach(async () => {
  await pool.query(`delete from records_data where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from product_yield_standard where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from purchase_order_line where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from purchase_commercial_revision where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from data_carry_backup where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from delivery_line where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from delivery where tenant_id = $1`, [TENANT]);
});

afterAll(async () => {
  await pool.query(`delete from records_data where tenant_id = $1`, [TENANT]);
  await pool.end();
});

describe('D15 良率承接 product_yield_standard', () => {
  it('只承接非零有效值，0/NULL/非法/重复冲突不补默认；预演不落库', async () => {
    await seedWlmz([
      { key: 'W-A', qc: 90, name: '高值' },
      { key: 'W-B', qc: 66.57, name: '小数' },
      { key: 'W-H', qc: 95, name: '边界' },
      { key: 'W-Z', qc: 0, name: '零代表100%' },
      { key: 'W-N', qc: null, name: '空' },
      { key: 'W-X', qc: 150, name: '越界' },
      { key: 'W-S', qc: 'abc', name: '非数字' },
      { key: 'W-D1', qc: 90, name: '重复1' },
      { key: 'W-D2', qc: 95, name: '重复2', wlxh: 'W-D1' },
    ]);
    // 人工维护的同日标准：承接不得覆盖
    await pool.query(
      `insert into product_yield_standard (tenant_id, product_code, standard_rate, effective_from, note)
       values ($1, 'W-M', 98, $2::date, '工艺人工维护')`,
      [TENANT, CARRY_DATE],
    );
    await seedWlmz([{ key: 'W-M', qc: 90 }]);

    const dry = await carryYieldStandards(pool, { tenantId: TENANT, carryDate: CARRY_DATE, dryRun: true });
    expect(dry.sourceRows).toBe(10);
    expect(dry.skippedZero).toBe(1);
    expect(dry.skippedNull).toBe(1);
    expect(dry.invalid).toBe(2);
    expect(dry.duplicateCodes).toBe(1);
    expect(dry.candidates).toBe(4); // W-A W-B W-H W-M
    expect(dry.toInsert).toBe(3);
    expect(dry.toUpdate).toBe(0);
    expect(dry.conflicts).toBe(1); // W-M 人工标准不覆盖
    expect(dry.inserted).toBe(0);
    expect(dry.totalInTableAfter).toBe(4);

    const rowsAfterDry = await pool.query(`select count(*)::int c from product_yield_standard where tenant_id=$1`, [TENANT]);
    expect(rowsAfterDry.rows[0].c).toBe(1);

    const run = await carryYieldStandards(pool, { tenantId: TENANT, carryDate: CARRY_DATE });
    expect(run.inserted).toBe(3);
    expect(run.updated).toBe(0);
    expect(run.conflicts).toBe(1);
    expect(run.totalInTableAfter).toBe(4);

    const rows = await pool.query(
      `select product_code, standard_rate::text rate, tolerance_pp, effective_from::text ef, note, row_version::int rv, status
         from product_yield_standard where tenant_id=$1 order by product_code`, [TENANT]);
    const map = new Map(rows.rows.map((r) => [r.product_code, r]));
    expect(map.get('W-A')?.rate).toBe('90.000');
    expect(map.get('W-B')?.rate).toBe('66.570');
    expect(map.get('W-H')?.rate).toBe('95.000');
    expect(map.get('W-A')?.tolerance_pp).toBeNull();
    expect(map.get('W-A')?.ef).toBe(CARRY_DATE);
    expect(map.get('W-A')?.status).toBe('active');
    expect(String(map.get('W-A')?.note)).toContain(YIELD_CARRY_NOTE_PREFIX);
    expect(map.get('W-Z')).toBeUndefined();
    expect(map.get('W-N')).toBeUndefined();
    expect(map.get('W-X')).toBeUndefined();
    expect(map.get('W-D1')).toBeUndefined();
    expect(map.get('W-M')?.rate).toBe('98.000');
    expect(map.get('W-M')?.note).toBe('工艺人工维护');
    expect(map.get('W-M')?.rv).toBe(1);
  });

  it('重跑幂等：不新增行、不涨 row_version', async () => {
    await seedWlmz([{ key: 'W-A', qc: 90 }, { key: 'W-B', qc: 87 }]);
    const first = await carryYieldStandards(pool, { tenantId: TENANT, carryDate: CARRY_DATE });
    expect(first.inserted).toBe(2);
    const snapshot = await pool.query(
      `select product_code, standard_rate::text rate, row_version::int rv, updated_at from product_yield_standard
        where tenant_id=$1 order by product_code`, [TENANT]);
    const second = await carryYieldStandards(pool, { tenantId: TENANT, carryDate: CARRY_DATE });
    expect(second.inserted).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(2);
    expect(second.totalInTableAfter).toBe(2);
    const again = await pool.query(
      `select product_code, standard_rate::text rate, row_version::int rv, updated_at from product_yield_standard
        where tenant_id=$1 order by product_code`, [TENANT]);
    expect(again.rows).toEqual(snapshot.rows);
  });
});

async function seedPurchaseLine(id: string, state: 'pending' | 'confirmed', price: number | null, tax: number | null) {
  await pool.query(
    `insert into purchase_order_line (id, tenant_id, price_state, unit_price, tax_rate)
     values ($1, $2, $3, $4, $5)`,
    [id, TENANT, state, price, tax],
  );
}
async function seedRev(revId: string, lineId: string, state: string, price: number | null, tax: number | null) {
  await pool.query(
    `insert into purchase_commercial_revision (id, tenant_id, purchase_order_line_id, price_state, unit_price, tax_rate)
     values ($1, $2, $3, $4, $5, $6)`,
    [revId, TENANT, lineId, state, price, tax],
  );
}

describe('D85 采购行价格回填', () => {
  it('预演不落库；只回填唯一 confirmed 修订；pending 保持空；备份原值；重跑幂等', async () => {
    await seedPurchaseLine(L('1'), 'pending', null, null);
    await seedRev(R('1'), L('1'), 'confirmed', 2.147, 0.13);

    await seedPurchaseLine(L('2'), 'pending', null, null);
    await seedRev(R('2'), L('2'), 'pending', null, null);

    await seedPurchaseLine(L('3'), 'pending', null, null);
    await seedRev(R('3'), L('3'), 'confirmed', null, 0.13); // 缺价 → 不写

    await seedPurchaseLine(L('4'), 'pending', null, null);
    await seedRev(R('4'), L('4'), 'confirmed', 1.5, 0.13);
    await seedRev('22000000-0000-4000-8000-000000000041', L('4'), 'pending', null, null); // 多修订 → 不猜

    await seedPurchaseLine(L('5'), 'pending', null, null);
    await seedRev(R('5'), L('5'), 'confirmed', 3.2, 1.5); // 税率越界 → 不写

    const dry = await backfillPurchaseLinePrices(pool, { tenantId: TENANT, dryRun: true });
    expect(dry.scannedLines).toBe(5);
    expect(dry.candidates).toBe(1);
    expect(dry.pendingLeaveEmpty).toBe(1);
    expect(dry.invalid).toBe(3);
    expect(dry.updated).toBe(0);
    expect(dry.confirmedBefore).toBe(0);
    expect(dry.pendingBefore).toBe(5);
    const untouched = await pool.query(`select count(*)::int c from purchase_order_line where tenant_id=$1 and price_state='pending'`, [TENANT]);
    expect(untouched.rows[0].c).toBe(5);

    const run = await backfillPurchaseLinePrices(pool, { tenantId: TENANT });
    expect(run.updated).toBe(1);
    expect(run.backedUp).toBe(1);
    expect(run.confirmedBefore).toBe(0);
    expect(run.pendingBefore).toBe(5);
    expect(run.confirmedAfter).toBe(1);
    expect(run.pendingAfter).toBe(4);

    const rows = await pool.query(
      `select id::text id, price_state, unit_price::text price, tax_rate::text tax,
              current_commercial_revision_id::text rev, row_version::int rv
         from purchase_order_line where tenant_id=$1 order by id`, [TENANT]);
    const m = new Map(rows.rows.map((r) => [r.id, r]));
    expect(m.get(L('1'))).toMatchObject({ price_state: 'confirmed', price: '2.1470', tax: '0.130000', rev: R('1'), rv: 2 });
    expect(m.get(L('2'))).toMatchObject({ price_state: 'pending', price: null, tax: null, rev: null, rv: 1 });
    expect(m.get(L('3'))).toMatchObject({ price_state: 'pending', price: null, rev: null, rv: 1 });
    expect(m.get(L('4'))).toMatchObject({ price_state: 'pending', price: null, rev: null, rv: 1 });
    expect(m.get(L('5'))).toMatchObject({ price_state: 'pending', price: null, rev: null, rv: 1 });

    const backups = await pool.query(
      `select carry_key, table_name, row_id, before_doc, after_doc from data_carry_backup where tenant_id=$1`, [TENANT]);
    expect(backups.rows).toHaveLength(1);
    expect(backups.rows[0].carry_key).toBe(PURCHASE_CARRY_KEY);
    expect(backups.rows[0].row_id).toBe(L('1'));
    expect(backups.rows[0].before_doc).toMatchObject({ price_state: 'pending', unit_price: null, current_commercial_revision_id: null });
    expect(backups.rows[0].after_doc).toMatchObject({ price_state: 'confirmed', unit_price: '2.1470', current_commercial_revision_id: R('1') });

    const again = await backfillPurchaseLinePrices(pool, { tenantId: TENANT });
    expect(again.candidates).toBe(0);
    expect(again.updated).toBe(0);
    expect(again.backedUp).toBe(0);
    expect(again.confirmedBefore).toBe(1);
    expect(again.confirmedAfter).toBe(1);
    const backupCount = await pool.query(`select count(*)::int c from data_carry_backup where tenant_id=$1`, [TENANT]);
    expect(backupCount.rows[0].c).toBe(1);
  });

  it('回填失败整体回滚：备份与更新都不留痕', async () => {
    await seedPurchaseLine(L('1'), 'pending', null, null);
    await seedRev(R('1'), L('1'), 'confirmed', 2.147, 0.13);
    await pool.query(`
      create or replace function d01_test_fail_update() returns trigger language plpgsql as $$
      begin
        if new.id = '${L('1')}' then raise exception 'D01 模拟更新失败'; end if;
        return new;
      end $$;
      drop trigger if exists d01_test_fail_trg on purchase_order_line;
      create trigger d01_test_fail_trg before update on purchase_order_line
        for each row execute function d01_test_fail_update();
    `);
    try {
      await expect(backfillPurchaseLinePrices(pool, { tenantId: TENANT })).rejects.toThrow();
      const line = await pool.query(`select price_state, unit_price from purchase_order_line where tenant_id=$1 and id=$2`, [TENANT, L('1')]);
      expect(line.rows[0]).toMatchObject({ price_state: 'pending', unit_price: null });
      const b = await pool.query(`select count(*)::int c from data_carry_backup where tenant_id=$1`, [TENANT]);
      expect(b.rows[0].c).toBe(0);
    } finally {
      await pool.query(`drop trigger if exists d01_test_fail_trg on purchase_order_line;
                        drop function if exists d01_test_fail_update();`);
    }
  });
});

describe('D07 分批交付两层只读审计', () => {
  it('头部并集/合并号、行按单号+数量匹配、未承接 xsfhdFlow 计数；不改新库字段', async () => {
    await pool.query(`insert into delivery (tenant_id, delivery_no, shipment_kind, status) values
      ($1,'H1','notice','draft'),($1,'H2','notice','draft'),($1,'H3','notice','draft')`, [TENANT]);
    const d = await pool.query(`select id, delivery_no from delivery where tenant_id=$1`, [TENANT]);
    const byNo = new Map(d.rows.map((x) => [x.delivery_no, x.id]));
    const addLine = (h: string, qty: number) => pool.query(
      `insert into delivery_line (tenant_id, delivery_id, quantity) values ($1,$2,$3)`, [TENANT, byNo.get(h), qty]);
    await addLine('H1', 10);
    await addLine('H3', 5);
    await addLine('H3', 1); // 多余行

    const rd = (kind: string, key: string, doc: Record<string, unknown>) => pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1,$2,$3,$4::jsonb,1,now(),now())`, [TENANT, kind, key, JSON.stringify(doc)]);
    await rd('legacy.full.fhdml', 'H1', { fhdh: 'H1' });
    await rd('legacy.full.fhdml', 'H2', { fhdh: 'H2' });
    await rd('legacy.full.xsfhdml', 'H2', { xsfhdh: 'H2' });
    await rd('legacy.full.xsfhdml', 'H3', { xsfhdh: 'H3' });
    await rd('legacy.full.fhdnr', 'H1#1', { fhdh: 'H1', fhsl: 10, fhdzt: 1 });
    await rd('legacy.full.fhdnr', 'H1#2', { fhdh: 'H1', fhsl: 99, fhdzt: 0 });
    await rd('legacy.full.xsfhdnr', 'H3#1', { xsfhdh: 'H3', fhsl: 5, jhfhdh: 'H1' });
    await rd('legacy.full.xsfhdnr', 'H3#2', { xsfhdh: 'H3', fhsl: 7 });
    await rd('legacy.full.xsfhdFlow', 'F1', { xsfhdh: 'H3', ph: 'P1', storePosition: '仓库1-B1' });
    await rd('legacy.full.xsfhdFlow', 'F2', { xsfhdh: 'H3', ph: '', storePosition: '仓库1-B2' });
    await rd('legacy.full.khddnrPrjDeliveryDets', 'K1', { wfddbh: 'X' });

    const a = await auditDeliveryCarry(pool, TENANT);
    expect(a.legacy.fhdmlHeaders).toBe(2);
    expect(a.legacy.xsfhdmlHeaders).toBe(2);
    expect(a.legacy.fhdnrLines).toBe(2);
    expect(a.legacy.xsfhdnrLines).toBe(2);
    expect(a.legacy.xsfhdFlowRows).toBe(2);
    expect(a.legacy.xsfhdFlowWithBatch).toBe(1);
    expect(a.legacy.xsfhdFlowWithPosition).toBe(2);
    expect(a.legacy.fhdnrClosed).toBe(1);
    expect(a.legacy.xsfhdnrWithRef).toBe(1);
    expect(a.target.deliveryHeaders).toBe(3);
    expect(a.target.deliveryLines).toBe(3);
    expect(a.header.expectedUnion).toBe(3);
    expect(a.header.mergedNos).toBe(1);
    expect(a.header.fhdmlMatched).toBe(2);
    expect(a.header.xsfhdmlMatched).toBe(2);
    expect(a.header.fhdmlMissing).toEqual([]);
    expect(a.header.xsfhdmlMissing).toEqual([]);
    expect(a.header.deliveryNotInLegacy).toEqual([]);
    expect(a.lines.legacyLineTotal).toBe(4);
    expect(a.lines.targetLineTotal).toBe(3);
    expect(a.lines.netMissingRows).toBe(1);
    expect(a.lines.matched).toBe(2);
    expect(a.lines.missingFhdnr).toBe(1);
    expect(a.lines.missingXsfhdnr).toBe(1);
    expect(a.lines.missingFhdnrSample).toEqual(['H1#2']);
    expect(a.lines.missingXsfhdnrSample).toEqual(['H3#2']);
    expect(a.lines.extraDeliveryLines).toBe(1);
    expect(a.uncarried.xsfhdFlow).toBe(2);

    const after = await pool.query(
      `select delivery_no, shipment_kind, status from delivery where tenant_id=$1 order by delivery_no`, [TENANT]);
    expect(after.rows).toEqual([
      { delivery_no: 'H1', shipment_kind: 'notice', status: 'draft' },
      { delivery_no: 'H2', shipment_kind: 'notice', status: 'draft' },
      { delivery_no: 'H3', shipment_kind: 'notice', status: 'draft' },
    ]);
  });
});
