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
  { path: 'incoming-handoff', method: 'GET', kind: 'query' },
  { path: 'incoming-handoff/register', method: 'POST', kind: 'command' },
  { path: 'incoming-handoff/{}/accept', method: 'POST', kind: 'command' },
  { path: 'incoming-handoff/{}/reject', method: 'POST', kind: 'command' },
  { path: 'yield-exception', method: 'GET', kind: 'query' },
  { path: 'page/customerConfirm', method: 'GET', kind: 'query' },
  { path: 'page/customerConfirm/{}/status', method: 'POST', kind: 'command' },
  { path: 'page/spot-balance-freeze', method: 'GET', kind: 'query' },
  { path: 'page/spot-balance-freeze', method: 'POST', kind: 'command' },
  { path: 'page/tooling-design-life', method: 'GET', kind: 'query' },
  { path: 'page/tooling-design-life', method: 'POST', kind: 'command' },
  { path: 'production/demand-dispatched', method: 'GET', kind: 'query' },
  // 2026-12-08：handler 第 898 行已注册 `POST worker-quality-record`，声明表漏了 →
  // 派发层报 `no route`（连域名都没注册），"合格/不良品源头录入"永远打不通。
  { path: 'worker-quality-record', method: 'POST', kind: 'command' },
];

/** 人工定额台账（A1 决策：统计给建议值兜底，人工可改，改了用人工值） */
export const KIND_LABOR_QUOTA = 'laborQuotaManual';
/** 来料跨岗交接台账（A3 决策：新 MES 核心能力，从收货扫码登记开始） */
export const KIND_INCOMING_HANDOFF = 'incomingHandoff';
/** 合格/不良品源头录入（A2 决策：哪个工人哪天出多少合格/不良） */
export const KIND_QUALITY_RECORD = 'workerQualityRecord';
/** 客户工程资料确认台账（A4 决策：手工标记） */
export const KIND_CUSTOMER_CONFIRM = 'customerConfirm';
/** 库存冻结台账（4.1 决策 C：空=无冻结） */
export const KIND_STOCK_FREEZE = 'stockFreeze';
/** 模具设计寿命录入（4.3 决策 A：人工录在用模具） */
export const KIND_MOLD_DESIGN_LIFE = 'moldDesignLife';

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
        '口径：一行 = 一趟车（车牌 + 发货日）。现有数据 xsfhdml 一行是一个发货单，'
        + '一辆车一天送多单时这里合并，cargoSummary 写张数与客户数。'
        + '司机姓名/电话现有数据没有（jsrdm 是接收人代码，不是司机），两列为空。'
        + 'consignmentNo 填的是该车次首张发货单号 —— 现有数据没有托运单号。'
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
    // 全量口径（不受分页/筛选影响）：页面顶部的张数、金额、状态分布必须来自这里，
    // 不能拿已加载的那一页去加（1,601 张，一页最多 200）。
    const sum = rows.reduce((acc, it) => {
      acc.amount += it.amount;
      if (it.status === 'SETTLED') acc.settled += 1; else acc.issued += 1;
      // 注意：handler 里的 dueDate 其实是老库 payDate（付款日），不是票面到期日；
      // 汇总这里也按「有付款日」统计，命名直接用 payDate 避免二次误导。
      if (it.dueDate) {
        acc.withPayDate += 1;
        if (!acc.payMin || it.dueDate < acc.payMin) acc.payMin = it.dueDate;
        if (it.dueDate > acc.payMax) acc.payMax = it.dueDate;
      }
      if (it.issueDate > acc.latestIssue) acc.latestIssue = it.issueDate;
      if (it.drawer) acc.withDrawer += 1;
      return acc;
    }, { amount: 0, settled: 0, issued: 0, withPayDate: 0, payMin: '', payMax: '', latestIssue: '', withDrawer: 0 });
    const summary = {
      bills: rows.length,
      amountTotal: Math.round(sum.amount * 100) / 100,
      settled: sum.settled,
      issued: sum.issued,
      withPayDate: sum.withPayDate,
      payDateCoveragePct: rows.length ? Math.round((sum.withPayDate / rows.length) * 1000) / 10 : 0,
      payDateMin: sum.payMin || null,
      payDateMax: sum.payMax || null,
      latestIssue: sum.latestIssue || null,
      withDrawer: sum.withDrawer,
      payees: new Set(rows.map((x) => x.payee).filter(Boolean)).size,
    };
    return {
      rows: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page,
      pageSize,
      summary,
      note:
        '口径：一行 = 一张票据（hkhl 货款回笼 1,601 行）。'
        + 'billNo 用的是票据ID pjid —— 现有数据票据号 pjhm 实测 0/1,601 全空，pjid 1,601 个唯一值。'
        + '出票行（billBankName）只有 9.5% 有值，到期日（payDate）只有 9.6% 有值，缺的列显示「来源缺失」。'
        + `status 按有无付款日派生：有=已结清、无=已出票（今天 ${today}）；现有数据没有票据状态字段（auditState 全是 00），`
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
        '口径：orderNo = 来料入库单号 rkdh（现有数据 clrkdnr.ddh 订单号实测 0/9,808 全空，rkdh 9,808/9,808 唯一）。'
        + '批次 ph 只有 5.8% 有值、供应商（采购单号 join）0 命中、现有也没有计量单位字段 —— 这三处如实留空。'
        + 'inspectionStatus 默认 PENDING：现有数据没有检验记录表，检验结论是本系统新能力（提交后写 inspectionResult）。',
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
        group by 1
        -- F26/P6：时间倒序，最新完成的项目排最前（原先无排序，首屏是老数据）
        order by max(left(coalesce(doc->>'finishedPmDate',''),10)) desc nulls last`,
      [tenantId]);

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
        diffReason: '待跟进核实（现有数据没有差异原因）',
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
        + '现有数据没有工单号（productionOrderNo 填排产项目号）、没有批次列、没有差异原因、没有负责人——'
        + '这些列留空或按上法解释。跟进是本系统新能力（写 correctionFollowUp），'
        + '注意：完工表只有 3.1% 的行带 prjNo（9,417/307,199），带不上 prjNo 的完工行（多为早期数据）'
        + '不计入本页对照——这是现有数据现状，不是查询遗漏。',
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
    if (!requestId) throw pageFail('E_INVALID_REQUEST_ID', '本次提交缺少提交编号，请刷新页面后重试', 400);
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

  // ── A3 来料跨岗交接（决策：新 MES 核心能力；老库 jsPerson 0/9,808 全空）────
  // 台账驱动：收货人登记「我收到、交给谁」→ 对方 accept/reject。PENDING→ACCEPTED/REJECTED。
  // 没有扫码枪前，页面选人提交就是最小可用形态。
  routes.set('GET incoming-handoff', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const station = str(query?.station) ?? '';
    const tenantId = currentTenantId();
    const all = await storeOf().list<Record<string, unknown>>(KIND_INCOMING_HANDOFF, { limit: 10000 });
    let rows = all.map((r) => ({ id: r.key, ...(r.doc as Record<string, unknown>) })) as Array<Record<string, unknown>>;
    if (station) rows = rows.filter((d) => String(d.toStation ?? '') === station);
    rows.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
    const start = (page - 1) * pageSize;
    return {
      items: rows.slice(start, start + pageSize),
      total: rows.length,
      page,
      pageSize,
      note:
        '来料跨岗交接台账（本系统新能力——现有数据来料 9,808 行没有交接人字段，jsPerson 全空）。'
        + '登记入口：POST incoming-handoff（收货时填物料/数量/交出与接收岗位与人员）。'
        + '接收方在本页 accept/reject 确认——「谁交给谁」从此可追溯。',
    };
  });

  routes.set('POST incoming-handoff/register', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const materialCode = (str(body.materialCode) ?? '').trim();
    const quantity = Number(body.quantity);
    if (!materialCode) throw pageFail('E_MISSING_FIELD', '缺少 materialCode', 400);
    if (!Number.isFinite(quantity) || quantity <= 0) throw pageFail('E_BAD_FIELD', 'quantity 必须为正数', 400);
    const doc: Record<string, unknown> = {
      materialCode,
      materialName: String(body.materialName ?? ''),
      quantity,
      unit: String(body.unit ?? 'kg'),
      fromStation: String(body.fromStation ?? '收货'),
      toStation: String(body.toStation ?? '点验'),
      fromOperator: String(body.fromOperator ?? ''),
      toOperator: String(body.toOperator ?? ''),
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    };
    const id = `HO-${Date.now()}-${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
    await storeOf().insert(KIND_INCOMING_HANDOFF, id, doc);
    return { id, ...doc };
  });

  const handoffAction: HandlerFn = async (input) => {
    const params = (input as { params?: Record<string, string> }).params ?? {};
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const path = (input as { path?: string }).path ?? '';
    const action = path.endsWith('/accept') ? 'accept' : 'reject';
    // router 传的是实际路径（incoming-handoff/<id>/accept），{} 占位段的 id 从 path 解析
    const idFromPath = /^incoming-handoff\/([^/]+)\/(accept|reject)$/.exec(path)?.[1] ?? '';
    const id = str(params['1']) ?? idFromPath ?? str(body.id) ?? '';
    if (!id) throw pageFail('E_INVALID_ID', '缺少交接单 id', 400);
    const store = storeOf();
    const rec = await store.get(KIND_INCOMING_HANDOFF, id).catch(() => null);
    if (!rec) throw pageFail('E_NOT_FOUND', `交接单 ${id} 不存在`, 404);
    const doc = rec.doc as Record<string, unknown>;
    if (String(doc.status) !== 'PENDING') {
      return { id, status: doc.status, idempotentReplay: true };
    }
    doc.status = action === 'accept' ? 'ACCEPTED' : 'REJECTED';
    doc.actionAt = new Date().toISOString();
    await store.put(KIND_INCOMING_HANDOFF, id, doc);
    return { id, status: doc.status, idempotentReplay: false };
  };
  routes.set('POST incoming-handoff/{}/accept', handoffAction);
  routes.set('POST incoming-handoff/{}/reject', handoffAction);

  // ── A2 异常成品率（决策：重量口径先上线 + 源头录入合格/不良）──────────────
  // 口径：按排产项目 prjNo——计划重量(khddPmDetails.ypczl) vs 完工重量(produceFinishDetails.weight)，
  // 与 correction-journey 同源但方向相反（那里看差异，这里看达成率）；低于阈值=异常。
  routes.set('GET yield-exception', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const threshold = Math.min(100, Math.max(0, num(query?.threshold, 90)));
    const tenantId = currentTenantId();

    const plan = await pool.query<{ prj: string; planw: string; cpdm: string }>(
      `select coalesce(doc->>'prjNo','') prj,
              round(sum(nullif(doc->>'ypczl','')::numeric),2)::text planw,
              min(coalesce(doc->>'cpdm','')) cpdm
         from records_data where tenant_id=$1 and kind='legacy.full.khddPmDetails'
          and btrim(coalesce(doc->>'prjNo','')) <> '' group by 1`, [tenantId]);
    const done = await pool.query<{ prj: string; actualw: string }>(
      `select coalesce(doc->>'prjNo','') prj,
              round(sum(nullif(doc->>'weight','')::numeric),2)::text actualw
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          and btrim(coalesce(doc->>'prjNo','')) <> '' group by 1`, [tenantId]);
    const doneMap = new Map(done.rows.map((x) => [x.prj, x]));

    // 源头录入的合格/不良品数（A2 新能力：按 prjNo 关联）
    const qr = await storeOf().list<Record<string, unknown>>(KIND_QUALITY_RECORD, { limit: 10000 });
    const qtyMap = new Map<string, { qualified: number; defect: number }>();
    for (const q of qr) {
      const d = q.doc as { prjNo?: string; qualifiedQty?: number; defectQty?: number };
      const k = String(d.prjNo ?? '');
      if (!k) continue;
      const cur = qtyMap.get(k) ?? { qualified: 0, defect: 0 };
      cur.qualified += Number(d.qualifiedQty ?? 0);
      cur.defect += Number(d.defectQty ?? 0);
      qtyMap.set(k, cur);
    }

    type Row = {
      id: string; lineCode: string; productCode: string; batchNo: string;
      totalCount: number; defectCount: number; yieldRate: number; exceptionReason: string;
      /* 页面设计原样需要的 7 字段（2026-12-09 补齐）：标准成品率 / 偏差 pp / 投入吨 / 损失吨 / 判定 */
      type: string; material: string; std: number | null; act: number | null; dev: number | null;
      input: number; loss: number | null; level: 'normal' | 'warn' | 'bad' | 'unknown' | 'pending';
      actualWeightKg: number | null; planWeightKg: number; pendingFinish: boolean;
    };

    // 标准成品率（product_yield_standard，按产品代码取最新生效的一条）
    const stdRows = await pool.query<{ product_code: string; standard_rate: string; tolerance_pp: string | null }>(
      `select distinct on (product_code) product_code, standard_rate::text, tolerance_pp::text
         from product_yield_standard
        where tenant_id = $1 and status = 'active' and effective_from <= current_date
        order by product_code, effective_from desc`, [tenantId]);
    const stdMap = new Map(stdRows.rows.map((x) => [x.product_code, Number(x.standard_rate)]));
    const tolMap = new Map(stdRows.rows.map((x) => [x.product_code,
      x.tolerance_pp === null ? 2 : Number(x.tolerance_pp)]));

    // 产品名称与材质：排产明细(khddPmDetails)只有 cpdm，名称在订单明细(khddnr)。
    // 实测 470/519 个 cpdm 对应唯一产品名，少数对应 2–4 个（同产品多客户名）。
    const nameRows = await pool.query<{ cpdm: string; nm: string; cnt: string; mat: string }>(
      `select coalesce(doc->>'cpdm','') cpdm,
              min(coalesce(nullif(doc->>'khcpmc',''),'')) nm,
              count(distinct nullif(doc->>'khcpmc',''))::text cnt,
              min(coalesce(nullif(doc->>'clcz',''),'')) mat
         from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr' and coalesce(doc->>'cpdm','') <> ''
        group by 1`, [tenantId]);
    const nameMap = new Map(nameRows.rows.map((x) => [x.cpdm, x]));

    const rows: Row[] = [];
    for (const p of plan.rows) {
      const d = doneMap.get(p.prj);
      const planw = Number(p.planw);
      if (planw <= 0) continue;
      // 有完工记录才算实际率；**没有完工记录 = 尚未完工（未知），不是 0%**
      // 实测：4778 个排产项目里 1113 个在 produceFinishDetails 无记录，
      // 把它们当 0% 会让整页显示「实际 0.0%」，属造假。
      const hasDone = d !== undefined && d !== null;
      const actualw = hasDone ? Number(d.actualw) : null;
      const rate = hasDone ? Math.round((Number(actualw) / planw) * 10000) / 100 : null;
      if (rate !== null && rate >= threshold) continue; // 高于阈值的不是异常
      // 尚未完工的批次保留在列表里（供「全部」查看），但不算异常
      const q = qtyMap.get(p.prj);
      // 标准值与三项派生：无标准就返回 null（页面显示 —），不拿阈值 90 冒充标准
      const stdPct = stdMap.get(p.cpdm) ?? null;
      const tol = tolMap.get(p.cpdm) ?? 2;
      const inputTon = Math.round((planw / 1000) * 1000) / 1000;   // kg → 吨
      let dev: number | null = null;
      let loss: number | null = null;
      let level: Row['level'] = 'unknown';
      // 只有「有完工记录 + 有标准值」才判偏差与损失；缺任一项都不算
      if (stdPct !== null && rate !== null) {
        dev = Math.round((rate - stdPct) * 100) / 100;              // 百分点 pp
        // 损失吨 =（标准 − 实际）× 投入吨；高于标准是好事，记 0 不记负收益
        loss = Math.round(Math.max(0, (stdPct - rate)) / 100 * inputTon * 1000) / 1000;
        const abs = Math.abs(dev);
        level = abs <= 1 ? 'normal' : abs <= tol ? 'warn' : 'bad';
      }
      rows.push({
        id: p.prj,
        lineCode: '',
        productCode: p.cpdm,
        batchNo: p.prj,
        // 件数口径字段：源头录入后才有值；重量口径放进 exceptionReason 说明
        totalCount: q?.qualified ?? 0,
        defectCount: q?.defect ?? 0,
        yieldRate: rate ?? 0,
        actualWeightKg: actualw,
        planWeightKg: planw,
        pendingFinish: !hasDone,
        exceptionReason: hasDone
          ? `重量口径：完工 ${actualw} / 计划 ${planw} kg（达成 ${rate}%）。件数口径待源头录入。`
          : `尚未完工：计划压排 ${planw} kg，完工表无该项目记录，实际成品率未知（不记 0%）。`,
        // 真实产品名与材质（来自 khddnr.khcpmc / clcz），取不到就返回空串，页面显示 —
        type: (() => {
          const n = nameMap.get(p.cpdm);
          if (!n || !n.nm) return '';
          const multi = Number(n.cnt) > 1 ? `（另有 ${Number(n.cnt) - 1} 个客户名）` : '';
          return `${n.nm}${multi}`;
        })(),
        material: (() => { const n = nameMap.get(p.cpdm); return n?.mat || ''; })(),
        std: stdPct,
        act: rate,
        dev,
        input: inputTon,
        loss,
        level: hasDone ? level : 'pending',
      });
    }
    // 排序：真异常优先（bad > warn > unknown > pending），同级按实际成品率升序。
    // 若不这样排，「尚未完工」的批次（rate 记 0）会占满首页，把真正的低成品率批次挤到后面。
    const rank: Record<string, number> = {bad: 0, warn: 1, unknown: 2, pending: 3, normal: 4};
    rows.sort((a, b) => (rank[a.level] ?? 9) - (rank[b.level] ?? 9) || a.yieldRate - b.yieldRate);
    // 2026-12-10：加后端筛选 onlyBad（bad/warn）。
    // 必须**在分页前**过滤——页面若用前端过滤，每页 50 条里只剩几条异常，翻页就失真了。
    const onlyBad = ['1', 'true'].includes(String(query?.onlyBad ?? ''));
    const filtered = onlyBad ? rows.filter((r) => r.level === 'bad' || r.level === 'warn') : rows;
    const start = (page - 1) * pageSize;
    const stdCovered = rows.filter((r) => r.std !== null).length;
    // 各判定档的真实计数（全量，不受分页与 onlyBad 影响）：
    // 页面上的「预警与异常 N / 全部 M」必须用这两个数，不能用当前页行数冒充。
    const countOf = (lv: string) => rows.filter((r) => r.level === lv).length;
    const counts = {
      bad: countOf('bad'),
      warn: countOf('warn'),
      unknown: countOf('unknown'),
      pending: countOf('pending'),
      normal: countOf('normal'),
    };
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      totalAll: rows.length,
      counts,
      onlyBad,
      page,
      pageSize,
      stdCovered,
      note:
        `重量口径成品率（决策 A2）：按排产项目，实际完工重量 ÷ 计划压排重量，低于 ${threshold}% 视为异常。`
        + '**这是产量达成口径，不是质量合格口径**——件数（合格/不良支数）已建源头录入能力'
        + '（POST worker-quality-record：按工人×日期×排产项目记合格与不良数），录入后此处件数列自动有值。'
        + `标准成品率来自 product_yield_standard（按产品代码取最新生效）；当前 ${rows.length} 条异常中 `
        + `${stdCovered} 条有标准值，其余 std/dev/loss 返回 null（页面显示 —，不用阈值 90 冒充标准）。`,
    };
  });

  routes.set('POST worker-quality-record', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const workerCode = (str(body.workerCode) ?? '').trim();
    const date = (str(body.date) ?? '').trim();
    const prjNo = (str(body.prjNo) ?? '').trim();
    const qualifiedQty = Number(body.qualifiedQty ?? 0);
    const defectQty = Number(body.defectQty ?? 0);
    if (!workerCode || !date) throw pageFail('E_MISSING_FIELD', '缺少 workerCode / date', 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw pageFail('E_BAD_FIELD', 'date 应为 YYYY-MM-DD', 400);
    if (qualifiedQty < 0 || defectQty < 0) throw pageFail('E_BAD_FIELD', '数量不能为负', 400);
    if (qualifiedQty + defectQty <= 0) throw pageFail('E_BAD_FIELD', '合格+不良至少一个为正', 400);
    const doc = {
      workerCode, date, prjNo, qualifiedQty, defectQty,
      createdAt: new Date().toISOString(),
    };
    const id = `QR-${workerCode}-${date}${prjNo ? `-${prjNo}` : ''}`;
    await storeOf().put(KIND_QUALITY_RECORD, id, doc);
    return { id, ...doc };
  });

  // ── A4 客户工程资料确认（决策：手工标记）────────────────────────
  routes.set('GET page/customerConfirm', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const docs = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.docFileDetails'
        order by coalesce(doc->>'fileDate','') desc`, [tenantId]);
    const confirms = await storeOf().list<Record<string, unknown>>(KIND_CUSTOMER_CONFIRM, { limit: 10000 });
    const cmap = new Map<string, { status: string; at: string; by: string }>();
    for (const c of confirms) {
      const d = c.doc as { docId?: string; status?: string; at?: string; by?: string };
      const k = String(d.docId ?? '');
      const at = String(d.at ?? '');
      if (k && at > (cmap.get(k)?.at ?? '')) {
        cmap.set(k, { status: String(d.status ?? 'pending'), at, by: String(d.by ?? '') });
      }
    }
    const items = docs.rows.map((x) => {
      const d = x.doc as Record<string, string | undefined>;
      const id = `legacy-${String(d.fileSaveName ?? '')}`.slice(0, 64);
      const c = cmap.get(id);
      return {
        id,
        customerCode: '',
        customerName: String(d.fileCaption ?? '').slice(0, 30),
        projectCode: '',
        projectName: String(d.fileSummary ?? '').slice(0, 40),
        docType: '工程文档',
        docNo: String(d.fileSaveName ?? ''),
        version: String(d.fileVersion ?? ''),
        confirmStatus: c?.status ?? 'pending',
        confirmedAt: c?.at ?? '',
        confirmedBy: c?.by ?? '',
      };
    });
    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      total: items.length,
      page,
      pageSize,
      note:
        '工程文档来自现有数据 docFileDetails（22 行真实文档）；确认状态是本系统新能力——'
        + 'POST page/customerConfirm/{id}/status 手工标记（pending/confirmed/objection）。'
        + '现有数据没有客户确认记录，未标记时显示「待确认」。',
    };
  });

  routes.set('POST page/customerConfirm/{}/status', async (input) => {
    const params = (input as { params?: Record<string, string> }).params ?? {};
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const docId = str(params['1']) ?? str(body.docId) ?? '';
    const status = str(body.status) ?? '';
    if (!docId) throw pageFail('E_INVALID_ID', '缺少 docId', 400);
    if (!['pending', 'confirmed', 'objection'].includes(status)) {
      throw pageFail('E_BAD_FIELD', `status 非法（${status}）`, 400);
    }
    const doc = { docId, status, at: new Date().toISOString(), by: String(body.by ?? '') };
    const id = `${docId}:${Date.now()}`;
    await storeOf().insert(KIND_CUSTOMER_CONFIRM, id, doc);
    return { ok: true, ...doc };
  });

  // ── 4.1 库存冻结台账（决策 C：空=无冻结）────────────────────────
  routes.set('GET page/spot-balance-freeze', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 50));
    const all = await storeOf().list<Record<string, unknown>>(KIND_STOCK_FREEZE, { limit: 10000 });
    const rows = (all.map((r) => ({ id: r.key, ...(r.doc as Record<string, unknown>) })) as Array<Record<string, unknown>>)
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    const start = (page - 1) * pageSize;
    return {
      items: rows.slice(start, start + pageSize),
      total: rows.length,
      page,
      pageSize,
      note:
        '库存冻结台账（决策 4.1=C）。台账为空 = 当前无任何冻结——这是正常态不是缺数据。'
        + '登记入口：POST page/spot-balance-freeze（物料+数量+原因），解冻登记负数冲回或状态翻转。',
    };
  });

  routes.set('POST page/spot-balance-freeze', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const materialCode = (str(body.materialCode) ?? '').trim();
    const quantity = Number(body.quantity);
    const reason = (str(body.reason) ?? '').trim();
    if (!materialCode) throw pageFail('E_MISSING_FIELD', '缺少 materialCode', 400);
    if (!Number.isFinite(quantity) || quantity <= 0) throw pageFail('E_BAD_FIELD', 'quantity 必须为正数', 400);
    if (!reason) throw pageFail('E_MISSING_FIELD', '缺少冻结原因', 400);
    const id = `FZ-${materialCode}-${Date.now()}`;
    const doc = {
      materialCode, materialName: String(body.materialName ?? ''), quantity, quantityUom: 'kg',
      reason, status: 'frozen',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    await storeOf().insert(KIND_STOCK_FREEZE, id, doc);
    return { id, ...doc };
  });

  // ── 4.3 模具设计寿命录入（决策 A：只录在用模具）────────────────
  routes.set('GET page/tooling-design-life', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 50));
    const tenantId = currentTenantId();
    // 在用模具：有外发/维修记录的 + 有试模记录的（真实生产活动），合并去重
    const active = await pool.query<{ mold: string }>(
      `select distinct coalesce(doc->>'mjbh','') mold from records_data
        where tenant_id=$1 and kind='legacy.full.modelInOut' and coalesce(doc->>'mjbh','')<>''
       union
       select distinct coalesce(doc->>'mjbh','') mold from records_data
        where tenant_id=$1 and kind='legacy.full.mjsyjl' and coalesce(doc->>'mjbh','')<>''`, [tenantId]);
    const life = await storeOf().list<Record<string, unknown>>(KIND_MOLD_DESIGN_LIFE, { limit: 10000 });
    const lifeMap = new Map<string, Record<string, unknown>>();
    for (const l of life) lifeMap.set(l.key, l.doc as Record<string, unknown>);
    const items = active.rows
      .map((x) => x.mold)
      .filter(Boolean)
      .map((mold) => {
        const l = lifeMap.get(mold);
        return {
          moldCode: mold,
          designLifeCounts: l ? Number((l as { maxUsageCount?: number }).maxUsageCount ?? 0) : null,
          recordedBy: l ? String((l as { by?: string }).by ?? '') : '',
          recordedAt: l ? String((l as { at?: string }).at ?? '') : '',
        };
      })
      .sort((a, b) => (a.designLifeCounts === null ? 1 : 0) - (b.designLifeCounts === null ? 1 : 0));
    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      total: items.length,
      page,
      pageSize,
      note:
        '在用模具清单（有外发维修或试模记录的模具）+ 设计寿命录入口（决策 4.3=A）。'
        + '**现有数据 1,692 套模具全部没有设计寿命字段**——未录入的显示 null，'
        + '剩余寿命在 tooling-lifecycle 页 = 设计寿命 − 已用模次（未录入则该页显示 —）。',
    };
  });

  routes.set('POST page/tooling-design-life', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const moldCode = (str(body.moldCode) ?? '').trim();
    const maxUsageCount = Number(body.maxUsageCount);
    if (!moldCode) throw pageFail('E_MISSING_FIELD', '缺少 moldCode', 400);
    if (!Number.isFinite(maxUsageCount) || maxUsageCount <= 0 || maxUsageCount > 10_000_000) {
      throw pageFail('E_BAD_FIELD', 'maxUsageCount 必须为正整数（模次）', 400);
    }
    const doc = {
      moldCode, maxUsageCount,
      by: String(body.by ?? ''),
      at: new Date().toISOString(),
    };
    await storeOf().put(KIND_MOLD_DESIGN_LIFE, moldCode, doc);
    return { ok: true, moldCode, maxUsageCount };
  });

  // ── 4.2 已派量（决策 C：建需求↔派工关联）────────────────────────
  // 关联桥（实测）：materialNeedDetails.cldm ↔ produceFinishDetails.wldm（物料码直连），
  // 按需求申请单 sqdh 聚合「已派」= 完工侧重量/笔数。决策 B 的「先计数」也一并给出。
  routes.set('GET production/demand-dispatched', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();

    // 需求侧：按申请单聚合（需求数量 needQuantity）
    const needs = await pool.query<{ sq: string; cldm: string; needq: string }>(
      `select coalesce(doc->>'sqdh','') sq, coalesce(doc->>'cldm','') cldm,
              round(sum(coalesce(nullif(doc->>'needQuantity','')::numeric,0)),2)::text needq
         from records_data where tenant_id=$1 and kind='legacy.full.materialNeedDetails'
          and btrim(coalesce(doc->>'sqdh',''))<>'' and btrim(coalesce(doc->>'cldm',''))<>''
        group by 1,2`, [tenantId]);

    // 已派侧：按 (sqdh, wldm) 聚合完工重量与笔数
    const done = await pool.query<{ sq: string; wldm: string; kg: string; cnt: string }>(
      `select coalesce(doc->>'sqdh','') sq, coalesce(doc->>'wldm','') wldm,
              round(sum(coalesce(nullif(doc->>'weight','')::numeric,0)),2)::text kg,
              count(*)::text cnt
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          and btrim(coalesce(doc->>'sqdh',''))<>'' and btrim(coalesce(doc->>'wldm',''))<>''
        group by 1,2`, [tenantId]);
    const doneMap = new Map(done.rows.map((x) => [`${x.sq}|${x.wldm}`, x]));

    type Row = {
      requestId: string; materialCode: string; neededKg: number;
      dispatchedKg: number; dispatchedCount: number; remainingKg: number;
    };
    const rows: Row[] = [];
    for (const n of needs.rows) {
      const d = doneMap.get(`${n.sq}|${n.cldm}`);
      const needq = Number(n.needq);
      const kg = Number(d?.kg ?? 0);
      const cnt = Number(d?.cnt ?? 0);
      rows.push({
        requestId: n.sq,
        materialCode: n.cldm,
        neededKg: needq,
        dispatchedKg: kg,
        dispatchedCount: cnt,
        remainingKg: Math.round((needq - kg) * 100) / 100,
      });
    }
    rows.sort((a, b) => b.dispatchedCount - a.dispatchedCount);
    const start = (page - 1) * pageSize;
    return {
      items: rows.slice(start, start + pageSize),
      total: rows.length,
      page,
      pageSize,
      note:
        '需求↔派工关联（决策 4.2=C）：桥 = materialNeedDetails.cldm ↔ produceFinishDetails.wldm'
        + '（物料码直连，不经型材绕路；实测需求侧物料 join 完工侧 wldm 命中率 99.5%）。'
        + '已派 KG = 该需求单该物料的完工重量合计；dispatchedCount 是能精确对上的笔数'
        + '（决策 B 的计数口径一并给出）。remainingKg 为负说明超产。',
    };
  });

  return routes;
}
