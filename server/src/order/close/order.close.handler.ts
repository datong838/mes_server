import { randomUUID } from 'node:crypto';

export type OrderStatus = 'DRAFT' | 'CONFIRMED' | 'CLOSED' | 'CANCELLED';

export interface OrderRecord {
  orderId: string;
  tenantId: string;
  status: OrderStatus;
  version: number;
  closedAt: string | null;
  closeReason: string | null;
  updatedAt: string;
}

export interface CloseOrderRequest {
  orderId: string;
  tenantId: string;
  reason?: string;
  idempotencyKey: string;
  expectedVersion?: number;
}

export interface CloseOrderResponse {
  orderId: string;
  status: OrderStatus;
  version: number;
  closedAt: string;
  closeReason: string | null;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_ALREADY_CLOSED'
  | 'ORDER_STATE_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface OrderRepo {
  findById(tenantId: string, orderId: string): Promise<OrderRecord | null>;
  save(record: OrderRecord): Promise<void>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<{ requestHash: string; response: CloseOrderResponse } | null>;
  put(tenantId: string, key: string, requestHash: string, response: CloseOrderResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface CloseOrderDeps {
  orderRepo: OrderRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const ORDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const MAX_REASON_LEN = 512;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return details === undefined ? { ok: false, error: { code, message } } : { ok: false, error: { code, message, details } };
}

export function validateCloseOrderRequest(input: unknown): HandlerResult<CloseOrderRequest> {
  if (!isPlainObject(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const { orderId, tenantId, reason, idempotencyKey, expectedVersion } = input;

  if (typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId)) {
    return fail('INVALID_ARGUMENT', 'orderId is required and must match ^[A-Za-z0-9_-]{1,64}$', { field: 'orderId' });
  }
  if (typeof tenantId !== 'string' || !TENANT_ID_RE.test(tenantId)) {
    return fail('INVALID_ARGUMENT', 'tenantId is required and must match ^[A-Za-z0-9_-]{1,64}$', { field: 'tenantId' });
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required and must match ^[A-Za-z0-9_.:-]{8,128}$', {
      field: 'idempotencyKey',
    });
  }
  if (reason !== undefined && reason !== null) {
    if (typeof reason !== 'string') {
      return fail('INVALID_ARGUMENT', 'reason must be a string when provided', { field: 'reason' });
    }
    if (reason.length > MAX_REASON_LEN) {
      return fail('INVALID_ARGUMENT', `reason must be at most ${MAX_REASON_LEN} characters`, { field: 'reason' });
    }
  }
  if (expectedVersion !== undefined && expectedVersion !== null) {
    if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
      return fail('INVALID_ARGUMENT', 'expectedVersion must be a non-negative integer when provided', {
        field: 'expectedVersion',
      });
    }
  }

  const normalized: CloseOrderRequest = {
    orderId,
    tenantId,
    idempotencyKey,
  };
  if (typeof reason === 'string' && reason.length > 0) {
    normalized.reason = reason;
  }
  if (typeof expectedVersion === 'number') {
    normalized.expectedVersion = expectedVersion;
  }
  return { ok: true, data: normalized };
}

function requestHashOf(req: CloseOrderRequest): string {
  return JSON.stringify([req.tenantId, req.orderId, req.reason ?? null, req.expectedVersion ?? null]);
}

export async function closeOrder(input: unknown, deps: CloseOrderDeps): Promise<HandlerResult<CloseOrderResponse>> {
  const validated = validateCloseOrderRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;
  const hash = requestHashOf(req);

  const replay = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (replay !== null) {
    if (replay.requestHash !== hash) {
      return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey was already used with a different request payload', {
        idempotencyKey: req.idempotencyKey,
      });
    }
    return { ok: true, data: { ...replay.response, idempotentReplay: true } };
  }

  const order = await deps.orderRepo.findById(req.tenantId, req.orderId);
  if (order === null) {
    return fail('ORDER_NOT_FOUND', 'order not found', { orderId: req.orderId });
  }
  if (order.status === 'CLOSED') {
    return fail('ORDER_ALREADY_CLOSED', 'order is already closed', {
      orderId: order.orderId,
      closedAt: order.closedAt,
    });
  }
  if (order.status === 'CANCELLED') {
    return fail('ORDER_STATE_CONFLICT', 'cancelled order cannot be closed', { orderId: order.orderId });
  }
  if (req.expectedVersion !== undefined && req.expectedVersion !== order.version) {
    return fail('VERSION_CONFLICT', 'order version does not match expectedVersion', {
      orderId: order.orderId,
      expectedVersion: req.expectedVersion,
      actualVersion: order.version,
    });
  }

  const nowIso = deps.clock.now().toISOString();
  const updated: OrderRecord = {
    ...order,
    status: 'CLOSED',
    version: order.version + 1,
    closedAt: nowIso,
    closeReason: req.reason ?? null,
    updatedAt: nowIso,
  };
  await deps.orderRepo.save(updated);

  const response: CloseOrderResponse = {
    orderId: updated.orderId,
    status: updated.status,
    version: updated.version,
    closedAt: nowIso,
    closeReason: updated.closeReason,
    idempotentReplay: false,
  };
  await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, hash, response);
  return { ok: true, data: response };
}

export interface InMemoryStore {
  orders: Map<string, OrderRecord>;
  idempotency: Map<string, { requestHash: string; response: CloseOrderResponse }>;
}

export function createInMemoryStore(): InMemoryStore {
  return { orders: new Map<string, OrderRecord>(), idempotency: new Map() };
}

function orderKey(tenantId: string, orderId: string): string {
  return `${tenantId}::${orderId}`;
}

function idemKey(tenantId: string, key: string): string {
  return `${tenantId}::${key}`;
}

export function createInMemoryDeps(store: InMemoryStore, clock?: Clock): CloseOrderDeps {
  const orderRepo: OrderRepo = {
    async findById(tenantId, orderId) {
      const found = store.orders.get(orderKey(tenantId, orderId));
      return found === undefined ? null : { ...found };
    },
    async save(record) {
      store.orders.set(orderKey(record.tenantId, record.orderId), { ...record });
    },
  };
  const idempotencyRepo: IdempotencyRepo = {
    async get(tenantId, key) {
      const found = store.idempotency.get(idemKey(tenantId, key));
      return found === undefined ? null : { requestHash: found.requestHash, response: { ...found.response } };
    },
    async put(tenantId, key, requestHash, response) {
      store.idempotency.set(idemKey(tenantId, key), { requestHash, response: { ...response } });
    },
  };
  const resolvedClock: Clock = clock ?? { now: () => new Date() };
  return { orderRepo, idempotencyRepo, clock: resolvedClock };
}

export function seedOrder(store: InMemoryStore, order: OrderRecord): void {
  store.orders.set(orderKey(order.tenantId, order.orderId), { ...order });
}

export function newOrderId(): string {
  return `ord_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}
