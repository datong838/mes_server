/**
 * state/businessStateEvent.dev.test.ts —— B07 状态机登记表与单据事件写入服务（真库 PG，无 mock）
 *
 * 覆盖任务卡 §3 步骤 3/4/6 验证：
 *   ① transition 成功：CAS 改状态，同事务写 command_receipt + business_state_event(_data)，
 *      from_state/to_state/actor_id/occurred_at/reason/receipt_id 六列齐；status 可反查 receipt_id；
 *   ② 单据级主体粒度：business_subject 写 doc_type/doc_no，多次流转 sequence_no 递增；
 *   ③ CAS 冲突拒绝（STATE_CAS_CONFLICT 409）且整体回滚：不留孤立回执、不写事件、状态不变；
 *   ④ 缺 receipt_id 拒绝（RECEIPT_REQUIRED 400）且状态不变；
 *   ⑤ 同幂等键同摘要重放返回原回执/事件（replayed=true），不重复改状态/不重复写事件；
 *      同键异摘要 → IDEMPOTENCY_CONFLICT 409，状态与事件不变；
 *   ⑥ 登记表校验：未登记主体 / 不在值域 / 非法流转边 400；
 *   ⑦ 迁移 0021：4 张无 CHECK 表补 NOT VALID CHECK 对新写入生效、不校验历史值；迁移可回滚。
 *
 * 测试库：MES_TEST_DATABASE_URL（默认 mes_shard_01_test）。事件表在测试库按生产列建最小夹具（无分区）。
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import {
  transitionBusinessState, writeStateTransitionInTx, listStateTransitions, getStateMachine,
  type TransitionCommandInput,
} from './businessStateEvent.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '88888888-8888-4888-8888-888888888888';

const ACC_1 = 'bbbbbbbb-3333-4000-8000-000000000001';
const ACC_2 = 'bbbbbbbb-3333-4000-8000-000000000002';
const ACC_MISSING = 'bbbbbbbb-3333-4000-8000-0000000000ff';

const DRAFT_1 = 'dddddddd-1111-4111-8111-111111111111';
const DRAFT_2 = 'dddddddd-2222-4222-8222-222222222222';
const DRAFT_3 = 'dddddddd-3333-4333-8333-333333333333';
const REV = 'eeeeeeee-1111-4111-8111-111111111111';

const MIGRATION_SQL = readFileSync(
  new URL('../../db/migrations/0021_business_state_machine.sql', import.meta.url),
  'utf8',
);

let pool: Pool;

const CLEAN_TABLES = [
  'business_state_event_data', 'business_state_event', 'command_receipt', 'business_subject',
  'production_source_draft', 'material_requisition', 'material_requisition_line',
  'legal_entity', 'supplier_agreement_revision',
];

async function cleanTenant(): Promise<void> {
  for (const t of CLEAN_TABLES) {
    try { await pool.query(`delete from ${t} where tenant_id = $1`, [TENANT]); } catch { /* 表可能尚未建 */ }
  }
}

async function seed(): Promise<void> {
  await pool.query(
    `insert into tenant (id, created_at, updated_at, row_version, code, name, timezone, status)
     values ($1, now(), now(), 1, 'T-B07', 'B07 测试租户', 'Asia/Shanghai', 'active')
     on conflict (id) do nothing`,
    [TENANT],
  );
  await pool.query(
    `insert into user_account (id, tenant_id, created_at, login_name, display_name, status) values
       ($1,$3,now(),'S101','计划经办甲','active'),
       ($2,$3,now(),'S102','计划批准乙','active')
     on conflict (id) do nothing`,
    [ACC_1, ACC_2, TENANT],
  );
  await pool.query(
    `insert into production_source_draft (id, tenant_id, draft_no, state, version, current_revision_id, created_by)
     values
       ($1,$5,'PSD-B07-01','draft',1,$4,$6),
       ($2,$5,'PSD-B07-02','approved',1,$4,$6),
       ($3,$5,'PSD-B07-03','approved',1,$4,$6)
     on conflict (id) do nothing`,
    [DRAFT_1, DRAFT_2, DRAFT_3, REV, TENANT, ACC_1],
  );
}

async function eventCount(): Promise<number> {
  const r = await pool.query<{ c: number }>(
    `select count(*)::int as c from business_state_event_data where tenant_id = $1`, [TENANT]);
  return r.rows[0].c;
}

async function receiptCount(): Promise<number> {
  const r = await pool.query<{ c: number }>(
    `select count(*)::int as c from command_receipt where tenant_id = $1`, [TENANT]);
  return r.rows[0].c;
}

