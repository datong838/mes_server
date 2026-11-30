import { randomUUID } from 'node:crypto';

export type ApiErrorCode =
  | 'INVALID_ARGUMENT'
  | 'LABEL_NOT_FOUND'
  | 'LABEL_NOT_REPRINTABLE'
  | 'DUPLICATE_REQUEST'
  | 'INTERNAL_ERROR';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface ReprintApprovedRequest {
  labelId: string;
  operatorId: string;
  reason: string;
  idempotencyKey: string;
  copies?: number;
}

export interface ReprintApprovedResponse {
  reprintId: string;
  labelId: string;
  status: 'APPROVED';
  copies: number;
  approvedAt: string;
  idempotentReplay: boolean;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ApiError };

export interface LabelRecord {
  labelId: string;
  status: 'PRINTED' | 'VOID' | 'PENDING' | 'REPRINTED';
  tenantId: string;
}

export interface ReprintRecord {
  reprintId: string;
  labelId: string;
  operatorId: string;
  reason: string;
  copies: number;
  approvedAt: string;
  idempotencyKey: string;
}

export interface LabelRepo {
  findById(labelId: string): Promise<LabelRecord | null>;
}

export interface ReprintRepo {
  findByIdempotencyKey(key: string): Promise<ReprintRecord | null>;
  insert(record: ReprintRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  labelRepo: LabelRepo;
  reprintRepo: ReprintRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const MAX_COPIES = 100;
const MAX_REASON_LEN = 500;
const MAX_KEY_LEN = 128;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

export function validateRequest(raw: unknown): HandlerResult<ReprintApprovedRequest> {
  if (typeof raw !== 'object' || raw === null) {
    return invalid('request body must be an object');
  }
  const body = raw as Record<string, unknown>;

  if (!isNonEmptyString(body.labelId)) {
    return invalid('labelId is required and must be a non-empty string');
  }
  if (!isNonEmptyString(body.operatorId)) {
    return invalid('operatorId is required and must be a non-empty string');
  }
  if (!isNonEmptyString(body.reason)) {
    return invalid('reason is required and must be a non-empty string');
  }
  if (body.reason.length > MAX_REASON_LEN) {
    return invalid(`reason must be at most ${MAX_REASON_LEN} characters`);
  }
  if (!isNonEmptyString(body.idempotencyKey)) {
    return invalid('idempotencyKey is required and must be a non-empty string');
  }
  if (body.idempotencyKey.length > MAX_KEY_LEN) {
    return invalid(`idempotencyKey must be at most ${MAX_KEY_LEN} characters`);
  }

  let copies = 1;
  if (body.copies !== undefined) {
    if (typeof body.copies !== 'number' || !Number.isInteger(body.copies)) {
      return invalid('copies must be an integer');
    }
    if (body.copies < 1 || body.copies > MAX_COPIES) {
      return invalid(`copies must be between 1 and ${MAX_COPIES}`);
    }
    copies = body.copies;
  }

  return {
    ok: true,
    value: {
      labelId: body.labelId,
      operatorId: body.operatorId,
      reason: body.reason,
      idempotencyKey: body.idempotencyKey,
      copies,
    },
  };
}

export async function reprintApproved(
  raw: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<ReprintApprovedResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  try {
    const existing = await deps.reprintRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      if (existing.labelId !== req.labelId) {
        return {
          ok: false,
          error: {
            code: 'DUPLICATE_REQUEST',
            message: 'idempotencyKey already used for a different label',
            details: { idempotencyKey: req.idempotencyKey, labelId: existing.labelId },
          },
        };
      }
      return {
        ok: true,
        value: {
          reprintId: existing.reprintId,
          labelId: existing.labelId,
          status: 'APPROVED',
          copies: existing.copies,
          approvedAt: existing.approvedAt,
          idempotentReplay: true,
        },
      };
    }

    const label = await deps.labelRepo.findById(req.labelId);
    if (!label) {
      return {
        ok: false,
        error: { code: 'LABEL_NOT_FOUND', message: 'label not found', details: { labelId: req.labelId } },
      };
    }
    if (label.status !== 'PRINTED' && label.status !== 'REPRINTED') {
      return {
        ok: false,
        error: {
          code: 'LABEL_NOT_REPRINTABLE',
          message: 'label is not in a reprintable state',
          details: { labelId: req.labelId, status: label.status },
        },
      };
    }

    const approvedAt = deps.clock.now().toISOString();
    const record: ReprintRecord = {
      reprintId: deps.idGenerator.next(),
      labelId: req.labelId,
      operatorId: req.operatorId,
      reason: req.reason,
      copies: req.copies ?? 1,
      approvedAt,
      idempotencyKey: req.idempotencyKey,
    };
    await deps.reprintRepo.insert(record);

    return {
      ok: true,
      value: {
        reprintId: record.reprintId,
        labelId: record.labelId,
        status: 'APPROVED',
        copies: record.copies,
        approvedAt: record.approvedAt,
        idempotentReplay: false,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'unexpected error while approving reprint',
        details: { cause: err instanceof Error ? err.message : String(err) },
      },
    };
  }
}

export function createDefaultDeps(): HandlerDeps {
  const labels = new Map<string, LabelRecord>();
  const reprints = new Map<string, ReprintRecord>();
  return {
    labelRepo: {
      async findById(labelId: string): Promise<LabelRecord | null> {
        return labels.get(labelId) ?? null;
      },
    },
    reprintRepo: {
      async findByIdempotencyKey(key: string): Promise<ReprintRecord | null> {
        return reprints.get(key) ?? null;
      },
      async insert(record: ReprintRecord): Promise<void> {
        reprints.set(record.idempotencyKey, record);
      },
    },
    clock: { now: () => new Date() },
    idGenerator: { next: () => randomUUID() },
  };
}
