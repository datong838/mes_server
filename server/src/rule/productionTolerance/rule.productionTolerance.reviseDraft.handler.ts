import { randomUUID } from 'node:crypto';

export type ResultKind = 'draft' | 'revised';

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'VERSION_CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface HandlerSuccess<T> {
  ok: true;
  data: T;
}

export interface HandlerResult<T> {
  ok: boolean;
  data?: T;
  error?: HandlerError;
}

export interface DraftRecord {
  id: string;
  toleranceCode: string;
  version: number;
  status: 'draft' | 'revised';
  lowerLimit: number;
  upperLimit: number;
  unit: string;
  remark: string;
  updatedAt: string;
}

export interface ReviseDraftRequest {
  draftId: string;
  expectedVersion: number;
  lowerLimit?: number;
  upperLimit?: number;
  unit?: string;
  remark?: string;
  idempotencyKey?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draft: DraftRecord;
}

export interface DraftRepo {
  findById(id: string): Promise<DraftRecord | undefined>;
  save(record: DraftRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReviseDraftResponse | undefined>;
  save(key: string, response: ReviseDraftResponse): Promise<void>;
}

export type IdGenerator = () => string;
export type Clock = () => Date;

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  newId?: IdGenerator;
  clock?: Clock;
}

function isMoldError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerError {
  const err: HandlerError = { code, message };
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validate(
  req: ReviseDraftRequest,
): HandlerResult<ReviseDraftResponse> | ReviseDraftRequest {
  if (req == null || typeof req !== 'object') {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'request body is required') };
  }
  if (typeof req.draftId !== 'string' || req.draftId.trim().length === 0) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'draftId is required') };
  }
  if (!isFiniteNumber(req.expectedVersion) || req.expectedVersion < 1) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'expectedVersion must be a positive number') };
  }
  if (req.lowerLimit !== undefined && !isFiniteNumber(req.lowerLimit)) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'lowerLimit must be a finite number') };
  }
  if (req.upperLimit !== undefined && !isFiniteNumber(req.upperLimit)) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'upperLimit must be a finite number') };
  }
  if (
    req.lowerLimit !== undefined &&
    req.upperLimit !== undefined &&
    req.lowerLimit > req.upperLimit
  ) {
    return {
      ok: false,
      error: fail('INVALID_ARGUMENT', 'lowerLimit must not exceed upperLimit'),
    };
  }
  if (req.unit !== undefined && (typeof req.unit !== 'string' || req.unit.trim().length === 0)) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'unit must be a non-empty string') };
  }
  if (req.remark !== undefined && typeof req.remark !== 'string') {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'remark must be a string') };
  }
  if (
    req.idempotencyKey !== undefined &&
    (typeof req.idempotencyKey !== 'string' || req.idempotencyKey.trim().length === 0)
  ) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string') };
  }
  return req;
}

export function createInMemoryDeps(seed?: DraftRecord[]): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  if (seed) {
    for (const d of seed) {
      drafts.set(d.id, { ...d });
    }
  }
  const receipts = new Map<string, ReviseDraftResponse>();

  const draftRepo: DraftRepo = {
    async findById(id: string): Promise<DraftRecord | undefined> {
      const found = drafts.get(id);
      return found ? { ...found } : undefined;
    },
    async save(record: DraftRecord): Promise<void> {
      drafts.set(record.id, { ...record });
    },
  };

  const receiptRepo: ReceiptRepo = {
    async findByIdempotencyKey(key: string): Promise<ReviseDraftResponse | undefined> {
      const found = receipts.get(key);
      return found ? { ...found, draft: { ...found.draft } } : undefined;
    },
    async save(key: string, response: ReviseDraftResponse): Promise<void> {
      receipts.set(key, { ...response, draft: { ...response.draft } });
    },
  };

  return { draftRepo, receiptRepo };
}

export function createReviseDraftHandler(
  deps: HandlerDeps,
): (req: ReviseDraftRequest) => Promise<HandlerResult<ReviseDraftResponse>> {
  const newId: IdGenerator = deps.newId ?? randomUUID;
  const clock: Clock = deps.clock ?? (() => new Date());

  return async function handle(
    req: ReviseDraftRequest,
  ): Promise<HandlerResult<ReviseDraftResponse>> {
    const validated = validate(req);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerResult<ReviseDraftResponse>;
    }
    const input = validated as ReviseDraftRequest;

    const idempotencyKey =
      input.idempotencyKey !== undefined && input.idempotencyKey.trim().length > 0
        ? input.idempotencyKey
        : `revise:${input.draftId}:${String(input.expectedVersion)}`;

    const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(idempotencyKey);
    if (existingReceipt !== undefined) {
      return { ok: true, data: existingReceipt };
    }

    const current = await deps.draftRepo.findById(input.draftId);
    if (current === undefined) {
      return {
        ok: false,
        error: fail('NOT_FOUND', `draft ${input.draftId} not found`, { draftId: input.draftId }),
      };
    }

    if (current.version !== input.expectedVersion) {
      return {
        ok: false,
        error: fail(
          'VERSION_CONFLICT',
          `expected version ${String(input.expectedVersion)} but current is ${String(current.version)}`,
          { expectedVersion: input.expectedVersion, currentVersion: current.version },
        ),
      };
    }

    const nextLower = input.lowerLimit !== undefined ? input.lowerLimit : current.lowerLimit;
    const nextUpper = input.upperLimit !== undefined ? input.upperLimit : current.upperLimit;
    if (nextLower > nextUpper) {
      return {
        ok: false,
        error: fail('INVALID_ARGUMENT', 'lowerLimit must not exceed upperLimit'),
      };
    }

    const updated: DraftRecord = {
      id: current.id,
      toleranceCode: current.toleranceCode,
      version: current.version + 1,
      status: 'revised',
      lowerLimit: nextLower,
      upperLimit: nextUpper,
      unit: input.unit !== undefined ? input.unit : current.unit,
      remark: input.remark !== undefined ? input.remark : current.remark,
      updatedAt: clock().toISOString(),
    };

    await deps.draftRepo.save(updated);

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey,
      resultKind: 'revised',
      draft: updated,
    };

    await deps.receiptRepo.save(idempotencyKey, response);

    return { ok: true, data: response };
  };
}

const defaultDeps = createInMemoryDeps();

export async function handler(
  req: ReviseDraftRequest,
): Promise<HandlerResult<ReviseDraftResponse>> {
  return createReviseDraftHandler(defaultDeps)(req);
}

export { isMoldError };
