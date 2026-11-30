import { randomUUID } from 'node:crypto';

/**
 * T-G3-shard-guard
 *
 * 分片写守卫：
 *  - 路由解析只接受「经认证的 tenantId」（来自 T-auth.whoami），绝不接受调用方自报 tenant。
 *  - 路由带 epoch，写事务必须持有本地 tenant_write_fence 共享行锁（SELECT ... FOR SHARE）。
 *  - 旧 epoch / blocked / 非本节点 一律拒绝写。
 *  - 不依赖 HTTP 路由缓存，也不依赖墙钟 TTL：所有判定基于 DB 中的 epoch 与 fence 状态。
 */

export type FenceState = 'active' | 'draining' | 'blocked';

export interface TenantRoute {
  tenantId: string;
  shardId: string;
  epoch: number;
  schemaVersion: string;
}

export interface TenantWriteFence {
  tenantId: string;
  state: FenceState;
  epoch: number;
  /** 当前持有写权的节点；null 表示无主 */
  ownerNodeId: string | null;
}

/** 认证上下文：由 T-auth.whoami 提供，tenantId 不可由调用方覆盖 */
export interface AuthContext {
  tenantId: string;
  subjectId: string;
}

/** 数据访问层：对应 tenant_route / tenant_write_fence 两张表 */
export interface ShardRepo {
  findRoute(tenantId: string): Promise<TenantRoute | null>;
  /** 在事务内以 FOR SHARE 读取 fence 行（本地行锁） */
  lockFenceForShare(tenantId: string): Promise<TenantWriteFence | null>;
}

/** 事务句柄：由调用方（正式写事务）提供，guard 只在其内部做校验 */
export interface WriteTx {
  readonly nodeId: string;
  readonly repo: ShardRepo;
}

export type GuardErrorCode =
  | 'UNAUTHENTICATED'
  | 'INVALID_TENANT'
  | 'ROUTE_NOT_FOUND'
  | 'FENCE_NOT_FOUND'
  | 'FENCE_BLOCKED'
  | 'FENCE_DRAINING'
  | 'EPOCH_STALE'
  | 'NOT_FENCE_OWNER';

export class ShardGuardError extends Error {
  readonly code: GuardErrorCode;
  readonly status: number;

  constructor(code: GuardErrorCode, message: string, status: number) {
    super(message);
    this.name = 'ShardGuardError';
    this.code = code;
    this.status = status;
  }
}

export interface WriteDecision {
  tenantId: string;
  shardId: string;
  epoch: number;
  schemaVersion: string;
  fenceState: FenceState;
  nodeId: string;
  /** 本次写事务的幂等键，用于重复提交去重 */
  writeToken: string;
}

export interface ShardGuardDeps {
  repo: ShardRepo;
  /** 本节点标识；用于「非本节点拒绝写」判定 */
  nodeId: string;
  /** 可注入的幂等键生成器，默认 randomUUID */
  newId?: () => string;
}

const TENANT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function assertAuth(auth: AuthContext | null | undefined): AuthContext {
  if (auth == null || typeof auth !== 'object') {
    throw new ShardGuardError('UNAUTHENTICATED', 'missing auth context', 401);
  }
  const tenantId = auth.tenantId;
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new ShardGuardError('UNAUTHENTICATED', 'auth context has no tenantId', 401);
  }
  if (!TENANT_RE.test(tenantId)) {
    throw new ShardGuardError('INVALID_TENANT', 'malformed tenantId', 400);
  }
  return auth;
}

/**
 * 解析写路由：只从认证租户解析，忽略任何调用方自报的 tenant 参数。
 * 返回的 epoch 必须与 fence 行 epoch 一致，否则视为旧 epoch。
 */
export async function resolveWriteRoute(
  deps: ShardGuardDeps,
  auth: AuthContext | null | undefined,
): Promise<TenantRoute> {
  const ctx = assertAuth(auth);
  const route = await deps.repo.findRoute(ctx.tenantId);
  if (route == null) {
    throw new ShardGuardError('ROUTE_NOT_FOUND', 'no route for tenant', 404);
  }
  if (route.tenantId !== ctx.tenantId) {
    // 防御：repo 返回了别的租户路由，视为越权
    throw new ShardGuardError('INVALID_TENANT', 'route tenant mismatch', 403);
  }
  if (!Number.isInteger(route.epoch) || route.epoch < 0) {
    throw new ShardGuardError('EPOCH_STALE', 'invalid route epoch', 409);
  }
  return route;
}

/**
 * 在正式写事务内校验写权限。
 * 调用方必须已开启事务，并在事务内调用本函数（内部执行 FOR SHARE 行锁）。
 */
export async function guardWrite(
  deps: ShardGuardDeps,
  tx: WriteTx,
  auth: AuthContext | null | undefined,
  claimedEpoch: number,
): Promise<WriteDecision> {
  const ctx = assertAuth(auth);

  if (tx.nodeId !== deps.nodeId) {
    throw new ShardGuardError('NOT_FENCE_OWNER', 'tx node is not this node', 409);
  }
  if (!Number.isInteger(claimedEpoch) || claimedEpoch < 0) {
    throw new ShardGuardError('EPOCH_STALE', 'invalid claimed epoch', 409);
  }

  const route = await resolveWriteRoute(deps, ctx);

  // 旧 epoch：调用方持有的 epoch 落后于路由当前 epoch
  if (claimedEpoch !== route.epoch) {
    throw new ShardGuardError('EPOCH_STALE', 'claimed epoch is stale', 409);
  }

  // 正式事务持本地 tenant_write_fence 共享行锁
  const fence = await tx.repo.lockFenceForShare(ctx.tenantId);
  if (fence == null) {
    throw new ShardGuardError('FENCE_NOT_FOUND', 'no fence row for tenant', 409);
  }
  if (fence.tenantId !== ctx.tenantId) {
    throw new ShardGuardError('INVALID_TENANT', 'fence tenant mismatch', 403);
  }
  if (fence.state === 'blocked') {
    throw new ShardGuardError('FENCE_BLOCKED', 'tenant write fence is blocked', 423);
  }
  if (fence.state === 'draining') {
    throw new ShardGuardError('FENCE_DRAINING', 'tenant write fence is draining', 423);
  }
  if (fence.epoch !== route.epoch) {
    throw new ShardGuardError('EPOCH_STALE', 'fence epoch differs from route epoch', 409);
  }
  if (fence.ownerNodeId !== null && fence.ownerNodeId !== deps.nodeId) {
    throw new ShardGuardError('NOT_FENCE_OWNER', 'fence owned by another node', 409);
  }

  const newId = deps.newId ?? randomUUID;

  return {
    tenantId: ctx.tenantId,
    shardId: route.shardId,
    epoch: route.epoch,
    schemaVersion: route.schemaVersion,
    fenceState: fence.state,
    nodeId: deps.nodeId,
    writeToken: newId(),
  };
}
