/**
 * production-source-intake.dev.test.ts —— B06 / N13 来源落库与读取链路（真库 PG，无 mock）
 *
 * 覆盖（任务卡 §3 步骤 4）：
 *   ① 无数据时读取端点如实 missing（不编造已发布来源）；
 *   ② 来源不存在 / 版本不符 / 来源和≠计划主量 → 400 且零落库；
 *   ③ 独立批准同人 → 400 SAME_PERSON_APPROVAL；未批准发布 → 400 APPROVAL_NOT_FOUND；
 *   ④ 新建 → 独立批准 → 整单发布：production_source_origin 有行（逐行 sourceOriginId/orderAllocationId）、
 *      production_order 为 released、release_line 与 sourceMappings 一致；
 *   ⑤ 读取端点确认 confirmed（快照结构可被 readProductionPlanIntake 判定：result/request/history 精确一致、
 *      scopeBody.draftId 与 result.sourceDraftId 一致、工程引用四件齐全、逐行映射一一对应），不依赖本地缓存；
 *   ⑥ 幂等重放不重复建工单/来源行；换键再发布 409 ALREADY_RELEASED；
 *   ⑦ 修订推进版本并保留旧修订；发布前来源版本变化 → 400 SOURCE_VERSION_MISMATCH 且整体不落库。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。
 * 夹具：测试库缺正式草稿链表，按生产列名 create table if not exists 建最小夹具（无外键），并执行 0020 迁移。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createProductionSourceIntakeHandlers } from './production-source-intake.page.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '77777777-7777-4777-8777-777777777777';

const E_AUTHOR = '11111111-cccc-4ccc-8ccc-111111111111';
const E_APPROVER = '22222222-cccc-4ccc-8ccc-222222222222';
const E_ACTOR = '33333333-cccc-4ccc-8ccc-333333333333';
const ACC_1 = 'aaaaaaaa-2222-4000-8000-000000000001';
const ACC_2 = 'aaaaaaaa-2222-4000-8000-000000000002';

const SITE = '44444444-cccc-4ccc-8ccc-444444444444';
const ITEM = '55555555-cccc-4ccc-8ccc-555555555555';
const SPEC = '66666666-cccc-4ccc-8ccc-666666666666';
const ROUTE = '77777777-cccc-4ccc-8ccc-777777777777';
const BOM = '88888888-cccc-4ccc-8ccc-888888888888';
const UOM = '99999999-cccc-4ccc-8ccc-999999999999';
const SOL1 = '12121212-cccc-4ccc-8ccc-121212121212';
const POLICY = '13131313-cccc-4ccc-8ccc-131313131313';
const OP1 = '14141414-cccc-4ccc-8ccc-141414141414';
const OP2 = '15151515-cccc-4ccc-8ccc-151515151515';
const OP3 = '16161616-cccc-4ccc-8ccc-161616161616';

const MIGRATION_SQL = readFileSync(
  new URL('../../db/migrations/0020_production_source_intake.sql', import.meta.url),
  'utf8',
);
const MIGRATION_SQL_0021 = readFileSync(
  new URL('../../db/migrations/0021_business_state_machine.sql', import.meta.url),
  'utf8',
);

let pool: Pool;
type Handler = (input: unknown) => Promise<unknown>;
let getIntake: Handler;
let getDrafts: Handler;
let postDraft: Handler;
let postRevise: Handler;
let postApprove: Handler;
let postRelease: Handler;

function asTenant<T>(fn: () => Promise<T>): Promise<T> {
  return withRequestContext({ credentialId: 'test-cred', tenantId: TENANT }, fn) as Promise<T>;
}

const ALL_TABLES = [
  'business_state_event_data', 'business_state_event',
  'production_source_release_line', 'production_source_release', 'production_source_approval',
  'production_source_draft_revision', 'production_source_draft',
  'production_source_origin', 'production_order', 'order_allocation',
  'draft_conversion', 'draft_materialization_claim', 'approval_command_binding',
  'draft_validation_report', 'draft_dependency_snapshot', 'domain_draft_line', 'domain_draft_revision',
  'domain_draft', 'approval_instance', 'business_subject', 'contract_command_revision',
  'contract_schema_revision', 'command_receipt',
];

async function cleanTenant(): Promise<void> {
  for (const t of ALL_TABLES) {
    try { await pool.query(`delete from ${t} where tenant_id = $1`, [TENANT]); } catch { /* 表可能尚未建 */ }
  }
}

