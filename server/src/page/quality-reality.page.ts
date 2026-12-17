/**
 * quality-reality-summary.page.ts —— 质量域的真实口径（2026-12-10 Q68）
 *
 * 为什么建：qualityFull / inspection 系列页把「检验单」写死成 JY-2026-203 / GL-2026-203 / NG-2026-203、
 * 600 kg、编制人林工 / 审阅周工。库里实际没有独立检验单数据：
 *   inspection 1 行（探针）、inspection_result 0 行
 *   → 老系统的检验是**报工完工明细上的状态字段** qaState，不是独立检验单（Q50/Q51 已核）。
 *
 * 实测（records_data kind='legacy.full.produceFinishDetails'，共 307,199 行）：
 *   qaState=0 277,620 / =1 3,509 / =2 26,070
 *
 * 端点：GET page/quality-reality-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface QualityRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const QUALITY_REALITY_PAGES: QualityRealityRouteDef[] = [
  { path: 'page/quality-reality-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

export function createQualityRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/quality-reality-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const head = await pool.query<Record<string, string>>(
      `select
         (select count(*) from inspection where tenant_id = $1)::text        as inspections,
         (select count(*) from inspection_result where tenant_id = $1)::text as results,
         (select count(*) from records_data
           where tenant_id = $1 and kind = 'legacy.full.produceFinishDetails')::text as finish_details,
         (select count(*) from quality_exemption_basis_revision where tenant_id = $1)::text  as ex_revisions,
         (select count(*) from quality_exemption_basis_member where tenant_id = $1)::text    as ex_members,
         (select count(*) from quality_exemption_basis_control where tenant_id = $1)::text   as ex_controls,
         (select count(*) from quality_exemption_basis_use where tenant_id = $1)::text       as ex_uses,
         (select count(*) from quality_exemption_basis_resolution where tenant_id = $1)::text as ex_resolutions,
         (select count(*) from quality_case where tenant_id = $1)::text                       as q_cases,
         (select count(*) from quality_case_measure where tenant_id = $1)::text               as q_measures,
         (select count(*) from quality_case_response_fact where tenant_id = $1)::text         as q_responses`,
      [tenantId],
    );
    const qa = await pool.query<{ qa: string; c: string }>(
      `select coalesce(doc->>'qaState','(空)') qa, count(*)::text c
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.produceFinishDetails'
        group by 1 order by 2 desc`,
      [tenantId],
    );
    const h = head.rows[0] ?? {};

    return {
      summary: {
        inspections: num(h.inspections),
        inspectionResults: num(h.results),
        finishDetails: num(h.finish_details),
        qaStates: qa.rows.map((r) => ({ state: r.qa, count: num(r.c) })),
        cases: {
          cases: num(h.q_cases),
          measures: num(h.q_measures),
          responses: num(h.q_responses),
        },
        exemptions: {
          basisRevisions: num(h.ex_revisions),
          basisMembers: num(h.ex_members),
          basisControls: num(h.ex_controls),
          basisUses: num(h.ex_uses),
          basisResolutions: num(h.ex_resolutions),
        },
      },
      note:
        '库里没有独立检验单数据：inspection 仅 1 行探针、inspection_result 0 行。'
        + '现有系统的检验是报工完工明细上的状态字段 qaState —— produceFinishDetails 共 307,199 行，'
        + 'qaState=0 有 277,620、=1 有 3,509、=2 有 26,070。'
        + '免检依据六张表（quality_exemption_basis_revision/member/control/use/use_reversal/resolution）也全是 0 行，'
        + '现有数据没有对应的免检台账表（mj 开头那几张是模具器材与采购计划）。'
        + '质量案件 quality_case / 案件措施 quality_case_measure / 响应事实 quality_case_response_fact 同样全 0 行，'
        + '客诉一次都没登记过。'
        + '所以质量页不得展示编好的检验单号、批次号、检验员姓名、免检单号与客诉单号。',
    };
  });

  return routes;
}
