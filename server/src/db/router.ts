/**
 * router.ts —— 租户 → 分片解析（M3 卡的 sr-01）。
 *
 * 所有 DB 访问都先经过这里：`tenantId` 解析出「连哪个库」，再由 pool 按 shard 取连接。
 * 晚加这一层 = 21 张 b 卡的调用点全部返工，所以它是地基。
 *
 * 校验顺序（与已签认的控制面语义一致，不得随意调换——顺序决定错误码）：
 *   ① tenantId 形态            → INVALID_INPUT
 *   ② 有 primary 路由          → ROUTE_NOT_FOUND
 *   ③ 租户 active              → TENANT_INACTIVE
 *   ④ expectedEpoch 匹配       → EPOCH_MISMATCH
 *   ⑤ 有写栅栏                 → FENCE_NOT_ACTIVE
 *   ⑥ fence.shard == route.shard → EPOCH_MISMATCH
 *   ⑦ fence.epoch == route.epoch → EPOCH_MISMATCH
 *   ⑧ 要写时：shard active     → SHARD_UNAVAILABLE
 *   ⑨ 要写时：fence active     → FENCE_NOT_ACTIVE
 *
 * **缓存纪律**：只缓存「控制面路由」（租户/分片/epoch，30s），**绝不缓存写栅栏**。
 * 栅栏是迁移期防双写的唯一开关；缓存它意味着 fence 置 fenced 后最多 30s 仍在写。
 * 写请求还要带 expectedEpoch 强校验，防止缓存期跨 epoch 写错库。
 */
import type { Pool, PoolClient } from 'pg';

export type FenceState = 'active' | 'fenced' | 'draining';
export type ShardRole = 'primary' | 'replica';
export type ShardStatus = 'active' | 'draining' | 'offline';
export type TenantStatus = 'active' | 'suspended' | 'deleted';

/** 只读执行器：控制面连接池或某个分片的连接池。 */
export interface QueryExecutor {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: unknown[] }>;
}

export type ResolveErrorCode =
  | 'INVALID_INPUT'
  | 'TENANT_NOT_FOUND'
  | 'TENANT_INACTIVE'
  | 'ROUTE_NOT_FOUND'
  | 'SHARD_UNAVAILABLE'
  | 'FENCE_NOT_ACTIVE'
  | 'EPOCH_MISMATCH';

export class RouteResolveError extends Error {
  readonly code: ResolveErrorCode;

  constructor(code: ResolveErrorCode, message: string) {
    super(message);
    this.name = 'RouteResolveError';
    this.code = code;
  }
}

export interface ResolveInput {
  tenantId: string;
  /** true 时要求可写（分片 active + 栅栏 active）。 */
  requireWritable?: boolean;
  /** 写请求应带：缓存期跨 epoch 的兜底。 */
  expectedEpoch?: number;
}

export interface ResolvedRoute {
  tenantId: string;
  tenantCode: string;
  shardId: string;
  shardName: string;
  host: string;
  port: number;
  dbName: string;
  routeEpoch: number;
  fenceState: FenceState;
  /** 可写 = 分片 active 且栅栏 active（与 requireWritable 无关，总是计算）。 */
  writable: boolean;
}

interface RouteRow {
  tenant_id: string;
  tenant_code: string;
  tenant_status: TenantStatus;
  shard_id: string;
  shard_name: string;
  host: string;
  port: number | string;
  db_name: string;
  shard_role: ShardRole;
  shard_status: ShardStatus;
  route_epoch: number | string;
  fence_state: FenceState;
}

interface FenceRow {
  tenant_id: string;
  shard_id: string;
  route_epoch: number | string;
  fence_state: FenceState;
}

export interface RouteResolverDeps {
  /** 控制面（shard_control schema 所在库）。 */
  control: QueryExecutor;
  /** 某分片的本地库连接（tenant_write_fence 在分片内，不在控制面）。 */
  fenceFor: (shardId: string) => QueryExecutor;
  /** 路由缓存时长（默认 30s）；0 表示不缓存。 */
  ttlMs?: number;
  now?: () => number;
}

export interface RouteResolver {
  resolve(input: ResolveInput): Promise<ResolvedRoute>;
  /** 迁移/epoch 变更后主动失效。 */
  invalidate(tenantId?: string): void;
  /** 仅供测试与排障：当前缓存条数。 */
  cacheSize(): number;
}

