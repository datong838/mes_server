import { randomUUID } from 'node:crypto';

export type FundPlanStatus = 'DRAFT' | 'SUBMITTED';

export interface FundPlanRecord {
  id: string;
  planNo: string;
  amount: number;
  currency: string;
  status: FundPlanStatus;
  submittedAt: string | null;
  version: number;
}

export interface SubmitFundPlanRequest {
  planId: string;
  operatorId: string;
  idempotencyKey: string;
  remark?: string;
}

export interface SubmitFundPlanResponse {
  planId: string;
  planNo: string;
  status: FundPlanStatus;
  submittedAt: string;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface FundPlanRepo {
  findById(planId: string): Promise<FundPlanRecord | null>;
  findByIdempotencyKey(key: string): Promise<{ planId: string; response: SubmitFundPlanResponse } | null>;
  saveIdempotency(key: string, planId: string, response: SubmitFundPlanResponse): Promise<void>;
  updateStatus(planId: string, expectedVersion: number, patch: { status: FundPlanStatus; submittedAt: string; version: number }): Promise<FundPlanRecord | null>;
}

export class InMemoryFundPlanRepo implements FundPlanRepo {
  private readonly plans = new Map<string, FundPlanRecord>();
  private readonly idempotency = new Map<string, { planId: string; response: SubmitFundPlanResponse }>();

  seed(record: FundPlanRecord): void {
    this.plans.set(record.id, { ...record });
  }

  async findById(planId: string): Promise<FundPlanRecord | null> {
    const found = this.plans.get(planId);
    return found ? { ...found } : null;
  }

  async findByIdempotencyKey(key: string): Promise<{ planId: string; response: SubmitFundPlanResponse } | null> {
    const found = this.idempotency.get(key);
    return found ? { planId: found.planId, response: { ...found.response } } : null;
  }

  async saveIdempotency(key: string, planId: string, response: SubmitFundPlanResponse): Promise<void> {
    this.idempotency.set(key, { planId, response: { ...response } });
  }

  async updateStatus(
    planId: string,
    expectedVersion: number,
    patch: { status: FundPlanStatus; submittedAt: string; version: number },
  ): Promise<FundPlanRecord | null> {
    const current = this.plans.get(planId);
    if (!current || current.version !== expectedVersion) {
      return null;
    }
    const next: FundPlanRecord = {
      ...current,
      status: patch.status,
      submittedAt: patch.submittedAt,
      version: patch.version,
    };
    this.plans.set(planId, next);
    return { ...next };
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<SubmitFundPlanRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  if (!isNonEmptyString(raw.planId)) missing.push('planId');
  if (!isNonEmptyString(raw.operatorId)) missing.push('operatorId');
  if (!isNonEmptyString(raw.idempotencyKey)) missing.push('idempotencyKey');
  if (missing.length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'missing or invalid required fields', details: { fields: missing } },
    };
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string when provided' } };
  }
  const req: SubmitFundPlanRequest = {
    planId: (raw.planId as string).trim(),
    operatorId: (raw.operatorId as string).trim(),
    idempotencyKey: (raw.idempotencyKey as string).trim(),
  };
  if (typeof raw.remark === 'string') {
    req.remark = raw.remark;
  }
  return { ok: true, data: req };
}

export interface SubmitFundPlanDeps {
  repo: FundPlanRepo;
  now?: () => Date;
  newTraceId?: () => string;
}

export async function submitFundPlan(
  input: unknown,
  deps: SubmitFundPlanDeps,
): Promise<HandlerResult<SubmitFundPlanResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;
  const now = deps.now ?? (() => new Date());
  const repo = deps.repo;

  const replay = await repo.findByIdempotencyKey(req.idempotencyKey);
  if (replay) {
    if (replay.planId !== req.planId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different plan',
          details: { idempotencyKey: req.idempotencyKey, boundPlanId: replay.planId },
        },
      };
    }
    return { ok: true, data: { ...replay.response, idempotentReplay: true } };
  }

  const plan = await repo.findById(req.planId);
  if (!plan) {
    return { ok: false, error: { code: 'NOT_FOUND', message: 'fund plan not found', details: { planId: req.planId } } };
  }
  if (plan.status !== 'DRAFT') {
    return {
      ok: false,
      error: {
        code: 'CONFLICT_STATE',
        message: 'only DRAFT fund plan can be submitted',
        details: { planId: plan.id, status: plan.status },
      },
    };
  }

  const submittedAt = now().toISOString();
  const updated = await repo.updateStatus(plan.id, plan.version, {
    status: 'SUBMITTED',
    submittedAt,
    version: plan.version + 1,
  });
  if (!updated) {
    return {
      ok: false,
      error: {
        code: 'CONFLICT_STATE',
        message: 'concurrent modification detected, please retry',
        details: { planId: plan.id, expectedVersion: plan.version },
      },
    };
  }

  const response: SubmitFundPlanResponse = {
    planId: updated.id,
    planNo: updated.planNo,
    status: updated.status,
    submittedAt: updated.submittedAt ?? submittedAt,
    version: updated.version,
    idempotentReplay: false,
  };
  await repo.saveIdempotency(req.idempotencyKey, updated.id, response);
  return { ok: true, data: response };
}

export function createTraceId(): string {
  return randomUUID();
}
