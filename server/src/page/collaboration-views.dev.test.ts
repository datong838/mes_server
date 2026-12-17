/**
 * collaboration-views.dev.test.ts —— B03 四词边界与派生视图（真库 PG，无 mock）
 *
 * 覆盖（Q3 §4/§5）：
 *   ① 七条硬规则固化（FOUR_WORD_RULES 7 条 / 状态唯一写入口 / 5 个派生视图清单）；
 *   ② 我的待办：岗位池认领前后归属（认领前岗位匹配可见 → 他人认领后原岗位不再可见 → 认领人可见）；
 *      done 不出现；来源计数（派工/协同/审批）来自真表；
 *   ③ 全部交接中：只列 pending/in_progress 且跨域 sourceKind（fromRole≠toRole），done 不出现；
 *   ④ 待办提醒汇总：兜底层四段计数与 messageCenter 同源一致；任务层与兜底层同列且分开计总；
 *   ⑤ 任务讨论 + 消息不改状态：会话挂 taskId，POST conversations/{id}/messages 不写任务 doc/version/
 *      事件/回执，receipt 恒 false；
 *   ⑥ 超期清单：只对有 dueAt 且 dueAt<now 且 status≠done 的任务计算，无 dueAt 不出现并计入 withoutDueAt；
 *   ⑦ 视图全部只读：调用 5 个视图后任务/事件/回执行数不变；
 *   ⑧ 消费端点接线：GET page/collaboration/views 分派、非法 view 400；GET page/my-work 内嵌
 *      derivedViews.myTodo 与 pending.sourceCounts。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。
 * 夹具：按生产列名建 employee / user_account / command_receipt / material_requisition 最小夹具
 * （与 B01/B02 相同），另建本卡视图依赖的 position / employment_assignment / approval_instance /
 * approval_step 最小夹具与本租户数据；tenant 用独立 UUID，不与 B01（5555…）/B02（6666…）冲突。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createFinalClosingHandlers } from './final-closing.page.js';
import { createMessageCenterHandlers } from './message-center.page.js';
import { createMyWorkHandlers } from './my-work.page.js';
import { createConversationsHandlers } from './conversations.page.js';
import {
  DERIVED_VIEW_DEFS,
  DERIVED_VIEW_IDS,
  FOUR_WORD_RULES,
  MESSAGE_CONVERSATION_ROUTES,
  TASK_STATUS_WRITERS,
  getInFlightHandoffsView,
  getMyTodoView,
  getOverdueListView,
  getReminderSummaryView,
  getTaskDiscussionView,
} from '../collaboration/views.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '77777777-7777-4777-8777-777777777777';

const E_FROM = '11111111-dddd-4ddd-8ddd-111111111111'; // 发起人（无岗位）
const E_WS = '22222222-dddd-4ddd-8ddd-222222222222'; // 岗位：车间主任
const E_OTHER = '33333333-dddd-4ddd-8ddd-333333333333'; // 岗位：采购员

const ACC_DEFAULT = 'aaaaaaaa-dddd-4000-8000-000000000001';
const ACC_WS = 'aaaaaaaa-dddd-4000-8000-000000000002';
const ACC_OTHER = 'aaaaaaaa-dddd-4000-8000-000000000003';

const POS_WS = 'aaaaaaa1-aaaa-4aaa-8aaa-111111111111';
const POS_OTHER = 'bbbbbbb1-bbbb-4bbb-8bbb-111111111111';
const DISPATCH_ORDER = 'ccccccc1-cccc-4ccc-8ccc-111111111111';
const DISPATCH_ITEM = 'ccccccc2-cccc-4ccc-8ccc-111111111111';
const APPROVAL_INST = 'ddddddd1-dddd-4ddd-8ddd-111111111111';

const MIGRATION_SQL = readFileSync(
  new URL('../../db/migrations/0019_collaboration_event.sql', import.meta.url),
  'utf8',
);

let pool: Pool;
type Handler = (input: unknown) => Promise<unknown>;
let postTask: Handler;
let patchTask: Handler;
let getViews: Handler;
let getMyWork: Handler;
let getMessageCenter: Handler;
let postConversationMessage: Handler;

function asTenant<T>(fn: () => Promise<T>): Promise<T> {
  return withRequestContext({ credentialId: 'test-cred', tenantId: TENANT }, fn) as Promise<T>;
}

async function seedRecord(kind: string, key: string, doc: Record<string, unknown>): Promise<void> {
  await pool.query(
    `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
     values ($1, $2, $3, $4::jsonb, 1, now(), now())`,
    [TENANT, kind, key, JSON.stringify(doc)],
  );
}

/** 每个用例前的公共夹具：人员/岗位/指派/派工/审批/来源单据。 */
async function seedFixtures(): Promise<void> {
  await pool.query(
    `insert into employee (id, tenant_id, code, name, status, hired_on, left_on) values
       ($1,$4,'E301','张计划','active','2020-01-01',null),
       ($2,$4,'E302','李主任','active','2020-01-01',null),
       ($3,$4,'E303','王采购','active','2020-01-01',null)
     on conflict (id) do nothing`,
    [E_FROM, E_WS, E_OTHER, TENANT],
  );
  await pool.query(
    `insert into user_account (id, tenant_id, created_at, login_name, display_name, status) values
       ($1,$4, now() - interval '3 day', 'svc_default', '服务账号', 'active'),
       ($2,$4, now() - interval '2 day', 'E302', '李主任', 'active'),
       ($3,$4, now() - interval '1 day', 'E303', '王采购', 'active')
     on conflict (id) do nothing`,
    [ACC_DEFAULT, ACC_WS, ACC_OTHER, TENANT],
  );
  await pool.query(
    `insert into position (id, tenant_id, code, name) values
       ($1,$3,'P-WS','车间主任'), ($2,$3,'P-BUY','采购员')
     on conflict (id) do nothing`,
    [POS_WS, POS_OTHER, TENANT],
  );
  await pool.query(
    `insert into employment_assignment (tenant_id, employee_id, position_id, assignment_kind, valid_from, valid_to) values
       ($1,$2::uuid,$3::uuid,'primary','2020-01-01',null),
       ($1,$4::uuid,$5::uuid,'primary','2020-01-01',null)`,
    [TENANT, E_WS, POS_WS, E_OTHER, POS_OTHER],
  );
  // 派工：E_WS 1 条 pending + 1 条 done（只计 pending/accepted）
  await pool.query(
    `insert into dispatch_order (id, tenant_id, dispatch_no, dispatch_date, dispatched_by_employee_id)
     values ($1, $2, 'DP-B03-1', current_date, $3)`,
    [DISPATCH_ORDER, TENANT, E_FROM],
  );
  await pool.query(
    `insert into dispatch_item (id, tenant_id, dispatch_order_id, process_code, assignee_employee_id, status) values
       ($1, $2, $3, 'P10', $4::uuid, 'pending'),
       ('ccccccc3-cccc-4ccc-8ccc-111111111111', $2, $3, 'P20', $4::uuid, 'done')`,
    [DISPATCH_ITEM, TENANT, DISPATCH_ORDER, E_WS],
  );
  // 审批：1 条待批步骤指派给 E_WS 的账号（login_name=E302）
  await pool.query(
    `insert into approval_instance (id, tenant_id, status) values ($1, $2, 'pending')`,
    [APPROVAL_INST, TENANT],
  );
  await pool.query(
    `insert into approval_step (id, tenant_id, instance_id, step_no, assignee_id, decision) values
       ('eeeeeee1-eeee-4eee-8eee-111111111111', $1, $2, 1, $3::uuid, 'pending'),
       ('eeeeeee2-eeee-4eee-8eee-111111111111', $1, $2, 1, $4::uuid, 'approved')`,
    [TENANT, APPROVAL_INST, ACC_WS, ACC_OTHER],
  );
  // 通用来源单据（非前置门约束类型）+ 一条真回款待审来源（验证来源去向映射）
  await seedRecord('b03Source', 'SRC-1', { version: '1' });
  await seedRecord('legacy.full.hkhl', 'HK-1', { auditState: '00' });
}

function taskBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: '报工数量差异待核 · 项目 PRJ-A',
    fromRole: '计划岗',
    toRole: '车间主任',
    sourceKind: 'b03Source',
    sourceId: 'SRC-1',
    sourceVersion: '1',
    fromEmployeeId: E_FROM,
    ...overrides,
  };
}

async function createTask(overrides: Record<string, unknown> = {}): Promise<string> {
  const r = await asTenant(() => postTask({ body: taskBody(overrides) })) as { id: string };
  return r.id;
}

async function patch(id: string, body: Record<string, unknown>): Promise<unknown> {
  return asTenant(() => patchTask({ params: { '0': id }, body }));
}

async function tableCounts(): Promise<{ tasks: number; events: number; receipts: number }> {
  const [t, e, r] = await Promise.all([
    pool.query<{ c: number }>(
      `select count(*)::int c from records_data where tenant_id=$1 and kind='collaborationTask'`, [TENANT]),
    pool.query<{ c: number }>(
      `select count(*)::int c from collaboration_event where tenant_id=$1`, [TENANT]),
    pool.query<{ c: number }>(
      `select count(*)::int c from command_receipt where tenant_id=$1`, [TENANT]),
  ]);
  return { tasks: t.rows[0].c, events: e.rows[0].c, receipts: r.rows[0].c };
}

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(`create table if not exists employee (
    id uuid primary key, tenant_id uuid not null, code varchar(64), name varchar(128),
    status varchar(32), department_id uuid, hired_on date, left_on date)`);
  await pool.query(`create table if not exists user_account (
    id uuid primary key, tenant_id uuid not null, created_at timestamptz not null default now(),
    login_name varchar(128), display_name varchar(128), employee_id uuid, status varchar(32))`);
  await pool.query(`create table if not exists command_receipt (
    id uuid primary key, tenant_id uuid not null, created_at timestamptz not null, row_version bigint not null,
    command_code varchar(128) not null, idempotency_key varchar(128) not null, payload_digest varchar(64) not null,
    actor_id uuid not null, outcome varchar(64) not null, completed_at timestamptz)`);
  await pool.query(`create table if not exists material_requisition (
    id uuid primary key, tenant_id uuid not null, created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(), row_version bigint not null default 1,
    requisition_no varchar(128), requested_on date, requesting_department_id uuid,
    requested_by_id uuid, status varchar(32), source_kind varchar(64), legacy_doc_id text)`);
  await pool.query(MIGRATION_SQL);
  // 本卡视图依赖的最小夹具表（测试库缺 position / employment_assignment / approval_* / labor_*）
  await pool.query(`create table if not exists position (
    id uuid primary key, tenant_id uuid not null, code varchar(64), name varchar(128),
    department_id uuid, group_code varchar(64))`);
  await pool.query(`create table if not exists employment_assignment (
    tenant_id uuid not null, employee_id uuid not null, position_id uuid not null,
    assignment_kind varchar(32), valid_from date, valid_to date)`);
  await pool.query(`create table if not exists approval_instance (
    id uuid primary key, tenant_id uuid not null, status varchar(64) not null default 'pending')`);
  await pool.query(`create table if not exists approval_step (
    id uuid primary key, tenant_id uuid not null, instance_id uuid not null, step_no int not null default 1,
    assignee_id uuid not null, decision varchar(64) not null default 'pending')`);
  await pool.query(`alter table employee add column if not exists department_id uuid`);
  await pool.query(`create table if not exists production_report (
    id uuid primary key, tenant_id uuid, business_date date)`);
  await pool.query(`create table if not exists labor_entry (
    tenant_id uuid, report_id uuid, employee_id uuid)`);
  // my-work 端点会逐张表统计派工类待办基数（生产 5 张表；测试库只建最小空夹具）
  for (const t of ['schedule_assignment', 'schedule_action_assignment', 'schedule_candidate_assignment',
    'improvement_assignment', 'equipment_maintenance_assignment']) {
    await pool.query(`create table if not exists ${t} (tenant_id uuid)`);
  }

  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1, 'collaboration-views-test', 'active')
     on conflict (tenant_id) do nothing`,
    [TENANT],
  );

  const closing = createFinalClosingHandlers(pool);
  postTask = closing.get('POST page/collaboration/tasks')!;
  patchTask = closing.get('PATCH page/collaboration/tasks/{}')!;
  getViews = closing.get('GET page/collaboration/views')!;
  getMyWork = createMyWorkHandlers(pool).get('GET page/my-work')!;
  getMessageCenter = createMessageCenterHandlers(pool).get('GET page/messageCenter')!;
  postConversationMessage = createConversationsHandlers(pool).get('POST conversations/{}/messages')!;
});

beforeEach(async () => {
  await pool.query('delete from collaboration_event where tenant_id=$1', [TENANT]);
  await pool.query('delete from command_receipt where tenant_id=$1', [TENANT]);
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
  await pool.query('delete from approval_step where tenant_id=$1', [TENANT]);
  await pool.query('delete from approval_instance where tenant_id=$1', [TENANT]);
  await pool.query('delete from dispatch_item where tenant_id=$1', [TENANT]);
  await pool.query('delete from dispatch_order where tenant_id=$1', [TENANT]);
  await pool.query('delete from employment_assignment where tenant_id=$1', [TENANT]);
  await pool.query('delete from position where tenant_id=$1', [TENANT]);
  await pool.query('delete from employee where tenant_id=$1', [TENANT]);
  await pool.query('delete from user_account where tenant_id=$1', [TENANT]);
  await seedFixtures();
});

afterAll(async () => {
  await pool.query('delete from collaboration_event where tenant_id=$1', [TENANT]);
  await pool.query('delete from command_receipt where tenant_id=$1', [TENANT]);
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
  await pool.query('delete from approval_step where tenant_id=$1', [TENANT]);
  await pool.query('delete from approval_instance where tenant_id=$1', [TENANT]);
  await pool.query('delete from dispatch_item where tenant_id=$1', [TENANT]);
  await pool.query('delete from dispatch_order where tenant_id=$1', [TENANT]);
  await pool.query('delete from employment_assignment where tenant_id=$1', [TENANT]);
  await pool.query('delete from position where tenant_id=$1', [TENANT]);
  await pool.query('delete from employee where tenant_id=$1', [TENANT]);
  await pool.query('delete from user_account where tenant_id=$1', [TENANT]);
  await pool.query('delete from auth.tenant where tenant_id=$1', [TENANT]);
  await pool.end();
});

describe('B03 四词边界与派生视图', () => {
  it('硬规则固化：七条规则 + 状态唯一写入口 + 5 个派生视图清单', async () => {
    expect(FOUR_WORD_RULES).toHaveLength(7);
    expect(FOUR_WORD_RULES[0]).toContain('状态只写一处');
    expect(FOUR_WORD_RULES[0]).toContain('PATCH page/collaboration/tasks/{}');
    expect(FOUR_WORD_RULES[1]).toContain('消息 ≠ 办理');
    expect(FOUR_WORD_RULES[2]).toContain('交接 ≠ 终态');
    expect(FOUR_WORD_RULES[3]).toContain('待办 ≠ 新表');
    expect(FOUR_WORD_RULES[4]).toContain('会话 ≠ 回执');
    expect(FOUR_WORD_RULES[5]).toContain('不承载任务状态');
    expect(FOUR_WORD_RULES[6]).toContain('唯一真源');
    expect(TASK_STATUS_WRITERS).toEqual(['PATCH page/collaboration/tasks/{}']);
    expect(MESSAGE_CONVERSATION_ROUTES.every((r) => !r.includes('collaboration/tasks'))).toBe(true);
    expect(DERIVED_VIEW_IDS).toEqual(['my-todo', 'in-flight', 'reminder-summary', 'task-discussion', 'overdue']);
    expect(DERIVED_VIEW_DEFS.map((d) => d.id)).toEqual([...DERIVED_VIEW_IDS]);
    expect(DERIVED_VIEW_DEFS.every((d) => d.definition.length > 0 && d.consumers.length > 0)).toBe(true);

    // 端点 meta 暴露同一份规则/清单（可复核，不靠页面写死）
    const meta = await asTenant(() => getViews({ query: { view: 'meta' } })) as {
      ontology: string; rules: string[]; views: Array<{ id: string }>;
      statusWriters: string[]; messageRoutes: string[];
    };
    expect(meta.ontology).toBe('collaborationTask');
    expect(meta.rules).toEqual([...FOUR_WORD_RULES]);
    expect(meta.views.map((v) => v.id)).toEqual([...DERIVED_VIEW_IDS]);
    expect(meta.statusWriters).toEqual(['PATCH page/collaboration/tasks/{}']);
    await expect(asTenant(() => getViews({ query: { view: 'not-a-view' } })))
      .rejects.toMatchObject({ code: 'INVALID_VIEW', status: 400 });
  });

  it('我的待办：岗位池认领前后归属 + done 不出现 + 来源计数', async () => {
    const pooledId = await createTask({ title: '岗位池任务 · 车间主任' });
    const directedToOther = await createTask({
      title: '定向给采购员的任务', toRole: '采购员', toEmployeeId: E_OTHER,
    });

    // 认领前：岗位匹配 → 车间主任 E_WS 可见；采购员 E_OTHER 不可见（岗位池任务不按同名族猜）
    const before = await getMyTodoView(pool, TENANT, { employeeId: E_WS });
    expect(before.view).toBe('my-todo');
    expect(before.positions).toEqual(['车间主任']);
    expect(before.items.map((i) => i.id)).toEqual([pooledId]);
    expect(before.total).toBe(1);
    expect(before.byStatus).toEqual({ pending: 1, in_progress: 0, blocked: 0 });
    expect(before.sourceCounts).toEqual({ dispatch: 1, collaboration: 1, approval: 1 });
    expect(before.sources.map((s) => [s.key, s.count])).toEqual([
      ['dispatch', 1], ['collaboration', 1], ['approval', 1],
    ]);

    const otherBefore = await getMyTodoView(pool, TENANT, { employeeId: E_OTHER });
    expect(otherBefore.items.map((i) => i.id)).toEqual([directedToOther]);
    expect(otherBefore.positions).toEqual(['采购员']);
    expect(otherBefore.sourceCounts).toEqual({ dispatch: 0, collaboration: 1, approval: 0 });

    // 由 E_OTHER 认领岗位池任务：认领后归认领人，原岗位池成员不再可见
    const claimed = await patch(pooledId, { action: 'claim', actorEmployeeId: E_OTHER }) as { status: string };
    expect(claimed.status).toBe('in_progress');
    const wsAfterClaim = await getMyTodoView(pool, TENANT, { employeeId: E_WS });
    expect(wsAfterClaim.items).toHaveLength(0);
    expect(wsAfterClaim.total).toBe(0);
    expect(wsAfterClaim.sourceCounts).toEqual({ dispatch: 1, collaboration: 0, approval: 1 });
    const otherAfterClaim = await getMyTodoView(pool, TENANT, { employeeId: E_OTHER });
    expect(otherAfterClaim.items.map((i) => i.id).sort()).toEqual([directedToOther, pooledId].sort());
    expect(otherAfterClaim.byStatus).toEqual({ pending: 1, in_progress: 1, blocked: 0 });

    // 承接后仍归认领人；关闭（done）后从我的待办消失
    await patch(pooledId, { action: 'accept', actorEmployeeId: E_OTHER });
    const otherAfterAccept = await getMyTodoView(pool, TENANT, { employeeId: E_OTHER });
    expect(otherAfterAccept.items.some((i) => i.id === pooledId)).toBe(true);
    await patch(pooledId, { status: 'done', actorEmployeeId: E_OTHER });
    const otherAfterDone = await getMyTodoView(pool, TENANT, { employeeId: E_OTHER });
    expect(otherAfterDone.items.map((i) => i.id)).toEqual([directedToOther]);
    expect(otherAfterDone.total).toBe(1);

    // 按工号查询等价；缺参 400 / 员工不存在 404
    const byCode = await getMyTodoView(pool, TENANT, { employeeCode: 'E303' });
    expect(byCode.total).toBe(1);
    await expect(getMyTodoView(pool, TENANT, {})).rejects.toMatchObject({ code: 'MISSING_FIELD', status: 400 });
    await expect(getMyTodoView(pool, TENANT, { employeeId: '00000000-0000-4000-8000-000000000000' }))
      .rejects.toMatchObject({ code: 'EMPLOYEE_NOT_FOUND', status: 404 });
  });

  it('全部交接中：只列 pending/in_progress 跨域来源任务；done 与同岗不出现', async () => {
    const pendingId = await createTask({
      title: '收付款待审核 · 流水 HK-1', fromRole: '出纳岗', toRole: '财务复核岗',
      sourceKind: 'legacy.full.hkhl', sourceId: 'HK-1',
    });
    const inProgressId = await createTask({ title: '岗位池任务' });
    await patch(inProgressId, { action: 'claim', actorEmployeeId: E_WS });
    const doneId = await createTask({ title: '已完成任务，不再交接中' });
    await patch(doneId, { status: 'done', actorEmployeeId: E_WS });

    const view = await getInFlightHandoffsView(pool, TENANT);
    expect(view.view).toBe('in-flight');
    expect(view.items.map((i) => i.id).sort()).toEqual([pendingId, inProgressId].sort());
    expect(view.total).toBe(2);
    expect(view.byStatus).toEqual({ pending: 1, in_progress: 1 });
    expect(view.byToRole.slice().sort((a, b) => a.role.localeCompare(b.role))).toEqual([
      { role: '财务复核岗', count: 1 }, { role: '车间主任', count: 1 },
    ].sort((a, b) => a.role.localeCompare(b.role)));
    expect(view.bySourceKind.map((s) => s.sourceKind).sort()).toEqual(['b03Source', 'legacy.full.hkhl']);

    // 来源去向映射：hkhl 落到资金任务页（sourceHref/segment/sourceTitle 来自四段定义，不在前端重写）
    const cash = view.items.find((i) => i.id === pendingId)!;
    expect(cash).toMatchObject({
      sourceKind: 'legacy.full.hkhl', sourceId: 'HK-1',
      segment: 'cash-audit', sourceTitle: '收付款待审核', sourceHref: '#/page/finance-task-route',
    });

    // 过滤 + 分页
    const filtered = await getInFlightHandoffsView(pool, TENANT, { sourceKind: 'legacy.full.hkhl' });
    expect(filtered.items.map((i) => i.id)).toEqual([pendingId]);
    const paged = await getInFlightHandoffsView(pool, TENANT, { limit: 1, offset: 1 });
    expect(paged.items).toHaveLength(1);
    expect(paged.total).toBe(2);
    expect(paged.truncated).toBe(false);
  });

  it('待办提醒汇总：兜底层与 messageCenter 同源一致，任务层为任务视图，两层分开计总', async () => {
    const openId = await createTask({ title: '未结任务' });
    const doneId = await createTask({ title: '已结任务' });
    await patch(doneId, { status: 'done', actorEmployeeId: E_WS });

    const view = await getReminderSummaryView(pool, TENANT);
    const mc = await asTenant(() => getMessageCenter({ query: {} })) as {
      items: Array<{ id: string; count: number }>; total: number;
    };
    // 兜底层（四段 SQL）与 messageCenter 完全一致
    expect(view.fallbackLayer.total).toBe(mc.total);
    expect(view.fallbackLayer.counts).toEqual(Object.fromEntries(mc.items.map((i) => [i.id, i.count])));
    expect(view.fallbackLayer.segments).toHaveLength(4);
    expect(view.fallbackLayer.segments.map((s) => s.id)).toEqual(['qc-diff', 'wh-task', 'cash-audit', 'req-pending']);

    // 任务层：只算 status≠done，按 toRole 分组
    expect(view.taskLayer.total).toBe(1);
    expect(view.taskLayer.byStatus).toEqual({ pending: 1, in_progress: 0, blocked: 0 });
    expect(view.taskLayer.byToRole).toEqual([{ role: '车间主任', count: 1 }]);
    expect(view.taskLayer.items.map((i) => i.id)).toEqual([openId]);

    // items = 任务层分组 + 兜底四段；totals 分开记，不混加
    expect(view.items.map((i) => [i.source, i.id])).toEqual([
      ['task', 'task-role-车间主任'],
      ['fallback', 'qc-diff'], ['fallback', 'wh-task'], ['fallback', 'cash-audit'], ['fallback', 'req-pending'],
    ]);
    expect(view.totals).toEqual({ tasks: 1, fallback: mc.total, sum: 1 + mc.total });
    expect(view.rules[0]).toBe(FOUR_WORD_RULES[1]);
    expect(view.rules[1]).toBe(FOUR_WORD_RULES[6]);
  });

  it('任务讨论与消息不改状态：会话挂 taskId，发消息不写任务 doc/version/事件/回执', async () => {
    const taskId = await createTask({ title: '任务讨论挂载测试' });
    const taskBefore = await pool.query<{ doc: Record<string, unknown>; version: string }>(
      `select doc, version from records_data where tenant_id=$1 and kind='collaborationTask' and key=$2`,
      [TENANT, taskId]);
    const countsBefore = await tableCounts();

    // 会话挂在任务上（conversation.taskId = 任务 id）；未挂任务的通用会话不进入讨论
    await seedRecord('conversation', 'CONV-B03-1', {
      id: 'CONV-B03-1', title: '任务讨论', participantCount: 2,
      lastMessageAt: '2026-12-17T01:00:00.000Z', unreadCount: 0, taskId,
    });
    await seedRecord('conversation', 'CONV-GENERAL', {
      id: 'CONV-GENERAL', title: '通用会话', participantCount: 1,
      lastMessageAt: '2026-12-17T01:05:00.000Z', unreadCount: 0,
    });
    await seedRecord('conversationMessage', 'MSG-B03-1', {
      id: 'MSG-B03-1', conversationId: 'CONV-B03-1', authorId: 'E302', authorName: '李主任',
      content: '已核对排产，待回任务里确认', createdAt: '2026-12-17T01:00:00.000Z',
    });

    const before = await getTaskDiscussionView(pool, TENANT, { taskId });
    expect(before.view).toBe('task-discussion');
    expect(before.taskId).toBe(taskId);
    expect(before.taskStatus).toBe('pending');
    expect(before.conversations.map((c) => c.id)).toEqual(['CONV-B03-1']);
    expect(before.messages.map((m) => [m.id, m.receipt])).toEqual([['MSG-B03-1', false]]);
    expect(before.nonReceipt).toBe(true);

    // 消息端点：发一条讨论消息 — 只写 conversationMessage + 会话摘要，不写任务状态
    const sent = await asTenant(() => postConversationMessage({
      params: { id: 'CONV-B03-1' },
      body: { content: '我确认了（讨论内容不产生状态变更）', authorId: 'E302', authorName: '李主任' },
    })) as { message: { id: string; conversationId: string } };
    expect(sent.message.conversationId).toBe('CONV-B03-1');

    const taskAfter = await pool.query<{ doc: Record<string, unknown>; version: string }>(
      `select doc, version from records_data where tenant_id=$1 and kind='collaborationTask' and key=$2`,
      [TENANT, taskId]);
    expect(taskAfter.rows[0]).toEqual(taskBefore.rows[0]);
    expect(taskAfter.rows[0].version).toBe(taskBefore.rows[0].version);
    expect(await tableCounts()).toEqual(countsBefore);

    // 讨论流出现新消息，但任务状态仍 pending、receipt 仍 false
    const after = await getTaskDiscussionView(pool, TENANT, { taskId });
    expect(after.messages).toHaveLength(2);
    expect(after.messages.map((m) => m.receipt)).toEqual([false, false]);
    expect(after.taskStatus).toBe('pending');
    expect(await tableCounts()).toEqual(countsBefore);

    // 未挂任务的会话不进入任务讨论；缺参 400 / 任务不存在 404
    const generalOnly = await getTaskDiscussionView(pool, TENANT, { taskId });
    expect(generalOnly.messages.every((m) => m.conversationId === 'CONV-B03-1')).toBe(true);
    await expect(getTaskDiscussionView(pool, TENANT, {})).rejects.toMatchObject({ code: 'MISSING_FIELD', status: 400 });
    await expect(getTaskDiscussionView(pool, TENANT, { taskId: 'NO-SUCH-TASK' }))
      .rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });
  });

  it('超期清单：只对有 dueAt 且 dueAt<now 且 status≠done 的任务计算，无到期日不计入', async () => {
    const now = new Date('2026-12-17T02:00:00.000Z');
    const overdueId = await createTask({
      title: '已超期任务',
      dueAt: '2026-12-15T02:00:00.000Z', dueSource: 'manual',
    });
    const futureId = await createTask({
      title: '未到期任务',
      dueAt: '2026-12-20T02:00:00.000Z', dueSource: 'manual',
    });
    const noDueId = await createTask({ title: '无到期日任务' });
    const doneOverdueId = await createTask({
      title: '已超期但已完成',
      dueAt: '2026-12-10T02:00:00.000Z', dueSource: 'manual',
    });
    await patch(doneOverdueId, { status: 'done', actorEmployeeId: E_WS });
    // 非法 dueAt 不得参与逾期计算，单独计数
    await seedRecord('collaborationTask', 'BAD-DUE', {
      title: '脏时限任务', fromRole: '出纳岗', toRole: '财务复核岗', status: 'pending',
      sourceKind: 'b03Source', sourceId: 'SRC-1', sourceVersion: '1',
      fromEmployeeId: E_FROM, toEmployeeId: null, dueAt: 'not-a-date', dueSource: 'manual',
      independentApproval: false, claimedBy: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
    });

    const view = await getOverdueListView(pool, TENANT, { now });
    expect(view.view).toBe('overdue');
    expect(view.items.map((i) => i.id)).toEqual([overdueId]);
    expect(view.items[0].overdueDays).toBe(2);
    expect(view.total).toBe(1);
    // 无到期日的在途任务 2 条（noDueId + BAD-DUE 之外？BAD-DUE 也 dueAt 非空但非法）→ 无到期日只算空 dueAt
    expect(view.withoutDueAt).toBe(1);
    expect(view.invalidDueAt).toBe(1);
    expect(view.items.some((i) => i.id === noDueId)).toBe(false);
    expect(view.items.some((i) => i.id === futureId)).toBe(false);
    expect(view.items.some((i) => i.id === doneOverdueId)).toBe(false);

    // 我的待办仍包含无到期日与未到期任务（超期清单不改变待办口径）
    const todo = await getMyTodoView(pool, TENANT, { employeeId: E_WS, now });
    expect(todo.items.map((i) => i.id).sort()).toEqual([overdueId, futureId, noDueId].sort());
  });

  it('视图全部只读：调用 5 个视图后任务/事件/回执行数不变；消费端点接线正确', async () => {
    const taskId = await createTask({ title: '岗位池任务 · 车间主任' });
    const before = await tableCounts();

    const views = await asTenant(async () => {
      const ids = ['my-todo', 'in-flight', 'reminder-summary', 'task-discussion', 'overdue'];
      const out: Array<Record<string, unknown>> = [];
      for (const v of ids) {
        const q: Record<string, string> = { view: v };
        if (v === 'my-todo') q.employeeCode = 'E302';
        if (v === 'task-discussion') q.taskId = taskId;
        out.push(await getViews({ query: q }) as Record<string, unknown>);
      }
      return out;
    });
    expect(views.map((v) => v.view)).toEqual([...DERIVED_VIEW_IDS]);
    expect(await tableCounts()).toEqual(before);

    // N01 我的工作端点：内嵌 derivedViews.myTodo 与 pending.sourceCounts（派工/协同/审批）
    const mw = await asTenant(() => getMyWork({ query: { employeeCode: 'E302' } })) as {
      employee: { code: string } | null;
      pending: {
        sourceCounts: { dispatch: number; collaboration: number; approval: number };
        collaboration: { view: string; total: number; items: Array<{ id: string }> };
      };
      derivedViews: { myTodo: { view: string; total: number; employee: { code: string } } | null };
    };
    expect(mw.employee?.code).toBe('E302');
    expect(mw.derivedViews.myTodo).toMatchObject({
      view: 'my-todo', total: 1, employee: { code: 'E302' },
    });
    expect(mw.pending.sourceCounts).toEqual({ dispatch: 1, collaboration: 1, approval: 1 });
    expect(mw.pending.collaboration.view).toBe('my-todo');
    expect(mw.pending.collaboration.items.map((i) => i.id)).toEqual([taskId]);

    // 缺参分支仍保持 derivedViews 结构稳定
    const mwEmpty = await asTenant(() => getMyWork({ query: {} })) as {
      derivedViews: { myTodo: unknown }; pending: { sourceCounts: Record<string, number> };
    };
    expect(mwEmpty.derivedViews.myTodo).toBeNull();
    expect(mwEmpty.pending.sourceCounts).toEqual({ dispatch: 0, collaboration: 0, approval: 0 });
  });
});
