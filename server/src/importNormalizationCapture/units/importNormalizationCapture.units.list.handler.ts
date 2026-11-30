import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * importNormalizationCapture.units.list
 *
 * 读路径键原则：必须携带 tenant + 分区键/锚定位（业务日期），禁止无 tenant 跨租户查询，
 * 禁止裸 UUID 查分区表，禁止无锚业务日期。
 */

export interface UnitsListQuery {
  tenantId: string;
  /** 锚定业务日期（分区键），格式 YYYY-MM-DD */
  bizDate: string;
  /** 可选：归一化批次 ID（非分区键，仅过滤） */
  batchId?: string;
  /** 可选：分页游标（单位编码，字典序） */
  cursor?: string;
  /** 可选：每页条数，默认 50，最大 200 */
  limit?: number;
}

export interface UnitRecord {
  tenantId: string;
  bizDate: string;
  unitCode: string;
  unitName: string;
  normalizedName: string;
  batchId: string;
  updatedAt: string;
}

export interface UnitsListResponse {
  items: UnitRecord[];
  nextCursor: string | null;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_TENANT'
  | 'MISSING_BIZ_DATE'
  | 'INVALID_BIZ_DATE'
  | 'INVALID_LIMIT'
  | 'INTERNAL_ERROR';

export interface ApiError {
  code: ErrorCode;
  message: string;
}

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

const BIZ_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TENANT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function isValidBizDate(value: string): boolean {
  if (!BIZ_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map((p) => Number.parseInt(p, 10));
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/** 输入校验：handler 层职责 */
export function validateQuery(raw: Record<string, unknown>): ApiResult<UnitsListQuery> {
  const tenantId = typeof raw.tenantId === 'string' ? raw.tenantId.trim() : '';
  if (!tenantId) {
    return { ok: false, error: { code: 'MISSING_TENANT', message: 'tenantId is required' } };
  }
  if (!TENANT_RE.test(tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId format invalid' } };
  }

  const bizDate = typeof raw.bizDate === 'string' ? raw.bizDate.trim() : '';
  if (!bizDate) {
    return { ok: false, error: { code: 'MISSING_BIZ_DATE', message: 'bizDate is required (partition anchor)' } };
  }
  if (!isValidBizDate(bizDate)) {
    return { ok: false, error: { code: 'INVALID_BIZ_DATE', message: 'bizDate must be a valid YYYY-MM-DD date' } };
  }

  let batchId: string | undefined;
  if (raw.batchId !== undefined && raw.batchId !== null && raw.batchId !== '') {
    if (typeof raw.batchId !== 'string' || !UUID_RE.test(raw.batchId)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'batchId must be a UUID' } };
    }
    batchId = raw.batchId;
  }

  let cursor: string | undefined;
  if (raw.cursor !== undefined && raw.cursor !== null && raw.cursor !== '') {
    if (typeof raw.cursor !== 'string' || raw.cursor.length > 128) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'cursor invalid' } };
    }
    cursor = raw.cursor;
  }

  let limit = DEFAULT_LIMIT;
  if (raw.limit !== undefined && raw.limit !== null && raw.limit !== '') {
    const n = typeof raw.limit === 'number' ? raw.limit : Number.parseInt(String(raw.limit), 10);
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
      return { ok: false, error: { code: 'INVALID_LIMIT', message: `limit must be integer in [1, ${MAX_LIMIT}]` } };
    }
    limit = n;
  }

  return { ok: true, data: { tenantId, bizDate, batchId, cursor, limit } };
}

/** repo 层：数据访问抽象（按冻结表结构，tenant + biz_date 分区键定位） */
export interface UnitsRepo {
  listByTenantAndDate(params: {
    tenantId: string;
    bizDate: string;
    batchId?: string;
    cursor?: string;
    limit: number;
  }): Promise<UnitRecord[]>;
}

/** service 层：业务编排 */
export async function listUnits(
  repo: UnitsRepo,
  query: UnitsListQuery,
): Promise<ApiResult<UnitsListResponse>> {
  const limit = query.limit ?? DEFAULT_LIMIT;
  try {
    // 多取一条用于判断是否还有下一页
    const rows = await repo.listByTenantAndDate({
      tenantId: query.tenantId,
      bizDate: query.bizDate,
      batchId: query.batchId,
      cursor: query.cursor,
      limit: limit + 1,
    });
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].unitCode : null;
    return { ok: true, data: { items, nextCursor } };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

/** handler 层：入参校验 + 编排 */
export async function handleUnitsList(
  repo: UnitsRepo,
  rawQuery: Record<string, unknown>,
): Promise<ApiResult<UnitsListResponse>> {
  const validated = validateQuery(rawQuery);
  if (!validated.ok) return validated;
  return listUnits(repo, validated.data);
}

/** 从 IncomingMessage 提取 query 参数 */
export function parseQueryFromRequest(req: IncomingMessage): Record<string, unknown> {
  const url = req.url ?? '';
  const idx = url.indexOf('?');
  const out: Record<string, unknown> = {};
  if (idx < 0) return out;
  const search = new URLSearchParams(url.slice(idx + 1));
  for (const [k, v] of search.entries()) {
    out[k] = v;
  }
  return out;
}

/** HTTP 适配器：便于路由挂载 */
export async function unitsListHttpHandler(
  repo: UnitsRepo,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const result = await handleUnitsList(repo, parseQueryFromRequest(req));
  if (result.ok) {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(result.data));
    return;
  }
  const status =
    result.error.code === 'INTERNAL_ERROR'
      ? 500
      : result.error.code === 'MISSING_TENANT' || result.error.code === 'MISSING_BIZ_DATE'
        ? 400
        : 422;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ error: result.error }));
}
