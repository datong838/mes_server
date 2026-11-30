import { randomUUID } from 'node:crypto';

/**
 * T-G3-shard-control: tenant route resolution.
 *
 * Resolves a tenant to its shard using the control-plane tables
 * (platform_tenant / database_shard / tenant_route) and validates the
 * per-shard write fence (tenant_write_fence).
 */

export type TenantStatus = 'active' | 'suspended' | 'archived';
export type ShardStatus = 'active' | 'draining' | 'offline';
export type RouteStatus = 'active' | 'migrating' | 'retired';
export type FenceState = 'active' | 'frozen' | 'retired';

export interface TenantRecord {
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  status: TenantStatus;
}

export interface ShardRecord {
  shardId: string;
  shardName: string;
  host: string;
  port: number;
  databaseName: string;
  role: 'primary' | 'replica';
  status: ShardStatus;
}

export interface TenantRouteRecord {
  tenantId: string;
  shardId: string;
  routeEpoch: number;
  routeStatus: RouteStatus;
}

export interface WriteFenceRecord {
  tenantId: string;
  shardId: string;
  routeEpoch: number;
  fenceState: FenceState;
}

/** Data-access port; implemented by the PG adapter (T-S4-pg). */
export interface ShardControlRepo {
  findTenant(tenantId: string): Promise<TenantRecord | null>;
  findShard(shardId: string): Promise<ShardRecord | null>;
  findRoute(tenantId: string): Promise<TenantRouteRecord | null>;
  findWriteFence(tenantId: string): Promise<WriteFenceRecord | null>;
}

export type ResolveErrorCode =
  | 'INVALID_ARGUMENT'
  | 'TENANT_NOT_FOUND'
  | 'TENANT_INACTIVE'
  | 'ROUTE_NOT_FOUND'
  | 'ROUTE_INACTIVE'
  | 'SHARD_NOT_FOUND'
  | 'SHARD_UNAVAILABLE'
  | 'FENCE_MISMATCH';

export class RouteResolveError extends Error {
  readonly code: ResolveErrorCode;

  constructor(code: ResolveErrorCode, message: string) {
    super(message);
    this.name = 'RouteResolveError';
    this.code = code;
  }
}

export interface ResolvedRoute {
  tenantId: string;
  tenantCode: string;
  shardId: string;
  shardName: string;
  host: string;
  port: number;
  databaseName: string;
  routeEpoch: number;
  fenceState: FenceState;
  writable: boolean;
}

export interface ResolveDeps {
  repo: ShardControlRepo;
  newId?: () => string;
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RouteResolveError('INVALID_ARGUMENT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * Resolve a tenant to its writable shard route.
 *
 * @throws RouteResolveError with a stable error code on any failure.
 */
export async function resolveTenantRoute(
  deps: ResolveDeps,
  tenantIdInput: string,
): Promise<ResolvedRoute> {
  if (deps == null || typeof deps !== 'object' || deps.repo == null) {
    throw new RouteResolveError('INVALID_ARGUMENT', 'deps.repo is required');
  }
  const tenantId = assertNonEmptyString(tenantIdInput, 'tenantId');

  const tenant = await deps.repo.findTenant(tenantId);
  if (tenant == null) {
    throw new RouteResolveError('TENANT_NOT_FOUND', `tenant ${tenantId} not found`);
  }
  if (tenant.status !== 'active') {
    throw new RouteResolveError('TENANT_INACTIVE', `tenant ${tenantId} is ${tenant.status}`);
  }

  const route = await deps.repo.findRoute(tenantId);
  if (route == null) {
    throw new RouteResolveError('ROUTE_NOT_FOUND', `no route for tenant ${tenantId}`);
  }
  if (route.routeStatus !== 'active') {
    throw new RouteResolveError('ROUTE_INACTIVE', `route for tenant ${tenantId} is ${route.routeStatus}`);
  }

  const shard = await deps.repo.findShard(route.shardId);
  if (shard == null) {
    throw new RouteResolveError('SHARD_NOT_FOUND', `shard ${route.shardId} not found`);
  }
  if (shard.status !== 'active') {
    throw new RouteResolveError('SHARD_UNAVAILABLE', `shard ${shard.shardId} is ${shard.status}`);
  }

  const fence = await deps.repo.findWriteFence(tenantId);
  if (fence == null) {
    throw new RouteResolveError('FENCE_MISMATCH', `no write fence for tenant ${tenantId}`);
  }
  if (fence.shardId !== route.shardId || fence.routeEpoch !== route.routeEpoch) {
    throw new RouteResolveError(
      'FENCE_MISMATCH',
      `write fence (${fence.shardId}@${fence.routeEpoch}) does not match route (${route.shardId}@${route.routeEpoch})`,
    );
  }

  return {
    tenantId: tenant.tenantId,
    tenantCode: tenant.tenantCode,
    shardId: shard.shardId,
    shardName: shard.shardName,
    host: shard.host,
    port: shard.port,
    databaseName: shard.databaseName,
    routeEpoch: route.routeEpoch,
    fenceState: fence.fenceState,
    writable: fence.fenceState === 'active',
  };
}

/** In-memory repo used by tests and local bootstrap. */
export class InMemoryShardControlRepo implements ShardControlRepo {
  private readonly tenants = new Map<string, TenantRecord>();
  private readonly shards = new Map<string, ShardRecord>();
  private readonly routes = new Map<string, TenantRouteRecord>();
  private readonly fences = new Map<string, WriteFenceRecord>();

  putTenant(record: TenantRecord): void {
    this.tenants.set(record.tenantId, record);
  }

  putShard(record: ShardRecord): void {
    this.shards.set(record.shardId, record);
  }

  putRoute(record: TenantRouteRecord): void {
    this.routes.set(record.tenantId, record);
  }

  putWriteFence(record: WriteFenceRecord): void {
    this.fences.set(record.tenantId, record);
  }

  async findTenant(tenantId: string): Promise<TenantRecord | null> {
    return this.tenants.get(tenantId) ?? null;
  }

  async findShard(shardId: string): Promise<ShardRecord | null> {
    return this.shards.get(shardId) ?? null;
  }

  async findRoute(tenantId: string): Promise<TenantRouteRecord | null> {
    return this.routes.get(tenantId) ?? null;
  }

  async findWriteFence(tenantId: string): Promise<WriteFenceRecord | null> {
    return this.fences.get(tenantId) ?? null;
  }
}

/** Build the seeded Xude repo (mirrors seed_xude.sql). */
export function buildXudeSeedRepo(newId: () => string = randomUUID): InMemoryShardControlRepo {
  void newId;
  const repo = new InMemoryShardControlRepo();
  repo.putShard({
    shardId: 'shard-01',
    shardName: 'shard-01',
    host: '127.0.0.1',
    port: 5432,
    databaseName: 'mes_shard_01',
    role: 'primary',
    status: 'active',
  });
  repo.putTenant({
    tenantId: 'tenant-xude',
    tenantCode: 'xude',
    tenantName: '旭德铝制品',
    status: 'active',
  });
  repo.putRoute({
    tenantId: 'tenant-xude',
    shardId: 'shard-01',
    routeEpoch: 1,
    routeStatus: 'active',
  });
  repo.putWriteFence({
    tenantId: 'tenant-xude',
    shardId: 'shard-01',
    routeEpoch: 1,
    fenceState: 'active',
  });
  return repo;
}
