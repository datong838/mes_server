/**
 * index.ts —— M2 入口：起服 + 预加载 + 启动自检（2026-11-29，收口修正版）。
 *
 * 启动自检（任一失败即 exit 1，不带病起服）：
 *  1. 路由表：契约 594 条（不是 605——11 条幽灵 api 无 schema，见 M2 v5）
 *  2. REST 登记 239 条（M2 全部 NOT_MAPPED/NO_CONTRACT，可打 0 条）
 *  3. handler：manifest 139 = 注册 126 + 需接库 13（NEEDS_REPOSITORY），preload 失败必须为 0
 *  4. **可路由 = 注册 ∩ 契约 = 123**（139 里有 3 条是幽灵 api 的 handler，路由表没有它们）
 *
 * 收口教训（2026-11-29）：原版只断言「139/139 预加载成功」，把 3 条死注册和 13 条需接库
 * 全埋在同一个数字里，看起来全绿。现在四个数字分开断言，任何一条对不上就起不来。
 *
 * 用法：
 *   tsx src/index.ts [--port 8080]
 *   只绑 127.0.0.1（M2 无鉴权，绑定范围不可放宽）
 */
import { join, dirname } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage } from 'node:http';
import { Pool } from 'pg';
import { loadRouteTable } from './http/router.js';
import { createApiServer } from './http/server.js';
import { createRegistry } from './http/registry.js';
import { currentTenantId } from './http/request-context.js';
import { AuthService } from './auth/service.js';
import { createAuthRoutes } from './auth/routes.js';
import { createImBridge } from './im/bridge.js';
import { CUSTOMER_CONFIRM_PAGES, createCustomerConfirmHandlers } from './page/customer-confirm.page.js';
import { RULE_DRAFTS_PAGES, createRuleDraftsHandlers } from './page/rule-drafts.page.js';
import { WAREHOUSE_RECEIVING_PAGES, createWarehouseReceivingHandlers } from './page/warehouse-receiving.page.js';
import { COMPLAINT_MEASURES_PAGES, createComplaintMeasuresHandlers } from './page/complaint-measures.page.js';
import { FREIGHT_HANDOFF_PAGES, createFreightHandoffHandlers } from './page/freight-handoff.page.js';
import { ENERGY_SHARING_PAGES, createEnergySharingHandlers } from './page/energy-sharing.page.js';
import { DEMAND_CONVERSION_PAGES, createDemandConversionHandlers } from './page/demand-conversion.page.js';
import { DEVICE_SYNC_PAGES, createDeviceSyncHandlers } from './page/device-sync.page.js';
import { SHOP_OBSERVATIONS_PAGES, createShopObservationsHandlers } from './page/shop-observations.page.js';
import { CONVERSATIONS_PAGES, createConversationsHandlers } from './page/conversations.page.js';
import { ADMIN_TASK_ROUTES_PAGES, createAdminTaskRoutesHandlers } from './page/admin-task-routes.page.js';
import { CONTROLLED_OUTPUTS_PAGES, createControlledOutputsHandlers } from './page/controlled-outputs.page.js';
import { INVOICE_MATCH_PAGES, createInvoiceMatchHandlers } from './page/invoice-match.page.js';
import { ACTUAL_OBSERVATION_PAGES, createActualObservationHandlers } from './page/actual-observation.page.js';
import { MOBILE_APPROVALS_PAGES, createMobileApprovalsHandlers } from './page/mobile-approvals.page.js';
import { LEGACY_DATA_PAGES, createLegacyDataHandlers } from './page/legacy-data.page.js';
import { LEGACY_WRITE_PAGES, createLegacyWriteHandlers } from './page/legacy-write.page.js';
import { INVENTORY_PAGES, createInventoryHandlers } from './page/inventory.page.js';
import { SHIPMENT_PAGES, createShipmentHandlers } from './page/shipment.page.js';
import { PURCHASE_ORDER_PAGES, createPurchaseOrderHandlers } from './page/purchase-order.page.js';
import { MATERIAL_INBOUND_PAGES, createMaterialInboundHandlers } from './page/material-inbound.page.js';
import { MATERIAL_OUTBOUND_PAGES, createMaterialOutboundHandlers } from './page/material-outbound.page.js';
import { MOLD_PAGES, createMoldHandlers } from './page/mold.page.js';
import { PRODUCTION_PAGES, createProductionHandlers } from './page/production.page.js';
import { MATERIAL_REQUIREMENT_PAGES, createMaterialRequirementHandlers } from './page/material-requirement.page.js';
import { SUBCONTRACT_PAGES, createSubcontractHandlers } from './page/subcontract.page.js';
import { SHIPPING_NOTICE_PAGES, createShippingNoticeHandlers } from './page/shipping-notice.page.js';
import { ACCOUNT_PAGES, createAccountHandlers } from './page/account.page.js';
import { PROCUREMENT_RFQ_PAGES, createProcurementRfqHandlers } from './page/procurement-rfq.page.js';
import { DRAWING_SPEC_PAGES, createDrawingSpecHandlers } from './page/drawing-spec.page.js';
import { LOCATION_PAGES, createLocationHandlers } from './page/location.page.js';
import { PERSONNEL_PAGES, createPersonnelHandlers } from './page/personnel.page.js';
import { CASH_HANDOFF_PAGES, createCashHandoffHandlers } from './page/cash-handoff.page.js';
import { STOCKTAKE_PAGES, createStocktakeHandlers } from './page/stocktake.page.js';
// 第 5 步补齐：80 个"前端已声明、后端无 handler"的方法（按域分 6 个模块）
import { EQUIPMENT_PAGES, createEquipmentHandlers } from './page/equipment.page.js';
import { PROCUREMENT_FLOW_PAGES, createProcurementFlowHandlers } from './page/procurement-flow.page.js';
import { ORDER_FLOW_PAGES, createOrderFlowHandlers } from './page/order-flow.page.js';
import { FINANCE_PAGES, createFinanceHandlers } from './page/finance.page.js';
import { PAYROLL_PAGES, createPayrollHandlers } from './page/payroll.page.js';
import { DOCUMENT_PAGES, createDocumentHandlers } from './page/document-flow.page.js';
import { MISC_PAGES, createMiscHandlers } from './page/misc-flow.page.js';
// 第 2 步补齐：主数据 overlay 维护 + 订单/采购补子动作 + 结算开票单头
import { MASTER_PAGES, createMasterDataHandlers } from './page/master-data.page.js';
import { ORDER_EDIT_PAGES, createOrderEditHandlers } from './page/order-edit.page.js';
import { PURCHASE_EDIT_PAGES, createPurchaseEditHandlers } from './page/purchase-edit.page.js';
import { SETTLE_INVOICE_PAGES, createSettleInvoiceHandlers } from './page/settle-invoice.page.js';
import { LEDGER_EXTRAS_PAGES, createLedgerExtrasHandlers } from './page/ledger-extras.page.js';
import { PAGE_AGGREGATES_PAGES, createPageAggregateHandlers } from './page/page-aggregates.page.js';
import { PURCHASE_FLOW_PAGES, createPurchaseFlowHandlers } from './page/purchase-flow.page.js';
import { MOLD_TOOLING_PAGES, createMoldToolingHandlers } from './page/mold-tooling.page.js';
import { SHIPPING_PAGES, createShippingHandlers } from './page/shipping.page.js';
import { ORDER_PRODUCTION_PAGES, createOrderProductionHandlers } from './page/order-production.page.js';
import { ROUTE_ALIAS_PAGES, createRouteAliasHandlers } from './page/route-aliases.page.js';
import { HR_DESIGN_PAGES, createHrDesignHandlers } from './page/hr-design.page.js';
import { QUOTE_SUPPLIER_PAGES, createQuoteSupplierHandlers } from './page/quote-supplier.page.js';
import { REVIEW_SHOP_PAGES, createReviewShopHandlers } from './page/review-shop.page.js';
import { FINAL_CLOSING_PAGES, createFinalClosingHandlers } from './page/final-closing.page.js';
import { SUBCONTRACT_VIEW_PAGES, createSubcontractViewHandlers } from './page/subcontract-view.page.js';
import { PLANNING_PAGES, createPlanningHandlers } from './page/planning.page.js';
import { ENGINEERING_PAGES, createEngineeringHandlers } from './page/engineering.page.js';
import { ORDER_PLAN_PAGES, createOrderPlanHandlers } from './page/order-plan.page.js';
import { CALENDAR_PAGES, createCalendarHandlers } from './page/calendar.page.js';
import { P1_GAP_PAGES, createP1GapHandlers } from './page/p1-gap.page.js';
import { P2_GAP_PAGES, createP2GapHandlers } from './page/p2-gap.page.js';
import { P3_SKELETON_PAGES, createP3SkeletonHandlers } from './page/p3-skeleton.page.js';
import type { HandlerFn, HandlerResolver } from './http/server.js';

