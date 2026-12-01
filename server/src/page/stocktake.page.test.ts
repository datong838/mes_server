/**
 * stocktake.page.test.ts —— 材料盘点（真库）
 *
 * 验四件事：
 *   ① 账面量**从在制结存实时汇总**（不是抄老 clpdbml 快照）
 *   ② 差异率超 30% 必须显式 allowLargeVariance（老 `edit_clqcpdbnr` 直接写 wlGyStore，没有二次确认）
 *   ③ 过账默认不动库存；adjustStock 才调，且调整落在"绝对值最大的工序桶"
 *   ④ 未录完实盘不能过账
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import {
  STOCKTAKE_PAGES, KIND_STOCKTAKE, createStocktakeHandlers, LARGE_VARIANCE_RATIO,
} from './stocktake.page.js';

const DB = process.env.MES_TEST_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = 'c9c9c9c9-c9c9-4c9c-8c9c-c9c9c9c9c9c9';
const BAL = 'inventoryBalance';
const MOV = 'inventoryMovement';

let pool: Pool;
type H = Map<string, (input: unknown) => Promise<unknown>>;
let st: H;
const call = (key: string, params: Record<string, string> = {}, body: unknown = {}, query: Record<string, string> = {}) =>
  withRequestContext({ tenantId: TENANT, credentialId: 'st-test' }, () => st.get(key)!({ query, body, params }));

/** 直接落一条在制结存 */
const bal = async (key: string, qty: number) => {
  await pool.query(
    `insert into records_data (tenant_id,kind,key,doc,version,created_at,updated_at)
     values ($1,$2,$3,jsonb_build_object('quantity',$4::numeric,'wldm',split_part($3,'#',1),
       'gydm',split_part($3,'#',2),'bmdm',split_part($3,'#',3),'pmno',split_part($3,'#',4)),1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
     on conflict (tenant_id,kind,key) do update set doc=excluded.doc`,
    [TENANT, BAL, key, qty]);
};
const qtyOf = async (key: string) => {
  const r = await pool.query(
    `select (doc->>'quantity')::numeric q from records_data where tenant_id=$1 and kind=$2 and key=$3`,
    [TENANT, BAL, key]);
  return r.rowCount ? Number(r.rows[0].q) : null;
};

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(`insert into auth.tenant (tenant_id,name,status) values ($1,'st-test','active') on conflict do nothing`, [TENANT]);
  st = createStocktakeHandlers(pool) as unknown as H;
});
beforeEach(async () => {
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
});
afterAll(async () => {
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
  await pool.query('delete from auth.tenant where tenant_id=$1', [TENANT]);
  await pool.end();
});

