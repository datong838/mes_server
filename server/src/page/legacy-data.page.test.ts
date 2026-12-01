/**
 * legacy-data.page.test.ts —— 老库全量数据通道（真库，无 mock）
 *
 * 验收口径（第 2 步原文）：**空表也要有接口，返回 200 + 空数组，不是 404/501/500**。
 * 本测试用真实导入的 1,391,028 行来验，不造数据。
 *
 * 前置：`cloud/db/import/full-legacy/` 的导入已执行（kind=legacy.full.<表>），
 * 租户 22222222-… 下有 182 表数据。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { LEGACY_DATA_PAGES, createLegacyDataHandlers } from './legacy-data.page.js';

const DB = process.env.MES_TEST_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '22222222-2222-4222-8222-222222222222';

let pool: Pool;
let handlers: Map<string, (input: unknown) => Promise<unknown>>;

const call = (key: string, params?: Record<string, string>, query?: Record<string, string>) =>
  withRequestContext({ tenantId: TENANT, credentialId: 'test-cred' }, () =>
    handlers.get(key)!({ query: query ?? {}, body: undefined, params: params ?? {} }));

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  handlers = createLegacyDataHandlers(pool) as unknown as Map<string, (i: unknown) => Promise<unknown>>;
});

afterAll(async () => {
  await pool.end();
});

describe('legacy 数据通道', () => {
  it('暴露 3 条路由', () => {
    expect(LEGACY_DATA_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'GET legacy/kinds',
      'GET legacy/{}',
      'GET legacy/{}/{}',
    ]);
  });

  it('kinds 列出全部有数据的表并带行数', async () => {
    const r = (await call('GET legacy/kinds')) as { items: Array<{ kind: string; table: string; rows: number }>; total: number };
    expect(r.total).toBeGreaterThanOrEqual(110);
    const kh = r.items.find((x) => x.table === 'khddnr');
    expect(kh).toBeTruthy();
    expect(kh!.rows).toBe(19959);
    expect(kh!.kind).toBe('legacy.full.khddnr');
  });

  it('列表：短名与全名都能查，分页与 total 正确', async () => {
    const a = (await call('GET legacy/{}', { '0': 'khddnr' }, { page: '1', pageSize: '5' })) as {
      items: Array<Record<string, unknown>>; total: number; page: number; pageSize: number;
    };
    expect(a.total).toBe(19959);
    expect(a.items.length).toBe(5);
    expect(a.page).toBe(1);
    // 全列都在（不只是旧的 9 个字段）
    const n = Object.keys(a.items[0]).filter((k) => k !== 'key' && k !== '_source').length;
    expect(n).toBe(61);

    const b = (await call('GET legacy/{}', { '0': 'legacy.full.khddnr' }, { page: '2', pageSize: '5' })) as {
      total: number; items: Array<Record<string, unknown>>;
    };
    expect(b.total).toBe(19959);
    expect(b.items[0].key).not.toBe(a.items[0].key);
  });

  it('空表返回 200 + 空数组（不是 404）', async () => {
    const r = (await call('GET legacy/{}', { '0': 'qaItem' }, {})) as { items: unknown[]; total: number };
    expect(r.total).toBe(0);
    expect(Array.isArray(r.items)).toBe(true);
    expect(r.items.length).toBe(0);
  });

  it('单条：按老表主键取，列数完整', async () => {
    const list = (await call('GET legacy/{}', { '0': 'khddnr' }, { pageSize: '1' })) as { items: Array<{ key: string }> };
    const key = list.items[0].key;
    const one = (await call('GET legacy/{}/{}', { '0': 'khddnr', '1': key })) as {
      item: Record<string, unknown>; key: string; version: number;
    };
    expect(one.key).toBe(key);
    expect(Object.keys(one.item).filter((k) => k !== '_source').length).toBe(61);
    expect(one.version).toBe(1);
  });

  it('空表按 key 查询：给结构而不是 404', async () => {
    const r = (await call('GET legacy/{}/{}', { '0': 'qaItem', '1': 'nope' })) as {
      item: null; schema: { columns: unknown[] }; empty: boolean;
    };
    expect(r.empty).toBe(true);
    expect(r.item).toBeNull();
    expect(r.schema.columns.length).toBe(58);
  });

  it('租户隔离：换租户查不到他人数据', async () => {
    const other = await withRequestContext(
      { tenantId: '99999999-9999-4999-8999-999999999999', credentialId: 'other-cred' },
      () => handlers.get('GET legacy/{}')!({ query: {}, params: { '0': 'khddnr' } }),
    ) as { total: number };
    expect(other.total).toBe(0);
  });

  it('kind 非法输入被拒（防注入式拼接）', async () => {
    await expect(call('GET legacy/{}', { '0': "khddnr'; drop table x;--" }, {}))
      .rejects.toMatchObject({ code: 'INVALID_KIND' });
  });
});
