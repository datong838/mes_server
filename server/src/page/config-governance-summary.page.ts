/**
 * config-governance-summary.page.ts —— 规则与配置治理真实口径（2026-12-10 Q33）
 *
 * 配置治理页（规则与验证能力管理）0 请求：规则套件、评估、受控效力、版本与回执
 * 全来自 governanceModel.ts + lifecycleModel.ts + dataDictionary.json（DEMO- 545 处）。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   有：business_rule_definition 1、business_rule_revision 1、label_template_revision 53
 *   无：business_rule_binding 0、access_policy_revision 0、credit_policy_revision 0、
 *       cutting_policy_revision 0、commission_policy_revision 0、
 *       engineering_parameter_definition 0、engineering_parameter_value 0、import_template_revision 0
 *   → 配置资产几乎全是 0：**规则只有 1 条定义、1 个版本，且没有任何绑定生效**。
 *
 * 端点：GET page/config-governance-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ConfigGovernanceSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const CONFIG_GOVERNANCE_SUMMARY_PAGES: ConfigGovernanceSummaryRouteDef[] = [
  { path: 'page/config-governance-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createConfigGovernanceSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/config-governance-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from business_rule_definition where tenant_id = $1)::text            as rule_definitions,
         (select count(*) from business_rule_revision where tenant_id = $1)::text              as rule_revisions,
         (select count(*) from business_rule_binding where tenant_id = $1)::text               as rule_bindings,
         (select count(*) from label_template_revision where tenant_id = $1)::text             as label_revisions,
         (select count(*) from access_policy_revision where tenant_id = $1)::text              as access_policies,
         (select count(*) from credit_policy_revision where tenant_id = $1)::text              as credit_policies,
         (select count(*) from cutting_policy_revision where tenant_id = $1)::text             as cutting_policies,
         (select count(*) from commission_policy_revision where tenant_id = $1)::text          as commission_policies,
         (select count(*) from engineering_parameter_definition where tenant_id = $1)::text    as eng_params,
         (select count(*) from import_template_revision where tenant_id = $1)::text            as import_templates`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        ruleDefinitions: num(x.rule_definitions),
        ruleRevisions: num(x.rule_revisions),
        ruleBindings: num(x.rule_bindings),
        labelRevisions: num(x.label_revisions),
        accessPolicies: num(x.access_policies),
        creditPolicies: num(x.credit_policies),
        cuttingPolicies: num(x.cutting_policies),
        commissionPolicies: num(x.commission_policies),
        engineeringParams: num(x.eng_params),
        importTemplates: num(x.import_templates),
      },
      note: '配置资产几乎全空：业务规则定义 1 条、规则版本 1 个、**规则绑定 0 条（没有任何规则真正生效）**，'
        + '标签模板版本 53 个；访问策略 / 信用策略 / 切割策略 / 提成策略 / 工程参数 / 导入模板版本 全部 0 行。'
        + '本页的规则套件、评估与受控效力均为办理流程演练，不是任何一次真实的规则发布或评估结果。',
    };
  });

  return routes;
}