function cmd(overrides: Partial<TransitionCommandInput> = {}): TransitionCommandInput {
  return {
    tenantId: TENANT,
    subjectKind: 'production_source_draft',
    objectId: DRAFT_1,
    docNo: 'PSD-B07-01',
    fromState: 'draft',
    toState: 'approved',
    actorId: ACC_2,
    reason: 'B07 单测：独立批准草稿',
    commandCode: 'test.approveSource',
    idempotencyKey: 'k-1',
    ...overrides,
  };
}

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  // 最小夹具（与生产列对齐；事件数据表测试库不分区）
  await pool.query(`create table if not exists business_state_event (
    id uuid primary key, tenant_id uuid not null, created_at timestamptz not null default now(),
    subject_id uuid not null, sequence_no bigint not null)`);
  await pool.query(`create table if not exists business_state_event_data (
    id uuid not null, tenant_id uuid not null, created_at timestamptz not null default now(),
    row_version bigint not null default 1, subject_id uuid not null, sequence_no bigint not null,
    from_state varchar(64), to_state varchar(64) not null, actor_id uuid not null,
    occurred_at timestamptz not null, reason text, receipt_id uuid not null,
    primary key (tenant_id, id, created_at))`);
  await pool.query(`create table if not exists business_subject (
    id uuid primary key, tenant_id uuid not null, created_at timestamptz default now(),
    row_version bigint default 1, subject_kind varchar(64) not null, object_id uuid not null)`);
  await pool.query(`create table if not exists command_receipt (
    id uuid primary key, tenant_id uuid not null, created_at timestamptz default now(),
    row_version bigint default 1, command_code varchar(128) not null, idempotency_key varchar(128) not null,
    payload_digest varchar(64) not null, actor_id uuid not null, outcome varchar(64) not null,
    completed_at timestamptz)`);
  await pool.query(`create table if not exists production_source_draft (
    id uuid primary key, tenant_id uuid not null, draft_no varchar(64) not null,
    state varchar(24) not null default 'draft', version bigint not null default 1,
    current_revision_id uuid not null, created_by uuid not null,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now())`);
  await pool.query(`create table if not exists material_requisition (
    id uuid primary key, tenant_id uuid, status text)`);
  await pool.query(`create table if not exists material_requisition_line (
    id uuid primary key, tenant_id uuid, status text)`);
  await pool.query(`create table if not exists legal_entity (
    id uuid primary key, tenant_id uuid, status text)`);
  await pool.query(`create table if not exists supplier_agreement_revision (
    id uuid primary key, tenant_id uuid, status text)`);
  await pool.query(MIGRATION_SQL);
});

beforeEach(async () => {
  await cleanTenant();
  await seed();
});

afterAll(async () => {
  await cleanTenant();
  await pool.end();
});

