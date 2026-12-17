/**
 * page-modules.test.ts —— M4-2 第二/三页（真库）。
 *
 * ruleDrafts：GET 列表（无 paging 字段，前端 RuleDraftListResult）+ POST 创建（header 幂等键）
 * warehouseReceiving：GET 列表（带 page/pageSize，前端 ReceivingPageResult）+
 *                     POST prepareInspection（幂等，不改检验结论）
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createRuleDraftsHandlers, KIND_RULE_DRAFT } from './rule-drafts.page.js';
import { createWarehouseReceivingHandlers, KIND_RECEIVING_LINE } from './warehouse-receiving.page.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '22222222-2222-4222-8222-22222222c002'; // 2026-12-14：独立租户，避免与其他测试文件共享 tenant 并行时互相清库

let pool: Pool;

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  // 2026-12-14（P16 R1）：独立测试租户要先在 auth.tenant 落一行，否则 records_data 的 tenant 外键会拒绝写入
  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1,'page-modules','active')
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
  // 必须连幂等记录一起清：否则上一轮的 idempotency 行会让"首次创建"被误判为重放
  await pool.query('delete from records_data where tenant_id = $1 and kind = any($2)', [
    TENANT,
    [KIND_RULE_DRAFT, KIND_RECEIVING_LINE, 'idempotency:page.ruleDrafts.create'],
  ]);
});

function asTenant<T>(fn: () => Promise<T>): Promise<T> {
  return withRequestContext({ credentialId: 'test-cred', tenantId: TENANT }, fn) as Promise<T>;
}

describe('page/ruleDrafts', () => {
  const routes = (): ReturnType<typeof createRuleDraftsHandlers> => createRuleDraftsHandlers(pool);

  it('POST 创建 → GET 列表可见；同幂等键重放不重复插入', async () => {
    const r = routes();
    const created = await asTenant(() => r.get('POST page/ruleDrafts')!({
      body: { ruleKey: 'R-1', title: '标题', expression: 'x>1' },
      headers: { 'idempotency-key': 'idem-1' },
    })) as { id: string; replayed: boolean; version: number };
    expect(created.replayed).toBe(false);
    expect(created.version).toBe(1);

    const again = await asTenant(() => r.get('POST page/ruleDrafts')!({
      body: { ruleKey: 'R-1', title: '标题', expression: 'x>1' },
      headers: { 'idempotency-key': 'idem-1' },
    })) as { replayed: boolean };
    expect(again.replayed).toBe(true);

    const list = await asTenant(() => r.get('GET page/ruleDrafts')!({ query: { page: '1', pageSize: '10' } })) as {
      items: unknown[]; total: number;
    };
    expect(list.total).toBe(1);
    expect(list.items).toHaveLength(1);

    const n = await pool.query('select count(*)::int c from records_data where tenant_id=$1 and kind=$2', [TENANT, KIND_RULE_DRAFT]);
    expect(n.rows[0].c).toBe(1);
  });

  it('缺字段 → 400 且不写库', async () => {
    const r = routes();
    await expect(asTenant(() => r.get('POST page/ruleDrafts')!({ body: { title: 'x' } })))
      .rejects.toMatchObject({ code: 'E_RULE_KEY_REQUIRED', status: 400 });
    const n = await pool.query('select count(*)::int c from records_data where tenant_id=$1 and kind=$2', [TENANT, KIND_RULE_DRAFT]);
    expect(n.rows[0].c).toBe(0);
  });
});

describe('page/warehouseReceiving', () => {
  const routes = (): ReturnType<typeof createWarehouseReceivingHandlers> => createWarehouseReceivingHandlers(pool);

  async function seedLine(id: string): Promise<void> {
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1,$2,$3,$4::jsonb,1,now(),now())`,
      [TENANT, KIND_RECEIVING_LINE, id, JSON.stringify({
        id, materialCode: `M-${id}`, materialName: '钢', batchNo: 'B1', quantity: 10, unit: 'kg',
        supplier: 'S1', receivedAt: new Date().toISOString(), inspectionStatus: 'PENDING', version: 1,
      })],
    );
  }

  it('GET 列表带 page/pageSize 且可按状态过滤', async () => {
    await seedLine('l1');
    await seedLine('l2');
    const r = routes();
    const all = await asTenant(() => r.get('GET page/warehouseReceiving')!({ query: { page: '1', pageSize: '10' } })) as {
      items: unknown[]; total: number; page: number; pageSize: number;
    };
    expect(all.total).toBe(2);
    expect(all.page).toBe(1);
    expect(all.pageSize).toBe(10);

    const passed = await asTenant(() => r.get('GET page/warehouseReceiving')!({ query: { inspectionStatus: 'PASSED' } })) as {
      total: number;
    };
    expect(passed.total).toBe(0);
  });

  it('prepareInspection 幂等：第二次 replayed=true 且版本不再变', async () => {
    await seedLine('l3');
    const r = routes();
    const first = await asTenant(() => r.get('POST page/warehouseReceiving/prepareInspection')!({ body: { lineId: 'l3' } })) as {
      replayed: boolean; preparedAt: string; inspectionStatus: string;
    };
    expect(first.replayed).toBe(false);
    expect(first.inspectionStatus).toBe('PENDING');

    const again = await asTenant(() => r.get('POST page/warehouseReceiving/prepareInspection')!({ body: { lineId: 'l3' } })) as {
      replayed: boolean; preparedAt: string;
    };
    expect(again.replayed).toBe(true);
    expect(again.preparedAt).toBe(first.preparedAt);

    const row = await pool.query('select doc from records_data where tenant_id=$1 and kind=$2 and key=$3',
      [TENANT, KIND_RECEIVING_LINE, 'l3']);
    expect(String(row.rows[0].doc.version)).toBe('2');
  });

  it('lineId 不存在 → 404', async () => {
    const r = routes();
    await expect(asTenant(() => r.get('POST page/warehouseReceiving/prepareInspection')!({ body: { lineId: 'nope' } })))
      .rejects.toMatchObject({ code: 'E_LINE_NOT_FOUND', status: 404 });
  });
});
