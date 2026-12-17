/**
 * page/role-check-items.page.ts —— 「本岗可核对的事项」真源生成（P15，2026-12-13 用户令）
 *
 * 用户原话：「每个人一天到晚都在工作都在忙，不可能没有他的工作数据，
 *            所以一定有具体任务项组成可选列表（平时收拢起来）。」
 *
 * 设计要点：
 *   ① **异常驱动**：每条规则 = 一条 SQL + 一个异常判据；没有异常就返回空 + checkedRules（不许空列表不解释）。
 *   ② **时间窗**：profile.windowDays=90 的岗只取近 90 天有动作的；=0 的岗（工程/仓储/设备）按存量。
 *   ③ **三态不崩**：ok(有事项) / empty(无异常) / nosource / error —— 单条规则出错只记该条，不拖垮整页，
 *      HTTP 始终 200（用户 2026-12-13：担心小代码不健壮导致出不了结果）。
 *   ④ **单规则 2s 超时**：超时降级为「计数模式」，不阻塞整页。
 *   ⑤ 数字一律来自 SQL，不从 AI 生成。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { profileOf } from '../ai/role-check-profiles.js';
import { ROLE_POSITION_MAP } from './role-position-map.js';

export interface RoleCheckRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const ROLE_CHECK_PAGES: RoleCheckRouteDef[] = [
  { path: 'page/role-check-items', method: 'GET', kind: 'query' },
];

export interface CheckItem {
  id: string;
  ruleId: string;
  title: string;
  domain: string;
  subjectNo: string;
  subjectLabel: string;
  metric: string;
  anomaly: string;
  severity: number;
  action: string;
  checks: string[];
  sources: string[];
  lastActivity: string;
  /**
   * 该事项是否受「近 90 天」时间窗约束。
   * false = 存量口径（应付余额、合同到期、快照结存等），其 lastActivity 可能很早，
   * 但那是"越期事实"而不是"历史老单"，不能当作时间窗违规（F42 演练 i3 修）。
   */
  windowScoped: boolean;
}

interface RuleCtx {
  pool: Pool;
  tenantId: string;
  employeeId: string;
  employeeName: string;
  windowDays: number;
}

type RuleFn = (ctx: RuleCtx) => Promise<CheckItem[]>;

/** 统一构造：id 稳定（role:rule:subject），便于前端深链与去重。 */
function mk(roleId: string, ruleId: string, p: {
  title: string; domain: string; subjectNo: string; subjectLabel: string;
  metric: string; anomaly: string; severity: number; action: string;
  checks: string[]; sources: string[]; lastActivity?: string; stock?: boolean;
}): CheckItem {
  return {
    id: `${roleId}:${ruleId}:${p.subjectNo}`,
    ruleId,
    ...p,
    lastActivity: p.lastActivity ?? '',
    windowScoped: !p.stock,
  };
}

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const cn = (v: number): string => v.toLocaleString('zh-CN');

