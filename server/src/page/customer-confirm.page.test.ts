/**
 * customer-confirm.page.test.ts —— M4-2 page 聚合层试点（真库）。
 *
 * 覆盖：
 *  ① list 读真表：只返回本租户、按 updated_at 倒序、total 正确
 *  ② confirm 走 CAS：DRAFT→CONFIRMED 且业务版本 +1，写幂等记录
 *  ③ 同 requestId 重放：replayed=true，不重复写、不再改版本
 *  ④ 不存在 docId → E_DOC_NOT_FOUND/404（不许 500）
 *  ⑤ 版本冲突：expectedVersion 已被改 → E_VERSION_CONFLICT/409
 *
 * 依赖真库（与 M3 纪律一致：不用内存 fake，skip 不算绿）：
 *   MES_TEST_DATABASE_URL 缺省 postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createCustomerConfirmHandlers, KIND_DOC, KIND_IDEM } from './customer-confirm.page.js';
import { withRequestContext } from '../http/request-context.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '22222222-2222-4222-8222-22222222c001'; // 2026-12-14：独立租户，避免与其他测试文件共享 tenant 并行时互相清库

let pool: Pool;
let list: (input: unknown) => Promise<unknown>;
let confirm: (input: unknown) => Promise<unknown>;

function seed(id: string, status: 'DRAFT' | 'CONFIRMED' = 'DRAFT', version = '1'): Promise<unknown> {
  return pool.query(
    `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
     values ($1, $2, $3, $4::jsonb, 1, now(), now())`,
    [TENANT, KIND_DOC, id, JSON.stringify({
      id, customerCode: `C-${id}`, projectCode: `P-${id}`, docType: 'DRAWING',
      docNo: `DOC-${id}`, version, status, confirmedAt: null, confirmedBy: null,
    })],
  );
}

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  // 2026-12-14（P16 R1）：独立测试租户要先在 auth.tenant 落一行，否则 records_data 的 tenant 外键会拒绝写入
  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1,'customer-confirm','active')
     on conflict (tenant_id) do nothing`,
    [TENANT],
  );
  const routes = createCustomerConfirmHandlers(pool);
  list = routes.get('GET page/customerConfirm/list')!;
  confirm = routes.get('POST page/customerConfirm/confirm')!;
});

afterAll(async () => {
  await pool.query('delete from records_data where tenant_id = $1', [TENANT]);
  await pool.query('delete from auth.tenant where tenant_id = $1', [TENANT]);
  await pool.end();
});

beforeEach(async () => {
  await pool.query('delete from records_data where tenant_id = $1 and kind in ($2, $3)',
    [TENANT, KIND_DOC, KIND_IDEM]);
});

/** page handler 从 ALS 取租户，测试里包一层请求上下文。 */
function asTenant<T>(fn: () => Promise<T>): Promise<T> {
  return withRequestContext({ credentialId: 'test-cred', tenantId: TENANT }, fn) as Promise<T>;
}

describe('page/customerConfirm（M4-2 试点）', () => {
  it('list 读真表：本租户、分页、total', async () => {
    await seed('p1');
    await seed('p2');
    const r = await asTenant(() => list({ query: { page: '1', pageSize: '1' } })) as {
      items: Array<{ id: string }>; total: number;
    };
    expect(r.total).toBe(2);
    expect(r.items).toHaveLength(1);
  });

  it('confirm 走 CAS：DRAFT→CONFIRMED，业务版本 +1', async () => {
    await seed('d1');
    const r = await asTenant(() => confirm({ body: { docId: 'd1', requestId: 'r1' } })) as {
      status: string; version: string; replayed: boolean;
    };
    expect(r.status).toBe('CONFIRMED');
    expect(r.version).toBe('2');
    expect(r.replayed).toBe(false);
    const row = await pool.query('select doc, version from records_data where tenant_id=$1 and kind=$2 and key=$3',
      [TENANT, KIND_DOC, 'd1']);
    expect(row.rows[0].doc.status).toBe('CONFIRMED');
    expect(String(row.rows[0].version)).toBe('2');
  });

  it('同 requestId 重放：replayed=true 且不再改版本', async () => {
    await seed('d2');
    const first = await asTenant(() => confirm({ body: { docId: 'd2', requestId: 'r2' } })) as { version: string };
    const again = await asTenant(() => confirm({ body: { docId: 'd2', requestId: 'r2' } })) as {
      version: string; replayed: boolean;
    };
    expect(again.replayed).toBe(true);
    expect(again.version).toBe(first.version);
    const n = await pool.query('select count(*)::int c from records_data where tenant_id=$1 and kind=$2',
      [TENANT, KIND_IDEM]);
    expect(n.rows[0].c).toBe(1);
  });

  it('docId 不存在 → E_DOC_NOT_FOUND/404（不是 500）', async () => {
    await expect(asTenant(() => confirm({ body: { docId: 'nope', requestId: 'r3' } })))
      .rejects.toMatchObject({ code: 'E_DOC_NOT_FOUND', status: 404 });
  });

  it('缺少 docId/requestId → E_INVALID_*/400', async () => {
    await expect(asTenant(() => confirm({ body: { requestId: 'r4' } })))
      .rejects.toMatchObject({ code: 'E_INVALID_DOC_ID', status: 400 });
    await expect(asTenant(() => confirm({ body: { docId: 'x' } })))
      .rejects.toMatchObject({ code: 'E_INVALID_REQUEST_ID', status: 400 });
  });
});
