/**
 * p3-skeleton.page.test.ts —— P3 草稿骨架（真库）。
 *
 * 覆盖骨架的四个公共行为 + 一个页面级回归：
 *   ① 新建必填校验（缺字段 400）与状态初始值；
 *   ② 状态机：合法转移通过、非法转移 400、终态不可再转；
 *   ③ 幂等：energyUsageDraft 同 clientRequestId 重复建返回已有记录；
 *   ④ 唯一约束：sharedTask 同名 409；
 *   ⑤ 列表行的 id 映射（store 的 key → 页面契约的 id）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createP3SkeletonHandlers } from './p3-skeleton.page.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '99999999-9999-4999-8999-99999999b001'; // 2026-12-14：独立租户，避免与其他测试文件共享 tenant 并行时互相清库

let pool: Pool;

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1,'p3-skel','active')
     on conflict (tenant_id) do nothing`,
    [TENANT],
  );
});

afterAll(async () => {
  await pool.query('delete from records_data where tenant_id = $1', [TENANT]);
  await pool.query('delete from auth.tenant where tenant_id = $1', [TENANT]);
  await pool.end();
});

beforeEach(async () => {
  await pool.query('delete from records_data where tenant_id = $1', [TENANT]);
});

function asTenant<T>(fn: () => Promise<T>): Promise<T> {
  return withRequestContext({ credentialId: 'test-cred', tenantId: TENANT }, fn) as Promise<T>;
}

const routes = (): ReturnType<typeof createP3SkeletonHandlers> => createP3SkeletonHandlers(pool);

async function create(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  return await asTenant(() => routes().get(`POST ${path}`)!({ body })) as Record<string, unknown>;
}

/**
 * advance 走 `{}` 占位路由：handler key 是 `POST page/correctionRecovery/{}/advance`，
 * 真实 id 放 params（与 server 注入路径参数的方式一致）。
 */
async function advance(pathPattern: string, id: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const key = `POST ${pathPattern}`;
  const fn = routes().get(key);
  if (!fn) throw new Error(`handler ${key} 不存在`);
  return await asTenant(() => fn({ params: { '1': id }, body })) as Record<string, unknown>;
}

describe('骨架：correctionRecovery（必填校验 + 状态机）', () => {
  it('缺必填字段 → 400 E_MISSING_FIELD；合法创建 → 初始态 REQUESTED', async () => {
    await expect(
      create('page/correctionRecovery', { kind: 'CORRECTION', targetId: 'T1' }),
    ).rejects.toMatchObject({ code: 'E_MISSING_FIELD' });

    const r = await create('page/correctionRecovery', {
      kind: 'CORRECTION', targetId: 'T1', reason: '录错', requestedBy: '张三',
    });
    expect(r.status).toBe('REQUESTED');
    expect(String(r.id)).toMatch(/^CR-/);
  });

  it('状态机：REQUESTED→APPROVED 合法；REQUESTED→RECOVERED 越级 400；RECOVERED 后再转 400', async () => {
    const r = await create('page/correctionRecovery', {
      kind: 'CORRECTION', targetId: 'T2', reason: 'x', requestedBy: '李四',
    });
    const id = String(r.id);

    const ok = await advance('page/correctionRecovery/{}/advance', id, { status: 'APPROVED' });
    expect(ok).toMatchObject({ id, status: 'APPROVED' });

    // APPROVED → REJECTED 不在转移表里（REQUESTED 才能拒绝）
    await expect(
      advance('page/correctionRecovery/{}/advance', id, { status: 'REJECTED' }),
    ).rejects.toMatchObject({ code: 'E_BAD_TRANSITION' });

    const done = await advance('page/correctionRecovery/{}/advance', id, { status: 'RECOVERED' });
    expect(done).toMatchObject({ status: 'RECOVERED' });

    // 终态后再转任何状态都 400
    await expect(
      advance('page/correctionRecovery/{}/advance', id, { status: 'APPROVED' }),
    ).rejects.toMatchObject({ code: 'E_BAD_TRANSITION' });
  });

  it('列表行的 id 是页面契约的字段名（不是 store 的 key）', async () => {
    await create('page/correctionRecovery', { kind: 'K', targetId: 'T3', reason: 'r', requestedBy: 'w' });
    const list = await asTenant(() => routes().get('GET page/correctionRecovery')!({
      query: { page: 1, pageSize: 5 },
    })) as { items: Array<Record<string, unknown>> };
    expect(list.items.length).toBeGreaterThan(0);
    for (const it of list.items) expect(typeof it.id).toBe('string');
  });
});

describe('骨架：energyUsageDraft（clientRequestId 幂等）', () => {
  it('同 clientRequestId 重复建 → 返回已有记录 idempotentReplay=true，不重复落库', async () => {
    const first = await create('energy/usage-drafts', {
      siteId: 'S1', period: '2026-12', usageKwh: 100, clientRequestId: 'idem-1',
    });
    expect(first.idempotentReplay).toBeUndefined();

    const again = await create('energy/usage-drafts', {
      siteId: 'S1', period: '2026-12', usageKwh: 100, clientRequestId: 'idem-1',
    });
    expect(again.idempotentReplay).toBe(true);
    expect(again.id).toBe(first.id);

    const rows = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='energyUsageDraft'`,
      [TENANT]);
    expect(rows.rows[0]!.c).toBe('1');
  });

  it('usageKwh 负数 → 400（数值边界校验）', async () => {
    await expect(
      create('energy/usage-drafts', { siteId: 'S1', period: '2026-12', usageKwh: -5, clientRequestId: 'idem-2' }),
    ).rejects.toMatchObject({ code: 'E_BAD_FIELD' });
  });
});

describe('骨架：page/shared（name 唯一约束）', () => {
  it('同名任务再建 → 409 E_DUPLICATE', async () => {
    await create('page/shared', { name: '热炉重启' });
    await expect(create('page/shared', { name: '热炉重启' })).rejects.toMatchObject({ code: 'E_DUPLICATE' });
  });
});

describe('骨架：session-preview（写入 + 推进 + 幂等重放）', () => {
  it('建任务→advance 完成→重复 advance 幂等；跨会话取不到别人的任务', async () => {
    const t = await create('page/session-preview/tasks', { sessionId: 'SESS-1', action: 'prepare', description: '备料' });
    expect((t.data as Record<string, unknown>).id).toBe('SESS-1-T1');

    const adv = await asTenant(() => routes().get('POST page/session-preview/advance')!({
      body: { sessionId: 'SESS-1', taskId: 'SESS-1-T1', action: 'start' },
    })) as Record<string, unknown>;
    expect(adv.ok).toBe(true);
    expect((adv.task as Record<string, unknown>).status).toBe('completed');

    const replay = await asTenant(() => routes().get('POST page/session-preview/advance')!({
      body: { sessionId: 'SESS-1', taskId: 'SESS-1-T1', action: 'start' },
    })) as Record<string, unknown>;
    expect(replay.idempotentReplay).toBe(true);

    // 会话隔离：SESS-2 读不到 SESS-1 的任务
    const list = await asTenant(() => routes().get('GET page/session-preview')!({
      query: { sessionId: 'SESS-2' },
    })) as { tasks: unknown[] };
    expect(list.tasks).toEqual([]);
  });
});
