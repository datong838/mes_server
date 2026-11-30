import { randomUUID } from 'node:crypto';

export type ImprovementStatus = 'open' | 'in_progress' | 'closed';

export interface ImprovementCloseRequest {
  improvementId: string;
  closedBy: string;
  closeReason: string;
  idempotencyKey: string;
}

export interface ImprovementCloseResponse {
  improvementId: string;
  status: ImprovementStatus;
  closedBy: string;
  closeReason: string;
  closedAt: string;
  idempotencyKey: string;
  replayed: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'ALREADY_CLOSED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface ImprovementRecord {
  improvementId: string;
  status: ImprovementStatus;
  closedBy: string | null;
  closeReason: string | null;
  closedAt: string | null;
}

export interface ImprovementRepo {
  findById(improvementId: string): Promise<ImprovementRecord | null>;
  markClosed(
    improvementId: string,
    closedBy: string,
    closeReason: string,
    closedAt: string,
  ): Promise<ImprovementRecord>;
}

export interface IdempotencyRepo {
  get(key: string): Promise<ImprovementCloseResponse | null>;
  put(key: string, response: ImprovementCloseResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface ImprovementCloseDeps {
  improvementRepo: ImprovementRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const MAX_ID_LEN = 128;
const MAX_REASON_LEN = 1024;
const MAX_KEY_LEN = 256;

function isNonEmptyString(value: unknown, maxLen: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLen
  );
}

function validateRequest(input: unknown): HandlerResult<ImprovementCloseRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.improvementId, MAX_ID_LEN)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `improvementId must be a non-empty string (<= ${MAX_ID_LEN})`,
        details: { field: 'improvementId' },
      },
    };
  }
  if (!isNonEmptyString(raw.closedBy, MAX_ID_LEN)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `closedBy must be a non-empty string (<= ${MAX_ID_LEN})`,
        details: { field: 'closedBy' },
      },
    };
  }
  if (!isNonEmptyString(raw.closeReason, MAX_REASON_LEN)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `closeReason must be a non-empty string (<= ${MAX_REASON_LEN})`,
        details: { field: 'closeReason' },
      },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey, MAX_KEY_LEN)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `idempotencyKey must be a non-empty string (<= ${MAX_KEY_LEN})`,
        details: { field: 'idempotencyKey' },
      },
    };
  }

  return {
    ok: true,
    value: {
      improvementId: raw.improvementId.trim(),
      closedBy: raw.closedBy.trim(),
      closeReason: raw.closeReason.trim(),
      idempotencyKey: raw.idempotencyKey.trim(),
    },
  };
}

function sameRequest(
  cached: ImprovementCloseResponse,
  req: ImprovementCloseRequest,
): boolean {
  return (
    cached.improvementId === req.improvementId &&
    cached.closedBy === req.closedBy &&
    cached.closeReason === req.closeReason
  );
}

export async function closeImprovement(
  deps: ImprovementCloseDeps,
  input: unknown,
): Promise<HandlerResult<ImprovementCloseResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  try {
    const cached = await deps.idempotencyRepo.get(req.idempotencyKey);
    if (cached !== null) {
      if (!sameRequest(cached, req)) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey reused with different request payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, value: { ...cached, replayed: true } };
    }

    const record = await deps.improvementRepo.findById(req.improvementId);
    if (record === null) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'improvement not found',
          details: { improvementId: req.improvementId },
        },
      };
    }
    if (record.status === 'closed') {
      return {
        ok: false,
        error: {
          code: 'ALREADY_CLOSED',
          message: 'improvement is already closed',
          details: { improvementId: req.improvementId },
        },
      };
    }

    const closedAt = deps.clock.now().toISOString();
    const updated = await deps.improvementRepo.markClosed(
      req.improvementId,
      req.closedBy,
      req.closeReason,
      closedAt,
    );

    const response: ImprovementCloseResponse = {
      improvementId: updated.improvementId,
      status: updated.status,
      closedBy: updated.closedBy ?? req.closedBy,
      closeReason: updated.closeReason ?? req.closeReason,
      closedAt: updated.closedAt ?? closedAt,
      idempotencyKey: req.idempotencyKey,
      replayed: false,
    };

    await deps.idempotencyRepo.put(req.idempotencyKey, response);
    return { ok: true, value: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL', message },
    };
  }
}

export function createInMemoryDeps(seed: ImprovementRecord[] = []): ImprovementCloseDeps {
  const improvements = new Map<string, ImprovementRecord>();
  for (const rec of seed) {
    improvements.set(rec.improvementId, { ...rec });
  }
  const idempotency = new Map<string, ImprovementCloseResponse>();

  const improvementRepo: ImprovementRepo = {
    async findById(improvementId: string): Promise<ImprovementRecord | null> {
      const found = improvements.get(improvementId);
      return found ? { ...found } : null;
    },
    async markClosed(
      improvementId: string,
      closedBy: string,
      closeReason: string,
      closedAt: string,
    ): Promise<ImprovementRecord> {
      const existing = improvements.get(improvementId);
      if (!existing) {
        throw new Error(`improvement ${improvementId} not found`);
      }
      const next: ImprovementRecord = {
        ...existing,
        status: 'closed',
        closedBy,
        closeReason,
        closedAt,
      };
      improvements.set(improvementId, next);
      return { ...next };
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(key: string): Promise<ImprovementCloseResponse | null> {
      const found = idempotency.get(key);
      return found ? { ...found } : null;
    },
    async put(key: string, response: ImprovementCloseResponse): Promise<void> {
      idempotency.set(key, { ...response });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date();
    },
  };

  const idGenerator: IdGenerator = {
    next(): string {
      return randomUUID();
    },
  };

  return { improvementRepo, idempotencyRepo, clock, idGenerator };
}
