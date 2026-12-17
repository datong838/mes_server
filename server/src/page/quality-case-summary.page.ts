/**
 * quality-case-summary.page.ts —— 客诉与质量案件真实口径（2026-12-10 Q34）
 *
 * 客诉页（客诉调查 / 措施 / 效果验证 / 关案）0 请求：案件、措施、处置决定、有效性检查、
 * 证据与回执全来自 caseModel.ts + fixtures.json（DEMO- 514 处）+ typedCaseSources.ts。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   无：quality_case 0、quality_case_measure 0、quality_disposition_decision 0、
 *       quality_effectiveness_check 0、nonconformance 0、inspection_result 0、
 *       physical_occurrence_case 0
 *   有：inspection 1（1 张检验单头）、老库 qaItemType 7（检验项目类型字典：化学成分/外观质量/机械性能…）
 *       老库检验台账 legacy.schema.jcyzl / qaItem / qaItemRecorder **源表本身就是 0 行**
 *       （JSONL 源里是 schema 记录，row_count=0、empty=true —— 不是迁移丢失，是老系统没录过）
 *
 * 端点：GET page/quality-case-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface QualityCaseSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const QUALITY_CASE_SUMMARY_PAGES: QualityCaseSummaryRouteDef[] = [
  { path: 'page/quality-case-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createQualityCaseSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/quality-case-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from quality_case where tenant_id = $1)::text                     as cases,
         (select count(*) from quality_case_measure where tenant_id = $1)::text             as measures,
         (select count(*) from quality_disposition_decision where tenant_id = $1)::text     as dispositions,
         (select count(*) from quality_effectiveness_check where tenant_id = $1)::text      as effectiveness,
         (select count(*) from nonconformance where tenant_id = $1)::text                   as nonconformances,
         (select count(*) from inspection where tenant_id = $1)::text                       as inspections,
         (select count(*) from inspection_result where tenant_id = $1)::text                as inspection_results,
         (select count(*) from physical_occurrence_case where tenant_id = $1)::text         as physical_cases,
         (select count(*) from quality_disposition_scope where tenant_id = $1)::text         as disposition_scopes,
         (select count(*) from quality_disposition_evidence where tenant_id = $1)::text      as disposition_evidence,
         (select count(*) from quality_observation where tenant_id = $1)::text               as observations,
         (select count(*) from quality_characteristic where tenant_id = $1)::text            as characteristics,
         (select count(*) from quality_measurement_attempt where tenant_id = $1)::text       as measurement_attempts,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.qaItemType')::text                                      as legacy_item_types,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.schema.jcyzl')::text                                         as legacy_inspection_probe,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.produceFinishDetails')::text                            as legacy_finish_rows,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.produceFinishDetails' and doc->>'qaState' = '1')::text     as legacy_qa_pass1,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.produceFinishDetails' and doc->>'qaState' = '2')::text     as legacy_qa_state2,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.produceFinishDetails'
            and coalesce(doc->>'qaState','0') = '0')::text                                  as legacy_qa_zero`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        cases: num(x.cases),
        measures: num(x.measures),
        dispositions: num(x.dispositions),
        effectiveness: num(x.effectiveness),
        nonconformances: num(x.nonconformances),
        inspections: num(x.inspections),
        inspectionResults: num(x.inspection_results),
        physicalCases: num(x.physical_cases),
        dispositionScopes: num(x.disposition_scopes),
        dispositionEvidence: num(x.disposition_evidence),
        observations: num(x.observations),
        characteristics: num(x.characteristics),
        measurementAttempts: num(x.measurement_attempts),
        legacyItemTypes: num(x.legacy_item_types),
        legacyInspectionProbe: num(x.legacy_inspection_probe),
        legacyFinishRows: num(x.legacy_finish_rows),
        legacyQaPass1: num(x.legacy_qa_pass1),
        legacyQaState2: num(x.legacy_qa_state2),
        legacyQaZero: num(x.legacy_qa_zero),
      },
      note: '客诉与质量案件的库全是空的：quality_case、quality_case_measure、'
        + 'quality_disposition_decision、quality_effectiveness_check、nonconformance、inspection_result '
        + '全部 0 行；检验单头只有 1 张、没有检验结果行。'
        + '现有数据只有 7 类检验项目字典（qaItemType）可用；独立检验台账（jcyzl / qaItem / qaItemRecorder）'
        + '源表本身就是 0 行（JSONL row_count=0、empty=true），但检验结论没有丢：'
        + '现有系统把它记在完工明细的状态字段 qaState 上 —— 完工明细 307,199 行中 qaState=1 有 3,509 行、'
        + '=2 有 26,070 行、=0（未检验）277,620 行；新库 inspection_result 尚未承接该字段（0 行）。'
        + '本页的客诉案件、措施与效果验证均为办理流程演练。',
    };
  });

  return routes;
}
