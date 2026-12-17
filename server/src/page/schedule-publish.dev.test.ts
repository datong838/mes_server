/**
 * schedule-publish.dev.test.ts —— B05 排程草案 publish 并入状态链（真库 PG，无 mock）
 *
 * 覆盖（任务卡 §3 步骤 4）：
 *   ① 审批人取服务端会话：无请求上下文 401；未绑定员工账号 403；开发免登录会话未绑定 401；
 *      请求体伪造的 by/byCode 不生效（落库操作人 = 会话绑定员工）；
 *   ② publish 单事务：approved→dispatched（records_data CAS）+ command_receipt +
 *      dispatch_order/item/event（action=issued）+ schedule_assignment（status=dispatched）+
 *      schedule_revision（draft→published 经 B07 事件服务写 business_state_event_data）+
 *      schedulePlanRelease（仅读模型快照）；
 *   ③ 锁：dispatched 禁重复发布/退回/删除/ bulk 覆盖；status 端点不得直接迁到 dispatched；
 *   ④ 失败整体回滚（在事务中段用临时 CHECK 约束制造真实失败，断言零半成品）；
 *   ⑤ 开发会话绑定真实员工后可按 dev-session 来源发布；
 *   ⑥ status 评审流转同样从会话取操作人，忽略 body by/byCode；
 *   ⑦ 离职员工 / 非法状态拒绝且不落库。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createScheduleDraftHandlers } from './schedule-drafts.page.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '88888888-8888-4888-8888-888888888888';
const CRED_A = 'aaaa8888-0001-4000-8000-000000000001';
const CRED_UNBOUND = 'aaaa8888-0002-4000-8000-000000000002';
const EMP_OP = '11118888-1111-4111-8111-111111111111';
const EMP_WORK = '22228888-2222-4222-8222-222222222222';
const EMP_LEFT = '33338888-3333-4333-8333-333333333333';
const ACC_OP = '44448888-4444-4444-8444-444444444444';
const SITE = '55558888-5555-4555-8555-555555555555';
const UOM = '66668888-6666-4666-8666-666666666666';
const TEAM = '77778888-7777-4777-8777-777777777777';
const ORDER1 = '8888aaaa-8888-4888-8888-888888888888';
const ORDER2 = '8888bbbb-8888-4888-8888-888888888888';
const WO1 = '9999aaaa-9999-4999-8999-999999999999';
const WO2 = '9999bbbb-9999-4999-8999-999999999999';
const DRAFT_A = 'SC-DRAFT-20261217-01';
const DRAFT_DEV = 'SC-DRAFT-20261217-02';
const DRAFT_ROLLBACK = 'SC-DRAFT-20261217-03';
const DRAFT_DRAFT = 'SC-DRAFT-20261217-04';
const DRAFT_LEFT = 'SC-DRAFT-20261217-05';

const MIGRATION_0022 = readFileSync(
  new URL('../../db/migrations/0022_dispatch_event_issued.sql', import.meta.url),
  'utf8',
);

let pool: Pool;
type Handler = (input: unknown) => Promise<any>;
let publishH: Handler;
let statusH: Handler;
let deleteH: Handler;
let bulkH: Handler;

function withCtx<T>(credentialId: string, fn: () => Promise<T>): Promise<T> {
  return withRequestContext({ tenantId: TENANT, credentialId }, fn);
}

function assignment(date: string, orderNo: string, extra: Record<string, unknown> = {}) {
  return {
    id: `${date}|EMP002|${orderNo}`,
    date, employeeId: EMP_WORK, employeeCode: 'EMP002', employeeName: '作业员乙',
    orderNo, opCode: '8', opName: '冲压', teamCode: '02010201', qty: 30,
    start: '08:00', end: '16:00', shift: '白班', seqNo: 1, ...extra,
  };
}

function draftDoc(id: string, status: string, mergedPlans: Record<string, unknown>) {
  return {
    id, status, version: '1', title: 'B05 测试草案', source: 'ai-schedule-adjust',
    createdAt: '2026-12-17T08:00:00.000Z', updatedAt: '2026-12-17T08:00:00.000Z',
    planDates: Object.keys(mergedPlans), mergedPlans, events: [],
  };
}

async function seedDraft(doc: Record<string, unknown>) {
  await pool.query(`delete from records_data where tenant_id = $1 and kind = 'scheduleDraft' and key = $2`, [TENANT, doc.id]);
  await pool.query(
    `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
     values ($1, 'scheduleDraft', $2, $3::jsonb, 1, now(), now())`,
    [TENANT, doc.id, JSON.stringify(doc)],
  );
}

async function cleanTenant() {
  for (const t of [
    'dispatch_event', 'dispatch_item', 'dispatch_order', 'schedule_assignment',
    'schedule_revision', 'record:none',
  ]) {
    if (t === 'record:none') continue;
    await pool.query(`delete from ${t} where tenant_id = $1`, [TENANT]);
  }
  await pool.query(`delete from records_data where tenant_id = $1 and kind in ('scheduleDraft','schedulePlanRelease','schedulePlanReleaseArchive')`, [TENANT]);
  await pool.query(`delete from business_state_event_data where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from business_state_event where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from business_subject where tenant_id = $1`, [TENANT]);
  await pool.query(`delete from command_receipt where tenant_id = $1`, [TENANT]);
}

beforeAll(async () => {
  pool = new Pool({ connectionString: DB });
  await pool.query(`insert into public.tenant (id, created_at, updated_at, row_version, code, name, timezone, status)
    values ($1, now(), now(), 1, 'B05T', 'B05 测试租户', 'Asia/Shanghai', 'active')
    on conflict (id) do nothing`, [TENANT]);

  // 测试库最小夹具（schedule_assignment 原为单列占位表 → 按生产列重建；另建缺失的 schedule_revision/team/work_operation）
  await pool.query('drop table if exists schedule_assignment cascade');
  await pool.query(`create table schedule_assignment (
    id uuid primary key, tenant_id uuid not null, created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(), row_version bigint not null default 1,
    schedule_revision_id uuid not null, work_operation_id uuid not null, equipment_id uuid,
    team_id uuid, starts_at timestamptz not null, ends_at timestamptz not null,
    planned_qty numeric not null, uom_id uuid not null, status varchar not null default 'planned')`);
  await pool.query(`create table if not exists schedule_revision (
    id uuid primary key, tenant_id uuid not null, created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(), row_version bigint not null default 1,
    site_id uuid not null, revision_no integer not null, horizon_start timestamptz not null,
    horizon_end timestamptz not null, source varchar not null default 'manual', status varchar not null default 'draft',
    unique (tenant_id, id))`);
  await pool.query(`create table if not exists team (
    id uuid primary key, tenant_id uuid not null, site_id uuid, code varchar, name varchar, status varchar)`);
  await pool.query(`create table if not exists work_operation (
    id uuid primary key, tenant_id uuid not null, production_order_id uuid not null, route_step_id uuid,
    sequence_no integer, attempt_no integer default 1, planned_qty numeric, uom_id uuid, status varchar default 'ready')`);
  // 0022：放宽 dispatch_event.action 值域（测试库旧 CHECK 只含 reassign/cancel）
  await pool.query(MIGRATION_0022);

  const handlers = createScheduleDraftHandlers(pool);
  publishH = handlers.get('POST page/schedule-drafts/{}/publish') as Handler;
  statusH = handlers.get('POST page/schedule-drafts/{}/status') as Handler;
  deleteH = handlers.get('POST page/schedule-drafts/delete') as Handler;
  bulkH = handlers.get('POST page/schedule-drafts/bulk') as Handler;

  await pool.query(`insert into employee (id, tenant_id, code, name, status)
    values ($1,$4,'EMP001','张测试','active'), ($2,$4,'EMP002','作业员乙','active'), ($3,$4,'EMP009','离职甲','left')
    on conflict (id) do update set status = excluded.status, code = excluded.code, name = excluded.name`, [EMP_OP, EMP_WORK, EMP_LEFT, TENANT]);
  await pool.query(`insert into user_account (id, tenant_id, created_at, login_name, display_name, employee_id, status)
    values ($1,$2,now(),'EMP001','张测试',$3,'active') on conflict (id) do nothing`, [ACC_OP, TENANT, EMP_OP]);
  await pool.query(`insert into site (id, tenant_id, created_at, updated_at, row_version, code, name, timezone, status)
    values ($1,$2,now(),now(),1,'B05-SITE','B05 工厂','Asia/Shanghai','active') on conflict (id) do nothing`, [SITE, TENANT]);
  await pool.query(`insert into uom (id, tenant_id, code, name) values ($1,$2,'PCS','个') on conflict (id) do nothing`, [UOM, TENANT]);
  await pool.query(`insert into team (id, tenant_id, site_id, code, name, status) values ($1,$2,$3,'02010201','加工甲班','active')
    on conflict (id) do nothing`, [TEAM, TENANT, SITE]);
  await pool.query(`insert into production_order (id, tenant_id, created_at, updated_at, row_version, site_id, order_no, planned_qty, uom_id, status)
    values ($1,$3,now(),now(),1,$4,'PO-B05-001',100,$5,'draft'), ($2,$3,now(),now(),1,$4,'PO-B05-002',80,$5,'draft')
    on conflict (id) do nothing`, [ORDER1, ORDER2, TENANT, SITE, UOM]);
  await pool.query(`insert into work_operation (id, tenant_id, production_order_id, sequence_no, planned_qty, uom_id, status)
    values ($1,$3,$4,1,100,$5,'ready'), ($2,$3,$6,1,80,$5,'ready') on conflict (id) do nothing`, [WO1, WO2, TENANT, ORDER1, UOM, ORDER2]);
  await pool.query(`insert into auth.auth_credential (credential_id, tenant_id, username, password_hash, role, status, staff_id)
    values ($1,$3,'EMP001','$2b$10$ZoWuvBEyIlOhH7CVeANG1OtpMXP7aRYDM2wvjkhI9RhD7vyPWvz0e','user','active',$4), ($2,$3,'unbound','$2b$10$ZoWuvBEyIlOhH7CVeANG1OtpMXP7aRYDM2wvjkhI9RhD7vyPWvz0e','user','active',null)
    on conflict (credential_id) do update set status = excluded.status, staff_id = excluded.staff_id`, [CRED_A, CRED_UNBOUND, TENANT, EMP_OP]);
});

afterAll(async () => {
  delete process.env.DEV_SESSION_EMPLOYEE_CODE;
  await pool.end();
});

beforeEach(async () => {
  delete process.env.DEV_SESSION_EMPLOYEE_CODE;
  delete process.env.DEV_SESSION_EMPLOYEE_ID;
  await cleanTenant();
});

describe('B05 排程 publish 并入状态链', () => {
  it('① 服务端会话拒绝未登录/未绑定账号/未绑定开发会话，请求体伪造不生效', async () => {
    await seedDraft(draftDoc(DRAFT_A, 'approved', { '2026-12-20': { assignments: [assignment('2026-12-20', 'PO-B05-001')] } }));
    // 无请求上下文
    await expect(publishH({ params: { '0': DRAFT_A }, body: { by: '伪造审批人' } }))
      .rejects.toMatchObject({ code: 'NO_SESSION', status: 401 });
    // 真实账号未绑定员工
    await expect(withCtx(CRED_UNBOUND, () => publishH({ params: { '0': DRAFT_A }, body: { by: '伪造审批人' } })))
      .rejects.toMatchObject({ code: 'ACTOR_UNBOUND', status: 403 });
    // 开发免登录会话未绑定员工
    await expect(withCtx('dev-credential', () => publishH({ params: { '0': DRAFT_A }, body: {} })))
      .rejects.toMatchObject({ code: 'SESSION_UNBOUND', status: 401 });
    const c = await pool.query(`select count(*)::int as n from dispatch_order where tenant_id = $1`, [TENANT]);
    expect(c.rows[0].n).toBe(0);
    const d = await pool.query(`select doc->>'status' as s from records_data where tenant_id=$1 and kind='scheduleDraft' and key=$2`, [TENANT, DRAFT_A]);
    expect(d.rows[0].s).toBe('approved');
  });

  it('② 会话操作人发布：同事务写派工/事件/资源预约/修订/回执，伪造 by 不生效', async () => {
    const doc = draftDoc(DRAFT_A, 'approved', {
      '2026-12-20': { assignments: [assignment('2026-12-20', 'PO-B05-001'), assignment('2026-12-20', 'PO-B05-002')] },
      '2026-12-21': { assignments: [assignment('2026-12-21', 'PO-UNMATCHED')] },
    });
    await seedDraft(doc);

    const res = await withCtx(CRED_A, () => publishH({
      params: { '0': DRAFT_A },
      body: { by: '伪造审批人', byCode: '999999', note: 'B05 单测发布' },
    }));

    expect(res.status).toBe('dispatched');
    expect(res.previousStatus).toBe('approved');
    expect(res.publishedBy).toBe('张测试');
    expect(res.publishedByCode).toBe('EMP001');
    expect(res.operatorSource).toBe('credential');
    expect(res.publishedBy).not.toBe('伪造审批人');
    expect(res.dispatchItemCount).toBe(3);
    expect(res.dispatchEventCount).toBe(3);
    expect(res.assignmentCount).toBe(2);
    expect(res.skippedWorkOps).toBe(1);
    expect(res.dispatchOrders.map((x: any) => x.dispatchNo)).toEqual(['PG-20261220-001', 'PG-20261221-001']);
    expect(res.publishedDates).toEqual(['2026-12-20', '2026-12-21']);

    // dispatch_order：操作人 = 会话员工，不采信 body by
    const orders = await pool.query(`select dispatch_no, dispatched_by_employee_id::text as by, status, note from dispatch_order where tenant_id=$1 order by dispatch_no`, [TENANT]);
    expect(orders.rows).toHaveLength(2);
    expect(orders.rows[0].by).toBe(EMP_OP);
    expect(orders.rows[0].status).toBe('issued');
    expect(orders.rows[0].note).toContain('张测试');
    expect(orders.rows[0].note).not.toContain('伪造审批人');

    const items = await pool.query(`select order_no, assignee_employee_id::text as emp, process_code, status from dispatch_item where tenant_id=$1 order by order_no nulls last`, [TENANT]);
    expect(items.rows).toHaveLength(3);
    expect(items.rows.every((r: any) => r.emp === EMP_WORK && r.status === 'pending' && r.process_code === '8')).toBe(true);
    // 未匹配 production_order 的明细仍写 dispatch_item，但不挂 schedule_assignment
    expect(items.rows.some((r: any) => r.order_no === 'PO-UNMATCHED')).toBe(true);

    const events = await pool.query(`select action, by_employee_id::text as by, to_employee_id::text as to_emp from dispatch_event where tenant_id=$1`, [TENANT]);
    expect(events.rows).toHaveLength(3);
    expect(events.rows.every((r: any) => r.action === 'issued' && r.by === EMP_OP && r.to_emp === EMP_WORK)).toBe(true);

    const assigns = await pool.query(`select work_operation_id::text as wo, team_id::text as team, status, planned_qty::text as qty,
        extract(epoch from starts_at)::bigint as s, extract(epoch from ends_at)::bigint as e
      from schedule_assignment where tenant_id=$1 order by work_operation_id`, [TENANT]);
    expect(assigns.rows).toHaveLength(2);
    expect(assigns.rows.map((r: any) => r.wo).sort()).toEqual([WO1, WO2].sort());
    expect(assigns.rows.every((r: any) => r.team === TEAM && r.status === 'dispatched')).toBe(true);
    expect(Number(assigns.rows[0].e)).toBeGreaterThan(Number(assigns.rows[0].s));

    // schedule_revision：draft→published，经 B07 事件服务写 from_state/to_state 非空事件（绑定本次回执）
    const rev = await pool.query(`select id::text as id, revision_no, status, source, horizon_start::text as hs, horizon_end::text as he from schedule_revision where tenant_id=$1`, [TENANT]);
    expect(rev.rows).toHaveLength(1);
    expect(rev.rows[0].status).toBe('published');
    expect(rev.rows[0].revision_no).toBe(1);
    expect(rev.rows[0].id).toBe(res.scheduleRevisionId);
    const evd = await pool.query(`select from_state, to_state, receipt_id::text as rid, actor_id::text as aid from business_state_event_data where tenant_id=$1 and receipt_id=$2`, [TENANT, res.receiptId]);
    expect(evd.rows).toHaveLength(1);
    expect(evd.rows[0]).toMatchObject({ from_state: 'draft', to_state: 'published', aid: ACC_OP });
    const subj = await pool.query(`select subject_kind, doc_type, doc_no from business_subject where tenant_id=$1 and object_id=$2`, [TENANT, res.scheduleRevisionId]);
    expect(subj.rows[0]).toMatchObject({ subject_kind: 'schedule_revision', doc_type: 'schedule_revision' });
    expect(subj.rows[0].doc_no).toContain('SR-20261220-001');

    // 回执
    const rc = await pool.query(`select command_code, idempotency_key, actor_id::text as actor from command_receipt where tenant_id=$1 and id=$2`, [TENANT, res.receiptId]);
    expect(rc.rows[0]).toMatchObject({ command_code: 'schedule.publishDraft', actor: ACC_OP });

    // 草案 CAS approved→dispatched；发布记录取会话操作人
    const d = await pool.query(`select doc from records_data where tenant_id=$1 and kind='scheduleDraft' and key=$2`, [TENANT, DRAFT_A]);
    expect(d.rows[0].doc.status).toBe('dispatched');
    expect(String(d.rows[0].doc.version)).toBe('2');
    expect(d.rows[0].doc.published.by).toBe('张测试');
    expect(d.rows[0].doc.published.byCode).toBe('EMP001');
    expect(d.rows[0].doc.published.dispatchOrders).toHaveLength(2);
    expect(d.rows[0].doc.events.at(-1).type).toBe('dispatched');
    expect(d.rows[0].doc.events.at(-1).by).toBe('张测试');

    // 读模型快照仍写（只作排程台/AI 读模型），带派工单与修订引用
    const rel = await pool.query(`select key, doc->'release'->>'dispatchNo' as dno, doc->'release'->>'scheduleRevisionId' as srid, doc->'release'->>'publishedBy' as by from records_data where tenant_id=$1 and kind='schedulePlanRelease' order by key`, [TENANT]);
    expect(rel.rows).toHaveLength(2);
    expect(rel.rows[0]).toMatchObject({ key: '2026-12-20', dno: 'PG-20261220-001', srid: res.scheduleRevisionId, by: '张测试' });
  });

  it('③ 已发布锁定：重复发布/退回/删除/ bulk 覆盖均拒绝；status 端点不能进入 dispatched', async () => {
    await seedDraft(draftDoc(DRAFT_A, 'approved', { '2026-12-20': { assignments: [assignment('2026-12-20', 'PO-B05-001')] } }));
    const first = await withCtx(CRED_A, () => publishH({ params: { '0': DRAFT_A }, body: {} }));
    expect(first.status).toBe('dispatched');
    const before = await pool.query(`select (select count(*) from dispatch_order where tenant_id=$1)::int o,
      (select count(*) from dispatch_item where tenant_id=$1)::int i,
      (select count(*) from schedule_assignment where tenant_id=$1)::int a,
      (select count(*) from command_receipt where tenant_id=$1)::int r`, [TENANT]);

    await expect(withCtx(CRED_A, () => publishH({ params: { '0': DRAFT_A }, body: {} })))
      .rejects.toMatchObject({ code: 'DRAFT_LOCKED', status: 409 });
    await expect(withCtx(CRED_A, () => statusH({ params: { '0': DRAFT_A }, body: { status: 'draft' } })))
      .rejects.toMatchObject({ code: 'DRAFT_LOCKED', status: 409 });
    await expect(withCtx(CRED_A, () => statusH({ params: { '0': DRAFT_A }, body: { status: 'dispatched' } })))
      .rejects.toMatchObject({ code: 'E_USE_PUBLISH', status: 400 });
    await expect(withCtx(CRED_A, () => deleteH({ body: { id: DRAFT_A } })))
      .rejects.toMatchObject({ code: 'DRAFT_LOCKED', status: 409 });
    await expect(withCtx(CRED_A, () => bulkH({ body: { items: [{ id: DRAFT_A, title: '覆盖', status: 'draft' }] } })))
      .rejects.toMatchObject({ code: 'DRAFT_LOCKED', status: 409 });

    const after = await pool.query(`select (select count(*) from dispatch_order where tenant_id=$1)::int o,
      (select count(*) from dispatch_item where tenant_id=$1)::int i,
      (select count(*) from schedule_assignment where tenant_id=$1)::int a,
      (select count(*) from command_receipt where tenant_id=$1)::int r`, [TENANT]);
    expect(after.rows[0]).toEqual(before.rows[0]);
    const d = await pool.query(`select doc from records_data where tenant_id=$1 and kind='scheduleDraft' and key=$2`, [TENANT, DRAFT_A]);
    expect(d.rows[0].doc.status).toBe('dispatched');
    expect(d.rows[0].doc.title).toBe('B05 测试草案');
  });

  it('④ 事务回滚：中段真实失败后无派工/预约/回执/事件/快照半成品，重试可成功', async () => {
    await seedDraft(draftDoc(DRAFT_ROLLBACK, 'approved', { '2026-12-20': { assignments: [assignment('2026-12-20', 'PO-B05-001')] } }));
    // 临时约束：让 schedule_assignment 插入（事务中段）真实失败（NOT VALID 只约束新写入，不影响既有行）
    await pool.query(`alter table schedule_assignment add constraint tmp_b05_fail check (planned_qty < 0) not valid`);
    try {
      await expect(withCtx(CRED_A, () => publishH({ params: { '0': DRAFT_ROLLBACK }, body: {} }))).rejects.toThrow();
    } finally {
      await pool.query(`alter table schedule_assignment drop constraint if exists tmp_b05_fail`);
    }
    const dirty = await pool.query(`select
      (select count(*) from dispatch_order where tenant_id=$1)::int o,
      (select count(*) from dispatch_item where tenant_id=$1)::int i,
      (select count(*) from dispatch_event where tenant_id=$1)::int e,
      (select count(*) from schedule_assignment where tenant_id=$1)::int a,
      (select count(*) from schedule_revision where tenant_id=$1)::int sr,
      (select count(*) from command_receipt where tenant_id=$1)::int r,
      (select count(*) from business_state_event_data where tenant_id=$1)::int ev,
      (select count(*) from records_data where tenant_id=$1 and kind='schedulePlanRelease')::int pr`, [TENANT]);
    expect(dirty.rows[0]).toEqual({ o: 0, i: 0, e: 0, a: 0, sr: 0, r: 0, ev: 0, pr: 0 });
    const d = await pool.query(`select doc from records_data where tenant_id=$1 and kind='scheduleDraft' and key=$2`, [TENANT, DRAFT_ROLLBACK]);
    expect(d.rows[0].doc.status).toBe('approved');
    expect(String(d.rows[0].doc.version)).toBe('1');

    const ok = await withCtx(CRED_A, () => publishH({ params: { '0': DRAFT_ROLLBACK }, body: {} }));
    expect(ok.status).toBe('dispatched');
    expect(ok.assignmentCount).toBe(1);
  });

  it('⑤ 非法状态与离职员工拒绝且不落库；开发会话绑定真实员工后按 dev-session 发布', async () => {
    await seedDraft(draftDoc(DRAFT_DRAFT, 'draft', { '2026-12-20': { assignments: [assignment('2026-12-20', 'PO-B05-001')] } }));
    await expect(withCtx(CRED_A, () => publishH({ params: { '0': DRAFT_DRAFT }, body: {} })))
      .rejects.toMatchObject({ code: 'E_INVALID_STATE', status: 409 });
    await seedDraft(draftDoc(DRAFT_LEFT, 'approved', { '2026-12-20': { assignments: [assignment('2026-12-20', 'PO-B05-001', { employeeId: EMP_LEFT, employeeCode: 'EMP009', employeeName: '离职甲' })] } }));
    await expect(withCtx(CRED_A, () => publishH({ params: { '0': DRAFT_LEFT }, body: {} })))
      .rejects.toMatchObject({ code: 'E_BAD_PLAN', status: 409 });
    let c = await pool.query(`select count(*)::int as n from dispatch_order where tenant_id=$1`, [TENANT]);
    expect(c.rows[0].n).toBe(0);

    // 开发免登录会话 + 服务端绑定真实员工
    await seedDraft(draftDoc(DRAFT_DEV, 'approved', { '2026-12-20': { assignments: [assignment('2026-12-20', 'PO-B05-001')] } }));
    process.env.DEV_SESSION_EMPLOYEE_CODE = 'EMP001';
    const res = await withCtx('dev-credential', () => publishH({ params: { '0': DRAFT_DEV }, body: { by: '浏览器伪造', byCode: '000' } }));
    expect(res.status).toBe('dispatched');
    expect(res.operatorSource).toBe('dev-session');
    expect(res.publishedBy).toBe('张测试');
    const o = await pool.query(`select dispatched_by_employee_id::text as by, note from dispatch_order where tenant_id=$1`, [TENANT]);
    expect(o.rows[0].by).toBe(EMP_OP);
    expect(o.rows[0].note).not.toContain('浏览器伪造');
  });

  it('⑥ 评审流转（status）同样取服务端会话，忽略请求体 by/byCode', async () => {
    await seedDraft(draftDoc(DRAFT_DRAFT, 'draft', { '2026-12-20': { assignments: [assignment('2026-12-20', 'PO-B05-001')] } }));
    await expect(statusH({ params: { '0': DRAFT_DRAFT }, body: { status: 'reviewing', by: '伪造' } }))
      .rejects.toMatchObject({ code: 'NO_SESSION', status: 401 });
    const r = await withCtx(CRED_A, () => statusH({ params: { '0': DRAFT_DRAFT }, body: { status: 'reviewing', by: '伪造', byCode: '999', note: '提交评审' } }));
    expect(r.status).toBe('reviewing');
    expect(r.by).toBe('张测试');
    expect(r.byCode).toBe('EMP001');
    expect(r.operatorSource).toBe('credential');
    const d = await pool.query(`select doc from records_data where tenant_id=$1 and kind='scheduleDraft' and key=$2`, [TENANT, DRAFT_DRAFT]);
    const ev = d.rows[0].doc.events.at(-1);
    expect(ev).toMatchObject({ type: 'submitted', by: '张测试', byCode: 'EMP001' });
    expect(ev.by).not.toBe('伪造');
  });
});
