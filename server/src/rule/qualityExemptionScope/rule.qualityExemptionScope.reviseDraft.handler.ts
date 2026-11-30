import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  expectedVersion: number;
  idempotencyKey: string;
  patch: {
    scopeCode?: string;
    scopeName?: string;
    description?: string;
    enabled?: boolean;
  };
  operator?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'EMPTY_PATCH';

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

export interface DraftRecord {
  draftId: string;
  version: number;
  scopeCode: string;
  scopeName: string;
  description: string;
  enabled: boolean;
  updatedAt: string;
}

export interface IdempotencyRecord {
  fingerprint: string;
  response: ReviseDraftResponse;
}

export interface ReviseDraftRepo {
  getDraft(draftId: string): DraftRecord | undefined;
  saveDraft(record: DraftRecord): void;
  getIdempotency(key: string): IdempotencyRecord | undefined;
  saveIdempotency(key: string, record: IdempotencyRecord): void;
}

export class InMemoryReviseDraftRepo implements ReviseDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  constructor(seed?: DraftRecord[]) {
    if (seed) {
      for (const record of seed) {
        this.drafts.set(record.draftId, { ...record });
      }
    }
  }

  getDraft(draftId: string): DraftRecord | undefined {
    const found = this.drafts.get(draftId);
    return found ? { ...found } : undefined;
  }

  saveDraft(record: DraftRecord): void {
    this.drafts.set(record.draftId, { ...record });
  }

  getIdempotency(key: string): IdempotencyRecord | undefined {
    const found = this.idempotency.get(key);
    return found ? { fingerprint: found.fingerprint, response: { ...found.response } } : undefined;
  }

  saveIdempotency(key: string, record: IdempotencyRecord): void {
    this.idempotency.set(key, { fingerprint: record.fingerprint, response: { ...record.response } });
  }
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(raw: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request must be an object');
  }
  const draftId = raw['draftId'];
  if (typeof draftId !== 'string' || !ID_PATTERN.test(draftId)) {
    return fail('INVALID_ARGUMENT', 'draftId is required and must match ^[A-Za-z0-9_-]{1,64}$');
  }
  const expectedVersion = raw['expectedVersion'];
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    return fail('INVALID_ARGUMENT', 'expectedVersion must be a positive integer');
  }
  const idempotencyKey = raw['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || !KEY_PATTERN.test(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required and must match ^[A-Za-z0-9_.:-]{8,128}$');
  }
  const patchRaw = raw['patch'];
  if (!isPlainObject(patchRaw)) {
    return fail('INVALID_ARGUMENT', 'patch must be an object');
  }
  const patch: ReviseDraftRequest['patch'] = {};
  if (patchRaw['scopeCode'] !== undefined) {
    if (typeof patchRaw['scopeCode'] !== 'string' || !CODE_PATTERN.test(patchRaw['scopeCode'])) {
      return fail('INVALID_ARGUMENT', 'patch.scopeCode must match ^[A-Za-z0-9_.-]{1,64}$');
    }
    patch.scopeCode = patchRaw['scopeCode'];
  }
  if (patchRaw['scopeName'] !== undefined) {
    if (typeof patchRaw['scopeName'] !== 'string' || patchRaw['scopeName'].trim().length === 0 || patchRaw['scopeName'].length > 128) {
      return fail('INVALID_ARGUMENT', 'patch.scopeName must be a non-empty string of at most 128 chars');
    }
    patch.scopeName = patchRaw['scopeName'];
  }
  if (patchRaw['description'] !== undefined) {
    if (typeof patchRaw['description'] !== 'string' || patchRaw['description'].length > 512) {
      return fail('INVALID_ARGUMENT', 'patch.description must be a string of at most 512 chars');
    }
    patch.description = patchRaw['description'];
  }
  if (patchRaw['enabled'] !== undefined) {
    if (typeof patchRaw['enabled'] !== 'boolean') {
      return fail('INVALID_ARGUMENT', 'patch.enabled must be a boolean');
    }
    patch.enabled = patchRaw['enabled'];
  }
  if (Object.keys(patch).length === 0) {
    return fail('EMPTY_PATCH', 'patch must contain at least one field');
  }
  let operator: string | undefined;
  if (raw['operator'] !== undefined) {
    if (typeof raw['operator'] !== 'string' || raw['operator'].trim().length === 0 || raw['operator'].length > 64) {
      return fail('INVALID_ARGUMENT', 'operator must be a non-empty string of at most 64 chars');
    }
    operator = raw['operator'];
  }
  const value: ReviseDraftRequest = { draftId, expectedVersion, idempotencyKey, patch };
  if (operator !== undefined) {
    value.operator = operator;
  }
  return { ok: true, value };
}

function fingerprintOf(req: ReviseDraftRequest): string {
  const normalized = {
    draftId: req.draftId,
    expectedVersion: req.expectedVersion,
    patch: {
      scopeCode: req.patch.scopeCode ?? null,
      scopeName: req.patch.scopeName ?? null,
      description: req.patch.description ?? null,
      enabled: req.patch.enabled ?? null,
    },
    operator: req.operator ?? null,
  };
  return JSON.stringify(normalized);
}

export function createReviseDraftHandler(repo: ReviseDraftRepo, now: () => Date = () => new Date()) {
  return function handler(raw: unknown): HandlerResult {
    const validated = validateRequest(raw);
    if (!validated.ok) {    // 修：原来是 'ok' in x（成功也返回，逻辑反了）
      return validated;
    }
    const req = validated.value;
    const fingerprint = fingerprintOf(req);

    const existing = repo.getIdempotency(req.idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused with a different payload');
      }
      return { ok: true, data: { ...existing.response } };
    }

    const draft = repo.getDraft(req.draftId);
    if (!draft) {
      return fail('DRAFT_NOT_FOUND', `draft ${req.draftId} not found`);
    }
    if (draft.version !== req.expectedVersion) {
      return fail('VERSION_CONFLICT', `expected version ${req.expectedVersion} but current is ${draft.version}`);
    }

    const next: DraftRecord = {
      draftId: draft.draftId,
      version: draft.version + 1,
      scopeCode: req.patch.scopeCode ?? draft.scopeCode,
      scopeName: req.patch.scopeName ?? draft.scopeName,
      description: req.patch.description ?? draft.description,
      enabled: req.patch.enabled ?? draft.enabled,
      updatedAt: now().toISOString(),
    };
    repo.saveDraft(next);

    const response: ReviseDraftResponse = {
      receiptId: randomUUID(),
      idempotencyKey: req.idempotencyKey,
      resultKind: 'revised',
      draftId: next.draftId,
      version: next.version,
      updatedAt: next.updatedAt,
    };
    repo.saveIdempotency(req.idempotencyKey, { fingerprint, response });
    return { ok: true, data: response };
  };
}

export const handler = createReviseDraftHandler(new InMemoryReviseDraftRepo());
