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
  method: 'GET' | 'POST';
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

export interface RouteTable {
  contract: Map<string, ContractRoute>;
  rest: Map<string, RestEntry>;
  /** 幽灵 api（设计库有、schema 无）——不注册，只留档。 */
  ghostApiIds: string[];
  stats: {
    contract: number;
    command: number;
    query: number;
    rest: number;
    restNoContract: number;
    restNotMapped: number;
  };
}

const CMD_PREFIX = '/api/cmd/';
const TNET_PREFIX = '/api/tnet/';

/** 从 contracts 目录加载契约路由表。restMapPath 显式传入（不猜目录关系）。 */
export function loadRouteTable(
  contractsDir: string,
  restMapPath: string,
  designIndexPath?: string,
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

  const diskSet = new Set(contract.keys());
  const ghostApiIds = designIndexPath
    ? (JSON.parse(readFileSync(designIndexPath, 'utf8')) as { apis: Array<{ api_id: string }> })
        .apis.map((a) => a.api_id).filter((id) => !diskSet.has(id)).sort()
    : [];

  return {
    contract,
    rest,
    ghostApiIds,
    stats: {
      contract: contract.size,
      command,
      query,
      rest: rest.size,
      restNoContract: restRaw.by_status.NO_CONTRACT,
      restNotMapped: restRaw.by_status.NOT_MAPPED_REST,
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
 * 匹配一条请求路径。
 * - `/api/cmd/<api_id>`：契约路由（594 条之一）或 unknown
 * - `/api/tnet/<path>`：REST 登记命中（返四态之一）或 unknown
 */
export function match(table: RouteTable, rawPath: string): MatchResult {
  const path = rawPath.split('?')[0];
  if (path.startsWith(CMD_PREFIX)) {
    const apiId = path.slice(CMD_PREFIX.length);
    const route = table.contract.get(apiId);
    return route ? { type: 'contract', route } : { type: 'unknown' };
  }
  if (path.startsWith(TNET_PREFIX)) {
    const tnet = path.slice(TNET_PREFIX.length);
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
  return { type: 'unknown' };
}
