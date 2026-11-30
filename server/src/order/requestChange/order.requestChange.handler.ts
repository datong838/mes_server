import { randomUUID } from 'node:crypto';

export type OrderStatus = 'CREATED' | 'CONFIRMED' | 'CHANGE_REQUESTED' | 'CANCELLED';

export interface OrderRecord {
  orderId: string;
  tenantId: string;
  status: OrderStatus;
  version: number;
  updatedAt: string;
}

export interface ChangeRequestRecord {
  changeRequestId: string;
  orderId: string;
  tenantId: string;
  reason: string;
  requestedBy: string;
  idempotencyKey: string;
  createdAt: string;
}

export interface RequestChangeInput {
  tenantId: string;
  orderId: string;
  reason: string;
  requestedBy: string;
  idempotencyKey: string;
}

export interface RequestChangeResult {
  changeRequestId: string;
  orderId: string;
  status: OrderStatus;
  idempotentReplay: boolean;
  createdAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_STATE_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export class OrderError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'OrderError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export interface OrderRepo {
  findById(tenantId: string, orderId: string): Promise<OrderRecord | null>;
  updateStatus(
    tenantId: string,
    orderId: string,
    expectedVersion: number,
    nextStatus: OrderStatus,
  ): Promise<OrderRecord>;
}

export interface ChangeRequestRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ChangeRequestRecord | null>;
  insert(record: ChangeRequestRecord): Promise<ChangeRequestRecord>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  orderRepo: OrderRepo;
  changeRequestRepo: ChangeRequestRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const REASON_MIN = 1;
const REASON_MAX = 500;

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OrderError('INVALID_ARGUMENT', `${field} must be a non-empty string`, { field });
  }
  return value.trim();
}

function assertId(value: unknown, field: string): string {
  const v = assertNonEmptyString(value, field);
  if (!ID_PATTERN.test(v)) {
    throw new OrderError('INVALID_ARGUMENT', `${field} has invalid format`, { field });
  }
  return v;
}

function assertReason(value: unknown): string {
  const v = assertNonEmptyString(value, 'reason');
  if (v.length < REASON_MIN || v.length > REASON_MAX) {
    throw new OrderError('INVALID_ARGUMENT', 'reason length out of range', {
      field: 'reason',
      min: REASON_MIN,
      max: REASON_MAX,
    });
  }
  return v;
}

export function validateRequestChangeInput(raw: unknown): RequestChangeInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new OrderError('INVALID_ARGUMENT', 'payload must be an object');
  }
  const obj = raw as Record<string, unknown>;
  return {
    tenantId: assertId(obj.tenantId, 'tenantId'),
    orderId: assertId(obj.orderId, 'orderId'),
    reason: assertReason(obj.reason),
    requestedBy: assertId(obj.requestedBy, 'requestedBy'),
    idempotencyKey: assertId(obj.idempotencyKey, 'idempotencyKey'),
  };
}

const ALLOWED_SOURCE_STATUS: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  'CREATED',
  'CONFIRMED',
]);

export class RequestChangeService {
  private readonly orderRepo: OrderRepo;
  private readonly changeRequestRepo: ChangeRequestRepo;
  private readonly clock: Clock;
  private readonly idGenerator: IdGenerator;

  constructor(deps: HandlerDeps) {
    this.orderRepo = deps.orderRepo;
    this.changeRequestRepo = deps.changeRequestRepo;
    this.clock = deps.clock ?? { now: () => new Date() };
    this.idGenerator = deps.idGenerator ?? { next: () => randomUUID() };
  }

  async requestChange(input: RequestChangeInput): Promise<RequestChangeResult> {
    const existing = await this.changeRequestRepo.findByIdempotencyKey(
      input.tenantId,
      input.idempotencyKey,
    );
    if (existing !== null) {
      if (existing.orderId !== input.orderId) {
        throw new OrderError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used for another order',
          { idempotencyKey: input.idempotencyKey },
        );
      }
      const order = await this.orderRepo.findById(input.tenantId, input.orderId);
      return {
        changeRequestId: existing.changeRequestId,
        orderId: existing.orderId,
        status: order !== null ? order.status : 'CHANGE_REQUESTED',
        idempotentReplay: true,
        createdAt: existing.createdAt,
      };
    }

    const order = await this.orderRepo.findById(input.tenantId, input.orderId);
    if (order === null) {
      throw new OrderError('ORDER_NOT_FOUND', 'order not found', { orderId: input.orderId });
    }
    if (!ALLOWED_SOURCE_STATUS.has(order.status)) {
      throw new OrderError('ORDER_STATE_CONFLICT', 'order status does not allow change request', {
        orderId: order.orderId,
        status: order.status,
      });
    }

    const now = this.clock.now();
    const createdAt = now.toISOString();
    const changeRequestId = this.idGenerator.next();

    const record: ChangeRequestRecord = {
      changeRequestId,
      orderId: order.orderId,
      tenantId: input.tenantId,
      reason: input.reason,
      requestedBy: input.requestedBy,
      idempotencyKey: input.idempotencyKey,
      createdAt,
    };

    const inserted = await this.changeRequestRepo.insert(record);
    const updated = await this.orderRepo.updateStatus(
      input.tenantId,
      order.orderId,
      order.version,
      'CHANGE_REQUESTED',
    );

    return {
      changeRequestId: inserted.changeRequestId,
      orderId: updated.orderId,
      status: updated.status,
      idempotentReplay: false,
      createdAt: inserted.createdAt,
    };
  }
}

export interface HandlerResponse {
  ok: boolean;
  data?: RequestChangeResult;
  error?: { code: ErrorCode; message: string; details?: Record<string, unknown> };
}

export function createRequestChangeHandler(deps: HandlerDeps) {
  const service = new RequestChangeService(deps);
  return async function handleRequestChange(raw: unknown): Promise<HandlerResponse> {
    try {
      const input = validateRequestChangeInput(raw);
      const data = await service.requestChange(input);
      return { ok: true, data };
    } catch (err) {
      if (err instanceof OrderError) {
        const error: HandlerResponse['error'] = { code: err.code, message: err.message };
        if (err.details !== undefined) {
          error.details = err.details;
        }
        return { ok: false, error };
      }
      throw err;
    }
  };
}
