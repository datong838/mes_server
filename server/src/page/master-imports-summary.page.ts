/**
 * master-imports-summary.page.ts —— 主资料与受控导入真实口径（2026-12-10 Q47）
 *
 * 主资料导入页（/page/master-imports，也被 /page/configuration 复用）0 次业务请求：
 * 审计表里的「待导入法人」全是 fixtures.json 的演练行（DEMO-NEW-LE-A / 示例华东分公司 等）。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   legal_entity 1（张家港旭德铝制品有限公司）/ business_partner 648 / user_account 466
 *   import_template_revision 0（受控导入模板版本一条都没有）/ label_template_revision 53
 *   → 主资料只有 1 个法人、导入模板从未发布；页面上的「待导入法人」是演练行。
 *
 * 端点：GET page/master-imports-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface MasterImportsSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const MASTER_IMPORTS_SUMMARY_PAGES: MasterImportsSummaryRouteDef[] = [
  { path: 'page/master-imports-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createMasterImportsSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/master-imports-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from legal_entity where tenant_id = $1)::text            as legal_entities,
         (select name from legal_entity where tenant_id = $1 order by created_at limit 1) as legal_entity_name,
         (select count(*) from business_partner where tenant_id = $1)::text        as partners,
         (select count(*) from import_template_revision where tenant_id = $1)::text as import_templates,
         (select count(*) from label_template_revision where tenant_id = $1)::text as label_templates,
         (select count(*) from employee where tenant_id = $1)::text               as employees`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        legalEntities: num(x.legal_entities),
        legalEntityName: x.legal_entity_name ?? '',
        partners: num(x.partners),
        importTemplates: num(x.import_templates),
        labelTemplates: num(x.label_templates),
        employees: num(x.employees),
      },
      note: '主资料现有数据：法人主体 1 个（张家港旭德铝制品有限公司）、商业伙伴 648 个、员工 4,030 人、'
        + '标签模板版本 53 个都是真的；但受控导入模板版本是 0 —— 一次主资料导入模板发布都没有。'
        + '本页审计表里的「待导入法人」两行是演练样例，不是现有数据中的法人。',
    };
  });

  return routes;
}
