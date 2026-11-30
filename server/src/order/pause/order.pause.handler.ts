import { randomUUID } from 'node:crypto';

export type OrderStatus = 'pending' | 'paid' | 'shipped' | 'completed' | 'cancelled' | 'paused';

export interface OrderRecord {
  id: string;
  tenantId: string;
  status: OrderStatus;
  pausedAt: string | null;
  pauseReason: string | null;
  updatedAt: string;
}

export interface PauseOrderRequest {
  orderId: string;
  tenantId: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface PauseOrderResponse {
  orderId: string;
  status: OrderStatus;
  pausedAt: string;
  pauseReason: string | null;
  idempotent: boolean;
}

export type OrderErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_STATE_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface OrderError {
  code: OrderErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: OrderError };

export function isOrderError<T>(v: T | OrderError): v is OrderError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

export interface OrderRepo {
  findById(tenantId: string, orderId: string): Promise<OrderRecord | null>;
  save(record: OrderRecord): Promise<void>;
  findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PauseOrderResponse | null>;
  saveIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
    result: PauseOrderResponse,
  ): Promise<void>;
}

export interface PauseDeps {
  repo: OrderRepo;
  now?: () => Date;
  newId?: () => string;
}

const PAUSABLE_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  'pending',
  'paid',
]);

function invalid(message: string, details?: Record<string, unknown>): OrderError {
  return { code: 'INVALID_ARGUMENT', message, details };
}

function validateRequest(input: unknown): HandlerResult<PauseOrderRequest> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: invalid('request body must be an object') };
  }
  const raw = input as Record<string, unknown>;
  const orderId = raw['orderId'];
  const tenantId = raw['tenantId'];
  const reason = raw['reason'];
  const idempotencyKey = raw['idempotencyKey'];

  if (typeof orderId !== 'string' || orderId.trim().length === 0) {
    return { ok: false, error: invalid('orderId is required and must be a non-empty string') };
  }
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    return { ok: false, error: invalid('tenantId is required and must be a non-empty string') };
  }
  if (reason !== undefined && typeof reason !== 'string') {
    return { ok: false, error: invalid('reason must be a string when provided') };
  }
  if (idempotencyKey !== undefined && typeof idempotencyKey !== 'string') {
    return { ok: false, error: invalid('idempotencyKey must be a string when provided') };
  }

  const req: PauseOrderRequest = {
    orderId: orderId.trim(),
    tenantId: tenantId.trim(),
  };
  if (typeof reason === 'string') {
    req.reason = reason;
  }
  if (typeof idempotencyKey === 'string' && idempotencyKey.trim().length > 0) {
    req.idempotencyKey = idempotencyKey.trim();
  }
  return { ok: true, value: req };
}

export async function pauseOrder(
  deps: PauseDeps,
  input: unknown,
): Promise<HandlerResult<PauseOrderResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  if (req.idempotencyKey !== undefined) {
    const existing = await deps.repo.findIdempotentResult(req.tenantId, req.idempotencyKey);
    if (existing !== null) {
      return { ok: true, value: { ...existing, idempotent: true } };
    }
  }

  const record = await deps.repo.findById(req.tenantId, req.orderId);
  if (record === null) {
    return {
      ok: false,
      error: {
        code: 'ORDER_NOT_FOUND',
        message: `order ${req.orderId} not found for tenant ${req.tenantId}`,
        details: { orderId: req.orderId, tenantId: req.tenantId },
      },
    };
  }

  if (record.status === 'paused') {
    const already: PauseOrderResponse = {
      orderId: record.id,
      status: record.status,
      pausedAt: record.pausedAt ?? now().toISOString(),
      pauseReason: record.pauseReason,
      idempotent: true,
    };
    if (req.idempotencyKey !== undefined) {
      await deps.repo.saveIdempotentResult(req.tenantId, req.idempotencyKey, already);
    }
    return { ok: true, value: already };
  }

  if (!PAUSABLE_STATUSES.has(record.status)) {
    return {
      ok: false,
      error: {
        code: 'ORDER_STATE_CONFLICT',
        message: `order ${record.id} in status ${record.status} cannot be paused`,
        details: { orderId: record.id, status: record.status },
      },
    };
  }

  const pausedAt = now().toISOString();
  const updated: OrderRecord = {
    ...record,
    status: 'paused',
    pausedAt,
    pauseReason: req.reason ?? null,
    updatedAt: pausedAt,
  };
  await deps.repo.save(updated);

  const response: PauseOrderResponse = {
    orderId: updated.id,
    status: updated.status,
    pausedAt,
    pauseReason: updated.pauseReason,
    idempotent: false,
  };

  if (req.idempotencyKey !== undefined) {
    await deps.repo.saveIdempotentResult(req.tenantId, req.idempotencyKey, response);
  }

  void newId;
  return { ok: true, value: response };
}

export function createInMemoryOrderRepo(seed: OrderRecord[] = []): OrderRepo {
  const orders = new Map<string, OrderRecord>();
  for (const o of seed) {
    orders.set(`${o.tenantId}::${o.id}`, { ...o });
  }
  const idempotent = new Map<string, PauseOrderResponse>();
  return {
    async findById(tenantId: string, orderId: string): Promise<OrderRecord | null> {
      const found = orders.get(`${tenantId}::${orderId}`);
      return found === undefined ? null : { ...found };
    },
    async save(record: OrderRecord): Promise<void> {
      orders.set(`${record.tenantId}::${record.id}`, { ...record });
    },
    async findIdempotentResult(
      tenantId: string,
      idempotencyKey: string,
    ): Promise<PauseOrderResponse | null> {
      const found = idempotent.get(`${tenantId}::${idempotencyKey}`);
      return found === undefined ? null : { ...found };
    },
    async saveIdempotentResult(
      tenantId: string,
      idempotencyKey: string,
      result: PauseOrderResponse,
    ): Promise<void> {
      idempotent.set(`${tenantId}::${idempotencyKey}`, { ...result });
    },
  };
}
