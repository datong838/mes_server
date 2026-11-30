import { randomUUID } from 'node:crypto';

export type WithdrawSubmissionRequest = {
  formulaId: string;
  submissionId: string;
  operatorId: string;
  reason?: string;
  idempotencyKey: string;
};

export type WithdrawSubmissionResponse = {
  submissionId: string;
  formulaId: string;
  status: 'WITHDRAWN';
  withdrawnAt: string;
  idempotentReplay: boolean;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN';

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export type SubmissionStatus =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'APPROVED'
  | 'REJECTED'
  | 'WITHDRAWN';

export interface SubmissionRecord {
  submissionId: string;
  formulaId: string;
  status: SubmissionStatus;
  submittedBy: string;
  withdrawnAt: string | null;
}

export interface SubmissionRepo {
  findById(submissionId: string): Promise<SubmissionRecord | null>;
  markWithdrawn(submissionId: string, withdrawnAt: string): Promise<void>;
}

export interface IdempotencyRepo {
  get(key: string): Promise<WithdrawSubmissionResponse | null>;
  put(key: string, value: WithdrawSubmissionResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  submissionRepo: SubmissionRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const WITHDRAWABLE: ReadonlySet<SubmissionStatus> = new Set<SubmissionStatus>([
  'SUBMITTED',
]);

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(input: unknown): HandlerResult<WithdrawSubmissionRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.formulaId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'formulaId is required' };
  }
  if (!isNonEmptyString(raw.submissionId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'submissionId is required' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason must be a string' };
  }
  return {
    ok: true,
    value: {
      formulaId: raw.formulaId,
      submissionId: raw.submissionId,
      operatorId: raw.operatorId,
      idempotencyKey: raw.idempotencyKey,
      ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
    },
  };
}

export async function withdrawSubmission(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<WithdrawSubmissionResponse>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  const replay = await deps.idempotencyRepo.get(req.idempotencyKey);
  if (replay !== null) {
    return { ok: true, value: { ...replay, idempotentReplay: true } };
  }

  const record = await deps.submissionRepo.findById(req.submissionId);
  if (record === null) {
    return { ok: false, code: 'NOT_FOUND', message: 'submission not found' };
  }
  if (record.formulaId !== req.formulaId) {
    return { ok: false, code: 'NOT_FOUND', message: 'submission does not belong to formula' };
  }
  if (record.status === 'WITHDRAWN') {
    const already: WithdrawSubmissionResponse = {
      submissionId: record.submissionId,
      formulaId: record.formulaId,
      status: 'WITHDRAWN',
      withdrawnAt: record.withdrawnAt ?? deps.clock.now().toISOString(),
      idempotentReplay: true,
    };
    await deps.idempotencyRepo.put(req.idempotencyKey, already);
    return { ok: true, value: already };
  }
  if (!WITHDRAWABLE.has(record.status)) {
    return {
      ok: false,
      code: 'CONFLICT',
      message: `submission in status ${record.status} cannot be withdrawn`,
    };
  }

  const withdrawnAt = deps.clock.now().toISOString();
  await deps.submissionRepo.markWithdrawn(record.submissionId, withdrawnAt);

  const response: WithdrawSubmissionResponse = {
    submissionId: record.submissionId,
    formulaId: record.formulaId,
    status: 'WITHDRAWN',
    withdrawnAt,
    idempotentReplay: false,
  };
  await deps.idempotencyRepo.put(req.idempotencyKey, response);
  return { ok: true, value: response };
}

export function createInMemoryDeps(seed: SubmissionRecord[] = []): HandlerDeps {
  const submissions = new Map<string, SubmissionRecord>();
  for (const s of seed) {
    submissions.set(s.submissionId, { ...s });
  }
  const idempotency = new Map<string, WithdrawSubmissionResponse>();
  return {
    submissionRepo: {
      async findById(submissionId: string): Promise<SubmissionRecord | null> {
        const found = submissions.get(submissionId);
        return found ? { ...found } : null;
      },
      async markWithdrawn(submissionId: string, withdrawnAt: string): Promise<void> {
        const found = submissions.get(submissionId);
        if (!found) {
          throw new Error(`submission ${submissionId} vanished`);
        }
        submissions.set(submissionId, { ...found, status: 'WITHDRAWN', withdrawnAt });
      },
    },
    idempotencyRepo: {
      async get(key: string): Promise<WithdrawSubmissionResponse | null> {
        const v = idempotency.get(key);
        return v ? { ...v } : null;
      },
      async put(key: string, value: WithdrawSubmissionResponse): Promise<void> {
        idempotency.set(key, { ...value });
      },
    },
    clock: {
      now(): Date {
        return new Date();
      },
    },
  };
}

export function newIdempotencyKey(): string {
  return randomUUID();
}
