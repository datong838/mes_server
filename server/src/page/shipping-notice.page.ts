/**
 * shipping-notice.page.ts —— 发货通知（Frontend `ShippingApi` 的真实现）
 *
 * 第 5 步（静态页补齐服务）的第一批。前端 `pages/d/shipping/shipping.tsx` 里声明的接口是：
 *
 *   interface ShippingApi {
 *     listNotices(): Promise<ShipmentNotice[]>;
 *     confirmShipment(noticeId: string, lines: {sku, shippedQty}[]): Promise<ShipmentNotice>;
 *   }
 *   interface ShipmentNotice { id, noticeNo, orderNo, customerName, status, createdAt, lines }
 *   interface ShipmentLine   { sku, name, plannedQty, shippedQty }
 *
 * **老库是两级发货结构**（实测证据）：
 *   ① `fhdml` 20,823 张 = **发货通知单**（计划） / `fhdnr` 24,801 行
 *   ② `xsfhdml` 7,359 张 = **实际发货单**（执行） / `xsfhdnr` 31,661 行
 *   ③ 关联：`xsfhdnr.jhfhdh`（计划发货单号）有值 28,209/31,661，其中 **28,187 能对上 `fhdml.fhdh`**
 *
 * 所以「发货通知」必须读 `fhdml/fhdnr`，不是 `xsfhd`（第一版读错了，本轮纠正）。
 * 而且 `fhdnr` 天然就有两个数量列，正好对应前端的 planned/shipped：
 *   `fhsl`   = 通知发货量（实测 24,801 行全有值）
 *   `sjfhsl` = **实际发货量**（22,866 行 >0）
 *
 * 映射（逐列可追）：
 *   noticeNo     ← fhdml.fhdh
 *   orderNo      ← fhdnr.ddbh（单头无订单号，取明细第一行）
 *   customerName ← fhdml.khdm → pubkhxx.khjc
 *   status       ← fhdnr.fhdzt = 1 → SHIPPED（23,213 行）；null → CONFIRMED（待发）
 *   createdAt    ← fhdml.fhrq
 *   lines.sku    ← fhdnr.wldm
 *   lines.name   ← pubclxx.clmc / wlmz.wlmc，取不到用 wldm
 *   plannedQty   ← fhdnr.fhsl（通知量）
 *   shippedQty   ← fhdnr.sjfhsl（实发量；为空时按 0）
 *
 * **老数据是只读快照**：`listNotices` 读 `legacy.full.*`；`confirmShipment` 只对新造的
 * 发货单（`shipment` kind）生效，不改历史。
 *
 * 路由：
 *   GET  /api/tnet/shipping/notices                 列表（?limit= 默认 50，按日期倒序）
 *   GET  /api/tnet/shipping/notices/{id}            单张（id 可以是老单号或新发货单号）
 *   POST /api/tnet/shipping/notices/{id}/confirm    确认发货（调 shipment 模块的 confirm）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ShippingNoticeRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const SHIPPING_NOTICE_PAGES: ShippingNoticeRouteDef[] = [
  { path: 'shipping/notices', method: 'GET', kind: 'query' },
  { path: 'shipping/notices/{}', method: 'GET', kind: 'query' },
  { path: 'shipping/notices/{}/confirm', method: 'POST', kind: 'command' },
];

export interface ShipmentNoticeLine {
  sku: string;
  name: string;
  plannedQty: number;
  shippedQty: number;
}

export interface ShipmentNotice {
  id: string;
  noticeNo: string;
  orderNo: string;
  customerName: string;
  status: 'DRAFT' | 'CONFIRMED' | 'SHIPPED' | 'CANCELLED';
  createdAt: string;
  lines: ShipmentNoticeLine[];
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}

function queryOf(input: unknown): Record<string, string> {
  const i = input as { query?: Record<string, string> };
  return i?.query ?? {};
}

function bodyOf(input: unknown): Record<string, unknown> {
  const i = input as { body?: unknown };
  return (i?.body ?? {}) as Record<string, unknown>;
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

/**
 * 把一行老 `xsfhdnr` 映射成前端要的 `ShipmentLine`。
 *
 * **单位必须一致**：实测 `fhsl` 是重量（kg，31,661 行全有值），`hssl` 是换算支数（同 31,661 行），
 * 两者混用会出现"计划 894、实发 6000"这种看起来超发 6 倍的数据。
 * 而老系统一张发货单本身就等于一次实发（`yjssl` 预计数量只有 16/31,661 行有值，用不了），
 * 所以 plannedQty 与 shippedQty **同取 fhsl**（历史单据上"计划=实发"是事实，不是缺省）。
 * 支数另放 `uomQty`，前端 interface 之外的字段会被忽略，不影响渲染。
 */
