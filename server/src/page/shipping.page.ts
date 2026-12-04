/**
 * shipping.page.ts —— 发货台账（销售发货单 · 实际出库）
 *
 * 位置：交付链的「实际出库」环节。订单（khddml）→ 发货单（xsfhdml）→ 拣配批次（xsfhdFlow）
 * → 客户签收。这页回答：哪天发了什么给谁、发了多少、对应哪些订单、是不是退货、
 * 拣了哪些批次（批号 / 库位）。
 *
 * ## 为什么用 xsfhd* 而不是 fhd*
 *
 * 老库有**两套发货单**，单号空间重叠（7,119 / 7,359 同号），新手最容易在这里把数算两遍：
 *
 *   xsfhdml 7,359 单 / 2024-08-03 ~ 2026-11-24 —— **销售发货单（装车粒度）**
 *            带 客户 khdm(7,359/7,359 命中) · 车牌 carno(货拉拉等) · 退货标志 thbs(810 单)
 *   xsfhdnr 31,661 行 —— 明细：wldm 型材 · **fhsl 发货重量(kg)** · **hssl 换算数量(支)** · ddbh 订单号(89%)
 *            （实测：fhsl 29,586/31,661 带小数=重量，hssl 0 行小数=整支；单支重 0.001~63.4kg，均值 0.395kg）
 *   xsfhdFlow 44,176 行 / 7,309 单 —— 拣配批次：ph 批号 · storePosition 库位 · hssl 数量(支)
 *            其中 1,157 单有拣配记录但 ph 全空 → 「有拣配、无批号」，与「无拣配」是两回事
 *
 *   fhdml  20,823 单 —— **订单级发货执行单**：fhdnr.ddbh **100% 有订单号**、sjfhsl 实际发货数
 *            但 carno 全空、shfs 全 01、无批号流转，单数约为 xsfhd 的 3 倍（一车拆多单）
 *
 * 两套覆盖的订单几乎相同（fhdnr 10,233 单 / xsfhdnr 10,109 单，交集 10,109）。
 * 所以：**对外发货凭证看 xsfhd，别把 fhd 的 20,823 当发货单数**——那是拆单后的执行行。
 * 本页只用 xsfhd*，并在 note 里写明这个差别，避免"发货 7,359 还是 20,823"的口径打架。
 *
 * ## 三个必须如实呈现的缺口
 *   ① 退货 810 单 / 2,062 行 / 57,606 支（占发货量 1.0%），客户集中在誉球 413、皇田 226；
 *   ② **1,459 单（20%）整单没有订单号** —— 老库手工发货留下的洞，页面标"未关联订单"，不猜；
 *   ③ 拣配记录缺 50 单（7,309/7,359）；另有 1,157 单有拣配但批号为空 —— 这两类在页面上分开标。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ShippingRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SHIPPING_PAGES: readonly ShippingRouteDef[] = [
  { path: 'page/shipping', method: 'GET', kind: 'query' },
  { path: 'page/shipping/lines', method: 'GET', kind: 'query' },
  { path: 'page/shipping/notices', method: 'GET', kind: 'query' },
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const round2 = (x: number): number => Math.round(x * 100) / 100;

export function createShippingHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/shipping', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const customerCode = (str(query?.customerCode) ?? '').trim();
    const keyword = (str(query?.keyword) ?? '').trim();
    const fromRaw = str(query?.from) ?? '';
    const toRaw = str(query?.to) ?? '';
    const from = DATE_RE.test(fromRaw) ? fromRaw : '';
    const to = DATE_RE.test(toRaw) ? toRaw : '';
    // all / return=退货 / noOrder=整单无订单号 / batchMissing=无拣配批次
    const view = ['return', 'noOrder', 'batchMissing'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';

    /**
     * 单头 × 明细聚合 × 批次聚合。三个 CTE 各自先聚合再 join，
     * 避免"一单多行 × 一单多批"把数量乘起来。
     */
    const base = `
      with h as (
        select doc from records_data
         where tenant_id=$1 and kind='legacy.full.xsfhdml'
      ), n as (
        select doc->>'xsfhdh' h,
               count(*)::text lines,
               coalesce(sum(nullif(doc->>'hssl','')::numeric),0)::text qty,
               coalesce(sum(nullif(doc->>'fhsl','')::numeric),0)::text wt,
               count(distinct nullif(doc->>'ddbh',''))::text orders
          from records_data
         where tenant_id=$1 and kind='legacy.full.xsfhdnr'
         group by 1
      ), f as (
        select doc->>'xsfhdh' h,
               count(distinct nullif(doc->>'ph',''))::text batches,
               count(*)::text flow_rows
          from records_data
         where tenant_id=$1 and kind='legacy.full.xsfhdFlow'
         group by 1
      ), k as (
        select coalesce(doc->>'khdm','') code,
               coalesce(nullif(doc->>'khjc',''), doc->>'khqc','') name
          from records_data
         where tenant_id=$1 and kind='legacy.full.pubkhxx'
      )
      select h.doc->>'xsfhdh' doc_no,
             left(h.doc->>'fhrq',10) ship_date,
             coalesce(h.doc->>'khdm','') customer_code,
             coalesce(k.name,'') customer_name,
             coalesce(h.doc->>'carno','') car_no,
             (h.doc->>'thbs' = '1') is_return,
             coalesce(h.doc->>'bmdm','') dept_code,
             coalesce(h.doc->>'jsrdm','') handler,
             coalesce(n.lines,'0') lines,
             coalesce(n.qty,'0') qty,
             coalesce(n.wt,'0') wt,
             coalesce(n.orders,'0') orders,
             coalesce(f.batches,'0') batches,
             coalesce(f.flow_rows,'0') flow_rows
        from h
        left join n on n.h = h.doc->>'xsfhdh'
        left join f on f.h = h.doc->>'xsfhdh'
        left join k on k.code = h.doc->>'khdm'
       where ($2 = '' or h.doc->>'khdm' = $2)
         and ($3 = '' or left(h.doc->>'fhrq',10) >= $3)
         and ($4 = '' or left(h.doc->>'fhrq',10) <= $4)
         and ($5 = '' or h.doc->>'xsfhdh' ilike $5 or coalesce(k.name,'') ilike $5
              or coalesce(h.doc->>'carno','') ilike $5
              or exists (select 1 from records_data d where d.tenant_id=$1
                          and d.kind='legacy.full.xsfhdnr'
                          and d.doc->>'xsfhdh' = h.doc->>'xsfhdh' and d.doc->>'ddbh' ilike $5))
         and ($6 = 'all'
              or ($6 = 'return' and h.doc->>'thbs' = '1')
              or ($6 = 'noOrder' and coalesce((n.orders)::int,0) = 0)
              or ($6 = 'batchMissing' and coalesce(f.flow_rows,'0')::int = 0))`;

    const params = [
      tenantId,
      customerCode,
      from,
      to,
      keyword ? `%${keyword}%` : '',
      view,
    ];
    const countR = await pool.query<{ c: string }>(
      `select count(*)::text c from (${base}) t`, params);
    const total = Number(countR.rows[0]?.c ?? 0);
    const listR = await pool.query<Record<string, string | boolean>>(
      `${base} order by ship_date desc, doc_no desc limit $7 offset $8`,
      [...params, pageSize, (page - 1) * pageSize]);

    const items = listR.rows.map((r) => {
      const lines = Number(r.lines ?? 0);
      const orders = Number(r.orders ?? 0);
      return {
        docNo: String(r.doc_no ?? ''),
        shipDate: String(r.ship_date ?? ''),
        customerCode: String(r.customer_code ?? ''),
        customerName: String(r.customer_name ?? ''),
        carNo: String(r.car_no ?? ''),
        isReturn: r.is_return === true,
        deptCode: String(r.dept_code ?? ''),
        handler: String(r.handler ?? ''),
        lineCount: lines,
        qty: round2(Number(r.qty ?? 0)),
        weightKg: round2(Number(r.wt ?? 0)),
        orderCount: orders,
        batchCount: Number(r.batches ?? 0),
        hasFlow: Number(r.flow_rows ?? 0) > 0,
        noOrder: lines > 0 && orders === 0,
      };
    });

    // 汇总：同一组筛选条件，不受分页影响
    const sumR = await pool.query<Record<string, string>>(
      `select count(*)::text docs,
              coalesce(sum((t.lines)::int),0)::text lines,
              coalesce(sum((t.qty)::numeric),0)::text qty,
              coalesce(sum((t.wt)::numeric),0)::text wt,
              count(distinct t.customer_code)::text customers,
              count(*) filter (where t.doc_no in (
                select doc->>'xsfhdh' from records_data where tenant_id=$1
                 and kind='legacy.full.xsfhdml' and doc->>'thbs'='1'))::text return_docs,
              count(*) filter (where coalesce((t.orders)::int,0) = 0 and (t.lines)::int > 0)::text no_order_docs,
              count(*) filter (where coalesce((t.flow_rows)::int,0) = 0)::text no_flow_docs,
              count(*) filter (where coalesce((t.flow_rows)::int,0) > 0
                                 and coalesce((t.batches)::int,0) = 0)::text no_ph_docs,
              min(t.ship_date)::text d1, max(t.ship_date)::text d2
         from (${base}) t`, params);

    const monthR = await pool.query<Record<string, string>>(
      `select left(t.ship_date,7) ym, count(*)::text docs,
              coalesce(sum((t.qty)::numeric),0)::text qty, coalesce(sum((t.wt)::numeric),0)::text wt
         from (${base}) t group by 1 order by 1 desc limit 24`, params);

    const custR = await pool.query<Record<string, string>>(
      `select t.customer_code code, max(t.customer_name) name, count(*)::text docs,
              coalesce(sum((t.qty)::numeric),0)::text qty, coalesce(sum((t.wt)::numeric),0)::text wt,
              count(*) filter (where t.doc_no in (
                select doc->>'xsfhdh' from records_data where tenant_id=$1
                 and kind='legacy.full.xsfhdml' and doc->>'thbs'='1'))::text returns
         from (${base}) t group by 1 order by 2 desc`, params);

    // 客户下拉必须稳定：只按"该客户有没有发货"给全集，不随视图/期间收缩，
    // 否则先选期间再选客户时，选项会凭空消失（实测：退货+2026-11 只剩 1 家客户）。
    const optR = await pool.query<{ code: string; name: string }>(
      `select distinct coalesce(h.doc->>'khdm','') code,
              coalesce(nullif(k.doc->>'khjc',''), k.doc->>'khqc','') name
         from records_data h
         left join records_data k
                on k.tenant_id=$1 and k.kind='legacy.full.pubkhxx' and k.doc->>'khdm' = h.doc->>'khdm'
        where h.tenant_id=$1 and h.kind='legacy.full.xsfhdml' and coalesce(h.doc->>'khdm','') <> ''
        order by 2`, [tenantId]);

    const s = sumR.rows[0] ?? {};
    return {
      items,
      total,
      page,
      pageSize,
      summary: {
        documents: Number(s.docs ?? 0),
        lines: Number(s.lines ?? 0),
        customers: Number(s.customers ?? 0),
        qty: round2(Number(s.qty ?? 0)),
        weightKg: round2(Number(s.wt ?? 0)),
        returnDocs: Number(s.return_docs ?? 0),
        noOrderDocs: Number(s.no_order_docs ?? 0),
        noFlowDocs: Number(s.no_flow_docs ?? 0),
        noBatchNoPhDocs: Number(s.no_ph_docs ?? 0),
        dateFrom: String(s.d1 ?? ''),
        dateTo: String(s.d2 ?? ''),
      },
      monthStats: monthR.rows.map((r) => ({
        month: String(r.ym ?? ''),
        documents: Number(r.docs ?? 0),
        qty: round2(Number(r.qty ?? 0)),
        weightKg: round2(Number(r.wt ?? 0)),
      })),
      customerOptions: optR.rows.map((r) => ({ code: r.code, name: r.name })),
      customerStats: custR.rows.map((r) => ({
        code: String(r.code ?? ''),
        name: String(r.name ?? ''),
        documents: Number(r.docs ?? 0),
        qty: round2(Number(r.qty ?? 0)),
        weightKg: round2(Number(r.wt ?? 0)),
        returnDocs: Number(r.returns ?? 0),
      })),
      filters: {
        view,
        customerCode: customerCode || null,
        keyword: keyword || null,
        from: from || null,
        to: to || null,
      },
      note: '用销售发货单 xsfhdml（7,359 单 / 装车粒度，带客户·车牌·退货标志·拣配批次）。'
        + '老库另有一套订单级发货执行单 fhdml/fhdnr（20,823 单，ddbh 100% 有订单号、sjfhsl 实际发货数），'
        + '单号与 xsfhd 重叠 7,119，覆盖订单几乎相同（10,233 vs 10,109，交集 10,109）——'
        + 'fhd 是"一车拆多单"的执行行，**不能拿来当发货单数**。'
        + '数量口径：hssl 是支数（0 行小数）、fhsl 是重量 kg（29,586 行带小数），单支重均值 0.395kg。'
        + '1,459 单（20%）整单没有订单号，是手工发货留下的缺口，页面标"未关联订单"而不做推断。'
        + '拣配两侧都要看：50 单完全没有拣配记录（xsfhdFlow），1,157 单有拣配但批号 ph 为空 —— 后者能追到库位、追不到批号。',
    };
  });

  /**
   * 发货通知（fhdml + fhdnr）—— 设计稿的「通知是许可」层
   *
   * 这里纠正第五轮的一个判断：`fhd*` 不是"多余的重复单"，而是**通知 + 实发的配对**：
   *   `fhdnr.fhsl`   = 通知量（kg，5,678,326）
   *   `fhdnr.sjfhsl` = 实际发运量（kg，5,589,253）
   *   差             = 待发量（89,074 kg，976 行存在未发差异）
   * 而 `xsfhd*` 是装车实发单（带车牌/批号/库位）。
   * 两套单号重叠 7,119 / 20,823 —— 同一批发货在"通知层"和"装车层"各有记录，不是重复计数。
   *
   * 单位注意：fhdnr 两侧都是 kg；xsfhdnr 的 fhsl 也是 kg（hssl 是支数）。
   * 所以「通知 vs 实发」只能在同一层内比（kg 对 kg），跨层对账要先各自汇总成 kg。
   */
  routes.set('GET page/shipping/notices', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const keyword = (str(query?.keyword) ?? '').trim();
    const view = ['pending', 'closed'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';

    const base = `
      with h as (
        select doc from records_data where tenant_id=$1 and kind='legacy.full.fhdml'
      ), n as (
        select doc->>'fhdh' h,
               count(*)::text lines,
               coalesce(sum(nullif(doc->>'fhsl','')::numeric),0)::text notice_qty,
               coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0)::text shipped_qty,
               count(distinct nullif(doc->>'ddbh',''))::text orders
          from records_data where tenant_id=$1 and kind='legacy.full.fhdnr'
         group by 1
      ), k as (
        select coalesce(doc->>'khdm','') code,
               coalesce(nullif(doc->>'khjc',''), doc->>'khqc','') name
          from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'
      )
      select h.doc->>'fhdh' doc_no,
             left(h.doc->>'fhrq',10) ship_date,
             coalesce(h.doc->>'khdm','') customer_code,
             coalesce(k.name,'') customer_name,
             coalesce(n.lines,'0') lines,
             coalesce(n.notice_qty,'0') notice_qty,
             coalesce(n.shipped_qty,'0') shipped_qty,
             coalesce(n.orders,'0') orders,
             coalesce(h.doc->>'fhdzt','') status
        from h
        left join n on n.h = h.doc->>'fhdh'
        left join k on k.code = h.doc->>'khdm'
       where ($2 = '' or h.doc->>'fhdh' ilike $2 or coalesce(k.name,'') ilike $2)
         and ($3 = 'all'
              or ($3 = 'pending' and coalesce(n.notice_qty,'0')::numeric > coalesce(n.shipped_qty,'0')::numeric)
              or ($3 = 'closed' and coalesce(n.notice_qty,'0')::numeric <= coalesce(n.shipped_qty,'0')::numeric))`;

    const params = [tenantId, keyword ? `%${keyword}%` : '', view];
    const countR = await pool.query<{ c: string }>(`select count(*)::text c from (${base}) t`, params);
    const listR = await pool.query<Record<string, string>>(
      `${base} order by ship_date desc, doc_no desc limit $4 offset $5`,
      [...params, pageSize, (page - 1) * pageSize]);

    const sumR = await pool.query<Record<string, string>>(
      `select count(*)::text docs,
              coalesce(sum((t.notice_qty)::numeric),0)::text notice_qty,
              coalesce(sum((t.shipped_qty)::numeric),0)::text shipped_qty,
              count(*) filter (where (t.notice_qty)::numeric > (t.shipped_qty)::numeric)::text pending_docs,
              coalesce(sum(greatest((t.notice_qty)::numeric - (t.shipped_qty)::numeric, 0)),0)::text pending_qty,
              min(t.ship_date)::text d1, max(t.ship_date)::text d2
         from (${base}) t`, params);

    const s = sumR.rows[0] ?? {};
    return {
      items: listR.rows.map((r) => {
        const noticeQty = round2(Number(r.notice_qty ?? 0));
        const shippedQty = round2(Number(r.shipped_qty ?? 0));
        return {
          docNo: String(r.doc_no ?? ''),
          shipDate: String(r.ship_date ?? ''),
          customerCode: String(r.customer_code ?? ''),
          customerName: String(r.customer_name ?? ''),
          lineCount: Number(r.lines ?? 0),
          orderCount: Number(r.orders ?? 0),
          noticeQty,
          shippedQty,
          pendingQty: round2(Math.max(noticeQty - shippedQty, 0)),
          status: String(r.status ?? ''),
        };
      }),
      total: Number(countR.rows[0]?.c ?? 0),
      page, pageSize,
      summary: {
        documents: Number(s.docs ?? 0),
        noticeQty: round2(Number(s.notice_qty ?? 0)),
        shippedQty: round2(Number(s.shipped_qty ?? 0)),
        pendingQty: round2(Number(s.pending_qty ?? 0)),
        pendingDocs: Number(s.pending_docs ?? 0),
        dateFrom: String(s.d1 ?? ''),
        dateTo: String(s.d2 ?? ''),
      },
      filters: { view, keyword: keyword || null },
      note: '发货通知层（fhdml/fhdnr）：通知量 fhsl、实际发运量 sjfhsl，两侧同为 kg，差值即待发量。'
        + '装车实发单是另一套 xsfhd*（带车牌/批号/库位）；两套单号重叠 7,119/20,823，是同一批发货的两个记录层，不是重复单据。',
    };
  });

  routes.set('GET page/shipping/lines', async (input) => {
    const { query } = asPageInput(input);
    const docNo = (str(query?.docNo) ?? '').trim();
    if (!docNo) throw pageFail('INVALID_ARGUMENT', 'docNo 必填', 400);
    const tenantId = currentTenantId();

    const head = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.xsfhdml'
        and doc->>'xsfhdh'=$2 limit 1`, [tenantId, docNo]);
    if (head.rows.length === 0) throw pageFail('NOT_FOUND', `发货单 ${docNo} 不存在`, 404);

    const linesR = await pool.query<{
      wldm: string; color: string; length: string; qty: string; wt: string; ddbh: string;
    }>(
      `select coalesce(doc->>'wldm','') wldm,
              coalesce(doc->>'iColor','') color,
              coalesce(doc->>'iLength','') length,
              coalesce(doc->>'hssl','0') qty,
              coalesce(doc->>'fhsl','0') wt,
              coalesce(doc->>'ddbh','') ddbh
         from records_data
        where tenant_id=$1 and kind='legacy.full.xsfhdnr' and doc->>'xsfhdh'=$2
        order by doc->>'ddbh', doc->>'wldm'`, [tenantId, docNo]);

    // 型材名：wldm 就是 wlmz.wlxh（472 个型材 466 个命中）
    const profR = await pool.query<{ wlxh: string; wlmc: string }>(
      `select ltrim(doc->>'wlxh',':') wlxh, coalesce(doc->>'wlmc','') wlmc
         from records_data where tenant_id=$1 and kind='legacy.full.wlmz'`, [tenantId]);
    const profName = new Map<string, string>();
    for (const p of profR.rows) if (!profName.has(p.wlxh)) profName.set(p.wlxh, p.wlmc);

    const batchR = await pool.query<{
      ph: string; pos: string; qty: string;
    }>(
      `select coalesce(doc->>'ph','') ph, coalesce(doc->>'storePosition','') pos,
              coalesce(doc->>'hssl','0') qty
         from records_data
        where tenant_id=$1 and kind='legacy.full.xsfhdFlow' and doc->>'xsfhdh'=$2
        order by doc->>'ph'`, [tenantId, docNo]);

    const h = head.rows[0].doc;
    return {
      docNo,
      shipDate: String(h.fhrq ?? '').slice(0, 10),
      customerCode: String(h.khdm ?? ''),
      carNo: String(h.carno ?? ''),
      isReturn: String(h.thbs ?? '') === '1',
      deptCode: String(h.bmdm ?? ''),
      handler: String(h.jsrdm ?? ''),
      items: linesR.rows.map((r) => ({
        materialCode: r.wldm,
        materialName: profName.get(r.wldm) ?? '',
        color: r.color,
        length: Number(r.length) || 0,
        qty: round2(Number(r.qty)),
        weightKg: round2(Number(r.wt)),
        orderNo: r.ddbh,
      })),
      batches: batchR.rows.map((r) => ({
        batchNo: r.ph,
        storePosition: r.pos,
        qty: round2(Number(r.qty)),
      })),
      note: batchR.rows.length === 0
        ? '该单没有拣配批次记录（xsfhdFlow 覆盖 7,309/7,359），批号不可追。'
        : '',
    };
  });

  return routes;
}
