import { randomUUID } from 'node:crypto';

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface RevisePlanDraftRequest {
  planId: string;
  draftId: string;
  revision: number;
  title?: string;
  content?: string;
  expectedVersion: number;
  actorId: string;
  idempotencyKey: string;
}

export interface PlanDraftRevision {
  planId: string;
  draftId: string;
  revision: number;
  version: number;
  title: string;
  content: string;
  actorId: string;
  revisedAt: string;
}

export interface RevisePlanDraftResult {
  draft: PlanDraftRevision;
  idempotentReplay: boolean;
}

export interface PlanDraftRecord {
  planId: string;
  draftId: string;
  revision: number;
  version: number;
  title: string;
  content: string;
  actorId: string;
  revisedAt: string;
}

export interface RevisePlanDraftRepo {
  findByIdempotencyKey(key: string): Promise<PlanDraftRecord | null>;
  findDraft(planId: string, draftId: string): Promise<PlanDraftRecord | null>;
  saveRevision(record: PlanDraftRecord, idempotencyKey: string): Promise<void>;
}

export interface RevisePlanDraftDeps {
  repo: RevisePlanDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

function isMoldError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function invalid(message: string, details?: Record<string, unknown>): HandlerError {
  return { code: 'INVALID_ARGUMENT', message, details };
}

function validate(
  input: unknown,
): HandlerResult<RevisePlanDraftRequest> | RevisePlanDraftRequest {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: invalid('request body must be an object') };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.planId)) {
    return { ok: false, error: invalid('planId is required') };
  }
  if (!isNonEmptyString(raw.draftId)) {
    return { ok: false, error: invalid('draftId is required') };
  }
  if (!isPositiveInt(raw.revision)) {
    return { ok: false, error: invalid('revision must be a positive integer') };
  }
  if (!isNonNegativeInt(raw.expectedVersion)) {
    return { ok: false, error: invalid('expectedVersion must be a non-negative integer') };
  }
  if (!isNonEmptyString(raw.actorId)) {
    return { ok: false, error: invalid('actorId is required') };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: invalid('idempotencyKey is required') };
  }
  if (raw.title !== undefined && typeof raw.title !== 'string') {
    return { ok: false, error: invalid('title must be a string when provided') };
  }
  if (raw.content !== undefined && typeof raw.content !== 'string') {
    return { ok: false, error: invalid('content must be a string when provided') };
  }

  return {
    planId: raw.planId,
    draftId: raw.draftId,
    revision: raw.revision,
    expectedVersion: raw.expectedVersion,
    actorId: raw.actorId,
    idempotencyKey: raw.idempotencyKey,
    title: typeof raw.title === 'string' ? raw.title : undefined,
    content: typeof raw.content === 'string' ? raw.content : undefined,
  };
}

export async function revisePlanDraft(
  input: unknown,
  deps: RevisePlanDraftDeps,
): Promise<HandlerResult<RevisePlanDraftResult>> {
  const validated = validate(input);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as HandlerResult<RevisePlanDraftResult>;
  }
  const req = validated as RevisePlanDraftRequest;

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  try {
    const replay = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (replay !== null) {
      if (replay.planId !== req.planId || replay.draftId !== req.draftId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotencyKey already used for a different draft',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return {
        ok: true,
        data: { draft: toRevision(replay), idempotentReplay: true },
      };
    }

    const existing = await deps.repo.findDraft(req.planId, req.draftId);
    if (existing === null) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'plan draft not found',
          details: { planId: req.planId, draftId: req.draftId },
        },
      };
    }

    if (existing.version !== req.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'draft version mismatch',
          details: {
            expectedVersion: req.expectedVersion,
            actualVersion: existing.version,
          },
        },
      };
    }

    if (req.revision <= existing.revision) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'revision must be greater than current revision',
          details: { currentRevision: existing.revision, requestedRevision: req.revision },
        },
      };
    }

    const record: PlanDraftRecord = {
      planId: req.planId,
      draftId: req.draftId,
      revision: req.revision,
      version: existing.version + 1,
      title: req.title !== undefined ? req.title : existing.title,
      content: req.content !== undefined ? req.content : existing.content,
      actorId: req.actorId,
      revisedAt: now().toISOString(),
    };

    await deps.repo.saveRevision(record, req.idempotencyKey);

    return {
      ok: true,
      data: { draft: toRevision(record), idempotentReplay: false },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL', message, details: { newId: newId() } },
    };
  }
}

function toRevision(record: PlanDraftRecord): PlanDraftRevision {
  return {
    planId: record.planId,
    draftId: record.draftId,
    revision: record.revision,
    version: record.version,
    title: record.title,
    content: record.content,
    actorId: record.actorId,
    revisedAt: record.revisedAt,
  };
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return isMoldError(v);
}
