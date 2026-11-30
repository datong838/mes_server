import { randomUUID } from 'node:crypto';

export interface MoveLocationRequest {
  tenantId: string;
  warehouseId: string;
  itemId: string;
  fromLocationId: string;
  toLocationId: string;
  quantity: number;
  reason?: string;
  idempotencyKey?: string;
}

export interface MoveLocationResult {
  movementId: string;
  tenantId: string;
  warehouseId: string;
  itemId: string;
  fromLocationId: string;
  toLocationId: string;
  quantity: number;
  reason: string | null;
  status: 'applied';
  createdAt: string;
}

export type HandlerErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'INSUFFICIENT_STOCK'
  | 'CONFLICT';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface StockRecord {
  tenantId: string;
  warehouseId: string;
  itemId: string;
  locationId: string;
  quantity: number;
}

export interface MovementRecord {
  movementId: string;
  tenantId: string;
  warehouseId: string;
  itemId: string;
  fromLocationId: string;
  toLocationId: string;
  quantity: number;
  reason: string | null;
  status: 'applied';
  createdAt: string;
  idempotencyKey: string | null;
}

export interface InventoryRepo {
  getStock(
    tenantId: string,
    warehouseId: string,
    itemId: string,
    locationId: string,
  ): Promise<StockRecord | null>;
  upsertStock(record: StockRecord): Promise<void>;
  findMovementByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<MovementRecord | null>;
  insertMovement(record: MovementRecord): Promise<void>;
}

export interface HandlerDeps {
  repo: InventoryRepo;
  newId?: () => string;
  now?: () => Date;
}

function isMoldError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(
  input: unknown,
): HandlerResult<MoveLocationRequest> | MoveLocationRequest {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'tenantId is required' },
    };
  }
  if (!isNonEmptyString(raw.warehouseId)) {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'warehouseId is required' },
    };
  }
  if (!isNonEmptyString(raw.itemId)) {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'itemId is required' },
    };
  }
  if (!isNonEmptyString(raw.fromLocationId)) {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'fromLocationId is required' },
    };
  }
  if (!isNonEmptyString(raw.toLocationId)) {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'toLocationId is required' },
    };
  }
  if (raw.fromLocationId === raw.toLocationId) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: 'fromLocationId and toLocationId must differ',
      },
    };
  }
  if (typeof raw.quantity !== 'number' || !Number.isFinite(raw.quantity) || raw.quantity <= 0) {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'quantity must be a positive number' },
    };
  }
  if (raw.reason !== undefined && raw.reason !== null && typeof raw.reason !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'reason must be a string when provided' },
    };
  }
  if (
    raw.idempotencyKey !== undefined &&
    raw.idempotencyKey !== null &&
    !isNonEmptyString(raw.idempotencyKey)
  ) {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'idempotencyKey must be a non-empty string' },
    };
  }

  const reason =
    typeof raw.reason === 'string' && raw.reason.trim().length > 0 ? raw.reason : undefined;
  const idempotencyKey =
    typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim().length > 0
      ? raw.idempotencyKey
      : undefined;

  return {
    tenantId: raw.tenantId,
    warehouseId: raw.warehouseId,
    itemId: raw.itemId,
    fromLocationId: raw.fromLocationId,
    toLocationId: raw.toLocationId,
    quantity: raw.quantity,
    reason,
    idempotencyKey,
  };
}

function toResult(record: MovementRecord): MoveLocationResult {
  return {
    movementId: record.movementId,
    tenantId: record.tenantId,
    warehouseId: record.warehouseId,
    itemId: record.itemId,
    fromLocationId: record.fromLocationId,
    toLocationId: record.toLocationId,
    quantity: record.quantity,
    reason: record.reason,
    status: record.status,
    createdAt: record.createdAt,
  };
}

export async function moveLocation(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<MoveLocationResult>> {
  const validated = validate(input);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as HandlerResult<MoveLocationResult>;
  }
  const req = validated as MoveLocationRequest;

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  if (req.idempotencyKey !== undefined) {
    const existing = await deps.repo.findMovementByIdempotencyKey(
      req.tenantId,
      req.idempotencyKey,
    );
    if (existing !== null) {
      return { ok: true, data: toResult(existing) };
    }
  }

  const source = await deps.repo.getStock(
    req.tenantId,
    req.warehouseId,
    req.itemId,
    req.fromLocationId,
  );
  if (source === null) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'source stock record not found',
        details: { locationId: req.fromLocationId },
      },
    };
  }
  if (source.quantity < req.quantity) {
    return {
      ok: false,
      error: {
        code: 'INSUFFICIENT_STOCK',
        message: 'insufficient stock at source location',
        details: { available: source.quantity, requested: req.quantity },
      },
    };
  }

  const target = await deps.repo.getStock(
    req.tenantId,
    req.warehouseId,
    req.itemId,
    req.toLocationId,
  );

  await deps.repo.upsertStock({
    tenantId: req.tenantId,
    warehouseId: req.warehouseId,
    itemId: req.itemId,
    locationId: req.fromLocationId,
    quantity: source.quantity - req.quantity,
  });

  await deps.repo.upsertStock({
    tenantId: req.tenantId,
    warehouseId: req.warehouseId,
    itemId: req.itemId,
    locationId: req.toLocationId,
    quantity: (target === null ? 0 : target.quantity) + req.quantity,
  });

  const record: MovementRecord = {
    movementId: newId(),
    tenantId: req.tenantId,
    warehouseId: req.warehouseId,
    itemId: req.itemId,
    fromLocationId: req.fromLocationId,
    toLocationId: req.toLocationId,
    quantity: req.quantity,
    reason: req.reason ?? null,
    status: 'applied',
    createdAt: now().toISOString(),
    idempotencyKey: req.idempotencyKey ?? null,
  };

  await deps.repo.insertMovement(record);

  return { ok: true, data: toResult(record) };
}

export { isMoldError };
