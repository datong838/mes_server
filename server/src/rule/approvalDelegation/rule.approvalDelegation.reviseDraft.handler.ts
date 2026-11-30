import { randomUUID } from 'node:crypto';

export type ResultKind = 'draft' | 'revised';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    name?: string;
    description?: string;
    approverIds?: string[];
    active?: boolean;
  };
  operatorId: string;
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
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL';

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
  name: string;
  description: string;
  approverIds: string[];
  active: boolean;
  updatedAt: string;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | null>;
  save(record: DraftRecord): Promise<void>;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  revisedAt: string;
}

export interface ReceiptRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | null>;
  save(record: ReceiptRecord): Promise<void>;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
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

function fail(code: HandlerErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  const error: HandlerError = details ? { code, message, details } : { code, message };
  return { ok: false, error };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string' && item.trim().length > 0);
}

function validatePatch(patch: unknown): HandlerResult<ReviseDraftRequest['patch']> {
  if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) {
    return fail('INVALID_ARGUMENT', 'patch must be an object');
  }
  const raw = patch as Record<string, unknown>;
  const out: ReviseDraftRequest['patch'] = {};
  let touched = 0;

  if (raw.name !== undefined) {
    if (!isNonEmptyString(raw.name)) {
      return fail('INVALID_ARGUMENT', 'patch.name must be a non-empty string');
    }
    out.name = raw.name;
    touched += 1;
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string') {
      return fail('INVALID_ARGUMENT', 'patch.description must be a string');
    }
    out.description = raw.description;
    touched += 1;
  }
  if (raw.approverIds !== undefined) {
    if (!isStringArray(raw.approverIds)) {
      return fail('INVALID_ARGUMENT', 'patch.approverIds must be a non-empty string array');
    }
    out.approverIds = [...raw.approverIds];
    touched += 1;
  }
  if (raw.active !== undefined) {
    if (typeof raw.active !== 'boolean') {
      return fail('INVALID_ARGUMENT', 'patch.active must be a boolean');
    }
    out.active = raw.active;
    touched += 1;
  }

  if (touched === 0) {
    return fail('INVALID_ARGUMENT', 'patch must contain at least one field');
  }
  return { ok: true, data: out };
}

function validate(req: unknown): HandlerResult<ReviseDraftRequest> {
  if (req == null || typeof req !== 'object' || Array.isArray(req)) {
    return fail('INVALID_ARGUMENT', 'request must be an object');
  }
  const raw = req as Record<string, unknown>;

  if (!isNonEmptyString(raw.draftId)) {
    return fail('INVALID_ARGUMENT', 'draftId is required');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return fail('INVALID_ARGUMENT', 'operatorId is required');
  }
  if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 1) {
    return fail('INVALID_ARGUMENT', 'expectedVersion must be a positive integer');
  }

  const patchResult = validatePatch(raw.patch);
  if ((patchResult as { ok?: unknown }).ok === false) {
    return patchResult as HandlerResult<never>;
  }
  const patch = (patchResult as { ok: true; data: ReviseDraftRequest['patch'] }).data;

  return {
    ok: true,
    data: {
      draftId: raw.draftId,
      idempotencyKey: raw.idempotencyKey,
      expectedVersion: raw.expectedVersion,
      patch,
      operatorId: raw.operatorId,
    },
  };
}

function toResult(receipt: ReceiptRecord): ReviseDraftResult {
  return {
    receiptId: receipt.receiptId,
    idempotencyKey: receipt.idempotencyKey,
    resultKind: receipt.resultKind,
    draftId: receipt.draftId,
    version: receipt.version,
    revisedAt: receipt.revisedAt,
  };
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => Date = deps.now ?? (() => new Date());

  return async function reviseDraft(req: unknown): Promise<HandlerResult<ReviseDraftResult>> {
    const validated = validate(req);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerResult<never>;
    }
    const input = (validated as { ok: true; data: ReviseDraftRequest }).data;

    try {
      const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(input.idempotencyKey);
      if (existingReceipt) {
        if (existingReceipt.draftId !== input.draftId) {
          return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey already used for another draft', {
            idempotencyKey: input.idempotencyKey,
          });
        }
        return { ok: true, data: toResult(existingReceipt) };
      }

      const draft = await deps.draftRepo.findById(input.draftId);
      if (!draft) {
        return fail('NOT_FOUND', 'draft not found', { draftId: input.draftId });
      }
      if (draft.version !== input.expectedVersion) {
        return fail('VERSION_CONFLICT', 'draft version mismatch', {
          expectedVersion: input.expectedVersion,
          actualVersion: draft.version,
        });
      }

      const revisedAt = now().toISOString();
      const updated: DraftRecord = {
        draftId: draft.draftId,
        version: draft.version + 1,
        name: input.patch.name ?? draft.name,
        description: input.patch.description ?? draft.description,
        approverIds: input.patch.approverIds ? [...input.patch.approverIds] : [...draft.approverIds],
        active: input.patch.active ?? draft.active,
        updatedAt: revisedAt,
      };
      await deps.draftRepo.save(updated);

      const receipt: ReceiptRecord = {
        receiptId: newId(),
        idempotencyKey: input.idempotencyKey,
        resultKind: 'revised',
        draftId: updated.draftId,
        version: updated.version,
        revisedAt,
      };
      await deps.receiptRepo.save(receipt);

      return { ok: true, data: toResult(receipt) };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL', message);
    }
  };
}

export function createInMemoryDeps(): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  const receipts = new Map<string, ReceiptRecord>();
  return {
    draftRepo: {
      async findById(draftId: string): Promise<DraftRecord | null> {
        const found = drafts.get(draftId);
        return found ? { ...found, approverIds: [...found.approverIds] } : null;
      },
      async save(record: DraftRecord): Promise<void> {
        drafts.set(record.draftId, { ...record, approverIds: [...record.approverIds] });
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | null> {
        const found = receipts.get(idempotencyKey);
        return found ? { ...found } : null;
      },
      async save(record: ReceiptRecord): Promise<void> {
        receipts.set(record.idempotencyKey, { ...record });
      },
    },
  };
}

export { isMoldError };
