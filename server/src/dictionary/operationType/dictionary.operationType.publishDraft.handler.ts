import { randomUUID } from 'node:crypto';

export type OperationTypeStatus = 'draft' | 'published' | 'archived';

export interface OperationTypeDraftRecord {
  id: string;
  code: string;
  name: string;
  status: OperationTypeStatus;
  version: number;
  publishedVersion: number | null;
  updatedAt: string;
}

export interface PublishDraftRequest {
  draftId: string;
  idempotencyKey: string;
  operatorId?: string;
  remark?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'published' | 'replayed';
  draftId: string;
  code: string;
  publishedVersion: number;
  status: OperationTypeStatus;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_NOT_PUBLISHABLE'
  | 'IDEMPOTENCY_CONFLICT';

export interface ErrorResponse {
  ok: false;
  errorCode: ErrorCode;
  message: string;
}

export type HandlerResult = { ok: true; data: PublishDraftResponse } | ErrorResponse;

export interface OperationTypeRepo {
  findById(id: string): Promise<OperationTypeDraftRecord | undefined>;
  save(record: OperationTypeDraftRecord): Promise<void>;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  response: PublishDraftResponse;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined>;
  save(record: ReceiptRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  operationTypeRepo: OperationTypeRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const MAX_KEY_LENGTH = 128;
const MAX_REMARK_LENGTH = 500;

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function fingerprint(req: PublishDraftRequest): string {
  return JSON.stringify([req.draftId, req.operatorId ?? '', req.remark ?? '']);
}

export function validateRequest(raw: unknown): { ok: true; value: PublishDraftRequest } | ErrorResponse {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, errorCode: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const body = raw as Record<string, unknown>;
  if (!isNonEmptyString(body['draftId'], 128)) {
    return { ok: false, errorCode: 'INVALID_ARGUMENT', message: 'draftId is required (1..128 chars)' };
  }
  if (!isNonEmptyString(body['idempotencyKey'], MAX_KEY_LENGTH)) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGUMENT',
      message: `idempotencyKey is required (1..${MAX_KEY_LENGTH} chars)`,
    };
  }
  if (body['operatorId'] !== undefined && !isNonEmptyString(body['operatorId'], 128)) {
    return { ok: false, errorCode: 'INVALID_ARGUMENT', message: 'operatorId must be a non-empty string' };
  }
  if (body['remark'] !== undefined && !isNonEmptyString(body['remark'], MAX_REMARK_LENGTH)) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGUMENT',
      message: `remark must be a non-empty string up to ${MAX_REMARK_LENGTH} chars`,
    };
  }
  const value: PublishDraftRequest = {
    draftId: body['draftId'],
    idempotencyKey: body['idempotencyKey'],
  };
  if (body['operatorId'] !== undefined) value.operatorId = body['operatorId'] as string;
  if (body['remark'] !== undefined) value.remark = body['remark'] as string;
  return { ok: true, value };
}

export async function publishDraft(
  req: PublishDraftRequest,
  deps: HandlerDeps,
): Promise<HandlerResult> {
  const existing = await deps.receiptRepo.findByIdempotencyKey(req.idempotencyKey);
  if (existing) {
    if (existing.requestFingerprint !== fingerprint(req)) {
      return {
        ok: false,
        errorCode: 'IDEMPOTENCY_CONFLICT',
        message: 'idempotencyKey already used with a different payload',
      };
    }
    return { ok: true, data: { ...existing.response, resultKind: 'replayed' } };
  }

  const draft = await deps.operationTypeRepo.findById(req.draftId);
  if (!draft) {
    return { ok: false, errorCode: 'DRAFT_NOT_FOUND', message: `draft ${req.draftId} not found` };
  }
  if (draft.status !== 'draft') {
    return {
      ok: false,
      errorCode: 'DRAFT_NOT_PUBLISHABLE',
      message: `draft ${req.draftId} is in status ${draft.status} and cannot be published`,
    };
  }

  const now = deps.clock.now();
  const publishedVersion = draft.version;
  const updated: OperationTypeDraftRecord = {
    ...draft,
    status: 'published',
    publishedVersion,
    updatedAt: now.toISOString(),
  };
  await deps.operationTypeRepo.save(updated);

  const response: PublishDraftResponse = {
    receiptId: deps.idGenerator.next(),
    idempotencyKey: req.idempotencyKey,
    resultKind: 'published',
    draftId: updated.id,
    code: updated.code,
    publishedVersion,
    status: updated.status,
    publishedAt: now.toISOString(),
  };

  await deps.receiptRepo.save({
    receiptId: response.receiptId,
    idempotencyKey: req.idempotencyKey,
    requestFingerprint: fingerprint(req),
    response,
  });

  return { ok: true, data: response };
}

export function createHandler(deps: HandlerDeps) {
  return async function handler(raw: unknown): Promise<HandlerResult> {
    const validated = validateRequest(raw);
    if (!validated.ok) return validated;
    return publishDraft(validated.value, deps);
  };
}

export function createInMemoryDeps(seed: OperationTypeDraftRecord[] = []): HandlerDeps {
  const drafts = new Map<string, OperationTypeDraftRecord>();
  for (const d of seed) drafts.set(d.id, { ...d });
  const receipts = new Map<string, ReceiptRecord>();
  return {
    operationTypeRepo: {
      async findById(id) {
        const found = drafts.get(id);
        return found ? { ...found } : undefined;
      },
      async save(record) {
        drafts.set(record.id, { ...record });
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(key) {
        const found = receipts.get(key);
        return found ? { ...found, response: { ...found.response } } : undefined;
      },
      async save(record) {
        receipts.set(record.idempotencyKey, { ...record, response: { ...record.response } });
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => randomUUID() },
  };
}
