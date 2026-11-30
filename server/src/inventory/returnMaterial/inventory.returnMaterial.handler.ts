import { randomUUID } from 'node:crypto';

export type ReturnMaterialStatus = 'RETURNED';

export interface ReturnMaterialRequest {
  tenantId: string;
  warehouseId: string;
  materialId: string;
  quantity: number;
  reason: string;
  idempotencyKey: string;
  operatorId: string;
}

export interface ReturnMaterialResponse {
  returnId: string;
  tenantId: string;
  warehouseId: string;
  materialId: string;
  quantity: number;
  reason: string;
  status: ReturnMaterialStatus;
  idempotencyKey: string;
  operatorId: string;
  createdAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_REQUEST'
  | 'INSUFFICIENT_STOCK'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface StockRecord {
  tenantId: string;
  warehouseId: string;
  materialId: string;
  available: number;
}

export interface ReturnRecord extends ReturnMaterialResponse {}

export interface InventoryRepo {
  getStock(tenantId: string, warehouseId: string, materialId: string): Promise<StockRecord | null>;
  decrementStock(tenantId: string, warehouseId: string, materialId: string, quantity: number): Promise<void>;
  findReturnByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ReturnRecord | null>;
  insertReturn(record: ReturnRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: InventoryRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ReturnMaterialRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  for (const field of ['tenantId', 'warehouseId', 'materialId', 'reason', 'idempotencyKey', 'operatorId'] as const) {
    if (!isNonEmptyString(raw[field])) {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'missing or invalid string fields',
        details: { fields: missing },
      },
    };
  }
  const quantity = raw['quantity'];
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'quantity must be a positive finite number',
        details: { quantity },
      },
    };
  }
  return {
    ok: true,
    data: {
      tenantId: (raw['tenantId'] as string).trim(),
      warehouseId: (raw['warehouseId'] as string).trim(),
      materialId: (raw['materialId'] as string).trim(),
      quantity,
      reason: (raw['reason'] as string).trim(),
      idempotencyKey: (raw['idempotencyKey'] as string).trim(),
      operatorId: (raw['operatorId'] as string).trim(),
    },
  };
}

export class ReturnMaterialService {
  private readonly repo: InventoryRepo;
  private readonly clock: Clock;
  private readonly idGenerator: IdGenerator;

  constructor(deps: HandlerDeps) {
    this.repo = deps.repo;
    this.clock = deps.clock ?? defaultClock;
    this.idGenerator = deps.idGenerator ?? defaultIdGenerator;
  }

  async returnMaterial(input: unknown): Promise<HandlerResult<ReturnMaterialResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.data;

    const existing = await this.repo.findReturnByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (existing) {
      return { ok: true, data: existing };
    }

    const stock = await this.repo.getStock(req.tenantId, req.warehouseId, req.materialId);
    if (!stock) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'stock record not found',
          details: { tenantId: req.tenantId, warehouseId: req.warehouseId, materialId: req.materialId },
        },
      };
    }
    if (stock.available < req.quantity) {
      return {
        ok: false,
        error: {
          code: 'INSUFFICIENT_STOCK',
          message: 'insufficient available stock for return',
          details: { available: stock.available, requested: req.quantity },
        },
      };
    }

    await this.repo.decrementStock(req.tenantId, req.warehouseId, req.materialId, req.quantity);

    const record: ReturnRecord = {
      returnId: this.idGenerator.next(),
      tenantId: req.tenantId,
      warehouseId: req.warehouseId,
      materialId: req.materialId,
      quantity: req.quantity,
      reason: req.reason,
      status: 'RETURNED',
      idempotencyKey: req.idempotencyKey,
      operatorId: req.operatorId,
      createdAt: this.clock.now().toISOString(),
    };
    await this.repo.insertReturn(record);
    return { ok: true, data: record };
  }
}

export function createReturnMaterialHandler(deps: HandlerDeps): (input: unknown) => Promise<HandlerResult<ReturnMaterialResponse>> {
  const service = new ReturnMaterialService(deps);
  return (input: unknown) => service.returnMaterial(input);
}

export const apiId = 'inventory.returnMaterial' as const;
