import { randomUUID } from 'node:crypto';

export type CountStatus = 'draft' | 'counting' | 'submitted' | 'approved' | 'cancelled';

export interface CountLineInput {
  skuId: string;
  locationId: string;
  bookQty: number;
  countedQty?: number;
}

export interface CreateCountDraftRequest {
  tenantId: string;
  warehouseId: string;
  countNo?: string;
  remark?: string;
  lines: CountLineInput[];
  idempotencyKey: string;
}

export interface CountLineRecord {
  lineId: string;
  skuId: string;
  locationId: string;
  bookQty: number;
  countedQty: number | null;
}

export interface CountDraftRecord {
  countId: string;
  tenantId: string;
  warehouseId: string;
  countNo: string;
  status: CountStatus;
  remark: string | null;
  lines: CountLineRecord[];
  idempotencyKey: string;
  createdAt: string;
}

export interface CreateCountDraftResponse {
  countId: string;
  countNo: string;
  status: CountStatus;
  lineCount: number;
  createdAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_TENANT'
  | 'MISSING_WAREHOUSE'
  | 'EMPTY_LINES'
  | 'INVALID_LINE'
  | 'DUPLICATE_LINE'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'WAREHOUSE_NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface WarehouseRef {
  tenantId: string;
  warehouseId: string;
}

export interface CountRepo {
  warehouseExists(ref: WarehouseRef): Promise<boolean>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<CountDraftRecord | null>;
  insertDraft(record: CountDraftRecord): Promise<CountDraftRecord>;
}

export interface CountServiceDeps {
  repo: CountRepo;
  now?: () => Date;
  newId?: () => string;
}

const COUNT_NO_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_LINES = 5000;

export class CountService {
  private readonly repo: CountRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: CountServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async createDraft(input: CreateCountDraftRequest): Promise<CreateCountDraftResponse> {
    const existing = await this.repo.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
    if (existing) {
      return {
        countId: existing.countId,
        countNo: existing.countNo,
        status: existing.status,
        lineCount: existing.lines.length,
        createdAt: existing.createdAt,
        idempotentReplay: true,
      };
    }

    const exists = await this.repo.warehouseExists({
      tenantId: input.tenantId,
      warehouseId: input.warehouseId,
    });
    if (!exists) {
      throw new ServiceError('WAREHOUSE_NOT_FOUND', `warehouse ${input.warehouseId} not found for tenant ${input.tenantId}`);
    }

    const createdAt = this.now().toISOString();
    const countId = this.newId();
    const countNo = input.countNo ?? `CNT-${countId.replace(/-/g, '').slice(0, 16).toUpperCase()}`;

    const lines: CountLineRecord[] = input.lines.map((line) => ({
      lineId: this.newId(),
      skuId: line.skuId,
      locationId: line.locationId,
      bookQty: line.bookQty,
      countedQty: line.countedQty ?? null,
    }));

    const record: CountDraftRecord = {
      countId,
      tenantId: input.tenantId,
      warehouseId: input.warehouseId,
      countNo,
      status: 'draft',
      remark: input.remark ?? null,
      lines,
      idempotencyKey: input.idempotencyKey,
      createdAt,
    };

    const saved = await this.repo.insertDraft(record);

    return {
      countId: saved.countId,
      countNo: saved.countNo,
      status: saved.status,
      lineCount: saved.lines.length,
      createdAt: saved.createdAt,
      idempotentReplay: false,
    };
  }
}

export class ServiceError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
    this.details = details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateLine(raw: unknown, index: number): HandlerResult<CountLineInput> {
  if (!isRecord(raw)) {
    return { ok: false, error: { code: 'INVALID_LINE', message: `lines[${index}] must be an object`, details: { index } } };
  }
  const { skuId, locationId, bookQty, countedQty } = raw;
  if (typeof skuId !== 'string' || !ID_PATTERN.test(skuId)) {
    return { ok: false, error: { code: 'INVALID_LINE', message: `lines[${index}].skuId invalid`, details: { index } } };
  }
  if (typeof locationId !== 'string' || !ID_PATTERN.test(locationId)) {
    return { ok: false, error: { code: 'INVALID_LINE', message: `lines[${index}].locationId invalid`, details: { index } } };
  }
  if (!isFiniteNumber(bookQty) || bookQty < 0) {
    return { ok: false, error: { code: 'INVALID_LINE', message: `lines[${index}].bookQty must be a non-negative number`, details: { index } } };
  }
  if (countedQty !== undefined && countedQty !== null) {
    if (!isFiniteNumber(countedQty) || countedQty < 0) {
      return { ok: false, error: { code: 'INVALID_LINE', message: `lines[${index}].countedQty must be a non-negative number`, details: { index } } };
    }
  }
  const line: CountLineInput = { skuId, locationId, bookQty };
  if (isFiniteNumber(countedQty)) {
    line.countedQty = countedQty;
  }
  return { ok: true, data: line };
}

