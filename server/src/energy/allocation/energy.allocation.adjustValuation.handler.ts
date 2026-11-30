import { randomUUID } from 'node:crypto';

export type AdjustValuationErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ALLOCATION_NOT_FOUND'
  | 'VALUATION_CONFLICT'
  | 'IDEMPOTENT_REPLAY'
  | 'INTERNAL_ERROR';

export interface AdjustValuationRequest {
  readonly allocationId: string;
  readonly valuation: number;
  readonly currency: string;
  readonly reason: string;
  readonly idempotencyKey: string;
  readonly operatorId: string;
}

export interface AdjustValuationResponse {
  readonly adjustmentId: string;
  readonly allocationId: string;
  readonly previousValuation: number;
  readonly valuation: number;
  readonly currency: string;
  readonly reason: string;
  readonly operatorId: string;
  readonly adjustedAt: string;
  readonly idempotencyKey: string;
}

export interface AllocationRecord {
  readonly allocationId: string;
  readonly valuation: number;
  readonly currency: string;
  readonly version: number;
}

export interface AdjustmentRecord extends AdjustValuationResponse {
  readonly version: number;
}

export interface AllocationRepo {
  findById(allocationId: string): Promise<AllocationRecord | null>;
  save(record: AllocationRecord): Promise<void>;
}

export interface AdjustmentRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<AdjustmentRecord | null>;
  insert(record: AdjustmentRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export class AdjustValuationError extends Error {
  public readonly code: AdjustValuationErrorCode;
  public readonly status: number;

  constructor(code: AdjustValuationErrorCode, message: string, status: number) {
    super(message);
    this.name = 'AdjustValuationError';
    this.code = code;
    this.status = status;
  }
}

export interface AdjustValuationDeps {
  readonly allocationRepo: AllocationRepo;
  readonly adjustmentRepo: AdjustmentRepo;
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
}

const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(
  source: Record<string, unknown>,
  field: string,
  pattern: RegExp,
  maxLen: number,
): string {
  const raw = source[field];
  if (typeof raw !== 'string') {
    throw new AdjustValuationError('INVALID_ARGUMENT', `field '${field}' must be a string`, 400);
  }
  const value = raw.trim();
  if (value.length === 0 || value.length > maxLen || !pattern.test(value)) {
    throw new AdjustValuationError('INVALID_ARGUMENT', `field '${field}' has invalid format`, 400);
  }
  return value;
}

function requireFiniteNumber(source: Record<string, unknown>, field: string): number {
  const raw = source[field];
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new AdjustValuationError('INVALID_ARGUMENT', `field '${field}' must be a finite number`, 400);
  }
  if (raw < 0) {
    throw new AdjustValuationError('INVALID_ARGUMENT', `field '${field}' must be non-negative`, 400);
  }
  return raw;
}

export function validateAdjustValuationRequest(input: unknown): AdjustValuationRequest {
  if (!isPlainObject(input)) {
    throw new AdjustValuationError('INVALID_ARGUMENT', 'request body must be an object', 400);
  }
  const allocationId = requireString(input, 'allocationId', ID_PATTERN, 64);
  const valuation = requireFiniteNumber(input, 'valuation');
  const currency = requireString(input, 'currency', CURRENCY_PATTERN, 3);
  const reason = requireString(input, 'reason', /^[\s\S]+$/, 512);
  const idempotencyKey = requireString(input, 'idempotencyKey', IDEMPOTENCY_PATTERN, 128);
  const operatorId = requireString(input, 'operatorId', ID_PATTERN, 64);
  return { allocationId, valuation, currency, reason, idempotencyKey, operatorId };
}

export class AdjustValuationService {
  private readonly allocationRepo: AllocationRepo;
  private readonly adjustmentRepo: AdjustmentRepo;
  private readonly clock: Clock;
  private readonly idGenerator: IdGenerator;

  constructor(deps: AdjustValuationDeps) {
    this.allocationRepo = deps.allocationRepo;
    this.adjustmentRepo = deps.adjustmentRepo;
    this.clock = deps.clock ?? { now: () => new Date() };
    this.idGenerator = deps.idGenerator ?? { next: () => randomUUID() };
  }

  async adjust(request: AdjustValuationRequest): Promise<AdjustValuationResponse> {
    const existing = await this.adjustmentRepo.findByIdempotencyKey(request.idempotencyKey);
    if (existing !== null) {
      if (
        existing.allocationId !== request.allocationId ||
        existing.valuation !== request.valuation ||
        existing.currency !== request.currency
      ) {
        throw new AdjustValuationError(
          'IDEMPOTENT_REPLAY',
          'idempotencyKey already used with different payload',
          409,
        );
      }
      return toResponse(existing);
    }

    const allocation = await this.allocationRepo.findById(request.allocationId);
    if (allocation === null) {
      throw new AdjustValuationError('ALLOCATION_NOT_FOUND', 'allocation not found', 404);
    }
    if (allocation.currency !== request.currency) {
      throw new AdjustValuationError(
        'VALUATION_CONFLICT',
        'currency mismatch with allocation',
        409,
      );
    }

    const adjustedAt = this.clock.now().toISOString();
    const record: AdjustmentRecord = {
      adjustmentId: this.idGenerator.next(),
      allocationId: allocation.allocationId,
      previousValuation: allocation.valuation,
      valuation: request.valuation,
      currency: request.currency,
      reason: request.reason,
      operatorId: request.operatorId,
      adjustedAt,
      idempotencyKey: request.idempotencyKey,
      version: allocation.version + 1,
    };

    await this.adjustmentRepo.insert(record);
    await this.allocationRepo.save({
      allocationId: allocation.allocationId,
      valuation: record.valuation,
      currency: allocation.currency,
      version: record.version,
    });

    return toResponse(record);
  }
}

function toResponse(record: AdjustmentRecord): AdjustValuationResponse {
  return {
    adjustmentId: record.adjustmentId,
    allocationId: record.allocationId,
    previousValuation: record.previousValuation,
    valuation: record.valuation,
    currency: record.currency,
    reason: record.reason,
    operatorId: record.operatorId,
    adjustedAt: record.adjustedAt,
    idempotencyKey: record.idempotencyKey,
  };
}

export interface HandlerResult {
  readonly status: number;
  readonly body: AdjustValuationResponse | { code: AdjustValuationErrorCode; message: string };
}

export interface AdjustValuationHandler {
  handle(input: unknown): Promise<HandlerResult>;
}

export function createAdjustValuationHandler(deps: AdjustValuationDeps): AdjustValuationHandler {
  const service = new AdjustValuationService(deps);
  return {
    async handle(input: unknown): Promise<HandlerResult> {
      try {
        const request = validateAdjustValuationRequest(input);
        const response = await service.adjust(request);
        return { status: 200, body: response };
      } catch (error) {
        if (error instanceof AdjustValuationError) {
          return { status: error.status, body: { code: error.code, message: error.message } };
        }
        return {
          status: 500,
          body: { code: 'INTERNAL_ERROR', message: 'unexpected internal error' },
        };
      }
    },
  };
}
