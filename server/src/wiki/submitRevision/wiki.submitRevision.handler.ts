/**
 * T-wiki.submitRevision handler
 *
 * Submits a wiki revision: validates input, loads the revision, checks
 * ownership/status, transitions draft -> submitted, persists and returns
 * the updated record. Pure dependency-injected implementation so it can be
 * unit tested without a database.
 */

export type WikiRevisionStatus = 'draft' | 'submitted';

export interface WikiRevisionRecord {
  id: string;
  wikiId: string;
  authorId: string;
  title: string;
  content: string;
  status: WikiRevisionStatus;
  revisionNo: number;
  submittedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubmitRevisionInput {
  revisionId: string;
  actorId: string;
  /** Optional optimistic-concurrency guard. */
  expectedRevisionNo?: number;
  /** Optional submit comment. */
  comment?: string;
}

export interface SubmitRevisionResult {
  revision: WikiRevisionRecord;
  previousStatus: WikiRevisionStatus;
  submittedAt: string;
}

export type WikiErrorCode =
  | 'INVALID_INPUT'
  | 'REVISION_NOT_FOUND'
  | 'FORBIDDEN'
  | 'INVALID_STATUS_TRANSITION'
  | 'REVISION_CONFLICT'
  | 'PERSISTENCE_ERROR';

export interface WikiError {
  code: WikiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: WikiError };

export interface WikiRevisionRepo {
  findById(revisionId: string): Promise<WikiRevisionRecord | null>;
  /**
   * Persist the status transition. Implementations MUST be atomic and
   * return the updated record, or null when the optimistic guard fails.
   */
  updateStatus(params: {
    revisionId: string;
    fromStatus: WikiRevisionStatus;
    toStatus: WikiRevisionStatus;
    submittedAt: string;
    expectedRevisionNo?: number;
  }): Promise<WikiRevisionRecord | null>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: WikiRevisionRepo;
  clock: Clock;
  idGenerator: IdGenerator;
  /** Optional structured logger; defaults to a no-op. */
  logger?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
}

const MAX_ID_LENGTH = 128;
const MAX_COMMENT_LENGTH = 2000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: WikiErrorCode, message: string, details?: Record<string, unknown>): HandlerResponse<never> {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

function validateInput(input: SubmitRevisionInput): WikiError | null {
  if (input === null || typeof input !== 'object') {
    return { code: 'INVALID_INPUT', message: 'input must be an object' };
  }
  if (!isNonEmptyString(input.revisionId)) {
    return { code: 'INVALID_INPUT', message: 'revisionId is required', details: { field: 'revisionId' } };
  }
  if (input.revisionId.length > MAX_ID_LENGTH) {
    return { code: 'INVALID_INPUT', message: 'revisionId is too long', details: { field: 'revisionId', maxLength: MAX_ID_LENGTH } };
  }
  if (!isNonEmptyString(input.actorId)) {
    return { code: 'INVALID_INPUT', message: 'actorId is required', details: { field: 'actorId' } };
  }
  if (input.actorId.length > MAX_ID_LENGTH) {
    return { code: 'INVALID_INPUT', message: 'actorId is too long', details: { field: 'actorId', maxLength: MAX_ID_LENGTH } };
  }
  if (input.expectedRevisionNo !== undefined) {
    if (!Number.isInteger(input.expectedRevisionNo) || input.expectedRevisionNo < 0) {
      return {
        code: 'INVALID_INPUT',
        message: 'expectedRevisionNo must be a non-negative integer',
        details: { field: 'expectedRevisionNo' },
      };
    }
  }
  if (input.comment !== undefined) {
    if (typeof input.comment !== 'string') {
      return { code: 'INVALID_INPUT', message: 'comment must be a string', details: { field: 'comment' } };
    }
    if (input.comment.length > MAX_COMMENT_LENGTH) {
      return {
        code: 'INVALID_INPUT',
        message: 'comment is too long',
        details: { field: 'comment', maxLength: MAX_COMMENT_LENGTH },
      };
    }
  }
  return null;
}

export function createSubmitRevisionHandler(deps: HandlerDeps) {
  const logger = deps.logger ?? {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };

  return async function submitRevision(
    input: SubmitRevisionInput,
  ): Promise<HandlerResponse<SubmitRevisionResult>> {
    const validationError = validateInput(input);
    if (validationError) {
      logger.warn('wiki.submitRevision invalid input', { error: validationError });
      return { ok: false, error: validationError };
    }

    let existing: WikiRevisionRecord | null;
    try {
      existing = await deps.repo.findById(input.revisionId);
    } catch (err) {
      logger.error('wiki.submitRevision findById failed', { revisionId: input.revisionId, err: String(err) });
      return fail('PERSISTENCE_ERROR', 'failed to load revision', { revisionId: input.revisionId });
    }

    if (!existing) {
      return fail('REVISION_NOT_FOUND', 'revision not found', { revisionId: input.revisionId });
    }

    if (existing.authorId !== input.actorId) {
      logger.warn('wiki.submitRevision forbidden', {
        revisionId: input.revisionId,
        actorId: input.actorId,
        authorId: existing.authorId,
      });
      return fail('FORBIDDEN', 'only the revision author may submit it', {
        revisionId: input.revisionId,
      });
    }

    if (existing.status !== 'draft') {
      return fail('INVALID_STATUS_TRANSITION', `cannot submit revision in status '${existing.status}'`, {
        revisionId: input.revisionId,
        status: existing.status,
      });
    }

    if (
      input.expectedRevisionNo !== undefined &&
      input.expectedRevisionNo !== existing.revisionNo
    ) {
      return fail('REVISION_CONFLICT', 'revision number mismatch', {
        revisionId: input.revisionId,
        expected: input.expectedRevisionNo,
        actual: existing.revisionNo,
      });
    }

    const submittedAt = deps.clock.now().toISOString();

    let updated: WikiRevisionRecord | null;
    try {
      updated = await deps.repo.updateStatus({
        revisionId: existing.id,
        fromStatus: 'draft',
        toStatus: 'submitted',
        submittedAt,
        expectedRevisionNo: input.expectedRevisionNo,
      });
    } catch (err) {
      logger.error('wiki.submitRevision updateStatus failed', {
        revisionId: input.revisionId,
        err: String(err),
      });
      return fail('PERSISTENCE_ERROR', 'failed to persist revision status', {
        revisionId: input.revisionId,
      });
    }

    if (!updated) {
      return fail('REVISION_CONFLICT', 'revision was modified concurrently', {
        revisionId: input.revisionId,
      });
    }

    logger.info('wiki.submitRevision succeeded', {
      revisionId: updated.id,
      wikiId: updated.wikiId,
      actorId: input.actorId,
      submittedAt,
    });

    return {
      ok: true,
      data: {
        revision: updated,
        previousStatus: 'draft',
        submittedAt,
      },
    };
  };
}

export type SubmitRevisionHandler = ReturnType<typeof createSubmitRevisionHandler>;
