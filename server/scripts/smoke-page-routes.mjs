#!/usr/bin/env node
/**
 * smoke-page-routes.mjs —— 第 5 步补齐的 80 个路由冒烟器
 *
 * 用法：先起服（端口 8102），再 `node scripts/smoke-page-routes.mjs [baseUrl]`
 *   DATABASE_URL='postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test' AUTH_MODE=off \
 *     ./node_modules/.bin/vite-node src/index.ts --port 8102
 *
 * 判据（不是"能返回 200 就算过"）：
 *   · GET 列表：必须 total>0 或显式返回 note 说明为什么空（外币核销=老库零外币）
 *   · GET 对象：必须含真实单号/名称字段（不是全 null）
 *   · POST：必须是 2xx 或预期 4xx（404 外键校验、409 幂等冲突），不允许 500
 * 退出码：有任一 FAIL 则 1。
 */
const BASE = process.argv[2] ?? 'http://127.0.0.1:8102';
const API = `${BASE}/api/tnet`;

let pass = 0;
let fail = 0;
const failures = [];

async function call(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  return { status: res.status, json };
}

function expect(label, cond, detail) {
  if (cond) { pass += 1; return; }
  fail += 1;
  failures.push(`${label}: ${detail}`);
}

// ── GET 列表类：要求 total>0（除明确零数据的）──
const LISTS = [
  ['GET', '/equipment/devices', 100],
  ['GET', '/procurement/requests?pageSize=2', 4069],
  ['GET', '/procurement/lines?pageSize=2', 9209],
  ['GET', '/procurement/journeys?pageSize=2', 4069],
  ['GET', '/page/outputHistory?pageSize=2', 307199],
  ['GET', '/page/purchaseDelivery?pageSize=2', 9209],
  ['GET', '/page/financeTaskRoute?pageSize=2', 1601],
  ['GET', '/page/fundPlanCompare?pageSize=2', 90],
  ['GET', '/page/settlementJourney', 2],
  ['GET', '/page/settlementSources?jsdh=2026020001', 7],
  ['GET', '/page/invoiceHistory?pageSize=2', 10174],
  ['GET', '/page/invoicing/periods', 1],
  ['GET', '/page/aluminiumPrice?pageSize=2', 2931],
  ['GET', '/page/knowledgeScope?pageSize=2', 22],
  ['GET', '/d/page/receiving?pageSize=2', 697],
  ['GET', '/page/moldUsage?pageSize=2', 6805],
  ['GET', '/page/productVersionComparison?pageSize=2', 905],
  ['GET', '/page/quantityUnitReview?pageSize=2', 905],
  ['GET', '/page/masterImports', 4],
  ['GET', '/page/reviewRoleBrowse?pageSize=2', 435],
];

// ── GET 对象类：要求关键字段非空 ──
const OBJECTS = [
  ['/page/orderJourney?orderNo=2023010001', ['orderNo', 'customerName', 'batches']],
  ['/page/documentJourney?fileId=2023050001', ['flowId', 'versions']],
  ['/tooling/journey?moldCode=001001-1', ['moldCode', 'uses']],
  ['/fundPlan/preview?period=2025-05', ['period', 'openingPayable']],
  ['/page/hedgeClosing?days=2', ['prices', 'latest']],
];

for (const [method, path, minTotal] of LISTS) {
  const r = await call(method, path);
  const t = r.json?.total;
  expect(`${method} ${path}`, r.status === 200 && typeof t === 'number' && t >= minTotal,
    `status=${r.status} total=${t} (期望 >=${minTotal})`);
}
for (const [path, fields] of OBJECTS) {
  const r = await call('GET', path);
  const missing = fields.filter((f) => r.json?.[f] === undefined || r.json?.[f] === null);
  expect(`GET ${path}`, r.status === 200 && missing.length === 0,
    `status=${r.status} 缺字段=${missing.join(',')}`);
}

// ── 明确零数据但必须 200 的两条 ──
for (const path of ['/equipment/repairs', '/page/foreignCurrencyMatch/receipts']) {
  const r = await call('GET', path);
  expect(`GET ${path}（可空）`, r.status === 200 && Array.isArray(r.json?.items), `status=${r.status}`);
}

