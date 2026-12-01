/**
 * production.page.test.ts —— 报工/完工（真库）
 *
 * 每条断言对应一条从 `edit_2026FinishDetails`（584 行）读出、并用真实数据验证过的语义：
 *   ① 成型工序 gydm='00' 同工序 → 在制结存 +1（实测 gydm='00' 有 12,171 行）
 *   ② 跨工序流转 → -1；转制车间 → 0
 *   ③ 模具产出按几何公式，且**单位是吨**（实测 totalWeight 均值 4.34）
 *   ④ 模具产出只在「gydm='00' 且 from=to 且同部门 且 modelFunction='生产'」四条件同时成立时回写
 *   ⑤ 订单完工只算合格品（qaState=0），且超报工 409（老系统没有这个校验）
 *   ⑥ 工时分摊：显式分配 + 剩余均分
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import {
  PRODUCTION_PAGES, KIND_PRODUCTION_REPORT, KIND_LABOR_ENTRY,
  createProductionHandlers, moldOutputWeightTon, shouldWriteMoldOutput,
} from './production.page.js';
import { KIND_ORDER } from './legacy-write.page.js';
import { KIND_MOLD_USAGE, createMoldHandlers } from './mold.page.js';

const DB = process.env.MES_TEST_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';
const BAL = 'inventoryBalance';
const MOV = 'inventoryMovement';

let pool: Pool;
type H = Map<string, (input: unknown) => Promise<unknown>>;
let prod: H;

const call = (key: string, params: Record<string, string> = {}, body: unknown = {}) =>
  withRequestContext({ tenantId: TENANT, credentialId: 'prod-test' }, () =>
    prod.get(key)!({ query: {}, body, params }));

const store = () => createJsonStore({ db: pool, tenantId: TENANT, now: () => new Date() });
const balanceOf = async (key: string) => {
  const r = await pool.query(
    `select (doc->>'quantity')::numeric q from records_data where tenant_id=$1 and kind=$2 and key=$3`,
    [TENANT, BAL, key]);
  return r.rowCount ? Number(r.rows[0].q) : null;
};

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 6 });
  await pool.query(`insert into auth.tenant (tenant_id,name,status) values ($1,'prod-test','active') on conflict do nothing`, [TENANT]);
  prod = createProductionHandlers(pool) as unknown as H;
});
beforeEach(async () => {
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
});
afterAll(async () => {
  await pool.query('delete from records_data where tenant_id=$1', [TENANT]);
  await pool.query('delete from auth.tenant where tenant_id=$1', [TENANT]);
  await pool.end();
});

describe('模具产量公式（纯函数）', () => {
  it('10 支 × 6m × Φ100 → 0.8906 吨（手算：体积 0.0471m³ × 2.7t/m³ × 0.7 成品率 × 10）', () => {
    const t = moldOutputWeightTon(10, 6000, 100);
    expect(t).toBeCloseTo(0.8906, 3);
    // 单支校验：Φ100 × 6000mm 铝棒 = π×0.05²×6 × 2700 = 127.2 kg，×0.7×10 = 890.6 kg = 0.8906 t
  });

  it('单位是吨：实测 clshdnr.totalWeight 均值 4.34，若按 kg 则模具只产出 4 公斤（不可能）', () => {
    const t = moldOutputWeightTon(50, 6000, 120);
    expect(t).toBeGreaterThan(1); // 吨级
    expect(t).toBeLessThan(50);
  });

  it('四个条件缺一不可', () => {
    const base = { toOperation: '00', fromOperation: '00', fromDepartment: 'D1', toDepartment: 'D1', modelFunction: '生产', moldCode: 'MJ1' };
    expect(shouldWriteMoldOutput({ ...base, qty: 1, qaState: 0, lineNo: 1, itemCode: 'A' })).toBe(true);
    expect(shouldWriteMoldOutput({ ...base, toOperation: '01', qty: 1, qaState: 0, lineNo: 1, itemCode: 'A' })).toBe(false);
    expect(shouldWriteMoldOutput({ ...base, fromOperation: '01', qty: 1, qaState: 0, lineNo: 1, itemCode: 'A' })).toBe(false);
    expect(shouldWriteMoldOutput({ ...base, toDepartment: 'D2', qty: 1, qaState: 0, lineNo: 1, itemCode: 'A' })).toBe(false);
    // '试样' 不是 '生产'（实测 modelFunction 值域是 生产/返工/试样）
    expect(shouldWriteMoldOutput({ ...base, modelFunction: '试样', qty: 1, qaState: 0, lineNo: 1, itemCode: 'A' })).toBe(false);
  });
});

describe('报工单', () => {
  it('注册 4 条路由', () => {
    expect(PRODUCTION_PAGES.map((d) => `${d.method} ${d.path}`)).toEqual([
      'POST production/reports/draft',
      'POST production/reports/{}/confirm',
      'POST production/reports/{}/cancel',
      'GET production/reports/{}',
    ]);
  });

  it('成型同工序 → 在制结存 +qty；跨工序 → -qty；转制车间 → 0', async () => {
    await call('POST production/reports/draft', {}, {
      reportNo: 'RB-1', reportedOn: '2026-12-01',
      lines: [
        // 成型：同工序 '00'，作业类型 00 → +1
        { itemCode: 'W-1', specNo: 'P-1', toOperation: '00', fromOperation: '00', toDepartment: 'D1', fromDepartment: 'D1', qty: 100, qaState: 0, jobType: '00' },
        // 流转：'00' → '01' → -1
        { itemCode: 'W-1', specNo: 'P-1', toOperation: '01', fromOperation: '00', toDepartment: 'D1', fromDepartment: 'D1', qty: 30, qaState: 0, jobType: '00' },
        // 转制车间：-1 规则被 conversionWorkshop 覆盖 → 0
        { itemCode: 'W-2', specNo: 'P-2', toOperation: '05', fromOperation: '00', toDepartment: 'D1', fromDepartment: 'D1', qty: 7, qaState: 0, conversionWorkshop: true },
      ],
    });
    const r = await call('POST production/reports/{}/confirm', { 0: 'RB-1' }) as {
      effects: Array<{ lineNo: number; sign: number; delta: number; balanceKey: string }>;
    };
    expect(r.effects.map((e) => [e.lineNo, e.sign, e.delta])).toEqual([[1, 1, 100], [2, -1, -30], [3, 0, 0]]);
    expect(await balanceOf('W-1#00#D1#P-1')).toBe(100);
    expect(await balanceOf('W-1#01#D1#P-1')).toBe(-30);
    expect(await balanceOf('W-2#05#D1#P-2')).toBeNull(); // sign=0 不建桶
  });

  it('成型报废 → -1；非成型同工序 → 0', async () => {
    await call('POST production/reports/draft', {}, {
      reportNo: 'RB-Q', reportedOn: '2026-12-01',
      lines: [
        { itemCode: 'W-3', toOperation: '00', fromOperation: '00', toDepartment: 'D1', fromDepartment: 'D1', qty: 5, qaState: 2, jobType: '00' },
        { itemCode: 'W-4', toOperation: '02', fromOperation: '02', toDepartment: 'D1', fromDepartment: 'D1', qty: 9, qaState: 0, jobType: '01' },
      ],
    });
    const r = await call('POST production/reports/{}/confirm', { 0: 'RB-Q' }) as { effects: Array<{ sign: number }> };
    expect(r.effects.map((e) => e.sign)).toEqual([-1, 0]);
  });

  it('模具产出：符合四条件才回写使用中批次，单位转 kg', async () => {
    // 先建模具并开始使用
    const moldH = createMoldHandlers(pool) as unknown as H;
    await withRequestContext({ tenantId: TENANT, credentialId: 'x' }, () =>
      moldH.get('POST molds/{}/usage/start')!({ query: {}, body: {}, params: { 0: 'MJ-9' } }));

    await call('POST production/reports/draft', {}, {
      reportNo: 'RB-M', reportedOn: '2026-12-01',
      lines: [{
        itemCode: 'W-5', toOperation: '00', fromOperation: '00',
        toDepartment: 'D1', fromDepartment: 'D1', qty: 10, qaState: 0, jobType: '00',
        moldCode: 'MJ-9', modelFunction: '生产',
        stickQuantity: 10, stickLenMm: 6000, stickDiameterMm: 100,
      }],
    });
    const r = await call('POST production/reports/{}/confirm', { 0: 'RB-M' }) as {
      effects: Array<{ mold: { addedWeightKg: number } | null }>;
    };
    expect(r.effects[0]!.mold!.addedWeightKg).toBeCloseTo(890.6, 0); // 0.8906 吨 → 890.6 kg
    const usage = await store().get<{ outputWeightKg: number }>(KIND_MOLD_USAGE, 'MJ-9#1');
    expect(usage!.doc.outputWeightKg).toBeCloseTo(890.6, 0);
  });

  it('模具没有使用中批次时跳过回写并说明原因', async () => {
    await call('POST production/reports/draft', {}, {
      reportNo: 'RB-M2', reportedOn: '2026-12-01',
      lines: [{
        itemCode: 'W-6', toOperation: '00', fromOperation: '00', toDepartment: 'D1', fromDepartment: 'D1',
        qty: 1, qaState: 0, jobType: '00', moldCode: 'MJ-NONE', modelFunction: '生产',
        stickQuantity: 1, stickLenMm: 6000, stickDiameterMm: 100,
      }],
    });
    const r = await call('POST production/reports/{}/confirm', { 0: 'RB-M2' }) as {
      effects: Array<{ mold: { skipped?: string } | null }>;
    };
    expect(r.effects[0]!.mold!.skipped).toContain('没有使用中');
  });

  it('订单完工只算合格；超报工 409', async () => {
    await store().put(KIND_ORDER, 'SO-P', {
      orderNo: 'SO-P', customerCode: 'C1', orderedOn: '2026-12-01',
      lines: [{ lineNo: 1, itemCode: 'W-7', qty: 100, uom: 'PCS', unitPrice: 1, priceType: 1, shippedQty: 0 }],
      status: 'approved', version: '1', totalQty: 100, totalAmount: 100,
    });

    await call('POST production/reports/draft', {}, {
      reportNo: 'RB-O', reportedOn: '2026-12-01',
      lines: [
        { itemCode: 'W-7', toOperation: '00', fromOperation: '00', toDepartment: 'D1', fromDepartment: 'D1', qty: 60, qaState: 0, jobType: '00', orderNo: 'SO-P', orderLineNo: 1 },
        { itemCode: 'W-7', toOperation: '00', fromOperation: '00', toDepartment: 'D1', fromDepartment: 'D1', qty: 20, qaState: 2, jobType: '00', orderNo: 'SO-P', orderLineNo: 1 },
      ],
    });
    const r = await call('POST production/reports/{}/confirm', { 0: 'RB-O' }) as { orderBumps: Array<{ completedQty: number }> };
    expect(r.orderBumps[0]!.completedQty).toBe(60); // 报废的 20 不计
    const od = await store().get<{ lines: Array<{ completedQty?: number }> }>(KIND_ORDER, 'SO-P');
    expect(od!.doc.lines[0]!.completedQty).toBe(60);

    // 再报 50 → 110 > 100 → 409
    await call('POST production/reports/draft', {}, {
      reportNo: 'RB-O2', reportedOn: '2026-12-02',
      lines: [{ itemCode: 'W-7', toOperation: '00', fromOperation: '00', toDepartment: 'D1', fromDepartment: 'D1', qty: 50, qaState: 0, jobType: '00', orderNo: 'SO-P', orderLineNo: 1 }],
    });
    await expect(call('POST production/reports/{}/confirm', { 0: 'RB-O2' }))
      .rejects.toMatchObject({ code: 'OVER_PRODUCTION' });
  });

  it('工时分摊：显式 + 剩余均分，生成 laborEntry', async () => {
    await call('POST production/reports/draft', {}, {
      reportNo: 'RB-W', reportedOn: '2026-12-01',
      lines: [{
        itemCode: 'W-8', toOperation: '00', fromOperation: '00', toDepartment: 'D1', fromDepartment: 'D1',
        qty: 1, qaState: 0, jobType: '00', workMinutes: 100, teamCode: 'T1',
        workers: [
          { employeeCode: 'E1', allocatedMinutes: 40, isLeader: true },
          { employeeCode: 'E2' },
          { employeeCode: 'E3' },
        ],
      }],
    });
    const r = await call('POST production/reports/{}/confirm', { 0: 'RB-W' }) as { effects: Array<{ laborEntries: number }> };
    expect(r.effects[0]!.laborEntries).toBe(3);
    const e1 = await store().get<{ allocatedMinutes: number }>(KIND_LABOR_ENTRY, 'RB-W#1#E1');
    const e2 = await store().get<{ allocatedMinutes: number }>(KIND_LABOR_ENTRY, 'RB-W#1#E2');
    expect(e1!.doc.allocatedMinutes).toBe(40);
    expect(e2!.doc.allocatedMinutes).toBe(30); // (100-40)/2
  });

  it('取消：库存冲销、模具回退、订单完工回退、工时删除', async () => {
    await store().put(KIND_ORDER, 'SO-C', {
      orderNo: 'SO-C', customerCode: 'C1', orderedOn: '2026-12-01',
      lines: [{ lineNo: 1, itemCode: 'W-9', qty: 50, uom: 'PCS', unitPrice: 1, priceType: 1 }],
      status: 'approved', version: '1', totalQty: 50, totalAmount: 50,
    });
    const moldH = createMoldHandlers(pool) as unknown as H;
    await withRequestContext({ tenantId: TENANT, credentialId: 'x' }, () =>
      moldH.get('POST molds/{}/usage/start')!({ query: {}, body: {}, params: { 0: 'MJ-C' } }));

    await call('POST production/reports/draft', {}, {
      reportNo: 'RB-C', reportedOn: '2026-12-01',
      lines: [{
        itemCode: 'W-9', toOperation: '00', fromOperation: '00', toDepartment: 'D1', fromDepartment: 'D1',
        qty: 20, qaState: 0, jobType: '00', moldCode: 'MJ-C', modelFunction: '生产',
        stickQuantity: 10, stickLenMm: 6000, stickDiameterMm: 100, workMinutes: 60,
        workers: [{ employeeCode: 'E9' }], orderNo: 'SO-C', orderLineNo: 1,
      }],
    });
    await call('POST production/reports/{}/confirm', { 0: 'RB-C' });
    expect(await balanceOf('W-9#00#D1#')).toBe(20);

    const c = await call('POST production/reports/{}/cancel', { 0: 'RB-C' }) as { status: string };
    expect(c.status).toBe('cancelled');
    expect(await balanceOf('W-9#00#D1#')).toBe(0);
    const usage = await store().get<{ outputWeightKg: number }>(KIND_MOLD_USAGE, 'MJ-C#1');
    expect(usage!.doc.outputWeightKg).toBe(0);
    const od = await store().get<{ lines: Array<{ completedQty?: number }> }>(KIND_ORDER, 'SO-C');
    expect(od!.doc.lines[0]!.completedQty).toBe(0);
    expect(await store().has(KIND_LABOR_ENTRY, 'RB-C#1#E9')).toBe(false);
  });

  it('状态机与校验：重复确认 409 / 空行 400 / 非法 qaState 400', async () => {
    await call('POST production/reports/draft', {}, {
      reportNo: 'RB-S', reportedOn: '2026-12-01',
      lines: [{ itemCode: 'X', toOperation: '00', fromOperation: '00', qty: 1, qaState: 0 }],
    });
    await call('POST production/reports/{}/confirm', { 0: 'RB-S' });
    await expect(call('POST production/reports/{}/confirm', { 0: 'RB-S' }))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION' });

    await expect(call('POST production/reports/draft', {}, { reportNo: 'RB-E', reportedOn: '2026-12-01', lines: [] }))
      .rejects.toMatchObject({ code: 'EMPTY_LINES' });
    await expect(call('POST production/reports/draft', {}, {
      reportNo: 'RB-E2', reportedOn: '2026-12-01',
      lines: [{ itemCode: 'X', toOperation: '00', qty: 1, qaState: 5 }],
    })).rejects.toMatchObject({ code: 'INVALID_QA_STATE' });
  });
});