const HERE = dirname(fileURLToPath(import.meta.url)); // .../src（本文件在 src/ 根）
const SERVER_ROOT = join(HERE, '..');                 // .../server
const CLOUD_ROOT = join(SERVER_ROOT, '..');           // .../cloud

/**
 * 契约内期望数字。
 *
 * 2026-11-29 实测事故：`needsRepository` 曾写死 43，而清单 regen 后是 44
 * → **无库模式起服 exit 1**（注册 95≠96 / 需接库 44≠43 / 可路由 92≠93），
 * 全量测试与 M3 验收都没覆盖"无库起服"，所以没人发现。
 * 现在 manifest / needsRepository / registered / routeable 一律**从清单推导**，
 * 只把「契约面」（594/11/239）与「幽灵 handler 3」保留为显式常量。
 */
const MANIFEST_PATH = join(HERE, 'http', 'handler-manifest.json');
const NEEDS_REPO_PATH = join(HERE, 'http', 'needs-repository.json');
const MANIFEST_COUNT = (
  JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as { entries: unknown[] }
).entries.length;
const NEEDS_REPO_COUNT = ((): number => {
  const d = JSON.parse(readFileSync(NEEDS_REPO_PATH, 'utf8')) as { count?: number; ids: string[] };
  return d.count ?? d.ids.length;
})();
/** 有实现但无 schema 的 handler（永远打不到），数量稳定，变化时显式改这里。 */
const ORPHAN_HANDLERS = 3;