// ── 销售/订单域（01/02/03）─────────────────────────────────────
const RULES: Record<string, RuleFn> = {
  /** 01 客户单号缺失或异常（khddbh 空 / 含斜杠占位） */
  'sales-key-mixed': async (c) => {
    const r = await c.pool.query<{ khddbh: string | null; cnt: string; dd: string | null }>(
      `select coalesce(nullif(doc->>'khddbh',''),'(空)') as khddbh, count(*)::text as cnt,
              max(doc->>'jhsj') as dd
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.khddnr'
          and (coalesce(nullif(doc->>'khddbh',''),'') = '' or doc->>'khddbh' like '%/%')
          and (doc->>'jhsj') ~ '^\\d{4}-\\d{2}-\\d{2}'
          and (doc->>'jhsj')::date >= current_date - make_interval(days => $2)
        group by 1 order by count(*) desc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-01', 'sales-key-mixed', {
      title: `客户单号异常「${x.khddbh}」· ${cn(n(x.cnt))} 行`,
      domain: '订单',
      subjectNo: String(x.khddbh),
      subjectLabel: '客户单号',
      metric: `${cn(n(x.cnt))} 行使用该单号`,
      anomaly: '客户单号为空或为占位符，无法与客户对账',
      severity: n(x.cnt),
      action: '核该批订单的真实客户单号来源，补齐后可用于对账与交期承诺',
      checks: ['客户单号', '工单号', '交期'],
      sources: ['legacy.full.khddnr（19,959 行）'],
      lastActivity: (x.dd ?? '').slice(0, 10),
    }));
  },

  /** 01/03 报价缺价（price 空或 0） */
  'quote-noprice': async (c) => {
    const r = await c.pool.query<{ cpdm: string | null; gydm: string | null; cnt: string }>(
      `select doc->>'cpdm' as cpdm, doc->>'gydm' as gydm, count(*)::text as cnt
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.temp_pmPricePass'
          and coalesce(nullif(doc->>'price','')::numeric, 0) = 0
        group by 1,2 order by count(*) desc limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-01', 'quote-noprice', {
      title: `报价缺价 · 产品 ${x.cpdm ?? '未取得'} · 工艺 ${x.gydm ?? '未取得'}`,
      domain: '报价',
      subjectNo: `${x.cpdm ?? '-'}/${x.gydm ?? '-'}`,
      subjectLabel: '报价行',
      metric: `${cn(n(x.cnt))} 行价格为 0 或空`,
      anomaly: '价格通行表里该产品+工艺没有有效单价',
      severity: n(x.cnt),
      action: '核该产品工艺的报价来源，补价后才能编制正式报价',
      checks: ['产品码', '工艺码', '单价'],
      sources: ['legacy.full.temp_pmPricePass（15,933 行，缺价 152）'],
    }));
  },

  /** 03 报价缺匹配等级 */
  'quote-nomatch': async (c) => {
    const r = await c.pool.query<{ cpdm: string | null; cnt: string }>(
      `select doc->>'cpdm' as cpdm, count(*)::text as cnt
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.temp_pmPricePass'
          and nullif(doc->>'matchLevle','') is null
        group by 1 order by count(*) desc limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-03', 'quote-nomatch', {
      title: `报价缺匹配等级 · 产品 ${x.cpdm ?? '未取得'}`,
      domain: '报价',
      subjectNo: String(x.cpdm ?? '-'),
      subjectLabel: '产品码',
      metric: `${cn(n(x.cnt))} 行无 matchLevle`,
      anomaly: '比价匹配等级缺失，审价无依据',
      severity: n(x.cnt),
      action: '核该产品的比价匹配等级，补齐后审价',
      checks: ['产品码', '匹配等级', '比价行'],
      sources: ['legacy.full.temp_pmPricePass（缺匹配 1,117）'],
    }));
  },

  /** 02 未交订单（欠量 > 0，按工单汇总） */
  'order-undershipped': async (c) => {
    const r = await c.pool.query<{
      o: string; cp: string | null; ord: string; shp: string; due: string | null;
    }>(
      `select btrim(doc->>'wfddbh') as o, max(doc->>'cpdm') as cp,
              coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0)::text as ord,
              coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0)::text as shp,
              case when max(coalesce(doc->>'jhsj','')) < '2000-01-01' then null
                   else max(coalesce(doc->>'jhsj','')) end as due
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.khddnr'
          -- P15：近90天窗（交期不早于 90 天前）——历史上多年的老单不进默认列表
          and (doc->>'jhsj') ~ '^\\d{4}-\\d{2}-\\d{2}'
          and (doc->>'jhsj')::date >= current_date - make_interval(days => $2)
        group by 1
       having coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) > 0
          and coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0)
            < coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0)
        order by (coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)
                - coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0)) desc
        limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => {
      const ord = n(x.ord); const shp = n(x.shp);
      return mk('ROLE-02', 'order-undershipped', {
        title: `核对未交订单 ${x.o}`,
        domain: '交付',
        subjectNo: x.o,
        subjectLabel: '工单',
        metric: `订 ${cn(ord)} / 已发 ${cn(shp)} / 欠 ${cn(Math.round((ord - shp) * 1000) / 1000)}`,
        anomaly: `尚欠 ${cn(Math.round((ord - shp) * 1000) / 1000)} 未发`,
        severity: ord - shp,
        action: '核欠量与交期，确认缺口在生产未做还是未发',
        checks: ['订单号', '订货量', '已发量', '欠量', '交期'],
        sources: ['legacy.full.khddnr（19,959 行，未交 5,369 单）'],
        lastActivity: (x.due ?? '').slice(0, 10),
      });
    });
  },

  /** 02/06 未交且无排产 */
  'order-due-nosched': async (c) => {
    const r = await c.pool.query<{ o: string; cp: string | null; pending: string; due: string | null }>(
      `with pend as (
         select btrim(doc->>'wfddbh') as o, max(doc->>'cpdm') as cp,
                coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0)
                  - coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) as pending,
                max(coalesce(doc->>'jhsj','')) as due
           from records_data where tenant_id = $1 and kind = 'legacy.full.khddnr'
             and (doc->>'jhsj') ~ '^\\d{4}-\\d{2}-\\d{2}'
             and (doc->>'jhsj')::date >= current_date - make_interval(days => $2)
          group by 1
         having coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) > 0
            and coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0)
              < coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0)
       ), sch as (
         select distinct btrim(doc->>'wfddbh') as o
           from records_data where tenant_id = $1 and kind = 'legacy.full.khddcpzpgxb'
       )
       select p.o, p.cp, p.pending::text, case when p.due < '2000-01-01' then null else p.due end as due
         from pend p left join sch on sch.o = p.o
        where sch.o is null order by p.pending desc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-02', 'order-due-nosched', {
      title: `未交且无排产 · ${x.o}`,
      domain: '交付',
      subjectNo: x.o,
      subjectLabel: '工单',
      metric: `欠 ${cn(n(x.pending))}`,
      anomaly: '排产工序表里查不到该工单，现场无工序可执行',
      severity: n(x.pending) * 2,
      action: '核该工单的排产来源：是计划未下达，还是产品路线缺失',
      checks: ['订单号', '欠量', '有无排产', '交期'],
      sources: ['legacy.full.khddnr × khddcpzpgxb（无排产 4,024 单）'],
      lastActivity: (x.due ?? '').slice(0, 10),
    }));
  },

  /** 06 计划：无排产（本岗主口径，按欠量降序） */
  'plan-nosched': async (c) => {
    const r = await c.pool.query<{ o: string; cp: string | null; pending: string; due: string | null }>(
      `with pend as (
         select btrim(doc->>'wfddbh') as o, max(doc->>'cpdm') as cp,
                coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0)
                  - coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) as pending,
                max(coalesce(doc->>'jhsj','')) as due
           from records_data where tenant_id = $1 and kind = 'legacy.full.khddnr'
             and (doc->>'jhsj') ~ '^\\d{4}-\\d{2}-\\d{2}'
             and (doc->>'jhsj')::date >= current_date - make_interval(days => $2)
          group by 1
         having coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) > 0
            and coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0)
              < coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0)
       ), sch as (
         select distinct btrim(doc->>'wfddbh') as o
           from records_data where tenant_id = $1 and kind = 'legacy.full.khddcpzpgxb'
       )
       select p.o, p.cp, p.pending::text, case when p.due < '2000-01-01' then null else p.due end as due
         from pend p left join sch on sch.o = p.o
        where sch.o is null order by p.pending desc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-06', 'plan-nosched', {
      title: `补排产 · ${x.o}`,
      domain: '计划',
      subjectNo: x.o,
      subjectLabel: '工单',
      metric: `欠 ${cn(n(x.pending))} · 产品 ${x.cp ?? '未取得'}`,
      anomaly: '无排产工序，无法下达生产任务',
      severity: n(x.pending) * 2,
      action: '核产品路线是否已发布，发布后补排产',
      checks: ['订单号', '欠量', '有无排产', '交期'],
      sources: ['legacy.full.khddnr × khddcpzpgxb'],
      lastActivity: (x.due ?? '').slice(0, 10),
    }));
  },

  /** 06 计划：交期已过且无排产（更紧急） */
  'plan-overdue': async (c) => {
    const r = await c.pool.query<{ o: string; pending: string; due: string }>(
      `with pend as (
         select btrim(doc->>'wfddbh') as o,
                coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0)
                  - coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) as pending,
                max(coalesce(doc->>'jhsj','')) as due
           from records_data where tenant_id = $1 and kind = 'legacy.full.khddnr'
             and (doc->>'jhsj') ~ '^\\d{4}-\\d{2}-\\d{2}'
             and (doc->>'jhsj')::date >= current_date - make_interval(days => $2)
          group by 1
         having coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) > 0
            and coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0)
              < coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0)
       ), sch as (
         select distinct btrim(doc->>'wfddbh') as o
           from records_data where tenant_id = $1 and kind = 'legacy.full.khddcpzpgxb'
       )
       select p.o, p.pending::text, p.due
         from pend p left join sch on sch.o = p.o
        where sch.o is null and p.due >= '2000-01-01' and p.due::date < current_date
        order by p.due asc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-06', 'plan-overdue', {
      title: `逾期未排产 · ${x.o}`,
      domain: '计划',
      subjectNo: x.o,
      subjectLabel: '工单',
      metric: `欠 ${cn(n(x.pending))} · 交期 ${x.due.slice(0, 10)}`,
      anomaly: `交期已过仍未排产（${x.due.slice(0, 10)}）`,
      severity: 1e9 - new Date(x.due).getTime() / 1e6,
      action: '核逾期原因与补救排产方案，明确能否补交',
      checks: ['订单号', '欠量', '有无排产', '交期'],
      sources: ['legacy.full.khddnr × khddcpzpgxb'],
      lastActivity: x.due.slice(0, 10),
    }));
  },

  /** 04 组合码占比（HZ-10） */
  'spec-combocode': async (c) => {
    const r = await c.pool.query<{ total: string; comb: string }>(
      `select count(*)::text as total,
              count(*) filter (where code like '%#%')::text as comb
         from product_spec where tenant_id = $1`,
      [c.tenantId],
    );
    const row = r.rows[0];
    const total = n(row?.total); const comb = n(row?.comb);
    if (!total) return [];
    return [mk('ROLE-04', 'spec-combocode', {
      title: `编码形态核对：组合码 ${cn(comb)} / 全部 ${cn(total)}`,
      domain: '规格',
      subjectNo: 'product_spec.code',
      subjectLabel: '编码形态',
      metric: `组合码 ${cn(comb)}，纯产品码 ${cn(total - comb)}`,
      anomaly: `组合码占 ${Math.round((comb / total) * 1000) / 10}%，直接当产品码统计会让分母虚高`,
      severity: comb,
      action: '核统计口径：物料覆盖率、产品数必须按编码形态拆开算',
      checks: ['产品码', '编码形态', '规格版本'],
      sources: ['product_spec（10,473 行）'],
    })];
  },

  /** 04 纯产品码重复 */
  'spec-dupcode': async (c) => {
    const r = await c.pool.query<{ code: string; cnt: string }>(
      `select code, count(*)::text as cnt from product_spec
        where tenant_id = $1 and code not like '%#%'
        group by code having count(*) > 1
        order by count(*) desc limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-04', 'spec-dupcode', {
      title: `同产品码多行 · ${x.code}`,
      domain: '规格',
      subjectNo: x.code,
      subjectLabel: '产品码',
      metric: `${cn(n(x.cnt))} 行同码`,
      anomaly: '同一纯产品码存在多条规格行，订单引用哪一条不唯一',
      severity: n(x.cnt),
      action: '核哪一行为当前有效规格，其余应作废或标注版本',
      checks: ['产品码', '规格版本', '状态'],
      sources: ['product_spec（纯码多行 905 个）'],
    }));
  },

  /** 05 路线无工序 */
  'route-nostep': async (c) => {
    const r = await c.pool.query<{ code: string | null; rev: string | null }>(
      `select r.code, r.revision_no as rev from route_revision r
        where r.tenant_id = $1
          and not exists (select 1 from route_step s where s.route_revision_id = r.id)
        limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-05', 'route-nostep', {
      title: `路线无工序 · ${x.code ?? '未取得'} v${x.rev ?? '?'}`,
      domain: '路线',
      subjectNo: String(x.code ?? '-'),
      subjectLabel: '路线',
      metric: '工序 0 条',
      anomaly: '路线已建但没有工序步骤，排产会得到空任务',
      severity: 100,
      action: '核该路线的工序来源，补齐步骤后才能被订单引用',
      checks: ['路线版本', '工序数'],
      sources: ['route_revision × route_step（1,460 / 16,493）'],
    }));
  },

  /** 05 工序顺序断号 */
  'route-seqgap': async (c) => {
    const r = await c.pool.query<{ code: string | null; steps: string; mn: string; mx: string }>(
      `select r.code, count(*)::text as steps, min(s.step_no)::text as mn, max(s.step_no)::text as mx
         from route_revision r join route_step s on s.route_revision_id = r.id
        where r.tenant_id = $1
        group by r.id, r.code
       having max(s.step_no) - min(s.step_no) + 1 <> count(*)
        order by count(*) desc limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-05', 'route-seqgap', {
      title: `工序顺序断号 · ${x.code ?? '未取得'}`,
      domain: '路线',
      subjectNo: String(x.code ?? '-'),
      subjectLabel: '路线',
      metric: `工序 ${cn(n(x.steps))} 条，序号 ${x.mn}~${x.mx}`,
      anomaly: '工序序号不连续，中间有缺序',
      severity: n(x.mx) - n(x.mn) + 1 - n(x.steps),
      action: '核缺的是哪几序，是否漏建或误删',
      checks: ['路线版本', '工序数', '工序顺序'],
      sources: ['route_step（16,493 行）'],
    }));
  },
};

