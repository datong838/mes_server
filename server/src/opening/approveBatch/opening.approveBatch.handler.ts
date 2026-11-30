import { randomUUID } from 'node:crypto';

export type OpeningStatus = 'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED';

export interface OpeningRecord {
  id: string;
  tenantId: string;
  status: OpeningStatus;
  version: number;
  updatedAt: string;
}

export interface ApproveBatchRequest {
  tenantId: string;
  openingIds: string[];
  approverId: string;
  comment?: string;
  idempotencyKey: string;
}

export interface ApproveBatchItemResult {
  openingId: string;
  status: OpeningStatus;
  version: number;
  outcome: 'APPROVED' | 'SKIPPED_NOT_PENDING' | 'NOT_FOUND';
}

export interface ApproveBatchResponse {
  batchId: string;
  tenantId: string;
  approvedCount: number;
  skippedCount: number;
  notFoundCount: number;
  items: ApproveBatchItemResult[];
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'TENANT_MISMATCH'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface OpeningRepo {
  findByIds(tenantId: string, ids: string[]): Promise<OpeningRecord[]>;
  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    nextStatus: OpeningStatus,
  ): Promise<OpeningRecord | null>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ApproveBatchResponse | null>;
  put(key: string, value: ApproveBatchResponse): Promise<void>;
}

export interface ApproveBatchDeps {
  repo: OpeningRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
  newBatchId?: () => string;
}

const MAX_BATCH_SIZE = 200;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ApproveBatchRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId) || !ID_PATTERN.test(raw.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid' },
    };
  }
  if (!isNonEmptyString(raw.approverId) || !ID_PATTERN.test(raw.approverId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'approverId is invalid' },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_KEY_PATTERN.test(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must be 8-128 chars of [A-Za-z0-9_.:-]',
      },
    };
  }
  if (!Array.isArray(raw.openingIds) || raw.openingIds.length === 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'openingIds must be a non-empty array' },
    };
  }
  if (raw.openingIds.length > MAX_BATCH_SIZE) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `openingIds exceeds max batch size ${MAX_BATCH_SIZE}`,
        details: { size: raw.openingIds.length, max: MAX_BATCH_SIZE },
      },
    };
  }
  const seen = new Set<string>();
  const openingIds: string[] = [];
  for (const candidate of raw.openingIds) {
    if (!isNonEmptyString(candidate) || !ID_PATTERN.test(candidate)) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'openingIds contains an invalid id' },
      };
    }
    if (!seen.has(candidate)) {
      seen.add(candidate);
      openingIds.push(candidate);
    }
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'comment must be a string when provided' },
    };
  }
  if (typeof raw.comment === 'string' && raw.comment.length > 2000) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'comment exceeds 2000 chars' },
    };
  }

  const req: ApproveBatchRequest = {
    tenantId: raw.tenantId,
    approverId: raw.approverId,
    idempotencyKey: raw.idempotencyKey,
    openingIds,
  };
  if (typeof raw.comment === 'string') {
    req.comment = raw.comment;
  }
  return { ok: true, value: req };
}

function idempotencyScope(req: ApproveBatchRequest): string {
  return `opening.approveBatch:${req.tenantId}:${req.idempotencyKey}`;
}

export async function approveBatch(
  input: unknown,
  deps: ApproveBatchDeps,
): Promise<HandlerResult<ApproveBatchResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const scope = idempotencyScope(req);

  try {
    const replay = await deps.idempotency.get(scope);
    if (replay) {
      return { ok: true, value: { ...replay, idempotentReplay: true } };
    }

    const existing = await deps.repo.findByIds(req.tenantId, req.openingIds);
    const byId = new Map<string, OpeningRecord>();
    for (const record of existing) {
      if (record.tenantId !== req.tenantId) {
        return {
          ok: false,
          error: {
            code: 'TENANT_MISMATCH',
            message: 'record tenant does not match request tenant',
            details: { openingId: record.id },
          },
        };
      }
      byId.set(record.id, record);
    }

    const items: ApproveBatchItemResult[] = [];
    let approvedCount = 0;
    let skippedCount = 0;
    let notFoundCount = 0;

    for (const openingId of req.openingIds) {
      const record = byId.get(openingId);
      if (!record) {
        notFoundCount += 1;
        items.push({ openingId, status: 'DRAFT', version: 0, outcome: 'NOT_FOUND' });
        continue;
      }
      if (record.status !== 'PENDING') {
        skippedCount += 1;
        items.push({
          openingId,
          status: record.status,
          version: record.version,
          outcome: 'SKIPPED_NOT_PENDING',
        });
        continue;
      }
      const updated = await deps.repo.updateStatus(
        req.tenantId,
        openingId,
        record.version,
        'APPROVED',
      );
      if (!updated) {
        skippedCount += 1;
        items.push({
          openingId,
          status: record.status,
          version: record.version,
          outcome: 'SKIPPED_NOT_PENDING',
        });
        continue;
      }
      approvedCount += 1;
      items.push({
        openingId,
        status: updated.status,
        version: updated.version,
        outcome: 'APPROVED',
      });
    }

    const batchId = (deps.newBatchId ?? randomUUID)();
    const response: ApproveBatchResponse = {
      batchId,
      tenantId: req.tenantId,
      approvedCount,
      skippedCount,
      notFoundCount,
      items,
      idempotentReplay: false,
    };

    await deps.idempotency.put(scope, response);
    return { ok: true, value: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: `approveBatch failed: ${message}` },
    };
  }
}

export const handler = approveBatch;
