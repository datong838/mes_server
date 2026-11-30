import { randomUUID } from 'node:crypto';

export type ImprovementStatus =
  | 'draft'
  | 'submitted'
  | 'in_verification'
  | 'verified'
  | 'rejected';

export interface ImprovementRecord {
  id: string;
  tenantId: string;
  title: string;
  description: string;
  status: ImprovementStatus;
  submittedBy: string;
  submittedAt: string | null;
  verificationRequestedAt: string | null;
  version: number;
  updatedAt: string;
}

export interface SubmitForVerificationRequest {
  improvementId: string;
  tenantId: string;
  actorId: string;
  comment?: string;
  idempotencyKey?: string;
}

export interface SubmitForVerificationResponse {
  improvementId: string;
  status: ImprovementStatus;
  verificationRequestedAt: string;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INVALID_STATE_TRANSITION'
  | 'FORBIDDEN'
  | 'CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface ImprovementRepo {
  findById(tenantId: string, improvementId: string): Promise<ImprovementRecord | null>;
  findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<SubmitForVerificationResponse | null>;
  saveIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
    result: SubmitForVerificationResponse,
  ): Promise<void>;
  update(record: ImprovementRecord): Promise<ImprovementRecord>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: ImprovementRepo;
  clock?: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_COMMENT_LENGTH = 2000;

const ALLOWED_SOURCE_STATUSES: ReadonlySet<ImprovementStatus> = new Set<ImprovementStatus>([
  'draft',
  'submitted',
  'rejected',
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<SubmitForVerificationRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.improvementId) || !ID_PATTERN.test(raw.improvementId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'improvementId is required and must match [A-Za-z0-9_-]{1,128}',
        details: { field: 'improvementId' },
      },
    };
  }
  if (!isNonEmptyString(raw.tenantId) || !ID_PATTERN.test(raw.tenantId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'tenantId is required and must match [A-Za-z0-9_-]{1,128}',
        details: { field: 'tenantId' },
      },
    };
  }
  if (!isNonEmptyString(raw.actorId) || !ID_PATTERN.test(raw.actorId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'actorId is required and must match [A-Za-z0-9_-]{1,128}',
        details: { field: 'actorId' },
      },
    };
  }
  if (raw.comment !== undefined) {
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
          details: { field: 'comment', maxLength: MAX_COMMENT_LENGTH },
        },
      };
    }
  }
  if (raw.idempotencyKey !== undefined) {
    if (!isNonEmptyString(raw.idempotencyKey) || !ID_PATTERN.test(raw.idempotencyKey)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'idempotencyKey must match [A-Za-z0-9_-]{1,128}',
          details: { field: 'idempotencyKey' },
        },
      };
    }
  }

  const req: SubmitForVerificationRequest = {
    improvementId: raw.improvementId,
    tenantId: raw.tenantId,
    actorId: raw.actorId,
  };
  if (typeof raw.comment === 'string') {
    req.comment = raw.comment;
  }
  if (typeof raw.idempotencyKey === 'string') {
    req.idempotencyKey = raw.idempotencyKey;
  }
  return { ok: true, value: req };
}

export class SubmitForVerificationService {
  private readonly repo: ImprovementRepo;
  private readonly clock: Clock;

  constructor(deps: HandlerDeps) {
    this.repo = deps.repo;
    this.clock = deps.clock ?? { now: () => new Date() };
  }

  async execute(
    req: SubmitForVerificationRequest,
  ): Promise<HandlerResult<SubmitForVerificationResponse>> {
    if (req.idempotencyKey) {
      const replay = await this.repo.findIdempotentResult(req.tenantId, req.idempotencyKey);
      if (replay) {
        return { ok: true, value: { ...replay, idempotentReplay: true } };
      }
    }

    const record = await this.repo.findById(req.tenantId, req.improvementId);
    if (!record) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `improvement ${req.improvementId} not found`,
          details: { improvementId: req.improvementId },
        },
      };
    }

    if (record.status === 'in_verification' || record.status === 'verified') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: `improvement already in status ${record.status}`,
          details: { currentStatus: record.status },
        },
      };
    }

    if (!ALLOWED_SOURCE_STATUSES.has(record.status)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE_TRANSITION',
          message: `cannot submit for verification from status ${record.status}`,
          details: { currentStatus: record.status },
        },
      };
    }

    const nowIso = this.clock.now().toISOString();
    const updated: ImprovementRecord = {
      ...record,
      status: 'in_verification',
      submittedBy: req.actorId,
      submittedAt: record.submittedAt ?? nowIso,
      verificationRequestedAt: nowIso,
      version: record.version + 1,
      updatedAt: nowIso,
    };

    const saved = await this.repo.update(updated);

    const response: SubmitForVerificationResponse = {
      improvementId: saved.id,
      status: saved.status,
      verificationRequestedAt: saved.verificationRequestedAt ?? nowIso,
      version: saved.version,
      idempotentReplay: false,
    };

    if (req.idempotencyKey) {
      await this.repo.saveIdempotentResult(req.tenantId, req.idempotencyKey, response);
    }

    return { ok: true, value: response };
  }
}

export interface HandlerContext {
  requestId?: string;
}

export async function submitForVerificationHandler(
  input: unknown,
  deps: HandlerDeps,
  _ctx: HandlerContext = {},
): Promise<HandlerResult<SubmitForVerificationResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const service = new SubmitForVerificationService(deps);
  return service.execute(validated.value);
}

export class InMemoryImprovementRepo implements ImprovementRepo {
  private readonly records = new Map<string, ImprovementRecord>();
  private readonly idempotency = new Map<string, SubmitForVerificationResponse>();

  seed(record: ImprovementRecord): void {
    this.records.set(this.key(record.tenantId, record.id), { ...record });
  }

  async findById(tenantId: string, improvementId: string): Promise<ImprovementRecord | null> {
    const found = this.records.get(this.key(tenantId, improvementId));
    return found ? { ...found } : null;
  }

  async findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<SubmitForVerificationResponse | null> {
    const found = this.idempotency.get(this.key(tenantId, idempotencyKey));
    return found ? { ...found } : null;
  }

  async saveIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
    result: SubmitForVerificationResponse,
  ): Promise<void> {
    this.idempotency.set(this.key(tenantId, idempotencyKey), { ...result });
  }

  async update(record: ImprovementRecord): Promise<ImprovementRecord> {
    const k = this.key(record.tenantId, record.id);
    const existing = this.records.get(k);
    if (!existing) {
      throw new Error(`record ${record.id} not found for update`);
    }
    this.records.set(k, { ...record });
    return { ...record };
  }

  private key(tenantId: string, id: string): string {
    return `${tenantId}::${id}`;
  }
}

export function newImprovementId(): string {
  return randomUUID();
}
