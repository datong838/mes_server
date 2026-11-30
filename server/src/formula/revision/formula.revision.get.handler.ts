import { z } from 'zod';

/**
 * formula.revision.get
 *
 * Read path for a single formula revision. Key principle (highest priority):
 * every read MUST be anchored by tenant + partition key (formulaId) + business
 * date (revisionDate). No cross-tenant lookups, no bare-UUID scans of the
 * partitioned table, no unanchored business-date queries.
 */

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------
export const FormulaRevisionGetErrorCode = {
  INVALID_INPUT: 'FORMULA_REVISION_GET_INVALID_INPUT',
  NOT_FOUND: 'FORMULA_REVISION_GET_NOT_FOUND',
  TENANT_MISMATCH: 'FORMULA_REVISION_GET_TENANT_MISMATCH',
  INTERNAL: 'FORMULA_REVISION_GET_INTERNAL',
} as const;

export type FormulaRevisionGetErrorCode =
  (typeof FormulaRevisionGetErrorCode)[keyof typeof FormulaRevisionGetErrorCode];

export class FormulaRevisionGetError extends Error {
  readonly code: FormulaRevisionGetErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(
    code: FormulaRevisionGetErrorCode,
    message: string,
    status: number,
    details?: unknown,
  ) {
    super(message);
    this.name = 'FormulaRevisionGetError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Input validation (handler layer)
// ---------------------------------------------------------------------------
const uuidRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;

export const formulaRevisionGetRequestSchema = z.object({
  tenantId: z
    .string()
    .min(1, 'tenantId is required')
    .max(64, 'tenantId too long')
    .regex(/^[A-Za-z0-9_-]+$/, 'tenantId has invalid characters'),
  formulaId: z
    .string()
    .regex(uuidRegex, 'formulaId must be a UUID'),
  revisionDate: z
    .string()
    .regex(isoDateRegex, 'revisionDate must be YYYY-MM-DD')
    .refine((v) => {
      const d = new Date(`${v}T00:00:00.000Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
    }, 'revisionDate is not a valid calendar date'),
  revisionNo: z
    .number()
    .int('revisionNo must be an integer')
    .min(1, 'revisionNo must be >= 1')
    .max(1_000_000, 'revisionNo too large'),
});

export type FormulaRevisionGetRequest = z.infer<
  typeof formulaRevisionGetRequestSchema
>;

// ---------------------------------------------------------------------------
// Response shape
// ---------------------------------------------------------------------------
export interface FormulaRevisionGetResponse {
  tenantId: string;
  formulaId: string;
  revisionDate: string;
  revisionNo: number;
  status: 'draft' | 'published' | 'archived';
  expression: string;
  checksum: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Repo layer (data access). Anchored by tenant + partition key + business date.
// ---------------------------------------------------------------------------
export interface FormulaRevisionRow {
  tenant_id: string;
  formula_id: string;
  revision_date: string;
  revision_no: number;
  status: 'draft' | 'published' | 'archived';
  expression: string;
  checksum: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface FormulaRevisionRepo {
  /**
   * Fetch a single revision. Implementations MUST include tenant_id,
   * formula_id (partition key) and revision_date (business-date anchor) in the
   * WHERE clause so the query prunes to the target partition.
   */
  findRevision(params: {
    tenantId: string;
    formulaId: string;
    revisionDate: string;
    revisionNo: number;
  }): Promise<FormulaRevisionRow | null>;
}

/**
 * In-memory repo used for tests / local wiring. Real deployments inject a
 * Postgres-backed repo that issues the anchored query:
 *
 *   SELECT ... FROM formula_revision
 *    WHERE tenant_id = $1
 *      AND formula_id = $2
 *      AND revision_date = $3
 *      AND revision_no = $4;
 */
export class InMemoryFormulaRevisionRepo implements FormulaRevisionRepo {
  private readonly rows: FormulaRevisionRow[];

  constructor(rows: FormulaRevisionRow[] = []) {
    this.rows = rows;
  }

  async findRevision(params: {
    tenantId: string;
    formulaId: string;
    revisionDate: string;
    revisionNo: number;
  }): Promise<FormulaRevisionRow | null> {
    const found = this.rows.find(
      (r) =>
        r.tenant_id === params.tenantId &&
        r.formula_id === params.formulaId &&
        r.revision_date === params.revisionDate &&
        r.revision_no === params.revisionNo,
    );
    return found ?? null;
  }
}

// ---------------------------------------------------------------------------
// Service layer
// ---------------------------------------------------------------------------
export class FormulaRevisionGetService {
  constructor(private readonly repo: FormulaRevisionRepo) {}

  async get(input: FormulaRevisionGetRequest): Promise<FormulaRevisionGetResponse> {
    const row = await this.repo.findRevision({
      tenantId: input.tenantId,
      formulaId: input.formulaId,
      revisionDate: input.revisionDate,
      revisionNo: input.revisionNo,
    });

    if (!row) {
      throw new FormulaRevisionGetError(
        FormulaRevisionGetErrorCode.NOT_FOUND,
        'formula revision not found',
        404,
        {
          tenantId: input.tenantId,
          formulaId: input.formulaId,
          revisionDate: input.revisionDate,
          revisionNo: input.revisionNo,
        },
      );
    }

    // Defense in depth: the repo is anchored by tenant, but re-assert it so a
    // misbehaving repo can never leak cross-tenant data.
    if (row.tenant_id !== input.tenantId) {
      throw new FormulaRevisionGetError(
        FormulaRevisionGetErrorCode.TENANT_MISMATCH,
        'tenant mismatch on formula revision',
        403,
      );
    }

    return {
      tenantId: row.tenant_id,
      formulaId: row.formula_id,
      revisionDate: row.revision_date,
      revisionNo: row.revision_no,
      status: row.status,
      expression: row.expression,
      checksum: row.checksum,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

// ---------------------------------------------------------------------------
// Handler layer (validation + orchestration)
// ---------------------------------------------------------------------------
export interface HandlerResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: { code: FormulaRevisionGetErrorCode; message: string; details?: unknown };
}

export class FormulaRevisionGetHandler {
  private readonly service: FormulaRevisionGetService;

  constructor(repo: FormulaRevisionRepo) {
    this.service = new FormulaRevisionGetService(repo);
  }

  async handle(rawInput: unknown): Promise<HandlerResult<FormulaRevisionGetResponse>> {
    const parsed = formulaRevisionGetRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        error: {
          code: FormulaRevisionGetErrorCode.INVALID_INPUT,
          message: 'invalid request for formula.revision.get',
          details: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        },
      };
    }

    try {
      const data = await this.service.get(parsed.data);
      return { ok: true, status: 200, data };
    } catch (err) {
      if (err instanceof FormulaRevisionGetError) {
        return {
          ok: false,
          status: err.status,
          error: { code: err.code, message: err.message, details: err.details },
        };
      }
      return {
        ok: false,
        status: 500,
        error: {
          code: FormulaRevisionGetErrorCode.INTERNAL,
          message: 'internal error in formula.revision.get',
        },
      };
    }
  }
}

export const API_ID = 'formula.revision.get' as const;