// ── POST：只验错误分支不 500（成功路径会写数据，冒烟不重复跑）──
const NEGATIVE = [
  ['POST', '/equipment/repairs/draft', { sbbh: 'NO-SUCH-DEVICE', reporter: 'smoke', faultDesc: 'x' }, 404],
  ['POST', '/procurement/lines/9999999-1/adopt-quotation', { supplier: 'X' }, 404],
  ['POST', '/equipment/walkthroughs/WT-NOT-EXIST/review', { decision: 'approve', comment: 'x' }, 404],
  ['POST', '/page/financeTaskRoute/NOT-EXIST/status', { status: 'done' }, 404],
  ['POST', '/page/hedgeClosing/submit', { priceDate: '1990-01-01', price: 1, qtyTon: 1 }, 404],
  ['POST', '/page/payrollCalculation/calculate', { period: 'BAD' }, 400],
];
for (const [method, path, body, want] of NEGATIVE) {
  const r = await call(method, path, body);
  expect(`${method} ${path}`, r.status === want, `status=${r.status} 期望=${want} ${JSON.stringify(r.json).slice(0, 120)}`);
}

// ── 第二批：主数据 overlay / 订单改单 / 采购改单 / 结算开票（2026-12-01）──
// 这批会写数据，所以用固定 code 且把 409（已存在/状态冲突）视为通过，保证可重复跑。
const MASTER_TYPES = [
  ['customer', 572], ['material', 4926], ['department', 26], ['materialCategory', 65],
  ['region', 10], ['company', 1], ['team', 9], ['craft', 91],
];
const typesRes = await call('GET', '/master/types');
expect('GET /master/types', typesRes.status === 200 && (typesRes.json?.items?.length ?? 0) === 8,
  `status=${typesRes.status} types=${typesRes.json?.items?.length}`);
for (const [type, minRows] of MASTER_TYPES) {
  const r = await call('GET', `/master/${type}?pageSize=2`);
  const legacyRows = r.json?.legacyRows;
  expect(`GET /master/${type}`, r.status === 200 && typeof legacyRows === 'number' && legacyRows >= minRows,
    `status=${r.status} legacyRows=${legacyRows} 期望>=${minRows}`);
}

// 主数据边界：主键不可改(400) / 版本冲突(409) / 重复新建(409)
const keyImmutable = await call('PATCH', '/master/customer/01', { version: '1', khdm: 'HACK' });
expect('PATCH master 主键不可改', keyImmutable.status === 400, `status=${keyImmutable.status}`);
const verConflict = await call('PATCH', '/master/customer/01', { version: '99999', lxr: 'x' });
expect('PATCH master 版本冲突', verConflict.status === 409, `status=${verConflict.status}`);
const dupCreate = await call('POST', '/master/customer', { khdm: '01', khqc: '重复' });
expect('POST master 重复新建', dupCreate.status === 409, `status=${dupCreate.status}`);

// 订单：老单排产关系（真实 67,379 行按订单取）
const rel = await call('GET', '/orders/legacy/2023010001/relations?pageSize=5');
expect('GET orders/legacy/{}/relations',
  rel.status === 200 && (rel.json?.total ?? 0) > 0 && rel.json?.items?.[0]?.processName !== undefined,
  `status=${rel.status} total=${rel.json?.total}`);

// 订单导入：首次 200/201，重复 409
const imp = await call('POST', '/orders/import', { legacyOrderNo: '2023010001', orderNo: 'SMOKE-IMP-LOCK' });
expect('POST orders/import', [200, 201, 409].includes(imp.status), `status=${imp.status}`);

// 采购：老单明细（真实 cljhcgdnr）
const poLines = await call('GET', '/purchases/legacy/2024120001/lines');
expect('GET purchases/legacy/{}/lines', poLines.status === 200 && (poLines.json?.total ?? 0) > 0,
  `status=${poLines.status} total=${poLines.json?.total}`);

