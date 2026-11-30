import { randomUUID } from 'node:crypto';

export type PaymentAllocationStatus = 'ALLOCATED' | 'CANCELLED';

export interface PaymentAllocationRecord {
  readonly allocationId: string;
  readonly paymentId: string;
  readonly invoiceId: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly status: PaymentAllocationStatus;
  readonly version: number;
  readonly cancelledAt: string | null;
  readonly cancelReason: string | null;
}

export interface CancelAllocationRequest {
  readonly allocationId: string;
  readonly reason: string;
  readonly expectedVersion?: number;
  readonly idempotencyKey: string;
}

export interface CancelAllocationResponse {
  readonly allocationId: string;
  readonly paymentId: string;
  readonly status: PaymentAllocationStatus;
  readonly version: number;
  readonly cancelledAt: string | null;
  readonly idempotentReplay: boolean;
}

export type PaymentErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL';

export class PaymentError extends Error {
  public readonly code: PaymentErrorCode;
  public readonly details: Record<string, unknown>;

  public constructor(code: PaymentErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
    this.details = details;
  }
}

export interface AllocationRepo {
  findById(allocationId: string): Promise<PaymentAllocationRecord | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<PaymentAllocationRecord | null>;
  saveCancellation(
    allocationId: string,
    expectedVersion: number,
    reason: string,
    idempotencyKey: string,
    cancelledAt: string,
  ): Promise<PaymentAllocationRecord>;
}

export class InMemoryAllocationRepo implements AllocationRepo {
  private readonly records = new Map<string, PaymentAllocationRecord>();
  private readonly idempotency = new Map<string, string>();

  public seed(record: PaymentAllocationRecord): void {
    this.records.set(record.allocationId, record);
  }

  public async findById(allocationId: string): Promise<PaymentAllocationRecord | null> {
    return this.records.get(allocationId) ?? null;
  }

  public async findByIdempotencyKey(idempotencyKey: string): Promise<PaymentAllocationRecord | null> {
    const allocationId = this.idempotency.get(idempotencyKey);
    if (allocationId === undefined) {
      return null;
    }
    return this.records.get(allocationId) ?? null;
  }

  public async saveCancellation(
    allocationId: string,
    expectedVersion: number,
    reason: string,
    idempotencyKey: string,
    cancelledAt: string,
  ): Promise<PaymentAllocationRecord> {
    const current = this.records.get(allocationId);
    if (current === undefined) {
      throw new PaymentError('NOT_FOUND', 'allocation not found', { allocationId });
    }
    if (current.version !== expectedVersion) {
      throw new PaymentError('CONFLICT', 'version mismatch', {
        allocationId,
        expectedVersion,
        actualVersion: current.version,
      });
    }
    const next: PaymentAllocationRecord = {
      ...current,
      status: 'CANCELLED',
      version: current.version + 1,
      cancelledAt,
      cancelReason: reason,
    };
    this.records.set(allocationId, next);
    this.idempotency.set(idempotencyKey, allocationId);
    return next;
  }
}

const ALLOCATION_ID_PATTERN = /^[A-Za-z0-9_-]{6,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;
const MAX_REASON_LENGTH = 512;

function assertString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PaymentError('INVALID_ARGUMENT', `${field} must be a non-empty string`, { field });
  }
  return value;
}

