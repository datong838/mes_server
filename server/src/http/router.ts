/**
 * router.ts —— M2 步 1：HTTP 路由注册表（纯数据 + 纯函数，零依赖）。
 *
 * 设计要点（全部来自 M2 v5 的对账结论）：
 *  1. 契约路由 594 条从 `schemas/INDEX.json` 读（磁盘机械生成的那份；
 *     `contracts/INDEX.json` 605 条含 11 条无 schema 的幽灵 api，不用）。
 *  2. path 字段全等于 api_id（v5③实测），所以路由 = `/api/cmd/<api_id>` 原样，
 *     无路径参数——省掉一整层参数解析。
 *  3. kind → method：query→GET、command→POST（v5④：25 条 query 全部 `.get` 后缀）。
 *  4. REST 侧加载 `rest-map.json`（239 条全量登记，M2 零映射零可打），
 *     命中即返四态错误码之一，**没有任何一条会真的调到 handler**。
 *  5. 校验 best-effort：schema 读不到就跳过（core/validate.loadSchema 会抛，
 *     这里捕获后交 handler 内联校验），不做硬 gate（v5⑥）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type RouteKind = 'command' | 'query';
export type RestStatus = 'NO_CONTRACT' | 'NOT_MAPPED_REST';

export interface ContractRoute {
  apiId: string;
  kind: RouteKind;
  /** 契约路由只有 GET/POST；page 聚合层可到 PUT/PATCH/DELETE（见 PageMethod）。 */
  method: PageMethod;
}

export interface RestEntry {
  method: 'UNKNOWN';
  tnetPath: string;
  apiId: string | null;
  status: RestStatus;
}

export interface RestMap {
  note: string;
  total: number;
  by_status: Record<RestStatus, number>;
  entries: RestEntry[];
}

/**
 * REST 语义映射（M4-1）：`/api/tnet/<path>` → 契约 apiId。
 *
 * 与 `RestEntry` 的区别：RestEntry 是 M2 的**前端扫描登记**（不指向任何 handler），
 * RestAlias 是**人工/规则确认过的映射**，命中后直接走契约路由（鉴权 / ALS / 方法校验 /
 * 结果归一 全部复用），这是 M4 让前端真能打通后端的唯一通道。
 */
export interface RestAlias {
  apiId: string;
  /** high=规则唯一命中；medium=规则命中但需复核；manual=人工裁定 */
  confidence: 'high' | 'medium' | 'manual';
  /** 为什么这样映射（规则说明或人工理由），必填——防"为了过验收乱映射" */
  evidence: string;
}

/** page 聚合层允许的方法：读 GET，写 POST/PUT/PATCH/DELETE（契约层仍只有 GET/POST）。 */
export type PageMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RouteTable {
  contract: Map<string, ContractRoute>;
  rest: Map<string, RestEntry>;
  /** key = tnet 路径（`{}` 表示路径参数），M4-1 新增。 */
  alias: Map<string, RestAlias>;
  /**
   * page 聚合层端点（M4-2）：key = tnet 路径，value = 方法/kind。
   * 命中后同样返回**契约路由**（apiId 加 `page:` 前缀），从而复用鉴权/ALS/归一全套；
   * 契约表本身仍是冻结的 594 条，不因 page 层而变化。
   */
  pages?: Map<string, Array<{ method: PageMethod; kind: 'command' | 'query' }>>;
  /** 幽灵 api（设计库有、schema 无）——不注册，只留档。 */
  ghostApiIds: string[];
  stats: {
    contract: number;
    command: number;
    query: number;
    rest: number;
    restNoContract: number;
    restNotMapped: number;
    alias: number;
  };
}

const CMD_PREFIX = '/api/cmd/';
const TNET_PREFIX = '/api/tnet/';
/** 前端还有第二种前缀形态：`/api/<domain>/<action>`（无 tnet 段），M4-1 一并按别名解析。 */
const API_PREFIX = '/api/';