describe('B07 状态机登记表与单据事件写入服务', () => {
  it('transition 成功：CAS 改状态 + 同事务写回执与事件六列齐，可由 status 反查 receipt_id', async () => {
    const res = await transitionBusinessState(pool, cmd());
    expect(res.replayed).toBe(false);
    expect(res.fromState).toBe('draft');
    expect(res.toState).toBe('approved');
    expect(res.sequenceNo).toBe(1);

    const d = await pool.query(`select state from production_source_draft where tenant_id = $1 and id = $2`, [TENANT, DRAFT_1]);
    expect(d.rows[0].state).toBe('approved');

    const e = await pool.query(
      `select d.from_state, d.to_state, d.actor_id::text as actor_id, d.occurred_at, d.reason,
              d.receipt_id::text as receipt_id, s.subject_kind, s.doc_type, s.doc_no
         from business_state_event_data d
         join business_state_event ev on ev.tenant_id = d.tenant_id and ev.id = d.id and ev.created_at = d.created_at
         join business_subject s on s.tenant_id = d.tenant_id and s.id = d.subject_id
        where d.tenant_id = $1 and d.receipt_id = $2`,
      [TENANT, res.receiptId],
    );
    expect(e.rows).toHaveLength(1);
    const row = e.rows[0];
    expect(row.from_state).toBe('draft');
    expect(row.to_state).toBe('approved');
    expect(row.actor_id).toBe(ACC_2);
    expect(row.receipt_id).toBe(res.receiptId);
    expect(row.reason).toContain('独立批准');
    expect(row.subject_kind).toBe('production_source_draft');
    expect(row.doc_type).toBe('production_source_draft');
    expect(row.doc_no).toBe('PSD-B07-01');
    expect(row.occurred_at).toBeInstanceOf(Date);

    // 由 status 反查 receipt_id（事件六列 + 回执命令号）
    const back = await pool.query(
      `select cr.id::text as receipt_id, cr.command_code, cr.idempotency_key, cr.outcome
         from business_state_event_data d join command_receipt cr on cr.tenant_id = d.tenant_id and cr.id = d.receipt_id
        where d.tenant_id = $1 and d.to_state = 'approved' and d.subject_id = $2`,
      [TENANT, res.subjectId],
    );
    expect(back.rows[0]).toMatchObject({
      receipt_id: res.receiptId, command_code: 'test.approveSource', idempotency_key: 'k-1', outcome: 'completed',
    });

    const timeline = await listStateTransitions(pool, TENANT, { objectId: DRAFT_1 });
    expect(timeline).toHaveLength(1);
    expect(timeline[0]).toMatchObject({ from_state: 'draft', to_state: 'approved', receipt_id: res.receiptId });
  });

  it('单据级主体粒度：同一草稿第二次流转 sequence_no=2 递增，doc_type/doc_no 可查', async () => {
    const first = await transitionBusinessState(pool, cmd());
    const second = await transitionBusinessState(pool, cmd({
      fromState: 'approved', toState: 'released',
      reason: 'B07 单测：整单发布', commandCode: 'test.releaseOrder', idempotencyKey: 'k-2',
    }));
    expect(second.subjectId).toBe(first.subjectId);
    expect(second.sequenceNo).toBe(2);
    const s = await pool.query(
      `select subject_kind, doc_type, doc_no from business_subject where tenant_id = $1 and id = $2`,
      [TENANT, first.subjectId],
    );
    expect(s.rows[0]).toEqual({ subject_kind: 'production_source_draft', doc_type: 'production_source_draft', doc_no: 'PSD-B07-01' });
    const timeline = await listStateTransitions(pool, TENANT, { objectId: DRAFT_1 });
    expect(timeline.map((x: any) => `${x.from_state}->${x.to_state}#${x.sequence_no}`))
      .toEqual(['draft->approved#1', 'approved->released#2']);
    // 事件行成对：event 与 data 同 id/同 created_at
    const cnt = await pool.query(`select count(*)::int as c from business_state_event where tenant_id = $1`, [TENANT]);
    expect(cnt.rows[0].c).toBe(2);
  });

  it('CAS 冲突拒绝（409 STATE_CAS_CONFLICT）且整体回滚：不留孤立回执、不写事件、状态不变', async () => {
    // DRAFT_2 初始已是 approved，用 draft→approved 触发 CAS 失败
    await expect(transitionBusinessState(pool, cmd({
      objectId: DRAFT_2, fromState: 'draft', toState: 'approved', idempotencyKey: 'k-cas',
    }))).rejects.toMatchObject({ code: 'STATE_CAS_CONFLICT', status: 409 });
    const d = await pool.query(`select state from production_source_draft where tenant_id = $1 and id = $2`, [TENANT, DRAFT_2]);
    expect(d.rows[0].state).toBe('approved');
    expect(await receiptCount()).toBe(0);
    expect(await eventCount()).toBe(0);
    const subjects = await pool.query(`select count(*)::int as c from business_subject where tenant_id = $1`, [TENANT]);
    expect(subjects.rows[0].c).toBe(0);
  });

  it('缺 receipt_id 拒绝（400 RECEIPT_REQUIRED）且状态不变', async () => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await expect(writeStateTransitionInTx(client, {
        tenantId: TENANT, subjectKind: 'production_source_draft', objectId: DRAFT_1, docNo: 'PSD-B07-01',
        table: 'production_source_draft', statusColumn: 'state',
        fromState: 'draft', toState: 'approved', actorId: ACC_2, reason: '缺回执', receiptId: '',
      })).rejects.toMatchObject({ code: 'RECEIPT_REQUIRED', status: 400 });
      await client.query('rollback');
    } finally {
      client.release();
    }
    const d = await pool.query(`select state from production_source_draft where tenant_id = $1 and id = $2`, [TENANT, DRAFT_1]);
    expect(d.rows[0].state).toBe('draft');
    expect(await eventCount()).toBe(0);
  });

  it('同键同摘要重放 replayed=true 不重复写；同键异摘要 409 IDEMPOTENCY_CONFLICT 状态与事件不变', async () => {
    const first = await transitionBusinessState(pool, cmd());
    const again = await transitionBusinessState(pool, cmd());
    expect(again.replayed).toBe(true);
    expect(again.receiptId).toBe(first.receiptId);
    expect(again.eventId).toBe(first.eventId);
    expect(again.sequenceNo).toBe(1);
    expect(await receiptCount()).toBe(1);
    expect(await eventCount()).toBe(1);

    await expect(transitionBusinessState(pool, cmd({
      objectId: DRAFT_2, fromState: 'approved', toState: 'released', docNo: 'PSD-B07-02',
      reason: '同键不同请求', idempotencyKey: 'k-1',
    }))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', status: 409 });
    const d2 = await pool.query(`select state from production_source_draft where tenant_id = $1 and id = $2`, [TENANT, DRAFT_2]);
    expect(d2.rows[0].state).toBe('approved');
    expect(await receiptCount()).toBe(1);
    expect(await eventCount()).toBe(1);
  });

  it('登记表校验：未登记主体 / 不在值域 / 非法流转边均 400 且不落库', async () => {
    await expect(transitionBusinessState(pool, cmd({ subjectKind: 'unknown_kind', idempotencyKey: 'k-u' })))
      .rejects.toMatchObject({ code: 'STATE_MACHINE_UNKNOWN', status: 400 });
    await expect(transitionBusinessState(pool, cmd({ fromState: 'draft', toState: 'released', idempotencyKey: 'k-bad-edge' })))
      .rejects.toMatchObject({ code: 'STATE_TRANSITION_INVALID', status: 400 });
    await expect(transitionBusinessState(pool, cmd({ fromState: 'draft', toState: 'weird', idempotencyKey: 'k-bad-state' })))
      .rejects.toMatchObject({ code: 'STATE_UNKNOWN', status: 400 });
    await expect(transitionBusinessState(pool, cmd({ fromState: 'approved', toState: 'approved', idempotencyKey: 'k-same' })))
      .rejects.toMatchObject({ code: 'STATE_TRANSITION_INVALID', status: 400 });
    const d = await pool.query(`select state from production_source_draft where tenant_id = $1 and id = $2`, [TENANT, DRAFT_1]);
    expect(d.rows[0].state).toBe('draft');
    expect(await receiptCount()).toBe(0);
    expect(await eventCount()).toBe(0);
  });

  it('迁移 0021：4 表 NOT VALID CHECK 对新写入生效、保留历史值；迁移可回滚', async () => {
    const cons = await pool.query(
      `select conname, convalidated from pg_constraint
        where conname in ('material_requisition_status_ck','material_requisition_line_status_ck',
                          'legal_entity_status_ck','supplier_agreement_revision_status_ck')
        order by conname`,
    );
    expect(cons.rows).toHaveLength(4);
    expect(cons.rows.every((r: any) => r.convalidated === false)).toBe(true);

    // 合法值可写
    const LE = 'ffffffff-1111-4111-8111-111111111111';
    await pool.query(`insert into legal_entity (id, tenant_id, status) values ($1, $2, 'active')`, [LE, TENANT]);
    const MR = 'ffffffff-2222-4222-8222-222222222222';
    await pool.query(`insert into material_requisition (id, tenant_id, status) values ($1, $2, 'purchasing')`, [MR, TENANT]);
    // 非法值被 CHECK 拦截（23514）
    await expect(pool.query(
      `insert into legal_entity (id, tenant_id, status) values ($1, $2, 'LEGACY_ANCHOR')`,
      ['ffffffff-3333-4333-8333-333333333333', TENANT],
    )).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(
      `insert into material_requisition (id, tenant_id, status) values ($1, $2, 'bogus')`,
      ['ffffffff-4444-4444-8444-444444444444', TENANT],
    )).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(
      `insert into supplier_agreement_revision (id, tenant_id, status) values ($1, $2, 'LEGACY_DEFAULT_supplier_agreement_revision')`,
      ['ffffffff-5555-4555-8555-555555555555', TENANT],
    )).rejects.toMatchObject({ code: '23514' });

    // 迁移可回滚：事务内执行回滚语句 → 约束消失 → rollback 恢复原状
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(`alter table material_requisition drop constraint if exists material_requisition_status_ck`);
      await client.query(`alter table material_requisition_line drop constraint if exists material_requisition_line_status_ck`);
      await client.query(`alter table legal_entity drop constraint if exists legal_entity_status_ck`);
      await client.query(`alter table supplier_agreement_revision drop constraint if exists supplier_agreement_revision_status_ck`);
      const after = await client.query(
        `select count(*)::int as c from pg_constraint where conname = 'legal_entity_status_ck'`);
      expect(after.rows[0].c).toBe(0);
      await client.query('rollback');
    } finally {
      client.release();
    }
    const restored = await pool.query(`select count(*)::int as c from pg_constraint where conname = 'legal_entity_status_ck'`);
    expect(restored.rows[0].c).toBe(1);
  });

  it('登记表覆盖核心单据与排程双轨注明', () => {
    expect(getStateMachine('sales_order')?.states).toContain('confirmed');
    const sr = getStateMachine('schedule_revision');
    expect(sr?.states).toEqual(['draft', 'published', 'superseded']);
    expect(String(sr?.note)).toContain('scheduleDraft');
    expect(getStateMachine('production_source_draft')?.transitions?.approved).toEqual(['released', 'draft', 'cancelled']);
    expect(ACC_MISSING).toBeTruthy();
  });
});