// 三个常量改为**从真相文件推导**（2026-11-29 M3 收尾）：
// contracts ← contracts/INDEX.json 的 apis.length
// rest      ← server/src/http/rest-map.json 的 entries 数
// ghosts    ← 设计库 INDEX 与当前 INDEX 的差集（与 router.diffGhostApis 同口径）
// 硬编码的代价：任何一次契约/登记变更都会让起服自检假红，而人只会去改数字，不再看差异。
const DESIGN_INDEX = join(CLOUD_ROOT, 'contracts', 'INDEX.json');
const CONTRACTS_INDEX = join(CLOUD_ROOT, 'contracts', 'schemas', 'INDEX.json');
const REST_MAP_PATH = join(HERE, 'http', 'rest-map.json');

const EXPECT = {
  contracts: (JSON.parse(readFileSync(CONTRACTS_INDEX, 'utf8')) as { apis: unknown[] }).apis.length,
  ghosts: (() => {
    const design = JSON.parse(readFileSync(DESIGN_INDEX, 'utf8')) as { apis: Array<{ api_id: string }> };
    const disk = JSON.parse(readFileSync(CONTRACTS_INDEX, 'utf8')) as { apis: Array<{ api_id: string }> };
    const diskIds = new Set(disk.apis.map((a) => a.api_id));
    return design.apis.filter((a) => !diskIds.has(a.api_id)).length;
  })(),
  rest: (JSON.parse(readFileSync(REST_MAP_PATH, 'utf8')) as { entries: unknown[] }).entries.length,
  manifest: MANIFEST_COUNT,
  needsRepository: NEEDS_REPO_COUNT,
  registered: MANIFEST_COUNT - NEEDS_REPO_COUNT,
  routeable: MANIFEST_COUNT - NEEDS_REPO_COUNT - ORPHAN_HANDLERS,
  orphanHandlers: ORPHAN_HANDLERS,
} as const;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

/** 从未授权请求里取 Bearer token。 */
function bearerOf(req: IncomingMessage): string | null {
  const h = req.headers['authorization'];
  if (typeof h !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1] : null;
}