/** 从 contracts 目录加载契约路由表。restMapPath 显式传入（不猜目录关系）。 */
export function loadRouteTable(
  contractsDir: string,
  restMapPath: string,
  designIndexPath?: string,
  aliasPath?: string,
): RouteTable {
  const index = JSON.parse(readFileSync(join(contractsDir, 'INDEX.json'), 'utf8')) as {
    count: number;
    apis: Array<{ api_id: string; kind?: RouteKind }>;
  };
  const contract = new Map<string, ContractRoute>();
  let command = 0;
  let query = 0;
  for (const { api_id, kind: indexedKind } of index.apis) {
    // INDEX 的 kind 字段为准；缺失才退回 `.get` 后缀启发式。
    const kind: RouteKind = indexedKind === 'query' || indexedKind === 'command'
      ? indexedKind
      : (api_id.endsWith('.get') ? 'query' : 'command');
    contract.set(api_id, { apiId: api_id, kind, method: kind === 'query' ? 'GET' : 'POST' });
    if (kind === 'query') query += 1;
    else command += 1;
  }

  const restRaw = JSON.parse(readFileSync(restMapPath, 'utf8')) as RestMap;
  const rest = new Map<string, RestEntry>();
  for (const e of restRaw.entries) rest.set(e.tnetPath, e);

  // M4-1：REST 语义别名（可选文件；不存在 = 全部按 M2 四态错误处理，保持旧行为）
  const alias = new Map<string, RestAlias>();
  if (aliasPath !== undefined) {
    try {
      const raw = JSON.parse(readFileSync(aliasPath, 'utf8')) as {
        aliases?: Record<string, RestAlias>;
      };
      for (const [k, v] of Object.entries(raw.aliases ?? {})) alias.set(k, v);
    } catch {
      // 文件缺失/坏：保持空表（不静默"映射成功"，只是没有别名）
    }
  }

  const diskSet = new Set(contract.keys());
  const ghostApiIds = designIndexPath
    ? (JSON.parse(readFileSync(designIndexPath, 'utf8')) as { apis: Array<{ api_id: string }> })
        .apis.map((a) => a.api_id).filter((id) => !diskSet.has(id)).sort()
    : [];

  return {
    contract,
    rest,
    alias,
    ghostApiIds,
    stats: {
      contract: contract.size,
      command,
      query,
      rest: rest.size,
      restNoContract: restRaw.by_status.NO_CONTRACT,
      restNotMapped: restRaw.by_status.NOT_MAPPED_REST,
      alias: alias.size,
    },
  };
}

/** 用两份 INDEX 对账，产出幽灵 api 清单（605 − 594）。 */
export function diffGhostApis(designIndexPath: string, diskIndexPath: string): string[] {
  const design = JSON.parse(readFileSync(designIndexPath, 'utf8')) as {
    apis: Array<{ api_id: string }>;
  };
  const disk = JSON.parse(readFileSync(diskIndexPath, 'utf8')) as {
    apis: Array<{ api_id: string }>;
  };
  const diskSet = new Set(disk.apis.map((a) => a.api_id));
  return design.apis.map((a) => a.api_id).filter((id) => !diskSet.has(id)).sort();
}

export interface MatchResult {
  type: 'contract' | 'rest' | 'unknown';
  route?: ContractRoute;
  rest?: RestEntry;
}

/**
 * 在 alias 表里解析 tnet 路径 → apiId。
 *
 * 匹配顺序：① 精确键；② 含 `{}` 的模式键（最长优先）。
 * 只做**路径**匹配：方法是否一致由上层 `req.method !== route.method → 405` 统一判定，
 * 避免两处各自判方法造成不一致。
 */
function resolveAlias(table: RouteTable, tnet: string): string | undefined {
  const exact = table.alias.get(tnet);
  if (exact !== undefined) return exact.apiId;

  let bestKey = '';
  let bestApi: string | undefined;
  for (const [key, a] of table.alias) {
    if (!key.includes('{}')) continue;
    if (key.length <= bestKey.length) continue;
    const pattern = new RegExp(
      `^${key.split('{}').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+')}$`,
    );
    if (pattern.test(tnet)) {
      bestKey = key;
      bestApi = a.apiId;
    }
  }
  return bestApi;
}


/**
 * page 聚合层路由解析：先精确键，再含 `{}` 的模式键（最长者优先）。
 *
 * 为什么要模式：`GET /api/tnet/conversations/{id}/messages` 这类端点带路径参数，
 * page 表原先只做 `pages.get(tnet)` 精确匹配，注册了也永远命中不到。
 * 方法选择与旧逻辑一致：命中请求方法者优先，否则取第一个，由请求期 405 兜底。
 */