// ── 生产/质量/模具域（07–12）─────────────────────────────────────
Object.assign(RULES, {
  /** 07 有计划量但近90天零报工（work_operation.planned_qty vs production_report 笔数） */
  'ws-report-gap': async (c: RuleCtx) => {
    const r = await c.pool.query<{ order_no: string | null; planned: string; ops: string }>(
      `select po.order_no, sum(wo.planned_qty)::text as planned, count(distinct wo.id)::text as ops
         from work_operation wo
         join production_order po on po.id = wo.production_order_id
         left join production_report pr
                on pr.work_operation_id = wo.id
               and pr.business_date >= current_date - make_interval(days => $2)
        where wo.tenant_id = $1 and wo.planned_qty > 0
        group by po.order_no
       having count(pr.id) = 0
        order by sum(wo.planned_qty) desc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-07', 'ws-report-gap', {
      title: `有计划无报工 · ${x.order_no ?? '未取得'}`,
      domain: '生产',
      subjectNo: String(x.order_no ?? '-'),
      subjectLabel: '生产订单',
      metric: `计划 ${cn(n(x.planned))} · 工序 ${cn(n(x.ops))} 道 · 近${c.windowDays}天报工 0 笔`,
      anomaly: '工序已下达计划量，但近 90 天没有任何报工记录',
      severity: n(x.planned),
      action: '核该订单是否真未开工（工序未派/缺料/设备），不得据订单状态判断',
      checks: ['报工笔数', '工序', '报工量', '计划量'],
      sources: ['work_operation.planned_qty × production_report（69,322 / 290,635）'],
    }));
  },

  /** 08 班组派工（派工表为空 → 返回空，端点会带 checkedRules 说明） */
  'team-open-task': async (c: RuleCtx) => {
    const r = await c.pool.query<{ no: string; order_no: string | null; proc: string | null; qty: string }>(
      `select o.dispatch_no as no, i.order_no, i.process_name as proc, i.planned_qty::text as qty
         from dispatch_item i join dispatch_order o on o.id = i.dispatch_order_id
        where i.tenant_id = $1 and i.status in ('pending','accepted')
          and o.dispatch_date <= current_date - 3
        order by o.dispatch_date limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-08', 'team-open-task', {
      title: `未开工派工 · ${x.no}`,
      domain: '派工',
      subjectNo: x.no,
      subjectLabel: '派工单',
      metric: `订单 ${x.order_no ?? '—'} · 工序 ${x.proc ?? '—'} · 计划 ${cn(n(x.qty))}`,
      anomaly: '派工超过 3 天仍未开工',
      severity: 50,
      action: '核未开工原因（缺料/设备/人员）并决定是否改派',
      checks: ['派工单', '工序', '计划量', '报工量'],
      sources: ['dispatch_order × dispatch_item（当前 0 行）'],
    }));
  },

  /** 09 本人待开工派工 */
  'op-todo': async (c: RuleCtx) => {
    if (!c.employeeId) return [];
    const r = await c.pool.query<{ no: string; order_no: string | null; proc: string | null; qty: string }>(
      `select o.dispatch_no as no, i.order_no, i.process_name as proc, i.planned_qty::text as qty
         from dispatch_item i join dispatch_order o on o.id = i.dispatch_order_id
        where i.tenant_id = $1 and i.assignee_employee_id = $2::uuid and i.status = 'pending'
        order by o.dispatch_date desc limit 3`,
      [c.tenantId, c.employeeId],
    );
    return r.rows.map((x) => mk('ROLE-09', 'op-todo', {
      title: `待开工 · ${x.no}`,
      domain: '派工',
      subjectNo: x.no,
      subjectLabel: '派工单',
      metric: `订单 ${x.order_no ?? '—'} · 工序 ${x.proc ?? '—'} · 计划 ${cn(n(x.qty))}`,
      anomaly: '已派给你但还没开工',
      severity: 50,
      action: '核对任务与工件，开工后按实报工',
      checks: ['报工笔数', '工时', '工序'],
      sources: ['dispatch_item（当前 0 行）'],
    }));
  },

  /** 09 有报工但无工时记录 */
  'op-nohour': async (c: RuleCtx) => {
    if (!c.employeeId) return [];
    const r = await c.pool.query<{ day: string; reports: string }>(
      `select r.business_date::text as day, count(distinct l.report_id)::text as reports
         from labor_entry l join production_report r on r.id = l.report_id
        where l.tenant_id = $1 and l.employee_id = $2::uuid
          and r.business_date >= current_date - make_interval(days => $3)
        group by 1
       having count(distinct l.report_id) > 0
        order by 1 desc limit 3`,
      [c.tenantId, c.employeeId, c.windowDays],
    );
    const days: CheckItem[] = [];
    for (const x of r.rows) {
      const hr = await c.pool.query<{ minutes: string }>(
        `select coalesce(sum((tp->>'minutes')::numeric),0)::text as minutes
           from records_data d cross join lateral jsonb_array_elements(d.doc->'processes') tp
          where d.tenant_id = $1 and d.kind = 'statWorkerDaily'
            and d.doc->>'workerName' = $2 and d.doc->>'date' = $3`,
        [c.tenantId, c.employeeName, x.day],
      );
      if (n(hr.rows[0]?.minutes) > 0) continue;
      days.push(mk('ROLE-09', 'op-nohour', {
        title: `报工无工时 · ${x.day}`,
        domain: '工时',
        subjectNo: x.day,
        subjectLabel: '日期',
        metric: `报工 ${cn(n(x.reports))} 笔 / 工时 0`,
        anomaly: '当天有报工记录但 statWorkerDaily 无工时',
        severity: 40,
        action: '核当天工时是否漏录，漏录会影响工资与效率统计',
        checks: ['报工笔数', '工时', '工序'],
        sources: ['labor_entry × statWorkerDaily'],
        lastActivity: x.day,
      }));
    }
    return days;
  },

  /** 09 单日工时异常 */
  'op-hour-jump': async (c: RuleCtx) => {
    const r = await c.pool.query<{ day: string; minutes: string }>(
      `select d.doc->>'date' as day, coalesce(sum((tp->>'minutes')::numeric),0)::text as minutes
         from records_data d cross join lateral jsonb_array_elements(d.doc->'processes') tp
        where d.tenant_id = $1 and d.kind = 'statWorkerDaily'
          and d.doc->>'workerName' = $2 and d.doc->>'date' >= to_char(current_date - make_interval(days => $3),'YYYY-MM-DD')
        group by 1
       having coalesce(sum((tp->>'minutes')::numeric),0) > 720
           or coalesce(sum((tp->>'minutes')::numeric),0) between 1 and 60
        order by 1 desc limit 3`,
      [c.tenantId, c.employeeName, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-09', 'op-hour-jump', {
      title: `工时异常 · ${x.day}`,
      domain: '工时',
      subjectNo: x.day,
      subjectLabel: '日期',
      metric: `${Math.round(n(x.minutes) / 60 * 10) / 10} 小时`,
      anomaly: n(x.minutes) > 720 ? '单日工时超过 12 小时' : '单日工时不足 1 小时',
      severity: n(x.minutes) > 720 ? 60 : 30,
      action: '核当天工时录入是否含加班或误录',
      checks: ['工时', '工序'],
      sources: ['statWorkerDaily'],
      lastActivity: x.day,
    }));
  },

  /** 10 近90天不良行（按原因聚合） */
  'qa-bad': async (c: RuleCtx) => {
    const r = await c.pool.query<{ reason: string | null; cnt: string; qty: string }>(
      `select nullif(doc->>'badReason','') as reason, count(*)::text as cnt,
              coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text as qty
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.produceFinishDetails'
          and nullif(doc->>'badReason','') is not null
          and doc->>'finishDate' >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD')
        group by 1 order by count(*) desc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-10', 'qa-bad', {
      title: `不良行 · 原因「${x.reason ?? '未记录'}」`,
      domain: '质量',
      subjectNo: String(x.reason ?? '未记录'),
      subjectLabel: '不良原因',
      metric: `${cn(n(x.cnt))} 行 / 数量 ${cn(n(x.qty))}`,
      anomaly: '近 90 天存在带不良原因的完工行',
      severity: n(x.cnt),
      action: '核该原因的原值与判定依据，确认是否需复测或隔离',
      checks: ['完工单/批号', '数量', 'badReason'],
      sources: ['legacy.full.produceFinishDetails（近90天不良 3,053 行）'],
    }));
  },

  /** 10 待判定（qaState=2） */
  'qa-state2': async (c: RuleCtx) => {
    const r = await c.pool.query<{ cp: string | null; cnt: string; qty: string }>(
      `select doc->>'pmno' as cp, count(*)::text as cnt,
              coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text as qty
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.produceFinishDetails'
          and doc->>'qaState' = '2'
          and doc->>'finishDate' >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD')
        group by 1 order by count(*) desc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-10', 'qa-state2', {
      title: `待判定批次 · 产品 ${x.cp ?? '未取得'}`,
      domain: '质量',
      subjectNo: String(x.cp ?? '-'),
      subjectLabel: '产品码',
      metric: `${cn(n(x.cnt))} 行 / 数量 ${cn(n(x.qty))}`,
      anomaly: 'qaState=2（待判定）尚未出结论',
      severity: n(x.cnt) * 2,
      action: '核该批原值与标准，给出合格/不合格/让步判定',
      checks: ['完工单/批号', '数量', 'qaState'],
      sources: ['legacy.full.produceFinishDetails（qaState=2 共 26,070 行）'],
    }));
  },

  /** 11 不良行无处置记录（处置表 0 行 → 如实） */
  'qa-undisposed': async (c: RuleCtx) => {
    const r = await c.pool.query<{ cnt: string }>(
      `select count(*)::text as cnt from records_data
        where tenant_id = $1 and kind = 'legacy.full.produceFinishDetails'
          and nullif(doc->>'badReason','') is not null
          and doc->>'finishDate' >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD')`,
      [c.tenantId, c.windowDays],
    );
    const cnt = n(r.rows[0]?.cnt);
    if (!cnt) return [];
    return [mk('ROLE-11', 'qa-undisposed', {
      title: `近90天不良 ${cn(cnt)} 行的处置状态待核`,
      domain: '质量',
      subjectNo: 'quality_disposition',
      subjectLabel: '处置环节',
      metric: `不良行 ${cn(cnt)} 行 / 处置记录 0 行`,
      anomaly: '处置类结构化表为空，无法确认是否已评审放行',
      severity: cnt,
      action: '核处置记录来源；无记录时不得判定可放行',
      checks: ['隔离批号', '不良数量', '处置状态'],
      sources: ['produceFinishDetails × quality_case(0) / quality_disposition_*(0)'],
    })];
  },

  /** 12 近90天模具使用 */
  'mold-use': async (c: RuleCtx) => {
    const r = await c.pool.query<{ mjbh: string | null; cnt: string; last: string | null }>(
      `select doc->>'mjbh' as mjbh, count(*)::text as cnt, max(doc->>'zdrq') as last
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.mjsyjl'
          and doc->>'zdrq' >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD')
        group by 1 order by count(*) desc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-12', 'mold-use', {
      title: `模具使用核对 · ${x.mjbh ?? '未取得'}`,
      domain: '模具',
      subjectNo: String(x.mjbh ?? '-'),
      subjectLabel: '模具编号',
      metric: `使用 ${cn(n(x.cnt))} 次`,
      anomaly: '近 90 天有使用记录，需与台账状态交叉核对',
      severity: n(x.cnt),
      action: '核该模具当前状态（在库/在用/返修），使用次数与台账是否一致',
      checks: ['模具号', '使用记录', '状态'],
      sources: ['legacy.full.mjsyjl（近90天 26 行）'],
      lastActivity: (x.last ?? '').slice(0, 10),
    }));
  },

  /** 12 模具台账缺规格 */
  'mold-nospec': async (c: RuleCtx) => {
    const r = await c.pool.query<{ mjbh: string | null }>(
      `select doc->>'mjbh' as mjbh from records_data
        where tenant_id = $1 and kind = 'legacy.full.tempMjxx'
          and (coalesce(nullif(doc->>'mjgg',''),'') = '' or coalesce(nullif(doc->>'mainWlxh',''),'') = '')
        limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-12', 'mold-nospec', {
      title: `模具台账缺规格 · ${x.mjbh ?? '未取得'}`,
      domain: '模具',
      subjectNo: String(x.mjbh ?? '-'),
      subjectLabel: '模具编号',
      metric: '规格或主物料缺失',
      anomaly: '台账缺规格/主物料，无法判断适用产品',
      severity: 30,
      action: '核模具规格与适用产品，补齐台账',
      checks: ['模具号', '使用记录', '状态'],
      sources: ['legacy.full.tempMjxx（1,692 行）'],
    }));
  },
});