async function main(): Promise<void> {
  const port = Number(arg('--port', '8080'));
  // 默认只绑本机；局域网联调显式传 --host 0.0.0.0（无鉴权模式请勿在不可信网络使用）
  const host = arg('--host', process.env.MES_HOST ?? '127.0.0.1');
  const contractsDir = join(CLOUD_ROOT, 'contracts', 'schemas');
  const designIndex = join(CLOUD_ROOT, 'contracts', 'INDEX.json');
  const restMap = join(HERE, 'http', 'rest-map.json');
  const manifest = join(HERE, 'http', 'handler-manifest.json');

  // M4-1：REST 语义别名（/api/tnet/* 与 /api/<domain>/* → 契约 apiId）
  const restAlias = join(HERE, 'http', 'rest-alias.json');
  const table = loadRouteTable(contractsDir, restMap, designIndex, restAlias);

  // ── 数据库与鉴权（M3-1a）──────────────────────────────────
  // 未配置库 → 内存模式（保留 M2 行为，测试不依赖库）
  // 配置了库却连不上 / 表缺失 → 起服失败，不静默降级
  const dbUrl = process.env.MES_DATABASE_URL ?? process.env.DATABASE_URL;
  let pool: Pool | undefined;
  let authService: AuthService | undefined;
  let authRoutes: ReturnType<typeof createAuthRoutes> | undefined;
  let authProblem: string | null = null;

  if (dbUrl) {
    pool = new Pool({ connectionString: dbUrl, max: 10, connectionTimeoutMillis: 3000 });
    try {
      const t = await pool.query(`select to_regclass('auth.tenant') is not null as ok`);
      if (!t.rows[0]?.ok) {
        authProblem = 'auth 表缺失 —— 先跑 scripts/seed.ts';
      } else {
        authService = new AuthService({ pool });
        authRoutes = createAuthRoutes(authService);
      }
    } catch (e) {
      authProblem = `连库失败：${(e as Error).message}`;
    }
  }

  // ── IM 端点（/api/im/*，独立前缀，不进 594 契约）────────────────────
  // cloud/im 是独立 TS 工程，运行期动态加载；失败不阻塞起服，但日志显性提示。
  // 存档库跟随 MES_DATABASE_URL：有库才注入 pool，无库时 archive/* 返回 501。
  const imTenantId = process.env.IM_TENANT_ID ?? process.env.MES_TENANT_ID ?? '';
  const imArchiveGroups = (process.env.IM_ARCHIVE_GROUPS ?? '')
    .split(',')
    .map((g) => g.trim())
    .filter((g) => g.length > 0);
  const imBridge = await createImBridge(CLOUD_ROOT, {
    ...(pool !== undefined ? { pool } : {}),
    ...(imTenantId.length > 0 ? { tenantId: imTenantId } : {}),
    ...(imArchiveGroups.length > 0 ? { groupIds: imArchiveGroups } : {}),
  });
  const imRoutes = imBridge.routes;

  // ── registry（M3 接线：有库则 43 条 NEEDS_REPOSITORY 变真可打）──────────
  // pgRepoDeps 工厂在**请求期**被调用：tenantId 从 ALS 取（会话租户），
  // 不得从 body 取（可伪造）。无库时（pool 未建）维持 M2 的 501 显性失败。
  const registry = createRegistry({
    manifestPath: manifest,
    baseDir: SERVER_ROOT,
    ...(pool
      ? {
          pgRepoDeps: () => {
            try {
              return { pool: pool!, tenantId: currentTenantId(), now: () => new Date() };
            } catch {
              // 无请求上下文（如 preload 探活）→ 返 undefined，装配期不构造 repo
              return undefined;
            }
          },
        }
      : {}),
  });
  const pre = await registry.preload();

  const registeredIds = registry.apiIds();
  const orphans = registeredIds.filter((id) => !table.contract.has(id));
  const routeable = registeredIds.length - orphans.length;
  const needsRepo = registry.needsRepositoryIds();

  // 自检口径（2026-11-29 接线后分两模式，数字必须显式，不许静默放宽）：
  //   · 无库（M2 兼容）：43 条 needsRepository 仍 501 → 注册 96 / 需接库 43 / 可路由 93
  //   · 有库（M3 接线）：43 条全部装配成真 handler → 注册 139 / 需接库 0 / 可路由 136
  const wired = pool ? EXPECT.needsRepository : 0;
  const expRegistered = EXPECT.registered + wired;
  const expNeedsRepo = EXPECT.needsRepository - wired;
  const expRouteable = EXPECT.routeable + wired;

  const problems: string[] = [];
  if (authProblem) problems.push(authProblem);

  // 生产环境必须开鉴权：AUTH_MODE 默认 off（开发方便），但生产忘记打开就是裸奔
  const authMode = (process.env.AUTH_MODE ?? 'off').toLowerCase();
  if (process.env.NODE_ENV === 'production' && authMode !== 'on') {
    problems.push('生产环境（NODE_ENV=production）必须 AUTH_MODE=on，否则业务路由无鉴权');
  }
  if (table.stats.contract !== EXPECT.contracts) problems.push(`契约路由 ${table.stats.contract} ≠ ${EXPECT.contracts}`);
  if (table.ghostApiIds.length !== EXPECT.ghosts) problems.push(`幽灵 api ${table.ghostApiIds.length} ≠ ${EXPECT.ghosts}`);
  if (table.stats.rest !== EXPECT.rest) problems.push(`REST 登记 ${table.stats.rest} ≠ ${EXPECT.rest}`);
  if (pre.loaded !== expRegistered) problems.push(`handler 注册 ${pre.loaded} ≠ ${expRegistered}（${pool ? '接线模式' : '无库模式'}）`);
  if (pre.skipped !== expNeedsRepo) problems.push(`需接库 ${pre.skipped} ≠ ${expNeedsRepo}（${pool ? '接线模式' : '无库模式'}）`);
  if (routeable !== expRouteable) problems.push(`可路由 handler ${routeable} ≠ ${expRouteable}（${pool ? '接线模式' : '无库模式'}）`);
  if (orphans.length !== EXPECT.orphanHandlers) problems.push(`幽灵 handler ${orphans.length} ≠ ${EXPECT.orphanHandlers}`);
  if (pre.failed.length > 0) problems.push(`预加载失败 ${pre.failed.length}: ${pre.failed.slice(0, 3).map((f) => f.apiId).join(',')}`);

  console.log('== M2 后端成活自检 ==');
  console.log(`契约路由: ${table.stats.contract}（command ${table.stats.command} / query ${table.stats.query}）`);
  console.log(`幽灵 api（设计库有 schema 无）: ${table.ghostApiIds.length} —— 不注册，仅留档`);
  console.log(`REST 登记: ${table.stats.rest}（NO_CONTRACT ${table.stats.restNoContract} / NOT_MAPPED_REST ${table.stats.restNotMapped}，可打 0 条）`);
  console.log(`handler: 注册 ${pre.loaded} + 需接库 ${pre.skipped} = ${pre.loaded + pre.skipped}（manifest 139）`);
  console.log(`可路由: ${routeable}（注册 ${pre.loaded} − 幽灵 handler ${orphans.length}）`);
  if (orphans.length > 0) console.log(`  幽灵 handler（有实现无 schema，永远打不到）: ${orphans.join(', ')}`);
  for (const f of pre.failed.slice(0, 5)) console.log(`  ✗ ${f.apiId}: ${f.error}`);
  if (problems.length > 0) {
    for (const p of problems) console.error(`✗ ${p}`);
    process.exitCode = 1;
    return;
  }

  // AUTH_MODE=on 才拦业务路由；off 时**注入开发租户**而不是不设 principal。
  // 2026-12-01 实测修复：off 模式下 authorize 缺失 → 没有任何 principal →
  // page 层（13 个模块 30+ 端点，全部走 currentTenantId()）一律 500 NO_REQUEST_CONTEXT。
  // 表现为"接口存在但打不通"，与"没实现"难以区分。开发租户用 env DEV_TENANT_ID 覆盖。
  const devTenantId = process.env.DEV_TENANT_ID ?? '22222222-2222-4222-8222-222222222222';
  const authorize = authMode === 'on' && authService
    ? async (req: IncomingMessage) => {
        const token = bearerOf(req);
        const r = await authService!.verifyAccess(token ?? '');
        if (!r.ok) {
          return { ok: false as const, status: 401, code: r.error.code, message: r.error.message };
        }
        return { ok: true as const, principal: r.value };
      }
    : async () => ({
        ok: true as const,
        // 形状与 authService 返回的 principal 对齐：page 层只用到 tenantId/userId/roles
        principal: { tenantId: devTenantId, credentialId: 'dev-credential' } as never,
      });

  // ── M4-2 page 聚合层（试点 1 页 2 端点）──────────────────────
  // 只在有库时启用（page 层直接读 records_data）；无库模式保持 404，绝不假装成功。
  const pageHandlers = new Map<string, HandlerFn>();
  if (pool) {
    const modules = [
      { defs: CUSTOMER_CONFIRM_PAGES, make: createCustomerConfirmHandlers },
      { defs: RULE_DRAFTS_PAGES, make: createRuleDraftsHandlers },
      { defs: WAREHOUSE_RECEIVING_PAGES, make: createWarehouseReceivingHandlers },
      // M4-c 第一批：6 页 11 端点（C-define 里判 A-page-move 的页面，路径沿用前端现值）
      { defs: COMPLAINT_MEASURES_PAGES, make: createComplaintMeasuresHandlers },
      { defs: FREIGHT_HANDOFF_PAGES, make: createFreightHandoffHandlers },
      { defs: ENERGY_SHARING_PAGES, make: createEnergySharingHandlers },
      { defs: DEMAND_CONVERSION_PAGES, make: createDemandConversionHandlers },
      { defs: DEVICE_SYNC_PAGES, make: createDeviceSyncHandlers },
      { defs: SHOP_OBSERVATIONS_PAGES, make: createShopObservationsHandlers },
      // 协作会话（W 端聊天框）：带路径参数 `conversations/{}/messages`
      { defs: CONVERSATIONS_PAGES, make: createConversationsHandlers },
      // M4-c 第二批：5 页 13 端点（含 page 层首个 PUT）
      { defs: ADMIN_TASK_ROUTES_PAGES, make: createAdminTaskRoutesHandlers },
      { defs: CONTROLLED_OUTPUTS_PAGES, make: createControlledOutputsHandlers },
      { defs: INVOICE_MATCH_PAGES, make: createInvoiceMatchHandlers },
      { defs: ACTUAL_OBSERVATION_PAGES, make: createActualObservationHandlers },
      { defs: MOBILE_APPROVALS_PAGES, make: createMobileApprovalsHandlers },
      // 老库全量数据通道：182 表（含 72 空表）可直接 GET，空表返回 200+空数组
      { defs: LEGACY_DATA_PAGES, make: createLegacyDataHandlers },
      // 写通道：新实体 CRUD（CAS）+ 订单三态；legacy.* 快照只读
      { defs: LEGACY_WRITE_PAGES, make: createLegacyWriteHandlers },
      // 在制结存：movementSign() 承接 cacu_flow_wlGyStore 的真实符号规则
      { defs: INVENTORY_PAGES, make: createInventoryHandlers },
      // 发货确认：回写订单累计（增量语义，对应老 khddnr.sjfhsl），可选扣成品库存
      { defs: SHIPMENT_PAGES, make: createShipmentHandlers },
      // 采购订单（三态）+ 行收货累计（增量语义，对应老 cljhcgdnr.shsl）
      { defs: PURCHASE_ORDER_PAGES, make: createPurchaseOrderHandlers },
      // 材料入库：回写采购行收货数；老系统不动库存，stockEffect 显式开启
      { defs: MATERIAL_INBOUND_PAGES, make: createMaterialInboundHandlers },
      // 材料出库：复合键（单号@部门）+ cklx 字典；申请核销实测全空，属新增能力
      { defs: MATERIAL_OUTBOUND_PAGES, make: createMaterialOutboundHandlers },
      // 模具：使用批次登记 + 寿命累计（新）+ 返修台账
      { defs: MOLD_PAGES, make: createMoldHandlers },
      // 报工/完工：在制结存 + 模具产出（几何公式）+ 订单完工累计 + 工时分摊
      { defs: PRODUCTION_PAGES, make: createProductionHandlers },
      // 物料需求申请：老系统唯一「审批真跑过」的模块（98.8% 已批复），承接 iState
      { defs: MATERIAL_REQUIREMENT_PAGES, make: createMaterialRequirementHandlers },
      // 委外外发/收回：isMaterialFlag 区分材料与产品行；收回校验累计量（老系统没有）
      { defs: SUBCONTRACT_PAGES, make: createSubcontractHandlers },
      // 第 5 步：前端已声明接口的真实现（ShippingApi / AccountAccessApi / ProcurementApi / DrawingSpecApi）
      { defs: SHIPPING_NOTICE_PAGES, make: createShippingNoticeHandlers },
      { defs: ACCOUNT_PAGES, make: createAccountHandlers },
      { defs: PROCUREMENT_RFQ_PAGES, make: createProcurementRfqHandlers },
      { defs: DRAWING_SPEC_PAGES, make: createDrawingSpecHandlers },
      // 第 5 步第二批（LocationService / PersonnelChangeApi / CashHandoffService）
      { defs: LOCATION_PAGES, make: createLocationHandlers },
      { defs: PERSONNEL_PAGES, make: createPersonnelHandlers },
      { defs: CASH_HANDOFF_PAGES, make: createCashHandoffHandlers },
      // 材料盘点：账面量按部门汇总在制结存实时算；过账才可调库存
      { defs: STOCKTAKE_PAGES, make: createStocktakeHandlers },
      // 第 5 步补齐（2026-12-01）：80 个前端已声明方法
      { defs: EQUIPMENT_PAGES, make: createEquipmentHandlers },
      { defs: PROCUREMENT_FLOW_PAGES, make: createProcurementFlowHandlers },
      { defs: ORDER_FLOW_PAGES, make: createOrderFlowHandlers },
      { defs: FINANCE_PAGES, make: createFinanceHandlers },
      { defs: PAYROLL_PAGES, make: createPayrollHandlers },
      { defs: DOCUMENT_PAGES, make: createDocumentHandlers },
      { defs: MISC_PAGES, make: createMiscHandlers },
      // 第 2 步补齐（2026-12-01 第二批）
      { defs: MASTER_PAGES, make: createMasterDataHandlers },
      { defs: ORDER_EDIT_PAGES, make: createOrderEditHandlers },
      { defs: PURCHASE_EDIT_PAGES, make: createPurchaseEditHandlers },
      { defs: SETTLE_INVOICE_PAGES, make: createSettleInvoiceHandlers },
      { defs: LEDGER_EXTRAS_PAGES, make: createLedgerExtrasHandlers },
      // 前端已写死但后端空着的页面级聚合端点
      { defs: PAGE_AGGREGATES_PAGES, make: createPageAggregateHandlers },
      // 前置已写死路径的补齐：采购族 12 条 / 模具工装族 14 条
      { defs: PURCHASE_FLOW_PAGES, make: createPurchaseFlowHandlers },
      { defs: MOLD_TOOLING_PAGES, make: createMoldToolingHandlers },
      { defs: SHIPPING_PAGES, make: createShippingHandlers },
      // 订单/销售/生产三族 17 条
      { defs: ORDER_PRODUCTION_PAGES, make: createOrderProductionHandlers },
      // 路径别名薄包装 23 条（后端已有能力，前端调的是另一个路径）
      { defs: ROUTE_ALIAS_PAGES, make: createRouteAliasHandlers },
      // 人事/设计/销售辅助 31 条
      { defs: HR_DESIGN_PAGES, make: createHrDesignHandlers },
      // 报价/供应商/物料/基础资料 24 条
      { defs: QUOTE_SUPPLIER_PAGES, make: createQuoteSupplierHandlers },
      // 评审/车间/仓库/设备 38 条
      { defs: REVIEW_SHOP_PAGES, make: createReviewShopHandlers },
      // 第 4 步收尾：最后 13 条前端路径 + 订单详情 + 模具交接
      { defs: FINAL_CLOSING_PAGES, make: createFinalClosingHandlers },
      // 委外（单数路径）14 条 + 排产/计划/银行 7 条
      { defs: SUBCONTRACT_VIEW_PAGES, make: createSubcontractViewHandlers },
      { defs: PLANNING_PAGES, make: createPlanningHandlers },
      // T4（2026-12-02）：工程任务路线（khddnr × produceRoadMap）
      { defs: ENGINEERING_PAGES, make: createEngineeringHandlers },
      // T4 收尾（2026-12-02）：订单交付结果 + 批次排产行 + 生产日历（自建台账）
      { defs: ORDER_PLAN_PAGES, make: createOrderPlanHandlers },
      { defs: CALENDAR_PAGES, make: createCalendarHandlers },
      // P1 批次（2026-12-05）：源表齐的 5 页 —— 成本历史 / 质量材料编制 / 统计助手 / 排程受阻 / 费用归属
      { defs: P1_GAP_PAGES, make: createP1GapHandlers },
      // P2 批次（2026-12-05 起）：有主表、缺少数关键字段的页面
      { defs: P2_GAP_PAGES, make: createP2GapHandlers },
      // P3 批次（2026-12-05）：草稿/台账类 8 页共用一套 CRUD 骨架
      { defs: P3_SKELETON_PAGES, make: createP3SkeletonHandlers },
    ];
    const pages = new Map<string, Array<{ method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; kind: 'command' | 'query' }>>();
    for (const m of modules) {
      // handler key 形如 `GET page/xxx`，与 route.apiId 的 `page:${key}` 对应
      for (const [key, h] of m.make(pool)) pageHandlers.set(`page:${key}`, h);
      for (const d of m.defs) {
        const arr = pages.get(d.path) ?? [];
        if (!arr.some((x) => x.method === d.method)) arr.push({ method: d.method, kind: d.kind });
        pages.set(d.path, arr);
      }
    }
    table.pages = pages;
  }
  const handlers: HandlerResolver = {
    resolve: (apiId: string) => pageHandlers.get(apiId) ?? registry.resolve(apiId),
    unavailable: (apiId: string) => registry.unavailable?.(apiId),
  };

  const api = createApiServer({
    table, handlers, contractsDir, port, host,
    beforeRoute: async (req, res, path) => {
      if (authRoutes && (await authRoutes.handle(req, res, path))) return true;
      if (imRoutes && (await imRoutes.handle(req, res, path))) return true;
      return false;
    },
    authorize,
  });
  const actual = await api.listen(port);
  console.log(`\n✓ 监听 http://${host}:${actual}${host === '127.0.0.1' ? '（只绑本地）' : '（局域网可访问，无鉴权，注意网络环境）'}`);
  console.log(`  契约入口：POST/GET /api/cmd/<api_id>（594 条；${routeable} 条可打 + ${needsRepo.length} 条 501 NEEDS_REPOSITORY + ${table.stats.contract - routeable - needsRepo.length} 条 501 NOT_IMPLEMENTED）`);
  console.log(`  REST 入口：/api/tnet/*（239 条全部四态错误，M4 映射后翻绿）`);
  if (authService) {
    console.log(`  鉴权：/api/auth/{login,refresh,logout,whoami}（业务路由校验：${authMode === 'on' ? '开' : '关'}）`);
  } else {
    console.log('  鉴权：未启用（无 MES_DATABASE_URL）—— 内存模式，保留 M2 行为');
  }
  if (imRoutes) {
    const archive = pool !== undefined && imTenantId.length > 0 ? `存档库已接（tenant ${imTenantId.slice(0, 8)}…）` : '存档库未接（无 MES_DATABASE_URL / 租户）';
    console.log(`  IM：/api/im/{health,usersig,send,scan,archive/pull,archive/status}｜${archive}`);
    console.log(`      加载自 ${imBridge.loadedFrom ?? 'cloud/im'}`);
  } else {
    console.log(`  IM：未加载 —— ${imBridge.problem ?? '未知原因'}`);
  }

  // ── 存档定时拉取（§9.2 ①；未配间隔则只能手动 POST /api/im/archive/pull）──
  const imArchiveIntervalMs = Number(process.env.IM_ARCHIVE_INTERVAL_MS ?? 0);
  if (
    imRoutes?.pullOnce &&
    pool !== undefined &&
    imTenantId.length > 0 &&
    imArchiveGroups.length > 0 &&
    Number.isFinite(imArchiveIntervalMs) &&
    imArchiveIntervalMs >= 60_000
  ) {
    const timer = setInterval(() => {
      void imRoutes
        .pullOnce!()
        .then((summary) => {
          const s = summary as { totalInserted?: number; totalPulled?: number };
          console.log(`[im-archive] 拉取完成：pulled=${s.totalPulled ?? 0} inserted=${s.totalInserted ?? 0}`);
        })
        .catch((error: unknown) => {
          console.error(`[im-archive] 拉取失败：${error instanceof Error ? error.message : String(error)}`);
        });
    }, imArchiveIntervalMs);
    timer.unref?.();
    console.log(`  存档定时拉取：每 ${Math.round(imArchiveIntervalMs / 1000)}s 一次，群 ${imArchiveGroups.length} 个`);
  }

  const shutdown = (): void => {
    void api.close().finally(() => { void pool?.end(); });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

void main();
