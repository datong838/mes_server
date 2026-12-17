/**
 * calendar-reality.page.ts —— 订单 / 产量 / 材质色质 日历的真数底（2026-12-11 Q82）
 *
 * 页面 /page/order-calendar、/page/production-calendar、/page/material-calendar 共用
 * client/renderer/src/pages/d/calendarVisual/CalendarPage.tsx，数据原来全部由 calendarData.ts 生成：
 *   · `seed(n)=sin(n*12.9898)*43758.5453 取小数` 造 30 天权重
 *   · 按 TARGET={order:18.2, output:39.5, material:46.2} 摊开负荷
 *   · 单号按公式编：XS-2026-{40+(d+i)%30} / MO-2026-{...}
 *   · 客户写死「金鹏门窗 / 恒达铝业」，材质 ['6063','6061','6005']、五色常量
 *
 * 真库实测（2026-12-11，mes_shard_01，租户 1111…）：
 *   · sales_order 31,734（due_on 全有值；2026-11 到期 308 张）；sales_order_line 29,701 行有 ordered_qty，
 *     但 2026-11 到期的 308 张订单本身没有明细行 → 这些日子只能给「到期单数」，不能编吨位
 *   · production_report 290,635（2026-11 报工 9,470 条）+ production_report_line_data 290,531（weight_kg 有值）
 *   · production_order 39,035（planned_weight_kg 有值 7,626 张）；product_spec_revision.alloy_grade 部分有值（6063/AL6063…），
 *     surface_code 全空 → 色质维度无数据
 *   · capacity_revision / resource_capacity_revision / resource_calendar_* / shift_calendar 全 0
 *     → 真库没有日产能标准，本页不判定「超日产能」
 *
 * 端点：
 *   GET page/calendar-reality?axis=order|output|material|color&month=YYYY-MM
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface CalendarRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const CALENDAR_REALITY_PAGES: CalendarRealityRouteDef[] = [
  { path: 'page/calendar-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};
const round1 = (v: number): number => Math.round(v * 10) / 10;

function monthRange(month: string): { start: string; end: string; label: string } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(month || '');
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return null;
  const start = `${m[1]}-${m[2]}-01`;
  const nextY = mo === 12 ? y + 1 : y;
  const nextM = mo === 12 ? 1 : mo + 1;
  const end = `${nextY}-${String(nextM).padStart(2, '0')}-01`;
  return { start, end, label: `${y} 年 ${mo} 月` };
}

export function createCalendarRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/calendar-reality', async (input) => {
    const q = asPageInput(input).query || {};
    const tenantId = currentTenantId();
    const axis = String(q.axis || 'order');
    const month = String(q.month || '2026-11');
    const range = monthRange(month);

    const empty = (unit: string, note: string) => ({
      axis, month, unit, cap: null, capKnown: false,
      cells: Array.from({ length: 30 }, (_, i) => ({ d: i + 1, load: 0, count: 0, switches: 0, items: [] as unknown[] })),
      summary: { total: 0, itemCount: 0, peak: 0 },
      note,
    });

    if (!range) return empty('', '月份参数无效（应为 YYYY-MM）。');

    if (axis === 'order') {
      const agg = await pool.query(
        `select extract(day from so.due_on)::int d, count(*)::int n
           from sales_order so
          where so.tenant_id=$1 and so.due_on >= $2::date and so.due_on < $3::date
          group by 1 order by 1`,
        [tenantId, range.start, range.end],
      );
      const detail = await pool.query(
        `select extract(day from so.due_on)::int d, so.order_no,
                coalesce(bp.name,'客户未标') customer, so.status,
                coalesce((select sum(l.ordered_qty) from sales_order_line l where l.order_id=so.id),0)::text qty
           from sales_order so
           left join business_partner bp on bp.id = so.customer_id
          where so.tenant_id=$1 and so.due_on >= $2::date and so.due_on < $3::date
          order by so.due_on, so.order_no`,
        [tenantId, range.start, range.end],
      );
      const byDay = new Map<number, Record<string, unknown>[]>();
      for (const r of detail.rows as Record<string, unknown>[]) {
        const d = num(r.d);
        const arr = byDay.get(d) ?? [];
        if (arr.length < 5) arr.push({
          no: String(r.order_no ?? ''),
          customer: String(r.customer ?? ''),
          mat: '', color: '',
          qty: String(r.qty ?? '0'),
          state: String(r.status ?? ''),
        });
        byDay.set(d, arr);
      }
      const cells = Array.from({ length: 30 }, (_, i) => {
        const d = i + 1;
        const row = (agg.rows as Record<string, unknown>[]).find((x) => num(x.d) === d);
        return { d, load: num(row?.n), count: num(row?.n), switches: 0, items: byDay.get(d) ?? [] };
      });
      const total = cells.reduce((s, c) => s + c.load, 0);
      return {
        axis, month, unit: '单', cap: null, capKnown: false, cells,
        summary: { total, itemCount: total, peak: Math.max(0, ...cells.map((c) => c.load)) },
        note: `现有数据按 sales_order.due_on 聚合当日到期订单数（本月 ${total} 单）。销售订单行 ordered_qty 只覆盖部分订单，`
          + `明细里的数量是原值合计，不折吨、不补零；现有数据没有日产能标准（capacity_revision 0 行），本页不判定超产能。`,
      };
    }

    if (axis === 'output') {
      const agg = await pool.query(
        `select extract(day from pr.business_date)::int d,
                count(distinct pr.id)::int n,
                coalesce(sum(prl.weight_kg),0)::text kg
           from production_report pr
           join production_report_line_data prl on prl.report_id = pr.id
          where pr.tenant_id=$1 and pr.business_date >= $2::date and pr.business_date < $3::date
          group by 1 order by 1`,
        [tenantId, range.start, range.end],
      );
      const detail = await pool.query(
        `select extract(day from pr.business_date)::int d, pr.report_no,
                coalesce(sum(prl.weight_kg),0)::text kg, coalesce(sum(prl.output_qty),0)::text qty,
                count(*)::int lines
           from production_report pr
           join production_report_line_data prl on prl.report_id = pr.id
          where pr.tenant_id=$1 and pr.business_date >= $2::date and pr.business_date < $3::date
          group by 1, pr.report_no
          order by 1, pr.report_no`,
        [tenantId, range.start, range.end],
      );
      const byDay = new Map<number, Record<string, unknown>[]>();
      for (const r of detail.rows as Record<string, unknown>[]) {
        const d = num(r.d);
        const arr = byDay.get(d) ?? [];
        if (arr.length < 5) arr.push({
          no: String(r.report_no ?? ''),
          customer: `${num(r.lines)} 行`,
          mat: '', color: '',
          qty: (num(r.kg) / 1000).toFixed(1),
          state: '已报工',
        });
        byDay.set(d, arr);
      }
      const cells = Array.from({ length: 30 }, (_, i) => {
        const d = i + 1;
        const row = (agg.rows as Record<string, unknown>[]).find((x) => num(x.d) === d);
        return { d, load: round1(num(row?.kg) / 1000), count: num(row?.n), switches: 0, items: byDay.get(d) ?? [] };
      });
      const total = round1(cells.reduce((s, c) => s + c.load, 0));
      return {
        axis, month, unit: '吨', cap: null, capKnown: false, cells,
        summary: { total, itemCount: cells.reduce((s, c) => s + c.items.length, 0), peak: Math.max(0, ...cells.map((c) => c.load)) },
        note: `现有数据按 production_report.business_date 聚合报工重量（本月 ${total} 吨，来自 production_report_line_data.weight_kg）。`
          + `明细里的 qty 是当日报工单的公斤数折吨；现有数据没有日产能标准，本页不判定超产能。`,
      };
    }

    if (axis === 'material' || axis === 'color') {
      const dim = axis === 'color'
        ? `coalesce(nullif(psr.surface_code,''),'未标色质')`
        : `coalesce(nullif(psr.alloy_grade,''),'未标材质')`;
      const rows = await pool.query(
        `select extract(day from po.due_at)::int d,
                ${dim} AS dim_value,
                coalesce(sum(po.planned_weight_kg),0)::text kg,
                count(*)::int n
           from production_order po
           join product_spec_revision psr on psr.id = po.spec_revision_id
          where po.tenant_id=$1 and po.due_at >= $2::date and po.due_at < $3::date
            and po.planned_weight_kg is not null
          group by 1, 2 order by 1, 3 desc`,
        [tenantId, range.start, range.end],
      );
      const byDay = new Map<number, Record<string, unknown>[]>();
      for (const r of rows.rows as Record<string, unknown>[]) {
        const d = num(r.d);
        const arr = byDay.get(d) ?? [];
        if (arr.length < 8) arr.push({
          no: `${num(r.n)} 单`,
          customer: '',
          mat: axis === 'color' ? '' : String(r.dim_value ?? ''),
          color: axis === 'color' ? String(r.dim_value ?? '') : '',
          qty: (num(r.kg) / 1000).toFixed(1),
          state: '已排产',
        });
        byDay.set(d, arr);
      }
      const cells = Array.from({ length: 30 }, (_, i) => {
        const d = i + 1;
        const items = byDay.get(d) ?? [];
        const kg = (rows.rows as Record<string, unknown>[]).filter((x) => num(x.d) === d)
          .reduce((s, x) => s + num(x.kg), 0);
        return { d, load: round1(kg / 1000), count: items.length, switches: Math.max(0, items.length - 1), items };
      });
      const total = round1(cells.reduce((s, c) => s + c.load, 0));
      return {
        axis, month, unit: '吨', cap: null, capKnown: false, cells,
        summary: { total, itemCount: cells.reduce((s, c) => s + c.items.length, 0), peak: Math.max(0, ...cells.map((c) => c.load)) },
        note: axis === 'color'
          ? '现有数据 product_spec_revision.surface_code 全为空 → 色质维度没有可用数据，本页只显示「未标色质」。'
          : `现有数据按 production_order.due_at + product_spec_revision.alloy_grade 聚合计划重量（本月 ${total} 吨，只含 planned_weight_kg 有值的工单）。`
            + '切换次数按「当日不同材质种类数 − 1」推算，是提示不是排程结论。',
      };
    }

    return empty('', '未知维度（应为 order / output / material / color）。');
  });

  return routes;
}
