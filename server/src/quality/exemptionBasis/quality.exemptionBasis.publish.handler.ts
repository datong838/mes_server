import { randomUUID } from 'node:crypto';

export type ResultKind = 'published' | 'replayed';

export interface PublishRequest {
  exemptionBasisId: string;
  idempotencyKey: string;
  version?: number;
  operatorId?: string;
  comment?: string;
}

export interface PublishResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  exemptionBasisId: string;
  version: number;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ALREADY_PUBLISHED';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface ExemptionBasisRecord {
  id: string;
  version: number;
  status: 'draft' | 'published';
  publishedAt?: string;
}

export interface ExemptionBasisRepo {
  findById(id: string): Promise<ExemptionBasisRecord | undefined>;
  markPublished(id: string, version: number, publishedAt: string): Promise<ExemptionBasisRecord>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<PublishResponse | undefined>;
  save(key: string, receipt: PublishResponse): Promise<void>;
}

export interface PublishDeps {
  exemptionBasisRepo: ExemptionBasisRepo;
  receiptRepo: ReceiptRepo;
  now?: () => Date;
  newId?: () => string;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(req: unknown): HandlerResult<PublishRequest> {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = req as Record<string, unknown>;
  if (!isNonEmptyString(raw.exemptionBasisId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'exemptionBasisId is required', details: { field: 'exemptionBasisId' } },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_KEY_PATTERN.test(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must match /^[A-Za-z0-9._:-]{8,128}$/',
        details: { field: 'idempotencyKey' },
      },
    };
  }
  if (raw.version !== undefined && (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'version must be a positive integer', details: { field: 'version' } },
    };
  }
  if (raw.operatorId !== undefined && !isNonEmptyString(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId must be a non-empty string', details: { field: 'operatorId' } },
    };
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'comment must be a string', details: { field: 'comment' } },
    };
  }
  return {
    ok: true,
    data: {
      exemptionBasisId: raw.exemptionBasisId,
      idempotencyKey: raw.idempotencyKey,
      version: raw.version as number | undefined,
      operatorId: raw.operatorId as string | undefined,
      comment: raw.comment as string | undefined,
    },
  };
}

export function createPublishHandler(deps: PublishDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handler(req: unknown): Promise<HandlerResult<PublishResponse>> {
    const validated = validate(req);
    if (!validated.ok) {
      return validated;
    }
    const input = validated.data;

    const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(input.idempotencyKey);
    if (existingReceipt) {
      return { ok: true, data: { ...existingReceipt, resultKind: 'replayed' } };
    }

    const record = await deps.exemptionBasisRepo.findById(input.exemptionBasisId);
    if (!record) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `exemptionBasis ${input.exemptionBasisId} not found`,
          details: { exemptionBasisId: input.exemptionBasisId },
        },
      };
    }

    if (input.version !== undefined && input.version !== record.version) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'version mismatch',
          details: { expected: record.version, actual: input.version },
        },
      };
    }

    if (record.status === 'published') {
      return {
        ok: false,
        error: {
          code: 'ALREADY_PUBLISHED',
          message: 'exemptionBasis already published',
          details: { exemptionBasisId: record.id, version: record.version },
        },
      };
    }

    const publishedAt = now().toISOString();
    const updated = await deps.exemptionBasisRepo.markPublished(record.id, record.version, publishedAt);

    const receipt: PublishResponse = {
      receiptId: newId(),
      idempotencyKey: input.idempotencyKey,
      resultKind: 'published',
      exemptionBasisId: updated.id,
      version: updated.version,
      publishedAt: updated.publishedAt ?? publishedAt,
    };
    await deps.receiptRepo.save(input.idempotencyKey, receipt);
    return { ok: true, data: receipt };
  };
}

export function createInMemoryDeps(seed: ExemptionBasisRecord[] = []): PublishDeps {
  const records = new Map<string, ExemptionBasisRecord>();
  for (const item of seed) {
    records.set(item.id, { ...item });
  }
  const receipts = new Map<string, PublishResponse>();
  return {
    exemptionBasisRepo: {
      async findById(id: string) {
        const found = records.get(id);
        return found ? { ...found } : undefined;
      },
      async markPublished(id: string, version: number, publishedAt: string) {
        const found = records.get(id);
        if (!found) {
          throw new Error(`record ${id} disappeared`);
        }
        const next: ExemptionBasisRecord = { ...found, status: 'published', publishedAt, version };
        records.set(id, next);
        return { ...next };
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(key: string) {
        const found = receipts.get(key);
        return found ? { ...found } : undefined;
      },
      async save(key: string, receipt: PublishResponse) {
        receipts.set(key, { ...receipt });
      },
    },
  };
}

export default createPublishHandler;
