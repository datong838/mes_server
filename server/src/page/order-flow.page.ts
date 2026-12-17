/**
 * order-flow.page.ts —— 订单旅程 / 备料批次 / 采购到货跟踪 / 派工读取 / 产出历史
 *
 * 覆盖前端已声明的 7 个方法（第 5 步 194 分级）：
 *   OrderJourneyApi.fetchOrderJourney        GET  page/orderJourney?orderNo=
 *   OrderPreparationApi.fetchBatchDetail     GET  page/orderPreparation/{batchId}
 *   OrderPreparationApi.confirmPreparation   POST page/orderPreparation/{batchId}/confirm
 *   PurchaseDeliveryApi.list / urge          GET  page/purchaseDelivery / POST .../{id}/urge
 *   DispatchReadApi.listAssignments          GET  page/dispatchRead
 *   OutputHistoryApi.page                    GET  page/outputHistory
 *
 * 真实数据链路（实测行数，非推测）：
 *   khddml 11,149（客户订单头：khddbh 客户单号 / wfddbh 我方单号 / khdm 客户 / zt / dhsj / jhsj）
 *   khddnr 19,959（订单行：pmno 产品 / dhsl 订货 / jhfhsl 计划发 / sjfhsl 实发 / finishsl 完工）
 *   pubkhxx 572（客户主数据：khdm / khjc 简称 / khqc 全称）
 *   fhdml 20,823 + fhdnr 24,801（**发货通知计划**：fhsl=kg / hssl=支 / fhdzt / ddbh=我方订单号）
 *   xsfhdml 7,359 + xsfhdnr 31,661（**发货执行实发**：xsfhdh / jhfhdh 指回通知单）
 *   produceFinishDetails 307,199（生产完工明细，2024-08~2026-11：gydm 工序 / workers / weight / quantity）
 *
 * 三条必须说清的语义（否则前端会误读）：
 *   ① 发货是**两级**：fhdml/fhdnr=通知计划，xsfhdml/xsfhdnr=执行实发。
 *      订单旅程的"批次"取通知单（一个 fhdh 一批），"是否已发"要看执行表有没有 jhfhdh 指向它。
 *   ② `fhdnr.fhsl` 单位是 **kg**，`hssl` 是 **支**（第 2 步实测单位混用）。
 *      所以本模块一律返回 `quantityKg` / `quantityPcs` 两个字段，**不合并成一个 quantity**。
 *   ③ 老库**没有派工单**：DispatchRead 只能由完工明细反推"某工序某人某天做了多少"，
 *      返回里显式标 `derivedFrom: 'produceFinishDetails'`，不假装存在排产计划。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface OrderFlowRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const ORDER_FLOW_PAGES: OrderFlowRouteDef[] = [
  { path: 'page/orderJourney', method: 'GET', kind: 'query' },
  { path: 'page/orderPreparation/{}', method: 'GET', kind: 'query' },
  { path: 'page/orderPreparation/{}/confirm', method: 'POST', kind: 'command' },
  { path: 'page/purchaseDelivery', method: 'GET', kind: 'query' },
  { path: 'page/purchaseDelivery/{}/urge', method: 'POST', kind: 'command' },
  { path: 'page/dispatchRead', method: 'GET', kind: 'query' },
  { path: 'page/outputHistory', method: 'GET', kind: 'query' },
];

export const KIND_ORDER_PREP = 'orderPreparation';
export const KIND_PURCHASE_URGE = 'purchaseUrge';

interface Khddml {
  wfddbh?: string;
  khddbh?: string;
  khdm?: string;
  zt?: string;
  dhsj?: string;
  jhsj?: string;
  dhzjs?: string | number;
  dhzzl?: string | number;
  bz?: string;
}

interface Khddnr {
  wfddbh?: string;
  khddbh?: string;
  khcpdm?: string;
  pmno?: string;
  dhsl?: string | number;
  jhfhsl?: string | number;
  sjfhsl?: string | number;
  finishsl?: string | number;
  cldm?: string;
  wlgg?: string;
  iColor?: string;
  priceType?: string | number;
}

interface Fhdnr {
  fhdh?: string;
  cx?: string | number;
  ddbh?: string;
  ddhc?: string | number;
  wldm?: string;
  fhsl?: string | number;
  hssl?: string | number;
  sjfhsl?: string | number;
  sjfhhssl?: string | number;
  fhdzt?: string | number;
  iColor?: string;
  iLength?: string | number;
}

interface FinishDetail {
  _key?: string;
  gydm?: string;
  pmno?: string;
  wldm?: string;
  weight?: string | number;
  quantity?: string | number;
  workers?: string;
  makePerson?: string;
  finishDate?: string;
  createDate?: string;
  sourceDjbh?: string;
  sourceDjType?: string | number;
  qaState?: string | number;
  wfddbh?: string;
  iColor?: string;
  workHour?: string | number;
}

function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> })?.params ?? {};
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

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

/** 客户名：从 pubkhxx 取全称，取不到回退简称，再取不到返回代码（不编造）。 */
async function customerNameOf(pool: Pool, khdm: string | undefined): Promise<string> {
  const code = String(khdm ?? '').trim();
  if (!code) return '';
  const r = await pool.query<{ name: string }>(
    `select coalesce(nullif(doc->>'khqc',''), nullif(doc->>'khjc',''), doc->>'khdm') as name
       from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx' and doc->>'khdm'=$2 limit 1`,
    [currentTenantId(), code]);
  return r.rows[0]?.name ?? code;
}

