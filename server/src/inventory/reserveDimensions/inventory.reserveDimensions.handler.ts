import { randomUUID } from 'node:crypto';

export type DimensionKey = 'warehouse' | 'location' | 'lot' | 'sku';

export interface ReserveDimensionInput {
  sku: string;
  warehouseId: string;
  locationId?: string;
  lotNo?: string;
  quantity: number;
  dimensions?: Partial<Record<DimensionKey, string>>;
  requestId?: string;
}

export interface ReserveDimensionRecord {
  reservationId: string;
  sku: string;
  warehouseId: string;
  locationId: string | null;
  lotNo: string | null;
  quantity: number;
  dimensions: Record<DimensionKey, string | null>;
  status: 'RESERVED';
  createdAt: string;
}

export interface ReserveDimensionResult {
  ok: true;
  code: 'OK' | 'IDEMPOTENT_REPLAY';
  data: ReserveDimensionRecord;
}

export interface ReserveDimensionError {
  ok: false;
  code:
    | 'INVALID_ARGUMENT'
    | 'INVALID_QUANTITY'
    | 'IDEMPOTENCY_CONFLICT'
    | 'INSUFFICIENT_STOCK';
  message: string;
  details?: Record<string, unknown>;
}

export type ReserveDimensionResponse = ReserveDimensionResult | ReserveDimensionError;

export interface InventoryRepo {
  findByIdempotencyKey(key: string): Promise<ReserveDimensionRecord | null>;
  getAvailableStock(sku: string, warehouseId: string): Promise<number>;
  insertReservation(record: ReserveDimensionRecord, idempotencyKey: string): Promise<void>;
}

export interface InventoryService {
  reserve(input: ReserveDimensionInput): Promise<ReserveDimensionResponse>;
}

const DIMENSION_KEYS: readonly DimensionKey[] = ['warehouse', 'location', 'lot', 'sku'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeDimensions(
  input: ReserveDimensionInput,
): Record<DimensionKey, string | null> {
  const raw = input.dimensions ?? {};
  return {
    warehouse: isNonEmptyString(raw.warehouse) ? raw.warehouse.trim() : input.warehouseId.trim(),
    location: isNonEmptyString(raw.location)
      ? raw.location.trim()
      : isNonEmptyString(input.locationId)
        ? input.locationId.trim()
        : null,
    lot: isNonEmptyString(raw.lot)
      ? raw.lot.trim()
      : isNonEmptyString(input.lotNo)
        ? input.lotNo.trim()
        : null,
    sku: isNonEmptyString(raw.sku) ? raw.sku.trim() : input.sku.trim(),
  };
}

function buildIdempotencyKey(input: ReserveDimensionInput): string {
  if (isNonEmptyString(input.requestId)) {
    return `req:${input.requestId.trim()}`;
  }
  const dims = normalizeDimensions(input);
  return [
    'nat',
    dims.sku,
    dims.warehouse,
    dims.location ?? '-',
    dims.lot ?? '-',
    String(input.quantity),
  ].join('|');
}

export function validateReserveDimensionInput(payload: unknown):
  | { ok: true; value: ReserveDimensionInput }
  | ReserveDimensionError {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'payload must be an object' };
  }
  const p = payload as Record<string, unknown>;
  if (!isNonEmptyString(p.sku)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'sku is required' };
  }
  if (!isNonEmptyString(p.warehouseId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'warehouseId is required' };
  }
  if (p.locationId !== undefined && !isNonEmptyString(p.locationId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'locationId must be a non-empty string' };
  }
  if (p.lotNo !== undefined && !isNonEmptyString(p.lotNo)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'lotNo must be a non-empty string' };
  }
  if (p.requestId !== undefined && !isNonEmptyString(p.requestId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string' };
  }
  if (typeof p.quantity !== 'number' || !Number.isFinite(p.quantity) || !Number.isInteger(p.quantity)) {
    return { ok: false, code: 'INVALID_QUANTITY', message: 'quantity must be an integer' };
  }
  if (p.quantity <= 0) {
    return { ok: false, code: 'INVALID_QUANTITY', message: 'quantity must be greater than 0' };
  }
  if (p.dimensions !== undefined) {
    if (typeof p.dimensions !== 'object' || p.dimensions === null || Array.isArray(p.dimensions)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'dimensions must be an object' };
    }
    const dims = p.dimensions as Record<string, unknown>;
    for (const key of Object.keys(dims)) {
      if (!DIMENSION_KEYS.includes(key as DimensionKey)) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          message: `unknown dimension key: ${key}`,
          details: { allowed: DIMENSION_KEYS },
        };
      }
      if (!isNonEmptyString(dims[key])) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          message: `dimension ${key} must be a non-empty string`,
        };
      }
    }
  }
  return {
    ok: true,
    value: {
      sku: (p.sku as string).trim(),
      warehouseId: (p.warehouseId as string).trim(),
      locationId: isNonEmptyString(p.locationId) ? p.locationId.trim() : undefined,
      lotNo: isNonEmptyString(p.lotNo) ? p.lotNo.trim() : undefined,
      quantity: p.quantity,
      dimensions: p.dimensions as Partial<Record<DimensionKey, string>> | undefined,
      requestId: isNonEmptyString(p.requestId) ? p.requestId.trim() : undefined,
    },
  };
}

