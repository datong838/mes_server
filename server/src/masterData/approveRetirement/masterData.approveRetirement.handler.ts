import { randomUUID } from 'node:crypto';

export type MasterDataErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INVALID_STATE'
  | 'FORBIDDEN'
  | 'CONFLICT';

export interface MasterDataError {
  code: MasterDataErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: MasterDataError };

export interface ApproveRetirementRequest {
  retirementId: string;
  approverId: string;
  comment?: string;
  idempotencyKey: string;
}

export interface ApproveRetirementResponse {
  retirementId: string;
  status: 'APPROVED';
  approvedBy: string;
  approvedAt: string;
  idempotencyKey: string;
}

export type RetirementStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

export interface RetirementRecord {
  retirementId: string;
  status: RetirementStatus;
  approvedBy?: string;
  approvedAt?: string;
  idempotencyKey?: string;
}

export interface RetirementRepo {
  findById(retirementId: string): Promise<RetirementRecord | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<RetirementRecord | null>;
  approve(
    retirementId: string,
    approverId: string,
    approvedAt: string,
    idempotencyKey: string,
  ): Promise<RetirementRecord>;
}

export interface ApproverDirectory {
  canApprove(approverId: string): Promise<boolean>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: RetirementRepo;
  approvers: ApproverDirectory;
  clock: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const MAX_COMMENT_LENGTH = 500;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(input: unknown): Result<ApproveRetirementRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.retirementId) || !ID_PATTERN.test(raw.retirementId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'retirementId is required and must match [A-Za-z0-9_-]{1,64}',
        details: { field: 'retirementId' },
      },
    };
  }

  if (!isNonEmptyString(raw.approverId) || !ID_PATTERN.test(raw.approverId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'approverId is required and must match [A-Za-z0-9_-]{1,64}',
        details: { field: 'approverId' },
      },
    };
  }

  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_PATTERN.test(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is required and must match [A-Za-z0-9_.:-]{8,128}',
        details: { field: 'idempotencyKey' },
      },
    };
  }

  let comment: string | undefined;
  if (raw.comment !== undefined && raw.comment !== null) {
    if (typeof raw.comment !== 'string') {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'comment must be a string',
          details: { field: 'comment' },
        },
      };
    }
    if (raw.comment.length > MAX_COMMENT_LENGTH) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `comment must be at most ${MAX_COMMENT_LENGTH} characters`,
          details: { field: 'comment' },
        },
      };
    }
    comment = raw.comment;
  }

  return {
    ok: true,
    value: {
      retirementId: raw.retirementId,
      approverId: raw.approverId,
      idempotencyKey: raw.idempotencyKey,
      ...(comment !== undefined ? { comment } : {}),
    },
  };
}

function toResponse(record: RetirementRecord): ApproveRetirementResponse {
  if (
    record.status !== 'APPROVED' ||
    record.approvedBy === undefined ||
    record.approvedAt === undefined ||
    record.idempotencyKey === undefined
  ) {
    throw new Error('inconsistent approved record');
  }
  return {
    retirementId: record.retirementId,
    status: 'APPROVED',
    approvedBy: record.approvedBy,
    approvedAt: record.approvedAt,
    idempotencyKey: record.idempotencyKey,
  };
}

export async function approveRetirement(
  deps: HandlerDeps,
  input: unknown,
): Promise<Result<ApproveRetirementResponse>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  const existingByKey = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
  if (existingByKey !== null) {
    if (existingByKey.retirementId !== req.retirementId) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'idempotencyKey already used for a different retirement',
          details: { idempotencyKey: req.idempotencyKey },
        },
      };
    }
    return { ok: true, value: toResponse(existingByKey) };
  }

  const record = await deps.repo.findById(req.retirementId);
  if (record === null) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'retirement not found',
        details: { retirementId: req.retirementId },
      },
    };
  }

  if (record.status !== 'PENDING') {
    return {
      ok: false,
      error: {
        code: 'INVALID_STATE',
        message: `retirement cannot be approved from status ${record.status}`,
        details: { retirementId: req.retirementId, status: record.status },
      },
    };
  }

  const allowed = await deps.approvers.canApprove(req.approverId);
  if (!allowed) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: 'approver is not allowed to approve retirements',
        details: { approverId: req.approverId },
      },
    };
  }

  const approvedAt = deps.clock.now().toISOString();
  const approved = await deps.repo.approve(
    req.retirementId,
    req.approverId,
    approvedAt,
    req.idempotencyKey,
  );

  return { ok: true, value: toResponse(approved) };
}

export interface InMemoryRetirementRepoOptions {
  records?: RetirementRecord[];
}

export class InMemoryRetirementRepo implements RetirementRepo {
  private readonly records = new Map<string, RetirementRecord>();

  constructor(options: InMemoryRetirementRepoOptions = {}) {
    for (const record of options.records ?? []) {
      this.records.set(record.retirementId, { ...record });
    }
  }

  async findById(retirementId: string): Promise<RetirementRecord | null> {
    const found = this.records.get(retirementId);
    return found === undefined ? null : { ...found };
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<RetirementRecord | null> {
    for (const record of this.records.values()) {
      if (record.idempotencyKey === idempotencyKey) {
        return { ...record };
      }
    }
    return null;
  }

  async approve(
    retirementId: string,
    approverId: string,
    approvedAt: string,
    idempotencyKey: string,
  ): Promise<RetirementRecord> {
    const current = this.records.get(retirementId);
    if (current === undefined) {
      throw new Error(`retirement ${retirementId} not found`);
    }
    if (current.status !== 'PENDING') {
      throw new Error(`retirement ${retirementId} is not pending`);
    }
    const updated: RetirementRecord = {
      ...current,
      status: 'APPROVED',
      approvedBy: approverId,
      approvedAt,
      idempotencyKey,
    };
    this.records.set(retirementId, updated);
    return { ...updated };
  }
}

export class StaticApproverDirectory implements ApproverDirectory {
  private readonly allowed: Set<string>;

  constructor(allowedApproverIds: string[]) {
    this.allowed = new Set(allowedApproverIds);
  }

  async canApprove(approverId: string): Promise<boolean> {
    return this.allowed.has(approverId);
  }
}

export class FixedClock implements Clock {
  constructor(private readonly fixed: Date) {}

  now(): Date {
    return new Date(this.fixed.getTime());
  }
}

export function createRequestId(): string {
  return randomUUID();
}
