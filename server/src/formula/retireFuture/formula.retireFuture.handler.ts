import { randomUUID } from 'node:crypto';

export type FormulaStatus = 'draft' | 'active' | 'retired';

export interface FormulaRecord {
  formulaId: string;
  tenantId: string;
  name: string;
  version: number;
  status: FormulaStatus;
  effectiveFrom: string;
  retiredAt: string | null;
  updatedAt: string;
}

export interface RetireFutureRequest {
  tenantId: string;
  formulaId: string;
  /** 计划退役生效时间（ISO8601），必须晚于当前时间 */
  retireAt: string;
  reason?: string;
  /** 幂等键，重复提交返回同一结果 */
  idempotencyKey: string;
}

export interface RetireFutureResponse {
  formulaId: string;
  tenantId: string;
  status: FormulaStatus;
  retireAt: string;
  scheduled: boolean;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ServiceError {
  code: ErrorCode;
  message: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: ServiceError };

export interface FormulaRepo {
  findById(tenantId: string, formulaId: string): Promise<FormulaRecord | null>;
  save(record: FormulaRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<RetireFutureResponse | null>;
  put(key: string, value: RetireFutureResponse): Promise<void>;
}

export interface HandlerDeps {
  repo: FormulaRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
  newId?: () => string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function parseIsoDate(v: string): number | null {
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

function validate(input: RetireFutureRequest): ServiceError | null {
  if (input == null || typeof input !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  if (!isNonEmptyString(input.tenantId)) {
    return { code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(input.formulaId)) {
    return { code: 'INVALID_ARGUMENT', message: 'formulaId is required' };
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!isNonEmptyString(input.retireAt)) {
    return { code: 'INVALID_ARGUMENT', message: 'retireAt is required' };
  }
  if (parseIsoDate(input.retireAt) === null) {
    return { code: 'INVALID_ARGUMENT', message: 'retireAt must be a valid ISO8601 timestamp' };
  }
  if (input.reason !== undefined && typeof input.reason !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'reason must be a string' };
  }
  return null;
}

export async function retireFuture(
  deps: HandlerDeps,
  input: RetireFutureRequest,
): Promise<Result<RetireFutureResponse>> {
  const invalid = validate(input);
  if (invalid !== null) {
    return { ok: false, error: invalid };
  }

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  const idemKey = `${input.tenantId}:${input.formulaId}:${input.idempotencyKey}`;

  try {
    const cached = await deps.idempotency.get(idemKey);
    if (cached !== null) {
      return { ok: true, value: cached };
    }

    const record = await deps.repo.findById(input.tenantId, input.formulaId);
    if (record === null) {
      return { ok: false, error: { code: 'NOT_FOUND', message: 'formula not found' } };
    }
    if (record.status === 'retired') {
      return { ok: false, error: { code: 'CONFLICT', message: 'formula already retired' } };
    }

    const nowMs = now().getTime();
    const retireMs = parseIsoDate(input.retireAt);
    if (retireMs === null) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'retireAt must be a valid ISO8601 timestamp' } };
    }
    if (retireMs <= nowMs) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'retireAt must be in the future' },
      };
    }

    const updatedAt = new Date(nowMs).toISOString();
    const updated: FormulaRecord = {
      ...record,
      status: 'retired',
      retiredAt: input.retireAt,
      updatedAt,
    };
    await deps.repo.save(updated);

    const response: RetireFutureResponse = {
      formulaId: updated.formulaId,
      tenantId: updated.tenantId,
      status: updated.status,
      retireAt: input.retireAt,
      scheduled: true,
      updatedAt: updated.updatedAt,
    };
    await deps.idempotency.put(idemKey, response);
    void newId;
    return { ok: true, value: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export function createInMemoryDeps(seed: FormulaRecord[] = []): HandlerDeps {
  const store = new Map<string, FormulaRecord>();
  for (const r of seed) {
    store.set(`${r.tenantId}:${r.formulaId}`, r);
  }
  const idem = new Map<string, RetireFutureResponse>();
  return {
    repo: {
      async findById(tenantId: string, formulaId: string): Promise<FormulaRecord | null> {
        return store.get(`${tenantId}:${formulaId}`) ?? null;
      },
      async save(record: FormulaRecord): Promise<void> {
        store.set(`${record.tenantId}:${record.formulaId}`, record);
      },
    },
    idempotency: {
      async get(key: string): Promise<RetireFutureResponse | null> {
        return idem.get(key) ?? null;
      },
      async put(key: string, value: RetireFutureResponse): Promise<void> {
        idem.set(key, value);
      },
    },
  };
}
