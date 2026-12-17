/**
 * route-aliases.page.ts —— 18 条"前端路径与后端已实现能力对不上"的薄包装
 *
 * 这批的共同点：**后端逻辑早就有了，只是前端调的不是那个路径**。
 * 之前的做法是加 `page/xxx` 前缀，或者把复数列名换了个写法。这里统一补上，
 * 内部直接查同一批真实表（不 import 别的 handler，避免耦合，但口径保持完全一致）。
 *
 * 覆盖：
 *   orders                    订单列表（legacy khddml 11,149）
 *   purchase/orders           采购单列表（cljhcgdml 4,069）
 *   materials                 材料主数据（pubclxx 4,926）
 *   finance                   资金概览（hkhl 1,601 + yfkqcye 90）
 *   opening-balance           往来期初（wlkqcye 21）
 *   stock-ledger              库存流水（inventory 模块的 kind 投影）
 *   stocktake / stocktake-variance   盘点（stocktakes 模块投影）
 *   invoice-match             发票匹配（invoice-match 模块投影）
 *   d/page/receiving/list     收货列表（d/page/receiving 同源）
 *   mobile-cash-handoff       资金交接（cash-handoffs 同源）
 *   page/locationMaster/list|create|retire  库位（locations 同源）
 *   page/mobileRepairDraft    移动报修（equipment/repairs 同源）
 *   page/settlement-source    结算来源（settlementSources 同源）
 *   exposure / aluminium-exposure  铝价敞口（cjAlPrice 2,931）
 *   spot-balance              现货余额（按铝价+库存估算，口径写明）
 *   payable/import            应付导入（yfwlztz 77）
 *   output/jobs + output/createJob  产出任务（produceFinishDetails 聚合）
 *   production-executions     生产执行（完工明细按订单×工序）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface AliasRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const ROUTE_ALIAS_PAGES: AliasRouteDef[] = [
  { path: 'orders', method: 'GET', kind: 'query' },
  { path: 'purchase/orders', method: 'GET', kind: 'query' },
  { path: 'purchase/orders/{}/lines', method: 'GET', kind: 'query' },
  { path: 'materials', method: 'GET', kind: 'query' },
  { path: 'finance', method: 'GET', kind: 'query' },
  { path: 'opening-balance', method: 'GET', kind: 'query' },
  { path: 'stock-ledger', method: 'GET', kind: 'query' },
  { path: 'stocktake', method: 'GET', kind: 'query' },
  { path: 'stocktake-variance', method: 'GET', kind: 'query' },
  { path: 'invoice-match', method: 'GET', kind: 'query' },
  { path: 'd/page/receiving/list', method: 'GET', kind: 'query' },
  { path: 'mobile-cash-handoff', method: 'GET', kind: 'query' },
  { path: 'page/locationMaster/list', method: 'GET', kind: 'query' },
  { path: 'page/locationMaster/create', method: 'POST', kind: 'command' },
  { path: 'page/locationMaster/retire', method: 'POST', kind: 'command' },
  { path: 'page/mobileRepairDraft', method: 'GET', kind: 'query' },
  { path: 'page/settlement-source', method: 'GET', kind: 'query' },
  { path: 'exposure', method: 'GET', kind: 'query' },
  { path: 'aluminium-exposure', method: 'GET', kind: 'query' },
  { path: 'spot-balance', method: 'GET', kind: 'query' },
  { path: 'payable/import', method: 'GET', kind: 'query' },
  { path: 'output/jobs', method: 'GET', kind: 'query' },
  { path: 'output/createJob', method: 'POST', kind: 'command' },
  { path: 'production-executions', method: 'GET', kind: 'query' },
];

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

function bodyOf(input: unknown): Record<string, unknown> {
  const b = (input as { body?: unknown })?.body;
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

/** 路径参数：/purchase/orders/{cgdh}/lines 里 {} 段落在 params['0'] */
function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> })?.params ?? {};
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

