import { randomUUID } from 'node:crypto';

export type ApiErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface PublishOutputPlanRequest {
  planId: string;
  tenantId: string;
  operatorId: string;
  publishNote?: string;
  idempotencyKey: string;
}

export interface PublishOutputPlanResponse {
  planId: string;
  tenantId: string;
  status: 'PUBLISHED';
  version: number;
  publishedAt: string;
  publishedBy: string;
  idempotencyKey: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

export interface OutputPlanRecord {
  planId: string;
  tenantId: string;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  version: number;
  publishedAt: string | null;
  publishedBy: string | null;
  idempotencyKey: string | null;
}

export interface OutputPlanRepo {
  findById(tenantId: string, planId: string): Promise<OutputPlanRecord | null>;
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OutputPlanRecord | null>;
  markPublished(
    tenantId: string,
    planId: string,
    publishedBy: string,
    publishedAt: string,
    idempotencyKey: string,
  ): Promise<OutputPlanRecord>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: OutputPlanRepo;
  clock?: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const MAX_NOTE_LENGTH = 500;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

export function validateRequest(
  raw: unknown,
): HandlerResult<PublishOutputPlanRequest> {
  if (typeof raw !== 'object' || raw === null) {
    return invalid('request body must be an object');
  }
  const body = raw as Record<string, unknown>;

  if (!isNonEmptyString(body.planId) || !ID_PATTERN.test(body.planId)) {
    return invalid('planId is required and must match [A-Za-z0-9_-]{1,64}', {
      field: 'planId',
    });
  }
  if (!isNonEmptyString(body.tenantId) || !ID_PATTERN.test(body.tenantId)) {
    return invalid('tenantId is required and must match [A-Za-z0-9_-]{1,64}', {
      field: 'tenantId',
    });
  }
  if (!isNonEmptyString(body.operatorId) || !ID_PATTERN.test(body.operatorId)) {
    return invalid('operatorId is required and must match [A-Za-z0-9_-]{1,64}', {
      field: 'operatorId',
    });
  }
  if (
    !isNonEmptyString(body.idempotencyKey) ||
    !IDEMPOTENCY_PATTERN.test(body.idempotencyKey)
  ) {
    return invalid(
      'idempotencyKey is required and must match [A-Za-z0-9_.:-]{8,128}',
      { field: 'idempotencyKey' },
    );
  }
  if (body.publishNote !== undefined) {
    if (typeof body.publishNote !== 'string') {
      return invalid('publishNote must be a string', { field: 'publishNote' });
    }
    if (body.publishNote.length > MAX_NOTE_LENGTH) {
      return invalid(`publishNote must be <= ${MAX_NOTE_LENGTH} chars`, {
        field: 'publishNote',
      });
    }
  }

  const req: PublishOutputPlanRequest = {
    planId: body.planId,
    tenantId: body.tenantId,
    operatorId: body.operatorId,
    idempotencyKey: body.idempotencyKey,
  };
  if (typeof body.publishNote === 'string') {
    req.publishNote = body.publishNote;
  }
  return { ok: true, data: req };
}

function toResponse(record: OutputPlanRecord): PublishOutputPlanResponse {
  return {
    planId: record.planId,
    tenantId: record.tenantId,
    status: 'PUBLISHED',
    version: record.version,
    publishedAt: record.publishedAt ?? new Date(0).toISOString(),
    publishedBy: record.publishedBy ?? '',
    idempotencyKey: record.idempotencyKey ?? '',
  };
}

export async function publishOutputPlan(
  raw: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<PublishOutputPlanResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;
  const clock: Clock = deps.clock ?? { now: () => new Date() };

  try {
    const existingByKey = await deps.repo.findByIdempotencyKey(
      req.tenantId,
      req.idempotencyKey,
    );
    if (existingByKey) {
      if (existingByKey.planId !== req.planId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotencyKey already used for a different plan',
            details: { planId: existingByKey.planId },
          },
        };
      }
      return { ok: true, data: toResponse(existingByKey) };
    }

    const plan = await deps.repo.findById(req.tenantId, req.planId);
    if (!plan) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'output plan not found',
          details: { planId: req.planId, tenantId: req.tenantId },
        },
      };
    }
    if (plan.status === 'PUBLISHED') {
      return { ok: true, data: toResponse(plan) };
    }
    if (plan.status !== 'DRAFT') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: `cannot publish plan in status ${plan.status}`,
          details: { status: plan.status },
        },
      };
    }

    const publishedAt = clock.now().toISOString();
    const updated = await deps.repo.markPublished(
      req.tenantId,
      req.planId,
      req.operatorId,
      publishedAt,
      req.idempotencyKey,
    );
    return { ok: true, data: toResponse(updated) };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL',
        message: 'failed to publish output plan',
        details: { reason: err instanceof Error ? err.message : String(err) },
      },
    };
  }
}

export class InMemoryOutputPlanRepo implements OutputPlanRepo {
  private readonly plans = new Map<string, OutputPlanRecord>();

  private key(tenantId: string, planId: string): string {
    return `${tenantId}::${planId}`;
  }

  seed(record: OutputPlanRecord): void {
    this.plans.set(this.key(record.tenantId, record.planId), { ...record });
  }

  async findById(
    tenantId: string,
    planId: string,
  ): Promise<OutputPlanRecord | null> {
    const found = this.plans.get(this.key(tenantId, planId));
    return found ? { ...found } : null;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OutputPlanRecord | null> {
    for (const record of this.plans.values()) {
      if (
        record.tenantId === tenantId &&
        record.idempotencyKey === idempotencyKey
      ) {
        return { ...record };
      }
    }
    return null;
  }

  async markPublished(
    tenantId: string,
    planId: string,
    publishedBy: string,
    publishedAt: string,
    idempotencyKey: string,
  ): Promise<OutputPlanRecord> {
    const k = this.key(tenantId, planId);
    const current = this.plans.get(k);
    if (!current) {
      throw new Error(`plan ${planId} not found for tenant ${tenantId}`);
    }
    const updated: OutputPlanRecord = {
      ...current,
      status: 'PUBLISHED',
      version: current.version + 1,
      publishedAt,
      publishedBy,
      idempotencyKey,
    };
    this.plans.set(k, updated);
    return { ...updated };
  }
}

export function newTraceId(): string {
  return randomUUID();
}
