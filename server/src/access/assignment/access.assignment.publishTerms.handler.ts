import { randomUUID } from 'node:crypto';

/**
 * access.assignment.publishTerms
 *
 * Publishes the terms of an assignment (access domain).
 * Layering is kept inside this file:
 *   - handler: input validation + orchestration + error codes
 *   - service: business rules (state machine, idempotency)
 *   - repo:    data access (in-memory store, swappable via DI)
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AssignmentTermsStatus = 'draft' | 'published';

export interface AssignmentTermsRecord {
  readonly assignmentId: string;
  readonly tenantId: string;
  readonly termsVersion: number;
  readonly termsBody: string;
  readonly status: AssignmentTermsStatus;
  readonly publishedAt: string | null;
  readonly publishedBy: string | null;
  readonly updatedAt: string;
}

export interface PublishTermsRequest {
  readonly tenantId: string;
  readonly assignmentId: string;
  readonly termsBody: string;
  readonly actorId: string;
  /** Optional client-supplied idempotency key. */
  readonly idempotencyKey?: string;
}

export interface PublishTermsResponse {
  readonly assignmentId: string;
  readonly tenantId: string;
  readonly termsVersion: number;
  readonly status: AssignmentTermsStatus;
  readonly publishedAt: string;
  readonly publishedBy: string;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ASSIGNMENT_NOT_FOUND'
  | 'TERMS_ALREADY_PUBLISHED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

// ---------------------------------------------------------------------------
// Repo layer
// ---------------------------------------------------------------------------

export interface AssignmentTermsRepo {
  findByAssignment(
    tenantId: string,
    assignmentId: string,
  ): Promise<AssignmentTermsRecord | null>;
  save(record: AssignmentTermsRecord): Promise<void>;
  findIdempotencyResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PublishTermsResponse | null>;
  saveIdempotencyResult(
    tenantId: string,
    idempotencyKey: string,
    response: PublishTermsResponse,
  ): Promise<void>;
}

export class InMemoryAssignmentTermsRepo implements AssignmentTermsRepo {
  private readonly terms = new Map<string, AssignmentTermsRecord>();
  private readonly idempotency = new Map<string, PublishTermsResponse>();

