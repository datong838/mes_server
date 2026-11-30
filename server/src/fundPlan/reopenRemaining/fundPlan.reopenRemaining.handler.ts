import { randomUUID } from 'node:crypto';

export type FundPlanStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'CLOSED';

export interface FundPlanRecord {
  id: string;
  tenantId: string;
  planNo: string;
  status: FundPlanStatus;
  remainingAmount: number;
  currency: string;
  version: number;
  reopenedAt: string | null;
  updatedAt: string;
}

export interface ReopenRemainingRequest {
  tenantId: string;
  planId: string;
  operatorId: string;
  reason: string;
  idempotencyKey: string;
}

export interface ReopenRemainingResponse {
  planId: string;
  planNo: string;
  status: FundPlanStatus;
  remainingAmount: number;
  currency: string;
  version: number;
  reopenedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INVALID_STATE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface FundPlanRepo {
  findById(tenantId: string, planId: string): Promise<FundPlanRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ReopenRemainingResponse | null>;
  saveReopen(
    tenantId: string,
    planId: string,
    expectedVersion: number,
    patch: { status: FundPlanStatus; reopenedAt: string; updatedAt: string },
    idempotencyKey: string,
    response: ReopenRemainingResponse,
  ): Promise<boolean>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export const defaultClock: Clock = { now: () => new Date() };
export const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

const REOPENABLE_STATUSES: ReadonlySet<FundPlanStatus> = new Set<FundPlanStatus>([
  'APPROVED',
  'CLOSED',
]);

const MAX_REASON_LENGTH = 500;
const MAX_KEY_LENGTH = 128;

function isNonEmptyString(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

export function validateRequest(input: unknown): HandlerResult<ReopenRemainingRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  if (!isNonEmptyString(raw.tenantId, 64)) missing.push('tenantId');
  if (!isNonEmptyString(raw.planId, 64)) missing.push('planId');
  if (!isNonEmptyString(raw.operatorId, 64)) missing.push('operatorId');
  if (!isNonEmptyString(raw.reason, MAX_REASON_LENGTH)) missing.push('reason');
  if (!isNonEmptyString(raw.idempotencyKey, MAX_KEY_LENGTH)) missing.push('idempotencyKey');
  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'invalid or missing fields',
        details: { fields: missing },
      },
    };
  }
  return {
    ok: true,
    data: {
      tenantId: (raw.tenantId as string).trim(),
      planId: (raw.planId as string).trim(),
      operatorId: (raw.operatorId as string).trim(),
      reason: (raw.reason as string).trim(),
      idempotencyKey: (raw.idempotencyKey as string).trim(),
    },
  };
}

export class ReopenRemainingService {
  constructor(
    private readonly repo: FundPlanRepo,
    private readonly clock: Clock = defaultClock,
    private readonly ids: IdGenerator = defaultIdGenerator,
  ) {}

  async execute(req: ReopenRemainingRequest): Promise<HandlerResult<ReopenRemainingResponse>> {
    const replay = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (replay) {
      if (replay.planId !== req.planId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotency key already used for a different plan',
            details: { idempotencyKey: req.idempotencyKey, existingPlanId: replay.planId },
          },
        };
      }
      return { ok: true, data: { ...replay, idempotentReplay: true } };
    }

    const plan = await this.repo.findById(req.tenantId, req.planId);
    if (!plan) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'fund plan not found', details: { planId: req.planId } },
      };
    }

    if (!REOPENABLE_STATUSES.has(plan.status)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE',
          message: 'fund plan status does not allow reopening remaining amount',
          details: { planId: plan.id, status: plan.status },
        },
      };
    }

    if (!(plan.remainingAmount > 0)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE',
          message: 'fund plan has no remaining amount to reopen',
          details: { planId: plan.id, remainingAmount: plan.remainingAmount },
        },
      };
    }

    const nowIso = this.clock.now().toISOString();
    const response: ReopenRemainingResponse = {
      planId: plan.id,
      planNo: plan.planNo,
      status: 'APPROVED',
      remainingAmount: plan.remainingAmount,
      currency: plan.currency,
      version: plan.version + 1,
      reopenedAt: nowIso,
      idempotentReplay: false,
    };

    const saved = await this.repo.saveReopen(
      req.tenantId,
      plan.id,
      plan.version,
      { status: 'APPROVED', reopenedAt: nowIso, updatedAt: nowIso },
      req.idempotencyKey,
      response,
    );

    if (!saved) {
      const raced = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
      if (raced && raced.planId === req.planId) {
        return { ok: true, data: { ...raced, idempotentReplay: true } };
      }
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE',
          message: 'concurrent modification detected, please retry',
          details: { planId: plan.id, expectedVersion: plan.version },
        },
      };
    }

    return { ok: true, data: response };
  }
}

export interface HandlerDeps {
  repo: FundPlanRepo;
  clock?: Clock;
  ids?: IdGenerator;
}

export async function fundPlanReopenRemainingHandler(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<ReopenRemainingResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  try {
    const service = new ReopenRemainingService(deps.repo, deps.clock, deps.ids);
    return await service.execute(validated.data);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export default fundPlanReopenRemainingHandler;
