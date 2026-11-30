import { createHash } from 'node:crypto';

export type VerifyDecision = 'confirmed' | 'rejected';

export interface VerifyResponseRequest {
  confirmationId: string;
  customerId: string;
  decision: VerifyDecision;
  respondedAt?: string;
  comment?: string;
  idempotencyKey: string;
}

export interface VerifyResponseResult {
  confirmationId: string;
  customerId: string;
  decision: VerifyDecision;
  status: 'verified';
  respondedAt: string;
  comment: string | null;
  idempotencyKey: string;
  replayed: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResponse =
  | { ok: true; data: VerifyResponseResult }
  | { ok: false; error: HandlerError };

export interface ConfirmationRecord {
  confirmationId: string;
  customerId: string;
  status: 'pending' | 'verified';
  decision: VerifyDecision | null;
  respondedAt: string | null;
  comment: string | null;
  idempotencyKey: string | null;
}

export interface ConfirmationRepo {
  findById(confirmationId: string): Promise<ConfirmationRecord | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<ConfirmationRecord | null>;
  saveVerified(record: ConfirmationRecord): Promise<void>;
}

export class InMemoryConfirmationRepo implements ConfirmationRepo {
  private readonly byId = new Map<string, ConfirmationRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();

  seed(record: ConfirmationRecord): void {
    this.byId.set(record.confirmationId, { ...record });
    if (record.idempotencyKey) {
      this.byIdempotencyKey.set(record.idempotencyKey, record.confirmationId);
    }
  }

  async findById(confirmationId: string): Promise<ConfirmationRecord | null> {
    const found = this.byId.get(confirmationId);
    return found ? { ...found } : null;
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<ConfirmationRecord | null> {
    const id = this.byIdempotencyKey.get(idempotencyKey);
    if (!id) return null;
    const found = this.byId.get(id);
    return found ? { ...found } : null;
  }

  async saveVerified(record: ConfirmationRecord): Promise<void> {
    this.byId.set(record.confirmationId, { ...record });
    if (record.idempotencyKey) {
      this.byIdempotencyKey.set(record.idempotencyKey, record.confirmationId);
    }
  }
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DECISIONS: readonly VerifyDecision[] = ['confirmed', 'rejected'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown):
  | { ok: true; value: VerifyResponseRequest }
  | { ok: false; error: HandlerError } {
  if (!isPlainObject(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const { confirmationId, customerId, decision, respondedAt, comment, idempotencyKey } = input;

  if (typeof confirmationId !== 'string' || !ID_PATTERN.test(confirmationId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'confirmationId is invalid', details: { field: 'confirmationId' } } };
  }
  if (typeof customerId !== 'string' || !ID_PATTERN.test(customerId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'customerId is invalid', details: { field: 'customerId' } } };
  }
  if (typeof decision !== 'string' || !DECISIONS.includes(decision as VerifyDecision)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'decision must be confirmed or rejected', details: { field: 'decision' } } };
  }
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid', details: { field: 'idempotencyKey' } } };
  }
  if (respondedAt !== undefined && (typeof respondedAt !== 'string' || Number.isNaN(Date.parse(respondedAt)))) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'respondedAt must be an ISO timestamp', details: { field: 'respondedAt' } } };
  }
  if (comment !== undefined && (typeof comment !== 'string' || comment.length > 2000)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'comment must be a string up to 2000 chars', details: { field: 'comment' } } };
  }

  return {
    ok: true,
    value: {
      confirmationId,
      customerId,
      decision: decision as VerifyDecision,
      respondedAt: respondedAt as string | undefined,
      comment: comment as string | undefined,
      idempotencyKey,
    },
  };
}

function toResult(record: ConfirmationRecord, replayed: boolean): VerifyResponseResult {
  return {
    confirmationId: record.confirmationId,
    customerId: record.customerId,
    decision: record.decision ?? 'confirmed',
    status: 'verified',
    respondedAt: record.respondedAt ?? new Date(0).toISOString(),
    comment: record.comment,
    idempotencyKey: record.idempotencyKey ?? '',
    replayed,
  };
}

export interface VerifyResponseDeps {
  repo: ConfirmationRepo;
  now?: () => Date;
}

export function createVerifyResponseHandler(deps: VerifyResponseDeps) {
  const now = deps.now ?? (() => new Date());

  return async function verifyResponse(rawInput: unknown): Promise<HandlerResponse> {
    const validated = validateRequest(rawInput);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    const req = validated.value;

    try {
      const replay = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
      if (replay) {
        if (replay.confirmationId !== req.confirmationId) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: 'idempotencyKey already used for another confirmation',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return { ok: true, data: toResult(replay, true) };
      }

      const record = await deps.repo.findById(req.confirmationId);
      if (!record) {
        return {
          ok: false,
          error: { code: 'NOT_FOUND', message: 'confirmation not found', details: { confirmationId: req.confirmationId } },
        };
      }
      if (record.customerId !== req.customerId) {
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'customer does not own this confirmation', details: { confirmationId: req.confirmationId } },
        };
      }
      if (record.status === 'verified') {
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'confirmation already verified', details: { confirmationId: req.confirmationId } },
        };
      }

      const respondedAt = req.respondedAt ?? now().toISOString();
      const updated: ConfirmationRecord = {
        ...record,
        status: 'verified',
        decision: req.decision,
        respondedAt,
        comment: req.comment ?? null,
        idempotencyKey: req.idempotencyKey,
      };
      await deps.repo.saveVerified(updated);
      return { ok: true, data: toResult(updated, false) };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL', message } };
    }
  };
}

export function fingerprintRequest(req: VerifyResponseRequest): string {
  return createHash('sha256')
    .update(`${req.confirmationId}|${req.customerId}|${req.decision}|${req.idempotencyKey}`)
    .digest('hex');
}