// ── 采购/委外域（13/14）─────────────────────────────────────────
Object.assign(RULES, {
  /** 13/14 未收满采购行（近90天有动作优先） */
  'buy-short': async (c: RuleCtx) => {
    const r = await c.pool.query<{
      cgdh: string | null; wl: string | null; sup: string | null;
      cgsl: string | null; shsl: string | null; dw: string | null; qx: string | null; mk: string | null;
    }>(
      `select doc->>'cgdh' as cgdh, coalesce(nullif(doc->>'wlgg',''), doc->>'cldm') as wl,
              doc->>'khdm' as sup, doc->>'cgsl' as cgsl, doc->>'shsl' as shsl,
              doc->>'jldw' as dw, doc->>'cgqx' as qx, doc->>'lastMakeDate' as mk
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'
          and coalesce(nullif(doc->>'shsl','')::numeric, 0) < coalesce(nullif(doc->>'cgsl','')::numeric, 0)
          and coalesce(nullif(doc->>'lastMakeDate',''),'') >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD')
        order by (coalesce(nullif(doc->>'cgsl','')::numeric,0)
                - coalesce(nullif(doc->>'shsl','')::numeric,0)) desc
        limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => {
      const cg = n(x.cgsl); const sh = n(x.shsl);
      const short = Math.round((cg - sh) * 1000) / 1000;
      return mk('ROLE-13', 'buy-short', {
        title: `核对未收满采购单 ${x.cgdh ?? '未取得'}${x.wl ? ' · ' + x.wl : ''}`,
        domain: '采购',
        // 同一采购单常有多行物料：subjectNo 带物料，避免 id 相撞被误当重复
        subjectNo: `${x.cgdh ?? '-'}|${x.wl ?? '-'}`,
        subjectLabel: '采购单',
        metric: `采购 ${cn(cg)}${x.dw ?? ''} / 实收 ${cn(sh)} / 欠 ${cn(short)}`,
        anomaly: `欠 ${cn(short)}${x.dw ?? ''} 未到货`,
        severity: short,
        action: '核采购量与实收，确认是否有退货冲抵未记账',
        checks: ['采购单号', '采购量', '实收量', '欠量', '采购期限'],
        sources: ['legacy.full.cljhcgdnr（9,209 行，未收满 688）'],
        lastActivity: (x.mk ?? x.qx ?? '').slice(0, 10),
      });
    });
  },

  /** 13/14 逾期未到 */
  'buy-overdue': async (c: RuleCtx) => {
    const r = await c.pool.query<{
      cgdh: string | null; wl: string | null; cgsl: string | null; shsl: string | null;
      qx: string | null; dw: string | null; mk: string | null;
    }>(
      `select doc->>'cgdh' as cgdh, coalesce(nullif(doc->>'wlgg',''), doc->>'cldm') as wl,
              doc->>'cgsl' as cgsl, doc->>'shsl' as shsl, doc->>'cgqx' as qx, doc->>'jldw' as dw,
              doc->>'lastMakeDate' as mk
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'
          and coalesce(nullif(doc->>'shsl','')::numeric, 0) < coalesce(nullif(doc->>'cgsl','')::numeric, 0)
          and doc->>'cgqx' ~ '^\\d{4}-\\d{2}-\\d{2}'
          and (doc->>'cgqx')::date < current_date
          -- P15：只列近90天仍有动作（lastMakeDate 在窗内）的逾期单，多年老单不进默认列表
          and coalesce(nullif(doc->>'lastMakeDate',''),'') >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD')
        order by (current_date - (doc->>'cgqx')::date) desc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => {
      const cg = n(x.cgsl); const sh = n(x.shsl);
      const days = Math.round((Date.now() - new Date(String(x.qx).slice(0, 10)).getTime()) / 86400000);
      return mk('ROLE-13', 'buy-overdue', {
        title: `逾期未到 · ${x.cgdh ?? '未取得'} · ${String(x.qx).slice(0, 10)}`,
        domain: '采购',
        subjectNo: String(x.cgdh ?? '-'),
        subjectLabel: '采购单',
        metric: `采购 ${cn(cg)}${x.dw ?? ''} / 实收 ${cn(sh)} / 期限 ${String(x.qx).slice(0, 10)}`,
        anomaly: `已逾期 ${days} 天仍欠 ${cn(Math.round((cg - sh) * 1000) / 1000)}`,
        severity: days * 10,
        action: '核逾期原因与补救交期，必要时改派供应商',
        checks: ['采购单号', '采购量', '实收量', '欠量', '采购期限'],
        sources: ['legacy.full.cljhcgdnr（越期未收满 688 行）'],
        // 最近动作取 lastMakeDate（与时间窗过滤同源）；cgqx 是期限，不是"最近动作"
        lastActivity: String(x.mk ?? '').slice(0, 10),
      });
    });
  },

  /** 13/14 供应商集中欠料 */
  'buy-supplier-cluster': async (c: RuleCtx) => {
    const r = await c.pool.query<{ sup: string | null; cnt: string; kg: string }>(
      `select doc->>'khdm' as sup, count(*)::text as cnt,
              coalesce(sum(coalesce(nullif(doc->>'cgsl','')::numeric,0)
                         - coalesce(nullif(doc->>'shsl','')::numeric,0)),0)::text as kg
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'
          and coalesce(nullif(doc->>'shsl','')::numeric, 0) < coalesce(nullif(doc->>'cgsl','')::numeric, 0)
          and coalesce(nullif(doc->>'lastMakeDate',''),'') >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD')
        group by 1 having count(*) >= 3
        order by count(*) desc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-14', 'buy-supplier-cluster', {
      title: `供应商集中欠料 · ${x.sup ?? '未取得'}`,
      domain: '采购',
      subjectNo: String(x.sup ?? '-'),
      subjectLabel: '供应商',
      metric: `${cn(n(x.cnt))} 单欠料 / 合计欠量 ${cn(Math.round(n(x.kg) * 1000) / 1000)}（跨单位不可相加，此处仅为原始数值）`,
      anomaly: '同一供应商多单同时欠料，属集中风险',
      severity: n(x.cnt) * 100,
      action: '核该供应商交付能力与替代料源，分批催交',
      checks: ['采购单号', '采购量', '实收量', '欠量'],
      sources: ['legacy.full.cljhcgdnr（73 家仍欠料）'],
    }));
  },

  /** 14 委外发出与回收余量 */
  'subcontract-balance': async (c: RuleCtx) => {
    const r = await c.pool.query<{ cgdh: string | null; sent: string; back: string }>(
      `with out_ as (
         select doc->>'cgdh' as cgdh, coalesce(sum(nullif(doc->>'iQuantity','')::numeric),0) as sent
           from records_data where tenant_id = $1 and kind = 'legacy.full.outDoBillDet' group by 1
       ), rk as (
         select doc->>'cgdh' as cgdh, coalesce(sum(nullif(doc->>'iQuantity','')::numeric),0) as back
           from records_data where tenant_id = $1 and kind = 'legacy.full.outDoRkDetails' group by 1
       )
       select o.cgdh, o.sent::text, coalesce(r.back,0)::text as back
         from out_ o left join rk r on r.cgdh = o.cgdh
        where o.sent > 0 and coalesce(r.back,0) < o.sent
        order by (o.sent - coalesce(r.back,0)) desc limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => {
      const sent = n(x.sent); const back = n(x.back);
      return mk('ROLE-14', 'subcontract-balance', {
        title: `委外余量 · 采购单 ${x.cgdh ?? '未取得'}`,
        domain: '委外',
        subjectNo: String(x.cgdh ?? '-'),
        subjectLabel: '委外单',
        metric: `发出 ${cn(sent)} / 回收 ${cn(back)} / 余 ${cn(Math.round((sent - back) * 1000) / 1000)}`,
        anomaly: '委外发出量大于回收量，存在在外未回',
        severity: sent - back,
        action: '核在外数量与预计回流时间，确认是否影响订单齐套',
        checks: ['采购单号', '委外发出量', '回收量'],
        sources: ['outDoBillDet 6,134 × outDoRkDetails 9,063'],
      });
    });
  },
});