export function createInventoryService(repo: InventoryRepo): InventoryService {
  return {
    async reserve(input: ReserveDimensionInput): Promise<ReserveDimensionResponse> {
      const idempotencyKey = buildIdempotencyKey(input);
      const existing = await repo.findByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (
          existing.sku !== input.sku.trim() ||
          existing.warehouseId !== input.warehouseId.trim() ||
          existing.quantity !== input.quantity
        ) {
          return {
            ok: false,
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotency key reused with different payload',
            details: { idempotencyKey },
          };
        }
        return { ok: true, code: 'IDEMPOTENT_REPLAY', data: existing };
      }

      const available = await repo.getAvailableStock(input.sku.trim(), input.warehouseId.trim());
      if (available < input.quantity) {
        return {
          ok: false,
          code: 'INSUFFICIENT_STOCK',
          message: 'insufficient available stock',
          details: { available, requested: input.quantity },
        };
      }

      const record: ReserveDimensionRecord = {
        reservationId: randomUUID(),
        sku: input.sku.trim(),
        warehouseId: input.warehouseId.trim(),
        locationId: isNonEmptyString(input.locationId) ? input.locationId.trim() : null,
        lotNo: isNonEmptyString(input.lotNo) ? input.lotNo.trim() : null,
        quantity: input.quantity,
        dimensions: normalizeDimensions(input),
        status: 'RESERVED',
        createdAt: new Date().toISOString(),
      };
      await repo.insertReservation(record, idempotencyKey);
      return { ok: true, code: 'OK', data: record };
    },
  };
}

export interface HandlerDeps {
  service: InventoryService;
}

export async function inventoryReserveDimensionsHandler(
  payload: unknown,
  deps: HandlerDeps,
): Promise<ReserveDimensionResponse> {
  const validated = validateReserveDimensionInput(payload);
  if (!validated.ok) {
    return validated;
  }
  return deps.service.reserve(validated.value);
}

export function createInMemoryInventoryRepo(initialStock: Record<string, number> = {}): InventoryRepo {
  const stock = new Map<string, number>(Object.entries(initialStock));
  const reservations = new Map<string, ReserveDimensionRecord>();
  const stockKey = (sku: string, warehouseId: string): string => `${sku}::${warehouseId}`;
  return {
    async findByIdempotencyKey(key: string): Promise<ReserveDimensionRecord | null> {
      return reservations.get(key) ?? null;
    },
    async getAvailableStock(sku: string, warehouseId: string): Promise<number> {
      return stock.get(stockKey(sku, warehouseId)) ?? 0;
    },
    async insertReservation(record: ReserveDimensionRecord, idempotencyKey: string): Promise<void> {
      if (reservations.has(idempotencyKey)) {
        throw new Error(`duplicate idempotency key: ${idempotencyKey}`);
      }
      reservations.set(idempotencyKey, record);
      const key = stockKey(record.sku, record.warehouseId);
      const current = stock.get(key) ?? 0;
      stock.set(key, current - record.quantity);
    },
  };
}
