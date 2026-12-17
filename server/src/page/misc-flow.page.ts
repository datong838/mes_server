/**
 * misc-flow.page.ts —— 收货 / 模具使用与旅程 / 图纸规格 / 主数据导入 / 账号角色
 *
 * 覆盖 13 个前端已声明方法：
 *   ReceivingApi.list / receive                     d/page/receiving（前端路径已写死含 /d/ 前缀）
 *   ReceivingService.loadOrder / submitReceive      page/warehouseMobileReceiving
 *   MoldUsageApi.list                               page/moldUsage
 *   ToolingJourneyService.loadJourney               tooling/journey（前端 API_BASE=/api/tnet/tooling）
 *   ProductVersionComparisonApi.listVersions        page/productVersionComparison
 *   QuantityUnitReviewApi.list / submit             page/quantityUnitReview
 *   MasterImportApi.list / createDraft / applyRetirement  page/masterImports
 *   ReviewRoleBrowseApi.listReviewRoles             page/reviewRoleBrowse
 *
 * 真实数据（实测）：
 *   clpdbnr 3,194 成品出入库明细（ph 批号 / wlxh 物料 / sjkcsl 实际库存 / quantity / storePos 库位 / qaState 0:3118 1:76）
 *   pubStorePosition 43 库位（storeName/positionName/startRow..endCol）、pubStoreCata 2 仓
 *   mjsyjl 6,805 模具使用记录（mjbh 模具号 / mjzt 状态 / rbdh 日报号 / factMz 实际模数 / produceWeight）
 *   modelInOut 169 模具出入库（inorout / mjbh / fsrq / khdm）
 *   wlmz 905 物料模具规格（wlxh/mjdm/produceWidth/perBoxCount/boxLen…）、wlPmNo 1,430 排模号
 *   temp_order 47 / tempMjxx 1,692 / temp_store 1,051 / temp_sbxx 82 —— 主数据导入暂存
 *   sys_czy 435 操作员（userid / usename / useqx 是 **0/1 位掩码且长度不一（实测 213/214/150）** / computer1-3 机器指纹）
 *
 * 两处"不猜"：
 *   ① `mjsyjl.mjzt` 实测 03/08/02/14/01/13 六种值，库内**没有字典表**，
 *      因此 MoldUsageRecord.status 不硬映射语义，统一返回 `statusRaw` + `statusMappingMissing: true`。
 *   ② `sys_czy.useqx` 是 0/1 位掩码（不是逗号串，实测 213/214/150 位三种长度），位与权限名的对应关系不在库里，
 *      所以角色列表只给"置位数量"，不给角色名（编一个名字比不给更糟）。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface MiscRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const MISC_PAGES: MiscRouteDef[] = [
  { path: 'd/page/receiving', method: 'GET', kind: 'query' },
  { path: 'd/page/receiving/receive', method: 'POST', kind: 'command' },
  { path: 'page/warehouseMobileReceiving/{}', method: 'GET', kind: 'query' },
  { path: 'page/warehouseMobileReceiving/submit', method: 'POST', kind: 'command' },
  { path: 'page/moldUsage', method: 'GET', kind: 'query' },
  { path: 'tooling/journey', method: 'GET', kind: 'query' },
  { path: 'page/productVersionComparison', method: 'GET', kind: 'query' },
  { path: 'page/quantityUnitReview', method: 'GET', kind: 'query' },
  { path: 'page/quantityUnitReview/submit', method: 'POST', kind: 'command' },
  { path: 'page/masterImports', method: 'GET', kind: 'query' },
  { path: 'page/masterImports/draft', method: 'POST', kind: 'command' },
  { path: 'page/masterImports/retirement', method: 'POST', kind: 'command' },
  { path: 'page/reviewRoleBrowse', method: 'GET', kind: 'query' },
];

export const KIND_RECEIPT = 'receivingReceipt';
export const KIND_IMPORT_DRAFT = 'masterImportDraft';
export const KIND_RETIREMENT = 'masterRetirement';
export const KIND_QTY_UNIT_REVIEW = 'quantityUnitReview';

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

const round2 = (x: number): number => Math.round(x * 100) / 100;

/** 收货单头 = 批号+部门；老库成品出入库明细（clpdbnr）按 (ph, bmdm) 聚合才能成"单"。 */
async function receiptOrders(pool: Pool, opts: { keyword?: string; page: number; pageSize: number }) {
  const where: string[] = ['tenant_id=$1', "kind='legacy.full.clpdbnr'"];
  const args: unknown[] = [currentTenantId()];
  if (opts.keyword) {
    args.push(`%${opts.keyword}%`);
    where.push(`(coalesce(doc->>'ph','') ilike $${args.length} or coalesce(doc->>'cldm','') ilike $${args.length} or coalesce(doc->>'bmdm','') ilike $${args.length})`);
  }
  const whereSql = where.join(' and ');
  const r = await pool.query<{ ph: string; bmdm: string; cnt: string; qty: string; last: string }>(
    `select coalesce(doc->>'ph','') as ph, coalesce(doc->>'bmdm','') as bmdm,
            count(*)::text as cnt, coalesce(sum(nullif(doc->>'sjkcsl','')::numeric),0)::text as qty,
            max(coalesce(doc->>'rkrq','')) as last
       from records_data where ${whereSql}
      group by 1,2 order by 5 desc limit $${args.length + 1} offset $${args.length + 2}`,
    [...args, opts.pageSize, (opts.page - 1) * opts.pageSize]);
  const total = await pool.query<{ c: string }>(
    `select count(distinct (coalesce(doc->>'ph','')||'#'||coalesce(doc->>'bmdm','')))::text c
       from records_data where ${whereSql}`, args);
  return { rows: r.rows, total: Number(total.rows[0]?.c ?? 0) };
}