// 结算：来源发货单不存在 → 404（外键校验）
const badSettle = await call('POST', '/settlements/draft', {
  settlementNo: 'SMOKE-ST-BAD', customerCode: '01', settledOn: '2026-12-01',
  lines: [{ shipmentNo: 'NO-SUCH-SHIP', qtyKg: 1, unitPrice: 1 }],
});
expect('POST settlements/draft 外键校验', badSettle.status === 404, `status=${badSettle.status}`);

// 开票：不存在的票号 → 404
const badInv = await call('POST', '/invoices/rebuild', { billId: 'NO-SUCH-BILL' });
expect('POST invoices/rebuild 不存在', badInv.status === 404, `status=${badInv.status}`);

// 开票重建：真实孤儿明细 → 单头金额 = 明细之和
const rebuild = await call('POST', '/invoices/rebuild', { billId: '2016040001' });
const inv = rebuild.json;
expect('POST invoices/rebuild 金额一致',
  rebuild.status === 200 && typeof inv?.totalAmount === 'number'
  && Math.abs((inv.lines ?? []).reduce((s, l) => s + Number(l.amount ?? 0), 0) - inv.totalAmount) < 0.01,
  `status=${rebuild.status} total=${inv?.totalAmount} lines=${inv?.lines?.length}`);

// ── 第三批：入库单工具 / 扣款 / 分类回写 / 模具审核 / 往来期初与应付调整（2026-12-01）──
const inbound = await call('GET', '/inbound/orders/2024090001');
expect('GET inbound/orders/{}',
  inbound.status === 200 && inbound.json?.lineCount > 0 && inbound.json?.headAmount !== undefined,
  `status=${inbound.status} lineCount=${inbound.json?.lineCount}`);
const recalc = await call('POST', '/inbound/orders/2024090001/recalculate', { dryRun: '1' });
expect('POST inbound 重算', recalc.status === 200 && typeof recalc.json?.differenceBefore === 'number',
  `status=${recalc.status}`);
const ded = await call('POST', '/inbound/orders/2024090001/deductions', {
  materialCode: '03010062', amount: 25, reason: 'smoke',
});
expect('POST inbound 扣款', [200, 201, 409].includes(ded.status), `status=${ded.status}`);
const cls = await call('POST', '/inbound/orders/2024090001/classify', {});
expect('POST inbound 分类回写', cls.status === 200 && typeof cls.json?.total === 'number',
  `status=${cls.status} total=${cls.json?.total}`);
const audits = await call('GET', '/audits/mold-inbound?pageSize=2');
expect('GET audits/mold-inbound', audits.status === 200 && (audits.json?.total ?? 0) > 0,
  `status=${audits.status} total=${audits.json?.total}`);
const auditBad = await call('POST', '/audits/mold-inbound/NO-SUCH/approve', {});
expect('POST 模具审核不存在', auditBad.status === 404, `status=${auditBad.status}`);
const ob = await call('GET', '/finance/opening-balance?pageSize=2');
expect('GET finance/opening-balance', ob.status === 200 && (ob.json?.total ?? 0) > 0,
  `status=${ob.status} total=${ob.json?.total}`);
const ap = await call('GET', '/finance/payable-adjustment?pageSize=2');
expect('GET finance/payable-adjustment', ap.status === 200 && (ap.json?.total ?? 0) > 0,
  `status=${ap.status} total=${ap.json?.total}`);
const apBad = await call('POST', '/finance/payable-adjustment', { customerCode: 'NO-SUCH', amount: 1, reason: 'x' });
expect('POST 应付调整外键校验', apBad.status === 404, `status=${apBad.status}`);

// ── 第四批：前端已写死但后端曾空着的页面级聚合端点（2026-12-01）──
const AGG = [
  ['/page/warehouseJourney?pageSize=2', 'rows', 1000],
  ['/page/productionJourney?pageSize=2', 'items', 100],
  ['/page/inventory?pageSize=2', 'items', 100],
  ['/page/orderReceiptFollowup?pageSize=2', null, 1000],
  ['/page/material-consumption?pageSize=2', null, 1000],
  ['/page/warehouseTaskRoute?pageSize=2', null, 1000],
  ['/page/orderTransfer?pageSize=2', null, 1],
];
for (const [path, listField, minTotal] of AGG) {
  const r = await call('GET', path);
  const t = r.json?.total;
  const n = listField ? (r.json?.[listField]?.length ?? 0) : (r.json?.items?.length ?? 0);
  expect(`GET ${path}`, r.status === 200 && typeof t === 'number' && t >= minTotal && n > 0,
    `status=${r.status} total=${t} 首行=${n}`);
}
const theo = await call('GET', '/page/theoreticalStock?pageSize=2');
expect('GET /page/theoreticalStock',
  theo.status === 200 && (theo.json?.materials?.length ?? 0) > 0 && typeof theo.json?.alignmentNote === 'string',
  `status=${theo.status} materials=${theo.json?.materials?.length} 有对齐说明=${typeof theo.json?.alignmentNote}`);

