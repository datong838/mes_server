import { randomUUID } from 'node:crypto';

export type TripStatus = 'planned' | 'in_progress' | 'closed' | 'cancelled';

export interface TripRecord {
  tripId: string;
  tenantId: string;
  status: TripStatus;
  closedAt: string | null;
  closeReason: string | null;
  version: number;
}

export interface CloseTripRequest {
  tenantId: string;
  tripId: string;
  closeReason?: string;
  expectedVersion?: number;
  idempotencyKey?: string;
}

export interface CloseTripResponse {
  tripId: string;
  status: TripStatus;
  closedAt: string;
  closeReason: string | null;
  version: number;
  idempotentReplay: boolean;
}

export type TransportErrorCode =
  | 'INVALID_ARGUMENT'
  | 'TRIP_NOT_FOUND'
  | 'TRIP_ALREADY_CLOSED'
  | 'TRIP_NOT_CLOSABLE'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface TransportError {
  code: TransportErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: TransportError };

export function isTransportError<T>(v: T | TransportError): v is TransportError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

export interface TripRepo {
  findById(tenantId: string, tripId: string): Promise<TripRecord | null>;
  findByIdempotencyKey(tenantId: string, key: string): Promise<CloseTripResponse | null>;
  saveClosedTrip(
    record: TripRecord,
    idempotencyKey: string | null,
    response: CloseTripResponse,
  ): Promise<void>;
}

export interface CloseTripDeps {
  repo: TripRepo;
  now?: () => Date;
  newId?: () => string;
}

export interface CloseTripService {
  closeTrip(req: CloseTripRequest): Promise<HandlerResult<CloseTripResponse>>;
}

const CLOSABLE_STATUSES: readonly TripStatus[] = ['planned', 'in_progress'];

function invalid(message: string, details?: Record<string, unknown>): TransportError {
  return details === undefined
    ? { code: 'INVALID_ARGUMENT', message }
    : { code: 'INVALID_ARGUMENT', message, details };
}

function validateRequest(req: CloseTripRequest): TransportError | null {
  if (req == null || typeof req !== 'object') {
    return invalid('request body is required');
  }
  if (typeof req.tenantId !== 'string' || req.tenantId.trim().length === 0) {
    return invalid('tenantId is required');
  }
  if (typeof req.tripId !== 'string' || req.tripId.trim().length === 0) {
    return invalid('tripId is required');
  }
  if (req.closeReason !== undefined && typeof req.closeReason !== 'string') {
    return invalid('closeReason must be a string');
  }
  if (req.closeReason !== undefined && req.closeReason.length > 500) {
    return invalid('closeReason exceeds max length 500');
  }
  if (req.expectedVersion !== undefined) {
    if (typeof req.expectedVersion !== 'number' || !Number.isInteger(req.expectedVersion)) {
      return invalid('expectedVersion must be an integer');
    }
    if (req.expectedVersion < 0) {
      return invalid('expectedVersion must be >= 0');
    }
  }
  if (req.idempotencyKey !== undefined) {
    if (typeof req.idempotencyKey !== 'string' || req.idempotencyKey.trim().length === 0) {
      return invalid('idempotencyKey must be a non-empty string');
    }
    if (req.idempotencyKey.length > 128) {
      return invalid('idempotencyKey exceeds max length 128');
    }
  }
  return null;
}

export function createCloseTripService(deps: CloseTripDeps): CloseTripService {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  return {
    async closeTrip(req: CloseTripRequest): Promise<HandlerResult<CloseTripResponse>> {
      const validationError = validateRequest(req);
      if (validationError !== null) {
        return { ok: false, error: validationError };
      }

      const tenantId = req.tenantId.trim();
      const tripId = req.tripId.trim();
      const idempotencyKey =
        req.idempotencyKey !== undefined ? req.idempotencyKey.trim() : null;

      if (idempotencyKey !== null) {
        const replay = await deps.repo.findByIdempotencyKey(tenantId, idempotencyKey);
        if (replay !== null) {
          if (replay.tripId !== tripId) {
            return {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_CONFLICT',
                message: 'idempotencyKey already used for a different trip',
                details: { idempotencyKey, existingTripId: replay.tripId },
              },
            };
          }
          return { ok: true, data: { ...replay, idempotentReplay: true } };
        }
      }

      const record = await deps.repo.findById(tenantId, tripId);
      if (record === null) {
        return {
          ok: false,
          error: { code: 'TRIP_NOT_FOUND', message: 'trip not found', details: { tripId } },
        };
      }

      if (record.status === 'closed') {
        return {
          ok: false,
          error: {
            code: 'TRIP_ALREADY_CLOSED',
            message: 'trip is already closed',
            details: { tripId, closedAt: record.closedAt },
          },
        };
      }

      if (!CLOSABLE_STATUSES.includes(record.status)) {
        return {
          ok: false,
          error: {
            code: 'TRIP_NOT_CLOSABLE',
            message: `trip in status ${record.status} cannot be closed`,
            details: { tripId, status: record.status },
          },
        };
      }

      if (req.expectedVersion !== undefined && req.expectedVersion !== record.version) {
        return {
          ok: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: 'expectedVersion does not match current version',
            details: { tripId, expectedVersion: req.expectedVersion, currentVersion: record.version },
          },
        };
      }

      const closedAt = now().toISOString();
      const closeReason = req.closeReason !== undefined ? req.closeReason : null;
      const nextVersion = record.version + 1;

      const closedRecord: TripRecord = {
        ...record,
        status: 'closed',
        closedAt,
        closeReason,
        version: nextVersion,
      };

      const response: CloseTripResponse = {
        tripId: closedRecord.tripId,
        status: 'closed',
        closedAt,
        closeReason,
        version: nextVersion,
        idempotentReplay: false,
      };

      await deps.repo.saveClosedTrip(closedRecord, idempotencyKey, response);

      return { ok: true, data: response };
    },
  };
}

export interface CloseTripHandler {
  handle(req: CloseTripRequest): Promise<HandlerResult<CloseTripResponse>>;
}

export function createCloseTripHandler(deps: CloseTripDeps): CloseTripHandler {
  const service = createCloseTripService(deps);
  return {
    handle(req: CloseTripRequest): Promise<HandlerResult<CloseTripResponse>> {
      return service.closeTrip(req);
    },
  };
}

export function createInMemoryTripRepo(seed: readonly TripRecord[] = []): TripRepo {
  const trips = new Map<string, TripRecord>();
  for (const t of seed) {
    trips.set(`${t.tenantId}::${t.tripId}`, { ...t });
  }
  const idempotency = new Map<string, CloseTripResponse>();

  return {
    async findById(tenantId: string, tripId: string): Promise<TripRecord | null> {
      const found = trips.get(`${tenantId}::${tripId}`);
      return found === undefined ? null : { ...found };
    },
    async findByIdempotencyKey(tenantId: string, key: string): Promise<CloseTripResponse | null> {
      const found = idempotency.get(`${tenantId}::${key}`);
      return found === undefined ? null : { ...found };
    },
    async saveClosedTrip(
      record: TripRecord,
      idempotencyKey: string | null,
      response: CloseTripResponse,
    ): Promise<void> {
      trips.set(`${record.tenantId}::${record.tripId}`, { ...record });
      if (idempotencyKey !== null) {
        idempotency.set(`${record.tenantId}::${idempotencyKey}`, { ...response });
      }
    },
  };
}
