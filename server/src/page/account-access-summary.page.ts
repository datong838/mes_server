/**
 * account-access-summary.page.ts —— 账号与权限真实口径（2026-12-10 Q32）
 *
 * 账号访问页（角色模板 / 账号派任 / 有限委托 / 紧急访问 / 撤销清理）此后 0 请求，
 * 角色、规则、范围、派任、委托、紧急授权与全部回执来自 accessModel.js +
 * dataDictionary.json（DEMO- 2,096 处）+ 页面内 AC_TODO/AC_EXCEPTIONS 常量。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   有：user_account 466（active 465 / disabled 1）、user_role 5、permission 162、employee 4,030
 *   无：access_role_revision / access_role_rule / access_role_assignment /
 *       access_scope_revision / access_scope_selector / authorization_delegation /
 *       emergency_access_grant / account_ownership_review_task —— 全 0 行
 *   → 账号与权限点是真的，但**一次角色发布、派任、委托、紧急授权都没执行过**。
 *
 * 端点：GET page/account-access-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface AccountAccessSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const ACCOUNT_ACCESS_SUMMARY_PAGES: AccountAccessSummaryRouteDef[] = [
  { path: 'page/account-access-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createAccountAccessSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/account-access-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from user_account where tenant_id = $1)::text                              as accounts,
         (select count(*) from user_account where tenant_id = $1 and status = 'active')::text         as active_accounts,
         (select count(*) from user_account where tenant_id = $1 and status = 'disabled')::text       as disabled_accounts,
         (select count(*) from user_role where tenant_id = $1)::text                                  as role_bindings,
         (select count(*) from permission where tenant_id = $1)::text                                 as permissions,
         (select count(*) from employee where tenant_id = $1)::text                                   as employees,
         (select count(*) from access_role_revision where tenant_id = $1)::text                       as role_revisions,
         (select count(*) from access_role_rule where tenant_id = $1)::text                           as role_rules,
         (select count(*) from access_role_assignment where tenant_id = $1)::text                     as role_assignments,
         (select count(*) from access_scope_revision where tenant_id = $1)::text                      as scope_revisions,
         (select count(*) from access_scope_selector where tenant_id = $1)::text                      as scope_selectors,
         (select count(*) from authorization_delegation where tenant_id = $1)::text                   as delegations,
         (select count(*) from emergency_access_grant where tenant_id = $1)::text                     as emergency_grants,
         (select count(*) from account_ownership_review_task where tenant_id = $1)::text              as ownership_reviews`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        accounts: num(x.accounts),
        activeAccounts: num(x.active_accounts),
        disabledAccounts: num(x.disabled_accounts),
        roleBindings: num(x.role_bindings),
        permissions: num(x.permissions),
        employees: num(x.employees),
        roleRevisions: num(x.role_revisions),
        roleRules: num(x.role_rules),
        roleAssignments: num(x.role_assignments),
        scopeRevisions: num(x.scope_revisions),
        scopeSelectors: num(x.scope_selectors),
        delegations: num(x.delegations),
        emergencyGrants: num(x.emergency_grants),
        ownershipReviews: num(x.ownership_reviews),
      },
      note: '账号与权限点是真的（user_account / user_role / permission / employee），'
        + '但权限治理动作一次都没落库：access_role_revision、access_role_rule、access_role_assignment、'
        + 'access_scope_revision、access_scope_selector、authorization_delegation、'
        + 'emergency_access_grant、account_ownership_review_task 全部 0 行。'
        + '本页的角色模板、派任、有限委托、紧急访问与撤销清理均为办理流程演练，不是任何一次真实授权。',
    };
  });

  return routes;
}
