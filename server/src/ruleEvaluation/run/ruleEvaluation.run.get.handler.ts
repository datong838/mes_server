import { randomUUID } from 'node:crypto';

export type RuleEvaluationRunStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface RuleEvaluationRunGetQuery {
  tenantId: string;
  runId: string;
  /** 业务日期锚点（分区键），格式 YYYY-MM-DD */
  bizDate: string;
}

export interface RuleEvaluationRunRecord {
  tenantId: string;
  runId: string;
  bizDate: string;
  ruleSetId: string;
  status: RuleEvaluationRunStatus;
  evaluatedCount: number;
  failedCount: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RuleEvaluationRunGetResult {
  run: RuleEvaluationRunRecord;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'TENANT_MISMATCH'
  | 'INTERNAL';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface RuleEvaluationRunRepo {
  /**
   * 读路径必须带 tenant + 分区键（bizDate）锚定，禁止跨租户与裸 UUID 查分区表。
   */
  findByTenantRunAndDate(
    tenantId: string,
    runId: string,
    bizDate: string,
  ): Promise<RuleEvaluationRunRecord | null>;
}

export interface RuleEvaluationRunGetDeps {
  repo: RuleEvaluationRunRepo;
  newId?: () => string;
}

const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BIZ_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isMoldError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isValidBizDate(value: string): boolean {
  if (!BIZ_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map((p) => Number.parseInt(p, 10));
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return false;
  if (m < 1 || m > 12) return false;
  if (d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function validate(
  input: RuleEvaluationRunGetQuery,
): HandlerResult<RuleEvaluationRunGetQuery> | RuleEvaluationRunGetQuery {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'query must be an object' },
    };
  }
  const { tenantId, runId, bizDate } = input;
  if (typeof tenantId !== 'string' || !TENANT_ID_RE.test(tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid' },
    };
  }
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'runId is invalid' },
    };
  }
  if (typeof bizDate !== 'string' || !isValidBizDate(bizDate)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'bizDate is invalid (YYYY-MM-DD)' },
    };
  }
  return { tenantId, runId, bizDate };
}

export function createRuleEvaluationRunGetHandler(deps: RuleEvaluationRunGetDeps) {
  const newId = deps.newId ?? randomUUID;

  return async function ruleEvaluationRunGet(
    query: RuleEvaluationRunGetQuery,
  ): Promise<HandlerResult<RuleEvaluationRunGetResult>> {
    const validated = validate(query);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerResult<RuleEvaluationRunGetResult>;
    }
    const input = validated as RuleEvaluationRunGetQuery;

    try {
      const record = await deps.repo.findByTenantRunAndDate(
        input.tenantId,
        input.runId,
        input.bizDate,
      );
      if (record == null) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: `rule evaluation run not found: ${input.runId}@${input.bizDate}`,
          },
        };
      }
      if (record.tenantId !== input.tenantId) {
        return {
          ok: false,
          error: {
            code: 'TENANT_MISMATCH',
            message: 'run does not belong to tenant',
          },
        };
      }
      if (record.bizDate !== input.bizDate) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: `rule evaluation run not found in partition ${input.bizDate}`,
          },
        };
      }
      return { ok: true, data: { run: record } };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      const error: HandlerError = { code: 'INTERNAL', message };
      if (isMoldError<HandlerError>(error)) {
        return { ok: false, error };
      }
      return { ok: false, error: { code: 'INTERNAL', message } };
    }
  };
}

export const __internal = { validate, isValidBizDate, isMoldError };
