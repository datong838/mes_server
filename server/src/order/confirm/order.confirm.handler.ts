import { randomUUID } from 'node:crypto';

export type OrderStatus = 'CREATED' | 'CONFIRMED' | 'CANCELLED';

export interface OrderRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly status: OrderStatus;
  readonly totalAmount: number;
  readonly currency: string;
  readonly version: number;
  readonly confirmedAt: string | null;
  readonly idempotencyKey: string | null;
}

export interface OrderRepo {
  findById(tenantId: string, orderId: string): Promise<OrderRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<OrderRecord | null>;
  confirm(
    tenantId: string,
    orderId: string,
    expectedVersion: number,
    idempotencyKey: string,
    confirmedAt: string,
  ): Promise<OrderRecord | null>;
}

export interface ConfirmRequest {
  readonly tenantId: string;
  readonly orderId: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

export interface ConfirmResponse {
  readonly orderId: string;
  readonly status: OrderStatus;
  readonly version: number;
  readonly confirmedAt: string;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_STATE_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ORDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;

export function validateConfirmRequest(input: unknown): HandlerResult<ConfirmRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  const tenantId = raw['tenantId'];
  if (typeof tenantId !== 'string' || !TENANT_ID_RE.test(tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid', details: { field: 'tenantId' } },
    };
  }

  const orderId = raw['orderId'];
  if (typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'orderId is invalid', details: { field: 'orderId' } },
    };
  }

  const expectedVersion = raw['expectedVersion'];
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isInteger(expectedVersion) ||
    expectedVersion < 1
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'expectedVersion must be a positive integer',
        details: { field: 'expectedVersion' },
      },
    };
  }

  const idempotencyKey = raw['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is invalid',
        details: { field: 'idempotencyKey' },
      },
    };
  }

  return { ok: true, value: { tenantId, orderId, expectedVersion, idempotencyKey } };
}

export interface ConfirmServiceDeps {
  readonly repo: OrderRepo;
  readonly now?: () => Date;
  readonly newTraceId?: () => string;
}

export class OrderConfirmService {
  private readonly repo: OrderRepo;
  private readonly now: () => Date;
  private readonly newTraceId: () => string;

  constructor(deps: ConfirmServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newTraceId = deps.newTraceId ?? (() => randomUUID());
  }

  async confirm(req: ConfirmRequest): Promise<HandlerResult<ConfirmResponse>> {
    const replay = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (replay !== null) {
      if (replay.id !== req.orderId) {
        return {
          ok: false,
          error: {
            code: 'ORDER_STATE_CONFLICT',
            message: 'idempotencyKey already used for another order',
            details: { orderId: replay.id },
          },
        };
      }
      if (replay.status !== 'CONFIRMED' || replay.confirmedAt === null) {
        return {
          ok: false,
          error: {
            code: 'ORDER_STATE_CONFLICT',
            message: 'idempotent record is not in confirmed state',
            details: { status: replay.status },
          },
        };
      }
      return {
        ok: true,
        value: {
          orderId: replay.id,
          status: replay.status,
          version: replay.version,
          confirmedAt: replay.confirmedAt,
          idempotentReplay: true,
        },
      };
    }

    const order = await this.repo.findById(req.tenantId, req.orderId);
    if (order === null) {
      return {
        ok: false,
        error: { code: 'ORDER_NOT_FOUND', message: 'order not found', details: { orderId: req.orderId } },
      };
    }

    if (order.status === 'CONFIRMED' && order.confirmedAt !== null) {
      return {
        ok: true,
        value: {
          orderId: order.id,
          status: order.status,
          version: order.version,
          confirmedAt: order.confirmedAt,
          idempotentReplay: true,
        },
      };
    }

    if (order.status !== 'CREATED') {
      return {
        ok: false,
        error: {
          code: 'ORDER_STATE_CONFLICT',
          message: 'order cannot be confirmed in current state',
          details: { status: order.status },
        },
      };
    }

    if (order.version !== req.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'order version mismatch',
          details: { expected: req.expectedVersion, actual: order.version },
        },
      };
    }

    const confirmedAt = this.now().toISOString();
    const updated = await this.repo.confirm(
      req.tenantId,
      req.orderId,
      req.expectedVersion,
      req.idempotencyKey,
      confirmedAt,
    );

    if (updated === null) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'concurrent modification detected while confirming order',
          details: { orderId: req.orderId },
        },
      };
    }

    return {
      ok: true,
      value: {
        orderId: updated.id,
        status: updated.status,
        version: updated.version,
        confirmedAt: updated.confirmedAt ?? confirmedAt,
        idempotentReplay: false,
      },
    };
  }

  traceId(): string {
    return this.newTraceId();
  }
}

export interface HandlerContext {
  readonly service: OrderConfirmService;
}

export async function orderConfirmHandler(
  ctx: HandlerContext,
  rawInput: unknown,
): Promise<HandlerResult<ConfirmResponse>> {
  const parsed = validateConfirmRequest(rawInput);
  if (!parsed.ok) {
    return parsed;
  }
  try {
    return await ctx.service.confirm(parsed.value);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export class InMemoryOrderRepo implements OrderRepo {
  private readonly orders = new Map<string, OrderRecord>();

  private key(tenantId: string, orderId: string): string {
    return `${tenantId}::${orderId}`;
  }

  seed(order: OrderRecord): void {
    this.orders.set(this.key(order.tenantId, order.id), order);
  }

  async findById(tenantId: string, orderId: string): Promise<OrderRecord | null> {
    return this.orders.get(this.key(tenantId, orderId)) ?? null;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<OrderRecord | null> {
    for (const order of this.orders.values()) {
      if (order.tenantId === tenantId && order.idempotencyKey === idempotencyKey) {
        return order;
      }
    }
    return null;
  }

  async confirm(
    tenantId: string,
    orderId: string,
    expectedVersion: number,
    idempotencyKey: string,
    confirmedAt: string,
  ): Promise<OrderRecord | null> {
    const current = this.orders.get(this.key(tenantId, orderId));
    if (current === undefined) {
      return null;
    }
    if (current.version !== expectedVersion || current.status !== 'CREATED') {
      return null;
    }
    const next: OrderRecord = {
      ...current,
      status: 'CONFIRMED',
      version: current.version + 1,
      confirmedAt,
      idempotencyKey,
    };
    this.orders.set(this.key(tenantId, orderId), next);
    return next;
  }
}
