import { randomUUID } from 'node:crypto';

export type MaintenanceOrderStatus =
  | 'draft'
  | 'scheduled'
  | 'in_progress'
  | 'completed'
  | 'cancelled';

export interface MaintenanceOrderRecord {
  id: string;
  tenantId: string;
  status: MaintenanceOrderStatus;
  startedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  updatedAt: string;
}

export interface CancelUnstartedRequest {
  tenantId: string;
  orderId: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface CancelUnstartedResponse {
  orderId: string;
  status: MaintenanceOrderStatus;
  cancelledAt: string;
  cancelReason: string | null;
  idempotentReplay: boolean;
}

export type MaintenanceErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_ALREADY_STARTED'
  | 'ORDER_ALREADY_CANCELLED'
  | 'ORDER_TERMINAL_STATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface MaintenanceError {
  code: MaintenanceErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: MaintenanceError };

export function isMaintenanceError<T>(v: T | MaintenanceError): v is MaintenanceError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

export interface MaintenanceOrderRepo {
  findById(tenantId: string, orderId: string): Promise<MaintenanceOrderRecord | null>;
  save(record: MaintenanceOrderRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<CancelUnstartedResponse | null>;
  put(key: string, value: CancelUnstartedResponse): Promise<void>;
}

export interface CancelUnstartedDeps {
  repo: MaintenanceOrderRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
  newId?: () => string;
}

const MAX_REASON_LENGTH = 500;

function invalid(message: string, details?: Record<string, unknown>): MaintenanceError {
  return { code: 'INVALID_ARGUMENT', message, details };
}

function validateRequest(input: unknown): HandlerResult<CancelUnstartedRequest> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: invalid('request body must be an object') };
  }
  const raw = input as Record<string, unknown>;
  const tenantId = raw['tenantId'];
  const orderId = raw['orderId'];
  const reason = raw['reason'];
  const idempotencyKey = raw['idempotencyKey'];

  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    return { ok: false, error: invalid('tenantId is required and must be a non-empty string') };
  }
  if (typeof orderId !== 'string' || orderId.trim().length === 0) {
    return { ok: false, error: invalid('orderId is required and must be a non-empty string') };
  }
  if (reason !== undefined && reason !== null) {
    if (typeof reason !== 'string') {
      return { ok: false, error: invalid('reason must be a string when provided') };
    }
    if (reason.length > MAX_REASON_LENGTH) {
      return {
        ok: false,
        error: invalid(`reason must be at most ${MAX_REASON_LENGTH} characters`, {
          maxLength: MAX_REASON_LENGTH,
        }),
      };
    }
  }
  if (idempotencyKey !== undefined && idempotencyKey !== null) {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
      return { ok: false, error: invalid('idempotencyKey must be a non-empty string when provided') };
    }
  }

  const normalized: CancelUnstartedRequest = {
    tenantId: tenantId.trim(),
    orderId: orderId.trim(),
  };
  if (typeof reason === 'string' && reason.trim().length > 0) {
    normalized.reason = reason.trim();
  }
  if (typeof idempotencyKey === 'string') {
    normalized.idempotencyKey = idempotencyKey.trim();
  }
  return { ok: true, value: normalized };
}

function buildIdempotencyKey(req: CancelUnstartedRequest): string | null {
  if (req.idempotencyKey == null) {
    return null;
  }
  return `maintenance.cancelUnstarted:${req.tenantId}:${req.orderId}:${req.idempotencyKey}`;
}

export async function cancelUnstarted(
  deps: CancelUnstartedDeps,
  input: unknown,
): Promise<HandlerResult<CancelUnstartedResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  const idemKey = buildIdempotencyKey(req);
  if (idemKey !== null) {
    const cached = await deps.idempotency.get(idemKey);
    if (cached !== null) {
      if (cached.orderId !== req.orderId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotency key already used for a different order',
            details: { orderId: req.orderId, cachedOrderId: cached.orderId },
          },
        };
      }
      return { ok: true, value: { ...cached, idempotentReplay: true } };
    }
  }

  const order = await deps.repo.findById(req.tenantId, req.orderId);
  if (order === null) {
    return {
      ok: false,
      error: {
        code: 'ORDER_NOT_FOUND',
        message: 'maintenance order not found',
        details: { orderId: req.orderId },
      },
    };
  }

  if (order.status === 'cancelled') {
    const cancelledAt = order.cancelledAt ?? order.updatedAt;
    const replay: CancelUnstartedResponse = {
      orderId: order.id,
      status: 'cancelled',
      cancelledAt,
      cancelReason: order.cancelReason,
      idempotentReplay: true,
    };
    if (idemKey !== null) {
      await deps.idempotency.put(idemKey, replay);
    }
    return { ok: true, value: replay };
  }

  if (order.status === 'in_progress' || order.startedAt !== null) {
    return {
      ok: false,
      error: {
        code: 'ORDER_ALREADY_STARTED',
        message: 'cannot cancel a maintenance order that has already started',
        details: { orderId: order.id, status: order.status },
      },
    };
  }

  if (order.status === 'completed') {
    return {
      ok: false,
      error: {
        code: 'ORDER_TERMINAL_STATE',
        message: 'cannot cancel a completed maintenance order',
        details: { orderId: order.id, status: order.status },
      },
    };
  }

  const nowFn = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  const nowIso = nowFn().toISOString();
  const cancelReason = req.reason ?? null;

  const updated: MaintenanceOrderRecord = {
    ...order,
    id: order.id.length > 0 ? order.id : newId(),
    status: 'cancelled',
    cancelledAt: nowIso,
    cancelReason,
    updatedAt: nowIso,
  };
  await deps.repo.save(updated);

  const response: CancelUnstartedResponse = {
    orderId: updated.id,
    status: 'cancelled',
    cancelledAt: nowIso,
    cancelReason,
    idempotentReplay: false,
  };

  if (idemKey !== null) {
    await deps.idempotency.put(idemKey, response);
  }

  return { ok: true, value: response };
}

export function createInMemoryDeps(seed: MaintenanceOrderRecord[] = []): CancelUnstartedDeps {
  const orders = new Map<string, MaintenanceOrderRecord>();
  for (const o of seed) {
    orders.set(`${o.tenantId}::${o.id}`, { ...o });
  }
  const idem = new Map<string, CancelUnstartedResponse>();
  return {
    repo: {
      async findById(tenantId: string, orderId: string): Promise<MaintenanceOrderRecord | null> {
        const found = orders.get(`${tenantId}::${orderId}`);
        return found === undefined ? null : { ...found };
      },
      async save(record: MaintenanceOrderRecord): Promise<void> {
        orders.set(`${record.tenantId}::${record.id}`, { ...record });
      },
    },
    idempotency: {
      async get(key: string): Promise<CancelUnstartedResponse | null> {
        const v = idem.get(key);
        return v === undefined ? null : { ...v };
      },
      async put(key: string, value: CancelUnstartedResponse): Promise<void> {
        idem.set(key, { ...value });
      },
    },
  };
}
