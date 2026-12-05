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
import { P2_GAP_PAGES, createP2GapHandlers } from './p2-gap.page.js';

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
  it('1 条路由', () => {
    expect(P2_GAP_PAGES).toEqual([{ path: 'transport/handoff', method: 'GET', kind: 'query' }]);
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
    expect(res.note).toContain('司机姓名/电话老库没有');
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
