import { randomUUID } from 'node:crypto';

export type AllowanceStatus = 'pending' | 'approved' | 'rejected';

export interface ApproveAllowanceRequest {
  allowanceId: string;
  approverId: string;
  decision: 'approve' | 'reject';
  comment?: string;
  idempotencyKey: string;
}

export interface AllowanceRecord {
  allowanceId: string;
  status: AllowanceStatus;
  approverId: string | null;
  comment: string | null;
  updatedAt: string;
}

export interface ApproveAllowanceResponse {
  allowanceId: string;
  status: AllowanceStatus;
  approverId: string;
  comment: string | null;
  updatedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ALLOWANCE_NOT_FOUND'
  | 'ALLOWANCE_ALREADY_DECIDED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface AllowanceRepo {
  findById(allowanceId: string): Promise<AllowanceRecord | null>;
  save(record: AllowanceRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ApproveAllowanceResponse | null>;
  put(key: string, response: ApproveAllowanceResponse): Promise<void>;
}

export class InMemoryAllowanceRepo implements AllowanceRepo {
  private readonly records = new Map<string, AllowanceRecord>();

  constructor(seed: AllowanceRecord[] = []) {
    for (const record of seed) {
      this.records.set(record.allowanceId, { ...record });
    }
  }

  async findById(allowanceId: string): Promise<AllowanceRecord | null> {
    const found = this.records.get(allowanceId);
    return found ? { ...found } : null;
  }

  async save(record: AllowanceRecord): Promise<void> {
    this.records.set(record.allowanceId, { ...record });
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, ApproveAllowanceResponse>();

  async get(key: string): Promise<ApproveAllowanceResponse | null> {
    const found = this.entries.get(key);
    return found ? { ...found } : null;
  }

  async put(key: string, response: ApproveAllowanceResponse): Promise<void> {
    this.entries.set(key, { ...response });
  }
}

const ALLOWANCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const APPROVER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const MAX_COMMENT_LENGTH = 500;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): HandlerResult<ApproveAllowanceRequest> {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }

  const { allowanceId, approverId, decision, comment, idempotencyKey } = input;

  if (typeof allowanceId !== 'string' || !ALLOWANCE_ID_PATTERN.test(allowanceId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'allowanceId must match /^[A-Za-z0-9_-]{1,64}$/',
        details: { field: 'allowanceId' },
      },
    };
  }

  if (typeof approverId !== 'string' || !APPROVER_ID_PATTERN.test(approverId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'approverId must match /^[A-Za-z0-9_-]{1,64}$/',
        details: { field: 'approverId' },
      },
    };
  }

  if (decision !== 'approve' && decision !== 'reject') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: "decision must be 'approve' or 'reject'",
        details: { field: 'decision' },
      },
    };
  }

  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must match /^[A-Za-z0-9_.:-]{8,128}$/',
        details: { field: 'idempotencyKey' },
      },
    };
  }

  let normalizedComment: string | undefined;
  if (comment !== undefined && comment !== null) {
    if (typeof comment !== 'string') {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'comment must be a string when provided',
          details: { field: 'comment' },
        },
      };
    }
    const trimmed = comment.trim();
    if (trimmed.length > MAX_COMMENT_LENGTH) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `comment must be at most ${MAX_COMMENT_LENGTH} characters`,
          details: { field: 'comment' },
        },
      };
    }
    normalizedComment = trimmed.length > 0 ? trimmed : undefined;
  }

  return {
    ok: true,
    value: {
      allowanceId,
      approverId,
      decision,
      comment: normalizedComment,
      idempotencyKey,
    },
  };
}

export interface ApproveAllowanceDeps {
  repo: AllowanceRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
  newId?: () => string;
}

export class ApproveAllowanceService {
  private readonly repo: AllowanceRepo;
  private readonly idempotency: IdempotencyStore;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: ApproveAllowanceDeps) {
    this.repo = deps.repo;
    this.idempotency = deps.idempotency;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  async execute(req: ApproveAllowanceRequest): Promise<HandlerResult<ApproveAllowanceResponse>> {
    const replay = await this.idempotency.get(req.idempotencyKey);
    if (replay) {
      if (replay.allowanceId !== req.allowanceId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for a different allowance',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, value: { ...replay, idempotentReplay: true } };
    }

    const record = await this.repo.findById(req.allowanceId);
    if (!record) {
      return {
        ok: false,
        error: {
          code: 'ALLOWANCE_NOT_FOUND',
          message: 'allowance not found',
          details: { allowanceId: req.allowanceId },
        },
      };
    }

    if (record.status !== 'pending') {
      return {
        ok: false,
        error: {
          code: 'ALLOWANCE_ALREADY_DECIDED',
          message: `allowance already ${record.status}`,
          details: { allowanceId: req.allowanceId, status: record.status },
        },
      };
    }

    const updatedAt = this.now().toISOString();
    const nextStatus: AllowanceStatus = req.decision === 'approve' ? 'approved' : 'rejected';
    const updated: AllowanceRecord = {
      allowanceId: record.allowanceId,
      status: nextStatus,
      approverId: req.approverId,
      comment: req.comment ?? null,
      updatedAt,
    };

    await this.repo.save(updated);

    const response: ApproveAllowanceResponse = {
      allowanceId: updated.allowanceId,
      status: updated.status,
      approverId: req.approverId,
      comment: updated.comment,
      updatedAt,
      idempotentReplay: false,
    };

    await this.idempotency.put(req.idempotencyKey, response);

    return { ok: true, value: response };
  }
}

export interface HandlerContext {
  requestId?: string;
}

export class ApproveAllowanceHandler {
  private readonly service: ApproveAllowanceService;

  constructor(deps: ApproveAllowanceDeps) {
    this.service = new ApproveAllowanceService(deps);
  }

  async handle(input: unknown, _ctx: HandlerContext = {}): Promise<HandlerResult<ApproveAllowanceResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await this.service.execute(validated.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message },
      };
    }
  }
}

export function createApproveAllowanceHandler(deps: ApproveAllowanceDeps): ApproveAllowanceHandler {
  return new ApproveAllowanceHandler(deps);
}
