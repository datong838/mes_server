/**
 * legacy-write.page.test.ts —— 写通道（真库，无 mock）
 *
 * 验的不是"能返回 200"，是三件容易糊弄过去的事：
 *   ① 并发唯一性：同 key 建两次第二次必须 409（不是静默覆盖）
 *   ② 乐观锁：版本不符必须 409，不能"最后写的赢"
 *   ③ 业务口径：订单汇总只算 priceType<>0（老系统这个条件漏了，是实测缺陷）
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { KIND_AUDIT, KIND_ORDER, LEGACY_WRITE_PAGES, createLegacyWriteHandlers } from './legacy-write.page.js';

const DB = process.env.MES_TEST_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
// 2026-12-05：与 conversations.page.test.ts 共用租户 5555，两者都会整租户清空，
// 并行跑时互相删数据 → 偶发失败。改成本文件专属租户。
const TENANT = '54761b7f-0f48-4c5e-8b89-9170dbe6e1fb';
const OTHER_TENANT = '45943293-d525-4994-8e10-b3515da836c5';

let pool: Pool;
let handlers: Map<string, (input: unknown) => Promise<unknown>>;

type Call = (key: string, params?: Record<string, string>, query?: Record<string, string>, body?: unknown) => Promise<unknown>;
const call: Call = (key, params, query, body) =>
  withRequestContext({ tenantId: TENANT, credentialId: 'test-cred' }, () =>
    handlers.get(key)!({ query: query ?? {}, body: body ?? {}, params: params ?? {} }));

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  // records_data 有 auth.tenant 外键，租户必须先存在
  for (const [id, label] of [[TENANT, 'write-test'], [OTHER_TENANT, 'write-other']] as const) {
    await pool.query(
      `insert into auth.tenant (tenant_id, name, status) values ($1,$2,'active')
       on conflict (tenant_id) do nothing`, [id, label]);
  }
  handlers = createLegacyWriteHandlers(pool) as unknown as Map<string, (i: unknown) => Promise<unknown>>;
});

beforeEach(async () => {
  await pool.query(
    `delete from records_data where tenant_id=$1 and kind in ($2,$3) or (tenant_id=$1 and kind like 'testThing%')`,
    [TENANT, KIND_ORDER, KIND_AUDIT]);
});

afterAll(async () => {
  await pool.query('delete from records_data where tenant_id = any($1)', [[TENANT, OTHER_TENANT]]);
  await pool.query('delete from auth.tenant where tenant_id = any($1)', [[TENANT, OTHER_TENANT]]);
  await pool.end();
});

const draft = (over: Record<string, unknown> = {}) => ({
  orderNo: 'SO-T-001',
  customerCode: 'C001',
  orderedOn: '2026-12-01',
  dueOn: '2026-12-20',
  lines: [
    { itemCode: 'XD-01-0001', qty: 100, uom: 'PCS', unitPrice: 10, priceType: 1 },
    { itemCode: 'XD-01-0002', qty: 50, uom: 'PCS', unitPrice: 20, priceType: 1 },
    // priceType=0 的行不计入汇总 —— 关键用例
    { itemCode: 'XD-01-0003', qty: 999, uom: 'PCS', unitPrice: 100, priceType: 0 },
  ],
  ...over,
});

describe('写通道路由', () => {
  it('注册 6 条（3 通用 + 3 订单动作）', () => {
    expect(LEGACY_WRITE_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'POST legacy/write/{}',
      'PATCH legacy/write/{}/{}',
      'DELETE legacy/write/{}/{}',
      'POST orders/draft',
      'POST orders/{}/submit',
      'POST orders/{}/approve',
    ]);
  });
});

describe('通用 CRUD + 并发/版本', () => {
  it('创建后可按版本更新，再按版本删除', async () => {
    const c = (await call('POST legacy/write/{}', { '0': 'testThing' }, {}, { key: 'a1', name: '甲' })) as {
      version: number; status: number;
    };
    expect(c.version).toBe(1);
    expect(c.status).toBe(201);

    const u = (await call('PATCH legacy/write/{}/{}', { '0': 'testThing', '1': 'a1' }, {}, { version: '1', name: '乙' })) as {
      version: number; doc: { name: string };
    };
    expect(u.version).toBe(2);
    expect(u.doc.name).toBe('乙');

    const d = (await call('DELETE legacy/write/{}/{}', { '0': 'testThing', '1': 'a1' }, { version: '2' })) as {
      deleted: boolean;
    };
    expect(d.deleted).toBe(true);
  });

  it('同 key 建两次 → 409（不静默覆盖）', async () => {
    await call('POST legacy/write/{}', { '0': 'testThing' }, {}, { key: 'dup', v: 1 });
    await expect(call('POST legacy/write/{}', { '0': 'testThing' }, {}, { key: 'dup', v: 2 }))
      .rejects.toMatchObject({ code: 'ALREADY_EXISTS', status: 409 });
  });

  it('版本不符 → 409（最后写的不能赢）', async () => {
    await call('POST legacy/write/{}', { '0': 'testThing' }, {}, { key: 'v1', n: 1 });
    await expect(call('PATCH legacy/write/{}/{}', { '0': 'testThing', '1': 'v1' }, {}, { version: '9', n: 2 }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT', status: 409 });
  });

  it('删除不带 version → 400（防误删）', async () => {
    await call('POST legacy/write/{}', { '0': 'testThing' }, {}, { key: 'del1' });
    await expect(call('DELETE legacy/write/{}/{}', { '0': 'testThing', '1': 'del1' }, {}))
      .rejects.toMatchObject({ code: 'MISSING_FIELD' });
  });

  it('写历史快照 legacy.full.* → 403', async () => {
    await expect(call('POST legacy/write/{}', { '0': 'legacy.full.khddnr' }, {}, { key: 'x' }))
      .rejects.toMatchObject({ code: 'READONLY_KIND', status: 403 });
  });
});

describe('订单三态 + 汇总口径', () => {
  it('汇总只算 priceType<>0', async () => {
    const r = (await call('POST orders/draft', {}, {}, draft())) as { totalQty: number; totalAmount: number };
    // 100+50=150（999 那行 priceType=0 不计）
    expect(r.totalQty).toBe(150);
    expect(r.totalAmount).toBe(100 * 10 + 50 * 20);
  });

  it('draft → submitted → approved 全通，版本逐次 +1', async () => {
    await call('POST orders/draft', {}, {}, draft({ orderNo: 'SO-T-100' }));
    const s = (await call('POST orders/{}/submit', { '0': 'SO-T-100' }, {}, {})) as { status: string; version: number };
    expect(s.status).toBe('submitted');
    expect(s.version).toBe(2);
    const a = (await call('POST orders/{}/approve', { '0': 'SO-T-100' }, {}, {})) as { status: string; version: number };
    expect(a.status).toBe('approved');
    expect(a.version).toBe(3);
  });

  it('draft 直接 approve → 409（不能跳步）', async () => {
    await call('POST orders/draft', {}, {}, draft({ orderNo: 'SO-T-101' }));
    await expect(call('POST orders/{}/approve', { '0': 'SO-T-101' }, {}, {}))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION', status: 409 });
  });

  it('重复 submit → 409', async () => {
    await call('POST orders/draft', {}, {}, draft({ orderNo: 'SO-T-102' }));
    await call('POST orders/{}/submit', { '0': 'SO-T-102' }, {}, {});
    await expect(call('POST orders/{}/submit', { '0': 'SO-T-102' }, {}, {}))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION', status: 409 });
  });

  it('同订单号建两次 → 409', async () => {
    await call('POST orders/draft', {}, {}, draft({ orderNo: 'SO-T-103' }));
    await expect(call('POST orders/draft', {}, {}, draft({ orderNo: 'SO-T-103' })))
      .rejects.toMatchObject({ code: 'ALREADY_EXISTS', status: 409 });
  });

  it('空明细 → 400', async () => {
    await expect(call('POST orders/draft', {}, {}, draft({ orderNo: 'SO-T-104', lines: [] })))
      .rejects.toMatchObject({ code: 'EMPTY_LINES' });
  });

  it('qty<=0 → 400', async () => {
    await expect(call('POST orders/draft', {}, {}, draft({
      orderNo: 'SO-T-105',
      lines: [{ itemCode: 'X', qty: 0, uom: 'PCS', unitPrice: 1, priceType: 1 }],
    }))).rejects.toMatchObject({ code: 'INVALID_QTY' });
  });

  it('每次状态变更都落审计', async () => {
    await call('POST orders/draft', {}, {}, draft({ orderNo: 'SO-T-106' }));
    await call('POST orders/{}/submit', { '0': 'SO-T-106' }, {}, {});
    const rows = await pool.query(
      `select doc->>'action' a from records_data where tenant_id=$1 and kind=$2 and doc->>'subject'=$3 order by created_at`,
      [TENANT, KIND_AUDIT, 'SO-T-106']);
    const actions = rows.rows.map((r) => r.a);
    expect(actions).toContain('order.createDraft');
    expect(actions).toContain('order.submit');
  });

  it('租户隔离：别的租户看不到这张订单', async () => {
    await call('POST orders/draft', {}, {}, draft({ orderNo: 'SO-T-107' }));
    const other = await withRequestContext(
      { tenantId: OTHER_TENANT, credentialId: 'x' },
      () => handlers.get('POST orders/{}/submit')!({ params: { '0': 'SO-T-107' }, query: {}, body: {} }),
    ).catch((e) => e);
    expect(other).toMatchObject({ code: 'NOT_FOUND' });
  });
});
