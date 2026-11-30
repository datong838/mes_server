import { randomUUID } from 'node:crypto';

export type ResultKind = 'draft' | 'revised';

export interface ReviseDraftRequest {
  draftId: string;
  baseVersion: number;
  patch: Record<string, unknown>;
  idempotencyKey?: string;
  operatorId?: string;
}

export interface ReviseDraftResult {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  revisedAt: string;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  version: number;
  payload: Record<string, unknown>;
  updatedAt: string;
}

export interface ReviseDraftDeps {
  loadDraft: (draftId: string) => Promise<DraftRecord | null>;
  saveDraft: (record: DraftRecord) => Promise<void>;
  findReceiptByIdempotencyKey: (
    idempotencyKey: string,
  ) => Promise<ReviseDraftResult | null>;
  saveReceipt: (result: ReviseDraftResult) => Promise<void>;
  newId?: () => string;
  now?: () => Date;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  if (v == null || typeof v !== 'object') return false;
  const candidate = v as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function fail(
  code: HandlerErrorCode,
  message: string,
  details?: Record<string, unknown>,
): { ok: false; error: HandlerError } {
  const error: HandlerError = { code, message };
  if (details !== undefined) error.details = details;
  return { ok: false, error };
}

function validate(
  req: unknown,
): HandlerResult<ReviseDraftRequest> | ReviseDraftRequest {
  if (req == null || typeof req !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = req as Record<string, unknown>;

  const draftId = raw.draftId;
  if (typeof draftId !== 'string' || draftId.trim().length === 0) {
    return fail('INVALID_ARGUMENT', 'draftId is required and must be a non-empty string');
  }

  const baseVersion = raw.baseVersion;
  if (
    typeof baseVersion !== 'number' ||
    !Number.isInteger(baseVersion) ||
    baseVersion < 1
  ) {
    return fail('INVALID_ARGUMENT', 'baseVersion must be a positive integer');
  }

  const patch = raw.patch;
  if (!isPlainObject(patch)) {
    return fail('INVALID_ARGUMENT', 'patch must be a plain object');
  }

  const idempotencyKey = raw.idempotencyKey;
  if (idempotencyKey !== undefined && typeof idempotencyKey !== 'string') {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a string when provided');
  }

  const operatorId = raw.operatorId;
  if (operatorId !== undefined && typeof operatorId !== 'string') {
    return fail('INVALID_ARGUMENT', 'operatorId must be a string when provided');
  }

  const validated: ReviseDraftRequest = {
    draftId: draftId.trim(),
    baseVersion,
    patch,
  };
  if (typeof idempotencyKey === 'string' && idempotencyKey.length > 0) {
    validated.idempotencyKey = idempotencyKey;
  }
  if (typeof operatorId === 'string' && operatorId.length > 0) {
    validated.operatorId = operatorId;
  }
  return validated;
}

export function createReviseDraftHandler(deps: ReviseDraftDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function reviseDraft(
    req: unknown,
  ): Promise<HandlerResult<ReviseDraftResult>> {
    const validated = validate(req);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as { ok: false; error: HandlerError };
    }
    const input = validated as ReviseDraftRequest;

    const idempotencyKey = input.idempotencyKey ?? newId();

    const existing = await deps.findReceiptByIdempotencyKey(idempotencyKey);
    if (existing !== null) {
      if (existing.draftId !== input.draftId) {
        return fail(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used for a different draft',
          { idempotencyKey, draftId: existing.draftId },
        );
      }
      return { ok: true, data: existing };
    }

    const draft = await deps.loadDraft(input.draftId);
    if (draft === null) {
      return fail('DRAFT_NOT_FOUND', `draft ${input.draftId} not found`, {
        draftId: input.draftId,
      });
    }

    if (draft.version !== input.baseVersion) {
      return fail(
        'VERSION_CONFLICT',
        'baseVersion does not match current draft version',
        { expected: draft.version, actual: input.baseVersion },
      );
    }

    const revisedAt = now().toISOString();
    const nextVersion = draft.version + 1;
    const mergedPayload: Record<string, unknown> = {
      ...draft.payload,
      ...input.patch,
    };

    await deps.saveDraft({
      draftId: draft.draftId,
      version: nextVersion,
      payload: mergedPayload,
      updatedAt: revisedAt,
    });

    const result: ReviseDraftResult = {
      receiptId: newId(),
      idempotencyKey,
      resultKind: 'revised',
      draftId: draft.draftId,
      version: nextVersion,
      revisedAt,
    };

    await deps.saveReceipt(result);
    return { ok: true, data: result };
  };
}

export interface InMemoryStore {
  drafts: Map<string, DraftRecord>;
  receipts: Map<string, ReviseDraftResult>;
}

export function createInMemoryDeps(store?: InMemoryStore): ReviseDraftDeps {
  const state: InMemoryStore = store ?? {
    drafts: new Map<string, DraftRecord>(),
    receipts: new Map<string, ReviseDraftResult>(),
  };
  return {
    loadDraft: async (draftId: string) => state.drafts.get(draftId) ?? null,
    saveDraft: async (record: DraftRecord) => {
      state.drafts.set(record.draftId, record);
    },
    findReceiptByIdempotencyKey: async (idempotencyKey: string) =>
      state.receipts.get(idempotencyKey) ?? null,
    saveReceipt: async (result: ReviseDraftResult) => {
      state.receipts.set(result.idempotencyKey, result);
    },
  };
}
