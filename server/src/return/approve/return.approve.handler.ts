import { createHash } from 'node:crypto';

/**
 * return.approve
 *
 * 退货单审批。分层：handler（校验+编排） / service（业务规则） / repo（数据访问）。
 * 数据访问通过注入的 ReturnApproveRepo 完成，便于测试与真实 DDL 表结构对接。
 */

export type ReturnApproveStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface ReturnApproveRequest {
  returnId: string;
  approverId: string;
  decision: 'APPROVE' | 'REJECT';
  comment?: string;
  idempotencyKey: string;
}

export interface ReturnApproveResponse {
  returnId: string;
  status: ReturnApproveStatus;
  approverId: string;
  approvedAt: string;
  idempotentReplay: boolean;
}

export interface ReturnOrderRecord {
  returnId: string;
  status: ReturnApproveStatus;
  approverId: string | null;
  approvedAt: string | null;
  idempotencyKey: string | null;
}

export interface ReturnApproveRepo {
  findById(returnId: string): Promise<ReturnOrderRecord | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<ReturnOrderRecord | null>;
  updateApproval(input: {
    returnId: string;
    status: ReturnApproveStatus;
    approverId: string;
    approvedAt: string;
    idempotencyKey: string;
  }): Promise<ReturnOrderRecord>;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'RETURN_NOT_FOUND'
  | 'INVALID_STATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;
const MAX_COMMENT_LENGTH = 500;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ReturnApproveRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.returnId) || !ID_PATTERN.test(raw.returnId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'returnId is invalid', details: { field: 'returnId' } },
    };
  }
  if (!isNonEmptyString(raw.approverId) || !ID_PATTERN.test(raw.approverId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'approverId is invalid', details: { field: 'approverId' } },
    };
  }
  if (raw.decision !== 'APPROVE' && raw.decision !== 'REJECT') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'decision must be APPROVE or REJECT',
        details: { field: 'decision' },
      },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_PATTERN.test(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is invalid',
        details: { field: 'idempotencyKey' },
      },
    };
  }
  if (raw.comment !== undefined) {
    if (typeof raw.comment !== 'string' || raw.comment.length > MAX_COMMENT_LENGTH) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `comment must be a string of at most ${MAX_COMMENT_LENGTH} chars`,
          details: { field: 'comment' },
        },
      };
    }
  }

  return {
    ok: true,
    value: {
      returnId: raw.returnId,
      approverId: raw.approverId,
      decision: raw.decision,
      comment: raw.comment as string | undefined,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

function fingerprint(req: ReturnApproveRequest): string {
  return createHash('sha256')
    .update(`${req.returnId}|${req.approverId}|${req.decision}`)
    .digest('hex');
}

function toResponse(record: ReturnOrderRecord, replay: boolean): ReturnApproveResponse {
  return {
    returnId: record.returnId,
    status: record.status,
    approverId: record.approverId ?? '',
    approvedAt: record.approvedAt ?? '',
    idempotentReplay: replay,
  };
}

export class ReturnApproveService {
  constructor(
    private readonly repo: ReturnApproveRepo,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async approve(req: ReturnApproveRequest): Promise<HandlerResult<ReturnApproveResponse>> {
    const existingByKey = await this.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existingByKey) {
      if (existingByKey.returnId !== req.returnId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for another return',
            details: { returnId: existingByKey.returnId },
          },
        };
      }
      return { ok: true, value: toResponse(existingByKey, true) };
    }

    const record = await this.repo.findById(req.returnId);
    if (!record) {
      return {
        ok: false,
        error: { code: 'RETURN_NOT_FOUND', message: 'return order not found', details: { returnId: req.returnId } },
      };
    }
    if (record.status !== 'PENDING') {
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE',
          message: `return order is in status ${record.status}, expected PENDING`,
          details: { status: record.status },
        },
      };
    }

    const status: ReturnApproveStatus = req.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    const approvedAt = this.now().toISOString();
    const updated = await this.repo.updateApproval({
      returnId: req.returnId,
      status,
      approverId: req.approverId,
      approvedAt,
      idempotencyKey: req.idempotencyKey,
    });

    return { ok: true, value: toResponse(updated, false) };
  }
}

export class ReturnApproveHandler {
  private readonly service: ReturnApproveService;

  constructor(repo: ReturnApproveRepo, now?: () => Date) {
    this.service = new ReturnApproveService(repo, now);
  }

  async handle(input: unknown): Promise<HandlerResult<ReturnApproveResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    return this.service.approve(validated.value);
  }
}

export function requestFingerprint(req: ReturnApproveRequest): string {
  return fingerprint(req);
}