function resolvePageMeta(
  table: RouteTable,
  tnet: string,
  reqMethod?: string,
): { meta: { method: PageMethod; kind: 'command' | 'query' }; key: string } | undefined {
  const pick = (
    metas: Array<{ method: PageMethod; kind: 'command' | 'query' }>,
    key: string,
  ): { meta: { method: PageMethod; kind: 'command' | 'query' }; key: string } => {
    const want = (reqMethod ?? 'GET').toUpperCase();
    return { meta: metas.find((m) => m.method === want) ?? metas[0], key };
  };

  const exact = table.pages?.get(tnet);
  if (exact !== undefined && exact.length > 0) return pick(exact, tnet);

  let bestKey = '';
  let best: Array<{ method: PageMethod; kind: 'command' | 'query' }> | undefined;
  for (const [key, metas] of table.pages ?? []) {
    if (!key.includes('{}') || key.length <= bestKey.length || metas.length === 0) continue;
    const pattern = new RegExp(
      `^${key.split('{}').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+')}$`,
    );
    if (pattern.test(tnet)) { bestKey = key; best = metas; }
  }
  return best === undefined ? undefined : pick(best, bestKey);
}

/**
 * 匹配一条请求路径。
 * - `/api/cmd/<api_id>`：契约路由（594 条之一）或 unknown
 * - `/api/tnet/<path>`：REST 登记命中（返四态之一）或 unknown
 */
export function match(table: RouteTable, rawPath: string, reqMethod?: string): MatchResult {
  const path = rawPath.split('?')[0];
  if (path.startsWith(CMD_PREFIX)) {
    const apiId = path.slice(CMD_PREFIX.length);
    const route = table.contract.get(apiId);
    return route ? { type: 'contract', route } : { type: 'unknown' };
  }
  if (path.startsWith(TNET_PREFIX)) {
    const tnet = path.slice(TNET_PREFIX.length);

    // ── M4-2：page 聚合层端点优先于 REST 别名。
    // 同一路径可能有多个方法（如 page/ruleDrafts 的 GET 列表 + POST 创建）：
    // 命中请求方法的那个；方法不存在时取第一个，由上层 `req.method !== route.method → 405` 兜底。
    const pageHit = resolvePageMeta(table, tnet, reqMethod);
    if (pageHit !== undefined) {
      // apiId 用**注册键**（可能是 `{}` 模式）而不是实际路径：
      // handler 表按注册键索引，用实际路径会取不到 handler → 501。
      return {
        type: 'contract',
        route: {
          apiId: `page:${pageHit.meta.method} ${pageHit.key}`,
          kind: pageHit.meta.kind,
          method: pageHit.meta.method,
        },
      };
    }

    // ── M4-1：先查语义别名（命中即按契约路由分发，鉴权/ALS/方法校验/结果归一闪全复用）
    const viaAlias = resolveAlias(table, tnet);
    if (viaAlias !== undefined) {
      const route = table.contract.get(viaAlias);
      if (route !== undefined) return { type: 'contract', route };
    }

    const direct = table.rest.get(tnet);
    if (direct) return { type: 'rest', rest: direct };
    // 前端路径会带层级（如 admin/task-routes/r1），登记表取**最长前缀**命中。
    // M2 收口修正：原实现 break 于首个命中（Map 插入序），而 239 条里有 44 对前缀关系；
    // 当前状态全同故无行为差异，但 M4 映射后状态分化就是真错报。
    let hit: RestEntry | undefined;
    let hitLen = -1;
    for (const [key, entry] of table.rest) {
      if (key.length > hitLen && tnet.startsWith(key + '/')) {
        hit = entry;
        hitLen = key.length;
      }
    }
    return hit ? { type: 'rest', rest: hit } : { type: 'unknown' };
  }

  // 兼容前端第二种前缀 `/api/<domain>/<action>`（无 tnet 段）：同样按别名解析
  if (path.startsWith(API_PREFIX)) {
    const rest = path.slice(API_PREFIX.length);
    const apiId = resolveAlias(table, rest);
    if (apiId !== undefined) {
      const route = table.contract.get(apiId);
      if (route !== undefined) return { type: 'contract', route };
    }
  }
  return { type: 'unknown' };
}