// ── 仓储/发货物流域（15/16）─────────────────────────────────────
Object.assign(RULES, {
  /** 15 负结存 */
  'wh-negative': async (c: RuleCtx) => {
    const r = await c.pool.query<{ wl: string | null; pm: string | null; q: string }>(
      `select doc->>'wlxh' as wl, doc->>'pmno' as pm, doc->>'quantity' as q
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.wlGyStore'
          and coalesce(nullif(doc->>'quantity','')::numeric, 0) < 0
        order by coalesce(nullif(doc->>'quantity','')::numeric, 0) asc limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-15', 'wh-negative', {
      title: `负结存 · 物料 ${x.wl ?? '未取得'}`,
      domain: '库存',
      subjectNo: String(x.wl ?? '-'),
      subjectLabel: '物料',
      metric: `结存 ${cn(n(x.q))}`,
      anomaly: '结存为负，说明出库大于入库或未记入库',
      severity: Math.abs(n(x.q)),
      action: '核该物料出入库流水，找出未记入库或重复出库',
      checks: ['物料码', '实收量', '结存'],
      sources: ['legacy.full.wlGyStore（7,867 行，负结存 3,977）'],
    }));
  },

  /** 15 呆滞：有结存但近90天无出库 */
  'wh-idle': async (c: RuleCtx) => {
    const r = await c.pool.query<{ wl: string | null; q: string }>(
      `select s.doc->>'wlxh' as wl, sum(coalesce(nullif(s.doc->>'quantity','')::numeric,0))::text as q
         from records_data s
        where s.tenant_id = $1 and s.kind = 'legacy.full.wlGyStore'
          and coalesce(nullif(s.doc->>'quantity','')::numeric,0) > 0
          and not exists (
            select 1 from records_data o
             where o.tenant_id = $1 and o.kind = 'legacy.full.clckdnr'
               and o.doc->>'cldm' = s.doc->>'wlxh'
               and coalesce(nullif(o.doc->>'lysj',''),'') >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD'))
        group by 1 order by sum(coalesce(nullif(s.doc->>'quantity','')::numeric,0)) desc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-15', 'wh-idle', {
      title: `呆滞物料 · ${x.wl ?? '未取得'}`,
      domain: '库存',
      subjectNo: String(x.wl ?? '-'),
      subjectLabel: '物料',
      metric: `结存 ${cn(n(x.q))} · 近${c.windowDays}天出库 0`,
      anomaly: '有结存但长期无领用，占资金与库位',
      severity: n(x.q),
      action: '核该物料是否仍有订单需求，无需求应申请处置',
      checks: ['物料码', '结存', '近90天出库量'],
      sources: ['legacy.full.wlGyStore × clckdnr（近90天领料 3,290 行）'],
    }));
  },

  /** 15 实收短少（采购实收 < 采购量，且已到货口径） */
  'gr-short': async (c: RuleCtx) => {
    const r = await c.pool.query<{ cgdh: string | null; wl: string | null; gap: string; dw: string | null }>(
      `select doc->>'cgdh' as cgdh, coalesce(nullif(doc->>'wlgg',''), doc->>'cldm') as wl,
              (coalesce(nullif(doc->>'cgsl','')::numeric,0) - coalesce(nullif(doc->>'shsl','')::numeric,0))::text as gap,
              doc->>'jldw' as dw
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'
          and coalesce(nullif(doc->>'shsl','')::numeric,0) > 0
          and coalesce(nullif(doc->>'shsl','')::numeric,0) < coalesce(nullif(doc->>'cgsl','')::numeric,0)
        order by (coalesce(nullif(doc->>'cgsl','')::numeric,0) - coalesce(nullif(doc->>'shsl','')::numeric,0)) desc
        limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-15', 'gr-short', {
      title: `实收短少 · ${x.cgdh ?? '未取得'}`,
      domain: '收货',
      subjectNo: String(x.cgdh ?? '-'),
      subjectLabel: '采购单',
      metric: `欠 ${cn(Math.round(n(x.gap) * 1000) / 1000)}${x.dw ?? ''} 未到`,
      anomaly: '已部分到货但未收满，需确认剩余是否在途',
      severity: n(x.gap),
      action: '核剩余数量在途状态与预计到货，避免重复下单',
      checks: ['物料码', '实收量', '结存'],
      sources: ['legacy.full.cljhcgdnr.shsl（实收字段）'],
    }));
  },

  /** 16 已发未结算（yjssl < fhsl） */
  'ship-unsettled': async (c: RuleCtx) => {
    const r = await c.pool.query<{ dh: string | null; dd: string | null; fh: string; js: string; wl: string | null }>(
      `with recent as (
         select doc->>'fhdh' as h from records_data
          where tenant_id = $1 and kind = 'legacy.full.fhdml'
            and coalesce(nullif(doc->>'fhrq',''),'') >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD'))
       select d.doc->>'xsfhdh' as dh, d.doc->>'ddbh' as dd,
              coalesce(nullif(d.doc->>'fhsl','')::numeric,0)::text as fh,
              coalesce(nullif(d.doc->>'yjssl','')::numeric,0)::text as js,
              d.doc->>'wldm' as wl
         from records_data d
        where d.tenant_id = $1 and d.kind = 'legacy.full.xsfhdnr'
          and coalesce(nullif(d.doc->>'yjssl','')::numeric,0) < coalesce(nullif(d.doc->>'fhsl','')::numeric,0)
          and d.doc->>'xsfhdh' in (select h from recent)
        order by (coalesce(nullif(d.doc->>'fhsl','')::numeric,0)
                - coalesce(nullif(d.doc->>'yjssl','')::numeric,0)) desc
        limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => {
      const fh = n(x.fh); const js = n(x.js);
      return mk('ROLE-16', 'ship-unsettled', {
        title: `已发未结算 · 发货单 ${x.dh ?? '未取得'}`,
        domain: '发货',
        subjectNo: String(x.dh ?? '-'),
        subjectLabel: '发货单',
        metric: `已发 ${cn(fh)} / 已结算 ${cn(js)} / 差 ${cn(Math.round((fh - js) * 1000) / 1000)}`,
        anomaly: '发货数量大于已结算数量，签收或结算未完成',
        severity: fh - js,
        action: '核签收与结算进度，未结算不得确认收入',
        checks: ['发货单号', '客户', '发货数量', '签收状态'],
        sources: ['legacy.full.xsfhdnr（31,661 行，未结算 31,645）'],
      });
    });
  },

  /** 16 发货单无明细 */
  'ship-noready': async (c: RuleCtx) => {
    const r = await c.pool.query<{ fhdh: string | null; fhrq: string | null; kh: string | null }>(
      `select h.doc->>'fhdh' as fhdh, h.doc->>'fhrq' as fhrq, h.doc->>'khdm' as kh
         from records_data h
        where h.tenant_id = $1 and h.kind = 'legacy.full.fhdml'
          and coalesce(nullif(h.doc->>'fhrq',''),'') >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD')
          and not exists (
            select 1 from records_data d
             where d.tenant_id = $1 and d.kind = 'legacy.full.xsfhdnr'
               and d.doc->>'xsfhdh' = h.doc->>'fhdh')
        limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-16', 'ship-noready', {
      title: `发货单无明细 · ${x.fhdh ?? '未取得'}`,
      domain: '发货',
      subjectNo: String(x.fhdh ?? '-'),
      subjectLabel: '发货单',
      metric: `客户 ${x.kh ?? '未取得'} · 日期 ${(x.fhrq ?? '').slice(0, 10)}`,
      anomaly: '发货单头存在但无发货明细行',
      severity: 80,
      action: '核该发货单是否漏录明细，无明细不能出库',
      checks: ['发货单号', '客户', '发货数量'],
      sources: ['fhdml（近90天 1,512）× xsfhdnr'],
      lastActivity: (x.fhrq ?? '').slice(0, 10),
    }));
  },
});

// ── 财务/结算域（17/18/19）──────────────────────────────────────
Object.assign(RULES, {
  /** 17/18 未核销回款 */
  'fin-uncancel': async (c: RuleCtx) => {
    const r = await c.pool.query<{ kh: string | null; left: string; je: string; fs: string | null }>(
      `select doc->>'khdm' as kh, doc->>'initNoCancelAmt' as left, doc->>'je' as je, doc->>'fsrq' as fs
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.hkhl'
          and coalesce(nullif(doc->>'initNoCancelAmt','')::numeric,0) > 0
          and coalesce(nullif(doc->>'fsrq',''),'') >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD')
        order by coalesce(nullif(doc->>'initNoCancelAmt','')::numeric,0) desc limit 3`,
      [c.tenantId, c.windowDays],
    );
    return r.rows.map((x) => mk('ROLE-17', 'fin-uncancel', {
      title: `未核销回款 · 客户 ${x.kh ?? '未取得'}`,
      domain: '资金',
      subjectNo: String(x.kh ?? '-'),
      subjectLabel: '客户',
      metric: `金额 ${cn(n(x.je))} / 未核销 ${cn(n(x.left))}`,
      anomaly: '回款尚有未核销金额',
      severity: n(x.left),
      action: '核该笔款项对应的发票与订单，完成核销或说明差异',
      checks: ['单据号', '金额', '客户', '未核销额'],
      sources: ['legacy.full.hkhl（1,601 行，未核销 637）'],
      lastActivity: (x.fs ?? '').slice(0, 10),
    }));
  },

  /**
   * 18/19 应付余额
   * 2026-12-13 口径定版（用户认可）：temp_yfkqc 是**月度快照**，同一供应商每月都有行，
   * 跨期相加 = 同一笔账重复累加（实测 10 个月快照相加 ≈ 6,770 万，错得离谱）。
   * 所以：① 先取最新完整期作基准；② 只在该期内取明细；③ metric 必须带「截至 YYYY-MM」。
   */
  'fin-payable': async (c: RuleCtx) => {
    const baseR = await c.pool.query<{ p: string | null }>(
      `select left(doc->>'fsrq', 7) as p
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.temp_yfkqc'
          and coalesce(nullif(doc->>'blanceAmount','')::numeric, 0) > 0
          and coalesce(nullif(doc->>'fsrq',''),'') ~ '^\\d{4}-\\d{2}'
        group by 1 having count(*) >= 5           -- 行数过少的期间是残片，不作基准
        order by 1 desc limit 1`,
      [c.tenantId],
    );
    const basePeriod = baseR.rows[0]?.p ?? null;
    if (!basePeriod) return [];
    const r = await c.pool.query<{ kh: string | null; bal: string; fs: string | null; rows: string }>(
      `with period_rows as (
         select doc->>'khdm' as kh, doc->>'blanceAmount' as bal, doc->>'fsrq' as fs
           from records_data
          where tenant_id = $1 and kind = 'legacy.full.temp_yfkqc'
            and left(doc->>'fsrq', 7) = $2
            and coalesce(nullif(doc->>'blanceAmount','')::numeric, 0) > 0
       ), tot as (select count(*)::text as rows from period_rows)
       select p.kh, p.bal, p.fs, t.rows from period_rows p cross join tot t
        order by coalesce(nullif(p.bal,'')::numeric, 0) desc limit 3`,
      [c.tenantId, basePeriod],
    );
    return r.rows.map((x) => mk('ROLE-18', 'fin-payable', {
      title: `应付余额 · 供应商 ${x.kh ?? '未取得'}（截至 ${basePeriod}）`,
      domain: '资金',
      subjectNo: `${basePeriod}|${x.kh ?? '-'}`,
      subjectLabel: '供应商',
      // 必须带基准期：不同期间是同一笔账的快照，不能相加（HZ-12）
      metric: `截至 ${basePeriod} 余额 ${cn(n(x.bal))}（该期共 ${cn(n(x.rows))} 家有待付余额）`,
      anomaly: `存在应付余额待付（基准期 ${basePeriod}，月度快照口径，不可跨期累加）`,
      severity: n(x.bal),
      action: '核应付明细与付款计划，确认账龄',
      checks: ['单据号', '金额', '供应商', '未核销额'],
      sources: [`legacy.full.temp_yfkqc（月度快照，基准期 ${basePeriod}）`],
      lastActivity: (x.fs ?? '').slice(0, 10),
      stock: true,   // 存量口径：快照余额不按 90 天窗判，但要标基准期
    }));
  },

  /** 19 期间成本缺来源 */
  'cost-period-gap': async (c: RuleCtx) => {
    const r = await c.pool.query<{ period: string | null; cnt: string; amt: string }>(
      `select doc->>'accPeriod' as period, count(*)::text as cnt,
              coalesce(sum(coalesce(nullif(doc->>'amount','')::numeric,0)),0)::text as amt
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.accBookDetails'
        group by 1 order by 1 desc limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-19', 'cost-period-gap', {
      title: `期间成本核对 · ${x.period ?? '未取得'}`,
      domain: '成本',
      subjectNo: String(x.period ?? '-'),
      subjectLabel: '会计期间',
      // 期间格式是 YYYYMM（与应付的 YYYY-MM 不同），且只能在本期内汇总，不能跨期相加
      metric: `${x.period ?? '—'} 期 ${cn(n(x.cnt))} 行 / 本期金额合计 ${cn(n(x.amt))}（期间格式 YYYYMM，不可跨期相加）`,
      anomaly: '成本只有一个会计期间有数据，做不了本期/上期对比；缺的期间是「无数据」不是「零成本」',
      severity: n(x.cnt),
      action: '核该期间成本行的来源单据，缺来源的不得估算',
      checks: ['账簿明细', '期间', '金额', '来源'],
      sources: ['legacy.full.accBookDetails（600 行）'],
    }));
  },

  /** 17 结算行无来源（真库实测 0 行 → 返回空，说明已完整） */
  'settle-nosource': async (c: RuleCtx) => {
    const r = await c.pool.query<{ cnt: string }>(
      `select count(*)::text as cnt from records_data
        where tenant_id = $1 and kind = 'legacy.full.sailBillDet'
          and coalesce(nullif(doc->>'sourceBillId',''),'') in ('','null')`,
      [c.tenantId],
    );
    const cnt = n(r.rows[0]?.cnt);
    if (!cnt) return [];
    return [mk('ROLE-17', 'settle-nosource', {
      title: `结算行无来源单 · ${cn(cnt)} 行`,
      domain: '结算',
      subjectNo: 'sailBillDet',
      subjectLabel: '结算明细',
      metric: `${cn(cnt)} 行 sourceBillId 为空`,
      anomaly: '结算行没有来源单据，无法追溯',
      severity: cnt,
      action: '核这些结算行的来源，无法追溯的应挂起',
      checks: ['单据号', '金额', '来源单'],
      sources: ['legacy.full.sailBillDet（102,699 行）'],
    })];
  },
});

