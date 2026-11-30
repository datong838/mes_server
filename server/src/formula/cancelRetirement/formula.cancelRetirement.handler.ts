import { randomUUID } from 'node:crypto';

export type FormulaStatus = 'DRAFT' | 'ACTIVE' | 'RETIRED';

export interface FormulaRecord {
  formulaId: string;
  tenantId: string;
  status: FormulaStatus;
  retiredAt: string | null;
  retirementReason: string | null;
  updatedAt: string;
  version: number;
}

export interface CancelRetirementRequest {
  tenantId: string;
  formulaId: string;
  operatorId: string;
  reason?: string;
  idempotencyKey: string;
}

export interface CancelRetirementResponse {
  formulaId: string;
  tenantId: string;
  status: FormulaStatus;
  retiredAt: string | null;
  retirementReason: string | null;
  updatedAt: string;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

export interface FormulaRepo {
  findById(tenantId: string, formulaId: string): Promise<FormulaRecord | null>;
  update(record: FormulaRecord): Promise<FormulaRecord>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<CancelRetirementResponse | null>;
  put(tenantId: string, key: string, response: CancelRetirementResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  formulaRepo: FormulaRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FORMULA_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OPERATOR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const MAX_REASON_LENGTH = 512;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): Result<CancelRetirementRequest> {
  if (!isPlainObject(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const { tenantId, formulaId, operatorId, reason, idempotencyKey } = input;
  if (typeof tenantId !== 'string' || !TENANT_ID_RE.test(tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid', details: { field: 'tenantId' } } };
  }
  if (typeof formulaId !== 'string' || !FORMULA_ID_RE.test(formulaId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'formulaId is invalid', details: { field: 'formulaId' } } };
  }
  if (typeof operatorId !== 'string' || !OPERATOR_ID_RE.test(operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is invalid', details: { field: 'operatorId' } } };
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid', details: { field: 'idempotencyKey' } } };
  }
  if (reason !== undefined) {
    if (typeof reason !== 'string' || reason.length > MAX_REASON_LENGTH) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'reason is invalid', details: { field: 'reason' } } };
    }
  }
  const normalized: CancelRetirementRequest = {
    tenantId,
    formulaId,
    operatorId,
    idempotencyKey,
  };
  if (typeof reason === 'string') {
    normalized.reason = reason;
  }
  return { ok: true, value: normalized };
}

function toResponse(record: FormulaRecord, idempotentReplay: boolean): CancelRetirementResponse {
  return {
    formulaId: record.formulaId,
    tenantId: record.tenantId,
    status: record.status,
    retiredAt: record.retiredAt,
    retirementReason: record.retirementReason,
    updatedAt: record.updatedAt,
    version: record.version,
    idempotentReplay,
  };
}

export async function cancelRetirement(
  deps: HandlerDeps,
  rawInput: unknown,
): Promise<Result<CancelRetirementResponse>> {
  const validated = validateRequest(rawInput);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  const replay = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (replay !== null) {
    if (replay.formulaId !== req.formulaId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for another formula',
          details: { formulaId: replay.formulaId },
        },
      };
    }
    return { ok: true, value: { ...replay, idempotentReplay: true } };
  }

  const existing = await deps.formulaRepo.findById(req.tenantId, req.formulaId);
  if (existing === null) {
    return {
      ok: false,
      error: { code: 'NOT_FOUND', message: 'formula not found', details: { formulaId: req.formulaId } },
    };
  }
  if (existing.status !== 'RETIRED') {
    return {
      ok: false,
      error: {
        code: 'CONFLICT_STATE',
        message: 'formula is not in RETIRED state',
        details: { status: existing.status },
      },
    };
  }

  const nowIso = deps.clock.now().toISOString();
  const updated: FormulaRecord = {
    ...existing,
    status: 'ACTIVE',
    retiredAt: null,
    retirementReason: null,
    updatedAt: nowIso,
    version: existing.version + 1,
  };
  const persisted = await deps.formulaRepo.update(updated);
  const response = toResponse(persisted, false);
  await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, response);
  return { ok: true, value: response };
}

export interface InMemoryStore {
  formulas: Map<string, FormulaRecord>;
  idempotency: Map<string, CancelRetirementResponse>;
}

export function createInMemoryDeps(seed: FormulaRecord[] = []): HandlerDeps & { store: InMemoryStore } {
  const store: InMemoryStore = {
    formulas: new Map<string, FormulaRecord>(),
    idempotency: new Map<string, CancelRetirementResponse>(),
  };
  for (const record of seed) {
    store.formulas.set(`${record.tenantId}::${record.formulaId}`, { ...record });
  }
  const formulaRepo: FormulaRepo = {
    async findById(tenantId, formulaId) {
      const found = store.formulas.get(`${tenantId}::${formulaId}`);
      return found ? { ...found } : null;
    },
    async update(record) {
      store.formulas.set(`${record.tenantId}::${record.formulaId}`, { ...record });
      return { ...record };
    },
  };
  const idempotencyRepo: IdempotencyRepo = {
    async get(tenantId, key) {
      const found = store.idempotency.get(`${tenantId}::${key}`);
      return found ? { ...found } : null;
    },
    async put(tenantId, key, response) {
      store.idempotency.set(`${tenantId}::${key}`, { ...response });
    },
  };
  const clock: Clock = { now: () => new Date() };
  return { formulaRepo, idempotencyRepo, clock, store };
}

export function newIdempotencyKey(): string {
  return `idem-${randomUUID()}`;
}
