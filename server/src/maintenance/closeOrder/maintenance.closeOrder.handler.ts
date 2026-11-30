import { randomUUID } from 'node:crypto';

export type CloseOrderStatus = 'OPEN' | 'CLOSED';

export interface MaintenanceOrderRecord {
  orderId: string;
  tenantId: string;
  status: CloseOrderStatus;
  closedAt: string | null;
  closeReason: string | null;
  version: number;
}

export interface CloseOrderRequest {
  tenantId: string;
  orderId: string;
  closeReason: string;
  idempotencyKey: string;
  expectedVersion?: number;
}

export interface CloseOrderResponse {
  orderId: string;
  status: CloseOrderStatus;
  closedAt: string;
  closeReason: string;
  version: number;
  idempotentReplay: boolean;
}

export type CloseOrderErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_ALREADY_CLOSED'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface CloseOrderError {
  code: CloseOrderErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type CloseOrderResult =
  | { ok: true; data: CloseOrderResponse }
  | { ok: false; error: CloseOrderError };

export interface OrderRepo {
  findById(tenantId: string, orderId: string): Promise<MaintenanceOrderRecord | null>;
  save(record: MaintenanceOrderRecord): Promise<void>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<CloseOrderResponse | null>;
  put(tenantId: string, key: string, response: CloseOrderResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface CloseOrderDeps {
  orderRepo: OrderRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const MAX_REASON_LENGTH = 500;
const MAX_ID_LENGTH = 128;

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function invalid(message: string, details?: Record<string, unknown>):
  { ok: false; error: CloseOrderError } {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

// 校验器只返回"请求 + 失败"，原写法把整个 CloseOrderResult（含响应态）并进来，
// 导致 validated.data 变成 Request | Response（TS2345）。
export function validateCloseOrderRequest(
  input: unknown,
): { ok: true; data: CloseOrderRequest }
  | { ok: false; error: CloseOrderError } {
  if (typeof input !== 'object' || input === null) {
    return invalid('request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId, MAX_ID_LENGTH)) {
    return invalid('tenantId is required and must be a non-empty string', { field: 'tenantId' });
  }
  if (!isNonEmptyString(raw.orderId, MAX_ID_LENGTH)) {
    return invalid('orderId is required and must be a non-empty string', { field: 'orderId' });
  }
  if (!isNonEmptyString(raw.closeReason, MAX_REASON_LENGTH)) {
    return invalid('closeReason is required and must be a non-empty string', { field: 'closeReason' });
  }
  if (!isNonEmptyString(raw.idempotencyKey, MAX_ID_LENGTH)) {
    return invalid('idempotencyKey is required and must be a non-empty string', { field: 'idempotencyKey' });
  }
  if (raw.expectedVersion !== undefined) {
    if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 0) {
      return invalid('expectedVersion must be a non-negative integer', { field: 'expectedVersion' });
    }
  }
  return {
    ok: true,
    data: {
      tenantId: raw.tenantId,
      orderId: raw.orderId,
      closeReason: raw.closeReason.trim(),
      idempotencyKey: raw.idempotencyKey,
      ...(raw.expectedVersion !== undefined ? { expectedVersion: raw.expectedVersion } : {}),
    },
  };
}

export async function closeOrderService(
  req: CloseOrderRequest,
  deps: CloseOrderDeps,
): Promise<CloseOrderResult> {
  const cached = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (cached) {
    if (cached.orderId !== req.orderId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different order',
          details: { idempotencyKey: req.idempotencyKey, existingOrderId: cached.orderId },
        },
      };
    }
    return { ok: true, data: { ...cached, idempotentReplay: true } };
  }

  const order = await deps.orderRepo.findById(req.tenantId, req.orderId);
  if (!order) {
    return {
      ok: false,
      error: { code: 'ORDER_NOT_FOUND', message: 'maintenance order not found', details: { orderId: req.orderId } },
    };
  }
  if (order.status === 'CLOSED') {
    return {
      ok: false,
      error: {
        code: 'ORDER_ALREADY_CLOSED',
        message: 'maintenance order is already closed',
        details: { orderId: order.orderId, closedAt: order.closedAt },
      },
    };
  }
  if (req.expectedVersion !== undefined && req.expectedVersion !== order.version) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'order version mismatch',
        details: { expectedVersion: req.expectedVersion, actualVersion: order.version },
      },
    };
  }

  const closedAt = deps.clock.now().toISOString();
  const updated: MaintenanceOrderRecord = {
    ...order,
    status: 'CLOSED',
    closedAt,
    closeReason: req.closeReason,
    version: order.version + 1,
  };
  await deps.orderRepo.save(updated);

  const response: CloseOrderResponse = {
    orderId: updated.orderId,
    status: updated.status,
    closedAt,
    closeReason: req.closeReason,
    version: updated.version,
    idempotentReplay: false,
  };
  await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, response);
  return { ok: true, data: response };
}

export interface HandlerContext {
  requestId?: string;
}

export async function closeOrderHandler(
  input: unknown,
  deps: CloseOrderDeps,
  _ctx: HandlerContext = {},
): Promise<CloseOrderResult> {
  const validated = validateCloseOrderRequest(input);
  if (!validated.ok) {
    return validated;
  }
  return closeOrderService(validated.data, deps);
}

export function createInMemoryDeps(seed: MaintenanceOrderRecord[] = []): CloseOrderDeps {
  const orders = new Map<string, MaintenanceOrderRecord>();
  for (const o of seed) {
    orders.set(`${o.tenantId}::${o.orderId}`, { ...o });
  }
  const idem = new Map<string, CloseOrderResponse>();
  return {
    orderRepo: {
      async findById(tenantId, orderId) {
        const found = orders.get(`${tenantId}::${orderId}`);
        return found ? { ...found } : null;
      },
      async save(record) {
        orders.set(`${record.tenantId}::${record.orderId}`, { ...record });
      },
    },
    idempotencyRepo: {
      async get(tenantId, key) {
        const found = idem.get(`${tenantId}::${key}`);
        return found ? { ...found } : null;
      },
      async put(tenantId, key, response) {
        idem.set(`${tenantId}::${key}`, { ...response });
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
  };
}

export function newOrderId(): string {
  return randomUUID();
}