export function createOrderFlowHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 1) 订单旅程：单头 → 行汇总 → 发货通知批次 → 执行实发 ──────
  routes.set('GET page/orderJourney', async (input) => {
    const { query } = asPageInput(input);
    const orderNo = need(str(query?.orderNo), 'orderNo');
    // 客户单号与我方单号都可查（现场两种都在用，只认一种会查不到单）
    const h = await pool.query<{ key: string; doc: Khddml }>(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.khddml'
          and (btrim(doc->>'wfddbh')=$2 or btrim(doc->>'khddbh')=$2)
        order by doc->>'dhsj' desc limit 1`, [currentTenantId(), orderNo.trim()]);
    if (!h.rowCount) throw pageFail('NOT_FOUND', `订单 ${orderNo} 不存在`, 404);
    const head = h.rows[0].doc;
    const wfddbh = String(head.wfddbh ?? '').trim();
    const khddbh = String(head.khddbh ?? '').trim();

    const linesR = await pool.query<{ doc: Khddnr }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr'
          and (btrim(doc->>'wfddbh')=$2 or btrim(doc->>'khddbh')=$3)
        order by (doc->>'cx')::int nulls last`,
      [currentTenantId(), wfddbh, khddbh]);

    // 发货通知：fhdnr.ddbh 指向我方单号
    const noticeR = await pool.query<{ doc: Fhdnr }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.fhdnr' and btrim(doc->>'ddbh')=$2
        order by doc->>'fhdh', (doc->>'cx')::int nulls last`,
      [currentTenantId(), wfddbh]);

    const batchMap = new Map<string, { kg: number; pcs: number; lines: number; dzt: string }>();
    for (const row of noticeR.rows) {
      const fhdh = String(row.doc.fhdh ?? '').trim();
      if (!fhdh) continue;
      const cur = batchMap.get(fhdh) ?? { kg: 0, pcs: 0, lines: 0, dzt: '' };
      cur.kg += n(row.doc.fhsl);
      cur.pcs += n(row.doc.hssl);
      cur.lines += 1;
      cur.dzt = String(row.doc.fhdzt ?? '');
      batchMap.set(fhdh, cur);
    }

    // 执行实发：xsfhdnr.jhfhdh 指回通知单号
    const batchNos = [...batchMap.keys()];
    const shippedMap = new Map<string, { kg: number; pcs: number }>();
    const headDates = new Map<string, string>();
    if (batchNos.length) {
      const exec = await pool.query<{ doc: { jhfhdh?: string; fhsl?: unknown; hssl?: unknown } }>(
        `select doc from records_data
          where tenant_id=$1 and kind='legacy.full.xsfhdnr' and btrim(doc->>'jhfhdh') = any($2::text[])`,
        [currentTenantId(), batchNos]);
      for (const row of exec.rows) {
        const k = String(row.doc.jhfhdh ?? '').trim();
        const cur = shippedMap.get(k) ?? { kg: 0, pcs: 0 };
        cur.kg += n(row.doc.fhsl);
        cur.pcs += n(row.doc.hssl);
        shippedMap.set(k, cur);
      }
      const dates = await pool.query<{ doc: { fhdh?: string; fhrq?: string } }>(
        `select doc from records_data
          where tenant_id=$1 and kind='legacy.full.fhdml' and btrim(doc->>'fhdh') = any($2::text[])`,
        [currentTenantId(), batchNos]);
      for (const row of dates.rows) {
        const k = String(row.doc.fhdh ?? '').trim();
        headDates.set(k, String(row.doc.fhrq ?? ''));
      }
    }

    const batches = [...batchMap.entries()].map(([batchNo, agg]) => {
      const shipped = shippedMap.get(batchNo) ?? { kg: 0, pcs: 0 };
      const plannedDate = headDates.get(batchNo) ?? '';
      const fullyShipped = agg.kg > 0 ? shipped.kg >= agg.kg : shipped.pcs > 0;
      const status: 'PENDING' | 'DELIVERED' | 'DELAYED' | 'CANCELLED' =
        fullyShipped ? 'DELIVERED' : 'PENDING';
      return {
        batchNo,
        status,
        plannedDeliveryDate: plannedDate,
        // 老库通知单只有一个 fhrq（发货日期），没有"实际交付日"独立列；
        // 已发就用 fhrq，未发就是 null —— 不拿计划日期冒充实际日期。
        actualDeliveryDate: fullyShipped ? plannedDate : null,
        quantityKg: Math.round(agg.kg * 100) / 100,
        quantityPcs: Math.round(agg.pcs),
        shippedKg: Math.round(shipped.kg * 100) / 100,
        shippedPcs: Math.round(shipped.pcs),
        lineCount: agg.lines,
        fhdzt: agg.dzt,
        remark: null,
      };
    });

    let orderedQty = 0;
    let shippedQty = 0;
    let finishedQty = 0;
    for (const row of linesR.rows) {
      orderedQty += n(row.doc.dhsl);
      shippedQty += n(row.doc.sjfhsl);
      finishedQty += n(row.doc.finishsl);
    }

    return {
      orderNo: wfddbh || orderNo,
      customerOrderNo: khddbh,
      customerName: await customerNameOf(pool, head.khdm),
      customerCode: String(head.khdm ?? ''),
      statusRaw: String(head.zt ?? ''),
      orderedOn: String(head.dhsj ?? ''),
      dueOn: String(head.jhsj ?? ''),
      orderedQty,
      shippedQty,
      finishedQty,
      batches,
      lines: linesR.rows.map((r, i) => ({
        lineNo: i + 1,
        // 实测：khddnr.cldm 全空(0/19,959)，pmno 57%，khcpdm 95% → 客户产品编码优先，pmno 回退
        productCode: String(r.doc.khcpdm ?? r.doc.pmno ?? ''),
        materialCode: String(r.doc.pmno ?? ''),
        spec: String(r.doc.wlgg ?? ''),
        color: String(r.doc.iColor ?? ''),
        orderQty: n(r.doc.dhsl),
        plannedShipQty: n(r.doc.jhfhsl),
        shippedQty: n(r.doc.sjfhsl),
        finishedQty: n(r.doc.finishsl),
      })),
      _legacyRef: { kind: 'legacy.full.khddml', key: h.rows[0].key },
    };
  });

  // ── 2) 备料批次 = 一张发货通知单 ─────────────────────────────
  const loadBatch = async (batchId: string) => {
    const rows = await pool.query<{ doc: Fhdnr }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.fhdnr' and btrim(doc->>'fhdh')=$2
        order by (doc->>'cx')::int nulls last`, [currentTenantId(), batchId]);
    if (!rows.rowCount) throw pageFail('NOT_FOUND', `发货通知 ${batchId} 不存在`, 404);
    const headR = await pool.query<{ doc: { fhdh?: string; fhrq?: string; khdm?: string; bmdm?: string } }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.fhdml' and btrim(doc->>'fhdh')=$2 limit 1`,
      [currentTenantId(), batchId]);
    const head = headR.rows[0]?.doc ?? {};
    const orderNo = String(rows.rows[0].doc.ddbh ?? '').trim();
    const exec = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.xsfhdnr' and btrim(doc->>'jhfhdh')=$2 and coalesce(nullif(doc->>'fhsl','')::numeric,0) > 0`,
      [currentTenantId(), batchId]);
    const shippedLines = Number(exec.rows[0]?.c ?? 0);
    const store = storeOf();
    const prep = await store.get<Record<string, unknown>>(KIND_ORDER_PREP, batchId);
    const status: 'PENDING' | 'PREPARING' | 'READY' | 'SHIPPED' =
      shippedLines > 0 ? 'SHIPPED' : prep ? 'READY' : 'PENDING';
    return {
      batchId,
      orderNo,
      customerName: await customerNameOf(pool, head.khdm),
      customerCode: String(head.khdm ?? ''),
      departmentCode: String(head.bmdm ?? ''),
      status,
      plannedShipDate: String(head.fhrq ?? ''),
      preparedAt: prep ? String((prep.doc as { preparedAt?: string }).preparedAt ?? '') : null,
      lines: rows.rows.map((r, i) => ({
        lineId: `${batchId}-${String(r.doc.cx ?? i + 1)}`,
        sku: String(r.doc.wldm ?? ''),
        productName: String(r.doc.iColor ?? ''),
        length: n(r.doc.iLength),
        // 计划量：kg 与 支 分列，不合并（见文件头第 ② 条）
        quantityKg: n(r.doc.fhsl),
        quantityPcs: n(r.doc.hssl),
        shippedKg: n(r.doc.sjfhsl),
        shippedPcs: n(r.doc.sjfhhssl),
        unit: 'kg',
        warehouseCode: '',
        fhdzt: String(r.doc.fhdzt ?? ''),
        remark: '',
      })),
    };
  };

  routes.set('GET page/orderPreparation/{}', async (input) => {
    const batchId = need(paramsOf(input)['0'], 'batchId');
    return loadBatch(batchId);
  });

  routes.set('POST page/orderPreparation/{}/confirm', async (input) => {
    const batchId = need(paramsOf(input)['0'], 'batchId');
    const b = bodyOf(input);
    const idem = str(b.idempotencyKey);
    if (!idem) throw pageFail('MISSING_IDEMPOTENCY_KEY', 'confirmPreparation 必须带 idempotencyKey', 400);
    const batch = await loadBatch(batchId); // 批次必须真实存在
    if (batch.status === 'SHIPPED') {
      return { ...batch, confirmed: false, reason: 'ALREADY_SHIPPED' };
    }
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_ORDER_PREP, batchId);
    if (cur) return { ...batch, confirmed: true, replayed: true, preparedAt: (cur.doc as { preparedAt?: string }).preparedAt };
    const preparedAt = new Date().toISOString();
    await store.insert(KIND_ORDER_PREP, batchId, {
      batchId,
      orderNo: batch.orderNo,
      idempotencyKey: idem,
      preparedAt,
      preparedBy: currentTenantId(),
      lineCount: batch.lines.length,
      version: '1',
      _legacyRef: { kind: 'legacy.full.fhdml', key: batchId },
    });
    return { ...batch, status: 'READY', confirmed: true, replayed: false, preparedAt };
  });

  // ── 3) 采购到货跟踪：行级收货进度 + 逾期判定 ─────────────────
  routes.set('GET page/purchaseDelivery', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 50));
    const r = await readLegacyPage<{
      _key: string; cgdh?: string; cx?: string | number; khdm?: string; wlgg?: string;
      cgsl?: string | number; shsl?: string | number; cgqx?: string;
    }>(pool, {
      table: 'cljhcgdnr',
      keyword: { fields: ['cgdh', 'cldm', 'wlgg'], value: str(query?.keyword) },
      orderBy: { field: 'cgqx' },
      page, pageSize,
    });
    const today = new Date().toISOString().slice(0, 10);
    const items = r.items.map((l) => {
      const ordered = n(l.cgsl);
      const delivered = n(l.shsl);
      const due = String(l.cgqx ?? '').slice(0, 10);
      let status: 'pending' | 'partial' | 'delivered' | 'overdue';
      if (delivered >= ordered && ordered > 0) status = 'delivered';
      else if (due && due < today) status = 'overdue';
      else if (delivered > 0) status = 'partial';
      else status = 'pending';
      return {
        id: `${String(l.cgdh ?? '').trim()}-${String(l.cx ?? '')}`,
        purchaseOrderNo: String(l.cgdh ?? '').trim(),
        supplierName: String(l.khdm ?? ''),
        materialName: String(l.wlgg ?? ''),
        orderedQty: ordered,
        deliveredQty: delivered,
        expectedDate: due,
        status,
      };
    });
    return { items, total: r.total, page, pageSize };
  });

  routes.set('POST page/purchaseDelivery/{}/urge', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    const b = bodyOf(input);
    const [orderNo, lineNo] = id.split('-');
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.cljhcgdnr' and btrim(doc->>'cgdh')=$2 and (doc->>'cx')=$3`,
      [currentTenantId(), orderNo ?? '', String(n(lineNo))]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `采购行 ${id} 不存在`, 404);
    const store = storeOf();
    const urgeKey = `${id}:${new Date().toISOString().slice(0, 10)}`;
    const doc = {
      lineId: id, orderNo: orderNo ?? '', lineNo: n(lineNo),
      urgedAt: new Date().toISOString(), urgedBy: currentTenantId(),
      channel: str(b.channel) ?? 'phone', note: str(b.note) ?? '',
      version: '1',
    };
    // 同一天同一行只记一次（催货是"今天催过了"，不是流水账）
    await store.put(KIND_PURCHASE_URGE, urgeKey, doc);
    return { ok: true, id, urgeId: urgeKey };
  });

  // ── 4) 派工读取：由完工明细反推（老库无派工单）────────────────
  routes.set('GET page/dispatchRead', async (input) => {
    const { query } = asPageInput(input);
    const workCenter = str(query?.workCenter);
    const shift = str(query?.shift);
    const date = str(query?.date); // 默认今天；现有数据有到 2026-11 的完工记录
    const pageSize = Math.min(500, num(query?.pageSize, 100));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', "kind='legacy.full.produceFinishDetails'"];
    const args: unknown[] = [tenantId];
    if (date) {
      args.push(date);
      where.push(`left(doc->>'finishDate',10) = $${args.length}`);
    }
    if (workCenter) {
      args.push(workCenter);
      where.push(`doc->>'gydm' = $${args.length}`);
    }
    const rows = await pool.query<{ doc: FinishDetail }>(
      `select doc from records_data where ${where.join(' and ')}
        order by doc->>'finishDate' desc limit ${pageSize}`, args);
    // F32：本工序近 90 天工人熟练度（与 F29 schedule/candidates 同口径）——
    // 派工页 operator 是姓名文本（workers/makePerson），经 employee.name 对 statWorkerDaily。
    const skillRows = await pool.query<{ wc: string; nm: string; days: string; mins: string }>(
      `with w as (
         select tp->>'code' wc, d.doc->>'workerName' nm, (tp->>'minutes')::numeric mins
           from records_data d, jsonb_array_elements(d.doc->'processes') tp
          where d.tenant_id=$1 and d.kind='statWorkerDaily'
            and d.doc->>'date' >= to_char(now() - interval '90 days','YYYY-MM-DD')
       )
       select wc, nm, count(*)::text days, sum(mins)::text mins from w group by 1,2`,
      [tenantId],
    );
    const skillMap = new Map<string, { days: number; totalMinutes: number }>();
    for (const r of skillRows.rows) {
      skillMap.set(`${r.wc}|${r.nm}`, { days: Number(r.days), totalMinutes: Number(r.mins) });
    }

    // 按 (工序, 班组/人) 聚合，一个组合 = 一条"派工视图"
    const agg = new Map<string, {
      id: string; orderNo: string; workCenter: string; operator: string; shift: string;
      plannedStart: string; plannedEnd: string; status: 'planned' | 'in_progress' | 'done' | 'handover';
      outputKg: number; outputPcs: number; workHour: number; records: number;
    }>();
    for (const row of rows.rows) {
      const d = row.doc;
      const gydm = String(d.gydm ?? '未知工序');
      const operator = String(d.workers ?? d.makePerson ?? '');
      const day = String(d.finishDate ?? '').slice(0, 10);
      const id = `${gydm}|${operator}|${day}`;
      const cur = agg.get(id) ?? {
        id, orderNo: String(d.wfddbh ?? ''), workCenter: gydm, operator, shift: shift ?? '',
        plannedStart: day, plannedEnd: day, status: 'done' as const,
        outputKg: 0, outputPcs: 0, workHour: 0, records: 0,
      };
      cur.outputKg += n(d.weight);
      cur.outputPcs += n(d.quantity);
      cur.workHour += n(d.workHour);
      cur.records += 1;
      agg.set(id, cur);
    }
    // F32：operator 列挂本工序近 90 天熟练度（无记录则 null，如实）
    const items = [...agg.values()].map((it) => {
      // operator 可能是多人拼接串（共享工人）——只对单人名匹配；拼接串如实 null
      const sk = it.operator.includes(',')
        ? undefined
        : skillMap.get(`${it.workCenter}|${it.operator}`);
      return {
        ...it,
        skill90d: sk ? { days: sk.days, totalMinutes: sk.totalMinutes } : null,
      };
    });
    return {
      items,
      total: agg.size,
      derivedFrom: 'legacy.full.produceFinishDetails',
      note: '现有数据没有派工单表，本视图由完工明细按(工序,人,日期)聚合反推；status 一律 done；'
        + 'skill90d=该操作员本工序近90天出勤天数与累计分钟（statWorkerDaily，无记录为 null）',
    };
  });

  // ── 5) 产出历史：完工明细分页（含 QA 状态原值）────────────────
  routes.set('GET page/outputHistory', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const statusFilter = str(query?.status);

    /**
     * 生成记录模式（2026-12-10 加）：
     * 页面「查看生产日报生成记录」要的是**一张报表 = 一条记录**，不是 307,199 条报工明细。
     * 明细按 sourceDjbh（源单据号 = 日报号）归并成 record，字段来自真实聚合：
     *   reportNo / reportDate(max) / lines / pcs / tons / failedLines(qaState=2)
     * 老库没有「生成状态」字段，qaState 只有 0/1/2 三个值且无字典 → 只透出计数，不编状态名。
     * `reportNo=xxx` 时返回该张日报的明细行（页面右栏预览用）。
     */
    if (str(query?.groupBy) === 'report' || str(query?.reportNo)) {
      const tn = currentTenantId();
      const reportNo = (str(query?.reportNo) ?? '').trim();
      if (reportNo) {
        const det = await pool.query(
          `select doc->>'gydm' line_code, doc->>'pmno' product_code, doc->>'iColor' product_name,
                  coalesce(nullif(doc->>'quantity','')::numeric,0) pcs,
                  coalesce(nullif(doc->>'weight','')::numeric,0) kg,
                  left(doc->>'finishDate',10) finish_date, doc->>'qaState' qa_state
             from records_data
            where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
              and doc->>'sourceDjbh'=$2
            order by doc->>'finishDate' desc limit 200`, [tn, reportNo]);
        return {
          reportNo,
          rows: det.rows.map((x: any) => ({
            lineCode: x.line_code ?? '', productCode: x.product_code ?? '',
            productName: x.product_name ?? '', pcs: Number(x.pcs ?? 0),
            kg: Number(x.kg ?? 0), finishDate: x.finish_date ?? '', qaState: x.qa_state ?? '',
          })),
          note: '一行 = 该张日报下的一条报工明细；qaState 原样透出（现有数据没有字典）。',
        };
      }
      const cnt = await pool.query<{ c: string }>(
        `select count(distinct doc->>'sourceDjbh')::text c from records_data
          where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
            and coalesce(doc->>'sourceDjbh','')<>''`, [tn]);
      const g = await pool.query(
        `select doc->>'sourceDjbh' report_no,
                max(left(doc->>'finishDate',10)) report_date,
                count(*)::int lines,
                sum(coalesce(nullif(doc->>'quantity','')::numeric,0)) pcs,
                sum(coalesce(nullif(doc->>'weight','')::numeric,0))/1000 tons,
                count(*) filter (where doc->>'qaState'='2')::int failed_lines,
                count(*) filter (where doc->>'qaState'='1')::int pending_lines
           from records_data
          where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
            and coalesce(doc->>'sourceDjbh','')<>''
          group by 1 order by 2 desc nulls last limit $2 offset $3`,
        [tn, pageSize, (page - 1) * pageSize]);
      return {
        reports: g.rows.map((x: any) => ({
          reportNo: x.report_no ?? '',
          reportDate: x.report_date ?? '',
          lines: Number(x.lines ?? 0),
          pcs: Number(x.pcs ?? 0),
          tons: Math.round(Number(x.tons ?? 0) * 1000) / 1000,
          failedLines: Number(x.failed_lines ?? 0),
          pendingLines: Number(x.pending_lines ?? 0),
        })),
        totalReports: Number(cnt.rows[0]?.c ?? 0),
        page, pageSize,
        note: '一张日报 = 一条记录（按 sourceDjbh 归并报工明细）。现有数据没有「生成状态」字段，'
          + '这里只给明细行数、支数、吨数，以及 qaState=1/2 的行数，不编「排队中/失败」这类状态。',
      };
    }
    const r = await readLegacyPage<FinishDetail>(pool, {
      table: 'produceFinishDetails',
      keyword: { fields: ['pmno', 'wldm', 'sourceDjbh'], value: str(query?.keyword) },
      orderBy: { field: 'finishDate', dir: 'desc' },
      page, pageSize,
    });
    const items = r.items.map((d) => {
      const qa = String(d.qaState ?? '');
      // qaState 值域实测 0(277,620) / 1(3,509) / 2(26,070)，库内无字典 → 原样透出，status 只表达"已生成"
      const status: 'generated' | 'pending' | 'failed' = qa === '1' ? 'pending' : qa === '2' ? 'failed' : 'generated';
      return {
        id: String(d._key ?? ''),
        reportDate: String(d.finishDate ?? '').slice(0, 10),
        reportNo: String(d.sourceDjbh ?? d._key ?? ''),
        lineCode: String(d.gydm ?? ''),
        productCode: String(d.pmno ?? ''),
        productName: String(d.iColor ?? ''),
        outputQty: n(d.weight),
        outputPcs: n(d.quantity),
        unit: 'kg',
        qaState: qa,
        orderNo: String(d.wfddbh ?? ''),
        status,
        generatedAt: String(d.finishDate ?? ''),
        generatedBy: String(d.makePerson ?? ''),
      };
    }).filter((x) => (statusFilter && statusFilter !== 'all' ? x.status === statusFilter : true));
    return { items, total: r.total, page, pageSize };
  });

  return routes;
}