export function validateCancelAllocationRequest(input: unknown): CancelAllocationRequest {
  if (typeof input !== 'object' || input === null) {
    throw new PaymentError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  const allocationId = assertString(raw['allocationId'], 'allocationId');
  if (!ALLOCATION_ID_PATTERN.test(allocationId)) {
    throw new PaymentError('INVALID_ARGUMENT', 'allocationId has invalid format', { allocationId });
  }

  const reason = assertString(raw['reason'], 'reason');
  if (reason.length > MAX_REASON_LENGTH) {
    throw new PaymentError('INVALID_ARGUMENT', 'reason exceeds max length', {
      maxLength: MAX_REASON_LENGTH,
    });
  }

  const idempotencyKey = assertString(raw['idempotencyKey'], 'idempotencyKey');
  if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    throw new PaymentError('INVALID_ARGUMENT', 'idempotencyKey has invalid format', { idempotencyKey });
  }

  const expectedVersionRaw = raw['expectedVersion'];
  let expectedVersion: number | undefined;
  if (expectedVersionRaw !== undefined && expectedVersionRaw !== null) {
    if (typeof expectedVersionRaw !== 'number' || !Number.isInteger(expectedVersionRaw) || expectedVersionRaw < 0) {
      throw new PaymentError('INVALID_ARGUMENT', 'expectedVersion must be a non-negative integer', {
        expectedVersion: expectedVersionRaw,
      });
    }
    expectedVersion = expectedVersionRaw;
  }

  return { allocationId, reason, idempotencyKey, ...(expectedVersion === undefined ? {} : { expectedVersion }) };
}

export interface CancelAllocationDeps {
  readonly repo: AllocationRepo;
  readonly now?: () => Date;
  readonly newTraceId?: () => string;
}

export interface HandlerResult {
  readonly status: number;
  readonly body: CancelAllocationResponse | { code: PaymentErrorCode; message: string; details: Record<string, unknown> };
  readonly traceId: string;
}

export class CancelAllocationService {
  private readonly repo: AllocationRepo;
  private readonly now: () => Date;

  public constructor(deps: CancelAllocationDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
  }

  public async cancel(req: CancelAllocationRequest): Promise<CancelAllocationResponse> {
    const replay = await this.repo.findByIdempotencyKey(req.idempotencyKey);
    if (replay !== null) {
      if (replay.allocationId !== req.allocationId) {
        throw new PaymentError('IDEMPOTENCY_CONFLICT', 'idempotency key reused for another allocation', {
          idempotencyKey: req.idempotencyKey,
          allocationId: req.allocationId,
          boundAllocationId: replay.allocationId,
        });
      }
      return {
        allocationId: replay.allocationId,
        paymentId: replay.paymentId,
        status: replay.status,
        version: replay.version,
        cancelledAt: replay.cancelledAt,
        idempotentReplay: true,
      };
    }

    const current = await this.repo.findById(req.allocationId);
    if (current === null) {
      throw new PaymentError('NOT_FOUND', 'allocation not found', { allocationId: req.allocationId });
    }
    if (current.status === 'CANCELLED') {
      return {
        allocationId: current.allocationId,
        paymentId: current.paymentId,
        status: current.status,
        version: current.version,
        cancelledAt: current.cancelledAt,
        idempotentReplay: true,
      };
    }

    const expectedVersion = req.expectedVersion ?? current.version;
    const cancelledAt = this.now().toISOString();
    const updated = await this.repo.saveCancellation(
      req.allocationId,
      expectedVersion,
      req.reason,
      req.idempotencyKey,
      cancelledAt,
    );

    return {
      allocationId: updated.allocationId,
      paymentId: updated.paymentId,
      status: updated.status,
      version: updated.version,
      cancelledAt: updated.cancelledAt,
      idempotentReplay: false,
    };
  }
}

export function createCancelAllocationHandler(deps: CancelAllocationDeps) {
  const service = new CancelAllocationService(deps);
  const newTraceId = deps.newTraceId ?? (() => randomUUID());

  return async function handleCancelAllocation(input: unknown): Promise<HandlerResult> {
    const traceId = newTraceId();
    try {
      const req = validateCancelAllocationRequest(input);
      const body = await service.cancel(req);
      return { status: 200, body, traceId };
    } catch (err) {
      if (err instanceof PaymentError) {
        const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'INVALID_ARGUMENT' ? 400 : err.code === 'INTERNAL' ? 500 : 409;
        return { status, body: { code: err.code, message: err.message, details: err.details }, traceId };
      }
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { status: 500, body: { code: 'INTERNAL', message, details: {} }, traceId };
    }
  };
}