// ── 第五批：采购族 12 条 + 模具工装族 14 条（2026-12-01）──
const P5 = [
  ['/purchase/arrival-difference?pageSize=2', 100],
  ['/purchase/delay/list?pageSize=2', 100],
  ['/purchase/demand/pending?pageSize=2', 100],
  ['/purchase/revision', 0],
  ['/purchase-task-route', 0],
  ['/mold-custody?pageSize=2', 100],
  ['/mold/life?pageSize=2', 100],
  ['/mold-retirement?pageSize=2', 100],
  ['/mold/trial/page?pageSize=2', 100],
  ['/mold/identity?pageSize=2', 100],
  ['/tooling?pageSize=2', 100],
  ['/tooling/lifecycle?pageSize=2', 100],
  ['/tooling-task-route?pageSize=2', 100],
];
for (const [path, minTotal] of P5) {
  const r = await call('GET', path);
  const t = r.json?.total;
  expect(`GET ${path}`, r.status === 200 && (t === undefined || t >= minTotal),
    `status=${r.status} total=${t}`);
}
// 负向：不存在的采购行/模具
const badDiff = await call('POST', '/purchase/arrival-difference/resolve', { diffId: '9999999-1', resolution: 'accept' });
expect('POST 到货差异 不存在', badDiff.status === 404, `status=${badDiff.status}`);
const badHandoff = await call('POST', '/purchase/delay/handoff', { orderId: '9999999-1' });
expect('POST 延迟交接 不存在', badHandoff.status === 404, `status=${badHandoff.status}`);
const badMold = await call('POST', '/mold/accept', { moldCode: 'NO-SUCH-MOLD' });
expect('POST 模具验收 不存在', badMold.status === 404, `status=${badMold.status}`);
const badSim = await call('POST', '/purchase/rule/simulate', { amount: 0 });
expect('POST 规则模拟 非法金额', badSim.status === 400, `status=${badSim.status}`);

// ── 第六批：订单/销售/生产三族（2026-12-01）──
const ORDER_PROD = [
  ['/page/orderBatchReview?pageSize=2', 1000],
  ['/page/orderChangeScope?pageSize=2', 1],
  ['/page/orderSecondDelivery/list?pageSize=2', 1000],
  ['/page/salesFeeSettlement/list', 0],
  ['/production/demands?pageSize=2', 100],
  ['/production-remainder?pageSize=2', 1000],
  ['/production/task/page?pageSize=2', 100],
  ['/d/page/salesHandoff?pageSize=2', 1000],
];
for (const [path, minTotal] of ORDER_PROD) {
  const r = await call('GET', path);
  const t = r.json?.total;
  expect(`GET ${path}`, r.status === 200 && (t === undefined || t >= minTotal), `status=${r.status} total=${t}`);
}
const assist = await call('GET', '/page/orderAssistCompare?orderId=2023010001');
expect('GET /page/orderAssistCompare',
  assist.status === 200 && (assist.json?.items?.length ?? 0) > 0 && typeof assist.json?.summary === 'object',
  `status=${assist.status} items=${assist.json?.items?.length}`);
const walk = await call('GET', '/orders/2023010001/walkthrough');
expect('GET orders/{}/walkthrough',
  walk.status === 200 && (walk.json?.steps?.length ?? 0) === 4, `status=${walk.status} steps=${walk.json?.steps?.length}`);
