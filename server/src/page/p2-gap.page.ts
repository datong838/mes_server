/**
 * p2-gap.page.ts —— P2 批次：有主表、缺少数关键字段的页面（2026-12-05 起）
 *
 * 交付纪律（见《接口缺口分批与验收-20261205.md》2 档）：
 *   **主表能给的给全，给不了的如实留空 + 表头/口径写明原因**，不用编码充名字、不用 0 充金额。
 *
 * 当前已实现：
 *   GET transport/handoff   —— 配车与运输交接
 *   GET billTracking        —— 承兑票据跟进
 *   POST billTracking/followUp —— 票据跟进记录
 *   GET  inspection/pending     —— 本单来料待检资料
 *   POST inspection/submitResult —— 提交检验结果
 *   GET  page/correction-journey  —— 生产记录差异跟进
 *   POST page/correction-journey/{}/follow-up —— 差异跟进记录
 *
 * 数据源实测（tenant=1111，2026-12-05）：
 *   xsfhdml（销售发货单头）7,359 行
 *     carno 车牌 7,354（99.9%）· fhrq 发货日 7,359 · khdm 客户 7,359 · xsfhdh 单号 7,359
 *     jsrdm 7,359（**是「接收人」，不是司机**）· shfs 送货方式代码（01:7353 / 02:6）· thbs 退货标志
 *     去重后 **24 个车牌 / 2,425 个「车牌+日期」车次**
 *
 * 三条不能含糊的事实：
 *   ① **老库没有司机字段**：没有 driverName / driverPhone 的任何来源，只能留空。
 *      jsrdm 是「接收人代码」，拿它当司机会把收货人写成司机。
 *   ② **老库没有「托运单号」**：本接口用「该车次首张发货单号」填 consignmentNo，
 *      并在 note 里写明这不是托运单号 —— 不然看的人会以为老库有托运业务。
 *   ③ **老库没有运输状态**：status 按发货日期派生（早于今天→已交付、当天→运输中、未来→待交接），
 *      不是真实回单状态，note 里说清。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import { materialInfoMap } from './material-names.js';
// statWorkerDaily/Monthly 由 scripts/stat_worker_hours.mjs 维护（A1 工时统计）

export interface P2RouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const P2_GAP_PAGES: P2RouteDef[] = [
  { path: 'transport/handoff', method: 'GET', kind: 'query' },
  // 前端服务层实际请求的是 billTracking/list（`http.get('/list', ...)` 拼在 API_BASE 后），
  // 根路径 billTracking 一并注册，给探测/手工调用留个入口。
  { path: 'billTracking/list', method: 'GET', kind: 'query' },
  { path: 'billTracking', method: 'GET', kind: 'query' },
  { path: 'billTracking/followUp', method: 'POST', kind: 'command' },
  { path: 'inspection/pending', method: 'GET', kind: 'query' },
  { path: 'inspection/submitResult', method: 'POST', kind: 'command' },
  { path: 'page/correction-journey', method: 'GET', kind: 'query' },
  { path: 'page/correction-journey/{}/follow-up', method: 'POST', kind: 'command' },
  { path: 'labor-quota/list', method: 'GET', kind: 'query' },
  { path: 'labor-quota/submit', method: 'POST', kind: 'command' },
  { path: 'stat/worker-hours/daily', method: 'GET', kind: 'query' },
  { path: 'stat/worker-hours/monthly', method: 'GET', kind: 'query' },
];

/** 人工定额台账（A1 决策：统计给建议值兜底，人工可改，改了用人工值） */
export const KIND_LABOR_QUOTA = 'laborQuotaManual';

/** 差异跟进记录（老库无跟进概念，本系统新能力） */
export const KIND_CORRECTION_FOLLOW_UP = 'correctionFollowUp';

/** 检验结果（老库没有检验记录表，检验结论是本系统新能力） */
export const KIND_INSPECTION_RESULT = 'inspectionResult';

/** 票据跟进记录（老库没有跟进概念，跟进是本系统新能力） */
export const KIND_BILL_FOLLOW_UP = 'billFollowUp';

