/**
 * p1-gap.page.test.ts —— P1 批次 5 个接口（真库）。
 *
 * 覆盖三件容易被"看着像通了"骗过去的事：
 *   ① costHistory 的期间解析与「金额转分」——前端用 amountCents，少乘 100 看不出来；
 *   ② qualityPolicyMaterials 的写入口：重复编码必须 409，不是覆盖；
 *   ③ scheduling-conflicts 在「计划重量全为 0」时必须返回空 + note，而不是把完工重量自己跟自己比；
 *   ④ cost/calculateDraft 的部门归属与「无采购价时 amount=0 且不计入总额」。
 *
 * 数据源：本测试**自己插 fixture 到专属租户**，不依赖演练库的 legacy 数据。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import {
  P1_GAP_PAGES,
  KIND_QUALITY_MATERIAL,
  createP1GapHandlers,
} from './p1-gap.page.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '77777777-7777-4777-8777-77777777a002'; // 2026-12-14：独立租户，避免与其他测试文件共享 tenant 并行时互相清库

let pool: Pool;

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1,'p1-gap','active')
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

const routes = (): ReturnType<typeof createP1GapHandlers> => createP1GapHandlers(pool);

/** 插一条 legacy 行（kind 已含 legacy.full. 前缀） */
async function legacy(kind: string, key: string, doc: Record<string, unknown>): Promise<void> {
  await pool.query(
    `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
     values ($1,$2,$3,$4::jsonb,1, now(), now())`,
    [TENANT, kind, key, JSON.stringify(doc)],
  );
}

describe('路由声明', () => {
  it('8 条路由，路径与前端常量一致', () => {
    expect(P1_GAP_PAGES).toEqual([
      { path: 'page/costHistory', method: 'GET', kind: 'query' },
      { path: 'page/qualityPolicyMaterials', method: 'GET', kind: 'query' },
      { path: 'page/qualityPolicyMaterials', method: 'POST', kind: 'command' },
      { path: 'page/quick-stats', method: 'GET', kind: 'query' },
      { path: 'page/scheduling-conflicts', method: 'GET', kind: 'query' },
      { path: 'page/scheduling-conflicts/{}/retry', method: 'POST', kind: 'command' },
      { path: 'cost/calculateDraft', method: 'GET', kind: 'query' },
      { path: 'cost/calculateDraft/confirm', method: 'POST', kind: 'command' },
    ]);
  });
});

describe('page/costHistory', () => {
  it('期间解析 + 金额转分：盘点 10×2 + 20×3 = 80 元 → 8000 分', async () => {
    await legacy('legacy.full.kjqj', 'K-202408', {
      qj: '202408', ksrq: '2024-08-01 0:00:00', jsrq: '2024-08-31 0:00:00',
    });
    await legacy('legacy.full.clpdbnr', 'P-1', { kjqj: '202408', price: '10', hssl: '2' });
    await legacy('legacy.full.clpdbnr', 'P-2', { kjqj: '202408', price: '20', hssl: '3' });

    const res = await asTenant(() => routes().get('GET page/costHistory')!({
      query: { period: '2024-08' },
    })) as {
      period: { period: string; startDate: string; endDate: string };
      summary: { totalCents: number; itemCount: number };
      items: Array<{ id: string; amountCents: number; category: string }>;
    };

    expect(res.period).toEqual({ period: '2024-08', startDate: '2024-08-01', endDate: '2024-08-31' });
    expect(res.summary.totalCents).toBe(8000);
    expect(res.items).toHaveLength(1);
    expect(res.items[0]!.category).toBe('材料成本');
  });

  it('该期间没有盘点数据 → 不列「0 元的盘点项」（采购项也不列）', async () => {
    await legacy('legacy.full.kjqj', 'K-202409', {
      qj: '202409', ksrq: '2024-09-01 0:00:00', jsrq: '2024-09-30 0:00:00',
    });
    const res = await asTenant(() => routes().get('GET page/costHistory')!({
      query: { period: '202409' },
    })) as { items: unknown[]; summary: { totalCents: number; itemCount: number } };
    expect(res.items).toEqual([]);
    expect(res.summary).toMatchObject({ totalCents: 0, itemCount: 0 });
  });

  it('期间格式不对 → 400 INVALID_PERIOD', async () => {
    await expect(
      asTenant(() => routes().get('GET page/costHistory')!({ query: { period: '2024/08/x' } })),
    ).rejects.toMatchObject({ code: 'INVALID_PERIOD' });
  });
});

