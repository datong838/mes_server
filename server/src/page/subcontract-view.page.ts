/**
 * subcontract-view.page.ts —— 委外**前端实际调用路径**（单数 subcontract/*）14 条
 *
 * ## 为什么单独一个文件
 * `subcontract.page.ts` 已经把委外的写入能力做完了，但它注册的是**复数** `subcontracts/*`
 * （dispatch/draft、receipt/draft…），而前端 8 个页面调的是**单数** `subcontract/*`
 * （direct、dispatch/list、return、rework、difference…）。
 *
 * 所以这里不是"再实现一遍委外"，而是把「读视图 + 三个轻量动作」按前端真实形状挂上去，
 * 数据全部复用同一批老表，不产生第二本账：
 *
 *   `outDoCkdCata`   1,697 单   委外**发出**单头（gysdm 供应商 / fsrq 日期 / iWeight / iQuantity）
 *   `outDoCkDetails` 6,961 行   发出明细（djbh / cx / ph 批号 / cpdm 型材 / gydm 工序 / iWeight / iQuantity）
 *   `outDoRkdCata`   1,985 单   委外**回厂**单头（amount / kpje 开票金额）
 *   `outDoRkDetails` 9,063 行   回厂明细（bz 里写"返工回厂 / 素材退回 / 退货 / 加工报废 / 加工不良"）
 *   `outDoBillCata`  1,296 单   委外结算单头；`outDoBillDet` 6,134 行（tax 13%）
 *
 * **发出单号与回厂单号重叠 1,670 / 1,697** → 同一个 djbh 可以直接对账，这是委外闭环的关键。
 *
 * ## 纠正一条自己下过的错误结论
 * 上一轮把委外 12 条判成"不做·零数据"，依据是查了 `outdorkdcata` / `outdockdcata` 这几个**猜的表名**。
 * 真实表名是驼峰混写（outDoCkdCata / outDoRkDetails）。委外有 1,697 单发出的真实业务量 —— 判断错了。
 *
 * ## 三条实测口径
 *   ① `gysdm` 17 个代码**全部能在 pubkhxx 查到名称**（供应商也存客户表），不用另找主数据。
 *   ② `iQuantity` 是数量（支）、`iWeight` 是重量（kg），两者填充率不同
 *      （发出 iQuantity 6,957/6,961、iWeight 4,971/6,961；回厂 iWeight 6,754/9,063）→ 差异一律用**重量**，
 *      并在每行标 `basis: 'weight'`；数量只作参考列。
 *   ③ `jzzt`（记账状态）值域无字典 → 原样 `jzztRaw`，不拿它推业务状态。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { materialInfoMap } from './material-names.js';
import { createJsonStore } from '../db/json-store.js';

export interface SubViewRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const SUBCONTRACT_VIEW_PAGES: SubViewRouteDef[] = [
  { path: 'subcontract/direct', method: 'GET', kind: 'query' },
  { path: 'subcontract/direct/page', method: 'GET', kind: 'query' },
  { path: 'subcontract/direct/{}/dispatch', method: 'POST', kind: 'command' },
  { path: 'subcontract/dispatch', method: 'GET', kind: 'query' },
  { path: 'subcontract/dispatch/list', method: 'GET', kind: 'query' },
  { path: 'subcontract/dispatch/{}', method: 'GET', kind: 'query' },
  { path: 'subcontract/dispatch/{}/advance', method: 'POST', kind: 'command' },
  { path: 'subcontract/return', method: 'GET', kind: 'query' },
  { path: 'subcontract/return/create', method: 'POST', kind: 'command' },
  { path: 'subcontract/return/list', method: 'GET', kind: 'query' },
  { path: 'subcontract/rework', method: 'GET', kind: 'query' },
  { path: 'subcontract/rework/{}/follow-up', method: 'POST', kind: 'command' },
  { path: 'subcontract/difference', method: 'GET', kind: 'query' },
  { path: 'page/subcontractMaterials', method: 'GET', kind: 'query' },
];

export const KIND_SUB_VIEW_DISPATCH = 'subcontractDispatch';
export const KIND_SUB_VIEW_RETURN = 'subcontractReturn';
export const KIND_SUB_VIEW_REWORK = 'subcontractRework';

/** 回厂明细 `bz` 里属于"非正常回厂"的实测值域（不是编的，来自 9,063 行分组统计）。 */
const ABNORMAL_BZ = ['返工回厂', '素材退回', '退货', '加工报废', '加工不良'];

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

