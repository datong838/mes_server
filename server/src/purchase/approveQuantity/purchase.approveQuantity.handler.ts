import { randomUUID } from 'node:crypto';

export type PurchaseOrderStatus = 'draft' | 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface ApproveQuantityRequest {
  orderId: string;
  itemId: string;
  approvedQuantity: number;
  operatorId: string;
  remark?: string;
  idempotencyKey?: string;
}

export interface ApproveQuantityResponse {
  orderId: string;
  itemId: string;
  approvedQuantity: number;
  orderStatus: PurchaseOrderStatus;
  approvedAt: string;
  approvalId: string;
}

export interface PurchaseOrderItemRecord {
  orderId: string;
  itemId: string;
  orderedQuantity: number;
  approvedQuantity: number;
}

export interface PurchaseOrderRecord {
  orderId: string;
  status: PurchaseOrderStatus;
}

export interface ApprovalRecord {
  approvalId: string;
  orderId: string;
  itemId: string;
  approvedQuantity: number;
  operatorId: string;
  remark: string | null;
  idempotencyKey: string | null;
  approvedAt: string;
}

export interface PurchaseRepo {
  findOrder(orderId: string): Promise<PurchaseOrderRecord | null>;
  findItem(orderId: string, itemId: string): Promise<PurchaseOrderItemRecord | null>;
  findApprovalByIdempotencyKey(key: string): Promise<ApprovalRecord | null>;
  saveApproval(record: ApprovalRecord): Promise<void>;
  updateItemApprovedQuantity(orderId: string, itemId: string, approvedQuantity: number): Promise<void>;
  updateOrderStatus(orderId: string, status: PurchaseOrderStatus): Promise<void>;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'ITEM_NOT_FOUND'
  | 'ORDER_NOT_APPROVABLE'
  | 'QUANTITY_EXCEEDS_ORDERED'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export function isHandlerError<T>(value: T | HandlerError): value is HandlerError {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

export interface HandlerDeps {
  repo: PurchaseRepo;
  newId?: () => string;
  now?: () => Date;
}

const APPROVABLE_STATUSES: ReadonlyArray<PurchaseOrderStatus> = ['draft', 'pending'];

function fail(code: HandlerErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return details === undefined ? { ok: false, error: { code, message } } : { ok: false, error: { code, message, details } };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateRequest(input: unknown): HandlerResult<ApproveQuantityRequest> {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.orderId)) {
    return fail('INVALID_ARGUMENT', 'orderId is required');
  }
  if (!isNonEmptyString(raw.itemId)) {
    return fail('INVALID_ARGUMENT', 'itemId is required');
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return fail('INVALID_ARGUMENT', 'operatorId is required');
  }
  if (!isFiniteNumber(raw.approvedQuantity)) {
    return fail('INVALID_ARGUMENT', 'approvedQuantity must be a finite number');
  }
  if (raw.approvedQuantity <= 0) {
    return fail('INVALID_ARGUMENT', 'approvedQuantity must be greater than 0');
  }
  if (raw.remark !== undefined && raw.remark !== null && typeof raw.remark !== 'string') {
    return fail('INVALID_ARGUMENT', 'remark must be a string when provided');
  }
  if (raw.idempotencyKey !== undefined && raw.idempotencyKey !== null && typeof raw.idempotencyKey !== 'string') {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a string when provided');
  }

  const request: ApproveQuantityRequest = {
    orderId: raw.orderId,
    itemId: raw.itemId,
    approvedQuantity: raw.approvedQuantity,
    operatorId: raw.operatorId,
  };
  if (typeof raw.remark === 'string') {
    request.remark = raw.remark;
  }
  if (typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim().length > 0) {
    request.idempotencyKey = raw.idempotencyKey;
  }
  return { ok: true, data: request };
}

function toResponse(record: ApprovalRecord, orderStatus: PurchaseOrderStatus): ApproveQuantityResponse {
  return {
    orderId: record.orderId,
    itemId: record.itemId,
    approvedQuantity: record.approvedQuantity,
    orderStatus,
    approvedAt: record.approvedAt,
    approvalId: record.approvalId,
  };
}

export async function approveQuantity(
  deps: HandlerDeps,
  input: unknown,
): Promise<HandlerResult<ApproveQuantityResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const request = validated.data;
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    if (request.idempotencyKey !== undefined) {
      const existing = await deps.repo.findApprovalByIdempotencyKey(request.idempotencyKey);
      if (existing !== null) {
        const order = await deps.repo.findOrder(existing.orderId);
        const status: PurchaseOrderStatus = order !== null ? order.status : 'approved';
        return { ok: true, data: toResponse(existing, status) };
      }
    }

    const order = await deps.repo.findOrder(request.orderId);
    if (order === null) {
      return fail('ORDER_NOT_FOUND', `purchase order ${request.orderId} not found`, { orderId: request.orderId });
    }
    if (!APPROVABLE_STATUSES.includes(order.status)) {
      return fail('ORDER_NOT_APPROVABLE', `purchase order ${request.orderId} is not approvable in status ${order.status}`, {
        orderId: request.orderId,
        status: order.status,
      });
    }

    const item = await deps.repo.findItem(request.orderId, request.itemId);
    if (item === null) {
      return fail('ITEM_NOT_FOUND', `item ${request.itemId} not found in order ${request.orderId}`, {
        orderId: request.orderId,
        itemId: request.itemId,
      });
    }
    if (request.approvedQuantity > item.orderedQuantity) {
      return fail(
        'QUANTITY_EXCEEDS_ORDERED',
        `approvedQuantity ${request.approvedQuantity} exceeds orderedQuantity ${item.orderedQuantity}`,
        { orderedQuantity: item.orderedQuantity, approvedQuantity: request.approvedQuantity },
      );
    }

    const approvedAt = now().toISOString();
    const record: ApprovalRecord = {
      approvalId: newId(),
      orderId: request.orderId,
      itemId: request.itemId,
      approvedQuantity: request.approvedQuantity,
      operatorId: request.operatorId,
      remark: request.remark ?? null,
      idempotencyKey: request.idempotencyKey ?? null,
      approvedAt,
    };

    await deps.repo.saveApproval(record);
    await deps.repo.updateItemApprovedQuantity(request.orderId, request.itemId, request.approvedQuantity);
    await deps.repo.updateOrderStatus(request.orderId, 'approved');

    return { ok: true, data: toResponse(record, 'approved') };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unexpected error while approving quantity';
    return fail('INTERNAL_ERROR', message);
  }
}

export default approveQuantity;