describe('page/qualityPolicyMaterials', () => {
  it('老库文档映射：code←fileSaveName、category←分类码、fileState 非空即 approved', async () => {
    await legacy('legacy.full.docFileDetails', 'D-1', {
      fileSaveName: 'a.pdf', fileCaption: '材料A', fileCx: '1', fileVersion: 'A0',
      fileState: '', publishPerson: '0574', fileDate: '2024-08-01',
    });
    await legacy('legacy.full.docFileDetails', 'D-2', {
      fileSaveName: 'b.pdf', fileCaption: '材料B', fileCx: '2', fileVersion: 'A1',
      fileState: '1', publishPerson: '0575', fileDate: '2024-08-02',
    });
    const res = await asTenant(() => routes().get('GET page/qualityPolicyMaterials')!({
      query: { page: 1, pageSize: 10 },
    })) as { items: Array<{ code: string; status: string; category: string }>; total: number };
    expect(res.total).toBe(2);
    const byCode = new Map(res.items.map((x) => [x.code, x]));
    expect(byCode.get('a.pdf')).toMatchObject({ status: 'draft', category: '分类码 1' });
    expect(byCode.get('b.pdf')).toMatchObject({ status: 'approved' });
  });

  it('新建 → draft v1；同编码再建 → 409 RECORD_ALREADY_EXISTS', async () => {
    const router = routes();
    const created = await asTenant(() => router.get('POST page/qualityPolicyMaterials')!({
      body: { code: 'QM-1', title: '首件检验规范', category: '检验', owner: '张三' },
    })) as { id: string; status: string; version: string };
    expect(created).toMatchObject({ id: 'QM-1', status: 'draft', version: 'v1' });

    await expect(
      asTenant(() => router.get('POST page/qualityPolicyMaterials')!({
        body: { code: 'QM-1', title: '重复', category: '检验', owner: '张三' },
      })),
    ).rejects.toMatchObject({ code: 'RECORD_ALREADY_EXISTS' });

    const list = await asTenant(() => router.get('GET page/qualityPolicyMaterials')!({
      query: { page: 1, pageSize: 10, keyword: '首件' },
    })) as { items: Array<{ code: string }>; total: number };
    expect(list.total).toBe(1);
    expect(list.items[0]!.code).toBe('QM-1');
    expect(KIND_QUALITY_MATERIAL).toBe('qualityPolicyMaterial');
  });
});

describe('page/quick-stats', () => {
  it('按天分桶；老库无失败标记 → failed 恒 0 且 note 说明', async () => {
    await legacy('legacy.full.czrz', 'C-1', { xdatetime: '2024-08-15 9:05:00' });
    await legacy('legacy.full.czrz', 'C-2', { xdatetime: '2024-08-15 16:06:51' });
    await legacy('legacy.full.czrz', 'C-3', { xdatetime: '2024-08-16 8:00:00' });
    await legacy('legacy.full.czrz', 'C-4', { xdatetime: '坏格式' });

    const res = await asTenant(() => routes().get('GET page/quick-stats')!({
      query: { from: '2024-08-15', to: '2024-08-16' },
    })) as {
      total: number; success: number; failed: number; successRate: number;
      buckets: Array<{ bucket: string; total: number }>; note: string;
    };
    expect(res.total).toBe(3);
    expect(res.failed).toBe(0);
    expect(res.buckets.map((b) => [b.bucket, b.total])).toEqual([
      ['2024-08-15', 2], ['2024-08-16', 1],
    ]);
    expect(res.note).toContain('没有失败标记');
  });

  it('from 晚于 to → 400', async () => {
    await expect(
      asTenant(() => routes().get('GET page/quick-stats')!({
        query: { from: '2024-08-16', to: '2024-08-15' },
      })),
    ).rejects.toMatchObject({ code: 'INVALID_RANGE' });
  });
});

