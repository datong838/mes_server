/**
 * collaboration-task.dev.test.ts —— B01 协同任务本体（真库 PG，无 mock）
 *
 * 覆盖（Q2 T1）：
 *   ① 来源校验：缺 sourceId / 来源不存在 / 版本不符 → 400，且不产生任务；
 *   ② 发起员工校验：非真实员工 / 离职员工 → 400；
 *   ③ 独立批准：independentApproval=true 时同人承接 / 同人认领被拒；
 *   ④ 正常创建：六要素落 doc，事件 1 行（sequence=1, null→pending）+ 回执 1 行；
 *      幂等重放返回首次，不重复写事件；
 *   ⑤ 认领/承接：岗位池 claim 首个生效、第二个 ALREADY_CLAIMED；claim/accept 各写 1 事件；
 *   ⑥ done 不可改：关闭后任何迁移/认领都 409；
 *   ⑦ 时限不设默认：dueAt 可空 + dueSource 三值；缺 dueSource / 只有 dueSource 被拒。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。
 * 说明：测试库迁移账本停在 0001–0004/0016，未包含 0005 的 employee / user_account /
 * command_receipt；本文件 beforeAll 按生产真实列建最小夹具表（if not exists），
 * 并执行 0019 迁移 SQL（幂等）建 collaboration_event，保证被测 SQL 与生产同构。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createFinalClosingHandlers } from './final-closing.page.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '55555555-5555-4555-8555-555555555555';

const E1 = '11111111-aaaa-4aaa-8aaa-111111111111'; // 发起人
const E2 = '22222222-aaaa-4aaa-8aaa-222222222222'; // 承接人 A
const E3 = '33333333-aaaa-4aaa-8aaa-333333333333'; // 承接人 B
const E_LEFT = '44444444-aaaa-4aaa-8aaa-444444444444'; // 已离职

const ACC_DEFAULT = 'aaaaaaaa-0000-4000-8000-000000000001';
const ACC_E1 = 'aaaaaaaa-0000-4000-8000-000000000002';
const ACC_E2 = 'aaaaaaaa-0000-4000-8000-000000000003';

const MIGRATION_SQL = readFileSync(
  new URL('../../db/migrations/0019_collaboration_event.sql', import.meta.url),
  'utf8',
);

let pool: Pool;
type Handler = (input: unknown) => Promise<unknown>;
let postTask: Handler;
let patchTask: Handler;

function asTenant<T>(fn: () => Promise<T>): Promise<T> {
  return withRequestContext({ credentialId: 'test-cred', tenantId: TENANT }, fn) as Promise<T>;
}

function createBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: '订单行交期变更确认',
    fromRole: '计划岗',
    toRole: '销售岗',
    sourceKind: 'productionOrder',
    sourceId: 'PO-1',
    sourceVersion: '3',
    fromEmployeeId: E1,
    ...overrides,
  };
}

async function seedSource(version = '3'): Promise<void> {
  await pool.query(
    `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
     values ($1, 'productionOrder', 'PO-1', $2::jsonb, 3, now(), now())
     on conflict (tenant_id, kind, key) do update set doc = excluded.doc`,
    [TENANT, JSON.stringify({ orderNo: 'PO-1', version })],
  );
}

async function createTask(overrides: Record<string, unknown> = {}): Promise<{ id: string; replayed: boolean; task: Record<string, unknown> }> {
  const r = await asTenant(() => postTask({ body: createBody(overrides) }));
  return r as { id: string; replayed: boolean; task: Record<string, unknown> };
}

async function patch(id: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await asTenant(() => patchTask({ params: { '0': id }, body }));
  return r as Record<string, unknown>;
}

async function countEvents(taskId?: string): Promise<number> {
  const r = taskId
    ? await pool.query<{ c: number }>('select count(*)::int c from collaboration_event where tenant_id=$1 and task_id=$2', [TENANT, taskId])
    : await pool.query<{ c: number }>('select count(*)::int c from collaboration_event where tenant_id=$1', [TENANT]);
  return r.rows[0].c;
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
  await pool.query(MIGRATION_SQL);

  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1, 'collaboration-task-test', 'active')
     on conflict (tenant_id) do nothing`,
    [TENANT],
  );
  await pool.query(
    `insert into employee (id, tenant_id, code, name, status, hired_on, left_on) values
       ($1,$5,'E001','张发起','active','2020-01-01',null),
       ($2,$5,'E002','李承接','active','2020-01-01',null),
       ($3,$5,'E003','王承接','active','2020-01-01',null),
       ($4,$5,'E099','赵离职','left','2020-01-01','2026-01-01')
     on conflict (id) do nothing`,
    [E1, E2, E3, E_LEFT, TENANT],
  );
  await pool.query(
    `insert into user_account (id, tenant_id, created_at, login_name, display_name, status) values
       ($1,$4, now() - interval '2 day', 'svc_default', '服务账号', 'active'),
       ($2,$4, now() - interval '1 day', 'E001', '张发起', 'active'),
       ($3,$4, now() - interval '1 day', 'E002', '李承接', 'active')
     on conflict (id) do nothing`,
    [ACC_DEFAULT, ACC_E1, ACC_E2, TENANT],
  );

  const routes = createFinalClosingHandlers(pool);
  postTask = routes.get('POST page/collaboration/tasks')!;
  patchTask = routes.get('PATCH page/collaboration/tasks/{}')!;
});

beforeEach(async () => {
  await pool.query('delete from collaboration_event where tenant_id=$1', [TENANT]);
  await pool.query('delete from command_receipt where tenant_id=$1', [TENANT]);
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
});

afterAll(async () => {
  await pool.query('delete from collaboration_event where tenant_id=$1', [TENANT]);
  await pool.query('delete from command_receipt where tenant_id=$1', [TENANT]);
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
  await pool.query('delete from employee where tenant_id=$1', [TENANT]);
  await pool.query('delete from user_account where tenant_id=$1', [TENANT]);
  await pool.query('delete from auth.tenant where tenant_id=$1', [TENANT]);
  await pool.end();
});

describe('B01 协同任务本体', () => {
  it('缺来源 / 来源不存在 / 版本不符 → 400 且不产生任务', async () => {
    await seedSource('3');
    await expect(asTenant(() => postTask({ body: createBody({ sourceId: undefined }) })))
      .rejects.toMatchObject({ code: 'MISSING_FIELD', status: 400 });
    await expect(asTenant(() => postTask({ body: createBody({ sourceId: 'PO-NOPE' }) })))
      .rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND', status: 400 });
    await expect(asTenant(() => postTask({ body: createBody({ sourceVersion: '2' }) })))
      .rejects.toMatchObject({ code: 'SOURCE_VERSION_MISMATCH', status: 400 });
    const n = await pool.query<{ c: number }>(
      `select count(*)::int c from records_data where tenant_id=$1 and kind='collaborationTask'`, [TENANT]);
    expect(n.rows[0].c).toBe(0);
    expect(await countEvents()).toBe(0);
  });

  it('发起员工非真实/离职 → 400；非法 uuid 不 500', async () => {
    await seedSource();
    await expect(asTenant(() => postTask({ body: createBody({ fromEmployeeId: 'not-a-uuid' }) })))
      .rejects.toMatchObject({ code: 'INVALID_EMPLOYEE', status: 400 });
    await expect(asTenant(() => postTask({ body: createBody({ fromEmployeeId: E_LEFT }) })))
      .rejects.toMatchObject({ code: 'EMPLOYEE_INACTIVE', status: 400 });
  });

  it('独立批准：同人承接（定向）与同人认领（岗位池）都被拒', async () => {
    await seedSource();
    await expect(asTenant(() => postTask({
      body: createBody({ independentApproval: true, toEmployeeId: E1, toRole: '独立审价岗' }),
    }))).rejects.toMatchObject({ code: 'SAME_PERSON_APPROVAL', status: 400 });

    const poolTask = await createTask({ independentApproval: true, toRole: '独立验证岗' });
    await expect(patch(poolTask.id, { action: 'claim', actorEmployeeId: E1 }))
      .rejects.toMatchObject({ code: 'SAME_PERSON_APPROVAL', status: 400 });
    // 他人可认领，但发起人不可关闭
    const claimed = await patch(poolTask.id, { action: 'claim', actorEmployeeId: E2 });
    expect(claimed.status).toBe('in_progress');
    await expect(patch(poolTask.id, { status: 'done', actorEmployeeId: E1 }))
      .rejects.toMatchObject({ code: 'SAME_PERSON_APPROVAL', status: 400 });
  });

  it('正常创建：六要素落 doc + 事件 1 行 + 回执 1 行；幂等重放不重复写', async () => {
    await seedSource('3');
    const r = await createTask({ idempotencyKey: 'b01-create-1', note: '交期由 12-20 改 12-25', independentApproval: false });
    expect(r.replayed).toBe(false);

    const row = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='collaborationTask' and key=$2`, [TENANT, r.id]);
    const doc = row.rows[0].doc;
    expect(doc).toMatchObject({
      sourceKind: 'productionOrder', sourceId: 'PO-1', sourceVersion: '3',
      fromEmployeeId: E1, toEmployeeId: null,
      dueAt: null, dueSource: null, status: 'pending',
    });

    const ev = await pool.query<{
      sequence_no: string; from_status: string | null; to_status: string;
      actor: string; command_code: string; receipt_id: string | null;
    }>(
      `select sequence_no::text, from_status, to_status, actor, command_code, receipt_id::text
         from collaboration_event where tenant_id=$1 and task_id=$2 order by sequence_no`, [TENANT, r.id]);
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0]).toMatchObject({
      sequence_no: '1', from_status: null, to_status: 'pending', actor: E1,
      command_code: 'collaboration.task.create',
    });
    expect(ev.rows[0].receipt_id).toBeTruthy();

    const rc = await pool.query<{ command_code: string; actor_id: string; outcome: string }>(
      `select command_code, actor_id::text, outcome from command_receipt
        where tenant_id=$1 and id=$2`, [TENANT, ev.rows[0].receipt_id]);
    expect(rc.rows[0]).toMatchObject({ command_code: 'collaboration.task.create', outcome: 'posted' });
    // actor_id 通过 login_name = employee.code 映射到 E1 的账号
    expect(rc.rows[0].actor_id).toBe(ACC_E1);

    const again = await createTask({ idempotencyKey: 'b01-create-1' });
    expect(again.replayed).toBe(true);
    expect(again.id).toBe(r.id);
    expect(await countEvents(r.id)).toBe(1);
    const rcCount = await pool.query<{ c: number }>(
      'select count(*)::int c from command_receipt where tenant_id=$1', [TENANT]);
    expect(rcCount.rows[0].c).toBe(1);
  });

  it('岗位池 claim/accept：首个认领生效、第二个被拒；各写 1 条事件', async () => {
    await seedSource();
    const { id } = await createTask(); // toEmployeeId 空 = 岗位池

    const claimed = await patch(id, { action: 'claim', actorEmployeeId: E2 });
    expect(claimed).toMatchObject({ status: 'in_progress', claimedBy: E2, changed: true });

    await expect(patch(id, { action: 'claim', actorEmployeeId: E3 }))
      .rejects.toMatchObject({ code: 'ALREADY_CLAIMED', status: 409 });
    await expect(patch(id, { action: 'accept', actorEmployeeId: E3 }))
      .rejects.toMatchObject({ code: 'NOT_CLAIMED', status: 409 });

    const accepted = await patch(id, { action: 'accept', actorEmployeeId: E2 });
    expect(accepted).toMatchObject({ status: 'in_progress', toEmployeeId: E2, changed: true });

    const ev = await pool.query<{ sequence_no: string; from_status: string; to_status: string; command_code: string }>(
      `select sequence_no::text, from_status, to_status, command_code from collaboration_event
        where tenant_id=$1 and task_id=$2 order by sequence_no`, [TENANT, id]);
    expect(ev.rows.map((x) => x.command_code)).toEqual([
      'collaboration.task.create', 'collaboration.task.claim', 'collaboration.task.accept',
    ]);
    expect(ev.rows.map((x) => `${x.from_status}->${x.to_status}`)).toEqual([
      'null->pending', 'pending->in_progress', 'in_progress->in_progress',
    ]);
    const rc = await pool.query<{ c: number }>('select count(*)::int c from command_receipt where tenant_id=$1', [TENANT]);
    expect(rc.rows[0].c).toBe(3);

    // 定向任务不能走岗位池认领；只有被指派人能 accept
    const directed = await createTask({ toEmployeeId: E3 });
    await expect(patch(directed.id, { action: 'claim', actorEmployeeId: E2 }))
      .rejects.toMatchObject({ code: 'DIRECTED_TASK', status: 409 });
    await expect(patch(directed.id, { action: 'accept', actorEmployeeId: E2 }))
      .rejects.toMatchObject({ code: 'NOT_ASSIGNEE', status: 403 });
    const ok = await patch(directed.id, { action: 'accept', actorEmployeeId: E3 });
    expect(ok).toMatchObject({ status: 'in_progress', toEmployeeId: E3, changed: true });
  });

  it('done 不可改：关闭后再迁移/认领均 409，事件不增', async () => {
    await seedSource();
    const { id } = await createTask({ toEmployeeId: E2 });
    await patch(id, { status: 'in_progress', actorEmployeeId: E2 });
    await patch(id, { status: 'done', actorEmployeeId: E2 });
    const eventsBefore = await countEvents(id);
    expect(eventsBefore).toBe(3);

    await expect(patch(id, { status: 'blocked' })).rejects.toMatchObject({ code: 'INVALID_TRANSITION', status: 409 });
    await expect(patch(id, { status: 'done' })).resolves.toMatchObject({ changed: false, status: 'done' });
    await expect(patch(id, { action: 'accept', actorEmployeeId: E2 }))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION', status: 409 });
    await expect(patch(id, { action: 'claim', actorEmployeeId: E2 }))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION', status: 409 });
    expect(await countEvents(id)).toBe(eventsBefore);

    const row = await pool.query<{ doc: { status: string; history: unknown[] } }>(
      `select doc from records_data where tenant_id=$1 and kind='collaborationTask' and key=$2`, [TENANT, id]);
    expect(row.rows[0].doc.status).toBe('done');
    expect(row.rows[0].doc.history.length).toBeLessThanOrEqual(30);
  });

  it('时限不设默认：dueAt 可空 + dueSource 三值；缺 dueSource / 单独 dueSource 被拒', async () => {
    await seedSource();
    await expect(asTenant(() => postTask({ body: createBody({ dueAt: '2026-12-31T10:00:00.000Z' }) })))
      .rejects.toMatchObject({ code: 'INVALID_DUE_SOURCE', status: 400 });
    await expect(asTenant(() => postTask({ body: createBody({ dueSource: 'manual' }) })))
      .rejects.toMatchObject({ code: 'DUE_SOURCE_WITHOUT_DUE_AT', status: 400 });
    const r = await createTask({ dueAt: '2026-12-31T10:00:00.000Z', dueSource: 'manual' });
    const row = await pool.query<{ doc: { dueAt: string; dueSource: string } }>(
      `select doc from records_data where tenant_id=$1 and kind='collaborationTask' and key=$2`, [TENANT, r.id]);
    expect(row.rows[0].doc).toMatchObject({ dueAt: '2026-12-31T10:00:00.000Z', dueSource: 'manual' });
  });
});
