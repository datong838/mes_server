/**
 * gap-5pages.page.ts —— 补 5 个「有老库数据但没端点」的页面端点（2026-12-10）
 *
 * 来源：`tasknet/32条双版本路径归属.md` 里「缺后端能力」那 9 条。逐条查后：
 *   ✅ 有真数据、语义清楚，本轮补端点：
 *      page/location-master      ← pubStorePosition 43 库位 + pubStoreCata 2 库房
 *      page/subcontract-journey  ← subcontract_order 2,030（新表；排除 LEGACY_DEFAULT_ 锚点）
 *      page/futures-book         ← cjAlPrice 2,931 天铝价（iDate/topPrice/downPrice）
 *      page/shop-floor           ← work_operation 69,322 现场工序任务
 *      page/reporting            ← produceFinishDetails 307,199 报工（按工序汇总）
 *   ❌ 无数据，不建端点（登记）：sales-fee-settlement（ywfjscs 0 行）、
 *      customer-service / sales-handoff（老库无对应表）、design-states（DEC-1 已判设计页）。
 *
 * 口径纪律：
 *   · 数量/重量一律取原值，不做跨单位相加；
 *   · 新表里的 `LEGACY_DEFAULT_*` 是迁移锚点行，统计与列表都要排除；
 *   · 无源的列返回 null，前端显示 —，不补零。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface GapRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const GAP_5_PAGES: GapRouteDef[] = [
  { path: 'page/location-master', method: 'GET', kind: 'query' },
  { path: 'page/subcontract-journey', method: 'GET', kind: 'query' },
  { path: 'page/futures-book', method: 'GET', kind: 'query' },
  { path: 'page/shop-floor', method: 'GET', kind: 'query' },
  { path: 'page/reporting', method: 'GET', kind: 'query' },
];

export function createGap5Handlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  /* 1) 库位主数据：库房 + 库位（行列起止） */
  routes.set('GET page/location-master', async (input) => {
    const { query } = asPageInput(input);
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kw = (str(query?.keyword) ?? '').trim();
    const tenantId = currentTenantId();

    const stores = await pool.query<{ store: string; n: string }>(
      `select coalesce(doc->>'storeName','') store, count(*)::text n
         from records_data where tenant_id=$1 and kind='legacy.full.pubStorePosition'
        group by 1 order by 2 desc`, [tenantId]);
    const pos = await pool.query<{ store: string; pos: string; sr: string; er: string; sc: string; ec: string }>(
      `select coalesce(doc->>'storeName','') store,
              coalesce(doc->>'positionName','') pos,
              coalesce(doc->>'startRow','') sr, coalesce(doc->>'endRow','') er,
              coalesce(doc->>'startCol','') sc, coalesce(doc->>'endCol','') ec
         from records_data
        where tenant_id=$1 and kind='legacy.full.pubStorePosition'
          ${kw ? "and (coalesce(doc->>'storeName','') ilike $2 or coalesce(doc->>'positionName','') ilike $2)" : ''}
        order by store, pos limit $${kw ? 3 : 2}`,
      kw ? [tenantId, `%${kw}%`, pageSize] : [tenantId, pageSize]);

    return {
      stores: stores.rows.map((r) => ({ storeName: r.store, positionCount: Number(r.n) })),
      items: pos.rows.map((r) => ({
        storeName: r.store, positionName: r.pos,
        rowRange: r.sr || r.er ? `${r.sr || '?'}-${r.er || '?'}` : null,
        colRange: r.sc || r.ec ? `${r.sc || '?'}-${r.ec || '?'}` : null,
      })),
      total: stores.rows.reduce((s, r) => s + Number(r.n), 0),
      note: '库位来自现有数据 pubStorePosition（仓库名 + 库位 + 行列起止）；库房只有 pubStoreCata 2 条，未单独展开。',
    };
  });

  /* 2) 委外旅程：委外单列表 */
  routes.set('GET page/subcontract-journey', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();

    const rows = await pool.query<{
      order_no: string; status: string; qty: string; uom: string; due: string; supplier: string; job_kind: string;
    }>(
      `select s.order_no, coalesce(s.status,'') status,
              coalesce(s.quantity,0)::text qty,
              case when u.code like 'LEGACY_DEFAULT%' then '' else coalesce(u.code,'') end uom,
              coalesce(to_char(s.due_on,'YYYY-MM-DD'),'') due,
              case when bp.code like 'LEGACY_DEFAULT%' then '' else coalesce(bp.name,'') end supplier,
              coalesce(s.job_kind,'') job_kind
         from subcontract_order s
         left join uom u on u.id = s.uom_id and u.tenant_id = s.tenant_id
         left join business_partner bp on bp.id = s.supplier_id and bp.tenant_id = s.tenant_id
        where s.tenant_id=$1 and s.order_no not like 'LEGACY_DEFAULT%'
        order by s.created_at desc nulls last, s.order_no desc
        offset $2 limit $3`, [tenantId, (page - 1) * pageSize, pageSize]);

    const total = await pool.query<{ c: string; qty: string }>(
      `select count(*)::text c, coalesce(sum(quantity),0)::text qty
         from subcontract_order where tenant_id=$1 and order_no not like 'LEGACY_DEFAULT%'`, [tenantId]);

    return {
      items: rows.rows.map((r) => ({
        orderNo: r.order_no, status: r.status, quantity: Number(r.qty),
        uom: r.uom || null, dueOn: r.due || null, supplierName: r.supplier || null, jobKind: r.job_kind || null,
      })),
      total: Number(total.rows[0]?.c ?? 0),
      totalQty: Number(total.rows[0]?.qty ?? 0),
      page, pageSize,
      note: '委外单来自新表 subcontract_order（现有委外单已迁移）。迁移占位行不计入；单位与供应商若为占位值，返回 null，页面显示 —。',
    };
  });

  /* 3) 期货账本：铝价日序列（老库只有价格，没有持仓/成交） */
  routes.set('GET page/futures-book', async (input) => {
    const { query } = asPageInput(input);
    const limit = Math.min(200, num(query?.pageSize, 60));
    const tenantId = currentTenantId();

    const rows = await pool.query<{ d: string; top: string; down: string }>(
      `select coalesce(doc->>'iDate','') d,
              coalesce(doc->>'topPrice','') top,
              coalesce(doc->>'downPrice','') down
         from records_data
        where tenant_id=$1 and kind='legacy.full.cjAlPrice'
          and coalesce(doc->>'iDate','') <> ''
        order by 1 desc limit $2`, [tenantId, limit]);
    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.cjAlPrice'`, [tenantId]);

    return {
      prices: rows.rows.map((r) => ({
        date: r.d,
        topPrice: r.top === '' ? null : Number(r.top),
        downPrice: r.down === '' ? null : Number(r.down),
      })),
      total: Number(cnt.rows[0]?.c ?? 0),
      note: '现有只有铝价日记录（cjAlPrice：日期/上游价/下游价），没有期货成交、持仓与保证金数据；'
        + '页面上的持仓/盈亏列无源，返回 null。',
    };
  });

  /* 4) 现场任务：工单 × 工序 */
  routes.set('GET page/shop-floor', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const status = (str(query?.status) ?? '').trim();
    const tenantId = currentTenantId();

    // 工序名的来源（2026-12-10 查明，不改数据、不改表结构，端点层按确定规则解释）：
    //   work_operation.sequence_no 有两套语义（见 load_911.mjs 坑 94/100）：
    //     · <1000（占 99.8%）= 报工来源 produceFinishDetails 的 gydm + 1 —— 所以 sequence_no-1 就是工序码；
    //       实测 69,202 道里 61,913 直接命中 operation_type.code，另有 7,050 道 sequence_no=1（原码 '00'），
    //       合计 68,963 / 69,202 = 99.65%。
    //     · >=1000 = 排产来源 khddcpzpgxb 的 (ddhc-1)*1000+gyOrder，不能用这条规则，返回 null。
    //   work_operation 的 route_step_id 全部挂在锚点路线上（69,322 道），所以不能靠 route_step 拿工序名。
    const OP_CODE = `case when w.sequence_no is null or w.sequence_no >= 1000 then null
                         when w.sequence_no = 1 then '00'
                         else (w.sequence_no - 1)::text end`;
    const rows = await pool.query<{
      id: string; order_no: string; item: string; seq: string; qty: string; status: string; uom: string;
      op_code: string | null; op_name: string | null;
    }>(
      `select w.id::text id,
              coalesce(po.order_no,'') order_no,
              -- 锚点名不能当业务值展示（实测 27,160 张工单 item 是锚点）：返回空串，前端显示「来源缺失」
              case when i.code like 'LEGACY_DEFAULT%' then '' else coalesce(i.name,'') end item,
              coalesce(w.sequence_no,0)::text seq,
              coalesce(w.planned_qty,0)::text qty,
              coalesce(w.status,'') status,
              case when u.code like 'LEGACY_DEFAULT%' then '' else coalesce(u.code,'') end uom,
              ot.code op_code, ot.name op_name
         from work_operation w
         left join production_order po on po.id = w.production_order_id and po.tenant_id = w.tenant_id
         left join item i on i.id = po.item_id and i.tenant_id = po.tenant_id
         left join uom u on u.id = w.uom_id and u.tenant_id = w.tenant_id
         left join operation_type ot on ot.tenant_id = w.tenant_id and ot.code = ${OP_CODE}
                                       and ot.code not like 'LEGACY_DEFAULT%'
        where w.tenant_id=$1 ${status ? 'and w.status = $4' : ''}
        order by w.sequence_no nulls last, w.id
        offset $2 limit $3`,
      status ? [tenantId, (page - 1) * pageSize, pageSize, status] : [tenantId, (page - 1) * pageSize, pageSize]);

    const agg = await pool.query<{ c: string; bystatus: string }>(
      `select count(*)::text c,
              coalesce(string_agg(distinct coalesce(status,''), ','),'') bystatus
         from work_operation where tenant_id=$1`, [tenantId]);

    return {
      items: rows.rows.map((r) => ({
        id: r.id, orderNo: r.order_no, itemName: r.item, sequenceNo: Number(r.seq),
        plannedQty: Number(r.qty), uom: r.uom || null, status: r.status,
        opCode: r.op_code ?? '', opName: r.op_name ?? '',
      })),
      total: Number(agg.rows[0]?.c ?? 0),
      statuses: (agg.rows[0]?.bystatus ?? '').split(',').filter(Boolean),
      page, pageSize,
      note: '现场任务来自新表 work_operation（工序级：工单 + 工序序号 + 计划量 + 状态）；'
        + '工序名按 sequence_no 还原（<1000 时 sequence_no-1 即工序码，实测覆盖 99.65%），还原不出的留空。'
        + '这不是「班组派工」，派工看 dispatch-commitments。',
    };
  });

  /* 5) 报工：按工序汇总 */
  routes.set('GET page/reporting', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();

    const rows = await pool.query<{ gydm: string; n: string; kg: string; pcs: string; last: string }>(
      `select coalesce(doc->>'gydm','') gydm,
              count(*)::text n,
              coalesce(sum(nullif(doc->>'weight','')::numeric),0)::text kg,
              coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text pcs,
              max(left(coalesce(doc->>'finishDate',''),10)) last
         from records_data
        where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
        group by 1 order by 2 desc offset $2 limit $3`, [tenantId, (page - 1) * pageSize, pageSize]);

    const tot = await pool.query<{ n: string; kg: string; pcs: string }>(
      `select count(*)::text n,
              coalesce(sum(nullif(doc->>'weight','')::numeric),0)::text kg,
              coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text pcs
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'`, [tenantId]);

    // 工序名（pubgyxx 91 行）
    const gys = await pool.query<{ gydm: string; name: string }>(
      `select doc->>'gydm' gydm, coalesce(doc->>'gymc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubgyxx'`, [tenantId]);
    const nameMap = new Map(gys.rows.map((r) => [r.gydm, r.name]));

    return {
      items: rows.rows.map((r) => ({
        processCode: r.gydm,
        processName: nameMap.get(r.gydm) ?? '',
        rows: Number(r.n),
        weightKg: Number(r.kg),
        pieces: Number(r.pcs),
        lastReportedOn: r.last || null,
      })),
      totalRows: Number(tot.rows[0]?.n ?? 0),
      totalWeightKg: Number(tot.rows[0]?.kg ?? 0),
      totalPieces: Number(tot.rows[0]?.pcs ?? 0),
      page, pageSize,
      note: '报工行数/重量/支数按工序汇总；同一批料在多道工序各报一次，**全工序相加会重复计量**，'
        + '要看产量请用材质统计页（按批首日口径）。',
    };
  });

  return routes;
}
