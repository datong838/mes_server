import { randomUUID } from 'node:crypto';

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface CancelDraftBundleRequest {
  bundleId: string;
  reason?: string;
  operatorId: string;
  idempotencyKey: string;
}

export interface CancelDraftBundleResponse {
  bundleId: string;
  status: 'CANCELLED';
  cancelledAt: string;
  idempotentReplay: boolean;
}

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ServiceError };

export type BundleStatus = 'DRAFT' | 'CANCELLED' | 'PUBLISHED';

export interface BundleRecord {
  bundleId: string;
  status: BundleStatus;
  cancelledAt: string | null;
  version: number;
}

export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  response: CancelDraftBundleResponse;
}

export interface BundleRepo {
  findById(bundleId: string): Promise<BundleRecord | null>;
  markCancelled(bundleId: string, cancelledAt: string, expectedVersion: number): Promise<BundleRecord>;
}

export interface IdempotencyRepo {
  find(key: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  bundleRepo: BundleRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const BUNDLE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const OPERATOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;
const MAX_REASON_LENGTH = 512;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hashRequest(req: CancelDraftBundleRequest): string {
  return [req.bundleId, req.operatorId, req.reason ?? ''].join('|');
}

export function validateRequest(input: unknown): HandlerResult<CancelDraftBundleRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.bundleId) || !BUNDLE_ID_PATTERN.test(raw.bundleId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'bundleId is invalid', details: { field: 'bundleId' } },
    };
  }
  if (!isNonEmptyString(raw.operatorId) || !OPERATOR_ID_PATTERN.test(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId is invalid', details: { field: 'operatorId' } },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_KEY_PATTERN.test(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is invalid',
        details: { field: 'idempotencyKey' },
      },
    };
  }
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string' || raw.reason.length > MAX_REASON_LENGTH) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'reason is invalid',
          details: { field: 'reason', maxLength: MAX_REASON_LENGTH },
        },
      };
    }
  }

  return {
    ok: true,
    data: {
      bundleId: raw.bundleId,
      operatorId: raw.operatorId,
      idempotencyKey: raw.idempotencyKey,
      reason: typeof raw.reason === 'string' ? raw.reason : undefined,
    },
  };
}

export async function cancelDraftBundleService(
  req: CancelDraftBundleRequest,
  deps: HandlerDeps,
): Promise<HandlerResult<CancelDraftBundleResponse>> {
  const requestHash = hashRequest(req);

  const existing = await deps.idempotencyRepo.find(req.idempotencyKey);
  if (existing) {
    if (existing.requestHash !== requestHash) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'idempotencyKey reused with different payload',
          details: { idempotencyKey: req.idempotencyKey },
        },
      };
    }
    return { ok: true, data: { ...existing.response, idempotentReplay: true } };
  }

  const bundle = await deps.bundleRepo.findById(req.bundleId);
  if (!bundle) {
    return {
      ok: false,
      error: { code: 'NOT_FOUND', message: 'bundle not found', details: { bundleId: req.bundleId } },
    };
  }

  if (bundle.status === 'CANCELLED') {
    const replay: CancelDraftBundleResponse = {
      bundleId: bundle.bundleId,
      status: 'CANCELLED',
      cancelledAt: bundle.cancelledAt ?? deps.clock.now().toISOString(),
      idempotentReplay: true,
    };
    await deps.idempotencyRepo.save({ key: req.idempotencyKey, requestHash, response: replay });
    return { ok: true, data: replay };
  }

  if (bundle.status !== 'DRAFT') {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'only DRAFT bundles can be cancelled',
        details: { bundleId: bundle.bundleId, status: bundle.status },
      },
    };
  }

  const cancelledAt = deps.clock.now().toISOString();
  const updated = await deps.bundleRepo.markCancelled(bundle.bundleId, cancelledAt, bundle.version);
  const response: CancelDraftBundleResponse = {
    bundleId: updated.bundleId,
    status: 'CANCELLED',
    cancelledAt: updated.cancelledAt ?? cancelledAt,
    idempotentReplay: false,
  };
  await deps.idempotencyRepo.save({ key: req.idempotencyKey, requestHash, response });
  return { ok: true, data: response };
}

export async function cancelDraftBundleHandler(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<CancelDraftBundleResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  try {
    return await cancelDraftBundleService(validated.data, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL', message, details: { traceId: randomUUID() } },
    };
  }
}

export function createInMemoryDeps(seed: BundleRecord[] = []): HandlerDeps {
  const bundles = new Map<string, BundleRecord>();
  for (const b of seed) {
    bundles.set(b.bundleId, { ...b });
  }
  const idempotency = new Map<string, IdempotencyRecord>();
  return {
    bundleRepo: {
      async findById(bundleId: string): Promise<BundleRecord | null> {
        const found = bundles.get(bundleId);
        return found ? { ...found } : null;
      },
      async markCancelled(bundleId: string, cancelledAt: string, expectedVersion: number): Promise<BundleRecord> {
        const current = bundles.get(bundleId);
        if (!current) {
          throw new Error(`bundle ${bundleId} disappeared`);
        }
        if (current.version !== expectedVersion) {
          throw new Error(`optimistic lock conflict on bundle ${bundleId}`);
        }
        const next: BundleRecord = {
          ...current,
          status: 'CANCELLED',
          cancelledAt,
          version: current.version + 1,
        };
        bundles.set(bundleId, next);
        return { ...next };
      },
    },
    idempotencyRepo: {
      async find(key: string): Promise<IdempotencyRecord | null> {
        const found = idempotency.get(key);
        return found ? { ...found, response: { ...found.response } } : null;
      },
      async save(record: IdempotencyRecord): Promise<void> {
        idempotency.set(record.key, { ...record, response: { ...record.response } });
      },
    },
    clock: {
      now(): Date {
        return new Date();
      },
    },
  };
}
