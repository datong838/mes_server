import { randomUUID } from 'node:crypto';

export type DisposeReason =
  | 'DAMAGED'
  | 'EXPIRED'
  | 'QUALITY_ISSUE'
  | 'CUSTOMER_REQUEST'
  | 'OTHER';

export interface ReturnDisposeRequest {
  returnId: string;
  reason: DisposeReason;
  quantity: number;
  operatorId: string;
  idempotencyKey: string;
  note?: string;
}

export interface ReturnDisposeResponse {
  disposeId: string;
  returnId: string;
  reason: DisposeReason;
  quantity: number;
  operatorId: string;
  status: 'DISPOSED';
  disposedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'RETURN_NOT_FOUND'
  | 'RETURN_CLOSED'
  | 'QUANTITY_EXCEEDED'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface ReturnRecord {
  returnId: string;
  tenantId: string;
  remainingQuantity: number;
  status: 'OPEN' | 'CLOSED';
}

export interface DisposeRecord {
  disposeId: string;
  returnId: string;
  tenantId: string;
  reason: DisposeReason;
  quantity: number;
  operatorId: string;
  note?: string;
  status: 'DISPOSED';
  disposedAt: string;
  idempotencyKey: string;
}

export interface ReturnRepo {
  findReturn(tenantId: string, returnId: string): Promise<ReturnRecord | null>;
  findDisposeByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<DisposeRecord | null>;
  insertDispose(record: DisposeRecord): Promise<void>;
  decrementReturnQuantity(
    tenantId: string,
    returnId: string,
    quantity: number,
  ): Promise<boolean>;
}

export interface DisposeServiceDeps {
  repo: ReturnRepo;
  now?: () => Date;
  newId?: () => string;
}

const DISPOSE_REASONS: readonly DisposeReason[] = [
  'DAMAGED',
  'EXPIRED',
  'QUALITY_ISSUE',
  'CUSTOMER_REQUEST',
  'OTHER',
];

function isDisposeReason(value: unknown): value is DisposeReason {
  return (
    typeof value === 'string' &&
    (DISPOSE_REASONS as readonly string[]).includes(value)
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function invalid(message: string, details?: Record<string, unknown>): HandlerError {
  const error: HandlerError = { code: 'INVALID_ARGUMENT', message };
  if (details !== undefined) {
    error.details = details;
  }
  return error;
}

export function validateDisposeRequest(
  input: unknown,
): HandlerResult<ReturnDisposeResponse> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: invalid('request body must be an object') };
  }

  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.returnId)) {
    return { ok: false, error: invalid('returnId is required') };
  }
  if (!isDisposeReason(raw.reason)) {
    return {
      ok: false,
      error: invalid('reason is invalid', { allowed: DISPOSE_REASONS }),
    };
  }
  if (!isPositiveInteger(raw.quantity)) {
    return { ok: false, error: invalid('quantity must be a positive integer') };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, error: invalid('operatorId is required') };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: invalid('idempotencyKey is required') };
  }
  if (raw.note !== undefined && typeof raw.note !== 'string') {
    return { ok: false, error: invalid('note must be a string') };
  }

  const request: ReturnDisposeRequest = {
    returnId: raw.returnId,
    reason: raw.reason,
    quantity: raw.quantity,
    operatorId: raw.operatorId,
    idempotencyKey: raw.idempotencyKey,
  };
  if (typeof raw.note === 'string') {
    request.note = raw.note;
  }

  const response: ReturnDisposeResponse = {
    disposeId: '',
    returnId: request.returnId,
    reason: request.reason,
    quantity: request.quantity,
    operatorId: request.operatorId,
    status: 'DISPOSED',
    disposedAt: '',
  };

  return { ok: true, data: response };
}

function toResponse(record: DisposeRecord): ReturnDisposeResponse {
  return {
    disposeId: record.disposeId,
    returnId: record.returnId,
    reason: record.reason,
    quantity: record.quantity,
    operatorId: record.operatorId,
    status: 'DISPOSED',
    disposedAt: record.disposedAt,
  };
}

export class DisposeService {
  private readonly repo: ReturnRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: DisposeServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  async dispose(
    tenantId: string,
    request: ReturnDisposeRequest,
  ): Promise<HandlerResult<ReturnDisposeResponse>> {
    if (!isNonEmptyString(tenantId)) {
      return { ok: false, error: invalid('tenantId is required') };
    }

    const existing = await this.repo.findDisposeByIdempotencyKey(
      tenantId,
      request.idempotencyKey,
    );
    if (existing !== null) {
      return { ok: true, data: toResponse(existing) };
    }

    const returnRecord = await this.repo.findReturn(tenantId, request.returnId);
    if (returnRecord === null) {
      return {
        ok: false,
        error: {
          code: 'RETURN_NOT_FOUND',
          message: `return ${request.returnId} not found`,
        },
      };
    }
    if (returnRecord.status === 'CLOSED') {
      return {
        ok: false,
        error: {
          code: 'RETURN_CLOSED',
          message: `return ${request.returnId} is closed`,
        },
      };
    }
    if (request.quantity > returnRecord.remainingQuantity) {
      return {
        ok: false,
        error: {
          code: 'QUANTITY_EXCEEDED',
          message: 'quantity exceeds remaining quantity',
          details: {
            requested: request.quantity,
            remaining: returnRecord.remainingQuantity,
          },
        },
      };
    }

    const decremented = await this.repo.decrementReturnQuantity(
      tenantId,
      request.returnId,
      request.quantity,
    );
    if (!decremented) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'concurrent modification detected, please retry',
        },
      };
    }

    const record: DisposeRecord = {
      disposeId: this.newId(),
      returnId: request.returnId,
      tenantId,
      reason: request.reason,
      quantity: request.quantity,
      operatorId: request.operatorId,
      status: 'DISPOSED',
      disposedAt: this.now().toISOString(),
      idempotencyKey: request.idempotencyKey,
    };
    if (request.note !== undefined) {
      record.note = request.note;
    }

    await this.repo.insertDispose(record);

    return { ok: true, data: toResponse(record) };
  }
}

export interface HandlerContext {
  tenantId: string;
}

export function createDisposeHandler(deps: DisposeServiceDeps) {
  const service = new DisposeService(deps);

  return async function handleDispose(
    ctx: HandlerContext,
    input: unknown,
  ): Promise<HandlerResult<ReturnDisposeResponse>> {
    if (ctx == null || typeof ctx !== 'object' || !isNonEmptyString(ctx.tenantId)) {
      return { ok: false, error: invalid('tenantId is required') };
    }

    const validated = validateDisposeRequest(input);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated;
    }

    const raw = input as Record<string, unknown>;
    const request: ReturnDisposeRequest = {
      returnId: raw.returnId as string,
      reason: raw.reason as DisposeReason,
      quantity: raw.quantity as number,
      operatorId: raw.operatorId as string,
      idempotencyKey: raw.idempotencyKey as string,
    };
    if (typeof raw.note === 'string') {
      request.note = raw.note;
    }

    try {
      return await service.dispose(ctx.tenantId, request);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message },
      };
    }
  };
}
