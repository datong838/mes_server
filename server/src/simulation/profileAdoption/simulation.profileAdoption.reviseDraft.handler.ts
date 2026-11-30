import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  baseRevision: number;
  patch: {
    profileId?: string;
    adoptionMode?: 'strict' | 'balanced' | 'exploratory';
    notes?: string;
  };
  idempotencyKey?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  updatedAt: string;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
}

export type HandlerResult =
  | { ok: true; value: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  revision: number;
  profileId: string;
  adoptionMode: 'strict' | 'balanced' | 'exploratory';
  notes: string;
  updatedAt: string;
}

export interface DraftRepo {
  get(draftId: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
}

export interface ReceiptRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface ReceiptRepo {
  get(idempotencyKey: string): ReceiptRecord | undefined;
  save(record: ReceiptRecord): void;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  newId?: () => string;
  now?: () => string;
}

export function createInMemoryDraftRepo(): DraftRepo {
  const store = new Map<string, DraftRecord>();
  return {
    get(draftId: string): DraftRecord | undefined {
      const found = store.get(draftId);
      return found === undefined ? undefined : { ...found };
    },
    save(record: DraftRecord): void {
      store.set(record.draftId, { ...record });
    },
  };
}

export function createInMemoryReceiptRepo(): ReceiptRepo {
  const store = new Map<string, ReceiptRecord>();
  return {
    get(idempotencyKey: string): ReceiptRecord | undefined {
      const found = store.get(idempotencyKey);
      return found === undefined ? undefined : { ...found, response: { ...found.response } };
    },
    save(record: ReceiptRecord): void {
      store.set(record.idempotencyKey, { ...record, response: { ...record.response } });
    },
  };
}

function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return typeof v === 'object' && v !== null && 'code' in v && 'message' in v;
}

// validate() 失败时返回的是 HandlerResult（{ok:false,error}），不是裸 HandlerError。
// 用 isHandlerError 判它既收窄不了类型（HandlerResult 不在 HandlerError 集合里），
// 又把 HandlerResult 当 error 再包一层 —— 两个错一起犯（TS2339 × 9）。
function isFailResult<T>(v: T | HandlerResult): v is HandlerResult {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
}

function fail(code: HandlerErrorCode, message: string): HandlerResult {
  return { ok: false, error: { code, message } };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

const ADOPTION_MODES: ReadonlyArray<'strict' | 'balanced' | 'exploratory'> = [
  'strict',
  'balanced',
  'exploratory',
];

function isAdoptionMode(v: unknown): v is 'strict' | 'balanced' | 'exploratory' {
  return typeof v === 'string' && (ADOPTION_MODES as ReadonlyArray<string>).includes(v);
}

function fingerprint(req: ReviseDraftRequest): string {
  const patch = req.patch;
  return JSON.stringify({
    draftId: req.draftId,
    baseRevision: req.baseRevision,
    profileId: patch.profileId ?? null,
    adoptionMode: patch.adoptionMode ?? null,
    notes: patch.notes ?? null,
  });
}

function validate(req: unknown): HandlerResult | ReviseDraftRequest {
  if (req === null || typeof req !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = req as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId)) {
    return fail('INVALID_ARGUMENT', 'draftId is required');
  }
  if (typeof raw.baseRevision !== 'number' || !Number.isInteger(raw.baseRevision) || raw.baseRevision < 0) {
    return fail('INVALID_ARGUMENT', 'baseRevision must be a non-negative integer');
  }
  if (raw.patch === null || typeof raw.patch !== 'object') {
    return fail('INVALID_ARGUMENT', 'patch must be an object');
  }
  const patchRaw = raw.patch as Record<string, unknown>;
  if (patchRaw.profileId !== undefined && !isNonEmptyString(patchRaw.profileId)) {
    return fail('INVALID_ARGUMENT', 'patch.profileId must be a non-empty string');
  }
  if (patchRaw.adoptionMode !== undefined && !isAdoptionMode(patchRaw.adoptionMode)) {
    return fail('INVALID_ARGUMENT', 'patch.adoptionMode is invalid');
  }
  if (patchRaw.notes !== undefined && typeof patchRaw.notes !== 'string') {
    return fail('INVALID_ARGUMENT', 'patch.notes must be a string');
  }
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string');
  }

  const patch: ReviseDraftRequest['patch'] = {};
  if (patchRaw.profileId !== undefined) {
    patch.profileId = patchRaw.profileId as string;
  }
  if (patchRaw.adoptionMode !== undefined) {
    patch.adoptionMode = patchRaw.adoptionMode as 'strict' | 'balanced' | 'exploratory';
  }
  if (patchRaw.notes !== undefined) {
    patch.notes = patchRaw.notes as string;
  }

  const normalized: ReviseDraftRequest = {
    draftId: raw.draftId,
    baseRevision: raw.baseRevision,
    patch,
  };
  if (raw.idempotencyKey !== undefined) {
    normalized.idempotencyKey = raw.idempotencyKey as string;
  }
  return normalized;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date().toISOString());

  return function handler(req: unknown): HandlerResult {
    const validated = validate(req);
    if (isFailResult(validated)) {
      return validated;
    }
    const input = validated;
    const idempotencyKey = input.idempotencyKey ?? newId();
    const requestFingerprint = fingerprint(input);

    const existingReceipt = deps.receiptRepo.get(idempotencyKey);
    if (existingReceipt !== undefined) {
      if (existingReceipt.requestFingerprint !== requestFingerprint) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused with different payload');
      }
      return { ok: true, value: { ...existingReceipt.response } };
    }

    const draft = deps.draftRepo.get(input.draftId);
    if (draft === undefined) {
      return fail('DRAFT_NOT_FOUND', `draft ${input.draftId} not found`);
    }
    if (draft.revision !== input.baseRevision) {
      return fail(
        'REVISION_CONFLICT',
        `baseRevision ${input.baseRevision} does not match current revision ${draft.revision}`,
      );
    }

    const nextProfileId = input.patch.profileId ?? draft.profileId;
    const nextMode = input.patch.adoptionMode ?? draft.adoptionMode;
    const nextNotes = input.patch.notes ?? draft.notes;
    const unchanged =
      nextProfileId === draft.profileId &&
      nextMode === draft.adoptionMode &&
      nextNotes === draft.notes;

    const updatedAt = now();
    const revision = unchanged ? draft.revision : draft.revision + 1;
    const saved: DraftRecord = {
      draftId: draft.draftId,
      revision,
      profileId: nextProfileId,
      adoptionMode: nextMode,
      notes: nextNotes,
      updatedAt,
    };
    deps.draftRepo.save(saved);

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey,
      resultKind: unchanged ? 'unchanged' : 'revised',
      draftId: saved.draftId,
      revision: saved.revision,
      updatedAt: saved.updatedAt,
    };
    deps.receiptRepo.save({ idempotencyKey, requestFingerprint, response });
    return { ok: true, value: response };
  };
}

export const handler = createReviseDraftHandler({
  draftRepo: createInMemoryDraftRepo(),
  receiptRepo: createInMemoryReceiptRepo(),
});

export default handler;
