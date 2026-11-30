import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'replayed';

export interface ReviseDraftRequest {
  agreementId: string;
  draftVersion: number;
  idempotencyKey: string;
  patch: {
    title?: string;
    content?: string;
    effectiveDate?: string;
    expiryDate?: string;
  };
  operatorId: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  agreementId: string;
  draftVersion: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'AGREEMENT_NOT_FOUND'
  | 'VERSION_CONFLICT'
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

export interface AgreementDraftRecord {
  agreementId: string;
  draftVersion: number;
  title: string;
  content: string;
  effectiveDate: string | null;
  expiryDate: string | null;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface AgreementRepo {
  findDraft(agreementId: string): Promise<AgreementDraftRecord | null>;
  saveDraft(record: AgreementDraftRecord): Promise<void>;
}

export interface IdempotencyRepo {
  find(key: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  agreementRepo: AgreementRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function fingerprint(req: ReviseDraftRequest): string {
  const patch = req.patch;
  const normalized = {
    agreementId: req.agreementId,
    draftVersion: req.draftVersion,
    operatorId: req.operatorId,
    patch: {
      title: patch.title ?? null,
      content: patch.content ?? null,
      effectiveDate: patch.effectiveDate ?? null,
      expiryDate: patch.expiryDate ?? null,
    },
  };
  return JSON.stringify(normalized);
}

function validate(raw: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  if (!isNonEmptyString(raw.agreementId)) {
    return fail('INVALID_ARGUMENT', 'agreementId is required');
  }
  if (typeof raw.draftVersion !== 'number' || !Number.isInteger(raw.draftVersion) || raw.draftVersion < 1) {
    return fail('INVALID_ARGUMENT', 'draftVersion must be a positive integer');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return fail('INVALID_ARGUMENT', 'operatorId is required');
  }
  if (!isPlainObject(raw.patch)) {
    return fail('INVALID_ARGUMENT', 'patch must be an object');
  }

  const patchRaw = raw.patch;
  const patch: ReviseDraftRequest['patch'] = {};

  if (patchRaw.title !== undefined) {
    if (!isNonEmptyString(patchRaw.title)) {
      return fail('INVALID_ARGUMENT', 'patch.title must be a non-empty string');
    }
    patch.title = patchRaw.title;
  }
  if (patchRaw.content !== undefined) {
    if (typeof patchRaw.content !== 'string') {
      return fail('INVALID_ARGUMENT', 'patch.content must be a string');
    }
    patch.content = patchRaw.content;
  }
  if (patchRaw.effectiveDate !== undefined) {
    if (typeof patchRaw.effectiveDate !== 'string' || !ISO_DATE_RE.test(patchRaw.effectiveDate)) {
      return fail('INVALID_ARGUMENT', 'patch.effectiveDate must be YYYY-MM-DD');
    }
    patch.effectiveDate = patchRaw.effectiveDate;
  }
  if (patchRaw.expiryDate !== undefined) {
    if (typeof patchRaw.expiryDate !== 'string' || !ISO_DATE_RE.test(patchRaw.expiryDate)) {
      return fail('INVALID_ARGUMENT', 'patch.expiryDate must be YYYY-MM-DD');
    }
    patch.expiryDate = patchRaw.expiryDate;
  }

  if (Object.keys(patch).length === 0) {
    return fail('INVALID_ARGUMENT', 'patch must contain at least one field');
  }

  const effectiveDate = patch.effectiveDate;
  const expiryDate = patch.expiryDate;
  if (effectiveDate !== undefined && expiryDate !== undefined && effectiveDate > expiryDate) {
    return fail('INVALID_ARGUMENT', 'effectiveDate must not be after expiryDate');
  }

  return {
    ok: true,
    value: {
      agreementId: raw.agreementId,
      draftVersion: raw.draftVersion,
      idempotencyKey: raw.idempotencyKey,
      operatorId: raw.operatorId,
      patch,
    },
  };
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return async function handler(rawRequest: unknown): Promise<HandlerResult> {
    const validated = validate(rawRequest);
    if ('ok' in validated && validated.ok === false) {
      return validated;
    }
    const req = (validated as { ok: true; value: ReviseDraftRequest }).value;
    const requestFingerprint = fingerprint(req);

    const existing = await deps.idempotencyRepo.find(req.idempotencyKey);
    if (existing) {
      if (existing.requestFingerprint !== requestFingerprint) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused with different payload');
      }
      return {
        ok: true,
        data: { ...existing.response, resultKind: 'replayed' },
      };
    }

    const draft = await deps.agreementRepo.findDraft(req.agreementId);
    if (!draft) {
      return fail('AGREEMENT_NOT_FOUND', `agreement ${req.agreementId} not found`);
    }
    if (draft.draftVersion !== req.draftVersion) {
      return fail(
        'VERSION_CONFLICT',
        `draftVersion mismatch: expected ${draft.draftVersion}, got ${req.draftVersion}`,
      );
    }

    const now = deps.clock.now();
    const nextVersion = draft.draftVersion + 1;
    const updated: AgreementDraftRecord = {
      agreementId: draft.agreementId,
      draftVersion: nextVersion,
      title: req.patch.title ?? draft.title,
      content: req.patch.content ?? draft.content,
      effectiveDate: req.patch.effectiveDate ?? draft.effectiveDate,
      expiryDate: req.patch.expiryDate ?? draft.expiryDate,
      updatedAt: now.toISOString(),
    };

    if (
      updated.effectiveDate !== null &&
      updated.expiryDate !== null &&
      updated.effectiveDate > updated.expiryDate
    ) {
      return fail('INVALID_ARGUMENT', 'effectiveDate must not be after expiryDate');
    }

    await deps.agreementRepo.saveDraft(updated);

    const response: ReviseDraftResponse = {
      receiptId: deps.idGenerator.next(),
      idempotencyKey: req.idempotencyKey,
      resultKind: 'revised',
      agreementId: updated.agreementId,
      draftVersion: updated.draftVersion,
      revisedAt: updated.updatedAt,
    };

    await deps.idempotencyRepo.save({
      idempotencyKey: req.idempotencyKey,
      requestFingerprint,
      response,
    });

    return { ok: true, data: response };
  };
}

export function createInMemoryDeps(): HandlerDeps {
  const drafts = new Map<string, AgreementDraftRecord>();
  const idempotency = new Map<string, IdempotencyRecord>();
  return {
    agreementRepo: {
      async findDraft(agreementId: string): Promise<AgreementDraftRecord | null> {
        const found = drafts.get(agreementId);
        return found ? { ...found } : null;
      },
      async saveDraft(record: AgreementDraftRecord): Promise<void> {
        drafts.set(record.agreementId, { ...record });
      },
    },
    idempotencyRepo: {
      async find(key: string): Promise<IdempotencyRecord | null> {
        const found = idempotency.get(key);
        return found ? { ...found, response: { ...found.response } } : null;
      },
      async save(record: IdempotencyRecord): Promise<void> {
        idempotency.set(record.idempotencyKey, { ...record, response: { ...record.response } });
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => randomUUID() },
  };
}

export const handler = createReviseDraftHandler(createInMemoryDeps());
