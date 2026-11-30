import { randomUUID } from 'node:crypto';

export type ReverseAcceptanceStatus = 'ACCEPTED' | 'REVERSED';

export interface ReverseAcceptanceRequest {
  quoteId: string;
  acceptanceId: string;
  reason: string;
  operatorId: string;
  idempotencyKey: string;
}

export interface ReverseAcceptanceResponse {
  quoteId: string;
  acceptanceId: string;
  reversalId: string;
  status: ReverseAcceptanceStatus;
  reversedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; data: ReverseAcceptanceResponse }
  | { ok: false; error: ServiceError };

export interface AcceptanceRecord {
  quoteId: string;
  acceptanceId: string;
  status: ReverseAcceptanceStatus;
  reversedAt?: string;
  reversalId?: string;
}

export interface ReversalRecord {
  idempotencyKey: string;
  quoteId: string;
  acceptanceId: string;
  reversalId: string;
  reversedAt: string;
  reason: string;
  operatorId: string;
}

export interface QuoteRepo {
  findAcceptance(quoteId: string, acceptanceId: string): Promise<AcceptanceRecord | null>;
  findReversalByIdempotencyKey(idempotencyKey: string): Promise<ReversalRecord | null>;
  markAcceptanceReversed(
    quoteId: string,
    acceptanceId: string,
    reversalId: string,
    reversedAt: string,
  ): Promise<void>;
  insertReversal(record: ReversalRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: QuoteRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const REASON_MIN = 1;
const REASON_MAX = 500;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): { ok: true; value: ReverseAcceptanceRequest } | { ok: false; error: ServiceError } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const fieldErrors: Record<string, string> = {};

  if (!isNonEmptyString(raw.quoteId) || !ID_PATTERN.test(raw.quoteId)) {
    fieldErrors.quoteId = 'quoteId must match /^[A-Za-z0-9_-]{1,64}$/';
  }
  if (!isNonEmptyString(raw.acceptanceId) || !ID_PATTERN.test(raw.acceptanceId)) {
    fieldErrors.acceptanceId = 'acceptanceId must match /^[A-Za-z0-9_-]{1,64}$/';
  }
  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    fieldErrors.operatorId = 'operatorId must match /^[A-Za-z0-9_-]{1,64}$/';
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !ID_PATTERN.test(raw.idempotencyKey)) {
    fieldErrors.idempotencyKey = 'idempotencyKey must match /^[A-Za-z0-9_-]{1,64}$/';
  }
  if (typeof raw.reason !== 'string') {
    fieldErrors.reason = 'reason must be a string';
  } else {
    const trimmed = raw.reason.trim();
    if (trimmed.length < REASON_MIN || trimmed.length > REASON_MAX) {
      fieldErrors.reason = `reason length must be between ${REASON_MIN} and ${REASON_MAX}`;
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'invalid request payload', details: fieldErrors },
    };
  }

  return {
    ok: true,
    value: {
      quoteId: raw.quoteId as string,
      acceptanceId: raw.acceptanceId as string,
      reason: (raw.reason as string).trim(),
      operatorId: raw.operatorId as string,
      idempotencyKey: raw.idempotencyKey as string,
    },
  };
}

function toResponse(record: ReversalRecord, idempotentReplay: boolean): ReverseAcceptanceResponse {
  return {
    quoteId: record.quoteId,
    acceptanceId: record.acceptanceId,
    reversalId: record.reversalId,
    status: 'REVERSED',
    reversedAt: record.reversedAt,
    idempotentReplay,
  };
}

export async function reverseAcceptance(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  const req = validated.value;
  const clock: Clock = deps.clock ?? { now: () => new Date() };
  const idGenerator: IdGenerator = deps.idGenerator ?? { next: () => randomUUID() };

  try {
    const existing = await deps.repo.findReversalByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      if (existing.quoteId !== req.quoteId || existing.acceptanceId !== req.acceptanceId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotencyKey already used for a different acceptance',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, data: toResponse(existing, true) };
    }

    const acceptance = await deps.repo.findAcceptance(req.quoteId, req.acceptanceId);
    if (!acceptance) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'acceptance not found',
          details: { quoteId: req.quoteId, acceptanceId: req.acceptanceId },
        },
      };
    }

    if (acceptance.status === 'REVERSED') {
      if (acceptance.reversalId && acceptance.reversedAt) {
        const replay: ReversalRecord = {
          idempotencyKey: req.idempotencyKey,
          quoteId: acceptance.quoteId,
          acceptanceId: acceptance.acceptanceId,
          reversalId: acceptance.reversalId,
          reversedAt: acceptance.reversedAt,
          reason: req.reason,
          operatorId: req.operatorId,
        };
        return { ok: true, data: toResponse(replay, true) };
      }
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'acceptance already reversed',
          details: { quoteId: req.quoteId, acceptanceId: req.acceptanceId },
        },
      };
    }

    const reversalId = idGenerator.next();
    const reversedAt = clock.now().toISOString();
    const record: ReversalRecord = {
      idempotencyKey: req.idempotencyKey,
      quoteId: req.quoteId,
      acceptanceId: req.acceptanceId,
      reversalId,
      reversedAt,
      reason: req.reason,
      operatorId: req.operatorId,
    };

    await deps.repo.markAcceptanceReversed(req.quoteId, req.acceptanceId, reversalId, reversedAt);
    await deps.repo.insertReversal(record);

    return { ok: true, data: toResponse(record, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export const handler = reverseAcceptance;
