import { randomUUID } from 'node:crypto';

export type PublishPlanStatus = 'draft' | 'published' | 'archived';

export interface PublishPlanRequest {
  planId: string;
  operatorId: string;
  comment?: string;
  idempotencyKey?: string;
}

export interface PublishPlanResponse {
  planId: string;
  status: PublishPlanStatus;
  publishedAt: string;
  publishedBy: string;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PLAN_NOT_FOUND'
  | 'PLAN_ALREADY_PUBLISHED'
  | 'PLAN_ARCHIVED'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface PlanRecord {
  planId: string;
  status: PublishPlanStatus;
  version: number;
  publishedAt: string | null;
  publishedBy: string | null;
}

export interface IdempotencyRecord {
  key: string;
  requestFingerprint: string;
  response: PublishPlanResponse;
}

export interface PlanRepo {
  findById(planId: string): Promise<PlanRecord | null>;
  markPublished(planId: string, operatorId: string, publishedAt: string): Promise<PlanRecord>;
}

export interface IdempotencyRepo {
  find(key: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  planRepo: PlanRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const PLAN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const OPERATOR_ID_PATTERN = /^[A-Za-z0-9_.@-]{1,128}$/;
const MAX_COMMENT_LENGTH = 2000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): HandlerResult<PublishPlanRequest> {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }

  const { planId, operatorId, comment, idempotencyKey } = input;

  if (typeof planId !== 'string' || !PLAN_ID_PATTERN.test(planId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'planId must be a non-empty string matching [A-Za-z0-9_-]{1,64}',
        details: { field: 'planId' },
      },
    };
  }

  if (typeof operatorId !== 'string' || !OPERATOR_ID_PATTERN.test(operatorId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'operatorId must be a non-empty string matching [A-Za-z0-9_.@-]{1,128}',
        details: { field: 'operatorId' },
      },
    };
  }

  if (comment !== undefined && comment !== null) {
    if (typeof comment !== 'string' || comment.length > MAX_COMMENT_LENGTH) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `comment must be a string of at most ${MAX_COMMENT_LENGTH} characters`,
          details: { field: 'comment' },
        },
      };
    }
  }

  if (idempotencyKey !== undefined && idempotencyKey !== null) {
    if (
      typeof idempotencyKey !== 'string' ||
      idempotencyKey.length === 0 ||
      idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
    ) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `idempotencyKey must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
          details: { field: 'idempotencyKey' },
        },
      };
    }
  }

  const normalized: PublishPlanRequest = {
    planId,
    operatorId,
  };
  if (typeof comment === 'string') {
    normalized.comment = comment;
  }
  if (typeof idempotencyKey === 'string') {
    normalized.idempotencyKey = idempotencyKey;
  }
  return { ok: true, data: normalized };
}

function fingerprint(req: PublishPlanRequest): string {
  return JSON.stringify([req.planId, req.operatorId, req.comment ?? '']);
}

export class PublishPlanService {
  constructor(private readonly deps: HandlerDeps) {}

  async publish(req: PublishPlanRequest): Promise<HandlerResult<PublishPlanResponse>> {
    const fp = fingerprint(req);

    if (req.idempotencyKey) {
      const existing = await this.deps.idempotencyRepo.find(req.idempotencyKey);
      if (existing) {
        if (existing.requestFingerprint !== fp) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey was reused with a different request payload',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return { ok: true, data: { ...existing.response, idempotentReplay: true } };
      }
    }

    const plan = await this.deps.planRepo.findById(req.planId);
    if (!plan) {
      return {
        ok: false,
        error: {
          code: 'PLAN_NOT_FOUND',
          message: `improvement plan ${req.planId} not found`,
          details: { planId: req.planId },
        },
      };
    }

    if (plan.status === 'archived') {
      return {
        ok: false,
        error: {
          code: 'PLAN_ARCHIVED',
          message: `improvement plan ${req.planId} is archived and cannot be published`,
          details: { planId: req.planId },
        },
      };
    }

    if (plan.status === 'published') {
      return {
        ok: false,
        error: {
          code: 'PLAN_ALREADY_PUBLISHED',
          message: `improvement plan ${req.planId} is already published`,
          details: { planId: req.planId, version: plan.version },
        },
      };
    }

    const publishedAt = this.deps.clock.now().toISOString();
    const updated = await this.deps.planRepo.markPublished(req.planId, req.operatorId, publishedAt);

    const response: PublishPlanResponse = {
      planId: updated.planId,
      status: updated.status,
      publishedAt: updated.publishedAt ?? publishedAt,
      publishedBy: updated.publishedBy ?? req.operatorId,
      version: updated.version,
      idempotentReplay: false,
    };

    if (req.idempotencyKey) {
      await this.deps.idempotencyRepo.save({
        key: req.idempotencyKey,
        requestFingerprint: fp,
        response,
      });
    }

    return { ok: true, data: response };
  }
}

export function createPublishPlanHandler(deps: HandlerDeps) {
  const service = new PublishPlanService(deps);
  return async function handler(input: unknown): Promise<HandlerResult<PublishPlanResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await service.publish(validated.data);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `publish failed: ${message}` },
      };
    }
  };
}

export function createInMemoryDeps(seedPlans: PlanRecord[] = []): HandlerDeps {
  const plans = new Map<string, PlanRecord>();
  for (const p of seedPlans) {
    plans.set(p.planId, { ...p });
  }
  const idempotency = new Map<string, IdempotencyRecord>();

  const planRepo: PlanRepo = {
    async findById(planId: string): Promise<PlanRecord | null> {
      const found = plans.get(planId);
      return found ? { ...found } : null;
    },
    async markPublished(planId: string, operatorId: string, publishedAt: string): Promise<PlanRecord> {
      const current = plans.get(planId);
      if (!current) {
        throw new Error(`plan ${planId} disappeared during publish`);
      }
      const next: PlanRecord = {
        ...current,
        status: 'published',
        version: current.version + 1,
        publishedAt,
        publishedBy: operatorId,
      };
      plans.set(planId, next);
      return { ...next };
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async find(key: string): Promise<IdempotencyRecord | null> {
      const found = idempotency.get(key);
      return found ? { ...found, response: { ...found.response } } : null;
    },
    async save(record: IdempotencyRecord): Promise<void> {
      idempotency.set(record.key, { ...record, response: { ...record.response } });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date();
    },
  };

  return { planRepo, idempotencyRepo, clock };
}

export function newPlanId(): string {
  return `plan_${randomUUID()}`;
}
