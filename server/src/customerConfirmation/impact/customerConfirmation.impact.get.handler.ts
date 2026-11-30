import type { Pool, PoolClient } from 'pg';

/**
 * customerConfirmation.impact.get
 *
 * 读路径：必须带 tenant + 分区键/锚定位。
 * 本接口用于查询某客户确认单（customerConfirmation）的影响范围（impact）。
 * 锚定位：tenant_id + customer_confirmation_id + business_date（业务日期，命中分区）。
 */

export interface ImpactGetRequest {
  tenantId: string;
  customerConfirmationId: string;
  businessDate: string; // ISO date: YYYY-MM-DD
}

export interface ImpactItem {
  impactId: string;
  impactType: string;
  refType: string;
  refId: string;
  quantity: number;
  status: string;
}

export interface ImpactGetResponse {
  tenantId: string;
  customerConfirmationId: string;
  businessDate: string;
  items: ImpactItem[];
  total: number;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'TENANT_REQUIRED'
  | 'ANCHOR_REQUIRED'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidDate(v: string): boolean {
  if (!DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** 入参校验：tenant + 分区键/锚定位 强制存在 */
export function validateRequest(raw: unknown): HandlerResult<ImpactGetRequest> {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const r = raw as Record<string, unknown>;

  if (!isNonEmptyString(r.tenantId)) {
    return { ok: false, error: { code: 'TENANT_REQUIRED', message: 'tenantId is required' } };
  }
  if (!UUID_RE.test(r.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId must be a UUID' } };
  }
  if (!isNonEmptyString(r.customerConfirmationId)) {
    return { ok: false, error: { code: 'ANCHOR_REQUIRED', message: 'customerConfirmationId is required' } };
  }
  if (!UUID_RE.test(r.customerConfirmationId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'customerConfirmationId must be a UUID' } };
  }
  if (!isNonEmptyString(r.businessDate)) {
    return { ok: false, error: { code: 'ANCHOR_REQUIRED', message: 'businessDate is required' } };
  }
  if (!isValidDate(r.businessDate)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'businessDate must be YYYY-MM-DD' } };
  }

  return {
    ok: true,
    data: {
      tenantId: r.tenantId,
      customerConfirmationId: r.customerConfirmationId,
      businessDate: r.businessDate,
    },
  };
}

/** repo 层：带 tenant + 分区锚定位查询，命中目标分区 */
export async function fetchImpact(
  client: Pool | PoolClient,
  req: ImpactGetRequest,
): Promise<ImpactItem[]> {
  const sql = `
    SELECT impact_id, impact_type, ref_type, ref_id, quantity, status
    FROM customer_confirmation_impact
    WHERE tenant_id = $1
      AND customer_confirmation_id = $2
      AND business_date = $3::date
    ORDER BY impact_id
  `;
  const res = await client.query<{
    impact_id: string;
    impact_type: string;
    ref_type: string;
    ref_id: string;
    quantity: string | number;
    status: string;
  }>(sql, [req.tenantId, req.customerConfirmationId, req.businessDate]);

  return res.rows.map((row) => ({
    impactId: row.impact_id,
    impactType: row.impact_type,
    refType: row.ref_type,
    refId: row.ref_id,
    quantity: typeof row.quantity === 'number' ? row.quantity : Number(row.quantity),
    status: row.status,
  }));
}

/** service 层：编排校验 + 数据访问 */
export async function getImpact(
  client: Pool | PoolClient,
  raw: unknown,
): Promise<HandlerResult<ImpactGetResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) return validated;
  const req = validated.data;

  try {
    const items = await fetchImpact(client, req);
    return {
      ok: true,
      data: {
        tenantId: req.tenantId,
        customerConfirmationId: req.customerConfirmationId,
        businessDate: req.businessDate,
        items,
        total: items.length,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

/** handler 层：对外入口 */
export async function handler(
  client: Pool | PoolClient,
  raw: unknown,
): Promise<HandlerResult<ImpactGetResponse>> {
  return getImpact(client, raw);
}

export default handler;
