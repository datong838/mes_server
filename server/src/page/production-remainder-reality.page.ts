/**
 * production-remainder-reality.page.ts —— 生产余量的真数底（2026-12-11 Q86）
 *
 * 页面 /page/production-remainder（productionRemainderVisual）原来 0 次 fetch：
 *   · remainderFixtures.ts 里 roles 带人名（苏芮/方衡/周谨）、defs 标题写「关闭原余量中的10支」
 *     「把20支余量重排为12＋8」、fixture 写死 plan='100'、label='CG-60挤压工序 · 原派工'、
 *     material 写死 reserved 50 / fulfilled 20 / issuedActual 20 / stockQuantity 100 公斤；
 *   · remainderRecords.ts（9,479 行 / DRILL-* 2,258 处）是固定快照与独立批准；
 *   · 页头还把「（示例已移除）」当业务标签上屏。
 *
 * 真库实测（2026-12-11，mes_shard_01，租户 1111…）：
 *   schedule_assignment 0、schedule_change 0、schedule_closure 0、
 *   schedule_action_snapshot 0、schedule_candidate_assignment 0、schedule_booking_disposition 0
 *   → 没有任何已派工作业，也就没有可处理的余量。
 *   （老库订单口径由 useRemainderBacklog 读 /api/tnet/page/production-remainder-backlog，
 *     11,149 单 / 计划 6,924,064 kg，但 khddnr.finishsl 全空 → 已完量恒为 0，本页不据此判进度。）
 *
 * 端点：
 *   GET page/production-remainder-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ProductionRemainderRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const PRODUCTION_REMAINDER_REALITY_PAGES: ProductionRemainderRealityRouteDef[] = [
  { path: 'page/production-remainder-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createProductionRemainderRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/production-remainder-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from schedule_assignment where tenant_id=$1) assignments,
         (select count(*)::int from schedule_change where tenant_id=$1) changes,
         (select count(*)::int from schedule_closure where tenant_id=$1) closures,
         (select count(*)::int from schedule_action_snapshot where tenant_id=$1) snapshots,
         (select count(*)::int from schedule_candidate_assignment where tenant_id=$1) candidates,
         (select count(*)::int from schedule_booking_disposition where tenant_id=$1) dispositions`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};
    const assignments = num(c.assignments);

    return {
      summary: {
        assignments,
        changes: num(c.changes),
        closures: num(c.closures),
        snapshots: num(c.snapshots),
        candidates: num(c.candidates),
        dispositions: num(c.dispositions),
      },
      available: assignments > 0,
      reason: assignments > 0
        ? '现有数据存在已派工作业，可按实际作业与余量办理。'
        : `现有数据没有已派工作业：schedule_assignment ${assignments} 行、schedule_change ${num(c.changes)}、`
          + `schedule_closure ${num(c.closures)}、schedule_action_snapshot ${num(c.snapshots)}、`
          + `schedule_candidate_assignment ${num(c.candidates)}、schedule_booking_disposition ${num(c.dispositions)} —— `
          + '没有原作业就没有可处理余量。',
      note: '余量处理需要「原派工 → 完成归属 → 原关闭/移出 → 预约与材料」四段原件；现有数据这一段全空，'
        + '本页不预置任何本地余量案例，也不按写死的计划量推算余量。',
    };
  });

  return routes;
}