export function validateCreateCountDraftRequest(raw: unknown): HandlerResult<CreateCountDraftRequest> {
  if (!isRecord(raw)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }

  const { tenantId, warehouseId, countNo, remark, lines, idempotencyKey } = raw;

  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    return { ok: false, error: { code: 'MISSING_TENANT', message: 'tenantId is required' } };
  }
  if (typeof warehouseId !== 'string' || warehouseId.trim().length === 0) {
    return { ok: false, error: { code: 'MISSING_WAREHOUSE', message: 'warehouseId is required' } };
  }
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
    return { ok: false, error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'idempotencyKey is required' } };
  }
  if (idempotencyKey.length > 128) {
    return { ok: false, error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'idempotencyKey too long' } };
  }
  if (countNo !== undefined && countNo !== null) {
    if (typeof countNo !== 'string' || !COUNT_NO_PATTERN.test(countNo)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'countNo must match [A-Za-z0-9_-]{1,64}' } };
    }
  }
  if (remark !== undefined && remark !== null) {
    if (typeof remark !== 'string' || remark.length > 512) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string of at most 512 chars' } };
    }
  }
  if (!Array.isArray(lines) || lines.length === 0) {
    return { ok: false, error: { code: 'EMPTY_LINES', message: 'lines must be a non-empty array' } };
  }
  if (lines.length > MAX_LINES) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `lines exceeds max ${MAX_LINES}` } };
  }

  const parsedLines: CountLineInput[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i += 1) {
    const result = validateLine(lines[i], i);
    if (!result.ok) {
      return result;
    }
    const key = `${result.data.skuId}::${result.data.locationId}`;
    if (seen.has(key)) {
      return {
        ok: false,
        error: { code: 'DUPLICATE_LINE', message: `duplicate sku/location pair at lines[${i}]`, details: { index: i } },
      };
    }
    seen.add(key);
    parsedLines.push(result.data);
  }

  const request: CreateCountDraftRequest = {
    tenantId,
    warehouseId,
    lines: parsedLines,
    idempotencyKey,
  };
  if (typeof countNo === 'string') {
    request.countNo = countNo;
  }
  if (typeof remark === 'string') {
    request.remark = remark;
  }
  return { ok: true, data: request };
}

export interface HandlerDeps {
  service: CountService;
}

export function createCreateCountDraftHandler(deps: HandlerDeps) {
  return async function handleCreateCountDraft(raw: unknown): Promise<HandlerResult<CreateCountDraftResponse>> {
    const validated = validateCreateCountDraftRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    try {
      const data = await deps.service.createDraft(validated.data);
      return { ok: true, data };
    } catch (err) {
      if (err instanceof ServiceError) {
        return { ok: false, error: { code: err.code, message: err.message, details: err.details } };
      }
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export class InMemoryCountRepo implements CountRepo {
  private readonly warehouses = new Set<string>();
  private readonly byIdempotency = new Map<string, CountDraftRecord>();

  registerWarehouse(ref: WarehouseRef): void {
    this.warehouses.add(`${ref.tenantId}::${ref.warehouseId}`);
  }

  async warehouseExists(ref: WarehouseRef): Promise<boolean> {
    return this.warehouses.has(`${ref.tenantId}::${ref.warehouseId}`);
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<CountDraftRecord | null> {
    return this.byIdempotency.get(`${tenantId}::${idempotencyKey}`) ?? null;
  }

  async insertDraft(record: CountDraftRecord): Promise<CountDraftRecord> {
    const key = `${record.tenantId}::${record.idempotencyKey}`;
    const existing = this.byIdempotency.get(key);
    if (existing) {
      return existing;
    }
    this.byIdempotency.set(key, record);
    return record;
  }
}
