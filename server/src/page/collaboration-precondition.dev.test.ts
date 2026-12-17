/**
 * collaboration-precondition.dev.test.ts —— B02 协同前置门与悬单任务（真库 PG，无 mock）
 *
 * 覆盖（Q2 T2）：
 *   ① 四段前置 SQL 与 messageCenter 同源一致（计数/合计/段内来源明细）；
 *   ② 创建端点内嵌前置门：报工差异不成立 / 回款已审 / 物料需求非 pending → 400
 *      PRECONDITION_NOT_MET，且不落任务/事件/回执（不把缺失统计成 0 放行）；
 *   ③ 满足前置可创建（含新库正式表来源 material_requisition）；B01 版本 CAS 与缺源校验保持；
 *   ④ 悬单任务批次：任务数与四段计数一致，每任务 1 事件 + 1 回执，sourceKind/sourceId/
 *      sourceVersion 指向真实来源单据；重放幂等不新增。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。
 * 夹具：与 B01 相同，按生产列名建 employee / user_account / command_receipt 与
 * material_requisition 最小夹具（测试库缺这两张表），并执行 0019 迁移 SQL 建 collaboration_event。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createFinalClosingHandlers } from './final-closing.page.js';
import { createMessageCenterHandlers } from './message-center.page.js';
import { queryPendingSegmentCounts } from '../collaboration/pending-sources.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '66666666-6666-4666-8666-666666666666';

const E1 = '11111111-bbbb-4bbb-8bbb-111111111111'; // 发起人（在职）
const ACC_DEFAULT = 'aaaaaaaa-1111-4000-8000-000000000001';
const ACC_E1 = 'aaaaaaaa-1111-4000-8000-000000000002';

const MR_PENDING = '77777777-aaaa-4aaa-8aaa-000000000001';
const MR_APPROVED = '77777777-aaaa-4aaa-8aaa-000000000002';

const MIGRATION_SQL = readFileSync(
  new URL('../../db/migrations/0019_collaboration_event.sql', import.meta.url),
  'utf8',
);

let pool: Pool;
type Handler = (input: unknown) => Promise<unknown>;
let postTask: Handler;
let messageCenter: Handler;
let getPending: Handler;
let postBatch: Handler;
let getCollaboration: Handler;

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

async function seedAll(): Promise<void> {
  // 报工数量差异：PRJ-A 计划 100+20 > 实报 40（悬单）；PRJ-B 计划 50 = 实报 50（不悬）
  await seedRecord('legacy.full.khddPmDetails', 'P1#A', { prjNo: 'PRJ-A', ypczl: '100' });
  await seedRecord('legacy.full.khddPmDetails', 'P1#A2', { prjNo: 'PRJ-A', ypczl: '20' });
  await seedRecord('legacy.full.khddPmDetails', 'P2#B', { prjNo: 'PRJ-B', ypczl: '50' });
  await seedRecord('legacy.full.produceFinishDetails', 'F1', { prjNo: 'PRJ-A', weight: '40' });
  await seedRecord('legacy.full.produceFinishDetails', 'F2', { prjNo: 'PRJ-B', weight: '50' });
  // 仓储待办：1 张入库单 + 2 组出库单（CK1#D1 两行去重为 1 组）
  await seedRecord('legacy.full.clrkdml', 'RK-1', { je: '10' });
  await seedRecord('legacy.full.clckdnr', 'CK-1a', { ckdh: 'CK1', ckbmdm: 'D1' });
  await seedRecord('legacy.full.clckdnr', 'CK-1b', { ckdh: 'CK1', ckbmdm: 'D1' });
  await seedRecord('legacy.full.clckdnr', 'CK-2', { ckdh: 'CK2', ckbmdm: 'D1' });
  // 收付款待审核：HK-1 原码 00（悬）；HK-2 已审（不悬）
  await seedRecord('legacy.full.hkhl', 'HK-1', { auditState: '00' });
  await seedRecord('legacy.full.hkhl', 'HK-2', { auditState: '11' });
  // 物料需求待批：R1 pending（悬）；R2 approved（不悬）
  await pool.query(
    `insert into material_requisition (id, tenant_id, requisition_no, status, row_version, created_at, updated_at)
     values ($1, $3, 'MR-1', 'pending', 1, now(), now()),
            ($2, $3, 'MR-2', 'approved', 1, now(), now())`,
    [MR_PENDING, MR_APPROVED, TENANT],
  );
}

function taskBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: '报工数量差异待核 · 项目 PRJ-A',
    fromRole: '计划岗',
    toRole: '车间主任',
    sourceKind: 'legacy.full.khddPmDetails',
    sourceId: 'P1#A',
    sourceVersion: '1',
    fromEmployeeId: E1,
    ...overrides,
  };
}

async function countsOf(): Promise<{ tasks: number; events: number; receipts: number }> {
  const [t, e, r] = await Promise.all([
    pool.query<{ c: number }>(
      `select count(*)::int c from records_data where tenant_id=$1 and kind='collaborationTask'`, [TENANT]),
    pool.query<{ c: number }>(
      `select count(*)::int c from collaboration_event where tenant_id=$1`, [TENANT]),
    pool.query<{ c: number }>(
      `select count(*)::int c from command_receipt where tenant_id=$1 and command_code='collaboration.task.create'`, [TENANT]),
  ]);
  return { tasks: t.rows[0].c, events: e.rows[0].c, receipts: r.rows[0].c };
}

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(`create table if not exists employee (
    id uuid primary key, tenant_id uuid not null, code varchar(64), name varchar(128),
    status varchar(32), hired_on date, left_on date)`);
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

  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1, 'collaboration-precondition-test', 'active')
     on conflict (tenant_id) do nothing`,
    [TENANT],
  );
  await pool.query(
    `insert into employee (id, tenant_id, code, name, status, hired_on, left_on) values
       ($1,$2,'E101','张计划','active','2020-01-01',null)
     on conflict (id) do nothing`,
    [E1, TENANT],
  );
  await pool.query(
    `insert into user_account (id, tenant_id, created_at, login_name, display_name, status) values
       ($1,$3, now() - interval '2 day', 'svc_default', '服务账号', 'active'),
       ($2,$3, now() - interval '1 day', 'E101', '张计划', 'active')
     on conflict (id) do nothing`,
    [ACC_DEFAULT, ACC_E1, TENANT],
  );

  const closing = createFinalClosingHandlers(pool);
  postTask = closing.get('POST page/collaboration/tasks')!;
  getPending = closing.get('GET page/collaboration/pending')!;
  postBatch = closing.get('POST page/collaboration/pending-batch')!;
  getCollaboration = closing.get('GET page/collaboration')!;
  messageCenter = createMessageCenterHandlers(pool).get('GET page/messageCenter')!;
});

beforeEach(async () => {
  await pool.query('delete from collaboration_event where tenant_id=$1', [TENANT]);
  await pool.query('delete from command_receipt where tenant_id=$1', [TENANT]);
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
  await pool.query('delete from material_requisition where tenant_id=$1', [TENANT]);
});

afterAll(async () => {
  await pool.query('delete from collaboration_event where tenant_id=$1', [TENANT]);
  await pool.query('delete from command_receipt where tenant_id=$1', [TENANT]);
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
  await pool.query('delete from material_requisition where tenant_id=$1', [TENANT]);
  await pool.query('delete from employee where tenant_id=$1', [TENANT]);
  await pool.query('delete from user_account where tenant_id=$1', [TENANT]);
  await pool.query('delete from auth.tenant where tenant_id=$1', [TENANT]);
  await pool.end();
});

describe('B02 协同前置门与悬单任务', () => {
  it('四段计数与 messageCenter 同源一致（1/3/1/1，合计 6）', async () => {
    await seedAll();
    const counts = await queryPendingSegmentCounts(pool, TENANT);
    expect(counts).toEqual({ 'qc-diff': 1, 'wh-task': 3, 'cash-audit': 1, 'req-pending': 1 });

    const mc = await asTenant(() => messageCenter({ query: {} })) as {
      items: Array<{ id: string; count: number }>; total: number;
    };
    expect(mc.total).toBe(6);
    const map = Object.fromEntries(mc.items.map((i) => [i.id, i.count]));
    expect(map).toEqual({ 'qc-diff': 1, 'wh-task': 3, 'cash-audit': 1, 'req-pending': 1 });

    const pending = await asTenant(() => getPending({ query: {} })) as {
      counts: Record<string, number>; total: number; segments: Array<{ id: string; count: number }>;
    };
    expect(pending.total).toBe(6);
    expect(pending.counts).toEqual(counts);
    expect(pending.segments.map((s) => [s.id, s.count])).toEqual([
      ['qc-diff', 1], ['wh-task', 3], ['cash-audit', 1], ['req-pending', 1],
    ]);

    const detail = await asTenant(() => getPending({ query: { segment: 'cash-audit', limit: '10' } })) as {
      itemTotal: number; items: Array<{ sourceKind: string; sourceId: string; sourceVersion: string }>;
    };
    expect(detail.itemTotal).toBe(1);
    expect(detail.items[0]).toMatchObject({
      sourceKind: 'legacy.full.hkhl', sourceId: 'HK-1', sourceVersion: '1',
    });
  });

  it('创建前置门：不满足前置 → 400 且不落任务/事件/回执', async () => {
    await seedAll();
    // 报工差异不成立（PRJ-B 计划 50 = 实报 50）
    await expect(asTenant(() => postTask({
      body: taskBody({ sourceId: 'P2#B' }),
    }))).rejects.toMatchObject({ code: 'PRECONDITION_NOT_MET', status: 400 });
    // 回款流水已审（HK-2 auditState=11）
    await expect(asTenant(() => postTask({
      body: taskBody({ sourceKind: 'legacy.full.hkhl', sourceId: 'HK-2' }),
    }))).rejects.toMatchObject({ code: 'PRECONDITION_NOT_MET', status: 400 });
    // 物料需求非 pending（MR-2 approved）
    await expect(asTenant(() => postTask({
      body: taskBody({
        sourceKind: 'material_requisition', sourceId: MR_APPROVED, sourceVersion: '1',
        fromRole: '计划岗', toRole: '物料审批岗',
      }),
    }))).rejects.toMatchObject({ code: 'PRECONDITION_NOT_MET', status: 400 });

    expect(await countsOf()).toEqual({ tasks: 0, events: 0, receipts: 0 });
  });

  it('满足前置可创建（含正式表来源）；B01 版本 CAS 与缺源校验保持', async () => {
    await seedAll();
    const ok = await asTenant(() => postTask({ body: taskBody() })) as {
      id: string; replayed: boolean; task: Record<string, unknown>;
    };
    expect(ok.replayed).toBe(false);
    expect(ok.task).toMatchObject({
      sourceKind: 'legacy.full.khddPmDetails', sourceId: 'P1#A', sourceVersion: '1',
    });

    const mr = await asTenant(() => postTask({
      body: taskBody({
        title: '物料需求待批 · MR-1', sourceKind: 'material_requisition',
        sourceId: MR_PENDING, sourceVersion: '1', fromRole: '计划岗', toRole: '物料审批岗',
      }),
    })) as { task: Record<string, unknown> };
    expect(mr.task).toMatchObject({
      sourceKind: 'material_requisition', sourceId: MR_PENDING, sourceVersion: '1',
    });

    await expect(asTenant(() => postTask({
      body: taskBody({ sourceVersion: '9' }),
    }))).rejects.toMatchObject({ code: 'SOURCE_VERSION_MISMATCH', status: 400 });
    await expect(asTenant(() => postTask({
      body: taskBody({ sourceKind: 'legacy.full.hkhl', sourceId: 'HK-NOPE' }),
    }))).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND', status: 400 });
    expect(await countsOf()).toEqual({ tasks: 2, events: 2, receipts: 2 });
  });

  it('悬单任务批次：任务数与四段一致，来源指向真单，重放不新增', async () => {
    await seedAll();
    const first = await asTenant(() => postBatch({ body: { fromEmployeeId: E1 } })) as {
      segments: Array<{ id: string; count: number; counted: number; created: number; replayed: number }>;
      total: { count: number; created: number; replayed: number };
      actor: { employeeId: string; name: string };
    };
    expect(first.actor).toEqual({ employeeId: E1, name: '张计划' });
    expect(first.segments.map((s) => [s.id, s.count, s.counted, s.created, s.replayed])).toEqual([
      ['qc-diff', 1, 1, 1, 0],
      ['wh-task', 3, 3, 3, 0],
      ['cash-audit', 1, 1, 1, 0],
      ['req-pending', 1, 1, 1, 0],
    ]);
    expect(first.total).toEqual({ count: 6, created: 6, replayed: 0 });
    expect(await countsOf()).toEqual({ tasks: 6, events: 6, receipts: 6 });

    // 每条任务的来源三件真实存在且版本一致
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where tenant_id=$1 and kind='collaborationTask'`, [TENANT]);
    expect(rows.rows.length).toBe(6);
    for (const row of rows.rows) {
      const d = row.doc;
      expect(String(d.title)).not.toBe('');
      expect(String(d.sourceKind)).not.toBe('');
      expect(String(d.sourceId)).not.toBe('');
      expect(String(d.sourceVersion)).toBe('1');
      expect(d.status).toBe('pending');
      const kind = String(d.sourceKind);
      const id = String(d.sourceId);
      if (kind === 'material_requisition') {
        const src = await pool.query(
          `select 1 from material_requisition where tenant_id=$1 and id::text=$2 and status='pending'`, [TENANT, id]);
        expect(src.rows.length).toBe(1);
      } else {
        const src = await pool.query(
          `select 1 from records_data where tenant_id=$1 and kind=$2 and key=$3`, [TENANT, kind, id]);
        expect(src.rows.length).toBe(1);
      }
    }

    // collaboration 概览聚合正确（B02 同步改为 SQL 聚合）
    const overview = await asTenant(() => getCollaboration({ query: {} })) as {
      total: number; byStatus: Record<string, number>;
    };
    expect(overview.total).toBe(6);
    expect(overview.byStatus.pending).toBe(6);

    // 幂等重放：不新增任务/事件/回执
    const second = await asTenant(() => postBatch({ body: { fromEmployeeId: E1 } })) as {
      total: { count: number; created: number; replayed: number };
    };
    expect(second.total).toEqual({ count: 6, created: 0, replayed: 6 });
    expect(await countsOf()).toEqual({ tasks: 6, events: 6, receipts: 6 });

    // 参数校验
    await expect(asTenant(() => postBatch({ body: {} })))
      .rejects.toMatchObject({ code: 'MISSING_FIELD', status: 400 });
    await expect(asTenant(() => postBatch({ body: { fromEmployeeId: E1, segments: ['nope'] } })))
      .rejects.toMatchObject({ code: 'INVALID_SEGMENT', status: 400 });
  });
});
