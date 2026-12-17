/**
 * purchase-flow.page.test.ts —— 采购域（真库）。
 *
 * 重点：D-30/D-32（2026-12-08 修）。
 *   ① 需求明细 `materialNeedDetails` 只有 `cldm`，没有名称与单位；
 *      原实现把 `wlgg`（规格，多为 null）当名称、单位写死 `'kg'` → 页面整列「来源缺失」+ 单位错。
 *   ② 修法：关联 `pubclxx` 取 `clmc`(名称)/`gg`(规格)/`jldw`(单位)；主数据查不到时如实留空，不编。
 *   ③ 老库原值脏（需求日 2006 年）只打 `dateSuspect` 标记，不改数。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createPurchaseFlowHandlers } from './purchase-flow.page.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '77777777-7777-4777-8777-77777777a004'; // 2026-12-14：独立租户，避免与其他测试文件共享 tenant 并行时互相清库

let pool: Pool;

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1,'purchase-flow','active')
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

const routes = () => createPurchaseFlowHandlers(pool);

async function legacy(kind: string, key: string, doc: Record<string, unknown>): Promise<void> {
  await pool.query(
    `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
     values ($1,$2,$3,$4::jsonb,1, now(), now())`,
    [TENANT, kind, key, JSON.stringify(doc)],
  );
}

type Item = {
  demandId: string;
  materialCode: string;
  materialName: string;
  spec: string;
  unit: string;
  requiredDate: string;
  dateSuspect: boolean;
};

async function pending(query: Record<string, unknown> = {}): Promise<{ items: Item[]; total: number }> {
  return await asTenant(() => routes().get('GET purchase/demand/pending')!({ query })) as {
    items: Item[]; total: number;
  };
}

describe('GET purchase/demand/pending —— 物料名称与单位来自主数据', () => {
  beforeEach(async () => {
    // 主数据：M1 有名称/规格/单位；M2 故意不建 → 必须留空
    await legacy('legacy.full.pubclxx', 'M1', { cldm: 'M1', clmc: '冷却器', gg: '10平方', jldw: '台' });
    await legacy('legacy.full.materialNeedDetails', 'N1-1', {
      sqdh: 'N1', cx: 1, cldm: 'M1', wlgg: null, iState: '05',
      needQuantity: 1, auditQuantity: 1, needDate: '2026-03-02 0:00:00', hasBuyFlag: null,
    });
    await legacy('legacy.full.materialNeedDetails', 'N2-1', {
      sqdh: 'N2', cx: 1, cldm: 'M2', wlgg: '外协件', iState: '05',
      needQuantity: 2, auditQuantity: 2, needDate: '2006-06-15 0:00:00', hasBuyFlag: null,
    });
  });

  it('名称取 clmc、规格取 gg、单位取 jldw（不是写死的 kg）', async () => {
    const r = await pending();
    const m1 = r.items.find((x) => x.materialCode === 'M1')!;
    expect(m1.materialName).toBe('冷却器');
    expect(m1.spec).toBe('10平方');
    expect(m1.unit).toBe('台');
  });

  it('主数据查不到 → 名称/单位留空，不拿规格冒充名称', async () => {
    const r = await pending();
    const m2 = r.items.find((x) => x.materialCode === 'M2')!;
    expect(m2.materialName).toBe('');
    expect(m2.unit).toBe('');
    // 规格字段仍保留源值（wlgg 是规格而不是名称）
    expect(m2.spec).toBe('外协件');
  });

  it('需求日 2006 年 → dateSuspect=true，正常年份=false，且不改原值', async () => {
    const r = await pending();
    expect(r.items.find((x) => x.materialCode === 'M2')!.requiredDate).toBe('2006-06-15');
    expect(r.items.find((x) => x.materialCode === 'M2')!.dateSuspect).toBe(true);
    expect(r.items.find((x) => x.materialCode === 'M1')!.dateSuspect).toBe(false);
  });

  it('只取 iState=05（已批复），未批复的不出现在待分配列表', async () => {
    await legacy('legacy.full.materialNeedDetails', 'N3-1', {
      sqdh: 'N3', cx: 1, cldm: 'M1', iState: '03', needQuantity: 9, needDate: '2026-03-05 0:00:00',
    });
    const r = await pending();
    expect(r.items.some((x) => x.demandId.startsWith('N3'))).toBe(false);
    expect(r.total).toBe(2);
  });
});
