import { randomUUID } from 'node:crypto';

export type ApproveObservationStatus = 'approved' | 'rejected';

export interface ApproveObservationRequest {
  observationId: string;
  decision: ApproveObservationStatus;
  comment?: string;
  reviewerId: string;
  idempotencyKey: string;
}

export interface ApproveObservationResponse {
  observationId: string;
  status: ApproveObservationStatus;
  reviewedBy: string;
  reviewedAt: string;
  comment: string | null;
  idempotencyKey: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface ObservationRecord {
  observationId: string;
  status: 'pending' | 'approved' | 'rejected';
  reviewedBy: string | null;
  reviewedAt: string | null;
  comment: string | null;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  observationId: string;
  response: ApproveObservationResponse;
}

export interface ObservationRepo {
  findById(observationId: string): Promise<ObservationRecord | null>;
  updateDecision(
    observationId: string,
    decision: ApproveObservationStatus,
    reviewerId: string,
    reviewedAt: string,
    comment: string | null,
  ): Promise<ObservationRecord>;
}

export interface IdempotencyRepo {
  find(idempotencyKey: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  observationRepo: ObservationRepo;
  idempotencyRepo: IdempotencyRepo;
  clock?: Clock;
}

const defaultClock: Clock = { now: () => new Date() };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ApproveObservationRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.observationId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'observationId is required' },
    };
  }
  if (raw.decision !== 'approved' && raw.decision !== 'rejected') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: "decision must be 'approved' or 'rejected'",
      },
    };
  }
  if (!isNonEmptyString(raw.reviewerId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reviewerId is required' },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' },
    };
  }
  if (raw.comment !== undefined && raw.comment !== null && typeof raw.comment !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'comment must be a string when provided' },
    };
  }

  const comment =
    typeof raw.comment === 'string' && raw.comment.trim().length > 0
      ? raw.comment.trim()
      : null;

  return {
    ok: true,
    value: {
      observationId: raw.observationId.trim(),
      decision: raw.decision,
      reviewerId: raw.reviewerId.trim(),
      idempotencyKey: raw.idempotencyKey.trim(),
      ...(comment !== null ? { comment } : {}),
    },
  };
}

export class ApproveObservationService {
  private readonly observationRepo: ObservationRepo;
  private readonly idempotencyRepo: IdempotencyRepo;
  private readonly clock: Clock;

  constructor(deps: HandlerDeps) {
    this.observationRepo = deps.observationRepo;
    this.idempotencyRepo = deps.idempotencyRepo;
    this.clock = deps.clock ?? defaultClock;
  }

  async approve(req: ApproveObservationRequest): Promise<HandlerResult<ApproveObservationResponse>> {
    const existing = await this.idempotencyRepo.find(req.idempotencyKey);
    if (existing !== null) {
      if (existing.observationId !== req.observationId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotencyKey already used for a different observation',
            details: { observationId: existing.observationId },
          },
        };
      }
      return { ok: true, value: existing.response };
    }

    const observation = await this.observationRepo.findById(req.observationId);
    if (observation === null) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'observation not found',
          details: { observationId: req.observationId },
        },
      };
    }

    if (observation.status !== 'pending') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'observation already reviewed',
          details: { status: observation.status },
        },
      };
    }

    const reviewedAt = this.clock.now().toISOString();
    const comment = req.comment ?? null;

    const updated = await this.observationRepo.updateDecision(
      req.observationId,
      req.decision,
      req.reviewerId,
      reviewedAt,
      comment,
    );

    const response: ApproveObservationResponse = {
      observationId: updated.observationId,
      status: req.decision,
      reviewedBy: req.reviewerId,
      reviewedAt,
      comment,
      idempotencyKey: req.idempotencyKey,
    };

    await this.idempotencyRepo.save({
      idempotencyKey: req.idempotencyKey,
      observationId: req.observationId,
      response,
    });

    return { ok: true, value: response };
  }
}

export interface HandlerContext {
  requestId?: string;
}

export async function handleApproveObservation(
  deps: HandlerDeps,
  input: unknown,
  _ctx: HandlerContext = {},
): Promise<HandlerResult<ApproveObservationResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  try {
    const service = new ApproveObservationService(deps);
    return await service.approve(validated.value);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL', message, details: { traceId: randomUUID() } },
    };
  }
}