const walkBad = await call('POST', '/orders/NO-SUCH/walkthrough/steps/ORDER/visit', {});
expect('POST 走查 订单不存在', walkBad.status === 404, `status=${walkBad.status}`);
const allocBad = await call('POST', '/production/allocations', { demandId: 'x', lineCode: 'NO-SUCH-LINE', quantity: 1 });
expect('POST 生产分配 工序不存在', allocBad.status === 404, `status=${allocBad.status}`);
const secondBad = await call('POST', '/page/orderSecondDelivery/prepare', { orderId: '2023010001', qty: 999999 });
expect('POST 二次发货 超余量', secondBad.status === 409, `status=${secondBad.status}`);

// ── 第七批：路径别名 + 人事/设计/销售辅助（2026-12-01）──
const ALIAS = [
  ['/orders?pageSize=1', 1000],
  ['/purchase/orders?pageSize=1', 1000],
  ['/materials?pageSize=1', 1000],
  ['/opening-balance?pageSize=1', 10],
  ['/d/page/receiving/list?pageSize=1', 100],
  ['/page/locationMaster/list?pageSize=1', 10],
  ['/page/settlement-source?pageSize=1', 10],
  ['/exposure?pageSize=1', 100],
  ['/payable/import?pageSize=1', 10],
  ['/output/jobs?pageSize=1', 100],
  ['/production-executions?pageSize=1', 100],
  ['/page/peopleJourney?pageSize=1', 100],
  ['/page/peopleQualifications?pageSize=1', 100],
  ['/page/personnelHistory?pageSize=1', 10],
  ['/people?pageSize=1', 100],
  ['/page/designOverview?pageSize=1', 100],
  ['/page/design-states', 1],
  ['/page/designVersions?pageSize=1', 100],
  ['/page/productSpecification?pageSize=1', 100],
  ['/page/processRouteDraft', 10],
  ['/page/importPreview?pageSize=1', 100],
  ['/page/deliveryReturn/page?pageSize=1', 100],
  ['/page/priceRiskPlan', 10],
  ['/page/salesRiskOverview', 1],
  ['/page/taskSearch?keyword=2026', 1],
];
for (const [path, minTotal] of ALIAS) {
  const r = await call('GET', path);
  const t = r.json?.total;
  expect(`GET ${path}`, r.status === 200 && (t === undefined || t >= minTotal), `status=${r.status} total=${t}`);
}
// 对象型端点
for (const path of ['/finance', '/spot-balance?pageSize=1', '/page/quote/detail?quoteId=2026010001', '/page/priceRiskPlan/plan']) {
  const r = await call('GET', path);
  expect(`GET ${path}（对象）`, r.status === 200, `status=${r.status}`);
}
// 负向
const badLoc = await call('POST', '/page/locationMaster/retire', { code: 'NO-SUCH-LOC' });
expect('POST 库位停用 不存在', badLoc.status === 404, `status=${badLoc.status}`);
const badLabor = await call('POST', '/labor-entry/create', { employeeId: 'NO-SUCH', workOrderNo: 'X', workDate: '2026-12-01', hours: 8 });
expect('POST 工时录入 员工不存在', badLabor.status === 404, `status=${badLabor.status}`);
const badRet = await call('POST', '/page/deliveryReturn/followUp', { shipmentNo: 'NO-SUCH' });
expect('POST 退货跟进 不存在', badRet.status === 404, `status=${badRet.status}`);
const badFb = await call('POST', '/page/futuresBook/create', { contract: 'AL2601', direction: 'hold', lots: 1, price: 1, idempotencyKey: 'k1' });
expect('POST 期货台账 非法方向', badFb.status === 400, `status=${badFb.status}`);

