/**
 * period-close-summary.page.ts —— 期间关账真实口径（2026-12-10 Q28）
 *
 * 期间关账页此前 0 请求，三个期间（九月待处理/八月资料齐全/七月已关闭）、
 * 各范围保护版本、预检清单、重开许可、更正计划全是视觉稿。
 *
 * 库里真实情况（本端点逐个 count，不猜）：
 *   契约表（新库）：accounting_period 1 / ledger_account 1 / journal_entry 1 / inventory_balance 1，
 *   而 period_close_run / period_scope_state / period_precheck_* / period_reopen_* /
 *   period_write_fence_use / read_context_close_receipt 全部 0 —— **一次关账动作都没有执行过**。
 *   老系统：kjqj 84 个会计期间（202101–202712），jz 全 = 0 —— **没有任何一个月结过账**；
 *           yfkqcye 90 户应收期初余额合计 9,330,880.44 元（wjsye 未结余额字段全 0，不可作结账依据）。
 *
 * 端点：GET page/period-close-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface PeriodCloseSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const PERIOD_CLOSE_SUMMARY_PAGES: PeriodCloseSummaryRouteDef[] = [
  { path: 'page/period-close-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createPeriodCloseSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/period-close-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    // 契约表（新库）逐表计数 + 法人主体名
    const contract = await pool.query<Record<string, string>>(
      `select
         (select count(*) from accounting_period where tenant_id = $1)::text            as contract_periods,
         (select count(*) from accounting_period where tenant_id = $1 and status = 'open')::text as contract_open,
         (select to_char(max(ends_on), 'YYYY-MM-DD') from accounting_period where tenant_id = $1) as contract_latest_end,
         (select count(*) from period_close_run where tenant_id = $1)::text              as close_runs,
         (select count(*) from period_scope_state where tenant_id = $1)::text            as scope_states,
         (select count(*) from period_precheck_run where tenant_id = $1)::text           as precheck_runs,
         (select count(*) from period_precheck_blocker where tenant_id = $1)::text       as precheck_blockers,
         (select count(*) from period_reopen_grant where tenant_id = $1)::text           as reopen_grants,
         (select count(*) from period_reopen_use where tenant_id = $1)::text             as reopen_uses,
         (select count(*) from period_write_fence_use where tenant_id = $1)::text        as fence_uses,
         (select count(*) from read_context_close_receipt where tenant_id = $1)::text    as close_receipts,
         (select count(*) from period_close_scope_binding where tenant_id = $1)::text    as close_bindings,
         (select count(*) from ledger_account where tenant_id = $1)::text                as ledger_accounts,
         (select count(*) from journal_entry where tenant_id = $1)::text                 as journal_entries,
         (select count(*) from journal_line where tenant_id = $1)::text                  as journal_lines,
         (select count(*) from inventory_balance where tenant_id = $1)::text             as inventory_balances,
         (select name from legal_entity where tenant_id = $1 order by created_at limit 1) as legal_entity`,
      [tenantId],
    );
    const c = contract.rows[0] ?? {};

    // 老系统会计期间：个数 / 首末月 / 已结账数 / 当前业务月
    const legacy = await pool.query<Record<string, string>>(
      `with d as (
         select doc from records_data
          where tenant_id = $1 and kind = 'legacy.full.kjqj'
       )
       select count(*)::text as periods,
              count(distinct doc->>'qj')::text as months,
              min(doc->>'qj') as first_month,
              max(doc->>'qj') as last_month,
              count(*) filter (where coalesce(doc->>'jz','') not in ('','0'))::text as closed_like,
              (select doc->>'qj' from d
                where nullif(doc->>'ksrq','') is not null and nullif(doc->>'jsrq','') is not null
                  and (doc->>'ksrq')::timestamp <= now() and (doc->>'jsrq')::timestamp >= now()
                order by doc->>'qj' desc limit 1) as current_month,
              (select doc->>'ksrq' from d
                where nullif(doc->>'ksrq','') is not null and nullif(doc->>'jsrq','') is not null
                  and (doc->>'ksrq')::timestamp <= now() and (doc->>'jsrq')::timestamp >= now()
                order by doc->>'qj' desc limit 1) as current_start,
              (select doc->>'jsrq' from d
                where nullif(doc->>'ksrq','') is not null and nullif(doc->>'jsrq','') is not null
                  and (doc->>'ksrq')::timestamp <= now() and (doc->>'jsrq')::timestamp >= now()
                order by doc->>'qj' desc limit 1) as current_end
         from d`,
      [tenantId],
    );
    const l = legacy.rows[0] ?? {};

    // 老系统应收期初余额（yfkqcye）：户数 / 账面合计 / 未结余额非零行数
    const ar = await pool.query<Record<string, string>>(
      `with d as (
         select doc from records_data
          where tenant_id = $1 and kind = 'legacy.full.yfkqcye'
       )
       select count(*)::text as rows,
              count(distinct doc->>'khdm')::text as customers,
              coalesce(round(sum(case when coalesce(doc->>'zmye','') ~ '^-?[0-9]+(\\.[0-9]+)?$'
                                      then (doc->>'zmye')::numeric else 0 end), 2), 0)::text as amount,
              count(*) filter (where coalesce(doc->>'wjsye','') ~ '^-?[0-9]+(\\.[0-9]+)?$'
                                 and (doc->>'wjsye')::numeric <> 0)::text as unsettled_nonzero
         from d`,
      [tenantId],
    );
    const a = ar.rows[0] ?? {};

    return {
      summary: {
        legalEntity: c.legal_entity ?? '',
        // 新库契约表
        contractPeriods: num(c.contract_periods),
        contractOpenPeriods: num(c.contract_open),
        contractLatestEnd: c.contract_latest_end ?? '',
        closeRuns: num(c.close_runs),
        scopeStates: num(c.scope_states),
        closeBindings: num(c.close_bindings),
        precheckRuns: num(c.precheck_runs),
        precheckBlockers: num(c.precheck_blockers),
        reopenGrants: num(c.reopen_grants),
        reopenUses: num(c.reopen_uses),
        fenceUses: num(c.fence_uses),
        closeReceipts: num(c.close_receipts),
        ledgerAccounts: num(c.ledger_accounts),
        journalEntries: num(c.journal_entries),
        journalLines: num(c.journal_lines),
        inventoryBalances: num(c.inventory_balances),
        // 老系统
        legacyPeriods: num(l.periods),
        legacyMonths: num(l.months),
        legacyFirstMonth: l.first_month ?? '',
        legacyLastMonth: l.last_month ?? '',
        legacyClosed: num(l.closed_like),
        currentPeriod: {
          month: l.current_month ?? '',
          startsOn: (l.current_start ?? '').slice(0, 10),
          endsOn: (l.current_end ?? '').slice(0, 10),
        },
        arOpening: {
          customers: num(a.customers),
          amount: num(a.amount),
          unsettledNonZero: num(a.unsettled_nonzero),
        },
      },
      note: '新库期间关账契约表齐备（会计期间 / 关账记录 / 范围状态 / 预检 / 有限重开 / 期间保护），'
        + '但关账记录、范围状态、预检、重开许可、期间更正全部为 0 —— 从来没有执行过一次关账动作；'
        + '现有系统 84 个会计期间（202101–202712）的结账标志 jz 全部为 0，也没有一个月结过账。'
        + '本页的期间、范围版本、预检清单与更正计划均为办理流程演练，不是任何真实结账结果。',
    };
  });

  return routes;
}
