/**
 * push-outbox.dev.test.ts —— B04 · IM 推送出站与三路径（真库 PG，无 mock）
 *
 * 覆盖（Q4 §2/§4）：
 *   ① 出站幂等：同一 (tenant, idempotencyKey) 只建一条；重放 replayed=true 不新增行；
 *   ② 失败重试：发送抛错 → status=failed + attempts+1 + last_error；再次发送成功 → sent + msg_id；
 *      已 sent 不重发（replayed=true，attempts 不变）；
 *   ③ 卡片最小化：只含 任务标题 + 承接岗 + 到期 + 深链；不含正文（note）/金额/密钥；
 *   ④ 定向任务（toEmployeeId 非空）卡片无认领深链；岗位池任务（空）带认领深链；
 *   ⑤ 认领首个生效：岗位池任务 PATCH claim 首个成功，第二个 ALREADY_CLAIMED；群里说话不算认领；
 *      办理/批准/关闭一律系统内 PATCH（任务状态唯一写入口），回执落 command_receipt；
 *   ⑥ 出站表载体：im_push_outbox 13 列（不扩 im_archive_message 10 列）。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。该测试库的
 * employee / user_account / command_receipt / collaboration_event / records_data
 * 是早先 B01 夹具留下的最小列形状（缺 tenant_id 等列），本文件在测试库内
 * drop 后按生产真实列重建（测试库专用，生产库不动），再执行 0026 迁移 SQL（幂等）。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createFinalClosingHandlers } from '../page/final-closing.page.js';
import {
  buildTaskCard,
  deriveIdempotencyKey,
  enqueuePush,
  listOutboxByTask,
  sendPushRow,
} from './push-outbox.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '66666666-6666-4666-8666-666666666666';

const E1 = '11111111-bbbb-4bbb-8bbb-111111111111'; // 发起人
const E2 = '22222222-bbbb-4bbb-8bbb-222222222222'; // 承接人 A（岗位池认领者）
const E3 = '33333333-bbbb-4bbb-8bbb-333333333333'; // 承接人 B（第二个认领者）

const ACC_DEFAULT = 'bbbbbbbb-0000-4000-8000-000000000001';
const ACC_E1 = 'bbbbbbbb-0000-4000-8000-000000000002';
const ACC_E2 = 'bbbbbbbb-0000-4000-8000-000000000003';

const MIGRATION_SQL = readFileSync(
  new URL('../../db/migrations/0026_b04_im_push_outbox.sql', import.meta.url),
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

async function createTask(overrides: Record<string, unknown> = {}): Promise<{ id: string; task: Record<string, unknown> }> {
  const r = await asTenant(() => postTask({ body: createBody(overrides) }));
  return r as { id: string; task: Record<string, unknown> };
}

async function patch(id: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await asTenant(() => patchTask({ params: { '0': id }, body }));
  return r as Record<string, unknown>;
}

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  // 测试库最小夹具表：drop 掉历史 B01 残留的最小列形状，按生产真实列重建
  const fixtures: Array<[string, string]> = [
    ['collaboration_event', `
      id uuid primary key default gen_random_uuid(), tenant_id uuid not null, task_id text not null,
      sequence_no bigint not null check (sequence_no > 0), from_status text, to_status text not null,
      actor text not null, command_code varchar(128) not null, receipt_id uuid,
      occurred_at timestamptz not null default now(),
      constraint collaboration_event_tenant_task_seq_uq unique (tenant_id, task_id, sequence_no)`],
    ['command_receipt', `
      id uuid primary key, tenant_id uuid not null, created_at timestamptz not null,
      row_version bigint not null, command_code varchar(128) not null, idempotency_key varchar(128) not null,
      payload_digest varchar(64) not null, actor_id uuid not null, outcome varchar(64) not null,
      completed_at timestamptz`],
    ['records_data', `
      tenant_id uuid not null, kind text not null, key text not null, doc jsonb not null,
      version bigint not null default 1, created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(), primary key (tenant_id, kind, key)`],
    ['employee', `
      id uuid primary key, tenant_id uuid not null, code varchar(64), name varchar(128),
      status varchar(32), hired_on date, left_on date`],
    ['user_account', `
      id uuid primary key, tenant_id uuid not null, created_at timestamptz not null default now(),
      login_name varchar(128), display_name varchar(128), employee_id uuid, status varchar(32)`],
  ];
  for (const [table, cols] of fixtures) {
    await pool.query(`drop table if exists ${table} cascade`);
    await pool.query(`create table ${table} (${cols})`);
  }
  await pool.query(MIGRATION_SQL);

  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1, 'b04-push-outbox-test', 'active')
     on conflict (tenant_id) do nothing`,
    [TENANT],
  );
  await pool.query(
    `insert into employee (id, tenant_id, code, name, status, hired_on, left_on) values
       ($1,$4,'E001','张发起','active','2020-01-01',null),
       ($2,$4,'E002','李承接','active','2020-01-01',null),
       ($3,$4,'E003','王承接','active','2020-01-01',null)
     on conflict (id) do nothing`,
    [E1, E2, E3, TENANT],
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
  await pool.query('delete from im_push_outbox where tenant_id=$1', [TENANT]);
  await pool.query('delete from collaboration_event where tenant_id=$1', [TENANT]);
  await pool.query('delete from command_receipt where tenant_id=$1', [TENANT]);
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
});

afterAll(async () => {
  await pool.query('delete from im_push_outbox where tenant_id=$1', [TENANT]);
  await pool.query('delete from collaboration_event where tenant_id=$1', [TENANT]);
  await pool.query('delete from command_receipt where tenant_id=$1', [TENANT]);
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
  await pool.query('delete from employee where tenant_id=$1', [TENANT]);
  await pool.query('delete from user_account where tenant_id=$1', [TENANT]);
  await pool.end();
});

describe('B04 IM 推送出站与三路径', () => {
  it('卡片最小化：只含 标题+承接岗+到期+深链；不含正文 note 与金额/密钥字样', async () => {
    const card = buildTaskCard({ id: 'COL-1', title: '交期变更确认', toRole: '销售岗', dueAt: '2026-12-31T10:00:00.000Z' });
    expect(card.title).toBe('交期变更确认');
    expect(card.toRole).toBe('销售岗');
    expect(card.dueAt).toBe('2026-12-31T10:00:00.000Z');
    expect(card.deepLink).toContain('taskId=COL-1');
    expect(card.claimLink).toContain('action=claim');
    const text = card.text;
    for (const key of ['协同任务', '承接岗', '到期', '查看', '仅提醒', '发送≠送达≠已读≠已办']) {
      expect(text).toContain(key);
    }
    // 正文/金额/密钥不进卡片
    expect(text).not.toContain('note');
    expect(text).not.toMatch(/金额|amount|secret|密钥|password/i);
  });

  it('定向任务卡片无认领深链；岗位池任务带认领深链（首个生效）', () => {
    const directed = buildTaskCard({ id: 'COL-D', title: '定向确认', toRole: '销售岗', toEmployeeId: E2 });
    expect(directed.claimLink).toBeNull();
    expect(directed.text).not.toContain('action=claim');
    expect(directed.text).not.toContain('认领');

    const poolTask = buildTaskCard({ id: 'COL-P', title: '岗位池认领', toRole: '销售岗', toEmployeeId: null });
    expect(poolTask.claimLink).toContain('action=claim');
    expect(poolTask.text).toContain('认领（岗位池任务首个生效）');
  });

  it('出站幂等：同键重放 replayed=true 不新增行；成功发送后状态 sent + msg_id', async () => {
    const first = await enqueuePush(pool, {
      tenantId: TENANT, taskId: 'COL-1', eventType: 'created', groupId: '@TGS#1YUGY3GV5',
      payload: { text: '卡片文本' },
    });
    expect(first.replayed).toBe(false);
    expect(first.row.status).toBe('pending');
    expect(first.row.attempts).toBe(0);

    const again = await enqueuePush(pool, {
      tenantId: TENANT, taskId: 'COL-1', eventType: 'created', groupId: '@TGS#1YUGY3GV5',
      payload: { text: '卡片文本' },
    });
    expect(again.replayed).toBe(true);
    expect(again.row.id).toBe(first.row.id);
    const count = await pool.query<{ c: number }>(
      'select count(*)::int c from im_push_outbox where tenant_id=$1', [TENANT]);
    expect(count.rows[0].c).toBe(1);

    let sentText = '';
    const sender = async (input: { groupId: string; text: string }) => {
      sentText = input.text;
      return { msgId: 'MSG-9001' };
    };
    const sent = await sendPushRow(pool, first.row, sender);
    expect(sent.row.status).toBe('sent');
    expect(sent.row.msgId).toBe('MSG-9001');
    expect(sent.row.attempts).toBe(1);
    expect(sent.row.sentAt).not.toBeNull();
    expect(sentText).toBe('卡片文本');

    // 已 sent 不重发：replayed=true，attempts 不变
    const reSent = await sendPushRow(pool, sent.row, sender);
    expect(reSent.replayed).toBe(true);
    expect(reSent.row.attempts).toBe(1);
  });

  it('失败重试计数：发送抛错 → failed + attempts+1 + last_error；重试成功后 sent', async () => {
    const { row } = await enqueuePush(pool, {
      tenantId: TENANT, taskId: 'COL-2', eventType: 'overdue', groupId: '@TGS#1YUGY3GV5',
      payload: { text: '重试卡片' },
    });
    const failSender = async () => { throw new Error('im gateway timeout'); };
    const failed = await sendPushRow(pool, row, failSender);
    expect(failed.row.status).toBe('failed');
    expect(failed.row.attempts).toBe(1);
    expect(failed.row.lastError).toContain('timeout');

    const failed2 = await sendPushRow(pool, failed.row, failSender);
    expect(failed2.row.attempts).toBe(2);

    const okSender = async () => ({ msgId: 'MSG-9002' });
    const sent = await sendPushRow(pool, failed2.row, okSender);
    expect(sent.row.status).toBe('sent');
    expect(sent.row.attempts).toBe(3);
    expect(sent.row.lastError).toBeNull();
    expect(sent.row.msgId).toBe('MSG-9002');
  });

  it('认领首个生效：岗位池任务 claim 首个成功，第二个 ALREADY_CLAIMED；群内文本不算认领', async () => {
    await seedSource('3');
    const { id } = await createTask(); // 无 toEmployeeId = 岗位池任务
    const first = await patch(id, { action: 'claim', actorEmployeeId: E2 });
    expect(first.status).toBe('in_progress');
    expect(first.claimedBy).toBe(E2);

    await expect(patch(id, { action: 'claim', actorEmployeeId: E3 }))
      .rejects.toMatchObject({ code: 'ALREADY_CLAIMED', status: 409 });

    // 群内文本只是通知语料，不调 PATCH claim，不改变任务状态
    const before = await pool.query<{ doc: { claimedBy: string } }>(
      `select doc from records_data where tenant_id=$1 and kind='collaborationTask' and key=$2`, [TENANT, id]);
    expect(before.rows[0].doc.claimedBy).toBe(E2);

    // 认领事件 + 回执落 collaboration_event / command_receipt（系统内回执）
    const events = await pool.query<{ command_code: string }>(
      'select command_code from collaboration_event where tenant_id=$1 and task_id=$2 order by sequence_no',
      [TENANT, id]);
    expect(events.rows.map((r) => r.command_code)).toEqual(['collaboration.task.create', 'collaboration.task.claim']);
    const receipts = await pool.query<{ c: number }>(
      'select count(*)::int c from command_receipt where tenant_id=$1', [TENANT]);
    expect(receipts.rows[0].c).toBeGreaterThanOrEqual(2);
  });

  it('办理/关闭一律系统内 PATCH：done 后不可改；出站表只记发送不写任务状态', async () => {
    await seedSource('3');
    const { id } = await createTask({ toEmployeeId: E2 });
    await patch(id, { status: 'in_progress', actorEmployeeId: E2 });
    await patch(id, { status: 'done', actorEmployeeId: E2 });

    // 出站表是「发过什么」的载体，不承载任务状态（13 列；归档表 10 列未动）
    const cols = await pool.query<{ c: number }>(
      `select count(*)::int c from pg_attribute
        where attrelid = 'public.im_push_outbox'::regclass and attnum > 0 and not attisdropped`);
    expect(cols.rows[0].c).toBe(13);

    const rows = await listOutboxByTask(pool, TENANT, id);
    expect(rows).toEqual([]);

    await expect(patch(id, { status: 'blocked', actorEmployeeId: E2 }))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION', status: 409 });
  });

  it('幂等键派生稳定：同任务同事件同群重复入队只一条', async () => {
    const k1 = deriveIdempotencyKey('COL-9', 'created', '@TGS#1YUGY3GV5');
    const k2 = deriveIdempotencyKey('COL-9', 'created', '@TGS#1YUGY3GV5');
    expect(k1).toBe(k2);
    const a = await enqueuePush(pool, {
      tenantId: TENANT, taskId: 'COL-9', eventType: 'created', groupId: '@TGS#1YUGY3GV5',
      payload: { text: 'x' },
    });
    const b = await enqueuePush(pool, {
      tenantId: TENANT, taskId: 'COL-9', eventType: 'created', groupId: '@TGS#1YUGY3GV5',
      payload: { text: 'x' },
    });
    expect(a.replayed).toBe(false);
    expect(b.replayed).toBe(true);
    expect(a.row.id).toBe(b.row.id);
  });
});
