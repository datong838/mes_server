import { randomUUID } from 'node:crypto';

export type InventoryOpenCountRequest = {
  tenantId: string;
  warehouseId: string;
  countDate: string;
  idempotencyKey: string;
  operatorId: string;
  remark?: string;
};

export type InventoryOpenCountResponse = {
  countId: string;
  tenantId: string;
  warehouseId: string;
  countDate: string;
  status: 'OPEN';
  operatorId: string;
  remark: string | null;
  createdAt: string;
  idempotentReplay: boolean;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_DATE'
  | 'CONFLICT_ALREADY_OPEN';

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ErrorCode; message: string };

export interface OpenCountRecord {
  countId: string;
  tenantId: string;
  warehouseId: string;
  countDate: string;
  status: 'OPEN';
  operatorId: string;
  remark: string | null;
  createdAt: string;
  idempotencyKey: string;
}

export interface OpenCountRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<OpenCountRecord | null>;
  findOpenByWarehouseAndDate(
    tenantId: string,
    warehouseId: string,
    countDate: string,
  ): Promise<OpenCountRecord | null>;
  insert(record: OpenCountRecord): Promise<OpenCountRecord>;
}

export class InMemoryOpenCountRepo implements OpenCountRepo {
  private readonly byIdempotency = new Map<string, OpenCountRecord>();
  private readonly byWarehouseDate = new Map<string, OpenCountRecord>();

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  private whKey(tenantId: string, warehouseId: string, countDate: string): string {
    return `${tenantId}::${warehouseId}::${countDate}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OpenCountRecord | null> {
    return this.byIdempotency.get(this.idemKey(tenantId, idempotencyKey)) ?? null;
  }

  async findOpenByWarehouseAndDate(
    tenantId: string,
    warehouseId: string,
    countDate: string,
  ): Promise<OpenCountRecord | null> {
    return this.byWarehouseDate.get(this.whKey(tenantId, warehouseId, countDate)) ?? null;
  }

  async insert(record: OpenCountRecord): Promise<OpenCountRecord> {
    this.byIdempotency.set(this.idemKey(record.tenantId, record.idempotencyKey), record);
    this.byWarehouseDate.set(
      this.whKey(record.tenantId, record.warehouseId, record.countDate),
      record,
    );
    return record;
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidDate(value: string): boolean {
  if (!DATE_RE.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return false;
  }
  return parsed.toISOString().slice(0, 10) === value;
}

export function validateOpenCountRequest(
  input: unknown,
): HandlerResult<InventoryOpenCountRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  const required: Array<keyof InventoryOpenCountRequest> = [
    'tenantId',
    'warehouseId',
    'countDate',
    'idempotencyKey',
    'operatorId',
  ];
  for (const field of required) {
    if (!isNonEmptyString(raw[field])) {
      return { ok: false, code: 'MISSING_FIELD', message: `field '${field}' is required` };
    }
  }

  const countDate = raw['countDate'] as string;
  if (!isValidDate(countDate)) {
    return { ok: false, code: 'INVALID_DATE', message: `field 'countDate' must be YYYY-MM-DD` };
  }

  if (raw['remark'] !== undefined && raw['remark'] !== null && typeof raw['remark'] !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: `field 'remark' must be a string` };
  }

  const remark = typeof raw['remark'] === 'string' ? raw['remark'] : undefined;

  return {
    ok: true,
    data: {
      tenantId: (raw['tenantId'] as string).trim(),
      warehouseId: (raw['warehouseId'] as string).trim(),
      countDate,
      idempotencyKey: (raw['idempotencyKey'] as string).trim(),
      operatorId: (raw['operatorId'] as string).trim(),
      ...(remark !== undefined ? { remark } : {}),
    },
  };
}

export class InventoryOpenCountService {
  constructor(private readonly repo: OpenCountRepo) {}

  async openCount(input: unknown): Promise<HandlerResult<InventoryOpenCountResponse>> {
    const validated = validateOpenCountRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.data;

    const existing = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (existing) {
      return { ok: true, data: toResponse(existing, true) };
    }

    const openRecord = await this.repo.findOpenByWarehouseAndDate(
      req.tenantId,
      req.warehouseId,
      req.countDate,
    );
    if (openRecord) {
      return {
        ok: false,
        code: 'CONFLICT_ALREADY_OPEN',
        message: `an open count already exists for warehouse '${req.warehouseId}' on ${req.countDate}`,
      };
    }

    const record: OpenCountRecord = {
      countId: randomUUID(),
      tenantId: req.tenantId,
      warehouseId: req.warehouseId,
      countDate: req.countDate,
      status: 'OPEN',
      operatorId: req.operatorId,
      remark: req.remark ?? null,
      createdAt: new Date().toISOString(),
      idempotencyKey: req.idempotencyKey,
    };

    const saved = await this.repo.insert(record);
    return { ok: true, data: toResponse(saved, false) };
  }
}

function toResponse(record: OpenCountRecord, idempotentReplay: boolean): InventoryOpenCountResponse {
  return {
    countId: record.countId,
    tenantId: record.tenantId,
    warehouseId: record.warehouseId,
    countDate: record.countDate,
    status: record.status,
    operatorId: record.operatorId,
    remark: record.remark,
    createdAt: record.createdAt,
    idempotentReplay,
  };
}

export function createInventoryOpenCountHandler(
  repo: OpenCountRepo = new InMemoryOpenCountRepo(),
): (input: unknown) => Promise<HandlerResult<InventoryOpenCountResponse>> {
  const service = new InventoryOpenCountService(repo);
  return (input: unknown) => service.openCount(input);
}

export const inventoryOpenCountHandler = createInventoryOpenCountHandler();
