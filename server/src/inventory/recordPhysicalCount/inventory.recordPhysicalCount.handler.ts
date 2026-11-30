import { randomUUID } from 'node:crypto';

export type InventoryErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENT_REPLAY';

export interface InventoryError {
  code: InventoryErrorCode;
  message: string;
}

export interface PhysicalCountLineInput {
  skuId: string;
  countedQty: number;
  locationId?: string;
}

export interface RecordPhysicalCountRequest {
  tenantId: string;
  warehouseId: string;
  countId: string;
  idempotencyKey: string;
  lines: PhysicalCountLineInput[];
  countedBy: string;
  countedAt?: string;
}

export interface PhysicalCountLineRecord {
  lineId: string;
  skuId: string;
  locationId: string;
  countedQty: number;
  systemQty: number;
  varianceQty: number;
}

export interface RecordPhysicalCountResponse {
  countId: string;
  tenantId: string;
  warehouseId: string;
  status: 'RECORDED';
  lines: PhysicalCountLineRecord[];
  totalVarianceQty: number;
  recordedAt: string;
  idempotentReplay: boolean;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: InventoryError };

export interface StockSnapshot {
  skuId: string;
  locationId: string;
  onHandQty: number;
}

export interface PhysicalCountRepo {
  findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<RecordPhysicalCountResponse | null>;
  getStockSnapshot(
    tenantId: string,
    warehouseId: string,
    skuId: string,
    locationId: string,
  ): Promise<StockSnapshot | null>;
  savePhysicalCount(
    tenantId: string,
    idempotencyKey: string,
    result: RecordPhysicalCountResponse,
  ): Promise<void>;
}

export interface HandlerDeps {
  repo: PhysicalCountRepo;
  newId?: () => string;
  now?: () => Date;
}

const DEFAULT_LOCATION = 'DEFAULT';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function fail(code: InventoryErrorCode, message: string): HandlerResult<never> {
  return { ok: false, error: { code, message } };
}

function validateRequest(
  req: RecordPhysicalCountRequest,
): InventoryError | null {
  if (req == null || typeof req !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body is required' };
  }
  if (!isNonEmptyString(req.tenantId)) {
    return { code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(req.warehouseId)) {
    return { code: 'INVALID_ARGUMENT', message: 'warehouseId is required' };
  }
  if (!isNonEmptyString(req.countId)) {
    return { code: 'INVALID_ARGUMENT', message: 'countId is required' };
  }
  if (!isNonEmptyString(req.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!isNonEmptyString(req.countedBy)) {
    return { code: 'INVALID_ARGUMENT', message: 'countedBy is required' };
  }
  if (!Array.isArray(req.lines) || req.lines.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'lines must be a non-empty array' };
  }
  const seen = new Set<string>();
  for (let i = 0; i < req.lines.length; i += 1) {
    const line = req.lines[i];
    if (line == null || typeof line !== 'object') {
      return { code: 'INVALID_ARGUMENT', message: `lines[${i}] is invalid` };
    }
    if (!isNonEmptyString(line.skuId)) {
      return { code: 'INVALID_ARGUMENT', message: `lines[${i}].skuId is required` };
    }
    if (!isFiniteNumber(line.countedQty) || line.countedQty < 0) {
      return {
        code: 'INVALID_ARGUMENT',
        message: `lines[${i}].countedQty must be a non-negative number`,
      };
    }
    if (line.locationId != null && !isNonEmptyString(line.locationId)) {
      return {
        code: 'INVALID_ARGUMENT',
        message: `lines[${i}].locationId must be a non-empty string when provided`,
      };
    }
    const dedupeKey = `${line.skuId}::${line.locationId ?? DEFAULT_LOCATION}`;
    if (seen.has(dedupeKey)) {
      return {
        code: 'INVALID_ARGUMENT',
        message: `duplicate line for sku ${line.skuId} at location ${line.locationId ?? DEFAULT_LOCATION}`,
      };
    }
    seen.add(dedupeKey);
  }
  if (req.countedAt != null) {
    if (!isNonEmptyString(req.countedAt) || Number.isNaN(Date.parse(req.countedAt))) {
      return { code: 'INVALID_ARGUMENT', message: 'countedAt must be an ISO date string' };
    }
  }
  return null;
}

export async function recordPhysicalCount(
  req: RecordPhysicalCountRequest,
  deps: HandlerDeps,
): Promise<HandlerResult<RecordPhysicalCountResponse>> {
  const validationError = validateRequest(req);
  if (validationError != null) {
    return { ok: false, error: validationError };
  }

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  const existing = await deps.repo.findIdempotentResult(
    req.tenantId,
    req.idempotencyKey,
  );
  if (existing != null) {
    return { ok: true, value: { ...existing, idempotentReplay: true } };
  }

  const lines: PhysicalCountLineRecord[] = [];
  let totalVarianceQty = 0;

  for (const line of req.lines) {
    const locationId = line.locationId ?? DEFAULT_LOCATION;
    const snapshot = await deps.repo.getStockSnapshot(
      req.tenantId,
      req.warehouseId,
      line.skuId,
      locationId,
    );
    if (snapshot == null) {
      return fail(
        'NOT_FOUND',
        `stock snapshot not found for sku ${line.skuId} at location ${locationId}`,
      );
    }
    const varianceQty = line.countedQty - snapshot.onHandQty;
    totalVarianceQty += varianceQty;
    lines.push({
      lineId: newId(),
      skuId: line.skuId,
      locationId,
      countedQty: line.countedQty,
      systemQty: snapshot.onHandQty,
      varianceQty,
    });
  }

  const recordedAt = req.countedAt ?? now().toISOString();
  const result: RecordPhysicalCountResponse = {
    countId: req.countId,
    tenantId: req.tenantId,
    warehouseId: req.warehouseId,
    status: 'RECORDED',
    lines,
    totalVarianceQty,
    recordedAt,
    idempotentReplay: false,
  };

  await deps.repo.savePhysicalCount(req.tenantId, req.idempotencyKey, result);

  return { ok: true, value: result };
}

export interface InMemoryPhysicalCountRepoOptions {
  snapshots?: StockSnapshot[];
}

export class InMemoryPhysicalCountRepo implements PhysicalCountRepo {
  private readonly snapshots: StockSnapshot[];
  private readonly idempotent = new Map<string, RecordPhysicalCountResponse>();
  public saveCalls = 0;

  constructor(options: InMemoryPhysicalCountRepoOptions = {}) {
    this.snapshots = options.snapshots ?? [];
  }

  async findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<RecordPhysicalCountResponse | null> {
    const found = this.idempotent.get(`${tenantId}::${idempotencyKey}`);
    return found ?? null;
  }

  async getStockSnapshot(
    tenantId: string,
    warehouseId: string,
    skuId: string,
    locationId: string,
  ): Promise<StockSnapshot | null> {
    void tenantId;
    void warehouseId;
    const found = this.snapshots.find(
      (s) => s.skuId === skuId && s.locationId === locationId,
    );
    return found ?? null;
  }

  async savePhysicalCount(
    tenantId: string,
    idempotencyKey: string,
    result: RecordPhysicalCountResponse,
  ): Promise<void> {
    this.saveCalls += 1;
    this.idempotent.set(`${tenantId}::${idempotencyKey}`, result);
  }
}
