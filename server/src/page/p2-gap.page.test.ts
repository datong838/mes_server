/**
 * p2-gap.page.test.ts —— P2 批次（真库）。
 *
 * 重点验三件在 P1 吃过亏的事：
 *   ① 「主键维度」：配车交接的主键是**车次（车牌+发货日）**，不是发货单 —— 同一车次多单必须合并；
 *   ② 「缺的字段不编」：司机姓名/电话老库没有，必须返回空串（页面显示「来源缺失」），
 *      不能拿 jsrdm（接收人）冒充司机；
 *   ③ 「状态是派生的」：老库没有回单状态，按发货日期派生，边界（今天）要准。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { KIND_BILL_FOLLOW_UP, KIND_CORRECTION_FOLLOW_UP, KIND_INSPECTION_RESULT, KIND_LABOR_QUOTA, P2_GAP_PAGES, createP2GapHandlers } from './p2-gap.page.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '88888888-8888-4888-8888-888888888888';

let pool: Pool;

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1,'p2-gap','active')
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

const routes = (): ReturnType<typeof createP2GapHandlers> => createP2GapHandlers(pool);

async function legacy(kind: string, key: string, doc: Record<string, unknown>): Promise<void> {
  await pool.query(
    `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
     values ($1,$2,$3,$4::jsonb,1, now(), now())`,
    [TENANT, kind, key, JSON.stringify(doc)],
  );
}

type Item = {
  handoffId: string;
  consignmentNo: string;
  vehiclePlate: string;
  driverName: string;
  driverPhone: string;
  routeName: string;
  departAt: string;
  status: string;
  cargoSummary: string;
};

async function list(query: Record<string, unknown>): Promise<{ items: Item[]; total: number; note: string }> {
  return await asTenant(() => routes().get('GET transport/handoff')!({ query })) as {
    items: Item[]; total: number; note: string;
  };
}

describe('路由声明', () => {
  it('4 条路由（票据列表同时挂 /list 与根路径）', () => {
    expect(P2_GAP_PAGES).toContainEqual({ path: 'transport/handoff', method: 'GET', kind: 'query' });
    expect(P2_GAP_PAGES).toContainEqual({ path: 'billTracking/list', method: 'GET', kind: 'query' });
    expect(P2_GAP_PAGES).toContainEqual({ path: 'billTracking/followUp', method: 'POST', kind: 'command' });
    expect(P2_GAP_PAGES).toContainEqual({ path: 'inspection/pending', method: 'GET', kind: 'query' });
    expect(P2_GAP_PAGES).toContainEqual({ path: 'inspection/submitResult', method: 'POST', kind: 'command' });
    expect(P2_GAP_PAGES).toContainEqual({ path: 'page/correction-journey', method: 'GET', kind: 'query' });
    expect(P2_GAP_PAGES).toContainEqual({ path: 'page/correction-journey/{}/follow-up', method: 'POST', kind: 'command' });
    // A1（2026-12-05）：定额 + 工时统计
    expect(P2_GAP_PAGES).toContainEqual({ path: 'labor-quota/list', method: 'GET', kind: 'query' });
    expect(P2_GAP_PAGES).toContainEqual({ path: 'labor-quota/submit', method: 'POST', kind: 'command' });
    expect(P2_GAP_PAGES).toContainEqual({ path: 'stat/worker-hours/daily', method: 'GET', kind: 'query' });
    expect(P2_GAP_PAGES).toContainEqual({ path: 'stat/worker-hours/monthly', method: 'GET', kind: 'query' });
  });
});

describe('transport/handoff', () => {
  it('同一车牌同一天的多张发货单 → 合并成一趟车（主键是车次不是发货单）', async () => {
    await legacy('legacy.full.pubkhxx', 'K-1', { khdm: 'C1', khjc: '赛普利' });
    await legacy('legacy.full.pubkhxx', 'K-2', { khdm: 'C2', khjc: '博格' });
    await legacy('legacy.full.xsfhdml', 'F-1', {
      carno: '苏EWB695', fhrq: '2026-11-24 0:00:00', khdm: 'C1', xsfhdh: '2026110161', jsrdm: 'R1',
    });
    await legacy('legacy.full.xsfhdml', 'F-2', {
      carno: '苏EWB695', fhrq: '2026-11-24 0:00:00', khdm: 'C2', xsfhdh: '2026110162', jsrdm: 'R1',
    });
    // 同车不同日 → 另一趟
    await legacy('legacy.full.xsfhdml', 'F-3', {
      carno: '苏EWB695', fhrq: '2026-11-25 0:00:00', khdm: 'C1', xsfhdh: '2026110200',
    });

    const res = await list({ page: 1, pageSize: 10 });
    expect(res.total).toBe(2);
    const trip = res.items.find((x) => x.departAt === '2026-11-24')!;
    expect(trip.handoffId).toBe('TH-苏EWB695-2026-11-24');
    expect(trip.routeName).toBe('2 个客户');
    expect(trip.cargoSummary).toContain('2 张发货单');
    // 该车次首张发货单号（min），不是随便一张
    expect(trip.consignmentNo).toBe('2026110161');
  });

  it('司机姓名/电话为空（老库没有），不拿 jsrdm 接收人冒充', async () => {
    await legacy('legacy.full.xsfhdml', 'F-1', {
      carno: '苏EWB695', fhrq: '2026-11-24 0:00:00', khdm: 'C1', xsfhdh: 'B1', jsrdm: 'R1',
    });
    const res = await list({ page: 1, pageSize: 10 });
    expect(res.items[0]!.driverName).toBe('');
    expect(res.items[0]!.driverPhone).toBe('');
    // 2026-12-14：页面文案按「业务岗不出现『老库』」统一改成「现有数据」，断言同步跟进（行为未变）
    expect(res.note).toContain('司机姓名/电话现有数据没有');
  });

  it('状态按发货日期派生：过去=DELIVERED、今天=IN_TRANSIT、未来=PENDING', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    for (const [k, d] of [['A', yesterday], ['B', today], ['C', tomorrow]] as const) {
      await legacy('legacy.full.xsfhdml', `F-${k}`, {
        carno: `车${k}`, fhrq: `${d} 0:00:00`, khdm: 'C1', xsfhdh: `B${k}`,
      });
    }
    const res = await list({ page: 1, pageSize: 10 });
    const byDate = new Map(res.items.map((x) => [x.departAt, x.status]));
    expect(byDate.get(yesterday)).toBe('DELIVERED');
    expect(byDate.get(today)).toBe('IN_TRANSIT');
    expect(byDate.get(tomorrow)).toBe('PENDING');
  });

  it('状态筛选与关键字筛选生效；没有车牌的行不计入车次', async () => {
    await legacy('legacy.full.xsfhdml', 'F-1', {
      carno: '苏EWB695', fhrq: '2020-01-01 0:00:00', khdm: 'C1', xsfhdh: 'B1',
    });
    await legacy('legacy.full.xsfhdml', 'F-2', {
      carno: '', fhrq: '2020-01-01 0:00:00', khdm: 'C1', xsfhdh: 'B2',
    });
    const all = await list({ page: 1, pageSize: 10 });
    expect(all.total).toBe(1);

    const delivered = await list({ page: 1, pageSize: 10, status: 'DELIVERED' });
    expect(delivered.total).toBe(1);
    const pending = await list({ page: 1, pageSize: 10, status: 'PENDING' });
    expect(pending.total).toBe(0);

    const kw = await list({ page: 1, pageSize: 10, keyword: 'EWB695' });
    expect(kw.total).toBe(1);
    const noHit = await list({ page: 1, pageSize: 10, keyword: '不存在的车' });
    expect(noHit.total).toBe(0);
  });
});

describe('billTracking', () => {
  type Row = {
    billNo: string; drawer: string; payee: string; amount: number; currency: string;
    issueDate: string; dueDate: string; status: string; lastFollowUpAt: string | null;
  };

  async function billList(query: Record<string, unknown>): Promise<{ rows: Row[]; total: number; note: string }> {
    return await asTenant(() => routes().get('GET billTracking/list')!({ query })) as {
      rows: Row[]; total: number; note: string;
    };
  }

  it('主键用 pjid（票据号 pjhm 全空）：billNo=pjid、payee=客户名、status 按有无付款日派生', async () => {
    await legacy('legacy.full.pubkhxx', 'K-1', { khdm: 'C1', khjc: '赛普利' });
    await legacy('legacy.full.hkhl', 'H-1', {
      pjid: '2026100002', pjhm: '', je: '500000', khdm: 'C1', fsrq: '2026-10-12 0:00:00',
      payDate: '', billBankName: '', hl: '1', auditState: '00',
    });
    await legacy('legacy.full.hkhl', 'H-2', {
      pjid: '2026090016', pjhm: '', je: '100', khdm: 'C1', fsrq: '2026-09-30 0:00:00',
      payDate: '2026-11-01 0:00:00', billBankName: '兴业银行常州分行', hl: '1', auditState: '00',
    });

    const res = await billList({ page: 1, pageSize: 10, status: 'ALL' });
    expect(res.total).toBe(2);
    const byNo = new Map(res.rows.map((r) => [r.billNo, r]));
    expect(byNo.get('2026100002')).toMatchObject({
      payee: '赛普利', amount: 500000, currency: 'CNY', issueDate: '2026-10-12',
      status: 'ISSUED', dueDate: '',
    });
    expect(byNo.get('2026090016')).toMatchObject({
      status: 'SETTLED', dueDate: '2026-11-01', drawer: '兴业银行常州分行',
    });
    expect(res.note).toContain('pjhm');
  });

  it('根路径 billTracking 与 /list 返回同一份数据（探测/手工调用入口）', async () => {
    await legacy('legacy.full.hkhl', 'H-1', { pjid: 'B000001', je: '1', khdm: 'C1', fsrq: '2026-01-01 0:00:00' });
    const viaList = await asTenant(() => routes().get('GET billTracking/list')!({ query: { page: 1, pageSize: 5 } })) as { total: number };
    const viaRoot = await asTenant(() => routes().get('GET billTracking')!({ query: { page: 1, pageSize: 5 } })) as { total: number };
    expect(viaList.total).toBe(1);
    expect(viaRoot.total).toBe(1);
  });

  it('跟进：票据不存在 → 404；成功 → 列表带 lastFollowUpAt；同 idempotencyKey 重复提交只落一条', async () => {
    await legacy('legacy.full.hkhl', 'H-1', { pjid: 'B000001', je: '1', khdm: 'C1', fsrq: '2026-01-01 0:00:00' });
    const router = routes();

    await expect(
      asTenant(() => router.get('POST billTracking/followUp')!({
        body: { billNo: 'NOPE9999', action: 'FOLLOW_UP', remark: '', idempotencyKey: 'k1' },
      })),
    ).rejects.toMatchObject({ code: 'BILL_NOT_FOUND' });

    const first = await asTenant(() => router.get('POST billTracking/followUp')!({
      body: { billNo: 'B000001', action: 'FOLLOW_UP', remark: '已电话催收', idempotencyKey: 'k1' },
    })) as { billNo: string; lastFollowUpAt: string; idempotentReplay: boolean };
    expect(first.idempotentReplay).toBe(false);
    expect(first.lastFollowUpAt).not.toBe('');

    const again = await asTenant(() => router.get('POST billTracking/followUp')!({
      body: { billNo: 'B000001', action: 'FOLLOW_UP', remark: '已电话催收', idempotencyKey: 'k1' },
    })) as { idempotentReplay: boolean; lastFollowUpAt: string };
    expect(again.idempotentReplay).toBe(true);
    expect(again.lastFollowUpAt).toBe(first.lastFollowUpAt);

    const list = await asTenant(() => router.get('GET billTracking/list')!({
      query: { page: 1, pageSize: 5 },
    })) as { rows: Array<{ lastFollowUpAt: string | null }> };
    expect(list.rows[0]!.lastFollowUpAt).toBe(first.lastFollowUpAt);

    const rows = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind=$2`,
      [TENANT, KIND_BILL_FOLLOW_UP]);
    expect(rows.rows[0]!.c).toBe('1');
  });
});

describe('inspection/pending + submitResult', () => {
  type Mat = {
    materialCode: string; materialName: string; batchNo: string; quantity: number;
    unit: string; supplierCode: string; supplierName: string;
    inspectionStatus: 'PENDING' | 'PASSED' | 'REJECTED';
  };

  async function pending(orderNo: string): Promise<{ orderNo: string; materials: Mat[]; note: string }> {
    return await asTenant(() => routes().get('GET inspection/pending')!({
      query: { orderNo },
    })) as { orderNo: string; materials: Mat[]; note: string };
  }

  it('orderNo = 入库单号 rkdh：物料名来自主数据；批次/单位/供应商如实留空', async () => {
    await legacy('legacy.full.pubclxx', 'CL-1', { cldm: '03010062', clmc: '木箱子 印字', gg: '' });
    await legacy('legacy.full.clrkdnr', 'R-1', { rkdh: '2024090001', cldm: '03010062', sl: '7', ph: '' });
    await legacy('legacy.full.clrkdnr', 'R-2', { rkdh: '2024090001', cldm: '03010101', sl: '500', ph: 'B1' });

    const res = await pending('2024090001');
    expect(res.orderNo).toBe('2024090001');
    expect(res.materials).toHaveLength(2);
    const first = res.materials.find((m) => m.materialCode === '03010062')!;
    expect(first).toMatchObject({
      materialName: '木箱子 印字', quantity: 7, batchNo: '', unit: '',
      supplierCode: '', supplierName: '', inspectionStatus: 'PENDING',
    });
    const second = res.materials.find((m) => m.materialCode === '03010101')!;
    expect(second.batchNo).toBe('B1');
    expect(res.note).toContain('rkdh');
    // 老库订单号 ddh 全空，是本接口把 orderNo 解释为入库单号的原因
    expect(res.note).toContain('ddh');
  });

  it('入库单不存在 → 404 E_ORDER_NOT_FOUND；缺 orderNo → 400', async () => {
    await expect(
      asTenant(() => routes().get('GET inspection/pending')!({ query: { orderNo: 'NOPE0001' } })),
    ).rejects.toMatchObject({ code: 'E_ORDER_NOT_FOUND' });
    await expect(
      asTenant(() => routes().get('GET inspection/pending')!({ query: {} })),
    ).rejects.toMatchObject({ code: 'E_ORDER_NO_REQUIRED' });
  });

  it('提交检验结果 → 该物料状态变 PASSED；重复提交幂等不覆盖', async () => {
    await legacy('legacy.full.clrkdnr', 'R-1', { rkdh: '2024090001', cldm: '03010062', sl: '7', ph: '' });
    const router = routes();

    const first = await asTenant(() => router.get('POST inspection/submitResult')!({
      body: {
        orderNo: '2024090001', materialCode: '03010062', batchNo: '',
        result: 'PASSED', remark: '首检合格', idempotencyKey: 'k1',
      },
    })) as { success: boolean; code: string; data: { recordId: string } };
    expect(first.success).toBe(true);
    expect(first.data.recordId).toContain('2024090001');

    // 幂等：同一 (单号,物料,批次) 再提交，只回放不覆盖（即使这次给的是 REJECTED）
    const again = await asTenant(() => router.get('POST inspection/submitResult')!({
      body: { orderNo: '2024090001', materialCode: '03010062', batchNo: '', result: 'REJECTED' },
    })) as { success: boolean; message: string };
    expect(again.success).toBe(true);
    expect(again.message).toContain('幂等');

    const list = await pending('2024090001');
    expect(list.materials[0]!.inspectionStatus).toBe('PASSED');

    const rows = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind=$2`,
      [TENANT, KIND_INSPECTION_RESULT]);
    expect(rows.rows[0]!.c).toBe('1');
  });

  it('给不存在的物料记检验结论 → 404 E_MATERIAL_NOT_FOUND；result 非法 → 400', async () => {
    await legacy('legacy.full.clrkdnr', 'R-1', { rkdh: '2024090001', cldm: '03010062', sl: '7' });
    const router = routes();
    await expect(
      asTenant(() => router.get('POST inspection/submitResult')!({
        body: { orderNo: '2024090001', materialCode: 'NOPE', batchNo: '', result: 'PASSED' },
      })),
    ).rejects.toMatchObject({ code: 'E_MATERIAL_NOT_FOUND' });
    await expect(
      asTenant(() => router.get('POST inspection/submitResult')!({
        body: { orderNo: '2024090001', materialCode: '03010062', batchNo: '', result: 'MAYBE' },
      })),
    ).rejects.toMatchObject({ code: 'E_INVALID_RESULT' });
  });
});

describe('page/correction-journey', () => {
  type Row = {
    id: string; productionOrderNo: string; productName: string; batchNo: string;
    plannedQty: number; actualQty: number; diffQty: number; diffReason: string;
    status: string; owner: string; updatedAt: string;
  };

  async function cjList(query: Record<string, unknown>): Promise<{ items: Row[]; total: number; note: string }> {
    return await asTenant(() => routes().get('GET page/correction-journey')!({ query })) as {
      items: Row[]; total: number; note: string;
    };
  }

  it('按 prjNo 对齐计划(ypczl)与完工(weight)：差异=计划-实际；无跟进时 OPEN', async () => {
    await legacy('legacy.full.khddPmDetails', 'P-1', { prjNo: '2026010001', ypczl: '1000', cpdm: 'XD-01', finishedPmDate: '2026-01-20' });
    await legacy('legacy.full.produceFinishDetails', 'F-1', { prjNo: '2026010001', weight: '600', finishDate: '2026-01-18' });
    await legacy('legacy.full.produceFinishDetails', 'F-2', { prjNo: '2026010001', weight: '150', finishDate: '2026-01-19' });
    // 没有完工的项目 → 全额欠产
    await legacy('legacy.full.khddPmDetails', 'P-2', { prjNo: '2026010002', ypczl: '500', cpdm: 'XD-02', finishedPmDate: '2026-02-01' });

    const res = await cjList({ page: 1, pageSize: 10 });
    expect(res.total).toBe(2);
    const byId = new Map(res.items.map((x) => [x.id, x]));
    const r1 = byId.get('2026010001')!;
    expect(r1.plannedQty).toBe(1000);
    expect(r1.actualQty).toBe(750);
    expect(r1.diffQty).toBe(250);
    expect(r1.status).toBe('OPEN');
    // 前端必填校验的三个无源字段必须是占位说明而非空串（否则页面抛 E_INVALID_RECORD）
    expect(r1.batchNo.length).toBeGreaterThan(0);
    expect(r1.diffReason.length).toBeGreaterThan(0);
    expect(r1.owner.length).toBeGreaterThan(0);
    const r2 = byId.get('2026010002')!;
    expect(r2.actualQty).toBe(0);
    expect(r2.diffQty).toBe(500);
    expect(res.note).toContain('ypczl');
  });

  it('跟进后状态变 FOLLOWING；不存在的项目 404；note 说明空说明 400', async () => {
    await legacy('legacy.full.khddPmDetails', 'P-1', { prjNo: '2026010001', ypczl: '100', cpdm: 'XD-01' });
    const router = routes();
    const r = await asTenant(() => router.get('POST page/correction-journey/{}/follow-up')!({
      params: { '1': '2026010001' },
      body: { note: '已安排补产 300kg' },
    })) as { ok: boolean; id: string };
    expect(r.ok).toBe(true);

    const list = await cjList({ page: 1, pageSize: 10, status: 'FOLLOWING' });
    expect(list.total).toBe(1);
    expect(list.items[0]!.status).toBe('FOLLOWING');

    await expect(
      asTenant(() => router.get('POST page/correction-journey/{}/follow-up')!({
        params: { '1': 'NOPE9999' }, body: { note: 'x' },
      })),
    ).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    await expect(
      asTenant(() => router.get('POST page/correction-journey/{}/follow-up')!({
        params: { '1': '2026010001' }, body: { note: '   ' },
      })),
    ).rejects.toMatchObject({ code: 'E_INVALID_NOTE' });

    const rows = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind=$2`,
      [TENANT, KIND_CORRECTION_FOLLOW_UP]);
    expect(rows.rows[0]!.c).toBe('1');
  });
});

describe('A1 员工定额（labor-quota）', () => {
  type QuotaItem = {
    id: string; employeeId: string; employeeName: string; period: string;
    quotaHours: number; actualHours: number; quotaSource: string; suggestedHours: number;
  };

  async function quotaList(period: string, keyword = ''): Promise<{ items: QuotaItem[]; total: number; note: string }> {
    return await asTenant(() => routes().get('GET labor-quota/list')!({
      query: { period, keyword, page: 1, pageSize: 50 },
    })) as { items: QuotaItem[]; total: number; note: string };
  }

  /** 直接插月统计（模拟 stat_worker_hours.mjs 的产出） */
  async function seedStat(worker: string, name: string, month: string, avgDaily: number, days: number, totalMin: number): Promise<void> {
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1,'statWorkerMonthly',$2,$3::jsonb,1,now(),now())`,
      [TENANT, `${worker}-${month}`, JSON.stringify({
        workerCode: worker, workerName: name, month,
        avgDailyMinutes: avgDaily, activeDays: days, totalMinutes: totalMin,
        efficiencyScore: null, topProcesses: [],
      })]);
  }

  it('建议定额 = 近3月日均中位数 × 出勤天数中位数（月小时）；无人工值时 quotaSource=suggested', async () => {
    // 近 3 个月：9h×20天 / 7h×18天 / 8h×22天 → 日均中位 8h、天数中位 20 → 建议 160h/月
    await seedStat('W-001', '张三', '2026-09', 9 * 60, 20, 9 * 60 * 20);
    await seedStat('W-001', '张三', '2026-10', 7 * 60, 18, 7 * 60 * 18);
    await seedStat('W-001', '张三', '2026-11', 8 * 60, 22, 8 * 60 * 22);

    const res = await quotaList('2026-11');
    const zhang = res.items.find((x) => x.employeeId === 'W-001')!;
    expect(zhang.suggestedHours).toBe(160); // 8h × 20 天
    expect(zhang.quotaHours).toBe(160);
    expect(zhang.quotaSource).toBe('suggested');
    expect(zhang.actualHours).toBe(8 * 22); // 176h（该月统计）
    expect(res.note).toContain('中位数');
  });

  it('人工提交后 quotaSource=manual 且覆盖建议值；同 requestId 幂等重放；新 requestId 覆盖修改', async () => {
    await legacy('legacy.full.pubygxx', 'YG-W2', { ygdm: 'W-002', ygxm: '李四' });
    await seedStat('W-002', '李四', '2026-11', 8 * 60, 20, 160 * 60);
    const router = routes();

    const first = await asTenant(() => router.get('POST labor-quota/submit')!({
      body: { employeeId: 'W-002', period: '2026-11', quotaHours: 200, requestId: 'rq-A' },
    })) as { quotaHours: number; replayed: boolean };
    expect(first).toMatchObject({ quotaHours: 200, replayed: false });

    // 重放值也必须合法（校验先于幂等——非法值不静默回放，2026-12-05 实现语义）
    const replay = await asTenant(() => router.get('POST labor-quota/submit')!({
      body: { employeeId: 'W-002', period: '2026-11', quotaHours: 205, requestId: 'rq-A' },
    })) as { quotaHours: number; replayed: boolean };
    expect(replay).toMatchObject({ quotaHours: 200, replayed: true }); // 同幂等键：回放旧值不采纳 205

    const update = await asTenant(() => router.get('POST labor-quota/submit')!({
      body: { employeeId: 'W-002', period: '2026-11', quotaHours: 210, requestId: 'rq-B' },
    })) as { quotaHours: number; replayed: boolean };
    expect(update).toMatchObject({ quotaHours: 210, replayed: false });

    const res = await quotaList('2026-11');
    const li = res.items.find((x) => x.employeeId === 'W-002')!;
    expect(li.quotaSource).toBe('manual');
    expect(li.quotaHours).toBe(210);
    expect(li.suggestedHours).toBe(160); // 建议值仍可见（供对照）
  });

  it('校验：period 格式 400 / quotaHours 越界 400 / 不存在员工 404', async () => {
    const router = routes();
    await expect(
      asTenant(() => router.get('GET labor-quota/list')!({ query: { period: '2026/11' } })),
    ).rejects.toMatchObject({ code: 'E_INVALID_PERIOD' });
    await expect(
      asTenant(() => router.get('POST labor-quota/submit')!({
        body: { employeeId: 'W-001', period: '2026-11', quotaHours: 900, requestId: 'r1' },
      })),
    ).rejects.toMatchObject({ code: 'E_INVALID_QUOTA' });
    await expect(
      asTenant(() => router.get('POST labor-quota/submit')!({
        body: { employeeId: 'NOPE', period: '2026-11', quotaHours: 100, requestId: 'r2' },
      })),
    ).rejects.toMatchObject({ code: 'E_INVALID_EMPLOYEE' });
  });

  it('工时统计查询接口：monthly 按 workerCode/month 过滤', async () => {
    await seedStat('W-003', '王五', '2026-10', 7 * 60, 18, 126 * 60);
    const r = await asTenant(() => routes().get('GET stat/worker-hours/monthly')!({
      query: { workerCode: 'W-003', month: '2026-10', page: 1, pageSize: 10 },
    })) as { items: Array<{ workerName: string; avgDailyMinutes: number }>; total: number };
    expect(r.total).toBe(1);
    expect(r.items[0]).toMatchObject({ workerName: '王五', avgDailyMinutes: 420 });
    const daily = await asTenant(() => routes().get('GET stat/worker-hours/daily')!({
      query: { workerCode: 'W-003', page: 1, pageSize: 10 },
    })) as { total: number };
    expect(daily.total).toBe(0); // 该租户没有日统计种子——查询通、如实 0
  });
});
