import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'rejected';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    exposureLimit?: number;
    riskLevel?: 'low' | 'medium' | 'high';
    note?: string;
  };
  operatorId: string;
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
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  version: number;
  exposureLimit: number;
  riskLevel: 'low' | 'medium' | 'high';
  note: string;
  updatedAt: string;
}

export interface DraftRepo {
  findById(draftId: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): ReviseDraftResponse | undefined;
  save(key: string, response: ReviseDraftResponse): void;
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

const RISK_LEVELS: ReadonlyArray<DraftRecord['riskLevel']> = ['low', 'medium', 'high'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateRequest(raw: unknown): HandlerResult<ReviseDraftRequest> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request must be an object' } };
  }
  if (!isNonEmptyString(raw['draftId'])) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' } };
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  if (!isNonEmptyString(raw['operatorId'])) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required' } };
  }
  const expectedVersion = raw['expectedVersion'];
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a non-negative integer' } };
  }
  const patchRaw = raw['patch'];
  if (!isPlainObject(patchRaw)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must be an object' } };
  }
  const patch: ReviseDraftRequest['patch'] = {};
  if (patchRaw['exposureLimit'] !== undefined) {
    const limit = patchRaw['exposureLimit'];
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.exposureLimit must be a non-negative number' } };
    }
    patch.exposureLimit = limit;
  }
  if (patchRaw['riskLevel'] !== undefined) {
    const level = patchRaw['riskLevel'];
    if (typeof level !== 'string' || !RISK_LEVELS.includes(level as DraftRecord['riskLevel'])) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.riskLevel must be low|medium|high' } };
    }
    patch.riskLevel = level as DraftRecord['riskLevel'];
  }
  if (patchRaw['note'] !== undefined) {
    const note = patchRaw['note'];
    if (typeof note !== 'string' || note.length > 2000) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.note must be a string <= 2000 chars' } };
    }
    patch.note = note;
  }
  if (
    patch.exposureLimit === undefined &&
    patch.riskLevel === undefined &&
    patch.note === undefined
  ) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' } };
  }
  return {
    ok: true,
    value: {
      draftId: raw['draftId'],
      idempotencyKey: raw['idempotencyKey'],
      expectedVersion,
      patch,
      operatorId: raw['operatorId'],
    },
  };
}

export function reviseDraft(req: unknown, deps: HandlerDeps): HandlerResult<ReviseDraftResponse> {
  const validated = validateRequest(req);
  if (!validated.ok) {
    return validated;
  }
  const input = validated.value;

  const existingReceipt = deps.receiptRepo.findByIdempotencyKey(input.idempotencyKey);
  if (existingReceipt) {
    if (existingReceipt.draftId !== input.draftId) {
      return {
        ok: false,
        error: { code: 'IDEMPOTENCY_CONFLICT', message: 'idempotencyKey reused for a different draft' },
      };
    }
    return { ok: true, value: existingReceipt };
  }

  const draft = deps.draftRepo.findById(input.draftId);
  if (!draft) {
    return { ok: false, error: { code: 'DRAFT_NOT_FOUND', message: `draft ${input.draftId} not found` } };
  }
  if (draft.version !== input.expectedVersion) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: `expected version ${input.expectedVersion} but current is ${draft.version}`,
      },
    };
  }

  const now = deps.clock.now();
  const revised: DraftRecord = {
    draftId: draft.draftId,
    version: draft.version + 1,
    exposureLimit: input.patch.exposureLimit ?? draft.exposureLimit,
    riskLevel: input.patch.riskLevel ?? draft.riskLevel,
    note: input.patch.note ?? draft.note,
    updatedAt: now.toISOString(),
  };
  deps.draftRepo.save(revised);

  const response: ReviseDraftResponse = {
    receiptId: deps.idGenerator.next(),
    idempotencyKey: input.idempotencyKey,
    resultKind: 'revised',
    draftId: revised.draftId,
    version: revised.version,
    revisedAt: revised.updatedAt,
  };
  deps.receiptRepo.save(input.idempotencyKey, response);
  return { ok: true, value: response };
}

export function createInMemoryDeps(seed: DraftRecord[] = []): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seed) {
    drafts.set(d.draftId, { ...d });
  }
  const receipts = new Map<string, ReviseDraftResponse>();
  return {
    draftRepo: {
      findById: (draftId) => {
        const found = drafts.get(draftId);
        return found ? { ...found } : undefined;
      },
      save: (record) => {
        drafts.set(record.draftId, { ...record });
      },
    },
    receiptRepo: {
      findByIdempotencyKey: (key) => receipts.get(key),
      save: (key, response) => {
        receipts.set(key, response);
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => randomUUID() },
  };
}

export default reviseDraft;