async function seedFixtures(): Promise<void> {
  await pool.query(
    `insert into tenant (id, created_at, updated_at, row_version, code, name, timezone, status)
     values ($1, now(), now(), 1, 'T-B06', 'B06 测试租户', 'Asia/Shanghai', 'active') on conflict (id) do nothing`,
    [TENANT],
  );
  await pool.query(
    `insert into employee (id, tenant_id, code, name, status, hired_on, left_on) values
       ($1,$4,'S001','计划编制甲','active','2020-01-01',null),
       ($2,$4,'S002','计划批准乙','active','2020-01-01',null),
       ($3,$4,'S003','计划发布丙','active','2020-01-01',null)
     on conflict (id) do nothing`,
    [E_AUTHOR, E_APPROVER, E_ACTOR, TENANT],
  );
  await pool.query(
    `insert into user_account (id, tenant_id, created_at, login_name, display_name, status) values
       ($1,$3,now(),'S001','计划编制甲','active'),
       ($2,$3,now(),'S002','计划批准乙','active')
     on conflict (id) do nothing`,
    [ACC_1, ACC_2, TENANT],
  );
  await pool.query(
    `insert into uom (id, tenant_id, code, name) values ($1, $2, '支', '支') on conflict (id) do nothing`,
    [UOM, TENANT],
  );
  await pool.query(
    `insert into site (id, tenant_id, code, name, timezone, status, row_version, created_at, updated_at)
     values ($1, $2, 'XT', '旭德铝制品', 'Asia/Shanghai', 'active', 1, now(), now()) on conflict (id) do nothing`,
    [SITE, TENANT],
  );
  await pool.query(
    `insert into item (id, tenant_id, code, name, row_version) values ($1, $2, '6063', '6063型材', 1)
     on conflict (id) do update set row_version = 1, tenant_id = excluded.tenant_id`,
    [ITEM, TENANT],
  );
  await pool.query(
    `insert into product_spec_revision (id, tenant_id, revision_no, row_version) values ($1, $2, 7, 1) on conflict (id) do nothing`,
    [SPEC, TENANT],
  );
  await pool.query(
    `insert into route_revision (id, tenant_id, revision_no, code, row_version) values ($1, $2, 4, 'XD-ROUTE-01', 1) on conflict (id) do nothing`,
    [ROUTE, TENANT],
  );
  await pool.query(
    `insert into bom_revision (id, tenant_id, revision_no, row_version) values ($1, $2, 6, 1) on conflict (id) do nothing`,
    [BOM, TENANT],
  );
  await pool.query(
    `insert into operation_type (id, tenant_id, code, name, row_version) values
       ($1,$4,'10','铝挤',1),($2,$4,'20','精切',1),($3,$4,'30','包装',1)
     on conflict (id) do nothing`,
    [OP1, OP2, OP3, TENANT],
  );
  await pool.query(
    `insert into route_step (id, tenant_id, route_revision_id, step_no, operation_type_id, row_version) values
       ('17171717-cccc-4ccc-8ccc-171717171717',$4,$5,10,$1,1),
       ('18181818-cccc-4ccc-8ccc-181818181818',$4,$5,20,$2,1),
       ('19191919-cccc-4ccc-8ccc-191919191919',$4,$5,30,$3,1)
     on conflict (id) do nothing`,
    [OP1, OP2, OP3, TENANT, ROUTE],
  );
  await pool.query(
    `insert into sales_order_line (id, tenant_id, order_id, line_no, item_id, spec_revision_id, ordered_qty, uom_id, row_version)
     values ($1, $2, '20202020-cccc-4ccc-8ccc-202020202020', 1, $3, $4, 500, $5, 1)
     on conflict (id) do nothing`,
    [SOL1, TENANT, ITEM, SPEC, UOM],
  );
  await pool.query(
    `insert into business_rule_revision (id, tenant_id, created_at) values ($1, $2, now()) on conflict (id) do nothing`,
    [POLICY, TENANT],
  );
}

function ref(id: string, expectedVersion = '1'): { id: string; expectedVersion: string } {
  return { id, expectedVersion };
}

function draftBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    site: ref(SITE),
    item: ref(ITEM),
    specRevision: ref(SPEC),
    routeRevision: ref(ROUTE),
    bomRevision: ref(BOM),
    plannedQuantity: { value: '100', uomId: UOM },
    dueAt: '2026-12-20T18:00:00+08:00',
    priority: 2,
    businessDate: '2026-12-17',
    reason: '按已确认客户订单编制本周生产来源',
    sourceAllocations: [
      { clientLineKey: 'SO-1', sourceKind: 'sales_order', quantity: { value: '80', uomId: UOM }, salesOrderLine: ref(SOL1) },
      { clientLineKey: 'STOCK-1', sourceKind: 'stock', quantity: { value: '20', uomId: UOM }, stockIntent: { purpose: 'inventory_buffer', reason: '常用规格备库' } },
    ],
    ...overrides,
  };
}

async function createDraft(overrides: Record<string, unknown> = {}): Promise<Record<string, any>> {
  return await asTenant(() => postDraft({ body: { authorEmployeeId: E_AUTHOR, ...draftBody(overrides) } })) as Record<string, any>;
}

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  const handlers = createProductionSourceIntakeHandlers(pool);
  getIntake = handlers.get('GET page/production-source/intake')!;
  getDrafts = handlers.get('GET page/production-source/drafts')!;
  postDraft = handlers.get('POST page/production-source/drafts')!;
  postRevise = handlers.get('POST page/production-source/drafts/{}/revise')!;
  postApprove = handlers.get('POST page/production-source/drafts/{}/approve')!;
  postRelease = handlers.get('POST page/production-source/drafts/{}/release')!;
  await pool.query(`create table if not exists uom (id uuid primary key, tenant_id uuid, code varchar(64), name varchar(64))`);
  await pool.query(`create table if not exists item (id uuid primary key, tenant_id uuid, code varchar(64), name varchar(128), row_version bigint)`);
  await pool.query(`create table if not exists product_spec_revision (id uuid primary key, tenant_id uuid, revision_no int, row_version bigint)`);
  await pool.query(`create table if not exists route_revision (id uuid primary key, tenant_id uuid, revision_no int, code varchar(64), row_version bigint)`);
  await pool.query(`create table if not exists bom_revision (id uuid primary key, tenant_id uuid, revision_no int, row_version bigint)`);
  await pool.query(`create table if not exists operation_type (id uuid primary key, tenant_id uuid, code varchar(32), name varchar(128), row_version bigint)`);
  await pool.query(`create table if not exists route_step (id uuid primary key, tenant_id uuid, route_revision_id uuid, step_no int, operation_type_id uuid, row_version bigint)`);
  await pool.query(`create table if not exists sales_order_line (
    id uuid primary key, tenant_id uuid, order_id uuid, line_no int, item_id uuid, spec_revision_id uuid,
    ordered_qty numeric, uom_id uuid, row_version bigint)`);
  await pool.query(`create table if not exists production_order (
    id uuid primary key, tenant_id uuid, created_at timestamptz default now(), updated_at timestamptz default now(),
    row_version bigint default 1, site_id uuid, order_no varchar(64), item_id uuid, spec_revision_id uuid,
    route_revision_id uuid, bom_revision_id uuid, planned_qty numeric(20,6), uom_id uuid, due_at timestamptz,
    priority int, status varchar(64), sales_order_line_id uuid)`);
  await pool.query(`alter table production_order add column if not exists sales_order_line_id uuid`);
  await pool.query(`create table if not exists production_source_origin (
    id uuid primary key, tenant_id uuid, created_at timestamptz default now(), created_by uuid,
    production_order_id uuid, conversion_id uuid, formal_subject_id uuid, source_draft_revision_id uuid,
    source_draft_line_id uuid, source_schema_revision_id uuid, client_line_key varchar(128), source_kind varchar(16),
    sales_order_line_id uuid, order_allocation_id uuid, approval_binding_id uuid, source_quantity numeric(20,6),
    uom_id uuid, source_line_digest varchar(64), source_scope_digest varchar(64), receipt_id uuid,
    command_revision_id uuid, release_policy_revision_id uuid, stock_reason varchar(2000))`);
  await pool.query(`create table if not exists order_allocation (
    id uuid primary key, tenant_id uuid, created_at timestamptz default now(), updated_at timestamptz default now(),
    row_version bigint default 1, sales_order_line_id uuid, production_order_id uuid, allocated_qty numeric(20,6), uom_id uuid)`);
  await pool.query(`create table if not exists business_rule_revision (id uuid primary key, tenant_id uuid, created_at timestamptz default now())`);
  await pool.query(`create table if not exists contract_schema_revision (
    id uuid primary key, tenant_id uuid, created_at timestamptz, created_by uuid, schema_code varchar(128),
    schema_digest varchar(64), dialect varchar(64), schema_document jsonb, publisher_manifest_digest varchar(64),
    validation_status varchar(32), published_at timestamptz, lifecycle_version bigint)`);
  await pool.query(`create table if not exists contract_command_revision (
    id uuid primary key, tenant_id uuid, created_at timestamptz, created_by uuid, command_code varchar(128),
    request_schema_id uuid, response_schema_id uuid, event_schema_id uuid, manifest_digest varchar(64),
    request_digest varchar(64), status varchar(32), lifecycle_version bigint)`);
  await pool.query(`create table if not exists domain_draft (
    id uuid primary key, tenant_id uuid, created_at timestamptz, created_by uuid, draft_kind varchar(64),
    create_key varchar(128), creator_id uuid, current_revision_id uuid, version bigint, state varchar(32),
    converted_receipt_id uuid)`);
  await pool.query(`create table if not exists domain_draft_revision (
    id uuid primary key, tenant_id uuid, created_at timestamptz, created_by uuid, draft_id uuid, revision_no int,
    command_revision_id uuid, schema_revision_id uuid, previous_revision_id uuid, payload jsonb,
    content_digest varchar(64), legal_entity_id uuid, business_date date)`);
  await pool.query(`create table if not exists domain_draft_line (
    id uuid primary key, tenant_id uuid, created_at timestamptz, created_by uuid, draft_revision_id uuid,
    client_line_key varchar(128), line_no int, schema_revision_id uuid, line_payload jsonb, line_digest varchar(64),
    line_kind varchar(32))`);
  await pool.query(`create table if not exists draft_dependency_snapshot (
    id uuid primary key, tenant_id uuid, created_at timestamptz, created_by uuid, draft_revision_id uuid,
    schema_manifest_digest varchar(64), scope_digest varchar(64), content_digest varchar(64),
    input_watermark varchar(64), status varchar(32), expires_at timestamptz, lifecycle_version bigint)`);
  await pool.query(`create table if not exists draft_validation_report (
    id uuid primary key, tenant_id uuid, created_at timestamptz, created_by uuid, draft_id uuid, draft_revision_id uuid,
    command_revision_id uuid, schema_revision_id uuid, policy_revision_id uuid, dependency_snapshot_id uuid,
    content_digest varchar(64), scope_digest varchar(64), schema_manifest_digest varchar(64), input_digest varchar(64),
    outcome varchar(16), started_at timestamptz, completed_at timestamptz, expires_at timestamptz,
    executor_actor_id uuid, receipt_id uuid, source_command_revision_id uuid, target_schema_revision_id uuid)`);
  await pool.query(`create table if not exists business_subject (
    id uuid primary key, tenant_id uuid, created_at timestamptz, row_version bigint, subject_kind varchar(64), object_id uuid)`);
  await pool.query(`create table if not exists approval_command_binding (
    id uuid primary key, tenant_id uuid, created_at timestamptz, created_by uuid, approval_id uuid,
    command_revision_id uuid, draft_revision_id uuid, dependency_snapshot_id uuid, content_digest varchar(64),
    scope_digest varchar(64), starts_at timestamptz, expires_at timestamptz, state varchar(32),
    validation_report_id uuid, validation_outcome varchar(16), lifecycle_version bigint)`);
  await pool.query(`create table if not exists draft_materialization_claim (
    id uuid primary key, tenant_id uuid, created_at timestamptz, created_by uuid, draft_id uuid, draft_revision_id uuid,
    formal_subject_id uuid, receipt_id uuid, converted_at timestamptz, conversion_kind varchar(32),
    ordinary_conversion_id uuid, bundle_conversion_id uuid, bundle_revision_id uuid, bundle_member_id uuid)`);
  await pool.query(`create table if not exists draft_conversion (
    id uuid primary key, tenant_id uuid, created_at timestamptz, created_by uuid, draft_id uuid, draft_revision_id uuid,
    command_revision_id uuid, approval_binding_id uuid, dependency_snapshot_id uuid, formal_subject_id uuid,
    receipt_id uuid, converted_at timestamptz, validation_report_id uuid, validation_outcome varchar(16),
    materialization_claim_id uuid)`);
  await pool.query(`alter table approval_instance add column if not exists created_at timestamptz`);
  await pool.query(`alter table approval_instance add column if not exists updated_at timestamptz`);
  await pool.query(`alter table approval_instance add column if not exists row_version bigint`);
  await pool.query(`alter table approval_instance add column if not exists requester_id uuid`);
  await pool.query(`alter table approval_instance add column if not exists workflow_code varchar(128)`);
  await pool.query(`alter table approval_instance add column if not exists workflow_version int`);
  await pool.query(`alter table approval_instance add column if not exists route_rule_revision_id uuid`);
  await pool.query(`alter table approval_instance add column if not exists command_code varchar(128)`);
  await pool.query(`alter table approval_instance add column if not exists payload_digest varchar(64)`);
  await pool.query(`alter table approval_instance add column if not exists dependency_digest varchar(64)`);
  await pool.query(`alter table approval_instance add column if not exists subject_id uuid`);
  // B07 状态流转事件表（测试库按生产列建最小夹具）+ 0021 迁移
  await pool.query(`create table if not exists business_state_event (
    id uuid primary key, tenant_id uuid not null, created_at timestamptz not null default now(),
    subject_id uuid not null, sequence_no bigint not null)`);
  await pool.query(`create table if not exists business_state_event_data (
    id uuid not null, tenant_id uuid not null, created_at timestamptz not null default now(),
    row_version bigint not null default 1, subject_id uuid not null, sequence_no bigint not null,
    from_state varchar(64), to_state varchar(64) not null, actor_id uuid not null,
    occurred_at timestamptz not null, reason text, receipt_id uuid not null,
    primary key (tenant_id, id, created_at))`);
  await pool.query(`create table if not exists material_requisition_line (id uuid primary key, tenant_id uuid, status text)`);
  await pool.query(`create table if not exists legal_entity (id uuid primary key, tenant_id uuid, status text)`);
  await pool.query(`create table if not exists supplier_agreement_revision (id uuid primary key, tenant_id uuid, status text)`);
  await pool.query(MIGRATION_SQL);
  await pool.query(MIGRATION_SQL_0021);
  await seedFixtures();
});