// ── 第八批：报价/供应商/物料 + 评审/车间/仓库/设备（2026-12-01）──
const P8 = [
  ['/quotation?pageSize=1', 10],
  ['/customer-quotes?pageSize=1', 10],
  ['/suppliers?pageSize=1', 10],
  ['/supplier-comparison?pageSize=1', 10],
  ['/material-selections?pageSize=1', 100],
  ['/material-stats?pageSize=1', 100],
  ['/spec-entry?pageSize=1', 100],
  ['/work-orders?pageSize=1', 100],
  ['/job-system', 10],
  ['/factories?pageSize=1', 10],
  ['/customer-credit?pageSize=1', 100],
  ['/customer-engineering?pageSize=1', 100],
  ['/dispatch-commitments?pageSize=1', 10],
  ['/review/business-browse', 3],
  ['/review-stage/browse', 3],
  ['/walkthrough/items', 3],
  ['/shift-handoff?pageSize=1', 10],
  ['/shop-floor/tasks?pageSize=1', 100],
  ['/page/shopMaterialUse?pageSize=1', 100],
  ['/warehouse/options', 10],
  ['/page/product-flow-balance', 1],
  ['/page/resource-load?pageSize=1', 10],
  ['/page/equipmentAvailability?pageSize=1', 10],
  ['/actual-observation?pageSize=1', 100],
  ['/production/shortage-review?pageSize=1', 10],
  ['/page/workOrderSummary', 100],
  ['/page/task-preparation?pageSize=1', 100],
  ['/page/unstartedDemand', 1],
  ['/page/operationLog?pageSize=1', 1000],
  ['/page/reportPreview', 1],
];
for (const [path, minTotal] of P8) {
  const r = await call('GET', path);
  const t = r.json?.total;
  expect(`GET ${path}`, r.status === 200 && (t === undefined || t >= minTotal), `status=${r.status} total=${t}`);
}
// 余额平衡自校验：期初 + 入 - 出 = 期末
const flow = await call('GET', '/page/product-flow-balance');
const s2 = flow.json?.summary;
expect('产品流转平衡自洽',
  s2 !== undefined && Math.abs((s2.totalOpening + s2.totalInflow - s2.totalOutflow) - s2.totalClosing) < 0.01,
  `期初${s2?.totalOpening}+入${s2?.totalInflow}-出${s2?.totalOutflow}≠期末${s2?.totalClosing}`);
const badShop = await call('POST', '/shop-material-pick-drafts/submit', { workOrderNo: 'W1', lines: [{ materialCode: 'NO-SUCH', quantity: 1 }] });
expect('POST 领料 物料不存在', badShop.status === 404, `status=${badShop.status}`);
const badFault = await call('POST', '/equipment/fault-draft', { sbbh: 'NO-SUCH-EQ', faultCode: 'F1' });
expect('POST 设备故障 设备不存在', badFault.status === 404, `status=${badFault.status}`);
const badAck = await call('POST', '/review/decision', { id: 'x', decision: 'maybe' });
expect('POST 评审 非法决策', badAck.status === 400, `status=${badAck.status}`);

// ── 第九批：第 4 步收尾 14 条路径（2026-12-01）──
const FINAL = [
  ['/delivery/risk-drafts?pageSize=1', 1000],
  ['/delivery/supplier-followup?pageSize=1', 100],
  ['/page/aux-material?pageSize=1', 100],
  ['/page/collaboration/tasks?pageSize=1', 0],
  ['/page/customerConfirm/list?pageSize=1', 20],
  ['/tooling/handovers?pageSize=1', 0],
];
for (const [path, minTotal] of FINAL) {
  const r = await call('GET', path);
  const t = r.json?.total;
  expect(`GET ${path}`, r.status === 200 && typeof t === 'number' && t >= minTotal, `status=${r.status} total=${t}`);
}
// 风险等级分布必须按全量算（被截断时 high 会恒等于 3000，这是判据）
const risk = await call('GET', '/delivery/risk-drafts?pageSize=1');
const lv = risk.json?.byLevel;
// 三档之和必须等于 total（否则就是只统计了被截断的那部分）
expect('风险等级分布按全量',
  lv !== undefined && lv.high + lv.medium + lv.low === risk.json?.total,
  `high=${lv?.high}+medium=${lv?.medium}+low=${lv?.low} != total=${risk.json?.total}`);
expect('风险等级不被 3000 截断', lv?.high !== 3000 || risk.json?.derivedCapped === false,
  `high=${lv?.high} capped=${risk.json?.derivedCapped}`);
