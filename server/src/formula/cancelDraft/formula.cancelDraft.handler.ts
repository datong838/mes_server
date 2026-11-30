import { randomUUID } from 'node:crypto';

export type FormulaStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED' | 'CANCELLED';

export interface FormulaRecord {
  formulaId: string;
  tenantId: string;
  code: string;
  name: string;
  version: number;
  status: FormulaStatus;
  updatedAt: string;
}

export interface CancelDraftRequest {
  tenantId: string;
  formulaId: string;
  version: number;
  reason?: string;
  idempotencyKey: string;
}

export interface CancelDraftResponse {
  formulaId: string;
  version: number;
  status: FormulaStatus;
  cancelledAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ServiceError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface ServiceSuccess<T> {
  ok: true;
  data: T;
}

export type ServiceResult<T> = ServiceSuccess<T> | ServiceError;

export interface FormulaRepo {
  findById(tenantId: string, formulaId: string): Promise<FormulaRecord | null>;
  updateStatus(
    tenantId: string,
    formulaId: string,
    version: number,
    status: FormulaStatus,
    updatedAt: string,
  ): Promise<FormulaRecord>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<CancelDraftResponse | null>;
  put(tenantId: string, key: string, value: CancelDraftResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  formulaRepo: FormulaRepo;
  idempotencyRepo: IdempotencyRepo;
  clock?: Clock;
}

const IDEMPOTENCY_KEY_MAX = 128;
const REASON_MAX = 512;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): ServiceResult<CancelDraftRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(raw.formulaId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'formulaId is required' };
  }
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'version must be a positive integer' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (raw.idempotencyKey.length > IDEMPOTENCY_KEY_MAX) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey too long' };
  }
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason must be a string' };
    }
    if (raw.reason.length > REASON_MAX) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason too long' };
    }
  }

  return {
    ok: true,
    data: {
      tenantId: raw.tenantId,
      formulaId: raw.formulaId,
      version: raw.version,
      reason: typeof raw.reason === 'string' ? raw.reason : undefined,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

const defaultClock: Clock = { now: () => new Date() };

export async function cancelDraftService(
  req: CancelDraftRequest,
  deps: HandlerDeps,
): Promise<ServiceResult<CancelDraftResponse>> {
  const clock = deps.clock ?? defaultClock;

  const cached = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (cached) {
    if (cached.formulaId !== req.formulaId || cached.version !== req.version) {
      return {
        ok: false,
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'idempotencyKey already used for a different request',
      };
    }
    return { ok: true, data: { ...cached, idempotentReplay: true } };
  }

  const record = await deps.formulaRepo.findById(req.tenantId, req.formulaId);
  if (!record) {
    return { ok: false, code: 'NOT_FOUND', message: 'formula not found' };
  }
  if (record.version !== req.version) {
    return { ok: false, code: 'CONFLICT_STATE', message: 'version mismatch' };
  }
  if (record.status !== 'DRAFT') {
    return {
      ok: false,
      code: 'CONFLICT_STATE',
      message: `only DRAFT formula can be cancelled, current status is ${record.status}`,
    };
  }

  const cancelledAt = clock.now().toISOString();
  const updated = await deps.formulaRepo.updateStatus(
    req.tenantId,
    req.formulaId,
    req.version,
    'CANCELLED',
    cancelledAt,
  );

  const response: CancelDraftResponse = {
    formulaId: updated.formulaId,
    version: updated.version,
    status: updated.status,
    cancelledAt,
    idempotentReplay: false,
  };

  await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, response);
  return { ok: true, data: response };
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

function statusForError(code: ErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return 400;
    case 'NOT_FOUND':
      return 404;
    case 'CONFLICT_STATE':
    case 'IDEMPOTENCY_CONFLICT':
      return 409;
    case 'INTERNAL_ERROR':
    default:
      return 500;
  }
}

export async function formulaCancelDraftHandler(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return {
      status: statusForError(validated.code),
      body: { ok: false, code: validated.code, message: validated.message },
    };
  }

  try {
    const result = await cancelDraftService(validated.data, deps);
    if (!result.ok) {
      return {
        status: statusForError(result.code),
        body: { ok: false, code: result.code, message: result.message },
      };
    }
    return { status: 200, body: { ok: true, data: result.data } };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      status: 500,
      body: { ok: false, code: 'INTERNAL_ERROR', message },
    };
  }
}

export function createInMemoryDeps(seed: FormulaRecord[] = []): HandlerDeps {
  const formulas = new Map<string, FormulaRecord>();
  for (const f of seed) {
    formulas.set(`${f.tenantId}:${f.formulaId}`, { ...f });
  }
  const idempotency = new Map<string, CancelDraftResponse>();

  const formulaRepo: FormulaRepo = {
    async findById(tenantId, formulaId) {
      const found = formulas.get(`${tenantId}:${formulaId}`);
      return found ? { ...found } : null;
    },
    async updateStatus(tenantId, formulaId, version, status, updatedAt) {
      const key = `${tenantId}:${formulaId}`;
      const current = formulas.get(key);
      if (!current) {
        throw new Error(`formula ${formulaId} not found during update`);
      }
      if (current.version !== version) {
        throw new Error(`optimistic lock failed for formula ${formulaId}`);
      }
      const next: FormulaRecord = { ...current, status, updatedAt };
      formulas.set(key, next);
      return { ...next };
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(tenantId, key) {
      const found = idempotency.get(`${tenantId}:${key}`);
      return found ? { ...found } : null;
    },
    async put(tenantId, key, value) {
      idempotency.set(`${tenantId}:${key}`, { ...value });
    },
  };

  return {
    formulaRepo,
    idempotencyRepo,
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
  };
}

export function newRequestId(): string {
  return randomUUID();
}
