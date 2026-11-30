import { randomUUID } from 'node:crypto';

/**
 * simulation.profileRegistration.reviseDraft
 *
 * 修订（revise）一份已存在的 profileRegistration 草稿。
 * 分层：handler（校验 + 编排） / service（业务规则） / repo（内存数据访问）。
 * 依赖上游 createDraft 的产出约定：回执含 receiptId / idempotencyKey / resultKind。
 */

export type ResultKind = 'created' | 'revised' | 'replayed';

export interface DraftRecord {
  draftId: string;
  profileId: string;
  revision: number;
  fields: Record<string, string>;
  updatedAt: string;
}

export interface ReviseDraftRequest {
  draftId: string;
  profileId: string;
  expectedRevision: number;
  fields: Record<string, string>;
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

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

/** 泛型化的类型守卫：入参类型必须泛型，避免收窄失败。 */
export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
}

/* ------------------------------------------------------------------ */
/* repo：内存数据访问层                                                */
/* ------------------------------------------------------------------ */

export interface DraftRepo {
  getById(draftId: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
}

export interface ReceiptRepo {
  getByIdempotencyKey(key: string): ReviseDraftResponse | undefined;
  save(key: string, response: ReviseDraftResponse): void;
}

export function createInMemoryDraftRepo(seed: DraftRecord[] = []): DraftRepo {
  const store = new Map<string, DraftRecord>();
  for (const record of seed) {
    store.set(record.draftId, { ...record, fields: { ...record.fields } });
  }
  return {
    getById(draftId: string): DraftRecord | undefined {
      const found = store.get(draftId);
      return found === undefined ? undefined : { ...found, fields: { ...found.fields } };
    },
    save(record: DraftRecord): void {
      store.set(record.draftId, { ...record, fields: { ...record.fields } });
    },
  };
}

export function createInMemoryReceiptRepo(): ReceiptRepo {
  const store = new Map<string, ReviseDraftResponse>();
  return {
    getByIdempotencyKey(key: string): ReviseDraftResponse | undefined {
      const found = store.get(key);
      return found === undefined ? undefined : { ...found };
    },
    save(key: string, response: ReviseDraftResponse): void {
      store.set(key, { ...response });
    },
  };
}

/* ------------------------------------------------------------------ */
/* 输入校验                                                            */
/* ------------------------------------------------------------------ */

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateFields(raw: unknown): Record<string, string> | HandlerError {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'fields must be an object' };
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'fields must not be empty' };
  }
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (key.trim().length === 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'field key must not be empty' };
    }
    if (typeof value !== 'string') {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: `field "${key}" must be a string`,
      };
    }
    out[key] = value;
  }
  return out;
}

function validateRequest(raw: unknown): ReviseDraftRequest | HandlerError {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const draftId = raw['draftId'];
  if (!isNonEmptyString(draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  const profileId = raw['profileId'];
  if (!isNonEmptyString(profileId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'profileId is required' };
  }
  const expectedRevision = raw['expectedRevision'];
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'expectedRevision must be a non-negative integer',
    };
  }
  const fields = validateFields(raw['fields']);
  if (isHandlerError(fields)) {
    return fields;
  }
  const rawKey = raw['idempotencyKey'];
  if (rawKey !== undefined && !isNonEmptyString(rawKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string' };
  }
  const request: ReviseDraftRequest = {
    draftId,
    profileId,
    expectedRevision,
    fields,
  };
  if (rawKey !== undefined) {
    request.idempotencyKey = rawKey;
  }
  return request;
}

/* ------------------------------------------------------------------ */
/* service：业务逻辑                                                   */
/* ------------------------------------------------------------------ */

export interface ServiceDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  newId?: () => string;
  now?: () => string;
}

export function reviseDraftService(
  request: ReviseDraftRequest,
  deps: ServiceDeps,
): HandlerResult {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date().toISOString());
  const idempotencyKey = request.idempotencyKey ?? newId();

  const existingReceipt = deps.receiptRepo.getByIdempotencyKey(idempotencyKey);
  if (existingReceipt !== undefined) {
    if (existingReceipt.draftId !== request.draftId) {
      return {
        ok: false,
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'idempotencyKey already used for a different draft',
      };
    }
    return { ok: true, data: { ...existingReceipt, resultKind: 'replayed' } };
  }

  const draft = deps.draftRepo.getById(request.draftId);
  if (draft === undefined) {
    return { ok: false, code: 'NOT_FOUND', message: `draft ${request.draftId} not found` };
  }
  if (draft.profileId !== request.profileId) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      message: `draft ${request.draftId} does not belong to profile ${request.profileId}`,
    };
  }
  if (draft.revision !== request.expectedRevision) {
    return {
      ok: false,
      code: 'REVISION_CONFLICT',
      message: `expected revision ${request.expectedRevision} but current is ${draft.revision}`,
    };
  }

  const updatedAt = now();
  const nextRevision = draft.revision + 1;
  const updated: DraftRecord = {
    draftId: draft.draftId,
    profileId: draft.profileId,
    revision: nextRevision,
    fields: { ...draft.fields, ...request.fields },
    updatedAt,
  };
  deps.draftRepo.save(updated);

  const response: ReviseDraftResponse = {
    receiptId: newId(),
    idempotencyKey,
    resultKind: 'revised',
    draftId: updated.draftId,
    revision: updated.revision,
    updatedAt: updated.updatedAt,
  };
  deps.receiptRepo.save(idempotencyKey, response);
  return { ok: true, data: response };
}

/* ------------------------------------------------------------------ */
/* handler：入参校验 + 编排                                            */
/* ------------------------------------------------------------------ */

export interface HandlerDeps {
  draftRepo?: DraftRepo;
  receiptRepo?: ReceiptRepo;
  newId?: () => string;
  now?: () => string;
}

const defaultDraftRepo = createInMemoryDraftRepo();
const defaultReceiptRepo = createInMemoryReceiptRepo();

export function handler(rawRequest: unknown, deps: HandlerDeps = {}): HandlerResult {
  const validated = validateRequest(rawRequest);
  if (isHandlerError(validated)) {
    return validated;
  }
  const serviceDeps: ServiceDeps = {
    draftRepo: deps.draftRepo ?? defaultDraftRepo,
    receiptRepo: deps.receiptRepo ?? defaultReceiptRepo,
  };
  if (deps.newId !== undefined) {
    serviceDeps.newId = deps.newId;
  }
  if (deps.now !== undefined) {
    serviceDeps.now = deps.now;
  }
  return reviseDraftService(validated, serviceDeps);
}

export default handler;