describe('page/scheduling-conflicts', () => {
  it('计划重量全为 0 → 返回空 + note 说明「数据源缺一列」，不假装排程顺畅', async () => {
    await legacy('legacy.full.scheduleTotalInfo', 'S-1', {
      Gydm: 'G1', scheduleWeight: '0', finishWeight: '100', iDate: '2024-08-10',
    });
    const res = await asTenant(() => routes().get('GET page/scheduling-conflicts')!({
      query: { page: 1, pageSize: 10 },
    })) as { items: unknown[]; total: number; note: string };
    expect(res.items).toEqual([]);
    expect(res.total).toBe(0);
    expect(res.note).toContain('计划重量');
  });

  it('交期口径（2026-12-05 决策）：要求完工日已过且无完工 → 受阻；重试后 retryCount 累加', async () => {
    // 受阻项：交期已过（2026-01-01）且无完工记录
    await legacy('legacy.full.khddPmDetails', 'P-1', {
      prjNo: '2026010001', finishedPmDate: '2026-01-01 0:00:00', cpdm: 'XD-01', khdm: 'C1',
    });
    // 不受阻：交期未到（未来）
    await legacy('legacy.full.khddPmDetails', 'P-2', {
      prjNo: '2026010002', finishedPmDate: '2099-01-01 0:00:00', cpdm: 'XD-02', khdm: 'C1',
    });
    // 不受阻：交期已过但有完工
    await legacy('legacy.full.khddPmDetails', 'P-3', {
      prjNo: '2026010003', finishedPmDate: '2026-01-01 0:00:00', cpdm: 'XD-03', khdm: 'C1',
    });
    await legacy('legacy.full.produceFinishDetails', 'F-1', { prjNo: '2026010003', weight: '100' });
    await legacy('legacy.full.pubkhxx', 'K-1', { khdm: 'C1', khjc: '赛普利' });

    const list = await asTenant(() => routes().get('GET page/scheduling-conflicts')!({
      query: { page: 1, pageSize: 10 },
    })) as { items: Array<{ conflictId: string; reason: string; status: string; resourceName: string }>; total: number };
    expect(list.total).toBe(1); // 只有 P-1 受阻
    expect(list.items[0]).toMatchObject({
      conflictId: 'SC-2026010001', status: 'BLOCKED', resourceName: '赛普利',
    });
    expect(list.items[0]!.reason).toContain('交期 2026-01-01 已过');

    const retry = await asTenant(() => routes().get('POST page/scheduling-conflicts/{}/retry')!({
      params: { '1': 'SC-2026010001' },
    })) as { conflictId: string; status: string; retryCount: number };
    expect(retry).toMatchObject({ conflictId: 'SC-2026010001', status: 'RETRYING', retryCount: 1 });
  });
});

describe('cost/calculateDraft', () => {
  it('按出库部门归属：领用量 × 最近采购价；无采购价的物料 amount=0 且不计入总额', async () => {
    await legacy('legacy.full.pubbmxx', 'BM-1', { bmdm: '020503', bmmc: '辅料仓库' });
    await legacy('legacy.full.clckdnr', 'O-1', { cldm: 'M1', sl: '10', ckbmdm: '020503' });
    await legacy('legacy.full.clckdnr', 'O-2', { cldm: 'M2', sl: '5', ckbmdm: '020503' });
    await legacy('legacy.full.cljhcgdnr', 'J-1', { cldm: 'M1', cgsl: '1', cgxj: '2.5', zdrq: '2024-08-01' });
    await legacy('legacy.full.pubclxx', 'CL-1', { cldm: 'M1', clmc: '除铝剂', gg: '' });

    const res = await asTenant(() => routes().get('GET cost/calculateDraft')!({
      query: { projectCode: '020503' },
    })) as {
      projectCode: string; projectName: string; totalAmount: number; status: string;
      lines: Array<{ materialCode: string; materialName: string; unitPrice: number; amount: number }>;
      note: string;
    };
    expect(res).toMatchObject({ projectCode: '020503', projectName: '辅料仓库', status: 'DRAFT' });
    const m1 = res.lines.find((l) => l.materialCode === 'M1')!;
    expect(m1).toMatchObject({ materialName: '除铝剂', unitPrice: 2.5, amount: 25 });
    const m2 = res.lines.find((l) => l.materialCode === 'M2')!;
    expect(m2).toMatchObject({ unitPrice: 0, amount: 0 });
    // M2 没有采购价 → 不计入总额
    expect(res.totalAmount).toBe(25);
    expect(res.note).toContain('没有项目维度');
  });

  it('确认幂等：同一草稿确认两次，第二次 idempotent=true', async () => {
    const router = routes();
    const first = await asTenant(() => router.get('POST cost/calculateDraft/confirm')!({
      body: { projectCode: '020503', draftId: 'DRAFT-020503' },
    })) as { confirmed: boolean; idempotent: boolean };
    expect(first).toMatchObject({ confirmed: true, idempotent: false });
    const again = await asTenant(() => router.get('POST cost/calculateDraft/confirm')!({
      body: { projectCode: '020503', draftId: 'DRAFT-020503' },
    })) as { confirmed: boolean; idempotent: boolean };
    expect(again).toMatchObject({ confirmed: true, idempotent: true });
  });
});
