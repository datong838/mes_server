/**
 * quality-disposition-reality.page.ts —— 隔离品处置的真数底（2026-12-11 Q72）
 *
 * 页面 /page/quality 原来是合成批次状态机：隔离批次 GL-2026-203 / 原检验 JY-2026-203 / 不合格
 * NG-2026-203 / 结果集 JGB-2026-203-v2 / 600 kg / 壁厚 0.86 mm（标准 0.90）/ 样件 S-01 /
 * 客户依据 KH-2026-008（上限 300 kg）/ 隔离库 A-03 → 受限可用库 A-05 / 原尝试 QLT-2026-001，
 * 责任人是编造的林工 / 周工 / 赵工。
 *
 * 实测（2026-12-11，mes_shard_01，租户 11111111-1111-4111-8111-111111111111）：
 *   · quality_disposition_decision / _scope / _evidence = 0 / 0 / 0
 *   · quality_observation / quality_measurement_attempt / quality_result_decision = 0
 *   · nonconformance = 0、quality_release = 0、inspection_result = 0
 *   · inspection = 1 行，但 inspection_no = 'LEGACY_DEFAULT_inspection'、status=draft、decision=pending
 *     → 是迁移锚点，不是真检验单（真检验单 0 张）
 *   · material_lot = 6,413 批，quality_status 全部 pending（待检），没有任何一批被判不合格/隔离处置
 *   · 真实的质量状态载体只有完工明细 produceFinishDetails 307,199 行，qaState 只有 0/1/2 三个值且
 *     **老库没有字典**（order-flow.page.ts 里已有同样结论）→ 这里只透出原值与计数，不编状态名
 *
 * 结论：真库没有一张不合格单、一条隔离范围、一条处置决定，也没有一次放行 —— 页面不许再拿合成批次
 * 走四步；只能给真底数，并显性写清「这次没有可处置的隔离批次」。
 *
 * 端点：
 *   GET page/quality-disposition-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface QualityDispositionRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const QUALITY_DISPOSITION_PAGES: QualityDispositionRouteDef[] = [
  { path: 'page/quality-disposition-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createQualityDispositionHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/quality-disposition-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from quality_disposition_decision where tenant_id=$1) dispositions,
         (select count(*)::int from quality_disposition_scope where tenant_id=$1) disposition_scopes,
         (select count(*)::int from quality_disposition_evidence where tenant_id=$1) disposition_evidence,
         (select count(*)::int from quality_observation where tenant_id=$1) observations,
         (select count(*)::int from quality_measurement_attempt where tenant_id=$1) measurement_attempts,
         (select count(*)::int from quality_result_decision where tenant_id=$1) result_decisions,
         (select count(*)::int from nonconformance where tenant_id=$1) nonconformances,
         (select count(*)::int from quality_release where tenant_id=$1) releases,
         (select count(*)::int from inspection_result where tenant_id=$1) inspection_results,
         (select count(*)::int from inspection where tenant_id=$1 and inspection_no not like 'LEGACY%') inspections_real,
         (select count(*)::int from inspection where tenant_id=$1) inspections_total`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    // 批次质量状态（隔离/不合格的真实载体）
    const lotRows = await pool.query(
      `select coalesce(quality_status,'(空)') state, count(*)::int c
         from material_lot
        where tenant_id=$1
        group by 1 order by 2 desc`,
      [tenantId],
    );
    const lotMap = new Map<string, number>();
    for (const r of lotRows.rows) lotMap.set(String(r.state), num(r.c));
    const lotsTotal = [...lotMap.values()].reduce((a, b) => a + b, 0);

    // 完工明细 qaState 原值分布（老库无字典，只给计数与吨位）
    const qaRows = await pool.query(
      `select coalesce(doc->>'qaState','(空)') state,
              count(*)::int c,
              coalesce(round(sum(coalesce(nullif(doc->>'weight','')::numeric,0))/1000,3),0)::text tons,
              coalesce(sum(coalesce(nullif(doc->>'quantity','')::numeric,0)),0)::text pcs
         from records_data
        where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
        group by 1 order by 1`,
      [tenantId],
    );
    const qa = qaRows.rows.map((r: any) => ({
      state: String(r.state),
      lines: num(r.c),
      tons: String(r.tons ?? '0'),
      pcs: String(r.pcs ?? '0'),
    }));
    const finishTotal = qa.reduce((a, b) => a + b.lines, 0);

    const summary = {
      dispositions: num(c.dispositions),
      dispositionScopes: num(c.disposition_scopes),
      dispositionEvidence: num(c.disposition_evidence),
      observations: num(c.observations),
      measurementAttempts: num(c.measurement_attempts),
      resultDecisions: num(c.result_decisions),
      nonconformances: num(c.nonconformances),
      releases: num(c.releases),
      inspectionResults: num(c.inspection_results),
      inspectionsReal: num(c.inspections_real),
      inspectionsTotal: num(c.inspections_total),
      lotsTotal,
      lotsPending: lotMap.get('pending') ?? 0,
      lotsRejected: lotMap.get('rejected') ?? 0,
      finishTotal,
    };

    // 有真实不合格与隔离范围，页面才允许走「处置决定 → 放行」四步。
    const caseAvailable =
      summary.nonconformances > 0 && summary.dispositionScopes > 0 && summary.inspectionsReal > 0;

    const reason = caseAvailable
      ? '现有数据存在不合格与隔离范围，可按实际批次办理。'
      : '现有数据没有不合格单、没有隔离范围、也没有真检验单（不合格 0 条、处置范围 0 条、'
        + `真检验单 0 张；检验表仅 ${summary.inspectionsTotal} 条迁移锚点）；`
        + `物料批次 ${summary.lotsTotal.toLocaleString('zh-CN')} 批全部为「待检」。`
        + '因此本页没有可处置的隔离批次，四步办理（处置决定 → 独立审阅 → 用途放行 → 交接）不具备前置原件，不能登记。';

    return {
      summary,
      caseAvailable,
      reason,
      qaState: { total: finishTotal, buckets: qa, note: 'qaState 只有 0/1/2 三个值，现有数据没有字典 → 只透出原值与计数，不编状态名。' },
      lots: [...lotMap.entries()].map(([state, n]) => ({ state, count: n })),
      sourceTables: [
        { table: 'quality_disposition_decision', rows: summary.dispositions },
        { table: 'quality_disposition_scope', rows: summary.dispositionScopes },
        { table: 'quality_disposition_evidence', rows: summary.dispositionEvidence },
        { table: 'quality_observation', rows: summary.observations },
        { table: 'quality_measurement_attempt', rows: summary.measurementAttempts },
        { table: 'quality_result_decision', rows: summary.resultDecisions },
        { table: 'nonconformance', rows: summary.nonconformances },
        { table: 'quality_release', rows: summary.releases },
        { table: 'inspection_result', rows: summary.inspectionResults },
        { table: 'inspection（排除 LEGACY 锚点）', rows: summary.inspectionsReal },
        { table: 'material_lot', rows: summary.lotsTotal },
        { table: 'legacy.full.produceFinishDetails', rows: summary.finishTotal },
      ],
    };
  });

  return routes;
}
