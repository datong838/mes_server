/**
 * ai/context.ts —— ContextAssembler（F28 ④：按提示词查真库拼上下文）。
 *
 * 替代 roleReviewScripts 的剧本假单号：核对请求进来时，按「岗位边界 + 群归属 + 单据真数」
 * 查真库（pool + tenantId），把查到的真数拼进 system/user 消息；查不到的写「未取得」，
 * 绝不编造。范围严格限定在 GET page/org-catalog 已公开的组织目录口径（不新开取数面）。
 *
 * 为什么只拼组织上下文不查业务单据：P7 复判已证「单据级真数」各域分散（订单/工单/检验…
 * 每个域都要单独接线）；本模块第一版聚焦「按岗位装配」（ContextAssembler 的岗位边界职责），
 * 单据级上下文随各域后续接入逐个加（契约在 ai.query.schema.json）。
 */
import type { Pool } from 'pg';

export interface RoleContext {
  roleId: string;
  roleName: string;
  /** 该角色族真实岗位（name/tier/department/headcount） */
  positions: Array<{ name: string; tier: string; department: string | null; headcount: number }>;
  /** 对应协同群（role-position-map → chatGroupOfRole 两跳的前半跳在 map 里） */
  groupCode: string | null;
  site: string;
  tenantName: string;
}

export const EMPTY_CONTEXT_NOTE = '（本角色在 80 个真实岗位里无对应岗位——O1 口径，上下文按岗位未装配）';

/** 按角色装配上下文（一次查库，组织目录口径）。 */
export async function assembleRoleContext(
  pool: Pool,
  tenantId: string,
  roleId: string,
): Promise<RoleContext> {
  // 岗位（挂 0299 与真部门都在内；锚点排除）
  const pos = await pool.query<{
    name: string; tier: string; department: string | null; headcount: string; group_code: string | null;
  }>(
    `select p.name, 'REAL' as tier, d.name as department,
            (select count(distinct a.employee_id) from employment_assignment a where a.position_id = p.id)::text as headcount,
            p.group_code
       from position p
       left join department d on d.id = p.department_id
      where p.tenant_id = $1 and p.name <> 'LEGACY_DEFAULT_position'
      order by p.group_code nulls last, p.name`,
    [tenantId],
  );
  const site = await pool.query<{ name: string }>(
    'select coalesce(name, \'\') as name from site where tenant_id = $1',
    [tenantId],
  );
  const tenant = await pool.query<{ name: string }>(
    'select coalesce(name, \'\') as name from tenant where id = $1',
    [tenantId],
  );
  // 群归属：用 group_code 映射（14 组 → 群，和 roleChatGroup 一致的语义层）
  const groupCode = pos.rows.find((r) => r.group_code)?.group_code ?? null;
  return {
    roleId,
    roleName: roleId,
    positions: pos.rows.map((r) => ({
      name: r.name,
      tier: r.tier,
      department: r.department,
      headcount: Number(r.headcount),
    })),
    groupCode,
    site: site.rows[0]?.name ?? '未取得',
    tenantName: tenant.rows[0]?.name ?? '未取得',
  };
}

/** 把上下文拼成 system 消息（事实层——查不到写「未取得」，不编）。 */
export function contextToSystemMessage(ctx: RoleContext, userPrompt: string): string {
  const posLines = ctx.positions
    .map((p) => `- ${p.name}（${p.department ?? '未分部门'}，在岗 ${p.headcount} 人）`)
    .join('\n');
  return [
    '你是 MES 系统的「AI 辅助核对」助手，面向岗位办理人输出核对建议。',
    '事实边界（必须遵守）：',
    `1. 企业：${ctx.tenantName}；工厂：${ctx.site}。`,
    `2. 你的服务对象角色族：${ctx.roleId}；其真实岗位与在岗数（真库口径）：`,
    posLines || EMPTY_CONTEXT_NOTE,
    '3. 上述事实之外的数据一律回答「未取得」，禁止编造单据号、数量、金额、日期。',
    '4. 输出分三段：①核对范围 ②核对发现（逐项，无据可核的项明确写「未取得」） ③建议。',
    '5. 建议只描述「该人工核对什么」，不代替人下结论；采纳决定由责任岗做。',
    '',
    '岗位办理人给出的核对指令如下：',
    userPrompt,
  ].join('\n');
}
