import { randomUUID } from 'node:crypto';

export type PublishRevisionStatus = 'published' | 'already_published';

export interface PublishRevisionRequest {
  documentId: string;
  revisionId: string;
  publishedBy: string;
  comment?: string;
  idempotencyKey?: string;
}

export interface PublishRevisionResponse {
  documentId: string;
  revisionId: string;
  status: PublishRevisionStatus;
  publishedAt: string;
  publishedBy: string;
  revisionVersion: number;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DOCUMENT_NOT_FOUND'
  | 'REVISION_NOT_FOUND'
  | 'REVISION_ALREADY_PUBLISHED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DocumentRevisionRecord {
  documentId: string;
  revisionId: string;
  revisionVersion: number;
  published: boolean;
  publishedAt: string | null;
  publishedBy: string | null;
}

export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  response: PublishRevisionResponse;
}

export interface DocumentRepo {
  findRevision(documentId: string, revisionId: string): Promise<DocumentRevisionRecord | null>;
  markPublished(
    documentId: string,
    revisionId: string,
    publishedBy: string,
    publishedAt: string,
  ): Promise<DocumentRevisionRecord>;
}

export interface IdempotencyRepo {
  get(key: string): Promise<IdempotencyRecord | null>;
  put(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface PublishRevisionDeps {
  documentRepo: DocumentRepo;
  idempotencyRepo: IdempotencyRepo;
  clock?: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hashRequest(req: PublishRevisionRequest): string {
  return [req.documentId, req.revisionId, req.publishedBy, req.comment ?? ''].join('\u0000');
}

export function validateRequest(input: unknown): HandlerResult<PublishRevisionRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.documentId) || !ID_PATTERN.test(raw.documentId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'documentId is required and must match [A-Za-z0-9_-]{1,128}' },
    };
  }
  if (!isNonEmptyString(raw.revisionId) || !ID_PATTERN.test(raw.revisionId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'revisionId is required and must match [A-Za-z0-9_-]{1,128}' },
    };
  }
  if (!isNonEmptyString(raw.publishedBy) || raw.publishedBy.length > 128) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'publishedBy is required and must be at most 128 chars' },
    };
  }
  if (raw.comment !== undefined && (typeof raw.comment !== 'string' || raw.comment.length > 2000)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'comment must be a string of at most 2000 chars' },
    };
  }
  if (raw.idempotencyKey !== undefined && (!isNonEmptyString(raw.idempotencyKey) || raw.idempotencyKey.length > 256)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string of at most 256 chars' },
    };
  }
  return {
    ok: true,
    value: {
      documentId: raw.documentId,
      revisionId: raw.revisionId,
      publishedBy: raw.publishedBy,
      ...(raw.comment !== undefined ? { comment: raw.comment as string } : {}),
      ...(raw.idempotencyKey !== undefined ? { idempotencyKey: raw.idempotencyKey as string } : {}),
    },
  };
}

export async function publishRevision(
  input: unknown,
  deps: PublishRevisionDeps,
): Promise<HandlerResult<PublishRevisionResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const clock = deps.clock ?? { now: () => new Date() };
  const requestHash = hashRequest(req);

  try {
    if (req.idempotencyKey !== undefined) {
      const existing = await deps.idempotencyRepo.get(req.idempotencyKey);
      if (existing !== null) {
        if (existing.requestHash !== requestHash) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey was reused with a different request payload',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return { ok: true, value: existing.response };
      }
    }

    const revision = await deps.documentRepo.findRevision(req.documentId, req.revisionId);
    if (revision === null) {
      return {
        ok: false,
        error: {
          code: 'REVISION_NOT_FOUND',
          message: 'document revision not found',
          details: { documentId: req.documentId, revisionId: req.revisionId },
        },
      };
    }

    let response: PublishRevisionResponse;
    if (revision.published) {
      response = {
        documentId: revision.documentId,
        revisionId: revision.revisionId,
        status: 'already_published',
        publishedAt: revision.publishedAt ?? clock.now().toISOString(),
        publishedBy: revision.publishedBy ?? req.publishedBy,
        revisionVersion: revision.revisionVersion,
      };
    } else {
      const publishedAt = clock.now().toISOString();
      const updated = await deps.documentRepo.markPublished(
        req.documentId,
        req.revisionId,
        req.publishedBy,
        publishedAt,
      );
      response = {
        documentId: updated.documentId,
        revisionId: updated.revisionId,
        status: 'published',
        publishedAt: updated.publishedAt ?? publishedAt,
        publishedBy: updated.publishedBy ?? req.publishedBy,
        revisionVersion: updated.revisionVersion,
      };
    }

    if (req.idempotencyKey !== undefined) {
      await deps.idempotencyRepo.put({
        key: req.idempotencyKey,
        requestHash,
        response,
      });
    }

    return { ok: true, value: response };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'unexpected error',
        details: { traceId: randomUUID() },
      },
    };
  }
}

export const handler = publishRevision;