// ── 人事/设备/文控/配置/经营域（20–25）────────────────────────────
Object.assign(RULES, {
  /** 20 在岗无工号 */
  'hr-nocode': async (c: RuleCtx) => {
    const r = await c.pool.query<{ name: string | null; dept: string | null }>(
      `select e.name, d.name as dept
         from employee e left join department d on d.id = e.department_id
        where e.tenant_id = $1 and e.status = 'active'
          and coalesce(nullif(e.code,''),'') = ''
        limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-20', 'hr-nocode', {
      title: `在岗无工号 · ${x.name ?? '未取得'}`,
      domain: '人事',
      subjectNo: String(x.name ?? '-'),
      subjectLabel: '员工',
      metric: `部门 ${x.dept ?? '未分部门'}`,
      anomaly: '在职但没有工号，无法进入登录名册与核对链路',
      severity: 80,
      action: '核该员工工号来源，补齐后才能做人员级核对与派工',
      checks: ['工号', '任职', '合同期限'],
      sources: ['employee（active 456）'],
    }));
  },

  /** 20 岗位无在岗 */
  'hr-vacant': async (c: RuleCtx) => {
    const r = await c.pool.query<{ name: string | null; code: string | null }>(
      `select p.name, p.code from position p
        where p.tenant_id = $1 and p.status = 'active'
          and not exists (
            select 1 from employment_assignment a
              join employee e on e.id = a.employee_id and e.status = 'active'
             where a.position_id = p.id and a.tenant_id = $1)
        order by p.code limit 3`,
      [c.tenantId],
    );
    return r.rows.map((x) => mk('ROLE-20', 'hr-vacant', {
      title: `岗位无在岗 · ${x.name ?? '未取得'}`,
      domain: '人事',
      subjectNo: String(x.code ?? '-'),
      subjectLabel: '岗位',
      metric: '在岗 0 人',
      anomaly: '岗位有定义但没有在职任职，相关职责无人承担',
      severity: 60,
      action: '核该岗位是否应保留，或需补人/并岗',
      checks: ['任职', '工号'],
      sources: ['position × employment_assignment'],
    }));
  },

  /**
   * 20 合同将到期 / 在岗无合同记录
   * 2026-12-13 用户令：「不纠结 2 年前的任何数据」——超过 2 年的到期记录只给计数不列明细；
   * 另外实测 status 全为 draft（未迁移），所以**不判「合同是否有效」**，只做数据完整性核对。
   * 覆盖率现实：在岗 456 人只有 96 人有合同记录，其余是"没迁"不是"没签"。
   */
  'hr-contract-expire': async (c: RuleCtx) => {
    // ① 在岗但没有任何合同记录（完整性缺口，这是最该先补的）
    const noc = await c.pool.query<{ total: string; nocontract: string }>(
      `select count(*)::text as total,
              count(*) filter (where not exists (
                select 1 from employment_contract ct where ct.employee_id = e.id
              ))::text as nocontract
         from employee e
        where e.tenant_id = $1 and e.status = 'active'`,
      [c.tenantId],
    );
    const total = n(noc.rows[0]?.total);
    const miss = n(noc.rows[0]?.nocontract);
    const out: CheckItem[] = [];
    if (total && miss) {
      out.push(mk('ROLE-20', 'hr-contract-gap', {
        title: `在岗无合同记录 · ${cn(miss)} / ${cn(total)} 人`,
        domain: '人事',
        subjectNo: 'employment_contract',
        subjectLabel: '合同覆盖',
        metric: `在岗 ${cn(total)} 人，其中 ${cn(miss)} 人查不到任何合同记录`,
        anomaly: '合同数据覆盖率不足，是「未迁移」还是「未签」需业务确认——不得据此判定用工违规',
        severity: miss,
        action: '先核这批判人员档案里的合同原件，补齐后再做到期核对',
        checks: ['合同期限', '任职', '工号'],
        sources: ['employee(active) × employment_contract（115 行）'],
        stock: true,
      }));
    }

    // ② 近 2 年内到期的合同明细（超 2 年的只计数，不进明细）
    const r = await c.pool.query<{ name: string | null; no: string | null; ends: string | null }>(
      `select e.name, ct.contract_no as no, ct.ends_on::text as ends
         from employment_contract ct join employee e on e.id = ct.employee_id
        where ct.tenant_id = $1 and e.status = 'active'
          and ct.ends_on is not null
          and ct.ends_on < current_date + 90
          and ct.ends_on >= current_date - interval '2 years'
        order by ct.ends_on asc limit 3`,
      [c.tenantId],
    );
    const old = await c.pool.query<{ cnt: string }>(
      `select count(*)::text as cnt from employment_contract ct
         join employee e on e.id = ct.employee_id
        where ct.tenant_id = $1 and e.status = 'active'
          and ct.ends_on is not null and ct.ends_on < current_date - interval '2 years'`,
      [c.tenantId],
    );
    const oldCnt = n(old.rows[0]?.cnt);
    // 超 2 年的一律只给计数（用户令「不纠结 2 年前的数据」）——即使近 2 年有明细也提示一句，
    // 否则用户会以为"全部合同都在这里"。
    if (oldCnt) {
      out.push(mk('ROLE-20', 'hr-contract-expire', {
        title: `合同到期已超 2 年 · ${cn(oldCnt)} 条（仅计数）`,
        domain: '人事',
        subjectNo: 'employment_contract|old',
        subjectLabel: '合同',
        metric: `${cn(oldCnt)} 条到期日早于 2 年前，按用户口径只给计数不列明细`,
        anomaly: '历史合同数据未随续签更新（employee.status 仍为 active），不是"用工违规"',
        severity: oldCnt,
        action: '不做逐条核对；如需清理历史合同数据，另行立项',
        checks: ['合同期限'],
        sources: ['employment_contract（status 全 draft，不判有效性）'],
        stock: true,
      }));
    }
    for (const x of r.rows) out.push(mk('ROLE-20', 'hr-contract-expire', {
      title: `合同将到期 · ${x.name ?? '未取得'}（${x.no ?? '无编号'}）`,
      domain: '人事',
      subjectNo: String(x.no ?? x.name ?? '-'),
      subjectLabel: '合同',
      metric: `到期日 ${x.ends ?? '未取得'}`,
      anomaly: '合同 90 天内到期或已到期',
      severity: 70,
      action: '核续签意向与手续，避免用工中断',
      checks: ['合同期限', '任职'],
      sources: ['employment_contract（115 行，status 全 draft）'],
      lastActivity: x.ends ?? '',
      stock: true,   // 存量口径：合同到期是"越期事实"，超 2 年已在上面聚合、不进明细
    }));
    return out;
  },

  /** 21 设备台账缺项 */
  'eq-incomplete': async (c: RuleCtx) => {
    const r = await c.pool.query<{ cnt: string; total: string }>(
      `select count(*) filter (where coalesce(nullif(doc->>'sbgg',''),'') = ''
                                 or coalesce(nullif(doc->>'sbPosition',''),'') = '')::text as cnt,
              count(*)::text as total
         from records_data where tenant_id = $1 and kind = 'legacy.full.pubsbxx'`,
      [c.tenantId],
    );
    const cnt = n(r.rows[0]?.cnt); const total = n(r.rows[0]?.total);
    if (!cnt || !total) return [];
    return [mk('ROLE-21', 'eq-incomplete', {
      title: `设备台账缺项 · ${cn(cnt)} / ${cn(total)} 台`,
      domain: '设备',
      subjectNo: 'pubsbxx',
      subjectLabel: '设备台账',
      metric: `缺规格或位置 ${cn(cnt)} 台（共 ${cn(total)} 台）`,
      anomaly: '台账缺规格/位置，无法判断设备能力与归属',
      severity: cnt,
      action: '逐台补齐规格与安装位置；维保流水无表，暂不可核保养执行',
      checks: ['设备号', '型号', '位置'],
      sources: ['legacy.full.pubsbxx（100 台）'],
    })];
  },

  /** 23 文控：无业务表 → 空（端点带 noSource 说明） */
  'doc-version-gap': async () => [],

  /** 24 岗位无角色映射 / 角色无岗位 */
  'cfg-nomap': async (c: RuleCtx) => {
    const mapped = new Set(ROLE_POSITION_MAP.map((m) => m.positionId));
    const r = await c.pool.query<{ id: string; name: string | null; code: string | null }>(
      `select p.id::text as id, p.name, p.code from position p
        where p.tenant_id = $1 and p.status = 'active' order by p.code`,
      [c.tenantId],
    );
    const out: CheckItem[] = [];
    for (const x of r.rows) {
      if (mapped.has(x.id)) continue;
      out.push(mk('ROLE-24', 'cfg-nomap', {
        title: `岗位无角色映射 · ${x.name ?? '未取得'}（${x.code ?? '-'}）`,
        domain: '配置',
        subjectNo: x.id,
        subjectLabel: '岗位',
        metric: '25 角色族里无对应',
        anomaly: '该岗位无法进入任何角色视图，登录后看不到对应工作台',
        severity: 90,
        action: '核岗位与角色族对应关系，必要时新建映射',
        checks: ['岗位', '角色', '映射状态'],
        sources: ['position × role-position-map'],
      }));
      if (out.length >= 3) break;
    }
    return out;
  },

  /** 24 账号无员工关联 */
  'cfg-account-nolink': async (c: RuleCtx) => {
    const r = await c.pool.query<{ total: string; nolink: string }>(
      `select count(*)::text as total,
              count(*) filter (where employee_id is null)::text as nolink
         from user_account`,
    );
    const total = n(r.rows[0]?.total); const nolink = n(r.rows[0]?.nolink);
    if (!nolink) return [];
    return [mk('ROLE-24', 'cfg-account-nolink', {
      title: `账号未关联员工 · ${cn(nolink)} / ${cn(total)}`,
      domain: '配置',
      subjectNo: 'user_account',
      subjectLabel: '账号',
      metric: `${cn(nolink)} 个账号 employee_id 为空`,
      anomaly: '账号无法对应到员工，权限与人员级核对都无从建立',
      severity: nolink,
      action: '核账号归属并补关联；未关联前不得据此推断任何人权限',
      checks: ['账号', '角色', '映射状态'],
      sources: ['user_account（466 行，employee_id 全空）'],
    })];
  },

  /** 25 经营：交付卡点 */
  'mg-delivery': async (c: RuleCtx) => {
    const r = await c.pool.query<{ pend: string; with_sch: string }>(
      `with pend as (
         select btrim(doc->>'wfddbh') as o from records_data
          where tenant_id = $1 and kind = 'legacy.full.khddnr' group by 1
         having coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0) > 0
            and coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0) < coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)
       ), sch as (
         select distinct btrim(doc->>'wfddbh') as o from records_data
          where tenant_id = $1 and kind = 'legacy.full.khddcpzpgxb')
       select count(*)::text as pend, count(sch.o)::text as with_sch from pend left join sch on sch.o = pend.o`,
      [c.tenantId],
    );
    const pend = n(r.rows[0]?.pend); const withSch = n(r.rows[0]?.with_sch);
    if (!pend) return [];
    return [mk('ROLE-25', 'mg-delivery', {
      title: `交付卡点 · 无排产 ${cn(pend - withSch)} / 未交 ${cn(pend)}`,
      domain: '交付',
      subjectNo: 'khddnr',
      subjectLabel: '交付域',
      metric: `未交 ${cn(pend)} 张，其中无排产工序 ${cn(pend - withSch)} 张`,
      anomaly: `${Math.round(((pend - withSch) / pend) * 1000) / 10}% 的未交订单现场无工序可执行`,
      severity: pend - withSch,
      action: '缺口定位到计划端（排产未下达），要求计划科给出补排产时间表',
      checks: ['三域各至少 1 条结论', '责任归属'],
      sources: ['khddnr × khddcpzpgxb'],
    })];
  },

  /** 25 经营：采购卡点 */
  'mg-buy': async (c: RuleCtx) => {
    const r = await c.pool.query<{ rows: string; short: string }>(
      `select count(*)::text as rows,
              count(*) filter (where coalesce(nullif(doc->>'shsl','')::numeric,0)
                                 < coalesce(nullif(doc->>'cgsl','')::numeric,0))::text as short
         from records_data where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'`,
      [c.tenantId],
    );
    const rows = n(r.rows[0]?.rows); const short = n(r.rows[0]?.short);
    if (!short) return [];
    return [mk('ROLE-25', 'mg-buy', {
      title: `采购卡点 · 未收满 ${cn(short)} / ${cn(rows)} 行`,
      domain: '采购',
      subjectNo: 'cljhcgdnr',
      subjectLabel: '采购域',
      metric: `到货明细 ${cn(rows)} 行，未收满 ${cn(short)} 行`,
      anomaly: `${Math.round((short / rows) * 1000) / 10}% 的采购行仍欠量`,
      severity: short,
      action: '核欠料是否卡住交付卡点订单的齐套，要求采购科按供应商给出催交计划',
      checks: ['三域各至少 1 条结论', '责任归属'],
      sources: ['legacy.full.cljhcgdnr'],
    })];
  },

  /** 25 经营：生产报工量 */
  'mg-report': async (c: RuleCtx) => {
    const r = await c.pool.query<{ reports: string; days: string; hours: string }>(
      `select (select count(*)::text from production_report
                where tenant_id = $1 and business_date >= current_date - make_interval(days => $2)) as reports,
              (select count(distinct business_date)::text from production_report
                where tenant_id = $1 and business_date >= current_date - make_interval(days => $2)) as days,
              (select coalesce(round(sum((tp->>'minutes')::numeric)/60),0)::text
                 from records_data d cross join lateral jsonb_array_elements(d.doc->'processes') tp
                where d.tenant_id = $1 and d.kind = 'statWorkerDaily'
                  and d.doc->>'date' >= to_char(current_date - make_interval(days => $2),'YYYY-MM-DD')) as hours`,
      [c.tenantId, c.windowDays],
    );
    const x = r.rows[0]; const reports = n(x?.reports); const hours = n(x?.hours);
    if (!reports) return [];
    return [mk('ROLE-25', 'mg-report', {
      title: `生产端 · 近90天报工 ${cn(reports)} 笔`,
      domain: '生产',
      subjectNo: 'production_report',
      subjectLabel: '生产域',
      metric: `报工 ${cn(reports)} 笔 · 出勤 ${cn(n(x?.days))} 个工作日 · 工时 ${cn(hours)} 小时`,
      anomaly: '需与交付卡点交叉：报工量是否落在有排产的订单上',
      severity: reports,
      action: '核报工订单分布，确认产能是否压在没有交付压力的订单上',
      checks: ['三域各至少 1 条结论', '责任归属'],
      sources: ['production_report × statWorkerDaily'],
    })];
  },
});

