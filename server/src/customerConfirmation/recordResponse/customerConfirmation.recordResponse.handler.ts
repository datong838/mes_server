import { randomUUID } from 'node:crypto';

export type ConfirmationResponse = 'CONFIRMED' | 'DECLINED' | 'PENDING';

export interface RecordResponseInput {
  confirmationId: string;
  customerId: string;
  response: ConfirmationResponse;
  respondedAt?: string;
  note?: string;
  idempotencyKey: string;
}

export interface RecordResponseRecord {
  id: string;
  confirmationId: string;
  customerId: string;
  response: ConfirmationResponse;
  respondedAt: string;
  note: string | null;
  idempotencyKey: string;
  createdAt: string;
}

export interface RecordResponseResult {
  record: RecordResponseRecord;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CONFIRMATION_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT';

export class RecordResponseError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'RecordResponseError';
    this.code = code;
    this.details = details;
  }
}

export interface ConfirmationRepo {
  findConfirmation(confirmationId: string): Promise<{ id: string; customerId: string } | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<RecordResponseRecord | null>;
  insertResponse(record: RecordResponseRecord): Promise<RecordResponseRecord>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface RecordResponseDeps {
  repo: ConfirmationRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const VALID_RESPONSES: ReadonlySet<string> = new Set(['CONFIRMED', 'DECLINED', 'PENDING']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseRespondedAt(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new RecordResponseError('INVALID_ARGUMENT', 'respondedAt must be an ISO-8601 string', {
      field: 'respondedAt',
    });
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new RecordResponseError('INVALID_ARGUMENT', 'respondedAt is not a valid date', {
      field: 'respondedAt',
      value,
    });
  }
  return parsed.toISOString();
}

export function validateInput(raw: unknown): RecordResponseInput {
  if (typeof raw !== 'object' || raw === null) {
    throw new RecordResponseError('INVALID_ARGUMENT', 'payload must be an object');
  }
  const input = raw as Record<string, unknown>;

  if (!isNonEmptyString(input.confirmationId)) {
    throw new RecordResponseError('INVALID_ARGUMENT', 'confirmationId is required', {
      field: 'confirmationId',
    });
  }
  if (!isNonEmptyString(input.customerId)) {
    throw new RecordResponseError('INVALID_ARGUMENT', 'customerId is required', {
      field: 'customerId',
    });
  }
  if (!isNonEmptyString(input.response) || !VALID_RESPONSES.has(input.response)) {
    throw new RecordResponseError(
      'INVALID_ARGUMENT',
      'response must be one of CONFIRMED, DECLINED, PENDING',
      { field: 'response', value: input.response },
    );
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    throw new RecordResponseError('INVALID_ARGUMENT', 'idempotencyKey is required', {
      field: 'idempotencyKey',
    });
  }
  if (input.note !== undefined && input.note !== null && typeof input.note !== 'string') {
    throw new RecordResponseError('INVALID_ARGUMENT', 'note must be a string', { field: 'note' });
  }

  const respondedAt = parseRespondedAt(input.respondedAt);
  const note = typeof input.note === 'string' ? input.note : undefined;

  return {
    confirmationId: input.confirmationId.trim(),
    customerId: input.customerId.trim(),
    response: input.response as ConfirmationResponse,
    respondedAt,
    note,
    idempotencyKey: input.idempotencyKey.trim(),
  };
}

export async function recordResponse(
  raw: unknown,
  deps: RecordResponseDeps,
): Promise<RecordResponseResult> {
  const input = validateInput(raw);
  const clock: Clock = deps.clock ?? { now: () => new Date() };
  const idGenerator: IdGenerator = deps.idGenerator ?? { next: () => randomUUID() };

  const existing = await deps.repo.findByIdempotencyKey(input.idempotencyKey);
  if (existing) {
    if (
      existing.confirmationId !== input.confirmationId ||
      existing.customerId !== input.customerId ||
      existing.response !== input.response
    ) {
      throw new RecordResponseError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey already used with different payload',
        { idempotencyKey: input.idempotencyKey, existingId: existing.id },
      );
    }
    return { record: existing, idempotentReplay: true };
  }

  const confirmation = await deps.repo.findConfirmation(input.confirmationId);
  if (!confirmation) {
    throw new RecordResponseError('CONFIRMATION_NOT_FOUND', 'confirmation not found', {
      confirmationId: input.confirmationId,
    });
  }
  if (confirmation.customerId !== input.customerId) {
    throw new RecordResponseError(
      'INVALID_ARGUMENT',
      'customerId does not match confirmation owner',
      { field: 'customerId', confirmationId: input.confirmationId },
    );
  }

  const nowIso = clock.now().toISOString();
  const record: RecordResponseRecord = {
    id: idGenerator.next(),
    confirmationId: input.confirmationId,
    customerId: input.customerId,
    response: input.response,
    respondedAt: input.respondedAt ?? nowIso,
    note: input.note ?? null,
    idempotencyKey: input.idempotencyKey,
    createdAt: nowIso,
  };

  const inserted = await deps.repo.insertResponse(record);
  return { record: inserted, idempotentReplay: false };
}

export interface HandlerResponse {
  status: number;
  body: Record<string, unknown>;
}

export async function handler(raw: unknown, deps: RecordResponseDeps): Promise<HandlerResponse> {
  try {
    const result = await recordResponse(raw, deps);
    return {
      status: result.idempotentReplay ? 200 : 201,
      body: {
        ok: true,
        idempotentReplay: result.idempotentReplay,
        record: result.record,
      },
    };
  } catch (err) {
    if (err instanceof RecordResponseError) {
      const status = err.code === 'CONFIRMATION_NOT_FOUND' ? 404 : err.code === 'IDEMPOTENCY_CONFLICT' ? 409 : 400;
      return {
        status,
        body: { ok: false, code: err.code, message: err.message, details: err.details },
      };
    }
    throw err;
  }
}
