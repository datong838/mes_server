/**
 * quality-scope-reality.page.ts —— 免检范围与件质量记录的真数底（2026-12-10 Q68）
 *
 * 页面 /page/quality-scope 原来有 4 条编造记录：免检范围 QF-001「华源材料 · 6063 铝棒 · JY-01」、
 * QF-002「包装材料 A」、件质量记录 QP-001「生产单 SC-2026-101 · A01-001 · 外径 40.02 mm」、
 * QP-002「SC-2026-103 · C03-008」。这些表实测全空。
 *
 * 实测（2026-12-10）：
 *   · quality_exemption_basis_revision / _member / _resolution / _use / _use_reversal 全 0 行
 *     → 免检范围一次都没建过
 *   · quality_observation 0 行、quality_measurement_attempt 0 行、quality_disposition_* 0 行
 *     → 单件检验记录尚未承接
 *   · 真实质量状态载体是完工明细 produceFinishDetails 307,199 行：qaState 0=277,620 / 1=3,509 / 2=26,070
 *   · 可选供应商 187 家（business_partner.supplier_enabled），可选物料取 item 真物料
 *
 * 端点：
 *   GET page/quality-scope-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface QualityScopeRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const QUALITY_SCOPE_PAGES: QualityScopeRouteDef[] = [
  { path: 'page/quality-scope-reality', method: 'GET', kind: 'query' },
];

export function createQualityScopeHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/quality-scope-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const summary = await pool.query(
      `select
         (select count(*)::int from quality_exemption_basis_revision where tenant_id=$1) exemption_revisions,
         (select count(*)::int from quality_exemption_basis_use where tenant_id=$1) exemption_uses,
         (select count(*)::int from quality_observation where tenant_id=$1) observations,
         (select count(*)::int from quality_measurement_attempt where tenant_id=$1) attempts,
         (select count(*)::int from quality_disposition_decision where tenant_id=$1) dispositions,
         (select count(*)::int from business_partner where tenant_id=$1 and supplier_enabled) suppliers,
         (select count(*)::int from item where tenant_id=$1 and code not like 'LEGACY%') items`,
      [tenantId],
    );

    // 完工明细的 qaState 分布（真实质量状态载体）
    const finish = await pool.query(
      `select count(*)::int total
         from records_data
        where tenant_id=$1 and kind='legacy.full.produceFinishDetails'`,
      [tenantId],
    );
    const qa = await pool.query(
      `select coalesce(doc->>'qaState','(空)') state, count(*)::int c
         from records_data
        where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
        group by 1 order by 1`,
      [tenantId],
    );

    const suppliers = await pool.query(
      `select code, name from business_partner
        where tenant_id=$1 and supplier_enabled
        order by code limit 30`,
      [tenantId],
    );
    const materials = await pool.query(
      `select code, name from item
        where tenant_id=$1 and code not like 'LEGACY%'
        order by code limit 30`,
      [tenantId],
    );

    const s = summary.rows[0] ?? {};
    const qaMap: Record<string, number> = {};
    for (const r of qa.rows) qaMap[String(r.state)] = r.c;

    return {
      summary: {
        exemptionRevisions: s.exemption_revisions ?? 0,
        exemptionUses: s.exemption_uses ?? 0,
        observations: s.observations ?? 0,
        attempts: s.attempts ?? 0,
        dispositions: s.dispositions ?? 0,
        suppliers: s.suppliers ?? 0,
        items: s.items ?? 0,
        finishTotal: finish.rows[0]?.total ?? 0,
        qaNormal: qaMap['0'] ?? 0,
        qaRework: qaMap['1'] ?? 0,
        qaScrap: qaMap['2'] ?? 0,
      },
      suppliers: suppliers.rows.map((r) => ({code: r.code, name: r.name})),
      materials: materials.rows.map((r) => ({code: r.code, name: r.name})),
    };
  });

  return routes;
}
