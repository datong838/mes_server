import { randomUUID } from 'node:crypto';

export type SuspendResultKind = 'SUSPENDED' | 'ALREADY_SUSPENDED';

export interface SuspendRequest {
  exemptionBasisId: string;
  reason: string;
  operatorId: string;
  idempotencyKey?: string;
}

export interface SuspendResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: SuspendResultKind;
  exemptionBasisId: string;
  status: 'SUSPENDED';
  suspendedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface ExemptionBasisRecord {
  id: string;
  status: 'DRAFT' | 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
  suspendedAt: string | null;
  updatedAt: string;
}

export interface ExemptionBasisRepo {
  findById(id: string): Promise<ExemptionBasisRecord | null>;
  save(record: ExemptionBasisRecord): Promise<void>;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  apiId: string;
  resultKind: SuspendResultKind;
  payload: SuspendResponse;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReceiptRecord | null>;
  save(receipt: ReceiptRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface SuspendDeps {
  exemptionBasisRepo: ExemptionBasisRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

export const API_ID = 'quality.exemptionBasis.suspend';

const MAX_REASON_LENGTH = 500;
const MAX_ID_LENGTH = 128;

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLength
  );
}

function validateRequest(raw: unknown): HandlerResult<SuspendRequest> {
  if (typeof raw !== 'object' || raw === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const body = raw as Record<string, unknown>;

  if (!isNonEmptyString(body.exemptionBasisId, MAX_ID_LENGTH)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'exemptionBasisId is required and must be a non-empty string',
        details: { field: 'exemptionBasisId' },
      },
    };
  }
  if (!isNonEmptyString(body.reason, MAX_REASON_LENGTH)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `reason is required and must be 1..${MAX_REASON_LENGTH} characters`,
        details: { field: 'reason' },
      },
    };
  }
  if (!isNonEmptyString(body.operatorId, MAX_ID_LENGTH)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'operatorId is required and must be a non-empty string',
        details: { field: 'operatorId' },
      },
    };
  }
  if (
    body.idempotencyKey !== undefined &&
    !isNonEmptyString(body.idempotencyKey, MAX_ID_LENGTH)
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must be a non-empty string when provided',
        details: { field: 'idempotencyKey' },
      },
    };
  }

  return {
    ok: true,
    value: {
      exemptionBasisId: body.exemptionBasisId.trim(),
      reason: body.reason.trim(),
      operatorId: body.operatorId.trim(),
      idempotencyKey:
        typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : undefined,
    },
  };
}

export interface SuspendService {
  suspend(req: SuspendRequest): Promise<HandlerResult<SuspendResponse>>;
}

export function createSuspendService(deps: SuspendDeps): SuspendService {
  return {
    async suspend(req: SuspendRequest): Promise<HandlerResult<SuspendResponse>> {
      const idempotencyKey = req.idempotencyKey ?? deps.idGenerator.next();

      const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(idempotencyKey);
      if (existingReceipt) {
        if (existingReceipt.payload.exemptionBasisId !== req.exemptionBasisId) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: 'idempotencyKey already used for a different exemptionBasisId',
              details: { idempotencyKey },
            },
          };
        }
        return { ok: true, value: existingReceipt.payload };
      }

      const record = await deps.exemptionBasisRepo.findById(req.exemptionBasisId);
      if (!record) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: 'exemptionBasis not found',
            details: { exemptionBasisId: req.exemptionBasisId },
          },
        };
      }
      if (record.status === 'ARCHIVED') {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'archived exemptionBasis cannot be suspended',
            details: { exemptionBasisId: req.exemptionBasisId, status: record.status },
          },
        };
      }

      const nowIso = deps.clock.now().toISOString();
      const resultKind: SuspendResultKind =
        record.status === 'SUSPENDED' ? 'ALREADY_SUSPENDED' : 'SUSPENDED';

      if (resultKind === 'SUSPENDED') {
        const updated: ExemptionBasisRecord = {
          ...record,
          status: 'SUSPENDED',
          suspendedAt: nowIso,
          updatedAt: nowIso,
        };
        await deps.exemptionBasisRepo.save(updated);
      }

      const response: SuspendResponse = {
        receiptId: deps.idGenerator.next(),
        idempotencyKey,
        resultKind,
        exemptionBasisId: record.id,
        status: 'SUSPENDED',
        suspendedAt: record.suspendedAt ?? nowIso,
      };

      await deps.receiptRepo.save({
        receiptId: response.receiptId,
        idempotencyKey,
        apiId: API_ID,
        resultKind,
        payload: response,
      });

      return { ok: true, value: response };
    },
  };
}

export interface HandlerContext {
  deps: SuspendDeps;
}

export function createHandler(ctx: HandlerContext) {
  const service = createSuspendService(ctx.deps);
  return async function handler(raw: unknown): Promise<HandlerResult<SuspendResponse>> {
    const validated = validateRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await service.suspend(validated.value);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'unexpected error',
        },
      };
    }
  };
}

export function createInMemoryDeps(seed: ExemptionBasisRecord[] = []): SuspendDeps {
  const records = new Map<string, ExemptionBasisRecord>();
  for (const r of seed) {
    records.set(r.id, { ...r });
  }
  const receipts = new Map<string, ReceiptRecord>();
  let counter = 0;
  return {
    exemptionBasisRepo: {
      async findById(id: string) {
        const found = records.get(id);
        return found ? { ...found } : null;
      },
      async save(record: ExemptionBasisRecord) {
        records.set(record.id, { ...record });
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(key: string) {
        const found = receipts.get(key);
        return found ? { ...found } : null;
      },
      async save(receipt: ReceiptRecord) {
        receipts.set(receipt.idempotencyKey, { ...receipt });
      },
    },
    clock: {
      now: () => new Date('2024-01-01T00:00:00.000Z'),
    },
    idGenerator: {
      next: () => {
        counter += 1;
        return `id-${counter}-${randomUUID()}`;
      },
    },
  };
}
