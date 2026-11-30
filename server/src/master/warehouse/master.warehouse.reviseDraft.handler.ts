import { randomUUID } from 'node:crypto';

/**
 * master.warehouse.reviseDraft
 *
 * 修订仓库草稿：在 createDraft 产出的草稿基础上做局部字段修订。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 错误码：
 *   INVALID_ARGUMENT  入参非法
 *   NOT_FOUND         草稿不存在
 *   CONFLICT          版本冲突（乐观锁）
 *   IDEMPOTENT_REPLAY 幂等重放（同 key 同 payload，返回首次结果）
 *   IDEMPOTENCY_MISMATCH 同 key 不同 payload
 */

export type WarehouseStatus = 'draft' | 'active' | 'disabled';

export interface WarehouseDraft {
  id: string;
  code: string;
  name: string;
  address: string | null;
  status: WarehouseStatus;
  version: number;
  updatedAt: string;
}

export interface ReviseDraftPatch {
  name?: string;
  address?: string | null;
  status?: WarehouseStatus;
}

export interface ReviseDraftRequest {
  idempotencyKey: string;
  warehouseId: string;
  expectedVersion: number;
  patch: ReviseDraftPatch;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revised' | 'replayed';
  warehouse: WarehouseDraft;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENT_REPLAY'
  | 'IDEMPOTENCY_MISMATCH'
  | 'INTERNAL';

export interface HandlerError {
  ok: false;
  code: HandlerErrorCode;
  message: string;
}

export interface HandlerOk {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerOk | HandlerError;

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
}

/* ------------------------------------------------------------------ repo */

export interface WarehouseRepo {
  findById(id: string): Promise<WarehouseDraft | null>;
  update(id: string, expectedVersion: number, patch: ReviseDraftPatch, now: string): Promise<WarehouseDraft | null>;
}

export interface IdempotencyRecord {
  key: string;
  fingerprint: string;
  response: ReviseDraftResponse;
}

export interface IdempotencyStore {
  get(key: string): Promise<IdempotencyRecord | null>;
  put(record: IdempotencyRecord): Promise<void>;
}

export function createInMemoryWarehouseRepo(seed: WarehouseDraft[] = []): WarehouseRepo {
  const rows = new Map<string, WarehouseDraft>();
  for (const row of seed) {
    rows.set(row.id, { ...row });
  }
  return {
    async findById(id: string): Promise<WarehouseDraft | null> {
      const row = rows.get(id);
      return row ? { ...row } : null;
    },
    async update(
      id: string,
      expectedVersion: number,
      patch: ReviseDraftPatch,
      now: string,
    ): Promise<WarehouseDraft | null> {
      const row = rows.get(id);
      if (!row) return null;
      if (row.version !== expectedVersion) return null;
      const next: WarehouseDraft = {
        ...row,
        name: patch.name !== undefined ? patch.name : row.name,
        address: patch.address !== undefined ? patch.address : row.address,
        status: patch.status !== undefined ? patch.status : row.status,
        version: row.version + 1,
        updatedAt: now,
      };
      rows.set(id, next);
      return { ...next };
    },
  };
}

export function createInMemoryIdempotencyStore(): IdempotencyStore {
  const records = new Map<string, IdempotencyRecord>();
  return {
    async get(key: string): Promise<IdempotencyRecord | null> {
      const rec = records.get(key);
      return rec ? { ...rec } : null;
    },
    async put(record: IdempotencyRecord): Promise<void> {
      records.set(record.key, { ...record });
    },
  };
}

/* --------------------------------------------------------------- service */

export interface ReviseDraftDeps {
  repo: WarehouseRepo;
  idempotency: IdempotencyStore;
  newId?: () => string;
  now?: () => string;
}

function fingerprintOf(req: ReviseDraftRequest): string {
  const patch = req.patch;
  const normalized = {
    warehouseId: req.warehouseId,
    expectedVersion: req.expectedVersion,
    name: patch.name ?? null,
    address: patch.address === undefined ? null : patch.address,
    status: patch.status ?? null,
  };
  return JSON.stringify(normalized);
}

const STATUS_SET: ReadonlySet<string> = new Set(['draft', 'active', 'disabled']);

function validateRequest(input: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (input == null || typeof input !== 'object') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  const idempotencyKey = raw['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }

  const warehouseId = raw['warehouseId'];
  if (typeof warehouseId !== 'string' || warehouseId.trim().length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'warehouseId is required' };
  }

  const expectedVersion = raw['expectedVersion'];
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a non-negative integer' };
  }

  const rawPatch = raw['patch'];
  if (rawPatch == null || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }
  const patchObj = rawPatch as Record<string, unknown>;
  const patch: ReviseDraftPatch = {};

  if ('name' in patchObj) {
    const name = patchObj['name'];
    if (typeof name !== 'string' || name.trim().length === 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.name must be a non-empty string' };
    }
    patch.name = name;
  }

  if ('address' in patchObj) {
    const address = patchObj['address'];
    if (address !== null && typeof address !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.address must be a string or null' };
    }
    patch.address = address;
  }

  if ('status' in patchObj) {
    const status = patchObj['status'];
    if (typeof status !== 'string' || !STATUS_SET.has(status)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.status must be draft|active|disabled' };
    }
    patch.status = status as WarehouseStatus;
  }

  if (patch.name === undefined && patch.address === undefined && patch.status === undefined) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' };
  }

  return {
    ok: true,
    value: {
      idempotencyKey,
      warehouseId,
      expectedVersion,
      patch,
    },
  };
}

export async function reviseDraftService(
  req: ReviseDraftRequest,
  deps: ReviseDraftDeps,
): Promise<HandlerResult> {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date().toISOString());
  const fingerprint = fingerprintOf(req);

  const existing = await deps.idempotency.get(req.idempotencyKey);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      return {
        ok: false,
        code: 'IDEMPOTENCY_MISMATCH',
        message: 'idempotencyKey reused with different payload',
      };
    }
    return {
      ok: true,
      data: {
        ...existing.response,
        receiptId: newId(),
        resultKind: 'replayed',
      },
    };
  }

  const current = await deps.repo.findById(req.warehouseId);
  if (!current) {
    return { ok: false, code: 'NOT_FOUND', message: 'warehouse draft not found' };
  }
  if (current.version !== req.expectedVersion) {
    return {
      ok: false,
      code: 'CONFLICT',
      message: `version conflict: expected ${req.expectedVersion}, actual ${current.version}`,
    };
  }

  const updated = await deps.repo.update(req.warehouseId, req.expectedVersion, req.patch, now());
  if (!updated) {
    return { ok: false, code: 'CONFLICT', message: 'concurrent modification detected' };
  }

  const response: ReviseDraftResponse = {
    receiptId: newId(),
    idempotencyKey: req.idempotencyKey,
    resultKind: 'revised',
    warehouse: updated,
  };

  await deps.idempotency.put({
    key: req.idempotencyKey,
    fingerprint,
    response,
  });

  return { ok: true, data: response };
}

/* --------------------------------------------------------------- handler */

export type ReviseDraftHandler = (req: unknown) => Promise<HandlerResult>;

export function createReviseDraftHandler(deps: ReviseDraftDeps): ReviseDraftHandler {
  return async (req: unknown): Promise<HandlerResult> => {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await reviseDraftService(validated.value, deps);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, code: 'INTERNAL', message };
    }
  };
}

export const handler: ReviseDraftHandler = createReviseDraftHandler({
  repo: createInMemoryWarehouseRepo(),
  idempotency: createInMemoryIdempotencyStore(),
});
