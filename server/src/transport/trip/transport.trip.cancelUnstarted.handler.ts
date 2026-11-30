import { createHash, randomUUID } from 'node:crypto';

export type TripStatus = 'SCHEDULED' | 'STARTED' | 'COMPLETED' | 'CANCELLED';

export interface TripRecord {
  tripId: string;
  tenantId: string;
  status: TripStatus;
  startedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  version: number;
}

export interface CancelUnstartedRequest {
  tenantId: string;
  tripId: string;
  reason: string;
  idempotencyKey: string;
  operatorId: string;
}

export interface CancelUnstartedResponse {
  tripId: string;
  status: TripStatus;
  cancelledAt: string;
  cancelReason: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'TRIP_NOT_FOUND'
  | 'TRIP_ALREADY_STARTED'
  | 'TRIP_NOT_CANCELLABLE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export class TransportError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
    this.status = status ?? defaultStatusFor(code);
    Object.setPrototypeOf(this, TransportError.prototype);
  }
}

function defaultStatusFor(code: ErrorCode): number {
  switch (code) {
    case 'INVALID_REQUEST':
      return 400;
    case 'TRIP_NOT_FOUND':
      return 404;
    case 'TRIP_ALREADY_STARTED':
      return 409;
    case 'TRIP_NOT_CANCELLABLE':
      return 409;
    case 'IDEMPOTENCY_CONFLICT':
      return 409;
    case 'INTERNAL_ERROR':
      return 500;
    default:
      return 500;
  }
}

export interface TripRepo {
  findById(tenantId: string, tripId: string): Promise<TripRecord | null>;
  save(record: TripRecord): Promise<void>;
}

export interface IdempotencyRepo {
  get(
    tenantId: string,
    key: string,
  ): Promise<{ requestHash: string; response: CancelUnstartedResponse } | null>;
  put(
    tenantId: string,
    key: string,
    requestHash: string,
    response: CancelUnstartedResponse,
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  tripRepo: TripRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateRequest(input: unknown): CancelUnstartedRequest {
  if (input == null || typeof input !== 'object') {
    throw new TransportError('INVALID_REQUEST', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  const tenantId = raw['tenantId'];
  const tripId = raw['tripId'];
  const reason = raw['reason'];
  const idempotencyKey = raw['idempotencyKey'];
  const operatorId = raw['operatorId'];

  if (!isNonEmptyString(tenantId)) {
    throw new TransportError('INVALID_REQUEST', 'tenantId is required');
  }
  if (!isNonEmptyString(tripId)) {
    throw new TransportError('INVALID_REQUEST', 'tripId is required');
  }
  if (!isNonEmptyString(reason)) {
    throw new TransportError('INVALID_REQUEST', 'reason is required');
  }
  if (!isNonEmptyString(idempotencyKey)) {
    throw new TransportError('INVALID_REQUEST', 'idempotencyKey is required');
  }
  if (!isNonEmptyString(operatorId)) {
    throw new TransportError('INVALID_REQUEST', 'operatorId is required');
  }

  return {
    tenantId: tenantId.trim(),
    tripId: tripId.trim(),
    reason: reason.trim(),
    idempotencyKey: idempotencyKey.trim(),
    operatorId: operatorId.trim(),
  };
}

function computeRequestHash(req: CancelUnstartedRequest): string {
  const canonical = JSON.stringify({
    tenantId: req.tenantId,
    tripId: req.tripId,
    reason: req.reason,
    operatorId: req.operatorId,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export async function cancelUnstartedTrip(
  input: unknown,
  deps: HandlerDeps,
): Promise<CancelUnstartedResponse> {
  const req = validateRequest(input);
  const requestHash = computeRequestHash(req);

  const existing = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (existing !== null) {
    if (existing.requestHash !== requestHash) {
      throw new TransportError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey reused with different request payload',
      );
    }
    return { ...existing.response, idempotentReplay: true };
  }

  const trip = await deps.tripRepo.findById(req.tenantId, req.tripId);
  if (trip === null) {
    throw new TransportError('TRIP_NOT_FOUND', `trip ${req.tripId} not found`);
  }
  if (trip.status === 'STARTED' || trip.startedAt !== null) {
    throw new TransportError(
      'TRIP_ALREADY_STARTED',
      `trip ${req.tripId} already started and cannot be cancelled as unstarted`,
    );
  }
  if (trip.status !== 'SCHEDULED') {
    throw new TransportError(
      'TRIP_NOT_CANCELLABLE',
      `trip ${req.tripId} in status ${trip.status} cannot be cancelled`,
    );
  }

  const now = deps.clock.now();
  const cancelledAt = now.toISOString();

  const updated: TripRecord = {
    ...trip,
    status: 'CANCELLED',
    cancelledAt,
    cancelReason: req.reason,
    version: trip.version + 1,
  };
  await deps.tripRepo.save(updated);

  const response: CancelUnstartedResponse = {
    tripId: updated.tripId,
    status: updated.status,
    cancelledAt,
    cancelReason: req.reason,
    idempotentReplay: false,
  };

  await deps.idempotencyRepo.put(
    req.tenantId,
    req.idempotencyKey,
    requestHash,
    response,
  );

  return response;
}

export interface HttpLikeRequest {
  body: unknown;
  headers: Record<string, string | undefined>;
}

export interface HttpLikeResponse {
  status: number;
  body: unknown;
}

export async function handleCancelUnstartedTrip(
  httpReq: HttpLikeRequest,
  deps: HandlerDeps,
): Promise<HttpLikeResponse> {
  try {
    const headerKey = httpReq.headers['idempotency-key'] ?? httpReq.headers['Idempotency-Key'];
    let body: unknown = httpReq.body;
    if (body != null && typeof body === 'object' && isNonEmptyString(headerKey)) {
      const raw = body as Record<string, unknown>;
      if (!isNonEmptyString(raw['idempotencyKey'])) {
        body = { ...raw, idempotencyKey: headerKey };
      }
    }

    const result = await cancelUnstartedTrip(body, deps);
    return { status: 200, body: result };
  } catch (err) {
    if (err instanceof TransportError) {
      return {
        status: err.status,
        body: { ok: false, error: { code: err.code, message: err.message } },
      };
    }
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      status: 500,
      body: { ok: false, error: { code: 'INTERNAL_ERROR', message } },
    };
  }
}

export function newIdempotencyKey(): string {
  return randomUUID();
}
