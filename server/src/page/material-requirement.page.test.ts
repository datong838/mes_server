/**
 * material-requirement.page.test.ts —— 物料需求申请（真库）
 *
 * 老系统唯一「审批真跑过」的模块（9,296/9,408 = 98.8% 已批复），所以这里主要验：
 *   ① 状态机 draft → submitted → approved → closed
 *   ② 不传批复数量 = 全额批复（对齐实测 9,091/9,296 = 97.8% 全额）
 *   ③ **超批默认允许**（实测 69 行批复 > 申请），strictQty 才拒绝
 *   ④ 承接老 iState（批复后写 05，即实测主流态）
 *   ⑤ 列表按状态过滤 + 分页
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import {
  MATERIAL_REQUIREMENT_PAGES, KIND_MATERIAL_REQUIREMENT, createMaterialRequirementHandlers,
} from './material-requirement.page.js';

const DB = process.env.MES_TEST_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = 'e3e3e3e3-e3e3-4e3e-8e3e-e3e3e3e3e3e3';

let pool: Pool;
type H = Map<string, (input: unknown) => Promise<unknown>>;
let req: H;

const call = (key: string, params: Record<string, string> = {}, body: unknown = {}, query: Record<string, string> = {}) =>
  withRequestContext({ tenantId: TENANT, credentialId: 'req-test' }, () =>
    req.get(key)!({ query, body, params }));

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(`insert into auth.tenant (tenant_id,name,status) values ($1,'req-test','active') on conflict do nothing`, [TENANT]);
  req = createMaterialRequirementHandlers(pool) as unknown as H;
});
beforeEach(async () => {
  await pool.query(`delete from records_data where tenant_id=$1`, [TENANT]);
});
afterAll(async () => {
  await pool.query(`delete from records_data where tenant_id=$1`, [TENANT]);
  await pool.query(`delete from auth.tenant where tenant_id=$1`, [TENANT]);
  await pool.end();
});

const draft = (no: string) => call('POST materials/requirements/draft', {}, {
  requestNo: no, requestedOn: '2026-12-01', departmentCode: '020101',
  lines: [
    { itemCode: 'M-1', qty: 100, reason: '日常消耗', equipmentCodes: ['SB-1'] },
    { itemCode: 'M-2', qty: 50, reason: '模具用' },
  ],
});

describe('物料需求申请', () => {
  it('注册 6 条路由（含列表）', () => {
    expect(MATERIAL_REQUIREMENT_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'POST materials/requirements/draft',
      'POST materials/requirements/{}/submit',
      'POST materials/requirements/{}/approve',
      'POST materials/requirements/{}/close',
      'GET materials/requirements/{}',
      'GET materials/requirements',
    ]);
  });

  it('状态机 draft → submitted → approved → closed；跳步 409', async () => {
    await draft('SQ-1');
    await expect(call('POST materials/requirements/{}/approve', { 0: 'SQ-1' }))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION' }); // 未提交不能批

    await call('POST materials/requirements/{}/submit', { 0: 'SQ-1' });
    const ap = await call('POST materials/requirements/{}/approve', { 0: 'SQ-1' }) as {
      status: string; lines: Array<{ lineNo: number; approvedQty: number; over: boolean }>;
    };
    expect(ap.status).toBe('approved');
    expect(ap.lines).toEqual([
      { lineNo: 1, approvedQty: 100, over: false },
      { lineNo: 2, approvedQty: 50, over: false },
    ]);
    const cl = await call('POST materials/requirements/{}/close', { 0: 'SQ-1' }) as { status: string };
    expect(cl.status).toBe('closed');
    await expect(call('POST materials/requirements/{}/close', { 0: 'SQ-1' }))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
  });

  it('不传批复数量 = 全额批复；承接老 iState=05', async () => {
    await draft('SQ-2');
    await call('POST materials/requirements/{}/submit', { 0: 'SQ-2' });
    await call('POST materials/requirements/{}/approve', { 0: 'SQ-2' });
    const g = await call('GET materials/requirements/{}', { 0: 'SQ-2' }) as {
      item: { legacyState: string; lines: Array<{ approvedQty: number; approvedBy: string; approvedAt: string }> };
    };
    expect(g.item.legacyState).toBe('05');
    expect(g.item.lines[0]!.approvedQty).toBe(100);
    expect(g.item.lines[0]!.approvedBy).toBeTruthy();
    expect(g.item.lines[0]!.approvedAt).toBeTruthy();
  });

  it('超批默认允许（实测 69 行超批）；strictQty 才拒绝', async () => {
    await draft('SQ-3');
    await call('POST materials/requirements/{}/submit', { 0: 'SQ-3' });
    const r = await call('POST materials/requirements/{}/approve', { 0: 'SQ-3' }, {
      approvals: [{ lineNo: 1, approvedQty: 120, approvedVendor: 'SUP-X' }],
    }) as { lines: Array<{ lineNo: number; approvedQty: number; over: boolean }> };
    expect(r.lines.find((x) => x.lineNo === 1)).toEqual({ lineNo: 1, approvedQty: 120, over: true });
    // 第 2 行没传 → 全额
    expect(r.lines.find((x) => x.lineNo === 2)!.approvedQty).toBe(50);

    await draft('SQ-4');
    await call('POST materials/requirements/{}/submit', { 0: 'SQ-4' });
    await expect(call('POST materials/requirements/{}/approve', { 0: 'SQ-4' }, {
      strictQty: true, approvals: [{ lineNo: 1, approvedQty: 101 }],
    })).rejects.toMatchObject({ code: 'OVER_APPROVE' });
  });

  it('批复负数 / 不存在行 拒绝', async () => {
    await draft('SQ-5');
    await call('POST materials/requirements/{}/submit', { 0: 'SQ-5' });
    await expect(call('POST materials/requirements/{}/approve', { 0: 'SQ-5' }, {
      approvals: [{ lineNo: 1, approvedQty: -1 }],
    })).rejects.toMatchObject({ code: 'INVALID_QTY' });
    await expect(call('POST materials/requirements/{}/approve', { 0: 'SQ-5' }, {
      approvals: [{ lineNo: 99, approvedQty: 1 }],
    })).rejects.toMatchObject({ code: 'LINE_NOT_FOUND' });
  });

  it('列表按状态过滤 + 分页', async () => {
    await draft('SQ-A');
    await draft('SQ-B');
    await call('POST materials/requirements/{}/submit', { 0: 'SQ-B' });
    const all = await call('GET materials/requirements', {}, {}, { pageSize: '10' }) as { total: number };
    expect(all.total).toBe(2);
    const sub = await call('GET materials/requirements', {}, {}, { status: 'submitted' }) as {
      total: number; items: Array<{ requestNo: string }>;
    };
    expect(sub.total).toBe(1);
    expect(sub.items[0]!.requestNo).toBe('SQ-B');
  });

  it('空行 / 数量<=0 / 重复单号', async () => {
    await expect(call('POST materials/requirements/draft', {}, { requestNo: 'SQ-E', requestedOn: '2026-12-01', lines: [] }))
      .rejects.toMatchObject({ code: 'EMPTY_LINES' });
    await expect(call('POST materials/requirements/draft', {}, {
      requestNo: 'SQ-E2', requestedOn: '2026-12-01', lines: [{ itemCode: 'X', qty: 0 }],
    })).rejects.toMatchObject({ code: 'INVALID_QTY' });
    await draft('SQ-D');
    await expect(draft('SQ-D')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
  });
});