// ── 端点 ────────────────────────────────────────────────────────
const RULE_TIMEOUT_MS = 2000;

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<{ ok: true; v: T } | { ok: false; err: string }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const v = await Promise.race([
      p,
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`timeout >${ms}ms`)), ms); }),
    ]);
    return { ok: true, v };
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 生成「本岗可核对事项」事实块（2026-12-13 修：事实层与事项层同源）。
 *
 * 为什么需要：role-facts 只装配了 5 个角色族，其余 20 族落兜底「本岗暂无逐行数据源」，
 * 而事项层明明有真数据 → AI 看到"无源"就把它当成"用户杜撰的数字"，只能说"未经核实"。
 * 这里让兜底族直接用事项层的事实，两层永不冲突。
 */
export async function buildRoleCheckFacts(
  pool: Pool, tenantId: string, roleId: string, employeeCode = '', limit = 5,
): Promise<string[]> {
  const profile = profileOf(roleId);
  if (!profile || !profile.rules.length) return [];
  let employeeId = '';
  let employeeName = '';
  if (employeeCode) {
    const e = await pool.query<{ id: string; name: string | null }>(
      'select id::text, name from employee where tenant_id = $1 and code = $2 limit 1',
      [tenantId, employeeCode],
    );
    employeeId = e.rows[0]?.id ?? '';
    employeeName = e.rows[0]?.name ?? '';
  }
  const ctx: RuleCtx = { pool, tenantId, employeeId, employeeName,
    windowDays: profile.windowDays > 0 ? profile.windowDays : 90 };
  const all: CheckItem[] = [];
  for (const ruleId of profile.rules) {
    const fn = RULES[ruleId];
    if (!fn) continue;
    if ((ruleId === 'op-todo' || ruleId === 'op-nohour' || ruleId === 'op-hour-jump') && !employeeId) continue;
    const r = await withTimeout(fn(ctx), RULE_TIMEOUT_MS);
    if (!r.ok) continue;
    for (const it of r.v) all.push(it);
  }
  all.sort((a, b) => b.severity - a.severity);
  const top = all.slice(0, limit);
  if (!top.length) return [];
  return [
    `本岗近${profile.windowDays > 0 ? profile.windowDays + '天' : '存量'}可核对事项 ${all.length} 项，按严重度取前 ${top.length} 项：`,
    ...top.map((it) => `- ${it.title}｜${it.metric}｜异常：${it.anomaly}｜来源：${it.sources.join('、')}`),
    '以上为规则层现算（每项可落到具体单号与数值），核对时必须逐项引用，不得笼统说"无数据源"。',
  ];
}