export function createRouteAliasHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 订单列表 ──────────────────────────────────────────────
  routes.set('GET orders', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'khddml',
      keyword: { fields: ['wfddbh', 'khddbh', 'khdm'], value: str(query?.keyword) },
      orderBy: { field: 'dhsj', dir: 'desc' },
      page, pageSize,
    });
    const tenantId = currentTenantId();
    const lines = await pool.query<{ wfddbh: string; qty: string; shipped: string }>(
      `select btrim(coalesce(doc->>'wfddbh','')) wfddbh,
              coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)::text qty,
              coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0)::text shipped
         from records_data where tenant_id=$1 and kind='legacy.full.khddnr' group by 1`, [tenantId]);
    const lineMap = new Map(lines.rows.map((l) => [l.wfddbh, l]));
    const items = r.items.map((o) => {
      const no = String(o.wfddbh ?? '').trim();
      const l = lineMap.get(no);
      return {
        id: no,
        orderNo: no,
        customerOrderNo: String(o.khddbh ?? ''),
        customerCode: String(o.khdm ?? ''),
        statusRaw: String(o.zt ?? ''),
        orderedOn: String(o.dhsj ?? ''),
        dueOn: String(o.jhsj ?? ''),
        orderedQty: round2(n(l?.qty)),
        shippedQty: round2(n(l?.shipped)),
        remainQty: round2(n(l?.qty) - n(l?.shipped)),
      };
    });
    return { items, total: r.total, page, pageSize };
  });

  // ── 采购单列表（评审口径）─────────────────────────────────
  // 三个口径事实（2026-12-04 实测，页面据此说话）：
  //   ① cljhcgdml.cgzje 3,391/4,069 张是 0（83%）；有值的 678 张合计 1,399.99 万，可信。
  //   ② 明细行「数量×单价」不能跨行加总：cgxj 单位不统一（p50=1、p99=20,740、max=1,150,000），
  //      直接 sum 会得出 44.28 亿，比单头合计大 3,164 倍，是假数。
  //   ③ 所以本接口只给「单头金额合计」，行金额仅在明细里按行显示，不做全局汇总。
  const purchaseOrders = async (input: unknown) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword)?.trim() ?? '';
    // 评审筛选：zero-head=单头金额缺失 / zero-price=有行无单价 / not-received=有行未收货
    const view = ['zero-head', 'zero-price', 'not-received'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';
    const tenantId = currentTenantId();
    const kw = keyword ? `%${keyword}%` : null;

    const base = `
      with head as (
        select btrim(coalesce(doc->>'cgdh','')) no,
               coalesce(doc->>'zdrq','') ordered_on,
               coalesce(doc->>'zdr','') created_by,
               coalesce(doc->>'cgzt','') status_raw,
               coalesce(nullif(doc->>'cgzje','')::numeric,0) head_amount
          from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdml'
      ), agg as (
        select btrim(coalesce(doc->>'cgdh','')) no,
               count(*)::int line_cnt,
               count(*) filter (where coalesce(nullif(doc->>'cgxj','')::numeric,0)=0)::int zero_price,
               count(*) filter (where coalesce(nullif(doc->>'shsl','')::numeric,0)=0)::int not_received,
               max(left(coalesce(doc->>'cgqx',''),10)) last_due
          from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
         group by 1
      ), j as (
        select h.*, coalesce(a.line_cnt,0) line_cnt, coalesce(a.zero_price,0) zero_price,
               coalesce(a.not_received,0) not_received, coalesce(a.last_due,'') last_due
          from head h left join agg a on a.no = h.no
      )`;

    const where = `where ($2::text is null or j.no ilike $2::text or j.created_by ilike $2::text)
        and ( $3::text = 'all'
           or ($3::text = 'zero-head'    and j.head_amount = 0)
           or ($3::text = 'zero-price'   and j.zero_price > 0)
           or ($3::text = 'not-received' and j.not_received > 0) )`;

    const rows = await pool.query<Record<string, string>>(
      `${base} select * from j ${where} order by j.no desc limit $4 offset $5`,
      [tenantId, kw, view, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ c: string }>(
      `${base} select count(*)::text c from j ${where}`, [tenantId, kw, view]);
    const sumR = await pool.query<{ orders: string; zero_head: string; head_total: string; head_filled: string;
      zero_price: string; not_received: string; line_cnt: string }>(
      `select count(*)::text orders,
              count(*) filter (where coalesce(nullif(doc->>'cgzje','')::numeric,0)=0)::text zero_head,
              count(*) filter (where coalesce(nullif(doc->>'cgzje','')::numeric,0)>0)::text head_filled,
              coalesce(sum(nullif(doc->>'cgzje','')::numeric),0)::text head_total
         from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdml'`, [tenantId]);
    const lineSumR = await pool.query<{ zero_price: string; not_received: string; lines: string }>(
      `select count(*)::text lines,
              count(*) filter (where coalesce(nullif(doc->>'cgxj','')::numeric,0)=0)::text zero_price,
              count(*) filter (where coalesce(nullif(doc->>'shsl','')::numeric,0)=0)::text not_received
         from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'`, [tenantId]);
    const sm = sumR.rows[0];
    const lm = lineSumR.rows[0];

    return {
      items: rows.rows.map((o) => ({
        id: o.no,
        orderNo: o.no,
        statusRaw: o.status_raw,
        orderedOn: (o.ordered_on ?? '').slice(0, 10),
        headAmount: round2(Number(o.head_amount ?? 0)),
        lineCount: Number(o.line_cnt ?? 0),
        zeroPriceLines: Number(o.zero_price ?? 0),
        notReceivedLines: Number(o.not_received ?? 0),
        lastDueDate: o.last_due ?? '',
        createdBy: o.created_by,
      })),
      total: Number(totalR.rows[0]?.c ?? 0), page, pageSize,
      summary: {
        orders: Number(sm?.orders ?? 0),
        zeroHeadOrders: Number(sm?.zero_head ?? 0),
        headFilledOrders: Number(sm?.head_filled ?? 0),
        headAmountTotal: round2(Number(sm?.head_total ?? 0)),
        lineCount: Number(lm?.lines ?? 0),
        zeroPriceLines: Number(lm?.zero_price ?? 0),
        notReceivedLines: Number(lm?.not_received ?? 0),
      },
      filters: { view, keyword: keyword || null },
      note: '单头 cgzje 83% 为 0；金额只认单头（有值的 678 张合计 1,399.99 万）。'
        + '明细行 cgxj 单位不统一（中位 1、最大 115 万），行金额不能跨行加总，故不给行金额合计。',
    };
  };
  routes.set('GET purchase/orders', purchaseOrders);

  routes.set('GET purchase/orders/{}/lines', async (input) => {
    const cgdh = (paramsOf(input)['0'] ?? '').trim();
    if (!cgdh) throw pageFail('MISSING_ORDER_NO', '采购单号必填', 400);
    const tenantId = currentTenantId();
    const head = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdml'
          and btrim(doc->>'cgdh')=$2 limit 1`, [tenantId, cgdh]);
    if (!head.rowCount) throw pageFail('NOT_FOUND', `采购单 ${cgdh} 不存在`, 404);
    const lines = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
          and btrim(doc->>'cgdh')=$2 order by coalesce(doc->>'cx','0')::int`, [tenantId, cgdh]);
    const items = lines.rows.map((r) => {
      const d = r.doc;
      const qty = n(d.cgsl);
      const price = n(d.cgxj);
      const received = n(d.shsl);
      return {
        lineNo: String(d.cx ?? ''),
        materialCode: String(d.cldm ?? ''),
        spec: String(d.wlgg ?? ''),
        quantity: round2(qty),
        unitPrice: round2(price),
        amount: round2(qty * price),
        demandDate: String(d.cgqx ?? '').slice(0, 10),
        receivedQty: round2(received),
        receiveRate: qty > 0 ? round2((received / qty) * 100) : 0,
        statusRaw: String(d.cgzt ?? ''),
        remark: String(d.bz ?? ''),
      };
    });
    const h = head.rows[0].doc;
    return {
      orderNo: cgdh,
      orderedOn: String(h.zdrq ?? '').slice(0, 10),
      createdBy: String(h.zdr ?? ''),
      statusRaw: String(h.cgzt ?? ''),
      headAmount: round2(n(h.cgzje)),
      lineAmount: round2(items.reduce((s, x) => s + x.amount, 0)),
      items,
      total: items.length,
      note: 'headAmount 是现有数据单头 cgzje（常为 0），lineAmount 是行「数量×单价」汇总。',
    };
  });

  // ── 材料主数据（薄包装 master/material）───────────────────
  routes.set('GET materials', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'pubclxx',
      filters: [{ field: 'cllb', value: str(query?.categoryCode) }],
      allowedFields: ['cllb', 'cldm'] as const,
      keyword: { fields: ['cldm', 'clmc', 'gg'], value: str(query?.keyword) },
      orderBy: { field: 'cldm' },
      page, pageSize,
    });
    return {
      items: r.items.map((m) => ({
        id: String(m.cldm ?? ''),
        materialCode: String(m.cldm ?? ''),
        materialName: String(m.clmc ?? ''),
        spec: String(m.gg ?? ''),
        categoryCode: String(m.cllb ?? ''),
        unit: String(m.jldw ?? ''),
        weightUnit: String(m.hsdw ?? ''),
        alloy: String(m.scdm ?? ''),
        stopped: String(m.stopFlag ?? '') === '1',
      })),
      total: r.total, page, pageSize,
    };
  });

  // ── 资金概览 ──────────────────────────────────────────────
  routes.set('GET finance', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const period = str(query?.period) ?? new Date().toISOString().slice(0, 7);
    const flow = await pool.query<{ dir: string; amt: string; cnt: string }>(
      `select case when doc->>'accType'='1' then 'receive' else 'pay' end dir,
              coalesce(sum(nullif(doc->>'je','')::numeric),0)::text amt, count(*)::text cnt
         from records_data where tenant_id=$1 and kind='legacy.full.hkhl'
          and left(coalesce(doc->>'fsrq',''),7)=$2 group by 1`, [tenantId, period]);
    const open = await pool.query<{ s: string }>(
      `select coalesce(sum(nullif(doc->>'zmye','')::numeric),0)::text s from records_data
        where tenant_id=$1 and kind='legacy.full.yfkqcye'`, [tenantId]);
    const byDir = new Map(flow.rows.map((x) => [x.dir, { amt: Number(x.amt), cnt: Number(x.cnt) }]));
    return {
      period,
      receive: round2(byDir.get('receive')?.amt ?? 0),
      pay: round2(byDir.get('pay')?.amt ?? 0),
      receiveCount: byDir.get('receive')?.cnt ?? 0,
      payCount: byDir.get('pay')?.cnt ?? 0,
      openingPayable: round2(Number(open.rows[0]?.s ?? 0)),
      netCash: round2((byDir.get('receive')?.amt ?? 0) - (byDir.get('pay')?.amt ?? 0)),
      source: ['legacy.full.hkhl', 'legacy.full.yfkqcye'],
    };
  });

  // ── 往来期初（wlkqcye）────────────────────────────────────
  routes.set('GET opening-balance', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'wlkqcye',
      keyword: { fields: ['khdm'], value: str(query?.keyword) },
      orderBy: { field: 'khdm' },
      page, pageSize,
    });
    return {
      items: r.items.map((x) => ({
        id: `${String(x.khdm ?? '')}:${String(x.wllx ?? '')}`,
        customerCode: String(x.khdm ?? ''),
        materialType: String(x.wllx ?? ''),
        openingBalance: round2(n(x.zmye)),
        unsettledBalance: round2(n(x.wjsye)),
        exchangeRate: n(x.hl, 1),
      })),
      total: r.total, page, pageSize,
    };
  });

  // ── 库存流水 / 盘点 / 发票匹配（薄包装已有 kind）────────────
  const projectKind = async (
    input: unknown,
    kind: string,
    mapper: (doc: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', 'kind=$2'];
    const args: unknown[] = [tenantId, kind];
    const total = await pool.query<{ c: string }>(`select count(*)::text c from records_data where ${where.join(' and ')}`, args);
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where ${where.join(' and ')} order by updated_at desc
        limit $3 offset $4`, [tenantId, kind, pageSize, (page - 1) * pageSize]);
    return {
      items: rows.rows.map((r) => ({ id: r.key, ...mapper(r.doc as Record<string, unknown>) })),
      total: Number(total.rows[0]?.c ?? 0), page, pageSize,
    };
  };

  routes.set('GET stock-ledger', async (input) =>
    projectKind(input, 'inventoryMovement', (d) => ({
      movementId: String(d.movementId ?? ''),
      sku: String(d.sku ?? ''),
      quantity: n(d.quantity),
      reason: String(d.reason ?? ''),
      occurredAt: String(d.occurredAt ?? d.at ?? ''),
      reversed: d.reversed === true,
    })));

  routes.set('GET stocktake', async (input) =>
    projectKind(input, 'stocktake', (d) => ({
      stocktakeNo: String(d.stocktakeNo ?? ''),
      departmentCode: String(d.departmentCode ?? ''),
      status: String(d.status ?? ''),
      postedAt: d.postedAt ?? null,
      lineCount: Array.isArray(d.lines) ? (d.lines as unknown[]).length : 0,
    })));

  routes.set('GET stocktake-variance', async (input) => {
    const r = await projectKind(input, 'stocktake', (d) => {
      const lines = Array.isArray(d.lines) ? (d.lines as Array<Record<string, unknown>>) : [];
      const varianceLines = lines.filter((l) => n(l.difference) !== 0);
      return {
        stocktakeNo: String(d.stocktakeNo ?? ''),
        status: String(d.status ?? ''),
        lineCount: lines.length,
        varianceCount: varianceLines.length,
        varianceQty: round2(varianceLines.reduce((s, l) => s + n(l.difference), 0)),
        lines: varianceLines.map((l) => ({
          sku: String(l.sku ?? ''),
          bookQty: n(l.bookQty),
          countedQty: n(l.countedQty),
          difference: n(l.difference),
        })),
      };
    }) as { items: Array<Record<string, unknown>>; total: number; page: number; pageSize: number };
    return r;
  });

  routes.set('GET invoice-match', async (input) =>
    projectKind(input, 'invoiceMatch', (d) => ({
      invoiceNo: String(d.invoiceNo ?? ''),
      settlementNo: String(d.settlementNo ?? ''),
      invoiceAmount: n(d.invoiceAmount),
      settlementAmount: n(d.settlementAmount),
      difference: round2(n(d.invoiceAmount) - n(d.settlementAmount)),
      status: String(d.status ?? ''),
    })));

  // ── 收货列表（与 d/page/receiving 同源，只是路径不同）───────
  routes.set('GET d/page/receiving/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const r = await pool.query<{ ph: string; bmdm: string; cnt: string; qty: string; last: string }>(
      `select coalesce(doc->>'ph','') ph, coalesce(doc->>'bmdm','') bmdm,
              count(*)::text cnt, coalesce(sum(nullif(doc->>'sjkcsl','')::numeric),0)::text qty,
              max(coalesce(doc->>'rkrq','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.clpdbnr'
          ${kw ? "and (coalesce(doc->>'ph','') ilike $2 or coalesce(doc->>'cldm','') ilike $2)" : ''}
        group by 1,2 order by 5 desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from (select 1 from records_data where tenant_id=$1 and kind='legacy.full.clpdbnr'
         group by coalesce(doc->>'ph',''), coalesce(doc->>'bmdm','')) t`, [tenantId]);
    return {
      items: r.rows.map((x) => ({
        orderNo: x.ph || `${x.ph}#${x.bmdm}`,
        batchNo: x.ph,
        departmentCode: x.bmdm,
        lineCount: Number(x.cnt),
        quantity: round2(Number(x.qty)),
        receivedAt: x.last,
      })),
      total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
    };
  });

  // ── 资金交接（与 cash-handoffs 同源）──────────────────────
  routes.set('GET mobile-cash-handoff', async (input) =>
    projectKind(input, 'cashHandoff', (d) => ({
      requestId: String(d.requestId ?? ''),
      amount: n(d.amount),
      direction: String(d.direction ?? ''),
      status: String(d.status ?? ''),
      occurredOn: String(d.occurredOn ?? d.createdAt ?? ''),
    })));

  // ── 库位（与 locations 同源）─────────────────────────────
  routes.set('GET page/locationMaster/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    // 老库位表 43 行（pubStorePosition），新库位实体 kind=location 叠加
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'pubStorePosition',
      keyword: { fields: ['storeName', 'positionName'], value: str(query?.keyword) },
      orderBy: { field: 'storeName' },
      page, pageSize,
    });
    const store = storeOf();
    const ours = await store.list<Record<string, unknown>>('location', { limit: 2000 });
    const ovMap = new Map(ours.map((o) => [String((o.doc as { code?: string }).code ?? o.key), o.doc]));
    return {
      items: r.items.map((x) => {
        const code = String(x.positionName ?? x._key ?? '');
        const ov = ovMap.get(code) as { name?: string; enabled?: boolean; retired?: boolean } | undefined;
        return {
          id: code,
          code,
          name: ov?.name ?? String(x.positionName ?? ''),
          storeName: String(x.storeName ?? ''),
          startRow: n(x.startRow),
          endRow: n(x.endRow),
          startCol: n(x.startCol),
          endCol: n(x.endCol),
          enabled: ov ? ov.enabled !== false && ov.retired !== true : true,
          source: ov ? 'overlay' : 'legacy',
        };
      }),
      total: r.total, page, pageSize,
    };
  });

  routes.set('POST page/locationMaster/create', async (input) => {
    const b = bodyOf(input);
    const code = need(str(b.code), 'code');
    const name = need(str(b.name), 'name');
    const store = storeOf();
    if (await store.has('location', code)) {
      throw pageFail('ALREADY_EXISTS', `库位 ${code} 已存在`, 409);
    }
    const doc = {
      code, name,
      storeName: str(b.storeName) ?? '',
      startRow: n(b.startRow), endRow: n(b.endRow),
      startCol: n(b.startCol), endCol: n(b.endCol),
      enabled: true,
      createdAt: new Date().toISOString(), createdBy: currentTenantId(), version: '1',
    };
    await store.insert('location', code, doc);
    return { id: code, ...doc };
  });

  routes.set('POST page/locationMaster/retire', async (input) => {
    const b = bodyOf(input);
    const code = need(str(b.code), 'code');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>('location', code);
    if (!cur) throw pageFail('NOT_FOUND', `库位 ${code} 不存在（未新建过则无法停用）`, 404);
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const up = await store.patch<Record<string, unknown>>('location', code, String(cur.doc.version ?? 1), (d) => ({
      ...d, retired: true, enabled: false, retiredAt: new Date().toISOString(), version: next,
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { id: code, retired: true, version: Number(next) };
  });

  // ── 移动报修（与 equipment/repairs 同源）─────────────────
  routes.set('GET page/mobileRepairDraft', async (input) =>
    projectKind(input, 'equipmentRepair', (d) => ({
      sbbh: String(d.sbbh ?? ''),
      reporter: String(d.reporter ?? ''),
      faultDesc: String(d.faultDesc ?? ''),
      urgency: String(d.urgency ?? 'normal'),
      status: String(d.status ?? ''),
      occurAt: String(d.occurAt ?? ''),
    })));

  // ── 结算来源（xsjsdnr → 发货单）─────────────────────────
  routes.set('GET page/settlement-source', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const jsdh = str(query?.jsdh);
    const where: string[] = ['tenant_id=$1', "kind='legacy.full.xsjsdnr'"];
    const args: unknown[] = [tenantId];
    if (jsdh) { args.push(jsdh); where.push(`btrim(doc->>'jsdh')=$${args.length}`); }
    const rows = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where ${where.join(' and ')}
        order by doc->>'jsdh' limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where ${where.join(' and ')}`, args);
    return {
      items: rows.rows.map((r, i) => ({
        id: `${String(r.doc.jsdh ?? '')}-${String(r.doc.cx ?? i + 1)}`,
        settlementNo: String(r.doc.jsdh ?? ''),
        shipmentNo: String(r.doc.xsfhdh ?? ''),
        quantity: round2(n(r.doc.sl)),
        amount: round2(n(r.doc.amount)),
      })),
      total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
    };
  });

  // ── 铝价敞口（cjAlPrice 2,931）──────────────────────────
  const aluminium = async (input: unknown) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'cjAlPrice',
      orderBy: { field: 'iDate', dir: 'desc' },
      page, pageSize,
    });
    // 持仓量：老库无期货持仓表（futureDetails 0 行）→ positionTons 恒 0 并标注
    const items = r.items.map((p) => ({
      id: String(p.iDate ?? ''),
      symbol: 'AL',
      tradeDate: String(p.iDate ?? ''),
      spotPrice: n(p.downPrice),
      futuresPrice: n(p.topPrice),
      basis: round2(n(p.topPrice) - n(p.downPrice)),
      positionTons: 0,
      platform: String(p.pricePlatForm ?? ''),
    }));
    const high = items.filter((x) => x.basis > 30).length;
    return {
      items,
      total: r.total, page, pageSize,
      summary: {
        totalExposure: 0,
        highCount: high,
        mediumCount: items.filter((x) => x.basis > 10 && x.basis <= 30).length,
        lowCount: items.filter((x) => x.basis <= 10).length,
        maxAbsExposure: items.length ? Math.max(...items.map((x) => Math.abs(x.basis))) : 0,
        positionMissing: true,
      },
      note: '现有数据 futureDetails/futureReport 均 0 行，无持仓数据；exposure 按 top-down 价差体现，positionTons 恒 0',
    };
  };
  routes.set('GET exposure', aluminium);
  routes.set('GET aluminium-exposure', aluminium);

  // ── 现货余额（库存量 × 最新铝价）────────────────────────
  routes.set('GET spot-balance', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const price = await pool.query<{ p: string; d: string }>(
      `select coalesce(nullif(doc->>'downPrice','')::numeric,0)::text p, coalesce(doc->>'iDate','') d
         from records_data where tenant_id=$1 and kind='legacy.full.cjAlPrice'
        order by doc->>'iDate' desc limit 1`, [tenantId]);
    const latestPrice = Number(price.rows[0]?.p ?? 0);
    const r = await pool.query<{ sku: string; qty: string }>(
      `select coalesce(doc->>'wlxh','') sku, coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text qty
         from records_data where tenant_id=$1 and kind='legacy.full.wlGyStore'
         ${str(query?.sku) ? "and doc->>'wlxh'=$2" : ''}
        group by 1 order by abs(coalesce(sum(nullif(doc->>'quantity','')::numeric),0)) desc
        limit $${str(query?.sku) ? 3 : 2} offset $${str(query?.sku) ? 4 : 3}`,
      str(query?.sku) ? [tenantId, str(query?.sku), pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    // ── 四列自动派生（2026-12-09 DEV-2，用户决策②：自动派生，不建人工维护表）──
    // 仅取产品代码维度（XD- 开头）的品种；物料代码维度的采购/出库与结存不同体系，不参与。
    // 1) 在途 = 采购订单明细(cgsl − shsl) 未到货部分
    const transit = await pool.query<{ sku: string; q: string }>(
      `select doc->>'cldm' sku,
              sum(coalesce(nullif(doc->>'cgsl','')::numeric,0) - coalesce(nullif(doc->>'shsl','')::numeric,0))::text q
         from records_data
        where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
          and coalesce(doc->>'cldm','') like 'XD-%'
        group by 1`, [tenantId]);
    const transitMap = new Map(transit.rows.map((x) => [x.sku, round2(Number(x.q))]));

    // 2) 在外（外发未回）：**暂不可算**，如实返回 null。
    //    实测两表 iQuantity 口径不一致，不能相减：
    //      全库 outDoCk(外发) 3,972,190 / outDoRk(回厂) 5,199,917 —— 回厂总量反而大于外发；
    //      按 djbh 配对后同单对比：648 vs 6630、1141 vs 84、2667 vs 2642，差异达数量级。
    //    口径未确认前不估算（不拿负数或差额冒充「在外」）。

    // 材质：产品代码 → 合金牌号（khddnr.clcz，实测 XD-33-0006 → 6063）
    const matRows = await pool.query<{ sku: string; mat: string }>(
      `select coalesce(doc->>'cpdm','') sku, min(coalesce(nullif(doc->>'clcz',''),'')) mat
         from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr' and coalesce(doc->>'cpdm','') like 'XD-%'
        group by 1`, [tenantId]);
    const matMap = new Map(matRows.rows.map((x) => [x.sku, x.mat]));

    // 3) 未产需棒：未产需求折棒量依赖单支重，单支重表空 → null（不编）
    // 4) 安全库存推荐值：需产品维度出库消耗；实测出库表 clckdnr 全部是物料代码（0 行为 XD-），
    //    与结存（产品代码）不同体系 → 无法计算，返回 null，不用估算值冒充。

    const items = r.rows.map((x) => {
      const qty = round2(Number(x.qty));
      // 现货估值 = 在制结存(kg) / 1000 × 当日铝价(元/吨)
      const value = round2((qty / 1000) * latestPrice);
      const sku = String(x.sku ?? '').replace(/^:/, '');
      return {
        symbol: sku,
        currency: 'CNY',
        available: qty,
        frozen: 0,
        total: qty,
        /** 在途 = 采购已下未到（cgsl − shsl）；无采购记录返回 0 */
        inTransit: transitMap.get(sku) ?? 0,
        /** 材质（合金牌号），取不到为空串 → 页面显示 — */
        material: matMap.get(sku) || '',
        /** 在外：外发/回厂口径不一致，暂不可算 */
        outsourced: null as number | null,
        /** 未产需棒：单支重未建档，暂不可算 */
        pendingBars: null as number | null,
        /** 安全库存：出库与结存编码体系不同，产品维度算不出 */
        safetyStock: null as number | null,
        safetyStockBasis: null as string | null,
        estimatedValue: value,
        priceDate: String(price.rows[0]?.d ?? ''),
        updatedAt: '',
      };
    });
    return {
      items,
      summary: {
        totalAvailable: round2(items.reduce((s, x) => s + x.available, 0)),
        totalFrozen: 0,
        totalBalance: round2(items.reduce((s, x) => s + x.total, 0)),
        currencyCount: 1,
        latestAlPrice: latestPrice,
      },
      page, pageSize,
      note: 'frozen 恒 0：现有数据没有冻结/占用字段；估值 = 结存kg/1000 × 当日铝价',
    };
  });

  // ── 应付导入（yfwlztz 77 行）────────────────────────────
  routes.set('GET payable/import', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'yfwlztz',
      keyword: { fields: ['khdm', 'djid', 'bz'], value: str(query?.keyword) },
      orderBy: { field: 'zdrq', dir: 'desc' },
      page, pageSize,
    });
    return {
      items: r.items.map((x) => ({
        id: String(x._key ?? ''),
        customerCode: String(x.khdm ?? ''),
        materialType: String(x.wllx ?? ''),
        amount: round2(n(x.je)),
        invoicedAmount: round2(n(x.kpje)),
        reasonCodeRaw: String(x.yy ?? ''),
        documentNo: String(x.djid ?? ''),
        madeOn: String(x.zdrq ?? ''),
        remark: String(x.bz ?? ''),
        importable: true,
      })),
      total: r.total, page, pageSize,
      note: 'yfwlztz 77 行原样可导；reasonCodeRaw 值域无字典',
    };
  });

  // ── 产出任务（produceFinishDetails 聚合）────────────────
  routes.set('GET output/jobs', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const r = await pool.query<{ work_day: string; cnt: string; kg: string; pcs: string; people: string }>(
      `select left(coalesce(doc->>'finishDate',''),10) as work_day, count(*)::text cnt,
              coalesce(sum(nullif(doc->>'weight','')::numeric),0)::text kg,
              coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text pcs,
              count(distinct coalesce(doc->>'makePerson',''))::text people
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          ${kw ? "and (coalesce(doc->>'pmno','') ilike $2 or coalesce(doc->>'wldm','') ilike $2)" : ''}
        group by 1 order by 1 desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(distinct left(coalesce(doc->>'finishDate',''),10))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.produceFinishDetails'`, [tenantId]);
    return {
      items: r.rows.map((x) => ({
        jobId: x.work_day,
        jobName: `${x.work_day} 产出批次`,
        status: 'generated',
        outputKg: round2(Number(x.kg)),
        outputPcs: Number(x.pcs),
        recordCount: Number(x.cnt),
        workerCount: Number(x.people),
        generatedAt: x.work_day,
      })),
      total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
    };
  });

  routes.set('POST output/createJob', async (input) => {
    const b = bodyOf(input);
    const date = need(str(b.date), 'date');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw pageFail('INVALID_DATE', `date 需为 YYYY-MM-DD：${date}`, 400);
    const tenantId = currentTenantId();
    const agg = await pool.query<{ cnt: string; kg: string }>(
      `select count(*)::text cnt, coalesce(sum(nullif(doc->>'weight','')::numeric),0)::text kg
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          and left(coalesce(doc->>'finishDate',''),10)=$2`, [tenantId, date]);
    const cnt = Number(agg.rows[0]?.cnt ?? 0);
    if (cnt === 0) throw pageFail('NO_RECORD', `${date} 没有完工记录，无法生成产出任务`, 404);
    const store = storeOf();
    const jobId = `OUT-${date}`;
    await store.put('outputJob', jobId, {
      jobId, date, recordCount: cnt, outputKg: round2(Number(agg.rows[0]?.kg)),
      status: 'generated', createdAt: new Date().toISOString(), createdBy: currentTenantId(), version: '1',
    });
    return { jobId, date, recordCount: cnt, status: 'generated' };
  });

  // ── 生产执行（完工明细按订单×工序）──────────────────────
  routes.set('GET production-executions', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const r = await pool.query<{ pmno: string; gydm: string; kg: string; cnt: string; last: string }>(
      `select coalesce(doc->>'pmno','') pmno, coalesce(doc->>'gydm','') gydm,
              coalesce(sum(nullif(doc->>'weight','')::numeric),0)::text kg,
              count(*)::text cnt, max(coalesce(doc->>'finishDate','')) last,
              min(nullif(coalesce(doc->>'finishDate',''),'')) first
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          and coalesce(doc->>'pmno','') <> ''
          ${kw ? "and (coalesce(doc->>'pmno','') ilike $2)" : ''}
        group by 1,2 order by 5 desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from (
         select 1 from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
           and coalesce(doc->>'pmno','') <> ''
          group by coalesce(doc->>'pmno',''), coalesce(doc->>'gydm','')) t`, [tenantId]);
    const gy = await pool.query<{ doc: { gydm?: string; gymc?: string } }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubgyxx'`, [tenantId]);
    const gyMap = new Map(gy.rows.map((x) => [String(x.doc.gydm ?? ''), String(x.doc.gymc ?? '')]));
    return {
      items: r.rows.map((x) => ({
        id: `${x.pmno}:${x.gydm}`,
        orderNo: '',
        productName: x.pmno,
        lineName: gyMap.get(x.gydm) ?? x.gydm,
        status: 'completed',
        plannedQty: 0,
        completedQty: round2(Number(x.kg)),
        recordCount: Number(x.cnt),
        lastReportedAt: x.last,
        // 2026-12-05：页面「开始时间」读 startedAt，后端原来只给 lastReportedAt → 整列空。
        // 开始 = 该(排模号,工序)最早一条完工记录的 finishDate（老库没有专门的开工时间戳）
        startedAt: (x as { first?: string }).first ?? '',
      })),
      total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
      note: 'plannedQty 恒 0：完工明细里没有订单号（wfddbh 0/307,199 全空），无法关联计划量',
    };
  });

  return routes;
}