function bodyOf(input: unknown): Record<string, unknown> {
  const b = (input as { body?: unknown })?.body;
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

/** 供应商/客户名（pubkhxx 572 行，委外 17 个 gysdm 全在其中）。 */
async function partyNames(pool: Pool): Promise<Map<string, string>> {
  const r = await pool.query<{ doc: { khdm?: string; khqc?: string; khmc?: string } }>(
    `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`,
    [currentTenantId()]);
  return new Map(r.rows.map((x) => [String(x.doc.khdm ?? ''), String(x.doc.khqc ?? x.doc.khmc ?? '')]));
}

/** 型材名（wlmz 905 行，cpdm 属型材号体系）。 */
async function profileNames(pool: Pool): Promise<Map<string, string>> {
  const r = await pool.query<{ doc: { wlxh?: string; wlmc?: string } }>(
    `select doc from records_data where tenant_id=$1 and kind='legacy.full.wlmz'`,
    [currentTenantId()]);
  return new Map(r.rows.map((x) => [String(x.doc.wlxh ?? ''), String(x.doc.wlmc ?? '')]));
}

/** 工序名（pubgyxx 91 行）。 */
async function processNames(pool: Pool): Promise<Map<string, string>> {
  const r = await pool.query<{ doc: Record<string, unknown> }>(
    `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubgyxx'`,
    [currentTenantId()]);
  const m = new Map<string, string>();
  for (const x of r.rows) {
    const code = String(x.doc.gydm ?? x.doc.gybh ?? '');
    if (code) m.set(code, String(x.doc.gymc ?? x.doc.gymch ?? ''));
  }
  return m;
}

/** 发出 / 回厂 按单号汇总；重量是唯一可比的量纲。 */
const SUMMARY_CTE = `
  with ck as (
    select coalesce(doc->>'djbh','') djbh,
           coalesce(sum(coalesce(nullif(doc->>'iWeight','')::numeric,0)),0)::numeric w,
           coalesce(sum(coalesce(nullif(doc->>'iQuantity','')::numeric,0)),0)::numeric q,
           count(*)::int rows
      from records_data where tenant_id=$1 and kind='legacy.full.outDoCkDetails'
     group by 1
  ), rk as (
    select coalesce(doc->>'djbh','') djbh,
           coalesce(sum(coalesce(nullif(doc->>'iWeight','')::numeric,0)),0)::numeric w,
           coalesce(sum(coalesce(nullif(doc->>'iQuantity','')::numeric,0)),0)::numeric q,
           count(*)::int rows
      from records_data where tenant_id=$1 and kind='legacy.full.outDoRkDetails'
     group by 1
  )
`;

export function createSubcontractViewHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 1/2) 委外直接派工（发出明细 × 工序）─────────────────
  const directList: HandlerFn = async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const args: unknown[] = [tenantId];
    let kwSql = '';
    if (kw) {
      args.push(`%${kw}%`);
      kwSql = ` and (d.doc->>'djbh' ilike $${args.length} or d.doc->>'cpdm' ilike $${args.length}
                    or h.doc->>'gysdm' ilike $${args.length})`;
    }
    const rows = await pool.query<{
      djbh: string; gydm: string; cpdm: string; supplier: string; date: string;
      qty: string; weight: string; rows: string;
    }>(
      `select coalesce(d.doc->>'djbh','') djbh,
              coalesce(d.doc->>'gydm','') gydm,
              coalesce(d.doc->>'cpdm','') cpdm,
              coalesce(max(h.doc->>'gysdm'),'') supplier,
              coalesce(max(h.doc->>'fsrq'),'') date,
              coalesce(sum(coalesce(nullif(d.doc->>'iQuantity','')::numeric,0)),0)::text qty,
              coalesce(sum(coalesce(nullif(d.doc->>'iWeight','')::numeric,0)),0)::text weight,
              count(*)::text rows
         from records_data d
         left join records_data h on h.tenant_id=d.tenant_id and h.kind='legacy.full.outDoCkdCata'
              and h.doc->>'djbh'=d.doc->>'djbh'
        where d.tenant_id=$1 and d.kind='legacy.full.outDoCkDetails' ${kwSql}
        group by 1,2,3 order by 5 desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    const total = await pool.query<{ c: string }>(
      `select count(*)::text c from (
         select 1 from records_data d
          left join records_data h on h.tenant_id=d.tenant_id and h.kind='legacy.full.outDoCkdCata'
               and h.doc->>'djbh'=d.doc->>'djbh'
          where d.tenant_id=$1 and d.kind='legacy.full.outDoCkDetails' ${kwSql}
          group by d.doc->>'djbh', d.doc->>'gydm', d.doc->>'cpdm'
       ) t`, args);
    const names = await partyNames(pool);
    // 2026-12-05：规格原来恒空 → 与名称一起从两套主数据取（wlmz.bz / pubclxx.gg）
    const infoMap = await materialInfoMap(pool);
    const procs = await processNames(pool);
    return {
      rows: rows.rows.map((x) => ({
        id: `${x.djbh}#${x.gydm}#${x.cpdm}`,
        dispatchNo: x.djbh,
        supplierCode: x.supplier,
        supplierName: names.get(x.supplier) ?? '',
        supplierNameMissing: !names.has(x.supplier),
        processorCode: x.gydm,
        processorName: procs.get(x.gydm) ?? '',
        materialCode: x.cpdm,
        materialName: infoMap.get(x.cpdm)?.name ?? '',
        materialNameMissing: !(infoMap.get(x.cpdm)?.name ?? ''),
        qty: round2(Number(x.qty)),
        unit: '支',
        weightKg: round2(Number(x.weight)),
        lineCount: Number(x.rows),
        issuedAt: x.date,
        // 2026-12-05：页面「直交时间」读 dispatchedAt，后端原来只给 issuedAt → 整列空
        dispatchedAt: x.date,
        status: 'issued',
      })),
      total: Number(total.rows[0]?.c ?? 0),
      page, pageSize,
      note: 'outDoCkDetails 6,961 行按(单号,工序,型材)聚合；供应商名取自 pubkhxx（17/17 可查）',
    };
  };
  routes.set('GET subcontract/direct', directList);
  routes.set('GET subcontract/direct/page', directList);

  // ── 3) 派工下发（校验发出单真实）────────────────────────
  routes.set('POST subcontract/direct/{}/dispatch', async (input) => {
    const dispatchNo = need(paramsOf(input)['0'], 'dispatchNo');
    const b = bodyOf(input);
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.outDoCkdCata' and doc->>'djbh'=$2`,
      [currentTenantId(), dispatchNo]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) {
      throw pageFail('DISPATCH_NOT_FOUND', `委外发出单 ${dispatchNo} 不存在`, 404);
    }
    const store = storeOf();
    const idem = str(b.idempotencyKey);
    const key = idem ? `idem:${idem}` : dispatchNo;
    if (await store.has(KIND_SUB_VIEW_DISPATCH, key)) {
      const cur = await store.get<Record<string, unknown>>(KIND_SUB_VIEW_DISPATCH, key);
      return { id: key, dispatchNo, status: String(cur?.doc.status ?? 'dispatched'), replayed: true };
    }
    const now = new Date().toISOString();
    await store.insert(KIND_SUB_VIEW_DISPATCH, key, {
      dispatchNo,
      note: str(b.note) ?? '',
      status: 'dispatched',
      dispatchedAt: now, createdBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.outDoCkdCata', key: dispatchNo },
    });
    return { id: key, dispatchNo, status: 'dispatched', replayed: false };
  });

  // ── 4/5) 派工旅程列表（发出 vs 回厂 对账）──────────────
  const dispatchList: HandlerFn = async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const args: unknown[] = [tenantId];
    let kwSql = '';
    if (kw) {
      args.push(`%${kw}%`);
      kwSql = ` and (coalesce(h.doc->>'djbh','') ilike $${args.length} or coalesce(h.doc->>'gysdm','') ilike $${args.length})`;
    }
    const rows = await pool.query<{
      djbh: string; supplier: string; date: string; issued: string; received: string;
      issued_qty: string; received_qty: string; jzzt: string;
    }>(
      `${SUMMARY_CTE}
       select coalesce(h.doc->>'djbh','') djbh,
              coalesce(h.doc->>'gysdm','') supplier,
              coalesce(h.doc->>'fsrq','') date,
              coalesce(ck.w,0)::text issued,
              coalesce(rk.w,0)::text received,
              -- 别名必须全小写：PG 会折叠未加引号的驼峰（issuedQty→issuedqty），JS 侧取值会变 undefined
              coalesce(ck.q,0)::text issued_qty,
              coalesce(rk.q,0)::text received_qty,
              coalesce(h.doc->>'jzzt','') jzzt
         from records_data h
         left join ck on ck.djbh = h.doc->>'djbh'
         left join rk on rk.djbh = h.doc->>'djbh'
        where h.tenant_id=$1 and h.kind='legacy.full.outDoCkdCata' ${kwSql}
        order by 3 desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    const total = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data h
        where h.tenant_id=$1 and h.kind='legacy.full.outDoCkdCata' ${kwSql}`, args);
    const names = await partyNames(pool);
    // 2026-12-05：产品原来恒空（handler 写死 ''）→ 按发出单明细里的产品码 join 主数据；
    // 一张单可能含多个产品，就如实说「N 种产品」，不假装只有一个
    const infoMap = await materialInfoMap(pool);
    const prodR = await pool.query<{ djbh: string; cpdm: string }>(
      `select distinct coalesce(doc->>'djbh','') djbh, btrim(coalesce(doc->>'cpdm','')) cpdm
         from records_data where tenant_id=$1 and kind='legacy.full.outDoCkDetails'
          and coalesce(doc->>'djbh','') <> ''`, [tenantId]);
    const prodsByDj = new Map<string, string[]>();
    for (const r of prodR.rows) {
      if (!r.cpdm) continue;
      const arr = prodsByDj.get(r.djbh) ?? [];
      arr.push(r.cpdm);
      prodsByDj.set(r.djbh, arr);
    }
    return {
      items: rows.rows.map((x) => {
        const issued = round2(Number(x.issued));
        const received = round2(Number(x.received));
        const status = received <= 0 ? 'dispatched'
          : received >= issued * 0.99 ? 'received' : 'partial';
        return {
          id: x.djbh,
          orderNo: x.djbh,
          dispatchNo: x.djbh,
          supplierCode: x.supplier,
          supplierName: names.get(x.supplier) ?? '',
          productName: (() => {
            const codes = prodsByDj.get(x.djbh) ?? [];
            if (codes.length === 0) return '';
            if (codes.length === 1) return infoMap.get(codes[0])?.name ?? codes[0];
            return `${codes.length} 种产品`;
          })(),
          quantity: round2(Number(x.issued_qty)),
          issuedWeightKg: issued,
          receivedWeightKg: received,
          receivedQuantity: round2(Number(x.received_qty)),
          openWeightKg: round2(issued - received),
          status,
          jzztRaw: x.jzzt,
          dispatchedAt: x.date,
          dueAt: '',
        };
      }),
      total: Number(total.rows[0]?.c ?? 0),
      page, pageSize,
      note: '发出单(outDoCkdCata) 与回厂单(outDoRkDetails) 用同一 djbh 对账，1,670/1,697 单可对上',
    };
  };
  routes.set('GET subcontract/dispatch', dispatchList);
  routes.set('GET subcontract/dispatch/list', dispatchList);

  // ── 6) 单条详情（头 + 发出明细 + 回厂明细）──────────────
  routes.set('GET subcontract/dispatch/{}', async (input) => {
    const djbh = need(paramsOf(input)['0'], 'djbh');
    const tenantId = currentTenantId();
    const head = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.outDoCkdCata' and doc->>'djbh'=$2 limit 1`,
      [tenantId, djbh]);
    if (head.rowCount === 0) throw pageFail('DISPATCH_NOT_FOUND', `委外发出单 ${djbh} 不存在`, 404);
    const lines = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.outDoCkDetails' and doc->>'djbh'=$2`, [tenantId, djbh]);
    const back = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.outDoRkDetails' and doc->>'djbh'=$2`, [tenantId, djbh]);
    const names = await partyNames(pool);
    // 2026-12-05：规格原来恒空 → 与名称一起从两套主数据取（wlmz.bz / pubclxx.gg）
    const infoMap = await materialInfoMap(pool);
    const procs = await processNames(pool);
    const supplier = String(head.rows[0]!.doc.gysdm ?? '');
    const issued = round2(lines.rows.reduce((s, x) => s + n(x.doc.iWeight), 0));
    const received = round2(back.rows.reduce((s, x) => s + n(x.doc.iWeight), 0));
    return {
      id: djbh,
      dispatchNo: djbh,
      supplierCode: supplier,
      supplierName: names.get(supplier) ?? '',
      issuedAt: String(head.rows[0]!.doc.fsrq ?? ''),
      issuedWeightKg: issued,
      receivedWeightKg: received,
      openWeightKg: round2(issued - received),
      jzztRaw: String(head.rows[0]!.doc.jzzt ?? ''),
      lines: lines.rows.map((x) => ({
        lineNo: String(x.doc.cx ?? ''),
        batchNo: String(x.doc.ph ?? ''),
        productCode: String(x.doc.cpdm ?? ''),
        productName: infoMap.get(String(x.doc.cpdm ?? ''))?.name ?? '',
        processCode: String(x.doc.gydm ?? ''),
        processName: procs.get(String(x.doc.gydm ?? '')) ?? '',
        color: String(x.doc.outDoColor ?? ''),
        length: n(x.doc.iLength),
        quantity: round2(n(x.doc.iQuantity)),
        weightKg: round2(n(x.doc.iWeight)),
        settleQuantity: round2(n(x.doc.jssl)),
      })),
      returns: back.rows.map((x) => ({
        lineNo: String(x.doc.cx ?? ''),
        batchNo: String(x.doc.ph ?? ''),
        productCode: String(x.doc.cpdm ?? ''),
        quantity: round2(n(x.doc.iQuantity)),
        weightKg: round2(n(x.doc.iWeight)),
        reason: String(x.doc.bz ?? ''),
      })),
      note: '发出明细 outDoCkDetails / 回厂 outDoRkDetails，同一 djbh',
    };
  });

  // ── 7) 状态推进（只允许向前，CAS）──────────────────────
  routes.set('POST subcontract/dispatch/{}/advance', async (input) => {
    const djbh = need(paramsOf(input)['0'], 'djbh');
    const b = bodyOf(input);
    const target = need(str(b.targetStatus), 'targetStatus');
    const ORDER = ['dispatched', 'partial', 'received', 'closed'];
    if (!ORDER.includes(target)) {
      throw pageFail('INVALID_STATUS', `targetStatus 只能是 ${ORDER.join('/')}，收到 ${target}`, 400);
    }
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.outDoCkdCata' and doc->>'djbh'=$2`,
      [currentTenantId(), djbh]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) {
      throw pageFail('DISPATCH_NOT_FOUND', `委外发出单 ${djbh} 不存在`, 404);
    }
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_SUB_VIEW_DISPATCH, djbh);
    const from = String(cur?.doc.status ?? 'dispatched');
    if (from === target) return { dispatchNo: djbh, status: target, changed: false };
    if (ORDER.indexOf(target) < ORDER.indexOf(from)) {
      throw pageFail('INVALID_TRANSITION', `不能从 ${from} 退回 ${target}`, 409);
    }
    const now = new Date().toISOString();
    await store.put(KIND_SUB_VIEW_DISPATCH, djbh, {
      ...(cur?.doc ?? {}),
      dispatchNo: djbh,
      status: target,
      receivedQuantity: b.receivedQuantity === undefined ? (cur?.doc.receivedQuantity ?? null) : round2(n(b.receivedQuantity)),
      updatedAt: now,
      version: String(Number(cur?.doc.version ?? 0) + 1),
      history: [
        ...(((cur?.doc.history as Array<Record<string, unknown>> | undefined) ?? [])),
        { from, to: target, at: now, by: currentTenantId() },
      ].slice(-30),
      _legacyRef: { kind: 'legacy.full.outDoCkdCata', key: djbh },
    });
    return { dispatchNo: djbh, status: target, from, changed: true };
  });

  // ── 8/10) 回厂 / 退货列表 ────────────────────────────
  const returnList: HandlerFn = async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const wantStatus = str(query?.status);
    const dispatchNo = str(query?.dispatchNo);
    const args: unknown[] = [tenantId];
    let extra = '';
    if (dispatchNo) {
      args.push(dispatchNo);
      extra += ` and coalesce(doc->>'djbh','') = $${args.length}`;
    }
    const rows = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.outDoRkDetails'
          and coalesce(doc->>'bz','') <> '' ${extra}
        order by coalesce(doc->>'djbh','') desc limit $${args.length + 1}`,
      [...args, 5000]);
    const names = await partyNames(pool);
    // 2026-12-05：规格原来恒空 → 与名称一起从两套主数据取（wlmz.bz / pubclxx.gg）
    const infoMap = await materialInfoMap(pool);
    const store = storeOf();
    const mine = await store.list<Record<string, unknown>>(KIND_SUB_VIEW_RETURN, { limit: 2000 });
    const items = [
      ...mine.map((r) => ({
        id: r.key,
        dispatchNo: String(r.doc.dispatchNo ?? ''),
        returnNo: String(r.doc.returnNo ?? ''),
        returnQty: round2(n(r.doc.returnQty)),
        returnWeightKg: round2(n(r.doc.returnWeightKg)),
        returnDate: String(r.doc.returnDate ?? ''),
        status: String(r.doc.status ?? 'pending'),
        remark: String(r.doc.remark ?? ''),
        source: 'record' as const,
      })),
      ...rows.rows.map((x) => ({
        id: `RK-${String(x.doc.djbh ?? '')}-${String(x.doc.cx ?? '')}`,
        dispatchNo: String(x.doc.djbh ?? ''),
        returnNo: String(x.doc.djbh ?? ''),
        returnQty: round2(n(x.doc.iQuantity)),
        returnWeightKg: round2(n(x.doc.iWeight)),
        returnDate: '',
        status: 'received',
        remark: `${String(x.doc.bz ?? '')} · ${infoMap.get(String(x.doc.cpdm ?? ''))?.name ?? String(x.doc.cpdm ?? '')}`,
        source: 'legacy' as const,
        supplierCode: String(x.doc.gysdm ?? ''),
        supplierName: names.get(String(x.doc.gysdm ?? '')) ?? '',
      })),
    ].filter((x) => (wantStatus ? x.status === wantStatus : true));
    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      total: items.length, page, pageSize,
      note: '现有数据没有独立"退货单"，退货写在 outDoRkDetails.bz（实测：退货/素材退回/返工回厂/加工报废/加工不良）',
    };
  };
  routes.set('GET subcontract/return', returnList);
  routes.set('GET subcontract/return/list', returnList);

  // ── 9) 新建退货 ──────────────────────────────────────
  routes.set('POST subcontract/return/create', async (input) => {
    const b = bodyOf(input);
    const dispatchNo = need(str(b.dispatchNo), 'dispatchNo');
    const qty = n(b.returnQty);
    if (qty <= 0) throw pageFail('INVALID_QTY', 'returnQty 必须 > 0', 400);
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.outDoCkdCata' and doc->>'djbh'=$2`,
      [currentTenantId(), dispatchNo]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) {
      throw pageFail('DISPATCH_NOT_FOUND', `委外发出单 ${dispatchNo} 不存在`, 404);
    }
    const store = storeOf();
    const idem = str(b.idempotencyKey);
    const key = idem ? `idem:${idem}` : `RT-${dispatchNo}-${Date.now()}`;
    if (idem && await store.has(KIND_SUB_VIEW_RETURN, key)) {
      const cur = await store.get<Record<string, unknown>>(KIND_SUB_VIEW_RETURN, key);
      return { id: key, returnNo: String(cur?.doc.returnNo ?? ''), replayed: true };
    }
    const now = new Date().toISOString();
    const returnNo = `RT-${dispatchNo}-${String(Date.now()).slice(-5)}`;
    await store.insert(KIND_SUB_VIEW_RETURN, key, {
      dispatchNo, returnNo, returnQty: round2(qty),
      returnWeightKg: round2(n(b.returnWeightKg)),
      returnDate: str(b.returnDate) ?? now.slice(0, 10),
      status: 'pending', remark: str(b.remark) ?? '',
      createdAt: now, createdBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.outDoCkdCata', key: dispatchNo },
    });
    return { id: key, returnNo, dispatchNo, returnQty: round2(qty), status: 'pending', replayed: false };
  });

  // ── 11) 返工 / 异常回厂 ──────────────────────────────
  routes.set('GET subcontract/rework', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const wantStatus = str(query?.status);
    const kw = str(query?.keyword);
    const args: unknown[] = [tenantId, ABNORMAL_BZ];
    let kwSql = '';
    if (kw) {
      args.push(`%${kw}%`);
      kwSql = ` and (coalesce(doc->>'djbh','') ilike $${args.length} or coalesce(doc->>'cpdm','') ilike $${args.length})`;
    }
    const rows = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.outDoRkDetails'
          and coalesce(doc->>'bz','') = any($2::text[]) ${kwSql}
        order by coalesce(doc->>'djbh','') desc limit 3000`, args);
    const profiles = await profileNames(pool);
    const store = storeOf();
    const followUps = await store.list<Record<string, unknown>>(KIND_SUB_VIEW_REWORK, { limit: 2000 });
    const fMap = new Map(followUps.map((r) => [r.key, r.doc]));
    const items = rows.rows.map((x) => {
      const id = `${String(x.doc.djbh ?? '')}-${String(x.doc.cx ?? '')}`;
      const f = fMap.get(id);
      return {
        id,
        dispatchNo: String(x.doc.djbh ?? ''),
        recycleBatchNo: String(x.doc.ph ?? ''),
        materialCode: String(x.doc.cpdm ?? ''),
        materialName: profiles.get(String(x.doc.cpdm ?? '')) ?? '',
        quantity: round2(n(x.doc.iQuantity)),
        weightKg: round2(n(x.doc.iWeight)),
        reason: String(x.doc.bz ?? ''),
        status: f ? String(f.status ?? 'open') : 'open',
        lastNote: f ? String(f.note ?? '') : null,
        updatedAt: f ? String(f.updatedAt ?? '') : '',
      };
    }).filter((x) => (wantStatus ? x.status === wantStatus : true));
    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      total: items.length, page, pageSize,
      reasons: ABNORMAL_BZ,
      note: '返工来自 outDoRkDetails.bz 的异常值（实测 5 类），现有数据没有返工单表',
    };
  });

  routes.set('POST subcontract/rework/{}/follow-up', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    const b = bodyOf(input);
    const note = need(str(b.note) ?? str(b.remark), 'note');
    const target = str(b.targetStatus) ?? 'in_progress';
    if (!['open', 'in_progress', 'closed'].includes(target)) {
      throw pageFail('INVALID_STATUS', `targetStatus 只能是 open/in_progress/closed，收到 ${target}`, 400);
    }
    // id 形如 单号-行号：单号部分必须在回厂明细里真实存在
    const djbh = id.split('-').slice(0, -1).join('-');
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.outDoRkDetails' and doc->>'djbh'=$2`,
      [currentTenantId(), djbh]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) {
      throw pageFail('REWORK_NOT_FOUND', `返工记录 ${id} 不存在（单号 ${djbh} 无回厂明细）`, 404);
    }
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_SUB_VIEW_REWORK, id);
    const now = new Date().toISOString();
    await store.put(KIND_SUB_VIEW_REWORK, id, {
      ...(cur?.doc ?? {}),
      reworkId: id, dispatchNo: djbh,
      status: target, note,
      updatedAt: now,
      version: String(Number(cur?.doc.version ?? 0) + 1),
      history: [
        ...((cur?.doc.history as unknown[] | undefined) ?? []),
        { at: now, note, targetStatus: target, by: currentTenantId() },
      ].slice(-30),
      _legacyRef: { kind: 'legacy.full.outDoRkDetails', key: id },
    });
    return { id, status: target, note, updatedAt: now };
  });

  // ── 12) 委外差异（发出 vs 回厂，按单号）─────────────────
  routes.set('GET subcontract/difference', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const args: unknown[] = [tenantId];
    let kwSql = '';
    if (kw) {
      args.push(`%${kw}%`);
      kwSql = ` and (coalesce(h.doc->>'djbh','') ilike $${args.length} or coalesce(h.doc->>'gysdm','') ilike $${args.length})`;
    }
    const rows = await pool.query<{
      djbh: string; supplier: string; issued: string; received: string; date: string; lines: string;
    }>(
      `${SUMMARY_CTE}
       select coalesce(h.doc->>'djbh','') djbh,
              coalesce(h.doc->>'gysdm','') supplier,
              coalesce(ck.w,0)::text issued,
              coalesce(rk.w,0)::text received,
              coalesce(h.doc->>'fsrq','') date,
              coalesce(ck.rows,0)::text lines
         from records_data h
         left join ck on ck.djbh = h.doc->>'djbh'
         left join rk on rk.djbh = h.doc->>'djbh'
        where h.tenant_id=$1 and h.kind='legacy.full.outDoCkdCata' ${kwSql}
        order by 3 desc limit 3000`, args);
    const names = await partyNames(pool);
    // ±1% 内视为称重误差，不算管理差异
    const items = rows.rows.map((x) => {
      const issued = round2(Number(x.issued));
      const received = round2(Number(x.received));
      // 发出侧 iWeight 填充率只有 4,971/6,961：一侧为 0 时百分比会炸出 -694133% 这种数
      // （实测踩到），这种情况标 insufficient，不参与异常判定
      const comparable = issued > 0 && received > 0;
      const diff = round2(issued - received);
      const rate = comparable ? Math.round((diff / issued) * 10000) / 100 : 0;
      return {
        id: x.djbh,
        dispatchNo: x.djbh,
        supplierCode: x.supplier,
        supplierName: names.get(x.supplier) ?? '',
        issuedWeightKg: issued,
        receivedWeightKg: received,
        differenceWeightKg: diff,
        differenceRate: rate,
        unit: 'kg',
        basis: comparable ? ('weight' as const) : ('insufficient' as const),
        abnormal: comparable && Math.abs(rate) > 1,
        lineCount: Number(x.lines),
        updatedAt: x.date,
        // 老库发出/回厂的 cx 不对应，做不了物料级差异
        materialCode: '',
        materialName: '',
      };
    })
      // 排序口径：可比且异常的最该先看；口径异常/不可比的属于数据质量问题，排后面，
      // 否则 -694133% 这类「发出侧按单支重、回厂侧按总重」的行会把真正的管理差异全部挤到后面
      .sort((a, b) => {
        const rank = (x: { basis: string; abnormal: boolean }) =>
          x.basis !== 'weight' ? 2 : x.abnormal ? 0 : 1;
        const d = rank(a) - rank(b);
        return d !== 0 ? d : Math.abs(b.differenceRate) - Math.abs(a.differenceRate);
      });
    const comparableItems = items.filter((x) => x.basis === 'weight');
    const start = (page - 1) * pageSize;
    return {
      rows: items.slice(start, start + pageSize),
      total: items.length,
      page, pageSize,
      summary: {
        orders: items.length,
        comparableOrders: comparableItems.length,
        insufficientOrders: items.length - comparableItems.length,
        abnormalOrders: items.filter((x) => x.abnormal).length,
        totalIssuedKg: round2(comparableItems.reduce((s, x) => s + x.issuedWeightKg, 0)),
        totalReceivedKg: round2(comparableItems.reduce((s, x) => s + x.receivedWeightKg, 0)),
        totalDiffKg: round2(comparableItems.reduce((s, x) => s + x.differenceWeightKg, 0)),
      },
      note: '差异 = 发出重量 − 回厂重量（按单号），|率|>1% 标 abnormal；cx 不可跨单对应，不做物料级',
    };
  });

  // ── 13) 委外在制物料（custody）────────────────────────
  routes.set('GET page/subcontractMaterials', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const supplier = str(query?.supplierId);
    const args: unknown[] = [tenantId];
    let extra = '';
    if (kw) {
      args.push(`%${kw}%`);
      extra += ` and d.doc->>'cpdm' ilike $${args.length}`;
    }
    if (supplier) {
      args.push(supplier);
      extra += ` and h.doc->>'gysdm' = $${args.length}`;
    }
    // 在制 = 发出重量 − 回厂重量（按型材聚合；回厂按型材全量匹配）
    // 回厂重量必须**先预聚合再 join**：写成相关子查询会 42803
    // （subquery uses ungrouped column "d.doc" from outer query）
    const rows = await pool.query<{
      cpdm: string; supplier: string; out_qty: string; back_w: string; out_w: string;
    }>(
      `with back as (
         select coalesce(doc->>'cpdm','') cpdm,
                coalesce(sum(coalesce(nullif(doc->>'iWeight','')::numeric,0)),0)::numeric w
           from records_data where tenant_id=$1 and kind='legacy.full.outDoRkDetails'
          group by 1
       )
       select coalesce(d.doc->>'cpdm','') cpdm,
              coalesce(max(h.doc->>'gysdm'),'') supplier,
              coalesce(sum(coalesce(nullif(d.doc->>'iQuantity','')::numeric,0)),0)::text out_qty,
              coalesce(sum(coalesce(nullif(d.doc->>'iWeight','')::numeric,0)),0)::text out_w,
              coalesce(max(back.w),0)::text back_w
         from records_data d
         left join records_data h on h.tenant_id=d.tenant_id and h.kind='legacy.full.outDoCkdCata'
              and h.doc->>'djbh'=d.doc->>'djbh'
         left join back on back.cpdm = d.doc->>'cpdm'
        where d.tenant_id=$1 and d.kind='legacy.full.outDoCkDetails' ${extra}
        group by d.doc->>'cpdm'
        order by 4 desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    const total = await pool.query<{ c: string }>(
      `select count(distinct d.doc->>'cpdm')::text c
         from records_data d
         left join records_data h on h.tenant_id=d.tenant_id and h.kind='legacy.full.outDoCkdCata'
              and h.doc->>'djbh'=d.doc->>'djbh'
        where d.tenant_id=$1 and d.kind='legacy.full.outDoCkDetails' ${extra}`, args);
    const names = await partyNames(pool);
    // 2026-12-05：规格原来恒空 → 与名称一起从两套主数据取（wlmz.bz / pubclxx.gg）
    const infoMap = await materialInfoMap(pool);
    return {
      items: rows.rows.map((x) => {
        const out = round2(Number(x.out_w));
        const back = round2(Number(x.back_w));
        return {
          id: `CUST-${x.cpdm}`,
          materialCode: x.cpdm,
          materialName: infoMap.get(x.cpdm)?.name ?? '',
          materialNameMissing: !(infoMap.get(x.cpdm)?.name ?? ''),
          spec: infoMap.get(x.cpdm)?.spec ?? '',
          unit: 'kg',
          outsourceQty: out,
          custodyQty: round2(out - back),
          returnedQty: back,
          supplierCode: x.supplier,
          supplierName: names.get(x.supplier) ?? '',
          updatedAt: '',
        };
      }),
      total: Number(total.rows[0]?.c ?? 0), page, pageSize,
      note: '在制 = 发出重量 − 回厂重量；回厂按型材全量匹配（可能跨供应商），仅作参考',
    };
  });

  return routes;
}