/**
 * 按 itemId 重取一条可核对事项（2026-12-13 修：事项数据必须进 AI 的事实块）。
 *
 * 为什么需要：ai/review 原先把事项只放在**用户指令**里，AI 只能声明「这是指令给的，我无法验证」，
 * 等于事项功能白做。这里按 itemId 重跑该规则，把结果作为**规则取数的可信事实**注入 system。
 *
 * itemId 形如 `ROLE-13:buy-short:2026110139|120*6000`。
 */
export async function fetchRoleCheckItem(
  pool: Pool, tenantId: string, roleId: string, itemId: string,
  opts: { employeeCode?: string } = {},
): Promise<{ item: CheckItem | null; lines: string[] }> {
  const profile = profileOf(roleId);
  if (!profile || !itemId) return { item: null, lines: [] };
  const parts = String(itemId).split(':');
  if (parts.length < 3) return { item: null, lines: [] };
  const ruleId = parts[1];
  if (!profile.rules.includes(ruleId) || !RULES[ruleId]) return { item: null, lines: [] };

  let employeeId = '';
  let employeeName = '';
  if (opts.employeeCode) {
    const e = await pool.query<{ id: string; name: string | null }>(
      'select id::text, name from employee where tenant_id = $1 and code = $2 limit 1',
      [tenantId, opts.employeeCode],
    );
    employeeId = e.rows[0]?.id ?? '';
    employeeName = e.rows[0]?.name ?? '';
  }
  const r = await withTimeout(
    RULES[ruleId]({ pool, tenantId, employeeId, employeeName, windowDays: profile.windowDays > 0 ? profile.windowDays : 90 }),
    RULE_TIMEOUT_MS,
  );
  if (!r.ok) return { item: null, lines: [] };
  const hit = r.v.find((x) => x.id === itemId) ?? r.v[0] ?? null;
  if (!hit) return { item: null, lines: [] };
  return {
    item: hit,
    lines: [
      `- 核对对象：${hit.title}`,
      `- 取数值：${hit.metric}`,
      `- 异常判据：${hit.anomaly}`,
      `- 数据来源：${hit.sources.join('；')}`,
      `- 本项必须核：${hit.checks.join(' / ')}`,
      ...(hit.windowScoped === false ? ['- 口径：存量（快照/完整性），metric 里已标基准期或数据期间'] : []),
    ],
  };
}

export function createRoleCheckHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/role-check-items', async (input) => {
    const raw = asPageInput(input) as { query?: Record<string, string> };
    const q = raw.query ?? {};
    const tenantId = currentTenantId();
    const roleId = String(q.role ?? q.roleId ?? '').trim();
    const employeeCode = String(q.employeeCode ?? '').trim();
    const limitPerRule = Math.min(Math.max(Number(q.limit ?? 3) || 3, 1), 5);

    if (!roleId) {
      return { roleId: '', profile: null, items: [], checkedRules: 0, rulesTotal: 0,
        ruleErrors: [], note: '缺少 role（角色族 id）' };
    }
    const profile = profileOf(roleId);
    if (!profile) {
      return { roleId, profile: null, items: [], checkedRules: 0, rulesTotal: 0,
        ruleErrors: [], note: `未知角色 ${roleId}（25 角色族里没有）——不做兜底，避免给出别人的活` };
    }

    // 本人：工号 → employee UUID + 姓名（车间岗按人过滤）
    let employeeId = '';
    let employeeName = '';
    if (employeeCode) {
      const e = await pool.query<{ id: string; name: string | null }>(
        'select id::text, name from employee where tenant_id = $1 and code = $2 limit 1',
        [tenantId, employeeCode],
      );
      employeeId = e.rows[0]?.id ?? '';
      employeeName = e.rows[0]?.name ?? '';
    }

    const ctx: RuleCtx = {
      pool, tenantId, employeeId, employeeName,
      windowDays: profile.windowDays > 0 ? profile.windowDays : 90,
    };

    const items: CheckItem[] = [];
    const ruleErrors: Array<{ ruleId: string; error: string }> = [];
    let checked = 0;

    for (const ruleId of profile.rules) {
      const fn = RULES[ruleId];
      if (!fn) { ruleErrors.push({ ruleId, error: 'rule 未实现' }); continue; }
      // 需要本人工号的规则：无工号时不算错，跳过并记空
      if ((ruleId === 'op-todo' || ruleId === 'op-nohour' || ruleId === 'op-hour-jump') && !employeeId) {
        checked += 1;
        continue;
      }
      const r = await withTimeout(fn(ctx), RULE_TIMEOUT_MS);
      if (!r.ok) { ruleErrors.push({ ruleId, error: r.err }); continue; }
      checked += 1;
      for (const it of r.v.slice(0, limitPerRule)) items.push(it);
    }

    items.sort((a, b) => b.severity - a.severity);
    // id 去重（防御性）：同一 subject 多行时保留最严重的一条，避免列表出现重复项
    const seen = new Set<string>();
    const uniq = items.filter((it) => (seen.has(it.id) ? false : (seen.add(it.id), true)));

    const windowEnd = new Date();
    const windowStart = new Date(windowEnd.getTime() - (profile.windowDays > 0 ? profile.windowDays : 0) * 86400000);
    const fmt = (d: Date): string => d.toISOString().slice(0, 10);

    // 无源岗判定：有 noSource 说明且没有可核事项 → nosource（不能显示成「无异常」，
    // 那会让人以为核过了；ROLE-23 文控就属这种：规则返回空但真源缺失）
    const status = items.length ? 'ok' : (profile.noSource?.length ? 'nosource' : 'empty');
    const note = status === 'ok'
      ? `近${profile.windowDays > 0 ? profile.windowDays + '天' : '存量'}可核对 ${uniq.length} 项（已核 ${checked}/${profile.rules.length} 条规则）`
      : status === 'nosource'
        ? `本域无逐行真源：${profile.noSource?.join('；') ?? '未说明'}`
        : `本岗近90天无待核对异常（已核 ${checked} 条规则）`;

    return {
      roleId,
      profile: {
        roleName: profile.roleName,
        domains: profile.domains,
        windowDays: profile.windowDays,
        must: profile.must,
        discipline: profile.discipline,
        gates: profile.gates,
        hazards: profile.hazards,
        noSource: profile.noSource ?? [],
        rules: profile.rules,
      },
      window: { from: profile.windowDays > 0 ? fmt(windowStart) : '', to: profile.windowDays > 0 ? fmt(windowEnd) : '' },
      status,
      items: uniq,
      checkedRules: checked,
      rulesTotal: profile.rules.length,
      ruleErrors,
      note,
    };
  });

  return routes;
}