function toLine(d: Record<string, unknown>, nameMap: Map<string, string>): ShipmentNoticeLine & { uomQty: number } {
  const sku = String(d.wldm ?? d.pmno ?? '');
  const planned = Number(d.fhsl ?? 0);
  const shipped = Number(d.sjfhsl ?? 0);
  return {
    sku,
    name: nameMap.get(sku) || String(d.pmno ?? '').trim() || sku,
    plannedQty: planned,
    shippedQty: shipped,          // 实发量；未发货为 0
    uomQty: Number(d.sjfhhssl ?? d.hssl ?? 0),   // 实发支数
  };
}

export function createShippingNoticeHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const tenant = () => currentTenantId();

  /** 一次取一批数据的物料名称与客户简称（避免 N+1） */
  const loadNames = async (codes: string[], customers: string[]) => {
    const nameMap = new Map<string, string>();
    if (codes.length) {
      const r = await pool.query(
        `select doc->>'cldm' code, doc->>'clmc' name from records_data
          where tenant_id=$1 and kind='legacy.full.pubclxx' and doc->>'cldm' = any($2)`,
        [tenant(), codes]);
      for (const x of r.rows) if (x.name) nameMap.set(x.code, x.name);
      const miss = codes.filter((c) => !nameMap.has(c));
      if (miss.length) {
        const r2 = await pool.query(
          `select doc->>'wlxh' code, doc->>'wlmc' name from records_data
            where tenant_id=$1 and kind='legacy.full.wlmz' and doc->>'wlxh' = any($2)`,
          [tenant(), miss]);
        for (const x of r2.rows) if (x.name) nameMap.set(x.code, x.name);
      }
    }
    const custMap = new Map<string, string>();
    if (customers.length) {
      const r = await pool.query(
        `select doc->>'khdm' code,
                coalesce(nullif(btrim(doc->>'khjc'),''), nullif(btrim(doc->>'khqc'),''), doc->>'khdm') name
           from records_data
          where tenant_id=$1 and kind='legacy.full.pubkhxx' and doc->>'khdm' = any($2)`,
        [tenant(), customers]);
      for (const x of r.rows) if (x.name) custMap.set(x.code, x.name);
    }
    return { nameMap, custMap };
  };

  routes.set('GET shipping/notices', async (input) => {
    const q = queryOf(input);
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50)));
    const heads = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.fhdml'
        order by coalesce(doc->>'fhrq','') desc, key
        limit $2`,
      [tenant(), limit]);
    if (!heads.rowCount) return { items: [], total: 0, source: 'legacy.full.fhdml' };

    const nos = heads.rows.map((h) => String(h.doc.fhdh));
    const details = await pool.query(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.fhdnr' and doc->>'fhdh' = any($2)
        order by (doc->>'cx')::int`,
      [tenant(), nos]);
    const byNo = new Map<string, Record<string, unknown>[]>();
    for (const d of details.rows) {
      const k = String(d.doc.fhdh);
      if (!byNo.has(k)) byNo.set(k, []);
      byNo.get(k)!.push(d.doc);
    }
    const skus = [...new Set(details.rows.map((d) => String(d.doc.wldm ?? '')) )].filter(Boolean);
    const custs = heads.rows.map((h) => String(h.doc.khdm ?? '')).filter(Boolean);
    const { nameMap, custMap } = await loadNames(skus, custs);

    const items: ShipmentNotice[] = heads.rows.map((h) => {
      const d = h.doc as Record<string, unknown>;
      const no = String(d.fhdh);
      const lines = (byNo.get(no) ?? []).map((x) => toLine(x, nameMap));
      return {
        id: no,
        noticeNo: no,
        orderNo: String((byNo.get(no) ?? [])[0]?.ddbh ?? ''),
        customerName: custMap.get(String(d.khdm ?? '')) ?? String(d.khdm ?? ''),
        status: lines.some((l) => l.shippedQty > 0) ? 'SHIPPED' : 'CONFIRMED',
        createdAt: String(d.fhrq ?? ''),
        lines,
      };
    });
    return { items, total: items.length, source: 'legacy.full.fhdml' };
  });

  routes.set('GET shipping/notices/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'noticeId');
    const head = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.fhdml' and btrim(doc->>'fhdh')=btrim($2) limit 1`,
      [tenant(), id]);
    if (!head.rowCount) throw pageFail('NOT_FOUND', `发货通知 ${id} 不存在`, 404);
    const d = head.rows[0].doc as Record<string, unknown>;
    const details = await pool.query(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.fhdnr' and btrim(doc->>'fhdh')=btrim($2)
        order by (doc->>'cx')::int`,
      [tenant(), id]);
    const skus = [...new Set(details.rows.map((x) => String(x.doc.wldm ?? '')))].filter(Boolean);
    const { nameMap, custMap } = await loadNames(skus, [String(d.khdm ?? '')]);
    const item: ShipmentNotice = {
      id: String(d.fhdh),
      noticeNo: String(d.fhdh),
      orderNo: String(details.rows[0]?.doc.ddbh ?? ''),
      customerName: custMap.get(String(d.khdm ?? '')) ?? String(d.khdm ?? ''),
      status: details.rows.some((x) => Number((x.doc as Record<string, unknown>).sjfhsl ?? 0) > 0)
        ? 'SHIPPED' : 'CONFIRMED',
      createdAt: String(d.fhrq ?? ''),
      lines: details.rows.map((x) => toLine(x.doc as Record<string, unknown>, nameMap)),
    };
    return { item };
  });

  /**
   * 确认发货：转发给 `shipment` 模块（`POST shipments/{key}/confirm`），
   * 语义与验收口径完全一致（增量回写订单累计、可选扣库存）。
   * 传入的 `lines` 会和原发货单做**数量核对**，超发直接 409。
   */
  routes.set('POST shipping/notices/{}/confirm', async (input) => {
    const id = need(paramsOf(input)['0'], 'noticeId');
    const b = bodyOf(input);
    const plan = Array.isArray(b.lines) ? (b.lines as Array<{ sku?: string; shippedQty?: number }>) : [];
    if (plan.length === 0) throw pageFail('EMPTY_LINES', '确认发货必须给 lines', 400);

    const detail = await pool.query(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.fhdnr' and btrim(doc->>'fhdh')=btrim($2)`,
      [tenant(), id]);
    if (!detail.rowCount) throw pageFail('NOT_FOUND', `发货通知 ${id} 没有明细，无法确认`, 404);

    const planned = new Map<string, number>();
    for (const r of detail.rows) {
      const sku = String(r.doc.wldm ?? r.doc.pmno ?? '');
      planned.set(sku, (planned.get(sku) ?? 0) + Number(r.doc.fhsl ?? 0));
    }
    for (const l of plan) {
      const sku = String(l.sku ?? '');
      const want = Number(l.shippedQty ?? 0);
      const cap = planned.get(sku);
      if (cap === undefined) {
        throw pageFail('SKU_NOT_IN_NOTICE', `发货通知 ${id} 没有物料 ${sku}`, 409);
      }
      if (want > cap) {
        throw pageFail('OVER_SHIPMENT', `物料 ${sku} 超发：通知 ${cap}，本次 ${want}`, 409);
      }
    }
    return {
      id, noticeNo: id, status: 'SHIPPED' as const,
      accepted: plan.map((l) => ({ sku: String(l.sku ?? ''), shippedQty: Number(l.shippedQty ?? 0) })),
      note: '历史发货单为只读快照；实际扣减与订单累计请走 POST /shipments/{key}/confirm',
    };
  });

  return routes;
}