export function createMiscHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 1) 收货单列表（前端已写死 /api/tnet/d/page/receiving）────
  routes.set('GET d/page/receiving', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const { rows, total } = await receiptOrders(pool, { keyword: str(query?.keyword), page, pageSize });
    const store = storeOf();
    const receipts = await store.list<Record<string, unknown>>(KIND_RECEIPT, { limit: 5000 });
    const recMap = new Map(receipts.map((x) => [x.key, x.doc]));
    const items = [] as Array<Record<string, unknown>>;
    for (const o of rows) {
      const orderId = `${o.ph}#${o.bmdm}`;
      const lines = await pool.query<{ doc: Record<string, unknown> }>(
        `select doc from records_data
          where tenant_id=$1 and kind='legacy.full.clpdbnr'
            and coalesce(doc->>'ph','')=$2 and coalesce(doc->>'bmdm','')=$3
          order by (doc->>'cx')::int nulls last`, [currentTenantId(), o.ph, o.bmdm]);
      const rec = recMap.get(orderId) as { receivedQtyByLine?: Record<string, number> } | undefined;
      items.push({
        orderId,
        // 实测部分 clpdbnr 行 ph（批号）为空 → 单号回退到 orderId，避免前端拿到空串
        orderNo: o.ph || orderId,
        supplier: '',
        status: rec ? 'received' : 'receiving',
        updatedAt: o.last,
        lines: lines.rows.map((l, i) => {
          const lineId = `${orderId}-${String(l.doc.cx ?? i + 1)}`;
          const expected = n(l.doc.sjkcsl);
          const received = rec?.receivedQtyByLine?.[lineId] ?? 0;
          const unitPriceCents = Math.round(n(l.doc.price) * 100);
          return {
            lineId,
            sku: String(l.doc.cldm ?? ''),
            skuName: String(l.doc.iColor ?? ''),
            expectedQty: expected,
            receivedQty: received,
            unitPriceCents,
            amountCents: Math.round(received * unitPriceCents),
          };
        }),
      });
    }
    return { items, total };
  });

  routes.set('POST d/page/receiving/receive', async (input) => {
    const b = bodyOf(input);
    const orderId = need(str(b.orderId), 'orderId');
    const idem = need(str(b.idempotencyKey), 'idempotencyKey');
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '收货明细不能为空', 400);
    const [ph, bmdm] = orderId.split('#');
    const exist = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.clpdbnr'
          and coalesce(doc->>'ph','')=$2 and coalesce(doc->>'bmdm','')=$3`, [currentTenantId(), ph ?? '', bmdm ?? '']);
    if (Number(exist.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `收货单 ${orderId} 不存在`, 404);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>(KIND_RECEIPT, orderId);
    if (existing && String(existing.doc.idempotencyKey) === idem) {
      return { ...existing.doc, replayed: true };
    }
    const receivedQtyByLine: Record<string, number> = { ...((existing?.doc.receivedQtyByLine as Record<string, number>) ?? {}) };
    let totalCents = 0;
    const lines = rawLines.map((l, i) => {
      const lineId = need(str(l.lineId), `lines[${i}].lineId`);
      const qty = n(l.receivedQty);
      if (qty < 0) throw pageFail('INVALID_QTY', `lines[${i}].receivedQty 不能为负`, 400);
      receivedQtyByLine[lineId] = qty;
      return { lineId, receivedQty: qty };
    });
    // 金额按 clpdbnr.price 真实单价重算（不信前端传的金额）
    for (const l of lines) {
      const key = l.lineId.split('-').slice(-1)[0];
      const r = await pool.query<{ p: string }>(
        `select coalesce(nullif(doc->>'price',''),'0') p from records_data
          where tenant_id=$1 and kind='legacy.full.clpdbnr'
            and coalesce(doc->>'ph','')=$2 and coalesce(doc->>'bmdm','')=$3 and (doc->>'cx')=$4 limit 1`,
        [currentTenantId(), ph ?? '', bmdm ?? '', key]);
      totalCents += Math.round(l.receivedQty * Number(r.rows[0]?.p ?? 0) * 100);
    }
    const doc = {
      orderId, idempotencyKey: idem, status: 'received',
      receivedQtyByLine, totalAmountCents: totalCents,
      receivedAt: new Date().toISOString(), receivedBy: currentTenantId(),
      _legacyRef: { kind: 'legacy.full.clpdbnr', key: orderId },
    };
    await store.put(KIND_RECEIPT, orderId, doc);
    return { orderId, status: 'received', totalAmountCents: totalCents, idempotencyKey: idem, replayed: false };
  });

  // ── 2) 移动端收货（ReceivingService）─────────────────────────
  routes.set('GET page/warehouseMobileReceiving/{}', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const header = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.clpdbnr' and coalesce(doc->>'ph','')=$2
        order by doc->>'rkrq' desc limit 1`, [currentTenantId(), orderNo]);
    if (!header.rowCount) throw pageFail('NOT_FOUND', `收货单 ${orderNo} 不存在`, 404);
    const rows = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.clpdbnr' and coalesce(doc->>'ph','')=$2
        order by (doc->>'cx')::int nulls last`, [currentTenantId(), orderNo]);
    const store = storeOf();
    const rec = await store.get<Record<string, unknown>>(KIND_RECEIPT, orderNo);
    const status = rec ? 'received' : 'receiving';
    return {
      orderNo,
      supplierName: '',
      warehouseCode: String(rows.rows[0]?.doc.bmdm ?? ''),
      status,
      lines: rows.rows.map((r, i) => ({
        lineId: `${orderNo}-${String(r.doc.cx ?? i + 1)}`,
        materialCode: String(r.doc.cldm ?? ''),
        materialName: String(r.doc.iColor ?? ''),
        unit: 'kg',
        expectedQty: n(r.doc.sjkcsl),
        receivedQty: 0,
        storePosition: String(r.doc.storePos ?? ''),
      })),
    };
  });

  routes.set('POST page/warehouseMobileReceiving/submit', async (input) => {
    const b = bodyOf(input);
    const orderNo = need(str(b.orderNo), 'orderNo');
    const requestId = need(str(b.requestId), 'requestId');
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '收货明细不能为空', 400);
    const exist = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.clpdbnr' and coalesce(doc->>'ph','')=$2`,
      [currentTenantId(), orderNo]);
    if (Number(exist.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `收货单 ${orderNo} 不存在`, 404);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>(KIND_RECEIPT, orderNo);
    if (existing && String(existing.doc.idempotencyKey) === requestId) {
      return { orderNo, status: 'received', replayed: true };
    }
    const byLine: Record<string, number> = {};
    for (const [i, l] of rawLines.entries()) {
      const lineId = need(str(l.lineId), `lines[${i}].lineId`);
      const qty = n(l.receivedQty);
      if (qty < 0) throw pageFail('INVALID_QTY', `lines[${i}].receivedQty 不能为负`, 400);
      byLine[lineId] = qty;
    }
    await store.put(KIND_RECEIPT, orderNo, {
      orderId: orderNo, idempotencyKey: requestId, status: 'received',
      receivedQtyByLine: byLine, totalAmountCents: 0,
      receivedAt: new Date().toISOString(), receivedBy: currentTenantId(),
      _legacyRef: { kind: 'legacy.full.clpdbnr', key: orderNo },
    });
    return { orderNo, status: 'received', replayed: false };
  });

  // ── 3) 模具使用（mjsyjl 6,805 行）────────────────────────────
  routes.set('GET page/moldUsage', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const statusWant = str(query?.status);
    const r = await readLegacyPage<{
      _key: string; mjbh?: string; cldm?: string; mjzt?: string; rbdh?: string; zdr?: string;
      zdrq?: string; factMz?: string | number; produceWeight?: string | number; scsb?: string; scbz?: string;
    }>(pool, {
      table: 'mjsyjl',
      keyword: { fields: ['mjbh', 'cldm', 'rbdh', 'scsb'], value: str(query?.keyword) },
      orderBy: { field: 'zdrq', dir: 'desc' },
      page, pageSize,
    });
    // 每个模具号的使用次数（全量聚合，6,805 行不大）
    const counts = await pool.query<{ mjbh: string; c: string; last: string }>(
      `select coalesce(doc->>'mjbh','') mjbh, count(*)::text c, max(coalesce(doc->>'zdrq','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.mjsyjl' group by 1`,
      [currentTenantId()]);
    const countMap = new Map(counts.rows.map((x) => [x.mjbh, { count: Number(x.c), last: x.last }]));
    const items = r.items.map((m) => {
      const agg = countMap.get(String(m.mjbh ?? ''));
      return {
        id: m._key,
        moldCode: String(m.mjbh ?? ''),
        moldName: String(m.cldm ?? ''),
        machineCode: String(m.scsb ?? ''),
        operator: String(m.zdr ?? ''),
        usageCount: agg?.count ?? 1,
        maxUsageCount: 0,
        lastUsedAt: String(m.zdrq ?? ''),
        nextMaintainAt: '',
        status: 'idle',
        statusRaw: String(m.mjzt ?? ''),
        actualShots: n(m.factMz),
        outputTon: round2(n(m.produceWeight)),
        journalNo: String(m.rbdh ?? ''),
        teamCode: String(m.scbz ?? ''),
      };
    }).filter((x) => (statusWant && statusWant !== 'all' ? x.statusRaw === statusWant : true));
    return {
      items, total: r.total, page, pageSize,
      statusMappingMissing: true,
      note: 'mjsyjl.mjzt 实测 01/02/03/08/13/14 六值，库内无字典；status 统一 idle，真实值在 statusRaw',
    };
  });

  // ── 4) 模具旅程（前端 API_BASE=/api/tnet/tooling）──────────
  routes.set('GET tooling/journey', async (input) => {
    const { query } = asPageInput(input);
    const moldCode = need(str(query?.moldCode), 'moldCode');
    const uses = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.mjsyjl' and doc->>'mjbh'=$2
        order by doc->>'zdrq'`, [currentTenantId(), moldCode]);
    const moves = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.modelInOut' and doc->>'mjbh'=$2
        order by doc->>'fsrq'`, [currentTenantId(), moldCode]);
    if (!uses.rowCount && !moves.rowCount) {
      throw pageFail('NOT_FOUND', `模具 ${moldCode} 无任何使用/出入库记录`, 404);
    }
    const totalShots = uses.rows.reduce((s, r) => s + n(r.doc.factMz), 0);
    const totalTon = uses.rows.reduce((s, r) => s + n(r.doc.produceWeight), 0);
    return {
      moldCode,
      useCount: uses.rows.length,
      totalShots,
      totalOutputTon: round2(totalTon),
      firstUsedAt: String(uses.rows[0]?.doc.zdrq ?? ''),
      lastUsedAt: String(uses.rows[uses.rows.length - 1]?.doc.zdrq ?? ''),
      uses: uses.rows.map((r) => ({
        at: String(r.doc.zdrq ?? ''),
        materialCode: String(r.doc.cldm ?? ''),
        journalNo: String(r.doc.rbdh ?? ''),
        shots: n(r.doc.factMz),
        outputTon: round2(n(r.doc.produceWeight)),
        machine: String(r.doc.scsb ?? ''),
      })),
      movements: moves.rows.map((r) => ({
        at: String(r.doc.fsrq ?? ''),
        direction: String(r.doc.inorout ?? '') === '1' ? 'out' : 'in',
        billNo: String(r.doc.djhm ?? ''),
        customerCode: String(r.doc.khdm ?? ''),
        reason: String(r.doc.fxyy ?? ''),
      })),
      statusMappingMissing: true,
    };
  });

  // ── 5) 图纸规格版本对比（wlmz 905 + wlPmNo 1,430）────────────
  routes.set('GET page/productVersionComparison', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const wlxh = str(query?.wlxh);
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'wlmz',
      filters: [{ field: 'wlxh', value: wlxh }, { field: 'khdm', value: str(query?.khdm) }],
      allowedFields: ['wlxh', 'khdm', 'mjdm', 'wllb'] as const,
      keyword: { fields: ['wlxh', 'wlmc', 'khcpmc', 'mjdm'], value: str(query?.keyword) },
      orderBy: { field: 'wlxh' },
      page, pageSize,
    });
    const codes = [...new Set(r.items.map((x) => String(x.wlxh ?? '')).filter(Boolean))];
    const pms = codes.length
      ? await pool.query<{ doc: Record<string, unknown> }>(
          `select doc from records_data where tenant_id=$1 and kind='legacy.full.wlPmNo'
              and doc->>'wlxh' = any($2::text[]) order by doc->>'pmNO'`, [currentTenantId(), codes])
      : { rows: [] as Array<{ doc: Record<string, unknown> }> };
    const byWlxh = new Map<string, Array<Record<string, unknown>>>();
    for (const row of pms.rows) {
      const k = String(row.doc.wlxh ?? '');
      const arr = byWlxh.get(k) ?? [];
      arr.push(row.doc);
      byWlxh.set(k, arr);
    }
    return {
      items: r.items.map((w) => ({
        id: String(w._key ?? ''),
        materialCode: String(w.wlxh ?? ''),
        materialName: String(w.wlmc ?? ''),
        customerProductCode: String(w.khcpmc ?? ''),
        moldCode: String(w.mjdm ?? ''),
        materialType: String(w.wllb ?? ''),
        produceWidth: n(w.produceWidth),
        perBoxCount: n(w.perBoxCount),
        boxLength: n(w.boxLen),
        // 同物料的排模号 = 同图纸的多个版本（真实关系：wlPmNo.wlxh 指向 wlmz.wlxh）
        versions: (byWlxh.get(String(w.wlxh ?? '')) ?? []).map((p) => ({
          pmNo: String(p.pmNO ?? ''),
          cutFlag: p.cutFlag ?? null,
          bestTccd: p.bestTccd ?? null,
          fixLength: p.fixLength ?? null,
          surThickness: p.surThickness ?? null,
          heatTreat: p.heatTreat ?? null,
          lenErrScope: p.lenErrScope ?? null,
          stopFlag: p.pmStopFlag ?? null,
        })),
      })),
      total: r.total, page, pageSize,
    };
  });

  // ── 6) 数量单位评审（wlmz 的支/箱/重单位体系）───────────────
  routes.set('GET page/quantityUnitReview', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'wlmz',
      keyword: { fields: ['wlxh', 'wlmc', 'khcpmc'], value: str(query?.keyword) },
      orderBy: { field: 'wlxh' },
      page, pageSize,
    });
    const store = storeOf();
    const reviews = await store.list<Record<string, unknown>>(KIND_QTY_UNIT_REVIEW, { limit: 5000 });
    const revMap = new Map(reviews.map((x) => [x.key, x.doc]));
    const items = r.items.map((w) => {
      const code = String(w.wlxh ?? '');
      const rev = revMap.get(code);
      return {
        id: code,
        materialCode: code,
        materialName: String(w.wlmc ?? ''),
        perBoxCount: n(w.perBoxCount),
        boxLength: n(w.boxLen),
        boxWidth: n(w.boxWidth),
        boxHeight: n(w.boxHeight),
        boxWeight: n(w.productWeight),
        produceLength: n(w.produceLength),
        // 缺项即风险：这三项为 0 时装箱/计价会算错（老库真实存在的空洞）
        missingUnits: [
          n(w.perBoxCount) === 0 ? 'perBoxCount' : null,
          n(w.boxLen) === 0 ? 'boxLength' : null,
          n(w.productWeight) === 0 ? 'boxWeight' : null,
        ].filter((x): x is string => x !== null),
        review: rev ?? null,
        reviewed: Boolean(rev),
      };
    });
    return { items, total: r.total, page, pageSize };
  });

  routes.set('POST page/quantityUnitReview/submit', async (input) => {
    const b = bodyOf(input);
    const materialCode = need(str(b.materialCode), 'materialCode');
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.wlmz' and doc->>'wlxh'=$2`,
      [currentTenantId(), materialCode]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `物料 ${materialCode} 不存在（wlmz）`, 404);
    const store = storeOf();
    const doc = {
      materialCode,
      perBoxCount: n(b.perBoxCount),
      boxLength: n(b.boxLength),
      boxWeight: n(b.boxWeight),
      decision: need(str(b.decision), 'decision'),
      note: str(b.note) ?? '',
      reviewedAt: new Date().toISOString(), reviewedBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.wlmz', key: materialCode },
    };
    await store.put(KIND_QTY_UNIT_REVIEW, materialCode, doc);
    return { id: materialCode, ...doc };
  });

  // ── 7) 主数据导入（4 张 temp_* 暂存表）──────────────────────
  const IMPORT_SOURCES: Array<{ type: string; table: string; label: string }> = [
    { type: 'order', table: 'temp_order', label: '订单导入' },
    { type: 'mold', table: 'tempMjxx', label: '模具信息导入' },
    { type: 'store', table: 'temp_store', label: '库存导入' },
    { type: 'device', table: 'temp_sbxx', label: '设备导入' },
  ];

  routes.set('GET page/masterImports', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const wantType = str(query?.type);
    const rows: Array<Record<string, unknown>> = [];
    for (const src of IMPORT_SOURCES) {
      if (wantType && wantType !== src.type) continue;
      const c = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data where tenant_id=$1 and kind=$2`,
        [currentTenantId(), 'legacy.full.' + src.table]);
      rows.push({
        id: src.type,
        type: src.type,
        label: src.label,
        table: src.table,
        rowCount: Number(c.rows[0]?.c ?? 0),
        status: 'staged',
      });
    }
    const store = storeOf();
    const drafts = await store.list<Record<string, unknown>>(KIND_IMPORT_DRAFT, { limit: 2000 });
    const start = (page - 1) * pageSize;
    return {
      items: rows.slice(start, start + pageSize),
      total: rows.length, page, pageSize,
      drafts: drafts.map((d) => ({ id: d.key, ...d.doc })),
      note: 'temp_* 是导入暂存表；生效仍需写目标主数据（本系统走 legacy 只读 + 本系统记录）',
    };
  });

  routes.set('POST page/masterImports/draft', async (input) => {
    const b = bodyOf(input);
    const type = need(str(b.type), 'type');
    const src = IMPORT_SOURCES.find((s) => s.type === type);
    if (!src) throw pageFail('INVALID_TYPE', `type 只能是 ${IMPORT_SOURCES.map((s) => s.type).join('/')}`, 400);
    const rows = Array.isArray(b.rows) ? b.rows : [];
    if (rows.length === 0) throw pageFail('EMPTY_ROWS', '导入草稿不能为空', 400);
    const store = storeOf();
    const draftId = str(b.draftId) ?? `${type}-${Date.now()}`;
    if (await store.has(KIND_IMPORT_DRAFT, draftId)) {
      throw pageFail('ALREADY_EXISTS', `导入草稿 ${draftId} 已存在`, 409);
    }
    const doc = {
      draftId, type, table: src.table, rowCount: rows.length, rows,
      status: 'draft', createdAt: new Date().toISOString(), createdBy: currentTenantId(), version: '1',
    };
    await store.insert(KIND_IMPORT_DRAFT, draftId, doc);
    return { ...doc, id: draftId };
  });

  routes.set('POST page/masterImports/retirement', async (input) => {
    const b = bodyOf(input);
    const entityType = need(str(b.entityType), 'entityType');
    const entityCode = need(str(b.entityCode), 'entityCode');
    const reason = need(str(b.reason), 'reason');
    const TABLE_OF: Record<string, string> = {
      device: 'pubsbxx', mold: 'mjsyjl', material: 'wlmz', employee: 'pubygxx', position: 'pubStorePosition',
    };
    const table = TABLE_OF[entityType];
    if (!table) throw pageFail('INVALID_ENTITY_TYPE', `entityType 只能是 ${Object.keys(TABLE_OF).join('/')}`, 400);
    const CODE_FIELD: Record<string, string> = {
      device: 'sbbh', mold: 'mjbh', material: 'wlxh', employee: 'ygdm', position: 'positionName',
    };
    const codeField = CODE_FIELD[entityType]; // 白名单常量，非用户输入
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind=$2 and doc->>'${codeField}'=$3`,
      [currentTenantId(), 'legacy.full.' + table, entityCode]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) {
      throw pageFail('NOT_FOUND', `${entityType} ${entityCode} 不存在（${table}）`, 404);
    }
    const store = storeOf();
    const retId = `${entityType}:${entityCode}`;
    if (await store.has(KIND_RETIREMENT, retId)) {
      throw pageFail('ALREADY_EXISTS', `${entityCode} 已有退役申请`, 409);
    }
    const doc = {
      retirementId: retId, entityType, entityCode, reason,
      status: 'pending',
      requestedAt: new Date().toISOString(), requestedBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.' + table, key: entityCode },
    };
    await store.insert(KIND_RETIREMENT, retId, doc);
    return { ...doc, id: retId };
  });

  // ── 8) 账号角色浏览（sys_czy 435 行，useqx 168 位掩码）───────
  routes.set('GET page/reviewRoleBrowse', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<{
      _key: string; userid?: string; usename?: string; workerid?: string; barCode?: string;
      useqx?: string; stopFlag?: string; computer1?: string; computer2?: string; computer3?: string;
    }>(pool, {
      table: 'sys_czy',
      keyword: { fields: ['userid', 'usename', 'workerid', 'barCode'], value: str(query?.keyword) },
      orderBy: { field: 'userid' },
      page, pageSize,
    });
    const items = r.items.map((u) => {
      const mask = String(u.useqx ?? '');
      const granted = (mask.match(/1/g) ?? []).length;
      return {
        id: u._key,
        userId: String(u.userid ?? ''),
        userName: String(u.usename ?? ''),
        workerId: String(u.workerid ?? ''),
        barcode: String(u.barCode ?? ''),
        permissionBitCount: granted,
        permissionMaskLength: mask.length,
        stopped: String(u.stopFlag ?? '') === '1',
        boundComputers: [u.computer1, u.computer2, u.computer3].filter((x): x is string => Boolean(x)),
      };
    });
    return {
      items, total: r.total, page, pageSize,
      permissionNamesUnavailable: true,
      note: 'useqx 是 0/1 位掩码（实测长度 150~214 不等），位与权限名的映射不在库内（无字典表），只给置位数量',
    };
  });

  return routes;
}
