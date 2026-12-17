/**
 * quality-policy-materials-reality.page.ts —— 质量完整材料编制的真数底（2026-12-11 Q80）
 *
 * 页面 /page/quality-policy-materials 是「质量完整材料编制」（配置与终端域第 2 步）。
 * 原来整页 0 次 fetch：来源全部由 client/renderer/src/pages/d/qualityPolicyMaterialsVisual/
 * sources/sourcePackage.json（20,325 行）经 sourceReader.verifySourcePackage 自证，上屏的是
 * 教学租户里的一组合成主体：
 *   租户「质量政策独立合成教学租户」(QPOL-SOURCES-TEACHING)
 *   法人「独立合成质量政策企业主体」(QPOL-ENTITY)
 *   工厂「独立合成质量一厂」(QPOL-SITE)
 *   工序「独立合成包装检验工序」(QPOL-PACK)
 *   单位「千克（合成单位记录）」(QPOL-KG)
 *   证据「企业检验义务原文 · 第1版」
 *
 * 真库实测（2026-12-11，mes_shard_01，租户 1111…）：
 *   · 本族前置来源全 0：rule_capability_profile_revision 0、rule_definition_profile_adoption 0、
 *     rule_publisher_key_revision 0、contract_schema_revision 0
 *   · 质量义务/免检本身也无记录：quality_plan_item 0、quality_exemption_basis_revision 0、
 *     quality_evidence_policy_revision 0
 *   · business_rule_definition 只有 1 条 LEGACY_DEFAULT（rule_kind='cutting'，与本族无关）
 *   · 真主数据可用：legal_entity 1（张家港旭德铝制品有限公司 / XIDE）、site 1（旭德铝制品 / XIDE-01）、
 *     operation_type 87、department 46
 *   → 页面正确状态：没有本族真实前置原件 → 不能编制；法人与工厂用真名，工序从真 operation_type 取。
 *
 * 端点：
 *   GET page/quality-policy-materials-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface QualityPolicyMaterialsRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const QUALITY_POLICY_MATERIALS_REALITY_PAGES: QualityPolicyMaterialsRealityRouteDef[] = [
  { path: 'page/quality-policy-materials-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createQualityPolicyMaterialsRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/quality-policy-materials-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from business_rule_definition
           where tenant_id=$1 and rule_kind in ('quality_obligation','quality_exemption_scope')) obligation_definitions,
         (select count(*)::int from rule_capability_profile_revision where tenant_id=$1) capability_profiles,
         (select count(*)::int from rule_definition_profile_adoption where tenant_id=$1) profile_adoptions,
         (select count(*)::int from rule_publisher_key_revision where tenant_id=$1) publisher_keys,
         (select count(*)::int from contract_schema_revision where tenant_id=$1) schema_revisions,
         (select count(*)::int from quality_plan_item where tenant_id=$1) plan_items,
         (select count(*)::int from quality_exemption_basis_revision where tenant_id=$1) exemption_bases,
         (select count(*)::int from quality_evidence_policy_revision where tenant_id=$1) evidence_policies,
         (select count(*)::int from quality_plan_revision where tenant_id=$1) plan_revisions,
         (select count(*)::int from quality_characteristic where tenant_id=$1) characteristics,
         (select count(*)::int from legal_entity where tenant_id=$1) legal_entities,
         (select count(*)::int from site where tenant_id=$1) sites,
         (select count(*)::int from operation_type where tenant_id=$1) operation_types,
         (select count(*)::int from department where tenant_id=$1) departments`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    const entities = await pool.query(
      `select id::text id, code, name, status from legal_entity where tenant_id=$1 order by code`,
      [tenantId],
    );
    const sites = await pool.query(
      `select id::text id, code, name, timezone, status from site where tenant_id=$1 order by code`,
      [tenantId],
    );
    const operations = await pool.query(
      `select id::text id, code, name, category, status from operation_type
        where tenant_id=$1 and status='active' and code <> 'LEGACY_DEFAULT_operation_type'
        order by code limit 300`,
      [tenantId],
    );

    const capabilityProfiles = num(c.capability_profiles);
    const adoptions = num(c.profile_adoptions);
    const keys = num(c.publisher_keys);
    const schemas = num(c.schema_revisions);
    const obligationDefs = num(c.obligation_definitions);
    const authoringAvailable = capabilityProfiles > 0 && adoptions > 0 && keys > 0 && schemas > 0;

    return {
      summary: {
        obligationDefinitions: obligationDefs,
        capabilityProfiles,
        profileAdoptions: adoptions,
        publisherKeys: keys,
        schemaRevisions: schemas,
        planItems: num(c.plan_items),
        exemptionBases: num(c.exemption_bases),
        evidencePolicies: num(c.evidence_policies),
        planRevisions: num(c.plan_revisions),
        characteristics: num(c.characteristics),
        legalEntities: num(c.legal_entities),
        sites: num(c.sites),
        operationTypes: num(c.operation_types),
        departments: num(c.departments),
      },
      entities: entities.rows.map((r: Record<string, unknown>) => ({
        id: String(r.id), code: String(r.code ?? ''), name: String(r.name ?? ''),
        status: String(r.status ?? ''),
      })),
      sites: sites.rows.map((r: Record<string, unknown>) => ({
        id: String(r.id), code: String(r.code ?? ''), name: String(r.name ?? ''),
        timezone: String(r.timezone ?? ''), status: String(r.status ?? ''),
      })),
      operations: operations.rows.map((r: Record<string, unknown>) => ({
        id: String(r.id), code: String(r.code ?? ''), name: String(r.name ?? ''),
        category: String(r.category ?? ''), status: String(r.status ?? ''),
      })),
      authoringAvailable,
      authoringBlockedReason:
        `现有数据没有本族前置原件，不能编制：质量义务定义 ${obligationDefs} 条、能力档案 ${capabilityProfiles} 条、`
        + `固定采纳 ${adoptions} 条、发行密钥 ${keys} 条、合同 Schema ${schemas} 条；`
        + `质量计划条目 ${num(c.plan_items)} 条、免检依据 ${num(c.exemption_bases)} 条、证据政策 ${num(c.evidence_policies)} 条。`,
      note: `真主数据可用：法人 ${num(c.legal_entities)} 条、工厂 ${num(c.sites)} 条、工序 ${num(c.operation_types)} 条、部门 ${num(c.departments)} 条。`
        + `但「质量义务 / 免检范围」这一族的定义、能力档案、采纳、发行密钥与合同 Schema 在现有数据全为 0，`
        + `因此本页只能读到人、厂、工序的真名，不能生成本族材料，也不能保存或发布。`,
    };
  });

  return routes;
}
