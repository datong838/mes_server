import { randomUUID } from 'node:crypto';

export type PublishDraftStatus = 'draft' | 'published';

export interface DepartmentDraftRecord {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  status: PublishDraftStatus;
  version: number;
  publishedAt: string | null;
  updatedAt: string;
}

export interface PublishDraftRequest {
  tenantId: string;
  draftId: string;
  idempotencyKey: string;
  expectedVersion?: number;
  operatorId?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'published' | 'already_published';
  draft: DepartmentDraftRecord;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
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

export interface DepartmentDraftRepo {
  findById(tenantId: string, draftId: string): Promise<DepartmentDraftRecord | null>;
  save(record: DepartmentDraftRecord): Promise<void>;
}

export interface ReceiptRecord {
  receiptId: string;
  tenantId: string;
  idempotencyKey: string;
  apiId: string;
  payloadHash: string;
  response: PublishDraftResponse;
  createdAt: string;
}

export interface ReceiptRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ReceiptRecord | null>;
  save(record: ReceiptRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface PublishDraftDeps {
  draftRepo: DepartmentDraftRepo;
  receiptRepo: ReceiptRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

export const API_ID = 'master.department.publishDraft';

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function payloadHash(req: PublishDraftRequest): string {
  return [req.tenantId, req.draftId, req.expectedVersion ?? 'none'].join('|');
}

export function validatePublishDraftRequest(
  raw: unknown,
): HandlerResult<PublishDraftRequest> {
  if (typeof raw !== 'object' || raw === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const input = raw as Record<string, unknown>;
  if (!isNonEmptyString(input.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required', details: { field: 'tenantId' } },
    };
  }
  if (!isNonEmptyString(input.draftId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'draftId is required', details: { field: 'draftId' } },
    };
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is required',
        details: { field: 'idempotencyKey' },
      },
    };
  }
  if (input.expectedVersion !== undefined) {
    if (
      typeof input.expectedVersion !== 'number' ||
      !Number.isInteger(input.expectedVersion) ||
      input.expectedVersion < 0
    ) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'expectedVersion must be a non-negative integer',
          details: { field: 'expectedVersion' },
        },
      };
    }
  }
  if (input.operatorId !== undefined && !isNonEmptyString(input.operatorId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'operatorId must be a non-empty string when provided',
        details: { field: 'operatorId' },
      },
    };
  }
  return {
    ok: true,
    value: {
      tenantId: input.tenantId,
      draftId: input.draftId,
      idempotencyKey: input.idempotencyKey,
      expectedVersion:
        input.expectedVersion === undefined ? undefined : (input.expectedVersion as number),
      operatorId: input.operatorId === undefined ? undefined : (input.operatorId as string),
    },
  };
}

export async function publishDraftService(
  req: PublishDraftRequest,
  deps: PublishDraftDeps,
): Promise<HandlerResult<PublishDraftResponse>> {
  const clock = deps.clock ?? defaultClock;
  const idGenerator = deps.idGenerator ?? defaultIdGenerator;
  const hash = payloadHash(req);

  const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(
    req.tenantId,
    req.idempotencyKey,
  );
  if (existingReceipt) {
    if (existingReceipt.payloadHash !== hash) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey reused with different payload',
          details: { idempotencyKey: req.idempotencyKey },
        },
      };
    }
    return { ok: true, value: existingReceipt.response };
  }

  const draft = await deps.draftRepo.findById(req.tenantId, req.draftId);
  if (!draft) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'department draft not found',
        details: { draftId: req.draftId },
      },
    };
  }

  if (req.expectedVersion !== undefined && draft.version !== req.expectedVersion) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'draft version mismatch',
        details: { expected: req.expectedVersion, actual: draft.version },
      },
    };
  }

  const nowIso = clock.now().toISOString();
  let resultKind: PublishDraftResponse['resultKind'];
  let published: DepartmentDraftRecord;

  if (draft.status === 'published') {
    resultKind = 'already_published';
    published = draft;
  } else {
    resultKind = 'published';
    published = {
      ...draft,
      status: 'published',
      version: draft.version + 1,
      publishedAt: nowIso,
      updatedAt: nowIso,
    };
    await deps.draftRepo.save(published);
  }

  const response: PublishDraftResponse = {
    receiptId: idGenerator.next(),
    idempotencyKey: req.idempotencyKey,
    resultKind,
    draft: published,
  };

  await deps.receiptRepo.save({
    receiptId: response.receiptId,
    tenantId: req.tenantId,
    idempotencyKey: req.idempotencyKey,
    apiId: API_ID,
    payloadHash: hash,
    response,
    createdAt: nowIso,
  });

  return { ok: true, value: response };
}

export function createPublishDraftHandler(deps: PublishDraftDeps) {
  return async function handler(raw: unknown): Promise<HandlerResult<PublishDraftResponse>> {
    const validated = validatePublishDraftRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await publishDraftService(validated.value, deps);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export type PublishDraftHandler = ReturnType<typeof createPublishDraftHandler>;
