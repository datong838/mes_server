import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    name?: string;
    description?: string;
    samplingLevel?: 'I' | 'II' | 'III';
    aql?: number;
    notes?: string;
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

export interface DraftRecord {
  draftId: string;
  version: number;
  name: string;
  description: string;
  samplingLevel: 'I' | 'II' | 'III';
  aql: number;
  notes: string;
  updatedAt: string;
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

export interface DraftRepo {
  findById(draftId: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): ReviseDraftResponse | undefined;
  save(key: string, response: ReviseDraftResponse): void;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly store = new Map<string, DraftRecord>();

  constructor(seed?: DraftRecord[]) {
    if (seed) {
      for (const record of seed) {
        this.store.set(record.draftId, { ...record });
      }
    }
  }

  findById(draftId: string): DraftRecord | undefined {
    const found = this.store.get(draftId);
    return found ? { ...found } : undefined;
  }

  save(record: DraftRecord): void {
    this.store.set(record.draftId, { ...record });
  }
}

export class InMemoryReceiptRepo implements ReceiptRepo {
  private readonly store = new Map<string, ReviseDraftResponse>();

  findByIdempotencyKey(key: string): ReviseDraftResponse | undefined {
    const found = this.store.get(key);
    return found ? { ...found } : undefined;
  }

  save(key: string, response: ReviseDraftResponse): void {
    this.store.set(key, { ...response });
  }
}

const SAMPLING_LEVELS: ReadonlyArray<'I' | 'II' | 'III'> = ['I', 'II', 'III'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): HandlerResult<ReviseDraftRequest> {
  if (!isPlainObject(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request must be an object' } };
  }
  if (!isNonEmptyString(input.draftId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' } };
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  if (!isNonEmptyString(input.operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required' } };
  }
  if (typeof input.expectedVersion !== 'number' || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' } };
  }
  if (!isPlainObject(input.patch)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must be an object' } };
  }
  const patch = input.patch;
  if (patch.name !== undefined && !isNonEmptyString(patch.name)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.name must be a non-empty string' } };
  }
  if (patch.description !== undefined && typeof patch.description !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.description must be a string' } };
  }
  if (patch.notes !== undefined && typeof patch.notes !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.notes must be a string' } };
  }
  if (patch.samplingLevel !== undefined && !SAMPLING_LEVELS.includes(patch.samplingLevel as 'I' | 'II' | 'III')) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.samplingLevel must be one of I, II, III' } };
  }
  if (patch.aql !== undefined && (typeof patch.aql !== 'number' || !Number.isFinite(patch.aql) || patch.aql <= 0)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.aql must be a positive number' } };
  }
  const hasAnyField =
    patch.name !== undefined ||
    patch.description !== undefined ||
    patch.samplingLevel !== undefined ||
    patch.aql !== undefined ||
    patch.notes !== undefined;
  if (!hasAnyField) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' } };
  }
  return {
    ok: true,
    value: {
      draftId: input.draftId,
      idempotencyKey: input.idempotencyKey,
      expectedVersion: input.expectedVersion,
      operatorId: input.operatorId,
      patch: {
        name: patch.name as string | undefined,
        description: patch.description as string | undefined,
        samplingLevel: patch.samplingLevel as 'I' | 'II' | 'III' | undefined,
        aql: patch.aql as number | undefined,
        notes: patch.notes as string | undefined,
      },
    },
  };
}

function applyPatch(record: DraftRecord, patch: ReviseDraftRequest['patch']): DraftRecord {
  return {
    draftId: record.draftId,
    version: record.version + 1,
    name: patch.name ?? record.name,
    description: patch.description ?? record.description,
    samplingLevel: patch.samplingLevel ?? record.samplingLevel,
    aql: patch.aql ?? record.aql,
    notes: patch.notes ?? record.notes,
    updatedAt: new Date().toISOString(),
  };
}

function isSamePatch(record: DraftRecord, patch: ReviseDraftRequest['patch']): boolean {
  if (patch.name !== undefined && patch.name !== record.name) return false;
  if (patch.description !== undefined && patch.description !== record.description) return false;
  if (patch.samplingLevel !== undefined && patch.samplingLevel !== record.samplingLevel) return false;
  if (patch.aql !== undefined && patch.aql !== record.aql) return false;
  if (patch.notes !== undefined && patch.notes !== record.notes) return false;
  return true;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  now?: () => Date;
  newId?: () => string;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return function handler(input: unknown): HandlerResult<ReviseDraftResponse> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    const existingReceipt = deps.receiptRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.draftId !== req.draftId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for a different draft',
          },
        };
      }
      return { ok: true, value: existingReceipt };
    }

    const record = deps.draftRepo.findById(req.draftId);
    if (!record) {
      return { ok: false, error: { code: 'DRAFT_NOT_FOUND', message: 'draft not found' } };
    }
    if (record.version !== req.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `expected version ${req.expectedVersion} but current is ${record.version}`,
        },
      };
    }

    const unchanged = isSamePatch(record, req.patch);
    const nextRecord = unchanged
      ? { ...record, updatedAt: now().toISOString() }
      : applyPatch(record, req.patch);
    deps.draftRepo.save(nextRecord);

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: req.idempotencyKey,
      resultKind: unchanged ? 'unchanged' : 'revised',
      draftId: nextRecord.draftId,
      version: nextRecord.version,
      revisedAt: nextRecord.updatedAt,
    };
    deps.receiptRepo.save(req.idempotencyKey, response);
    return { ok: true, value: response };
  };
}

export type ReviseDraftHandler = ReturnType<typeof createReviseDraftHandler>;

export function createDefaultHandler(seed?: DraftRecord[]): ReviseDraftHandler {
  return createReviseDraftHandler({
    draftRepo: new InMemoryDraftRepo(seed),
    receiptRepo: new InMemoryReceiptRepo(),
  });
}