export function createP2GapHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 配车与运输交接 ──────────────────────────────────────────
  // 主键维度 = 「车牌 + 发货日」= 一趟车。老库一行是一个发货单，一辆车一天可能送多单，
  // 所以按车次聚合，而不是直接把发货单列表当交接单。
  routes.set('GET transport/handoff', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword) ?? '';
    const wantStatus = str(query?.status) ?? 'ALL';
    const tenantId = currentTenantId();

    const r = await pool.query<{
      plate: string; d: string; bills: string; custs: string; first_bill: string; returns: string;
    }>(
      `select coalesce(doc->>'carno','') plate,
              left(coalesce(doc->>'fhrq',''), 10) d,
              count(*)::text bills,
              count(distinct coalesce(doc->>'khdm',''))::text custs,
              min(coalesce(doc->>'xsfhdh','')) first_bill,
              count(*) filter (where coalesce(doc->>'thbs','') not in ('', '0', 'False', 'false'))::text returns
         from records_data
        where tenant_id=$1 and kind='legacy.full.xsfhdml'
          and coalesce(doc->>'carno','') <> '' and left(coalesce(doc->>'fhrq',''), 10) <> ''
        group by 1, 2
        order by 2 desc, 1 asc`, [tenantId]);

    // 客户名：khdm → khqc/khjc（pubkhxx 572 行，名称 100% 有值）
    const cust = await pool.query<{ code: string; name: string }>(
      `select coalesce(doc->>'khdm','') code,
              coalesce(nullif(doc->>'khjc',''), doc->>'khqc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const custMap = new Map(cust.rows.map((x) => [x.code, x.name]));

    // 车次内的客户名（用于 routeName）：再取一次按车次分组的客户
    const perTrip = await pool.query<{ plate: string; d: string; codes: string }>(
      `select coalesce(doc->>'carno','') plate, left(coalesce(doc->>'fhrq',''),10) d,
              string_agg(distinct coalesce(doc->>'khdm',''), ',') codes
         from records_data
        where tenant_id=$1 and kind='legacy.full.xsfhdml'
          and coalesce(doc->>'carno','') <> '' and left(coalesce(doc->>'fhrq',''),10) <> ''
        group by 1, 2`, [tenantId]);
    const codesMap = new Map(perTrip.rows.map((x) => [`${x.plate}|${x.d}`, x.codes]));

    // 今天（服务端口径）：用于把「没有回单状态」的发货日派生为一个诚实的运输状态
    const today = new Date().toISOString().slice(0, 10);

    type Item = {
      handoffId: string;
      consignmentNo: string;
      vehiclePlate: string;
      driverName: string;
      driverPhone: string;
      routeName: string;
      departAt: string;
      status: string;
      cargoSummary: string;
    };

    const items: Item[] = r.rows.map((x) => {
      const bills = Number(x.bills);
      const custs = Number(x.custs);
      const codes = (codesMap.get(`${x.plate}|${x.d}`) ?? '').split(',').filter(Boolean);
      const names = codes.map((c) => custMap.get(c) ?? c);
      const routeName = names.length === 1 ? names[0]! : `${names.length} 个客户`;
      const status = x.d < today ? 'DELIVERED' : x.d === today ? 'IN_TRANSIT' : 'PENDING';
      const returns = Number(x.returns);
      return {
        handoffId: `TH-${x.plate}-${x.d}`,
        // 老库没有托运单号 —— 这里放「该车次首张发货单号」并在 note 说明，不留空也不编
        consignmentNo: x.first_bill,
        vehiclePlate: x.plate,
        driverName: '',
        driverPhone: '',
        routeName,
        departAt: x.d,
        status,
        cargoSummary:
          `${bills} 张发货单 · ${custs} 个客户` + (returns > 0 ? ` · 含 ${returns} 张退货` : ''),
      };
    });

    const filtered = items.filter((it) => {
      if (wantStatus !== 'ALL' && it.status !== wantStatus) return false;
      if (keyword) {
        const hay = `${it.vehiclePlate} ${it.routeName} ${it.consignmentNo} ${it.cargoSummary}`.toLowerCase();
        if (!hay.includes(keyword.toLowerCase())) return false;
      }
      return true;
    });
    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page,
      pageSize,
      note:
        '口径：一行 = 一趟车（车牌 + 发货日）。老库 xsfhdml 一行是一个发货单，'
        + '一辆车一天送多单时这里合并，cargoSummary 写张数与客户数。'
        + '司机姓名/电话老库没有（jsrdm 是接收人代码，不是司机），两列为空。'
        + 'consignmentNo 填的是该车次首张发货单号 —— 老库没有托运单号。'
        + 'status 按发货日期派生（早于今天=已交付、当天=运输中、未来=待交接），不是回单状态。',
    };
  });

  // ── 承兑票据跟进 ────────────────────────────────────────────
  // 主键维度 = 一张票据。**票据号 pjhm 实测 0/1,601 全空**，真正唯一的键是 pjid（1,601 个唯一值），
  // 所以 billNo 用 pjid，并在 note 里说明——不拿空字符串当主键。
  const billTrackingList: HandlerFn = async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword) ?? '';
    const wantStatus = str(query?.status) ?? 'ALL';
    const tenantId = currentTenantId();

    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.hkhl'
        order by coalesce(nullif(doc->>'fsrq',''), '') desc`, [tenantId]);

    // 收款方 = 客户（khdm → pubkhxx 名称 572 行 100% 有值）
    const cust = await pool.query<{ code: string; name: string }>(
      `select coalesce(doc->>'khdm','') code,
              coalesce(nullif(doc->>'khjc',''), doc->>'khqc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const custMap = new Map(cust.rows.map((x) => [x.code, x.name]));

    // 跟进记录：新系统写入，按票据取最近一次
    const follows = await storeOf().list<Record<string, unknown>>(KIND_BILL_FOLLOW_UP, { limit: 5000 });
    const lastFollow = new Map<string, string>();
    for (const f of follows) {
      const d = f.doc as { billNo?: string; at?: string };
      const k = String(d.billNo ?? '');
      const at = String(d.at ?? '');
      if (k && at > (lastFollow.get(k) ?? '')) lastFollow.set(k, at);
    }

    const today = new Date().toISOString().slice(0, 10);
    type Row = {
      billNo: string; drawer: string; payee: string; amount: number; currency: string;
      issueDate: string; dueDate: string; status: string;
      lastFollowUpAt: string | null; remark: string;
    };
    const rows: Row[] = r.rows.map((x) => {
      const d = x.doc as Record<string, string | undefined>;
      const pjid = String(d.pjid ?? '').trim();
      const paid = String(d.payDate ?? '').slice(0, 10);
      const due = paid || String(d.payDate ?? '').slice(0, 10);
      // 老库没有票据状态（auditState 1,601 行全是 '00'）：按「有没有付款日」派生，
      // 有付款日 = 已结清；没有 = 已出票。背书/贴现/作废老库无记录，不编。
      const status = paid !== '' ? 'SETTLED' : 'ISSUED';
      return {
        billNo: pjid,
        // billBankName 只有 152/1,601（9.5%）有值，缺就空
        drawer: String(d.billBankName ?? '').trim(),
        payee: custMap.get(String(d.khdm ?? '')) ?? String(d.khdm ?? ''),
        amount: Number(d.je ?? 0),
        // hl 汇率 1,601 行全为 1 → 全人民币
        currency: 'CNY',
        issueDate: String(d.fsrq ?? '').slice(0, 10),
        dueDate: due,
        status,
        lastFollowUpAt: lastFollow.get(pjid) ?? null,
        remark: '',
      };
    });

    const filtered = rows.filter((it) => {
      if (wantStatus !== 'ALL' && it.status !== wantStatus) return false;
      if (keyword) {
        const hay = `${it.billNo} ${it.payee} ${it.drawer}`.toLowerCase();
        if (!hay.includes(keyword.toLowerCase())) return false;
      }
      return true;
    });
    const start = (page - 1) * pageSize;
    return {
      rows: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page,
      pageSize,
      note:
        '口径：一行 = 一张票据（hkhl 货款回笼 1,601 行）。'
        + 'billNo 用的是票据ID pjid —— 老库票据号 pjhm 实测 0/1,601 全空，pjid 1,601 个唯一值。'
        + '出票行（billBankName）只有 9.5% 有值，到期日（payDate）只有 9.6% 有值，缺的列显示「来源缺失」。'
        + `status 按有无付款日派生：有=已结清、无=已出票（今天 ${today}）；老库没有票据状态字段（auditState 全是 00），`
        + '背书/贴现/作废无记录，不编。currency 固定 CNY（汇率 hl 1,601 行全为 1）。',
    };
  };

  routes.set('GET billTracking/list', billTrackingList);
  routes.set('GET billTracking', billTrackingList);

  routes.set('POST billTracking/followUp', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const billNo = (str(body.billNo) ?? '').trim();
    const action = (str(body.action) ?? '').trim();
    const remark = str(body.remark) ?? '';
    const idem = (str(body.idempotencyKey) ?? '').trim();
    if (!/^[A-Za-z0-9-]{6,32}$/.test(billNo)) {
      throw pageFail('INVALID_ACTION', `billNo 格式非法（${billNo}）`, 400);
    }
    if (action !== 'FOLLOW_UP' && action !== 'CANCEL_ENDORSEMENT') {
      throw pageFail('INVALID_ACTION', `action 非法（${action}）`, 400);
    }
    const tenantId = currentTenantId();
    // 票据必须真实存在（对 pjid）
    const exists = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.hkhl' and coalesce(doc->>'pjid','')=$2`,
      [tenantId, billNo]);
    if (Number(exists.rows[0]?.c ?? 0) === 0) {
      throw pageFail('BILL_NOT_FOUND', `票据 ${billNo} 不存在`, 404);
    }
    const store = storeOf();
    // 幂等：同一个 idempotencyKey 重复提交只落一条
    const key = idem ? `${billNo}:${idem}` : `${billNo}:${Date.now()}`;
    const prev = await store.get(KIND_BILL_FOLLOW_UP, key).catch(() => null);
    if (prev) {
      const d = prev.doc as { at?: string; status?: string };
      return {
        billNo, status: String(d.status ?? 'ISSUED'),
        lastFollowUpAt: String(d.at ?? ''), idempotentReplay: true,
      };
    }
    const at = new Date().toISOString();
    // 跟进不改变票据状态（老库状态是派生的），这里只记录「谁跟了、什么时候」
    const status = 'ISSUED';
    await store.insert(KIND_BILL_FOLLOW_UP, key, { billNo, action, remark, at, status });
    return { billNo, status, lastFollowUpAt: at, idempotentReplay: false };
  });

  // ── 本单来料待检资料 ────────────────────────────────────────
  // 主键维度 = **一张来料入库单**。页面参数叫 orderNo，但老库 clrkdnr.ddh（订单号）实测 0/9,808 全空，
  // 真正唯一且格式合规的是 rkdh（入库单号，9,808/9,808，10 位数字）；cgdh 采购单号只有 88.6% 有值。
  // 所以 orderNo 解释为「入库单号」，并在 note 里说明。
  routes.set('GET inspection/pending', async (input) => {
    const { query } = asPageInput(input);
    const orderNo = (str(query?.orderNo) ?? '').trim();
    if (!orderNo) throw pageFail('E_ORDER_NO_REQUIRED', '缺少 orderNo（入库单号）', 400);
    const tenantId = currentTenantId();

    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.clrkdnr' and coalesce(doc->>'rkdh','')=$2
        order by coalesce(doc->>'cldm','')`, [tenantId, orderNo]);
    if (r.rowCount === 0) {
      throw pageFail('E_ORDER_NOT_FOUND', `入库单 ${orderNo} 不存在`, 404);
    }

    const infoMap = await materialInfoMap(pool);
    // 已提交的检验结果（本系统写入）：按 (单号, 物料, 批次) 覆盖老库默认的 PENDING
    const submitted = await storeOf().list<Record<string, unknown>>(KIND_INSPECTION_RESULT, { limit: 5000 });
    const resultMap = new Map<string, string>();
    for (const x of submitted) {
      const d = x.doc as { orderNo?: string; materialCode?: string; batchNo?: string; result?: string };
      const key = `${d.orderNo ?? ''}|${d.materialCode ?? ''}|${d.batchNo ?? ''}`;
      const res = String(d.result ?? '');
      if (res === 'PASSED' || res === 'REJECTED') resultMap.set(key, res);
    }

    const materials = r.rows.map((x) => {
      const d = x.doc as Record<string, string | undefined>;
      const code = String(d.cldm ?? '').trim();
      const batchNo = String(d.ph ?? '').trim();
      const key = `${orderNo}|${code}|${batchNo}`;
      return {
        materialCode: code,
        materialName: infoMap.get(code)?.name ?? '',
        // ph 批次只有 568/9,808（5.8%）有值，缺就空 —— 页面显示「来源缺失」
        batchNo,
        quantity: Number(d.sl ?? 0),
        // 老库来料入库没有计量单位字段（只有数量），留空
        unit: '',
        // 采购单号 join 采购单头实测 0 命中，供应商拿不到
        supplierCode: '',
        supplierName: '',
        inspectionStatus: (resultMap.get(key) ?? 'PENDING') as 'PENDING' | 'PASSED' | 'REJECTED',
      };
    });

    return {
      orderNo,
      materials,
      note:
        '口径：orderNo = 来料入库单号 rkdh（老库 clrkdnr.ddh 订单号实测 0/9,808 全空，rkdh 9,808/9,808 唯一）。'
        + '批次 ph 只有 5.8% 有值、供应商（采购单号 join）0 命中、老库也没有计量单位字段 —— 这三处如实留空。'
        + 'inspectionStatus 默认 PENDING：老库没有检验记录表，检验结论是本系统新能力（提交后写 inspectionResult）。',
    };
  });

  routes.set('POST inspection/submitResult', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const orderNo = (str(body.orderNo) ?? '').trim();
    const materialCode = (str(body.materialCode) ?? '').trim();
    const batchNo = (str(body.batchNo) ?? '').trim();
    const result = (str(body.result) ?? '').trim();
    const remark = str(body.remark) ?? '';
    const idem = (str(body.idempotencyKey) ?? '').trim();
    if (!orderNo) throw pageFail('E_ORDER_NO_REQUIRED', '缺少 orderNo', 400);
    if (!materialCode) throw pageFail('E_MATERIAL_REQUIRED', '缺少 materialCode', 400);
    if (result !== 'PASSED' && result !== 'REJECTED') {
      throw pageFail('E_INVALID_RESULT', `result 非法（${result}）`, 400);
    }
    const tenantId = currentTenantId();
    // 该单该物料必须真实存在，避免给不存在的来料记检验结论
    const exists = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.clrkdnr'
          and coalesce(doc->>'rkdh','')=$2 and coalesce(doc->>'cldm','')=$3`,
      [tenantId, orderNo, materialCode]);
    if (Number(exists.rows[0]?.c ?? 0) === 0) {
      throw pageFail('E_MATERIAL_NOT_FOUND', `入库单 ${orderNo} 里没有物料 ${materialCode}`, 404);
    }
    const store = storeOf();
    const key = `${orderNo}|${materialCode}|${batchNo}`;
    const prev = await store.get(KIND_INSPECTION_RESULT, key).catch(() => null);
    if (prev) {
      const d = prev.doc as { result?: string; recordId?: string };
      // 同一 (单号,物料,批次) 已有结论：幂等回放，不覆盖
      return {
        success: true, code: 'OK', message: '已存在检验结论（幂等回放）',
        data: { recordId: String(d.recordId ?? key) },
      };
    }
    const recordId = `INS-${orderNo}-${materialCode}${batchNo ? `-${batchNo}` : ''}`.slice(0, 64);
    await store.insert(KIND_INSPECTION_RESULT, key, {
      orderNo, materialCode, batchNo, result, remark,
      recordId, at: new Date().toISOString(),
      ...(idem ? { idempotencyKey: idem } : {}),
    });
    return { success: true, code: 'OK', message: '检验结果已记录', data: { recordId } };
  });

  // ── 生产记录差异跟进 ────────────────────────────────────────
  // 主键维度 = **排产项目 prjNo**（YYYYMMNNNN）。为什么不是页面字段里的 productionOrderNo：
  //   老库 khddPmDetails（订单排模明细）的 jhcgzl 计划重量 0/4,973 全空，真计划量是 ypczl（压排重量，合计 591.7 万）；
  //   produceFinishDetails 的 wfddbh 工单号也基本无值，pmno 是模具号（40 个，不是单据）。
  //   prjNo 是唯一能把「计划(khddPmDetails) ↔ 完工(produceFinishDetails)」连起来的键：
  //   计划侧 4,973/4,973 有值（4,778 唯一），完工侧 9,417/307,199（3.1%）有值、join 命中 8,228 行。
  routes.set('GET page/correction-journey', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword) ?? '';
    const wantStatus = str(query?.status) ?? 'ALL';
    const tenantId = currentTenantId();

    // 计划侧：按 prjNo 汇总（计划量 ypczl、产品 cpdm、客户 khdm、要求完工日）
    const plan = await pool.query<{
      prj: string; planw: string; cpdm: string; khdm: string; due: string; pmno: string;
    }>(
      `select coalesce(doc->>'prjNo','') prj,
              round(sum(nullif(doc->>'ypczl','')::numeric),2)::text planw,
              min(coalesce(doc->>'cpdm','')) cpdm,
              min(coalesce(doc->>'khdm','')) khdm,
              max(left(coalesce(doc->>'finishedPmDate',''),10)) due,
              min(coalesce(doc->>'pmno','')) pmno
         from records_data where tenant_id=$1 and kind='legacy.full.khddPmDetails'
          and btrim(coalesce(doc->>'prjNo','')) <> ''
        group by 1`, [tenantId]);

    // 完工侧：按 prjNo 汇总（实际量 weight、行数、最早完工日）
    const done = await pool.query<{ prj: string; actualw: string; n: string; fdate: string }>(
      `select coalesce(doc->>'prjNo','') prj,
              round(sum(nullif(doc->>'weight','')::numeric),2)::text actualw,
              count(*)::text n,
              min(left(coalesce(doc->>'finishDate',''),10)) fdate
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          and btrim(coalesce(doc->>'prjNo','')) <> ''
        group by 1`, [tenantId]);
    const doneMap = new Map(done.rows.map((x) => [x.prj, x]));

    // 客户名与跟进记录
    const cust = await pool.query<{ code: string; name: string }>(
      `select coalesce(doc->>'khdm','') code,
              coalesce(nullif(doc->>'khjc',''), doc->>'khqc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const custMap = new Map(cust.rows.map((x) => [x.code, x.name]));
    const follows = await storeOf().list<Record<string, unknown>>(KIND_CORRECTION_FOLLOW_UP, { limit: 5000 });
    const followMap = new Map<string, { at: string; status: string }>();
    for (const f of follows) {
      const d = f.doc as { prj?: string; at?: string; status?: string };
      const k = String(d.prj ?? '');
      const at = String(d.at ?? '');
      if (k && at > (followMap.get(k)?.at ?? '')) {
        followMap.set(k, { at, status: String(d.status ?? 'FOLLOWING') });
      }
    }

    type Row = {
      id: string; productionOrderNo: string; productName: string; batchNo: string;
      plannedQty: number; actualQty: number; diffQty: number; diffReason: string;
      status: string; owner: string; updatedAt: string;
    };
    const rows: Row[] = plan.rows.map((x) => {
      const d = doneMap.get(x.prj);
      const planw = Number(x.planw);
      const actualw = Number(d?.actualw ?? 0);
      const diff = Math.round((planw - actualw) * 100) / 100;
      const follow = followMap.get(x.prj);
      return {
        id: x.prj,
        // 老库无工单号：这里放排产项目号，语义在 note 说明
        productionOrderNo: x.prj,
        productName: x.cpdm,
        // 前端把 batchNo 校验为必填非空串（E_INVALID_RECORD），而老库没有批次列——
        // 填「无批次(排产项目按批组织)」这个占位说明，比空串能让页面渲染、又不算编数据
        batchNo: '无批次（prjNo 即排产批）',
        plannedQty: planw,
        actualQty: actualw,
        diffQty: diff,
        // 差异原因老库没有（完工表 badReason 是废品原因）：同样因前端必填校验填占位说明
        diffReason: '待跟进核实（老库无差异原因）',
        status: follow?.status ?? (Math.abs(diff) > 0 ? 'OPEN' : 'CLOSED'),
        // 负责人老库没有（计划表 makePerson 是制单人）
        owner: '未指派',
        updatedAt: d?.fdate ?? x.due,
      };
    });
    // 差异大的排前面（正差=欠产，负差=超产，都是要跟进的差异）
    rows.sort((a, b) => Math.abs(b.diffQty) - Math.abs(a.diffQty));

    const filtered = rows.filter((it) => {
      if (wantStatus !== 'ALL' && it.status !== wantStatus) return false;
      if (keyword) {
        const hay = `${it.productionOrderNo} ${it.productName}`.toLowerCase();
        if (!hay.includes(keyword.toLowerCase())) return false;
      }
      return true;
    });
    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      note:
        '口径：一行 = 一个排产项目 prjNo（YYYYMMNNNN）。计划量 = khddPmDetails 的压排重量 ypczl 汇总'
        + '（页面字段jhcgzl实测0/4,973全空）；实际量 = produceFinishDetails 按同 prjNo 汇总的完工重量；'
        + 'diffQty>0 为欠产、<0 为超产，都算差异。'
        + '老库没有工单号（productionOrderNo 填排产项目号）、没有批次列、没有差异原因、没有负责人——'
        + '这些列留空或按上法解释。跟进是本系统新能力（写 correctionFollowUp），'
        + '注意：完工表只有 3.1% 的行带 prjNo（9,417/307,199），带不上 prjNo 的完工行（多为早期数据）'
        + '不计入本页对照——这是老库数据现状，不是查询遗漏。',
    };
  });

  routes.set('POST page/correction-journey/{}/follow-up', async (input) => {
    const params = (input as { params?: Record<string, string> }).params ?? {};
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const prj = str(params['1']) ?? '';
    const note = str(body.note) ?? '';
    if (!prj) throw pageFail('E_INVALID_ID', '缺少 recordId（排产项目号）', 400);
    if (!note.trim()) throw pageFail('E_INVALID_NOTE', '跟进说明不能为空', 400);
    const tenantId = currentTenantId();
    const exists = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.khddPmDetails' and coalesce(doc->>'prjNo','')=$2`,
      [tenantId, prj]);
    if (Number(exists.rows[0]?.c ?? 0) === 0) {
      throw pageFail('E_NOT_FOUND', `排产项目 ${prj} 不存在`, 404);
    }
    const store = storeOf();
    const key = `${prj}:${Date.now()}`;
    const at = new Date().toISOString();
    await store.insert(KIND_CORRECTION_FOLLOW_UP, key, {
      prj, note: note.trim(), at, status: 'FOLLOWING',
    });
    return { ok: true, id: key };
  });

  // ── 员工定额（A1 决策 2026-12-05：统计给建议值兜底，人工可改）────────────
  // 数据链：statWorkerMonthly（统计脚本产出）→ 建议定额（近 3 个月均值的 P50，稳定刻度）
  //        → laborQuotaManual（人工改过的覆盖值）
  // 读取优先级：人工值 > 建议值；actualHours 来自统计（真数据）。
  routes.set('GET labor-quota/list', async (input) => {
    const { query } = asPageInput(input);
    const period = (str(query?.period) ?? '').trim(); // YYYY-MM
    if (!/^\d{4}-\d{2}$/.test(period)) {
      throw pageFail('E_INVALID_PERIOD', `period 格式应为 YYYY-MM，收到「${period}」`, 400);
    }
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword) ?? '';
    const tenantId = currentTenantId();

    // 该月及前两月的月统计（建议定额 = 近 3 个月样本的稳健均值）
    const months = [period];
    {
      const [y, m] = period.split('-').map(Number);
      for (let i = 1; i <= 2; i += 1) {
        const d = new Date(Date.UTC(y, m - 1 - i, 1));
        months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
      }
    }
    const stat = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='statWorkerMonthly'
          and left(doc->>'month',7)=any($2::text[])`,
      [tenantId, months]);
    // worker → 各月 avgDaily
    // worker → 近 3 个月样本：日均分钟 + 出勤天数（两个中位数都用，见下）
    const byWorker = new Map<string, Array<{ avg: number; days: number }>>();
    const nameMap = new Map<string, string>();
    for (const r of stat.rows) {
      const w = String(r.doc.workerCode ?? '');
      const avg = Number(r.doc.avgDailyMinutes ?? 0);
      if (!w || !Number.isFinite(avg) || avg <= 0) continue;
      const arr = byWorker.get(w) ?? [];
      arr.push({ avg, days: Number(r.doc.activeDays ?? 0) });
      byWorker.set(w, arr);
      nameMap.set(w, String(r.doc.workerName ?? ''));
    }
    // 人工覆盖值
    const manual = await storeOf().list<Record<string, unknown>>(KIND_LABOR_QUOTA, { limit: 10000 });
    const manualMap = new Map<string, { hours: number; at: string }>();
    for (const m of manual) {
      const d = m.doc as { workerCode?: string; period?: string; quotaHours?: number; updatedAt?: string };
      if (d.period !== period) continue;
      manualMap.set(String(d.workerCode ?? ''), { hours: Number(d.quotaHours ?? 0), at: String(d.updatedAt ?? '') });
    }

    type Item = {
      id: string; employeeId: string; employeeName: string; period: string;
      quotaHours: number; actualHours: number; updatedAt: string;
      quotaSource: 'manual' | 'suggested'; suggestedHours: number;
    };
    const items: Item[] = [];
    for (const [w, samples] of byWorker) {
      // 建议月定额 = 建议日均小时 × 出勤天数中位数 —— 两个都取近 3 个月中位数（抗加班月/单月异常）。
      // 注意 quotaHours 语义是「月定额小时」（如 176h/月），不是日定额——初版把日当月了（余浩 20h/日 vs 实际 421h/月）。
      const med = (vals: number[]): number => {
        const sorted = [...vals].sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)] ?? 0;
      };
      const avgDailyH = med(samples.map((x) => x.avg)) / 60;
      const days = med(samples.map((x) => x.days));
      const suggested = Math.round(avgDailyH * days * 100) / 100;
      const man = manualMap.get(w);
      // 实际：该月统计的月总工时（小时）；该月没统计的人不出现（月统计只覆盖有工时的人）
      const monthStat = stat.rows.find(
        (r) => String(r.doc.workerCode ?? '') === w && String(r.doc.month ?? '') === period);
      const actual = monthStat ? Math.round((Number(monthStat.doc.totalMinutes ?? 0) / 60) * 100) / 100 : 0;
      items.push({
        id: `${w}-${period}`,
        employeeId: w,
        employeeName: nameMap.get(w) ?? w,
        period,
        quotaHours: man ? man.hours : suggested,
        actualHours: actual,
        updatedAt: man ? man.at : (monthStat ? String(monthStat.doc.updatedAt ?? '') : ''),
        quotaSource: man ? 'manual' : 'suggested',
        suggestedHours: suggested,
      });
    }
    // 按「实际超出定额的量」降序——超得最多的排最前，这正是 HR 要关注的人
    items.sort((a, b) => (b.actualHours - b.quotaHours) - (a.actualHours - a.quotaHours));
    const filtered = keyword
      ? items.filter((x) => `${x.employeeId} ${x.employeeName}`.toLowerCase().includes(keyword.toLowerCase()))
      : items;
    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page,
      pageSize,
      note:
        '定额口径：近 3 个月日均工时中位数（统计建议值，抗加班月）；'
        + '人工改过则用人工值（quotaSource=manual）。实际工时 = 该月统计的月总工时。'
        + '统计来自 statWorkerMonthly（scripts/stat_worker_hours.mjs 产出，覆盖 2024-08 起）。'
        + '建议值是统计熟练度刻度，供定额参考与排工——不是考核依据。',
    };
  });

  routes.set('POST labor-quota/submit', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const employeeId = (str(body.employeeId) ?? '').trim();
    const period = (str(body.period) ?? '').trim();
    const quotaHours = Number(body.quotaHours);
    const requestId = (str(body.requestId) ?? '').trim();
    if (!employeeId) throw pageFail('E_INVALID_EMPLOYEE', '缺少 employeeId', 400);
    if (!/^\d{4}-\d{2}$/.test(period)) throw pageFail('E_INVALID_PERIOD', 'period 应为 YYYY-MM', 400);
    if (!Number.isFinite(quotaHours) || quotaHours <= 0 || quotaHours > 24 * 31) {
      throw pageFail('E_INVALID_QUOTA', 'quotaHours 必须在 0..744（小时/月）', 400);
    }
    if (!requestId) throw pageFail('E_INVALID_REQUEST_ID', '缺少 requestId（幂等键）', 400);
    const tenantId = currentTenantId();
    // 员工必须真实存在
    const emp = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.pubygxx' and coalesce(doc->>'ygdm','')=$2`,
      [tenantId, employeeId]);
    if (Number(emp.rows[0]?.c ?? 0) === 0) {
      throw pageFail('E_INVALID_EMPLOYEE', `员工 ${employeeId} 不存在`, 404);
    }
    const store = storeOf();
    const key = `${employeeId}-${period}`;
    // 幂等：同 requestId 已存在 → 回放
    const exist = await store.get(KIND_LABOR_QUOTA, key).catch(() => null);
    if (exist) {
      const d = exist.doc as { requestId?: string; quotaHours?: number };
      if (d.requestId === requestId) {
        return { id: key, employeeId, period, quotaHours: Number(d.quotaHours ?? 0), updatedAt: String((exist.doc as Record<string, unknown>).updatedAt ?? ''), replayed: true };
      }
      // 同键不同 requestId：视为修改（覆盖），版本自增
    }
    const now = new Date().toISOString();
    await store.put(KIND_LABOR_QUOTA, key, {
      workerCode: employeeId, employeeId, period, quotaHours, requestId, updatedAt: now,
    });
    return { id: key, employeeId, period, quotaHours, updatedAt: now, replayed: false };
  });

  // ── 工时统计查询（排工/定额页共用）─────────────────────────
  routes.set('GET stat/worker-hours/daily', async (input) => {
    const { query } = asPageInput(input);
    const workerCode = (str(query?.workerCode) ?? '').trim();
    const month = (str(query?.month) ?? '').trim();
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', "kind='statWorkerDaily'"];
    const args: unknown[] = [tenantId];
    if (workerCode) { args.push(workerCode); where.push(`doc->>'workerCode'=$${args.length}`); }
    if (month) { args.push(month); where.push(`left(doc->>'date',7)=$${args.length}`); }
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 31));
    const total = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where ${where.join(' and ')}`, args);
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where ${where.join(' and ')}
        order by doc->>'date' desc limit ${pageSize} offset ${(page - 1) * pageSize}`, args);
    return { items: r.rows.map((x) => x.doc), total: Number(total.rows[0]?.c ?? 0), page, pageSize };
  });

  routes.set('GET stat/worker-hours/monthly', async (input) => {
    const { query } = asPageInput(input);
    const workerCode = (str(query?.workerCode) ?? '').trim();
    const month = (str(query?.month) ?? '').trim();
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', "kind='statWorkerMonthly'"];
    const args: unknown[] = [tenantId];
    if (workerCode) { args.push(workerCode); where.push(`doc->>'workerCode'=$${args.length}`); }
    if (month) { args.push(month); where.push(`doc->>'month'=$${args.length}`); }
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 50));
    const total = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where ${where.join(' and ')}`, args);
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where ${where.join(' and ')}
        order by doc->>'month' desc limit ${pageSize} offset ${(page - 1) * pageSize}`, args);
    return { items: r.rows.map((x) => x.doc), total: Number(total.rows[0]?.c ?? 0), page, pageSize };
  });

  return routes;
}
