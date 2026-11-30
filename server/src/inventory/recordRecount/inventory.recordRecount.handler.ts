import { randomUUID } from 'node:crypto';

export type RecountLineInput = {
  sku: string;
  countedQty: number;
  location?: string;
};

export type RecordRecountRequest = {
  recountId: string;
  warehouseId: string;
  lines: RecountLineInput[];
  operatorId: string;
  idempotencyKey: string;
  note?: string;
};

export type RecountLineResult = {
  sku: string;
  location: string;
  countedQty: number;
  systemQty: number;
  variance: number;
};

export type RecordRecountResponse = {
  recountId: string;
  warehouseId: string;
  status: 'RECORDED';
  lines: RecountLineResult[];
  totalVariance: number;
  recordedAt: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_SUBMISSION'
  | 'WAREHOUSE_NOT_FOUND'
  | 'SKU_NOT_FOUND';

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ErrorCode; message: string };

export interface InventoryRepo {
  warehouseExists(warehouseId: string): Promise<boolean>;
  getSystemQty(warehouseId: string, sku: string, location: string): Promise<number | null>;
  findRecountByIdempotencyKey(idempotencyKey: string): Promise<RecordRecountResponse | null>;
  saveRecount(
    idempotencyKey: string,
    response: RecordRecountResponse,
  ): Promise<void>;
}

export class InMemoryInventoryRepo implements InventoryRepo {
  private readonly warehouses = new Map<string, Set<string>>();
  private readonly stock = new Map<string, number>();
  private readonly recounts = new Map<string, RecordRecountResponse>();

  addWarehouse(warehouseId: string, skus: string[]): void {
    this.warehouses.set(warehouseId, new Set(skus));
  }

  setSystemQty(warehouseId: string, sku: string, location: string, qty: number): void {
    this.stock.set(this.stockKey(warehouseId, sku, location), qty);
  }

  async warehouseExists(warehouseId: string): Promise<boolean> {
    return this.warehouses.has(warehouseId);
  }

  async getSystemQty(
    warehouseId: string,
    sku: string,
    location: string,
  ): Promise<number | null> {
    const skus = this.warehouses.get(warehouseId);
    if (!skus || !skus.has(sku)) {
      return null;
    }
    const qty = this.stock.get(this.stockKey(warehouseId, sku, location));
    return qty === undefined ? 0 : qty;
  }

  async findRecountByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<RecordRecountResponse | null> {
    return this.recounts.get(idempotencyKey) ?? null;
  }

  async saveRecount(
    idempotencyKey: string,
    response: RecordRecountResponse,
  ): Promise<void> {
    this.recounts.set(idempotencyKey, response);
  }

  private stockKey(warehouseId: string, sku: string, location: string): string {
    return `${warehouseId}::${sku}::${location}`;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateRequest(input: unknown): HandlerResult<RecordRecountRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.recountId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'recountId is required' };
  }
  if (!isNonEmptyString(raw.warehouseId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'warehouseId is required' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!Array.isArray(raw.lines) || raw.lines.length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'lines must be a non-empty array' };
  }

  const lines: RecountLineInput[] = [];
  for (let i = 0; i < raw.lines.length; i += 1) {
    const line = raw.lines[i] as unknown;
    if (typeof line !== 'object' || line === null) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}] must be an object` };
    }
    const l = line as Record<string, unknown>;
    if (!isNonEmptyString(l.sku)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].sku is required` };
    }
    if (!isFiniteNumber(l.countedQty) || l.countedQty < 0) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: `lines[${i}].countedQty must be a non-negative number`,
      };
    }
    if (l.location !== undefined && !isNonEmptyString(l.location)) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: `lines[${i}].location must be a non-empty string when provided`,
      };
    }
    lines.push({
      sku: l.sku,
      countedQty: l.countedQty,
      location: isNonEmptyString(l.location) ? l.location : 'DEFAULT',
    });
  }

  if (raw.note !== undefined && typeof raw.note !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'note must be a string when provided' };
  }

  return {
    ok: true,
    data: {
      recountId: raw.recountId,
      warehouseId: raw.warehouseId,
      operatorId: raw.operatorId,
      idempotencyKey: raw.idempotencyKey,
      lines,
      note: typeof raw.note === 'string' ? raw.note : undefined,
    },
  };
}

export class RecordRecountService {
  constructor(private readonly repo: InventoryRepo) {}

  async execute(input: unknown): Promise<HandlerResult<RecordRecountResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.data;

    const existing = await this.repo.findRecountByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      return { ok: true, data: existing };
    }

    const warehouseOk = await this.repo.warehouseExists(req.warehouseId);
    if (!warehouseOk) {
      return {
        ok: false,
        code: 'WAREHOUSE_NOT_FOUND',
        message: `warehouse ${req.warehouseId} not found`,
      };
    }

    const results: RecountLineResult[] = [];
    let totalVariance = 0;
    for (const line of req.lines) {
      const location = line.location ?? 'DEFAULT';
      const systemQty = await this.repo.getSystemQty(req.warehouseId, line.sku, location);
      if (systemQty === null) {
        return {
          ok: false,
          code: 'SKU_NOT_FOUND',
          message: `sku ${line.sku} not found in warehouse ${req.warehouseId}`,
        };
      }
      const variance = line.countedQty - systemQty;
      totalVariance += variance;
      results.push({
        sku: line.sku,
        location,
        countedQty: line.countedQty,
        systemQty,
        variance,
      });
    }

    const response: RecordRecountResponse = {
      recountId: req.recountId,
      warehouseId: req.warehouseId,
      status: 'RECORDED',
      lines: results,
      totalVariance,
      recordedAt: new Date().toISOString(),
    };

    await this.repo.saveRecount(req.idempotencyKey, response);
    return { ok: true, data: response };
  }
}

export function createRecordRecountHandler(repo: InventoryRepo) {
  const service = new RecordRecountService(repo);
  return async function handler(input: unknown): Promise<HandlerResult<RecordRecountResponse>> {
    return service.execute(input);
  };
}

export function newRecountId(): string {
  return randomUUID();
}