export function createRouteResolver(deps: RouteResolverDeps): RouteResolver {
  const { control, fenceFor } = deps;
  const ttlMs = deps.ttlMs ?? 30_000;
  const now = deps.now ?? (() => Date.now());
  const cache = new Map<string, { route: RouteRow; expiresAt: number }>();

  async function loadRoute(tenantId: string): Promise<RouteRow> {
    const hit = cache.get(tenantId);
    if (hit !== undefined && hit.expiresAt > now()) return hit.route;

    const r = await control.query(
      `select t.tenant_id, t.tenant_code, t.status as tenant_status,
              r.shard_id, s.shard_name, s.host, s.port, s.db_name,
              s.role as shard_role, s.status as shard_status,
              r.route_epoch, r.fence_state
         from shard_control.tenant_route r
         join shard_control.platform_tenant t on t.tenant_id = r.tenant_id
         join shard_control.database_shard s on s.shard_id = r.shard_id
        where r.tenant_id = $1 and r.is_primary = true
        limit 1`,
      [tenantId],
    );
    const row = r.rows[0] as RouteRow | undefined;
    if (row === undefined) {
      throw new RouteResolveError('ROUTE_NOT_FOUND', `no primary route for tenant ${tenantId}`);
    }
    if (ttlMs > 0) cache.set(tenantId, { route: row, expiresAt: now() + ttlMs });
    return row;
  }

  async function loadFence(tenantId: string, shardId: string): Promise<FenceRow> {
    // 注意：栅栏在分片本地库里，必须用该分片的连接查；且**不缓存**。
    const conn = fenceFor(shardId);
    const r = await conn.query(
      `select tenant_id, shard_id, route_epoch, fence_state
         from tenant_write_fence where tenant_id = $1 limit 1`,
      [tenantId],
    );
    const row = r.rows[0] as FenceRow | undefined;
    if (row === undefined) {
      throw new RouteResolveError('FENCE_NOT_ACTIVE', `no write fence for tenant ${tenantId}`);
    }
    return row;
  }

  return {
    async resolve(input: ResolveInput): Promise<ResolvedRoute> {
      const tenantId = typeof input?.tenantId === 'string' ? input.tenantId.trim() : '';
      if (tenantId.length === 0) {
        throw new RouteResolveError('INVALID_INPUT', 'tenantId must be a non-empty string');
      }

      const route = await loadRoute(tenantId);

      if (route.tenant_status !== 'active') {
        throw new RouteResolveError('TENANT_INACTIVE', `tenant ${tenantId} is ${route.tenant_status}`);
      }

      const routeEpoch = Number(route.route_epoch);
      if (input.expectedEpoch !== undefined && routeEpoch !== Number(input.expectedEpoch)) {
        throw new RouteResolveError(
          'EPOCH_MISMATCH',
          `route epoch ${routeEpoch} != expected ${input.expectedEpoch}`,
        );
      }

      const fence = await loadFence(tenantId, route.shard_id);
      if (fence.shard_id !== route.shard_id) {
        throw new RouteResolveError(
          'EPOCH_MISMATCH',
          `fence shard ${fence.shard_id} != route shard ${route.shard_id}`,
        );
      }
      if (Number(fence.route_epoch) !== routeEpoch) {
        throw new RouteResolveError(
          'EPOCH_MISMATCH',
          `fence epoch ${fence.route_epoch} != route epoch ${routeEpoch}`,
        );
      }

      const fenceActive = fence.fence_state === 'active' && route.fence_state === 'active';
      const shardAvailable = route.shard_status === 'active';

      if (input.requireWritable === true) {
        if (!shardAvailable) {
          throw new RouteResolveError(
            'SHARD_UNAVAILABLE',
            `shard ${route.shard_id} is ${route.shard_status}`,
          );
        }
        if (!fenceActive) {
          throw new RouteResolveError(
            'FENCE_NOT_ACTIVE',
            `fence for tenant ${tenantId} is ${fence.fence_state}`,
          );
        }
      }

      return {
        tenantId: route.tenant_id,
        tenantCode: route.tenant_code,
        shardId: route.shard_id,
        shardName: route.shard_name,
        host: route.host,
        port: Number(route.port),
        dbName: route.db_name,
        routeEpoch,
        fenceState: fence.fence_state,
        writable: fenceActive && shardAvailable,
      };
    },

    invalidate(tenantId?: string): void {
      if (tenantId === undefined) cache.clear();
      else cache.delete(tenantId);
    },

    cacheSize(): number {
      return cache.size;
    },
  };
}

/** 把 Pool / PoolClient 适配成只读执行器（pg 的 query 有重载，收窄一次免得到处 as）。 */
export function asExecutor(db: Pool | PoolClient): QueryExecutor {
  return {
    query: (sql, params) => db.query(sql, params as unknown[] | undefined) as Promise<{ rows: unknown[] }>,
  };
}
