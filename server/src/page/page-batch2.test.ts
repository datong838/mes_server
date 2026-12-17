/**
 * page-batch2.test.ts —— M4-c 第二批 5 页 13 端点（真库）。
 *
 * 本批两个"形状例外"被测死：
 *   · actualObservation 的前端 repo 按 `{code,message,data}` 解包 → 必须返 envelope；
 *   · adminTaskRoute 用 **PUT** 改状态 → page 层首个非 GET/POST 方法。
 * 其余三页按原生 `{items,...}` 形状。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import {
  ADMIN_TASK_ROUTES_PAGES, KIND_TASK_ROUTE, createAdminTaskRoutesHandlers,
} from './admin-task-routes.page.js';
import {
  CONTROLLED_OUTPUTS_PAGES, KIND_CONTROLLED_OUTPUT, KIND_IDEM_OUTPUT, KIND_REPORT_TEMPLATE,
  createControlledOutputsHandlers,
} from './controlled-outputs.page.js';
import {
  INVOICE_MATCH_PAGES, KIND_INVOICE_LINE, KIND_SETTLEMENT_LINE, createInvoiceMatchHandlers,
} from './invoice-match.page.js';
import {
  ACTUAL_OBSERVATION_PAGES, KIND_ACTUAL_OBSERVATION, KIND_IDEM_CREATE as IDEM_OBS,
  createActualObservationHandlers,
} from './actual-observation.page.js';
import {
  KIND_APPROVAL, KIND_IDEM_ACTION, MOBILE_APPROVALS_PAGES, createMobileApprovalsHandlers,
} from './mobile-approvals.page.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '77777777-7777-4777-8777-77777777a003'; // 2026-12-14：独立租户，避免与其他测试文件共享 tenant 并行时互相清库

let pool: Pool;

const KINDS = [
  KIND_TASK_ROUTE, KIND_REPORT_TEMPLATE, KIND_CONTROLLED_OUTPUT, KIND_IDEM_OUTPUT,
  KIND_SETTLEMENT_LINE, KIND_INVOICE_LINE, KIND_ACTUAL_OBSERVATION, IDEM_OBS,
  KIND_APPROVAL, KIND_IDEM_ACTION,
];

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1,'batch2','active')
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

async function seed(kind: string, key: string, doc: unknown): Promise<void> {
  await pool.query(
    `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
     values ($1,$2,$3,$4,1,now(),now())`,
    [TENANT, kind, key, JSON.stringify(doc)],
  );
}

async function count(kind: string): Promise<number> {
  const r = await pool.query<{ c: number }>(
    'select count(*)::int c from records_data where tenant_id=$1 and kind=$2', [TENANT, kind],
  );
  return r.rows[0].c;
}

describe('路由声明', () => {
  it('13 条路由，且 adminTaskRoute 的 PUT 是 page 层首个非 GET/POST', () => {
    const defs = [
      ...ADMIN_TASK_ROUTES_PAGES, ...CONTROLLED_OUTPUTS_PAGES, ...INVOICE_MATCH_PAGES,
      ...ACTUAL_OBSERVATION_PAGES, ...MOBILE_APPROVALS_PAGES,
    ];
    expect(defs).toHaveLength(13);
    const nonGetPost = defs.filter((d) => d.method !== 'GET' && d.method !== 'POST');
    expect(nonGetPost).toEqual([{ path: 'admin/task-routes/{}', method: 'PUT', kind: 'command' }]);
  });
});

describe('page/admin/task-routes（任务路由）', () => {
  const r = (): ReturnType<typeof createAdminTaskRoutesHandlers> => createAdminTaskRoutesHandlers(pool);

  it('创建 → 列表可见；PUT 改状态真落库', async () => {
    const created = await asTenant(() => r().get('POST admin/task-routes')!({
      body: { name: '一号线路由', accountId: 'A-1', terminalId: 'T-1', profileId: 'P-1' },
    })) as { id: string; status: string };
    expect(created.status).toBe('enabled');

    const list = await asTenant(() => r().get('GET admin/task-routes')!({ query: { page: '1', pageSize: '10' } })) as
      { total: number; page: number };
    expect(list.total).toBe(1);
    expect(list.page).toBe(1);

    const updated = await asTenant(() => r().get('PUT admin/task-routes/{}')!({
      params: { id: created.id }, body: { status: 'disabled' },
    })) as { id: string; status: string };
    expect(updated.status).toBe('disabled');

    const row = await pool.query<{ doc: { status: string } }>(
      'select doc from records_data where tenant_id=$1 and kind=$2 and key=$3',
      [TENANT, KIND_TASK_ROUTE, created.id],
    );
    expect(row.rows[0]?.doc.status).toBe('disabled');
  });

  it('PUT 不存在 → 404；status 非法 → 400', async () => {
    await expect(asTenant(() => r().get('PUT admin/task-routes/{}')!({
      params: { id: 'NOPE' }, body: { status: 'enabled' },
    }))).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    const created = await asTenant(() => r().get('POST admin/task-routes')!({
      body: { name: 'x', accountId: 'a', terminalId: 't', profileId: 'p' },
    })) as { id: string };
    await expect(asTenant(() => r().get('PUT admin/task-routes/{}')!({
      params: { id: created.id }, body: { status: 'wat' },
    }))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('page/controlled-outputs（报表模板 + 受控输出）', () => {
  const r = (): ReturnType<typeof createControlledOutputsHandlers> => createControlledOutputsHandlers(pool);

  it('模板只读；申请输出 → pending；同幂等键重放不重复建单', async () => {
    await seed(KIND_REPORT_TEMPLATE, 'TPL-1', {
      id: 'TPL-1', name: '月度质量报表', version: '1', format: 'pdf',
      controlled: true, updatedAt: '2026-11-01T00:00:00Z',
    });
    const tpls = await asTenant(() => r().get('GET report-templates')!({})) as { items: Array<{ id: string }> };
    expect(tpls.items).toHaveLength(1);

    const body = { templateId: 'TPL-1', format: 'pdf', requestedBy: 'U-1', idempotencyKey: 'idem-out-1' };
    const created = await asTenant(() => r().get('POST controlled-outputs')!({ body })) as
      { id: string; status: string; templateName: string; replayed: boolean };
    expect(created).toMatchObject({ status: 'pending', templateName: '月度质量报表', replayed: false });

    const again = await asTenant(() => r().get('POST controlled-outputs')!({ body })) as { replayed: boolean };
    expect(again.replayed).toBe(true);
    expect(await count(KIND_CONTROLLED_OUTPUT)).toBe(1);

    const list = await asTenant(() => r().get('GET controlled-outputs')!({})) as { items: unknown[] };
    expect(list.items).toHaveLength(1);
  });

  it('模板不存在 → 404；format 非法 → 400', async () => {
    await expect(asTenant(() => r().get('POST controlled-outputs')!({
      body: { templateId: 'NOPE', format: 'pdf', requestedBy: 'U-1', idempotencyKey: 'k1' },
    }))).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(asTenant(() => r().get('POST controlled-outputs')!({
      body: { templateId: 'TPL-X', format: 'doc', requestedBy: 'U-1', idempotencyKey: 'k2' },
    }))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('page/invoice-match（发票核对）', () => {
  const r = (): ReturnType<typeof createInvoiceMatchHandlers> => createInvoiceMatchHandlers(pool);

  beforeEach(async () => {
    await seed(KIND_SETTLEMENT_LINE, 'S-1', {
      settlementId: 'S-1', customerName: '甲公司', amount: 1000, currency: 'CNY', period: '2026-11',
    });
    await seed(KIND_SETTLEMENT_LINE, 'S-2', {
      settlementId: 'S-2', customerName: '乙公司', amount: 500, currency: 'CNY', period: '2026-10',
    });
    await seed(KIND_INVOICE_LINE, 'I-1', {
      invoiceId: 'I-1', invoiceNo: 'INV-1', customerName: '甲公司', amount: 1000,
      currency: 'CNY', period: '2026-11', status: 'open',
    });
    await seed(KIND_INVOICE_LINE, 'I-2', {
      invoiceId: 'I-2', invoiceNo: 'INV-2', customerName: '甲公司', amount: 900,
      currency: 'CNY', period: '2026-11', status: 'open',
    });
  });

  it('按 period 过滤（结算单与发票各自）', async () => {
    const st = await asTenant(() => r().get('GET invoice-match/settlements')!({ query: { period: '2026-11' } })) as
      { items: Array<{ settlementId: string }> };
    expect(st.items.map((x) => x.settlementId)).toEqual(['S-1']);

    const inv = await asTenant(() => r().get('GET invoice-match/invoices')!({ query: { period: '2026-11' } })) as
      { items: Array<{ invoiceId: string }> };
    expect(inv.items.map((x) => x.invoiceId).sort()).toEqual(['I-1', 'I-2']);
  });

  it('金额相等 → matched；不等 → diff 正确且 ok=false；发票状态推进为 matched', async () => {
    const res = await asTenant(() => r().get('POST invoice-match/match')!({
      body: { period: '2026-11', pairs: [{ settlementId: 'S-1', invoiceId: 'I-1' }, { settlementId: 'S-1', invoiceId: 'I-2' }] },
    })) as { ok: boolean; code: string; results: Array<{ matched: boolean; diff: number }> };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('DIFF_FOUND');
    expect(res.results[0]).toMatchObject({ matched: true, diff: 0 });
    expect(res.results[1]).toMatchObject({ matched: false, diff: 100 });

    const inv = await pool.query<{ doc: { status: string } }>(
      'select doc from records_data where tenant_id=$1 and kind=$2 and key=$3', [TENANT, KIND_INVOICE_LINE, 'I-1'],
    );
    expect(inv.rows[0]?.doc.status).toBe('matched');
  });

  it('period 非法 → INVALID_PERIOD；结算单不存在 → 404', async () => {
    await expect(asTenant(() => r().get('POST invoice-match/match')!({
      body: { period: '2026-13', pairs: [{ settlementId: 'S-1', invoiceId: 'I-1' }] },
    }))).rejects.toMatchObject({ code: 'INVALID_PERIOD' });

    await expect(asTenant(() => r().get('POST invoice-match/match')!({
      body: { period: '2026-11', pairs: [{ settlementId: 'NOPE', invoiceId: 'I-1' }] },
    }))).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });
});

describe('page/actual-observation（现场观察）', () => {
  const r = (): ReturnType<typeof createActualObservationHandlers> => createActualObservationHandlers(pool);

  it('形状是 envelope：{code:0,message,data}（前端 repo 按 env.data 解包）', async () => {
    const res = await asTenant(() => r().get('GET actual-observation/list')!({})) as
      { code: number; message: string; data: unknown[] };
    expect(res.code).toBe(0);
    expect(Array.isArray(res.data)).toBe(true);
    expect(res.data).toEqual([]);
  });

  it('创建 → envelope.data 回显；同 requestId 重放不重复写', async () => {
    const body = {
      shift: 'A', area: '一号车间', observer: '张三', observedAt: '2026-11-29T08:00:00Z',
      content: '地面油污', riskLevel: 'high', handoverNote: '已通知保洁', requestId: 'obs-1',
    };
    const created = await asTenant(() => r().get('POST actual-observation/create')!({ body })) as
      { code: number; data: { id: string; riskLevel: string } };
    expect(created.code).toBe(0);
    expect(created.data.id).toBe('OBS-obs-1');

    await asTenant(() => r().get('POST actual-observation/create')!({ body }));
    expect(await count(KIND_ACTUAL_OBSERVATION)).toBe(1);

    const list = await asTenant(() => r().get('GET actual-observation/list')!({})) as { data: unknown[] };
    expect(list.data).toHaveLength(1);
  });

  it('riskLevel 非法 → INVALID_INPUT', async () => {
    await expect(asTenant(() => r().get('POST actual-observation/create')!({
      body: {
        shift: 'A', area: 'a', observer: 'o', observedAt: 'now', content: 'c',
        riskLevel: 'critical', requestId: 'r',
      },
    }))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('page/mobile/approvals（移动审批）', () => {
  const r = (): ReturnType<typeof createMobileApprovalsHandlers> => createMobileApprovalsHandlers(pool);

  beforeEach(async () => {
    await seed(KIND_APPROVAL, 'AP-1', {
      id: 'AP-1', title: '加班申请', applicant: '李四', submittedAt: '2026-11-29T09:00:00Z', status: 'pending',
    });
  });

  it('列表形状 {items,total,page,pageSize}，按 status 过滤', async () => {
    const res = await asTenant(() => r().get('GET mobile/approvals')!({ query: { status: 'pending', page: '1', pageSize: '10' } })) as
      { items: unknown[]; total: number; page: number; pageSize: number };
    expect(res).toMatchObject({ total: 1, page: 1, pageSize: 10 });
  });

  it('approve → approved；重复动作 → 409；同幂等键重放 → replayed', async () => {
    const body = { idempotencyKey: 'ap-1', payload: { id: 'AP-1', action: 'approve', comment: '同意' } };
    const first = await asTenant(() => r().get('POST mobile/approvals/action')!({ body })) as
      { status: string; replayed: boolean };
    expect(first).toMatchObject({ status: 'approved', replayed: false });

    const replay = await asTenant(() => r().get('POST mobile/approvals/action')!({ body })) as { replayed: boolean };
    expect(replay.replayed).toBe(true);

    await expect(asTenant(() => r().get('POST mobile/approvals/action')!({
      body: { idempotencyKey: 'ap-2', payload: { id: 'AP-1', action: 'reject' } },
    }))).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });
  });
});