beforeEach(async () => {
  await cleanTenant();
  await seedFixtures();
});

afterAll(async () => {
  await cleanTenant();
  await pool.end();
});

describe('B06 生产来源落库与读取链路', () => {
  it('无数据时如实 missing（不编造已发布来源）', async () => {
    const v = await asTenant(() => getIntake({ query: {} })) as Record<string, any>;
    expect(v.status).toBe('missing');
    expect(v.confirmed).toBe(false);
    expect(v.source).toBeNull();
    expect(v.release).toBeNull();
    expect(v.validation.passed).toBe(false);
    expect(String(v.note)).toContain('missing');
  });

  it('来源不存在 / 版本不符 / 来源和≠计划主量 → 400 且零落库', async () => {
    await expect(asTenant(() => postDraft({ body: { authorEmployeeId: E_AUTHOR, ...draftBody({ item: ref('00000000-0000-4000-8000-000000000000') }) } })))
      .rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND', status: 400 });
    await expect(asTenant(() => postDraft({ body: { authorEmployeeId: E_AUTHOR, ...draftBody({ routeRevision: ref(ROUTE, '9') }) } })))
      .rejects.toMatchObject({ code: 'SOURCE_VERSION_MISMATCH', status: 400 });
    await expect(asTenant(() => postDraft({ body: { authorEmployeeId: E_AUTHOR, ...draftBody({ plannedQuantity: { value: '150', uomId: UOM } }) } })))
      .rejects.toMatchObject({ code: 'SOURCE_SUM_MISMATCH', status: 400 });
    const orders = await pool.query(`select count(*)::int as c from production_order where tenant_id = $1`, [TENANT]);
    const drafts = await pool.query(`select count(*)::int as c from production_source_draft where tenant_id = $1`, [TENANT]);
    expect(orders.rows[0].c).toBe(0);
    expect(drafts.rows[0].c).toBe(0);
  });

  it('独立批准同人 400；未批准发布 400', async () => {
    const d = await createDraft();
    expect(d.version).toBe(1);
    expect(d.state).toBe('draft');
    await expect(asTenant(() => postApprove({ params: { '0': d.id }, body: { approverEmployeeId: E_AUTHOR, expectedVersion: '1' } })))
      .rejects.toMatchObject({ code: 'SAME_PERSON_APPROVAL', status: 400 });
    await expect(asTenant(() => postRelease({ params: { '0': d.id }, body: { idempotencyKey: 'k-no-approval', actorEmployeeId: E_ACTOR } })))
      .rejects.toMatchObject({ code: 'APPROVAL_NOT_FOUND', status: 400 });
  });

  it('新建 → 独立批准 → 整单发布：落库 production_source_origin，读取端点 confirmed', async () => {
    const d = await createDraft();
    const a = await asTenant(() => postApprove({ params: { '0': d.id }, body: { approverEmployeeId: E_APPROVER, expectedVersion: '1' } })) as Record<string, any>;
    expect(a.id).toBeTruthy();
    expect(a.draftVersion).toBe(1);

    const rel = await asTenant(() => postRelease({ params: { '0': d.id }, body: { idempotencyKey: 'k-b06-1', expectedVersion: '1', actorEmployeeId: E_ACTOR } })) as Record<string, any>;
    expect(rel.state).toBe('released');
    expect(rel.replayed).toBe(false);
    expect(rel.productionOrderId).toMatch(/^[0-9a-f-]{36}$/);
    expect(rel.receiptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(rel.sourceMappings).toHaveLength(2);
    expect(rel.sourceOriginRows).toBe(2);

    const origins = await pool.query(
      `select client_line_key, source_kind, sales_order_line_id, order_allocation_id, stock_reason,
              production_order_id, receipt_id, source_quantity::text as q
         from production_source_origin where tenant_id = $1 order by client_line_key`,
      [TENANT]);
    expect(origins.rows).toHaveLength(2);
    const so = origins.rows.find((r) => r.client_line_key === 'SO-1')!;
    expect(so.source_kind).toBe('sales_order');
    expect(so.sales_order_line_id).toBe(SOL1);
    expect(so.order_allocation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(so.stock_reason).toBeNull();
    expect(so.production_order_id).toBe(rel.productionOrderId);
    expect(so.receipt_id).toBe(rel.receiptId);
    expect(Number(so.q)).toBe(80);
    const st = origins.rows.find((r) => r.client_line_key === 'STOCK-1')!;
    expect(st.source_kind).toBe('stock');
    expect(st.order_allocation_id).toBeNull();
    expect(st.sales_order_line_id).toBeNull();
    expect(st.stock_reason).toBe('常用规格备库');
    expect(Number(st.q)).toBe(20);

    const po = await pool.query(`select order_no, status, planned_qty::text as q, priority from production_order where tenant_id = $1`, [TENANT]);
    expect(po.rows).toHaveLength(1);
    expect(po.rows[0].status).toBe('released');
    expect(Number(po.rows[0].q)).toBe(100);

    // 读取端点：等价服务端快照 + 校验结果（不依赖浏览器本地缓存，重复调用一致 confirmed）
    const v = await asTenant(() => getIntake({ query: {} })) as Record<string, any>;
    expect(v.status).toBe('confirmed');
    expect(v.confirmed).toBe(true);
    expect(v.validation.passed).toBe(true);
    expect(v.validation.checks.map((c: any) => c.passed)).toEqual([true, true, true, true]);
    expect(v.sourceMappings).toHaveLength(2);
    expect(v.operations.map((o: any) => o.name)).toEqual(['铝挤', '精切', '包装']);
    expect(v.operations.map((o: any) => o.key)).toEqual(['S10', 'S20', 'S30']);
    expect(v.release.productionOrderId).toBe(rel.productionOrderId);
    expect(v.release.receiptId).toBe(rel.receiptId);
    expect(v.release.sourceOriginRows).toBe(2);
    // D03 P-01：单订单行 + 备库行 → 工单主承接键写唯一订单行
    expect(v.release.salesOrderLineId).toBe(SOL1);
    expect(v.release.orderLineKeyBasis).toBe('sales_order_single');
    const poKey = await pool.query(`select sales_order_line_id::text as k from production_order where tenant_id = $1`, [TENANT]);
    expect(poKey.rows[0].k).toBe(SOL1);

    const src = v.source;
    expect(src.permissions.read).toBe(true);
    expect(src.pending).toBeNull();
    expect(src.released.result.state).toBe('released');
    expect(src.released.result.sourceMappingCount).toBe(2);
    expect(src.released.result.sourceSnapshotDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(src.released.result.sourceDraftId).toBe(v.draft.id);
    expect(src.released.scopeBody.draftId).toBe(v.draft.id);
    expect(src.released.request.business.payload.draft.id).toBe(v.draft.id);
    expect(src.history[0].result).toEqual(src.released.result);
    expect(src.history[0].request).toEqual(src.released.request);
    expect(src.released.productionFacts.workOperations).toHaveLength(3);
    // 快照 result.sourceMappings 是前端 readProductionPlanIntake 判定 confirmed 的唯一来源映射口径：
    // 逐行字段须与 scopeBody.sources 对应（sales_order 带 allocationId；stock 为 null）。
    expect(Array.isArray(src.released.result.sourceMappings)).toBe(true);
    expect(src.released.result.sourceMappings).toHaveLength(2);
    expect(src.released.result.sourceMappings.map((m: any) => m.clientLineKey)).toEqual(['SO-1', 'STOCK-1']);
    const snapSO = src.released.result.sourceMappings.find((m: any) => m.clientLineKey === 'SO-1');
    const snapStock = src.released.result.sourceMappings.find((m: any) => m.clientLineKey === 'STOCK-1');
    const snapScopeSO = src.released.scopeBody.sources.find((l: any) => l.clientLineKey === 'SO-1');
    expect(snapSO.orderAllocationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(snapSO.orderAllocationId).toBe(v.sourceMappings.find((m: any) => m.clientLineKey === 'SO-1').orderAllocationId);
    expect(snapSO.sourceQuantity).toEqual(snapScopeSO.quantity);
    expect(JSON.stringify(snapSO.sourceQuantity)).toBe(JSON.stringify(snapScopeSO.quantity));
    expect(snapStock.orderAllocationId).toBeNull();
    expect(snapStock.sourceKind).toBe('stock');
    const keys = new Set(v.sourceMappings.map((m: any) => m.clientLineKey));
    expect(keys).toEqual(new Set(['SO-1', 'STOCK-1']));
    expect(new Set(v.sourceMappings.map((m: any) => m.sourceOriginId)).size).toBe(2);
    expect(v.sourceMappings.find((m: any) => m.clientLineKey === 'SO-1').sourceQuantity).toEqual({ value: '80', uomId: UOM });
    expect(v.sourceMappings.find((m: any) => m.clientLineKey === 'SO-1').orderAllocationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(v.sourceMappings.find((m: any) => m.clientLineKey === 'STOCK-1').orderAllocationId).toBeNull();

    // 第二次读取（无任何客户端状态）仍 confirmed
    const v2 = await asTenant(() => getIntake({ query: {} })) as Record<string, any>;
    expect(v2.confirmed).toBe(true);
    expect(v2.release.id).toBe(v.release.id);
  });

  it('幂等重放不重复建；换键再发布 409 ALREADY_RELEASED', async () => {
    const d = await createDraft();
    await asTenant(() => postApprove({ params: { '0': d.id }, body: { approverEmployeeId: E_APPROVER } }));
    const first = await asTenant(() => postRelease({ params: { '0': d.id }, body: { idempotencyKey: 'k-replay', actorEmployeeId: E_ACTOR } })) as Record<string, any>;
    const again = await asTenant(() => postRelease({ params: { '0': d.id }, body: { idempotencyKey: 'k-replay', actorEmployeeId: E_ACTOR } })) as Record<string, any>;
    expect(again.replayed).toBe(true);
    expect(again.productionOrderId).toBe(first.productionOrderId);
    expect(again.receiptId).toBe(first.receiptId);
    const orders = await pool.query(`select count(*)::int as c from production_order where tenant_id = $1`, [TENANT]);
    const origins = await pool.query(`select count(*)::int as c from production_source_origin where tenant_id = $1`, [TENANT]);
    const receipts = await pool.query(`select count(*)::int as c from command_receipt where tenant_id = $1`, [TENANT]);
    expect(orders.rows[0].c).toBe(1);
    expect(origins.rows[0].c).toBe(2);
    // B07 起：独立批准写 production.approveSource 回执 + 整单发布写 production.releaseOrder 回执（重放不新增）
    expect(receipts.rows[0].c).toBe(2);
    await expect(asTenant(() => postRelease({ params: { '0': d.id }, body: { idempotencyKey: 'k-other', actorEmployeeId: E_ACTOR } })))
      .rejects.toMatchObject({ code: 'ALREADY_RELEASED', status: 409 });
  });

  it('修订推进版本并保留旧修订；版本不符 400；发布前来源变化整体拒绝', async () => {
    const d = await createDraft();
    await expect(asTenant(() => postRevise({ params: { '0': d.id }, body: { expectedVersion: '9', authorEmployeeId: E_AUTHOR, ...draftBody() } })))
      .rejects.toMatchObject({ code: 'VERSION_MISMATCH', status: 400 });
    const r2 = await asTenant(() => postRevise({
      params: { '0': d.id },
      body: { expectedVersion: '1', authorEmployeeId: E_AUTHOR, ...draftBody({ plannedQuantity: { value: '120', uomId: UOM }, sourceAllocations: [
        { clientLineKey: 'SO-1', sourceKind: 'sales_order', quantity: { value: '80', uomId: UOM }, salesOrderLine: ref(SOL1) },
        { clientLineKey: 'STOCK-1', sourceKind: 'stock', quantity: { value: '40', uomId: UOM }, stockIntent: { purpose: 'inventory_buffer', reason: '常用规格备库' } },
      ] }) },
    })) as Record<string, any>;
    expect(r2.version).toBe(2);
    expect(r2.state).toBe('draft');
    const revs = await pool.query(`select revision_no, content_digest from production_source_draft_revision where tenant_id = $1 and draft_id = $2 order by revision_no`, [TENANT, d.id]);
    expect(revs.rows.map((r) => r.revision_no)).toEqual([1, 2]);
    expect(revs.rows[0].content_digest).not.toBe(revs.rows[1].content_digest);

    const appr = await asTenant(() => postApprove({ params: { '0': d.id }, body: { approverEmployeeId: E_APPROVER, expectedVersion: '2' } })) as Record<string, any>;
    expect(appr.draftVersion).toBe(2);
    // 发布前来源原版本变化（产品 row_version 1→2）→ 400 且不落库
    await pool.query(`update item set row_version = 2 where id = $1`, [ITEM]);
    await expect(asTenant(() => postRelease({ params: { '0': d.id }, body: { idempotencyKey: 'k-changed', actorEmployeeId: E_ACTOR } })))
      .rejects.toMatchObject({ code: 'SOURCE_VERSION_MISMATCH', status: 400 });
    expect((await pool.query(`select count(*)::int as c from production_order where tenant_id = $1`, [TENANT])).rows[0].c).toBe(0);
    expect((await pool.query(`select count(*)::int as c from production_source_origin where tenant_id = $1`, [TENANT])).rows[0].c).toBe(0);
    expect((await pool.query(`select count(*)::int as c from production_source_release where tenant_id = $1`, [TENANT])).rows[0].c).toBe(0);
  });

  it('草稿列表返回账本行；approved 未发布读取为 unreleased', async () => {
    const d = await createDraft();
    await asTenant(() => postApprove({ params: { '0': d.id }, body: { approverEmployeeId: E_APPROVER } }));
    const list = await asTenant(() => getDrafts({})) as Record<string, any>;
    expect(list.total).toBe(1);
    expect(list.items[0].state).toBe('approved');
    const v = await asTenant(() => getIntake({ query: {} })) as Record<string, any>;
    expect(v.status).toBe('unreleased');
    expect(v.confirmed).toBe(false);
    expect(v.source.released).toBeNull();
    expect(v.approval.state).toBe('active');
  });
});
