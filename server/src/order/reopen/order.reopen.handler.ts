import { randomUUID } from 'node:crypto';

export type OrderStatus = 'DRAFT' | 'SUBMITTED' | 'CONFIRMED' | 'CLOSED' | 'CANCELLED';

export interface OrderRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly status: OrderStatus;
  readonly version: number;
  readonly reopenedAt: string | null;
  readonly updatedAt: string;
}

export interface ReopenOrderRequest {
  readonly orderId: string;
  readonly tenantId: string;
  readonly reason: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

export interface ReopenOrderResponse {
  readonly orderId: string;
  readonly status: OrderStatus;
  readonly version: number;
  readonly reopenedAt: string;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'INVALID_STATE_TRANSITION'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface ServiceError {
  readonly ok: false;
  readonly code: ErrorCode;
  readonly message: string;
}

export interface ServiceSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export type ServiceResult<T> = ServiceSuccess<T> | ServiceError;

export interface OrderRepo {
  findById(tenantId: string, orderId: string): Promise<OrderRecord | null>;
  save(record: OrderRecord): Promise<void>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<ReopenOrderResponse | null>;
  put(tenantId: string, key: string, response: ReopenOrderResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface ReopenDeps {
  readonly orders: OrderRepo;
  readonly idempotency: IdempotencyRepo;
  readonly clock: Clock;
}

const REOPENABLE_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>(['CONFIRMED', 'CLOSED']);

const ORDER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TENANT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;

function fail(code: ErrorCode, message: string): ServiceError {
  return { ok: false, code, message };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateReopenRequest(input: unknown): ServiceResult<ReopenOrderRequest> {
  if (typeof input !== 'object' || input === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw['orderId']) || !ORDER_ID_PATTERN.test(raw['orderId'])) {
    return fail('INVALID_ARGUMENT', 'orderId must match /^[A-Za-z0-9_-]{1,64}$/');
  }
  if (!isNonEmptyString(raw['tenantId']) || !TENANT_ID_PATTERN.test(raw['tenantId'])) {
    return fail('INVALID_ARGUMENT', 'tenantId must match /^[A-Za-z0-9_-]{1,64}$/');
  }
  if (!isNonEmptyString(raw['reason']) || raw['reason'].length > 512) {
    return fail('INVALID_ARGUMENT', 'reason must be a non-empty string of at most 512 chars');
  }
  if (typeof raw['expectedVersion'] !== 'number' || !Number.isInteger(raw['expectedVersion']) || raw['expectedVersion'] < 0) {
    return fail('INVALID_ARGUMENT', 'expectedVersion must be a non-negative integer');
  }
  if (!isNonEmptyString(raw['idempotencyKey']) || !IDEMPOTENCY_KEY_PATTERN.test(raw['idempotencyKey'])) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must match /^[A-Za-z0-9:_-]{8,128}$/');
  }

  return {
    ok: true,
    value: {
      orderId: raw['orderId'],
      tenantId: raw['tenantId'],
      reason: raw['reason'].trim(),
      expectedVersion: raw['expectedVersion'],
      idempotencyKey: raw['idempotencyKey'],
    },
  };
}

export async function reopenOrder(
  deps: ReopenDeps,
  request: ReopenOrderRequest,
): Promise<ServiceResult<ReopenOrderResponse>> {
  const replay = await deps.idempotency.get(request.tenantId, request.idempotencyKey);
  if (replay !== null) {
    if (replay.orderId !== request.orderId) {
      return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey already used for a different order');
    }
    return { ok: true, value: { ...replay, idempotentReplay: true } };
  }

  const order = await deps.orders.findById(request.tenantId, request.orderId);
  if (order === null) {
    return fail('ORDER_NOT_FOUND', `order ${request.orderId} not found for tenant ${request.tenantId}`);
  }
  if (order.version !== request.expectedVersion) {
    return fail(
      'VERSION_CONFLICT',
      `expected version ${request.expectedVersion} but current version is ${order.version}`,
    );
  }
  if (!REOPENABLE_STATUSES.has(order.status)) {
    return fail(
      'INVALID_STATE_TRANSITION',
      `order in status ${order.status} cannot be reopened`,
    );
  }

  const nowIso = deps.clock.now().toISOString();
  const updated: OrderRecord = {
    ...order,
    status: 'SUBMITTED',
    version: order.version + 1,
    reopenedAt: nowIso,
    updatedAt: nowIso,
  };
  await deps.orders.save(updated);

  const response: ReopenOrderResponse = {
    orderId: updated.id,
    status: updated.status,
    version: updated.version,
    reopenedAt: nowIso,
    idempotentReplay: false,
  };
  await deps.idempotency.put(request.tenantId, request.idempotencyKey, response);
  return { ok: true, value: response };
}

export interface HandlerContext {
  readonly deps: ReopenDeps;
  readonly traceId?: string;
}

export interface HandlerResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export async function handleOrderReopen(
  ctx: HandlerContext,
  rawInput: unknown,
): Promise<HandlerResult> {
  const traceId = ctx.traceId ?? randomUUID();
  const validated = validateReopenRequest(rawInput);
  if (!validated.ok) {
    return {
      status: 400,
      body: { ok: false, code: validated.code, message: validated.message, traceId },
    };
  }

  const result = await reopenOrder(ctx.deps, validated.value);
  if (!result.ok) {
    const statusByCode: Record<ErrorCode, number> = {
      INVALID_ARGUMENT: 400,
      ORDER_NOT_FOUND: 404,
      INVALID_STATE_TRANSITION: 409,
      VERSION_CONFLICT: 409,
      IDEMPOTENCY_CONFLICT: 409,
    };
    return {
      status: statusByCode[result.code],
      body: { ok: false, code: result.code, message: result.message, traceId },
    };
  }

  return {
    status: 200,
    body: {
      ok: true,
      data: result.value,
      traceId,
    },
  };
}
