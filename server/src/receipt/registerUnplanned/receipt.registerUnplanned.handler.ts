import { randomUUID } from 'node:crypto';

export type ReceiptLineInput = {
  sku: string;
  quantity: number;
  uom: string;
  lotNo?: string;
  serialNo?: string;
};

export type RegisterUnplannedRequest = {
  requestId: string;
  warehouseId: string;
  supplierId?: string;
  receiptType: 'UNPLANNED';
  receivedAt: string;
  lines: ReceiptLineInput[];
};

export type RegisterUnplannedResponse = {
  receiptId: string;
  requestId: string;
  status: 'REGISTERED';
  lineCount: number;
  totalQuantity: number;
  createdAt: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_REQUEST'
  | 'WAREHOUSE_NOT_FOUND'
  | 'INTERNAL_ERROR';

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export type ReceiptRecord = {
  receiptId: string;
  requestId: string;
  warehouseId: string;
  supplierId: string | null;
  receiptType: 'UNPLANNED';
  receivedAt: string;
  lines: ReceiptLineInput[];
  status: 'REGISTERED';
  createdAt: string;
};

export interface ReceiptRepo {
  findWarehouseById(warehouseId: string): Promise<{ id: string } | null>;
  findReceiptByRequestId(requestId: string): Promise<ReceiptRecord | null>;
  insertReceipt(record: ReceiptRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export const defaultClock: Clock = {
  now: () => new Date(),
};

export const defaultIdGenerator: IdGenerator = {
  next: () => randomUUID(),
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) {
    return false;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

export function validateRegisterUnplannedRequest(
  input: unknown,
): HandlerResult<RegisterUnplannedRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.requestId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'requestId is required' };
  }
  if (!isNonEmptyString(raw.warehouseId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'warehouseId is required' };
  }
  if (raw.supplierId !== undefined && raw.supplierId !== null && !isNonEmptyString(raw.supplierId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'supplierId must be a non-empty string when provided' };
  }
  if (raw.receiptType !== 'UNPLANNED') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'receiptType must be UNPLANNED' };
  }
  if (!isValidIsoDate(raw.receivedAt)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'receivedAt must be an ISO-8601 datetime' };
  }
  if (!Array.isArray(raw.lines) || raw.lines.length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'lines must be a non-empty array' };
  }

  const lines: ReceiptLineInput[] = [];
  for (let i = 0; i < raw.lines.length; i += 1) {
    const lineRaw = raw.lines[i];
    if (typeof lineRaw !== 'object' || lineRaw === null) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}] must be an object` };
    }
    const line = lineRaw as Record<string, unknown>;
    if (!isNonEmptyString(line.sku)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].sku is required` };
    }
    if (!isPositiveFiniteNumber(line.quantity)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].quantity must be a positive number` };
    }
    if (!isNonEmptyString(line.uom)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].uom is required` };
    }
    if (line.lotNo !== undefined && line.lotNo !== null && !isNonEmptyString(line.lotNo)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].lotNo must be a non-empty string when provided` };
    }
    if (line.serialNo !== undefined && line.serialNo !== null && !isNonEmptyString(line.serialNo)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].serialNo must be a non-empty string when provided` };
    }

    const normalized: ReceiptLineInput = {
      sku: line.sku,
      quantity: line.quantity,
      uom: line.uom,
    };
    if (isNonEmptyString(line.lotNo)) {
      normalized.lotNo = line.lotNo;
    }
    if (isNonEmptyString(line.serialNo)) {
      normalized.serialNo = line.serialNo;
    }
    lines.push(normalized);
  }

  const supplierId = isNonEmptyString(raw.supplierId) ? raw.supplierId : undefined;
  const request: RegisterUnplannedRequest = {
    requestId: raw.requestId,
    warehouseId: raw.warehouseId,
    receiptType: 'UNPLANNED',
    receivedAt: raw.receivedAt,
    lines,
  };
  if (supplierId !== undefined) {
    request.supplierId = supplierId;
  }
  return { ok: true, value: request };
}

export class RegisterUnplannedService {
  constructor(
    private readonly repo: ReceiptRepo,
    private readonly clock: Clock = defaultClock,
    private readonly ids: IdGenerator = defaultIdGenerator,
  ) {}

  async execute(request: RegisterUnplannedRequest): Promise<HandlerResult<RegisterUnplannedResponse>> {
    const existing = await this.repo.findReceiptByRequestId(request.requestId);
    if (existing !== null) {
      return {
        ok: true,
        value: {
          receiptId: existing.receiptId,
          requestId: existing.requestId,
          status: existing.status,
          lineCount: existing.lines.length,
          totalQuantity: existing.lines.reduce((sum, line) => sum + line.quantity, 0),
          createdAt: existing.createdAt,
        },
      };
    }

    const warehouse = await this.repo.findWarehouseById(request.warehouseId);
    if (warehouse === null) {
      return { ok: false, code: 'WAREHOUSE_NOT_FOUND', message: `warehouse ${request.warehouseId} not found` };
    }

    const createdAt = this.clock.now().toISOString();
    const record: ReceiptRecord = {
      receiptId: this.ids.next(),
      requestId: request.requestId,
      warehouseId: request.warehouseId,
      supplierId: request.supplierId ?? null,
      receiptType: 'UNPLANNED',
      receivedAt: request.receivedAt,
      lines: request.lines.map((line) => ({ ...line })),
      status: 'REGISTERED',
      createdAt,
    };

    await this.repo.insertReceipt(record);

    return {
      ok: true,
      value: {
        receiptId: record.receiptId,
        requestId: record.requestId,
        status: record.status,
        lineCount: record.lines.length,
        totalQuantity: record.lines.reduce((sum, line) => sum + line.quantity, 0),
        createdAt: record.createdAt,
      },
    };
  }
}

export async function registerUnplannedHandler(
  input: unknown,
  repo: ReceiptRepo,
  clock: Clock = defaultClock,
  ids: IdGenerator = defaultIdGenerator,
): Promise<HandlerResult<RegisterUnplannedResponse>> {
  const validated = validateRegisterUnplannedRequest(input);
  if (!validated.ok) {
    return validated;
  }
  try {
    const service = new RegisterUnplannedService(repo, clock, ids);
    return await service.execute(validated.value);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, code: 'INTERNAL_ERROR', message };
  }
}
