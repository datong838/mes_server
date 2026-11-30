import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * partitionPolicy.list
 * 模块 M-infra / 域 partition
 *
 * 返回指定租户(tenant_id)的全部表分区策略。
 * 只读控制面表 partition_policy，不触碰业务表。
 * 全链路按 tenant_id 隔离：入参 tenant_id 必须来自认证租户，禁止跨租户查询。
 */

/** 分区模式 */
export type PartitionMode = 'monthly' | 'yearly' | 'daily' | 'none';

/** 策略状态 */
export type PartitionStatus = 'active' | 'inactive' | 'pending';

/** 单表分区策略 */
export interface PartitionPolicyRow {
  tenant_id: string;
  table_name: string;
  mode: PartitionMode;
  effective_from: string; // YYYY-MM
  status: PartitionStatus;
}

/** 列表返回 */
export interface PartitionPolicyListResult {
  tenant_id: string;
  total: number;
  items: PartitionPolicyRow[];
}

/** 统一错误码 */
export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN_TENANT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/** 认证上下文（由上游鉴权中间件注入） */
export interface AuthContext {
  tenantId: string;
  shard: string;
}

/** 数据访问层：只读控制面表 partition_policy */
export interface PartitionPolicyRepo {
  /**
   * 按 tenant_id 查询全部表策略。
   * 必须带 tenant_id 作为分区/锚定位键，禁止无 tenant 全表扫描。
   */
  listByTenant(tenantId: string): Promise<PartitionPolicyRow[]>;
}

const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const EFFECTIVE_FROM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const VALID_MODES: ReadonlySet<string> = new Set(['monthly', 'yearly', 'daily', 'none']);
const VALID_STATUS: ReadonlySet<string> = new Set(['active', 'inactive', 'pending']);

/** 入参校验：tenant_id 必填且格式合法 */
export function validateListInput(raw: unknown): HandlerResponse<string> {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'query must be an object' } };
  }
  const q = raw as Record<string, unknown>;
  const tenantId = q['tenant_id'];
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenant_id is required' } };
  }
  if (!TENANT_ID_RE.test(tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenant_id format invalid' } };
  }
  return { ok: true, data: tenantId };
}

/** 校验认证租户与入参租户一致，禁止跨租户查询 */
export function assertTenantScope(auth: AuthContext | undefined, tenantId: string): HandlerError | null {
  if (!auth || typeof auth.tenantId !== 'string' || auth.tenantId.length === 0) {
    return { code: 'UNAUTHENTICATED', message: 'authentication required' };
  }
  if (auth.tenantId !== tenantId) {
    return { code: 'FORBIDDEN_TENANT', message: 'cross-tenant access denied' };
  }
  return null;
}

/** 校验单行策略数据完整性（防御脏数据） */
function isValidRow(row: PartitionPolicyRow): boolean {
  return (
    typeof row.tenant_id === 'string' &&
    row.tenant_id.length > 0 &&
    typeof row.table_name === 'string' &&
    row.table_name.length > 0 &&
    VALID_MODES.has(row.mode) &&
    typeof row.effective_from === 'string' &&
    EFFECTIVE_FROM_RE.test(row.effective_from) &&
    VALID_STATUS.has(row.status)
  );
}

/** service：业务编排 */
export async function listPartitionPolicies(
  repo: PartitionPolicyRepo,
  auth: AuthContext | undefined,
  rawQuery: unknown,
): Promise<HandlerResponse<PartitionPolicyListResult>> {
  const input = validateListInput(rawQuery);
  if (!input.ok) {
    return input;
  }
  const tenantId = input.data;

  const scopeErr = assertTenantScope(auth, tenantId);
  if (scopeErr) {
    return { ok: false, error: scopeErr };
  }

  let rows: PartitionPolicyRow[];
  try {
    rows = await repo.listByTenant(tenantId);
  } catch (e) {
    return {
      ok: false,
      error: { code: 'INTERNAL', message: e instanceof Error ? e.message : 'repo failure' },
    };
  }

  // 只返回本租户数据，并过滤非法行
  const items = rows
    .filter((r) => r.tenant_id === tenantId && isValidRow(r))
    .map((r) => ({
      tenant_id: r.tenant_id,
      table_name: r.table_name,
      mode: r.mode,
      effective_from: r.effective_from,
      status: r.status,
    }))
    .sort((a, b) => a.table_name.localeCompare(b.table_name));

  return { ok: true, data: { tenant_id: tenantId, total: items.length, items } };
}

/** handler：入参解析 + 编排 + 响应 */
export async function handlePartitionPolicyList(
  repo: PartitionPolicyRepo,
  auth: AuthContext | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const query: Record<string, string> = {};
  for (const [k, v] of url.searchParams.entries()) {
    query[k] = v;
  }

  const result = await listPartitionPolicies(repo, auth, query);

  if (result.ok) {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(result.data));
    return;
  }

  const statusByCode: Record<ErrorCode, number> = {
    INVALID_ARGUMENT: 400,
    UNAUTHENTICATED: 401,
    FORBIDDEN_TENANT: 403,
    INTERNAL: 500,
  };
  res.statusCode = statusByCode[result.error.code];
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ error: result.error }));
}
