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

  // AUTH_MODE=on 才拦业务路由；默认 off（M3 联调前保持 M2 行为）
  const authorize = authMode === 'on' && authService
    ? async (req: IncomingMessage) => {
        const token = bearerOf(req);
        const r = await authService!.verifyAccess(token ?? '');
        if (!r.ok) {
          return { ok: false as const, status: 401, code: r.error.code, message: r.error.message };
        }
        return { ok: true as const, principal: r.value };
      }
    : undefined;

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
    table, handlers, contractsDir, port,
    beforeRoute: authRoutes ? (req, res, path) => authRoutes!.handle(req, res, path) : undefined,
    authorize,
  });
  const actual = await api.listen(port);
  console.log(`\n✓ 监听 http://127.0.0.1:${actual}（只绑本地）`);
  console.log(`  契约入口：POST/GET /api/cmd/<api_id>（594 条；${routeable} 条可打 + ${needsRepo.length} 条 501 NEEDS_REPOSITORY + ${table.stats.contract - routeable - needsRepo.length} 条 501 NOT_IMPLEMENTED）`);
  console.log(`  REST 入口：/api/tnet/*（239 条全部四态错误，M4 映射后翻绿）`);
  if (authService) {
    console.log(`  鉴权：/api/auth/{login,refresh,logout,whoami}（业务路由校验：${authMode === 'on' ? '开' : '关'}）`);
  } else {
    console.log('  鉴权：未启用（无 MES_DATABASE_URL）—— 内存模式，保留 M2 行为');
  }

  const shutdown = (): void => {
    void api.close().finally(() => { void pool?.end(); });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

void main();
