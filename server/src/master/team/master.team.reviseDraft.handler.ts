import { randomUUID } from 'node:crypto';

export type ResultKind = 'draft' | 'revised';

export interface ReviseDraftRequest {
  draftId: string;
  revision: number;
  patch: Record<string, unknown>;
  idempotencyKey?: string;
  operatorId?: string;
}

export interface ReviseDraftResponse {
  ok: true;
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  revisedAt: string;
}

export interface HandlerError {
  ok: false;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult = ReviseDraftResponse | HandlerError;

export interface DraftRecord {
  draftId: string;
  revision: number;
  payload: Record<string, unknown>;
  updatedAt: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  revisedAt: string;
}

export interface ReviseDraftRepo {
  findDraft(draftId: string): Promise<DraftRecord | null>;
  saveDraft(record: DraftRecord): Promise<void>;
  findReceiptByIdempotencyKey(key: string): Promise<ReceiptRecord | null>;
  saveReceipt(receipt: ReceiptRecord): Promise<void>;
}

export interface ReviseDraftDeps {
  repo: ReviseDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validate(input: unknown): HandlerResult | ReviseDraftRequest {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  const draftId = raw.draftId;
  if (typeof draftId !== 'string' || draftId.trim().length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required and must be a non-empty string' };
  }

  const revision = raw.revision;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'revision must be a positive integer' };
  }

  const patch = raw.patch;
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be a plain object' };
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' };
  }

  const idempotencyKey = raw.idempotencyKey;
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string when provided' };
  }

  const operatorId = raw.operatorId;
  if (operatorId !== undefined && (typeof operatorId !== 'string' || operatorId.trim().length === 0)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId must be a non-empty string when provided' };
  }

  const req: ReviseDraftRequest = {
    draftId: draftId.trim(),
    revision,
    patch,
  };
  if (typeof idempotencyKey === 'string') {
    req.idempotencyKey = idempotencyKey.trim();
  }
  if (typeof operatorId === 'string') {
    req.operatorId = operatorId.trim();
  }
  return req;
}

export function createReviseDraftHandler(deps: ReviseDraftDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function handler(input: unknown): Promise<HandlerResult> {
    const validated = validate(input);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerError;
    }
    const req = validated as ReviseDraftRequest;

    const idempotencyKey = req.idempotencyKey ?? `revise:${req.draftId}:${req.revision}`;

    const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(idempotencyKey);
    if (existingReceipt !== null) {
      return {
        ok: true,
        receiptId: existingReceipt.receiptId,
        idempotencyKey: existingReceipt.idempotencyKey,
        resultKind: existingReceipt.resultKind,
        draftId: existingReceipt.draftId,
        revision: existingReceipt.revision,
        revisedAt: existingReceipt.revisedAt,
      };
    }

    const draft = await deps.repo.findDraft(req.draftId);
    if (draft === null) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft ${req.draftId} not found` };
    }

    if (req.revision !== draft.revision + 1) {
      return {
        ok: false,
        code: 'REVISION_CONFLICT',
        message: `expected revision ${draft.revision + 1}, got ${req.revision}`,
        details: { currentRevision: draft.revision, requestedRevision: req.revision },
      };
    }

    const revisedAt = now().toISOString();
    const mergedPayload: Record<string, unknown> = { ...draft.payload, ...req.patch };

    await deps.repo.saveDraft({
      draftId: draft.draftId,
      revision: req.revision,
      payload: mergedPayload,
      updatedAt: revisedAt,
    });

    const receipt: ReceiptRecord = {
      receiptId: newId(),
      idempotencyKey,
      resultKind: 'revised',
      draftId: draft.draftId,
      revision: req.revision,
      revisedAt,
    };
    await deps.repo.saveReceipt(receipt);

    return {
      ok: true,
      receiptId: receipt.receiptId,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: receipt.resultKind,
      draftId: receipt.draftId,
      revision: receipt.revision,
      revisedAt: receipt.revisedAt,
    };
  };
}

export function createInMemoryReviseDraftRepo(seed?: DraftRecord[]): ReviseDraftRepo {
  const drafts = new Map<string, DraftRecord>();
  const receipts = new Map<string, ReceiptRecord>();
  if (seed) {
    for (const d of seed) {
      drafts.set(d.draftId, { ...d, payload: { ...d.payload } });
    }
  }
  return {
    async findDraft(draftId: string): Promise<DraftRecord | null> {
      const found = drafts.get(draftId);
      return found ? { ...found, payload: { ...found.payload } } : null;
    },
    async saveDraft(record: DraftRecord): Promise<void> {
      drafts.set(record.draftId, { ...record, payload: { ...record.payload } });
    },
    async findReceiptByIdempotencyKey(key: string): Promise<ReceiptRecord | null> {
      const found = receipts.get(key);
      return found ? { ...found } : null;
    },
    async saveReceipt(receipt: ReceiptRecord): Promise<void> {
      receipts.set(receipt.idempotencyKey, { ...receipt });
    },
  };
}
