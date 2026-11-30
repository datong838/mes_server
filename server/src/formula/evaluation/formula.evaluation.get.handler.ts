import { createHash } from 'node:crypto';

/**
 * formula.evaluation.get
 *
 * Read path for a single formula evaluation record.
 *
 * Key principle (highest priority): every read MUST be anchored by
 *   - tenantId (no cross-tenant reads)
 *   - partition key / anchor: formulaId + businessDate (no bare UUID lookups
 *     against partitioned tables, no lookups without a business-date anchor)
 *
 * Layering (co-located in this file):
 *   - handler: input validation + orchestration + error codes
 *   - service: business rules
 *   - repo:    data access (tenant + partition-key anchored)
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FormulaEvaluationGetRequest {
  tenantId: string;
  formulaId: string;
  /** Business date anchor, ISO date `YYYY-MM-DD`. Required for partition pruning. */
  businessDate: string;
  /** Optional evaluation id; when present it must belong to the anchored partition. */
  evaluationId?: string;
}

export interface FormulaEvaluationRecord {
  tenantId: string;
  formulaId: string;
  businessDate: string;
  evaluationId: string;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  result: string | null;
  evaluatedAt: string;
  version: number;
}

export interface FormulaEvaluationGetResponse {
  record: FormulaEvaluationRecord;
  /** Stable ETag derived from record content, for idempotent reads / caching. */
  etag: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'TENANT_REQUIRED'
  | 'ANCHOR_REQUIRED'
  | 'NOT_FOUND'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

// ---------------------------------------------------------------------------
// Repo layer (data access)
// ---------------------------------------------------------------------------

/**
 * Repository contract. Implementations MUST scope every query by tenantId and
 * the partition anchor (formulaId + businessDate).
 */
export interface FormulaEvaluationRepo {
  /**
   * Fetch the latest evaluation for the anchored partition.
   * Anchor: tenantId + formulaId + businessDate.
   */
  findLatestByAnchor(anchor: {
    tenantId: string;
    formulaId: string;
    businessDate: string;
  }): Promise<FormulaEvaluationRecord | null>;

  /**
   * Fetch a specific evaluation by id, but ONLY within the anchored partition.
   * Anchor: tenantId + formulaId + businessDate + evaluationId.
   */
  findByIdInAnchor(anchor: {
    tenantId: string;
    formulaId: string;
    businessDate: string;
    evaluationId: string;
  }): Promise<FormulaEvaluationRecord | null>;
}

/**
 * In-memory repo used for tests and as a reference implementation.
 * Enforces the tenant + partition-anchor invariant at the data layer.
 */
export class InMemoryFormulaEvaluationRepo implements FormulaEvaluationRepo {
  private readonly rows: FormulaEvaluationRecord[];

  constructor(rows: FormulaEvaluationRecord[] = []) {
    this.rows = rows.map((r) => ({ ...r }));
  }

  async findLatestByAnchor(anchor: {
    tenantId: string;
    formulaId: string;
    businessDate: string;
  }): Promise<FormulaEvaluationRecord | null> {
    const matches = this.rows.filter(
      (r) =>
        r.tenantId === anchor.tenantId &&
        r.formulaId === anchor.formulaId &&
        r.businessDate === anchor.businessDate,
    );
    if (matches.length === 0) return null;
    matches.sort((a, b) => {
      if (a.evaluatedAt === b.evaluatedAt) return b.version - a.version;
      return a.evaluatedAt < b.evaluatedAt ? 1 : -1;
    });
    return { ...matches[0] };
  }