describe('材料盘点', () => {
  it('注册 5 条路由', () => {
    expect(STOCKTAKE_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'POST stocktakes/draft', 'POST stocktakes/{}/count', 'POST stocktakes/{}/post',
      'GET stocktakes/{}', 'GET stocktakes',
    ]);
  });

  it('账面量 = 该部门所有工序桶汇总（不是单桶）', async () => {
    await bal('W-1#00#D1#P1', 100);
    await bal('W-1#01#D1#P1', -30);
    await bal('W-2#00#D1#P2', 40);
    await bal('W-3#00#D2#P3', 999);   // 别的部门，不该进

    const r = await call('POST stocktakes/draft', {}, {
      stocktakeNo: 'PD-1', periodNo: '202612', departmentCode: 'D1', countedOn: '2026-12-01',
    }) as { lineCount: number };
    expect(r.lineCount).toBe(2);

    const g = await call('GET stocktakes/{}', { 0: 'PD-1' }) as {
      item: { lines: Array<{ lineNo: number; itemCode: string; bookQty: number; buckets: Array<{ key: string; qty: number }> }> };
    };
    const w1 = g.item.lines.find((l) => l.itemCode === 'W-1')!;
    expect(w1.bookQty).toBe(70);            // 100 + (-30)
    expect(w1.buckets).toHaveLength(2);
    expect(g.item.lines.find((l) => l.itemCode === 'W-3')).toBeUndefined();
  });

  it('部门无结存 → 409 NO_BALANCE（不生成空盘点单）', async () => {
    await expect(call('POST stocktakes/draft', {}, {
      stocktakeNo: 'PD-E', periodNo: '202612', departmentCode: 'NOPE',
    })).rejects.toMatchObject({ code: 'NO_BALANCE' });
  });

  it('录实盘 → 算差异；未录完不能过账', async () => {
    await bal('W-1#00#D1#P1', 100);
    await bal('W-2#00#D1#P1', 50);
    await call('POST stocktakes/draft', {}, {
      stocktakeNo: 'PD-2', periodNo: '202612', departmentCode: 'D1',
    });
    const c1 = await call('POST stocktakes/{}/count', { 0: 'PD-2' }, {
      counts: [{ lineNo: 1, countedQty: 98 }],
    }) as { status: string; countedLines: number; totalLines: number };
    expect(c1.countedLines).toBe(1);
    expect(c1.status).toBe('draft');   // 还有一行没录

    await expect(call('POST stocktakes/{}/post', { 0: 'PD-2' }))
      .rejects.toMatchObject({ code: 'UNCOUNTED_LINES' });

    const c2 = await call('POST stocktakes/{}/count', { 0: 'PD-2' }, {
      counts: [{ lineNo: 2, countedQty: 50 }],
    }) as { status: string };
    expect(c2.status).toBe('counted');

    const g = await call('GET stocktakes/{}', { 0: 'PD-2' }) as {
      item: { lines: Array<{ lineNo: number; bookQty: number; countedQty: number; variance: number }> };
    };
    expect(g.item.lines[0]).toMatchObject({ bookQty: 100, countedQty: 98, variance: -2 });
    expect(g.item.lines[1]).toMatchObject({ bookQty: 50, countedQty: 50, variance: 0 });
  });

  it('差异率 > 30% 需 allowLargeVariance；过账默认不动库存', async () => {
    expect(LARGE_VARIANCE_RATIO).toBe(0.3);
    await bal('W-9#00#D1#P1', 10);
    await call('POST stocktakes/draft', {}, { stocktakeNo: 'PD-3', periodNo: '202612', departmentCode: 'D1' });
    await call('POST stocktakes/{}/count', { 0: 'PD-3' }, { counts: [{ lineNo: 1, countedQty: 20 }] });

    await expect(call('POST stocktakes/{}/post', { 0: 'PD-3' }))
      .rejects.toMatchObject({ code: 'LARGE_VARIANCE' });

    const p = await call('POST stocktakes/{}/post', { 0: 'PD-3' }, { allowLargeVariance: true }) as {
      status: string; summary: { netQty: number; largeVarianceLines: number }; adjusted: number;
    };
    expect(p.status).toBe('posted');
    expect(p.summary.netQty).toBe(10);
    expect(p.summary.largeVarianceLines).toBe(1);
    expect(p.adjusted).toBe(0);                      // 默认不调库存
    expect(await qtyOf('W-9#00#D1#P1')).toBe(10);    // 库存没变
  });

  it('adjustStock 调库存，且落在绝对值最大的工序桶', async () => {
    await bal('W-5#00#D1#P', 100);    // 主桶
    await bal('W-5#15#D1#P', -20);    // 次桶
    await call('POST stocktakes/draft', {}, { stocktakeNo: 'PD-4', periodNo: '202612', departmentCode: 'D1' });
    // 账面 80，实盘 75 → 差 -5
    await call('POST stocktakes/{}/count', { 0: 'PD-4' }, { counts: [{ lineNo: 1, countedQty: 75 }] });
    const p = await call('POST stocktakes/{}/post', { 0: 'PD-4' }, { adjustStock: true }) as {
      adjusted: number; summary: { netQty: number };
    };
    expect(p.adjusted).toBe(1);
    expect(p.summary.netQty).toBe(-5);
    expect(await qtyOf('W-5#00#D1#P')).toBe(95);   // 主桶 100 - 5
    expect(await qtyOf('W-5#15#D1#P')).toBe(-20);  // 次桶不动
    // 流水有记录
    const mv = await pool.query(
      `select count(*)::int c from records_data where tenant_id=$1 and kind=$2 and doc->>'refKey'='PD-4'`,
      [TENANT, MOV]);
    expect(mv.rows[0].c).toBe(1);
  });

  it('已过账不能再录数 / 重复单号 409 / 负数实盘 400', async () => {
    await bal('W-7#00#D1#P', 10);
    await call('POST stocktakes/draft', {}, { stocktakeNo: 'PD-5', periodNo: '202612', departmentCode: 'D1' });
    await expect(call('POST stocktakes/draft', {}, { stocktakeNo: 'PD-5', periodNo: '202612', departmentCode: 'D1' }))
      .rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    await expect(call('POST stocktakes/{}/count', { 0: 'PD-5' }, { counts: [{ lineNo: 1, countedQty: -1 }] }))
      .rejects.toMatchObject({ code: 'INVALID_QTY' });
    await expect(call('POST stocktakes/{}/count', { 0: 'PD-5' }, { counts: [{ lineNo: 99, countedQty: 1 }] }))
      .rejects.toMatchObject({ code: 'LINE_NOT_FOUND' });

    await call('POST stocktakes/{}/count', { 0: 'PD-5' }, { counts: [{ lineNo: 1, countedQty: 10 }] });
    await call('POST stocktakes/{}/post', { 0: 'PD-5' });
    await expect(call('POST stocktakes/{}/count', { 0: 'PD-5' }, { counts: [{ lineNo: 1, countedQty: 5 }] }))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
  });

  it('列表按状态过滤', async () => {
    await bal('W-8#00#D1#P', 5);
    await call('POST stocktakes/draft', {}, { stocktakeNo: 'PD-6', periodNo: '202612', departmentCode: 'D1' });
    const all = await call('GET stocktakes') as { total: number };
    expect(all.total).toBe(1);
    const posted = await call('GET stocktakes', {}, {}, { status: 'posted' }) as { total: number };
    expect(posted.total).toBe(0);
    const draft = await call('GET stocktakes', {}, {}, { status: 'draft' }) as { total: number };
    expect(draft.total).toBe(1);
  });
});
