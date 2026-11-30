import { randomUUID } from 'node:crypto';

export type ReleaseOrderStatus = 'DRAFT' | 'RELEASED' | 'CANCELLED';

export interface ReleaseOrderItem {
  lineNo: number;
  materialCode: string;
  quantity: number;
  unit: string;
}

export interface ReleaseOrderRecord {
  id: string;
  orderNo: string;
  supplierCode: string;
  status: ReleaseOrderStatus;
  items: ReleaseOrderItem[];
  remark: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReleaseOrderRequest {
  orderNo: string;
  supplierCode: string;
  items: ReleaseOrderItem[];
  remark?: string | null;
  idempotencyKey?: string | null;
}

export interface ReleaseOrderResponse {
  id: string;
  orderNo: string;
  supplierCode: string;
  status: ReleaseOrderStatus;
  itemCount: number;
  totalQuantity: number;
  createdAt: string;
  idempotentReplay: boolean;
}

export type PurchaseErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_ORDER'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface PurchaseError {
  code: PurchaseErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: PurchaseError };

export function isPurchaseError<T>(v: T | PurchaseError): v is PurchaseError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

export interface ReleaseOrderRepo {
  findByIdempotencyKey(key: string): Promise<ReleaseOrderRecord | null>;
  findByOrderNo(orderNo: string): Promise<ReleaseOrderRecord | null>;
  insert(record: ReleaseOrderRecord, idempotencyKey: string | null): Promise<void>;
}

export interface ReleaseOrderDeps {
  repo: ReleaseOrderRepo;
  newId?: () => string;
  now?: () => Date;
}

export class InMemoryReleaseOrderRepo implements ReleaseOrderRepo {
  private readonly byIdempotencyKey = new Map<string, ReleaseOrderRecord>();
  private readonly byOrderNo = new Map<string, ReleaseOrderRecord>();

  async findByIdempotencyKey(key: string): Promise<ReleaseOrderRecord | null> {
    return this.byIdempotencyKey.get(key) ?? null;
  }

  async findByOrderNo(orderNo: string): Promise<ReleaseOrderRecord | null> {
    return this.byOrderNo.get(orderNo) ?? null;
  }

  async insert(record: ReleaseOrderRecord, idempotencyKey: string | null): Promise<void> {
    this.byOrderNo.set(record.orderNo, record);
    if (idempotencyKey !== null) {
      this.byIdempotencyKey.set(idempotencyKey, record);
    }
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFinitePositiveNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function validateItem(raw: unknown, index: number): ReleaseOrderItem | PurchaseError {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}] must be an object` };
  }
  const item = raw as Record<string, unknown>;
  const lineNo = item.lineNo;
  const materialCode = item.materialCode;
  const quantity = item.quantity;
  const unit = item.unit;
  if (typeof lineNo !== 'number' || !Number.isInteger(lineNo) || lineNo <= 0) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].lineNo must be a positive integer` };
  }
  if (!isNonEmptyString(materialCode)) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].materialCode must be a non-empty string` };
  }
  if (!isFinitePositiveNumber(quantity)) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].quantity must be a positive number` };
  }
  if (!isNonEmptyString(unit)) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].unit must be a non-empty string` };
  }
  return {
    lineNo,
    materialCode: materialCode.trim(),
    quantity,
    unit: unit.trim(),
  };
}

export function validateReleaseOrderRequest(
  raw: unknown,
): ReleaseOrderRequest | PurchaseError {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const body = raw as Record<string, unknown>;
  const orderNo = body.orderNo;
  const supplierCode = body.supplierCode;
  const itemsRaw = body.items;
  const remarkRaw = body.remark;
  const idempotencyKeyRaw = body.idempotencyKey;

  if (!isNonEmptyString(orderNo)) {
    return { code: 'INVALID_ARGUMENT', message: 'orderNo must be a non-empty string' };
  }
  if (!isNonEmptyString(supplierCode)) {
    return { code: 'INVALID_ARGUMENT', message: 'supplierCode must be a non-empty string' };
  }
  if (!Array.isArray(itemsRaw) || itemsRaw.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'items must be a non-empty array' };
  }

  const items: ReleaseOrderItem[] = [];
  const seenLineNo = new Set<number>();
  for (let i = 0; i < itemsRaw.length; i += 1) {
    const parsed = validateItem(itemsRaw[i], i);
    if (isPurchaseError(parsed)) {
      return parsed;
    }
    if (seenLineNo.has(parsed.lineNo)) {
      return { code: 'INVALID_ARGUMENT', message: `duplicate lineNo ${parsed.lineNo}` };
    }
    seenLineNo.add(parsed.lineNo);
    items.push(parsed);
  }

  let remark: string | null = null;
  if (remarkRaw !== undefined && remarkRaw !== null) {
    if (typeof remarkRaw !== 'string') {
      return { code: 'INVALID_ARGUMENT', message: 'remark must be a string when provided' };
    }
    remark = remarkRaw;
  }

  let idempotencyKey: string | null = null;
  if (idempotencyKeyRaw !== undefined && idempotencyKeyRaw !== null) {
    if (!isNonEmptyString(idempotencyKeyRaw)) {
      return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string when provided' };
    }
    idempotencyKey = idempotencyKeyRaw.trim();
  }

  return {
    orderNo: orderNo.trim(),
    supplierCode: supplierCode.trim(),
    items,
    remark,
    idempotencyKey,
  };
}

function toResponse(record: ReleaseOrderRecord, idempotentReplay: boolean): ReleaseOrderResponse {
  const totalQuantity = record.items.reduce((sum, it) => sum + it.quantity, 0);
  return {
    id: record.id,
    orderNo: record.orderNo,
    supplierCode: record.supplierCode,
    status: record.status,
    itemCount: record.items.length,
    totalQuantity,
    createdAt: record.createdAt,
    idempotentReplay,
  };
}

export async function releaseOrder(
  deps: ReleaseOrderDeps,
  raw: unknown,
): Promise<HandlerResult<ReleaseOrderResponse>> {
  const validated = validateReleaseOrderRequest(raw);
  if (isPurchaseError(validated)) {
    return { ok: false, error: validated };
  }

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    if (validated.idempotencyKey != null) {
      const existing = await deps.repo.findByIdempotencyKey(validated.idempotencyKey);
      if (existing !== null) {
        return { ok: true, data: toResponse(existing, true) };
      }
    }

    const duplicate = await deps.repo.findByOrderNo(validated.orderNo);
    if (duplicate !== null) {
      return {
        ok: false,
        error: {
          code: 'DUPLICATE_ORDER',
          message: `orderNo ${validated.orderNo} already exists`,
          details: { orderNo: validated.orderNo },
        },
      };
    }

    const timestamp = now().toISOString();
    const record: ReleaseOrderRecord = {
      id: newId(),
      orderNo: validated.orderNo,
      supplierCode: validated.supplierCode,
      status: 'RELEASED',
      items: validated.items,
      remark: validated.remark ?? null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    await deps.repo.insert(record, validated.idempotencyKey ?? null);
    return { ok: true, data: toResponse(record, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export function createReleaseOrderHandler(deps: ReleaseOrderDeps) {
  return async function handler(raw: unknown): Promise<HandlerResult<ReleaseOrderResponse>> {
    return releaseOrder(deps, raw);
  };
}
