/**
 * order-plan.page.ts —— 订单交付结果 + 订单批次排产（T4 收尾，2026-12-02）
 *
 * 覆盖：
 *   OrderOutcomeRepo.fetchPage            page/orderOutcome
 *   OrderBatchPlanningRepo.fetchOrderLines page/orderBatchPlanning/orderLines
 *
 * 真实数据（实测）：
 *   khddnr 19,959 行：wfddbh 100% 有值（11,149 个委外订单号）/ khddbh 16,538 个 /
 *     dhsl 订货数量 100%（>0：19,840） / sjfhsl 实际发货 87.5%（17,465，值域含负数冲销 -73.15）
 *   khddml 11,49 头：wfddbh 与 khddnr 1:1 / jhsj 交期 100% / khdm 客户**代号**（无名称字典）
 *
 * 三条不能含糊的事实：
 *   ① **客户只有代号**：khddml.khdm='03' 是编码，无名称字典 → 按口径显示编码，不编名称。
 *   ② **交付状态是派生值**：老库无状态字段，PENDING/PARTIAL/DELIVERED 按发货数 vs 订货数
 *      推导（delivered<=0→PENDING；>=planned→DELIVERED；否则 PARTIAL），页面与台账标注。
 *   ③ **无交付日期/单位/优先级**：khddnr 无交付日期与单位字段 → deliveredAt=null、unit=''；
 *      排产行 priority 统一 0（老库无优先级概念，页面排序退化为按交期），不编值。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface OrderPlanPageDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const ORDER_PLAN_PAGES: OrderPlanPageDef[] = [
  { path: 'page/orderOutcome', method: 'GET', kind: 'query' },
  { path: 'page/orderBatchPlanning/orderLines', method: 'GET', kind: 'query' },
];

const round2 = (x: number): number => Math.round(x * 100) / 100;

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

/** 交付状态派生：老库无状态字段，按数量推导（delivered<=0 / >=planned / 中间） */
function deriveDeliveryStatus(planned: number, delivered: number): 'PENDING' | 'PARTIAL' | 'DELIVERED' {
  if (delivered <= 0) return 'PENDING';
  if (planned > 0 && delivered >= planned) return 'DELIVERED';
  return 'PARTIAL';
}

/** 只留 YYYY-MM-DD（老库日期形如 '2024-07-23 0:00:00'） */
function datePart(v: string | undefined | null): string {
  const s = String(v ?? '').trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : '';
}

