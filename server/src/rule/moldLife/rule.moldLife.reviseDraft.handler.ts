import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'rejected';

export interface ReviseDraftRequest {
  draftId: string;
  baseVersion: number;
  patch: Record<string, unknown>;
  idempotencyKey: string;
  operatorId: string;
  reason?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; data: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  version: number;
  payload: Record<string, unknown>;
  status: 'draft' | 'revised';
  updatedAt: string;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | undefined>;
  save(record: DraftRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReviseDraftResponse | undefined>;
  save(key: string, response: ReviseDraftResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult {
  const error: HandlerError = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

function validate(input: unknown): HandlerResult | ReviseDraftRequest {
  if (!isPlainObject(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const draftId = input['draftId'];
  if (!isNonEmptyString(draftId)) {
    return fail('INVALID_ARGUMENT', 'draftId is required and must be a non-empty string');
  }
  const baseVersion = input['baseVersion'];
  if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 1) {
    return fail('INVALID_ARGUMENT', 'baseVersion must be a positive integer');
  }
  const patch = input['patch'];
  if (!isPlainObject(patch)) {
    return fail('INVALID_ARGUMENT', 'patch must be an object');
  }
  const idempotencyKey = input['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required and must be a non-empty string');
  }
  const operatorId = input['operatorId'];
  if (!isNonEmptyString(operatorId)) {
    return fail('INVALID_ARGUMENT', 'operatorId is required and must be a non-empty string');
  }
  const reasonRaw = input['reason'];
  if (reasonRaw !== undefined && typeof reasonRaw !== 'string') {
    return fail('INVALID_ARGUMENT', 'reason must be a string when provided');
  }
  const request: ReviseDraftRequest = {
    draftId,
    baseVersion,
    patch,
    idempotencyKey,
    operatorId,
  };
  if (typeof reasonRaw === 'string') {
    request.reason = reasonRaw;
  }
  return request;
}

function isValidationFailure(value: HandlerResult | ReviseDraftRequest): value is HandlerResult {
  return (value as { ok?: unknown }).ok === false;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return async function reviseDraftHandler(input: unknown): Promise<HandlerResult> {
    const validated = validate(input);
    if (isValidationFailure(validated)) {
      return validated;
    }
    const request = validated;

    try {
      const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(request.idempotencyKey);
      if (existingReceipt !== undefined) {
        if (existingReceipt.draftId !== request.draftId) {
          return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey already used for another draft', {
            idempotencyKey: request.idempotencyKey,
            existingDraftId: existingReceipt.draftId,
          });
        }
        return { ok: true, data: existingReceipt };
      }

      const draft = await deps.draftRepo.findById(request.draftId);
      if (draft === undefined) {
        return fail('NOT_FOUND', 'draft not found', { draftId: request.draftId });
      }
      if (draft.version !== request.baseVersion) {
        return fail('VERSION_CONFLICT', 'baseVersion does not match current draft version', {
          draftId: request.draftId,
          expectedVersion: draft.version,
          baseVersion: request.baseVersion,
        });
      }

      const now = deps.clock.now();
      const revisedAt = now.toISOString();
      const nextVersion = draft.version + 1;
      const mergedPayload: Record<string, unknown> = { ...draft.payload, ...request.patch };

      const updated: DraftRecord = {
        draftId: draft.draftId,
        version: nextVersion,
        payload: mergedPayload,
        status: 'revised',
        updatedAt: revisedAt,
      };
      await deps.draftRepo.save(updated);

      const response: ReviseDraftResponse = {
        receiptId: deps.idGenerator.next(),
        idempotencyKey: request.idempotencyKey,
        resultKind: 'revised',
        draftId: updated.draftId,
        version: updated.version,
        revisedAt,
      };
      await deps.receiptRepo.save(request.idempotencyKey, response);

      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export function createInMemoryDeps(): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  const receipts = new Map<string, ReviseDraftResponse>();

  const draftRepo: DraftRepo = {
    async findById(draftId: string): Promise<DraftRecord | undefined> {
      const found = drafts.get(draftId);
      if (found === undefined) {
        return undefined;
      }
      return { ...found, payload: { ...found.payload } };
    },
    async save(record: DraftRecord): Promise<void> {
      drafts.set(record.draftId, { ...record, payload: { ...record.payload } });
    },
  };

  const receiptRepo: ReceiptRepo = {
    async findByIdempotencyKey(key: string): Promise<ReviseDraftResponse | undefined> {
      const found = receipts.get(key);
      if (found === undefined) {
        return undefined;
      }
      return { ...found };
    },
    async save(key: string, response: ReviseDraftResponse): Promise<void> {
      receipts.set(key, { ...response });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date();
    },
  };

  const idGenerator: IdGenerator = {
    next(): string {
      return randomUUID();
    },
  };

  return { draftRepo, receiptRepo, clock, idGenerator };
}

export const handler = createReviseDraftHandler(createInMemoryDeps());
