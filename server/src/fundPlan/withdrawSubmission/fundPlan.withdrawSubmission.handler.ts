import { createHash } from 'node:crypto';

export type WithdrawSubmissionStatus = 'SUBMITTED' | 'WITHDRAWN';

export interface WithdrawSubmissionRequest {
  fundPlanId: string;
  submissionId: string;
  operatorId: string;
  reason?: string;
  idempotencyKey: string;
}

export interface WithdrawSubmissionResponse {
  fundPlanId: string;
  submissionId: string;
  status: WithdrawSubmissionStatus;
  withdrawnAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENCY_MISMATCH';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

export interface FundPlanSubmissionRecord {
  fundPlanId: string;
  submissionId: string;
  status: WithdrawSubmissionStatus;
  withdrawnAt: string | null;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestHash: string;
  response: WithdrawSubmissionResponse;
}

export interface FundPlanRepo {
  findSubmission(
    fundPlanId: string,
    submissionId: string,
  ): Promise<FundPlanSubmissionRecord | null>;
  markWithdrawn(
    fundPlanId: string,
    submissionId: string,
    withdrawnAt: string,
  ): Promise<FundPlanSubmissionRecord>;
}

export interface IdempotencyRepo {
  find(idempotencyKey: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  fundPlanRepo: FundPlanRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const MAX_REASON_LENGTH = 512;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateRequest(
  input: unknown,
): Result<WithdrawSubmissionRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.fundPlanId) || !ID_PATTERN.test(raw.fundPlanId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'fundPlanId is required and must match ^[A-Za-z0-9_-]{1,64}$',
        details: { field: 'fundPlanId' },
      },
    };
  }
  if (!isNonEmptyString(raw.submissionId) || !ID_PATTERN.test(raw.submissionId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'submissionId is required and must match ^[A-Za-z0-9_-]{1,64}$',
        details: { field: 'submissionId' },
      },
    };
  }
  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'operatorId is required and must match ^[A-Za-z0-9_-]{1,64}$',
        details: { field: 'operatorId' },
      },
    };
  }
  if (
    !isNonEmptyString(raw.idempotencyKey) ||
    !IDEMPOTENCY_KEY_PATTERN.test(raw.idempotencyKey)
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message:
          'idempotencyKey is required and must match ^[A-Za-z0-9_.:-]{8,128}$',
        details: { field: 'idempotencyKey' },
      },
    };
  }
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string') {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'reason must be a string when provided',
          details: { field: 'reason' },
        },
      };
    }
    if (raw.reason.length > MAX_REASON_LENGTH) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `reason must be at most ${MAX_REASON_LENGTH} characters`,
          details: { field: 'reason' },
        },
      };
    }
  }

  const request: WithdrawSubmissionRequest = {
    fundPlanId: raw.fundPlanId,
    submissionId: raw.submissionId,
    operatorId: raw.operatorId,
    idempotencyKey: raw.idempotencyKey,
  };
  if (typeof raw.reason === 'string') {
    request.reason = raw.reason;
  }
  return { ok: true, value: request };
}

export function hashRequest(request: WithdrawSubmissionRequest): string {
  const canonical = JSON.stringify({
    fundPlanId: request.fundPlanId,
    submissionId: request.submissionId,
    operatorId: request.operatorId,
    reason: request.reason ?? null,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export async function withdrawSubmission(
  deps: HandlerDeps,
  input: unknown,
): Promise<Result<WithdrawSubmissionResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const request = validated.value;
  const requestHash = hashRequest(request);

  const existing = await deps.idempotencyRepo.find(request.idempotencyKey);
  if (existing) {
    if (existing.requestHash !== requestHash) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_MISMATCH',
          message:
            'idempotencyKey was already used with a different request payload',
          details: { idempotencyKey: request.idempotencyKey },
        },
      };
    }
    return {
      ok: true,
      value: { ...existing.response, idempotentReplay: true },
    };
  }

  const submission = await deps.fundPlanRepo.findSubmission(
    request.fundPlanId,
    request.submissionId,
  );
  if (!submission) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'fund plan submission not found',
        details: {
          fundPlanId: request.fundPlanId,
          submissionId: request.submissionId,
        },
      },
    };
  }

  let record: FundPlanSubmissionRecord;
  if (submission.status === 'WITHDRAWN') {
    record = submission;
  } else {
    const withdrawnAt = deps.clock.now().toISOString();
    record = await deps.fundPlanRepo.markWithdrawn(
      request.fundPlanId,
      request.submissionId,
      withdrawnAt,
    );
  }

  if (!record.withdrawnAt) {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'submission is in an inconsistent withdrawn state',
        details: { submissionId: request.submissionId },
      },
    };
  }

  const response: WithdrawSubmissionResponse = {
    fundPlanId: record.fundPlanId,
    submissionId: record.submissionId,
    status: record.status,
    withdrawnAt: record.withdrawnAt,
    idempotentReplay: false,
  };

  await deps.idempotencyRepo.save({
    idempotencyKey: request.idempotencyKey,
    requestHash,
    response,
  });

  return { ok: true, value: response };
}

export function createInMemoryDeps(options?: {
  now?: Date;
  submissions?: FundPlanSubmissionRecord[];
}): HandlerDeps {
  const submissions = new Map<string, FundPlanSubmissionRecord>();
  for (const item of options?.submissions ?? []) {
    submissions.set(`${item.fundPlanId}::${item.submissionId}`, { ...item });
  }
  const idempotency = new Map<string, IdempotencyRecord>();
  const fixedNow = options?.now ?? new Date('2024-01-01T00:00:00.000Z');

  return {
    fundPlanRepo: {
      async findSubmission(fundPlanId, submissionId) {
        const found = submissions.get(`${fundPlanId}::${submissionId}`);
        return found ? { ...found } : null;
      },
      async markWithdrawn(fundPlanId, submissionId, withdrawnAt) {
        const key = `${fundPlanId}::${submissionId}`;
        const found = submissions.get(key);
        if (!found) {
          throw new Error(`submission ${key} disappeared during withdraw`);
        }
        const updated: FundPlanSubmissionRecord = {
          ...found,
          status: 'WITHDRAWN',
          withdrawnAt,
        };
        submissions.set(key, updated);
        return { ...updated };
      },
    },
    idempotencyRepo: {
      async find(idempotencyKey) {
        const found = idempotency.get(idempotencyKey);
        return found ? { ...found, response: { ...found.response } } : null;
      },
      async save(record) {
        idempotency.set(record.idempotencyKey, {
          ...record,
          response: { ...record.response },
        });
      },
    },
    clock: {
      now: () => new Date(fixedNow.getTime()),
    },
  };
}