export function createOrderPlanHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  // ── 1) 订单交付结果：khddnr 行 + khddml 头 ───────────────────
  routes.set('GET page/orderOutcome', async (input) => {
    const { query } = asPageInput(input);
    const orderNo = need(query?.orderNo ?? query?.orderNo, 'orderNo');
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    // orderNo 兼容两种口径：委外订单号（wfddbh，如 2024070001）或客户订单号（khddbh）
    // readLegacyPage 只支持 and 过滤，or 语义（wfddbh 或 khddbh）改直查
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr'
          and (doc->>'wfddbh'=$2 or doc->>'khddbh'=$2)
        order by key
        limit $3 offset $4`,
      [currentTenantId(), orderNo, pageSize, (page - 1) * pageSize],
    );
    const totalHit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr'
          and (doc->>'wfddbh'=$2 or doc->>'khddbh'=$2)`,
      [currentTenantId(), orderNo],
    );
    const total = Number(totalHit.rows[0]?.c ?? 0);
    if (total === 0) throw pageFail('ORDER_NOT_FOUND', `订单 ${orderNo} 无订单行`, 404);

    // 头表取客户代号（无名称字典 → 显示编码）
    const head = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.khddml'
          and (doc->>'wfddbh'=$2 or doc->>'khddbh'=$2)
        limit 1`,
      [currentTenantId(), orderNo],
    );
    const customerCode = String(head.rows[0]?.doc?.khdm ?? '');

    let totalPlanned = 0;
    let totalDelivered = 0;
    const items = rows.rows.map(({ key, doc: h }) => {
      const planned = n(h.dhsl);
      const delivered = n(h.sjfhsl);
      totalPlanned += planned;
      totalDelivered += delivered;
      return {
        batchNo: key,
        productCode: String(h.cpdm ?? ''),
        productName: String(h.khcpmc ?? h.khcpdm ?? ''),
        plannedQty: round2(planned),
        deliveredQty: round2(delivered),
        unit: '', // 现有数据没有单位字段，诚实空
        deliveredAt: null, // khddnr 无交付日期字段（发货日期在发货单流，本页不越权拼接）
        status: deriveDeliveryStatus(planned, delivered),
      };
    });
    return {
      items,
      summary: {
        orderNo,
        customerName: customerCode, // 诚实口径：只有客户代号，无名称字典
        totalPlannedQty: round2(totalPlanned),
        totalDeliveredQty: round2(totalDelivered),
        deliveryRate: totalPlanned > 0 ? round2(totalDelivered / totalPlanned) : 0,
        lastDeliveredAt: null,
      },
      page,
      pageSize,
      total,
      note: '交付状态为按发货数推导（现有数据没有状态字段）；客户名为代号（无名称字典）；交付日期现有数据没有来源',
    };
  });

  // ── 2) 订单批次排产行：khddnr(数量) × khddml(交期) ────────────
  routes.set('GET page/orderBatchPlanning/orderLines', async (input) => {
    const { query } = asPageInput(input);
    const sku = str(query?.sku);
    // 2026-12-14（P16 §40）：支持按订单号过滤 —— 订单生命周期页要显示「这张单的明细」。
    // 老库两个业务键并存：wfddbh（系统单号，如 2024082303）/ khddbh（客户单号）。
    const orderNo = (str(query?.orderNo) ?? '').trim();
    const cap = Math.min(2000, Math.max(1, num(query?.limit, 1000)));
    const conds = [`tenant_id=$1`, `kind='legacy.full.khddnr'`,
      `nullif(doc->>'dhsl','') is not null`, `nullif(doc->>'dhsl','')::numeric > 0`];
    const args: unknown[] = [currentTenantId()];
    if (sku) { args.push(sku); conds.push(`doc->>'cpdm'=$${args.length}`); }
    if (orderNo) {
      args.push(orderNo);
      conds.push(`(btrim(coalesce(doc->>'wfddbh',''))=$${args.length} or btrim(coalesce(doc->>'khddbh',''))=$${args.length})`);
    }
    const rows = await pool.query<{ key: string; doc: Record<string, unknown>; jhsj: string | null }>(
      `select r.key, r.doc,
              (select m.doc->>'jhsj' from records_data m
                where m.tenant_id=r.tenant_id and m.kind='legacy.full.khddml'
                  and m.doc->>'wfddbh'=r.doc->>'wfddbh' limit 1) as jhsj
         from records_data r
        where ${conds.join(' and ')}
        order by r.key
        limit $${args.length + 1}`,
      [...args, cap],
    );
    let excludedNoDueDate = 0;
    const items = rows.rows
      .map(({ key, doc, jhsj }) => ({ key, doc, due: datePart(jhsj) }))
      .filter(({ due }) => {
        if (!due) { excludedNoDueDate += 1; return false; }
        return true;
      })
      .map(({ key, doc, due }) => {
        const ordered = round2(n(doc.dhsl));
        const planned = round2(n(doc.jhfhsl));
        const shipped = round2(n(doc.sjfhsl));
        return {
          orderId: key,
          orderNo: String(doc.wfddbh ?? ''),
          customerOrderNo: String(doc.khddbh ?? ''),
          sku: String(doc.cpdm ?? ''),
          quantity: ordered,
          // 2026-12-14：把订单行真实的三个数量都给出来，页面才能做「变更前后对照」
          plannedShipped: planned,
          actualShipped: shipped,
          unshipped: round2(Math.max(0, ordered - shipped)),
          dueDate: due,
          priority: 0, // 现有数据没有优先级概念，统一 0（页面排序退化为按交期）
        };
      });
    return {
      items,
      excludedNoDueDate, // 无交期被诚实排除的行数
      total: items.length,
      note: 'priority 现有数据没有概念统一 0；无交期行已排除并在 excludedNoDueDate 计数',
    };
  });

  return routes;
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}
