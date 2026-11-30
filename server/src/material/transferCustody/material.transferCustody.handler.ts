import { randomUUID } from 'node:crypto';

export type CustodyTransferStatus = 'pending' | 'in_transit' | 'received' | 'cancelled';

export interface CustodyTransferItem {
  materialId: string;
  quantity: number;
  unit: string;
}

export interface TransferCustodyRequest {
  transferId?: string;
  fromLocationId: string;
  toLocationId: string;
  operatorId: string;
  items: CustodyTransferItem[];
  remark?: string;
}

export interface TransferCustodyRecord {
  transferId: string;
  fromLocationId: string;
  toLocationId: string;
  operatorId: string;
  items: CustodyTransferItem[];
  remark: string | null;
  status: CustodyTransferStatus;
  createdAt: string;
}

export interface TransferCustodyResponse {
  transferId: string;
  status: CustodyTransferStatus;
  createdAt: string;
  idempotent: boolean;
}

export type MaterialErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'EMPTY_ITEMS'
  | 'INVALID_QUANTITY'
  | 'SAME_LOCATION'
  | 'CONFLICT';

export interface MaterialError {
  code: MaterialErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: MaterialError };

export function isMaterialError<T>(v: T | MaterialError): v is MaterialError {
  if (v == null || typeof v !== 'object') return false;
  const candidate = v as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

export interface TransferCustodyRepo {
  findByIdempotencyKey(key: string): Promise<TransferCustodyRecord | null>;
  save(record: TransferCustodyRecord, idempotencyKey: string): Promise<void>;
}

export interface TransferCustodyDeps {
  repo: TransferCustodyRepo;
  newId?: () => string;
  now?: () => Date;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(
  req: TransferCustodyRequest,
): MaterialError | null {
  if (req == null || typeof req !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  if (!isNonEmptyString(req.fromLocationId)) {
    return { code: 'MISSING_FIELD', message: 'fromLocationId is required', details: { field: 'fromLocationId' } };
  }
  if (!isNonEmptyString(req.toLocationId)) {
    return { code: 'MISSING_FIELD', message: 'toLocationId is required', details: { field: 'toLocationId' } };
  }
  if (!isNonEmptyString(req.operatorId)) {
    return { code: 'MISSING_FIELD', message: 'operatorId is required', details: { field: 'operatorId' } };
  }
  if (req.fromLocationId === req.toLocationId) {
    return { code: 'SAME_LOCATION', message: 'fromLocationId and toLocationId must differ' };
  }
  if (!Array.isArray(req.items) || req.items.length === 0) {
    return { code: 'EMPTY_ITEMS', message: 'items must be a non-empty array' };
  }
  for (let i = 0; i < req.items.length; i += 1) {
    const item = req.items[i];
    if (item == null || typeof item !== 'object') {
      return { code: 'INVALID_ARGUMENT', message: `items[${i}] must be an object`, details: { index: i } };
    }
    if (!isNonEmptyString(item.materialId)) {
      return { code: 'MISSING_FIELD', message: `items[${i}].materialId is required`, details: { index: i, field: 'materialId' } };
    }
    if (typeof item.quantity !== 'number' || !Number.isFinite(item.quantity) || item.quantity <= 0) {
      return { code: 'INVALID_QUANTITY', message: `items[${i}].quantity must be a positive number`, details: { index: i } };
    }
    if (!isNonEmptyString(item.unit)) {
      return { code: 'MISSING_FIELD', message: `items[${i}].unit is required`, details: { index: i, field: 'unit' } };
    }
  }
  return null;
}

function buildIdempotencyKey(req: TransferCustodyRequest): string {
  if (isNonEmptyString(req.transferId)) {
    return `transfer:${req.transferId}`;
  }
  const itemKey = req.items
    .map((it) => `${it.materialId}:${it.quantity}:${it.unit}`)
    .join('|');
  return `transfer:${req.fromLocationId}->${req.toLocationId}:${req.operatorId}:${itemKey}`;
}

export function createTransferCustodyHandler(
  deps: TransferCustodyDeps,
): (req: TransferCustodyRequest) => Promise<HandlerResult<TransferCustodyResponse>> {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function transferCustody(
    req: TransferCustodyRequest,
  ): Promise<HandlerResult<TransferCustodyResponse>> {
    const validationError = validateRequest(req);
    if (validationError != null) {
      return { ok: false, error: validationError };
    }

    const idempotencyKey = buildIdempotencyKey(req);
    const existing = await deps.repo.findByIdempotencyKey(idempotencyKey);
    if (existing != null) {
      return {
        ok: true,
        data: {
          transferId: existing.transferId,
          status: existing.status,
          createdAt: existing.createdAt,
          idempotent: true,
        },
      };
    }

    const transferId = isNonEmptyString(req.transferId) ? req.transferId : newId();
    const createdAt = now().toISOString();
    const record: TransferCustodyRecord = {
      transferId,
      fromLocationId: req.fromLocationId,
      toLocationId: req.toLocationId,
      operatorId: req.operatorId,
      items: req.items.map((it) => ({
        materialId: it.materialId,
        quantity: it.quantity,
        unit: it.unit,
      })),
      remark: isNonEmptyString(req.remark) ? req.remark : null,
      status: 'pending',
      createdAt,
    };

    await deps.repo.save(record, idempotencyKey);

    return {
      ok: true,
      data: {
        transferId: record.transferId,
        status: record.status,
        createdAt: record.createdAt,
        idempotent: false,
      },
    };
  };
}

export class InMemoryTransferCustodyRepo implements TransferCustodyRepo {
  private readonly byKey = new Map<string, TransferCustodyRecord>();

  async findByIdempotencyKey(key: string): Promise<TransferCustodyRecord | null> {
    const found = this.byKey.get(key);
    return found ?? null;
  }

  async save(record: TransferCustodyRecord, idempotencyKey: string): Promise<void> {
    this.byKey.set(idempotencyKey, record);
  }
}
