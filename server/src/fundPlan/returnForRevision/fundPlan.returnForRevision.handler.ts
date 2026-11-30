import { randomUUID } from 'node:crypto';

/**
 * fundPlan.returnForRevision
 *
 * 业务：将资金计划（fund plan）从当前状态退回修订（return for revision）。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 本文件内合并三层，但保持职责边界清晰，并给出明确错误码。
 */

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------

export type FundPlanStatus =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'APPROVED'
  | 'REJECTED'
  | 'REVISION'
  | 'ARCHIVED';

export interface FundPlanRecord {
  id: string;
  planNo: string;
  status: FundPlanStatus;
  revision: number;
  updatedAt: string;
}

export interface ReturnForRevisionRequest {
  planId: string;
  reason: string;
  operatorId: string;
  /** 幂等键：同一 key 重复提交返回首次结果 */
  idempotencyKey: string;
  /** 期望的当前版本号，用于乐观锁 */
  expectedRevision: number;
}

export interface ReturnForRevisionResponse {
  planId: string;
  planNo: string;
  status: FundPlanStatus;
  revision: number;
  updatedAt: string;
  idempotencyKey: string;
}

// ---------------------------------------------------------------------------
// 错误码
// ---------------------------------------------------------------------------

export type FundPlanErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PLAN_NOT_FOUND'
  | 'INVALID_STATUS_TRANSITION'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface FundPlanError {
  code: FundPlanErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: FundPlanError };

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败 */
export function isFundPlanError<T>(v: T | FundPlanError): v is FundPlanError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

function fail(code: FundPlanErrorCode, message: string, details?: Record<string, unknown>): Result<never> {
  return { ok: false, error: details === undefined ? { code, message } : { code, message, details } };
}

// ---------------------------------------------------------------------------
// 依赖注入
// ---------------------------------------------------------------------------

export interface FundPlanRepo {
  findById(id: string): Promise<FundPlanRecord | null>;
  updateStatus(
    id: string,
    expectedRevision: number,
    next: { status: FundPlanStatus; revision: number; updatedAt: string },
  ): Promise<FundPlanRecord | null>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ReturnForRevisionResponse | null>;
  put(key: string, value: ReturnForRevisionResponse): Promise<void>;
}

export interface HandlerDeps {
  repo: FundPlanRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
  newId?: () => string;
}

// ---------------------------------------------------------------------------
// 入参校验
// ---------------------------------------------------------------------------

const ALLOWED_SOURCE_STATUSES: readonly FundPlanStatus[] = ['SUBMITTED', 'APPROVED', 'REJECTED'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): Result<ReturnForRevisionRequest> {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.planId)) {
    return fail('INVALID_ARGUMENT', 'planId is required');
  }
  if (!isNonEmptyString(raw.reason)) {
    return fail('INVALID_ARGUMENT', 'reason is required');
  }
  if (raw.reason.length > 500) {
    return fail('INVALID_ARGUMENT', 'reason must be at most 500 characters');
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return fail('INVALID_ARGUMENT', 'operatorId is required');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (typeof raw.expectedRevision !== 'number' || !Number.isInteger(raw.expectedRevision) || raw.expectedRevision < 0) {
    return fail('INVALID_ARGUMENT', 'expectedRevision must be a non-negative integer');
  }

  return {
    ok: true,
    value: {
      planId: raw.planId,
      reason: raw.reason,
      operatorId: raw.operatorId,
      idempotencyKey: raw.idempotencyKey,
      expectedRevision: raw.expectedRevision,
    },
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface FundPlanService {
  returnForRevision(req: ReturnForRevisionRequest): Promise<Result<ReturnForRevisionResponse>>;
}

export function createFundPlanService(deps: HandlerDeps): FundPlanService {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  return {
    async returnForRevision(req: ReturnForRevisionRequest): Promise<Result<ReturnForRevisionResponse>> {
      // 幂等：先查已处理结果
      const cached = await deps.idempotency.get(req.idempotencyKey);
      if (cached !== null) {
        if (cached.planId !== req.planId) {
          return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey already used for another plan', {
            idempotencyKey: req.idempotencyKey,
            existingPlanId: cached.planId,
          });
        }
        return { ok: true, value: cached };
      }

      const plan = await deps.repo.findById(req.planId);
      if (plan === null) {
        return fail('PLAN_NOT_FOUND', 'fund plan not found', { planId: req.planId });
      }

      if (!ALLOWED_SOURCE_STATUSES.includes(plan.status)) {
        return fail('INVALID_STATUS_TRANSITION', `cannot return for revision from status ${plan.status}`, {
          planId: plan.id,
          status: plan.status,
        });
      }

      if (plan.revision !== req.expectedRevision) {
        return fail('REVISION_CONFLICT', 'plan revision mismatch', {
          planId: plan.id,
          expectedRevision: req.expectedRevision,
          actualRevision: plan.revision,
        });
      }

      const nextRevision = plan.revision + 1;
      const updatedAt = now().toISOString();
      const updated = await deps.repo.updateStatus(plan.id, req.expectedRevision, {
        status: 'REVISION',
        revision: nextRevision,
        updatedAt,
      });

      if (updated === null) {
        // 并发下被他人抢先更新
        return fail('REVISION_CONFLICT', 'plan was modified concurrently', {
          planId: plan.id,
          expectedRevision: req.expectedRevision,
        });
      }

      const response: ReturnForRevisionResponse = {
        planId: updated.id,
        planNo: updated.planNo,
        status: updated.status,
        revision: updated.revision,
        updatedAt: updated.updatedAt,
        idempotencyKey: req.idempotencyKey,
      };

      await deps.idempotency.put(req.idempotencyKey, response);
      return { ok: true, value: response };
    },
  };
}

// ---------------------------------------------------------------------------
// Handler（入参校验 + 编排）
// ---------------------------------------------------------------------------

export interface HandlerResult {
  status: number;
  body: ReturnForRevisionResponse | FundPlanError;
}

export interface FundPlanHandler {
  handle(input: unknown): Promise<HandlerResult>;
}

export function createFundPlanHandler(deps: HandlerDeps): FundPlanHandler {
  const service = createFundPlanService(deps);

  return {
    async handle(input: unknown): Promise<HandlerResult> {
      const validated = validateRequest(input);
      if (!validated.ok) {
        return { status: 400, body: validated.error };
      }

      let result: Result<ReturnForRevisionResponse>;
      try {
        result = await service.returnForRevision(validated.value);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'unexpected error';
        return { status: 500, body: { code: 'INTERNAL_ERROR', message } };
      }

      if (!result.ok) {
        const status = mapErrorToStatus(result.error.code);
        return { status, body: result.error };
      }

      return { status: 200, body: result.value };
    },
  };
}

function mapErrorToStatus(code: FundPlanErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return 400;
    case 'PLAN_NOT_FOUND':
      return 404;
    case 'INVALID_STATUS_TRANSITION':
      return 409;
    case 'REVISION_CONFLICT':
      return 409;
    case 'IDEMPOTENCY_CONFLICT':
      return 409;
    case 'INTERNAL_ERROR':
      return 500;
    default:
      return 500;
  }
}
