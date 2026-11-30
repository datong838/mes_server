import { z } from 'zod';

/**
 * rulePolicy.draft.get
 *
 * Read path for a single rule-policy draft. Key principle (highest): every read
 * MUST carry tenant + partition/anchor key. We therefore require:
 *   - tenantId  (tenant isolation)
 *   - policyId  (business anchor / partition key)
 *   - draftVersion (business date/version anchor, no bare UUID scan)
 * A bare UUID lookup without tenant + anchor is rejected with a stable error code.
 */

export const ERROR_CODES = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  TENANT_REQUIRED: 'TENANT_REQUIRED',
  ANCHOR_REQUIRED: 'ANCHOR_REQUIRED',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/** Request contract for rulePolicy.draft.get. */
export interface GetDraftRequest {
  tenantId: string;
  policyId: string;
  draftVersion: number;
}

/** Response contract for rulePolicy.draft.get. */
export interface GetDraftResponse {
  tenantId: string;
  policyId: string;
  draftVersion: number;
  name: string;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  rules: ReadonlyArray<{ ruleId: string; expression: string }>;
  updatedAt: string;
}

/** Persisted row shape (frozen DDL: tenant_id + policy_id partition, draft_version anchor). */
export interface DraftRow {
  tenant_id: string;
  policy_id: string;
  draft_version: number;
  name: string;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  rules: ReadonlyArray<{ ruleId: string; expression: string }>;
  updated_at: string;
}

/** Repo abstraction: data access only, always tenant + partition scoped. */
export interface DraftRepo {
  findByKey(
    tenantId: string,
    policyId: string,
    draftVersion: number,
  ): Promise<DraftRow | null>;
}

const uuidLike = z
  .string()
  .min(1, 'must not be empty')
  .max(128, 'too long')
  .regex(/^[A-Za-z0-9_-]+$/, 'invalid id format');

const requestSchema = z
  .object({
    tenantId: uuidLike,
    policyId: uuidLike,
    draftVersion: z.number().int().nonnegative(),
  })
  .strict();

export function validateRequest(input: unknown): HandlerResult<GetDraftRequest> {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({
      path: i.path.join('.'),
      message: i.message,
    }));
    const missingTenant = issues.some((i) => i.path === 'tenantId');
    const missingAnchor = issues.some(
      (i) => i.path === 'policyId' || i.path === 'draftVersion',
    );
    const code: ErrorCode = missingTenant
      ? ERROR_CODES.TENANT_REQUIRED
      : missingAnchor
        ? ERROR_CODES.ANCHOR_REQUIRED
        : ERROR_CODES.INVALID_ARGUMENT;
    return {
      ok: false,
      error: { code, message: 'invalid request', details: { issues } },
    };
  }
  return { ok: true, data: parsed.data };
}

function toResponse(row: DraftRow): GetDraftResponse {
  return {
    tenantId: row.tenant_id,
    policyId: row.policy_id,
    draftVersion: row.draft_version,
    name: row.name,
    status: row.status,
    rules: row.rules,
    updatedAt: row.updated_at,
  };
}

/**
 * Handler: validate input, enforce tenant + anchor key discipline, then delegate
 * to the repo. Idempotent by nature (pure read): repeated identical calls return
 * the same result and never mutate state.
 */
export async function getDraft(
  input: unknown,
  repo: DraftRepo,
): Promise<HandlerResult<GetDraftResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const { tenantId, policyId, draftVersion } = validated.data;

  // Key guard: never allow a cross-tenant or unanchored lookup.
  if (!tenantId) {
    return {
      ok: false,
      error: { code: ERROR_CODES.TENANT_REQUIRED, message: 'tenantId is required' },
    };
  }
  if (!policyId || draftVersion === undefined || draftVersion === null) {
    return {
      ok: false,
      error: {
        code: ERROR_CODES.ANCHOR_REQUIRED,
        message: 'policyId and draftVersion are required anchors',
      },
    };
  }

  try {
    const row = await repo.findByKey(tenantId, policyId, draftVersion);
    if (!row) {
      return {
        ok: false,
        error: {
          code: ERROR_CODES.NOT_FOUND,
          message: 'draft not found',
          details: { tenantId, policyId, draftVersion },
        },
      };
    }
    return { ok: true, data: toResponse(row) };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: ERROR_CODES.INTERNAL,
        message: 'internal error',
        details: { reason: err instanceof Error ? err.message : String(err) },
      },
    };
  }
}