  private termsKey(tenantId: string, assignmentId: string): string {
    return `${tenantId}::${assignmentId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByAssignment(
    tenantId: string,
    assignmentId: string,
  ): Promise<AssignmentTermsRecord | null> {
    return this.terms.get(this.termsKey(tenantId, assignmentId)) ?? null;
  }

  async save(record: AssignmentTermsRecord): Promise<void> {
    this.terms.set(this.termsKey(record.tenantId, record.assignmentId), record);
  }

  async findIdempotencyResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PublishTermsResponse | null> {
    return this.idempotency.get(this.idemKey(tenantId, idempotencyKey)) ?? null;
  }

  async saveIdempotencyResult(
    tenantId: string,
    idempotencyKey: string,
    response: PublishTermsResponse,
  ): Promise<void> {
    this.idempotency.set(this.idemKey(tenantId, idempotencyKey), response);
  }

  /** Test/seed helper. */
  seed(record: AssignmentTermsRecord): void {
    this.terms.set(this.termsKey(record.tenantId, record.assignmentId), record);
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const MAX_TERMS_BODY_LENGTH = 100_000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<PublishTermsRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required', details: { field: 'tenantId' } },
    };
  }
  if (!isNonEmptyString(raw.assignmentId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'assignmentId is required',
        details: { field: 'assignmentId' },
      },
    };
  }
  if (!isNonEmptyString(raw.actorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'actorId is required', details: { field: 'actorId' } },
    };
  }
  if (typeof raw.termsBody !== 'string' || raw.termsBody.trim().length === 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'termsBody must be a non-empty string',
        details: { field: 'termsBody' },
      },
    };
  }
  if (raw.termsBody.length > MAX_TERMS_BODY_LENGTH) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `termsBody exceeds max length ${MAX_TERMS_BODY_LENGTH}`,
        details: { field: 'termsBody', maxLength: MAX_TERMS_BODY_LENGTH },
      },
    };
  }
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must be a non-empty string when provided',
        details: { field: 'idempotencyKey' },
      },
    };
  }

  return {
    ok: true,
    value: {
      tenantId: raw.tenantId.trim(),
      assignmentId: raw.assignmentId.trim(),
      actorId: raw.actorId.trim(),
      termsBody: raw.termsBody,
      ...(raw.idempotencyKey !== undefined ? { idempotencyKey: raw.idempotencyKey.trim() } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Service layer
// ---------------------------------------------------------------------------

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export class PublishTermsService {
  constructor(
    private readonly repo: AssignmentTermsRepo,
    private readonly clock: Clock = systemClock,
  ) {}

  async publish(req: PublishTermsRequest): Promise<HandlerResult<PublishTermsResponse>> {
    // Idempotency fast-path.
    if (req.idempotencyKey !== undefined) {
      const prior = await this.repo.findIdempotencyResult(req.tenantId, req.idempotencyKey);
      if (prior !== null) {
        if (prior.assignmentId !== req.assignmentId) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey already used for a different assignment',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return { ok: true, value: { ...prior, idempotentReplay: true } };
      }
    }

    const existing = await this.repo.findByAssignment(req.tenantId, req.assignmentId);
    if (existing === null) {
      return {
        ok: false,
        error: {
          code: 'ASSIGNMENT_NOT_FOUND',
          message: 'assignment terms not found',
          details: { assignmentId: req.assignmentId },
        },
      };
    }

    if (existing.status === 'published') {
      // Same body re-publish is treated as idempotent success.
      if (existing.termsBody === req.termsBody) {
        const replay: PublishTermsResponse = {
          assignmentId: existing.assignmentId,
          tenantId: existing.tenantId,
          termsVersion: existing.termsVersion,
          status: 'published',
          publishedAt: existing.publishedAt ?? this.clock.now().toISOString(),
          publishedBy: existing.publishedBy ?? req.actorId,
          idempotentReplay: true,
        };
        if (req.idempotencyKey !== undefined) {
          await this.repo.saveIdempotencyResult(req.tenantId, req.idempotencyKey, replay);
        }
        return { ok: true, value: replay };
      }
      return {
        ok: false,
        error: {
          code: 'TERMS_ALREADY_PUBLISHED',
          message: 'terms already published with different content',
          details: { assignmentId: req.assignmentId, termsVersion: existing.termsVersion },
        },
      };
    }

    const nowIso = this.clock.now().toISOString();
    const nextVersion = existing.termsVersion + 1;
    const updated: AssignmentTermsRecord = {
      assignmentId: existing.assignmentId,
      tenantId: existing.tenantId,
      termsVersion: nextVersion,
      termsBody: req.termsBody,
      status: 'published',
      publishedAt: nowIso,
      publishedBy: req.actorId,
      updatedAt: nowIso,
    };
    await this.repo.save(updated);

    const response: PublishTermsResponse = {
      assignmentId: updated.assignmentId,
      tenantId: updated.tenantId,
      termsVersion: updated.termsVersion,
      status: updated.status,
      publishedAt: nowIso,
      publishedBy: req.actorId,
      idempotentReplay: false,
    };

    if (req.idempotencyKey !== undefined) {
      await this.repo.saveIdempotencyResult(req.tenantId, req.idempotencyKey, response);
    }

    return { ok: true, value: response };
  }
}

// ---------------------------------------------------------------------------
// Handler layer
// ---------------------------------------------------------------------------

export interface HandlerDeps {
  readonly repo: AssignmentTermsRepo;
  readonly clock?: Clock;
}

export function createPublishTermsHandler(deps: HandlerDeps) {
  const service = new PublishTermsService(deps.repo, deps.clock ?? systemClock);

  return async function publishTermsHandler(input: unknown): Promise<HandlerResult<PublishTermsResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await service.publish(validated.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message, details: { traceId: randomUUID() } },
      };
    }
  };
}

export type PublishTermsHandler = ReturnType<typeof createPublishTermsHandler>;