  async findByIdInAnchor(anchor: {
    tenantId: string;
    formulaId: string;
    businessDate: string;
    evaluationId: string;
  }): Promise<FormulaEvaluationRecord | null> {
    const found = this.rows.find(
      (r) =>
        r.tenantId === anchor.tenantId &&
        r.formulaId === anchor.formulaId &&
        r.businessDate === anchor.businessDate &&
        r.evaluationId === anchor.evaluationId,
    );
    return found ? { ...found } : null;
  }
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

function isValidBusinessDate(v: unknown): v is string {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return false;
  const [y, m, d] = v.split('-').map((p) => Number.parseInt(p, 10));
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function computeEtag(record: FormulaEvaluationRecord): string {
  const payload = JSON.stringify({
    tenantId: record.tenantId,
    formulaId: record.formulaId,
    businessDate: record.businessDate,
    evaluationId: record.evaluationId,
    status: record.status,
    result: record.result,
    evaluatedAt: record.evaluatedAt,
    version: record.version,
  });
  return '"' + createHash('sha256').update(payload).digest('hex') + '"';
}

// ---------------------------------------------------------------------------
// Service layer (business rules)
// ---------------------------------------------------------------------------

export class FormulaEvaluationGetService {
  constructor(private readonly repo: FormulaEvaluationRepo) {}

  async get(input: {
    tenantId: string;
    formulaId: string;
    businessDate: string;
    evaluationId?: string;
  }): Promise<FormulaEvaluationRecord | null> {
    if (input.evaluationId !== undefined) {
      return this.repo.findByIdInAnchor({
        tenantId: input.tenantId,
        formulaId: input.formulaId,
        businessDate: input.businessDate,
        evaluationId: input.evaluationId,
      });
    }
    return this.repo.findLatestByAnchor({
      tenantId: input.tenantId,
      formulaId: input.formulaId,
      businessDate: input.businessDate,
    });
  }
}

// ---------------------------------------------------------------------------
// Handler layer (validation + orchestration + error codes)
// ---------------------------------------------------------------------------

export class FormulaEvaluationGetHandler {
  private readonly service: FormulaEvaluationGetService;

  constructor(repo: FormulaEvaluationRepo) {
    this.service = new FormulaEvaluationGetService(repo);
  }

  async handle(
    raw: unknown,
  ): Promise<HandlerResult<FormulaEvaluationGetResponse>> {
    // --- input validation -------------------------------------------------
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'request body must be an object',
        },
      };
    }

    const req = raw as Record<string, unknown>;

    if (!isNonEmptyString(req.tenantId)) {
      return {
        ok: false,
        error: {
          code: 'TENANT_REQUIRED',
          message: 'tenantId is required (no cross-tenant reads allowed)',
        },
      };
    }

    if (!isValidUuid(req.formulaId)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'formulaId must be a valid UUID',
          details: { field: 'formulaId' },
        },
      };
    }

    if (!isValidBusinessDate(req.businessDate)) {
      return {
        ok: false,
        error: {
          code: 'ANCHOR_REQUIRED',
          message:
            'businessDate is required and must be a valid YYYY-MM-DD date (partition anchor)',
          details: { field: 'businessDate' },
        },
      };
    }

    let evaluationId: string | undefined;
    if (req.evaluationId !== undefined && req.evaluationId !== null) {
      if (!isValidUuid(req.evaluationId)) {
        return {
          ok: false,
          error: {
            code: 'INVALID_ARGUMENT',
            message: 'evaluationId must be a valid UUID when provided',
            details: { field: 'evaluationId' },
          },
        };
      }
      evaluationId = req.evaluationId;
    }

    const tenantId = req.tenantId.trim();
    const formulaId = req.formulaId;
    const businessDate = req.businessDate;

    // --- orchestration ----------------------------------------------------
    try {
      const record = await this.service.get({
        tenantId,
        formulaId,
        businessDate,
        ...(evaluationId !== undefined ? { evaluationId } : {}),
      });

      if (record === null) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: 'formula evaluation not found for the given anchor',
            details: { tenantId, formulaId, businessDate, evaluationId },
          },
        };
      }

      // Defensive invariant: repo must never leak across tenant / partition.
      if (
        record.tenantId !== tenantId ||
        record.formulaId !== formulaId ||
        record.businessDate !== businessDate
      ) {
        return {
          ok: false,
          error: {
            code: 'INTERNAL',
            message: 'anchor invariant violated by data layer',
          },
        };
      }

      return {
        ok: true,
        value: { record, etag: computeEtag(record) },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: err instanceof Error ? err.message : 'unexpected error',
        },
      };
    }
  }
}

export function createFormulaEvaluationGetHandler(
  repo: FormulaEvaluationRepo,
): FormulaEvaluationGetHandler {
  return new FormulaEvaluationGetHandler(repo);
}