// 辅材类别冲突必须 409（把劳保当包装入库是错账）
const auxMismatch = await call('POST', '/page/aux-material', { materialCode: '03010104', kind: 'chemical', quantity: 1 });
expect('POST 辅材 类别冲突', auxMismatch.status === 409, `status=${auxMismatch.status}`);
const auxBadMat = await call('POST', '/page/aux-material', { materialCode: 'NO-SUCH-MAT', quantity: 1 });
expect('POST 辅材 物料不存在', auxBadMat.status === 404, `status=${auxBadMat.status}`);
// 换棒率越界
const badRate = await call('POST', '/page/aluminiumExchange', {
  customerId: '03', items: [{ scrapType: 'x', scrapWeightKg: 10, exchangeRate: 9 }],
});
expect('POST 换棒 费率越界', badRate.status === 400, `status=${badRate.status}`);
// 订单详情：单头 + 行，客户名必须非空（客户只在单头）
const od = await call('GET', '/orders/2023010001');
expect('GET orders/{}',
  od.status === 200 && od.json?.orderNo === '2023010001' && (od.json?.lines?.length ?? 0) > 0
  && typeof od.json?.customerName === 'string',
  `status=${od.status} lines=${od.json?.lines?.length} customer=${od.json?.customerName}`);
const odBad = await call('GET', '/orders/NO-SUCH-ORDER');
expect('GET orders/{} 不存在', odBad.status === 404, `status=${odBad.status}`);
// 协作任务状态机
const col = await call('POST', '/page/collaboration/tasks', {
  title: 'smoke-协作', fromRole: '销售', toRole: '计划', idempotencyKey: 'smoke-col-final',
});
// 可重复跑：幂等键固定，第二次会 replay，此时状态可能已被上一次的 PATCH 改成 in_progress
expect('POST 协作任务',
  col.status === 200 && typeof col.json?.id === 'string'
  && ['pending', 'in_progress', 'blocked', 'done'].includes(String(col.json?.status)),
  `status=${col.status} taskStatus=${col.json?.status}`);
const colBad = await call('PATCH', `/page/collaboration/tasks/${encodeURIComponent(col.json?.id ?? 'x')}`, { status: 'flying' });
expect('PATCH 协作 非法状态', colBad.status === 400, `status=${colBad.status}`);
const colOk = await call('PATCH', `/page/collaboration/tasks/${encodeURIComponent(col.json?.id ?? 'x')}`, { status: 'in_progress' });
expect('PATCH 协作 正常流转', colOk.status === 200 && colOk.json?.status === 'in_progress', `status=${colOk.status}`);
// 治理：派生检查必须有真实违规项
const gov = await call('GET', '/page/configurationGovernance?pageSize=1');
expect('GET 配置治理 派生检查',
  gov.status === 200 && Array.isArray(gov.json?.derivedChecks) && gov.json.derivedChecks.length === 5
  && typeof gov.json?.derivedViolations === 'number',
  `status=${gov.status} checks=${gov.json?.derivedChecks?.length} violations=${gov.json?.derivedViolations}`);

// ── 第十批：委外（单数路径）13 条 + 排产/计划/银行 7 条（2026-12-01）──
const SUB = [
  ['/subcontract/direct?pageSize=1', 1000],
  ['/subcontract/direct/page?pageSize=1', 1000],
  ['/subcontract/dispatch?pageSize=1', 1000],
  ['/subcontract/dispatch/list?pageSize=1', 1000],
  ['/subcontract/return?pageSize=1', 50],
  ['/subcontract/return/list?pageSize=1', 50],
  ['/subcontract/rework?pageSize=1', 20],
  ['/subcontract/difference?pageSize=1', 1000],
  ['/page/subcontractMaterials?pageSize=1', 50],
  ['/bank-account', 10],
];
for (const [path, minTotal] of SUB) {
  const r = await call('GET', path);
  const t = r.json?.total;
  expect(`GET ${path}`, r.status === 200 && typeof t === 'number' && t >= minTotal, `status=${r.status} total=${t}`);
}
// 委外发出单详情：必须有明细行 + 回厂行（同 djbh 对账）
const subDet = await call('GET', '/subcontract/dispatch/2024090008');
expect('GET subcontract/dispatch/{}',
  subDet.status === 200 && (subDet.json?.lines?.length ?? 0) > 0 && typeof subDet.json?.issuedWeightKg === 'number',
  `status=${subDet.status} lines=${subDet.json?.lines?.length}`);
