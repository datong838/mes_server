import { randomUUID } from 'node:crypto';

export type SamplingCollectionStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'closed';

export interface SamplingCollectionRecord {
  id: string;
  tenantId: string;
  code: string;
  status: SamplingCollectionStatus;
  samplePointId: string;
  collectorId: string | null;
  scheduledAt: string | null;
  version: number;
}

export interface ResolveAvailabilityQuery {
  tenantId: string;
  collectionId: string;
  samplePointId?: string;
  requestedAt?: string;
}

export interface ResolveAvailabilityResult {
  collectionId: string;
  tenantId: string;
  available: boolean;
  status: SamplingCollectionStatus;
  reason: string | null;
  samplePointId: string;
  collectorId: string | null;
  scheduledAt: string | null;
  resolvedAt: string;
  version: number;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface SamplingCollectionRepo {
  findById(tenantId: string, collectionId: string): Promise<SamplingCollectionRecord | null>;
}

export interface ResolveAvailabilityDeps {
  repo: SamplingCollectionRepo;
  newId?: () => string;
  now?: () => Date;
}

const AVAILABLE_STATUSES: ReadonlySet<SamplingCollectionStatus> = new Set<SamplingCollectionStatus>([
  'draft',
  'submitted',
  'approved',
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidIsoDate(value: string): boolean {
  const ts = Date.parse(value);
  return Number.isFinite(ts);
}

function validateQuery(
  query: ResolveAvailabilityQuery,
): HandlerResult<ResolveAvailabilityQuery> {
  if (query == null || typeof query !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'query must be an object' } };
  }
  if (!isNonEmptyString(query.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' } };
  }
  if (!isNonEmptyString(query.collectionId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'collectionId is required' } };
  }
  if (query.samplePointId !== undefined && !isNonEmptyString(query.samplePointId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'samplePointId must be a non-empty string' } };
  }
  if (query.requestedAt !== undefined) {
    if (!isNonEmptyString(query.requestedAt) || !isValidIsoDate(query.requestedAt)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'requestedAt must be a valid ISO date string' } };
    }
  }
  return { ok: true, data: query };
}

function isHandlerError<T>(value: T | HandlerError): value is HandlerError {
  return (
    value != null &&
    typeof value === 'object' &&
    typeof (value as { code?: unknown }).code === 'string' &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

function evaluateAvailability(
  record: SamplingCollectionRecord,
  query: ResolveAvailabilityQuery,
): { available: boolean; reason: string | null } {
  if (query.samplePointId !== undefined && query.samplePointId !== record.samplePointId) {
    return { available: false, reason: 'SAMPLE_POINT_MISMATCH' };
  }
  if (!AVAILABLE_STATUSES.has(record.status)) {
    return { available: false, reason: `STATUS_${record.status.toUpperCase()}` };
  }
  if (record.collectorId == null) {
    return { available: false, reason: 'NO_COLLECTOR_ASSIGNED' };
  }
  return { available: true, reason: null };
}

export function createResolveAvailabilityHandler(
  deps: ResolveAvailabilityDeps,
): (query: ResolveAvailabilityQuery) => Promise<HandlerResult<ResolveAvailabilityResult>> {
  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => Date = deps.now ?? (() => new Date());

  return async function resolveAvailability(
    query: ResolveAvailabilityQuery,
  ): Promise<HandlerResult<ResolveAvailabilityResult>> {
    const validated = validateQuery(query);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerResult<ResolveAvailabilityResult>;
    }
    const input = (validated as { ok: true; data: ResolveAvailabilityQuery }).data;

    let record: SamplingCollectionRecord | null;
    try {
      record = await deps.repo.findById(input.tenantId, input.collectionId);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'repository failure';
      return { ok: false, error: { code: 'INTERNAL', message } };
    }

    if (record == null) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `sampling collection ${input.collectionId} not found`,
          details: { tenantId: input.tenantId, collectionId: input.collectionId },
        },
      };
    }

    if (record.tenantId !== input.tenantId) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `sampling collection ${input.collectionId} not found`,
          details: { tenantId: input.tenantId, collectionId: input.collectionId },
        },
      };
    }

    const evaluation = evaluateAvailability(record, input);
    const resolvedAt = now().toISOString();

    const result: ResolveAvailabilityResult = {
      collectionId: record.id,
      tenantId: record.tenantId,
      available: evaluation.available,
      status: record.status,
      reason: evaluation.reason,
      samplePointId: record.samplePointId,
      collectorId: record.collectorId,
      scheduledAt: record.scheduledAt,
      resolvedAt,
      version: record.version,
    };

    void newId;
    return { ok: true, data: result };
  };
}

export function isResolveAvailabilityError(
  result: HandlerResult<ResolveAvailabilityResult>,
): result is { ok: false; error: HandlerError } {
  return result.ok === false && isHandlerError(result.error);
}
