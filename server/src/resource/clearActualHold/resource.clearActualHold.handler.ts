import { randomUUID } from 'node:crypto';

export type ResourceKind = 'material' | 'equipment' | 'labor' | 'capacity';

export interface ClearActualHoldRequest {
  tenantId: string;
  resourceKind: ResourceKind;
  resourceId: string;
  holdId: string;
  reason?: string;
  operatorId: string;
  idempotencyKey: string;
}

export interface ClearActualHoldResponse {
  holdId: string;
  resourceKind: ResourceKind;
  resourceId: string;
  cleared: boolean;
  alreadyCleared: boolean;
  clearedAt: string;
  operatorId: string;
  traceId: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'HOLD_NOT_FOUND'
  | 'HOLD_NOT_ACTIVE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: ServiceError };

export interface ActualHoldRecord {
  tenantId: string;
  holdId: string;
  resourceKind: ResourceKind;
  resourceId: string;
  status: 'active' | 'cleared';
  clearedAt: string | null;
  clearedBy: string | null;
  clearReason: string | null;
}

export interface IdempotencyRecord {
  tenantId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  response: ClearActualHoldResponse;
}

export interface ResourceRepo {
  findHold(tenantId: string, holdId: string): Promise<ActualHoldRecord | null>;
  markCleared(
    tenantId: string,
    holdId: string,
    operatorId: string,
    reason: string | null,
    clearedAt: string,
  ): Promise<ActualHoldRecord>;
}

export interface IdempotencyRepo {
  get(tenantId: string, idempotencyKey: string): Promise<IdempotencyRecord | null>;
  put(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  resourceRepo: ResourceRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
  newTraceId?: () => string;
}

const RESOURCE_KINDS: ReadonlySet<string> = new Set([
  'material',
  'equipment',
  'labor',
  'capacity',
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fingerprint(req: ClearActualHoldRequest): string {
  return [
    req.tenantId,
    req.resourceKind,
    req.resourceId,
    req.holdId,
    req.operatorId,
    req.reason ?? '',
  ].join('|');
}

export function validateRequest(input: unknown): Result<ClearActualHoldRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  for (const field of [
    'tenantId',
    'resourceKind',
    'resourceId',
    'holdId',
    'operatorId',
    'idempotencyKey',
  ]) {
    if (!isNonEmptyString(raw[field])) {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `missing or invalid fields: ${missing.join(',')}`,
        details: { fields: missing },
      },
    };
  }
  const resourceKind = raw['resourceKind'] as string;
  if (!RESOURCE_KINDS.has(resourceKind)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `unsupported resourceKind: ${resourceKind}`,
        details: { resourceKind },
      },
    };
  }
  if (raw['reason'] !== undefined && typeof raw['reason'] !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reason must be a string when provided' },
    };
  }
  return {
    ok: true,
    value: {
      tenantId: (raw['tenantId'] as string).trim(),
      resourceKind: resourceKind as ResourceKind,
      resourceId: (raw['resourceId'] as string).trim(),
      holdId: (raw['holdId'] as string).trim(),
      reason: typeof raw['reason'] === 'string' ? raw['reason'].trim() : undefined,
      operatorId: (raw['operatorId'] as string).trim(),
      idempotencyKey: (raw['idempotencyKey'] as string).trim(),
    },
  };
}

export class ClearActualHoldService {
  constructor(private readonly deps: HandlerDeps) {}

  async execute(req: ClearActualHoldRequest): Promise<Result<ClearActualHoldResponse>> {
    const { resourceRepo, idempotencyRepo, clock } = this.deps;
    const traceId = (this.deps.newTraceId ?? randomUUID)();
    const requestFingerprint = fingerprint(req);

    const existing = await idempotencyRepo.get(req.tenantId, req.idempotencyKey);
    if (existing) {
      if (existing.requestFingerprint !== requestFingerprint) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey reused with different request payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, value: { ...existing.response, traceId } };
    }

    const hold = await resourceRepo.findHold(req.tenantId, req.holdId);
    if (!hold) {
      return {
        ok: false,
        error: {
          code: 'HOLD_NOT_FOUND',
          message: `actual hold not found: ${req.holdId}`,
          details: { holdId: req.holdId },
        },
      };
    }
    if (hold.resourceKind !== req.resourceKind || hold.resourceId !== req.resourceId) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'hold does not belong to the specified resource',
          details: {
            holdId: req.holdId,
            expectedKind: hold.resourceKind,
            expectedResourceId: hold.resourceId,
          },
        },
      };
    }

    let response: ClearActualHoldResponse;
    if (hold.status === 'cleared') {
      response = {
        holdId: hold.holdId,
        resourceKind: hold.resourceKind,
        resourceId: hold.resourceId,
        cleared: true,
        alreadyCleared: true,
        clearedAt: hold.clearedAt ?? clock.now().toISOString(),
        operatorId: hold.clearedBy ?? req.operatorId,
        traceId,
      };
    } else {
      const clearedAt = clock.now().toISOString();
      const updated = await resourceRepo.markCleared(
        req.tenantId,
        req.holdId,
        req.operatorId,
        req.reason ?? null,
        clearedAt,
      );
      response = {
        holdId: updated.holdId,
        resourceKind: updated.resourceKind,
        resourceId: updated.resourceId,
        cleared: true,
        alreadyCleared: false,
        clearedAt: updated.clearedAt ?? clearedAt,
        operatorId: req.operatorId,
        traceId,
      };
    }

    await idempotencyRepo.put({
      tenantId: req.tenantId,
      idempotencyKey: req.idempotencyKey,
      requestFingerprint,
      response,
    });

    return { ok: true, value: response };
  }
}

export interface HandlerResult {
  status: number;
  body: ClearActualHoldResponse | ServiceError;
}

export function createClearActualHoldHandler(deps: HandlerDeps) {
  const service = new ClearActualHoldService(deps);
  return async function handle(input: unknown): Promise<HandlerResult> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return { status: 400, body: validated.error };
    }
    try {
      const result = await service.execute(validated.value);
      if (result.ok) {
        return { status: 200, body: result.value };
      }
      const statusByCode: Record<ErrorCode, number> = {
        INVALID_ARGUMENT: 400,
        NOT_FOUND: 404,
        HOLD_NOT_FOUND: 404,
        HOLD_NOT_ACTIVE: 409,
        IDEMPOTENCY_CONFLICT: 409,
        INTERNAL_ERROR: 500,
      };
      return { status: statusByCode[result.error.code], body: result.error };
    } catch (err) {
      return {
        status: 500,
        body: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'unexpected error',
        },
      };
    }
  };
}
