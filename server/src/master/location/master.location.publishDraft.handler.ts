import { randomUUID } from 'node:crypto';

export type ResultKind = 'published' | 'already_published';

export interface PublishDraftRequest {
  draftId: string;
  idempotencyKey: string;
  operatorId?: string;
  effectiveFrom?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  locationCode: string;
  version: number;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_NOT_PUBLISHABLE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  locationCode: string;
  status: 'draft' | 'published' | 'archived';
  version: number;
  publishedAt?: string;
  publishedReceiptId?: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  draftId: string;
  receiptId: string;
  response: PublishDraftResponse;
}

export interface MasterLocationRepo {
  findDraft(draftId: string): Promise<DraftRecord | undefined>;
  markPublished(draftId: string, publishedAt: string, receiptId: string): Promise<DraftRecord>;
  findIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: MasterLocationRepo;
  clock?: Clock;
  idGen?: IdGenerator;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const DRAFT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2}))?$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, ...(details ? { details } : {}) } };
}

export function validateRequest(raw: unknown): HandlerResult<PublishDraftRequest> {
  if (!isPlainObject(raw)) {
    return invalid('request body must be an object');
  }
  const draftId = raw['draftId'];
  if (typeof draftId !== 'string' || !DRAFT_ID_PATTERN.test(draftId)) {
    return invalid('draftId is required and must match ^[A-Za-z0-9._:-]{1,128}$', { field: 'draftId' });
  }
  const idempotencyKey = raw['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return invalid('idempotencyKey is required and must be 8-128 chars of [A-Za-z0-9._:-]', {
      field: 'idempotencyKey',
    });
  }
  const operatorId = raw['operatorId'];
  if (operatorId !== undefined && (typeof operatorId !== 'string' || operatorId.length === 0 || operatorId.length > 128)) {
    return invalid('operatorId must be a non-empty string of at most 128 chars', { field: 'operatorId' });
  }
  const effectiveFrom = raw['effectiveFrom'];
  if (effectiveFrom !== undefined) {
    if (typeof effectiveFrom !== 'string' || !ISO_DATE_PATTERN.test(effectiveFrom)) {
      return invalid('effectiveFrom must be an ISO-8601 date or date-time string', { field: 'effectiveFrom' });
    }
    if (Number.isNaN(Date.parse(effectiveFrom))) {
      return invalid('effectiveFrom is not a valid date', { field: 'effectiveFrom' });
    }
  }
  return {
    ok: true,
    data: {
      draftId,
      idempotencyKey,
      ...(typeof operatorId === 'string' ? { operatorId } : {}),
      ...(typeof effectiveFrom === 'string' ? { effectiveFrom } : {}),
    },
  };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGen: IdGenerator = { next: () => randomUUID() };

export async function publishDraft(
  req: PublishDraftRequest,
  deps: HandlerDeps,
): Promise<HandlerResult<PublishDraftResponse>> {
  const clock = deps.clock ?? defaultClock;
  const idGen = deps.idGen ?? defaultIdGen;

  const existing = await deps.repo.findIdempotency(req.idempotencyKey);
  if (existing) {
    if (existing.draftId !== req.draftId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different draftId',
          details: { idempotencyKey: req.idempotencyKey, boundDraftId: existing.draftId },
        },
      };
    }
    return { ok: true, data: { ...existing.response, resultKind: 'already_published' } };
  }

  const draft = await deps.repo.findDraft(req.draftId);
  if (!draft) {
    return {
      ok: false,
      error: { code: 'DRAFT_NOT_FOUND', message: 'draft not found', details: { draftId: req.draftId } },
    };
  }

  if (draft.status === 'published') {
    const publishedAt = draft.publishedAt ?? clock.now().toISOString();
    const receiptId = draft.publishedReceiptId ?? idGen.next();
    const response: PublishDraftResponse = {
      receiptId,
      idempotencyKey: req.idempotencyKey,
      resultKind: 'already_published',
      draftId: draft.draftId,
      locationCode: draft.locationCode,
      version: draft.version,
      publishedAt,
    };
    await deps.repo.saveIdempotency({
      idempotencyKey: req.idempotencyKey,
      draftId: draft.draftId,
      receiptId,
      response,
    });
    return { ok: true, data: response };
  }

  if (draft.status !== 'draft') {
    return {
      ok: false,
      error: {
        code: 'DRAFT_NOT_PUBLISHABLE',
        message: `draft in status '${draft.status}' cannot be published`,
        details: { draftId: draft.draftId, status: draft.status },
      },
    };
  }

  const publishedAt = clock.now().toISOString();
  const receiptId = idGen.next();
  const updated = await deps.repo.markPublished(draft.draftId, publishedAt, receiptId);
  const response: PublishDraftResponse = {
    receiptId,
    idempotencyKey: req.idempotencyKey,
    resultKind: 'published',
    draftId: updated.draftId,
    locationCode: updated.locationCode,
    version: updated.version,
    publishedAt: updated.publishedAt ?? publishedAt,
  };
  await deps.repo.saveIdempotency({
    idempotencyKey: req.idempotencyKey,
    draftId: updated.draftId,
    receiptId,
    response,
  });
  return { ok: true, data: response };
}

export async function handler(raw: unknown, deps: HandlerDeps): Promise<HandlerResult<PublishDraftResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  return publishDraft(validated.data, deps);
}

export default handler;