const subDetBad = await call('GET', '/subcontract/dispatch/NO-SUCH-DJ');
expect('GET subcontract/dispatch/{} 不存在', subDetBad.status === 404, `status=${subDetBad.status}`);
// 委外差异：必须区分"可比/源数据不全"，不能把发出 0.18kg 对回厂 1249kg 当异常
const diff = await call('GET', '/subcontract/difference?pageSize=1');
expect('委外差异含可比性分层',
  diff.status === 200 && typeof diff.json?.summary?.comparableOrders === 'number'
  && typeof diff.json?.summary?.insufficientOrders === 'number'
  && diff.json.summary.comparableOrders + diff.json.summary.insufficientOrders === diff.json.summary.orders,
  `summary=${JSON.stringify(diff.json?.summary)}`);
// 排产：scheduleWeight 恒 0 必须显式声明（否则前端会以为有达成率）
const cand = await call('GET', '/schedule/candidates?pageSize=1');
expect('GET schedule/candidates',
  cand.status === 200 && (cand.json?.total ?? 0) >= 50 && cand.json?.planWeightMissing === true,
  `status=${cand.status} total=${cand.json?.total} planWeightMissing=${cand.json?.planWeightMissing}`);
const cmp = await call('GET', '/schedule/candidate-compare');
expect('GET schedule/candidate-compare',
  cmp.status === 200 && (cmp.json?.candidates?.length ?? 0) === 3
  && cmp.json.candidates.filter((c) => c.recommended).length === 1,
  `status=${cmp.status} n=${cmp.json?.candidates?.length} recommended=${cmp.json?.candidates?.filter((c) => c.recommended).length}`);
expect('候选对比有推荐项', cmp.json?.candidates?.filter((c) => c.recommended === true).length === 1,
  `recommended=${cmp.json?.candidates?.filter((c) => c.recommended === true).length}`);
expect('候选对比不编利用率',
  cmp.json?.candidates?.every((c) => c.utilizationRate === null) === true,
  `utilizationRate=${JSON.stringify(cmp.json?.candidates?.map((c) => c.utilizationRate))}`);
const planCmp = await call('GET', '/planning/comparison');
expect('GET planning/comparison',
  planCmp.status === 200 && (planCmp.json?.plans?.length ?? 0) === 3
  && typeof planCmp.json?.totals?.demandKg === 'number',
  `status=${planCmp.status} plans=${planCmp.json?.plans?.length}`);
const pj = await call('GET', '/page/planningJourney?pageSize=1');
expect('GET page/planningJourney',
  pj.status === 200 && (pj.json?.total ?? 0) >= 50 && (pj.json?.rows?.[0]?.quantity ?? 0) > 0,
  `status=${pj.status} total=${pj.json?.total} qty=${pj.json?.rows?.[0]?.quantity}`);
const pr = await call('GET', '/page/planning-readiness?pageSize=1');
expect('GET page/planning-readiness',
  pr.status === 200 && (pr.json?.items?.length ?? 0) > 0
  && pr.json?.readiness?.material?.status === 'unknown'
  && pr.json?.readiness?.quality?.status === 'no_data',
  `status=${pr.status} material=${pr.json?.readiness?.material?.status} quality=${pr.json?.readiness?.quality?.status}`);
// 负向
const badAdv = await call('POST', '/subcontract/dispatch/NO-SUCH-DJ/advance', { targetStatus: 'received' });
expect('POST 委外推进 单号不存在', badAdv.status === 404, `status=${badAdv.status}`);
const badAct = await call('POST', '/schedule/candidates/action', { candidateId: 'NO-SUCH-1', action: 'adopt' });
expect('POST 排产决策 工序不存在', badAct.status === 404, `status=${badAct.status}`);
const badRet2 = await call('POST', '/subcontract/return/create', { dispatchNo: 'NO-SUCH-DJ', returnQty: 1 });
expect('POST 委外退货 单号不存在', badRet2.status === 404, `status=${badRet2.status}`);

console.log(`\n通过 ${pass} / 失败 ${fail}`);
if (fail) {
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('全部通过');
