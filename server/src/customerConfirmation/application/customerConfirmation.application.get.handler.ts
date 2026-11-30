import type { Pool, PoolClient } from 'pg';

/**
 * customerConfirmation.application.get
 *
 * Read path for a single customer confirmation application.
 * Key principle (highest priority): every read MUST be scoped by tenant and
 * anchored by a partition key / business date. No cross-tenant reads, no bare
 * UUID lookups against partitioned tables, no anchor-less business date scans.
 */

export interface GetApplicationRequest {
  tenantId: string;
  applicationId: string;
  /** Business date anchor (YYYY-MM-DD) used to prune partitions. */
  businessDate: string;
}

export interface CustomerConfirmationApplication {
  tenantId: string;
  applicationId: string;
  businessDate: string;
  customerId: string;
  status: string;
  confirmationType: string;
  createdAt: string;
  updatedAt: string;
}

export interface GetApplicationResponse {
  application: CustomerConfirmationApplication;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; data: GetApplicationResponse }
  | { ok: false; error: HandlerError };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidDate(v: string): boolean {
  if (!DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * Input validation. Returns a normalized request or an error.
 */
export function validateRequest(
  raw: unknown,
): { ok: true; value: GetApplicationRequest } | { ok: false; error: HandlerError } {
  if (raw === null || typeof raw !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const input = raw as Record<string, unknown>;

  if (!isNonEmptyString(input.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' },
    };
  }
  if (!isNonEmptyString(input.applicationId) || !UUID_RE.test(input.applicationId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'applicationId must be a UUID' },
    };
  }
  if (!isNonEmptyString(input.businessDate) || !isValidDate(input.businessDate)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'businessDate must be a valid YYYY-MM-DD date',
      },
    };
  }

  return {
    ok: true,
    value: {
      tenantId: input.tenantId.trim(),
      applicationId: input.applicationId.toLowerCase(),
      businessDate: input.businessDate,
    },
  };
}

interface ApplicationRow {
  tenant_id: string;
  application_id: string;
  business_date: string;
  customer_id: string;
  status: string;
  confirmation_type: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

/**
 * Repo layer: tenant + partition-key anchored query.
 * The WHERE clause always pins tenant_id AND business_date (partition key)
 * AND application_id, so the planner can prune to the target partition.
 */
export async function fetchApplication(
  db: Pool | PoolClient,
  req: GetApplicationRequest,
): Promise<CustomerConfirmationApplication | null> {
  const sql = `
    SELECT tenant_id, application_id, business_date, customer_id,
           status, confirmation_type, created_at, updated_at
      FROM customer_confirmation.application
     WHERE tenant_id = $1
       AND business_date = $2::date
       AND application_id = $3::uuid
     LIMIT 1
  `;
  const res = await db.query<ApplicationRow>(sql, [
    req.tenantId,
    req.businessDate,
    req.applicationId,
  ]);
  const row = res.rows[0];
  if (!row) return null;
  return {
    tenantId: row.tenant_id,
    applicationId: row.application_id,
    businessDate: row.business_date,
    customerId: row.customer_id,
    status: row.status,
    confirmationType: row.confirmation_type,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

/**
 * Handler: validate -> orchestrate -> map errors to codes.
 */
export async function handler(
  db: Pool | PoolClient,
  raw: unknown,
): Promise<HandlerResult> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }

  try {
    const application = await fetchApplication(db, validated.value);
    if (!application) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'customer confirmation application not found',
          details: {
            tenantId: validated.value.tenantId,
            applicationId: validated.value.applicationId,
            businessDate: validated.value.businessDate,
          },
        },
      };
    }
    return { ok: true, data: { application } };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'unexpected error',
      },
    };
  }
}

export default handler;
